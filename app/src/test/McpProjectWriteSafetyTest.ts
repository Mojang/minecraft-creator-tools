// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Tests that the MCP tools that write into a project (designModel, designStructure, createMinecraftContent) stay
 * in it and in the right packs. They never write through a symbolic link: not at a file they save, not at a
 * folder on the way (including design_packs/ and .mct/previews/), and not at the project folder itself. An add-on
 * can ship links (git checks them out), and these tools have no prefs.json opt-in, so the project folder is the
 * only boundary. They also keep design files out of packs that ship. NodeStorage.spec.ts tests the confined
 * writes themselves, and ProjectPackFolders.spec.ts how packs are picked; this file tests the tools.
 */

import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import JSZip from "jszip";
import CreatorToolsHost from "../app/CreatorToolsHost";
import ImageCodecNode from "../local/ImageCodecNode";
import MinecraftMcpServer from "../local/MinecraftMcpServer";
import NodeStorage from "../local/NodeStorage";
import Project from "../app/Project";
import { parseJsonWithComments } from "../core/JsonUtilities";
import { IMcpModelDesign } from "../minecraft/IMcpModelDesign";
import TestPaths, { ITestEnvironment } from "./TestPaths";

const OUTSIDE = "OUTSIDE THE PROJECT: must not change";
const FIXTURE = path.join(TestPaths.repoRoot, "plugins", "evals", "fixtures", "invisible-mob");
const solid = (color: string) => ({ background: { type: "solid" as const, colors: [color] } });
const DESIGN: IMcpModelDesign = {
  identifier: "glow_beetle",
  textureSize: [64, 64],
  bones: [
    {
      name: "body",
      cubes: [
        {
          origin: [-8, 0, -8],
          size: [16, 16, 16],
          faces: {
            north: solid("#FF0000"),
            south: solid("#00FF00"),
            east: solid("#0000FF"),
            west: solid("#FFFF00"),
            up: solid("#FF00FF"),
            down: solid("#00FFFF"),
          },
        },
      ],
    },
  ],
};
const BLOCK_VOLUME = {
  southWestBottom: { x: 0, y: 0, z: 0 },
  blockLayersBottomToTop: [["SS", "SS"]],
  key: { S: { typeId: "minecraft:stone" } },
};

/** Creates a symlink, or skips the test where this user can't (Windows without Developer Mode). */
function linkOrSkip(context: Mocha.Context, target: string, linkPath: string, kind: "file" | "dir") {
  fs.rmSync(linkPath, { recursive: true, force: true });
  try {
    fs.symlinkSync(target, linkPath, kind === "dir" && process.platform === "win32" ? "junction" : kind);
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      context.skip();
    }
    throw error;
  }
}

function resultText(result: CallToolResult): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function listFiles(folder: string): string[] {
  return (fs.readdirSync(folder, { recursive: true }) as string[]).filter((entry) =>
    fs.statSync(path.join(folder, entry)).isFile()
  );
}

