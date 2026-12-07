// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Renaming a block (the project editor's Rename action and the /rename tool command) must rename the block
 * everywhere its name is used, not just its file: its identifier, its blocks.json entry, the texture
 * entries named after it, and its translation. Entries that belong to other blocks stay as they are.
 */

import { assert, expect } from "chai";
import * as fs from "fs";
import CreatorTools from "../app/CreatorTools";
import Project, { FolderContext, ProjectAutoDeploymentMode } from "../app/Project";
import IFolder from "../storage/IFolder";
import StorageUtilities from "../storage/StorageUtilities";
import TestPaths, { ITestEnvironment } from "./TestPaths";
import { GalleryItemType } from "../app/IGalleryItem";
import IGalleryItem from "../app/IGalleryItem";
import ProjectCreateManager from "../app/ProjectCreateManager";
import ProjectItem from "../app/ProjectItem";
import ProjectItemUtilities from "../app/ProjectItemUtilities";
import { ProjectItemType } from "../app/IProjectItemData";
import { ProjectItemVariantType } from "../app/IProjectItemVariant";
import BlockTypeDefinition from "../minecraft/BlockTypeDefinition";
import BlockTypeRenamer from "../app/BlockTypeRenamer";
import { archiveBytes } from "./validationRulePairs/PairFixtureBuilders";
import HttpStorage from "../storage/HttpStorage";
import Storage from "../storage/Storage";
import Database from "../minecraft/Database";

let creatorTools: CreatorTools | undefined = undefined;
let resultsFolder: IFolder | undefined = undefined;

const RESULT_FOLDER_NAME = "blockTypeRename";

const SIMPLE_CUBE_TEMPLATE: IGalleryItem = {
  title: "Solid Cube Block Starter",
  description: "",
  gitHubOwner: "microsoft",
  gitHubRepoName: "minecraft-samples",
  gitHubFolder: "/starter_blocks",
  thumbnailImage: "",
  id: "basicUnitCubeBlock",
  nameReplacers: ["simple_cube"],
  fileList: [
    "/behavior_packs/starter_blocks/blocks/simple_cube.json",
    "/resource_packs/starter_blocks/blocks.json",
    "/resource_packs/starter_blocks/texts/en_US.lang",
    "/resource_packs/starter_blocks/textures/blocks/simple_cube.png",
    "/resource_packs/starter_blocks/textures/terrain_texture.json",
  ],
  type: GalleryItemType.blockType,
};

(async () => {
  const env: ITestEnvironment = await TestPaths.createTestEnvironment();
  creatorTools = env.creatorTools;
  resultsFolder = env.resultsFolder;
})();

function must<T>(value: T | undefined | null, message: string): T {
  if (value === undefined || value === null) {
    assert.fail(message);
  }

  return value;
}

function openProject(folderName: string, localFolderPath?: string) {
  if (!creatorTools || !resultsFolder) {
    assert.fail("Not properly initialized");
  }

  const project = new Project(creatorTools, folderName, null);
  project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
  project.localFolderPath =
    localFolderPath ?? StorageUtilities.ensureEndsWithDelimiter(resultsFolder.ensureFolder(folderName).fullPath);

  return project;
}

/**
 * A project with the Solid Cube template added as `firstBlock`, plus `otherFiles`, by path with a prefix: bp:
 * and rp: for the behavior and resource packs, or root: for the project's folder.
 */
