#!/usr/bin/env node
// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The `item_icon` eval check: a pixel-level screen for an item's inventory icon. It finds the items the check
 * selects (by name, identifier, or armor slot), follows each one's `minecraft:icon` to `textures/item_texture.json`
 * and the PNG, and measures the image. It has no dependencies, so a grader can import `checkItemIcon` and the CLI
 * runs anywhere:
 *
 *   node plugins/evals/checks/item-icon.mjs <project folder> [part of an item name]
 *   node plugins/evals/checks/item-icon.mjs <project folder> --eval design-model/2
 *   node plugins/evals/checks/item-icon.mjs <project folder> --check '{"item_id": "fungi:magic_hammer"}'
 *
 * The first form prints one line per icon with its measurements and exits with 1 when one fails. The others run one
 * check exactly as an eval grader does, taken from an eval task's `checks` or given as JSON, print its result, and
 * exit with 0 (pass), 1 (fail), or 3 (ungraded). All exit with 2 for bad arguments.
 *
 * What a good icon looks like (the rules in step 6 of plugins/minecraft/skills/create-item/SKILL.md): a transparent
 * background, one centered silhouette that fills most of the canvas, a dark outline, and a few shades. The checks
 * catch the failures seen in real runs, each with a cheap measurement:
 *
 * - A block texture or gradient used as an icon: no transparent background, or a shape that fills the canvas edge.
 * - A thin stroke: too little of the canvas covered, or almost no pixel inside the outline (with solid pixels on all
 *   four sides). Strokes three or more pixels wide count as solid.
 * - A crude placeholder: fewer than four colors, or a small shape off center.
 *
 * It can't tell whether the shape looks like the item, so a pass is necessary, not sufficient.
 *
 * Measurements are taken on the pixel art itself: an icon drawn at 16x16 and scaled up by a whole number with
 * nearest-neighbor sampling is scaled back down first, and only the top frame of a vertical strip is measured, as
 * the inventory shows it. Pixels with alpha below 16 count as transparent, and pixels with alpha of 128 or more as
 * the shape.
 *
 * Resolution follows the game: a behavior pack item looks its icon key up in the resource packs its manifest depends
 * on first, then in the others, and the texture file comes from the pack that defines the key when it has one. The
 * check reads only regular files inside the project, never through a symbolic link, and refuses large files before
 * reading them.
 *
 * Thresholds are calibrated on agent-made icons from skill eval runs and on vanilla item icons (see "Icon checks" in
 * plugins/evals/README.md; `icon-samples/` holds examples). They're a quality signal, not a proof: some good icons (a
 * stick, a nugget) are thin or small on purpose, so tasks list this check under a non-critical expectation.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";

/** Default thresholds. A check can override any of them by name in `thresholds`. */
export const DEFAULT_THRESHOLDS = {
  /** Fewest transparent pixels, as a fraction of the canvas. A block texture has none. */
  min_transparent: 0.1,
  /** Most of the canvas's outermost ring of pixels that may be solid. A full-bleed texture fills all of it. */
  max_border: 0.6,
  /** Fewest solid pixels, as a fraction of the canvas. */
  min_coverage: 0.15,
  /** Fewest solid pixels whose four neighbors are all solid, as a fraction of the solid pixels. */
  min_core: 0.08,
  /** Smallest side of the shape's bounding box, as a fraction of the canvas side. */
  min_extent: 0.5,
  /** Furthest the bounding box center may be from the canvas center, as a fraction of the canvas side. */
  max_center_offset: 0.15,
  /** Fewest distinct colors in the shape. One to three is a flat placeholder rather than an outline and shading. */
  min_colors: 4,
};

/** Alpha below this is transparent: the game shows nothing there. */
const TRANSPARENT_ALPHA = 16;
/** Alpha at or above this is part of the shape. */
const SOLID_ALPHA = 128;
/** Item icons are a few KB at 16x16 or 32x32; anything far bigger isn't an icon, and isn't decoded. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Item definitions, manifests, and atlases are small; bigger ones aren't read. */
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_SIDE = 1024;

// ---------------------------------------------------------------------------------------------------------------
// PNG decoding
// ---------------------------------------------------------------------------------------------------------------

