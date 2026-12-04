// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "../app/CreatorToolsHost";
import { assert } from "chai";
import NpmModule from "../devproject/NpmModule";
import { upgradeContent, UpgradeInputError, REPORT_JSON_NAME, REPORT_MARKDOWN_NAME } from "../upgrade/ContentUpgrader";
import { migrateDefinition } from "../upgrade/areas/FormatVersionUpgrade";
import { pickModuleVersions } from "../upgrade/areas/ScriptModuleUpgrade";
import { IUpgradeTarget } from "../upgrade/UpgradeTargets";
import { IUpgradeOptions, IUpgradeReport } from "../upgrade/UpgradeTypes";
import MemoryUpgradeFiles from "./UpgradeTestFiles";

const target = (version: string): IUpgradeTarget => ({
  version,
  isLatest: true,
  latestStable: version,
  latestSource: "online",
});
const TARGET = target("1.21.100");
const json = (value: unknown) => JSON.stringify(value, null, 2);
const day = (d: number) => new Date(Date.UTC(2026, 0, d)).toISOString();

function registry(latest: string, versions: string[]) {
  return new NpmModule({
    name: "@minecraft/server",
    "dist-tags": { latest },
    versions: Object.fromEntries(versions.map((v) => [v, {}])),
    time: Object.fromEntries(versions.map((v) => [v, day(10)])),
  } as any);
}

const SERVER = registry("1.19.0", ["1.1.0", "1.19.0", "2.0.0-beta.1.21.100-stable"]);
const lookup = (module: NpmModule) => async (name: string) => (name === "@minecraft/server" ? module : undefined);

function manifest(name: string, uuid: string, type: string, extra: object = {}) {
  return json({
    format_version: 2,
    header: { name, uuid, version: [1, 0, 0], min_engine_version: [1, 16, 0] },
    modules: [{ type, uuid: uuid + "-module", version: [1, 0, 0] }],
    ...extra,
  });
}

function behaviorPack(files: MemoryUpgradeFiles, folder: string, name: string, moduleVersion: string) {
  files.put(
    `${folder}/manifest.json`,
    manifest(name, name + "-uuid", "data", {
      dependencies: [{ module_name: "@minecraft/server", version: moduleVersion }],
    })
  );
}

async function run(input: MemoryUpgradeFiles, options: Partial<IUpgradeOptions> = {}) {
  const output = new MemoryUpgradeFiles(input);
  const report = await upgradeContent(
    input,
    { target: TARGET, areas: [], lookupModule: lookup(SERVER), ...options },
    { dryRun: false, destination: output }
  );
  return { output, report };
}

const kinds = (report: IUpgradeReport, path: string) =>
  report.findings.filter((f) => f.path === path).map((f) => `${f.area}:${f.location}:${f.kind}`);

