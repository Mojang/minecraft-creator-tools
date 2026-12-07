// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IFolder from "./IFolder";
import IFile from "./IFile";
import BrowserFile from "./BrowserFile";
import BrowserStorage from "./BrowserStorage";
import StorageUtilities from "./StorageUtilities";
import Utilities from "./../core/Utilities";
import Log from "./../core/Log";

import localforage from "localforage";
import IFolderState from "./IFolderState";
import IFileState from "./IFileState";
import IFolderSummaryState from "./IFolderSummaryState";
import FolderBase from "./FolderBase";
import FolderMoveError from "./FolderMoveError";

/**
 * BrowserFolder - a folder in browser storage (IndexedDB, through localForage).
 *
 * KEYS
 * - A file's content is stored under its full path: `fs.<storage>/root/<folder>/<file name>`.
 * - A folder's listing (an IFolderState: the names, sizes and dates of its files and child
 *   folders) is stored under its full path plus "/". Folder paths use canonicalized names.
 * - A folder or file is reachable only if every listing from the root down names it. Loading
 *   a folder reads its listing; a file's content is read when it's first used.
 * - Every write is a separate IndexedDB transaction, so nothing spanning several keys is atomic.
 *
 * MOVES (BrowserFile.moveTo, BrowserFolder.moveTo)
 * A move persists right away, like a file system rename. It moves what's stored: unsaved edits
 * stay unsaved in memory, and a later save writes them to the new keys. Its writes go in an order
 * that keeps every listed entry backed by its key if the page closes or a write fails:
 *   1. Copy the stored content (for a folder, every listing and file key its listings or the
 *      in-memory folders name) to the new keys. A move refuses a destination that already has stored keys. Nothing names the copies
 *      yet, so a failure here just removes them.
 *   2. Make sure each ancestor's listing names the destination folder, deepest first. This can
 *      leave new, empty folders behind, but it doesn't make the copy reachable.
 *   3. Check, with nothing awaited after it, that the destination name is still free in memory,
 *      and reserve it: until the commit is decided, the moved file or folder answers to both
 *      names, so nothing can create another one under either.
 *   4. Commit with one listing write: add the entry to the destination folder's listing, or, for
 *      a rename within one folder, swap the old entry for the new one. If this write fails, the
 *      reservation is dropped, the copies are removed, and the move throws. Otherwise the
 *      in-memory tree switches to the new name, and (for a folder) listeners hear of the move then,
 *      with nothing awaited in between, so project items never lag behind the tree.
 *   5. Unlink the original from its folder's listing (moves between folders only), then delete
 *      the old keys. If the unlink fails, the move still succeeds, and the old keys stay because a
 *      listing still names them: both copies remain until the next save of that folder drops the
 *      old entry (a forced reload of it before then brings the old entry back into memory).
 * Listings are edited entry by entry from what's stored, so a move doesn't also persist unrelated
 * unsaved changes in the folders it passes through.
 *
 * CONCURRENCY
 * BrowserStorage.keyLock orders moves and deletes against every other key read and write in the
 * same storage. Moves and deletes hold it exclusively for their whole operation; loads and saves
 * (including a whole saveAll) hold it shared, and work out their keys only once they have it. So a
 * load can't read a half-moved listing and put the old name back, and a save can't write content
 * to a key a move is about to delete. A delete unlinks its entry before deleting keys, like a move.
 * A file or folder object that's no longer in the tree (deleted, or replaced by another object for
 * the same name) doesn't write or delete keys, so a stale object can't undo its replacement. A
 * failed content write throws and leaves the file unsaved. Code holding the lock must call the
 * unlocked cores (`_loadCore`, `_saveCore`, `_saveAllCore`, BrowserFile `_saveContentCore`), not
 * the public methods, or it waits on itself.
 *
 * OWNERSHIP
 * A file or folder created in a moving folder after the move looked at it can arrive at a key
 * that already holds something it didn't write. It's marked (`_isKeyUnowned`,
 * `_isListingKeyUnowned`), along with everything in it and anything created in it later, and
 * anything still unchecked when the move switches paths is marked the same way. A file or folder
 * that is marked, or is in a marked folder, never reads, copies, lists or deletes what's stored
 * under its key. Before writing, it checks that its key and every marked ancestor's are free, and
 * only then clears those marks (`_claimListingKeys`).
 *
 * Another BrowserStorage over the same database isn't covered: a web worker reading the project
 * may briefly see a listing that names a key a move has just deleted, and two tabs editing the
 * same project overwrite each other's listings, as they could before moves persisted right away.
 */
export default class BrowserFolder extends FolderBase implements IFolder {
  mergesListingOnSave?: boolean;

  private _name: string;
  private _parentPath: string;
  private _lastSavedContent: string;

  /** Whether the stored listing may be missing a file whose content was saved; the next save writes it. */
  _listingNeedsSave = false;

  /**
   * Set when a folder move brought this folder, created while the move committed, to a listing key
   * that already held something (see "OWNERSHIP" above). Until a save finds the key free, this
   * folder and everything in it don't write, read or delete what's stored under their keys.
   */
  _isListingKeyUnowned = false;
  private _storage: BrowserStorage;
  private _parentFolder: BrowserFolder | null;

  get storage(): BrowserStorage {
    return this._storage;
  }

  get parentFolder(): BrowserFolder | null {
    return this._parentFolder;
  }

  folders: { [id: string]: BrowserFolder | undefined };
  files: { [id: string]: BrowserFile | undefined };

  lastSavedFileCount: number;
  modifiedAtLoad?: Date;

  get name() {
    return this._name;
  }

  get fullPath() {
    return this._parentPath + BrowserStorage.slashFolderDelimiter + StorageUtilities.canonicalizeName(this.name);
  }

  /** The key this folder's listing is stored under. */
  get _listingKey() {
    return this.fullPath + BrowserStorage.slashFolderDelimiter;
  }

  constructor(storage: BrowserStorage, parentFolder: BrowserFolder | null, parentPath: string, folderName: string) {
    super();

    this._storage = storage;
    this._parentFolder = parentFolder;

    this._parentPath = parentPath;
    this._name = folderName;
    this._lastSavedContent = "";

    this.lastSavedFileCount = 0;

    // Null-prototype maps, so a name such as "toString" isn't mistaken for an existing child.
    this.folders = Object.create(null);
    this.files = Object.create(null);
  }

