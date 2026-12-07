// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IProjectItemData, {
  ProjectItemCreationType,
  ProjectItemEditPreference,
  ProjectItemErrorStatus,
  ProjectItemStorageType,
} from "./IProjectItemData";
import Log from "./../core/Log";
import { ProjectItemType } from "./IProjectItemData";
import Project from "./Project";
import { EventDispatcher } from "ste-events";
import IFile, { FileUpdateType } from "../storage/IFile";
import IFolder from "../storage/IFolder";
import StorageUtilities from "../storage/StorageUtilities";
import IGitHubInfo from "./IGitHubInfo";
import EntityTypeDefinition from "../minecraft/EntityTypeDefinition";
import type { EntityTraitId } from "../minecraft/IContentMetaSchema";
import type { IEntityTraitJournal } from "../minecraft/EntityTraitApplier";
import { ProjectEditPreference } from "./IProjectData";
import MCWorld from "../minecraft/MCWorld";
import ZipStorage from "../storage/ZipStorage";
import HttpStorage from "../storage/HttpStorage";
import Utilities from "../core/Utilities";
import { IFileUpdateEvent, StorageErrorStatus } from "../storage/IStorage";
import ProjectItemUtilities from "./ProjectItemUtilities";
import Pack from "../minecraft/Pack";
import ProjectAutogeneration from "./ProjectAutogeneration";
import ProjectItemRelationship from "./IProjectItemRelationship";
import IProjectItemRelationship from "./IProjectItemRelationship";
import IProjectItemUnfulfilledRelationship from "./IProjectItemUnfulfilledRelationship";
import ProjectItemRelations from "./ProjectItemRelations";
import ProjectItemVariant from "./ProjectItemVariant";
import { ProjectItemVariantType } from "./IProjectItemVariant";
import Database from "../minecraft/Database";
import ProjectVariant from "./ProjectVariant";
import type { IBlockRenamePlan } from "./BlockTypeRenamer";
import MinecraftUtilities from "../minecraft/MinecraftUtilities";

export interface IProjectItemContentUpdateEvent {
  item: ProjectItem;
  fileUpdate: IFileUpdateEvent;
}

/**
 * Thrown by ProjectItem.rename when a block was renamed but its file couldn't be moved. The other changes are made
 * and consistent (only the file keeps its old name), so callers should save them.
 */
export class FileNotMovedError extends Error {}

// The latest rename started in each project; ProjectItem.rename waits for it before starting another.
const renamesInProgress = new WeakMap<Project, Promise<IFile[]>>();

export default class ProjectItem {
  private _data: IProjectItemData;
  private _project: Project;
  private _onPropertyChanged = new EventDispatcher<ProjectItem, string>();
  private _onFileRetrieved = new EventDispatcher<ProjectItem, IFile>();
  private _onFolderRetrieved = new EventDispatcher<ProjectItem, IFolder>();
  private _onLoaded = new EventDispatcher<ProjectItem, ProjectItem>();
  private _defaultFile: IFile | null;
  private _defaultFolder: IFolder | null;
  private _pendingLoadRequests: ((value: unknown) => void)[] = [];
  private _isLoading: boolean = false;
  private _isFileContentProcessed: boolean = false;
  private _imageUrlBase64Cache: string | undefined | null;
  private _pack: Pack | undefined;
  private _primaryFile?: IFile;

  private _accessoryFolder: IFolder | null;

  public parentItems: ProjectItemRelationship[] | undefined;
  public childItems: ProjectItemRelationship[] | undefined;
  public unfulfilledRelationships: IProjectItemUnfulfilledRelationship[] | undefined;

  private _variants: { [label: string]: ProjectItemVariant };

  constructor(parent: Project, incomingData?: IProjectItemData) {
    this._project = parent;
    this._defaultFile = null;
    this._defaultFolder = null;
    this._accessoryFolder = null;
    this._isFileContentProcessed = false;
    this._variants = {};
    this._handleMCWorldLoaded = this._handleMCWorldLoaded.bind(this);
    this.sortVariantsMostImportantFirst = this.sortVariantsMostImportantFirst.bind(this);
    this.sortVariantsMostImportantLast = this.sortVariantsMostImportantLast.bind(this);
    if (incomingData) {
      this._data = incomingData;
      // Migration: older projects may have persisted an empty-label default variant
      // (label: "", variantType: general). The empty-label variant is purely a runtime
      // placeholder for the item's default file and should not be persisted; leaving
      // it in #data.variants makes _getVariantList() report a phantom entry that other
      // code paths (e.g. variant.ensureFileStorage subpack lookup) can mishandle.
      if (this._data.variants && this._data.variants[""] !== undefined) {
        delete this._data.variants[""];
      }
    } else {
      this._data = {
        variants: {},
        itemType: ProjectItemType.unknown,
        projectPath: null,
        storageType: ProjectItemStorageType.singleFile,
        tags: [],
        name: "",
      };
    }
  }

  public get parentItemCount() {
    if (this.parentItems === undefined) {
      return 0;
    }

    return this.parentItems.length;
  }

  public get childItemCount() {
    if (this.childItems === undefined) {
      return 0;
    }

    return this.childItems.length;
  }

  public get unfulfilledRelationshipsCount() {
    if (this.unfulfilledRelationships === undefined) {
      return 0;
    }

    return this.unfulfilledRelationships.length;
  }

  public get isInWorld() {
    return this._data.isInWorld;
  }

  public set isInWorld(isInWorld: boolean | undefined) {
    this._data.isInWorld = isInWorld;
  }

  /** Body shape chosen in the Traits tab; see IProjectItemData.bodyShape. */
  public get bodyShape() {
    return this._data.bodyShape;
  }

  public set bodyShape(bodyShape: EntityTraitId | undefined) {
    if (this._data.bodyShape === bodyShape) {
      return;
    }

    if (bodyShape === undefined) {
      delete this._data.bodyShape;
    } else {
      this._data.bodyShape = bodyShape;
    }

    this._onPropertyChanged.dispatch(this, "bodyShape");
  }

  /** Journal of authored entries trait changes removed; see IProjectItemData.traitJournal. */
  public get traitJournal() {
    return this._data.traitJournal;
  }

  public set traitJournal(journal: IEntityTraitJournal | undefined) {
    if (journal === undefined) {
      if (this._data.traitJournal === undefined) {
        return;
      }
      delete this._data.traitJournal;
    } else {
      // The applier edits the journal in place and then assigns it back, so
      // an identity check would swallow the change; always announce it.
      this._data.traitJournal = journal;
    }

    this._onPropertyChanged.dispatch(this, "traitJournal");
  }

  public get project() {
    return this._project;
  }

  public get onPropertyChanged() {
    return this._onPropertyChanged.asEvent();
  }

  public get onLoaded() {
    return this._onLoaded.asEvent();
  }

  public get onFileRetrieved() {
    return this._onFileRetrieved.asEvent();
  }

  public get onFolderRetrieved() {
    return this._onFolderRetrieved.asEvent();
  }

  public get gitHubReference() {
    return this._data.gitHubReference;
  }

  public get isInFileContainer() {
    if (!this.projectPath) {
      return false;
    }

    return this.projectPath.indexOf("#") >= 0;
  }