describe("ContentUpgrader", () => {
  it("copies every file byte for byte, applies the upgrades, and changes nothing on a second run", async () => {
    const input = new MemoryUpgradeFiles();
    input.put(
      "bp/manifest.json",
      manifest("Gem BP", "bp-uuid", "data", {
        dependencies: [
          { module_name: "@minecraft/server", version: "1.1.0" },
          { uuid: "rp-uuid", version: [1, 0, 0] },
        ],
      })
    );
    input.put("bp/package.json", json({ dependencies: { "@minecraft/server": "^1.1.0" } }));
    input.put(
      "bp/items/gem.json",
      json({
        format_version: "1.20.0",
        "minecraft:item": { description: { identifier: "t:gem" }, components: { "minecraft:foil": true } },
      })
    );
    input.put(
      "bp/blocks/old.json",
      json({
        format_version: "1.20.0",
        "minecraft:block": {
          description: { identifier: "t:old" },
          components: { "minecraft:on_interact": { event: "e" } },
        },
      })
    );
    // Folders and files that project storage skips, and bytes that aren't UTF-8.
    input.put("bp/textures/test/token.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]));
    input.put("bp/shaders/glsl/x.vertex", "void main() {}\r\n");
    input.put("bp/assets/payload.bin", new Uint8Array([0xff, 0x00, 0xfe, 0x80, 0xc3]));
    input.put("bp/notes.xyz", "keep me");
    input.folders.add("bp/structures");
    input.put("rp/manifest.json", manifest("Gem RP", "rp-uuid", "resources"));
    // The world's own copy of the pack already has the target engine version, so only the bump reaches it.
    input.put(
      "world/behavior_packs/gem/manifest.json",
      json({
        format_version: 2,
        header: { name: "Gem BP", uuid: "bp-uuid", version: [1, 0, 0], min_engine_version: [1, 21, 100] },
        modules: [{ type: "data", uuid: "bp-uuid-module", version: [1, 0, 0] }],
      })
    );
    input.put("world/level.dat", new Uint8Array([10, 0, 0, 0, 0xff]));
    input.put("world/db/000003.log", new Uint8Array([0xfe, 0xed]));
    input.put("world/world_behavior_packs.json", json([{ pack_id: "bp-uuid", version: [1, 0, 0] }]));
    input.put(".mct/prefs.mctp.json", "{}");
    input.put(".mct/mcp/prefs.json", json({ allowImageFileWritesInDescendentFolders: true }));
    // A previous run's report, in other letter case, is replaced rather than copied.
    input.put("UPGRADE-REPORT.md", "# Content upgrade report\n");
    input.put(".git/HEAD", "ref: refs/heads/main");
    input.put("bp/node_modules/x/index.js", "x");

    const { output, report } = await run(input);

    const leftOut = [".git/HEAD", ".mct/mcp/prefs.json", "bp/node_modules/x/index.js", "UPGRADE-REPORT.md"];
    assert.deepEqual(
      Array.from(output.files.keys()).sort(),
      [
        ...Array.from(input.files.keys()).filter((p) => !leftOut.includes(p)),
        REPORT_JSON_NAME,
        REPORT_MARKDOWN_NAME,
      ].sort()
    );
    for (const [path, bytes] of input.files) {
      if (!leftOut.includes(path) && !report.changedFiles.includes(path)) {
        assert.deepEqual(output.files.get(path), bytes, path);
      }
    }
    assert.deepEqual(Array.from(output.folders), ["bp/structures"]);
    assert.equal(report.fileCount, input.files.size - leftOut.length);
    assert.match(report.notes.join("\n"), /\.git\/, bp\/node_modules\/.*\.mct\/mcp\/prefs\.json.*UPGRADE-REPORT\.md/s);

    const bp = output.json("bp/manifest.json");
    assert.deepEqual(bp.header.min_engine_version, [1, 21, 100]);
    assert.deepEqual(bp.header.version, [1, 0, 1]);
    assert.deepEqual(bp.dependencies, [
      { module_name: "@minecraft/server", version: "1.19.0" },
      { uuid: "rp-uuid", version: [1, 0, 1] },
    ]);
    assert.deepEqual(output.json("rp/manifest.json").header.version, [1, 0, 1]);
    assert.deepEqual(output.json("world/behavior_packs/gem/manifest.json").header.version, [1, 0, 1]);
    assert.deepEqual(output.json("world/world_behavior_packs.json"), [{ pack_id: "bp-uuid", version: [1, 0, 1] }]);
    assert.include(output.text("bp/package.json"), '"^1.19.0"');
    assert.deepEqual(output.json("bp/items/gem.json"), {
      format_version: "1.21.100",
      "minecraft:item": { description: { identifier: "t:gem" }, components: { "minecraft:glint": true } },
    });

    assert.deepEqual(kinds(report, "bp/manifest.json"), [
      "scripts:dependencies/0:versionRaised",
      "manifests:header.min_engine_version:versionRaised",
      "manifests:dependencies/1:equivalent",
      "manifests:header.version:equivalent",
    ]);
    assert.deepEqual(kinds(report, "bp/blocks/old.json"), [
      "formatversions:components/minecraft:on_interact:noEquivalent",
    ]);
    assert.equal(report.minimumClientVersion, "1.21.100");
    assert.equal(output.json(REPORT_JSON_NAME).changedFiles.length, report.changedFiles.length);
    assert.include(output.text(REPORT_MARKDOWN_NAME), "## Version raised: playtest these");

    const again = await run(output);
    assert.deepEqual(again.report.changedFiles, []);
    assert.match(again.report.notes.join("\n"), /previous upgrade report/);
  });

  it("keeps a definition unchanged when a raise would make it invalid, and names visible changes", async () => {
    const input = new MemoryUpgradeFiles();
    behaviorPack(input, "bp", "bp", "1.1.0");
    const block = json({
      format_version: "1.21.120",
      "minecraft:block": {
        description: { identifier: "t:b" },
        components: {
          "minecraft:geometry": "g",
          "minecraft:material_instances": { "*": { texture: "t" } },
          "minecraft:item_visual": { geometry: "g", material_instances: { "*": { ambient_occlusion: false } } },
          "minecraft:unit_cube": {},
        },
      },
    });
    input.put("bp/blocks/b.json", block);
    // A valid block is raised, with what will look different named for the playtest.
    input.put(
      "bp/blocks/pot.json",
      json({
        format_version: "1.21.100",
        "minecraft:block": {
          description: { identifier: "t:pot" },
          components: {
            "minecraft:geometry": "g",
            "minecraft:material_instances": { "*": { texture: "dirt" }, up: { texture: "grass" } },
            "minecraft:flower_pottable": {},
          },
        },
      })
    );
    input.put(
      "rp/textures/terrain_texture.json",
      json({
        texture_data: {
          // A variation object can be the textures, or one of the textures in an array.
          dirt: { textures: { variations: [{ path: "a" }, { path: "b" }] } },
          grass: {
            textures: [
              {
                variations: [
                  { path: "c", weight: 1 },
                  { path: "d", weight: 2 },
                ],
              },
            ],
          },
        },
      })
    );

    const { output, report } = await run(input, { target: target("1.26.60"), areas: ["formatversions"] });

    assert.equal(output.text("bp/blocks/b.json"), block);
    assert.notInclude(report.changedFiles, "bp/blocks/b.json");
    assert.deepEqual(kinds(report, "bp/blocks/b.json"), [
      "formatversions:components/minecraft:unit_cube:manualReview",
      "formatversions:components/minecraft:item_visual/material_instances:manualReview",
    ]);
    assert.equal(output.json("bp/blocks/pot.json").format_version, "1.26.60");
    assert.deepEqual(kinds(report, "bp/blocks/pot.json"), [
      "formatversions:format_version:versionRaised",
      "formatversions:components/minecraft:material_instances:versionRaised",
      "formatversions:components/minecraft:flower_pottable:versionRaised",
    ]);
    const varied = report.findings.find(
      (f) => f.path === "bp/blocks/pot.json" && f.location?.endsWith("material_instances")
    );
    assert.include(varied!.message, "(dirt, grass)");
  });

  it("without the functions area, keeps the engine version of a behavior pack with commands, and a dry run without lookups writes nothing", async () => {
    const input = new MemoryUpgradeFiles();
    behaviorPack(input, "bp", "bp", "1.1.0");
    // The pack's only commands sit under a folder with its own manifest; Minecraft still loads them with bp.
    input.put("bp/functions/lib/manifest.json", manifest("lib", "lib-uuid", "resources"));
    input.put("bp/functions/lib/tick.mcfunction", "# comment\nsay hi\n");
    input.put("rp/manifest.json", manifest("rp", "rp-uuid", "resources"));
    // Molang follows min_engine_version, and dropped block_property at 1.20.50.
    behaviorPack(input, "blocks-bp", "blocks-bp", "1.1.0");
    // Any letter case, and JSON escapes count; a comment doesn't.
    input.put(
      "blocks-bp/blocks/lamp.json",
      '{ "format_version": "1.21.100", "minecraft:block": { "permutations": [' +
        '{ "condition": "QUERY.\\u0042lock_Property(\'t:on\')", "components": {} }] } }'
    );
    behaviorPack(input, "comment-bp", "comment-bp", "1.1.0");
    input.put(
      "comment-bp/blocks/lamp.json",
      '{ // Was query.block_property\n "format_version": "1.21.100", "minecraft:block": {} }'
    );

    const areas: IUpgradeOptions["areas"] = ["scripts", "formatversions", "manifests"];
    const report = await upgradeContent(input, { target: TARGET, areas }, { dryRun: true });

    assert.deepEqual(kinds(report, "bp/manifest.json"), [
      "scripts:dependencies/0:manualReview",
      "manifests:header.min_engine_version:blocked",
    ]);
    const blocked = report.findings.find((f) => f.kind === "blocked" && f.path === "bp/manifest.json");
    assert.include(blocked!.message, "bp/functions/lib/tick.mcfunction");
    assert.include(kinds(report, "blocks-bp/manifest.json"), "manifests:header.min_engine_version:blocked");
    assert.include(kinds(report, "comment-bp/manifest.json"), "manifests:header.min_engine_version:versionRaised");
    assert.deepEqual(report.changedFiles, [
      "bp/functions/lib/manifest.json",
      "comment-bp/manifest.json",
      "rp/manifest.json",
    ]);
    assert.isTrue(report.dryRun);
  });

  it("never lowers a version, and reports the newest version players still need", async () => {
    const input = new MemoryUpgradeFiles();
    input.put(
      "new/manifest.json",
      json({
        format_version: 2,
        header: { name: "New", uuid: "new-uuid", version: [1, 0, 0], min_engine_version: [1, 26, 10] },
        modules: [{ type: "resources", uuid: "m", version: [1, 0, 0] }],
      })
    );
    input.put("old/manifest.json", manifest("Old", "old-uuid", "resources"));
    input.put(
      "wt/manifest.json",
      json({
        format_version: 2,
        header: { name: "Map", uuid: "wt-uuid", version: [1, 0, 0], base_game_version: [1, 26, 30] },
        modules: [{ type: "world_template", uuid: "m2", version: [1, 0, 0] }],
      })
    );
    behaviorPack(input, "bp", "bp", "1.1.0");
    input.put("bp/items/new.json", json({ format_version: "1.26.50", "minecraft:item": { components: {} } }));

    const { output, report } = await run(input, { target: target("1.21.0"), areas: ["manifests"] });

    assert.deepEqual(output.json("new/manifest.json").header.min_engine_version, [1, 26, 10]);
    assert.deepEqual(output.json("old/manifest.json").header.min_engine_version, [1, 21, 0]);
    assert.equal(report.minimumClientVersion, "1.26.50");
    assert.match(
      report.notes.join("\n"),
      /"New" already needs Minecraft 1\.26\.10.*"Map".*1\.26\.30.*up to 1\.26\.50/s
    );
  });

  it("keeps pack versions unique, references in their own form, and unsafe manifests unchanged", async () => {
    const input = new MemoryUpgradeFiles();
    input.put("rp/manifest.json", manifest("RP", "rp-uuid", "resources"));
    input.put(
      "rp-newer/manifest.json",
      json({
        format_version: 2,
        header: { name: "RP", uuid: "rp-uuid", version: "1.0.1", min_engine_version: "1.21.100" },
        modules: [{ type: "resources", uuid: "m", version: [1, 0, 0] }],
      })
    );
    input.put(
      "world/world_resource_packs.json",
      json([
        { pack_id: "rp-uuid", version: [1, 0, 0] },
        { pack_id: "rp-uuid", version: [1, 0, 1] },
      ])
    );
    input.put(
      "bp/manifest.json",
      json({
        format_version: 2,
        header: { name: "BP", uuid: "bp-uuid", version: "1.0.0", min_engine_version: [1, 16, 0] },
        modules: [{ type: "data", uuid: "d", version: [1, 0, 0] }],
        dependencies: [{ uuid: "rp-uuid", version: [1, 0, 0] }],
      })
    );
    input.put(
      "odd/manifest.json",
      json({
        format_version: 2,
        header: { name: "Odd", uuid: "odd-uuid", version: "1.0.0-beta", min_engine_version: [1, 16, 0] },
        modules: [{ type: "resources", uuid: "m3", version: [1, 0, 0] }],
      })
    );
    input.put("wt/manifest.json", manifest("Map", "wt-uuid", "world_template"));
    input.put("wt/resource_packs/inner/manifest.json", manifest("Inner", "inner-uuid", "resources"));
    // A template whose pack list points at a pack outside it changes with that pack.
    input.put("wt2/manifest.json", manifest("Map 2", "wt2-uuid", "world_template"));
    input.put("wt2/world_resource_packs.json", json([{ pack_id: "rp-uuid", version: [1, 0, 0] }]));
    // A pack whose version can't be raised keeps its manifest bytes when only another file changed.
    const tabbed = JSON.stringify(
      {
        format_version: 2,
        header: { name: "Beta", uuid: "beta-uuid", version: "1.0.0-beta", min_engine_version: [1, 21, 100] },
        modules: [{ type: "data", uuid: "m4", version: [1, 0, 0] }],
      },
      null,
      "\t"
    );
    input.put("beta/manifest.json", tabbed);
    input.put("beta/items/x.json", json({ format_version: "1.20.20", "minecraft:item": { components: {} } }));
    // A raw tab inside a string only parses after lenient fixes, which would also turn it into a space.
    const lenient = manifest("Tab\there", "t-uuid", "resources").replace("Tab\\there", "Tab\there");
    input.put("lenient/manifest.json", lenient);

    const { output, report } = await run(input, { areas: ["manifests", "formatversions"] });

    assert.deepEqual(output.json("rp/manifest.json").header.version, [1, 0, 2], "1.0.1 is taken by rp-newer");
    assert.deepEqual(output.json("wt2/manifest.json").header.version, [1, 0, 1]);
    assert.equal(output.text("beta/manifest.json"), tabbed);
    assert.include(kinds(report, "beta/manifest.json"), "manifests:header.version:manualReview");
    assert.equal(output.text("rp-newer/manifest.json"), input.text("rp-newer/manifest.json"));
    assert.deepEqual(output.json("world/world_resource_packs.json"), [
      { pack_id: "rp-uuid", version: [1, 0, 2] },
      { pack_id: "rp-uuid", version: [1, 0, 1] },
    ]);
    assert.equal(output.json("bp/manifest.json").header.version, "1.0.1");
    assert.deepEqual(output.json("bp/manifest.json").dependencies[0].version, [1, 0, 2]);
    assert.include(kinds(report, "odd/manifest.json"), "manifests:header.version:manualReview");
    assert.deepEqual(output.json("wt/manifest.json").header.version, [1, 0, 1], "a template changes with its packs");
    assert.equal(output.text("lenient/manifest.json"), lenient);
    assert.deepEqual(kinds(report, "lenient/manifest.json"), ["manifests:header.min_engine_version:manualReview"]);
  });

  it("doesn't bump a pack version when one copy of it can't be rewritten", async () => {
    // A manifest saved in Windows-1252 can't be read as a pack at all.
    const windows1252 = (text: string) => Uint8Array.from(Buffer.from(text.replace("?", "\u00e9"), "latin1"));
    const input = new MemoryUpgradeFiles();
    input.put("resource_packs/foo/manifest.json", manifest("Foo", "foo-uuid", "resources"));
    const lenient = manifest("Foo", "foo-uuid", "resources").replace('"name": "Foo"', '"name": "Foo\there"');
    input.put("worlds/w/resource_packs/foo/manifest.json", lenient);
    input.put("worlds/w/world_resource_packs.json", json([{ pack_id: "foo-uuid", version: [1, 0, 0] }]));
    input.put("resource_packs/bar/manifest.json", manifest("Bar", "bar-uuid", "resources"));
    input.put("worlds/w/resource_packs/bar/manifest.json", windows1252(manifest("Caf?", "bar-uuid", "resources")));

    const { output, report } = await run(input, { areas: ["manifests"] });

    assert.deepEqual(output.json("resource_packs/foo/manifest.json").header.version, [1, 0, 0]);
    assert.deepEqual(output.json("resource_packs/bar/manifest.json").header.version, [1, 0, 0]);
    assert.equal(output.text("worlds/w/world_resource_packs.json"), input.text("worlds/w/world_resource_packs.json"));
    assert.include(kinds(report, "resource_packs/foo/manifest.json"), "manifests:header.version:manualReview");

    // Nor when a manifest that depends on it can't be rewritten.
    const dependent = new MemoryUpgradeFiles();
    dependent.put("rp/manifest.json", manifest("RP", "rp-uuid", "resources"));
    dependent.put(
      "bp/manifest.json",
      manifest("B\tP", "bp-uuid", "data", { dependencies: [{ uuid: "rp-uuid", version: [1, 0, 0] }] }).replace(
        "B\\tP",
        "B\tP"
      )
    );
    // Or that couldn't be read as a pack at all.
    dependent.put("rp2/manifest.json", manifest("RP2", "rp2-uuid", "resources"));
    const old = manifest("Caf?", "old-uuid", "data", { dependencies: [{ uuid: "rp2-uuid", version: [1, 0, 0] }] });
    dependent.put("old/manifest.json", windows1252(old));
    const held = await run(dependent, { areas: ["manifests"] });
    assert.deepEqual(held.output.json("rp/manifest.json").header.version, [1, 0, 0]);
    assert.deepEqual(held.output.json("rp2/manifest.json").header.version, [1, 0, 0]);
    const heldFinding = held.report.findings.find(
      (f) => f.path === "rp/manifest.json" && f.location === "header.version"
    );
    assert.include(heldFinding!.suggestion, "Fix bp/manifest.json");
  });

  it("moves script modules only to a newer version in the same major version", async () => {
    const sameMajor = registry("1.19.0", ["1.12.0-beta.1.21.50-stable", "1.13.0-beta.1.21.100-stable"]);
    const newMajor = registry("1.19.0", ["1.13.0-beta.1.21.100-stable", "2.0.0-beta.1.21.100-stable"]);
    const olderRelease = registry("1.19.0", ["1.12.0-beta.1.21.90-stable"]);
    const cases: [NpmModule, string, string, string][] = [
      [sameMajor, "1.12.0-beta", "versionRaised", "1.13.0-beta"],
      [sameMajor, "1.14.0-beta", "manualReview", "1.14.0-beta"],
      [newMajor, "1.12.0-beta", "manualReview", "1.12.0-beta"],
      [olderRelease, "1.11.0-beta", "noEquivalent", "1.11.0-beta"],
      // A stable version newer than the one published for the target is kept, and reported.
      [SERVER, "1.20.0", "manualReview", "1.20.0"],
    ];
    for (const [module, current, kind, after] of cases) {
      const input = new MemoryUpgradeFiles();
      behaviorPack(input, "bp", "bp", current);
      const { output, report } = await run(input, { areas: ["scripts"], lookupModule: lookup(module) });
      const scripts = report.findings.filter((f) => f.area === "scripts").map((f) => `${f.location}:${f.kind}`);
      assert.deepEqual(scripts, [`dependencies/0:${kind}`], current);
      assert.equal(output.json("bp/manifest.json").dependencies[0].version, after, current);
    }
  });

  it("ties stable script module versions to the target's release, not npm's latest tag", () => {
    const module = new NpmModule({
      name: "@minecraft/server",
      "dist-tags": { latest: "1.20.0" },
      versions: { "1.19.0": {}, "2.0.0-beta.1.21.100-stable": {}, "1.20.0": {} },
      time: { "1.19.0": day(10), "2.0.0-beta.1.21.100-stable": day(10), "1.20.0": day(20) },
    } as any);
    assert.equal(pickModuleVersions(module, "1.21.100").stable, "1.19.0");
  });

  it("updates a package.json only from the packs it belongs to", async () => {
    const input = new MemoryUpgradeFiles();
    behaviorPack(input, "a", "a", "1.1.0");
    const aPackage = json({
      overrides: { "@minecraft/server": "^1.1.0" },
      dependencies: { "@minecraft/server": "^1.1.0" },
    });
    input.put("a/package.json", aPackage);
    behaviorPack(input, "b", "b", "2.0.0-beta");
    input.put("b/package.json", json({ dependencies: { "@minecraft/server": "^2.0.0-beta.1.21.90-stable" } }));
    // The same build in a range is pinned; with duplicate keys, the last one (the one npm reads) is edited.
    behaviorPack(input, "c", "c", "2.0.0-beta");
    const cPackage =
      '{ "devDependencies": { "@minecraft/server": "1.0.0", "@minecraft/server": "^2.0.0-beta.1.21.100-stable" } }';
    input.put("c/package.json", cPackage);
    // A newer beta build is never lowered, but the mismatch with the manifest is reported.
    behaviorPack(input, "d", "d", "2.0.0-beta");
    input.put("d/package.json", json({ dependencies: { "@minecraft/server": "2.0.0-beta.1.21.130-stable" } }));
    behaviorPack(input, "e", "e", "2.0.0-beta");
    input.put("e/package.json", json({ dependencies: { "@minecraft/server": "latest" } }));
    behaviorPack(input, "f", "f", "1.1.0");
    input.put("f/package.json", json({ dependencies: { "@minecraft/server": "^2.0.0" } }));
    behaviorPack(input, "g", "g", "1.19.0");
    input.put("g/package.json", json({ dependencies: { "@minecraft/server": "^2.0.0" } }));
    // Nor is an npm dependency moved across a major version.
    behaviorPack(input, "h", "h", "2.0.0-beta");
    input.put("h/package.json", json({ dependencies: { "@minecraft/server": "^1.10.0" } }));
    input.put("tools/package.json", json({ devDependencies: { "@minecraft/server": "^1.0.0" } }));
    behaviorPack(input, "shared/x", "x", "1.1.0");
    behaviorPack(input, "shared/y", "y", "2.0.0-beta");
    input.put("shared/package.json", json({ dependencies: { "@minecraft/server": "^1.1.0" } }));
    // A pack whose manifest can't be rewritten keeps its version, so a package.json it shares can't follow.
    behaviorPack(input, "kept/x", "x", "1.1.0");
    behaviorPack(input, "kept/y", "y", "1.1.0");
    input.put("kept/y/manifest.json", input.text("kept/y/manifest.json")!.replace('"name": "y"', '"name": "y\there"'));
    input.put("kept/package.json", json({ dependencies: { "@minecraft/server": "^1.1.0" } }));
    // So does one that couldn't be read as a pack at all, such as one saved in Windows-1252.
    behaviorPack(input, "latin/x", "x", "1.1.0");
    const latin = manifest("Caf?", "z-uuid", "data", {
      dependencies: [{ module_name: "@minecraft/server", version: "1.1.0" }],
    });
    input.put("latin/z/manifest.json", Uint8Array.from(Buffer.from(latin.replace("?", "\u00e9"), "latin1")));
    input.put("latin/package.json", json({ dependencies: { "@minecraft/server": "^1.1.0" } }));

    const { output, report } = await run(input, { areas: ["scripts"] });

    assert.equal(
      output.text("a/package.json"),
      aPackage.replace(/("dependencies": \{\s+"@minecraft\/server": )"\^1\.1\.0"/, '$1"^1.19.0"')
    );
    assert.deepEqual(output.json("b/package.json").dependencies, {
      "@minecraft/server": "2.0.0-beta.1.21.100-stable",
    });
    assert.equal(output.text("c/package.json"), cPackage.replace('"^2.0.0', '"2.0.0'));
    for (const path of ["d", "e", "f", "g", "h"].map((pack) => `${pack}/package.json`)) {
      assert.deepEqual(kinds(report, path), ["scripts:dependencies/@minecraft/server:manualReview"], path);
    }
    for (const path of ["tools/package.json", "shared/package.json", "kept/package.json", "latin/package.json"]) {
      assert.equal(output.text(path), input.text(path), path);
    }
    for (const path of ["shared/package.json", "kept/package.json", "latin/package.json"]) {
      assert.deepEqual(kinds(report, path), ["scripts:dependencies/@minecraft/server:manualReview"], path);
    }
    assert.deepEqual(
      report.areas.map((a) => a.id),
      ["manifests", "scripts"],
      "version bumps are counted even when only scripts ran"
    );
  });

  it("migrates item and block definitions only when every change is known to keep behavior", () => {
    const cases: {
      kind: "item" | "block";
      from?: string;
      to?: string;
      def: any;
      issues: string[];
      description?: object;
      components?: object;
      permutations?: object[];
    }[] = [
      {
        kind: "item",
        def: { description: { identifier: "t:i", category: "Equipment" }, components: {} },
        issues: [],
        description: { identifier: "t:i", menu_category: { category: "equipment" } },
      },
      {
        kind: "item",
        def: { description: { identifier: "t:i", category: "commands" }, components: {} },
        issues: ["manualReview"],
      },
      {
        kind: "block",
        from: "1.19.0",
        def: {
          description: { identifier: "t:b" },
          components: { "minecraft:creative_category": { category: "nature" }, "minecraft:destroy_time": 2 },
        },
        issues: [],
        description: { identifier: "t:b", menu_category: { category: "nature" } },
        components: { "minecraft:destructible_by_mining": { seconds_to_destroy: 2 } },
      },
      {
        kind: "item",
        def: { description: { identifier: "t:i" }, components: { "minecraft:custom_components": ["t:c"] } },
        issues: ["manualReview"],
      },
      {
        kind: "block",
        def: {
          description: { identifier: "t:b" },
          components: {},
          permutations: [{ condition: "1", components: { "minecraft:custom_components": ["t:c"] } }],
        },
        issues: ["manualReview"],
      },
      {
        kind: "block",
        from: "1.19.0",
        def: { description: { identifier: "t:b" }, components: { "minecraft:explosion_resistance": 3 } },
        issues: ["manualReview"],
      },
    ];
    const crossing: typeof cases = [
      {
        kind: "block",
        from: "1.26.0",
        def: { description: { identifier: "t:b" }, components: { "minecraft:collision_box": { origin: [0, 0, 0] } } },
        issues: [],
        components: { "minecraft:collision_box": [{ origin: [0, 0, 0] }] },
      },
      {
        kind: "block",
        from: "1.20.80",
        def: { description: { identifier: "t:b" }, components: { "minecraft:friction": 0.4 } },
        issues: [],
      },
      {
        kind: "item",
        from: "1.21.10",
        to: "1.21.80",
        def: { description: { identifier: "t:i" }, components: { "minecraft:custom_components": ["t:c"] } },
        issues: [],
      },
      {
        kind: "item",
        from: "1.20.40",
        def: { description: { identifier: "t:i" }, components: { "tag:t:sharp": {} } },
        issues: [],
        components: { "minecraft:tags": { tags: ["t:sharp"] } },
      },
      {
        kind: "item",
        from: "1.21.50",
        def: {
          description: { identifier: "t:i", menu_category: { category: "equipment", group: "itemGroup.name.sword" } },
        },
        issues: [],
        description: {
          identifier: "t:i",
          menu_category: { category: "equipment", group: "minecraft:itemGroup.name.sword" },
        },
      },
      {
        kind: "block",
        from: "1.20.0",
        def: {
          description: { identifier: "t:b", properties: { "t:on": [false, true] } },
          components: {},
          permutations: [
            {
              condition: "q.block_property('t:on') && 'q.block_property' == 'q.block_property'",
              components: { "minecraft:loot": "loot_tables/q.block_property.json" },
            },
          ],
        },
        issues: [],
        description: { identifier: "t:b", states: { "t:on": [false, true] } },
        // Molang follows min_engine_version, so conditions are the manifests area's concern.
        permutations: [
          {
            condition: "q.block_property('t:on') && 'q.block_property' == 'q.block_property'",
            components: { "minecraft:loot": "loot_tables/q.block_property.json" },
          },
        ],
      },
      {
        kind: "block",
        from: "1.19.0",
        def: {
          description: { identifier: "t:b" },
          components: { "minecraft:flammable": { flame_odds: 5, burn_odds: 20 }, "minecraft:display_name": "t.b" },
        },
        issues: [],
        components: {
          "minecraft:flammable": { catch_chance_modifier: 5, destroy_chance_modifier: 20 },
          "minecraft:display_name": "tile.t.b.name",
        },
      },
      {
        kind: "item",
        from: "1.16.100",
        def: { description: { identifier: "t:i" }, components: {} },
        issues: ["manualReview"],
      },
      {
        kind: "item",
        from: "1.20.50",
        def: { description: { identifier: "t:i" }, components: { "minecraft:on_use": {} } },
        issues: [],
      },
      {
        kind: "block",
        from: "1.26.10",
        to: "1.26.20",
        def: {
          description: { identifier: "t:b" },
          components: { "minecraft:redstone_producer": { power: 15 } },
          permutations: [
            {
              condition: "1",
              components: {
                "minecraft:redstone_producer": { power: 1 },
                "minecraft:geometry": "g",
                "minecraft:material_instances": {},
              },
            },
          ],
        },
        issues: [],
      },
      {
        kind: "block",
        from: "1.20.0",
        def: { description: "t:b", components: {} },
        issues: ["manualReview"],
      },
      // From 1.21.40, numbers and booleans aren't interchangeable, and whole-number fields take no fractions.
      // minecraft:foil becomes minecraft:glint at 1.20.20 and is checked under its new name.
      ...["1.21.40", "1.21.30"].map((to) => ({
        kind: "item" as const,
        from: "1.20.10",
        to,
        def: {
          description: { identifier: "t:i", menu_category: { category: "items", is_hidden_in_commands: 1 } },
          components: {
            "minecraft:foil": 1,
            "minecraft:max_stack_size": 16.5,
            "minecraft:fuel": { duration: true },
            "minecraft:food": { nutrition: 4, saturation_modifier: 0.6 },
            "minecraft:block_placer": {
              block: "t:b",
              use_on: ["t:x", { name: "t:y", states: { growth: 3.5 } }, { name: "t:z", states: { age: 2, lit: true } }],
            },
          },
        },
        issues: to === "1.21.40" ? Array(5).fill("manualReview") : [],
      })),
      // The item and flower-pot visuals embed a geometry and material instances, so the same changes apply.
      ...["1.26.20", "1.26.10"].map((to) => ({
        kind: "block" as const,
        from: "1.21.120",
        to,
        def: {
          description: { identifier: "t:b" },
          components: {
            "minecraft:geometry": "g",
            "minecraft:material_instances": { "*": { texture: "t", ambient_occlusion: 1.0 } },
            "minecraft:item_visual": { geometry: "g", material_instances: { "*": { ambient_occlusion: false } } },
            "minecraft:embedded_visual": { geometry: "g", material_instances: { "*": { ambient_occlusion: 12 } } },
          },
        },
        issues: to === "1.26.20" ? ["manualReview", "manualReview"] : [],
      })),
      {
        kind: "block",
        from: "1.21.120",
        to: "1.26.20",
        def: {
          description: { identifier: "t:b" },
          components: {
            "minecraft:geometry": "g",
            "minecraft:material_instances": { "*": { texture: "t" } },
            "minecraft:item_visual": {
              geometry: "minecraft:geometry.full_block",
              material_instances: { "*": { texture: "t", ambient_occlusion: 0.5 } },
            },
          },
        },
        issues: [],
        components: {
          "minecraft:geometry": "g",
          "minecraft:material_instances": { "*": { texture: "t" } },
          "minecraft:item_visual": {
            geometry: "minecraft:geometry.full_block_v1",
            material_instances: { "*": { texture: "t", ambient_occlusion: 0.5 } },
          },
        },
      },
      // From 1.26.20, the block parser rejects values older formats accepted; valid values still upgrade.
      ...[
        ["1.26.20", "review:shape_", true, 45, [], { group: "" }, 8],
        ["1.26.10", "review:shape_", true, 45, [], { group: "" }, 0],
        [
          "1.26.20",
          "minecraft:unit_cube",
          15,
          90,
          ["minecraft:corner_and_cardinal_direction"],
          { category: "items", group: "minecraft:itemGroup.name.planks" },
          0,
        ],
      ].map(([to, shape, light, offset, states, menu, count]) => ({
        kind: "block" as const,
        from: "1.26.0",
        to: to as string,
        def: {
          description: {
            identifier: "t:b",
            menu_category: menu,
            traits: {
              "minecraft:placement_direction": {
                enabled_states: ["minecraft:cardinal_direction", ...(states as string[])],
                y_rotation_offset: offset,
                blocks_to_corner_with: ["t:b"],
              },
            },
          },
          components: {
            "minecraft:geometry": "g",
            "minecraft:material_instances": { "*": { texture: "t" } },
            "minecraft:embedded_visual": {
              geometry: { identifier: "g", culling_shape: shape },
              material_instances: { "*": { texture: "t" } },
            },
            "minecraft:light_emission": light,
            "minecraft:light_dampening": count ? 7.5 : 0,
          },
          permutations: count ? [{ condition: "1", components: { "minecraft:flower_pottable": {} } }] : [],
        },
        issues: Array(count as number).fill("manualReview"),
      })),
      // From 1.26.20, the parser rejects leftovers older formats ignored, and some components in permutations.
      ...["1.26.20", "1.26.60", "1.26.10"].map((to) => ({
        kind: "block" as const,
        from: "1.21.110",
        to,
        def: {
          description: { identifier: "t:b" },
          components: {
            "minecraft:geometry": "g",
            "minecraft:material_instances": { "*": { texture: "t" } },
            "minecraft:unit_cube": {},
            "minecraft:breathability": "solid",
            "minecraft:queued_ticking": {},
            "minecraft:random_ticking": {},
            "minecraft:on_interact": {},
          },
          permutations: [{ condition: "1", components: { "minecraft:support": { shape: "stair" } } }],
        },
        issues: to === "1.26.10" ? [] : Array(6).fill("manualReview"),
      })),
      // From 1.21.80, geometry and material_instances go together, counting the root a permutation adds to.
      {
        kind: "block",
        from: "1.21.70",
        to: "1.21.80",
        def: { description: { identifier: "t:b" }, components: { "minecraft:material_instances": {} } },
        issues: ["manualReview"],
      },
      {
        kind: "block",
        from: "1.21.70",
        to: "1.21.80",
        def: {
          description: { identifier: "t:b" },
          components: { "minecraft:geometry": "g", "minecraft:material_instances": {} },
          permutations: [{ condition: "1", components: { "minecraft:geometry": "h" } }],
        },
        issues: [],
      },
      {
        kind: "block",
        from: "1.21.70",
        to: "1.21.80",
        def: {
          description: { identifier: "t:b" },
          components: {},
          permutations: [
            { condition: "q.x", components: { "minecraft:geometry": "h" } },
            { condition: "q.x", components: { "minecraft:material_instances": {} } },
          ],
        },
        issues: [],
      },
    ];
    for (const c of [...cases, ...crossing]) {
      const doc: any = { format_version: c.from ?? "1.20.0", [`minecraft:${c.kind}`]: c.def };
      const result = migrateDefinition(c.kind, doc, c.to ?? (c.from === "1.26.0" ? "1.26.60" : "1.21.100"));
      const label = json(c.def);
      assert.deepEqual(
        result.issues.map((i) => i.kind),
        c.issues,
        label
      );
      if (c.description) assert.deepEqual(doc[`minecraft:${c.kind}`].description, c.description, label);
      if (c.components) assert.deepEqual(doc[`minecraft:${c.kind}`].components, c.components, label);
      if (c.permutations) assert.deepEqual(doc[`minecraft:${c.kind}`].permutations, c.permutations, label);
    }
  });

  it("finds packs without modules by their folder, and refuses input it can't upgrade safely", async () => {
    const noModules = json({ format_version: 2, header: { name: "p", uuid: "u", version: [1, 0, 0] }, modules: [] });
    const unknown = new MemoryUpgradeFiles().put("readme.txt", "hi").put("constructor/p/manifest.json", noModules);
    await assertRejects(upgradeContent(unknown, { target: TARGET, areas: [] }, { dryRun: true }), /No packs found/);

    const byFolder = new MemoryUpgradeFiles().put("behavior_packs/p/manifest.json", noModules);
    const report = await upgradeContent(byFolder, { target: TARGET, areas: ["manifests"] }, { dryRun: true });
    assert.include(
      kinds(report, "behavior_packs/p/manifest.json"),
      "manifests:header.min_engine_version:versionRaised"
    );

    await assertRejects(upgradeContent(byFolder, { target: TARGET, areas: [] }, { dryRun: false }), /output folder/);

    const twoManifests = new MemoryUpgradeFiles()
      .put("rp/manifest.json", manifest("rp", "rp-uuid", "resources"))
      .put("rp/Manifest.json", manifest("rp", "rp-uuid", "resources"));
    await assertRejects(upgradeContent(twoManifests, { target: TARGET, areas: [] }, { dryRun: true }), /more than one/);

    const ownReport = new MemoryUpgradeFiles()
      .put("rp/manifest.json", manifest("rp", "rp-uuid", "resources"))
      .put("upgrade-report.md", "# My notes\n");
    await assertRejects(
      upgradeContent(ownReport, { target: TARGET, areas: [] }, { dryRun: true }),
      /isn't an upgrade report/
    );
  });
});

async function assertRejects(promise: Promise<unknown>, pattern: RegExp) {
  try {
    await promise;
  } catch (e) {
    assert.instanceOf(e, UpgradeInputError);
    assert.match((e as Error).message, pattern);
    return;
  }
  assert.fail("Expected the upgrade to be refused.");
}