  ensureFile(name: string): BrowserFile {
    const nameCanon = StorageUtilities.canonicalizeName(name);

    let candFile = this.files[nameCanon];

    if (candFile == null) {
      candFile = new BrowserFile(this, name);

      // Under a listing this folder doesn't own, what's stored at the new file's key isn't its own.
      candFile._isKeyUnowned = this._isUnderUnownedListing();

      this.files[nameCanon] = candFile;

      this.storage.notifyFileAdded(candFile);
    }

    return candFile;
  }

  async exists(): Promise<boolean> {
    return true;
  }

  async ensureExists(): Promise<boolean> {
    return true;
  }

  async deleteThisFolder(): Promise<boolean> {
    if (this.storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    return this.storage.keyLock.runExclusive(async () => {
      if (this.storage.readOnly) {
        throw new Error("Can't save read-only file.");
      }

      // A folder object that's already been deleted or replaced must not delete its replacement.
      if (!this._isAttached()) {
        return false;
      }

      // Unlink first, so no listing names a folder whose keys are being deleted, then take it out of
      // the tree, so a later save can't write a listing for a partly deleted folder. An entry with
      // the name of a folder that doesn't own its key isn't this folder's.
      const parentFolder = this._parentFolder;

      if (parentFolder && !this._isUnderUnownedListing()) {
        await parentFolder._editStoredListing((state) => BrowserFolder.removeStoredEntry(state.folders, this.name));
      }

      this.removeMeFromParent();
      parentFolder?._forgetPublishedRemoval(parentFolder.folders, StorageUtilities.canonicalizeName(this.name));

      await this._deleteCore();

      return true;
    });
  }

  /** Deletes the stored keys of this folder and everything in it. The caller must hold storage.keyLock exclusively. */
  private async _deleteCore() {
    // What's stored under a key this folder or a file in it doesn't own isn't theirs to delete.
    const ownsListing = !this._isUnderUnownedListing();

    if (ownsListing) {
      await this._loadCore(true);
    }

    for (const folderName in this.folders) {
      await this.folders[folderName]?._deleteCore();
    }

    for (const fileName in this.files) {
      const file = this.files[fileName];

      if (file && file._ownsKey()) {
        await localforage.removeItem(file.fullPath);
      }
    }

    if (ownsListing) {
      await localforage.removeItem(this._listingKey);
    }
  }

  /**
   * Deletes the file named `name`. The name is looked up only once any move has finished, so a
   * name a move had reserved but didn't keep can't delete the file under its other name.
   */
  override async deleteFile(name: string): Promise<boolean> {
    if (this.storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    return this.storage.keyLock.runExclusive(async () => {
      const file = this.files[StorageUtilities.canonicalizeName(name)];

      return file ? file._deleteCore() : false;
    });
  }

  /** deleteFile() for a path relative to this folder; the path is resolved under the lock too. */
  override async deleteFileFromRelativePath(path: string): Promise<boolean> {
    if (this.storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    return this.storage.keyLock.runExclusive(async () => {
      const file = await this._findFileCore(path);

      return file ? file._deleteCore() : false;
    });
  }

  /**
   * getFileFromRelativePath() for code that already holds storage.keyLock, resolving the path the
   * same way: each segment names a child folder, the last one the file.
   */
  private async _findFileCore(path: string): Promise<BrowserFile | undefined> {
    path = this.canonicalizePath(path);

    if (path.length < 2 || path[0] !== "/") {
      throw new Error("Storage relative path '" + path + "' is not in the right format.");
    }

    const segments = path.substring(1).split("/");
    let folder: BrowserFolder | undefined = this;

    for (let i = 0; folder && i < segments.length - 1; i++) {
      await folder._loadCore(false);
      folder = folder.folders[StorageUtilities.canonicalizeName(segments[i])];
    }

    if (!folder) {
      return undefined;
    }

    await folder._loadCore(false);

    return folder.files[StorageUtilities.canonicalizeName(segments[segments.length - 1])];
  }

  async deleteAllFolderContents(): Promise<boolean> {
    throw new Error("Deletion of all folder contents at " + this.fullPath + " is not supported.");
  }

  ensureFolder(name: string): BrowserFolder {
    const nameCanon = StorageUtilities.canonicalizeName(name);

    let candFolder = this.folders[nameCanon];

    if (!candFolder) {
      candFolder = new BrowserFolder(this._storage, this, this.fullPath, name);
      candFolder._isListingKeyUnowned = this._isUnderUnownedListing();

      this.folders[nameCanon] = candFolder;
    }

    return candFolder;
  }

  async scanForChanges(): Promise<void> {
    // no-op for browser storage
  }

  _removeFile(file: IFile) {
    const nameCanon = StorageUtilities.canonicalizeName(file.name);

    const candFile = this.files[nameCanon];

    Log.assert(candFile === file, "Files don't match.");

    this.files[nameCanon] = undefined;

    this.storage.notifyFileRemoved(this.storageRelativePath + file.name);
  }

  _addExistingFile(file: BrowserFile) {
    const nameCanon = StorageUtilities.canonicalizeName(file.name);

    if (Utilities.isUsableAsObjectKey(nameCanon)) {
      this.files[nameCanon] = file;
    }
  }

  /** Whether this folder is still reachable from the storage root in memory. */
  _isAttached(): boolean {
    let folder: BrowserFolder = this;

    while (folder._parentFolder) {
      if (folder._parentFolder.folders[StorageUtilities.canonicalizeName(folder.name)] !== folder) {
        return false;
      }

      folder = folder._parentFolder;
    }

    return folder === this._storage.rootFolder;
  }

  /**
   * The in-memory folder at `path` (relative to this folder), without loading or creating
   * anything. Reads the path as ensureFolderFromRelativePath does.
   */
  _findFolder(path: string): BrowserFolder | undefined {
    let folder: BrowserFolder | undefined = this;

    path = this.canonicalizePath(path);

    if (path.startsWith("./")) {
      path = path.substring(1);
    }

    for (const segment of path.split("/")) {
      if (segment.length > 0) {
        folder = folder.folders[StorageUtilities.canonicalizeName(segment)];

        if (!folder) {
          return undefined;
        }
      }
    }

    return folder;
  }

  /**
   * Resolves the folder a move goes into from the storage root. StorageBase's
   * ensureFolderFromStorageRelativePath would take a top-level folder named "root" for the root.
   * Loads folders, so it must run before the move takes storage.keyLock.
   */
  async _ensureMoveDestination(folderPath: string): Promise<BrowserFolder> {
    const root = this._storage.rootFolder;

    return (folderPath.length === 0 ? root : await root.ensureFolderFromRelativePath(folderPath)) as BrowserFolder;
  }

  /** Throws unless the destination resolved before the lock was taken is still at `folderPath`. */
  _checkMoveDestination(destination: BrowserFolder, folderPath: string) {
    if (this._storage.rootFolder._findFolder(folderPath) !== destination) {
      throw new Error("The destination folder moved or was deleted.");
    }
  }

  _summaryState(): IFolderSummaryState {
    return {
      name: this.name,
      fileCount: Utilities.lengthOfDictionary(this.files),
      modified: this.modifiedAtLoad == null ? new Date() : this.modifiedAtLoad,
    };
  }

  /** The size a listing records for stored content. */
  static storedSize(content: unknown) {
    if (typeof content === "string") {
      return content.length;
    }

    if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
      return content.byteLength;
    }

    return -1;
  }

  /**
   * Reads this folder's stored listing, or undefined if it has none. Throws if the listing can't
   * be parsed, so a move stops rather than writing over a listing it doesn't understand.
   */
  async _readStoredListing(): Promise<IFolderState | undefined> {
    return BrowserFolder._parseStoredListing(await localforage.getItem<string>(this._listingKey), this.fullPath);
  }

  private static _parseStoredListing(content: string | null, folderPath: string): IFolderState | undefined {
    if (content == null) {
      return undefined;
    }

    const state = JSON.parse(content) as IFolderState;

    if (!state || !Array.isArray(state.files) || !Array.isArray(state.folders)) {
      throw new Error("The stored listing of '" + folderPath + "' isn't valid.");
    }

    return state;
  }

  /**
   * Applies `edit` to this folder's stored listing (an empty one if it has none), and writes the
   * listing back if `edit` returns true. Only the entries `edit` changes are written, not the rest
   * of the in-memory folder. The caller must hold storage.keyLock exclusively.
   */
  async _editStoredListing(edit: (state: IFolderState) => boolean): Promise<void> {
    await this._claimListingKeys();

    const editListing = async () => {
      const state = (await this._readStoredListing()) ?? { updated: new Date(), files: [], folders: [] };

      if (edit(state)) {
        state.updated = new Date();
        await localforage.setItem<string>(this._listingKey, JSON.stringify(state));
      }
    };

    // A merging folder's listing is edited under the same cross-tab lock as its saves, so neither
    // writes over an entry the other just added.
    if (this.mergesListingOnSave) {
      await BrowserFolder.withListingLock(this._listingKey, editListing);
    } else {
      await editListing();
    }
  }

  /**
   * In a merging folder (mergesListingOnSave), a name that's present with no value marks a removal
   * a merged save still has to publish. Once the stored listing has dropped the entry, the mark is
   * forgotten, so a later merged save keeps what another tab saves under that name.
   */
  _forgetPublishedRemoval(map: { [name: string]: unknown }, nameCanon: string) {
    if (
      this.mergesListingOnSave &&
      Object.prototype.hasOwnProperty.call(map, nameCanon) &&
      map[nameCanon] === undefined
    ) {
      delete map[nameCanon];
    }
  }

  /** Puts a reserved name back as it was: absent, or present with no value (see mergesListingOnSave). */
  static _restoreEntry(map: { [name: string]: unknown }, name: string, wasPresent: boolean) {
    if (wasPresent) {
      map[name] = undefined;
    } else {
      delete map[name];
    }
  }

  /**
   * Makes sure each folder from this one up to the root is named in its parent's stored listing,
   * deepest first. The caller must hold storage.keyLock exclusively.
   */
  async _linkIntoStoredAncestors(): Promise<void> {
    for (let child: BrowserFolder = this; child._parentFolder; child = child._parentFolder) {
      const childState = child._summaryState();

      await child._parentFolder._editStoredListing((state) => {
        if (BrowserFolder.findStoredEntry(state.folders, childState.name) >= 0) {
          return false;
        }

        state.folders.push(childState);
        return true;
      });
    }
  }

  /** Index of the entry named `name` (compared canonically) in a stored listing, or -1. */
  static findStoredEntry(entries: { name: string }[], name: string): number {
    const nameCanon = StorageUtilities.canonicalizeName(name);

    return entries.findIndex((entry) => StorageUtilities.canonicalizeName(entry.name) === nameCanon);
  }

  /** Removes the entry named `name` from a stored listing. Returns whether there was one. */
  static removeStoredEntry(entries: { name: string }[], name: string): boolean {
    const index = BrowserFolder.findStoredEntry(entries, name);

    if (index < 0) {
      return false;
    }

    entries.splice(index, 1);
    return true;
  }

  /**
   * Writes `content` to a move's destination key, and records the key in `newKeys` for removal if
   * the move fails. Refuses a key that holds other content, which may be a file saved just before
   * its folder's listing. A key that already holds the same content (for a listing, the same
   * entries) is what an interrupted earlier attempt at this move left, so a retry uses it as is,
   * without taking it over: a failed retry leaves it where it was.
   */
  static async _writeMovedKey(
    key: string,
    content: unknown,
    newKeys: string[],
    isListing?: boolean,
    presentKeys?: string[]
  ) {
    const existing = await localforage.getItem(key);

    if (existing !== null) {
      const isSame = isListing
        ? BrowserFolder._listingEntryNames(existing) === BrowserFolder._listingEntryNames(content)
        : StorageUtilities.contentsAreEqual(BrowserFolder._comparable(existing), BrowserFolder._comparable(content));

      if (!isSame) {
        throw new Error(BrowserFolder.occupiedMessage);
      }

      presentKeys?.push(key);
      return;
    }

    await localforage.setItem(key, content);
    newKeys.push(key);
    presentKeys?.push(key);
  }

  static readonly occupiedMessage = "Something else is already stored under that name.";

  private static _comparable(content: unknown): string | Uint8Array | null {
    if (typeof content === "string" || content instanceof Uint8Array) {
      return content;
    }

    return content instanceof ArrayBuffer ? new Uint8Array(content) : null;
  }

  /** The entry names of a stored listing, ignoring the dates a copy of it may have rewritten. */
  private static _listingEntryNames(content: unknown) {
    try {
      const state = BrowserFolder._parseStoredListing(content as string, "");

      // Exact spellings: a file's key uses its listed name as is.
      return JSON.stringify([
        state?.files.map((entry) => entry.name).sort(),
        state?.folders.map((entry) => entry.name).sort(),
      ]);
    } catch {
      return undefined;
    }
  }

  /** Points this folder and the folders in it at a new parent path, after a move. */
  private _setParentPath(parentPath: string) {
    this._parentPath = parentPath;

    for (const folderName in this.folders) {
      this.folders[folderName]?._setParentPath(this.fullPath);
    }
  }

  /**
   * Copies every stored key under `oldPath` to the same place under `newPath`: the files its
   * listing or the in-memory folder names, each child folder the same way, then the listing.
   * A file saved without its listing (the page closed in between) is added to the copied listing,
   * so the copy is as reachable as the original. Records each key written in `newKeys` and each
   * key copied from in `oldKeys`. The caller must hold storage.keyLock exclusively.
   */
  private static async _copyStoredTree(
    folder: BrowserFolder | undefined,
    oldPath: string,
    newPath: string,
    newKeys: string[],
    oldKeys: string[],
    presentKeys: string[],
    checked: Set<BrowserFile | BrowserFolder>
  ) {
    if (folder) {
      checked.add(folder);
    }

    const delimiter = BrowserStorage.slashFolderDelimiter;
    // A listing this folder doesn't own isn't its to move.
    const listingContent = folder?._isUnderUnownedListing()
      ? null
      : await localforage.getItem<string>(oldPath + delimiter);
    const storedState = BrowserFolder._parseStoredListing(listingContent, oldPath);
    const state: IFolderState = storedState ?? { updated: new Date(), files: [], folders: [] };
    let isStateChanged = false;

    const listedFiles = new Set(state.files.map((fileState) => StorageUtilities.canonicalizeName(fileState.name)));
    const fileNames = new Set<string>(state.files.map((fileState) => fileState.name));

    // A live file spelled differently from its listing would save under a key nothing names.
    for (const fileState of state.files) {
      const liveFile = folder?.files[StorageUtilities.canonicalizeName(fileState.name)];

      if (liveFile && liveFile.name !== fileState.name) {
        liveFile._adoptStoredName(fileState.name);
      }
    }

    for (const fileKey in folder?.files ?? {}) {
      const file = folder?.files[fileKey];

      if (file && !listedFiles.has(StorageUtilities.canonicalizeName(file.name))) {
        fileNames.add(file.name);
      }
    }

    for (const fileName of fileNames) {
      const newKey = newPath + delimiter + fileName;
      const liveFile = folder?.files[StorageUtilities.canonicalizeName(fileName)];

      // A file created since the spelling pass above can spell a listed name differently. It takes
      // the listed spelling, as a load would. A file whose key is still spelled otherwise isn't
      // counted as checked, so the late-arrival check looks at the key it does have.
      if (liveFile && liveFile.name !== fileName && listedFiles.has(StorageUtilities.canonicalizeName(fileName))) {
        liveFile._adoptStoredName(fileName);
      }

      if (liveFile && liveFile.name === fileName) {
        checked.add(liveFile);
      }

      // Content under a key the file doesn't own isn't its to move.
      const content =
        liveFile && !liveFile._ownsKey() ? null : await localforage.getItem(oldPath + delimiter + fileName);

      if (content !== null) {
        await BrowserFolder._writeMovedKey(newKey, content, newKeys, false, presentKeys);
        oldKeys.push(oldPath + delimiter + fileName);

        if (liveFile) {
          liveFile._isStored = true;
        }

        if (!listedFiles.has(StorageUtilities.canonicalizeName(fileName))) {
          state.files.push({ name: fileName, size: BrowserFolder.storedSize(content), modified: new Date() });
          isStateChanged = true;
        }
      } else if ((await localforage.getItem(newKey)) !== null) {
        // A file that was never saved has nothing to copy, but a later save would write here.
        throw new Error(BrowserFolder.occupiedMessage);
      }
    }

    const childFolders = new Map<string, { name: string; folder: BrowserFolder | undefined }>();

    for (const folderState of state.folders) {
      const nameCanon = StorageUtilities.canonicalizeName(folderState.name);

      childFolders.set(nameCanon, { name: folderState.name, folder: folder?.folders[nameCanon] });
    }

    for (const folderKey in folder?.folders ?? {}) {
      const childFolder = folder?.folders[folderKey];

      if (childFolder && !childFolders.has(folderKey)) {
        childFolders.set(folderKey, { name: childFolder.name, folder: childFolder });
      }
    }

    const listedFolders = new Set(
      state.folders.map((folderState) => StorageUtilities.canonicalizeName(folderState.name))
    );

    for (const [nameCanon, child] of childFolders) {
      const keyCountBefore = presentKeys.length;

      await BrowserFolder._copyStoredTree(
        child.folder,
        oldPath + delimiter + nameCanon,
        newPath + delimiter + nameCanon,
        newKeys,
        oldKeys,
        presentKeys,
        checked
      );

      if (presentKeys.length > keyCountBefore && !listedFolders.has(nameCanon)) {
        state.folders.push(child.folder?._summaryState() ?? { name: child.name, fileCount: 0, modified: new Date() });
        isStateChanged = true;
      }
    }

    // Written last, so a listing is never copied before the keys it names.
    if (listingContent != null || isStateChanged) {
      await BrowserFolder._writeMovedKey(
        newPath + delimiter,
        isStateChanged ? JSON.stringify(state) : listingContent,
        newKeys,
        true,
        presentKeys
      );

      if (listingContent != null) {
        oldKeys.push(oldPath + delimiter);
      }
    } else if ((await localforage.getItem(newPath + delimiter)) !== null) {
      // A folder that was never saved has no listing to copy, but a later save would write one here.
      throw new Error(BrowserFolder.occupiedMessage);
    }
  }

  /**
   * Checks the destination keys of files and folders created in the moving folder after the copy
   * looked at it, which would save into the destination too. Keys the copy put there are theirs.
   * Before the commit, an occupied key refuses the move; after it, the file or folder is marked so
   * it never writes over, deletes or moves what's there. Returns whether it found any, so the
   * caller can look again: each check awaits, and more can be created meanwhile.
   */
  private static async _checkLateArrivals(
    folder: BrowserFolder,
    newPath: string,
    checked: Set<BrowserFile | BrowserFolder>,
    presentKeys: Set<string>,
    isCommitted: boolean
  ): Promise<boolean> {
    const delimiter = BrowserStorage.slashFolderDelimiter;
    const isOccupied = async (key: string) => !presentKeys.has(key) && (await localforage.getItem(key)) !== null;
    let found = false;

    // Each is counted as checked only once its probe has succeeded, so one whose probe failed is
    // still unchecked when a failed pass marks what's left.
    if (!checked.has(folder)) {
      found = true;

      if (await isOccupied(newPath + delimiter)) {
        if (!isCommitted) {
          throw new Error(BrowserFolder.occupiedMessage);
        }

        BrowserFolder._markSubtreeUnowned(folder);
      }

      checked.add(folder);
    }

    for (const fileKey in folder.files) {
      const file = folder.files[fileKey];

      if (file && !checked.has(file)) {
        found = true;

        if (await isOccupied(newPath + delimiter + file.name)) {
          if (!isCommitted) {
            throw new Error(BrowserFolder.occupiedMessage);
          }

          file._isKeyUnowned = true;
        }

        checked.add(file);
      }
    }

    for (const folderKey in folder.folders) {
      const childFolder = folder.folders[folderKey];

      if (
        childFolder &&
        (await BrowserFolder._checkLateArrivals(
          childFolder,
          newPath + delimiter + folderKey,
          checked,
          presentKeys,
          isCommitted
        ))
      ) {
        found = true;
      }
    }

    return found;
  }

  /** Whether this folder or an ancestor doesn't own its listing key (see _isListingKeyUnowned). */
  _isUnderUnownedListing(): boolean {
    for (let folder: BrowserFolder | null = this; folder; folder = folder._parentFolder) {
      if (folder._isListingKeyUnowned) {
        return true;
      }
    }

    return false;
  }

  /**
   * Makes sure this folder and its ancestors own their listing keys before something writes into
   * them: a folder marked as not owning its key may write once the key is free, and not before.
   */
  async _claimListingKeys() {
    const marked: BrowserFolder[] = [];

    for (let folder: BrowserFolder | null = this; folder; folder = folder._parentFolder) {
      if (folder._isListingKeyUnowned) {
        marked.push(folder);
      }
    }

    // Every key is checked before any mark is cleared, so a claim that fails leaves them all.
    for (const folder of marked) {
      if ((await localforage.getItem(folder._listingKey)) !== null) {
        throw new Error("Could not save into '" + folder.storageRelativePath + "': " + BrowserFolder.occupiedMessage);
      }
    }

    for (const folder of marked) {
      folder._isListingKeyUnowned = false;
    }
  }

  /** Clears the ownership marks of files and folders whose new keys the move itself wrote or reused. */
  private static _clearOwnedMarks(folder: BrowserFolder, presentKeys: Set<string>) {
    if (folder._isListingKeyUnowned && presentKeys.has(folder._listingKey)) {
      folder._isListingKeyUnowned = false;
    }

    for (const fileKey in folder.files) {
      const file = folder.files[fileKey];

      if (file && file._isKeyUnowned && presentKeys.has(file.fullPath)) {
        file._isKeyUnowned = false;
      }
    }

    for (const folderKey in folder.folders) {
      const childFolder = folder.folders[folderKey];

      if (childFolder) {
        BrowserFolder._clearOwnedMarks(childFolder, presentKeys);
      }
    }
  }

  /** Marks a folder and everything in it as not owning their keys (see "OWNERSHIP" above). */
  private static _markSubtreeUnowned(folder: BrowserFolder) {
    folder._isListingKeyUnowned = true;

    for (const fileKey in folder.files) {
      const file = folder.files[fileKey];

      if (file) {
        file._isKeyUnowned = true;
        file._isStored = false;
      }
    }

    for (const folderKey in folder.folders) {
      const childFolder = folder.folders[folderKey];

      if (childFolder) {
        BrowserFolder._markSubtreeUnowned(childFolder);
      }
    }
  }

  private static _markUncheckedUnowned(folder: BrowserFolder, checked: Set<BrowserFile | BrowserFolder>) {
    if (!checked.has(folder)) {
      BrowserFolder._markSubtreeUnowned(folder);
      return;
    }

    for (const fileKey in folder.files) {
      const file = folder.files[fileKey];

      if (file && !checked.has(file)) {
        file._isKeyUnowned = true;
        file._isStored = false;
      }
    }

    for (const folderKey in folder.folders) {
      const childFolder = folder.folders[folderKey];

      if (childFolder) {
        BrowserFolder._markUncheckedUnowned(childFolder, checked);
      }
    }
  }

  static async _removeKeys(keys: string[]) {
    for (const key of keys) {
      try {
        await localforage.removeItem(key);
      } catch (e) {
        Log.debug("BrowserFolder: Could not remove '" + key + "': " + e);
      }
    }
  }

  /**
   * Moves this folder and everything in it. The move is persisted right away; see "MOVES" at the
   * top of this file. Throws a FolderMoveError, with the original left in place, if the move can't
   * be made, including when the destination already has a folder with that name.
   */
  async moveTo(newStorageRelativePath: string, ignoreParentSave?: boolean): Promise<boolean> {
    const storageRelativePath = this.storageRelativePath;
    let previousStoragePath: string | undefined;

    try {
      const newFolderPath = StorageUtilities.getFolderPath(newStorageRelativePath);
      const newFolderName = StorageUtilities.getLeafName(newStorageRelativePath);

      if (
        newFolderName.length < 2 ||
        !Utilities.isUsableAsObjectKey(StorageUtilities.canonicalizeName(newFolderName))
      ) {
        throw new Error("New path is not correct.");
      }

      if (this._parentFolder === null) {
        return false;
      }

      // Already there. Not false, which callers such as renameDefaultFolders take as a failed move.
      if (this.isSameFolder(newStorageRelativePath)) {
        return true;
      }

      if (this.storage.readOnly) {
        throw new Error("The storage is read-only.");
      }

      const newParentFolder = await this._ensureMoveDestination(newFolderPath);

      previousStoragePath = await this.storage.keyLock.runExclusive(() =>
        this._moveCore(newParentFolder, newFolderPath, newFolderName, ignoreParentSave !== true)
      );

      if (previousStoragePath === undefined) {
        return true;
      }
    } catch (e) {
      // Storage that copies to move a folder throws FolderMoveError, so callers don't copy it again.
      throw e instanceof FolderMoveError ? e : new FolderMoveError(storageRelativePath, e);
    }

    return true;
  }

  /** Returns the old listing key, or undefined if the folder is already at the destination. */
  private async _moveCore(
    newParentFolder: BrowserFolder,
    newFolderPath: string,
    newFolderName: string,
    notify: boolean
  ): Promise<string | undefined> {
    const oldParentFolder = this._parentFolder;

    // These may have changed while this move waited for the lock.
    if (this.storage.readOnly) {
      throw new Error("The storage is read-only.");
    }

    if (oldParentFolder === null || !this._isAttached()) {
      throw new Error("The folder no longer exists.");
    }

    this._checkMoveDestination(newParentFolder, newFolderPath);

    for (let folder: BrowserFolder | null = newParentFolder; folder; folder = folder._parentFolder) {
      if (folder === this) {
        throw new Error("Can't move a folder into itself.");
      }
    }

    // Load the folders before changing them, so the name check sees every stored entry and a later
    // load can't bring back the old name.
    await oldParentFolder._loadCore(false);
    await newParentFolder._loadCore(false);
    await this._loadCore(false);

    if (newParentFolder.loadFailed) {
      throw new Error("The destination folder's listing can't be read.");
    }

    // The destination folders must own their listing keys before anything is written into them.
    await newParentFolder._claimListingKeys();

    const newNameCanon = StorageUtilities.canonicalizeName(newFolderName);
    const existingFolder = newParentFolder.folders[newNameCanon];

    // Already there.
    if (existingFolder === this) {
      return undefined;
    }

    // The stored listing can name a folder memory doesn't have, such as an original a move
    // couldn't unlink.
    if (
      existingFolder !== undefined ||
      BrowserFolder.findStoredEntry((await newParentFolder._readStoredListing())?.folders ?? [], newFolderName) >= 0
    ) {
      throw new Error("Folder exists at specified path.");
    }

    const sameParent = oldParentFolder === newParentFolder;
    const oldName = this._name;
    const oldFullPath = this.fullPath;
    const previousStoragePath = this._listingKey;
    const newFullPath = newParentFolder.fullPath + BrowserStorage.slashFolderDelimiter + newNameCanon;
    const newKeys: string[] = [];
    const oldKeys: string[] = [];
    let oldParentListing: IFolderState | undefined;
    let isStored = false;
    const checked = new Set<BrowserFile | BrowserFolder>();
    const presentKeys: string[] = [];

    try {
      // A listing the old folder doesn't own doesn't name this folder's stored keys.
      oldParentListing = oldParentFolder._isUnderUnownedListing()
        ? undefined
        : await oldParentFolder._readStoredListing();

      await BrowserFolder._copyStoredTree(this, oldFullPath, newFullPath, newKeys, oldKeys, presentKeys, checked);

      while (await BrowserFolder._checkLateArrivals(this, newFullPath, checked, new Set(presentKeys), false)) {
        // Looked again, until a pass finds nothing new.
      }

      isStored = presentKeys.length > 0 || BrowserFolder.findStoredEntry(oldParentListing?.folders ?? [], oldName) >= 0;

      if (isStored) {
        await newParentFolder._linkIntoStoredAncestors();
      }
    } catch (e) {
      await BrowserFolder._removeKeys(newKeys);
      throw e;
    }

    // Something may have created a folder with the new name while the copy ran. From this check
    // on, the folder answers to both names in memory until the commit is decided, so nothing can
    // create another folder under either one.
    if (newParentFolder.folders[newNameCanon] !== undefined) {
      await BrowserFolder._removeKeys(newKeys);
      throw new Error("Folder exists at specified path.");
    }

    // A merging folder (mergesListingOnSave) reads a name that's present with no value as one this
    // copy removed, so a rollback puts back exactly what was there.
    const hadNewEntry = Object.prototype.hasOwnProperty.call(newParentFolder.folders, newNameCanon);
    newParentFolder.folders[newNameCanon] = this;

    if (isStored) {
      const newEntry: IFolderSummaryState = { ...this._summaryState(), name: newFolderName };

      try {
        await newParentFolder._editStoredListing((state) => {
          if (sameParent) {
            BrowserFolder.removeStoredEntry(state.folders, oldName);
          }

          BrowserFolder.removeStoredEntry(state.folders, newFolderName);
          state.folders.push(newEntry);
          return true;
        });
      } catch (e) {
        BrowserFolder._restoreEntry(newParentFolder.folders, newNameCanon, hadNewEntry);

        await BrowserFolder._removeKeys(newKeys);
        throw e;
      }
    }

    // Files and folders created in the folder while the commit was written came along without the
    // copy's checks. The lock is still held, so nothing can save them before they're checked.
    try {
      while (await BrowserFolder._checkLateArrivals(this, newFullPath, checked, new Set(presentKeys), true)) {
        // Looked again, until a pass finds nothing new.
      }
    } catch (e) {
      // The move has committed, so it finishes.
      Log.debug("BrowserFolder: Could not check files created during the move of '" + oldFullPath + "': " + e);
    }

    // Anything still unchecked (because a check failed, or it was created in a folder the last pass
    // had already looked at) is treated as not owning its key. Nothing is awaited from here until
    // the paths switch, so nothing can be created in between.
    BrowserFolder._markUncheckedUnowned(this, checked);
    oldParentFolder.folders[StorageUtilities.canonicalizeName(oldName)] = undefined;
    this._parentFolder = newParentFolder;
    this._name = newFolderName;
    this._setParentPath(newParentFolder.fullPath);
    BrowserFolder._clearOwnedMarks(this, new Set(presentKeys));

    // Listeners hear of the move as the tree switches, with nothing awaited in between, so nothing
    // finds the folder at its new path while project items still have the old one. What they read
    // from storage waits for the lock, so they see the move finished. The move has happened, so a
    // failing listener mustn't make it look failed: callers such as renameDefaultFolders would then
    // copy the folder onto itself and delete it.
    if (notify) {
      try {
        this.notifyFolderMoved({ previousStoragePath, newStoragePath: this.fullPath, folder: this });
      } catch (e) {
        // Handlers after the failing one didn't run, so items may still have the old paths.
        Log.error("A handler failed after the folder '" + this.fullPath + "' moved: " + e);
      }
    }

    let oldKeysAreUnlisted = true;

    if (!sameParent && BrowserFolder.findStoredEntry(oldParentListing?.folders ?? [], oldName) >= 0) {
      try {
        await oldParentFolder._editStoredListing((state) => BrowserFolder.removeStoredEntry(state.folders, oldName));
      } catch (e) {
        // Both copies stay until the next save of that folder, which this marks as needed.
        Log.debug("BrowserFolder: Could not remove '" + oldFullPath + "' from its folder's listing: " + e);
        oldKeysAreUnlisted = false;
        oldParentFolder._listingNeedsSave = true;
      }
    }

    if (oldKeysAreUnlisted) {
      oldParentFolder._forgetPublishedRemoval(oldParentFolder.folders, StorageUtilities.canonicalizeName(oldName));
      await BrowserFolder._removeKeys(oldKeys);
    }

    return previousStoragePath;
  }

  async createFile(name: string): Promise<IFile> {
    const file = this.ensureFile(name);

    this.storage.notifyFileAdded(file);

    return file;
  }

  async load(force?: boolean): Promise<Date> {
    if (this.lastLoadedOrSaved != null && !force) {
      return this.lastLoadedOrSaved;
    }

    return this.storage.keyLock.runShared(() => this._loadCore(force));
  }

  /** load() for code that already holds storage.keyLock. */
  async _loadCore(force?: boolean): Promise<Date> {
    if (this.lastLoadedOrSaved != null && !force) {
      return this.lastLoadedOrSaved;
    }

    // A listing this folder doesn't own isn't its to read.
    const listingContent = this._isUnderUnownedListing() ? null : await localforage.getItem<string>(this._listingKey);
    // A stored listing that doesn't parse may be missing content (IFolder.loadFailed).
    let listingFailed = false;

    if (listingContent != null) {
      this._lastSavedContent = listingContent;

      let folderState: IFolderState | undefined;

      try {
        folderState = JSON.parse(listingContent);
      } catch (e: any) {
        listingFailed = true;
        Log.debugAlert("Failure to parse browser folder content JSON:" + e.toString());
      }

      if (folderState) {
        for (var i = 0; i < folderState.files.length; i++) {
          const fileMeta = folderState.files[i];

          // JSON.parse doesn't fix up dates produced by JSON.stringify, so do that here.
          if (fileMeta.modified != null && !(fileMeta.modified instanceof Date)) {
            fileMeta.modified = new Date(fileMeta.modified);
          }

          const newFile = this.ensureFile(fileMeta.name);

          if (newFile.name !== fileMeta.name) {
            newFile._adoptStoredName(fileMeta.name);
          }

          newFile.modifiedAtLoad = fileMeta.modified == null ? null : fileMeta.modified;
          newFile._isStored = true;

          if (newFile.sizeAtLoad === undefined) {
            newFile.sizeAtLoad = fileMeta.size;
          }
        }

        for (var j = 0; j < folderState.folders.length; j++) {
          const folderMeta = folderState.folders[j];

          // JSON.parse doesn't fix up dates produced by JSON.stringify, so do that here.
          if (folderMeta.modified != null && !(folderMeta.modified instanceof Date)) {
            folderMeta.modified = new Date(folderMeta.modified);
          }

          const newFolder = this.ensureFolder(folderMeta.name);

          newFolder.modifiedAtLoad = folderMeta.modified;
          newFolder.lastSavedFileCount = folderMeta.fileCount;
        }
      }
    }

    this.loadFailed = listingFailed;
    this.updateLastLoadedOrSaved();

    return this.lastLoadedOrSaved as Date;
  }

  async save(force?: boolean): Promise<Date> {
    return this.storage.keyLock.runShared(() => this._saveCore(force));
  }

  /** save() for code that already holds storage.keyLock. */
  async _saveCore(force?: boolean): Promise<Date> {
    // A deleted folder, or one another object has replaced, must not write its listing again.
    if (!this._isAttached()) {
      return this.lastLoadedOrSaved ?? new Date();
    }

    await this._claimListingKeys();

    // we need to load before we save if the only thing this folder has seen is a bunch of
    // /ensures/
    if (!this.isLoaded) {
      await this._loadCore(false);
    }

    // A file whose last content write failed, or that isn't known to be stored (one with a write
    // still to land, or a placeholder nothing wrote), is listed only if its key holds content, with
    // that content's size; otherwise the listing would name a file that reopens empty. Another save
    // can write or fail a file while the probes await, so they repeat until each such file has been
    // probed since its last write, and the listing is built right after, from the flags as they
    // are then.
    const probedFiles = new Map<BrowserFile, { writeCount: number; storedState: IFileState | undefined }>();
    const isProbed = (file: BrowserFile) => probedFiles.get(file)?.writeCount === file._writeCount;

    try {
      for (;;) {
        const unprobed: BrowserFile[] = [];

        for (const fileName in this.files) {
          const file = this.files[fileName];

          if (file && (file._lastWriteFailed || !file._isStored) && !file._isKeyUnowned && !isProbed(file)) {
            unprobed.push(file);
          }
        }

        if (unprobed.length === 0) {
          break;
        }

        for (const file of unprobed) {
          const writeCount = file._writeCount;
          const storedContent = await localforage.getItem(file.fullPath);

          probedFiles.set(file, {
            writeCount,
            storedState:
              storedContent === null
                ? undefined
                : { name: file.name, size: BrowserFolder.storedSize(storedContent), modified: new Date() },
          });
        }
      }
    } catch (e) {
      this._listingNeedsSave = true;
      throw e;
    }

    this.updateLastLoadedOrSaved();

    const folderState: IFolderState = {
      updated: this.lastLoadedOrSaved as Date,
      files: [],
      folders: [],
    };

    for (const fileName in this.files) {
      const file = this.files[fileName];

      // A file that doesn't own its key yet isn't listed: the listing would publish what's there.
      if (file === undefined || file._isKeyUnowned) {
        continue;
      }

      if (file._lastWriteFailed || !file._isStored) {
        const storedState = probedFiles.get(file)?.storedState;

        if (storedState) {
          folderState.files.push(storedState);
        }
      } else {
        const fileState: IFileState = {
          name: file.name,
          size: file.size,
          modified: file.latestModified == null ? new Date() : file.latestModified,
        };

        folderState.files.push(fileState);
      }
    }

    for (const folderName in this.folders) {
      const childFolder = this.folders[folderName];

      if (childFolder !== undefined && !childFolder.errorStatus && !childFolder._isListingKeyUnowned) {
        folderState.folders.push(childFolder._summaryState());
      }
    }

    if (this.mergesListingOnSave) {
      // Read, merge and write while no other tab does, so neither drops the other's additions.
      await BrowserFolder.withListingLock(this._listingKey, async () => {
        BrowserFolder.addEntriesSavedElsewhere(
          folderState,
          await localforage.getItem<string>(this._listingKey),
          this.files,
          this.folders
        );

        await this._saveListing(JSON.stringify(folderState), force);
      });

      // The stored listing now leaves out what this copy removed, so later merges can take back a
      // name another tab reuses.
      for (const map of [this.files, this.folders] as { [name: string]: unknown }[]) {
        for (const name of Object.keys(map)) {
          if (map[name] === undefined) {
            delete map[name];
          }
        }
      }
    } else {
      await this._saveListing(JSON.stringify(folderState), force);
    }

    return this.lastLoadedOrSaved as Date;
  }

  /** Writes the listing if it changed, a save is forced, or an earlier listing write failed. */
  private async _saveListing(saveContent: string, force?: boolean) {
    if (this._lastSavedContent !== saveContent || force || this._listingNeedsSave) {
      try {
        await localforage.setItem<string>(this._listingKey, saveContent);
      } catch (e) {
        this._listingNeedsSave = true;
        throw e;
      }

      this._lastSavedContent = saveContent;
      this._listingNeedsSave = false;
    }
  }

  private static withListingLock(listingKey: string, work: () => Promise<void>): Promise<void> {
    const locks = typeof navigator !== "undefined" ? (navigator as any).locks : undefined;

    return locks?.request ? locks.request("mctools-listing:" + listingKey, work) : work();
  }

  /**
   * Adds to folderState the entries of the stored listing that this copy of the folder has never
   * had, such as a project another tab created. An entry this copy removed (its name is still a
   * key, with no value) stays out.
   */
  static addEntriesSavedElsewhere(
    folderState: IFolderState,
    storedListing: string | null,
    files: { [name: string]: unknown },
    folders: { [name: string]: unknown }
  ) {
    if (!storedListing) {
      return;
    }

    let storedState: IFolderState;

    try {
      storedState = JSON.parse(storedListing);
    } catch {
      return;
    }

    for (const fileState of storedState.files ?? []) {
      if (!Object.prototype.hasOwnProperty.call(files, StorageUtilities.canonicalizeName(fileState.name))) {
        folderState.files.push(fileState);
      }
    }

    for (const storedFolderState of storedState.folders ?? []) {
      if (!Object.prototype.hasOwnProperty.call(folders, StorageUtilities.canonicalizeName(storedFolderState.name))) {
        folderState.folders.push(storedFolderState);
      }
    }
  }

  override async saveAll(force?: boolean): Promise<boolean> {
    // Log.verbose("Saving all at " + this.storageRelativePath);
    if (this.isDisposed) {
      Log.throwIsDisposed();
    }

    if (this.storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    // One hold for the whole tree, so a move can't take a folder out of it part-way through. A
    // file that can't be saved doesn't stop the rest; the first failure is thrown at the end.
    const errors: unknown[] = [];

    await this.storage.keyLock.runShared(() => this._saveAllCore(force, errors));

    if (errors.length > 0) {
      throw errors[0];
    }

    return true;
  }

  /** saveAll() for code that already holds storage.keyLock; collects failures in `errors`. */
  private async _saveAllCore(force: boolean | undefined, errors: unknown[]) {
    let needsContentSave = false;

    for (const fileName in this.files) {
      const file = this.files[fileName];

      if (file !== undefined && (file.needsSave || force)) {
        try {
          await file._saveContentCore(force);
        } catch (e) {
          errors.push(e);
        }

        // The file was saved without its folder's listing, which may not name it yet. (Comparing
        // save times missed a save that finished within the same millisecond.)
        needsContentSave = true;
      }
    }

    for (const folderName in this.folders) {
      const folder = this.folders[folderName];

      if (folder !== undefined && !folder.errorStatus) {
        needsContentSave = true;
        await folder._saveAllCore(force, errors);
      }
    }

    if (needsContentSave || this._listingNeedsSave || force === true) {
      try {
        await this._saveCore(force);
      } catch (e) {
        errors.push(e);
      }
    }
  }
}
