// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * WorkspaceIndex - a cross-pack index of a Minecraft project, used by the Bedrock language service for
 * project-aware diagnostics, completions, and go-to-definition.
 *
 * It discovers packs from manifest.json files, records each pack's min_engine_version (which selects
 * version-appropriate validation), and indexes the definitions that commands and Molang refer to:
 * functions, entities (with events and families), items, blocks, tags, scoreboard objectives, and
 * localization keys. Project files compatible with the Blockception extension (.mcattributes,
 * .mcdefinitions, .mcignore) are honored when they sit at a workspace root.
 *
 * The index has no dependency on VS Code or Node APIs; file access is provided through
 * IWorkspaceFileSystem so the same code runs in the language server, the browser, and tests.
 */

import { getNodeValue, parse, parseTree, findNodeAtLocation, Node as JsonNode, ParseError, visit } from "jsonc-parser";
import { parseLangFile } from "../langcore/lang/LangLanguage";
import { getExecutedCommandSegments } from "../langcore/mcfunction/CommandSegments";
import {
  findStaticScriptStrings,
  IScriptScan,
  SCRIPT_COMMAND_CALL,
  scanScript,
} from "../langcore/javascript/ScriptCodeScan";
import { analyzeScriptApi, IScriptApiScope } from "../langcore/javascript/ScriptApiProvenance";
import {
  IMcIgnore,
  McAttributes,
  McDefinitions,
  mergeMcDefinitions,
  parseMcAttributes,
  parseMcDefinitions,
  parseMcIgnore,
} from "../langcore/project/McProjectConfig";
import { getManifestPackType, ManifestPackType } from "../langcore/project/PackManifestType";
import { DEFAULT_CASE_SENSITIVE, isUnder, pathKey } from "../core/PathCase";

export interface IWorkspaceFileSystem {
  /** Return the text of a file, or undefined when it cannot be read. */
  readFile(path: string): Promise<string | undefined>;
  /** Return every file path beneath a root folder. */
  listFiles(root: string): Promise<string[]>;
  /** Whether a file exists, when the file system can tell; a file that can't be read may still exist. */
  exists?(path: string): Promise<boolean>;
  /**
   * Whether the file system holding a root folder treats paths that differ only in case as different files
   * (see detectCaseSensitivity). When omitted, the platform default applies.
   */
  isCaseSensitive?(root: string): Promise<boolean>;
}

export type PackType = ManifestPackType;

export interface IPackInfo {
  /** Folder that contains manifest.json, using "/" separators. */
  root: string;
  type: PackType;
  name?: string;
  uuid?: string;
  /** "major.minor.patch" from header.min_engine_version, when present. */
  minEngineVersion?: string;
  /** True when the manifest declares a script module, so the pack's .js files run in Minecraft. */
  hasScripts?: boolean;
  /** Header UUIDs of packs this manifest depends on (a behavior pack lists its resource pack here). */
  dependencies?: string[];
  /** "major.minor.patch" from header.version, when present. */
  version?: string;
  /** The minimum version of each pack dependency, by header UUID, when the manifest gives one. */
  dependencyVersions?: { [uuid: string]: string };
}

export interface IDefinitionLocation {
  path: string;
  /** 0-based line. */
  line: number;
  /** 0-based character. */
  character: number;
}

export interface IEntityDefinition {
  id: string;
  location: IDefinitionLocation;
  events: string[];
  families: string[];
}

export type DefinitionKind = "function" | "entity" | "item" | "block" | "tag" | "objective" | "family" | "event";

export interface IWorkspaceIndexOptions {
  /** Folder names ignored in addition to .mcignore patterns. */
  excludedFolders?: string[];
  /**
   * Whether paths that differ only in case are different files. Governs root containment, file identity, pack
   * lookup, and .mcignore matching. When omitted, WorkspaceIndexSet probes each root through
   * IWorkspaceFileSystem.isCaseSensitive, and otherwise the platform convention (DEFAULT_CASE_SENSITIVE) applies.
   */
  caseSensitive?: boolean;
}

/**
 * Text to use instead of the file on disk (for example an editor buffer with unsaved changes).
 * Returns undefined when the file has no overlay.
 */
export type WorkspaceOverlay = (path: string) => string | undefined;

export interface IWorkspaceBuildOptions {
  /** Unsaved editor text that takes precedence over the file system, including for config files. */
  overlay?: WorkspaceOverlay;
  /** Paths of open documents, indexed even when the file system does not list them yet. */
  overlayPaths?: string[];
  /** Nested workspace roots whose files belong to their own index. */
  nestedRoots?: string[];
}

/** Resolves the project index that owns a file. Each workspace root is its own project. */
export interface IWorkspaceIndexProvider {
  /** The index whose workspace root contains the path (the innermost root when roots nest). */
  indexFor(path?: string): WorkspaceIndex;
  /** Every project index. */
  all(): WorkspaceIndex[];
}

const DEFAULT_EXCLUDED_FOLDERS = ["node_modules", ".git", "dist", "out", "build", "lib"];
/**
 * The folders skipped inside a pack. The others in DEFAULT_EXCLUDED_FOLDERS are tooling output outside packs, but
 * inside a pack they're content: functions/lib/math.mcfunction is the function "lib/math".
 */
