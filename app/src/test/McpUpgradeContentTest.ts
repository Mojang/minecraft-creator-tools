// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Tests the upgradeContent MCP tool (MinecraftMcpServer._upgradeContentOp): its folder paths pass the same symlink
 * and traversal rules as the image tools, an input with links inside is refused, its result stays bounded, and the
 * upgrade-content evals' deterministic checks (plugins/evals/upgrade-content/check.mjs) pass on its own output.
 * The upgrade itself is tested in ContentUpgraderTest, FunctionUpgradeTest, and ContentUpgradeRunnerTest.
 */

import "../app/CreatorToolsHost";
import "./TestDataDir";
import { assert } from "chai";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import MinecraftMcpServer from "../local/MinecraftMcpServer";
import Database from "../minecraft/Database";
import { IUpgradeFinding, IUpgradeReport, UpgradeFindingKind } from "../upgrade/UpgradeTypes";
import TestPaths from "./TestPaths";
import { TEST_PINNED_MC_VERSION } from "./TestVersionPin";

const FIXTURES = path.join(TestPaths.repoRoot, "plugins", "evals", "fixtures");
const CHECK_SCRIPT = path.join(TestPaths.repoRoot, "plugins", "evals", "upgrade-content", "check.mjs");

const text = (result: CallToolResult) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
const structured = (result: CallToolResult) => result.structuredContent as any;

/** Creates a symlink, or skips the test where this user can't (Windows without Developer Mode). */
function linkOrSkip(context: Mocha.Context, target: string, linkPath: string) {
  try {
    fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      context.skip();
    }
    throw error;
  }
}

