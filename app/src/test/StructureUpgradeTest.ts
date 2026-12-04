// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "../app/CreatorToolsHost";
import { assert } from "chai";
import * as fs from "fs";
import NbtBinary from "../minecraft/NbtBinary";
import INbtTag from "../minecraft/INbtTag";
import { CommandBlockNbtError, findStructureCommands, patchCommandHolders } from "../upgrade/CommandBlockNbt";
import { commandBlockTarget } from "../upgrade/CommandBlockVersions";
import { upgradeContent } from "../upgrade/ContentUpgrader";
import { IUpgradeTarget } from "../upgrade/UpgradeTargets";
import { IUpgradeReport } from "../upgrade/UpgradeTypes";
import MemoryUpgradeFiles from "./UpgradeTestFiles";
import TestPaths from "./TestPaths";

/** Saved by Bedrock Dedicated Server 1.26.66.1: eight command blocks at old Versions, a chest, and an armor stand. */
const FIXTURE = TestPaths.repoRoot + "plugins/evals/fixtures/legacy-structures/behavior_packs/arena/";
const STRUCTURE = "bp/structures/gate.mcstructure";

const target = (version: string): IUpgradeTarget => ({
  version,
  isLatest: true,
  latestStable: version,
  latestSource: "online",
});

function input(structure: Uint8Array) {
  return new MemoryUpgradeFiles()
    .put("bp/manifest.json", fs.readFileSync(FIXTURE + "manifest.json", "utf8"))
    .put(STRUCTURE, structure);
}

async function run(files: MemoryUpgradeFiles, version = "1.26.60") {
  const output = new MemoryUpgradeFiles(files);
  const report = await upgradeContent(
    files,
    { target: target(version), areas: ["structures"] },
    { dryRun: false, destination: output }
  );
  return { output, report };
}

const structureFindings = (report: IUpgradeReport) =>
  report.findings.filter((f) => f.area === "structures").map((f) => `${f.location}: ${f.kind}`);

const blocks = (bytes: Uint8Array) =>
  findStructureCommands(bytes).holders.map((h) => `${h.blockIndex} ${h.version} ${h.command}`);

function child(tag: INbtTag, name: string): INbtTag {
  const found = tag.children?.find((c) => c.name === name);
  assert.exists(found, `NBT tag ${name}`);
  return found!;
}

function parse(bytes: Uint8Array): INbtTag {
  const nbt = new NbtBinary();
  nbt.fromBinary(bytes, true, false);
  return nbt.getJson();
}

// A little-endian NBT builder for a row of command blocks, each [Version, command].
const str = (s: string) => {
  const b = Buffer.from(s, "utf8");
  return [b.length & 255, b.length >> 8, ...b];
};
const i32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(v);
  return [...b];
};
const tag = (type: number, name: string, payload: number[]) => [type, ...str(name), ...payload];
const compound = (...tags: number[][]) => [...tags.flat(), 0];
const ints = (values: number[]) => [3, ...i32(values.length), ...values.flatMap(i32)];

function structureWith(commandBlocks: [number, string][], minecart?: [number, string]) {
  const entity = (version: number, command: string) =>
    compound(
      tag(8, "identifier", str("minecraft:command_block_minecart")),
      tag(8, "Command", str(command)),
      tag(3, "Version", i32(version))
    );
  const blockEntity = (version: number, command: string) =>
    compound(tag(8, "id", str("CommandBlock")), tag(8, "Command", str(command)), tag(3, "Version", i32(version)));
  const palette = compound(
    tag(8, "name", str("minecraft:command_block")),
    tag(10, "states", compound()),
    tag(3, "version", i32(17959425))
  );
  return Uint8Array.from(
    tag(
      10,
      "",
      compound(
        tag(3, "format_version", i32(1)),
        tag(9, "size", ints([commandBlocks.length, 1, 1])),
        tag(
          10,
          "structure",
          compound(
            tag(9, "block_indices", [
              9,
              ...i32(2),
              ...ints(commandBlocks.map(() => 0)),
              ...ints(commandBlocks.map(() => -1)),
            ]),
            tag(9, "entities", [10, ...i32(minecart ? 1 : 0), ...(minecart ? entity(...minecart) : [])]),
            tag(
              10,
              "palette",
              compound(
                tag(
                  10,
                  "default",
                  compound(
                    tag(9, "block_palette", [10, ...i32(1), ...palette]),
                    tag(
                      10,
                      "block_position_data",
                      compound(
                        ...commandBlocks.map(([version, command], i) =>
                          tag(10, String(i), compound(tag(10, "block_entity_data", blockEntity(version, command))))
                        )
                      )
                    )
                  )
                )
              )
            )
          )
        ),
        tag(9, "structure_world_origin", ints([0, 0, 0]))
      )
    )
  );
}

