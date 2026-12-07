// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import NodeFolder from "./NodeFolder";
import NodeStorage from "./NodeStorage";
import IFile, { FileUpdateType } from "../storage/IFile";
import FileBase from "../storage/FileBase";
import StorageUtilities, { EncodingType } from "../storage/StorageUtilities";
import * as fs from "fs";

export default class NodeFile extends FileBase implements IFile {
  _name: string;
  _parentFolder: NodeFolder;

  get name() {
    return this._name;
  }

  get fullPath() {
    let path = this._parentFolder.fullPath;

    if (!path.endsWith(NodeStorage.platformFolderDelimiter)) {
      path += NodeStorage.platformFolderDelimiter;
    }

    return path + this.name;
  }

  get parentFolder(): NodeFolder {
    return this._parentFolder;
  }

  get isContentLoaded(): boolean {
    return this.lastLoadedOrSaved != null || this.modified != null;
  }

  constructor(parentFolder: NodeFolder, folderName: string) {
    super();

    this._parentFolder = parentFolder;
    this._name = folderName;
  }

  /** The error message for a blocked write, naming the storage's read-only reason when it has one. */
  private describeReadOnlyWrite(action: "save" | "delete"): string {
    const reason = this.parentFolder.storage.readOnlyReason;

    return reason ? `Can't ${action} '${this.fullPath}': ${reason}` : "Can't save read-only file.";
  }

  async scanForChanges(): Promise<void> {
    // No-op for node storage
  }

  async exists(): Promise<boolean> {
    const storage = this._parentFolder.storage;

    // Guarded storage doesn't follow a link to find out (see NodeStorage.statWithoutFollowingLinks).
    if (storage.skipSymbolicLinks) {
      return storage.statWithoutFollowingLinks(this.fullPath).state === "ok";
    }

    return fs.existsSync(this.fullPath);
  }

  loadContentSync(force: boolean): Date {
    if (force || this.lastLoadedOrSaved == null) {
      const encoding = StorageUtilities.getEncodingByFileName(this._name);

      const storage = this._parentFolder.storage;

      this.loadFailed = false;
      const guardedState = storage.skipSymbolicLinks
        ? storage.statWithoutFollowingLinks(this.fullPath).state
        : undefined;

      if (guardedState === "link") {
        this._content = null;
        this.loadFailed = true;
        storage.skipped.links++;
      } else if (guardedState === "missing" || !fs.existsSync(this.fullPath)) {
        this._content = null;
      } else if (!storage.canReadFile(this.fullPath)) {
        this._content = null;
        this.loadFailed = true;
      } else if (storage.skipSymbolicLinks || storage.maxFileBytes !== undefined) {
        // Guarded storage reads with a hard byte limit (see NodeStorage.readFileBounded).
        const bytes = storage.readFileBounded(this.fullPath);
        this._content =
          bytes === undefined ? null : encoding === EncodingType.ByteBuffer ? bytes : bytes.toString("utf8");
        this.loadFailed = bytes === undefined;
      } else if (encoding === EncodingType.ByteBuffer) {
        // Log.debug(`NodeFS loading '${this.fullPath}' as binary.`);
        const byteResult = fs.readFileSync(this.fullPath);

        if (byteResult instanceof ArrayBuffer) {
          this._content = new Uint8Array(byteResult as ArrayBuffer);
        } else {
          this._content = byteResult as any;
        }
      } else {
        // Log.debug(`NodeFS loading '${this.fullPath}' as text.`);

        this._content = fs.readFileSync(this.fullPath, { encoding: "utf8" });
      }

      //  this._content += "";
      this.lastLoadedOrSaved = new Date();
    }

    return this.lastLoadedOrSaved;
  }

  async loadContent(force: boolean): Promise<Date> {
    return this.loadContentSync(force);
  }

  setContent(newContent: string | Uint8Array | null, updateType?: FileUpdateType) {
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

    this.contentWasModified(oldContent, updateType);

    return true;
  }

  /*  update: rely consistenly on getHash() implementation in FileBase which uses the js-md5 library

    async getHash(): Promise<string | undefined> {
    await this.loadContent(false);

    if (this._content === undefined || this._content === null) {
      return undefined;
    }

    const hash = crypto.createHash("MD5");

    hash.update(this._content);

    return hash.digest("base64");
  }
    */