async function createProject(folderName: string, firstBlock: string, otherFiles: [string, string | Uint8Array][] = []) {
  if (!resultsFolder) {
    assert.fail("Not properly initialized");
  }

  const path = StorageUtilities.ensureEndsWithDelimiter(resultsFolder.fullPath) + folderName;

  if (fs.existsSync(path) && !StorageUtilities.isPathRiskyForDelete(path)) {
    fs.rmSync(path, { recursive: true });
  }

  await resultsFolder.ensureFolder(folderName).ensureExists();

  const project = openProject(folderName);
  project.defaultNamespace = "tho";
  await project.ensureProjectFolder();
  const bpFolder = await project.ensureDefaultBehaviorPackFolder();
  const rpFolder = await project.ensureDefaultResourcePackFolder();

  await ProjectCreateManager.addBlockTypeFromGallery(project, SIMPLE_CUBE_TEMPLATE, firstBlock);

  for (const [path, content] of otherFiles) {
    const [prefix, relativePath] = path.split(":");
    const folder = prefix === "bp" ? bpFolder : prefix === "rp" ? rpFolder : must(project.projectFolder, "folder");
    const file = await folder.ensureFileFromRelativePath(relativePath);
    file.setContent(content);
  }

  await project.save();
  await project.inferProjectItemsFromFiles(true);

  return project;
}

function getBlockItem(project: Project, name: string) {
  return must(
    ProjectItemUtilities.getItemByTypeAndName(project, name, ProjectItemType.blockTypeBehavior),
    `Block '${name}' should be in the project`
  );
}

async function getBlockId(item: ProjectItem) {
  if (!item.isContentLoaded) {
    await item.loadContent();
  }

  return (await BlockTypeDefinition.ensureOnFile(must(item.primaryFile, "block should have a file")))?.id;
}

async function readText(folder: IFolder, path: string) {
  const file = must(await folder.getFileFromRelativePath(path), `Expected '${path}'`);
  await file.loadContent(true);

  return file.content as string;
}

/** Reads the project's packs back from disk, as reopening the project does. */
async function readPacksFromDisk(project: Project) {
  const reopened = openProject(project.name, project.localFolderPath);
  await reopened.inferProjectItemsFromFiles();

  const bp = await reopened.ensureDefaultBehaviorPackFolder();
  const rp = await reopened.ensureDefaultResourcePackFolder();

  return {
    reopened,
    bp,
    rp,
    blockFile: JSON.parse(await readText(bp, "/blocks/moongate.json")),
    terrain: JSON.parse(await readText(rp, "/textures/terrain_texture.json")),
    lang: await readText(rp, "/texts/en_US.lang"),
    oldFileExists: (await bp.getFileFromRelativePath("/blocks/moongat.json")) !== undefined,
  };
}

const LAMP = JSON.stringify({
  format_version: "1.21.60",
  "minecraft:block": {
    description: { identifier: "tho:lamp" },
    components: { "minecraft:material_instances": { "*": { texture: "moongat_shared" } } },
  },
});

