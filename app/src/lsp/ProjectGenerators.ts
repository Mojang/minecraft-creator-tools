// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Pure project generators used by the language server and the VS Code client:
 * pack manifests, missing localization entries, and a project cheat sheet.
 * Nothing here touches the file system so it can be unit tested and reused by other hosts.
 */

import { applyEdits as applyJsoncEdits, modify as modifyJsonc, parse as parseJsonc, ParseError } from "jsonc-parser";
import { getExpectedLangKeys } from "../langcore/lang/LangLanguage";
import { IPackInfo, parseLenientJson, WorkspaceIndex } from "./WorkspaceIndex";

export interface IGeneratedManifests {
  behavior: object;
  resource: object;
}

export interface IManifestOptions {
  name: string;
  description?: string;
  /** Engine version such as "1.21.80". Extra build segments are dropped. */
  minEngineVersion: string;
  /** UUID factory; injected so callers can use crypto.randomUUID and tests can be deterministic. */
  createUuid: () => string;
}

/** Converts "1.26.60.5" into [1, 26, 60]. */
export function toEngineVersionTriple(version: string): [number, number, number] {
  const parts = version.split(".").map((p) => parseInt(p, 10));
  return [parts[0] || 1, parts[1] || 0, parts[2] || 0];
}

/** Creates a linked behavior pack + resource pack manifest pair (the behavior pack depends on the resource pack). */
export function generatePackManifests(options: IManifestOptions): IGeneratedManifests {
  const minEngine = toEngineVersionTriple(options.minEngineVersion);
  const description = options.description ?? "";
  const rpHeader = options.createUuid();
  const bpHeader = options.createUuid();

  const resource = {
    format_version: 2,
    header: {
      name: `${options.name} RP`,
      description,
      uuid: rpHeader,
      version: [1, 0, 0],
      min_engine_version: minEngine,
    },
    modules: [{ type: "resources", uuid: options.createUuid(), version: [1, 0, 0] }],
  };

  const behavior = {
    format_version: 2,
    header: {
      name: `${options.name} BP`,
      description,
      uuid: bpHeader,
      version: [1, 0, 0],
      min_engine_version: minEngine,
    },
    modules: [{ type: "data", uuid: options.createUuid(), version: [1, 0, 0] }],
    dependencies: [{ uuid: rpHeader, version: [1, 0, 0] }],
  };

  return { behavior, resource };
}

export interface IGeneratedFileChange {
  path: string;
  /** True when the file already exists and `text` should be appended; false when the file should be created. */
  append: boolean;
  /** When creating, replace an existing file. */
  overwrite?: boolean;
  text: string;
  /**
   * Set on an existing languages.json: the language to register. `text` was computed from the saved file, so
   * editors should apply addLanguageToLanguagesJson to the current (possibly unsaved) document text instead.
   */
  addLanguage?: string;
  /** Set on any texts/languages.json change (created or updated): the language it registers. */
  registersLanguage?: string;
}

/**
 * Adds a language to the text of a texts/languages.json file. Returns the new text, undefined when the language is
 * already listed, or an error when the text isn't a JSON array of language names (the text is left alone).
 */
export function addLanguageToLanguagesJson(currentText: string, language: string): { text?: string; error?: string } {
  const errors: ParseError[] = [];
  const languages = parseJsonc(currentText, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 || !Array.isArray(languages) || languages.some((l) => typeof l !== "string")) {
    return { error: "languages.json is not a JSON array of language names. Fix it, then try again." };
  }
  if (languages.includes(language)) return {};
  // Insert the element in place so comments, trailing commas, indentation, and line endings survive.
  const indent = /^([ \t]+)\S/m.exec(currentText)?.[1] ?? "  ";
  const edits = modifyJsonc(currentText, [languages.length], language, {
    isArrayInsertion: true,
    formattingOptions: {
      insertSpaces: !indent.startsWith("\t"),
      tabSize: indent.startsWith("\t") ? 1 : indent.length,
      eol: currentText.includes("\r\n") ? "\r\n" : "\n",
    },
  });
  return { text: applyJsoncEdits(currentText, edits) };
}

