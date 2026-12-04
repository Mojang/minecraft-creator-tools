/// <reference types="node" />

import { assert } from "chai";
import * as fs from "fs";
import * as path from "path";
import "../app/Project";
import IProjectInfoData from "../info/IProjectInfoData";
import { InfoItemType } from "../info/IInfoItemData";
import ProjectInfoItem from "../info/ProjectInfoItem";
import ProjectInfoSet from "../info/ProjectInfoSet";
import CliTranscriptHarness from "./CliTranscriptHarness";
import TestPaths from "./TestPaths";
import "./TestDataDir";

function printedChecks(output: Buffer): string[] {
  return output
    .toString("utf8")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = /^\[[^\]]+\] \[[A-Z ]+\] ([A-Z]+: \[[A-Za-z0-9_]+\].*)$/.exec(line);
      return match ? [match[1]] : [];
    });
}

/** The saved report is independent of worker stdout/stderr forwarding. */
function expectedChecks(report: IProjectInfoData): { stdout: string[]; stderr: string[] } {
  const infoSet = new ProjectInfoSet();
  infoSet.info = report.info!;
  const expected = { stdout: [] as string[], stderr: [] as string[] };
  let lastMessage: string | undefined;
  for (const data of report.items!) {
    if (data.iTp === InfoItemType.info || data.iTp === InfoItemType.featureAggregate) {
      continue;
    }
    const item = new ProjectInfoItem(
      data.iTp,
      data.gId,
      data.gIx,
      data.m,
      undefined,
      data.d,
      data.iId,
      data.c,
      data.p ?? undefined
    );
    const message = infoSet.itemToString(item);
    if (message !== lastMessage) {
      const stream =
        data.iTp === InfoItemType.error || data.iTp === InfoItemType.testCompleteFail ? "stderr" : "stdout";
      expected[stream].push(message);
      lastMessage = message;
    }
  }
  return expected;
}

describe("CLI validation worker output", function () {
  let harness: CliTranscriptHarness;

  before(async function () {
    this.timeout(10000);
    harness = await CliTranscriptHarness.create({
      cliRoot: path.resolve(TestPaths.appRoot, "toolbuild/jsn"),
      repoRoot: TestPaths.repoRoot,
      fixtures: [{ name: "project", source: TestPaths.sampleContentPath("platform_version_errors") }],
    });
  });

  after(async () => {
    await harness?.dispose();
  });

  // One run per pool path. Repeating runs only samples the race between a worker's result and its forwarded
  // output; "CLI worker pool lifecycle" forces that race on every run with paused pipes and barriers.
  for (const threads of [1, 3]) {
    it(`drains every worker error line and returns every JSON result with threads=${threads}`, async function () {
      this.timeout(30000);
      const run = await harness.run({
        id: `worker-output-${threads}`,
        nodeArgs: ["--require", path.resolve(TestPaths.testRoot, "scenarios/workerPool/pressureValidationOutput.cjs")],
        // Human findings are projected in the parent; JSON/verbose still exercises real worker stderr.
        args: [
          "validate",
          "-i",
          "project",
          "--threads",
          String(threads),
          "--warn-only",
          "--isolated",
          "--json",
          "--verbose",
        ],
        timeoutSec: 15,
      });
      assert.isFalse(run.timedOut, "Validation must finish without killing its worker");
      assert.equal(run.exitCode, 0, run.stderr.toString());
      const report: IProjectInfoData = JSON.parse(
        fs.readFileSync(path.join(harness.workFolder, "out", "project.mcr.json"), "utf8")
      );
      assert.isArray(report.items);
      assert.isObject(report.info);
      const expected = expectedChecks(report);
      assert.isAbove(expected.stdout.length, 20, "The result fixture must retain non-error check records");
      assert.isAbove(expected.stderr.length, 1, "The fixture must exercise multiple worker stderr writes");
      const doc = JSON.parse(run.stdout.toString("utf8"));
      assert.lengthOf(doc.projects, 1);
      assert.deepEqual(
        doc.projects[0].items.map((item: { generatorId: string; path?: string; message: string; data?: unknown }) => ({
          generatorId: item.generatorId,
          path: item.path,
          message: item.message,
          data: item.data,
        })),
        report.items!.map((item) => ({
          generatorId: item.gId,
          path: item.p ?? undefined,
          message: ProjectInfoSet.getEffectiveMessageFromData(report, item) ?? "",
          data: item.d,
        }))
      );
      // The shared JSON/MCP logger suppresses non-error worker chatter, not validation records.
      expected.stdout = [];
      for (const stream of ["stdout", "stderr"] as const) {
        assert.deepEqual(printedChecks(run[stream]), expected[stream], `every complete per-check line on ${stream}`);
      }
      const tail = run.stderr
        .toString("utf8")
        .split("\n")
        .filter((line) => line.startsWith("worker-output-tail:"));
      const expectedTail = Array.from({ length: 256 }, (_, index) => `worker-output-tail:${index}:${"x".repeat(4096)}`);
      assert.deepEqual(tail, expectedTail, "every complete ordered line queued immediately before the result");
    });
  }
});
