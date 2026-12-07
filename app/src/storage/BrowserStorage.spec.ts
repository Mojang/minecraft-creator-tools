// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { strict as assert } from "assert";
import BrowserStorage from "./BrowserStorage";
import BrowserFolder from "./BrowserFolder";
import {
  closePageAfterWrites,
  failNextWrite,
  holdNextRead,
  holdNextWrite,
  releaseMemoryLocalForage,
  reopenPage,
  storedKeys,
  useMemoryLocalForage,
  writesSoFar,
} from "../test/MemoryLocalForage";

const STORAGE_NAME = "movetest";

/** The localForage key for a path in the test storage. */
const keyOf = (path: string) => "fs." + STORAGE_NAME + "/root" + path;

const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve));

async function waitForClockTick() {
  const start = Date.now();

  while (Date.now() === start) {
    await nextTask();
  }
}

async function storeFiles(files: Record<string, string>) {
  const storage = new BrowserStorage(STORAGE_NAME);

  for (const path in files) {
    (await storage.rootFolder.ensureFileFromRelativePath(path)).setContent(files[path]);
  }

  await storage.rootFolder.saveAll();
}

/**
 * Opens the storage as a reloaded page would, and returns the content of every file reachable
 * from the root by path. Fails on a listed file with no stored content, which would reopen empty.
 */
async function readReachableFiles(): Promise<Record<string, string>> {
  const result: Record<string, string> = {};

  async function read(folder: BrowserFolder, path: string) {
    await folder.load();

    for (const fileKey in folder.files) {
      const file = folder.files[fileKey];

      if (file) {
        await file.loadContent();
        assert.notEqual(file.content, null, "'" + path + file.name + "' is listed but has no content");
        result[path + file.name] = file.content as string;
      }
    }

    for (const folderKey in folder.folders) {
      const childFolder = folder.folders[folderKey];

      if (childFolder) {
        await read(childFolder, path + childFolder.name + "/");
      }
    }
  }

  await read(new BrowserStorage(STORAGE_NAME).rootFolder, "/");

  return result;
}

/**
 * Stands in for the Web Locks API (navigator.locks), which Node doesn't have: each request for a
 * name runs once the previous one for that name has finished. Returns a function that removes it.
 */
function useWebLocksStandIn() {
  const queues = new Map<string, Promise<unknown>>();
  const locks = {
    request: (name: string, work: () => Promise<unknown>) => {
      const run = (queues.get(name) ?? Promise.resolve()).then(() => work());
      queues.set(
        name,
        run.catch(() => undefined)
      );
      return run;
    },
  };

  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true });

  return () => {
    delete (globalThis.navigator as { locks?: unknown }).locks;
  };
}

const initialFiles = { "/scripts/main.ts": "main", "/scripts/other.ts": "other", "/pack/sub/data.json": "data" };