const PACK_EXCLUDED_FOLDERS = new Set(["node_modules", ".git"]);
// Anchored to the start of an executed command segment (see getExecutedCommandSegments).
const TAG_ADD_PATTERN = /^tag\s+(?:@[aeprsn](?:\[[^\]]*\])?|"[^"]*"|\S+)\s+add\s+("[^"]*"|[^\s"\\,\]]+)/;
const OBJECTIVE_ADD_PATTERN = /^scoreboard\s+objectives\s+add\s+("[^"]*"|[^\s"\\,\]]+)/;
// Script API calls that create tags and objectives at runtime (matched against code only).
const SCRIPT_TAG_CALL = /\??\.\s*addTag\s*\(\s*/g;
const SCRIPT_OBJECTIVE_CALL = /\??\.\s*addObjective\s*\(\s*/g;
/** Files that can reference definitions, scanned for find-references and rename. */
const SEARCHABLE_FILE = /\.(mcfunction|json|lang|js|mjs|ts)$/i;
const SCRIPT_FILE = /\.(js|mjs|ts)$/i;
const COMMAND_ARRAY_KEYS = new Set(["on_entry", "on_exit"]);

/** Whether a JSON string at this path holds a command (entity events, animation controllers, dialogue). */
export function isCommandPath(path: (string | number)[], value: string): boolean {
  const keys = path.filter((p): p is string => typeof p === "string");
  const last = keys[keys.length - 1];
  if (last === "command" && (keys.includes("run_command") || keys.includes("queue_command"))) return true;
  if (last === "commands" || last === "on_open_commands" || last === "on_close_commands") return true;
  if (!value.startsWith("/")) return false;
  return COMMAND_ARRAY_KEYS.has(last) || keys.includes("timeline");
}

/** For each index of a JSON string's decoded value (and one past the end), its offset in the raw contents. */
export function decodeOffsets(raw: string): number[] {
  const offsets: number[] = [];
  let i = 0;
  while (i < raw.length) {
    offsets.push(i);
    if (raw[i] === "\\") i += raw[i + 1] === "u" ? 6 : 2;
    else i++;
  }
  offsets.push(raw.length);
  return offsets;
}

/**
 * Each command string in a file (mcfunction lines, or decoded JSON command values), with a function that
 * maps an index into the command to its document offset.
 */
function forEachCommandString(
  file: string,
  text: string,
  callback: (command: string, toSource: (index: number) => number) => void
) {
  if (file.toLowerCase().endsWith(".mcfunction")) {
    let lineStart = 0;
    for (const line of text.split("\n")) {
      const start = lineStart;
      callback(line.replace(/\r$/, ""), (index) => start + index);
      lineStart += line.length + 1;
    }
    return;
  }
  visit(
    text,
    {
      onLiteralValue: (value, offset, length, _line, _character, pathSupplier) => {
        if (typeof value === "string" && isCommandPath(pathSupplier(), value)) {
          // Match against the decoded value so escaped quotes (\") read as quotes, then map back through escapes.
          const offsets = decodeOffsets(text.substring(offset + 1, offset + length - 1));
          callback(value, (index) => offset + 1 + offsets[Math.max(0, Math.min(index, offsets.length - 1))]);
        }
      },
    },
    { allowTrailingComma: true, disallowComments: false }
  );
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

export { DEFAULT_CASE_SENSITIVE, pathKey, isUnder };

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.substring(0, i) : "";
}

function basename(path: string): string {
  return path.substring(path.lastIndexOf("/") + 1);
}

function offsetToPosition(text: string, offset: number): { line: number; character: number } {
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: offset - lineStart };
}

function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.substring(1, value.length - 1)
    : value;
}

/** Parse JSON that may contain comments or trailing commas, as Minecraft accepts. */
export function parseLenientJson(text: string): unknown {
  const errors: ParseError[] = [];
  return parse(text, errors, { allowTrailingComma: true, disallowComments: false });
}

function versionArrayToString(value: unknown): string | undefined {
  if (Array.isArray(value) && value.length >= 2 && value.every((v) => typeof v === "number")) {
    return value.slice(0, 3).join(".");
  }
  return typeof value === "string" && /^\d+\.\d+/.test(value) ? value : undefined;
}

function manifestHasScripts(manifest: any): boolean {
  return (
    Array.isArray(manifest?.modules) &&
    manifest.modules.some((m: any) => m?.type === "script" || m?.type === "javascript")
  );
}

function packTypeFromManifest(manifest: any): PackType {
  return getManifestPackType(manifest);
}

type RecordKind = "function" | "entity" | "item" | "block" | "tag" | "objective" | "lang";

/** A file's parse result, committed to the index only if no newer change to the file started meanwhile. */
interface IParsedFile {
  /** True for files that can reference definitions (see SEARCHABLE_FILE). */
  searchable: boolean;
  records: IDefinitionRecord[];
}

/** One definition found in a file. Every location is kept so duplicates survive the removal of one copy. */
interface IDefinitionRecord {
  kind: RecordKind;
  name: string;
  location: IDefinitionLocation;
  entity?: IEntityDefinition;
  language?: string;
}

/** Path used for definitions declared in .mcdefinitions rather than in a file. */
export const DECLARED_DEFINITION_PATH = ".mcdefinitions";

/**
 * The index of one project (one workspace root). The public maps hold the active definition for each
 * name: the first indexed location, or a .mcdefinitions declaration when no file defines it. All
 * locations are kept per file, so removing one duplicate makes the next one active.
 */
