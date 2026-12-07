// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "../app/CreatorToolsHost";
import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import CreatorTools from "../app/CreatorTools";
import CreatorToolsHost from "../app/CreatorToolsHost";
import { ProjectFocus } from "../app/IProjectData";
import AppServiceProxy from "../core/AppServiceProxy";
import NodeStorage from "../local/NodeStorage";

// Two CreatorTools over the same folders stand in for two browser tabs over one IndexedDB: each lists
// the projects when it loads and keeps that list.
describe("CreatorTools.createNewProject in two tabs", () => {
  const instances: CreatorTools[] = [];
  let originalRandom: typeof CreatorToolsHost.generateCryptoRandomNumber;
  let dataFolder: string;

  beforeEach(() => {
    originalRandom = CreatorToolsHost.generateCryptoRandomNumber;
    CreatorToolsHost.generateCryptoRandomNumber = (toVal: number) => Math.floor(Math.random() * toVal);
    dataFolder = fs.mkdtempSync(path.join(os.tmpdir(), "mct-allocation-"));
  });

  afterEach(() => {
    CreatorToolsHost.generateCryptoRandomNumber = originalRandom;

    for (const creatorTools of instances.splice(0)) {
      AppServiceProxy.onMessage.unsubscribe(creatorTools._handleMessageFromAppService);
    }

    fs.rmSync(dataFolder, { recursive: true, force: true });
  });

  it("gives projects created at the same time in two tabs different names and folders", async () => {
    // Stands in for the browser's Web Locks, which every tab of the site shares.
    let lockTail: Promise<unknown> = Promise.resolve();
    const sharedLock = <T>(work: () => Promise<T>) => {
      const result = lockTail.then(work);
      lockTail = result.catch(() => undefined);
      return result;
    };

    const tabs: CreatorTools[] = [];

    for (let i = 0; i < 2; i++) {
      const creatorTools = new CreatorTools(
        new NodeStorage(path.join(dataFolder, "prefs") + path.sep, ""),
        new NodeStorage(path.join(dataFolder, "projects") + path.sep, ""),
        [],
        null,
        null,
        null,
        null
      );
      instances.push(creatorTools);
      creatorTools.projectAllocationLock = sharedLock;
      await creatorTools.load();
      tabs.push(creatorTools);
    }

    const projects = await Promise.all(
      tabs.map((creatorTools) =>
        creatorTools.createNewProject("Alpha", undefined, undefined, undefined, ProjectFocus.general, false)
      )
    );

    expect(projects.map((project) => project.name).sort()).to.deep.equal(["Alpha", "Alpha 1"]);
    expect((await projects[0].ensureProjectFolder()).fullPath).to.not.equal(
      (await projects[1].ensureProjectFolder()).fullPath
    );
  });
});