describe("Structure command block upgrade", () => {
  const fixture = new Uint8Array(fs.readFileSync(FIXTURE + "structures/gate.mcstructure"));

  it("changes only a command block's Command and Version, keeping every other byte", () => {
    const { holders } = findStructureCommands(fixture);
    assert.deepEqual(patchCommandHolders(fixture, []), fixture);

    const holder = holders.find((h) => h.blockIndex === 0)!;
    const patched = patchCommandHolders(fixture, [{ holder, command: "say upgradé", version: 55 }]);

    // An independent parser sees the same tree, apart from that block's two values.
    const expected = parse(fixture);
    const entity = child(
      child(child(child(child(child(expected, "structure"), "palette"), "default"), "block_position_data"), "0"),
      "block_entity_data"
    );
    child(entity, "Command").value = "say upgradé";
    child(entity, "Version").value = 55;
    assert.deepEqual(parse(patched), expected);
  });

  it("refuses NBT it can't read rather than guess", () => {
    assert.throws(() => findStructureCommands(fixture.subarray(0, fixture.length - 3)), CommandBlockNbtError);
    assert.throws(() => findStructureCommands(Uint8Array.from([...fixture, 0])), CommandBlockNbtError);
  });

  it("rewrites the command blocks that check out, leaves the rest as they were, and changes nothing on a second run", async () => {
    const original = fixture.slice();
    const files = input(fixture);
    const { output, report } = await run(files);

    assert.deepEqual(structureFindings(report).sort(), [
      "command block at 0 0 0: equivalent",
      "command block at 1 0 0: equivalent",
      // F12: "@e[x=~1]" here is message text, saved when selectors measured from the block's corner. Left as it is.
      "command block at 2 0 0: manualReview",
      "command block at 2 0 1: manualReview",
      "command block at 3 0 0: manualReview",
      "command block at 3 0 1: equivalent",
    ]);
    assert.deepEqual(blocks(output.files.get(STRUCTURE)!), [
      "0 55 execute as @a at @s positioned ~ ~1 ~ if block ~ ~-1 ~ red_wool run say On red wool",
      "1 55 say already current",
      "12 10 execute @e[type=pig] ~ ~ ~ detect ~ ~-1 ~ wool -1 kill @s",
      "13 55 execute as @p at @s run tp @s ~ ~5 ~",
      "4 55 setblock ~ ~1 ~ light_blue_stained_glass",
      "5 10 say hello",
      '8 5 tellraw @a {"rawtext":[{"text":"Use @e[x=~1] here"}]}',
      "9 0 say zero",
    ]);
    assert.deepEqual(files.files.get(STRUCTURE), original, "the input isn't changed");
    assert.include(report.changedFiles, STRUCTURE);
    assert.equal(report.minimumClientVersion, "1.26.60");

    const again = await run(output);
    assert.notInclude(again.report.changedFiles, STRUCTURE);
    assert.notInclude(structureFindings(again.report).join("\n"), "equivalent");
  });

  it("checks each block against the changes between its saved Version and the target's", async () => {
    const tooLong = "setblock ~ ~ ~ wool 14" + " ".repeat(65535 - 22);
    const rows: [number, string, string][] = [
      [24, "execute @a ~ ~ ~ say hi", "equivalent"],
      [25, "execute @a ~ ~ ~ say hi", "manualReview"], // old execute stopped parsing at 25
      [34, 'setblock ~ ~1 ~ hay_block ["pillar_axis":"x"]', "equivalent"],
      [35, 'setblock ~ ~1 ~ hay_block ["pillar_axis":"x"]', "manualReview"], // ":" stopped parsing at 35
      [29, "testfor @e[dx=1]", "manualReview"], // selector volumes changed at 30
      [30, "testfor @e[dx=1]", "unchanged"],
      [6, "execute @a ~0.75 ~ ~ tp @s ~ ~1 ~", "manualReview"], // selectors measured from the corner until 7
      [7, "execute @a ~0.75 ~ ~ tp @s ~ ~1 ~", "equivalent"],
      [10, tooLong, "manualReview"], // "red_wool" is a byte longer than "wool 14"
      [55, "time pause", "unchanged"], // newer than 1.21.0's Version, so it stays
      [10, "execute @a ~ ~ ~ time pause", "manualReview"], // time pause is syntax from after the target
      // A summoned entity faced its executor's way at 24 to 31 and the default way from 32 (and at 20 and below).
      [20, "execute @e ~ ~ ~ summon armor_stand ~ ~ ~3", "equivalent"],
      [24, "execute @e ~ ~ ~ summon armor_stand ~ ~ ~3", "manualReview"],
      [
        31,
        'execute as @e at @s if block ~ ~ ~ hay_block ["pillar_axis":"x"] run summon armor_stand ~ ~ ~3',
        "manualReview",
      ],
      [
        32,
        'execute as @e at @s if block ~ ~ ~ hay_block ["pillar_axis":"x"] run summon armor_stand ~ ~ ~3',
        "equivalent",
      ],
    ];
    const { report } = await run(
      input(
        structureWith(
          rows.map(([version, command]): [number, string] => [version, command]),
          [10, "say ride"]
        )
      ),
      "1.21.0"
    );
    const kinds = new Map(report.findings.filter((f) => f.area === "structures").map((f) => [f.location, f.kind]));
    rows.forEach(([version, command, kind], i) =>
      assert.equal(kinds.get(`command block at ${i} 0 0`) ?? "unchanged", kind, `${version}: ${command.slice(0, 40)}`)
    );
    assert.equal(kinds.get("minecraft:command_block_minecart (structure/entities/0)"), "manualReview");
    assert.equal(report.minimumClientVersion, "1.26.60", "the kept Version 55 block needs 1.26.60");
  });

  it("counts a called function only when the structure's own pack or a dependency defines it", async () => {
    const call = structureWith([[24, "execute @a ~ ~ ~ function go"]]);
    const files = input(call).put("bp/functions/go.mcfunction", "say hi\n").put("standalone/gate.mcstructure", call);
    const { report } = await run(files);
    const kinds = report.findings.filter((f) => f.area === "structures").map((f) => `${f.path}: ${f.kind}`);
    assert.deepEqual(kinds.sort(), [`${STRUCTURE}: equivalent`, "standalone/gate.mcstructure: manualReview"]);

    // A function it calls only counts when that pack or a dependency defines it too.
    files.put("bp/functions/go.mcfunction", "function helper\n");
    files.put(
      "other/manifest.json",
      fs.readFileSync(FIXTURE + "manifest.json", "utf8").replace(/"uuid": "/g, '"uuid": "1')
    );
    files.put("other/functions/helper.mcfunction", "say hi\n");
    const again = await run(files);
    assert.equal(again.report.findings.find((f) => f.path === STRUCTURE)?.kind, "manualReview");
  });

  it("gives upgraded blocks the first Version of the newest change at or before the target", () => {
    const table: [string, number | undefined, string | undefined][] = [
      ["1.21.0", 38, "1.20.70"],
      ["1.21.90", 43, "1.21.70"],
      ["1.26.60", 55, "1.26.60"],
      ["1.26.70", undefined, undefined],
    ];
    for (const [version, expected, release] of table) {
      const result = commandBlockTarget(version);
      assert.deepEqual([result?.version, result?.release], [expected, release], version);
    }
  });
});
