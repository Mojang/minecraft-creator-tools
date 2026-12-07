// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Tests the .mct/mcp/prefs.json opt-in that the MCP image-writing tools need. A refusal names one prefs.json and
 * its content, and saving exactly that lets the next call in the same session write. The lookup reads the disk on
 * every call, so creating, fixing, or removing the opt-in applies to the next call. Writes create unused paths
 * exclusively; existing files and links are refused without changing their contents or access policy.
 */

import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import { createRequire } from "module";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import CreatorToolsHost from "../app/CreatorToolsHost";
import ImageCodecNode from "../local/ImageCodecNode";
import MinecraftMcpServer from "../local/MinecraftMcpServer";
import TestPaths from "./TestPaths";

const WRITE_KEY = "allowImageFileWritesInDescendentFolders";
const READ_KEY = "allowImageFileReadsInDescendentFolders";
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
/** The content of a file outside the allowed folder, which the tools must never change or read. */
const OUTSIDE_CONTENT = "a file outside the allowed folder";
/** Node's own fs exports. Node's fs functions call each other through them, so a test can make one call fail. */
const nodeFs: Pick<typeof fs, "writeSync"> = createRequire(
  path.join(TestPaths.appRoot, "src", "test", "McpImageFilePrefsTest.ts")
)("fs");

function tinyPngBase64(): string {
  const pixels = new Uint8Array(2 * 2 * 4).fill(255);
  return Buffer.from(ImageCodecNode.encodeToPng(pixels, 2, 2)!).toString("base64");
}

/**
 * Creates a symlink, or skips the test where this user can't create one, such as on Windows without Developer
 * Mode. Folder links are junctions on Windows, which any user can create.
 */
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

// Calls the op that each registered tool runs.
const imageWriteTools: {
  name: string;
  write: (server: MinecraftMcpServer, filePath: string) => Promise<CallToolResult>;
}[] = [
  {
    name: "writeImageFile",
    write: (server, filePath) => server._writeImageFileFromBase64Op({ filePath, base64Data: tinyPngBase64() }),
  },
  {
    name: "writeImageFileFromSvg",
    write: (server, filePath) =>
      server._writeImageFileFromSvgOp({
        filePath,
        svgContent:
          '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="#f00"/></svg>',
      }),
  },
  {
    name: "writeImageFileFromPixelArt",
    write: (server, filePath) =>
      server._writeImageFileFromPixelArtOp({
        filePath,
        lines: ["RG", "GR"],
        palette: { R: { hex: "#FF0000" }, G: { hex: "#00FF00" } },
      }),
  },
];

const writePixelArt = imageWriteTools[2].write;

function resultText(result: CallToolResult): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/** Reads the prefs.json path and the JSON content that a refusal says to save. */
function parseRefusal(result: CallToolResult): { prefsPath: string; content: object } {
  const text = resultText(result);
  const pathMatch = / and its subfolders, (?:create|replace the content of|edit) (.+?prefs\.json)(?: with| so)/.exec(
    text
  );
  const jsonMatch = /\n(\{\n[\s\S]*?\n\})\n/.exec(text);
  expect(pathMatch, text).to.not.equal(null);
  expect(jsonMatch, text).to.not.equal(null);

  return { prefsPath: pathMatch![1], content: JSON.parse(jsonMatch![1]) };
}

