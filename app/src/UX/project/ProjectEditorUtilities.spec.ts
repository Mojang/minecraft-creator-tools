// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import AppServiceProxy from "../../core/AppServiceProxy";
import CreatorTools from "../../app/CreatorTools";
import Project from "../../app/Project";
import ProjectExporter from "../../app/ProjectExporter";
import ProjectStandard from "../../app/ProjectStandard";
import { StatusType } from "../../app/Status";
import ZipStorage from "../../storage/ZipStorage";
import ProjectEditorUtilities from "./ProjectEditorUtilities";

describe("ProjectEditorUtilities.launchMcAddonExport", () => {
  const originalEnsureIsStandard = ProjectStandard.ensureIsStandard;
  const originalPrepareProject = ProjectExporter.prepareProject;
  let creatorTools: CreatorTools;

  beforeEach(() => {
    creatorTools = new CreatorTools(new ZipStorage(), new ZipStorage(), [], null, null, null, null);
  });

  afterEach(() => {
    AppServiceProxy.onMessage.unsubscribe(creatorTools._handleMessageFromAppService);
    ProjectStandard.ensureIsStandard = originalEnsureIsStandard;
    ProjectExporter.prepareProject = originalPrepareProject;
  });

  it("reports a failed build once, as a visible status message, and leaves no operation active", async () => {
    const project = {
      name: "Broken Add-On",
      loc: { getTokenValue: async (name: string) => name },
    } as unknown as Project;
    ProjectStandard.ensureIsStandard = async () => {};
    ProjectExporter.prepareProject = async () => undefined;

    const exported = await ProjectEditorUtilities.launchMcAddonExport(creatorTools, project);

    expect(exported).to.equal(false);
    expect(creatorTools.activeOperations).to.deep.equal([]);
    // The collapsed status area skips operations that ended with errors, so the failure
    // must be a plain message to be seen.
    expect(
      creatorTools.status
        .filter((status) => status.type !== StatusType.operationStarted)
        .map((status) => [status.type, status.message])
    ).to.deep.equal([
      [StatusType.message, "Export of 'Broken Add-On' as MCAddon failed: the project's scripts could not be built."],
    ]);
  });
});
