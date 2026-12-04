// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * How the upgrader reads its input and writes its copy.
 *
 * The upgrader doesn't copy through IFolder storage. That storage is built for editing projects:
 * NodeFolder skips folders such as test/, shaders/, and metadata/ and files with extensions it doesn't
 * know, and NodeFile decodes content by file name, so a copy made through it silently drops files and
 * rewrites bytes that aren't UTF-8. An upgrade promises a complete copy, so it lists every file itself
 * and copies the ones it doesn't change byte for byte.
 *
 * Left out of the copy, and named in the report's notes:
 * - .git and node_modules folders, at any depth (by name, ignoring case).
 * - .mct/mcp/prefs.json files. One allows MCP image writes in the folder that holds it, and that
 *   permission was given for the input, not for wherever the copy goes.
 *
 * Implementations: FileSystemUpgradeFiles.ts (Node) for the CLI, and an in-memory one for tests.
 */

const LEFT_OUT_FOLDER_NAMES = new Set([".git", "node_modules"]);

const LEFT_OUT_FILE_PATTERN = /(^|\/)\.mct\/mcp\/prefs\.json$/i;

/** True for a folder name the upgrade neither reads nor copies. */
export function isLeftOutFolder(name: string): boolean {
  return LEFT_OUT_FOLDER_NAMES.has(name.toLowerCase());
}

/** True for a content-relative file path the upgrade neither reads nor copies. */
export function isLeftOutFile(path: string): boolean {
  return LEFT_OUT_FILE_PATTERN.test(path);
}

export interface IUpgradeInputListing {
  /** Every file to copy, relative to the content root with "/" separators, sorted. */
  files: string[];
  /** Folders with no files or folders in them, so the copy can recreate them. */
  emptyFolders: string[];
  /** Folders (ending in "/") and files left out of the copy. */
  leftOut: string[];
}

/** Reads the content being upgraded. Paths are relative to the content root and use "/". */
export interface IUpgradeSource {
  list(): Promise<IUpgradeInputListing>;
  readBytes(path: string): Promise<Uint8Array>;
}

/** Where an applied upgrade writes its copy. Neither method overwrites an existing file. */
export interface IUpgradeDestination {
  /** Copies a file from the source unchanged, byte for byte. */
  copyFile(path: string): Promise<void>;
  writeFile(path: string, content: Uint8Array): Promise<void>;
  createFolder(path: string): Promise<void>;
}
