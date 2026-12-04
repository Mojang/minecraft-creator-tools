// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The raw layout of a zip archive as it was uploaded, captured before any load-time filtering.
 *
 * ZipFolder drops entries it doesn't recognize (unknown extensions, names containing '#'), and
 * project inference later ignores OS metadata such as __MACOSX. Marketplace packaging checks
 * need to see everything the creator actually shipped, so ZipStorage records this inventory
 * while loading.
 */
export interface IPackageEntry {
  /** The entry name exactly as stored in the archive, using '/' separators. */
  path: string;
  isDirectory: boolean;
  /** The size the archive declares for the entry once extracted. */
  uncompressedSize: number;
}

export default interface IPackageEntryInventory {
  entries: IPackageEntry[];

  /** Size of the archive file itself in bytes. */
  archiveSize: number;

  /**
   * Entry names that appear more than once in the zip's central directory. JSZip keeps only
   * the last entry for each name, so these come from a direct central directory read.
   */
  duplicatePaths: string[];

  /**
   * Entries the central directory lists under a name JSZip didn't keep: JSZip resolves "." and ".."
   * segments and uses the local header's name. Their bytes can't be read for validation.
   */
  unreadablePaths: string[];

  /** False when the central directory couldn't be read, so duplicatePaths is unknown and empty. */
  centralDirectoryRead: boolean;
}
