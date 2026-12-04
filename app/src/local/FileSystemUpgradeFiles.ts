// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * File system implementations of the upgrader's source and destination (../upgrade/UpgradeFiles.ts).
 *
 * - The source lists every file under the input with fs.readdir, not NodeFolder, which skips folders
 *   and file types it doesn't edit. It refuses symbolic links and other special entries: following one
 *   could copy files from outside the input (or loop forever), and leaving it out would make the copy
 *   incomplete, so the creator decides.
 * - The destination copies unchanged files with fs.copyFile, so their bytes are exactly the input's, and
 *   never overwrites: copyFile uses COPYFILE_EXCL and writes use the "wx" flag. Parent folders are
 *   created as needed. ContentUpgradeRunner points it at a staging folder inside the output, claimed on
 *   the first write, and publishes that into the output.
 */

import * as fs from "fs";
import * as path from "path";
import { UpgradeInputError } from "../upgrade/ContentUpgrader";
import {
  IUpgradeDestination,
  IUpgradeInputListing,
  IUpgradeSource,
  isLeftOutFile,
  isLeftOutFolder,
} from "../upgrade/UpgradeFiles";

const MAX_LISTED = 10;

/** The host path for a content-relative path; throws if it would leave the root. */
function hostPath(root: string, relative: string): string {
  const parts = relative.split("/");
  if (!relative || path.isAbsolute(relative) || parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`Invalid content path: ${relative}`);
  }
  return path.join(root, ...parts);
}

export class FileSystemUpgradeSource implements IUpgradeSource {
  constructor(readonly root: string) {}

  async list(): Promise<IUpgradeInputListing> {
    const listing: IUpgradeInputListing = { files: [], emptyFolders: [], leftOut: [] };
    const links: string[] = [];
    const special: string[] = [];

    const unreadable = (entry: string, e: unknown) =>
      new UpgradeInputError(`Couldn't read ${entry}: ${e instanceof Error ? e.message : String(e)}`, "input");

    // Returns once every non-left-out folder will exist in the copy: through its files, or as an empty folder.
    const walk = async (folder: string, prefix: string) => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(folder, { withFileTypes: true });
      } catch (e) {
        throw unreadable(`the folder ${folder}`, e);
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      let copiesSomething = false;
      for (const entry of entries) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        let type: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean } = entry;
        if (entry.isSymbolicLink()) {
          // On Windows, readdir reports every reparse point as a link, including OneDrive files and folders;
          // lstat reports only real links and junctions as links.
          try {
            type = await fs.promises.lstat(path.join(folder, entry.name));
          } catch (e) {
            throw unreadable(path.join(folder, entry.name), e);
          }
        }
        if (type.isSymbolicLink()) {
          links.push(relative);
        } else if (type.isDirectory()) {
          if (isLeftOutFolder(entry.name)) {
            listing.leftOut.push(relative + "/");
          } else {
            await walk(path.join(folder, entry.name), relative);
            copiesSomething = true;
          }
        } else if (type.isFile()) {
          if (isLeftOutFile(relative)) {
            listing.leftOut.push(relative);
          } else {
            listing.files.push(relative);
            copiesSomething = true;
          }
        } else {
          special.push(relative);
        }
      }
      if (!copiesSomething && prefix) listing.emptyFolders.push(prefix);
    };
    await walk(this.root, "");

    if (links.length || special.length) {
      const all = [...links, ...special];
      const shown =
        all.slice(0, MAX_LISTED).join(", ") + (all.length > MAX_LISTED ? `, and ${all.length - MAX_LISTED} more` : "");
      throw new UpgradeInputError(
        `The input has symbolic links or other special files, which the upgrade can't copy faithfully: ${shown}. ` +
          "Replace each link with the files it points to, or move it out of the input, then upgrade again.",
        "input"
      );
    }
    return listing;
  }

  async readBytes(relative: string): Promise<Uint8Array> {
    return fs.promises.readFile(hostPath(this.root, relative));
  }
}

export class FileSystemUpgradeDestination implements IUpgradeDestination {
  /**
   * `getRoot` gives the folder to write into, before every write: ContentUpgradeRunner claims the output on
   * the first, so a run the upgrade refuses before writing creates nothing, and checks the claim still holds
   * on the rest.
   */
  constructor(
    readonly sourceRoot: string,
    private readonly getRoot: () => string
  ) {}

  private async prepare(relative: string): Promise<string> {
    const target = hostPath(this.getRoot(), relative);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    return target;
  }

  async copyFile(relative: string): Promise<void> {
    const target = await this.prepare(relative);
    await fs.promises.copyFile(hostPath(this.sourceRoot, relative), target, fs.constants.COPYFILE_EXCL);
  }

  async writeFile(relative: string, content: Uint8Array): Promise<void> {
    const target = await this.prepare(relative);
    await fs.promises.writeFile(target, content, { flag: "wx" });
  }

  async createFolder(relative: string): Promise<void> {
    await fs.promises.mkdir(hostPath(this.getRoot(), relative), { recursive: true });
  }
}
