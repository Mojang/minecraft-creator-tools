// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ProjectBuild bundles a project's TypeScript scripts into the JavaScript file its behavior pack's
 * script module names (such as scripts/main.js), with esbuild-wasm. Exports and deploys run it through
 * ProjectExporter.prepareProject, then copy the bundle into the pack with syncToBehaviorPack.
 *
 * - The bundle is written to dist/scripts/ in the project, at the entry's path under scripts/.
 * - esbuild runs with `write: false` and `logLevel: "silent"`. In Node.js (the CLI, including `mct serve`
 *   and `mct mcp`), esbuild-wasm runs in a child process that shares the CLI's stdout and
 *   stderr. With its defaults there, it printed the bundle to stdout instead of returning it, so
 *   exports shipped no bundle and `--json` output broke. Its own error log also crashed the child when
 *   stderr was a file. Browsers and VS Code (src/vscode/esbuildLazy.ts) run esbuild's browser build,
 *   which already defaulted to `write: false`.
 * - Files load from the project's scripts/ folder through the "ct" esbuild namespace, whose paths start
 *   at that folder ("/main.ts", "/lib/index.ts"). resolveFile resolves each import to the file that
 *   holds it: a relative import from the importing file's folder (resolveImportPath), the .ts source
 *   before the .js it compiles to (getSourceCandidates). So a file's own imports resolve from its
 *   folder, and two spellings of one import are one module. Other @minecraft/* modules stay external;
 *   @minecraft/math and @minecraft/vanilla-data are bundled from data/libs.json, since the game doesn't
 *   provide them.
 * - When scripts/ has no source for the manifest's entry but the behavior pack has the entry file
 *   itself, there's nothing to build: the pack keeps its own scripts.
 * - Every build problem goes to errorMessages, as "scripts/main.ts:3:5: <problem>" where esbuild
 *   gives a location, and sets isInErrorState, so callers fail the export instead of shipping a pack
 *   without its scripts. That includes an import whose file doesn't exist, which used to load as an
 *   empty module.
 */

import BehaviorManifestDefinition from "../minecraft/BehaviorManifestDefinition";
import Database from "../minecraft/Database";
import Log from "../core/Log";
import IFolder from "../storage/IFolder";
import StorageUtilities from "../storage/StorageUtilities";
import Project from "./Project";
import * as esbuild from "esbuild-wasm";
import ITypeDefCatalog from "../minecraft/ITypeDefCatalog";
import { IErrorMessage, IErrorable } from "../core/IErrorable";
import { StatusTopic } from "./Status";
import { ProjectItemType } from "./IProjectItemData";
import IFile, { FileUpdateType } from "../storage/IFile";

/** What exports leave out when they copy a behavior pack (ProjectExporter), besides folders such as test/. */
export const BehaviorPackCopyExclusions = [
  "mcworlds",
  "db",
  "level.dat",
  "level.dat_old",
  "levelname.txt",
  "behavior_packs",
  "resource_packs",
  "*.ts",
];

export default class ProjectBuild implements IErrorable {
  private project: Project;
  private mainScriptsFolder: IFolder | undefined = undefined;
  private libs: ITypeDefCatalog | null = null;
  private distScriptsFolder: IFolder | undefined = undefined;
  private entry: string | undefined = undefined;

  private static isInitialized = false;

  constructor(projectIn: Project) {
    this.project = projectIn;

    this.resolveFile = this.resolveFile.bind(this);
    this.loadFile = this.loadFile.bind(this);
  }

  isInErrorState?: boolean;
  errorMessages?: IErrorMessage[];

  /** The bundle's path in dist/scripts/ (such as "/main.js"), once build() has written it. */
  emittedEntryPath?: string;

  /** The esbuild namespace of the project's script files, which esbuild puts before their paths in messages. */
  private static readonly namespace = "ct";

  /** The libraries bundled from data/libs.json (@minecraft/math, @minecraft/vanilla-data): the game doesn't provide them. */
  private get bundledLibraryNames(): string[] {
    return this.libs?.typeDefs.map((typeDef) => typeDef.name) ?? [];
  }

