// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import Catalog from "./ICatalog";
import axios from "axios";
import { Packument } from "@npm/types";
import { requestMetadata } from "../core/MetadataRequest";
import BlockType from "./BlockType";
import BlockBaseType from "./BlockBaseType";
import MinecraftUtilities from "./MinecraftUtilities";
import IJavaBlockTypeData from "./IJavaBlockTypeData";
import IBlockTypeData from "./IBlockTypeData";
import { BlockShape } from "./IBlockBaseTypeData";
import Log from "./../core/Log";
import HttpStorage from "../storage/HttpStorage";
import IFolder from "../storage/IFolder";
import IFormField from "../dataform/IFormField";
import ILocalUtilities from "../core/ILocalUtilities";
import ITypeDefCatalog from "./ITypeDefCatalog";
import CreatorToolsHost from "../app/CreatorToolsHost";
import Utilities from "../core/Utilities";
import NpmModule from "../devproject/NpmModule";
import IFormDefinition from "../dataform/IFormDefinition";
import FieldUtilities from "../dataform/FieldUtilities";
import ContentIndex, { AnnotationCategory } from "../core/ContentIndex";
import IProjectInfoData from "../info/IProjectInfoData";
import Project, { FolderContext } from "../app/Project";
import { ProjectItemCreationType, ProjectItemStorageType, ProjectItemType } from "../app/IProjectItemData";
import StorageUtilities from "../storage/StorageUtilities";
import ISnippet from "../app/ISnippet";
import IGalleryItem from "../app/IGalleryItem";
import { MinecraftTrack } from "../app/ICreatorToolsData";
import IBiomesMetadata from "./IBiomesMetadata";
import IBlocksMetadata from "./IBlocksMetadata";
import ILegacyDocumentationNode from "./docs/ILegacyDocumentation";
import IEntitiesMetadata from "./IEntitiesMetadata";
import IItemsMetadata from "./IItemsMetadata";
import IDocCommandSet from "./docs/IDocCommandSet";
import ZipStorage from "../storage/ZipStorage";
import { HashCatalog } from "../core/HashUtilities";
import IFile from "../storage/IFile";
import TerrainTextureCatalogDefinition from "./TerrainTextureCatalogDefinition";
import BlocksCatalogDefinition from "./BlocksCatalogDefinition";
import { IBlockResource } from "./IBlocksCatalog";
import { ITerrainTextureDataItem } from "./ITerrainTextureCatalog";
import AppServiceProxy, { AppServiceProxyCommands } from "../core/AppServiceProxy";
import IContentSource from "../app/IContentSource";
import { ScriptModuleInfoProvider } from "../langcore/javascript/ScriptModuleInfo";

/**
 * Version/registry metadata uses a per-request deadline (MetadataRequest), including in workers.
 * LocalUtilities additionally owns Node proxy-handshake cancellation; browser hosts use axios
 * directly. Version failures, including malformed responses, warn and cache the existing bundled
 * fallback. Registry failures remain unavailable, never an empty successful NpmModule.
 * Escape untrusted identifiers/error text only for diagnostics; request URLs and cache keys stay raw.
 */
export default class Database {
  static isVanillaLoaded = false;
  static isScriptTypesLoaded = false;
  static isContentSourcesLoaded = false;
  static vanillaCatalog: Catalog | null = null;
  static loadedFormCount = 0;
  static _creatorToolsIngameFile: IFile | null = null;
  static _creatorToolsIngameProject: Project | null = null;
  static uxCatalog: { [formName: string]: IFormDefinition } = {};
  private static _missingForms: Set<string> = new Set();
  static formsFolders: { [folderName: string]: IFolder } = {};
  static modelTemplateCatalog: { [templateName: string]: object } = {};
  static loadedModelTemplateCount = 0;
  static stable20TypeDefs: ITypeDefCatalog | null = null;
  static libs: ITypeDefCatalog | null = null;
  static stable10TypeDefs: ITypeDefCatalog | null = null;
  static contentFolder: IFolder | null = null;
  static snippetsFolder: IFolder | null = null;
  static previewMetadataFolder: IFolder | null = null;
  static releaseMetadataFolder: IFolder | null = null;
  static previewVanillaFolder: IFolder | null = null;
  static releaseVanillaFolder: IFolder | null = null;
  static serveVanillaFolder: IFolder | null = null;
  static samplesFolder: IFolder | null = null;
  static releaseVanillaBehaviorPackFolder: IFolder | null = null;
  static releaseVanillaResourcePackFolder: IFolder | null = null;
  static local: ILocalUtilities | null = null;
  static vanillaInfoData: IProjectInfoData | null = null;
  static vanillaContentIndex: ContentIndex | null = null;
  /** IDs from the shipped vanilla item catalog (data/recipe-item-catalog.json); undefined until loaded. */
  static vanillaItemIds: Set<string> | undefined;
  private static _vanillaItemIdsLoad: Promise<Set<string>> | undefined;

  static blocksCatalog: BlocksCatalogDefinition | undefined = undefined;
  static terrainTextureCatalog: TerrainTextureCatalogDefinition | undefined = undefined;

  /**
   * Custom (project/world) resource pack catalogs. These are populated by
   * `loadCustomResourcePackFolders()` and consulted as a secondary lookup
   * after the vanilla catalogs by `BlockType.catalogResource` and
   * `ProjectDefinitionUtilities.getVanillaBlockTexture[WithOverlay]`.
   *
   * Keys for both maps are canonicalised (vanilla `minecraft:` prefix stripped),
   * so a custom block named `contoso:dragon` and a vanilla block named
   * `stone` will both look up by their short id.
   *
   * `customTextureFiles` keys are texture *paths* (no leading slash, no `.png`
   * extension) as referenced by `terrain_texture.json`, e.g.
   *   "textures/blocks/contoso/dragon"
   * The value is the source IFile in the custom RP folder. BlockMeshFactory
   * lazily converts these to blob: URLs on first use.
   */
  static customBlocksCatalog: { [id: string]: IBlockResource } = {};
  static customTerrainTextureCatalog: { [id: string]: ITerrainTextureDataItem } = {};
  static customTextureFiles: Map<string, IFile> = new Map();

  static previewVanillaInfoData: IProjectInfoData | null = null;
  static previewVanillaContentIndex: ContentIndex | null = null;
  static releaseVanillaContentHashes: HashCatalog | null = null;
  private static _isLoadingReleaseVanillaHashes: boolean = false;
  private static _pendingLoadReleaseVanillaHashRequests: ((value: unknown) => void)[] = [];

  static samplesInfoData: IProjectInfoData | null = null;
  static samplesContentIndex: ContentIndex | null = null;
  static addonsDocs: ILegacyDocumentationNode | null = null;
  static biomesMetadata: IBiomesMetadata | null = null;
  static blocksMetadata: IBlocksMetadata | null = null;
  static entitiesMetadata: IEntitiesMetadata | null = null;
  static itemsMetadata: IItemsMetadata | null = null;
  static commandsMetadata: IDocCommandSet | null = null;

  static latestVersion: string | undefined;
  static latestPreviewVersion: string | undefined;

  private static _isLoadingSnippets: boolean = false;
  private static _pendingLoadSnippetsRequests: ((value: unknown) => void)[] = [];
  private static _isLoadingVanillaResourceDefinition: boolean = false;
  private static _pendingLoadVanillaResourceDefinitionRequests: ((value: unknown) => void)[] = [];
  private static _isLoadingVanillaInfoData: boolean = false;
  private static _pendingLoadVanillaInfoDataRequests: ((value: unknown) => void)[] = [];
  private static _isLoadingPreviewVanillaInfoData: boolean = false;
  private static _pendingLoadPreviewVanillaInfoDataRequests: ((value: unknown) => void)[] = [];
  private static _isLoadingSamples: boolean = false;
  private static _pendingLoadSamplesRequests: ((value: unknown) => void)[] = [];

  static dataPath: string = "res/latest/";

  static creatorToolsIngameBehaviorPackUUID = "37355e25-5c48-43be-ad24-107d6cf2ea74";
  static creatorToolsIngameBehaviorPackVersion = [1, 0, 0];
  static creatorToolsIngameResourcePackUUID = "a49a75c0-d3a1-47c5-adcd-70394b0fe749";
  static creatorToolsIngameResourcePackVersion = [1, 0, 0];

  static minecraftEduVersion = "1.21.90";
  static minecraftEduPreviewVersion = "1.21.110";
  // Used if we fail to retrieve the latest version from the network. Update these (and the
  // other pins listed in docs/UpdatingMinecraftVersion.md) whenever a new Bedrock version ships.
  static fallbackMinecraftVersion = "1.26.60";

  /** True when Database.latestVersion is the fallback because the main-track lookup failed. */
  static latestVersionIsFallback = false;
  static fallbackMinecraftPreviewVersion = "1.26.70.23";

  static defaultContentSources: IContentSource[] = [
    {
      id: "minecraftBedrockComMojang",
      localFolderPath: "<BDRK>",
    },
    {
      id: "minecraftBedrockPreviewComMojang",
      localFolderPath: "<BDPV>",
    },
    {
      id: "minecraftEducationComMojang",
      localFolderPath: "<EDUR>",
    },
    {
      id: "minecraftEducationPreviewComMojang",
      localFolderPath: "<EDUP>",
    },
  ];

  static contentSources: IContentSource[] = [];

  /**
   * Gets all known Minecraft script module names.
   * Delegates to ScriptModuleInfoProvider which is the single source of truth.
   */
  static get minecraftModuleNames(): string[] {
    return ScriptModuleInfoProvider.getAllModuleNames();
  }

  static maxMinecraftPatchVersions = {
    "1.19": "80",
    "1.20": "80",
    "1.21": "120",
    "1.26": "60",
  };

  static moduleDescriptors: { [id: string]: NpmModule | undefined } = {};

  static blockTypes: { [id: string]: BlockType } = {};
  static schemaContents: { [id: string]: object } = {};
  static officialSchemaContents: { [id: string]: object } = {};
  static blockBaseTypes: { [id: string]: BlockBaseType } = {};
  static _blockTypesByLegacyId: BlockType[] | undefined;

  static javaBlockTypeData: { [id: string]: IJavaBlockTypeData } = {};