export class WorkspaceIndex implements IWorkspaceIndexProvider {
  public packs: IPackInfo[] = [];
  public functions = new Map<string, IDefinitionLocation>();
  public entities = new Map<string, IEntityDefinition>();
  public items = new Map<string, IDefinitionLocation>();
  public blocks = new Map<string, IDefinitionLocation>();
  public tags = new Map<string, IDefinitionLocation>();
  public objectives = new Map<string, IDefinitionLocation>();
  /** Localization keys by language file name (e.g. "en_US") → key → location. */
  public langKeys = new Map<string, Map<string, IDefinitionLocation>>();
  public attributes: McAttributes = new Map();
  public definitions: McDefinitions = new Map();
  public ignore: IMcIgnore = parseMcIgnore("");
  public roots: string[] = [];
  /** Every indexed file that can reference definitions (see SEARCHABLE_FILE). */
  public files = new Set<string>();

  private readonly excludedFolders: Set<string>;
  /** Whether paths that differ only in case are different files. */
  public readonly caseSensitive: boolean;
  /** Definition records by path key (see pathKey). */
  private records = new Map<string, IDefinitionRecord[]>();
  /** The path stored in `files` for each path key, so a differently-cased event finds the same entry. */
  private readonly filePaths = new Map<string, string>();
  /** Bumped by every update or removal of a path, so a slower, older update of it isn't committed. */
  private readonly generations = new Map<string, number>();
  private overlay?: WorkspaceOverlay;
  private nestedRoots: string[] = [];

  constructor(
    private readonly fs: IWorkspaceFileSystem,
    options: IWorkspaceIndexOptions = {}
  ) {
    this.excludedFolders = new Set((options.excludedFolders ?? DEFAULT_EXCLUDED_FOLDERS).map((f) => f.toLowerCase()));
    this.caseSensitive = options.caseSensitive ?? DEFAULT_CASE_SENSITIVE;
  }

  /** A comparison key for a path under this index's case rules; equal keys name the same file. */
  public pathKey(path: string): string {
    return pathKey(normalizePath(path), this.caseSensitive);
  }

  /** Whether a path is inside a root under this index's case rules. */
  public isUnder(path: string, root: string): boolean {
    return isUnder(normalizePath(path), normalizePath(root), this.caseSensitive);
  }

  public indexFor(): WorkspaceIndex {
    return this;
  }

  public all(): WorkspaceIndex[] {
    return [this];
  }

  /** Rebuild the index from the given workspace folders, which are treated as one project. */
  public async build(roots: string[], options: IWorkspaceBuildOptions = {}): Promise<void> {
    this.clear();
    this.roots = roots.map(normalizePath);
    this.overlay = options.overlay;
    this.nestedRoots = (options.nestedRoots ?? []).map(normalizePath);

    const allFiles: string[] = [];
    const seen = new Set<string>();
    const addFile = (file: string) => {
      const normalized = normalizePath(file);
      const key = this.pathKey(normalized);
      if (!seen.has(key) && this.ownsPath(normalized)) {
        seen.add(key);
        allFiles.push(normalized);
      }
    };
    for (const root of this.roots) {
      (await this.fs.listFiles(root)).forEach(addFile);
    }
    (options.overlayPaths ?? []).forEach(addFile);

    // Project configuration files apply only at workspace roots; ones in nested folders (samples, archives) are
    // ignored so they can't change settings or suppress content for the whole project.
    const rootKeys = new Set(this.roots.map((root) => this.pathKey(root.replace(/\/+$/, ""))));
    let ignoreText = "";
    for (const file of allFiles) {
      if (!rootKeys.has(this.pathKey(dirname(file)))) continue;
      const name = basename(file).toLowerCase();
      if (name === ".mcattributes") {
        parseMcAttributes((await this.read(file)) ?? "").forEach((v, k) => this.attributes.set(k, v));
      } else if (name === ".mcdefinitions") {
        mergeMcDefinitions(this.definitions, parseMcDefinitions((await this.read(file)) ?? ""));
      } else if (name === ".mcignore") {
        ignoreText += ((await this.read(file)) ?? "") + "\n";
      }
    }
    this.ignore = parseMcIgnore(ignoreText, this.caseSensitive);

    // Packs first. Every excluded folder name applies to a manifest's path, whatever packs were found before it, so a
    // copy of a pack in a build output folder doesn't start a pack; then files are filtered by the pack-aware rule.
    for (const file of allFiles) {
      if (this.isPackManifest(file)) {
        const pack = await this.readManifest(file);
        if (pack) this.packs.push(pack);
      }
    }
    // Longest root first, so nested packs resolve to the innermost manifest.
    this.packs.sort((a, b) => b.root.length - a.root.length);
    const files = allFiles.filter((f) => !this.isExcluded(f));

    for (const file of files) {
      const generation = this.nextGeneration(file);
      const parsed = await this.parseFile(file);
      if (this.generations.get(this.pathKey(file)) === generation) this.commitFile(file, parsed);
    }
    this.refresh();
  }

