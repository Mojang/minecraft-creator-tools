import type Project from "../../app/Project";
import IFile, { FileUpdateType } from "../../storage/IFile";
import StorageUtilities from "../../storage/StorageUtilities";
import {
  DEFAULT_EMIT_TIMEOUT_MS,
  emitTypeScriptFile,
  TypeScriptEmitMonaco,
  TypeScriptEmitStatus,
} from "./TypeScriptEmitter";

/**
 * Compiles project TypeScript files into their JavaScript twins under `lib/scripts`.
 *
 * The script editor compiles in the background, so compiles of the same file can overlap,
 * a file can be renamed while it compiles, and an editor can close or switch projects
 * while its compiles run. Each compile is checked right before it writes: one superseded
 * by a newer compile of the same file, whose file was renamed since it started, or that
 * was cancelled is dropped, so it can't overwrite newer output, write under the old name,
 * or write after its editor has gone. Read-only projects and files outside the scripts
 * folder are skipped. It returns a status instead of throwing, so the caller can report
 * a failure.
 */

export enum TypeScriptLibCompileStatus {
  written,
  skipped,
  failed,
}

export interface ITypeScriptLibCompileResult {
  status: TypeScriptLibCompileStatus;
  error?: string;
}

export type TypeScriptLibProject = Pick<
  Project,
  "projectFolder" | "ensureDefaultScriptsFolder" | "ensureLibScriptsFolder"
>;

export interface ITypeScriptLibCompileOptions {
  /** Saves the JavaScript file after updating it. */
  save: boolean;
  /** Identifies the caller in the file's update event. */
  sourceId?: string;
}

export default class TypeScriptLibCompiler {
  private _latestCompileIds = new Map<IFile, number>();
  private _compileCount = 0;
  private readonly _emitTimeoutMs: number;

  constructor(emitTimeoutMs: number = DEFAULT_EMIT_TIMEOUT_MS) {
    this._emitTimeoutMs = emitTimeoutMs;
  }

  /** Drops the output of every compile in progress, for when the editor closes or switches projects. */
  cancelAll() {
    this._latestCompileIds.clear();
  }

  async compile(
    monaco: TypeScriptEmitMonaco,
    project: TypeScriptLibProject,
    file: IFile,
    options: ITypeScriptLibCompileOptions
  ): Promise<ITypeScriptLibCompileResult> {
    const compileId = ++this._compileCount;
    this._latestCompileIds.set(file, compileId);

    try {
      if (project.projectFolder?.storage.readOnly) {
        return { status: TypeScriptLibCompileStatus.skipped };
      }

      const scriptsFolder = await project.ensureDefaultScriptsFolder();

      // Only scripts under the scripts folder have a twin in lib/scripts.
      const scriptPath = file.getFolderRelativePath(scriptsFolder);

      if (!scriptPath || scriptsFolder.storage.readOnly) {
        return { status: TypeScriptLibCompileStatus.skipped };
      }

      // Compared by storage path: different names can map to the same Monaco URI.
      const sourcePath = file.storageRelativePath;
      const result = await emitTypeScriptFile(monaco, file, {
        timeoutMs: this._emitTimeoutMs,
        isCancelled: () => !this._isCurrent(file, compileId, sourcePath),
      });

      if (!this._isCurrent(file, compileId, sourcePath)) {
        return { status: TypeScriptLibCompileStatus.skipped };
      }

      if (result.status === TypeScriptEmitStatus.failed) {
        return { status: TypeScriptLibCompileStatus.failed, error: result.error };
      }

      if (result.status !== TypeScriptEmitStatus.emitted || result.javaScript === undefined) {
        return { status: TypeScriptLibCompileStatus.skipped };
      }

      const jsPath = getJavaScriptPath(scriptPath);
      const jsFolderPath = StorageUtilities.getFolderPath(jsPath);
      const libScriptsFolder = await project.ensureLibScriptsFolder();

      if (!this._isCurrent(file, compileId, sourcePath)) {
        return { status: TypeScriptLibCompileStatus.skipped };
      }

      const jsFolder =
        jsFolderPath.length > 1 ? await libScriptsFolder.ensureFolderFromRelativePath(jsFolderPath) : libScriptsFolder;

      // Checked again before the folder is created and before the JavaScript file is created,
      // so a dropped compile doesn't leave an empty folder or file behind.
      if (jsFolder.storage.readOnly || !this._isCurrent(file, compileId, sourcePath)) {
        return { status: TypeScriptLibCompileStatus.skipped };
      }

      await jsFolder.ensureExists();
      await jsFolder.load();

      // The text may have changed while the output folder loaded; a later compile covers that.
      if (!this._isCurrent(file, compileId, sourcePath) || file.content !== result.source) {
        return { status: TypeScriptLibCompileStatus.skipped };
      }

      const jsFile = jsFolder.ensureFile(StorageUtilities.getLeafName(jsPath));

      jsFile.setContentIfSemanticallyDifferent(result.javaScript, FileUpdateType.versionlessEdit, options.sourceId);

      if (options.save) {
        await jsFile.saveContent();
      }

      return { status: TypeScriptLibCompileStatus.written };
    } catch (e: any) {
      if (!this._isLatest(file, compileId)) {
        return { status: TypeScriptLibCompileStatus.skipped };
      }

      return { status: TypeScriptLibCompileStatus.failed, error: e?.message ?? String(e) };
    } finally {
      if (this._isLatest(file, compileId)) {
        this._latestCompileIds.delete(file);
      }
    }
  }

  private _isLatest(file: IFile, compileId: number) {
    return this._latestCompileIds.get(file) === compileId;
  }

  /**
   * Whether this is still the newest compile of the file, and the file is still at the path it
   * started at, and still the file there (not one deleted and replaced by a new file).
   */
  private _isCurrent(file: IFile, compileId: number, sourcePath: string) {
    return (
      this._isLatest(file, compileId) &&
      file.storageRelativePath === sourcePath &&
      file.parentFolder.files[StorageUtilities.canonicalizeName(file.name)] === file
    );
  }
}

function getJavaScriptPath(scriptPath: string) {
  return scriptPath.toLowerCase().endsWith(".ts") ? scriptPath.substring(0, scriptPath.length - 3) + ".js" : scriptPath;
}
