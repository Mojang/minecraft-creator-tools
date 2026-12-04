// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/// <reference types="node" />

import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import IInfoItemData, { InfoItemType } from "../info/IInfoItemData";
import {
  formatValidationMessage,
  hasMinEngineUpdate,
  minEngineUpdateCommand,
  validationFindings,
  ValidationProjectResult,
  writeValidationArtifacts,
  writeValidationFindings,
} from "../cli/commands/validate/ValidationOutput";
import ValidationTaskResult from "../cli/commands/validate/ValidationTaskResult";
import { engineVersionCommandsNote } from "../manager/MinEngineVersionManager";
import { BufferedLogger } from "../cli/core/Logger";
import CliTranscriptHarness, { buildCliEnvironment, copyFixture } from "./CliTranscriptHarness";
import TestPaths from "./TestPaths";
import { TEST_PINNED_MC_VERSION } from "./TestVersionPin";
import { DATA_DIR_ENV } from "./TestDataDir";

function item(iTp: InfoItemType, overrides: Partial<IInfoItemData> = {}): IInfoItemData {
  return {
    iTp,
    gId: "CHECK",
    gIx: 100,
    m: "A problem",
    p: "/pack/file.json",
    d: undefined,
    iId: undefined,
    c: undefined,
    fs: undefined,
    ...overrides,
  };
}

function meta(items: IInfoItemData[]): ValidationTaskResult {
  return { projectContainerName: "example", projectTitle: "Example", suite: undefined, infoSetData: { items } };
}

function project(result: ValidationTaskResult): ValidationProjectResult {
  return { project: { ctorProjectName: "example", localFolderPath: "/projects/example" }, results: [result] };
}

function context() {
  return { log: new BufferedLogger(), projectCount: 1, quiet: false, verbose: false, validation: { warnOnly: false } };
}

