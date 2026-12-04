// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "../app/CreatorToolsHost";
import { assert } from "chai";
import { upgradeContent } from "../upgrade/ContentUpgrader";
import { COMMAND_CHANGES_REVIEWED_THROUGH } from "../upgrade/CommandVersionChanges";
import { IUpgradeTarget } from "../upgrade/UpgradeTargets";
import { IUpgradeReport } from "../upgrade/UpgradeTypes";
import MemoryUpgradeFiles from "./UpgradeTestFiles";

const target = (version: string): IUpgradeTarget => ({
  version,
  isLatest: true,
  latestStable: version,
  latestSource: "online",
});
const TO = COMMAND_CHANGES_REVIEWED_THROUGH;

function manifest(name: string, engine = [1, 14, 0], more: object = {}) {
  return JSON.stringify({
    format_version: 2,
    header: { name, uuid: `${name}-uuid`, version: [1, 0, 0], min_engine_version: engine },
    modules: [{ type: "data", uuid: `${name}-module`, version: [1, 0, 0] }],
    ...more,
  });
}

function pack(functions: Record<string, string | Uint8Array>, extra: Record<string, string> = {}, more: object = {}) {
  const input = new MemoryUpgradeFiles();
  input.put("bp/manifest.json", manifest("race", [1, 14, 0], more));
  for (const [name, content] of Object.entries(functions)) input.put(`bp/functions/${name}`, content);
  for (const [path, content] of Object.entries(extra)) input.put(`bp/${path}`, content);
  return input;
}

async function run(input: MemoryUpgradeFiles, version = TO) {
  const output = new MemoryUpgradeFiles(input);
  const report = await upgradeContent(
    input,
    { target: target(version), areas: [] },
    { dryRun: false, destination: output }
  );
  return { output, report };
}

const findings = (report: IUpgradeReport) =>
  report.findings.map((f) => `${f.area}:${f.path}${f.line ? ":" + f.line : ""}:${f.kind}`);

