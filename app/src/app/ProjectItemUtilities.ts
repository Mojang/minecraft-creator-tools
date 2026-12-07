// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IColor from "../core/IColor";
import Utilities from "../core/Utilities";
import SemanticVersion from "../core/versioning/SemanticVersion";
import { PackType } from "../minecraft/Pack";
import { VibrantVisualsFileExtensionVariants } from "../minecraft/TextureDefinition";
import StorageUtilities from "../storage/StorageUtilities";
import { ProjectItemCategory, ProjectItemType } from "./IProjectItemData";
import IProjectItemRelationship from "./IProjectItemRelationship";
import Project from "./Project";
import ProjectItem from "./ProjectItem";
import ProjectUtilities from "./ProjectUtilities";
import { getColorForProjectItemType, getProjectItemTypeGroup, ProjectItemTypeGroup } from "./ProjectItemTypeInfo";
import { getProjectItemDefaults } from "./project/projectItems/ProjectItemValues";

// an attempt to group related things together via sort order. Used in the UI item list.
// Order: Design → Scripts/Logic → Entity Types → Item Types → Block Types → World/Worldgen →
//        Models/Animations → Textures/Audio → Vibrant Visuals → UI/UX → Skins → Config/Dev → Packaging → Meta
// This order keeps logical groupings together to make projects easier to navigate.
export const ProjectItemSortOrder = [
  // ═══════════════════════════════════════════════════════════════════════════
  // DESIGN - Design pack content for planning/iteration
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.designTexture,
  ProjectItemType.designPackManifestJson,
  ProjectItemType.designPackFolder,
  ProjectItemType.actionSet,

  // ═══════════════════════════════════════════════════════════════════════════
  // SCRIPTS & LOGIC - Code and command logic (Emerald Green)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.ts,
  ProjectItemType.js,
  ProjectItemType.MCFunction,
  ProjectItemType.tickJson,
  ProjectItemType.functionEventJson,
  ProjectItemType.testJs,
  ProjectItemType.entityTypeBaseJs,
  ProjectItemType.entityTypeBaseTs,
  ProjectItemType.blockTypeBaseJs,
  ProjectItemType.blockTypeBaseTs,
  ProjectItemType.catalogIndexJs,
  ProjectItemType.buildProcessedJs,
  ProjectItemType.animationBehaviorJson, // Behavior-side animations are logic
  ProjectItemType.animationControllerBehaviorJson,

  // ═══════════════════════════════════════════════════════════════════════════
  // ENTITY TYPES - Mobs, creatures, NPCs (Enderman Purple)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.entityTypeBehavior,
  ProjectItemType.entityTypeResource,
  ProjectItemType.spawnRuleBehavior,
  ProjectItemType.spawnGroupJson,
  ProjectItemType.dialogueBehaviorJson,
  ProjectItemType.behaviorTreeJson,

  // ═══════════════════════════════════════════════════════════════════════════
  // ITEM TYPES - Items, loot, recipes, trading (Gold/Amber)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.itemTypeBehavior,
  ProjectItemType.itemTypeLegacyResource,
  ProjectItemType.attachableResourceJson,
  ProjectItemType.itemTextureJson,
  ProjectItemType.lootTableBehavior,
  ProjectItemType.recipeBehavior,
  ProjectItemType.tradingBehaviorJson,
  ProjectItemType.craftingItemCatalog,

  // ═══════════════════════════════════════════════════════════════════════════
  // BLOCK TYPES - Blocks and terrain (Stone Gray)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.blockTypeBehavior,
  ProjectItemType.blocksCatalogResourceJson,
  ProjectItemType.blockTypeResourceJsonDoNotUse,
  ProjectItemType.blockCulling,
  ProjectItemType.blockMaterialsBehaviorJson,
  ProjectItemType.terrainTextureCatalogResourceJson,
  ProjectItemType.voxelShapeBehavior,

  // ═══════════════════════════════════════════════════════════════════════════
  // WORLD & WORLDGEN - Worlds, biomes, features, dimensions (Grass Lime)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.worldFolder,
  ProjectItemType.worldTemplateManifestJson,
  ProjectItemType.MCWorld,
  ProjectItemType.MCProject,
  ProjectItemType.MCTemplate,
  ProjectItemType.worldTest,
  ProjectItemType.levelDat,
  ProjectItemType.levelDatOld,
  ProjectItemType.behaviorPackListJson,
  ProjectItemType.resourcePackListJson,
  ProjectItemType.behaviorPackHistoryListJson,
  ProjectItemType.resourcePackHistoryListJson,
  ProjectItemType.levelDbLdb,
  ProjectItemType.levelDbLog,
  ProjectItemType.levelDbCurrent,
  ProjectItemType.levelDbManifest,
  ProjectItemType.structure,
  ProjectItemType.volumeBehaviorJson,
  // Biomes
  ProjectItemType.biomeBehavior,
  ProjectItemType.biomeResource,
  ProjectItemType.biomesClientCatalogResource,
  // Features and jigsaw structures
  ProjectItemType.featureRuleBehavior,
  ProjectItemType.featureBehavior,
  ProjectItemType.jigsawStructureSet,
  ProjectItemType.jigsawStructure,
  ProjectItemType.jigsawTemplatePool,
  ProjectItemType.jigsawProcessorList,
  ProjectItemType.dimensionJson,

  // ═══════════════════════════════════════════════════════════════════════════
  // MODELS & ANIMATIONS - Geometry, animations, render controllers (Diamond Cyan)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.modelGeometryJson,
  ProjectItemType.animationResourceJson,
  ProjectItemType.animationControllerResourceJson,
  ProjectItemType.renderControllerJson,
  ProjectItemType.particleJson,

  // ═══════════════════════════════════════════════════════════════════════════
  // TEXTURES & AUDIO - Visual and audio assets (Pink Dye)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.texture,
  ProjectItemType.image,
  ProjectItemType.packIconImage,
  ProjectItemType.marketingAssetImage,
  ProjectItemType.storeAssetImage,
  ProjectItemType.textureListJson,
  ProjectItemType.flipbookTexturesJson,
  ProjectItemType.fogResourceJson,
  // Audio
  ProjectItemType.soundCatalog,
  ProjectItemType.soundDefinitionCatalog,
  ProjectItemType.musicDefinitionJson,
  ProjectItemType.audio,

  // ═══════════════════════════════════════════════════════════════════════════
  // VIBRANT VISUALS - Deferred rendering, PBR, lighting (Amethyst)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.lightingJson,
  ProjectItemType.colorGradingJson,
  ProjectItemType.atmosphericsJson,
  ProjectItemType.pbrJson,
  ProjectItemType.pointLightsJson,
  ProjectItemType.waterJson,
  ProjectItemType.shadowsJson,
  ProjectItemType.textureSetJson,

  // ═══════════════════════════════════════════════════════════════════════════
  // UI & LOCALIZATION - JSON UI, languages, dialogs (Pumpkin Orange)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.uiJson,
  ProjectItemType.uiTexture,
  ProjectItemType.ninesliceJson,
  ProjectItemType.globalVariablesJson,
  ProjectItemType.languagesCatalogJson,
  ProjectItemType.lang,
  ProjectItemType.loadingMessagesJson,
  ProjectItemType.splashesJson,
  ProjectItemType.emoticonsJson,
  ProjectItemType.fontMetadataJson,

  // ═══════════════════════════════════════════════════════════════════════════
  // SKINS & PERSONAS - Player customization (Leather Brown)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.skinCatalogJson,
  ProjectItemType.skinPackGeometryJson,
  ProjectItemType.skinPackTextureBackCompatJson,
  ProjectItemType.skinPackManifestJson,
  ProjectItemType.skinPackFolder,
  ProjectItemType.personaJson,
  ProjectItemType.personaManifestJson,
  ProjectItemType.personaPackFolder,

  // ═══════════════════════════════════════════════════════════════════════════
  // CONFIG & DEV - Build tools, manifests, VS Code (Iron Slate)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.behaviorPackManifestJson,
  ProjectItemType.resourcePackManifestJson,
  ProjectItemType.behaviorPackFolder,
  ProjectItemType.resourcePackFolder,
  ProjectItemType.tsconfigJson,
  ProjectItemType.packageJson,
  ProjectItemType.packageLockJson,
  ProjectItemType.vsCodeLaunchJson,
  ProjectItemType.vsCodeTasksJson,
  ProjectItemType.vsCodeSettingsJson,
  ProjectItemType.vsCodeExtensionsJson,
  ProjectItemType.justConfigTs,
  ProjectItemType.jsMap,
  ProjectItemType.esLintConfigMjs,
  ProjectItemType.env,
  ProjectItemType.prettierRcJson,
  ProjectItemType.jsconfigJson,
  ProjectItemType.cameraBehaviorJson,
  ProjectItemType.cameraResourceJson,
  ProjectItemType.aimAssistPresetJson,
  ProjectItemType.aimAssistCategoryJson,
  ProjectItemType.sdlLayout,
  ProjectItemType.lodJson,
  ProjectItemType.rendererJson,
  ProjectItemType.uniformsJson,
  ProjectItemType.materialsResourceJson,
  ProjectItemType.material,
  ProjectItemType.materialSetJson,
  ProjectItemType.materialVertex,
  ProjectItemType.materialFragment,
  ProjectItemType.materialGeometry,
  ProjectItemType.fileListArrayJson,
  ProjectItemType.educationJson,

  // ═══════════════════════════════════════════════════════════════════════════
  // PACKAGING - Archives and packages (Redstone Red)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.MCAddon,
  ProjectItemType.MCPack,
  ProjectItemType.zip,
  ProjectItemType.contentsJson,

  // ═══════════════════════════════════════════════════════════════════════════
  // META & DOCUMENTATION - Docs, forms, metadata (Book Brown)
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.dataForm,
  ProjectItemType.docInfoJson,
  ProjectItemType.scriptTypesJson,
  ProjectItemType.commandSetDefinitionJson,
  ProjectItemType.docfxJson,
  ProjectItemType.jsdocJson,
  ProjectItemType.markdownDocumentation,
  ProjectItemType.documentedTypeFolder,
  ProjectItemType.documentedCommandFolder,
  ProjectItemType.contentIndexJson,
  ProjectItemType.contentReportJson,
  ProjectItemType.mcToolsProjectPreferences,
  ProjectItemType.projectSummaryMetadata,
  ProjectItemType.engineOrderingJson,
  ProjectItemType.vanillaDataJson,
  ProjectItemType.tagsMetadata,

  // ═══════════════════════════════════════════════════════════════════════════
  // UNKNOWN - Fallback for unrecognized types
  // ═══════════════════════════════════════════════════════════════════════════
  ProjectItemType.unknownJson,
  ProjectItemType.unknown,
];

export const FormMappings: {
  [typeIdAsString: string]: {
    formCategory: string;
    formName: string;
    select?: string;
  };
} = {
  /*  ["" + ProjectItemType.atmosphericsJson]: {
    formCategory: "client_deferred_rendering",
    formName: "atmosphericscattering_atmosphericscatteringconfigsettings",
    select: "minecraft:atmosphere_settings",
  },
  ["" + ProjectItemType.colorGradingJson]: {
    formCategory: "client_deferred_rendering",
    formName: "colorgraderconfig_colorgradingparameterssrc",
    select: "minecraft:color_grading_settings",
  },
  ["" + ProjectItemType.lightingJson]: {
    formCategory: "client_deferred_rendering",
    formName: "lightinggroup_lightingimpl_1_21_70",
    select: "minecraft:lighting_settings",
  },
  ["" + ProjectItemType.pbrJson]: {
    formCategory: "client_deferred_rendering",
    formName: "pbrfallbackconfig_pbrfallbackconfigsettings",
    select: "minecraft:pbr_fallback_settings",
  },
  ["" + ProjectItemType.waterJson]: {
    formCategory: "client_deferred_rendering",
    formName: "waterconfig_waterconfigsettingsv1",
    select: "minecraft:water_settings",
  },
  ["" + ProjectItemType.shadowsJson]: {
    formCategory: "client_deferred_rendering",
    formName: "shadowstylizationconfig_shadowstylizationconfigsettings",
    select: "minecraft:shadow_settings",
  },
  ["" + ProjectItemType.pointLightsJson]: {
    formCategory: "client_deferred_rendering",
    formName: "pointlightconfig_pointlightconfigsettings",
    select: "minecraft:point_light_settings",
  },*/
};