describe("Human validation projection", () => {
  it("counts and orders underlying findings without mutating or deduplicating them", () => {
    const error = item(InfoItemType.error, { p: undefined });
    const result = meta([
      item(InfoItemType.testCompleteFail, { gIx: 0, m: "Found 2 errors" }),
      error,
      { ...error },
      item(InfoItemType.recommendation, { p: "/z.json" }),
      item(InfoItemType.warning, { p: "/a.json" }),
      item(InfoItemType.testCompleteSuccess),
    ]);
    const original = JSON.stringify(result);
    const findings = validationFindings(result);
    assert.deepEqual(
      findings.map(({ item }) => item.p),
      [undefined, undefined, "/a.json", "/z.json"]
    );
    assert.deepEqual(findings, validationFindings(meta([...result.infoSetData.items!].reverse())));
    const ctx = context();
    writeValidationFindings(ctx, [project(result)]);
    assert.equal(ctx.log.messages[0].message, "Validation findings: 2 errors, 1 warning, 1 suggestion (1 project).\n");
    assert(ctx.log.messages.some((m) => m.level === "error" && m.message.includes("Project (no file supplied")));
    assert(ctx.log.messages.some((m) => m.level === "info" && m.message.includes("example / a.json")));
    assert(!ctx.log.messages.some((m) => m.message.includes("Found 2 errors")));
    assert.equal(JSON.stringify(result), original);
  });

  it("keeps a failed-check verdict when no underlying error explains it", () => {
    const findings = validationFindings(meta([item(InfoItemType.testCompleteFail), item(InfoItemType.warning)]));
    assert.equal(findings.length, 2);
    assert.equal(findings[0].item.iTp, InfoItemType.testCompleteFail);
  });

  it("marks missing results and processing errors incomplete, not content errors", () => {
    for (const results of [[], [project(meta([item(InfoItemType.internalProcessingError)]))]]) {
      const ctx = context();
      writeValidationFindings(ctx, results);
      assert.match(ctx.log.messages[0].message, /0 errors/);
      assert(ctx.log.messages.some((m) => m.message.includes("Validation incomplete")));
    }
    const ctx = context();
    writeValidationFindings(ctx, [project(meta([item(InfoItemType.error)]))]);
    assert(!ctx.log.messages.some((m) => m.message.includes("Validation incomplete")));
  });

  it("only calls a proven empty result an empty folder", () => {
    const result = meta([item(InfoItemType.error, { gId: "MINENGINEVER", gIx: 180, p: undefined })]);
    for (const fileCount of [0, 1]) {
      result.infoSetData.info = { errorCount: 1, ...{ fileCount } };
      assert.equal(validationFindings(result)[0].message.includes("No add-on found"), fileCount === 0);
    }
  });

  it("escapes untrusted project names, file paths and messages before rendering", () => {
    const ctx = context();
    const entry = project(meta([item(InfoItemType.warning, { p: "/bad\nfile", m: "bad\u001b[31m\ttext" })]));
    entry.project.ctorProjectName = "bad\rproject";
    writeValidationFindings(ctx, [entry]);
    const output = ctx.log.messages.map((m) => m.message).join("\n");
    assert(output.includes("bad\\u000dproject / bad\\nfile"));
    assert(output.includes("bad\\u001b[31m\\ttext"));
    assert(!output.includes("\u001b") && !output.includes("\r"));
  });

  it("retains complete command context from world findings", () => {
    const command = "unknown_command " + "argument ".repeat(24) + "tail\ncontinuation";
    const result = meta([
      item(InfoItemType.error, {
        gId: "WORLDDATA",
        m: "Unexpected command 'unknown_command'",
        d: "unknown_command",
        c: command,
      }),
    ]);
    const original = JSON.stringify(result);
    assert(validationFindings(result)[0].message.includes(command));
    const ctx = context();
    writeValidationFindings(ctx, [project(result)]);
    const output = ctx.log.messages.map((message) => message.message).join("\n");
    assert(output.includes("tail\\ncontinuation"));
    assert.equal(JSON.stringify(result), original);
  });

  it("explains known rule data and leaves unrecognized message templates intact", () => {
    const template =
      "Behavior pack manifest (1.14.0) has a lower minor version number compared to the expected version (1.26.60) or its previous minor version";
    const findings = validationFindings(
      meta([
        item(InfoItemType.error, { gId: "CHKMANIF", gIx: 101, d: 1 }),
        item(InfoItemType.error, { gId: "CHKMANIF", gIx: 106, d: [1, 19, 0] }),
        item(InfoItemType.recommendation, { gId: "MINENGINEVER", gIx: 120, m: "Different version guidance" }),
        item(InfoItemType.recommendation, {
          gId: "MINENGINEVER",
          gIx: 120,
          p: "/pack/held.json",
          m: template + ". " + engineVersionCommandsNote("functions/tick.mcfunction"),
          c: "functions/tick.mcfunction",
        }),
        // A report saved before the note's wording changed, reused without --force.
        item(InfoItemType.recommendation, {
          gId: "MINENGINEVER",
          gIx: 120,
          p: "/pack/held.json",
          m:
            template +
            ". This pack has commands (in functions/tick.mcfunction), and min_engine_version also sets the command " +
            "version they run at, so raising it can change what they do. Update the commands for the new version " +
            "and playtest them, then raise min_engine_version by hand.",
          c: "functions/tick.mcfunction",
        }),
        item(InfoItemType.recommendation, {
          gId: "MINENGINEVER",
          gIx: 121,
          p: "/pack/held.json",
          m:
            "Newer. This pack has commands (in functions/tick.mcfunction), and min_engine_version also sets the " +
            "command version they run at, so lowering it can change what they do. Update the commands for the new " +
            "version and playtest them, then lower min_engine_version by hand.",
          c: "functions/tick.mcfunction",
        }),
      ])
    );
    assert(findings[0].message.includes("Update it to format_version 2"));
    assert(findings[1].message.includes("min_engine_version 1.19.0 requires"));
    assert.equal(findings[2].message, "Different version guidance");
    assert.match(
      findings[3].message,
      /^This behavior pack requires Minecraft 1\.14\.0; .*Don't raise min_engine_version yet/
    );
    assert(findings[3].message.includes("(in functions/tick.mcfunction)"));
    // New syntax doesn't load at the old version, so the commands and the version change together.
    assert.match(findings[3].message, /raise min_engine_version by hand in the same change.*, then playtest them\.$/);
    assert.equal(findings[4].message, findings[3].message);
    assert.equal(
      findings.find((f) => f.item.gIx === 121)!.message,
      "Newer. " + engineVersionCommandsNote("functions/tick.mcfunction", "lower")
    );
  });

  it("wraps prose with hanging indents without splitting URL tokens", () => {
    const message = "Read https://example.test/a/very/long/path/that-must-remain-intact before changing this file.";
    const label = "Warning [A_LONG_GENERATOR:120]";
    const formatted = formatValidationMessage(label, message, 40);
    assert(formatted.startsWith(`  ${label}:\n    Read`));
    assert.deepEqual(formatted.trim().split(/\s+/), `${label}: ${message}`.split(/\s+/));
    const prose = formatValidationMessage(
      "Suggestion",
      "An older Minecraft version needs careful review before changing the manifest.",
      80
    );
    assert(prose.split("\n").every((line) => line.length <= 80));
    assert(prose.split("\n")[1].startsWith(" ".repeat(14)));
  });

  it("only offers the exact supported update with a safe, explicit folder target", () => {
    const supported = item(InfoItemType.recommendation, { gId: "MINENGINEVER", gIx: 120, p: "/bp/manifest.json" });
    assert(hasMinEngineUpdate({ item: supported, message: "" }));
    for (const override of [
      { gIx: 121 },
      { gId: "FORMATVER" },
      { iTp: InfoItemType.internalProcessingError },
      { c: "functions/tick.mcfunction" },
    ]) {
      assert(!hasMinEngineUpdate({ item: { ...supported, ...override }, message: "min_engine_version" }));
    }
    const target = { ctorProjectName: "example", localFolderPath: "/a'b;literal" };
    assert.equal(
      minEngineUpdateCommand(target, "darwin"),
      "mct fix setnewestminengineversion -i '/a'\\''b;literal' --single"
    );
    assert.equal(
      minEngineUpdateCommand(target, "win32"),
      "mct fix setnewestminengineversion -i '/a''b;literal' --single"
    );
    for (const override of [
      { localFolderPath: "/bad\npath" },
      { localFilePath: "/a.mcaddon" },
      { accessoryFiles: ["/extra.json"] },
    ]) {
      assert.equal(minEngineUpdateCommand({ ...target, ...override }), undefined);
    }
  });

  it("quotes PowerShell typographic apostrophes without changing POSIX paths", () => {
    const cases = [
      ["C:\\Bob\u2019s Pack", "'C:\\Bob\u2019\u2019s Pack'"],
      [
        "C:\\packs\\\u2018left\u2019\u201alow\u201b",
        "'C:\\packs\\\u2018\u2018left\u2019\u2019\u201a\u201alow\u201b\u201b'",
      ],
      [
        "C:\\packs\\\u2019$(Write-Output parser_probe)\u2018",
        "'C:\\packs\\\u2019\u2019$(Write-Output parser_probe)\u2018\u2018'",
      ],
    ];
    for (const [target, quoted] of cases) {
      const project = { ctorProjectName: "example", localFolderPath: target };
      assert.equal(minEngineUpdateCommand(project, "win32"), `mct fix setnewestminengineversion -i ${quoted} --single`);
      assert.equal(
        minEngineUpdateCommand(project, "darwin"),
        `mct fix setnewestminengineversion -i '${target}' --single`
      );
    }
  });

  it("keeps per-suite findings but offers each concrete project's update once", () => {
    const result = {
      ...meta([item(InfoItemType.recommendation, { gId: "MINENGINEVER", gIx: 120, p: "/bp/manifest.json" })]),
      writtenArtifacts: ["/report.csv"],
    };
    const first = { ...project(result), results: [result, { ...result, suite: 2 }] };
    const second = { ...first, project: { ...first.project, localFolderPath: "/projects/second" } };
    const ctx = { ...context(), projectCount: 2 };
    writeValidationFindings(ctx, [first, second]);
    const output = ctx.log.messages.map((m) => m.message).join("\n");
    assert.match(output, /4 suggestions \(2 projects, 4 suite results\)/);
    assert.equal((output.match(/mct fix setnewestminengineversion/g) ?? []).length, 2);
    assert.equal((output.match(/\(addon suite\) \/ bp\/manifest.json/g) ?? []).length, 2);
    assert(output.includes(minEngineUpdateCommand(second.project)!));
  });

  it("distinguishes unknown provenance from a confirmed empty artifact ledger", () => {
    const entry = project({ ...meta([]), writtenArtifacts: ["/confirmed.csv"] });
    const ctx = { ...context(), projectCount: 2 };
    writeValidationArtifacts(ctx, [entry], []);
    assert(ctx.log.messages.some((m) => m.message.includes("/confirmed.csv")));
    assert(ctx.log.messages.some((m) => m.message.includes("Artifact status is incomplete")));
    const empty = context();
    writeValidationArtifacts(empty, [project({ ...meta([]), writtenArtifacts: [] })], []);
    assert.equal(empty.log.messages[0].message, "No reports or indexes were written by this run.");
  });
});

