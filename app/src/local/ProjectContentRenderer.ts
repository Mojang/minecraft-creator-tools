// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ProjectContentRenderer - renders content that already exists in a project to a PNG.
 *
 * ARCHITECTURE DOCUMENTATION
 * ==========================
 *
 * Used by the `renderProjectContent` MCP tool (MinecraftMcpServer) and by `mct render model`,
 * `mct render structure`, and `mct render batch`, so agents and the command line find project
 * files and draw them the same way. Node-only: it decodes images with pngjs and drives the
 * local HttpServer and PlaywrightPageRenderer.
 *
 * Two steps:
 *
 * 1. resolve() reads the project's files and turns a request (content type plus an optional
 *    name) into render inputs, with no browser involved:
 *      - entity:     client entity (resource_packs/x/entity/*.entity.json) → geometry + texture.
 *                    A render controller in the project picks them when it can; otherwise the
 *                    "default" geometry key and the texture with the same key, like the game.
 *      - attachable: attachable (resource_packs/x/attachables/*.json) → geometry + texture.
 *      - block:      behavior pack block → minecraft:geometry + minecraft:material_instances
 *                    (or blocks.json) → terrain_texture.json → texture files. Unit cubes and
 *                    minecraft:geometry.cross get generated geometry, and a cube whose faces use
 *                    different textures gets a generated atlas.
 *      - item:       behavior pack item → minecraft:icon → item_texture.json → texture. The icon
 *                    is enlarged into a PNG right here (kind "image"), so no browser is needed.
 *      - structure:  a .mcstructure file.
 *      - model:      a .geo.json file (or geometry identifier), with the texture of the client
 *                    entity or attachable that uses it, or a texture with the same file name.
 *    Geometry and textures the project doesn't have fall back to vanilla Minecraft resources
 *    (VanillaProjectManager), each lookup bounded by a time limit. Tests swap in their own
 *    IVanillaContentSource.
 *
 * 2. render() serves those inputs as temporary content on the local HttpServer and captures them
 *    with PlaywrightPageRenderer.renderModel() in the model or structure viewer, using the CLI's
 *    render presentation (camera views, ground grid, neutral lighting).
 *
 * Problems a person should read (a name that matches nothing, a texture that isn't in the pack)
 * are thrown as ProjectContentRenderError, with what the project does contain where that helps.
 * The returned `notes` describe smaller gaps that still produced an image.
 *
 * RELATED FILES
 * - local/MinecraftMcpServer.ts: the renderProjectContent tool (arguments, time limits, saving)
 * - cli/commands/render/RenderModelCommand.ts, RenderStructureCommand.ts, RenderBatchCommand.ts
 * - local/PlaywrightPageRenderer.ts, local/HttpServer.ts (registerTempContent)
 * - app/RenderPresentation.ts: the presentation URL contract shared with the viewers
 * - UX/world/ModelViewer.tsx: the browser-side version of entity texture resolution
 *
 * PITFALLS
 * - A geometry file can hold several geometries, and the model viewer draws the first one, so the
 *   viewer gets only the requested geometry. The viewer also ignores 1.8.0 inheritance: a key like
 *   "geometry.witch:geometry.villager" names a parent, often in another file, whose bones the child
 *   starts from. _projectGeometryJson() combines the parent chain first (LegacyGeometryInheritance.ts),
 *   or a child that only adds a hat would be drawn as a floating hat.
 * - ProjectItem.projectPath starts with "/". Texture paths in JSON have no file extension.
 * - Material instance values can name another instance ("up": "*") instead of holding a texture.
 * - A folder can hold several copies of a pack (older versions, build output, test variants such
 *   as samplecontent/addon/altdiffs/). Every lookup prefers the file nearest the content being
 *   rendered, then the shallowest (closestFirst), and says when several files define one id.
 * - Cross blocks are turned 15° so neither plane is edge-on to the 45° three-quarter camera.
 * - Blocks and items live in behavior packs, so path nearness says nothing about which resource
 *   pack's catalogs (terrain_texture.json, item_texture.json, blocks.json) apply. The resource packs
 *   a behavior pack's manifest depends on come first (ResolveContext.linkedPackRoots), and the
 *   texture file comes from the same pack as the catalog entry. Notes say when the linked packs
 *   don't define a key, when (with no link) several packs do, and when a texture file comes from a
 *   different pack than the file that named it (_findInCatalogs, _loadTexture).
 * - A client entity can list a render controller with a Molang condition. It's used only when
 *   MolangEvaluator.evaluateCondition() says the condition is true for a default entity; one that
 *   can't be evaluated is skipped with a note, rather than read leniently as true.
 * - Texture files come from the project, so a small file can claim a huge image. checkTextureSize()
 *   reads the size from the PNG or TGA header and refuses it before anything is decoded. Block
 *   faces are decoded one at a time and scaled straight into atlas tiles of at most 1024 pixels.
 */

import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import { randomUUID } from "crypto";
import Project from "../app/Project";
import ProjectItem from "../app/ProjectItem";
import ProjectItemUtilities from "../app/ProjectItemUtilities";
import { ProjectItemType } from "../app/IProjectItemData";
import { RenderPresentationOptions } from "../app/RenderPresentation";
import ImageCodec, { IDecodedImage } from "../core/ImageCodec";
import Log from "../core/Log";
import AttachableResourceDefinition from "../minecraft/AttachableResourceDefinition";
import BlocksCatalogDefinition from "../minecraft/BlocksCatalogDefinition";
import BlockTypeDefinition from "../minecraft/BlockTypeDefinition";
import EntityTypeResourceDefinition from "../minecraft/EntityTypeResourceDefinition";
import { createDefaultEntityContext } from "../minecraft/IMolangContext";
import { IGeometry } from "../minecraft/IModelGeometry";
import { IRenderController } from "../minecraft/IRenderControllerSet";
import ItemTextureCatalogDefinition from "../minecraft/ItemTextureCatalogDefinition";
import ItemTypeDefinition from "../minecraft/ItemTypeDefinition";
import { applyLegacyBoneFields, inheritLegacyGeometry } from "../minecraft/LegacyGeometryInheritance";
import ModelGeometryDefinition from "../minecraft/ModelGeometryDefinition";
import MolangEvaluator from "../minecraft/MolangEvaluator";
import RenderControllerResolver from "../minecraft/RenderControllerResolver";
import RenderControllerSetDefinition from "../minecraft/RenderControllerSetDefinition";
import TerrainTextureCatalogDefinition from "../minecraft/TerrainTextureCatalogDefinition";
import VanillaProjectManager from "../minecraft/VanillaProjectManager";
import { applyGeometryTransforms } from "../minecraft/VanillaGeometryTransforms";
import IFile from "../storage/IFile";
import type HttpServer from "./HttpServer";
import ImageCodecNode from "./ImageCodecNode";
import type PlaywrightPageRenderer from "./PlaywrightPageRenderer";

/** Content types that resolve() understands, in the order the MCP tool lists them. */
export const projectContentTypes = ["entity", "attachable", "block", "item", "structure", "model"] as const;
export type ProjectContentType = (typeof projectContentTypes)[number];

/** Where the viewers load vanilla Minecraft resources from when a render asks for them. */
export const VANILLA_CONTENT_ROOT = "https://mctools.dev/";

const DEFAULT_VANILLA_TIMEOUT_MS = 15000;
/**
 * How long a vanilla lookup may take before vanilla resources have loaded once in this process: the
 * first one downloads and indexes them. It stays under the MCP SDK's default 60-second request limit.
 */
const FIRST_VANILLA_TIMEOUT_MS = 45000;
/** Models arrive with their texture as data, so a short settle time is enough. */
const MODEL_RENDER_WAIT_MS = 3000;
/** Structures load vanilla block textures over the network before they look right. */
const STRUCTURE_RENDER_WAIT_MS = 10000;
const CANVAS_TIMEOUT_MS = 30000;
/** Item icons are enlarged with whole-pixel scaling to about this size. */
const ICON_TARGET_SIZE = 256;
/** Minecraft's inventory slot gray, drawn behind icons so transparent pixels read as empty. */
const ICON_BACKGROUND = [0x8b, 0x8b, 0x8b, 0xff];
const MAX_LISTED_CANDIDATES = 25;
/** The most 1.8.0 parent geometries a chain is followed through, since each one is copied in. */
const MAX_INHERITANCE_DEPTH = 16;
/** Longest piece of text from the project (a name, condition, or path) a message repeats. */
const MAX_ECHOED_TEXT = 200;
const TEXTURE_FILE_PATTERN = /\.(png|tga|jpg|jpeg)$/i;
/**
 * The largest texture a preview reads. Sizes come from the file header, before anything is
 * decoded, so a small file that claims a huge image can't exhaust memory. Long animation strips
 * (one frame wide) fit, because the limit is on total pixels.
 */
const MAX_TEXTURE_BYTES = 64 * 1024 * 1024;
/** The largest project file (texture, structure, or JSON) a preview reads, checked before reading it. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TEXTURE_SIDE = 16384;
const MAX_TEXTURE_PIXELS = 4096 * 4096;
/** Adam7 interlacing passes: first column, first row, column step, row step. */
const ADAM7_PASSES = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];
/** Channels per pixel for each PNG color type, and the bit depths the PNG spec allows for it. */
const PNG_CHANNELS: { [colorType: number]: number } = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PNG_BIT_DEPTHS: { [colorType: number]: number[] } = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};
/**
 * Most image data an interlaced PNG within the size limits can need: 16-bit RGBA (8 bytes a pixel),
 * plus a filter byte per row of each of the 7 passes.
 */
const MAX_PNG_INFLATED_BYTES = MAX_TEXTURE_PIXELS * 8 + 7 * MAX_TEXTURE_SIDE;
/** Block faces are scaled to at most this size in the generated atlas, which has at most 7 tiles. */
const MAX_ATLAS_TILE_SIZE = 1024;
/** Item icons larger than this are scaled down to fit it. */
const MAX_ICON_SIZE = 512;
const CUBE_FACES = ["north", "east", "south", "west", "up", "down"] as const;
type CubeFace = (typeof CUBE_FACES)[number];

/** Magenta and black, Minecraft's missing-texture pattern, for block faces with no texture. */
const MISSING_TEXTURE: IDecodedImage = {
  width: 2,
  height: 2,
  pixels: new Uint8Array([255, 0, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 0, 255, 255]),
};

export interface IProjectContentRequest {
  contentType: ProjectContentType;
  /**
   * Which content: an identifier ("demo:goblin" or "goblin"), a geometry identifier, a file name,
   * or a project-relative path. Optional when the project has only one of that content type.
   */
  name?: string;
  /** A texture file in the project to use instead of the resolved one (entity, attachable, block, model). */
  texturePath?: string;
}

/** Vanilla Minecraft files used when the project doesn't have them. Tests provide their own. */
export interface IVanillaContentSource {
  /**
   * The vanilla geometry with exactly this identifier, with any 1.8.0 inheritance combined in.
   * "neverRender" flags stay on the bones, so a project geometry inheriting it can turn them off.
   */
  getGeometry(geometryId: string): Promise<IGeometry | undefined>;
  /** PNG bytes for a texture path such as "textures/entity/pig/pig". */
  getTexture(texturePath: string): Promise<Uint8Array | undefined>;
  getTerrainTexturePath(textureName: string): Promise<string | undefined>;
  getItemTexturePath(textureName: string): Promise<string | undefined>;
  /**
   * False until a lookup of this kind has finished: the first one loads (often downloads) that
   * kind's resources, so it gets longer.
   */
  isLoaded?(kind: VanillaResourceKind): boolean;
}

/** Vanilla resources that load separately: geometry files, texture images, and texture catalogs. */
export type VanillaResourceKind = "geometry" | "texture" | "catalog";

export interface IProjectContentResolveOptions {
  /** Vanilla fallback. `false` turns it off; the default reads vanilla resources through VanillaProjectManager. */
  vanilla?: IVanillaContentSource | false;
  /** How long one vanilla lookup may take before it's treated as missing. */
  vanillaTimeoutMs?: number;
}

export interface IResolvedTexture {
  data: Uint8Array;
  mimeType: string;
  /** A project path ("resource_packs/rp/textures/entity/goblin.png") or "vanilla:<texture path>". */
  source: string;
}