function savePrefs(prefsPath: string, content: string | object) {
  fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
  fs.writeFileSync(prefsPath, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function expectPngWritten(result: CallToolResult, filePath: string) {
  expect(result.isError, resultText(result)).to.not.equal(true);
  expect(fs.readFileSync(filePath).subarray(0, 8).equals(PNG_SIGNATURE)).to.equal(true);
}

function expectRefused(result: CallToolResult, filePath: string) {
  expect(result.isError, resultText(result)).to.equal(true);
  expect(resultText(result)).to.contain("Image file writing is not authorized for this path: " + filePath);
  expect(fs.existsSync(filePath)).to.equal(false);
}

function expectFileMetadataUnchanged(filePath: string, before: fs.Stats) {
  const { dev, ino, mode, nlink, uid, gid, size, mtimeMs, ctimeMs } = before;
  expect(fs.lstatSync(filePath)).to.include({ dev, ino, mode, nlink, uid, gid, size, mtimeMs, ctimeMs });
}

describe("MCP image tools' prefs.json opt-in", function () {
  // The first SVG write loads the native resvg module, which can take several seconds.
  this.timeout(30000);

  let tempRoot: string;
  let nestRoot: string;
  let projectFolder: string;
  let previousEncodeToPng: typeof CreatorToolsHost.encodeToPng;

  const texturePath = () => path.join(projectFolder, "resource_packs", "goblin", "textures", "items", "hammer.png");
  const prefsPathIn = (folder: string) => path.join(folder, ".mct", "mcp", "prefs.json");
  /** For an image whose folder is 3 folders below this one, all 10 folders the lookup checks are inside tempRoot. */
  const deepFolder = (...names: string[]) => path.join(nestRoot, "b", "c", "d", "e", "f", ...names);
  /** A file outside the allowed project folder, holding OUTSIDE_CONTENT unless content is given. */
  const createOutsideFile = (name = "secret.png", content: string | Uint8Array = OUTSIDE_CONTENT) => {
    const outsideFile = path.join(tempRoot, "outside", name);
    fs.mkdirSync(path.dirname(outsideFile), { recursive: true });
    fs.writeFileSync(outsideFile, content);
    return outsideFile;
  };

  before(function () {
    previousEncodeToPng = CreatorToolsHost.encodeToPng;
    CreatorToolsHost.encodeToPng = ImageCodecNode.encodeToPng;
  });

  after(function () {
    CreatorToolsHost.encodeToPng = previousEncodeToPng;
  });

  beforeEach(function () {
    const scratchRoot = path.join(TestPaths.appRoot, "debugoutput");
    fs.mkdirSync(scratchRoot, { recursive: true });
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(scratchRoot, "mct-image-prefs-")));
    // The lookup checks the image's folder and 9 folders above it. Nesting keeps all 10 inside tempRoot, so a
    // prefs.json elsewhere on the machine can't change the results.
    nestRoot = path.join(tempRoot, "a");
    projectFolder = path.join(nestRoot, "b", "c", "d", "e", "goblin-addon");
    fs.mkdirSync(path.dirname(texturePath()), { recursive: true });
    fs.mkdirSync(path.join(projectFolder, "behavior_packs", "goblin"), { recursive: true });
  });

  afterEach(function () {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  for (const tool of imageWriteTools) {
    it(`${tool.name} observes permission grants and revocations in the same session`, async function () {
      const server = new MinecraftMcpServer();
      const result = await tool.write(server, texturePath());

      expectRefused(result, texturePath());
      expect(parseRefusal(result)).to.deep.equal({
        prefsPath: prefsPathIn(projectFolder),
        content: { [WRITE_KEY]: true },
      });
      expect(resultText(result)).to.contain("ask them before creating it");

      const { prefsPath, content } = parseRefusal(result);
      const falseTarget = path.join(path.dirname(texturePath()), "initially-denied.png");
      savePrefs(prefsPath, { [WRITE_KEY]: false });
      expectRefused(await tool.write(server, falseTarget), falseTarget);

      savePrefs(prefsPath, content);
      expectPngWritten(await tool.write(server, texturePath()), texturePath());
      expectPngWritten(await tool.write(server, falseTarget), falseTarget);

      for (const [index, revoked] of [{ [WRITE_KEY]: false }, {}].entries()) {
        savePrefs(prefsPath, revoked);
        const unusedTarget = path.join(path.dirname(texturePath()), `revoked-${index}.png`);
        expectRefused(await tool.write(server, unusedTarget), unusedTarget);
      }

      fs.rmSync(prefsPath);
      const unusedTarget = path.join(path.dirname(texturePath()), "deleted-prefs.png");
      expectRefused(await tool.write(server, unusedTarget), unusedTarget);
    });

    it(`${tool.name} refuses an existing image without changing its bytes, inode or permissions`, async function () {
      savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
      fs.writeFileSync(texturePath(), OUTSIDE_CONTENT);
      const before = fs.statSync(texturePath());

      const result = await tool.write(new MinecraftMcpServer(), texturePath());

      expect(result.isError, resultText(result)).to.equal(true);
      expect(resultText(result)).to.contain("Choose a new, unused output path");
      expectFileMetadataUnchanged(texturePath(), before);
      expect(fs.readFileSync(texturePath(), "utf8")).to.equal(OUTSIDE_CONTENT);
      expect(fs.readdirSync(path.dirname(texturePath()))).to.deep.equal(["hammer.png"]);
    });

    it(`${tool.name} refuses a target that's a symlink to a file outside the allowed folder`, async function () {
      savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
      const outsideFile = createOutsideFile();
      linkOrSkip(this, outsideFile, texturePath(), "file");
      const before = fs.lstatSync(texturePath());

      const result = await tool.write(new MinecraftMcpServer(), texturePath());

      expect(result.isError, resultText(result)).to.equal(true);
      expect(resultText(result)).to.contain("Choose a new, unused output path");
      expect(fs.lstatSync(texturePath()).isSymbolicLink()).to.equal(true);
      expectFileMetadataUnchanged(texturePath(), before);
      expect(fs.readFileSync(outsideFile, "utf8")).to.equal(OUTSIDE_CONTENT);
    });

    it(`${tool.name} refuses a hard-linked target without changing either inode reference`, async function () {
      savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
      const outsideFile = createOutsideFile();
      fs.linkSync(outsideFile, texturePath());
      const before = fs.statSync(outsideFile);

      const result = await tool.write(new MinecraftMcpServer(), texturePath());

      expect(result.isError, resultText(result)).to.equal(true);
      expect(resultText(result)).to.contain("Choose a new, unused output path");
      expectFileMetadataUnchanged(texturePath(), before);
      expectFileMetadataUnchanged(outsideFile, before);
      expect(fs.readFileSync(outsideFile, "utf8")).to.equal(OUTSIDE_CONTENT);
    });
  }

  const refusalCases: {
    name: string;
    setUp: () => string;
    existingPrefs?: () => { prefsPath: string; content: string | object };
    expectedPrefsPath: () => string;
    expectedContent: object;
    expectedNote?: () => string;
  }[] = [
    {
      name: "adds the setting to a prefs.json that already applies, keeping its other settings",
      setUp: texturePath,
      existingPrefs: () => ({ prefsPath: prefsPathIn(projectFolder), content: { [READ_KEY]: true } }),
      expectedPrefsPath: () => prefsPathIn(projectFolder),
      expectedContent: { [READ_KEY]: true, [WRITE_KEY]: true },
      expectedNote: () =>
        `${prefsPathIn(projectFolder)} applies to this path, but it doesn't set "${WRITE_KEY}" to true.`,
    },
    {
      name: "says when the prefs.json that applies turns image writes off",
      setUp: texturePath,
      existingPrefs: () => ({ prefsPath: prefsPathIn(projectFolder), content: { [WRITE_KEY]: false } }),
      expectedPrefsPath: () => prefsPathIn(projectFolder),
      expectedContent: { [WRITE_KEY]: true },
      expectedNote: () => `${prefsPathIn(projectFolder)} applies to this path and sets "${WRITE_KEY}" to false.`,
    },
    {
      name: "names a prefs.json that isn't valid JSON, so saving the suggested content fixes it",
      setUp: texturePath,
      existingPrefs: () => ({ prefsPath: prefsPathIn(projectFolder), content: `{ ${WRITE_KEY}: true }` }),
      expectedPrefsPath: () => prefsPathIn(projectFolder),
      expectedContent: { [WRITE_KEY]: true },
      expectedNote: () => `${prefsPathIn(projectFolder)} isn't valid JSON, so it's ignored.`,
    },
    {
      name: "uses the nearest prefs.json, even when a farther one allows image writes",
      setUp: () => {
        savePrefs(prefsPathIn(path.dirname(projectFolder)), { [WRITE_KEY]: true });
        return texturePath();
      },
      existingPrefs: () => ({ prefsPath: prefsPathIn(projectFolder), content: {} }),
      expectedPrefsPath: () => prefsPathIn(projectFolder),
      expectedContent: { [WRITE_KEY]: true },
    },
    {
      name: "suggests the pack folder when no project folder is on the path, ignoring other folders' packs",
      setUp: () => {
        savePrefs(path.join(deepFolder("goblin_rp"), "manifest.json"), { format_version: 2 });
        fs.mkdirSync(deepFolder("resource_packs"), { recursive: true });
        return path.join(deepFolder("goblin_rp"), "textures", "items", "hammer.png");
      },
      expectedPrefsPath: () => prefsPathIn(deepFolder("goblin_rp")),
      expectedContent: { [WRITE_KEY]: true },
    },
    {
      name: "suggests the image's own folder when there's no project or pack folder in range",
      setUp: () => path.join(deepFolder("g", "h", "art"), "hammer.png"),
      expectedPrefsPath: () => prefsPathIn(deepFolder("g", "h", "art")),
      expectedContent: { [WRITE_KEY]: true },
    },
  ];

  for (const testCase of refusalCases) {
    it(testCase.name, async function () {
      const target = testCase.setUp();
      const existing = testCase.existingPrefs?.();
      if (existing) {
        savePrefs(existing.prefsPath, existing.content);
      }
      const server = new MinecraftMcpServer();

      const refusal = await writePixelArt(server, target);

      expectRefused(refusal, target);
      const { prefsPath, content } = parseRefusal(refusal);
      expect(prefsPath).to.equal(testCase.expectedPrefsPath());
      expect(content).to.deep.equal(testCase.expectedContent);
      expect(resultText(refusal)).to.contain(existing ? "replace the content of" : "create");
      if (testCase.expectedNote) {
        expect(resultText(refusal)).to.contain(testCase.expectedNote());
      }

      savePrefs(prefsPath, content);
      expectPngWritten(await writePixelArt(server, target), target);
    });
  }

  it("reads a prefs.json saved with a byte order mark", async function () {
    savePrefs(prefsPathIn(projectFolder), "\uFEFF" + JSON.stringify({ [WRITE_KEY]: true }));

    expectPngWritten(await writePixelArt(new MinecraftMcpServer(), texturePath()), texturePath());
  });

  it("keeps a refusal short and shows no other content from a large prefs.json, asking for an edit", async function () {
    const otherValue = "OTHER SETTING VALUE ".repeat(100000);
    savePrefs(prefsPathIn(projectFolder), { [READ_KEY]: true, [WRITE_KEY]: "yes", someOtherTool: otherValue });
    const server = new MinecraftMcpServer();

    const refusal = await writePixelArt(server, texturePath());

    expectRefused(refusal, texturePath());
    const text = resultText(refusal);
    expect(text.length).to.be.below(4096);
    expect(text).to.not.contain("OTHER SETTING VALUE");
    expect(text).to.not.contain("someOtherTool");
    expect(text).to.contain("keeping its 1 other setting (not shown here)");
    const { prefsPath, content } = parseRefusal(refusal);
    expect(prefsPath).to.equal(prefsPathIn(projectFolder));
    expect(content).to.deep.equal({ [READ_KEY]: true, [WRITE_KEY]: true });

    const existing = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
    savePrefs(prefsPath, { ...existing, ...content });
    expectPngWritten(await writePixelArt(server, texturePath()), texturePath());
    expect(JSON.parse(fs.readFileSync(prefsPath, "utf8")).someOtherTool).to.equal(otherValue);
  });

  it("uses the same permission folder for relative paths and creates missing output folders", async function () {
    const previousCwd = process.cwd();
    const target = path.join(projectFolder, "new-textures", "nested", "icon.PNG");
    savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });

    try {
      process.chdir(projectFolder);
      expectPngWritten(await writePixelArt(new MinecraftMcpServer(), path.relative(projectFolder, target)), target);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("ignores a prefs.json more than 9 folders above the image's folder", async function () {
    const server = new MinecraftMcpServer();
    savePrefs(prefsPathIn(tempRoot), { [WRITE_KEY]: true });

    const refusal = await writePixelArt(server, texturePath());
    expectRefused(refusal, texturePath());
    expect(parseRefusal(refusal).prefsPath).to.equal(prefsPathIn(projectFolder));

    savePrefs(prefsPathIn(nestRoot), { [WRITE_KEY]: true });
    expectPngWritten(await writePixelArt(server, texturePath()), texturePath());
  });

  const symlinkCases: { name: string; allowWrites: boolean; targetBelowLink: string[] }[] = [
    {
      name: "rejects a path into a symlinked folder before suggesting a prefs.json",
      allowWrites: false,
      targetBelowLink: ["hammer.png"],
    },
    {
      name: "rejects a path below a symlinked folder even when its folder doesn't exist yet, creating nothing",
      allowWrites: true,
      targetBelowLink: ["new-icons", "hammer.png"],
    },
  ];

  for (const testCase of symlinkCases) {
    it(testCase.name, async function () {
      const linkedFolder = path.join(projectFolder, "linked-textures");
      linkOrSkip(this, path.dirname(texturePath()), linkedFolder, "dir");
      if (testCase.allowWrites) {
        savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
      }
      const target = path.join(linkedFolder, ...testCase.targetBelowLink);

      const result = await writePixelArt(new MinecraftMcpServer(), target);

      expect(result.isError, resultText(result)).to.equal(true);
      expect(resultText(result)).to.contain("goes through a symlink");
      expect(resultText(result)).to.contain(`${linkedFolder} is a link.`);
      expect(resultText(result)).to.not.contain(path.dirname(texturePath()));
      expect(resultText(result)).to.not.contain("Use the resolved path instead");
      expect(resultText(result)).to.not.contain("prefs.json");
      expect(fs.readdirSync(path.dirname(texturePath())), "nothing written through the symlink").to.deep.equal([]);
    });
  }

  it("refuses a target that's a symlink to a missing file outside the allowed folder, creating nothing", async function () {
    savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
    const outsideFile = path.join(path.dirname(createOutsideFile()), "new.png");
    linkOrSkip(this, outsideFile, texturePath(), "file");

    const result = await writePixelArt(new MinecraftMcpServer(), texturePath());

    expect(result.isError, resultText(result)).to.equal(true);
    expect(resultText(result)).to.contain("Choose a new, unused output path");
    expect(fs.existsSync(outsideFile)).to.equal(false);
  });

  it("refuses a target with a .. folder after a link, which would write where the link leads", async function () {
    savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
    const outsideFolder = path.join(path.dirname(createOutsideFile()), "deep");
    fs.mkdirSync(outsideFolder);
    linkOrSkip(this, outsideFolder, path.join(projectFolder, "up-link"), "dir");
    // Normalizing gives <project>/escape.png, but the file system follows up-link first.
    const target = [projectFolder, "up-link", "..", "escape.png"].join(path.sep);

    const result = await writePixelArt(new MinecraftMcpServer(), target);

    expect(result.isError, resultText(result)).to.equal(true);
    expect(resultText(result)).to.contain("directory traversal sequences");
    expect(fs.existsSync(path.join(path.dirname(outsideFolder), "escape.png"))).to.equal(false);
    expect(fs.existsSync(path.join(projectFolder, "escape.png"))).to.equal(false);
  });

  it("refuses to read an image through a symlink at the path", async function () {
    savePrefs(prefsPathIn(projectFolder), { [READ_KEY]: true });
    const outsideFile = createOutsideFile("secret.png", Buffer.from(tinyPngBase64(), "base64"));
    linkOrSkip(this, outsideFile, texturePath(), "file");

    const result = await new MinecraftMcpServer()._readImageFileOp({ filePath: texturePath() });

    expect(result.isError, resultText(result)).to.equal(true);
    expect(resultText(result)).to.contain("File path is a symlink, which is not allowed: " + texturePath());
    expect(result.content.some((part) => part.type === "image")).to.equal(false);
  });

  it("refuses a file created after SVG path validation without replacing it", async function () {
    savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
    const pendingWrite = imageWriteTools[1].write(new MinecraftMcpServer(), texturePath());
    // SVG's awaited module import yields after validation but before exclusive creation.
    fs.writeFileSync(texturePath(), OUTSIDE_CONTENT);
    const before = fs.statSync(texturePath());

    const result = await pendingWrite;

    expect(result.isError, resultText(result)).to.equal(true);
    expect(resultText(result)).to.contain("Choose a new, unused output path");
    expectFileMetadataUnchanged(texturePath(), before);
    expect(fs.readFileSync(texturePath(), "utf8")).to.equal(OUTSIDE_CONTENT);
  });

  it("creates new files with normal POSIX mode defaults", function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const previousUmask = process.umask(0o022);

    try {
      MinecraftMcpServer.createImageFile(texturePath(), PNG_SIGNATURE);
      expect(fs.statSync(texturePath()).mode & 0o777).to.equal(0o644);
    } finally {
      process.umask(previousUmask);
    }
  });

  it("reports a partial write failure and closes its descriptor without deleting the output", async function () {
    savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
    const realWriteSync = nodeFs.writeSync;
    let createdFd: number | undefined;
    let pendingWrite: Promise<CallToolResult>;

    try {
      nodeFs.writeSync = ((fd: number) => {
        createdFd = fd;
        realWriteSync(fd, PNG_SIGNATURE, 0, 4);
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }) as typeof fs.writeSync;
      pendingWrite = imageWriteTools[0].write(new MinecraftMcpServer(), texturePath());
    } finally {
      nodeFs.writeSync = realWriteSync;
    }

    const result = await pendingWrite;
    expect(result.isError, resultText(result)).to.equal(true);
    expect(resultText(result), resultText(result)).to.contain("ENOSPC");
    expect(resultText(result)).to.contain("An incomplete output may remain");
    expect(resultText(result)).to.contain("choose a new, unused output path");
    expect(createdFd).to.not.equal(undefined);
    expect(() => fs.fstatSync(createdFd!))
      .to.throw()
      .with.property("code", "EBADF");
    expect(fs.readFileSync(texturePath()).equals(PNG_SIGNATURE.subarray(0, 4))).to.equal(true);
    expect(fs.readdirSync(path.dirname(texturePath()))).to.deep.equal(["hammer.png"]);
  });

  it("doesn't delete another actor's replacement after a failed POSIX write", async function () {
    if (process.platform === "win32") {
      // Replacing an open destination is not portable to Windows; the write-failure contract is tested above.
      this.skip();
    }
    savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
    const replacement = createOutsideFile("replacement.png");
    const realWriteSync = nodeFs.writeSync;
    let replacementStats: fs.Stats | undefined;
    let pendingWrite: Promise<CallToolResult>;

    try {
      nodeFs.writeSync = (() => {
        fs.renameSync(replacement, texturePath());
        replacementStats = fs.statSync(texturePath());
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }) as typeof fs.writeSync;
      pendingWrite = imageWriteTools[0].write(new MinecraftMcpServer(), texturePath());
    } finally {
      nodeFs.writeSync = realWriteSync;
    }

    const result = await pendingWrite;
    expect(result.isError, resultText(result)).to.equal(true);
    expect(resultText(result), resultText(result)).to.contain("ENOSPC");
    expectFileMetadataUnchanged(texturePath(), replacementStats!);
    expect(fs.readFileSync(texturePath(), "utf8")).to.equal(OUTSIDE_CONTENT);
  });

  it("doesn't replace a read-only image file", async function () {
    savePrefs(prefsPathIn(projectFolder), { [WRITE_KEY]: true });
    fs.writeFileSync(texturePath(), "read-only");
    fs.chmodSync(texturePath(), 0o444);

    try {
      const result = await writePixelArt(new MinecraftMcpServer(), texturePath());

      expect(result.isError, resultText(result)).to.equal(true);
      expect(fs.readFileSync(texturePath(), "utf8")).to.equal("read-only");
      expect(fs.readdirSync(path.dirname(texturePath()))).to.deep.equal(["hammer.png"]);
    } finally {
      fs.chmodSync(texturePath(), 0o666);
    }
  });
});