  public get isFileContainerStorageItem() {
    return (
      this.itemType === ProjectItemType.zip ||
      this.itemType === ProjectItemType.MCWorld ||
      this.itemType === ProjectItemType.MCProject ||
      this.itemType === ProjectItemType.MCAddon ||
      this.itemType === ProjectItemType.MCPack ||
      this.itemType === ProjectItemType.MCTemplate
    );
  }

  hasCustomVariants() {
    for (const key in this._data.variants) {
      if (key !== "") {
        return true;
      }
    }

    return false;
  }

  hasVersionSliceCustomVariants() {
    for (const key in this._data.variants) {
      const varType = this._data.variants[key].variantType;
      if (
        key !== "" &&
        (varType === ProjectItemVariantType.versionSliceAltPacks ||
          varType === ProjectItemVariantType.versionSlice ||
          varType === ProjectItemVariantType.versionSliceAlt)
      ) {
        return true;
      }
    }

    return false;
  }

  private _shouldEnsureDefaultVariant() {
    return (this.defaultFile && (this.defaultFile.content || !this.hasCustomVariants())) || this.defaultFolder;
  }

  getVariant(variantName: string) {
    if (variantName === "" && this._shouldEnsureDefaultVariant()) {
      return this.ensureDefaultVariant();
    }

    return this._variants[variantName];
  }

  public get isWorld() {
    return (
      this.itemType === ProjectItemType.MCProject ||
      this.itemType === ProjectItemType.MCWorld ||
      this.itemType === ProjectItemType.MCTemplate ||
      this.itemType === ProjectItemType.worldFolder
    );
  }

  static getGitHubSignature(info: IGitHubInfo) {
    let sig = info.owner + "|" + info.repoName + "|";

    if (info.branch !== undefined) {
      sig += info.branch;
    }

    if (info.folder !== undefined) {
      sig += "|" + info.folder;
    }

    return sig;
  }

  get defaultVariant() {
    if (this._shouldEnsureDefaultVariant()) {
      return this.ensureDefaultVariant();
    }

    return this._variants[""];
  }

  async ensureAccessoryFolder() {
    if (this._accessoryFolder) {
      return this._accessoryFolder;
    }

    const rootAccessoryFolder = await this.project.ensureProjectItemAccessoryFolder();

    const folderPath = ProjectItemUtilities.getAccessoryFolderPathFromFilePath(this);

    const accessoryFolder = await rootAccessoryFolder.ensureFolderFromRelativePath(folderPath);

    // The folder for this item is checked too: a pack the game loads could sit anywhere under project_item_data/.
    if (!(await this.project.isUsableDesignPackFolder(accessoryFolder))) {
      throw new Error(
        `Design files weren't saved: ${accessoryFolder.storageRelativePath} is inside a pack the game loads, so ` +
          "they would ship with it."
      );
    }

    this._accessoryFolder = accessoryFolder;

    return this._accessoryFolder;
  }

  ensureDefaultVariant() {
    return this.ensureVariant("");
  }

  getVariantList() {
    if (this.defaultFile || this.defaultFolder) {
      this.ensureDefaultVariant();
    }

    return this._getVariantList();
  }

  _getVariantList() {
    const vararr = [];

    // The empty-label default variant is intentionally NOT persisted in
    // _data.variants (see ensureVariant). If it has been instantiated as a
    // runtime placeholder, include it first so callers iterating the variant
    // list still see the item's default file/content.
    if (this._variants[""] !== undefined) {
      vararr.push(this._variants[""]);
    }

    for (const key in this._data.variants) {
      if (key === "") {
        continue;
      }
      const variant = this.ensureVariant(key);
      vararr.push(variant);
    }

    return vararr;
  }

  getVariantListMostImportantLast() {
    const vararr = [];

    const varKeys = Object.keys(this._data.variants);
    varKeys.sort(this.sortVariantsMostImportantLast);

    for (const key of varKeys) {
      const variant = this.ensureVariant(key);
      vararr.push(variant);
    }

    return vararr;
  }

  getVariantListMostImportantFirst() {
    const vararr = [];

    const varKeys = Object.keys(this._data.variants);
    varKeys.sort(this.sortVariantsMostImportantFirst);

    for (const key of varKeys) {
      const variant = this.ensureVariant(key);
      vararr.push(variant);
    }

    return vararr;
  }

  hasNonDefaultVariant() {
    const vararr = this._getVariantList();

    if (vararr.length === 0) {
      return false;
    }

    if (vararr.length > 1) {
      return true;
    }

    if (vararr[0].label !== "") {
      return true;
    }

    return false;
  }

  ensureVariant(label: string) {
    label = ProjectVariant.canonicalizeVariantLabel(label);

    if (!Utilities.isUsableAsObjectKey(label)) {
      Log.unsupportedToken(label);
      throw new Error();
    }

    if (!this._variants[label]) {
      const pv = this.project.ensureVariant(label);

      if (!this._data.variants) {
        this._data.variants = {};
      }

      // The empty-label default variant is a runtime placeholder for the item's
      // default file and is not persisted in #data.variants. Use a transient data
      // object so the runtime ProjectItemVariant still works without leaking a
      // phantom entry into the saved project (which historically caused
      // _getVariantList() to report count=1 on items that have no real variants).
      let variantData = this._data.variants[label];
      if (variantData === undefined) {
        variantData = { label: label, variantType: ProjectItemVariantType.general };
        if (label !== "") {
          this._data.variants[label] = variantData;
        }
      }

      this._primaryFile = undefined;

      this._variants[label] = new ProjectItemVariant(this, variantData, pv);
    }

    return this._variants[label];
  }

  /// NOTE: ProjectItem.ensureFileStorage or ensureStorage should be called before this method.
  getFile(variantName?: string) {
    if (variantName === undefined || variantName === "") {
      return this._defaultFile;
    }

    const variant = this.ensureVariant(variantName);

    return variant.file;
  }

  /**
   * Returns the default file and every variant file, binding any that aren't bound yet (without
   * loading content). Subpack copies of a path are folded into one item as variants, so
   * primaryFile alone can belong to a different subpack than the caller's.
   *
   * Binding doesn't check storage: an item rebuilt from saved data gets a file for every saved
   * path, including a folded root path that only exists in subpacks and paths deleted since.
   * Callers that need real files must check exists() on the files they use.
   */
  async ensureAllFiles(): Promise<IFile[]> {
    await this.ensureStorage();

    const files: IFile[] = this._defaultFile ? [this._defaultFile] : [];

    for (const variant of this._getVariantList()) {
      if (variant.label !== "") {
        await variant.ensureFileStorage();
      }

      const file = variant.file;

      if (file && !files.includes(file)) {
        files.push(file);
      }
    }

    return files;
  }

  /// NOTE: ProjectItem.ensureFolderStorage or ensureStorage should be called before this method.
  getFolder(variantName?: string) {
    if (variantName === undefined || variantName === "") {
      return this._defaultFolder;
    }

    const variant = this.ensureVariant(variantName);

    return variant.folder;
  }

