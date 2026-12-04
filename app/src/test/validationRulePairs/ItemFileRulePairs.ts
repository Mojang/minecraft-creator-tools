// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ItemFileRulePairs — paired E2E coverage for the generic item and file
 * validation rules: UNLINK (unfulfilled links and unused assets), UNKFILE
 * (disallowed file extensions), VALFILE (malformed and empty JSON), and
 * PATHLENGTH (path length, segment count, and casing conventions).
 *
 * UNKJSON:101 and NOBOM:101 keep their original representative pairs in
 * ValidationRuleHarnessPairs.ts; this module covers the remaining rules of
 * the family, plus three more UNKJSON:101 pairs proving that Creator Tools' own
 * working folders (design_packs/ and .mct/) at the root of the project or of
 * an archive aren't reported as unknown JSON, while a same-named folder inside
 * a pack, or at the root of an archive that is itself a pack, still is.
 *
 * UNLINK:323 (a link to an item type that isn't in the pack) has six pairs:
 * a loot table and a recipe that name a block defined in the same pack must
 * stay quiet, because every block also exists as an item with the same
 * identifier; the same loot table and recipe must be flagged when only a
 * packaged copy saved in the project defines the block, since that copy is a
 * separate package; and they must be flagged when another unpacked pack
 * defines the block but their pack doesn't depend on it, while declaring the
 * dependency keeps them quiet. VALFILE:102 has a second pair proving that
 * file-level rules check files inside an .mcaddon of .mcpack files too.
 *
 * File generators only run on files that map to project items, so every
 * fixture file here uses an extension the inference walker classifies
 * (.json, .png, .ogg, .mp3, .lang). VALFILE emits only on failures and is
 * not always-process, so each VALFILE pair carries a second, constant
 * "anchor" file that trips the sibling rule in both fixtures — proving the
 * generator ran — while the file under test differs.
 *
 * Path rules are exercised at their exact boundaries: the shared base holds
 * an at-the-limit path that must stay quiet, and the rejecting fixture adds
 * the one-over path (the single differing file).
 */

import { InfoItemType } from "../../info/IInfoItemData";
import { ProjectInfoSuite } from "../../info/IProjectInfoData";
import { ValidationRuleCoveragePair } from "../ValidationRuleHarness";
import {
  BpRoot,
  RpRoot,
  archiveBytes,
  bpManifest,
  coveragePairFromBase,
  fixtureUuid,
  json,
  minimalBpFiles,
  minimalRpFiles,
  pngBytes,
} from "./PairFixtureBuilders";

// ---------------------------------------------------------------------------
// UNLINK — unfulfilled links (vanilla and in-pack) and unused assets.
// ---------------------------------------------------------------------------

const OrphanTexturePath = `${RpRoot}/textures/harness/harness_orphan.png`;
const ItemTextureJsonPath = `${RpRoot}/textures/item_texture.json`;

const itemTextureJson = (textureData: { [id: string]: { textures: string } }) =>
  json({
    resource_pack_name: "test_rp",
    texture_name: "atlas.items",
    texture_data: textureData,
  });

const unusedTextureBase = {
  ...minimalRpFiles(),
  [OrphanTexturePath]: pngBytes(16, 16),
};

const LootChildPath = `${BpRoot}/loot_tables/harness_child.json`;
const LootParentPath = `${BpRoot}/loot_tables/harness_parent.json`;

const lootTableReferencing = (lootTablePath: string) =>
  json({
    pools: [
      {
        rolls: 1,
        entries: [{ type: "loot_table", name: lootTablePath }],
      },
    ],
  });

const lootTableBase = {
  ...minimalBpFiles(),
  [LootChildPath]: json({ pools: [] }),
};

// A block the pack defines. Every block also exists as an item with the same identifier, so loot
// tables and recipes can name it as an item without any item file.
const HarnessBlockId = "harness:glow_block";
const OwnBlockPath = `${BpRoot}/blocks/harness_glow_block.json`;
const OwnBlockLootPath = `${BpRoot}/loot_tables/blocks/harness_glow_block.json`;
const OwnBlockRecipePath = `${BpRoot}/recipes/harness_glow_lamp.json`;

const ownBlockJson = json({
  format_version: "1.21.40",
  "minecraft:block": {
    description: { identifier: HarnessBlockId },
    components: { "minecraft:loot": "loot_tables/blocks/harness_glow_block.json" },
  },
});

const ownBlockBase = {
  ...minimalBpFiles(),
  [OwnBlockPath]: ownBlockJson,
};

const lootTableDroppingItem = (itemId: string) =>
  json({
    pools: [
      {
        rolls: 1,
        entries: [{ type: "item", name: itemId }],
      },
    ],
  });

const recipeUsingItem = (itemId: string) =>
  json({
    format_version: "1.20.10",
    "minecraft:recipe_shaped": {
      description: { identifier: "harness:glow_lamp" },
      tags: ["crafting_table"],
      pattern: ["#"],
      key: { "#": { item: itemId } },
      result: { item: "minecraft:glowstone" },
    },
  });

// The block plus its own loot table, which drops the block itself.
const ownBlockWithLootBase = {
  ...ownBlockBase,
  [OwnBlockLootPath]: lootTableDroppingItem(HarnessBlockId),
};

// The block on its own, for packs other than the one with the loot table or recipe.
const plainBlockJson = json({
  format_version: "1.21.40",
  "minecraft:block": { description: { identifier: HarnessBlockId }, components: {} },
});

// A packaged copy of the behavior pack saved at the project root, with the block defined in it. It's
// a separate package, so its block doesn't satisfy the unpacked pack's links even though it reuses
// the pack's UUID (ProjectItemUtilities.isAlwaysLoadedWith).
const packagedCopyWithBlock = {
  "test_bp.mcpack": archiveBytes({
    "manifest.json": json(bpManifest()),
    "blocks/harness_glow_block.json": plainBlockJson,
  }),
};

const packagedBlockLootBase = {
  ...minimalBpFiles(),
  ...packagedCopyWithBlock,
  [OwnBlockLootPath]: lootTableDroppingItem(HarnessBlockId),
};

const packagedBlockRecipeBase = {
  ...minimalBpFiles(),
  ...packagedCopyWithBlock,
  [OwnBlockRecipePath]: recipeUsingItem(HarnessBlockId),
};

// A second unpacked behavior pack that defines the block. The test pack can only use it when its
// manifest lists that pack as a dependency: packs that don't depend on each other can be applied
// without each other (ProjectItemUtilities.isAlwaysLoadedWith).
const CorePackUuid = fixtureUuid(0x50);

const corePackWithBlock = {
  "behavior_packs/harness_core_bp/manifest.json": json(
    bpManifest({ name: "Harness Core Pack", headerUuid: CorePackUuid, moduleUuid: fixtureUuid(0x51) })
  ),
  "behavior_packs/harness_core_bp/blocks/harness_glow_block.json": plainBlockJson,
};

const bpManifestDependingOnCorePack = json(bpManifest({ dependencies: [{ uuid: CorePackUuid, version: [1, 0, 0] }] }));

const coreBlockLootBase = {
  ...minimalBpFiles(),
  ...corePackWithBlock,
  [OwnBlockLootPath]: lootTableDroppingItem(HarnessBlockId),
};

const coreBlockRecipeBase = {
  ...minimalBpFiles(),
  ...corePackWithBlock,
  [OwnBlockRecipePath]: recipeUsingItem(HarnessBlockId),
};

// ---------------------------------------------------------------------------
// UNKJSON — Creator Tools keeps its own working files in design_packs/ (editable designs) and .mct/
// (previews and preferences) beside the packs, at the root of the project or of an archive saved in
// it; they're never packaged with the add-on, so they aren't unknown content. A design_packs/ folder
// inside a pack, or beside the manifest of an archive that is itself a pack, ships with the pack, so
// its files are checked.
// ---------------------------------------------------------------------------

const unrecognizedJson = json({ harness_notes: { reviewed: true } });

const creatorToolsFoldersBase = {
  ...minimalBpFiles(),
  "design_packs/harness_model.design.json": unrecognizedJson,
  "design_packs/harness_dp/harness_model.design.json": unrecognizedJson,
  ".mct/mcp/prefs.json": json({ allowImageWrites: true }),
};

const ArchivedBackupPath = "harness_backup.zip";

// The "_bp" in the name lets inference read the archive's root as a behavior pack when it holds a
// manifest.
const ZippedPackPath = "harness_zipped_bp.zip";

// ---------------------------------------------------------------------------
// PATHLENGTH — boundary paths, counted after the pack-root prefix is
// trimmed: "/behavior_packs/" is stripped, so "test_bp/..." is what counts.
// ---------------------------------------------------------------------------

const CountedPackPrefix = "test_bp/";

/** File name whose counted pack path ("test_bp/<name>") has exactly `length` characters. */
const nameOfCountedLength = (length: number) =>
  "harness_length_" + "a".repeat(length - CountedPackPrefix.length - "harness_length_".length - ".json".length) + ".json";

const AtLimitLengthName = nameOfCountedLength(100);
const OverLimitLengthName = nameOfCountedLength(101);

// Nine counted segments (test_bp + seven folders + file) is the last quiet
// boundary; the rejecting fixture adds a tenth via one more folder.
const NineSegmentPath = `${BpRoot}/d01/d02/d03/d04/d05/d06/d07/harness_seg.json`;
const TenSegmentPath = `${BpRoot}/d01/d02/d03/d04/d05/d06/d07/d08/harness_deep.json`;

const markerJson = json({ harness_marker: true });

const pathRuleBase = {
  ...minimalBpFiles(),
  // Exactly at both boundaries: 100 counted characters and 9 counted segments.
  [`${BpRoot}/${AtLimitLengthName}`]: markerJson,
  [NineSegmentPath]: markerJson,
  // Uppercase under texts/ and .lang are supported conventions that must stay quiet.
  [`${BpRoot}/texts/HarnessNotes.lang`]: "harness.title=Harness\n",
};

// ---------------------------------------------------------------------------
// VALFILE — malformed and empty JSON, at the exact two-character boundary.
// ---------------------------------------------------------------------------

const EmptyAnchorPath = `${BpRoot}/data/harness_empty.json`;
const BrokenAnchorPath = `${BpRoot}/data/harness_broken.json`;
const SyntaxTargetPath = `${BpRoot}/data/harness_syntax.json`;
const LengthTargetPath = `${BpRoot}/data/harness_len.json`;

// File-level rules check files inside archives too, including an .mcaddon of .mcpack files.
const ArchivedAddonPath = "harness_addon.mcaddon";
const addonWithArchivedJson = (content: string) =>
  archiveBytes({
    "test_bp.mcpack": archiveBytes({ "manifest.json": json(bpManifest()), "data/harness_archived.json": content }),
  });

export const ItemFileRulePairs: readonly ValidationRuleCoveragePair[] = [
  coveragePairFromBase({
    ruleKey: "UNLINK:191",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: unusedTextureBase,
    accepting: {
      id: "harness-unlink-unused-texture-accept",
      description: "Pack texture referenced from item_texture.json; UNLINK:191 must stay quiet.",
      files: {
        [ItemTextureJsonPath]: itemTextureJson({
          harness_orphan: { textures: "textures/harness/harness_orphan" },
        }),
      },
    },
    rejecting: {
      id: "harness-unlink-unused-texture-reject",
      description: "The same texture with no references anywhere in the pack; UNLINK:191 must flag it.",
      files: {
        [ItemTextureJsonPath]: itemTextureJson({}),
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.warning,
      count: 1,
      projectPath: /harness_orphan\.png$/,
      message: "does not have any items in this pack that are using this",
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNLINK:205",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: lootTableBase,
    accepting: {
      id: "harness-unlink-vanilla-loot-accept",
      description: "Loot table linking to a loot table in the same pack; UNLINK:205 must stay quiet.",
      files: {
        [LootParentPath]: lootTableReferencing("loot_tables/harness_child"),
      },
    },
    rejecting: {
      id: "harness-unlink-vanilla-loot-reject",
      description: "Loot table linking to the vanilla zombie loot table; UNLINK:205 must recommend avoiding it.",
      files: {
        [LootParentPath]: lootTableReferencing("loot_tables/entities/zombie"),
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.recommendation,
      count: 1,
      projectPath: /harness_parent\.json$/,
      message: "avoid if possible",
      data: "loot_tables/entities/zombie",
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNLINK:324",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: lootTableBase,
    accepting: {
      id: "harness-unlink-loot-missing-accept",
      description: "Loot table linking to a loot table present in the pack; UNLINK:324 must stay quiet.",
      files: {
        [LootParentPath]: lootTableReferencing("loot_tables/harness_child"),
      },
    },
    rejecting: {
      id: "harness-unlink-loot-missing-reject",
      description: "Loot table linking to a loot table that exists nowhere; UNLINK:324 must flag the dangling link.",
      files: {
        [LootParentPath]: lootTableReferencing("loot_tables/harness_missing"),
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.warning,
      count: 1,
      projectPath: /harness_parent\.json$/,
      message: "is not found in this pack",
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNLINK:323",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: ownBlockBase,
    accepting: {
      id: "harness-unlink-loot-own-block-accept",
      description: "Block loot table dropping the pack's own block as an item; UNLINK:323 must stay quiet.",
      files: {
        [OwnBlockLootPath]: lootTableDroppingItem(HarnessBlockId),
      },
    },
    rejecting: {
      id: "harness-unlink-loot-own-block-reject",
      description: "The same loot table dropping an item no item file or block defines; UNLINK:323 must flag it.",
      files: {
        [OwnBlockLootPath]: lootTableDroppingItem("harness:missing_item"),
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.warning,
      count: 1,
      projectPath: /loot_tables\/blocks\/harness_glow_block\.json$/,
      message: "Link to item type is not found in this pack",
      data: `/${OwnBlockLootPath} to \`harness:missing_item\``,
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNLINK:323",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: ownBlockWithLootBase,
    accepting: {
      id: "harness-unlink-recipe-own-block-accept",
      description: "Recipe using the pack's own block as an ingredient; UNLINK:323 must stay quiet.",
      files: {
        [OwnBlockRecipePath]: recipeUsingItem(HarnessBlockId),
      },
    },
    rejecting: {
      id: "harness-unlink-recipe-own-block-reject",
      description: "The same recipe using an item no item file or block defines; UNLINK:323 must flag it.",
      files: {
        [OwnBlockRecipePath]: recipeUsingItem("harness:missing_item"),
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.warning,
      count: 1,
      projectPath: /harness_glow_lamp\.json$/,
      message: "Link to item type is not found in this pack",
      data: `/${OwnBlockRecipePath} to \`harness:missing_item\``,
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNLINK:323",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: packagedBlockLootBase,
    accepting: {
      id: "harness-unlink-loot-packaged-block-accept",
      description: "Loot table naming a block defined beside it in the same pack; UNLINK:323 must stay quiet.",
      files: {
        [OwnBlockPath]: ownBlockJson,
      },
    },
    rejecting: {
      id: "harness-unlink-loot-packaged-block-reject",
      description:
        "The same loot table when only a packaged copy saved in the project defines the block; UNLINK:323 must flag it.",
    },
    rejectingExpectation: {
      severity: InfoItemType.warning,
      count: 1,
      projectPath: /test_bp\/loot_tables\/blocks\/harness_glow_block\.json$/,
      message: "Link to item type is not found in this pack",
      data: `/${OwnBlockLootPath} to \`${HarnessBlockId}\``,
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNLINK:323",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: packagedBlockRecipeBase,
    accepting: {
      id: "harness-unlink-recipe-packaged-block-accept",
      description: "Recipe using a block defined beside it in the same pack; UNLINK:323 must stay quiet.",
      files: {
        [OwnBlockPath]: ownBlockJson,
      },
    },
    rejecting: {
      id: "harness-unlink-recipe-packaged-block-reject",
      description:
        "The same recipe when only a packaged copy saved in the project defines the block; UNLINK:323 must flag it.",
    },
    rejectingExpectation: {
      severity: InfoItemType.warning,
      count: 1,
      projectPath: /test_bp\/recipes\/harness_glow_lamp\.json$/,
      message: "Link to item type is not found in this pack",
      data: `/${OwnBlockRecipePath} to \`${HarnessBlockId}\``,
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNLINK:323",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: coreBlockLootBase,
    accepting: {
      id: "harness-unlink-loot-dependency-block-accept",
      description:
        "Loot table naming a block from another behavior pack that its pack depends on; UNLINK:323 must stay quiet.",
      files: {
        [`${BpRoot}/manifest.json`]: bpManifestDependingOnCorePack,
      },
    },
    rejecting: {
      id: "harness-unlink-loot-dependency-block-reject",
      description:
        "The same loot table when its pack doesn't depend on the pack that defines the block; UNLINK:323 must flag it.",
    },
    rejectingExpectation: {
      severity: InfoItemType.warning,
      count: 1,
      projectPath: /test_bp\/loot_tables\/blocks\/harness_glow_block\.json$/,
      message: "Link to item type is not found in this pack",
      data: `/${OwnBlockLootPath} to \`${HarnessBlockId}\``,
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNLINK:323",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: coreBlockRecipeBase,
    accepting: {
      id: "harness-unlink-recipe-dependency-block-accept",
      description:
        "Recipe using a block from another behavior pack that its pack depends on; UNLINK:323 must stay quiet.",
      files: {
        [`${BpRoot}/manifest.json`]: bpManifestDependingOnCorePack,
      },
    },
    rejecting: {
      id: "harness-unlink-recipe-dependency-block-reject",
      description:
        "The same recipe when its pack doesn't depend on the pack that defines the block; UNLINK:323 must flag it.",
    },
    rejectingExpectation: {
      severity: InfoItemType.warning,
      count: 1,
      projectPath: /test_bp\/recipes\/harness_glow_lamp\.json$/,
      message: "Link to item type is not found in this pack",
      data: `/${OwnBlockRecipePath} to \`${HarnessBlockId}\``,
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNKJSON:101",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: creatorToolsFoldersBase,
    accepting: {
      id: "harness-unkjson-creator-tools-folders-accept",
      description:
        "Unrecognized JSON only in Creator Tools' design_packs/ and .mct/ folders at the project root; UNKJSON:101 must stay quiet.",
    },
    rejecting: {
      id: "harness-unkjson-creator-tools-folders-reject",
      description:
        "The same project plus unrecognized JSON in a design_packs/ folder inside the behavior pack, which ships with the pack; UNKJSON:101 must flag only that file.",
      files: {
        [`${BpRoot}/design_packs/harness_notes.json`]: unrecognizedJson,
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      projectPath: /test_bp\/design_packs\/harness_notes\.json$/,
      message: "Unknown JSON file found",
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNKJSON:101",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: minimalBpFiles(),
    accepting: {
      id: "harness-unkjson-archive-creator-tools-folders-accept",
      description:
        "A project backup (.zip) with unrecognized JSON in design_packs/ at its root; UNKJSON:101 must stay quiet.",
      files: {
        [ArchivedBackupPath]: archiveBytes({ "design_packs/harness_model.design.json": unrecognizedJson }),
      },
    },
    rejecting: {
      id: "harness-unkjson-archive-creator-tools-folders-reject",
      description:
        "The same backup with the JSON in a design_packs/ folder inside a behavior pack instead; UNKJSON:101 must flag it.",
      files: {
        [ArchivedBackupPath]: archiveBytes({
          "behavior_packs/test_bp/design_packs/harness_model.design.json": unrecognizedJson,
        }),
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      projectPath: /harness_backup\.zip#\/behavior_packs\/test_bp\/design_packs\/harness_model\.design\.json$/,
      message: "Unknown JSON file found",
    },
  }),

  coveragePairFromBase({
    ruleKey: "UNKJSON:101",
    category: "projectItem",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: minimalBpFiles(),
    accepting: {
      id: "harness-unkjson-packaged-pack-creator-tools-folders-accept",
      description:
        "An archive with unrecognized JSON in design_packs/ at its root and no pack manifest there; UNKJSON:101 must stay quiet.",
      files: {
        [ZippedPackPath]: archiveBytes({ "design_packs/harness_model.design.json": unrecognizedJson }),
      },
    },
    rejecting: {
      id: "harness-unkjson-packaged-pack-creator-tools-folders-reject",
      description:
        "The same archive with a behavior pack manifest at its root, so it's a packaged pack that ships design_packs/ inside it; UNKJSON:101 must flag the JSON.",
      files: {
        [ZippedPackPath]: archiveBytes({
          "manifest.json": json(bpManifest()),
          "design_packs/harness_model.design.json": unrecognizedJson,
        }),
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      projectPath: /harness_zipped_bp\.zip#\/design_packs\/harness_model\.design\.json$/,
      message: "Unknown JSON file found",
    },
  }),

  // UNKFILE:102 has no pair: NodeFolder.load only lists files whose extension
  // passes StorageUtilities.isUsableFile, so a disallowed-extension file never
  // reaches the pipeline on node storage — the rule is reachable only through
  // browser FileSystemStorage folders. Zip containers are no back door either:
  // ZipFolder applies the same isUsableFile filter unless the storage opts
  // into allowAllFiles, which the validation pipeline does not.

  coveragePairFromBase({
    ruleKey: "VALFILE:102",
    category: "file",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: {
      ...minimalBpFiles(),
      [EmptyAnchorPath]: "",
    },
    accepting: {
      id: "harness-valfile-compliant-accept",
      description: "Parseable JSON alongside the empty-file anchor; VALFILE:102 must stay quiet.",
      files: {
        [SyntaxTargetPath]: markerJson,
      },
    },
    rejecting: {
      id: "harness-valfile-compliant-reject",
      description: "The same JSON file truncated mid-object; VALFILE:102 must flag it.",
      files: {
        [SyntaxTargetPath]: '{"harness_marker":',
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      message: "JSON file is not JSON compliant",
    },
  }),

  coveragePairFromBase({
    ruleKey: "VALFILE:102",
    category: "file",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: {
      ...minimalBpFiles(),
      [EmptyAnchorPath]: "",
    },
    accepting: {
      id: "harness-valfile-archived-accept",
      description: "Parseable JSON in a .mcpack inside an .mcaddon; VALFILE:102 must stay quiet.",
      files: {
        [ArchivedAddonPath]: addonWithArchivedJson(markerJson),
      },
    },
    rejecting: {
      id: "harness-valfile-archived-reject",
      description: "The same archived JSON file truncated mid-object; VALFILE:102 must flag it inside the archive.",
      files: {
        [ArchivedAddonPath]: addonWithArchivedJson('{"harness_marker":'),
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      projectPath: /harness_addon\.mcaddon#\/test_bp\.mcpack#\/data\/harness_archived\.json$/,
      message: "JSON file is not JSON compliant",
    },
  }),

  coveragePairFromBase({
    ruleKey: "VALFILE:103",
    category: "file",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: {
      ...minimalBpFiles(),
      [BrokenAnchorPath]: '{"harness_marker":',
    },
    accepting: {
      id: "harness-valfile-empty-accept",
      description: "A two-character JSON file, the exact minimum length; VALFILE:103 must stay quiet.",
      files: {
        [LengthTargetPath]: "{}",
      },
    },
    rejecting: {
      id: "harness-valfile-empty-reject",
      description: "A one-character JSON file, one below the minimum; VALFILE:103 must flag it.",
      files: {
        [LengthTargetPath]: "{",
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      message: "JSON file is empty",
      data: "1 characters",
    },
  }),

  coveragePairFromBase({
    ruleKey: "PATHLENGTH:102",
    category: "file",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: pathRuleBase,
    accepting: {
      id: "harness-pathlength-segments-accept",
      description: "Deepest pack path at exactly nine counted segments; PATHLENGTH:102 must stay quiet.",
    },
    rejecting: {
      id: "harness-pathlength-segments-reject",
      description: "A pack path with a tenth counted segment; PATHLENGTH:102 must flag it.",
      files: {
        [TenSegmentPath]: markerJson,
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      message: "8 or more directory segments",
      data: "test_bp/d01/d02/d03/d04/d05/d06/d07/d08/harness_deep.json",
    },
  }),

  coveragePairFromBase({
    ruleKey: "PATHLENGTH:103",
    category: "file",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: pathRuleBase,
    accepting: {
      id: "harness-pathlength-length-accept",
      description: "Pack path at exactly 100 counted characters; PATHLENGTH:103 must stay quiet.",
    },
    rejecting: {
      id: "harness-pathlength-length-reject",
      description: "Pack path at 101 counted characters; PATHLENGTH:103 must flag it.",
      files: {
        [`${BpRoot}/${OverLimitLengthName}`]: markerJson,
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      message: "more than 100 characters",
      data: CountedPackPrefix + OverLimitLengthName,
    },
  }),

  coveragePairFromBase({
    ruleKey: "PATHLENGTH:104",
    category: "file",
    suite: ProjectInfoSuite.defaultInDevelopment,
    baseFiles: pathRuleBase,
    accepting: {
      id: "harness-pathlength-casing-accept",
      description:
        "All-lowercase pack paths (uppercase only in the exempt texts/.lang location); PATHLENGTH:104 must stay quiet.",
    },
    rejecting: {
      id: "harness-pathlength-casing-reject",
      description: "A pack path with uppercase letters outside the exempt locations; PATHLENGTH:104 must flag it.",
      files: {
        [`${BpRoot}/misc/Harness_Case.json`]: markerJson,
      },
    },
    rejectingExpectation: {
      severity: InfoItemType.recommendation,
      count: 1,
      message: "File path contains non-lowercase letters",
      data: "/misc/Harness_Case.json",
    },
  }),
];