/** An image this module doesn't read (interlaced PNG, TGA). The check is ungraded rather than failed. */
export class UnsupportedImageError extends Error {}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Channels per color type, and the bit depths the PNG specification allows for it. */
const COLOR_TYPES = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Decodes a non-interlaced PNG of any color type and bit depth to 8-bit RGBA, rejecting malformed files. */
export function decodePng(buffer) {
  if (buffer.length > MAX_FILE_BYTES) {
    throw new Error(`the file is ${Math.round(buffer.length / 1024)} KB, too large for an item icon`);
  }
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("not a PNG file");
  let header;
  let palette;
  let transparency;
  let ended = false;
  const data = [];
  for (let offset = 8; !ended; ) {
    if (offset + 12 > buffer.length) throw new Error("PNG ends before its IEND chunk");
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    if (offset + 12 + length > buffer.length) throw new Error(`truncated PNG chunk ${type}`);
    const chunk = buffer.subarray(offset + 8, offset + 8 + length);
    if (crc32(buffer.subarray(offset + 4, offset + 8 + length)) !== buffer.readUInt32BE(offset + 8 + length)) {
      throw new Error(`corrupt PNG chunk ${type} (bad CRC)`);
    }
    offset += 12 + length;
    if (!header !== (type === "IHDR")) throw new Error("PNG needs exactly one IHDR chunk, first");
    if (type === "IHDR") {
      if (length !== 13 || chunk[10] !== 0 || chunk[11] !== 0) throw new Error("PNG has an invalid IHDR chunk");
      header = {
        width: chunk.readUInt32BE(0),
        height: chunk.readUInt32BE(4),
        depth: chunk[8],
        colorType: chunk[9],
        interlace: chunk[12],
      };
    } else if (type === "PLTE") palette = chunk;
    else if (type === "tRNS") transparency = chunk;
    else if (type === "IDAT") data.push(chunk);
    else if (type === "IEND") {
      if (length !== 0) throw new Error("PNG has a nonempty IEND chunk");
      ended = true;
    } else if (type.charCodeAt(0) < 0x61) throw new Error(`PNG has an unknown critical chunk ${type}`);
  }
  if (data.length === 0) throw new Error("PNG has no image data");
  const { width, height, depth, colorType, interlace } = header;
  const format = COLOR_TYPES[colorType];
  if (!format || !format.depths.includes(depth)) throw new Error(`invalid PNG color type ${colorType}/${depth}`);
  if (width === 0 || height === 0) throw new Error("PNG has no pixels");
  if (width > MAX_SIDE || height > MAX_SIDE) throw new Error(`the image is ${width}x${height}, too large for an icon`);
  if (interlace) throw new UnsupportedImageError("interlaced PNGs aren't supported");
  if (colorType === 3 && !palette) throw new Error("palette PNG has no PLTE");

  const { channels } = format;
  const bitsPerPixel = channels * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const expected = (stride + 1) * height;
  // Decoders ignore a little data after the last row, as the game does, but not an image that inflates far past its
  // stated size.
  let raw;
  try {
    raw = inflateSync(Buffer.concat(data), { maxOutputLength: expected + 65536 });
  } catch (e) {
    throw new Error(`PNG image data doesn't fit its size (${e instanceof Error ? e.message : e})`);
  }
  if (raw.length < expected) throw new Error("PNG image data is truncated");
  const rows = unfilter(raw, height, stride, Math.max(1, bitsPerPixel >> 3));

  const max = (1 << Math.min(depth, 8)) - 1;
  // A sample's full value (16-bit samples whole), and its 8-bit value.
  const sample = (row, index) => {
    if (depth === 16) return (row[index * 2] << 8) | row[index * 2 + 1];
    if (depth === 8) return row[index];
    const bit = index * depth;
    return (row[bit >> 3] >> (8 - depth - (bit & 7))) & max;
  };
  const to8 = (value) => (depth === 16 ? Math.round(value / 257) : Math.round((value * 255) / max));
  const key =
    transparency && (colorType === 0 || colorType === 2)
      ? Array.from({ length: colorType === 0 ? 1 : 3 }, (_, i) => transparency.readUInt16BE(i * 2))
      : null;

  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = rows[y];
    for (let x = 0; x < width; x++) {
      const values = Array.from({ length: channels }, (_, c) => sample(row, x * channels + c));
      let pixel;
      if (colorType === 3) {
        const index = values[0];
        if (index * 3 + 2 >= palette.length) throw new Error(`PNG palette has no color ${index}`);
        const alpha = transparency && index < transparency.length ? transparency[index] : 255;
        pixel = [palette[index * 3], palette[index * 3 + 1], palette[index * 3 + 2], alpha];
      } else if (colorType === 0 || colorType === 4) {
        const gray = to8(values[0]);
        pixel = [gray, gray, gray, colorType === 4 ? to8(values[1]) : 255];
      } else {
        pixel = [to8(values[0]), to8(values[1]), to8(values[2]), colorType === 6 ? to8(values[3]) : 255];
      }
      if (key && key.every((value, i) => value === values[i])) pixel[3] = 0;
      rgba.set(pixel, (y * width + x) * 4);
    }
  }
  return { width, height, rgba };
}