/**
 * Text to append to a line-based project file (.mcdefinitions, .mcattributes) so it contains `line`, keeping the
 * file's line endings. Returns undefined when the line is already present.
 */
export function getLineAppendText(currentText: string, line: string, eol = "\n"): string | undefined {
  if (currentText.split(/\r?\n/).some((l) => l.trim() === line)) return undefined;
  const separator = currentText.length > 0 && !currentText.endsWith("\n") ? eol : "";
  return separator + line + eol;
}

const DEFAULT_LANGUAGE = "en_US";

function titleCase(id: string): string {
  const name = id.includes(":") ? id.substring(id.indexOf(":") + 1) : id;
  return name
    .split(/[_\-./]+/)
    .filter((w) => w.length > 0)
    .map((w) => w.charAt(0).toUpperCase() + w.substring(1))
    .join(" ");
}

function isCustomId(id: string): boolean {
  return !id.startsWith("minecraft:");
}

function parentFolder(path: string): string {
  return path.substring(0, Math.max(0, path.lastIndexOf("/")));
}

/**
 * The resource pack that holds a behavior pack's localization: the resource pack its manifest depends on, or,
 * when it declares none, the only resource pack beside it (or in the project) when it's the only behavior pack
 * there. Anything else is ambiguous and returns a reason instead of guessing.
 */
export function resolveLinkedResourcePack(index: WorkspaceIndex, bp: IPackInfo): { rp?: IPackInfo; reason?: string } {
  const rps = index.packs.filter((p) => p.type === "resource");
  const deps = new Set((bp.dependencies ?? []).map((d) => d.toLowerCase()));
  const linked = rps.filter((rp) => rp.uuid && deps.has(rp.uuid.toLowerCase()));
  if (linked.length === 1) return { rp: linked[0] };
  if (linked.length > 1) return { reason: "its manifest depends on more than one resource pack" };

  const bps = index.packs.filter((p) => p.type === "behavior");
  const folder = parentFolder(bp.root);
  const siblingRps = rps.filter((rp) => parentFolder(rp.root) === folder);
  if (siblingRps.length === 1 && bps.filter((p) => parentFolder(p.root) === folder).length === 1) {
    return { rp: siblingRps[0] };
  }
  if (rps.length === 1 && bps.length === 1) return { rp: rps[0] };
  return rps.length === 0
    ? { reason: "the project has no resource pack" }
    : {
        reason:
          "its manifest doesn't depend on a resource pack and more than one could hold its localization. " +
          "Add the resource pack's header uuid to the behavior pack's manifest dependencies",
      };
}

/** Custom content that couldn't be assigned to a resource pack, so no localization was generated for it. */
export interface IUnresolvedLocalization {
  behaviorPack: string;
  reason: string;
  ids: string[];
}

interface ILocalizedContent {
  entities: Set<string>;
  blocks: Set<string>;
  items: Set<string>;
}

/** Custom client entities defined in a resource pack's entity/ folder. */
async function readClientEntityIds(index: WorkspaceIndex, rp: IPackInfo): Promise<string[]> {
  const entityRoot = `${rp.root}/entity`;
  const ids: string[] = [];
  for (const file of index.files) {
    if (!index.isUnder(file, entityRoot) || !file.toLowerCase().endsWith(".json")) continue;
    const json = parseLenientJson((await index.readText(file)) ?? "") as any;
    const id = json?.["minecraft:client_entity"]?.description?.identifier;
    if (typeof id === "string" && isCustomId(id)) ids.push(id);
  }
  return ids;
}

