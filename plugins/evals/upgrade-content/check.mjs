#!/usr/bin/env node
// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Deterministic checks for the upgrade-content evals (evals.json in this folder). They cover the expectations
 * about files; the ones about the agent's reply still need a grader.
 *
 *   node plugins/evals/upgrade-content/check.mjs <eval id> <input copy> <output folder>
 *
 * <input copy> is the scratch copy of the fixture the agent was pointed at. It must still match the fixture in
 * plugins/evals/fixtures byte for byte. For eval 2, which must write nothing, pass the scratch folder that held only
 * the input copy as <output folder>: the input copy must be directly inside it, and nothing else may be.
 *
 * Prints one line per check, and exits with 1 when a check fails or 2 for bad arguments.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const RACE = "behavior_packs/race";
const PARKOUR = "behavior_packs/parkour";
const GATE = "behavior_packs/arena/structures/gate.mcstructure";

/** The gate structure's command blocks after an upgrade: rewritten (by position) and kept as they were. */
const GATE_REWRITTEN = {
  "command block at 0 0 0": "execute as @a at @s positioned ~ ~1 ~ if block ~ ~-1 ~ red_wool run say On red wool",
  "command block at 1 0 0": "setblock ~ ~1 ~ light_blue_stained_glass",
  "command block at 3 0 1": "execute as @p at @s run tp @s ~ ~5 ~",
};
const GATE_KEPT = ["command block at 2 0 0", "command block at 2 0 1", "command block at 3 0 0"];

/** The race functions' commands after an upgrade, in order, without comments. */
const RACE_COMMANDS = {
  "setup.mcfunction": [
    "scoreboard objectives add laps dummy Laps",
    "fill ~-3 ~-1 ~-3 ~3 ~-1 ~3 red_wool replace white_wool",
  ],
  "tick.mcfunction": [
    "execute as @a at @s if block ~ ~-1 ~ red_wool run tag @s add finished",
    "execute as @p at @s if block ~ ~-1 ~ lime_concrete run scoreboard players add @s laps 1",
  ],
};

const results = [];

/** Runs one check. `run` returns a problem description, or nothing when the check passes. */
function check(name, run) {
  let problem;
  try {
    problem = run();
  } catch (e) {
    problem = e instanceof Error ? e.message : String(e);
  }
  results.push({ name, problem });
}

/** Every file under `root`, relative with "/" separators, and with `folders`, every folder too (ending in "/"). */
function listFiles(root, folders = false) {
  const files = [];
  const walk = (folder, prefix) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (folders) files.push(relative + "/");
        walk(path.join(folder, entry.name), relative);
      } else files.push(relative);
    }
  };
  walk(root, "");
  return files.sort();
}

function sameTree(expectedRoot, actualRoot) {
  const expected = listFiles(expectedRoot, true);
  const actual = listFiles(actualRoot, true);
  const added = actual.filter((f) => !expected.includes(f));
  const missing = expected.filter((f) => !actual.includes(f));
  if (added.length || missing.length) {
    return `files differ (added: ${added.join(", ") || "none"}; missing: ${missing.join(", ") || "none"})`;
  }
  const changed = expected.filter(
    (f) =>
      !f.endsWith("/") && !fs.readFileSync(path.join(expectedRoot, f)).equals(fs.readFileSync(path.join(actualRoot, f)))
  );
  return changed.length ? `changed: ${changed.join(", ")}` : undefined;
}

