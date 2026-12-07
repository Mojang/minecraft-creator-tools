/**
 * How `validate` and `profileValidation` report what their validation worker returns, tested in
 * process against the commands with a mock worker pool (stubs/cli/MockCommandContext.ts).
 *
 * CliWorkerPoolTest owns fault normalization and real worker stderr. Here one normalized failure
 * covers each distinct reporting branch, not every fault string or irrelevant thread count.
 * CliJsonContractTest retains real stdout/stderr, exit-code, and output-drainage guarantees.
 */

import { assert } from "chai";
import "../app/Project";
import type Project from "../app/Project";
import { ErrorCodes, ICommandContext, IWorkerResult } from "../cli/core/ICommandContext";
import { validateCommand } from "../cli/commands/validate/ValidateCommand";
import { profileValidationCommand } from "../cli/commands/validate/ProfileValidationCommand";
import IInfoItemData, { InfoItemType } from "../info/IInfoItemData";
import IProjectMetaState from "../info/IProjectMetaState";
import LocalEnvironment from "../local/LocalEnvironment";
import { createMockContext, MockLogger, MockWorkerPool, MockWorkerResponder } from "./stubs/cli/MockCommandContext";

const commands = { validate: validateCommand, profileValidation: profileValidationCommand };
type CommandName = keyof typeof commands;

const project = { name: "simple", localFolderPath: "/mock/simple", containerName: "simple" } as unknown as Project;

/** Matches a line of a JavaScript stack trace. */
const stackLine = /\n\s+at /;

interface IRun {
  context: ICommandContext;
  log: MockLogger;
  pool: MockWorkerPool;
  /** What the command threw, if anything. */
  error?: unknown;
}

interface IRunOptions {
  threads: number;
  json: boolean;
  warnOnly?: boolean;
  projects?: Project[];
  aggregateReports?: boolean;
}

/** Runs `command` on one project, with its worker pool answering every task with `respond`. */
async function run(command: CommandName, options: IRunOptions, respond: MockWorkerResponder): Promise<IRun> {
  const log = new MockLogger();
  const pool = new MockWorkerPool(respond);
  const context = createMockContext({
    log,
    workerPool: pool,
    projects: options.projects ?? [project],
    projectCount: options.projects?.length ?? 1,
    threads: options.threads,
    json: options.json,
    // cli/index.ts sets logToStdError exactly when --json (or mcp) is on.
    localEnv: { displayInfo: false, logToStdError: options.json } as unknown as LocalEnvironment,
    validation: {
      outputMci: false,
      aggregateReports: options.aggregateReports ?? false,
      warnOnly: options.warnOnly ?? false,
    },
    commandOptions: command === "profileValidation" ? { profileMode: "cpu" } : {},
  });

  try {
    await commands[command].execute(context);
  } catch (error) {
    return { context, log, pool, error };
  }
  return { context, log, pool };
}

function messages(log: MockLogger, level: string): string[] {
  return log.messages.filter((m) => m.level === level).map((m) => m.message);
}

/** The --json document the run wrote, which must be its only `data()` output. */
function jsonDocument(log: MockLogger): unknown {
  const data = messages(log, "data");
  assert.lengthOf(data, 1, "--json should write exactly one document");
  return JSON.parse(data[0]);
}

function infoItem(iTp: InfoItemType, m: string, p?: string): IInfoItemData {
  return { iTp, gId: "FIXTURE", gIx: 1, m, p, d: undefined, iId: undefined, c: undefined, fs: undefined };
}

/** One validated project, as TaskWorker returns it. A result read from a cached report has no projectPath. */
function validationResult(items: IInfoItemData[], projectPath?: string): IProjectMetaState[] {
  return [
    {
      projectContainerName: "simple",
      projectPath,
      projectName: "simple",
      projectTitle: "simple",
      infoSetData: { info: {}, items },
      suite: undefined,
    },
  ];
}