/**
 * Finds localization keys the game will look up for custom entities, blocks, and items that are not yet
 * defined, and returns the file changes that add them to texts/<language>.lang in the resource pack linked to
 * the pack that defines each one (see resolveLinkedResourcePack). Also creates texts/languages.json, or adds the
 * language to it, when needed. Changes are ordered by resource pack. Content whose resource pack is ambiguous is
 * listed in `unresolved` and described in `error`; changes for other packs are still returned.
 */
export async function getMissingLangEntryChanges(
  index: WorkspaceIndex,
  language = DEFAULT_LANGUAGE
): Promise<{
  changes: IGeneratedFileChange[];
  added: number;
  error?: string;
  unresolved?: IUnresolvedLocalization[];
}> {
  const byRp = new Map<IPackInfo, ILocalizedContent>();
  const unresolved = new Map<IPackInfo, IUnresolvedLocalization>();
  const contentFor = (rp: IPackInfo) => {
    let content = byRp.get(rp);
    if (!content) {
      content = { entities: new Set(), blocks: new Set(), items: new Set() };
      byRp.set(rp, content);
    }
    return content;
  };

  const kinds = [
    ["entity", "entities"],
    ["block", "blocks"],
    ["item", "items"],
  ] as const;
  const active = { entity: index.entities, block: index.blocks, item: index.items };
  for (const [kind, key] of kinds) {
    for (const def of index.getAllDefinitions(kind)) {
      // Names that .mcdefinitions excludes are no longer active.
      if (!isCustomId(def.name) || !active[kind].has(def.name)) continue;
      const pack = index.getPackForFile(def.location.path);
      if (!pack) continue;
      const resolved = pack.type === "resource" ? { rp: pack } : resolveLinkedResourcePack(index, pack);
      if (resolved.rp) {
        contentFor(resolved.rp)[key].add(def.name);
      } else {
        const entry = unresolved.get(pack) ?? { behaviorPack: pack.root, reason: resolved.reason ?? "", ids: [] };
        if (!entry.ids.includes(def.name)) entry.ids.push(def.name);
        unresolved.set(pack, entry);
      }
    }
  }
  for (const rp of index.packs.filter((p) => p.type === "resource")) {
    for (const id of await readClientEntityIds(index, rp)) contentFor(rp).entities.add(id);
  }

  const changes: IGeneratedFileChange[] = [];
  const errors: string[] = [];
  let added = 0;
  for (const rp of [...byRp.keys()].sort((a, b) => a.root.localeCompare(b.root))) {
    const content = byRp.get(rp)!;
    const result = await getPackLangChanges(index, rp, content, language);
    if (result.error) errors.push(result.error);
    changes.push(...result.changes);
    added += result.added;
  }

  const unresolvedList = [...unresolved.values()];
  for (const u of unresolvedList) {
    errors.push(
      `Couldn't tell which resource pack holds localization for ${u.behaviorPack}: ${u.reason}. No entries ` +
        `were added for ${u.ids.join(", ")}.`
    );
  }
  return {
    changes,
    added,
    ...(errors.length > 0 ? { error: errors.join(" ") } : {}),
    ...(unresolvedList.length > 0 ? { unresolved: unresolvedList } : {}),
  };
}

/**
 * The changes that add one resource pack's missing keys to its own .lang file and register the language in
 * languages.json. The registration is checked even when no keys are missing: Minecraft ignores a complete .lang
 * file whose language isn't listed there.
 */