  static _defaultBlockBaseType?: BlockBaseType;

  static get defaultBlockBaseType() {
    if (Database._defaultBlockBaseType === undefined) {
      Database._defaultBlockBaseType = Database.ensureBlockBaseType("block");
    }

    return Database._defaultBlockBaseType;
  }

  static async ensureFormLoadedByPath(path: string): Promise<IFormDefinition | undefined> {
    const lastSlash = path.lastIndexOf("/");

    if (lastSlash >= 0) {
      return await Database.ensureFormLoaded(path.substring(0, lastSlash), path.substring(lastSlash + 1));
    }

    return undefined;
  }

  /**
   * Clears cached folder references for bulk content (vanilla, samples) to free memory.
   * This should be called after bulk operations like documentation generation are complete.
   */
  static clearBulkContentCaches() {
    Database.previewVanillaFolder = null;
    Database.releaseVanillaFolder = null;
    Database.serveVanillaFolder = null;
    Database.samplesFolder = null;
    Database.previewVanillaContentIndex = null;
    Database.samplesContentIndex = null;
    Database.previewVanillaInfoData = null;
    Database.samplesInfoData = null;
  }

  /**
   * Reads a JSON file directly from the preview vanilla content without using the folder abstraction.
   * This avoids caching File/Folder objects in memory, which is important for batch processing.
   * @param relativePath Path relative to the vanilla preview root (e.g., "/behavior_pack/entities/pig.json")
   * @returns The parsed JSON object, or null if the file doesn't exist or can't be parsed
   */
  static async readPreviewVanillaJsonFile(relativePath: string): Promise<object | null> {
    if (!Database.local) {
      return null;
    }

    // Normalize the path - remove leading slash if present
    if (relativePath.startsWith("/")) {
      relativePath = relativePath.substring(1);
    }

    const fullPath = "res/latest/van/preview/" + relativePath;
    return await Database.local.readJsonFile(fullPath);
  }

  /**
   * Reads a JSON file directly from the samples content without using the folder abstraction.
   * This avoids caching File/Folder objects in memory, which is important for batch processing.
   * @param relativePath Path relative to the samples root (e.g., "/behavior_packs/example/entities/pig.json")
   * @returns The parsed JSON object, or null if the file doesn't exist or can't be parsed
   */
  static async readSamplesJsonFile(relativePath: string): Promise<object | null> {
    if (!Database.local) {
      return null;
    }

    // Normalize the path - remove leading slash if present
    if (relativePath.startsWith("/")) {
      relativePath = relativePath.substring(1);
    }

    const fullPath = "res/samples/" + relativePath;
    return await Database.local.readJsonFile(fullPath);
  }

  static getFormName(subFolder: string, name: string) {
    name = name.toLowerCase();

    return (subFolder ? subFolder + "." : "") + name;
  }

  static isFormLoaded(subFolder: string, name: string) {
    const extendedName = Database.getFormName(subFolder, name);

    if (Database.uxCatalog[extendedName] !== undefined) {
      return true;
    }

    return false;
  }

  /**
   * Forms are loaded from a single canonical location: `data/forms/`.
   *
   * Generation: the `gulp copybedrockschemas` task lays down
   * `@minecraft/bedrock-schemas`'s upstream forms first, then OVERLAYS our
   * checked-in overrides from `app/public_supplemental/data/local_forms/`
   * directly on top of them (same-named files replace upstream copies).
   *
   * The result is a single merged tree at `public/data/forms/` (or
   * `toolbuild/vsc/data/forms/` for the VSC extension), so this loader does
   * not need a runtime fallback chain — there is only one place to look.
   *
   * The Node package (`npx mct`, `mct serve`, the MCP server) is the one
   * exception: it resolves `data/forms/` straight to the
   * `@minecraft/bedrock-schemas` package at runtime and ships the overrides
   * beside it as `data/local_forms/`. Enumerating the package folder never
   * sees those, so when the host reports an override for the form being
   * loaded (`ILocalUtilities.getLocalFormOverridePath`), the form is read by
   * its file path, which `LocalUtilities.getFullPath` points at the
   * override; every other form still comes out of the folder.
   *
   * To extend or replace an upstream form, drop a same-pathed file under
   * `app/public_supplemental/data/local_forms/<sub>/<name>.form.json` and
   * rebuild. To unsticky an override (e.g. because upstream caught up), just
   * delete that file and rebuild.
   */
  private static readonly DEFAULT_FORMS_PATH = "data/forms/";

  static ensureFormLoadedSync(subFolder: string, name: string): IFormDefinition | undefined {
    name = name.toLowerCase();

    const extendedName = Database.getFormName(subFolder, name);

    if (Database.uxCatalog[extendedName] !== undefined) {
      return Database.uxCatalog[extendedName];
    }

    return Database._tryLoadFormSync(Database.DEFAULT_FORMS_PATH, subFolder, name);
  }

  private static _tryLoadFormSync(basePath: string, subFolder: string, name: string): IFormDefinition | undefined {
    let path = basePath;
    if (subFolder) {
      path += subFolder + "/";
    }

    if (!Database.local) {
      return undefined;
    }

    if (Database._hasFormOverride(subFolder, name) && Database.local.readJsonFileSync) {
      const overridden = Database.local.readJsonFileSync(path + name + ".form.json") as IFormDefinition | null;
      if (overridden) {
        FieldUtilities.normalizeFormFieldDataTypes(overridden);
        return overridden;
      }
    }

    const storage = Database.local.createStorage(path);

    if (!storage) {
      return undefined;
    }

    if (!storage.rootFolder.isLoaded) {
      if ((storage.rootFolder as any).loadSync) {
        (storage.rootFolder as any).loadSync();
      }
    }

    const file = storage.rootFolder.files[name + ".form.json"];
    if (!file) {
      return undefined;
    }

    if (!file.isContentLoaded) {
      if ((file as any).loadContentSync) {
        (file as any).loadContentSync();
      }
    }

    const res = StorageUtilities.getJsonObject(file) as IFormDefinition;
    if (res) {
      FieldUtilities.normalizeFormFieldDataTypes(res);
    }
    return res;
  }

  /** Whether the host ships a checked-in override for this form (the Node package does; see the note above). */
  private static _hasFormOverride(subFolder: string, name: string): boolean {
    const getOverride = Database.local?.getLocalFormOverridePath;
    if (!getOverride) {
      return false;
    }

    const subPath = (subFolder ? subFolder + "/" : "") + name + ".form.json";

    return getOverride.call(Database.local, subPath) !== undefined;
  }

  static async ensureFormLoaded(subFolder: string, name: string): Promise<IFormDefinition | undefined> {
    name = name.toLowerCase();

    const extendedName = Database.getFormName(subFolder, name);

    if (Database.uxCatalog[extendedName] !== undefined) {
      return Database.uxCatalog[extendedName];
    }

    // Skip re-fetching forms that were previously not found
    if (Database._missingForms.has(extendedName)) {
      return undefined;
    }

    const res = await Database._tryLoadForm(Database.DEFAULT_FORMS_PATH, subFolder, name);

    if (res) {
      Database.uxCatalog[extendedName] = res;
      Database.loadedFormCount++;
      return res;
    }

    Database._missingForms.add(extendedName);
    return undefined;
  }

  private static async _tryLoadForm(
    basePath: string,
    subFolder: string,
    name: string
  ): Promise<IFormDefinition | undefined> {
    let path = basePath;
    if (subFolder) {
      path += subFolder + "/";
    }

    if (Database.local) {
      if (Database._hasFormOverride(subFolder, name)) {
        const overridden = (await Database.local.readJsonFile(path + name + ".form.json")) as IFormDefinition | null;
        if (overridden) {
          FieldUtilities.normalizeFormFieldDataTypes(overridden);
          return overridden;
        }
      }

      const storage = Database.local.createStorage(path);

      if (!storage) {
        return undefined;
      }

      if (!storage.rootFolder.isLoaded) {
        await storage.rootFolder.load();
      }

      const file = storage.rootFolder.files[name + ".form.json"];

      if (!file) {
        return undefined;
      }

      if (!file.isContentLoaded) {
        await file.loadContent();
      }

      const res = StorageUtilities.getJsonObject(file) as IFormDefinition;
      if (res) {
        FieldUtilities.normalizeFormFieldDataTypes(res);
      }
      return res;
    }

    // HTTP fallback: fetch directly. We swallow 404s silently because the local
    // override directory is expected to be sparse (most forms have no override).
    const httpPath = CreatorToolsHost.contentWebRoot + path + name + ".form.json";

    try {
      const response = await axios.get(httpPath);

      const res = response.data as IFormDefinition;
      if (res) {
        FieldUtilities.normalizeFormFieldDataTypes(res);
      }
      return res;
    } catch {
      return undefined;
    }
  }

  static isModelTemplateLoaded(name: string): boolean {
    const normalizedName = name.toLowerCase();
    return Database.modelTemplateCatalog[normalizedName] !== undefined;
  }

  static getModelTemplate(name: string): object | undefined {
    const normalizedName = name.toLowerCase();
    return Database.modelTemplateCatalog[normalizedName];
  }

  static async ensureModelTemplateLoaded(name: string): Promise<object | undefined> {
    const normalizedName = name.toLowerCase();

    if (Database.modelTemplateCatalog[normalizedName] !== undefined) {
      return Database.modelTemplateCatalog[normalizedName];
    }

    let path = "data/model_templates/";

    if (Database.local) {
      const storage = Database.local.createStorage(path);

      if (storage) {
        if (!storage.rootFolder.isLoaded) {
          await storage.rootFolder.load();
        }

        const file = storage.rootFolder.files[normalizedName + ".model.json"];
        if (file) {
          if (!file.isContentLoaded) {
            await file.loadContent();
          }

          const res = StorageUtilities.getJsonObject(file);
          if (res) {
            Database.modelTemplateCatalog[normalizedName] = res;
            Database.loadedModelTemplateCount++;
            return res;
          }
        }

        Log.fail("Could not load model template locally for '" + normalizedName + "'.");
        return undefined;
      }
    } else {
      path = CreatorToolsHost.contentWebRoot + path + normalizedName + ".model.json";

      try {
        const response = await axios.get(path);

        Database.modelTemplateCatalog[normalizedName] = response.data;
        Database.loadedModelTemplateCount++;

        return response.data;
      } catch {
        Log.fail("Could not load model template for '" + path + "'.");
      }
    }

    return undefined;
  }

