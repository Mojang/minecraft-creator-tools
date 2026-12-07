// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Tests for the item_icon eval check. Run with: node --test plugins/evals/checks/item-icon.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { checkItemIcon, decodePng, iconProblems, judgeIconFile, measureIcon } from "./item-icon.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = path.join(HERE, "icon-samples");
const FIXTURES = path.join(HERE, "..", "fixtures");
const COLORS = [
  [40, 30, 30, 255],
  [200, 60, 20, 255],
  [255, 140, 30, 255],
  [255, 225, 120, 255],
];
const square = (x, y) => x >= 3 && x < 13 && y >= 3 && y < 13;

/** A 16-wide image with `isSolid(x, y)` pixels colored from COLORS and the rest `background`. */
function draw(isSolid, { colors = 4, height = 16, background = [0, 0, 0, 0] } = {}) {
  const rgba = new Uint8Array(16 * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < 16; x++) rgba.set(isSolid(x, y) ? COLORS[(x + y) % colors] : background, (y * 16 + x) * 4);
  }
  return { width: 16, height, rgba };
}

/** A 16x16 PNG built by hand: `rows` are the filtered scanlines, `ihdr` patches header bytes, `plte` adds a palette. */
function png({ colorType = 6, rows, ihdr = {}, plte, extra = 0, chunks = [] }) {
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const header = Buffer.from([0, 0, 0, 16, 0, 0, 0, 16, 8, colorType, 0, 0, 0]);
  for (const [index, value] of Object.entries(ihdr)) header[index] = value;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    ...(plte ? [chunk("PLTE", plte)] : []),
    chunk("IDAT", deflateSync(Buffer.concat([rows, Buffer.alloc(extra)]))),
    ...chunks.map((type) => chunk(type, Buffer.alloc(0))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("each rule fails the shape it's for, and only the visible first frame counts", () => {
  const cases = [
    ["an opaque tile", draw(() => true), /no transparent background/],
    ["a frame around a transparent middle", draw((x, y) => x < 2 || y < 2 || x > 13 || y > 13), /canvas edge/],
    ["a one-pixel diagonal line", draw((x, y) => x === y && x > 0 && x < 15), /inside its outline/],
    ["a small square", draw((x, y) => x >= 6 && x < 10 && y >= 6 && y < 10), /covers 6%.*spans 25%/],
    ["a square in a corner", draw((x, y) => x >= 1 && x < 9 && y >= 1 && y < 9), /off center/],
    ["a two-color shape", draw(square, { colors: 2 }), /2 colors/],
  ];
  for (const [description, image, expected] of cases) {
    assert.match(iconProblems(measureIcon(image)).join("; "), expected, description);
  }
  const passes = [
    ["a centered, shaded square", draw(square)],
    [
      "the same square on a background with alpha 8, which the game shows as transparent",
      draw(square, { background: [0, 0, 0, 8] }),
    ],
    [
      "a 16x64 strip whose first frame is the square and whose other frames are empty",
      draw((x, y) => y < 16 && square(x, y), { height: 64 }),
    ],
  ];
  for (const [description, image] of passes) assert.deepEqual(iconProblems(measureIcon(image)), [], description);
});

// Icons agents drew in skill eval runs.
test("icon samples get the expected verdicts", () => {
  const verdicts = [
    ["thin-sword.png", "a sword drawn as a three-color diagonal stripe", /3 colors/],
    ["crude-wand.png", "a flat two-color blob for a wand", /off center/],
    ["gradient-texture.png", "a full-canvas gradient for a crystal heart", /no transparent background/],
    ["copper-helmet.png", "an outlined, shaded helmet", null],
    ["magic-wand.png", "a thin but outlined and shaded wand", null],
  ];
  for (const [file, description, problem] of verdicts) {
    const { problems } = judgeIconFile(path.join(SAMPLES, file));
    if (problem) assert.match(problems.join("; "), problem, `${file} (${description}) should fail`);
    else assert.deepEqual(problems, [], `${file} (${description}) should pass`);
  }
});

test("the decoder reads palette PNGs and rejects malformed or oversized ones", () => {
  const original = fs.readFileSync(path.join(SAMPLES, "magic-wand.png"));
  // The same wand as a 4-bit palette PNG with transparency.
  assert.deepEqual(decodePng(fs.readFileSync(path.join(SAMPLES, "magic-wand-indexed.png"))), decodePng(original));

  const badCrc = Buffer.from(original);
  badCrc[29] ^= 0xff;
  assert.throws(() => decodePng(badCrc), /bad CRC/);
  assert.throws(() => decodePng(original.subarray(0, original.length - 12)), /ends before its IEND/);

  const rgbaRows = Buffer.alloc(16 * 65);
  assert.throws(() => decodePng(png({ rows: rgbaRows, ihdr: { 10: 1 } })), /invalid IHDR/);
  assert.throws(() => decodePng(png({ rows: rgbaRows, chunks: ["ABCD"] })), /unknown critical chunk ABCD/);
  const paletteRows = Buffer.alloc(16 * 17, 5);
  for (let y = 0; y < 16; y++) paletteRows[y * 17] = 0;
  assert.throws(() => decodePng(png({ colorType: 3, rows: paletteRows, plte: Buffer.from([1, 2, 3]) })), /no color 5/);
  // A few stray bytes after the last row are ignored, as image loaders do; far more is rejected.
  assert.equal(decodePng(png({ rows: rgbaRows, extra: 4 })).width, 16);
  assert.throws(() => decodePng(png({ rows: rgbaRows, extra: 1 << 20 })), /doesn't fit its size/);

  const big = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "item-icon-")), "big.png");
  try {
    fs.writeFileSync(big, Buffer.concat([original, Buffer.alloc(5 * 1024 * 1024)]));
    assert.throws(() => judgeIconFile(big), /too large/);
  } finally {
    fs.rmSync(path.dirname(big), { recursive: true, force: true });
  }
});