/** Lowercase names of the folders where Creator Tools keeps its own working files (see isInCreatorToolsFolder). */
const CreatorToolsFolderNames: readonly string[] = ["design_packs", ".mct"];

/**
 * Item types of the manifests that make a folder something Minecraft loads: a behavior, resource,
 * skin, or persona pack, or a world template. Creator Tools' own design packs never ship.
 */
const PackManifestItemTypes: readonly ProjectItemType[] = [
  ProjectItemType.behaviorPackManifestJson,
  ProjectItemType.resourcePackManifestJson,
  ProjectItemType.skinPackManifestJson,
  ProjectItemType.personaManifestJson,
  ProjectItemType.worldTemplateManifestJson,
];

/** The parts of a pack manifest that link packs together. */
interface IPackManifestLinks {
  header?: { uuid?: unknown; version?: unknown };
  dependencies?: unknown;
}

/**
 * A reference to a pack, from a manifest's `dependencies` or a world's pack list: the pack's
 * lowercase header UUID, and the version it asks for when it names a valid one.
 */
interface IPackReference {
  uuid: string;
  version?: SemanticVersion;
}

/** A pack's folder (a canonicalized project path ending in "/") and its header version, when valid. */
interface IPackFolder {
  folderPath: string;
  version?: SemanticVersion;
}

/** Matches the folder of a pack embedded in a world: "<world folder>/behavior_packs/<pack>/" (or resource_packs). */
const WorldEmbeddedPackFolderPattern = /^(.*\/)(?:behavior_packs|resource_packs)\/[^/]+\/$/;

export default class ProjectItemUtilities {
  static inferTypeFromContent(
    content: Uint8Array | string,
    fileName: string
  ): { itemType: ProjectItemType; packType?: PackType; path?: string } {
    const type = StorageUtilities.getTypeFromName(fileName);

    if (typeof content === "string") {
      switch (type) {
        case "json":
          return ProjectItemUtilities.inferTypeFromJsonContent(content, fileName);
      }
    } else {
      switch (type) {
        case "png":
          return { itemType: ProjectItemType.texture, packType: PackType.resource, path: "/textures/ " };
      }
    }

    return { itemType: ProjectItemType.unknown, packType: PackType.behavior, path: "/" };
  }

  static getFormPathForType(itemType: ProjectItemType) {
    switch (itemType) {
      case ProjectItemType.entityTypeBehavior:
        return "entity/entity_behavior_document";
      case ProjectItemType.biomeBehavior:
        return "biome/biome_json_file";
      case ProjectItemType.blockCulling:
        return "block_culling/blockculling";
      case ProjectItemType.biomesClientCatalogResource:
        // Note: This is the legacy biomes_client.json format, NOT the newer client_biome format
        // which has format_version and minecraft:client_biome structure
        return "biomes_client/biomes_client";
      case ProjectItemType.atmosphericsJson:
        return "client_deferred_rendering/atmosphericscattering_atmosphericscatteringconfigsettings";
      case ProjectItemType.colorGradingJson:
        return "client_deferred_rendering/colorgraderconfig_colorgradingparameterssrc";
      case ProjectItemType.lightingJson:
        return "client_deferred_rendering/lightinggroup_lightingimpl_1_21_70";
      case ProjectItemType.pbrJson:
        return "client_deferred_rendering/pbrfallbackconfig_pbrfallbackconfigsettings";
      case ProjectItemType.pointLightsJson:
        return "client_deferred_rendering/pointlightconfig_pointlightconfigsettings";
      case ProjectItemType.shadowsJson:
        return "client_deferred_rendering/shadowstylizationconfig_shadowstylizationconfigsettings";
      case ProjectItemType.waterJson:
        return "client_deferred_rendering/waterconfig_waterconfigsettingsv1";
      case ProjectItemType.itemTypeLegacyResource:
        return "client_item/resource";
      case ProjectItemType.featureRuleBehavior:
        return "feature/feature_rule_definition";
      case ProjectItemType.featureBehavior:
        return "features/features";
      case ProjectItemType.fogResourceJson:
        return "fogs/fogs";
      case ProjectItemType.jigsawStructure:
        return "jigsaw/minecraft_jigsaw_structure_metadata";
      case ProjectItemType.spawnRuleBehavior:
        return "spawn/spawn_rules_document";
      case ProjectItemType.modelGeometryJson:
        return "visual/geometry.v1.21.0";
      case ProjectItemType.textureSetJson:
        return "visual/texture_set.v1.21.30";
      case ProjectItemType.voxelShapeBehavior:
        return "voxel_shapes/voxel_shape_document";
      default:
        return undefined;
    }
  }

  /**
   * Returns the path to a community/Blockception JSON schema for the given item type.
   * These schemas are located in public/res/latest/schemas/ and are loaded via Database.getCommunitySchema().
   */
  static getCommunitySchemaPathForType(itemType: ProjectItemType) {
    switch (itemType) {
      case ProjectItemType.behaviorPackManifestJson:
        return "general/manifest.json";
      case ProjectItemType.behaviorPackListJson:
        return "general/world_x_packs.json";
      case ProjectItemType.resourcePackListJson:
        return "general/world_x_packs.json";
      case ProjectItemType.animationControllerBehaviorJson:
        return "behavior/animation_controllers/animation_controller.json";
      case ProjectItemType.animationBehaviorJson:
        return "behavior/animations/animations.json";
      case ProjectItemType.blockTypeBehavior:
        return "behavior/blocks/blocks.json";
      case ProjectItemType.itemTypeBehavior:
        return "behavior/items/items.json";
      case ProjectItemType.lootTableBehavior:
        return "behavior/loot_tables/loot_tables.json";
      case ProjectItemType.dialogueBehaviorJson:
        return "behavior/dialogue/dialogue.json";
      case ProjectItemType.entityTypeBehavior:
        return "behavior/entities/entities.json";
      case ProjectItemType.atmosphericsJson:
        return "resource/atmospherics/atmospherics.json";
      case ProjectItemType.blocksCatalogResourceJson:
        return "resource/blocks.json";
      case ProjectItemType.soundCatalog:
        return "resource/sounds.json";
      case ProjectItemType.animationResourceJson:
        return "resource/animations/actor_animation.json";
      case ProjectItemType.animationControllerResourceJson:
        return "resource/animation_controllers/animation_controller.json";
      case ProjectItemType.entityTypeResource:
        return "resource/entity/entity.json";
      case ProjectItemType.fogResourceJson:
        return "resource/fog/fog.json";
      case ProjectItemType.modelGeometryJson:
        return "resource/models/entity/model_entity.json";
      case ProjectItemType.biomesClientCatalogResource:
        return "resource/biomes_client.json";
      case ProjectItemType.particleJson:
        return "resource/particles/particles.json";
      case ProjectItemType.renderControllerJson:
        return "resource/render_controllers/render_controllers.json";
      case ProjectItemType.blockCulling:
        return "resource/block_culling/block_culling.json";
      case ProjectItemType.craftingItemCatalog:
        return "behavior/item_catalog/crafting_item_catalog.json";
      //     case ProjectItemType.uiTextureJson:
      //        return "resource/textures/ui_texture_definition.json";
      case ProjectItemType.languagesCatalogJson:
        return "language/languages.json";
      case ProjectItemType.featureBehavior:
        return "behavior/features/features.json";
      case ProjectItemType.featureRuleBehavior:
        return "behavior/feature_rules/feature_rules.json";
      case ProjectItemType.functionEventJson:
        return "behavior/functions/tick.json";
      case ProjectItemType.recipeBehavior:
        return "behavior/recipes/recipes.json";
      case ProjectItemType.spawnRuleBehavior:
        return "behavior/spawn_rules/spawn_rules.json";
      case ProjectItemType.tradingBehaviorJson:
        return "behavior/trading/trading.json";
      case ProjectItemType.attachableResourceJson:
        return "resource/attachables/attachables.json";
      case ProjectItemType.itemTypeLegacyResource:
        return "resource/items/items.json";
      case ProjectItemType.materialsResourceJson:
        return "resource/materials/materials.json";
      case ProjectItemType.musicDefinitionJson:
        return "resource/sounds/music_definitions.json";
      case ProjectItemType.soundDefinitionCatalog:
        return "resource/sounds/sound_definitions.json";
      case ProjectItemType.blockTypeResourceJsonDoNotUse:
        return "resource/blocks.json";
      case ProjectItemType.uiJson:
        return "resource/ui/ui.json";
      case ProjectItemType.tickJson:
        return "behavior/functions/tick.json";
      case ProjectItemType.flipbookTexturesJson:
        return "resource/textures/flipbook_textures.json";
      case ProjectItemType.itemTextureJson:
        return "resource/textures/item_texture.json";
      case ProjectItemType.terrainTextureCatalogResourceJson:
        return "resource/textures/terrain_texture.json";
      case ProjectItemType.globalVariablesJson:
        return "resource/ui/_global_variables.json";

      default:
        return undefined;
    }
  }

