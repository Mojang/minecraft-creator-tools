// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import JSZip from "jszip";
import IStorage, { StorageErrorStatus } from "./IStorage";
import ZipFolder from "./ZipFolder";
import StorageBase from "./StorageBase";
import CreatorToolsHost, { HostType } from "../app/CreatorToolsHost";
import StorageUtilities from "./StorageUtilities";
import IFile from "./IFile";
import SecurityUtilities from "../core/SecurityUtilities";
import ZipImportError, { ZipImportErrorCode } from "./ZipImportError";
import IPackageEntryInventory, { IPackageEntry } from "./IPackageEntryInventory";
import { findDuplicateNames, readCentralDirectoryNames } from "./ZipCentralDirectory";

export default class ZipStorage extends StorageBase implements IStorage {
  private _jsz: JSZip;

  name?: string;
  rootFolder: ZipFolder;
  modified: Date | null = null;
  lastLoadedOrSaved: Date | null = null;

  allowAllFiles = false;

  get updatedSinceLoad() {
    if (this.modified === null || (this.lastLoadedOrSaved === null && this.modified === null)) {
      return false;
    } else if (this.lastLoadedOrSaved === null) {
      return true;
    }

    return this.modified > this.lastLoadedOrSaved;
  }

  constructor() {
    super();

    ZipStorage.zipFixup();

    this._jsz = new JSZip();

    this.rootFolder = new ZipFolder(this, this._jsz, null, "", "");
  }

  /**
   * Release the underlying JSZip instance, its internal file cache (which can
   * easily reach gigabytes for large `.mcaddon` / `.mctemplate` / world-template
   * zips), and break the `containerFile <-> ZipStorage` reference cycle so V8
   * can GC both sides.
   *
   * MEMORY NOTE
   * -----------
   * JSZip retains the raw compressed bytes you handed to `loadAsync(...)` and
   * caches the decompressed payload for every entry that has been read at
   * least once (often as Node `Buffer`s, which Node accounts to the process's
   * "external" memory bucket — not the JS heap). For a 179 MB world template
   * we saw ~3 GB of external memory survive a full validation run because the
   * `ZipStorage` kept the JSZip object alive.
   *
   * Also note the cycle: `ZipStorage.loadFromFile()` sets both
   * `file.fileContainerStorage = zs` and `zs.containerFile = file`. The
   * `file` is owned by the outer storage (e.g., NodeStorage) and outlives the
   * validation run, so disposing the inner `ZipStorage` requires us to NULL
   * out the back-pointer on the containing file.
   *
   * Safe to call multiple times.
   */
  dispose() {
    // Break the back-pointer cycle. The outer `file` lives on its own storage
    // and may be re-used; clearing `fileContainerStorage` lets the GC collect
    // this ZipStorage (and the JSZip instance it owns) immediately.
    if (this.containerFile) {
      try {
        if (this.containerFile.fileContainerStorage === this) {
          this.containerFile.fileContainerStorage = null;
        }
      } catch {
        // best-effort
      }
      this.containerFile = undefined;
    }

    // Recursively dispose the in-memory folder/file tree. This releases
    // ZipFile.`_content` buffers we've already decoded plus their `_jszipo`
    // references back to JSZip.
    if (this.rootFolder) {
      try {
        this.rootFolder.dispose();
      } catch {
        // best-effort
      }
    }

    // Finally null out JSZip itself. JSZip's `.files` map holds the raw
    // compressed bytes plus per-entry decompressed payloads — once nobody
    // references the JSZip object, V8 can free all of it.
    this._jsz = undefined as unknown as JSZip;
    this._uploadedEntries = undefined;
    this._entryInventory = undefined;
    this._sourceBytes = undefined;
  }

  static zipFixup() {
    if (CreatorToolsHost.hostType === HostType.electronNodeJs || CreatorToolsHost.hostType === HostType.toolsNodejs) {
      // Fix CommonJS/ESM interop for JSZip without using eval
      // The issue is that in some Node.js contexts, jszip_1.default is undefined
      // but jszip_1 itself is the constructor we need
      try {
        // Access the module through the global require cache if available
        // This is safer than eval and achieves the same result
        const jszip_1 = require("jszip");
        if (jszip_1 && !jszip_1.default && typeof jszip_1 === "function") {
          // If jszip_1 is the constructor but default is missing, add it
          (jszip_1 as any).default = jszip_1;
        }
      } catch {
        // If require fails (e.g., in bundled contexts), the import should work
        // No action needed
      }
    }
  }

  static fromJsonString(jsonData: string) {
    const zs = new ZipStorage();

    const file = zs.rootFolder.ensureFile("d.json");

    file.setContent(jsonData);

    file.saveContent();

    return zs;
  }