  public clear() {
    // Invalidate updates still reading the disk, so they can't add records to the cleared index.
    this.generations.forEach((generation, file) => this.generations.set(file, generation + 1));
    this.packs = [];
    this.records.clear();
    this.files.clear();
    this.filePaths.clear();
    this.attributes = new Map();
    this.definitions = new Map();
    this.ignore = parseMcIgnore("");
    this.refresh();
  }

  /** True when the file is ignored by .mcignore or lives in an excluded folder (see isInExcludedFolder). */
  public isExcluded(path: string, packAware = true): boolean {
    const relative = this.toRelative(normalizePath(path));
    return (
      this.isInExcludedFolder(path, packAware) || (this.ignore.patternCount > 0 && this.ignore.isIgnored(relative))
    );
  }

  /**
   * True when the file lives in an excluded folder: any excluded folder name above its pack's root (or anywhere,
   * outside packs, or when packAware is false), but only node_modules or .git inside the pack.
   */
  public isInExcludedFolder(path: string, packAware = true): boolean {
    const normalized = normalizePath(path);
    const segments = this.toRelative(normalized).split("/");
    const pack = packAware ? this.getPackForFile(normalized) : undefined;
    const packDepth = pack ? this.toRelative(`${pack.root}/x`).split("/").length - 1 : segments.length;
    return segments.some((segment, i) =>
      (i < packDepth ? this.excludedFolders : PACK_EXCLUDED_FOLDERS).has(segment.toLowerCase())
    );
  }

  /**
   * Whether a file is a manifest that discovery reads to find a pack. Every excluded folder name applies, with no
   * pack exception, so the answer doesn't depend on which packs were found first.
   */
  public isPackManifest(path: string): boolean {
    return basename(path).toLowerCase() === "manifest.json" && !this.isExcluded(path, false);
  }

  /** Whether the index searches this file for references. */
  public hasFile(path: string): boolean {
    return this.filePaths.has(this.pathKey(path));
  }

  public getPackForFile(path: string): IPackInfo | undefined {
    const normalized = normalizePath(path);
    return this.packs.find((p) => isUnder(normalized, p.root, this.caseSensitive));
  }

  /** Path of a file relative to its pack root (e.g. "functions/setup.mcfunction"). */
  public getPackRelativePath(path: string): string | undefined {
    const pack = this.getPackForFile(path);
    return pack ? normalizePath(path).substring(pack.root.length + 1) : undefined;
  }

  /** Definition IDs of the given kind, including ones declared in .mcdefinitions. */
  public getIds(kind: DefinitionKind): string[] {
    switch (kind) {
      case "function":
        return Array.from(this.functions.keys());
      case "entity":
        return Array.from(this.entities.keys());
      case "item":
        return Array.from(this.items.keys());
      case "block":
        return Array.from(this.blocks.keys());
      case "tag":
        return Array.from(this.tags.keys());
      case "objective":
        return Array.from(this.objectives.keys());
      case "family": {
        const families = new Set<string>(this.definitions.get("family")?.include ?? []);
        this.entities.forEach((e) => e.families.forEach((f) => families.add(f)));
        return Array.from(families);
      }
      case "event": {
        const events = new Set<string>();
        this.entities.forEach((e) => e.events.forEach((ev) => events.add(ev)));
        return Array.from(events);
      }
    }
  }

  /** Every file location that defines the name, in index order (duplicates included). */
  public getDefinitionLocations(
    kind: "function" | "entity" | "item" | "block" | "tag" | "objective",
    name: string
  ): IDefinitionLocation[] {
    const locations: IDefinitionLocation[] = [];
    this.records.forEach((records) =>
      records.forEach((r) => r.kind === kind && r.name === name && locations.push(r.location))
    );
    return locations;
  }

  /** Every indexed file definition of the kind (duplicates in other packs included), with its location. */
  public getAllDefinitions(kind: "entity" | "item" | "block"): { name: string; location: IDefinitionLocation }[] {
    const result: { name: string; location: IDefinitionLocation }[] = [];
    this.records.forEach((records) =>
      records.forEach((r) => r.kind === kind && result.push({ name: r.name, location: r.location }))
    );
    return result;
  }

  /** Localization keys defined in one .lang file (matched with the file system's case rules). */
  public getLangKeysInFile(path: string): string[] {
    return (this.records.get(this.pathKey(path)) ?? []).filter((r) => r.kind === "lang").map((r) => r.name);
  }

  /**
   * Re-index a single file after it changes. The file is parsed on its own and committed only if no later
   * update or removal of the same path started meanwhile, so overlapping reads can't apply out of order
   * and a removal can't be undone by an update that was still reading the disk. Without text, the file is
   * read here (after the generation is taken), and a file that is gone is removed from the index.
   * Resolves to whether the defined names changed (see `refresh()`), so callers know when other files'
   * diagnostics may be stale.
   */
  public updateFile(path: string, text?: string): Promise<boolean> {
    return this.update(path, text, true);
  }

  private async update(path: string, text: string | undefined, refresh: boolean): Promise<boolean> {
    const normalized = normalizePath(path);
    const generation = this.nextGeneration(normalized);
    if (this.isExcluded(normalized)) {
      this.forgetFile(normalized);
      return refresh && this.refresh();
    }
    const current = text ?? (await this.read(normalized));
    const parsed = current === undefined ? undefined : await this.parseFile(normalized, current);
    if (this.generations.get(this.pathKey(normalized)) !== generation) return false;
    this.forgetFile(normalized);
    if (parsed) this.commitFile(normalized, parsed);
    return refresh && this.refresh();
  }