  /**
   * Returns the path to an official JSON schema for the given item type.
   * These schemas are located in public/schemas/ and are loaded via Database.getOfficialSchema().
   * The official schemas have different naming conventions than community schemas.
   */
  static getOfficialSchemaPathForType(itemType: ProjectItemType): string | undefined {
    switch (itemType) {
      // Behavior pack types
      case ProjectItemType.entityTypeBehavior:
        return "bp/entities/index.schema.json";
      case ProjectItemType.blockTypeBehavior:
        return "bp/blocks/index.schema.json";
      case ProjectItemType.itemTypeBehavior:
        return "bp/items/index.schema.json";
      case ProjectItemType.recipeBehavior:
        return "bp/recipes/index.schema.json";
      case ProjectItemType.lootTableBehavior:
        return "bp/loot_tables/index.schema.json";
      case ProjectItemType.spawnRuleBehavior:
        return "bp/spawn_rules/index.schema.json";
      case ProjectItemType.dialogueBehaviorJson:
        return "bp/dialogue/index.schema.json";
      case ProjectItemType.featureBehavior:
        return "bp/features/index.schema.json";
      case ProjectItemType.featureRuleBehavior:
        return "bp/feature_rules/index.schema.json";
      case ProjectItemType.tradingBehaviorJson:
        return "bp/trading/index.schema.json";
      case ProjectItemType.biomeBehavior:
        return "bp/biomes/index.schema.json";

      // Animation types
      case ProjectItemType.animationBehaviorJson:
        return "bp/animations/index.schema.json";
      case ProjectItemType.animationControllerBehaviorJson:
        return "bp/animation_controllers/index.schema.json";
      case ProjectItemType.animationResourceJson:
        return "bp/animations/index.schema.json";
      case ProjectItemType.animationControllerResourceJson:
        return "bp/animation_controllers/index.schema.json";

      // Resource pack types
      case ProjectItemType.attachableResourceJson:
        return "rp/attachables/index.schema.json";
      case ProjectItemType.fogResourceJson:
        return "rp/fogs/index.schema.json";
      case ProjectItemType.particleJson:
        return "rp/particles/index.schema.json";
      case ProjectItemType.renderControllerJson:
        return "rp/render_controllers/index.schema.json";
      case ProjectItemType.blocksCatalogResourceJson:
        return "rp/textures/blocks_resource.schema.json";
      case ProjectItemType.soundDefinitionCatalog:
        return "rp/sounds/index.schema.json";
      case ProjectItemType.terrainTextureCatalogResourceJson:
        return "rp/textures/terrain_texture.schema.json";
      case ProjectItemType.itemTextureJson:
        return "rp/textures/item_texture.schema.json";
      case ProjectItemType.flipbookTexturesJson:
        return "rp/textures/flipbook_textures.schema.json";
      case ProjectItemType.biomesClientCatalogResource:
        return "rp/biomes_client/index.schema.json";
      case ProjectItemType.entityTypeResource:
        return "rp/entity/index.schema.json";
      case ProjectItemType.modelGeometryJson:
        return "rp/models/index.schema.json";
      case ProjectItemType.textureSetJson:
        return "rp/textures/texture_set.schema.json";

      // UI types
      case ProjectItemType.uiJson:
        return "rp/ui/index.schema.json";
      case ProjectItemType.globalVariablesJson:
        return "rp/ui/global_variables.schema.json";

      // Manifest types
      case ProjectItemType.behaviorPackManifestJson:
        return "bp/manifest/index.schema.json";
      case ProjectItemType.resourcePackManifestJson:
        return "rp/manifest/index.schema.json";

      // Block culling
      case ProjectItemType.blockCulling:
        return "rp/block_culling/index.schema.json";

      // Resource pack catalog types
      case ProjectItemType.languagesCatalogJson:
        return "rp/texts/languages.schema.json";
      case ProjectItemType.musicDefinitionJson:
        return "rp/sounds/music_definitions.schema.json";

      // Behavior pack types
      case ProjectItemType.tickJson:
        return "bp/functions/tick.schema.json";

      // Voxel shapes
      case ProjectItemType.voxelShapeBehavior:
        return "bp/voxel_shapes/index.schema.json";

      // World types
      case ProjectItemType.behaviorPackListJson:
      case ProjectItemType.resourcePackListJson:
        return "world/world_packs.schema.json";

      default:
        return undefined;
    }
  }

  static inferTypeFromJsonContent(
    jsonContent: string,
    fileName: string
  ): { itemType: ProjectItemType; packType?: PackType; path?: string } {
    const fileBaseName = StorageUtilities.getBaseFromName(fileName);

    if (fileBaseName) {
      if (fileBaseName.endsWith(".mci")) {
        return { itemType: ProjectItemType.contentIndexJson };
      } else if (fileBaseName.endsWith(".mcr")) {
        return { itemType: ProjectItemType.contentReportJson };
      }
    }

    const firstHundred = jsonContent.substring(0, 100);

    if (
      firstHundred.indexOf('"minecraft:recipe_shaped"') >= 0 ||
      firstHundred.indexOf('"minecraft:recipe_shapeless"') >= 0
    ) {
      return { itemType: ProjectItemType.recipeBehavior };
    } else if (firstHundred.indexOf('"minecraft:entity"') >= 0) {
      return { itemType: ProjectItemType.entityTypeBehavior };
    } else if (firstHundred.indexOf('"minecraft:item"') >= 0) {
      return { itemType: ProjectItemType.itemTypeBehavior };
    } else if (firstHundred.indexOf('"pools"') >= 0) {
      return { itemType: ProjectItemType.itemTypeBehavior };
    } else if (firstHundred.indexOf('"minecraft:spawn_rules"') >= 0) {
      return { itemType: ProjectItemType.spawnRuleBehavior };
    } else if (firstHundred.indexOf('"tiers"') >= 0) {
      return { itemType: ProjectItemType.tradingBehaviorJson };
    } else if (firstHundred.indexOf('"animation_controllers"') >= 0) {
      return { itemType: ProjectItemType.animationControllerResourceJson, packType: PackType.resource };
    } else if (firstHundred.indexOf('"animations"') >= 0) {
      return { itemType: ProjectItemType.animationResourceJson, packType: PackType.resource };
    } else if (firstHundred.indexOf('"animations"') >= 0) {
      return { itemType: ProjectItemType.animationResourceJson, packType: PackType.resource };
    } else if (firstHundred.indexOf('"minecraft:attachable"') >= 0) {
      return { itemType: ProjectItemType.attachableResourceJson, packType: PackType.resource };
    } else if (firstHundred.indexOf('"minecraft:client_entity"') >= 0) {
      return { itemType: ProjectItemType.entityTypeResource, packType: PackType.resource };
    } else if (firstHundred.indexOf('"minecraft:fog_settings"') >= 0) {
      return { itemType: ProjectItemType.fogResourceJson, packType: PackType.resource };
    } else if (firstHundred.indexOf('"minecraft:geometry"') >= 0) {
      return { itemType: ProjectItemType.modelGeometryJson, packType: PackType.resource };
    } else if (firstHundred.indexOf('"particle_effect"') >= 0) {
      return { itemType: ProjectItemType.particleJson, packType: PackType.resource };
    } else if (firstHundred.indexOf('"render_controllers"') >= 0) {
      return { itemType: ProjectItemType.renderControllerJson, packType: PackType.resource };
    } else if (firstHundred.indexOf('"block_culling"') >= 0) {
      return { itemType: ProjectItemType.blockCulling, packType: PackType.resource };
    } else if (firstHundred.indexOf('"item_catalog"') >= 0) {
      return { itemType: ProjectItemType.craftingItemCatalog, packType: PackType.behavior };
    } else if (firstHundred.indexOf('"namespace"') >= 0) {
      return { itemType: ProjectItemType.uiJson, packType: PackType.resource };
    } else if (firstHundred.indexOf('"sound_definitions"') >= 0) {
      return { itemType: ProjectItemType.soundDefinitionCatalog, packType: PackType.resource };
    } else if (fileBaseName === "manifest") {
      const jsonO = Utilities.getJsonObject(jsonContent);

      if (jsonO !== undefined && jsonO["modules"]) {
        for (const mod of jsonO["modules"]) {
          if (mod && mod["type"]) {
            switch (mod["type"]) {
              case "script":
              case "data":
                return { itemType: ProjectItemType.behaviorPackManifestJson };
              case "resources":
                return { itemType: ProjectItemType.resourcePackManifestJson };
            }
          }
        }
      }
    }

    return { itemType: ProjectItemType.unknown };
  }

  /**
   * Whether relationship walks stop at this item instead of passing through it. A script links to the textures it
   * shows (see TypeScriptDefinition.addChildItems), and the blocks and items whose custom components it implements
   * link to the script. Neither link makes those textures part of the block or item, so walks that decide what an
   * item belongs to, is made of, or looks like include a script but don't continue past it. The project map still
   * draws the whole graph.
   */
  static isRelationWalkBoundary(projectItem: ProjectItem) {
    return (
      projectItem.itemType === ProjectItemType.ts ||
      projectItem.itemType === ProjectItemType.js ||
      projectItem.itemType === ProjectItemType.catalogIndexJs
    );
  }

  static isDescendentOfPath(projectItem: ProjectItem, projectPath: string) {
    if (projectItem.projectPath === projectPath) {
      return true;
    }

    if (!projectItem.parentItems) {
      return false;
    }

    for (const relationship of projectItem.parentItems) {
      const parent = relationship.parentItem;

      if (
        this.isRelationWalkBoundary(parent)
          ? parent.projectPath === projectPath
          : this.isDescendentOfPath(parent, projectPath)
      ) {
        return true;
      }
    }

    return false;
  }

  static getSortOrder(itemType: ProjectItemType): number {
    for (let i = 0; i < ProjectItemSortOrder.length; i++) {
      if (ProjectItemSortOrder[i] === itemType) {
        return i;
      }
    }

    return ProjectItemSortOrder.length + itemType;
  }

  static getItemByTypeAndName(project: Project, name: string, projectItemType: ProjectItemType) {
    const itemsCopy = project.getItemsByType(projectItemType);

    for (const item of itemsCopy) {
      if (item.itemType === projectItemType && (item.name === name || item.name.startsWith(name.toLowerCase() + "."))) {
        return item;
      }
    }

    return undefined;
  }

  static getAccessoryFolderPathFromFilePath(projectItem: ProjectItem): string {
    let relativePath = projectItem.projectPath;

    if (!relativePath) {
      return projectItem.name + " " + ProjectItemUtilities.getDescriptionForType(projectItem.itemType);
    }

    relativePath = relativePath.replace(/\./gi, "_");

    return relativePath;
  }

  static getCategory(itemType: ProjectItemType) {
    switch (itemType) {
      case ProjectItemType.MCFunction:
      case ProjectItemType.testJs:
      case ProjectItemType.actionSet:
      case ProjectItemType.animationBehaviorJson:
      case ProjectItemType.animationControllerBehaviorJson:
      case ProjectItemType.tickJson:
      case ProjectItemType.js:
      case ProjectItemType.ts:
      case ProjectItemType.buildProcessedJs:
      case ProjectItemType.catalogIndexJs:
        return ProjectItemCategory.logic;

      case ProjectItemType.image:
      case ProjectItemType.texture:
      case ProjectItemType.storeAssetImage:
      case ProjectItemType.marketingAssetImage:
      case ProjectItemType.designTexture:
      case ProjectItemType.uiTexture:
      case ProjectItemType.packIconImage:
      case ProjectItemType.soundDefinitionCatalog:
      case ProjectItemType.soundCatalog:
      case ProjectItemType.resourcePackManifestJson:
      case ProjectItemType.resourcePackListJson:
      case ProjectItemType.renderControllerJson:
      case ProjectItemType.lightingJson:
      case ProjectItemType.textureSetJson:
      case ProjectItemType.modelGeometryJson:
      case ProjectItemType.material:
      case ProjectItemType.materialSetJson:
      case ProjectItemType.animationControllerResourceJson:
      case ProjectItemType.animationResourceJson:
      case ProjectItemType.itemTextureJson:
      case ProjectItemType.flipbookTexturesJson:
      case ProjectItemType.terrainTextureCatalogResourceJson:
      case ProjectItemType.globalVariablesJson:
      case ProjectItemType.uiJson:
      case ProjectItemType.lang:
      case ProjectItemType.languagesCatalogJson:
      case ProjectItemType.ninesliceJson:
      case ProjectItemType.attachableResourceJson:
      case ProjectItemType.audio:
      case ProjectItemType.designPackManifestJson:
      case ProjectItemType.designPackFolder:
        return ProjectItemCategory.assets;

      case ProjectItemType.entityTypeBehavior:
      case ProjectItemType.entityTypeResource:
      case ProjectItemType.entityTypeBaseJs:
      case ProjectItemType.entityTypeBaseTs:
      case ProjectItemType.blockTypeBehavior:
      case ProjectItemType.blocksCatalogResourceJson:
      case ProjectItemType.blockTypeResourceJsonDoNotUse:
      case ProjectItemType.itemTypeBehavior:
      case ProjectItemType.fogResourceJson:
      case ProjectItemType.tradingBehaviorJson:
      case ProjectItemType.particleJson:
      case ProjectItemType.structure:
      case ProjectItemType.recipeBehavior:
      case ProjectItemType.biomeBehavior:
      case ProjectItemType.biomeResource:
      case ProjectItemType.biomesClientCatalogResource:
      case ProjectItemType.lootTableBehavior:
      case ProjectItemType.spawnRuleBehavior:
      case ProjectItemType.dialogueBehaviorJson:
      case ProjectItemType.MCWorld:
      case ProjectItemType.worldTemplateManifestJson:
      case ProjectItemType.itemTypeLegacyResource:
      case ProjectItemType.featureBehavior:
      case ProjectItemType.featureRuleBehavior:
      case ProjectItemType.voxelShapeBehavior:
        return ProjectItemCategory.types;

      case ProjectItemType.esLintConfigMjs:
      case ProjectItemType.env:
      case ProjectItemType.justConfigTs:
      case ProjectItemType.packageLockJson:
      case ProjectItemType.jsconfigJson:
      case ProjectItemType.prettierRcJson:
      case ProjectItemType.tsconfigJson:
      case ProjectItemType.docfxJson:
      case ProjectItemType.jsMap:
      case ProjectItemType.jsdocJson:
      case ProjectItemType.vsCodeExtensionsJson:
      case ProjectItemType.vsCodeLaunchJson:
      case ProjectItemType.vsCodeSettingsJson:
      case ProjectItemType.vsCodeTasksJson:
        return ProjectItemCategory.build;

      case ProjectItemType.mcToolsProjectPreferences:
        return ProjectItemCategory.mctools;

      case ProjectItemType.zip:
      case ProjectItemType.MCAddon:
      case ProjectItemType.MCPack:
      case ProjectItemType.MCTemplate:
      case ProjectItemType.MCProject:
      case ProjectItemType.personaPackFolder:
      case ProjectItemType.behaviorPackFolder:
      case ProjectItemType.resourcePackFolder:
      case ProjectItemType.skinPackFolder:
        return ProjectItemCategory.package;
    }

    return ProjectItemCategory.unknown;
  }
  static isTextureType(itemType: ProjectItemType) {
    if (
      itemType === ProjectItemType.texture ||
      itemType === ProjectItemType.designTexture ||
      itemType === ProjectItemType.uiTexture
    ) {
      return true;
    }

    return false;
  }

