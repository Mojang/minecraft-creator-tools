// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The two writers for ContentGenerator output, the MCP createMinecraftContent tool (Node fs) and ContentWriter
 * (project storage), merge display names, generated block scripts, and manifests into packs that may already
 * exist: a creator's manifest, script module, dependencies, and entry are kept, repeated calls don't duplicate
 * anything, and the behavior pack depends on the resource pack that's actually there.
 */

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import MinecraftMcpServer from "../local/MinecraftMcpServer";
import { ContentGenerator } from "../minecraft/ContentGenerator";
import { ContentWriter } from "../minecraft/ContentWriter";
import { GENERATED_SCRIPT_ENTRY_MARKER } from "../minecraft/GeneratedContentMerge";
import { writeGeneratedContentToFolder } from "../local/GeneratedContentFolderWriter";
import { addCommand } from "../app/toolcommands/commands/AddCommand";
import { IMinecraftContentDefinition } from "../minecraft/IContentMetaSchema";
import { parseJsonWithComments } from "../core/JsonUtilities";
import StorageUtilities from "../storage/StorageUtilities";
import TestPaths, { ITestEnvironment } from "./TestPaths";
import { diffTrees, snapshotTree } from "./CliTranscriptHarness";

const GENERATED_ENTRY = `${GENERATED_SCRIPT_ENTRY_MARKER}\nimport "./demo_lever.js";\n`;
const RP_UUID = "d1f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f";
const LIBRARY_UUID = "e1f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f";

function leverBlock(id: string, displayName: string): IMinecraftContentDefinition {
  return { schemaVersion: "1.0.0", namespace: "demo", blockTypes: [{ id, displayName, traits: ["lever"] }] };
}

function readJson(filePath: string): any {
  return JSON.parse(JSON.stringify(parseJsonWithComments(fs.readFileSync(filePath, "utf-8"))));
}

function langLines(rpFolder: string): string[] {
  return fs
    .readFileSync(path.join(rpFolder, "texts", "en_US.lang"), "utf-8")
    .trim()
    .split("\n");
}

/**
 * Runs `action` while the first `failures` writes to a path ending in `suffix` fail; with `partial`, each failing
 * write leaves the file's first byte, as a full disk can. Both writers write through the fs module, so this fails
 * a project file's save too.
 */
async function withFailingWrites<T>(
  suffix: string,
  action: () => Promise<T>,
  { partial = false, failures = Infinity } = {}
): Promise<T> {
  const nodeFs = require("fs");
  const writeFileSync = nodeFs.writeFileSync;
  let failed = 0;
  // A suffix of "" matches writes to an open file descriptor, which is how new files are created.
  const matches = (target: unknown) =>
    suffix === "" ? typeof target === "number" : path.normalize(String(target)).endsWith(path.normalize(suffix));
  nodeFs.writeFileSync = (target: string, data: string | Uint8Array, ...rest: unknown[]) => {
    if (matches(target) && failed < failures) {
      failed++;
      if (partial) {
        writeFileSync(target, Buffer.from(data).subarray(0, 1));
      }
      throw new Error("disk full");
    }
    return writeFileSync(target, data, ...rest);
  };
  try {
    return await action();
  } finally {
    nodeFs.writeFileSync = writeFileSync;
  }
}

async function openProject(env: ITestEnvironment, root: string): Promise<Project> {
  const project = new Project(env.creatorTools, path.basename(root), null);
  project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
  project.localFolderPath = StorageUtilities.ensureEndsWithDelimiter(root);
  await project.inferProjectItemsFromFiles();
  return project;
}

