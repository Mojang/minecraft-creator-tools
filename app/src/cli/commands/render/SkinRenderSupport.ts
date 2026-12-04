// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import { randomUUID } from "crypto";
import Project from "../../../app/Project";
import type ProjectItem from "../../../app/ProjectItem";
import { ProjectItemType } from "../../../app/IProjectItemData";
import { RenderPresentationOptions } from "../../../app/RenderPresentation";
import ImageCodecNode from "../../../local/ImageCodecNode";
import PlaywrightPageRenderer from "../../../local/PlaywrightPageRenderer";
import ServerManager, { ServerManagerFeatures } from "../../../local/ServerManager";
import type HttpServer from "../../../local/HttpServer";
import LocalUtilities, { UNSAFE_PORTS } from "../../../local/LocalUtilities";
import NodeFolder from "../../../local/NodeFolder";
import { Skin, SkinModelTarget } from "../../../minecraft/skins/Skin";
import { getModelTargetGeometry } from "../../../minecraft/skins/Skin";
import { validateSkinPackJson } from "../../../minecraft/skins/SkinPack";
import Utilities from "../../../core/Utilities";
import { ICommandContext, ErrorCodes } from "../../core/ICommandContext";
import { getRenderGpuOptions } from "./RenderGpuOptions";
import { createSkinGeometry } from "./SkinGeometry";

export interface ISkinRenderOptions {
  presentation: RenderPresentationOptions;
  port: number;
  width: number;
  height: number;
  renderWaitMs: number;
  canvasTimeoutMs: number;
}

export interface IResolvedSkin {
  catalogPath: string;
  packName: string;
  skin: Skin;
  textureData: Uint8Array;
  /** On-disk files of the project (and its input package) this skin came from; renders never replace them. */
  sourcePaths?: string[];
}

/** The host file-system queries output planning needs, injected so planning stays testable. */
export interface ISkinRenderFileSystem {
  /** What exists at a host path: a file, a directory, or nothing. */
  kind(hostPath: string): "file" | "directory" | undefined;
  /** The canonical path of an existing host path, with links and aliases such as /tmp resolved. */
  realpath(hostPath: string): string;
}

const hostFileSystem: ISkinRenderFileSystem = {
  kind(hostPath) {
    try {
      return fs.statSync(hostPath).isDirectory() ? "directory" : "file";
    } catch {
      return undefined;
    }
  },
  realpath: (hostPath) => fs.realpathSync.native(hostPath),
};

/**
 * A comparison key for a host path: the canonical form of its nearest existing ancestor plus the
 * rest of the path, folded to lower case on macOS and Windows, whose volumes are case-insensitive
 * by default. Two spellings of one file, such as /tmp/a.png and /private/tmp/a.png, share a key.
 */
function pathKey(hostPath: string, fileSystem: ISkinRenderFileSystem): string {
  let existing = hostPath;
  const rest: string[] = [];
  while (!fileSystem.kind(existing) && path.dirname(existing) !== existing) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  let canonical = existing;
  try {
    canonical = fileSystem.realpath(existing);
  } catch {
    // Compare the path as written when it can't be resolved.
  }
  const key = path.join(canonical, ...rest);
  return process.platform === "win32" || process.platform === "darwin" ? key.toLowerCase() : key;
}

/** Windows treats CON, AUX, NUL, and similar names as devices, even with an extension after a dot. */
function avoidWindowsDeviceName(name: string): string {
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? name.replace(/^[^.]*/, "$&_") : name;
}

/** The texture and cape entries of a skin catalog; skins is undefined when the catalog couldn't be read. */
export interface ISkinCatalogReferences {
  catalogPath: string;
  skins?: { texture?: unknown; cape?: unknown }[];
}

/**
 * Host paths a render must never replace: the package the project was read from, and the files its
 * skin packs are made of. Earlier renders saved in the project are images too, so among images only
 * the textures and capes some catalog uses, and pack icons, count; an earlier render can still be
 * replaced with --force. If any catalog couldn't be read, every image counts.
 */
