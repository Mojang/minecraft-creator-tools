// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ProjectItem.getPack() and getPackRelativePath() resolve an item to the pack that holds it. A pack in an archive
 * saved in the project (an .mcpack, or the packs an .mcaddon brings) has its folder at the root of the archive's own
 * storage, so its storage-relative path is "/", a prefix of every path. It mustn't claim the project's unpacked items
 * or another archive's items, or checks that need a pack-relative path, such as unused textures (UNLINK191), skip
 * them.
 */

// Load CreatorToolsHost first. It loads the storage modules in an order that avoids a circular
// import failing ("Class extends value undefined") when this file runs on its own.
import "../app/CreatorToolsHost";
import { expect } from "chai";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import ZipStorage from "../storage/ZipStorage";
import TestPaths from "./TestPaths";
import {
  archiveBytes,
  bpManifest,
  fixtureUuid,
  json,
  pngBytes,
  rpManifest,
} from "./validationRulePairs/PairFixtureBuilders";

const rp = json(rpManifest({ headerUuid: fixtureUuid(0x93), moduleUuid: fixtureUuid(0x94) }));

async function loadProject(name: string, files: { [projectPath: string]: string | Uint8Array }) {
  const env = await TestPaths.createTestEnvironment();
  const storage = new ZipStorage();

  for (const projectPath of Object.keys(files)) {
    const file = await storage.rootFolder.ensureFileFromRelativePath("/" + projectPath);
    file.setContent(files[projectPath]);
    await file.saveContent();
  }

  const project = new Project(env.creatorTools, name, null);
  project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
  project.setProjectFolder(storage.rootFolder);
  await project.inferProjectItemsFromFiles();

  return project;
}

describe("ProjectItem pack resolution", () => {
  it("resolves items to their own pack when pack archives are in the project", async () => {
    // Root-level files are listed before subfolders, so the archives' packs come before the unpacked packs, and
    // the behavior pack archive's before the resource pack archive's. The backup archive inside the resource pack
    // folder is a separate package, whose pack comes after the resource pack's.
    const project = await loadProject("archive-packs", {
      "addon_bp.mcpack": archiveBytes({
        "manifest.json": json(bpManifest({ headerUuid: fixtureUuid(0x95), moduleUuid: fixtureUuid(0x96) })),
      }),
      "addon_rp.mcpack": archiveBytes({
        "manifest.json": json(rpManifest({ headerUuid: fixtureUuid(0x97), moduleUuid: fixtureUuid(0x98) })),
        "textures/menu/archived.png": pngBytes(16, 16),
      }),
      "behavior_packs/test_bp/manifest.json": json(
        bpManifest({ headerUuid: fixtureUuid(0x91), moduleUuid: fixtureUuid(0x92) })
      ),
      "resource_packs/test_rp/manifest.json": rp,
      "resource_packs/test_rp/textures/menu/unpacked.png": pngBytes(16, 16),
      "resource_packs/test_rp/backup.mcpack": archiveBytes({
        "manifest.json": rp,
        "textures/menu/saved.png": pngBytes(16, 16),
      }),
    });

    const expected = [
      ["/resource_packs/test_rp/textures/menu/unpacked.png", "/resource_packs/test_rp/", "/textures/menu/unpacked.png"],
      ["/addon_rp.mcpack#/textures/menu/archived.png", "/addon_rp.mcpack#/", "/textures/menu/archived.png"],
      [
        "/resource_packs/test_rp/backup.mcpack#/textures/menu/saved.png",
        "/resource_packs/test_rp/backup.mcpack#/",
        "/textures/menu/saved.png",
      ],
    ];

    for (const [itemPath, packPath, packRelativePath] of expected) {
      const item = project.getItemByProjectPath(itemPath);
      expect(item, `${itemPath} should be inferred`).to.not.equal(undefined);
      await item!.ensureStorage();

      expect((await item!.getPack())?.folder.getFolderRelativePath(project.projectFolder!), itemPath).to.equal(
        packPath
      );
      expect(await item!.getPackRelativePath(), itemPath).to.equal(packRelativePath);
    }
  });

  it("doesn't resolve an item to a version slice of its pack that doesn't hold it", async () => {
    // The slice's pack is listed under the resource pack's project path, test_rp/, but its folder is test_rp_1.20.50/.
    const project = await loadProject("version-slice-packs", {
      "resource_packs/test_rp_1.20.50/manifest.json": rp,
      "resource_packs/test_rp_1.20.50/textures/menu/sliced.png": pngBytes(16, 16),
      "resource_packs/test_rp/manifest.json": rp,
      "resource_packs/test_rp/textures/menu/unpacked.png": pngBytes(16, 16),
    });

    const item = project.getItemByProjectPath("/resource_packs/test_rp/textures/menu/unpacked.png")!;
    await item.ensureStorage();
    const pack = await item.getPack();

    expect(pack === undefined || (await item.getPackRelativePath()) !== undefined, "the pack holds the file").to.equal(
      true
    );
  });
});