  static isImageType(itemType: ProjectItemType) {
    if (
      ProjectItemUtilities.isTextureType(itemType) ||
      itemType === ProjectItemType.image ||
      itemType === ProjectItemType.storeAssetImage ||
      itemType === ProjectItemType.marketingAssetImage ||
      itemType === ProjectItemType.packIconImage
    ) {
      return true;
    }

    return false;
  }

  static isAudioType(itemType: ProjectItemType) {
    if (itemType === ProjectItemType.audio) {
      return true;
    }

    return false;
  }

  static isPackageType(itemType: ProjectItemType) {
    if (
      itemType === ProjectItemType.zip ||
      itemType === ProjectItemType.MCAddon ||
      itemType === ProjectItemType.MCPack ||
      itemType === ProjectItemType.MCProject ||
      itemType === ProjectItemType.MCWorld ||
      itemType === ProjectItemType.MCTemplate
    ) {
      return true;
    }

    return false;
  }

  static isBinaryType(itemType: ProjectItemType) {
    if (this.isImageType(itemType) || this.isPackageType(itemType) || this.isAudioType(itemType)) {
      return true;
    }

    return false;
  }

  static isVibrantVisualsTypeRelated(itemType: ProjectItemType) {
    if (
      itemType === ProjectItemType.atmosphericsJson ||
      itemType === ProjectItemType.colorGradingJson ||
      itemType === ProjectItemType.lightingJson ||
      itemType === ProjectItemType.shadowsJson ||
      itemType === ProjectItemType.pbrJson ||
      itemType === ProjectItemType.pointLightsJson ||
      itemType === ProjectItemType.waterJson ||
      itemType ===
        ProjectItemType.textureSetJson /* not 100% sure there might not be some legit usages of this outside of VV */
    ) {
      return true;
    }

    return false;
  }

  static isVibrantVisualsRelated(item: ProjectItem) {
    if (this.isVibrantVisualsTypeRelated(item.itemType)) {
      return true;
    }

    if (item.itemType === ProjectItemType.texture) {
      const fileName = item.name.toLowerCase();

      for (const ext of VibrantVisualsFileExtensionVariants) {
        if (fileName.endsWith(ext)) {
          return true;
        }
      }

      if (this.isTextureSetTexture(item)) {
        return true;
      }
    }

    return false;
  }

  static getMimeTypes(item: ProjectItem) {
    switch (item.itemType) {
      case ProjectItemType.js:
      case ProjectItemType.testJs:
      case ProjectItemType.entityTypeBaseJs:
      case ProjectItemType.buildProcessedJs:
      case ProjectItemType.catalogIndexJs:
      case ProjectItemType.entityTypeBaseTs:
      case ProjectItemType.esLintConfigMjs:
      case ProjectItemType.blockTypeBaseJs:
        return ["application/javascript"];

      case ProjectItemType.justConfigTs:
      case ProjectItemType.ts:
      case ProjectItemType.blockTypeBaseTs:
        return ["application/typescript"];

      case ProjectItemType.personaJson:
      case ProjectItemType.tsconfigJson:
      case ProjectItemType.prettierRcJson:
      case ProjectItemType.jsconfigJson:
      case ProjectItemType.docfxJson:
      case ProjectItemType.jsdocJson:
      case ProjectItemType.packageJson:
      case ProjectItemType.packageLockJson:
      case ProjectItemType.docInfoJson:
      case ProjectItemType.scriptTypesJson:
      case ProjectItemType.vanillaDataJson:
      case ProjectItemType.engineOrderingJson:
      case ProjectItemType.commandSetDefinitionJson:
      case ProjectItemType.skinPackManifestJson:
      case ProjectItemType.blockCulling:
      case ProjectItemType.craftingItemCatalog:
      case ProjectItemType.personaManifestJson:
      case ProjectItemType.vsCodeLaunchJson:
      case ProjectItemType.vsCodeTasksJson:
      case ProjectItemType.vsCodeSettingsJson:
      case ProjectItemType.vsCodeExtensionsJson:
      case ProjectItemType.designPackManifestJson:
      case ProjectItemType.sdlLayout:
      case ProjectItemType.splashesJson:
      case ProjectItemType.loadingMessagesJson:
      case ProjectItemType.fontMetadataJson:
      case ProjectItemType.emoticonsJson:
      case ProjectItemType.unknownJson:
      case ProjectItemType.behaviorPackManifestJson:
      case ProjectItemType.resourcePackManifestJson:
      case ProjectItemType.entityTypeBehavior:
      case ProjectItemType.tickJson:
      case ProjectItemType.aimAssistPresetJson:
      case ProjectItemType.waterJson:
      case ProjectItemType.shadowsJson:
      case ProjectItemType.pbrJson:
      case ProjectItemType.atmosphericsJson:
      case ProjectItemType.pointLightsJson:
      case ProjectItemType.colorGradingJson:
      case ProjectItemType.cameraBehaviorJson:
      case ProjectItemType.actionSet:
      case ProjectItemType.worldTest:
      case ProjectItemType.behaviorPackListJson:
      case ProjectItemType.resourcePackListJson:
      case ProjectItemType.animationBehaviorJson:
      case ProjectItemType.animationControllerBehaviorJson:
      case ProjectItemType.blockTypeBehavior:
      case ProjectItemType.blockMaterialsBehaviorJson:
      case ProjectItemType.itemTypeBehavior:
      case ProjectItemType.lootTableBehavior:
      case ProjectItemType.biomesClientCatalogResource:
      case ProjectItemType.fileListArrayJson:
      case ProjectItemType.blocksCatalogResourceJson:
      case ProjectItemType.soundCatalog:
      case ProjectItemType.animationResourceJson:
      case ProjectItemType.animationControllerResourceJson:
      case ProjectItemType.entityTypeResource:
      case ProjectItemType.fogResourceJson:
      case ProjectItemType.modelGeometryJson:
      case ProjectItemType.particleJson:
      case ProjectItemType.renderControllerJson:
      case ProjectItemType.ninesliceJson:
      case ProjectItemType.uiJson:
      case ProjectItemType.languagesCatalogJson:
      case ProjectItemType.biomeBehavior:
      case ProjectItemType.biomeResource:
      case ProjectItemType.dialogueBehaviorJson:
      case ProjectItemType.featureRuleBehavior:
      case ProjectItemType.featureBehavior:
      case ProjectItemType.functionEventJson:
      case ProjectItemType.recipeBehavior:
      case ProjectItemType.spawnRuleBehavior:
      case ProjectItemType.tradingBehaviorJson:
      case ProjectItemType.volumeBehaviorJson:
      case ProjectItemType.attachableResourceJson:
      case ProjectItemType.itemTypeLegacyResource:
      case ProjectItemType.materialsResourceJson:
      case ProjectItemType.musicDefinitionJson:
      case ProjectItemType.soundDefinitionCatalog:
      case ProjectItemType.contentIndexJson:
      case ProjectItemType.contentReportJson:
      case ProjectItemType.worldTemplateManifestJson:
      case ProjectItemType.textureSetJson:
      case ProjectItemType.textureListJson:
      case ProjectItemType.lightingJson:
      case ProjectItemType.flipbookTexturesJson:
      case ProjectItemType.itemTextureJson:
      case ProjectItemType.terrainTextureCatalogResourceJson:
      case ProjectItemType.globalVariablesJson:
      case ProjectItemType.dataForm:
      case ProjectItemType.mcToolsProjectPreferences:
      case ProjectItemType.dimensionJson:
      case ProjectItemType.behaviorPackHistoryListJson:
      case ProjectItemType.resourcePackHistoryListJson:
      case ProjectItemType.contentsJson:
      case ProjectItemType.jigsawProcessorList:
      case ProjectItemType.jigsawStructure:
      case ProjectItemType.jigsawTemplatePool:
      case ProjectItemType.jigsawStructureSet:
      case ProjectItemType.educationJson:
      case ProjectItemType.voxelShapeBehavior:
        return ["application/json"];

      case ProjectItemType.MCWorld:
      case ProjectItemType.MCTemplate:
      case ProjectItemType.MCProject:
      case ProjectItemType.MCAddon:
      case ProjectItemType.MCPack:
      case ProjectItemType.zip:
        return ["application/zip"];

      case ProjectItemType.structure:
        return ["application/octet-stream"];

      case ProjectItemType.MCFunction:
      case ProjectItemType.material:
      case ProjectItemType.materialGeometry:
      case ProjectItemType.materialFragment:
      case ProjectItemType.materialSetJson:
      case ProjectItemType.materialVertex:
      case ProjectItemType.env:
      case ProjectItemType.lang:
        return ["text/plain"];

      case ProjectItemType.audio:
        return ["audio/wav", "audio/mp3", "audio/ogg"];

      case ProjectItemType.image:
      case ProjectItemType.texture:
      case ProjectItemType.uiTexture:
      case ProjectItemType.designTexture:
      case ProjectItemType.packIconImage:
      case ProjectItemType.marketingAssetImage:
      case ProjectItemType.storeAssetImage:
        return ["image/png", "image/tiff"];

      default:
        return ["application/octet-stream"];
    }
  }

