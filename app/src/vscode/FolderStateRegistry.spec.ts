// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import Storage from "../storage/Storage";
import { createFolderState } from "./FolderState";
import FolderStateRegistry from "./FolderStateRegistry";
import ValidationCache, { IValidatable } from "./ValidationCache";

class FakeProject {
  disposeCount = 0;
  indevInfoSet: IValidatable = {
    completedGeneration: false,
    items: [],
    generateForProject: async () => {},
  };

  dispose() {
    this.disposeCount++;
  }
}

/** Wires createFolderState the way ExtensionManager does, with lookups and a cache to observe. */
function createHarness() {
  const registry = new FolderStateRegistry<{ storage: Storage; project: FakeProject | undefined; dispose(): void }>();
  const cache = new ValidationCache();
  const storageByKey = new Map<string, Storage>();
  const projectByKey = new Map<string, FakeProject>();
  let fileAddedCallbacks = 0;

  const setUp = (key: string, beforeInfer: () => Promise<void> = async () => {}) =>
    registry.ensure(key, () =>
      createFolderState<Storage, FakeProject>({
        createStorage: () => [new Storage(), () => {}],
        registerStorage: (storage) => {
          storageByKey.set(key, storage);
          const unsubscribe = storage.onFileAdded.subscribe(() => fileAddedCallbacks++);
          return () => {
            unsubscribe();
            if (storageByKey.get(key) === storage) {
              storageByKey.delete(key);
            }
          };
        },
        createProject: () => {
          const project = new FakeProject();
          projectByKey.set(key, project);
          return project;
        },
        watchProject: (project) => () => {
          cache.forget(project.indevInfoSet);
          if (projectByKey.get(key) === project) {
            projectByKey.delete(key);
          }
        },
        inferProject: beforeInfer,
      })
    );

  return { registry, cache, storageByKey, projectByKey, setUp, fileAddedCallbacks: () => fileAddedCallbacks };
}

describe("FolderStateRegistry", () => {
  it("releases a removed folder once and sets up a fresh state when it's added again", async () => {
    const harness = createHarness();
    const first = await harness.setUp("folder");
    const firstProject = first.project!;
    await harness.cache.waitForResults(firstProject.indevInfoSet, undefined, new Promise(() => {}));
    expect(harness.cache.has(firstProject.indevInfoSet)).to.equal(true);

    expect(harness.registry.release("folder")).to.equal(true);
    expect(harness.registry.release("folder")).to.equal(false);

    expect(firstProject.disposeCount).to.equal(1);
    expect(first.storage.onFileAdded.count).to.equal(0);
    expect(harness.storageByKey.has("folder")).to.equal(false);
    expect(harness.projectByKey.has("folder")).to.equal(false);
    expect(harness.cache.has(firstProject.indevInfoSet)).to.equal(false);

    const second = await harness.setUp("folder");
    expect(second.project).to.not.equal(firstProject);
    second.storage.notifyFileAdded({} as any);
    expect(harness.fileAddedCallbacks()).to.equal(1);

    harness.registry.releaseAll();
    expect(second.project!.disposeCount).to.equal(1);
    expect(harness.storageByKey.size + harness.projectByKey.size).to.equal(0);
  });

  it("disposes a folder removed while its setup is still running", async () => {
    const harness = createHarness();
    let finishInference!: () => void;
    const pending = harness.setUp("folder", () => new Promise<void>((resolve) => (finishInference = resolve)));
    await Promise.resolve();

    expect(harness.registry.release("folder")).to.equal(false);
    const project = harness.projectByKey.get("folder")!;
    finishInference();

    await pending.then(
      () => expect.fail("setup of a removed folder should be rejected"),
      (error) => expect(error.message).to.contain("removed")
    );
    expect(project.disposeCount).to.equal(1);
    expect(harness.registry.get("folder")).to.equal(undefined);
    expect(harness.storageByKey.size + harness.projectByKey.size).to.equal(0);
  });

  it("gives a folder re-added during a cancelled setup a fresh state that the late teardown leaves alone", async () => {
    const harness = createHarness();
    const finishers: (() => void)[] = [];
    const slowInference = () => new Promise<void>((resolve) => finishers.push(resolve));

    const firstSetup = harness.setUp("folder", slowInference);
    await Promise.resolve();
    const firstProject = harness.projectByKey.get("folder")!;
    harness.registry.release("folder");

    const secondSetup = harness.setUp("folder", slowInference);
    const joined = harness.setUp("folder", slowInference);
    await Promise.resolve();
    expect(joined).to.equal(secondSetup);
    const secondProject = harness.projectByKey.get("folder")!;
    expect(secondProject).to.not.equal(firstProject);

    finishers[0]();
    await firstSetup.then(
      () => expect.fail("the cancelled setup should be rejected"),
      (error) => expect(error.message).to.contain("removed")
    );
    expect(firstProject.disposeCount).to.equal(1);
    expect(harness.projectByKey.get("folder")).to.equal(secondProject);
    expect(harness.storageByKey.has("folder")).to.equal(true);

    finishers[1]();
    const second = await secondSetup;
    expect(second.project).to.equal(secondProject);
    expect(await harness.setUp("folder")).to.equal(second);
    expect(harness.registry.get("folder")).to.equal(second);
    expect(secondProject.disposeCount).to.equal(0);
    expect(finishers.length).to.equal(2);
  });
});
