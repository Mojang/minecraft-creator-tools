// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * UpgradeContext - the content an upgrade reads, and the edits it plans.
 *
 * Areas never write anything. They read files through the context and record new file contents
 * (writeText / writeJson, or writeBytes for binary files such as .mcstructure); ContentUpgrader copies the
 * input and applies those, or only reports them on a dry run. Paths are relative to the content root and use
 * forward slashes.
 *
 * Text is decoded as strict UTF-8 and parsed as JSON with comments and trailing commas allowed. A file
 * that isn't valid UTF-8, or only parses after lenient fixes (such as replacing a raw tab inside a string),
 * is never rewritten, because those fixes also change text inside strings. The area skips it, the copy
 * keeps its original bytes, and the report gets a note. Pack detection still reads such a manifest
 * leniently, so the pack is known but not changed.
 */

import { parseJsonWithComments, stringifyJsonWithComments } from "../core/JsonUtilities";
import { compareBedrockVersions } from "../knowledge/BedrockKnowledgeBuilder";
import { fileHasVersionedCommands } from "../manager/EngineVersionCommandGuard";
import { IUpgradeSource } from "./UpgradeFiles";
import { IDetectedVersions, IUpgradeFinding, IUpgradeOptions, UpgradeAreaId } from "./UpgradeTypes";

export type PackKind = "behavior" | "resource" | "worldTemplate";

export interface IPackInfo {
  kind: PackKind;
  /** Folder that holds manifest.json ("" for the content root). */
  folder: string;
  manifestPath: string;
  manifest: any;
  name: string;
  uuid?: string;
  /** Set when the pack changed (its manifest or another file in it), so its version is raised. */
  manifestChanged: boolean;
  /** Set when an area edited the manifest object, so it's written at the end. */
  manifestEdited: boolean;
  /** False when the manifest only parses leniently, so rewriting it could change its text. */
  rewritable: boolean;
  /**
   * What the functions area did with a behavior pack's commands: moved them, and the engine version, to the
   * target ("upgraded"), or left both as they are ("held"). Unset when it didn't run or the pack has none.
   */
  commands?: "upgraded" | "held";
}

/** The input can't be upgraded as it is, for a reason the creator can fix. */
export class UpgradeContextError extends Error {}

export function joinPath(folder: string, name: string) {
  return folder ? `${folder}/${name}` : name;
}

export function parentPath(path: string) {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.substring(0, slash);
}

export function baseName(path: string) {
  return path.substring(path.lastIndexOf("/") + 1);
}

export function versionArrayToString(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.join(".");
  if (typeof value === "string") return value;
  return undefined;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });
const LOOSE_UTF8 = new TextDecoder("utf-8");
const BLOCK_PROPERTY_QUERY = /\b(q|query)\.(has_)?block_property\b/i;

/** Molang text with its single-quoted string literals removed. */
function withoutQuotedText(expression: string): string {
  return expression
    .split("'")
    .filter((_part, i) => i % 2 === 0)
    .join("'");
}

/** True when any string in a parsed JSON value (keys included) passes the test. */
function hasString(value: unknown, test: (text: string) => boolean): boolean {
  if (typeof value === "string") return test(value);
  if (Array.isArray(value)) return value.some((entry) => hasString(entry, test));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([key, entry]) => test(key) || hasString(entry, test));
  }
  return false;
}

/** For a manifest without modules, the kind its folder's parent names, as in behavior_packs/<pack>/manifest.json. */
const PACK_FOLDER_KINDS = new Map<string, PackKind>([
  ["behavior_packs", "behavior"],
  ["development_behavior_packs", "behavior"],
  ["resource_packs", "resource"],
  ["development_resource_packs", "resource"],
]);

export default class UpgradeContext {
  /** Every file the upgrade copies, sorted. */
  files: string[] = [];
  readonly packs: IPackInfo[] = [];
  readonly findings: IUpgradeFinding[] = [];
  readonly writes = new Map<string, string>();
  /** New contents of binary files, which are never read or written as text. */
  readonly byteWrites = new Map<string, Uint8Array>();
  readonly checklist = new Set<string>();
  readonly detected: IDetectedVersions = {};
  /** Notes for the report that aren't tied to one change, such as files that couldn't be read. */
  readonly notes: string[] = [];
  /** Versions content was raised to; the report's minimum client version is at least the newest of them. */
  readonly raisedTo = new Set<string>();