async function getPackLangChanges(
  index: WorkspaceIndex,
  rp: IPackInfo,
  content: ILocalizedContent,
  language: string
): Promise<{ changes: IGeneratedFileChange[]; added: number; error?: string }> {
  const expected = getExpectedLangKeys({
    entities: [...content.entities],
    blocks: [...content.blocks],
    items: [...content.items],
  });
  const langPath = `${rp.root}/texts/${language}.lang`;
  const existing = new Set(index.getLangKeysInFile(langPath).map((k) => k.trim()));
  const missing = [...new Set(expected.map((e) => e.key))].filter((k) => !existing.has(k));

  const languagesPath = `${rp.root}/texts/languages.json`;
  const languagesText = await index.readText(languagesPath);
  let languagesChange: IGeneratedFileChange | undefined;
  if (languagesText === undefined) {
    languagesChange = {
      path: languagesPath,
      append: false,
      text: JSON.stringify([language], null, 2) + "\n",
      registersLanguage: language,
    };
  } else {
    const updated = addLanguageToLanguagesJson(languagesText, language);
    if (updated.error) {
      return {
        changes: [],
        added: 0,
        error: `${languagesPath} is not a JSON array of language names. Fix it, then try again.`,
      };
    }
    if (updated.text !== undefined) {
      languagesChange = {
        path: languagesPath,
        append: false,
        overwrite: true,
        text: updated.text,
        addLanguage: language,
        registersLanguage: language,
      };
    }
  }

  if (missing.length === 0) {
    return { changes: languagesChange ? [languagesChange] : [], added: 0 };
  }

  const langKey = index.pathKey(langPath);
  const existingLangFile = [...index.files].find((f) => index.pathKey(f) === langKey);
  const lines = missing.map((key) => `${key}=${defaultLangValue(key)}`);
  const changes: IGeneratedFileChange[] = [
    {
      path: existingLangFile ?? langPath,
      append: !!existingLangFile,
      text: (existingLangFile ? "\n" : "") + lines.join("\n") + "\n",
    },
  ];
  if (languagesChange) changes.push(languagesChange);
  return { changes, added: missing.length };
}

function defaultLangValue(key: string): string {
  const spawnEgg = /^item\.spawn_egg\.entity\.(.+)\.name$/.exec(key);
  if (spawnEgg) {
    return `Spawn ${titleCase(spawnEgg[1])}`;
  }
  const named = /^(?:entity|tile|item)\.(.+)\.name$/.exec(key);
  return named ? titleCase(named[1]) : "";
}

/** Builds a Markdown overview of everything the project defines: functions, tags, objectives, and content IDs. */
export function buildProjectCheatSheet(index: WorkspaceIndex): string {
  const out: string[] = ["# Minecraft project cheat sheet", ""];
  const relative = (path: string) => {
    const pack = index.getPackForFile(path);
    return pack ? `${pack.name ?? pack.root.split("/").pop()}/${path.substring(pack.root.length + 1)}` : path;
  };

  if (index.packs.length > 0) {
    out.push("## Packs", "", "| Pack | Type | Min engine version |", "| --- | --- | --- |");
    for (const p of index.packs) {
      out.push(`| ${p.name ?? p.root} | ${p.type} | ${p.minEngineVersion ?? ""} |`);
    }
    out.push("");
  }

  const section = (title: string, map: Map<string, { path: string; line: number }>, code = true) => {
    if (map.size === 0) return;
    out.push(`## ${title} (${map.size})`, "", "| Name | Defined in |", "| --- | --- |");
    for (const name of [...map.keys()].sort()) {
      const loc = map.get(name)!;
      out.push(`| ${code ? "`" + name + "`" : name} | ${relative(loc.path)}:${loc.line + 1} |`);
    }
    out.push("");
  };

  section("Functions", index.functions);
  section("Tags", index.tags);
  section("Scoreboard objectives", index.objectives);

  if (index.entities.size > 0) {
    out.push(`## Entities (${index.entities.size})`, "", "| Identifier | Families | Events |", "| --- | --- | --- |");
    for (const id of [...index.entities.keys()].sort()) {
      const e = index.entities.get(id)!;
      out.push(`| \`${id}\` | ${e.families.join(", ")} | ${e.events.map((ev) => "`" + ev + "`").join(", ")} |`);
    }
    out.push("");
  }

  section("Items", index.items);
  section("Blocks", index.blocks);

  if (out.length === 2) {
    out.push("No packs or definitions were found in this workspace.");
  }
  return out.join("\n");
}

