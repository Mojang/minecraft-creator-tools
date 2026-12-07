// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import Log from "../core/Log";
import Utilities from "../core/Utilities";
import BlockTypeDefinition from "../minecraft/BlockTypeDefinition";
import Database from "../minecraft/Database";
import EntityTypeDefinition from "../minecraft/EntityTypeDefinition";
import Lang from "../minecraft/Lang";
import MinecraftDefinitions from "../minecraft/MinecraftDefinitions";
import MinecraftUtilities from "../minecraft/MinecraftUtilities";
import ModelDesignUtilities from "../minecraft/ModelDesignUtilities";
import HttpStorage from "../storage/HttpStorage";
import IFile from "../storage/IFile";
import IFolder from "../storage/IFolder";
import StorageUtilities from "../storage/StorageUtilities";
import CreatorToolsHost from "./CreatorToolsHost";
import IGalleryItem, { GalleryItemType } from "./IGalleryItem";
import { ProjectItemType } from "./IProjectItemData";
import Project, { FolderContext } from "./Project";
import ProjectItem from "./ProjectItem";
import ProjectItemInference from "./ProjectItemInference";
import ProjectItemUtilities from "./ProjectItemUtilities";
import { NewEntityTypeAddMode } from "./ProjectUtilities";

export const STANDARD_NAME_TOKEN = "_name_";

/** The behavior and resource packs that a gallery template's files are copied from. */
export interface IGalleryTemplateSourcePacks {
  behaviorPack: IFolder;
  resourcePack: IFolder;
}

/** One of a gallery template's files, renamed for the item being added and ready to write into the project. */
interface ICopiedTemplateFile {
  targetFile: IFile;
  content: string | Uint8Array | null;
  /** For a catalog or .lang file, the entries that belong to the item being added (see _renameCopiedContent). */
  ownKeys?: Set<string>;
  /** False for a file that already exists when the copy mustn't overwrite existing files. */
  write: boolean;
}

// Pack-wide catalog files. A gallery item ships its own copy of these, but they belong to the whole
// resource pack rather than to the thing being added, so copying one over the top of the project's
// version would delete every other block's entries. These are deep-merged on copy instead.
export const MERGE_ON_COPY_FILE_NAMES = [
  "blocks.json",
  "terrain_texture.json",
  "item_texture.json",
  "sound_definitions.json",
  "music_definitions.json",
];

// The behavior pack folders whose definitions inferPackNamespace reads, with each definition's root key.
const PACK_DEFINITION_FOLDERS: [string, string][] = [
  ["blocks", "minecraft:block"],
  ["items", "minecraft:item"],
  ["entities", "minecraft:entity"],
];

const MAX_NAMESPACE_SAMPLE_FILES = 100;

// A "namespace:name" identifier, capturing the namespace. Anything else (no colon, more than one,
// spaces) isn't a usable identifier, so it can't suggest a namespace.
const NAMESPACED_ID_PATTERN = /^([A-Za-z0-9_.-]+):[A-Za-z0-9_.\/-]+$/;

export const MATERIAL_NAMES_TO_FIXUP = [
  "cold",
  "warm",
  "body",
  "head",
  "legs",
  "eyes",
  "flower",
  "charging",
  "masked",
  "bioluminescent_layer",
  "armor",
  "charged",
  "ghost",
  "cape",
  "body_layer",
  "outer",
  "animated",
  "spectator",
  "overlay",
  "limbs",
  "breeze_eyes",
  "breeze_wind",
  "invisible",
];