  /**
   * Resolves each import to the file that holds it, such as "/lib/index.ts" for "./lib" in "/main.ts", so that file's
   * own imports resolve from its folder and two spellings of one import ("./state", "./state.js") are one module.
   */
  async resolveFile(resolve: esbuild.OnResolveArgs): Promise<esbuild.OnResolveResult> {
    if (this.bundledLibraryNames.includes(resolve.path)) {
      return { path: resolve.path, namespace: ProjectBuild.namespace };
    }

    if (Database.minecraftModuleNames.includes(resolve.path)) {
      return {
        external: true,
        namespace: ProjectBuild.namespace,
      };
    }

    const path = ProjectBuild.resolveImportPath(resolve.path, resolve.importer);

    if (path === undefined) {
      return this._getErrorResponse(
        "esb-outsidescripts",
        "Couldn't import '" + resolve.path + "': scripts can only import files in scripts/"
      );
    }

    if (!path.startsWith("/")) {
      return this._getErrorResponse(
        "esb-importnotfound",
        "Couldn't find the module '" + resolve.path + "': scripts can import files in scripts/ and @minecraft modules"
      );
    }

    for (const candidate of ProjectBuild.getSourceCandidates(path)) {
      if (await this._getScriptFile(candidate)) {
        return { path: candidate, namespace: ProjectBuild.namespace };
      }
    }

    return this._getErrorResponse("esb-filenotfound", "Couldn't find the script 'scripts" + path + "'");
  }

  /**
   * The path, from the scripts/ folder, of an import: a relative import is resolved against the folder of the file
   * that imports it, so "./b" in "/lib/a.ts" is "/lib/b", and "." and ".." in a path that starts with "/" (such as
   * the entry "/main.js") are resolved too. A module name, such as "@minecraft/math", stays as it is. Undefined when
   * the path would leave scripts/.
   */
  static resolveImportPath(importPath: string, importer: string): string | undefined {
    importPath = importPath.replace(/\\/g, "/");

    const isRelative =
      importPath === "." || importPath === ".." || importPath.startsWith("./") || importPath.startsWith("../");

    if (!isRelative && !importPath.startsWith("/")) {
      return importPath;
    }

    const segments = isRelative
      ? importer
          .substring(0, importer.lastIndexOf("/") + 1)
          .split("/")
          .filter((segment) => segment.length > 0)
      : [];

    for (const segment of importPath.split("/")) {
      if (segment === "..") {
        if (segments.length === 0) {
          return undefined;
        }

        segments.pop();
      } else if (segment !== "." && segment.length > 0) {
        segments.push(segment);
      }
    }

    const path = "/" + segments.join("/");

    // A folder import, such as "." or "./lib/", loads only the folder's index file.
    const isFolder = importPath === "." || importPath === ".." || importPath.endsWith("/");

    return isFolder && path !== "/" ? path + "/" : path;
  }

  /**
   * The files, from the scripts/ folder, that can hold an import's source, in the order resolveFile tries them.
   * TypeScript imports name the .js file they compile to, or no extension, so both find the .ts source first. Only
   * the file name's extension counts, so "./v1.2/util" and "./player.service" are files without one.
   */
  static getSourceCandidates(path: string): string[] {
    const folderEnd = path.lastIndexOf("/") + 1;
    const name = path.substring(folderEnd);
    const dot = name.lastIndexOf(".");
    const extension = dot > 0 ? name.substring(dot + 1).toLowerCase() : "";

    if (name.length === 0) {
      return [path + "index.ts", path + "index.js"];
    }

    if (extension === "js") {
      return [path.substring(0, folderEnd) + name.substring(0, dot) + ".ts", path];
    }

    if (extension === "ts") {
      return [path];
    }

    const asFile = extension === "" ? [] : [path];

    return [...asFile, path + ".ts", path + ".js", path + "/index.ts", path + "/index.js"];
  }

