// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import localforage from "localforage";
import BrowserFolder from "./BrowserFolder";
import BrowserStorage from "./BrowserStorage";

// Stands in for IndexedDB, which every tab of the site shares.
const memory = new Map<string, unknown>();
const memoryDriver = {
  _driver: "mctoolsMemoryTestDriver",
  _support: true,
  _initStorage: async () => {},
  clear: async () => memory.clear(),
  getItem: async (key: string) => (memory.has(key) ? memory.get(key) : null),
  iterate: async () => undefined,
  key: async (index: number) => [...memory.keys()][index],
  keys: async () => [...memory.keys()],
  length: async () => memory.size,
  removeItem: async (key: string) => {
    memory.delete(key);
  },
  setItem: async (key: string, value: unknown) => {
    memory.set(key, value);
    return value;
  },
};

describe("BrowserFolder project list saved from two tabs", () => {
  const wasConfigured = BrowserStorage.isConfigured;

  before(async () => {
    // Configuring would point localforage at IndexedDB, which Node.js doesn't have.
    BrowserStorage.isConfigured = true;
    await localforage.defineDriver(memoryDriver as unknown as LocalForageDriver);
    await localforage.setDriver(memoryDriver._driver);
  });

  after(() => {
    BrowserStorage.isConfigured = wasConfigured;
  });

  beforeEach(() => memory.clear());

  async function openProjectList() {
    const folder = new BrowserStorage("mctprefs").rootFolder.ensureFolder("projects") as BrowserFolder;
    folder.mergesListingOnSave = true;
    await folder.load();
    return folder;
  }

  async function addProject(folder: BrowserFolder, name: string) {
    const file = folder.ensureFile(name);
    file.setContent("{}");
    await file.saveContent();
  }

  it("keeps the projects another tab added, and leaves out the ones this tab deleted", async () => {
    const firstTab = await openProjectList();
    const secondTab = await openProjectList();

    await addProject(firstTab, "Alpha.json");
    await addProject(secondTab, "Beta.json");
    await addProject(firstTab, "Gamma.json");
    await firstTab.deleteFile("Alpha.json");

    const laterTab = await openProjectList();

    expect(Object.keys(laterTab.files).sort()).to.deep.equal(["Beta.json", "Gamma.json"]);
  });
});