  /**
   * Re-indexes several files (see updateFile) with one rebuild of the symbol maps at the end, so a folder of files
   * arriving at once costs one rebuild. Resolves to whether the defined names changed.
   */
  public async updateFiles(paths: string[]): Promise<boolean> {
    for (const path of paths) await this.update(path, undefined, false);
    return this.refresh();
  }

  /** Removes a file from the index; returns whether the defined names changed. */
  public removeFile(path: string): boolean {
    const normalized = normalizePath(path);
    this.nextGeneration(normalized);
    this.forgetFile(normalized);
    return this.refresh();
  }

  /**
   * Removes paths that were deleted: files, or folders and everything in them, with one rebuild of the symbol maps.
   * A folder move can be reported only as an event for the folder, so its files go too, including updates of them
   * still reading the disk (which would otherwise commit a file that no longer exists), and any pack whose root was
   * inside. Each tracked path is checked once against all the deleted paths. Returns whether the defined names changed.
   */
  public removePaths(paths: string[]): boolean {
    if (paths.length === 0) return false;
    const deleted = new Set(paths.map((path) => this.pathKey(path)));
    // Keys are already folded to this index's case rule, so a key and its parent folders compare exactly.
    const isGone = (key: string) => {
      for (let folder = key; folder.length > 0; folder = folder.substring(0, folder.lastIndexOf("/"))) {
        if (deleted.has(folder)) return true;
        if (!folder.includes("/")) return false;
      }
      return false;
    };
    this.generations.forEach((generation, key) => {
      if (isGone(key)) this.generations.set(key, generation + 1);
    });
    const files = new Set<string>();
    this.filePaths.forEach((path, key) => isGone(key) && files.add(path));
    this.records.forEach((records, key) => isGone(key) && files.add(records[0]?.location.path ?? key));
    const packs = this.packs.filter((pack) => !isGone(this.pathKey(pack.root)));
    if (files.size === 0 && packs.length === this.packs.length) return false;
    this.packs = packs;
    files.forEach((file) => this.forgetFile(file));
    return this.refresh();
  }

  /** Whether a pack's root is the path or inside it, so deleting the path changes the packs. */
  public hasPackAt(path: string): boolean {
    const key = this.pathKey(path);
    return this.packs.some((pack) => this.pathKey(pack.root) === key || this.isUnder(pack.root, path));
  }

  /** Read a file's text, preferring unsaved editor text when an overlay is set. */
  public async readText(path: string): Promise<string | undefined> {
    return this.read(path);
  }

  /** Whether a file exists, or undefined when the file system can't tell. */
  public async exists(path: string): Promise<boolean | undefined> {
    return this.fs.exists?.(path);
  }

  private async read(path: string): Promise<string | undefined> {
    return this.overlay?.(path) ?? (await this.fs.readFile(path));
  }

  private forgetFile(path: string) {
    const key = this.pathKey(path);
    const stored = this.filePaths.get(key);
    if (stored !== undefined) this.files.delete(stored);
    this.filePaths.delete(key);
    this.records.delete(key);
  }

