// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Renames a custom block for ProjectItem.rename. A block's name is used in more places than its file name:
 *   - its identifier (namespace:name) in its behavior pack definition;
 *   - its entry in blocks.json, keyed by identifier;
 *   - the textures named after it (name, or name_suffix) in terrain_texture.json, which material_instances,
 *     destruction_particles, blocks.json, and flipbook_textures.json refer to by that name;
 *   - its display name's translation key, tile.<identifier>.name, in each .lang file and in its own
 *     minecraft:display_name.
 * The namespace stays the same, and the file gets the new name too, so the file name matches the identifier.
 *
 * OTHER FILES THAT USE THE BLOCK: loot tables, recipes, features, spawn rules, items, entities, and so on name
 * blocks in many different fields, and the same text in another field names something else, such as an event. So
 * the rename doesn't try to change them: when any other JSON file in the package's packs mentions the identifier or
 * its translation key, anywhere in its text (a command in a dialogue file, or a UI label, for example), the rename is
 * refused and lists those files, and nothing changes. The creator can update or remove those uses, rename the block,
 * then point them at the new identifier. Files that aren't JSON, such as scripts and .mcfunction files, and
 * structures and worlds that hold placed blocks, aren't checked, and keep the old identifier.
 *
 * SCOPE: only the block's own package (see ProjectItemUtilities.getPackageRootPath) changes. An archive saved in the
 * project, such as a backup or packaged copy, or a world's embedded packs, is a separate package with its own copy
 * of the block, so it's left as it is and doesn't count as another block.
 *
 * WHAT STAYS: whatever belongs to something else, or can't be renamed safely.
 *   - A texture keeps its name unless the project defines it, it isn't a vanilla texture's name (then the project's
 *     texture changes how vanilla blocks look), no other block uses it (nor a custom component's parameters, which
 *     belong to its script), and its new name isn't taken: by the project, by another block's reference, or by a
 *     vanilla texture (release or preview), which a project texture with the same name would replace for every
 *     block. When the vanilla textures can't be loaded (offline), another block's file isn't valid JSON (so the
 *     textures it uses can't be told), or a texture catalog has other copies, such as a subpack's (which can give
 *     the new names to other images), every texture keeps its name. Only built-in components' texture properties are
 *     renamed. Texture image files always keep their names; their paths don't depend on the block's name.
 *   - A display name a creator wrote ("Portal of the Moon") is kept; one that's just the old name written out
 *     ("Moongat") becomes the new name written out ("Moongate").
 * The rename is also refused, changing nothing, when the block is inside an archive (which can't rename files, see
 * ProjectItem.rename), the block has other copies (variants), another block or an item already has the new
 * identifier, another block shares the old one, a blocks.json entry or a translation for the new identifier already
 * exists, a file already uses the new translation key, a file with the new file name already exists, a file it would
 * have to check isn't valid JSON or has other copies (subpack overlays or several Minecraft versions), a file it
 * would rewrite has a __proto__ key (comment-json can't keep it), or the block is in a pack folder for a specific
 * Minecraft version.
 *
 * ORDER: plan() reads and checks everything, across several awaits, and throws, changing nothing, when the rename
 * can't be done. The plan's apply() first checks that no file it read, and no definition or catalog model it read
 * (which a form editor changes before it writes the file), has changed and no item has been added or removed, then
 * makes every change in memory with no await in between, so nothing can change after the check. ProjectItem.rename
 * calls it before moving the block's file. If the move then fails, the content stays renamed (it's consistent: only
 * the file keeps its old name) and ProjectItem.rename says so.
 * Catalogs and .lang files are edited as files and their parsed copies dropped (see
 * StorageUtilities.invalidateParsedContent), as ProjectCreateManager does when it adds content; the block's own
 * definition is edited through its BlockTypeDefinition, so an open block editor stays in step. Renamed JSON keys
 * keep their position and their comments.
 */

import * as commentJson from "comment-json";
import Log from "../core/Log";
import Utilities from "../core/Utilities";
import BlockTypeDefinition from "../minecraft/BlockTypeDefinition";
import Database from "../minecraft/Database";
import Lang from "../minecraft/Lang";
import MinecraftUtilities from "../minecraft/MinecraftUtilities";
import IFile from "../storage/IFile";
import StorageUtilities from "../storage/StorageUtilities";
import { ProjectItemType } from "./IProjectItemData";
import ProjectItem from "./ProjectItem";
import ProjectItemUtilities from "./ProjectItemUtilities";

type JsonObject = { [key: string]: unknown };

/** A rename that has been checked: the base name the block's file gets, and the changes to make. */
export interface IBlockRenamePlan {
  fileBaseName: string;
  /** The block's new identifier, or undefined when only the file is renamed. */
  newId?: string;
  /**
   * Makes the changes, in memory, and returns the files it changed. Throws, changing nothing, when a file the plan
   * read has changed since, or an item was added or removed.
   */
  apply(): IFile[];
}

// A namespace:name block identifier, capturing both parts.
const BLOCK_ID_PATTERN = /^([^:]+):(.+)$/;

// What a block's name can be after normalizing: it's both the identifier's name and the file's base name.
const BLOCK_NAME_PATTERN = /^[a-z0-9_]+$/;

// Windows reserves these as device names, even with an extension, so a file can't have one as its name.
const DEVICE_NAME_PATTERN = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

// A JSON key that comment-json doesn't parse back as a property, so a file with one can't be rewritten safely.
const UNSAFE_KEY = "__proto__";

// Where comment-json keeps the comments that belong to an object property.
const PROPERTY_COMMENT_POSITIONS: commentJson.PropertyCommentPrefix[] = [
  "before",
  "after-prop",
  "after-colon",
  "after-value",
  "after",
];

/** A test for text that names the identifier, or has its translation key, as a whole word (see getNameMatcher). */
function namesId(id: string) {
  const namesIdentifier = MinecraftUtilities.getNameMatcher(id);
  const key = `tile.${id}.name`;

  return (text: string) => text.includes(key) || namesIdentifier(text);
}

export default class BlockTypeRenamer {
  // The vanilla texture names, once _getVanillaTextures has loaded them.
  private static _vanillaTextures: Set<string> | undefined;

