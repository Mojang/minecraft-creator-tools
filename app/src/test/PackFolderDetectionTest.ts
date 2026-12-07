// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Validating a pack folder directly (its folder name gives no pack hint) relies on the folder's contents
 * and manifest to tell a behavior pack from a resource pack. A pack with only blocks/ or items/ is a
 * behavior pack; resource packs can also have items/, so the manifest's module type decides first.
 */

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import { ProjectItemType } from "../app/IProjectItemData";
import TestPaths, { ITestEnvironment } from "./TestPaths";
import { bpManifest, json, rpManifest } from "./validationRulePairs/PairFixtureBuilders";

const OutputRoot = path.join(TestPaths.appRoot, "debugoutput", "pack-folder-detection");

const itemJson = json({
  format_version: "1.21.100",
  "minecraft:item": { description: { identifier: "demo:ruby" }, components: {} },
});

const cases: { name: string; files: { [relativePath: string]: string }; expected: ProjectItemType }[] = [
  {
    name: "a pack with only blocks/ and a data module is a behavior pack",
    files: {
      "manifest.json": json(bpManifest()),
      "blocks/ruby_block.json": json({
        format_version: "1.21.100",
        "minecraft:block": { description: { identifier: "demo:ruby_block" }, components: {} },
      }),
    },
    expected: ProjectItemType.behaviorPackManifestJson,
  },
  {
    name: "a pack with only items/ and a manifest without modules is a behavior pack",
    files: { "manifest.json": json({ ...bpManifest(), modules: undefined }), "items/ruby.json": itemJson },
    expected: ProjectItemType.behaviorPackManifestJson,
  },
  {
    name: "a pack with only items/ and a resources module stays a resource pack",
    files: { "manifest.json": json(rpManifest()), "items/ruby.json": itemJson },
    expected: ProjectItemType.resourcePackManifestJson,
  },
  {
    name: "a resources module still wins over a data module",
    files: {
      "manifest.json": json(rpManifest({ modules: [...rpManifest().modules, ...bpManifest().modules] })),
      "items/ruby.json": itemJson,
    },
    expected: ProjectItemType.resourcePackManifestJson,
  },
  {
    name: "a data module decides without a folder hint, even with a malformed module and header",
    files: {
      "manifest.json": json({
        ...bpManifest({ headerExtras: { name: 42 } }),
        modules: [null, ...bpManifest().modules],
      }),
      "dialogue/greeting.json": json({ format_version: "1.17.0", "minecraft:npc_dialogue": { scenes: [] } }),
    },
    expected: ProjectItemType.behaviorPackManifestJson,
  },
];

describe("pack folder detection without a pack-like folder name", function () {
  this.timeout(30000);

  let env: ITestEnvironment;

  before(async () => {
    env = await TestPaths.createTestEnvironment();
  });

  after(() => {
    fs.rmSync(OutputRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  cases.forEach((testCase, index) => {
    it(testCase.name, async () => {
      const root = path.join(OutputRoot, `case${index}`, "fungi");
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

      for (const [relativePath, content] of Object.entries(testCase.files)) {
        const target = path.join(root, ...relativePath.split("/"));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }

      const project = new Project(env.creatorTools, `pack-detection-${index}`, null);
      project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
      project.localFolderPath = root + path.sep;

      await project.inferProjectItemsFromFiles();

      expect(project.getItemByProjectPath("/manifest.json")?.itemType).to.equal(testCase.expected);
    });
  });
});