  /**
   * The pack whose folder holds this item. NOTE: ProjectItem.ensure*Storage should be called first.
   *
   * The item's file and each pack's folder are compared by their paths relative to the project folder, which name
   * the chain of archives they're in (see "ARCHIVES" in Project.ts). Storage-relative paths can't be compared: a pack
   * in an archive (such as an .mcpack saved in the project) has its folder at the root of the archive's own storage,
   * "/", which prefixes every storage-relative path, so it used to claim the project's unpacked files too. The pack's
   * folder is used rather than its project item, whose path can be a folded one (a version slice such as
   * test_rp_1.20.50/ is listed under test_rp/). As in Pack.getPackItems(), a pack doesn't own the contents of an
   * archive saved inside its folder.
   */
  async getPack() {
    if (this._pack) {
      return this._pack;
    }

    const projectFolder = this.project.projectFolder;
    const storageObject = this._defaultFile ?? this._defaultFolder;

    if (!projectFolder || !storageObject) {
      return undefined;
    }

    const thisPath = storageObject.getFolderRelativePath(projectFolder);

    if (thisPath === undefined) {
      return undefined;
    }

    const itemPath = StorageUtilities.canonicalizePath(thisPath);

    await this.project.ensurePacks();

    for (const pack of this.project.packs) {
      const packFolderPath = pack.folder.getFolderRelativePath(projectFolder);

      if (packFolderPath === undefined) {
        continue;
      }

      const packPath = StorageUtilities.ensureEndsWithDelimiter(StorageUtilities.canonicalizePath(packFolderPath));

      if (itemPath.startsWith(packPath) && !Pack.isInNestedArchive(itemPath, packPath)) {
        this._pack = pack;
        return this._pack;
      }
    }

    return undefined;
  }

  addUnfulfilledRelationship(path: string, itemType: ProjectItemType, isVanillaDependent?: boolean) {
    let pir: IProjectItemUnfulfilledRelationship = {
      parentItem: this,
      path: path,
      itemType: itemType,
      isVanillaDependent: isVanillaDependent === true,
    };

    if (this.unfulfilledRelationships === undefined) {
      this.unfulfilledRelationships = [];
    }

    this.unfulfilledRelationships.push(pir);
  }

  async ensureDependencies() {
    await ProjectItemRelations.calculateForItem(this);
  }

  addChildItem(childItem: ProjectItem) {
    if (this.childItems) {
      for (const rel of this.childItems) {
        if (rel.childItem === childItem && rel.parentItem === this) {
          return;
        }
      }
    }

    if (childItem === this) {
      return;
    }

    // A script's children are only textures it shows, which never lead back to a script or anything above one, so its
    // links can't form a cycle (see ProjectItemUtilities.isRelationWalkBoundary).
    if (!ProjectItemUtilities.isRelationWalkBoundary(this) && ProjectItemUtilities.wouldBeCircular(childItem)) {
      return;
    }

    let hasChild = false;
    let childHasParent = false;

    if (this.childItems === undefined) {
      this.childItems = [];
    }

    if (childItem.parentItems === undefined) {
      childItem.parentItems = [];
    }

    for (const existingRelation of this.childItems) {
      if (existingRelation.childItem === childItem && existingRelation.parentItem === this) {
        hasChild = true;
      }
    }

    for (const existingRelation of childItem.parentItems) {
      if (existingRelation.childItem === childItem && existingRelation.parentItem === this) {
        childHasParent = true;
      }
    }

    const pir: IProjectItemRelationship = {
      parentItem: this,
      childItem: childItem,
    };

    if (!hasChild) {
      this.childItems.push(pir);
    }

    if (!childHasParent) {
      childItem.parentItems.push(pir);
    }
  }

  addParentItem(parentItem: ProjectItem) {
    if (ProjectItemUtilities.wouldBeCircular(parentItem)) {
      return;
    }

    if (parentItem === this) {
      return;
    }

    if (this.parentItems === undefined) {
      this.parentItems = [];
    }

    if (parentItem.childItems === undefined) {
      parentItem.childItems = [];
    }

    let hasParent = false;
    let parentHasChild = false;

    for (const existingRelation of this.parentItems) {
      if (existingRelation.parentItem === parentItem && existingRelation.childItem === this) {
        hasParent = true;
      }
    }

    for (const existingRelation of parentItem.childItems) {
      if (existingRelation.parentItem === parentItem && existingRelation.childItem === this) {
        parentHasChild = true;
      }
    }

    const pir: IProjectItemRelationship = {
      parentItem: parentItem,
      childItem: this,
    };

    if (!hasParent) {
      this.parentItems.push(pir);
    }

    if (!parentHasChild) {
      parentItem.childItems.push(pir);
    }
  }

  toString() {
    return this.itemType + ": " + this.projectPath;
  }

  /// NOTE: ProjectItem.ensure*Storage should be called before this method.
  async getPackRelativePath() {
    const pack = await this.getPack();

    if (!pack) {
      return undefined;
    }

    if (this._defaultFile) {
      return this._defaultFile.getFolderRelativePath(pack.folder);
    } else if (this._defaultFolder) {
      return this._defaultFolder.getFolderRelativePath(pack.folder);
    }

    return undefined;
  }

  static gitHubReferencesEqual(refA: IGitHubInfo | undefined, refB: IGitHubInfo | undefined) {
    if (refA === refB) {
      return true;
    }

    if (refA === undefined && refB === undefined) {
      return true;
    }

    if (
      refA !== undefined &&
      refB !== undefined &&
      refA.owner === refB.owner &&
      refA.repoName === refB.repoName &&
      refA.folder === refB.folder &&
      refA.branch === refB.branch
    ) {
      return true;
    }

    return false;
  }

  public set gitHubReference(value: IGitHubInfo | undefined) {
    if (ProjectItem.gitHubReferencesEqual(this._data.gitHubReference, value)) {
      return;
    }

    this._data.gitHubReference = value;

    this._project.notifyProjectItemChanged(this);
  }

  get title() {
    return (
      StorageUtilities.getContaineredFileLeafPath(this.projectPath) +
      " (" +
      ProjectItemUtilities.getDescriptionForType(this._data.itemType).toLowerCase() +
      ")"
    );
  }

  get typeTitle() {
    return ProjectItemUtilities.getDescriptionForType(this._data.itemType);
  }

  getPackFolderName() {
    if (this.projectPath === undefined || this.projectPath === null) {
      return undefined;
    }
    let folderStoragePath = StorageUtilities.getFolderPath(this.projectPath);

    if (folderStoragePath === undefined) {
      return undefined;
    }

    let folderStoragePathLower = folderStoragePath.toLowerCase();

    if (this.project.packs.length > 2) {
      const endOfPacks = folderStoragePathLower.indexOf("_packs/");

      if (endOfPacks > 0) {
        const endOfPacksSegment = folderStoragePathLower.indexOf("/", endOfPacks + 7);

        if (endOfPacksSegment > 0) {
          return folderStoragePath.substring(endOfPacks + 7, endOfPacksSegment);
        }
      }
    }

    return undefined;
  }

  get folderPath() {
    if (this.projectPath === undefined || this.projectPath === null) {
      return undefined;
    }

    return StorageUtilities.getFolderPath(this.projectPath);
  }