export default class ProjectCreateManager {
  /**
   * Checks whether a name already exists in the project for the given item type.
   * Comparison is case-insensitive and normalizes underscores/spaces/hyphens.
   * Also handles file extensions (e.g., "frost_moose.behavior" matches "frost_moose").
   */
  static nameExistsInProject(project: Project, name: string, itemType: ProjectItemType): boolean {
    const normalized = name.toLowerCase().replace(/[- ]/g, "_");
    const items = project.getItemsByType(itemType);

    for (const item of items) {
      const itemName = item.name.toLowerCase().replace(/[- ]/g, "_");
      if (
        itemName === normalized ||
        itemName.startsWith(normalized + ".") ||
        itemName === normalized + ".json" ||
        itemName === normalized + ".behavior"
      ) {
        return true;
      }

      // Also compare after stripping common extensions from item name
      const dotIndex = itemName.indexOf(".");
      if (dotIndex > 0) {
        const baseName = itemName.substring(0, dotIndex);
        if (baseName === normalized) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Generates a unique name for a new item by appending " 2", " 3", etc. if the
   * base name already exists in the project.
   */
  static getUniqueName(project: Project, baseName: string, itemType: ProjectItemType): string {
    if (!ProjectCreateManager.nameExistsInProject(project, baseName, itemType)) {
      return baseName;
    }

    for (let i = 2; i < 100; i++) {
      const candidate = baseName + " " + i;
      if (!ProjectCreateManager.nameExistsInProject(project, candidate, itemType)) {
        return candidate;
      }
    }

    return baseName + " " + Date.now();
  }

  /**
   * Maps a ProjectItemType to the corresponding GalleryItemType for entity/block/item.
   */
  static galleryItemTypeForProjectItemType(itemType: ProjectItemType): GalleryItemType | undefined {
    switch (itemType) {
      case ProjectItemType.entityTypeBehavior:
        return GalleryItemType.entityType;
      case ProjectItemType.blockTypeBehavior:
        return GalleryItemType.blockType;
      case ProjectItemType.itemTypeBehavior:
        return GalleryItemType.itemType;
      default:
        return undefined;
    }
  }

  /**
   * Collects the file paths (project-relative) for all related files of a project item,
   * using the relationship graph built by project.processRelations().
   * Returns paths relative to the project root (e.g., "behavior_packs/mypack_bp/entities/zombie.json").
   */
  static collectRelatedFilePaths(item: ProjectItem): string[] {
    const descendants = ProjectItemUtilities.collectAllDescendantItems(item);
    const paths: string[] = [];

    for (const descendant of descendants) {
      if (descendant.projectPath) {
        paths.push(descendant.projectPath);
      }
    }

    Log.debug(
      `[ProjectCreateManager] collectRelatedFilePaths for '${item.name}': ` +
        `${descendants.length} descendants, ${paths.length} paths` +
        (paths.length > 0 ? ": " + paths.join(", ") : "") +
        ` (childItems: ${item.childItems ? item.childItems.length : "undefined"})`
    );

    return paths;
  }

  /**
   * Extracts the short identifier from a project item's name. For entities/blocks/items,
   * this is the base name without any file extensions or suffixes like .behavior, .entity, .geo.
   * E.g., "biceson.behavior.json" → "biceson", "frost_moose.json" → "frost_moose".
   */
  static getShortIdFromProjectItem(item: ProjectItem): string {
    if (item.projectPath) {
      let leaf = StorageUtilities.getLeafName(item.projectPath);

      // Strip ALL dot-suffixes to get the bare entity/block/item name.
      // Entity files have compound extensions like .behavior.json, .entity.json, .geo.json.
      // We want just the base name (e.g., "biceson" from "biceson.behavior.json").
      const firstDot = leaf.indexOf(".");
      if (firstDot > 0) {
        leaf = leaf.substring(0, firstDot);
      }

      if (leaf) {
        return leaf.toLowerCase().replace(/[- ]/g, "_");
      }
    }

    const name = item.name;
    // Also strip dot-suffixes from the name
    const firstDot = name.indexOf(".");
    if (firstDot > 0) {
      return name.substring(0, firstDot).toLowerCase().replace(/[- ]/g, "_");
    }

    return name.toLowerCase().replace(/[- ]/g, "_");
  }

  /**
   * Builds an IGalleryItem from an existing ProjectItem in the current project.
   * This allows project items to be displayed in the same gallery UI as vanilla items
   * and fed into the same copy pipeline.
   */
  static buildGalleryItemFromProjectItem(item: ProjectItem, project: Project): IGalleryItem {
    const galleryType = ProjectCreateManager.galleryItemTypeForProjectItemType(item.itemType);
    const shortId = ProjectCreateManager.getShortIdFromProjectItem(item);
    const friendlyName = Utilities.humanifyMinecraftName(shortId) as string;

    // Prefer the rendered 3D model snapshot (cachedThumbnail) which is propagated
    // up from geometry items to entity RP and entity BP items by ProjectWorkerManager.
    let thumbnailDataUrl: string | undefined = item.cachedThumbnail;

    // Fall back to the item's own imageUrl (which also checks cachedThumbnail internally)
    if (!thumbnailDataUrl) {
      thumbnailDataUrl = item.imageUrl;
    }

    // Skip expensive descendant traversal at gallery-build time.
    // The file list is rebuilt fresh at copy time via _resolveProjectItemFilePaths.

    return {
      gitHubOwner: "",
      gitHubRepoName: "",
      thumbnailImage: "",
      localLogo: thumbnailDataUrl,
      title: friendlyName,
      description: "Project " + ProjectItemUtilities.getDescriptionForType(item.itemType).toLowerCase(),
      type: galleryType ?? GalleryItemType.entityType,
      id: shortId,
      nameReplacers: [shortId],
      fileList: [],
      isProjectItem: true,
      tags: ["project"],
    };
  }

  /**
   * Returns an array of IGalleryItem adapters for all project items of a given gallery type.
   * Used to populate the "Your Project" section in the template picker.
   */
  static getProjectItemsAsGalleryItems(project: Project, galleryType: GalleryItemType): IGalleryItem[] {
    let projectItemType: ProjectItemType;

    switch (galleryType) {
      case GalleryItemType.entityType:
        projectItemType = ProjectItemType.entityTypeBehavior;
        break;
      case GalleryItemType.blockType:
        projectItemType = ProjectItemType.blockTypeBehavior;
        break;
      case GalleryItemType.itemType:
        projectItemType = ProjectItemType.itemTypeBehavior;
        break;
      default:
        return [];
    }

    const items = project.getItemsByType(projectItemType);
    const galleryItems: IGalleryItem[] = [];

    for (const item of items) {
      // Skip vanilla/accessory items — only include items from the project's own packs.
      // Items loaded from accessory folders have source starting with "o."
      if (item.source && item.source.startsWith("o.")) {
        continue;
      }

      galleryItems.push(ProjectCreateManager.buildGalleryItemFromProjectItem(item, project));
    }

    return galleryItems;
  }

  /**
   * Discovers newly created files by re-scanning only the project's BP and RP folders,
   * rather than the entire project tree. This prevents OOM on large projects (21K+ items).
   */
  private static async _inferNewItems(project: Project) {
    const projectFolder = project.projectFolder;
    if (!projectFolder) {
      return;
    }

    const bpFolder = project.defaultBehaviorPackFolder;
    const rpFolder = project.defaultResourcePackFolder;

    if (bpFolder) {
      await ProjectItemInference.inferProjectItemsFromFolder(
        project,
        bpFolder,
        "",
        FolderContext.behaviorPack,
        undefined,
        false,
        projectFolder,
        0,
        undefined,
        true // force re-scan this folder
      );
    }

    if (rpFolder) {
      await ProjectItemInference.inferProjectItemsFromFolder(
        project,
        rpFolder,
        "",
        FolderContext.resourcePack,
        undefined,
        false,
        projectFolder,
        0,
        undefined,
        true // force re-scan this folder
      );
    }
  }

  static async addEntityTypeFromGallery(
    project: Project,
    entityTypeProject: IGalleryItem,
    entityTypeName?: string,
    addMode?: NewEntityTypeAddMode,
    messageUpdater?: (message: string) => Promise<void>,
    dontOverwriteExistingFiles?: boolean
  ) {
    await ProjectCreateManager.copyGalleryPackFilesAndFixupIds(
      project,
      entityTypeProject,
      entityTypeName,
      messageUpdater,
      dontOverwriteExistingFiles
    );

    // Discover the newly created files without re-scanning the entire project
    await ProjectCreateManager._inferNewItems(project);

    // Set runtimeIdentifier on the newly created entity
    if (!entityTypeProject.isProjectItem) {
      // For vanilla gallery items, scan for the new entity and set its runtimeIdentifier
      const items = project.getItemsCopy();

      for (const item of items) {
        if (item.itemType === ProjectItemType.entityTypeBehavior) {
          let minecraftEntityType = (await MinecraftDefinitions.get(item)) as EntityTypeDefinition | undefined;

          if (minecraftEntityType) {
            const targetId = entityTypeName ? entityTypeName : entityTypeProject.id;

            if (minecraftEntityType.id?.endsWith(targetId)) {
              minecraftEntityType.runtimeIdentifier = entityTypeProject.targetRuntimeIdentifier
                ? entityTypeProject.targetRuntimeIdentifier
                : "minecraft:" + entityTypeProject.id;

              minecraftEntityType.persist();
            }
          }
        }
      }
    }
    // For project items, runtimeIdentifier is already correct from the content copy.

    await project.save();
  }

  static getReplacedCreationData(project: Project, galleryItem: IGalleryItem, newName: string, namespace?: string) {
    if (galleryItem.creationData === undefined) {
      return undefined;
    }

    try {
      let creationDataStr = JSON.stringify(galleryItem.creationData);

      creationDataStr = this.replaceNamesInContent(creationDataStr, project, galleryItem, newName, [], namespace);

      return JSON.parse(creationDataStr);
    } catch (e) {
      return galleryItem.creationData;
    }
  }

  static getReplacedCreationDataInObject(project: Project, creationObject: object, newName: string) {
    if (creationObject === undefined) {
      return undefined;
    }

    try {
      let creationDataStr = JSON.stringify(creationObject);

      creationDataStr = this.replaceNamesInContentFromReplacers(
        creationDataStr,
        project,
        [STANDARD_NAME_TOKEN],
        newName,
        []
      );

      return JSON.parse(creationDataStr);
    } catch (e) {
      return creationObject;
    }
  }
  static async addBlockTypeFromGallery(project: Project, blockTypeProject: IGalleryItem, blockTypeName?: string) {
    blockTypeName = await ProjectCreateManager.copyGalleryPackFilesAndFixupIds(
      project,
      blockTypeProject,
      blockTypeName
    );

    await ProjectCreateManager._inferNewItems(project);

    const blockTypeItem = ProjectItemUtilities.getItemByTypeAndName(
      project,
      blockTypeName,
      ProjectItemType.blockTypeBehavior
    );

    if (blockTypeItem) {
      if (!blockTypeItem.isContentLoaded) {
        await blockTypeItem.loadContent();
      }

      if (blockTypeItem.primaryFile) {
        const blockType = await BlockTypeDefinition.ensureOnFile(blockTypeItem.primaryFile);

        // The copy picked the namespace from the pack it went into, so reuse the one the block ended up with.
        const creationData = this.getReplacedCreationData(
          project,
          blockTypeProject,
          blockTypeName,
          ProjectCreateManager._getNamespaceOfId(blockType?.id)
        );

        if (blockType) {
          await blockType.ensureBlockAndTerrainLinks(project, creationData);
        }

        // _inferNewItems only discovers the new files; it does not link them to each other. The block
        // editor decides whether a block has a texture by looking for the terrain texture catalog among
        // the block's childItems, so link the new block now that its catalog entries exist. This has to
        // run after ensureBlockAndTerrainLinks: relation building asks the catalog whether it knows the
        // block's texture id, and for unit cube blocks the entry is only written by that call.
        const { default: ProjectItemRelations } = await import("./ProjectItemRelations");
        await ProjectItemRelations.calculateForItem(blockTypeItem);
      }
    }

    await project.save();
  }

  static async addItemTypeFromGallery(project: Project, itemTypeProject: IGalleryItem, itemTypeName?: string) {
    await ProjectCreateManager.copyGalleryPackFilesAndFixupIds(project, itemTypeProject, itemTypeName);

    await ProjectCreateManager._inferNewItems(project);

    await project.save();
  }

  /**
   * Adds a model design template to a project.
   * Creates both a .model.json file and the exported .geo.json + texture.png in the resource pack.
   * @param project The project to add the model design to
   * @param modelDesignItem The gallery item containing the model design template info
   * @param modelName The name for the new model
   */
  static async addModelDesignFromGallery(
    project: Project,
    modelDesignItem: IGalleryItem,
    modelName?: string
  ): Promise<void> {
    if (!modelName) {
      modelName = modelDesignItem.id;
    }

    // Get the model template from the gallery item
    // The template ID is stored in the gallery item's id field
    const templateId = modelDesignItem.id;
    const modelDesign = await Database.ensureModelTemplateLoaded(templateId);

    if (!modelDesign) {
      Log.fail(`Could not load model template: ${templateId}`);
      return;
    }

    // Clone the design and update the identifier with the new name
    const designCopy = JSON.parse(JSON.stringify(modelDesign));
    designCopy.identifier = modelName;

    // Ensure we have a resource pack
    const rpFolder = await project.ensureDefaultResourcePackFolder();
    if (!rpFolder) {
      Log.fail("Could not ensure resource pack folder for model design");
      return;
    }

    // Create the model templates folder and save the model design JSON
    const modelTemplatesFolder = rpFolder.ensureFolder("model_templates");
    await modelTemplatesFolder.ensureExists();

    const modelJsonFile = modelTemplatesFolder.ensureFile(modelName + ".model.json");
    modelJsonFile.setContent(JSON.stringify(designCopy, null, 2));
    await modelJsonFile.saveContent();

    // Convert to geometry
    const conversionResult = ModelDesignUtilities.convertToGeometry(designCopy);

    if (conversionResult.geometry) {
      // Create the models folder and save geometry
      const modelsFolder = rpFolder.ensureFolder("models");
      await modelsFolder.ensureExists();
      const entitiesFolder = modelsFolder.ensureFolder("entities");
      await entitiesFolder.ensureExists();

      const geoFile = entitiesFolder.ensureFile(modelName + ".geo.json");
      geoFile.setContent(JSON.stringify(conversionResult.geometry, null, 2));
      await geoFile.saveContent();
    }

    // Note: Texture generation requires platform-specific code (ImageGenerationUtilities)
    // The model design JSON file in model_templates/ contains all the texture info
    // and can be used to regenerate textures using the MCP tools or export commands.

    await project.inferProjectItemsFromFiles(true);
    await project.save();
  }

  /**
   * Writes one file copied out of a gallery item (or an existing project item) into the project.
   *
   * Most files belong solely to the thing being added, so a plain overwrite is right. The pack-wide
   * catalogs and .lang files are the exception: they are shared by every block and item in the pack,
   * so only the entries the project doesn't have yet are added. The project's existing values win, so
   * the template's header fields (resource_pack_name, texture_name, padding, num_mip_levels) and
   * translations never replace the creator's own. The one exception is `ownKeys`, the entries that
   * belong to the item being added (see _renameCopiedContent), which callers pass only when an add
   * reuses an existing item's name: the template's values replace that item's old ones, so its catalog
   * entries match its new definition.
   * A catalog that already has content but can't be parsed (or a copied one that can't) is left as it
   * is, because overwriting it would lose every entry the project has.
   *
   * Either way the cached parse is dropped afterwards. Definitions hold onto a parsed copy of their
   * file and only reparse when unloaded, so without this a terrain texture catalog that the editor
   * already opened keeps answering questions about its previous contents and the new block looks like
   * it has no texture.
   */
  private static async _writeCopiedFile(
    targetFile: IFile,
    content: string | Uint8Array,
    ownKeys?: ReadonlySet<string>
  ) {
    const fileName = targetFile.name.toLowerCase();

    if (typeof content === "string" && fileName.endsWith(".lang")) {
      if (!targetFile.isContentLoaded) {
        await targetFile.loadContent();
      }

      const existing = typeof targetFile.content === "string" ? targetFile.content : "";

      targetFile.setContent(ProjectCreateManager.mergeLangContent(existing, content, ownKeys));
      StorageUtilities.invalidateParsedContent(targetFile);
      return;
    }

    if (typeof content === "string" && MERGE_ON_COPY_FILE_NAMES.includes(fileName)) {
      if (!targetFile.isContentLoaded) {
        await targetFile.loadContent();
      }

      if (typeof targetFile.content === "string" && targetFile.content.trim().length > 0) {
        const existing = StorageUtilities.getJsonObject(targetFile);
        let incoming: unknown;

        try {
          incoming = JSON.parse(Utilities.fixJsonContent(content));
        } catch {
          incoming = undefined;
        }

        const existingIsValid = !!existing && typeof existing === "object";

        if (existingIsValid && incoming && typeof incoming === "object") {
          const replacePath = ownKeys ? (path: string[]) => ownKeys.has(JSON.stringify(path)) : undefined;

          targetFile.setContent(
            JSON.stringify(StorageUtilities.addMissingJsonValues(existing, incoming, replacePath), null, 2)
          );
        } else {
          Log.error(
            "Couldn't add the copied entries to '" +
              targetFile.fullPath +
              "' because " +
              (existingIsValid ? "the copied file" : "it") +
              " isn't valid JSON. Left it unchanged."
          );
        }

        StorageUtilities.invalidateParsedContent(targetFile);
        return;
      }
    }

    targetFile.setContent(content);
    StorageUtilities.invalidateParsedContent(targetFile);
  }

  /**
   * A template's display name translation (a .name key) for the item being added, with a display name that is
   * just one of the template's names written out (Simple Cube for simple_cube) replaced by the new name
   * written out, so a block added as moon_gate is called Moon Gate rather than Simple Cube. Any other display
   * name is kept. A comment after the value (from a tab or #, as Lang reads it) is kept too.
   */
  private static _renameDisplayName(line: string, templateNames: string[], newName: string) {
    const match = /^([^=]*=)([^\t#]*)([\s\S]*)$/.exec(line);

    if (!match || !templateNames.some((name) => MinecraftUtilities.isDisplayNameFromName(match[2], name))) {
      return line;
    }

    const trailingSpace = /\s*$/.exec(match[2])?.[0] ?? "";

    return match[1] + MinecraftUtilities.getDisplayNameFromName(newName) + trailingSpace + match[3];
  }

  /**
   * Appends the translations from a copied .lang file whose keys the existing file doesn't define.
   * Existing lines (and their translations) are left untouched. The template's pack.* keys are
   * skipped, because they name the template's pack rather than the creator's. When the copied file
   * defines a key twice, its last line is the one the game uses, so that's the one taken. Existing lines
   * for `replaceKeys` are the exception: they're replaced in place by the copied file's line.
   */
  static mergeLangContent(existing: string, incoming: string, replaceKeys?: ReadonlySet<string>): string {
    const incomingLines = new Map<string, string>();

    for (const line of incoming.replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const key = Lang.getLineKey(line);

      if (key && !key.startsWith("pack.")) {
        incomingLines.set(key, line);
      }
    }

    // Split keeping the line breaks, so lines that aren't replaced keep their original endings.
    const existingParts = existing.split(/(\r?\n)/);
    const existingKeys = new Set<string>();
    let replacedAny = false;

    for (let i = 0; i < existingParts.length; i += 2) {
      const key = Lang.getLineKey(existingParts[i]);

      if (key) {
        const replacement = replaceKeys?.has(key) ? incomingLines.get(key) : undefined;

        if (replacement !== undefined) {
          existingParts[i] = (existingParts[i].startsWith("\uFEFF") ? "\uFEFF" : "") + replacement;
          replacedAny = true;
        }

        existingKeys.add(key);
      }
    }

    if (replacedAny) {
      existing = existingParts.join("");
    }

    const linesToAdd = Array.from(incomingLines)
      .filter(([key]) => !existingKeys.has(key))
      .map(([, line]) => line);

    if (linesToAdd.length === 0) {
      return existing;
    }

    if (existing.trim().length === 0) {
      return linesToAdd.join("\n") + "\n";
    }

    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    const separator = existing.endsWith("\n") ? "" : eol;

    return existing + separator + linesToAdd.join(eol) + eol;
  }

  /**
   * The namespace to give content copied into a behavior pack. A namespace configured on the project
   * wins; otherwise the one the pack's existing blocks, items, and entities use (see inferPackNamespace),
   * so new content matches it instead of getting a namespace derived from the project's name; otherwise
   * the project's short name. Computed per copy rather than stored on the project, because a copy can
   * target a pack other than the default one. An empty configured namespace is what clearing the
   * project's namespace field leaves, so it counts as not configured.
   */
  static async getNamespaceForPack(project: Project, bpFolder: IFolder): Promise<string> {
    if (project.defaultNamespace) {
      return project.defaultNamespace;
    }

    return (await ProjectCreateManager.inferPackNamespace(bpFolder)) ?? project.effectiveShortName;
  }

  /**
   * The namespace most used by the block, item, and entity identifiers in one behavior pack, or
   * undefined when the pack has none. Reads the pack's own blocks/, items/, and entities/ folders, so
   * another pack's namespace (which would be wrong for this one) never counts, and it works whether or
   * not the project has inferred its items yet. Identifiers that aren't "namespace:name" strings, files
   * that don't parse, and the minecraft namespace are ignored. Reads at most 100 files.
   */
  static async inferPackNamespace(bpFolder: IFolder): Promise<string | undefined> {
    const namespaceCounts = new Map<string, number>();
    const definitionFiles: { file: IFile; rootKey: string }[] = [];

    if (!(await ProjectCreateManager._tryLoadFolder(bpFolder))) {
      return undefined;
    }

    for (const [folderName, rootKey] of PACK_DEFINITION_FOLDERS) {
      const folder = Object.entries(bpFolder.folders).find(([name]) => name.toLowerCase() === folderName)?.[1];

      if (folder) {
        await ProjectCreateManager._collectJsonFiles(folder, rootKey, definitionFiles, MAX_NAMESPACE_SAMPLE_FILES);
      }
    }

    for (const { file, rootKey } of definitionFiles) {
      let identifier: unknown;

      // A file that can't be read or parsed only loses its vote; it mustn't stop the add.
      try {
        if (!file.isContentLoaded) {
          await file.loadContent();
        }

        if (typeof file.content !== "string") {
          continue;
        }

        identifier = JSON.parse(Utilities.fixJsonContent(file.content))?.[rootKey]?.description?.identifier;
      } catch (e: any) {
        Log.debug("Skipping '" + file.fullPath + "' when inferring the pack's namespace: " + e?.message);
        continue;
      }

      const namespace = ProjectCreateManager._getNamespaceOfId(identifier);

      if (namespace && namespace !== "minecraft") {
        namespaceCounts.set(namespace, (namespaceCounts.get(namespace) ?? 0) + 1);
      }
    }

    let mostUsed: string | undefined;
    let mostUsedCount = 0;

    for (const [namespace, count] of namespaceCounts) {
      if (count > mostUsedCount) {
        mostUsed = namespace;
        mostUsedCount = count;
      }
    }

    return mostUsed;
  }

  /** Adds the .json files in a folder and its subfolders to `files`, until it holds `max`. */
  private static async _collectJsonFiles(
    folder: IFolder,
    rootKey: string,
    files: { file: IFile; rootKey: string }[],
    max: number
  ) {
    if (!(await ProjectCreateManager._tryLoadFolder(folder))) {
      return;
    }

    for (const file of Object.values(folder.files)) {
      if (files.length >= max) {
        return;
      }

      if (file && file.name.toLowerCase().endsWith(".json")) {
        files.push({ file, rootKey });
      }
    }

    for (const subFolder of Object.values(folder.folders)) {
      if (files.length >= max) {
        return;
      }

      if (subFolder) {
        await ProjectCreateManager._collectJsonFiles(subFolder, rootKey, files, max);
      }
    }
  }

  /**
   * Whether the item a copy writes already exists, which means an add reuses an existing item's name.
   * Only then do the template's entries for the item replace the catalog and lang entries the project
   * already has under the same keys (see _writeCopiedFile). For a new item, an existing entry with one of
   * its keys belongs to something else, such as another block's texture, so the project's value is kept.
   *
   * Only the item's own definition counts: the first of the copied behavior pack files (`bpSubPaths`,
   * relative to the source pack) in the folder for its type. A template lists its one definition there,
   * and a duplicated project item's files start with its own (see collectRelatedFilePaths). Other files a
   * duplicate brings along, such as a loot table and the items it drops, belong to other things, so they
   * don't count, even when the copy renames them too.
   */
  private static async _isReplacingItem(
    bpFolder: IFolder,
    bpSubPaths: string[],
    project: Project,
    galleryProject: IGalleryItem,
    newName: string
  ): Promise<boolean> {
    const definitionFolder =
      galleryProject.type === GalleryItemType.blockType
        ? "/blocks/"
        : galleryProject.type === GalleryItemType.itemType
          ? "/items/"
          : galleryProject.type === GalleryItemType.entityType
            ? "/entities/"
            : undefined;
    const ownDefinition = definitionFolder
      ? bpSubPaths.find((path) => path.toLowerCase().startsWith(definitionFolder))
      : undefined;

    if (!ownDefinition) {
      return false;
    }

    const file = await bpFolder.getFileFromRelativePath(
      ProjectCreateManager.replaceNamesInPath(ownDefinition, project, galleryProject, newName)
    );

    return !!file && (await file.exists());
  }

  /** Loads a folder for inferPackNamespace; one that can't be read is skipped rather than failing the add. */
  private static async _tryLoadFolder(folder: IFolder): Promise<boolean> {
    try {
      if (!folder.isLoaded) {
        await folder.load();
      }

      return true;
    } catch (e: any) {
      Log.debug("Skipping '" + folder.fullPath + "' when inferring the pack's namespace: " + e?.message);
      return false;
    }
  }

  /** The namespace of a "namespace:name" identifier; undefined for anything else, including non-strings. */
  private static _getNamespaceOfId(id: unknown): string | undefined {
    if (typeof id !== "string") {
      return undefined;
    }

    return NAMESPACED_ID_PATTERN.exec(id)?.[1];
  }

  static async copyGalleryPackFilesAndFixupIds(
    project: Project,
    galleryProject: IGalleryItem,
    newTypeName?: string,
    messagerUpdater?: (message: string) => Promise<void>,
    dontOverwriteExistingFiles?: boolean
  ): Promise<string> {
    const files = galleryProject.fileList;

    if (newTypeName === undefined) {
      newTypeName = galleryProject.id;
    }

    if (files === undefined) {
      Log.unexpectedUndefined("AETFLS");
      return newTypeName;
    }

    // Project-local source: filePaths are project-relative, read from project's own folders.
    // Rebuild the file list fresh from the relationship graph since it may have been
    // stale when the gallery item was constructed (processRelations uses setTimeout batching
    // in the browser, so the fileList built at dialog-open time may be incomplete).
    if (galleryProject.isProjectItem) {
      // Find the source ProjectItem by matching the gallery item's id against project items
      const freshFilePaths = await ProjectCreateManager._resolveProjectItemFilePaths(project, galleryProject);

      return ProjectCreateManager._copyProjectItemFiles(
        project,
        galleryProject,
        freshFilePaths.length > 0 ? freshFilePaths : files,
        newTypeName,
        messagerUpdater,
        dontOverwriteExistingFiles
      );
    }

    const sourceFolders = await ProjectCreateManager._getGallerySourcePackFolders(galleryProject);

    if (!sourceFolders) {
      return newTypeName;
    }

    const sourceBpFolder = sourceFolders.behaviorPack;
    const sourceRpFolder = sourceFolders.resourcePack;

    const targetBpFolder = await project.ensureDefaultBehaviorPackFolder();
    const targetRpFolder = await project.ensureDefaultResourcePackFolder();

    if (!targetBpFolder || !targetRpFolder) {
      Log.unexpectedUndefined("AETVA");
      return newTypeName;
    }

    const namespace = await ProjectCreateManager.getNamespaceForPack(project, targetBpFolder);
    const bpSubPaths: string[] = [];

    for (const filePath of files) {
      const subPath = filePath.startsWith("/behavior_pack")
        ? ProjectCreateManager._getPackRelativePath(filePath)
        : undefined;

      if (subPath !== undefined) {
        bpSubPaths.push(subPath);
      }
    }

    const isReplacingItem = await ProjectCreateManager._isReplacingItem(
      targetBpFolder,
      bpSubPaths,
      project,
      galleryProject,
      newTypeName
    );

    // note: '"identifier"', was in this list for entity types, but was removed.
    const contentReplacements = ['"materials"'];
    const copies: ICopiedTemplateFile[] = [];

    // Every file is renamed before any is written, because which catalog entries the new item needs
    // depends on all of them (see _dropOtherItemsEntries).
    for (const filePath of files) {
      const isBehaviorPack = filePath.startsWith("/behavior_pack");

      if (!isBehaviorPack && !filePath.startsWith("/resource_pack")) {
        continue;
      }

      const subPath = ProjectCreateManager._getPackRelativePath(filePath);

      if (subPath === undefined) {
        Log.unexpectedUndefined(isBehaviorPack ? "AETVB" : "AETVC");
        return newTypeName;
      }

      const targetPath = ProjectCreateManager.replaceNamesInPath(subPath, project, galleryProject, newTypeName);
      const sourceFile = isBehaviorPack
        ? await sourceBpFolder.getFileFromRelativePath(subPath)
        : await sourceRpFolder.getFileFromRelativePath(ProjectCreateManager._getSourceResourcePackPath(subPath));

      if (!sourceFile) {
        Log.debugAlert("Could not find file '" + subPath + "' " + (isBehaviorPack ? "(GPFFIA)" : "(GPFFIB)"));
        continue;
      }

      const targetFile = await (isBehaviorPack ? targetBpFolder : targetRpFolder).ensureFileFromRelativePath(
        targetPath
      );

      if (!sourceFile.isContentLoaded) {
        await sourceFile.loadContent();
      }

      let content = sourceFile.content;
      let ownKeys: Set<string> | undefined;

      if (typeof content === "string") {
        ({ content, ownKeys } = ProjectCreateManager._renameCopiedContent(
          targetFile.name,
          content,
          project,
          galleryProject,
          newTypeName,
          contentReplacements,
          namespace
        ));
      }

      if (typeof content === "string" && ProjectCreateManager.isClientEntityPath(targetPath)) {
        content = ProjectCreateManager.fixupCopiedClientEntity(sourceFile.content as string, content);
      }

      // A file that isn't written still counts toward what the new item uses.
      const write = !dontOverwriteExistingFiles || !(await targetFile.exists());

      copies.push({ targetFile, content, ownKeys, write });
    }

    ProjectCreateManager._dropOtherItemsEntries(copies);

    for (const copy of copies) {
      if (copy.write && copy.content !== null) {
        if (messagerUpdater) {
          messagerUpdater("Updating '" + copy.targetFile.fullPath + "'");
        }

        await ProjectCreateManager._writeCopiedFile(
          copy.targetFile,
          copy.content,
          isReplacingItem ? copy.ownKeys : undefined
        );
      }
    }

    return newTypeName;
  }

  /**
   * Removes the entries that a gallery template's catalogs and .lang file have for the sample's other blocks
   * or items, so adding one block doesn't also add, for example, the starter sample's crate. Only a file
   * with entries for the item being added (its `ownKeys`) loses any, and from it only:
   *   - a JSON object entry (a block or a texture, never a header field such as format_version) that sits
   *     next to one of the item's own entries, and
   *   - a translation line,
   * that nothing kept mentions: no copied file, none of the item's own entries, and no entry kept because
   * something mentions it, as a whole string or as a word inside one, such as a command (see
   * MinecraftUtilities.getNameMatcher). A block, item, or entity's display name translation counts as
   * mentioned when its identifier is. So a texture the new item uses stays even when it isn't named after the item, and
   * so does a texture that another kept entry uses. A template whose names don't match its content gets no
   * own entries, so its files are copied whole, as before.
   */
  private static _dropOtherItemsEntries(copies: ICopiedTemplateFile[]) {
    const referenced = new Set<string>();
    const sharedCopies: { copy: ICopiedTemplateFile; json?: unknown }[] = [];
    const otherEntries: { parent: { [key: string]: unknown }; key: string }[] = [];

    for (const copy of copies) {
      if (typeof copy.content !== "string") {
        continue;
      }

      if (!copy.ownKeys || copy.ownKeys.size === 0) {
        ProjectCreateManager._addMentionedStrings(copy.content, referenced);
      } else if (copy.targetFile.name.toLowerCase().endsWith(".lang")) {
        sharedCopies.push({ copy });
      } else {
        let json: unknown;

        try {
          json = JSON.parse(copy.content);
        } catch {
          // A new name with a quote in it can break the renamed JSON. _writeCopiedFile then reports it and
          // leaves the project's file alone, so there's nothing to drop.
          ProjectCreateManager._addMentionedStrings(copy.content, referenced);
          continue;
        }

        for (const pathKey of copy.ownKeys) {
          ProjectCreateManager._addJsonStrings(
            ProjectCreateManager._getValueAtPath(json, JSON.parse(pathKey)),
            referenced
          );
        }

        ProjectCreateManager._collectOtherEntries(json, [], copy.ownKeys, otherEntries);
        sharedCopies.push({ copy, json });
      }
    }

    const isMentioned = (name: string) => {
      if (referenced.has(name)) {
        return true;
      }

      const namesIt = MinecraftUtilities.getNameMatcher(name);

      return [...referenced].some(namesIt);
    };

    // An entry that's kept can mention others, so keep going until no more are kept.
    const kept = new Set<(typeof otherEntries)[number]>();
    let keptMore = true;

    while (keptMore) {
      keptMore = false;

      for (const entry of otherEntries) {
        if (!kept.has(entry) && isMentioned(entry.key)) {
          kept.add(entry);
          ProjectCreateManager._addJsonStrings(entry.parent[entry.key], referenced);
          keptMore = true;
        }
      }
    }

    for (const entry of otherEntries) {
      if (!kept.has(entry)) {
        delete entry.parent[entry.key];
      }
    }

    for (const { copy, json } of sharedCopies) {
      const ownKeys = copy.ownKeys as Set<string>;

      copy.content =
        json === undefined
          ? (copy.content as string)
              .split(/\r?\n/)
              .filter((line) => {
                const key = Lang.getLineKey(line);

                return (
                  !key ||
                  ownKeys.has(key) ||
                  isMentioned(key) ||
                  isMentioned(ProjectCreateManager._getTranslatedId(key) ?? key)
                );
              })
              .join("\n")
          : JSON.stringify(json, null, 2);
    }
  }

  /**
   * The identifier whose display name a translation key holds, such as starter:pedestal for
   * tile.starter:pedestal.name: a block, item, or entity's name has no reference to its key, only its
   * identifier. Undefined for any other key.
   */
  private static _getTranslatedId(key: string) {
    return /^(?:tile|item|entity)\.(.+?)(?:\.name)?$/.exec(key)?.[1];
  }

  /**
   * Adds the object entries of a catalog that sit next to one of the new item's own entries (`ownKeys`, see
   * _renameCopiedContent), and aren't its own, to `entries`: the ones _dropOtherItemsEntries can remove.
   */
  private static _collectOtherEntries(
    value: unknown,
    path: string[],
    ownKeys: ReadonlySet<string>,
    entries: { parent: { [key: string]: unknown }; key: string }[]
  ) {
    if (!ProjectCreateManager._isJsonObject(value)) {
      return;
    }

    const isOwn = (key: string) => ownKeys.has(JSON.stringify([...path, key]));
    const hasOwnEntry = Object.keys(value).some(isOwn);

    for (const key of Object.keys(value)) {
      if (isOwn(key)) {
        continue;
      }

      if (hasOwnEntry && ProjectCreateManager._isJsonObject(value[key])) {
        entries.push({ parent: value, key });
      } else {
        ProjectCreateManager._collectOtherEntries(value[key], [...path, key], ownKeys, entries);
      }
    }
  }

  /**
   * Adds the strings a copied file mentions to `strings`: every key and string value when it's JSON (JSON.parse
   * decodes escapes, so "\u0070lanks" counts as planks), and otherwise everything in double quotes.
   */
  private static _addMentionedStrings(content: string, strings: Set<string>) {
    try {
      ProjectCreateManager._addJsonStrings(JSON.parse(Utilities.fixJsonContent(content)), strings);
    } catch {
      for (const match of content.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
        strings.add(match[1]);
      }
    }
  }

  /** Adds every key and string value in `value` to `strings`. */
  private static _addJsonStrings(value: unknown, strings: Set<string>) {
    if (typeof value === "string") {
      strings.add(value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => ProjectCreateManager._addJsonStrings(item, strings));
    } else if (ProjectCreateManager._isJsonObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        strings.add(key);
        ProjectCreateManager._addJsonStrings(child, strings);
      }
    }
  }

  private static _isJsonObject(value: unknown): value is { [key: string]: unknown } {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  private static _getValueAtPath(value: unknown, path: string[]): unknown {
    for (const key of path) {
      if (!ProjectCreateManager._isJsonObject(value)) {
        return undefined;
      }

      value = value[key];
    }

    return value;
  }

  /**
   * Whether the files a gallery template copies into a project can be loaded, checked without changing
   * any project. Entity, block, and item templates copy files from Minecraft's vanilla packs or from a
   * sample, which are downloaded unless they're stored locally: the CLI stores the samples, but not the
   * vanilla packs. Copying logs a file it can't download instead of throwing, so without a network it
   * adds nothing or only part of the template, and add checks this first to fail instead. Templates
   * that don't copy pack files, such as loot tables, return true.
   *
   * Copying skips a listed file that its pack doesn't have (some templates list files that the current
   * vanilla packs dropped), so this does too. But every listed file it finds must load, each pack the
   * list names must have at least one of them, and a listed file it doesn't find mustn't be in a folder
   * that couldn't be downloaded. So a pack, a folder, or a file that can't be downloaded fails. The loaded
   * files stay cached, so the copy that follows doesn't download them again.
   *
   * @param sourcePacks The packs to load from. Defaults to the template's own (see _getGallerySourcePackFolders).
   */
  static async canLoadGalleryTemplateFiles(
    galleryProject: IGalleryItem,
    sourcePacks?: IGalleryTemplateSourcePacks
  ): Promise<boolean> {
    const copiesPackFiles =
      galleryProject.type === GalleryItemType.entityType ||
      galleryProject.type === GalleryItemType.blockType ||
      galleryProject.type === GalleryItemType.itemType;

    if (!copiesPackFiles || galleryProject.isProjectItem) {
      return true;
    }

    const packs = sourcePacks ?? (await ProjectCreateManager._getGallerySourcePackFolders(galleryProject));

    if (!packs || !galleryProject.fileList) {
      return false;
    }

    // For each pack the list names, whether any of its listed files was found.
    const packHasFile = new Map<IFolder, boolean>();

    for (const filePath of galleryProject.fileList) {
      const source = ProjectCreateManager._getGallerySourcePath(filePath);

      if (source) {
        const pack = source.isBehaviorPack ? packs.behaviorPack : packs.resourcePack;
        const sourceFile = await pack.getFileFromRelativePath(source.path);

        if (sourceFile) {
          if (!sourceFile.isContentLoaded) {
            await sourceFile.loadContent();
          }

          if (sourceFile.content === null) {
            return false;
          }
        } else if (ProjectCreateManager._isInFolderThatFailedToLoad(pack, source.path)) {
          return false;
        }

        packHasFile.set(pack, packHasFile.get(pack) === true || sourceFile !== undefined);
      }
    }

    return packHasFile.size > 0 && Array.from(packHasFile.values()).every((hasFile) => hasFile);
  }

  /** What to tell the user when canLoadGalleryTemplateFiles finds that a template's files can't be loaded. */
  static getGalleryTemplateUnavailableMessage(galleryProject: IGalleryItem) {
    return `Couldn't download the '${galleryProject.title}' template. Check your internet connection.`;
  }

  /**
   * Finds the behavior and resource packs a gallery template's files are copied from: Minecraft's
   * vanilla packs for templates from bedrock-samples, and otherwise the first packs in the template's
   * sample. Returns undefined when they can't be found.
   */
  private static async _getGallerySourcePackFolders(
    galleryProject: IGalleryItem
  ): Promise<IGalleryTemplateSourcePacks | undefined> {
    if (galleryProject.gitHubRepoName === "bedrock-samples") {
      const behaviorPack = await Database.getReleaseVanillaBehaviorPackFolder();
      const resourcePack = await Database.getReleaseVanillaResourcePackFolder();

      if (!behaviorPack || !resourcePack) {
        Log.unexpectedUndefined("AETVA");
        return undefined;
      }

      return { behaviorPack, resourcePack };
    }

    // Map GitHub repo names to local folder names. When samples are downloaded
    // during preparedevenv, the zip's root folder is renamed via the
    // "replaceFirstFolderWith" field in reslist/*.resources.json. The local
    // folder name doesn't match the "{repoName}-{branch}" pattern that GitHub
    // uses, so we need an explicit mapping here.
    const repoFolderMap: Record<string, string> = {
      "minecraft-samples": "samples",
      "minecraft-gametests": "gametests",
      "minecraft-scripting-samples": "script-samples",
    };

    const repoFolder =
      repoFolderMap[galleryProject.gitHubRepoName] ||
      galleryProject.gitHubRepoName + "-" + (galleryProject.gitHubBranch ? galleryProject.gitHubBranch : "main");

    const relativePath =
      "res/samples/" +
      Utilities.ensureEndsWithSlash(galleryProject.gitHubOwner) +
      Utilities.ensureEndsWithSlash(repoFolder) +
      (galleryProject.gitHubFolder ? Utilities.ensureNotStartsWithSlash(galleryProject.gitHubFolder) : "");

    let rootFolder: IFolder | undefined;

    // Prefer local storage (CLI/Electron) over HTTP to avoid 404s on static hosts
    // that don't serve directory indexes.
    if (Database.local) {
      const storage = Database.local.createStorage(relativePath);
      if (storage) {
        const candidateFolder = storage.rootFolder;
        await candidateFolder.load();

        // Only use local storage if it actually contains the expected content;
        // otherwise fall back to HTTP.
        if (candidateFolder.folders["behavior_packs"] && candidateFolder.folders["resource_packs"]) {
          rootFolder = candidateFolder;
        }
      }
    }

    if (!rootFolder) {
      const url = Utilities.ensureEndsWithSlash(CreatorToolsHost.getVanillaContentRoot()) + relativePath;
      const gh = HttpStorage.get(url);
      rootFolder = gh.rootFolder;
    }

    if (!rootFolder.isLoaded) {
      await rootFolder.load();
    }

    const bps = rootFolder.folders["behavior_packs"];
    const rps = rootFolder.folders["resource_packs"];

    if (!bps || !rps) {
      Log.unexpectedUndefined("AETFLT");
      return undefined;
    }

    if (!rps.isLoaded) {
      await rps.load();
    }

    if (!bps.isLoaded) {
      await bps.load();
    }

    if (rps.folderCount < 1 || bps.folderCount < 1) {
      Log.unexpectedUndefined("AETFLY");
      return undefined;
    }

    const behaviorPack = bps.getFolderByIndex(0);
    const resourcePack = rps.getFolderByIndex(0);

    if (!behaviorPack || !resourcePack) {
      Log.unexpectedUndefined("AETVA");
      return undefined;
    }

    return { behaviorPack, resourcePack };
  }

  /**
   * The path inside its pack of a file in a gallery template's file list, which starts with the pack's
   * folder: /behavior_pack/entities/allay.json in the vanilla packs is /entities/allay.json, and
   * /resource_packs/starter_blocks/blocks.json in a sample is /blocks.json. Returns undefined when
   * nothing follows the pack's folder.
   */
  private static _getPackRelativePath(filePath: string): string | undefined {
    // "/behavior_pack" and "/resource_pack" are both 14 characters long.
    if (filePath.charAt(14) === "/") {
      return filePath.substring(14);
    }

    const nextSlash = filePath.indexOf("/", 16);

    return nextSlash < 0 ? undefined : filePath.substring(nextSlash);
  }

  /**
   * Which source pack a file in a gallery template's file list is in, and the path to look it up at
   * there, as copyGalleryPackFilesAndFixupIds looks it up. Returns undefined for a path in neither pack.
   */
  private static _getGallerySourcePath(filePath: string): { isBehaviorPack: boolean; path: string } | undefined {
    const isBehaviorPack = filePath.startsWith("/behavior_pack");

    if (!isBehaviorPack && !filePath.startsWith("/resource_pack")) {
      return undefined;
    }

    const subPath = ProjectCreateManager._getPackRelativePath(filePath);

    if (subPath === undefined) {
      return undefined;
    }

    return {
      isBehaviorPack,
      path: isBehaviorPack ? subPath : ProjectCreateManager._getSourceResourcePackPath(subPath),
    };
  }

  /** The vanilla resource pack misspells one file name, so a resource pack file is looked up under that name. */
  private static _getSourceResourcePackPath(subPath: string) {
    return subPath.replace("cow.v2.render_controllers", "cow.v2.render_controllres");
  }

  /**
   * Whether a folder on the way to a file in a pack, starting with the pack itself, failed to load, as
   * an HttpFolder whose index couldn't be downloaded does. Call it after looking the file up, which loads
   * the folders on its way.
   */
  private static _isInFolderThatFailedToLoad(pack: IFolder, path: string): boolean {
    const failedToLoad = (folder: IFolder) => folder.loadFailed === true;
    let folder = pack;

    for (const folderName of path.split("/").slice(1, -1)) {
      if (failedToLoad(folder)) {
        return true;
      }

      const childFolder = folder.folders[StorageUtilities.canonicalizeName(folderName)];

      if (!childFolder) {
        return false;
      }

      folder = childFolder;
    }

    return failedToLoad(folder);
  }

  /**
   * Resolves the complete file list for a project item at copy time by finding the
   * source ProjectItem, ensuring its content and relations are loaded, and collecting
   * all descendant file paths. This avoids stale file lists from dialog-open time.
   */
  private static async _resolveProjectItemFilePaths(project: Project, galleryProject: IGalleryItem): Promise<string[]> {
    const sourceId = galleryProject.id;

    // Map gallery type to project item type
    let itemType: ProjectItemType;
    switch (galleryProject.type) {
      case GalleryItemType.entityType:
        itemType = ProjectItemType.entityTypeBehavior;
        break;
      case GalleryItemType.blockType:
        itemType = ProjectItemType.blockTypeBehavior;
        break;
      case GalleryItemType.itemType:
        itemType = ProjectItemType.itemTypeBehavior;
        break;
      default:
        return [];
    }

    // Find the source item by matching the short ID against project items
    const candidates = project.getItemsByType(itemType);
    let sourceItem: ProjectItem | undefined;

    for (const item of candidates) {
      const shortId = ProjectCreateManager.getShortIdFromProjectItem(item);
      if (shortId === sourceId) {
        sourceItem = item;
        break;
      }
    }

    if (!sourceItem) {
      Log.debug(`[ProjectCreateManager] Could not find source project item for '${sourceId}'`);
      return [];
    }

    // Check if relations are already built (from worker pipeline or previous processRelations call).
    // If so, just traverse the existing relationship graph — no expensive rebuild needed.
    if (sourceItem.childItems && sourceItem.childItems.length > 0) {
      const filePaths = ProjectCreateManager.collectRelatedFilePaths(sourceItem);
      Log.debug(`[ProjectCreateManager] Resolved ${filePaths.length} files using existing relations for '${sourceId}'`);
      return filePaths;
    }

    // Do a targeted relations calculation for just the source item and its children.
    // This is fast even for large projects since we only process a handful of items,
    // rather than waiting for the full project processRelations (which can take minutes for 21K+ items).
    Log.debug(`[ProjectCreateManager] Doing targeted relations calculation for '${sourceId}'`);

    // Ensure content is loaded for the source item
    if (!sourceItem.isContentLoaded) {
      await sourceItem.loadContent();
    }

    const { default: ProjectItemRelations } = await import("./ProjectItemRelations");
    await ProjectItemRelations.calculateForItem(sourceItem);

    // The entity BP's addChildItems finds entity RP items. Now process those children too.
    if (sourceItem.childItems) {
      for (const rel of sourceItem.childItems) {
        if (rel.childItem) {
          await ProjectItemRelations.calculateForItem(rel.childItem);
        }
      }
    }

    // Now collect related file paths
    const filePaths = ProjectCreateManager.collectRelatedFilePaths(sourceItem);

    Log.debug(
      `[ProjectCreateManager] Resolved ${filePaths.length} files via targeted calculation for '${sourceId}': ${filePaths.join(", ")}`
    );

    return filePaths;
  }

  /**
   * Copies files from the current project (project-item source) to new locations in the same project
   * with renamed IDs. Used when creating a new entity/block/item based on an existing one in the project.
   *
   * filePaths are project-relative (e.g., "behavior_packs/mypack_bp/entities/zombie.json").
   * For each file, we determine whether it's in a BP or RP folder, extract the sub-path within
   * that pack, apply name replacements, and write to the project's default BP or RP folder.
   */
  private static async _copyProjectItemFiles(
    project: Project,
    galleryProject: IGalleryItem,
    filePaths: string[],
    newTypeName: string,
    messagerUpdater?: (message: string) => Promise<void>,
    dontOverwriteExistingFiles?: boolean
  ): Promise<string> {
    const projectFolder = project.projectFolder;

    Log.debug(
      `[ProjectCreateManager] _copyProjectItemFiles: copying ${filePaths.length} files for '${galleryProject.id}' → '${newTypeName}'`
    );

    if (!projectFolder) {
      Log.unexpectedUndefined("CPIF_PF");
      return newTypeName;
    }

    const defaultBpFolder = await project.ensureDefaultBehaviorPackFolder();
    const defaultRpFolder = await project.ensureDefaultResourcePackFolder();

    if (!defaultBpFolder || !defaultRpFolder) {
      Log.unexpectedUndefined("CPIF_TR");
      return newTypeName;
    }

    const contentReplacements = ['"materials"'];

    // Detect source pack folders from the file paths so we write to the same pack.
    // If we can find the source BP/RP pack folder, use it as target; otherwise fall back to defaults.
    let targetBpFolder = defaultBpFolder;
    let targetRpFolder = defaultRpFolder;

    for (const fp of filePaths) {
      const norm = fp.replace(/\\/g, "/");
      const bpFolderMatch = norm.match(/^\/?(behavior_packs?)\/([^/]+)\//i);
      const rpFolderMatch = norm.match(/^\/?(resource_packs?)\/([^/]+)\//i);
      // Also detect base-packs layout: /base-packs/vanilla/behavior/...
      const altBpFolderMatch = !bpFolderMatch
        ? norm.match(/^\/?((?:base-packs|experimental-packs)\/[^/]+)\/behavior\//i)
        : null;
      const altRpFolderMatch = !rpFolderMatch
        ? norm.match(/^\/?((?:base-packs|experimental-packs)\/[^/]+)\/resource\//i)
        : null;

      if (bpFolderMatch && targetBpFolder === defaultBpFolder) {
        const packName = bpFolderMatch[2];
        const bpContainer = projectFolder.folders["behavior_packs"] || projectFolder.folders["behavior_pack"];
        if (bpContainer) {
          const packFolder = bpContainer.folders[packName];
          if (packFolder) {
            targetBpFolder = packFolder;
            Log.debug(`[ProjectCreateManager] Using source BP pack folder: ${packName}`);
          }
        }
      } else if (altBpFolderMatch && targetBpFolder === defaultBpFolder) {
        // For base-packs layout, resolve the behavior subfolder as the BP target
        const basePath = altBpFolderMatch[1]; // e.g., "base-packs/vanilla"
        const behaviorFolder = await projectFolder.getFolderFromRelativePath("/" + basePath + "/behavior");
        if (behaviorFolder) {
          targetBpFolder = behaviorFolder;
          Log.debug(`[ProjectCreateManager] Using base-packs BP folder: ${basePath}/behavior`);
        }
      }

      if (rpFolderMatch && targetRpFolder === defaultRpFolder) {
        const packName = rpFolderMatch[2];
        const rpContainer = projectFolder.folders["resource_packs"] || projectFolder.folders["resource_pack"];
        if (rpContainer) {
          const packFolder = rpContainer.folders[packName];
          if (packFolder) {
            targetRpFolder = packFolder;
            Log.debug(`[ProjectCreateManager] Using source RP pack folder: ${packName}`);
          }
        }
      } else if (altRpFolderMatch && targetRpFolder === defaultRpFolder) {
        const basePath = altRpFolderMatch[1];
        const resourceFolder = await projectFolder.getFolderFromRelativePath("/" + basePath + "/resource");
        if (resourceFolder) {
          targetRpFolder = resourceFolder;
          Log.debug(`[ProjectCreateManager] Using base-packs RP folder: ${basePath}/resource`);
        }
      }
    }

    const namespace = await ProjectCreateManager.getNamespaceForPack(project, targetBpFolder);

    // We need to classify each file path as BP or RP and extract its sub-path within the pack.
    // Project-relative paths look like "behavior_packs/mypack_bp/entities/zombie.json"
    // or "resource_packs/mypack_rp/entity/zombie.entity.json".
    const copies: { normalizedPath: string; isBp: boolean; subPath: string; targetPath: string }[] = [];

    for (const filePath of filePaths) {
      let normalizedPath = filePath.replace(/\\/g, "/");

      // Ensure the path starts with / for getFileFromRelativePath
      if (!normalizedPath.startsWith("/")) {
        normalizedPath = "/" + normalizedPath;
      }

      let isBp = false;
      let isRp = false;
      let subPath: string | undefined;

      // Determine if this is a BP or RP file and extract the sub-path within the pack.
      // Handles multiple path formats:
      //   /behavior_packs/mypack_bp/entities/agent.json  (standard project layout)
      //   /base-packs/vanilla/behavior/entities/agent.json  (vanilla/sample project layout)
      //   /resource_packs/mypack_rp/entity/agent.entity.json
      //   /base-packs/vanilla/resource/entity/agent.entity.json
      const bpMatch = normalizedPath.match(/^\/?(behavior_packs?)\/[^/]+\/(.*)/i);
      const rpMatch = normalizedPath.match(/^\/?(resource_packs?)\/[^/]+\/(.*)/i);
      // Also match paths like /base-packs/vanilla/behavior/... or /experimental-packs/.../behavior/...
      const altBpMatch = !bpMatch ? normalizedPath.match(/\/behavior\/(.*)/i) : null;
      const altRpMatch = !rpMatch ? normalizedPath.match(/\/resource\/(.*)/i) : null;

      if (bpMatch) {
        isBp = true;
        subPath = "/" + bpMatch[2];
      } else if (rpMatch) {
        isRp = true;
        subPath = "/" + rpMatch[2];
      } else if (altBpMatch) {
        isBp = true;
        subPath = "/" + altBpMatch[1];
      } else if (altRpMatch) {
        isRp = true;
        subPath = "/" + altRpMatch[1];
      }

      if (!subPath || (!isBp && !isRp)) {
        Log.debug("Skipping non-pack file in project item copy: " + filePath);
        continue;
      }

      copies.push({
        normalizedPath,
        isBp,
        subPath,
        targetPath: ProjectCreateManager.replaceNamesInPath(subPath, project, galleryProject, newTypeName),
      });
    }

    const isReplacingItem = await ProjectCreateManager._isReplacingItem(
      targetBpFolder,
      copies.filter((copy) => copy.isBp).map((copy) => copy.subPath),
      project,
      galleryProject,
      newTypeName
    );

    for (const { normalizedPath, isBp, targetPath } of copies) {
      const targetFolder = isBp ? targetBpFolder : targetRpFolder;

      const sourceFile = await projectFolder.getFileFromRelativePath(normalizedPath);

      if (!sourceFile) {
        Log.debugAlert("Could not find project file '" + normalizedPath + "' (CPIF_SF)");
        continue;
      }

      Log.debug(`[ProjectCreateManager] Copying: ${normalizedPath} → ${targetPath} (${isBp ? "BP" : "RP"})`);

      const targetFile = await targetFolder.ensureFileFromRelativePath(targetPath);
      let update = true;

      if (dontOverwriteExistingFiles) {
        const targetExists = await targetFile.exists();
        if (targetExists) {
          update = false;
        }
      }

      if (update) {
        if (!sourceFile.isContentLoaded) {
          await sourceFile.loadContent();
        }

        let content = sourceFile.content;
        let ownKeys: Set<string> | undefined;

        if (typeof content === "string") {
          ({ content, ownKeys } = ProjectCreateManager._renameCopiedContent(
            targetFile.name,
            content,
            project,
            galleryProject,
            newTypeName,
            contentReplacements,
            namespace
          ));
        }

        if (typeof content === "string" && ProjectCreateManager.isClientEntityPath(targetPath)) {
          content = ProjectCreateManager.fixupCopiedClientEntity(sourceFile.content as string, content);
        }

        if (content !== null) {
          if (messagerUpdater) {
            messagerUpdater("Updating '" + targetFile.fullPath + "'");
          }

          await ProjectCreateManager._writeCopiedFile(targetFile, content, isReplacingItem ? ownKeys : undefined);
        }
      }
    }

    return newTypeName;
  }

  /** Whether a pack-relative path is a client entity definition, which fixupCopiedClientEntity post-processes. */
  static isClientEntityPath(path: string) {
    return path.toLowerCase().endsWith(".entity.json");
  }

  /**
   * Repairs the two things that renaming a copied client entity breaks.
   *
   * Material names refer to the game's material definitions (materials/entity.material), not to the
   * mob, so they have to survive renaming untouched. replaceNamesInContent only shields the first lines
   * of the materials block, so a mob named like its material ("cow", "creeper") can end up referencing
   * a material that does not exist and renders invisible. The materials are restored from the source.
   *
   * Format 1.10.0+ client entities animate through the animations map and scripts.animate; the
   * pre-1.10.0 animation_controllers list that some vanilla entities still carry next to the map is
   * reported as invalid by the game. Entries the map does not already cover are moved into it (and
   * into scripts.animate) and the list is dropped.
   *
   * Returns the content unchanged when either side does not parse as a client entity.
   */
  static fixupCopiedClientEntity(sourceContent: string, content: string): string {
    let source: any;
    let target: any;

    try {
      source = JSON.parse(Utilities.fixJsonContent(sourceContent));
      target = JSON.parse(Utilities.fixJsonContent(content));
    } catch (e) {
      return content;
    }

    const sourceDescription = source?.["minecraft:client_entity"]?.description;
    const description = target?.["minecraft:client_entity"]?.description;

    if (
      !sourceDescription ||
      typeof sourceDescription !== "object" ||
      !description ||
      typeof description !== "object"
    ) {
      return content;
    }

    let changed = false;

    if (
      sourceDescription.materials &&
      typeof sourceDescription.materials === "object" &&
      JSON.stringify(description.materials) !== JSON.stringify(sourceDescription.materials)
    ) {
      description.materials = sourceDescription.materials;
      changed = true;
    }

    const formatVersion = MinecraftUtilities.getVersionArrayFrom(target.format_version);
    const usesAnimationsMap =
      formatVersion !== undefined && (formatVersion[0] > 1 || (formatVersion[0] === 1 && formatVersion[1] >= 10));

    if (usesAnimationsMap && Array.isArray(description.animation_controllers)) {
      if (!description.animations || typeof description.animations !== "object") {
        description.animations = {};
      }

      if (!description.scripts || typeof description.scripts !== "object") {
        description.scripts = {};
      }

      if (!Array.isArray(description.scripts.animate)) {
        description.scripts.animate = [];
      }

      const coveredControllers = new Set<string>(
        Object.values(description.animations).filter((id): id is string => typeof id === "string")
      );

      for (const entry of description.animation_controllers) {
        if (!entry || typeof entry !== "object") {
          continue;
        }

        for (const key in entry) {
          const controllerId = entry[key];

          if (typeof controllerId !== "string" || coveredControllers.has(controllerId)) {
            continue;
          }

          const animationKey = ProjectCreateManager.unusedAnimationAlias(description.animations, key);

          description.animations[animationKey] = controllerId;
          description.scripts.animate.push(animationKey);
          coveredControllers.add(controllerId);
        }
      }

      delete description.animation_controllers;
      changed = true;
    }

    if (!changed) {
      return content;
    }

    return JSON.stringify(target, null, 2);
  }

  /**
   * The first of `key`, `key_controller`, `key_controller2`, ... that the animations map does not already
   * use, so a migrated legacy entry never overwrites a mapping that scripts.animate already relies on.
   */
  private static unusedAnimationAlias(animations: { [alias: string]: unknown }, key: string): string {
    if (animations[key] === undefined) {
      return key;
    }

    let alias = key + "_controller";

    for (let suffix = 2; animations[alias] !== undefined; suffix++) {
      alias = key + "_controller" + suffix;
    }

    return alias;
  }

  static replaceNamesInPath(path: string, project: Project, galleryProject: IGalleryItem, newName: string) {
    let pathReplacers = galleryProject.nameReplacers;

    if (!pathReplacers) {
      pathReplacers = [galleryProject.id];
    }

    newName = newName.toLowerCase();
    newName = newName.replace(/[- ]/g, "_");

    const tempName = Utilities.createRandomId(10);

    for (const pathReplacer of pathReplacers) {
      path = Utilities.replaceAll(path, "/" + pathReplacer + ".", "/" + tempName + ".");
      path = Utilities.replaceAll(path, "\\" + pathReplacer + ".", "\\" + tempName + ".");
      path = Utilities.replaceAll(path, "/" + pathReplacer + "/", "/" + tempName + "/");
      path = Utilities.replaceAll(path, "\\" + pathReplacer + "\\", "\\" + tempName + "\\");
      path = Utilities.replaceAll(path, "\\" + pathReplacer + "_", "\\" + tempName + "_");
      path = Utilities.replaceAll(path, "/" + pathReplacer + "_", "/" + tempName + "_");

      path = Utilities.replaceAll(path, "/" + pathReplacer + "_ico.", "/" + tempName + "_ico.");
      path = Utilities.replaceAll(path, "\\" + pathReplacer + "_ico.", "\\" + tempName + "_ico.");
      path = Utilities.replaceAll(path, "/" + pathReplacer + "_ico/", "/" + tempName + "_ico/");
      path = Utilities.replaceAll(path, "\\" + pathReplacer + "_ico\\", "\\" + tempName + "_ico\\");
    }

    path = Utilities.replaceAll(path, tempName, newName);

    return path;
  }

  static replaceNamesInContent(
    content: string,
    project: Project,
    galleryProject: IGalleryItem,
    newName: string,
    replaceAllExclusions: string[],
    namespace?: string
  ) {
    let replacers = galleryProject.nameReplacers;

    if (!replacers) {
      replacers = [galleryProject.id];
    }

    // copy & extend
    replacers = replacers.slice();
    replacers.push(STANDARD_NAME_TOKEN);

    return this.replaceNamesInContentFromReplacers(
      content,
      project,
      replacers,
      newName,
      replaceAllExclusions,
      namespace
    );
  }

  /**
   * Renames a template's identifiers and file references to newName. Namespaced identifiers get
   * `namespace`, which defaults to project.effectiveDefaultNamespace.
   */
  static replaceNamesInContentFromReplacers(
    content: string,
    project: Project,
    replacers: string[],
    newName: string,
    replaceAllExclusions: string[],
    namespace?: string
  ) {
    newName = ProjectCreateManager._normalizeNewName(newName);

    // The placeholders start and end with "~", which no template name has, so the passes below that
    // rename the template's names can't match part of one. The namespace also goes in only at the end:
    // put in now, one like "crate_tools" would itself be renamed by those passes.
    const tempName = "~" + Utilities.createRandomLowerId(10) + "~";
    const tempNamespace = "~" + Utilities.createRandomLowerId(10) + "~";
    const newId = tempNamespace + ":" + tempName;

    for (const replacer of replacers) {
      content = Utilities.replaceAll(content, "minecraft:" + replacer, newId);
      content = Utilities.replaceAll(content, "demo:" + replacer, newId);
      content = Utilities.replaceAll(content, "starter:" + replacer, newId);
      content = Utilities.replaceAll(content, "sample:" + replacer, newId);

      content = Utilities.replaceAllExceptInLines(content, ":" + replacer, ":" + tempName, replaceAllExclusions);

      content = Utilities.replaceAllExceptInLines(content, "/" + replacer, "/" + tempName, replaceAllExclusions);

      content = Utilities.replaceAllExceptInLines(content, "." + replacer, "." + tempName, replaceAllExclusions);

      content = Utilities.replaceAllExceptInLines(content, replacer + "_", tempName + "_", replaceAllExclusions);

      content = Utilities.replaceAllExceptInLines(
        content,
        '"' + replacer + '"',
        '"' + tempName + '"',
        replaceAllExclusions
      );

      for (const materialName of MATERIAL_NAMES_TO_FIXUP) {
        content = Utilities.replaceAll(content, materialName + '": "' + tempName, materialName + '": "' + replacer);
      }
    }

    content = Utilities.replaceAll(content, tempName, newName);
    content = Utilities.replaceAll(content, tempNamespace, namespace ?? project.effectiveDefaultNamespace);

    return content;
  }

  /** How replaceNamesInContentFromReplacers writes a new name into content: lowercase, with _ for - and spaces. */
  private static _normalizeNewName(newName: string) {
    return newName.toLowerCase().replace(/-/g, "_").replace(/ /g, "_");
  }

  /**
   * Renames a file copied out of a template (see replaceNamesInContent). For a pack-wide catalog or .lang
   * file, also returns `ownKeys`, the entries that belong to the item being added: the ones the rename
   * produced, such as its block id, texture names, and translation keys. A .lang file's are its keys; a
   * JSON catalog's are key paths, each as JSON.stringify(path), so a name like "padding" only ever
   * matches the item's own entry. The rename uses a placeholder for the name to tell these apart from
   * the template's entries for its other blocks, which it leaves alone. When renaming gives one of
   * those the same key as the item's own entry, the item's own entry is the one kept. The item's own
   * translation also gets a display name made from the new name (see _renameDisplayName).
   */
  private static _renameCopiedContent(
    fileName: string,
    content: string,
    project: Project,
    galleryProject: IGalleryItem,
    newName: string,
    replaceAllExclusions: string[],
    namespace: string
  ): { content: string; ownKeys?: Set<string> } {
    const lowerFileName = fileName.toLowerCase();
    const isLang = lowerFileName.endsWith(".lang");

    if (!isLang && !MERGE_ON_COPY_FILE_NAMES.includes(lowerFileName)) {
      return {
        content: ProjectCreateManager.replaceNamesInContent(
          content,
          project,
          galleryProject,
          newName,
          replaceAllExclusions,
          namespace
        ),
      };
    }

    const placeholder = Utilities.createRandomLowerId(12);
    const name = ProjectCreateManager._normalizeNewName(newName);
    const withPlaceholder = ProjectCreateManager.replaceNamesInContent(
      content,
      project,
      galleryProject,
      placeholder,
      replaceAllExclusions,
      namespace
    );
    const toFinal = (text: string) => Utilities.replaceAll(text, placeholder, name);
    const ownKeys = new Set<string>();

    if (isLang) {
      const lines = withPlaceholder.split(/\r?\n/);

      for (const line of lines) {
        const key = Lang.getLineKey(line);

        if (key?.includes(placeholder)) {
          ownKeys.add(toFinal(key));
        }
      }

      const templateNames = galleryProject.nameReplacers ?? [galleryProject.id];
      const keptLines = lines
        .filter((line) => {
          const key = Lang.getLineKey(line);

          return !key || key.includes(placeholder) || !ownKeys.has(key);
        })
        .map((line) => {
          const key = Lang.getLineKey(line);

          // Only a .name key holds a display name; others, such as an item's lore, keep their text.
          return key?.includes(placeholder) && key.endsWith(".name")
            ? ProjectCreateManager._renameDisplayName(line, templateNames, newName)
            : line;
        });

      return { content: toFinal(keptLines.join("\n")), ownKeys };
    }

    let json: unknown;

    try {
      json = JSON.parse(Utilities.fixJsonContent(withPlaceholder));
    } catch {
      return { content: toFinal(withPlaceholder) };
    }

    ProjectCreateManager._claimOwnEntries(json, placeholder, name, [], ownKeys);

    return { content: toFinal(JSON.stringify(json, null, 2)), ownKeys };
  }

  /**
   * Adds the paths of the entries whose keys hold the placeholder to `ownKeys`, under their final names,
   * and drops any other entry that would end up with the same key.
   */
  private static _claimOwnEntries(
    value: unknown,
    placeholder: string,
    name: string,
    path: string[],
    ownKeys: Set<string>
  ) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return;
    }

    const entries = value as { [key: string]: unknown };

    for (const key of Object.keys(entries)) {
      if (key.includes(placeholder)) {
        const finalKey = Utilities.replaceAll(key, placeholder, name);

        delete entries[finalKey];
        ownKeys.add(JSON.stringify([...path, finalKey]));
      }
    }

    for (const [key, child] of Object.entries(entries)) {
      ProjectCreateManager._claimOwnEntries(
        child,
        placeholder,
        name,
        [...path, Utilities.replaceAll(key, placeholder, name)],
        ownKeys
      );
    }
  }
}