describe("FunctionUpgrade", () => {
  it("moves a pack's commands and min_engine_version together, keeping every other byte", async () => {
    const bom = [0xef, 0xbb, 0xbf];
    const text = "# Finish line\r\nexecute @a ~ ~ ~ detect ~ ~-1 ~ wool 14 tag @s add finished\r\nsay done\r\n";
    const input = pack(
      { "race/tick.mcfunction": new Uint8Array([...bom, ...new TextEncoder().encode(text)]) },
      { "animation_controllers/race.json": JSON.stringify({ on_entry: ["/say lap"] }) }
    );

    const { output, report } = await run(input);

    const upgraded = output.files.get("bp/functions/race/tick.mcfunction")!;
    assert.deepEqual(Array.from(upgraded.slice(0, 3)), bom);
    assert.strictEqual(
      new TextDecoder().decode(upgraded.slice(3)),
      "# Finish line\r\nexecute as @a at @s if block ~ ~-1 ~ red_wool run tag @s add finished\r\nsay done\r\n"
    );
    assert.deepEqual(output.json("bp/manifest.json").header.min_engine_version, [1, 26, 60]);
    assert.deepEqual(findings(report), [
      "functions:bp/functions/race/tick.mcfunction:2:equivalent",
      "functions:bp/manifest.json:versionRaised",
      "manifests:bp/manifest.json:equivalent",
    ]);

    const again = await run(output);
    assert.deepEqual(again.report.changedFiles, []);
  });

  it("leaves the whole pack as it was when one command can't be shown to work the same", async () => {
    const tick = "execute @a ~ ~ ~ say hi\nexecute @a ~ ~ ~ detect ~ ~-1 ~ wool -1 tag @s add on_track\n/say hi\n";
    const { output, report } = await run(pack({ "tick.mcfunction": tick }));

    assert.strictEqual(output.text("bp/functions/tick.mcfunction"), tick);
    assert.deepEqual(output.json("bp/manifest.json").header.min_engine_version, [1, 14, 0]);
    assert.deepEqual(findings(report), [
      "functions:bp/functions/tick.mcfunction:1:blocked",
      "functions:bp/functions/tick.mcfunction:2:manualReview",
      "functions:bp/functions/tick.mcfunction:3:manualReview",
      "manifests:bp/manifest.json:blocked",
    ]);
    assert.strictEqual(report.findings[0].after, "execute as @a at @s run say hi");
    assert.include(report.findings[3].message, "the functions findings say which");
  });

  it("runs a function through execute only when nothing it calls can move or remove its executor", async () => {
    const functions = {
      "main.mcfunction": "execute @a ~ ~ ~ function lap\n",
      "lap.mcfunction": "function count\n",
      "count.mcfunction": "scoreboard players add @s laps 1\n",
    };
    const kept = await run(pack(functions));
    assert.strictEqual(kept.output.text("bp/functions/main.mcfunction"), "execute as @a at @s run function lap\n");

    // A file in a deeper functions folder isn't the function /function calls.
    const decoy = { "samples/functions/count.mcfunction": "say hi\n" };
    const moved = await run(pack({ ...functions, "count.mcfunction": "tp @s ~ ~1 ~\n" }, decoy));
    const held = moved.report.findings.find((f) => f.kind === "manualReview")!;
    assert.strictEqual(`${held.path}:${held.line}`, "bp/functions/main.mcfunction:1");
    assert.include(held.message, "Changed in 1.20.50");

    // A subpack's definition replaces the pack's own when the subpack is chosen, so it counts too.
    const subpacks = { subpacks: [{ folder_name: "hard", name: "Hard", memory_tier: 1 }] };
    const subpack = pack(functions, { "subpacks/hard/functions/count.mcfunction": "tp @s ~ ~1 ~\n" }, subpacks);
    // Another active pack's function of the same name can run instead, read at that pack's command version: there
    // this line is an old execute that teleports, while a 1.20.0 pack would read it as `execute rotated … run list`.
    const other = pack({ ...functions, "main.mcfunction": "execute as @a at @s run function lap\n" });
    other.put("bp/manifest.json", manifest("race", [1, 20, 0]));
    other.put("other/manifest.json", manifest("other"));
    other.put("other/functions/count.mcfunction", "execute rotated ~~~ tp run list\n");
    for (const input of [subpack, other]) {
      const held = (await run(input)).report.findings.find((f) => f.kind === "manualReview")!;
      assert.strictEqual(`${held.path}:${held.line}`, "bp/functions/main.mcfunction:1");
      assert.include(held.message, "Changed in 1.20.50");
    }
  });

  it("counts a custom id only when the pack or a pack it depends on defines it outside a subpack", async () => {
    const boss = JSON.stringify({ "minecraft:entity": { description: { identifier: "myns:boss" } } });
    const tick = { "tick.mcfunction": "kill @e[type=myns:boss]\n" };
    const engine = async (input: MemoryUpgradeFiles) =>
      (await run(input)).output.json("bp/manifest.json").header.min_engine_version;

    assert.deepEqual(await engine(pack(tick, { "subpacks/hard/entities/boss.json": boss })), [1, 14, 0]);

    const other = pack(tick);
    other.put("other/manifest.json", manifest("boss"));
    other.put("other/entities/boss.json", boss);
    assert.deepEqual(await engine(other), [1, 14, 0]);

    // A dependency names a version too, and only a copy with that version counts.
    for (const [version, expected] of [
      [
        [2, 0, 0],
        [1, 14, 0],
      ],
      [
        [1, 0, 0],
        [1, 26, 60],
      ],
    ]) {
      other.put("bp/manifest.json", manifest("race", [1, 14, 0], { dependencies: [{ uuid: "boss-uuid", version }] }));
      assert.deepEqual(await engine(other), expected);
    }
  });

  it("holds the commands when min_engine_version can't be raised for another reason", async () => {
    const block = JSON.stringify({ "minecraft:block": { permutations: [{ condition: "q.block_property('a')" }] } });
    const { output, report } = await run(
      pack({ "tick.mcfunction": "execute @a ~ ~ ~ say hi\n" }, { "blocks/b.json": block })
    );

    assert.strictEqual(output.text("bp/functions/tick.mcfunction"), "execute @a ~ ~ ~ say hi\n");
    const manifest = report.findings.filter((f) => f.path === "bp/manifest.json");
    assert.deepEqual(
      manifest.map((f) => `${f.area}:${f.kind}`),
      ["functions:blocked", "manifests:blocked"]
    );
    // Without the manifests area, the functions finding is the only one, so it names the cause.
    assert.include(manifest[0].message, "bp/blocks/b.json");
  });

  it("holds a pack whose JSON command would need a change, since JSON commands aren't rewritten", async () => {
    const controller = JSON.stringify({ on_entry: ["/execute @s ~ ~ ~ say hi"] });
    const input = pack({ "tick.mcfunction": "say hi\n" }, { "animation_controllers/race.json": controller });
    const { output, report } = await run(input);

    assert.strictEqual(output.text("bp/animation_controllers/race.json"), controller);
    assert.deepEqual(output.json("bp/manifest.json").header.min_engine_version, [1, 14, 0]);
    const json = report.findings.find((f) => f.path === "bp/animation_controllers/race.json")!;
    assert.strictEqual(json.kind, "manualReview");
    assert.strictEqual(json.location, "on_entry/0");
  });

  it("holds a pack's commands for targets its commands can't be checked against", async () => {
    const newer = TO.replace(/\d+$/, (n) => String(parseInt(n) + 10));
    const { report } = await run(pack({ "tick.mcfunction": "say hi\n" }), newer);
    assert.deepEqual(findings(report), ["functions:bp/manifest.json:blocked", "manifests:bp/manifest.json:blocked"]);

    // A pack before 1.16.0 skips lines its game can't read, and the grammar can know ids an older target doesn't.
    const older = await run(pack({ "tick.mcfunction": "say hi\n" }), "1.21.0");
    assert.deepEqual(older.output.json("bp/manifest.json").header.min_engine_version, [1, 14, 0]);
    assert.include(older.report.findings[0].message, "can read ids and commands that 1.21.0 can't");
  });
});
