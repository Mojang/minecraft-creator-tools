// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ProjectCreateManager pieces that work on packs held in memory: canLoadGalleryTemplateFiles, which add
 * runs before it copies a gallery template, merging copied .lang files, and inferring a pack's namespace.
 * A file created without content stands in for one whose download failed: like an HTTP file then, it
 * loads with null content.
 */

import { expect } from "chai";
import "mocha";
import IGalleryItem, { GalleryItemType } from "./IGalleryItem";
import ProjectCreateManager from "./ProjectCreateManager";
import Utilities from "../core/Utilities";
import ZipStorage from "../storage/ZipStorage";
import { createStubProject } from "../test/stubs/app/projects/StubProject";

const ALLAY: IGalleryItem = {
  id: "allay",
  title: "Allay",
  description: "",
  type: GalleryItemType.entityType,
  gitHubOwner: "",
  gitHubRepoName: "bedrock-samples",
  thumbnailImage: "",
  fileList: [
    "/behavior_pack/entities/allay.json",
    "/resource_pack/entity/allay.entity.json",
    "/resource_pack/animations/allay.animation.json",
  ],
};

/**
 * A pack with these files, by path. A null content is a file whose download failed, and a path that
 * ends with / is a folder that failed to load, as one whose download failed does.
 */
async function createPack(files: Record<string, string | null>) {
  const pack = new ZipStorage().rootFolder;

  for (const [filePath, content] of Object.entries(files)) {
    if (filePath.endsWith("/")) {
      const folder = await pack.ensureFolderFromRelativePath(filePath);
      folder.loadFailed = true;
      continue;
    }

    const file = await pack.ensureFileFromRelativePath(filePath);

    if (content !== null) {
      file.setContent(content);
    }
  }

  return pack;
}

const cases: {
  name: string;
  behaviorPack: Record<string, string | null>;
  resourcePack: Record<string, string | null>;
  canLoad: boolean;
}[] = [
  {
    name: "fails when the resource pack can't be downloaded, even though the behavior pack can",
    behaviorPack: { "/entities/allay.json": "{}" },
    resourcePack: {},
    canLoad: false,
  },
  {
    name: "fails when a file it finds can't be downloaded",
    behaviorPack: { "/entities/allay.json": "{}" },
    resourcePack: { "/entity/allay.entity.json": "{}", "/animations/allay.animation.json": null },
    canLoad: false,
  },
  {
    name: "fails when a listed file's folder couldn't be downloaded",
    behaviorPack: { "/entities/allay.json": "{}" },
    resourcePack: { "/entity/allay.entity.json": "{}", "/animations/": null },
    canLoad: false,
  },
  {
    name: "skips a listed file that its pack doesn't have, as copying does",
    behaviorPack: { "/entities/allay.json": "{}" },
    resourcePack: { "/entity/allay.entity.json": "{}" },
    canLoad: true,
  },
];

describe("ProjectCreateManager.canLoadGalleryTemplateFiles", () => {
  for (const testCase of cases) {
    it(testCase.name, async () => {
      const sourcePacks = {
        behaviorPack: await createPack(testCase.behaviorPack),
        resourcePack: await createPack(testCase.resourcePack),
      };

      expect(await ProjectCreateManager.canLoadGalleryTemplateFiles(ALLAY, sourcePacks)).to.equal(testCase.canLoad);
    });
  }
});

describe("ProjectCreateManager copied .lang files", () => {
  it("drops the template's pack lines even when the project's lang file is empty", async () => {
    const pack = await createPack({ "/texts/en_US.lang": "  \n" });
    const langFile = await pack.ensureFileFromRelativePath("/texts/en_US.lang");

    await ProjectCreateManager["_writeCopiedFile"](
      langFile,
      "pack.name=Template Pack\npack.description=Template\ntile.tho:crate.name=Crate\n"
    );

    expect(langFile.content).to.equal("tile.tho:crate.name=Crate\n");
  });

  const langCases: { name: string; existing: string; incoming: string; replaceKeys?: string[]; merged: string }[] = [
    {
      name: "keeps existing translations and line endings, and appends the missing keys",
      existing: "a=1\r\nb=2",
      incoming: "a=template\nc=3\n",
      merged: "a=1\r\nb=2\r\nc=3\r\n",
    },
    {
      name: "takes the last of a copied key's lines, as the game does, and drops a leading BOM",
      existing: "a=1\n",
      incoming: "\uFEFFc=first\nc=last\n",
      merged: "a=1\nc=last\n",
    },
    {
      name: "compares keys exactly, as Lang's parser does",
      existing: "k =1\n",
      incoming: "k=2\n",
      merged: "k =1\nk=2\n",
    },
    {
      name: "replaces the lines of the keys it's told to replace, in place",
      existing: "a=1\nb=2\na=old\n",
      incoming: "a=new\nb=template\n",
      replaceKeys: ["a"],
      merged: "a=new\nb=2\na=new\n",
    },
  ];

  for (const langCase of langCases) {
    it(langCase.name, () => {
      const replaceKeys = langCase.replaceKeys ? new Set(langCase.replaceKeys) : undefined;

      expect(ProjectCreateManager.mergeLangContent(langCase.existing, langCase.incoming, replaceKeys)).to.equal(
        langCase.merged
      );
    });
  }
});

