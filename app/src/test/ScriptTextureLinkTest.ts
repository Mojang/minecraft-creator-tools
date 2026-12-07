// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Scripts link to the resource pack textures they name in static string literals, such as form button icons, so
 * those textures aren't reported as unused (UNLINK191). Those links mark usage only: walks that decide what an item
 * belongs to, is made of, or looks like stop at a script, so a texture that a block's custom component script shows
 * doesn't become part of the block.
 */

// Load CreatorToolsHost first. It loads the storage modules in an order that avoids a circular
// import failing ("Class extends value undefined") when this file runs on its own.
import "../app/CreatorToolsHost";
import { expect } from "chai";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import ProjectItem from "../app/ProjectItem";
import ProjectItemRelations from "../app/ProjectItemRelations";
import ProjectItemUtilities from "../app/ProjectItemUtilities";
import { ProjectItemCreationType, ProjectItemStorageType, ProjectItemType } from "../app/IProjectItemData";
import ZipStorage from "../storage/ZipStorage";
import UnlinkedItemInfoGenerator, {
  UnlinkedItemInfoGeneratorTest,
} from "../info/projectItemGenerators/unlinkedItemInfo/UnlinkedItemInfoGenerator";
import TestPaths, { ITestEnvironment } from "./TestPaths";
import {
  archiveBytes,
  bpManifest,
  fixtureUuid,
  json,
  pngBytes,
  rpManifest,
} from "./validationRulePairs/PairFixtureBuilders";

type Files = { [projectPath: string]: string | Uint8Array };

const Bp = "behavior_packs/test_bp";
const Rp = "resource_packs/test_rp";

const packFiles = (): Files => ({
  [`${Bp}/manifest.json`]: json(bpManifest({ headerUuid: fixtureUuid(0x91), moduleUuid: fixtureUuid(0x92) })),
  [`${Rp}/manifest.json`]: json(rpManifest({ headerUuid: fixtureUuid(0x93), moduleUuid: fixtureUuid(0x94) })),
});

let env: ITestEnvironment;

async function loadProject(name: string, files: Files, beforeInference?: (project: Project) => void) {
  const storage = new ZipStorage();

  for (const projectPath of Object.keys(files)) {
    const file = await storage.rootFolder.ensureFileFromRelativePath("/" + projectPath);
    file.setContent(files[projectPath]);
    await file.saveContent();
  }

  const project = new Project(env.creatorTools, name, null);
  project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
  project.setProjectFolder(storage.rootFolder);
  beforeInference?.(project);
  await project.inferProjectItemsFromFiles();
  await ProjectItemRelations.calculate(project);

  const item = (projectPath: string): ProjectItem => {
    const found = project.getItemByProjectPath("/" + projectPath);
    expect(found, `${projectPath} should be inferred`).to.not.equal(undefined);
    return found!;
  };

  return { project, item };
}

const parentPaths = (item: ProjectItem) => (item.parentItems ?? []).map((rel) => rel.parentItem.projectPath);

