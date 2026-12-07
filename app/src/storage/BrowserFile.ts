// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import FileBase from "./FileBase";
import BrowserFolder from "./BrowserFolder";
import IFile, { FileUpdateType } from "./IFile";
import BrowserStorage from "./BrowserStorage";
import StorageUtilities from "./StorageUtilities";
import localforage from "localforage";
import Log from "../core/Log";
import Utilities from "../core/Utilities";

export default class BrowserFile extends FileBase implements IFile {
  private _name: string;
  private _parentFolder: BrowserFolder;
  sizeAtLoad?: number;

  /**
   * Set when a folder move brought this file, created while the move committed, to a key that
   * already held something. Until a save finds the key free, this file doesn't write, read, move or
   * delete what's stored there.
   */
  _isKeyUnowned = false;

  /** Whether the last write of this file's content failed, so its key may hold older content or none. */
  _lastWriteFailed = false;

  /** How many times this file's content has been written, or tried to be. */
  _writeCount = 0;

  /**
   * Whether this file's key is known to hold its content: a stored listing named it, a load read
   * content from it, or a write to it succeeded. A folder lists a file that isn't known to be
   * stored only if its key turns out to hold content, so it can't publish a file that would reopen
   * empty.
   */
  _isStored = false;

  /** The write of this file's content in progress, if any. Writes of one file go one at a time. */
  private _writeInProgress: Promise<void> | undefined;

  get name(): string {
    return this._name;
  }

  get parentFolder(): BrowserFolder {
    return this._parentFolder;
  }

  get fullPath(): string {
    return this._parentFolder.fullPath + BrowserStorage.slashFolderDelimiter + this.name;
  }

  get size(): number {
    if (this.content == null) {
      return -1;
    }

    return this.content.length;
  }

  constructor(parentFolder: BrowserFolder, fileName: string) {
    super();

    this.sizeAtLoad = undefined;

    this._parentFolder = parentFolder;
    this._name = fileName;
  }

  get isContentLoaded(): boolean {
    return this.lastLoadedOrSaved != null || this.modified != null;
  }

  /** Whether this file is still in its folder, and that folder still in the storage tree, in memory. */
  _isAttached(): boolean {
    return (
      this._parentFolder.files[StorageUtilities.canonicalizeName(this._name)] === this &&
      this._parentFolder._isAttached()
    );
  }

