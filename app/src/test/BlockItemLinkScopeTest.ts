// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * A loot table or recipe can name a block as an item, since every block also exists as an item with
 * the same identifier. The block's pack must always be loaded with the source's pack
 * (ProjectItemUtilities.isAlwaysLoadedWith), within the same package: the same pack, a pack it
 * depends on, directly or through other packs, or, for a pack embedded in a world or world template,
 * a pack the world applies. A block in a pack it doesn't depend on, including a pack that only
 * depends on it, doesn't satisfy the link, and neither does a block that only a separate package
 * holds, such as a packaged copy saved in the project, even when the source's manifest lists that
 * pack's UUID. A dependency or world entry only counts a pack at the version it asks for or newer.
 * A block outside any pack (no manifest above it) counts only within the same package.
 *
 * Every case runs relation calculation both ways: with the prebuilt relations index, as validation
 * does, and without it, as calculating one item's dependencies does. That way the two lookups in
 * BlockTypeDefinition.findAvailableBlock can't disagree about which blocks count.
 */

import { assert, expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import ProjectItemRelations from "../app/ProjectItemRelations";
import { ProjectItemType } from "../app/IProjectItemData";
import ClUtils from "../cli/ClUtils";
import TestPaths, { ITestEnvironment } from "./TestPaths";
import { archiveBytes, bpManifest, fixtureUuid, json } from "./validationRulePairs/PairFixtureBuilders";
import BlockTypeDefinition from "../minecraft/BlockTypeDefinition";
import RelationsIndex from "../app/RelationsIndex";
import ZipStorage from "../storage/ZipStorage";
import { createStubProject } from "./stubs/app/projects/StubProject";
import { createStubProjectItem } from "./stubs/app/projects/StubProjectItem";
import ProjectItem from "../app/ProjectItem";
import StorageUtilities from "../storage/StorageUtilities";
import IFile from "../storage/IFile";
import Database from "../minecraft/Database";
import ContentIndex from "../core/ContentIndex";

const BlockId = "scope:glow_block";
const OutputRoot = path.join(TestPaths.appRoot, "debugoutput", "block-item-link-scope");

type Files = { [relativePath: string]: string | Uint8Array };

const blockJson = json({
  format_version: "1.21.40",
  "minecraft:block": { description: { identifier: BlockId }, components: {} },
});

const MainUuid = fixtureUuid(0x70);
const CoreUuid = fixtureUuid(0x80);
const MiddleUuid = fixtureUuid(0x82);

/** A reference to a pack by header UUID, at version [1, 0, 0] unless it names another version. */
type PackReference = string | { readonly uuid: string; readonly version: number[] | string };

const versionOf = (reference: PackReference) => (typeof reference === "string" ? [1, 0, 0] : reference.version);
const uuidOf = (reference: PackReference) => (typeof reference === "string" ? reference : reference.uuid);

/** Manifest `dependencies` entries for these pack references. */
const dependingOn = (...references: PackReference[]) =>
  references.map((reference) => ({ uuid: uuidOf(reference), version: versionOf(reference) }));

/** The pack that holds the loot table or recipe, optionally depending on other packs. */
const mainManifest = (...dependencies: PackReference[]) =>
  json(
    bpManifest({
      name: "Main Pack",
      headerUuid: MainUuid,
      moduleUuid: fixtureUuid(0x71),
      dependencies: dependingOn(...dependencies),
    })
  );

interface ICoreOptions {
  /** Packs the core pack depends on. */
  readonly dependsOn?: PackReference[];
  /** The core pack's header version, [1, 0, 0] by default. */
  readonly version?: number[];
}

/** The pack that defines the block in most layouts. */
const coreManifest = (options: ICoreOptions = {}) =>
  json(
    bpManifest({
      name: "Core Pack",
      headerUuid: CoreUuid,
      moduleUuid: fixtureUuid(0x81),
      dependencies: dependingOn(...(options.dependsOn ?? [])),
      headerExtras: options.version ? { version: options.version } : undefined,
    })
  );

/** A pack between the main and core packs, depending on the core pack. */
const middleManifest = json(
  bpManifest({
    name: "Middle Pack",
    headerUuid: MiddleUuid,
    moduleUuid: fixtureUuid(0x83),
    dependencies: dependingOn(CoreUuid),
  })
);

/** A file that names the block as an item, at its path inside a behavior pack. */
interface ISource {
  readonly name: string;
  readonly packPath: string;
  readonly content: string;
}

const sources: readonly ISource[] = [
  {
    name: "loot table",
    packPath: "loot_tables/blocks/glow.json",
    content: json({ pools: [{ rolls: 1, entries: [{ type: "item", name: BlockId }] }] }),
  },
  {
    name: "recipe",
    packPath: "recipes/glow_lamp.json",
    content: json({
      format_version: "1.20.10",
      "minecraft:recipe_shaped": {
        description: { identifier: "scope:glow_lamp" },
        tags: ["crafting_table"],
        pattern: ["#"],
        key: { "#": { item: BlockId } },
        result: { item: "minecraft:glowstone" },
      },
    }),
  },
];

interface IScopeCase {
  readonly name: string;
  readonly files: (source: ISource) => Files;
  /** Project path of the source file. */
  readonly sourcePath: (source: ISource) => string;
  readonly resolves: boolean;
  /** Opens the project from this package file, as `mct validate --if` does, instead of the folder. */
  readonly packageFile?: string;
}

/** A behavior pack archive (.mcpack) holding the given files, keyed by path inside the pack. */
const mcpack = (files: { [packPath: string]: string }) => archiveBytes(files);

const unpackedMain = (source: ISource, ...dependencies: PackReference[]): Files => ({
  "behavior_packs/main_bp/manifest.json": mainManifest(...dependencies),
  [`behavior_packs/main_bp/${source.packPath}`]: source.content,
});

const unpackedCore = (options: ICoreOptions = {}): Files => ({
  "behavior_packs/core_bp/manifest.json": coreManifest(options),
  "behavior_packs/core_bp/blocks/glow.json": blockJson,
});

const unpackedSourcePath = (source: ISource) => `/behavior_packs/main_bp/${source.packPath}`;
const archivedSourcePath = (source: ISource) => `/addon.mcaddon#/main_bp.mcpack#/${source.packPath}`;

/** The main pack with the source, as an .mcpack. */
const archivedMain = (source: ISource, ...dependencies: PackReference[]) =>
  mcpack({ "manifest.json": mainManifest(...dependencies), [source.packPath]: source.content });

/** The core pack with the block, as an .mcpack. */
const archivedCore = () => mcpack({ "manifest.json": coreManifest(), "blocks/glow.json": blockJson });

/** The block in a behavior pack folder that has no manifest, so it isn't a recognized pack. */
const looseBlock: Files = { "behavior_packs/loose_bp/blocks/glow.json": blockJson };

/**
 * A world or world template's own files, keyed by path inside it, with both packs embedded in its
 * behavior_packs/ folder and world_behavior_packs.json applying these packs.
 */
const worldFiles = (source: ISource, ...applied: PackReference[]): Files => ({
  "levelname.txt": "Scope World",
  "world_behavior_packs.json": json(
    applied.map((reference) => ({ pack_id: uuidOf(reference), version: versionOf(reference) }))
  ),
  "behavior_packs/main_bp/manifest.json": mainManifest(),
  [`behavior_packs/main_bp/${source.packPath}`]: source.content,
  "behavior_packs/core_bp/manifest.json": coreManifest(),
  "behavior_packs/core_bp/blocks/glow.json": blockJson,
});

/** The same files under a folder in the project, keyed by path in the project. */
const inFolder = (folderPath: string, files: Files): Files =>
  Object.fromEntries(Object.entries(files).map(([filePath, content]) => [`${folderPath}/${filePath}`, content]));

/** A world template (.mctemplate) archive holding the given world files and a world template manifest. */
const worldTemplate = (files: Files) =>
  archiveBytes({
    "manifest.json": json({
      format_version: 2,
      header: {
        name: "Scope World Template",
        description: "World template with embedded packs",
        uuid: fixtureUuid(0x90),
        version: [1, 0, 0],
        lock_template_options: true,
        base_game_version: [1, 21, 0],
      },
      modules: [{ type: "world_template", uuid: fixtureUuid(0x91), version: [1, 0, 0] }],
    }),
    ...files,
  });

const scopeCases: readonly IScopeCase[] = [
  {
    name: "a block beside it in the same pack",
    files: (source) => ({
      ...unpackedMain(source),
      "behavior_packs/main_bp/blocks/glow.json": blockJson,
    }),
    sourcePath: unpackedSourcePath,
    resolves: true,
  },
  {
    name: "a block in a pack it depends on",
    files: (source) => ({ ...unpackedMain(source, CoreUuid), ...unpackedCore() }),
    sourcePath: unpackedSourcePath,
    resolves: true,
  },
  {
    name: "a block in a pack it depends on through another pack",
    files: (source) => ({
      ...unpackedMain(source, MiddleUuid),
      "behavior_packs/middle_bp/manifest.json": middleManifest,
      ...unpackedCore(),
    }),
    sourcePath: unpackedSourcePath,
    resolves: true,
  },
  {
    name: "a block in a pack it depends on, when the pack is older than the version the dependency asks for",
    files: (source) => ({ ...unpackedMain(source, { uuid: CoreUuid, version: "2.0.0" }), ...unpackedCore() }),
    sourcePath: unpackedSourcePath,
    resolves: false,
  },
  {
    name: "a block in a pack it depends on, when the pack is newer than the version the dependency asks for",
    files: (source) => ({ ...unpackedMain(source, CoreUuid), ...unpackedCore({ version: [1, 2, 0] }) }),
    sourcePath: unpackedSourcePath,
    resolves: true,
  },
  {
    name: "a block in another unpacked pack it doesn't depend on",
    files: (source) => ({ ...unpackedMain(source), ...unpackedCore() }),
    sourcePath: unpackedSourcePath,
    resolves: false,
  },
  {
    name: "a block in a pack that depends on it",
    files: (source) => ({ ...unpackedMain(source), ...unpackedCore({ dependsOn: [MainUuid] }) }),
    sourcePath: unpackedSourcePath,
    resolves: false,
  },
  {
    name: "a block only a packaged copy at the project root defines",
    files: (source) => ({
      ...unpackedMain(source),
      "main_bp.mcpack": mcpack({ "manifest.json": mainManifest(), "blocks/glow.json": blockJson }),
    }),
    sourcePath: unpackedSourcePath,
    resolves: false,
  },
  {
    name: "a block in a pack it depends on that only a packaged copy at the project root holds",
    files: (source) => ({ ...unpackedMain(source, CoreUuid), "core_bp.mcpack": archivedCore() }),
    sourcePath: unpackedSourcePath,
    resolves: false,
  },
  {
    name: "a block only a packaged copy inside the pack folder defines",
    files: (source) => ({
      ...unpackedMain(source),
      "behavior_packs/main_bp/main_bp.mcpack": mcpack({
        "manifest.json": mainManifest(),
        "blocks/glow.json": blockJson,
      }),
    }),
    sourcePath: unpackedSourcePath,
    resolves: false,
  },
  {
    name: "a block in a pack it depends on in the same .mcaddon, from inside it",
    files: (source) => ({
      "addon.mcaddon": archiveBytes({
        "main_bp.mcpack": archivedMain(source, CoreUuid),
        "core_bp.mcpack": archivedCore(),
      }),
    }),
    sourcePath: archivedSourcePath,
    resolves: true,
  },
  {
    name: "a block in another pack of the same .mcaddon that it doesn't depend on, from inside it",
    files: (source) => ({
      "addon.mcaddon": archiveBytes({
        "main_bp.mcpack": archivedMain(source),
        "core_bp.mcpack": archivedCore(),
      }),
    }),
    sourcePath: archivedSourcePath,
    resolves: false,
  },
  {
    name: "a block in a pack it depends on that only the project's unpacked packs hold, from inside an .mcaddon",
    files: (source) => ({
      ...unpackedCore(),
      "addon.mcaddon": archiveBytes({ "main_bp.mcpack": archivedMain(source, CoreUuid) }),
    }),
    sourcePath: archivedSourcePath,
    resolves: false,
  },
  {
    name: "a block in a pack it depends on that only a different archive holds, from inside an .mcaddon",
    files: (source) => ({
      "addon.mcaddon": archiveBytes({ "main_bp.mcpack": archivedMain(source, CoreUuid) }),
      "blocks.mcaddon": archiveBytes({ "core_bp.mcpack": archivedCore() }),
    }),
    sourcePath: archivedSourcePath,
    resolves: false,
  },
  {
    name: "a block in a pack it depends on, in an .mcaddon opened as the project",
    files: (source) => ({
      "addon.mcaddon": archiveBytes({
        "main_bp.mcpack": archivedMain(source, CoreUuid),
        "core_bp.mcpack": archivedCore(),
      }),
    }),
    sourcePath: (source) => `/main_bp.mcpack#/${source.packPath}`,
    resolves: true,
    packageFile: "addon.mcaddon",
  },
  {
    name: "a block in another pack it doesn't depend on, in an .mcaddon opened as the project",
    files: (source) => ({
      "addon.mcaddon": archiveBytes({
        "main_bp.mcpack": archivedMain(source),
        "core_bp.mcpack": archivedCore(),
      }),
    }),
    sourcePath: (source) => `/main_bp.mcpack#/${source.packPath}`,
    resolves: false,
    packageFile: "addon.mcaddon",
  },
  {
    name: "a block only a nested backup defines, in an .mcaddon opened as the project",
    files: (source) => ({
      "addon.mcaddon": archiveBytes({
        "main_bp.mcpack": archivedMain(source, CoreUuid),
        "backups/core.mcaddon": archiveBytes({ "core_bp.mcpack": archivedCore() }),
      }),
    }),
    sourcePath: (source) => `/main_bp.mcpack#/${source.packPath}`,
    resolves: false,
    packageFile: "addon.mcaddon",
  },
  {
    name: "a block in a pack its world template applies, both embedded in the template",
    files: (source) => ({ "scope.mctemplate": worldTemplate(worldFiles(source, MainUuid, CoreUuid)) }),
    sourcePath: (source) => `/scope.mctemplate#/behavior_packs/main_bp/${source.packPath}`,
    resolves: true,
  },
  {
    name: "a block in a pack its world template applies, when the embedded pack is older than the version applied",
    files: (source) => ({
      "scope.mctemplate": worldTemplate(worldFiles(source, MainUuid, { uuid: CoreUuid, version: [2, 0, 0] })),
    }),
    sourcePath: (source) => `/scope.mctemplate#/behavior_packs/main_bp/${source.packPath}`,
    resolves: false,
  },
  {
    name: "a block in a pack embedded in the same world template that the template doesn't apply",
    files: (source) => ({ "scope.mctemplate": worldTemplate(worldFiles(source, MainUuid)) }),
    sourcePath: (source) => `/scope.mctemplate#/behavior_packs/main_bp/${source.packPath}`,
    resolves: false,
  },
  {
    name: "a block in a pack its world applies, both embedded in a world folder in the project",
    files: (source) => inFolder("worlds/scope_world", worldFiles(source, MainUuid, CoreUuid)),
    sourcePath: (source) => `/worlds/scope_world/behavior_packs/main_bp/${source.packPath}`,
    resolves: true,
  },
  {
    name: "a block only another world's copy of an applied pack defines",
    files: (source) => {
      const sourceWorld = worldFiles(source, MainUuid, CoreUuid);
      delete sourceWorld["behavior_packs/core_bp/blocks/glow.json"];

      return {
        ...inFolder("worlds/source_world", sourceWorld),
        ...inFolder("worlds/other_world", { "levelname.txt": "Other World", ...unpackedCore() }),
      };
    },
    sourcePath: (source) => `/worlds/source_world/behavior_packs/main_bp/${source.packPath}`,
    resolves: false,
  },
  {
    name: "a block in a pack its world template applies, in a world template opened as the project",
    files: (source) => ({ "scope.mctemplate": worldTemplate(worldFiles(source, MainUuid, CoreUuid)) }),
    sourcePath: (source) => `/behavior_packs/main_bp/${source.packPath}`,
    resolves: true,
    packageFile: "scope.mctemplate",
  },
  {
    name: "a block in a folder with no pack manifest, among the project's unpacked packs",
    files: (source) => ({ ...unpackedMain(source), ...looseBlock }),
    sourcePath: unpackedSourcePath,
    resolves: true,
  },
  {
    name: "a block in a folder with no pack manifest outside the .mcaddon, from inside it",
    files: (source) => ({
      ...looseBlock,
      "addon.mcaddon": archiveBytes({ "main_bp.mcpack": archivedMain(source, CoreUuid) }),
    }),
    sourcePath: archivedSourcePath,
    resolves: false,
  },
];

function writeFiles(root: string, files: Files) {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

  for (const relativePath in files) {
    const target = path.join(root, ...relativePath.split("/"));

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, files[relativePath]);
  }
}

