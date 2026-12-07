// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/*
 * ==========================================================================================
 * PROJECT - CORE PROJECT MANAGEMENT NOTES
 * ==========================================================================================
 *
 * OVERVIEW:
 * ---------
 * Project is the central class for managing a Minecraft content project. It handles:
 * - Project structure (behavior packs, resource packs, worlds, scripts)
 * - Item discovery and inference from folder structure
 * - Pack management (BehaviorManifest, ResourceManifest)
 * - Validation integration via ProjectInfoSet
 * - Export/deployment coordination
 *
 * PROJECT STRUCTURE:
 * ------------------
 * A project typically contains:
 * - behaviorPacksContainer/ - Behavior pack folders
 * - resourcePacksContainer/ - Resource pack folders
 * - worldContainer/ - World folders
 * - docsContainer/ - Documentation
 * - defaultBehaviorPackFolder, defaultResourcePackFolder - Primary packs
 *
 * KEY METHOD: _inferProjectItemsFromFolder():
 * -------------------------------------------
 * This is the monster recursive function that scans a folder tree and creates
 * ProjectItem objects based on file type and location. Logic includes:
 * - Path-based type inference (items/ folder → itemTypeBehaviorJson)
 * - Extension-based inference (.mcfunction, .json, .ts)
 * - Manifest detection for pack identification
 * - World detection from level.dat
 *
 * PROJECTITEM RELATIONSHIP:
 * -------------------------
 * - Project contains ProjectItem[] in #items
 * - Items indexed by #itemsByProjectPath (canonicalized storage path)
 * - Items grouped by #itemsByType for quick type lookups
 * - Each ProjectItem has storagePath relative to project root
 * - Items link to IFile via file property, with .manager for type-specific logic
 *
 * PACK MANAGEMENT:
 * ----------------
 * - #packs: Pack[] - All discovered packs (behavior, resource, skin, world)
 * - Pack objects wrap manifest files and provide pack-level operations
 * - hasMultiplePacksOfSameType affects folder structure assumptions
 * - processProjectFolder picks the default pack folders (where new content goes). It classifies a pack
 *   by its manifest's module types, then by folder names inside the project (getPackFolderContext), never
 *   by the folders above the project: a parent folder named "design-model-run" once made a behavior pack
 *   the default design pack, so Creator Tools' design files were written into (and shipped with) it.
 *   Packs in archives saved in the project are walked last, so a packaged copy (dist/x.mcaddon) never
 *   takes the default slot from an unpacked pack.
 *
 * BUILD FOLDERS:
 * --------------
 * - Source scripts live in scripts/ at the project root (getMainScriptsFolder). The build writes
 *   bundled JavaScript to dist/scripts/ (ensureDistBuildScriptsFolder), and the script editor writes
 *   each .ts file's JavaScript to lib/scripts/ (getLibScriptsFolder). Exports copy scripts/ without
 *   its .ts files into the behavior pack, then only the entry bundle from dist/scripts/, so it wins.
 * - Inference skips dist/, lib/, build/ and out/ folders but doesn't change these folders. It used
 *   to set them to the folder holding a dist/ or lib/ folder, which at the project root sent both
 *   writers to the source scripts/ folder, so exports shipped the .ts files. Restored backups hit
 *   this, since a backup includes dist/ and lib/ once the project has been built. The folder holding
 *   build output is still recorded, as folderWithBuildOutput, for DedicatedServer.deploy.
 *
 * ARCHIVES (.mcaddon, .mcpack, .zip, ...):
 * ----------------------------------------
 * - Items inside an archive have project paths like "/addon.mcaddon#/demo_bp.mcpack#/manifest.json";
 *   inference builds them from the chain of archive paths.
 * - A pack's own path comes from its folder's getFolderRelativePath(), which uses folder extended
 *   paths, so the two only agree if each archive storage's storagePath keeps the whole chain
 *   (StorageUtilities.getContainerStoragePath). When an archive inside another archive dropped the
 *   outer prefix, its packs couldn't find their manifests ("Packs must have exactly one manifest").
 *   Build the chain from storage-relative paths: files and folders on disk report absolute OS paths
 *   in fullPath/extendedPath, which breaks item lookups and, on Windows, pack paths.
 * - Pack.getPackItems() leaves out the contents of archives saved inside a pack's folder; those
 *   archives' packs are separate packs.
 * - An archive saved in the project is a separate package (a packaged copy or backup): its packs
 *   never stand in for the project's unpacked packs, even with the same UUIDs, so cross-pack lookups
 *   such as a recipe naming a block must not resolve across that boundary. Within a package, a pack
 *   can only use definitions from itself, the packs it depends on, and, for a pack embedded in a
 *   world, the packs the world applies (ProjectItemUtilities.isAlwaysLoadedWith).
 *   Embedded packs from different worlds and saved backups inside an opened package stay separate.
 *   Uploaded packages can set projectFolder directly without projectCabinetFile; only at the
 *   storage root does storage.containerFile identify the enclosing package for block-link scope.
 *   StorageUtilities.getContainerPathParts splits a project path at its archives.
 * - Creator Tools' own working folders (design_packs/, .mct/) count only beside the packs at the
 *   root of the project or of an archive in it; a same-named folder inside a pack, or beside the
 *   manifest of a root that's itself a pack (such as an .mcpack), ships with the pack
 *   (ProjectItemUtilities.isInCreatorToolsFolder).
 *
 * VARIANTS:
 * ---------
 * - variants: { [label]: ProjectVariant } - Alternative configurations
 * - Used for multi-target builds (different Minecraft versions, platforms)
 * - ProjectItemVariantCreateManager handles variant-specific item creation
 *
 * LOADING SEQUENCE FOR EXTERNAL USERS:
 * ------------------------------------
 * 1. new Project(creatorTools, folder, prefsFile) - Basic setup
 * 2. loadPreferencesAndFolder() - Basic loading from prefsFile JSON (isLoaded)
 * 3. inferProjectItemsFromFolder() - Create ProjectItems from files.
 *     This is a somewhat expensive operation, and only needs to be done on
 *     first instantiation on a folder, or if the folder/file set structure
 *     changes
 * 4. ensureInflate() - Load file contents and initialize managers (isInflated)
 *
 * A localFilePath binds the project to that package. Missing or unreadable packages fail loading;
 * they must never fall back to projectsStorage, where a same-name saved project may be unrelated.
 * StorageUtilities.getFileStorageFolder reports container errors as strings for file-level validation.
 * Project loading promotes those errors to failures, retaining the cause in errorState/errorMessage.
 * Hosts such as Electron reuse IFile instances. Rejection and an explicit forced reload must discard both
 * the outer file's loaded bytes and its parsed container, without disposing the reusable outer IFile.
 * Before disposing a cabinet, unloadProjectCabinet also clears folder-derived items, indexes, pack/world
 * folders, localization and validation caches. Accessory input paths are retained, but their inferred
 * registrations are rebuilt so a retry cannot expose disposed files or accumulate duplicate accessories.
 * Inflation retains items already inferred from the current storage: their runtime bindings can point to
 * external accessory files, whose origin cannot be reconstructed from serialized project-relative paths.
 * Ordinary successful ensures retain the cached package, including any unsaved edits.
 *
 * Package reload is fail-fast while a Project-managed read/validation/relation pass or worker serialization
 * is active. Nested reads never wait on their own operation; callers retry reload after the read completes.
 * Reads started during an actual reload are rejected too. Worker computation uses a separate snapshot, so
 * reload may proceed once serialization ends, but generation guards reject obsolete results and identity
 * checks keep an old promise's cleanup from clearing newer work.
 *
 * Manifest-inferred variants are transient package state. The last loaded/saved preference variant data
 * is copied separately; unload restores external configuration (including overlapping labels) and drops
 * discarded package inference. Preferences inside the discarded cabinet are discarded with it.
 *
 * NAME, TITLE, AND VERSION:
 * -------------------------
 * - name: what Creator Tools lists the project as, and what downloads and exports are named after. Creators
 *   can rename a project (ProjectUtilities.applyName), so don't use it to find the project's files.
 * - storageName: the name the project's storage was created under (such as its saved settings file,
 *   <storageName>.json in Creator Tools' projects folder, and its storage folder). It never changes, so storage
 *   lookups, CreatorTools.getProjectByStorageName, and the #project/<storageName> URL hash keep finding a renamed
 *   project. Saved as data.storageName the first time the project is renamed; until then it's the same as name.
 *   When no short name is set, effectiveShortName (and so the default namespace) comes from storageName, so a
 *   rename doesn't change the namespace of content added later.
 * - title: the pack name Minecraft shows; ProjectUtilities.applyTitle copies it to the default pack
 *   manifests' header.name. Independent of name.
 * - versionMajor/Minor/Patch: ProjectUtilities.applyVersion copies the version to the default pack
 *   manifests' header.version, and moves dependencies and world pack references that pointed at the old
 *   version. Inference reads it back from the manifests.
 * - ensurePreferencesLoaded (used by the home page's project list) does nothing for a loaded project: its
 *   in-memory settings are the newest, and reading the file again could undo an edit that isn't saved yet.
 *
 * OPTIONAL ADDITION THINGS YOU SHOULD DO:
 * ---------------------------------------
 *
 * The web app, for example, does these asynchronously after first load.
 * These operations can take minutes to run, depending on project size.
 *
 * processRelations() - Build cross-item dependency graph (best done async)
 *
 *
 * INTERNAL FUNCTIONS
 * ------------------
 * loadFolderStructure() - Discover folder hierarchy and rough mapping
 *
 * EVENTS:
 * -------
 * - onPropertyChanged: Project metadata changed
 * - onLoaded: Folder structure loaded
 * - onInflated: All items loaded
 * - onItemChanged/Added/Removed: Item list modifications
 * - onItemContentChanged: Item file content changed
 * - onNeedsSaveChanged: Dirty state changed
 *
 * WORLD SETTINGS:
 * ---------------
 * - worldSettings: IWorldSettings - Default world configuration
 * - editorWorldSettings: Settings for Editor API worlds
 * - ensureWorldSettings() / ensureEditorWorldSettings() - Lazy initialization
 *
 * RELATED FILES:
 * --------------
 * - ProjectItem.ts: Individual item management
 * - ProjectUtilities.ts: Static helper methods (moved from Project)
 * - ProjectExporter.ts: Export/packaging logic
 * - ProjectInfoSet.ts: Validation integration
 * - Pack.ts: Pack-level operations
 * - ProjectItemInference.ts: Item type inference logic
 *
 * FOLDER CONTEXTS (FolderContext enum):
 * -------------------------------------
 * Used to identify folder purpose during inference:
 * - behaviorPack (1), resourcePack (2), skinPack (3)
 * - world (5), docs (4), typeDefs (6)
 * - distBuildFolder (7), vscodeFolder (8)
 * - mctoolsWorkingFolder (13), designPack (14)
 *
 * COMMON PATTERNS:
 * ----------------
 * - Get item: project.getItemByProjectPath(storagePath)
 * - Get items by type: project.getItemsByType(ProjectItemType.entityTypeBehaviorJson)
 * - Ensure folder: project.ensureDefaultBehaviorPackFolder()
 * - Save project: project.save()
 *
 * ==========================================================================================
 */

import IFile, { FileUpdateType } from "../storage/IFile";
import IFolder from "../storage/IFolder";
import CreatorTools from "./CreatorTools";
import IProjectData, {
  ProjectEditPreference,
  ProjectRole,
  ProjectScriptLanguage,
  ProjectScriptVersion,
} from "./IProjectData";
import { ProjectDataType, ProjectFocus } from "./IProjectData";
import ProjectItem, { IProjectItemContentUpdateEvent } from "./ProjectItem";
import IProjectItemData, { ProjectItemCreationType, ProjectItemStorageType, ProjectItemType } from "./IProjectItemData";
import Utilities from "./../core/Utilities";
import SecurityUtilities from "./../core/SecurityUtilities";
import { EventDispatcher } from "ste-events";
import StorageUtilities from "../storage/StorageUtilities";
import ZipStorage from "../storage/ZipStorage";
import Log from "../core/Log";
import DifferenceSet from "../storage/DifferenceSet";
import IProjectScriptState from "./IProjectScriptState";
import ProjectUtilities from "./ProjectUtilities";
import IStorage, { IFileUpdateEvent, IFolderMove } from "../storage/IStorage";
import { GameType, Generator } from "../minecraft/WorldLevelDat";
import { BackupType } from "../minecraft/IWorldSettings";
import BehaviorManifestDefinition from "../minecraft/BehaviorManifestDefinition";
import MinecraftUtilities from "../minecraft/MinecraftUtilities";
import LocManager from "../minecraft/LocManager";
import ProjectInfoSet from "../info/ProjectInfoSet";
import ProjectInfoItem from "../info/ProjectInfoItem";
import ProjectUpdateRunner from "../updates/ProjectUpdateRunner";
import ProjectUpdateResult from "../updates/ProjectUpdateResult";
import InfoGeneratorTopicUtilities from "../info/InfoGeneratorTopicUtilities";
import GeneratorRegistrations from "../info/registration/GeneratorRegistrations";

import TelemetryImpl from "../analytics/Telemetry";
import TelemetryStub from "../analytics/TelemetryStub";

let telemetry = TelemetryStub;

// @ts-ignore - ENABLE_ANALYTICS is injected by webpack and vite configs
if (typeof ENABLE_ANALYTICS !== "undefined" && ENABLE_ANALYTICS === true) {
  telemetry = TelemetryImpl;
}

import { TelemetryEvents, TelemetryProperties } from "../analytics/TelemetryConstants";
import { StatusTopic, StatusType } from "./Status";
import { ProjectInfoSuite } from "../info/IProjectInfoData";
import Pack, { PackType } from "../minecraft/Pack";
import { IErrorable } from "../core/IErrorable";
import ProjectDeploySync from "./ProjectDeploySync";
import { CreatorToolsEditPreference, MinecraftTrack } from "./ICreatorToolsData";
import ProjectItemRelations from "./ProjectItemRelations";
import ResourceManifestDefinition from "../minecraft/ResourceManifestDefinition";
import ISimpleReference from "../dataform/ISimpleReference";
import ProjectLookupUtilities from "./ProjectLookupUtilities";
import ProjectVariant from "./ProjectVariant";
import { ProjectItemVariantType } from "./IProjectItemVariant";
import ProjectItemInference from "./ProjectItemInference";
import IVersionContent from "../storage/IVersionContent";
import { getProjectWorkerManager, ProjectOperationCancelledError } from "./IProjectWorkerManager";
import { ScriptModuleInfoProvider } from "../langcore/javascript/ScriptModuleInfo";
import type IProjectSaveContext from "./IProjectSaveContext";

export enum ProjectAutoDeploymentMode {
  deployOnSave = 0,
  noAutoDeployment = 1,
}

export enum ProjectErrorState {
  noError = 0,
  projectFolderOrFileDoesNotExist = 1,
  cabinetFileCouldNotBeProcessed = 2,
}

export enum FolderContext {
  unknown = 0,
  behaviorPack = 1,
  resourcePack = 2,
  skinPack = 3,
  docs = 4,
  world = 5,
  typeDefs = 6,
  distBuildFolder = 7,
  vscodeFolder = 8,
  resourcePackSubPack = 9,
  metaData = 10,
  libFolder = 11,
  persona = 12,
  mctoolsWorkingFolder = 13,
  designPack = 14,
}

export const ProjectTargetStrings = [
  "<default>",
  "Latest Minecraft Bedrock",
  "Latest Minecraft Bedrock preview",
  "Latest Minecraft Education",
  "Latest Minecraft Education preview",
];

export const AUTOGENERATED_CONTENT_TOKEN = "==== AUTOGENERATED";
export const AUTOGENERATED_JS_SEPARATOR =
  "\n// ===== AUTOGENERATED CONTENT ===== CONTENT AT OR BELOW THIS LINE WILL BE WIPED AND UPDATED WHEN USED IN TOOLING";
export const AUTOGENERATED_WHOLEFILE_JS_SEPARATOR =
  "// ===== AUTOGENERATED FILE ===== CONTENT WITHIN THIS FILE WILL BE WIPED AND UPDATED WHEN USED IN TOOLING";
export const AUTOGENERATED_WHOLEFILE_MCFUNCTION_SEPARATOR =
  "# ===== AUTOGENERATED FILE ===== CONTENT WITHIN THIS FILE WILL BE WIPED AND UPDATED WHEN USED IN TOOLING";
export const AUTOGENERATED_WHOLEFILE_GENERAL_SEPARATOR =
  "===== AUTOGENERATED FILE ===== CONTENT WITHIN THIS FILE WILL BE WIPED AND UPDATED WHEN USED IN TOOLING";

export const minecraftScriptModules: {
  id: string;
  module_name?: string;
  uuid?: string;
  preferredVersion: string | number[];
}[] = [
  {
    id: "@minecraft/server",
    module_name: "@minecraft/server",
    preferredVersion: ScriptModuleInfoProvider.getLatestVersion("server", true) || "2.12.0-beta",
  },
  {
    id: "@minecraft/server-gametest",
    module_name: "@minecraft/server-gametest",
    preferredVersion: ScriptModuleInfoProvider.getLatestVersion("server-gametest", true) || "1.0.0-beta",
  },
  {
    id: "@minecraft/server-ui",
    module_name: "@minecraft/server-ui",
    preferredVersion: ScriptModuleInfoProvider.getLatestVersion("server-ui", true) || "2.4.0-beta",
  },
  {
    id: "@minecraft/server-admin",
    module_name: "@minecraft/server-admin",
    preferredVersion: ScriptModuleInfoProvider.getLatestVersion("server-admin", true) || "1.0.0-beta",
  },
  {
    id: "@minecraft/server-net",
    module_name: "@minecraft/server-net",
    preferredVersion: ScriptModuleInfoProvider.getLatestVersion("server-net", true) || "1.0.0-beta",
  },
  {
    id: "@minecraft/server-editor",
    module_name: "@minecraft/server-editor",
    preferredVersion: ScriptModuleInfoProvider.getLatestVersion("server-editor", true) || "0.1.0-beta",
  },
];

export const remappedMinecraftScriptModules: { [oldModuleName: string]: string } = {
  "mojang-minecraft": "@minecraft/server",
  "mojang-gametest": "@minecraft/server-gametest",
  "mojang-minecraft-ui": "@minecraft/server-ui",
  "mojang-server-admin": "@minecraft/server-admin",
  "mojang-net": "@minecraft/server-net",
  "@minecraft/server-editor-bindings": "@minecraft/server-editor",
};

export const vanillaSliceFolderSeeds = ["vanilla", "chemistry"];
const ProcessItemRelationsBatchSize = 400;

export default class Project {
  #data: IProjectData;
  #preferencesFile: IFile | null;
  #configuredVariants: IProjectData["variants"] = {};
  #creatorTools: CreatorTools;
  loc: LocManager;
  #errorState = ProjectErrorState.noError;
  #errorMessage?: string | undefined;
  #indevInfoSet: ProjectInfoSet | null = null;

  public differencesFromGitHub?: DifferenceSet;

  /** Transient action to perform after this project first opens in the editor (not persisted). */
  public pendingPostCreateAction?: string;

  /** Transient content definition to generate after this project first opens in the editor (not persisted). */
  public pendingContentDefinition?: any;

  #hasMultiplePacksOfSameType: boolean | undefined;
  #relationsProcessed: boolean = false;

  #folderStructureLoaded: boolean = false;
  #indevInfoSetNeedsUpdating: boolean = false;

  // Promise to track in-progress info set generation (allows callers to wait for existing operation)
  #infoSetGenerationPromise: Promise<ProjectInfoSet> | null = null;
  #packageGeneration = 0;
  #packageReloadInProgress = false;
  #packageReaders = new Set<Promise<void>>();
  #relationsProcessingPromise: Promise<void> | null = null;

  /**
   * Debounce timer for batching external file changes.
   * When files are added/removed externally (e.g., by MCP),
   * we batch them into a single re-inference pass.
   */
  #externalChangeDebounceTimer: NodeJS.Timeout | ReturnType<typeof setTimeout> | null = null;

  /** Pending external file additions, keyed by storage path */
  #pendingExternalAdds: Set<string> = new Set();

  /** Pending external file removals, keyed by storage path */
  #pendingExternalRemoves: Set<string> = new Set();
  #subscribedContainerStorages: Set<IStorage> = new Set();

  /** Debounce time for external file changes in milliseconds */
  static readonly EXTERNAL_CHANGE_DEBOUNCE_MS = 500;

  #mainDeployFolder: IFolder | null = null;
  #projectFolder: IFolder | null;
  #projectCabinetFile: IFile | null = null;

  #distBuildFolder: IFolder | null = null;
  #libFolder: IFolder | null = null;

  #distBuildScriptsFolder: IFolder | null = null;
  #libScriptsFolder: IFolder | null = null;

  docsContainer: IFolder | null;

  worldContainer: IFolder | null = null;

  #mainDeploySync: ProjectDeploySync | null = null;

  #isDisposed: boolean = false;

  behaviorPacksContainer: IFolder | null;
  defaultBehaviorPackFolder: IFolder | null;

  skinPacksContainer: IFolder | null;
  defaultSkinPackFolder: IFolder | null;

  personaPacksContainer: IFolder | null;
  defaultPersonaPackFolder: IFolder | null;

  designPacksContainer: IFolder | null;
  defaultDesignPackFolder: IFolder | null;
  projectItemAccessoryFolder: IFolder | null;

  #packs: Pack[] = [];

  #containerFiles: IFile[] = [];

  defaultWorldFolder: IFolder | null;

  #defaultScriptsFolder: IFolder | null;

  resourcePacksContainer: IFolder | null;
  defaultResourcePackFolder: IFolder | null;

  creationTime: number;

  #items: ProjectItem[];
  #itemsByProjectPath: Map<string, ProjectItem | undefined> = new Map();

  /** Items moveFile or deleteFile bound to a file for the operation, and how many operations use each. */
  #provisionalBindings = new Map<ProjectItem, { file: IFile; count: number }>();

  /** Set while a folder move re-keys its items, which then fills freed keys once rather than per item. */
  #isRekeyingMovedFolder = false;
  #itemsByType: Map<number, ProjectItem[] | undefined> = new Map();

  public changedFilesSinceLastSaved: { [storagePath: string]: IFile | undefined } = {};

  /** Item types that inference gives a file because of its name, such as package.json's. */
  static readonly #nameDerivedItemTypes = new Set<ProjectItemType>([
    ProjectItemType.behaviorPackManifestJson,
    ProjectItemType.resourcePackManifestJson,
    ProjectItemType.skinPackManifestJson,
    ProjectItemType.designPackManifestJson,
    ProjectItemType.personaManifestJson,
    ProjectItemType.worldTemplateManifestJson,
    ProjectItemType.catalogIndexJs,
    ProjectItemType.mcToolsProjectPreferences,
    ProjectItemType.vsCodeTasksJson,
    ProjectItemType.vsCodeLaunchJson,
    ProjectItemType.vsCodeSettingsJson,
    ProjectItemType.vsCodeExtensionsJson,
    ProjectItemType.tickJson,
    ProjectItemType.levelDat,
    ProjectItemType.levelDatOld,
    ProjectItemType.justConfigTs,
    ProjectItemType.esLintConfigMjs,
    ProjectItemType.env,
    ProjectItemType.packIconImage,
    ProjectItemType.packageJson,
    ProjectItemType.packageLockJson,
    ProjectItemType.tsconfigJson,
    ProjectItemType.jsconfigJson,
    ProjectItemType.docfxJson,
    ProjectItemType.jsdocJson,
    ProjectItemType.prettierRcJson,
    ProjectItemType.behaviorPackListJson,
    ProjectItemType.resourcePackListJson,
    ProjectItemType.behaviorPackHistoryListJson,
    ProjectItemType.resourcePackHistoryListJson,
    ProjectItemType.educationJson,
    ProjectItemType.soundCatalog,
    ProjectItemType.musicDefinitionJson,
    ProjectItemType.blocksCatalogResourceJson,
    ProjectItemType.biomesClientCatalogResource,
    ProjectItemType.soundDefinitionCatalog,
    ProjectItemType.terrainTextureCatalogResourceJson,
    ProjectItemType.globalVariablesJson,
    ProjectItemType.flipbookTexturesJson,
    ProjectItemType.itemTextureJson,
    ProjectItemType.contentsJson,
    ProjectItemType.skinCatalogJson,
    ProjectItemType.languagesCatalogJson,
    ProjectItemType.textureListJson,
    ProjectItemType.textureSetJson,
    ProjectItemType.fileListArrayJson,
    ProjectItemType.contentIndexJson,
    ProjectItemType.contentReportJson,
    ProjectItemType.modelGeometryJson,
  ]);

  /** Whole file names inference gives a role by, compared as it compares them (case and all). */
  static readonly #roleFileNames: { [name: string]: string } = {
    "manifest.json": "manifest",
    "pack_manifest.json": "manifest",
    "level.dat": "level",
    "level.dat_old": "level-old",
    "just.config.ts": "just",
    "eslint.config.mjs": "eslint",
  };

  /**
   * JSON base names (before ".json", whose case doesn't matter) inference gives a role by, with the
   * part of the path, if any, the role needs ("resource pack" for those it gives only in one).
   */
  static readonly #roleJsonBaseNames: { [baseName: string]: [string, string?] } = {
    package: ["package"],
    "package.lock": ["package-lock"],
    tsconfig: ["tsconfig"],
    jsconfig: ["jsconfig"],
    docfx: ["docfx"],
    jsdoc: ["jsdoc"],
    ".prettierrc": ["prettierrc"],
    education: ["education"],
    contents: ["contents"],
    world_behavior_packs: ["world-behavior-packs"],
    world_resource_packs: ["world-resource-packs"],
    world_behavior_pack_history: ["world-behavior-pack-history"],
    world_resource_pack_history: ["world-resource-pack-history"],
    languages: ["languages", "/texts/"],
    example_files: ["example-files"],
    sounds: ["sounds", "resource pack"],
    sound_definitions: ["sound-definitions", "resource pack"],
    music_definitions: ["music-definitions", "resource pack"],
    blocks: ["blocks", "resource pack"],
    biomes_client: ["biomes-client", "resource pack"],
  };

  /** Path endings inference gives a role by, ignoring case, with the part of the path the role needs. */
  static readonly #rolePathEndings: [string, string, string?][] = [
    ["/scripts/index.js", "index"],
    ["/tick.json", "tick"],
    ["tasks.json", "vscode-tasks", "/.vscode/"],
    ["launch.json", "vscode-launch", "/.vscode/"],
    ["settings.json", "vscode-settings", "/.vscode/"],
    ["extensions.json", "vscode-extensions", "/.vscode/"],
    [".geo.json", "geometry", "resource pack"],
    [".geometry.json", "geometry", "resource pack"],
    [".mci.json", "content-index"],
    [".mcr.json", "content-report"],
    [".mctp.json", "project-preferences"],
    [".texture_set.json", "texture-set", "resource pack"],
    ["_global_variables.json", "global-variables", "resource pack"],
    ["terrain_texture.json", "terrain-texture", "resource pack"],
    ["terrain_textures.json", "terrain-texture", "resource pack"],
    ["item_texture.json", "item-texture", "resource pack"],
    ["item_textures.json", "item-texture", "resource pack"],
    ["flipbook_textures.json", "flipbook-textures", "resource pack"],
    ["texture_list.json", "texture-list", "resource pack"],
    ["textures_list.json", "texture-list", "resource pack"],
    ["skins.json", "skins"],
  ];

  /** Name-derived item types that inference also gives files by where they are. */
  static readonly #locationDerivedItemTypes = new Set<ProjectItemType>([
    ProjectItemType.packIconImage,
    ProjectItemType.textureSetJson,
    ProjectItemType.modelGeometryJson,
  ]);

  /** Image extensions inference types images by. */
  static readonly #imageExtensions = ["png", "jpg", "jpeg", "gif", "psd", "hdr", "tga"];

  /** Extensions inference types alike, by kind; it types files with any other extension by that extension. */
  static readonly #extensionKinds: { [extension: string]: string } = {
    ...Object.fromEntries(Project.#imageExtensions.map((extension) => [extension, "image"])),
    ...Object.fromEntries(["ogg", "flac", "fsb", "mp3", "wav"].map((extension) => [extension, "audio"])),
  };

  private static _extensionKindOf(name: string) {
    const extension = StorageUtilities.getTypeFromName(name);

    return Project.#extensionKinds[extension] ?? extension;
  }

  /** Folders whose images inference types by folder, before it looks for a pack icon's name. */
  static readonly #imageFolderParts = ["/marketing art/", "/store art/", "/textures/", "/design_textures/"];

  /** The item types each role (see _roleOfPath) gives a file. */
  static readonly #roleItemTypes: { [role: string]: ProjectItemType[] } = {
    manifest: [
      ProjectItemType.behaviorPackManifestJson,
      ProjectItemType.resourcePackManifestJson,
      ProjectItemType.skinPackManifestJson,
      ProjectItemType.designPackManifestJson,
      ProjectItemType.personaManifestJson,
      ProjectItemType.worldTemplateManifestJson,
    ],
    package: [ProjectItemType.packageJson],
    "package-lock": [ProjectItemType.packageLockJson],
    tsconfig: [ProjectItemType.tsconfigJson],
    jsconfig: [ProjectItemType.jsconfigJson],
    docfx: [ProjectItemType.docfxJson],
    jsdoc: [ProjectItemType.jsdocJson],
    prettierrc: [ProjectItemType.prettierRcJson],
    just: [ProjectItemType.justConfigTs],
    eslint: [ProjectItemType.esLintConfigMjs],
    env: [ProjectItemType.env],
    index: [ProjectItemType.catalogIndexJs],
    level: [ProjectItemType.levelDat],
    "level-old": [ProjectItemType.levelDatOld],
    tick: [ProjectItemType.tickJson],
    "pack-icon": [ProjectItemType.packIconImage],
    "vscode-tasks": [ProjectItemType.vsCodeTasksJson],
    "vscode-launch": [ProjectItemType.vsCodeLaunchJson],
    "vscode-settings": [ProjectItemType.vsCodeSettingsJson],
    "vscode-extensions": [ProjectItemType.vsCodeExtensionsJson],
    sounds: [ProjectItemType.soundCatalog],
    "sound-definitions": [ProjectItemType.soundDefinitionCatalog],
    "music-definitions": [ProjectItemType.musicDefinitionJson],
    blocks: [ProjectItemType.blocksCatalogResourceJson],
    "biomes-client": [ProjectItemType.biomesClientCatalogResource],
    contents: [ProjectItemType.contentsJson],
    languages: [ProjectItemType.languagesCatalogJson],
    "example-files": [ProjectItemType.fileListArrayJson],
    education: [ProjectItemType.educationJson],
    "world-behavior-packs": [ProjectItemType.behaviorPackListJson],
    "world-resource-packs": [ProjectItemType.resourcePackListJson],
    "world-behavior-pack-history": [ProjectItemType.behaviorPackHistoryListJson],
    "world-resource-pack-history": [ProjectItemType.resourcePackHistoryListJson],
    geometry: [ProjectItemType.modelGeometryJson],
    "texture-set": [ProjectItemType.textureSetJson],
    "content-index": [ProjectItemType.contentIndexJson],
    "content-report": [ProjectItemType.contentReportJson],
    "project-preferences": [ProjectItemType.mcToolsProjectPreferences],
    "global-variables": [ProjectItemType.globalVariablesJson],
    "terrain-texture": [ProjectItemType.terrainTextureCatalogResourceJson],
    "item-texture": [ProjectItemType.itemTextureJson],
    "flipbook-textures": [ProjectItemType.flipbookTexturesJson],
    "texture-list": [ProjectItemType.textureListJson],
    skins: [ProjectItemType.skinCatalogJson],
    "archive-zip": [ProjectItemType.zip],
    "archive-mcworld": [ProjectItemType.MCWorld],
    "archive-mcproject": [ProjectItemType.MCProject],
    "archive-mctemplate": [ProjectItemType.MCTemplate],
    "archive-mcaddon": [ProjectItemType.MCAddon],
    "archive-mcpack": [ProjectItemType.MCPack],
  };

  /**
   * Whether `folder` is in a resource pack, as inference takes it to be: a folder above it has a
   * resource pack's name (such as `*_rp` or `resource_packs`) or its usual folders, or the project
   * found a resource pack manifest there.
   */
  private _isInResourcePack(folder: IFolder | null) {
    // Folders that have a resource pack manifest, from the project's items: a reopened project has
    // those before it has found its packs again.
    const manifestFolderPaths = new Set<string>();

    for (const item of this.#items) {
      if (item.itemType === ProjectItemType.resourcePackManifestJson && item.projectPath) {
        manifestFolderPaths.add(StorageUtilities.getFolderPath(item.projectPath).toLowerCase());
      } else if (item.itemType === ProjectItemType.resourcePackFolder && item.projectPath) {
        manifestFolderPaths.add(StorageUtilities.ensureEndsWithDelimiter(item.projectPath).toLowerCase());
      }
    }

    for (let candidate = folder; candidate; candidate = candidate.parentFolder) {
      const candidatePath = this.#projectFolder ? candidate.getFolderRelativePath(this.#projectFolder) : undefined;
      const name = candidate.name;

      if (
        name.toLowerCase() === "resource_packs" ||
        (MinecraftUtilities.pathLooksLikeResourcePackName(name) &&
          !MinecraftUtilities.pathLooksLikeBehaviorPackName(name)) ||
        Project.#resourcePackFolderNames.some((childName) => candidate.folders[childName] !== undefined) ||
        this.#packs.some((pack) => pack.folder === candidate && pack.packType === PackType.resource) ||
        (candidatePath !== undefined && manifestFolderPaths.has(candidatePath.toLowerCase()))
      ) {
        return true;
      }

      if (candidate === this.#projectFolder) {
        break;
      }
    }

    return false;
  }

  /** Folders that make inference take the folder holding them to be a resource pack. */
  static readonly #resourcePackFolderNames = [
    "models",
    "textures",
    "lighting",
    "subpacks",
    "assets",
    "sounds",
    "texture_sets",
    "ui",
  ];

  /**
   * The role inference gives a file at `projectPath` by its name, matching names as inference does:
   * it trims them, and compares JSON base names with their case but the extension without it.
   */
  private static _roleOfPath(
    projectPath: string,
    context: { isInResourcePack: boolean; isCatalogIndexTaken: boolean }
  ) {
    const name = StorageUtilities.getLeafName(projectPath).trim();
    const lowerCasePath = projectPath.toLowerCase();
    const hasPart = (part: string | undefined) =>
      part === undefined || (part === "resource pack" ? context.isInResourcePack : lowerCasePath.includes(part));
    const fileNameRole = Project.#roleFileNames[name];

    if (fileNameRole !== undefined) {
      return fileNameRole;
    }

    const baseName = StorageUtilities.getBaseFromName(name);
    const extension = StorageUtilities.getTypeFromName(name)?.toLowerCase();

    if (StorageUtilities.isContainerFile(name)) {
      return "archive-" + extension;
    }

    if (extension === "env" && baseName === "") {
      return "env";
    }

    if (
      baseName === "pack_icon" &&
      Project.#imageExtensions.includes(extension ?? "") &&
      !Project.#imageFolderParts.some((part) => lowerCasePath.includes(part))
    ) {
      return "pack-icon";
    }

    const jsonRole = extension === "json" ? Project.#roleJsonBaseNames[baseName] : undefined;

    if (jsonRole && hasPart(jsonRole[1])) {
      return jsonRole[0];
    }

    const role = Project.#rolePathEndings.find(
      ([ending, , pathPart]) => lowerCasePath.endsWith(ending) && hasPart(pathPart)
    )?.[1];

    // Inference makes only one file the catalog index.
    if (role !== undefined && !(role === "index" && context.isCatalogIndexTaken)) {
      return role;
    }

    // After the name rules, as in inference: JSON in a texture_sets folder is a texture set.
    if (extension === "json" && context.isInResourcePack && lowerCasePath.includes("/texture_sets/")) {
      return "texture-set";
    }

    return undefined;
  }

  /**
   * Whether renaming `item`'s file from `oldPath` to `newPath` changes the role inference gives it
   * by name or extension. A file whose extension changes kind gets another type. An item whose type
   * only a name gives keeps it only when the new name gives it; any other item takes the role a new
   * name brings, unless it already has that role's type. An archive's item always follows its
   * file, whatever its name: it's what saves edits made inside the archive.
   */
  _isRoleChangingRename(item: ProjectItem, oldPath: string, newPath: string, isInResourcePack: boolean) {
    const oldName = StorageUtilities.getLeafName(oldPath);

    if (oldName === StorageUtilities.getLeafName(newPath) || item.isFileContainerStorageItem) {
      return false;
    }

    // Inference types most files by their extension first (a script, an image, JSON), so a file
    // whose extension changes kind, such as main.js renamed to main.ts, gets another type.
    if (Project._extensionKindOf(oldName) !== Project._extensionKindOf(StorageUtilities.getLeafName(newPath))) {
      return true;
    }

    const indexOwner = this.getItemByTag("jsindex");
    const isCatalogIndexTaken = indexOwner !== undefined && indexOwner !== null && indexOwner !== item;
    const newRole = Project._roleOfPath(newPath, { isInResourcePack, isCatalogIndexTaken });

    // A role counts only if the item's type is the one that role gives.
    const fitsItem = (role: string | undefined) =>
      role !== undefined && Project.#roleItemTypes[role]?.includes(item.itemType) === true;

    if (Project.#nameDerivedItemTypes.has(item.itemType) && !Project.#locationDerivedItemTypes.has(item.itemType)) {
      // A type only a name gives stays only if the new name gives it, even one an editor registered
      // under a name of its own (such as sound_definitions1.json); otherwise features would keep
      // writing to the renamed file.
      return !fitsItem(newRole);
    }

    // Any other item, including one whose type a folder also gives (a model, a pack icon), keeps
    // its type unless the new name brings another role, such as an archive's, which makes saves
    // repack it. The next inference gives it that role's type.
    return newRole !== undefined && !fitsItem(newRole);
  }

  /** Item-list saves that renames and deletes started (persistItemList) and that haven't finished. */
  #itemListSavesInProgress = 0;

  /** Whether the last item-list save a rename or delete started failed, until a save of it succeeds. */
  #isItemListSaveFailed = false;

  /**
   * How many item-list saves have failed. A save that succeeds clears #isItemListSaveFailed only if
   * none failed after it started, as it may have written an item list from before that change.
   */
  #itemListSaveFailures = 0;

  /** Changes a save in progress took out of changedFilesSinceLastSaved; they count as unsaved until it finishes. */
  #changesBeingSaved = new Set<{ [storagePath: string]: IFile | undefined }>();

  #isLoaded = false;
  #isInflated = false;

  #isProjectFolderEnsured = false;
  #useProjectNameInProjectStorage = false;

  #accessoryFilePaths: string[] | undefined;
  #accessoryFoldersForFilePaths: IFolder[] | null = null;

  #accessoryFolders: IFolder[] | null = null;

  private _onPropertyChanged = new EventDispatcher<Project, string>();
  private _onLoaded = new EventDispatcher<Project, Project>();
  private _onInflated = new EventDispatcher<Project, Project>();
  private _onSaved = new EventDispatcher<Project, Project>();
  private _onNeedsSaveChanged = new EventDispatcher<Project, Project>();

  /** Work awaited at the start of every save, before any item is written; see `addSaveParticipant`. */
  #saveParticipants: ((context: IProjectSaveContext) => Promise<void> | void)[] = [];
  /** Set while the participants run, so a save a participant triggers does not run them again. */
  #isRunningSaveParticipants = false;

  private _onItemChanged = new EventDispatcher<Project, ProjectItem>();
  private _onFilesRewritten = new EventDispatcher<Project, IFile[]>();
  private _onItemContentChanged = new EventDispatcher<Project, IProjectItemContentUpdateEvent>();
  private _onItemAdded = new EventDispatcher<Project, ProjectItem>();
  private _onItemRemoved = new EventDispatcher<Project, ProjectItem>();

  #relationsBatchOperId: number = -1;
  #itemsToBeProcessed: number = 0;
  #itemsProcessed: number = 0;

  public variants: { [label: string]: ProjectVariant };

  hasInferredFiles = false;
  #readOnlySafety = false;
  #readOnlyReason: string | undefined;
  #isVanillaEditSession: boolean | undefined;

  get unknownFiles(): IFile[] {
    return [...this._unknownFiles];
  }

  private _unknownFiles = new Set<IFile>();

  addUnknownFile(file: IFile) {
    this._unknownFiles.add(file);
  }

  get hasMultiplePacksOfSameType() {
    if (this.#hasMultiplePacksOfSameType !== undefined) {
      return this.#hasMultiplePacksOfSameType;
    }

    // Determine if there are multiple packs of the same type
    const packTypes: number[] = [];
    for (const pack of this.#packs) {
      if (packTypes[pack.packType] !== undefined) {
        this.#hasMultiplePacksOfSameType = true;
        return true;
      } else {
        packTypes[pack.packType] = 1;
      }
    }

    this.#hasMultiplePacksOfSameType = false;
    return false;
  }

  public get readOnlySafety() {
    return this.#readOnlySafety;
  }

  public set readOnlySafety(newReadOnly: boolean) {
    this.#readOnlySafety = newReadOnly;

    if (this.#projectFolder) {
      this.#projectFolder.storage.readOnly = this.#readOnlySafety;
    }
  }

  /**
   * Why the project is read-only, such as a command-line dry run. When set, errors from blocked saves and
   * file writes include it, so the user learns why the write failed.
   */
  public get readOnlyReason() {
    return this.#readOnlyReason;
  }

  public set readOnlyReason(newReason: string | undefined) {
    this.#readOnlyReason = newReason;

    if (this.#projectFolder) {
      this.#projectFolder.storage.readOnlyReason = this.#readOnlyReason;
    }
  }

  public get creatorTools() {
    return this.#creatorTools;
  }

  /**
   * Get the project data for persistence.
   * This includes chat session and other project metadata.
   */
  public get projectData(): IProjectData {
    return this.#data;
  }

  public get role() {
    if (this.#data.role === undefined) {
      return ProjectRole.general;
    }

    return this.#data.role;
  }

  public set role(newRole: ProjectRole) {
    this.#data.role = newRole;
  }

  public get errorState() {
    return this.#errorState;
  }

  public get errorMessage() {
    return this.#errorMessage;
  }

  public get preferencesFile() {
    return this.#preferencesFile;
  }

  public get accessoryFolders() {
    return this.#accessoryFolders;
  }

  public set accessoryFolders(folders: IFolder[] | null) {
    this.#accessoryFolders = folders;
  }

  public get accessoryFilePaths() {
    return this.#accessoryFilePaths;
  }

  public set accessoryFilePaths(files: string[] | undefined) {
    this.#accessoryFilePaths = files;
  }

  // When true, the indevInfoSet skips the full world-data block scan (see
  // ProjectInfoSet.skipWorldDataBlockCounts). Hosts that validate in a shared
  // process, such as the VS Code extension, set this to bound time and memory.
  public skipIndevWorldDataBlockCounts = false;

  // This property is a maintained and updated "in development" info set
  // that contains errors and validation information useful while a project is
  // in develpoment. For other validator suites, instantiate a ProjectInfoSet
  // with this project in its constructor
  public get indevInfoSet() {
    if (!this.#indevInfoSet) {
      this.#indevInfoSet = new ProjectInfoSet(this, ProjectInfoSuite.defaultInDevelopment);
      this.#indevInfoSet.skipWorldDataBlockCounts = this.skipIndevWorldDataBlockCounts;
    }

    return this.#indevInfoSet;
  }

  public get collapsedStoragePaths() {
    if (!this.#data.collapsedStoragePaths) {
      this.#data.collapsedStoragePaths = [];
    }

    return this.#data.collapsedStoragePaths;
  }

  public set collapsedStoragePaths(newCollapsedPaths: string[]) {
    this.#data.collapsedStoragePaths = newCollapsedPaths;
  }

  public get packs() {
    return this.#packs;
  }

  public hasUnsavedChanges() {
    // An item list that a rename or delete is saving, or couldn't save, counts too: reopening would
    // otherwise bring back the old item.
    if (this.#itemListSavesInProgress > 0 || this.#isItemListSaveFailed) {
      return true;
    }

    return [this.changedFilesSinceLastSaved, ...this.#changesBeingSaved].some(
      (changes) => Object.keys(changes).length > 0
    );
  }

  public getBehaviorPackCount() {
    let count = 0;
    for (const projectItem of this.items) {
      if (projectItem.itemType === ProjectItemType.behaviorPackManifestJson) {
        count++;
      }
    }

    return count;
  }

  public getResourcePackCount() {
    let count = 0;

    for (const projectItem of this.items) {
      if (projectItem.itemType === ProjectItemType.resourcePackManifestJson) {
        count++;
      }
    }

    return count;
  }

  public getIsPackFolderManaged() {
    let rpCount = 0;
    let bpCount = 0;

    for (const projectItem of this.items) {
      if (projectItem.itemType === ProjectItemType.behaviorPackManifestJson) {
        bpCount++;
      } else if (projectItem.itemType === ProjectItemType.resourcePackManifestJson) {
        rpCount++;
      }
    }

    return bpCount < 2 && rpCount < 2;
  }

  public get key() {
    if (this.localFilePath) {
      return StorageUtilities.canonicalizePath(this.localFilePath);
    }

    if (this.#projectFolder) {
      if (this.#projectFolder.name && this.#projectFolder.name.length > 0) {
        return this.#projectFolder.name;
      }

      return StorageUtilities.canonicalizePath(this.#projectFolder.fullPath);
    }

    if (this.#preferencesFile) {
      return StorageUtilities.canonicalizePath(this.#preferencesFile.name);
    }

    return this.title;
  }

  public get containerName() {
    if (this.localFilePath) {
      return StorageUtilities.getLeafName(this.localFilePath);
    }

    if (this.#projectFolder) {
      if (this.#projectFolder.name && this.#projectFolder.name.length > 0) {
        return this.#projectFolder.name;
      }

      return StorageUtilities.getLeafName(this.#projectFolder.fullPath);
    }

    if (this.#preferencesFile) {
      return StorageUtilities.getBaseFromName(this.#preferencesFile.name);
    }

    return this.title;
  }

  public get defaultNamespace(): string | undefined {
    return this.#data.defaultNamespace;
  }

  public get effectiveDefaultNamespace(): string {
    if (this.#data.defaultNamespace || this.#data.defaultNamespace === "") {
      return this.#data.defaultNamespace;
    }

    return this.effectiveShortName;
  }

  public set defaultNamespace(newDefaultNamespace: string | undefined) {
    if (newDefaultNamespace !== this.#data.defaultNamespace) {
      this.#data.defaultNamespace = newDefaultNamespace;

      this._onPropertyChanged.dispatch(this, "defaultNamespace");
    }
  }

  public get scriptEntryPoint(): string {
    if (this.#data.scriptEntryPoint || this.#data.scriptEntryPoint === "") {
      return this.#data.scriptEntryPoint;
    }

    return this.scriptEntryPoint;
  }

  public set scriptEntryPoint(newScriptEntryPoint: string) {
    if (newScriptEntryPoint !== this.#data.scriptEntryPoint) {
      this.#data.scriptEntryPoint = newScriptEntryPoint;

      this._onPropertyChanged.dispatch(this, "scriptEntryPoint");
    }
  }

  public get worldSettings() {
    return this.#data.worldSettings;
  }

  public get editorWorldSettings() {
    return this.#data.editorWorldSettings;
  }

  public get isMinecraftCreator(): boolean {
    return this.#data.creator?.toLowerCase() === "minecraft";
  }

  public async getLookupChoices(lookupId: string): Promise<ISimpleReference[] | undefined> {
    return await ProjectLookupUtilities.getLookup(this, lookupId);
  }

  public ensureWorldSettings() {
    if (this.#data.worldSettings === undefined) {
      if (this.creatorTools.worldSettings) {
        this.#data.worldSettings = this.creatorTools.worldSettings;
      } else {
        this.initializeWorldSettings();

        if (this.#data.worldSettings === undefined) {
          throw new Error();
        }
      }
    }

    return this.#data.worldSettings;
  }

  public ensureEditorWorldSettings() {
    if (this.#data.editorWorldSettings === undefined) {
      if (this.creatorTools.editorWorldSettings) {
        this.#data.editorWorldSettings = this.creatorTools.editorWorldSettings;
      } else {
        this.initializeEditorWorldSettings();

        if (this.#data.editorWorldSettings === undefined) {
          throw new Error();
        }
      }
    }

    return this.#data.editorWorldSettings;
  }

  public get usesCustomWorldSettings() {
    return this.#data.usesCustomWorldSettings;
  }

  public set usesCustomWorldSettings(newValue: boolean | undefined) {
    this.#data.usesCustomWorldSettings = newValue;
  }

  public get isLoaded() {
    return this.#isLoaded;
  }

  public get isInflated() {
    return this.#isInflated;
  }

  public get isRelationsProcessed() {
    return this.#relationsProcessed;
  }

  /**
   * The last folder that inference found holding a build/, out/ or dist/ folder. DedicatedServer.deploy
   * deploys from it, so content wrapped in a project folder deploys from that folder. It isn't one of
   * the project's build folders (see BUILD FOLDERS above).
   */
  folderWithBuildOutput: IFolder | null = null;

  public get distBuildFolder() {
    return this.#distBuildFolder;
  }

  public set distBuildFolder(folder: IFolder | null) {
    this.#distBuildFolder = folder;
  }

  public get libFolder() {
    return this.#libFolder;
  }

  public set libFolder(folder: IFolder | null) {
    this.#libFolder = folder;
  }

  public get distScriptsFolder() {
    return this.#distBuildScriptsFolder;
  }

  public get libScriptsFolder() {
    return this.#libScriptsFolder;
  }

  public get useProjectNameInRootProjectStorage() {
    return this.#useProjectNameInProjectStorage;
  }

  public set useProjectNameInRootProjectStorage(newVal: boolean) {
    this.#useProjectNameInProjectStorage = newVal;
  }

  public get onPropertyChanged() {
    return this._onPropertyChanged.asEvent();
  }

  public get onLoaded() {
    return this._onLoaded.asEvent();
  }

  public get onInflated() {
    return this._onInflated.asEvent();
  }

  public get onSaved() {
    return this._onSaved.asEvent();
  }

  /**
   * Registers work to run first on every save of this project, whichever
   * path asks for the save: the Save button, creating a variant, a settings
   * change, an import. The project editor registers its active editor's
   * persist here, so a definition edited in memory reaches its file before
   * the items are written instead of only on the paths that remember to
   * persist it first. Registering the same participant twice is a no-op.
   *
   * The contract for a participant: it runs inside the save, so it must not
   * save the project (a nested save skips the participants) or reload the
   * package; it must be idempotent, since most call sites still persist the
   * active editor themselves before saving; and one that throws is logged
   * and skipped rather than stopping the save, so a broken editor cannot
   * make the whole project unsaveable. Each participant gets the context the save's caller passed (empty when it
   * passed none).
   */
  addSaveParticipant(participant: (context: IProjectSaveContext) => Promise<void> | void) {
    if (!this.#saveParticipants.includes(participant)) {
      this.#saveParticipants.push(participant);
    }
  }

  removeSaveParticipant(participant: (context: IProjectSaveContext) => Promise<void> | void) {
    const index = this.#saveParticipants.indexOf(participant);

    if (index >= 0) {
      this.#saveParticipants.splice(index, 1);
    }
  }

  public get onNeedsSaveChanged() {
    return this._onNeedsSaveChanged.asEvent();
  }

  public get onItemChanged() {
    return this._onItemChanged.asEvent();
  }

  /**
   * Fires when an operation such as renaming a block rewrites files outside any editor. An editor showing one of
   * them holds the previous text, so it should stop writing it back.
   */
  public get onFilesRewritten() {
    return this._onFilesRewritten.asEvent();
  }

  public get onItemContentChanged() {
    return this._onItemContentChanged.asEvent();
  }

  public get onItemAdded() {
    return this._onItemAdded.asEvent();
  }

  public get onItemRemoved() {
    return this._onItemRemoved.asEvent();
  }

  get projectFolderTitle(): string | undefined {
    return this.#data.projectFolderTitle;
  }

  set projectFolderTitle(newTitle: string | undefined) {
    this.#data.projectFolderTitle = newTitle;
  }

  get projectFolder(): IFolder | null {
    return this.#projectFolder;
  }

  get accessoryFoldersForFilePaths(): IFolder[] | null {
    return this.#accessoryFoldersForFilePaths;
  }

  get localFolderPath(): string | undefined {
    return this.#data.localFolderPath;
  }

  set localFolderPath(newPath: string | undefined) {
    this.#data.localFolderPath = newPath;
  }

  get mainDeployFolderPath(): string | undefined {
    return this.#data.mainDeployFolderPath;
  }

  set mainDeployFolderPath(newPath: string | undefined) {
    this.#data.mainDeployFolderPath = newPath;
  }

  get localFilePath(): string | undefined {
    return this.#data.localFilePath;
  }

  set localFilePath(newPath: string | undefined) {
    this.#data.localFilePath = newPath;
  }

  get items(): ProjectItem[] {
    return this.#items;
  }

  get gitHubReferences() {
    if (this.#data.gitHubReferences === undefined) {
      this.#data.gitHubReferences = [];
    }

    return this.#data.gitHubReferences;
  }

  async getBehaviorPackScriptsFolder() {
    const bpFolder = await this.ensureDefaultBehaviorPackFolder();

    return bpFolder.folders["scripts"];
  }

  async ensureBehaviorPackScriptsFolder() {
    const bpFolder = await this.ensureDefaultBehaviorPackFolder();

    return bpFolder.ensureFolder("scripts");
  }

  async getMainScriptsFolder() {
    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      return undefined;
    }

    return this.#projectFolder.folders["scripts"];
  }

  async ensureProjectItemAccessoryFolder() {
    if (this.projectItemAccessoryFolder) {
      // Inference sets this to a project_item_data folder it finds by name, so it's checked like any other.
      if (await this.isUsableDesignPackFolder(this.projectItemAccessoryFolder)) {
        return this.projectItemAccessoryFolder;
      }

      this.projectItemAccessoryFolder = null;
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      throw new Error("Unexpectedly could not create project folder");
    }

    let accessoryFolder = (await this.ensureDefaultDesignPackFolder()).ensureFolder("project_item_data");

    // Inference picks design packs by folder names, so a pack the game loads (one under design-assets/, say)
    // can be taken for one, and so can a folder in an archive saved in the project, where saves only change
    // the archive in memory. Design files must never go into a pack that ships, so use design_packs/ instead.
    // The check covers project_item_data itself and every folder above it in the project.
    if (!(await this.isUsableDesignPackFolder(accessoryFolder))) {
      this.defaultDesignPackFolder = null;
      this.designPacksContainer = null;
      accessoryFolder = (await this.ensureDefaultDesignPackFolder()).ensureFolder("project_item_data");

      // design_packs/<name>_dp/ (or its project_item_data/) can itself be a pack the game loads.
      if (!(await this.isUsableDesignPackFolder(accessoryFolder))) {
        throw new Error(
          `Design files weren't saved: ${accessoryFolder.storageRelativePath} is a pack the game loads, or ` +
            "inside one, so they would ship with it. (A manifest.json that's a link or can't be read counts " +
            "as one, because Creator Tools doesn't follow it.)"
        );
      }
    }

    this.projectItemAccessoryFolder = accessoryFolder;

    return this.projectItemAccessoryFolder;
  }

  /**
   * Whether design files can go in a folder: it's in the project's own storage (not an archive saved in the
   * project), and neither it nor a folder above it in the project is a pack the game loads (by its manifest's
   * module types), or has a manifest that's a link or can't be read, which might be one. The project folder itself isn't checked: when the project is a pack, its design_packs/
   * has always been inside it (MCP tools that write into a project check for that themselves).
   */
  async isUsableDesignPackFolder(folder: IFolder): Promise<boolean> {
    if (folder.storage !== this.#projectFolder?.storage) {
      return false;
    }

    for (
      let current: IFolder | null = folder;
      current && current !== this.#projectFolder;
      current = current.parentFolder
    ) {
      await current.load();

      // A manifest that's a link, or that can't be read, might be a runtime pack's, so it isn't ruled out.
      if (current.linkedEntryNames?.some((name) => Project.isManifestFileName(name))) {
        return false;
      }

      const manifest = current.files["manifest.json"] ?? current.files["pack_manifest.json"];

      if (manifest !== undefined) {
        if (!manifest.isContentLoaded) {
          await manifest.loadContent();
        }

        // A manifest that couldn't be read or parsed doesn't count while default content filled in for it
        // (Pack.ensureManifest) is unsaved; confined storage never saves over it.
        if (
          (manifest.loadFailed && manifest.needsSave) ||
          manifest.content === null ||
          manifest.content === undefined ||
          StorageUtilities.getJsonObject(manifest) === undefined ||
          (await Project.getManifestPackContext(manifest)) !== undefined
        ) {
          return false;
        }
      }
    }

    return true;
  }

  private static isManifestFileName(name: string): boolean {
    const lower = name.toLowerCase();

    return lower === "manifest.json" || lower === "pack_manifest.json";
  }

  async ensureMainScriptsFolder() {
    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      throw new Error("Unexpectedly could not create project folder");
    }

    return this.#projectFolder.ensureFolder("scripts");
  }

  async ensureScriptGenFolder() {
    const scriptsFolder = await this.ensureMainScriptsFolder();

    if (!scriptsFolder) {
      throw new Error("Unexpectedly could not create a main scripts folder");
    }

    return scriptsFolder.ensureFolder("_gen");
  }

  get preferredScriptLanguage() {
    if (
      this.#data.preferredScriptLanguage === undefined ||
      this.#data.preferredScriptLanguage === ProjectScriptLanguage.typeScript
    ) {
      return ProjectScriptLanguage.typeScript;
    }

    return this.#data.preferredScriptLanguage;
  }

  set preferredScriptLanguage(newLanguage: ProjectScriptLanguage) {
    this.#data.preferredScriptLanguage = newLanguage;
  }

  get scriptVersion() {
    if (this.#data.scriptVersion === undefined) {
      return ProjectScriptVersion.latestStable;
    }

    return this.#data.scriptVersion;
  }

  get messages() {
    return this.#data.messages;
  }

  set scriptVersion(newVersion: ProjectScriptVersion) {
    this.#data.scriptVersion = newVersion;
  }

  get effectiveEditPreference() {
    if (this.editPreference === ProjectEditPreference.default || !this.editPreference) {
      if (this.creatorTools.editPreference === CreatorToolsEditPreference.raw) {
        return ProjectEditPreference.raw;
      } else if (this.creatorTools.editPreference === CreatorToolsEditPreference.editors) {
        return ProjectEditPreference.editors;
      } else if (this.creatorTools.editPreference === CreatorToolsEditPreference.summarized) {
        if (this.isVanillaEditSession) {
          return ProjectEditPreference.editors;
        }
        return ProjectEditPreference.summarized;
      }

      return ProjectEditPreference.editors;
    }

    return this.editPreference;
  }

  get editPreference() {
    if (this.#data.editPreference === undefined) {
      return ProjectEditPreference.default;
    }

    return this.#data.editPreference;
  }

  set editPreference(newEditPreference: ProjectEditPreference) {
    this.#data.editPreference = newEditPreference;
  }

  get contentsModified() {
    let val = this.#data.contentsModified;

    if (val === null) {
      return null;
    }

    if (!(val instanceof Date)) {
      val = new Date(val);
    }

    return val;
  }

  get created() {
    let val = this.#data.created;

    if (!val) {
      return null;
    }

    if (!(val instanceof Date)) {
      val = new Date(val);
    }

    return val;
  }

  set created(value: Date | null) {
    this.#data.created = value;
  }

  get lastOpened() {
    let val = this.#data.lastOpened;

    if (!val) {
      return null;
    }

    if (!(val instanceof Date)) {
      val = new Date(val);
    }

    return val;
  }

  set lastOpened(value: Date | null) {
    this.#data.lastOpened = value;
  }

  getItemsCopy(): ProjectItem[] {
    return this.#items.slice();
  }

  getItemsByType(itemType: ProjectItemType): ProjectItem[] {
    let itemsByTypeArr: ProjectItem[] | undefined = this.#itemsByType.get(itemType);

    if (itemsByTypeArr) {
      return itemsByTypeArr;
    }

    itemsByTypeArr = [];

    for (const item of this.#items) {
      if (item.itemType === itemType) {
        itemsByTypeArr.push(item);
      }
    }

    this.#itemsByType.set(itemType, itemsByTypeArr);

    return itemsByTypeArr;
  }

  public initializeWorldSettings() {
    if (this.#data.worldSettings === undefined) {
      this.#data.worldSettings = {
        gameType: GameType.creative,
        generator: Generator.infinite,
        randomSeed: "2000",
        isEditor: false,
        backupType: BackupType.every5Minutes,
        useCustomSettings: false,
      };

      this.ensureDefaultWorldName();
    }
  }

  private ensureDefaultWorldName() {
    if (this.worldSettings && this.worldSettings.name === undefined) {
      this.worldSettings.name = this.name + " " + Utilities.getDateStr(new Date());
    }
  }

  public initializeEditorWorldSettings() {
    if (this.#data.editorWorldSettings === undefined) {
      this.#data.editorWorldSettings = {
        gameType: GameType.creative,
        generator: Generator.infinite,
        randomSeed: "2000",
        isEditor: true,
        backupType: BackupType.every5Minutes,
        useCustomSettings: false,
      };

      this.ensureDefaultEditorWorldName();
    }
  }

  private ensureDefaultEditorWorldName() {
    if (this.editorWorldSettings && this.editorWorldSettings.name === undefined) {
      this.editorWorldSettings.name = this.name + " " + Utilities.getDateStr(new Date());

      this.save();
    }
  }

  public addMessage(message: string, context?: string, operation?: string, type?: StatusType, topic?: StatusTopic) {
    if (this.#data.messages === undefined) {
      this.#data.messages = [];
    }

    if (type === undefined) {
      type = StatusType.message;
    }

    const messageCanon = message.trim().toLowerCase();

    if (messageCanon.length > 1) {
      const status = {
        time: new Date(),
        message: message,
        context: context,
        operation: operation,
        topic: topic,
        type: type,
      };

      this.#data.messages.push(status);
    }
  }

  public appendErrors(errorable: IErrorable, operation?: string) {
    if (!errorable.errorMessages) {
      return;
    }

    for (const err of errorable.errorMessages) {
      this.creatorTools.notifyStatusUpdate(err.message, StatusTopic.general);

      this.addMessage(err.message, err.context, operation, StatusType.message);
    }
  }

  removeItem(item: ProjectItem) {
    const newArr: ProjectItem[] = [];

    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i] !== item) {
        newArr.push(this.items[i]);
      }
    }
    const path = ProjectUtilities.canonicalizeStoragePath(item.projectPath);

    if (!Utilities.isUsableAsObjectKey(path)) {
      return;
    }

    // An out-of-date item can share its path with a newer one; leave the newer one's entries.
    const indexedItem = this.#itemsByProjectPath.get(path);
    const isPathAnotherItems = indexedItem !== undefined && indexedItem !== item;

    if (indexedItem === item) {
      this.#itemsByProjectPath.delete(path);
    }

    this.#itemsByType.delete(item.itemType);

    this.#items = newArr;

    if (indexedItem === item) {
      this._indexCaseVariantAt(path, item);
    }

    const newDataArr: IProjectItemData[] = [];

    for (let i = 0; i < this.#data.items.length; i++) {
      const itemData = this.#data.items[i];

      if (itemData !== item.itemData && (isPathAnotherItems || itemData.projectPath !== item.projectPath)) {
        newDataArr.push(itemData);
      }
    }

    this.#data.items = newDataArr;
    this.#indevInfoSetNeedsUpdating = true;

    this._onItemRemoved.dispatch(this, item);
  }

  updateContentsModified() {
    this.#data.contentsModified = new Date();
  }

  get modified(): Date | null {
    if (this.#preferencesFile != null && this.#preferencesFile.latestModified != null) {
      if (this.contentsModified != null && this.contentsModified > this.#preferencesFile.latestModified) {
        return this.contentsModified;
      }

      return this.#preferencesFile.latestModified;
    } else {
      return this.contentsModified;
    }
  }

  get effectiveShowHiddenItems() {
    if (
      this.#data.showHiddenItems === true ||
      this.effectiveEditPreference === ProjectEditPreference.raw ||
      this.effectiveEditPreference === ProjectEditPreference.editors
    ) {
      return true;
    }

    return false;
  }

  get showDevFiles() {
    return this.#data.showDevFiles === true;
  }

  set showDevFiles(show: boolean) {
    if (show !== this.showDevFiles) {
      this.#data.showDevFiles = show;
      this._onPropertyChanged.dispatch(this, "showDevFiles");
    }
  }

  get showHiddenItems() {
    if (this.#data.showHiddenItems === true) {
      return true;
    }

    return false;
  }

  set showHiddenItems(showItems: boolean) {
    if (showItems !== this.showHiddenItems) {
      this.#data.showHiddenItems = showItems;

      this._onPropertyChanged.dispatch(this, "showHiddenItems");
    }
  }

  get showFunctions() {
    if (this.#data.showFunctions === undefined) {
      return true;
    }

    return this.#data.showFunctions;
  }

  set showFunctions(showFunctions: boolean) {
    if (showFunctions !== this.showFunctions) {
      this.#data.showFunctions = showFunctions;

      this._onPropertyChanged.dispatch(this, "showFunctions");
    }
  }

  get showAssets() {
    if (this.#data.showAssets === undefined) {
      return true;
    }

    return this.#data.showAssets;
  }

  set showAssets(showAssets: boolean) {
    if (showAssets !== this.showAssets) {
      this.#data.showAssets = showAssets;

      this._onPropertyChanged.dispatch(this, "showAssets");
    }
  }

  get showTypes() {
    if (this.#data.showTypes === undefined) {
      return true;
    }

    return this.#data.showTypes;
  }

  set showTypes(showTypes: boolean) {
    if (showTypes !== this.showTypes) {
      this.#data.showTypes = showTypes;

      this._onPropertyChanged.dispatch(this, "showTypes");
    }
  }

  get name(): string {
    return this.#data.name;
  }

  /**
   * The name the project's saved settings and storage folder were created under. Unlike `name`, it doesn't change
   * when the project is renamed, so use it to find the project or its files.
   */
  get storageName(): string {
    return this.#data.storageName ?? this.#data.name;
  }

  get simplifiedName() {
    // a name the creator typed is shown as is; only names that came from storage carry Electron's suffix
    if (this.#data.storageName !== undefined) {
      return this.#data.name;
    }

    return ProjectUtilities.getSimplifiedProjectName(this.#data.name);
  }

  set name(newName: string) {
    if (this.#data.name !== newName) {
      // remember where the project's files are before the name moves away from them
      if (this.#data.storageName === undefined) {
        this.#data.storageName = this.#data.name;
      }

      this.#data.name = newName;

      this._onPropertyChanged.dispatch(this, "name");
    }
  }

  get lastMapDeployedHash(): string | undefined {
    return this.#data.lastMapDeployedHash;
  }

  get lastMapDeployedDate(): Date | undefined {
    return this.#data.lastMapDeployedDate;
  }

  set lastMapDeployedHash(newValue: string | undefined) {
    this.#data.lastMapDeployedHash = newValue;
  }

  set lastMapDeployedDate(newValue: Date | undefined) {
    this.#data.lastMapDeployedDate = newValue;
  }

  get deployWorldId(): string {
    // The ID names the world's folder when the project deploys, and it's saved with the project's data, so an ID
    // that can't be a folder name (one from an imported project, say) is replaced.
    if (!this.#data.deployWorldId || !SecurityUtilities.isSafePathSegment(this.#data.deployWorldId)) {
      this.#data.deployWorldId = Utilities.createUuid();
    }

    return this.#data.deployWorldId;
  }

  set deployWorldId(newValue: string) {
    this.#data.deployWorldId = newValue;
  }

  get previewImageBase64(): string | undefined {
    return this.#data.previewImageBase64;
  }

  set previewImageBase64(newValue: string | undefined) {
    this.#data.previewImageBase64 = newValue;
  }

  get effectiveCreator(): string {
    if (this.#data.creator && this.#data.creator.length > 0) {
      return this.#data.creator;
    }

    if (this.creatorTools.creator && this.creatorTools.creator.length > 0) {
      return this.creatorTools.creator;
    }

    return "contoso";
  }

  get effectiveShortName(): string {
    if (this.#data.shortName && this.#data.shortName.length > 0) {
      return this.#data.shortName;
    }
    // from the storage name, so renaming the project doesn't change the namespace of content added later
    if (this.effectiveCreator.length > 0 && this.storageName && this.storageName.length > 0) {
      return ProjectUtilities.getSuggestedProjectShortName(this.effectiveCreator, this.storageName);
    }

    return "cont_game";
  }

  get shortName(): string | undefined {
    return this.#data.shortName;
  }

  set shortName(newShortName: string | undefined) {
    if (this.#data.shortName !== newShortName) {
      this.#data.shortName = newShortName;

      this._onPropertyChanged.dispatch(this, "shortName");
    }
  }

  get creator(): string | undefined {
    return this.#data.creator;
  }

  set creator(newCreator: string | undefined) {
    if (this.#data.creator !== newCreator) {
      this.#data.creator = newCreator;

      this._onPropertyChanged.dispatch(this, "creator");
    }
  }

  get title(): string {
    if (this.#data.title) {
      return this.#data.title;
    }

    return this.name;
  }

  set title(newTitle: string) {
    if (this.#data.title !== newTitle) {
      this.#data.title = newTitle;

      this._onPropertyChanged.dispatch(this, "title");
    }
  }

  get track(): MinecraftTrack | undefined {
    return this.#data.track;
  }

  set track(newTrack: MinecraftTrack | undefined) {
    if (newTrack !== this.#data.track) {
      this.#data.track = newTrack;
      this._onPropertyChanged.dispatch(this, "track");
    }
  }

  get effectiveTrack(): MinecraftTrack {
    if (this.#data.track !== undefined) {
      return this.#data.track;
    }

    return this.#creatorTools.effectiveTrack;
  }

  set originalFullPath(newOriginalPath: string | undefined) {
    if (this.#data.originalFullPath !== newOriginalPath) {
      this.#data.originalFullPath = newOriginalPath;

      this._onPropertyChanged.dispatch(this, "originalFullPath");
    }
  }

  get originalFullPath(): string | undefined {
    return this.#data.originalFullPath;
  }

  set originalFileList(newFileList: string[] | undefined) {
    if (this.#data.originalFileList !== newFileList) {
      this.#data.originalFileList = newFileList;

      this._onPropertyChanged.dispatch(this, "originalFileList");
    }
  }

  get originalFileList(): string[] | undefined {
    return this.#data.originalFileList;
  }

  set originalGitHubOwner(newGitHubOwner: string | undefined) {
    if (this.#data.originalGitHubOwner !== newGitHubOwner) {
      this.#data.originalGitHubOwner = newGitHubOwner;

      this._onPropertyChanged.dispatch(this, "originalGitHubOwner");
    }
  }

  set originalGalleryId(newGalleryId: string | undefined) {
    if (this.#data.originalGalleryId !== newGalleryId) {
      this.#data.originalGalleryId = newGalleryId;

      this._onPropertyChanged.dispatch(this, "originalGalleryId");
    }
  }

  get originalGalleryId(): string | undefined {
    return this.#data.originalGalleryId;
  }

  set originalSampleId(newSampleId: string | undefined) {
    if (this.#data.originalSampleId !== newSampleId) {
      this.#data.originalSampleId = newSampleId;

      this._onPropertyChanged.dispatch(this, "originalSampleId");
    }
  }

  get originalSampleId(): string | undefined {
    return this.#data.originalSampleId;
  }

  get originalGitHubOwner(): string | undefined {
    return this.#data.originalGitHubOwner;
  }

  set originalGitHubFolder(newGitHubFolder: string | undefined) {
    if (this.#data.originalGitHubFolder !== newGitHubFolder) {
      this.#data.originalGitHubFolder = newGitHubFolder;

      this._onPropertyChanged.dispatch(this, "originalGitHubFolder");
    }
  }

  get originalGitHubFolder(): string | undefined {
    return this.#data.originalGitHubFolder;
  }

  set originalGitHubRepoName(newGitHubRepoName: string | undefined) {
    if (this.#data.originalGitHubRepoName !== newGitHubRepoName) {
      this.#data.originalGitHubRepoName = newGitHubRepoName;

      this._onPropertyChanged.dispatch(this, "originalGitHubRepoName");
    }
  }

  get originalGitHubRepoName(): string | undefined {
    return this.#data.originalGitHubRepoName;
  }

  set originalGitHubBranch(newGitHubBranch: string | undefined) {
    if (this.#data.originalGitHubBranch !== newGitHubBranch) {
      this.#data.originalGitHubBranch = newGitHubBranch;

      this._onPropertyChanged.dispatch(this, "originalGitHubBranch");
    }
  }

  get originalGitHubBranch(): string | undefined {
    return this.#data.originalGitHubBranch;
  }

  set gitHubOwner(newGitHubOwner: string | undefined) {
    if (this.#data.gitHubOwner !== newGitHubOwner) {
      this.#data.gitHubOwner = newGitHubOwner;

      this._onPropertyChanged.dispatch(this, "gitHubOwner");
    }
  }

  get gitHubOwner(): string | undefined {
    return this.#data.gitHubOwner;
  }

  set gitHubFolder(newGitHubFolder: string | undefined) {
    if (this.#data.gitHubFolder !== newGitHubFolder) {
      this.#data.gitHubFolder = newGitHubFolder;

      this._onPropertyChanged.dispatch(this, "gitHubFolder");
    }
  }

  get gitHubFolder(): string | undefined {
    return this.#data.gitHubFolder;
  }

  set gitHubRepoName(newGitHubRepoName: string | undefined) {
    if (this.#data.gitHubRepoName !== newGitHubRepoName) {
      this.#data.gitHubRepoName = newGitHubRepoName;

      this._onPropertyChanged.dispatch(this, "gitHubRepoName");
    }
  }

  get gitHubRepoName(): string | undefined {
    return this.#data.gitHubRepoName;
  }

  set gitHubBranch(newGitHubBranch: string | undefined) {
    if (this.#data.gitHubBranch !== newGitHubBranch) {
      this.#data.gitHubBranch = newGitHubBranch;

      this._onPropertyChanged.dispatch(this, "gitHubBranch");
    }
  }

  get gitHubBranch(): string | undefined {
    return this.#data.gitHubBranch;
  }

  get description(): string {
    return this.#data.description;
  }

  set description(newDescription: string) {
    if (this.#data.description !== newDescription) {
      this.#data.description = newDescription;

      this._onPropertyChanged.dispatch(this, "description");
    }
  }

  get autoDeploymentMode(): ProjectAutoDeploymentMode {
    if (this.#data.autoDeploymentMode === undefined) {
      return 0;
    }

    return this.#data.autoDeploymentMode as ProjectAutoDeploymentMode;
  }

  set autoDeploymentMode(newMode: ProjectAutoDeploymentMode) {
    if (this.#data.autoDeploymentMode !== newMode) {
      this.#data.autoDeploymentMode = newMode;

      this._onPropertyChanged.dispatch(this, "autoDeploymentMode");
    }
  }

  get versionAsArray(): number[] {
    let vmj = this.#data.versionMajor;
    if (vmj === undefined) {
      vmj = 0;
    }

    let vmi = this.#data.versionMinor;
    if (vmi === undefined) {
      vmi = 0;
    }

    let vmp = this.#data.versionPatch;
    if (vmp === undefined) {
      vmp = 0;
    }

    return [vmj, vmi, vmp];
  }

  get versionAsString(): string {
    let vmj = this.#data.versionMajor;
    if (vmj === undefined) {
      vmj = 0;
    }

    let vmi = this.#data.versionMinor;
    if (vmi === undefined) {
      vmi = 0;
    }

    let vmp = this.#data.versionPatch;
    if (vmp === undefined) {
      vmp = 0;
    }

    return vmj + "." + vmi + "." + vmp;
  }

  get versionMajor(): number | undefined {
    return this.#data.versionMajor;
  }

  set versionMajor(newVersion: number | undefined) {
    if (this.#data.versionMajor !== newVersion) {
      this.#data.versionMajor = newVersion;

      this._onPropertyChanged.dispatch(this, "versionMajor");
    }
  }

  get versionMinor(): number | undefined {
    return this.#data.versionMinor;
  }

  set versionMinor(newVersion: number | undefined) {
    if (this.#data.versionMinor !== newVersion) {
      this.#data.versionMinor = newVersion;

      this._onPropertyChanged.dispatch(this, "versionMinor");
    }
  }

  get versionPatch(): number | undefined {
    return this.#data.versionPatch;
  }

  set versionPatch(newVersion: number | undefined) {
    if (this.#data.versionPatch !== newVersion) {
      this.#data.versionPatch = newVersion;

      this._onPropertyChanged.dispatch(this, "versionPatch");
    }
  }

  get defaultResourcePackUniqueId(): string {
    return this.#data.defaultResourcePackUniqueId;
  }

  set defaultResourcePackUniqueId(newId: string) {
    if (this.#data.defaultResourcePackUniqueId !== newId) {
      this.#data.defaultResourcePackUniqueId = newId;

      this._onPropertyChanged.dispatch(this, "defaultResourcePackUniqueId");
    }
  }

  async setDefaultResourcePackUniqueIdAndUpdateDependencies(newId: string) {
    if (this.#data.defaultResourcePackUniqueId !== newId) {
      const oldId = this.#data.defaultResourcePackUniqueId;

      this.#data.defaultResourcePackUniqueId = newId;

      if (oldId && oldId.length > 4) {
        await ResourceManifestDefinition.setNewResourcePackId(this, newId, oldId);
      }

      this._onPropertyChanged.dispatch(this, "defaultResourcePackUniqueId");
    }
  }

  get defaultResourcePackVersion(): number[] {
    if (this.#data.defaultResourcePackVersion === undefined) {
      const vMajor = this.versionMajor ? this.versionMajor : 0;
      const vMinor = this.versionMinor ? this.versionMinor : 0;
      const vPatch = this.versionPatch ? this.versionPatch : 1;

      return [vMajor, vMinor, vPatch];
    }

    return this.#data.defaultResourcePackVersion;
  }

  set defaultResourcePackVersion(newVersion: number[]) {
    if (this.#data.defaultResourcePackVersion !== newVersion) {
      this.#data.defaultResourcePackVersion = newVersion;

      this._onPropertyChanged.dispatch(this, "defaultResourcePackVersion");
    }
  }

  get defaultBehaviorPackUniqueId(): string {
    return this.#data.defaultBehaviorPackUniqueId;
  }

  set defaultBehaviorPackUniqueId(newId: string) {
    if (this.#data.defaultBehaviorPackUniqueId !== newId) {
      this.#data.defaultBehaviorPackUniqueId = newId;

      this._onPropertyChanged.dispatch(this, "defaultBehaviorPackUniqueId");
    }
  }

  async setDefaultBehaviorPackUniqueIdAndUpdateDependencies(newId: string) {
    if (this.#data.defaultBehaviorPackUniqueId !== newId) {
      const oldId = this.#data.defaultBehaviorPackUniqueId;
      this.#data.defaultBehaviorPackUniqueId = newId;

      if (oldId && oldId.length > 4) {
        await BehaviorManifestDefinition.setNewBehaviorPackId(this, newId, oldId);
      }

      this._onPropertyChanged.dispatch(this, "defaultBehaviorPackUniqueId");
    }
  }

  get defaultBehaviorPackVersion(): number[] {
    if (this.#data.defaultBehaviorPackVersion === undefined) {
      const vMajor = this.versionMajor ? this.versionMajor : 0;
      const vMinor = this.versionMinor ? this.versionMinor : 0;
      const vPatch = this.versionPatch ? this.versionPatch : 1;

      return [vMajor, vMinor, vPatch];
    }

    return this.#data.defaultBehaviorPackVersion;
  }

  set defaultBehaviorPackVersion(newVersion: number[]) {
    if (this.#data.defaultBehaviorPackVersion !== newVersion) {
      this.#data.defaultBehaviorPackVersion = newVersion;

      this._onPropertyChanged.dispatch(this, "defaultBehaviorPackVersion");
    }
  }

  get defaultDataUniqueId(): string {
    return this.#data.defaultDataUniqueId;
  }

  set defaultDataUniqueId(newId: string) {
    if (this.#data.defaultDataUniqueId !== newId) {
      this.#data.defaultDataUniqueId = newId;

      this._onPropertyChanged.dispatch(this, "defaultDataUniqueId");
    }
  }

  /**
   * Returns true if an info set generation is currently in progress.
   * Can be used by UI to show waiting state.
   */
  public get isInfoSetGenerationInProgress(): boolean {
    return this.#infoSetGenerationPromise !== null;
  }

  public async ensureIndevInfoSetGenerated() {
    this.assertPackageReadable();
    const infoSet = this.indevInfoSet;

    // If a generation is already in progress, wait for it instead of starting a new one
    // This allows the Inspector view to wait for an existing worker operation
    if (this.#infoSetGenerationPromise) {
      Log.verbose("Info set generation already in progress, waiting for existing operation...");
      return this.#infoSetGenerationPromise;
    }

    if (infoSet.completedGeneration) {
      return infoSet;
    }

    // Create a promise that will be resolved when generation completes
    // This allows other callers to wait for the same operation
    const generation = this.#packageGeneration;
    const promise = this._performInfoSetGeneration(infoSet, generation).then((result) => {
      // Completion notifications can initiate reload. Every coalesced caller must validate after cleanup.
      this.assertPackageGeneration(generation);
      return result;
    });
    this.#infoSetGenerationPromise = promise;

    try {
      return await promise;
    } finally {
      if (this.#infoSetGenerationPromise === promise) {
        this.#infoSetGenerationPromise = null;
      }
    }
  }

  /**
   * Internal method that performs the actual info set generation.
   * Separated from ensureInfoSetGenerated to allow tracking via promise.
   */
  private async _performInfoSetGeneration(infoSet: ProjectInfoSet, generation: number): Promise<ProjectInfoSet> {
    // Track the worker-tracked operation across the entire try/catch so we can
    // guarantee it is ended in the finally block. Without this, edge cases where
    // the worker resolves but doesn't fire both streaming callbacks (or where any
    // statement between notifyOperationStarted and the success branch throws) would
    // leak the operation, leaving the status-bar pickaxe progress indicator stuck
    // visible "forever" with a stale tooltip from whatever last status got pushed
    // (often "Done loading project files for '<title>'").
    let workerOperationId: number | undefined;
    const isCurrent = () => this.isPackageGenerationCurrent(generation);

    // Try to use combined worker operation in browser environments
    // @ts-ignore
    if (typeof window !== "undefined" && !this.#relationsProcessed) {
      try {
        const workerManager = getProjectWorkerManager();
        if (workerManager && workerManager.isSupported) {
          // Start an operation on the main thread to track progress
          workerOperationId = await this.#creatorTools.notifyOperationStarted(
            `Validating '${this.simplifiedName}' (0%)`,
            StatusTopic.validation
          );
          const operationId = workerOperationId;
          this.assertPackageGeneration(generation);

          // Create progress callback that forwards to CreatorTools status updates
          const onProgress = (message: string, percent?: number) => {
            if (!isCurrent()) return;
            // Floor the percent to ensure integer values for status bar regex matching
            const statusMessage = percent !== undefined ? `${message} (${Math.floor(percent)}%)` : message;
            this.#creatorTools.notifyOperationUpdate(operationId, statusMessage, StatusTopic.validation);
          };

          // Track if we received streamed results
          let relationsComplete = false;
          let validationComplete = false;

          // Streaming callbacks for receiving results as they complete
          const streamingCallbacks = {
            isCurrent,
            onRelationsComplete: () => {
              if (!isCurrent()) return;
              // Relations are applied automatically by the worker manager
              this.#relationsProcessed = true;
              relationsComplete = true;
              Log.verbose("[Project] Relations streamed from worker");
              // Notify UI so data-relations-complete attribute updates immediately
              this._onPropertyChanged.dispatch(this, "relationsProcessed");
            },
            onValidationComplete: async (
              serializedInfoItems: import("../workers/IProjectWorkerMessage").ISerializableInfoItem[]
            ) => {
              if (!isCurrent()) return;
              // Preload topic forms in main thread so aggregateFeatures can look up proper titles
              const allGeneratorIds = [
                ...GeneratorRegistrations.projectGenerators.map((g) => g.id),
                ...GeneratorRegistrations.itemGenerators.map((g) => g.id),
                ...GeneratorRegistrations.fileGenerators.map((g) => g.id),
              ];
              await InfoGeneratorTopicUtilities.preloadAllForms(allGeneratorIds);
              if (!isCurrent()) return;

              await this.withPackageRead(async () => {
                this.assertPackageGeneration(generation);
                const items = this.getItemsCopy();
                const itemsByPath = new Map<string, ProjectItem>();
                for (const item of items) {
                  if (item.projectPath) {
                    itemsByPath.set(item.projectPath, item);
                  }
                }

                infoSet.items = serializedInfoItems.map((s) => ProjectInfoItem.fromSerializable(s, itemsByPath));

                // Annotation generators read live files after their awaits, so generation checks alone are insufficient.
                await infoSet.markGenerationCompleteAsync();
                this.assertPackageGeneration(generation);
                validationComplete = true;
                Log.verbose(`[Project] Validation streamed from worker: ${infoSet.items.length} items`);
              });
            },
            onThumbnailBatch: (
              thumbnails: { [projectPath: string]: string },
              thumbnailLinks?: { [projectPath: string]: string }
            ) => {
              if (!isCurrent()) return;
              // Thumbnails are applied automatically by the worker manager.
              // Notify the UI to re-render so thumbnails appear in the sidebar.
              const thumbnailCount = Object.keys(thumbnails).length;
              const linkCount = thumbnailLinks ? Object.keys(thumbnailLinks).length : 0;
              Log.debug(`[Project] Thumbnail batch received: ${thumbnailCount} thumbnails, ${linkCount} links`);
              if (thumbnailCount > 0 || linkCount > 0) {
                // Fire a property change to trigger sidebar re-render
                this._onPropertyChanged.dispatch(this, "thumbnails");
              }
            },
            onThumbnailsFinished: (cancelled: boolean, totalGenerated: number) => {
              if (!isCurrent()) return;
              Log.debug(`[Project] Thumbnails finished: ${totalGenerated} generated, cancelled=${cancelled}`);
            },
          };

          try {
            const result = await workerManager.processRelationsAndGenerateInfoSetInWorker(
              this,
              infoSet.suite,
              streamingCallbacks,
              onProgress
            );
            this.assertPackageGeneration(generation);
            if (result && relationsComplete && validationComplete) {
              // Worker successfully processed relations and validation via streaming
              this.#indevInfoSetNeedsUpdating = false;

              // End the operation - progress bar disappears immediately
              await this.#creatorTools.notifyOperationEnded(operationId, "", StatusTopic.validation);
              workerOperationId = undefined;

              return infoSet;
            } else if (!result) {
              // Worker didn't support the operation - fall through to main thread
              await this.#creatorTools.notifyOperationEnded(operationId, "", StatusTopic.validation);
              workerOperationId = undefined;
            } else {
              // Edge case: worker resolved but at least one streaming callback
              // (relationsComplete / validationComplete) didn't fire as expected.
              // Treat as a partial failure and fall back to main-thread processing.
              // The finally block below will end the operation so the status-bar
              // progress indicator clears.
              Log.verbose(
                `[Project] Worker streaming incomplete (relations=${relationsComplete}, validation=${validationComplete}); falling back to main thread`
              );
            }
          } catch (e) {
            if (!isCurrent() || e instanceof ProjectOperationCancelledError) {
              throw e;
            }
            // End the operation with error
            await this.#creatorTools.notifyOperationEnded(
              operationId,
              `Validation failed: ${e}`,
              StatusTopic.validation,
              true
            );
            workerOperationId = undefined;
            throw e;
          }
        }
      } catch (e) {
        // Fall back to main thread processing if worker fails
        Log.verbose("Combined worker operation not available, falling back to main thread: " + e);
        // Record the worker failure so it surfaces in the validation report — this
        // helps diagnose content that causes the worker to crash (e.g. unusual paths).
        infoSet.workerFallbackReason = e instanceof Error ? e.message : String(e);
      } finally {
        // Safety net: if for any reason the worker-tracked operation wasn't
        // already ended on a success / handled-failure path above, end it now
        // so the status-bar progress indicator doesn't stay stuck visible
        // forever. This protects against partial-streaming edge cases and any
        // unexpected throw between notifyOperationStarted and the branches
        // that end the operation explicitly.
        if (workerOperationId !== undefined) {
          await this.#creatorTools.notifyOperationEnded(workerOperationId, "", StatusTopic.validation);
          workerOperationId = undefined;
        }
      }
    }

    // Fallback: use the standard main-thread approach
    this.assertPackageGeneration(generation);
    return this.withPackageRead(async () => {
      await infoSet.generateForProject(this.#indevInfoSetNeedsUpdating);
      this.assertPackageGeneration(generation);
      this.#indevInfoSetNeedsUpdating = false;
      return infoSet;
    });
  }

  async ensureScriptInDestination() {
    const bpScriptsFolder = await this.ensureBehaviorPackScriptsFolder();

    if (bpScriptsFolder === undefined) {
      return;
    }

    const coreScriptsFolderPath = StorageUtilities.canonicalizePath(bpScriptsFolder.storageRelativePath);

    for (const pi of this.#items) {
      if ((pi.itemType === ProjectItemType.testJs || pi.itemType === ProjectItemType.js) && pi.projectPath) {
        let spath = StorageUtilities.canonicalizePath(pi.projectPath);
        if (!spath.startsWith(coreScriptsFolderPath)) {
          const scriptsTokenIndex = spath.indexOf("/scripts/");
          if (scriptsTokenIndex >= 0) {
            spath = spath.substring(scriptsTokenIndex + 8);
          }

          if (!pi.isContentLoaded) {
            await pi.loadContent();
          }

          const itemFile = pi.primaryFile;

          if (itemFile && itemFile.content) {
            const buildProcessedJsItem = this.ensureItemByProjectPath(
              StorageUtilities.ensureEndsWithDelimiter(coreScriptsFolderPath) +
                StorageUtilities.ensureNotStartsWithDelimiter(spath),
              ProjectItemStorageType.singleFile,
              StorageUtilities.getLeafName(spath),
              ProjectItemType.buildProcessedJs,
              FolderContext.behaviorPack,
              undefined,
              ProjectItemCreationType.normal
            );

            if (!buildProcessedJsItem.isContentLoaded) {
              buildProcessedJsItem.loadContent();
            }

            if (buildProcessedJsItem.primaryFile) {
              buildProcessedJsItem.primaryFile.setContentIfSemanticallyDifferent(itemFile.content);
            }
          }
        }
      }
    }
  }

  async hasScript() {
    for (const pi of this.#items) {
      if (
        pi.itemType === ProjectItemType.actionSet ||
        pi.itemType === ProjectItemType.testJs ||
        pi.itemType === ProjectItemType.js ||
        pi.itemType === ProjectItemType.buildProcessedJs ||
        pi.itemType === ProjectItemType.ts
      ) {
        return true;
      }
    }

    const scriptsFolder = await this.getBehaviorPackScriptsFolder();
    if (!scriptsFolder) {
      return false;
    }

    await scriptsFolder.load();

    if (scriptsFolder.fileCount > 0 || scriptsFolder.folderCount > 0) {
      return true;
    }

    return false;
  }

  get projectCabinetFile() {
    return this.#projectCabinetFile;
  }

  get defaultScriptModuleUniqueId(): string {
    return this.#data.defaultScriptModuleUniqueId;
  }

  set defaultScriptModuleUniqueId(newId: string) {
    if (this.#data.defaultScriptModuleUniqueId !== newId) {
      this.#data.defaultScriptModuleUniqueId = newId;

      this._onPropertyChanged.dispatch(this, "defaultScriptModuleUniqueId");
    }
  }

  get focus(): ProjectFocus {
    return this.#data.focus;
  }

  set focus(newFocus: ProjectFocus) {
    if (this.#data.focus !== newFocus) {
      this.#data.focus = newFocus;

      this._onPropertyChanged.dispatch(this, "focus");
    }
  }

  constructor(creatorTools: CreatorTools, name: string, preferencesFile: IFile | null, sanitizeName?: boolean) {
    this.creationTime = Date.now();

    this._handleDeployUpdated = this._handleDeployUpdated.bind(this);
    this._handleProjectFileContentsUpdated = this._handleProjectFileContentsUpdated.bind(this);
    this._handleProjectFileAdded = this._handleProjectFileAdded.bind(this);
    this._handleProjectFileRemoved = this._handleProjectFileRemoved.bind(this);
    this._flushExternalChanges = this._flushExternalChanges.bind(this);
    this.applyUpdate = this.applyUpdate.bind(this);
    this.loadPreferencesAndFolder = this.loadPreferencesAndFolder.bind(this);
    this.ensureProjectFolder = this.ensureProjectFolder.bind(this);
    this._handleProjectFolderMoved = this._handleProjectFolderMoved.bind(this);

    this.loc = new LocManager(this);

    let sanName = name;

    if (sanitizeName) {
      sanName = ProjectUtilities.sanitizeProjectName(sanName);
    }

    this.#data = {
      dataType: ProjectDataType.clientStorage,
      variants: {},
      storageBasePath: "",
      contentsModified: null,
      created: new Date(),
      lastOpened: new Date(),
      dataStorageRelativePath: "/" + name + "/",
      editPreference: ProjectEditPreference.default,
      name: sanName,
      title: sanName,
      description: sanName + " description",
      defaultBehaviorPackUniqueId: Utilities.createUuid(),
      defaultResourcePackUniqueId: Utilities.createUuid(),
      defaultScriptModuleUniqueId: Utilities.createUuid(),
      defaultDataUniqueId: Utilities.createUuid(),
      focus: ProjectFocus.general,
      items: [],
    };

    this.#preferencesFile = preferencesFile;

    this.#projectFolder = null;
    this.defaultBehaviorPackFolder = null;
    this.defaultWorldFolder = null;
    this.defaultSkinPackFolder = null;
    this.defaultDesignPackFolder = null;
    this.#defaultScriptsFolder = null;
    this.behaviorPacksContainer = null;
    this.docsContainer = null;
    this.defaultResourcePackFolder = null;
    this.resourcePacksContainer = null;
    this.designPacksContainer = null;
    this.skinPacksContainer = null;
    this.worldContainer = null;
    this.defaultPersonaPackFolder = null;
    this.personaPacksContainer = null;
    this.projectItemAccessoryFolder = null;
    this.#creatorTools = creatorTools;
    this.#items = [];
    this.variants = {};
  }

  notifyProjectItemChanged(item: ProjectItem) {
    this._onItemChanged.dispatch(this, item);
  }

  /**
   * Moves an item's entry in the path index when its project path changes, so a lookup by the new
   * path finds it (rather than inference adding a second item for the same file) and a lookup by
   * the old path doesn't. Items not indexed under their old path, such as during a rebuild of the
   * index, are left alone.
   */
  notifyItemProjectPathChanged(item: ProjectItem, previousPath: string | null | undefined) {
    const previousKey = ProjectUtilities.canonicalizeStoragePath(previousPath);
    const indexedAtPrevious = this.#itemsByProjectPath.get(previousKey);
    const ownsPreviousKey = indexedAtPrevious === item;

    // The index ignores case, so an item whose path differed only in case from another item's may
    // not have been indexed. It's re-keyed too, if it's in the project; any other item that isn't
    // indexed at its old path is being set up or rebuilt elsewhere.
    if (!ownsPreviousKey && (indexedAtPrevious === undefined || !this.#items.includes(item))) {
      return;
    }

    if (ownsPreviousKey) {
      this.#itemsByProjectPath.delete(previousKey);

      if (!this.#isRekeyingMovedFolder) {
        this._indexCaseVariantAt(previousKey, item);
      }
    }

    const newKey = ProjectUtilities.canonicalizeStoragePath(item.projectPath);

    if (!Utilities.isUsableAsObjectKey(newKey)) {
      return;
    }

    const occupant = this.#itemsByProjectPath.get(newKey);

    if (occupant && occupant !== item) {
      if (occupant.defaultFile !== null && occupant.defaultFile === item.defaultFile) {
        // Inference that ran while the file was moving may have found it at its new path first and
        // added a second item for it.
        this._dropDuplicateItem(occupant);
      } else if (!ownsPreviousKey) {
        // Another file's item has the key, and this one wasn't indexed before either.
        return;
      }
    }

    this.#itemsByProjectPath.set(newKey, item);
  }

  /**
   * Indexes `key` for another item whose path has it, if there is one: an item whose path differs
   * only in case from `movedItem`'s old one, which the index couldn't hold while `movedItem` had it.
   */
  private _indexCaseVariantAt(key: string, movedItem: ProjectItem) {
    const variant = this.#items.find(
      (candidate) => candidate !== movedItem && ProjectUtilities.canonicalizeStoragePath(candidate.projectPath) === key
    );

    if (variant) {
      this.#itemsByProjectPath.set(key, variant);
    }
  }

  /** Removes an item that inference added for a file another item already has. */
  private _dropDuplicateItem(duplicate: ProjectItem) {
    this.#items = this.#items.filter((candidate) => candidate !== duplicate);
    this.#data.items = this.#data.items.filter((candidate) => candidate !== duplicate.itemData);
    this.#itemsByType.delete(duplicate.itemType);
    this.#indevInfoSetNeedsUpdating = true;
    this._onItemRemoved.dispatch(this, duplicate);
  }

  /**
   * Throws if `item` has been removed from the project. An out-of-date item would otherwise act on
   * whatever file now has its path.
   */
  checkItemIsInProject(item: ProjectItem | undefined) {
    if (item !== undefined && !this.#items.includes(item)) {
      throw new Error("This item is no longer in the project.");
    }
  }

  /**
   * Throws if an item other than `item` already has `projectPath`. The path index ignores case,
   * so this also refuses names that browser storage would keep apart.
   */
  checkItemPathIsFree(item: ProjectItem | undefined, projectPath: string) {
    this.checkItemIsInProject(item);

    const occupant = this.getItemByProjectPath(projectPath);

    if (occupant !== undefined && occupant !== item) {
      throw new Error("There's already an item at '" + projectPath + "'.");
    }
  }

  /**
   * The item for a file in this project folder: the one bound to that file object, or an unbound
   * one with exactly its path. The path index ignores case and getItemByFile tries looser matches,
   * either of which can find another file's item.
   */
  private _getItemInProjectFolder(file: IFile) {
    const projectPath = this.#projectFolder ? file.getFolderRelativePath(this.#projectFolder) : undefined;

    if (projectPath === undefined) {
      return undefined;
    }

    const isFileItem = (item: ProjectItem) =>
      item.defaultFile === file || (item.defaultFile === null && item.projectPath === projectPath);
    const indexedItem = this.getItemByProjectPath(projectPath);

    if (indexedItem && isFileItem(indexedItem)) {
      return indexedItem;
    }

    // The index ignores case, so its entry can be another file's whose path differs only in case.
    return indexedItem ? this.#items.find(isFileItem) : undefined;
  }

  /**
   * Binds an unbound item to the file a move or delete is about to change, so the item can't pick
   * up a different file at the same path meanwhile. Returns whether it bound it, so a failed
   * change can undo that.
   */
  private _bindItemWhileChanging(item: ProjectItem | undefined, file: IFile) {
    if (!item) {
      return false;
    }

    const binding = this.#provisionalBindings.get(item);

    if (binding && binding.file === file) {
      binding.count++;
      return true;
    }

    if (item.defaultFile === null) {
      item.setFile(file);
      this.#provisionalBindings.set(item, { file, count: 1 });
      return true;
    }

    return false;
  }

  /** Releases a binding from _bindItemWhileChanging; the last operation using it undoes it if `undo`. */
  private _releaseItemBinding(item: ProjectItem, file: IFile, undo: boolean) {
    const binding = this.#provisionalBindings.get(item);

    if (!binding || binding.file !== file) {
      return;
    }

    binding.count--;

    if (binding.count === 0) {
      this.#provisionalBindings.delete(item);

      if (undo) {
        item.unbindFile(file);
      }
    }
  }

  /**
   * Throws if `name` (a file or folder name) has a '#', which item paths use to mark a file inside
   * an archive (`world.mcworld#/level.dat`), so an item at that path couldn't find its file.
   */
  checkNameIsUsable(name: string) {
    if (name.includes("#")) {
      throw new Error("Names can't contain '#'.");
    }
  }

  /**
   * Points other items' variants for a file at its new path once it's moved: a variant finds its
   * file by that path. (Items for files inside a moved archive keep their paths, as the archive's
   * opened storage does; see #517.)
   */
  followChangedFile(oldPath: string | undefined, newPath: string | undefined) {
    if (!oldPath || !newPath || oldPath === newPath) {
      return;
    }

    for (const item of this.#items) {
      const variants = item.itemData.variants ?? {};

      for (const label in variants) {
        if (variants[label]?.projectPath === oldPath) {
          variants[label].projectPath = newPath;
        }
      }
    }
  }

  /**
   * Deletes a file in the project and its item, if it has one, in memory and in the saved item
   * list. Returns false, changing nothing, if storage didn't delete the file.
   */
  async deleteFile(file: IFile): Promise<boolean> {
    const item = this._getItemInProjectFolder(file);
    const isBoundHere = this._bindItemWhileChanging(item, file);
    let isDeleted = false;

    try {
      isDeleted = await file.deleteThisFile();
    } finally {
      if (isBoundHere) {
        this._releaseItemBinding(item!, file, !isDeleted);
      }
    }

    if (!isDeleted) {
      return false;
    }

    // Only the item for this file object, not one for a newer file at the same path.
    if (item && (item.defaultFile === null || item.defaultFile === file)) {
      this.removeItem(item);
      await this.persistItemListAfter("deleted");
    }

    return true;
  }

  /**
   * Moves a file in the project and keeps its item, if it has one, at the new path, in memory and
   * in the saved item list. Refuses a path another item already has.
   */
  async moveFile(file: IFile, newStorageRelativePath: string): Promise<boolean> {
    this.checkNameIsUsable(StorageUtilities.getLeafName(newStorageRelativePath));

    const item = this._getItemInProjectFolder(file);
    const previousFileName = file.name;
    const previousPath = this.#projectFolder ? file.getFolderRelativePath(this.#projectFolder) : undefined;
    const projectFolderPath = this.#projectFolder?.storageRelativePath;

    if (projectFolderPath && newStorageRelativePath.startsWith(projectFolderPath)) {
      this.checkItemPathIsFree(item, newStorageRelativePath.substring(projectFolderPath.length - 1));
    }

    const isBoundHere = this._bindItemWhileChanging(item, file);
    let moved = false;

    try {
      moved = await file.moveTo(newStorageRelativePath);
    } finally {
      if (isBoundHere) {
        this._releaseItemBinding(item!, file, !moved);
      }
    }

    if (moved) {
      const newPath = this.#projectFolder ? file.getFolderRelativePath(this.#projectFolder) : undefined;

      item?.followMovedFile(file, previousFileName);
      this.followChangedFile(previousPath, newPath);

      // A file whose role came from its old name (package.json, a pack manifest, ...), or gets one
      // from its new name, loses its item, for the next inference to find it as a new file would.
      // The item doesn't stay at the new name with the old role, as edits for that role would then
      // go to the renamed file.
      if (
        item &&
        previousPath &&
        newPath &&
        this._isRoleChangingRename(item, previousPath, newPath, this._isInResourcePack(file.parentFolder))
      ) {
        this.removeItem(item);
      }

      await this.persistItemListAfter("renamed");
    }

    return moved;
  }

  notifyFilesRewritten(files: IFile[]) {
    if (files.length > 0) {
      this._onFilesRewritten.dispatch(this, files);
    }
  }

  notifyProjectItemContentChanged(item: ProjectItem, fileUpdate: IFileUpdateEvent) {
    this._onItemContentChanged.dispatch(this, { item: item, fileUpdate: fileUpdate });
  }

  clearFolders() {
    this._unapplyFromProjectFolder();
    this._unsubscribeFromContainerStorages();

    if (this.#projectFolder) {
      this.#projectFolder.clearAllManagers();
    }

    this.#projectFolder = null;
    this.#distBuildFolder = null;
    this.#distBuildScriptsFolder = null;
    this.#libFolder = null;
    this.#libScriptsFolder = null;
    this.folderWithBuildOutput = null;
    this.defaultBehaviorPackFolder = null;
    this.defaultWorldFolder = null;
    this.defaultSkinPackFolder = null;
    this.defaultDesignPackFolder = null;
    this.designPacksContainer = null;
    this.defaultPersonaPackFolder = null;
    this.personaPacksContainer = null;
    this.projectItemAccessoryFolder = null;
    this.#defaultScriptsFolder = null;
    this.behaviorPacksContainer = null;
    this.docsContainer = null;
    this.defaultResourcePackFolder = null;
    this.resourcePacksContainer = null;
    this.skinPacksContainer = null;
    this.worldContainer = null;

    this.#packs = [];
    this.#containerFiles = [];
    this.#hasMultiplePacksOfSameType = undefined;
    this.#isVanillaEditSession = undefined;
    this.#isProjectFolderEnsured = false;
    this.#folderStructureLoaded = false;
  }

  ensureVariant(label: string) {
    label = ProjectVariant.canonicalizeVariantLabel(label);

    if (!this.variants[label]) {
      if (!this.#data.variants) {
        this.#data.variants = {};
      }

      if (Utilities.isUsableAsObjectKey(label)) {
        if (this.#data.variants[label] === undefined) {
          this.#data.variants[label] = { label: label };
        }

        this.variants[label] = new ProjectVariant(this, this.#data.variants[label]);
      }
    }

    return this.variants[label];
  }

  private copyVariantData(variants: IProjectData["variants"]): IProjectData["variants"] {
    return Object.fromEntries(Object.entries(variants).map(([label, variant]) => [label, { ...variant }]));
  }

  private rememberConfiguredVariants() {
    this.#configuredVariants = this.copyVariantData(this.#data.variants ?? {});
  }

  async ensureWorldContainer() {
    if (!this.worldContainer) {
      const pf = await this.ensureProjectFolder();

      if (pf) {
        await pf.load(false);

        if (pf.folders["worlds"]) {
          this.worldContainer = pf.folders["worlds"];
        } else if (pf.folders["minecraftWorlds"]) {
          this.worldContainer = pf.folders["minecraftWorlds"];
        } else {
          this.worldContainer = pf;
        }
      }
    }

    return this.worldContainer;
  }

  async ensureCatalogIndex() {
    if (!this.hasScript) {
      return;
    }

    const scriptsFolder = await this.ensureBehaviorPackScriptsFolder();

    if (!scriptsFolder) {
      return;
    }

    this.ensureItemByTag(
      "jsindex",
      "index.js",
      ProjectItemType.catalogIndexJs,
      StorageUtilities.ensureEndsWithDelimiter(scriptsFolder.storageRelativePath) + "index.js",
      ProjectItemStorageType.singleFile,
      ProjectItemCreationType.generated
    );
  }

  async getDefaultScriptsFile() {
    const defaultBehaviorPack = await this.getDefaultBehaviorPack();

    if (defaultBehaviorPack) {
      if (defaultBehaviorPack.manifest) {
        const manifest = defaultBehaviorPack.manifest as BehaviorManifestDefinition;

        const scriptMod = manifest.getScriptModule();

        if (scriptMod && scriptMod.entry && scriptMod.entry.toLowerCase().startsWith("scripts/")) {
          let scriptsFolder = await this.getMainScriptsFolder();

          let scriptsText = scriptMod.entry.substring(8);

          if (scriptsText.toLowerCase().endsWith(".js")) {
            scriptsText = scriptsText.substring(0, scriptsText.length - 3);
          }

          if (scriptsFolder) {
            let file = scriptsFolder.files[scriptsText + ".ts"];

            if (!file) {
              file = scriptsFolder.files[scriptsText + ".js"];
            }

            return file;
          }
        }
      }
    }

    return undefined;
  }

  async inferProjectItemsFromFilesRootFolder(force?: boolean, processingCallback?: (area: string) => void) {
    const rootFolder = await this.ensureProjectFolder();

    const operId = await this.creatorTools.notifyOperationStarted(
      "Loading project files for '" + this.name + "'",
      StatusTopic.projectLoad
    );

    if (this.#projectFolder) {
      await ProjectItemInference.inferProjectItemsFromFolder(
        this,
        rootFolder,
        "",
        FolderContext.unknown,
        undefined,
        false,
        this.#projectFolder,
        0,
        undefined,
        force,
        processingCallback
      );

      if (processingCallback) {
        processingCallback("Analyzing " + this.items.length + " project items...");
      }
    }

    await this.creatorTools.notifyOperationEnded(
      operId,
      "Done loading project files for '" + this.title + "'",
      StatusTopic.projectLoad
    );

    this.hasInferredFiles = true;
  }

  async ensureAutogeneratedBehaviorPackManifest() {
    const bpFolder = await this.ensureDefaultBehaviorPackFolder();

    if (!bpFolder) {
      return;
    }

    this.ensureItemByTag(
      "manifestjson",
      "behaviorpackmanifest",
      ProjectItemType.behaviorPackManifestJson,
      StorageUtilities.ensureEndsWithDelimiter(bpFolder.storageRelativePath) + "manifest.json",
      ProjectItemStorageType.singleFile,
      ProjectItemCreationType.generated
    );
  }

  dispose() {
    this._unsubscribeFromContainerStorages();

    if (this.#projectFolder) {
      this._unapplyFromProjectFolder();
      this.#projectFolder.dispose();
      this.#projectFolder = null;
    }

    if (this.#projectCabinetFile) {
      this.#projectCabinetFile.dispose();
      this.#projectCabinetFile = null;
    }

    if (this.#distBuildFolder) {
      this.#distBuildFolder.dispose();
      this.#distBuildFolder = null;
    }

    if (this.#libFolder) {
      this.#libFolder.dispose();
      this.#libFolder = null;
    }

    if (this.#distBuildScriptsFolder) {
      this.#distBuildScriptsFolder.dispose();
      this.#distBuildScriptsFolder = null;
    }

    if (this.#libScriptsFolder) {
      this.#libScriptsFolder.dispose();
      this.#libScriptsFolder = null;
    }

    if (this.docsContainer) {
      this.docsContainer.dispose();
      this.docsContainer = null;
    }

    if (this.worldContainer) {
      this.worldContainer.dispose();
      this.worldContainer = null;
    }

    if (this.behaviorPacksContainer) {
      this.behaviorPacksContainer.dispose();
      this.behaviorPacksContainer = null;
    }

    if (this.defaultBehaviorPackFolder) {
      this.defaultBehaviorPackFolder.dispose();
      this.defaultBehaviorPackFolder = null;
    }

    if (this.#defaultScriptsFolder) {
      this.#defaultScriptsFolder.dispose();
      this.#defaultScriptsFolder = null;
    }

    if (this.resourcePacksContainer) {
      this.resourcePacksContainer.dispose();
      this.resourcePacksContainer = null;
    }

    if (this.defaultResourcePackFolder) {
      this.defaultResourcePackFolder.dispose();
      this.defaultResourcePackFolder = null;
    }

    this.#isDisposed = true;
  }

  resetProjectItems() {
    const newProjectItems: ProjectItem[] = [];

    for (const projectItem of this.items) {
      if (projectItem.itemType !== ProjectItemType.unknown && projectItem.itemType !== ProjectItemType.unknownJson) {
        newProjectItems.push(projectItem);
      }
    }

    this.#items = newProjectItems;
  }

  ensureStoragePathIsCollapsed(storagePath: string) {
    for (const pathCollapsed of this.collapsedStoragePaths) {
      if (pathCollapsed === storagePath) {
        return;
      }
    }

    this.collapsedStoragePaths.push(storagePath);
  }

  get isVanillaSourceProject() {
    return this.defaultBehaviorPackUniqueId === "ee649bcf-256c-4013-9068-6a802b89d756";
  }

  get isVanillaEditSession(): boolean {
    if (this.#isVanillaEditSession !== undefined) {
      return this.#isVanillaEditSession;
    }

    this.computeIsVanillaEditSession();
    return this.#isVanillaEditSession!;
  }

  computeIsVanillaEditSession() {
    for (const pack of this.#packs) {
      if (pack.folder && pack.folder.name === "vanilla") {
        this.#isVanillaEditSession = true;
        return;
      }
    }

    for (const item of this.items) {
      for (const variant of item.getVariantList()) {
        if (
          variant.variantType === ProjectItemVariantType.versionSlice ||
          variant.variantType === ProjectItemVariantType.versionSliceAlt ||
          variant.variantType === ProjectItemVariantType.versionSliceAltPacks
        ) {
          this.#isVanillaEditSession = true;
          return;
        }
      }
    }

    this.#isVanillaEditSession = false;
  }

  ensureStoragePathIsNotCollapsed(storagePath: string) {
    const newCollapsedPaths: string[] = [];

    for (const pathCollapsed of this.collapsedStoragePaths) {
      if (pathCollapsed !== storagePath) {
        newCollapsedPaths.push(pathCollapsed);
      }
    }

    this.#data.collapsedStoragePaths = newCollapsedPaths;
  }

  async inferProjectItemsFromFiles(
    force?: boolean,
    processingCallback?: (area: string) => void,
    deepScanJson?: boolean
  ) {
    return this.withPackageRead(() => this._inferProjectItemsFromFiles(force, processingCallback, deepScanJson));
  }

  private async _inferProjectItemsFromFiles(
    force?: boolean,
    processingCallback?: (area: string) => void,
    deepScanJson?: boolean
  ) {
    if (!this.hasInferredFiles || force) {
      // Reset cached vanilla-edit-session flag so it's recomputed after items are inferred
      this.#isVanillaEditSession = undefined;

      await this.ensureProjectFolder();

      if (this.projectCabinetFile !== null) {
        const operId = await this.creatorTools.notifyOperationStarted(
          "Loading project files for '" + this.name + "' from '" + this.projectCabinetFile.fullPath + "'",
          StatusTopic.projectLoad
        );

        await this.ensureProjectFolderFromCabinet();
        /*await project._inferProjectItemsFromZipFile(
          project.#projectCabinetFile.storageRelativePath,
          project.#projectCabinetFile,
          false
        );*/

        if (this.projectFolder) {
          await ProjectItemInference.inferProjectItemsFromFolder(
            this,
            this.projectFolder,
            "",
            FolderContext.unknown,
            undefined,
            false,
            this.projectFolder,
            0,
            undefined,
            force
          );
        }

        await this.creatorTools.notifyOperationEnded(
          operId,
          "Done loading project files for '" + this.title + "' from file '" + this.projectCabinetFile.fullPath + "'",
          StatusTopic.projectLoad
        );

        this.hasInferredFiles = true;
      } else {
        await this.inferProjectItemsFromFilesRootFolder(false, processingCallback);
      }

      if (this.#accessoryFolders) {
        for (let i = 0; i < this.#accessoryFolders.length; i++) {
          await ProjectItemInference.inferProjectItemsFromFolder(
            this,
            this.#accessoryFolders[i],
            "",
            FolderContext.unknown,
            undefined,
            false,
            this.#accessoryFolders[i],
            0,
            "o." + this.#accessoryFolders[i].name,
            force,
            processingCallback
          );
        }
      }
    }
  }

  async ensureProjectFolderFromCabinet(force?: boolean) {
    if (force) {
      return this.withPackageReload(() => this._ensureProjectFolderFromCabinet(true));
    }
    return this.withPackageRead(() => this._ensureProjectFolderFromCabinet());
  }

  private async _ensureProjectFolderFromCabinet(force?: boolean) {
    if (!this.#projectCabinetFile) {
      Log.unexpectedUndefined("EPFFC");
      return;
    }

    const file = this.#projectCabinetFile;
    if (force) {
      this.unloadProjectCabinet();
      this.#projectCabinetFile = file;
    }

    let rootFolder: IFolder | undefined | string;

    try {
      if (force || !file.isContentLoaded) {
        await file.loadContent(force);
      }

      rootFolder = await StorageUtilities.getFileStorageFolder(file);
    } catch (error) {
      this.rejectPackageLoad(file.fullPath, error instanceof Error ? error.message : String(error));
    }

    if (!rootFolder || typeof rootFolder === "string") {
      this.rejectPackageLoad(
        file.fullPath,
        typeof rootFolder === "string" ? rootFolder : "The file could not be read as a package."
      );
    }

    this.#errorState = ProjectErrorState.noError;
    this.#errorMessage = undefined;

    if (rootFolder !== this.#projectFolder) {
      this._unapplyFromProjectFolder();
      this.#projectFolder = rootFolder;

      this._applyToProjectFolder();
    }
  }

  private rejectPackageLoad(
    filePath: string,
    cause: string,
    errorState = ProjectErrorState.cabinetFileCouldNotBeProcessed
  ): never {
    this.#errorState = errorState;
    this.#errorMessage = cause;
    this.unloadProjectCabinet();

    throw new Error(
      `Can't open package '${filePath}': ${cause} Check that the file exists and is a readable, complete package.`
    );
  }

  private assertPackageReadable() {
    if (this.#packageReloadInProgress) {
      throw new Error("A package reload is in progress. Retry the read after the reload finishes.");
    }
  }

  private beginPackageRead(): () => void {
    this.assertPackageReadable();
    let finish: () => void;
    const completion = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.#packageReaders.add(completion);
    return () => {
      this.#packageReaders.delete(completion);
      finish();
    };
  }

  private async withPackageRead<T>(read: () => Promise<T>): Promise<T> {
    const finish = this.beginPackageRead();
    try {
      return await read();
    } finally {
      finish();
    }
  }

  async withWorkerStorageRead<T>(read: () => Promise<T>): Promise<T> {
    return this.withPackageRead(read);
  }

  private async withPackageReload<T>(reload: () => Promise<T>): Promise<T> {
    if (this.#packageReloadInProgress || this.#packageReaders.size > 0) {
      throw new Error(
        `Can't reload package '${this.localFilePath ?? this.name}' while its content is being read or reloaded. ` +
          "Retry after the current validation, relation processing, or file read finishes."
      );
    }
    this.#packageReloadInProgress = true;
    try {
      return await reload();
    } finally {
      this.#packageReloadInProgress = false;
    }
  }

  private isPackageGenerationCurrent(generation: number): boolean {
    return generation === this.#packageGeneration && !this.#packageReloadInProgress && !this.#isDisposed;
  }

  private assertPackageGeneration(generation: number) {
    if (!this.isPackageGenerationCurrent(generation)) {
      throw new ProjectOperationCancelledError();
    }
  }

  private unloadProjectCabinet() {
    this.#packageGeneration++;
    const file = this.#projectCabinetFile;
    const storage = file?.fileContainerStorage;
    this.clearFolders();
    this.hasInferredFiles = false;
    this.#isInflated = false;
    this.#items = [];
    this.#itemsByProjectPath.clear();
    this.#itemsByType.clear();
    this.#data.items = [];
    this._unknownFiles.clear();
    this.#accessoryFoldersForFilePaths = null;
    this.changedFilesSinceLastSaved = {};
    this.differencesFromGitHub = undefined;
    this.#relationsProcessed = false;
    this.#indevInfoSet = null;
    this.#indevInfoSetNeedsUpdating = true;
    this.#infoSetGenerationPromise = null;
    this.loc = new LocManager(this);
    if (storage && this.#preferencesFile?.parentFolder.storage === storage) {
      this.#preferencesFile = null;
      this.#isLoaded = false;
      this.#configuredVariants = {};
    }
    this.#data.variants = this.copyVariantData(this.#configuredVariants);
    this.variants = {};
    for (const label of Object.keys(this.#data.variants)) {
      this.ensureVariant(label);
    }

    this.#projectCabinetFile = null;
    if (file) {
      file.fileContainerStorage = null;
      if (storage instanceof ZipStorage) {
        const readers = [...this.#packageReaders];
        if (readers.length === 0) {
          storage.dispose();
        } else {
          // A failed initial load can unwind through its own reader. Release storage only after those reads end.
          void Promise.all(readers)
            .then(() => storage.dispose())
            .catch((error: unknown) => Log.error(`Could not release package storage: ${String(error)}`));
        }
      }
      file.unload();
      // NodeFile and ElectronFile also treat modified != null as loaded, even after unload().
      file.modified = null;
      file.errorStateMessage = undefined;
    }
  }

  /**
   * When false, archives in the project folder (.mcpack, .mcaddon, .mcworld, .zip, and so on) are
   * listed as items but not opened, so a scan never inflates their entries. Tools that preview a
   * folder an agent names, such as renderProjectContent, turn it off. skippedArchives counts them.
   */
  expandArchives = true;
  skippedArchives = 0;

  async inferProjectItemsFromZipFile(projectPath: string, file: IFile, force?: boolean): Promise<string | undefined> {
    if (!this.expandArchives) {
      this.skippedArchives++;
      return undefined;
    }

    let operId = await this.creatorTools.notifyOperationStarted("Loading package file " + file.name);

    if (!file.isContentLoaded) {
      await file.loadContent();
    }

    const rootFolder = await StorageUtilities.getFileStorageFolder(file);

    if (typeof rootFolder === "string") {
      return rootFolder;
    } else if (rootFolder) {
      await ProjectItemInference.inferProjectItemsFromFolder(
        this,
        rootFolder,
        projectPath + "#",
        FolderContext.unknown,
        undefined,
        false,
        rootFolder,
        0,
        undefined,
        force
      );
    }

    await this.creatorTools.notifyOperationEnded(operId, "Done loading package file " + file.name);

    return undefined;
  }

  async processRelations(force?: boolean) {
    this.assertPackageReadable();
    if (this.#relationsProcessed && !force) {
      return;
    }

    if (this.#relationsProcessingPromise) {
      return this.#relationsProcessingPromise;
    }

    const generation = this.#packageGeneration;
    const promise = this.withPackageRead(() => this._processRelations(generation));
    this.#relationsProcessingPromise = promise;
    try {
      await promise;
    } finally {
      if (this.#relationsProcessingPromise === promise) {
        this.#relationsProcessingPromise = null;
      }
    }
  }

  private async _processRelations(generation: number) {
    const name = this.name;
    const operationId = await this.creatorTools.notifyOperationStarted(
      "Processing relations for '" + name + "'",
      StatusTopic.processing
    );
    let completed = false;
    try {
      this.assertPackageGeneration(generation);
      this.#relationsBatchOperId = operationId;
      const items = this.getItemsCopy();
      ProjectItemRelations.clearDependenciesForItems(items);
      this.#itemsToBeProcessed = items.length;
      this.#itemsProcessed = 0;

      const calculateBatch = async (batch: ProjectItem[]) => {
        this.assertPackageGeneration(generation);
        await ProjectItemRelations.calculateForItems(batch);
        this.assertPackageGeneration(generation);
        this.#itemsProcessed += batch.length;
        await this.completeProcessItemRelationsBatchProcessing(generation);
      };

      // @ts-ignore
      if (items.length < ProcessItemRelationsBatchSize || typeof window === "undefined") {
        await calculateBatch(items);
      } else {
        const batches: Promise<void>[] = [];
        for (let offset = 0; offset < items.length; offset += ProcessItemRelationsBatchSize) {
          const batch = items.slice(offset, offset + ProcessItemRelationsBatchSize);
          batches.push(
            (async () => {
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
              await calculateBatch(batch);
            })()
          );
        }
        // Keep the read alive until every scheduled batch ends, including when one batch fails.
        const results = await Promise.allSettled(batches);
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
        }
      }
      this.assertPackageGeneration(generation);
      completed = true;
    } finally {
      await this.creatorTools.notifyOperationEnded(
        operationId,
        completed ? "Completed processing of '" + name + "'" : "Relation processing stopped for '" + name + "'",
        StatusTopic.processing,
        !completed
      );
    }
  }

  async completeProcessItemRelationsBatchProcessing(generation = this.#packageGeneration) {
    this.assertPackageGeneration(generation);
    Log.verbose(
      `[Thumbnails] completeProcessItemRelationsBatchProcessing called: ${this.#itemsProcessed}/${
        this.#itemsToBeProcessed
      }`
    );
    if (this.#itemsToBeProcessed > ProcessItemRelationsBatchSize * 2) {
      await this.creatorTools.notifyOperationUpdate(
        this.#relationsBatchOperId,
        "Processing relations for '" +
          this.name +
          "' (" +
          String(Math.floor((this.#itemsProcessed / this.#itemsToBeProcessed) * 100)) +
          "%)",
        StatusTopic.processing
      );
    }

    this.assertPackageGeneration(generation);
    if (this.#itemsProcessed >= this.#itemsToBeProcessed) {
      this.#relationsProcessed = true;
    }
  }

  async ensureJsIndexFile() {
    if (this.projectFolder === null) {
      throw new Error("Could not find project folder");
    }

    const bpFolder = await this.ensureDefaultBehaviorPackFolder();

    const defaultPath = bpFolder.getFolderRelativePath(this.projectFolder);

    this.ensureItemByTag(
      "jsindex",
      "index.js",
      ProjectItemType.catalogIndexJs,
      defaultPath + "scripts/index.js",
      ProjectItemStorageType.singleFile,
      ProjectItemCreationType.generated
    );
  }

  async applyUpdate(updaterId: string, updaterIndex: number): Promise<ProjectUpdateResult[]> {
    const pur = new ProjectUpdateRunner(this);

    return await pur.update(updaterId, updaterIndex);
  }

  async getScriptState() {
    const state: IProjectScriptState = {
      hasScript: false,
      hasModule: {},
    };

    for (let i = 0; i < this.#items.length; i++) {
      const pi = this.#items[i];

      if (
        pi.itemType === ProjectItemType.js ||
        pi.itemType === ProjectItemType.buildProcessedJs ||
        pi.itemType === ProjectItemType.testJs ||
        pi.itemType === ProjectItemType.ts ||
        pi.itemType === ProjectItemType.worldTest
      ) {
        state.hasScript = true;

        if (
          (pi.itemType === ProjectItemType.js ||
            pi.itemType === ProjectItemType.buildProcessedJs ||
            pi.itemType === ProjectItemType.testJs ||
            pi.itemType === ProjectItemType.ts) &&
          pi.primaryFile
        ) {
          if (!pi.primaryFile.isContentLoaded) {
            await pi.primaryFile.loadContent();
          }
          const content = pi.primaryFile.content;

          if (content && typeof content === "string") {
            for (let i = 0; i < minecraftScriptModules.length; i++) {
              const mod = minecraftScriptModules[i];

              if (content.indexOf(mod.id) >= 0) {
                if (Utilities.isUsableAsObjectKey(mod.id)) {
                  state.hasModule[mod.id] = true;
                }
              }
            }
          }
        }
      }
    }

    return state;
  }

  getFirstItemByType(itemType: ProjectItemType) {
    for (let i = 0; i < this.#items.length; i++) {
      const pi = this.#items[i];

      if (pi.itemType === itemType) {
        return pi;
      }
    }

    return undefined;
  }

  hasAddonJson() {
    return false;
  }

  /** Runs the folder walk that picks the default pack folders (processProjectFolder), if it hasn't run yet. */
  async ensureFolderStructureLoaded() {
    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }
  }

  private async loadFolderStructure() {
    Log.assert(!this.#isDisposed, "PLFS");

    if (this.#folderStructureLoaded) {
      return;
    }

    const projectFolder = await this.ensureProjectFolder();

    const containerFiles: IFile[] = [];

    await this.processProjectFolder(projectFolder, containerFiles);

    this.#containerFiles = containerFiles;

    this.#folderStructureLoaded = true;
  }

  public setToVersion(versionId: string) {
    if (this.#projectFolder?.storage) {
      this.#projectFolder.storage.setToVersion(versionId);
    }

    for (const containerFile of this.#containerFiles) {
      if (containerFile.fileContainerStorage) {
        containerFile.fileContainerStorage.setToVersion(versionId);
      }
    }
  }

  public getChangeList(): IVersionContent[] {
    if (!this.#projectFolder) {
      return [];
    }

    if (this.#containerFiles.length === 0) {
      return this.#projectFolder.storage.priorVersions;
    }

    const changeList: IVersionContent[] = [];

    for (const change of this.#projectFolder.storage.priorVersions) {
      if (!StorageUtilities.isContainerFile(change.file.fullPath)) {
        changeList.push(change);
      }
    }

    for (const containerFile of this.#containerFiles) {
      if (containerFile.fileContainerStorage) {
        changeList.push(...containerFile.fileContainerStorage.priorVersions);
      }
    }

    StorageUtilities.sortChangeList(changeList);

    return changeList;
  }

  /**
   * Walks the project for pack folders and picks the default pack of each type: the first one found. Packs in
   * archives saved in the project (such as dist/packages/x.mcaddon) are walked after every unpacked folder, so
   * one fills a default slot only when no unpacked pack of that type exists; otherwise a packaged copy, walked
   * first because "dist" sorts before "resource_packs", would become the pack that tools write into.
   * `archiveFolders` collects those archives' root folders; the outermost call passes none and walks them last.
   */
  private async processProjectFolder(folder: IFolder, containerFiles: IFile[], archiveFolders?: IFolder[]) {
    const isOutermostCall = archiveFolders === undefined;
    const pendingArchiveFolders = archiveFolders ?? [];

    await this.processProjectFolderContents(folder, containerFiles, pendingArchiveFolders);

    if (isOutermostCall) {
      while (pendingArchiveFolders.length > 0) {
        await this.processProjectFolderContents(pendingArchiveFolders.shift()!, containerFiles, pendingArchiveFolders);
      }
    }
  }

  private async processProjectFolderContents(folder: IFolder, containerFiles: IFile[], archiveFolders: IFolder[]) {
    await folder.load();

    let manifest = folder.files["manifest.json"];

    if (manifest === undefined) {
      manifest = folder.files["pack_manifest.json"];
    }

    if (!this.#projectFolder) {
      throw new Error("Unexpectedly could not find a project folder.");
    }

    if (manifest) {
      let parentFolder = folder.parentFolder;

      if (parentFolder === this.#projectFolder.parentFolder) {
        parentFolder = null;
      }

      const folderContext = await this.getPackFolderContext(manifest, parentFolder);
      let isWorld = false;

      const levelDat = folder.files["level.dat"];

      if (levelDat) {
        isWorld = true;
      }

      if (isWorld && this.defaultWorldFolder === null) {
        this.defaultWorldFolder = folder;

        if (parentFolder !== null) {
          this.worldContainer = parentFolder;
        }
      } else if (!isWorld && folderContext === FolderContext.resourcePack && this.defaultResourcePackFolder === null) {
        this.defaultResourcePackFolder = folder;

        if (parentFolder !== null) {
          this.resourcePacksContainer = parentFolder;
        }
      } else if (!isWorld && folderContext === FolderContext.designPack && this.defaultDesignPackFolder === null) {
        this.defaultDesignPackFolder = folder;

        if (parentFolder !== null) {
          this.designPacksContainer = parentFolder;
        }
      } else if (!isWorld && folderContext === FolderContext.skinPack && this.defaultSkinPackFolder === null) {
        this.defaultSkinPackFolder = folder;

        if (parentFolder !== null) {
          this.skinPacksContainer = parentFolder;
        }
      } else if (!isWorld && folderContext === FolderContext.persona && this.defaultPersonaPackFolder === null) {
        this.defaultPersonaPackFolder = folder;

        if (parentFolder !== null) {
          this.personaPacksContainer = parentFolder;
        }
      } else if (!isWorld && folderContext === FolderContext.behaviorPack && this.defaultBehaviorPackFolder === null) {
        this.defaultBehaviorPackFolder = folder;

        if (parentFolder !== null) {
          this.behaviorPacksContainer = parentFolder;
        }
      }
    } else {
      for (const folderName in folder.folders) {
        const childFolder = folder.folders[folderName];

        if (childFolder !== undefined && !childFolder.errorStatus) {
          await this.processProjectFolderContents(childFolder, containerFiles, archiveFolders);
        }
      }

      for (const fileName in folder.files) {
        const childFile = folder.files[fileName];

        // expandArchives off (renderProjectContent and the design tools) means archives are never opened, so their
        // packs can't become defaults, and a scan never inflates an archive an add-on ships.
        if (childFile && this.expandArchives && StorageUtilities.isContainerFile(childFile.fullPath)) {
          let storageFolder = undefined;

          storageFolder = await StorageUtilities.getFileStorageFolder(childFile);

          if (childFile.fileContainerStorage && storageFolder && typeof storageFolder !== "string") {
            containerFiles.push(childFile);

            // subscribe() accepts duplicates, so re-inferring the same container must not add a second handler.
            if (!this.#subscribedContainerStorages.has(childFile.fileContainerStorage)) {
              childFile.fileContainerStorage.onFileContentsUpdated.subscribe(this._handleProjectFileContentsUpdated);
              this.#subscribedContainerStorages.add(childFile.fileContainerStorage);
            }

            archiveFolders.push(storageFolder);
          }
        }
      }
    }
  }

  /**
   * Decides what kind of pack a folder with a manifest is, for processProjectFolder. Only the pack and the
   * project count, never the names of folders above the project, so a project under ".../design-model-run/"
   * or ".../resources/" doesn't make its behavior pack a design or resource pack:
   * 1. A pack at the root of the project (the project is itself a pack) or of an archive is the default
   *    behavior pack, as it always has been. Tools that write into such a project check its manifest
   *    themselves (designModel, for example).
   * 2. For a pack in the project's own folders, the manifest's module types (getManifestPackContext). Packs
   *    in archives saved in the project skip this step, as they always have, so a packaged resource pack
   *    doesn't become the resource pack a behavior-pack-only project writes into.
   * 3. Otherwise, name hints in the path of the folder holding the pack, inside the project (or inside its
   *    archive), such as resource_packs/ or design_packs/.
   * 4. Otherwise, a behavior pack.
   */
  private async getPackFolderContext(manifest: IFile, parentFolder: IFolder | null): Promise<FolderContext> {
    if (parentFolder === null) {
      return FolderContext.behaviorPack;
    }

    if (parentFolder.storage === this.#projectFolder?.storage) {
      const manifestContext = await Project.getManifestPackContext(manifest);
      if (manifestContext !== undefined) {
        return manifestContext;
      }
    }

    const parentPath = this.getFolderPathInProject(parentFolder);

    if (MinecraftUtilities.pathLooksLikeResourcePackName(parentPath)) {
      return FolderContext.resourcePack;
    } else if (MinecraftUtilities.pathLooksLikeDesignPackName(parentPath)) {
      return FolderContext.designPack;
    } else if (MinecraftUtilities.pathLooksLikeSkinPackName(parentPath)) {
      return FolderContext.skinPack;
    } else if (MinecraftUtilities.pathLooksLikePersonaPackName(parentPath)) {
      return FolderContext.persona;
    }

    return FolderContext.behaviorPack;
  }

  /**
   * The kind of pack a manifest's module types say it is, or undefined when they don't decide: "resources"
   * makes a resource pack, "data" or "script" a behavior pack, "skin_pack" a skin pack, and "persona_piece" a
   * persona pack. Creator Tools' own design packs have no such modules.
   */
  static async getManifestPackContext(manifest: IFile): Promise<FolderContext | undefined> {
    if (!manifest.isContentLoaded) {
      await manifest.loadContent();
    }

    const manifestObject = StorageUtilities.getJsonObject(manifest);
    const modules = Array.isArray(manifestObject?.modules) ? manifestObject.modules : [];
    const moduleTypes = new Set<string>(
      modules
        .map((module: { type?: unknown } | null) => (typeof module?.type === "string" ? module.type.toLowerCase() : ""))
        .filter((type: string) => type.length > 0)
    );
    const hasBehaviorModule = moduleTypes.has("data") || moduleTypes.has("script") || moduleTypes.has("javascript");

    if (moduleTypes.has("resources") && !hasBehaviorModule) {
      return FolderContext.resourcePack;
    } else if (hasBehaviorModule && !moduleTypes.has("resources")) {
      return FolderContext.behaviorPack;
    } else if (moduleTypes.has("skin_pack")) {
      return FolderContext.skinPack;
    } else if (moduleTypes.has("persona_piece")) {
      return FolderContext.persona;
    }

    return undefined;
  }

  /**
   * A folder's path inside the project, such as "/behavior_packs/", or for a folder in an archive, its path
   * inside the archive. Unlike fullPath, it never includes the folders above the project.
   */
  private getFolderPathInProject(folder: IFolder): string {
    const folderPath = folder.storageRelativePath;
    const projectFolder = this.#projectFolder;

    if (projectFolder && folder.storage === projectFolder.storage) {
      const projectPath = projectFolder.storageRelativePath;

      if (folderPath.startsWith(projectPath)) {
        return folderPath.substring(projectPath.length - 1);
      }
    }

    return folderPath;
  }

  public getItemByFile(file: IFile) {
    let projectItem = this.getItemByProjectPath(file.storageRelativePath);

    if (projectItem !== undefined) {
      return projectItem;
    }

    return this.getItemByExtendedOrProjectPath(file.extendedPath);
  }

  public getItemByProjectPath(projectPath: string): ProjectItem | undefined {
    return this.#itemsByProjectPath.get(ProjectUtilities.canonicalizeStoragePath(projectPath));
  }

  public getItemByExtendedOrProjectPath(storagePath: string): ProjectItem | undefined {
    let path = ProjectUtilities.canonicalizeStoragePath(storagePath);
    let result = this.#itemsByProjectPath.get(path);

    if (result) {
      return result;
    }

    let nextSlash = path.indexOf("/", 1);

    if (nextSlash > 1) {
      result = this.#itemsByProjectPath.get(path.substring(nextSlash));

      if (result) {
        return result;
      }
    }

    nextSlash = path.indexOf("root/", 1);

    if (nextSlash > 1) {
      nextSlash = path.indexOf("/", nextSlash + 5);

      if (nextSlash > 1) {
        result = this.#itemsByProjectPath.get(path.substring(nextSlash));

        if (result) {
          return result;
        }
      }
    }

    return undefined;
  }

  public ensureItemFromFile(
    file: IFile,
    itemType: ProjectItemType,
    folderContext: FolderContext,
    creationType?: ProjectItemCreationType
  ) {
    if (this.projectFolder) {
      const projectPath = file.getFolderRelativePath(this.projectFolder);

      if (projectPath) {
        return this.ensureItemByProjectPath(
          projectPath,
          ProjectItemStorageType.singleFile,
          file.name,
          itemType,
          folderContext,
          undefined,
          creationType ? creationType : ProjectItemCreationType.normal,
          file
        );
      }
    }

    return undefined;
  }

  public ensureItemByProjectPath(
    projectPath: string,
    storageType: ProjectItemStorageType,
    name: string,
    itemType: ProjectItemType,
    context: FolderContext,
    source?: string,
    creationType?: ProjectItemCreationType,
    file?: IFile,
    tag?: string,
    isInWorld?: boolean
  ) {
    let variantName = undefined;
    let originalPath = projectPath;
    let targetVariantType: ProjectItemVariantType = ProjectItemVariantType.general;
    const projectPathLower = projectPath.toLowerCase();

    if (context === FolderContext.resourcePackSubPack) {
      const indexOfSubpacks = projectPathLower.indexOf("/subpacks/");

      if (indexOfSubpacks >= 0) {
        const nextSlash = projectPath.indexOf("/", indexOfSubpacks + 10);

        if (nextSlash >= 0) {
          targetVariantType = ProjectItemVariantType.subPack;
          variantName = projectPath.substring(indexOfSubpacks + 10, nextSlash);
          projectPath = projectPath.substring(0, indexOfSubpacks) + projectPath.substring(nextSlash);
        }
      }
    } else {
      const staticAssetsPos = projectPathLower.indexOf("/static-assets");
      const packRootPos = projectPathLower.indexOf("_pack/");
      if (staticAssetsPos >= 0 && packRootPos >= 0) {
        const previousSlash = projectPath.lastIndexOf("/", staticAssetsPos - 1);

        if (previousSlash >= 0) {
          let packFolderName = projectPath.substring(previousSlash + 1, staticAssetsPos);

          const lastUnderscore = packFolderName.lastIndexOf("_");
          if (lastUnderscore > 0) {
            const potentialVersionSection = packFolderName.substring(lastUnderscore + 1);

            if (Utilities.isNumericIsh(potentialVersionSection) && potentialVersionSection.indexOf(".") > 0) {
              variantName = potentialVersionSection;
              targetVariantType = ProjectItemVariantType.versionSliceAlt;
              projectPath = projectPath.replace("_" + potentialVersionSection + "/", "/");
            }
          }
        }
      }

      const packsRoot = projectPathLower.indexOf("_packs/");
      if (packsRoot >= 0) {
        const packFolderNameEnd = projectPathLower.indexOf("/", packsRoot + 7);

        if (packFolderNameEnd > 0) {
          const packFolderName = projectPath.substring(packsRoot + 7, packFolderNameEnd);

          const lastUnderscore = packFolderName.lastIndexOf("_");
          if (lastUnderscore > 0) {
            const potentialVersionSection = packFolderName.substring(lastUnderscore + 1);

            if (Utilities.isNumericIsh(potentialVersionSection) && potentialVersionSection.indexOf(".") > 0) {
              variantName = potentialVersionSection;
              targetVariantType = ProjectItemVariantType.versionSlice;

              projectPath = projectPath.replace("_" + potentialVersionSection + "/", "/");
            }
          }
        }
      }

      if (!variantName) {
        for (const variantFolderSeed of vanillaSliceFolderSeeds) {
          let variantSource = projectPathLower.indexOf("/" + variantFolderSeed.toLowerCase() + "_");
          if (variantSource >= 0) {
            let startOfSection = variantSource + variantFolderSeed.length + 2;
            let nextSlash = projectPath.indexOf("/", startOfSection);

            if (nextSlash >= startOfSection) {
              {
                const potentialVersionSection = projectPathLower.substring(startOfSection, nextSlash);

                if (Utilities.isNumericIsh(potentialVersionSection) && potentialVersionSection.indexOf(".") > 0) {
                  variantName = potentialVersionSection;
                  targetVariantType = ProjectItemVariantType.versionSliceAltPacks;

                  projectPath = projectPath.replace("_" + potentialVersionSection + "/", "/");
                }
              }
            }
          }
        }
      }
    }

    let pi = this.getItemByProjectPath(projectPath);

    if (pi !== undefined) {
      // A saved catalog index can lack the world membership its files have (see ensureItemByTag), including when
      // only a version slice of it is left to infer.
      if (isInWorld !== undefined && pi.itemType === ProjectItemType.catalogIndexJs) {
        pi.isInWorld = isInWorld;
      }

      if (variantName) {
        const piv = pi.ensureVariant(variantName);

        piv.projectPath = originalPath;
        piv.variantType = targetVariantType;

        if (!piv.file && file) {
          piv.setFile(file);
        }
      } else {
        if (!pi.defaultFile && file) {
          pi.setFile(file);
        }
      }

      return pi;
    }

    const tags = [];

    if (tag) {
      tags.push(tag);
    }

    pi = this.createItem({
      itemType: itemType,
      variants: {},
      projectPath: projectPath,
      storageType: storageType,
      creationType: creationType,
      source: source,
      tags: tags,
      name: name,
    });

    if (variantName) {
      const piv = pi.ensureVariant(variantName);

      piv.variantType = targetVariantType;
      piv.projectPath = originalPath;

      if (file) {
        piv.setFile(file);
      }
    } else if (file) {
      pi.setFile(file);
    }

    if (isInWorld !== undefined) {
      pi.isInWorld = isInWorld;
    }

    if (pi.itemType === ProjectItemType.unknownJson && itemType !== ProjectItemType.unknownJson) {
      pi.itemType = itemType;
    }

    return pi;
  }

  public getItemByTag(tag: string): ProjectItem | null {
    for (const projectItem of this.#items) {
      if (projectItem.hasTag(tag)) {
        return projectItem;
      }
    }

    return null;
  }

  public hasItemOfType(type: ProjectItemType): boolean {
    for (const projectItem of this.#items) {
      if (projectItem.itemType === type) {
        return true;
      }
    }

    return false;
  }

  public ensureItemByTag(
    tag: string,
    name: string,
    itemType: ProjectItemType,
    storagePath?: string,
    storageType?: ProjectItemStorageType,
    creationType?: ProjectItemCreationType,
    file?: IFile,
    isInWorld?: boolean
  ) {
    let pi = this.getItemByTag(tag);

    if (pi != null) {
      if (isInWorld !== undefined) {
        pi.isInWorld = isInWorld;
      }

      return pi;
    }

    pi = this.createItem({
      itemType: itemType,
      variants: {},
      projectPath: storagePath,
      storageType: storageType,
      creationType: creationType,
      tags: [tag],
      name: name,
    });

    if (file) {
      pi.setFile(file);
    }

    if (isInWorld !== undefined) {
      pi.isInWorld = isInWorld;
    }

    if (pi.itemType === ProjectItemType.unknownJson && itemType !== ProjectItemType.unknownJson) {
      pi.itemType = itemType;
    }

    return pi;
  }

  async ensureWorkingFolderForFile(file: IFile) {
    if (!this.projectFolder) {
      return undefined;
    }

    let relativePath = file.getFolderRelativePath(this.projectFolder);

    if (relativePath === undefined) {
      return undefined;
    }

    relativePath = StorageUtilities.canonicalizePath(relativePath);

    relativePath = StorageUtilities.ensureEndsWithDelimiter(relativePath.replace(/\./gi, "_"));

    const workingFolder = this.projectFolder.ensureFolder(".working");

    return await workingFolder.ensureFolderFromRelativePath(relativePath);
  }

  createItem(initialSettings: IProjectItemData) {
    this.#data.items.push(initialSettings);

    const pi = new ProjectItem(this, initialSettings);

    const path = ProjectUtilities.canonicalizeStoragePath(pi.projectPath);

    if (Utilities.isUsableAsObjectKey(path)) {
      this.#itemsByProjectPath.set(path, pi);
      this.#itemsByType.set(initialSettings.itemType, undefined);

      this.#items.push(pi);
      this.#indevInfoSetNeedsUpdating = true;
      this._onItemAdded.dispatch(this, pi);

      const telemetryProperties: Record<string, any> = {
        [TelemetryProperties.ITEM_TYPE]: initialSettings.itemType,
      };

      if (initialSettings.source) {
        telemetryProperties[TelemetryProperties.TEMPLATE] = initialSettings.source;
      }

      telemetry.trackEvent({
        name: TelemetryEvents.ADD_NEW_PROJECT_ITEM,
        properties: telemetryProperties,
      });
    }

    return pi;
  }

  async loadPreferencesAndFolder() {
    return this.withPackageRead(() => this._loadPreferencesAndFolder());
  }

  private async _loadPreferencesAndFolder() {
    Log.assert(!this.#isDisposed, "PLF");

    if (this.#isLoaded) {
      return;
    }

    if (this.#preferencesFile === null) {
      return;
    }

    if (!this.#preferencesFile.isContentLoaded) {
      await this.#preferencesFile.loadContent(false);
    }

    this.hasInferredFiles = false;
    this.#items = [];
    this.#itemsByProjectPath = new Map();
    this.#data.items = [];

    if (Utilities.isString(this.#preferencesFile.content) && this.#preferencesFile.content != null) {
      try {
        this.#data = JSON.parse(this.#preferencesFile.content as string);
        this.rememberConfiguredVariants();
      } catch (e) {
        Log.debug("Failed to parse project preferences JSON: " + e);
      }
    }

    await this.ensureProjectFolder();

    this.#isLoaded = true;

    this._onLoaded.dispatch(this, this);
  }

  /**
   * Loads just the project preferences file (lightweight - doesn't load project folder).
   * Useful for displaying project metadata in lists without full project initialization.
   */
  async ensurePreferencesLoaded() {
    return this.withPackageRead(() => this._ensurePreferencesLoaded());
  }

  private async _ensurePreferencesLoaded() {
    // once loaded, the in-memory settings are the newest; reading the file again could undo edits not saved yet
    if (this.#preferencesFile === null || this.#isLoaded) {
      return;
    }

    if (!this.#preferencesFile.isContentLoaded) {
      await this.#preferencesFile.loadContent(false);
    }

    if (Utilities.isString(this.#preferencesFile.content) && this.#preferencesFile.content != null) {
      try {
        this.#data = JSON.parse(this.#preferencesFile.content as string);
        this.rememberConfiguredVariants();
      } catch (e) {
        Log.debug("Failed to parse project preferences JSON: " + e);
      }
    }
  }

  async ensureInflated() {
    return this.withPackageRead(() => this._ensureInflated());
  }

  private async _ensureInflated() {
    Log.assert(!this.#isDisposed, "PLINF");

    if (this.#isInflated) {
      return;
    }

    await this.loadPreferencesAndFolder();

    const inferredItemsByProjectPath = this.#itemsByProjectPath;
    this.#items = [];
    this.#itemsByProjectPath = new Map();

    if (this.#data) {
      for (let i = 0; i < this.#data.items.length; i++) {
        const projectItemData = this.#data.items[i];

        let projectItem = new ProjectItem(this, projectItemData);
        const path = ProjectUtilities.canonicalizeStoragePath(projectItem.projectPath);

        if (Utilities.isUsableAsObjectKey(path)) {
          // Preference loading and cabinet unload clear stale items; any current inference already has the
          // correct file/folder/variant bindings, including external accessories outside the project root.
          projectItem = inferredItemsByProjectPath.get(path) ?? projectItem;
          this.#itemsByProjectPath.set(path, projectItem);
          this.#itemsByType.set(projectItem.itemType, undefined);

          this.#items.push(projectItem);

          this._onItemAdded.dispatch(this, projectItem);
        }
      }
    }

    this._onInflated.dispatch(this, this);

    this.initializeWorldSettings();
    this.ensureDefaultWorldName();

    this.#isInflated = true;

    // Freshly loaded content is, by definition, not user-modified yet. Any file-update
    // events that fired while subscriptions were being wired up during load/inflate
    // (e.g., default-item generation, auto-migrations, template population) represent
    // the loaded state, not user edits. Clear the change tracker so dirty/change
    // indicators only light up in response to actual user actions after load.
    this.changedFilesSinceLastSaved = {};
  }

  async deletePreferencesFile() {
    if (this.#preferencesFile) {
      await this.#preferencesFile.deleteThisFile();
    }
  }

  async deleteThisProject() {
    await this.deletePreferencesFile();

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.projectFolder) {
      await this.#projectFolder?.deleteThisFolder();
    }
  }

  async saveToFile() {
    return this.withPackageRead(() => this._saveToFile());
  }

  private async _saveToFile() {
    Log.assert(!this.#isDisposed, "PSF");

    if (this.#preferencesFile === null) {
      return;
    }

    const configuredVariants = this.copyVariantData(this.#data.variants ?? {});
    const isChanged = this.#preferencesFile.setObjectContentIfSemanticallyDifferent(
      this.#data,
      FileUpdateType.versionlessEdit
    );

    // Also saved when an earlier save failed: browser storage leaves the file unsaved if its
    // content wasn't written, and its folder's listing pending if the listing wasn't.
    const isListingPending =
      (this.#preferencesFile.parentFolder as { _listingNeedsSave?: boolean })._listingNeedsSave === true;

    if (isChanged || this.#preferencesFile.needsSave || isListingPending) {
      await this.#preferencesFile.saveContent();
    }
    this.#configuredVariants = configuredVariants;
  }

  /**
   * Updates the project's preview image from available pack icons or textures.
   * Priority: (1) behavior pack icon, (2) resource pack icon, (3) skin pack icon, (4) any texture
   */
  async updatePreviewImageIfNeeded(): Promise<boolean> {
    // Skip if we already have a preview image
    if (this.#data.previewImageBase64) {
      return false;
    }

    // Ensure folder structure is loaded so we have access to all items
    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    // Try to find a suitable preview image in priority order
    let imageFile: IFile | undefined;

    // 1. Look for pack icon images (behavior pack, resource pack, skin pack icons)
    const packIconItems = this.getItemsByType(ProjectItemType.packIconImage);
    for (const iconItem of packIconItems) {
      if (!iconItem.isContentLoaded) {
        await iconItem.loadContent();
      }
      if (iconItem.primaryFile && iconItem.primaryFile.content) {
        // Prefer behavior pack icons first (check if in behavior_packs folder)
        const path = iconItem.projectPath?.toLowerCase() || "";
        if (path.includes("behavior_pack") || path.includes("bp")) {
          imageFile = iconItem.primaryFile;
          break;
        }
      }
    }

    // 2. If no behavior pack icon, try resource pack icon
    if (!imageFile) {
      for (const iconItem of packIconItems) {
        if (iconItem.primaryFile && iconItem.primaryFile.content) {
          const path = iconItem.projectPath?.toLowerCase() || "";
          if (path.includes("resource_pack") || path.includes("rp")) {
            imageFile = iconItem.primaryFile;
            break;
          }
        }
      }
    }

    // 3. If no resource pack icon, try skin pack icon
    if (!imageFile) {
      for (const iconItem of packIconItems) {
        if (iconItem.primaryFile && iconItem.primaryFile.content) {
          const path = iconItem.projectPath?.toLowerCase() || "";
          if (path.includes("skin_pack") || path.includes("skin")) {
            imageFile = iconItem.primaryFile;
            break;
          }
        }
      }
    }

    // 4. If still no icon, use any pack icon we found
    if (!imageFile) {
      for (const iconItem of packIconItems) {
        if (iconItem.primaryFile && iconItem.primaryFile.content) {
          imageFile = iconItem.primaryFile;
          break;
        }
      }
    }

    // 5. If no pack icons at all, try to find any texture image
    if (!imageFile) {
      const textureItems = this.getItemsByType(ProjectItemType.texture);
      for (const textureItem of textureItems) {
        // Skip very large textures or non-PNG files
        if (!textureItem.primaryFile?.name.toLowerCase().endsWith(".png")) {
          continue;
        }
        if (!textureItem.isContentLoaded) {
          await textureItem.loadContent();
        }
        if (textureItem.primaryFile && textureItem.primaryFile.content) {
          // Only use reasonably sized textures (under 256KB) to avoid huge base64 strings
          if (textureItem.primaryFile.content.length < 256 * 1024) {
            imageFile = textureItem.primaryFile;
            break;
          }
        }
      }
    }

    // Convert the image to base64 if we found one
    if (imageFile && imageFile.content) {
      const content = imageFile.content;
      if (content instanceof Uint8Array) {
        this.#data.previewImageBase64 = Utilities.uint8ArrayToBase64(content);
        return true;
      } else if (typeof content === "string") {
        // If content is already a string, it might already be base64 or we skip it
        // For PNG files, binary content should always be Uint8Array after loading
        return false;
      }
    }

    return false;
  }

  private _handleDeployUpdated(message: string) {
    this.#creatorTools.notifyStatusUpdate(message);
  }

  async save(force?: boolean, context: IProjectSaveContext = {}) {
    return this.withPackageRead(() => this._save(force, context));
  }

  private async _save(force: boolean | undefined, context: IProjectSaveContext) {
    Log.assert(!this.#isDisposed, "PSFA");

    if (this.#readOnlySafety) {
      throw new Error(
        this.#readOnlyReason
          ? `Can't save project '${this.name}': ${this.#readOnlyReason}`
          : "Attempting to save project in read-only mode."
      );
    }

    if (!this.#isRunningSaveParticipants) {
      this.#isRunningSaveParticipants = true;

      try {
        for (const participant of this.#saveParticipants.slice()) {
          try {
            await participant(context);
          } catch (e) {
            Log.error("A save participant of project '" + this.name + "' failed; saving without it: " + e);
          }
        }
      } finally {
        this.#isRunningSaveParticipants = false;
      }
    }

    await this.ensureProjectFolder();

    // Update preview image from pack icons/textures if not already set
    await this.updatePreviewImageIfNeeded();

    // An item that can't be saved doesn't stop the rest from saving; the first failure is thrown
    // once everything else, including the project's own file, has been saved.
    const errors: unknown[] = [];

    // save all things inside of file containers first, then non container files
    for (const inFileContainer of [true, false]) {
      for (let i = 0; i < this.#items.length; i++) {
        const projectItem = this.#items[i];

        if ((projectItem.needsSave || force) && projectItem.isInFileContainer === inFileContainer) {
          try {
            await projectItem.prepareToSave();

            this.updateContentsModified();

            await projectItem.saveContent();
          } catch (e) {
            errors.push(e);
          }
        }
      }
    }

    const failuresBeforeSave = this.#itemListSaveFailures;

    try {
      await this.saveToFile();

      if (this.#itemListSaveFailures === failuresBeforeSave) {
        this.#isItemListSaveFailed = false;
      }
    } catch (e) {
      errors.push(e);
    }

    // Changes made from here on are recorded afresh. Until the save finishes, the ones it's saving
    // still count as unsaved, so leaving the page warns; if it fails, they're recorded again.
    const changedBeforeSave = this.changedFilesSinceLastSaved;
    this.changedFilesSinceLastSaved = {};
    this.#changesBeingSaved.add(changedBeforeSave);

    try {
      if (this.projectFolder) {
        // we should have saved everything with individual project saves, but we should also allow folders to save their state.
        try {
          await this.projectFolder.saveAll();
        } catch (e) {
          errors.push(e);
        }
      }

      if (errors.length > 0) {
        this.changedFilesSinceLastSaved = { ...changedBeforeSave, ...this.changedFilesSinceLastSaved };
        throw errors[0];
      }
    } finally {
      this.#changesBeingSaved.delete(changedBeforeSave);
    }

    if (
      this.autoDeploymentMode === ProjectAutoDeploymentMode.deployOnSave &&
      this.#creatorTools.deploymentStorage !== null &&
      this.#creatorTools.activeMinecraft
    ) {
      await this.#creatorTools.activeMinecraft.syncWithDeployment();
    }

    this._onSaved.dispatch(this, this);

    if (this.#creatorTools.activeOperations.length === 0) {
      await this.#creatorTools.notifyStatusUpdate("Save complete");
    }
  }

  async autoCompleteProject() {
    await this.ensureScriptInDestination();
    await this.ensureCatalogIndex();
    await this.ensureAutogeneratedBehaviorPackManifest();
  }

  updateProjectItemsFromContent() {
    this.#itemsByProjectPath = new Map();

    for (const projectItem of this.items) {
      if (projectItem && projectItem.projectPath) {
        projectItem.updateProjectPath();

        this.#itemsByProjectPath.set(ProjectUtilities.canonicalizeStoragePath(projectItem.projectPath), projectItem);
      }
    }
  }

  setProjectFolder(newFolder: IFolder) {
    if (this.#projectFolder !== newFolder) {
      this._unapplyFromProjectFolder();
      this._unsubscribeFromContainerStorages();

      this.#projectFolder = newFolder;
      this.#folderStructureLoaded = false;
      this._applyToProjectFolder();
    }

    this.#isProjectFolderEnsured = true;
  }

  async attemptToLoadPreferences() {
    if (!this.#preferencesFile && this.#projectFolder) {
      const file = await this.#projectFolder.getFileFromRelativePath("/.mct/prefs.mctp.json");

      if (file && (await file.exists())) {
        this.#preferencesFile = file;

        await this.loadPreferencesAndFolder();
      }
    }
  }

  /**
   * Stops this project listening to its folder's storage (and any container storages it subscribed to) without
   * disposing the folder tree, so a shared storage can outlive a project that is being thrown away.
   */
  detachFromProjectFolder() {
    this._unapplyFromProjectFolder();
    this._unsubscribeFromContainerStorages();
  }

  /**
   * Releases the content-update listeners added to nested container storages (.mcpack, .zip, ...) during
   * inference. Call whenever this project stops owning its folder tree, so old containers can't keep
   * delivering updates into a reloaded or re-rooted project.
   */
  private _unsubscribeFromContainerStorages() {
    for (const containerStorage of this.#subscribedContainerStorages) {
      containerStorage.onFileContentsUpdated.unsubscribe(this._handleProjectFileContentsUpdated);
    }
    this.#subscribedContainerStorages.clear();
  }

  _unapplyFromProjectFolder() {
    if (this.#projectFolder) {
      this.#projectFolder.storage.onFileContentsUpdated.unsubscribe(this._handleProjectFileContentsUpdated);
      this.#projectFolder.storage.onFileAdded.unsubscribe(this._handleProjectFileAdded);
      this.#projectFolder.storage.onFileRemoved.unsubscribe(this._handleProjectFileRemoved);
      this.#projectFolder.onChildFolderMoved.unsubscribe(this._handleProjectFolderMoved);
    }

    // Clear any pending debounce timer
    if (this.#externalChangeDebounceTimer) {
      clearTimeout(this.#externalChangeDebounceTimer);
      this.#externalChangeDebounceTimer = null;
    }
    this.#pendingExternalAdds.clear();
    this.#pendingExternalRemoves.clear();
  }

  _applyToProjectFolder() {
    if (this.#projectFolder) {
      this.#projectFolder.storage.readOnly = this.#readOnlySafety;
      this.#projectFolder.storage.readOnlyReason = this.#readOnlyReason;

      this.#projectFolder.storage.onFileContentsUpdated.subscribe(this._handleProjectFileContentsUpdated);
      this.#projectFolder.storage.onFileAdded.subscribe(this._handleProjectFileAdded);
      this.#projectFolder.storage.onFileRemoved.subscribe(this._handleProjectFileRemoved);
      this.#projectFolder.onChildFolderMoved.subscribe(this._handleProjectFolderMoved);
    }
  }

  /**
   * Makes storage the project reads besides its own folder, such as the folder that holds its package and
   * accessory files, read-only when the project is read-only for a reason (a command-line dry run).
   */
  _applyReadOnlyReasonTo(storage: IStorage) {
    if (this.#readOnlySafety && this.#readOnlyReason) {
      storage.readOnly = true;
      storage.readOnlyReason = this.#readOnlyReason;
    }
  }

  /**
   * Creates the project folder when it's missing. A project that is read-only for a reason (a command-line dry
   * run) leaves a missing folder missing instead: the folder at the project's local path, such as a missing -o
   * that the real run creates first, or an intentionally new saved project. The folder then loads as empty,
   * as it would once created. Failed package inputs never reach this step.
   */
  async _ensureProjectFolderExists(folder: IFolder): Promise<boolean> {
    if (this.#readOnlySafety && this.#readOnlyReason && !(await folder.exists())) {
      return true;
    }

    return await folder.ensureExists();
  }

  async ensureProjectFolder(force?: boolean): Promise<IFolder> {
    if (
      force &&
      this.localFilePath !== undefined &&
      this.localFolderPath === undefined &&
      this.mainDeployFolderPath === undefined
    ) {
      return this.withPackageReload(() => this._ensureProjectFolder(true));
    }
    return this.withPackageRead(() => this._ensureProjectFolder(force));
  }

  private async _ensureProjectFolder(force?: boolean): Promise<IFolder> {
    if (!force && this.#projectFolder !== null && this.#isProjectFolderEnsured) {
      return this.#projectFolder;
    }

    if (
      this.#data.localFolderPath !== undefined &&
      this.#creatorTools.ensureLocalFolder !== undefined &&
      this.#creatorTools.localFolderExists !== undefined
    ) {
      const folderExists = await this.#creatorTools.localFolderExists(this.#data.localFolderPath);

      if (folderExists) {
        const folder = this.#creatorTools.ensureLocalFolder(this.#data.localFolderPath);

        if (folder !== this.#projectFolder) {
          this._unapplyFromProjectFolder();

          this.#projectFolder = folder;
          this.#folderStructureLoaded = false;

          // Apply read-only settings before creating the folder, so a dry run doesn't create it.
          this._applyToProjectFolder();

          await this._ensureProjectFolderExists(folder);
        }
      } else if (this.#readOnlySafety && this.#readOnlyReason) {
        // A dry run creates no folders, so the project's folder may not exist yet, as with a missing -o, which the
        // real run creates before it works on it. Use that folder, empty and not created. Never fall back to a
        // saved project with the same name, so a dry run doesn't read it in place of the requested folder.
        const folder = this.#creatorTools.ensureLocalFolder(this.#data.localFolderPath);

        if (folder !== this.#projectFolder) {
          this._unapplyFromProjectFolder();

          this.#projectFolder = folder;
          this.#folderStructureLoaded = false;

          this._applyToProjectFolder();
        }
      } else {
        const folder = this.#creatorTools.projectsStorage.rootFolder.ensureFolder(
          StorageUtilities.convertFolderPlaceholders(ProjectUtilities.canonicalizeStoragePath(this.storageName))
        );

        if (folder !== this.#projectFolder) {
          this._unapplyFromProjectFolder();

          this.#projectFolder = folder;
          this.#folderStructureLoaded = false;

          this._applyToProjectFolder();

          await this._ensureProjectFolderExists(folder);
          Log.debug(
            "Using project storage root folder as a backup because local folder path " +
              this.#data.localFolderPath +
              " could not be found: " +
              this.#projectFolder.fullPath
          );
        }

        this.#errorState = ProjectErrorState.projectFolderOrFileDoesNotExist;
      }
    } else if (
      this.#data.mainDeployFolderPath !== undefined &&
      this.#creatorTools.ensureLocalFolder !== undefined &&
      this.#creatorTools.localFolderExists !== undefined
    ) {
      const folder = this.#creatorTools.projectsStorage.rootFolder.ensureFolder(
        ProjectUtilities.canonicalizeStoragePath(this.storageName)
      );

      if (folder !== this.#projectFolder) {
        this._unapplyFromProjectFolder();

        this.#projectFolder = folder;
        this.#folderStructureLoaded = false;

        // Apply read-only settings before creating the folder, so a dry run doesn't create it.
        this._applyToProjectFolder();

        await this._ensureProjectFolderExists(folder);
      }

      const deployFolderExists = await this.#creatorTools.localFolderExists(this.#data.mainDeployFolderPath);

      if (deployFolderExists) {
        const folder = this.#creatorTools.ensureLocalFolder(this.#data.mainDeployFolderPath);

        if (folder !== this.#mainDeployFolder) {
          this.#mainDeployFolder = folder;

          this.#mainDeploySync = new ProjectDeploySync(this, folder);

          await this.#mainDeploySync.fullIngestIntoProject();
        }
      }
    } else if (
      this.#data.mainDeployFolderPath !== undefined &&
      this.#creatorTools.isDeployingToMinecraft &&
      this.#creatorTools.deploymentStorage
    ) {
      const folder = this.#creatorTools.projectsStorage.rootFolder.ensureFolder(
        ProjectUtilities.canonicalizeStoragePath(this.storageName)
      );

      if (folder !== this.#projectFolder) {
        this._unapplyFromProjectFolder();

        this.#projectFolder = folder;
        this.#folderStructureLoaded = false;

        // Apply read-only settings before creating the folder, so a dry run doesn't create it.
        this._applyToProjectFolder();

        await this._ensureProjectFolderExists(folder);
      }

      const deployFolder = await this.#creatorTools.defaultDeploymentStorage.ensureFolderFromStorageRelativePath(
        this.#data.mainDeployFolderPath
      );

      const deployFolderExists = await deployFolder.exists();

      if (deployFolderExists) {
        if (deployFolder !== this.#mainDeployFolder) {
          this.#mainDeployFolder = folder;
          this.#mainDeploySync = new ProjectDeploySync(this, deployFolder);

          await this.#mainDeploySync.fullIngestIntoProject();
        }
      }
    } else if (this.#data.localFilePath !== undefined) {
      if (
        !this.#creatorTools.ensureLocalFolder ||
        !this.#creatorTools.localFileExists ||
        !this.#creatorTools.localFolderExists
      ) {
        this.rejectPackageLoad(this.#data.localFilePath, "Local package access is not available in this environment.");
      }

      const folderPath = StorageUtilities.getFolderPath(this.#data.localFilePath);
      const fileName = StorageUtilities.getLeafName(this.#data.localFilePath);

      if (!fileName || fileName.length < 2 || !folderPath || folderPath.length < 2) {
        this.rejectPackageLoad(this.#data.localFilePath, "The file path is invalid.");
      }

      const containingFolder = this.#creatorTools.ensureLocalFolder(folderPath);

      this._applyReadOnlyReasonTo(containingFolder.storage);

      const file = containingFolder.ensureFile(fileName);

      const fileExists = await file.exists();

      if (fileExists) {
        this.#projectCabinetFile = file;

        await this._ensureProjectFolderFromCabinet(force);

        if (this.#accessoryFilePaths && this.#projectFolder) {
          for (let i = 0; i < this.#accessoryFilePaths.length; i++) {
            if (
              (this.#accessoryFilePaths[i].startsWith("\\") || this.#accessoryFilePaths[i].indexOf(":") >= 0) &&
              this.creatorTools.localFileExists &&
              this.creatorTools.ensureLocalFolder
            ) {
              if (StorageUtilities.isUsableFile(this.#accessoryFilePaths[i])) {
                const exists = await this.creatorTools.localFileExists(this.#accessoryFilePaths[i]);

                if (exists) {
                  const folder = this.creatorTools.ensureLocalFolder(
                    StorageUtilities.getFolderPath(this.#accessoryFilePaths[i])
                  );

                  if (folder) {
                    folder.storage.readOnly = true;
                    this._applyReadOnlyReasonTo(folder.storage);

                    const fileName = StorageUtilities.getLeafName(this.#accessoryFilePaths[i]);
                    await folder.load();
                    const file = folder.files[fileName];

                    if (file && (await file.exists())) {
                      if (this.#accessoryFoldersForFilePaths === null) {
                        this.#accessoryFoldersForFilePaths = [];
                      }
                      this.#accessoryFoldersForFilePaths.push(file.parentFolder);
                      this._inferProjectItemFromFile(file, file.parentFolder, file.storageRelativePath);
                    }
                  }
                }
              }
            } else {
              const addFile = containingFolder.ensureFile(this.#accessoryFilePaths[i]);

              const additionalFileExists = await addFile.exists();
              if (additionalFileExists) {
                let isChildOfExistingFolder = false;

                if (this.#accessoryFoldersForFilePaths === null) {
                  this.#accessoryFoldersForFilePaths = [];
                }

                for (let j = 0; j < this.#accessoryFoldersForFilePaths.length; j++) {
                  let addFileStoragePath = addFile.getFolderRelativePath(this.#accessoryFoldersForFilePaths[j]);

                  if (addFileStoragePath) {
                    isChildOfExistingFolder = true;
                    this._inferProjectItemFromFile(addFile, this.#accessoryFoldersForFilePaths[j], addFileStoragePath);
                  }
                }

                if (!isChildOfExistingFolder) {
                  if (addFile.parentFolder) {
                    let addFileStoragePath = addFile.getFolderRelativePath(addFile.parentFolder);
                    if (addFileStoragePath) {
                      this.#accessoryFoldersForFilePaths.push(addFile.parentFolder);
                      this._inferProjectItemFromFile(addFile, addFile.parentFolder, addFileStoragePath);
                    }
                  }
                }
              }
            }
          }
        }
      }

      if (!fileExists || !this.#projectFolder) {
        this.rejectPackageLoad(
          this.#data.localFilePath,
          "The file does not exist.",
          ProjectErrorState.projectFolderOrFileDoesNotExist
        );
      }
    } else if (this.#useProjectNameInProjectStorage) {
      const folder = this.#creatorTools.projectsStorage.rootFolder.ensureFolder(this.storageName);

      if (folder !== this.#projectFolder) {
        this._unapplyFromProjectFolder();

        this.#projectFolder = folder;
        this.#folderStructureLoaded = false;

        this._applyToProjectFolder();
      }
    } else {
      // Log.debug("Using project storage root folder subfolder: " + this.#data.dataStorageRelativePath);

      const folder = await this.#creatorTools.projectsStorage.ensureFolderFromStorageRelativePath(
        this.#data.dataStorageRelativePath
      );

      if (folder !== this.#projectFolder) {
        this._unapplyFromProjectFolder();

        this.#projectFolder = folder;
        this.#folderStructureLoaded = false;

        this._applyToProjectFolder();
      }
    }

    const result = await this._ensureProjectFolderExists(this.#projectFolder);

    this.#isProjectFolderEnsured = result;

    return this.#projectFolder;
  }

  async _inferProjectItemFromFile(file: IFile, folder: IFolder, fileStoragePath: string) {
    const fileName = StorageUtilities.canonicalizeName(file.name);

    if (fileName.endsWith(".data.json")) {
      this.ensureItemByProjectPath(
        fileStoragePath,
        ProjectItemStorageType.singleFile,
        file.name,
        ProjectItemType.projectSummaryMetadata,
        FolderContext.metaData,
        undefined,
        ProjectItemCreationType.normal,
        file
      );
    } else if (fileName.endsWith(".tags.json")) {
      this.ensureItemByProjectPath(
        fileStoragePath,
        ProjectItemStorageType.singleFile,
        file.name,
        ProjectItemType.tagsMetadata,
        FolderContext.metaData,
        undefined,
        ProjectItemCreationType.normal,
        file
      );
    }
  }

  _handleProjectFolderMoved(folder: IFolder, folderMove: IFolderMove) {
    // refresh project paths from files/folders where possible
    this.updateProjectItemsFromContent();

    if (folderMove.previousStoragePath && this.#projectFolder) {
      const newProjectPath = folderMove.folder.getFolderRelativePath(this.#projectFolder);

      if (newProjectPath) {
        const storageRelativeComponent = this.#projectFolder.fullPath.substring(
          0,
          folderMove.folder.fullPath.length - newProjectPath.length + 1
        );

        let previousPath = folderMove.previousStoragePath;

        if (previousPath.startsWith(storageRelativeComponent)) {
          previousPath = previousPath.substring(storageRelativeComponent.length);
        }

        this.#isRekeyingMovedFolder = true;

        try {
          for (const item of this.items) {
            if (item && item.projectPath && item.projectPath.startsWith(previousPath)) {
              item.projectPath = newProjectPath + item.projectPath.substring(previousPath.length);
            }

            // A variant finds its file by its own path, which can be in the moved folder too.
            const variants = item?.itemData.variants ?? {};

            for (const label in variants) {
              const variantPath = variants[label]?.projectPath;

              if (variantPath && variantPath.startsWith(previousPath)) {
                variants[label].projectPath = newProjectPath + variantPath.substring(previousPath.length);
              }
            }
          }
        } finally {
          this.#isRekeyingMovedFolder = false;
        }

        // A key a moved item left may belong to an item whose path differs only in case, which the
        // index couldn't hold too.
        for (const item of this.#items) {
          const key = ProjectUtilities.canonicalizeStoragePath(item.projectPath);

          if (Utilities.isUsableAsObjectKey(key) && !this.#itemsByProjectPath.has(key)) {
            this.#itemsByProjectPath.set(key, item);
          }
        }
      }
    }

    this.persistItemList().catch((e) =>
      Log.debug("Could not save the item list of '" + this.name + "' after a folder move: " + e)
    );
  }

  /**
   * Saves the item list right away, after storage has already saved a move or delete of an item's
   * file or folder. Otherwise reopening the project before its next save would bring back items
   * for the old paths. Throws if the save fails; the next project save tries again.
   */
  async persistItemList() {
    if (this.#readOnlySafety || this.#isDisposed) {
      return;
    }

    this.#itemListSavesInProgress++;
    const failuresBeforeSave = this.#itemListSaveFailures;

    try {
      await this.saveToFile();

      if (this.#itemListSaveFailures === failuresBeforeSave) {
        this.#isItemListSaveFailed = false;
      }
    } catch (e) {
      this.#itemListSaveFailures++;
      this.#isItemListSaveFailed = true;
      throw e;
    } finally {
      this.#itemListSavesInProgress--;
    }
  }

  /** persistItemList(), saying what already happened to the file if the item list can't be saved. */
  async persistItemListAfter(change: "renamed" | "deleted") {
    try {
      await this.persistItemList();
    } catch (e) {
      throw new Error(
        "The file was " +
          change +
          ", but the project's item list couldn't be saved: " +
          (e instanceof Error ? e.message : String(e))
      );
    }
  }

  async _handleProjectFileContentsUpdated(storage: IStorage, fileUpdate: IFileUpdateEvent) {
    if (!this.#projectFolder) {
      return;
    }

    let rootRelativePath = fileUpdate.file.storageRelativePath;
    this.#indevInfoSetNeedsUpdating = true;

    if (
      this.#projectFolder.storageRelativePath.length > 0 &&
      rootRelativePath.startsWith(this.#projectFolder.storageRelativePath)
    ) {
      rootRelativePath = rootRelativePath.substring(this.#projectFolder.storageRelativePath.length - 1);
    }

    let storagePath = ProjectUtilities.canonicalizeStoragePath(rootRelativePath);

    if (storage.containerFile && this.projectFolder) {
      storagePath = storage.containerFile.getFolderRelativePath(this.projectFolder) + "#" + storagePath;
    }

    if (Utilities.isUsableAsObjectKey(storagePath)) {
      if (!this.changedFilesSinceLastSaved[storagePath]) {
        this.changedFilesSinceLastSaved[storagePath] = fileUpdate.file;

        this._onNeedsSaveChanged.dispatch(this, this);
      }

      const item = this.#itemsByProjectPath.get(storagePath);
      if (item) {
        if (
          fileUpdate.updateType === FileUpdateType.versionRestorationRetainCurrent ||
          fileUpdate.updateType === FileUpdateType.versionRestoration ||
          fileUpdate.updateType === FileUpdateType.externalChange ||
          // Code-editor edits (Monaco / JSON / function / Molang editors) must also
          // invalidate the file's manager. Without this, switching from Raw view to
          // Focused / Full view re-mounts the form editor which then calls
          // `manager.persist()` with its *stale* in-memory definition (loaded before
          // the user's Monaco edit), silently overwriting the user's edits in
          // `file.content`. Code editors publish a sourceId starting with their
          // editor class name (e.g. "JSONEditor|<path>"), so we can recognize them
          // here and trigger the same invalidation the externalChange path does.
          // The corresponding form-editor / manager save paths set no sourceId, so
          // the check is asymmetric on purpose.
          (fileUpdate.updateType === FileUpdateType.regularEdit &&
            typeof fileUpdate.sourceId === "string" &&
            /^[A-Z][A-Za-z]*Editor\|/.test(fileUpdate.sourceId))
        ) {
          item.invalidateContentProcessedState();
        }

        this.notifyProjectItemContentChanged(item, fileUpdate);
      }
    }
  }

  /**
   * Handles a file being added externally (e.g., by MCP saving a new model).
   * Uses debouncing to batch multiple rapid additions into a single re-inference pass.
   */
  async _handleProjectFileAdded(storage: IStorage, file: IFile) {
    if (!this.#projectFolder || this.#isDisposed) {
      return;
    }

    const storagePath = ProjectUtilities.canonicalizeStoragePath(file.storageRelativePath);

    // Add to pending set
    this.#pendingExternalAdds.add(storagePath);

    // If this path was pending removal, cancel the removal (quick delete+recreate)
    this.#pendingExternalRemoves.delete(storagePath);

    // Reset the debounce timer
    this._scheduleExternalChangeFlush();
  }

  /**
   * Handles a file being removed externally.
   * Uses debouncing to batch multiple rapid removals into a single cleanup pass.
   */
  async _handleProjectFileRemoved(storage: IStorage, filePath: string) {
    if (!this.#projectFolder || this.#isDisposed) {
      return;
    }

    // Convert the full path to a storage-relative path
    let relativePath = filePath;
    if (this.#projectFolder.storage.rootFolder.fullPath) {
      const rootPath = this.#projectFolder.storage.rootFolder.fullPath;
      if (filePath.startsWith(rootPath)) {
        relativePath = filePath.substring(rootPath.length);
      }
    }

    const storagePath = ProjectUtilities.canonicalizeStoragePath(relativePath);

    // If this path was pending addition, just remove from pending adds (never existed in project)
    if (this.#pendingExternalAdds.has(storagePath)) {
      this.#pendingExternalAdds.delete(storagePath);
      return;
    }

    // Add to pending removals
    this.#pendingExternalRemoves.add(storagePath);

    // Reset the debounce timer
    this._scheduleExternalChangeFlush();
  }

  /**
   * Schedules the debounced flush of external file changes.
   */
  private _scheduleExternalChangeFlush() {
    if (this.#externalChangeDebounceTimer) {
      clearTimeout(this.#externalChangeDebounceTimer);
    }

    this.#externalChangeDebounceTimer = setTimeout(() => {
      this._flushExternalChanges();
    }, Project.EXTERNAL_CHANGE_DEBOUNCE_MS);
  }

  /**
   * Processes all pending external file additions and removals.
   * Called after the debounce timer expires.
   */
  async _flushExternalChanges() {
    if (this.#isDisposed || !this.#projectFolder) {
      return;
    }

    this.#externalChangeDebounceTimer = null;

    const addedPaths = Array.from(this.#pendingExternalAdds);
    const removedPaths = Array.from(this.#pendingExternalRemoves);

    this.#pendingExternalAdds.clear();
    this.#pendingExternalRemoves.clear();

    // Handle removals first - find and remove corresponding ProjectItems
    for (const removedPath of removedPaths) {
      const item = this.#itemsByProjectPath.get(removedPath);
      if (item) {
        // Remove the item from the project
        const index = this.#items.indexOf(item);
        if (index >= 0) {
          this.#items.splice(index, 1);
        }
        this.#itemsByProjectPath.delete(removedPath);

        // Notify listeners
        this._onItemRemoved.dispatch(this, item);
      }
    }

    // Handle additions - re-infer project items from files
    // Only if there were additions (don't re-scan if only removals)
    if (addedPaths.length > 0) {
      const itemCountBefore = this.#items.length;

      // Re-infer project items from the root folder.
      // Use force=true so that already-loaded folders are re-scanned from disk,
      // picking up files created externally (e.g., by MCP tools or other processes).
      await this.inferProjectItemsFromFilesRootFolder(true);

      // Find the newly created items and notify listeners
      let matchedCount = 0;
      for (const addedPath of addedPaths) {
        const item = this.#itemsByProjectPath.get(addedPath);
        if (item) {
          this._onItemAdded.dispatch(this, item);
          matchedCount++;
        }
      }

      // If inference added items but path-based lookup didn't find them
      // (e.g., due to path format differences), dispatch a generic property
      // change to ensure the UI still refreshes.
      if (matchedCount === 0 && this.#items.length > itemCountBefore) {
        this._onPropertyChanged.dispatch(this, "items");
      }
    }

    // Mark info set as needing update
    this.#indevInfoSetNeedsUpdating = true;
  }

  async ensureDistFolder(): Promise<IFolder> {
    if (this.#distBuildFolder) {
      return this.#distBuildFolder;
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      throw new Error("Unexpectedly could not create project folder");
    }

    if (this.#distBuildFolder === null) {
      this.#distBuildFolder = this.#projectFolder.ensureFolder("dist");
      await this.#distBuildFolder.ensureExists();
    }

    return this.#distBuildFolder;
  }

  async ensureDistBuildScriptsFolder(): Promise<IFolder> {
    if (this.#distBuildScriptsFolder) {
      return this.#distBuildScriptsFolder;
    }

    await this.ensureDistFolder();

    if (this.#distBuildFolder === undefined || this.#distBuildFolder === null) {
      throw new Error("Unexpectedly could not create dist folder");
    }

    if (this.#distBuildScriptsFolder === null) {
      this.#distBuildScriptsFolder = this.#distBuildFolder.ensureFolder("scripts");
      await this.#distBuildScriptsFolder.ensureExists();
    }

    return this.#distBuildScriptsFolder;
  }

  getLibFolder(): IFolder | null {
    if (this.#libFolder) {
      return this.#libFolder;
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      return null;
    }

    if (this.#libFolder === null) {
      this.#libFolder = this.#projectFolder.ensureFolder("lib");
    }

    return this.#libFolder;
  }

  getDistBuildFolder(): IFolder | null {
    if (this.#distBuildFolder) {
      return this.#distBuildFolder;
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      return null;
    }

    if (this.#distBuildFolder === null) {
      this.#distBuildFolder = this.#projectFolder.ensureFolder("dist");
    }

    return this.#distBuildFolder;
  }

  async ensureLibFolder(): Promise<IFolder> {
    if (this.#libFolder) {
      return this.#libFolder;
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      throw new Error("Unexpectedly could not create project folder");
    }

    if (this.#libFolder === null) {
      this.#libFolder = this.#projectFolder.ensureFolder("lib");
      await this.#libFolder.ensureExists();
    }

    return this.#libFolder;
  }

  getLibScriptsFolder(): IFolder | null {
    if (this.#libScriptsFolder) {
      return this.#libScriptsFolder;
    }

    const libFolder = this.getLibFolder();

    if (libFolder) {
      this.#libScriptsFolder = libFolder.ensureFolder("scripts");
    }

    return this.#libScriptsFolder;
  }

  getDistBuildScriptsFolder(): IFolder | null {
    if (this.#distBuildScriptsFolder) {
      return this.#distBuildScriptsFolder;
    }

    const distFolder = this.getDistBuildFolder();

    if (distFolder) {
      this.#distBuildScriptsFolder = distFolder.ensureFolder("scripts");
    }

    return this.#distBuildScriptsFolder;
  }

  async ensureLibScriptsFolder(): Promise<IFolder> {
    if (this.#libScriptsFolder) {
      return this.#libScriptsFolder;
    }

    await this.ensureLibFolder();

    if (this.#libFolder === undefined || this.#libFolder === null) {
      throw new Error("Unexpectedly could not create dist folder");
    }

    if (this.#libScriptsFolder === null) {
      this.#libScriptsFolder = this.#libFolder.ensureFolder("scripts");
      await this.#libScriptsFolder.ensureExists();
    }

    return this.#libScriptsFolder;
  }

  async ensureDocsFolder(): Promise<IFolder> {
    if (this.docsContainer !== null) {
      return this.docsContainer;
    }

    const rootFolder = await this.ensureProjectFolder();

    this.docsContainer = rootFolder.ensureFolder("docs");

    return this.docsContainer;
  }

  async ensureDefaultScriptsFolder(): Promise<IFolder> {
    if (this.#defaultScriptsFolder !== null) {
      return this.#defaultScriptsFolder;
    }

    for (let i = 0; i < this.items.length; i++) {
      const pi = this.items[i];

      if (pi.itemType === ProjectItemType.js || pi.itemType === ProjectItemType.ts) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          this.#defaultScriptsFolder = pi.primaryFile.parentFolder;

          if (this.#defaultScriptsFolder !== null) {
            return this.#defaultScriptsFolder;
          }
        }
      }
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      throw new Error("Unexpectedly could not create project folder");
    }

    if (this.#defaultScriptsFolder !== null) {
      return this.#defaultScriptsFolder;
    }

    if (this.#defaultScriptsFolder === null) {
      await this.#projectFolder.load();

      const rootScriptsFolder = this.#projectFolder.folders["scripts"];

      if (rootScriptsFolder) {
        const rootScriptsFolderExists = await rootScriptsFolder.exists();

        if (rootScriptsFolderExists) {
          this.#defaultScriptsFolder = rootScriptsFolder;
          return this.#defaultScriptsFolder;
        }
      }
    }

    const defaultBehaviorPackFolder = await this.ensureDefaultBehaviorPackFolder();

    if (!defaultBehaviorPackFolder) {
      return this.#projectFolder.ensureFolder("scripts");
    }

    const defaultBehaviorPackScriptsFolder = defaultBehaviorPackFolder.ensureFolder("scripts");

    await defaultBehaviorPackScriptsFolder.ensureExists();

    this.#defaultScriptsFolder = defaultBehaviorPackScriptsFolder;

    return this.#defaultScriptsFolder;
  }

  async getDefaultWorldFolder(): Promise<IFolder | null> {
    if (this.defaultWorldFolder !== null) {
      return this.defaultWorldFolder;
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    return this.defaultWorldFolder;
  }

  async ensurePacks() {
    for (const item of this.items) {
      if (item.itemType === ProjectItemType.behaviorPackManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }
        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.behavior, item.isInWorld === true);
        }
      } else if (item.itemType === ProjectItemType.resourcePackManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }
        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.resource, item.isInWorld === true);
        }
      } else if (item.itemType === ProjectItemType.skinPackManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }
        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.skin, item.isInWorld === true);
        }
      } else if (item.itemType === ProjectItemType.designPackManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }
        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.design, item.isInWorld === true);
        }
      } else if (item.itemType === ProjectItemType.personaManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }
        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.persona, item.isInWorld === true);
        }
      }
    }
  }

  async ensurePacksAsync() {
    for (const item of this.items) {
      if (item.itemType === ProjectItemType.behaviorPackManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }
        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.behavior, item.isInWorld === true);
        }
      } else if (item.itemType === ProjectItemType.resourcePackManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }

        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.resource, item.isInWorld === true);
        }
      } else if (item.itemType === ProjectItemType.skinPackManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }

        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.skin, item.isInWorld === true);
        }
      } else if (item.itemType === ProjectItemType.designPackManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }

        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.design, item.isInWorld === true);
        }
      } else if (item.itemType === ProjectItemType.personaManifestJson) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }

        const file = item.primaryFile;

        if (file && file.parentFolder) {
          await this.ensurePackByFolder(file.parentFolder, PackType.persona, item.isInWorld === true);
        }
      }
    }
  }
  async getDefaultBehaviorPackFolder(force?: boolean, preventEnsureFileStorage?: boolean): Promise<IFolder | null> {
    if (this.defaultBehaviorPackFolder !== null && !force) {
      return this.defaultBehaviorPackFolder;
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.defaultBehaviorPackFolder !== null && !force) {
      return this.defaultBehaviorPackFolder;
    }

    if (force) {
      this.defaultBehaviorPackFolder = null;
    }

    for (let i = 0; i < this.items.length; i++) {
      const pi = this.items[i];

      if (pi.itemType === ProjectItemType.behaviorPackManifestJson) {
        if (!preventEnsureFileStorage) {
          // this is an option to avoid stack overflows of ensureFileStorage -> updateAutogenerated -> ensureFileStorage
          await pi.loadFileContent();
        }

        const itemFile = pi.primaryFile;

        if (itemFile) {
          this.defaultBehaviorPackFolder = itemFile.parentFolder;

          this.ensurePackByFolder(this.defaultBehaviorPackFolder, PackType.behavior, pi.isInWorld === true);

          if (this.defaultBehaviorPackFolder !== null) {
            return this.defaultBehaviorPackFolder;
          }
        }
      }
    }

    return this.defaultBehaviorPackFolder;
  }

  async getDefaultBehaviorPack(): Promise<Pack | undefined> {
    const folder = await this.getDefaultBehaviorPackFolder(false, false);

    if (!folder) {
      return undefined;
    }

    return await this.ensurePackByFolder(folder, PackType.behavior, false);
  }

  async ensureDefaultBehaviorPackFolder(force?: boolean): Promise<IFolder> {
    if (this.defaultBehaviorPackFolder !== null && !force) {
      return this.defaultBehaviorPackFolder;
    }

    await this.getDefaultBehaviorPackFolder(force);

    if (this.defaultBehaviorPackFolder !== null) {
      return this.defaultBehaviorPackFolder;
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      throw new Error("Unexpectedly could not create project folder");
    }

    if (this.behaviorPacksContainer === null) {
      this.behaviorPacksContainer = this.#projectFolder.ensureFolder("behavior_packs");
      await this.behaviorPacksContainer.ensureExists();
    }

    this.defaultBehaviorPackFolder = this.behaviorPacksContainer.ensureFolder(
      MinecraftUtilities.makeNameFolderSafe(this.effectiveShortName + "_bp")
    );

    await this.defaultBehaviorPackFolder.ensureExists();

    const pack = await this.ensurePackByFolder(this.defaultBehaviorPackFolder, PackType.behavior, false);
    await pack.ensureManifest();

    return this.defaultBehaviorPackFolder;
  }

  async ensureDefaultDesignPackFolder(force?: boolean): Promise<IFolder> {
    if (this.defaultDesignPackFolder !== null && !force) {
      return this.defaultDesignPackFolder;
    }

    await this.getDefaultDesignPackFolder(force);

    if (this.defaultDesignPackFolder !== null) {
      return this.defaultDesignPackFolder;
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      throw new Error("Unexpectedly could not create project folder");
    }

    if (this.designPacksContainer === null) {
      this.designPacksContainer = this.#projectFolder.ensureFolder("design_packs");
      await this.designPacksContainer.ensureExists();
    }

    this.defaultDesignPackFolder = this.designPacksContainer.ensureFolder(
      MinecraftUtilities.makeNameFolderSafe(this.effectiveShortName + "_dp")
    );

    await this.defaultDesignPackFolder.ensureExists();

    await this.ensurePackByFolder(this.defaultDesignPackFolder, PackType.design, false);

    return this.defaultDesignPackFolder;
  }

  async ensurePackByFolder(folder: IFolder, packType: PackType, isInWorld: boolean) {
    const targetPath = StorageUtilities.canonicalizePath(folder.extendedPath);

    if (!this.projectFolder) {
      throw new Error("PEPBF");
    }

    for (const pack of this.#packs) {
      if (pack.folder === folder) {
        return pack;
      }

      if (pack.folder && StorageUtilities.canonicalizePath(pack.folder.extendedPath) === targetPath) {
        return pack;
      }
    }

    let itemType = ProjectItemType.behaviorPackFolder;
    let folderContext = FolderContext.behaviorPack;

    if (packType === PackType.resource) {
      itemType = ProjectItemType.resourcePackFolder;
      folderContext = FolderContext.resourcePack;
    } else if (packType === PackType.skin) {
      itemType = ProjectItemType.skinPackFolder;
      folderContext = FolderContext.skinPack;
    } else if (packType === PackType.persona) {
      itemType = ProjectItemType.personaPackFolder;
      folderContext = FolderContext.persona;
    } else if (packType === PackType.design) {
      itemType = ProjectItemType.designPackFolder;
      folderContext = FolderContext.designPack;
    }

    const folderPath = folder.getFolderRelativePath(this.projectFolder);

    if (!folderPath) {
      throw new Error("PEBBFA");
    }

    const folderProjectItem = this.ensureItemByProjectPath(
      folderPath,
      ProjectItemStorageType.folder,
      folder.name,
      itemType,
      folderContext,
      undefined,
      ProjectItemCreationType.normal,
      undefined,
      undefined,
      isInWorld
    );

    const newPack = Pack.ensureOnFolder(folder, packType, this, folderProjectItem);

    if (!this.#packs.includes(newPack)) {
      this.#packs.push(newPack);
    }

    await newPack.ensureManifest();

    return newPack;
  }

  async getDefaultDesignPackFolder(force?: boolean): Promise<IFolder | null> {
    if (this.defaultDesignPackFolder !== null && !force) {
      return this.defaultDesignPackFolder;
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.defaultDesignPackFolder !== null && !force) {
      return this.defaultDesignPackFolder;
    }

    if (force) {
      this.defaultDesignPackFolder = null;
    }

    for (let i = 0; i < this.items.length; i++) {
      const pi = this.items[i];

      if (pi.itemType === ProjectItemType.designPackManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        // Inference types a pack by name hints, so a resource pack named "designer_furniture" can look like a
        // design pack; its manifest says otherwise, and design files must never go into a pack that ships.
        // A design pack in an archive saved in the project isn't used either: saves wouldn't reach the disk.
        if (pi.primaryFile?.parentFolder && !(await this.isUsableDesignPackFolder(pi.primaryFile.parentFolder))) {
          continue;
        }

        if (pi.primaryFile) {
          this.defaultDesignPackFolder = pi.primaryFile.parentFolder;

          await this.ensurePackByFolder(this.defaultDesignPackFolder, PackType.design, pi.isInWorld === true);

          if (this.defaultDesignPackFolder !== null) {
            return this.defaultDesignPackFolder;
          }
        }
      }
    }

    return null;
  }

  async getDefaultSkinPackFolder(force?: boolean): Promise<IFolder | null> {
    if (this.defaultSkinPackFolder !== null && !force) {
      return this.defaultSkinPackFolder;
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.defaultSkinPackFolder !== null && !force) {
      return this.defaultSkinPackFolder;
    }

    if (force) {
      this.defaultSkinPackFolder = null;
    }

    for (let i = 0; i < this.items.length; i++) {
      const pi = this.items[i];

      if (pi.itemType === ProjectItemType.skinPackManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          this.defaultSkinPackFolder = pi.primaryFile.parentFolder;

          await this.ensurePackByFolder(this.defaultSkinPackFolder, PackType.skin, pi.isInWorld === true);

          if (this.defaultSkinPackFolder !== null) {
            return this.defaultSkinPackFolder;
          }
        }
      }
    }

    return null;
  }

  async getDefaultResourcePackFolder(force?: boolean): Promise<IFolder | null> {
    if (this.defaultResourcePackFolder !== null && !force) {
      return this.defaultResourcePackFolder;
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.defaultResourcePackFolder !== null && !force) {
      return this.defaultResourcePackFolder;
    }

    if (force) {
      this.defaultResourcePackFolder = null;
    }

    for (let i = 0; i < this.items.length; i++) {
      const pi = this.items[i];

      if (pi.itemType === ProjectItemType.resourcePackManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          this.defaultResourcePackFolder = pi.primaryFile.parentFolder;

          await this.ensurePackByFolder(this.defaultResourcePackFolder, PackType.resource, pi.isInWorld === true);

          if (this.defaultResourcePackFolder !== null) {
            return this.defaultResourcePackFolder;
          }
        }
      }
    }

    return null;
  }

  async ensureDefaultResourcePackFolder(force?: boolean): Promise<IFolder> {
    if (this.defaultResourcePackFolder !== null && !force) {
      return this.defaultResourcePackFolder;
    }

    if (force) {
      this.defaultResourcePackFolder = null;
    }

    await this.getDefaultResourcePackFolder(force);

    if (this.defaultResourcePackFolder !== null) {
      return this.defaultResourcePackFolder;
    }

    if (!this.#folderStructureLoaded) {
      await this.loadFolderStructure();
    }

    if (this.#projectFolder === undefined || this.#projectFolder === null) {
      throw new Error("Unexpectedly could not create project folder");
    }

    if (this.defaultResourcePackFolder !== null) {
      return this.defaultResourcePackFolder;
    }

    if (this.resourcePacksContainer === null) {
      this.resourcePacksContainer = this.#projectFolder.ensureFolder("resource_packs");
      await this.resourcePacksContainer.ensureExists();
    }

    this.defaultResourcePackFolder = this.resourcePacksContainer.ensureFolder(
      MinecraftUtilities.makeNameFolderSafe(this.effectiveShortName + "_rp")
    );

    await this.defaultResourcePackFolder.ensureExists();

    await this.ensurePackByFolder(this.defaultResourcePackFolder, PackType.resource, false);

    return this.defaultResourcePackFolder;
  }

  async ensureLoadedProjectFolder(force?: boolean): Promise<IFolder> {
    const projectFolder = await this.ensureProjectFolder();

    await projectFolder.load(force ? force : false);

    if (!this.readOnlySafety) {
      await this.save();
    }

    return projectFolder;
  }
}