  static async getModelTemplateNames(): Promise<string[]> {
    const templateNames: string[] = [];
    const path = "data/model_templates/";

    if (Database.local) {
      const storage = Database.local.createStorage(path);

      if (storage) {
        if (!storage.rootFolder.isLoaded) {
          await storage.rootFolder.load();
        }

        for (const fileName of Object.keys(storage.rootFolder.files)) {
          if (fileName.endsWith(".model.json")) {
            templateNames.push(fileName.replace(".model.json", ""));
          }
        }
      }
    } else {
      const storage = HttpStorage.get(CreatorToolsHost.contentWebRoot + path);

      if (!storage.rootFolder.isLoaded) {
        await storage.rootFolder.load();
      }

      for (const fileName of Object.keys(storage.rootFolder.files)) {
        if (fileName.endsWith(".model.json")) {
          templateNames.push(fileName.replace(".model.json", ""));
        }
      }
    }

    return templateNames;
  }

  static async getFormsFolder(subFolder: string) {
    if (this.formsFolders[subFolder]) {
      return this.formsFolders[subFolder];
    }

    const folderPath = "data/forms/" + subFolder + "/";

    if (
      Database.local &&
      (CreatorToolsHost.fullLocalStorage ||
        !CreatorToolsHost.contentWebRoot ||
        !CreatorToolsHost.retrieveDataFromWebContentRoot)
    ) {
      const storage = Database.local.createStorage(folderPath);

      if (storage) {
        if (!storage.rootFolder.isLoaded) {
          await storage.rootFolder.load();
        }

        this.formsFolders[subFolder] = storage.rootFolder;
      }
    } else {
      const storage = HttpStorage.get(CreatorToolsHost.contentWebRoot + folderPath);

      if (!storage.rootFolder.isLoaded) {
        await storage.rootFolder.load();
      }

      this.formsFolders[subFolder] = storage.rootFolder;
    }

    return this.formsFolders[subFolder];
  }

  static getFormByPath(path: string): IFormDefinition | undefined {
    const lastSlash = path.lastIndexOf("/");

    if (lastSlash >= 0) {
      return Database.getForm(path.substring(0, lastSlash), path.substring(lastSlash + 1));
    }

    return undefined;
  }

  static getForm(subFolder: string, name: string): IFormDefinition | undefined {
    name = Database.getFormName(subFolder, name);

    return Database.uxCatalog[name];
  }

  static getBlockType(name: string) {
    name = MinecraftUtilities.canonicalizeName(name);

    const blockType = Database.blockTypes[name];

    return blockType;
  }

  static populateBlockTypesByLegacyId() {
    this._blockTypesByLegacyId = [];

    for (const blockTypeName in this.blockTypes) {
      const blockType = this.blockTypes[blockTypeName];

      if (blockType.numericId !== undefined) {
        Log.assert(
          this._blockTypesByLegacyId[blockType.numericId] === undefined,
          "Multiple block types registered for the same ID:" + blockType.id
        );
        this._blockTypesByLegacyId[blockType.numericId] = blockType;
      }
    }
  }

  static async getModuleDescriptor(moduleId: string) {
    // A key explicitly present with an undefined value is a known-missing
    // module (seeded by tests for deterministic offline behavior); only
    // modules never looked at fall through to the registry fetch.
    if (moduleId in Database.moduleDescriptors) {
      return Database.moduleDescriptors[moduleId];
    }

    const url = "https://registry.npmjs.org/" + moduleId;

    try {
      const data = await Database.getMetadataJson<Packument>(url);
      if (
        !data ||
        typeof data !== "object" ||
        typeof data["dist-tags"]?.latest !== "string" ||
        !data.versions ||
        !data.versions[data["dist-tags"].latest]
      ) {
        throw new Error("Registry response has no latest package version.");
      }
      Database.moduleDescriptors[moduleId] = new NpmModule(data);
    } catch (error) {
      Log.important(
        Utilities.escapeControlCharacters(
          `Could not load registry for '${moduleId}': ${error instanceof Error ? error.message : String(error)} `
        ) + "Latest script package checks are unavailable; existing dependencies are unchanged."
      );
    }

    return Database.moduleDescriptors[moduleId];
  }

  static async getNextMinecraftPreviewVersion() {
    const latestMinecraftPreviewVersion = await Database.getLatestMinecraftPreviewVersion();

    if (!latestMinecraftPreviewVersion) {
      return undefined;
    }

    const ver = latestMinecraftPreviewVersion.split(".");

    if (!ver || !ver.length || ver.length < 3) {
      return undefined;
    }

    let triplet = undefined;

    try {
      triplet = [parseInt(ver[0]), parseInt(ver[1]), parseInt(ver[2]) + 10];
    } catch (e) {
      return undefined;
    }

    return triplet.join(".");
  }

  static async getLatestMinecraftPreviewVersion() {
    const moduleDescriptor = await this.getModuleDescriptor("@minecraft/server");

    if (!moduleDescriptor || !moduleDescriptor.latestPreviewVersion) {
      return Database.fallbackMinecraftPreviewVersion.split(".").slice(0, 3).join(".");
    }

    return moduleDescriptor.latestPreviewVersion;
  }

  static async getLatestMinecraftRetailVersion() {
    const moduleDescriptor = await this.getModuleDescriptor("@minecraft/server");

    if (!moduleDescriptor || !moduleDescriptor.latestRetailVersion) {
      return Database.fallbackMinecraftVersion;
    }

    return moduleDescriptor.latestRetailVersion;
  }

  static async isRecentVersionFromVersionArray(version: number[] | undefined) {
    if (version === undefined || version.length !== 3) {
      return false;
    }

    const ver = await this.getLatestVersionInfo(MinecraftTrack.main);

    if (!ver) {
      return false;
    }

    const verArr = MinecraftUtilities.getVersionArrayFrom(ver);
    if (!verArr || verArr.length < 3) {
      return false;
    }

    const majorVersion = verArr[0];
    const minorVersion = verArr[1];

    if (version[0] < majorVersion) {
      return false;
    }

    if (majorVersion === version[0] && minorVersion - version[1] > 1) {
      return false;
    }

    return true;
  }

  static async getContentFolderFile(fileRelativePath: string) {
    await Database.loadContent();

    if (Database.contentFolder === null || !CreatorToolsHost.getCreatorTools()) {
      Log.unexpectedContentState();
      return undefined;
    }

    fileRelativePath = StorageUtilities.ensureStartsWithDelimiter(fileRelativePath);

    return await Database.contentFolder.ensureFileFromRelativePath(fileRelativePath);
  }

  static async getContentFolderContent(fileRelativePath: string) {
    const file = await Database.getContentFolderFile(fileRelativePath);

    if (!file) {
      return;
    }

    if (!file.isContentLoaded) {
      await file.loadContent();
    }

    return file.content;
  }

  static async ensureCreatorToolsIngameFile() {
    if (Database._creatorToolsIngameFile) {
      return Database._creatorToolsIngameFile;
    }

    await Database.loadContent();

    if (Database.contentFolder === null || !CreatorToolsHost.getCreatorTools()) {
      Log.unexpectedContentState();
      return undefined;
    }

    const file = Database.contentFolder.ensureFile("creator_tools_ingame.mcaddon");

    if (!file.isContentLoaded) {
      await file.loadContent();
    }

    Database._creatorToolsIngameFile = file;

    return file;
  }

  static async ensureCreatorToolsIngameProject() {
    if (Database._creatorToolsIngameProject) {
      return Database._creatorToolsIngameProject;
    }

    const file = await Database.ensureCreatorToolsIngameFile();
    const ct = CreatorToolsHost.getCreatorTools();

    if (Database.contentFolder === null || !file || !ct) {
      Log.unexpectedContentState();
      return undefined;
    }

    if (file.content instanceof Uint8Array) {
      Database._creatorToolsIngameProject = new Project(ct, "Creator Tools", null);

      const projectFolder = await Database._creatorToolsIngameProject.ensureProjectFolder();

      const folder = projectFolder.ensureFolder("addons");

      const contentFile = folder.ensureFile(file.name);

      contentFile.setContent(file.content);

      contentFile.saveContent();

      const relPath = contentFile.getFolderRelativePath(Database._creatorToolsIngameProject.projectFolder as IFolder);

      if (relPath !== undefined) {
        Database._creatorToolsIngameProject.ensureItemByProjectPath(
          relPath,
          ProjectItemStorageType.singleFile,
          file.name,
          ProjectItemType.MCAddon,
          FolderContext.unknown,
          undefined,
          ProjectItemCreationType.normal
        );

        await Database._creatorToolsIngameProject.inferProjectItemsFromZipFile(relPath, contentFile, false);
      }

      return Database._creatorToolsIngameProject;
    }

    return undefined;
  }