test("an icon is measured as its pixel art: upscaling and hidden colors under transparency don't count", () => {
  const icon = decodePng(fs.readFileSync(path.join(SAMPLES, "copper-helmet.png")));
  const scaled = { width: 48, height: 48, rgba: new Uint8Array(48 * 48 * 4) };
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < 48; x++) {
      const source = (Math.floor(y / 3) * 16 + Math.floor(x / 3)) * 4;
      scaled.rgba.set(icon.rgba.subarray(source, source + 4), (y * 48 + x) * 4);
    }
  }
  // An invisible pixel with a different color doesn't stop the scale from being found.
  scaled.rgba.set([255, 0, 0, 0], 0);
  const measured = measureIcon(scaled);
  assert.equal(measured.scale, 3);
  const art = (m) => ({ ...m, width: undefined, height: undefined, scale: undefined });
  assert.deepEqual(art(measured), art(measureIcon(icon)));
});

test("the check selects items by name, identifier, or armor slot", () => {
  const pond = { projectRoot: path.join(FIXTURES, "pond-addon") };
  assert.equal(checkItemIcon({ item: "snail_shell" }, pond).status, "pass");

  // The fixture's magic hammer is a three-color placeholder that tasks ask agents to redraw.
  const fungi = { projectRoot: path.join(FIXTURES, "fungi-addon") };
  assert.match(checkItemIcon({ item_id: "fungi:magic_hammer" }, fungi).detail, /magic_hammer\.png: 3 colors/);
  assert.match(checkItemIcon({ item_id: "fungi:mushroom_stew_deluxe" }, fungi).detail, /2 colors/);
  assert.equal(checkItemIcon({ item: "hammer", thresholds: { min_colors: 3 } }, fungi).status, "pass");
  // Names don't include the namespace.
  assert.match(checkItemIcon({ item: "fungi" }, fungi).detail, /no item's name contains fungi/);
  assert.match(checkItemIcon({ slots: ["slot.armor.head"] }, fungi).detail, /no item is worn in slot\.armor\.head/);
  assert.match(checkItemIcon({ item: [] }, fungi).detail, /invalid check: item isn't a name or a list of names/);
  const typo = checkItemIcon({ item_id: "fungi:magic_hammer", thresholds: { min_colors: "four" } }, fungi);
  assert.deepEqual(typo, { status: "ungraded", detail: "invalid check: threshold min_colors isn't a number" });
  assert.match(checkItemIcon({ itemid: "fungi:magic_hammer" }, fungi).detail, /invalid check: unknown setting itemid/);
});

test("the check uses the linked resource pack, the icon shapes the game reads, and nothing outside the project", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "item-icon-"));
  const root = path.join(temp, "project");
  try {
    const write = (rel, content) => {
      const file = path.join(temp, ...rel.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const raw = typeof content === "string" || Buffer.isBuffer(content);
      fs.writeFileSync(file, raw ? content : JSON.stringify(content));
    };
    const item = (id, icon, slot) => ({
      "minecraft:item": {
        description: { identifier: id },
        components: {
          ...(icon ? { "minecraft:icon": icon } : {}),
          ...(slot ? { "minecraft:wearable": { slot } } : {}),
        },
      },
    });
    const sample = (file) => fs.readFileSync(path.join(SAMPLES, file));
    // Two versions of one resource pack; the behavior pack depends on the second, which sorts last.
    write("project/behavior_packs/bp/manifest.json", {
      header: { uuid: "bp" },
      dependencies: [{ uuid: "RP", version: [2, 0, 0] }],
    });
    write("project/resource_packs/a/manifest.json", { header: { uuid: "rp", version: [1, 0, 0] } });
    write("project/resource_packs/b/manifest.json", { header: { uuid: "rp", version: [2, 0, 0] } });
    write("project/resource_packs/a/textures/item_texture.json", {
      texture_data: { "test:heart": { textures: "textures/items/heart" }, "test:far": { textures: "../../outside" } },
    });
    write("project/resource_packs/a/textures/items/heart.png", sample("gradient-texture.png"));
    // A split item: the behavior pack definition has no icon, and each resource pack version defines one.
    write("project/behavior_packs/bp/items/boots.json", item("test:boots", undefined, "slot.armor.feet"));
    write("project/resource_packs/a/items/boots.json", item("test:boots", "test:heart"));
    write("project/resource_packs/b/items/boots.json", item("test:boots", "test:heart"));
    write(
      "project/resource_packs/b/textures/item_texture.json",
      `{
        // Minecraft accepts comments and trailing commas.
        "texture_data": {
          "test:heart": { "textures": "textures\\\\items\\\\heart.png" },
          "test:gem": { "textures": { "variations": [{ "path": "textures/items/gem" }] } },
          "test:shiny": { "textures": "textures/items/shiny" },
          "test:dull": { "textures": "textures/items/dull" },
          "test:stone": { "textures": "textures/items/stone" },
          "test:inner": { "textures": "textures/items/inner/heart" },
          "sword": { "textures": ["textures/items/diamond_sword"] },
        },
      }`
    );
    write("project/resource_packs/b/textures/items/heart.png", sample("copper-helmet.png"));
    write("project/resource_packs/b/textures/items/gem.png", sample("magic-wand.png"));
    write("project/resource_packs/b/textures/items/dull.png", sample("thin-sword.png"));
    write("project/resource_packs/b/textures/items/stone.tga", Buffer.alloc(64));
    write("project/behavior_packs/bp/items/heart.json", item("test:heart", "test:heart"));
    write("project/behavior_packs/bp/items/gem.json", item("test:gem", { textures: { fancy: "test:gem" } }));
    write("project/behavior_packs/bp/items/cap.json", item("test:crimson_cap", "test:heart", "slot.armor.head"));
    write("project/behavior_packs/bp/items/sword.json", item("test:sword", { texture: "sword" }));
    write("project/behavior_packs/bp/items/far.json", item("test:far", "test:far"));
    write("project/behavior_packs/bp/items/lost.json", item("test:lost", "test:lost"));
    write("project/behavior_packs/bp/items/shiny.json", item("test:shiny", "test:shiny"));
    write("project/behavior_packs/bp/items/rock.json", item("test:rock"));
    write("project/behavior_packs/bp/items/stone.json", item("test:stone", "test:stone"));
    write("project/behavior_packs/bp/items/inner.json", item("test:inner", "test:inner"));
    // Found second by its name, so the check must grade every match, not just the first.
    write("project/behavior_packs/bp/items/zz_dull.json", item("test:dull_gem", "test:dull"));

    const run = (check) => checkItemIcon(check, { projectRoot: root });
    assert.equal(run({ item: "heart", item_id: "test:gem", slots: ["slot.armor.head"] }).status, "pass");
    assert.deepEqual(run({ slots: ["slot.armor.feet"] }), {
      status: "pass",
      detail: "resource_packs/b/textures/items/heart.png passes the icon checks",
    });
    assert.match(run({ item: "gem" }).detail, /dull\.png: .*3 colors/);
    // With slots, armor isn't picked by name, so it can't stand in for the named item.
    assert.match(
      run({ item: ["cap", "crimson"], slots: ["slot.armor.head"] }).detail,
      /no item's name contains cap or crimson/
    );
    assert.equal(run({ item: "stone" }).status, "ungraded");
    assert.match(run({ item: "stone", require_project_texture: true }).detail, /stone\.tga isn't a PNG/);
    const sword = run({ item: "sword" });
    assert.equal(sword.status, "ungraded");
    assert.match(sword.detail, /textures\/items\/diamond_sword isn't in the project/);
    assert.equal(run({ item: "sword", require_project_texture: true }).status, "fail");
    assert.match(run({ item: "far" }).detail, /points outside the resource pack/);
    assert.match(run({ item: "lost" }).detail, /no item_texture\.json defines/);
    assert.match(run({ item: "rock" }).detail, /has no minecraft:icon/);

    // A linked image or atlas is never read, even when it points at a good icon.
    write("outside/shiny.png", sample("copper-helmet.png"));
    write("outside/atlas.json", { texture_data: { "test:lost": { textures: "textures/items/heart" } } });
    try {
      fs.symlinkSync(
        path.join(temp, "outside", "shiny.png"),
        path.join(root, "resource_packs/b/textures/items/shiny.png")
      );
      fs.mkdirSync(path.join(root, "resource_packs/c/textures"), { recursive: true });
      fs.symlinkSync(
        path.join(temp, "outside", "atlas.json"),
        path.join(root, "resource_packs/c/textures/item_texture.json")
      );
      // A linked folder is skipped even when it points inside the project.
      const inner = path.join(root, "resource_packs/b/textures/items/inner");
      fs.symlinkSync(path.join(root, "resource_packs/a/textures/items"), inner, "dir");
    } catch (e) {
      if (e.code === "EPERM" || e.code === "EACCES") return t.skip("can't create symbolic links here");
      throw e;
    }
    assert.match(run({ item: "shiny" }).detail, /shiny isn't in the project/);
    assert.match(run({ item: "lost" }).detail, /no item_texture\.json defines/);
    assert.match(run({ item: "inner" }).detail, /inner\/heart isn't in the project/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("the CLI prints each icon's verdict, or runs one check, and exits with 1 on a failure", () => {
  const result = spawnSync(process.execPath, [path.join(HERE, "item-icon.mjs"), path.join(FIXTURES, "fungi-addon")], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^FAIL fungi:magic_hammer .*3 colors/m);

  // design-model 2's check, read from its evals.json, fails the fixture's placeholder hammer.
  const evalRun = spawnSync(
    process.execPath,
    [path.join(HERE, "item-icon.mjs"), path.join(FIXTURES, "fungi-addon"), "--eval", "design-model/2"],
    { encoding: "utf8" }
  );
  assert.equal(evalRun.status, 1, evalRun.stderr);
  assert.match(evalRun.stdout, /^FAIL .*magic_hammer\.png: 3 colors/);
});
