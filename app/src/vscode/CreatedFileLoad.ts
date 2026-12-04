// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IFile from "../storage/IFile";
import IFolder from "../storage/IFolder";
import StorageUtilities from "../storage/StorageUtilities";
import Log from "../core/Log";

export interface ICreatedFileLoadOps {
  /**
   * When the created path is a directory, resolves to the storage-relative paths of the files beneath it; resolves
   * undefined for a file.
   */
  listDirectoryFiles: () => Promise<string[] | undefined>;
  reload: (file: IFile) => Promise<void>;
  notifyFileAdded: (file: IFile) => void;
}

/**
 * Loads a path reported by a file system watcher's create event into the folder tree and announces it.
 *
 * A folder moved or copied in can be reported as one event for the folder, so a created directory loads each file
 * beneath it that wasn't loaded before the event; files already loaded (from their own events) aren't announced again.
 *
 * Every failure is contained and logged, since this runs from a watcher callback with no caller to handle it.
 * If the file was inserted into the tree by this call but couldn't be loaded, it is removed again without a
 * removal notification (nothing was announced), so a later create or change event loads and announces it once.
 */
export async function loadCreatedFile(root: IFolder, relativePath: string, ops: ICreatedFileLoadOps): Promise<void> {
  let directoryFiles: string[] | undefined;

  try {
    directoryFiles = await ops.listDirectoryFiles();
  } catch (error) {
    Log.debug(`Failed to read created folder ${relativePath}: ${error}`);
    return;
  }

  if (directoryFiles) {
    // Loading one file can read its whole folder into the tree, so decide which files are new before loading any.
    const newFiles = directoryFiles.filter((filePath) => !isLoaded(root, filePath));

    for (const filePath of newFiles) {
      await loadFile(root, filePath, ops);
    }

    return;
  }

  await loadFile(root, relativePath, ops);
}

function isLoaded(root: IFolder, relativePath: string) {
  return (
    root.getFolderFromRelativePathLocal(StorageUtilities.getFolderPath(relativePath))?.files[
      StorageUtilities.canonicalizeName(StorageUtilities.getLeafName(relativePath))
    ] !== undefined
  );
}

async function loadFile(root: IFolder, relativePath: string, ops: ICreatedFileLoadOps) {
  try {
    const wasLoaded = isLoaded(root, relativePath);
    const file = await root.ensureFileFromRelativePath(relativePath);

    try {
      await ops.reload(file);
    } catch (error) {
      if (!wasLoaded) {
        detachFile(file);
      }
      throw error;
    }

    ops.notifyFileAdded(file);
  } catch (error) {
    Log.debug(`Failed to load created file ${relativePath}: ${error}`);
  }
}

function detachFile(file: IFile) {
  const files = file.parentFolder.files;
  const nameCanon = StorageUtilities.canonicalizeName(file.name);

  if (files[nameCanon] === file) {
    files[nameCanon] = undefined;
  }
}