describe("upgradeContent MCP tool", () => {
  const server = new MinecraftMcpServer();
  let scratch: string;
  let previous: { latestVersion?: string; latestVersionIsFallback: boolean };

  // The tool looks the latest version up online; the version pin TestPaths applies answers without the network.
  before(() => {
    previous = { latestVersion: Database.latestVersion, latestVersionIsFallback: Database.latestVersionIsFallback };
  });

  after(() => {
    Database.latestVersion = previous.latestVersion;
    Database.latestVersionIsFallback = previous.latestVersionIsFallback;
  });

  beforeEach(() => {
    // Under app/debugoutput, resolved, because the tool refuses paths through a symlink (os.tmpdir() on macOS).
    const root = path.join(TestPaths.appRoot, "debugoutput");
    fs.mkdirSync(root, { recursive: true });
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(root, "mct-upgrade-mcp-")));
  });

  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  function copyFixture(name: string, to = path.join(scratch, "input")) {
    fs.cpSync(path.join(FIXTURES, name), to, { recursive: true });
    return to;
  }

  it("lists targets, and plans without writing, returning its result as text too", async () => {
    const targets = await server._upgradeContentOp({ mode: "targets" });
    assert.include(structured(targets), { latestStable: TEST_PINNED_MC_VERSION, minimumTarget: "1.21.0" });
    assert.equal((targets.content[1] as { text: string }).text, JSON.stringify(targets.structuredContent));

    const input = copyFixture("legacy-addon");
    const output = path.join(scratch, "upgraded");
    const plan = await server._upgradeContentOp({ mode: "plan", inputPath: input, outputPath: output });
    assert.isUndefined(plan.isError, text(plan));
    assert.include(structured(plan), { dryRun: true, outputPath: null, outputProblem: null, changedFileCount: 3 });
    assert.include(text(plan), `to '${TEST_PINNED_MC_VERSION}'`);
    assert.equal((plan.content[1] as { text: string }).text, JSON.stringify(plan.structuredContent));
    assert.isFalse(fs.existsSync(output), "a plan writes nothing");
  });

  it("refuses folder paths that go through a symlink or break the copy rules, naming the parameter", async function () {
    const input = copyFixture("legacy-addon");
    const outside = path.join(scratch, "outside");
    fs.mkdirSync(outside);
    linkOrSkip(this, scratch, path.join(scratch, "via-link"));
    linkOrSkip(this, input, path.join(scratch, "input-link"));

    const cases: { args: Record<string, unknown>; error: RegExp }[] = [
      {
        args: { mode: "plan", inputPath: path.join(scratch, "via-link", "input") },
        error: /Folder path goes through a symlink.*\(inputPath\)$/s,
      },
      { args: { mode: "plan", inputPath: path.join(scratch, "input-link") }, error: /is a symlink.*\(inputPath\)$/s },
      {
        args: { mode: "apply", inputPath: input, outputPath: path.join(scratch, "via-link", "outside", "copy") },
        error: /goes through a symlink.*\(outputPath\)$/s,
      },
      {
        args: { mode: "apply", inputPath: input, outputPath: path.join(input, "copy") },
        error: /outside the input.*\(outputPath\)$/s,
      },
      { args: { mode: "apply", inputPath: input }, error: /Choose an output folder.*\(outputPath\)$/s },
      { args: { mode: "plan", inputPath: input, to: "1.21.999" }, error: /isn't a Minecraft release.*\(to\)$/s },
    ];
    for (const { args, error } of cases) {
      const result = await server._upgradeContentOp(args as any);
      assert.isTrue(result.isError, JSON.stringify(args));
      assert.match(text(result), error);
    }
    assert.deepEqual(fs.readdirSync(outside), [], "nothing was written through the link");
  });

  it("refuses an input with a symbolic link inside it, creating nothing", async function () {
    const input = copyFixture("legacy-addon");
    const elsewhere = path.join(scratch, "elsewhere");
    fs.mkdirSync(elsewhere);
    linkOrSkip(this, elsewhere, path.join(input, "behavior_packs", "linked"));
    const output = path.join(scratch, "upgraded");

    const result = await server._upgradeContentOp({ mode: "apply", inputPath: input, outputPath: output });
    assert.isTrue(result.isError);
    assert.match(text(result), /symbolic links.*behavior_packs\/linked.*\(inputPath\)$/s);
    assert.isFalse(fs.existsSync(output));
  });

  it("returns at most 40 findings, lines that hold a pack before the lines they hold, and cuts long text", () => {
    const finding = (kind: UpgradeFindingKind, i: number): IUpgradeFinding => ({
      area: "functions",
      kind,
      path: `bp/functions/f${i}.mcfunction`,
      before: "say " + "x".repeat(1000),
      message: `finding ${i}`,
    });
    // One line that needs the creator holds every other command in its pack, which are all `blocked`.
    const findings = [...Array.from({ length: 60 }, (_, i) => finding("blocked", i)), finding("manualReview", 100)];
    const report = {
      findings,
      changedFiles: [],
      playtestChecklist: ["Playtest " + "p".repeat(1000)],
      notes: [],
    } as unknown as IUpgradeReport;

    const bounded = MinecraftMcpServer._boundUpgradeReport(report);
    assert.lengthOf(bounded.findings, 40);
    assert.deepEqual(
      bounded.findings.slice(0, 2).map((f) => [f.kind, f.message]),
      [
        ["manualReview", "finding 100"],
        ["blocked", "finding 0"],
      ]
    );
    assert.lengthOf(bounded.findings[0].before!, 300);
    assert.isTrue(bounded.findings[0].before!.endsWith("…"));
    assert.lengthOf(bounded.playtestChecklist[0], 300);
    assert.equal(bounded.omitted.findings, 21);
  });

  it("produces results that pass the upgrade-content evals' deterministic checks", async () => {
    const evals: { id: number; fixture: string; args: Record<string, unknown> }[] = [
      { id: 1, fixture: "legacy-addon", args: { mode: "apply" } },
      { id: 2, fixture: "legacy-addon", args: { mode: "plan", to: "1.21.50" } },
      { id: 3, fixture: "legacy-addon", args: { mode: "apply", areas: ["functions"] } },
      { id: 4, fixture: "legacy-parkour", args: { mode: "apply" } },
      { id: 6, fixture: "legacy-structures", args: { mode: "apply" } },
    ];
    for (const { id, fixture, args } of evals) {
      const folder = path.join(scratch, `eval-${id}`);
      const input = copyFixture(fixture, path.join(folder, "input"));
      const output = path.join(folder, "upgraded");
      const result = await server._upgradeContentOp({ ...args, inputPath: input, outputPath: output } as any);
      assert.isUndefined(result.isError, text(result));
      if (args.mode === "apply") assert.equal(structured(result).outputPath, output);

      const checked = spawnSync(process.execPath, [CHECK_SCRIPT, String(id), input, id === 2 ? folder : output], {
        encoding: "utf8",
      });
      assert.equal(checked.status, 0, `eval ${id}:\n${checked.stdout}${checked.stderr}`);
    }
  });
});
