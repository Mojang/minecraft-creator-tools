// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * A folder move that failed part-way and was undone. The folder is back at its original
 * path, and its files are marked to be saved there. Storage that moves a folder by copying
 * it throws this, so callers know that copying the folder again won't help.
 */
export default class FolderMoveError extends Error {
  readonly moveError: unknown;

  constructor(folderPath: string, moveError: unknown) {
    super(
      "Could not move '" + folderPath + "': " + (moveError instanceof Error ? moveError.message : String(moveError))
    );

    this.name = "FolderMoveError";
    this.moveError = moveError;
  }
}