export interface IScriptModuleDependency {
  moduleName: string;
  /** Version string from the manifest, e.g. "1.17.0" or "2.1.0-beta". */
  version: string;
  manifestPath: string;
}

export interface IScriptTypingsMismatch extends IScriptModuleDependency {
  /** Installed (node_modules) version, or the package.json range when not installed; undefined when absent. */
  installed?: string;
  /**
   * npm install spec for a published version that provides typings for the manifest version. Undefined until
   * published versions are known, or when none match; never fall back to the manifest version, because npm doesn't
   * publish bare beta versions like "2.11.0-beta".
   */
  installSpec?: string;
}

export interface IScriptModuleConflict {
  moduleName: string;
  /** Each distinct version with the manifests that request it, sorted by version. */
  versions: { version: string; manifestPaths: string[] }[];
}

/**
 * Finds script modules that different manifests request at different versions. One package.json can only install
 * one version of each module, so the caller has to pick one (or split the workspace). Results are sorted so they
 * don't depend on the order manifests were found in.
 */
export function findScriptModuleConflicts(dependencies: IScriptModuleDependency[]): IScriptModuleConflict[] {
  const byModule = new Map<string, Map<string, Set<string>>>();
  for (const dep of dependencies) {
    const versions = byModule.get(dep.moduleName) ?? new Map<string, Set<string>>();
    const paths = versions.get(dep.version) ?? new Set<string>();
    paths.add(dep.manifestPath);
    versions.set(dep.version, paths);
    byModule.set(dep.moduleName, versions);
  }
  const conflicts: IScriptModuleConflict[] = [];
  for (const moduleName of [...byModule.keys()].sort()) {
    const versions = byModule.get(moduleName)!;
    if (versions.size < 2) continue;
    conflicts.push({
      moduleName,
      versions: [...versions.keys()].sort().map((version) => ({
        version,
        manifestPaths: [...versions.get(version)!].sort(),
      })),
    });
  }
  return conflicts;
}

const SCRIPT_MODULE_NAME = /^@minecraft\/[a-z0-9][a-z0-9-]*$/;
const SCRIPT_MODULE_VERSION = /^\d+\.\d+\.\d+(-[a-z]+)?$/;
/** A safe npm install argument: module name plus a concrete version (no shell metacharacters). */
export const SAFE_INSTALL_SPEC = /^@minecraft\/[a-z0-9][a-z0-9-]*@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * Reads @minecraft/* script module dependencies from a pack manifest. Older non-npm module names, and names or
 * versions that aren't well formed (they end up in an npm command line), are ignored.
 */
export function getManifestScriptDependencies(manifestText: string, manifestPath: string): IScriptModuleDependency[] {
  const manifest = parseLenientJson(manifestText) as { dependencies?: unknown } | undefined;
  const deps = Array.isArray(manifest?.dependencies) ? manifest!.dependencies : [];
  const result: IScriptModuleDependency[] = [];
  for (const dep of deps as { module_name?: unknown; version?: unknown }[]) {
    if (typeof dep?.module_name === "string" && SCRIPT_MODULE_NAME.test(dep.module_name)) {
      const version = Array.isArray(dep.version) ? dep.version.join(".") : dep.version;
      if (typeof version === "string" && SCRIPT_MODULE_VERSION.test(version)) {
        result.push({ moduleName: dep.module_name, version, manifestPath });
      }
    }
  }
  return result;
}

const SEMVER_PREFIX = /^[\^~>=<\s]*/;

/** True when an installed npm version (or package.json range) provides typings for the manifest module version. */
export function scriptTypingsMatch(manifestVersion: string, installed: string): boolean {
  const want = manifestVersion.trim();
  const have = installed.replace(SEMVER_PREFIX, "").trim();
  const [wantBase, wantPre] = splitPrerelease(want);
  const [haveBase, havePre] = splitPrerelease(have);
  if (wantBase !== haveBase) return false;
  if (!wantPre) return !havePre;
  // "2.1.0-beta" in the manifest matches npm builds like "2.1.0-beta.1.21.90-stable".
  return !!havePre && (havePre === wantPre || havePre.startsWith(wantPre + "."));
}

