// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Tests for rendering existing project content: ProjectContentRenderer's resolution of entities,
 * attachables, blocks, items, structures, and models from project files, and the
 * renderProjectContent MCP tool's argument checks, results, and error handling. The browser is
 * replaced with fakes here; src/test-extra/McpServerIntegrationTest.ts renders real samples.
 */

import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { PNG } from "pngjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Project from "../app/Project";
import ImageCodec from "../core/ImageCodec";
import { IGeometry } from "../minecraft/IModelGeometry";
import ModelGeometryDefinition from "../minecraft/ModelGeometryDefinition";
import Database from "../minecraft/Database";
import { applyLegacyBoneFields, inheritLegacyGeometry } from "../minecraft/LegacyGeometryInheritance";
import VanillaProjectManager from "../minecraft/VanillaProjectManager";
import MinecraftMcpServer from "../local/MinecraftMcpServer";
import ImageCodecNode from "../local/ImageCodecNode";
import NodeStorage from "../local/NodeStorage";
import { HttpServerListenError } from "../local/HttpServer";
import { ServerManagerFeatures } from "../local/ServerManager";
import ProjectContentRenderer, {
  IProjectContentRequest,
  IResolvedImage,
  IResolvedModel,
  IResolvedStructure,
  IVanillaContentSource,
  ProjectContentRenderError,
  ResolvedProjectContent,
  vanillaProjectManagerSource,
} from "../local/ProjectContentRenderer";
import { RenderOptions, RenderResult } from "../local/PlaywrightPageRenderer";
import TestPaths, { ITestEnvironment } from "./TestPaths";

const RED = [200, 30, 30, 255];
const GREEN = [30, 180, 60, 255];
const BLUE = [40, 80, 220, 255];
const YELLOW = [230, 200, 40, 255];
const SLOT_GRAY = [0x8b, 0x8b, 0x8b, 255];

/** A solid-color PNG, optionally with a transparent top-left pixel. */
function solidPng(width: number, height: number, color: number[], transparentCorner = false): Buffer {
  const image = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    image.data.set(color, i * 4);
  }
  if (transparentCorner) {
    image.data.set([0, 0, 0, 0], 0);
  }
  return PNG.sync.write(image);
}

function pixelAt(png: Uint8Array, x: number, y: number): number[] {
  const image = PNG.sync.read(Buffer.from(png));
  const offset = (y * image.width + x) * 4;
  return [...image.data.subarray(offset, offset + 4)];
}

function writeFiles(root: string, files: { [relativePath: string]: string | object | Buffer }) {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(
      fullPath,
      Buffer.isBuffer(content) ? content : typeof content === "string" ? content : JSON.stringify(content, null, 2)
    );
  }
}

function manifest(type: "data" | "resources", uuid: string) {
  return {
    format_version: 2,
    header: { name: type, description: type, uuid, version: [1, 0, 0], min_engine_version: [1, 21, 0] },
    modules: [{ type, uuid: uuid.replace(/.$/, "f"), version: [1, 0, 0] }],
  };
}

function block(identifier: string, components: object) {
  return { format_version: "1.21.40", "minecraft:block": { description: { identifier }, components } };
}

function item(identifier: string, components: object) {
  return { format_version: "1.21.40", "minecraft:item": { description: { identifier }, components } };
}

function cubeGeometry(identifier: string) {
  return {
    description: { identifier, texture_width: 16, texture_height: 16 },
    bones: [{ name: "body", pivot: [0, 0, 0], cubes: [{ origin: [-4, 0, -4], size: [8, 8, 8], uv: [0, 0] }] }],
  };
}

const sampleStructure = fs.readFileSync(
  path.join(TestPaths.sampleContentPath("comprehensive_world"), "structures", "sample_structure.mcstructure")
);

