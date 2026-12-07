// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import AppServiceProxy from "../core/AppServiceProxy";
import CreatorTools from "./CreatorTools";
import { ProjectItemType } from "./IProjectItemData";
import Project from "./Project";
import ProjectBuild from "./ProjectBuild";
import ZipStorage from "../storage/ZipStorage";

describe("ProjectBuild.resolveImportPath", () => {
  const cases: [importPath: string, importer: string, resolved: string | undefined][] = [
    ["/main.js", "", "/main.js"],
    ["./lib/greeting", "/main.ts", "/lib/greeting"],
    ["./suffix", "/lib/greeting.ts", "/lib/suffix"],
    ["../util/math.js", "/lib/deep/a.ts", "/lib/util/math.js"],
    [".", "/lib/a.ts", "/lib/"],
    ["..", "/lib/a.ts", "/"],
    ["../helper", "/main.ts", undefined],
    ["/lib/./a/../b", "", "/lib/b"],
    ["/../outside", "", undefined],
    ["@minecraft/math", "/main.ts", "@minecraft/math"],
  ];

  for (const [importPath, importer, resolved] of cases) {
    it(`resolves '${importPath}' imported by '${importer}' to '${resolved}'`, () => {
      expect(ProjectBuild.resolveImportPath(importPath, importer)).to.equal(resolved);
    });
  }
});

describe("ProjectBuild.getSourceCandidates", () => {
  const cases: [path: string, candidates: string[]][] = [
    ["/lib/state.js", ["/lib/state.ts", "/lib/state.js"]],
    ["/v1.2/util", ["/v1.2/util.ts", "/v1.2/util.js", "/v1.2/util/index.ts", "/v1.2/util/index.js"]],
    [
      "/player.service",
      [
        "/player.service",
        "/player.service.ts",
        "/player.service.js",
        "/player.service/index.ts",
        "/player.service/index.js",
      ],
    ],
    ["/", ["/index.ts", "/index.js"]],
  ];

  for (const [path, candidates] of cases) {
    it(`looks for '${path}' in ${candidates.join(", ")}`, () => {
      expect(ProjectBuild.getSourceCandidates(path)).to.deep.equal(candidates);
    });
  }

  it("counts esbuild's UTF-8 byte columns as editor columns", () => {
    // "é" is two bytes in UTF-8 but one character, so the quote at byte 11 is character 10.
    expect(ProjectBuild.getCharacterColumn('const é = "broken";', 11)).to.equal(10);
  });
});

describe("ProjectBuild.build", () => {
  it("ends its status operation when there's nothing to build", async () => {
    const creatorTools = new CreatorTools(new ZipStorage(), new ZipStorage(), [], null, null, null, null);
    // A TypeScript file makes the project buildable, but without a behavior pack there's
    // no script entry to build.
    const project = {
      name: "No Behavior Pack",
      creatorTools,
      projectFolder: new ZipStorage().rootFolder,
      items: [{ itemType: ProjectItemType.ts }],
      getDefaultBehaviorPack: async () => undefined,
    } as unknown as Project;

    try {
      await new ProjectBuild(project).build();

      expect(creatorTools.status.map((status) => status.message)).to.deep.equal(["Script building 'No Behavior Pack'"]);
      expect(creatorTools.activeOperations).to.deep.equal([]);
    } finally {
      AppServiceProxy.onMessage.unsubscribe(creatorTools._handleMessageFromAppService);
    }
  });
});