  /** Start a new update or removal of the path; any earlier one still in flight is now stale. */
  private nextGeneration(path: string): number {
    const key = this.pathKey(path);
    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);
    return generation;
  }

  private commitFile(file: string, parsed: IParsedFile) {
    const key = this.pathKey(file);
    if (parsed.searchable) {
      this.files.add(file);
      this.filePaths.set(key, file);
    }
    if (parsed.records.length > 0) this.records.set(key, parsed.records);
  }

  private ownsPath(path: string): boolean {
    if (this.roots.length > 0 && !this.roots.some((root) => this.isUnder(path, root))) return false;
    return !this.nestedRoots.some((root) => this.isUnder(path, root));
  }

  private toRelative(path: string): string {
    for (const root of this.roots) {
      if (this.isUnder(path, root)) {
        return path.substring(root.length + 1);
      }
    }
    return path;
  }

  private async readManifest(file: string): Promise<IPackInfo | undefined> {
    const manifest = parseLenientJson((await this.read(file)) ?? "") as any;
    if (!manifest || typeof manifest !== "object" || !manifest.header) {
      return undefined;
    }
    return {
      root: dirname(file),
      type: packTypeFromManifest(manifest),
      name: typeof manifest.header.name === "string" ? manifest.header.name : undefined,
      uuid: typeof manifest.header.uuid === "string" ? manifest.header.uuid : undefined,
      minEngineVersion: versionArrayToString(manifest.header.min_engine_version),
      hasScripts: manifestHasScripts(manifest),
      dependencies: Array.isArray(manifest.dependencies)
        ? manifest.dependencies.map((d: any) => d?.uuid).filter((u: unknown): u is string => typeof u === "string")
        : [],
      version: versionArrayToString(manifest.header.version),
      dependencyVersions: Object.fromEntries(
        (Array.isArray(manifest.dependencies) ? manifest.dependencies : [])
          .filter((d: any) => typeof d?.uuid === "string" && versionArrayToString(d.version))
          .map((d: any) => [d.uuid, versionArrayToString(d.version)])
      ),
    };
  }

  /** Parse a file's definitions without touching the index, so the caller decides whether to commit them. */
  private async parseFile(file: string, providedText?: string): Promise<IParsedFile> {
    const parsed: IParsedFile = { searchable: false, records: [] };
    const records = parsed.records;
    const pack = this.getPackForFile(file);
    const relative = pack ? file.substring(pack.root.length + 1) : undefined;
    const lower = file.toLowerCase();

    if (SCRIPT_FILE.test(lower)) {
      // Only scripts that Minecraft runs (a behavior pack with a script module) create tags and objectives.
      if (!pack?.hasScripts) return parsed;
      parsed.searchable = true;
      const text = providedText ?? (await this.read(file)) ?? "";
      const scan = scanScript(text);
      const api = analyzeScriptApi(text, scan);
      if (!api) return parsed;
      this.recordScriptArguments(records, "tag", SCRIPT_TAG_CALL, file, text, scan, api);
      this.recordScriptArguments(records, "objective", SCRIPT_OBJECTIVE_CALL, file, text, scan, api);
      // A static runCommand("tag @s add x") creates a tag too; the language service renames it with the same rule.
      for (const command of findStaticScriptStrings(text, scan, SCRIPT_COMMAND_CALL, (m) => api.isApiCall(m.index))) {
        this.indexCommand(records, file, text, command.value, (index) => command.offsets[index]);
      }
      return parsed;
    }

    // JSON outside a discovered behavior or resource pack (tooling, package.json, ...) is not Bedrock content, so
    // generic keys such as "item" there must not count as references.
    parsed.searchable =
      SEARCHABLE_FILE.test(lower) &&
      (!lower.endsWith(".json") || pack?.type === "behavior" || pack?.type === "resource");

    if (lower.endsWith(".mcfunction")) {
      const text = providedText ?? (await this.read(file)) ?? "";
      // Only behavior pack functions run, so loose examples and resource pack files define nothing.
      if (pack?.type === "behavior" && relative?.toLowerCase().startsWith("functions/")) {
        const name = relative.substring("functions/".length, relative.length - ".mcfunction".length);
        records.push({ kind: "function", name, location: { path: file, line: 0, character: 0 } });
        this.indexCommandText(records, file, text);
      }
      return parsed;
    }

    if (lower.endsWith(".lang")) {
      const language = basename(file).replace(/\.lang$/i, "");
      for (const entry of parseLangFile(providedText ?? (await this.read(file)) ?? "").entries) {
        records.push({
          kind: "lang",
          language,
          name: entry.key,
          location: { path: file, line: entry.line - 1, character: entry.keyStart },
        });
      }
      return parsed;
    }

    if (!lower.endsWith(".json") || !pack || pack.type !== "behavior") {
      return parsed;
    }

    const text = providedText ?? (await this.read(file)) ?? "";
    const folder = relative!.split("/")[0].toLowerCase();
    const rootKey =
      folder === "entities"
        ? "minecraft:entity"
        : folder === "items"
          ? "minecraft:item"
          : folder === "blocks"
            ? "minecraft:block"
            : undefined;

    if (rootKey) {
      const tree = parseTree(text, [], { allowTrailingComma: true });
      const idNode = tree ? findNodeAtLocation(tree, [rootKey, "description", "identifier"]) : undefined;
      const id = idNode?.type === "string" ? (idNode.value as string) : undefined;
      if (id) {
        const pos = offsetToPosition(text, idNode!.offset);
        const location = { path: file, line: pos.line, character: pos.character };
        if (folder === "entities") {
          const entity = { id, location, ...this.readEntityDetails(tree!, rootKey) };
          records.push({ kind: "entity", name: id, location, entity });
        } else {
          records.push({ kind: folder === "items" ? "item" : "block", name: id, location });
        }
      }
    }

    // Commands embedded in JSON (entity events, animation controllers, dialogue) can create tags and objectives.
    this.indexCommandText(records, file, text);
    return parsed;
  }

  private readEntityDetails(tree: JsonNode, rootKey: string): { events: string[]; families: string[] } {
    const events: string[] = [];
    const families = new Set<string>();
    const eventsNode = findNodeAtLocation(tree, [rootKey, "events"]);
    eventsNode?.children?.forEach((prop) => {
      const key = prop.children?.[0]?.value;
      if (typeof key === "string") events.push(key);
    });

    const addFamilies = (componentsNode: JsonNode | undefined) => {
      const family = componentsNode
        ? findNodeAtLocation(componentsNode, ["minecraft:type_family", "family"])
        : undefined;
      const value = family ? getNodeValue(family) : undefined;
      if (Array.isArray(value)) value.forEach((f) => typeof f === "string" && families.add(f));
    };
    addFamilies(findNodeAtLocation(tree, [rootKey, "components"]));
    findNodeAtLocation(tree, [rootKey, "component_groups"])?.children?.forEach((group) =>
      addFamilies(group.children?.[1])
    );

    return { events, families: Array.from(families) };
  }

  private indexCommandText(records: IDefinitionRecord[], file: string, text: string) {
    forEachCommandString(file, text, (command, toSource) => this.indexCommand(records, file, text, command, toSource));
  }

  /** Record the tags and objectives a command creates; toSource maps a command offset to the file text. */
  private indexCommand(
    records: IDefinitionRecord[],
    file: string,
    text: string,
    command: string,
    toSource: (index: number) => number
  ) {
    if (!/\b(?:tag|scoreboard)\b/.test(command)) return;
    // Only real command boundaries count, so "say tag @s add x" creates nothing.
    for (const segment of getExecutedCommandSegments(command)) {
      const own = segment.text.substring(0, segment.ownLength);
      for (const [kind, pattern] of [
        ["tag", TAG_ADD_PATTERN],
        ["objective", OBJECTIVE_ADD_PATTERN],
      ] as [RecordKind, RegExp][]) {
        const match = pattern.exec(own);
        const name = match ? unquote(match[1]) : "";
        if (match && name) {
          // The name's own first character, past an opening quote, which JSON and scripts spell \" (two characters).
          const quote = match[1].startsWith('"') ? 1 : 0;
          const pos = offsetToPosition(text, toSource(segment.offset + match[0].length - match[1].length + quote));
          records.push({ kind, name, location: { path: file, line: pos.line, character: pos.character } });
        }
      }
    }
  }

  /** Record the static string argument of each script call whose receiver is proven to be a Script API value. */
  private recordScriptArguments(
    records: IDefinitionRecord[],
    kind: RecordKind,
    call: RegExp,
    file: string,
    text: string,
    scan: IScriptScan,
    api: IScriptApiScope
  ) {
    for (const { value, offsets } of findStaticScriptStrings(text, scan, call, (m) => api.isApiCall(m.index))) {
      if (!value) continue;
      const pos = offsetToPosition(text, offsets[0]);
      records.push({ kind, name: value, location: { path: file, line: pos.line, character: pos.character } });
    }
  }

  private mapFor(kind: "function" | "item" | "block" | "tag" | "objective"): Map<string, IDefinitionLocation> {
    switch (kind) {
      case "function":
        return this.functions;
      case "item":
        return this.items;
      case "block":
        return this.blocks;
      case "tag":
        return this.tags;
      case "objective":
        return this.objectives;
    }
  }

  /**
   * Recompute the active definition for every name from the per-file records and .mcdefinitions. Returns
   * whether what diagnostics depend on changed: the defined names, entity events and families, and lang
   * keys per language. Moving a definition within its file (as typing above it does) doesn't count.
   */
  private refresh(): boolean {
    this.functions.clear();
    this.entities.clear();
    this.items.clear();
    this.blocks.clear();
    this.tags.clear();
    this.objectives.clear();
    this.langKeys.clear();
    this.records.forEach((records) => {
      for (const record of records) {
        if (record.kind === "lang") {
          const keys = this.langKeys.get(record.language!) ?? new Map<string, IDefinitionLocation>();
          keys.set(record.name, record.location);
          this.langKeys.set(record.language!, keys);
        } else if (record.kind === "entity") {
          if (!this.entities.has(record.name)) this.entities.set(record.name, record.entity!);
        } else {
          const map = this.mapFor(record.kind);
          if (!map.has(record.name)) map.set(record.name, record.location);
        }
      }
    });
    this.applyDefinitions();
    const signature = this.computeDefinitionsSignature();
    const changed = signature !== this.definitionsSignature;
    this.definitionsSignature = signature;
    return changed;
  }

  private definitionsSignature = "";

  private computeDefinitionsSignature(): string {
    const names = (map: Map<string, unknown>) => Array.from(map.keys()).sort().join("\n");
    const entities = Array.from(this.entities.values())
      .map((e) => `${e.id}|${[...e.events].sort().join(",")}|${[...e.families].sort().join(",")}`)
      .sort();
    const lang = Array.from(this.langKeys.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([language, keys]) => `${language}:${names(keys)}`);
    return [
      names(this.functions),
      names(this.items),
      names(this.blocks),
      names(this.tags),
      names(this.objectives),
      entities.join("\n"),
      lang.join("\u0000"),
    ].join("\u0001");
  }

  /** Merge .mcdefinitions declarations (and exclusions) into the active definitions. */
  private applyDefinitions() {
    const declared: IDefinitionLocation = { path: DECLARED_DEFINITION_PATH, line: 0, character: 0 };
    const apply = (kind: string, map: Map<string, IDefinitionLocation>) => {
      const set = this.definitions.get(kind);
      set?.include.forEach((v) => !map.has(v) && map.set(v, declared));
      set?.exclude.forEach((v) => map.delete(v));
    };
    apply("tag", this.tags);
    apply("objective", this.objectives);
    apply("item", this.items);
    apply("block", this.blocks);
    const entities = this.definitions.get("entity");
    entities?.include.forEach((id) => {
      if (!this.entities.has(id)) this.entities.set(id, { id, location: declared, events: [], families: [] });
    });
    entities?.exclude.forEach((id) => this.entities.delete(id));
  }
}

