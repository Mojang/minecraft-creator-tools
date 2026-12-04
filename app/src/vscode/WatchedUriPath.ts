// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** The vscode.Uri components needed to compare a watcher event with a storage root. */
export interface IUriParts {
  scheme: string;
  authority: string;
  /** vscode.Uri.path, which VS Code has already percent-decoded. */
  path: string;
}

/**
 * Maps a file watcher URI to a path relative to a storage root (for example "/BP/entities/my mob.json"),
 * or undefined when it is not inside the root. Works from Uri components rather than Uri.toString(),
 * which keeps percent escapes (`my%20mob.json`) that would not match the names a folder scan stores.
 * Uri.path is already decoded once, so segments are used as-is: decoding again would corrupt names
 * that contain "%".
 */
export function getStorageRelativePath(root: IUriParts, target: IUriParts): string | undefined {
  if (
    root.scheme.toLowerCase() !== target.scheme.toLowerCase() ||
    root.authority.toLowerCase() !== target.authority.toLowerCase()
  ) {
    return undefined;
  }

  const rootPath = root.path.endsWith("/") ? root.path : root.path + "/";

  // Compare case-insensitively, like the rest of storage, so a drive letter's case doesn't matter.
  if (target.path.substring(0, rootPath.length).toLowerCase() !== rootPath.toLowerCase()) {
    return undefined;
  }

  const segments = target.path.substring(rootPath.length).split("/");

  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }

  return "/" + segments.join("/");
}
