// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Shared storage traversal, serialization, and container access.
 * getFileStorageFolder returns reportable errors for embedded-container validation; Project promotes them
 * to failures for explicit package input. Persistent hosts reuse IFile and parsed-container caches, so
 * cached unprocessable containers must be checked just like newly loaded ones, never accepted as usable roots.
 */

import IFolder from "./IFolder";
import IFile, { FileUpdateType } from "./IFile";
import DifferenceSet from "./DifferenceSet";
import { FolderDifferenceType } from "./IFolderDifference";
import { FileDifferenceType } from "./IFileDifference";
import Utilities from "../core/Utilities";
import ZipStorage from "./ZipStorage";
import Log from "../core/Log";
import IStorage, { StorageErrorStatus } from "./IStorage";
import Storage from "./Storage";
import { BasicValidators } from "./BasicValidators";
import IVersionContent from "./IVersionContent";
import JsonUtilities from "../core/JsonUtilities";
import SecurityUtilities from "../core/SecurityUtilities";
export const MaxShareableContentStringLength = 65536;

export const VersionCoalescingTimeThresholdMs = 10000;
export const VersionCoalescingSizeThresholdBytes = 1024;
export const VersionCoalescingVersionsToConsider = 100;

/**
 * A deploy refused a name that can't be a folder name (StorageUtilities.ensureSafeDeployFolderName). Its message
 * names the content's name (escaped), not a local path, so a server can return it to whoever sent the content.
 */
export class UnsafeDeployNameError extends Error {
  readonly code = "UNSAFE_DEPLOY_NAME";
}

export const PackContainerFolderHints = [
  "bps",
  "rps",
  "content/resource_packs",
  "content/behavior_packs",
  "resource packs",
  "behavior packs",
  "behavior_packs",
  "resource_packs",
  "skin pack",
  "skin packs",
  "content/skin_packs",
  "content/world_templates",
  "world_template",
  "worlds",
  "world_templates",
];

export const PackFolderHints = [
  "behavior pack",
  "resource pack",
  "resource_pack",
  "behavior_pack",
  "skin_pack",
  "world",
  "world_template",
  "rp",
  "bp",
];

// part of security/reliability and defense in depth is to only allow our file functions to work with files from an allow list
// this list is also replicated in /public/preload.js
export const AllowedExtensionsSet = new Set([
  "js",
  "ts",
  "json",
  "md",
  "png",
  "css",
  "woff",
  "ttf",
  "woff2",
  "jpg",
  "gitignore",
  "jpeg",
  "gif",
  "lang",
  "fsb",
  "map",
  "yml",
  "ico",
  "ogg",
  "flac",
  "psd",
  "nojekyll",
  "mjs",
  "env",
  "wav",
  "tga",
  "old",
  "mc",
  "",
  "zip",
  "wlist",
  "brarchive",
  "nbt",
  "webm",
  "svg",
  "otf",
  "ttf",
  "bin",
  "obj",
  "pdn",
  "py",
  "hdr",
  "h",
  "fontdata",
  "mcstructure",
  "mcworld",
  "mcproject",
  "material",
  "vertex",
  "md",
  "geometry",
  "fragment",
  "map",
  "js.map",
  "mctemplate",
  "mcfunction",
  "mcaddon",
  "mcpack",
  "html",
  "dat",
  "dat_old",
  "txt",
  "ldb",
  "log",
  "in",
  "cmake",
]);

const IgnoreExtensionsSet = new Set(["ds_store", "brarchive"]);

const IgnoreFileNames = new Set(["thumbs.db", "desktop.ini"]);

const IgnoreFolders = [
  "__MACOSX",
  "credits",
  "shaders",
  "hbui",
  "ray_tracing",
  "node_modules",
  "test",
  "__brarchive",
  "metadata",
];

/** Behavior pack folders whose files can hold commands; see isIgnorableChildFolder. */
export const CommandContentFolders: ReadonlySet<string> = new Set([
  "functions",
  "entities",
  "items",
  "blocks",
  "animations",
  "animation_controllers",
  "dialogue",
]);

const _minecraftProjectFolderNames = [
  "behavior_packs",
  "resource_packs",
  "worlds",
  "world",
  "world_template",
  "skin_pack",
  "scripts",
  "content",
  "marketing art",
  "store art",
  "db",
  "texts",
  "animation_controllers",
  "blocks",
  "structures",
  "entities",
  "functions",
  "items",
  "dialogue",
  "animations",
  "entity",
  "materials",
  "models",
  "textures",
  "fogs",
  "materials",
  "particles",
  "ui",
];

export enum EncodingType {
  ByteBuffer,
  Utf8String,
}

export default class StorageUtilities {
  public static standardFolderDelimiter = "/";
  private static textEncoder = new TextEncoder();

  /**
   * Debug flag: When true, getJsonObjectWithComments will use regular JSON.parse
   * instead of comment-json to help isolate memory issues. Set via environment
   * variable MCT_BYPASS_COMMENT_JSON=1 or programmatically.
   */
  public static bypassCommentJson =
    typeof process !== "undefined" && process.env && process.env.MCT_BYPASS_COMMENT_JSON === "1";

  /**
   * Counter for tracking how many times comment-json parsing is invoked.
   * Useful for debugging memory issues.
   */
  public static commentJsonParseCount = 0;

  /**
   * Log every Nth comment-json parse call (0 = disabled)
   */
  public static commentJsonLogFrequency = 0;

  public static isUsableFile(path: string) {
    const extension = StorageUtilities.getTypeFromName(StorageUtilities.getLeafName(path));

    return AllowedExtensionsSet.has(extension);
  }

  public static canIgnoreFileName(fileName: string) {
    return IgnoreFileNames.has(fileName.toLowerCase());
  }

  public static canIgnoreFileExtension(extension: string) {
    return IgnoreExtensionsSet.has(extension);
  }

  public static isIgnorableFolder(folderName: string) {
    const folderNameLower = folderName.toLowerCase();
    return (
      (folderNameLower.startsWith(".") && folderNameLower !== ".mcp" && folderNameLower !== ".vscode") ||
      IgnoreFolders.includes(folderNameLower)
    );
  }

  /**
   * Whether listings, copies (syncFolderTo) and project inference (FolderBase.canIgnore) should
   * leave out this child folder. Inside a behavior pack's command content folders (functions/,
   * entities/, animations/, ...), and for subpacks/<name>/, only dot folders, node_modules and
   * __MACOSX are left out: Minecraft loads functions/test/ and the like, and
   * EngineVersionCommandGuard must see the commands in them.
   */
  public static isIgnorableChildFolder(parentFolder: IFolder, folderName: string) {
    if (!StorageUtilities.isIgnorableFolder(folderName)) {
      return false;
    }

    const folderNameLower = folderName.toLowerCase();

    if (folderNameLower.startsWith(".") || folderNameLower === "node_modules" || folderNameLower === "__macosx") {
      return true;
    }

    if (parentFolder.name.toLowerCase() === "subpacks") {
      return false;
    }

    for (let ancestor: IFolder | null = parentFolder; ancestor; ancestor = ancestor.parentFolder) {
      if (CommandContentFolders.has(ancestor.name.toLowerCase())) {
        return false;
      }
    }

    return true;
  }

  public static getSerializationOfChangeList(versionContentList: IVersionContent[]) {
    let str = "";

    for (const versionContent of versionContentList) {
      str += "|" + versionContent.file.extendedPath + "\n";
    }

    return str;
  }

  public static getEncodingByFileName(name: string): EncodingType {
    const fileType = this.getTypeFromName(name);
    const nameLow = name.toLowerCase();

    switch (fileType) {
      case "mcstructure":
      case "zip":
      case "dat":
      case "dat_old":
      case "ldb":
      case "ico":
      case "tga":
      case "hdr":
      case "ogg":
      case "flac":
      case "wav":
      case "gif":
      case "jpeg":
      case "jpg":
      case "png":
      case "psd":
      case "mp3":
      case "fsb":
      case "woff":
      case "woff2":
      case "ttf":
      case "pdb":
      case "exe":
      case "nbt":
      case "mcworld":
      case "mcproject":
      case "mctemplate":
      case "mcpack":
      case "mcaddon":
      case "brarchive":
        return EncodingType.ByteBuffer;
    }

    if (fileType === "" && nameLow.startsWith("manifest-")) {
      return EncodingType.ByteBuffer;
    }

    // LevelDB CURRENT file (no extension)
    if (fileType === "" && nameLow === "current") {
      return EncodingType.ByteBuffer;
    }

    // LevelDB LOG file (no extension, write-ahead log)
    if (fileType === "" && (nameLow === "log" || nameLow === "lock")) {
      return EncodingType.ByteBuffer;
    }

    // Linux executables (no extension)
    if (fileType === "" && nameLow === "bedrock_server") {
      return EncodingType.ByteBuffer;
    }

    // LevelDB LOG.old file
    if (nameLow === "log.old") {
      return EncodingType.ByteBuffer;
    }

    // LevelDB LOG files (e.g., 000003.log) - all .log files in LevelDB are binary
    if (fileType === "log") {
      return EncodingType.ByteBuffer;
    }

    return EncodingType.Utf8String;
  }

  public static absolutize(path: string) {
    if (!path.startsWith(StorageUtilities.standardFolderDelimiter)) {
      path = StorageUtilities.standardFolderDelimiter + path;
    }

    return path;
  }

  public static stripExtension(path: string) {
    const lastPeriodEnd = path.lastIndexOf(".");

    if (lastPeriodEnd >= 0) {
      path = path.substring(0, lastPeriodEnd);
    }

    return path;
  }

  public static getUniqueChildFolderName(name: string, folder: IFolder) {
    let num = 1;
    let nameCand = name;
    let isUnique = false;

    while (!isUnique) {
      isUnique = true;
      for (const childFolderName in folder.folders) {
        if (StorageUtilities.canonicalizeName(childFolderName) === StorageUtilities.canonicalizeName(nameCand)) {
          isUnique = false;
        }
      }

      if (!isUnique) {
        nameCand = name + " " + num;
        num++;
      }
    }

    return nameCand;
  }

  public static ensureEndsDelimited(path: string) {
    if (!path.endsWith(StorageUtilities.standardFolderDelimiter)) {
      path = path + StorageUtilities.standardFolderDelimiter;
    }

    if (path.startsWith("." + StorageUtilities.standardFolderDelimiter)) {
      path = path.substring(1);
    } else if (!path.startsWith(StorageUtilities.standardFolderDelimiter)) {
      path = StorageUtilities.standardFolderDelimiter + path;
    }

    return path;
  }