function splitPrerelease(version: string): [string, string | undefined] {
  const dash = version.indexOf("-");
  return dash < 0 ? [version, undefined] : [version.substring(0, dash), version.substring(dash + 1)];
}

/**
 * Compares the script modules that packs depend on with the typings in package.json / node_modules.
 * `installedVersions` maps module name to the node_modules version or, when not installed, the package.json range.
 * `availableVersions` maps module name to the versions published on npm (from `npm view <module> versions`); it's
 * needed to pick a concrete build for beta modules, because npm only publishes engine-specific beta builds.
 * When `declaredVersions` (the package.json ranges) is given, a module also counts as mismatched when its
 * declaration doesn't match, even if node_modules does, so an explicit sync repairs a stale package.json.
 */
export function getScriptTypingsMismatches(
  dependencies: IScriptModuleDependency[],
  installedVersions: { [moduleName: string]: string | undefined },
  availableVersions: { [moduleName: string]: string[] | undefined } = {},
  channel: "retail" | "preview" = "retail",
  declaredVersions?: { [moduleName: string]: string | undefined }
): IScriptTypingsMismatch[] {
  const seen = new Set<string>();
  const mismatches: IScriptTypingsMismatch[] = [];
  for (const dep of dependencies) {
    const key = `${dep.moduleName}@${dep.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const installed = installedVersions[dep.moduleName];
    const declared = declaredVersions ? declaredVersions[dep.moduleName] : installed;
    if (
      installed &&
      scriptTypingsMatch(dep.version, installed) &&
      declared &&
      scriptTypingsMatch(dep.version, declared)
    )
      continue;
    const resolved = resolveScriptTypingsVersion(dep.version, availableVersions[dep.moduleName] ?? [], channel);
    mismatches.push({ ...dep, installed, installSpec: resolved ? `${dep.moduleName}@${resolved}` : undefined });
  }
  return mismatches;
}

/**
 * Picks the npm version that provides typings for a manifest module version. Stable versions map 1:1.
 * "2.11.0-beta" maps to the newest "2.11.0-beta.<engine>-stable" build for Retail, or the newest
 * "2.11.0-beta.<engine>-preview.<n>" build for Preview, falling back to the other kind when needed.
 */
export function resolveScriptTypingsVersion(
  manifestVersion: string,
  available: string[],
  channel: "retail" | "preview" = "retail"
): string | undefined {
  const [, pre] = splitPrerelease(manifestVersion);
  if (!pre) {
    return available.includes(manifestVersion) ? manifestVersion : undefined;
  }
  const prefix = manifestVersion + ".";
  const builds = available.filter((v) => v.startsWith(prefix));
  const stable = builds.filter((v) => v.endsWith("-stable"));
  const preview = builds.filter((v) => v.includes("-preview."));
  const ordered = channel === "preview" ? [preview, stable] : [stable, preview];
  for (const group of ordered) {
    if (group.length > 0) {
      return group.reduce((a, b) =>
        compareBuildSuffix(a.substring(prefix.length), b.substring(prefix.length)) >= 0 ? a : b
      );
    }
  }
  return undefined;
}

/** Compares engine build suffixes like "1.26.52-stable" or "1.26.50-preview.27" numerically. */
function compareBuildSuffix(a: string, b: string): number {
  const pa = a.split(/[.-]/);
  const pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "";
    const y = pb[i] ?? "";
    const nx = Number(x);
    const ny = Number(y);
    const diff = !isNaN(nx) && !isNaN(ny) && x !== "" && y !== "" ? nx - ny : x.localeCompare(y);
    if (diff !== 0) return diff;
  }
  return 0;
}
