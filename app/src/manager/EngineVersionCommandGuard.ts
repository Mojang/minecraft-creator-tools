// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Decides whether a behavior pack has commands whose behavior depends on its min_engine_version.
 *
 * A behavior pack's min_engine_version also selects the command version its commands run at.
 * Raising it can change what existing commands do, or stop them parsing: `execute` has a new
 * syntax from 1.19.50, and `fill` changed in 1.19.70. Tools must never raise the engine version
 * of a pack that has commands; the creator updates the commands and raises it in the same change,
 * since new syntax doesn't load at the old version, then playtests them.
 *
 * Commands that run at the pack's command version:
 * - .mcfunction files under functions/: any line that isn't blank or a `#` comment.
 * - JSON under entities/, items/, blocks/, animations/, animation_controllers/ or dialogue/:
 *   `run_command` and `queue_command` event responses, dialogue `commands`, `on_open_commands`
 *   and `on_close_commands`, and strings that start with "/" under animation controller
 *   `on_entry`/`on_exit` and animation `timeline`.
 * These folders count at the pack root or a subpack root, with any subfolders below them.
 * Storage hides folders such as test/ and metadata/ elsewhere, but not inside these folders
 * (StorageUtilities.isIgnorableChildFolder), because Minecraft loads them.
 *
 * Not counted: command blocks in structures and worlds keep their own command version, and
 * resource packs can't run commands. Command strings in scripts (`runCommand`) aren't parsed.
 *
 * Missing a command is the dangerous mistake, so detection leans toward "has commands": the JSON
 * keys count whatever their value, JSON that can't be parsed is matched as text, and a command
 * folder whose listing failed (HttpFolder.loadFailed, NodeFolder.errorStatus) or a command file
 * whose content couldn't be read is reported as the place with commands. So is a folder nested
 * deeper than MAX_CONTENT_DEPTH, which only a folder link that loops back can produce.
 *
 * The content-level functions take a pack-relative path and text, so callers that don't load a
 * Project can use them. MinEngineVersionManager uses findVersionedCommandFile for its validation
 * message and updater, which `mct validate` and `mct fix setnewestminengineversion` run. `mct upgrade`
 * (upgrade/areas/FunctionUpgrade.ts) uses commandFileKind and collectJsonCommands to check each command
 * before it raises a pack's version with them.
 */

import IFolder, { FolderErrorStatus } from "../storage/IFolder";
import IFile from "../storage/IFile";
import { CommandContentFolders } from "../storage/StorageUtilities";
import { parseJsonWithComments } from "../core/JsonUtilities";

/** Event responses that run a command; any value counts. */
const EVENT_COMMAND_KEYS = new Set(["run_command", "queue_command"]);

/** Dialogue command lists; any non-empty string counts, with or without a leading "/". */
const COMMAND_LIST_KEYS = new Set(["commands", "on_open_commands", "on_close_commands"]);

/** Animation and animation controller entries, where only strings starting with "/" are commands. */
const SLASH_COMMAND_KEYS = new Set(["on_entry", "on_exit", "timeline"]);

/** Used only when JSON can't be parsed. */
const COMMAND_TEXT_PATTERN =
  /"(?:run_command|queue_command|commands|on_open_commands|on_close_commands)"\s*:|"\s*\/\s*[a-z]/i;

const SKIPPED_FOLDERS = new Set(["node_modules", ".git"]);

export function functionTextHasCommands(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed !== "" && !trimmed.startsWith("#");
  });
}

function hasString(value: unknown, test: (text: string) => boolean): boolean {
  if (typeof value === "string") {
    return test(value);
  }
  if (Array.isArray(value)) {
    return value.some((entry) => hasString(entry, test));
  }
  if (value && typeof value === "object") {
    return Object.values(value).some((entry) => hasString(entry, test));
  }
  return false;
}

export function jsonHasCommands(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(jsonHasCommands);
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  for (const [key, child] of Object.entries(value)) {
    if (EVENT_COMMAND_KEYS.has(key) && child !== undefined && child !== null) {
      return true;
    }
    if (COMMAND_LIST_KEYS.has(key) && hasString(child, (text) => text.trim() !== "")) {
      return true;
    }
    if (SLASH_COMMAND_KEYS.has(key) && hasString(child, (text) => text.trimStart().startsWith("/"))) {
      return true;
    }
    if (jsonHasCommands(child)) {
      return true;
    }
  }
  return false;
}

export function jsonTextHasCommands(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = parseJsonWithComments(text);
  } catch {
    return COMMAND_TEXT_PATTERN.test(text);
  }
  return jsonHasCommands(parsed);
}

export interface IJsonCommand {
  /** Where the string is, as a "/"-separated path of keys and array indexes. */
  location: string;
  text: string;
}

function collectStrings(
  value: unknown,
  path: string[],
  out: IJsonCommand[],
  keep: (text: string) => boolean,
  skipKey?: string
) {
  if (typeof value === "string") {
    if (keep(value)) out.push({ location: path.join("/"), text: value });
  } else if (Array.isArray(value)) {
    value.forEach((entry, i) => collectStrings(entry, [...path, String(i)], out, keep, skipKey));
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key !== skipKey) collectStrings(child, [...path, key], out, keep, skipKey);
    }
  }
}

/**
 * The command strings in parsed behavior pack JSON, under the same keys jsonHasCommands looks for. Event
 * responses count every string except their target; dialogue lists count every non-empty string; animation
 * entries count strings that start with "/".
 */