  static getDescriptionForType(type: ProjectItemType) {
    switch (type) {
      case ProjectItemType.skinCatalogJson:
        return "Skins Catalog";
      case ProjectItemType.personaJson:
        return "Persona";
      case ProjectItemType.sdlLayout:
        return "SDL Layout";
      case ProjectItemType.rendererJson:
        return "Renderer";
      case ProjectItemType.splashesJson:
        return "Splashes";
      case ProjectItemType.loadingMessagesJson:
        return "Loading Messages";
      case ProjectItemType.fontMetadataJson:
        return "Font Metadata";
      case ProjectItemType.emoticonsJson:
        return "Emoticons";
      case ProjectItemType.js:
        return "JavaScript";
      case ProjectItemType.buildProcessedJs:
        return "Built JavaScript";
      case ProjectItemType.ts:
        return "TypeScript";
      case ProjectItemType.unknownJson:
        return "General json file";
      case ProjectItemType.designPackManifestJson:
        return "Design pack manifest";
      case ProjectItemType.behaviorPackManifestJson:
        return "Behavior pack manifest";
      case ProjectItemType.resourcePackManifestJson:
        return "Resource pack manifest";
      case ProjectItemType.testJs:
        return "Test JavaScript file";
      case ProjectItemType.entityTypeBaseJs:
        return "Entity type JavaScript";
      case ProjectItemType.entityTypeBaseTs:
        return "Entity type TypeScript";
      case ProjectItemType.entityTypeBehavior:
        return "Entity type";
      case ProjectItemType.MCTemplate:
        return "Minecraft template";
      case ProjectItemType.MCWorld:
        return "Minecraft world";
      case ProjectItemType.MCProject:
        return "Minecraft project";
      case ProjectItemType.MCAddon:
        return "Minecraft addon";
      case ProjectItemType.MCPack:
        return "Minecraft pack";
      case ProjectItemType.zip:
        return "Minecraft zip";
      case ProjectItemType.worldFolder:
        return "Minecraft world";
      case ProjectItemType.structure:
        return "Structure";
      case ProjectItemType.MCFunction:
        return "Function";
      case ProjectItemType.tickJson:
        return "Tick";
      case ProjectItemType.material:
        return "Material";
      case ProjectItemType.materialSetJson:
        return "Material Set";
      case ProjectItemType.materialGeometry:
        return "Geometry";
      case ProjectItemType.materialFragment:
        return "Fragment";
      case ProjectItemType.materialVertex:
        return "Vertex";
      case ProjectItemType.shadowsJson:
        return "Shadow";
      case ProjectItemType.waterJson:
        return "Water";
      case ProjectItemType.jigsawProcessorList:
        return "Jigsaw Processor List";
      case ProjectItemType.jigsawStructure:
        return "Jigsaw Structure";
      case ProjectItemType.jigsawTemplatePool:
        return "Jigsaw Template Pool";
      case ProjectItemType.contentsJson:
        return "Contents Catalog";
      case ProjectItemType.jigsawStructureSet:
        return "Jigsaw Structure Set";
      case ProjectItemType.pbrJson:
        return "PBR";
      case ProjectItemType.atmosphericsJson:
        return "Atmospherics";
      case ProjectItemType.pointLightsJson:
        return "Point Light";
      case ProjectItemType.colorGradingJson:
        return "Color Grading";
      case ProjectItemType.cameraBehaviorJson:
        return "Camera";
      case ProjectItemType.aimAssistPresetJson:
        return "Aim Assist Preset";
      case ProjectItemType.aimAssistCategoryJson:
        return "Aim Assist Category";
      case ProjectItemType.behaviorTreeJson:
        return "Behavior Tree";
      case ProjectItemType.spawnGroupJson:
        return "Spawn Group";
      case ProjectItemType.catalogIndexJs:
        return "Catalog index";
      case ProjectItemType.personaPackFolder:
        return "Persona pack";
      case ProjectItemType.designPackFolder:
        return "Design pack";
      case ProjectItemType.behaviorPackFolder:
        return "Behavior pack folder";
      case ProjectItemType.resourcePackFolder:
        return "Resource pack folder";
      case ProjectItemType.skinPackFolder:
        return "Skin pack";
      case ProjectItemType.actionSet:
        return "Action Set";
      case ProjectItemType.worldTest:
        return "World test";
      case ProjectItemType.behaviorPackListJson:
        return "World behavior pack list";
      case ProjectItemType.resourcePackListJson:
        return "World resource pack list";
      case ProjectItemType.animationBehaviorJson:
        return "Behavior pack animation";
      case ProjectItemType.animationControllerBehaviorJson:
        return "Behavior pack animation controller";
      case ProjectItemType.blockTypeBehavior:
        return "Block type";
      case ProjectItemType.itemTypeBehavior:
        return "Item type";
      case ProjectItemType.lootTableBehavior:
        return "Loot table";
      case ProjectItemType.biomesClientCatalogResource:
        return "Biome resources";
      case ProjectItemType.fileListArrayJson:
        return "File list";
      case ProjectItemType.craftingItemCatalog:
        return "Crafting Item catalog";
      case ProjectItemType.blocksCatalogResourceJson:
        return "Block resource catalog";
      case ProjectItemType.soundCatalog:
        return "Sound catalog";
      case ProjectItemType.animationResourceJson:
        return "Animation";
      case ProjectItemType.animationControllerResourceJson:
        return "Animation controller";
      case ProjectItemType.entityTypeResource:
        return "Entity type visuals/audio";
      case ProjectItemType.fogResourceJson:
        return "Fog";
      case ProjectItemType.modelGeometryJson:
        return "Model";
      case ProjectItemType.particleJson:
        return "Particle";
      case ProjectItemType.renderControllerJson:
        return "Render controller";
      case ProjectItemType.blockCulling:
        return "Block culling";
      case ProjectItemType.uiJson:
        return "User interface";
      case ProjectItemType.languagesCatalogJson:
        return "Language catalog";
      case ProjectItemType.biomeBehavior:
        return "Biome";
      case ProjectItemType.biomeResource:
        return "Biome Resources";
      case ProjectItemType.dialogueBehaviorJson:
        return "Entity dialogue";
      case ProjectItemType.featureRuleBehavior:
        return "World feature rule";
      case ProjectItemType.featureBehavior:
        return "Feature";
      case ProjectItemType.functionEventJson:
        return "Function event";
      case ProjectItemType.recipeBehavior:
        return "Recipe";
      case ProjectItemType.spawnRuleBehavior:
        return "Spawn rule";
      case ProjectItemType.tradingBehaviorJson:
        return "Trading";
      case ProjectItemType.volumeBehaviorJson:
        return "Volume";
      case ProjectItemType.attachableResourceJson:
        return "Attachable";
      case ProjectItemType.itemTypeLegacyResource:
        return "Item type resources";
      case ProjectItemType.materialsResourceJson:
        return "Materials";
      case ProjectItemType.musicDefinitionJson:
        return "Music catalog";
      case ProjectItemType.soundDefinitionCatalog:
        return "Sound catalog";
      case ProjectItemType.audio:
        return "Audio";
      case ProjectItemType.contentIndexJson:
        return "Content Description";
      case ProjectItemType.contentReportJson:
        return "Content Report";
      case ProjectItemType.tsconfigJson:
        return "TypeScript config";
      case ProjectItemType.prettierRcJson:
        return "Prettier JavaScript/JSON style config";
      case ProjectItemType.jsconfigJson:
        return "JavaScript config";
      case ProjectItemType.docfxJson:
        return "DocFX definition";
      case ProjectItemType.jsdocJson:
        return "JSDoc definition";
      case ProjectItemType.packageJson:
        return "NPM package definition";
      case ProjectItemType.packageLockJson:
        return "NPM package lock definition";
      case ProjectItemType.env:
        return "Environment File";
      case ProjectItemType.levelDatOld:
        return "Legacy Level Data";
      case ProjectItemType.levelDat:
        return "Level Data";
      case ProjectItemType.jsMap:
        return "JavaScript Map";
      case ProjectItemType.esLintConfigMjs:
        return "ESLint config";
      case ProjectItemType.justConfigTs:
        return "Just config";
      case ProjectItemType.docInfoJson:
        return "Doc info json";
      case ProjectItemType.ninesliceJson:
        return "Nine-slice scaling config";
      case ProjectItemType.scriptTypesJson:
        return "Script types definition";
      case ProjectItemType.vanillaDataJson:
        return "Vanilla data definition";
      case ProjectItemType.engineOrderingJson:
        return "Engine ordering definition";
      case ProjectItemType.commandSetDefinitionJson:
        return "Command definition";
      case ProjectItemType.skinPackManifestJson:
        return "Skin pack manifest";
      case ProjectItemType.personaManifestJson:
        return "Persona manifest";
      case ProjectItemType.blockTypeBaseJs:
        return "Block type base JavaScript";
      case ProjectItemType.blockTypeBaseTs:
        return "Block type base TypeScript";
      case ProjectItemType.image:
        return "Image";
      case ProjectItemType.texture:
        return "Texture";
      case ProjectItemType.uiTexture:
        return "UI texture";
      case ProjectItemType.designTexture:
        return "Design texture";
      case ProjectItemType.packIconImage:
        return "Icon";
      case ProjectItemType.marketingAssetImage:
        return "Marketing image";
      case ProjectItemType.storeAssetImage:
        return "Store image";
      case ProjectItemType.vsCodeLaunchJson:
        return "VS Code launch file";
      case ProjectItemType.vsCodeTasksJson:
        return "VS Code tasks";
      case ProjectItemType.vsCodeSettingsJson:
        return "VS Code settings";
      case ProjectItemType.vsCodeExtensionsJson:
        return "VS Code extensions";
      case ProjectItemType.lang:
        return "Language translations";
      case ProjectItemType.worldTemplateManifestJson:
        return "World template manifest";
      case ProjectItemType.textureSetJson:
        return "Texture set";
      case ProjectItemType.textureListJson:
        return "Texture list";
      case ProjectItemType.lightingJson:
        return "Lighting";
      case ProjectItemType.flipbookTexturesJson:
        return "Flipbook texture set";
      case ProjectItemType.itemTextureJson:
        return "Item texture";
      case ProjectItemType.terrainTextureCatalogResourceJson:
        return "Terrain texture";
      case ProjectItemType.globalVariablesJson:
        return "UI global variables";
      case ProjectItemType.dataForm:
        return "Form";
      case ProjectItemType.dimensionJson:
        return "Dimension";
      case ProjectItemType.mcToolsProjectPreferences:
        return "MCTools preferences";
      case ProjectItemType.behaviorPackHistoryListJson:
        return "Behavior pack history";
      case ProjectItemType.resourcePackHistoryListJson:
        return "Resource pack history";
      case ProjectItemType.educationJson:
        return "Education manifest";
      case ProjectItemType.voxelShapeBehavior:
        return "Voxel shape";
      default:
        return "Unknown";
    }
  }

  static getTooltipForType(type: ProjectItemType): string {
    const group = getProjectItemTypeGroup(type);

    switch (group) {
      case ProjectItemTypeGroup.design:
        return "Planning assets and placeholders used to prototype ideas.";
      case ProjectItemTypeGroup.scriptsLogic:
        return "Scripts and command logic that drive gameplay behavior.";
      case ProjectItemTypeGroup.entityTypes:
        return "Definitions for mobs and NPCs, including behavior and spawn rules.";
      case ProjectItemTypeGroup.itemTypes:
        return "Definitions for custom items, loot, recipes, and trading.";
      case ProjectItemTypeGroup.blockTypes:
        return "Definitions for blocks, materials, and terrain behavior.";
      case ProjectItemTypeGroup.worldWorldgen:
        return "World data, biomes, features, and structure generation settings.";
      case ProjectItemTypeGroup.modelsAnimations:
        return "3D models, animations, and render controllers for visuals.";
      case ProjectItemTypeGroup.texturesAudio:
        return "Textures, images, particles, and audio used by the pack.";
      case ProjectItemTypeGroup.vibrantVisuals:
        return "Lighting, PBR, and Vibrant Visuals rendering settings.";
      case ProjectItemTypeGroup.uiUx:
        return "UI layouts, localization strings, and UI textures.";
      case ProjectItemTypeGroup.configDev:
        return "Configuration and metadata files used by tools and Minecraft to load the pack.";
      case ProjectItemTypeGroup.packaging:
        return "Packaged outputs for exporting or sharing.";
      case ProjectItemTypeGroup.skinPersona:
        return "Player skins and persona customization data.";
      case ProjectItemTypeGroup.meta:
        return "Documentation, reports, and tool metadata.";
      default:
        return "Other files used by this project.";
    }
  }