  // The vanilla blocks.json entry names, once _getVanillaBlocks has loaded them.
  private static _vanillaBlocks: Set<string> | undefined;

  // How long the vanilla lists can take to load before a rename goes ahead without them.
  private static _vanillaLoadTimeoutMs = 15000;

  // The vanilla lists whose load took too long and hasn't finished yet.
  private static _stalledLoads = new Set<string>();

  /**
   * Checks that the block `blockItem` defines in `file`, the file ProjectItem.rename moves, can be renamed to
   * `newName`, and works out the changes. The new name is normalized the way new blocks are named (lowercase, with _
   * for spaces and hyphens). Throws, changing nothing, when the rename isn't safe (see the notes at the top). A
   * definition without a namespace:name identifier only gets a new file name.
   */
  static async plan(blockItem: ProjectItem, file: IFile, newName: string): Promise<IBlockRenamePlan> {
    const normalizedName = newName.trim().toLowerCase().replace(/[- ]/g, "_");
    const noChanges: IBlockRenamePlan = { fileBaseName: normalizedName, apply: () => [] };

    if (
      !BLOCK_NAME_PATTERN.test(normalizedName) ||
      normalizedName === UNSAFE_KEY ||
      DEVICE_NAME_PATTERN.test(normalizedName)
    ) {
      throw new Error(
        `Can't rename the block to '${newName}'. Block names can only use letters, numbers, spaces, hyphens, and underscores.`
      );
    }

    // Its file is a version copy in a version-named pack folder (such as my_addon_1.0), while ProjectItem.rename
    // would move the item's version-free path, so neither the move nor the plan would be of its real file.
    if (blockItem.hasVersionSliceCustomVariants()) {
      throw new Error(
        `Can't rename '${blockItem.name}' because it's in a pack folder for a specific Minecraft version. ` +
          `Rename its file there instead.`
      );
    }

    const newFileName = (normalizedName + "." + file.type).toLowerCase();

    // Compared without case: on a file system that ignores case, saving would overwrite the other file. Checked again
    // in apply, since a file can be added while the plan is made.
    const checkFileName = () => {
      for (const sibling of [...Object.values(file.parentFolder.files), ...Object.values(file.parentFolder.folders)]) {
        if (sibling && sibling !== file && sibling.name.toLowerCase() === newFileName) {
          throw new Error(`Can't rename the block to '${normalizedName}' because '${sibling.name}' already exists.`);
        }
      }
    };

    checkFileName();

    const project = blockItem.project;
    const itemsAtStart = new Set(project.items);
    const snapshots = new Map<IFile, unknown>();

    if (!file.isContentLoaded) {
      await file.loadContent();
    }

    snapshots.set(file, file.content);

    // The rename changes one copy of the block's file, so a block with others (from New Variant, or for another
    // Minecraft version) would end up with two identifiers.
    if (BlockTypeRenamer._hasOtherCopies(blockItem)) {
      throw new Error(
        `Can't rename '${blockItem.name}' because it has other copies, such as variants for other Minecraft ` +
          `versions, and only one would be renamed. Remove the other copies first, or rename each one yourself.`
      );
    }

    const blockType = await BlockTypeDefinition.ensureOnFile(file, undefined, true);

    // Form editors change a definition's model before they write its file, so each model the checks read is also
    // remembered as it was first read, for apply to compare.
    const modelSnapshots: { model: () => unknown; data: unknown; json: string }[] = [];
    const rememberModel = (model: () => unknown) =>
      modelSnapshots.push({ model, data: model(), json: JSON.stringify(model()) });

    if (blockType) {
      rememberModel(() => blockType.data);
    }

    const identifier = BlockTypeRenamer._getIdentifier(blockType);
    const idMatch = identifier !== undefined ? BLOCK_ID_PATTERN.exec(identifier) : null;

    if (!blockType || !blockType.data || !idMatch) {
      return { ...noChanges, apply: () => (checkFileName(), []) };
    }

    const oldId = idMatch[0];
    const oldName = idMatch[2];
    const newId = idMatch[1] + ":" + normalizedName;

    if (newId === oldId) {
      return noChanges;
    }

    const packageRoot = ProjectItemUtilities.getPackageRootPath(blockItem);
    const inPackage = (item: ProjectItem) => ProjectItemUtilities.getPackageRootPath(item) === packageRoot;
    // Other blocks' files that aren't valid JSON, whose textures can't be checked.
    const unreadableBlocks: IFile[] = [];
    const otherBlocks = await BlockTypeRenamer._getOtherBlocks(blockItem, inPackage, snapshots, unreadableBlocks);

    for (const other of otherBlocks) {
      rememberModel(() => other.data);
    }

    const otherBlockCopies = await BlockTypeRenamer._getOtherBlockCopies(
      blockItem,
      inPackage,
      snapshots,
      unreadableBlocks
    );
    const otherIds = otherBlocks.map((other) => BlockTypeRenamer._getIdentifier(other));

    if (otherIds.includes(newId)) {
      throw new Error(`Can't rename the block to '${normalizedName}' because another block already uses '${newId}'.`);
    }

    // Its catalog entry and translation would be another block's too.
    if (otherIds.includes(oldId)) {
      throw new Error(`Can't rename '${blockItem.name}' because another block also uses '${oldId}'.`);
    }

    const loadJson = async (itemType: ProjectItemType, mentions: string[]) =>
      BlockTypeRenamer._loadJsonFiles(blockItem, itemType, inPackage, snapshots, mentions);

    const rename: IRename = {
      blockType,
      oldId,
      newId,
      oldName,
      newName: normalizedName,
      displayName: newName,
      catalogs: await loadJson(ProjectItemType.blocksCatalogResourceJson, [oldId, newId, oldName]),
      terrainCatalogs: await loadJson(ProjectItemType.terrainTextureCatalogResourceJson, [oldName]),
      flipbooks: await loadJson(ProjectItemType.flipbookTexturesJson, [oldName]),
      langFiles: await BlockTypeRenamer._loadFiles(
        blockItem,
        (item) => item.itemType === ProjectItemType.lang,
        inPackage,
        snapshots,
        [`tile.${oldId}.name`, `tile.${newId}.name`]
      ),
      textureRenames: new Map(),
    };

    for (const { json } of [...rename.catalogs, ...rename.terrainCatalogs, ...rename.flipbooks]) {
      rememberModel(() => json);
    }

    await BlockTypeRenamer._checkCatalogEntries(rename, blockItem.name);

    // Every other JSON file in the package's packs, behavior or resource (a UI file can show the block's translation,
    // for example), except the catalogs the rename rewrites itself.
    const rewrittenTypes = new Set([
      ProjectItemType.blocksCatalogResourceJson,
      ProjectItemType.terrainTextureCatalogResourceJson,
      ProjectItemType.flipbookTexturesJson,
    ]);
    const otherJsonFiles = await BlockTypeRenamer._loadFiles(
      blockItem,
      (item) =>
        !rewrittenTypes.has(item.itemType) &&
        (item.projectPath ?? item.name).toLowerCase().endsWith(".json") &&
        !BlockTypeRenamer._isOutsidePacks(item),
      inPackage,
      snapshots,
      [oldId, newId]
    );

    BlockTypeRenamer._checkOwnDefinition(rename, blockItem.name);
    BlockTypeRenamer._checkOtherUses(rename, otherJsonFiles, blockItem.name);

    // A texture catalog's other copies, such as a subpack's, can use the new names for other images.
    const catalogHasCopies = project.items.some(
      (item) =>
        (item.itemType === ProjectItemType.terrainTextureCatalogResourceJson ||
          item.itemType === ProjectItemType.flipbookTexturesJson) &&
        inPackage(item) &&
        BlockTypeRenamer._hasOtherCopies(item)
    );

    if (unreadableBlocks.length > 0) {
      Log.debug(
        `Kept the block's texture names because other blocks' files aren't valid JSON, so whether they use the ` +
          `textures can't be checked: ${unreadableBlocks.map((f) => f.storageRelativePath).join(", ")}.`
      );
    } else if (catalogHasCopies) {
      Log.debug("Kept the block's texture names because a texture catalog has other copies, such as for a subpack.");
    } else {
      rename.textureRenames = await BlockTypeRenamer._getTextureRenames(rename, [
        ...otherBlocks.map((other) => other.data),
        ...otherBlockCopies,
      ]);
    }

    // comment-json doesn't parse a __proto__ key back as a property, so rewriting a file with one would drop it.
    for (const jsonFile of [
      file,
      ...[...rename.catalogs, ...rename.terrainCatalogs, ...rename.flipbooks].map((f) => f.file),
    ]) {
      if (BlockTypeRenamer._hasUnsafeKey(jsonFile)) {
        throw new Error(`Can't rename '${blockItem.name}' because '${jsonFile.name}' has a '${UNSAFE_KEY}' key.`);
      }
    }

    // The checks above read these files across several awaits, so an edit to one, or a new file, in the meantime
    // would make them out of date. apply checks, then changes everything, with no await in between.
    const isCurrent = () =>
      project.items.length === itemsAtStart.size &&
      project.items.every((item) => itemsAtStart.has(item)) &&
      Array.from(snapshots).every(([snapshotFile, content]) => snapshotFile.content === content) &&
      modelSnapshots.every(({ model, data, json }) => model() === data && JSON.stringify(data) === json);

    return {
      fileBaseName: normalizedName,
      newId,
      apply: () => {
        if (!isCurrent()) {
          throw new Error(
            `Couldn't rename '${blockItem.name}' because the project changed while it was being renamed. Try again.`
          );
        }

        checkFileName();

        return BlockTypeRenamer._apply(rename);
      },
    };
  }