export function collectJsonCommands(value: unknown, path: string[] = [], out: IJsonCommand[] = []): IJsonCommand[] {
  if (Array.isArray(value)) {
    value.forEach((entry, i) => collectJsonCommands(entry, [...path, String(i)], out));
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const childPath = [...path, key];
      if (EVENT_COMMAND_KEYS.has(key)) {
        collectStrings(child, childPath, out, () => true, "target");
      } else if (COMMAND_LIST_KEYS.has(key)) {
        collectStrings(child, childPath, out, (text) => text.trim() !== "");
      } else if (SLASH_COMMAND_KEYS.has(key)) {
        collectStrings(child, childPath, out, (text) => text.trimStart().startsWith("/"));
      } else {
        collectJsonCommands(child, childPath, out);
      }
    }
  }
  return out;
}

/**
 * Which kind of command file a pack-relative path is, if any. Minecraft only runs commands from
 * these folders at the pack root (or a subpack root), so `scripts/functions/x.mcfunction` doesn't
 * count. Accepts "/" or "\" separators.
 */
export function commandFileKind(path: string): "function" | "json" | undefined {
  let segments = path
    .toLowerCase()
    .split(/[\\/]/)
    .filter((segment) => segment !== "" && segment !== ".");
  if (segments[0] === "subpacks" && segments.length > 3) {
    segments = segments.slice(2);
  }
  const top = segments[0];
  const name = segments[segments.length - 1];
  if (segments.length < 2) {
    return undefined;
  }
  if (name.endsWith(".mcfunction")) {
    return top === "functions" ? "function" : undefined;
  }
  if (name.endsWith(".json")) {
    return top !== "functions" && CommandContentFolders.has(top) ? "json" : undefined;
  }
  return undefined;
}

/**
 * Whether a file at this pack-relative path in a behavior pack has commands that run at the
 * pack's command version.
 */
export function fileHasVersionedCommands(path: string, text: string): boolean {
  switch (commandFileKind(path)) {
    case "function":
      return functionTextHasCommands(text);
    case "json":
      return jsonTextHasCommands(text);
    default:
      return false;
  }
}

/** The file's text, or undefined if it couldn't be read (an empty file reads as ""). */
async function contentText(file: IFile): Promise<string | undefined> {
  if (!file.isContentLoaded) {
    await file.loadContent();
  }
  const content = file.content;
  if (typeof content === "string") {
    return content;
  }
  return content instanceof Uint8Array ? new TextDecoder().decode(content) : undefined;
}

function byName<T extends { name: string }>(entries: (T | undefined)[]): T[] {
  return entries
    .filter((entry): entry is T => !!entry)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The folder's subfolders, or undefined if its listing failed and may be missing entries. */
async function listFolders(folder: IFolder): Promise<IFolder[] | undefined> {
  if (!folder.isLoaded) {
    await folder.load();
  }
  if (folder.loadFailed || (folder.errorStatus ?? FolderErrorStatus.none) !== FolderErrorStatus.none) {
    return undefined;
  }
  return byName(Object.values(folder.folders));
}

/** Deeper than any real pack; a folder link that loops back would otherwise never end. */
const MAX_CONTENT_DEPTH = 32;

/** Searches a command content folder: files first, then subfolders, each sorted by name. */
async function findInContentFolder(folder: IFolder, relativePath: string, depth = 0): Promise<string | undefined> {
  const subfolders = depth < MAX_CONTENT_DEPTH ? await listFolders(folder) : undefined;
  if (!subfolders) {
    return relativePath;
  }

  // Build paths from names, not map keys: the keys are canonicalized (e.g. "constructor" is escaped).
  for (const file of byName(Object.values(folder.files))) {
    const path = relativePath + file.name;
    if (commandFileKind(path)) {
      const text = await contentText(file);
      if (text === undefined || fileHasVersionedCommands(path, text)) {
        return path;
      }
    }
  }

  for (const subfolder of subfolders) {
    if (!SKIPPED_FOLDERS.has(subfolder.name.toLowerCase())) {
      const found = await findInContentFolder(subfolder, relativePath + subfolder.name + "/", depth + 1);
      if (found) {
        return found;
      }
    }
  }

  return undefined;
}

/**
 * Returns the pack-relative path of the first file with versioned commands in this behavior pack
 * folder, or of a command folder or file it couldn't read, or undefined if it has none. Only the
 * command content folders at the pack root and at each subpacks/<name>/ root are opened, in name
 * order, so unrelated folders can't slow or break it.
 */
export async function findVersionedCommandFile(packFolder: IFolder): Promise<string | undefined> {
  return findInPackRoot(packFolder, "");
}

async function findInPackRoot(packFolder: IFolder, relativePath: string): Promise<string | undefined> {
  const folders = await listFolders(packFolder);
  if (!folders) {
    return relativePath || "./";
  }

  for (const folder of folders) {
    const name = folder.name.toLowerCase();
    const path = relativePath + folder.name + "/";

    const found = CommandContentFolders.has(name)
      ? await findInContentFolder(folder, path)
      : name === "subpacks" && relativePath === ""
        ? await findInSubpacks(folder, path)
        : undefined;

    if (found) {
      return found;
    }
  }

  return undefined;
}

async function findInSubpacks(subpacksFolder: IFolder, relativePath: string) {
  const subpacks = await listFolders(subpacksFolder);
  if (!subpacks) {
    return relativePath;
  }

  for (const subpack of subpacks) {
    const found = await findInPackRoot(subpack, relativePath + subpack.name + "/");
    if (found) {
      return found;
    }
  }
  return undefined;
}
