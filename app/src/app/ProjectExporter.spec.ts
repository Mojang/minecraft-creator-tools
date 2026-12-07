// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import AppServiceProxy from "../core/AppServiceProxy";
import CreatorTools from "./CreatorTools";
import CreatorToolsHost from "./CreatorToolsHost";
import Project from "./Project";
import ProjectBuild from "./ProjectBuild";
import ProjectExporter, { FolderDeploy } from "./ProjectExporter";
import ZipStorage from "../storage/ZipStorage";

describe("ProjectExporter.generateMCAddonAsZip", () => {
  const originalPrepareProject = ProjectExporter.prepareProject;
  const originalDeployProjectPacks = ProjectExporter.deployProjectPacks;
  let creatorTools: CreatorTools;

  beforeEach(() => {
    creatorTools = new CreatorTools(new ZipStorage(), new ZipStorage(), [], null, null, null, null);
  });

  afterEach(() => {
    AppServiceProxy.onMessage.unsubscribe(creatorTools._handleMessageFromAppService);
    ProjectExporter.prepareProject = originalPrepareProject;
    ProjectExporter.deployProjectPacks = originalDeployProjectPacks;
  });

  // A leaked operation keeps the status area's progress bar on screen indefinitely.
  type Outcome = { resolved: unknown } | { rejected: unknown };
  const buildError = new Error("build crashed");
  const cases: { name: string; build: ProjectBuild | undefined | Error; expectOutcome: (outcome: Outcome) => void }[] =
    [
      {
        name: "the export succeeds",
        build: {} as ProjectBuild,
        expectOutcome: (outcome) => expect((outcome as { resolved: unknown }).resolved).to.be.instanceOf(Uint8Array),
      },
      {
        name: "the build fails",
        build: undefined,
        expectOutcome: (outcome) => expect(outcome).to.deep.equal({ resolved: undefined }),
      },
      {
        name: "preparing the project throws",
        build: buildError,
        expectOutcome: (outcome) => expect(outcome).to.have.property("rejected", buildError),
      },
    ];

  for (const { name, build, expectOutcome } of cases) {
    it(`ends its status operation when ${name}`, async () => {
      const activeOperationsDuringBuild: number[] = [];
      ProjectExporter.prepareProject = async () => {
        activeOperationsDuringBuild.push(creatorTools.activeOperations.length);
        if (build instanceof Error) {
          throw build;
        }
        return build;
      };
      ProjectExporter.deployProjectPacks = async () => {};

      let outcome: Outcome;
      try {
        outcome = {
          resolved: await ProjectExporter.generateMCAddonAsZip(creatorTools, { name: "Export Test" } as Project, false),
        };
      } catch (e) {
        outcome = { rejected: e };
      }

      expect(activeOperationsDuringBuild).to.deep.equal([1]);
      expectOutcome(outcome);
      expect(creatorTools.activeOperations).to.deep.equal([]);
    });
  }
});

describe("ProjectExporter.deployProjectPacks", () => {
  let originalRandom: typeof CreatorToolsHost.generateCryptoRandomNumber;

  before(() => {
    originalRandom = CreatorToolsHost.generateCryptoRandomNumber;
    CreatorToolsHost.generateCryptoRandomNumber = (toVal: number) => Math.floor(Math.random() * toVal);
  });

  after(() => {
    CreatorToolsHost.generateCryptoRandomNumber = originalRandom;
  });

  const behaviorPackManifest = JSON.stringify({
    format_version: 2,
    header: { name: "Pack", uuid: "0b0e5f0e-5b8c-4bd3-9a3d-8a5d7c5f1e01", version: [1, 0, 0] },
    modules: [{ type: "script", language: "javascript", entry: "scripts/main.js", version: [1, 0, 0] }],
  });

  const layouts: {
    name: string;
    files: { [path: string]: string };
    bundleWasBuilt: boolean;
    packScripts: { [name: string]: string };
  }[] = [
    {
      // A restored backup holds the dist/ and lib/ build folders, and a .js an earlier build left in scripts/.
      // Only the bundle this build wrote replaces a file from scripts/; other files in dist/scripts/ don't.
      name: "a restored project",
      bundleWasBuilt: true,
      files: {
        "/behavior_packs/restored/manifest.json": behaviorPackManifest,
        "/scripts/main.ts": "export const source = 1;",
        "/scripts/main.js": "// stale",
        "/scripts/helper.js": "// current helper",
        "/dist/scripts/main.js": "// built",
        "/dist/scripts/helper.js": "// stale helper",
        "/lib/scripts/main.js": "// editor output",
      },
      packScripts: { "helper.js": "// current helper", "main.js": "// built" },
    },
    {
      name: "a project that is itself the behavior pack",
      bundleWasBuilt: true,
      files: {
        "/manifest.json": behaviorPackManifest,
        "/scripts/main.ts": "export const source = 1;",
        "/scripts/helper.js": "// current helper",
        "/dist/scripts/main.js": "// built",
        "/dist/scripts/helper.js": "// stale helper",
      },
      packScripts: { "helper.js": "// current helper", "main.js": "// built" },
    },
    {
      // Without a bundle from this build, nothing an earlier build left in dist/scripts/ is copied: it can be out of date.
      name: "a project whose build wrote no bundle",
      bundleWasBuilt: false,
      files: {
        "/behavior_packs/pack/manifest.json": behaviorPackManifest,
        "/behavior_packs/pack/scripts/helper.js": "// authored helper",
        "/scripts/main.ts": "export const source = 1;",
        "/scripts/main.js": "// authored",
        "/dist/scripts/main.js": "// earlier build",
        "/dist/scripts/helper.js": "// earlier helper",
        "/dist/scripts/removed.js": "// a file the project no longer has",
      },
      packScripts: { "helper.js": "// authored helper", "main.js": "// authored" },
    },
  ];

  for (const { name, files, bundleWasBuilt, packScripts } of layouts) {
    it(`copies the build output of ${name} into the pack, not its TypeScript source`, async () => {
      const creatorTools = new CreatorTools(new ZipStorage(), new ZipStorage(), [], null, null, null, null);

      try {
        const project = new Project(creatorTools, "Exported", null);
        const projectFolder = new ZipStorage().rootFolder;

        for (const path in files) {
          (await projectFolder.ensureFileFromRelativePath(path)).setContent(files[path]);
        }

        project.setProjectFolder(projectFolder);
        await project.inferProjectItemsFromFiles();

        const build = new ProjectBuild(project);
        build.emittedEntryPath = bundleWasBuilt ? "/main.js" : undefined;

        const target = new ZipStorage().rootFolder;
        await ProjectExporter.deployProjectPacks(project, build, target, undefined, FolderDeploy.noFolders);

        const behaviorPackName = Object.keys(target.folders).find((folderName) => folderName.endsWith("_bp"));
        const scriptFiles = target.folders[behaviorPackName ?? ""]?.folders["scripts"]?.files ?? {};
        const scripts: { [name: string]: unknown } = {};

        for (const fileName in scriptFiles) {
          scripts[fileName] = scriptFiles[fileName]?.content;
        }

        expect(scripts).to.deep.equal(packScripts);
      } finally {
        AppServiceProxy.onMessage.unsubscribe(creatorTools._handleMessageFromAppService);
      }
    });
  }
});
