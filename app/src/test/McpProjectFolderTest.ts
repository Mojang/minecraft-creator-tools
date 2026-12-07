// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Tests where the MCP tools that scaffold projects (createProject, addItem) may write. The folder must be inside
 * the folder the user named with -i, after following links, and the tools write to the folder that was
 * checked. Over HTTP (`mct serve`) the tools refuse without `serve -i`. Over stdio (`mct mcp`) without -i, the
 * folder isn't confined, even though the folder the server started in is its working folder.
 */

import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
// Load CreatorToolsHost first. It loads the storage modules in an order that avoids a circular
// import failing ("Class extends value undefined") when this file runs on its own.
import "../app/CreatorToolsHost";
import type CreatorTools from "../app/CreatorTools";
import MinecraftMcpServer from "../local/MinecraftMcpServer";

/** Creates a folder link, or skips the test where this user can't create one. Junctions need no privilege. */
function linkFolderOrSkip(context: Mocha.Context, target: string, linkPath: string) {
  try {
    fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      context.skip();
    }
    throw error;
  }
}

/** A server whose working folder is `workingFolder`, named with -i when `specified`. */
function serverWith(options: { http: boolean; workingFolder?: string; specified?: boolean }): MinecraftMcpServer {
  const server = new MinecraftMcpServer();
  const internals = server as unknown as { _isHttp: boolean; _workingFolder?: string; _projectFolderRoot?: string };
  internals._isHttp = options.http;
  internals._workingFolder = options.workingFolder;
  internals._projectFolderRoot = options.specified === false ? undefined : options.workingFolder;
  return server;
}

type ResolvedFolder = Awaited<ReturnType<MinecraftMcpServer["_resolveProjectFolder"]>>;

function refusalText(resolved: ResolvedFolder): string {
  expect(resolved, "expected a refusal").to.have.property("error");
  return (resolved as { error: { content: { type: string; text?: string }[] } }).error.content
    .map((part) => part.text ?? "")
    .join("\n");
}

