// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Merges ContentGenerator output into files a pack may already have: texts/en_US.lang, texts/languages.json,
 * and the behavior pack's manifest and script entry. Both writers use it (the MCP createMinecraftContent tool,
 * which writes with Node fs, and ContentWriter, which writes through project storage), so an existing pack ends
 * up the same either way. Nothing here reads or writes files: callers pass the current text in and write what
 * comes back. The manifest helpers edit the manifest object they're given.
 */

import Utilities from "../core/Utilities";
import { parseJsonWithComments, stringifyJsonWithComments } from "../core/JsonUtilities";
import { parseLangFile } from "../langcore/lang/LangLanguage";
import { ScriptModuleInfoProvider } from "../langcore/javascript/ScriptModuleInfo";
import { getManifestVersionValue } from "../core/versioning/MinecraftVersionRules";

/** First line of a script entry Creator Tools created. Later runs may add imports to an entry that has it. */
export const GENERATED_SCRIPT_ENTRY_MARKER =
  "// Script entry created by Minecraft Creator Tools. Imports for generated block components are added below.";

export const DEFAULT_SCRIPT_ENTRY = "scripts/main.js";

/**
 * Generated scripts use system.beforeEvents.startup and custom components as components, both new in 2.0.0.
 * A new dependency gets this version, the oldest that works, so it runs on every engine version that can
 * load the generated blocks.
 */
export const GENERATED_SCRIPT_SERVER_VERSION = "2.0.0";

/**
 * Adds the generated entries whose keys the existing .lang text doesn't have. Keys are compared exactly, and
 * existing values win, so a creator's own translation isn't replaced. Returns undefined when there's nothing
 * to add.
 */
export function mergeLangText(existing: string | undefined, generated: string): string | undefined {
  const current = existing ?? "";
  const keys = new Set(parseLangFile(current).entries.map((e) => e.key));
  const added: string[] = [];

  for (const entry of parseLangFile(generated).entries) {
    if (!keys.has(entry.key)) {
      keys.add(entry.key);
      added.push(`${entry.key}=${entry.value}`);
    }
  }

  if (added.length === 0) {
    return undefined;
  }

  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const separator = current.length > 0 && !current.endsWith("\n") ? eol : "";
  return current + separator + added.join(eol) + eol;
}

/**
 * Adds language codes to texts/languages.json text (undefined when the file doesn't exist), keeping its comments.
 * Returns the new text, or none when nothing changes. A file that isn't a JSON list is the creator's to fix, so
 * it's left alone with a warning.
 */
export function mergeLanguagesText(
  existingText: string | undefined,
  codes: string[],
  displayPath: string
): { text?: string; warning?: string } {
  if (existingText === undefined) {
    return { text: JSON.stringify(codes, null, 2) };
  }

  let existing: unknown;
  try {
    existing = parseJsonWithComments(existingText);
  } catch {
    existing = undefined;
  }

  if (!Array.isArray(existing)) {
    return {
      warning: `${displayPath} isn't a JSON list of language codes, so en_US wasn't added to it. Fix it so the names show.`,
    };
  }

  const missing = codes.filter((code) => !existing.includes(code));
  if (missing.length === 0) {
    return {};
  }

  existing.push(...missing);
  return { text: stringifyJsonWithComments(existing) };
}

