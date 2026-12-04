// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Case rules for comparing file paths, shared by the workspace index, validation matching, and generators so they
 * all agree on whether `Foo.json` and `foo.json` are the same file. Paths passed here should already use "/".
 */

/**
 * The usual case rule for the host platform: false on Windows and macOS, true elsewhere. It's only a fallback for
 * when the file system can't be probed (see detectCaseSensitivity), because volumes can differ from their
 * platform's default (case-sensitive APFS on macOS, case-sensitive folders on Windows).
 */
export const DEFAULT_CASE_SENSITIVE =
  typeof process !== "undefined" && process.platform !== "win32" && process.platform !== "darwin";

/** A comparison key for a normalized path: the path itself, or lowercased when paths are case-insensitive. */
export function pathKey(path: string, caseSensitive: boolean = DEFAULT_CASE_SENSITIVE): string {
  return caseSensitive ? path : path.toLowerCase();
}

/** Whether a normalized path is inside a root, comparing with the file system's case rules. */
export function isUnder(path: string, root: string, caseSensitive: boolean = DEFAULT_CASE_SENSITIVE): boolean {
  // A file system root such as "/" or "C:/" already ends in the separator.
  const prefix = root.endsWith("/") ? root : root + "/";
  const key = pathKey(path, caseSensitive);
  return key.length > prefix.length && key.startsWith(pathKey(prefix, caseSensitive));
}

/**
 * Identifies the file system entry at a path (for example "dev:inode"), or returns undefined when nothing exists
 * there. Two paths that return the same identity name the same entry.
 */
export type PathIdentity = (path: string) => Promise<string | undefined>;

/** Lists the entry names in a folder, or returns undefined when it can't be read. */
export type ListNames = (folderPath: string) => Promise<string[] | undefined>;

/**
 * Probes whether the file system holding a folder treats paths that differ only in case as different files. It
 * flips the case of the last letter in the folder's own name and checks whether that path names the same entry:
 * the same identity means case-insensitive, a missing or different entry means case-sensitive. Returns the
 * fallback when the folder can't be read or its name has no letters.
 *
 * Pass listNames when identities are weak (such as stat metadata, which two empty case-twin folders can share):
 * a matching identity then counts as case-insensitive only if the parent folder doesn't list both spellings, and
 * the fallback applies when the parent can't be listed.
 */
export async function detectCaseSensitivity(
  folderPath: string,
  identify: PathIdentity,
  fallback: boolean = DEFAULT_CASE_SENSITIVE,
  listNames?: ListNames
): Promise<boolean> {
  const path = folderPath.replace(/[\\/]+$/, "");
  const nameStart = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  let flipped: string | undefined;
  for (let i = path.length - 1; i >= nameStart; i--) {
    const c = path[i];
    const swapped = c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase();
    if (swapped !== c) {
      flipped = path.substring(0, i) + swapped + path.substring(i + 1);
      break;
    }
  }
  if (flipped === undefined) return fallback;
  try {
    const original = await identify(path);
    if (original === undefined) return fallback;
    if ((await identify(flipped)) !== original) return true;
    if (!listNames) return false;
    const parent = path.substring(0, nameStart - 1);
    // Keep the separator for a root parent such as "/" or "C:/".
    const names = await listNames(parent === "" || parent.endsWith(":") ? path.substring(0, nameStart) : parent);
    if (names === undefined) return fallback;
    return names.includes(path.substring(nameStart)) && names.includes(flipped.substring(nameStart));
  } catch {
    return fallback;
  }
}
