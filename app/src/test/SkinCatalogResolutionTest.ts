// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * How `render skin` and `render skinpack` find a catalog and its textures in a skin-pack project,
 * using an in-memory pack: exact project-relative catalog paths, tolerant catalog JSON, and
 * single-skin lookups that don't load unrelated entries.
 */

import "../app/CreatorToolsHost";
import { expect } from "chai";
import * as path from "path";
import { PNG } from "pngjs";
import NodeStorage from "../local/NodeStorage";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import ZipStorage from "../storage/ZipStorage";
import { resolveSingleSkin, resolveSkinPack } from "../cli/commands/render/SkinRenderSupport";
import { createMockContext, MockLogger } from "./stubs/cli/MockCommandContext";
import TestPaths, { ITestEnvironment } from "./TestPaths";

let env: ITestEnvironment | undefined;

(async () => {
  env = await TestPaths.createTestEnvironment();
})();

const MANIFEST = JSON.stringify({
  format_version: 2,
  header: { name: "Skins", uuid: "4c1a9c3e-0a8e-4c55-9f0e-6a1f2f9b7d01", version: [1, 0, 0] },
  modules: [{ type: "skin_pack", uuid: "4c1a9c3e-0a8e-4c55-9f0e-6a1f2f9b7d02", version: [1, 0, 0] }],
});

function catalog(serializeName: string, skins: object[]) {
  return JSON.stringify({ serialize_name: serializeName, localization_name: serializeName, skins });
}

async function createSkinPack(): Promise<Project> {
  expect(env, "Test environment should be initialized").to.not.equal(undefined);
  const storage = new ZipStorage();
  const write = async (filePath: string, content: string | Uint8Array) => {
    const file = await storage.rootFolder.ensureFileFromRelativePath(filePath);
    file.setContent(content);
    await file.saveContent();
  };
  await write("/manifest.json", MANIFEST);
  // A BOM and a comment, which the skin-pack validator also accepts.
  await write(
    "/skins.json",
    "\uFEFF// root catalog\n" +
      catalog("root_pack", [
        { localization_name: "Ready", geometry: "geometry.humanoid.custom", texture: "ready.png", type: "free" },
        { localization_name: "Broken", geometry: "geometry.humanoid.custom", texture: "missing.png", type: "free" },
      ])
  );
  await write(
    "/Archive/skins.json",
    catalog("archive_pack", [
      { localization_name: "Ready", geometry: "geometry.humanoid.custom", texture: "old.png", type: "free" },
    ])
  );
  await write("/ready.png", PNG.sync.write(new PNG({ width: 64, height: 64 })));
  await write("/Archive/old.png", PNG.sync.write(new PNG({ width: 64, height: 64 })));

  const project = new Project(env!.creatorTools, "skin-catalogs", null);
  project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
  project.setProjectFolder(storage.rootFolder);
  return project;
}

describe("Skin catalog resolution", () => {
  it("prefers the exact catalog path and resolves one skin without loading unrelated entries", async () => {
    const project = await createSkinPack();
    const context = createMockContext();

    for (const catalogPath of ["skins.json", "./skins.json", "/skins.json"]) {
      const resolved = await resolveSingleSkin(context, project, catalogPath, "Ready");
      expect(resolved?.packName, catalogPath).to.equal("root_pack");
      expect(resolved?.skin.texture).to.equal("ready.png");
    }
    expect(context.exitCode).to.equal(0);
    expect((await resolveSingleSkin(context, project, "Archive/skins.json", "Ready"))?.packName).to.equal(
      "archive_pack"
    );
  });

  it("accepts a host path to the catalog and protects the pack's files on disk", async () => {
    const packFolder = TestPaths.sampleContentPath("sample_skins_good");
    const project = new Project(env!.creatorTools, "sample-skins", null);
    project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
    project.setProjectFolder(new NodeStorage(packFolder, "").rootFolder);
    const context = createMockContext({ inputFile: path.join(packFolder, "..", "sample_skins.mcpack") });

    const resolved = await resolveSingleSkin(context, project, path.join(packFolder, "skins.json"), "TestSkin2");
    expect(resolved?.skin.texture).to.equal("alex_skin.png");
    for (const file of ["skins.json", "steve_skin.png", "alex_skin.png"]) {
      expect(resolved?.sourcePaths).to.include(path.join(packFolder, file));
    }
    expect(resolved?.sourcePaths).to.include(path.resolve(packFolder, "..", "sample_skins.mcpack"));
  });

  it("fails the whole pack when one entry's texture is missing", async () => {
    const project = await createSkinPack();
    const log = new MockLogger();
    const context = createMockContext({ log });

    expect(await resolveSkinPack(context, project, "skins.json")).to.equal(undefined);
    expect(context.exitCode).to.not.equal(0);
    expect(log.hasMessage("error", "missing.png")).to.equal(true);
  });
});
