// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { strict as assert } from "assert";
import FileSystemStorage from "./FileSystemStorage";
import FileSystemFolder from "./FileSystemFolder";
import FileSystemFile from "./FileSystemFile";
import ProjectUtilities from "../app/ProjectUtilities";

const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve));

// Save timestamps have millisecond resolution; wait until a later save gets a later time.
async function waitForClockTick() {
  const start = Date.now();

  while (Date.now() === start) {
    await nextTask();
  }
}

// In-memory stand-ins for the browser's File System Access handles. Like Chrome, a file
// handle rejects a new writable while another writable on it is still open.
class FakeFileHandle {
  readonly kind = "file";
  readonly name: string;
  content: string | Uint8Array = "";
  lastModified = 1;
  openWritables = 0;
  overlappingWritables = 0;
  beforeClose?: () => Promise<void>;

  constructor(name: string) {
    this.name = name;
  }

  async createWritable() {
    if (this.openWritables > 0) {
      this.overlappingWritables++;
      throw new DOMException("The state had changed since it was read from disk.", "InvalidStateError");
    }

    this.openWritables++;
    let pending: string | Uint8Array = "";

    return {
      write: async (data: string | Uint8Array) => {
        await nextTask();
        pending = data;
      },
      close: async () => {
        await nextTask();
        await this.beforeClose?.();
        this.content = pending;
        this.lastModified++;
        this.openWritables--;
      },
    };
  }

  async getFile() {
    return new File([this.content as BlobPart], this.name, { lastModified: this.lastModified });
  }
}

class FakeDirectoryHandle {
  readonly kind = "directory";
  readonly name: string;
  readonly children = new Map<string, FakeDirectoryHandle | FakeFileHandle>();
  // The next request for a file handle with this name fails.
  failingFileName?: string;
  // Folders created in this one fail the next request for a file handle with this name.
  failingFileNameInNewFolders?: string;

  constructor(name: string) {
    this.name = name;
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }) {
    let child = this.children.get(name);

    if (!child && options?.create) {
      child = new FakeDirectoryHandle(name);
      child.failingFileName = this.failingFileNameInNewFolders;
      this.children.set(name, child);
    }

    if (!(child instanceof FakeDirectoryHandle)) {
      throw new DOMException("A requested file or directory could not be found.", "NotFoundError");
    }

    return child;
  }

  async getFileHandle(name: string, options?: { create?: boolean }) {
    if (name === this.failingFileName) {
      this.failingFileName = undefined;
      throw new DOMException("The request is not allowed.", "NotAllowedError");
    }

    let child = this.children.get(name);

    if (!child && options?.create) {
      child = new FakeFileHandle(name);
      this.children.set(name, child);
    }

    if (!(child instanceof FakeFileHandle)) {
      throw new DOMException("A requested file or directory could not be found.", "NotFoundError");
    }

    return child;
  }

  async removeEntry(name: string) {
    this.children.delete(name);
  }

  async *entries() {
    yield* Array.from(this.children.entries());
  }

  addFile(name: string, content: string) {
    const file = new FakeFileHandle(name);
    file.content = content;
    this.children.set(name, file);
    return file;
  }

  addFolder(name: string) {
    const folder = new FakeDirectoryHandle(name);
    this.children.set(name, folder);
    return folder;
  }
}

const storageOver = (root: FakeDirectoryHandle) =>
  new FileSystemStorage(root as unknown as FileSystemDirectoryHandle, "root");

describe("FileSystemStorage saves", () => {
  it("runs overlapping saves of a file one at a time, each with its own result", async () => {
    const root = new FakeDirectoryHandle("root");
    const handle = root.addFile("manifest.json", "");
    const file = (await storageOver(root).rootFolder.ensureFileFromRelativePath("/manifest.json")) as FileSystemFile;
    file.writeHandle = undefined;
    file.setContent("v1");

    // While a save is writing v1, the file changes to v2 and is saved again.
    let editedSave: Promise<Date> | undefined;
    handle.beforeClose = async () => {
      handle.beforeClose = undefined;
      file.setContent("v2");
      editedSave = file.saveContent();

      // Finish the v1 save after the edit's timestamp, so it can't count as saving v2.
      await waitForClockTick();
    };

    root.failingFileName = "manifest.json";
    const results = await Promise.allSettled([file.saveContent(), file.saveContent()]);
    await editedSave;

    assert.deepEqual(
      results.map((result) => result.status),
      ["rejected", "fulfilled"]
    );
    assert.equal(handle.overlappingWritables, 0);
    assert.equal(handle.content, "v2");
  });

  it("rewrites a moved folder before the move returns, then removes the old folder", async () => {
    const root = new FakeDirectoryHandle("root");
    const packs = root.addFolder("resource_packs");
    const oldPack = packs.addFolder("starter");
    oldPack.addFile("manifest.json", '{ "a": 1 }');
    oldPack.addFolder("texts").addFile("en_US.lang", "pack.name=Starter");

    const storage = storageOver(root);
    const pack = (await storage.rootFolder.ensureFolderFromRelativePath(
      "/resource_packs/starter/"
    )) as FileSystemFolder;

    assert.equal(await pack.moveTo("/resource_packs/my_pack"), true);

    const newPack = packs.children.get("my_pack") as FakeDirectoryHandle;
    assert.equal(packs.children.has("starter"), false);
    assert.equal((newPack.children.get("manifest.json") as FakeFileHandle).content, '{ "a": 1 }');
    const lang = (newPack.children.get("texts") as FakeDirectoryHandle).children.get("en_US.lang") as FakeFileHandle;
    assert.equal(lang.content, "pack.name=Starter");

    const manifest = pack.files["manifest.json"]!;
    manifest.setContent('{ "a": 2 }');
    await manifest.saveContent();
    const manifestHandle = newPack.children.get("manifest.json") as FakeFileHandle;
    assert.equal(manifestHandle.content, '{ "a": 2 }');
    assert.equal(manifestHandle.overlappingWritables, 0);
  });

  it("keeps a pack at its original name, with its edits, when renaming it fails part-way", async () => {
    const root = new FakeDirectoryHandle("root");
    const packs = root.addFolder("resource_packs");
    const oldPack = packs.addFolder("starter");
    oldPack.addFile("a.json", "A1");
    oldPack.addFile("b.json", "B1");
    // a.json is rewritten in the new folder, then writing b.json there fails.
    packs.failingFileNameInNewFolders = "b.json";

    const storage = storageOver(root);
    const pack = (await storage.rootFolder.ensureFolderFromRelativePath(
      "/resource_packs/starter/"
    )) as FileSystemFolder;
    await pack.load();
    await pack.files["a.json"]!.loadContent();
    pack.files["a.json"]!.setContent("A2");
    pack.ensureFile("c.json").setContent("C1");
    // Rewriting a.json in the new folder then marks it saved, after its edit.
    await waitForClockTick();

    await ProjectUtilities["_renameOrCopyFolder"](pack, "my_pack", "resource pack");

    const packFolders = pack.parentFolder!.folders;
    assert.equal(pack.name, "starter");
    assert.deepEqual(
      Object.keys(packFolders).filter((name) => packFolders[name]),
      ["starter"]
    );
    assert.deepEqual(Array.from(packs.children.keys()), ["starter"]);

    await storage.rootFolder.saveAll();
    const saved = (name: string) => (oldPack.children.get(name) as FakeFileHandle | undefined)?.content;
    assert.deepEqual([saved("a.json"), saved("b.json"), saved("c.json")], ["A2", "B1", "C1"]);
  });
});
