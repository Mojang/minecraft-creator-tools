// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IFile from "../storage/IFile";
import Log from "../core/Log";
import { EventDispatcher, IEventHandler } from "ste-events";
import IDefinition from "./IDefinition";
import Project from "../app/Project";
import ProjectItem from "../app/ProjectItem";
import { ProjectItemType } from "../app/IProjectItemData";
import StorageUtilities from "../storage/StorageUtilities";
import ProjectItemUtilities from "../app/ProjectItemUtilities";
import RelationsIndex from "../app/RelationsIndex";
import { findStaticScriptLiterals, scanScript } from "../langcore/javascript/ScriptCodeScan";

/** An image file extension, which a script can include in a texture path or leave off. */
const TextureFileExtension = /\.(png|tga|jpe?g)$/;

/**
 * The text of a script file, TypeScript or JavaScript.
 *
 * For relations (ProjectItemRelations), a script links to the resource pack textures it names in static string
 * literals, such as the icon in `new ActionFormData().button("Shop", "textures/menu/shop")`, so those textures count
 * as used. Those links mark usage only: relationship walks that decide what an item belongs to, is made of, or looks
 * like stop at a script (see ProjectItemUtilities.isRelationWalkBoundary), so a texture that a block's custom
 * component script shows doesn't become part of that block.
 */
export default class TypeScriptDefinition implements IDefinition {
  private _data?: string;
  private _file?: IFile;
  private _isLoaded: boolean = false;

  private _onLoaded = new EventDispatcher<TypeScriptDefinition, TypeScriptDefinition>();

  public id: string | undefined;

  public get data() {
    if (!this._file || !this._file.content || typeof this._file.content != "string") {
      return undefined;
    }

    return this._file.content;
  }

  public get isLoaded() {
    return this._isLoaded;
  }

  public get file() {
    return this._file;
  }
  public get onLoaded() {
    return this._onLoaded.asEvent();
  }

  public set file(newFile: IFile | undefined) {
    this._file = newFile;
  }

  static async ensureOnFile(file: IFile, loadHandler?: IEventHandler<TypeScriptDefinition, TypeScriptDefinition>) {
    let tsd: TypeScriptDefinition | undefined;

    if (file.manager === undefined) {
      tsd = new TypeScriptDefinition();

      tsd.file = file;

      file.manager = tsd;
    }

    if (file.manager !== undefined && file.manager instanceof TypeScriptDefinition) {
      tsd = file.manager as TypeScriptDefinition;

      if (!tsd.isLoaded) {
        if (loadHandler) {
          tsd.onLoaded.subscribe(loadHandler);
        }

        await tsd.load();
      }
    }

    return tsd;
  }

  /**
   * The texture paths, relative to a resource pack (lowercase, without an image file extension), that the script
   * names in static string literals. Comments don't count, and neither do paths built at run time, such as
   * `"textures/menu/" + name` or a template literal with a substitution.
   */
  static getTexturePathReferences(content: string): string[] {
    // A backslash can escape part of the path ("\x74extures/..."), so only a script with neither is skipped unscanned.
    if (!/textures/i.test(content) && !content.includes("\\")) {
      return [];
    }

    const paths = new Set<string>();

    for (const { value } of findStaticScriptLiterals(content, scanScript(content))) {
      const path = value.toLowerCase().replace(TextureFileExtension, "");

      if (path.startsWith("textures/")) {
        paths.add(path);
      }
    }

    return Array.from(paths);
  }

  async addChildItems(project: Project, item: ProjectItem, index?: RelationsIndex) {
    // A declaration file (.d.ts) only describes types, so it never shows anything.
    if (item.projectPath?.toLowerCase().endsWith(".d.ts")) {
      return;
    }

    // Version slices of a behavior pack (bp, bp_1.20.50, ...) fold copies of a script into one item, and any copy that
    // exists can run, so each is read. This definition is for the item's primary file.
    const pathSet = new Set<string>();

    for (const file of await item.ensureAllFiles()) {
      if (file !== this._file && !(await StorageUtilities.isFileAvailable(file))) {
        continue;
      }

      const definition = file === this._file ? this : await TypeScriptDefinition.ensureOnFile(file);

      for (const path of TypeScriptDefinition.getTexturePathReferences(definition?.data ?? "")) {
        pathSet.add(path);
      }
    }

    const texturePaths = Array.from(pathSet);

    if (texturePaths.length === 0) {
      return;
    }

    // Only a texture with the file name a path ends with can match it.
    const texturesByName =
      index?.getTexturesByFileBaseName(project) ?? RelationsIndex.groupTexturesByFileBaseName(project);
    const candidates = new Set<ProjectItem>();

    for (const path of texturePaths) {
      for (const textureItem of texturesByName.get(StorageUtilities.getLeafName(path)) ?? []) {
        candidates.add(textureItem);
      }
    }

    if (candidates.size === 0) {
      return;
    }

    const textureItems = Array.from(candidates);

    // Every resource pack the script can run with is searched. Packs are found from their manifest items, because
    // Project.ensurePacks() can rewrite a malformed manifest. A path that no pack holds isn't reported: scripts often
    // name vanilla textures, and a literal can still be part of a path that's built at run time.
    for (const manifestItem of project.getItemsByType(ProjectItemType.resourcePackManifestJson)) {
      const manifestPath = manifestItem.projectPath;
      const packFolderPath = manifestPath?.substring(0, manifestPath.lastIndexOf("/") + 1);

      if (
        !packFolderPath ||
        !textureItems.some((textureItem) => textureItem.projectPath?.startsWith(packFolderPath)) ||
        !ProjectItemUtilities.isResourcePackAvailableToScript(item, manifestItem)
      ) {
        continue;
      }

      // Version slices of a pack (test_rp, test_rp_1.20.50, ...) fold into one manifest item, so each copy's folder
      // is searched.
      for (const manifestFile of await manifestItem.ensureAllFiles()) {
        const packFolder = manifestFile.parentFolder;
        const resolved = await StorageUtilities.resolvePackPathCandidates(
          textureItems,
          packFolder,
          texturePaths,
          (file) => StorageUtilities.getBaseRelativePath(file, packFolder)
        );

        for (const textureItem of resolved.matches) {
          item.addChildItem(textureItem);
        }
      }
    }
  }

  persist(): boolean {
    return false;
  }

  async load() {
    if (this._isLoaded) {
      return;
    }

    if (this._file === undefined) {
      Log.unexpectedUndefined("TSCDF");
      return;
    }

    if (!this._file.isContentLoaded) {
      try {
        await this._file.loadContent();
      } catch (e) {
        // An unreadable script has no text for now, rather than stopping the relations pass that reads every script.
        // It isn't marked loaded, so the next pass reads it again.
        Log.debug("Could not read script " + this._file.storageRelativePath + ": " + e);
        return;
      }
    }

    if (!this._file.content || this._file.content instanceof Uint8Array) {
      this._isLoaded = true;
      this._onLoaded.dispatch(this, this);
      return;
    }

    this._isLoaded = true;

    this._onLoaded.dispatch(this, this);
  }
}
