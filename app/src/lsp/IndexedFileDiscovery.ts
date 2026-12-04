// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Lists the files under a folder that the Bedrock language server indexes (see IndexedFiles.ts), as both a full
 * build and a folder created while the server runs discover them. Node only.
 */

import * as fs from "fs";
import * as path from "path";
import { INDEXED_FILE_PATTERN } from "./IndexedFiles";

/** Folders discovery never enters. */
export const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);
/** Tooling folders discovery skips outside packs; inside a pack ("functions/lib") they're content. */
const TOOLING_DIRECTORIES = new Set(["dist", "out", "build", "lib", ".vscode"]);

/**
 * Indexed files under root. A folder with a manifest.json is taken to be a pack (the index decides which manifests
 * really are), and inPack says root is already inside one, as for a folder created inside a pack. Links to folders
 * aren't followed.
 */
export async function listIndexedFiles(root: string, inPack: boolean): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string, parentInPack: boolean) => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const isPack = parentInPack || entries.some((e) => e.isFile() && e.name.toLowerCase() === "manifest.json");
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const name = entry.name.toLowerCase();
        if (!SKIPPED_DIRECTORIES.has(name) && (isPack || !TOOLING_DIRECTORIES.has(name))) await walk(full, isPack);
      } else if (INDEXED_FILE_PATTERN.test(entry.name)) {
        results.push(full);
      }
    }
  };
  await walk(root, inPack);
  return results;
}