  /**
   * Refuses a rename that can't update the block's blocks.json entries or translations without losing something: a
   * blocks.json entry or a translation that already has the new identifier (it would be replaced), or a blocks.json
   * entry keyed by the block's name alone (the game reads that as a vanilla block's entry, so whether it's this
   * block's can't be told, unless the name is a vanilla block's, when it's that block's override).
   */
  private static async _checkCatalogEntries(rename: IRename, blockName: string) {
    const newKey = `tile.${rename.newId}.name`;

    for (const langFile of rename.langFiles) {
      const content = langFile.content;

      if (typeof content === "string" && content.split(/\r?\n/).some((line) => Lang.getLineKey(line) === newKey)) {
        throw new Error(
          `Can't rename the block to '${rename.newName}' because '${langFile.storageRelativePath}' already has a ` +
            `translation for '${newKey}'. Remove it first.`
        );
      }
    }

    for (const { file, json } of rename.catalogs) {
      const has = (key: string) => Object.prototype.hasOwnProperty.call(json, key);

      if (has(rename.newId)) {
        throw new Error(
          `Can't rename the block to '${rename.newName}' because '${file.storageRelativePath}' already has an entry ` +
            `for '${rename.newId}'. Remove it first.`
        );
      }

      if (
        !has(rename.oldId) &&
        has(rename.oldName) &&
        !(await BlockTypeRenamer._getVanillaBlocks())?.has(rename.oldName)
      ) {
        throw new Error(
          `Can't rename '${blockName}' because '${file.name}' has an entry named '${rename.oldName}' without a ` +
            `namespace, so it can't tell whether the entry is this block's. If it is, change it to '${rename.oldId}' first.`
        );
      }
    }
  }

  /**
   * Refuses a rename when the block's own definition names its identifier anywhere but description.identifier and
   * its textures (which the texture renames handle), such as in a placement filter, a command, or an event (which
   * may or may not mean the block), or already shows the new translation key.
   */
  private static _checkOwnDefinition(rename: IRename, blockName: string) {
    const { blockType, oldId, newId } = rename;
    const namesOldId = namesId(oldId);

    // A custom component's parameters belong to its script, so the rename can't change the identifier, or the
    // translation key, there.
    BlockTypeRenamer._forEachComponent(blockType.data, (componentId, component) => {
      if (!componentId.startsWith("minecraft:")) {
        const check = (text: string) => {
          if (namesOldId(text)) {
            throw new Error(
              `Can't rename '${blockName}' because its custom component '${componentId}' uses '${text}'. ` +
                `Change that first.`
            );
          }
        };

        BlockTypeRenamer._forEachString(component, check);
        BlockTypeRenamer._forEachKey(component, check);
      }
    });

    BlockTypeRenamer._forEachString(blockType.data, (text, key, parentKey) => {
      const isOwnName = (key === "identifier" && parentKey === "description") || key === "texture";

      if (!isOwnName && text !== `tile.${oldId}.name` && namesOldId(text)) {
        throw new Error(
          `Can't rename '${blockName}' because its definition uses '${oldId}' somewhere other than its identifier. ` +
            `Change that first.`
        );
      }

      if (text.includes(`tile.${newId}.name`)) {
        throw new Error(
          `Can't rename the block to '${rename.newName}' because it already uses the translation ` +
            `'tile.${newId}.name'.`
        );
      }
    });
  }

