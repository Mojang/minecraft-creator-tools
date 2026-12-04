// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IFolder from "./IFolder";
import IFile from "./IFile";
import HttpFile from "./HttpFile";
import HttpStorage from "./HttpStorage";
import StorageUtilities from "./StorageUtilities";
import FolderBase from "./FolderBase";
import Log from "../core/Log";
import axios from "axios";
import IIndexJson from "./IIndexJson";

export default class HttpFolder extends FolderBase implements IFolder {
  private _name: string;

  folders: { [name: string]: HttpFolder | undefined };
  files: { [name: string]: HttpFile | undefined };

  private _storage: HttpStorage;
  private _parentFolder: HttpFolder | null;

  private _pendingLoadRequests: ((value: unknown) => void)[] = [];
  private _isLoading = false;

  /** When the last load failed in a way that might not last, from Date.now(). */
  private _lastRetryableFailure?: number;

  get storage(): HttpStorage {
    return this._storage;
  }

  get parentFolder(): HttpFolder | null {
    return this._parentFolder;
  }

  get name() {
    return this._name;
  }

  get fullPath(): string {
    if (this._parentFolder === null) {
      return this._storage.baseUrl;
    }

    return this._parentFolder.fullPath + this.name + HttpStorage.slashFolderDelimiter;
  }

  constructor(storage: HttpStorage, parentFolder: HttpFolder | null, folderName: string) {
    super();

    this._storage = storage;
    this._parentFolder = parentFolder;

    this._name = folderName;
    this.folders = {};
    this.files = {};
  }

  async scanForChanges(): Promise<void> {
    await this.load(true);
  }

  async exists() {
    return true;
  }

  async ensureExists(): Promise<boolean> {
    if (this._storage.readOnly) {
      return true;
    }

    try {
      const headers: Record<string, string> = {};
      if (this._storage.authToken) {
        headers["Authorization"] = `Bearer mctauth=${this._storage.authToken}`;
      }

      // POST with action=mkdir to create the folder
      await axios.post(this.fullPath + "?action=mkdir", null, { headers });
      return true;
    } catch (e) {
      Log.debug("Failed to create folder: " + e);
      return false;
    }
  }

  ensureFile(name: string): HttpFile {
    Log.assert(name.indexOf("/") < 0, "Unexpected to find / in file name: " + name);

    const nameCanon = StorageUtilities.canonicalizeName(name);

    let candFile = this.files[nameCanon];

    if (candFile === undefined) {
      candFile = new HttpFile(this, name);

      this.files[nameCanon] = candFile;
    }

    return candFile;
  }

  async moveTo(newStorageRelativePath: string): Promise<boolean> {
    throw new Error("Not implemented.");
  }

  _removeFile(file: IFile) {
    const nameCanon = StorageUtilities.canonicalizeName(file.name);

    const candFile = this.files[nameCanon];

    Log.assert(candFile === file, "Files don't match.");

    this.files[nameCanon] = undefined;
  }

  _addExistingFile(file: HttpFile) {
    const nameCanon = StorageUtilities.canonicalizeName(file.name);

    this.files[nameCanon] = file;
  }

  ensureFolder(name: string): HttpFolder {
    Log.assert(name.indexOf("/") < 0, "Unexpected to find / in folder name: " + name);
    const nameCanon = StorageUtilities.canonicalizeName(name);

    let candFolder = this.folders[nameCanon];

    if (!candFolder) {
      candFolder = new HttpFolder(this._storage, this, name);

      this.folders[nameCanon] = candFolder;
    }

    return candFolder;
  }

  async deleteFile(name: string): Promise<boolean> {
    if (this._storage.readOnly) {
      throw new Error("Deletion of file not supported in read-only mode");
    }

    const nameCanon = StorageUtilities.canonicalizeName(name);
    const file = this.files[nameCanon];

    if (file) {
      return await file.deleteThisFile();
    }

    return false;
  }

  async createFile(name: string): Promise<IFile> {
    const file = this.ensureFile(name);
    return file;
  }