describe("MCP project folder checks", function () {
  let root: string;
  let workingFolder: string;
  let outside: string;

  beforeEach(function () {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mct-mcp-project-folder-"));
    workingFolder = path.join(root, "work");
    outside = path.join(root, "outside");
    fs.mkdirSync(workingFolder);
    fs.mkdirSync(outside);
  });

  afterEach(function () {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const cases: {
    name: string;
    http: boolean;
    hasWorkingFolder: boolean;
    /** False when the working folder is only the folder the server started in, not one named with -i. */
    specified?: boolean;
    target: () => string;
    refusal?: RegExp;
  }[] = [
    {
      name: "allows a new folder inside -i",
      http: false,
      hasWorkingFolder: true,
      target: () => path.join(workingFolder, "new_addon"),
    },
    {
      name: "allows the -i folder itself",
      http: false,
      hasWorkingFolder: true,
      target: () => workingFolder,
    },
    {
      name: "refuses a folder outside -i",
      http: false,
      hasWorkingFolder: true,
      target: () => path.join(outside, "new_addon"),
      refusal: /started with \(-i\)/,
    },
    {
      name: "allows any folder over stdio when the working folder is only the folder it started in",
      http: false,
      hasWorkingFolder: true,
      specified: false,
      target: () => path.join(outside, "new_addon"),
    },
    {
      name: "refuses every folder over HTTP without a working folder",
      http: true,
      hasWorkingFolder: false,
      target: () => path.join(outside, "new_addon"),
      refusal: /mct serve -i <folder>/,
    },
    {
      name: "allows a folder inside serve's -i over HTTP",
      http: true,
      hasWorkingFolder: true,
      target: () => path.join(workingFolder, "new_addon"),
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, async function () {
      const server = serverWith({
        http: testCase.http,
        workingFolder: testCase.hasWorkingFolder ? workingFolder : undefined,
        specified: testCase.specified,
      });

      const resolved = await server._resolveProjectFolder(testCase.target(), {});

      if (testCase.refusal) {
        expect(refusalText(resolved)).to.match(testCase.refusal);
      } else {
        expect(resolved).to.have.property("folder");
      }
    });
  }

  it("refuses a link inside -i that leads outside it", async function () {
    const link = path.join(workingFolder, "linked");
    linkFolderOrSkip(this, outside, link);

    const resolved = await serverWith({ http: false, workingFolder })._resolveProjectFolder(path.join(link, "x"), {});

    expect(refusalText(resolved)).to.match(/started with \(-i\)/);
  });

  // Checked lexically, link/../escape is -i/escape, but the file system resolves the link first and writes next to
  // its target. So .. is refused outright.
  it("refuses .. after a link inside -i", async function () {
    fs.mkdirSync(path.join(outside, "deep"));
    const link = path.join(workingFolder, "linked");
    linkFolderOrSkip(this, path.join(outside, "deep"), link);

    const target = link + path.sep + ".." + path.sep + "escape";
    const resolved = await serverWith({ http: false, workingFolder })._resolveProjectFolder(target, {});

    expect(refusalText(resolved)).to.match(/can't contain \.\./);
  });

  it("refuses a folder that holds a link leading outside -i, since the tools write below it", async function () {
    const project = path.join(workingFolder, "project");
    fs.mkdirSync(path.join(project, "behavior_packs"), { recursive: true });
    linkFolderOrSkip(this, outside, path.join(project, "behavior_packs", "linked_bp"));

    const resolved = await serverWith({ http: false, workingFolder })._resolveProjectFolder(project, {});

    expect(refusalText(resolved)).to.match(/linked_bp is a link that leads outside/);
  });

  it("skips folders the tools don't write into, such as .venv and node_modules", async function () {
    for (const folder of [".venv", "node_modules"]) {
      fs.mkdirSync(path.join(workingFolder, folder));
      linkFolderOrSkip(this, outside, path.join(workingFolder, folder, "linked"));
    }

    expect(await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, workingFolder)).to.equal(undefined);
  });

  // The tools can find packs through a link that stays inside -i, so what's behind it is checked too.
  it("refuses a folder whose link inside -i leads to a link outside it", async function () {
    const project = path.join(workingFolder, "project");
    const shared = path.join(workingFolder, "shared");
    fs.mkdirSync(project);
    fs.mkdirSync(shared);
    linkFolderOrSkip(this, shared, path.join(project, "behavior_packs"));
    linkFolderOrSkip(this, outside, path.join(shared, "linked_bp"));

    const problem = await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, project);

    expect(problem).to.match(/linked_bp is a link that leads outside/);
  });

  // A file with another name outside -i would change there too when the tools save it in place.
  it("refuses a folder that holds a file hard-linked outside -i", async function () {
    const outsideFile = path.join(outside, "manifest.json");
    fs.writeFileSync(outsideFile, "{}");
    try {
      fs.linkSync(outsideFile, path.join(workingFolder, "manifest.json"));
    } catch {
      this.skip();
    }

    expect(await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, workingFolder)).to.match(/hard link/);
  });

  it("refuses a link to a file inside -i that's hard-linked outside it", async function () {
    const outsideFile = path.join(outside, "manifest.json");
    const shared = path.join(workingFolder, "shared");
    const project = path.join(workingFolder, "project");
    fs.writeFileSync(outsideFile, "{}");
    fs.mkdirSync(shared);
    fs.mkdirSync(project);
    try {
      fs.linkSync(outsideFile, path.join(shared, "manifest.json"));
      fs.symlinkSync(path.join(shared, "manifest.json"), path.join(project, "manifest.json"));
    } catch {
      this.skip();
    }

    expect(await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, project)).to.match(/hard link/);
  });

  // .vſcode (with a long s) starts with a dot, so the check doesn't walk into it by name. But a file system that
  // ignores case can treat it as .vscode, which createProject writes into.
  it("walks into a folder that the file system treats as .vscode, whatever it's called", async function () {
    const aliased = path.join(workingFolder, ".v\u017Fcode");
    fs.mkdirSync(aliased);
    if (!fs.existsSync(path.join(workingFolder, ".vscode"))) {
      this.skip();
    }
    linkFolderOrSkip(this, outside, path.join(aliased, "linked"));

    expect(await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, workingFolder)).to.match(/linked is a link/);
  });

  // Following a link to a network path connects to that host (and on Windows can send it the user's
  // credentials), so links are read without being followed, including a link to another link.
  it("refuses a link that leads to a network path, through another link, without following it", async function () {
    try {
      // With no type, Windows looks at the target to choose one, which would connect to it.
      fs.symlinkSync("//attacker.example/share", path.join(workingFolder, "b"), "file");
      fs.symlinkSync("b", path.join(workingFolder, "a"), "file");
    } catch {
      this.skip();
    }

    expect(await MinecraftMcpServer._linkChainProblem(path.join(workingFolder, "a", "x"))).to.match(/network path/);
    expect(await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, workingFolder)).to.match(/network path/);
    expect(await MinecraftMcpServer._linkChainProblem(path.join(workingFolder, "plain", "x"))).to.equal(undefined);
  });

  // The file system applies a .. after a link to the link's target, so reading the text as a path (safe/net) would
  // skip the links it actually follows (jump, then outside's net).
  it("reads a link's text one name at a time, refusing a .. that comes after a link", async function () {
    fs.mkdirSync(path.join(outside, "deep"));
    fs.mkdirSync(path.join(workingFolder, "safe"));
    linkFolderOrSkip(this, path.join(outside, "deep"), path.join(workingFolder, "safe", "jump"));
    const alias = path.join(workingFolder, "alias");
    const parentLink = path.join(workingFolder, "parent");
    try {
      fs.symlinkSync("//attacker.example/share", path.join(outside, "net"), "file");
      fs.symlinkSync(["safe", "jump", "..", "net", "project"].join(path.sep), alias, "file");
      fs.symlinkSync(["..", "work", "safe"].join(path.sep), parentLink, "file");
      // Windows reads missing/.. as nothing, so this leads to outside's net there.
      fs.symlinkSync(["missing", "..", "..", "outside", "net"].join(path.sep), path.join(workingFolder, "gap"), "file");
    } catch {
      this.skip();
    }

    expect(await MinecraftMcpServer._linkChainProblem(alias)).to.match(/link followed by \.\./);
    expect(await MinecraftMcpServer._linkChainProblem(path.join(workingFolder, "gap"))).to.match(
      /missing folder followed by \.\./
    );
    expect(await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, workingFolder)).to.match(/followed by \.\./);
    expect(await MinecraftMcpServer._linkChainProblem(parentLink)).to.equal(undefined);
  });

  it("refuses a link whose target was read with a replaced character, without looking it up", async function () {
    // The real path, so the check doesn't stop at a link above the fixture, such as macOS's /var.
    const linkPath = path.join(fs.realpathSync(workingFolder), "lossy");
    try {
      fs.symlinkSync("missing", linkPath, "file");
    } catch {
      this.skip();
    }
    const { promises } = require("fs") as typeof fs;
    const { readlink, lstat } = promises;
    const looked: string[] = [];
    promises.readlink = (async (target: fs.PathLike) =>
      String(target) === linkPath ? "missing\uFFFD" : readlink(target)) as unknown as typeof promises.readlink;
    promises.lstat = (async (target: fs.PathLike) => {
      looked.push(String(target));
      return lstat(target);
    }) as typeof promises.lstat;

    try {
      expect(await MinecraftMcpServer._linkChainProblem(path.join(linkPath, "x"))).to.match(
        /isn't valid Unicode.*lossy$/
      );
      expect(looked).to.include(linkPath);
      expect(looked).to.not.include(path.join(path.dirname(linkPath), "missing\uFFFD"));
    } finally {
      promises.readlink = readlink;
      promises.lstat = lstat;
    }
  });

  // A folder that can't be read could hold a link to a network path, or alias .vscode, so it isn't taken as missing.
  it("treats a path it can't read as unchecked, not missing", async function () {
    const locked = path.join(workingFolder, "locked");
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o000);
    try {
      // Windows ignores these permissions, and an administrator can read the folder anyway.
      if (process.platform === "win32" || process.getuid?.() === 0) {
        this.skip();
      }

      expect(await MinecraftMcpServer._linkChainProblem(path.join(locked, "x", "y"))).to.match(/can't be checked/);
      expect(await MinecraftMcpServer._folderIdentity(path.join(locked, ".vscode"))).to.equal(null);
      expect(await MinecraftMcpServer._folderIdentity(path.join(workingFolder, "missing"))).to.equal(undefined);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  // Windows stores a link to \\?\ or \??\ text in the \??\ form, and reads anything but a drive or UNC path back as
  // stored, so every such form that isn't on a drive could name a network path.
  it("reads link text as a local path only when it can't name a network path", function () {
    const cases: [string, boolean, string | undefined][] = [
      ["..\\other", true, "..\\other"],
      ["C:\\proj", true, "C:\\proj"],
      ["\\??\\C:\\proj", true, "C:\\proj"],
      ["\\\\?\\C:\\proj", true, "C:\\proj"],
      ["\\\\server\\share", true, undefined],
      ["//server/share", false, undefined],
      ["\\??\\UNC\\server\\share", true, undefined],
      ["\\??\\GLOBALROOT\\Device\\Mup\\server\\share", true, undefined],
      ["\\\\?\\Global\\UNC\\server\\share", true, undefined],
      ["\\Device\\Mup\\server\\share", true, undefined],
      ["/srv/share", false, "/srv/share"],
    ];

    for (const [text, isWindows, expected] of cases) {
      expect(MinecraftMcpServer._localLinkTarget(text, isWindows), text).to.equal(expected);
    }
  });

  it("refuses a folder with more entries than it can check", async function () {
    fs.writeFileSync(path.join(workingFolder, "a.json"), "{}");
    fs.writeFileSync(path.join(workingFolder, "b.json"), "{}");

    expect(await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, workingFolder, 1)).to.match(/too many files/);
  });

  it("refuses a file", async function () {
    const file = path.join(workingFolder, "file.json");
    fs.writeFileSync(file, "{}");

    const resolved = await serverWith({ http: false, workingFolder })._resolveProjectFolder(file, {});

    expect(refusalText(resolved)).to.match(/isn't a folder/);
  });

  it("accepts names that storage ignores only outside a pack's command folders, such as test", async function () {
    const resolved = await serverWith({ http: false, workingFolder })._resolveProjectFolder(
      path.join(workingFolder, "new_addon"),
      { newName: "test", creator: "Metadata" }
    );

    expect(resolved).to.have.property("folder");
  });

  // An editor's lock file, such as Emacs's .#name, is a broken link to a name next to it.
  it("ignores a broken link that points inside -i", async function () {
    try {
      fs.symlinkSync("user@host.1234", path.join(workingFolder, ".#notes.txt"));
    } catch {
      this.skip();
    }

    expect(await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, workingFolder)).to.equal(undefined);
  });

  // The file system follows lnk before it applies .., so this writes next to the parent of -i.
  it("refuses a broken link whose path goes through another link and then ..", async function () {
    fs.mkdirSync(path.join(workingFolder, "a", "b", "c"), { recursive: true });
    fs.mkdirSync(path.join(workingFolder, "t"));
    linkFolderOrSkip(this, path.join(workingFolder, "t"), path.join(workingFolder, "a", "b", "c", "lnk"));
    try {
      fs.symlinkSync(
        ["a", "b", "c", "lnk", "..", "..", "escaped.json"].join("/"),
        path.join(workingFolder, "evil.json")
      );
    } catch {
      this.skip();
    }

    // lnk's target exists, so writing through evil.json would create escaped.json next to the parent of -i.
    expect(await MinecraftMcpServer._findLinkLeavingRoot(workingFolder, workingFolder)).to.match(
      /evil\.json goes through a link followed by \.\./
    );
  });

  // On Windows, even checking whether a network path exists connects to its host, which can get the user's
  // credentials, so these are refused before anything touches the disk.
  it("refuses a network path without touching the file system", async function () {
    const server = serverWith({ http: false, workingFolder });
    const nodeFs = require("fs") as typeof fs;
    const { existsSync, promises } = nodeFs;
    const originalRealpath = promises.realpath;
    const touched: string[] = [];
    nodeFs.existsSync = (target: fs.PathLike) => {
      touched.push(String(target));
      return false;
    };
    promises.realpath = (async (target: fs.PathLike) => {
      touched.push(String(target));
      return String(target);
    }) as typeof promises.realpath;

    try {
      const resolved = await server._resolveProjectFolder("//attacker.example/share/new_addon", {});

      expect(refusalText(resolved)).to.match(/network path/);
      expect(touched).to.deep.equal([]);
    } finally {
      nodeFs.existsSync = existsSync;
      promises.realpath = originalRealpath;
    }
  });

  // The link check skips dot folders and node_modules, so names can't make the tools write there either.
  for (const name of ["../../escape", ".git", "node_modules"]) {
    it(`refuses the name ${name}, since the tools turn names into files`, async function () {
      const resolved = await serverWith({ http: false, workingFolder })._resolveProjectFolder(
        path.join(workingFolder, "new_addon"),
        { name }
      );

      expect(refusalText(resolved)).to.match(/name is used as a file name/);
    });
  }

  // On Windows, the real path of a mapped network drive is a \\server\share path, which NodeStorage mangles. On
  // macOS the temporary folder's real path is under /private, so this shows the folder isn't its real path.
  it("writes to the folder as given, not its real path", async function () {
    const target = path.join(workingFolder, "new_addon");
    const resolved = await serverWith({ http: false, workingFolder })._resolveProjectFolder(target, {
      name: "new_addon",
    });

    expect(resolved).to.deep.equal({ folder: path.resolve(target) });
  });

  it("refuses createProject outside -i before creating anything", async function () {
    const server = serverWith({ http: false, workingFolder });
    (server as unknown as { _creatorTools: CreatorTools })._creatorTools = {} as CreatorTools;
    const target = path.join(outside, "new_addon");

    const result = await server._createOp({
      folderPathToCreateProjectAt: target,
      title: "New add-on",
      newName: "new_addon",
      creator: "tester",
      template: "addonStarter",
    });

    expect(result.isError).to.equal(true);
    expect(fs.existsSync(target)).to.equal(false);
  });
});