// Each move starts from a newly opened storage, so nothing it touches is loaded yet.
const moves: {
  title: string;
  move: (storage: BrowserStorage) => Promise<unknown>;
  expected: Record<string, string>;
  oldKeyPart: string;
  /** A path that's reachable once the move has committed. */
  movedPath: string;
  setUp?: () => void;
}[] = [
  {
    title: "renaming a file",
    move: async (storage) =>
      (await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts")).moveTo("/scripts/renamed.ts"),
    expected: { "/scripts/renamed.ts": "main", "/scripts/other.ts": "other", "/pack/sub/data.json": "data" },
    oldKeyPart: "/root/scripts/main.ts",
    movedPath: "/scripts/renamed.ts",
  },
  {
    title: "moving a file into new folders",
    move: async (storage) =>
      (await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts")).moveTo("/new/nested/main.ts"),
    expected: { "/new/nested/main.ts": "main", "/scripts/other.ts": "other", "/pack/sub/data.json": "data" },
    oldKeyPart: "/root/scripts/main.ts",
    movedPath: "/new/nested/main.ts",
  },
  {
    title: "renaming a folder",
    move: async (storage) => (await storage.rootFolder.ensureFolderFromRelativePath("/pack/")).rename("renamed"),
    expected: { "/scripts/main.ts": "main", "/scripts/other.ts": "other", "/renamed/sub/data.json": "data" },
    oldKeyPart: "/root/pack/",
    movedPath: "/renamed/sub/data.json",
  },
  {
    title: "moving a folder into another folder",
    move: async (storage) =>
      (await storage.rootFolder.ensureFolderFromRelativePath("/pack/sub/")).moveTo("/scripts/sub"),
    expected: { "/scripts/main.ts": "main", "/scripts/other.ts": "other", "/scripts/sub/data.json": "data" },
    oldKeyPart: "/root/pack/sub",
    movedPath: "/scripts/sub/data.json",
  },
  {
    title: "renaming a folder with a saved child folder its listing doesn't name yet",
    // As a child folder saved just before the page closed, before its parent's listing was saved.
    setUp: () => {
      storedKeys.set(keyOf("/pack/extra/x.json"), "extra");
      storedKeys.set(
        keyOf("/pack/extra/"),
        JSON.stringify({ updated: new Date(), files: [{ name: "x.json", size: 5 }], folders: [] })
      );
    },
    move: async (storage) => {
      // The child is still in memory, as it would be in the page that saved it.
      await storage.rootFolder.ensureFolderFromRelativePath("/pack/extra/");

      return (await storage.rootFolder.ensureFolderFromRelativePath("/pack/")).rename("renamed");
    },
    expected: {
      "/scripts/main.ts": "main",
      "/scripts/other.ts": "other",
      "/renamed/sub/data.json": "data",
      "/renamed/extra/x.json": "extra",
    },
    oldKeyPart: "/root/pack/",
    movedPath: "/renamed/sub/data.json",
  },
];

describe("BrowserStorage moves", () => {
  beforeEach(async () => {
    await useMemoryLocalForage();
  });

  after(() => {
    releaseMemoryLocalForage();
  });

  for (const { title, move, expected, oldKeyPart, movedPath, setUp } of moves) {
    it(`keeps every file, and can try again, when the page closes at any point while ${title}`, async () => {
      await storeFiles(initialFiles);
      setUp?.();

      reopenPage();
      await move(new BrowserStorage(STORAGE_NAME));
      const writeCount = writesSoFar();

      assert.deepEqual(await readReachableFiles(), expected);
      assert.deepEqual(
        Array.from(storedKeys.keys()).filter((key) => key.includes(oldKeyPart)),
        [],
        "keys were left at the old path"
      );

      for (let closeAfter = 0; closeAfter < writeCount; closeAfter++) {
        await useMemoryLocalForage();
        await storeFiles(initialFiles);
        setUp?.();

        closePageAfterWrites(closeAfter);
        await move(new BrowserStorage(STORAGE_NAME)).catch(() => undefined);
        reopenPage();

        const reachable = await readReachableFiles();

        for (const content of Object.values(initialFiles)) {
          assert.ok(
            Object.values(reachable).includes(content),
            `'${content}' was lost when the page closed after ${closeAfter} writes`
          );
        }

        // Once the move has committed, everything it moves is there.
        if (reachable[movedPath] !== undefined) {
          for (const path in expected) {
            assert.equal(reachable[path], expected[path], `'${path}' after the page closed after ${closeAfter} writes`);
          }
        }

        // Trying again after reopening finishes a move that hadn't committed.
        if (reachable[movedPath] === undefined) {
          await move(new BrowserStorage(STORAGE_NAME));
          assert.deepEqual(
            await readReachableFiles(),
            expected,
            `retry after the page closed after ${closeAfter} writes`
          );
        }
      }
    });
  }

  const refusedMoves: {
    title: string;
    move: (storage: BrowserStorage) => Promise<unknown>;
    error: RegExp;
    setUp?: () => void;
  }[] = [
    {
      title: "a file onto a file in a folder that isn't loaded",
      move: async (storage) =>
        (await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts")).moveTo("/pack/sub/data.json"),
      error: /exists/,
    },
    {
      title: "a file onto content its folder's listing doesn't name yet",
      // As a file saved just before the page closed, before its folder's listing was saved.
      setUp: () => storedKeys.set(keyOf("/scripts/renamed.ts"), "saved"),
      move: async (storage) =>
        (await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts")).moveTo("/scripts/renamed.ts"),
      error: /already stored/,
    },
    {
      title: "a file that was never saved onto content its folder's listing doesn't name yet",
      setUp: () => storedKeys.set(keyOf("/scripts/renamed.ts"), "saved"),
      move: async (storage) => {
        const file = (await storage.rootFolder.ensureFolderFromRelativePath("/scripts/")).ensureFile("new.ts");
        file.setContent("new");

        // A save in the same millisecond as the edit leaves the file unsaved, which would hide the failure.
        await waitForClockTick();
        return file.moveTo("/scripts/renamed.ts");
      },
      error: /already stored/,
    },
    {
      title: "a folder that was never saved onto a listing its parent doesn't name yet",
      setUp: () => storedKeys.set(keyOf("/fresh/"), JSON.stringify({ updated: new Date(), files: [], folders: [] })),
      move: async (storage) => (await storage.rootFolder.ensureFolderFromRelativePath("/draft/")).rename("fresh"),
      error: /already stored/,
    },
    {
      title: "a file again after an interrupted attempt, when the retry's commit fails",
      // The copy an interrupted attempt left must survive a failed retry, as it was there before.
      setUp: () => {
        storedKeys.set(keyOf("/scripts/renamed.ts"), "main");
        failNextWrite((key) => key === keyOf("/scripts/"));
      },
      move: async (storage) =>
        (await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts")).moveTo("/scripts/renamed.ts"),
      error: /write failed/,
    },
    {
      title: "a file into a folder whose listing can't be read",
      setUp: () => storedKeys.set(keyOf("/broken/"), "{"),
      move: async (storage) =>
        (await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts")).moveTo("/broken/main.ts"),
      error: /can't be read/,
    },
    {
      title: "a file when the write that commits it fails",
      setUp: () => failNextWrite((key) => key === keyOf("/scripts/")),
      move: async (storage) =>
        (await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts")).moveTo("/scripts/renamed.ts"),
      error: /write failed/,
    },
    {
      title: "a folder onto a folder",
      move: async (storage) => (await storage.rootFolder.ensureFolderFromRelativePath("/pack/")).rename("scripts"),
      error: /exists/,
    },
    {
      title: "a folder into itself",
      move: async (storage) =>
        (await storage.rootFolder.ensureFolderFromRelativePath("/pack/")).moveTo("/pack/sub/pack"),
      error: /into itself/,
    },
    {
      title: "a file in read-only storage",
      move: async (storage) => {
        const file = await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts");
        storage.readOnly = true;
        return file.moveTo("/scripts/renamed.ts");
      },
      error: /read-only/,
    },
  ];

  for (const { title, move, error, setUp } of refusedMoves) {
    it(`refuses to move ${title}, changing nothing`, async () => {
      await storeFiles(initialFiles);
      setUp?.();
      const keysBefore = new Map(storedKeys);

      await assert.rejects(move(new BrowserStorage(STORAGE_NAME)), error);

      assert.deepEqual(storedKeys, keysBefore);
    });
  }

  // Each overlap runs a move alongside another storage call that starts while the move is part-way
  // through (or the other way around), on one newly opened storage.
  const overlaps: {
    title: string;
    run: (storage: BrowserStorage) => Promise<unknown>;
    expected: Record<string, string>;
  }[] = [
    {
      title: "a reload of the folder that read its listing just before a rename",
      run: async (storage) => {
        const file = await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts");
        const listingRead = holdNextRead((key) => key === keyOf("/scripts/"));
        const reload = file.parentFolder.load(true);
        const releaseRead = await listingRead;
        const renamed = file.moveTo("/scripts/renamed.ts");

        // A rename that didn't wait for the reload would finish here.
        await nextTask();
        releaseRead();

        return Promise.all([reload, renamed]);
      },
      expected: { "/scripts/renamed.ts": "main", "/scripts/other.ts": "other", "/pack/sub/data.json": "data" },
    },
    {
      title: "a save of an edit made while a rename copies the file",
      run: async (storage) => {
        const file = await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts");
        await file.loadContent();
        const copyStarted = holdNextWrite((key) => key.endsWith("/scripts/renamed.ts"));
        const renamed = file.moveTo("/scripts/renamed.ts");
        const releaseCopy = await copyStarted;

        file.setContent("edited");
        const save = file.saveContent();
        releaseCopy();

        return Promise.all([renamed, save]);
      },
      expected: { "/scripts/renamed.ts": "edited", "/scripts/other.ts": "other", "/pack/sub/data.json": "data" },
    },
    {
      title: "a delete of a file while it's renamed",
      run: async (storage) => {
        const file = await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts");
        const copyStarted = holdNextWrite((key) => key.endsWith("/scripts/renamed.ts"));
        const renamed = file.moveTo("/scripts/renamed.ts");
        const releaseCopy = await copyStarted;
        const deleted = file.deleteThisFile();
        releaseCopy();

        return Promise.all([renamed, deleted]);
      },
      expected: { "/scripts/other.ts": "other", "/pack/sub/data.json": "data" },
    },
    {
      title: "a rename onto the name of a file that's being deleted",
      run: async (storage) => {
        const main = await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts");
        const other = await storage.rootFolder.ensureFileFromRelativePath("/scripts/other.ts");
        const listingWrite = holdNextWrite((key) => key === keyOf("/scripts/"));
        const deleted = other.deleteThisFile();
        const releaseWrite = await listingWrite;
        const renamed = main.moveTo("/scripts/other.ts");

        await nextTask();
        releaseWrite();

        return Promise.all([deleted, renamed]);
      },
      expected: { "/scripts/other.ts": "main", "/pack/sub/data.json": "data" },
    },
    {
      title: "a delete through a file object that a new file of the same name replaced",
      run: async (storage) => {
        const stale = await storage.rootFolder.ensureFileFromRelativePath("/scripts/other.ts");
        await stale.deleteThisFile();

        const replacement = stale.parentFolder.ensureFile("other.ts");
        replacement.setContent("replacement");
        await replacement.saveContent();

        assert.equal(await stale.deleteThisFile(), false);
      },
      expected: { "/scripts/main.ts": "main", "/scripts/other.ts": "replacement", "/pack/sub/data.json": "data" },
    },
    {
      title: "a delete of a file in a folder that isn't loaded",
      run: async (storage) =>
        (await storage.rootFolder.ensureFileFromRelativePath("/scripts/other.ts", true)).deleteThisFile(),
      expected: { "/scripts/main.ts": "main", "/pack/sub/data.json": "data" },
    },
    {
      title: "a folder rename whose moved event handler throws",
      run: async (storage) => {
        const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/");

        storage.rootFolder.onChildFolderMoved.subscribe(() => {
          throw new Error("The handler failed.");
        });

        // Resolves: the move happened, so callers mustn't treat it as failed.
        assert.equal(await pack.rename("renamed"), true);
      },
      expected: { "/scripts/main.ts": "main", "/scripts/other.ts": "other", "/renamed/sub/data.json": "data" },
    },
    {
      title: "a save whose folder listing write failed, when the file is saved again",
      run: async (storage) => {
        const file = (await storage.rootFolder.ensureFolderFromRelativePath("/scripts/")).ensureFile("new.ts");
        file.setContent("new");

        // A save in the same millisecond as the edit leaves the file unsaved, which would hide the failure.
        await waitForClockTick();

        failNextWrite((key) => key === keyOf("/scripts/"));
        await assert.rejects(file.saveContent(), /write failed/);

        // Saving the file again saves the listing, though its content is already saved.
        await file.saveContent();
        assert.equal((await readReachableFiles())["/scripts/new.ts"], "new");
      },
      expected: {
        "/scripts/main.ts": "main",
        "/scripts/other.ts": "other",
        "/scripts/new.ts": "new",
        "/pack/sub/data.json": "data",
      },
    },
    {
      title: "deletes by name and by path of the name a rename had reserved but didn't keep",
      run: async (storage) => {
        const file = await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts");
        const commitStarted = holdNextWrite((key) => key === keyOf("/scripts/"));
        const renamed = file.moveTo("/scripts/renamed.ts");
        const releaseCommit = await commitStarted;
        const deleted = file.parentFolder.deleteFile("renamed.ts");
        const deletedByPath = storage.rootFolder.deleteFileFromRelativePath("/scripts/renamed.ts");

        failNextWrite((key) => key === keyOf("/scripts/"));
        releaseCommit();

        await assert.rejects(renamed, /write failed/);
        assert.equal(await deleted, false);
        assert.equal(await deletedByPath, false);
      },
      expected: { "/scripts/main.ts": "main", "/scripts/other.ts": "other", "/pack/sub/data.json": "data" },
    },
    {
      title: "a file created in a folder while it's renamed, onto content stored at the file's destination",
      run: async (storage) => {
        storedKeys.set(keyOf("/renamed/sub/late.json"), "stored");

        const sub = await storage.rootFolder.ensureFolderFromRelativePath("/pack/sub/");
        const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/");
        const copyStarted = holdNextWrite((key) => key === keyOf("/renamed/sub/data.json"));
        const renamed = pack.rename("renamed");
        const releaseCopy = await copyStarted;

        sub.ensureFile("late.json").setContent("late");
        releaseCopy();

        await assert.rejects(renamed, /already stored/);
        assert.equal(storedKeys.get(keyOf("/renamed/sub/late.json")), "stored");
      },
      expected: {
        "/scripts/main.ts": "main",
        "/scripts/other.ts": "other",
        "/pack/sub/data.json": "data",
        "/pack/sub/late.json": "late",
      },
    },
    {
      title: "a save of a stored file first opened while its folder's rename commits",
      run: async (storage) => {
        const sub = await storage.rootFolder.ensureFolderFromRelativePath("/pack/sub/");
        const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/");
        const commitStarted = holdNextWrite((key) => key === keyOf("/"));
        const renamed = pack.rename("renamed");
        const releaseCommit = await commitStarted;

        // The rename has already copied this file, so its new key is its own.
        const file = sub.ensureFile("data.json");
        file.setContent("edited");
        const save = file.saveContent();
        releaseCommit();

        await Promise.all([renamed, save]);
      },
      expected: { "/scripts/main.ts": "main", "/scripts/other.ts": "other", "/renamed/sub/data.json": "edited" },
    },
    {
      title: "whole-tree saves in which content writes fail",
      run: async (storage) => {
        const scripts = await storage.rootFolder.ensureFolderFromRelativePath("/scripts/");
        const saved = scripts.ensureFile("saved.ts");
        saved.setContent("first");
        await storage.rootFolder.saveAll();

        // The content saved before stays listed.
        saved.setContent("second");
        failNextWrite((key) => key === keyOf("/scripts/saved.ts"));
        await assert.rejects(storage.rootFolder.saveAll(), /write failed/);
        assert.equal((await readReachableFiles())["/scripts/saved.ts"], "first");

        // A file with nothing saved isn't listed yet, so it doesn't reopen empty.
        const newFile = scripts.ensureFile("new.ts");
        newFile.setContent("new");
        failNextWrite((key) => key === keyOf("/scripts/new.ts"));
        await assert.rejects(storage.rootFolder.saveAll(), /write failed/);
        const reachable = await readReachableFiles();
        assert.equal(reachable["/scripts/saved.ts"], "second");
        assert.equal(reachable["/scripts/new.ts"], undefined);

        // A retry that succeeds while another save of the folder is looking at the file stays listed.
        const probeStarted = holdNextRead((key) => key === keyOf("/scripts/new.ts"));
        const folderSave = (scripts as BrowserFolder).save();
        const releaseProbe = await probeStarted;
        await newFile.saveContent();
        releaseProbe();
        await folderSave;
        assert.equal((await readReachableFiles())["/scripts/new.ts"], "new");
      },
      expected: {
        "/scripts/main.ts": "main",
        "/scripts/other.ts": "other",
        "/scripts/saved.ts": "second",
        "/scripts/new.ts": "new",
        "/pack/sub/data.json": "data",
      },
    },
    {
      title: "a folder save while a new file's first write is still to land, when that write fails",
      run: async (storage) => {
        const scripts = (await storage.rootFolder.ensureFolderFromRelativePath("/scripts/")) as BrowserFolder;
        const file = scripts.ensureFile("new.ts");
        file.setContent("new");

        const writeStarted = holdNextWrite((key) => key === keyOf("/scripts/new.ts"));
        const save = file.saveContent();
        const releaseWrite = await writeStarted;
        await scripts.save();
        failNextWrite((key) => key === keyOf("/scripts/new.ts"));
        releaseWrite();

        await assert.rejects(save, /write failed/);
        assert.equal((await readReachableFiles())["/scripts/new.ts"], undefined);
      },
      expected: { ...initialFiles, "/scripts/new.ts": "new" },
    },
    {
      title: "a delete by a path through a folder named '.', which doesn't exist",
      run: async (storage) =>
        assert.equal(await storage.rootFolder.deleteFileFromRelativePath("/./scripts/main.ts"), false),
      expected: { "/scripts/main.ts": "main", "/scripts/other.ts": "other", "/pack/sub/data.json": "data" },
    },
    {
      title: "a move into a folder that's renamed while the move waits",
      run: async (storage) => {
        const file = await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts");
        const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/");
        const copyStarted = holdNextWrite((key) => key.includes("/root/repack/"));
        const renamed = pack.rename("repack");
        const releaseCopy = await copyStarted;
        const moved = file.moveTo("/pack/main.ts");
        releaseCopy();

        await renamed;
        await assert.rejects(moved, /moved or was deleted/);
      },
      expected: { "/scripts/main.ts": "main", "/scripts/other.ts": "other", "/repack/sub/data.json": "data" },
    },
  ];

  for (const { title, run, expected } of overlaps) {
    it(`finishes ${title} without losing content or bringing back an old name`, async () => {
      await storeFiles(initialFiles);

      const storage = new BrowserStorage(STORAGE_NAME);
      await run(storage);

      // Saving writes out anything left over in memory, such as an old name a reload brought back.
      await storage.rootFolder.saveAll();

      assert.deepEqual(await readReachableFiles(), expected);
    });
  }

  it("doesn't let files created while a folder rename commits save over, read, or delete what's stored at their destinations", async () => {
    await storeFiles(initialFiles);
    storedKeys.set(keyOf("/renamed/sub/saved.json"), "stored");
    storedKeys.set(keyOf("/renamed/sub/deleted.json"), "stored");
    storedKeys.set(keyOf("/renamed/sub/loaded.json"), "stored");

    const storage = new BrowserStorage(STORAGE_NAME);
    const sub = await storage.rootFolder.ensureFolderFromRelativePath("/pack/sub/");
    const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/");
    const commitStarted = holdNextWrite((key) => key === keyOf("/"));
    const renamed = pack.rename("renamed");
    const releaseCommit = await commitStarted;

    const saved = sub.ensureFile("saved.json");
    saved.setContent("late");
    const save = saved.saveContent();
    const deleted = sub.ensureFile("deleted.json").deleteThisFile();
    const loaded = sub.ensureFile("loaded.json");
    loaded.setContent("draft");
    const load = loaded.loadContent(true);
    releaseCommit();

    assert.equal(await renamed, true);
    await assert.rejects(save, /already stored/);
    await deleted;
    await load;
    assert.equal(loaded.content, "draft");
    assert.equal(storedKeys.get(keyOf("/renamed/sub/saved.json")), "stored");
    assert.equal(storedKeys.get(keyOf("/renamed/sub/deleted.json")), "stored");
  });

  it("keeps a folder created while a folder rename commits out of a listing stored at its destination, until it's renamed", async () => {
    await storeFiles(initialFiles);
    storedKeys.set(keyOf("/renamed/sub/draft/x.json"), "stored");
    storedKeys.set(
      keyOf("/renamed/sub/draft/"),
      JSON.stringify({ updated: new Date(), files: [{ name: "x.json", size: 6 }], folders: [] })
    );

    const storage = new BrowserStorage(STORAGE_NAME);
    const sub = await storage.rootFolder.ensureFolderFromRelativePath("/pack/sub/");
    const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/");
    const commitStarted = holdNextWrite((key) => key === keyOf("/"));
    const renamed = pack.rename("renamed");
    const releaseCommit = await commitStarted;
    const draft = sub.ensureFolder("draft");
    releaseCommit();
    await renamed;

    // The stored listing isn't the draft's, so the draft doesn't load it or save into it.
    await draft.load();
    assert.equal(draft.files["x.json"], undefined);
    const file = draft.ensureFile("x.json");
    file.setContent("draft");
    await assert.rejects(file.saveContent(), /already stored/);

    // At a free name, the draft owns its keys and saves.
    await draft.rename("mine");
    await file.saveContent();
    await storage.rootFolder.saveAll();

    assert.equal(storedKeys.get(keyOf("/renamed/sub/draft/x.json")), "stored");
    assert.equal((await readReachableFiles())["/renamed/sub/mine/x.json"], "draft");
  });

  it("doesn't let anything in a folder created while a folder rename commits read, move or delete what's stored under it", async () => {
    await storeFiles(initialFiles);
    storedKeys.set(keyOf("/renamed/sub/draft/"), JSON.stringify({ updated: new Date(), files: [], folders: [] }));
    storedKeys.set(keyOf("/renamed/sub/draft/free/hidden/x.json"), "stored");
    storedKeys.set(
      keyOf("/renamed/sub/draft/free/hidden/"),
      JSON.stringify({ updated: new Date(), files: [{ name: "x.json", size: 6 }], folders: [] })
    );

    const storage = new BrowserStorage(STORAGE_NAME);
    const sub = await storage.rootFolder.ensureFolderFromRelativePath("/pack/sub/");
    const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/");
    const commitStarted = holdNextWrite((key) => key === keyOf("/"));
    const renamed = pack.rename("renamed");
    const releaseCommit = await commitStarted;
    // Its own listing key is free, but its folder's isn't.
    const free = sub.ensureFolder("draft").ensureFolder("free");
    releaseCommit();
    await renamed;

    const hidden = free.ensureFolder("hidden");
    await hidden.load();
    assert.equal(hidden.files["x.json"], undefined);

    await hidden.moveTo("/renamed/moved");
    await sub.folders["draft"]?.deleteThisFolder();

    assert.equal(storedKeys.get(keyOf("/renamed/sub/draft/free/hidden/x.json")), "stored");
    assert.notEqual(storedKeys.get(keyOf("/renamed/sub/draft/free/hidden/")), undefined);
    assert.equal(storedKeys.get(keyOf("/renamed/moved/x.json")), undefined);
  });

  it("doesn't let a file created just as a folder rename switches paths save over what's stored at its destination", async () => {
    await storeFiles(initialFiles);
    storedKeys.set(keyOf("/renamed/late.ts"), "stored");

    const storage = new BrowserStorage(STORAGE_NAME);
    const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/");
    const checker = BrowserFolder as unknown as { _checkLateArrivals: (...args: unknown[]) => Promise<boolean> };
    const checkLateArrivals = checker._checkLateArrivals;
    let save: Promise<unknown> | undefined;

    // Creates the file after the rename's last check of the folder has looked at it, as other code
    // running while that check awaits could.
    checker._checkLateArrivals = async (...args: unknown[]) => {
      const found = await checkLateArrivals.apply(BrowserFolder, args);

      if (args[0] === pack && args[4] === true && !found && !save) {
        const late = pack.ensureFile("late.ts");
        late.setContent("late");
        save = late.saveContent();
      }

      return found;
    };

    try {
      await pack.rename("renamed");
    } finally {
      checker._checkLateArrivals = checkLateArrivals;
    }

    await assert.rejects(save as Promise<unknown>, /already stored/);
    assert.equal(storedKeys.get(keyOf("/renamed/late.ts")), "stored");
  });

  it("keeps a file created while a folder rename copies it, spelled differently, from reading what's stored under its own spelling", async () => {
    await storeFiles({ "/pack/sub/a.json": "a", "/pack/sub/b.json": "b" });
    storedKeys.set(keyOf("/renamed/sub/b.json "), "stored");

    const storage = new BrowserStorage(STORAGE_NAME);
    // Not loaded, so nothing in it has a file object yet.
    const sub = await storage.rootFolder.ensureFolderFromRelativePath("/pack/sub/");
    const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/");
    const copyStarted = holdNextWrite((key) => key === keyOf("/renamed/sub/a.json"));
    const renamed = pack.rename("renamed");
    const releaseCopy = await copyStarted;
    const alias = sub.ensureFile("b.json ");
    const load = alias.loadContent(true);
    releaseCopy();

    await renamed;
    await load;
    assert.notEqual(alias.content, "stored");
    await storage.rootFolder.saveAll();

    assert.deepEqual(await readReachableFiles(), { "/renamed/sub/a.json": "a", "/renamed/sub/b.json": "b" });
  });

  it("doesn't mark a file saved while a later write of other content is still to land", async () => {
    await storeFiles(initialFiles);

    const storage = new BrowserStorage(STORAGE_NAME);
    const file = (await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts"))!;
    const key = keyOf("/scripts/main.ts");
    await file.loadContent();

    file.setContent("A");
    const firstWriteStarted = holdNextWrite((written) => written === key);
    const firstSave = file.saveContent();
    const releaseFirst = await firstWriteStarted;

    file.setContent("B");
    let isUndone = false;
    let releaseSecond: (() => void) | undefined;
    void holdNextWrite((written) => written === key).then((release) =>
      isUndone ? release() : (releaseSecond = release)
    );
    const secondSave = file.saveContent();

    // Gives the second save time to start its write, if it doesn't wait for the first.
    for (let i = 0; i < 10 && !releaseSecond; i++) {
      await nextTask();
    }

    // Undone back to what the first write is saving, before either write lands.
    file.setContent("A");
    isUndone = true;
    // So the first write lands after the undo by the clock too.
    await waitForClockTick();
    releaseFirst();
    await firstSave;
    releaseSecond?.();
    await secondSave;
    reopenPage();

    assert.ok(file.needsSave || storedKeys.get(key) === file.content, "the file is marked saved, but isn't");
  });

  it("doesn't let a delete in one tab drop what another tab just added to a listing both merge", async () => {
    const removeWebLocks = useWebLocksStandIn();

    try {
      await storeFiles({ "/p1/a.json": "a" });

      const [firstTab, secondTab] = [new BrowserStorage(STORAGE_NAME), new BrowserStorage(STORAGE_NAME)];

      for (const tab of [firstTab, secondTab]) {
        tab.rootFolder.mergesListingOnSave = true;
        await tab.rootFolder.load();
      }

      const unlinkStarted = holdNextWrite((key) => key === keyOf("/"));
      const deleted = firstTab.rootFolder.folders["p1"]!.deleteThisFolder();
      const releaseUnlink = await unlinkStarted;

      (await secondTab.rootFolder.ensureFileFromRelativePath("/p2/b.json")).setContent("b");
      const saved = secondTab.rootFolder.saveAll();

      for (let i = 0; i < 10; i++) {
        await nextTask();
      }

      releaseUnlink();
      await deleted;
      await saved;

      assert.equal((await readReachableFiles())["/p2/b.json"], "b");
    } finally {
      removeWebLocks();
    }
  });

  const namesGivenUp: {
    title: string;
    files: Record<string, string>;
    giveUp: (scripts: BrowserFolder) => Promise<unknown>;
  }[] = [
    {
      title: "a failed rename had reserved",
      files: initialFiles,
      giveUp: async (scripts) => {
        failNextWrite((key) => key === keyOf("/scripts/"));
        await assert.rejects(scripts.files["main.ts"]!.moveTo("/scripts/taken.ts"), /write failed/);
      },
    },
    {
      title: "it deleted",
      files: { ...initialFiles, "/scripts/taken.ts": "ours" },
      giveUp: (scripts) => scripts.deleteFile("taken.ts"),
    },
  ];

  for (const { title, files, giveUp } of namesGivenUp) {
    it(`lets a merged listing keep what another tab saved under a name ${title}`, async () => {
      await storeFiles(files);

      const firstTab = new BrowserStorage(STORAGE_NAME);
      const scripts = (await firstTab.rootFolder.ensureFolderFromRelativePath("/scripts/")) as BrowserFolder;
      scripts.mergesListingOnSave = true;
      await scripts.load();
      await giveUp(scripts);

      const secondTab = new BrowserStorage(STORAGE_NAME);
      (await secondTab.rootFolder.ensureFileFromRelativePath("/scripts/taken.ts")).setContent("theirs");
      await secondTab.rootFolder.saveAll();

      await scripts.save(true);
      assert.equal((await readReachableFiles())["/scripts/taken.ts"], "theirs");
    });
  }

  it("lets only one of two files that move to the same name at once take it", async () => {
    await storeFiles(initialFiles);

    const storage = new BrowserStorage(STORAGE_NAME);
    const main = await storage.rootFolder.ensureFileFromRelativePath("/scripts/main.ts");
    const other = await storage.rootFolder.ensureFileFromRelativePath("/scripts/other.ts");

    const copyStarted = holdNextWrite((key) => key.endsWith("/scripts/renamed.ts"));
    const first = main.moveTo("/scripts/renamed.ts");
    const releaseCopy = await copyStarted;
    const second = other.moveTo("/scripts/renamed.ts");
    releaseCopy();

    await first;
    await assert.rejects(second, /exists/);
    assert.deepEqual(await readReachableFiles(), {
      "/scripts/renamed.ts": "main",
      "/scripts/other.ts": "other",
      "/pack/sub/data.json": "data",
    });
  });
});