function unfilter(raw, height, stride, bpp) {
  const rows = [];
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = Uint8Array.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = previous[i];
      const upLeft = i >= bpp ? previous[i - bpp] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) add = paeth(left, up, upLeft);
      else if (filter !== 0) throw new Error(`invalid PNG filter ${filter}`);
      row[i] = (row[i] + add) & 0xff;
    }
    rows.push(row);
    previous = row;
  }
  return rows;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// ---------------------------------------------------------------------------------------------------------------
// Measuring an icon
// ---------------------------------------------------------------------------------------------------------------

/** Whether two pixels look the same: equal, or both transparent whatever their color. */
function samePixel(rgba, a, b) {
  if (rgba[a + 3] < TRANSPARENT_ALPHA && rgba[b + 3] < TRANSPARENT_ALPHA) return true;
  return (
    rgba[a] === rgba[b] && rgba[a + 1] === rgba[b + 1] && rgba[a + 2] === rgba[b + 2] && rgba[a + 3] === rgba[b + 3]
  );
}

/** The largest whole-number factor the image was scaled up by with nearest-neighbor sampling (1 if none). */
export function pixelScale({ width, height, rgba }) {
  for (let k = Math.min(width, height); k > 1; k--) {
    if (width % k || height % k) continue;
    let uniform = true;
    for (let y = 0; y < height && uniform; y++) {
      for (let x = 0; x < width; x++) {
        if (!samePixel(rgba, (y * width + x) * 4, ((y - (y % k)) * width + (x - (x % k))) * 4)) {
          uniform = false;
          break;
        }
      }
    }
    if (uniform) return k;
  }
  return 1;
}

function downscale(image, k) {
  if (k === 1) return image;
  const width = image.width / k;
  const height = image.height / k;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const source = (y * k * image.width + x * k) * 4;
      rgba.set(image.rgba.subarray(source, source + 4), (y * width + x) * 4);
    }
  }
  return { width, height, rgba };
}

/** The frame the inventory shows: the top square of a vertical strip, or the whole image. */
function firstFrame(image) {
  if (image.height <= image.width || image.height % image.width) return image;
  return { width: image.width, height: image.width, rgba: image.rgba.subarray(0, image.width * image.width * 4) };
}

/**
 * Measures an icon's first frame after undoing any nearest-neighbor upscaling. Fractions are of the canvas, except
 * `core`, which is of the shape's pixels, and `border`, which is of the outermost ring of pixels.
 */
export function measureIcon(image) {
  const frame = firstFrame(image);
  const scale = pixelScale(frame);
  const { width, height, rgba } = downscale(frame, scale);
  const total = width * height;
  const solid = new Uint8Array(total);
  let solidCount = 0;
  let clear = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  const colors = new Set();
  for (let i = 0; i < total; i++) {
    const alpha = rgba[i * 4 + 3];
    if (alpha < TRANSPARENT_ALPHA) clear++;
    if (alpha < SOLID_ALPHA) continue;
    solid[i] = 1;
    solidCount++;
    colors.add((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2]);
    const x = i % width;
    const y = (i - x) / width;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }

  let core = 0;
  let borderSolid = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!solid[i]) continue;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) borderSolid++;
      else if (solid[i - 1] && solid[i + 1] && solid[i - width] && solid[i + width]) core++;
    }
  }

  const empty = solidCount === 0;
  return {
    width: image.width,
    height: image.height,
    frames: image.height / frame.height,
    scale,
    transparent: clear / total,
    border: borderSolid / (total - Math.max(0, width - 2) * Math.max(0, height - 2)),
    coverage: solidCount / total,
    core: empty ? 0 : core / solidCount,
    extent: empty ? 0 : Math.min((maxX - minX + 1) / width, (maxY - minY + 1) / height),
    centerOffset: empty
      ? 0.5
      : Math.max(
          Math.abs((minX + maxX + 1) / 2 - width / 2) / width,
          Math.abs((minY + maxY + 1) / 2 - height / 2) / height
        ),
    colors: colors.size,
  };
}

