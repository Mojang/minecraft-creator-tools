// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IFile, { FileUpdateType } from "./IFile";
import IFolder from "./IFolder";
import StorageUtilities from "./StorageUtilities";
import IStorage from "./IStorage";
import * as md5 from "js-md5";
import Log from "../core/Log";
import { EventDispatcher } from "ste-events";
import Utilities from "../core/Utilities";
import IVersionContent from "./IVersionContent";
import JsonUtilities from "../core/JsonUtilities";

export default abstract class FileBase implements IFile {
  abstract get name(): string;
  abstract get parentFolder(): IFolder;
  abstract get isContentLoaded(): boolean;

  priorVersions: IVersionContent[] = [];

  isDisposed: boolean = false;

  isInErrorState?: boolean;
  errorStateMessage?: string;

  protected _content: string | Uint8Array | null;

  #commentJsonCache: unknown;
  /** The content `#commentJsonCache` was parsed from or written as; the cache is only good while `_content` is still it. */
  #commentJsonCacheContent: string | Uint8Array | null | undefined;

  /**
   * Cache for comment-json parsed object.
   * When set, contains the parsed JSON with comment metadata preserved as Symbol properties.
   *
   * The cache belongs to the content it was parsed from. Once the content has
   * been replaced (a code editor's `setContent`, a forced `loadContent` from
   * disk, `unload`) it is stale, and handing it out would hand a definition
   * manager the previous text to edit and then write back over the newer one.
   * Rather than relying on every path that replaces `_content` to clear it,
   * the cache checks itself against the current content on every read.
   */
  get commentJsonCache(): unknown {
    if (this.#commentJsonCache !== undefined && this.#commentJsonCacheContent !== this._content) {
      this.#commentJsonCache = undefined;
      this.#commentJsonCacheContent = undefined;
    }

    return this.#commentJsonCache;
  }

  set commentJsonCache(value: unknown) {
    this.#commentJsonCache = value;
    this.#commentJsonCacheContent = value === undefined ? undefined : this._content;
  }

  #fileContainerStorage: IStorage | null = null;
  #onFileContentUpdated = new EventDispatcher<IFile, IFile>();

  get fileContainerStorage() {
    return this.#fileContainerStorage;
  }

  public get onFileContentUpdated() {
    return this.#onFileContentUpdated.asEvent();
  }

  set fileContainerStorage(newStorage: IStorage | null) {
    this.#fileContainerStorage = newStorage;
  }

  get isString() {
    return this._content !== null && typeof this._content === "string";
  }

  get canIgnore() {
    return StorageUtilities.canIgnoreFileName(this.name) || StorageUtilities.canIgnoreFileExtension(this.type);
  }

  get isBinary() {
    if (this._content === undefined) {
      return false;
    }

    if (this._content instanceof Uint8Array) {
      return true;
    }

    return false;
  }

  get content() {
    return this._content;
  }

  get latestModified() {
    if (this.modified == null) {
      return this.modifiedAtLoad;
    }

    if (this.modifiedAtLoad == null) {
      return null;
    }

    if (this.modified.getTime() > this.modifiedAtLoad.getTime()) {
      return this.modified;
    }

    return this.modifiedAtLoad;
  }

  modified: Date | null;
  modifiedAtLoad: Date | null;
  loadFailed?: boolean;
  lastLoadedOrSaved: Date | null;
  manager?: any;
  tag?: any;

  get type(): string {
    return StorageUtilities.getTypeFromName(this.name);
  }

  get needsSave() {
    if (this.isDisposed) {
      Log.throwIsDisposed();
    }

    return this.modified != null && (this.lastLoadedOrSaved == null || this.modified >= this.lastLoadedOrSaved);
  }

  get fullPath(): string {
    return this.storageRelativePath;
  }

  get extendedPath(): string {
    let start = "";

    if (this.parentFolder.storage.storagePath) {
      start = this.parentFolder.storage.storagePath;
    }

    return start + this.fullPath;
  }

  get storageRelativePath() {
    return this.parentFolder.storageRelativePath + this.name;
  }

  getRootRelativePath() {
    if (this.isDisposed) {
      Log.throwIsDisposed();
    }

    return this.getFolderRelativePath(this.parentFolder.storage.rootFolder);
  }

  getFolderRelativePath(toFolder: IFolder) {
    if (this.isDisposed) {
      Log.throwIsDisposed();
    }

    let result = this.parentFolder.getFolderRelativePath(toFolder);

    if (result === undefined) {
      return undefined;
    }

    return result + this.name;
  }

