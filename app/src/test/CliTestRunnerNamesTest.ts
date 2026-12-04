/**
 * CliTestRunnerNamesTest - `mct` must run the requested command whatever its arguments contain
 * and whatever NODE_ENV is set to.
 *
 * Skipping a command is silent: nothing is printed and the exit code is 0. A CI job that validates
 * a broken add-on in a folder such as ./my-jest-addon would then pass without validating anything.
 * Test-runner names turn up in real paths, and Jest and Vitest set NODE_ENV=test by default, which
 * `mct` inherits when a test starts it.
 *
 * One run validates a copy of an add-on that fails validation in a folder whose name contains every
 * test-runner name, with NODE_ENV=test. Any one of those used to skip the command, so one run covers
 * them all. It must give the same exit code and report items as a copy in an ordinary folder; a
 * skipped run exits 0 and writes no report.
 */

import { assert } from "chai";
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import "../app/Project";
import { collectLines } from "./CommandLineTestHelpers";
import TestPaths from "./TestPaths";

const RESULT_FOLDER = path.join(TestPaths.testRoot, "results", "cliTestRunnerNames");

interface ISample {
  name: string;
  failsValidation: boolean;
}

interface IVariant {
  description: string;
  folderName: string;
  env?: NodeJS.ProcessEnv;
}

interface IValidateRun {
  exitCode: number | null;
  /** Items from the .mcr.json report, serialized and sorted. Undefined when no report was written. */
  reportItems?: string[];
  output: string;
}

const SAMPLES: ISample[] = [{ name: "platform_version_errors", failsValidation: true }];

const VARIANTS: IVariant[] = [
  {
    description: "a folder name containing 'jest', 'mocha', and 'vitest', with NODE_ENV=test",
    folderName: "my-jest-mocha-vitest-addon",
    env: { NODE_ENV: "test" },
  },
];

async function validateCopy(sampleName: string, folderName: string, env?: NodeJS.ProcessEnv): Promise<IValidateRun> {
  const inputFolder = path.join(RESULT_FOLDER, sampleName, folderName);
  const outputFolder = inputFolder + "-report";

  // Start clean, so a report left by an earlier run can't stand in for this run's report.
  fs.rmSync(inputFolder, { recursive: true, force: true });
  fs.rmSync(outputFolder, { recursive: true, force: true });
  fs.cpSync(TestPaths.sampleContentPath(sampleName), inputFolder, { recursive: true });

  const proc = spawn(
    "node",
    ["./toolbuild/jsn/cli/index.mjs", "validate", "-i", inputFolder, "-o", outputFolder, "--isolated"],
    { env: { ...process.env, ...env } }
  );

  const outputLines: string[] = [];
  collectLines(proc.stdout, outputLines);
  collectLines(proc.stderr, outputLines);

  const exitCode = await new Promise<number | null>((resolve) => proc.on("close", (code) => resolve(code)));

  const reportFile = fs.existsSync(outputFolder)
    ? fs.readdirSync(outputFolder).find((fileName) => fileName.endsWith(".mcr.json"))
    : undefined;

  let reportItems: string[] | undefined;

  if (reportFile) {
    const report = JSON.parse(fs.readFileSync(path.join(outputFolder, reportFile), "utf8"));
    reportItems = (report.items as object[]).map((item) => JSON.stringify(item)).sort();
  }

  return { exitCode, reportItems, output: outputLines.join("\n") };
}

describe("cliTestRunnerNames", () => {
  for (const sample of SAMPLES) {
    describe("validate " + sample.name, () => {
      let ordinary: IValidateRun;

      before(async function () {
        this.timeout(60000);

        ordinary = await validateCopy(sample.name, "my-addon");
      });

      it("writes a report for a copy in an ordinary folder", () => {
        assert.isDefined(ordinary.reportItems, "Expected a .mcr.json report. Output:\n" + ordinary.output);
        assert.isNotEmpty(ordinary.reportItems);

        if (sample.failsValidation) {
          assert.notEqual(ordinary.exitCode, 0, "This sample should fail validation. Output:\n" + ordinary.output);
        }
      });

      for (const variant of VARIANTS) {
        it("gives the same exit code and report for " + variant.description, async function () {
          this.timeout(60000);

          const run = await validateCopy(sample.name, variant.folderName, variant.env);

          assert.equal(
            run.exitCode,
            ordinary.exitCode,
            "Exit code differs from the ordinary folder's. Output:\n" + run.output
          );
          assert.deepEqual(run.reportItems, ordinary.reportItems, "Report differs from the ordinary folder's");
        });
      }
    });
  }
});
