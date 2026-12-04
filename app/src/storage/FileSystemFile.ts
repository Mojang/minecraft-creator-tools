// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import FileBase from "./FileBase";
import FileSystemFolder from "./FileSystemFolder";
import IFile, { FileUpdateType } from "./IFile";
import FileSystemStorage from "./FileSystemStorage";
import StorageUtilities, { EncodingType } from "./StorageUtilities";
import Log from "../core/Log";

export default class FileSystemFile extends FileBase implements IFile {
  private _name: string;
  private _parentFolder: FileSystemFolder;
  private _localPersistDateTime?: Date;

  lastSavedSize: number;
  private _handle?: FileSystemFileHandle;
  private _writeHandle?: FileSystemFileHandle;

  // Tail of this file's save queue. Chrome rejects a writable opened while another
  // writable on the same file is still open (InvalidStateError), so saves run one at a time.
  private _saveQueueTail: Promise<unknown> = Promise.resolve();

  get handle(): FileSystemFileHandle | undefined {
    return this._handle;
  }

  set handle(newHandle: FileSystemFileHandle | undefined) {
    this._handle = newHandle;
  }

  get writeHandle(): FileSystemFileHandle | undefined {
    return this._writeHandle;
  }

  set writeHandle(newHandle: FileSystemFileHandle | undefined) {
    this._writeHandle = newHandle;
  }

  get name(): string {
    return this._name;
  }

  get parentFolder(): FileSystemFolder {
    return this._parentFolder;
  }

  get fullPath(): string {
    return this._parentFolder.fullPath + FileSystemStorage.fileSystemFolderDelimiter + this.name;
  }

  get size(): number {
    if (this.content == null) {
      return -1;
    }

    return this.content.length;
  }

  constructor(parentFolder: FileSystemFolder, fileName: string) {
    super();

    this.lastSavedSize = -1;

    this._parentFolder = parentFolder;
    this._name = fileName;
  }

  async getHandle() {
    if (!this._handle) {
      if (this._writeHandle) {
        return this._writeHandle;
      }

      if (this.parentFolder) {
        const parentFolderHandle = await this.parentFolder.getHandle();

        if (parentFolderHandle) {
          try {
            this._handle = await parentFolderHandle.getFileHandle(this.name, {
              create: false,
            });
          } catch (e) {
            return; // if the file doesn't exist an exception will be thrown
            //Log.debugAlert("File r/o retrieval: " + e);
          }
        }
      }
    }

    return this._handle;
  }

  async resaveAfterMove() {
    // Drop the old location's handles inside the queue, so a save already writing
    // through them finishes first.
    await this._enqueueSave(() => {
      this._handle = undefined;
      this._writeHandle = undefined;

      return this._writeContent(true);
    });
  }

  /**
   * Runs a save after every earlier save of this file has settled. Each caller gets
   * its own result; one failed save doesn't fail the saves queued behind it. A save
   * must never wait on another save of the same file, or the queue deadlocks.
   */
  private _enqueueSave(save: () => Promise<Date>): Promise<Date> {
    const result = this._saveQueueTail.then(save);

    this._saveQueueTail = result.catch(() => undefined);

    return result;
  }

  async ensureWriteHandle() {
    if (!this._writeHandle) {
      if (this.parentFolder) {
        await this.parentFolder.ensureWriteHandle();

        if (this.parentFolder.writeHandle) {
          try {
            this._writeHandle = await this.parentFolder.writeHandle.getFileHandle(this.name, {
              create: true,
            });
          } catch (e) {
            Log.error(
              "Could not obtain write handle for file '" + this.storageRelativePath + "': " + e
            );
            throw e;
          }
        }
      }
    }

    return this._writeHandle;
  }

  get isContentLoaded(): boolean {
    return this.lastLoadedOrSaved != null || this.modified != null;
  }

