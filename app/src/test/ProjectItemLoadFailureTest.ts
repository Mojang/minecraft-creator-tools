// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "../app/CreatorToolsHost";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { ProjectItemStorageType, ProjectItemType } from "../app/IProjectItemData";
import Project from "../app/Project";
import ProjectItem from "../app/ProjectItem";
import MCWorld from "../minecraft/MCWorld";
import ZipStorage from "../storage/ZipStorage";
import TestPaths, { ITestEnvironment } from "./TestPaths";

describe("ProjectItem load failures", function () {
  this.timeout(5000);
  let env: ITestEnvironment;

  before(async () => {
    env = await TestPaths.createTestEnvironment({ contentWebRoot: "" });
  });

  it("rejects all waiting callers with the same error and lets the next load succeed", async () => {
    const item = new ProjectItem(new Project(env.creatorTools, "retry", null));
    const error = new Error("unreadable content");
    let attempts = 0;
    item.loadContentDirect = async () => {
      if (++attempts === 1) {
        throw error;
      }
    };

    const results = await Promise.allSettled([item.loadContent(), item.loadContent()]);
    for (const result of results) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason, error);
    }
    assert.equal(attempts, 1);
    assert.equal(await item.loadContent(), true);
    assert.equal(attempts, 2);
  });

  for (const [name, itemType] of [
    ["world", ProjectItemType.worldFolder],
    ["world.mcworld", ProjectItemType.MCWorld],
    ["world.mctemplate", ProjectItemType.MCTemplate],
  ] as const) {
    it(`rejects repeated loads of a corrupt ${name}`, async () => {
      const zip = new JSZip();
      const folder = itemType === ProjectItemType.worldFolder;
      if (folder) {
        // A root compound with a LevelName tag whose declared value extends past the buffer.
        const body = Buffer.concat([
          Buffer.from([10, 0, 0, 8, 9, 0]),
          Buffer.from("LevelName"),
          Buffer.from([0, 240, 0]),
        ]);
        zip.file(`${name}/level.dat`, Buffer.concat([Buffer.from([10, 0, 0, 0, body.length, 0, 0, 0]), body]));
      } else {
        zip.file(name, new Uint8Array([1, 2, 3]));
      }

      const storage = new ZipStorage();
      await storage.loadFromUint8Array(await zip.generateAsync({ type: "uint8array" }), "package.zip");
      const project = new Project(env.creatorTools, "test", null);
      project.setProjectFolder(storage.rootFolder);
      const item = new ProjectItem(project, {
        name,
        itemType,
        projectPath: "/" + name,
        storageType: folder ? ProjectItemStorageType.folder : ProjectItemStorageType.singleFile,
        variants: {},
        tags: [],
      });

      const error = folder ? /past end of buffer/ : /zip/i;
      await assert.rejects(MCWorld.ensureOnItem(item), error);
      await assert.rejects(item.loadContent(), error);
      assert.equal(item.isContentLoaded, false);
    });
  }
});