interface IResolvedContentBase {
  contentType: ProjectContentType;
  /** What was resolved, such as "demo:goblin" or "structures/tower.mcstructure". */
  label: string;
  /** The files the render uses, as project-relative paths or "vanilla:..." entries. */
  sources: string[];
  /** Gaps worth telling the user about that still produced an image. */
  notes: string[];
}

export interface IResolvedModel extends IResolvedContentBase {
  kind: "model";
  geometryId: string;
  geometryJson: string;
  texture?: IResolvedTexture;
}

export interface IResolvedStructure extends IResolvedContentBase {
  kind: "structure";
  structureData: Uint8Array;
}

export interface IResolvedImage extends IResolvedContentBase {
  kind: "image";
  /** A finished PNG; item icons are enlarged onto a slot-colored background. */
  png: Uint8Array;
  width: number;
  height: number;
}

export type ResolvedProjectContent = IResolvedModel | IResolvedStructure | IResolvedImage;

/** What render() needs from the local HTTP server and the headless renderer. Tests pass fakes. */
export interface IProjectContentRenderSession {
  httpServer: Pick<HttpServer, "registerTempContent" | "unregisterTempContent">;
  renderer: Pick<PlaywrightPageRenderer, "renderModel">;
}

export interface IProjectContentRenderOptions {
  presentation: RenderPresentationOptions;
  /** Width of each view, in pixels. */
  width: number;
  /** Height of each view, in pixels. */
  height: number;
}

/** A problem with the request or the project's files, worded for the person or agent who asked. */
export class ProjectContentRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectContentRenderError";
  }
}

/** An entity's or attachable's description: what it is and which geometry and textures it uses. */
interface IClientVisual {
  id: string;
  item: ProjectItem;
  geometry: { [key: string]: string };
  textures: { [key: string]: string };
  renderControllers: IRenderControllerEntry[];
}

/** A render controller that a client entity lists, with the Molang condition that turns it on, if any. */
interface IRenderControllerEntry {
  id: string;
  condition?: string;
}

interface IGeometryEntry {
  /** The geometry identifier without a 1.8.0 ":parent" suffix. */
  id: string;
  item: ProjectItem;
  definition: ModelGeometryDefinition;
}

interface IIdentifiedItem<T> {
  id: string;
  item: ProjectItem;
  definition: T;
}

/** A pack in the project, from its manifest.json. */
interface IPackInfo {
  /** Its folder, lowercase and ending in "/". */
  root: string;
  uuid?: string;
  /** header.version as text, such as "1.0.0". */
  version?: string;
  dependencies: { uuid?: string; version?: string }[];
  isResourcePack: boolean;
}

/** Looks things up across one resolve() call, caching what several lookups share. */
class ResolveContext {
  private _geometryIndex: IGeometryEntry[] | undefined;
  /** Every definition of each render controller id, with the file it's in. */
  private _renderControllers: Map<string, { item: ProjectItem; controller: IRenderController }[]> | undefined;
  private _packs: IPackInfo[] | undefined;
  /** How long the vanilla lookup that timed out waited. Later lookups in this resolve() are skipped. */
  private _vanillaTimedOutMs: number | undefined;

  constructor(
    readonly project: Project,
    private readonly _vanilla: IVanillaContentSource | undefined,
    private readonly _vanillaTimeoutMs: number
  ) {}

  get vanillaEnabled() {
    return this._vanilla !== undefined;
  }

  /**
   * The end of a "not found" message: `notVanilla` (such as ", and it isn't a vanilla block texture")
   * when vanilla Minecraft was checked, nothing when vanilla is off, and why it wasn't checked when a
   * lookup timed out, so a slow first load isn't reported as content that doesn't exist.
   */
  vanillaClause(notVanilla: string): string {
    if (this._vanillaTimedOutMs !== undefined) {
      return ` (vanilla Minecraft wasn't checked: its resources didn't load within ${Math.round(
        this._vanillaTimedOutMs / 1000
      )} seconds, because they're still downloading or can't be reached. Try again in a moment)`;
    }

    return this.vanillaEnabled ? notVanilla : "";
  }

  get projectLabel() {
    return this.project.projectFolder?.fullPath ?? this.project.name;
  }

  async geometryIndex(): Promise<IGeometryEntry[]> {
    if (!this._geometryIndex) {
      this._geometryIndex = [];

      for (const item of this.project.getItemsByType(ProjectItemType.modelGeometryJson)) {
        // A malformed file is left out, so it doesn't stop a render of another model.
        try {
          const file = await ProjectContentRenderer.loadItemFile(item);
          const definition = file ? await ModelGeometryDefinition.ensureOnFile(file) : undefined;

          for (const identifier of definition?.identifiers ?? []) {
            // A 1.8.0 key such as "geometry.child:geometry.parent" names its parent after the colon;
            // a namespaced identifier such as "minecraft:geometry.icicle_base" is kept whole.
            const beforeColon = identifier.split(":")[0].trim();
            const id = /^geometry\./i.test(beforeColon) ? beforeColon : identifier;
            this._geometryIndex.push({ id, item, definition: definition! });
          }
        } catch (error) {
          Log.debug(`Skipped geometry file ${item.projectPath}: ${String(error)}`);
        }
      }
    }

    return this._geometryIndex;
  }

  async findGeometry(geometryId: string, owner?: ProjectItem): Promise<IGeometryEntry | undefined> {
    const wanted = geometryId.toLowerCase();
    const matches = (await this.geometryIndex()).filter((entry) => entry.id.toLowerCase() === wanted);

    // A block's geometry is in a resource pack, so the packs its behavior pack depends on come first.
    return ProjectContentRenderer.closestFirst(
      matches,
      (entry) => entry.item,
      owner,
      await this.linkedPackRoots(owner)
    )[0];
  }

  /** The render controller `id` from the file nearest `owner`, such as the client entity that lists it. */
  async renderController(id: string, owner?: ProjectItem): Promise<IRenderController | undefined> {
    if (!this._renderControllers) {
      this._renderControllers = new Map();

      for (const item of this.project.getItemsByType(ProjectItemType.renderControllerJson)) {
        try {
          const file = await ProjectContentRenderer.loadItemFile(item);
          const controllers = file
            ? (await RenderControllerSetDefinition.ensureOnFile(file))?.data?.render_controllers
            : undefined;

          for (const controllerId in controllers ?? {}) {
            const definitions = this._renderControllers.get(controllerId) ?? [];
            definitions.push({ item, controller: controllers![controllerId] });
            this._renderControllers.set(controllerId, definitions);
          }
        } catch (error) {
          Log.debug(`Skipped render controller file ${item.projectPath}: ${String(error)}`);
        }
      }
    }

    const definitions = this._renderControllers.get(id) ?? [];
    return ProjectContentRenderer.closestFirst(definitions, (definition) => definition.item, owner)[0]?.controller;
  }

  /** Every pack in the project: its folder (lowercase, ending in "/"), UUID, version, and dependencies. */
  async packs(): Promise<IPackInfo[]> {
    if (!this._packs) {
      this._packs = [];
      const lowerUuid = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : undefined);
      const versionText = (value: unknown) =>
        Array.isArray(value) ? value.join(".") : typeof value === "string" ? value : undefined;

      for (const item of this.project.items) {
        const itemPath = (item.projectPath ?? "").replace(/\\/g, "/").toLowerCase();
        if (!itemPath.endsWith("/manifest.json")) {
          continue;
        }

        let data: any;
        try {
          data = await item.getContentAsJson();
        } catch {
          continue;
        }

        if (data?.header) {
          this._packs.push({
            root: itemPath.substring(0, itemPath.length - "manifest.json".length),
            uuid: lowerUuid(data.header.uuid),
            version: versionText(data.header.version),
            dependencies: (Array.isArray(data.dependencies) ? data.dependencies : [])
              .map((dependency: any) => ({
                uuid: lowerUuid(dependency?.uuid),
                version: versionText(dependency?.version),
              }))
              .filter((dependency: { uuid?: string }) => dependency.uuid !== undefined),
            isResourcePack:
              Array.isArray(data.modules) && data.modules.some((module: any) => module?.type === "resources"),
          });
        }
      }
    }