  static async getLatestVersionInfo(track: MinecraftTrack, force?: boolean) {
    if (track === MinecraftTrack.edu) {
      return Database.minecraftEduVersion;
    }

    if (track === MinecraftTrack.eduPreview) {
      return Database.minecraftEduPreviewVersion;
    }

    // Test pinning hook: if MCT_TEST_PINNED_MC_VERSION (or _PREVIEW_VERSION) is set
    // in the environment, treat it as the canonical "current Minecraft version" for
    // this process. This insulates test baselines from upstream version drift —
    // every validator that pulls "latest" from here (FormatVersionManager,
    // MinEngineVersionManager, BaseGameVersionManager, etc.) will produce stable,
    // deterministic output regardless of when the bedrock-samples version.json
    // changes. Honors `force` so callers that explicitly want a refresh can bypass.
    if (!force && typeof process !== "undefined" && process.env) {
      if (track === MinecraftTrack.preview && process.env.MCT_TEST_PINNED_MC_PREVIEW_VERSION) {
        Database.latestPreviewVersion = process.env.MCT_TEST_PINNED_MC_PREVIEW_VERSION;
        return Database.latestPreviewVersion;
      }

      if (track === MinecraftTrack.main && process.env.MCT_TEST_PINNED_MC_VERSION) {
        Database.latestVersion = process.env.MCT_TEST_PINNED_MC_VERSION;
        Database.latestVersionIsFallback = false;
        return Database.latestVersion;
      }
    }

    if (track === MinecraftTrack.preview && Database.latestPreviewVersion && !force) {
      return Database.latestPreviewVersion;
    }

    if (track === MinecraftTrack.main && Database.latestVersion && !force) {
      return Database.latestVersion;
    }

    let versionUrl = "https://raw.githubusercontent.com/Mojang/bedrock-samples/main/version.json";

    if (track === MinecraftTrack.preview) {
      versionUrl = "https://raw.githubusercontent.com/Mojang/bedrock-samples/preview/version.json";
    }

    let version: string;
    let isFallback = false;
    try {
      version = Database.getLatestVersionFromMetadata(await Database.getMetadataJson<unknown>(versionUrl), track);
    } catch (error) {
      isFallback = true;
      version =
        track === MinecraftTrack.preview ? Database.fallbackMinecraftPreviewVersion : Database.fallbackMinecraftVersion;
      Log.important(
        Utilities.escapeControlCharacters(
          `Could not load version info from '${versionUrl}': ${error instanceof Error ? error.message : String(error)} `
        ) +
          `Using bundled ${track === MinecraftTrack.preview ? "preview" : "retail"} Minecraft version ${version}; ` +
          "it may not be the latest version."
      );
    }
    if (track === MinecraftTrack.preview) {
      Database.latestPreviewVersion = version;
    } else {
      Database.latestVersion = version;
      Database.latestVersionIsFallback = isFallback;
    }
    return version;
  }

  private static getMetadataJson<T>(url: string): Promise<T> {
    return Database.local?.getMetadataJson ? Database.local.getMetadataJson<T>(url) : requestMetadata<T>(url);
  }