  static wouldBeCircular(
    candidate: ProjectItem,
    considering?: ProjectItem,
    visitedPaths?: Set<string>,
    dontGoUpward?: boolean,
    dontGoDownward?: boolean
  ) {
    if (!visitedPaths) {
      visitedPaths = new Set<string>();
    }

    if (!candidate.projectPath) {
      return false;
    }

    if (!considering) {
      considering = candidate;
    }

    const isBoundary = this.isRelationWalkBoundary(considering);

    // A script that the walk reaches is a dead end, so reaching it twice isn't a cycle.
    if (isBoundary && considering !== candidate) {
      return false;
    }

    if (considering.projectPath) {
      if (visitedPaths.has(considering.projectPath)) {
        return true;
      }

      visitedPaths.add(considering.projectPath);
    } else {
      return false;
    }

    if (considering.parentItems && !dontGoUpward) {
      for (const parentItem of considering.parentItems) {
        if (parentItem.parentItem) {
          if (this.wouldBeCircular(candidate, parentItem.parentItem, visitedPaths, false, true)) {
            return true;
          }
        }
      }
    }

    // A script's children are textures it shows, which can't lead back above it. Their own links (such as a texture
    // and its texture set both linking the same _mer sidecar) can meet again below it, which this walk would read as
    // a cycle and so refuse a block's link to the script.
    if (considering.childItems && !dontGoDownward && !isBoundary) {
      for (const childItem of considering.childItems) {
        if (childItem.childItem) {
          if (this.wouldBeCircular(candidate, childItem.childItem, visitedPaths, true, false)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Recursively collects all descendant items reachable via childItems relationships.
   * Includes the starting item itself. Uses cycle detection to prevent infinite loops.
   * This is used to discover the full "tree" of files that make up an entity/block/item
   * (e.g., BP entity → RP entity → model, textures, animations, spawn rules, loot tables).
   */
  static collectAllDescendantItems(item: ProjectItem): ProjectItem[] {
    const visited = new Set<string>();
    const result: ProjectItem[] = [];

    ProjectItemUtilities._collectDescendantsRecursive(item, visited, result);

    return result;
  }

  private static _collectDescendantsRecursive(item: ProjectItem, visited: Set<string>, result: ProjectItem[]) {
    const path = item.projectPath;
    if (!path || visited.has(path)) {
      return;
    }

    visited.add(path);
    result.push(item);

    if (item.childItems && (item === result[0] || !ProjectItemUtilities.isRelationWalkBoundary(item))) {
      for (const rel of item.childItems) {
        if (rel.childItem) {
          ProjectItemUtilities._collectDescendantsRecursive(rel.childItem, visited, result);
        }
      }
    }
  }

  static isTextureSetTexture(projectItem: ProjectItem) {
    if (projectItem.parentItems) {
      for (const parentItem of projectItem.parentItems) {
        if (parentItem.parentItem) {
          if (parentItem.parentItem.itemType === ProjectItemType.textureSetJson) {
            return true;
          }
        }
      }
    }

    return false;
  }

  static isBlock(type: ProjectItemType) {
    return (
      type === ProjectItemType.blockCulling ||
      type === ProjectItemType.terrainTextureCatalogResourceJson ||
      type === ProjectItemType.blockTypeBehavior ||
      type === ProjectItemType.blocksCatalogResourceJson ||
      type === ProjectItemType.blockMaterialsBehaviorJson
    );
  }

  static isBlockRelated(projectItem: ProjectItem, dontGoUpward?: boolean, dontGoDownward?: boolean) {
    if (projectItem.parentItems && !dontGoUpward) {
      for (const parentItem of projectItem.parentItems) {
        if (parentItem.parentItem) {
          if (this.isBlock(parentItem.parentItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(parentItem.parentItem) &&
            this.isBlockRelated(parentItem.parentItem, false, true)
          ) {
            return true;
          }
        }
      }
    }

    if (projectItem.childItems && !dontGoDownward) {
      for (const parentItem of projectItem.childItems) {
        if (parentItem.childItem) {
          if (this.isBlock(parentItem.childItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(parentItem.childItem) &&
            this.isBlockRelated(parentItem.childItem, true, false)
          ) {
            return true;
          }
        }
      }
    }

    return false;
  }

  static isUI(type: ProjectItemType) {
    return type === ProjectItemType.uiJson || type === ProjectItemType.uiTexture;
  }

  static isUIRelated(
    projectItem: ProjectItem,
    goUpwardOnly?: boolean,
    goDownwardOnly?: boolean,
    visited?: Set<ProjectItem>
  ) {
    // Track visited items to prevent infinite recursion from circular dependencies
    if (visited === undefined) {
      visited = new Set<ProjectItem>();
    }

    if (visited.has(projectItem)) {
      return false; // Already visited, avoid infinite loop
    }
    visited.add(projectItem);

    if (projectItem.parentItems && (goUpwardOnly || goUpwardOnly === undefined)) {
      for (const parentItem of projectItem.parentItems) {
        if (parentItem.parentItem) {
          if (this.isUI(parentItem.parentItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(parentItem.parentItem) &&
            this.isUIRelated(parentItem.parentItem, true, false, visited)
          ) {
            return true;
          }
        }
      }
    }

    if (projectItem.childItems && (goDownwardOnly || goDownwardOnly === undefined)) {
      for (const childItem of projectItem.childItems) {
        if (childItem.childItem) {
          if (this.isUI(childItem.childItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(childItem.childItem) &&
            this.isUIRelated(childItem.childItem, false, true, visited)
          ) {
            return true;
          }
        }
      }
    }

    return false;
  }

  static isBehaviorRelated(itemType: ProjectItemType) {
    if (
      itemType === ProjectItemType.entityTypeBehavior ||
      itemType === ProjectItemType.blockTypeBehavior ||
      itemType === ProjectItemType.itemTypeBehavior ||
      itemType === ProjectItemType.spawnRuleBehavior ||
      itemType === ProjectItemType.lootTableBehavior ||
      itemType === ProjectItemType.tradingBehaviorJson ||
      itemType === ProjectItemType.recipeBehavior ||
      itemType === ProjectItemType.biomeBehavior ||
      itemType === ProjectItemType.featureBehavior ||
      itemType === ProjectItemType.featureRuleBehavior ||
      itemType === ProjectItemType.jigsawProcessorList ||
      itemType === ProjectItemType.jigsawStructure ||
      itemType === ProjectItemType.jigsawStructureSet ||
      itemType === ProjectItemType.jigsawTemplatePool ||
      itemType === ProjectItemType.voxelShapeBehavior
    ) {
      return true;
    }

    return false;
  }

  static getRootAncestorItems(item: ProjectItem, ancestorList?: ProjectItem[]) {
    if (ancestorList === undefined) {
      ancestorList = [];
    }

    if (item.parentItems) {
      for (const parentItem of item.parentItems) {
        if (parentItem.parentItem) {
          this.getRootAncestorItems(parentItem.parentItem, ancestorList);
        }
      }
    } else {
      ancestorList.push(item);
    }

    return ancestorList;
  }

  static getRelationshipDescription(itemRel: IProjectItemRelationship) {
    if (!itemRel.parentItem || !itemRel.childItem) {
      return undefined;
    }

    if (
      itemRel.parentItem.itemType === ProjectItemType.entityTypeBehavior &&
      itemRel.childItem.itemType === ProjectItemType.entityTypeResource
    ) {
      return StorageUtilities.getBaseFromName(itemRel.parentItem.name) + " visuals/audio";
    }

    return undefined;
  }

  static isDesignRelated(itemType: ProjectItemType) {
    if (
      itemType === ProjectItemType.designTexture ||
      itemType === ProjectItemType.designPackFolder ||
      itemType === ProjectItemType.actionSet ||
      itemType === ProjectItemType.designPackManifestJson
    ) {
      return true;
    }

    return false;
  }

  /**
   * Whether a project item is in one of Creator Tools' own working folders: `design_packs/`, where
   * the design tools keep editable designs, or `.mct/`, which holds previews and preferences.
   * Creator Tools keeps them beside the packs, at a workspace root: the root of the project, or the
   * root of an archive saved in it, which is validated on its own like a project opened from that
   * package. Anywhere in a pack, a same-named folder is pack content that ships with the pack, so
   * its files are validated like any other. That covers a folder inside a pack's folder, and one
   * beside the manifest.json of a root that's itself a pack or world template: a project opened from
   * a pack folder or an .mcpack, or an .mcpack saved in the project.
   */
  static isInCreatorToolsFolder(item: ProjectItem): boolean {
    if (!item.projectPath) {
      return false;
    }

    const parts = StorageUtilities.getContainerPathParts(item.projectPath);

    return parts.some((part, index) => {
      const firstSegment = part.split(/[\\/]/).find((segment) => segment.length > 0);

      if (firstSegment === undefined || !CreatorToolsFolderNames.includes(firstSegment.toLowerCase())) {
        return false;
      }

      return !ProjectItemUtilities.isPackFolder(
        item.project,
        ProjectItemUtilities.getArchivePrefix(parts, index) + "/"
      );
    });
  }

  /**
   * Whether Minecraft always has the pack that holds `definingItem` loaded when it loads the pack
   * that holds `item`, so `item` can use the identifiers (blocks, items, entities) it defines.
   *
   * Minecraft merges the definitions of every behavior pack applied to a world into one set of
   * identifiers, but a pack can only rely on the packs that are applied whenever it is:
   * - itself;
   * - the packs its manifest lists under `dependencies` (by header UUID), which it needs in order to
   *   work, and their dependencies in turn;
   * - for a pack embedded in a world or world template (in the world's behavior_packs/ or
   *   resource_packs/ folder), every behavior pack that the world's world_behavior_packs.json
   *   applies, since an embedded pack only loads as part of its world.
   * Packs that don't depend on each other can be applied without each other, even when one add-on
   * ships both, so neither can count on the other's definitions.
   *
   * A reference (a dependency or a world's pack entry) matches a pack with its header UUID at the
   * referenced version or newer: the manifest reference says the version should match the other
   * pack's, and Minecraft can't resolve a reference to an older copy. When either version is
   * missing or isn't valid, the reference matches by UUID alone.
   *
   * Dependencies resolve within one package, the packs that are imported or shared as a whole:
   * - the project's own unpacked packs, the add-on being built;
   * - an archive saved in the project (.mcaddon, .mcpack, .zip, ...), such as a packaged copy or a
   *   backup, including the packs in nested .mcpack files. A packaged copy reuses the unpacked packs'
   *   UUIDs, but its packs never stand in for the unpacked ones or for another archive's, and
   *   validation checks each archive's packs on their own too (see Pack.getPackItems);
   * - the package opened as the project (mct validate --if).
   * An .mcaddon's embedded .mcpack files share its package, but further saved archives do not.
   * Packs embedded in different worlds are separate even when their manifests reuse UUIDs.
   *
   * Content outside any recognized pack has no manifest to follow, so only its package is compared;
   * a folder without a manifest is reported by the manifest checks instead. Manifests are read from
   * project items, never through Project.ensurePacks(), which can rewrite a malformed manifest.
   */
  static async isAlwaysLoadedWith(definingItem: ProjectItem, item: ProjectItem): Promise<boolean> {
    const packageRootPath = ProjectItemUtilities.getPackageRootPath(item);

    if (packageRootPath !== ProjectItemUtilities.getPackageRootPath(definingItem)) {
      return false;
    }

    const packFolderPath = ProjectItemUtilities.getPackFolderPath(item);
    const definingPackFolderPath = ProjectItemUtilities.getPackFolderPath(definingItem);

    if (
      packFolderPath === undefined ||
      definingPackFolderPath === undefined ||
      packFolderPath === definingPackFolderPath
    ) {
      return true;
    }

    const packFoldersByUuid = await ProjectItemUtilities.getPackFoldersByUuid(item.project, packageRootPath);
    const loadedFolderPaths = new Set<string>([packFolderPath]);
    const pending = [packFolderPath];

    const addLoaded = (references: readonly IPackReference[]) => {
      for (const reference of references) {
        for (const packFolder of packFoldersByUuid.get(reference.uuid) ?? []) {
          const versionSatisfied =
            !reference.version || !packFolder.version || packFolder.version.compareTo(reference.version) >= 0;

          if (versionSatisfied && !loadedFolderPaths.has(packFolder.folderPath)) {
            loadedFolderPaths.add(packFolder.folderPath);
            pending.push(packFolder.folderPath);
          }
        }
      }
    };

    addLoaded(await ProjectItemUtilities.getWorldAppliedPackReferences(item.project, packFolderPath));

    for (let folderPath = pending.shift(); folderPath !== undefined; folderPath = pending.shift()) {
      addLoaded(await ProjectItemUtilities.getDependencyReferences(item.project, folderPath));
    }

    return loadedFolderPaths.has(definingPackFolderPath);
  }

  /**
   * Whether a script can show the textures of the resource pack with this manifest. A script runs with the resource
   * packs of its own package (see getPackageRootPath): the project's own packs, one saved archive, or one world. A
   * script outside any pack in the project's own files, such as TypeScript source that a build copies into a pack,
   * can also end up in a world folder the project holds, but never in a saved archive.
   */
  static isResourcePackAvailableToScript(script: ProjectItem, resourcePackManifest: ProjectItem): boolean {
    const scriptPackageRootPath = ProjectItemUtilities.getPackageRootPath(script);
    const packPackageRootPath = ProjectItemUtilities.getPackageRootPath(resourcePackManifest);

    if (scriptPackageRootPath === packPackageRootPath) {
      return true;
    }

    // A world folder's package root is the folder ("/worlds/w/"); an archive's is the archive ("/backup/rp.mcpack").
    return (
      scriptPackageRootPath === "" &&
      ProjectItemUtilities.getPackFolderPath(script) === undefined &&
      packPackageRootPath.endsWith("/") &&
      !packPackageRootPath.includes("#")
    );
  }

  /**
   * The enclosing world or independent archive, or "" for the project's own files. Only an
   * .mcaddon's embedded .mcpack files belong to the enclosing archive rather than a new package.
   * Items with the same package root are shipped and imported together.
   */
  static getPackageRootPath(item: ProjectItem): string {
    if (!item.projectPath) {
      return "";
    }

    if (item.isInWorld) {
      const worldFolderPath = WorldEmbeddedPackFolderPattern.exec(
        ProjectItemUtilities.getPackFolderPath(item) ?? ""
      )?.[1];

      if (worldFolderPath !== undefined) {
        return worldFolderPath;
      }
    }

    const parts = StorageUtilities.getContainerPathParts(ProjectUtilities.canonicalizeStoragePath(item.projectPath));
    const projectFolder = item.project?.projectFolder;
    const containerFile =
      item.project?.projectCabinetFile ??
      (projectFolder && projectFolder === projectFolder.storage.rootFolder
        ? projectFolder.storage.containerFile
        : undefined);
    let containerType = containerFile ? StorageUtilities.getTypeFromName(containerFile.name) : undefined;
    let packageRootPath = "";

    for (let index = 0; index < parts.length - 1; index++) {
      const archivePath = ProjectItemUtilities.getArchivePrefix(parts, index) + parts[index];
      const archiveType = StorageUtilities.getTypeFromName(parts[index]);

      if (
        containerType !== "mcaddon" ||
        archiveType !== "mcpack" ||
        ProjectItemUtilities.getPackFolderPath(item, archivePath) !== undefined
      ) {
        packageRootPath = archivePath;
      }

      containerType = archiveType;
    }

    return packageRootPath;
  }

  /**
   * The canonicalized project path (ending in "/") of the pack or world template folder that holds
   * an item: the nearest folder above it with a pack manifest.json. The search stops at the root of
   * the innermost archive that holds the item, since an archive saved inside a pack's folder isn't
   * part of that pack (see Pack.getPackItems). Undefined when the item isn't in a pack.
   */
  static getPackFolderPath(item: ProjectItem, projectPath = item.projectPath): string | undefined {
    if (!projectPath) {
      return undefined;
    }

    const parts = StorageUtilities.getContainerPathParts(ProjectUtilities.canonicalizeStoragePath(projectPath));
    const archivePrefix = ProjectItemUtilities.getArchivePrefix(parts, parts.length - 1);
    const innerPath = parts[parts.length - 1];
    let end = innerPath.lastIndexOf("/");

    while (end >= 0) {
      const folderPath = archivePrefix + innerPath.substring(0, end + 1);

      if (ProjectItemUtilities.isPackFolder(item.project, folderPath)) {
        return folderPath;
      }

      end = end > 0 ? innerPath.lastIndexOf("/", end - 1) : -1;
    }

    return undefined;
  }

  /**
   * The project path prefix that the archives holding `parts[count]` add, where `parts` comes from
   * StorageUtilities.getContainerPathParts: "/a.mcaddon#/b.mcpack#" for the last part of
   * "/a.mcaddon#/b.mcpack#/c.json", and "" for the first part.
   */
  private static getArchivePrefix(parts: readonly string[], count: number): string {
    return parts
      .slice(0, count)
      .map((part) => part + "#")
      .join("");
  }

  /** Whether a folder (a project path ending in "/") holds the manifest.json of a pack or world template. */
  private static isPackFolder(project: Project, folderPath: string): boolean {
    const manifestItem = project.getItemByProjectPath(folderPath + "manifest.json");

    return manifestItem !== undefined && PackManifestItemTypes.includes(manifestItem.itemType);
  }

  /** The folders and header versions of the packs in one package (see getPackageRootPath), by lowercase header UUID. */
  private static async getPackFoldersByUuid(
    project: Project,
    packageRootPath: string
  ): Promise<Map<string, IPackFolder[]>> {
    const foldersByUuid = new Map<string, IPackFolder[]>();

    for (const itemType of PackManifestItemTypes) {
      for (const manifestItem of project.getItemsByType(itemType)) {
        if (!manifestItem.projectPath || ProjectItemUtilities.getPackageRootPath(manifestItem) !== packageRootPath) {
          continue;
        }

        const header = ((await manifestItem.getJsonObject()) as IPackManifestLinks | undefined)?.header;

        if (typeof header?.uuid === "string") {
          const manifestPath = ProjectUtilities.canonicalizeStoragePath(manifestItem.projectPath);
          const packFolder: IPackFolder = {
            folderPath: manifestPath.substring(0, manifestPath.lastIndexOf("/") + 1),
            version: ProjectItemUtilities.parsePackVersion(header.version),
          };
          const key = header.uuid.toLowerCase();

          foldersByUuid.set(key, [...(foldersByUuid.get(key) ?? []), packFolder]);
        }
      }
    }

    return foldersByUuid;
  }

  /** The packs that the manifest in a pack folder lists under `dependencies`. */
  private static async getDependencyReferences(project: Project, folderPath: string): Promise<IPackReference[]> {
    const manifestItem = project.getItemByProjectPath(folderPath + "manifest.json");
    const dependencies = ((await manifestItem?.getJsonObject()) as IPackManifestLinks | undefined)?.dependencies;

    if (!Array.isArray(dependencies)) {
      return [];
    }

    return ProjectItemUtilities.getPackReferences(dependencies, "uuid");
  }

  /**
   * The behavior packs that a world's world_behavior_packs.json applies, when the pack in
   * `packFolderPath` is embedded in that world: its folder is in the behavior_packs/ or
   * resource_packs/ folder beside the world's pack list. Empty for a pack that isn't in a world.
   */
  private static async getWorldAppliedPackReferences(
    project: Project,
    packFolderPath: string
  ): Promise<IPackReference[]> {
    const worldFolderPath = WorldEmbeddedPackFolderPattern.exec(packFolderPath)?.[1];
    const packListItem =
      worldFolderPath !== undefined
        ? project.getItemByProjectPath(worldFolderPath + "world_behavior_packs.json")
        : undefined;

    if (!packListItem || packListItem.itemType !== ProjectItemType.behaviorPackListJson) {
      return [];
    }

    const packList = await packListItem.getJsonObject();

    return Array.isArray(packList) ? ProjectItemUtilities.getPackReferences(packList, "pack_id") : [];
  }

  /** The pack references in a manifest's `dependencies` (keyed by `uuid`) or a world's pack list (keyed by `pack_id`). */
  private static getPackReferences(entries: unknown[], uuidKey: "uuid" | "pack_id"): IPackReference[] {
    const references: IPackReference[] = [];

    for (const entry of entries) {
      const uuid = (entry as { [key: string]: unknown } | null)?.[uuidKey];

      if (typeof uuid === "string") {
        references.push({
          uuid: uuid.toLowerCase(),
          version: ProjectItemUtilities.parsePackVersion((entry as { version?: unknown }).version),
        });
      }
    }

    return references;
  }

  /** A pack version ([1, 2, 3] or "1.2.3"), or undefined when it's missing or not a valid version. */
  private static parsePackVersion(value: unknown): SemanticVersion | undefined {
    if (typeof value !== "string" && !Array.isArray(value)) {
      return undefined;
    }

    const version = SemanticVersion.parse(value);

    return version?.asArray().every((part) => Number.isFinite(part)) ? version : undefined;
  }

  static isResourceRelated(itemType: ProjectItemType) {
    if (ProjectItemUtilities.isVibrantVisualsTypeRelated(itemType)) {
      return true;
    }

    if (
      itemType === ProjectItemType.attachableResourceJson ||
      itemType === ProjectItemType.animationControllerResourceJson ||
      itemType === ProjectItemType.animationResourceJson ||
      itemType === ProjectItemType.entityTypeResource ||
      itemType === ProjectItemType.renderControllerJson ||
      itemType === ProjectItemType.modelGeometryJson ||
      itemType === ProjectItemType.biomeResource ||
      itemType === ProjectItemType.biomesClientCatalogResource ||
      itemType === ProjectItemType.texture ||
      itemType === ProjectItemType.uiJson ||
      itemType === ProjectItemType.uiTexture ||
      itemType === ProjectItemType.audio ||
      itemType === ProjectItemType.itemTypeLegacyResource ||
      itemType === ProjectItemType.blocksCatalogResourceJson ||
      itemType === ProjectItemType.blockCulling
    ) {
      return true;
    }

    return false;
  }

  static isItem(type: ProjectItemType) {
    return (
      type === ProjectItemType.itemTextureJson ||
      type === ProjectItemType.itemTypeBehavior ||
      type === ProjectItemType.attachableResourceJson ||
      type === ProjectItemType.itemTypeLegacyResource
    );
  }

  static isItemRelated(projectItem: ProjectItem, dontGoUpward?: boolean, dontGoDownward?: boolean) {
    if (projectItem.parentItems && !dontGoUpward) {
      for (const parentItem of projectItem.parentItems) {
        if (parentItem.parentItem) {
          if (this.isItem(parentItem.parentItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(parentItem.parentItem) &&
            this.isItemRelated(parentItem.parentItem, false, true)
          ) {
            return true;
          }
        }
      }
    }

    if (projectItem.childItems && !dontGoDownward) {
      for (const parentItem of projectItem.childItems) {
        if (parentItem.childItem) {
          if (this.isItem(parentItem.childItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(parentItem.childItem) &&
            this.isItemRelated(parentItem.childItem, true, false)
          ) {
            return true;
          }
        }
      }
    }

    return false;
  }

  static isEntity(type: ProjectItemType) {
    return (
      type === ProjectItemType.entityTypeBehavior ||
      type === ProjectItemType.entityTypeResource ||
      type === ProjectItemType.renderControllerJson
    );
  }

  static isEntityRelated(projectItem: ProjectItem, dontGoUpward?: boolean, dontGoDownward?: boolean) {
    if (projectItem.parentItems && !dontGoUpward) {
      for (const parentItem of projectItem.parentItems) {
        if (parentItem.parentItem) {
          if (this.isEntity(parentItem.parentItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(parentItem.parentItem) &&
            this.isEntityRelated(parentItem.parentItem, false, true)
          ) {
            return true;
          }
        }
      }
    }

    if (projectItem.childItems && !dontGoDownward) {
      for (const parentItem of projectItem.childItems) {
        if (parentItem.childItem) {
          if (this.isEntity(parentItem.childItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(parentItem.childItem) &&
            this.isEntityRelated(parentItem.childItem, true, false)
          ) {
            return true;
          }
        }
      }
    }

    return false;
  }

  static isParticle(type: ProjectItemType) {
    return type === ProjectItemType.particleJson;
  }

  static isParticleRelated(projectItem: ProjectItem, dontGoUpward?: boolean, dontGoDownward?: boolean) {
    if (projectItem.parentItems && !dontGoUpward) {
      for (const parentItem of projectItem.parentItems) {
        if (parentItem.parentItem) {
          if (this.isParticle(parentItem.parentItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(parentItem.parentItem) &&
            this.isParticleRelated(parentItem.parentItem, false, true)
          ) {
            return true;
          }
        }
      }
    }

    if (projectItem.childItems && !dontGoDownward) {
      for (const parentItem of projectItem.childItems) {
        if (parentItem.childItem) {
          if (this.isParticle(parentItem.childItem.itemType)) {
            return true;
          }

          if (
            !this.isRelationWalkBoundary(parentItem.childItem) &&
            this.isParticleRelated(parentItem.childItem, true, false)
          ) {
            return true;
          }
        }
      }
    }

    return false;
  }

  static getNewItemName(type: ProjectItemType) {
    return ProjectItemUtilities.getDescriptionForType(type).toLowerCase();
  }

  /**
   * Gets the semantic color for a project item type based on its category group.
   * Uses the Minecraft-themed color palette from ProjectItemTypeInfo.
   */
  static getColorForType(type: ProjectItemType): IColor {
    return getColorForProjectItemType(type);
  }

  /**
   * Gets the type group (semantic category) for a project item type.
   */
  static getTypeGroup(type: ProjectItemType): ProjectItemTypeGroup {
    return getProjectItemTypeGroup(type);
  }

  static getPluralDescriptionForType(type: ProjectItemType) {
    // override non-"plus s" plural-ifications here
    switch (type) {
      case ProjectItemType.audio:
        return "Audio";
      case ProjectItemType.ts:
        return "Scripts";
      case ProjectItemType.js:
        return "JavaScript files";
      case ProjectItemType.itemTypeLegacyResource:
        return "Item type visuals and audio";
      case ProjectItemType.entityTypeResource:
        return "Entity type visuals/audio";
      case ProjectItemType.catalogIndexJs:
        return "Catalog indexes";
      case ProjectItemType.behaviorPackHistoryListJson:
        return "Behavior pack histories";
      case ProjectItemType.resourcePackHistoryListJson:
        return "Resource pack histories";
      case ProjectItemType.globalVariablesJson:
      case ProjectItemType.materialGeometry:
      case ProjectItemType.atmosphericsJson:
      case ProjectItemType.biomesClientCatalogResource:
      case ProjectItemType.vsCodeTasksJson:
      case ProjectItemType.vsCodeSettingsJson:
      case ProjectItemType.vsCodeExtensionsJson:
      case ProjectItemType.mcToolsProjectPreferences:
      case ProjectItemType.materialsResourceJson:
      case ProjectItemType.lang:
      case ProjectItemType.levelDat:
      case ProjectItemType.levelDatOld:
        return this.getDescriptionForType(type);
      default:
        const str = this.getDescriptionForType(type);

        if (!str.endsWith("s")) {
          return str + "s";
        }

        return str;
    }
  }

  static getCousinOfType(projectItem: ProjectItem, itemType: ProjectItemType): ProjectItem | undefined {
    if (!projectItem.parentItems) {
      return undefined;
    }

    for (const parentRel of projectItem.parentItems) {
      if (this.isRelationWalkBoundary(parentRel.parentItem)) {
        continue;
      }

      const result = this.getFirstDescendentOfType(parentRel.parentItem, itemType);
      if (result) {
        return result;
      }
    }

    return undefined;
  }

  static getFirstDescendentOfType(projectItem: ProjectItem, itemType: ProjectItemType): ProjectItem | undefined {
    if (!projectItem.childItems) {
      return undefined;
    }

    for (const rel of projectItem.childItems) {
      if (rel.childItem.itemType === itemType) {
        return rel.childItem;
      }
    }

    for (const rel of projectItem.childItems) {
      if (this.isRelationWalkBoundary(rel.childItem)) {
        continue;
      }

      const found = this.getFirstDescendentOfType(rel.childItem, itemType);

      if (found) {
        return found;
      }
    }

    return undefined;
  }

  static async getDefaultFolderForType(project: Project, itemType: ProjectItemType) {
    const paths = [...ProjectItemUtilities.getFolderRootsForType(itemType)];

    if (paths === undefined || paths.length === 0) {
      return undefined;
    }

    await project.ensureLoadedProjectFolder();

    if (!project.projectFolder) {
      return undefined;
    }

    switch (itemType) {
      case ProjectItemType.js:
      case ProjectItemType.ts:
        const scriptsFolder = await project.getMainScriptsFolder();

        return scriptsFolder;

      case ProjectItemType.entityTypeBehavior:
      case ProjectItemType.MCFunction:
        const defaultBpFolder = await project.getDefaultBehaviorPackFolder();

        if (!defaultBpFolder) {
          return undefined;
        }

        return defaultBpFolder.ensureFolderFromRelativePath(paths[0]);

      case ProjectItemType.entityTypeResource:
      case ProjectItemType.modelGeometryJson:
        const defaultRpFolder = await project.getDefaultResourcePackFolder();

        if (!defaultRpFolder) {
          return undefined;
        }

        return defaultRpFolder.ensureFolderFromRelativePath(paths[0]);

      case ProjectItemType.spawnRuleBehavior:
      case ProjectItemType.lootTableBehavior:
      case ProjectItemType.recipeBehavior:
      case ProjectItemType.featureBehavior:
      case ProjectItemType.featureRuleBehavior:
      case ProjectItemType.jigsawProcessorList:
      case ProjectItemType.jigsawStructure:
      case ProjectItemType.jigsawTemplatePool:
      case ProjectItemType.jigsawStructureSet:
        return await ProjectUtilities.getDefaultBehaviorPackFolder(project, paths);

      case ProjectItemType.designTexture:
        const defaultDpFolder = await project.getDefaultDesignPackFolder();

        if (!defaultDpFolder) {
          return undefined;
        }

        return defaultDpFolder.ensureFolderFromRelativePath(StorageUtilities.ensureStartsWithDelimiter(paths[0]));

      case ProjectItemType.uiTexture:
        const defaultRpFolderA = await project.getDefaultResourcePackFolder();

        if (!defaultRpFolderA) {
          return undefined;
        }

        return defaultRpFolderA.ensureFolderFromRelativePath(paths.join("/"));
    }

    return undefined;
  }

  static getNewItemTechnicalName(type: ProjectItemType) {
    const roots = this.getFolderRootsForType(type);

    if (roots.length > 0) {
      let str = roots[roots.length - 1];

      if (str === "entities") {
        str = "entity";
      } else if (str.endsWith("s")) {
        str = str.substring(0, str.length - 1);
      }

      return str;
    }

    return "item";
  }

  static getFolderRootsForType(itemType: ProjectItemType): readonly string[] {
    return getProjectItemDefaults(itemType).folderRoots;
  }
}

export function getEnsuredFile(items: readonly ProjectItem[], predicate: (item: ProjectItem) => boolean) {
  const foundItem = items.find(predicate);

  return foundItem ? foundItem.loadFileContent() : Promise.resolve(undefined);
}

export const getEnsuredFileOfType = (items: readonly ProjectItem[], type: ProjectItemType) =>
  getEnsuredFile(items, (item) => item.itemType === type);

export function findEnsuredFiles(items: readonly ProjectItem[], predicate: (item: ProjectItem) => boolean) {
  const filteredItems = items.filter(predicate);

  return Promise.all(filteredItems.map((item) => item.loadFileContent()));
}

export const findEnsuredFilesOfType = (items: readonly ProjectItem[], type: ProjectItemType) =>
  findEnsuredFiles(items, (item) => item.itemType === type);

export function getNeighborFiles(items: readonly ProjectItem[], subject: ProjectItem): ProjectItem[] {
  const projectPath = subject.projectPath?.toLowerCase();
  if (!projectPath) {
    throw new Error(`No Project path found for project item: ${subject.name}`);
  }
  const folderProjectPath = projectPath.substring(0, projectPath.length - subject.name.length);

  const neighbors =
    folderProjectPath && items.filter((item) => item.projectPath?.toLocaleLowerCase().startsWith(folderProjectPath));
  return neighbors || [];
}

export function getWorldTemplates(items: readonly ProjectItem[]) {
  return items
    .filter((item) => item.itemType === ProjectItemType.worldTemplateManifestJson)
    .map((worldManifest) => ({
      name: worldManifest.name,
      items: getNeighborFiles(items, worldManifest),
      /** The world template folder's project path, ending in "/". */
      rootPath: (worldManifest.projectPath ?? "").substring(
        0,
        (worldManifest.projectPath ?? "").length - worldManifest.name.length
      ),
    }));
}

export function getMarketContent(items: readonly ProjectItem[]) {
  const marketContentTypes = new Set([ProjectItemType.storeAssetImage, ProjectItemType.marketingAssetImage]);

  return items.filter((item) => marketContentTypes.has(item.itemType));
}

export async function tryEnsureFiles(items: ProjectItem[], predicate: (item: ProjectItem) => boolean = () => true) {
  const filteredItems = items.filter(predicate);

  const fileReads = await Promise.all(filteredItems.map(async (item) => [item, await item.loadFileContent()] as const));

  const success: ProjectItem[] = [];
  const failed: ProjectItem[] = [];

  for (const [item, file] of fileReads) {
    if (!file) {
      failed.push(item);
    } else {
      success.push(item);
    }
  }

  return [success, failed] as const;
}
