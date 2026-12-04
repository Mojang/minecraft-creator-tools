// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Probes, once per workspace folder, whether its file system treats paths that differ only in case as different
 * files, so validation results match open files by that folder's rule rather than the platform's. Uses
 * vscode.workspace.fs, so it also works in the web extension and on remote workspaces.
 */

import * as vscode from "vscode";
import { detectCaseSensitivity } from "../core/PathCase";

const cache = new Map<string, Promise<boolean>>();

export function getFolderCaseSensitivity(folderUri: vscode.Uri): Promise<boolean> {
  const key = folderUri.toString();
  let result = cache.get(key);
  if (!result) {
    // stat has no inode, so an entry's type, times, and size stand in for its identity. Empty case-twin folders
    // can share that metadata, so the parent listing settles whether both spellings exist.
    result = detectCaseSensitivity(
      folderUri.path,
      async (path) => {
        try {
          const stat = await vscode.workspace.fs.stat(folderUri.with({ path }));
          return `${stat.type}:${stat.ctime}:${stat.mtime}:${stat.size}`;
        } catch {
          return undefined;
        }
      },
      undefined,
      async (path) => {
        try {
          return (await vscode.workspace.fs.readDirectory(folderUri.with({ path }))).map(([name]) => name);
        } catch {
          return undefined;
        }
      }
    );
    cache.set(key, result);
  }
  return result;
}
