import VsFsFolder from "./VsFsFolder";
import StorageBase from "../storage/StorageBase";
import IStorage from "../storage/IStorage";
import * as vscode from "vscode";
import VsFsFile from "./VsFsFile";
import IFile, { FileUpdateType } from "../storage/IFile";
import StorageUtilities from "../storage/StorageUtilities";
import { getStorageRelativePath } from "./WatchedUriPath";
import { detachDeletedFolder } from "./DeletedFolderDetach";
import { loadCreatedFile } from "./CreatedFileLoad";
import WatcherEventQueue from "./WatcherEventQueue";

/**
 * Storage over a VS Code workspace folder (or other vscode.Uri root).
 *
 * When watching, a recursive file system watcher keeps the loaded folder tree in
 * sync with disk and raises the StorageBase events that Project, the language
 * providers, and the validation cache subscribe to. Changes under folders that
 * project scans skip (node_modules, dot folders, ...) are ignored so a package
 * install doesn't flood the project with events. Edits that are not yet saved are
 * not reflected: files always reload from disk. Watcher events are applied one at a
 * time in delivery order (see WatcherEventQueue) so an older event's asynchronous
 * work can't overwrite the result of a newer one.
 */
export default class VsFsStorage extends StorageBase implements IStorage, vscode.Disposable {
  path: string;
  name: string;

  rootFolder: VsFsFolder;

  private _disposables: vscode.Disposable[] = [];
  private _watcherEvents = new WatcherEventQueue();

  constructor(context: vscode.ExtensionContext, path: string, name: string, watch: boolean = true) {
    super();

    this.path = path;
    this.name = name;

    this.fileChange = this.fileChange.bind(this);
    this.fileCreate = this.fileCreate.bind(this);
    this.fileDelete = this.fileDelete.bind(this);

    this.rootFolder = new VsFsFolder(this, null, path);

    if (watch) {
      const fileSystemWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(this.rootFolder.uri, "**/*")
      );

      this._disposables.push(
        fileSystemWatcher,
        fileSystemWatcher.onDidChange(this.fileChange),
        fileSystemWatcher.onDidCreate(this.fileCreate),
        fileSystemWatcher.onDidDelete(this.fileDelete)
      );

      context.subscriptions.push(this);
    }
  }

  dispose() {
    this._watcherEvents.dispose();

    for (const disposable of this._disposables) {
      disposable.dispose();
    }

    this._disposables = [];
  }

  /** Maps a watcher URI to a storage-relative path, or undefined when it should be ignored. */
  private _getWatchedRelativePath(uri: vscode.Uri): string | undefined {
    const relativePath = getStorageRelativePath(this.rootFolder.uri, uri);

    if (!relativePath) {
      return undefined;
    }

    const folderNames = relativePath.split("/").slice(1, -1);

    if (folderNames.some((folderName) => StorageUtilities.isIgnorableFolder(folderName))) {
      return undefined;
    }

    return relativePath;
  }

  fileChange(uri: vscode.Uri) {
    const relativePath = this._getWatchedRelativePath(uri);

    if (!relativePath) {
      return;
    }

    void this._watcherEvents.enqueue(`reload changed file ${relativePath}`, async () => {
      const file = await this.rootFolder.getFileFromRelativePath(relativePath);

      if (file) {
        // Reload first so subscribers see the new content. externalChange makes Project drop the item's parsed
        // state, so validation reads the new bytes instead of the previously loaded definition.
        await (file as VsFsFile).reload();
        this.notifyFileContentsUpdated({
          file: file as IFile,
          updateType: FileUpdateType.externalChange,
          priorVersion: undefined,
        });
      }
    });
  }

  fileCreate(uri: vscode.Uri) {
    const relativePath = this._getWatchedRelativePath(uri);

    if (!relativePath) {
      return;
    }

    void this._watcherEvents.enqueue(`load created file ${relativePath}`, () =>
      loadCreatedFile(this.rootFolder, relativePath, {
        listDirectoryFiles: async () => {
          const type = (await vscode.workspace.fs.stat(uri)).type;
          if ((type & vscode.FileType.Directory) === 0) return undefined;
          // A link to a folder can lead outside the workspace or loop; a full load doesn't follow one either.
          if (type & vscode.FileType.SymbolicLink) return [];
          // A created node_modules (an npm install) or other ignorable folder holds nothing to load.
          if (StorageUtilities.isIgnorableFolder(StorageUtilities.getLeafName(relativePath))) return [];
          return this._listWatchedFiles(uri, relativePath);
        },
        reload: (file) => (file as VsFsFile).reload(),
        notifyFileAdded: (file) => this.notifyFileAdded(file),
      })
    );
  }

  /**
   * Storage-relative paths of the files beneath a folder, skipping folders the watcher ignores (node_modules, ...)
   * and links to folders, which can lead outside the workspace or loop.
   */
  private async _listWatchedFiles(folder: vscode.Uri, relativePath: string): Promise<string[]> {
    const files: string[] = [];

    for (const [name, type] of await vscode.workspace.fs.readDirectory(folder)) {
      const childPath = `${relativePath}/${name}`;

      if (type & vscode.FileType.Directory) {
        if (type & vscode.FileType.SymbolicLink) {
          continue;
        }

        if (!StorageUtilities.isIgnorableFolder(name)) {
          files.push(...(await this._listWatchedFiles(vscode.Uri.joinPath(folder, name), childPath)));
        }
      } else if (type & vscode.FileType.File) {
        files.push(childPath);
      }
    }

    return files;
  }

  fileDelete(uri: vscode.Uri) {
    const relativePath = this._getWatchedRelativePath(uri);

    if (!relativePath) {
      return;
    }

    void this._watcherEvents.enqueue(`remove deleted file ${relativePath}`, async () => {
      // A deleted directory may arrive as a single event, so drop every loaded file under it. The path is already
      // gone from disk, so the folder is only detached from the loaded tree.
      const deletedFolder = this.rootFolder.getFolderFromRelativePathLocal(relativePath);

      if (deletedFolder) {
        detachDeletedFolder(deletedFolder, (storageRelativePath) => this.notifyFileRemoved(storageRelativePath));
        return;
      }

      const file = await this.rootFolder.getFileFromRelativePath(relativePath);

      if (file) {
        this.notifyFileRemoved((file as IFile).storageRelativePath);
        await file.deleteThisFile();
      }
    });
  }

  async getAvailable() {
    this.available = true;

    return this.available;
  }
}