export function packSourcePaths(
  items: { projectPath?: string | null }[],
  catalogs: ISkinCatalogReferences[],
  hostRoot: string | undefined,
  packages: (string | undefined)[]
): string[] {
  const sources = packages.filter((value): value is string => !!value).map((value) => path.resolve(value));
  if (!hostRoot) return sources;
  const used = new Set<string>();
  const allImagesUsed = catalogs.some((catalog) => !catalog.skins);
  for (const catalog of catalogs) {
    const catalogFolder = path.posix.dirname(catalog.catalogPath);
    for (const skin of catalog.skins ?? []) {
      for (const texture of [skin.texture, skin.cape]) {
        if (typeof texture === "string" && texture) {
          used.add(normalizeProjectPath(path.posix.join(catalogFolder, texture)).toLowerCase());
        }
      }
    }
  }
  for (const item of items) {
    if (!item.projectPath) continue;
    const projectPath = normalizeProjectPath(item.projectPath);
    const isImage = /\.(png|jpe?g|tga)$/i.test(projectPath);
    const isPackImage =
      allImagesUsed || used.has(projectPath.toLowerCase()) || /^pack_icon\./i.test(path.posix.basename(projectPath));
    if (!isImage || isPackImage) {
      sources.push(path.join(hostRoot, projectPath));
    }
  }
  return sources;
}

/** Reads the texture references of every catalog in the project; an unreadable one has no skins list. */
async function readCatalogReferences(
  catalogs: ProjectItem[],
  selected: ISkinCatalogReferences
): Promise<ISkinCatalogReferences[]> {
  const references = [selected];
  for (const catalog of catalogs) {
    const catalogPath = normalizeProjectPath(catalog.projectPath!);
    if (catalogPath === selected.catalogPath) continue;
    let skins: unknown;
    try {
      await catalog.loadContent();
      const file = catalog.getFile();
      await file?.loadContent();
      if (typeof file?.content === "string") skins = JSON.parse(Utilities.fixJsonContent(file.content))?.skins;
    } catch {
      skins = undefined;
    }
    references.push({
      catalogPath,
      skins: Array.isArray(skins) ? skins.filter((skin) => skin && typeof skin === "object") : undefined,
    });
  }
  return references;
}

export interface ISkinRenderRequest {
  outputPath: string;
  resolved: IResolvedSkin;
}

interface ISkinRenderCleanupRenderer {
  close(): Promise<unknown>;
}

interface ISkinRenderCleanupServer {
  clearTempContent(): void;
  stop(reason: string): Promise<unknown>;
}

interface ISkinRenderCleanupContext {
  log: { warn(message: string): void };
  setExitCode(code: number): void;
}

function normalizeProjectPath(value: string): string {
  const normalized = path.posix.normalize(value.replace(/\\/g, "/")).replace(/^\/+/, "");
  return normalized === "." ? "" : normalized;
}

function sanitizeFileName(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return sanitized || "skin";
}

function requestedProjectPath(project: Project, requestedPath: string): string {
  let normalized = normalizeProjectPath(requestedPath).toLowerCase();
  const projectRoot = normalizeProjectPath(project.projectFolder?.fullPath ?? "")
    .replace(/\/+$/, "")
    .toLowerCase();
  if (projectRoot && normalized.startsWith(projectRoot + "/")) {
    normalized = normalized.substring(projectRoot.length + 1);
  }
  return normalized;
}

interface ISkinCatalog {
  catalogPath: string;
  sourcePaths: string[];
  packName: string;
  skins: Skin[];
}