describe("ProjectCreateManager.replaceNamesInContentFromReplacers", () => {
  it("leaves the namespace alone, even when it or a random placeholder contains the template's name", () => {
    const createRandomLowerId = Utilities.createRandomLowerId;
    let count = 0;
    Utilities.createRandomLowerId = () => "crate" + count++ + "crate";

    try {
      const renamed = ProjectCreateManager.replaceNamesInContentFromReplacers(
        '{ "identifier": "starter:crate", "name": "tile.starter:crate.name", "texture": "blocks/crate_side" }',
        createStubProject(),
        ["crate"],
        "test_block",
        [],
        "crate_tools"
      );

      expect(renamed).to.equal(
        '{ "identifier": "crate_tools:test_block", "name": "tile.crate_tools:test_block.name", "texture": "blocks/test_block_side" }'
      );
    } finally {
      Utilities.createRandomLowerId = createRandomLowerId;
    }
  });
});

describe("ProjectCreateManager copying a template's catalog into the project's", () => {
  /** Copies a template's version of the file at `path` into a pack that has `existing` there, as an add does. */
  async function copy(path: string, existing: string, templateContent: string, newName: string, namespace: string) {
    const pack = await createPack({ [path]: existing });
    const target = await pack.ensureFileFromRelativePath(path);
    const template: IGalleryItem = { ...ALLAY, id: "crate", nameReplacers: ["crate"], type: GalleryItemType.blockType };
    const { content, ownKeys } = ProjectCreateManager["_renameCopiedContent"](
      target.name,
      templateContent,
      createStubProject(),
      template,
      newName,
      [],
      namespace
    );

    await ProjectCreateManager["_writeCopiedFile"](target, content, ownKeys);

    return target.content as string;
  }

  it("replaces only the added block's own entry, even when its name matches another field", async () => {
    const merged = await copy(
      "/textures/terrain_texture.json",
      JSON.stringify({ padding: 4, texture_data: { padding: { textures: "old" }, simple_cube: { textures: "mine" } } }),
      JSON.stringify({
        padding: 8,
        texture_data: { crate: { textures: "textures/blocks/crate" }, simple_cube: { textures: "template" } },
      }),
      "padding",
      "tho"
    );

    expect(JSON.parse(merged)).to.deep.equal({
      padding: 4,
      texture_data: { padding: { textures: "textures/blocks/padding" }, simple_cube: { textures: "mine" } },
    });
  });

  it("keeps the added block's own line when renaming gives another of the template's lines its key", async () => {
    const merged = await copy(
      "/texts/en_US.lang",
      "",
      "tile.starter:crate.name=Wooden Crate\ntile.starter:simple_cube.name=Simple Cube\n",
      "simple_cube",
      "starter"
    );

    expect(merged).to.equal("tile.starter:simple_cube.name=Wooden Crate\n");
  });

  it("names the added block's translation after the block, unless the template's isn't its name", () => {
    const template: IGalleryItem = { ...ALLAY, id: "crate", nameReplacers: ["crate"], type: GalleryItemType.blockType };
    const rename = (content: string) =>
      ProjectCreateManager["_renameCopiedContent"](
        "en_US.lang",
        content,
        createStubProject(),
        template,
        "moon gate",
        [],
        "tho"
      ).content;

    expect(rename("tile.starter:crate.name=Crate\t## a box")).to.equal("tile.tho:moon_gate.name=Moon Gate\t## a box");
    expect(rename("tile.starter:crate.name=Wooden Box")).to.equal("tile.tho:moon_gate.name=Wooden Box");
    expect(rename("item.starter:crate.lore=Crate")).to.equal("item.tho:moon_gate.lore=Crate");
  });

  it("leaves a catalog it can't parse unchanged rather than replacing it", async () => {
    const merged = await copy("/blocks.json", '{ "tho:lamp": {', '{ "starter:crate": {} }', "crateblock", "tho");

    expect(merged).to.equal('{ "tho:lamp": {');
  });

  it("drops the template's entries for its other blocks, but keeps the ones the added block uses", async () => {
    const template: IGalleryItem = { ...ALLAY, id: "crate", nameReplacers: ["crate"], type: GalleryItemType.blockType };
    const files: Record<string, string> = {
      // The block uses planks (written with an escape, as JSON allows) and the pedestal, which uses its own texture,
      // and shows the simple cube's name in a command.
      "/blocks/crate.json": JSON.stringify({
        "minecraft:block": {
          description: { identifier: "starter:crate" },
          components: {
            "minecraft:material_instances": { "*": { texture: "PLANKS" } },
            "minecraft:placement_filter": { conditions: [{ block_filter: ["starter:pedestal"] }] },
          },
          events: {
            "starter:greet": {
              run_command: { command: ['tellraw @s {"rawtext":[{"translate":"tile.starter:simple_cube.name"}]}'] },
            },
          },
        },
      }).replace("PLANKS", "\\u0070lanks"),
      "/blocks.json": JSON.stringify({
        format_version: "1.21.40",
        "starter:crate": { sound: "wood" },
        "starter:pedestal": { textures: "pedestal_top" },
        "starter:simple_cube": { sound: "stone" },
      }),
      "/textures/terrain_texture.json": JSON.stringify({
        padding: 8,
        texture_data: {
          crate: { textures: "textures/blocks/crate" },
          pedestal_top: { textures: "textures/blocks/pedestal_top" },
          planks: { textures: "textures/blocks/planks" },
          simple_cube: { textures: "textures/blocks/simple_cube" },
        },
      }),
      "/texts/en_US.lang":
        "tile.starter:crate.name=Crate\ntile.starter:pedestal.name=Pedestal\ntile.starter:simple_cube.name=Simple Cube\n",
    };
    const pack = await createPack({});
    const copies = [];

    for (const [path, content] of Object.entries(files)) {
      const targetFile = await pack.ensureFileFromRelativePath(path);
      const renamed = ProjectCreateManager["_renameCopiedContent"](
        targetFile.name,
        content,
        createStubProject(),
        template,
        "moongate",
        [],
        "tho"
      );

      copies.push({ targetFile, ...renamed, write: true });
    }

    ProjectCreateManager["_dropOtherItemsEntries"](copies);

    const result = Object.fromEntries(copies.map((copy) => [copy.targetFile.name, copy.content as string]));

    expect(JSON.parse(result["blocks.json"])).to.deep.equal({
      format_version: "1.21.40",
      "tho:moongate": { sound: "wood" },
      "starter:pedestal": { textures: "pedestal_top" },
    });
    expect(Object.keys(JSON.parse(result["terrain_texture.json"]).texture_data)).to.deep.equal([
      "moongate",
      "pedestal_top",
      "planks",
    ]);
    expect(result["en_US.lang"]).to.equal(
      "tile.tho:moongate.name=Moongate\ntile.starter:pedestal.name=Pedestal\ntile.starter:simple_cube.name=Simple Cube\n"
    );
  });
});