  static fromJsObject(data: object) {
    const zs = new ZipStorage();

    const file = zs.rootFolder.ensureFile("d.json");

    let jsonData = undefined;

    jsonData = JSON.stringify(data);

    file.setContent(jsonData);

    file.saveContent();

    return zs;
  }

  static async fromZipBytesToJsonObject(data: Uint8Array) {
    const zs = new ZipStorage();

    await zs.loadFromUint8Array(data);

    return await ZipStorage.toJsObject(zs);
  }

  static async toJsObject(storage: IStorage) {
    const file = storage.rootFolder.ensureFile("d.json");

    if (!file.isContentLoaded) {
      await file.loadContent();
    }

    return StorageUtilities.getJsonObject(file);
  }

  updateLastLoadedOrSaved() {
    this.lastLoadedOrSaved = new Date();
  }

  async loadFromBase64(data: string, name?: string) {
    try {
      await this._jsz.loadAsync(data, {
        base64: true,
        checkCRC32: true,
      });
    } catch (e: any) {
      this.errorMessage = e.toString();
      this.errorStatus = StorageErrorStatus.unprocessable;
    }

    // Security: don't build a folder tree from unsafe entry paths (ZipFolder.load turns "\" into "/",
    // so a "..\" entry would become a ".." folder). JSZip loads a "./" root entry, which tar writes,
    // as "/". It names no file or folder, and this loader has always accepted such archives, so skip it.
    // Uploads keep rejecting it: their packaging checks would read "./" names as a wrapper folder.
    const entryPaths = Object.keys(this._jsz.files).filter((filePath) => filePath !== "/");

    if (ZipStorage.hasUnsafeEntryPath(entryPaths)) {
      this.errorMessage = ZipStorage.unsafeEntryPathMessage;
      this.errorStatus = StorageErrorStatus.unprocessable;
      return;
    }

    // Log.fail("Loading zip file from data " + data.length);

    this.name = name;
    this.updateLastLoadedOrSaved();

    await this.rootFolder.load(true);
  }

  static async loadFromFile(file: IFile) {
    if (file.fileContainerStorage && file.fileContainerStorage instanceof ZipStorage) {
      return file.fileContainerStorage;
    }

    if (!file.isContentLoaded) {
      await file.loadContent();
    }

    const data = file.content;

    if (data && data instanceof Uint8Array) {
      const zs = new ZipStorage();

      await zs.loadFromUint8Array(data, file.name);

      file.fileContainerStorage = zs;
      zs.containerFile = file;

      return zs;
    }

    return undefined;
  }

  async loadFromUint8Array(data: Uint8Array, name?: string) {
    // Security: Validate upload size
    if (!SecurityUtilities.validateFileSize(data.byteLength)) {
      this.errorMessage = `ZIP file too large: ${data.byteLength} bytes (max: ${SecurityUtilities.MAX_UPLOAD_SIZE})`;
      this.errorStatus = StorageErrorStatus.unprocessable;
      throw new ZipImportError(ZipImportErrorCode.uploadTooLarge, this.errorMessage, 413);
    }

    // JSZip merges each archive it loads into the same map, so remember what was there before.
    const priorEntries = new Map(Object.entries(this._jsz.files));

    try {
      await this._jsz.loadAsync(data, {
        base64: false,
      });
    } catch (e: any) {
      this.errorMessage = e.toString();
      this.errorStatus = StorageErrorStatus.unprocessable;
      throw e;
    }

    const filePaths = Object.keys(this._jsz.files);

    // Security: Validate ZIP contents
    const fileCount = filePaths.length;
    if (fileCount > SecurityUtilities.MAX_ZIP_FILES) {
      this.errorMessage = `ZIP contains too many files: ${fileCount} (max: ${SecurityUtilities.MAX_ZIP_FILES})`;
      this.errorStatus = StorageErrorStatus.unprocessable;
      throw new ZipImportError(ZipImportErrorCode.tooManyFiles, this.errorMessage, 422);
    }

    // Security: Validate paths in ZIP
    if (ZipStorage.hasUnsafeEntryPath(filePaths)) {
      this.errorMessage = ZipStorage.unsafeEntryPathMessage;
      this.errorStatus = StorageErrorStatus.unprocessable;
      throw new ZipImportError(ZipImportErrorCode.invalidPath, this.errorMessage, 422);
    }

    // Security: Validate decompressed sizes.
    //  - The 2 GiB total ceiling is the lower-level unzip safety limit (zip-bomb guard).
    //  - The 500 MiB content ceiling applies ONLY to files under the top-level "Content/"
    //    folder, so non-content files cannot push an otherwise-valid package over the limit.
    const sizeEntries = filePaths
      .map((filePath) => {
        const file = this._jsz.files[filePath];

        if (file && !file.dir) {
          const fileData = (file as any)._data;

          if (fileData && typeof fileData.uncompressedSize === "number") {
            return { path: filePath, uncompressedSize: fileData.uncompressedSize as number };
          }
        }

        return undefined;
      })
      .filter((entry): entry is { path: string; uncompressedSize: number } => entry !== undefined);

    const sizeCheck = SecurityUtilities.checkDecompressedSizeLimits(sizeEntries);

    if (sizeCheck.violation === "total") {
      this.errorMessage =
        `This package is too large to import: total decompressed size ${sizeCheck.totalSize} bytes ` +
        `exceeds the unzip safety limit of ${SecurityUtilities.MAX_DECOMPRESSED_SIZE} bytes.`;
      this.errorStatus = StorageErrorStatus.unprocessable;
      throw new ZipImportError(ZipImportErrorCode.packageSizeExceeded, this.errorMessage, 413);
    }

    if (sizeCheck.violation === "content") {
      this.errorMessage =
        `The Content/ folder is too large: decompressed Content/ size ${sizeCheck.contentSize} bytes ` +
        `exceeds the limit of ${SecurityUtilities.MAX_CONTENT_DECOMPRESSED_SIZE} bytes.`;
      this.errorStatus = StorageErrorStatus.unprocessable;
      throw new ZipImportError(ZipImportErrorCode.contentSizeExceeded, this.errorMessage, 413);
    }

    this.name = name;
    this.updateLastLoadedOrSaved();

    // Snapshot the uploaded entries now: loading the folder tree adds implicit folders to JSZip's map.
    // JSZip already references these bytes for its entries, so keeping them adds no memory.
    this._uploadedEntries = this.snapshotEntries(filePaths.filter((p) => this._jsz.files[p] !== priorEntries.get(p)));
    this._entryInventory = undefined;
    this._sourceBytes = data;

    await this.rootFolder.load(true);
  }