  async saveContent(force?: boolean): Promise<Date> {
    if (this.parentFolder.storage.readOnly) {
      throw new Error(this.describeReadOnlyWrite("save"));
    }

    if (this.needsSave || force) {
      // marked saved only once the write succeeds, so a file whose write failed still needs saving
      const saved = new Date();

      if (this.content != null) {
        const storage = this.parentFolder.storage;

        if (storage.confineWrites) {
          this._checkNotUnread();
          storage.writeFileInsideRoot(this.fullPath, this.content);
        } else {
          this.parentFolder.ensureExists();

          const encoding = StorageUtilities.getEncodingByFileName(this._name);

          if (encoding === EncodingType.ByteBuffer) {
            // Log.verbose("Saving '" + this.fullPath + "' as binary. size: " + this.content.length);

            fs.writeFileSync(this.fullPath, this.content);
          } else {
            // Log.verbose("Saving '" + this.fullPath + "' as text. size: " + this.content.length);

            fs.writeFileSync(this.fullPath, this.content, { encoding: "utf8" });
          }

          this.loadFailed = false;
        }
      }

      this.lastLoadedOrSaved = saved;
    }

    if (this.lastLoadedOrSaved === null) {
      this.lastLoadedOrSaved = new Date();
    }

    return this.lastLoadedOrSaved;
  }

  async writeContent(content: String[]) {
    const readOnlyReason = this.parentFolder.storage.strictReadOnlyReason;

    if (readOnlyReason) {
      throw new Error(`Can't save '${this.fullPath}': ${readOnlyReason}`);
    }

    const previousLoadedOrSaved = this.lastLoadedOrSaved;
    this.lastLoadedOrSaved = new Date();

    if (this.parentFolder.storage.confineWrites) {
      try {
        this._checkNotUnread();
        this.parentFolder.storage.writeFileInsideRoot(this.fullPath, content.map((str) => str + "\n").join(""));
      } catch (error) {
        this.lastLoadedOrSaved = previousLoadedOrSaved;
        throw error;
      }
      return;
    }

    await this._parentFolder.ensureExists();

    return new Promise<void>((resolve, reject) => {
      const writer = fs.createWriteStream(this.fullPath);

      writer.on("finish", resolve);
      writer.on("error", reject);

      for (const str of content) {
        writer.write(str + "\n");
      }

      writer.end();
    });
  }

  async deleteThisFile(skipRemoveFromParent?: boolean): Promise<boolean> {
    if (this.parentFolder.storage.readOnly) {
      throw new Error(this.describeReadOnlyWrite("delete"));
    }

    if (skipRemoveFromParent !== true) {
      this._parentFolder._removeFile(this);
    }

    return this._deleteItem(this.fullPath);
  }

  /** In confined storage, a file that's there but couldn't be read isn't replaced: its content was never seen. */
  private _checkNotUnread() {
    if (this.loadFailed) {
      throw new Error(`Can't save ${this.fullPath}: it couldn't be read, so saving would replace content unseen.`);
    }
  }

  async moveTo(newStorageRelativePath: string): Promise<boolean> {
    const readOnlyReason = this.parentFolder.storage.strictReadOnlyReason;

    if (readOnlyReason) {
      throw new Error(`Can't move '${this.fullPath}': ${readOnlyReason}`);
    }

    const newFolderPath = StorageUtilities.getFolderPath(newStorageRelativePath);
    const newFileName = StorageUtilities.getLeafName(newStorageRelativePath);

    if (newFileName.length < 2) {
      throw new Error("New path is not correct.");
    }

    const newParentFolder = await this._parentFolder.storage.ensureFolderFromStorageRelativePath(newFolderPath);

    if (newParentFolder.files[newFileName] !== undefined) {
      throw new Error("File exists at specified path.");
    }

    await this.loadContent(false);

    const originalPath = this.fullPath;
    const storage = this.parentFolder.storage;

    // In confined storage, the file is renamed on disk first, through the checked paths, so a refusal leaves the
    // file and the handle where they were. A file that isn't saved yet has nothing to rename.
    if (storage.confineWrites) {
      await newParentFolder.ensureExists();

      try {
        storage.renameInsideRoot(
          originalPath,
          NodeStorage.ensureEndsWithDelimiter(newParentFolder.fullPath) + newFileName
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }

    this._name = newFileName;
    this._parentFolder = newParentFolder as NodeFolder;

    this.modified = new Date();

    (newParentFolder as NodeFolder)._addExistingFile(this);

    if (!storage.confineWrites) {
      this._deleteItem(originalPath);
    }

    return true;
  }

  async _deleteItem(path: string): Promise<boolean> {
    let isSuccess = true;

    try {
      if (this.parentFolder.storage.confineWrites) {
        this.parentFolder.storage.deleteFileInsideRoot(path);
      } else {
        fs.rmSync(path);
      }
    } catch (e) {
      isSuccess = false;
    }

    return isSuccess;
  }
}