  /**
   * The file at a path from the scripts/ folder (such as "/lib/a.ts"), without adding an empty file for a path that
   * doesn't exist (an export would try to copy it into the pack). Folders that listings leave out, such as test/, are
   * looked up directly.
   */
  private async _getScriptFile(path: string): Promise<IFile | undefined> {
    // Paths come from resolveImportPath, so "." and ".." are already resolved; this keeps any other path in scripts/.
    if (
      !this.mainScriptsFolder ||
      !path.startsWith("/") ||
      path.split("/").some((name) => name === "." || name === ".." || name.includes("\\"))
    ) {
      return undefined;
    }

    const listed = await this.mainScriptsFolder.getFileFromRelativePath(path);

    if (listed && (await ProjectBuild._isRealFile(listed))) {
      return listed;
    }

    const names = path.split("/").filter((name) => name.length > 0);

    // Other storages, such as a .zip, list these folders, so the lookup above already found what's there.
    if (
      !this.mainScriptsFolder.storage.listingHidesIgnorableFolders ||
      !names.slice(0, -1).some((name) => StorageUtilities.isIgnorableFolder(name))
    ) {
      return undefined;
    }

    let folder = this.mainScriptsFolder;

    for (const name of names.slice(0, -1)) {
      if (!folder.isLoaded) {
        await folder.load();
      }

      // Folders and files are keyed by StorageUtilities.canonicalizeName ("constructor" is "__constructor").
      let child = folder.folders[StorageUtilities.canonicalizeName(name)];

      if (!child && StorageUtilities.isIgnorableFolder(name)) {
        child = await this._getHiddenFolder(folder, name);
      } else if (child && !(await child.exists())) {
        child = undefined;
      }

      if (!child) {
        return undefined;
      }

      folder = child;
    }

    if (!folder.isLoaded) {
      await folder.load();
    }

    const file = folder.files[StorageUtilities.canonicalizeName(names[names.length - 1])];

    return file && (await ProjectBuild._isRealFile(file)) ? file : undefined;
  }

  /** Handles for folders that listings leave out, by parent folder and name; see _getHiddenFolder. */
  private hiddenFolders = new Map<IFolder, Map<string, Promise<IFolder | undefined>>>();

  /**
   * A folder that the parent's listing leaves out, such as test/, if it exists. Its handle is taken out of the
   * project's folder tree at once, before anything else runs, so no other lookup can reach it (getFileFromRelativePath
   * would create it on disk) while exists() checks it without creating it, and a missing folder leaves no trace. This
   * build keeps the handle and its listing, so later imports from the folder don't list it again.
   */
  private _getHiddenFolder(parent: IFolder, name: string): Promise<IFolder | undefined> {
    let byName = this.hiddenFolders.get(parent);

    if (!byName) {
      byName = new Map();
      this.hiddenFolders.set(parent, byName);
    }

    const key = StorageUtilities.canonicalizeName(name);
    let folder = byName.get(key);

    if (!folder) {
      const handle = parent.ensureFolder(name);
      parent.removeFolder(name);
      // The listing is part of what's kept, so concurrent imports from the folder share one.
      folder = handle.exists().then(async (exists) => {
        if (!exists) {
          return undefined;
        }

        await handle.load();
        return handle;
      });
      byName.set(key, folder);
    }

    return folder;
  }

  /** Other code can add a file object for a path that doesn't exist; only one with content or on disk counts. */
  private static async _isRealFile(file: IFile): Promise<boolean> {
    return (file.isContentLoaded && typeof file.content === "string") || (await file.exists());
  }

  _pushError(message: string) {
    this.isInErrorState = true;
    if (!this.errorMessages) {
      this.errorMessages = [];
    }

    this.errorMessages.push({ message: message });
  }

  /** An error for esbuild to report; the build's failure then adds it to errorMessages. */
  _getErrorResponse(id: string, message: string) {
    return {
      errors: [
        {
          id: id,
          text: message,
        },
      ],
    };
  }

  getTypeDefContentFor(name: string, isTs: boolean): esbuild.OnLoadResult {
    if (!this.libs) {
      return this._getErrorResponse("esb-typenotfound", "Could not find typedef '" + name + "'");
    }

    for (const typeDef of this.libs.typeDefs) {
      if (typeDef.name === name) {
        return {
          contents: typeDef.content.join("\n"),
          loader: isTs ? "ts" : "js",
        };
      }
    }

    return this._getErrorResponse("esb-typenotfound", "Could not find typedef '" + name + "'");
  }

  get isBuildable() {
    return this.project && this.project.projectFolder !== undefined;
  }

  getHasBuildableElements() {
    for (const projectItem of this.project.items) {
      if (projectItem.itemType === ProjectItemType.ts) {
        return true;
      }
    }

    return false;
  }