async function loadCatalog(
  context: ICommandContext,
  project: Project,
  requestedPath: string
): Promise<ISkinCatalog | undefined> {
  await project.inferProjectItemsFromFiles();
  const catalogs = project.items.filter(
    (item) => item.itemType === ProjectItemType.skinCatalogJson && item.projectPath
  );
  // An exact project-relative path wins; a suffix such as "skins.json" is a fallback that must be unambiguous.
  const requested = requestedProjectPath(project, requestedPath);
  const candidatePath = (candidate: (typeof catalogs)[number]) =>
    normalizeProjectPath(candidate.projectPath!).toLowerCase();
  const exact = catalogs.filter((candidate) => candidatePath(candidate) === requested);
  const matches =
    exact.length > 0 ? exact : catalogs.filter((candidate) => candidatePath(candidate).endsWith("/" + requested));
  if (matches.length === 0) {
    context.log.error(`Could not find skin catalog matching: ${requestedPath}`);
    if (catalogs.length > 0) {
      context.log.info("Available skin catalogs:");
      for (const catalog of catalogs) context.log.info(`  - ${catalog.projectPath}`);
    }
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  if (matches.length > 1) {
    context.log.error(
      `Skin catalog path '${requestedPath}' matches multiple files; use the full project-relative path.`
    );
    context.log.info("Matching skin catalogs:");
    for (const catalog of matches) context.log.info(`  - ${catalog.projectPath}`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  const item = matches[0];

  await item.loadContent();
  const file = item.getFile();
  if (!file) {
    context.log.error(`Could not load skin catalog: ${item.projectPath}`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  await file.loadContent();
  if (typeof file.content !== "string") {
    context.log.error(`Skin catalog is not a text JSON file: ${item.projectPath}`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }

  try {
    const [data, errors] = validateSkinPackJson(JSON.parse(Utilities.fixJsonContent(file.content)));
    if (!data) {
      const details = errors.map((error) => error.message).join("; ");
      throw new Error(details || "The file does not match the skin-pack schema.");
    }
    const catalogPath = normalizeProjectPath(item.projectPath!);
    const folder = project.projectFolder;
    const references = await readCatalogReferences(catalogs, { catalogPath, skins: data.skins });
    for (const unreadable of references.filter((reference) => !reference.skins)) {
      context.log.warn(
        `Could not read skin catalog ${unreadable.catalogPath}, so every image in the project is treated as an input.`
      );
    }
    return {
      catalogPath,
      sourcePaths: packSourcePaths(
        project.items,
        references,
        folder instanceof NodeFolder ? folder.fullPath : undefined,
        [context.inputFile, project.localFilePath]
      ),
      packName: data.serialize_name,
      skins: data.skins,
    };
  } catch (error) {
    context.log.error(
      `Could not parse skin catalog ${item.projectPath}: ${error instanceof Error ? error.message : String(error)}`
    );
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
}

async function resolveTexture(
  context: ICommandContext,
  project: Project,
  catalogPath: string,
  skin: Skin,
  modelTarget: SkinModelTarget
): Promise<Uint8Array | undefined> {
  const catalogFolder = path.posix.dirname(catalogPath);
  const texturePath = normalizeProjectPath(path.posix.join(catalogFolder === "." ? "" : catalogFolder, skin.texture));
  const textureItem = project.items.find(
    (item) =>
      item.projectPath &&
      item.itemType === ProjectItemType.texture &&
      normalizeProjectPath(item.projectPath).toLowerCase() === texturePath.toLowerCase()
  );
  if (!textureItem) {
    context.log.error(`Could not find texture '${skin.texture}' for skin '${skin.localization_name}'.`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  await textureItem.loadContent();
  const file = textureItem.getFile();
  if (!file) {
    context.log.error(`Could not load texture '${textureItem.projectPath}'.`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  await file.loadContent();
  if (!(file.content instanceof Uint8Array)) {
    context.log.error(`Skin texture is not binary image data: ${textureItem.projectPath}`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  try {
    return normalizeSkinTexture(file.content, modelTarget);
  } catch (error) {
    context.log.error(
      `Could not use texture '${textureItem.projectPath}' for skin '${skin.localization_name}': ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
}

async function resolveCatalogEntry(
  context: ICommandContext,
  project: Project,
  catalog: ISkinCatalog,
  skin: Skin
): Promise<IResolvedSkin | undefined> {
  const modelTarget = getModelTargetGeometry(skin);
  if (!modelTarget) {
    context.log.error(
      `Skin '${skin.localization_name}' uses unsupported geometry '${skin.geometry}'. Expected geometry.humanoid.custom or geometry.humanoid.customSlim.`
    );
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  const textureData = await resolveTexture(context, project, catalog.catalogPath, skin, modelTarget);
  if (!textureData) return undefined;
  return {
    catalogPath: catalog.catalogPath,
    packName: catalog.packName,
    skin,
    textureData,
    sourcePaths: catalog.sourcePaths,
  };
}

export async function resolveSkinPack(
  context: ICommandContext,
  project: Project,
  catalogPath: string
): Promise<IResolvedSkin[] | undefined> {
  const catalog = await loadCatalog(context, project, catalogPath);
  if (!catalog) return undefined;

  const resolved: IResolvedSkin[] = [];
  for (const skin of catalog.skins) {
    const entry = await resolveCatalogEntry(context, project, catalog, skin);
    if (!entry) return undefined;
    resolved.push(entry);
  }
  return resolved;
}

export async function resolveSingleSkin(
  context: ICommandContext,
  project: Project,
  catalogPath: string,
  selector: string
): Promise<IResolvedSkin | undefined> {
  const catalog = await loadCatalog(context, project, catalogPath);
  if (!catalog) return undefined;
  const normalizedSelector = normalizeProjectPath(selector).toLowerCase();
  const matches = catalog.skins.filter(
    (skin) =>
      skin.localization_name.toLowerCase() === selector.toLowerCase() ||
      normalizeProjectPath(skin.texture).toLowerCase() === normalizedSelector
  );
  if (matches.length === 0) {
    context.log.error(`Could not find skin matching '${selector}' in ${catalogPath}.`);
    context.log.info("Available skins:");
    for (const skin of catalog.skins) context.log.info(`  - ${skin.localization_name} (${skin.texture})`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  if (matches.length > 1) {
    context.log.error(`Skin selector '${selector}' matches multiple entries in ${catalogPath}; use the texture path.`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  return resolveCatalogEntry(context, project, catalog, matches[0]);
}

export function defaultSkinOutputPath(skin: Skin): string {
  return avoidWindowsDeviceName(sanitizeFileName(skin.localization_name)) + ".png";
}

export function defaultSkinPackOutputFolder(packName: string): string {
  const trimmed = packName.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    path.isAbsolute(trimmed) ||
    /[\\/]/.test(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error(`Skin-pack serialize_name '${packName}' cannot be used as an output folder.`);
  }
  return avoidWindowsDeviceName(`${sanitizeFileName(trimmed)}-renders`);
}

export function skinPackOutputPath(outputFolder: string, index: number, skin: Skin): string {
  return path.join(
    outputFolder,
    `${String(index + 1).padStart(3, "0")}-${sanitizeFileName(skin.localization_name)}.png`
  );
}

export function planSkinRenderRequests(
  requests: ISkinRenderRequest[],
  force: boolean,
  workingDirectory = process.cwd(),
  fileSystem: ISkinRenderFileSystem = hostFileSystem
): ISkinRenderRequest[] {
  const planned = requests.map((request) => ({
    ...request,
    outputPath: path.resolve(workingDirectory, request.outputPath),
  }));
  const sourcePaths = new Set(planned.flatMap((request) => request.resolved.sourcePaths ?? []));
  const sources = new Set([...sourcePaths].map((source) => pathKey(path.resolve(source), fileSystem)));
  const destinations = new Set<string>();
  for (const request of planned) {
    const key = pathKey(request.outputPath, fileSystem);
    if (destinations.has(key)) {
      throw new Error(`Multiple skins would be written to the same destination: ${request.outputPath}`);
    }
    destinations.add(key);
    if (sources.has(key)) {
      throw new Error(`Render destination is one of the skin pack's input files: ${request.outputPath}`);
    }
    if (fileSystem.kind(path.dirname(request.outputPath)) === "file") {
      throw new Error(`Render destination folder is a file: ${path.dirname(request.outputPath)}`);
    }
    const existing = fileSystem.kind(request.outputPath);
    if (existing === "directory") {
      throw new Error(`Render destination is a directory: ${request.outputPath}`);
    }
    if (existing && !force) {
      throw new Error(`Render destination already exists: ${request.outputPath}. Use --force to replace it.`);
    }
  }
  return planned;
}

/** Reads the dimensions from a PNG's IHDR chunk without decoding pixels. */
function readPngDimensions(data: Uint8Array): { width: number; height: number } | undefined {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (data.length < 24 || signature.some((byte, index) => data[index] !== byte)) return undefined;
  if (String.fromCharCode(data[12], data[13], data[14], data[15]) !== "IHDR") return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/**
 * The largest image data a supported skin can inflate to: 128x128 at 8 bytes per pixel, plus filter
 * bytes and interlacing overhead, with room to spare. A PNG whose IDAT data inflates past this is
 * rejected before the decoder, which has no output limit, allocates for it.
 */
const MAX_SKIN_IMAGE_DATA_BYTES = 1024 * 1024;

function assertPngImageDataWithin(data: Uint8Array, maxBytes: number): void {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const chunks: Uint8Array[] = [];
  let headers = 0;
  for (let offset = 8; offset + 8 <= data.length; ) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
    if (type === "IHDR") headers++;
    if (type === "IDAT") chunks.push(data.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  // The decoder sizes its buffers from the last IHDR, so a second one could bypass the size check.
  if (headers !== 1) {
    throw new Error("The texture is not a decodable PNG image.");
  }
  try {
    zlib.inflateSync(Buffer.concat(chunks), { maxOutputLength: maxBytes });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error("The texture's image data is larger than its dimensions allow.");
    }
    throw new Error("The texture is not a decodable PNG image.");
  }
}

/**
 * Returns a skin texture in a layout the player geometry can sample. 64x64 and 128x128 textures pass
 * through unchanged. Legacy 64x32 textures have no left-limb regions, so they are expanded to 64x64
 * with mirrored copies of the right leg and right arm, as the game does. Slim skins mirror 3-pixel
 * arm faces, and copy the leg unmirrored because the slim geometry already mirrors the left leg.
 */
export function normalizeSkinTexture(
  textureData: Uint8Array,
  modelTarget: SkinModelTarget = SkinModelTarget.Custom
): Uint8Array {
  const size = readPngDimensions(textureData);
  if (!size) {
    throw new Error("The texture is not a decodable PNG image.");
  }
  const supported = [
    [64, 64],
    [128, 128],
    [64, 32],
  ].some(([width, height]) => size.width === width && size.height === height);
  if (!supported) {
    throw new Error(`The texture is ${size.width}x${size.height}; expected 64x32, 64x64, or 128x128 pixels.`);
  }
  assertPngImageDataWithin(textureData, MAX_SKIN_IMAGE_DATA_BYTES);
  const decoded = ImageCodecNode.decodePng(textureData);
  if (!decoded) {
    throw new Error("The texture is not a decodable PNG image.");
  }
  if (decoded.height !== 32) {
    return textureData;
  }

  const pixels = new Uint8Array(64 * 64 * 4);
  pixels.set(decoded.pixels);
  const copy = (sourceX: number, sourceY: number, width: number, height: number, targetX: number, targetY: number) =>
    copyTextureRectangle(decoded.pixels, pixels, 64, sourceX, sourceY, width, height, targetX, targetY, true);
  if (modelTarget === SkinModelTarget.CustomSlim) {
    copyTextureRectangle(decoded.pixels, pixels, 64, 0, 16, 16, 16, 16, 48, false);
  } else {
    copy(4, 16, 4, 4, 20, 48);
    copy(8, 16, 4, 4, 24, 48);
    copy(8, 20, 4, 12, 16, 52);
    copy(4, 20, 4, 12, 20, 52);
    copy(0, 20, 4, 12, 24, 52);
    copy(12, 20, 4, 12, 28, 52);
  }
  // Arm box UV: right arm at (40,16), left arm at (32,48); slim arms are 3 pixels wide.
  const arm = modelTarget === SkinModelTarget.CustomSlim ? 3 : 4;
  copy(44, 16, arm, 4, 36, 48);
  copy(44 + arm, 16, arm, 4, 36 + arm, 48);
  copy(44 + arm, 20, 4, 12, 32, 52);
  copy(44, 20, arm, 12, 36, 52);
  copy(40, 20, 4, 12, 36 + arm, 52);
  copy(48 + arm, 20, arm, 12, 40 + arm, 52);

  const encoded = ImageCodecNode.encodeToPng(pixels, 64, 64);
  if (!encoded) {
    throw new Error("The normalized legacy texture could not be encoded as PNG.");
  }
  return encoded;
}

function copyTextureRectangle(
  source: Uint8Array,
  destination: Uint8Array,
  width: number,
  sourceX: number,
  sourceY: number,
  copyWidth: number,
  copyHeight: number,
  destinationX: number,
  destinationY: number,
  flipX: boolean
): void {
  for (let y = 0; y < copyHeight; y++) {
    for (let x = 0; x < copyWidth; x++) {
      const fromX = flipX ? sourceX + copyWidth - x - 1 : sourceX + x;
      const sourceOffset = (sourceY + y) * width * 4 + fromX * 4;
      const destinationOffset = (destinationY + y) * width * 4 + (destinationX + x) * 4;
      destination.set(source.subarray(sourceOffset, sourceOffset + 4), destinationOffset);
    }
  }
}

export function resolveSkinRenderOptions(
  context: ICommandContext,
  presentation: RenderPresentationOptions
): ISkinRenderOptions | undefined {
  const options = context.commandOptions ?? {};
  const portStart = positiveInteger(context, options.portStart ?? 6200, "--port-start");
  const portEnd = positiveInteger(context, options.portEnd ?? 6299, "--port-end");
  const width = positiveInteger(context, options.width ?? 1024, "--width");
  const height = positiveInteger(context, options.height ?? 1024, "--height");
  const renderWaitMs = nonNegativeInteger(context, options.renderWaitMs ?? 0, "--render-wait-ms");
  const canvasTimeoutMs = positiveInteger(context, options.canvasTimeoutMs ?? 15000, "--canvas-timeout-ms");
  if (!portStart || !portEnd || !width || !height || renderWaitMs === undefined || !canvasTimeoutMs) return undefined;
  if (portStart > portEnd || portEnd > 65535) {
    context.log.error("--port-start and --port-end must define an increasing range of valid TCP ports.");
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  const safePorts = Array.from({ length: portEnd - portStart + 1 }, (_, index) => portStart + index).some(
    (port) => !UNSAFE_PORTS.has(port)
  );
  if (!safePorts) {
    context.log.error("--port-start and --port-end must include at least one browser-safe port.");
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  const explicitPort = options.port === undefined ? undefined : positiveInteger(context, options.port, "--port");
  if (options.port !== undefined && !explicitPort) return undefined;
  if (explicitPort && (explicitPort > 65535 || UNSAFE_PORTS.has(explicitPort))) {
    context.log.error("--port must be a browser-safe TCP port between 1 and 65535.");
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  return {
    presentation,
    port: explicitPort ?? LocalUtilities.getRandomSafePort(portStart, portEnd),
    width,
    height,
    renderWaitMs,
    canvasTimeoutMs,
  };
}

function positiveInteger(context: ICommandContext, value: unknown, optionName: string): number | undefined {
  const text = String(value).trim();
  const parsed = typeof value === "number" ? value : Number(text);
  if ((typeof value === "string" && !/^[1-9]\d*$/.test(text)) || !Number.isSafeInteger(parsed) || parsed <= 0) {
    context.log.error(`${optionName} must be a positive integer.`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  return parsed;
}

function nonNegativeInteger(context: ICommandContext, value: unknown, optionName: string): number | undefined {
  const text = String(value).trim();
  const parsed = typeof value === "number" ? value : Number(text);
  if ((typeof value === "string" && !/^\d+$/.test(text)) || !Number.isSafeInteger(parsed) || parsed < 0) {
    context.log.error(`${optionName} must be a non-negative integer.`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return undefined;
  }
  return parsed;
}

export async function renderSkins(
  context: ICommandContext,
  requests: ISkinRenderRequest[],
  options: ISkinRenderOptions
): Promise<boolean> {
  let plannedRequests: ISkinRenderRequest[];
  try {
    plannedRequests = planSkinRenderRequests(requests, context.force);
  } catch (error) {
    context.log.error(error instanceof Error ? error.message : String(error));
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return false;
  }
  const serverManager = new ServerManager(context.localEnv, context.creatorTools);
  serverManager.features = ServerManagerFeatures.all;
  let server: HttpServer | undefined;
  let renderer: PlaywrightPageRenderer | undefined;
  let failed = 0;
  try {
    // Loopback only: a saved LAN or wildcard server address must not expose the pack's textures.
    server = await serverManager.ensureHttpServer(options.port, { host: "localhost" });
    await server.waitForReady(30000);
    renderer = new PlaywrightPageRenderer(server.localUrl, getRenderGpuOptions(context.commandOptions));
    if (!(await renderer.initialize())) {
      context.log.error("Could not initialize headless renderer. Run: npx playwright install chromium");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return false;
    }
    await renderer.warmUp();

    for (const [index, request] of plannedRequests.entries()) {
      const modelTarget = getModelTargetGeometry(request.resolved.skin);
      if (!modelTarget) {
        failed++;
        continue;
      }
      const geometryUrl = `/temp/skin-geometry-${index}.json`;
      const textureUrl = `/temp/skin-texture-${index}.png`;
      server.registerTempContent(geometryUrl, createSkinGeometry(modelTarget), "application/json");
      server.registerTempContent(textureUrl, request.resolved.textureData, "image/png");
      try {
        const viewerUrl =
          `/?mode=modelviewer&geometry=${encodeURIComponent(geometryUrl)}` +
          `&texture=${encodeURIComponent(textureUrl)}&skipVanilla=true&_skin=${index}`;
        const result = await renderer.renderModelFast(viewerUrl, {
          presentation: options.presentation,
          width: options.width,
          height: options.height,
          renderWaitTime: options.renderWaitMs,
          canvasTimeout: options.canvasTimeoutMs,
          forceReload: true,
          reuseContextAcrossModels: true,
        });
        if (result.error || !result.imageData) {
          failed++;
          context.log.error(
            `[${index + 1}/${plannedRequests.length}] ${request.resolved.skin.localization_name}: ${result.error ?? "no image data"}`
          );
          // A crashed or wedged page would fail every later skin, so start the next one on a fresh page.
          // If even that hangs, stop the pack and let the bounded cleanup below shut everything down.
          if (!(await settlesWithin(renderer.resetPersistentPage(), SKIN_CLEANUP_TIMEOUT_MS))) {
            throw new Error("The browser did not recover after a failed skin.");
          }
          continue;
        }
        const outputPath = request.outputPath;
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        writeRenderedImage(outputPath, result.imageData, context.force);
        context.log.success(`Rendered skin saved to: ${outputPath}`);
      } finally {
        server.unregisterTempContent(geometryUrl);
        server.unregisterTempContent(textureUrl);
      }
    }
  } catch (error) {
    context.log.error(`Could not render skins: ${error instanceof Error ? error.message : String(error)}`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return false;
  } finally {
    await cleanupSkinRenderSession(context, renderer, server);
  }
  if (failed > 0) {
    context.setExitCode(ErrorCodes.INIT_ERROR);
    return false;
  }
  return true;
}

function writeRenderedImage(outputPath: string, imageData: Uint8Array, force: boolean): void {
  if (!force) {
    fs.writeFileSync(outputPath, imageData, { flag: "wx" });
    return;
  }
  // A short fixed name: the output's own basename could push it past the file system's name limit.
  const temporaryPath = path.join(path.dirname(outputPath), `.mct-render-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporaryPath, imageData, { flag: "wx" });
    fs.renameSync(temporaryPath, outputPath);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

export async function cleanupSkinRenderSession(
  context: ISkinRenderCleanupContext,
  renderer?: ISkinRenderCleanupRenderer,
  server?: ISkinRenderCleanupServer
): Promise<void> {
  if (renderer) {
    await runSkinCleanupStep(context, "close renderer", () => renderer.close());
  }
  if (server) {
    try {
      server.clearTempContent();
    } catch (error) {
      context.log.warn(
        `Could not clear render server temporary content: ${error instanceof Error ? error.message : String(error)}`
      );
      context.setExitCode(ErrorCodes.INIT_ERROR);
    } finally {
      await runSkinCleanupStep(context, "stop render server", () => server.stop("skin rendering complete"));
    }
  }
}

const SKIN_CLEANUP_TIMEOUT_MS = 20_000;

/** True when the promise settles, either way, within timeoutMs. */
async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runSkinCleanupStep(
  context: ISkinRenderCleanupContext,
  description: string,
  step: () => Promise<unknown>
): Promise<void> {
  const cleanup = Promise.resolve()
    .then(step)
    .catch((error: unknown) => {
      context.log.warn(`Could not ${description}: ${error instanceof Error ? error.message : String(error)}`);
      context.setExitCode(ErrorCodes.INIT_ERROR);
    });
  if (!(await settlesWithin(cleanup, SKIN_CLEANUP_TIMEOUT_MS))) {
    context.log.warn(`Timed out while trying to ${description}.`);
    context.setExitCode(ErrorCodes.INIT_ERROR);
  }
}