  private _uploadedEntries?: IPackageEntry[];
  private _entryInventory?: IPackageEntryInventory;
  private _sourceBytes?: Uint8Array;

  /**
   * The error for rejected entry paths. It never names the entry: entry names are untrusted input,
   * and this message is kept as the storage's errorMessage and copied to the containing file's
   * errorStateMessage. Keeping names out of that state also keeps static path-traversal analysis
   * (CodeQL js/zipslip) from following them into file-system paths. It doesn't give a count either:
   * archives usually also list each unsafe parent folder as an entry, so a count would overstate it.
   */
  private static readonly unsafeEntryPathMessage =
    "ZIP contains one or more entries with an unsafe path. Entry paths must be relative, can't " +
    "include a drive letter or a null byte, and can't have '..' at the start or end of a folder or file name.";

  /**
   * Whether any entry path fails SecurityUtilities.validatePath: absolute, a drive letter, ".." at the
   * start of a name or the end of a folder name, or a null byte.
   */
  private static hasUnsafeEntryPath(filePaths: string[]): boolean {
    return filePaths.some((filePath) => !SecurityUtilities.validatePath(filePath));
  }

  /**
   * Every entry in the uploaded archive, before ZipFolder filters anything out. Only for a storage
   * loaded from bytes. The central directory is scanned for duplicates on first use, since only
   * Marketplace packaging validation needs it.
   */
  getEntryInventory(): IPackageEntryInventory | undefined {
    if (!this._entryInventory && this._uploadedEntries && this._sourceBytes) {
      const names = readCentralDirectoryNames(this._sourceBytes);
      let entries = this._uploadedEntries;
      const unreadablePaths: string[] = [];

      // Validate the names the zip lists, as ingestion does, rather than JSZip's keys: JSZip resolves
      // "." and ".." segments and takes the local header's name, so a key can differ from the upload.
      if (names) {
        const loaded = new Map(this._uploadedEntries.map((e) => [e.path, e]));
        const listed = new Set<string>();
        entries = [];

        for (const name of names) {
          if (!listed.has(name)) {
            listed.add(name);
            const entry = loaded.get(name);

            if (!entry) {
              unreadablePaths.push(name);
            }

            entries.push(entry ?? { path: name, isDirectory: name.endsWith("/"), uncompressedSize: 0 });
          }
        }
      }

      this._entryInventory = {
        entries,
        archiveSize: this._sourceBytes.byteLength,
        duplicatePaths: names ? findDuplicateNames(names) : [],
        unreadablePaths,
        centralDirectoryRead: names !== undefined,
      };
    }

    return this._entryInventory;
  }