  async deleteThisFile(skipRemoveFromParent?: boolean): Promise<boolean> {
    const storage = this._parentFolder.storage;

    if (storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    // Held exclusively, so a move can't change which key this deletes part-way through.
    return storage.keyLock.runExclusive(() => this._deleteCore(skipRemoveFromParent));
  }

  /** deleteThisFile() for code that already holds storage.keyLock exclusively. */
  async _deleteCore(skipRemoveFromParent?: boolean): Promise<boolean> {
    if (this._parentFolder.storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    // A file object that's already been deleted or replaced must not delete its replacement's key.
    if (!this._isAttached()) {
      return false;
    }

    const parentFolder = this._parentFolder;
    let storedName = this._name;

    // What's stored under a key this file doesn't own isn't its to delete.
    if (!this._ownsKey()) {
      if (skipRemoveFromParent !== true) {
        parentFolder._removeFile(this);
        parentFolder._forgetPublishedRemoval(parentFolder.files, StorageUtilities.canonicalizeName(this._name));
      }

      return true;
    }

    if (skipRemoveFromParent !== true) {
      // Unlink before deleting the key, so no listing names a missing key. Only this entry
      // changes, so the listing can't pick the name back up from an unloaded folder.
      await parentFolder._editStoredListing((state) => {
        const index = BrowserFolder.findStoredEntry(state.files, this._name);

        if (index < 0) {
          return false;
        }

        storedName = state.files[index].name;
        state.files.splice(index, 1);
        return true;
      });

      parentFolder._removeFile(this);
      parentFolder._forgetPublishedRemoval(parentFolder.files, StorageUtilities.canonicalizeName(this._name));
    }

    // The delete is done once nothing lists the file; a key left behind can't be reached.
    try {
      await localforage.removeItem(parentFolder.fullPath + BrowserStorage.slashFolderDelimiter + storedName);
    } catch (e) {
      Log.debug("BrowserFile: Could not remove the content of deleted '" + this.storageRelativePath + "': " + e);
    }

    return true;
  }

  /** Whether this file may read, move or delete what's stored under its key. */
  _ownsKey() {
    return !this._isKeyUnowned && !this._parentFolder._isUnderUnownedListing();
  }

  /**
   * Takes the name a stored listing spells this file's name with, which is the one its content is
   * under. Only a listing its folder owns is read, so that key is this file's.
   */
  _adoptStoredName(storedName: string) {
    this._name = storedName;
    this._isKeyUnowned = false;
    this._isStored = true;

    if (this.modified === null || this._content === null) {
      // No edit to keep: content read under the other spelling found nothing, so read it again.
      this._content = null;
      this.lastLoadedOrSaved = null;
      this.modified = null;
    } else {
      // Edited: keep the edit, and mark it unsaved, so the next save writes it under this spelling.
      this.lastLoadedOrSaved = new Date(this.modified.getTime() - 1);
    }
  }

  /**
   * Moves this file. The move is persisted right away (see "MOVES" at the top of BrowserFolder.ts):
   * the stored content is copied to the new key and the listings are updated before the old key
   * is deleted. Unsaved edits stay unsaved, and a later save writes them to the new key. Throws,
   * with the original left in place, if the destination already has a file with that name or the
   * move can't be completed.
   */
  async moveTo(newStorageRelativePath: string): Promise<boolean> {
    const storage = this._parentFolder.storage;
    const newFolderPath = StorageUtilities.getFolderPath(newStorageRelativePath);
    const newFileName = StorageUtilities.getLeafName(newStorageRelativePath);

    if (newFileName.length < 2 || !Utilities.isUsableAsObjectKey(StorageUtilities.canonicalizeName(newFileName))) {
      throw new Error("New path is not correct.");
    }

    if (storage.readOnly) {
      throw new Error("Can't move a file in read-only storage.");
    }

    const newParentFolder = await this._parentFolder._ensureMoveDestination(newFolderPath);

    return storage.keyLock.runExclusive(() => this._moveCore(newParentFolder, newFolderPath, newFileName));
  }

  private async _moveCore(newParentFolder: BrowserFolder, newFolderPath: string, newFileName: string) {
    const oldParentFolder = this._parentFolder;
    const oldName = this._name;

    // These may have changed while this move waited for the lock.
    if (oldParentFolder.storage.readOnly) {
      throw new Error("Can't move a file in read-only storage.");
    }

    if (!this._isAttached()) {
      throw new Error("Can't move '" + this.fullPath + "'; it no longer exists.");
    }

    oldParentFolder._checkMoveDestination(newParentFolder, newFolderPath);

    // Load both folders before changing them, so the name check sees every stored entry and a
    // later load can't bring back the old name.
    await oldParentFolder._loadCore(false);
    await newParentFolder._loadCore(false);

    if (newParentFolder.loadFailed) {
      throw new Error("The destination folder's listing can't be read.");
    }

    // The destination folders must own their listing keys before anything is written into them.
    await newParentFolder._claimListingKeys();

    const newNameCanon = StorageUtilities.canonicalizeName(newFileName);
    const existingFile = newParentFolder.files[newNameCanon];

    if (existingFile !== undefined && existingFile !== this) {
      throw new Error("File exists at specified path.");
    }

    const sameFolder = oldParentFolder === newParentFolder;
    const isKeyOwned = this._ownsKey();

    // A listing the source folder doesn't own isn't read: it would name someone else's content.
    const oldListing = oldParentFolder._isUnderUnownedListing()
      ? undefined
      : await oldParentFolder._readStoredListing();
    const newListing = sameFolder ? oldListing : await newParentFolder._readStoredListing();
    const listedNewEntry = BrowserFolder.findStoredEntry(newListing?.files ?? [], newFileName);

    // The stored listing can name a file memory doesn't have, such as an original a move couldn't
    // unlink.
    if (
      listedNewEntry >= 0 &&
      !(sameFolder && listedNewEntry === BrowserFolder.findStoredEntry(oldListing?.files ?? [], oldName))
    ) {
      throw new Error("File exists at specified path.");
    }

    const oldEntryIndex = BrowserFolder.findStoredEntry(oldListing?.files ?? [], oldName);
    const oldEntry = oldEntryIndex >= 0 ? oldListing!.files[oldEntryIndex] : undefined;
    const oldStoredName = oldEntry?.name ?? oldName;

    // The content is stored under the listed name, which can differ from the in-memory name in
    // surrounding spaces.
    const oldKey = oldParentFolder.fullPath + BrowserStorage.slashFolderDelimiter + oldStoredName;
    const newKey = newParentFolder.fullPath + BrowserStorage.slashFolderDelimiter + newFileName;

    if (newKey === oldKey) {
      return false;
    }

    // What's stored under a key this file doesn't own isn't its to move.
    const storedContent = isKeyOwned ? await localforage.getItem(oldKey) : null;
    const isStored = isKeyOwned && (storedContent !== null || oldEntry !== undefined);
    const newKeys: string[] = [];
    const describeFailure = (e: unknown) =>
      new Error(
        "Could not move '" +
          oldParentFolder.storageRelativePath +
          oldStoredName +
          "' to '" +
          newParentFolder.storageRelativePath +
          newFileName +
          "': " +
          (e instanceof Error ? e.message : String(e))
      );

    try {
      if (storedContent !== null) {
        await BrowserFolder._writeMovedKey(newKey, storedContent, newKeys);
      } else if ((await localforage.getItem(newKey)) !== null) {
        // A file that was never saved has nothing to copy, but a later save would write here.
        throw new Error(BrowserFolder.occupiedMessage);
      }

      if (isStored) {
        await newParentFolder._linkIntoStoredAncestors();
      }
    } catch (e) {
      await BrowserFolder._removeKeys(newKeys);
      throw describeFailure(e);
    }

    // Something may have created a file with the new name while the copy ran. From this check on,
    // the file answers to both names in memory until the commit is decided, so nothing can create
    // another file under either one.
    const lateFile = newParentFolder.files[newNameCanon];

    if (lateFile !== undefined && lateFile !== this) {
      await BrowserFolder._removeKeys(newKeys);
      throw new Error("File exists at specified path.");
    }

    const oldNameCanon = StorageUtilities.canonicalizeName(oldName);
    const isSameMapEntry = sameFolder && oldNameCanon === newNameCanon;

    // A merging folder (mergesListingOnSave) reads a name that's present with no value as one this
    // copy removed, so a rollback puts back exactly what was there.
    const hadNewEntry = Object.prototype.hasOwnProperty.call(newParentFolder.files, newNameCanon);
    newParentFolder.files[newNameCanon] = this;

    if (isStored) {
      const newEntry = {
        name: newFileName,
        size: oldEntry?.size ?? BrowserFolder.storedSize(storedContent),
        modified: oldEntry?.modified ?? this.latestModified ?? new Date(),
      };

      try {
        // The commit: one write adds the new entry or, within a folder, swaps the old one for it.
        await newParentFolder._editStoredListing((state) => {
          if (sameFolder) {
            BrowserFolder.removeStoredEntry(state.files, oldStoredName);
          }

          BrowserFolder.removeStoredEntry(state.files, newFileName);
          state.files.push(newEntry);
          return true;
        });
      } catch (e) {
        if (!isSameMapEntry) {
          BrowserFolder._restoreEntry(newParentFolder.files, newNameCanon, hadNewEntry);
        }

        await BrowserFolder._removeKeys(newKeys);
        throw describeFailure(e);
      }
    }

    if (!isSameMapEntry) {
      oldParentFolder.files[oldNameCanon] = undefined;
    }

    this._name = newFileName;
    this._parentFolder = newParentFolder;

    if (!isKeyOwned) {
      // Its new key was checked free above; the old one was never its own.
      this._isKeyUnowned = newParentFolder._isUnderUnownedListing();
      this._isStored = false;
      oldParentFolder._forgetPublishedRemoval(oldParentFolder.files, oldNameCanon);
      return true;
    }

    if (storedContent !== null) {
      this._isStored = true;
    }

    if (!sameFolder && oldEntry !== undefined) {
      try {
        await oldParentFolder._editStoredListing((state) =>
          BrowserFolder.removeStoredEntry(state.files, oldStoredName)
        );
      } catch (e) {
        // The old listing still names the original, so its key stays. The next save of that
        // folder, which this marks as needed, writes a listing without it.
        Log.debug("BrowserFile: Could not remove '" + oldKey + "' from its folder's listing: " + e);
        oldParentFolder._listingNeedsSave = true;
        return true;
      }
    }

    oldParentFolder._forgetPublishedRemoval(oldParentFolder.files, oldNameCanon);

    try {
      await localforage.removeItem(oldKey);
    } catch (e) {
      Log.debug("BrowserFile: Could not remove '" + oldKey + "': " + e);
    }

    return true;
  }

  async loadContent(force?: boolean): Promise<Date> {
    if (force || !this.lastLoadedOrSaved) {
      // Read the key only once any move has finished, so it's the file's current key. A folder
      // load can still change the file's spelling while the read runs; then read again.
      let content: unknown;
      let key: string;

      // Checked under the lock on each attempt: a move can mark the key as not this file's while
      // the read waits.
      let isOwned = true;

      do {
        key = this.fullPath;
        content = await this._parentFolder.storage.keyLock.runShared(async () => {
          isOwned = this._ownsKey();

          return isOwned ? localforage.getItem(key) : null;
        });
      } while (isOwned && key !== this.fullPath);

      // Content under a key this file doesn't own isn't its to read, so whatever it has stays.
      if (!isOwned) {
        if (!this.lastLoadedOrSaved) {
          this.lastLoadedOrSaved = new Date();
        }

        return this.lastLoadedOrSaved;
      }

      // An edit or another load may have set the content while this load waited. Keep it.
      if (!force && this.lastLoadedOrSaved) {
        return this.lastLoadedOrSaved;
      }

      // LocalForage may return ArrayBuffer for binary content instead of Uint8Array
      // Convert ArrayBuffer to Uint8Array for consistent handling
      if (content instanceof ArrayBuffer) {
        content = new Uint8Array(content);
      } else if (content !== null && typeof content !== "string" && !(content instanceof Uint8Array)) {
        Log.debug("BrowserFile: Unexpected content type for " + this.fullPath);
        content = null;
      }

      this._content = content as string | Uint8Array | null;

      if (content !== null) {
        this._isStored = true;
      }

      this.lastLoadedOrSaved = new Date();
    }

    return this.lastLoadedOrSaved;
  }

  async scanForChanges(): Promise<void> {
    // No-op for browser storage
  }

  setContent(newContent: string | Uint8Array | null, updateType?: FileUpdateType, sourceId?: string) {
    const areEqual = StorageUtilities.contentsAreEqual(this._content, newContent);

    if (areEqual) {
      return false;
    }

    if (!this.lastLoadedOrSaved) {
      this.lastLoadedOrSaved = new Date();
      this.lastLoadedOrSaved = new Date(this.lastLoadedOrSaved.getTime() - 1);
      // Log.debugAlert("Setting a file without loading it first.");
    }

    let oldContent = this._content;
    this._content = newContent;

    if (
      this.isInErrorState &&
      typeof newContent === "string" &&
      StorageUtilities.getMimeType(this) === "application/json"
    ) {
      StorageUtilities.getJsonObject(this);
    }

    this.contentWasModified(oldContent, updateType, sourceId);

    return true;
  }

  async saveContent(force?: boolean, skipParentFolderSave?: boolean): Promise<Date> {
    if (this.parentFolder.storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    if (this.needsSave || force) {
      // Write only once any move has finished, so the content goes to the file's current key.
      const isWritten = await this._parentFolder.storage.keyLock.runShared(() => this._saveContentCore(force));

      if (isWritten && skipParentFolderSave !== true) {
        await this._parentFolder.save(false);
      }
    }

    // An earlier save may have written the content but failed to save the listing that names it.
    if (this._parentFolder._listingNeedsSave && skipParentFolderSave !== true && this._isAttached()) {
      await this._parentFolder.save(false);
    }

    if (this.lastLoadedOrSaved === null) {
      this.lastLoadedOrSaved = new Date();
    }

    return this.lastLoadedOrSaved;
  }

  /**
   * Writes the content to this file's key, without saving its folder's listing, and returns
   * whether it wrote. If the write fails, the file stays unsaved and this throws. The caller must
   * hold storage.keyLock.
   */
  async _saveContentCore(force?: boolean): Promise<boolean> {
    // One write at a time, so an earlier write can't mark the file saved when its content matches
    // again while a later write of other content is still to land.
    while (this._writeInProgress) {
      await this._writeInProgress;
    }

    let finish!: () => void;
    this._writeInProgress = new Promise<void>((resolve) => (finish = resolve));

    try {
      return await this._writeContentCore(force);
    } finally {
      this._writeInProgress = undefined;
      finish();
    }
  }

  private async _writeContentCore(force?: boolean): Promise<boolean> {
    if (this._parentFolder.storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    if (!force && !this.needsSave) {
      return false;
    }

    // Loaded first, so the file has its listed spelling before its key is worked out.
    if (!this._parentFolder.isLoaded) {
      await this._parentFolder._loadCore(false);
    }

    // A deleted file, or one another object has replaced, must not write its key again.
    if (!this._isAttached()) {
      Log.debug("BrowserFile: Not saving '" + this.fullPath + "', which is no longer in its folder.");
      return false;
    }

    // Nothing to write: null would read back as a missing file.
    if (this._content === null) {
      Log.debug("BrowserFile: Not saving '" + this.storageRelativePath + "', which has no content.");
      return false;
    }

    // The folders this writes into must own their listing keys, and the file its own key.
    await this._parentFolder._claimListingKeys();

    if (this._isKeyUnowned) {
      if ((await localforage.getItem(this.fullPath)) !== null) {
        throw new Error("Could not save '" + this.storageRelativePath + "': " + BrowserFolder.occupiedMessage);
      }

      this._isKeyUnowned = false;
    }

    const contentBeingSaved = this._content;

    this._writeCount++;

    try {
      await localforage.setItem(this.fullPath, contentBeingSaved);
      this._lastWriteFailed = false;
      this._isStored = true;
    } catch (err) {
      this._lastWriteFailed = true;
      throw new Error(
        "Could not save '" + this.storageRelativePath + "': " + (err instanceof Error ? err.message : String(err))
      );
    }

    // An edit made while the write ran replaced the content, and still needs saving.
    if (this._content === contentBeingSaved) {
      this.lastLoadedOrSaved = new Date();
    }

    // Until the folder's listing is saved, it may not name this file.
    this._parentFolder._listingNeedsSave = true;

    return true;
  }
}
