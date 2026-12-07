// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Tests how a project picks its default behavior, resource, and design pack folders, which is where tools such as
 * designModel write. Only the project's own folders and manifests count, not the folders above it.
 */

import "./CreatorToolsHost";
import { expect } from "chai";
import "mocha";
import Project from "./Project";
import Storage from "../storage/Storage";
import IFolder from "../storage/IFolder";
import TestPaths from "../test/TestPaths";
import ProjectItemUtilities from "./ProjectItemUtilities";

function manifest(moduleType: string) {
  return JSON.stringify({ format_version: 2, header: { name: moduleType }, modules: [{ type: moduleType }] });
}

async function addPacks(folder: IFolder, packs: { [packPath: string]: string }) {
  for (const packPath in packs) {
    const file = await folder.ensureFileFromRelativePath(packPath + "manifest.json");
    file.setContent(manifest(packs[packPath]));
  }
}

/**
 * A project in an in-memory storage, at `projectPath` inside it, with packs at the given paths and module types,
 * and optionally an archive at `archivePath` in the project holding `archivePacks`.
 */
async function createProject(
  projectPath: string,
  packs: { [packPath: string]: string },
  archive?: { archivePath: string; archivePacks: { [packPath: string]: string } }
) {
  const env = await TestPaths.createTestEnvironment();
  const storage = new Storage();
  const projectFolder = await storage.rootFolder.ensureFolderFromRelativePath(projectPath, true);

  if (archive) {
    const archiveStorage = new Storage();
    await addPacks(archiveStorage.rootFolder, archive.archivePacks);
    (await projectFolder.ensureFileFromRelativePath(archive.archivePath)).fileContainerStorage = archiveStorage;
  }

  await addPacks(projectFolder, packs);

  const project = new Project(env.creatorTools, "demo", null);
  project.setProjectFolder(projectFolder);
  return { project, storage };
}

describe("Project default pack folders", function () {
  for (const parent of ["/design-model-run/work/", "/resources/", "/my_rpg_addons/"]) {
    it(`don't depend on a folder above the project named ${parent}`, async function () {
      const projectPath = `${parent}my-addon/`;
      const { project } = await createProject(projectPath, {
        "/behavior_packs/demo/": "data",
        "/resource_packs/demo/": "resources",
      });

      expect((await project.ensureDefaultBehaviorPackFolder()).storageRelativePath).to.equal(
        `${projectPath}behavior_packs/demo/`
      );
      expect((await project.ensureDefaultResourcePackFolder()).storageRelativePath).to.equal(
        `${projectPath}resource_packs/demo/`
      );
      expect((await project.ensureDefaultDesignPackFolder()).storageRelativePath).to.match(
        new RegExp(`^${projectPath}design_packs/[^/]+/$`)
      );
    });
  }

  it("go by the manifest's module types for packs outside behavior_packs and resource_packs", async function () {
    const { project } = await createProject("/my-addon/", {
      "/packs/visuals/": "resources",
      "/packs/logic/": "data",
    });

    expect((await project.ensureDefaultBehaviorPackFolder()).storageRelativePath).to.equal("/my-addon/packs/logic/");
    expect((await project.ensureDefaultResourcePackFolder()).storageRelativePath).to.equal("/my-addon/packs/visuals/");
  });

  it("come from the project's own packs, not copies in an archive saved in the project", async function () {
    // The archive is added first, so it would be walked before the project's own packs.
    const { project, storage } = await createProject(
      "/my-addon/",
      { "/behavior_packs/real_bp/": "data", "/resource_packs/real_rp/": "resources" },
      {
        archivePath: "/dist/packages/a.mcaddon",
        archivePacks: {
          "/behavior_packs/a_bp/": "data",
          "/resource_packs/a_rp/": "resources",
          "/design_packs/a_dp/": "",
        },
      }
    );

    expect((await project.ensureDefaultBehaviorPackFolder()).storageRelativePath).to.equal(
      "/my-addon/behavior_packs/real_bp/"
    );
    expect((await project.ensureDefaultResourcePackFolder()).storageRelativePath).to.equal(
      "/my-addon/resource_packs/real_rp/"
    );
    const accessoryFolder = await project.ensureProjectItemAccessoryFolder();
    expect(accessoryFolder.storage).to.equal(storage);
    expect(accessoryFolder.storageRelativePath).to.match(/^\/my-addon\/design_packs\/[^/]+\/project_item_data\/$/);
  });

  const runtimePackCases: { name: string; packs: { [packPath: string]: string }; extraFile?: string }[] = [
    { name: "a pack in a folder named design-assets", packs: { "/design-assets/gameplay/": "data" } },
    {
      name: "a project_item_data folder that's itself a resource pack",
      packs: { "/resource_packs/demo/": "resources", "/design_packs/x_dp/project_item_data/": "resources" },
    },
    {
      name: "a design-named folder inside one, even with a project_item_data folder already there",
      packs: { "/resource_packs/demo/": "resources", "/resource_packs/demo/design-assets/": "" },
      extraFile: "/resource_packs/demo/design-assets/project_item_data/old/model_design.json",
    },
  ];

  for (const testCase of runtimePackCases) {
    it(`keep design files out of a pack the game loads: ${testCase.name}`, async function () {
      const { project, storage } = await createProject("/my-addon/", testCase.packs);
      if (testCase.extraFile) {
        (await storage.rootFolder.ensureFileFromRelativePath("/my-addon" + testCase.extraFile)).setContent("{}");
      }
      await project.inferProjectItemsFromFiles();

      const accessoryFolder = (await project.ensureProjectItemAccessoryFolder()).storageRelativePath;
      expect(accessoryFolder).to.match(/^\/my-addon\/design_packs\/[^/]+\/project_item_data\/$/);
      expect(accessoryFolder).to.not.equal("/my-addon/design_packs/x_dp/project_item_data/");
    });
  }

  it("keep design files out of a pack the game loads anywhere under project_item_data", async function () {
    const { project, storage } = await createProject("/my-addon/", {
      "/behavior_packs/b/": "data",
      "/resource_packs/r/": "resources",
    });
    (await storage.rootFolder.ensureFileFromRelativePath("/my-addon/behavior_packs/b/entities/x.json")).setContent(
      "{}"
    );
    await project.inferProjectItemsFromFiles();
    const item = project.items.find((candidate) => candidate.projectPath?.endsWith("/entities/x.json"))!;
    const itemFolder = await (
      await project.ensureProjectItemAccessoryFolder()
    ).ensureFolderFromRelativePath(ProjectItemUtilities.getAccessoryFolderPathFromFilePath(item));
    (await itemFolder.ensureFileFromRelativePath("/manifest.json")).setContent(manifest("resources"));

    let error: Error | undefined;
    try {
      await item.ensureAccessoryFolder();
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).to.contain("inside a pack the game loads");
  });

  it("keep using the design folder an earlier save made in a project that's itself a resource pack", async function () {
    // Before design files were kept out of packs, a project folder that was a pack got design_packs/ inside it.
    const { project, storage } = await createProject("/my-addon/", { "/": "resources" });
    (
      await storage.rootFolder.ensureFileFromRelativePath("/my-addon/design_packs/x_dp/project_item_data/a/b.json")
    ).setContent("{}");
    await project.inferProjectItemsFromFiles();

    expect((await project.ensureProjectItemAccessoryFolder()).storageRelativePath).to.equal(
      "/my-addon/design_packs/x_dp/project_item_data/"
    );
  });
});
