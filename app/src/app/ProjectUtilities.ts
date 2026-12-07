// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import StorageUtilities from "../storage/StorageUtilities";
import MinecraftUtilities from "../minecraft/MinecraftUtilities";
import Project, { FolderContext } from "./Project";
import { ProjectItemType, ProjectItemStorageType, ProjectItemCreationType } from "./IProjectItemData";
import Database from "../minecraft/Database";
import Log from "../core/Log";
import Utilities from "../core/Utilities";
import { ProjectEditPreference, ProjectFocus, ProjectScriptLanguage } from "./IProjectData";
import BehaviorManifestDefinition from "../minecraft/BehaviorManifestDefinition";
import NpmPackageDefinition from "../devproject/NpmPackageDefinition";
import VsCodeLaunchDefinition from "../devproject/VsCodeLaunchDefinition";
import ResourceManifestDefinition from "../minecraft/ResourceManifestDefinition";
import ISnippet from "./ISnippet";
import IGalleryItem from "./IGalleryItem";
import IFolder from "../storage/IFolder";
import FolderMoveError from "../storage/FolderMoveError";
import IFile, { FileUpdateType } from "../storage/IFile";
import ProjectItemUtilities from "./ProjectItemUtilities";
import { PackType } from "../minecraft/Pack";
import BlockTypeDefinition from "../minecraft/BlockTypeDefinition";
import { IAnnotatedValue } from "../core/AnnotatedValue";
import ProjectItem from "./ProjectItem";
import ProjectUpdateRunner from "../updates/ProjectUpdateRunner";
import ProjectStandard from "./ProjectStandard";
import ProjectAutogeneration from "./ProjectAutogeneration";
import TypeScriptDefinition from "../minecraft/TypeScriptDefinition";
import { constants } from "../core/Constants";
import ProjectContent from "./ProjectContent";
import TerrainTextureCatalogDefinition from "../minecraft/TerrainTextureCatalogDefinition";
import { IBlockResource } from "../minecraft/IBlocksCatalog";
import type { PackageJSON } from "@npm/types";
import { GeneratedWithTool, GeneratedWithTools } from "../minecraft/ManifestGeneratedWith";
import type { IToolCommandContext } from "./toolcommands/IToolCommandContext";
import MCWorld from "../minecraft/MCWorld";
import SemanticVersion from "../core/versioning/SemanticVersion";
import { getManifestVersionValue } from "../core/versioning/MinecraftVersionRules";

const behaviorPackFolderHints = ["behavior_pack", "/bp/", "/bps/"];

const resourcePackFolderHints = ["resource_pack", "/rp/", "/rps/"];

export enum NewEntityTypeAddMode {
  baseId,
}

export enum NewItemTypeAddMode {
  baseId,
}

export enum ProjectMetaCategory {
  mix = 0,
  worldTemplate = 1,
  texturePack = 2,
  addOn = 3,
  skinPack = 4,
  persona = 5,
}

/** The default packs' UUIDs and versions as their manifests have them; see ProjectUtilities.holdManifests. */
export interface ICommittedDefaultPacks {
  behaviorPackUniqueId: string;
  behaviorPackVersion: number[];
  resourcePackUniqueId: string;
  resourcePackVersion: number[];
}

/** A JSON file in the project, parsed for an edit; see ProjectUtilities.editProjectJsonFiles. */
interface IEditableJsonFile {
  itemType: ProjectItemType;
  file: IFile;
  projectPath: string;
  isInWorld: boolean;
  definition: any;
}

export default class ProjectUtilities {
  static async ensureContentInDefaultScriptFile(
    project: Project,
    signatureToken: string,
    content: string,
    placeAtBottom?: boolean
  ) {
    const defaultScriptFile = await project.getDefaultScriptsFile();

    if (defaultScriptFile) {
      if (!defaultScriptFile.isContentLoaded) {
        await defaultScriptFile.loadContent();
      }

      if (typeof defaultScriptFile.content === "string" && defaultScriptFile.content.length > 0) {
        if (defaultScriptFile.content.indexOf(signatureToken) < 0) {
          let newContent = defaultScriptFile.content;

          if (!placeAtBottom) {
            newContent = content + newContent;
          } else {
            newContent = newContent + content;
          }

          defaultScriptFile.setContent(newContent);

          await defaultScriptFile.saveContent();
        }
      }
    }
  }

  static async getDefaultFolderForPack(project: Project, packType: PackType) {
    if (packType === PackType.behavior) {
      return await project.getDefaultBehaviorPackFolder();
    } else if (packType === PackType.resource) {
      return await project.getDefaultResourcePackFolder();
    } else if (packType === PackType.skin) {
      return await project.getDefaultSkinPackFolder();
    } else if (packType === PackType.design) {
      return await project.getDefaultSkinPackFolder();
    }

    throw new Error();
  }

  static getSimplifiedProjectName(projectName: string) {
    // strip out a trailing -xxxxxx (dash + 6 chars) that is used in Electron file-system based project names
    let lastDash = projectName.lastIndexOf("-");

    if (lastDash >= 2 && lastDash === projectName.length - 7) {
      return projectName.substring(0, projectName.length - 7);
    }

    return projectName;
  }

  static getPackTypeName(packType: PackType) {
    switch (packType) {
      case PackType.behavior:
        return "Behavior";
      case PackType.resource:
        return "Resource";
      case PackType.skin:
        return "Skin";
      default:
        return "Unknown";
    }
  }

  static async ensureJsonItem(project: Project, jsonContent: string, fileName: string) {
    if (!project.projectFolder) {
      return undefined;
    }

    const typeInfo = ProjectItemUtilities.inferTypeFromJsonContent(jsonContent, fileName);

    let packType = typeInfo.packType;

    if (packType === undefined) {
      packType = PackType.behavior;
    }

    const baseFolder = await ProjectItemUtilities.getDefaultFolderForType(project, typeInfo.itemType);

    if (!baseFolder) {
      return undefined;
    }

    let folderPath = baseFolder.getFolderRelativePath(project.projectFolder);

    if (folderPath === undefined) {
      return undefined;
    }

    fileName = StorageUtilities.getUniqueChildFolderName(fileName, baseFolder);

    const contentFile = baseFolder.ensureFile(fileName);
    contentFile.setContent(jsonContent);
    contentFile.saveContent();

    const relPath = contentFile.getFolderRelativePath(project.projectFolder as IFolder);

    if (relPath !== undefined) {
      return project.ensureItemByProjectPath(
        relPath,
        ProjectItemStorageType.singleFile,
        fileName,
        typeInfo.itemType,
        FolderContext.unknown,
        undefined,
        ProjectItemCreationType.normal
      );
    }

    return undefined;
  }

  static getItemsFromSearch(project: Project, searchResults: IAnnotatedValue[] | undefined) {
    if (searchResults === undefined) {
      return [];
    }

    const searchItems: ProjectItem[] = [];

    for (const val of searchResults) {
      for (const item of project.items) {
        if (item.projectPath && val.value === item.projectPath) {
          searchItems.push(item);
        }
      }
    }

    return searchItems;
  }

  static isBehaviorPackRelated(folderName: string) {
    for (const hint of behaviorPackFolderHints) {
      if (folderName.toLowerCase().indexOf(hint) >= 0) {
        return true;
      }
    }

    return false;
  }

  static isResourcePackRelated(folderName: string) {
    for (const hint of resourcePackFolderHints) {
      if (folderName.toLowerCase().indexOf(hint) >= 0) {
        return true;
      }
    }

    return false;
  }

  static inferJsonProjectItemTypeFromExtension(path: string): ProjectItemType {
    const extension = StorageUtilities.getTypeFromName(path).toLowerCase();

    switch (extension) {
      case "json":
        return ProjectItemType.unknownJson;
      case "mcaddon":
        return ProjectItemType.MCAddon;
      case "mcpack":
        return ProjectItemType.MCPack;
      case "mcworld":
        return ProjectItemType.MCWorld;
      case "mctemplate":
        return ProjectItemType.MCTemplate;
      case "mcproject":
        return ProjectItemType.MCProject;
      case "tga":
      case "png":
      case "jpg":
        return ProjectItemType.texture;
      case "ogg":
      case "fsb":
      case "mp3":
        return ProjectItemType.audio;
    }

    return ProjectItemType.unknown;
  }

  static inferJsonProjectItemTypeFromPath(path: string): ProjectItemType {
    const lowerPath = path.toLowerCase();

    if (this.isBehaviorPackRelated(lowerPath)) {
      if (lowerPath.indexOf("/biomes/") >= 0) {
        return ProjectItemType.biomeBehavior;
      }
      if (lowerPath.indexOf("/entities/") >= 0) {
        return ProjectItemType.entityTypeBehavior;
      }
      if (lowerPath.indexOf("/items/") >= 0) {
        return ProjectItemType.itemTypeBehavior;
      }
      if (lowerPath.indexOf("/animation_controllers/") >= 0) {
        return ProjectItemType.animationControllerBehaviorJson;
      }
      if (lowerPath.indexOf("/animations/") >= 0) {
        return ProjectItemType.animationBehaviorJson;
      }
    }

    if (this.isResourcePackRelated(lowerPath)) {
      if (lowerPath.indexOf("/animation_controllers/") >= 0) {
        return ProjectItemType.animationControllerResourceJson;
      }
      if (lowerPath.indexOf("/animations/") >= 0) {
        return ProjectItemType.animationResourceJson;
      }
      if (lowerPath.indexOf("/attachables/") >= 0) {
        return ProjectItemType.attachableResourceJson;
      }
      if (lowerPath.indexOf("/biomes/") >= 0) {
        return ProjectItemType.biomeResource;
      }
      if (lowerPath.indexOf("/entity/") >= 0) {
        return ProjectItemType.entityTypeResource;
      }
      if (lowerPath.indexOf("/entity/") >= 0) {
        return ProjectItemType.entityTypeResource;
      }

      if (lowerPath.endsWith("/blocks.json")) {
        return ProjectItemType.blocksCatalogResourceJson;
      }
      if (lowerPath.endsWith("/sounds.json")) {
        return ProjectItemType.soundDefinitionCatalog;
      }
      if (lowerPath.endsWith("/biomes_client.json")) {
        return ProjectItemType.biomesClientCatalogResource;
      }
    }

    if (lowerPath.indexOf("/fogs/") >= 0) {
      return ProjectItemType.fogResourceJson;
    }

    // Check for texture_set.json BEFORE /models/ check - texture_set files can exist in /models/ folders
    // (e.g., /textures/models/armor/chain_1.texture_set.json)
    if (lowerPath.indexOf(".texture_set.json") >= 0) {
      return ProjectItemType.textureSetJson;
    }

    if (lowerPath.indexOf("/models/") >= 0) {
      return ProjectItemType.modelGeometryJson;
    }

    if (lowerPath.indexOf("/particles/") >= 0) {
      return ProjectItemType.particleJson;
    }

    if (lowerPath.indexOf("/render_controllers/") >= 0) {
      return ProjectItemType.renderControllerJson;
    }

    if (lowerPath.indexOf("/sounds/") >= 0) {
      if (lowerPath.indexOf("music_definitions.json") >= 0) {
        return ProjectItemType.musicDefinitionJson;
      }
      if (lowerPath.indexOf("sound_definitions.json") >= 0) {
        return ProjectItemType.soundDefinitionCatalog;
      }

      return this.inferJsonProjectItemTypeFromExtension(path);
    }

    if (lowerPath.indexOf("/textures/") >= 0) {
      if (lowerPath.indexOf("flipbook_textures.json") >= 0) {
        return ProjectItemType.flipbookTexturesJson;
      }
      if (lowerPath.indexOf("item_texture.json") >= 0) {
        return ProjectItemType.itemTextureJson;
      }
      if (lowerPath.indexOf("terrain_texture.json") >= 0) {
        return ProjectItemType.terrainTextureCatalogResourceJson;
      }

      if (lowerPath.indexOf("texture_list.json") >= 0) {
        return ProjectItemType.textureListJson;
      }

      if (lowerPath.indexOf(".texture_set.json") >= 0) {
        return ProjectItemType.textureSetJson;
      }

      if (
        lowerPath.indexOf("/ui/") >= 0 &&
        this.inferJsonProjectItemTypeFromExtension(path) === ProjectItemType.texture
      ) {
        return ProjectItemType.uiTexture;
      }

      return this.inferJsonProjectItemTypeFromExtension(path);
    }

    if (lowerPath.indexOf("/loot_tables/") >= 0) {
      return ProjectItemType.lootTableBehavior;
    }

    if (lowerPath.indexOf("/recipes/") >= 0) {
      return ProjectItemType.recipeBehavior;
    }

    if (lowerPath.indexOf("/spawn_rules/") >= 0) {
      return ProjectItemType.spawnRuleBehavior;
    }

    if (lowerPath.indexOf("/trading/") >= 0) {
      return ProjectItemType.tradingBehaviorJson;
    }

    return this.inferJsonProjectItemTypeFromExtension(path);
  }

  /**
   * Attempts to infer a project item type using the top-level keys present in a JSON object.
   * Falls back to unknown when no meaningful match is found.
   */
  static inferJsonProjectItemTypeFromContent(json: any): ProjectItemType {
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return ProjectItemType.unknownJson;
    }

