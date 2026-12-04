// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import CreatorToolsHost from "../app/CreatorToolsHost";
import { expect } from "chai";
import CreatorTools from "../app/CreatorTools";
import Project from "../app/Project";
import { createExtensionProject } from "./ExtensionProject";

describe("createExtensionProject", () => {
  const creatorTools = {} as CreatorTools;
  const originalRandom = CreatorToolsHost.generateCryptoRandomNumber;

  before(() => {
    CreatorToolsHost.generateCryptoRandomNumber = (toVal: number) => Math.floor(Math.random() * toVal);
  });

  after(() => {
    CreatorToolsHost.generateCryptoRandomNumber = originalRandom;
  });

  it("skips the world-data block scan in background validation", () => {
    expect(createExtensionProject(creatorTools, "ext").indevInfoSet.skipWorldDataBlockCounts).to.equal(true);
    expect(new Project(creatorTools, "plain", null).indevInfoSet.skipWorldDataBlockCounts).to.equal(false);
  });
});