  public static ensureEndsWithDelimiter(path: string) {
    if (!path.endsWith(StorageUtilities.standardFolderDelimiter)) {
      path = path + StorageUtilities.standardFolderDelimiter;
    }

    return path;
  }

  /***
   * returns true if IFile argument is a .json file
   */
  public static isJsonFile(file?: IFile | null): file is IFile {
    return !!file && file.fullPath.endsWith(".json");
  }

  /***
   * Checks binary file contents for a UTF8 Byte Order Mark
   *
   * falsey contents will return false
   */
  public static hasUTF8ByteOrderMark(bytes?: Uint8Array | null) {
    if (!bytes) {
      return false;
    }

    return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  }

  /***
   * Normalizes file contents by converting non-binary contents into binary
   *
   * falsey content will return as null
   */
  public static getContentsAsBinary(file: IFile): Uint8Array | null {
    if (!file || !file.content) return null;
    if (typeof file.content === "string") {
      return StorageUtilities.textEncoder.encode(file.content);
    }

    return file.content as Uint8Array;
  }

  public static ensureStartsWithDelimiter(path: string) {
    if (!path.startsWith(StorageUtilities.standardFolderDelimiter)) {
      path = StorageUtilities.standardFolderDelimiter + path;
    }

    return path;
  }

  public static ensureNotStartsWithDelimiter(path: string) {
    if (path.startsWith(StorageUtilities.standardFolderDelimiter)) {
      path = path.substring(1);
    }

    return path;
  }

  public static getRootAndFocusPathFromInputPath(path: string) {
    path = StorageUtilities.canonicalizePath(path);

    let pathSegs = path.split("/");

    let i = pathSegs.length - 1;
    let splitPoint = i;

    // subtract out the file part of the path
    if (pathSegs[i].indexOf(".") >= 0) {
      i--;
      splitPoint = i;
    }

    for (; i >= 1; i--) {
      const seg = pathSegs[i];

      if (seg === "static-assets" && i > 2) {
        splitPoint = i - 2;
        break;
      }

      if (PackContainerFolderHints.includes(seg)) {
        splitPoint = i;
        break;
      }
    }

    let basePath = pathSegs.slice(0, splitPoint).join("/").trim();

    if (!basePath.endsWith("/")) {
      basePath += "/";
    }

    let focusPath: string | undefined = pathSegs.slice(splitPoint).join("/").trim();

    if (focusPath.length > 2) {
      if (!focusPath.startsWith("/")) {
        focusPath = "/" + focusPath;
      }
    } else {
      focusPath = undefined;
    }

    return {
      basePath: basePath,
      focusPath: focusPath,
    };
  }

  public static joinPath(pathA: string, pathB: string) {
    let fullPath = pathA;

    if (!fullPath.endsWith(StorageUtilities.standardFolderDelimiter)) {
      fullPath += StorageUtilities.standardFolderDelimiter;
    }

    if (pathB.startsWith("/")) {
      fullPath += pathB.substring(1, pathB.length);
    } else {
      fullPath += pathB;
    }

    return fullPath;
  }

  static getMimeTypeFromName(name: string): string {
    switch (StorageUtilities.getTypeFromName(name)) {
      case "js":
        return "application/javascript";

      case "ts":
        return "application/typescript";

      case "json":
        return "application/json";

      case "mcworld":
      case "mctemplate":
      case "mcproject":
      case "mcaddon":
      case "mcpack":
      case "zip":
        return "application/zip";

      case "mcstucture":
      case "hdr":
      case "fsb":
        return "application/octet-stream";

      case "mcfunction":
      case "material":
      case "env":
      case "lang":
        return "text/plain";

      case "wav":
        return "audio/wav";

      case "mp3":
        return "audio/mp3";
      case "ogg":
        return "audio/ogg";
      case "flac":
        return "audio/flac";

      case "psd":
        return "image/vnd.adobe.photoshop";

      case "jpg":
      case "jpeg":
        return "image/jpeg";

      case "png":
        return "image/png";

      case "gif":
        return "image/gif";

      case "webp":
        return "image/webp";

      case "svg":
        return "image/svg+xml";

      case "bmp":
        return "image/bmp";

      case "ico":
        return "image/x-icon";

      case "tiff":
      case "tga":
        return "image/tiff";

      case "md":
        return "text/markdown";

      case "html":
      case "htm":
        return "text/html";

      case "css":
        return "text/css";

      case "xml":
        return "application/xml";

      case "yaml":
      case "yml":
        return "application/yaml";

      default:
        return "application/octet-stream";
    }
  }

  static getMimeType(file: IFile): string {
    return StorageUtilities.getMimeTypeFromName(file.name);
  }

  static isImageMimeType(mimeType: string): boolean {
    return mimeType.startsWith("image/");
  }

  public static getContentAsString(file: IFile) {
    if (typeof file.content === "string") {
      return file.content;
    } else if (file.content instanceof Uint8Array) {
      return "data:" + StorageUtilities.getMimeType(file) + ";base64," + Utilities.uint8ArrayToBase64(file.content);
    }

    return undefined;
  }

  public static sortChangeList(changeList: IVersionContent[]) {
    changeList.sort((a: IVersionContent, b: IVersionContent) => {
      if (!a.versionTime && !b.versionTime) {
        return 0;
      }

      if (!a.versionTime) {
        return -1;
      }
      if (!b.versionTime) {
        return 1;
      }

      return a.versionTime.getTime() - b.versionTime.getTime();
    });
  }

  // We don't want a new version every time the user hits a key stroke, so, look to see if it makes sense to
  // remove "trivial" versions compared to the latest update
  public static coalesceVersions(versionList: IVersionContent[]) {
    const latestUpdate = versionList[versionList.length - 1];
    let removingVersion = false;

    if (!latestUpdate.versionTime || !latestUpdate.content) {
      return versionList;
    }

    let latestVersionTime = latestUpdate.versionTime.getTime();
    let latestVersionSize = latestUpdate.content.length;

    const contentUpdatesToRemove: { [key: string]: boolean } = {};
    const firstInstanceOfFile: { [key: string]: string } = {};

    if (versionList.length >= 2) {
      // get to the first instance of a particular file we're going to deal with
      for (
        let i = versionList.length - 2;
        i >= Math.max(0, versionList.length - VersionCoalescingVersionsToConsider);
        i--
      ) {
        const current = versionList[i];
        if (current && current.file) {
          firstInstanceOfFile[current.file.extendedPath] = current.id;
        }
      }

      // moving backwards over the version list - considering a max set of VersionCoalescingVersionsToConsider,
      // coalesce versions that are semantically similar enough to the latest version by essentially removing minor
      // from the version list
      // note that we are only considering coalescing into the latest version (lastestUpdate)
      for (
        let i = versionList.length - 2;
        i >= Math.max(0, versionList.length - VersionCoalescingVersionsToConsider);
        i--
      ) {
        const current = versionList[i];

        if (current.file === latestUpdate.file) {
          // is this change "minor" compared to the latest version
          if (
            firstInstanceOfFile[current.file.extendedPath] !== current.id &&
            current.versionTime &&
            latestVersionTime - current.versionTime.getTime() < VersionCoalescingTimeThresholdMs &&
            current.content &&
            Math.abs(latestVersionSize - current.content.length) < VersionCoalescingSizeThresholdBytes
          ) {
            contentUpdatesToRemove[current.id] = true;
            removingVersion = true;
            if (
              !latestUpdate.startVersionTime ||
              current.versionTime.getTime() < latestUpdate.startVersionTime.getTime()
            ) {
              latestUpdate.startVersionTime = current.versionTime;
            }
          }
        }
      }
    }

    if (!removingVersion) {
      return versionList;
    }

    const newList: IVersionContent[] = [];
    let previousMajorUpdate: IVersionContent | undefined = undefined;

    for (const version of versionList) {
      if (!contentUpdatesToRemove[version.id]) {
        newList.push(version);

        if (version.file === latestUpdate.file) {
          if (previousMajorUpdate !== undefined) {
            if (previousMajorUpdate.content && version.content) {
              const byteDiff = version.content.length - previousMajorUpdate.content.length;

              if (byteDiff > 0) {
                version.description = "+" + byteDiff;
              } else if (byteDiff < 0) {
                version.description = "-" + Math.abs(byteDiff);
              }
            }
          }
          previousMajorUpdate = version;
        }
      }
    }

    // remove trivial versions from the per-file list too
    const newPerFileList: IVersionContent[] = [];

    for (const version of latestUpdate.file.priorVersions) {
      if (!contentUpdatesToRemove[version.id]) {
        newPerFileList.push(version);
      }
    }

    latestUpdate.file.priorVersions = newPerFileList;

    return newList;
  }

  public static getAvailableFolderName(folder: IFolder) {
    // if we're inside of an MCPack or zip, the folder is "/" but the name of the mcpack file potentially
    // provides hints, so scoop out the name of the parent zip. For an archive inside another archive the
    // extended path holds the whole chain ("/outer.mcaddon#/inner.mcpack#/"), so the innermost archive is
    // the one before the last "#".
    let basePathName = StorageUtilities.canonicalizeName(folder.name);

    if ((basePathName === "/" || basePathName === "") && folder.extendedPath.length > 1) {
      let hashIndex = folder.extendedPath.lastIndexOf("#");

      if (hashIndex > 0) {
        basePathName = folder.extendedPath.substring(0, hashIndex);

        let lastPeriod = basePathName.lastIndexOf(".");

        if (lastPeriod > 0) {
          basePathName = basePathName.substring(0, lastPeriod);
        }
        let lastSlash = basePathName.lastIndexOf("/");

        if (lastSlash >= 0 && lastSlash < basePathName.length - 1) {
          basePathName = basePathName.substring(lastSlash + 1);
        }
      }
    }

    return basePathName;
  }

