// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import AppServiceProxy from "../core/AppServiceProxy";
import CreatorTools from "./CreatorTools";
import Project from "./Project";
import ProjectBuild from "./ProjectBuild";
import ProjectExporter from "./ProjectExporter";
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