  async loadFile(build: esbuild.OnLoadArgs): Promise<esbuild.OnLoadResult> {
    if (
      !this.project ||
      !this.project.projectFolder ||
      !this.mainScriptsFolder ||
      !this.distScriptsFolder ||
      !this.libs
    ) {
      return this._getErrorResponse("esb-uninit", "Project does not have buildable elements.");
    }

    if (build.path === "@minecraft/vanilla-data") {
      return this.getTypeDefContentFor("@minecraft/vanilla-data", true);
    } else if (build.path === "@minecraft/math") {
      return this.getTypeDefContentFor("@minecraft/math", false);
    }

    // resolveFile gave the path of a file that exists.
    const file = await this._getScriptFile(build.path);

    if (!file) {
      return this._getErrorResponse("esb-filenotfound", "Couldn't find the script 'scripts" + build.path + "'");
    }

    // Use existing in-memory content if already loaded (it may have been modified by the editor)
    // Only load from storage if not yet loaded
    if (!file.isContentLoaded) {
      await file.loadContent(true);
    }

    if (typeof file.content !== "string") {
      return this._getErrorResponse("esb-notscript", "Couldn't read the script 'scripts" + build.path + "'");
    }

    const extension = StorageUtilities.getTypeFromName(build.path);

    return {
      contents: file.content,
      loader: extension === "js" ? "js" : extension === "json" ? "json" : "ts",
    };
  }

  async build() {
    if (!this.isBuildable) {
      return;
    }

    if (!this.getHasBuildableElements()) {
      return;
    }

    const operId = await this.project.creatorTools.notifyOperationStarted(
      "Script building '" + this.project.name + "'"
    );

    // End the operation on every path, including early returns and exceptions, or the status
    // area keeps showing it as active.
    let completionMessage: string | undefined;
    try {
      completionMessage = await this._buildScripts();
    } finally {
      await this.project.creatorTools?.notifyOperationEnded(
        operId,
        completionMessage,
        StatusTopic.scriptBuild,
        this.isInErrorState
      );
    }
  }