  /**
   * Returns `name` when a deploy can use it as the name of a folder it writes, and throws an UnsafeDeployNameError
   * otherwise. These names come from content (a pack's folder or archive name, the files and folders in an
   * upload's packs folders), and getAvailableFolderName and canonicalizeName trim them, so a pack folder named
   * " .. " passes a ZIP's path checks and still becomes "..", the folder above the packs folder. `what` names the
   * pack or project, for the error.
   */
  public static ensureSafeDeployFolderName(name: string, what: string): string {
    if (!SecurityUtilities.isSafePathSegment(name)) {
      // The name is content's, so it's shortened, and control characters are escaped for terminals.
      const shown = Utilities.escapeControlCharacters(name.length > 80 ? name.substring(0, 80) + "..." : name);

      throw new UnsafeDeployNameError(
        `Can't deploy ${what}: "${shown}" can't be used as a file or folder name. A name can't be "." or "..", ` +
          'contain / \\ : < > " | ? * or control characters, end with a dot or a space, be longer than 255 bytes, ' +
          "or be a name Windows reserves, such as CON or NUL. Rename the folder or file it comes from, and deploy again."
      );
    }

    return name;
  }

  /**
   * The name of the folder a pack deploys to, from the name of the pack's folder or archive
   * (getAvailableFolderName). "" means the pack has no name of its own (it's the root of an upload), and it
   * deploys into the packs folder itself, as it always has. Throws for any other name that isn't one safe
   * folder name (ensureSafeDeployFolderName), including a folder whose name is only spaces.
   */
  public static getDeployPackFolderName(packFolder: IFolder, what: string): string {
    const name = StorageUtilities.getAvailableFolderName(packFolder);

    if (name === "" && !packFolder.parentFolder) {
      return name;
    }

    return StorageUtilities.ensureSafeDeployFolderName(name === "" ? packFolder.name : name, what);
  }

  public static async getFileStorageFolder(file: IFile): Promise<IFolder | undefined | string> {
    let zipStorage: IStorage | null | undefined = file.fileContainerStorage;
    const hadCachedStorage = !!zipStorage;

    if (!zipStorage) {
      // ZipStorage.loadFromUint8Array throws on unreadable archives (its
      // upload callers need the typed error); here an unreadable container is
      // a reportable state, not a fatal one — validators surface it and
      // inference skips the file.
      try {
        zipStorage = await ZipStorage.loadFromFile(file);
      } catch (e: any) {
        file.errorStateMessage = e.message ? e.message : e.toString();
        return file.errorStateMessage;
      }

      if (!zipStorage) {
        return undefined;
      }
    }

    if (zipStorage.errorStatus === StorageErrorStatus.unprocessable) {
      file.errorStateMessage = zipStorage.errorMessage;
      return file.errorStateMessage;
    }

    if (!hadCachedStorage) {
      file.fileContainerStorage = zipStorage;
      file.fileContainerStorage.storagePath = StorageUtilities.getContainerStoragePath(file);
    }

    file.errorStateMessage = undefined;
    return zipStorage.rootFolder;
  }

  /**
   * The storage path to give the storage that holds a container file's contents (.zip, .mcpack,
   * .mcaddon, ...): the path of the storage that holds the file, plus the file's path in that
   * storage, plus "#". For an archive inside another archive this keeps the whole chain
   * ("/outer.mcaddon#/inner.mcpack#"), so folders inside it get extended paths that match the
   * project paths inference gives their items. Built from storage-relative paths, not from the
   * file's extendedPath: files on disk report absolute OS paths there.
   */
  public static getContainerStoragePath(file: IFile) {
    return (file.parentFolder.storage.storagePath ?? "") + file.storageRelativePath + "#";
  }

  /**
   * Splits a project path at the archives (.zip, .mcpack, .mcaddon, ...) that hold it. Items inside
   * an archive have paths like "/demo.mcaddon#/demo_bp.mcpack#/manifest.json", which splits into
   * ["/demo.mcaddon", "/demo_bp.mcpack", "/manifest.json"]: the first part is relative to the
   * project, and each later part to the archive before it. A "#" that doesn't follow an archive
   * name is part of a folder or file name, so a path outside any archive comes back as one part.
   */
  public static getContainerPathParts(path: string): string[] {
    const parts: string[] = [];
    let partStart = 0;
    let boundary = path.indexOf("#/");

    while (boundary >= 0) {
      const candidate = path.substring(partStart, boundary);

      if (StorageUtilities.isContainerFile(candidate)) {
        parts.push(candidate);
        partStart = boundary + 1;
      }

      boundary = path.indexOf("#/", boundary + 2);
    }

    parts.push(path.substring(partStart));

    return parts;
  }

  public static getContaineredFileLeafPath(path: string | null | undefined) {
    if (!path) {
      return;
    }
    const lastHash = path.lastIndexOf("#");

    if (lastHash >= 0) {
      path = path.substring(lastHash + 1);
    }

    return path;
  }

  public static isMinecraftInternalFolder(folder: IFolder) {
    const nameCanon = folder.name.toLowerCase();

    return _minecraftProjectFolderNames.includes(nameCanon);
  }

  public static isContainerFile(path: string) {
    const extension = StorageUtilities.getTypeFromName(path);

    if (
      extension === "zip" ||
      extension === "mcworld" ||
      extension === "mcproject" ||
      extension === "mctemplate" ||
      extension === "mcpack" ||
      extension === "mcaddon"
    ) {
      return true;
    }

    return false;
  }

  public static isFileStorageItem(file: IFile) {
    return this.isContainerFile(file.name);
  }

  public static canonicalizeName(name: string): string {
    name = name.trim(); //.toLowerCase();

    if (name.startsWith("/") || name.startsWith("\\")) {
      name = name.substring(1, name.length);
    }

    if (name.endsWith("/") || name.endsWith("\\")) {
      name = name.substring(0, name.length - 1);
    }

    // constructor is a keyword that will cause array existence checks to fail in interesting ways
    if (name === "constructor") {
      name = "__constructor";
    }

    name = name.replace(/%20/g, " ");
    name = name.replace(/%28/g, "(");
    name = name.replace(/%29/g, ")");

    if (!Utilities.isUsableAsObjectKey(name)) {
      name = "named_" + name;
    }

    return name;
  }

  public static isPathEqual(pathA: string, pathB: string) {
    return StorageUtilities.canonicalizePath(pathA) === StorageUtilities.canonicalizePath(pathB);
  }

  public static canonicalizePath(path: string): string {
    path = path.trim(); //  .toLowerCase();
    path = path.replace(/\\/g, "/");
    path = path.replace(/%20/g, " ");
    path = path.replace(/%28/g, "(");
    path = path.replace(/%29/g, ")");

    return path;
  }