  /**
   * Reads an archive entry by its exact inventory path, including entries the loader skipped.
   * Inflation stops after maxBytes, so an entry that inflates far beyond its declared size can't
   * exhaust memory, and a larger entry reads as undefined. Also undefined for a missing, folder or
   * damaged entry.
   */
  readEntryBytes(path: string, maxBytes: number): Promise<Uint8Array | undefined> {
    const file = this._jsz?.files[path];

    if (!file || file.dir) {
      return Promise.resolve(undefined);
    }

    // internalStream is JSZip's chunked reader; its typings only expose async() and nodeStream().
    const stream = (file as unknown as { internalStream(type: "uint8array"): IZipEntryStream }).internalStream(
      "uint8array"
    );

    return new Promise((resolve) => {
      const chunks: Uint8Array[] = [];
      let length = 0;
      let settled = false;

      const finish = (bytes: Uint8Array | undefined) => {
        if (!settled) {
          settled = true;
          stream.pause();
          resolve(bytes);
        }
      };

      stream
        .on("data", (chunk: Uint8Array) => {
          if (settled) {
            return;
          }

          if (length + chunk.length > maxBytes) {
            finish(undefined);
            return;
          }

          chunks.push(chunk);
          length += chunk.length;
        })
        .on("error", () => finish(undefined))
        .on("end", () => finish(joinChunks(chunks, length)))
        .resume();
    });
  }

  /**
   * Streams an archive entry, by its exact inventory path, to consume until consume returns true, so a
   * reader can skip through a large entry without holding it. The rest of the entry is still inflated
   * and discarded, up to maxBytes in all, so JSZip's end-of-entry checks still catch a damaged entry.
   * Resolves false for a missing, folder or damaged entry.
   */
  scanEntryBytes(path: string, consume: (chunk: Uint8Array) => boolean, maxBytes: number): Promise<boolean> {
    const file = this._jsz?.files[path];

    if (!file || file.dir) {
      return Promise.resolve(false);
    }

    const stream = (file as unknown as { internalStream(type: "uint8array"): IZipEntryStream }).internalStream(
      "uint8array"
    );

    return new Promise((resolve) => {
      let length = 0;
      let consumed = false;
      let settled = false;

      const finish = (found: boolean) => {
        if (!settled) {
          settled = true;
          stream.pause();
          resolve(found);
        }
      };

      stream
        .on("data", (chunk: Uint8Array) => {
          if (settled) {
            return;
          }

          const take = chunk.subarray(0, Math.max(0, maxBytes - length));
          length += take.length;
          consumed = consumed || consume(take);

          if (length >= maxBytes) {
            finish(true);
          }
        })
        .on("error", () => finish(false))
        .on("end", () => finish(true))
        .resume();
    });
  }

  private snapshotEntries(filePaths: string[]): IPackageEntry[] {
    const entries: IPackageEntry[] = [];

    for (const filePath of filePaths) {
      const file = this._jsz.files[filePath];

      if (!file) {
        continue;
      }

      const fileData = (file as any)._data;

      entries.push({
        path: filePath,
        isDirectory: !!file.dir,
        uncompressedSize: typeof fileData?.uncompressedSize === "number" ? fileData.uncompressedSize : 0,
      });
    }

    return entries;
  }

  joinPath(pathA: string, pathB: string) {
    let fullPath = pathA;

    if (!fullPath.endsWith(StorageBase.slashFolderDelimiter)) {
      fullPath += StorageBase.slashFolderDelimiter;
    }

    fullPath += pathB;

    return fullPath;
  }

  async generateUint8ArrayAsync(): Promise<Uint8Array> {
    const result = await this._jsz.generateAsync({
      type: "uint8array",
      compression: "DEFLATE",
      compressionOptions: {
        level: 9,
      },
    });

    return result;
  }

  async generateCompressedBase64Async(): Promise<string> {
    const result = await this._jsz.generateAsync({
      type: "base64",
      compression: "DEFLATE",
      compressionOptions: {
        level: 9,
      },
    });

    return result;
  }

  async generateCompressedUint8ArrayAsync(): Promise<Uint8Array> {
    const result = await this._jsz.generateAsync({
      type: "uint8array",
      compression: "DEFLATE",
      compressionOptions: {
        level: 9,
      },
    });

    return result;
  }

  async generateBlobAsync(): Promise<any> {
    let type = "blob";

    if (CreatorToolsHost.isLocalNode) {
      type = "nodebuffer";
    }

    const result = await this._jsz.generateAsync({ type: type as any });

    return result;
  }

  async getAvailable() {
    this.available = true;

    return this.available;
  }
}

interface IZipEntryStream {
  on(event: "data", callback: (chunk: Uint8Array) => void): IZipEntryStream;
  on(event: "error", callback: (error: Error) => void): IZipEntryStream;
  on(event: "end", callback: () => void): IZipEntryStream;
  pause(): IZipEntryStream;
  resume(): IZipEntryStream;
}

function joinChunks(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1 && chunks[0].length === length) {
    return chunks[0];
  }

  const result = new Uint8Array(length);
  let offset = 0;

  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }

  return result;
}
