// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { IEvent } from "ste-events";
import IFile from "./IFile";
import IStorage, { IFolderMove } from "./IStorage";
import IStorageObject from "./IStorageObject";

export enum FolderErrorStatus {
  none = 0,
  unreadable = 1,
}

export default interface IFolder extends IStorageObject {
  lastLoadedOrSaved: Date | null;
  parentFolder: IFolder | null;
  storage: IStorage;

  ensuredName: string;

  extendedPath: string;

  fileCount: number;
  folderCount: number;

  folders: { [name: string]: IFolder | undefined };
  files: { [name: string]: IFile | undefined };

  allFiles: AsyncIterable<IFile>;

  isLoaded: boolean;
  canIgnore: boolean;

  errorStatus?: FolderErrorStatus;

  /**
   * Whether the folder's last load failed, so it may be missing contents: an existing folder couldn't be
   * listed (an HTTP index, browser or desktop directory, or VS Code read failed), an entry couldn't be
   * stat'ed, or a stored listing didn't parse. A folder that doesn't exist isn't a failure, and a complete
   * load clears it. Worker hydration carries it over. Unlike errorStatus, it doesn't make traversals skip
   * the folder. EngineVersionCommandGuard relies on it to never read an incomplete listing as command-free.
   */
  loadFailed?: boolean;

  /**
   * Names of entries the last listing left out because they're symbolic links (NodeStorage.skipSymbolicLinks), so a
   * check can tell "not there" from "there, but not followed". Only NodeFolder sets it.
   */
  linkedEntryNames?: string[];

  /**
   * Whether saving the folder's listing keeps entries that other writers (such as other browser
   * tabs) added since this folder loaded, instead of replacing them with this copy's entries. Set it
   * on listings that several tabs add to, such as the project list. Only BrowserFolder uses it.
   */
  mergesListingOnSave?: boolean;

  onFolderMoved: IEvent<IFolder, IFolderMove>;
  onChildFolderMoved: IEvent<IFolder, IFolderMove>;

  rename(name: string): Promise<boolean>;
  moveTo(newStorageRelativePath: string): Promise<boolean>;

  load(force?: boolean): Promise<Date>;

  exists(): Promise<boolean>;
  ensureExists(): Promise<boolean>;

  dispose(): void;

  deleteThisFolder(): Promise<boolean>;
  deleteAllFolderContents(): Promise<boolean>;

  deleteFileFromRelativePath(path: string): Promise<boolean>;

  removeFolder(name: string): boolean;

  getFileFromRelativePath(serverRelativePath: string): Promise<IFile | undefined>;
  getFolderFromRelativePath(serverRelativePath: string): Promise<IFolder | undefined>;
  getFolderFromRelativePathLocal(serverRelativePath: string): IFolder | undefined;
  getFolderByIndex(index: number): IFolder | undefined;
  getSortedFolderKeys(): string[];
  getSortedFileKeys(): string[];

  scanForChanges(): Promise<void>;

  ensureFolderFromRelativePath(serverRelativePath: string): Promise<IFolder>;
  ensureFileFromRelativePath(serverRelativePath: string): Promise<IFile>;
  setStructureFromFileList(fileList: string[]): Promise<void>;

  saveAll(force?: boolean): Promise<boolean>;

  clearAllManagers(): void;

  getFolderRelativePath(toFolder: IFolder): string | undefined;

  folderExists(name: string): boolean;
  fileExists(name: string): boolean;

  ensureFolder(name: string): IFolder;
  ensureFile(name: string): IFile;

  deleteFile(name: string): Promise<boolean>;
  createFile(name: string): Promise<IFile>;
}