  /**
   * Refuses a rename when another JSON file in the package names the block's identifier, or its translation key, in
   * a value, alone or inside text such as a command (listing them), an item already has the new identifier, a file already uses the new translation
   * key, or a file that could do any of these can't be checked: it isn't valid JSON. A file is parsed when its text
   * has the old or new identifier, or an escape that could spell one (JSON can spell "a" as "\u0061").
   */
  private static _checkOtherUses(rename: IRename, otherJsonFiles: IFile[], blockName: string) {
    const { oldId, newId } = rename;
    const newKey = `tile.${newId}.name`;
    const namesOldId = namesId(oldId);
    const names = [oldId, newId].map((id) => JSON.stringify(id).slice(1, -1));
    const usingFiles: string[] = [];

    for (const file of otherJsonFiles) {
      const content = file.content;

      if (typeof content !== "string" || !(names.some((name) => content.includes(name)) || content.includes("\\u"))) {
        continue;
      }

      let json: unknown;

      try {
        json = JSON.parse(Utilities.fixJsonContent(content));
      } catch {
        throw new Error(
          `Can't rename '${blockName}' because '${file.storageRelativePath}' may use '${oldId}' or '${newId}' but ` +
            `isn't valid JSON. Fix that file first.`
        );
      }

      const item = BlockTypeRenamer._isJsonObject(json) ? json["minecraft:item"] : undefined;

      if (
        BlockTypeRenamer._isJsonObject(item) &&
        BlockTypeRenamer._isJsonObject(item.description) &&
        item.description.identifier === newId
      ) {
        throw new Error(`Can't rename the block to '${rename.newName}' because an item already uses '${newId}'.`);
      }

      let usesBlock = false;
      const check = (text: string) => {
        if (text.includes(newKey)) {
          throw new Error(
            `Can't rename the block to '${rename.newName}' because '${file.storageRelativePath}' already uses the ` +
              `translation '${newKey}'.`
          );
        }

        // Also inside text, such as a command or a qualified identifier. The translation key has it in it too.
        usesBlock = usesBlock || namesOldId(text);
      };

      // Keys too: an attachable, for example, names the items it's for as keys.
      BlockTypeRenamer._forEachString(json, check);
      BlockTypeRenamer._forEachKey(json, check);

      if (usesBlock) {
        usingFiles.push(file.storageRelativePath);
      }
    }

    if (usingFiles.length > 0) {
      throw new Error(
        `Can't rename '${blockName}' because other files use '${oldId}': ${usingFiles.join(", ")}. ` +
          `Update or remove those uses first, rename the block, then point them at '${newId}'.`
      );
    }
  }

  /** Makes the plan's changes and returns the files it changed. */
  private static _apply(rename: IRename): IFile[] {
    const { blockType, oldId, newId, textureRenames } = rename;
    const changedFiles: IFile[] = [];
    const write = (file: IFile, json: object | undefined) => {
      if (json && file.setObjectContentIfSemanticallyDifferent(json)) {
        StorageUtilities.invalidateParsedContent(file);
        changedFiles.push(file);
      }
    };

    BlockTypeRenamer._replaceStrings(blockType.data, undefined, (text) =>
      text === `tile.${oldId}.name` ? `tile.${newId}.name` : text
    );
    // A display name written in the definition that's just the old name written out follows the name too.
    const renameDisplayName = (text: string) =>
      MinecraftUtilities.isDisplayNameFromName(text, rename.oldName)
        ? MinecraftUtilities.getDisplayNameFromName(rename.displayName)
        : text;

    BlockTypeRenamer._forEachComponent(blockType.data, (componentId, component, components) => {
      if (componentId === "minecraft:display_name") {
        if (typeof component === "string") {
          components[componentId] = renameDisplayName(component);
        } else if (BlockTypeRenamer._isJsonObject(component) && typeof component.value === "string") {
          component.value = renameDisplayName(component.value);
        }
      }

      if (componentId.startsWith("minecraft:")) {
        BlockTypeRenamer._replaceStrings(component, undefined, (text, key) =>
          key === "texture" ? (textureRenames.get(text) ?? text) : text
        );
      }
    });
    blockType.id = newId;

    if (blockType.persist() && blockType.behaviorPackFile) {
      changedFiles.push(blockType.behaviorPackFile);
    }

    for (const { file } of rename.catalogs) {
      const json = BlockTypeRenamer._getCurrentJson(file);
      const entry = json?.[oldId];

      if (json && BlockTypeRenamer._isJsonObject(entry)) {
        BlockTypeRenamer._renameCatalogTextureRefs(entry, textureRenames);
        BlockTypeRenamer._renameKey(json, oldId, newId);
        write(file, json);
      }
    }

    if (textureRenames.size > 0) {
      for (const { file } of rename.terrainCatalogs) {
        const json = BlockTypeRenamer._getCurrentJson(file);
        const textureData = json?.texture_data;

        if (BlockTypeRenamer._isJsonObject(textureData)) {
          for (const [oldTexture, newTexture] of textureRenames) {
            BlockTypeRenamer._renameKey(textureData, oldTexture, newTexture);
          }

          write(file, json);
        }
      }

      for (const { file } of rename.flipbooks) {
        const json = BlockTypeRenamer._getCurrentJson(file);

        if (Array.isArray(json)) {
          for (const animation of json) {
            const atlasTile = BlockTypeRenamer._isJsonObject(animation) ? animation.atlas_tile : undefined;

            if (typeof atlasTile === "string" && textureRenames.has(atlasTile)) {
              (animation as JsonObject).atlas_tile = textureRenames.get(atlasTile);
            }
          }

          write(file, json);
        }
      }
    }

    for (const langFile of rename.langFiles) {
      if (typeof langFile.content === "string") {
        const content = BlockTypeRenamer._renameTranslation(langFile.content, rename);

        if (content !== langFile.content) {
          langFile.setContent(content);
          StorageUtilities.invalidateParsedContent(langFile);
          changedFiles.push(langFile);
        }
      }
    }

    return changedFiles;
  }