/** What's wrong with an icon's measurements, as readable problems (empty when it passes). */
export function iconProblems(metrics, thresholds = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  // Round toward the failure, so a message never reads "15%, expected at least 15%".
  const under = (value) => `${Math.floor(value * 100)}%`;
  const over = (value) => `${Math.ceil(value * 100)}%`;
  const pct = (value) => `${Math.round(value * 100)}%`;
  const problems = [];
  if (metrics.transparent < t.min_transparent) {
    problems.push(
      metrics.transparent === 0
        ? "no transparent background (a block or tiling texture, not an item silhouette)"
        : `${under(metrics.transparent)} of the canvas is transparent, expected at least ${pct(t.min_transparent)}`
    );
  }
  if (metrics.border > t.max_border) {
    problems.push(`the shape fills ${over(metrics.border)} of the canvas edge, expected at most ${pct(t.max_border)}`);
  }
  if (metrics.coverage < t.min_coverage) {
    problems.push(
      `the shape covers ${under(metrics.coverage)} of the canvas, expected at least ${pct(t.min_coverage)}`
    );
  }
  if (metrics.coverage > 0 && metrics.core < t.min_core) {
    problems.push(
      `${under(metrics.core)} of the shape is inside its outline, expected at least ${pct(t.min_core)} (a thin line, not a solid silhouette)`
    );
  }
  if (metrics.extent < t.min_extent) {
    problems.push(`the shape spans ${under(metrics.extent)} of the canvas, expected at least ${pct(t.min_extent)}`);
  }
  if (metrics.centerOffset > t.max_center_offset) {
    problems.push(
      `the shape is ${over(metrics.centerOffset)} of the canvas off center, expected at most ${pct(t.max_center_offset)}`
    );
  }
  if (metrics.colors < t.min_colors) problems.push(`${metrics.colors} colors, expected at least ${t.min_colors}`);
  return problems;
}

/** One line of measurements, for the CLI and calibration. */
export function formatMetrics(m) {
  const pct = (value) => `${Math.round(value * 100)}%`;
  const size = `${m.width}x${m.height}${m.frames > 1 ? ` (first of ${m.frames} frames)` : ""}`;
  return (
    `${size}${m.scale > 1 ? ` (${m.scale}x)` : ""}: transparent ${pct(m.transparent)}, ` +
    `edge ${pct(m.border)}, coverage ${pct(m.coverage)}, inside ${pct(m.core)}, spans ${pct(m.extent)}, ` +
    `off center ${pct(m.centerOffset)}, ${m.colors} colors`
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding an item's icon
// ---------------------------------------------------------------------------------------------------------------

/** Every regular file under `root` (relative, "/" separated) whose path matches `pattern`. Links aren't followed. */
function findFiles(root, pattern) {
  const out = [];
  const walk = (folder, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(folder, entry.name), relative);
      else if (entry.isFile() && pattern.test(relative)) out.push(relative);
    }
  };
  walk(root, "");
  return out.sort();
}

/**
 * The absolute path of `rel` when it's a regular file in the project reached without a symbolic link (or junction):
 * every folder on the way from the project folder is checked, not just the file.
 */
function projectFile(projectRoot, rel) {
  const parts = rel.split("/");
  let current = projectRoot;
  try {
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i] || parts[i] === "." || parts[i] === "..") return undefined;
      current = path.join(current, parts[i]);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !(i < parts.length - 1 ? stat.isDirectory() : stat.isFile())) return undefined;
    }
    return current;
  } catch {
    return undefined;
  }
}

/** Reads a file, refusing one bigger than `maxBytes` before reading any of it. */
function readBounded(file, maxBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size > maxBytes) throw new Error(`the file is ${Math.ceil(size / 1024)} KB, too large to be an item icon`);
    const buffer = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const count = fs.readSync(fd, buffer, read, size - read, read);
      if (count === 0) break;
      read += count;
    }
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replaces comments with spaces, then drops trailing commas, outside strings: Minecraft accepts both in JSON. An
 * unterminated block comment is an error.
 */
function stripJsonc(text) {
  const scan = (source, onChar) => {
    let out = "";
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '"') {
        let end = i + 1;
        while (end < source.length && source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
        out += source.slice(i, end + 1);
        i = end;
        continue;
      }
      const replaced = onChar(source, i);
      if (replaced === undefined) out += source[i];
      else {
        out += replaced.text;
        i = replaced.end;
      }
    }
    return out;
  };
  const withoutComments = scan(text, (source, i) => {
    if (source[i] !== "/") return undefined;
    if (source[i + 1] === "/") {
      let end = i;
      while (end + 1 < source.length && source[end + 1] !== "\n" && source[end + 1] !== "\r") end++;
      return { text: " ", end };
    }
    if (source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      if (close < 0) throw new Error("unterminated comment");
      return { text: " ", end: close + 1 };
    }
    return undefined;
  });
  return scan(withoutComments, (source, i) => {
    if (source[i] !== ",") return undefined;
    let next = i + 1;
    while (next < source.length && /\s/.test(source[next])) next++;
    return source[next] === "}" || source[next] === "]" ? { text: "", end: i } : undefined;
  });
}