describe("block item links resolve only to packs always loaded with the source's pack", function () {
  this.timeout(30000);

  let env: ITestEnvironment;
  let previousLocalFileExists: ((path: string) => Promise<boolean>) | undefined;

  before(async () => {
    env = await TestPaths.createTestEnvironment();
    previousLocalFileExists = env.creatorTools.localFileExists;
    env.creatorTools.localFileExists = ClUtils.localFileExists;
  });

  after(() => {
    if (env) {
      env.creatorTools.localFileExists = previousLocalFileExists;
    }

    fs.rmSync(OutputRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  sources.forEach((source, sourceIndex) => {
    scopeCases.forEach((scopeCase, caseIndex) => {
      for (const withIndex of [true, false]) {
        const outcome = scopeCase.resolves ? "resolves" : "doesn't resolve";
        const mode = withIndex ? "with" : "without";

        it(`${outcome} a ${source.name} naming ${scopeCase.name}, ${mode} the relations index`, async () => {
          const root = path.join(OutputRoot, `${sourceIndex}-${caseIndex}-${withIndex ? "index" : "scan"}`);
          writeFiles(root, scopeCase.files(source));

          const project = new Project(env.creatorTools, `scope-${sourceIndex}-${caseIndex}`, null);
          project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;

          if (scopeCase.packageFile) {
            project.localFilePath = path.join(root, scopeCase.packageFile);
          } else {
            project.localFolderPath = root + path.sep;
          }

          await project.inferProjectItemsFromFiles();

          const sourceItem = project.getItemByProjectPath(scopeCase.sourcePath(source));
          expect(sourceItem, `the ${source.name} should be inferred`).to.not.equal(undefined);

          if (withIndex) {
            await ProjectItemRelations.calculate(project);
          } else {
            await ProjectItemRelations.calculateForItem(sourceItem!);
          }

          const unresolvedItemLinks = (sourceItem!.unfulfilledRelationships ?? [])
            .filter((relationship) => relationship.itemType === ProjectItemType.itemTypeBehavior)
            .map((relationship) => relationship.path);

          expect(unresolvedItemLinks).to.deep.equal(scopeCase.resolves ? [] : [BlockId]);
          const blockLinks = (sourceItem!.childItems ?? []).filter(
            (relationship) => relationship.childItem.itemType === ProjectItemType.blockTypeBehavior
          );
          expect(blockLinks).to.have.lengthOf(source.name === "recipe" && scopeCase.resolves ? 1 : 0);
        });
      }
    });
  });
});

describe("block item definition lookup", () => {
  it("uses the parsed identifier, not the filename or a different namespace, in both lookup modes", async () => {
    for (const [content, resolves] of [
      [blockJson, true],
      [json({ "minecraft:block": { description: { identifier: "other:glow_block" } } }), false],
      [json({ "minecraft:block": { components: {} } }), false],
      ['{"minecraft:block":', false],
    ] as const) {
      const file = new ZipStorage().rootFolder.ensureFile("glow_block.json");
      file.setContent(content);
      const block = createStubProjectItem({ itemType: ProjectItemType.blockTypeBehavior, file });
      const project = createStubProject([block]);
      const source = createStubProjectItem({ project });
      const index = new RelationsIndex();
      await index.build(project);

      expect(await BlockTypeDefinition.findAvailableBlock(source, BlockId, index)).to.equal(
        resolves ? block : undefined
      );
      expect(await BlockTypeDefinition.findAvailableBlock(source, BlockId)).to.equal(resolves ? block : undefined);
    }
  });
});

describe("block item links in uploaded add-on roots", () => {
  async function openArchive(file: IFile | undefined) {
    assert(file, "the fixture archive should exist");
    const root = await StorageUtilities.getFileStorageFolder(file);
    assert(root && typeof root !== "string", "the fixture archive should open");
    return root;
  }

  for (const scenario of [
    { name: "resolves a declared embedded-pack dependency", depends: true, backup: false, resolves: true },
    { name: "rejects an embedded pack without a dependency", depends: false, backup: false, resolves: false },
    { name: "rejects a dependency found only in a nested backup", depends: true, backup: true, resolves: false },
  ]) {
    it(scenario.name, async () => {
      const savedItemIds = Database.vanillaItemIds;
      const savedIndex = Database.vanillaContentIndex;
      Database.vanillaItemIds = new Set();
      Database.vanillaContentIndex = new ContentIndex();

      try {
        for (const source of sources) {
          const uploadedFile = new ZipStorage().rootFolder.ensureFile("uploaded.mcaddon");
          uploadedFile.setContent(
            archiveBytes({
              "main_bp.mcpack": archivedMain(source, ...(scenario.depends ? [CoreUuid] : [])),
              ...(scenario.backup
                ? { "backup.mcaddon": archiveBytes({ "core_bp.mcpack": archivedCore() }) }
                : { "core_bp.mcpack": archivedCore() }),
            })
          );
          const uploadedRoot = await openArchive(uploadedFile);
          const mainRoot = await openArchive(uploadedRoot.files["main_bp.mcpack"]);
          const coreParent = scenario.backup ? await openArchive(uploadedRoot.files["backup.mcaddon"]) : uploadedRoot;
          const coreRoot = await openArchive(coreParent.files["core_bp.mcpack"]);
          const items: ProjectItem[] = [];
          const project = createStubProject(items, [], { projectFolder: uploadedRoot });
          expect(project.projectCabinetFile).to.equal(null);
          expect(project.projectFolder).to.equal(uploadedRoot.storage.rootFolder);
          expect(uploadedRoot.storage.containerFile).to.equal(uploadedFile);

          for (const root of [mainRoot, coreRoot]) {
            const file = root.files["manifest.json"];
            assert(file);
            await file.loadContent();
            items.push(
              createStubProjectItem({
                project,
                itemType: ProjectItemType.behaviorPackManifestJson,
                projectPath: file.getFolderRelativePath(uploadedRoot),
                file,
                getJsonObject: async () => StorageUtilities.getJsonObject(file),
              })
            );
          }

          const blockFile = await coreRoot.getFileFromRelativePath("/blocks/glow.json");
          assert(blockFile);
          const blockItem = createStubProjectItem({
            project,
            itemType: ProjectItemType.blockTypeBehavior,
            projectPath: blockFile.getFolderRelativePath(uploadedRoot),
            file: blockFile,
          });
          items.push(blockItem);
          const sourceFile = await mainRoot.getFileFromRelativePath("/" + source.packPath);
          assert(sourceFile);
          const sourceItem = createStubProjectItem({
            project,
            itemType: source.name === "recipe" ? ProjectItemType.recipeBehavior : ProjectItemType.lootTableBehavior,
            projectPath: sourceFile.getFolderRelativePath(uploadedRoot),
            file: sourceFile,
          });
          const children: ProjectItem[] = [];
          const unresolved: string[] = [];
          sourceItem.addChildItem = (child) => {
            children.push(child);
          };
          sourceItem.addUnfulfilledRelationship = (id) => {
            unresolved.push(id);
          };
          const index = new RelationsIndex();
          await index.build(project);

          for (const withIndex of [true, false]) {
            children.length = 0;
            unresolved.length = 0;
            await ProjectItemRelations.calculateForItem(sourceItem, withIndex ? index : undefined);
            const context = `${source.name}, ${withIndex ? "index" : "scan"}`;
            expect(unresolved, context).to.deep.equal(scenario.resolves ? [] : [BlockId]);
            expect(children, context).to.deep.equal(scenario.resolves && source.name === "recipe" ? [blockItem] : []);
          }
        }
      } finally {
        Database.vanillaItemIds = savedItemIds;
        Database.vanillaContentIndex = savedIndex;
      }
    });
  }
});