  /** A file's JSON as it is now, with its comments: the same parse the plan used unless the file has changed. */
  private static _getCurrentJson(file: IFile): JsonObject | undefined {
    const json = StorageUtilities.getJsonObjectWithComments(file);

    return json && typeof json === "object" ? json : undefined;
  }

  /** The texture renames: old texture name to new, for the textures named after the block that are safe to rename. */
  private static async _getTextureRenames(rename: IRename, otherBlocks: unknown[]) {
    const ownTextures = new Set<string>();
    const otherTextures = new Set<string>();
    const definedTextures = new Set<string>();

    // A custom component's parameters belong to its script, which may use a texture name in them (as a value, a
    // key, or a word in text), so a name there counts as another use.
    const customStrings = new Set<string>();

    BlockTypeRenamer._collectTextureRefs(rename.blockType.data, ownTextures, customStrings);

    for (const other of otherBlocks) {
      BlockTypeRenamer._collectTextureRefs(other, otherTextures, customStrings);
    }

    const isInCustomComponent = (texture: string) => {
      const namesTexture = MinecraftUtilities.getNameMatcher(texture);

      return Array.from(customStrings).some(namesTexture);
    };

    for (const catalog of rename.catalogs) {
      for (const [key, entry] of Object.entries(catalog.json)) {
        if (BlockTypeRenamer._isJsonObject(entry)) {
          BlockTypeRenamer._collectCatalogTextureRefs(entry, key === rename.oldId ? ownTextures : otherTextures);
        }
      }
    }

    for (const terrainCatalog of rename.terrainCatalogs) {
      if (BlockTypeRenamer._isJsonObject(terrainCatalog.json.texture_data)) {
        Object.keys(terrainCatalog.json.texture_data).forEach((texture) => definedTextures.add(texture));
      }
    }

    // A flipbook animates the texture it names, so a new name one already animates is taken.
    const animatedTextures = new Set<string>();

    for (const flipbook of rename.flipbooks) {
      if (Array.isArray(flipbook.json)) {
        for (const animation of flipbook.json) {
          if (BlockTypeRenamer._isJsonObject(animation) && typeof animation.atlas_tile === "string") {
            animatedTextures.add(animation.atlas_tile);
          }
        }
      }
    }

    const renames = new Map<string, string>();
    const candidates: [string, string][] = [];

    for (const texture of ownTextures) {
      for (const [oldPrefix, newPrefix] of [
        [rename.oldId, rename.newId],
        [rename.oldName, rename.newName],
      ]) {
        if (texture === oldPrefix || texture.startsWith(oldPrefix + "_")) {
          const newTexture = newPrefix + texture.substring(oldPrefix.length);

          if (
            newTexture !== UNSAFE_KEY &&
            definedTextures.has(texture) &&
            !otherTextures.has(texture) &&
            !definedTextures.has(newTexture) &&
            !animatedTextures.has(newTexture) &&
            !otherTextures.has(newTexture) &&
            !isInCustomComponent(texture) &&
            !isInCustomComponent(newTexture)
          ) {
            candidates.push([texture, newTexture]);
          }

          break;
        }
      }
    }

    if (candidates.length === 0) {
      return renames;
    }

    const vanillaTextures = await BlockTypeRenamer._getVanillaTextures();

    if (!vanillaTextures) {
      Log.debug("Kept the block's texture names because the vanilla textures couldn't be loaded to check them.");
      return renames;
    }

    for (const [texture, newTexture] of candidates) {
      if (!vanillaTextures.has(texture) && !vanillaTextures.has(newTexture)) {
        renames.set(texture, newTexture);
      }
    }

    return renames;
  }

  /**
   * The texture names the release and preview vanilla resource packs define, or undefined when either can't be
   * loaded. Kept once loaded.
   */
  private static async _getVanillaTextures(): Promise<Set<string> | undefined> {
    return (
      BlockTypeRenamer._vanillaTextures ??
      BlockTypeRenamer._withLoadTimeout(() => BlockTypeRenamer._loadVanillaTextures(), "terrain textures")
    );
  }