  /** Select the newest valid version for the requested track; empty metadata is not success. */
  static getLatestVersionFromMetadata(data: unknown, track: MinecraftTrack): string {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Invalid Minecraft version metadata.");
    }
    let latestVersionIndex = 0;
    let latestVerStr = "";
    const entries: unknown[] = Object.values(data);
    for (const entry of entries) {
      if (
        !entry ||
        typeof entry !== "object" ||
        !("version" in entry) ||
        typeof entry.version !== "string" ||
        !/^\d+\.\d+\.\d+\.\d+$/.test(entry.version)
      ) {
        continue;
      }
      const ver = entry.version;
      const isPreview = Database.getVersionEntryIsPreview(entry as { version?: string; type?: string });
      const versionIndex = Database.getVersionIndexFromVersionStr(ver);
      if (versionIndex > latestVersionIndex && isPreview === (track === MinecraftTrack.preview)) {
        latestVersionIndex = versionIndex;
        const verNums = ver.split(".");
        latestVerStr =
          verNums[0] + "." + verNums[1] + "." + verNums[2] + "." + Utilities.frontPadToLength(verNums[3], 2, "0");
      }
    }
    if (!latestVerStr) {
      throw new Error(
        `No valid ${track === MinecraftTrack.preview ? "preview" : "retail"} Minecraft version in metadata.`
      );
    }
    return latestVerStr;
  }

  /**
   * Determines whether a bedrock-samples version.json entry is a preview build. Prefers the
   * explicit `type` field (present in the preview branch); falls back to the version-number
   * heuristic in getVersionIsPreview when `type` is absent.
   */
  static getVersionEntryIsPreview(entry: { version?: string; type?: string } | undefined) {
    if (!entry) {
      return false;
    }

    if (typeof entry.type === "string" && entry.type.length > 0) {
      return entry.type.toLowerCase() === "preview";
    }

    return entry.version ? Database.getVersionIsPreview(entry.version) : false;
  }

  /**
   * Heuristic: preview builds use a 4th version component of 20 or higher (e.g. 1.26.60.28),
   * while retail builds use a small hotfix number (e.g. 1.26.50.4).
   */
  static getVersionIsPreview(ver: string) {
    const verNums = ver.split(".");

    if (verNums.length !== 4) {
      return false;
    }

    for (let j = 0; j < verNums.length; j++) {
      if (!Utilities.isNumeric(verNums[j])) {
        return false;
      }
    }

    return parseInt(verNums[3]) > 19;
  }

  static getVersionIndexFromVersionStr(ver: string) {
    const verNums = ver.split(".");

    if (verNums.length !== 4 && verNums.length !== 3) {
      return -1;
    }

    for (let j = 0; j < verNums.length; j++) {
      if (!Utilities.isNumeric(verNums[j])) {
        return -1;
      }
    }

    let versionIndex = parseInt(verNums[0]) * 16777216 + parseInt(verNums[1]) * 65536 + parseInt(verNums[2]) * 256;

    if (verNums.length === 4) {
      versionIndex += parseInt(verNums[3]);
    }

    return versionIndex;
  }

  static getBlockTypeByLegacyId(id: number) {
    if (!this._blockTypesByLegacyId) {
      this._blockTypesByLegacyId = [];
      this.populateBlockTypesByLegacyId();
    }

    const result = this._blockTypesByLegacyId[id];
    Log.assert(result !== undefined);
    // Return undefined for unknown legacy IDs rather than asserting,
    // as worlds may contain blocks with IDs not in our catalog
    return result;
  }

  static getMatchingBlocks(searchTerm: string) {
    searchTerm = searchTerm.toLowerCase().trim();
    searchTerm = searchTerm.replace(/_/gi, " ");

    const searchTerms = searchTerm.split(" ");

    let exactMatch = undefined;

    let matches = [];

    for (const name in this.blockTypes) {
      const bt = this.blockTypes[name];

      const titleCanon = bt.title.toLowerCase();

      if (titleCanon === searchTerm && exactMatch === undefined) {
        exactMatch = bt;
      } else {
        for (let i = 0; i < searchTerms.length; i++) {
          if (titleCanon.indexOf(searchTerms[i]) >= 0) {
            matches.push(bt);
            break;
          }
        }
      }
    }

    if (exactMatch !== undefined) {
      const newMatches = [exactMatch];

      for (let i = 0; i < matches.length; i++) {
        newMatches.push(matches[i]);
      }

      matches = newMatches;
    }

    return matches;
  }

  static ensureBlockType(name: string) {
    name = MinecraftUtilities.canonicalizeName(name);

    let blockType = Database.blockTypes[name];

    if (blockType == null && Database.vanillaCatalog != null) {
      blockType = new BlockType(name);

      Database.blockTypes[name] = blockType;
    }

    return blockType;
  }

  static ensureBlockBaseType(name: string) {
    name = MinecraftUtilities.canonicalizeName(name);

    let blockBaseType = Database.blockBaseTypes[name];

    if (blockBaseType == null) {
      blockBaseType = new BlockBaseType(name);

      Database.blockBaseTypes[name] = blockBaseType;
    }

    return blockBaseType;
  }

  static async loadContentSources() {
    if (Database.isContentSourcesLoaded) {
      return Database.contentSources;
    }
    Database.contentSources = [...Database.defaultContentSources];

    if (AppServiceProxy.hasAppService) {
      const contentSources = await AppServiceProxy.sendAsync(AppServiceProxyCommands.getContentSources, "");

      if (contentSources) {
        const contentSourcesO = JSON.parse(contentSources) as IContentSource[] | undefined;

        if (contentSourcesO && Array.isArray(contentSourcesO)) {
          Database.contentSources.push(...contentSourcesO);
        }
      }
    }

    Database.isContentSourcesLoaded = true;

    return Database.contentSources;
  }

  static async loadContent() {
    if (Database.contentFolder !== null) {
      return;
    }

    if (Database.local && (CreatorToolsHost.fullLocalStorage || !CreatorToolsHost.contentWebRoot)) {
      const storage = Database.local.createStorage("data/content/");

      if (storage) {
        if (!storage.rootFolder.isLoaded) {
          await storage.rootFolder.load();
        }

        Database.contentFolder = storage.rootFolder;
      }
    } else {
      const storage = HttpStorage.get(CreatorToolsHost.contentWebRoot + "data/content/");

      if (!storage.rootFolder.isLoaded) {
        await storage.rootFolder.load();
      }

      Database.contentFolder = storage.rootFolder;
    }
  }

  static async initSnippetsFolder(): Promise<void> {
    if (Database.snippetsFolder !== null) {
      return;
    }

    if (this._isLoadingSnippets) {
      const pendingLoad = this._pendingLoadSnippetsRequests;

      const prom = (resolve: (value: unknown) => void, reject: (reason?: any) => void) => {
        pendingLoad.push(resolve);
      };

      await new Promise(prom);

      return;
    } else {
      this._isLoadingSnippets = true;

      let folder: IFolder | undefined;

      if (
        Database.local &&
        (CreatorToolsHost.fullLocalStorage ||
          !CreatorToolsHost.contentWebRoot ||
          !CreatorToolsHost.retrieveDataFromWebContentRoot)
      ) {
        const storage = Database.local.createStorage("data/snippets/");

        if (storage) {
          folder = storage.rootFolder;
        }
      } else {
        const storage = HttpStorage.get(CreatorToolsHost.contentWebRoot + "data/snippets/");

        folder = storage.rootFolder;
      }

      if (folder === undefined) {
        return;
      }

      if (!folder.isLoaded) {
        await folder.load();
      }

      for (const fileName in folder.files) {
        const file = folder.files[fileName];

        if (file && !file.isContentLoaded) {
          await file.loadContent();
        }
      }

      Database.snippetsFolder = folder;

      this._isLoadingSnippets = false;

      const pendingLoad = this._pendingLoadSnippetsRequests;
      this._pendingLoadSnippetsRequests = [];

      for (const prom of pendingLoad) {
        prom(undefined);
      }
    }
  }

  public static itemMatchesSearch(item: IGalleryItem, searchString?: string) {
    if (!searchString || searchString.length < 3) {
      return true;
    }

    const searchKey = searchString.toLowerCase();

    if (
      (item.title && item.title.toLowerCase().indexOf(searchKey) >= 0) ||
      (item.description && item.description.toLowerCase().indexOf(searchKey) >= 0)
    ) {
      return true;
    }

    if (item.topics) {
      for (const topic of item.topics) {
        if (topic.toLowerCase().indexOf(searchKey) >= 0) {
          return true;
        }
      }
    }

    return false;
  }

  static async getSnippet(sampleSet: string, snippetId: string) {
    if (!Database.snippetsFolder) {
      await Database.initSnippetsFolder();
    }

    if (!Database.snippetsFolder) {
      return undefined;
    }

    if (Database.snippetsFolder !== null && Database.snippetsFolder.files) {
      const file = Database.snippetsFolder.files[sampleSet + ".json"];

      if (file) {
        const snipSet = StorageUtilities.getJsonObject(file) as { [snippetName: string]: ISnippet };

        if (snipSet && snipSet[snippetId]) {
          return snipSet[snippetId];
        }
      }
    }

    return undefined;
  }

  static async getAddonsDocs() {
    if (!Database.addonsDocs) {
      Database.addonsDocs = await Database.getMetadataObject("/doc_modules/addons.json");
    }

    return Database.addonsDocs;
  }

  static async getBiomesMetadata() {
    if (!Database.biomesMetadata) {
      Database.biomesMetadata = await Database.getMetadataObject("/vanilladata_modules/mojang-biomes.json");
    }

    return Database.biomesMetadata;
  }

  static async getBlocksMetadata() {
    if (!Database.blocksMetadata) {
      Database.blocksMetadata = await Database.getMetadataObject("/vanilladata_modules/mojang-blocks.json");
    }

    return Database.blocksMetadata;
  }

  static async getEntitiesMetadata() {
    if (!Database.entitiesMetadata) {
      Database.entitiesMetadata = await Database.getMetadataObject("/vanilladata_modules/mojang-entities.json");
    }

    return Database.entitiesMetadata;
  }

  static async getItemsMetadata() {
    if (!Database.itemsMetadata) {
      Database.itemsMetadata = await Database.getMetadataObject("/vanilladata_modules/mojang-items.json");
    }

    return Database.itemsMetadata;
  }

  static async getCommandsMetadata(): Promise<IDocCommandSet | null> {
    if (!Database.commandsMetadata) {
      Database.commandsMetadata = await Database.getMetadataObject("/command_modules/mojang-commands.json");
    }

    return Database.commandsMetadata;
  }

  static async getMetadataObject(metaPath: string) {
    await Database.loadPreviewMetadataFolder();

    if (!Database.previewMetadataFolder) {
      return null;
    }

    const jsonFile = await Database.previewMetadataFolder.getFileFromRelativePath(metaPath);

    if (!jsonFile) {
      Log.debug("Could not find metadata file: " + metaPath);
      return null;
    }

    if (!jsonFile.isContentLoaded) {
      await jsonFile.loadContent();
    }

    const jsonObj = StorageUtilities.getJsonObject(jsonFile);

    if (!jsonObj) {
      Log.debug("Could not parse metadata file: " + metaPath);
      return null;
    }

    return jsonObj;
  }

  static async getPreviewVanillaFile(filePath: string) {
    const vanillaFolder = await Database.getPreviewVanillaFolder();

    if (!vanillaFolder) {
      return null;
    }

    const jsonFile = await vanillaFolder.getFileFromRelativePath(filePath);

    if (!jsonFile) {
      // File not found is expected for custom (non-vanilla) entities
      // Callers should handle null gracefully
      return null;
    }

    if (!jsonFile.isContentLoaded) {
      await jsonFile.loadContent();
    }

    return jsonFile;
  }

  static async getPreviewVanillaObject(filePath: string) {
    const jsonFile = await Database.getPreviewVanillaFile(filePath);

    if (!jsonFile) {
      Log.unexpectedUndefined("GPVO" + filePath);
      return null;
    }

    const jsonObj = StorageUtilities.getJsonObject(jsonFile);

    if (!jsonObj) {
      Log.unexpectedUndefined("GPVA" + filePath);
      return null;
    }

    return jsonObj;
  }

  static async loadPreviewMetadataFolder() {
    if (!this.previewMetadataFolder) {
      if (
        Database.local &&
        (CreatorToolsHost.fullLocalStorage ||
          !CreatorToolsHost.getVanillaContentRoot() ||
          !CreatorToolsHost.retrieveDataFromWebContentRoot)
      ) {
        const storage = Database.local.createStorage("res/latest/van/preview/metadata/");

        if (storage) {
          this.previewMetadataFolder = storage.rootFolder;
        }
      } else {
        const metadataStorage = HttpStorage.get(
          CreatorToolsHost.getVanillaContentRoot() + "res/latest/van/preview/metadata/"
        );

        if (!metadataStorage.rootFolder.isLoaded) {
          await metadataStorage.rootFolder.load();
        }

        this.previewMetadataFolder = metadataStorage.rootFolder;
      }
    }

    return this.previewMetadataFolder;
  }

  static async loadReleaseMetadataFolder() {
    if (!this.releaseMetadataFolder) {
      if (Database.local && (CreatorToolsHost.fullLocalStorage || !CreatorToolsHost.getVanillaContentRoot())) {
        const storage = Database.local.createStorage("res/latest/van/release/metadata/");

        if (storage) {
          this.releaseMetadataFolder = storage.rootFolder;
        }
      } else {
        const metadataStorage = HttpStorage.get(
          CreatorToolsHost.getVanillaContentRoot() + "res/latest/van/release/metadata/"
        );

        await metadataStorage.rootFolder.load();

        this.releaseMetadataFolder = metadataStorage.rootFolder;
      }
    }

    return this.releaseMetadataFolder;
  }

  static async getReleaseVanillaFolder() {
    if (Database.releaseVanillaFolder !== null) {
      return Database.releaseVanillaFolder;
    }

    if (Database.local && (CreatorToolsHost.fullLocalStorage || !CreatorToolsHost.getVanillaContentRoot())) {
      const storage = Database.local.createStorage("res/latest/van/release/");

      if (storage) {
        Database.releaseVanillaFolder = storage.rootFolder;
      }
    } else {
      const storage = HttpStorage.get(CreatorToolsHost.getVanillaContentRoot() + "res/latest/van/release/");

      Database.releaseVanillaFolder = storage.rootFolder;
    }

    if (Database.releaseVanillaFolder && !Database.releaseVanillaFolder.isLoaded) {
      await Database.releaseVanillaFolder.load();
    }

    return Database.releaseVanillaFolder;
  }

  static async getPreviewVanillaFolder() {
    if (Database.previewVanillaFolder !== null) {
      return Database.previewVanillaFolder;
    }

    if (Database.local && (CreatorToolsHost.fullLocalStorage || !CreatorToolsHost.getVanillaContentRoot())) {
      const storage = Database.local.createStorage("res/latest/van/preview/");

      if (storage) {
        Database.previewVanillaFolder = storage.rootFolder;
      }
    } else {
      const storage = HttpStorage.get(CreatorToolsHost.getVanillaContentRoot() + "res/latest/van/preview/");

      Database.previewVanillaFolder = storage.rootFolder;
    }

    if (Database.previewVanillaFolder && !Database.previewVanillaFolder.isLoaded) {
      await Database.previewVanillaFolder.load();
    }

    return Database.previewVanillaFolder;
  }

  static async getServeVanillaFolder() {
    if (Database.serveVanillaFolder !== null) {
      return Database.serveVanillaFolder;
    }

    if (Database.local && (CreatorToolsHost.fullLocalStorage || !CreatorToolsHost.getVanillaContentRoot())) {
      const storage = Database.local.createStorage("res/latest/van/serve/");

      if (storage) {
        Database.serveVanillaFolder = storage.rootFolder;
      }
    } else {
      const storage = HttpStorage.get(CreatorToolsHost.getVanillaContentRoot() + "res/latest/van/serve/");

      Database.serveVanillaFolder = storage.rootFolder;
    }

    if (Database.serveVanillaFolder && !Database.serveVanillaFolder.isLoaded) {
      await Database.serveVanillaFolder.load();
    }

    return Database.serveVanillaFolder;
  }

  static async getSamplesFolder() {
    if (Database.samplesFolder !== null) {
      return Database.samplesFolder;
    }

    if (Database.local && (CreatorToolsHost.fullLocalStorage || !CreatorToolsHost.getVanillaContentRoot())) {
      const storage = Database.local.createStorage("res/samples/microsoft/samples/");

      if (storage) {
        Database.samplesFolder = storage.rootFolder;
      }
    } else {
      const storage = HttpStorage.get(CreatorToolsHost.getVanillaContentRoot() + "res/samples/microsoft/samples/");

      Database.samplesFolder = storage.rootFolder;
    }

    if (Database.samplesFolder) {
      await Database.samplesFolder.load();
    }

    return Database.samplesFolder;
  }

  static async getReleaseVanillaBehaviorPackFolder() {
    if (Database.releaseVanillaBehaviorPackFolder !== null) {
      return Database.releaseVanillaBehaviorPackFolder;
    }

    if (Database.local && (CreatorToolsHost.fullLocalStorage || !CreatorToolsHost.getVanillaContentRoot())) {
      const storage = Database.local.createStorage("res/latest/van/release/behavior_pack/");

      if (storage) {
        Database.releaseVanillaBehaviorPackFolder = storage.rootFolder;
      }
    } else {
      const storage = HttpStorage.get(
        CreatorToolsHost.getVanillaContentRoot() + "res/latest/van/release/behavior_pack/"
      );

      Database.releaseVanillaBehaviorPackFolder = storage.rootFolder;
    }

    if (Database.releaseVanillaBehaviorPackFolder) {
      await Database.releaseVanillaBehaviorPackFolder.load();
    }

    return Database.releaseVanillaBehaviorPackFolder;
  }

  static async getReleaseVanillaResourcePackFolder() {
    if (Database.releaseVanillaResourcePackFolder !== null) {
      return Database.releaseVanillaResourcePackFolder;
    }

    if (Database.local && (CreatorToolsHost.fullLocalStorage || !CreatorToolsHost.getVanillaContentRoot())) {
      const storage = Database.local.createStorage("res/latest/van/release/resource_pack/");

      if (storage) {
        Database.releaseVanillaResourcePackFolder = storage.rootFolder;
      }
    } else {
      const storage = HttpStorage.get(
        CreatorToolsHost.getVanillaContentRoot() + "res/latest/van/release/resource_pack/"
      );

      Database.releaseVanillaResourcePackFolder = storage.rootFolder;
    }

    if (Database.releaseVanillaResourcePackFolder) {
      await Database.releaseVanillaResourcePackFolder.load();
    }

    return Database.releaseVanillaResourcePackFolder;
  }

  static async loadUx() {}

  static getComponentFormField(propertyName: string): IFormField | undefined {
    if (Database.uxCatalog === undefined || Database.uxCatalog === null) {
      Log.unexpectedNull();

      return undefined;
    }
    const componentForms = Database.uxCatalog;

    for (const formName in componentForms) {
      const form = componentForms[formName];

      // The catalog caches every loaded form, and some forms define no top-level fields.
      if (!form || !Array.isArray(form.fields)) {
        continue;
      }

      for (let i = 0; i < form.fields.length; i++) {
        const field = form.fields[i];

        if (field.id === propertyName || field.altId === propertyName) {
          return {
            form: form,
            field: field,
          };
        }
      }
    }

    return undefined;
  }

  static async getCommunitySchema(path: string) {
    path = path.toLowerCase();

    if (Database.schemaContents[path]) {
      return Database.schemaContents[path];
    }

    const schemaPath = "/" + Database.dataPath + "schemas/" + path;

    try {
      // @ts-ignore
      if (typeof window !== "undefined") {
        const response = await axios.get(
          Utilities.ensureEndsWithSlash(CreatorToolsHost.contentWebRoot) +
            Utilities.ensureNotStartsWithSlash(schemaPath)
        );

        Database.schemaContents[path] = response.data as object;

        if (!Database.schemaContents[path]) {
          Log.fail("Could not load schema '" + schemaPath + "'");
        }
        return Database.schemaContents[path];
      } else if (Database.local) {
        const result = await Database.local.readJsonFile(schemaPath);

        if (result !== null) {
          Database.schemaContents[path] = result as object;
          return Database.schemaContents[path];
        } else {
          Log.fail("Could not load schema '" + schemaPath + "'");
          return undefined;
        }
      } else {
        Log.fail("Unexpected database config (no database available) when trying to load schema for:" + path);
        return undefined;
      }
    } catch (e: any) {
      Log.fail(
        "Could not load Minecraft schema catalog: " +
          CreatorToolsHost.contentWebRoot +
          " - " +
          schemaPath +
          " " +
          e.toString()
      );
      return undefined;
    }
  }

  /**
   * Get a schema from the official schemas folder (public/schemas) rather than
   * the community schemas folder (public/res/latest/schemas).
   */
  static async getOfficialSchema(path: string): Promise<object | undefined> {
    path = path.toLowerCase();

    if (Database.officialSchemaContents[path]) {
      return Database.officialSchemaContents[path];
    }

    const schemaPath = "/schemas/" + path;

    try {
      // @ts-ignore
      if (typeof window !== "undefined") {
        const response = await axios.get(
          Utilities.ensureEndsWithSlash(CreatorToolsHost.contentWebRoot) +
            Utilities.ensureNotStartsWithSlash(schemaPath)
        );

        Database.officialSchemaContents[path] = response.data as object;

        if (!Database.officialSchemaContents[path]) {
          Log.verbose("Could not load official schema '" + schemaPath + "'");
        }
        return Database.officialSchemaContents[path];
      } else if (Database.local) {
        const result = await Database.local.readJsonFile(schemaPath);

        if (result !== null) {
          Database.officialSchemaContents[path] = result as object;
          return Database.officialSchemaContents[path];
        } else {
          Log.verbose("Could not load official schema '" + schemaPath + "'");
          return undefined;
        }
      } else {
        Log.verbose("Unexpected database config (no database available) when trying to load schema for:" + path);
        return undefined;
      }
    } catch (e: any) {
      // Schema not found is expected for many file types - don't log as error
      Log.verbose("Could not load official schema: " + schemaPath);
      return undefined;
    }
  }

  static async loadStable20ScriptTypes() {
    if (Database.stable20TypeDefs) {
      return;
    }

    try {
      // Check for browser-like environment (works in both main thread and web workers)

      // @ts-ignore
      if (typeof window !== "undefined") {
        const url = CreatorToolsHost.contentWebRoot + "data/typedefs.stable20.json";

        const response = await axios.get(url);

        // Check if we got HTML instead of JSON (can happen if contentRoot is wrong)
        if (typeof response.data === "string" && response.data.includes("<!DOCTYPE")) {
          throw new Error("Received HTML instead of JSON - check contentRoot: " + CreatorToolsHost.contentWebRoot);
        }

        Database.stable20TypeDefs = response.data;
      } else if (Database.local) {
        const result = await Database.local.readJsonFile("data/typedefs.stable20.json");
        if (result !== null) {
          Database.stable20TypeDefs = result as ITypeDefCatalog;
        }
      }
    } catch (e) {
      Log.fail("Could not load stable 2.0 Minecraft types catalog: " + e);
    }
  }

  static async loadStable10ScriptTypes() {
    if (Database.stable10TypeDefs) {
      return;
    }

    try {
      // @ts-ignore
      if (typeof window !== "undefined") {
        const response = await axios.get(CreatorToolsHost.contentWebRoot + "data/typedefs.stable10.json");

        Database.stable10TypeDefs = response.data;
      } else if (Database.local) {
        const result = await Database.local.readJsonFile("data/typedefs.stable10.json");
        if (result !== null) {
          Database.stable10TypeDefs = result as ITypeDefCatalog;
        }
      }
    } catch {
      Log.fail("Could not load stable 1.0 Minecraft types catalog.");
    }
  }

  static async getLibs() {
    if (Database.libs) {
      return Database.libs;
    }

    try {
      // @ts-ignore
      if (typeof window !== "undefined") {
        const response = await axios.get(CreatorToolsHost.contentWebRoot + "data/libs.json");

        Database.libs = response.data;
      } else if (Database.local) {
        const result = await Database.local.readJsonFile("data/libs.json");
        if (result !== null) {
          Database.libs = result as ITypeDefCatalog;
        }
      }
    } catch {
      Log.fail("Could not load libraries catalog.");
    }

    return Database.libs;
  }

  static async matchesVanillaPath(path: string) {
    Log.assert(typeof path === "string");

    const rpFolder = await Database.getReleaseVanillaResourcePackFolder();

    if (rpFolder && rpFolder.folderCount > 0) {
      path = Utilities.ensureStartsWithSlash(path);

      const folder = await rpFolder.getFolderFromRelativePath(StorageUtilities.getFolderPath(path));

      if (!folder) {
        return false;
      }

      const exists = await folder.exists();

      if (!exists) {
        return false;
      }

      const itemName = StorageUtilities.getBaseFromName(StorageUtilities.getLeafName(path)).toLowerCase();

      if (!folder.isLoaded) {
        await folder.load();
      }

      for (let fileName in folder.files) {
        if (fileName && StorageUtilities.getBaseFromName(fileName).toLowerCase() === itemName) {
          return true;
        }
      }
    } else {
      let res = await Database.matchesVanillaPathFromIndex(path);

      return res;
    }

    return false;
  }

  static async getVanillaPathList() {
    if (!Database.vanillaContentIndex) {
      await this.loadVanillaInfoData();
    }

    if (!Database.vanillaContentIndex) {
      return undefined;
    }

    const paths = [];

    for (const path of Database.vanillaContentIndex.items) {
      if (path.startsWith("/")) {
        paths.push(path);
      }
    }

    return paths;
  }

  static async matchesVanillaPathFromIndex(path: string) {
    if (!Database.vanillaContentIndex) {
      await this.loadVanillaInfoData();
    }

    if (!Database.vanillaContentIndex) {
      return false;
    }

    let result = Database.vanillaContentIndex.hasPathMatches(path);

    if (!result) {
      result = await Database.isVanillaToken(path);
    }

    if (!result) {
      path = Utilities.ensureStartsWithSlash(path);

      if (!path.startsWith("/resource_pack/")) {
        result = Database.vanillaContentIndex.hasPathMatches("/resource_pack" + path);

        if (!result) {
          result = await Database.isVanillaToken("/resource_pack" + path);

          if (!result) {
            if (!path.startsWith("/behavior_pack/")) {
              result = Database.vanillaContentIndex.hasPathMatches("/behavior_pack" + path);

              if (!result) {
                result = await Database.isVanillaToken("/behavior_pack" + path);
              }
            }
          }
        }
      }
    }

    return result;
  }

  static async isVanillaToken(path: string) {
    const matches = await Database.getVanillaMatches(path, true);

    if (matches && matches.length > 0) {
      return true;
    }

    return false;
  }

  /**
   * Whether an ID names a vanilla item or block, for checks like recipe ingredients where an ID
   * found in another vanilla category (an entity, a particle, a recipe) isn't valid. Many built-in
   * items have no item JSON, so the content index alone misses them; the shipped item catalog
   * covers those, and the index's item and block categories cover most legacy IDs the catalog
   * lacks. The rest are legacy item names that vanilla recipes still use as ingredients.
   */
  static async isVanillaItemOrBlock(id: string) {
    const itemIds = await Database.loadVanillaItemIds();

    if (itemIds.has(id) || Database.legacyIngredientItemIds.has(id)) {
      return true;
    }

    if (!Database.vanillaContentIndex) {
      await this.loadVanillaInfoData();
    }

    const matches = await Database.vanillaContentIndex?.getExactKeyMatches(id, [
      AnnotationCategory.itemTypeSource,
      AnnotationCategory.blockTypeSource,
    ]);

    return !!matches && matches.length > 0;
  }

  private static readonly legacyIngredientItemIds = new Set(["minecraft:boat", "minecraft:speckled_melon"]);

  static async loadVanillaItemIds(): Promise<Set<string>> {
    if (Database.vanillaItemIds) {
      return Database.vanillaItemIds;
    }

    if (!Database._vanillaItemIdsLoad) {
      Database._vanillaItemIdsLoad = (async () => {
        let catalog: { items?: { id: string }[] } | null = null;

        try {
          // @ts-ignore
          if (typeof window !== "undefined") {
            const response = await axios.get(CreatorToolsHost.contentWebRoot + "data/recipe-item-catalog.json");
            catalog = response?.data;
          } else if (Database.local) {
            catalog = (await Database.local.readJsonFile("data/recipe-item-catalog.json")) as any;
          }
        } catch (e) {
          Log.debug("Could not load the vanilla item catalog: " + e);
        }

        Database.vanillaItemIds = new Set((catalog?.items ?? []).map((item) => item.id));

        return Database.vanillaItemIds;
      })();
    }

    return await Database._vanillaItemIdsLoad;
  }

  static async getVanillaAll(withAnnotation?: AnnotationCategory[]) {
    if (!Database.vanillaContentIndex) {
      await this.loadVanillaInfoData();
    }

    if (!Database.vanillaContentIndex) {
      return undefined;
    }

    return Database.vanillaContentIndex.getAll(withAnnotation);
  }

  static async getVanillaMatches(path: string, wholeTermSearch?: boolean, withAnnotation?: AnnotationCategory[]) {
    if (!Database.vanillaContentIndex) {
      await this.loadVanillaInfoData();
    }

    if (!Database.vanillaContentIndex) {
      return undefined;
    }

    return await Database.vanillaContentIndex.getMatches(path, wholeTermSearch, withAnnotation);
  }

  static async getPreviewVanillaMatches(
    path: string,
    wholeTermSearch?: boolean,
    withAnnotation?: AnnotationCategory[]
  ) {
    if (!Database.previewVanillaContentIndex) {
      await this.loadPreviewVanillaInfoData();
    }

    if (!Database.previewVanillaContentIndex) {
      return undefined;
    }

    return await Database.previewVanillaContentIndex.getMatches(path, wholeTermSearch, withAnnotation);
  }

  static async getSamplesMatches(path: string, wholeTermSearch?: boolean, withAnnotation?: AnnotationCategory[]) {
    if (!Database.samplesContentIndex) {
      await this.loadSampleInfoData();
    }

    if (!Database.samplesContentIndex) {
      return undefined;
    }

    return await Database.samplesContentIndex.getMatches(path, wholeTermSearch, withAnnotation);
  }

  static async loadVanillaInfoData() {
    if (Database.vanillaInfoData) {
      return;
    }

    if (this._isLoadingVanillaInfoData) {
      const pendingLoad = this._pendingLoadVanillaInfoDataRequests;

      const prom = (resolve: (value: unknown) => void, reject: (reason?: any) => void) => {
        pendingLoad.push(resolve);
      };

      await new Promise(prom);
    } else {
      this._isLoadingVanillaInfoData = true;

      try {
        // @ts-ignore
        if (typeof window !== "undefined") {
          const response = await axios.get(CreatorToolsHost.contentWebRoot + "data/mci/release.mci.json.zip", {
            responseType: "arraybuffer",
            headers: {
              Accept: "application/octet-stream, application/json, text/plain, */*",
            },
          });

          if (response) {
            Database.vanillaInfoData = await ZipStorage.fromZipBytesToJsonObject(response.data);
          }
        } else if (Database.local) {
          const result = await Database.local.readJsonFile("data/mci/release.mci.json");
          if (result !== null) {
            Database.vanillaInfoData = result as IProjectInfoData;
          }
        }

        if (Database.vanillaInfoData && Database.vanillaInfoData.index && !Database.vanillaContentIndex) {
          Database.vanillaContentIndex = new ContentIndex();
          Database.vanillaContentIndex.loadFromData(Database.vanillaInfoData.index);
        }
      } catch (e) {
        Log.debug("Could not load vanilla metadata: " + e);
      }

      this._isLoadingVanillaInfoData = false;

      const pendingLoad = this._pendingLoadVanillaInfoDataRequests;
      this._pendingLoadVanillaInfoDataRequests = [];

      for (const prom of pendingLoad) {
        prom(undefined);
      }
    }
  }

  static async loadVanillaResourceDefinitions() {
    if (this._isLoadingVanillaResourceDefinition) {
      const pendingLoad = this._pendingLoadVanillaResourceDefinitionRequests;

      const prom = (resolve: (value: unknown) => void, reject: (reason?: any) => void) => {
        pendingLoad.push(resolve);
      };

      await new Promise(prom);
    } else {
      this._isLoadingVanillaResourceDefinition = true;

      const folder = await Database.getReleaseVanillaResourcePackFolder();

      if (folder) {
        const terrainTextureFile = await folder.getFileFromRelativePath("/textures/terrain_texture.json");
        const blocksFile = await folder.getFileFromRelativePath("/blocks.json");

        if (terrainTextureFile && blocksFile) {
          this.terrainTextureCatalog = await TerrainTextureCatalogDefinition.ensureOnFile(terrainTextureFile);
          this.blocksCatalog = await BlocksCatalogDefinition.ensureOnFile(blocksFile);
        }
      }

      this._isLoadingVanillaResourceDefinition = false;

      const pendingLoad = this._pendingLoadVanillaResourceDefinitionRequests;
      this._pendingLoadVanillaResourceDefinitionRequests = [];

      for (const prom of pendingLoad) {
        prom(undefined);
      }
    }
  }

  /**
   * Discover and register custom block / terrain-texture definitions and texture
   * PNG files from a set of resource pack folders.
   *
   * Used by the 3D renderers (WorldRenderer / VolumeEditor) so that custom
   * blocks defined by a Project or embedded in an .mcworld show up with their
   * real textures instead of falling back to plain gray cubes.
   *
   * Safe to call repeatedly; later calls merge into the existing maps. To
   * reset state when switching projects/worlds, call `clearCustomResources()`.
   */
  static async loadCustomResourcePackFolders(folders: (IFolder | undefined | null)[]): Promise<void> {
    for (const folder of folders) {
      if (!folder) continue;
      try {
        await this._loadCustomResourcePackFolder(folder);
      } catch (e) {
        Log.debug("Database.loadCustomResourcePackFolders: failed to load " + folder.fullPath + ": " + e);
      }
    }
  }

  private static async _loadCustomResourcePackFolder(folder: IFolder): Promise<void> {
    await folder.load();

    // Merge blocks.json (block-name → texture-id map per face)
    const blocksFile = await folder.getFileFromRelativePath("/blocks.json");
    if (blocksFile) {
      if (!blocksFile.isContentLoaded) {
        await blocksFile.loadContent();
      }
      const data = StorageUtilities.getJsonObject(blocksFile);
      if (data && typeof data === "object") {
        for (const key of Object.keys(data)) {
          if (key === "format_version") continue;
          const value = (data as any)[key];
          if (value && typeof value === "object") {
            this.customBlocksCatalog[key] = value as IBlockResource;
            const colon = key.indexOf(":");
            if (colon >= 0) {
              this.customBlocksCatalog[key.substring(colon + 1)] = value as IBlockResource;
            }
          }
        }
      }
    }

    // Merge terrain_texture.json (texture-id → file-path map)
    const ttFile = await folder.getFileFromRelativePath("/textures/terrain_texture.json");
    if (ttFile) {
      if (!ttFile.isContentLoaded) {
        await ttFile.loadContent();
      }
      const data = StorageUtilities.getJsonObject(ttFile);
      const textureData = data && (data as any).texture_data;
      if (textureData && typeof textureData === "object") {
        for (const key of Object.keys(textureData)) {
          const value = textureData[key];
          if (value && typeof value === "object") {
            this.customTerrainTextureCatalog[key] = value as ITerrainTextureDataItem;
          }
        }
      }
    }

    // Index every PNG under textures/ so BlockMeshFactory can look them up
    // by the canonical key terrain_texture.json uses (path with no extension).
    const texturesFolder = await folder.getFolderFromRelativePath("/textures");
    if (texturesFolder) {
      await this._indexCustomTextureFolder(texturesFolder, folder);
    }
  }

  private static async _indexCustomTextureFolder(folder: IFolder, rpRoot: IFolder): Promise<void> {
    await folder.load();
    const loadPromises: Promise<unknown>[] = [];
    for (const fileName of Object.keys(folder.files)) {
      const file = folder.files[fileName];
      if (!file) continue;
      const lower = fileName.toLowerCase();
      if (!(lower.endsWith(".png") || lower.endsWith(".tga"))) continue;
      const rel = file.getFolderRelativePath(rpRoot);
      if (!rel) continue;
      // Strip leading slash + file extension to match terrain_texture.json paths
      const key = rel.replace(/^\/+/, "").replace(/\.(png|tga)$/i, "");
      this.customTextureFiles.set(key, file);
      // Eagerly load the PNG bytes so BlockMeshFactory can synchronously
      // construct a blob: URL. The IFile contract is that `content` is null
      // until `loadContent()` resolves, and the texture URL resolver is
      // synchronous (Babylon.Texture takes a URL string up front).
      if (!file.isContentLoaded) {
        loadPromises.push(file.loadContent().catch(() => undefined));
      }
    }
    if (loadPromises.length > 0) {
      await Promise.all(loadPromises);
    }
    for (const subName of Object.keys(folder.folders)) {
      const sub = folder.folders[subName];
      if (sub) await this._indexCustomTextureFolder(sub, rpRoot);
    }
  }

  /**
   * Clears all custom resource-pack catalog state. Call when the active
   * project or world changes so we don't keep stale custom-block lookups
   * around from a previously-loaded project.
   */
  static clearCustomResources(): void {
    this.customBlocksCatalog = {};
    this.customTerrainTextureCatalog = {};
    this.customTextureFiles = new Map();
  }

  static async loadPreviewVanillaInfoData() {
    if (Database.previewVanillaContentIndex) {
      return;
    }

    if (this._isLoadingPreviewVanillaInfoData) {
      const pendingLoad = this._pendingLoadPreviewVanillaInfoDataRequests;

      const prom = (resolve: (value: unknown) => void, reject: (reason?: any) => void) => {
        pendingLoad.push(resolve);
      };

      await new Promise(prom);
    } else {
      this._isLoadingPreviewVanillaInfoData = true;

      try {
        // @ts-ignore
        if (typeof window !== "undefined") {
          const response = await axios.get(CreatorToolsHost.contentWebRoot + "data/mci/preview.mci.json.zip", {
            responseType: "arraybuffer",
            timeout: 30000,
            headers: {
              Accept: "application/octet-stream, application/json, text/plain, */*",
            },
          });

          if (response) {
            Database.previewVanillaInfoData = await ZipStorage.fromZipBytesToJsonObject(response.data);
          }
        } else if (Database.local) {
          const result = await Database.local.readJsonFile("data/mci/preview.mci.json");
          if (result !== null) {
            Database.previewVanillaInfoData = result as IProjectInfoData;
          }
        }

        if (
          Database.previewVanillaInfoData &&
          Database.previewVanillaInfoData.index &&
          !Database.previewVanillaContentIndex
        ) {
          Database.previewVanillaContentIndex = new ContentIndex();
          Database.previewVanillaContentIndex.loadFromData(Database.previewVanillaInfoData.index);
        }
      } catch (e: any) {
        Log.fail("Could not load preview vanilla metadata." + e.toString());
      }

      this._isLoadingPreviewVanillaInfoData = false;

      const pendingLoad = this._pendingLoadPreviewVanillaInfoDataRequests;
      this._pendingLoadPreviewVanillaInfoDataRequests = [];

      for (const prom of pendingLoad) {
        prom(undefined);
      }
    }
  }

  static async loadReleaseVanillaInfoHashes() {
    if (Database.releaseVanillaContentHashes) {
      return;
    }

    if (this._isLoadingReleaseVanillaHashes) {
      const pendingLoad = this._pendingLoadReleaseVanillaHashRequests;

      const prom = (resolve: (value: unknown) => void, reject: (reason?: any) => void) => {
        pendingLoad.push(resolve);
      };

      await new Promise(prom);
    } else {
      this._isLoadingReleaseVanillaHashes = true;

      try {
        // @ts-ignore
        if (typeof window !== "undefined") {
          const response = await axios.get(CreatorToolsHost.contentWebRoot + "data/mch/release.mch.json");

          if (response) {
            Database.releaseVanillaContentHashes = response.data;
          }
        } else if (Database.local) {
          const result = await Database.local.readJsonFile("data/mch/preview.mch.json");
          if (result !== null) {
            Database.releaseVanillaContentHashes = result as HashCatalog;
          }
        }
      } catch {
        // Log.fail("Could not load preview vanilla metadata.");
      }

      this._isLoadingReleaseVanillaHashes = false;

      const pendingLoad = this._pendingLoadReleaseVanillaHashRequests;
      this._pendingLoadReleaseVanillaHashRequests = [];

      for (const prom of pendingLoad) {
        prom(undefined);
      }
    }
  }

  static async loadSampleInfoData() {
    if (Database.samplesContentIndex) {
      return;
    }

    if (this._isLoadingSamples) {
      const pendingLoad = this._pendingLoadSamplesRequests;

      const prom = (resolve: (value: unknown) => void, reject: (reason?: any) => void) => {
        pendingLoad.push(resolve);
      };

      await new Promise(prom);
    } else {
      this._isLoadingSamples = true;

      try {
        // @ts-ignore
        if (typeof window !== "undefined") {
          const response = await axios.get(CreatorToolsHost.contentWebRoot + "data/mci/samples.mci.json");

          Database.samplesInfoData = response.data;
        } else if (Database.local) {
          const result = await Database.local.readJsonFile("data/mci/samples.mci.json");

          if (result !== null) {
            Database.samplesInfoData = result as IProjectInfoData;
          }
        }

        if (Database.samplesInfoData && Database.samplesInfoData.index && !Database.samplesContentIndex) {
          Database.samplesContentIndex = new ContentIndex();
          Database.samplesContentIndex.loadFromData(Database.samplesInfoData.index);
        }
      } catch {
        // Log.fail("Could not load preview vanilla metadata.");
      }

      this._isLoadingSamples = false;

      const pendingLoad = this._pendingLoadSamplesRequests;
      this._pendingLoadSamplesRequests = [];

      for (const prom of pendingLoad) {
        prom(undefined);
      }
    }
  }

  static async loadVanillaCatalog() {
    if (Database.isVanillaLoaded) {
      return;
    }

    try {
      // Check for browser-like environment (works in both main thread and web workers)

      // @ts-ignore
      if (typeof window !== "undefined") {
        const url = CreatorToolsHost.contentWebRoot + "data/mccat.json";

        const response = await axios.get(url);

        // Check if we got HTML instead of JSON (can happen if contentRoot is wrong)
        if (typeof response.data === "string" && response.data.includes("<!DOCTYPE")) {
          throw new Error("Received HTML instead of JSON - check contentRoot: " + CreatorToolsHost.contentWebRoot);
        }

        Database.vanillaCatalog = response.data;
      } else if (Database.local) {
        const result = await Database.local.readJsonFile("data/mccat.json");
        if (result !== null) {
          Database.vanillaCatalog = result as Catalog;
          // Log.debugAlert("Loaded catalog: " + Database.catalog.blockBaseTypes.length);
        }
      }

      if (Database.vanillaCatalog !== null) {
        Database.normalizeCatalog(Database.vanillaCatalog);

        for (let i = 0; i < Database.vanillaCatalog.blockBaseTypes.length; i++) {
          const blockBaseTypeData = Database.vanillaCatalog.blockBaseTypes[i];

          if (!blockBaseTypeData.n) {
            Log.debug(
              "Skipping blockBaseType at index " +
                i +
                " with missing name. Data: " +
                JSON.stringify(blockBaseTypeData).substring(0, 200)
            );
            continue; // Skip entries without a name
          }

          const baseTypeName = MinecraftUtilities.canonicalizeName(blockBaseTypeData.n);

          const blockBaseType = new BlockBaseType(baseTypeName);
          blockBaseType.data = blockBaseTypeData;

          if (blockBaseTypeData.abstract === undefined || blockBaseTypeData.abstract === false) {
            const newBlockType: IBlockTypeData = {
              n: blockBaseTypeData.n,
              lid: blockBaseTypeData.id,
              ic: blockBaseTypeData.ic,
              mc: blockBaseTypeData.mc,
              m: blockBaseTypeData.m,
            };

            const blockType = this.ensureBlockType(baseTypeName);
            blockType.data = newBlockType;
            blockType.baseType = blockBaseType;
          }

          if (blockBaseTypeData.variants !== undefined) {
            for (let j = 0; j < blockBaseTypeData.variants.length; j++) {
              const variantBlockTypeData = blockBaseTypeData.variants[j];

              let name = variantBlockTypeData.n;

              if (!name) {
                Log.debug(
                  "Skipping variant at index " +
                    j +
                    " of blockBaseType '" +
                    blockBaseTypeData.n +
                    "' with missing name. Data: " +
                    JSON.stringify(variantBlockTypeData).substring(0, 200)
                );
                continue; // Skip variants without a name
              }

              if (name.endsWith("_")) {
                name = name + (blockBaseTypeData.n || "");
              }

              const blockType = this.ensureBlockType(name);

              // Check if this block type already has a proper baseType with shape data
              // (i.e., it was created from a specific standalone entry like oak_stairs with sh:2)
              const existingShape = blockType.baseType?.shape;
              const hasSpecificBaseType = existingShape !== undefined && existingShape !== BlockShape.custom;

              if (hasSpecificBaseType) {
                // The block already has good shape data from a specific entry, skip this variant
                continue;
              }

              // Apply variant data
              if (!variantBlockTypeData.lid && blockBaseTypeData.id) {
                variantBlockTypeData.lid = blockBaseTypeData.id;
              }

              if (!variantBlockTypeData.ic && blockBaseTypeData.ic) {
                variantBlockTypeData.ic = blockBaseTypeData.ic;
              }

              if (!variantBlockTypeData.mc && blockBaseTypeData.mc) {
                variantBlockTypeData.mc = blockBaseTypeData.mc;
              }

              blockType.data = variantBlockTypeData;
              blockType.baseType = blockBaseType;
            }
          }
        }

        await Database.extendCatalog();

        Database.isVanillaLoaded = true;
      }
    } catch (e) {
      Log.fail("Could not load Minecraft types catalog. " + e);
    }
  }

  /**
   * Normalizes a catalog from the old unabbreviated format (name, icon, mapColor, shape)
   * to the current abbreviated format (n, ic, mc, sh). This allows loading catalogs
   * produced by older tooling or external repos that haven't migrated yet.
   */
  private static normalizeCatalog(catalog: Catalog) {
    for (const entry of catalog.blockBaseTypes) {
      const e = entry as any;

      if (!entry.n && e.name) {
        entry.n = e.name;
      }
      if (!entry.ic && e.icon) {
        entry.ic = e.icon;
      }
      if (!entry.mc && e.mapColor) {
        entry.mc = e.mapColor;
      }
      if (entry.sh === undefined && e.shape !== undefined) {
        entry.sh = e.shape;
      }
      if (!entry.t && e.title) {
        entry.t = e.title;
      }

      if (entry.variants) {
        for (const variant of entry.variants) {
          const v = variant as any;

          if (!variant.n && v.name) {
            variant.n = v.name;
          }
          if (!variant.ic && v.icon) {
            variant.ic = v.icon;
          }
          if (!variant.mc && v.mapColor) {
            variant.mc = v.mapColor;
          }
          if (variant.lid === undefined && v.id !== undefined) {
            variant.lid = v.id;
          }
        }
      }
    }
  }

  private static async extendCatalog() {
    const blockMetatadata = await Database.getBlocksMetadata();

    if (blockMetatadata && Database.vanillaCatalog) {
      for (const blockMetaDef of blockMetatadata.data_items) {
        const blockType = this.ensureBlockType(blockMetaDef.name);

        if (blockType && blockMetaDef) {
          if (blockMetaDef.raw_id !== undefined && blockType.numericId === undefined) {
            blockType.numericId = blockMetaDef.raw_id;
          }

          if (blockMetaDef.properties) {
            for (const prop of blockMetaDef.properties) {
              let propName = prop.name;
              if (propName && blockMetatadata.block_properties) {
                for (const propDef of blockMetatadata.block_properties) {
                  if (propDef.name === propName) {
                    blockType.ensurePropertyDefinition(propName, propDef);
                    break;
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