    const metadataKeys = new Set(["format_version", "minecraft:format_version"]);
    const rootKeys = Object.keys(json).filter((key) => !metadataKeys.has(key.toLowerCase()));

    if (rootKeys.length === 0) {
      return ProjectItemType.unknownJson;
    }

    const normalizedKeys = rootKeys.map((key) => key.toLowerCase());

    const directMappings: { [key: string]: ProjectItemType } = {
      "minecraft:block": ProjectItemType.blockTypeBehavior,
      "minecraft:item": ProjectItemType.itemTypeBehavior,
      "minecraft:entity": ProjectItemType.entityTypeBehavior,
      "minecraft:spawn_rules": ProjectItemType.spawnRuleBehavior,
      "minecraft:spawn_groups": ProjectItemType.spawnGroupJson,
      "minecraft:loot_table": ProjectItemType.lootTableBehavior,
      "minecraft:feature": ProjectItemType.featureBehavior,
      "minecraft:feature_rules": ProjectItemType.featureRuleBehavior,
      "minecraft:trading": ProjectItemType.tradingBehaviorJson,
      "minecraft:dialogue": ProjectItemType.dialogueBehaviorJson,
      "minecraft:volume": ProjectItemType.volumeBehaviorJson,
      "minecraft:behavior_tree": ProjectItemType.behaviorTreeJson,
      "minecraft:aim_assist_category": ProjectItemType.aimAssistCategoryJson,
      "minecraft:aim_assist_preset": ProjectItemType.aimAssistPresetJson,
      "minecraft:dimension": ProjectItemType.dimensionJson,
      "minecraft:structure": ProjectItemType.jigsawStructure,
      "minecraft:structure_set": ProjectItemType.jigsawStructureSet,
      "minecraft:template_pool": ProjectItemType.jigsawTemplatePool,
      "minecraft:processor_list": ProjectItemType.jigsawProcessorList,
      "minecraft:biome": ProjectItemType.biomeBehavior,
      "minecraft:client_entity": ProjectItemType.entityTypeResource,
      "minecraft:attachable": ProjectItemType.attachableResourceJson,
      "minecraft:fog_settings": ProjectItemType.fogResourceJson,
      "minecraft:geometry": ProjectItemType.modelGeometryJson,
      "minecraft:block_culling": ProjectItemType.blockCulling,
      particle_effect: ProjectItemType.particleJson,
      render_controllers: ProjectItemType.renderControllerJson,
      "minecraft:render_controller": ProjectItemType.renderControllerJson,
      "minecraft:texture_set": ProjectItemType.textureSetJson,
      "minecraft:atmospherics": ProjectItemType.atmosphericsJson,
      "minecraft:pbr": ProjectItemType.pbrJson,
      "minecraft:point_lights": ProjectItemType.pointLightsJson,
      "minecraft:water": ProjectItemType.waterJson,
      "minecraft:shadows": ProjectItemType.shadowsJson,
      "minecraft:uniforms": ProjectItemType.uniformsJson,
      uniforms: ProjectItemType.uniformsJson,
      "minecraft:renderer": ProjectItemType.rendererJson,
      renderer: ProjectItemType.rendererJson,
      lods: ProjectItemType.lodJson,
      "minecraft:lods": ProjectItemType.lodJson,
      loading_messages: ProjectItemType.loadingMessagesJson,
      splashes: ProjectItemType.splashesJson,
      "minecraft:font": ProjectItemType.fontMetadataJson,
      font_metadata: ProjectItemType.fontMetadataJson,
      emoticons: ProjectItemType.emoticonsJson,
      "minecraft:emoticons": ProjectItemType.emoticonsJson,
      contents: ProjectItemType.contentsJson,
      "minecraft:contents": ProjectItemType.contentsJson,
    };

    for (const key of normalizedKeys) {
      const direct = directMappings[key];
      if (direct !== undefined) {
        return direct;
      }
    }

    // Check for legacy geometry format (format_version 1.8.0) where keys are like "geometry.bat", "geometry.pig"
    for (const key of normalizedKeys) {
      if (key.startsWith("geometry.")) {
        return ProjectItemType.modelGeometryJson;
      }
    }