/** A project with one of each kind of content, plus the broken cases the tool explains. */
function writeFixtureProject(root: string) {
  writeFiles(root, {
    "behavior_packs/bp/manifest.json": manifest("data", "0f3b2a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"),
    "behavior_packs/bp/entities/goblin.json": {
      format_version: "1.21.40",
      "minecraft:entity": { description: { identifier: "demo:goblin" }, components: {} },
    },
    "behavior_packs/bp/entities/ghost.json": {
      format_version: "1.21.40",
      "minecraft:entity": { description: { identifier: "demo:ghost" }, components: {} },
    },
    "behavior_packs/bp/blocks/ruby_ore.json": block("demo:ruby_ore", {
      "minecraft:material_instances": { "*": { texture: "ruby_ore" } },
    }),
    "behavior_packs/bp/blocks/cube_v1.json": block("demo:cube_v1", {
      "minecraft:geometry": "minecraft:geometry.full_block_v1",
      "minecraft:material_instances": { "*": { texture: "ruby_ore" } },
    }),
    "behavior_packs/bp/blocks/log.json": block("demo:log", {
      "minecraft:material_instances": { "*": { texture: "log_side" }, up: { texture: "log_top" }, down: "up" },
    }),
    "behavior_packs/bp/blocks/lamp.json": block("demo:lamp", {
      "minecraft:geometry": "geometry.lamp",
      "minecraft:material_instances": { "*": { texture: "lamp" } },
    }),
    "behavior_packs/bp/blocks/flower.json": block("demo:flower", {
      "minecraft:geometry": "minecraft:geometry.cross",
      "minecraft:material_instances": { "*": { texture: "flower", render_method: "alpha_test" } },
    }),
    "behavior_packs/bp/blocks/blank.json": block("demo:blank", {}),
    "behavior_packs/bp/blocks/crate.json": block("demo:crate", {}),
    "behavior_packs/bp/blocks/lost.json": block("demo:lost", {
      "minecraft:material_instances": { "*": { texture: "not_in_catalog" } },
    }),
    "behavior_packs/bp/items/ruby.json": item("demo:ruby", { "minecraft:icon": "ruby" }),
    "behavior_packs/bp/items/hat.json": item("demo:hat", { "minecraft:icon": { texture: "hat" } }),
    "behavior_packs/bp/items/wand.json": item("demo:wand", {}),
    "behavior_packs/bp/structures/tower.mcstructure": sampleStructure,
    "behavior_packs/bp/structures/demo/hut.mcstructure": sampleStructure,
    "resource_packs/rp/manifest.json": manifest("resources", "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
    "resource_packs/rp/blocks.json": { format_version: "1.21.40", "demo:pillar": { textures: "ruby_ore" } },
    "resource_packs/rp_extra/manifest.json": manifest("resources", "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a"),
    "resource_packs/rp_extra/blocks.json": {
      format_version: "1.21.40",
      "demo:crate": { textures: { up: "log_top", down: "log_top", side: "log_side" } },
    },
    "resource_packs/rp/entity/goblin.entity.json": {
      format_version: "1.10.0",
      "minecraft:client_entity": {
        description: {
          identifier: "demo:goblin",
          materials: { default: "entity_alphatest" },
          textures: { default: "textures/entity/goblin" },
          geometry: { default: "geometry.goblin" },
          render_controllers: ["controller.render.goblin"],
        },
      },
    },
    "resource_packs/rp/render_controllers/goblin.render_controllers.json": {
      format_version: "1.8.0",
      render_controllers: {
        "controller.render.goblin": {
          geometry: "Geometry.default",
          materials: [{ "*": "Material.default" }],
          textures: ["Texture.default"],
        },
      },
    },
    "resource_packs/rp/models/entity/goblin.geo.json": {
      format_version: "1.12.0",
      "minecraft:geometry": [cubeGeometry("geometry.goblin"), cubeGeometry("geometry.goblin_armor")],
    },
    "resource_packs/rp/attachables/hat.json": {
      format_version: "1.10.0",
      "minecraft:attachable": {
        description: {
          identifier: "demo:hat",
          materials: { default: "entity_alphatest" },
          textures: { default: "textures/models/hat" },
          geometry: { default: "geometry.hat" },
          render_controllers: ["controller.render.item_default"],
        },
      },
    },
    "resource_packs/rp/models/entity/hat.geo.json": {
      format_version: "1.12.0",
      "minecraft:geometry": [cubeGeometry("geometry.hat")],
    },
    "resource_packs/rp/models/blocks/lamp.geo.json": {
      format_version: "1.12.0",
      "minecraft:geometry": [cubeGeometry("geometry.lamp")],
    },
    "resource_packs/rp/textures/terrain_texture.json": {
      resource_pack_name: "rp",
      texture_name: "atlas.terrain",
      texture_data: {
        ruby_ore: { textures: "textures/blocks/ruby_ore" },
        log_side: { textures: ["textures/blocks/log_side"] },
        log_top: { textures: { path: "textures/blocks/log_top" } },
        lamp: { textures: "textures/blocks/lamp" },
        flower: { textures: "textures/blocks/flower" },
      },
    },
    "resource_packs/rp/textures/item_texture.json": {
      resource_pack_name: "rp",
      texture_name: "atlas.items",
      texture_data: { ruby: { textures: "textures/items/ruby" }, hat: { textures: "textures/items/hat" } },
    },
    "resource_packs/rp/textures/entity/goblin.png": solidPng(16, 16, GREEN),
    "resource_packs/rp/textures/entity/goblin_red.png": solidPng(16, 16, RED),
    "resource_packs/rp/textures/models/hat.png": solidPng(16, 16, BLUE),
    "resource_packs/rp/textures/blocks/ruby_ore.png": solidPng(16, 16, RED),
    "resource_packs/rp/textures/blocks/log_side.png": solidPng(16, 16, YELLOW),
    "resource_packs/rp/textures/blocks/log_top.png": solidPng(32, 32, GREEN),
    "resource_packs/rp/textures/blocks/lamp.png": solidPng(16, 16, BLUE),
    "resource_packs/rp/textures/blocks/flower.png": solidPng(16, 16, GREEN, true),
    "resource_packs/rp/textures/items/ruby.png": solidPng(16, 16, RED, true),
    "resource_packs/rp/textures/items/hat.png": solidPng(16, 16, BLUE),
  });
}

/** The error a promise rejects with; fails when it resolves instead. */
/** A new temporary folder, by its real path: the tool refuses paths through a symlink, such as macOS's /var. */
function makeTempFolder(name: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mct-render-${name}-`)));
}

/** A fake renderer session that records what it was asked to draw. */
function fakeSession(result: RenderResult | (() => Promise<RenderResult>) = { imageData: solidPng(8, 8, BLUE) }) {
  const served = new Map<string, string | Uint8Array>();
  const calls: { url: string; options: RenderOptions; served: string[] }[] = [];

  return {
    served,
    calls,
    session: {
      httpServer: {
        registerTempContent(url: string, content: string | Uint8Array) {
          served.set(url, content);
        },
        unregisterTempContent(url: string) {
          served.delete(url);
        },
      },
      renderer: {
        async renderModel(url: string, options: RenderOptions = {}): Promise<RenderResult> {
          calls.push({ url, options, served: [...served.keys()] });
          return typeof result === "function" ? result() : result;
        },
      },
    },
  };
}

describe("ProjectContentRenderer and renderProjectContent", function () {
  // The before hook loads the Creator Tools test environment, and each fixture project is scanned
  // from disk; on CI's Windows runners those steps can take tens of seconds.
  this.timeout(60000);

  let env: ITestEnvironment;
  let fixture: string;
  const folders: string[] = [];

  async function loadProject(folder: string): Promise<Project> {
    const project = new Project(env.creatorTools, path.basename(folder), null);
    project.setProjectFolder(new NodeStorage(folder, "").rootFolder);
    await project.inferProjectItemsFromFiles();
    return project;
  }

  async function resolve(
    folder: string,
    request: IProjectContentRequest,
    vanilla: IVanillaContentSource | false = false
  ): Promise<ResolvedProjectContent> {
    return ProjectContentRenderer.resolve(await loadProject(folder), request, { vanilla, vanillaTimeoutMs: 200 });
  }

  async function resolveError(
    folder: string,
    request: IProjectContentRequest,
    vanilla: IVanillaContentSource | false = false
  ): Promise<string> {
    try {
      await resolve(folder, request, vanilla);
    } catch (error) {
      expect(error).to.be.instanceOf(ProjectContentRenderError);
      return (error as Error).message;
    }
    throw new Error("Expected resolve() to fail for " + JSON.stringify(request));
  }

  function createServer(): any {
    const server = new MinecraftMcpServer() as any;
    server._creatorTools = env.creatorTools;
    return server;
  }

  function textOf(result: any): string {
    return (result.content ?? [])
      .filter((part: any) => part.type === "text")
      .map((part: any) => part.text)
      .join("\n");
  }

  before(async function () {
    env = await TestPaths.createTestEnvironment();
    fixture = makeTempFolder("fixture");
    folders.push(fixture);
    writeFixtureProject(fixture);
  });

  after(function () {
    for (const folder of folders) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  describe("entities and attachables", function () {
    it("says when a name only matched part of a file name", async function () {
      const content = await resolve(fixture, { contentType: "entity", name: "gobl" });

      expect(content.notes.join(" ")).to.include(
        '"gobl" matched part of the file name resource_packs/rp/entity/goblin.entity.json, which defines demo:goblin.'
      );
    });

    it("follows a sample add-on's client entity to its geometry and texture", async function () {
      const content = (await resolve(TestPaths.sampleContentPath("addon"), {
        contentType: "entity",
        name: "aop_mobs:biceson",
      })) as IResolvedModel;

      expect(content.kind).to.equal("model");
      expect(content.geometryId).to.equal("geometry.aop_mobs.biceson");
      expect(content.texture?.source).to.equal("resource_packs/aop_mobsrp/textures/aop/moremobs/biceson.png");
      expect(JSON.parse(content.geometryJson)["minecraft:geometry"][0].description.identifier).to.equal(
        "geometry.aop_mobs.biceson"
      );
      expect(content.sources).to.deep.equal([
        "resource_packs/aop_mobsrp/entity/biceson.entity.json",
        "resource_packs/aop_mobsrp/models/entity/biceson.geometry.json (geometry.aop_mobs.biceson)",
        "resource_packs/aop_mobsrp/textures/aop/moremobs/biceson.png",
      ]);
      expect(content.notes[0]).to.match(
        /^\d+ files define aop_mobs:biceson; this used resource_packs\/aop_mobsrp\/entity\/biceson\.entity\.json\./
      );
    });

    it("uses the project's render controller and keeps only the chosen geometry", async function () {
      const content = (await resolve(fixture, { contentType: "entity", name: "demo:goblin" })) as IResolvedModel;
      const geometry = JSON.parse(content.geometryJson);

      expect(content.geometryId).to.equal("geometry.goblin");
      expect(geometry["minecraft:geometry"].map((g: IGeometry) => g.description.identifier)).to.deep.equal([
        "geometry.goblin",
      ]);
      expect(content.texture?.source).to.equal("resource_packs/rp/textures/entity/goblin.png");
      expect(content.sources).to.include("resource_packs/rp/models/entity/goblin.geo.json (geometry.goblin)");
      expect(content.notes).to.deep.equal([]);
    });

    const nameCases = [
      { name: "goblin", note: '"goblin" matched demo:goblin.' },
      { name: "other:goblin", note: '"other:goblin" matched demo:goblin.' },
      { name: undefined, note: undefined },
    ];

    for (const testCase of nameCases) {
      it(`finds the entity from name ${JSON.stringify(testCase.name)}`, async function () {
        const content = await resolve(fixture, { contentType: "entity", name: testCase.name });

        expect(content.label).to.equal("demo:goblin");
        expect(content.notes[0]).to.equal(testCase.note);
      });
    }

    it("draws the texture passed as texturePath instead", async function () {
      const content = (await resolve(fixture, {
        contentType: "entity",
        name: "demo:goblin",
        texturePath: path.join(fixture, "resource_packs", "rp", "textures", "entity", "goblin_red.png"),
      })) as IResolvedModel;

      expect(content.texture?.source).to.equal("resource_packs/rp/textures/entity/goblin_red.png");
    });

    it("resolves an attachable", async function () {
      const content = (await resolve(fixture, { contentType: "attachable", name: "demo:hat" })) as IResolvedModel;

      expect(content.geometryId).to.equal("geometry.hat");
      expect(content.texture?.source).to.equal("resource_packs/rp/textures/models/hat.png");
    });

    const errorCases: { request: IProjectContentRequest; expected: string[] }[] = [
      {
        request: { contentType: "entity", name: "demo:ghost" },
        expected: ["behavior_packs/bp/entities/ghost.json", "no client entity"],
      },
      { request: { contentType: "entity", name: "troll" }, expected: ['No entity named "troll"', "demo:goblin"] },
      { request: { contentType: "attachable", name: "boots" }, expected: ['No attachable named "boots"', "demo:hat"] },
      {
        request: { contentType: "entity", name: "demo:goblin", texturePath: "textures/entity/nope.png" },
        expected: ["isn't an image file in the project"],
      },
    ];

    for (const testCase of errorCases) {
      it(`explains ${JSON.stringify(testCase.request)}`, async function () {
        const message = await resolveError(fixture, testCase.request);

        for (const expected of testCase.expected) {
          expect(message).to.include(expected);
        }
      });
    }
  });

  describe("vanilla fallback", function () {
    let folder: string;
    const vanillaGeometry: IGeometry = cubeGeometry("geometry.zombie.v1.8") as IGeometry;

    before(function () {
      folder = makeTempFolder("vanilla");
      folders.push(folder);
      writeFiles(folder, {
        "resource_packs/rp/manifest.json": manifest("resources", "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"),
        "resource_packs/rp/entity/walker.entity.json": {
          format_version: "1.10.0",
          "minecraft:client_entity": {
            description: {
              identifier: "demo:walker",
              textures: { default: "textures/entity/zombie/zombie" },
              geometry: { default: "geometry.zombie.v1.8" },
            },
          },
        },
      });
    });

    it("uses vanilla geometry and textures the project doesn't have", async function () {
      const vanilla: IVanillaContentSource = {
        getGeometry: async (id) => (id === "geometry.zombie.v1.8" ? vanillaGeometry : undefined),
        getTexture: async (texturePath) =>
          texturePath === "textures/entity/zombie/zombie" ? solidPng(8, 8, GREEN) : undefined,
        getTerrainTexturePath: async () => undefined,
        getItemTexturePath: async () => undefined,
      };

      const content = (await resolve(folder, { contentType: "entity" }, vanilla)) as IResolvedModel;

      expect(content.sources).to.include.members([
        "vanilla:geometry.zombie.v1.8",
        "vanilla:textures/entity/zombie/zombie",
      ]);
      expect(JSON.parse(content.geometryJson)["minecraft:geometry"][0].description.identifier).to.equal(
        "geometry.zombie.v1.8"
      );
      expect(content.notes.join(" ")).to.include("vanilla geometry");
    });

    it("doesn't pass off a different vanilla geometry as the one the content names", async function () {
      const original = VanillaProjectManager.getVanillaGeometry;
      const definition = new ModelGeometryDefinition();
      definition.loadFromData({
        format_version: "1.12.0",
        "minecraft:geometry": [cubeGeometry("geometry.zombie.v1.8")],
      });
      VanillaProjectManager.getVanillaGeometry = async () => ({ geometry: definition.defaultGeometry!, definition });

      try {
        expect(await vanillaProjectManagerSource.getGeometry("geometry.zombie.fire")).to.equal(undefined);
        expect(await vanillaProjectManagerSource.getGeometry("geometry.zombie.v1.8")).to.not.equal(undefined);
      } finally {
        VanillaProjectManager.getVanillaGeometry = original;
      }
    });

    it("explains missing geometry when vanilla resources are off", async function () {
      const message = await resolveError(folder, { contentType: "entity" });

      expect(message).to.include('demo:walker uses geometry "geometry.zombie.v1.8"');
      expect(message).to.include("no geometry file in the project defines it");
    });

    it("says a vanilla lookup timed out instead of calling the content missing, and stops waiting on vanilla", async function () {
      let lookups = 0;
      const never = () => {
        lookups++;
        return new Promise<undefined>(() => {});
      };
      const vanilla: IVanillaContentSource = {
        getGeometry: never,
        getTexture: never,
        getTerrainTexturePath: never,
        getItemTexturePath: never,
      };

      const message = await resolveError(folder, { contentType: "entity" }, vanilla);

      expect(message).to.include("vanilla Minecraft wasn't checked: its resources didn't load within");
      expect(message).to.not.include("isn't a vanilla Minecraft geometry");
      expect(lookups).to.equal(1);
    });

    describe("exact vanilla geometry", function () {
      let vanillaRoot: string;
      let projectFolder: string;
      let originalFolder: typeof Database.previewVanillaFolder;
      const cube = (y: number) => ({ origin: [-2, y, -2], size: [4, 4, 4], uv: [0, 0] });

      /** Bone names with their cube counts, for compact comparisons. */
      const bones = (geometry: IGeometry | undefined) =>
        (geometry?.bones ?? []).map((bone) => `${bone.name}:${bone.cubes?.length ?? 0}`);

      before(function () {
        vanillaRoot = makeTempFolder("vanilla-root");
        folders.push(vanillaRoot);
        writeFiles(vanillaRoot, {
          // A child and its parent in the file named after the child, which the lookup reads first.
          "resource_pack/models/entity/lizard.geo.json": {
            format_version: "1.8.0",
            "geometry.lizard.base": {
              texturewidth: 64,
              textureheight: 32,
              bones: [
                { name: "body", pivot: [0, 0, 0], cubes: [cube(0)] },
                { name: "head", parent: "body", pivot: [0, 4, 0], cubes: [cube(4)] },
              ],
            },
            "geometry.lizard:geometry.lizard.base": {
              bones: [
                { name: "head", cubes: [cube(8)] },
                { name: "tail", parent: "body", pivot: [0, 0, 4], cubes: [cube(0)] },
              ],
            },
          },
          // A child whose parent is in another file, models/mobs.json.
          "resource_pack/models/entity/newt.geo.json": {
            format_version: "1.8.0",
            "geometry.newt:geometry.amphibian": { bones: [{ name: "crest", parent: "body", cubes: [cube(4)] }] },
          },
          "resource_pack/models/mobs.json": {
            format_version: "1.8.0",
            "geometry.amphibian": {
              bones: [
                { name: "body", pivot: [0, 0, 0], cubes: [cube(0)] },
                { name: "legs", parent: "body", pivot: [0, 0, 0], cubes: [cube(-4), cube(-4)] },
              ],
            },
          },
          "resource_pack/models/entity/capped.geo.json": {
            format_version: "1.8.0",
            "geometry.capped": {
              bones: [
                { name: "body", pivot: [0, 0, 0], cubes: [cube(0)] },
                { name: "cap", parent: "body", pivot: [0, 4, 0], neverRender: true, cubes: [cube(4)] },
              ],
            },
          },
          "resource_pack/models/blocks/icicle.geo.json": {
            format_version: "1.8.0",
            "geometry.icicle_base": { bones: [{ name: "tip", cubes: [cube(0)] }] },
          },
          "resource_pack/models/entity/strays.geo.json": {
            format_version: "1.8.0",
            "geometry.orphan:geometry.nowhere": { bones: [{ name: "hat", cubes: [cube(8)] }] },
            "geometry.loop_a:geometry.loop_b": { bones: [{ name: "a", cubes: [cube(0)] }] },
            "geometry.loop_b:geometry.loop_a": { bones: [{ name: "b", cubes: [cube(0)] }] },
          },
        });
        originalFolder = Database.previewVanillaFolder;
        Database.previewVanillaFolder = new NodeStorage(vanillaRoot, "").rootFolder;

        projectFolder = makeTempFolder("vanilla-parent");
        folders.push(projectFolder);
        writeFiles(projectFolder, {
          "resource_packs/rp/manifest.json": manifest("resources", "2f3a4b5c-6d7e-4f8a-9b0c-dbecfd0ae1f0"),
          "resource_packs/rp/entity/capped.entity.json": {
            format_version: "1.10.0",
            "minecraft:client_entity": {
              description: { identifier: "demo:capped", geometry: { default: "geometry.capped" }, textures: {} },
            },
          },
          "resource_packs/rp/models/entity/uncapped.geo.json": {
            format_version: "1.8.0",
            "geometry.demo.uncapped:geometry.capped": { bones: [{ name: "cap", neverRender: false }] },
          },
        });
      });

      after(function () {
        Database.previewVanillaFolder = originalFolder;
      });

      const cases = [
        { id: "geometry.lizard", expected: ["body:1", "head:2", "tail:1"] },
        { id: "geometry.newt", expected: ["body:1", "legs:2", "crest:1"] },
        { id: "geometry.orphan", expected: ["hat:1"] },
        { id: "geometry.loop_a", expected: ["b:1", "a:1"] },
        { id: "geometry.icicle_base", expected: ["tip:1"] },
      ];

      for (const testCase of cases) {
        it(`returns ${testCase.id} with the bones it inherits`, async function () {
          const loaded = await VanillaProjectManager.getVanillaGeometry(testCase.id);

          expect(bones(loaded?.geometry)).to.deep.equal(testCase.expected);
        });
      }

      it("keeps neverRender until the geometry is drawn, so a project child can turn it off", async function () {
        const loaded = await VanillaProjectManager.getVanillaGeometry("geometry.capped");
        const cap = (content: ResolvedProjectContent) => {
          const json = JSON.parse((content as IResolvedModel).geometryJson);
          const geometry =
            json["minecraft:geometry"]?.[0] ?? json[Object.keys(json).find((key) => key !== "format_version")!];
          return bones(geometry).find((bone) => bone.startsWith("cap:"));
        };

        expect(loaded?.geometry.bones.find((bone) => bone.name === "cap")).to.include({ neverRender: true });
        expect(
          cap(await resolve(projectFolder, { contentType: "entity", name: "demo:capped" }, vanillaProjectManagerSource))
        ).to.equal("cap:0");
        expect(
          cap(
            await resolve(
              projectFolder,
              { contentType: "model", name: "geometry.demo.uncapped" },
              vanillaProjectManagerSource
            )
          )
        ).to.equal("cap:1");
      });

      it("doesn't return a geometry with a similar identifier", async function () {
        expect(await VanillaProjectManager.getVanillaGeometry("geometry.lizard.fire")).to.equal(null);
        expect(await vanillaProjectManagerSource.getGeometry("geometry.lizard.fire")).to.equal(undefined);
        expect(bones(await vanillaProjectManagerSource.getGeometry("geometry.lizard"))).to.deep.equal([
          "body:1",
          "head:2",
          "tail:1",
        ]);
      });
    });
  });

  describe("blocks", function () {
    it("draws a unit cube with its material instance texture on every face", async function () {
      const content = (await resolve(fixture, { contentType: "block", name: "demo:ruby_ore" })) as IResolvedModel;
      const geometry = JSON.parse(content.geometryJson)["minecraft:geometry"][0];

      expect(geometry.description.texture_width).to.equal(16);
      expect(geometry.bones[0].cubes[0].size).to.deep.equal([16, 16, 16]);
      expect(pixelAt(content.texture!.data, 3, 3)).to.deep.equal(RED);
      expect(content.sources).to.include.members([
        "behavior_packs/bp/blocks/ruby_ore.json",
        "resource_packs/rp/textures/terrain_texture.json",
        "resource_packs/rp/textures/blocks/ruby_ore.png",
      ]);
    });

    it("draws minecraft:geometry.full_block_v1, which mct upgrade writes for 1.26.0, as a unit cube", async function () {
      const content = (await resolve(fixture, { contentType: "block", name: "demo:cube_v1" })) as IResolvedModel;
      const geometry = JSON.parse(content.geometryJson)["minecraft:geometry"][0];

      expect(geometry.bones[0].cubes[0].size).to.deep.equal([16, 16, 16]);
      expect(pixelAt(content.texture!.data, 3, 3)).to.deep.equal(RED);
    });

    it("explains a geometry identifier that isn't text instead of failing", async function () {
      const odd = makeTempFolder("odd-block");
      folders.push(odd);
      writeFiles(odd, {
        "behavior_packs/bp/manifest.json": manifest("data", "3b4c5d6e-7f8a-4b9c-8d0e-1f2a3b4c5d6e"),
        "behavior_packs/bp/blocks/odd.json": block("demo:odd", { "minecraft:geometry": { identifier: 5 } }),
      });

      expect(await resolveError(odd, { contentType: "block" })).to.include(
        "minecraft:geometry identifier isn't text (5)"
      );
    });

    it("gives each face its own texture, following instances that name other instances", async function () {
      const content = (await resolve(fixture, { contentType: "block", name: "demo:log" })) as IResolvedModel;
      const geometry = JSON.parse(content.geometryJson)["minecraft:geometry"][0];
      const uv = geometry.bones[0].cubes[0].uv;
      const atlas = PNG.sync.read(Buffer.from(content.texture!.data));

      expect(geometry.description.texture_width).to.equal(32);
      expect(atlas.width).to.equal(64);
      expect(uv.up.uv).to.deep.equal(uv.down.uv);
      expect(uv.north.uv).to.deep.equal(uv.east.uv);
      expect(uv.up.uv).to.not.deep.equal(uv.north.uv);
      expect(pixelAt(content.texture!.data, (uv.north.uv[0] / 16) * 32 + 5, 5)).to.deep.equal(YELLOW);
      expect(pixelAt(content.texture!.data, (uv.up.uv[0] / 16) * 32 + 5, 5)).to.deep.equal(GREEN);
    });

    it("finds a block's textures in another resource pack's blocks.json", async function () {
      const content = (await resolve(fixture, { contentType: "block", name: "demo:crate" })) as IResolvedModel;
      const uv = JSON.parse(content.geometryJson)["minecraft:geometry"][0].bones[0].cubes[0].uv;

      expect(content.sources).to.include("resource_packs/rp_extra/blocks.json");
      expect(uv.up.uv).to.deep.equal(uv.down.uv);
      expect(uv.up.uv).to.not.deep.equal(uv.north.uv);
    });

    it("draws a block's custom geometry with its texture", async function () {
      const content = (await resolve(fixture, { contentType: "block", name: "lamp" })) as IResolvedModel;

      expect(content.geometryId).to.equal("geometry.lamp");
      expect(content.texture?.source).to.equal("resource_packs/rp/textures/blocks/lamp.png");
    });

    it("builds two crossed planes for minecraft:geometry.cross", async function () {
      const content = (await resolve(fixture, { contentType: "block", name: "demo:flower" })) as IResolvedModel;
      const cubes = JSON.parse(content.geometryJson)["minecraft:geometry"][0].bones[0].cubes;

      expect(cubes.map((cube: { rotation: number[] }) => cube.rotation[1])).to.deep.equal([60, -30]);
      expect(cubes[0].size).to.deep.equal([16, 16, 0]);
    });

    const errorCases = [
      { name: "demo:blank", expected: ["no minecraft:material_instances component", "terrain_texture.json"] },
      { name: "demo:lost", expected: ['texture "not_in_catalog"', "terrain_texture.json has no texture_data entry"] },
      { name: "demo:nothing", expected: ['No block named "demo:nothing"', "demo:ruby_ore"] },
    ];

    for (const testCase of errorCases) {
      it(`explains why ${testCase.name} can't be drawn`, async function () {
        const message = await resolveError(fixture, { contentType: "block", name: testCase.name });

        for (const expected of testCase.expected) {
          expect(message).to.include(expected);
        }
      });
    }
  });

  describe("items", function () {
    it("enlarges the icon onto the inventory slot color without a browser", async function () {
      const content = (await resolve(fixture, { contentType: "item", name: "demo:ruby" })) as IResolvedImage;

      expect(content.kind).to.equal("image");
      expect([content.width, content.height]).to.deep.equal([256, 256]);
      expect(pixelAt(content.png, 0, 0)).to.deep.equal(SLOT_GRAY);
      expect(pixelAt(content.png, 100, 100)).to.deep.equal(RED);
      expect(content.sources).to.include.members([
        "resource_packs/rp/textures/item_texture.json",
        "resource_packs/rp/textures/items/ruby.png",
      ]);
    });

    it("mentions an item's attachable", async function () {
      const content = await resolve(fixture, { contentType: "item", name: "demo:hat" });

      expect(content.notes.join(" ")).to.include("contentType 'attachable'");
    });

    const errorCases: { request: IProjectContentRequest; expected: string }[] = [
      { request: { contentType: "item", name: "demo:wand" }, expected: "has no minecraft:icon component" },
      {
        request: { contentType: "item", name: "demo:ruby", texturePath: "textures/items/ruby.png" },
        expected: "texturePath only applies to entity, attachable, block, and model renders",
      },
      { request: { contentType: "item" }, expected: "has 3 items. Pass name to choose one: demo:hat, demo:ruby" },
    ];

    for (const testCase of errorCases) {
      it(`explains ${JSON.stringify(testCase.request)}`, async function () {
        expect(await resolveError(fixture, testCase.request)).to.include(testCase.expected);
      });
    }
  });

  describe("structures and models", function () {
    const structureCases = [
      { name: "tower", expected: "behavior_packs/bp/structures/tower.mcstructure" },
      { name: "demo:hut", expected: "behavior_packs/bp/structures/demo/hut.mcstructure" },
      { name: "structures/demo/hut.mcstructure", expected: "behavior_packs/bp/structures/demo/hut.mcstructure" },
    ];

    for (const testCase of structureCases) {
      it(`finds structure ${testCase.name}`, async function () {
        const content = (await resolve(fixture, {
          contentType: "structure",
          name: testCase.name,
        })) as IResolvedStructure;

        expect(content.label).to.equal(testCase.expected);
        expect(content.structureData.length).to.equal(sampleStructure.length);
        expect(content.notes.join(" ")).to.include("custom blocks may appear as placeholders");
      });
    }

    it("asks which structure when there are several", async function () {
      expect(await resolveError(fixture, { contentType: "structure" })).to.include("has 2 structures");
    });

    it("pairs a model with the texture of the entity that uses it", async function () {
      const content = (await resolve(fixture, { contentType: "model", name: "geometry.goblin" })) as IResolvedModel;

      expect(content.texture?.source).to.equal("resource_packs/rp/textures/entity/goblin.png");
      expect(content.notes).to.include("Used the texture that demo:goblin pairs with this geometry.");
    });

    it("finds a model by file path and its attachable's texture", async function () {
      const content = (await resolve(fixture, {
        contentType: "model",
        name: "models/entity/hat.geo.json",
      })) as IResolvedModel;

      expect(content.geometryId).to.equal("geometry.hat");
      expect(content.texture?.source).to.equal("resource_packs/rp/textures/models/hat.png");
    });

    it("draws the second geometry of a file on its own", async function () {
      const content = (await resolve(fixture, {
        contentType: "model",
        name: "geometry.goblin_armor",
      })) as IResolvedModel;

      expect(JSON.parse(content.geometryJson)["minecraft:geometry"]).to.have.length(1);
      expect(content.texture?.source).to.equal("resource_packs/rp/textures/entity/goblin.png");
    });

    it("lists the geometries when a model name matches none", async function () {
      const message = await resolveError(fixture, { contentType: "model", name: "geometry.dragon" });

      expect(message).to.include("geometry.goblin (resource_packs/rp/models/entity/goblin.geo.json)");
    });

    it("keeps only the requested 1.8.0 geometry", function () {
      const definition = { data: {} } as any;
      definition.data = {
        format_version: "1.8.0",
        "geometry.base": { bones: [] },
        "geometry.child:geometry.base": { bones: [] },
      };

      const json = ProjectContentRenderer.selectGeometryJson(definition, "geometry.child");

      expect(Object.keys(JSON.parse(json!))).to.deep.equal(["format_version", "geometry.child:geometry.base"]);
    });
  });

  describe("1.8.0 geometry inheritance", function () {
    let folder: string;
    const cube = (origin: number[], size: number[], extra: object = {}) => ({ origin, size, uv: [0, 0], ...extra });

    /** Bone names with their cube counts, plus inflate and parent where set, for compact comparisons. */
    function boneSummary(geometry: any): string[] {
      return geometry.bones.map((bone: any) => {
        const cubes: any[] = bone.cubes ?? [];
        const inflates = cubes.some((c) => c.inflate !== undefined) ? `~${cubes.map((c) => c.inflate ?? 0)}` : "";

        return `${bone.name}:${cubes.length}${inflates}` + (bone.parent ? `<${bone.parent}` : "");
      });
    }

    /** The one geometry in a model's JSON, which must be keyed by the requested id. */
    function onlyGeometry(content: IResolvedModel): any {
      const json = JSON.parse(content.geometryJson);
      const keys = Object.keys(json).filter((key) => key !== "format_version");

      expect(keys).to.deep.equal([content.geometryId]);
      return json[keys[0]];
    }

    before(function () {
      folder = makeTempFolder("inheritance");
      folders.push(folder);
      writeFiles(folder, {
        "resource_packs/rp/manifest.json": manifest("resources", "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f70"),
        // A parent in one file, and a child in another that only adds a hat, like vanilla's witch.
        "resource_packs/rp/models/entity/villager.geo.json": {
          format_version: "1.8.0",
          "geometry.demo.villager": {
            texturewidth: 64,
            textureheight: 64,
            bones: [
              { name: "body", pivot: [0, 0, 0], cubes: [cube([-4, 0, -3], [8, 12, 6])] },
              { name: "head", parent: "body", pivot: [0, 12, 0], cubes: [cube([-4, 12, -4], [8, 10, 8])] },
            ],
          },
        },
        "resource_packs/rp/models/entity/witch.geo.json": {
          format_version: "1.8.0",
          "geometry.demo.witch:geometry.demo.villager": {
            texturewidth: 64,
            textureheight: 128,
            bones: [
              // Adds a wart to the inherited head, like vanilla's witch adds one to the villager's nose.
              { name: "head", cubes: [cube([0, 14, -5], [1, 1, 1])] },
              { name: "hat", parent: "head", pivot: [0, 22, 0], cubes: [cube([-5, 22, -5], [10, 2, 10])] },
            ],
          },
        },
        // A chain in one file: armor inflates the base, and the helmet hides everything but the head.
        "resource_packs/rp/models/entity/armor.geo.json": {
          format_version: "1.8.0",
          "geometry.demo.helmet:geometry.demo.armor": { bones: [{ name: "body", reset: true }] },
          "geometry.demo.armor:geometry.demo.villager": {
            bones: [
              { name: "body", inflate: 1 },
              { name: "head", inflate: 1 },
            ],
          },
        },
        "resource_packs/rp/models/entity/strays.geo.json": {
          format_version: "1.8.0",
          "geometry.demo.orphan:geometry.demo.missing": { bones: [{ name: "hat", pivot: [0, 0, 0], cubes: [] }] },
          "geometry.demo.loop_a:geometry.demo.loop_b": { bones: [{ name: "a", pivot: [0, 0, 0] }] },
          "geometry.demo.loop_b:geometry.demo.loop_a": { bones: [{ name: "b", pivot: [0, 0, 0] }] },
          "geometry.demo.zombie_hat:geometry.zombie.v1.8": {
            bones: [{ name: "hat", parent: "body", pivot: [0, 8, 0], cubes: [cube([-5, 8, -5], [10, 2, 10])] }],
          },
          // A child that only turns its parent's inflated bone keeps the inflate.
          "geometry.demo.puffy": {
            bones: [{ name: "body", pivot: [0, 0, 0], inflate: 0.5, cubes: [cube([0, 0, 0], [4, 4, 4])] }],
          },
          "geometry.demo.turned:geometry.demo.puffy": { bones: [{ name: "body", rotation: [0, 45, 0] }] },
          // No parent: its hidden bone and bone-level inflate still need applying for the viewer.
          "geometry.demo.standalone": {
            bones: [
              { name: "body", pivot: [0, 0, 0], inflate: 0.5, cubes: [cube([0, 0, 0], [4, 4, 4])] },
              { name: "spare", pivot: [0, 0, 0], neverRender: true, cubes: [cube([0, 4, 0], [2, 2, 2])] },
            ],
          },
        },
        "resource_packs/rp/entity/witch.entity.json": {
          format_version: "1.10.0",
          "minecraft:client_entity": {
            description: {
              identifier: "demo:witch",
              textures: { default: "textures/entity/witch" },
              geometry: { default: "geometry.demo.witch" },
            },
          },
        },
        "resource_packs/rp/textures/entity/witch.png": solidPng(8, 8, GREEN),
      });
    });

    it("combines an entity's geometry with a parent from another file", async function () {
      const content = (await resolve(folder, { contentType: "entity", name: "demo:witch" })) as IResolvedModel;
      const geometry = onlyGeometry(content);

      expect(boneSummary(geometry)).to.deep.equal(["body:1", "head:2<body", "hat:1<head"]);
      expect(geometry.textureheight).to.equal(128);
      expect(content.sources).to.include.members([
        "resource_packs/rp/models/entity/witch.geo.json (geometry.demo.witch)",
        "resource_packs/rp/models/entity/villager.geo.json (geometry.demo.villager)",
      ]);
      expect(content.notes).to.deep.equal([]);
    });

    it("follows a chain of parents, applying inflate and reset at each step", async function () {
      const content = (await resolve(folder, { contentType: "model", name: "geometry.demo.helmet" })) as IResolvedModel;

      expect(boneSummary(onlyGeometry(content))).to.deep.equal(["body:0", "head:1~1<body"]);
      expect(content.sources).to.include("resource_packs/rp/models/entity/armor.geo.json (geometry.demo.armor)");
    });

    it("applies neverRender and bone inflate to 1.8.0 geometry, with or without a parent", async function () {
      const content = (await resolve(folder, {
        contentType: "model",
        name: "geometry.demo.standalone",
      })) as IResolvedModel;

      expect(boneSummary(onlyGeometry(content))).to.deep.equal(["body:1~0.5", "spare:0"]);

      const turned = (await resolve(folder, { contentType: "model", name: "geometry.demo.turned" })) as IResolvedModel;
      expect(boneSummary(onlyGeometry(turned))).to.deep.equal(["body:1~0.5"]);
    });

    it("uses a vanilla parent the project doesn't have", async function () {
      const vanilla: IVanillaContentSource = {
        getGeometry: async (id) =>
          id === "geometry.zombie.v1.8" ? (cubeGeometry("geometry.zombie.v1.8") as IGeometry) : undefined,
        getTexture: async () => undefined,
        getTerrainTexturePath: async () => undefined,
        getItemTexturePath: async () => undefined,
      };

      const content = (await resolve(
        folder,
        { contentType: "model", name: "geometry.demo.zombie_hat" },
        vanilla
      )) as IResolvedModel;
      const geometry = onlyGeometry(content);

      expect(boneSummary(geometry)).to.deep.equal(["body:1", "hat:1<body"]);
      expect(geometry.texturewidth).to.equal(16);
      expect(content.sources).to.include("vanilla:geometry.zombie.v1.8");
    });

    const partialCases = [
      { name: "geometry.demo.orphan", note: "inherits bones from geometry.demo.missing, which isn't in the project" },
      { name: "geometry.demo.loop_a", note: "parent geometries loop back to geometry.demo.loop_a" },
    ];

    for (const testCase of partialCases) {
      it(`draws ${testCase.name}'s own bones and says why`, async function () {
        const content = (await resolve(folder, { contentType: "model", name: testCase.name })) as IResolvedModel;

        expect(onlyGeometry(content).bones.length).to.be.greaterThan(0);
        expect(content.notes.join(" ")).to.include(testCase.note);
      });
    }

    // Each case applies its children in order, like a chain of 1.8.0 geometries, then hides neverRender bones.
    const mergeCases: { name: string; children: object[][]; expected: string[] }[] = [
      {
        name: "adds bones the parent doesn't have",
        children: [[{ name: "hat", parent: "head" }]],
        expected: ["body:1", "head:1<body", "hat:0<head"],
      },
      {
        name: "adds a bone's own cubes to the inherited ones",
        children: [[{ name: "head", cubes: [cube([0, 0, 0], [1, 1, 1]), cube([1, 1, 1], [1, 1, 1])] }]],
        expected: ["body:1", "head:3<body"],
      },
      {
        name: "matches bone names in any case",
        children: [[{ name: "HEAD", cubes: [cube([0, 0, 0], [1, 1, 1])] }]],
        expected: ["body:1", "head:2<body"],
      },
      {
        name: "swaps in the child's cubes when the bone resets",
        children: [[{ name: "body", reset: true, cubes: [cube([-1, 0, -1], [2, 20, 2])] }]],
        expected: ["body:1", "head:1<body"],
      },
      {
        name: "keeps a reset bone with no cubes of its own",
        children: [[{ name: "body", reset: true }]],
        expected: ["body:0", "head:1<body"],
      },
      {
        name: "puts a bone-level inflate on inherited cubes and on own cubes without one",
        children: [
          [
            {
              name: "head",
              inflate: 0.5,
              cubes: [cube([0, 0, 0], [1, 1, 1], { inflate: 0.25 }), cube([1, 1, 1], [1, 1, 1])],
            },
          ],
        ],
        expected: ["body:1", "head:3~0.5,0.25,0.5<body"],
      },
      {
        name: "hides a neverRender bone's cubes",
        children: [[{ name: "head", neverRender: true }]],
        expected: ["body:1", "head:0<body"],
      },
      {
        name: "lets a later child show a neverRender bone again",
        children: [[{ name: "head", neverRender: true }], [{ name: "head", neverRender: false }]],
        expected: ["body:1", "head:1<body"],
      },
    ];

    for (const testCase of mergeCases) {
      it(`inheritLegacyGeometry ${testCase.name}`, function () {
        const parent = {
          texturewidth: 64,
          bones: [
            { name: "body", pivot: [0, 0, 0], cubes: [cube([-4, 0, -3], [8, 12, 6])] },
            { name: "head", parent: "body", pivot: [0, 12, 0], cubes: [cube([-4, 12, -4], [8, 10, 8])] },
          ],
        } as unknown as IGeometry;

        let combined = parent;
        for (const bones of testCase.children) {
          combined = inheritLegacyGeometry(combined, { bones } as unknown as IGeometry);
        }
        combined = applyLegacyBoneFields(combined);

        expect(boneSummary(combined)).to.deep.equal(testCase.expected);
        expect(combined.texturewidth).to.equal(64);
        expect(JSON.stringify(combined)).to.not.match(/"(reset|neverRender)"/);
        expect(parent.bones[1].cubes).to.have.length(1, "the parent isn't changed");
        expect(parent.bones[1].cubes![0].inflate).to.equal(undefined, "the parent isn't changed");
      });
    }
  });

  describe("render controller conditions", function () {
    let folder: string;

    /** A client entity or attachable that lists `controllers`, with a default and a "variant_b" look. */
    function visual(kind: "entity" | "attachable", id: string, controllers: unknown[]) {
      return {
        format_version: "1.10.0",
        [kind === "entity" ? "minecraft:client_entity" : "minecraft:attachable"]: {
          description: {
            identifier: id,
            textures: { default: "textures/entity/wisp", variant_b: "textures/entity/wisp_b" },
            geometry: { default: "geometry.wisp", variant_b: "geometry.wisp_b" },
            render_controllers: controllers,
          },
        },
      };
    }

    const variantB = "controller.render.demo.variant_b";
    const standard = "controller.render.demo.standard";

    before(function () {
      folder = makeTempFolder("conditions");
      folders.push(folder);
      writeFiles(folder, {
        "resource_packs/rp/manifest.json": manifest("resources", "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9ca0"),
        "resource_packs/rp/render_controllers/wisp.render_controllers.json": {
          format_version: "1.8.0",
          render_controllers: {
            [variantB]: { geometry: "Geometry.variant_b", textures: ["Texture.variant_b"] },
            [standard]: { geometry: "Geometry.default", textures: ["Texture.default"] },
          },
        },
        "resource_packs/rp/models/entity/wisp.geo.json": {
          format_version: "1.12.0",
          "minecraft:geometry": [cubeGeometry("geometry.wisp"), cubeGeometry("geometry.wisp_b")],
        },
        "resource_packs/rp/textures/entity/wisp.png": solidPng(8, 8, GREEN),
        "resource_packs/rp/textures/entity/wisp_b.png": solidPng(8, 8, BLUE),
        "resource_packs/rp/entity/false_first.entity.json": visual("entity", "demo:false_first", [
          { [variantB]: "query.variant == 1" },
          standard,
        ]),
        "resource_packs/rp/entity/true_first.entity.json": visual("entity", "demo:true_first", [
          { [variantB]: "query.variant == 0" },
          standard,
        ]),
        "resource_packs/rp/entity/malformed.entity.json": visual("entity", "demo:malformed", [
          { [variantB]: "query.variant ==" },
          standard,
        ]),
        "resource_packs/rp/entity/unsupported.entity.json": visual("entity", "demo:unsupported", [
          { [variantB]: "math.random(0, 1) > 0.5" },
          standard,
        ]),
        "resource_packs/rp/entity/all_off.entity.json": visual("entity", "demo:all_off", [
          { [variantB]: "query.is_baby" },
        ]),
        "resource_packs/rp/attachables/charm.json": visual("attachable", "demo:charm", [
          { [variantB]: "query.variant == 1" },
          standard,
        ]),
      });
    });

    const cases: { request: IProjectContentRequest; geometry: string; texture: string; note?: string }[] = [
      { request: { contentType: "entity", name: "demo:false_first" }, geometry: "geometry.wisp", texture: "wisp.png" },
      {
        request: { contentType: "entity", name: "demo:true_first" },
        geometry: "geometry.wisp_b",
        texture: "wisp_b.png",
      },
      {
        request: { contentType: "entity", name: "demo:malformed" },
        geometry: "geometry.wisp",
        texture: "wisp.png",
        note: "condition (query.variant ==) can't be evaluated",
      },
      {
        request: { contentType: "entity", name: "demo:unsupported" },
        geometry: "geometry.wisp",
        texture: "wisp.png",
        note: "condition (math.random(0, 1) > 0.5) can't be evaluated",
      },
      { request: { contentType: "entity", name: "demo:all_off" }, geometry: "geometry.wisp", texture: "wisp.png" },
      { request: { contentType: "attachable", name: "demo:charm" }, geometry: "geometry.wisp", texture: "wisp.png" },
    ];

    /** A resource pack with the wisp geometries and textures and the given render controllers. */
    function wispPack(name: string, controllers: object) {
      return {
        [`resource_packs/${name}/render_controllers/wisp.render_controllers.json`]: {
          format_version: "1.8.0",
          render_controllers: controllers,
        },
        [`resource_packs/${name}/models/entity/wisp.geo.json`]: {
          format_version: "1.12.0",
          "minecraft:geometry": [cubeGeometry("geometry.wisp"), cubeGeometry("geometry.wisp_b")],
        },
        [`resource_packs/${name}/textures/entity/wisp.png`]: solidPng(8, 8, GREEN),
        [`resource_packs/${name}/textures/entity/wisp_b.png`]: solidPng(8, 8, BLUE),
      };
    }

    it("uses the render controller from the entity's own pack when two packs define it", async function () {
      const packs = makeTempFolder("controller-packs");
      folders.push(packs);
      const shared = "controller.render.demo.shared";
      writeFiles(packs, {
        // The shorter path, which path order alone would pick, draws the default look.
        ...wispPack("rp", { [shared]: { geometry: "Geometry.default", textures: ["Texture.default"] } }),
        ...wispPack("rp_copy", { [shared]: { geometry: "Geometry.variant_b", textures: ["Texture.variant_b"] } }),
        "resource_packs/rp_copy/entity/copied.entity.json": visual("entity", "demo:copied", [shared]),
      });

      const content = (await resolve(packs, { contentType: "entity", name: "demo:copied" })) as IResolvedModel;

      expect(content.geometryId).to.equal("geometry.wisp_b");
    });

    it("gives a model the texture its entity's render controller draws it with", async function () {
      const skins = makeTempFolder("controller-skin");
      folders.push(skins);
      const altSkin = "controller.render.demo.alt_skin";
      writeFiles(skins, {
        ...wispPack("rp", { [altSkin]: { geometry: "Geometry.default", textures: ["Texture.variant_b"] } }),
        "resource_packs/rp/entity/alt.entity.json": visual("entity", "demo:alt", [altSkin]),
      });

      const content = (await resolve(skins, { contentType: "model", name: "geometry.wisp" })) as IResolvedModel;

      expect(content.texture?.source).to.equal("resource_packs/rp/textures/entity/wisp_b.png");
    });

    for (const testCase of cases) {
      it(`picks ${testCase.geometry} for ${testCase.request.name}`, async function () {
        const content = (await resolve(folder, testCase.request)) as IResolvedModel;

        expect(content.geometryId).to.equal(testCase.geometry);
        expect(content.texture?.source).to.equal(`resource_packs/rp/textures/entity/${testCase.texture}`);
        if (testCase.note) {
          expect(content.notes.join(" ")).to.include(testCase.note);
        } else {
          expect(content.notes.join(" ")).to.not.include("can't be evaluated");
        }
      });
    }
  });

  describe("resource pack links", function () {
    let folder: string;
    const linkedUuid = "8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9cadb0";

    function packManifest(type: "data" | "resources", uuid: string, dependencies: string[] = []) {
      return {
        ...manifest(type, uuid),
        dependencies: dependencies.map((dependency) => ({ uuid: dependency, version: [1, 0, 0] })),
      };
    }

    /** A resource pack that defines the "gem" icon and the "stone_x" block texture in `color`. */
    function resourcePack(name: string, uuid: string, color: number[]) {
      return {
        [`resource_packs/${name}/manifest.json`]: packManifest("resources", uuid),
        [`resource_packs/${name}/textures/item_texture.json`]: {
          texture_name: "atlas.items",
          texture_data: { gem: { textures: "textures/items/gem" } },
        },
        [`resource_packs/${name}/textures/terrain_texture.json`]: {
          texture_name: "atlas.terrain",
          texture_data: { stone_x: { textures: "textures/blocks/stone_x" } },
        },
        [`resource_packs/${name}/textures/items/gem.png`]: solidPng(8, 8, color),
        [`resource_packs/${name}/textures/blocks/stone_x.png`]: solidPng(8, 8, color),
      };
    }

    before(function () {
      folder = makeTempFolder("packs");
      folders.push(folder);
      writeFiles(folder, {
        // The behavior pack depends on the pack with the longer name, which path order alone wouldn't pick.
        "behavior_packs/bp/manifest.json": packManifest("data", "9c0d1e2f-3a4b-4c5d-8e6f-7a8b9cadbec0", [linkedUuid]),
        "behavior_packs/bp/items/gem.json": item("demo:gem", { "minecraft:icon": "gem" }),
        "behavior_packs/bp/blocks/stone_x.json": block("demo:stone_x", {
          "minecraft:material_instances": { "*": { texture: "stone_x" } },
        }),
        "behavior_packs/unlinked/manifest.json": packManifest("data", "0d1e2f3a-4b5c-4d6e-9f7a-8b9cadbecfd0"),
        "behavior_packs/unlinked/items/other_gem.json": item("demo:other_gem", { "minecraft:icon": "gem" }),
        "behavior_packs/bp/items/plain_gem.json": item("demo:plain_gem", { "minecraft:icon": "plain" }),
        "behavior_packs/bp/blocks/borrowed.json": block("demo:borrowed", {
          "minecraft:material_instances": { "*": { texture: "borrowed" } },
        }),
        // Both resource packs define this geometry, with different sizes.
        "behavior_packs/bp/blocks/shaped.json": block("demo:shaped", {
          "minecraft:geometry": "geometry.shared_shape",
          "minecraft:material_instances": { "*": { texture: "stone_x" } },
        }),
        "resource_packs/rp/models/blocks/shape.geo.json": {
          format_version: "1.12.0",
          "minecraft:geometry": [cubeGeometry("geometry.shared_shape")],
        },
        "resource_packs/rp_longer_name/models/blocks/shape.geo.json": {
          format_version: "1.12.0",
          "minecraft:geometry": [
            {
              description: { identifier: "geometry.shared_shape", texture_width: 16, texture_height: 16 },
              bones: [{ name: "body", pivot: [0, 0, 0], cubes: [{ origin: [0, 0, 0], size: [4, 4, 4], uv: [0, 0] }] }],
            },
          ],
        },
        ...resourcePack("rp", "1e2f3a4b-5c6d-4e7f-8a9b-cadbecfd0ae0", RED),
        ...resourcePack("rp_longer_name", linkedUuid, BLUE),
        // Only the unlinked pack defines "plain", and only it has the file the linked pack's "borrowed" names.
        "resource_packs/rp/textures/item_texture.json": {
          texture_name: "atlas.items",
          texture_data: { gem: { textures: "textures/items/gem" }, plain: { textures: "textures/items/plain" } },
        },
        "resource_packs/rp/textures/items/plain.png": solidPng(8, 8, RED),
        "resource_packs/rp_longer_name/textures/terrain_texture.json": {
          texture_name: "atlas.terrain",
          texture_data: {
            stone_x: { textures: "textures/blocks/stone_x" },
            borrowed: { textures: "textures/blocks/borrowed" },
          },
        },
        "resource_packs/rp/textures/blocks/borrowed.png": solidPng(8, 8, RED),
      });
    });

    it("uses the version of a dependency the manifest names when the project has two", async function () {
      const versions = makeTempFolder("pack-versions");
      folders.push(versions);
      const versioned = (name: string, version: number[], color: number[]) => {
        const packManifestFile = packManifest("resources", linkedUuid);
        packManifestFile.header.version = version;
        return { ...resourcePack(name, linkedUuid, color), [`resource_packs/${name}/manifest.json`]: packManifestFile };
      };
      const dependent = packManifest("data", "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d", [linkedUuid]);
      dependent.dependencies[0].version = [2, 0, 0];
      writeFiles(versions, {
        "behavior_packs/bp/manifest.json": dependent,
        "behavior_packs/bp/items/gem.json": item("demo:gem", { "minecraft:icon": "gem" }),
        // The older version has the shorter path, which path order alone would pick.
        ...versioned("rp", [1, 0, 0], RED),
        ...versioned("rp_version_two", [2, 0, 0], GREEN),
      });

      const content = (await resolve(versions, { contentType: "item", name: "demo:gem" })) as IResolvedImage;

      expect(pixelAt(content.png, content.width / 2, content.height / 2)).to.deep.equal(GREEN);
    });

    it("draws an item icon from the resource pack its behavior pack depends on", async function () {
      const content = (await resolve(folder, { contentType: "item", name: "demo:gem" })) as IResolvedImage;

      expect(pixelAt(content.png, content.width / 2, content.height / 2)).to.deep.equal(BLUE);
      expect(content.sources).to.include.members([
        "resource_packs/rp_longer_name/textures/item_texture.json",
        "resource_packs/rp_longer_name/textures/items/gem.png",
      ]);
      expect(content.notes.join(" ")).to.not.include("Several resource packs");
    });

    it("draws a block from the resource pack its behavior pack depends on", async function () {
      const content = (await resolve(folder, { contentType: "block", name: "demo:stone_x" })) as IResolvedModel;

      expect(pixelAt(content.texture!.data, 5, 5)).to.deep.equal(BLUE);
      expect(content.sources).to.include.members([
        "resource_packs/rp_longer_name/textures/terrain_texture.json",
        "resource_packs/rp_longer_name/textures/blocks/stone_x.png",
      ]);
    });

    it("draws a block's custom geometry from the resource pack its behavior pack depends on", async function () {
      const content = (await resolve(folder, { contentType: "block", name: "demo:shaped" })) as IResolvedModel;
      const geometry = JSON.parse(content.geometryJson)["minecraft:geometry"][0];

      expect(geometry.bones[0].cubes[0].size).to.deep.equal([4, 4, 4]);
      expect(content.sources).to.include(
        "resource_packs/rp_longer_name/models/blocks/shape.geo.json (geometry.shared_shape)"
      );
    });

    it("says so when the linked resource pack doesn't define a key", async function () {
      const content = (await resolve(folder, { contentType: "item", name: "demo:plain_gem" })) as IResolvedImage;

      expect(content.notes.join(" ")).to.include(
        "The resource packs that behavior_packs/bp/items/plain_gem.json's pack depends on don't define icon \"plain\", " +
          "so resource_packs/rp/textures/item_texture.json from another pack was used."
      );
    });

    it("says so when a texture file isn't in the pack whose catalog names it", async function () {
      const content = (await resolve(folder, { contentType: "block", name: "demo:borrowed" })) as IResolvedModel;

      expect(content.notes.join(" ")).to.include(
        "textures/blocks/borrowed isn't in the resource pack of resource_packs/rp_longer_name/textures/terrain_texture.json, " +
          "so resource_packs/rp/textures/blocks/borrowed.png from another pack was used."
      );
    });

    it("says which pack it used when nothing links the behavior pack to one", async function () {
      const content = (await resolve(folder, { contentType: "item", name: "demo:other_gem" })) as IResolvedImage;
      const notes = content.notes.join(" ");

      expect(notes).to.include('Several resource packs define icon "gem"');
      expect(notes).to.include("resource_packs/rp/textures/item_texture.json");
      expect(notes).to.include("resource_packs/rp_longer_name/textures/item_texture.json");
      expect(notes).to.include("Used resource_packs/rp/textures/item_texture.json");
      expect(pixelAt(content.png, content.width / 2, content.height / 2)).to.deep.equal(
        RED,
        "the texture matches the catalog it names"
      );
    });
  });

  describe("texture size limits", function () {
    let folder: string;
    const faceNames = ["north", "east", "south", "west", "up", "down"];

    /** Only a PNG signature and IHDR chunk: a tiny file that claims a `width`×`height` image. */
    function pngHeader(width: number, height: number): Buffer {
      const header = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
      header.writeUInt32BE(13, 8);
      header.write("IHDR", 12, "ascii");
      header.writeUInt32BE(width, 16);
      header.writeUInt32BE(height, 20);
      header.set([8, 6, 0, 0, 0], 24);
      return header;
    }

    /** Only a true-color TGA header that claims a `width`×`height` image. */
    function tgaHeader(width: number, height: number): Buffer {
      return Buffer.from([
        0,
        0,
        2,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        width & 255,
        width >> 8,
        height & 255,
        height >> 8,
        32,
        8,
      ]);
    }

    /** Only a JPEG start-of-image and start-of-frame segment that claim a `width`×`height` image. */
    function jpegHeader(width: number, height: number): Buffer {
      return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3]);
    }

    before(function () {
      folder = makeTempFolder("sizes");
      folders.push(folder);
      const faceColors = [RED, GREEN, BLUE, YELLOW, SLOT_GRAY, [90, 40, 160, 255]];
      writeFiles(folder, {
        "behavior_packs/bp/manifest.json": manifest("data", "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a80"),
        "resource_packs/rp/manifest.json": manifest("resources", "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b90"),
        "behavior_packs/bp/items/huge_gem.json": item("demo:huge_gem", { "minecraft:icon": "huge_gem" }),
        "behavior_packs/bp/items/big_gem.json": item("demo:big_gem", { "minecraft:icon": "big_gem" }),
        // Six faces that are each fine on their own, to check that the atlas stays small.
        "behavior_packs/bp/blocks/big_faces.json": block("demo:big_faces", {
          "minecraft:material_instances": Object.fromEntries(
            faceNames.map((face) => [face, { texture: `big_${face}` }])
          ),
        }),
        "resource_packs/rp/textures/item_texture.json": {
          texture_name: "atlas.items",
          texture_data: {
            huge_gem: { textures: "textures/items/huge_gem" },
            big_gem: { textures: "textures/items/big_gem" },
          },
        },
        "resource_packs/rp/textures/terrain_texture.json": {
          texture_name: "atlas.terrain",
          texture_data: {
            ...Object.fromEntries(
              faceNames.map((face) => [`big_${face}`, { textures: `textures/blocks/big_${face}` }])
            ),
          },
        },
        "resource_packs/rp/textures/items/huge_gem.png": pngHeader(20000, 20000),
        "resource_packs/rp/textures/items/big_gem.png": solidPng(1024, 1024, RED),
        ...Object.fromEntries(
          faceNames.map((face, i) => [
            `resource_packs/rp/textures/blocks/big_${face}.png`,
            solidPng(1100, 1100, faceColors[i]),
          ])
        ),
        "resource_packs/rp/models/entity/huge_mob.geo.json": {
          format_version: "1.12.0",
          "minecraft:geometry": [cubeGeometry("geometry.huge_mob")],
        },
        "resource_packs/rp/textures/entity/huge_mob.png": pngHeader(20000, 20000),
        "resource_packs/rp/entity/huge_mob.entity.json": {
          format_version: "1.10.0",
          "minecraft:client_entity": {
            description: {
              identifier: "demo:huge_mob",
              textures: { default: "textures/entity/huge_mob" },
              geometry: { default: "geometry.huge_mob" },
            },
          },
        },
      });
    });

    const sizeCases = [
      { name: "a 4096×4096 PNG", data: () => pngHeader(4096, 4096), problem: undefined },
      { name: "a 512×16384 animation strip", data: () => pngHeader(512, 16384), problem: undefined },
      { name: "a 4097×4096 PNG", data: () => pngHeader(4097, 4096), problem: "4097×4096 pixels" },
      { name: "a 1×16385 PNG", data: () => pngHeader(1, 16385), problem: "1×16385 pixels" },
      { name: "a 20000×20000 TGA", data: () => tgaHeader(20000, 20000), problem: "20000×20000 pixels" },
      { name: "a 20000×20000 JPEG", data: () => jpegHeader(20000, 20000), problem: "20000×20000 pixels" },
      { name: "a 65 MB file", data: () => Buffer.alloc(65 * 1024 * 1024), problem: "65 MB" },
    ];

    for (const testCase of sizeCases) {
      it(`${testCase.problem ? "refuses" : "accepts"} ${testCase.name} from its header alone`, function () {
        const check = () => ProjectContentRenderer.checkTextureSize(testCase.data(), "textures/test.png");

        if (testCase.problem) {
          expect(check).to.throw(ProjectContentRenderError, testCase.problem);
        } else {
          expect(check).to.not.throw();
        }
      });
    }

    // An item icon is decoded here; an entity's texture is served to the browser.
    const contentCases: IProjectContentRequest[] = [
      { contentType: "item", name: "demo:huge_gem" },
      { contentType: "entity", name: "demo:huge_mob" },
    ];

    for (const request of contentCases) {
      it(`explains a texture that's too large for ${request.name} without decoding it`, async function () {
        const decodePng = ImageCodecNode.decodePng;
        const decodeTga = ImageCodec.decodeTga;
        let decodes = 0;
        ImageCodecNode.decodePng = (data) => (decodes++, decodePng.call(ImageCodecNode, data));
        ImageCodec.decodeTga = (data) => (decodes++, decodeTga.call(ImageCodec, data));

        try {
          const message = await resolveError(folder, request);

          expect(message).to.include("20000×20000 pixels");
          expect(message).to.include("Make the texture smaller");
          expect(decodes).to.equal(0);
        } finally {
          ImageCodecNode.decodePng = decodePng;
          ImageCodec.decodeTga = decodeTga;
        }
      });
    }

    it("refuses a PNG with a second or invalid header, which the size checks wouldn't describe", async function () {
      let message = "";
      try {
        await ProjectContentRenderer.decodeTexture(
          Buffer.concat([pngHeader(1, 1), pngHeader(20000, 20000).subarray(8)])
        );
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).to.include("exactly one valid IHDR header");

      // A bit depth PNG doesn't allow, which the interlace inflate limit would be computed from.
      const badDepth = pngHeader(1, 1);
      badDepth[24] = 64;
      badDepth[28] = 1;
      expect(() => ProjectContentRenderer.checkPngChunks(badDepth, "textures/odd.png")).to.throw(
        ProjectContentRenderError,
        "exactly one valid IHDR header"
      );

      // A palette longer than PNG's 256 colors, which pngjs would read entry by entry.
      const palette = Buffer.alloc(12 + 300 * 3);
      palette.writeUInt32BE(300 * 3, 0);
      palette.write("PLTE", 4, "ascii");
      expect(() =>
        ProjectContentRenderer.checkPngChunks(Buffer.concat([pngHeader(1, 1), palette]), "textures/odd.png")
      ).to.throw(ProjectContentRenderError, "at most one palette of up to 256 colors");
    });

    it("refuses an interlaced PNG whose image data inflates past what its size needs", async function () {
      const header = pngHeader(1, 1);
      header[28] = 1; // Adam7 interlacing, which pngjs inflates without a limit.
      const compressed = zlib.deflateSync(Buffer.alloc(10 * 1024 * 1024));
      const imageData = Buffer.alloc(12 + compressed.length);
      imageData.writeUInt32BE(compressed.length, 0);
      imageData.write("IDAT", 4, "ascii");
      compressed.copy(imageData, 8);

      let message = "";
      try {
        await ProjectContentRenderer.decodeTexture(Buffer.concat([header, imageData]), "textures/bomb.png");
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).to.include("holds more image data than its 1×1 size needs");
    });

    it("refuses a structure file larger than a preview reads, before reading it", async function () {
      const structureFolder = makeTempFolder("bigstructure");
      folders.push(structureFolder);
      writeFiles(structureFolder, {
        "behavior_packs/bp/manifest.json": manifest("data", "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c01"),
      });
      fs.mkdirSync(path.join(structureFolder, "behavior_packs/bp/structures"));
      // "#" usually marks an archive member, but here it's part of an ordinary file name.
      const structurePath = path.join(structureFolder, "behavior_packs/bp/structures/huge#1.mcstructure");
      fs.writeFileSync(structurePath, "");
      fs.truncateSync(structurePath, 65 * 1024 * 1024);

      const message = await resolveError(structureFolder, { contentType: "structure" });

      expect(message).to.include("huge#1.mcstructure is 65 MB, which is more than a preview reads");
    });

    it("keeps a block's atlas small when every face is large", async function () {
      const content = (await resolve(folder, { contentType: "block", name: "demo:big_faces" })) as IResolvedModel;
      const atlas = PNG.sync.read(Buffer.from(content.texture!.data));

      expect([atlas.width, atlas.height]).to.deep.equal([6 * 1024, 1024]);
      expect(content.notes).to.deep.equal([]);
    });

    it("shrinks a large item icon", async function () {
      const content = (await resolve(folder, { contentType: "item", name: "demo:big_gem" })) as IResolvedImage;

      expect([content.width, content.height]).to.deep.equal([512, 512]);
    });
  });

  describe("namespaced geometry identifiers", function () {
    it("keeps a modern namespaced identifier whole, by path and by identifier", async function () {
      const folder = makeTempFolder("namespaced");
      folders.push(folder);
      writeFiles(folder, {
        "resource_packs/rp/manifest.json": manifest("resources", "5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f"),
        "resource_packs/rp/models/blocks/icicle.geo.json": {
          format_version: "1.12.0",
          "minecraft:geometry": [cubeGeometry("minecraft:geometry.icicle_base")],
        },
      });

      const content = (await resolve(folder, {
        contentType: "model",
        name: "resource_packs/rp/models/blocks/icicle.geo.json",
      })) as IResolvedModel;

      expect(content.geometryId).to.equal("minecraft:geometry.icicle_base");
      expect(JSON.parse(content.geometryJson)["minecraft:geometry"]).to.have.length(1);

      const byId = (await resolve(folder, {
        contentType: "model",
        name: "minecraft:geometry.icicle_base",
      })) as IResolvedModel;
      expect(byId.geometryId).to.equal("minecraft:geometry.icicle_base");
    });
  });

  describe("path lookups shared with the CLI", function () {
    it("prefers an exact file name over a longer name that contains it", async function () {
      const folder = makeTempFolder("paths");
      folders.push(folder);
      writeFiles(folder, {
        "resource_packs/rp/manifest.json": manifest("resources", "3c4d5e6f-7a8b-4c9d-0e1f-2a3b4c5d6e7f"),
        "resource_packs/rp/models/entity/big_mob.geo.json": {
          format_version: "1.12.0",
          "minecraft:geometry": [cubeGeometry("geometry.big_mob")],
        },
        "resource_packs/rp/models/entity/mob.geo.json": {
          format_version: "1.12.0",
          "minecraft:geometry": [cubeGeometry("geometry.mob")],
        },
      });
      const project = await loadProject(folder);

      const cases = [
        { search: "mob.geo.json", expected: "mob.geo.json" },
        { search: "big_mob", expected: "big_mob.geo.json" },
        {
          search: path.join(folder, "resource_packs", "rp", "models", "entity", "mob.geo.json"),
          expected: "mob.geo.json",
        },
        { search: "resource_packs\\rp\\models\\entity\\mob.geo.json", expected: "mob.geo.json" },
      ];

      for (const testCase of cases) {
        const found = ProjectContentRenderer.findGeometryItemByPath(project, testCase.search);
        expect(path.basename(found?.projectPath ?? ""), testCase.search).to.equal(testCase.expected);
      }
    });

    it("builds the same viewer URLs the CLI commands used", function () {
      expect(ProjectContentRenderer.modelViewerUrl("/temp/geometry.json", "/temp/texture.png", false)).to.equal(
        "/?mode=modelviewer&geometry=%2Ftemp%2Fgeometry.json&texture=%2Ftemp%2Ftexture.png&skipVanilla=true"
      );
      expect(ProjectContentRenderer.structureViewerUrl("/temp/structure.mcstructure", true)).to.equal(
        "/?mode=structureviewer&structure=%2Ftemp%2Fstructure.mcstructure&hideChrome=true&skipVanilla=false&contentRoot=https%3A%2F%2Fmctools.dev%2F"
      );
    });
  });

  describe("render()", function () {
    it("serves the model as temporary content and removes it afterwards", async function () {
      const content = await resolve(fixture, { contentType: "entity", name: "demo:goblin" });
      const fake = fakeSession();
      const presentation = MinecraftMcpServer.parseRenderProjectContentArgs({
        projectPath: fixture,
        contentType: "entity",
      }).presentation;

      const image = await ProjectContentRenderer.render(content, fake.session, {
        presentation,
        width: 300,
        height: 300,
      });

      expect(image.length).to.be.greaterThan(0);
      expect(fake.calls).to.have.length(1);
      expect(fake.calls[0].url).to.match(
        /^\/\?mode=modelviewer&geometry=%2Ftemp%2Frender-[a-z0-9-]+\.geo\.json&texture=/
      );
      expect(fake.calls[0].url).to.include("&skipVanilla=true");
      expect(fake.calls[0].served).to.have.length(2);
      expect(fake.calls[0].options).to.include({ width: 300, height: 300 });
      expect(fake.served.size).to.equal(0);
    });

    it("draws structures in the structure viewer with vanilla block textures", async function () {
      const content = await resolve(fixture, { contentType: "structure", name: "tower" });
      const fake = fakeSession();
      const presentation = MinecraftMcpServer.parseRenderProjectContentArgs({
        projectPath: fixture,
        contentType: "structure",
      }).presentation;

      await ProjectContentRenderer.render(content, fake.session, { presentation, width: 256, height: 256 });

      expect(fake.calls[0].url).to.match(/^\/\?mode=structureviewer&structure=%2Ftemp%2Frender-.+&skipVanilla=false/);
    });

    it("leaves another preview's temporary content in place when a design preview finishes", async function () {
      const server = createServer();
      const served = new Map<string, unknown>([["/temp/render-other.geo.json", "{}"]]);
      server._env = {};
      server._serverManager = { features: 0 };
      server._ensureLocalHttpServer = async () => ({
        registerTempContent: (url: string, content: unknown) => served.set(url, content),
        unregisterTempContent: (url: string) => served.delete(url),
        clearTempContent: () => served.clear(),
      });
      server._ensurePreviewRenderer = async () => ({
        renderModelFast: async () => ({ imageData: solidPng(4, 4, BLUE) }),
      });

      const result = await server._renderStructurePreview(new Uint8Array([1]), undefined);

      expect(result.imageData).to.not.equal(undefined);
      expect([...served.keys()]).to.deep.equal(["/temp/render-other.geo.json"]);
    });
  });

  describe("renderProjectContent tool", function () {
    const argumentCases: { args: object; expected: string }[] = [
      { args: {}, expected: "projectPath is required" },
      { args: { projectPath: 5 }, expected: "projectPath must be a string" },
      { args: { projectPath: "x", contentType: "mob" }, expected: "contentType must be one of: entity, attachable" },
      { args: { projectPath: "x", contentType: "entity", view: "top" }, expected: "view must be one of" },
      {
        args: { projectPath: "x", contentType: "entity", view: "front", allViews: true },
        expected: "either view or allViews",
      },
      {
        args: { projectPath: "x", contentType: "entity", allViews: "yes" },
        expected: "allViews must be true or false",
      },
      { args: { projectPath: "x", contentType: "entity", size: 300.5 }, expected: "size must be a whole number" },
      { args: { projectPath: "x", contentType: "entity", save: "no" }, expected: "save must be true or false" },
      // path.normalize would turn this into "b", so the check has to read the raw text.
      { args: { projectPath: "a/../b", contentType: "entity" }, expected: "directory traversal sequences" },
      ...(process.platform === "win32"
        ? []
        : [{ args: { projectPath: "a\\b", contentType: "entity" }, expected: "can't contain a backslash" }]),
    ];

    for (const testCase of argumentCases) {
      it(`rejects ${JSON.stringify(testCase.args)}`, async function () {
        const result = await createServer()._renderProjectContentOp(testCase.args);

        expect(result.isError).to.equal(true);
        expect(textOf(result)).to.include(testCase.expected);
      });
    }

    it("fills in defaults and resolves a relative projectPath from the working folder", function () {
      const parsed = MinecraftMcpServer.parseRenderProjectContentArgs(
        { projectPath: "my_addon", contentType: "entity", allViews: true },
        "/work"
      );

      expect(parsed.projectPath).to.equal(path.resolve("/work", "my_addon"));
      expect(parsed.size).to.equal(512);
      expect(parsed.presentation.allViews).to.equal(true);
      expect(
        MinecraftMcpServer.parseRenderProjectContentArgs({ projectPath: "/p", contentType: "block" }).size
      ).to.equal(768);
    });

    it("reports a missing project folder", async function () {
      const result = await createServer()._renderProjectContentOp({
        projectPath: path.join(fixture, "missing"),
        contentType: "entity",
      });

      expect(textOf(result)).to.include("Project folder not found");
    });

    it("won't scan a folder that isn't Minecraft content", async function () {
      const folder = makeTempFolder("notes");
      folders.push(folder);
      writeFiles(folder, { "notes.txt": "hello" });

      const result = await createServer()._renderProjectContentOp({ projectPath: folder, contentType: "entity" });

      expect(result.isError).to.equal(true);
      expect(textOf(result)).to.include("doesn't look like a Minecraft project");
    });

    it("returns an item icon and saves it under .mct/previews", async function () {
      const server = createServer();
      server._workingFolder = path.dirname(fixture);

      const result = await server._renderProjectContentOp({
        projectPath: path.basename(fixture),
        contentType: "item",
        name: "demo:ruby",
      });

      expect(result.isError).to.not.equal(true);
      expect(result.content[0]).to.include({ type: "image", mimeType: "image/png" });
      expect(textOf(result)).to.include("Rendered the inventory icon of item demo:ruby (256x256).");
      expect(textOf(result)).to.include("  - resource_packs/rp/textures/items/ruby.png");
      expect(result.structuredContent.previewImagePath).to.include(
        path.join(".mct", "previews", "render-item-demo_ruby-")
      );
      expect(fs.existsSync(result.structuredContent.previewImagePath)).to.equal(true);
    });

    /** A copy of the fixture project and an empty folder outside it, for link tests. */
    function projectAndOutsideFolder(name: string) {
      const project = makeTempFolder(name);
      const outside = makeTempFolder(name + "-outside");
      folders.push(project, outside);
      fs.cpSync(fixture, project, { recursive: true });
      fs.rmSync(path.join(project, ".mct"), { recursive: true, force: true });
      return { project, outside };
    }

    it("doesn't read files through a link inside the project", async function () {
      const { project, outside } = projectAndOutsideFolder("linkread");
      fs.writeFileSync(path.join(outside, "secret.png"), solidPng(16, 16, RED));
      // A junction on Windows, which doesn't need administrator rights.
      fs.symlinkSync(outside, path.join(project, "resource_packs/rp/textures/linked"), "junction");

      const result = await createServer()._renderProjectContentOp({
        projectPath: project,
        contentType: "entity",
        name: "goblin",
        texturePath: "resource_packs/rp/textures/linked/secret.png",
      });

      expect(result.isError).to.equal(true);
      expect(textOf(result)).to.include("isn't an image file in the project");
      expect(textOf(result)).to.include("Symbolic links in the project were skipped");
    });

    it("doesn't save a preview through a linked .mct folder", async function () {
      const { project, outside } = projectAndOutsideFolder("linkwrite");
      fs.symlinkSync(outside, path.join(project, ".mct"), "junction");

      const result = await createServer()._renderProjectContentOp({
        projectPath: project,
        contentType: "item",
        name: "ruby",
      });

      expect(result.isError).to.not.equal(true);
      expect(result.structuredContent.previewImagePath).to.equal(undefined);
      expect(textOf(result)).to.include("Couldn't save a copy under .mct/previews");
      expect(fs.readdirSync(outside)).to.deep.equal([]);
    });

    it("doesn't open archives in the project, and says so", async function () {
      const { project } = projectAndOutsideFolder("archive");
      fs.writeFileSync(path.join(project, "behavior_packs/backup.mcpack"), zlib.deflateRawSync(Buffer.alloc(1024)));

      const result = await createServer()._renderProjectContentOp({
        projectPath: project,
        contentType: "item",
        name: "ruby",
      });

      expect(result.isError).to.not.equal(true);
      expect(textOf(result)).to.include("Archives in the project");
    });

    it("refuses a backslash a relative projectPath gets from the working folder", function () {
      if (process.platform === "win32") {
        this.skip();
      }

      expect(() =>
        MinecraftMcpServer.parseRenderProjectContentArgs({ projectPath: ".", contentType: "entity" }, "/work/a\\b")
      ).to.throw(ProjectContentRenderError, "can't contain a backslash");
    });

    it("doesn't change the features of the `mct serve` server hosting it", async function () {
      const { server } = serverWithBrowser();
      server._hostedServerManager = true;
      server._serverManager.features = ServerManagerFeatures.basicWebServices;

      const result = await server._renderProjectContentOp({ projectPath: fixture, contentType: "entity" });

      expect(textOf(result)).to.include("runs with limited features");
      expect(server._serverManager.features).to.equal(ServerManagerFeatures.basicWebServices);
    });

    it("lets a call cancelled while waiting for a turn leave the queue", async function () {
      const server = createServer();
      server._renderJobs = 3;
      const controller = new AbortController();

      const waiting = server._renderProjectContentOp(
        { projectPath: fixture, contentType: "item", name: "ruby" },
        { signal: controller.signal }
      );
      controller.abort();

      expect(textOf(await waiting)).to.include("The preview was cancelled");
      expect(server._renderJobQueue).to.have.length(0);
    });

    it("stops a preview whose request was cancelled before saving anything", async function () {
      const { project } = projectAndOutsideFolder("cancelled");
      const controller = new AbortController();
      controller.abort();

      const result = await createServer()._renderProjectContentOp(
        { projectPath: project, contentType: "item", name: "ruby" },
        { signal: controller.signal }
      );

      expect(textOf(result)).to.include("The preview was cancelled");
      expect(fs.existsSync(path.join(project, ".mct"))).to.equal(false);
    });

    it("saves previews of the same content that finish at the same time under different names", function () {
      const folder = makeTempFolder("saved");
      folders.push(folder);

      const first = MinecraftMcpServer.savePreviewImage(
        folder,
        "render-entity",
        "demo:goblin",
        solidPng(2, 2, RED),
        1000
      );
      const second = MinecraftMcpServer.savePreviewImage(
        folder,
        "render-entity",
        "demo:goblin",
        solidPng(2, 2, BLUE),
        1000
      );

      expect(first).to.not.equal(second);
      expect(path.basename(first)).to.match(/^render-entity-demo_goblin-1000-[0-9a-f]{8}\.png$/);
      expect(pixelAt(fs.readFileSync(first), 0, 0)).to.deep.equal(RED);
      expect(pixelAt(fs.readFileSync(second), 0, 0)).to.deep.equal(BLUE);
    });

    /**
     * A server whose local web server and headless browser are fakes. `renderer` overrides the
     * fake browser's methods; every browser the server creates is recorded in `browsers`.
     */
    function serverWithBrowser(renderer: object = {}) {
      const server = createServer();
      const fake = fakeSession();
      const browsers: { closed: number }[] = [];
      server._env = {};
      server._serverManager = {
        features: 0,
        ensureHttpServer: async () => ({
          ...fake.session.httpServer,
          isListening: true,
          port: 6200,
          localUrl: "http://127.0.0.1:6200",
        }),
      };
      server._createPreviewRenderer = () => {
        const browser = {
          closed: 0,
          initialize: async () => true,
          isBrowserReady: () => browser.closed === 0,
          warmUp: async () => true,
          close: async () => {
            browser.closed++;
          },
          renderModel: fake.session.renderer.renderModel,
          ...renderer,
        };
        browsers.push(browser);
        return browser;
      };
      return { server, fake, browsers };
    }

    it("renders a model with the headless browser", async function () {
      const { server, fake } = serverWithBrowser();

      const result = await server._renderProjectContentOp({
        projectPath: fixture,
        contentType: "entity",
        name: "goblin",
        allViews: true,
      });

      expect(result.isError).to.not.equal(true);
      expect(textOf(result)).to.include(
        "Rendered entity demo:goblin (three-quarter, front, side, and back views, 512x512 each)."
      );
      expect(textOf(result)).to.include('"goblin" matched demo:goblin.');
      expect(fake.calls[0].options.presentation?.allViews).to.equal(true);
      expect(fake.served.size).to.equal(0);
      expect(result.structuredContent.sources).to.include("resource_packs/rp/entity/goblin.entity.json");
    });

    it("returns the renderer's error when it draws nothing", async function () {
      const { server } = serverWithBrowser({
        renderModel: async () => ({ imageData: undefined, error: "Canvas not found within 30000ms" }),
      });

      const result = await server._renderProjectContentOp({ projectPath: fixture, contentType: "block", name: "lamp" });

      expect(result.isError).to.equal(true);
      expect(textOf(result)).to.include(
        "The headless browser couldn't draw demo:lamp: Canvas not found within 30000ms"
      );
    });

    it("reports a local web server that can't listen", async function () {
      const server = createServer();
      server._env = {};
      server._serverManager = {
        features: 0,
        ensureHttpServer: async () => {
          const cause = Object.assign(new Error("listen EPERM: operation not permitted 127.0.0.1:6200"), {
            code: "EPERM",
          });
          throw new HttpServerListenError("EPERM", "127.0.0.1", 6200, "HTTP", cause);
        },
      };

      const result = await server._renderProjectContentOp({ projectPath: fixture, contentType: "block", name: "lamp" });

      expect(result.isError).to.equal(true);
      expect(textOf(result)).to.include("couldn't start the local HTTP server that previews use");
      expect(textOf(result)).to.include("EPERM");
      expect(textOf(result)).to.include("sandbox");
    });

    it("explains a browser that won't start", async function () {
      const { server } = serverWithBrowser({ initialize: async () => false });

      const result = await server._renderProjectContentOp({ projectPath: fixture, contentType: "entity" });

      expect(result.isError).to.equal(true);
      expect(textOf(result)).to.include(
        "Couldn't start a headless browser to draw the preview (no browser could start)"
      );
      expect(textOf(result)).to.include("npx playwright install chromium");
    });

    it("gives up on a browser that never finishes starting, and tries again next time", async function () {
      const { server, browsers } = serverWithBrowser({ warmUp: () => new Promise<boolean>(() => {}) });
      server._browserStartTimeoutMs = 50;

      const first = await server._renderProjectContentOp({ projectPath: fixture, contentType: "entity" });
      const second = await server._renderProjectContentOp({ projectPath: fixture, contentType: "entity" });

      expect(textOf(first)).to.include("it didn't start within 0 seconds");
      expect(second.isError).to.equal(true);
      expect(browsers.map((browser) => browser.closed)).to.deep.equal([1, 1]);
    });

    it("starts one browser for concurrent previews and reuses it", async function () {
      const { server, browsers } = serverWithBrowser();

      const results = await Promise.all([
        server._renderProjectContentOp({ projectPath: fixture, contentType: "entity" }),
        server._renderProjectContentOp({ projectPath: fixture, contentType: "block", name: "lamp" }),
      ]);
      await server._renderProjectContentOp({ projectPath: fixture, contentType: "attachable" });

      expect(results.map((result: any) => result.isError)).to.deep.equal([undefined, undefined]);
      expect(browsers).to.have.length(1);
    });

    it("leaves the design tools' cached browser alone", async function () {
      const { server } = serverWithBrowser();
      const designBrowser = { close: async () => expect.fail("the design tools' browser was closed") };
      server._cachedRenderer = designBrowser;

      await server._renderProjectContentOp({ projectPath: fixture, contentType: "entity" });

      expect(server._cachedRenderer).to.equal(designBrowser);
    });

    it("stops a render that takes too long, then starts a fresh browser, with no unhandled rejection", async function () {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);

      try {
        let slow = true;
        const { server, browsers } = serverWithBrowser({
          renderModel: async () => {
            if (slow) {
              slow = false;
              await new Promise((resolve) => setTimeout(resolve, 150));
              throw new Error("Target page, context or browser has been closed");
            }
            return { imageData: solidPng(8, 8, BLUE) };
          },
        });
        server._renderTimeoutMs = 30;

        const timedOut = await server._renderProjectContentOp({ projectPath: fixture, contentType: "entity" });
        expect(textOf(timedOut)).to.include("took longer than 0 seconds, so it was stopped");
        expect(browsers[0].closed, "closed as soon as its render ran out of time").to.equal(1);

        await new Promise((resolve) => setTimeout(resolve, 300));
        const next = await server._renderProjectContentOp({ projectPath: fixture, contentType: "entity" });

        expect(next.isError).to.not.equal(true);
        expect(browsers.map((browser) => browser.closed)).to.deep.equal([1, 0]);
        expect(unhandled).to.deep.equal([]);
      } finally {
        process.removeListener("unhandledRejection", onUnhandled);
      }
    });

    it("closes its browser when the MCP server shuts down", async function () {
      const { server, browsers } = serverWithBrowser();

      await server._renderProjectContentOp({ projectPath: fixture, contentType: "entity" });
      server._serverManager.stopWebServer = async () => {};
      await server.cleanup();

      expect(browsers[0].closed).to.equal(1);
    });
  });

  describe("tool metadata", function () {
    async function listTools() {
      const server = new MinecraftMcpServer() as unknown as { _server: McpServer; _configureTools(): Promise<void> };
      await server._configureTools();

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "render-test", version: "1.0.0" });
      await Promise.all([server._server.connect(serverTransport), client.connect(clientTransport)]);

      try {
        return (await client.listTools()).tools;
      } finally {
        await client.close();
      }
    }

    it("lists renderProjectContent with its arguments", async function () {
      const tool = (await listTools()).find((candidate) => candidate.name === "renderProjectContent");

      expect(tool?.description).to.include("Works on Windows, macOS, and Linux");
      expect(Object.keys(tool?.inputSchema.properties ?? {})).to.deep.equal([
        "projectPath",
        "contentType",
        "name",
        "texturePath",
        "view",
        "allViews",
        "size",
        "save",
      ]);
      expect(tool?.inputSchema.required).to.deep.equal(["projectPath", "contentType"]);
      // It removes its own older previews, so it isn't additive-only.
      expect(tool?.annotations?.destructiveHint).to.equal(true);
    });

    it("says the Minecraft session tools need Bedrock Dedicated Server on Windows or Linux", async function () {
      const tools = await listTools();
      const sessionTools = [
        "createMinecraftSessionWithContent",
        "runCommandInMinecraft",
        "runActionSetInMinecraft",
        "moveSessionPlayerToLocation",
        "listMinecraftSessions",
        "connectToMinecraftSession",
      ];

      for (const name of sessionTools) {
        const description = tools.find((tool) => tool.name === name)?.description ?? "";
        expect(description, name).to.include("Windows or Linux");
      }

      for (const name of ["createMinecraftSessionWithContent", "runCommandInMinecraft", "createMinecraftContent"]) {
        expect(tools.find((tool) => tool.name === name)?.description, name).to.include("renderProjectContent");
      }
    });
  });
});