  getFolderGroupingPath() {
    if (this.projectPath === undefined || this.projectPath === null) {
      return undefined;
    }

    let folderStoragePath = StorageUtilities.getFolderPath(this.projectPath);

    if (folderStoragePath === undefined) {
      return undefined;
    }

    folderStoragePath = MinecraftUtilities.clearCommonTerms(folderStoragePath);
    let folderStoragePathLower = folderStoragePath.toLowerCase();

    const folderTypeRoots = [...ProjectItemUtilities.getFolderRootsForType(this.itemType)];

    folderTypeRoots.push("zip");

    for (const folderTypeRoot of folderTypeRoots) {
      if (this.project.hasMultiplePacksOfSameType) {
        folderStoragePath = Utilities.replaceAllCaseInsensitive(folderStoragePath, "/" + folderTypeRoot + "/", "/");
      } else {
        const start = folderStoragePathLower.indexOf("/" + folderTypeRoot + "/");

        if (start >= 0) {
          let packPrefix = this.getPackFolderName();

          if (packPrefix === undefined) {
            packPrefix = "";
          } else {
            packPrefix += " ";
          }

          folderStoragePath = packPrefix + folderStoragePath.substring(start + 2 + folderTypeRoot.length);
          folderStoragePathLower = folderStoragePath.toLowerCase();
        }
      }
    }

    folderStoragePath = folderStoragePath.replace(/#/gi, " ").trim();

    return folderStoragePath;
  }

  getCommunitySchemaPath() {
    return ProjectItemUtilities.getCommunitySchemaPathForType(this.itemType);
  }

  getOfficialSchemaPath() {
    return ProjectItemUtilities.getOfficialSchemaPathForType(this.itemType);
  }

  getFormPath() {
    // For geometry files, check if this is a legacy format (format_version 1.8.0 with "geometry.<name>" keys)
    // vs modern format (format_version 1.21.0 with "minecraft:geometry")
    if (this.itemType === ProjectItemType.modelGeometryJson && this.primaryFile) {
      const content = StorageUtilities.getJsonObject(this.primaryFile);
      if (content) {
        // Check if any root key starts with "geometry." (legacy format)
        const rootKeys = Object.keys(content);
        const hasLegacyGeometry = rootKeys.some((key) => key.toLowerCase().startsWith("geometry."));
        if (hasLegacyGeometry) {
          return "visual/geometry.v1.8.0";
        }
      }
    }

    return ProjectItemUtilities.getFormPathForType(this.itemType);
  }

  get errorStatus() {
    return this._data.errorStatus;
  }

  set errorStatus(newErrorStatus: ProjectItemErrorStatus | undefined) {
    this._data.errorStatus = newErrorStatus;
  }

  get source() {
    return this._data.source;
  }

  set source(newSource: string | undefined) {
    this._data.source = newSource;
  }

  get errorMessage() {
    return this._data.errorMessage;
  }

  set errorMessage(newErrorMessage: string | undefined) {
    this._data.errorMessage = newErrorMessage;
  }

  /** The item's record in the project's saved item list. */
  get itemData(): IProjectItemData {
    return this._data;
  }

  get projectPath() {
    if (this._data.projectPath === undefined && this._data.storagePath) {
      this._data.projectPath = this._data.storagePath;

      return this._data.storagePath;
    }

    return this._data.projectPath;
  }

  set projectPath(newBasePath: string | undefined | null) {
    const previousPath = this.projectPath;

    this._data.projectPath = newBasePath;

    if (previousPath !== newBasePath) {
      this._project.notifyItemProjectPathChanged(this, previousPath);
    }
  }

  get effectiveEditPreference() {
    const ep = this.editPreference;

    if (ep === ProjectItemEditPreference.projectDefault) {
      return this._project.effectiveEditPreference;
    } else if (ep === ProjectItemEditPreference.forceRaw) {
      return ProjectEditPreference.raw;
    } else {
      return ProjectEditPreference.summarized;
    }
  }

  get editPreference() {
    if (this._data.editPreference === undefined) {
      return ProjectItemEditPreference.projectDefault;
    }

    return this._data.editPreference;
  }

  set editPreference(newEditPreference: ProjectItemEditPreference) {
    this._data.editPreference = newEditPreference;
  }

  get storageType() {
    if (this._data.storageType === undefined) {
      return ProjectItemStorageType.singleFile;
    }

    return this._data.storageType;
  }

  set storageType(newStorageType: ProjectItemStorageType) {
    this._data.storageType = newStorageType;
  }

  get creationType() {
    return this._data.creationType;
  }

  set creationType(newCreationType: ProjectItemCreationType | undefined) {
    this._data.creationType = newCreationType;
  }

  get itemType() {
    return this._data.itemType;
  }

  get defaultFile() {
    return this._defaultFile;
  }

  /**
   * Get the cached thumbnail data URL for this item.
   * Returns undefined if no thumbnail has been generated.
   */
  get cachedThumbnail(): string | undefined {
    return this._data.cachedThumbnail;
  }

  /**
   * Set the cached thumbnail for this item.
   * Also updates the thumbnailGeneratedAt timestamp and clears the imageUrl cache.
   */
  set cachedThumbnail(value: string | undefined) {
    this._data.cachedThumbnail = value;
    this._data.thumbnailGeneratedAt = value ? Date.now() : undefined;
    // Clear the cached imageUrl so it picks up the new thumbnail
    this._imageUrlBase64Cache = undefined;
  }

  /**
   * Get the timestamp when the thumbnail was last generated.
   */
  get thumbnailGeneratedAt(): number | undefined {
    return this._data.thumbnailGeneratedAt;
  }

  /**
   * Get the thumbnail link - path to another item whose thumbnail should be used.
   */
  get thumbnailLink(): string | undefined {
    return this._data.thumbnailLink;
  }

  /**
   * Set the thumbnail link - path to another item whose thumbnail should be used.
   */
  set thumbnailLink(value: string | undefined) {
    this._data.thumbnailLink = value;
  }

  /**
   * Check if this item type supports thumbnail generation.
   */
  get supportsThumbnail(): boolean {
    return this.itemType === ProjectItemType.modelGeometryJson;
  }

  /**
   * Clear the cached thumbnail and imageUrl cache.
   * Call this when the file content changes.
   */
  clearThumbnailCache() {
    this._data.cachedThumbnail = undefined;
    this._data.thumbnailGeneratedAt = undefined;
    this._imageUrlBase64Cache = undefined;
  }

  sortVariantsMostImportantLast(a: string, b: string) {
    if (!this._variants) {
      this._getVariantList();
    }

    if (!this._variants) {
      return Utilities.staticCompare(a, b);
    }

    const va = this._variants[a];
    const vb = this._variants[b];

    if (!va || !vb || !va.label || !vb.label) {
      return 0;
    }

    if (
      (va.variantType === ProjectItemVariantType.versionSlice &&
        vb.variantType === ProjectItemVariantType.versionSlice) ||
      (va.variantType === ProjectItemVariantType.versionSliceAlt &&
        vb.variantType === ProjectItemVariantType.versionSliceAlt) ||
      (va.variantType === ProjectItemVariantType.versionSliceAltPacks &&
        vb.variantType === ProjectItemVariantType.versionSliceAltPacks)
    ) {
      const versionIndexA = Database.getVersionIndexFromVersionStr(va.label);
      const versionIndexB = Database.getVersionIndexFromVersionStr(vb.label);

      return versionIndexA - versionIndexB;
    }

    return Utilities.staticCompare(va.label.toString(), vb.label.toString());
  }

  sortVariantsMostImportantFirst(a: string, b: string) {
    if (!this._variants) {
      this._getVariantList();
    }

    if (!this._variants) {
      return Utilities.staticCompare(a, b);
    }

    const va = this._variants[a];
    const vb = this._variants[b];

    if (!va || !vb || !va.label || !vb.label) {
      return 0;
    }

    if (
      (va.variantType === ProjectItemVariantType.versionSlice &&
        vb.variantType === ProjectItemVariantType.versionSlice) ||
      (va.variantType === ProjectItemVariantType.versionSliceAlt &&
        vb.variantType === ProjectItemVariantType.versionSliceAlt) ||
      (va.variantType === ProjectItemVariantType.versionSliceAltPacks &&
        vb.variantType === ProjectItemVariantType.versionSliceAltPacks)
    ) {
      const versionIndexA = Database.getVersionIndexFromVersionStr(va.label);
      const versionIndexB = Database.getVersionIndexFromVersionStr(vb.label);

      return versionIndexB - versionIndexA;
    }

    return vb.label.localeCompare(va.label);
  }

  get primaryVariantLabel(): string | undefined {
    const variantKeys = Object.keys(this._variants);

    // if we have version slices, return the latest one that has a file
    if (this.hasVersionSliceCustomVariants()) {
      variantKeys.sort(this.sortVariantsMostImportantFirst);

      for (const variantName of variantKeys) {
        const variant = this._variants[variantName];

        if (
          variant.variantType === ProjectItemVariantType.versionSlice ||
          variant.variantType === ProjectItemVariantType.versionSliceAlt ||
          variant.variantType === ProjectItemVariantType.versionSliceAltPacks
        ) {
          if (variant.file) {
            return variant.label;
          }
        }
      }
    }

    if (this._defaultFile) {
      return undefined;
    }

    for (const variantName of variantKeys) {
      if (variantName) {
        const variant = this._variants[variantName];

        if (variant.file) {
          return variant.label;
        }
      }
    }

    return undefined;
  }

  get primaryFile(): IFile | null {
    if (this._primaryFile) {
      return this._primaryFile;
    }

    // if we have version slices, return the latest one that has a file
    if (this.hasVersionSliceCustomVariants()) {
      const variantKeys = Object.keys(this._variants);

      variantKeys.sort(this.sortVariantsMostImportantFirst);

      for (const variantName of variantKeys) {
        const variant = this._variants[variantName];

        if (
          variant.variantType === ProjectItemVariantType.versionSlice ||
          variant.variantType === ProjectItemVariantType.versionSliceAlt ||
          variant.variantType === ProjectItemVariantType.versionSliceAltPacks
        ) {
          if (variant.file) {
            this._primaryFile = variant.file;
            return this._primaryFile;
          }
        }
      }
    }

    if (this._defaultFile && (!this._defaultFile.isContentLoaded || this._defaultFile.content)) {
      return this._defaultFile;
    }

    const variantKeys = Object.keys(this._variants);

    variantKeys.sort(this.sortVariantsMostImportantFirst);

    for (const variantName of variantKeys) {
      if (variantName) {
        const variant = this._variants[variantName];

        if (variant.file) {
          this._primaryFile = variant.file;
          return this._primaryFile;
        }
      }
    }

    // as a last fallback, return an assumedly content-less default file
    if (this._defaultFile) {
      this._primaryFile = this._defaultFile;
      return this._primaryFile;
    }

    return null;
  }

  get defaultFolder() {
    return this._defaultFolder;
  }

  set itemType(newItemType) {
    this._data.itemType = newItemType;

    this._onPropertyChanged.dispatch(this, "itemType");

    this._project.notifyProjectItemChanged(this);
  }

  get isContentLoaded() {
    if (this.storageType === ProjectItemStorageType.folder) {
      if (!this.defaultFolder) {
        return false;
      }

      if (!this.defaultFolder.isLoaded) {
        return false;
      }

      if (this.itemType === ProjectItemType.worldFolder) {
        if (!this.defaultFolder.manager || !(this.defaultFolder.manager instanceof MCWorld)) {
          return false;
        }

        const world = this.defaultFolder.manager as MCWorld;

        return world.isLoaded;
      }

      return true;
    } else if (this.storageType === ProjectItemStorageType.singleFile) {
      const itemFile = this.primaryFile;

      if (!itemFile) {
        return false;
      }

      if (!itemFile.isContentLoaded) {
        return false;
      }

      if (this.isWorld) {
        if (!itemFile.manager || !(itemFile.manager instanceof MCWorld)) {
          return false;
        }

        const world = itemFile.manager as MCWorld;

        return world.isLoaded;
      }

      return this._isFileContentProcessed;
    }

    Log.unexpectedContentState();

    return false;
  }

  get tags() {
    return this._data.tags;
  }

  /** Undoes a provisional setFile(), so the item finds its file by its path again. */
  unbindFile(file: IFile) {
    if (this._defaultFile === file) {
      this._defaultFile = null;
      this._primaryFile = undefined;
      this._isFileContentProcessed = false;
    }
  }

  async setFile(file: IFile) {
    if (file !== this._defaultFile) {
      this._defaultFile = file;
      this._primaryFile = undefined;

      this._isFileContentProcessed = false;
    }
  }

  get needsSave() {
    if (
      this._defaultFile === null &&
      this.creationType === ProjectItemCreationType.generated &&
      this.storageType === ProjectItemStorageType.singleFile
    ) {
      return true;
    }

    if (this._defaultFile === null) {
      return false;
    }

    let val = this._defaultFile.needsSave;

    if (!val) {
      if (
        this.isFileContainerStorageItem &&
        this._defaultFile.fileContainerStorage &&
        this._defaultFile.fileContainerStorage instanceof ZipStorage
      ) {
        val = (this._defaultFile.fileContainerStorage as ZipStorage).isContentUpdated;
      }

      if (!val) {
        const jsFile = this.getJavaScriptLibTwin();

        if (jsFile !== undefined) {
          val = jsFile.needsSave;
        }
      }
    }

    return val;
  }

  updateProjectPath() {
    if (this._project && this._project.projectFolder) {
      if (this._defaultFile) {
        this.projectPath = this._defaultFile.getFolderRelativePath(this._project.projectFolder);
      } else if (this._defaultFolder) {
        this.projectPath = this._defaultFolder.getFolderRelativePath(this._project.projectFolder);
      }
    }
  }

  /**
   * Renames the item's file to `newFileBaseName` plus its extension, and returns the files that changed. A block is
   * also renamed inside its content and the files that use its name (see BlockTypeRenamer), and its file gets the
   * normalized name its identifier uses. Throws, without renaming anything, when that can't be done. Renames in a
   * project run one at a time, so two can't both check, and then both take, the same name.
   */
  async rename(newFileBaseName: string): Promise<IFile[]> {
    const previous = renamesInProgress.get(this._project) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(() => this._rename(newFileBaseName));

    renamesInProgress.set(this._project, current);

    return current;
  }

  private async _rename(newFileBaseName: string): Promise<IFile[]> {
    // Before loading: an out-of-date item would load, and may write, whatever file has its path now.
    this._project.checkItemIsInProject(this);
    this._project.checkNameIsUsable(newFileBaseName);

    if (!this.isContentLoaded) {
      await this.loadContent();
    }

    await this._project.ensureProjectFolder();

    if (this._project.projectFolder === undefined || this._project.projectFolder === null) {
      return [];
    }

    let blockRename: IBlockRenamePlan | undefined;

    if (this._defaultFile !== null && this.itemType === ProjectItemType.blockTypeBehavior) {
      // Archives, server storage (as mct edit uses), and read-only storage can't rename files, so a block there can't
      // be renamed, file or content.
      const storage = this._defaultFile.parentFolder.storage;

      if (storage.readOnly || storage instanceof ZipStorage || storage instanceof HttpStorage) {
        throw new Error(
          `Can't rename '${this.name}' because it's inside an archive, such as a .zip or .mcpack file, or storage ` +
            `that can't rename files.`
        );
      }

      const { default: BlockTypeRenamer } = await import("./BlockTypeRenamer");

      blockRename = await BlockTypeRenamer.plan(this, this._defaultFile, newFileBaseName);
      newFileBaseName = blockRename.fileBaseName;
    }

    // Refused before anything changes when another item has the new path.
    if (this._defaultFile !== null) {
      const newFileName = newFileBaseName + "." + this._defaultFile.type;
      const folderProjectPath = this._defaultFile.parentFolder.getFolderRelativePath(this._project.projectFolder);

      if (folderProjectPath !== undefined && newFileName !== this._defaultFile.name) {
        this._project.checkItemPathIsFree(this, folderProjectPath + newFileName);
      }
    }

    // The block's content changes first, in memory, straight after the plan's check that nothing it read has
    // changed, with no await in between. Editors showing those files are told right away, before the move awaits.
    const changedFiles = blockRename?.apply() ?? [];

    this._project.notifyFilesRewritten(changedFiles);

    let moveError: unknown;

    if (this._defaultFile !== null) {
      const file = this._defaultFile;
      const newFileName = newFileBaseName + "." + file.type;
      const previousPath = this.projectPath ?? undefined;

      // moveTo refuses a path that has a file, including this one, so a rename that keeps the name (such as
      // one that only gives a block the identifier its file already names) doesn't move it.
      if (newFileName !== file.name) {
        try {
          await file.moveTo(file.parentFolder.storageRelativePath + newFileName);

          if (!changedFiles.includes(file)) {
            changedFiles.push(file);
          }
        } catch (e) {
          moveError = e;
        }
      }

      // Some storage renames the file in memory before a later step fails, so the item takes whatever name the
      // file has now.
      this._data.name = file.name;

      this.projectPath = file.getFolderRelativePath(this._project.projectFolder);
      this.storageType = ProjectItemStorageType.singleFile;
      this._project.followChangedFile(previousPath, this.projectPath ?? undefined);
    } else {
      this._data.name = newFileBaseName;
    }

    if (moveError !== undefined) {
      this._onPropertyChanged.dispatch(this, "name");
      this._project.notifyProjectItemChanged(this);

      const message = moveError instanceof Error ? moveError.message : String(moveError);

      if (!blockRename?.newId) {
        throw moveError;
      }

      // A renamed block's content is consistent without the move: its file just keeps its old name.
      throw new FileNotMovedError(
        `Renamed the block to '${blockRename.newId}', but couldn't rename its file '${this._data.name}': ${message}`
      );
    }

    this._onPropertyChanged.dispatch(this, "name");

    this._project.notifyProjectItemChanged(this);

    await this._project.persistItemListAfter("renamed");

    return changedFiles;
  }

  async deleteItem() {
    this._project.checkItemIsInProject(this);

    if (!this.isContentLoaded) {
      await this.loadContent();
    }
    await ProjectItemRelations.deleteLinksFromParents(this);

    if (this._defaultFile !== null) {
      await this._defaultFile.deleteThisFile();
    }

    this._project.removeItem(this);

    await this._project.persistItemListAfter("deleted");
  }

  /** Points the item at its file after the file was moved some way other than rename(). */
  followMovedFile(file: IFile, previousFileName: string) {
    // Bound to the moved file, so an item inference added for it while it moved is recognized as a
    // duplicate, and a file object something created at the old path meanwhile is let go.
    if (this._defaultFile !== file) {
      this.setFile(file);
    }

    if (this._data.name === previousFileName) {
      this._data.name = file.name;
    }

    if (this._project.projectFolder) {
      const newProjectPath = file.getFolderRelativePath(this._project.projectFolder);

      if (newProjectPath !== undefined) {
        this.projectPath = newProjectPath;
      }
    }

    this._onPropertyChanged.dispatch(this, "name");

    this._project.notifyProjectItemChanged(this);
  }

  get imageUrl() {
    if (this._imageUrlBase64Cache === null) {
      return undefined;
    }

    if (this._imageUrlBase64Cache) {
      return this._imageUrlBase64Cache;
    }

    // Check for cached thumbnail (generated by worker for geometry models, etc.)
    if (this._data.cachedThumbnail) {
      this._imageUrlBase64Cache = this._data.cachedThumbnail;
      return this._imageUrlBase64Cache;
    }

    if (this.itemType === ProjectItemType.worldFolder) {
      if (this.defaultFolder) {
        if (this.defaultFolder.manager instanceof MCWorld) {
          const world = this.defaultFolder.manager as MCWorld;

          if (world.isLoaded) {
            this._imageUrlBase64Cache = "data:image/jpg;base64, " + world.imageBase64;

            return this._imageUrlBase64Cache;
          }
        }
      }
    } else if (this.isWorld) {
      const itemFile = this.primaryFile;

      if (itemFile) {
        if (itemFile.manager instanceof MCWorld) {
          const world = itemFile.manager as MCWorld;

          if (world.isLoaded) {
            return "data:image/jpg;base64, " + world.imageBase64;
          }
        }
      }
    } else if (this.projectPath && ProjectItemUtilities.isImageType(this.itemType)) {
      if (this.projectPath && this.projectPath.endsWith(".tga")) {
        // TGA files need async conversion, handled elsewhere
        this._imageUrlBase64Cache = null;
      } else if (this._defaultFile && this._defaultFile.content && this._defaultFile.content instanceof Uint8Array) {
        if (this._defaultFile.content.length > 10000) {
          this._imageUrlBase64Cache = null;
          return undefined;
        }

        // Determine the correct MIME type based on file extension
        const ext = StorageUtilities.getTypeFromName(this.projectPath || "");
        let mimeType = "image/png"; // Default to PNG
        if (ext === "jpg" || ext === "jpeg") {
          mimeType = "image/jpeg";
        } else if (ext === "gif") {
          mimeType = "image/gif";
        } else if (ext === "webp") {
          mimeType = "image/webp";
        }

        this._imageUrlBase64Cache =
          "data:" + mimeType + ";base64," + Utilities.uint8ArrayToBase64(this._defaultFile.content);

        return this._imageUrlBase64Cache;
      }
    }

    return undefined;
  }

  get name() {
    if (this.itemType === ProjectItemType.worldFolder) {
      if (this.defaultFolder) {
        if (this.defaultFolder.manager instanceof MCWorld) {
          const world = this.defaultFolder.manager as MCWorld;

          if (world.isLoaded) {
            return world.name;
          }
        }
      }
    } else if (this.itemType === ProjectItemType.MCWorld || this.itemType === ProjectItemType.MCTemplate) {
      const itemFile = this.primaryFile;

      if (itemFile) {
        if (itemFile.manager instanceof MCWorld) {
          const world = itemFile.manager as MCWorld;

          if (world.isLoaded) {
            return world.name;
          }
        }
      }
    }

    // for certain types of project items, the name of the file is critical
    if (
      this.projectPath &&
      (this.itemType === ProjectItemType.js ||
        this.itemType === ProjectItemType.ts ||
        this.itemType === ProjectItemType.testJs ||
        this.itemType === ProjectItemType.structure)
    ) {
      return StorageUtilities.getLeafName(this.projectPath);
    }

    if (this._data.name !== undefined) {
      return this._data.name;
    }

    if (this.projectPath) {
      return StorageUtilities.getLeafName(this.projectPath);
    }

    return "untitled";
  }

  async loadFolder() {
    if (this.storageType === ProjectItemStorageType.folder) {
      if (
        this._defaultFolder === null &&
        this.projectPath !== null &&
        this.projectPath !== undefined &&
        this.projectPath.startsWith("/") &&
        this._project.projectFolder !== null &&
        this._project.projectFolder !== undefined
      ) {
        const prefixPaths = this.projectPath.split("#");

        if (prefixPaths.length > 1) {
          let folderToLoadFrom: IFolder | undefined = this._project.projectFolder;

          for (let i = 0; i < prefixPaths.length - 1; i++) {
            if (folderToLoadFrom) {
              const zipFile: IFile = await folderToLoadFrom.ensureFileFromRelativePath(prefixPaths[i]);

              if (!zipFile.isContentLoaded) {
                await zipFile.loadContent();
              }

              if (zipFile.content && zipFile.content instanceof Uint8Array) {
                if (!zipFile.fileContainerStorage) {
                  const zipStorage = new ZipStorage();

                  zipStorage.storagePath = StorageUtilities.getContainerStoragePath(zipFile);

                  await zipStorage.loadFromUint8Array(zipFile.content, zipFile.name);

                  zipStorage.containerFile = zipFile;
                  zipFile.fileContainerStorage = zipStorage;
                }

                folderToLoadFrom = zipFile.fileContainerStorage.rootFolder;
              } else {
                folderToLoadFrom = undefined;
              }
            }
          }

          if (folderToLoadFrom) {
            this._defaultFolder = await folderToLoadFrom.ensureFolderFromRelativePath(
              prefixPaths[prefixPaths.length - 1]
            );
          } else {
            // Log.debugAlert("Unable to parse a containerized file path of '" + this.storagePath + "'");
            return null;
          }
        } else {
          this._defaultFolder = await this._project.projectFolder.ensureFolderFromRelativePath(this.projectPath);
        }

        await this._defaultFolder.load();

        this._onFolderRetrieved.dispatch(this, this._defaultFolder);

        if (this.itemType === ProjectItemType.worldFolder) {
          const mcworld = await MCWorld.ensureMCWorldOnFolder(
            this._defaultFolder,
            this._project,
            this._handleMCWorldLoaded
          );

          if (mcworld) {
            this.errorMessage = mcworld.storageErrorMessage;

            if (mcworld.storageErrorStatus === StorageErrorStatus.unprocessable) {
              this.errorStatus = ProjectItemErrorStatus.unprocessable;
            } else {
              this.errorStatus = ProjectItemErrorStatus.none;
            }
          }
        } else {
          this._fireLoadedEvent();
        }
      }

      return this._defaultFolder;
    }

    return undefined;
  }

  _handleMCWorldLoaded(world: MCWorld, worldA: MCWorld) {
    this._fireLoadedEvent();
  }

  _fireLoadedEvent() {
    if (this._onLoaded && this.isContentLoaded) {
      this._onLoaded.dispatch(this, this);
    }
  }

  invalidateContentProcessedState() {
    if (this._defaultFile) {
      this._defaultFile.manager = undefined;
    }

    for (const varLabel in this._variants) {
      const variant = this._variants[varLabel];

      if (variant.file) {
        variant.file.manager = undefined;
      }
    }

    this._isFileContentProcessed = false;
  }

  async getManager() {
    if (!this.isContentLoaded) {
      await this.loadContent();
    }

    if (this.storageType === ProjectItemStorageType.singleFile && this._defaultFile) {
      return this._defaultFile.manager;
    }

    if (this.storageType === ProjectItemStorageType.folder && this._defaultFolder) {
      return this._defaultFolder.manager;
    }

    return undefined;
  }

  async ensureStorage() {
    if (this.storageType === ProjectItemStorageType.folder) {
      await this.loadFolder();
    } else if (this.storageType === ProjectItemStorageType.singleFile) {
      await this.ensureFileStorage();
    }
  }

  get isStorageEnsured() {
    if (this.storageType === ProjectItemStorageType.folder) {
      return !!this._defaultFolder;
    }
    return !!this.primaryFile;
  }

  async loadContentDirect() {
    if (this.storageType === ProjectItemStorageType.folder) {
      await this.loadFolder();
    } else if (this.storageType === ProjectItemStorageType.singleFile) {
      await this.loadFileContent();
    }
  }

  async ensureFileStorage() {
    if (
      this.storageType === ProjectItemStorageType.singleFile &&
      this._defaultFile === null &&
      this.projectPath !== null &&
      this.projectPath !== undefined &&
      this.projectPath.startsWith("/") &&
      this._project.projectFolder !== null &&
      this._project.projectFolder !== undefined
    ) {
      // Split on '#' to handle container paths (e.g. archive.mcr#inner/path).
      // However, a '#' that appears at the start of a path component is part of
      // the filename, not a container delimiter — re-join those segments.
      const rawParts = this.projectPath.split("#");
      const prefixPaths: string[] = [];
      for (let k = 0; k < rawParts.length; k++) {
        if (k > 0 && prefixPaths.length > 0 && prefixPaths[prefixPaths.length - 1].endsWith("/")) {
          // Previous segment ends with '/' so the '#' was the start of a filename
          prefixPaths[prefixPaths.length - 1] += "#" + rawParts[k];
        } else {
          prefixPaths.push(rawParts[k]);
        }
      }

      if (prefixPaths.length > 1) {
        let folderToLoadFrom: IFolder | undefined = this._project.projectFolder;

        for (let i = 0; i < prefixPaths.length - 1; i++) {
          if (folderToLoadFrom) {
            const zipFile: IFile = await folderToLoadFrom.ensureFileFromRelativePath(prefixPaths[i]);

            if (!zipFile.isContentLoaded) {
              await zipFile.loadContent();
            }

            if (zipFile.content && zipFile.content instanceof Uint8Array) {
              if (!zipFile.fileContainerStorage) {
                const zipStorage = new ZipStorage();

                zipStorage.storagePath = StorageUtilities.getContainerStoragePath(zipFile);

                await zipStorage.loadFromUint8Array(zipFile.content, zipFile.name);

                zipStorage.containerFile = zipFile;
                zipFile.fileContainerStorage = zipStorage;
              }

              folderToLoadFrom = zipFile.fileContainerStorage.rootFolder;
            } else {
              folderToLoadFrom = undefined;
            }
          }
        }

        if (folderToLoadFrom) {
          this._defaultFile = await folderToLoadFrom.ensureFileFromRelativePath(prefixPaths[prefixPaths.length - 1]);

          this._isFileContentProcessed = false;
        } else {
          Log.debugAlert("Unable to parse a containerized file path of '" + this.projectPath + "'");
          return null;
        }
      } else {
        const projectFolder = this._project.projectFolder;
        let file: IFile | undefined;

        // Looked up again if a folder move changes the item's path meanwhile, so the item doesn't
        // bind to, or create, a file at its old path. A missing file is created only at a path that
        // stayed put.
        for (;;) {
          const projectPath: string | null | undefined = this.projectPath;

          if (!projectPath) {
            return this._defaultFile;
          }

          file = await projectFolder.getFileFromRelativePath(projectPath);

          if (file === undefined && this.projectPath === projectPath) {
            file = await projectFolder.ensureFileFromRelativePath(projectPath);
          }

          if (this.projectPath === projectPath) {
            break;
          }
        }

        // A move or delete may have bound the item to its file while the lookup ran; keep that.
        if (this._defaultFile === null && file) {
          this._defaultFile = file;
          this._isFileContentProcessed = false;
        }
      }
    }

    return this._defaultFile;
  }

  async loadFileContent() {
    if (this._isFileContentProcessed) {
      return this._defaultFile;
    }

    if (!this._defaultFile) {
      await this.ensureFileStorage();
    }

    const variants = this._getVariantList();

    for (const variant of variants) {
      await variant.ensureAndLoadFileStorage();
    }

    if (this._defaultFile) {
      await this.loadFileStorage();
    } else if (variants.length > 0 && !this._isFileContentProcessed) {
      // For variant-only items (no default file), mark as processed after
      // all variant files have been loaded. Without this, isContentLoaded
      // stays false forever because loadFileStorage() requires _defaultFile.
      this._isFileContentProcessed = true;
      this._fireLoadedEvent();
    }

    return this._defaultFile;
  }

  async loadFileStorage() {
    if (!this._isFileContentProcessed && this._defaultFile) {
      if (this._data.creationType === ProjectItemCreationType.generated) {
        await ProjectAutogeneration.updateItemAutogeneration(this, true);
      } else {
        if (!this._defaultFile.isContentLoaded) {
          await this._defaultFile.loadContent();
        }
      }

      await ProjectAutogeneration.updateItemAutogeneratedSideFiles(this);

      this._isFileContentProcessed = true;

      this._onFileRetrieved.dispatch(this, this._defaultFile);

      if (this.itemType === ProjectItemType.MCWorld || this.itemType === ProjectItemType.MCTemplate) {
        const mcworld = await MCWorld.ensureOnFile(this._defaultFile, this._project, this._handleMCWorldLoaded);

        if (mcworld) {
          this.errorMessage = mcworld.storageErrorMessage;

          if (mcworld.storageErrorStatus === StorageErrorStatus.unprocessable) {
            this.errorStatus = ProjectItemErrorStatus.unprocessable;
          } else {
            this.errorStatus = ProjectItemErrorStatus.none;
          }
        }
      } else if (this.itemType === ProjectItemType.entityTypeBehavior) {
        await EntityTypeDefinition.ensureOnFile(this._defaultFile);

        this._fireLoadedEvent();
      } else {
        this._fireLoadedEvent();
      }
    }
  }

  async getJsonObject(): Promise<object | undefined> {
    let strContent = await this.getStringContent();

    if (!strContent) {
      return undefined;
    }

    let obj = undefined;

    try {
      strContent = Utilities.fixJsonContent(strContent);
      obj = JSON.parse(strContent);
    } catch (e) {
      Log.debug("Could not parse content '" + strContent + "': " + e, this.project.name);
    }

    return obj;
  }

  async getStringContent(): Promise<string | undefined> {
    if (!this.isContentLoaded) {
      await this.loadContent();
    }

    const pf = this.primaryFile;

    if (!pf) {
      return undefined;
    }

    if (!pf.isContentLoaded) {
      await pf.loadContent();
    }

    if (pf.content instanceof Uint8Array || pf.content === null) {
      return undefined;
    }

    return pf.content;
  }

  async getContentAsJson(): Promise<any | null> {
    const file = await this.loadFileContent();
    return file && (await StorageUtilities.getJsonObject(file));
  }

  async loadContent() {
    if (this.isContentLoaded) {
      return true;
    }

    if (this._isLoading) {
      const pendingLoad = this._pendingLoadRequests;

      const prom = (resolve: (value: unknown) => void, reject: (reason?: any) => void) => {
        pendingLoad.push(resolve);
      };

      await new Promise(prom);

      return true;
    } else {
      this._isLoading = true;

      await this.loadContentDirect();

      this._isLoading = false;

      const pendingLoad = this._pendingLoadRequests;
      this._pendingLoadRequests = [];

      for (const prom of pendingLoad) {
        prom(undefined);
      }

      return true;
    }
  }

  async prepareToSave() {
    if (!this.isContentLoaded) {
      await this.loadContent();
    }

    await ProjectAutogeneration.updateItemAutogeneration(this);
    await ProjectAutogeneration.updateItemAutogeneratedSideFiles(this);

    if (
      !this.isInFileContainer &&
      this.isFileContainerStorageItem &&
      this.primaryFile &&
      this.primaryFile.fileContainerStorage &&
      this.primaryFile.fileContainerStorage instanceof ZipStorage
    ) {
      const zs = this.primaryFile.fileContainerStorage as ZipStorage;

      if (zs.isContentUpdated && (zs.errorStatus === undefined || zs.errorStatus === StorageErrorStatus.none)) {
        const op = await this._project.creatorTools.notifyOperationStarted(
          "Zipping file '" + this.primaryFile.storageRelativePath + "'..."
        );
        const bytes = await zs.generateUint8ArrayAsync();
        await this._project.creatorTools.notifyOperationEnded(
          op,
          "Done zipping file '" + this.primaryFile.storageRelativePath + "'."
        );

        this.primaryFile.setContent(bytes, FileUpdateType.versionlessEdit);
      }
    }
  }

  getJavaScriptLibTwin() {
    if (!this._defaultFile) {
      return undefined;
    }

    if (this.itemType === ProjectItemType.ts) {
      const libScriptsFolder = this.project.getLibScriptsFolder();

      if (!libScriptsFolder) {
        return undefined;
      }

      const jsTwinName = StorageUtilities.canonicalizeName(
        StorageUtilities.getBaseFromName(this._defaultFile.name) + ".js"
      );

      return libScriptsFolder.ensureFile(jsTwinName);
    }

    return undefined;
  }

  getFunctionTwin() {
    if (!this._defaultFile) {
      return undefined;
    }

    if (this.itemType === ProjectItemType.actionSet) {
      const functionTwinName = StorageUtilities.canonicalizeName(
        StorageUtilities.getBaseFromName(this._defaultFile.name) + ".mcfunction"
      );

      let functionFolder = this._defaultFile.parentFolder;

      if (functionFolder.name === "scripts" && functionFolder.parentFolder) {
        functionFolder = functionFolder.parentFolder.ensureFolder("functions");
      }

      return functionFolder.files[functionTwinName];
    }

    return undefined;
  }

  async saveContent() {
    if (this._defaultFile) {
      await this._defaultFile.saveContent();

      // these next two are associated with action set
      const jsFile = this.getJavaScriptLibTwin();

      if (jsFile !== undefined && jsFile.needsSave) {
        await jsFile.saveContent();
      }

      const functionFile = this.getFunctionTwin();

      if (functionFile !== undefined && functionFile.needsSave) {
        await functionFile.saveContent();
      }
    }
  }

  hasTag(name: string) {
    return this.tags.includes(name);
  }

  ensureTag(name: string) {
    if (this.hasTag(name)) {
      return;
    }

    this.tags.push(name);
  }
}