function writeFiles(root: string, files: Record<string, string>) {
  for (const [relativePath, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
    fs.writeFileSync(path.join(root, relativePath), text);
  }
}

describe("Writing generated content into packs", function () {
  let env: ITestEnvironment;
  let server: MinecraftMcpServer;
  let scratch: string;

  before(async () => {
    env = await TestPaths.createTestEnvironment();
    server = new MinecraftMcpServer();
    (server as any)._creatorTools = env.creatorTools;
    fs.mkdirSync(path.join(TestPaths.appRoot, "debugoutput"), { recursive: true });
    scratch = fs.mkdtempSync(path.join(TestPaths.appRoot, "debugoutput", "generated-content-writers-"));
  });

  after(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  async function createContent(outputPath: string, definition: IMinecraftContentDefinition) {
    return server._createMinecraftContentOp({ definition: definition as any, outputPath });
  }

  it("MCP: repeated calls keep one resource pack link, one script import, and every display name", async () => {
    const root = path.join(scratch, "repeat");
    const bp = path.join(root, "behavior_packs", "demo");
    const rp = path.join(root, "resource_packs", "demo");

    await createContent(root, { ...leverBlock("lamp", "Glow Lamp"), entityTypes: [{ id: "orc", displayName: "Orc" }] });
    const second = (await createContent(root, leverBlock("lamp2", "Lamp Two"))).structuredContent as any;

    const bpManifest = readJson(path.join(bp, "manifest.json"));
    const rpHeader = readJson(path.join(rp, "manifest.json")).header;
    expect(bpManifest.dependencies.filter((d: any) => d.uuid)).to.deep.equal([
      { uuid: rpHeader.uuid, version: rpHeader.version },
    ]);
    expect(bpManifest.modules.map((m: any) => m.type)).to.deep.equal(["data", "script"]);
    expect(fs.readFileSync(path.join(bp, "scripts", "main.js"), "utf-8")).to.equal(GENERATED_ENTRY);
    expect(langLines(rp)).to.deep.equal([
      "entity.demo:orc.name=Orc",
      "item.spawn_egg.entity.demo:orc.name=Orc Spawn Egg",
      "tile.demo:lamp.name=Glow Lamp",
      "tile.demo:lamp2.name=Lamp Two",
    ]);
    expect(readJson(path.join(rp, "texts", "languages.json"))).to.deep.equal(["en_US"]);
    expect(second.summary.warnings).to.deep.equal([]);
  });

  it("MCP: adds to a creator's packs without replacing their manifest, scripts, or dependencies", async () => {
    const root = path.join(scratch, "creator-packs");
    const bp = path.join(root, "behavior_packs", "mine");
    const ownScript = 'import { world } from "@minecraft/server";\n';
    writeFiles(root, {
      "behavior_packs/mine/manifest.json": `{
  // my behavior pack
  "format_version": 2,
  "header": { "name": "My BP", "uuid": "a7f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", "version": [2, 0, 0] },
  "modules": [
    { "type": "data", "uuid": "b7f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", "version": [1, 0, 0] },
    { "type": "script", "uuid": "c7f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", "version": [1, 0, 0], "entry": "scripts/index.js" }
  ],
  "dependencies": [
    { "uuid": "${RP_UUID}", "version": [1, 0, 0] },
    { "uuid": "${LIBRARY_UUID}", "version": [1, 0, 0] },
    { "module_name": "@minecraft/server", "version": "2.4.0" }
  ]
}`,
      "behavior_packs/mine/scripts/index.js": ownScript,
      "behavior_packs/mine/scripts/demo_lever.js": "// someone else's lever\n",
      "resource_packs/first/manifest.json": JSON.stringify({
        format_version: 2,
        header: { name: "Other RP", uuid: "f1f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] },
        modules: [{ type: "resources", uuid: "f2f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] }],
      }),
      "resource_packs/mine/manifest.json": JSON.stringify({
        format_version: 2,
        header: { name: "My RP", uuid: RP_UUID, version: [1, 2, 3] },
        modules: [{ type: "resources", uuid: "d2f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] }],
      }),
      "resource_packs/mine/textures/terrain_texture.json": JSON.stringify({
        texture_name: "atlas.terrain",
        texture_data: { demo_lamp: { textures: "textures/blocks/my_lamp" } },
      }),
    });
    // A texts folder that links outside the project: nothing may be written through it.
    const outside = path.join(scratch, "creator-packs-outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, "resource_packs", "mine", "texts"), "junction");

    const result = (await createContent(root, leverBlock("lamp", "Glow Lamp"))).structuredContent as any;

    const manifestText = fs.readFileSync(path.join(bp, "manifest.json"), "utf-8");
    const manifest = readJson(path.join(bp, "manifest.json"));
    expect(manifestText).to.contain("// my behavior pack");
    expect(manifest.header).to.deep.equal({
      name: "My BP",
      uuid: "a7f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f",
      version: [2, 0, 0],
    });
    expect(manifest.modules.map((m: any) => m.entry ?? m.type)).to.deep.equal(["data", "scripts/index.js"]);
    expect(manifest.dependencies).to.deep.equal([
      { uuid: RP_UUID, version: [1, 2, 3] },
      { uuid: LIBRARY_UUID, version: [1, 0, 0] },
      { module_name: "@minecraft/server", version: "2.4.0" },
    ]);
    expect(
      readJson(path.join(root, "resource_packs", "mine", "textures", "terrain_texture.json")).texture_data
    ).to.deep.equal({ demo_lamp: { textures: "textures/blocks/my_lamp" } });
    expect(fs.readdirSync(outside)).to.deep.equal([]);
    expect(fs.readFileSync(path.join(bp, "scripts", "index.js"), "utf-8")).to.equal(ownScript);
    expect(fs.existsSync(path.join(bp, "scripts", "main.js"))).to.equal(false);

    const warnings = result.summary.warnings.join("\n");
    expect(result.writeErrors.join("\n")).to.contain(path.join(root, "resource_packs", "mine", "texts", "en_US.lang"));
    expect(warnings).to.contain("demo_lever.js already exists and isn't the script Creator Tools generates");
    expect(warnings).to.contain(`depends on pack ${LIBRARY_UUID}, which isn't in this project`);
  });

  it("MCP: reports fields the schema doesn't know to a real client", async () => {
    const mcp = new MinecraftMcpServer() as any;
    mcp._creatorTools = env.creatorTools;
    await mcp._configureTools();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "generated-content-writers-test", version: "1.0.0" });
    await Promise.all([mcp._server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const definition = { ...leverBlock("lamp", "Glow Lamp"), glow: true };
      (definition.blockTypes![0] as any).shine = 3;
      const result = (await client.callTool({
        name: "createMinecraftContent",
        arguments: { definition, outputPath: path.join(scratch, "transport") },
      })) as any;

      expect(result.structuredContent.summary.warnings).to.have.members([
        "'definition.glow' isn't a field createMinecraftContent knows, so it was ignored.",
        "'definition.blockTypes.0.shine' isn't a field createMinecraftContent knows, so it was ignored.",
      ]);
    } finally {
      await client.close();
    }
  });

  it("MCP: leaves a resource pack it can't read untouched, even when its folder name differs only in case", async () => {
    const root = path.join(scratch, "unreadable-rp");
    const broken = '{ "header": { "uuid": ';
    writeFiles(root, {
      "behavior_packs/demo/manifest.json": JSON.stringify({
        format_version: 2,
        header: { name: "BP", uuid: "a8f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] },
        modules: [{ type: "data", uuid: "b8f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] }],
      }),
      "resource_packs/Demo/manifest.json": broken,
    });

    const result = await createContent(root, leverBlock("lamp", "Glow Lamp"));

    expect(result.isError).to.equal(true);
    expect(fs.readdirSync(path.join(root, "resource_packs"))).to.deep.equal(["Demo"]);
    expect(fs.readFileSync(path.join(root, "resource_packs", "Demo", "manifest.json"), "utf-8")).to.equal(broken);
    expect(fs.readdirSync(path.join(root, "behavior_packs", "demo"))).to.deep.equal(["manifest.json"]);
  });

  it("MCP: reports an error, and leaves the behavior pack's manifest alone, when the resource pack's can't be written", async () => {
    const root = path.join(scratch, "rp-manifest-fails");
    const bpManifest = JSON.stringify({
      format_version: 2,
      header: { name: "BP", uuid: "a9f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] },
      modules: [{ type: "data", uuid: "b9f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] }],
    });
    writeFiles(root, { "behavior_packs/demo/manifest.json": bpManifest });
    const rpManifestPath = path.join(root, "resource_packs", "demo", "manifest.json");
    let rpManifestChecks = 0;
    // The path passes the checks made before writing, then is refused when the manifest is written.
    const checkPath = (target: string) =>
      target === rpManifestPath && ++rpManifestChecks > 1 ? "it was replaced by a link" : undefined;

    const generated = await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate();
    const result = writeGeneratedContentToFolder(root, "demo", generated, checkPath);

    expect(result.error).to.contain("wasn't written");
    expect(fs.existsSync(rpManifestPath)).to.equal(false);
    expect(fs.readFileSync(path.join(root, "behavior_packs", "demo", "manifest.json"), "utf-8")).to.equal(bpManifest);
  });

  it("MCP: keeps an existing file's permissions, and leaves a read-only one alone", async () => {
    const root = path.join(scratch, "permissions");
    const texts = path.join(root, "resource_packs", "demo", "texts");
    await createContent(root, leverBlock("lamp", "Glow Lamp"));
    fs.chmodSync(path.join(texts, "en_US.lang"), 0o600);
    fs.writeFileSync(path.join(texts, "languages.json"), '["fr_FR"]');
    fs.chmodSync(path.join(texts, "languages.json"), 0o444);
    // A read-only manifest that doesn't need to change doesn't stop the call.
    const bpManifest = path.join(root, "behavior_packs", "demo", "manifest.json");
    fs.chmodSync(bpManifest, 0o444);

    try {
      const result = (await createContent(root, leverBlock("lamp2", "Lamp Two"))).structuredContent as any;

      expect(langLines(path.join(root, "resource_packs", "demo"))).to.include("tile.demo:lamp2.name=Lamp Two");
      if (process.platform !== "win32") {
        expect(fs.statSync(path.join(texts, "en_US.lang")).mode & 0o777).to.equal(0o600);
      }
      // Root can write a read-only file.
      if (process.getuid?.() !== 0) {
        expect(fs.readFileSync(path.join(texts, "languages.json"), "utf-8")).to.equal('["fr_FR"]');
        expect(result.writeErrors.join()).to.contain("languages.json: it's read-only");
      }
    } finally {
      fs.chmodSync(path.join(texts, "languages.json"), 0o644);
      fs.chmodSync(bpManifest, 0o644);
    }
  });

  it("MCP: never writes through a hard link, and stops first when a pack's manifest is linked", async () => {
    // A hard-linked lang file is left as it is and listed; the rest of the content is written.
    const root = path.join(scratch, "hard-link");
    await createContent(root, leverBlock("lamp", "Glow Lamp"));
    const rp = path.join(root, "resource_packs", "demo");
    const lang = path.join(rp, "texts", "en_US.lang");
    const outsideLang = path.join(scratch, "hard-link-outside.lang");
    fs.renameSync(lang, outsideLang);
    fs.linkSync(outsideLang, lang);
    const langBefore = fs.readFileSync(outsideLang, "utf-8");
    const result = (await createContent(root, leverBlock("lamp2", "Lamp Two"))).structuredContent as any;
    expect(fs.readFileSync(outsideLang, "utf-8")).to.equal(langBefore);
    expect(result.writeErrors.join("\n")).to.contain(`${lang}: it's hard-linked to another file`);

    // A manifest that has to change but is hard-linked, or a linked manifest of the resource pack the behavior
    // pack depends on, stops the call before any content is written.
    for (const [name, arrange, expected] of [
      [
        "hard",
        (packs: string) => {
          // Without its dependency on the resource pack, the behavior pack's manifest has to change.
          const bpManifest = path.join(packs, "behavior_packs", "demo", "manifest.json");
          const manifest = readJson(bpManifest);
          delete manifest.dependencies;
          fs.writeFileSync(bpManifest, JSON.stringify(manifest));
          fs.linkSync(bpManifest, path.join(packs, "manifest-link.json"));
        },
        "hard-linked",
      ],
      [
        "symbolic",
        (packs: string) => {
          const rpManifest = path.join(packs, "resource_packs", "demo", "manifest.json");
          fs.renameSync(rpManifest, path.join(packs, "rp-manifest.json"));
          fs.symlinkSync(path.join(packs, "rp-manifest.json"), rpManifest);
        },
        "may depend on it",
      ],
      [
        "folder",
        (packs: string) => {
          const rpFolder = path.join(packs, "resource_packs", "demo");
          fs.renameSync(rpFolder, path.join(packs, "rp-folder"));
          fs.symlinkSync(path.join(packs, "rp-folder"), rpFolder, "junction");
        },
        "may depend on it",
      ],
    ] as const) {
      const project = path.join(scratch, `linked-manifest-${name}`);
      await createContent(project, leverBlock("lamp", "Glow Lamp"));
      try {
        arrange(project);
      } catch (error) {
        // Windows needs Developer Mode or elevation to create a symbolic link.
        if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          continue;
        }
        throw error;
      }
      const before = snapshotTree(project);

      const refused = await createContent(project, leverBlock("lamp3", "Lamp Three"));

      expect(refused.isError, name).to.equal(true);
      expect((refused.content[0] as any).text, name).to.contain(expected);
      expect(diffTrees(before, snapshotTree(project)), name).to.deep.equal([]);
    }
  });

  it("MCP: keeps a copy, and reports an error, when a file can't be written or put back", async () => {
    const root = path.join(scratch, "double-fault");
    const lang = path.join(root, "resource_packs", "demo", "texts", "en_US.lang");
    await createContent(root, leverBlock("lamp", "Glow Lamp"));
    const before = fs.readFileSync(lang, "utf-8");

    const result = await withFailingWrites("texts/en_US.lang", () => createContent(root, leverBlock("lamp2", "Two")), {
      partial: true,
    });

    const message = (result.content[0] as any).text as string;
    const backup = fs.readdirSync(path.dirname(lang)).find((name) => name.startsWith("en_US.lang.backup-"));
    expect(result.isError).to.equal(true);
    expect(message).to.contain("couldn't be written").and.contain(`${backup}`);
    expect(fs.readFileSync(path.join(path.dirname(lang), backup!), "utf-8")).to.equal(before);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(path.dirname(lang), backup!)).mode & 0o777).to.equal(0o600);
    }
  });

  it("MCP: removes a new file it couldn't finish writing, reports an error, and a later run completes", async () => {
    const root = path.join(scratch, "new-file-fails");
    const bp = path.join(root, "behavior_packs", "demo");

    const failed = await withFailingWrites("", () => createContent(root, leverBlock("lamp", "Glow Lamp")), {
      partial: true,
    });

    expect(failed.isError).to.equal(true);
    expect(fs.existsSync(path.join(bp, "blocks", "lamp.json"))).to.equal(false);
    expect(fs.existsSync(path.join(bp, "manifest.json"))).to.equal(false);

    const retried = await createContent(root, leverBlock("lamp", "Glow Lamp"));

    expect(retried.isError).to.not.equal(true);
    expect(readJson(path.join(bp, "blocks", "lamp.json"))["minecraft:block"].description.identifier).to.equal(
      "demo:lamp"
    );
    expect(readJson(path.join(bp, "manifest.json")).modules.map((m: any) => m.type)).to.deep.equal(["data", "script"]);
  });

  it("MCP: refuses a model whose identifier another model in the pack defines, in either order", async () => {
    // The lever's model in namespace "demo" and an entity "lever" in namespace "demo.block" share an identifier.
    const lever = leverBlock("lamp", "Glow Lamp");
    const entity: IMinecraftContentDefinition = {
      schemaVersion: "1.0.0",
      namespace: "demo.block",
      entityTypes: [{ id: "lever", displayName: "Clash" }],
    };
    for (const [name, first, second] of [
      ["lever-first", lever, entity],
      ["entity-first", entity, lever],
    ] as const) {
      const root = path.join(scratch, `geometry-${name}`);
      expect((await createContent(root, first)).isError, name).to.not.equal(true);
      const before = snapshotTree(root);

      const result = await createContent(root, second);

      expect(result.isError, name).to.equal(true);
      expect((result.content[0] as any).text, name).to.contain("already defines 'geometry.demo.block.lever'");
      expect(diffTrees(before, snapshotTree(root)), name).to.deep.equal([]);
    }
  });

  it("MCP: stops before writing anything when a manifest isn't valid JSON", async () => {
    const root = path.join(scratch, "malformed");
    writeFiles(root, { "behavior_packs/bp/manifest.json": '{ "header": { "uuid": ' });

    const result = await createContent(root, leverBlock("lamp", "Glow Lamp"));

    expect(result.isError).to.equal(true);
    expect((result.content[0] as any).text)
      .to.contain("isn't valid JSON")
      .and.contain("Nothing was written");
    expect(fs.readdirSync(path.join(root, "behavior_packs", "bp"))).to.deep.equal(["manifest.json"]);
    expect(fs.existsSync(path.join(root, "resource_packs"))).to.equal(false);
  });

  it("ContentWriter: links a new project's packs, names the block, and wires the lever script", async () => {
    const root = path.join(scratch, "content-writer");
    fs.mkdirSync(root);
    const project = await openProject(env, root);

    const content = await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate();
    await ContentWriter.writeGeneratedContent(project, content);

    const bp = path.join(root, "behavior_packs", fs.readdirSync(path.join(root, "behavior_packs"))[0]);
    const rp = path.join(root, "resource_packs", fs.readdirSync(path.join(root, "resource_packs"))[0]);
    const bpManifest = readJson(path.join(bp, "manifest.json"));
    const rpManifest = readJson(path.join(rp, "manifest.json"));
    expect(bpManifest.modules.map((m: any) => m.entry ?? m.type)).to.deep.equal(["data", "scripts/main.js"]);
    expect(rpManifest.modules.map((m: any) => m.type)).to.deep.equal(["resources"]);
    expect(bpManifest.dependencies).to.deep.include({
      uuid: rpManifest.header.uuid,
      version: rpManifest.header.version,
    });
    expect(fs.readFileSync(path.join(bp, "scripts", "main.js"), "utf-8")).to.equal(GENERATED_ENTRY);
    expect(langLines(rp)).to.deep.equal(["tile.demo:lamp.name=Glow Lamp"]);
    expect(readJson(path.join(rp, "texts", "languages.json"))).to.deep.equal(["en_US"]);
    expect(content.summary.warnings).to.deep.equal([]);
  });

  it("ContentWriter: writes nothing when a model in the pack already defines a generated model's identifier", async () => {
    const root = path.join(scratch, "content-writer-geometry");
    // A project with only a resource pack: the refusal mustn't create the behavior pack either.
    writeFiles(root, {
      "resource_packs/rp/manifest.json": JSON.stringify({ format_version: 2, header: { uuid: RP_UUID } }),
      "resource_packs/rp/models/entity/mine.geo.json": JSON.stringify({
        format_version: "1.8.0",
        "geometry.demo.block.lever:geometry.base": { bones: [] },
      }),
    });
    const project = await openProject(env, root);
    const before = snapshotTree(root);

    const content = await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate();
    const wrote = await ContentWriter.writeGeneratedContent(project, content);

    expect(wrote).to.equal(false);
    expect(content.summary.errors.join(" ")).to.contain(
      "models/entity/mine.geo.json already defines 'geometry.demo.block.lever'"
    );
    expect(diffTrees(before, snapshotTree(root))).to.deep.equal([]);
  });

  it("ContentWriter: doesn't wire a script entry that failed to save, and saves and wires it on the next run", async () => {
    const root = path.join(scratch, "content-writer-retry");
    fs.mkdirSync(root);
    const project = await openProject(env, root);
    const first = await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate();
    const second = await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate();

    await withFailingWrites("scripts/main.js", () => ContentWriter.writeGeneratedContent(project, first));
    const bp = path.join(root, "behavior_packs", fs.readdirSync(path.join(root, "behavior_packs"))[0]);
    expect(first.summary.errors.join()).to.contain("Couldn't save scripts/main.js");
    expect(readJson(path.join(bp, "manifest.json")).modules.map((m: any) => m.type)).to.deep.equal(["data"]);

    await ContentWriter.writeGeneratedContent(project, second);

    expect(readJson(path.join(bp, "manifest.json")).modules.map((m: any) => m.entry ?? m.type)).to.deep.equal([
      "data",
      "scripts/main.js",
    ]);
    expect(fs.readFileSync(path.join(bp, "scripts", "main.js"), "utf-8")).to.equal(GENERATED_ENTRY);
    expect(second.summary.errors).to.deep.equal([]);
  });

  it("ContentWriter: writes nothing where an existing folder's name differs only in case", async () => {
    // Texts/ and Models/ are texts/ and models/ on a case-insensitive disk, but not in the project's listings.
    const root = path.join(scratch, "content-writer-case");
    writeFiles(root, {
      "resource_packs/rp/manifest.json": JSON.stringify({ format_version: 2, header: { uuid: RP_UUID } }),
      "resource_packs/rp/Texts/en_US.lang": "item.mine.name=Mine\n",
      "resource_packs/rp/Models/entity/mine.geo.json": JSON.stringify({
        format_version: "1.12.0",
        "minecraft:geometry": [{ description: { identifier: "geometry.demo.block.lever" }, bones: [] }],
      }),
    });
    const project = await openProject(env, root);
    const before = snapshotTree(root);

    const content = await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate();
    const wrote = await ContentWriter.writeGeneratedContent(project, content);

    expect(wrote).to.equal(false);
    expect(content.summary.errors.join(" ")).to.contain(
      "Models is already there, and its name differs from models only in case"
    );
    expect(diffTrees(before, snapshotTree(root))).to.deep.equal([]);

    // Without Models/, the lang file's folder stops the run.
    fs.rmSync(path.join(root, "resource_packs", "rp", "Models"), { recursive: true });
    const project2 = await openProject(env, root);
    const before2 = snapshotTree(root);
    const content2 = await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate();
    expect(await ContentWriter.writeGeneratedContent(project2, content2)).to.equal(false);
    expect(content2.summary.errors.join(" ")).to.contain("Texts is already there, and its name differs from texts");
    expect(diffTrees(before2, snapshotTree(root))).to.deep.equal([]);

    // A script entry whose name differs only in case stops the run before the lever is saved, too.
    fs.renameSync(
      path.join(root, "resource_packs", "rp", "Texts"),
      path.join(root, "resource_packs", "rp", "texts-moved")
    );
    writeFiles(root, {
      "behavior_packs/bp/manifest.json": JSON.stringify({
        format_version: 2,
        header: { uuid: "a7f6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f" },
      }),
      "behavior_packs/bp/scripts/Main.js": "// mine\n",
    });
    const project3 = await openProject(env, root);
    const before3 = snapshotTree(root);
    const content3 = await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate();
    expect(await ContentWriter.writeGeneratedContent(project3, content3)).to.equal(false);
    expect(content3.summary.errors.join(" ")).to.contain("scripts/Main.js is already there");
    expect(diffTrees(before3, snapshotTree(root))).to.deep.equal([]);
  });

  it("ContentWriter: leaves a listed file it can't read as it is, and reports it", async () => {
    const root = path.join(scratch, "content-writer-unreadable");
    fs.mkdirSync(root);
    const project = await openProject(env, root);
    await ContentWriter.writeGeneratedContent(
      project,
      await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate()
    );
    const rpFolder = await project.ensureDefaultResourcePackFolder();
    const bpFolder = await project.ensureDefaultBehaviorPackFolder();
    const lang = (await rpFolder.getFileFromRelativePath("/texts/en_US.lang"))!;
    const script = (await bpFolder.getFileFromRelativePath("/scripts/demo_lever.js"))!;
    const before = snapshotTree(root);
    // Like a failed HTTP read: no content, and no error.
    for (const file of [lang, script]) {
      file.unload();
      file.loadContent = async () => new Date();
    }

    const second = await new ContentGenerator(leverBlock("lamp2", "Lamp Two")).generate();
    await ContentWriter.writeGeneratedContent(project, second);

    expect(second.summary.errors.join())
      .to.contain("texts/en_US.lang couldn't be read")
      .and.contain("scripts/demo_lever.js couldn't be read");
    const after = snapshotTree(root);
    for (const file of [lang, script]) {
      const relative = path.relative(root, file.fullPath).split(path.sep).join("/");
      expect(after.get(relative), relative).to.deep.equal(before.get(relative));
    }
  });

  it("ContentWriter: reports a language file it couldn't save or put back, and a later save restores it", async () => {
    const root = path.join(scratch, "content-writer-lang");
    fs.mkdirSync(root);
    const project = await openProject(env, root);
    await ContentWriter.writeGeneratedContent(
      project,
      await new ContentGenerator(leverBlock("lamp", "Glow Lamp")).generate()
    );
    const rp = path.join(root, "resource_packs", fs.readdirSync(path.join(root, "resource_packs"))[0]);
    const lang = path.join(rp, "texts", "en_US.lang");
    const before = fs.readFileSync(lang, "utf-8");
    const second = await new ContentGenerator(leverBlock("lamp2", "Lamp Two")).generate();

    // Both the save and putting it back write part of the file, then fail.
    await withFailingWrites("texts/en_US.lang", () => ContentWriter.writeGeneratedContent(project, second), {
      partial: true,
      failures: 2,
    });

    expect(second.summary.errors.join())
      .to.contain("en_US.lang couldn't be saved")
      .and.contain("saving the project puts it back");
    expect(
      fs.existsSync(
        path.join(root, "behavior_packs", fs.readdirSync(path.join(root, "behavior_packs"))[0], "blocks", "lamp2.json")
      )
    ).to.equal(false);
    await project.save();
    expect(fs.readFileSync(lang, "utf-8")).to.equal(before);
  });

  it("the add command fails, and leaves both manifests as they were, when the resource pack's can't be saved", async () => {
    const root = path.join(scratch, "add-manifest-fails");
    const bpManifest = JSON.stringify({
      format_version: 2,
      header: { name: "BP", uuid: "aaf6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] },
      modules: [{ type: "data", uuid: "baf6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] }],
    });
    // No resources module yet, so linking has to save the resource pack's manifest.
    const rpManifest = JSON.stringify({
      format_version: 2,
      header: { name: "RP", uuid: "caf6c3a4-1b2c-4d5e-8f90-0a1b2c3d4e5f", version: [1, 0, 0] },
      modules: [],
    });
    writeFiles(root, { "behavior_packs/bp/manifest.json": bpManifest, "resource_packs/rp/manifest.json": rpManifest });
    const project = await openProject(env, root);
    const errors: string[] = [];
    const output = { info() {}, success() {}, warn() {}, debug() {}, error: (message: string) => errors.push(message) };

    const result = await withFailingWrites(
      "resource_packs/rp/manifest.json",
      () =>
        addCommand.execute({ creatorTools: env.creatorTools, project, output } as any, ["block", "lamp"], {
          "display-name": "Glow Lamp",
        }),
      // The save writes part of the file before it fails; putting it back works.
      { partial: true, failures: 1 }
    );

    expect(result.success).to.equal(false);
    expect(result.error?.message).to.contain("resource pack's manifest.json couldn't be saved");
    expect(fs.readFileSync(path.join(root, "resource_packs", "rp", "manifest.json"), "utf-8")).to.equal(rpManifest);
    expect(fs.readdirSync(path.join(root, "resource_packs", "rp")).filter((f) => f.includes("backup"))).to.deep.equal(
      []
    );
    expect(fs.readFileSync(path.join(root, "behavior_packs", "bp", "manifest.json"), "utf-8")).to.equal(bpManifest);
    // The content was saved, so running again links it.
    expect(fs.existsSync(path.join(root, "behavior_packs", "bp", "blocks", "lamp.json"))).to.equal(true);
    // Nothing is left to be written by a later save of the project.
    await project.save();
    expect(fs.readFileSync(path.join(root, "behavior_packs", "bp", "manifest.json"), "utf-8")).to.equal(bpManifest);
  });
});
