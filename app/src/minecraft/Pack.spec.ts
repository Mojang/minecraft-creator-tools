// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import Pack, { PackType } from "./Pack";
import Project from "../app/Project";
import ProjectItem from "../app/ProjectItem";
import IFolder from "../storage/IFolder";

const PackFolderPath = "/behavior_packs/demo_bp/";

function packWithItems(itemPaths: string[]): Pack {
  const items = itemPaths.map((projectPath) => ({ projectPath, name: projectPath.split("/").pop() }) as ProjectItem);
  const project = { items } as unknown as Project;
  const packItem = { projectPath: PackFolderPath } as ProjectItem;

  return new Pack({} as IFolder, PackType.behavior, project, packItem);
}

describe("Pack", () => {
  describe("isInNestedArchive", () => {
    const cases: { itemPath: string; folderPath: string; expected: boolean }[] = [
      { itemPath: "/behavior_packs/demo_bp/manifest.json", folderPath: PackFolderPath, expected: false },
      { itemPath: "/behavior_packs/demo_bp/blocks/ruby.json", folderPath: PackFolderPath, expected: false },
      { itemPath: "/behavior_packs/demo_bp/demo_bp.mcpack#/manifest.json", folderPath: PackFolderPath, expected: true },
      {
        itemPath: "/behavior_packs/demo_bp/out/demo.mcaddon#/demo_bp/manifest.json",
        folderPath: PackFolderPath,
        expected: true,
      },
      {
        itemPath: "/behavior_packs/demo_bp/backup.zip#/inner.mcpack#/manifest.json",
        folderPath: PackFolderPath,
        expected: true,
      },
      // A "#" in an ordinary folder name isn't an archive boundary.
      { itemPath: "/behavior_packs/demo_bp/notes#/readme.json", folderPath: PackFolderPath, expected: false },
      // A pack that itself lives in an archive still owns the items beside its manifest.
      { itemPath: "/demo.mcaddon#/demo_bp/manifest.json", folderPath: "/demo.mcaddon#/demo_bp/", expected: false },
    ];

    for (const testCase of cases) {
      it(`${testCase.expected ? "treats" : "doesn't treat"} ${testCase.itemPath} as inside a nested archive`, () => {
        assert.strictEqual(Pack.isInNestedArchive(testCase.itemPath, testCase.folderPath), testCase.expected);
      });
    }
  });

  describe("getPackItems", () => {
    it("leaves out the contents of a packaged copy saved inside the pack folder", () => {
      const pack = packWithItems([
        "/behavior_packs/demo_bp/manifest.json",
        "/behavior_packs/demo_bp/blocks/ruby.json",
        "/behavior_packs/demo_bp/demo_bp.mcpack",
        "/behavior_packs/demo_bp/demo_bp.mcpack#/manifest.json",
        "/behavior_packs/demo_bp/demo_bp.mcpack#/blocks/ruby.json",
        "/resource_packs/demo_rp/manifest.json",
      ]);

      assert.deepEqual(
        pack.getPackItems().map((item) => item.projectPath),
        [
          "/behavior_packs/demo_bp/manifest.json",
          "/behavior_packs/demo_bp/blocks/ruby.json",
          "/behavior_packs/demo_bp/demo_bp.mcpack",
        ]
      );
      assert.strictEqual(pack.getManifest().projectPath, "/behavior_packs/demo_bp/manifest.json");
    });
  });
});
