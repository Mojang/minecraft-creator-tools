// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Checks that a path stays inside a root folder after following symbolic links and Windows junctions. A
 * lexical check (no "..", under the workspace folder) isn't enough: a folder inside the workspace can link
 * somewhere else, and creating a file under it writes outside the workspace.
 *
 * Containment is decided on canonical paths: the real path of the root and of the nearest existing ancestor
 * of the target, compared exactly (case-sensitively). The OS real path returns the on-disk casing on
 * case-insensitive file systems, so an exact comparison is right everywhere. Case folding based on the
 * platform isn't: Windows and macOS can both host case-sensitive folders, where `pack` and `Pack` are
 * different siblings.
 *
 * This module doesn't import "vscode" so it can be unit tested.
 */

import * as fs from "fs";
import * as path from "path";

/** File system calls the guard uses; injectable for tests. */
export interface IPathGuardFileSystem {
  realpath(p: string): Promise<string>;
  lstat(p: string): Promise<unknown>;
}

const nodeGuardFileSystem: IPathGuardFileSystem = {
  realpath: (p) => fs.promises.realpath(p),
  lstat: (p) => fs.promises.lstat(p),
};

// Exact string comparison: path.relative folds case on Windows, which would treat `pack` and `Pack` as one.
function isWithin(root: string, target: string): boolean {
  const r = path.normalize(root);
  const t = path.normalize(target);
  if (t === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return t.startsWith(prefix);
}

/**
 * True when `target`, or the nearest part of it that already exists, resolves (through links) to a location
 * inside `root`. Parts that don't exist yet can't be links, so they're appended to that real path as-is.
 */
export async function isRealPathWithin(
  root: string,
  target: string,
  fileSystem: IPathGuardFileSystem = nodeGuardFileSystem
): Promise<boolean> {
  let realRoot: string;
  try {
    realRoot = await fileSystem.realpath(path.resolve(root));
  } catch {
    return false;
  }

  let current = path.resolve(target);
  let rest = "";
  for (;;) {
    try {
      const real = await fileSystem.realpath(current);
      return isWithin(realRoot, rest ? path.join(real, rest) : real);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return false;
      // A link whose target doesn't exist yet would still be followed when the file is created.
      if (
        await fileSystem.lstat(current).then(
          () => true,
          () => false
        )
      ) {
        return false;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    rest = rest ? path.join(path.basename(current), rest) : path.basename(current);
    current = parent;
  }
}

/**
 * Creates an empty file unless one already exists, in one step (an exclusive create), so a file that another tool
 * creates after an earlier check is kept rather than truncated. Returns whether this call created it.
 */
export async function createEmptyFileIfMissing(filePath: string): Promise<boolean> {
  try {
    await fs.promises.writeFile(filePath, "", { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export type WritePlanCheck = { ok: true } | { ok: false; refused: string };

/**
 * Checks every file an operation will create, open, or edit before any of them is touched. Each target must
 * lexically sit under a workspace root (the innermost one when roots nest) and stay inside that root after
 * following links; one target that fails refuses the whole plan.
 */
export async function checkWritePlan(
  workspaceRoots: string[],
  targets: string[],
  fileSystem: IPathGuardFileSystem = nodeGuardFileSystem
): Promise<WritePlanCheck> {
  // Picking the owner folds case so drive-letter casing doesn't matter; the real-path check below is exact.
  const fold = (p: string) => path.resolve(p).toLowerCase();
  const roots = workspaceRoots.map((root) => ({ root, key: fold(root) })).sort((a, b) => b.key.length - a.key.length);
  for (const target of targets) {
    const key = fold(target);
    const owner = roots.find((r) => isWithin(r.key, key));
    if (!owner || !(await isRealPathWithin(owner.root, target, fileSystem))) {
      return { ok: false, refused: target };
    }
  }
  return { ok: true };
}