  /** Builds the scripts; returns the status message to end the build operation with, if any. */
  private async _buildScripts(): Promise<string | undefined> {
    const defaultBehaviorPack = await this.project.getDefaultBehaviorPack();

    if (defaultBehaviorPack === undefined) {
      return;
    }

    const behaviorPackDefinition = await defaultBehaviorPack.ensureManifest();

    if (!behaviorPackDefinition || !(behaviorPackDefinition instanceof BehaviorManifestDefinition)) {
      return;
    }

    const scriptModule = behaviorPackDefinition.getScriptModule();
    const libScriptsFolder = this.project.getLibScriptsFolder();
    this.mainScriptsFolder = await this.project.getMainScriptsFolder();

    if (scriptModule && scriptModule.entry !== undefined && typeof scriptModule.entry !== "string") {
      this._pushError(
        "The script module's entry in the behavior pack's manifest.json isn't a path. Set it to a path in scripts/, " +
          "such as scripts/main.js."
      );
      return "Unable to continue script building '" + this.project.name + "'";
    }

    if (scriptModule && scriptModule.entry && libScriptsFolder) {
      // "scripts/main.js" (or "./scripts/main.js") is "/main.js" from the scripts/ folder.
      let packEntry = scriptModule.entry.replace(/\\/g, "/");
      packEntry = packEntry.startsWith("./") ? packEntry.substring(2) : packEntry;

      // The bundle is written at this path, so it mustn't climb out of scripts/ ("scripts/../main.js").
      if (packEntry.length === 0 || packEntry.endsWith("/") || packEntry.split("/").some((name) => name === "..")) {
        this._pushError(
          "The script entry '" +
            scriptModule.entry +
            "' in the behavior pack's manifest.json isn't a path to a file in the pack. Set it to a path in " +
            "scripts/, such as scripts/main.js."
        );
        return "Unable to continue script building '" + this.project.name + "'";
      }

      const isInScripts = packEntry.toLowerCase().startsWith("scripts/");
      this.entry = isInScripts ? ProjectBuild.resolveImportPath(packEntry.substring(7), "") : undefined;

      // TypeScript elsewhere in the project doesn't make the build replace a script the behavior pack has itself.
      const normalizedPackEntry = isInScripts && this.entry ? "scripts" + this.entry : packEntry;

      if (!(await this._hasEntrySource()) && (await this._isInBehaviorPack(normalizedPackEntry))) {
        return undefined;
      }

      const entry = this.entry;

      if (!isInScripts || !entry) {
        this._pushError(
          "The script entry '" +
            scriptModule.entry +
            "' in the behavior pack's manifest.json isn't in scripts/, so it can't be built. " +
            "Set it to a path in scripts/, such as scripts/main.js."
        );
        return "Unable to continue script building '" + this.project.name + "'";
      }

      this.libs = await Database.getLibs();

      this.distScriptsFolder = await this.project.ensureDistBuildScriptsFolder();

      if (!this.libs) {
        this._pushError("Couldn't load the script library catalog (data/libs.json), so the scripts weren't built.");
        return "Unable to continue script building '" + this.project.name + "'";
      }

      if (!ProjectBuild.isInitialized) {
        try {
          // In Node.js, esbuild-wasm auto-locates its .wasm file from the
          // package directory — no wasmURL needed. In browsers, wasmURL must
          // point to the .wasm file served by the web server.
          const isNodeJs = typeof process !== "undefined" && process.versions?.node;
          if (isNodeJs) {
            await esbuild.initialize({});
          } else {
            await esbuild.initialize({
              wasmURL: "./dist/esbuild-wasm/esbuild.wasm",
            });
          }
        } catch (e: any) {
          this._pushError("Failed to initialize build system: " + e.toString());
          return "Unable to continue script building '" + this.project.name + "'";
        }

        ProjectBuild.isInitialized = true;
      }

      const me = this;

      try {
        const result = await esbuild.build({
          bundle: true,
          entryPoints: [entry],
          format: "esm",
          external: Database.minecraftModuleNames.filter((name) => !this.bundledLibraryNames.includes(name)),
          // Return the bundle in outputFiles rather than printing it to stdout (Node.js's default), and report
          // problems only through the result, since esbuild's own log goes straight to the process's stderr.
          write: false,
          logLevel: "silent",
          plugins: [
            {
              name: ProjectBuild.namespace,
              setup(build) {
                build.onResolve({ filter: /.*/ }, me.resolveFile);
                build.onLoad({ filter: /.*/, namespace: ProjectBuild.namespace }, me.loadFile);
              },
            },
          ],
        });

        // A warning-level log, so the CLI shows it on stderr.
        for (const warning of result.warnings) {
          Log.important("Script build warning in '" + this.project.name + "': " + this._describeBuildMessage(warning));
        }

        const bundle = result.outputFiles?.[0];

        if (!bundle) {
          this._pushError("The script build didn't produce '" + scriptModule.entry + "'.");
        } else {
          const mainJsFile = await this.distScriptsFolder.ensureFileFromRelativePath(entry);

          mainJsFile.setContent(bundle.text, FileUpdateType.regularEdit);

          await mainJsFile.saveContent();

          this.emittedEntryPath = entry;
        }
      } catch (e: any) {
        this._pushBuildFailure(e);
      }

      return "Completed script building '" + this.project.name + "'";
    }

    return undefined;
  }

  /** Whether the project's scripts/ folder has the entry's source, such as scripts/main.ts for "/main.js". */
  private async _hasEntrySource(): Promise<boolean> {
    if (!this.entry) {
      return false;
    }

    for (const candidate of ProjectBuild.getSourceCandidates(this.entry)) {
      if (await this._getScriptFile(candidate)) {
        return true;
      }
    }

    return false;
  }

  /** Whether the default behavior pack has a script entry in scripts/ that exports copy, such as "scripts/main.js". */
  private async _isInBehaviorPack(packPath: string): Promise<boolean> {
    const names = packPath.split("/");
    const folderNames = names.slice(0, -1);

    // A script entry is in scripts/, where exports leave out folders such as test/, and BehaviorPackCopyExclusions.
    if (
      folderNames[0]?.toLowerCase() !== "scripts" ||
      folderNames.some((name) => StorageUtilities.isIgnorableFolder(name)) ||
      names.some((name) => StorageUtilities.matchesList("/" + name, BehaviorPackCopyExclusions))
    ) {
      return false;
    }

    const behaviorPackFolder = await this.project.getDefaultBehaviorPackFolder();
    const file = await behaviorPackFolder?.getFileFromRelativePath("/" + packPath);

    return !!file && (await ProjectBuild._isRealFile(file));
  }