  /**
   * What `load` returns, or undefined when it takes longer than _vanillaLoadTimeoutMs, so a stalled download doesn't
   * hold up a rename (which then keeps what it can't check). The load carries on, and keeps its result once it has
   * one; until it finishes, later calls for the same `what` don't wait for it again.
   */
  private static async _withLoadTimeout<T>(load: () => Promise<T | undefined>, what: string): Promise<T | undefined> {
    if (BlockTypeRenamer._stalledLoads.has(what)) {
      return undefined;
    }

    const loading = load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        Log.debug(`Went ahead without the vanilla ${what}, which took too long to load.`);
        BlockTypeRenamer._stalledLoads.add(what);
        loading.finally(() => BlockTypeRenamer._stalledLoads.delete(what)).catch(() => {});
        resolve(undefined);
      }, BlockTypeRenamer._vanillaLoadTimeoutMs);
    });

    try {
      return await Promise.race([loading, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private static async _loadVanillaTextures(): Promise<Set<string> | undefined> {
    try {
      const releaseFile = await (
        await Database.getReleaseVanillaResourcePackFolder()
      )?.getFileFromRelativePath("/textures/terrain_texture.json");
      const previewFile = await Database.getPreviewVanillaFile("/resource_pack/textures/terrain_texture.json");
      const textures = new Set<string>();

      for (const terrainFile of [releaseFile, previewFile]) {
        if (!terrainFile) {
          return undefined;
        }

        if (!terrainFile.isContentLoaded) {
          await terrainFile.loadContent();
        }

        const textureData = StorageUtilities.getJsonObject(terrainFile)?.texture_data;

        if (!BlockTypeRenamer._isJsonObject(textureData)) {
          return undefined;
        }

        Object.keys(textureData).forEach((texture) => textures.add(texture));
      }

      BlockTypeRenamer._vanillaTextures = textures;

      return textures;
    } catch (e: unknown) {
      Log.debug("Couldn't load the vanilla terrain textures: " + (e instanceof Error ? e.message : String(e)));
      return undefined;
    }
  }

  /** The names of the vanilla resource pack's blocks.json entries, or undefined when it can't be loaded. Kept once loaded. */
  private static async _getVanillaBlocks(): Promise<Set<string> | undefined> {
    return (
      BlockTypeRenamer._vanillaBlocks ??
      BlockTypeRenamer._withLoadTimeout(() => BlockTypeRenamer._loadVanillaBlocks(), "blocks.json")
    );
  }

  private static async _loadVanillaBlocks(): Promise<Set<string> | undefined> {
    if (!BlockTypeRenamer._vanillaBlocks) {
      try {
        const file = await (
          await Database.getReleaseVanillaResourcePackFolder()
        )?.getFileFromRelativePath("/blocks.json");

        if (file && !file.isContentLoaded) {
          await file.loadContent();
        }

        const json = file ? StorageUtilities.getJsonObject(file) : undefined;

        if (BlockTypeRenamer._isJsonObject(json)) {
          BlockTypeRenamer._vanillaBlocks = new Set(Object.keys(json));
        }
      } catch (e: unknown) {
        Log.debug("Couldn't load the vanilla blocks.json: " + (e instanceof Error ? e.message : String(e)));
      }
    }

    return BlockTypeRenamer._vanillaBlocks;
  }

  /**
   * Whether the item has more than one real copy of its file: subpack overlays, or copies for more than one
   * Minecraft version (from version-named pack folders such as my_addon_1.0 and my_addon_1.1). The renamer reads and
   * edits only one of them. An item whose only file is in a version-named folder has a placeholder default copy
   * without content, which doesn't count.
   */
  private static _hasOtherCopies(item: ProjectItem) {
    if (!item.hasCustomVariants()) {
      return false;
    }

    const paths = new Set<string>();

    for (const variant of item.getVariantList()) {
      if (variant.label !== "") {
        if (variant.projectPath) {
          paths.add(variant.projectPath);
        }
      } else if (item.projectPath && typeof item.defaultFile?.content === "string") {
        paths.add(item.projectPath);
      }
    }

    return paths.size > 1;
  }

  /**
   * Whether the item has other copies (see _hasOtherCopies) and any of them, not only the one the renamer reads, has
   * one of `mentions` in its text, or an escape that could spell one. Each copy read goes into `snapshots`.
   */
  private static async _otherCopiesMention(item: ProjectItem, mentions: string[], snapshots: Map<IFile, unknown>) {
    if (!BlockTypeRenamer._hasOtherCopies(item)) {
      return false;
    }

    const copies = [item.defaultFile];

    for (const variant of item.getVariantList()) {
      if (variant.label !== "") {
        copies.push(await variant.ensureAndLoadFileStorage());
      }
    }

    return copies.some((copy) => {
      const content = copy?.content;

      if (copy && !snapshots.has(copy)) {
        snapshots.set(copy, content);
      }

      return typeof content === "string" && (content.includes("\\u") || mentions.some((m) => content.includes(m)));
    });
  }

  /** Whether a JSON file has a __proto__ key, which comment-json can't parse back. Unparsable text counts if it has one. */
  private static _hasUnsafeKey(file: IFile) {
    const content = file.content;

    if (typeof content !== "string") {
      return false;
    }

    let found = false;
    const visit = (value: unknown) => {
      if (Array.isArray(value)) {
        value.forEach(visit);
      } else if (BlockTypeRenamer._isJsonObject(value)) {
        for (const [key, child] of Object.entries(value)) {
          found = found || key === UNSAFE_KEY;
          visit(child);
        }
      }
    };

    try {
      // Plain JSON.parse keeps a __proto__ key as a property, and decodes one spelled with escapes.
      visit(JSON.parse(Utilities.fixJsonContent(content)));
    } catch {
      return /__proto__|\\u/.test(content);
    }

    return found;
  }

  /**
   * Adds the terrain textures a block definition (its minecraft:block object) names in its built-in components'
   * "texture" properties, such as material_instances', to `textures`, and every string and key in its custom
   * components' parameters to `customStrings`. Permutations' components count too.
   */
  private static _collectTextureRefs(blockData: unknown, textures: Set<string>, customStrings: Set<string>) {
    BlockTypeRenamer._forEachComponent(blockData, (componentId, component) => {
      if (!componentId.startsWith("minecraft:")) {
        BlockTypeRenamer._forEachString(component, (text) => customStrings.add(text));
        BlockTypeRenamer._forEachKey(component, (key) => customStrings.add(key));
      } else {
        BlockTypeRenamer._forEachString(component, (text, key) => key === "texture" && textures.add(text));
      }
    });
  }

  /**
   * Calls `visit` for each component of a block definition (its minecraft:block object) and its permutations, with
   * the components object that holds it.
   */
  private static _forEachComponent(
    blockData: unknown,
    visit: (componentId: string, component: unknown, components: JsonObject) => void
  ) {
    const visitComponents = (components: unknown) => {
      if (BlockTypeRenamer._isJsonObject(components)) {
        for (const [componentId, component] of Object.entries(components)) {
          visit(componentId, component, components);
        }
      }
    };

    if (!BlockTypeRenamer._isJsonObject(blockData)) {
      return;
    }

    visitComponents(blockData.components);

    if (Array.isArray(blockData.permutations)) {
      for (const permutation of blockData.permutations) {
        if (BlockTypeRenamer._isJsonObject(permutation)) {
          visitComponents(permutation.components);
        }
      }
    }
  }

  /** Adds the terrain textures a blocks.json entry names, in textures and carried_textures. */
  private static _collectCatalogTextureRefs(entry: JsonObject, textures: Set<string>) {
    for (const key of ["textures", "carried_textures"]) {
      const value = entry[key];

      if (typeof value === "string") {
        textures.add(value);
      } else if (BlockTypeRenamer._isJsonObject(value)) {
        Object.values(value).forEach((face) => typeof face === "string" && textures.add(face));
      }
    }
  }

  private static _renameCatalogTextureRefs(entry: JsonObject, renames: Map<string, string>) {
    for (const key of ["textures", "carried_textures"]) {
      const value = entry[key];

      if (typeof value === "string" && renames.has(value)) {
        entry[key] = renames.get(value);
      } else if (BlockTypeRenamer._isJsonObject(value)) {
        for (const [face, texture] of Object.entries(value)) {
          if (typeof texture === "string" && renames.has(texture)) {
            value[face] = renames.get(texture);
          }
        }
      }
    }
  }

  /**
   * Renames the block's translation key in a .lang file's content, keeping each line's ending. A display name that's
   * just the old name written out becomes the new name written out. (The plan refuses when a line already has the
   * new key.)
   */
  private static _renameTranslation(content: string, rename: IRename) {
    const oldKey = `tile.${rename.oldId}.name`;
    const newKey = `tile.${rename.newId}.name`;
    const parts = content.split(/(\r?\n)/);

    if (!parts.some((part) => Lang.getLineKey(part) === oldKey)) {
      return content;
    }

    for (let i = 0; i < parts.length; i += 2) {
      if (Lang.getLineKey(parts[i]) === oldKey) {
        const equalsIndex = parts[i].indexOf("=");
        // [\s\S], not ., so a comment with a Unicode line separator in it still matches.
        const valueMatch = /^([^\t#]*)([\s\S]*)$/.exec(parts[i].substring(equalsIndex + 1)) as RegExpExecArray;
        const value = MinecraftUtilities.isDisplayNameFromName(valueMatch[1], rename.oldName)
          ? MinecraftUtilities.getDisplayNameFromName(rename.displayName) + (/\s*$/.exec(valueMatch[1])?.[0] ?? "")
          : valueMatch[1];

        parts[i] = parts[i].substring(0, equalsIndex).replace(oldKey, newKey) + "=" + value + valueMatch[2];
      }
    }

    return parts.join("");
  }

  /**
   * The definitions of the package's other blocks. Each file goes into `snapshots` before it's read, and one that
   * isn't valid JSON into `unreadable`.
   */
  private static async _getOtherBlocks(
    blockItem: ProjectItem,
    inPackage: (item: ProjectItem) => boolean,
    snapshots: Map<IFile, unknown>,
    unreadable: IFile[]
  ) {
    const blocks: BlockTypeDefinition[] = [];

    for (const item of blockItem.project.getItemsByType(ProjectItemType.blockTypeBehavior)) {
      if (item === blockItem || !inPackage(item)) {
        continue;
      }

      if (!item.isContentLoaded) {
        await item.loadContent();
      }

      const file = item.primaryFile;

      if (!file) {
        continue;
      }

      if (!file.isContentLoaded) {
        await file.loadContent();
      }

      if (!snapshots.has(file)) {
        snapshots.set(file, file.content);
      }

      if (BlockTypeRenamer._isUnreadableJson(file)) {
        unreadable.push(file);
      }

      const blockType = await BlockTypeDefinition.ensureOnFile(file);

      if (blockType) {
        blocks.push(blockType);
      }
    }

    return blocks;
  }

  /**
   * The definitions (minecraft:block objects) of the package's other blocks' other copies (subpack overlays and
   * version copies), which can use textures too. Each copy goes into `snapshots` before it's read, and one that isn't valid JSON into `unreadable`.
   */
  private static async _getOtherBlockCopies(
    blockItem: ProjectItem,
    inPackage: (item: ProjectItem) => boolean,
    snapshots: Map<IFile, unknown>,
    unreadable: IFile[]
  ) {
    const copies: unknown[] = [];

    for (const item of blockItem.project.getItemsByType(ProjectItemType.blockTypeBehavior)) {
      if (item === blockItem || !inPackage(item) || !item.hasCustomVariants()) {
        continue;
      }

      // Every copy, the default one included: the primary file read with the other blocks can be a version copy.
      const files = new Set<IFile>();

      if (item.defaultFile) {
        files.add(item.defaultFile);
      }

      for (const variant of item.getVariantList()) {
        const file = variant.label !== "" ? await variant.ensureAndLoadFileStorage() : undefined;

        if (file) {
          files.add(file);
        }
      }

      for (const file of files) {
        if (!file.isContentLoaded) {
          await file.loadContent();
        }

        if (typeof file.content === "string") {
          if (!snapshots.has(file)) {
            snapshots.set(file, file.content);
          }

          if (BlockTypeRenamer._isUnreadableJson(file)) {
            unreadable.push(file);
          }

          const json: unknown = StorageUtilities.getJsonObject(file);

          copies.push(BlockTypeRenamer._isJsonObject(json) ? json["minecraft:block"] : undefined);
        }
      }
    }

    return copies;
  }

  /**
   * The loaded files of the package's items that `include` accepts, other than the block's own. Each file's content
   * as first read goes into `snapshots`, so apply can tell whether it changed. Throws when an item that has other
   * copies has one of `mentions` (or an escape) in any of them, because only one copy would be checked or changed.
   */
  private static async _loadFiles(
    blockItem: ProjectItem,
    include: (item: ProjectItem) => boolean,
    inPackage: (item: ProjectItem) => boolean,
    snapshots: Map<IFile, unknown>,
    mentions: string[]
  ) {
    const files: IFile[] = [];

    for (const item of blockItem.project.items) {
      if (item === blockItem || !inPackage(item) || !include(item)) {
        continue;
      }

      if (!item.isContentLoaded) {
        await item.loadContent();
      }

      const file = item.primaryFile;

      if (file) {
        if (!file.isContentLoaded) {
          await file.loadContent();
        }

        if (!snapshots.has(file)) {
          snapshots.set(file, file.content);
        }

        if (await BlockTypeRenamer._otherCopiesMention(item, mentions, snapshots)) {
          throw new Error(
            `Can't rename '${blockItem.name}' because '${item.name}', which may use it, has other copies, such as ` +
              `for a subpack or another Minecraft version, and only one would be checked.`
          );
        }

        files.push(file);
      }
    }

    return files;
  }

  /**
   * The package's files of one item type that parse as JSON objects or arrays, parsed with their comments. Throws
   * when one that doesn't parse could hold one of `mentions`.
   */
  private static async _loadJsonFiles(
    blockItem: ProjectItem,
    itemType: ProjectItemType,
    inPackage: (item: ProjectItem) => boolean,
    snapshots: Map<IFile, unknown>,
    mentions: string[]
  ) {
    const results: IJsonFile[] = [];

    for (const file of await BlockTypeRenamer._loadFiles(
      blockItem,
      (item) => item.itemType === itemType,
      inPackage,
      snapshots,
      mentions
    )) {
      if (!file.name.toLowerCase().endsWith(".json")) {
        continue;
      }

      const json = StorageUtilities.getJsonObjectWithComments(file);
      const content = file.content;

      if (json && typeof json === "object") {
        results.push({ file, json });
      } else if (
        typeof content === "string" &&
        (content.includes("\\u") || mentions.some((m) => content.includes(m)))
      ) {
        throw new Error(
          `Can't rename '${blockItem.name}' because '${file.storageRelativePath}' may use it but isn't valid JSON. ` +
            `Fix that file first.`
        );
      }
    }

    return results;
  }

  /**
   * Calls `visit` for every string value in `value`, with the key it's under and that key's parent's key (undefined
   * in an array). `visit` can throw to stop.
   */
  private static _forEachString(
    value: unknown,
    visit: (text: string, key: string | undefined, parentKey: string | undefined) => void,
    key?: string
  ) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") {
          visit(item, undefined, key);
        } else {
          BlockTypeRenamer._forEachString(item, visit, undefined);
        }
      }
    } else if (BlockTypeRenamer._isJsonObject(value)) {
      for (const [childKey, child] of Object.entries(value)) {
        if (typeof child === "string") {
          visit(child, childKey, key);
        } else {
          BlockTypeRenamer._forEachString(child, visit, childKey);
        }
      }
    }
  }

  /** Calls `visit` for every property name in `value`, at any depth. `visit` can throw to stop. */
  private static _forEachKey(value: unknown, visit: (key: string) => void) {
    if (Array.isArray(value)) {
      value.forEach((item) => BlockTypeRenamer._forEachKey(item, visit));
    } else if (BlockTypeRenamer._isJsonObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        visit(key);
        BlockTypeRenamer._forEachKey(child, visit);
      }
    }
  }

  /**
   * Calls `replace` for every string value in `value`, with the key it's under (undefined in an array), and puts
   * back what it returns when that's different.
   */
  private static _replaceStrings(
    value: unknown,
    key: string | undefined,
    replace: (text: string, key: string | undefined) => string
  ) {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (typeof value[i] === "string") {
          const replaced = replace(value[i], undefined);

          if (replaced !== value[i]) {
            value[i] = replaced;
          }
        } else {
          BlockTypeRenamer._replaceStrings(value[i], undefined, replace);
        }
      }
    } else if (BlockTypeRenamer._isJsonObject(value)) {
      for (const [childKey, child] of Object.entries(value)) {
        if (typeof child === "string") {
          const replaced = replace(child, childKey);

          if (replaced !== child) {
            value[childKey] = replaced;
          }
        } else {
          BlockTypeRenamer._replaceStrings(child, childKey, replace);
        }
      }
    }
  }

  /**
   * Renames a key in place, keeping its position and its comments, so the file's order doesn't change. A key already
   * called `newKey` is replaced, comments and all.
   */
  private static _renameKey(object: JsonObject, oldKey: string, newKey: string) {
    if (!Object.prototype.hasOwnProperty.call(object, oldKey) || oldKey === newKey) {
      return;
    }

    const commented = object as commentJson.CommentJSONValue;

    for (const where of PROPERTY_COMMENT_POSITIONS) {
      commentJson.removeComments(commented, { where, key: newKey });
      commentJson.moveComments(commented, commented, { where, key: oldKey }, { where, key: newKey });
    }

    const entries = Object.entries(object).filter(([key]) => key !== newKey);

    for (const [key] of entries) {
      delete object[key];
    }

    delete object[newKey];

    for (const [key, value] of entries) {
      // defineProperty, so a key such as __proto__ is set as a property rather than changing the prototype.
      Object.defineProperty(object, key === oldKey ? newKey : key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  /**
   * The identifier in a block's loaded definition, or undefined when it has none. Read from the JSON, since the
   * definition keeps the identifier it last had when its description is removed.
   */
  private static _getIdentifier(blockType: BlockTypeDefinition | undefined) {
    const description: unknown = blockType?.data?.description;
    const identifier = BlockTypeRenamer._isJsonObject(description) ? description.identifier : undefined;

    return typeof identifier === "string" ? identifier : undefined;
  }

  /**
   * Whether an item is one of the project's own files rather than part of a pack: it isn't in a folder with a pack
   * manifest, and it's at the top of the project (or archive), like package.json, or in a hidden folder, like
   * .vscode. A file in a pack that has no manifest yet is still in a folder, so it counts as part of a pack.
   */
  private static _isOutsidePacks(item: ProjectItem) {
    if (!item.projectPath || ProjectItemUtilities.getPackFolderPath(item) !== undefined) {
      return false;
    }

    const parts = StorageUtilities.getContainerPathParts(item.projectPath);
    const folders = parts[parts.length - 1]
      .split("/")
      .filter((part) => part.length > 0)
      .slice(0, -1);

    return folders.length === 0 || folders[0].startsWith(".");
  }

  /** Whether a loaded file has text that isn't valid JSON. */
  private static _isUnreadableJson(file: IFile) {
    return (
      typeof file.content === "string" &&
      file.content.trim() !== "" &&
      StorageUtilities.getJsonObject(file) === undefined
    );
  }

  private static _isJsonObject(value: unknown): value is JsonObject {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }
}

interface IJsonFile {
  file: IFile;
  json: JsonObject;
}

/** Everything plan() works out for a rename, which apply() changes. */
interface IRename {
  blockType: BlockTypeDefinition;
  oldId: string;
  newId: string;
  oldName: string;
  newName: string;
  /** The new name as the creator typed it, for the display name. */
  displayName: string;
  catalogs: IJsonFile[];
  terrainCatalogs: IJsonFile[];
  flipbooks: IJsonFile[];
  langFiles: IFile[];
  textureRenames: Map<string, string>;
}
