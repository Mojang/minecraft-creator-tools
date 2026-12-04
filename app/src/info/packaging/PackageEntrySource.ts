// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IFile from "../../storage/IFile";
import IFolder from "../../storage/IFolder";
import StorageUtilities from "../../storage/StorageUtilities";
import ZipStorage from "../../storage/ZipStorage";
import { ImageHeaderCollector } from "../../storage/ImageUtilites";

/**
 * The most a whole-entry read inflates. Whole reads are for JSON and .lang text, so a larger entry
 * reads as missing. The limit applies to the bytes actually inflated, not the size the zip declares.
 */
export const MaxEntryReadBytes = 16 * 1024 * 1024;

/** How much of an image other than a JPEG is read to find its format and dimensions. */
export const HeaderReadBytes = 4 * 1024 * 1024;

/**
 * The most of an image inflated to find its header. A JPEG's frame header can follow many
 * megabytes of metadata segments, which are skipped rather than kept (see ImageHeaderCollector).
 */
export const MaxImageScanBytes = 64 * 1024 * 1024;

export interface IPackageEntrySource {
  entries: { path: string; isDirectory: boolean }[];
  /** The entry's bytes, or undefined when it's missing, a folder, damaged or over MaxEntryReadBytes. */
  read: (path: string) => Promise<Uint8Array | undefined>;
  /** Enough of the entry for readImageHeader: a JPEG's frame header, or the first HeaderReadBytes. */
  readHeader: (path: string) => Promise<Uint8Array | undefined>;
  duplicatePaths?: readonly string[];
  /** False when a zip's duplicate entries couldn't be checked. */
  duplicatesChecked?: boolean;
  /** Zip entries listed under a name whose bytes can't be read (see IPackageEntryInventory). */
  unreadablePaths?: readonly string[];
  /** Compressed size of the submission, in bytes. */
  archiveSize?: number;
  /** Whether MCT loads a file with this leaf name. Only known for zips. */
  isLoadable?: (leafName: string) => boolean;
}

/**
 * Lists every entry of a Marketplace submission and reads their bytes. For a zip this is the
 * archive's raw central directory, so files the loader skips are still listed. For a loose
 * folder it walks what was loaded.
 */
export async function getPackageEntrySource(folder: IFolder): Promise<IPackageEntrySource> {
  const storage = folder.storage;
  const inventory = storage instanceof ZipStorage ? storage.getEntryInventory() : undefined;

  if (storage instanceof ZipStorage && inventory) {
    const allowAllFiles = storage.allowAllFiles;

    return {
      entries: inventory.entries.map((e) => ({ path: e.path, isDirectory: e.isDirectory })),
      read: (path) => storage.readEntryBytes(path, MaxEntryReadBytes),
      readHeader: async (path) => {
        const collector = new ImageHeaderCollector(HeaderReadBytes);
        const found = await storage.scanEntryBytes(path, (chunk) => collector.push(chunk), MaxImageScanBytes);
        return found ? collector.bytes() : undefined;
      },
      duplicatePaths: inventory.duplicatePaths,
      duplicatesChecked: inventory.centralDirectoryRead,
      unreadablePaths: inventory.unreadablePaths,
      archiveSize: inventory.archiveSize,
      isLoadable: (leaf) => !leaf.includes("#") && (allowAllFiles || StorageUtilities.isUsableFile(leaf)),
    };
  }

  const entries: { path: string; isDirectory: boolean }[] = [];
  const files = new Map<string, IFile>();
  await collectEntries(folder, "", entries, files);

  const read = async (path: string) => {
    const file = files.get(path);

    if (!file) {
      return undefined;
    }

    if (!file.isContentLoaded) {
      await file.loadContent();
    }

    return StorageUtilities.getContentsAsBinary(file) ?? undefined;
  };

  return {
    entries,
    read,
    readHeader: async (path) => {
      const bytes = await read(path);
      if (!bytes) {
        return undefined;
      }

      const collector = new ImageHeaderCollector(HeaderReadBytes);
      collector.push(bytes.subarray(0, MaxImageScanBytes));
      return collector.bytes();
    },
  };
}

async function collectEntries(
  folder: IFolder,
  prefix: string,
  entries: { path: string; isDirectory: boolean }[],
  files: Map<string, IFile>
) {
  if (!folder.isLoaded) {
    await folder.load();
  }

  for (const file of Object.values(folder.files)) {
    if (file) {
      entries.push({ path: prefix + file.name, isDirectory: false });
      files.set(prefix + file.name, file);
    }
  }

  for (const child of Object.values(folder.folders)) {
    if (child && !StorageUtilities.isIgnorableFolder(child.name)) {
      entries.push({ path: prefix + child.name + "/", isDirectory: true });
      await collectEntries(child, prefix + child.name + "/", entries, files);
    }
  }
}