describe("Built CLI actionable validation", function () {
  this.timeout(30000);
  let harness: CliTranscriptHarness;
  let fixtures: string;

  before(async () => {
    const results = path.join(TestPaths.testRoot, "results");
    fs.mkdirSync(results, { recursive: true });
    fixtures = fs.mkdtempSync(path.join(results, "validation-output-"));
    const clean = path.join(fixtures, "clean");
    copyFixture(TestPaths.sampleContentPath("simple"), clean);
    const manifestPath = path.join(clean, "behavior_packs/StarterTestsTutorial/manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.header.min_engine_version = TEST_PINNED_MC_VERSION.split(".").map(Number);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const blocked = ["clean.mcr.json", "index/citems.json"].map((file, index) => {
      const name = index === 0 ? "blocked-report" : "blocked-aggregate";
      const source = path.join(fixtures, name);
      fs.mkdirSync(path.join(source, file), { recursive: true });
      fs.writeFileSync(path.join(source, file, "sentinel"), "not a report");
      fs.writeFileSync(path.join(source, "stale.csv"), "stale file");
      return { name, source };
    });
    harness = await CliTranscriptHarness.create({
      cliRoot: path.join(TestPaths.appRoot, "toolbuild/jsn"),
      repoRoot: TestPaths.repoRoot,
      fixtures: [
        { name: "clean", source: clean },
        { name: "simple", source: TestPaths.sampleContentPath("simple") },
        { name: "mixed", source: TestPaths.sampleContentPath("platform_version_errors") },
        ...blocked,
      ],
    });
  });

  after(async () => {
    await harness?.dispose();
    if (fixtures) fs.rmSync(fixtures, { recursive: true, force: true });
  });

  function runExisting(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const env = buildCliEnvironment(harness.dataDir, "http://127.0.0.1:9");
    delete env.NODE_DISABLE_COLORS;
    const run = spawnSync(process.execPath, [harness.cliPath, ...args], {
      cwd: harness.workFolder,
      env: { ...env, ...overrides, [DATA_DIR_ENV]: harness.dataDir },
      timeout: 20000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.ifError(run.error);
    return run;
  }

  it("prints all severities and actual report paths on the appropriate streams", async () => {
    const run = await harness.run({ id: "mixed", args: ["validate", "-i", "mixed", "-o", "reports"] });
    assert.equal(run.exitCode, 4);
    const stdout = run.stdout.toString(),
      stderr = run.stderr.toString();
    assert.match(stdout, /Validation findings: 4 errors, 5 warnings, 7 suggestions/);
    assert.match(stdout, /Warning:/);
    assert.match(stdout, /Suggestion:/);
    assert.match(stderr, /Project \(no file supplied/);
    assert.match(stderr, /resource_packs\/test_rp\/manifest.json/);
    assert(!stdout.includes("TESTSUCCESS") && !stdout.includes("No applicable items"));
    assert(!stderr.includes("Test Fail:"));
    for (const suffix of [".csv", ".mcr.json", ".report.html"]) {
      const file = path.join(harness.workFolder, "reports", "mixed" + suffix);
      assert(stdout.includes(file));
      assert(fs.statSync(file).isFile());
    }
  });

  it("reports downgraded findings as warnings without changing original totals", async () => {
    const run = await harness.run({
      id: "warn-only",
      args: ["validate", "-i", "mixed", "-o", "reports", "--warn-only"],
    });
    assert.equal(run.exitCode, 0);
    assert.equal(run.stderr.length, 0);
    assert.match(run.stdout.toString(), /4 errors, 5 warnings, 7 suggestions/);
    assert.match(run.stdout.toString(), /Warning: mixed \/ Project/);
    assert(!/^\s*Error:/m.test(run.stdout.toString()));
  });

  it("prints only the quiet summary even when verbose worker output is requested", async () => {
    const run = await harness.run({
      id: "quiet",
      args: ["validate", "-i", "clean", "-q", "--verbose", "--threads", "2"],
    });
    assert.equal(run.exitCode, 0);
    assert.equal(run.stdout.toString(), "Validation findings: 0 errors, 0 warnings, 0 suggestions (1 project).\n");
    assert.equal(run.stderr.length, 0);
  });

  it("exits 5 and reports unknown artifacts when MCR saving fails after earlier writes", async () => {
    const run = await harness.run({
      id: "partial",
      args: ["validate", "-i", "clean", "-o", "blocked-report", "--force", "--threads", "2", "--warn-only"],
    });
    assert.equal(run.exitCode, 5);
    assert.match(run.stderr.toString(), /EISDIR/);
    const stdout = run.stdout.toString(),
      output = path.join(harness.workFolder, "blocked-report");
    assert.match(stdout, /Validation incomplete/);
    assert.match(stdout, /Artifact status is incomplete/);
    assert(!stdout.includes("No reports or indexes were written"));
    assert(fs.statSync(path.join(output, "clean.report.html")).isFile());
    assert(fs.statSync(path.join(output, "clean.csv")).isFile());
    assert.equal(fs.readFileSync(path.join(output, "stale.csv"), "utf8"), "stale file");
    assert(!stdout.includes(path.join(output, "clean.report.html")) && !stdout.includes("stale.csv"));
  });

  it("keeps complete findings authoritative after an aggregate-index save failure", async () => {
    const run = await harness.run({
      id: "aggregate",
      args: ["validate", "main", "", "aggregate", "-i", "mixed", "-o", "blocked-aggregate", "--force", "--warn-only"],
    });
    assert.equal(run.exitCode, 1);
    const stdout = run.stdout.toString(),
      stderr = run.stderr.toString();
    assert.match(stdout, /4 errors, 5 warnings, 7 suggestions/);
    assert(!/Validation incomplete|findings are not a complete result/.test(stdout + stderr));
    assert.match(stderr, /EISDIR/);
    assert.match(stdout, /Artifact status is incomplete/);
    for (const file of ["mixed.report.html", "all.csv", "allprojects.csv", "mci/index.json"]) {
      assert(stdout.includes(path.join(harness.workFolder, "blocked-aggregate", file)));
    }
    assert(!stdout.includes("stale.csv"));
  });

  it("keeps JSON v1 complete, wrapper-inclusive and free of private provenance", async () => {
    const run = await harness.run({ id: "json", args: ["validate", "-i", "mixed", "-o", "reports", "--json", "-q"] });
    assert.equal(run.exitCode, 4);
    assert.equal(run.stderr.length, 0);
    const doc = JSON.parse(run.stdout.toString());
    assert.deepEqual(Object.keys(doc), [
      "schemaVersion",
      "command",
      "projects",
      "errors",
      "warnings",
      "recommendations",
    ]);
    assert.equal(doc.schemaVersion, "1.0.0");
    assert.equal(doc.command, "validate");
    assert.equal(doc.projects.length, 1);
    const report = JSON.parse(fs.readFileSync(path.join(harness.workFolder, "reports/mixed.mcr.json"), "utf8"));
    assert.equal(doc.projects[0].items.length, report.items.length);
    assert.equal(doc.errors, 5);
    assert.equal(doc.warnings, 5);
    assert.equal(doc.projects[0].items.filter((entry: { type: string }) => entry.type === "error").length, 4);
    for (const file of fs.readdirSync(path.join(harness.workFolder, "reports"))) {
      assert(!fs.readFileSync(path.join(harness.workFolder, "reports", file)).includes("writtenArtifacts"));
    }
    assert(!run.stdout.includes("writtenArtifacts") && !run.stdout.includes("\x1b["));
  });

  it("escapes both cached verbose rule IDs without changing the cache or trusted colors", async () => {
    await harness.run({ id: "cache", args: ["validate", "-i", "simple", "-o", "reports"] });
    const reportPath = path.join(harness.workFolder, "reports/simple.mcr.json");
    const report: { items: Record<string, unknown>[] } = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    report.items.push(
      { ...item(InfoItemType.recommendation, { gId: "MINENGINEVER" }), gIx: "120\u001b[2J\nforged\tlabel\r\u009b" },
      { ...item(InfoItemType.testCompleteSuccess, { gId: "CHECKPASS" }), gIx: "1\u001b]0;title\u0007\nforged" }
    );
    const bytes = JSON.stringify(report);
    fs.writeFileSync(reportPath, bytes);
    const run = runExisting(["validate", "-i", "simple", "-o", "reports", "--verbose"], { FORCE_COLOR: "1" });
    assert.equal(run.status, 0);
    assert.equal(run.stderr, "");
    assert(run.stdout.includes("[MINENGINEVER:120\\u001b[2J\\nforged\\tlabel\\u000d\\u009b]"));
    assert(run.stdout.includes("[CHECKPASS:1\\u001b]0;title\\u0007\\nforged]"));
    assert(run.stdout.includes("[MINENGINEVER:120]") && run.stdout.includes("\x1b["));
    assert(!/[\u0007\u009b]|\u001b\[2J|\u001b\]0;|\nforged/.test(run.stdout));
    assert.match(run.stdout, /No reports or indexes were written/);
    assert(!run.stdout.includes("mct fix"));
    assert.equal(fs.readFileSync(reportPath, "utf8"), bytes);
  });

  it("honors NO_COLOR over forced severity styles while keeping JSON unstyled", async () => {
    await harness.run({ id: "color-fixture", args: ["validate", "-i", "mixed", "-o", "reports"] });
    const args = ["validate", "-i", "mixed", "-o", "reports", "--force"];
    const colored = runExisting(args, { FORCE_COLOR: "1" });
    const plain = runExisting(args, { FORCE_COLOR: "1", NO_COLOR: "1" });
    assert.equal(colored.status, 4);
    assert.equal(plain.status, 4);
    for (const [code, word] of [
      [31, "4 errors"],
      [33, "5 warnings"],
      [36, "7 suggestions"],
    ]) {
      assert(colored.stdout.includes(`\x1b[${code}m${word}`));
    }
    assert(!plain.stdout.includes("\x1b[") && !plain.stderr.includes("\x1b["));
    assert.equal(colored.stdout.replace(/\x1b\[[0-9;]*m/g, ""), plain.stdout);
    const machine = runExisting([...args, "--json"], { FORCE_COLOR: "1" });
    assert.equal(machine.status, 4);
    assert(!machine.stdout.includes("\x1b["));
    assert.equal(JSON.parse(machine.stdout).errors, 5);
  });

  it("proves the optional update through a real fix and revalidation", async () => {
    const before = await harness.run({
      id: "before-fix",
      args: ["validate", "-i", "simple", "--json", "-o", "reports"],
    });
    assert.equal(JSON.parse(before.stdout.toString()).recommendations, 1);
    const fixed = await harness.run({
      id: "fix",
      args: ["fix", "setnewestminengineversion", "-i", "simple", "--single"],
    });
    assert.equal(fixed.exitCode, 0);
    assert.equal(fixed.workChanges.filter((change) => change.kind === "changed").length, 1);
    const after = runExisting(["validate", "-i", "simple", "--single", "--json", "-o", "reports"]);
    assert.equal(after.status, 0);
    assert.equal(JSON.parse(after.stdout).recommendations, 0);
  });

  it("lists only index artifacts when ordinary reports are disabled", async () => {
    const run = await harness.run({
      id: "indexes",
      args: ["validate", "-i", "clean", "-o", "reports", "--ot", "noreports"],
    });
    assert.equal(run.exitCode, 0);
    assert(!run.stdout.toString().includes(".report.html"));
    for (const file of ["mci/clean.mci.json", "mci/clean.mci.json.zip", "mch/clean.mch.json"]) {
      const actual = path.join(harness.workFolder, "reports", file);
      assert(run.stdout.toString().includes(actual));
      assert(fs.statSync(actual).isFile());
    }
  });
});