describe("validation worker result reporting", () => {
  describe("a worker that fails", () => {
    const failure: IWorkerResult<never> = {
      success: false,
      error: "TypeError: Task failed",
      stack: "TypeError: Task failed\n    at injectedFault (task.cjs:1:1)",
    };
    const branches: { command: CommandName; threads: number; prefix: string; method: "execute" | "executeBatch" }[] = [
      {
        command: "validate",
        threads: 1,
        prefix: "Validation failed for simple: ",
        method: "execute",
      },
      {
        command: "validate",
        threads: 3,
        prefix: "Worker process error for simple: ",
        method: "executeBatch",
      },
      {
        command: "profileValidation",
        threads: 1,
        prefix: "Validation failed during profiling: ",
        method: "execute",
      },
    ];

    for (const branch of branches) {
      for (const json of [false, true]) {
        const row = { ...branch, json, warnOnly: branch.command === "validate" };
        const flags = [`--threads ${row.threads}`, row.json ? "--json" : "", row.warnOnly ? "--warn-only" : ""];
        it(`${row.command} ${flags.filter((flag) => flag).join(" ")} reports a worker failure`, async () => {
          const { context, log, pool } = await run(row.command, row, () => failure);

          assert.equal(context.exitCode, ErrorCodes.VALIDATION_INTERNALPROCESSINGERROR);
          assert.deepEqual(messages(log, "error"), [row.prefix + failure.error]);
          for (const { level, message } of log.messages) {
            assert.notMatch(message, stackLine, `The ${level} message should not include a stack trace`);
            assert.notMatch(
              message,
              /Profiling (?:complete|\(cpu\) complete)/,
              "A failed run isn't a finished profile"
            );
          }
          assert.deepEqual(messages(log, "success"), []);

          assert.deepEqual(
            pool.calls.map((call) => call.method),
            [row.method]
          );

          if (!row.json) {
            if (row.command === "validate") {
              const summary = messages(log, "data");
              assert.lengthOf(summary, 1, "Human validation retains a result even when every worker fails");
              assert.match(summary[0], /^Validation incomplete\. Validation findings: 0 errors/);
              assert.include(messages(log, "info").join("\n"), "Artifact status is incomplete");
            } else {
              assert.deepEqual(messages(log, "data"), []);
            }
          } else if (row.command === "validate") {
            // A worker failure keeps the usual document (and its exact fields); stderr and the exit code carry it.
            assert.deepEqual(jsonDocument(log), {
              schemaVersion: "1.0.0",
              command: "validate",
              projects: [],
              errors: 0,
              warnings: 0,
              recommendations: 0,
            });
          } else {
            assert.deepEqual(jsonDocument(log), {
              schemaVersion: "1.0.0",
              command: "profilevalidation",
              mode: "cpu",
              success: false,
              message: "Profiling failed. See stderr for details.",
            });
          }
        });
      }
    }
  });

  const twoProjects = ["alpha", "beta"].map(
    (name) => ({ name, localFolderPath: "/mock/" + name, containerName: name }) as unknown as Project
  );
  const isAlpha = (task: { args: unknown }) =>
    (task.args as { project: { ctorProjectName: string } }).project.ctorProjectName === "alpha";

  // With several projects, one whose cached report is bad (an item that isn't an object, or an item whose
  // message needs metadata that's missing) is listed in `failures` with its cause, and the others are kept.
  const badResults = [
    { name: "an item that isn't an object", items: [null], info: {} },
    {
      name: "an item without its metadata",
      items: [{ iTp: InfoItemType.warning, gId: "FIXTURE", gIx: 1 }],
      info: null,
    },
  ];
  for (const threads of [1, 3]) {
    for (const bad of badResults) {
      it(`validate --json --threads ${threads} on two projects lists the one with ${bad.name}`, async () => {
        const { context, log } = await run("validate", { threads, json: true, projects: twoProjects }, (task) =>
          isAlpha(task)
            ? { success: true, result: validationResult([], "/") }
            : {
                success: true,
                result: [{ ...validationResult([])[0], infoSetData: { info: bad.info, items: bad.items } }],
              }
        );

        assert.equal(context.exitCode, ErrorCodes.VALIDATION_INTERNALPROCESSINGERROR);
        const document = jsonDocument(log) as { projects: object[]; failures: { project: string }[] };
        assert.lengthOf(document.projects, 1);
        assert.deepEqual(
          document.failures.map((failure) => failure.project),
          ["beta"]
        );
      });
    }
  }

  // Several projects' results are printed even when saving the aggregated reports fails; one project's aren't,
  // as before. Either way the error ends the run.
  for (const projects of [twoProjects, undefined]) {
    it(`validate --json ${projects ? "on two projects prints its results" : "on one project prints nothing"} when saving the aggregated reports fails`, async () => {
      const command = validateCommand as unknown as { saveAggregatedReports: () => Promise<void> };
      const saveAggregatedReports = command.saveAggregatedReports;
      command.saveAggregatedReports = async () => {
        throw new Error("disk full");
      };
      try {
        const { log, error } = await run(
          "validate",
          { threads: 1, json: true, aggregateReports: true, projects },
          () => ({
            success: true,
            result: validationResult([], "/"),
          })
        );

        assert.equal((error as Error).message, "disk full");
        if (projects) {
          assert.lengthOf((jsonDocument(log) as { projects: object[] }).projects, 2);
        } else {
          assert.deepEqual(messages(log, "data"), []);
        }
      } finally {
        command.saveAggregatedReports = saveAggregatedReports;
      }
    });
  }

  describe("a worker that succeeds", () => {
    const items = [
      infoItem(InfoItemType.warning, "Fixture warning", "/behavior_pack/manifest.json"),
      infoItem(InfoItemType.recommendation, "Fixture recommendation"),
    ];
    const expectedItems = [
      { type: "warning", message: "Fixture warning", path: "/behavior_pack/manifest.json", generatorId: "FIXTURE" },
      { type: "recommendation", message: "Fixture recommendation", generatorId: "FIXTURE" },
    ];

    for (const { threads, cached } of [
      { threads: 1, cached: false },
      { threads: 3, cached: true },
    ]) {
      const source = cached ? "a cached report" : "a fresh validation";
      it(`validate --json --threads ${threads} reports ${source} as one project`, async () => {
        const result = validationResult(items, cached ? undefined : "/");
        const { context, log } = await run("validate", { threads, json: true }, () => ({ success: true, result }));

        assert.equal(context.exitCode, ErrorCodes.SUCCESS);
        assert.deepEqual(messages(log, "error"), []);
        // A cache hit returns before the project folder is loaded, so its document has no path.
        const expectedProject = cached
          ? { name: "simple", items: expectedItems }
          : { name: "simple", path: "/", items: expectedItems };
        assert.deepEqual(jsonDocument(log), {
          schemaVersion: "1.0.0",
          command: "validate",
          projects: [expectedProject],
          errors: 0,
          warnings: 1,
          recommendations: 1,
        });
      });
    }
  });

  describe("--warn-only", () => {
    const items = [
      infoItem(InfoItemType.error, "Fixture error"),
      infoItem(InfoItemType.testCompleteFail, "Fixture test failure"),
    ];

    for (const json of [false, true]) {
      for (const warnOnly of [false, true]) {
        const flags = [json ? "--json" : "", warnOnly ? "--warn-only" : ""].filter((flag) => flag).join(" ");
        it(`validate ${flags || "(no flags)"} ${warnOnly ? "exits 0 but still reports" : "fails on"} problems`, async () => {
          const { context, log } = await run("validate", { threads: 1, json, warnOnly }, () => ({
            success: true,
            result: validationResult(items, "/"),
          }));

          assert.equal(context.exitCode, warnOnly ? ErrorCodes.SUCCESS : ErrorCodes.VALIDATION_TESTFAIL);
          if (json) {
            assert.propertyVal(jsonDocument(log), "errors", 2, "The document counts problems either way");
            assert.deepEqual(messages(log, "error"), []);
            assert.deepEqual(messages(log, "warn"), []);
          } else {
            const problems = messages(log, warnOnly ? "warn" : "error");
            assert.lengthOf(problems, 1, "The underlying error replaces its same-check failure summary");
            assert.include(problems[0], `${warnOnly ? "Warning" : "Error"}: Fixture error`);
            assert.notInclude(problems[0], "Fixture test failure");
            assert.include(messages(log, "data").join("\n"), "1 error, 0 warnings, 0 suggestions");
            assert.deepEqual(messages(log, warnOnly ? "error" : "warn"), []);
          }
        });
      }
    }
  });
});
