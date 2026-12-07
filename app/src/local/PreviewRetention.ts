// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Retention for renderProjectContent's saved previews in <project>/.mct/previews. After each save, the tool
 * removes its own oldest previews so the folder keeps at most MAX_SAVED_PREVIEWS of them, counting the one it
 * just saved. Only files named exactly as MinecraftMcpServer.savePreviewImage names them for
 * renderProjectContent are candidates; everything else in the folder (designModel and designStructure previews,
 * files a user or the CLI put there, links, and folders) is left alone. Removal is best effort: a file another
 * app has open stays until a later save.
 *
 * Order: by the time in the name, then its random suffix, then the whole name, not by modified time, which can
 * tie (file systems that record seconds) or be copied from elsewhere. A name more than a day ahead of now
 * (a wrong clock, or files from another machine) ranks oldest, so it can't push out every new preview. Previews
 * the server returned recently are protected and counted within the limit, so a later call doesn't remove a
 * preview a client hasn't opened yet, even after the clock changes. (Another server process on the same project
 * doesn't know them; they're kept by order unless MAX_SAVED_PREVIEWS newer ones are saved first.)
 *
 * Paths: the folder is checked by `checkPath` before it's read, and again, with its identity, before each file
 * is removed; the file itself is checked too. Node has no unlinkat, so a folder swapped for a link in the moment
 * between the last check and the removal isn't caught; even then, only a file named exactly like one of the
 * tool's previews can be removed. That residual race is accepted; folder permissions aren't checked.
 *
 * Each save removes at most MAX_REMOVALS_PER_SAVE files, so a large backlog is cleared over several saves.
 */

import * as fs from "fs";
import * as path from "path";
import Log from "../core/Log";
import { projectContentTypes } from "./ProjectContentRenderer";

/**
 * How many renderProjectContent previews a project's .mct/previews folder keeps. MinecraftMcpServer protects its
 * MAX_RENDER_JOBS + MAX_QUEUED_RENDER_JOBS most recent ones, which must stay below this.
 */
export const MAX_SAVED_PREVIEWS = 20;

const MAX_REMOVALS_PER_SAVE = 200;

/** Exactly the names renderProjectContent saves: render-<content type>-<slug>-<13-digit ms>-<8 hex>.png. */
const RENDER_PREVIEW_NAME = new RegExp(
  `^render-(?:${projectContentTypes.join("|")})-[a-z0-9_-]{1,60}-(\\d{13})-([0-9a-f]{8})\\.png$`
);

const FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;

/** Throws for a folder or file that mustn't be touched, such as one reached through a link. */
export type PreviewPathCheck = (target: string, kind: "file" | "folder") => void;

export interface IPreviewRetentionOptions {
  /** The current time, in ms. */
  now?: number;
  /** Names that are never removed, and count toward `keep`. */
  protect?: ReadonlySet<string>;
  /** Removes a file; fs.unlinkSync by default. */
  unlink?: (filePath: string) => void;
}

export interface IPruneResult {
  removed: number;
  /** Files that couldn't be removed (a file already gone isn't counted). */
  failed: number;
  /** True when the folder still has more of the tool's previews than it keeps, or cleanup didn't run. */
  incomplete: boolean;
}

/** A key for the folder itself, the same however its path is spelled; undefined when it can't be read. */
export function folderIdentity(folder: string): string | undefined {
  try {
    const stats = fs.lstatSync(folder, { bigint: true });
    return stats.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/** True when `name` is one renderProjectContent saves. */
export function isRenderPreviewName(name: string): boolean {
  return RENDER_PREVIEW_NAME.test(name);
}

/**
 * Of `names`, the renderProjectContent previews to remove so at most `keep` of them remain, oldest first.
 * Names that aren't the tool's previews, or are protected, are never returned.
 */
export function selectPreviewsToRemove(
  names: string[],
  keep: number,
  options: IPreviewRetentionOptions = {}
): string[] {
  if (!Number.isInteger(keep) || keep < 0) {
    throw new Error(`keep must be a whole number of at least 0, not ${keep}.`);
  }
  const now = options.now ?? Date.now();
  const protect = options.protect ?? new Set<string>();

  const previews: { name: string; time: number; suffix: string }[] = [];
  let protectedCount = 0;
  for (const name of names) {
    const match = RENDER_PREVIEW_NAME.exec(name);
    if (!match) {
      continue;
    }
    if (protect.has(name)) {
      protectedCount++;
      continue;
    }
    const time = Number(match[1]);
    previews.push({ name, time: time > now + FUTURE_TOLERANCE_MS ? 0 : time, suffix: match[2] });
  }

  const compare = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
  previews.sort((a, b) => b.time - a.time || compare(a.suffix, b.suffix) || compare(a.name, b.name));
  return previews
    .slice(Math.max(keep - protectedCount, 0))
    .reverse()
    .map((preview) => preview.name);
}

/**
 * Removes renderProjectContent's oldest previews from `folder` so at most `keep` remain (see the header for
 * the order, protection, and path checks). A folder that fails its check, or that has been replaced, stops the
 * cleanup.
 */
export function prunePreviewImages(
  folder: string,
  keep: number,
  checkPath: PreviewPathCheck,
  options: IPreviewRetentionOptions = {}
): IPruneResult {
  const result: IPruneResult = { removed: 0, failed: 0, incomplete: false };
  const unlink = options.unlink ?? ((filePath: string) => fs.unlinkSync(filePath));
  let identity: fs.BigIntStats;
  let names: string[];
  try {
    checkPath(folder, "folder");
    identity = fs.lstatSync(folder, { bigint: true });
    if (!identity.isDirectory()) {
      return result;
    }
    // Links and folders named like previews aren't counted or removed.
    names = fs
      .readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      Log.debug(`Didn't remove old previews from ${folder}: ${errorText(error)}`);
      result.incomplete = true;
    }
    return result;
  }

  const toRemove = selectPreviewsToRemove(names, keep, options);
  result.incomplete = toRemove.length > MAX_REMOVALS_PER_SAVE;
  for (const name of toRemove.slice(0, MAX_REMOVALS_PER_SAVE)) {
    try {
      checkPath(folder, "folder");
      const current = fs.lstatSync(folder, { bigint: true });
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error("it was replaced");
      }
    } catch (error) {
      Log.debug(`Stopped removing old previews, because ${folder} changed: ${errorText(error)}`);
      result.incomplete = true;
      break;
    }

    const filePath = path.join(folder, name);
    try {
      checkPath(filePath, "file");
      unlink(filePath);
      result.removed++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        result.failed++;
        result.incomplete = true;
        Log.debug(`Couldn't remove old preview ${filePath}: ${errorText(error)}`);
      }
    }
  }

  return result;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