describe("Script texture links", () => {
  before(async () => {
    env = await TestPaths.createTestEnvironment();
  });

  it("counts textures named in static script literals as used, and nothing else", async () => {
    const { item } = await loadProject("script-textures", {
      ...packFiles(),
      [`${Bp}/scripts/main.js`]: [
        'import { ActionFormData } from "@minecraft/server-ui";',
        'const SHOP_ICON = "textures/menu/shop";',
        '// form.button("Old", "textures/menu/commented");',
        "export function showMenu(player, name, suffix) {",
        "  new ActionFormData()",
        '    .button("Teleport", "textures/menu/Teleport.png")',
        '    .button("Shop", SHOP_ICON)',
        '    .button("Dark", "textures/menu/dark" + suffix)',
        '    .button("Templated", `textures/menu/${name}`)',
        "    .show(player);",
        "}",
      ].join("\n"),
      // A script entry point named index.js, and a script that only spells the path with an escape.
      [`${Bp}/scripts/index.js`]: 'import "./main";\nexport const icon = "textures/menu/entry";',
      [`${Bp}/scripts/escaped.js`]: 'export const icon = "\\x74extures/menu/escaped";',
      // A newer copy of the script in a version slice of the behavior pack, which folds into the same script item.
      [`${Bp}_1.20.50/manifest.json`]: json(
        bpManifest({ headerUuid: fixtureUuid(0x91), moduleUuid: fixtureUuid(0x92) })
      ),
      [`${Bp}_1.20.50/scripts/main.js`]: 'export const icon = "textures/menu/sliced";',
      [`${Bp}_1.20.50/scripts/index.js`]: 'export const icon = "textures/menu/entry_sliced";',
      // Another behavior pack with its own entry point, which only one index.js in a project used to be inferred for.
      "behavior_packs/other_bp/manifest.json": json(
        bpManifest({ headerUuid: fixtureUuid(0x99), moduleUuid: fixtureUuid(0x9a) })
      ),
      "behavior_packs/other_bp/scripts/index.js": 'export const icon = "textures/menu/other_entry";',
      // TypeScript source outside the packs, as in a project that builds its scripts.
      "scripts/confirm.ts": 'export const icons: string[] = ["textures/ui_extra/confirm", "textures/menu/saved"];',
      // A declaration file emits no code, so its types don't show anything.
      "scripts/icons.d.ts": 'export type KnownIcon = "textures/menu/declared";',
      // A version slice of the resource pack, which folds into the same manifest item and can become its primary file.
      [`${Rp}_1.20.50/manifest.json`]: json(
        rpManifest({ headerUuid: fixtureUuid(0x93), moduleUuid: fixtureUuid(0x94) })
      ),
      [`${Rp}/textures/menu/teleport.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/sliced.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/entry.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/entry_sliced.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/other_entry.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/escaped.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/shop.png`]: pngBytes(16, 16),
      [`${Rp}/textures/ui_extra/confirm.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/shop.old.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/commented.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/dark.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/name.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/declared.png`]: pngBytes(16, 16),
      // A saved copy of the resource pack is a separate package, which the scripts above don't run with.
      "backup/test_rp.mcpack": archiveBytes({
        "manifest.json": json(rpManifest({ headerUuid: fixtureUuid(0x93), moduleUuid: fixtureUuid(0x94) })),
        "textures/menu/shop.png": pngBytes(16, 16),
        "textures/menu/saved.png": pngBytes(16, 16),
      }),
    });

    const expectedParents: { [texture: string]: string[] } = {
      "textures/menu/teleport.png": [`/${Bp}/scripts/main.js`],
      "textures/menu/shop.png": [`/${Bp}/scripts/main.js`],
      "textures/menu/sliced.png": [`/${Bp}/scripts/main.js`],
      "textures/menu/entry.png": [`/${Bp}/scripts/index.js`],
      "textures/menu/entry_sliced.png": [`/${Bp}/scripts/index.js`],
      "textures/menu/other_entry.png": ["/behavior_packs/other_bp/scripts/index.js"],
      "textures/menu/escaped.png": [`/${Bp}/scripts/escaped.js`],
      "textures/ui_extra/confirm.png": ["/scripts/confirm.ts"],
      "textures/menu/shop.old.png": [],
      "textures/menu/commented.png": [],
      "textures/menu/dark.png": [],
      "textures/menu/name.png": [],
      "textures/menu/declared.png": [],
    };
    const generator = new UnlinkedItemInfoGenerator();

    for (const texture of Object.keys(expectedParents)) {
      const textureItem = item(`${Rp}/${texture}`);
      expect(parentPaths(textureItem), texture).to.deep.equal(expectedParents[texture]);

      const unused = (await generator.generate(textureItem, { insert: () => {} } as any)).some(
        (info) => info.generatorIndex === UnlinkedItemInfoGeneratorTest.unlinkedItemIsNotUsed
      );
      expect(unused, `${texture} reported as unused`).to.equal(expectedParents[texture].length === 0);
    }

    for (const texture of ["shop", "saved"]) {
      const saved = item(`backup/test_rp.mcpack#/textures/menu/${texture}.png`);
      expect(parentPaths(saved), `saved copy of ${texture}`).to.deep.equal([]);
    }
  });

  it("doesn't make a texture that a custom component script shows part of the block", async () => {
    const { project, item } = await loadProject("script-textures-block", {
      ...packFiles(),
      [`${Bp}/blocks/menu_block.json`]: json({
        format_version: "1.21.40",
        "minecraft:block": {
          description: { identifier: "test:menu_block" },
          components: { "minecraft:geometry": "geometry.menu_block", "minecraft:custom_components": ["test:menu"] },
        },
      }),
      [`${Bp}/scripts/main.ts`]: [
        'import { system } from "@minecraft/server";',
        'import { ActionFormData } from "@minecraft/server-ui";',
        'const ICONS = ["textures/menu/shop", "textures/menu/shop_mer"];',
        "system.beforeEvents.startup.subscribe((event) => {",
        '  event.blockComponentRegistry.registerCustomComponent("test:menu", {',
        '    onPlayerInteract: (e) => new ActionFormData().button("Shop", ICONS[0]).show(e.player),',
        "  });",
        "});",
      ].join("\n"),
      [`${Rp}/models/blocks/menu_block.geo.json`]: json({
        format_version: "1.12.0",
        "minecraft:geometry": [
          { description: { identifier: "geometry.menu_block", texture_width: 16, texture_height: 16 }, bones: [] },
        ],
      }),
      [`${Rp}/textures/menu/shop.png`]: pngBytes(16, 16),
      // A sidecar the texture and its texture set also link, so the script reaches it more than one way.
      [`${Rp}/textures/menu/shop_mer.png`]: pngBytes(16, 16),
      [`${Rp}/textures/menu/shop.texture_set.json`]: json({
        format_version: "1.16.100",
        "minecraft:texture_set": { color: "shop", metalness_emissive_roughness: "shop_mer" },
      }),
    });

    const block = item(`${Bp}/blocks/menu_block.json`);
    const script = item(`${Bp}/scripts/main.ts`);
    const geometry = item(`${Rp}/models/blocks/menu_block.geo.json`);
    const shop = item(`${Rp}/textures/menu/shop.png`);
    const textureSet = item(`${Rp}/textures/menu/shop.texture_set.json`);
    const childPaths = (parent: ProjectItem) => (parent.childItems ?? []).map((rel) => rel.childItem.projectPath);

    // The links mustn't depend on the order items are processed in, including the script before its textures'
    // own links and the block last.
    for (const order of ["inferred", "script first, block last", "script last"]) {
      if (order !== "inferred") {
        ProjectItemRelations.clearDependencies(project);
        const others = project.getItemsCopy().filter((other) => other !== script && other !== block);
        await ProjectItemRelations.calculateForItems(
          order === "script last" ? [...others, block, script] : [script, ...others, block]
        );
      }

      expect(parentPaths(script), order).to.deep.equal([block.projectPath]);
      expect(parentPaths(geometry), order).to.deep.equal([block.projectPath]);
      expect(parentPaths(shop), order).to.include(script.projectPath);
      expect(childPaths(textureSet), order).to.include(`/${Rp}/textures/menu/shop_mer.png`);

      expect(ProjectItemUtilities.isBlockRelated(shop), `${order}: block related`).to.equal(false);
      expect(
        ProjectItemUtilities.getCousinOfType(geometry, ProjectItemType.texture),
        `${order}: model texture`
      ).to.equal(undefined);
      expect(ProjectItemUtilities.collectAllDescendantItems(block), order).to.include(script).and.not.include(shop);
      expect(ProjectItemUtilities.collectAllDescendantItems(script), order).to.include(shop);
      expect(ProjectItemUtilities.isDescendentOfPath(shop, block.projectPath!), order).to.equal(false);
      expect(ProjectItemUtilities.isDescendentOfPath(shop, script.projectPath!), order).to.equal(true);
    }
  });
  it("keeps a world's scripts to that world's resource packs", async () => {
    const icon = "textures/menu/world_icon.png";
    const index = "/worlds/w1/behavior_packs/menu_bp/scripts/index.js";
    const bp = json(bpManifest({ headerUuid: fixtureUuid(0xa1), moduleUuid: fixtureUuid(0xa2) }));
    const script = 'export const icon = "textures/menu/world_icon";';
    const files: Files = {
      ...packFiles(),
      [`${Rp}/${icon}`]: pngBytes(16, 16),
      "worlds/w1/resource_packs/menu_rp/manifest.json": json(
        rpManifest({ headerUuid: fixtureUuid(0xa3), moduleUuid: fixtureUuid(0xa4) })
      ),
      [`worlds/w1/resource_packs/menu_rp/${icon}`]: pngBytes(16, 16),
      "worlds/w2/resource_packs/other_rp/manifest.json": json(
        rpManifest({ headerUuid: fixtureUuid(0xa5), moduleUuid: fixtureUuid(0xa6) })
      ),
      [`worlds/w2/resource_packs/other_rp/${icon}`]: pngBytes(16, 16),
    };
    // The project's only scripts/index.js, so it's inferred as the catalog index, or only a version slice of it.
    const basePack = {
      "worlds/w1/behavior_packs/menu_bp/manifest.json": bp,
      [index.substring(1)]: script,
    };
    const slicedPack = {
      "worlds/w1/behavior_packs/menu_bp_1.20.50/manifest.json": bp,
      "worlds/w1/behavior_packs/menu_bp_1.20.50/scripts/index.js": script,
    };

    // A project saved before the catalog index kept its world membership already has the index, without it.
    const savedIndex = (project: Project) =>
      project.ensureItemByTag(
        "jsindex",
        "index.js",
        ProjectItemType.catalogIndexJs,
        index,
        ProjectItemStorageType.singleFile,
        ProjectItemCreationType.normal
      );

    for (const [name, pack, beforeInference] of [
      ["new", basePack, undefined],
      ["saved", basePack, savedIndex],
      ["saved, only a version slice", slicedPack, savedIndex],
    ] as const) {
      const { item } = await loadProject(`script-textures-world-${name}`, { ...files, ...pack }, beforeInference);

      expect(parentPaths(item(`worlds/w1/resource_packs/menu_rp/${icon}`)), name).to.deep.equal([index]);
      expect(parentPaths(item(`${Rp}/${icon}`)), `${name}: the project's own pack`).to.deep.equal([]);
      expect(parentPaths(item(`worlds/w2/resource_packs/other_rp/${icon}`)), `${name}: another world`).to.deep.equal(
        []
      );
    }
  });
});