  public static canonicalizePathAsFileName(path: string): string {
    let result = path.trim().toLowerCase();

    path = path.replace(/%20/g, " ");
    path = path.replace(/%28/g, "(");
    path = path.replace(/%29/g, ")");

    result = result.replace(/:/g, "_");
    result = result.replace(/\//g, "-");
    result = result.replace(/\\/g, "-");
    result = result.replace(/%/g, "-");
    result = result.replace(/--/g, "-");
    result = result.replace(/--/g, "-");

    result = result.replace(/\?/g, "-");
    result = result.replace(/\|/g, "-");

    return result;
  }

  public static ensureFileNameIsSafe(path: string): string {
    let result = path.trim().toLowerCase();

    path = path.replace(/%20/g, " ");
    path = path.replace(/%28/g, "(");
    path = path.replace(/%29/g, ")");

    result = result.replace(/:/g, "_");
    result = result.replace(/\//g, "-");
    result = result.replace(/\\/g, "-");
    result = result.replace(/%/g, "-");
    result = result.replace(/--/g, "-");
    result = result.replace(/`/g, "-");
    result = result.replace(/'/g, "-");
    result = result.replace(/–/g, "-");

    return result;
  }

  public static hasPathSeparator(path: string): boolean {
    if (!path) {
      return false;
    }
    let lastSlash = path.lastIndexOf("/", path.length - 1);

    if (lastSlash >= 0) {
      return true;
    }

    lastSlash = path.lastIndexOf("\\", path.length - 1);

    if (lastSlash >= 0) {
      return true;
    }

    return false;
  }

  public static getLeafName(path: string): string {
    let name = path;

    if (name.endsWith("/")) {
      name = name.substring(0, name.length - 1);
    }

    if (name.endsWith("\\")) {
      name = name.substring(0, name.length - 1);
    }

    let lastSlash = name.lastIndexOf("/", path.length - 1);

    if (lastSlash >= 0) {
      name = name.substring(lastSlash + 1, name.length);
    }

    lastSlash = name.lastIndexOf("\\", name.length - 1);

    if (lastSlash >= 0) {
      name = name.substring(lastSlash + 1, name.length);
    }

    return name;
  }

  public static getFolderPath(path: string): string {
    let lastSlash = path.lastIndexOf("/", path.length - 1);

    if (lastSlash >= 0 && lastSlash < path.length - 1) {
      path = path.substring(0, lastSlash + 1);
    } else {
      lastSlash = path.lastIndexOf("\\", path.length - 1);

      if (lastSlash >= 0 && lastSlash < path.length - 1) {
        path = path.substring(0, lastSlash + 1);
      }
    }

    return path;
  }

  public static getParentFolderNameFromPath(path: string): string | undefined {
    let lastSlash = path.lastIndexOf("/", path.length - 1);

    if (lastSlash >= 0 && lastSlash < path.length - 1) {
      const nextLastSlash = path.lastIndexOf("/", lastSlash - 1);

      return path.substring(nextLastSlash + 1, lastSlash);
    } else {
      lastSlash = path.lastIndexOf("\\", path.length - 1);

      if (lastSlash >= 0 && lastSlash < path.length - 1) {
        const nextLastSlash = path.lastIndexOf("/", lastSlash - 1);

        return path.substring(nextLastSlash + 1, lastSlash);
      }
    }

    return undefined;
  }

  public static removeContainerExtension(name: string): string {
    let nameW = name.trim();

    if (nameW.endsWith(".zip")) {
      nameW = nameW.substring(0, nameW.length - 4);
    }
    return nameW;
  }

  // returns path relative to folder, with the file extension removed, as is commonly used in Minecraft resource references
  /**
   * Returns the lowercased, extensionless path of a file relative to a pack root, as content
   * references it (for example "textures/entity/pig"). A subpack overlays its parent pack, so a file
   * in subpacks/<name>/ resolves at the same path as the pack root copy it overrides, and content in
   * a subpack can reference files at the parent pack root. Only one subpack is active at a time,
   * so content in a subpack can't resolve files in a sibling subpack.
   */
  public static getBaseRelativePath(file: IFile, folder: IFolder): string | undefined {
    let relativePath = file.getFolderRelativePath(folder);
    let fromSubpack = false;

    if (relativePath === undefined) {
      const parent = folder.parentFolder;

      if (parent && parent.name.toLowerCase() === "subpacks" && parent.parentFolder) {
        relativePath = file.getFolderRelativePath(parent.parentFolder);
        fromSubpack = true;
      }

      if (relativePath === undefined) {
        return undefined;
      }
    }

    if (relativePath) {
      relativePath = StorageUtilities.getBaseFromName(relativePath).toLowerCase();

      relativePath = StorageUtilities.ensureNotStartsWithDelimiter(relativePath);

      if (relativePath.startsWith("subpacks/")) {
        // Starting from a subpack, its own files resolved above, so a subpacks/ path here is a sibling's.
        if (fromSubpack) {
          return undefined;
        }

        relativePath = relativePath.replace(/^subpacks\/[^/]+\//, "");
      }
    }

    return relativePath;
  }

  /**
   * Whether a file is part of the project: saved in storage, or holding unsaved content (for
   * example an image generated by an editor before the project is saved). A clean file with no
   * content that isn't in storage is a stale placeholder, such as a path from saved project data
   * whose file was since deleted.
   */
  public static async isFileAvailable(file: IFile): Promise<boolean> {
    if (file.needsSave && file.content !== null && file.content !== undefined) {
      return true;
    }

    return await file.exists();
  }

  /**
   * Every path, relative to `folder`, by which content in that folder can reference an item's
   * files (see getBaseRelativePath). Subpack copies of one path are folded into a single item whose
   * primaryFile may belong to a sibling subpack, so the item's other existing files are used too.
   * primaryFile counts even if it was deleted; other files must be available (see isFileAvailable),
   * because an item whose copies
   * are all in subpacks still has a placeholder default file at the pack path.
   */
  public static async getItemBaseRelativePaths(
    item: { primaryFile: IFile | null; ensureAllFiles(): Promise<IFile[]> },
    folder: IFolder
  ): Promise<string[]> {
    const paths: string[] = [];

    for (const file of await item.ensureAllFiles()) {
      if (file !== item.primaryFile && !(await StorageUtilities.isFileAvailable(file))) {
        continue;
      }

      const path = StorageUtilities.getBaseRelativePath(file, folder);

      if (path && !paths.includes(path)) {
        paths.push(path);
      }
    }

    return paths;
  }

  /**
   * Resolves which candidate items satisfy each referenced pack-relative path, following subpack
   * overlay rules. `getPath` maps a candidate's file to the path form used in `paths` (typically
   * getBaseRelativePath() plus any canonicalization), so a subpack copy and the pack-root copy it
   * overrides share a path.
   *
   * - Lookup rooted at a pack: every copy applies, because the referencing content stays active
   *   whichever subpack is selected. The root copy and each subpack override are all matches.
   * - Lookup rooted at a subpack: only that subpack is active, so its own copy wins and the parent
   *   pack's copy is used only when it has none. Sibling subpacks never resolve (getPath returns
   *   undefined for them).
   *
   * Every file of a candidate (default and variants) is considered, because subpack copies of one
   * path are folded into a single item whose primaryFile may belong to a sibling subpack. Stale
   * placeholder files (see isFileAvailable) never match.
   *
   * Results don't depend on the order of `items`. `unmatched` keeps the order of `paths`.
   */
  public static async resolvePackPathCandidates<
    T extends { ensureAllFiles(): Promise<IFile[]>; loadContent(): Promise<any> },
  >(
    items: T[],
    folder: IFolder,
    paths: string[],
    getPath: (file: IFile) => string | undefined
  ): Promise<{ matches: T[]; unmatched: string[] }> {
    const wanted = new Set(paths);
    const fromSubpack = folder.parentFolder?.name.toLowerCase() === "subpacks";
    const ownByPath = new Map<string, Set<T>>();
    const overlayByPath = new Map<string, Set<T>>();

    for (const item of items) {
      let files = await item.ensureAllFiles();

      if (files.length === 0) {
        await item.loadContent();
        files = await item.ensureAllFiles();
      }

      for (const file of files) {
        const path = getPath(file);

        // Existence is checked only for matching files, to keep this cheap for large packs.
        if (!path || !wanted.has(path) || !(await StorageUtilities.isFileAvailable(file))) {
          continue;
        }

        const relativeToFolder = file.getFolderRelativePath(folder);
        const isOwn =
          relativeToFolder !== undefined &&
          !StorageUtilities.ensureNotStartsWithDelimiter(relativeToFolder).toLowerCase().startsWith("subpacks/");
        const target = isOwn ? ownByPath : overlayByPath;
        const set = target.get(path);

        if (set) {
          set.add(item);
        } else {
          target.set(path, new Set([item]));
        }
      }
    }

    const matches: T[] = [];
    const unmatched: string[] = [];

    for (const path of paths) {
      const own = [...(ownByPath.get(path) ?? [])];
      const overlay = [...(overlayByPath.get(path) ?? [])];
      const applicable = fromSubpack ? (own.length > 0 ? own : overlay) : own.concat(overlay);

      if (applicable.length === 0) {
        unmatched.push(path);
      }

      for (const candidate of applicable) {
        if (!matches.includes(candidate)) {
          matches.push(candidate);
        }
      }
    }

    return { matches, unmatched };
  }

  public static getBaseFromName(name: string): string {
    const nameW = name.trim();

    const lastPeriod = nameW.lastIndexOf(".");

    if (lastPeriod < 0) {
      return nameW;
    }

    return nameW.substring(0, lastPeriod);
  }

  public static convertFolderPlaceholders(path: string) {
    return this.convertFolderPlaceholdersPartial(path, 0);
  }

  public static convertFolderPlaceholdersPartial(path: string, startIndex?: number) {
    if (startIndex === undefined) {
      startIndex = 4; // default is to ignore the <pt_ at the start.
    }

    let pathTokenStart = path.indexOf("<pt_", startIndex);

    while (pathTokenStart >= startIndex) {
      let pathTokenEnd = path.indexOf(">", pathTokenStart + 4);

      if (pathTokenEnd > pathTokenStart) {
        path =
          path.substring(0, pathTokenStart) +
          path.substring(pathTokenStart + 4, pathTokenEnd) +
          path.substring(pathTokenEnd + 1);

        pathTokenStart = path.indexOf("<pt_", pathTokenStart);
      } else {
        pathTokenStart = path.indexOf("<pt_", pathTokenStart + 1);
      }
    }

    return path;
  }

  /**
   * Well-known path token prefixes used in Electron for folder abstraction.
   * Maps the token prefix (e.g., "DOCP") to a user-friendly display name.
   */
  private static readonly _friendlyTokenNames: { [token: string]: string } = {
    DOCP: "documents",
    BDRK: "Minecraft",
    BDPV: "Minecraft Preview",
    EDUR: "Minecraft Education",
    EDUP: "Minecraft Education Preview",
    MCPE: "Minecraft PE",
  };

  /**
   * Strips the trailing random suffix (dash + 6 lowercase chars) that is appended
   * to Electron path tokens for uniqueness. For example, "base-packs-4kp0sp" becomes "base-packs".
   */
  private static _stripTokenSuffix(tokenContent: string): string {
    const lastDash = tokenContent.lastIndexOf("-");

    if (lastDash >= 1 && lastDash === tokenContent.length - 7) {
      // Verify the suffix is all lowercase alphanumeric (the random ID format)
      const suffix = tokenContent.substring(lastDash + 1);
      if (/^[a-z0-9]{6}$/.test(suffix)) {
        return tokenContent.substring(0, lastDash);
      }
    }

    return tokenContent;
  }

  /**
   * Converts a path or name containing Electron folder tokens into a user-friendly
   * display string. Handles both `<pt_name-random>` project tokens (stripping the
   * `<pt_>` wrapper and random suffix) and well-known tokens like `<DOCP>`, `<BDRK>`, etc.
   *
   * Examples:
   *   "<pt_base-packs-4kp0sp>" -> "base-packs"
   *   "<DOCP>" -> "documents"
   *   "<DOCP>/my-project/" -> "documents/my-project/"
   *   "Opening <pt_my-addon-ab12cd>..." -> "Opening my-addon..."
   */
  public static getFriendlyDisplayName(path: string): string {
    // First, replace well-known tokens like <DOCP>, <BDRK>, etc.
    for (const token in this._friendlyTokenNames) {
      const tokenTag = "<" + token + ">";
      while (path.indexOf(tokenTag) >= 0) {
        path = path.replace(tokenTag, this._friendlyTokenNames[token]);
      }
    }

    // Then, replace <pt_...> tokens, stripping the random suffix
    let ptStart = path.indexOf("<pt_");
    while (ptStart >= 0) {
      const ptEnd = path.indexOf(">", ptStart + 4);
      if (ptEnd > ptStart) {
        const tokenContent = path.substring(ptStart + 4, ptEnd);
        const friendlyName = this._stripTokenSuffix(tokenContent);
        path = path.substring(0, ptStart) + friendlyName + path.substring(ptEnd + 1);
        ptStart = path.indexOf("<pt_", ptStart);
      } else {
        ptStart = path.indexOf("<pt_", ptStart + 1);
      }
    }

    return path;
  }

  public static getCoreBaseFromName(name: string): string {
    const nameW = name.trim();

    let firstPeriod = nameW.indexOf(".");

    if (firstPeriod < 0) {
      return name;
    }

    return nameW.substring(0, firstPeriod);
  }

  public static getTypeFromName(name: string): string {
    const nameW = name.trim().toLowerCase();

    const lastPeriod = nameW.lastIndexOf(".");

    if (lastPeriod < 0) {
      return "";
    }

    return nameW.substring(lastPeriod + 1, nameW.length);
  }

  public static async folderContentsEqual(
    folderA: IFolder | undefined,
    folderB: IFolder | undefined,
    excludingFilesOrFolders?: string[],
    whitespaceAgnostic?: boolean,
    ignoreAttributes?: string[],
    volatilePatterns?: Array<{ pattern: RegExp; replacement: string }>
  ): Promise<{ result: boolean; reason: string }> {
    if (folderA === undefined && folderB === undefined) {
      return { result: true, reason: "Both folders are undefined." };
    }

    if (folderA === undefined) {
      return { result: false, reason: "First folder is undefined." };
    }

    if (folderB === undefined) {
      return { result: false, reason: "Second folder is undefined." };
    }

    await folderA.load(false);
    await folderB.load(false);

    if (folderA.fileCount !== folderB.fileCount) {
      return {
        result: false,
        reason:
          "Folder '" +
          folderA.fullPath +
          "' has " +
          folderA.fileCount +
          " files; folder '" +
          folderB.fullPath +
          "' has " +
          folderB.fileCount +
          " files.",
      };
    }

    for (const fileName in folderA.files) {
      const fileA = folderA.files[fileName];
      const fileB = folderB.files[fileName];

      if (fileA === undefined) {
        return { result: false, reason: "Unexpected file '" + fileName + "' undefined." };
      }

      if (fileB === undefined) {
        return { result: false, reason: "File '" + fileName + "' does not exist in '" + folderB.fullPath + "'" };
      }

      let processFile = true;

      if (excludingFilesOrFolders) {
        if (excludingFilesOrFolders.includes(fileA.name)) {
          processFile = false;
        }

        for (const excludeExt of excludingFilesOrFolders) {
          if (fileA.name.toLowerCase().endsWith(excludeExt.toLowerCase())) {
            processFile = false;
            break;
          }
        }
      }

      if (processFile) {
        const result = await StorageUtilities.fileContentsEqual(
          fileA,
          fileB,
          whitespaceAgnostic,
          ignoreAttributes,
          volatilePatterns
        );

        if (!result) {
          return {
            result: false,
            reason:
              "File '" +
              fileA.fullPath +
              "' (size: " +
              fileA.content?.length +
              (fileA.isBinary ? "B" : "C") +
              ") contents does not match '" +
              fileB.fullPath +
              "' (size: " +
              fileB.content?.length +
              (fileB.isBinary ? "B" : "C") +
              ")",
          };
        }
      }
    }

    for (const folderName in folderA.folders) {
      const childFolderA = folderA.folders[folderName];
      const childFolderB = folderB.folders[folderName];

      if (childFolderA === undefined) {
        return { result: false, reason: "Unexpected folder undefined. " };
      }

      // Check if this folder should be excluded
      let excludeFolder = false;
      if (excludingFilesOrFolders) {
        if (excludingFilesOrFolders.includes(folderName)) {
          excludeFolder = true;
        }
      }

      if (excludeFolder) {
        continue;
      }

      if (childFolderB === undefined) {
        return { result: false, reason: "Folder '" + folderName + "' does not exist in '" + folderB.fullPath + "'" };
      }

      const result = await StorageUtilities.folderContentsEqual(
        childFolderA,
        childFolderB,
        excludingFilesOrFolders,
        whitespaceAgnostic,
        ignoreAttributes,
        volatilePatterns
      );

      if (!result.result) {
        return result;
      }
    }

    return { result: true, reason: "Folders are equal" };
  }

  public static async fileContentsEqual(
    fileA: IFile | undefined,
    fileB: IFile | undefined,
    whitespaceAgnostic?: boolean,
    ignoreAttributes?: string[],
    volatilePatterns?: Array<{ pattern: RegExp; replacement: string }>
  ) {
    if (fileA === undefined && fileB === undefined) {
      return true;
    }

    if (fileA === undefined) {
      return false;
    }

    if (fileB === undefined) {
      return false;
    }

    const fileAExists = await fileA.exists();

    if (!fileAExists) {
      return false;
    }

    const fileBExists = await fileB.exists();

    if (fileAExists && !fileBExists) {
      return false;
    }

    await fileA.loadContent(false);
    await fileB.loadContent(false);

    if (fileA.content === undefined && fileB.content === undefined) {
      return true;
    }

    const extA = StorageUtilities.getTypeFromName(fileA.name);
    const extB = StorageUtilities.getTypeFromName(fileB.name);

    let contentA = fileA.content;
    let contentB = fileB.content;

    if (contentA === null && contentB === null) {
      return true;
    }

    if (contentA === null || contentB === null) {
      return false;
    }

    if (extA === "json" && extB === "json" && typeof contentA === "string" && typeof contentB === "string") {
      return this.jsonContentsAreEqualIgnoreWhitespace(contentA, contentB, ignoreAttributes, volatilePatterns);
    } else if (whitespaceAgnostic) {
      return StorageUtilities.contentsAreEqualIgnoreWhitespace(contentA, contentB, volatilePatterns);
    }

    return StorageUtilities.contentsAreEqual(contentA, contentB);
  }

  public static jsonContentsAreEqualIgnoreWhitespace(
    contentA: string,
    contentB: string,
    ignoreAttributes?: string[],
    volatilePatterns?: Array<{ pattern: RegExp; replacement: string }>
  ) {
    try {
      let objA = JSON.parse(contentA);
      let objB = JSON.parse(contentB);

      if (ignoreAttributes && objA) {
        objA = StorageUtilities.removeAttributesFromObject(objA, ignoreAttributes);
      }

      if (ignoreAttributes && objB) {
        objB = StorageUtilities.removeAttributesFromObject(objB, ignoreAttributes);
      }

      // Apply volatile patterns to normalize dynamic content in strings
      if (volatilePatterns) {
        objA = StorageUtilities.applyVolatilePatternsToObject(objA, volatilePatterns);
        objB = StorageUtilities.applyVolatilePatternsToObject(objB, volatilePatterns);
      }

      return Utilities.consistentStringifyTrimmed(objA) === Utilities.consistentStringifyTrimmed(objB);
    } catch (e) {
      Log.debug("Error parsing JSON for comparison: " + e);
    }

    if (ignoreAttributes && typeof contentA === "string" && typeof contentB === "string") {
      for (const ignoreLine of ignoreAttributes) {
        contentA = Utilities.stripLinesContaining(contentA, '"' + ignoreLine + '":');
        contentB = Utilities.stripLinesContaining(contentB, "'" + ignoreLine + "':");
      }
    }

    // Apply volatile patterns to raw content as fallback
    if (volatilePatterns && typeof contentA === "string" && typeof contentB === "string") {
      for (const { pattern, replacement } of volatilePatterns) {
        contentA = contentA.replace(pattern, replacement);
        contentB = contentB.replace(pattern, replacement);
      }
    }

    contentA = this.stripWhitespace(contentA);
    contentB = this.stripWhitespace(contentB);

    return contentA === contentB;
  }

  /**
   * Recursively applies volatile patterns to normalize dynamic content within string values
   * @param obj The object to process
   * @param patterns Array of regex patterns and their replacements
   * @returns A new object with patterns applied to string values
   */
  public static applyVolatilePatternsToObject(
    obj: any,
    patterns: Array<{ pattern: RegExp; replacement: string }>
  ): any {
    if (obj === null || obj === undefined) {
      return obj;
    }

    // Handle strings - apply all patterns
    if (typeof obj === "string") {
      let result = obj;
      for (const { pattern, replacement } of patterns) {
        result = result.replace(pattern, replacement);
      }
      return result;
    }

    // Handle arrays
    if (Array.isArray(obj)) {
      return obj.map((item) => this.applyVolatilePatternsToObject(item, patterns));
    }

    // Handle objects
    if (typeof obj === "object") {
      const result: any = {};
      for (const key in obj) {
        if (obj.hasOwnProperty(key)) {
          result[key] = this.applyVolatilePatternsToObject(obj[key], patterns);
        }
      }
      return result;
    }

    // Handle other primitives
    return obj;
  }

  /**
   * Recursively sets attributes to undefined in a JSON object if they match any of the provided attribute names
   * @param obj The object to process
   * @param attributeNames Array of attribute names to set to undefined
   * @returns A new object with specified attributes set to undefined
   */
  public static removeAttributesFromObject(obj: any, attributeNames: string[]): any {
    if (obj === null || obj === undefined) {
      return obj;
    }

    // Handle arrays
    if (Array.isArray(obj)) {
      return obj.map((item) => this.removeAttributesFromObject(item, attributeNames));
    }

    // Handle objects
    if (typeof obj === "object") {
      const result: any = {};

      for (const key in obj) {
        if (obj.hasOwnProperty(key)) {
          if (attributeNames.includes(key)) {
            // Skip this key entirely (don't add to result)
            continue;
          } else {
            result[key] = this.removeAttributesFromObject(obj[key], attributeNames);
          }
        }
      }

      return result;
    }

    // Handle primitives
    return obj;
  }

  public static stripWhitespace(content: string) {
    content = content.trim();

    content = content.replace(/ /gi, "");
    content = content.replace(/\r/gi, "");
    content = content.replace(/\n/gi, "");
    content = content.replace(/\t/gi, "");

    return content;
  }

  public static contentsAreEqual(contentA: string | Uint8Array | null, contentB: string | Uint8Array | null) {
    if (contentA === null && contentB === null) {
      return true;
    }

    if (typeof contentA === "string" && typeof contentB === "string") {
      return contentA === contentB;
    }

    if (contentA instanceof Uint8Array && contentB instanceof Uint8Array) {
      return Utilities.uint8ArraysAreEqual(contentA, contentB);
    }

    return false;
  }
  public static contentsAreEqualIgnoreWhitespace(
    contentA: string | Uint8Array | null,
    contentB: string | Uint8Array | null,
    volatilePatterns?: Array<{ pattern: RegExp; replacement: string }>
  ) {
    if (contentA === null && contentB === null) {
      return true;
    }

    if (typeof contentA === "string" && typeof contentB === "string") {
      let strA = contentA;
      let strB = contentB;

      // Apply volatile patterns to normalize dynamic content
      if (volatilePatterns) {
        for (const { pattern, replacement } of volatilePatterns) {
          strA = strA.replace(pattern, replacement);
          strB = strB.replace(pattern, replacement);
        }
      }

      return this.stripWhitespace(strA) === this.stripWhitespace(strB);
    }

    if (contentA instanceof Uint8Array && contentB instanceof Uint8Array) {
      return Utilities.uint8ArraysAreEqual(contentA, contentB);
    }

    return false;
  }

  public static async getDifferences(
    original: IFolder,
    updated: IFolder,
    includeDeletions: boolean,
    matchSingleChildFolders: boolean
  ) {
    // matchSingleChildFolders: for project template starters, where they have a structure like:
    //     resource_packs/template_name
    // that gets renamed to
    //     resource_packs/mikesfooproject
    // then -- if there is one folder in the original and one folder in the updated,
    // we want to match them up irrespective of the name

    const data = new DifferenceSet();

    await this.addDifferences(data, original, updated, includeDeletions, matchSingleChildFolders);

    return data;
  }

  public static getFirstFile(folder: IFolder): IFile | undefined {
    for (const fileName in folder.files) {
      const file = folder.files[fileName];

      if (file && !file.canIgnore) {
        return file;
      }
    }

    for (const folderName in folder.folders) {
      const subFolder = folder.folders[folderName];

      if (subFolder) {
        const file = this.getFirstFile(subFolder);

        if (file && !file.canIgnore) {
          return file;
        }
      }
    }

    return undefined;
  }

  public static async addDifferences(
    differences: DifferenceSet,
    original: IFolder,
    updated: IFolder,
    includeDeletions: boolean,
    matchSingleFolders: boolean
  ): Promise<FolderDifferenceType> {
    await original.load(false);

    await updated.load(false);

    let result: FolderDifferenceType = FolderDifferenceType.none;

    // get a list of existing files and folders in the target
    const updatedFilesToConsider: { [id: string]: boolean } = {};
    const updatedFoldersToConsider: { [id: string]: boolean } = {};

    for (const updatedFileName in updated.files) {
      if (BasicValidators.isFileNameOKForSharing(updatedFileName)) {
        updatedFilesToConsider[updatedFileName] = true;
      }
    }

    for (const updatedFolderName in updated.folders) {
      if (BasicValidators.isFolderNameOKForSharing(updatedFolderName)) {
        updatedFoldersToConsider[updatedFolderName] = true;
      }
    }

    for (const originalFileName in original.files) {
      if (BasicValidators.isFileNameOKForSharing(originalFileName)) {
        const originalFile = original.files[originalFileName];

        if (originalFile !== undefined) {
          updatedFilesToConsider[originalFileName] = false;

          if (updated.fileExists(originalFileName)) {
            const updatedFile = updated.files[originalFileName];

            const areEqual = await StorageUtilities.fileContentsEqual(originalFile, updatedFile);

            if (!areEqual) {
              if ((result & FolderDifferenceType.fileContentsDifferent) === 0) {
                result += FolderDifferenceType.fileContentsDifferent;
              }

              differences.fileDifferences.push({
                type: FileDifferenceType.contentsDifferent,
                path: originalFile.storageRelativePath,
                original: originalFile,
                updated: updatedFile,
              });
            }
          } else if (includeDeletions) {
            if ((result & FolderDifferenceType.fileListDifferent) === 0) {
              result += FolderDifferenceType.fileListDifferent;
            }

            differences.fileDifferences.push({
              type: FileDifferenceType.fileDeleted,
              path: originalFile.storageRelativePath,
              original: originalFile,
            });
          }
        }
      }
    }

    for (const originalFolderName in original.folders) {
      if (BasicValidators.isFolderNameOKForSharing(originalFolderName)) {
        const originalChildFolder = original.folders[originalFolderName];

        if (originalChildFolder !== undefined) {
          updatedFoldersToConsider[originalFolderName] = false;

          if (
            updated.folderExists(originalFolderName) ||
            (matchSingleFolders && updated.folderCount === 1 && original.folderCount === 1)
          ) {
            let updatedChildFolder = updated.folders[originalFolderName];

            if (matchSingleFolders && updated.folderCount && original.folderCount && !updatedChildFolder) {
              updatedChildFolder = updated.getFolderByIndex(0);
            }

            if (updatedChildFolder !== undefined) {
              updatedFoldersToConsider[updatedChildFolder.name] = false;

              const childResult = await StorageUtilities.addDifferences(
                differences,
                originalChildFolder,
                updatedChildFolder,
                includeDeletions,
                matchSingleFolders
              );

              if (childResult !== FolderDifferenceType.none) {
                result = result | childResult;
              }
            }
          } else if (includeDeletions) {
            if ((result & FolderDifferenceType.folderDeleted) === 0) {
              result += FolderDifferenceType.folderDeleted;
            }

            this.addDifferencesAsFolderDelete(differences, originalChildFolder);
          }
        }
      }
    }

    for (const updatedFileName in updatedFilesToConsider) {
      if (updatedFilesToConsider[updatedFileName] === true) {
        const updatedFile = updated.files[updatedFileName];

        if (updatedFile !== undefined) {
          if ((result & FolderDifferenceType.fileListDifferent) === 0) {
            result += FolderDifferenceType.fileListDifferent;
          }

          if (updatedFile.content !== undefined && updatedFile.content !== null) {
            differences.fileDifferences.push({
              type: FileDifferenceType.fileAdded,
              path: StorageUtilities.relativizePathToOriginal(original, updated, updatedFile.storageRelativePath),
              updated: updatedFile,
            });
          }
        }
      }
    }

    for (const updatedFolderName in updatedFoldersToConsider) {
      if (updatedFoldersToConsider[updatedFolderName] === true) {
        const updatedFolder = updated.folders[updatedFolderName];

        if (updatedFolder !== undefined) {
          if ((result & FolderDifferenceType.folderAdded) === 0) {
            result += FolderDifferenceType.folderAdded;
          }

          this.addDifferencesAsFolderAdd(differences, updatedFolder, original, updated);
        }
      }
    }

    if (result !== FolderDifferenceType.none) {
      differences.folderDifferences.push({
        type: result,
        path: original.storageRelativePath,
        original: original,
        updated: updated,
      });
    }

    return result;
  }

  public static relativizePathToOriginal(original: IFolder, updated: IFolder, path: string) {
    const folders = original.storageRelativePath.split(StorageUtilities.standardFolderDelimiter);

    for (let i = folders.length - 1; i >= 0; i--) {
      const lastIndexOfInPath = path.lastIndexOf("/" + folders[i] + "/");
      const lastIndexOfInSource = original.storageRelativePath.lastIndexOf("/" + folders[i] + "/");

      if (lastIndexOfInPath >= 0 && lastIndexOfInSource >= 0) {
        return original.storageRelativePath.substring(0, lastIndexOfInSource) + path.substring(lastIndexOfInPath);
      }
    }

    const originalPathLength = original.storageRelativePath.length;
    const updatedPathLength = updated.storageRelativePath.length;

    if (updatedPathLength > originalPathLength) {
      path = path.substring(updatedPathLength - originalPathLength, path.length);
    }

    return path;
  }

  public static async addDifferencesAsFolderAdd(
    differences: DifferenceSet,
    childUpdated: IFolder,
    original: IFolder,
    updated: IFolder
  ) {
    await childUpdated.load(false);

    differences.folderDifferences.push({
      type: FolderDifferenceType.folderAdded,
      path: StorageUtilities.relativizePathToOriginal(original, updated, childUpdated.storageRelativePath),
      updated: childUpdated,
    });

    for (const updatedFileName in childUpdated.files) {
      const updatedFile = childUpdated.files[updatedFileName];

      if (updatedFile !== undefined) {
        differences.fileDifferences.push({
          type: FileDifferenceType.fileAdded,
          path: StorageUtilities.relativizePathToOriginal(original, updated, updatedFile.storageRelativePath),
          updated: updatedFile,
        });
      }
    }

    for (const updatedFolderName in childUpdated.folders) {
      const updatedFolder = childUpdated.folders[updatedFolderName];

      if (updatedFolder !== undefined) {
        this.addDifferencesAsFolderAdd(differences, updatedFolder, original, updated);
      }
    }
  }

  public static async addDifferencesAsFolderDelete(differences: DifferenceSet, original: IFolder) {
    await original.load(false);

    differences.folderDifferences.push({
      type: FolderDifferenceType.folderDeleted,
      path: original.storageRelativePath,
      updated: original,
    });

    for (const originalFileName in original.files) {
      const originalFile = original.files[originalFileName];

      if (originalFile !== undefined) {
        differences.fileDifferences.push({
          type: FileDifferenceType.fileDeleted,
          path: originalFile.storageRelativePath,
          original: originalFile,
        });
      }
    }

    for (const originalFolderName in original.folders) {
      const originalFolder = original.folders[originalFolderName];

      if (originalFolder !== undefined) {
        this.addDifferencesAsFolderDelete(differences, originalFolder);
      }
    }
  }

  public static isPathRiskyForDelete(path: string) {
    path = path.toLowerCase().trim();

    if (path.indexOf("system32") >= 0 || path.indexOf("program files") >= 0 || path.indexOf("programdata") >= 0) {
      return true;
    }

    // a very crude way to ensure this code never removes c:\ or c:\my documents or whatever or something elemental.
    return Utilities.countChar(path, "/") + Utilities.countChar(path, "\\") < 4;
  }

  public static getParentOfParentFolderNamed(folderName: string, folder: IFolder) {
    let ancestorFolder = undefined;

    while (folder.name !== folderName && folder.parentFolder) {
      folder = folder.parentFolder;
    }

    if (folder.parentFolder) {
      ancestorFolder = folder.parentFolder;
    }

    return ancestorFolder;
  }

  /**
   * Drops any parsed view of a file whose bytes were just replaced directly.
   *
   * setContent swaps the content but leaves `manager` alone, because a Definition that saves itself
   * has to stay attached to its own file. Code that writes around the Definition layer (raw JSON
   * writes, file copies) has to call this, or the next XyzDefinition.ensureOnFile hands back a parse
   * of the previous contents, since it only reparses when isLoaded is false.
   *
   * Relation building depends on this: block relations ask the terrain texture catalog whether it
   * knows a texture id, and a stale catalog says no, so the block never links to it and the editor
   * reports the block has no texture even though the file on disk is correct.
   */
  public static invalidateParsedContent(file: IFile) {
    file.manager = undefined;
    file.commentJsonCache = undefined;
  }

  public static getJsonObject(file: IFile): any | undefined {
    if (!file.content) {
      return undefined;
    }

    if (!(typeof file.content === "string")) {
      return undefined;
    }

    let jsonObject = undefined;
    let didFailToParse = false;
    let contents = file.content;

    contents = Utilities.fixJsonContent(contents);

    try {
      jsonObject = JSON.parse(contents);
    } catch (e: any) {
      file.isInErrorState = true;
      file.errorStateMessage = e.message;
      didFailToParse = true;
      // Log.fail("Could not parse JSON from '" + file.fullPath + "': " + e.message);
    }

    if (file.isInErrorState && !didFailToParse && contents.length > 0) {
      file.isInErrorState = false;
      file.errorStateMessage = undefined;
    }

    return jsonObject;
  }

  /**
   * Gets the JSON object from a file, preserving any C-style comments (// and /* *\/).
   * The returned object contains comment metadata as Symbol properties that will be
   * preserved when serializing back with JsonUtilities.stringifyJsonWithComments().
   *
   * Use this instead of getJsonObject() when you want to preserve comments through
   * read/edit/save cycles.
   *
   * @param file The file to parse
   * @returns The parsed JSON object with comment metadata, or undefined if parsing failed
   */
  public static getJsonObjectWithComments(file: IFile): any | undefined {
    if (!file.content) {
      return undefined;
    }

    if (!(typeof file.content === "string")) {
      return undefined;
    }

    // Return cached version if available
    if (file.commentJsonCache !== undefined) {
      return file.commentJsonCache;
    }

    // Track parse count for debugging
    StorageUtilities.commentJsonParseCount++;
    if (
      StorageUtilities.commentJsonLogFrequency > 0 &&
      StorageUtilities.commentJsonParseCount % StorageUtilities.commentJsonLogFrequency === 0
    ) {
      Log.debug(
        `[comment-json] Parse #${StorageUtilities.commentJsonParseCount}: ${file.fullPath} (${file.content.length} bytes)`
      );
    }

    let jsonObject = undefined;
    let didFailToParse = false;
    let contents = file.content;

    // Debug mode: bypass comment-json entirely to isolate memory issues
    if (StorageUtilities.bypassCommentJson) {
      try {
        // Use regular JSON.parse with basic content fixing
        contents = Utilities.fixJsonContent(contents);
        jsonObject = JSON.parse(contents);
        file.commentJsonCache = jsonObject;
      } catch (e: any) {
        file.isInErrorState = true;
        file.errorStateMessage = e.message;
        didFailToParse = true;
      }
    } else {
      // Fix trailing commas and control characters but preserve comments
      contents = Utilities.fixJsonContentForCommentJson(contents);

      try {
        // Pass fixContent=false since we already fixed the content above
        jsonObject = JsonUtilities.parseJsonWithComments(contents, false);
        // Cache the parsed object on the file for reuse
        file.commentJsonCache = jsonObject;
      } catch (e: any) {
        file.isInErrorState = true;
        file.errorStateMessage = e.message;
        didFailToParse = true;
        // Log.fail("Could not parse JSON from '" + file.fullPath + "': " + e.message);
      }
    }

    if (file.isInErrorState && !didFailToParse && contents.length > 0) {
      file.isInErrorState = false;
      file.errorStateMessage = undefined;
    }

    return jsonObject;
  }

  /**
   * Writes an object from getJsonObjectWithComments() back to its file, keeping comments at every
   * level, and returns whether the file's data changed. Unlike
   * IFile.setObjectContentIfSemanticallyDifferent, it compares against the file's current text
   * rather than its comment cache, so it sees edits made to the cached object itself, and it keeps
   * comments that only appear inside nested objects.
   */
  public static setJsonObjectWithComments(file: IFile, value: object, updateType?: FileUpdateType): boolean {
    if (typeof file.content === "string") {
      try {
        if (JsonUtilities.jsonObjectsSemanticallyEqual(JsonUtilities.parseJsonWithComments(file.content), value)) {
          return false;
        }
      } catch {
        // The current text doesn't parse, so any value is a change.
      }
    }

    file.setContent(JsonUtilities.stringifyJsonWithComments(value), updateType);
    file.commentJsonCache = value;

    return true;
  }

  public static async getUniqueFileName(baseName: string, extension: string, folder: IFolder) {
    let candFileName = baseName + "." + extension;

    let exists = folder.fileExists(candFileName);
    let increment = 0;

    while (exists && increment < 99) {
      increment++;

      candFileName = baseName + " " + String(increment) + "." + extension;

      exists = folder.fileExists(candFileName);
    }

    return candFileName;
  }

  /**
   * Write a file to a folder only if it doesn't already exist (prevents overwriting).
   * Logs a debug message and returns false when the file is already present.
   */
  static writeFileIfNew(folder: IFolder, fileName: string, content: string | Uint8Array): boolean {
    if (folder.fileExists(fileName)) {
      Log.debug(`Skipping "${fileName}" — file already exists in ${folder.fullPath}`);
      return false;
    }

    const file = folder.ensureFile(fileName);
    file.setContent(content);

    return true;
  }

  /**
   * Recursively deep-merges two plain JSON-compatible objects. Values in `override`
   * take precedence over `base` for scalar and array keys; nested plain objects are
   * merged recursively. Not suitable for Date, RegExp, class instances, etc.
   */
  static deepMergeJsonObjects(base: any, override: any): any {
    const result = { ...base };

    for (const key of Object.keys(override)) {
      if (
        typeof result[key] === "object" &&
        result[key] !== null &&
        !Array.isArray(result[key]) &&
        typeof override[key] === "object" &&
        override[key] !== null &&
        !Array.isArray(override[key])
      ) {
        result[key] = StorageUtilities.deepMergeJsonObjects(result[key], override[key]);
      } else {
        result[key] = override[key];
      }
    }

    return result;
  }

  /**
   * Recursively adds the keys from `additions` that `base` doesn't have yet. Where both
   * have a key, `base` wins (nested plain objects are merged the same way), and `base`'s
   * key order is kept, except where `shouldReplace` returns true for a key's path from the
   * root, which takes `additions`' value. Not suitable for Date, RegExp, class instances, etc.
   */
  static addMissingJsonValues(base: any, additions: any, shouldReplace?: (path: string[]) => boolean): any {
    return StorageUtilities._addMissingJsonValuesAt(base, additions, shouldReplace, []);
  }

  private static _addMissingJsonValuesAt(
    base: any,
    additions: any,
    shouldReplace: ((path: string[]) => boolean) | undefined,
    path: string[]
  ): any {
    const result = { ...base };

    for (const key of Object.keys(additions)) {
      const keyPath = [...path, key];

      if (!Object.prototype.hasOwnProperty.call(result, key) || shouldReplace?.(keyPath)) {
        result[key] = additions[key];
      } else if (
        typeof result[key] === "object" &&
        result[key] !== null &&
        !Array.isArray(result[key]) &&
        typeof additions[key] === "object" &&
        additions[key] !== null &&
        !Array.isArray(additions[key])
      ) {
        result[key] = StorageUtilities._addMissingJsonValuesAt(result[key], additions[key], shouldReplace, keyPath);
      }
    }

    return result;
  }

  static async ensureFilesFromJson(
    storage: IStorage,
    json: string | { [name: string]: object | string }
  ): Promise<string | undefined> {
    if (typeof json === "string") {
      try {
        json = JSON.parse(json);
      } catch (e: any) {
        return e.toString();
      }
    }

    if (typeof json === "object") {
      for (let path in json) {
        let data = json[path];

        if (!path.startsWith(StorageUtilities.standardFolderDelimiter)) {
          path = StorageUtilities.standardFolderDelimiter + path;
        }

        const file = await storage.rootFolder.ensureFileFromRelativePath(path);

        if (!file) {
          return "Could not create file '" + path + "'.";
        }

        if (file.isBinary) {
          return "Could not create file '" + path + "'; it is a binary file.";
        }

        if (typeof data === "object") {
          try {
            data = JSON.stringify(data, null, 2);
          } catch (e: any) {
            return e.toString();
          }
        }

        file.setContent(data);
      }
    }

    return;
  }

  public static async createStorageFromString(content: string): Promise<string | IStorage> {
    let storage: IStorage | undefined = undefined;

    try {
      content = content.trim();

      if (content.length < 1) {
        return "No content provided.";
      }

      if (content.startsWith("{") || content.startsWith("[")) {
        storage = new Storage();

        const result = await StorageUtilities.ensureFilesFromJson(storage, content);

        if (result) {
          return result;
        }
      } else {
        const contentUnbase64 = Utilities.base64ToUint8Array(content);

        if (contentUnbase64.length < 2) {
          return "Invalid base64 content provided.";
        }

        if (contentUnbase64[0] === "{".charCodeAt(0)) {
          const jsonStr = new TextDecoder("utf-8").decode(contentUnbase64);

          storage = new Storage();

          const result = await StorageUtilities.ensureFilesFromJson(storage, jsonStr);

          if (!result && typeof result === "string") {
            return result;
          }
        } else {
          storage = new ZipStorage();

          await (storage as ZipStorage).loadFromBase64(content);
        }
      }

      if (storage.errorStatus) {
        return "Error processing content." + (storage.errorMessage ? "Details: " + storage.errorMessage : "");
      }
    } catch (e: any) {
      return "Unexpected error processing content.";
    }

    return storage;
  }

  public static async createStorageFromUntrustedString(untrustedContent: string): Promise<string | IStorage> {
    if (untrustedContent.length > MaxShareableContentStringLength) {
      return (
        "Shared content are too large to include in the URL (" +
        untrustedContent.length +
        " > " +
        MaxShareableContentStringLength +
        ")."
      );
    }

    const result = await StorageUtilities.createStorageFromString(untrustedContent);

    if (!result || typeof result === "string") {
      return result;
    }

    const valResult = await BasicValidators.isFolderSharingValid(result.rootFolder);

    if (valResult !== undefined) {
      return valResult;
    }

    return result;
  }

  /**
   * Copies source's files and folders into target. Unlike syncFolderTo, it copies them even when
   * source's own name is one that syncFolderTo leaves out (such as test/), which a project's root
   * folder may be named. Folders inside source are filtered as syncFolderTo filters them.
   */
  public static async syncFolderContentsTo(
    source: IFolder,
    target: IFolder,
    forceFolders: boolean,
    forceFileUpdates: boolean
  ): Promise<number> {
    let modifiedFileCount = 0;

    await source.load(forceFolders);
    await target.load(forceFolders);

    for (const fileName in source.files) {
      const sourceFile = source.files[fileName];

      if (sourceFile && (await this.syncFileTo(sourceFile, target.ensureFile(sourceFile.name), forceFileUpdates))) {
        modifiedFileCount++;
      }
    }

    for (const folderName in source.folders) {
      const sourceChildFolder = source.folders[folderName];

      if (sourceChildFolder && !StorageUtilities.isIgnorableChildFolder(source, folderName)) {
        const targetChildFolder = target.ensureFolder(sourceChildFolder.name);

        await targetChildFolder.ensureExists();

        modifiedFileCount += await this.syncFolderTo(
          sourceChildFolder,
          targetChildFolder,
          forceFolders,
          forceFileUpdates,
          false
        );
      }
    }

    return modifiedFileCount;
  }

  public static async syncFolderTo(
    source: IFolder,
    target: IFolder,
    forceFolders: boolean,
    forceFileUpdates: boolean,
    removeOnTarget: boolean,
    exclude?: string[],
    include?: string[],
    messageUpdater?: (message: string) => Promise<void>,
    dontOverwriteExistingFiles?: boolean,
    skipFilesAtRoot?: boolean,
    extractContainers?: boolean,
    includeIgnorableFolders?: boolean
  ): Promise<number> {
    let modifiedFileCount = 0;
    // Log.debug("Syncing folder '" + source.storageRelativePath + "' to '" + target.storageRelativePath + "'");

    // includeIgnorableFolders is for verbatim copies (e.g., extracting a Bedrock Dedicated Server zip),
    // where folders like __brarchive hold runtime data the server cannot start without.
    const isSkippableFolder = (parentFolder: IFolder | null, folderName: string) =>
      !includeIgnorableFolders &&
      (parentFolder
        ? StorageUtilities.isIgnorableChildFolder(parentFolder, folderName)
        : StorageUtilities.isIgnorableFolder(folderName));

    if (isSkippableFolder(source.parentFolder, source.name)) {
      return 0;
    }

    // Security: Validate source and target paths
    // Note: Import SecurityUtilities at the top of file if not already imported
    // if (!SecurityUtilities.validatePath(source.storageRelativePath) ||
    //     !SecurityUtilities.validatePath(target.storageRelativePath)) {
    //   Log.fail("Invalid path detected in syncFolderTo: " + source.storageRelativePath + " -> " + target.storageRelativePath);
    //   return 0;
    // }
    /*
    if (messageUpdater) {
      await messageUpdater(
        "Syncing folder from '" + source.storageRelativePath + "' to '" + target.storageRelativePath + "'."
      );
    }*/

    if (forceFolders || !source.isLoaded) {
      await source.load(forceFolders);
    }

    if (forceFolders || !target.isLoaded) {
      await target.load(forceFolders);
    }

    // get a list of existing files and folders in the target
    let targetFiles: { [id: string]: boolean } = {};
    let targetFolders: { [id: string]: boolean } = {};

    for (const targetFileName in target.files) {
      if (target.files[targetFileName] !== undefined) {
        targetFiles[targetFileName] = true;
      }
    }

    if (!skipFilesAtRoot) {
      for (const targetFolderName in target.folders) {
        if (target.folders[targetFolderName] !== undefined && !isSkippableFolder(target, targetFolderName)) {
          targetFolders[targetFolderName] = true;
        }
      }

      for (const sourceFileName in source.files) {
        const sourceFile = source.files[sourceFileName];

        let process = true;

        if (exclude !== undefined && StorageUtilities.matchesList(sourceFileName, exclude)) {
          process = false;
        }

        if (include !== undefined && !StorageUtilities.matchesList(sourceFileName, include)) {
          process = false;
        }

        if (sourceFile !== undefined) {
          if (process) {
            targetFiles[sourceFileName] = false;

            if (extractContainers && StorageUtilities.isContainerFile(sourceFile.name)) {
              // The archive's contents go in a folder named after it, without its extension.
              // getBaseFromName trims whitespace first, so a name like " ...mcpack" passes the
              // archive's path checks and still yields "..": skip names that would leave the target.
              const extractedFolderName = StorageUtilities.getBaseFromName(sourceFile.name);
              const sourceFileContainerFolder = SecurityUtilities.validatePath(extractedFolderName)
                ? await StorageUtilities.getFileStorageFolder(sourceFile)
                : undefined;

              if (sourceFileContainerFolder && typeof sourceFileContainerFolder !== "string") {
                const targetExtractedFolder = target.ensureFolder(extractedFolderName);

                await StorageUtilities.syncFolderTo(
                  sourceFileContainerFolder,
                  targetExtractedFolder,
                  forceFolders,
                  forceFileUpdates,
                  removeOnTarget,
                  exclude,
                  include,
                  messageUpdater,
                  dontOverwriteExistingFiles,
                  false,
                  true,
                  includeIgnorableFolders
                );
              }
            } else {
              const targetFile = target.ensureFile(sourceFile.name);

              let updateFile = true;
              if (dontOverwriteExistingFiles) {
                if (await targetFile.exists()) {
                  updateFile = false;
                  if (messageUpdater) {
                    messageUpdater("Not updating '" + targetFile.fullPath + "' as it already exists.");
                  }
                }
              }

              if (updateFile) {
                const wasUpdated = await this.syncFileTo(sourceFile, targetFile, forceFileUpdates, messageUpdater);

                if (wasUpdated) {
                  modifiedFileCount++;
                }
              }
            }
          }
        }
      }
    }

    for (const sourceFolderName in source.folders) {
      if (!isSkippableFolder(source, sourceFolderName)) {
        const sourceChildFolder = source.folders[sourceFolderName];
        let process = true;

        if (exclude !== undefined && StorageUtilities.matchesList("/" + sourceFolderName, exclude)) {
          process = false;
        }

        if (sourceChildFolder !== undefined) {
          if (process) {
            targetFolders[sourceFolderName] = false;

            const targetChildFolder = target.ensureFolder(sourceChildFolder.name);

            await targetChildFolder.ensureExists();

            const subfolderFilesUpdated = await this.syncFolderTo(
              sourceChildFolder,
              targetChildFolder,
              forceFolders,
              forceFileUpdates,
              removeOnTarget,
              exclude,
              include,
              messageUpdater,
              dontOverwriteExistingFiles,
              false,
              undefined,
              includeIgnorableFolders
            );

            modifiedFileCount += subfolderFilesUpdated;
          }
        }
      }
    }

    if (removeOnTarget) {
      for (const targetFileName in targetFiles) {
        let process = true;

        /*
        If a file matches the exclude list, ignore it, don't remove it. But commenting this out so that excluded files get removed on target.
        if (exclude !== undefined && StorageUtilities.matchesList(targetFileName, exclude)) {
          process = false;
        }*/

        if (process && targetFiles[targetFileName] === true) {
          if (messageUpdater) {
            await messageUpdater("Removing file '" + target.fullPath + "' (" + targetFileName + ")");
          }

          await target.deleteFile(targetFileName);
          modifiedFileCount++;
        }
      }
    }

    return modifiedFileCount;
  }

  public static matchesList(name: string, list: string[]) {
    name = StorageUtilities.canonicalizeName(name);
    let nameMinusSlash = name;

    if (nameMinusSlash.startsWith("/")) {
      nameMinusSlash = nameMinusSlash.substring(1, nameMinusSlash.length);
    }

    for (let i = 0; i < list.length; i++) {
      const listC = StorageUtilities.canonicalizeName(list[i]);

      if (name === listC) {
        return true;
      }

      if (!listC.startsWith("/")) {
        if (nameMinusSlash === listC) {
          return true;
        }
      }

      if (listC.length > 2 && listC.startsWith("*") && listC.endsWith("*")) {
        if (name.indexOf(listC.substring(1, listC.length - 1)) >= 0) {
          return true;
        }
      } else if (listC.length > 2 && listC.startsWith("*") && !listC.endsWith("*")) {
        if (name.endsWith(listC.substring(1))) {
          return true;
        }
      } else if (listC.length > 2 && !listC.startsWith("*") && listC.endsWith("*")) {
        if (name.startsWith(listC.substring(0, listC.length - 1))) {
          return true;
        }
      }
    }

    return false;
  }

  public static sanitizePathBasic(path: string) {
    // Note: For proper security, use SecurityUtilities.sanitizePath() instead
    path = path.replace(/</gi, "_");
    path = path.replace(/>/gi, "_");
    path = path.replace(/ /gi, "_");
    path = path.replace(/"/gi, "_");
    path = path.replace(/'/gi, "_");
    path = path.replace(/::/gi, "_");
    path = path.replace(/,/gi, "_");
    path = path.replace(/:/gi, "_");
    path = path.replace(/\r/gi, "_");
    path = path.replace(/\n/gi, "_");
    path = path.replace(/__/gi, "_");
    path = path.replace(/__/gi, "_");

    while (path.length > 1 && path.startsWith("_")) {
      path = path.substring(1, path.length);
    }

    while (path.length > 1 && path.endsWith("_")) {
      path = path.substring(0, path.length - 1);
    }

    path = path.trim();

    return path;
  }

  public static sanitizePath(path: string) {
    // Security note: This function is deprecated for security-critical paths
    // Use SecurityUtilities.sanitizePath() for proper path traversal prevention
    if (Utilities.isAlphaNumeric(path)) {
      return path;
    }

    let utf8Encode = new TextEncoder();

    const base64 = Utilities.arrayBufferToBase64((utf8Encode as any).encode(path))
      .replace(/\//gi, " ")
      .replace(/=/gi, "_");

    return base64;
  }

  public static async syncFileTo(
    source: IFile,
    target: IFile,
    force: boolean,
    messageUpdater?: (message: string) => Promise<void>
  ) {
    // Log.debug("Syncing file content '" + source.fullPath + "'");

    await source.loadContent(true);

    if (source.content == null) {
      // The source could not be fetched (e.g. transient HTTP error). The
      // target file was already created in memory by the caller; skipping
      // here means it never gets written to disk. Surface this as an error
      // so users / logs know the project save came up short, instead of
      // failing silently. See HttpFile.loadContent for retry behaviour.
      Log.error(
        "Could not copy file '" +
          source.storageRelativePath +
          "' to '" +
          target.storageRelativePath +
          "' - source had no content."
      );
      return;
    }

    if (!force) {
      if (await target.exists()) {
        if (!target.isContentLoaded) {
          await target.loadContent(false);
        }

        if (StorageUtilities.contentsAreEqual(source.content, target.content)) {
          return;
        }
      }
    }

    if (messageUpdater) {
      let targetPath = target.fullPath;

      targetPath = targetPath.replace("fs.mctprojects/root/", "");

      let mess = "Updating file: " + targetPath;

      if (source.content) {
        mess += " (size: " + source.content.length + ")";
      }

      await messageUpdater(mess);
    }

    // Log.debug("Copying file " + source.storageRelativePath + " to " + target.storageRelativePath);

    target.setContent(source.content, FileUpdateType.versionlessEdit);
    return true;
  }
}