  constructor(
    readonly source: IUpgradeSource,
    readonly options: IUpgradeOptions
  ) {}

  isSelected(area: UpgradeAreaId) {
    return this.options.areas.includes(area);
  }

  /** Finds packs. Throws when a folder has more than one manifest.json (names differing only in case). */
  async index(files: string[]) {
    this.files = [...files].sort();
    const manifests = this.files.filter((p) => baseName(p).toLowerCase() === "manifest.json");
    const folders = manifests.map((p) => parentPath(p).toLowerCase());
    const duplicate = manifests.find((p, i) => folders.indexOf(folders[i]) !== i);
    if (duplicate) {
      throw new UpgradeContextError(
        `${parentPath(duplicate) || "The content root"} has more than one manifest.json (their names differ only in ` +
          "letter case). Keep the one Minecraft should use, then upgrade again."
      );
    }
    for (const path of manifests) {
      await this.addPack(path);
    }
  }

  private async addPack(manifestPath: string) {
    let manifest: any;
    let rewritable = true;
    try {
      const text = await this.readText(manifestPath);
      try {
        manifest = parseJsonWithComments(text, false);
      } catch {
        manifest = parseJsonWithComments(text, true);
        rewritable = false;
      }
    } catch {
      this.notes.push(`${manifestPath} isn't valid UTF-8 JSON, so it wasn't treated as a pack. It's copied unchanged.`);
      return;
    }
    const types: string[] = Array.isArray(manifest?.modules) ? manifest.modules.map((m: any) => m?.type) : [];
    let kind: PackKind | undefined;
    if (types.includes("data") || types.includes("script")) kind = "behavior";
    else if (types.includes("resources")) kind = "resource";
    else if (types.includes("world_template")) kind = "worldTemplate";
    else if (!types.length) kind = PACK_FOLDER_KINDS.get(baseName(parentPath(parentPath(manifestPath))).toLowerCase());
    if (!kind) return;
    this.packs.push({
      kind,
      folder: parentPath(manifestPath),
      manifestPath,
      manifest,
      name: typeof manifest?.header?.name === "string" ? manifest.header.name : parentPath(manifestPath) || "(root)",
      uuid: typeof manifest?.header?.uuid === "string" ? manifest.header.uuid : undefined,
      manifestChanged: false,
      manifestEdited: false,
      rewritable,
    });
  }

  /** The innermost world template containing a path. */
  worldTemplateFor(path: string): IPackInfo | undefined {
    let best: IPackInfo | undefined;
    for (const pack of this.packs) {
      if (pack.kind !== "worldTemplate") continue;
      if (pack.folder === "" || path.startsWith(pack.folder + "/")) {
        if (!best || pack.folder.length > best.folder.length) best = pack;
      }
    }
    return best;
  }

  /** The innermost behavior or resource pack containing a path. */
  packFor(path: string): IPackInfo | undefined {
    let best: IPackInfo | undefined;
    for (const pack of this.packs) {
      if (pack.kind === "worldTemplate") continue;
      if (pack.folder === "" || path.startsWith(pack.folder + "/")) {
        if (!best || pack.folder.length > best.folder.length) best = pack;
      }
    }
    return best;
  }

  /**
   * A behavior pack's item or block definition files: under items/ or blocks/ at the pack root, or at the
   * root of one of its subpacks (subpacks/<name>/items/).
   */
  definitionFiles(pack: IPackInfo, kind: "item" | "block"): string[] {
    const prefix = pack.folder ? pack.folder + "/" : "";
    const folder = new RegExp(`^(subpacks/[^/]+/)?${kind}s/`, "i");
    return this.filesUnder(pack.folder, ".json").filter(
      (path) => folder.test(path.substring(prefix.length)) && this.packFor(path) === pack
    );
  }