describe("MCP tools that write into a project", function () {
  let env: ITestEnvironment;
  let previousEncodeToPng: typeof CreatorToolsHost.encodeToPng;
  let tempRoot: string;
  let project: string;
  let outside: string;

  before(async function () {
    env = await TestPaths.createTestEnvironment();
    previousEncodeToPng = CreatorToolsHost.encodeToPng;
    CreatorToolsHost.encodeToPng = ImageCodecNode.encodeToPng;
  });

  after(function () {
    CreatorToolsHost.encodeToPng = previousEncodeToPng;
  });

  beforeEach(function () {
    const scratchRoot = path.join(TestPaths.appRoot, "debugoutput");
    fs.mkdirSync(scratchRoot, { recursive: true });
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(scratchRoot, "mct-design-links-")));
    project = path.join(tempRoot, "invisible-mob");
    outside = path.join(tempRoot, "outside");
    fs.cpSync(FIXTURE, project, { recursive: true });
    fs.mkdirSync(outside);
  });

  afterEach(function () {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  /** A server whose preview web server and headless browser are fakes that return a small PNG. */
  function createServer(): any {
    const server = new MinecraftMcpServer() as any;
    server._creatorTools = env.creatorTools;
    server._env = {};
    server._serverManager = { features: 0 };
    server._ensureLocalHttpServer = async () => ({ registerTempContent() {}, unregisterTempContent() {} });
    server._ensurePreviewRenderer = async () => ({
      renderModelFast: async () => ({ imageData: ImageCodecNode.encodeToPng(new Uint8Array(16).fill(255), 2, 2) }),
    });
    return server;
  }

  const designModel = (args: object = {}) =>
    createServer()._designModelOp({
      projectPath: project,
      modelId: "glow_beetle",
      design: DESIGN,
      wireTo: false,
      ...args,
    });
  const designStructure = (args: object = {}) =>
    createServer()._designStructureOp({ projectPath: project, structureId: "hut", blockVolume: BLOCK_VOLUME, ...args });

  /** Puts a file holding OUTSIDE outside the project, and returns its path. */
  function outsideFile(name: string) {
    const filePath = path.join(outside, name);
    fs.writeFileSync(filePath, OUTSIDE);
    return filePath;
  }

  const linkCases: {
    name: string;
    link: (context: Mocha.Context) => string;
    call: () => Promise<CallToolResult>;
    /** A project file the call must leave as the fixture has it. */
    unchanged?: string;
  }[] = [
    {
      name: "designModel refuses a model file that's a link",
      link: (context) => {
        const target = outsideFile("geo.txt");
        linkOrSkip(
          context,
          target,
          path.join(project, "resource_packs/demo/models/entity/glow_beetle.geo.json"),
          "file"
        );
        return target;
      },
      call: () => designModel(),
      unchanged: "resource_packs/demo/textures/entity/glow_beetle.png",
    },
    {
      name: "designModel refuses a texture folder that's a link",
      link: (context) => {
        const target = outsideFile("glow_beetle.png");
        linkOrSkip(context, outside, path.join(project, "resource_packs/demo/textures/entity"), "dir");
        return target;
      },
      call: () => designModel(),
      unchanged: "resource_packs/demo/models/entity/glow_beetle.geo.json",
    },
    {
      name: "designStructure refuses a structure file that's a link",
      link: (context) => {
        const target = outsideFile("structure.txt");
        fs.mkdirSync(path.join(project, "behavior_packs/demo/structures"));
        linkOrSkip(context, target, path.join(project, "behavior_packs/demo/structures/hut.mcstructure"), "file");
        return target;
      },
      call: () => designStructure(),
    },
  ];

  for (const testCase of linkCases) {
    it(`${testCase.name}, writing nothing through it`, async function () {
      const target = testCase.link(this);

      const result = await testCase.call();

      expect(result.isError, resultText(result)).to.equal(true);
      expect(resultText(result)).to.contain("it's a symbolic link");
      expect(fs.readFileSync(target, "utf8")).to.equal(OUTSIDE);
      expect(listFiles(outside)).to.have.length(1);
      if (testCase.unchanged) {
        // Both model files are checked before either is written, so the other one keeps its content.
        expect(fs.readFileSync(path.join(project, testCase.unchanged))).to.deep.equal(
          fs.readFileSync(path.join(FIXTURE, testCase.unchanged))
        );
      }
    });
  }

  it("keeps design data and preview copies in the project when design_packs and .mct are links", async function () {
    linkOrSkip(this, outside, path.join(project, "design_packs"), "dir");
    linkOrSkip(this, outside, path.join(project, ".mct"), "dir");

    const modelResult = await designModel();
    const structureResult = await designStructure();

    for (const result of [modelResult, structureResult]) {
      expect(result.isError, resultText(result)).to.not.equal(true);
      expect(resultText(result)).to.contain("The design wasn't saved for later edits");
      expect(resultText(result)).to.contain("Couldn't save a copy under .mct/previews");
      expect(resultText(result)).to.not.contain("MCT_IMAGE_PATH");
    }
    expect(fs.readdirSync(outside)).to.deep.equal([]);
    expect(fs.existsSync(path.join(project, "resource_packs/demo/models/entity/glow_beetle.geo.json"))).to.equal(true);
    expect(fs.existsSync(path.join(project, "behavior_packs/demo/structures/hut.mcstructure"))).to.equal(true);
  });

  it("checks a link to the preview folder without Node's realpathSync, which can loop forever", async function () {
    if (process.platform === "win32") {
      this.skip(); // a junction's target is always a full path
    }

    // .mct -> x/../.mct and x -> sub/d: the OS resolves .mct to sub/.mct, but Node's realpathSync removes "x/.."
    // without following x, comes back to .mct, and starts again.
    fs.mkdirSync(path.join(project, "sub", "d"), { recursive: true });
    fs.mkdirSync(path.join(project, "sub", ".mct"));
    fs.symlinkSync("sub/d", path.join(project, "x"));
    fs.symlinkSync("x/../.mct", path.join(project, ".mct"));
    const nodeFs = require("fs");
    const realpathSync = nodeFs.realpathSync;
    const calledFor: string[] = [];
    const guardedRealpathSync = (target: string, ...rest: unknown[]) => {
      if (String(target).startsWith(project)) {
        calledFor.push(String(target));
        throw new Error("Node's realpathSync would loop on " + target);
      }
      return realpathSync(target, ...rest);
    };
    guardedRealpathSync.native = realpathSync.native;
    nodeFs.realpathSync = guardedRealpathSync;

    try {
      const result = await designModel();
      expect(resultText(result)).to.contain("Couldn't save a copy under .mct/previews");
    } finally {
      nodeFs.realpathSync = realpathSync;
    }
    expect(calledFor).to.deep.equal([]);
  });

  it("refuses a project folder whose manifest is a link, without following it", async function () {
    const manifest = outsideFile("manifest.json");
    linkOrSkip(this, manifest, path.join(project, "manifest.json"), "file");
    const modelResult = await designModel();
    fs.rmSync(path.join(project, "manifest.json"));
    linkOrSkip(this, manifest, path.join(project, "pack_manifest.json"), "file");
    const structureResult = await designStructure();

    for (const [result, name] of [
      [modelResult, "manifest.json"],
      [structureResult, "pack_manifest.json"],
    ] as const) {
      expect(result.isError, resultText(result)).to.equal(true);
      expect(resultText(result)).to.contain(`${name} is a symbolic link`);
    }
    expect(fs.existsSync(path.join(project, "design_packs"))).to.equal(false);
    expect(fs.existsSync(path.join(project, ".mct"))).to.equal(false);
    expect(fs.readFileSync(manifest, "utf8")).to.equal(OUTSIDE);
  });

  // A link could name a runtime pack's manifest, which isn't followed, and a manifest that doesn't parse could be one
  // too (even after a pack fills in default content for it), so the folder isn't used.
  const designPackManifestCases: [string, (context: Mocha.Context, manifest: string) => void][] = [
    ["is a link", (context, manifest) => linkOrSkip(context, outsideFile("manifest.json"), manifest, "file")],
    ["isn't valid JSON", (_context, manifest) => fs.writeFileSync(manifest, "{ not json")],
  ];

  for (const [name, arrange] of designPackManifestCases) {
    it(`doesn't save design files in a design pack whose manifest ${name}`, async function () {
      const designPack = path.join(project, "design_packs", "contoso_invisibl");
      fs.mkdirSync(designPack, { recursive: true });
      arrange(this, path.join(designPack, "manifest.json"));
      const manifestBefore = fs.readFileSync(path.join(designPack, "manifest.json"), "utf8");

      const result = await designModel();

      expect(result.isError, resultText(result)).to.not.equal(true);
      expect(fs.readdirSync(designPack)).to.deep.equal(["manifest.json"]);
      expect(fs.readFileSync(path.join(designPack, "manifest.json"), "utf8")).to.equal(manifestBefore);
      expect(fs.existsSync(path.join(project, "resource_packs/demo/models/entity/glow_beetle.geo.json"))).to.equal(
        true
      );
    });
  }

  it("createMinecraftContent doesn't write into a pack that has only pack_manifest.json", async function () {
    // A manifest.json beside it would give the pack a second identity, so the pack is refused, whether it's named
    // or is the folder the namespace picks.
    const legacyManifest = JSON.stringify({
      format_version: 1,
      header: { name: "legacy", uuid: "5a6f3c7e-1d2b-4c8a-9e0f-1234567890ab", version: [1, 0, 0] },
      modules: [{ type: "resources", uuid: "6b7a4d8f-2e3c-4d9b-8f1a-234567890abc", version: [1, 0, 0] }],
    });

    // The named pack; the folder the namespace picks; a pack that holds a packs folder, so it's taken as the root.
    for (const [legacyPack, outputPath] of [
      [path.join(project, "resource_packs", "legacy"), path.join(project, "resource_packs", "legacy")],
      [path.join(project, "behavior_packs", "fancy"), project],
      [project, project],
    ]) {
      fs.rmSync(project, { recursive: true, force: true });
      fs.cpSync(FIXTURE, project, { recursive: true });
      fs.rmSync(path.join(project, "behavior_packs", "demo", "manifest.json"));
      fs.mkdirSync(legacyPack, { recursive: true });
      fs.writeFileSync(path.join(legacyPack, "pack_manifest.json"), legacyManifest);
      const before = listFiles(project);

      const result = await createServer()._createMinecraftContentOp({
        definition: {
          schemaVersion: "1.0.0",
          namespace: "fancy",
          entityTypes: [{ id: "mob_b", displayName: "Mob B" }],
        },
        outputPath,
      });

      expect(result.isError, resultText(result)).to.equal(true);
      expect(resultText(result)).to.contain("has only the older pack_manifest.json");
      expect(listFiles(project)).to.deep.equal(before);
    }
  });

  it("checks a path without looking up anything below a link in it", function () {
    // A link can lead to a network share; looking up a path through it would contact the share.
    const linked = path.join(project, "linked");
    linkOrSkip(this, outside, linked, "dir");
    const nodeFs = require("fs");
    const originals = {
      lstatSync: nodeFs.lstatSync,
      statSync: nodeFs.statSync,
      existsSync: nodeFs.existsSync,
      native: nodeFs.realpathSync.native,
    };
    const probed: string[] = [];
    const watch =
      (name: keyof typeof originals) =>
      (target: unknown, ...rest: unknown[]) => {
        if (String(target).startsWith(linked + path.sep) || (name === "native" && String(target).startsWith(linked))) {
          probed.push(`${name} ${target}`);
        }
        return (originals[name] as (...args: unknown[]) => unknown)(target, ...rest);
      };
    nodeFs.lstatSync = watch("lstatSync");
    nodeFs.statSync = watch("statSync");
    nodeFs.existsSync = watch("existsSync");
    nodeFs.realpathSync.native = watch("native");

    let check: { valid: boolean; error?: string };
    try {
      check = createServer()._validateMcpPath(path.join(linked, "deeper", "file.png"), "file");
    } finally {
      Object.assign(nodeFs, {
        lstatSync: originals.lstatSync,
        statSync: originals.statSync,
        existsSync: originals.existsSync,
      });
      nodeFs.realpathSync.native = originals.native;
    }

    expect(check.valid).to.equal(false);
    expect(check.error).to.contain(`${linked} is a link.`);
    expect(check.error).to.not.contain(outside);
    expect(probed).to.deep.equal([]);
  });

  it("design tools don't follow a link in the project even to see whether it's there", async function () {
    // existsSync, stat, realpath, and open follow links; on Windows, one to a network share would contact it.
    const linkedStructure = path.join(project, "behavior_packs/demo/structures/hut.mcstructure");
    const linkedDesign = path.join(project, "design_packs/contoso_invisibl/project_item_data");
    fs.mkdirSync(path.dirname(linkedStructure), { recursive: true });
    fs.mkdirSync(path.dirname(linkedDesign), { recursive: true });
    linkOrSkip(this, outsideFile("hut.mcstructure"), linkedStructure, "file");
    linkOrSkip(this, outside, linkedDesign, "dir");
    const nodeFs = require("fs");
    const originals = {
      existsSync: nodeFs.existsSync,
      statSync: nodeFs.statSync,
      openSync: nodeFs.openSync,
      native: nodeFs.realpathSync.native,
    };
    const followed: string[] = [];
    const watch =
      (name: keyof typeof originals) =>
      (target: unknown, ...rest: unknown[]) => {
        const text = String(target);
        if ([linkedStructure, linkedDesign].some((link) => text === link || text.startsWith(link + path.sep))) {
          followed.push(`${name} ${text}`);
        }
        return (originals[name] as (...args: unknown[]) => unknown)(target, ...rest);
      };
    nodeFs.existsSync = watch("existsSync");
    nodeFs.statSync = watch("statSync");
    nodeFs.openSync = watch("openSync");
    nodeFs.realpathSync.native = watch("native");

    try {
      await designStructure({ blockVolume: undefined });
      await designModel();
    } finally {
      Object.assign(nodeFs, {
        existsSync: originals.existsSync,
        statSync: originals.statSync,
        openSync: originals.openSync,
      });
      nodeFs.realpathSync.native = originals.native;
    }

    expect(followed).to.deep.equal([]);
    expect(fs.readdirSync(outside).sort()).to.deep.equal(["hut.mcstructure"]);
  });

  it("refuses a project folder reached through a link, and ids that are paths", async function () {
    const linkedProject = path.join(tempRoot, "linked-project");
    linkOrSkip(this, project, linkedProject, "dir");
    const cases: [Promise<CallToolResult>, string][] = [
      [designModel({ projectPath: linkedProject }), "is a symlink"],
      [designStructure({ projectPath: linkedProject }), "is a symlink"],
      [designModel({ modelId: "../../../../outside/escape" }), "modelId must be a name, not a path"],
      [designStructure({ structureId: "..\\escape" }), "structureId must be a name, not a path"],
    ];

    for (const [call, expected] of cases) {
      const result = await call;
      expect(result.isError, resultText(result)).to.equal(true);
      expect(resultText(result)).to.contain(expected);
    }
    expect(fs.readdirSync(outside)).to.deep.equal([]);
  });

  const contentLinkCases: {
    name: string;
    link: (context: Mocha.Context) => string;
    /** Text the result must contain, or a file the project must now have. */
    expected: { text?: string; file?: string };
  }[] = [
    {
      // A pack whose manifest is a link isn't treated as the project's pack, so the content gets a pack of its own.
      name: "a manifest that's a link",
      expected: { file: path.join("behavior_packs", "fancy", "manifest.json") },
      link: (context) => {
        const target = outsideFile("manifest.json");
        linkOrSkip(context, target, path.join(project, "behavior_packs/demo/manifest.json"), "file");
        return target;
      },
    },
    {
      name: "a folder that's a link",
      expected: { text: "goes through a symlink" },
      link: (context) => {
        const target = outsideFile("mob_b.json");
        linkOrSkip(context, outside, path.join(project, "behavior_packs/demo/entities"), "dir");
        return target;
      },
    },
  ];

  for (const testCase of contentLinkCases) {
    it(`createMinecraftContent doesn't write through ${testCase.name}`, async function () {
      const target = testCase.link(this);

      const result = await createServer()._createMinecraftContentOp({
        definition: {
          schemaVersion: "1.0.0",
          namespace: "fancy",
          entityTypes: [{ id: "mob_b", displayName: "Mob B" }],
        },
        outputPath: project,
      });

      if (testCase.expected.text) {
        expect(resultText(result)).to.contain(testCase.expected.text);
      }
      if (testCase.expected.file) {
        expect(fs.existsSync(path.join(project, testCase.expected.file)), resultText(result)).to.equal(true);
      }
      expect(fs.readFileSync(target, "utf8")).to.equal(OUTSIDE);
      expect(fs.readdirSync(outside)).to.deep.equal([path.basename(target)]);
    });
  }

  it("createMinecraftContent doesn't write into a project or pack whose manifest it can't use", async function () {
    const bpManifest = path.join(project, "behavior_packs/demo/manifest.json");
    const cases: { name: string; arrange: (context: Mocha.Context) => void; outputPath: string; expected: string }[] = [
      {
        // The walk stops at the named pack, so the project root above it is checked on its own.
        name: "a project root whose manifest is a link",
        arrange: (context) =>
          linkOrSkip(context, outsideFile("manifest.json"), path.join(project, "manifest.json"), "file"),
        outputPath: path.join(project, "behavior_packs/demo"),
        expected: "manifest.json is a symbolic link",
      },
      {
        // Discovery skips demo (its manifest is a link), and the default pack folder has a linked manifest too.
        name: "a default pack folder whose pack_manifest.json is a link",
        arrange: (context) => {
          fs.rmSync(bpManifest);
          linkOrSkip(context, outsideFile("manifest.json"), bpManifest, "file");
          fs.mkdirSync(path.join(project, "behavior_packs/fancy"));
          linkOrSkip(
            context,
            outsideFile("manifest.json"),
            path.join(project, "behavior_packs/fancy/pack_manifest.json"),
            "file"
          );
        },
        outputPath: project,
        expected: "pack_manifest.json is a symbolic link",
      },
    ];

    for (const testCase of cases) {
      fs.rmSync(project, { recursive: true, force: true });
      fs.cpSync(FIXTURE, project, { recursive: true });
      testCase.arrange(this);
      const before = listFiles(project);

      const result = await createServer()._createMinecraftContentOp({
        definition: {
          schemaVersion: "1.0.0",
          namespace: "fancy",
          entityTypes: [{ id: "mob_b", displayName: "Mob B" }],
        },
        outputPath: testCase.outputPath,
      });

      expect(result.isError, `${testCase.name}: ${resultText(result)}`).to.equal(true);
      expect(resultText(result), testCase.name).to.contain(testCase.expected);
      expect(listFiles(project), testCase.name).to.deep.equal(before);
    }
    expect(fs.readFileSync(path.join(outside, "manifest.json"), "utf8")).to.equal(OUTSIDE);
  });

  it("design tools don't write into a pack or design pack whose manifest can't be read", async function () {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      this.skip(); // permissions don't stop root, and Windows doesn't use mode bits
    }

    const rpManifest = path.join(project, "resource_packs/demo/manifest.json");
    const designPack = path.join(project, "design_packs/contoso_invisibl");
    fs.mkdirSync(designPack, { recursive: true });
    const designManifest = path.join(designPack, "manifest.json");
    fs.writeFileSync(designManifest, JSON.stringify({ format_version: 2, header: { name: "design" }, modules: [] }));
    const before = { rp: listFiles(path.join(project, "resource_packs/demo")), design: listFiles(designPack) };
    fs.chmodSync(rpManifest, 0o000);
    fs.chmodSync(designManifest, 0o000);

    let modelResult: CallToolResult;
    let structureResult: CallToolResult;
    try {
      modelResult = await designModel();
      structureResult = await designStructure();
    } finally {
      fs.chmodSync(rpManifest, 0o644);
      fs.chmodSync(designManifest, 0o644);
    }

    expect(modelResult.isError, resultText(modelResult)).to.equal(true);
    expect(resultText(modelResult)).to.contain("manifest.json can't be read");
    expect(listFiles(path.join(project, "resource_packs/demo"))).to.deep.equal(before.rp);
    expect(structureResult.isError, resultText(structureResult)).to.not.equal(true);
    expect(listFiles(designPack)).to.deep.equal(before.design);
    expect(JSON.parse(fs.readFileSync(designManifest, "utf8")).header.name).to.equal("design");
  });

  it("createMinecraftContent reports a call whose every write was refused as an error", async function () {
    for (const packs of ["behavior_packs", "resource_packs"]) {
      fs.mkdirSync(path.join(outside, packs, "fancy"), { recursive: true });
      fs.writeFileSync(path.join(outside, packs, "fancy", "manifest.json"), "{}");
      linkOrSkip(this, path.join(outside, packs), path.join(project, packs), "dir");
    }
    // Nothing outside is even read: the pack folders are reached through links, so a path in the project can
    // name a file outside it.
    const nodeFs = require("fs");
    const readFileSync = nodeFs.readFileSync;
    const readOutside: string[] = [];
    nodeFs.readFileSync = (target: unknown, ...rest: unknown[]) => {
      try {
        if (typeof target === "string" && nodeFs.realpathSync.native(target).startsWith(outside)) {
          readOutside.push(target);
        }
      } catch {
        // Not there; the read below reports it.
      }
      return readFileSync(target, ...rest);
    };

    let result: CallToolResult;
    try {
      result = await createServer()._createMinecraftContentOp({
        definition: {
          schemaVersion: "1.0.0",
          namespace: "fancy",
          entityTypes: [{ id: "mob_b", displayName: "Mob B" }],
        },
        outputPath: project,
      });
    } finally {
      nodeFs.readFileSync = readFileSync;
    }

    expect(result.isError, resultText(result)).to.equal(true);
    expect(resultText(result)).to.contain("Not written:");
    expect(readOutside).to.deep.equal([]);
    expect(listFiles(outside).sort()).to.deep.equal([
      path.join("behavior_packs", "fancy", "manifest.json"),
      path.join("resource_packs", "fancy", "manifest.json"),
    ]);
  });

  it("createMinecraftContent keeps behavior and resource content in separate packs of the right type", async function () {
    const typedManifest = (type: string) =>
      JSON.stringify({
        format_version: 2,
        header: {
          name: type,
          uuid: "5a6f3c7e-1d2b-4c8a-9e0f-1234567890ab",
          version: [1, 0, 0],
          min_engine_version: [1, 21, 0],
        },
        modules: [{ type, uuid: "6b7a4d8f-2e3c-4d9b-8f1a-234567890abc", version: [1, 0, 0] }],
      });
    const definition = {
      schemaVersion: "1.0.0",
      namespace: "fancy",
      entityTypes: [{ id: "mob_b", displayName: "Mob B" }],
    };

    // A pack named directly whose manifest says the other type than its packs folder is refused.
    for (const [container, type] of [
      ["resource_packs", "data"],
      ["behavior_packs", "resources"],
    ]) {
      fs.rmSync(project, { recursive: true, force: true });
      fs.cpSync(FIXTURE, project, { recursive: true });
      const pack = path.join(project, container, "gameplay");
      fs.mkdirSync(pack);
      fs.writeFileSync(path.join(pack, "manifest.json"), typedManifest(type));
      const before = listFiles(project);

      const result = await createServer()._createMinecraftContentOp({ definition, outputPath: pack });

      expect(result.isError, resultText(result)).to.equal(true);
      expect(resultText(result)).to.contain("(by its manifest) in " + container);
      expect(listFiles(project)).to.deep.equal(before);
    }

    // Nor when the misplaced pack is the folder the namespace names.
    fs.rmSync(project, { recursive: true, force: true });
    fs.cpSync(FIXTURE, project, { recursive: true });
    fs.rmSync(path.join(project, "resource_packs", "demo"), { recursive: true });
    fs.mkdirSync(path.join(project, "resource_packs", "fancy"));
    fs.writeFileSync(path.join(project, "resource_packs", "fancy", "manifest.json"), typedManifest("data"));
    const beforeNamespace = listFiles(project);
    const namespaceResult = await createServer()._createMinecraftContentOp({ definition, outputPath: project });
    expect(namespaceResult.isError, resultText(namespaceResult)).to.equal(true);
    expect(resultText(namespaceResult)).to.contain("is a behavior pack (by its manifest)");
    expect(listFiles(project)).to.deep.equal(beforeNamespace);

    // Discovery doesn't take a behavior pack in resource_packs/ for the resource pack.
    fs.rmSync(project, { recursive: true, force: true });
    fs.cpSync(FIXTURE, project, { recursive: true });
    fs.rmSync(path.join(project, "resource_packs", "demo"), { recursive: true });
    const misplaced = path.join(project, "resource_packs", "gameplay");
    fs.mkdirSync(misplaced);
    fs.writeFileSync(path.join(misplaced, "manifest.json"), typedManifest("data"));

    const result = await createServer()._createMinecraftContentOp({ definition, outputPath: project });

    expect(result.isError, resultText(result)).to.not.equal(true);
    expect(fs.readdirSync(misplaced)).to.deep.equal(["manifest.json"]);
    expect(fs.readFileSync(path.join(misplaced, "manifest.json"), "utf8")).to.equal(typedManifest("data"));
  });

  it("createMinecraftContent keeps catalog entries, and doesn't replace a catalog that isn't valid JSON", async function () {
    const textures = path.join(project, "resource_packs/demo/textures");
    const terrain = path.join(textures, "terrain_texture.json");
    const items = path.join(textures, "item_texture.json");
    // Comments and trailing commas are allowed in catalogs, as in manifests.
    fs.writeFileSync(
      terrain,
      '{\n  // kept\n  "texture_data": { "kept_block": { "textures": "textures/blocks/kept" } },\n}'
    );
    fs.writeFileSync(items, "{ not json");

    const result = await createServer()._createMinecraftContentOp({
      definition: {
        schemaVersion: "1.0.0",
        namespace: "fancy",
        blockTypes: [{ id: "glow_block", displayName: "Glow Block" }],
        itemTypes: [{ id: "glow_item", displayName: "Glow Item" }],
      },
      outputPath: project,
    });

    expect(resultText(result)).to.contain("item_texture.json: it isn't valid JSON");
    expect(fs.readFileSync(items, "utf8")).to.equal("{ not json");
    // The comment is kept too.
    expect(fs.readFileSync(terrain, "utf8")).to.contain("// kept");
    const terrainData = (parseJsonWithComments(fs.readFileSync(terrain, "utf8")) as any).texture_data;
    expect(Object.keys(terrainData)).to.include("kept_block");
    expect(Object.keys(terrainData).length, fs.readFileSync(terrain, "utf8")).to.be.greaterThan(1);
  });

  it("saves no design or preview copy inside a project folder that's itself a pack", async function () {
    const packFolder = path.join(project, "resource_packs", "demo");

    const result = await designModel({ projectPath: packFolder });

    expect(result.isError, resultText(result)).to.not.equal(true);
    expect(resultText(result)).to.contain("projectPath is a pack folder");
    expect(fs.existsSync(path.join(packFolder, "models", "entity", "glow_beetle.geo.json"))).to.equal(true);
    expect(fs.existsSync(path.join(packFolder, "design_packs"))).to.equal(false);
    expect(fs.existsSync(path.join(packFolder, ".mct"))).to.equal(false);

    const wrongPacks: [Promise<CallToolResult>, string][] = [
      [designModel({ projectPath: path.join(project, "behavior_packs", "demo") }), "is a behavior pack folder"],
      [designStructure({ projectPath: packFolder }), "is a resource pack folder"],
    ];
    for (const [call, expected] of wrongPacks) {
      const wrongResult = await call;
      expect(wrongResult.isError, resultText(wrongResult)).to.equal(true);
      expect(resultText(wrongResult)).to.contain(expected);
    }
    expect(fs.existsSync(path.join(project, "behavior_packs", "demo", "resource_packs"))).to.equal(false);
    expect(fs.existsSync(path.join(packFolder, "structures"))).to.equal(false);
  });

  it("designStructure writes into the behavior pack, not a resource pack whose name looks like one", async function () {
    fs.renameSync(
      path.join(project, "resource_packs", "demo"),
      path.join(project, "resource_packs", "visual_bp_assets")
    );

    const result = await designStructure();

    expect(result.isError, resultText(result)).to.not.equal(true);
    expect(fs.existsSync(path.join(project, "behavior_packs", "demo", "structures", "hut.mcstructure"))).to.equal(true);
    expect(fs.existsSync(path.join(project, "resource_packs", "visual_bp_assets", "structures"))).to.equal(false);
    // Export packages the same pack.
    expect(await exportedBehaviorPack()).to.equal(path.join(project, "behavior_packs", "demo"));
  });

  /** The project as export loads it: a fresh load, with archives opened. */
  async function loadForExport() {
    const exported = new Project(env.creatorTools, "check", null);
    exported.setProjectFolder(new NodeStorage(project, "").rootFolder);
    await exported.inferProjectItemsFromFilesRootFolder();
    return exported;
  }

  /** The behavior pack export packages: the default a fresh load of the project picks. */
  async function exportedBehaviorPack() {
    return (await loadForExport()).defaultBehaviorPackFolder!.fullPath;
  }

  /** Adds a second behavior pack, copied from the fixture's manifest, and returns its folder. */
  function addBehaviorPack(name: string) {
    const pack = path.join(project, "behavior_packs", name);
    fs.mkdirSync(pack);
    fs.copyFileSync(path.join(project, "behavior_packs", "demo", "manifest.json"), path.join(pack, "manifest.json"));
    return pack;
  }

  it("designStructure saves a new structure in the behavior pack that export packages", async function () {
    addBehaviorPack("zeta");

    expect((await designStructure({ structureId: "tower" })).isError).to.not.equal(true);

    expect(fs.existsSync(path.join(await exportedBehaviorPack(), "structures", "tower.mcstructure"))).to.equal(true);
  });

  for (const [packName, manifestName] of [
    ["demo", "manifest.json"],
    ["demo_1.20.50", "manifest.json"],
    ["demo_1.20.50", "pack_manifest.json"],
  ]) {
    it(`designStructure and export use the project's own behavior pack (${packName}/${manifestName}), not a packaged copy`, async function () {
      if (packName !== "demo") {
        fs.renameSync(path.join(project, "behavior_packs", "demo"), path.join(project, "behavior_packs", packName));
      }
      const manifestPath = path.join(project, "behavior_packs", packName, manifestName);
      if (manifestName !== "manifest.json") {
        fs.renameSync(path.join(project, "behavior_packs", packName, "manifest.json"), manifestPath);
      }
      // The packaged copy is an older build, with its own UUID.
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const snapshot = new JSZip();
      snapshot.file(
        "manifest.json",
        JSON.stringify({ ...manifest, header: { ...manifest.header, uuid: "00000000-0000-4000-8000-000000000001" } })
      );
      fs.mkdirSync(path.join(project, "releases"));
      fs.writeFileSync(
        path.join(project, "releases", "snapshot_bp.mcpack"),
        await snapshot.generateAsync({ type: "nodebuffer" })
      );

      expect((await designStructure({ structureId: "tower" })).isError).to.not.equal(true);

      const pack = path.join(project, "behavior_packs", packName);
      expect(fs.existsSync(path.join(pack, "structures", "tower.mcstructure"))).to.equal(true);
      // Export packages that pack, and a world it exports references the pack by the pack's own UUID.
      const exported = await loadForExport();
      expect(exported.defaultBehaviorPackFolder!.fullPath).to.equal(pack);
      expect(exported.defaultBehaviorPackUniqueId).to.equal(manifest.header.uuid);
      expect(exported.defaultBehaviorPackVersion).to.deep.equal(manifest.header.version);
    });
  }

  it("export keeps an archived behavior pack in a project that's itself a resource pack", async function () {
    // The folder walk makes a project that's itself a pack the default behavior pack, whatever its manifest says;
    // a resource pack there mustn't keep the behavior pack it ships with out of the default slot.
    const behaviorPack = new JSZip();
    behaviorPack.file("manifest.json", fs.readFileSync(path.join(project, "behavior_packs", "demo", "manifest.json")));
    project = path.join(project, "resource_packs", "demo");
    fs.writeFileSync(path.join(project, "behavior.mcpack"), await behaviorPack.generateAsync({ type: "nodebuffer" }));

    const exported = await loadForExport();

    expect(path.resolve(exported.defaultResourcePackFolder!.fullPath)).to.equal(project);
    expect(exported.defaultBehaviorPackFolder!.storage).to.not.equal(exported.defaultResourcePackFolder!.storage);
  });

  it("designStructure shows a structure saved in another behavior pack, but doesn't edit it where export misses it", async function () {
    expect((await designStructure()).isError).to.not.equal(true);
    const saved = path.join(project, "behavior_packs", "demo", "structures", "hut.mcstructure");
    const savedBytes = fs.readFileSync(saved);
    // A pack listed after demo becomes the default behavior pack.
    const lastPack = addBehaviorPack("z_last");

    const result = await designStructure({ blockVolume: undefined });

    expect(result.isError, resultText(result)).to.not.equal(true);
    expect(resultText(result)).to.contain(path.join("behavior_packs", "demo", "structures", "hut.mcstructure"));

    const edit = await designStructure();
    if ((await exportedBehaviorPack()) === lastPack) {
      expect(edit.isError, resultText(edit)).to.equal(true);
      expect(resultText(edit)).to.contain("the one export packages");
    }
    expect(fs.readFileSync(saved)).to.deep.equal(savedBytes);
    expect(fs.existsSync(path.join(lastPack, "structures"))).to.equal(false);

    // Which pack is the default depends on the order folders are listed in, so check the lookup directly too.
    const storage = new NodeStorage(project, "");
    storage.skipSymbolicLinks = true;
    const packs = await storage.rootFolder.ensureFolderFromRelativePath("/behavior_packs/");
    await packs.load();
    const found = (MinecraftMcpServer as any)._packWithStructure(packs.folders["z_last"], "hut");
    expect(found).to.equal(packs.folders["demo"]);
  });

  it("saves a model's design with that model, not one whose name ends the same way", async function () {
    const result = await designModel({ modelId: "beetle" });

    expect(result.isError, resultText(result)).to.not.equal(true);
    const designs = listFiles(path.join(project, "design_packs")).filter((file) => file.endsWith("model_design.json"));
    expect(designs).to.have.length(1);
    expect(path.basename(path.dirname(designs[0]))).to.equal("beetle_geo_json");
  });
});