/**
 * One WorkspaceIndex per workspace root. Each root is its own project, so .mcignore, .mcattributes,
 * .mcdefinitions, and the definitions they affect never leak between roots. A file belongs to the
 * innermost root that contains it.
 */
export class WorkspaceIndexSet implements IWorkspaceIndexProvider {
  private indexes: WorkspaceIndex[] = [];
  private fallback: WorkspaceIndex;
  /** Events journaled for each build in flight, replayed onto its indexes before they are swapped in. */
  private readonly journals = new Set<IFileEvent[]>();

  constructor(
    private readonly fs: IWorkspaceFileSystem,
    private readonly options: IWorkspaceIndexOptions = {}
  ) {
    this.fallback = new WorkspaceIndex(fs, options);
  }

  /**
   * Build fresh indexes for the roots, then swap them in at once, so readers never see a partial index.
   * File updates and removals that arrive while the build runs are applied to the current indexes right
   * away and journaled, then replayed onto the new indexes before the swap, so a change made after the
   * scan read a file isn't lost.
   */
  public async build(roots: string[], options: Omit<IWorkspaceBuildOptions, "nestedRoots"> = {}): Promise<void> {
    const journal: IFileEvent[] = [];
    this.journals.add(journal);
    try {
      // Each root gets its own file system's case rule, so a case-sensitive volume keeps Foo.json and foo.json
      // (and roots that differ only in case) apart even when other roots are case-insensitive.
      const unique: { root: string; caseSensitive: boolean }[] = [];
      for (const root of roots.map(normalizePath)) {
        const caseSensitive = await this.caseSensitivityOf(root);
        const duplicate = unique.some((u) => {
          const sensitive = caseSensitive && u.caseSensitive;
          return pathKey(u.root, sensitive) === pathKey(root, sensitive);
        });
        if (!duplicate) unique.push({ root, caseSensitive });
      }
      const normalized = unique.map((u) => u.root);
      const next: WorkspaceIndex[] = [];
      for (const { root, caseSensitive } of unique) {
        const index = new WorkspaceIndex(this.fs, { ...this.options, caseSensitive });
        await index.build([root], { ...options, nestedRoots: normalized.filter((r) => index.isUnder(r, root)) });
        next.push(index);
      }
      next.sort((a, b) => b.roots[0].length - a.roots[0].length);
      const fallback = new WorkspaceIndex(this.fs, this.options);
      for (let event = journal.shift(); event; event = journal.shift()) {
        const target = WorkspaceIndexSet.ownerOf(next, event.path) ?? fallback;
        if (event.tree) [...next, fallback].forEach((index) => index.removePaths([event!.path]));
        else if (event.removed) target.removeFile(event.path);
        else await target.updateFile(event.path, event.text);
      }
      this.indexes = next;
      this.fallback = fallback;
    } finally {
      this.journals.delete(journal);
    }
  }

