// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * How HttpFolder and HttpFile load a folder's index.json and a file's content. Long-running hosts such as
 * mct serve and the MCP server reuse the vanilla pack folders and files, so one that fails to download
 * with a network error, a timeout, a server error, or a malformed index keeps what it had, and a load
 * after a short delay requests it again. Successful loads and terminal errors stay cached.
 *
 * axios.get is replaced with a fake that fails the way axios does, so no request leaves the process.
 */

import { expect } from "chai";
import axios from "axios";
// Load CreatorToolsHost first. It loads the storage modules in an order that avoids a circular
// import failing ("Class extends value undefined") when this file runs on its own.
import "../app/CreatorToolsHost";
import HttpStorage from "../storage/HttpStorage";
import ProjectCreateManager from "../app/ProjectCreateManager";
import IGalleryItem, { GalleryItemType } from "../app/IGalleryItem";

type AxiosGet = typeof axios.get;

/** What axios throws when it can't connect. */
const REFUSED = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

/** What axios throws for an error response. */
function errorResponse(status: number) {
  return Object.assign(new Error("Request failed with status code " + status), { response: { status } });
}

describe("HttpStorage folder and file loads", () => {
  /** What the fake throws for a path, instead of answering. */
  let failures: Record<string, Error>;
  let indexFiles: string[];
  let fileContent: string;
  let requestCount: number;
  let originalGet: AxiosGet;
  let originalAdapter: typeof axios.defaults.adapter;
  let savedContent: unknown;
  let originalNow: typeof Date.now;
  let now: number;
  let indexes: Record<string, unknown>;
  let requestGate: Promise<void> | undefined;
  let saveGate: Promise<void> | undefined;

  beforeEach(() => {
    failures = {};
    indexFiles = ["allay.json"];
    fileContent = "first";
    requestCount = 0;
    originalGet = axios.get;
    originalAdapter = axios.defaults.adapter;
    savedContent = undefined;
    originalNow = Date.now;
    now = 100;
    Date.now = () => now;
    indexes = {};
    requestGate = undefined;
    saveGate = undefined;

    (axios as { get: AxiosGet }).get = (async (url: string) => {
      const path = new URL(url).pathname;
      requestCount++;

      await requestGate;

      if (failures[path]) {
        throw failures[path];
      }

      return {
        status: 200,
        data:
          path in indexes
            ? indexes[path]
            : path === "/index.json"
              ? { files: [...indexFiles], folders: [] }
              : fileContent,
      };
    }) as unknown as AxiosGet;
    axios.defaults.adapter = async (config) => {
      savedContent = config.data;
      await saveGate;
      return { config, status: 200, statusText: "OK", data: "", headers: {} };
    };
  });

  afterEach(() => {
    (axios as { get: AxiosGet }).get = originalGet;
    axios.defaults.adapter = originalAdapter;
    Date.now = originalNow;
  });

  /** A storage that tries a failed request again in the same load without waiting. */
  function createStorage() {
    const storage = new HttpStorage("https://example.test/");
    storage.loadAttemptBackoffMs = 0;

    return storage;
  }

  it("requests an index again after it fails to download, and keeps it once it loads", async () => {
    const storage = createStorage();
    const retryDelayMs = storage.failedLoadRetryDelayMs;
    const folder = storage.rootFolder;
    failures["/index.json"] = REFUSED;

    // Loads that start together share one request and its failure, and a load before the retry delay
    // passes doesn't request the index again.
    await Promise.all([folder.load(), folder.load()]);
    await folder.load();

    expect(requestCount).to.equal(1);
    expect(folder.isLoaded).to.equal(false);
    expect(folder.loadFailed).to.equal(true);

    now += retryDelayMs;
    await folder.load();
    expect(requestCount).to.equal(2);
    expect(folder.isLoaded).to.equal(false);
    now += retryDelayMs - 1;
    await folder.load();
    expect(requestCount).to.equal(2, "Retried before the latest failure's cooldown expired");
    now++;
    delete failures["/index.json"];
    await folder.load();
    await folder.load();

    expect(requestCount).to.equal(3, "Requested a loaded index again");
    expect(folder.loadFailed).to.equal(false);
    expect(folder.fileExists("allay.json")).to.equal(true);

    // A refresh that fails keeps what the folder had, and the first load after the retry delay gets the new index.
    failures["/index.json"] = errorResponse(503);
    await folder.load(true);
    await folder.load();

    expect(requestCount).to.equal(4);
    expect(folder.loadFailed).to.equal(true);
    expect(folder.fileExists("allay.json")).to.equal(true);

    now += retryDelayMs;
    delete failures["/index.json"];
    indexFiles.push("bee.json");
    await folder.load();

    expect(requestCount).to.equal(5);
    expect(folder.loadFailed).to.equal(false);
    expect(folder.fileExists("bee.json")).to.equal(true);
    expect(folder.fileCount).to.equal(2);
  });

  it("requests a file again after it fails to download, and keeps it once it loads", async () => {
    const storage = createStorage();
    const retryDelayMs = storage.failedLoadRetryDelayMs;
    const file = storage.rootFolder.ensureFile("allay.json");
    failures["/allay.json"] = errorResponse(503);

    await Promise.all([file.loadContent(), file.loadContent()]);
    let failedRequestCount = requestCount;
    await file.loadContent();

    expect(requestCount).to.equal(failedRequestCount, "Requested the file again before the retry delay");
    expect(failedRequestCount).to.equal(3, "Each concurrent load must share the same bounded attempts");
    expect(file.isContentLoaded).to.equal(false);

    now += retryDelayMs;
    delete failures["/allay.json"];
    await file.loadContent();
    await file.loadContent();

    expect(requestCount).to.equal(failedRequestCount + 1, "Requested loaded content again");
    expect(file.content).to.equal("first");

    // A refresh that fails keeps the content, and the first load after the retry delay gets the new content.
    failures["/allay.json"] = errorResponse(503);
    await file.loadContent(true);
    failedRequestCount = requestCount;
    await file.loadContent();

    expect(requestCount).to.equal(failedRequestCount, "Requested the file again before the retry delay");
    expect(file.content).to.equal("first");

    now += retryDelayMs;
    delete failures["/allay.json"];
    fileContent = "second";
    await file.loadContent();

    expect(file.content).to.equal("second");
  });

  it("defers retries of local edits until saved, but still honors an explicit refresh", async () => {
    const storage = createStorage();
    storage.readOnly = false;
    const file = storage.rootFolder.ensureFile("content.json");
    await file.loadContent();
    failures["/content.json"] = errorResponse(503);
    await file.loadContent(true);
    const failedRequests = requestCount;
    const loadedAt = file.lastLoadedOrSaved;

    file.setContent("local edit");
    now += storage.failedLoadRetryDelayMs;
    delete failures["/content.json"];
    await file.loadContent();

    expect(file.content).to.equal("local edit");
    expect(file.needsSave).to.equal(true);
    expect(file.lastLoadedOrSaved).to.equal(loadedAt);
    expect(requestCount).to.equal(failedRequests, "An ordinary retry must not fetch over local edits");

    await file.saveContent();
    expect(savedContent).to.equal("local edit");
    expect(file.needsSave).to.equal(false);
    await file.loadContent();
    expect(requestCount).to.equal(failedRequests, "A successful save must cancel the obsolete retry");
    expect(file.content).to.equal("local edit");

    file.setContent("another local edit");
    fileContent = "explicitly refreshed";
    await file.loadContent(true);
    expect(requestCount).to.equal(failedRequests + 1);
    expect(file.content).to.equal("explicitly refreshed");
  });

  for (const status of [200, 404]) {
    it(`preserves edits made during an automatic retry that returns ${status}`, async () => {
      const storage = createStorage();
      storage.readOnly = false;
      const file = storage.rootFolder.ensureFile("content.json");
      await file.loadContent();
      failures["/content.json"] = errorResponse(503);
      await file.loadContent(true);
      const loadedAt = file.lastLoadedOrSaved;
      now += storage.failedLoadRetryDelayMs;
      delete failures["/content.json"];
      if (status !== 200) {
        failures["/content.json"] = errorResponse(status);
      }

      let release!: () => void;
      requestGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const retrying = file.loadContent();
      const waiting = file.loadContent();
      try {
        file.setContent("edited while loading");
      } finally {
        release();
        await Promise.all([retrying, waiting]);
      }

      expect(file.content).to.equal("edited while loading");
      expect(file.needsSave).to.equal(true);
      expect(file.lastLoadedOrSaved).to.equal(loadedAt, "A stale response must not mark the edit saved");
    });
  }

  it("keeps newer edits dirty when a save completes during an older retry", async () => {
    const storage = createStorage();
    storage.readOnly = false;
    const file = storage.rootFolder.ensureFile("content.json");
    await file.loadContent();
    failures["/content.json"] = errorResponse(503);
    await file.loadContent(true);
    now += storage.failedLoadRetryDelayMs;
    delete failures["/content.json"];

    let releaseLoad!: () => void;
    let releaseSave!: () => void;
    requestGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const retrying = file.loadContent();
    file.setContent("sent for saving");
    const saving = file.saveContent();
    try {
      file.setContent("edited again during save");
    } finally {
      releaseSave();
      await saving;
      releaseLoad();
      await retrying;
    }

    expect(savedContent).to.equal("sent for saving");
    expect(file.content).to.equal("edited again during save");
    expect(file.needsSave).to.equal(true);
    const requestsAfterRetry = requestCount;
    await file.saveContent();
    await file.loadContent();
    expect(file.needsSave).to.equal(false);
    expect(requestCount).to.equal(requestsAfterRetry, "A late retry must not revive the saved failure");
  });

  it("waits for in-flight forced refreshes even when older data is cached", async () => {
    const folder = createStorage().rootFolder;
    const file = folder.ensureFile("allay.json");
    await Promise.all([folder.load(), file.loadContent()]);

    let release!: () => void;
    requestGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    indexFiles.push("bee.json");
    fileContent = "second";
    const refreshing = Promise.all([folder.load(true), file.loadContent(true)]);
    let folderReturned = false;
    let fileReturned = false;
    const waiting = Promise.all([
      folder.load().then(() => {
        folderReturned = true;
      }),
      file.loadContent().then(() => {
        fileReturned = true;
      }),
    ]);

    try {
      await Promise.resolve();
      await Promise.resolve();
      expect({ folderReturned, fileReturned }).to.deep.equal({ folderReturned: false, fileReturned: false });
      expect(requestCount).to.equal(4);
    } finally {
      release();
      await Promise.all([refreshing, waiting]);
    }

    expect(folder.fileExists("bee.json")).to.equal(true);
    expect(file.content).to.equal("second");
  });

  it("discards a malformed index atomically, releases waiters, and retries later", async () => {
    const storage = createStorage();
    const folder = storage.rootFolder;
    indexes["/index.json"] = { files: ["ghost.json"], folders: [null] };
    const loading = folder.load();
    const waiting = folder.load();
    await loading;
    await waiting;

    expect(folder.isLoaded).to.equal(false);
    expect(folder.loadFailed).to.equal(true);
    expect(folder.fileCount).to.equal(0, "A partially validated index leaked into the cached tree");
    await folder.load();
    expect(requestCount).to.equal(1);

    now += storage.failedLoadRetryDelayMs;
    delete indexes["/index.json"];
    await folder.load();
    expect(requestCount).to.equal(2);
    expect(folder.loadFailed).to.equal(false);
    expect(folder.fileCount).to.equal(1);
    expect(folder.fileExists("ghost.json")).to.equal(false);

    indexes["/index.json"] = null;
    await folder.load(true);
    expect(folder.loadFailed).to.equal(true);
    expect(folder.fileCount).to.equal(1, "An invalid refresh must preserve the previous tree");
    delete indexes["/index.json"];
    await folder.load(true);
    expect(requestCount).to.equal(4, "A forced load must bypass the failure cooldown");
    expect(folder.loadFailed).to.equal(false);
  });

  it("recovers a nested gallery lookup on the same pack without writing content", async () => {
    const storage = createStorage();
    const pack = storage.rootFolder;
    indexes["/index.json"] = { files: ["allay.json"], folders: ["animations"] };
    indexes["/animations/index.json"] = { files: ["allay.animation.json"], folders: [] };
    failures["/animations/index.json"] = REFUSED;
    const galleryItem: IGalleryItem = {
      id: "example",
      title: "Example",
      description: "",
      type: GalleryItemType.entityType,
      gitHubOwner: "",
      gitHubRepoName: "bedrock-samples",
      thumbnailImage: "",
      fileList: ["/behavior_pack/allay.json", "/behavior_pack/animations/allay.animation.json"],
    };
    const packs = { behaviorPack: pack, resourcePack: pack };

    expect(await ProjectCreateManager.canLoadGalleryTemplateFiles(galleryItem, packs)).to.equal(false);
    const failedRequests = requestCount;
    delete failures["/animations/index.json"];
    now += storage.failedLoadRetryDelayMs - 1;
    expect(await ProjectCreateManager.canLoadGalleryTemplateFiles(galleryItem, packs)).to.equal(false);
    expect(requestCount).to.equal(failedRequests);

    now++;
    expect(await ProjectCreateManager.canLoadGalleryTemplateFiles(galleryItem, packs)).to.equal(true);
    expect(requestCount).to.equal(failedRequests + 2, "Only the failed child index and its file need loading");
    expect(await ProjectCreateManager.canLoadGalleryTemplateFiles(galleryItem, packs)).to.equal(true);
    expect(requestCount).to.equal(failedRequests + 2, "Successful source content must remain cached");
    expect(pack.folders["animations"]?.loadFailed).to.equal(false);
    expect(() => pack.ensureFile("allay.json").setContent("changed")).to.throw("read-only");
  });

  // A 404 means the host has no index for the folder, so the folder is empty. Other client errors, such
  // as a 403, are failures that requesting the index again wouldn't fix.
  for (const { status, loadFailed } of [
    { status: 200, loadFailed: false },
    { status: 404, loadFailed: false },
    { status: 403, loadFailed: true },
  ]) {
    it(`caches an empty index after a ${status}`, async () => {
      const folder = createStorage().rootFolder;
      indexFiles = [];
      if (status !== 200) {
        failures["/index.json"] = errorResponse(status);
      }

      await folder.load();
      await folder.load();

      expect(requestCount).to.equal(1);
      expect(folder.isLoaded).to.equal(true);
      expect(folder.loadFailed).to.equal(loadFailed);
    });
  }
});