/** A JSON file in the project (comments and trailing commas allowed), or undefined if it can't be read. */
function readProjectJson(projectRoot, rel) {
  const file = projectFile(projectRoot, rel);
  if (!file) return undefined;
  try {
    const text = readBounded(file, MAX_JSON_BYTES)
      .toString("utf8")
      .replace(/^\uFEFF/, "");
    try {
      return JSON.parse(text);
    } catch {
      return JSON.parse(stripJsonc(text));
    }
  } catch {
    return undefined;
  }
}

/** The item_texture.json key an item's `minecraft:icon` names, in any of its shapes (as the game reads them). */
export function iconKey(icon) {
  if (typeof icon === "string") return icon;
  if (!icon || typeof icon !== "object") return undefined;
  if (typeof icon.texture === "string") return icon.texture;
  if (typeof icon.textures === "string") return icon.textures;
  if (icon.textures && typeof icon.textures === "object") {
    if (typeof icon.textures.default === "string") return icon.textures.default;
    return Object.values(icon.textures).find((value) => typeof value === "string");
  }
  return undefined;
}

/** The first texture path in an item_texture.json entry: a string, a `path`, or the first of a list or variations. */
function texturePath(value, depth = 0) {
  if (depth > 8) return undefined;
  if (typeof value === "string") return value || undefined;
  if (Array.isArray(value)) {
    for (const element of value) {
      const found = texturePath(element, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    return typeof value.path === "string" ? value.path : texturePath(value.variations, depth + 1);
  }
  return undefined;
}

/** A pack-relative texture path without its extension, or undefined when it leaves the pack. */
function packRelative(texture) {
  const normal = texture
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\.(png|tga)$/i, "");
  if (normal.startsWith("/") || /^[a-z]:/i.test(normal) || normal.split("/").includes("..")) return undefined;
  return normal;
}

/** Every pack folder ("behavior_packs/x" or "resource_packs/x") with its manifest's UUID, version, and dependencies. */
function readPacks(projectRoot) {
  const lower = (value) => (typeof value === "string" ? value.toLowerCase() : undefined);
  const version = (value) => {
    if (typeof value === "string") return value;
    const parts = Array.isArray(value) && value.every((part) => typeof part === "number" || typeof part === "string");
    return parts ? value.join(".") : undefined;
  };
  const packs = [];
  for (const kind of ["behavior_packs", "resource_packs"]) {
    let entries = [];
    try {
      if (!fs.lstatSync(path.join(projectRoot, kind)).isDirectory()) continue;
      entries = fs.readdirSync(path.join(projectRoot, kind), { withFileTypes: true });
    } catch {
      continue;
    }
    const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    for (const name of folders.sort()) {
      const manifest = readProjectJson(projectRoot, `${kind}/${name}/manifest.json`);
      packs.push({
        folder: `${kind}/${name}`,
        resource: kind === "resource_packs",
        uuid: lower(manifest?.header?.uuid),
        version: version(manifest?.header?.version),
        dependencies: (Array.isArray(manifest?.dependencies) ? manifest.dependencies : [])
          .map((dependency) => ({ uuid: lower(dependency?.uuid), version: version(dependency?.version) }))
          .filter((dependency) => dependency.uuid),
      });
    }
  }
  return packs;
}

/**
 * The resource packs a pack's manifest depends on. When the project has several versions of one (the same UUID),
 * the version the manifest names wins, or all of them when none has it, as Creator Tools' preview does.
 */
function linkedResourcePacks(owner, resourcePacks) {
  if (!owner) return [];
  if (owner.resource) return [owner];
  const linked = [];
  for (const dependency of owner.dependencies) {
    const sameUuid = resourcePacks.filter((pack) => pack.uuid === dependency.uuid);
    const sameVersion = sameUuid.filter((pack) => dependency.version && pack.version === dependency.version);
    linked.push(...(sameVersion.length ? sameVersion : sameUuid));
  }
  return linked;
}

/**
 * Finds the icon of every item in `projectRoot`. Each result names the item, its `minecraft:wearable` slot if any,
 * and either its icon `image` (relative to `projectRoot`), a `problem` that breaks the icon, or why it's `missing`
 * from the project: a vanilla atlas key or texture isn't in the project either, so it can't be judged. With
 * `requireProjectTexture`, a missing icon is a problem instead.
 */
export function findItemIcons(projectRoot, { requireProjectTexture = false } = {}) {
  const packs = readPacks(projectRoot);
  const resourcePacks = packs.filter((pack) => pack.resource);
  const atlases = new Map(
    resourcePacks.map((pack) => [
      pack.folder,
      readProjectJson(projectRoot, `${pack.folder}/textures/item_texture.json`)?.texture_data,
    ])
  );

  // Behavior pack items, and resource pack items in the old split format, whose minecraft:icon is the fallback when
  // the behavior pack definition has none. The behavior pack stays the owner, so its dependencies decide which
  // resource pack's definition and atlas count.
  const items = new Map();
  for (const rel of findFiles(projectRoot, /^(behavior|resource)_packs\/[^/]+\/items\/.+\.json$/i)) {
    const item = readProjectJson(projectRoot, rel)?.["minecraft:item"];
    const identifier = item?.description?.identifier;
    if (typeof identifier !== "string") continue;
    const key = iconKey(item?.components?.["minecraft:icon"]);
    const slot = item?.components?.["minecraft:wearable"]?.slot;
    const pack = rel.split("/").slice(0, 2).join("/");
    if (!items.has(identifier)) items.set(identifier, { item: identifier, legacy: new Map() });
    const entry = items.get(identifier);
    if (pack.startsWith("resource_packs/")) {
      if (key && !entry.legacy.has(pack)) entry.legacy.set(pack, key);
    } else if (!entry.owner || (!entry.key && key)) {
      entry.owner = pack;
      entry.key = key;
    }
    if (!entry.slot && typeof slot === "string") entry.slot = slot;
  }

  const absent = (item, key, why) =>
    requireProjectTexture ? { item, key, problem: `${why}, so it isn't in the project` } : { item, key, missing: why };

  return [...items.values()].map(({ item, owner, slot, legacy, ...entry }) => {
    const ownerFolder = owner ?? [...legacy.keys()][0];
    const linked = linkedResourcePacks(
      packs.find((candidate) => candidate.folder === ownerFolder),
      resourcePacks
    ).map((candidate) => candidate.folder);
    const order = [...new Set([...linked, ...resourcePacks.map((candidate) => candidate.folder)])];
    const key = entry.key ?? order.map((folder) => legacy.get(folder)).find(Boolean);
    const result = (fields) => ({ item, slot, key, ...fields });
    if (!key) return result({ problem: "has no minecraft:icon" });

    const atlasPack = order.find((folder) => {
      const data = atlases.get(folder);
      return data && typeof data === "object" && Object.hasOwn(data, key);
    });
    if (!atlasPack) {
      // Vanilla atlas keys have no namespace, so a namespaced key that isn't in the project is a broken link.
      if (/^(?!minecraft:)[^:]+:/.test(key)) {
        return result({ problem: `names icon "${key}", which no item_texture.json defines` });
      }
      return result(
        absent(item, key, `"${key}" isn't in a textures/item_texture.json (a vanilla icon, or a missing one)`)
      );
    }
    const raw = texturePath(atlases.get(atlasPack)[key]?.textures);
    if (!raw) return result({ problem: `${atlasPack}/textures/item_texture.json has no texture path for "${key}"` });
    const texture = packRelative(raw);
    if (!texture) return result({ problem: `"${key}" points outside the resource pack: ${raw}` });
    for (const folder of [atlasPack, ...order.filter((candidate) => candidate !== atlasPack)]) {
      for (const extension of [".png", ".tga"]) {
        const rel = `${folder}/${texture}${extension}`;
        if (projectFile(projectRoot, rel)) return result({ image: rel });
      }
    }
    return result(absent(item, key, `${texture} isn't in the project (a vanilla texture, or a missing one)`));
  });
}

/** Measures and judges one icon file. */
export function judgeIconFile(file, thresholds = {}) {
  if (!/\.png$/i.test(file)) throw new UnsupportedImageError(`${path.basename(file)} isn't a PNG`);
  const metrics = measureIcon(decodePng(readBounded(file, MAX_FILE_BYTES)));
  return { metrics, problems: iconProblems(metrics, thresholds) };
}

/** The name after an identifier's namespace. */
const itemName = (identifier) => identifier.slice(identifier.lastIndexOf(":") + 1);

/**
 * Picks the icons a check grades. Each selector must find at least one item, and every item any selector finds is
 * graded. Returns the icons, or a `failure` that says which selector found nothing.
 */
function selectIcons(icons, check) {
  const selectors = [];
  if (check.item !== undefined) {
    const fragments = (Array.isArray(check.item) ? check.item : [check.item]).map((name) => name.toLowerCase());
    // With slots, armor is selected by slot, so it can't also stand in for the item the names describe.
    const worn = check.slots?.length ? (icon) => Boolean(icon.slot) : () => false;
    selectors.push([
      `no item's name contains ${fragments.join(" or ")}`,
      (icon) => !worn(icon) && fragments.some((name) => itemName(icon.item).toLowerCase().includes(name)),
    ]);
  }
  if (check.item_id !== undefined) {
    selectors.push([`no item is ${check.item_id}`, (icon) => icon.item.toLowerCase() === check.item_id.toLowerCase()]);
  }
  for (const slot of check.slots ?? []) selectors.push([`no item is worn in ${slot}`, (icon) => icon.slot === slot]);
  if (selectors.length === 0) return icons.length ? { icons } : { failure: "the project has no items" };
  const chosen = new Set();
  for (const [missing, selects] of selectors) {
    const found = icons.filter(selects);
    if (found.length === 0) return { failure: missing };
    for (const icon of found) chosen.add(icon);
  }
  return { icons: [...chosen] };
}

/** What's wrong with a check's settings, or undefined when they're valid. */
export function checkSettingsProblem(check) {
  if (!check || typeof check !== "object" || Array.isArray(check)) return "the check isn't an object";
  const known = ["type", "expectation", "item", "item_id", "slots", "require_project_texture", "thresholds"];
  const unknown = Object.keys(check).find((name) => !known.includes(name));
  if (unknown) return `unknown setting ${unknown}`;
  if (check.item !== undefined) {
    const names = Array.isArray(check.item) ? check.item : [check.item];
    if (names.length === 0 || !names.every((name) => typeof name === "string" && name)) {
      return "item isn't a name or a list of names";
    }
  }
  if (check.item_id !== undefined && typeof check.item_id !== "string") return "item_id isn't a string";
  if (
    check.slots !== undefined &&
    !(Array.isArray(check.slots) && check.slots.every((slot) => typeof slot === "string"))
  ) {
    return "slots isn't a list of strings";
  }
  if (check.require_project_texture !== undefined && typeof check.require_project_texture !== "boolean") {
    return "require_project_texture isn't true or false";
  }
  const thresholds = check.thresholds ?? {};
  if (!thresholds || typeof thresholds !== "object" || Array.isArray(thresholds)) return "thresholds isn't an object";
  for (const [name, value] of Object.entries(thresholds)) {
    if (!Object.hasOwn(DEFAULT_THRESHOLDS, name)) return `unknown threshold ${name}`;
    if (typeof value !== "number" || !Number.isFinite(value)) return `threshold ${name} isn't a number`;
  }
  return undefined;
}

/**
 * The `item_icon` check, in the shape eval graders use: `{ status: "pass" | "fail" | "ungraded", detail }`. Every
 * icon the selectors pick must pass; each selector must pick at least one item.
 *
 * - `item`: a name fragment, or a list of them, matched case-insensitively against the part of each identifier after
 *   the namespace (`"sword"` matches `ember:flame_sword`). With `slots`, it matches only items that aren't worn.
 * - `item_id`: an exact item identifier, such as `fungi:magic_hammer`.
 * - `slots`: `minecraft:wearable` slots, such as `slot.armor.head`, that each need an item.
 * - `require_project_texture`: fail, rather than leave ungraded, an icon whose atlas key or texture isn't in the
 *   project, or isn't a PNG, for tasks that ask for a new icon.
 * - `thresholds`: overrides any of `DEFAULT_THRESHOLDS`.
 */
export function checkItemIcon(check, { projectRoot }) {
  const invalid = checkSettingsProblem(check);
  if (invalid) return { status: "ungraded", detail: `invalid check: ${invalid}` };
  let selected;
  try {
    const icons = findItemIcons(projectRoot, { requireProjectTexture: check.require_project_texture === true });
    selected = selectIcons(icons, check);
  } catch (e) {
    return { status: "ungraded", detail: `can't check icons: ${e instanceof Error ? e.message : e}` };
  }
  if (selected.failure) return { status: "fail", detail: selected.failure };
  const passed = [];
  const ungraded = [];
  for (const icon of selected.icons) {
    if (icon.problem) return { status: "fail", detail: `${icon.item} ${icon.problem}` };
    if (icon.missing) {
      ungraded.push(`${icon.item}: ${icon.missing}`);
      continue;
    }
    if (check.require_project_texture === true && !/\.png$/i.test(icon.image)) {
      return { status: "fail", detail: `${icon.image} isn't a PNG` };
    }
    let judged;
    try {
      judged = judgeIconFile(path.join(projectRoot, ...icon.image.split("/")), check.thresholds);
    } catch (e) {
      if (e instanceof UnsupportedImageError) {
        ungraded.push(`${icon.item}: ${e.message}`);
        continue;
      }
      return { status: "fail", detail: `${icon.image}: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (judged.problems.length) return { status: "fail", detail: `${icon.image}: ${judged.problems.join("; ")}` };
    passed.push(icon.image);
  }
  if (ungraded.length) return { status: "ungraded", detail: ungraded.join("; ") };
  return { status: "pass", detail: `${passed.join(", ")} ${passed.length > 1 ? "pass" : "passes"} the icon checks` };
}

const USAGE =
  "Usage: node plugins/evals/checks/item-icon.mjs <project folder> [part of an item name]\n" +
  "       node plugins/evals/checks/item-icon.mjs <project folder> --eval <skill>/<eval id>\n" +
  "       node plugins/evals/checks/item-icon.mjs <project folder> --check '<item_icon check as JSON>'";

/** The item_icon check of one eval task, such as "create-item/3", read from plugins/evals/<skill>/evals.json. */
function evalCheck(task) {
  const match = /^([a-z0-9-]+)\/(\d+)$/.exec(task);
  if (!match) return undefined;
  const [, skill, id] = match;
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", skill, "evals.json");
  try {
    const evals = JSON.parse(fs.readFileSync(file, "utf8")).evals;
    return evals.find((candidate) => candidate.id === Number(id))?.checks?.find((check) => check.type === "item_icon");
  } catch {
    return undefined;
  }
}

/** Runs one check as an eval grader would: prints its status and detail, and exits with 0, 1, or 3 (ungraded). */
function runCheck(projectRoot, check) {
  const invalid = checkSettingsProblem(check);
  if (invalid) {
    console.error(`${USAGE}\n${invalid}`);
    return 2;
  }
  const result = checkItemIcon(check, { projectRoot });
  console.log(`${result.status.toUpperCase()} ${result.detail}`);
  return { pass: 0, fail: 1 }[result.status] ?? 3;
}

function main(args) {
  if (args.length === 3 && (args[1] === "--check" || args[1] === "--eval")) {
    let check;
    try {
      check = args[1] === "--check" ? JSON.parse(args[2]) : evalCheck(args[2]);
    } catch {
      check = undefined;
    }
    if (!check) {
      console.error(
        `${USAGE}\n${args[1] === "--eval" ? `no item_icon check in eval ${args[2]}` : "the check isn't JSON"}`
      );
      return 2;
    }
    return runCheck(args[0], check);
  }
  const [projectRoot, item] = args;
  let selected;
  try {
    if (args.length < 1 || args.length > 2 || item?.startsWith("--")) throw new Error("bad arguments");
    selected = selectIcons(findItemIcons(projectRoot), item === undefined ? {} : { item });
  } catch {
    console.error(USAGE);
    return 2;
  }
  if (selected.failure) {
    console.log(`FAIL ${selected.failure}`);
    return 1;
  }
  let failed = false;
  for (const icon of selected.icons) {
    if (!icon.image) {
      failed ||= Boolean(icon.problem);
      console.log(`${icon.problem ? "FAIL" : "SKIP"} ${icon.item}: ${icon.problem ?? icon.missing}`);
      continue;
    }
    try {
      const { metrics, problems } = judgeIconFile(path.join(projectRoot, ...icon.image.split("/")));
      failed ||= problems.length > 0;
      console.log(`${problems.length ? "FAIL" : "PASS"} ${icon.item} (${icon.image}): ${formatMetrics(metrics)}`);
      for (const problem of problems) console.log(`  - ${problem}`);
    } catch (e) {
      const unsupported = e instanceof UnsupportedImageError;
      failed ||= !unsupported;
      console.log(
        `${unsupported ? "SKIP" : "FAIL"} ${icon.item} (${icon.image}): ${e instanceof Error ? e.message : e}`
      );
    }
  }
  return failed ? 1 : 0;
}

/** Whether Node is running this file as the script, compared by real path so links and drive-letter case match. */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    const invoked = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? invoked.toLowerCase() === self.toLowerCase() : invoked === self;
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main(process.argv.slice(2));