  public indexFor(path?: string): WorkspaceIndex {
    if (path === undefined) return this.indexes[0] ?? this.fallback;
    return WorkspaceIndexSet.ownerOf(this.indexes, path) ?? this.fallback;
  }

  /** The index with the longest root containing the path (indexes are kept sorted longest root first). */
  private static ownerOf(indexes: WorkspaceIndex[], path: string): WorkspaceIndex | undefined {
    return indexes.find((index) => index.isUnder(path, index.roots[0]));
  }

  public all(): WorkspaceIndex[] {
    return this.indexes.length > 0 ? this.indexes : [this.fallback];
  }

  /**
   * Whether paths that differ only in case are different files at a path: the rule of the root that is or
   * contains it, or the platform default outside every root.
   */
  public caseSensitiveFor(path: string): boolean {
    const normalized = normalizePath(path);
    const owner = this.indexes.find(
      (index) =>
        index.pathKey(index.roots[0]) === index.pathKey(normalized) || index.isUnder(normalized, index.roots[0])
    );
    return (owner ?? this.fallback).caseSensitive;
  }

  private async caseSensitivityOf(root: string): Promise<boolean> {
    if (this.options.caseSensitive !== undefined) return this.options.caseSensitive;
    try {
      return (await this.fs.isCaseSensitive?.(root)) ?? DEFAULT_CASE_SENSITIVE;
    } catch {
      return DEFAULT_CASE_SENSITIVE;
    }
  }

  public updateFile(path: string, text?: string): Promise<boolean> {
    this.journals.forEach((journal) => journal.push({ path, text }));
    return this.indexFor(path).updateFile(path, text);
  }

  public removeFile(path: string): boolean {
    this.journals.forEach((journal) => journal.push({ path, removed: true }));
    return this.indexFor(path).removeFile(path);
  }

  /** Re-indexes several files with one symbol rebuild per index (see WorkspaceIndex.updateFiles). */
  public async updateFiles(paths: string[]): Promise<boolean> {
    this.journals.forEach((journal) => paths.forEach((path) => journal.push({ path })));
    const byIndex = new Map<WorkspaceIndex, string[]>();
    for (const path of paths) {
      const index = this.indexFor(path);
      const group = byIndex.get(index);
      if (group) group.push(path);
      else byIndex.set(index, [path]);
    }
    let changed = false;
    for (const [index, group] of byIndex) changed = (await index.updateFiles(group)) || changed;
    return changed;
  }

  /** Removes deleted files or folders (see WorkspaceIndex.removePaths) from every index they could be in. */
  public removePaths(paths: string[]): boolean {
    this.journals.forEach((journal) => paths.forEach((path) => journal.push({ path, removed: true, tree: true })));
    return this.all()
      .map((index) => index.removePaths(paths))
      .some((changed) => changed);
  }

  /** Whether a pack's root is the path or inside it, in any index. */
  public hasPackAt(path: string): boolean {
    return this.all().some((index) => index.hasPackAt(path));
  }
}

interface IFileEvent {
  path: string;
  text?: string;
  removed?: boolean;
  /** A removed path that may be a folder (see removePaths). */
  tree?: boolean;
}