  /** Files in a folder (recursively) whose names end with one of the extensions. */
  filesUnder(folder: string, ...extensions: string[]): string[] {
    const prefix = folder ? folder + "/" : "";
    return this.files.filter((p) => p.startsWith(prefix) && extensions.some((e) => p.toLowerCase().endsWith(e)));
  }

  /**
   * The first file in a behavior pack with commands that run at the pack's command version, which its
   * min_engine_version selects (see EngineVersionCommandGuard.ts). Missing a command is the dangerous
   * mistake, so every file under the pack's folder counts, even under another manifest.json, text that isn't
   * valid UTF-8 is still checked, decoded loosely, and a file that can't be read counts as having commands.
   */
  async findCommandFile(pack: IPackInfo): Promise<string | undefined> {
    const prefix = pack.folder ? pack.folder + "/" : "";
    for (const path of this.filesUnder(pack.folder, ".mcfunction", ".json")) {
      let text = this.writes.get(path);
      if (text === undefined) {
        try {
          text = LOOSE_UTF8.decode(await this.source.readBytes(path));
        } catch {
          // A file that can't be read can't be checked, so treat it as having commands.
          return path;
        }
      }
      if (fileHasVersionedCommands(path.substring(prefix.length), text)) return path;
    }
    return undefined;
  }

  /**
   * The first JSON file under a pack's folder whose Molang uses query.block_property or
   * query.has_block_property (any letter case), which Molang stopped supporting at min_engine_version 1.20.50.
   * It checks decoded string values, so JSON escapes count and comments don't, and skips Molang's own
   * single-quoted text. A file that doesn't parse is checked as raw text, and one that can't be read counts.
   */
  async findBlockPropertyQueryFile(pack: IPackInfo): Promise<string | undefined> {
    for (const path of this.filesUnder(pack.folder, ".json")) {
      let text = this.writes.get(path);
      if (text === undefined) {
        try {
          text = LOOSE_UTF8.decode(await this.source.readBytes(path));
        } catch {
          return path;
        }
      }
      let parsed: unknown;
      try {
        parsed = parseJsonWithComments(text, true);
      } catch {
        if (BLOCK_PROPERTY_QUERY.test(text)) return path;
        continue;
      }
      if (hasString(parsed, (value) => BLOCK_PROPERTY_QUERY.test(withoutQuotedText(value)))) return path;
    }
    return undefined;
  }

  /** The file's text, including planned changes. Throws when it isn't valid UTF-8. */
  async readText(path: string): Promise<string> {
    const pending = this.writes.get(path);
    if (pending !== undefined) return pending;
    const text = UTF8.decode(await this.source.readBytes(path));
    return text.charCodeAt(0) === 0xfeff ? text.substring(1) : text;
  }

  /**
   * The file parsed as strict JSON (comments allowed), for files an area may rewrite. Undefined, with a report
   * note, when it can't be read that way.
   */
  async readJson(path: string): Promise<any> {
    try {
      return parseJsonWithComments(await this.readText(path), false);
    } catch {
      this.notes.push(
        `${path} isn't valid UTF-8 JSON (comments and trailing commas are fine), so it wasn't upgraded. It's copied unchanged.`
      );
      return undefined;
    }
  }

  writeText(path: string, text: string) {
    this.writes.set(path, text);
  }

  writeJson(path: string, value: unknown) {
    this.writes.set(path, stringifyJsonWithComments(value) + "\n");
  }

  writeBytes(path: string, bytes: Uint8Array) {
    this.byteWrites.set(path, bytes);
  }

  /** Every file with planned new content, text or binary. */
  changedPaths(): string[] {
    return [...this.writes.keys(), ...this.byteWrites.keys()];
  }

  add(finding: IUpgradeFinding) {
    this.findings.push(finding);
  }

  /** Records that content now needs this Minecraft version or later. */
  requireClient(version: string) {
    this.raisedTo.add(version);
  }

  /** The newest version in the list, or undefined for an empty list. */
  static newest(versions: Iterable<string>): string | undefined {
    let newest: string | undefined;
    for (const v of versions) {
      if (!newest || compareBedrockVersions(v, newest) > 0) newest = v;
    }
    return newest;
  }
}
