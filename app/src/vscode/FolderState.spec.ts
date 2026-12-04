// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { EventDispatcher } from "ste-events";
import Storage from "../storage/Storage";
import { createFolderState } from "./FolderState";

class FakeProject {
  onItemAdded = new EventDispatcher<FakeProject, string>();
  disposed = false;
  storage: Storage;
  private _unsubscribe: () => void;

  constructor(storage: Storage) {
    this.storage = storage;
    this._unsubscribe = storage.onFileAdded.subscribe(() => {});
  }

  dispose() {
    this.disposed = true;
    this._unsubscribe();
  }
}

function storageListenerCount(storage: Storage) {
  return storage.onFileAdded.count + storage.onFileRemoved.count + storage.onFileContentsUpdated.count;
}

describe("createFolderState", () => {
  it("releases every failed attempt so only the successful setup keeps listeners and a watcher", async () => {
    const storages: Storage[] = [];
    const projects: FakeProject[] = [];
    let activeWatchers = 0;
    let failuresLeft = 3;

    const setUp = () =>
      createFolderState<Storage, FakeProject>({
        createStorage: () => {
          const storage = new Storage();
          storages.push(storage);
          activeWatchers++;
          return [storage, () => activeWatchers--];
        },
        registerStorage: (storage) => {
          const unsubscribers = [
            storage.onFileAdded.subscribe(() => {}),
            storage.onFileRemoved.subscribe(() => {}),
            storage.onFileContentsUpdated.subscribe(() => {}),
          ];
          return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
        },
        createProject: (storage) => {
          const project = new FakeProject(storage);
          projects.push(project);
          return project;
        },
        watchProject: (project) => project.onItemAdded.subscribe(() => {}),
        inferProject: async () => {
          if (failuresLeft-- > 0) {
            throw new Error("inference failed");
          }
        },
      });

    for (let attempt = 0; attempt < 3; attempt++) {
      await setUp().then(
        () => expect.fail("setup should have failed"),
        (error) => expect(error.message).to.equal("inference failed")
      );
    }
    const state = await setUp();

    expect(projects.map((project) => project.disposed)).to.deep.equal([true, true, true, false]);
    expect(projects.slice(0, 3).map((project) => project.onItemAdded.count)).to.deep.equal([0, 0, 0]);
    expect(storages.slice(0, 3).map(storageListenerCount)).to.deep.equal([0, 0, 0]);
    expect(storageListenerCount(state.storage)).to.equal(4);
    expect(state.project!.onItemAdded.count).to.equal(1);
    expect(activeWatchers).to.equal(1);
  });
});