  get coreContentLength() {
    if (!this.content) {
      return 0;
    }

    if (this.isBinary || typeof this.content !== "string") {
      return this.content.length;
    }

    return this.content.replace(/\s/g, "").length;
  }

  constructor() {
    this.modified = null;
    this.modifiedAtLoad = null;
    this.lastLoadedOrSaved = null;
    this._content = null;
  }

  contentWasModified(oldContent: string | Uint8Array | null, updateType?: FileUpdateType, sourceId?: string) {
    if (this.isDisposed) {
      Log.throwIsDisposed();
    }

    let oldVersionContent: IVersionContent | undefined = undefined;

    if (updateType !== FileUpdateType.versionRestoration && updateType !== FileUpdateType.versionlessEdit) {
      let oldModified = this.modified;

      if (oldModified === null) {
        oldModified = this.lastLoadedOrSaved;
      }

      oldVersionContent = {
        id: Utilities.createRandomId(10),
        content: oldContent,
        file: this,
        versionTime: oldModified,
      };

      this.parentFolder.storage.addVersion(oldVersionContent, updateType ? updateType : FileUpdateType.regularEdit);
    }

    this.modified = new Date();

    this.notifyFileContentUpdated();

    if (this.parentFolder.storage) {
      this.parentFolder.storage.notifyFileContentsUpdated({
        file: this,
        updateType: updateType ? updateType : FileUpdateType.regularEdit,
        sourceId: sourceId,
        priorVersion: oldVersionContent,
      });
    }
  }

  notifyFileContentUpdated() {
    this.#onFileContentUpdated.dispatch(this, this);
  }

  async getHash(): Promise<string | undefined> {
    if (!this.isContentLoaded) {
      await this.loadContent(false);
    }

    if (this._content === undefined || this._content === null) {
      return undefined;
    }

    return (md5 as any).md5(this._content);
  }

  unload() {
    this._content = null;
    this.lastLoadedOrSaved = null;
    // Also clear the manager (typically a Definition object with parsed JSON) to fully release memory
    this.manager = undefined;
    // Clear cached parsed JSON to release memory
    this.commentJsonCache = undefined;
  }

  dispose() {
    this.manager = undefined;
    this._content = null;
    this.lastLoadedOrSaved = null;
    this.commentJsonCache = undefined;

    // If this file backs an inner storage (e.g., a `.zip`/`.mcaddon` opened
    // through `ZipStorage.loadFromFile`), tear that storage down too. Without
    // this hop, a disposed file may still pin gigabytes of JSZip-cached
    // decompressed payloads via `fileContainerStorage`.
    const inner = this.#fileContainerStorage;
    if (inner) {
      this.#fileContainerStorage = null;
      const innerWithDispose = inner as IStorage & { dispose?: () => void };
      if (typeof innerWithDispose.dispose === "function") {
        try {
          innerWithDispose.dispose();
        } catch {
          // best-effort
        }
      }
    }

    this.isDisposed = true;
  }

  async exists() {
    if (this.isDisposed) {
      Log.throwIsDisposed();
    }

    await this.loadContent(false);

    return this._content !== null;
  }

  getRelativePathFor(file: IFile): string | undefined {
    if (file.parentFolder.storage !== this.parentFolder.storage) {
      return undefined;
    }
    const foldersByPath: { [path: string]: IFolder } = {};
    let targetParentFolder: IFolder | null = file.parentFolder;

    while (targetParentFolder) {
      foldersByPath[targetParentFolder.storageRelativePath] = targetParentFolder;
      targetParentFolder = targetParentFolder.parentFolder;
    }

    let myParentFolder: IFolder | null = this.parentFolder;

    let relativePath = "." + myParentFolder.storage.folderDelimiter;
    while (myParentFolder && foldersByPath[myParentFolder.storageRelativePath] === undefined) {
      relativePath += ".." + myParentFolder.storage.folderDelimiter;

      myParentFolder = myParentFolder.parentFolder;
    }

    if (!myParentFolder) {
      return undefined;
    }

    const folderRelativePath = file.getFolderRelativePath(myParentFolder);

    if (!folderRelativePath) {
      return undefined;
    }

    return relativePath + StorageUtilities.ensureNotStartsWithDelimiter(folderRelativePath);
  }

