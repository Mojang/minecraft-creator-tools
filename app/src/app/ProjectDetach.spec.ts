// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "./CreatorToolsHost";
import { expect } from "chai";
import "mocha";
import Project from "./Project";
import Storage from "../storage/Storage";
import TestPaths from "../test/TestPaths";

function storageListenerCount(storage: Storage) {
  return (
    storage.onFileAdded.count +
    storage.onFileRemoved.count +
    storage.onFileContentsUpdated.count +
    storage.rootFolder.onChildFolderMoved.count
  );
}

describe("Project.detachFromProjectFolder", () => {
  it("releases a discarded project's storage listeners without disposing the shared folder", async () => {
    const env = await TestPaths.createTestEnvironment();
    const storage = new Storage();
    const baseline = storageListenerCount(storage);

    for (let attempt = 0; attempt < 3; attempt++) {
      const failed = new Project(env.creatorTools, "failed", null);
      failed.setProjectFolder(storage.rootFolder);
      failed.detachFromProjectFolder();
      expect(storageListenerCount(storage)).to.equal(baseline);
    }

    const kept = new Project(env.creatorTools, "kept", null);
    kept.setProjectFolder(storage.rootFolder);
    expect(storageListenerCount(storage)).to.equal(baseline + 4);
    expect(storage.rootFolder.isDisposed).to.equal(false);
  });
});

describe("Project container storage listeners", () => {
  async function createProjectWithContainer(env: Awaited<ReturnType<typeof TestPaths.createTestEnvironment>>) {
    const storage = new Storage();
    const containerFile = storage.rootFolder.ensureFile("pack.mcpack");
    const containerStorage = new Storage();
    containerFile.fileContainerStorage = containerStorage;

    const project = new Project(env.creatorTools, "withContainer", null);
    project.setProjectFolder(storage.rootFolder);

    const inferContainers = () => (project as any).processProjectFolder(storage.rootFolder, []);

    return { project, containerStorage, inferContainers };
  }

  it("subscribes once per container across repeated inference and releases it on clearFolders, re-root, and dispose", async () => {
    const env = await TestPaths.createTestEnvironment();

    const teardowns: ((project: Project) => void)[] = [
      (project) => project.clearFolders(),
      (project) => project.setProjectFolder(new Storage().rootFolder),
      (project) => project.dispose(),
    ];

    for (const teardown of teardowns) {
      const { project, containerStorage, inferContainers } = await createProjectWithContainer(env);
      const baseline = containerStorage.onFileContentsUpdated.count;

      await inferContainers();
      await inferContainers();
      expect(containerStorage.onFileContentsUpdated.count).to.equal(baseline + 1);

      teardown(project);
      expect(containerStorage.onFileContentsUpdated.count).to.equal(baseline);
    }
  });
});