  /** Adds each error of a failed esbuild build (an esbuild BuildFailure has them in `errors`), or the exception itself. */
  private _pushBuildFailure(e: any) {
    const errors: esbuild.Message[] | undefined = e?.errors;

    if (Array.isArray(errors) && errors.length > 0) {
      for (const error of errors) {
        this._pushError(this._describeBuildMessage(error));
      }
    } else {
      this._pushError(String(e));
    }
  }

  /**
   * "scripts/main.ts:3:5: <problem>" for a message with a location, or just the problem. esbuild names the project's
   * files "ct:/main.ts" (with location.namespace empty), and counts columns from 0 in UTF-8 bytes; editors count from
   * 1 in characters.
   */
  private _describeBuildMessage(message: esbuild.PartialMessage): string {
    const namespacePrefix = ProjectBuild.namespace + ":";
    const describePath = (path: string) => {
      if (!path.startsWith(namespacePrefix)) {
        return path;
      }

      path = path.substring(namespacePrefix.length);

      // Paths of the project's files start at scripts/; libraries keep their names, such as @minecraft/math.
      return path.startsWith("/") ? "scripts" + path : path;
    };

    // esbuild quotes the paths it puts in message text.
    const text = (message.text ?? "").replace(
      new RegExp('"(' + namespacePrefix + '[^"]*)"', "g"),
      (quoted, path: string) => '"' + describePath(path) + '"'
    );
    const location = message.location;

    if (!location || !location.file) {
      return text;
    }

    const file = describePath(location.file);

    if (location.line === undefined) {
      return file + ": " + text;
    }

    const column = ProjectBuild.getCharacterColumn(location.lineText ?? "", location.column ?? 0) + 1;

    return file + ":" + location.line + ":" + column + ": " + text;
  }

  /** The column, counted in UTF-16 code units as editors do, of a column esbuild counts in UTF-8 bytes. */
  static getCharacterColumn(lineText: string, byteColumn: number): number {
    let bytes = 0;
    let index = 0;

    while (index < lineText.length && bytes < byteColumn) {
      const codePoint = lineText.codePointAt(index) ?? 0;
      bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
      index += codePoint >= 0x10000 ? 2 : 1;
    }

    return index;
  }

  async aggregateScripts(scriptFolder: IFolder) {
    if (!scriptFolder.isLoaded) {
      await scriptFolder.load();
    }

    let script = "";

    for (const fileName in scriptFolder.files) {
      const ext = StorageUtilities.getTypeFromName(fileName);

      if (ext === "js") {
        const scriptFile = scriptFolder.files[fileName];

        if (scriptFile) {
          if (!scriptFile.isContentLoaded) {
            await scriptFile.loadContent();
          }

          if (scriptFile.content && typeof scriptFile.content === "string") {
            script += "// " + fileName + "\n" + scriptFile.content + "\n";
          }
        }
      }
    }

    for (const folderName in scriptFolder.folders) {
      const childFolder = scriptFolder.folders[folderName];

      if (childFolder) {
        const fileScript = await this.aggregateScripts(childFolder);

        script += fileScript;
      }
    }

    return script;
  }

  /**
   * Copies the bundle into the pack's scripts/ folder. Call it after copying the project's own
   * scripts/ files: the bundle this build wrote replaces a same-named .js there, such as one an
   * earlier build left in scripts/. Nothing else in dist/scripts/ is copied, since the bundle holds
   * all of the project's script code.
   *
   * A build that wrote no bundle had nothing to build (no behavior pack script module) or failed, which
   * stops the export, so the pack keeps just the project's own scripts/ files. Output an earlier build
   * left in dist/scripts/ isn't copied: it can be out of date.
   */
  async syncToBehaviorPack(bpTargetFolder: IFolder) {
    if (!this.emittedEntryPath || !this.getHasBuildableElements()) {
      return;
    }

    const distScriptsFolder = await this.project.ensureDistBuildScriptsFolder();
    const bundle = await distScriptsFolder.getFileFromRelativePath(this.emittedEntryPath);

    if (bundle) {
      const targetScriptsFolder = bpTargetFolder.ensureFolder("scripts");

      await StorageUtilities.syncFileTo(
        bundle,
        await targetScriptsFolder.ensureFileFromRelativePath(this.emittedEntryPath),
        true
      );
    }
  }
}
