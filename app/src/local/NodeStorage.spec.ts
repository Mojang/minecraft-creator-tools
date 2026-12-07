// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import NodeStorage from "./NodeStorage";

describe("NodeStorage read limits", function () {
  let folder: string;

  beforeEach(function () {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mct-nodestorage-")));
  });

  afterEach(function () {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it("reads a file at exactly the limit, and not one that grew past it after the size check", function () {
    const storage = new NodeStorage(folder, "");
    storage.maxFileBytes = 10;
    const exact = path.join(folder, "exact.bin");
    const growing = path.join(folder, "growing.json");
    fs.writeFileSync(exact, Buffer.alloc(10, 1));
    fs.writeFileSync(growing, "{}");

    expect(storage.readFileBounded(exact)?.length).to.equal(10);
    expect(storage.canReadFile(growing)).to.equal(true);

    fs.appendFileSync(growing, " ".repeat(20));

    expect(storage.readFileBounded(growing)).to.equal(undefined);
    expect(storage.skipped.largeFiles).to.equal(1);
  });

  it("leaves an oversized file's content unloaded and loads ordinary files", async function () {
    const storage = new NodeStorage(folder, "");
    storage.maxFileBytes = 10;
    fs.writeFileSync(path.join(folder, "large.json"), JSON.stringify({ padding: "x".repeat(50) }));
    fs.writeFileSync(path.join(folder, "small.json"), "{}");

    const large = storage.rootFolder.ensureFile("large.json");
    const small = storage.rootFolder.ensureFile("small.json");
    await large.loadContent(false);
    await small.loadContent(false);

    expect(large.content).to.equal(null);
    expect(small.content).to.equal("{}");
  });
});

describe("NodeFile saves", function () {
  let folder: string;

  beforeEach(function () {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mct-nodefile-")));
  });

  afterEach(function () {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it("still needs saving after a failed write", async function () {
    const storage = new NodeStorage(folder, "");
    const file = storage.rootFolder.ensureFile("manifest.json");
    file.setContent('{ "version": 2 }');

    // let the clock move past the edit, so a save that marks the file saved would clear needsSave
    const editedAt = Date.now();
    while (Date.now() === editedAt) {
      // wait for the next millisecond
    }

    // a folder in the file's place makes the write fail
    fs.mkdirSync(path.join(folder, "manifest.json"));

    let failed = false;
    await file.saveContent().catch(() => (failed = true));

    expect(failed).to.equal(true);
    expect(file.needsSave).to.equal(true);
  });

  it("writes a file that doesn't need saving when the save is forced", async function () {
    const filePath = path.join(folder, "manifest.json");
    fs.writeFileSync(filePath, '{ "version": 1 }');

    const storage = new NodeStorage(folder, "");
    const file = storage.rootFolder.ensureFile("manifest.json");
    await file.loadContent(true);

    fs.writeFileSync(filePath, '{ "version": 9 }');

    await file.saveContent();
    expect(fs.readFileSync(filePath, "utf8")).to.equal('{ "version": 9 }');

    await file.saveContent(true);
    expect(fs.readFileSync(filePath, "utf8")).to.equal('{ "version": 1 }');
  });
});

describe("NodeStorage confined writes", function () {
  const OUTSIDE = "outside the storage folder";
  let tempRoot: string;
  let root: string;
  let outside: string;

  /** Creates a symlink, or skips the test where this user can't (Windows without Developer Mode). */
  function linkOrSkip(context: Mocha.Context, target: string, linkPath: string, kind: "file" | "dir") {
    try {
      fs.symlinkSync(target, linkPath, kind === "dir" && process.platform === "win32" ? "junction" : kind);
    } catch (error) {
      if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        context.skip();
      }
      throw error;
    }
  }

  function confinedStorage() {
    const storage = new NodeStorage(root, "");
    storage.confineWrites = true;
    return storage;
  }

  beforeEach(function () {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mct-confined-")));
    root = path.join(tempRoot, "project");
    outside = path.join(tempRoot, "outside");
    fs.mkdirSync(path.join(root, "pack"), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "target.json"), OUTSIDE);
  });

  afterEach(function () {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const refusals: { name: string; setUp: (context: Mocha.Context) => string; expected: string }[] = [
    {
      name: "a file that's a link",
      setUp: (context) => {
        linkOrSkip(context, path.join(outside, "target.json"), path.join(root, "pack", "target.json"), "file");
        return path.join(root, "pack", "target.json");
      },
      expected: "it's a symbolic link",
    },
    {
      name: "a file in a linked folder, even one that doesn't exist yet",
      setUp: (context) => {
        linkOrSkip(context, outside, path.join(root, "pack", "textures"), "dir");
        return path.join(root, "pack", "textures", "entity", "new.png");
      },
      expected: "it's a symbolic link",
    },
    {
      name: "a path outside the root",
      setUp: () => path.join(root, "..", "outside", "target.json"),
      expected: "it's outside",
    },
  ];

  for (const refusal of refusals) {
    it(`refuses to write ${refusal.name}, changing nothing outside`, async function () {
      const target = refusal.setUp(this);
      const storage = confinedStorage();

      expect(() => storage.checkWriteInsideRoot(target)).to.throw(refusal.expected);
      expect(() => storage.writeFileInsideRoot(target, "new")).to.throw(refusal.expected);

      expect(fs.readdirSync(outside)).to.deep.equal(["target.json"]);
      expect(fs.readFileSync(path.join(outside, "target.json"), "utf8")).to.equal(OUTSIDE);
    });
  }

  it("saves through NodeFile and NodeFolder without following a linked folder", async function () {
    linkOrSkip(this, outside, path.join(root, "pack", "models"), "dir");
    const storage = confinedStorage();
    const folder = await storage.rootFolder.ensureFolderFromRelativePath("/pack/models/entity/", true);
    const file = folder.ensureFile("beetle.geo.json");
    file.setContent("{}");

    await expectRejection(folder.ensureExists(), "it's a symbolic link");
    await expectRejection(file.saveContent(), "it's a symbolic link");
    expect(file.needsSave).to.equal(true);
    expect(fs.readdirSync(outside)).to.deep.equal(["target.json"]);
  });

  it("doesn't read, list, delete, or move anything through link/.., which leads outside", async function () {
    // <root>/pack/link/../victim names <root>/pack/victim when resolved, but <outside>/victim on disk.
    linkOrSkip(this, path.join(outside, "deep"), path.join(root, "pack", "link"), "dir");
    fs.mkdirSync(path.join(outside, "deep"));
    for (const [folder, content] of [
      [path.join(outside, "victim"), OUTSIDE],
      [path.join(root, "pack", "victim"), "inside"],
    ]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "keep.txt"), content);
    }
    const storage = confinedStorage();
    storage.skipSymbolicLinks = true;
    const throughLink = () => storage.rootFolder.ensureFolderFromRelativePath("/pack/link/../victim/", true);

    const listed = await throughLink();
    await listed.load(true);
    expect(Object.keys(listed.files)).to.deep.equal([]);
    const file = await listed.ensureFile("keep.txt");
    await file.loadContent();
    expect(file.content).to.not.equal(OUTSIDE);

    for (const change of [
      async () => (await throughLink()).deleteThisFolder(),
      async () => (await throughLink()).moveTo("/pack/renamed"),
      async () => (await (await throughLink()).ensureFile("keep.txt")).moveTo("/pack/moved.txt"),
    ]) {
      await expectRejection(change(), '".." folder');
    }

    expect(fs.readFileSync(path.join(outside, "victim", "keep.txt"), "utf8")).to.equal(OUTSIDE);
    expect(fs.readFileSync(path.join(root, "pack", "victim", "keep.txt"), "utf8")).to.equal("inside");
  });

  it("doesn't read or list through a link whose target has a '..' after another link", async function () {
    if (process.platform === "win32") {
      this.skip(); // a junction's target is always a full path
    }

    // evil -> "inner/../victim": Node's realpathSync removes "inner/.." and checks <root>/pack/victim, but the
    // OS follows inner (to <outside>/deep/a) first, so evil is <outside>/deep/victim.
    fs.mkdirSync(path.join(outside, "deep", "a"), { recursive: true });
    fs.symlinkSync(path.join(outside, "deep", "a"), path.join(root, "pack", "inner"));
    fs.symlinkSync("inner/../victim", path.join(root, "pack", "evil"));
    fs.mkdirSync(path.join(outside, "deep", "victim", "sub"), { recursive: true });
    fs.writeFileSync(path.join(outside, "deep", "victim", "sub", "keep.txt"), OUTSIDE);
    fs.writeFileSync(path.join(outside, "deep", "victim", "sub", "only-outside.txt"), OUTSIDE);
    fs.mkdirSync(path.join(root, "pack", "victim", "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "pack", "victim", "sub", "keep.txt"), "inside");
    const storage = confinedStorage();
    storage.skipSymbolicLinks = true;

    const listed = await storage.rootFolder.ensureFolderFromRelativePath("/pack/evil/sub/", true);
    await listed.load(true);
    expect(Object.keys(listed.files)).to.not.include("only-outside.txt");
    const file = await listed.ensureFile("keep.txt");
    await file.loadContent();
    expect(file.content).to.not.equal(OUTSIDE);
  });

  it("deletes an ordinary folder, and moves a folder and files, inside the root", async function () {
    for (const folder of ["pack/a", "pack/b", "other"]) {
      fs.mkdirSync(path.join(root, folder));
    }
    const storage = confinedStorage();

    await (await storage.rootFolder.ensureFolderFromRelativePath("/pack/a/", true)).deleteThisFolder();
    await (await storage.rootFolder.ensureFolderFromRelativePath("/pack/b/")).moveTo("/other/b2");

    expect(fs.readdirSync(path.join(root, "pack"))).to.deep.equal([]);
    expect(fs.readdirSync(path.join(root, "other"))).to.deep.equal(["b2"]);

    const unsaved = await (await storage.rootFolder.ensureFolderFromRelativePath("/other/")).ensureFile("new.txt");
    unsaved.setContent("new");
    expect(await unsaved.moveTo("/other/renamed.txt")).to.equal(true);

    fs.writeFileSync(path.join(root, "pack", "saved.txt"), "saved");
    const saved = await (await storage.rootFolder.ensureFolderFromRelativePath("/pack/")).ensureFile("saved.txt");
    await saved.moveTo("/other/saved2.txt");
    expect(fs.readdirSync(path.join(root, "pack"))).to.deep.equal([]);
    expect(fs.readFileSync(path.join(root, "other", "saved2.txt"), "utf8")).to.equal("saved");
  });

  it("renames a file to a new case, but not over another file or a hard link to it", function () {
    const pack = path.join(root, "pack");
    fs.writeFileSync(path.join(pack, "a.txt"), "a");
    fs.writeFileSync(path.join(pack, "B.txt"), "b");
    fs.linkSync(path.join(pack, "a.txt"), path.join(pack, "hard.txt"));
    const storage = confinedStorage();

    storage.renameInsideRoot(path.join(pack, "a.txt"), path.join(pack, "A.txt"));
    const refused: [string, string][] = [
      ["A.txt", "B.txt"],
      ["A.txt", "hard.txt"],
      ["b.txt", "B.txt"], // b.txt isn't on disk where case matters
    ];

    try {
      // Where case matters, two names that differ only in case can be hard links to one file.
      fs.linkSync(path.join(pack, "A.txt"), path.join(pack, "a.txt"));
      refused.push(["a.txt", "A.txt"]);
    } catch {
      // This file system ignores case, so a.txt is A.txt.
    }

    for (const [from, to] of refused) {
      expect(() => storage.renameInsideRoot(path.join(pack, from), path.join(pack, to))).to.throw("already there");
    }
    expect(fs.readdirSync(pack)).to.include.members(["A.txt", "B.txt", "hard.txt"]);
  });

  it("writes inside a deploy root given as a link or with '..' in it, following only the links it's told to", async function () {
    // A deploy root is the user's choice (com.mojang may be a link to another drive), so createConfined resolves it.
    linkOrSkip(this, root, path.join(tempRoot, "linked-root"), "dir");
    linkOrSkip(this, outside, path.join(root, "pack", "out"), "dir");
    // A folder Creator Tools names that the user moved elsewhere, such as com.mojang's minecraftWorlds.
    const moved = path.join(tempRoot, "moved");
    fs.mkdirSync(moved);
    linkOrSkip(this, moved, path.join(root, "worlds"), "dir");
    const withParent = outside + path.sep + ".." + path.sep + "project";

    for (const [index, given] of [path.join(tempRoot, "linked-root"), withParent].entries()) {
      const storage = NodeStorage.createConfined(given, { followLinkedRoot: true, followedLinkNames: ["worlds"] });

      for (const folderPath of ["/pack/", "/worlds/"]) {
        const file = (await storage.rootFolder.ensureFolderFromRelativePath(folderPath, true)).ensureFile(
          `new${index}.json`
        );
        file.setContent("{}");
        await file.saveContent();
      }

      const pack = await storage.rootFolder.ensureFolderFromRelativePath("/pack/", true);
      await expectRejection(pack.ensureFolder("out").ensureExists(), "it's a symbolic link");
    }

    expect(fs.readdirSync(path.join(root, "pack")).sort()).to.deep.equal(["new0.json", "new1.json", "out"]);
    expect(fs.readdirSync(moved).sort()).to.deep.equal(["new0.json", "new1.json"]);
    expect(fs.readdirSync(outside)).to.deep.equal(["target.json"]);

    // Without followLinkedRoot, a root that is a link is refused like any other link.
    const unfollowed = NodeStorage.createConfined(path.join(tempRoot, "linked-root"));
    await expectRejection(unfollowed.rootFolder.ensureFolder("pack").ensureExists(), "it's a symbolic link");

    // The constructor would turn \\server\share into a folder on the current drive.
    for (const networkPath of ["\\\\server\\share\\mods", "//server/share/mods"]) {
      expect(() => NodeStorage.createConfined(networkPath)).to.throw("network (UNC) and device paths");
    }
  });

  it("reports a file a confined write replaced as changed to its watchers, and not its temporary file", async function () {
    const target = path.join(root, "pack", "manifest.json");
    fs.writeFileSync(target, "old");
    const storage = confinedStorage();
    const changes: string[] = [];
    storage.onStorageChange.subscribe((_storage, change) => changes.push(`${change.changeType} ${change.path}`));
    // As if watching, without waiting on the platform's watcher: the events below are the ones a replace raises.
    (storage as any)._watchers.set("test", []);

    storage.writeFileInsideRoot(target, "new");
    await (storage as any)._processWatchEvent("rename", path.join("pack", ".mct-0123abcd-456.tmp"));
    await (storage as any)._processWatchEvent("rename", path.join("pack", "manifest.json"));
    fs.writeFileSync(path.join(root, "pack", "added.json"), "{}");
    await (storage as any)._processWatchEvent("rename", path.join("pack", "added.json"));

    expect(changes).to.deep.equal(["modified /pack/manifest.json", "added /pack/added.json"]);
  });

  it("replaces a hard-linked file, leaving the other link's content unchanged", function () {
    const target = path.join(root, "pack", "target.json");
    fs.linkSync(path.join(outside, "target.json"), target);

    confinedStorage().writeFileInsideRoot(target, "new");

    expect(fs.readFileSync(target, "utf8")).to.equal("new");
    expect(fs.readFileSync(path.join(outside, "target.json"), "utf8")).to.equal(OUTSIDE);
    expect(fs.readdirSync(path.join(root, "pack"))).to.deep.equal(["target.json"]);
  });

  it("doesn't replace a read-only file", function () {
    if (process.platform !== "win32" && process.getuid?.() === 0) {
      this.skip(); // root can write any file
    }

    const target = path.join(root, "pack", "locked.json");
    fs.writeFileSync(target, "old");
    fs.chmodSync(target, 0o444);

    try {
      expect(() => confinedStorage().writeFileInsideRoot(target, "new")).to.throw("it's read-only");
      expect(fs.readFileSync(target, "utf8")).to.equal("old");
      expect(fs.readdirSync(path.join(root, "pack"))).to.deep.equal(["locked.json"]);
    } finally {
      fs.chmodSync(target, 0o644);
    }
  });

  async function expectRejection(promise: Promise<unknown>, message: string) {
    try {
      await promise;
    } catch (error) {
      expect((error as Error).message).to.contain(message);
      return;
    }
    throw new Error(`Expected a rejection containing "${message}"`);
  }
});
