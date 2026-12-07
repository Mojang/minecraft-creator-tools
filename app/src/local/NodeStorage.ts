// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * NodeStorage.ts
 *
 * ARCHITECTURE DOCUMENTATION
 * ==========================
 *
 * NodeStorage is the local file system implementation of IStorage for Node.js environments.
 * It provides real-time file system watching using Node.js fs.watch() API.
 *
 * FILE SYSTEM WATCHING:
 * ---------------------
 * - startWatching(): Begins recursive watching of the storage root folder
 * - stopWatching(): Stops a specific watcher by ID
 * - stopAllWatching(): Stops all watchers on this storage
 *
 * When file changes are detected:
 * 1. fs.watch() callback fires with filename and event type
 * 2. NodeStorage determines if it's a file or folder change
 * 3. Appropriate notify*() method is called on StorageBase
 * 4. Events propagate to listeners (HttpServer, etc.)
 *
 * DEBOUNCING:
 * -----------
 * File system events can fire multiple times for a single logical change.
 * We debounce events by path, waiting 100ms after the last event before
 * processing to coalesce rapid-fire events.
 *
 * PIPELINE INTEGRATION:
 * ---------------------
 * NodeStorage (this) -> HttpServer (traps events) -> WebSocket -> HttpStorage -> MCWorld -> WorldView
 *
 * STAYING INSIDE THE ROOT FOLDER:
 * -------------------------------
 * An add-on can ship symbolic links (git checks them out), so a tool that reads or writes a folder an
 * agent names can't trust the links inside it. Two settings keep such a tool inside the root folder:
 * - skipSymbolicLinks (reads): listings leave links out, and a file that's a link or resolves outside
 *   the root isn't read. A path is looked up from the root without following links
 *   (statWithoutFollowingLinks) before any call that does (existsSync, realpath), so a link, to a
 *   network share say, isn't followed even to see whether something is there.
 * - confineWrites (writes): ensureFolderInsideRoot creates folders one at a time and refuses one that's
 *   a link or junction, and writeFileInsideRoot refuses a file that's a link, then replaces the file
 *   through a new temporary file and a rename. A rename replaces the folder entry, so a hard link at the
 *   file (or a link that appears there after the check) is replaced rather than written through. NodeFile
 *   saves, deletes, and moves, and NodeFolder folder creation, deletes, and renames, use them, so the path
 *   that's checked is the path that's changed.
 * Both refuse a path with a ".." folder in it: resolving one removes "link/..", but the file system follows
 * the link first. For the same reason, real paths come from the OS (realpathSync.native), not Node's
 * realpathSync, which removes ".." from a link's own target before following it.
 * Neither checks the folders above the root: the tool checks the root path itself first (see
 * MinecraftMcpServer._validateMcpPath). renderProjectContent sets skipSymbolicLinks; designModel and
 * designStructure set both; createMinecraftContent calls writeFileInsideRoot directly. Deploys (mct deploy, and a
 * dedicated server's pack and world folders) write through storages from createConfined, which resolves the root
 * the user chose once, since it may itself be a link.
 *
 * What these don't cover: the checks look up folders by path, and Node has no root-relative (openat-style)
 * calls, so a process running at the same time that swaps a checked folder for a link before the write
 * can still redirect it. Content in the project (what an add-on ships) can't do that. A file hard-linked to
 * one outside the project is replaced on write, but can still be read. Windows volume mount points, unlike
 * junctions, may not be reported as links.
 *
 * RELATED FILES:
 * --------------
 * - IStorageWatcher.ts: Watcher interface definition
 * - NodeFolder.ts: Folder implementation (also supports watching)
 * - NodeFile.ts: File implementation
 * - HttpServer.ts: Traps events and broadcasts via WebSocket
 */

import NodeFolder from "./NodeFolder";
import StorageBase from "../storage/StorageBase";
import IStorage from "../storage/IStorage";
import * as path from "path";
import * as fs from "fs";
import { randomUUID } from "crypto";
import NodeFile from "./NodeFile";
import ZipStorage from "../storage/ZipStorage";
import IFolder from "../storage/IFolder";
import Log from "../core/Log";
import { IWatchableStorage, IStorageChangeEvent } from "../storage/IStorageWatcher";
import { EventDispatcher } from "ste-events";

/** Default debounce delay for file system events in milliseconds */
const WATCHER_DEBOUNCE_MS = 100;

/** How long a file writeFileInsideRoot replaced is reported to watchers as changed rather than added. */
const REPLACED_FILE_MARK_MS = 5000;

/**
 * Whether a path has a ".." folder in it. Node resolves ".." by removing the folder before it, but the file system
 * follows a link there first, so such a path can't be checked by resolving it.
 */
function hasParentFolder(fullPath: string): boolean {
  return fullPath.split(/[\\/]/).includes("..");
}

/** Returns lstat for a path, or undefined when nothing is there. It doesn't follow a link at the end of the path. */
function lstatIfExists(entryPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(entryPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
}

export default class NodeStorage extends StorageBase implements IStorage, IWatchableStorage {
  rootPath: string;
  name: string;

  rootFolder: NodeFolder;

  /**
   * When true, the storage stays inside its folder: listings leave out symbolic links (and Windows
   * junctions), and a file isn't read when it's a link or its real path is outside the root (it was
   * swapped for a link after the listing). Tools that read a folder an agent names, such as
   * renderProjectContent, set it.
   */
  skipSymbolicLinks = false;

  /** NodeFolder.load leaves out folders such as test/; see IStorage.listingHidesIgnorableFolders. */
  readonly listingHidesIgnorableFolders = true;

  /**
   * When true, writes stay inside the storage's folder (see "Staying inside the root folder" above): a folder
   * or file on the way that's a link is refused rather than followed, and files are replaced rather than
   * written in place. Tools that write into a folder an agent names, such as designModel, set it.
   */
  confineWrites = false;

  /** When set, files larger than this many bytes aren't read; their content stays null. */
  maxFileBytes: number | undefined;

  /** Links and files that skipSymbolicLinks or maxFileBytes left out, so a tool can say why something is missing. */
  readonly skipped = { links: 0, largeFiles: 0 };

  // Real paths here come from the OS (realpathSync.native). Node's own realpathSync removes ".." from a link's
  // target before following the link before it, so it can name a different file than the one opened.
  private _realRootPath: string | undefined;

  /**
   * Whether a file may be read under skipSymbolicLinks and maxFileBytes. Counts the ones it refuses
   * in `skipped`. Always true when neither is set.
   */
  canReadFile(fullPath: string): boolean {
    if (!this.skipSymbolicLinks && this.maxFileBytes === undefined) {
      return true;
    }

    try {
      const stat = fs.lstatSync(fullPath);

      if (this.skipSymbolicLinks) {
        if (hasParentFolder(fullPath)) {
          this.skipped.links++;
          return false;
        }

        this._realRootPath ??= fs.realpathSync.native(this.rootPath);
        const realPath = fs.realpathSync.native(fullPath);

        if (stat.isSymbolicLink() || !realPath.startsWith(NodeStorage.ensureEndsWithDelimiter(this._realRootPath))) {
          this.skipped.links++;
          return false;
        }
      }

      if (this.maxFileBytes !== undefined && stat.size > this.maxFileBytes) {
        this.skipped.largeFiles++;
        return false;
      }
    } catch {
      return false;
    }

    return true;
  }

  /**
   * Looks a path up from the root down with lstat, without following any link: "link" when a folder on the way
   * or the entry itself is a link (or the path has a ".." folder, or is outside the root), "missing" when
   * something on the way isn't there, or the entry's stats. Guarded storage checks this before any call that
   * follows links (existsSync, realpath), so a link, to a network share say, is never followed.
   */
  statWithoutFollowingLinks(fullPath: string): { state: "link" | "missing" } | { state: "ok"; stats: fs.Stats } {
    const root = path.resolve(this.rootPath);
    const relative = path.relative(root, path.resolve(fullPath));

    if (
      hasParentFolder(fullPath) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep) ||
      path.isAbsolute(relative)
    ) {
      return { state: "link" };
    }

    let current = root;
    let stats: fs.Stats | undefined;

    for (const name of ["", ...(relative === "" ? [] : relative.split(path.sep))]) {
      current = name ? path.join(current, name) : current;

      try {
        stats = lstatIfExists(current);
      } catch {
        return { state: "link" };
      }

      if (!stats) {
        return { state: "missing" };
      }
      if (stats.isSymbolicLink()) {
        return { state: "link" };
      }
    }

    return stats ? { state: "ok", stats } : { state: "missing" };
  }

  /**
   * Whether a folder is the root or inside it: it isn't a link (lstat) and its real path is under the root's,
   * so no link on the way leads elsewhere. False when it can't be checked.
   */
  isFolderInsideRoot(fullPath: string): boolean {
    if (hasParentFolder(fullPath)) {
      return false;
    }

    try {
      this._realRootPath ??= fs.realpathSync.native(this.rootPath);
      const realPath = fs.realpathSync.native(fullPath);

      return (
        !fs.lstatSync(fullPath).isSymbolicLink() &&
        (realPath === this._realRootPath ||
          realPath.startsWith(NodeStorage.ensureEndsWithDelimiter(this._realRootPath)))
      );
    } catch {
      return false;
    }
  }

  /**
   * Reads a file for storage with skipSymbolicLinks or maxFileBytes set: through one descriptor,
   * without following a link at the end of the path (where the OS supports O_NOFOLLOW), and never
   * more than maxFileBytes, so a file that grew or was replaced after canReadFile() checked it isn't
   * read whole. Returns undefined, counted in `skipped`, for a link or a file over the limit, and
   * undefined for a file that can't be opened.
   */
  readFileBounded(fullPath: string): Buffer | undefined {
    const noFollow = this.skipSymbolicLinks ? (fs.constants.O_NOFOLLOW ?? 0) : 0;
    let fd: number;

    if (this.skipSymbolicLinks && hasParentFolder(fullPath)) {
      this.skipped.links++;
      return undefined;
    }

    try {
      fd = fs.openSync(fullPath, fs.constants.O_RDONLY | noFollow);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") {
        this.skipped.links++;
      }
      return undefined;
    }

    try {
      const limit = this.maxFileBytes ?? Number.MAX_SAFE_INTEGER;
      const chunk = Buffer.allocUnsafe(Math.min(limit + 1, 1024 * 1024));
      const chunks: Buffer[] = [];
      let total = 0;

      while (total <= limit) {
        const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit + 1 - total), null);
        if (read === 0) {
          break;
        }

        chunks.push(Buffer.from(chunk.subarray(0, read)));
        total += read;
      }

      if (total > limit) {
        this.skipped.largeFiles++;
        return undefined;
      }

      return Buffer.concat(chunks, total);
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Under confineWrites, checks that a file can be written inside the root without creating anything: no
   * folder on the way is a link or a file, and the file, if there is one, is a regular file that isn't a link
   * and isn't read-only. Throws an Error saying what's wrong, so a tool can refuse before it writes anything.
   */
  checkWriteInsideRoot(filePath: string): void {
    const target = this._resolveInsideRoot(filePath);
    this._checkFolderChain(path.dirname(target), false);
    this._checkFileTarget(target);
  }

  /** Creates a folder inside the root one folder at a time, refusing a link or a file on the way. */
  ensureFolderInsideRoot(folderPath: string): void {
    this._checkFolderChain(this._resolveInsideRoot(folderPath), true);
  }

  /** Checks, without creating anything, that no folder from the root down to folderPath is a link or a file. */
  checkFolderInsideRoot(folderPath: string): void {
    this._checkFolderChain(this._resolveInsideRoot(folderPath), false);
  }

  /**
   * Writes a file inside the root (see confineWrites). The content goes to a new temporary file in the same
   * folder, which a rename then puts in place, so a link or hard link at the path is never written through.
   * A replaced file keeps its permission bits, but not its owner, ACL, or extended attributes, and the
   * folder must be writable. A temporary file this call created is removed if the write fails; the target
   * is never removed.
   */
  writeFileInsideRoot(filePath: string, content: string | Uint8Array): void {
    const target = this._resolveInsideRoot(filePath);
    const folder = path.dirname(target);
    this._checkFolderChain(folder, true);
    const existing = this._checkFileTarget(target);
    // A short name that doesn't depend on the target's, so a long file name doesn't make it too long.
    const temp = path.join(folder, `.mct-${randomUUID().substring(0, 12)}.tmp`);
    let created = false;

    try {
      // "wx" creates the file exclusively, so it fails rather than following anything already at the name.
      const fd = fs.openSync(temp, "wx", 0o666);
      created = true;

      try {
        if (existing && process.platform !== "win32") {
          // fchmod isn't masked by the umask, so the replacement gets exactly the old file's mode.
          fs.fchmodSync(fd, existing.mode & 0o7777);
        }

        fs.writeFileSync(fd, content);
      } finally {
        fs.closeSync(fd);
      }

      NodeStorage._renameReplacing(temp, target);

      if (existing && this._watchers.size > 0) {
        const now = Date.now();

        for (const [replaced, expires] of this._replacedFiles) {
          if (expires < now) {
            this._replacedFiles.delete(replaced);
          }
        }

        this._replacedFiles.set(NodeStorage._replacedFileKey(target), now + REPLACED_FILE_MARK_MS);
      }
    } catch (error) {
      if (created) {
        try {
          fs.rmSync(temp, { force: true });
        } catch {
          // Keep the original error; a leftover .mct-*.tmp file is harmless.
        }
      }

      throw error;
    }
  }

  /**
   * Deletes a folder and everything in it, inside the root. The folder and every folder on the way must be real
   * folders, not links, and the path deleted is exactly the one checked.
   */
  deleteFolderInsideRoot(folderPath: string): void {
    const target = this._resolveInsideRoot(folderPath);

    if (target === path.resolve(this.rootPath)) {
      throw new Error(`Can't delete ${target}: it's the root folder.`);
    }

    this._checkFolderChain(target, false);

    if (lstatIfExists(target)) {
      fs.rmSync(target, { recursive: true });
    }
  }

  /**
   * Renames a file or folder inside the root. The folders holding both paths must be real folders, the source
   * can't be a link, nothing may already be at the destination, and the paths renamed are exactly the ones checked.
   */
  renameInsideRoot(fromPath: string, toPath: string): void {
    const from = this._resolveInsideRoot(fromPath);
    const to = this._resolveInsideRoot(toPath);
    const root = path.resolve(this.rootPath);

    if (from === root || to === root) {
      throw new Error(`Can't rename ${from} to ${to}: the root folder can't be renamed or replaced.`);
    }

    this._checkFolderChain(path.dirname(from), false);
    this._checkFolderChain(path.dirname(to), false);

    if (lstatIfExists(from)?.isSymbolicLink()) {
      throw new Error(`Can't rename ${from}: it's a symbolic link.`);
    }

    // On a file system that ignores case, a rename that only changes case finds the source itself. It's the same
    // entry only when the source is there, it's the same file (a name can find another file under an equivalent
    // Unicode spelling), and the folder doesn't list the new name separately, in any Unicode form (a
    // case-sensitive folder can hold both names, even as hard links to one file). Anything else there is
    // refused. (bigint, because a 64-bit NTFS file ID can lose its low bits as a number.)
    if (lstatIfExists(to)) {
      const isCaseOnly =
        from !== to && path.dirname(from) === path.dirname(to) && from.toLowerCase() === to.toLowerCase();
      const source = isCaseOnly && lstatIfExists(from) ? fs.lstatSync(from, { bigint: true }) : undefined;
      const existing = source ? fs.lstatSync(to, { bigint: true }) : undefined;
      const newName = path.basename(to).normalize("NFC");
      const isSameEntry =
        source !== undefined &&
        existing !== undefined &&
        source.dev === existing.dev &&
        source.ino === existing.ino &&
        !fs.readdirSync(path.dirname(to)).some((name) => name.normalize("NFC") === newName);

      if (!isSameEntry) {
        throw new Error(`Can't rename ${from} to ${to}: something is already there.`);
      }
    }

    fs.renameSync(from, to);
  }

  /** Deletes a file inside the root. A link at the path is removed itself; a link on the way is refused. */
  deleteFileInsideRoot(filePath: string): void {
    const target = this._resolveInsideRoot(filePath);
    this._checkFolderChain(path.dirname(target), false);
    fs.rmSync(target);
  }

  /**
   * Resolves a path and returns it rebuilt from the root and its relative path, so the path that's checked
   * is exactly the path that's written (Windows compares paths without case, but a folder can be
   * case-sensitive). Throws for a path outside the root.
   */
  private _resolveInsideRoot(targetPath: string): string {
    const root = path.resolve(this.rootPath);

    if (hasParentFolder(targetPath)) {
      throw new Error(`Can't write to ${targetPath}: it has a ".." folder in it.`);
    }

    const relative = path.relative(root, path.resolve(targetPath));

    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error(`Can't write to ${path.resolve(targetPath)}: it's outside ${root}.`);
    }

    return relative === "" ? root : path.join(root, relative);
  }

  /**
   * Checks each folder from the root down to folderPath (a path from _resolveInsideRoot): each must be a real
   * folder, not a link (or Windows junction, which lstat also reports as a link) or a file. With create, a
   * missing folder is created; without, the check stops there, since nothing below it exists yet.
   */
  private _checkFolderChain(folderPath: string, create: boolean): void {
    const root = path.resolve(this._checkFrom ?? this.rootPath);
    const relative = path.relative(root, folderPath);

    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error(`Can't write to ${folderPath}: it's outside ${root}.`);
    }

    const names = relative === "" ? [] : relative.split(path.sep);
    // Where folders directly in the storage's own root are in `names`, for _followedLinkNames.
    const rootRelative = path.relative(root, path.resolve(this.rootPath));
    const rootDepth = rootRelative === "" ? 0 : rootRelative.split(path.sep).length;
    let current = root;

    for (let index = -1; index < names.length; index++) {
      if (index >= 0) {
        current = path.join(current, names[index]);
      }

      let stat = lstatIfExists(current);

      if (!stat) {
        if (!create) {
          return;
        }

        try {
          // The folders above the root were checked by the tool, so only the root is created recursively.
          fs.mkdirSync(current, { recursive: index < 0 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            throw error;
          }
        }

        stat = fs.lstatSync(current);
      }

      if (
        stat.isSymbolicLink() &&
        index === rootDepth &&
        this._followedLinkNames.includes(names[index].toLowerCase())
      ) {
        // A folder Creator Tools names that the user linked elsewhere (createConfined's followedLinkNames).
        stat = fs.statSync(current);
      }

      if (stat.isSymbolicLink()) {
        throw new Error(
          `Can't write inside ${current}: it's a symbolic link, and writes don't follow links, which can lead ` +
            `outside ${root}. Replace the link with a real folder to write there.`
        );
      }

      if (!stat.isDirectory()) {
        throw new Error(`Can't write inside ${current}: it isn't a folder.`);
      }
    }
  }

  /** Checks the file a write replaces, if there is one, and returns its stats. */
  private _checkFileTarget(target: string): fs.Stats | undefined {
    const stat = lstatIfExists(target);

    if (!stat) {
      return undefined;
    }

    if (stat.isSymbolicLink()) {
      throw new Error(
        `Can't write ${target}: it's a symbolic link, and writes don't follow links, which can lead outside ` +
          `${path.resolve(this.rootPath)}. Replace the link with a regular file to write there.`
      );
    }

    if (!stat.isFile()) {
      throw new Error(`Can't write ${target}: it isn't a regular file.`);
    }

    try {
      // A rename would replace a read-only file, so check first, as an in-place write would.
      fs.accessSync(target, fs.constants.W_OK);
    } catch {
      throw new Error(`Can't write ${target}: it's read-only.`);
    }

    return stat;
  }

  /**
   * Renames a file over another. Windows refuses to replace a file another program has open, often only for
   * a moment (such as during an antivirus scan), so it retries there, briefly: the wait blocks the server.
   */
  private static _renameReplacing(from: string, to: string): void {
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";

        if (process.platform !== "win32" || attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(code)) {
          throw error;
        }

        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  }

  static platformFolderDelimiter = path.sep;

  /**
   * A storage for a deploy destination (a server's pack or world folder, com.mojang, an output folder) whose writes
   * stay inside it (confineWrites). The folder the user or Creator Tools chose is resolved once, here: a path with
   * a ".." folder in it is resolved, since confined writes refuse ".." folders, and, with `followLinkedRoot`, a
   * folder that is itself a link (such as com.mojang moved to another drive) is replaced by the folder it leads to;
   * without it, writes refuse such a folder. Links below it aren't followed, except as `followedLinkNames` allows.
   *
   * - `checkFrom`: a folder above the root that was the one chosen, such as a dedicated server's folder for its
   *   development_behavior_packs. It's resolved instead of the root, and every folder from it down to what a write
   *   changes must be a real folder, so a link at development_behavior_packs or worlds is refused too.
   * - `followedLinkNames`: folders directly in the root, by name, that writes follow when they're links. Only for
   *   names Creator Tools picks, never ones content does: users move folders such as com.mojang's minecraftWorlds
   *   to another drive. Links inside them are still refused.
   */
  static createConfined(
    rootPath: string,
    options: { checkFrom?: string; followLinkedRoot?: boolean; followedLinkNames?: readonly string[] } = {}
  ): NodeStorage {
    // The constructor turns \\server\share into \server\share, a folder on the current drive, so a network or
    // device path is refused rather than written somewhere else.
    for (const given of [rootPath, options.checkFrom]) {
      if (given !== undefined && /^[\\/]{2}/.test(given)) {
        throw new Error(
          `Can't deploy to ${given}: network (UNC) and device paths aren't supported. Use a drive letter or a local folder.`
        );
      }
    }

    const chosen = NodeStorage._normalizePath(options.checkFrom ?? rootPath);
    const resolvedChosen = NodeStorage._resolveChosenFolder(chosen, options.followLinkedRoot === true);
    const root = options.checkFrom
      ? path.join(
          resolvedChosen,
          path.relative(path.resolve(chosen), path.resolve(NodeStorage._normalizePath(rootPath)))
        )
      : resolvedChosen;

    const storage = new NodeStorage(root, "");
    storage.confineWrites = true;
    storage._checkFrom = options.checkFrom ? resolvedChosen : undefined;
    storage._followedLinkNames = (options.followedLinkNames ?? []).map((name) => name.toLowerCase());

    return storage;
  }

  /**
   * The folder to write to for a deploy folder someone chose (`chosen`, normalized as the constructor normalizes
   * it, so what's checked is what's written): resolved when it has a ".." folder in it, or, with `followLink`, when
   * it is itself a link. A link to a network or device path (\\server\share) is left as it is, since the
   * constructor would change that path; confined writes then refuse the link.
   */
  private static _resolveChosenFolder(chosen: string, followLink: boolean): string {
    const resolved = path.resolve(chosen);

    try {
      if (followLink && fs.lstatSync(resolved).isSymbolicLink()) {
        const real = fs.realpathSync.native(resolved);

        if (!/^[\\/]{2}/.test(real)) {
          return real;
        }
      }
    } catch {
      // Nothing there yet (the first write creates it), or a link that leads nowhere, which writes then refuse.
    }

    return hasParentFolder(chosen) ? resolved : chosen;
  }

  /** A key for _replacedFiles: Windows and macOS file systems usually ignore case in names, and Linux's don't. */
  private static _replacedFileKey(filePath: string): string {
    return process.platform === "linux" ? filePath : filePath.toLowerCase();
  }

  /** Under confineWrites, the folder writes are checked from when it's above the root (createConfined's checkFrom). */
  private _checkFrom: string | undefined;

  /** Under confineWrites, lowercase names of folders directly in the root that writes follow when they're links. */
  private _followedLinkNames: readonly string[] = [];

  /**
   * Files writeFileInsideRoot replaced while the storage was watched (see _replacedFileKey), with when the mark expires.
   * Replacing a file renames a new one over it, which the watcher sees as a rename; for these it reports a change,
   * as for a file written in place. A mark expires soon after, so one whose event never comes doesn't linger.
   */
  private _replacedFiles = new Map<string, number>();

  /** Active file system watchers, keyed by watcher ID */
  private _watchers: Map<string, fs.FSWatcher[]> = new Map();

  /** Debounce timers for coalescing rapid file system events */
  private _debounceTimers: Map<string, NodeJS.Timeout> = new Map();

  /** Counter for generating unique watcher IDs */
  private _watcherIdCounter = 0;

  /** Event dispatcher for storage change events */
  #onStorageChange = new EventDispatcher<NodeStorage, IStorageChangeEvent>();

  get folderDelimiter() {
    return path.sep;
  }

  /**
   * Why to refuse changes that plain read-only storage allows, such as creating or moving folders: the
   * readOnlyReason of read-only storage, or undefined (see IStorage.readOnlyReason).
   */
  get strictReadOnlyReason(): string | undefined {
    return this.readOnly ? this.readOnlyReason : undefined;
  }

  get isWatching(): boolean {
    return this._watchers.size > 0;
  }

  public get onStorageChange() {
    return this.#onStorageChange.asEvent();
  }

  constructor(incomingPath: string, name: string) {
    super();

    incomingPath = NodeStorage._normalizePath(incomingPath);

    this.rootPath = incomingPath;
    this.name = name;

    this.rootFolder = new NodeFolder(this, null, incomingPath, name);
  }

  /** A path with this platform's separators, and no doubled ones, as storage roots use it. */
  private static _normalizePath(incomingPath: string): string {
    if (NodeStorage.platformFolderDelimiter === "\\") {
      incomingPath = incomingPath.replace(/\//gi, NodeStorage.platformFolderDelimiter);
      incomingPath = incomingPath.replace(/\\\\/gi, "\\");
    } else if (NodeStorage.platformFolderDelimiter === "/") {
      incomingPath = incomingPath.replace(/\\/gi, NodeStorage.platformFolderDelimiter);
      incomingPath = incomingPath.replace(/\/\//gi, NodeStorage.platformFolderDelimiter);
    }

    return incomingPath;
  }

  joinPath(pathA: string, pathB: string) {
    let fullPath = pathA;

    if (!fullPath.endsWith(NodeStorage.platformFolderDelimiter)) {
      fullPath += NodeStorage.platformFolderDelimiter;
    }

    fullPath += pathB;

    return fullPath;
  }

  static async createFromPath(path: string): Promise<NodeFile | NodeFolder> {
    const lastDot = path.lastIndexOf(".");
    let lastSlash = path.lastIndexOf("/");
    let lastBackslash = path.lastIndexOf("\\");

    if (lastBackslash > lastSlash) {
      lastSlash = lastBackslash;
    }

    if (lastDot > lastSlash) {
      const ns = new NodeStorage(path.substring(0, lastSlash), "");

      return (await ns.rootFolder.ensureFileFromRelativePath(path.substring(lastSlash))) as NodeFile;
    } else {
      const ns = new NodeStorage(path, "");

      return ns.rootFolder;
    }
  }

  static async createFromPathIncludingZip(path: string): Promise<IFolder | undefined> {
    const content = await NodeStorage.createFromPath(path);

    if (
      content instanceof NodeFile &&
      (path.endsWith(".mcpack") ||
        path.endsWith(".mcaddon") ||
        path.endsWith(".mcworld") ||
        path.endsWith(".zip") ||
        path.endsWith(".mcproject"))
    ) {
      const zs = await ZipStorage.loadFromFile(content);

      return zs?.rootFolder;
    }

    if (content instanceof NodeFolder) {
      return content;
    }

    return undefined;
  }

  static getParentFolderPath(parentPath: string) {
    const lastDelim = parentPath.lastIndexOf(this.platformFolderDelimiter);

    if (lastDelim < 0) {
      return parentPath;
    }

    return parentPath.substring(0, lastDelim);
  }

  public static ensureEndsWithDelimiter(pth: string) {
    if (!pth.endsWith(NodeStorage.platformFolderDelimiter)) {
      pth = pth + NodeStorage.platformFolderDelimiter;
    }

    return pth;
  }

  public static ensureStartsWithDelimiter(pth: string) {
    if (!pth.startsWith(NodeStorage.platformFolderDelimiter)) {
      pth = NodeStorage.platformFolderDelimiter + pth;
    }

    return pth;
  }

  async getAvailable() {
    this.available = true;

    return this.available;
  }

  /**
   * Start watching the storage for file system changes.
   * Uses Node.js fs.watch() with recursive option where supported.
   *
   * @returns A unique watcher ID that can be used to stop this watcher
   */
  startWatching(): string {
    const watcherId = `watcher-${++this._watcherIdCounter}`;
    const watchers: fs.FSWatcher[] = [];

    try {
      // Create a recursive watcher on the root path
      const watcher = fs.watch(this.rootPath, { recursive: true, persistent: false }, (eventType, filename) => {
        if (filename) {
          this._handleWatchEvent(watcherId, eventType, filename);
        }
      });

      watcher.on("error", (err) => {
        Log.debug(`Watcher error for ${this.rootPath}: ${err.message}`);
      });

      watchers.push(watcher);
      this._watchers.set(watcherId, watchers);

      Log.verbose(`Started watching ${this.rootPath} with ID ${watcherId}`);
    } catch (err: any) {
      Log.debug(`Failed to start watcher for ${this.rootPath}: ${err.message}`);
    }

    return watcherId;
  }

  /**
   * Stop a specific watcher by ID.
   */
  stopWatching(watcherId: string): void {
    const watchers = this._watchers.get(watcherId);
    if (watchers) {
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch (e) {
          // Ignore close errors
        }
      }
      this._watchers.delete(watcherId);

      if (this._watchers.size === 0) {
        this._replacedFiles.clear();
      }

      Log.verbose(`Stopped watcher ${watcherId} for ${this.rootPath}`);
    }
  }

  /**
   * Stop all watchers on this storage.
   */
  stopAllWatching(): void {
    for (const watchers of this._watchers.values()) {
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch (e) {
          // Ignore close errors
        }
      }
    }
    this._watchers.clear();
    this._replacedFiles.clear();

    // Clear all debounce timers
    for (const timer of this._debounceTimers.values()) {
      clearTimeout(timer);
    }
    this._debounceTimers.clear();

    Log.verbose(`Stopped all watchers for ${this.rootPath}`);
  }

  /**
   * Handle a file system watch event with debouncing.
   */
  private _handleWatchEvent(watcherId: string, eventType: string, filename: string): void {
    // Create a debounce key based on the filename
    const debounceKey = `${watcherId}:${filename}`;

    // Clear any existing debounce timer for this path
    const existingTimer = this._debounceTimers.get(debounceKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    // Set a new debounce timer
    const timer = setTimeout(() => {
      this._debounceTimers.delete(debounceKey);
      this._processWatchEvent(eventType, filename);
    }, WATCHER_DEBOUNCE_MS);

    this._debounceTimers.set(debounceKey, timer);
  }

  /**
   * Process a debounced file system event.
   */
  private async _processWatchEvent(eventType: string, filename: string): Promise<void> {
    // writeFileInsideRoot's temporary files come and go within one write.
    if (/^\.mct-[0-9a-f-]{12}\.tmp$/.test(path.basename(filename))) {
      return;
    }

    try {
      const fullPath = path.join(this.rootPath, filename);
      const relativePath = "/" + filename.replace(/\\/g, "/");

      // Check if the path exists
      const exists = fs.existsSync(fullPath);

      // Determine if it's a file or folder
      let isFile = true;
      let isDirectory = false;

      if (exists) {
        try {
          const stat = fs.statSync(fullPath);
          isFile = stat.isFile();
          isDirectory = stat.isDirectory();
        } catch (e) {
          // If we can't stat it, assume it was removed
          isFile = true;
        }
      }

      // Determine change type
      let changeType: "added" | "modified" | "removed";
      if (!exists) {
        changeType = "removed";
      } else if (eventType === "rename") {
        // "rename" can mean added or removed - we check existence above. A file writeFileInsideRoot replaced
        // was changed, as a file written in place would be.
        const replacedKey = NodeStorage._replacedFileKey(path.resolve(fullPath));
        const markExpires = this._replacedFiles.get(replacedKey);
        this._replacedFiles.delete(replacedKey);
        changeType = markExpires !== undefined && markExpires >= Date.now() ? "modified" : "added";
      } else {
        changeType = "modified";
      }

      // Create and dispatch the storage change event
      const changeEvent: IStorageChangeEvent = {
        changeType,
        path: relativePath,
        isFile,
        timestamp: new Date(),
        source: "fswatch",
      };

      this.#onStorageChange.dispatch(this, changeEvent);

      // Also dispatch the appropriate specific event
      if (isFile) {
        if (changeType === "removed") {
          this.notifyFileRemoved(relativePath);
        } else if (changeType === "added") {
          // Get or create the file and notify
          const file = await this.rootFolder.getFileFromRelativePath(relativePath);
          if (file) {
            this.notifyFileAdded(file);
          }
        } else {
          // Modified - reload and notify
          const file = await this.rootFolder.getFileFromRelativePath(relativePath);
          if (file) {
            await file.scanForChanges();
          }
        }
      } else if (isDirectory) {
        if (changeType === "removed") {
          // Folder removed - find and notify
          this.notifyFolderRemoved({ storageRelativePath: relativePath, name: path.basename(filename) } as any);
        } else if (changeType === "added") {
          // Folder added
          const folder = await this.rootFolder.getFolderFromRelativePath(relativePath);
          if (folder) {
            this.notifyFolderAdded(folder);
          }
        }
      }

      Log.verbose(`Storage change: ${changeType} ${isFile ? "file" : "folder"} ${relativePath}`);
    } catch (err: any) {
      Log.debug(`Error processing watch event for ${filename}: ${err.message}`);
    }
  }
}