    return this._packs;
  }

  /** The folder of the pack that holds `item` (lowercase, ending in "/"), when it has a manifest. */
  async packRootOf(item?: ProjectItem): Promise<string | undefined> {
    const itemPath = (item?.projectPath ?? "").replace(/\\/g, "/").toLowerCase();
    const holders = (await this.packs()).filter((pack) => itemPath.startsWith(pack.root));

    return holders.sort((a, b) => b.root.length - a.root.length)[0]?.root;
  }

  /** The folder of the resource pack that holds `item`, if it's in one. */
  async resourcePackRootOf(item?: ProjectItem): Promise<string | undefined> {
    const root = await this.packRootOf(item);
    return (await this.packs()).find((pack) => pack.root === root && pack.isResourcePack)?.root;
  }

  /**
   * The folders of the packs that `owner`'s pack lists as dependencies in its manifest. When the
   * project has several versions of a dependency (the same UUID), the one with the version the
   * manifest names is used, or all of them when none has it.
   */
  async linkedPackRoots(owner?: ProjectItem): Promise<string[]> {
    const packs = await this.packs();
    const root = await this.packRootOf(owner);
    const own = packs.find((pack) => pack.root === root);
    const roots: string[] = [];

    for (const dependency of own?.dependencies ?? []) {
      const sameUuid = packs.filter((pack) => pack.uuid === dependency.uuid);
      const sameVersion = sameUuid.filter((pack) => dependency.version && pack.version === dependency.version);
      roots.push(...(sameVersion.length > 0 ? sameVersion : sameUuid).map((pack) => pack.root));
    }

    return roots;
  }

  /** The texture file for a Minecraft texture path, preferring one in the same pack as `owner`. */
  findTextureItem(texturePath: string, owner?: ProjectItem): ProjectItem | undefined {
    const wanted =
      "/" + texturePath.replace(/\\/g, "/").replace(TEXTURE_FILE_PATTERN, "").replace(/^\/+/, "").toLowerCase();
    const matches = this.project.items.filter((item) => {
      const itemPath = (item.projectPath ?? "").replace(/\\/g, "/").toLowerCase();

      return TEXTURE_FILE_PATTERN.test(itemPath) && itemPath.replace(TEXTURE_FILE_PATTERN, "").endsWith(wanted);
    });

    return ProjectContentRenderer.closestFirst(matches, (item) => item, owner)[0];
  }

  vanillaGeometry(geometryId: string) {
    return this._vanillaLookup("geometry " + geometryId, "geometry", (vanilla) => vanilla.getGeometry(geometryId));
  }

  vanillaTexture(texturePath: string) {
    return this._vanillaLookup("texture " + texturePath, "texture", (vanilla) => vanilla.getTexture(texturePath));
  }

  vanillaTerrainTexturePath(textureName: string) {
    return this._vanillaLookup("terrain texture " + textureName, "catalog", (vanilla) =>
      vanilla.getTerrainTexturePath(textureName)
    );
  }

  vanillaItemTexturePath(textureName: string) {
    return this._vanillaLookup("item texture " + textureName, "catalog", (vanilla) =>
      vanilla.getItemTexturePath(textureName)
    );
  }

  /**
   * Set once a first load of vanilla resources timed out in this process. Later first loads get the
   * short limit, so a network that never answers doesn't cost every preview the long wait.
   */
  static firstVanillaLoadTimedOut = false;

  /**
   * Runs a vanilla lookup that may hit the network. A failure counts as "not found". A slow answer
   * is recorded (see vanillaClause), and the rest of this resolve() doesn't wait on vanilla again.
   */
  private async _vanillaLookup<T>(
    what: string,
    kind: VanillaResourceKind,
    lookup: (vanilla: IVanillaContentSource) => Promise<T | undefined>
  ): Promise<T | undefined> {
    const vanilla = this._vanilla;
    if (!vanilla || this._vanillaTimedOutMs !== undefined) {
      return undefined;
    }

    const firstLoad = vanilla.isLoaded?.(kind) === false && !ResolveContext.firstVanillaLoadTimedOut;
    const timeoutMs = firstLoad ? Math.max(this._vanillaTimeoutMs, FIRST_VANILLA_TIMEOUT_MS) : this._vanillaTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        Log.debug(`Vanilla ${what} lookup took longer than ${timeoutMs} ms; not waiting for vanilla resources.`);
        this._vanillaTimedOutMs = timeoutMs;
        if (firstLoad) {
          ResolveContext.firstVanillaLoadTimedOut = true;
        }
        resolve(undefined);
      }, timeoutMs);
    });
    const result = lookup(vanilla).catch((error: unknown) => {
      Log.debug(`Vanilla ${what} lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });

    try {
      return await Promise.race([result, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The kinds of vanilla resources a lookup through VanillaProjectManager has loaded; it caches them. */
const vanillaResourcesLoaded = new Set<VanillaResourceKind>();

/** Reads vanilla resources the same way the app's viewers do. */
export const vanillaProjectManagerSource: IVanillaContentSource = {
  isLoaded(kind: VanillaResourceKind) {
    return vanillaResourcesLoaded.has(kind);
  },
  async getGeometry(geometryId: string) {
    const loaded = await VanillaProjectManager.getVanillaGeometry(geometryId);
    vanillaResourcesLoaded.add("geometry");

    // getVanillaGeometry matches the identifier exactly. Check again anyway: a preview must not
    // draw a different model (such as the zombie for "geometry.zombie.fire") and call it this one,
    // because that hides the missing geometry the user needs to fix.
    if (!loaded || !loaded.definition.getById(geometryId)) {
      return undefined;
    }

    return applyGeometryTransforms(loaded.geometry, geometryId);
  },
  async getTexture(texturePath: string) {
    const texture = await VanillaProjectManager.loadVanillaTexture(texturePath.replace(TEXTURE_FILE_PATTERN, ""));
    vanillaResourcesLoaded.add("texture");
    return texture ?? undefined;
  },
  async getTerrainTexturePath(textureName: string) {
    const catalog = await VanillaProjectManager.getTerrainTexturesCatalog();
    vanillaResourcesLoaded.add("catalog");
    return ProjectContentRenderer.texturePathFromCatalogEntry(catalog?.getTexture(textureName));
  },
  async getItemTexturePath(textureName: string) {
    const catalog = await VanillaProjectManager.getItemTexturesCatalog();
    vanillaResourcesLoaded.add("catalog");
    return ProjectContentRenderer.texturePathFromCatalogEntry(catalog?.data?.texture_data?.[textureName]);
  },
};

export default class ProjectContentRenderer {
  // ==========================================================================
  // Lookups shared with the CLI render commands
  // ==========================================================================

  /**
   * Finds the project item at `requestedPath`: an absolute path inside the project, a
   * project-relative path, or a file name. A path that matches whole, or at a folder boundary,
   * wins over one that only contains the text; among equal matches, the shallowest file wins.
   */
  static findItemByPath(
    project: Project,
    requestedPath: string,
    accepts: (item: ProjectItem) => boolean
  ): ProjectItem | undefined {
    const search = this.normalizeSearchPath(project, requestedPath);
    if (!search) {
      return undefined;
    }

    const pathOf = (item: ProjectItem) => (item.projectPath ?? "").replace(/\\/g, "/").toLowerCase();
    const candidates = this.closestFirst(
      project.items.filter((item) => item.projectPath && accepts(item)),
      (item) => item
    );

    return (
      candidates.find((item) => pathOf(item) === search || pathOf(item).endsWith("/" + search)) ??
      candidates.find((item) => pathOf(item).includes(search))
    );
  }

  /** A requested path made lowercase, with forward slashes, relative to the project folder. */
  static normalizeSearchPath(project: Project, requestedPath: string): string {
    let search = requestedPath.trim().replace(/\\/g, "/").toLowerCase();
    const projectRoot = (project.projectFolder?.fullPath ?? "").replace(/\\/g, "/").toLowerCase();

    if (projectRoot && search.startsWith(projectRoot)) {
      search = search.substring(projectRoot.length);
    }

    return search.replace(/^\/+/, "");
  }

  /** The geometry file `mct render model` and `mct render batch` mean: any JSON file at that path. */
  static findGeometryItemByPath(project: Project, requestedPath: string): ProjectItem | undefined {
    return this.findItemByPath(project, requestedPath, (item) =>
      (item.projectPath ?? "").toLowerCase().endsWith(".json")
    );
  }

  static findStructureItemByPath(project: Project, requestedPath: string): ProjectItem | undefined {
    return this.findItemByPath(project, requestedPath, (item) => this.isStructureItem(item));
  }

  /** A texture for a geometry file: a related project item, or else a texture with the same base name. */
  static findTextureItemForGeometry(
    project: Project,
    geometryItem: ProjectItem,
    baseName: string
  ): ProjectItem | undefined {
    return (
      ProjectItemUtilities.getCousinOfType(geometryItem, ProjectItemType.texture) ??
      this.findTextureItemByBaseName(project, baseName)
    );
  }

  static findTextureItemByBaseName(project: Project, baseName: string): ProjectItem | undefined {
    const wanted = baseName.toLowerCase();

    return project.items.find(
      (item) =>
        item.itemType === ProjectItemType.texture &&
        path
          .basename(item.projectPath || "")
          .replace(TEXTURE_FILE_PATTERN, "")
          .toLowerCase() === wanted
    );
  }

  static textureMimeType(filePath: string): string {
    const extension = path.extname(filePath).toLowerCase();

    if (extension === ".tga") {
      return "image/tga";
    }

    return extension === ".jpg" || extension === ".jpeg" ? "image/jpeg" : "image/png";
  }

  /** The model viewer page for a geometry (and texture) served by the local HttpServer. */
  static modelViewerUrl(geometryUrl: string, textureUrl: string | undefined, useVanilla: boolean): string {
    let url = `/?mode=modelviewer&geometry=${encodeURIComponent(geometryUrl)}`;

    if (textureUrl) {
      url += `&texture=${encodeURIComponent(textureUrl)}`;
    }

    return url + this._vanillaParameters(useVanilla);
  }

  /** The structure viewer page for a .mcstructure served by the local HttpServer. */
  static structureViewerUrl(structureUrl: string, useVanilla: boolean): string {
    return (
      `/?mode=structureviewer&structure=${encodeURIComponent(structureUrl)}&hideChrome=true` +
      this._vanillaParameters(useVanilla)
    );
  }

  private static _vanillaParameters(useVanilla: boolean) {
    return useVanilla
      ? `&skipVanilla=false&contentRoot=${encodeURIComponent(VANILLA_CONTENT_ROOT)}`
      : "&skipVanilla=true";
  }

  // ==========================================================================
  // Resolution
  // ==========================================================================

  /**
   * Turns a request into render inputs from the project's files. Throws
   * ProjectContentRenderError, worded for the requester, when there's nothing to draw.
   */
  static async resolve(
    project: Project,
    request: IProjectContentRequest,
    options: IProjectContentResolveOptions = {}
  ): Promise<ResolvedProjectContent> {
    const vanilla = options.vanilla === false ? undefined : (options.vanilla ?? vanillaProjectManagerSource);
    const context = new ResolveContext(project, vanilla, options.vanillaTimeoutMs ?? DEFAULT_VANILLA_TIMEOUT_MS);

    if (request.texturePath && (request.contentType === "item" || request.contentType === "structure")) {
      throw new ProjectContentRenderError(
        "texturePath only applies to entity, attachable, block, and model renders. Items draw their minecraft:icon texture, and structures draw their blocks."
      );
    }

    switch (request.contentType) {
      case "entity":
      case "attachable":
        return this._resolveClientVisual(context, request, request.contentType);
      case "block":
        return this._resolveBlock(context, request);
      case "item":
        return this._resolveItem(context, request);
      case "structure":
        return this._resolveStructure(context, request);
      case "model":
        return this._resolveModel(context, request);
      default:
        throw new ProjectContentRenderError(`contentType must be one of: ${projectContentTypes.join(", ")}.`);
    }
  }

  private static async _resolveClientVisual(
    context: ResolveContext,
    request: IProjectContentRequest,
    kind: "entity" | "attachable"
  ): Promise<IResolvedModel> {
    const visuals = await this._loadClientVisuals(context, kind);
    const noun = kind === "entity" ? "entity" : "attachable";
    const plural = kind === "entity" ? "client entities" : "attachables";

    if (kind === "entity") {
      await this._explainBehaviorOnlyEntity(context, visuals, request.name);
    }

    const notes: string[] = [];
    const visual = this._pickByIdentifier(
      context,
      visuals,
      request.name,
      noun,
      plural,
      kind === "entity"
        ? "A mob's look comes from its client entity file in resource_packs/<pack>/entity/."
        : "Attachables, the 3D models for held items and armor, live in resource_packs/<pack>/attachables/. To see an item's inventory icon, use contentType 'item'.",
      notes
    );
    const sources = [this.displayPath(visual.item)];

    const chosen = await this._chooseGeometryAndTexture(context, visual, notes);
    if (!chosen.geometryId) {
      throw new ProjectContentRenderError(
        `${visual.id} (${this.displayPath(visual.item)}) doesn't list any geometry, so there's no model to draw. ` +
          'Add "geometry": { "default": "geometry.<name>" } to its description.'
      );
    }

    const geometryJson = await this._loadGeometryJson(
      context,
      chosen.geometryId,
      visual.id,
      notes,
      sources,
      visual.item
    );

    let texture: IResolvedTexture | undefined;
    if (request.texturePath) {
      texture = await this._loadRequestedTexture(context, request.texturePath, sources);
    } else if (chosen.texturePath) {
      texture = await this._loadTexture(context, chosen.texturePath, notes, sources, visual.item);
    } else {
      notes.push(`${visual.id} doesn't list a texture, so the model is drawn without one.`);
    }

    return {
      kind: "model",
      contentType: kind,
      label: visual.id,
      geometryId: chosen.geometryId,
      geometryJson,
      texture,
      sources,
      notes,
    };
  }

  private static async _loadClientVisuals(
    context: ResolveContext,
    kind: "entity" | "attachable"
  ): Promise<IClientVisual[]> {
    const itemType = kind === "entity" ? ProjectItemType.entityTypeResource : ProjectItemType.attachableResourceJson;
    const visuals: IClientVisual[] = [];

    for (const item of context.project.getItemsByType(itemType)) {
      const file = await this.loadItemFile(item);
      if (!file) {
        continue;
      }

      const description: IClientVisualDescription | undefined =
        kind === "entity"
          ? (await EntityTypeResourceDefinition.ensureOnFile(file))?.data
          : (await AttachableResourceDefinition.ensureOnFile(file))?.data;

      if (description?.identifier) {
        visuals.push({
          id: description.identifier,
          item,
          geometry: this._stringMap(description.geometry),
          textures: this._stringMap(description.textures),
          renderControllers: this._renderControllerEntries(description.render_controllers),
        });
      }
    }

    return visuals;
  }

  /** A clearer error than "not found" for a mob that has behavior but no client entity. */
  private static async _explainBehaviorOnlyEntity(
    context: ResolveContext,
    visuals: IClientVisual[],
    name: string | undefined
  ) {
    if (!name || visuals.some((visual) => this._identifierMatches(visual.id, name))) {
      return;
    }

    for (const item of context.project.getItemsByType(ProjectItemType.entityTypeBehavior)) {
      const id = (await this._readJson(item))?.["minecraft:entity"]?.description?.identifier;

      if (typeof id === "string" && this._identifierMatches(id, name)) {
        throw new ProjectContentRenderError(
          `${id} has a behavior pack entity (${this.displayPath(item)}) but no client entity in a resource pack ` +
            "(resource_packs/<pack>/entity/<name>.entity.json), so it has no model or texture to draw."
        );
      }
    }
  }

  /**
   * The geometry and texture the game would show by default: what the first render controller
   * that's on for a default entity picks, else the "default" geometry key and its texture. A
   * controller listed with a condition is on only when the condition is true for a default entity
   * (adult, variant 0, and so on); one whose condition can't be evaluated is skipped. Each id is
   * looked up in the file nearest the client entity. A preview draws one layer: the first texture
   * of that controller. Notes say when the game would draw more (other controllers or layers).
   */
  private static async _chooseGeometryAndTexture(
    context: ResolveContext,
    visual: IClientVisual,
    notes: string[]
  ): Promise<{ geometryId?: string; texturePath?: string }> {
    const molang = new MolangEvaluator();
    let chosen: { id: string; geometryId: string; texturePath?: string } | undefined;
    const alsoDrawn: string[] = [];

    for (const entry of visual.renderControllers) {
      const controller = await context.renderController(entry.id, visual.item);
      if (!controller) {
        continue;
      }

      if (entry.condition !== undefined) {
        const on = molang.evaluateCondition(entry.condition, createDefaultEntityContext());

        if (on === undefined && !chosen) {
          notes.push(
            `Render controller ${entry.id} was skipped, because its condition (${this.clip(
              entry.condition
            )}) can't be evaluated here.`
          );
        }

        if (on !== true) {
          continue;
        }
      }

      if (chosen) {
        alsoDrawn.push(entry.id);
        continue;
      }

      try {
        const state = new RenderControllerResolver().resolve(
          controller,
          visual.textures,
          visual.geometry,
          createDefaultEntityContext()
        );

        if (state.geometryId) {
          chosen = {
            id: entry.id,
            geometryId: state.geometryId,
            texturePath: state.textureLayers[0]?.texturePath ?? this._textureForGeometry(visual, state.geometryId),
          };

          if (state.textureLayers.length > 1) {
            notes.push(
              `Drew only the first of ${entry.id}'s ${state.textureLayers.length} texture layers; the game draws the others over it.`
            );
          }
        }
      } catch (error) {
        Log.debug(`Couldn't evaluate render controller ${entry.id}: ${String(error)}`);
      }
    }

    if (chosen) {
      if (alsoDrawn.length > 0) {
        notes.push(
          `Drew render controller ${chosen.id} only; the game also draws ${alsoDrawn.join(", ")}, which a preview leaves out.`
        );
      }

      return { geometryId: chosen.geometryId, texturePath: chosen.texturePath };
    }

    const geometryKeys = Object.keys(visual.geometry);
    const key = geometryKeys.includes("default") ? "default" : geometryKeys[0];
    const geometryId = key !== undefined ? visual.geometry[key] : undefined;

    return {
      geometryId,
      texturePath: geometryId ? this._textureForGeometry(visual, geometryId) : this._firstTexture(visual, "default"),
    };
  }

  /** The texture that shares a variant key with `geometryId`, else the default (or first) texture. */
  private static _textureForGeometry(visual: IClientVisual, geometryId: string): string | undefined {
    const wanted = geometryId.toLowerCase();
    const key = Object.keys(visual.geometry).find((candidate) => visual.geometry[candidate].toLowerCase() === wanted);

    return this._firstTexture(visual, key ?? "default");
  }

  private static _firstTexture(visual: IClientVisual, key: string): string | undefined {
    return visual.textures[key] ?? visual.textures["default"] ?? Object.values(visual.textures)[0];
  }

  private static async _resolveBlock(
    context: ResolveContext,
    request: IProjectContentRequest
  ): Promise<IResolvedModel> {
    const blocks: IIdentifiedItem<BlockTypeDefinition>[] = [];

    for (const item of context.project.getItemsByType(ProjectItemType.blockTypeBehavior)) {
      const file = await this.loadItemFile(item);
      const definition = file ? await BlockTypeDefinition.ensureOnFile(file) : undefined;

      if (definition?.id) {
        blocks.push({ id: definition.id, item, definition });
      }
    }

    const notes: string[] = [];
    const block = this._pickByIdentifier(
      context,
      blocks,
      request.name,
      "block",
      "blocks",
      "Custom blocks are defined in behavior_packs/<pack>/blocks/.",
      notes
    );
    const definition = block.definition;
    const sources = [this.displayPath(block.item)];

    const instances = this._materialInstances(definition);
    const geometryId = definition.geometryIdentifier;
    const isCross = geometryId === "minecraft:geometry.cross" || geometryId === "geometry.cross";
    const explicitTexture = request.texturePath
      ? await this._loadRequestedTexture(context, request.texturePath, sources)
      : undefined;

    if (definition.isUnitCube || isCross) {
      const catalogTextures = isCross ? undefined : await this._blocksCatalogTextures(context, block, sources, notes);
      const faces = isCross ? (["north"] as CubeFace[]) : [...CUBE_FACES];
      const faceTextures = new Map<CubeFace, IResolvedTexture | undefined>();
      const loaded = new Map<string, IResolvedTexture | undefined>();
      const missing = new Set<string>();

      for (const face of faces) {
        if (explicitTexture) {
          faceTextures.set(face, explicitTexture);
          continue;
        }

        const textureName =
          this._materialInstanceTexture(instances, face) ?? this._catalogFaceTexture(catalogTextures, face);
        if (!textureName) {
          faceTextures.set(face, undefined);
          continue;
        }

        if (!loaded.has(textureName)) {
          loaded.set(
            textureName,
            await this._loadTerrainTexture(context, textureName, block.id, notes, sources, block.item, missing)
          );
        }

        faceTextures.set(face, loaded.get(textureName));
      }

      const textured = [...faceTextures.values()].filter((texture) => texture !== undefined);
      if (textured.length === 0) {
        throw new ProjectContentRenderError(this._noBlockTextureMessage(block, instances, catalogTextures, missing));
      }

      const untextured = faces.filter((face) => !faceTextures.get(face));
      if (untextured.length > 0) {
        notes.push(
          `${block.id} gives no texture for its ${untextured.join(", ")} face${untextured.length > 1 ? "s" : ""}, ` +
            'drawn here in magenta and black. Add a "*" entry (or one per face) to minecraft:material_instances.'
        );
      }

      const shape = await this._buildBlockShape(block.id, isCross ? "cross" : "cube", faces, faceTextures, notes);

      return {
        kind: "model",
        contentType: "block",
        label: block.id,
        geometryId: shape.geometryId,
        geometryJson: JSON.stringify(shape.geometry),
        texture: shape.texture,
        sources,
        notes,
      };
    }

    if (typeof geometryId !== "string") {
      throw new ProjectContentRenderError(
        `${block.id}'s minecraft:geometry identifier isn't text (${this.clip(
          JSON.stringify(geometryId) ?? String(geometryId)
        )}). Set it to a geometry identifier such as "geometry.${block.id.split(":").pop()}".`
      );
    }

    const geometryJson = await this._loadGeometryJson(context, geometryId, block.id, notes, sources, block.item);
    let texture = explicitTexture;

    if (!texture) {
      const textureNames = this._allMaterialInstanceTextures(instances);
      const textureName = this._materialInstanceTexture(instances, "*") ?? textureNames[0];

      if (textureName) {
        texture = await this._loadTerrainTexture(context, textureName, block.id, notes, sources, block.item);
        if (textureNames.length > 1) {
          notes.push(
            `${block.id} uses ${textureNames.length} textures (${textureNames.join(", ")}). ` +
              `This preview applies "${textureName}" to the whole model, so faces that use the others look different in the game.`
          );
        }
      } else {
        notes.push(`${block.id} has no minecraft:material_instances texture, so the model is drawn without one.`);
      }
    }

    return {
      kind: "model",
      contentType: "block",
      label: block.id,
      geometryId: geometryId!,
      geometryJson,
      texture,
      sources,
      notes,
    };
  }

  /**
   * The textures blocks.json gives a block, from the blocks.json in a resource pack the block's
   * pack depends on, else the nearest that lists it, since a folder can hold several resource packs
   * or copies of one.
   */
  private static async _blocksCatalogTextures(
    context: ResolveContext,
    block: IIdentifiedItem<BlockTypeDefinition>,
    sources: string[],
    notes: string[]
  ): Promise<unknown> {
    const found = await this._findInCatalogs(
      context,
      context.project.getItemsByType(ProjectItemType.blocksCatalogResourceJson),
      block.item,
      async (catalogItem) => {
        const file = await this.loadItemFile(catalogItem);
        return file
          ? (await BlocksCatalogDefinition.ensureOnFile(file))?.getCatalogResource(block.id)?.textures
          : undefined;
      },
      `${block.id} in blocks.json`,
      notes
    );

    if (found) {
      sources.push(this.displayPath(found.catalogItem));
      return found.value;
    }

    return undefined;
  }

  private static _noBlockTextureMessage(
    block: IIdentifiedItem<BlockTypeDefinition>,
    instances: { [name: string]: unknown },
    catalogTextures: unknown,
    missing: Set<string>
  ): string {
    if (missing.size > 0) {
      return `${block.id} can't be drawn because none of its textures were found: ${[...missing].join("; ")}`;
    }

    if (Object.keys(instances).length === 0 && !catalogTextures) {
      return (
        `${block.id} (${this.displayPath(block.item)}) has no minecraft:material_instances component and no ` +
        'blocks.json entry, so it has no texture to draw. Add "minecraft:material_instances": ' +
        '{ "*": { "texture": "<name>" } } and a matching entry in resource_packs/<pack>/textures/terrain_texture.json.'
      );
    }

    return `${block.id} (${this.displayPath(block.item)}) doesn't name a texture for any face, so it has no texture to draw.`;
  }

  /** Base material instances, or the first permutation's when the base has none. */
  private static _materialInstances(definition: BlockTypeDefinition): { [name: string]: unknown } {
    for (const component of definition.getComponentsInBaseAndPermutations("minecraft:material_instances")) {
      const data = component.getData();

      if (data && typeof data === "object" && !Array.isArray(data)) {
        return data as { [name: string]: unknown };
      }
    }

    return {};
  }

  /** The texture for a face: the face's instance, else "*", following instances that name other instances. */
  private static _materialInstanceTexture(instances: { [name: string]: unknown }, face: string): string | undefined {
    for (const start of face === "*" ? ["*"] : [face, "*"]) {
      let key = start;

      for (let depth = 0; depth < 8; depth++) {
        const value = instances[key];

        if (typeof value === "string") {
          key = value;
          continue;
        }

        const texture = (value as { texture?: unknown } | undefined)?.texture;
        if (typeof texture === "string" && texture) {
          return texture;
        }

        break;
      }
    }

    return undefined;
  }

  private static _allMaterialInstanceTextures(instances: { [name: string]: unknown }): string[] {
    const names = new Set<string>();

    for (const key in instances) {
      const texture = (instances[key] as { texture?: unknown } | undefined)?.texture;

      if (typeof texture === "string" && texture) {
        names.add(texture);
      }
    }

    return [...names];
  }

  /** The texture blocks.json gives a face: per-face, then "side" for the four sides, or one name for all. */
  private static _catalogFaceTexture(textures: unknown, face: CubeFace): string | undefined {
    if (typeof textures === "string") {
      return textures;
    }

    if (!textures || typeof textures !== "object") {
      return undefined;
    }

    const byFace = textures as { [face: string]: unknown };
    const value = byFace[face] ?? (face === "up" || face === "down" ? undefined : byFace["side"]);

    return typeof value === "string" ? value : undefined;
  }

  /**
   * Geometry and a texture atlas for a unit cube or a cross (two crossed planes, like flowers).
   * Every distinct face texture becomes one tile, scaled to a shared size and cut to its first
   * frame when it's an animation strip.
   */
  private static async _buildBlockShape(
    blockId: string,
    shape: "cube" | "cross",
    faces: CubeFace[],
    faceTextures: Map<CubeFace, IResolvedTexture | undefined>,
    notes: string[]
  ): Promise<{ geometryId: string; geometry: object; texture: IResolvedTexture }> {
    const tiles: IDecodedImage[] = [];
    const tileIndexBySource = new Map<string, number>();
    const faceTile = new Map<CubeFace, number>();
    let missingTile: number | undefined;

    // Size the tiles from the texture headers, then decode one face at a time and scale it straight
    // to a tile, so only one full-size image is in memory and the atlas stays small however large
    // the faces are.
    let widest = 16;
    for (const face of faces) {
      const texture = faceTextures.get(face);
      widest = Math.max(widest, (texture && this.checkTextureSize(texture.data, texture.source)?.width) || 0);
    }
    const tileSize = Math.min(MAX_ATLAS_TILE_SIZE, widest);

    for (const face of faces) {
      const texture = faceTextures.get(face);
      let index = texture ? tileIndexBySource.get(texture.source) : undefined;

      if (texture && index === undefined) {
        const decoded = await this.decodeTexture(texture.data, texture.source);

        if (decoded) {
          index = tiles.push(this._scaleImage(this._firstFrame(decoded), tileSize, tileSize)) - 1;
          tileIndexBySource.set(texture.source, index);
        } else {
          notes.push(`Couldn't read ${texture.source} as a PNG or TGA image, so that face is drawn as missing.`);
        }
      }

      if (index === undefined) {
        missingTile = missingTile ?? tiles.push(MISSING_TEXTURE) - 1;
        index = missingTile;
      }

      faceTile.set(face, index);
    }

    const atlas = this._composeAtlas(tiles, tileSize);
    const png = ImageCodecNode.encodeToPng(atlas.pixels, atlas.width, atlas.height);

    if (!png) {
      throw new ProjectContentRenderError(`Couldn't build a texture for ${blockId}.`);
    }

    const geometryId = `geometry.${blockId.replace(/[^a-zA-Z0-9_.]/g, "_")}.render_preview`;
    const faceUv = (face: CubeFace) => ({ uv: [faceTile.get(face)! * 16, 0], uv_size: [16, 16] });
    const cubes =
      shape === "cube"
        ? [
            {
              origin: [-8, 0, -8],
              size: [16, 16, 16],
              uv: Object.fromEntries(CUBE_FACES.map((face) => [face, faceUv(face)])),
            },
          ]
        : // The game's diagonal planes (±45°) turned 15° more: at the 45° three-quarter camera one
          // plane would be edge-on, so the app's block viewer offsets its camera by the same angle.
          // The south face mirrors the north rect, so both faces sample the same texel: like the
          // game's single two-sided quad, the plane shows its texture, mirrored from behind.
          [60, -30].map((angle) => ({
            origin: [-8, 0, 0],
            size: [16, 16, 0],
            pivot: [0, 8, 0],
            rotation: [0, angle, 0],
            uv: { north: faceUv("north"), south: { uv: [faceTile.get("north")! * 16 + 16, 0], uv_size: [-16, 16] } },
          }));

    return {
      geometryId,
      geometry: {
        format_version: "1.12.0",
        "minecraft:geometry": [
          {
            description: {
              identifier: geometryId,
              texture_width: tiles.length * 16,
              texture_height: 16,
              visible_bounds_width: 2,
              visible_bounds_height: 2,
              visible_bounds_offset: [0, 0.5, 0],
            },
            bones: [{ name: "block", pivot: [0, 0, 0], cubes }],
          },
        ],
      },
      texture: { data: png, mimeType: "image/png", source: `generated:${blockId}` },
    };
  }

  /** Lays tiles side by side, each scaled to `tileSize` with whole-pixel (nearest) sampling. */
  private static _composeAtlas(tiles: IDecodedImage[], tileSize: number): IDecodedImage {
    const width = tiles.length * tileSize;
    const pixels = new Uint8Array(width * tileSize * 4);

    tiles.forEach((tile, index) => {
      const scaled =
        tile.width === tileSize && tile.height === tileSize ? tile : this._scaleImage(tile, tileSize, tileSize);

      for (let y = 0; y < tileSize; y++) {
        pixels.set(
          scaled.pixels.subarray(y * tileSize * 4, (y + 1) * tileSize * 4),
          (y * width + index * tileSize) * 4
        );
      }
    });

    return { width, height: tileSize, pixels };
  }

  /** An image scaled to `width`×`height` with whole-pixel (nearest) sampling. */
  private static _scaleImage(image: IDecodedImage, width: number, height: number): IDecodedImage {
    if (image.width === width && image.height === height) {
      return image;
    }

    const pixels = new Uint8Array(width * height * 4);

    for (let y = 0; y < height; y++) {
      const sourceY = Math.floor((y * image.height) / height);

      for (let x = 0; x < width; x++) {
        const from = (sourceY * image.width + Math.floor((x * image.width) / width)) * 4;
        pixels.set(image.pixels.subarray(from, from + 4), (y * width + x) * 4);
      }
    }

    return { width, height, pixels };
  }

  /** The top square of an animation strip (a texture taller than wide, in whole frames). */
  private static _firstFrame(image: IDecodedImage): IDecodedImage {
    if (image.height <= image.width || image.height % image.width !== 0) {
      return image;
    }

    return { width: image.width, height: image.width, pixels: image.pixels.slice(0, image.width * image.width * 4) };
  }

  private static async _resolveItem(context: ResolveContext, request: IProjectContentRequest): Promise<IResolvedImage> {
    const items: IIdentifiedItem<ItemTypeDefinition>[] = [];

    for (const item of context.project.getItemsByType(ProjectItemType.itemTypeBehavior)) {
      const file = await this.loadItemFile(item);
      const definition = file ? await ItemTypeDefinition.ensureOnFile(file) : undefined;

      if (definition?.id) {
        items.push({ id: definition.id, item, definition });
      }
    }

    const notes: string[] = [];
    const picked = this._pickByIdentifier(
      context,
      items,
      request.name,
      "item",
      "items",
      "Custom items are defined in behavior_packs/<pack>/items/. For a block's look, use contentType 'block'.",
      notes
    );
    const sources = [this.displayPath(picked.item)];

    const iconName = picked.definition.getIconTextureKey() ?? (await this._legacyItemIcon(context, picked.id));
    if (!iconName) {
      throw new ProjectContentRenderError(
        `${picked.id} (${this.displayPath(picked.item)}) has no minecraft:icon component, so it has no inventory icon. ` +
          'Add "minecraft:icon": "<texture name>" and a matching entry in resource_packs/<pack>/textures/item_texture.json.'
      );
    }

    const found = await this._findInCatalogs(
      context,
      context.project.getItemsByType(ProjectItemType.itemTextureJson),
      picked.item,
      async (catalogItem) => {
        const file = await this.loadItemFile(catalogItem);
        const catalog = file ? await ItemTextureCatalogDefinition.ensureOnFile(file) : undefined;
        return this.texturePathFromCatalogEntry(catalog?.data?.texture_data?.[iconName]);
      },
      `icon "${iconName}"`,
      notes
    );
    let texturePath = found?.value;

    if (found) {
      sources.push(this.displayPath(found.catalogItem));
    }

    texturePath = texturePath ?? (await context.vanillaItemTexturePath(iconName));
    if (!texturePath) {
      throw new ProjectContentRenderError(
        `${picked.id}'s icon is "${iconName}", but resource_packs/<pack>/textures/item_texture.json has no texture_data entry for it` +
          `${context.vanillaClause(", and it isn't a vanilla item texture")}. Add "${iconName}": { "textures": "textures/items/${iconName}" } to texture_data.`
      );
    }

    // The texture file comes from the same pack as the catalog entry that named it.
    const texture = await this._loadTexture(context, texturePath, notes, sources, found?.catalogItem ?? picked.item);
    const decoded = texture ? await this.decodeTexture(texture.data, texture.source) : undefined;

    if (!texture || !decoded) {
      throw new ProjectContentRenderError(
        texture
          ? `Couldn't read ${texture.source} as a PNG or TGA image.`
          : `${picked.id}'s icon texture ${texturePath} isn't in the resource pack${context.vanillaClause(
              " or vanilla Minecraft"
            )}. Add ${texturePath}.png to the resource pack, or point item_texture.json at an existing file.`
      );
    }

    if (await this._hasAttachable(context, picked.id)) {
      notes.push(
        `${picked.id} also has an attachable (a 3D model for holding or wearing it). Render it with contentType 'attachable'.`
      );
    }

    const icon = this._iconImage(this._firstFrame(decoded));
    const png = ImageCodecNode.encodeToPng(icon.pixels, icon.width, icon.height);
    if (!png) {
      throw new ProjectContentRenderError(`Couldn't encode the icon for ${picked.id}.`);
    }

    return {
      kind: "image",
      contentType: "item",
      label: picked.id,
      png,
      width: icon.width,
      height: icon.height,
      sources,
      notes,
    };
  }

  /** The icon from a 1.10-style resource pack item (resource_packs/<pack>/items/*.json). */
  private static async _legacyItemIcon(context: ResolveContext, id: string): Promise<string | undefined> {
    for (const item of context.project.getItemsByType(ProjectItemType.itemTypeLegacyResource)) {
      const data = (await this._readJson(item))?.["minecraft:item"];

      if (data?.description?.identifier === id) {
        const icon = data.components?.["minecraft:icon"];
        return typeof icon === "string" ? icon : typeof icon?.texture === "string" ? icon.texture : undefined;
      }
    }

    return undefined;
  }

  private static async _hasAttachable(context: ResolveContext, id: string): Promise<boolean> {
    for (const item of context.project.getItemsByType(ProjectItemType.attachableResourceJson)) {
      const file = await this.loadItemFile(item);

      if (file && (await AttachableResourceDefinition.ensureOnFile(file))?.id === id) {
        return true;
      }
    }

    return false;
  }

  /** Enlarges an icon by a whole-number factor onto the inventory slot color (or shrinks a huge one). */
  private static _iconImage(original: IDecodedImage): IDecodedImage {
    const longest = Math.max(original.width, original.height);
    const image =
      longest > MAX_ICON_SIZE
        ? this._scaleImage(
            original,
            Math.max(1, Math.round((original.width * MAX_ICON_SIZE) / longest)),
            Math.max(1, Math.round((original.height * MAX_ICON_SIZE) / longest))
          )
        : original;
    const scale = Math.max(1, Math.floor(ICON_TARGET_SIZE / Math.max(image.width, image.height)));
    const width = image.width * scale;
    const height = image.height * scale;
    const pixels = new Uint8Array(width * height * 4);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const from = (Math.floor(y / scale) * image.width + Math.floor(x / scale)) * 4;
        const to = (y * width + x) * 4;
        const alpha = image.pixels[from + 3] / 255;

        for (let channel = 0; channel < 3; channel++) {
          pixels[to + channel] = Math.round(
            image.pixels[from + channel] * alpha + ICON_BACKGROUND[channel] * (1 - alpha)
          );
        }

        pixels[to + 3] = 255;
      }
    }

    return { width, height, pixels };
  }

  private static async _resolveStructure(
    context: ResolveContext,
    request: IProjectContentRequest
  ): Promise<IResolvedStructure> {
    const project = context.project;
    const structures = project.items.filter((item) => this.isStructureItem(item));

    if (structures.length === 0) {
      throw new ProjectContentRenderError(
        `${context.projectLabel} has no .mcstructure files. Structures live in behavior_packs/<pack>/structures/.`
      );
    }

    let item: ProjectItem | undefined;
    const name = request.name?.trim();

    if (!name) {
      if (structures.length > 1) {
        throw new ProjectContentRenderError(
          `${context.projectLabel} has ${structures.length} structures. Pass name to choose one: ${this._listCandidates(
            structures.map((structure) => this.displayPath(structure))
          )}.`
        );
      }

      item = structures[0];
    } else {
      // "namespace:name" is how commands refer to structures/namespace/name.mcstructure.
      const isIdentifier = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/i.test(name) && !/^[a-z]:[\\/]/i.test(name);
      const search = isIdentifier ? name.replace(":", "/") : name;
      const withExtension = search.toLowerCase().endsWith(".mcstructure") ? search : search + ".mcstructure";

      item =
        this.findStructureItemByPath(project, withExtension) ??
        this.findStructureItemByPath(project, search) ??
        (isIdentifier ? this.findStructureItemByPath(project, name.substring(name.indexOf(":") + 1)) : undefined);

      if (!item) {
        throw new ProjectContentRenderError(
          `No structure named "${name}" in ${context.projectLabel}. Structures in this project: ${this._listCandidates(
            structures.map((structure) => this.displayPath(structure))
          )}.`
        );
      }
    }

    const data = await this.loadItemBytes(item);
    if (!data) {
      throw new ProjectContentRenderError(`Couldn't read ${this.displayPath(item)}.`);
    }

    const notes: string[] = [];
    if (project.getItemsByType(ProjectItemType.blockTypeBehavior).length > 0) {
      notes.push(
        "The structure viewer draws vanilla blocks, so this project's custom blocks may appear as placeholders. Render a custom block with contentType 'block'."
      );
    }

    return {
      kind: "structure",
      contentType: "structure",
      label: this.displayPath(item),
      structureData: data,
      sources: [this.displayPath(item)],
      notes,
    };
  }

  private static async _resolveModel(
    context: ResolveContext,
    request: IProjectContentRequest
  ): Promise<IResolvedModel> {
    const index = await context.geometryIndex();
    const name = request.name?.trim();
    const listed = () => this._listCandidates(index.map((entry) => `${entry.id} (${this.displayPath(entry.item)})`));

    if (index.length === 0) {
      throw new ProjectContentRenderError(
        `${context.projectLabel} has no geometry files. Models live in resource_packs/<pack>/models/ as .geo.json files.`
      );
    }

    let entry: IGeometryEntry | undefined;

    if (!name) {
      if (new Set(index.map((candidate) => candidate.item)).size > 1) {
        throw new ProjectContentRenderError(
          `${context.projectLabel} has ${index.length} geometries. Pass name to choose one: ${listed()}.`
        );
      }

      entry = index[0];
    } else if (!/\.json$/i.test(name) && (await context.findGeometry(name))) {
      // Any geometry identifier, namespaced ("minecraft:geometry.x") or not.
      entry = await context.findGeometry(name);
    } else {
      const item = this.findItemByPath(context.project, name, (candidate) => index.some((e) => e.item === candidate));
      entry = item ? index.find((candidate) => candidate.item === item) : undefined;
    }

    if (!entry) {
      throw new ProjectContentRenderError(
        `No geometry named "${name}" in ${context.projectLabel}. Geometries: ${listed()}.`
      );
    }

    const notes: string[] = [];
    const sources = [this.displayPath(entry.item)];
    const geometryJson = await this._projectGeometryJson(context, entry, notes, sources);
    if (!geometryJson) {
      throw new ProjectContentRenderError(
        `Couldn't read geometry ${this.clip(entry.id)} from ${this.displayPath(entry.item)}. Check that the file is valid geometry JSON.`
      );
    }

    let texture: IResolvedTexture | undefined;
    if (request.texturePath) {
      texture = await this._loadRequestedTexture(context, request.texturePath, sources);
    } else {
      texture = await this._findModelTexture(context, entry, notes, sources);
    }

    if (!texture && !request.texturePath) {
      notes.push(
        `No texture was found for ${entry.id}: no client entity or attachable in the project uses it, and no texture file has the same name. ` +
          "Pass texturePath to choose one."
      );
    }

    return {
      kind: "model",
      contentType: "model",
      label: entry.id,
      geometryId: entry.id,
      geometryJson,
      texture,
      sources,
      notes,
    };
  }

  /**
   * The texture of an entity or attachable that uses this geometry (the one its render controller
   * picks when that's this geometry), else one with the same base name.
   */
  private static async _findModelTexture(
    context: ResolveContext,
    entry: IGeometryEntry,
    notes: string[],
    sources: string[]
  ): Promise<IResolvedTexture | undefined> {
    const wanted = entry.id.toLowerCase();

    for (const kind of ["entity", "attachable"] as const) {
      const visuals = this.closestFirst(
        await this._loadClientVisuals(context, kind),
        (visual) => visual.item,
        entry.item
      );

      for (const visual of visuals) {
        if (Object.values(visual.geometry).some((geometryId) => geometryId.toLowerCase() === wanted)) {
          // The texture the entity's own render shows with this geometry, so the two previews agree;
          // for a geometry its default look doesn't use, the texture with the same key.
          const active = await this._chooseGeometryAndTexture(context, visual, []);
          const texturePath =
            active.geometryId?.toLowerCase() === wanted && active.texturePath
              ? active.texturePath
              : this._textureForGeometry(visual, entry.id);

          if (texturePath) {
            notes.push(`Used the texture that ${visual.id} pairs with this geometry.`);
            return this._loadTexture(context, texturePath, notes, sources, visual.item);
          }
        }
      }
    }

    const baseNames = new Set([
      path
        .basename(entry.item.projectPath ?? "")
        .replace(/\.(geo|geometry)\.json$/i, "")
        .replace(/\.json$/i, ""),
      entry.id
        .replace(/^geometry\./i, "")
        .split(".")
        .pop() ?? "",
    ]);

    for (const baseName of baseNames) {
      const sameName = context.project.items.filter(
        (item) =>
          item.itemType === ProjectItemType.texture &&
          path
            .basename(item.projectPath ?? "")
            .replace(TEXTURE_FILE_PATTERN, "")
            .toLowerCase() === baseName.toLowerCase()
      );
      const item = baseName ? this.closestFirst(sameName, (candidate) => candidate, entry.item)[0] : undefined;
      const data = item ? await this.loadItemBytes(item) : undefined;

      if (item && data) {
        this.checkTextureSize(data, this.displayPath(item));
        sources.push(this.displayPath(item));
        notes.push(`Used ${this.displayPath(item)} because it has the same name as the model.`);
        return { data, mimeType: this.textureMimeType(item.projectPath ?? ""), source: this.displayPath(item) };
      }
    }

    return undefined;
  }

  // ==========================================================================
  // Shared resolution helpers
  // ==========================================================================

  /**
   * Picks one candidate by identifier: an exact match, then a match on the part after the
   * namespace, then a file path. With no name, the only identifier there is. When several files
   * define the identifier (copies of a pack, for example), the shallowest one wins and `notes`
   * says so. Errors list the choices.
   */
  private static _pickByIdentifier<T extends { id: string; item: ProjectItem }>(
    context: ResolveContext,
    candidates: T[],
    name: string | undefined,
    noun: string,
    plural: string,
    hint: string,
    notes: string[]
  ): T {
    const ids = (entries: T[]) => [...new Set(entries.map((entry) => entry.id))];
    const list = (entries: T[]) => this._listCandidates(ids(entries));
    const choose = (matches: T[]) => {
      const [chosen] = this.closestFirst(matches, (match) => match.item);

      if (matches.length > 1) {
        notes.push(
          `${matches.length} files define ${chosen.id}; this used ${this.displayPath(chosen.item)}. ` +
            "To use another, pass its file path as name."
        );
      }

      return chosen;
    };

    if (candidates.length === 0) {
      throw new ProjectContentRenderError(`${context.projectLabel} has no ${plural}. ${hint}`);
    }

    const wanted = name?.trim();
    if (!wanted) {
      if (ids(candidates).length === 1) {
        return choose(candidates);
      }

      throw new ProjectContentRenderError(
        `${context.projectLabel} has ${ids(candidates).length} ${plural}. Pass name to choose one: ${list(candidates)}.`
      );
    }

    const exact = candidates.filter((candidate) => candidate.id.toLowerCase() === wanted.toLowerCase());
    if (exact.length > 0) {
      return choose(exact);
    }

    const loose = candidates.filter((candidate) => this._identifierMatches(candidate.id, wanted));
    if (ids(loose).length > 1) {
      throw new ProjectContentRenderError(
        `"${wanted}" matches ${ids(loose).length} ${plural}: ${list(loose)}. Pass the full identifier.`
      );
    }

    if (loose.length > 0) {
      notes.push(`"${wanted}" matched ${loose[0].id}.`);
      return choose(loose);
    }

    const byPath = this.findItemByPath(context.project, wanted, (item) =>
      candidates.some((candidate) => candidate.item === item)
    );
    const fromPath = byPath ? candidates.find((candidate) => candidate.item === byPath) : undefined;
    if (fromPath) {
      const search = this.normalizeSearchPath(context.project, wanted);
      if (
        !(fromPath.item.projectPath ?? "")
          .replace(/\\/g, "/")
          .toLowerCase()
          .endsWith("/" + search)
      ) {
        notes.push(
          `"${this.clip(wanted)}" matched part of the file name ${this.displayPath(fromPath.item)}, which defines ${fromPath.id}.`
        );
      }

      return fromPath;
    }

    throw new ProjectContentRenderError(
      `No ${noun} named "${wanted}" in ${context.projectLabel}. ${plural[0].toUpperCase() + plural.substring(1)} in this project: ${list(candidates)}.`
    );
  }

  /**
   * Orders entries nearest `owner` first (the longest shared path), then shallowest, so a pack's
   * own files win over copies elsewhere in the folder, such as other versions or build output.
   * Entries under `preferredRoots` (the packs `owner`'s pack depends on) come before all others.
   */
  static closestFirst<T>(
    entries: T[],
    itemOf: (entry: T) => ProjectItem,
    owner?: ProjectItem,
    preferredRoots: string[] = []
  ): T[] {
    const ownerPath = (owner?.projectPath ?? "").toLowerCase();
    const pathOf = (entry: T) => (itemOf(entry).projectPath ?? "").replace(/\\/g, "/").toLowerCase();
    const preferred = (itemPath: string) => (preferredRoots.some((root) => itemPath.startsWith(root)) ? 0 : 1);
    const shared = (itemPath: string) => {
      let length = 0;
      while (length < itemPath.length && itemPath[length] === ownerPath[length]) {
        length++;
      }
      return length;
    };

    return [...entries].sort((a, b) => {
      const pathA = pathOf(a);
      const pathB = pathOf(b);

      return (
        preferred(pathA) - preferred(pathB) ||
        shared(pathB) - shared(pathA) ||
        pathA.split("/").length - pathB.split("/").length ||
        pathA.length - pathB.length
      );
    });
  }

  /** True when `name` is the identifier, or names it without (or with another) namespace. */
  private static _identifierMatches(identifier: string, name: string): boolean {
    const shortName = (value: string) => value.substring(value.indexOf(":") + 1).toLowerCase();

    return identifier.toLowerCase() === name.trim().toLowerCase() || shortName(identifier) === shortName(name.trim());
  }

  private static _listCandidates(names: string[]): string {
    const unique = [...new Set(names)].sort();
    const shown = unique.slice(0, MAX_LISTED_CANDIDATES).join(", ");

    return unique.length > MAX_LISTED_CANDIDATES
      ? `${shown}, and ${unique.length - MAX_LISTED_CANDIDATES} more`
      : shown;
  }

  /** The viewer-ready JSON for a geometry: from the project if it's there, else vanilla Minecraft. */
  private static async _loadGeometryJson(
    context: ResolveContext,
    geometryId: string,
    owner: string,
    notes: string[],
    sources: string[],
    ownerItem: ProjectItem
  ): Promise<string> {
    const entry = await context.findGeometry(geometryId, ownerItem);

    if (entry) {
      const entrySources = [`${this.displayPath(entry.item)} (${entry.id})`];
      const json = await this._projectGeometryJson(context, entry, notes, entrySources);

      if (json) {
        sources.push(...entrySources);
        return json;
      }
    }

    const vanilla = await context.vanillaGeometry(geometryId);
    if (vanilla) {
      sources.push(`vanilla:${geometryId}`);
      notes.push(`${geometryId} isn't in the project, so Minecraft's vanilla geometry with that name was used.`);
      return this.geometryJsonFor(geometryId, applyLegacyBoneFields(vanilla));
    }

    const known = (await context.geometryIndex()).map((candidate) => candidate.id);
    throw new ProjectContentRenderError(
      `${owner} uses geometry "${geometryId}", but no geometry file in the project defines it` +
        `${context.vanillaClause(", and it isn't a vanilla Minecraft geometry")}. ` +
        (known.length > 0
          ? `Geometries in this project: ${this._listCandidates(known)}.`
          : "The project has no geometry files; add one under resource_packs/<pack>/models/.")
    );
  }

  /**
   * JSON with only `geometryId`, because the model viewer draws the first geometry in a file. It
   * doesn't combine a 1.8.0 child with its parents; _projectGeometryJson() does that first.
   */
  static selectGeometryJson(definition: ModelGeometryDefinition, geometryId: string): string | undefined {
    const data = definition.data as unknown as { [key: string]: unknown } | undefined;
    const wanted = geometryId.toLowerCase();

    if (!data) {
      return undefined;
    }

    const list = data["minecraft:geometry"];
    if (Array.isArray(list)) {
      const geometry = list.find(
        (candidate) => (candidate as IGeometry | undefined)?.description?.identifier?.toLowerCase() === wanted
      );

      return geometry
        ? JSON.stringify({ format_version: data["format_version"] ?? "1.12.0", "minecraft:geometry": [geometry] })
        : undefined;
    }

    const key = this._legacyGeometryKey(data, wanted);

    return key ? JSON.stringify({ format_version: data["format_version"] ?? "1.8.0", [key]: data[key] }) : undefined;
  }

  /**
   * The JSON to draw for a project geometry: only that geometry, and for a 1.8.0
   * "geometry.child:geometry.parent" key, the child combined with its parent chain. Each parent is
   * found like any geometry (the nearest file first), then in vanilla Minecraft, and is added to
   * `sources`.
   */
  private static async _projectGeometryJson(
    context: ResolveContext,
    entry: IGeometryEntry,
    notes: string[],
    sources: string[]
  ): Promise<string | undefined> {
    const legacy = this._legacyGeometry(entry);
    if (!legacy) {
      return this.selectGeometryJson(entry.definition, entry.id);
    }

    if (!legacy.parentId) {
      return this.geometryJsonFor(entry.id, applyLegacyBoneFields(legacy.geometry));
    }

    const geometry = await this._inheritedGeometry(context, entry, notes, sources, [entry.id.toLowerCase()]);

    return geometry ? this.geometryJsonFor(entry.id, applyLegacyBoneFields(geometry)) : undefined;
  }

  /** A project geometry with its 1.8.0 parent chain combined in. `chain` lists the ids on the way here. */
  private static async _inheritedGeometry(
    context: ResolveContext,
    entry: IGeometryEntry,
    notes: string[],
    sources: string[],
    chain: string[]
  ): Promise<IGeometry | undefined> {
    const own = this._legacyGeometry(entry);

    if (!own) {
      return entry.definition.getById(entry.id);
    }

    const parentId = own.parentId;
    if (!parentId) {
      return own.geometry;
    }

    if (chain.includes(parentId.toLowerCase())) {
      notes.push(
        `${entry.id}'s parent geometries loop back to ${parentId}, so only ${entry.id}'s own bones were drawn.`
      );
      return own.geometry;
    }

    if (chain.length >= MAX_INHERITANCE_DEPTH) {
      notes.push(
        `${entry.id} inherits through more than ${MAX_INHERITANCE_DEPTH} parent geometries, so the chain stops at ${parentId}.`
      );
      return own.geometry;
    }

    let parent: IGeometry | undefined;
    const parentEntry = await context.findGeometry(parentId, entry.item);

    if (parentEntry) {
      sources.push(`${this.displayPath(parentEntry.item)} (${parentEntry.id})`);
      parent = await this._inheritedGeometry(context, parentEntry, notes, sources, [...chain, parentId.toLowerCase()]);
    } else {
      parent = await context.vanillaGeometry(parentId);

      if (parent) {
        sources.push(`vanilla:${parentId}`);
        notes.push(`${parentId} isn't in the project, so Minecraft's vanilla geometry with that name was used.`);
      }
    }

    if (!parent) {
      notes.push(
        `${entry.id} inherits bones from ${parentId}, which isn't in the project` +
          `${context.vanillaClause(" or vanilla Minecraft")}, so only ${entry.id}'s own bones were drawn.`
      );
      return own.geometry;
    }

    return inheritLegacyGeometry(parent, own.geometry);
  }

  /** A 1.8.0 geometry's own definition, and the parent its key names. Undefined for 1.12.0+ files. */
  private static _legacyGeometry(entry: IGeometryEntry): { geometry: IGeometry; parentId?: string } | undefined {
    const data = entry.definition.data as unknown as { [key: string]: unknown } | undefined;
    const key = data && !data["minecraft:geometry"] ? this._legacyGeometryKey(data, entry.id.toLowerCase()) : undefined;

    if (!data || !key) {
      return undefined;
    }

    const separator = key.indexOf(":");

    return {
      geometry: data[key] as IGeometry,
      parentId: separator > 0 ? key.substring(separator + 1).trim() || undefined : undefined,
    };
  }

  /** The key of a 1.8.0 geometry, which may end with ":" and the parent's identifier. */
  private static _legacyGeometryKey(data: { [key: string]: unknown }, lowerCaseId: string): string | undefined {
    return Object.keys(data).find(
      (candidate) => candidate !== "format_version" && candidate.toLowerCase().split(":")[0] === lowerCaseId
    );
  }

  /** Wraps a single geometry object in the file format its shape belongs to. */
  static geometryJsonFor(geometryId: string, geometry: IGeometry): string {
    return geometry.description
      ? JSON.stringify({ format_version: "1.12.0", "minecraft:geometry": [geometry] })
      : JSON.stringify({ format_version: "1.8.0", [geometryId]: geometry });
  }

  /**
   * Looks a key up in catalogs (terrain_texture.json, item_texture.json, or blocks.json) for content
   * in `owner`'s behavior pack. Catalogs in the resource packs its manifest depends on come first,
   * then the nearest. When nothing links the pack to a resource pack and catalogs in several packs
   * define the key, a note says which one was used rather than passing it off as the only one.
   */
  private static async _findInCatalogs<T>(
    context: ResolveContext,
    catalogItems: ProjectItem[],
    owner: ProjectItem,
    read: (catalogItem: ProjectItem) => Promise<T | undefined>,
    what: string,
    notes: string[]
  ): Promise<{ value: T; catalogItem: ProjectItem } | undefined> {
    const linked = await context.linkedPackRoots(owner);
    const definers = new Map<string, ProjectItem>();
    let found: { value: T; catalogItem: ProjectItem } | undefined;

    for (const catalogItem of this.closestFirst(catalogItems, (item) => item, owner, linked)) {
      const value = await read(catalogItem);
      if (value === undefined) {
        continue;
      }

      found = found ?? { value, catalogItem };
      const root = (await context.packRootOf(catalogItem)) ?? this.displayPath(catalogItem);
      if (!definers.has(root)) {
        definers.set(root, catalogItem);
      }

      if (linked.length > 0) {
        break;
      }
    }

    const ownRoot = await context.packRootOf(owner);
    const foundRoot = found ? await context.packRootOf(found.catalogItem) : undefined;

    if (found && linked.length > 0 && !(foundRoot && linked.includes(foundRoot))) {
      notes.push(
        `The resource packs that ${this.displayPath(owner)}'s pack depends on don't define ${what}, ` +
          `so ${this.displayPath(found.catalogItem)} from another pack was used.`
      );
    } else if (found && linked.length === 0 && definers.size > 1 && !(ownRoot && definers.has(ownRoot))) {
      notes.push(
        `Several resource packs define ${what}: ${[...definers.values()].map((item) => this.displayPath(item)).join(", ")}. ` +
          `Used ${this.displayPath(found.catalogItem)}, because ${this.displayPath(owner)} is in a pack whose manifest ` +
          "doesn't list one of them as a dependency."
      );
    }

    return found;
  }

  /** A terrain_texture.json name (from material instances or blocks.json) → texture. */
  private static async _loadTerrainTexture(
    context: ResolveContext,
    textureName: string,
    owner: string,
    notes: string[],
    sources: string[],
    ownerItem: ProjectItem,
    missing?: Set<string>
  ): Promise<IResolvedTexture | undefined> {
    const found = await this._findInCatalogs(
      context,
      context.project.getItemsByType(ProjectItemType.terrainTextureCatalogResourceJson),
      ownerItem,
      async (catalogItem) => {
        const file = await this.loadItemFile(catalogItem);
        const catalog = file ? await TerrainTextureCatalogDefinition.ensureOnFile(file) : undefined;
        return this.texturePathFromCatalogEntry(catalog?.getTexture(textureName));
      },
      `texture "${textureName}"`,
      notes
    );
    let texturePath = found?.value;

    if (found) {
      const catalogPath = this.displayPath(found.catalogItem);
      if (!sources.includes(catalogPath)) {
        sources.push(catalogPath);
      }
    }

    texturePath = texturePath ?? (await context.vanillaTerrainTexturePath(textureName));
    if (!texturePath) {
      const problem =
        `${owner} uses texture "${textureName}", but resource_packs/<pack>/textures/terrain_texture.json has no texture_data entry for it` +
        `${context.vanillaClause(", and it isn't a vanilla block texture")}.`;
      missing?.add(problem);
      notes.push(problem);
      return undefined;
    }

    const problemCount = notes.length;
    // The texture file comes from the same pack as the catalog entry that named it.
    const texture = await this._loadTexture(context, texturePath, notes, sources, found?.catalogItem ?? ownerItem);
    if (!texture && notes.length > problemCount) {
      missing?.add(notes[notes.length - 1]);
    }

    return texture;
  }

  /** A Minecraft texture path ("textures/entity/goblin") → bytes from the project, else vanilla. */
  private static async _loadTexture(
    context: ResolveContext,
    texturePath: string,
    notes: string[],
    sources: string[],
    owner?: ProjectItem
  ): Promise<IResolvedTexture | undefined> {
    const item = context.findTextureItem(texturePath, owner);
    const data = item ? await this.loadItemBytes(item) : undefined;

    if (item && data) {
      const source = this.displayPath(item);
      this.checkTextureSize(data, source);
      if (!sources.includes(source)) {
        sources.push(source);
      }

      // A texture path can be met by any pack in the game's stack, but say so when it isn't the
      // resource pack of the file that named it (a catalog or client entity), in case that's a mistake.
      const ownerPack = await context.resourcePackRootOf(owner);
      if (owner && ownerPack && ownerPack !== (await context.packRootOf(item))) {
        notes.push(
          `${texturePath} isn't in the resource pack of ${this.displayPath(owner)}, so ${source} from another pack was used.`
        );
      }

      return { data, mimeType: this.textureMimeType(item.projectPath ?? ""), source };
    }

    const vanilla = await context.vanillaTexture(texturePath);
    if (vanilla) {
      const source = `vanilla:${texturePath.replace(TEXTURE_FILE_PATTERN, "")}`;
      this.checkTextureSize(vanilla, source);
      if (!sources.includes(source)) {
        sources.push(source);
        notes.push(`${texturePath} isn't in the project, so Minecraft's vanilla texture at that path was used.`);
      }
      return { data: vanilla, mimeType: "image/png", source };
    }

    notes.push(
      `Texture ${texturePath} isn't in the project${context.vanillaClause(" or vanilla Minecraft")}, ` +
        `so it's drawn without a texture. Add ${texturePath.replace(TEXTURE_FILE_PATTERN, "")}.png to the resource pack.`
    );
    return undefined;
  }

  /** The `texturePath` argument: an image file in the project, by path or Minecraft texture path. */
  private static async _loadRequestedTexture(
    context: ResolveContext,
    texturePath: string,
    sources: string[]
  ): Promise<IResolvedTexture> {
    const search = this.normalizeSearchPath(context.project, texturePath);
    const pathOf = (item: ProjectItem) => (item.projectPath ?? "").replace(/\\/g, "/").toLowerCase();
    const images = context.project.items.filter((item) => TEXTURE_FILE_PATTERN.test(item.projectPath ?? ""));
    // The file at exactly that project-relative path wins over a nested copy whose path ends with it.
    const exact =
      images.find((item) => pathOf(item) === "/" + search) ??
      this.closestFirst(
        images.filter((item) => pathOf(item).endsWith("/" + search)),
        (item) => item
      )[0];
    const item = exact ?? context.findTextureItem(search);
    const data = item ? await this.loadItemBytes(item) : undefined;

    if (!item || !data) {
      throw new ProjectContentRenderError(
        `texturePath "${texturePath}" isn't an image file in the project. Use a path inside the project folder, such as resource_packs/<pack>/textures/entity/<name>.png.`
      );
    }

    sources.push(this.displayPath(item));
    this.checkTextureSize(data, this.displayPath(item));
    return { data, mimeType: this.textureMimeType(item.projectPath ?? ""), source: this.displayPath(item) };
  }

  /** The first texture path in a terrain_texture.json or item_texture.json texture_data entry. */
  static texturePathFromCatalogEntry(entry: unknown): string | undefined {
    const firstPath = (value: unknown): string | undefined => {
      if (typeof value === "string") {
        return value || undefined;
      }

      if (Array.isArray(value)) {
        for (const element of value) {
          const found = firstPath(element);
          if (found) {
            return found;
          }
        }

        return undefined;
      }

      if (value && typeof value === "object") {
        const node = value as { path?: unknown; variations?: unknown };
        return typeof node.path === "string" ? node.path : firstPath(node.variations);
      }

      return undefined;
    };

    return firstPath((entry as { textures?: unknown } | undefined)?.textures);
  }

  static async decodeTexture(data: Uint8Array, source = "The texture"): Promise<IDecodedImage | undefined> {
    this.checkTextureSize(data, source);

    if (ImageCodec.isPngData(data)) {
      this.checkPngChunks(data, source);
      this.checkInterlacedPngData(data, source);
      return ImageCodecNode.decodePng(data);
    }

    return ImageCodec.isTgaData(data) ? ImageCodec.decodeTga(data) : undefined;
  }

  /** Width and height from a PNG or TGA header, without decoding the image. */
  static textureDimensions(data: Uint8Array): { width: number; height: number } | undefined {
    if (ImageCodec.isPngData(data)) {
      // The signature (8 bytes), then the IHDR chunk's length and type (8), then width and height.
      if (data.length < 24 || String.fromCharCode(...data.subarray(12, 16)) !== "IHDR") {
        return undefined;
      }

      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      return { width: view.getUint32(16), height: view.getUint32(20) };
    }

    if (ImageCodec.isTgaData(data)) {
      return { width: data[12] | (data[13] << 8), height: data[14] | (data[15] << 8) };
    }

    if (data.length > 2 && data[0] === 0xff && data[1] === 0xd8) {
      return this._jpegDimensions(data);
    }

    return undefined;
  }

  /** Width and height from a JPEG's start-of-frame segment, which comes before the image data. */
  private static _jpegDimensions(data: Uint8Array): { width: number; height: number } | undefined {
    let offset = 2;

    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) {
        return undefined;
      }

      const marker = data[offset + 1];
      if (marker === 0xff) {
        offset++;
        continue;
      }

      // Start-of-frame markers are C0 to CF, except C4, C8, and CC, which are other segments.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return {
          height: (data[offset + 5] << 8) | data[offset + 6],
          width: (data[offset + 7] << 8) | data[offset + 8],
        };
      }

      offset += 2 + ((data[offset + 2] << 8) | data[offset + 3]);
    }

    return undefined;
  }

  /**
   * The size checks read the first IHDR chunk, but pngjs uses the last one it sees, so a PNG must
   * have exactly one IHDR, first, for those checks to describe what gets decoded. The IHDR must
   * also be 13 bytes with a color type and bit depth the PNG spec allows, which the inflate limit
   * in checkInterlacedPngData() is computed from, and a palette (PLTE) and its transparency (tRNS)
   * must fit PNG's 256 entries, because pngjs allocates per entry without that limit.
   */
  static checkPngChunks(data: Uint8Array, source: string) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const colorType = data[25];
    const validHeader =
      data.length >= 33 && view.getUint32(8) === 13 && (PNG_BIT_DEPTHS[colorType] ?? []).includes(data[24]);
    let headers = 0;
    let palettes = 0;
    let validChunks = true;
    let firstType: string | undefined;

    for (let offset = 8; offset + 8 <= data.length; ) {
      const length = view.getUint32(offset);
      const type = String.fromCharCode(...data.subarray(offset + 4, offset + 8));
      firstType ??= type;
      if (type === "IHDR") {
        headers++;
      } else if (type === "PLTE") {
        // pngjs keeps an array per palette entry without PNG's 256-entry limit.
        palettes++;
        validChunks &&= length > 0 && length % 3 === 0 && length <= 256 * 3;
      } else if (type === "tRNS") {
        validChunks &&= length <= 256;
      } else if (type === "IEND") {
        break;
      }
      offset += 12 + length;
    }

    if (firstType !== "IHDR" || headers !== 1 || !validHeader || palettes > 1 || !validChunks) {
      throw new ProjectContentRenderError(
        `${source} isn't a well-formed PNG (it needs exactly one valid IHDR header, first, and at most one palette of up to 256 colors), so it wasn't read. Save it again with an image editor.`
      );
    }
  }

  /**
   * pngjs inflates an interlaced PNG without an output limit, so a small file could expand to
   * gigabytes and stop the process. This inflates its image data once with the limit its header
   * implies, and refuses the file when more comes out. Non-interlaced PNGs are already bounded.
   */
  static checkInterlacedPngData(data: Uint8Array, source: string) {
    if (data.length < 29 || data[28] !== 1) {
      return;
    }

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    const bitsPerPixel = (PNG_CHANNELS[data[25]] ?? 4) * Math.min(data[24], 16);
    let limit = 0;

    for (const [firstColumn, firstRow, columnStep, rowStep] of ADAM7_PASSES) {
      const columns = Math.ceil((width - firstColumn) / columnStep);
      const rows = Math.ceil((height - firstRow) / rowStep);
      if (columns > 0 && rows > 0) {
        limit += rows * (1 + Math.ceil((columns * bitsPerPixel) / 8));
      }
    }

    const imageData: Uint8Array[] = [];
    for (let offset = 8; offset + 8 <= data.length; ) {
      const length = view.getUint32(offset);
      const type = String.fromCharCode(...data.subarray(offset + 4, offset + 8));
      if (type === "IDAT") {
        imageData.push(data.subarray(offset + 8, offset + 8 + length));
      } else if (type === "IEND") {
        break;
      }
      offset += 12 + length;
    }

    try {
      zlib.inflateSync(Buffer.concat(imageData), {
        maxOutputLength: Math.max(Math.min(limit, MAX_PNG_INFLATED_BYTES), 1),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
        throw new ProjectContentRenderError(
          `${source} holds more image data than its ${width}×${height} size needs, so it wasn't read. Save it again with an image editor.`
        );
      }
      // Other damage is left for the decoder to report.
    }
  }

  /**
   * Throws a ProjectContentRenderError for a texture file larger than a preview reads, judged by
   * its byte size and the dimensions in its header. Returns the dimensions when the header has them.
   */
  static checkTextureSize(data: Uint8Array, source: string): { width: number; height: number } | undefined {
    if (data.length > MAX_TEXTURE_BYTES) {
      throw new ProjectContentRenderError(
        `${source} is ${Math.ceil(data.length / (1024 * 1024))} MB, which is more than a preview reads ` +
          `(${MAX_TEXTURE_BYTES / (1024 * 1024)} MB). Make the texture smaller to preview it.`
      );
    }

    const size = this.textureDimensions(data);

    if (
      size &&
      (size.width > MAX_TEXTURE_SIDE || size.height > MAX_TEXTURE_SIDE || size.width * size.height > MAX_TEXTURE_PIXELS)
    ) {
      throw new ProjectContentRenderError(
        `${source} is ${size.width}×${size.height} pixels, which is more than a preview reads ` +
          `(${MAX_TEXTURE_PIXELS / (1024 * 1024)} megapixels, such as ${Math.sqrt(MAX_TEXTURE_PIXELS)}×` +
          `${Math.sqrt(MAX_TEXTURE_PIXELS)}, and at most ${MAX_TEXTURE_SIDE} pixels on a side). ` +
          "Make the texture smaller to preview it."
      );
    }

    return size;
  }

  static isStructureItem(item: ProjectItem): boolean {
    return (item.projectPath ?? "").toLowerCase().endsWith(".mcstructure");
  }

  /**
   * Text from the project, such as a Molang condition, cut to a length a message can repeat. An
   * add-on controls it, so it shouldn't be able to flood the tool result.
   */
  static clip(text: string, max = MAX_ECHOED_TEXT): string {
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  }

  /** A project path without the leading slash, as people write it. */
  static displayPath(item: ProjectItem): string {
    return (item.projectPath ?? item.name).replace(/\\/g, "/").replace(/^\/+/, "");
  }

  /** Loads a project file, or undefined when it can't be read or is larger than a preview reads. */
  static async loadItemFile(item: ProjectItem): Promise<IFile | undefined> {
    const size = this._sizeOverLimit(item);
    if (size !== undefined) {
      Log.debug(`Skipped ${item.projectPath}: ${size} bytes is more than a preview reads.`);
      return undefined;
    }

    try {
      await item.loadContent();
      const file = item.primaryFile ?? undefined;

      if (file && !file.isContentLoaded) {
        await file.loadContent();
      }

      return file;
    } catch (error) {
      Log.debug(`Couldn't load ${item.projectPath}: ${String(error)}`);
      return undefined;
    }
  }

  /** Loads a texture or structure. Throws ProjectContentRenderError when it's larger than a preview reads. */
  static async loadItemBytes(item: ProjectItem): Promise<Uint8Array | undefined> {
    const size = this._sizeOverLimit(item);
    if (size !== undefined) {
      throw new ProjectContentRenderError(
        `${this.displayPath(item)} is ${Math.ceil(size / (1024 * 1024))} MB, which is more than a preview reads ` +
          `(${MAX_FILE_BYTES / (1024 * 1024)} MB).`
      );
    }

    const content = (await this.loadItemFile(item))?.content;
    return content instanceof Uint8Array ? content : undefined;
  }

  /**
   * The size of an item's file on disk when it's larger than MAX_FILE_BYTES, checked before any of it
   * is read. Undefined when it's within the limit or isn't a file in the project folder.
   */
  private static _sizeOverLimit(item: ProjectItem): number | undefined {
    // An archive member ("pack.mcpack#textures/x.png") has no file of its own, so stat fails below;
    // a file whose name contains "#" is checked like any other.
    const root = item.project.projectFolder?.fullPath;
    if (!root || !item.projectPath) {
      return undefined;
    }

    try {
      const size = fs.statSync(path.join(root, item.projectPath)).size;
      return size > MAX_FILE_BYTES ? size : undefined;
    } catch {
      return undefined;
    }
  }

  private static async _readJson(item: ProjectItem): Promise<any> {
    if (this._sizeOverLimit(item) !== undefined) {
      return undefined;
    }

    try {
      return await item.getContentAsJson();
    } catch {
      return undefined;
    }
  }

  private static _stringMap(value: unknown): { [key: string]: string } {
    const result: { [key: string]: string } = {};

    if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        if (typeof entry === "string" && entry) {
          result[key] = entry;
        }
      }
    }

    return result;
  }

  /**
   * Render controllers, which a client entity lists as strings or as { "<id>": "<condition>" }. An
   * empty condition is no condition.
   */
  private static _renderControllerEntries(value: unknown): IRenderControllerEntry[] {
    const entries: IRenderControllerEntry[] = [];

    for (const entry of Array.isArray(value) ? value : []) {
      if (typeof entry === "string") {
        entries.push({ id: entry });
      } else if (entry && typeof entry === "object") {
        for (const [id, condition] of Object.entries(entry)) {
          const text = typeof condition === "string" ? condition.trim() : String(Number(condition));
          entries.push({ id, condition: text === "" ? undefined : text });
        }
      }
    }

    return entries;
  }

  // ==========================================================================
  // Rendering
  // ==========================================================================

  /**
   * Draws resolved content to a PNG. Models and structures are served as temporary content and
   * captured in the matching viewer with the CLI's render presentation; item icons are already
   * images. Throws ProjectContentRenderError when the renderer returns no image.
   */
  static async render(
    content: ResolvedProjectContent,
    session: IProjectContentRenderSession | undefined,
    options: IProjectContentRenderOptions
  ): Promise<Uint8Array> {
    if (content.kind === "image") {
      return content.png;
    }

    if (!session) {
      throw new Error("Rendering a model or structure needs an HTTP server and a headless renderer.");
    }

    // Unguessable URLs: under `mct serve`, the preview server is the one serve hosts, which isn't always loopback-only.
    const token = randomUUID();
    const registered: string[] = [];
    const serve = (url: string, data: string | Uint8Array, contentType: string) => {
      session.httpServer.registerTempContent(url, data, contentType);
      registered.push(url);
      return url;
    };

    try {
      let viewerUrl: string;
      let renderWaitTime: number;

      if (content.kind === "model") {
        const geometryUrl = serve(`/temp/render-${token}.geo.json`, content.geometryJson, "application/json");
        const textureUrl = content.texture
          ? serve(
              `/temp/render-${token}-texture.${content.texture.mimeType.split("/")[1]}`,
              content.texture.data,
              content.texture.mimeType
            )
          : undefined;

        viewerUrl = this.modelViewerUrl(geometryUrl, textureUrl, false);
        renderWaitTime = MODEL_RENDER_WAIT_MS;
      } else {
        const structureUrl = serve(
          `/temp/render-${token}.mcstructure`,
          content.structureData,
          "application/octet-stream"
        );

        viewerUrl = this.structureViewerUrl(structureUrl, true);
        renderWaitTime = STRUCTURE_RENDER_WAIT_MS;
      }

      const result = await session.renderer.renderModel(viewerUrl, {
        presentation: options.presentation,
        width: options.width,
        height: options.height,
        renderWaitTime,
        canvasTimeout: CANVAS_TIMEOUT_MS,
      });

      if (!result.imageData) {
        throw new ProjectContentRenderError(
          `The headless browser couldn't draw ${content.label}: ${result.error ?? "it returned no image"}.`
        );
      }

      return result.imageData;
    } finally {
      for (const url of registered) {
        session.httpServer.unregisterTempContent(url);
      }
    }
  }
}

/** The parts of a client entity or attachable description that rendering reads. */
interface IClientVisualDescription {
  identifier?: string;
  geometry?: unknown;
  textures?: unknown;
  render_controllers?: unknown;
}