    return ProjectItemType.unknownJson;
  }

  static getItemFromAnnotatedValue(project: Project, value: IAnnotatedValue) {
    for (const item of project.items) {
      if (item.projectPath === value.value) {
        return item;
      }
    }

    return undefined;
  }

  static async isVibrantVisualsCompatible(project: Project) {
    for (const item of project.items) {
      if (!item.isContentLoaded) {
        await item.loadContent();
      }

      if (item.primaryFile) {
        const manifestJson = await ResourceManifestDefinition.ensureOnFile(item.primaryFile);

        if (manifestJson && manifestJson.capabilities && manifestJson.capabilities.includes("pbr")) {
          return true;
        }
      }
    }

    return false;
  }

  static isVibrantVisualsEnhanced(project: Project) {
    for (const item of project.items) {
      if (ProjectItemUtilities.isVibrantVisualsRelated(item)) {
        return true;
      }
    }

    return false;
  }

  static async ensureDefaultItems(project: Project) {
    if (project.focus === ProjectFocus.gameTests && project.projectFolder !== null) {
      const bpFolder = await project.ensureDefaultBehaviorPackFolder();

      const defaultPath = bpFolder.getFolderRelativePath(project.projectFolder);

      let pi = project.ensureItemByTag(
        "gametestjs",
        "Test",
        ProjectItemType.testJs,
        defaultPath + "scripts/test.js",
        ProjectItemStorageType.singleFile
      );

      let file = await pi.loadFileContent();

      if (file !== null) {
        let content = "";
        if (project.preferredScriptLanguage === ProjectScriptLanguage.typeScript) {
          content = ProjectContent.getDefaultTestTypeScript(this.name, StorageUtilities.getBaseFromName("test"));
        } else {
          content = ProjectContent.getDefaultTestJavaScript(this.name, StorageUtilities.getBaseFromName("test"));
        }

        file.setContent(content);
      }

      await project.ensureJsIndexFile();

      pi = project.ensureItemByTag(
        "manifestjson",
        "manifest",
        ProjectItemType.behaviorPackManifestJson,
        defaultPath + "manifest.json",
        ProjectItemStorageType.singleFile,
        ProjectItemCreationType.generated
      );

      pi = project.ensureItemByTag(
        "gameteststructure",
        "Basic",
        ProjectItemType.structure,
        defaultPath + "structures/gametests/basic.mcstructure",
        ProjectItemStorageType.singleFile
      );

      file = await pi.loadFileContent();

      if (file !== null) {
        const result = ProjectContent.generateDefaultStructure();

        if (result !== undefined) {
          file.setContent(result);
        }
      }
    }
  }

  static hasEntities(project: Project) {
    const projectItems = project.getItemsByType(ProjectItemType.entityTypeBehavior);
    if (projectItems.length > 0) {
      return true;
    }

    const projectItemsResource = project.getItemsByType(ProjectItemType.entityTypeResource);
    if (projectItemsResource.length > 0) {
      return true;
    }

    return false;
  }

  static hasBlocks(project: Project) {
    const projectItems = project.getItemsByType(ProjectItemType.blockTypeBehavior);
    if (projectItems.length > 0) {
      return true;
    }

    return false;
  }

  /**
   * Discover and register every custom block in `project` so that the 3D
   * renderer can resolve their textures.
   *
   * **Why this lives on ProjectUtilities (not Database):** the project model
   * already enumerates block items via `getItemsByType(blockTypeBehavior)`
   * and `BlockTypeDefinition.getTextureItems()` already follows the dependency
   * graph (BP → RP terrain_texture.json → texture file). Re-implementing
   * pack discovery on Database would duplicate that logic and would miss
   * things the project model handles (linked sub-packs, project-specific
   * layouts, etc.). This method is the thin glue that hands the resolved
   * texture data to `Database.customBlocksCatalog` /
   * `Database.customTerrainTextureCatalog` / `Database.customTextureFiles`
   * for the 3D renderer to consume.
   *
   * For modern (1.20.60+) custom blocks the RP `blocks.json` typically only
   * contains `{"sound":...}` with no `textures` field — the texture binding
   * lives in the BP's `minecraft:material_instances`. This method synthesises
   * a `customBlocksCatalog` entry with the resolved texture so that
   * `ProjectDefinitionUtilities.getVanillaBlockTexture()` can return a path
   * for those blocks. It also registers the resolved texture file bytes into
   * `Database.customTextureFiles` for the BlockMeshFactory data-URI resolver.
   *
   * Existing entries (e.g. loaded by `Database.loadCustomResourcePackFolders`
   * from an RP `blocks.json` that DID have `textures`) take priority — this
   * method only fills in what's missing.
   *
   * Safe to call repeatedly; later calls merge into the existing maps.
   */
  static async loadCustomBlocksFromProject(project: Project): Promise<void> {
    const blockItems = project.getItemsByType(ProjectItemType.blockTypeBehavior);

    for (const item of blockItems) {
      try {
        await ProjectUtilities._registerCustomBlockFromProjectItem(item, project);
      } catch (e) {
        Log.debug("ProjectUtilities.loadCustomBlocksFromProject: failed for " + item.projectPath + ": " + e);
      }
    }
  }

  private static async _registerCustomBlockFromProjectItem(item: ProjectItem, project: Project): Promise<void> {
    const file = item.primaryFile;
    if (!file) return;

    if (!item.isContentLoaded) {
      await item.loadContent();
    }
    await item.ensureDependencies();

    const blockDef = await BlockTypeDefinition.ensureOnFile(file);
    if (!blockDef) return;

    const blockTypeId = blockDef.id;
    if (!blockTypeId) return;

    // Synthesize a `textures` field on the customBlocksCatalog entry from the
    // BP's material_instances component if the RP entry lacks one. This is the
    // modern (1.20.60+) custom-block pattern: textures live in BP, RP just has
    // `{"sound":...}`.
    const existing = (Database.customBlocksCatalog[blockTypeId] as
      | (IBlockResource & { textures?: unknown })
      | undefined) ?? { sound: "stone" };

    if (!(existing as { textures?: unknown }).textures) {
      const matInstancesComponent = blockDef.getComponent("minecraft:material_instances");
      const matInstancesData = matInstancesComponent?.getData();
      if (matInstancesData && typeof matInstancesData === "object" && !Array.isArray(matInstancesData)) {
        const mi = matInstancesData as unknown as { [face: string]: { texture?: string } | string };
        const wildcardEntry = mi["*"];
        const wildcardTex =
          typeof wildcardEntry === "string"
            ? wildcardEntry
            : wildcardEntry && typeof wildcardEntry === "object"
              ? (wildcardEntry as { texture?: string }).texture
              : undefined;

        const resolveFace = (face: string): string | undefined => {
          const entry = mi[face];
          if (!entry) return wildcardTex;
          if (typeof entry === "string") return entry;
          if (typeof entry === "object") {
            return (entry as { texture?: string }).texture ?? wildcardTex;
          }
          return wildcardTex;
        };

        const upTex = resolveFace("up") ?? wildcardTex;
        const downTex = resolveFace("down") ?? wildcardTex;
        const sideTex = resolveFace("side") ?? resolveFace("north") ?? resolveFace("east") ?? wildcardTex;

        if (upTex || downTex || sideTex) {
          (existing as { textures?: unknown }).textures = {
            up: upTex,
            down: downTex,
            side: sideTex,
          };
        }
      }
    }

    Database.customBlocksCatalog[blockTypeId] = existing as IBlockResource;
    const colon = blockTypeId.indexOf(":");
    if (colon >= 0) {
      Database.customBlocksCatalog[blockTypeId.substring(colon + 1)] = existing as IBlockResource;
    }

    // Register every texture this block resolves to in customTextureFiles so
    // BlockMeshFactory._resolveTextureUrl can find the raw PNG bytes and turn
    // them into a data: URI (the CSP forbids blob: URLs). Uses the project's
    // own dependency-graph walker (BlockTypeDefinition.getTextureItems)
    // rather than scanning the filesystem ourselves.
    const textureItems = await blockDef.getTextureItems(item, project);

    if (textureItems) {
      for (const texturePath of Object.keys(textureItems)) {
        const textureItem = textureItems[texturePath];
        if (!textureItem) continue;

        const textureFile = textureItem.primaryFile;
        if (!textureFile) continue;

        if (!textureFile.isContentLoaded) {
          try {
            await textureFile.loadContent();
          } catch (_e) {
            continue;
          }
        }

        if (!(textureFile.content instanceof Uint8Array)) continue;

        // `texturePath` from getTextureItems is the entry's path relative to
        // the RP root, with no extension — exactly the key BlockMeshFactory
        // looks up.
        const key = texturePath.replace(/^\/+/, "").replace(/\.(png|tga|jpg|jpeg)$/i, "");
        Database.customTextureFiles.set(key, textureFile);
      }
    }

    // Register the project's terrain_texture.json entries so the texture IDs
    // referenced by material_instances ("twqpeux", "xsxyhnv", etc.) resolve
    // to a real path through ProjectDefinitionUtilities.getVanillaBlockTexture.
    // We pull these from any terrainTextureCatalogResourceJson child items of
    // the block item — same items getTextureItems already walked.
    if (item.childItems) {
      for (const childRef of item.childItems) {
        const child = childRef.childItem;
        if (child.itemType !== ProjectItemType.terrainTextureCatalogResourceJson) continue;
        if (!child.isContentLoaded) {
          try {
            await child.loadContent();
          } catch (_e) {
            continue;
          }
        }
        if (!child.primaryFile) continue;
        const catalog = await TerrainTextureCatalogDefinition.ensureOnFile(child.primaryFile);
        if (!catalog || !catalog.data || !catalog.data.texture_data) continue;
        for (const textureId of Object.keys(catalog.data.texture_data)) {
          // Merge — RP-loaded catalog entries take priority (set earlier in
          // Database.loadCustomResourcePackFolders).
          if (!Database.customTerrainTextureCatalog[textureId]) {
            Database.customTerrainTextureCatalog[textureId] = catalog.data.texture_data[textureId];
          }
        }
      }
    }
  }

  static hasItems(project: Project) {
    const projectItems = project.getItemsByType(ProjectItemType.itemTypeBehavior);
    if (projectItems.length > 0) {
      return true;
    }

    return false;
  }

  static async hasDocumentationMetadata(folder: IFolder, depth?: number) {
    await folder.load();

    for (const folderName in folder.folders) {
      if (
        folderName === "checkpoint_input" ||
        folderName === "metadata" ||
        folderName === "type_definitions" ||
        folderName === "typedefs"
      ) {
        return true;
      }

      if (depth === undefined || depth < 5) {
        const isMetadata = await ProjectUtilities.hasDocumentationMetadata(folder, depth ? depth + 1 : 1);

        if (isMetadata) {
          return true;
        }
      }
    }

    return false;
  }

  static async prepareProjectForDocumentation(project: Project) {
    await project.ensureProjectFolder();

    if (!project.projectFolder) {
      return;
    }

    const hasMetadata = await ProjectUtilities.hasDocumentationMetadata(project.projectFolder);

    if (hasMetadata) {
      return;
    }

    const result = await Database.loadPreviewMetadataFolder();

    if (result) {
      project.accessoryFolders = [result];
    }
  }

  static async getBaseBehaviorPackPath(project: Project) {
    const bpFolder = await project.ensureDefaultBehaviorPackFolder();

    if (project.projectFolder === null) {
      return undefined;
    }

    const defaultPath = bpFolder.getFolderRelativePath(project.projectFolder);

    return defaultPath;
  }

  static async getBaseResourcePackPath(project: Project) {
    const rpFolder = await project.ensureDefaultResourcePackFolder();

    if (project.projectFolder === null) {
      return undefined;
    }

    const defaultPath = rpFolder.getFolderRelativePath(project.projectFolder);

    return defaultPath;
  }

  /**
   * Sets the project's script entry point and copies it to the script module of the default behavior pack
   * manifest, in every edit mode. In simplified (summarized) mode a script module is added if the manifest
   * doesn't have one; in other modes only an existing script module is updated, so a creator's manifest
   * doesn't gain a module they didn't ask for.
   */
  static async applyScriptEntryPoint(project: Project, newScriptEntryPoint: string) {
    project.scriptEntryPoint = newScriptEntryPoint;

    await ProjectUtilities.queueManifestSync(project, async () => {
      const canAddScriptModule = project.effectiveEditPreference === ProjectEditPreference.summarized;

      await ProjectUtilities.editDefaultPackManifests(project, {
        behavior: (manifest) => {
          const modules: unknown = manifest.definition?.modules;

          // leave a module list that isn't an array alone; only simplified mode may create a missing one
          if (!Array.isArray(modules)) {
            if (modules !== undefined || !canAddScriptModule || !manifest.definition) {
              return;
            }

            manifest.definition.modules = [];
          }

          const scriptModule = canAddScriptModule
            ? manifest.ensureScriptModule(project.title, project.description)
            : manifest.getScriptModule();

          if (scriptModule) {
            scriptModule.entry = newScriptEntryPoint;
          }
        },
      });
    });
  }

  /**
   * Sets the project's description and copies it to the header of the default behavior and resource pack
   * manifests, in every edit mode. package.json is only updated in simplified (summarized) mode.
   */
  static async applyDescription(project: Project, newDescription: string) {
    project.description = newDescription;

    await ProjectUtilities.queueManifestSync(project, async () => {
      if (project.effectiveEditPreference === ProjectEditPreference.summarized) {
        await ProjectUtilities.editPackageJson(project, (packageJson) => {
          packageJson.description = newDescription;
        });
      }

      await ProjectUtilities.editDefaultPackManifests(project, {
        behavior: (manifest) => {
          manifest.ensureHeader(project.title, project.description).description = newDescription;
        },
        resource: (manifest) => {
          manifest.ensureHeader(project.title, project.description).description = newDescription;
        },
      });
    });
  }

  static async applyCreator(project: Project, newCreator: string) {
    project.creator = newCreator;
  }

  static async applyShortName(project: Project, newShortName: string) {
    project.shortName = newShortName;
  }

  /**
   * Records the current Creator Tools version under `tool` in `metadata.generated_with` for every behavior
   * and resource pack manifest in the project, so packs show which Creator Tools surface created or changed
   * them. Runs for new projects and after `add`, whatever the edit mode. Manifests inside file containers
   * (zips, .mcworld) or embedded in worlds are left alone, and unchanged manifests aren't rewritten.
   *
   * Manifests come from both project items and the project's packs: a manifest that
   * `ensureDefaultBehaviorPackFolder` just created exists on its pack but isn't a project item yet.
   */
  static async ensureGeneratedWith(project: Project, tool: GeneratedWithTool) {
    const manifestFiles: { file: IFile; isBehavior: boolean }[] = [];

    for (const projectItem of project.getItemsCopy()) {
      const isBehavior = projectItem.itemType === ProjectItemType.behaviorPackManifestJson;

      if (
        (!isBehavior && projectItem.itemType !== ProjectItemType.resourcePackManifestJson) ||
        projectItem.isInFileContainer ||
        projectItem.isInWorld
      ) {
        continue;
      }

      await projectItem.loadFileContent();

      if (projectItem.primaryFile) {
        manifestFiles.push({ file: projectItem.primaryFile, isBehavior });
      }
    }

    for (const pack of project.packs) {
      if (
        (pack.packType !== PackType.behavior && pack.packType !== PackType.resource) ||
        !pack.manifestFile ||
        pack.isInWorld ||
        pack.projectItem?.isInFileContainer ||
        manifestFiles.some((entry) => entry.file === pack.manifestFile)
      ) {
        continue;
      }

      manifestFiles.push({ file: pack.manifestFile, isBehavior: pack.packType === PackType.behavior });
    }

    for (const { file, isBehavior } of manifestFiles) {
      if (!file.isContentLoaded) {
        await file.loadContent();
      }

      const manifest = isBehavior
        ? await BehaviorManifestDefinition.ensureOnFile(file)
        : await ResourceManifestDefinition.ensureOnFile(file);

      if (!manifest) {
        continue;
      }

      // reload with comments preserved so stamping doesn't strip comments from creators' manifests
      await manifest.load(true);

      if (manifest.definition && manifest.ensureGeneratedWith(tool, constants.version)) {
        await manifest.save();
      }
    }
  }

  /** Maps the surface a tool command ran from to the tool name recorded in pack manifests. */
  static getGeneratedWithToolForScope(scope: IToolCommandContext["scope"]): GeneratedWithTool {
    switch (scope) {
      case "ui":
        return GeneratedWithTools.web;
      case "mcp":
        return GeneratedWithTools.mcp;
      default:
        return GeneratedWithTools.cli;
    }
  }

  /**
   * Sets the project's title and copies it to the header name of the default behavior and resource pack
   * manifests, in every edit mode. package.json's `name` is only updated in simplified (summarized) mode,
   * since npm package names have stricter rules than pack names.
   */
  static async applyTitle(project: Project, newTitle: string) {
    project.title = newTitle;

    await ProjectUtilities.queueManifestSync(project, async () => {
      if (project.effectiveEditPreference === ProjectEditPreference.summarized) {
        await ProjectUtilities.editPackageJson(project, (packageJson) => {
          packageJson.name = newTitle;
        });
      }

      await ProjectUtilities.editDefaultPackManifests(project, {
        behavior: (manifest) => {
          manifest.ensureHeader(project.title, project.description).name = newTitle;
        },
        resource: (manifest) => {
          manifest.ensureHeader(project.title, project.description).name = newTitle;
        },
      });
    });
  }

  /**
   * Renames the project. The name is what Creator Tools lists the project as and what downloads and exports are named
   * after; it's separate from the title, which is the pack name Minecraft shows. The project's files stay where they
   * are (see Project.storageName). Blank names are ignored, so a project always has a name. Saves the project's
   * settings, since that's the only place the name is kept.
   */
  static async applyName(project: Project, newName: string) {
    const name = newName.trim();

    if (name.length === 0) {
      return;
    }

    project.name = name;

    // not queued: saving updates the settings file's text right away, so nothing that reads it sees the old name
    await project.saveToFile();
  }

  /**
   * Sets the project's version and copies it to `header.version` of the manifests in the default behavior and resource
   * pack folders, the packs exports ship, in every edit mode, so Minecraft sees exported packs as newer than copies it
   * already has. References to those packs that matched their old version exactly move to the new one: dependencies in
   * any pack manifest in the project, and worlds' pack lists (world_behavior_packs.json and world_resource_packs.json),
   * so packs and worlds still find each other. A reference to another version is left alone, and so are a world's
   * references to its own copy of a pack (see moveToVersion). Each version keeps its format: an array stays an array
   * and a string stays a string; a missing one follows the manifest's format_version. Other archives in the project are
   * separate packages and aren't changed. Also saves the project's settings.
   *
   * The version is set and saved right away. If the change is refused or fails before any file gets its new text, the
   * version goes back to the one the manifests have (unless a newer change follows); once the text is in the files, a
   * file that then fails to save is saved again by the next change.
   */
  static async applyVersion(project: Project, major: number, minor: number, patch: number) {
    const version = [major, minor, patch];

    if (!version.every((part) => Number.isSafeInteger(part) && part >= 0)) {
      throw new Error("A version needs three whole numbers, 0 or more: " + version.join("."));
    }

    // checked before anything changes, and again once the default pack folders are surely resolved
    const defaultsProblem = ProjectUtilities.getDefaultPacksVersionProblem(project, [
      project.defaultBehaviorPackFolder,
      project.defaultResourcePackFolder,
    ]);

    if (defaultsProblem) {
      throw new Error(defaultsProblem);
    }

    // the version the manifests have: the project's version when no change is under way, then each one whose new text
    // reaches the files
    const changesUnderWay = ProjectUtilities.versionChangesUnderWay.get(project) ?? 0;
    ProjectUtilities.versionChangesUnderWay.set(project, changesUnderWay + 1);

    if (changesUnderWay === 0) {
      ProjectUtilities.appliedVersions.set(project, {
        parts: [project.versionMajor, project.versionMinor, project.versionPatch],
        behaviorPackVersion: project.defaultBehaviorPackVersion,
        resourcePackVersion: project.defaultResourcePackVersion,
      });
    }

    const request = (ProjectUtilities.versionRequests.get(project) ?? 0) + 1;
    ProjectUtilities.versionRequests.set(project, request);

    project.versionMajor = major;
    project.versionMinor = minor;
    project.versionPatch = patch;

    // worlds that exports and deployments make refer to the default packs at these versions
    project.defaultBehaviorPackVersion = version.slice();
    project.defaultResourcePackVersion = version.slice();

    // not queued: saving updates the settings file's text right away, so nothing that reads it sees the old version
    const settingsSaved = project.saveToFile();

    // puts back the version the manifests have, unless a later change is on its way: it'll set the version itself
    const putBackAppliedVersion = async () => {
      const applied = ProjectUtilities.appliedVersions.get(project);

      if (applied && ProjectUtilities.versionRequests.get(project) === request) {
        [project.versionMajor, project.versionMinor, project.versionPatch] = applied.parts;
        project.defaultBehaviorPackVersion = applied.behaviorPackVersion;
        project.defaultResourcePackVersion = applied.resourcePackVersion;

        await project.saveToFile();
      }
    };

    const manifestsSynced = ProjectUtilities.queueManifestSync(project, async () => {
      // once the new text is in the files, the change has been made, even if a file then fails to save (it's saved
      // again on the next edit); until then, a failure leaves every file as it was, so the version goes back too
      let isStaged = false;

      try {
        // the manifests of the default pack folders, which are the packs exports ship
        const targets: { file: IFile; itemType: ProjectItemType }[] = [];
        const defaultFolders = [
          { folder: await project.getDefaultBehaviorPackFolder(), itemType: ProjectItemType.behaviorPackManifestJson },
          { folder: await project.getDefaultResourcePackFolder(), itemType: ProjectItemType.resourcePackManifestJson },
        ];

        // load the folders a world would be recognized by, in case a default pack is inside one
        for (const { folder } of defaultFolders) {
          await folder?.parentFolder?.parentFolder?.load();
        }

        const resolvedProblem = ProjectUtilities.getDefaultPacksVersionProblem(
          project,
          defaultFolders.map(({ folder }) => folder)
        );

        if (resolvedProblem) {
          throw new Error(resolvedProblem);
        }

        for (const { folder, itemType } of defaultFolders) {
          if (folder) {
            await folder.load();

            const manifestFile = folder.files["manifest.json"] ?? folder.files["pack_manifest.json"];

            // changing only the other pack would leave this one behind once its manifest is back
            if (!manifestFile) {
              throw new Error("A default pack has no manifest, so its version can't be changed. Add it and try again.");
            }

            targets.push({ file: manifestFile, itemType });
          }
        }

        const targetFiles = targets.map((target) => target.file);

        await ProjectUtilities.editProjectJsonFiles(
          project,
          [
            ProjectItemType.behaviorPackManifestJson,
            ProjectItemType.resourcePackManifestJson,
            ProjectItemType.behaviorPackListJson,
            ProjectItemType.resourcePackListJson,
          ],
          (files) => {
            ProjectUtilities.moveToVersion(files, targetFiles, version);
            isStaged = true;
            ProjectUtilities.appliedVersions.set(project, {
              parts: version.slice(),
              behaviorPackVersion: version.slice(),
              resourcePackVersion: version.slice(),
            });
          },
          targets
        );
      } catch (e) {
        if (!isStaged) {
          await putBackAppliedVersion();
        }

        throw e;
      } finally {
        ProjectUtilities.versionChangesUnderWay.set(
          project,
          (ProjectUtilities.versionChangesUnderWay.get(project) ?? 1) - 1
        );
      }
    });

    await Promise.all([settingsSaved, manifestsSynced]);
  }

  /**
   * Returns why the version of the default packs in `folders` can't be changed, or undefined when it can. The default
   * packs must be in the same package (see moveToVersion): exports ship them together, so a version change that kept
   * a dependency of one on the other valid for one export would break it for another. A pack inside an archive in the
   * project is its own package, and isn't changed.
   */
  private static getDefaultPacksVersionProblem(project: Project, folders: (IFolder | null)[]): string | undefined {
    const worldFolders = new Set<IFolder | undefined>();

    for (const folder of folders) {
      if (!folder) {
        continue;
      }

      if (project.projectFolder && folder.storage !== project.projectFolder.storage) {
        return "A default pack is inside an archive in the project, so its version can't be changed.";
      }

      worldFolders.add(ProjectUtilities.getWorldFolderOfPack(folder));
    }

    return worldFolders.size > 1
      ? "The default behavior and resource packs are in different worlds or folders, so the version can't be changed " +
          "for both. Keep them together to change their version."
      : undefined;
  }

  /**
   * Returns the world folder a pack folder is embedded in (in the world's behavior_packs or resource_packs folder), or
   * undefined for a pack that isn't in a world. A world is recognized by the same files inference uses, so the folder
   * above the pack's parent must be loaded.
   */
  private static getWorldFolderOfPack(packFolder: IFolder): IFolder | undefined {
    const packsFolder = packFolder.parentFolder;
    const worldFolder = packsFolder?.parentFolder;
    const packsFolderName = packsFolder?.name.toLowerCase();

    if (!worldFolder || (packsFolderName !== "behavior_packs" && packsFolderName !== "resource_packs")) {
      return undefined;
    }

    const isWorld = ["level.dat", "levelname.txt", "world_behavior_packs.json", "world_resource_packs.json"].some(
      (fileName) => worldFolder.files[fileName] !== undefined
    );

    return isWorld ? worldFolder : undefined;
  }

  /** Returns the folder of the world a pack embedded in a world is in, from the path of a file in the pack. */
  private static getEmbeddedPackWorldPath(projectPath: string) {
    const packsFolderIndex = Math.max(
      projectPath.lastIndexOf("/behavior_packs/"),
      projectPath.lastIndexOf("/resource_packs/")
    );

    return packsFolderIndex >= 0 ? projectPath.substring(0, packsFolderIndex + 1) : undefined;
  }

  /**
   * Sets `version` in the header of the target manifests, and updates the references that resolve to the target packs
   * (dependencies in pack manifests, and entries in worlds' pack lists) so they still resolve to them. As in
   * ProjectItemUtilities.isAlwaysLoadedWith, a reference matches a pack with its UUID at the referenced version or
   * newer, and each world is its own package: a world's reference uses the world's own copy of the pack when that copy
   * is new enough, and otherwise the project's own pack, while the project's own packs never use a world's copies. The
   * targets are in the same package (see getDefaultPacksVersionProblem).
   *
   * A reference to a target at its old version moves to the new one, so the two keep matching. A reference to an older
   * version only moves when the new version would be too old for it; a reference the target didn't satisfy is left
   * alone.
   */
  private static moveToVersion(files: IEditableJsonFile[], targetFiles: IFile[], version: number[]) {
    const isPackList = (file: IEditableJsonFile) =>
      file.itemType === ProjectItemType.behaviorPackListJson || file.itemType === ProjectItemType.resourcePackListJson;

    const manifests = files.filter(
      (file) => !isPackList(file) && !Array.isArray(file.definition) && typeof file.definition.header?.uuid === "string"
    );

    // the world folder a file belongs to: a pack list sits at the world's root, and a world's packs in its
    // behavior_packs or resource_packs folder. undefined means the project's own packs.
    const getWorldPath = (file: IEditableJsonFile) => {
      if (isPackList(file)) {
        return StorageUtilities.getFolderPath(file.projectPath);
      }

      return file.isInWorld ? ProjectUtilities.getEmbeddedPackWorldPath(file.projectPath) : undefined;
    };

    // a target whose text doesn't parse, or has no header UUID, can't be changed: refuse before changing anything
    if (targetFiles.some((targetFile) => !manifests.some((manifest) => manifest.file === targetFile))) {
      throw new Error(
        "A default pack's manifest isn't valid JSON with a header UUID, so its version can't be changed. Fix it and try " +
          "again."
      );
    }

    const newVersion = SemanticVersion.fromArray(version);
    const targets: { uuid: string; worldPath: string | undefined; versionKey?: string; version?: SemanticVersion }[] =
      [];

    for (const manifest of manifests) {
      if (!targetFiles.includes(manifest.file)) {
        continue;
      }

      const header = manifest.definition.header;

      targets.push({
        uuid: header.uuid,
        worldPath: getWorldPath(manifest),
        versionKey: ProjectUtilities.getVersionKey(header.version),
        version: ProjectUtilities.parseManifestVersion(header.version),
      });

      header.version = ProjectUtilities.formatVersionLike(manifest.definition.format_version, header.version, version);
    }

    const otherCopies = manifests
      .filter((manifest) => !targetFiles.includes(manifest.file))
      .map((manifest) => ({
        uuid: manifest.definition.header.uuid as string,
        worldPath: getWorldPath(manifest),
        version: ProjectUtilities.parseManifestVersion(manifest.definition.header.version),
      }));

    const isNewEnough = (packVersion: SemanticVersion | undefined, referencedVersion: SemanticVersion | undefined) =>
      !packVersion || !referencedVersion || packVersion.compareTo(referencedVersion) >= 0;

    const shouldMove = (holder: IEditableJsonFile, uuid: unknown, referencedVersion: unknown) => {
      const versionKey = ProjectUtilities.getVersionKey(referencedVersion);
      const parsedVersion = ProjectUtilities.parseManifestVersion(referencedVersion);

      if (typeof uuid !== "string" || versionKey === undefined) {
        return false;
      }

      const worldPath = getWorldPath(holder);

      let target = targets.find((t) => t.worldPath === worldPath && Utilities.uuidEqual(t.uuid, uuid));

      if (
        !target &&
        worldPath !== undefined &&
        !otherCopies.some(
          (copy) =>
            copy.worldPath === worldPath &&
            Utilities.uuidEqual(copy.uuid, uuid) &&
            isNewEnough(copy.version, parsedVersion)
        )
      ) {
        target = targets.find((t) => t.worldPath === undefined && Utilities.uuidEqual(t.uuid, uuid));
      }

      if (!target) {
        return false;
      }

      if (target.versionKey === versionKey) {
        return true;
      }

      return isNewEnough(target.version, parsedVersion) && !isNewEnough(newVersion, parsedVersion);
    };

    for (const manifest of manifests) {
      const dependencies: unknown = manifest.definition.dependencies;

      if (!Array.isArray(dependencies)) {
        continue;
      }

      for (const dependency of dependencies) {
        if (dependency && typeof dependency === "object" && shouldMove(manifest, dependency.uuid, dependency.version)) {
          dependency.version = ProjectUtilities.formatVersionLike(
            manifest.definition.format_version,
            dependency.version,
            version
          );
        }
      }
    }

    for (const packList of files) {
      if (!isPackList(packList) || !Array.isArray(packList.definition)) {
        continue;
      }

      for (const reference of packList.definition) {
        if (reference && typeof reference === "object" && shouldMove(packList, reference.pack_id, reference.version)) {
          reference.version = ProjectUtilities.formatVersionLike(undefined, reference.version, version);
        }
      }
    }
  }

  /** Parses a manifest version written as an array ([1, 0, 0]) or a string ("1.0.0"). */
  private static parseManifestVersion(value: unknown): SemanticVersion | undefined {
    return typeof value === "string" || Array.isArray(value) ? SemanticVersion.parse(value) : undefined;
  }

  /**
   * Returns a manifest version, written as an array ([1, 0, 0]) or a string ("1.0.0"), as a "major.minor.patch"
   * string that keeps anything after the patch number (such as "-beta.2"), so versions can be compared exactly.
   */
  private static getVersionKey(value: unknown): string | undefined {
    if (typeof value === "string") {
      return value.trim();
    }

    if (Array.isArray(value) && value.length === 3 && value.every((part) => typeof part === "number")) {
      return value.join(".");
    }

    return undefined;
  }

  /**
   * Returns `version` in the form of the value it replaces: a string for a string, otherwise what the manifest's
   * format_version calls for (keeping comments inside a replaced array; see getManifestVersionValue).
   */
  private static formatVersionLike(formatVersion: unknown, existing: unknown, version: number[]): string | number[] {
    return typeof existing === "string" ? version.join(".") : getManifestVersionValue(formatVersion, version, existing);
  }

  private static readonly manifestSyncQueues = new WeakMap<Project, Promise<void>>();

  /** The version each project's manifests have, as applyVersion last changed them; see applyVersion. */
  private static readonly appliedVersions = new WeakMap<
    Project,
    { parts: (number | undefined)[]; behaviorPackVersion: number[]; resourcePackVersion: number[] }
  >();

  /** How many version changes each project has had, so a failed change can tell whether a newer one follows it. */
  private static readonly versionRequests = new WeakMap<Project, number>();

  /** How many of each project's version changes haven't finished yet. */
  private static readonly versionChangesUnderWay = new WeakMap<Project, number>();

  /**
   * Runs `sync` after every manifest or settings sync already queued for `project`. The property editor starts an
   * apply call on each keystroke without waiting for the last one, and each call yields while it loads and saves
   * files; run side by side, an older call could finish last and write an older value. Running them in order means
   * the last value applied is the last one written. A failed sync rejects its own promise but doesn't stop later ones.
   */
  private static queueManifestSync(project: Project, sync: () => Promise<void>): Promise<void> {
    const previous = ProjectUtilities.manifestSyncQueues.get(project) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(sync);

    ProjectUtilities.manifestSyncQueues.set(project, next);
    project.addSaveParticipant(ProjectUtilities.getManifestSyncSaveParticipant(project));

    return next;
  }

  /**
   * Resolves once no manifest sync is queued for `project`, including any queued while it waits, whether they
   * succeeded or not. Exports and deployments wait for this before they read the project's files; a save also waits
   * for it (see below), but a save started while another save is waiting skips its participants.
   */
  static async whenManifestsSynced(project: Project) {
    await ProjectUtilities.readWhenManifestsSynced(project, () => undefined);
  }

  /**
   * Waits until no manifest sync is queued for `project`, then returns `read()`, called before anything else can run.
   * A version change sets the default packs' versions as soon as it's requested and puts them back if it's refused,
   * so code that copies them elsewhere, such as a world's pack references, reads them here: what it gets is what the
   * manifests have, and no change can start between the check and the read.
   */
  static async readWhenManifestsSynced<T>(project: Project, read: () => T): Promise<T> {
    let queue = ProjectUtilities.manifestSyncQueues.get(project);

    while (queue) {
      await queue.catch(() => {});

      const latest = ProjectUtilities.manifestSyncQueues.get(project);

      if (latest === queue) {
        break;
      }

      queue = latest;
    }

    return read();
  }

  /**
   * Runs `copy` in the queue of changes to `project`'s pack manifests (see queueManifestSync): it starts once the
   * changes queued before it have finished, and version and UUID changes requested meanwhile wait for it, so the pack
   * files it copies stay as they are. It gets the default packs' UUIDs and versions as those manifests have them, since
   * a version change sets the project's versions as soon as it's requested. A file a change edited but couldn't save is
   * saved first, and if it still can't be, nothing is copied. Exports and backups copy through this.
   *
   * `copy` must not save the project or wait for its manifest changes (whenManifestsSynced), which would wait for `copy`
   * itself; save first.
   */
  static async holdManifests<T>(project: Project, copy: (packs: ICommittedDefaultPacks) => Promise<T>): Promise<T> {
    let result: T | undefined;

    await ProjectUtilities.queueManifestSync(project, async () => {
      // files a change edited but couldn't save would be copied as they were before it, mixed with the others
      for (const file of [...ProjectUtilities.getUnsavedJsonEdits(project)]) {
        await file.saveContent(true);
        ProjectUtilities.getUnsavedJsonEdits(project).delete(file);
      }

      result = await copy(ProjectUtilities.getCommittedDefaultPacks(project));
    });

    return result as T;
  }

  /** The default packs' UUIDs and versions as their manifests have them, between queued manifest changes. */
  private static getCommittedDefaultPacks(project: Project): ICommittedDefaultPacks {
    // a version change still queued has set the project's versions already; the manifests have the applied ones
    const applied =
      (ProjectUtilities.versionChangesUnderWay.get(project) ?? 0) > 0
        ? ProjectUtilities.appliedVersions.get(project)
        : undefined;

    return {
      behaviorPackUniqueId: project.defaultBehaviorPackUniqueId,
      behaviorPackVersion: (applied?.behaviorPackVersion ?? project.defaultBehaviorPackVersion).slice(),
      resourcePackUniqueId: project.defaultResourcePackUniqueId,
      resourcePackVersion: (applied?.resourcePackVersion ?? project.defaultResourcePackVersion).slice(),
    };
  }

  private static readonly manifestSyncSaveParticipants = new WeakMap<Project, () => Promise<void>>();

  /**
   * Returns the save participant that makes a save of `project` wait for its queued manifest syncs, so a save, and the
   * exports and deployments that save first, don't ship files a sync hasn't finished writing. A queued sync must never
   * save the whole project, or it would wait for itself.
   */
  private static getManifestSyncSaveParticipant(project: Project) {
    let participant = ProjectUtilities.manifestSyncSaveParticipants.get(project);

    if (!participant) {
      participant = () => ProjectUtilities.whenManifestsSynced(project);

      ProjectUtilities.manifestSyncSaveParticipants.set(project, participant);
    }

    return participant;
  }

  /**
   * Sets the default behavior pack's UUID and updates the manifests that use it. Runs in the same queue as the other
   * changes to the default packs' manifests (such as applyVersion), so none of them sees another half done.
   */
  static async applyBehaviorPackUniqueId(project: Project, newBehaviorPackId: string) {
    await ProjectUtilities.queueManifestSync(project, async () => {
      const oldBehaviorPackId = project.defaultBehaviorPackUniqueId;

      await project.setDefaultBehaviorPackUniqueIdAndUpdateDependencies(newBehaviorPackId);

      if (project.effectiveEditPreference === ProjectEditPreference.summarized && project.defaultBehaviorPackUniqueId) {
        let bpackCount = 0;

        const itemsCopy = project.getItemsCopy();

        for (const projectItem of itemsCopy) {
          if (projectItem.itemType === ProjectItemType.behaviorPackManifestJson) {
            bpackCount++;
          }
        }

        for (const projectItem of itemsCopy) {
          if (projectItem.itemType === ProjectItemType.behaviorPackManifestJson) {
            await projectItem.loadFileContent();

            if (projectItem.primaryFile) {
              const manifestJson = await BehaviorManifestDefinition.ensureOnFile(projectItem.primaryFile);

              if (
                manifestJson &&
                manifestJson.definition &&
                (bpackCount <= 1 ||
                  Utilities.uuidEqual(manifestJson.definition.header.uuid, project.defaultBehaviorPackUniqueId) ||
                  Utilities.uuidEqual(manifestJson.definition.header.uuid, oldBehaviorPackId))
              ) {
                const header = manifestJson.ensureHeader(project.title, project.description);

                header.uuid = newBehaviorPackId;

                await manifestJson.save();
              }
            }
          }
        }
      }
    });
  }

  /**
   * Sets the default resource pack's UUID and updates the manifests that use it. Runs in the same queue as the other
   * changes to the default packs' manifests (such as applyVersion), so none of them sees another half done.
   */
  static async applyResourcePackUniqueId(project: Project, newResourcePackId: string) {
    await ProjectUtilities.queueManifestSync(project, async () => {
      const oldResourcePackId = project.defaultResourcePackUniqueId;

      await project.setDefaultResourcePackUniqueIdAndUpdateDependencies(newResourcePackId);

      if (project.effectiveEditPreference === ProjectEditPreference.summarized && project.defaultResourcePackUniqueId) {
        let rpackCount = 0;

        const itemsCopy = project.getItemsCopy();

        for (const projectItem of itemsCopy) {
          if (projectItem.itemType === ProjectItemType.resourcePackManifestJson) {
            rpackCount++;
          }
        }

        for (const projectItem of itemsCopy) {
          if (projectItem.itemType === ProjectItemType.resourcePackManifestJson) {
            await projectItem.loadFileContent();

            if (projectItem.primaryFile) {
              const manifestJson = await ResourceManifestDefinition.ensureOnFile(projectItem.primaryFile);

              if (
                manifestJson &&
                manifestJson.definition &&
                (rpackCount <= 1 ||
                  Utilities.uuidEqual(manifestJson.definition.header.uuid, project.defaultResourcePackUniqueId) ||
                  Utilities.uuidEqual(manifestJson.definition.header.uuid, oldResourcePackId))
              ) {
                const header = manifestJson.ensureHeader(project.title, project.description);

                header.uuid = newResourcePackId;

                await manifestJson.save();
              }
            }
          }
        }
      }
    });
  }

  /**
   * Runs `edit` on the manifest of the project's default behavior pack and/or default resource pack (found by
   * header UUID) and saves it if anything changed. Other packs are left alone.
   *
   * The edit is made to a fresh, comment-preserving parse of the file's current text, not to the manifest
   * manager's loaded definition: Raw Mode writes editor text straight to the file without refreshing the
   * manager (or the file's comment cache), so that definition can be older than the file. A file whose text
   * doesn't parse is left untouched. The manager is then pointed at the edited object so later saves through
   * it don't write older state back over this edit.
   */
  private static async editDefaultPackManifests(
    project: Project,
    edit: {
      behavior?: (manifest: BehaviorManifestDefinition) => void;
      resource?: (manifest: ResourceManifestDefinition) => void;
    }
  ) {
    const behaviorPackId = project.defaultBehaviorPackUniqueId;
    const resourcePackId = project.defaultResourcePackUniqueId;

    for (const projectItem of project.getItemsCopy()) {
      const isBehavior = projectItem.itemType === ProjectItemType.behaviorPackManifestJson;
      const isResource = projectItem.itemType === ProjectItemType.resourcePackManifestJson;

      if (!(isBehavior && edit.behavior && behaviorPackId) && !(isResource && edit.resource && resourcePackId)) {
        continue;
      }

      await projectItem.loadFileContent();

      const file = projectItem.primaryFile;

      if (!file) {
        continue;
      }

      const manifest = isBehavior
        ? await BehaviorManifestDefinition.ensureOnFile(file)
        : await ResourceManifestDefinition.ensureOnFile(file);

      if (!manifest) {
        continue;
      }

      file.commentJsonCache = undefined;
      const definition = StorageUtilities.getJsonObjectWithComments(file);
      const headerUuid: unknown = definition?.header?.uuid;

      // the text may parse but still be missing the header or its UUID while a creator is mid-edit in Raw Mode
      if (
        !definition ||
        typeof definition !== "object" ||
        Array.isArray(definition) ||
        typeof headerUuid !== "string" ||
        !Utilities.uuidEqual(headerUuid, isBehavior ? behaviorPackId : resourcePackId)
      ) {
        continue;
      }

      manifest.definition = definition;

      if (manifest instanceof BehaviorManifestDefinition) {
        edit.behavior?.(manifest);
      } else {
        edit.resource?.(manifest);
      }

      if (StorageUtilities.setJsonObjectWithComments(file, definition)) {
        await file.saveContent(false);
      }
    }
  }

  /**
   * Gives `edit` a fresh, comment-preserving parse of every file of the given types in the project, plus `alsoEdit`
   * (files a project item may not stand for, such as a pack manifest inference didn't type), all at once so it can match
   * files against each other. It then saves the files it changed, and any an earlier edit changed but couldn't save.
   * Files inside archives in the project are left out, since an archive is a separate package (see Project), and so is
   * text that doesn't parse to an object or array.
   *
   * Like editDefaultPackManifests, it works from each file's current text rather than a manager's loaded definition.
   * Every file is loaded first, so the parse, the edit, and the new text happen together with nothing in between that
   * could change a file. Each pack manifest's manager, and the world that has a pack list loaded, is then pointed at
   * the edited object, so a later save through them can't write older state back over the file.
   */
  private static async editProjectJsonFiles(
    project: Project,
    itemTypes: ProjectItemType[],
    edit: (files: IEditableJsonFile[]) => void,
    alsoEdit: { file: IFile; itemType: ProjectItemType }[] = []
  ) {
    const loaded: Omit<IEditableJsonFile, "definition">[] = [];

    for (const projectItem of project.getItemsCopy()) {
      if (!itemTypes.includes(projectItem.itemType) || projectItem.isInFileContainer) {
        continue;
      }

      await projectItem.loadFileContent();

      const file = projectItem.primaryFile;

      if (!file || !projectItem.projectPath) {
        continue;
      }

      // keyed by where each file is, not the item's path: inference folds version slices (other_bp_1.0.0, or a world
      // folder like vanilla_1.21.0) into one path, which would put files of different worlds in the same package
      loaded.push({
        itemType: projectItem.itemType,
        file,
        projectPath:
          (project.projectFolder && file.getFolderRelativePath(project.projectFolder)) || projectItem.projectPath,
        isInWorld: !!projectItem.isInWorld,
      });

      // a pack folded from version slices has a file in each slice, and the primary file is only the newest one's; an
      // item can also name files that don't exist, so check
      for (const sliceFile of await projectItem.ensureAllFiles()) {
        if (
          loaded.some((entry) => entry.file === sliceFile) ||
          sliceFile.parentFolder.storage !== project.projectFolder?.storage ||
          !(await sliceFile.exists())
        ) {
          continue;
        }

        if (!sliceFile.isContentLoaded) {
          await sliceFile.loadContent();
        }

        loaded.push({
          itemType: projectItem.itemType,
          file: sliceFile,
          projectPath: sliceFile.getFolderRelativePath(project.projectFolder) ?? sliceFile.storageRelativePath,
          isInWorld: !!projectItem.isInWorld,
        });
      }
    }

    for (const { file, itemType } of alsoEdit) {
      // a file in another storage than the project folder's is inside an archive
      if (loaded.some((entry) => entry.file === file) || file.parentFolder.storage !== project.projectFolder?.storage) {
        continue;
      }

      if (!file.isContentLoaded) {
        await file.loadContent();
      }

      // the package a typed item would give it: the path in the project, and the world its pack is embedded in
      loaded.push({
        itemType,
        file,
        projectPath: file.getFolderRelativePath(project.projectFolder) ?? file.storageRelativePath,
        isInWorld: ProjectUtilities.getWorldFolderOfPack(file.parentFolder) !== undefined,
      });
    }

    for (const { itemType, file } of loaded) {
      if (itemType === ProjectItemType.behaviorPackManifestJson) {
        await BehaviorManifestDefinition.ensureOnFile(file);
      } else if (itemType === ProjectItemType.resourcePackManifestJson) {
        await ResourceManifestDefinition.ensureOnFile(file);
      }
    }

    const files: IEditableJsonFile[] = [];

    for (const entry of loaded) {
      entry.file.commentJsonCache = undefined;
      const definition = StorageUtilities.getJsonObjectWithComments(entry.file);

      if (definition && typeof definition === "object") {
        files.push({ ...entry, definition });
      }
    }

    edit(files);

    const filesToSave: { file: IFile; force: boolean }[] = [];
    const rewrittenFiles: IFile[] = [];

    for (const { itemType, definition, file } of files) {
      // not one undo entry per file: undoing one of them alone would split the packs from their references
      const changed = StorageUtilities.setJsonObjectWithComments(file, definition, FileUpdateType.versionlessEdit);

      if (changed) {
        ProjectUtilities.startUndoHistoryAfter(file);
      }
      const manager = file.manager;

      if (manager instanceof BehaviorManifestDefinition || manager instanceof ResourceManifestDefinition) {
        if (!Array.isArray(definition)) {
          manager.definition = definition;
        }
      } else if (changed && file.parentFolder.manager instanceof MCWorld && Array.isArray(definition)) {
        // a world keeps its own copy of its pack lists, and writes it back when it saves
        const packList = JSON.parse(JSON.stringify(definition));

        if (itemType === ProjectItemType.behaviorPackListJson) {
          file.parentFolder.manager.worldBehaviorPacks = packList;
        } else if (itemType === ProjectItemType.resourcePackListJson) {
          file.parentFolder.manager.worldResourcePacks = packList;
        }
      }

      if (changed) {
        rewrittenFiles.push(file);
        ProjectUtilities.getUnsavedJsonEdits(project).add(file);
        filesToSave.push({ file, force: false });
      } else if (ProjectUtilities.getUnsavedJsonEdits(project).has(file)) {
        // an earlier edit changed this file but couldn't save it: write it now, though its text already matches
        filesToSave.push({ file, force: true });
      }
    }

    // an editor showing one of these files has the text from before, which it would write back over the change
    project.notifyFilesRewritten(rewrittenFiles);

    for (const { file, force } of filesToSave) {
      await file.saveContent(force);
      ProjectUtilities.getUnsavedJsonEdits(project).delete(file);
    }
  }

  /**
   * Makes the current text of `file` a point Undo can't go back past: drops the file's earlier snapshots from its
   * storage's history, and the redo history a new edit replaces. Restoring an older snapshot of one file that an
   * edit across several files changed would bring back text that no longer matches the others.
   */
  private static startUndoHistoryAfter(file: IFile) {
    const storage = file.parentFolder.storage;

    if (storage.currentVersionId) {
      storage.trimAfterVersion(storage.currentVersionId);
      storage.currentVersionId = undefined;
    }

    storage.priorVersions = storage.priorVersions.filter((priorVersion) => priorVersion.file !== file);
    file.priorVersions = [];
  }

  /** Each project's files editProjectJsonFiles changed whose save hasn't finished yet. */
  private static readonly unsavedJsonEdits = new WeakMap<Project, Set<IFile>>();

  private static getUnsavedJsonEdits(project: Project) {
    let files = ProjectUtilities.unsavedJsonEdits.get(project);

    if (!files) {
      files = new Set();
      ProjectUtilities.unsavedJsonEdits.set(project, files);
    }

    return files;
  }

  /**
   * Points the manager of every behavior and resource pack manifest at a fresh, comment-preserving parse of its
   * file's current text, so later edits and saves through the manager keep the creator's comments. A file whose
   * text doesn't parse to an object keeps its current definition.
   */
  private static async loadPackManifestsWithComments(project: Project) {
    for (const projectItem of project.getItemsCopy()) {
      const isBehavior = projectItem.itemType === ProjectItemType.behaviorPackManifestJson;

      if (!isBehavior && projectItem.itemType !== ProjectItemType.resourcePackManifestJson) {
        continue;
      }

      if (!projectItem.isContentLoaded) {
        await projectItem.loadContent();
      }

      const file = projectItem.primaryFile;

      if (!file) {
        continue;
      }

      const manifest = isBehavior
        ? await BehaviorManifestDefinition.ensureOnFile(file)
        : await ResourceManifestDefinition.ensureOnFile(file);

      file.commentJsonCache = undefined;
      const definition = StorageUtilities.getJsonObjectWithComments(file);

      if (manifest && definition && typeof definition === "object" && !Array.isArray(definition)) {
        manifest.definition = definition;
      }
    }
  }

  /** Runs `edit` on each package.json in the project and saves it. */
  private static async editPackageJson(project: Project, edit: (packageJson: PackageJSON) => void) {
    for (const projectItem of project.getItemsCopy()) {
      if (projectItem.itemType !== ProjectItemType.packageJson) {
        continue;
      }

      await projectItem.loadFileContent();

      if (!projectItem.primaryFile) {
        continue;
      }

      const npmPackageJson = await NpmPackageDefinition.ensureOnFile(projectItem.primaryFile);

      if (npmPackageJson && npmPackageJson.definition) {
        edit(npmPackageJson.definition);
        await npmPackageJson.save();
      }
    }
  }

  static getSuggestedProjectShortName(creator: string, name: string) {
    return this.getSuggestedShortName(creator) + "_" + this.getSuggestedShortName(name);
  }

  static getSuggestedShortName(caption: string) {
    caption = caption.trim().replace(/-/g, "");
    caption = caption.replace(/[_ :;=]/g, "");

    let capitalStr = "";

    for (let i = 0; i < caption.length; i++) {
      if (caption[i] >= "A" && caption[i] <= "Z") {
        capitalStr += caption[i].toLowerCase();
      }
    }

    if (capitalStr.length > 1) {
      return capitalStr;
    }

    if (caption.length <= 8) {
      return caption.toLowerCase();
    }

    return caption.substring(0, 8).toLowerCase();
  }

  static getSuggestedProjectName(project: IGalleryItem) {
    return this.getSuggestedProjectNameFromElements(project.id, project.gitHubFolder, project.gitHubRepoName);
  }

  static getSuggestedProjectNameFromElements(id?: string, gitHubFolder?: string, gitHubRepoName?: string) {
    // Special case for addonStarter: use "My Add-On" (task 027)
    if (id === "addonStarter") {
      return "My Add-On";
    }

    let projName = "my";

    if (id) {
      projName += id;
    } else if (gitHubFolder !== undefined) {
      projName += gitHubFolder;
      projName = projName.replace(" behavior_packs", "");
    } else {
      projName += gitHubRepoName;
    }

    projName = projName.replace(/_/gi, "");
    projName = projName.replace(/\//gi, "");
    projName = projName.replace(/\\/gi, "");
    projName = projName.replace(/ /gi, "");

    return projName;
  }

  static async getBaseScriptsPath(project: Project) {
    const scriptsFolder = await project.ensureDefaultScriptsFolder();

    if (project.projectFolder === null) {
      return undefined;
    }

    return scriptsFolder.getFolderRelativePath(project.projectFolder);
  }

  static async renameDefaultFolders(project: Project, newTokenName: string) {
    const bpFolder = await project.getDefaultBehaviorPackFolder(true);
    const rpFolder = await project.getDefaultResourcePackFolder(true);

    newTokenName = MinecraftUtilities.makeNameFolderSafe(newTokenName);

    if (bpFolder) {
      await this._renameOrCopyFolder(bpFolder, newTokenName, "behavior pack");
    }

    if (rpFolder) {
      await this._renameOrCopyFolder(rpFolder, newTokenName, "resource pack");
    }
  }

  /**
   * Attempts to rename a pack folder. If the rename fails (e.g., OneDrive file locks),
   * falls back to copying contents to a new folder and deleting the original.
   */
  private static async _renameOrCopyFolder(folder: IFolder, newName: string, label: string) {
    try {
      // First attempt: direct rename. This is fast but can fail on systems with
      // file locks (OneDrive, antivirus, indexers) throwing EPERM/EACCES.
      let renamed = false;
      try {
        renamed = await folder.rename(newName);
      } catch (renameErr: any) {
        if (renameErr instanceof FolderMoveError) {
          // This storage moves a folder by copying it, and it has already put the folder back,
          // so another copy can't do better. Keep the original name rather than end up with two packs.
          Log.error("Could not rename " + label + " folder: " + renameErr.message);
          return;
        }

        // Rename threw (e.g., EPERM). In-memory state is still clean because
        // NodeFolder.moveTo() performs the disk op before updating state.
        // Fall through to copy+delete below.
        Log.debug("Rename threw for " + label + " folder (" + renameErr.message + "); falling back to copy + delete.");
      }

      if (renamed) {
        return; // rename succeeded on disk and in-memory
      }

      // Disk rename failed or threw. Fall back to copy + delete.
      Log.debug("Disk rename failed for " + label + " folder; falling back to copy + delete.");

      const parentFolder = folder.parentFolder;
      if (!parentFolder) {
        Log.error("Cannot copy " + label + " folder: no parent folder.");
        return;
      }

      const targetFolder = parentFolder.ensureFolder(newName);

      // the folder already has the name, such as after a rename that failed partway; copying it onto itself and
      // deleting it would lose it
      if (targetFolder === folder) {
        Log.debug("The " + label + " folder already has the name '" + newName + "'; not copying it.");
        return;
      }

      await targetFolder.ensureExists();

      await StorageUtilities.syncFolderTo(folder, targetFolder, true, true, false);

      try {
        await folder.deleteThisFolder();
      } catch (deleteErr: any) {
        // If delete fails, we still have the new folder with the correct content.
        // The old template folder will remain but is not harmful — the project will use the new one.
        Log.debug("Could not delete old " + label + " template folder: " + deleteErr.toString());
      }
    } catch (e: any) {
      // perhaps folder could not be renamed because a folder exists; continue in this case.
      Log.error("Error renaming " + label + " folder: " + e.toString());
    }
  }

  static async processNewProject(
    project: Project,
    title: string,
    description: string,
    suggestedShortName: string | undefined,
    tool: GeneratedWithTool
  ) {
    await project.inferProjectItemsFromFiles();

    if (suggestedShortName) {
      await ProjectUtilities.renameDefaultFolders(project, suggestedShortName);
    }

    await ProjectAutogeneration.updateProjectAutogeneration(project, true);

    await ProjectUtilities.randomizeAllUids(project);

    // Friendly-name fallback for the addon starter (and similar gallery templates).
    // The "myaddonStarter" string comes from `getSuggestedProjectNameFromElements`
    // when callers ignore the `addonStarter` special case (line 947) and feed the
    // raw "my" + galleryId derivation back into processNewProject. That string
    // also leaks into the description because the New Project Dialog defaults
    // description to the title. Substitute a friendlier title and a non-tautological
    // description so first-time creators don't see "myaddonStarter / myaddonStarter"
    // in their pack manifest.
    const friendlyTitle = ProjectUtilities.makeFriendlyProjectTitle(title);
    if (friendlyTitle !== title) {
      title = friendlyTitle;
      // If the description was just a copy of the auto-derived title, swap it out too.
      if (
        !description ||
        description === title ||
        ProjectUtilities.makeFriendlyProjectTitle(description) === friendlyTitle
      ) {
        description = "An add-on starter project. Customize this in manifest.json or via the editor.";
      }
    } else if (description && description === title) {
      // Title was already friendly but description tautologically copies it. Provide a
      // gentle nudge so the manifest isn't "Foo / Foo".
      description = title + " — customize this description in manifest.json or via the editor.";
    }

    await ProjectUtilities.applyTitle(project, title);
    await ProjectUtilities.applyDescription(project, description);
    await ProjectUtilities.ensureGeneratedWith(project, tool);

    await ProjectStandard.ensureIsStandard(project);

    const pur = new ProjectUpdateRunner(project);

    await pur.updateProject();

    await project.save(true);
  }

  /**
   * Detects the auto-derived "my" + galleryId pattern (e.g. "myaddonStarter")
   * produced by `getSuggestedProjectNameFromElements` when the addonStarter
   * special case is bypassed, and substitutes a human-readable title.
   *
   * Currently only normalises the addon starter family — extend with additional
   * checks if more gallery templates start leaking technical ids into manifests.
   */
  static makeFriendlyProjectTitle(title: string): string {
    if (!title) {
      return title;
    }
    const lower = title.trim().toLowerCase();
    if (lower === "myaddonstarter") {
      return "My Add-on Starter";
    }
    return title;
  }

  static async setNewModuleId(project: Project, newModuleId: string, oldModuleId: string) {
    const itemsCopy = project.getItemsCopy();
    let setResourcePack = false;

    for (let i = 0; i < itemsCopy.length; i++) {
      const pi = itemsCopy[i];

      if (pi.primaryFile) {
        if (pi.itemType === ProjectItemType.resourcePackManifestJson && !setResourcePack) {
          const rpManifestJson = await ResourceManifestDefinition.ensureOnFile(pi.primaryFile);

          if (rpManifestJson) {
            if (rpManifestJson.definition && rpManifestJson.definition.modules) {
              const mods = rpManifestJson.definition.modules;

              for (const mod of mods) {
                if (mod.uuid === oldModuleId) {
                  mod.uuid = newModuleId;
                }
              }
            }
          }
        } else if (pi.itemType === ProjectItemType.behaviorPackManifestJson) {
          const bpManifestJson = await ResourceManifestDefinition.ensureOnFile(pi.primaryFile);

          if (bpManifestJson) {
            if (bpManifestJson.definition && bpManifestJson.definition.modules) {
              const mods = bpManifestJson.definition.modules;

              for (const mod of mods) {
                if (mod.uuid === oldModuleId) {
                  mod.uuid = newModuleId;
                }
              }
            }
          }
        }
      }
    }
  }

  static async getDefaultBehaviorPackFolder(project: Project, paths: string[]) {
    const bpFolder = await project.getDefaultBehaviorPackFolder();

    if (!bpFolder) {
      return undefined;
    }

    const srFolder = await bpFolder.ensureFolderFromRelativePath(paths.join("/"));

    await srFolder.ensureExists();

    return srFolder;
  }

  static async getIsAddon(project: Project) {
    const itemsCopy = project.getItemsCopy();
    let rpCount = 0;
    let bpCount = 0;
    let hasThingsThatAreNotInAddons = false;

    for (let i = 0; i < itemsCopy.length; i++) {
      const pi = itemsCopy[i];

      if (pi.primaryFile) {
        if (
          pi.itemType === ProjectItemType.worldFolder ||
          pi.itemType === ProjectItemType.worldTemplateManifestJson ||
          pi.itemType === ProjectItemType.levelDbLdb ||
          pi.itemType === ProjectItemType.levelDbLog ||
          pi.itemType === ProjectItemType.levelDbManifest ||
          pi.itemType === ProjectItemType.MCWorld ||
          pi.itemType === ProjectItemType.MCProject ||
          pi.itemType === ProjectItemType.MCTemplate ||
          pi.itemType === ProjectItemType.levelDat
        ) {
          hasThingsThatAreNotInAddons = true;
        } else if (pi.itemType === ProjectItemType.resourcePackManifestJson) {
          rpCount++;
          const rpManifestJson = await ResourceManifestDefinition.ensureOnFile(pi.primaryFile);

          if (rpManifestJson) {
            if (!rpManifestJson.hasAddonProperties()) {
              return false;
            }
          }
        } else if (pi.itemType === ProjectItemType.behaviorPackManifestJson) {
          bpCount++;
          const bpManifestJson = await BehaviorManifestDefinition.ensureOnFile(pi.primaryFile);

          if (bpManifestJson) {
            if (!bpManifestJson.hasAddonProperties()) {
              return false;
            }
          }
        }
      }
    }

    return !hasThingsThatAreNotInAddons && bpCount === 1 && rpCount === 1;
  }

  static async getMetaCategory(project: Project) {
    const itemsCopy = project.getItemsCopy();
    let rpCount = 0;
    let bpCount = 0;
    let spCount = 0;
    let personaCount = 0;
    let worldTemplateCount = 0;

    let hasPacksWithAddOnProperties = false;
    let hasPacksWithoutAddOnProperties = false;

    for (let i = 0; i < itemsCopy.length; i++) {
      const pi = itemsCopy[i];

      if (!pi.primaryFile) {
        continue;
      }

      if (pi.itemType === ProjectItemType.resourcePackManifestJson) {
        rpCount++;
        const rpManifestJson = await ResourceManifestDefinition.ensureOnFile(pi.primaryFile);

        if (rpManifestJson) {
          let hasAddonProperties = rpManifestJson.hasAddonProperties();

          if (hasAddonProperties) {
            hasPacksWithAddOnProperties = true;
          } else {
            hasPacksWithoutAddOnProperties = true;
          }
        }
      } else if (pi.itemType === ProjectItemType.behaviorPackManifestJson) {
        bpCount++;
        const bpManifestJson = await BehaviorManifestDefinition.ensureOnFile(pi.primaryFile);

        if (bpManifestJson) {
          let hasAddonProperties = bpManifestJson.hasAddonProperties();

          if (hasAddonProperties) {
            hasPacksWithAddOnProperties = true;
          } else {
            hasPacksWithoutAddOnProperties = true;
          }
        }
      } else if (pi.itemType === ProjectItemType.skinPackManifestJson) {
        spCount++;
      } else if (pi.itemType === ProjectItemType.personaManifestJson) {
        personaCount++;
      } else if (pi.itemType === ProjectItemType.worldTemplateManifestJson) {
        worldTemplateCount++;
      }
    }

    if (personaCount > 0) {
      return ProjectMetaCategory.persona;
    }

    if (worldTemplateCount > 0) {
      return ProjectMetaCategory.worldTemplate;
    }

    if (
      bpCount === 1 &&
      rpCount === 1 &&
      spCount === 0 &&
      !hasPacksWithoutAddOnProperties &&
      hasPacksWithAddOnProperties
    ) {
      return ProjectMetaCategory.addOn;
    }

    if (bpCount === 0 && rpCount >= 1 && !hasPacksWithAddOnProperties) {
      return ProjectMetaCategory.texturePack;
    }

    if (spCount >= 0) {
      return ProjectMetaCategory.skinPack;
    }

    return ProjectMetaCategory.mix;
  }

  static getMetaCategoryDescription(category: ProjectMetaCategory) {
    switch (category) {
      case ProjectMetaCategory.addOn:
        return "Add-On";
      case ProjectMetaCategory.worldTemplate:
        return "World Template";
      case ProjectMetaCategory.texturePack:
        return "Texture Pack";
      case ProjectMetaCategory.skinPack:
        return "Skin Pack";
      case ProjectMetaCategory.persona:
        return "Persona";
      default:
        return "Mix";
    }
  }

  static async setIsAddon(project: Project) {
    const itemsCopy = project.getItemsCopy();

    for (let i = 0; i < itemsCopy.length; i++) {
      const pi = itemsCopy[i];

      if (pi.primaryFile) {
        if (pi.itemType === ProjectItemType.resourcePackManifestJson) {
          const rpManifestJson = await ResourceManifestDefinition.ensureOnFile(pi.primaryFile);

          if (rpManifestJson) {
            rpManifestJson.setAddonProperties();
          }
        } else if (pi.itemType === ProjectItemType.behaviorPackManifestJson) {
          const bpManifestJson = await BehaviorManifestDefinition.ensureOnFile(pi.primaryFile);

          if (bpManifestJson) {
            bpManifestJson.setAddonProperties();
          }
        }
      }
    }
  }

  static async randomizeAllUids(project: Project) {
    const oldUids: { [name: string]: string } = {};

    oldUids["defaultBehaviorPack"] = project.defaultBehaviorPackUniqueId;
    oldUids["defaultResourcePack"] = project.defaultResourcePackUniqueId;
    oldUids["defaultDataPack"] = project.defaultDataUniqueId;
    oldUids["defaultScriptModulePack"] = project.defaultScriptModuleUniqueId;

    // The managed launch profile's targetModuleUuid is filled from the
    // default pack MANIFEST's script module (getExpectedScriptModuleUuid),
    // which may differ from project.defaultScriptModuleUniqueId. Capture
    // that fill source before any uuid changes so the profile can follow
    // the module it actually targeted.
    const previousScriptModuleUuid = await ProjectUtilities.getDefaultPackScriptModuleUuid(project);

    // Every manifest may be saved below (including by the dependency updates in the default-ID setters), so load
    // each one with its comments first; saving the plain definition loaded during project inference drops them.
    await ProjectUtilities.loadPackManifestsWithComments(project);

    await project.setDefaultResourcePackUniqueIdAndUpdateDependencies(Utilities.createUuid());
    await project.setDefaultBehaviorPackUniqueIdAndUpdateDependencies(Utilities.createUuid());
    project.defaultDataUniqueId = Utilities.createUuid();
    project.defaultScriptModuleUniqueId = Utilities.createUuid();

    const itemsCopy = project.getItemsCopy();
    let assignedDefaultBehaviorPack = false;
    let assignedDefaultResourcePack = false;

    for (let i = 0; i < itemsCopy.length; i++) {
      const pi = itemsCopy[i];

      if (pi.primaryFile) {
        if (pi.itemType === ProjectItemType.behaviorPackManifestJson) {
          const bpManifestJson = await BehaviorManifestDefinition.ensureOnFile(pi.primaryFile);

          if (bpManifestJson) {
            bpManifestJson.randomizeModuleUuids(
              project.defaultScriptModuleUniqueId,
              oldUids["defaultScriptModulePack"]
            );

            if (
              bpManifestJson.id !== oldUids["defaultBehaviorPack"] &&
              bpManifestJson.id !== project.defaultBehaviorPackUniqueId
            ) {
              if (!assignedDefaultBehaviorPack) {
                // Assign the project's default behavior pack UUID to the first unmatched manifest
                // so that applyTitle/applyDescription can find it by UUID later.
                await bpManifestJson.setUuid(project.defaultBehaviorPackUniqueId, project);
                assignedDefaultBehaviorPack = true;
              } else {
                await bpManifestJson.setUuid(Utilities.createUuid(), project);
              }
            } else {
              assignedDefaultBehaviorPack = true;
            }

            // write the new UUIDs now, since later edits (such as applyTitle) work from the file's text
            await bpManifestJson.save();
          }
        } else if (pi.itemType === ProjectItemType.resourcePackManifestJson) {
          const rpManifestJson = await ResourceManifestDefinition.ensureOnFile(pi.primaryFile);

          if (rpManifestJson) {
            rpManifestJson.randomizeModuleUuids(project.defaultDataUniqueId, oldUids["defaultDataModulePack"]);

            if (
              rpManifestJson.id !== oldUids["defaultResourcePack"] &&
              rpManifestJson.id !== project.defaultResourcePackUniqueId
            ) {
              if (!assignedDefaultResourcePack) {
                // Assign the project's default resource pack UUID to the first unmatched manifest
                // so that applyTitle/applyDescription can find it by UUID later.
                await rpManifestJson.setUuid(project.defaultResourcePackUniqueId, project);
                assignedDefaultResourcePack = true;
              } else {
                await rpManifestJson.setUuid(Utilities.createUuid(), project);
              }
            } else {
              assignedDefaultResourcePack = true;
            }

            await rpManifestJson.save();
          }
        }
      }
    }

    // A managed launch profile whose targetModuleUuid was filled from the
    // previous default script module now points at a uuid that no longer
    // exists in any manifest; retarget it to the renamed module. Authored
    // targets pointing elsewhere are preserved (see
    // VsCodeLaunchDefinition.applyScriptModuleUuidChange).
    const newScriptModuleUuid = await ProjectUtilities.getDefaultPackScriptModuleUuid(project);

    for (const pi of itemsCopy) {
      if (pi.itemType === ProjectItemType.vsCodeLaunchJson && pi.storageType === ProjectItemStorageType.singleFile) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          const launch = await VsCodeLaunchDefinition.ensureOnFile(pi.primaryFile);

          if (launch) {
            launch.project = project;

            if (await launch.applyScriptModuleUuidChange(previousScriptModuleUuid, newScriptModuleUuid)) {
              await launch.save();
            }
          }
        }
      }
    }

    await project.save();
  }

  /**
   * The script-module UUID currently declared by the default behavior
   * pack's manifest - the value launch-profile module targeting is filled
   * from - or undefined when no pack, manifest, or script module exists.
   */
  private static async getDefaultPackScriptModuleUuid(project: Project): Promise<string | undefined> {
    const pack = await project.getDefaultBehaviorPack();

    if (pack && pack.manifest instanceof BehaviorManifestDefinition) {
      return pack.manifest.getScriptModule()?.uuid;
    }

    return undefined;
  }

  static sanitizeProjectName(name: string) {
    const lastDash = name.lastIndexOf("-");

    // this is the token format of Electron Storage - remove the random token at the end
    if (lastDash === name.length - 6) {
      name = name.substring(0, name.length - 6);
    }

    return name;
  }

  static CodeReplaceTokens = ["say Hello", 'sendMessage("Hello world'];

  static ImportTypes = {
    vanilla: [
      "MinecraftDimensionTypes",
      "MinecraftBlockTypes",
      "MinecraftItemTypes",
      "MinecraftEntityTypes",
      "MinecraftEffectTypes",
      "MinecraftEnchantmentTypes",
      "MinecraftBiomeTypes",
      "MinecraftFeatureTypes",
      "MinecraftPotionEffectTypes",
      "MinecraftPotionLiquidTypes",
      "MinecraftPotionModifierTypes",
      "MinecraftCooldownCategoryTypes",
    ],
    math: ["Vector3Utils"],
    mcui: [
      "MessageFormResponse",
      "MessageFormData",
      "ActionFormData",
      "ActionFormResponse",
      "ModalFormData",
      "ModalFormResponse",
    ],
    mc: [
      "system",
      "BlockPermutation",
      "BlockSignComponent",
      "CompoundBlockVolume",
      "SignSide",
      "DyeColor",
      "ItemDurabilityComponent",
      "RawMessage",
      "RawText",
      "EntityProjectileComponent",
      "EntityQueryOptions",
      "ButtonPushAfterEvent",
      "ItemStack",
      "MolangVariableMap",
      "EntityInventoryComponent",
      "BlockInventoryComponent",
      "Enchantment",
      "ItemEnchantsComponent",
      "EntityHealthComponent",
      "EntityOnFireComponent",
      "EntityEquippableComponent",
      "EquipmentSlot",
      "EntityItemComponent",
      "EntitySpawnAfterEvent",
      "PistonActivateBeforeEvent",
      "PistonActivateAfterEvent",
      "MusicOptions",
      "WorldSoundOptions",
      "PlayerSoundOptions",
      "DisplaySlotId",
      "ObjectiveSortOrder",
      "TripWireTripAfterEvent",
      "BlockComponentTypes",
      "EntityComponentTypes",
      "ItemComponentTypes",
      "LeverActionAfterEvent",
      "Vector3",
    ],
    mced: [
      "IPlayerUISession",
      "ExtensionContext",
      "IModalToolContainer",
      "registerEditorExtension",
      "ActionManager",
      "IModalTool",
      "ActionTypes",
      "MouseProps",
      "MouseActionType",
      "MouseInputType",
      "KeyboardKey",
      "InputModifier",
      "EditorInputContext",
      "IPropertyPane",
    ],
  };

  static getTopicUrl(topic: string) {
    const tokens = topic.split(".");

    if (tokens.length < 1) {
      return undefined;
    }

    if (
      this.ImportTypes.mc.includes(tokens[0]) ||
      tokens[0] === "World" ||
      tokens[0] === "System" ||
      tokens[0] === "Dimension"
    ) {
      return (
        "https://learn.microsoft.com/minecraft/creator/scriptapi/minecraft/server/" +
        topic.toLowerCase().replace(".", "#")
      );
    }
    if (this.ImportTypes.mcui.includes(tokens[0])) {
      return (
        "https://learn.microsoft.com/minecraft/creator/scriptapi/minecraft/server-ui/" +
        topic.toLowerCase().replace(".", "#")
      );
    }
    if (this.ImportTypes.mced.includes(tokens[0])) {
      return (
        "https://learn.microsoft.com/minecraft/creator/scriptapi/minecraft/server-editor/" +
        topic.toLowerCase().replace(".", "#")
      );
    }

    return undefined;
  }

  static adaptFullSample(content: string) {
    const registerFunction = content.indexOf("export function register");

    if (registerFunction >= 0) {
      let nextParen = content.indexOf("Extension(", registerFunction);

      if (nextParen > registerFunction) {
        content = content.substring(0, registerFunction + 24) + content.substring(nextParen);
      }
    }

    return content;
  }

  static adaptSample(sampleContent: string, fileContent: string) {
    if (sampleContent.indexOf(" mc.") >= 0 && fileContent.indexOf(" as mc") <= 0) {
      sampleContent = sampleContent.replace(/mc./gi, "");
    }

    if (sampleContent.indexOf(" mcui.") >= 0 && fileContent.indexOf(" as mcui") <= 0) {
      sampleContent = sampleContent.replace(/mcui./gi, "");
    }

    return sampleContent;
  }

  static modifyImports(fileContent: string) {
    let startOfCode = fileContent.indexOf("(");
    let nextStartOfCode = fileContent.indexOf("function");

    if (nextStartOfCode >= 0 && nextStartOfCode < startOfCode) {
      startOfCode = nextStartOfCode;
    }

    nextStartOfCode = fileContent.indexOf("class");

    if (nextStartOfCode >= 0 && nextStartOfCode < startOfCode) {
      startOfCode = nextStartOfCode;
    }

    const previousNewLine = fileContent.lastIndexOf("\n", startOfCode);

    if (previousNewLine >= 0) {
      startOfCode = previousNewLine;
    }

    if (startOfCode > 0) {
      let introContent = fileContent.substring(0, startOfCode);
      const restOfContent = fileContent.substring(startOfCode);

      introContent = ProjectUtilities.ensureImportLines(
        introContent,
        restOfContent,
        "@minecraft/server",
        this.ImportTypes.mc
      );

      introContent = ProjectUtilities.ensureImportLines(
        introContent,
        restOfContent,
        "@minecraft/server-ui",
        this.ImportTypes.mcui
      );

      introContent = ProjectUtilities.ensureImportLines(
        introContent,
        restOfContent,
        "@minecraft/vanilla-data",
        this.ImportTypes.vanilla
      );

      introContent = ProjectUtilities.ensureImportLines(
        introContent,
        restOfContent,
        "@minecraft/math",
        this.ImportTypes.math
      );

      fileContent = introContent + restOfContent;
    }

    return fileContent;
  }

  static ensureImportLines(
    introSection: string,
    restOfContent: string,
    moduleName: string,
    importCollection: string[]
  ) {
    for (const importType of importCollection) {
      if (restOfContent.indexOf(importType) >= 0) {
        let importLineIndex = introSection.indexOf('from "' + moduleName + '";');

        if (importLineIndex < 0) {
          introSection = 'import {} from "' + moduleName + '";\n' + introSection;
          importLineIndex = 10;
        }

        let previousNewLine = introSection.lastIndexOf("\n", importLineIndex);

        if (previousNewLine < 0) {
          previousNewLine = 0;
        }

        let endNewLine = introSection.indexOf("\n", importLineIndex);

        if (endNewLine > previousNewLine) {
          let importLine = introSection.substring(previousNewLine, endNewLine);

          const leftBracket = importLine.indexOf("{");
          const rightBracket = importLine.indexOf("}");

          if (leftBracket > 0 && rightBracket > leftBracket) {
            const interior = importLine.substring(leftBracket + 1, rightBracket).trim();

            let injectToken = importType;

            // is there one token already in the import linte
            if (interior.length > 0) {
              injectToken = ", " + injectToken;
            }

            importLine = importLine.substring(0, rightBracket) + injectToken + importLine.substring(rightBracket);
          }

          introSection = introSection.substring(0, previousNewLine) + importLine + introSection.substring(endNewLine);
        }
      }
    }

    return introSection;
  }

  static async ensureTypeScriptFileWith(
    project: Project,
    token: string,
    templateSet: string,
    templateName: string,
    fileNameCore: string,
    replacers: { [sourceString: string]: string }
  ) {
    const itemsCopy = project.getItemsCopy();

    for (const projectItem of itemsCopy) {
      if (projectItem.itemType === ProjectItemType.ts) {
        await projectItem.loadFileContent();

        if (projectItem.primaryFile) {
          const tsJson = await TypeScriptDefinition.ensureOnFile(projectItem.primaryFile);

          if (tsJson?.data && tsJson.data.indexOf(token) >= 0) {
            return;
          }
        }
      }
    }

    const snippet = await Database.getSnippet(templateSet, templateName);
    const scriptFolder = await project.ensureDefaultScriptsFolder();

    await scriptFolder.load();

    if (!snippet) {
      Log.error("Could not find template " + templateSet, templateName);
      return;
    }

    const file = scriptFolder.ensureFile(fileNameCore + ".ts");

    let snippetInjectContent = "\n" + snippet.body.join("\n") + "\n";

    for (const replacerToken in replacers) {
      const targetReplace = replacers[replacerToken];

      if (targetReplace) {
        // replace with something better.
        while (snippetInjectContent.indexOf(replacerToken) >= 0) {
          snippetInjectContent = snippetInjectContent.replace(replacerToken, replacers[replacerToken]);
        }
      }
    }

    file.setContent(snippetInjectContent);

    await file.saveContent();

    project.ensureItemFromFile(file, ProjectItemType.ts, FolderContext.behaviorPack);
  }

  static async injectSnippet(project: Project, snippet: ISnippet, fullScriptBoxReplace: boolean) {
    let snippetInjectContent = "\n" + snippet.body.join("\n") + "\n";

    const folder = await project.ensureDefaultScriptsFolder();

    await folder.load();

    // Log.debugAlert("Inject snippet considering folder: " + folder.storageRelativePath + "|" + replaceContent);
    for (const fileName in folder.files) {
      const file = folder.files[fileName];

      if (file !== undefined) {
        if (fullScriptBoxReplace && fileName === "ScriptBox.ts") {
          snippetInjectContent = ProjectUtilities.adaptFullSample(snippetInjectContent);

          file.setContent(snippetInjectContent);
        } else {
          const type = StorageUtilities.getTypeFromName(file.name);

          if (type === "ts" || type === "js") {
            if (!file.isContentLoaded) {
              await file.loadContent();
            }

            // Log.debugAlert("Inject snippet considering file: " + file.storageRelativePath + "|" + file.content?.length);
            if (file.content && typeof file.content === "string") {
              let content = file.content;

              for (let i = 0; i < this.CodeReplaceTokens.length; i++) {
                const token = content.indexOf(this.CodeReplaceTokens[i]);

                if (token >= 0) {
                  const previousNewLine = content.lastIndexOf("\n", token);
                  const nextNewLine = content.indexOf("\n", token);
                  if (previousNewLine >= 0 && nextNewLine > previousNewLine) {
                    snippetInjectContent = ProjectUtilities.adaptSample(snippetInjectContent, content);

                    content =
                      content.substring(0, previousNewLine) + snippetInjectContent + content.substring(nextNewLine + 1);

                    if (
                      snippetInjectContent.indexOf("overworld") >= 0 &&
                      snippetInjectContent.indexOf("const overworld") <= 0
                    ) {
                      let firstComment = content.indexOf("//");
                      if (firstComment >= 0) {
                        content =
                          content.substring(0, firstComment) +
                          '  const overworld = mc.world.getDimension("overworld");\n' +
                          content.substring(firstComment, content.length);
                      }
                    }

                    content = ProjectUtilities.modifyImports(content);

                    file.setContent(content);
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  static async addBlockType(project: Project, blockTypeId?: string, blockTypeName?: string) {
    const defaultBehaviorPackPath = await ProjectUtilities.getBaseBehaviorPackPath(project);
    const defaultScriptsPath = await ProjectUtilities.getBaseScriptsPath(project);

    if (defaultBehaviorPackPath === undefined || defaultScriptsPath === undefined) {
      return;
    }

    await Database.getReleaseVanillaBehaviorPackFolder();

    if (Database.releaseVanillaBehaviorPackFolder === null) {
      Log.fail("Could not find default behavior pack folder");
      return;
    }

    const sourceFile = Database.releaseVanillaBehaviorPackFolder
      .ensureFolder("blocks")
      .ensureFile(blockTypeId + ".json");

    if (!sourceFile.isContentLoaded) {
      await sourceFile.loadContent(true);
    }

    if (
      !sourceFile.content ||
      sourceFile.content === "" ||
      sourceFile.content === "null" ||
      sourceFile.content instanceof Uint8Array
    ) {
      Log.fail("Block at '" + sourceFile.fullPath + "' is empty.");
      return;
    }

    const name = blockTypeId ? MinecraftUtilities.canonicalizeName(blockTypeId) : "block";

    const nextBlockTypeName = blockTypeName ? blockTypeName : name;

    const candidateFilePath = await ProjectUtilities.getFileName(
      project,
      defaultBehaviorPackPath + "blocks/",
      nextBlockTypeName,
      "json",
      true
    );

    if (candidateFilePath === undefined) {
      return;
    }

    const pi = project.ensureItemByProjectPath(
      candidateFilePath,
      ProjectItemStorageType.singleFile,
      nextBlockTypeName,
      ProjectItemType.blockTypeBehavior,
      FolderContext.behaviorPack,
      undefined,
      ProjectItemCreationType.normal
    );

    const file = await pi.loadFileContent();

    if (file !== null) {
      const content = Utilities.fixJsonContent(sourceFile.content);

      file.setContent(content);

      const bt = await BlockTypeDefinition.ensureOnFile(file, undefined);

      if (bt) {
        bt.id =
          nextBlockTypeName.indexOf(":") >= 0
            ? nextBlockTypeName
            : project.effectiveDefaultNamespace + ":" + nextBlockTypeName;

        bt.persist();
      }

      await file.saveContent(true);
    }
    /*
    if (project.preferredScriptLanguage === ProjectScriptLanguage.javaScript) {
      const candidateJsFilePath = await ProjectUtilities.getFileName(
        project,
        defaultScriptsPath + "generated/",
        nextBlockTypeName + ".base",
        "js",
        true
      );

      if (candidateJsFilePath) {
        const piGenJs = project.ensureItemByProjectPath(
          candidateJsFilePath,
          ProjectItemStorageType.singleFile,
          StorageUtilities.getLeafName(candidateJsFilePath),
          ProjectItemType.blockTypeBaseJs,
          undefined,
          ProjectItemCreationType.generated
        );

        await ProjectAutogeneration.updateItemAutogeneration(piGenJs);
      }
    } else if (project.preferredScriptLanguage === ProjectScriptLanguage.typeScript) {
      const candidateJsFilePath = await ProjectUtilities.getFileName(
        project,
        defaultScriptsPath + "generated/",
        nextBlockTypeName + ".base",
        "ts",
        true
      );

      if (candidateJsFilePath) {
        const piGenJs = project.ensureItemByProjectPath(
          candidateJsFilePath,
          ProjectItemStorageType.singleFile,
          StorageUtilities.getLeafName(candidateJsFilePath),
          ProjectItemType.blockTypeBaseTs,
          undefined,
          ProjectItemCreationType.normal
        );

        await ProjectAutogeneration.updateItemAutogeneration(piGenJs);
      }
    }*/
  }

  static canonicalizeStoragePath(path: string | null | undefined) {
    if (!path) {
      return "";
    }

    path = path.toLowerCase();

    return path;
  }

  static canonicalizeNamespace(path: string | null | undefined) {
    if (!path) {
      return "";
    }

    path = path.toLowerCase();
    path = path.replace(/ /gi, "");
    path = path.replace(/:/gi, "");

    return path;
  }

  static async getFileName(
    project: Project,
    basePath: string,
    baseName: string,
    extension: string,
    includeBase: boolean
  ) {
    if (project.projectFolder === null) {
      return undefined;
    }

    let index = 0;

    if (includeBase) {
      index = -1;
    }

    let candidateFilePath = "";
    const projectFolder = project.projectFolder;
    let candidateFile = null;

    await projectFolder.ensureFolderFromRelativePath(basePath);
    await projectFolder.ensureExists();

    // find a filename not in use
    do {
      index++;

      if (index === 0) {
        candidateFilePath = basePath + baseName + "." + extension;
      } else {
        candidateFilePath = basePath + baseName + index + "." + extension;
      }

      candidateFile = await projectFolder.getFileFromRelativePath(candidateFilePath);
    } while (candidateFile !== null && candidateFile !== undefined);

    return candidateFilePath;
  }
}