/** True when two pack UUIDs are the same; manifests may write them in either case. */
export function sameUuid(a: unknown, b: unknown): boolean {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

/** Adds a module of `type` (with a new UUID) to a manifest that has none of that type. */
export function ensureManifestModule(manifest: any, type: string): void {
  if (!Array.isArray(manifest.modules)) {
    manifest.modules = [];
  }

  if (!manifest.modules.some((m: any) => typeof m?.type === "string" && m.type.toLowerCase() === type)) {
    manifest.modules.push({
      type,
      uuid: Utilities.createUuid(),
      version: getManifestVersionValue(manifest.format_version, [1, 0, 0]),
    });
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** A manifest version (an array, or a "1.2.3" string in format 3) as its three numbers, or undefined. */
function versionNumbers(version: unknown): number[] | undefined {
  if (typeof version === "string") {
    return SEMVER_PATTERN.test(version) ? version.split(/[-+]/)[0].split(".").map(Number) : undefined;
  }
  if (Array.isArray(version) && version.length === 3 && version.every((n) => Number.isInteger(n) && n >= 0)) {
    return version.slice();
  }
  return undefined;
}

/**
 * `version` (a pack or module version) written the way a manifest of `formatVersion` expects: an array before
 * format 3, a string from format 3, keeping a prerelease or build suffix a string already has. Undefined when it
 * isn't a valid version.
 */
export function manifestVersionFor(formatVersion: unknown, version: unknown): number[] | string | undefined {
  const numbers = versionNumbers(version);
  if (!numbers) {
    return undefined;
  }
  if (typeof version === "string" && typeof formatVersion === "number" && formatVersion >= 3) {
    return version;
  }
  return getManifestVersionValue(formatVersion, numbers);
}

/**
 * Makes `manifest` depend on the pack whose header is `header`: its UUID, and its version written the way
 * `manifest`'s format_version expects (an array, or a string in format 3). Updates the version of an existing
 * dependency on that UUID. Returns false when the header has no UUID or version to depend on.
 */
export function ensureManifestDependency(manifest: any, header: { uuid?: unknown; version?: unknown }): boolean {
  const version = manifestVersionFor(manifest.format_version, header.version);
  if (typeof header.uuid !== "string" || !UUID_PATTERN.test(header.uuid) || version === undefined) {
    return false;
  }

  if (!Array.isArray(manifest.dependencies)) {
    manifest.dependencies = [];
  }

  const existing = manifest.dependencies.find((d: any) => sameUuid(d?.uuid, header.uuid));
  if (existing) {
    existing.version = version;
  } else {
    manifest.dependencies.push({ uuid: header.uuid, version });
  }
  return true;
}

export interface IScriptWiringResult {
  /** Behavior-pack-relative path of the entry to write, when Creator Tools creates or extends it. */
  entryPath?: string;
  entryText?: string;
  warnings: string[];
}

/**
 * The behavior pack's script entry: its script module's entry ("/"-separated, without a leading "./"), or
 * scripts/main.js when it has none. Undefined when the entry isn't a relative path inside the pack.
 */
export function getScriptEntryPath(manifest: any): string | undefined {
  const scriptModule = findScriptModule(manifest);
  if (!scriptModule) {
    return DEFAULT_SCRIPT_ENTRY;
  }

  const entry: string = typeof scriptModule.entry === "string" ? scriptModule.entry.replace(/\\/g, "/").trim() : "";
  const normalized = entry.replace(/^(\.\/)+/, "");
  const parts = normalized.split("/");

  if (normalized.length === 0 || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    return undefined;
  }
  if (parts.some((part) => part === ".." || part === "." || part === "")) {
    return undefined;
  }

  return normalized;
}

/**
 * Makes a behavior pack run generated scripts (behavior-pack-relative paths such as "scripts/demo_lever.js").
 * `entryText` is the current text of the file at getScriptEntryPath(manifest), or undefined if it doesn't exist.
 * Edits `manifest` in place:
 * - No script module: adds one with entry scripts/main.js and an @minecraft/server dependency, and creates the
 *   entry with an import for each script. If scripts/main.js already exists, it's the creator's, so it's left
 *   alone and a warning says what to add.
 * - A script module whose entry Creator Tools created (it starts with GENERATED_SCRIPT_ENTRY_MARKER): adds
 *   missing imports to it.
 * - A script module with the creator's own entry, or one built from source that isn't in the pack yet: leaves
 *   it, and warns with the import lines to add.
 * Nothing is wired when the pack depends on an @minecraft/server older than 2.0.0, which the scripts need, or
 * when the module's entry isn't a path inside the pack; a warning says why.
 */
export function wireGeneratedScripts(
  manifest: any,
  scriptPaths: string[],
  entryText: string | undefined
): IScriptWiringResult {
  const warnings: string[] = [];

  if (scriptPaths.length === 0 || !manifest || typeof manifest !== "object") {
    return { warnings };
  }

  const scriptNames = scriptPaths.join(", ");
  const scriptModule = findScriptModule(manifest);
  const entryPath = getScriptEntryPath(manifest);

  if (entryPath === undefined) {
    warnings.push(
      `Generated blocks need ${scriptNames}, but the behavior pack's script module entry ` +
        `(${JSON.stringify(scriptModule?.entry)}) isn't a path inside the pack, so it wasn't changed. ` +
        `Import ${scriptNames} from your script entry.`
    );
    return { warnings };
  }

  const serverDependency = Array.isArray(manifest.dependencies)
    ? manifest.dependencies.find((d: any) => d?.module_name === "@minecraft/server")
    : undefined;
  if (
    typeof serverDependency?.version === "string" &&
    ScriptModuleInfoProvider.compareVersions(serverDependency.version, GENERATED_SCRIPT_SERVER_VERSION) < 0
  ) {
    warnings.push(
      `Generated blocks need ${scriptNames}, which use @minecraft/server ${GENERATED_SCRIPT_SERVER_VERSION} or ` +
        `later, but the behavior pack depends on ${serverDependency.version}, so the scripts weren't added to ` +
        `your script entry. Raise that dependency's version, then import ${scriptNames} from your script entry.`
    );
    return { warnings };
  }

  const specifiers = scriptPaths.map((scriptPath) => relativeImportSpecifier(entryPath, scriptPath));
  const entryIsOurs = entryText !== undefined && entryText.startsWith(GENERATED_SCRIPT_ENTRY_MARKER);

  if (!entryIsOurs && (entryText !== undefined || scriptModule)) {
    // The entry is the creator's (or is built from their source), so tell them what to add rather than edit it.
    const missing = specifiers.filter((s) => entryText === undefined || !importsSpecifier(entryText, s));
    const lines = missing.map((s) => `import "${s}";`).join(" ");

    if (!scriptModule) {
      const needsServer = !serverDependency;
      warnings.push(
        `Generated blocks need scripts, and ${entryPath} already exists but no script module in the behavior ` +
          `pack manifest runs it. Add a script module with "entry": "${entryPath}"` +
          (needsServer ? ` and a dependency on @minecraft/server ${GENERATED_SCRIPT_SERVER_VERSION} or later` : "") +
          (missing.length > 0 ? `, and add: ${lines}` : ".")
      );
      return { warnings };
    }

    if (missing.length > 0) {
      warnings.push(
        `Generated blocks need scripts that your script entry (${entryPath}) doesn't import. Add: ${lines} ` +
          `If your scripts are built from source (TypeScript, say), copy ${scriptNames} next to that source ` +
          `and import it there instead, because a build can replace the pack's scripts folder. The scripts need ` +
          `an @minecraft/server ${GENERATED_SCRIPT_SERVER_VERSION} or later dependency in the behavior pack manifest.`
      );
      return { warnings };
    }
  } else {
    const missing = specifiers.filter((s) => entryText === undefined || !importsSpecifier(entryText, s));
    let result: IScriptWiringResult = { warnings };
    if (missing.length > 0) {
      const start = entryText ?? GENERATED_SCRIPT_ENTRY_MARKER + "\n";
      const separator = start.endsWith("\n") ? "" : "\n";
      result = {
        entryPath,
        entryText: start + separator + missing.map((s) => `import "${s}";`).join("\n") + "\n",
        warnings,
      };
    }

    if (!scriptModule) {
      if (!Array.isArray(manifest.modules)) {
        manifest.modules = [];
      }
      manifest.modules.push({
        type: "script",
        language: "javascript",
        uuid: Utilities.createUuid(),
        version: getManifestVersionValue(manifest.format_version, [1, 0, 0]),
        entry: entryPath,
      });
    }

    ensureServerDependency(manifest);
    return result;
  }

  // The creator's entry already imports every script, so make sure the API they use is there.
  ensureServerDependency(manifest);
  return { warnings };
}

/**
 * True when `existingText` is the script Creator Tools generates as `generatedText`: the same lines, ignoring line
 * endings and trailing spaces. Anything else, even with the same marker line, may have been changed by hand.
 */
export function isGeneratedScript(existingText: string, generatedText: string): boolean {
  const normalize = (text: string) =>
    text
      .split("\n")
      .map((line) => line.replace(/\s+$/, ""))
      .join("\n")
      .trim();
  return normalize(existingText) === normalize(generatedText);
}

/**
 * Adds to `existing` (a parsed JSON object, comments included) the keys of `generated` it doesn't have, going into
 * nested objects; what `existing` has wins. Returns whether anything was added.
 */
export function addMissingJson(existing: any, generated: any): boolean {
  let changed = false;
  for (const key of Object.keys(generated)) {
    const value = generated[key];
    if (!(key in existing)) {
      existing[key] = value;
      changed = true;
    } else if (isPlainObject(existing[key]) && isPlainObject(value)) {
      changed = addMissingJson(existing[key], value) || changed;
    }
  }
  return changed;
}

/**
 * What an existing .geo.json lacks of a generated one: geometry identifiers it doesn't define, and bones it doesn't
 * have in a geometry it does define. Empty when the existing model has everything the generated content uses.
 */
export function missingGeometry(existingGeo: any, generatedGeo: any): string[] {
  const geometries = (geo: any) => (Array.isArray(geo?.["minecraft:geometry"]) ? geo["minecraft:geometry"] : []);
  const missing: string[] = [];

  for (const generated of geometries(generatedGeo)) {
    const id = generated?.description?.identifier;
    const existing = geometries(existingGeo).find((g: any) => g?.description?.identifier === id);
    if (!existing) {
      missing.push(String(id));
      continue;
    }

    const bones = new Set((Array.isArray(existing.bones) ? existing.bones : []).map((b: any) => b?.name));
    for (const bone of Array.isArray(generated.bones) ? generated.bones : []) {
      if (!bones.has(bone?.name)) {
        missing.push(`bone ${bone?.name} in ${id}`);
      }
    }
  }

  return missing;
}

/**
 * The geometry identifiers a model file defines: `minecraft:geometry` entries with a description, and 1.8.0
 * `geometry.*` keys whose value is a geometry object.
 */
export function geometryIdentifiers(model: unknown): string[] {
  if (!isPlainObject(model)) {
    return [];
  }
  const identifiers: string[] = [];
  const geometries = model["minecraft:geometry"];
  for (const geometry of Array.isArray(geometries) ? geometries : []) {
    const identifier = (geometry as { description?: { identifier?: unknown } })?.description?.identifier;
    if (typeof identifier === "string") {
      identifiers.push(identifier);
    }
  }
  for (const [key, value] of Object.entries(model)) {
    // A 1.8.0 key can name its parent after a colon: "geometry.child:geometry.parent".
    if (key.startsWith("geometry.") && isPlainObject(value)) {
      identifiers.push(key.split(":")[0]);
    }
  }
  return identifiers;
}

/**
 * Problems for new generated models (files that don't exist yet) whose identifiers a model already in the resource
 * pack defines. Identifiers are pack-wide, so the game would use one model for both. `existing` maps each
 * identifier to the pack-relative path of a file that defines it. A generated model whose file is already there
 * isn't passed in: that file is kept, so it adds no definition.
 */
export function geometryConflicts(
  existing: Map<string, string>,
  generated: { path: string; content: unknown }[]
): string[] {
  const conflicts: string[] = [];
  for (const file of generated) {
    for (const identifier of geometryIdentifiers(file.content)) {
      const owner = existing.get(identifier);
      if (owner !== undefined) {
        conflicts.push(
          `${owner} already defines '${identifier}', which ${file.path} would define too, so the game would use ` +
            `one model for both. Nothing was written; rename the content that uses one of them and run again.`
        );
      }
    }
  }
  return conflicts;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** An import specifier for `targetPath` from a module at `fromPath` (both pack-relative, "/" separated). */
export function relativeImportSpecifier(fromPath: string, targetPath: string): string {
  const fromDirs = fromPath.split("/").slice(0, -1);
  const targetParts = targetPath.split("/");
  let common = 0;

  while (common < fromDirs.length && common < targetParts.length - 1 && fromDirs[common] === targetParts[common]) {
    common++;
  }

  const ups = fromDirs.length - common;
  const rest = targetParts.slice(common).join("/");
  return ups === 0 ? "./" + rest : "../".repeat(ups) + rest;
}

function ensureServerDependency(manifest: any): void {
  if (!Array.isArray(manifest.dependencies)) {
    manifest.dependencies = [];
  }

  if (!manifest.dependencies.some((d: any) => d?.module_name === "@minecraft/server")) {
    manifest.dependencies.push({ module_name: "@minecraft/server", version: GENERATED_SCRIPT_SERVER_VERSION });
  }
}

function findScriptModule(manifest: any): any {
  const modules: unknown = manifest?.modules;
  return Array.isArray(modules)
    ? modules.find((m: any) => m && typeof m.type === "string" && m.type.toLowerCase() === "script")
    : undefined;
}

/**
 * True when `text` has an import statement for `specifier`, with or without ".js". Block and line comments are
 * removed first, so a commented-out import doesn't count.
 */
function importsSpecifier(text: string, specifier: string): boolean {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const escaped = specifier.replace(/\.js$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*import\\s+(?:[\\w*{}\\s,$]+\\s+from\\s+)?["']${escaped}(?:\\.js)?["']`, "m").test(code);
}