describe("block type rename", async () => {
  // A few vanilla texture names instead of the real atlas, so renaming textures doesn't depend on downloading it.
  before(() => {
    BlockTypeRenamer["_vanillaTextures"] = new Set(["stone", "moongat_side"]);
  });

  after(() => {
    BlockTypeRenamer["_vanillaTextures"] = undefined;
  });

  it("reads the vanilla texture names from the release and preview packs, and none without both", async () => {
    const saved = {
      seeded: BlockTypeRenamer["_vanillaTextures"],
      release: Database.releaseVanillaResourcePackFolder,
      preview: Database.previewVanillaFolder,
    };
    const packWithTexture = (folders: string[], texture: string) => {
      const root = new Storage().rootFolder;
      const folder = folders.reduce((parent, name) => parent.ensureFolder(name), root);
      folder.ensureFile("terrain_texture.json").setContent(JSON.stringify({ texture_data: { [texture]: {} } }));

      return root;
    };

    try {
      Database.releaseVanillaResourcePackFolder = packWithTexture(["textures"], "release_only");
      Database.previewVanillaFolder = packWithTexture(["resource_pack", "textures"], "preview_only");

      const textures = must(await BlockTypeRenamer["_loadVanillaTextures"](), "vanilla textures should load");
      expect(Array.from(textures)).to.have.members(["release_only", "preview_only"]);

      Database.previewVanillaFolder = new Storage().rootFolder;
      expect(await BlockTypeRenamer["_loadVanillaTextures"]()).to.equal(undefined);
    } finally {
      BlockTypeRenamer["_vanillaTextures"] = saved.seeded;
      Database.releaseVanillaResourcePackFolder = saved.release;
      Database.previewVanillaFolder = saved.preview;
    }
  });

  it("renames the block's identifier, catalog entry, textures, and translation, and keeps other blocks'", async () => {
    const project = await createProject(RESULT_FOLDER_NAME + "Cascade", "moongat", [
      ["bp:/blocks/lamp.json", LAMP],
      [
        "rp:/blocks.json",
        '{\n  "format_version": "1.21.40",\n  // the gate\n  "tho:moongat": { "textures": "moongat", "sound": "stone" }\n}',
      ],
      ["rp:/textures/flipbook_textures.json", JSON.stringify([{ flipbook_texture: "x", atlas_tile: "moongat" }])],
      // Names that only start with the block's identifier aren't uses of it, and files outside the packs aren't checked.
      ["bp:/loot_tables/blocks/lamp.json", JSON.stringify({ pools: [{ entries: [{ name: "tho:moongat.side" }] }] })],
      ["root:/package.json", JSON.stringify({ name: "moon", description: "Adds tho:moongat" })],
    ]);

    await getBlockItem(project, "moongat").rename("moongate");
    await project.save();

    const { reopened, rp, blockFile, terrain, lang, oldFileExists } = await readPacksFromDisk(project);

    expect(oldFileExists).to.equal(false);
    expect(blockFile["minecraft:block"].description.identifier).to.equal("tho:moongate");
    expect(await getBlockId(getBlockItem(reopened, "moongate"))).to.equal("tho:moongate");

    const blocks = await readText(rp, "/blocks.json");
    expect(blocks).to.match(/\/\/ the gate\s*"tho:moongate"/);
    expect(blocks).not.to.contain('tho:moongat"');
    expect(blocks).to.contain('"textures": "moongate"');

    expect(Object.keys(terrain.texture_data)).to.include("moongate").and.not.include("moongat");
    expect(terrain.texture_data.moongate.textures).to.equal("textures/blocks/moongat");
    expect(JSON.parse(await readText(rp, "/textures/flipbook_textures.json"))[0].atlas_tile).to.equal("moongate");

    expect(lang).to.contain("tile.tho:moongate.name=Moongate");
    expect(lang).not.to.contain("tile.tho:moongat.name");

    expect(await getBlockId(getBlockItem(reopened, "lamp"))).to.equal("tho:lamp");
  });

  it("refuses, listing them, when other files use the block, and changes nothing", async () => {
    const project = await createProject(RESULT_FOLDER_NAME + "Uses", "moongat", [
      ["bp:/loot_tables/blocks/moongat.json", JSON.stringify({ pools: [{ entries: [{ name: "tho:moongat" }] }] })],
      [
        "bp:/items/gate_placer.json",
        JSON.stringify({
          "minecraft:item": {
            description: { identifier: "tho:gate_placer" },
            components: { "minecraft:display_name": { value: "tile.tho:moongat.name" } },
          },
        }),
      ],
      [
        "bp:/dialogue/guide.json",
        JSON.stringify({
          format_version: "1.17.0",
          "minecraft:npc_dialogue": {
            scenes: [{ scene_tag: "guide", on_open_commands: ["/setblock ~ ~ ~ tho:moongat"] }],
          },
        }),
      ],
      ["rp:/ui/hud_screen.json", JSON.stringify({ gate_label: { type: "label", text: "tile.tho:moongat.name" } })],
      // A pack without a manifest yet.
      ["root:/behavior_packs/draft/recipes/gate.json", JSON.stringify({ result: { item: "tho:moongat" } })],
      // The block as a key.
      [
        "rp:/attachables/gate.json",
        JSON.stringify({
          "minecraft:attachable": {
            description: { identifier: "tho:gate_held", item: { "tho:moongat": "query.is_owner_identity" } },
          },
        }),
      ],
    ]);
    const blockItem = getBlockItem(project, "moongat");

    let error: unknown;

    try {
      await blockItem.rename("moongate");
    } catch (e) {
      error = e;
    }

    expect(String(error))
      .to.contain("loot_tables/blocks/moongat.json")
      .and.contain("items/gate_placer.json")
      .and.contain("dialogue/guide.json")
      .and.contain("ui/hud_screen.json")
      .and.contain("draft/recipes/gate.json")
      .and.contain("attachables/gate.json");
    expect(blockItem.name).to.equal("moongat.json");
    expect(await getBlockId(blockItem)).to.equal("tho:moongat");
  });

  it("keeps a texture another block uses and display names the creator wrote, and renames generated ones", async () => {
    const project = await createProject(RESULT_FOLDER_NAME + "Shared", "moongat", [
      ["bp:/blocks/lamp.json", LAMP],
      ["rp:/texts/en_US.lang", "tile.tho:moongat.name=Portal of the Moon\ntile.tho:lamp.name=Lamp\n"],
    ]);
    const rpFolder = await project.ensureDefaultResourcePackFolder();
    const terrainFile = must(await rpFolder.getFileFromRelativePath("/textures/terrain_texture.json"), "terrain");
    await terrainFile.loadContent();
    const terrain = JSON.parse(terrainFile.content as string);
    terrain.texture_data.moongat_shared = { textures: "textures/blocks/moongat" };
    terrainFile.setContent(JSON.stringify(terrain, null, 2));

    const blockItem = getBlockItem(project, "moongat");
    await blockItem.loadContent();
    const blockFile = must(blockItem.primaryFile, "block file");
    const blockJson = JSON.parse(blockFile.content as string);
    blockJson["minecraft:block"].components["minecraft:destruction_particles"] = { texture: "moongat_shared" };
    blockJson["minecraft:block"].components["minecraft:display_name"] = { value: "Moongat" };
    blockJson["minecraft:block"].permutations = [
      { condition: "true", components: { "minecraft:display_name": "Portal of the Moon" } },
    ];
    blockFile.setContent(JSON.stringify(blockJson, null, 2));
    StorageUtilities.invalidateParsedContent(blockFile);
    await project.save();

    await blockItem.rename("moongate");
    await project.save();

    const read = await readPacksFromDisk(project);

    expect(read.blockFile["minecraft:block"].components["minecraft:destruction_particles"].texture).to.equal(
      "moongat_shared"
    );
    expect(Object.keys(read.terrain.texture_data)).to.include.members(["moongate", "moongat_shared"]);
    expect(read.lang).to.contain("tile.tho:moongate.name=Portal of the Moon");
    expect(read.lang).to.contain("tile.tho:lamp.name=Lamp");
    expect(read.blockFile["minecraft:block"].components["minecraft:display_name"]).to.deep.equal({ value: "Moongate" });
    expect(read.blockFile["minecraft:block"].permutations[0].components["minecraft:display_name"]).to.equal(
      "Portal of the Moon"
    );
  });

  const conflicts: { name: string; file: [string, string]; error: string }[] = [
    {
      name: "another block's identifier",
      file: ["bp:/blocks/gate.json", LAMP.replace("tho:lamp", "tho:moongate")],
      error: "another block already uses 'tho:moongate'",
    },
    {
      name: "a blocks.json entry",
      file: [
        "rp:/blocks.json",
        JSON.stringify({ "tho:moongat": { sound: "stone" }, "tho:moongate": { sound: "glass" } }),
      ],
      error: "already has an entry for 'tho:moongate'",
    },
    {
      name: "a translation",
      file: ["rp:/texts/en_US.lang", "tile.tho:moongat.name=Moongat\ntile.tho:moongate.name=Gate of the Moon\n"],
      error: "already has a translation for 'tile.tho:moongate.name'",
    },
  ];

  for (const conflict of conflicts) {
    it(`refuses to take ${conflict.name} for the new identifier, and changes nothing`, async () => {
      const project = await createProject(RESULT_FOLDER_NAME + "Conflict" + conflicts.indexOf(conflict), "moongat", [
        conflict.file,
      ]);
      const blockItem = getBlockItem(project, "moongat");

      let error: unknown;

      try {
        await blockItem.rename("moongate");
      } catch (e) {
        error = e;
      }

      expect(String(error)).to.contain(conflict.error);
      expect(blockItem.name).to.equal("moongat.json");
      expect(await getBlockId(blockItem)).to.equal("tho:moongat");

      const rpFolder = await project.ensureDefaultResourcePackFolder();
      expect(JSON.parse(await readText(rpFolder, "/blocks.json"))["tho:moongat"]).not.to.equal(undefined);
    });
  }

  it("refuses when a custom component uses the block's identifier, and changes nothing", async () => {
    const project = await createProject(RESULT_FOLDER_NAME + "CustomComponent", "moongat");
    const blockItem = getBlockItem(project, "moongat");
    await blockItem.loadContent();
    const blockFile = must(blockItem.primaryFile, "block file");
    const blockJson = JSON.parse(blockFile.content as string);
    blockJson["minecraft:block"].components["tho:announce"] = { messages: { "tho:moongat": "Welcome" } };
    blockFile.setContent(JSON.stringify(blockJson, null, 2));

    let error: unknown;

    try {
      await blockItem.rename("moongate");
    } catch (e) {
      error = e;
    }

    expect(String(error)).to.contain("custom component 'tho:announce'");
    expect(await getBlockId(blockItem)).to.equal("tho:moongat");
  });

  const lampTextures = JSON.stringify({ texture_data: { lamp: { textures: "textures/blocks/lamp" } } });
  const uncheckedTextures: { name: string; files: [string, string][]; vanillaStalls?: boolean }[] = [
    { name: "the vanilla textures don't load in time", files: [], vanillaStalls: true },
    {
      name: "a flipbook already animates the new name",
      files: [
        ["rp:/textures/flipbook_textures.json", JSON.stringify([{ flipbook_texture: "x", atlas_tile: "moongate" }])],
      ],
    },
    {
      name: "another block's file isn't valid JSON",
      files: [["bp:/blocks/broken.json", '{ "minecraft:block": { "components": { "minecraft:geometry": "moongat" } }']],
    },
    {
      name: "another pack's texture catalog has a subpack copy",
      files: [
        [
          "root:/resource_packs/lamps/manifest.json",
          JSON.stringify({
            format_version: 2,
            header: { name: "Lamps", uuid: "8b3cd0e4-4a51-4b7e-9a0c-2f3d7f1c9b10", version: [1, 0, 0] },
            modules: [{ type: "resources", uuid: "5f6e2d1c-3b4a-4c5d-8e9f-0a1b2c3d4e5f", version: [1, 0, 0] }],
            subpacks: [{ folder_name: "hd", name: "HD" }],
          }),
        ],
        ["root:/resource_packs/lamps/textures/terrain_texture.json", lampTextures],
        ["root:/resource_packs/lamps/subpacks/hd/textures/terrain_texture.json", lampTextures],
      ],
    },
  ];

  for (const unchecked of uncheckedTextures) {
    it(`keeps every texture name when ${unchecked.name}`, async () => {
      const project = await createProject(
        RESULT_FOLDER_NAME + "Unchecked" + uncheckedTextures.indexOf(unchecked),
        "moongat",
        unchecked.files
      );

      const seeded = BlockTypeRenamer["_vanillaTextures"];
      const loadVanillaTextures = BlockTypeRenamer["_loadVanillaTextures"];

      if (unchecked.vanillaStalls) {
        BlockTypeRenamer["_vanillaTextures"] = undefined;
        BlockTypeRenamer["_loadVanillaTextures"] = () => new Promise(() => {});
        BlockTypeRenamer["_vanillaLoadTimeoutMs"] = 10;
      }

      try {
        await getBlockItem(project, "moongat").rename("moongate");
      } finally {
        BlockTypeRenamer["_vanillaTextures"] = seeded;
        BlockTypeRenamer["_loadVanillaTextures"] = loadVanillaTextures;
        BlockTypeRenamer["_vanillaLoadTimeoutMs"] = 15000;
        BlockTypeRenamer["_stalledLoads"].clear();
      }

      await project.save();

      const terrainFile = must(
        project
          .getItemsByType(ProjectItemType.terrainTextureCatalogResourceJson)
          .find((item) => !item.projectPath?.includes("/lamps/"))?.primaryFile,
        "the block's terrain_texture.json"
      );
      await terrainFile.loadContent(true);

      expect(await getBlockId(getBlockItem(project, "moongate"))).to.equal("tho:moongate");
      expect(Object.keys(JSON.parse(terrainFile.content as string).texture_data)).to.deep.equal(["moongat"]);
    });
  }

  it("only moves the file of a block whose identifier was removed", async () => {
    const project = await createProject(RESULT_FOLDER_NAME + "NoIdentifier", "moongat");
    const blockItem = getBlockItem(project, "moongat");
    const file = must(blockItem.primaryFile, "block file");

    expect(await getBlockId(blockItem)).to.equal("tho:moongat");
    file.setContent(JSON.stringify({ format_version: "1.21.60", "minecraft:block": { components: {} } }));
    await blockItem.rename("moongate");
    await project.save();

    const rp = await project.ensureDefaultResourcePackFolder();
    expect(JSON.parse(await readText(rp, "/blocks.json"))).to.have.property("tho:moongat");
    expect(blockItem.name).to.equal("moongate.json");
  });

  it("keeps the renamed content, and says so, when the block's file can't be moved", async () => {
    const project = await createProject(RESULT_FOLDER_NAME + "MoveFails", "moongat");
    const blockItem = getBlockItem(project, "moongat");
    const file = must(blockItem.primaryFile, "block file");

    file.moveTo = async () => {
      throw new Error("Couldn't move the file.");
    };

    let error: unknown;

    try {
      await blockItem.rename("moongate");
    } catch (e) {
      error = e;
    }

    expect(String(error)).to.contain("Renamed the block to 'tho:moongate', but couldn't rename its file");
    expect(blockItem.name).to.equal("moongat.json");
    expect(await getBlockId(blockItem)).to.equal("tho:moongate");

    const rp = await project.ensureDefaultResourcePackFolder();
    const blocks = must(await rp.getFileFromRelativePath("/blocks.json"), "blocks.json");
    expect(JSON.parse(blocks.content as string)).to.have.property("tho:moongate");
  });

  it("gives a block the name its file already has, and keeps textures it can't rename safely", async () => {
    const gate = JSON.parse(LAMP.replace("tho:lamp", "tho:moongat"));
    // tho:moongat (a texture named with the identifier) isn't the project's, and the project's moongat_side changes
    // a vanilla texture.
    // moongat_north and moongat_east are also in a custom component's parameters, which belong to its script.
    gate["minecraft:block"].components["minecraft:material_instances"] = {
      "*": { texture: "tho:moongat" },
      up: { texture: "moongat_side" },
      north: { texture: "moongat_north" },
      east: { texture: "moongat_east" },
    };
    const decorate = { textures: { moongat_north: { enabled: true } }, fallback: "moongat_east" };
    gate["minecraft:block"].components["tho:decorate"] = decorate;
    const project = await createProject(RESULT_FOLDER_NAME + "SameFile", "other", [
      ["bp:/blocks/gate.json", JSON.stringify(gate)],
      [
        "rp:/textures/terrain_texture.json",
        JSON.stringify({
          texture_data: {
            moongat_side: { textures: "textures/blocks/other" },
            moongat_north: { textures: "textures/blocks/other" },
            moongat_east: { textures: "textures/blocks/other" },
          },
        }),
      ],
    ]);
    const blockItem = getBlockItem(project, "gate");

    await blockItem.rename("gate");

    const blockType = must(await BlockTypeDefinition.ensureOnFile(must(blockItem.primaryFile, "file")), "block");
    expect(blockType.id).to.equal("tho:gate");
    expect(blockType.getTextureList()).to.deep.equal(["tho:moongat", "moongat_side", "moongat_north", "moongat_east"]);
    expect(blockType.data?.components["tho:decorate"]).to.deep.equal(decorate);
  });

  it("refuses, changing nothing, when the block has another copy, such as a variant", async () => {
    const project = await createProject(RESULT_FOLDER_NAME + "OwnVariant", "moongat");
    const blockItem = getBlockItem(project, "moongat");
    await blockItem.loadContent();
    const content = must(blockItem.primaryFile, "block file").content as string;
    const variantPath = "/behavior_packs/gates_1.0/blocks/moongat.json";
    const variantFile = await must(project.projectFolder, "folder").ensureFileFromRelativePath(variantPath);
    variantFile.setContent(content);
    const variant = blockItem.ensureVariant("1.0");
    variant.variantType = ProjectItemVariantType.general;
    variant.projectPath = variantPath;
    variant.setFile(variantFile);

    let error: unknown;

    try {
      await blockItem.rename("moongate");
    } catch (e) {
      error = e;
    }

    expect(String(error)).to.contain("it has other copies");
    expect(blockItem.name).to.equal("moongat.json");
    expect(await getBlockId(blockItem)).to.equal("tho:moongat");
    expect(variantFile.content).to.equal(content);
  });

  it("refuses, keeping the edit, when a definition is edited while the rename is checked", async () => {
    const project = await createProject(RESULT_FOLDER_NAME + "EditedMeanwhile", "moongat", [
      ["bp:/blocks/lamp.json", LAMP],
    ]);
    const lamp = must(
      await BlockTypeDefinition.ensureOnFile(must(getBlockItem(project, "lamp").primaryFile, "lamp file")),
      "lamp"
    );
    const lampTexture = () =>
      (
        must(lamp.data, "lamp data").components["minecraft:material_instances"] as {
          [key: string]: { texture: string };
        }
      )["*"];
    const saved = { textures: BlockTypeRenamer["_vanillaTextures"], load: BlockTypeRenamer["_loadVanillaTextures"] };
    let release: (textures: Set<string>) => void = () => {};
    let loading: () => void = () => {};
    const started = new Promise<void>((resolve) => (loading = resolve));

    BlockTypeRenamer["_vanillaTextures"] = undefined;
    BlockTypeRenamer["_loadVanillaTextures"] = () => {
      loading();
      return new Promise((resolve) => (release = resolve));
    };

    let error: unknown;

    try {
      const renaming = getBlockItem(project, "moongat").rename("moongate");
      await started;
      // A form editor's change, not yet written to the file: the lamp now uses the block's texture.
      lampTexture().texture = "moongat";
      release(new Set(["stone"]));
      await renaming;
    } catch (e) {
      error = e;
    } finally {
      BlockTypeRenamer["_vanillaTextures"] = saved.textures;
      BlockTypeRenamer["_loadVanillaTextures"] = saved.load;
    }

    expect(String(error)).to.contain("the project changed while it was being renamed");
    expect(await getBlockId(getBlockItem(project, "moongat"))).to.equal("tho:moongat");
    expect(lampTexture().texture).to.equal("moongat");
  });

  it("isn't stopped by other items' copies for other Minecraft versions", async () => {
    const block = (identifier: string) =>
      JSON.stringify({ format_version: "1.21.60", "minecraft:block": { description: { identifier }, components: {} } });
    const project = await createProject(RESULT_FOLDER_NAME + "Versioned", "moongat", [
      ["root:/behavior_packs/gates_1.0/blocks/arch.json", block("tho:arch")],
      ["root:/behavior_packs/gates_1.1/blocks/arch.json", block("tho:arch")],
    ]);
    const arch = getBlockItem(project, "arch");

    expect(arch.hasVersionSliceCustomVariants(), "version-named pack folders give the block version copies").to.equal(
      true
    );

    await getBlockItem(project, "moongat").rename("moongate");

    expect(await getBlockId(getBlockItem(project, "moongate"))).to.equal("tho:moongate");
  });

  it("refuses to rename a block in server storage, which can't rename files, and changes nothing", async () => {
    const storage = new HttpStorage("http://127.0.0.1:9/");
    storage.readOnly = false;
    const project = new Project(must(creatorTools, "creator tools"), RESULT_FOLDER_NAME + "Http", null);
    project.setProjectFolder(storage.rootFolder);
    const file = storage.rootFolder.ensureFolder("blocks").ensureFile("moongat.json");
    const content = LAMP.replace("tho:lamp", "tho:moongat");
    file.setContent(content);
    file.lastLoadedOrSaved = new Date();
    const blockItem = must(
      project.ensureItemFromFile(file, ProjectItemType.blockTypeBehavior, FolderContext.behaviorPack),
      "block item"
    );

    let error: unknown;

    try {
      await blockItem.rename("moongate");
    } catch (e) {
      error = e;
    }

    expect(String(error)).to.contain("storage that can't rename files");
    expect(file.content).to.equal(content);
  });

  it("leaves a copy of the packs saved in the project alone", async () => {
    if (!resultsFolder) {
      assert.fail("Not properly initialized");
    }

    const folderName = RESULT_FOLDER_NAME + "Archive";
    const project = await createProject(folderName, "moongat");
    const packFiles: { [path: string]: string } = {};

    for (const item of project.items) {
      const file = item.primaryFile;

      if (file && item.projectPath && /\.(json|lang)$/.test(file.name)) {
        await file.loadContent();
        packFiles[item.projectPath.substring(1)] = file.content as string;
      }
    }

    const archive = await must(project.projectFolder, "folder").ensureFileFromRelativePath("/backup.zip");
    archive.setContent(archiveBytes(packFiles));
    await project.save();

    const reopened = openProject(folderName, project.localFolderPath);
    await reopened.inferProjectItemsFromFiles();
    const archivedItems = reopened.items.filter((item) => item.projectPath?.startsWith("/backup.zip"));
    expect(archivedItems.length).to.be.above(2);

    const blockItem = reopened
      .getItemsByType(ProjectItemType.blockTypeBehavior)
      .find((item) => item.name === "moongat.json" && !archivedItems.includes(item));
    await must(blockItem, "the project's own block").rename("moongate");

    // Nor can the archive's own copy be renamed, since an archive can't rename files.
    const archivedBlock = must(
      archivedItems.find((item) => item.itemType === ProjectItemType.blockTypeBehavior),
      "the archive's block"
    );
    let error: unknown;

    try {
      await archivedBlock.rename("moonrock");
    } catch (e) {
      error = e;
    }

    expect(String(error)).to.contain("inside an archive");

    for (const item of archivedItems) {
      expect(item.primaryFile?.needsSave ?? false, item.projectPath ?? undefined).to.equal(false);
    }

    await reopened.save();

    const rp = await reopened.ensureDefaultResourcePackFolder();
    expect(JSON.parse(await readText(rp, "/textures/terrain_texture.json")).texture_data).to.have.property("moongate");
  });
});
