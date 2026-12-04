// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IFolder from "../storage/IFolder";

/**
 * Detaches a folder that is already gone from disk from the loaded folder tree.
 *
 * A recursive watcher may report only the deleted (or moved) directory, not each file in it, so every loaded
 * descendant file is reported through onFileRemoved (exactly once) before the folder is dropped from its parent.
 * Nothing is deleted on disk. Descendants that were never loaded are not reported, since nothing references them.
 */
export function detachDeletedFolder(folder: IFolder, onFileRemoved: (storageRelativePath: string) => void) {
  const removedPaths: string[] = [];

  collectLoadedFilePaths(folder, removedPaths);

  folder.parentFolder?.removeFolder(folder.name);

  for (const path of removedPaths) {
    onFileRemoved(path);
  }

  return removedPaths;
}

function collectLoadedFilePaths(folder: IFolder, paths: string[]) {
  for (const fileName in folder.files) {
    const file = folder.files[fileName];

    if (file) {
      paths.push(file.storageRelativePath);
    }
  }

  for (const folderName in folder.folders) {
    const childFolder = folder.folders[folderName];

    if (childFolder) {
      collectLoadedFilePaths(childFolder, paths);
    }
  }
}
