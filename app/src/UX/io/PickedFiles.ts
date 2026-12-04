// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Reads files the user picked or dropped while the browser still allows it.
 *
 * A picked File refers to the user's file rather than holding a copy, and Android
 * Chrome can withdraw access soon after the pick, so a later read fails with
 * NotReadableError. Reading each file once, up front, means project creation and the
 * import dialog only read memory. The trade-off is that picked files stay in memory
 * until the import finishes.
 */

export interface IPickedFileContent {
  file: File;
  content: Uint8Array;
}

/** A picked file that couldn't be read. `readError` is the browser's error, such as a NotReadableError. */
export class PickedFileReadError extends Error {
  readonly fileName: string;
  readonly readError: unknown;

  constructor(fileName: string, readError: unknown) {
    super("Could not read '" + fileName + "': " + (readError instanceof Error ? readError.message : String(readError)));

    this.name = "PickedFileReadError";
    this.fileName = fileName;
    this.readError = readError;
  }
}

async function readPickedFile(file: File): Promise<Uint8Array> {
  try {
    return new Uint8Array(await file.arrayBuffer());
  } catch (e) {
    throw new PickedFileReadError(file.name, e);
  }
}

export async function readPickedFiles(files: readonly File[]): Promise<IPickedFileContent[]> {
  const picked: IPickedFileContent[] = [];

  for (const file of files) {
    picked.push({ file, content: await readPickedFile(file) });
  }

  return picked;
}

/** Copies picked files into memory one at a time, so at most one file's bytes are held twice. */
export async function copyPickedFiles(files: readonly File[]): Promise<File[]> {
  const copies: File[] = [];

  for (const file of files) {
    copies.push(toInMemoryFile({ file, content: await readPickedFile(file) }));
  }

  return copies;
}

/** A File backed by content that was already read, so reading it can't fail later. */
export function toInMemoryFile(picked: IPickedFileContent): File {
  return new File([picked.content as BlobPart], picked.file.name, {
    type: picked.file.type,
    lastModified: picked.file.lastModified,
  });
}