  async deleteThisFile(skipRemoveFromParent?: boolean): Promise<boolean> {
    if (this.parentFolder.storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    if (skipRemoveFromParent !== true) {
      this._parentFolder._removeFile(this);
    }

    await this._parentFolder._removeFileExistence(this.name);

    return true;
  }

  async moveTo(newStorageRelativePath: string): Promise<boolean> {
    const newFolderPath = StorageUtilities.getFolderPath(newStorageRelativePath);
    const newFileName = StorageUtilities.getLeafName(newStorageRelativePath);

    if (newFileName.length < 2) {
      throw new Error("New path is not correct.");
    }

    const newParentFolder = await this._parentFolder.storage.ensureFolderFromStorageRelativePath(newFolderPath);

    if (newParentFolder.files[newFileName] !== undefined) {
      throw new Error("File exists at specified path.");
    }

    await this.loadContent();

    const originalName = this._name;
    const originalParentFolder = this._parentFolder;

    this._name = newFileName;
    this._parentFolder = newParentFolder as FileSystemFolder;

    this.modified = new Date();

    (newParentFolder as FileSystemFolder)._addExistingFile(this);

    originalParentFolder._removeFileExistence(originalName);

    return true;
  }

  async scanForChanges() {
    if (this._localPersistDateTime) {
      const handle = await this.getHandle();

      if (handle) {
        const file = await handle.getFile();

        if (file && this._localPersistDateTime && file.lastModified > this._localPersistDateTime.getTime()) {
          await this.reloadAfterExternalUpdate();
        }
      }
    }
  }

  async loadContent(force?: boolean): Promise<Date> {
    if (force || !this.lastLoadedOrSaved) {
      const handle = await this.getHandle();

      if (handle) {
        const file = await handle.getFile();

        const encoding = StorageUtilities.getEncodingByFileName(file.name);

        if (encoding === EncodingType.ByteBuffer) {
          const stream = file.stream();

          let result = undefined;
          let reader = undefined;
          try {
            reader = stream.getReader();
          } catch (e) {
            Log.debugAlert(
              "Could not get a reader for for file (first): " + this.storageRelativePath + " (" + file.name + ")"
            );
          }

          if (reader) {
            try {
              result = await reader.read();
            } catch (e) {
              Log.debugAlert(
                "Could not read content for file (first): " + this.storageRelativePath + " (" + file.name + ")"
              );
            }

            const byteArrays: Uint8Array[] = [];
            let length = 0;

            do {
              if (result && result.value) {
                byteArrays.push(result.value);
                length += result.value.length;
              }

              try {
                result = await reader.read();
              } catch (e) {
                Log.debugAlert("Could not read content for file: " + this.storageRelativePath + " (" + file.name + ")");
              }
            } while (result && !result.done);

            const mergedArray = new Uint8Array(length);
            let offset = 0;

            for (const byteArray of byteArrays) {
              mergedArray.set(byteArray, offset);

              offset += byteArray.length;
            }

            this._content = mergedArray;
          }
        } else if (encoding === EncodingType.Utf8String) {
          this._content = await file.text();
        }

        this._localPersistDateTime = new Date(file.lastModified);
      } else {
        this._content = null;
      }

      this.lastLoadedOrSaved = new Date();
    }

    return this.lastLoadedOrSaved;
  }

  setContent(newContent: string | Uint8Array | null, updateType?: FileUpdateType, sourceId?: string): boolean {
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

    this.contentWasModified(oldContent, updateType, sourceId);

    return true;
  }

  private static readonly MAX_SAVE_ATTEMPTS = 3;

  async saveContent(force?: boolean): Promise<Date> {
    // Decide now, as an unqueued save would. By the time this save runs, an earlier one may
    // have marked the file saved even though it changed after that save took its content.
    const shouldWrite = force === true || this.needsSave;

    return this._enqueueSave(() => this._writeContent(shouldWrite));
  }

  private async _writeContent(force?: boolean): Promise<Date> {
    if (this.parentFolder.storage.readOnly) {
      throw new Error("Can't save read-only file.");
    }

    if (this.needsSave || force) {
      Log.assert(this.content !== null, "Null content found.");

      if (this.content !== null) {
        let handle = await this.ensureWriteHandle();

        if (handle) {
          let lastError: unknown;

          for (let attempt = 1; attempt <= FileSystemFile.MAX_SAVE_ATTEMPTS; attempt++) {
            try {
              const writable = await handle.createWritable();

              await writable.write(this.content as FileSystemWriteChunkType);

              await writable.close();

              const readableFile = await handle.getFile();
              this._localPersistDateTime = new Date(readableFile.lastModified);
              lastError = undefined;
              break;
            } catch (e) {
              lastError = e;
              if (attempt < FileSystemFile.MAX_SAVE_ATTEMPTS) {
                Log.debug(
                  "Transient failure saving '" +
                    this.storageRelativePath +
                    "' (attempt " +
                    attempt +
                    "/" +
                    FileSystemFile.MAX_SAVE_ATTEMPTS +
                    "): " +
                    e
                );
                // Brief delay before retry
                await new Promise((resolve) => setTimeout(resolve, 100 * attempt));

                // Invalidate the cached handle so ensureWriteHandle re-creates it
                this._writeHandle = undefined;
                const retryHandle = await this.ensureWriteHandle();
                if (!retryHandle) {
                  break;
                }
                handle = retryHandle;
              }
            }
          }

          if (lastError !== undefined) {
            Log.error(
              "Failed to save file '" +
                this.storageRelativePath +
                "' after " +
                FileSystemFile.MAX_SAVE_ATTEMPTS +
                " attempt(s): " +
                lastError
            );
            throw new Error(
              "Failed to save file '" +
                this.storageRelativePath +
                "': " +
                (lastError instanceof Error ? lastError.message : String(lastError))
            );
          }
        } else {
          const message =
            "Could not obtain write handle for file '" + this.storageRelativePath + "'; file was not saved.";
          Log.error(message);
          throw new Error(message);
        }

        this._parentFolder.saveAndGetDate(false);
      }
    }

    this.lastLoadedOrSaved = new Date();

    return this.lastLoadedOrSaved;
  }
}