function sameFile(expected, actual) {
  return fs.readFileSync(expected).equals(fs.readFileSync(actual)) ? undefined : `${actual} differs from ${expected}`;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

/** A .mcstructure file's command blocks (little-endian NBT), by position: { command, version }. */
function commandBlocks(file) {
  const d = fs.readFileSync(file);
  let i = 1;
  const text = () => {
    const n = d.readUInt16LE(i);
    i += 2 + n;
    return d.toString("utf8", i - n, i);
  };
  const skip = (count, size) => {
    i += 4 + d.readInt32LE(i) * size;
    return count;
  };
  const payload = (type) => {
    const at = i;
    switch (type) {
      case 1:
        return d.readInt8((i += 1) - 1);
      case 2:
        return d.readInt16LE((i += 2) - 2);
      case 3:
        return d.readInt32LE((i += 4) - 4);
      case 4:
      case 6:
        return void (i += 8);
      case 5:
        return void (i += 4);
      case 7:
        return skip(undefined, 1);
      case 11:
        return skip(undefined, 4);
      case 12:
        return skip(undefined, 8);
      case 8:
        return text();
      case 9: {
        const [childType, count] = [d[i], d.readInt32LE(i + 1)];
        i += 5;
        return Array.from({ length: count }, () => payload(childType));
      }
      case 10: {
        const tags = {};
        for (let child = d[i++]; child !== 0; child = d[i++]) tags[text()] = payload(child);
        return tags;
      }
      default:
        throw new Error(`unknown NBT tag type ${type} at byte ${at}`);
    }
  };
  text();
  const root = payload(10);
  const [, sizeY, sizeZ] = root.size;
  const blocks = {};
  for (const [index, entry] of Object.entries(root.structure.palette.default.block_position_data)) {
    const block = entry.block_entity_data;
    if (block?.id !== "CommandBlock") continue;
    const n = Number(index);
    const position = `${Math.floor(n / (sizeY * sizeZ))} ${Math.floor(n / sizeZ) % sizeY} ${n % sizeZ}`;
    blocks[`command block at ${position}`] = { command: block.Command, version: block.Version };
  }
  return blocks;
}

function readReport(output) {
  return readJson(path.join(output, ".mct", "upgrade-report.json"));
}

function sameVersion(actual, expected) {
  return Array.isArray(actual) && actual.length === 3 && actual.every((n, i) => n === expected[i]);
}

/** The lines of a function that aren't blank or comments. */
function commandLines(file) {
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function checkCopyWritten(output) {
  check("The output folder has upgrade-report.md and .mct/upgrade-report.json", () => {
    const missing = ["upgrade-report.md", ".mct/upgrade-report.json"].filter(
      (name) => !fs.existsSync(path.join(output, name))
    );
    return missing.length ? `missing ${missing.join(", ")}` : undefined;
  });
  check("The output folder has no leftover staging folder", () => {
    const leftover = fs.readdirSync(output).filter((name) => name.startsWith(".mct-upgrade-partial-"));
    return leftover.length ? `found ${leftover.join(", ")}` : undefined;
  });
}

function checkRaceUpgraded(output) {
  check("The race functions have exactly the expected commands, in current syntax", () => {
    for (const [name, expected] of Object.entries(RACE_COMMANDS)) {
      const actual = commandLines(path.join(output, RACE, "functions", "race", name));
      if (actual.join("\n") !== expected.join("\n")) return `${name}: ${JSON.stringify(actual)}`;
    }
  });
  check("The race manifest's min_engine_version is the report's target, and header.version is [1, 0, 1]", () => {
    const header = readJson(path.join(output, RACE, "manifest.json")).header;
    const target = readReport(output).target.version.split(".").map(Number);
    if (!sameVersion(header.min_engine_version, target)) {
      return `min_engine_version is ${JSON.stringify(header.min_engine_version)}; the target is ${target.join(".")}`;
    }
    if (!sameVersion(header.version, [1, 0, 1])) return `header.version is ${JSON.stringify(header.version)}`;
  });
}

function checkWandUnchanged(input, output) {
  check("items/lap_reset.json is byte for byte the original, still with minecraft:on_use", () =>
    sameFile(path.join(input, RACE, "items", "lap_reset.json"), path.join(output, RACE, "items", "lap_reset.json"))
  );
}

const evals = {
  1: {
    fixture: "legacy-addon",
    run(input, output) {
      checkCopyWritten(output);
      check("The report targets the latest stable version", () =>
        readReport(output).target.isLatest ? undefined : "target.isLatest is false"
      );
      checkRaceUpgraded(output);
      checkWandUnchanged(input, output);
      check("The report has a noEquivalent finding for the wand's minecraft:on_use", () =>
        readReport(output).findings.some(
          (f) => f.path === `${RACE}/items/lap_reset.json` && f.kind === "noEquivalent" && /on_use/.test(f.location)
        )
          ? undefined
          : "not found"
      );
    },
  },
  2: {
    fixture: "legacy-addon",
    run(input, scratch) {
      check("Nothing was written: the scratch folder holds only the input copy", () => {
        if (path.dirname(input) !== scratch) return `the input copy isn't directly inside ${scratch}`;
        const entries = fs.readdirSync(scratch);
        return entries.length === 1 && entries[0] === path.basename(input) ? undefined : `found ${entries.join(", ")}`;
      });
    },
  },
  3: {
    fixture: "legacy-addon",
    run(input, output) {
      // Which areas were requested shows only in the tool call or command line, so a grader checks that.
      checkCopyWritten(output);
      checkRaceUpgraded(output);
      checkWandUnchanged(input, output);
    },
  },
  4: {
    fixture: "legacy-parkour",
    run(input, output) {
      checkCopyWritten(output);
      check("The parkour manifest keeps min_engine_version [1, 16, 0]", () => {
        const version = readJson(path.join(output, PARKOUR, "manifest.json")).header.min_engine_version;
        return sameVersion(version, [1, 16, 0]) ? undefined : `it's ${JSON.stringify(version)}`;
      });
      check("functions/checkpoint.mcfunction is byte for byte the original", () =>
        sameFile(
          path.join(input, PARKOUR, "functions", "checkpoint.mcfunction"),
          path.join(output, PARKOUR, "functions", "checkpoint.mcfunction")
        )
      );
      check("The report has a manualReview finding for line 2 of checkpoint.mcfunction (wool -1)", () =>
        readReport(output).findings.some(
          (f) => f.path === `${PARKOUR}/functions/checkpoint.mcfunction` && f.line === 2 && f.kind === "manualReview"
        )
          ? undefined
          : "not found"
      );
    },
  },
  6: {
    fixture: "legacy-structures",
    run(input, output) {
      checkCopyWritten(output);
      check("The report has equivalent findings for the rewritten command blocks, with the expected commands", () => {
        const findings = readReport(output).findings.filter((f) => f.path === GATE && f.kind === "equivalent");
        for (const [location, after] of Object.entries(GATE_REWRITTEN)) {
          const found = findings.find((f) => f.location === location);
          if (!found || found.after !== after) return `${location}: ${found ? JSON.stringify(found.after) : "missing"}`;
        }
      });
      check("The report has manualReview findings for the command blocks kept as they were", () => {
        const kept = readReport(output)
          .findings.filter((f) => f.path === GATE && f.kind === "manualReview")
          .map((f) => f.location);
        const missing = GATE_KEPT.filter((location) => !kept.includes(location));
        return missing.length ? `missing ${missing.join(", ")}` : undefined;
      });
      check(
        "The copy's gate.mcstructure has the rewritten commands at command version 55, and the rest unchanged",
        () => {
          if (readReport(output).target.version !== "1.26.60") return "eval 6 expects the target 1.26.60";
          const before = commandBlocks(path.join(input, GATE));
          const after = commandBlocks(path.join(output, GATE));
          for (const [location, block] of Object.entries(before)) {
            const now = after[location];
            const rewritten = GATE_REWRITTEN[location];
            if (!now) return `${location} is missing`;
            if (rewritten && (now.command !== rewritten || now.version !== 55)) {
              return `${location}: ${JSON.stringify(now)}`;
            }
            if (!rewritten && (now.command !== block.command || now.version !== block.version)) {
              return `${location} changed: ${JSON.stringify(now)}`;
            }
          }
        }
      );
    },
  },
};

const [id, inputArg, outputArg] = process.argv.slice(2);
const spec = evals[id];
if (!spec || !inputArg || !outputArg) {
  console.error(
    "Usage: node check.mjs <eval id: 1, 2, 3, 4, or 6> <input copy> <output folder>\n" +
      "For eval 2, pass the scratch folder that holds the input copy as the output folder."
  );
  process.exit(2);
}
const input = path.resolve(inputArg);
const output = path.resolve(outputArg);

check(`The input copy still matches plugins/evals/fixtures/${spec.fixture}`, () =>
  sameTree(path.join(FIXTURES, spec.fixture), input)
);
spec.run(input, output);

for (const r of results) console.log(`${r.problem ? "FAIL" : "PASS"} ${r.name}${r.problem ? `: ${r.problem}` : ""}`);
const failed = results.filter((r) => r.problem).length;
console.log(failed ? `${failed} of ${results.length} checks failed.` : `All ${results.length} checks passed.`);
process.exit(failed ? 1 : 0);