  setObjectContentIfSemanticallyDifferent(
    value: object | null | undefined,
    updateType?: FileUpdateType,
    sourceId?: string
  ) {
    if (value === null || value === undefined) {
      if (this._content !== null) {
        this.setContent(null, updateType, sourceId);
        this.commentJsonCache = undefined;
        return true;
      }

      return false;
    }

    // The cache came from a comment-preserving parse, so write it with comments even when they only sit on nested
    // objects (hasCommentMetadata only looks at the root); a plain JSON.stringify would drop them.
    const isCommentJsonCache = this.commentJsonCache !== undefined && this.commentJsonCache === value;
    const preserveComments = isCommentJsonCache || JsonUtilities.hasCommentMetadata(value);

    if (!(typeof this._content === "string")) {
      // No existing content - check if the new value has comment metadata
      if (preserveComments) {
        this.setContent(JsonUtilities.stringifyJsonWithComments(value), updateType, sourceId);
        this.commentJsonCache = value;
      } else {
        this.setContent(JSON.stringify(value, null, 2), updateType, sourceId);
      }
      return true;
    }

    try {
      // If the value has comment metadata, use comment-preserving comparison and stringify
      if (preserveComments) {
        // The cache is the object callers edit in place, so when it's the value being saved, compare against the
        // stored text instead; otherwise in-place edits always look unchanged and never get written.
        const currentObj =
          this.commentJsonCache !== undefined && !isCommentJsonCache
            ? this.commentJsonCache
            : JsonUtilities.parseJsonWithComments(this._content as string);

        if (!JsonUtilities.jsonObjectsSemanticallyEqual(currentObj, value)) {
          this.setContent(JsonUtilities.stringifyJsonWithComments(value), updateType, sourceId);
          this.commentJsonCache = value;
          return true;
        }
        return false;
      }

      // Standard path for objects without comment metadata
      const currentObj = JSON.parse(this._content);

      if (Utilities.consistentStringify(currentObj) !== Utilities.consistentStringify(value)) {
        this.setContent(JSON.stringify(value, null, 2), updateType, sourceId);
        return true;
      }
    } catch (e) {
      // JSON.parse failed — current content may have comments or trailing commas.
      // Try comment-aware parsing before unconditionally overwriting (prevents phantom edits).
      try {
        const currentObj = JSON.parse(Utilities.fixJsonContent(this._content as string));
        if (Utilities.consistentStringify(currentObj) === Utilities.consistentStringify(value)) {
          return false;
        }
      } catch {
        // Both parses failed — content is truly unparseable, proceed with overwrite
      }

      if (preserveComments) {
        this.setContent(JsonUtilities.stringifyJsonWithComments(value), updateType, sourceId);
        this.commentJsonCache = value;
      } else {
        this.setContent(JSON.stringify(value, null, 2), updateType, sourceId);
      }
      return true;
    }

    return false;
  }

  async reloadAfterExternalUpdate() {
    let existingContent = this._content;

    await this.loadContent(true);

    if (this._content !== existingContent) {
      this.contentWasModified(existingContent, FileUpdateType.externalChange);
    }
  }

  setContentIfSemanticallyDifferent(value: string | Uint8Array | null, updateType?: FileUpdateType, sourceId?: string) {
    if (value === null) {
      if (this._content !== null) {
        this.setContent(null, updateType, sourceId);
        return true;
      }

      return false;
    }

    if (value instanceof Uint8Array) {
      if (!(this._content instanceof Uint8Array) || this._content.length !== value.length) {
        this.setContent(value, updateType, sourceId);
        return true;
      } else {
        for (let i = 0; i < value.length; i++) {
          if (this._content[i] !== value[i]) {
            this.setContent(value, updateType, sourceId);
            return true;
          }
        }
      }
    } else if (typeof value === "string") {
      if (!(typeof this._content === "string")) {
        this.setContent(value, updateType, sourceId);

        return true;
      } else {
        if (this.type === "json") {
          try {
            const currentObj = JSON.parse(this._content);
            const newObj = JSON.parse(value);

            if (Utilities.consistentStringify(currentObj) !== Utilities.consistentStringify(newObj)) {
              return this.setContent(value, updateType, sourceId);
            }
          } catch (e) {
            return this.setContent(value);
          }
        } else {
          if (this._content.length !== value.length) {
            return this.setContent(value, updateType, sourceId);
          }

          for (let i = 0; i < value.length; i++) {
            if (this._content[i] !== value[i]) {
              return this.setContent(value, updateType, sourceId);
            }
          }
        }
      }
    }

    return false;
  }

  abstract scanForChanges(): Promise<void>;
  abstract deleteThisFile(skipRemoveFromParent?: boolean): Promise<boolean>;
  abstract moveTo(newStorageRelativePath: string): Promise<boolean>;
  abstract loadContent(force?: boolean): Promise<Date>;
  abstract setContent(value: string | Uint8Array | null, updateType?: FileUpdateType, sourceId?: string): boolean;
  abstract saveContent(): Promise<Date>;
}