  /**
   * Remove a file from the folder's file list (used after deletion).
   */
  removeFile(name: string): void {
    const nameCanon = StorageUtilities.canonicalizeName(name);
    this.files[nameCanon] = undefined;
  }

  async deleteThisFolder(): Promise<boolean> {
    throw new Error("Deletion of this folder " + this.fullPath + " is not supported.");
  }

  async deleteAllFolderContents(): Promise<boolean> {
    throw new Error("Deletion of all folder contents at " + this.fullPath + " is not supported.");
  }

  private static isValidIndex(index: unknown): index is IIndexJson {
    const isName = (name: unknown) =>
      typeof name === "string" && name.length > 0 && !name.includes("/") && !name.includes("\\");

    return (
      typeof index === "object" &&
      index !== null &&
      "files" in index &&
      Array.isArray(index.files) &&
      index.files.every(isName) &&
      "folders" in index &&
      Array.isArray(index.folders) &&
      index.folders.every(isName)
    );
  }

  /**
   * Loads the names of the folder's files and folders from its index.json, once unless forced. Loads that
   * start while one is in progress share it.
   *
   * When the request fails, loadFailed is set until a load succeeds. A network error, a timeout, or a
   * server error (see HttpFile.isRetryableLoadError) might not last: the folder keeps what it had (one that
   * never loaded stays unloaded), and the first load after HttpStorage.failedLoadRetryDelayMs requests the
   * index again. Long-running hosts such as mct serve keep folders like the vanilla packs for as long as
   * they run. After any other error, the folder counts as loaded, with nothing added. A 404 isn't a
   * failure: the host has no index for the folder, so it loads empty.
   * Invalid indexes are retryable too: validate the whole response before adding anything, and always
   * release waiting loads so a malformed response cannot leave this instance permanently in flight.
   */
  async load(force?: boolean): Promise<Date> {
    if (this._isLoading) {
      const pendingLoad = this._pendingLoadRequests;

      const prom = (resolve: (value: unknown) => void) => {
        pendingLoad.push(resolve);
      };

      await new Promise(prom);

      // When the load this waited for failed and will be retried, the folder still isn't loaded.
      return this.lastLoadedOrSaved as Date;
    } else if (this.lastLoadedOrSaved != null && !force && this._lastRetryableFailure === undefined) {
      return this.lastLoadedOrSaved;
    } else if (!force && this._storage.isTooSoonToRetry(this._lastRetryableFailure)) {
      return this.lastLoadedOrSaved as Date;
    } else {
      this._isLoading = true;

      try {
        // Include Authorization header if the storage has an auth token
        const headers: Record<string, string> = {};
        if (this._storage.authToken) {
          headers["Authorization"] = `Bearer mctauth=${this._storage.authToken}`;
        }
        const requestUrl = this.fullPath + "index.json";
        const response = await axios.get<unknown>(requestUrl, {
          headers,
        });
        const index = response.data;

        if (!HttpFolder.isValidIndex(index)) {
          throw new Error("Invalid folder index: expected arrays of file and folder names.");
        }

        for (const file of index.files) {
          if (StorageUtilities.isUsableFile(file)) {
            this.ensureFile(file);
          }
        }

        for (const folder of index.folders) {
          this.ensureFolder(folder);
        }

        this.loadFailed = false;
        this._lastRetryableFailure = undefined;
        this.updateLastLoadedOrSaved();
      } catch (e) {
        Log.debug(
          "HttpFolder: Could not load index for " + this.fullPath + " - " + (e instanceof Error ? e.message : e)
        );
        const error = e as { response?: { status?: number } } | null | undefined;
        this.loadFailed = error?.response?.status !== 404;

        if (HttpFile.isRetryableLoadError(e)) {
          this._lastRetryableFailure = Date.now();
        } else {
          this._lastRetryableFailure = undefined;
          this.updateLastLoadedOrSaved();
        }
      } finally {
        this._isLoading = false;

        const pendingLoad = this._pendingLoadRequests;
        this._pendingLoadRequests = [];

        for (const prom of pendingLoad) {
          prom(undefined);
        }
      }
    }

    return this.lastLoadedOrSaved as Date;
  }
}