describe("ProjectCreateManager re-add detection", () => {
  it("counts only the copied item's own definition, not other files it brings along", async () => {
    const pack = await createPack({
      "/blocks/lamp.json": "{}",
      "/blocks/crate.json": "{}",
      "/items/lantern_shard.json": "{}",
    });
    const crate: IGalleryItem = { ...ALLAY, id: "crate", nameReplacers: ["crate"], type: GalleryItemType.blockType };
    // A duplicated crate brings its loot table and the item that table drops, which the copy renames too.
    const copiedFiles = ["/blocks/crate.json", "/loot_tables/crate_drops.json", "/items/crate_shard.json"];
    const isReplacingItem = (newName: string) =>
      ProjectCreateManager["_isReplacingItem"](pack, copiedFiles, createStubProject(), crate, newName);

    expect(await isReplacingItem("lantern")).to.equal(false);
    expect(await isReplacingItem("lamp")).to.equal(true);
    expect(await isReplacingItem("crate")).to.equal(true);
  });
});

describe("ProjectCreateManager.inferPackNamespace", () => {
  const block = (identifier: unknown) =>
    JSON.stringify({ format_version: "1.21.40", "minecraft:block": { description: { identifier }, components: {} } });

  it("uses the pack's most common namespace, ignoring identifiers that aren't namespace:name strings", async () => {
    const pack = await createPack({
      "/blocks/lamp.json": block("a:lamp"),
      "/blocks/stone/stone.json": block("a:stone"),
      "/items/gem.json": JSON.stringify({ "minecraft:item": { description: { identifier: "b:gem" } } }),
      "/entities/cow.json": JSON.stringify({ "minecraft:entity": { description: { identifier: "minecraft:cow" } } }),
      "/blocks/number.json": block(42),
      "/blocks/object.json": block({ name: "x" }),
      "/blocks/broken.json": "{ not json",
    });

    expect(await ProjectCreateManager.inferPackNamespace(pack)).to.equal("a");
  });

  it("finds nothing in a pack without a usable identifier", async () => {
    const pack = await createPack({
      "/blocks/number.json": block(42),
      "/blocks/plain.json": block("plain"),
      "/blocks/spaced.json": block("bad namespace:lamp"),
      "/blocks/multi.json": block("multi:part:name"),
    });

    expect(await ProjectCreateManager.inferPackNamespace(pack)).to.be.undefined;
  });
});
