// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import AppServiceProxy from "../core/AppServiceProxy";
import CreatorTools from "./CreatorTools";
import { ProjectItemType } from "./IProjectItemData";
import Project from "./Project";
import ProjectBuild from "./ProjectBuild";
import ZipStorage from "../storage/ZipStorage";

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
