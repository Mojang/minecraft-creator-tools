/**
 * CliJsonContractTest - Asserts the --json contract of the commands that write a single JSON
 * document: `version`, `info`, `validate`, `profileValidation`, `eula`, `upgrade`, single-project `deploy`, and
 * `export world` on a project whose scripts don't build.
 * A command that works on each project prints one project's record as it is, and for several projects one
 * envelope, { schemaVersion, command, projectCount, results, failed } (see JsonProjectResults); `info` on two
 * projects checks that here, and JsonProjectResults.spec.ts and CliProjectSelectionTest cover the rest.
 *
 * CI tooling and downstream scripts depend on three things:
 * - Shape: schemaVersion "1.0.0" (`export` records have "2.0.0"), the command name, and each command's own fields.
 * - Purity: stdout holds only that document, from the first byte, so `JSON.parse(stdout)` works.
 *   Log lines go to stderr or are dropped. That includes the worker threads that run every
 *   `validate`, one project at a time by default or in parallel with --threads, and the status
 *   lines of the profiler that `profileValidation` runs in them, which go to stderr.
 * - Completeness: all of the document arrives, even through a pipe and when the command fails.
 *   If the reader stops early, as `| head` does, the command still exits with its own code.
 *
 * The tests spawn the real built CLI (toolbuild/jsn/cli/index.mjs), read its stdout through a
 * pipe, and parse all of it. Every run costs a Node.js start-up, so there is one case per output
 * shape and process guarantee, and each case starts the CLI once and makes several assertions about
 * that run (see "Process (CLI) tests" in docs/Testing.md):
 * - each command's success document, and `info` with --psw and --single;
 * - `validate` on a project whose document is larger than a pipe buffer, both plain and with
 *   --verbose --threads 2, which makes the workers log every validation item, so the case fails if
 *   worker logs reach stdout even where validation has nothing else to log;
 * - one failure document each from `validate` and `profileValidation`, with a fault injected into the
 *   real built TaskWorker, and one failure without --json;
 * - the failure record of `deploy` and `export world` when a project's scripts don't build, which the script
 *   build's child process once broke by printing to stdout (CliScriptExportTest checks what they write);
 * - a reader that closes stdout early, with exit codes 0 and 4.
 *
 * Variations on those runs are tested at lower levels, not here:
 * - how a normalized worker failure is reported by each command branch and output mode:
 *   ValidationWorkerResultReportingTest (in process, with a mock worker pool);
 * - which result each worker fault produces, and that the worker prints no stack trace:
 *   CliWorkerPoolTest (real workers, including the real built TaskWorker);
 * - LocalTools' default launch logger and opener failure: LocalToolsLaunchTest.
 * A command that adds or changes --json output still adds a case to `cases`. Add its variations below
 * this level.
 *
 * Without --json, `profileValidation` keeps printing its status lines to stdout, and the last tests
 * here check that too. Deployment tests use copied projects and disposable destination folders. A
 * child-process preload records OS launches without starting Minecraft; the real
 * LocalTools.launchWorld and open package still run, so their output is captured too.
 */

import { assert } from "chai";
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import "../app/Project";
import { ErrorCodes } from "../cli/core/ICommandContext";
import { COMMAND_CHANGES_REVIEWED_THROUGH } from "../upgrade/CommandVersionChanges";
import TestPaths from "./TestPaths";
import { scriptProjectFiles } from "./ScriptProjectFixture";
import { applyTestDataDir, cliEnv, createTestDataDir, DATA_DIR_ENV } from "./TestDataDir";
import { workerTaskFailures } from "./CliWorkerTestCases";

// The spawned CLI keeps its saved state in a temporary folder, not the real profile.
applyTestDataDir();

const cliPath = path.resolve(TestPaths.appRoot, "toolbuild/jsn/cli/index.mjs");
const resultsRoot = path.resolve(TestPaths.testRoot, "results", "cliJsonContract");
const simpleProject = path.resolve(TestPaths.sampleContentPath("simple"));
const comprehensiveProject = path.resolve(TestPaths.sampleContentPath("comprehensive"));
const selectionProjects = path.join(resultsRoot, "selection");
const launchProject = path.join(resultsRoot, "simple");
const launchRecorder = path.resolve(TestPaths.testRoot, "scenarios", "cliJsonContract", "recordLaunch.cjs");
const worldName = "simple Test World";
const launchNotice = "Running minecraft://mode/?load=" + worldName;
const taskFaultInjector = path.resolve(TestPaths.testRoot, "scenarios", "workerPool", "injectTaskFault.cjs");

/**
 * A copy of samplecontent/addon, whose altdiffs/ folder holds partial packs that fail validation.
 * The copy leaves out node_modules/ and build/, which exist only after `npm ci` and
 * `npx gulp package` run there, so the project is the same everywhere.
 */
const addonSource = path.resolve(TestPaths.sampleContentPath("addon"));
const projectWithErrors = path.join(resultsRoot, "addonWithErrors");

/** A TypeScript project whose scripts don't build; CliScriptExportTest covers these commands' other records. */
const scriptBuildErrorProject = path.join(resultsRoot, "scriptBuildError");
const SCRIPT_BUILD_PROBLEM = 'scripts/main.ts:2:13: Expected ";" but found "broken"';

function checkScriptBuildFailure(command: string, schemaVersion: string) {
  return (doc: any) => {
    assert.deepInclude(doc, { schemaVersion, command, project: "scriptBuildError", success: false });
    assert.include(doc.error, SCRIPT_BUILD_PROBLEM);
  };
}

interface ICliRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the built CLI in `cwd` (by default the current folder) and collects stdout and stderr exactly as written. */
function runCli(args: string[], cwd?: string, env = cliEnv(), nodeArgs: string[] = []): Promise<ICliRun> {
  return runNode([...nodeArgs, cliPath, ...args], cwd, env);
}

function runNode(args: string[], cwd?: string, env = cliEnv()): Promise<ICliRun> {
  if (cwd) {
    fs.mkdirSync(cwd, { recursive: true });
  }

  return new Promise((resolve, reject) => {
    const childEnv = { ...env, HOME: env[DATA_DIR_ENV], USERPROFILE: env[DATA_DIR_ENV], NO_COLOR: "1" };
    const proc = spawn(process.execPath, args, {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`CLI timed out.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 45000);

    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => (stdout += chunk));
    proc.stderr.on("data", (chunk: string) => (stderr += chunk));
    proc.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // "close" waits for both streams to end, so late output is not missed.
    proc.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr });
    });
  });
}

function validateArgs(input: string, outputName: string, ...flags: string[]): string[] {
  return ["validate", "--json", "--isolated", ...flags, "-i", input, "-o", path.join(resultsRoot, outputName)];
}

interface IEarlyCloseRun {
  exitCode: number | null;
  /** The first chunk of stdout, which the reader got before it closed the pipe. */
  prefix: string;
  stderr: string;
  /** Whether the CLI was killed because it didn't exit within the time limit. */
  timedOut: boolean;
}

/**
 * Runs the built CLI and closes stdout as soon as the first chunk arrives, as `| head -c 100` does,
 * so the CLI's write of the rest of a document larger than a pipe buffer fails with EPIPE.
 */
function runCliClosingStdoutEarly(args: string[], timeLimitMs: number): Promise<IEarlyCloseRun> {
  return new Promise((resolve, reject) => {
    const proc = spawn("node", [cliPath, ...args]);
    let prefix = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeLimitMs);

    proc.stdout.setEncoding("utf8");
    proc.stdout.once("data", (chunk: string) => {
      prefix = chunk;
      proc.stdout.destroy();
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => (stderr += chunk));
    proc.on("error", reject);
    proc.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, prefix, stderr, timedOut });
    });
  });
}

/** A `profileValidation` run on the simple project in its own folder, because profiles land in <cwd>/debugoutput/. */
function profileRun(name: string, ...flags: string[]): { args: string[]; cwd: string } {
  const cwd = path.join(resultsRoot, name);
  return { args: ["profileValidation", ...flags, "-i", simpleProject, "-o", path.join(cwd, "out")], cwd };
}

/**
 * Asserts that `output` holds the profiler status line that starts with `prefix`, and that the file
 * it names exists.
 */
function assertProfilerStatus(output: string, prefix: string) {
  const line = output.split("\n").find((outputLine) => outputLine.startsWith(prefix));
  assert(line, `Expected a line starting with "${prefix}". Got:\n${output}`);

  const file = line!.slice(prefix.length).trim();
  assert(fs.existsSync(file), `The profile named in "${line}" should exist`);
}

function assertMemoryProfileStatus(output: string) {
  assertProfilerStatus(output, "Heap sampling profile saved to ");
  assertProfilerStatus(output, "  Mem stats  : ");
  let previous = -1;
  for (const label of [
    "===== Memory profile summary =====",
    "  Trace name : ",
    "  Duration   : ",
    "  Peak RSS   : ",
    "  Final RSS  : ",
    "  Final heap : ",
    "  External   : ",
    "  Heap prof  : ",
    "  Mem stats  : ",
    "===================================",
  ]) {
    const position = output.indexOf(label, previous + 1);
    assert.isAbove(position, previous, `Expected complete, ordered profiler output through "${label}"`);
    previous = position;
  }
}

function checkVersion(doc: any) {
  assert.equal(doc.command, "version", "command should be 'version'");
  assert(typeof doc.version === "string" && doc.version.length > 0, "version should be a non-empty string");
  assert(typeof doc.name === "string" && doc.name.length > 0, "name should be a non-empty string");
}

function checkProfileValidation(mode: string) {
  return (doc: any) => {
    assert.equal(doc.command, "profilevalidation", "command should be 'profilevalidation'");
    assert.equal(doc.mode, mode, `mode should be '${mode}'`);
    assert.equal(doc.success, true, "success should be true");
  };
}

function checkInfo(doc: any) {
  assert.equal(doc.command, "info", "command should be 'info'");
  assert(doc.counts && typeof doc.counts === "object", "counts should be an object");

  for (const field of ["errors", "warnings", "recommendations", "total"]) {
    assert.isNumber(doc.counts[field], `counts.${field} should be a number`);
  }

  assert.equal(
    doc.counts.total,
    doc.counts.errors + doc.counts.warnings + doc.counts.recommendations,
    "counts.total should equal errors + warnings + recommendations"
  );
}

function checkValidate(expectErrors: boolean) {
  return (doc: any) => {
    assert.equal(doc.command, "validate", "command should be 'validate'");
    assert(Array.isArray(doc.projects) && doc.projects.length > 0, "projects should list the validated project");

    for (const project of doc.projects) {
      assert.isString(project.name, "each project should have a name");
      assert.isArray(project.items, "each project should list its items");
    }

    for (const field of ["errors", "warnings", "recommendations"]) {
      assert.isNumber(doc[field], `${field} should be a number`);
    }

    if (expectErrors) {
      assert.isAbove(doc.errors, 0, "the project with errors should report errors");
    } else {
      assert.equal(doc.errors, 0, "the project should have no errors");
    }
  };
}

interface IJsonCase {
  name: string;
  args: string[];
  /** Folder to run the CLI in, if not the current folder. */
  cwd?: string;
  /** A fresh profile for cases that accept the EULA, or extra settings for the launch recorder. */
  env?: () => NodeJS.ProcessEnv;
  nodeArgs?: string[];
  /** Exit codes are part of the contract, so each case expects an exact one. */
  exitCode: number;
  check: (doc: any) => void;
  /** Checks output that --json sends to stderr instead of stdout. */
  checkStderr?: (stderr: string) => void;
  /** Whether stdout must be larger than a pipe buffer. See pipeBufferBytes. */
  exceedsPipeBuffer?: boolean;
  /** The document's schemaVersion, if not "1.0.0". */
  schemaVersion?: string;
}

function deployRun(name: string, ...flags: string[]) {
  const cwd = path.join(resultsRoot, name);
  const output = path.join(cwd, "minecraft");
  const launchFile = path.join(cwd, "launches.jsonl");
  return {
    args: ["deploy", "folder", "--test-world", "--isolated", "-i", launchProject, "-o", output, ...flags],
    cwd,
    output,
    launchFile,
    env: () => ({ ...cliEnv({ dataDir: createTestDataDir(name) }), MCT_TEST_LAUNCH_FILE: launchFile }),
    nodeArgs: ["--require", launchRecorder],
  };
}

/** The recorder captures the real open package's platform-specific invocation. */
function checkLaunch(launchFile: string, launched: boolean) {
  if (!launched) {
    assert.isFalse(fs.existsSync(launchFile), "Nothing should have tried to launch an external process");
    return;
  }

  const launches: { command: string; args: string[] }[] = fs
    .readFileSync(launchFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.lengthOf(launches, 1, "The world should be launched exactly once");
  const { args } = launches[0];
  const target = args[args.length - 1];
  const uri = "minecraft://mode/?load=" + worldName;
  if (args.includes("-EncodedCommand")) {
    assert.equal(Buffer.from(target, "base64").toString("utf16le"), `Start "${uri}"`);
  } else {
    assert.equal(target, uri);
  }
}

function deployJsonCase(name: string, ...flags: string[]): IJsonCase {
  const run = deployRun(name, "--json", ...flags);
  const launched = flags.includes("--launch");
  return {
    ...run,
    name: ["deploy", "--test-world", "--json", ...flags].join(" "),
    exitCode: ErrorCodes.SUCCESS,
    check: (doc) => {
      assert.deepEqual(doc, {
        schemaVersion: "1.0.0",
        command: "deploy",
        project: "simple",
        mode: "testWorld",
        success: true,
        outputPath: run.output + path.sep,
        worldName,
      });
      const worldsFolder = path.join(run.output, "minecraftWorlds");
      const worlds = fs.readdirSync(worldsFolder);
      assert.lengthOf(worlds, 1);
      assert.isTrue(fs.existsSync(path.join(worldsFolder, worlds[0], "level.dat")));
      checkLaunch(run.launchFile, launched);
    },
    checkStderr: (stderr) => {
      if (launched && !flags.includes("--quiet")) {
        assert.include(stderr, launchNotice + "\n");
      } else {
        assert.notInclude(stderr, "Running minecraft://");
      }
    },
  };
}

/**
 * A pipe holds 64 KiB on macOS and Linux. The CLI must not exit until stdout has drained, or a
 * piped document that's larger than this gets cut off. The project with errors writes more than
 * this, and its cases check that it still does, so they keep covering that.
 */
const pipeBufferBytes = 64 * 1024;

/**
 * A run whose validation fails inside the real built TaskWorker, from one of the producer faults in
 * CliWorkerTestCases.ts. One run per output shape is enough here; branch-specific reporting of
 * normalized results is tested in ValidationWorkerResultReportingTest.
 */
function taskFaultCase(command: "validate" | "profileValidation", mode: string, json = true): IJsonCase {
  const failure = workerTaskFailures.find((fault) => fault.mode === mode && fault.producer);
  if (!failure) {
    throw new Error(`${mode} isn't a producer fault in CliWorkerTestCases.ts`);
  }
  const cwd = path.join(resultsRoot, `caught-task-${command}-${json ? "json" : "text"}-${failure.mode}`);
  return {
    name: `${command}${json ? " --json" : ""} --threads 1 caught task outcome (${failure.mode})`,
    cwd,
    args: [
      command,
      ...(json ? ["--json"] : []),
      "--isolated",
      "--threads",
      "1",
      "-i",
      simpleProject,
      "-o",
      path.join(cwd, "out"),
      ...(command === "profileValidation" ? ["--profile-mode", "cpu"] : ["--warn-only"]),
    ],
    env: () => ({ ...cliEnv(), MCT_TEST_WORKER_FAULT: failure.mode }),
    nodeArgs: ["--require", taskFaultInjector],
    exitCode: ErrorCodes.VALIDATION_INTERNALPROCESSINGERROR,
    check: (doc) => {
      if (command === "profileValidation") {
        assert.deepEqual(doc, {
          schemaVersion: "1.0.0",
          command: "profilevalidation",
          mode: "cpu",
          success: false,
          message: "Profiling failed. See stderr for details.",
        });
      } else {
        assert.deepEqual(doc, {
          schemaVersion: "1.0.0",
          command: "validate",
          projects: [],
          errors: 0,
          warnings: 0,
          recommendations: 0,
        });
      }
    },
    checkStderr: (stderr) => {
      assert.include(stderr, failure.error);
      const prefix =
        command === "profileValidation" ? "Validation failed during profiling: " : "Validation failed for ";
      assert.include(stderr, "Error: " + prefix);
      assert.notMatch(stderr, /\n\s+at /);
      assert.notMatch(stderr, /Profiling (?:complete|\(cpu\) complete)/);
      if (failure.mode.includes("-inner-") || failure.mode.includes("-outer-")) {
        assert.include(stderr, `Injected read reached: ${failure.mode}`);
      }
    },
  };
}

const cases: IJsonCase[] = [
  { name: "version --json", args: ["version", "--json"], exitCode: ErrorCodes.SUCCESS, check: checkVersion },
  // --debug is read before logging is set up, so this checks that its notice stays off stdout.
  {
    name: "--debug version --json",
    args: ["--debug", "version", "--json"],
    exitCode: ErrorCodes.SUCCESS,
    check: checkVersion,
  },
  {
    name: "eula --accept --json",
    args: ["eula", "--accept", "--json"],
    env: () => cliEnv({ dataDir: createTestDataDir("json-eula-accept") }),
    exitCode: ErrorCodes.SUCCESS,
    check: (doc) =>
      assert.deepEqual(doc, {
        schemaVersion: "1.0.0",
        command: "eula",
        accepted: true,
        acceptedViaEnvironment: false,
      }),
  },
  ...[[], ["--quiet"]].map(
    (flags): IJsonCase => ({
      name: ["eula", "--json", ...flags, "with environment consent"].join(" "),
      args: ["eula", "--json", ...flags],
      env: () => cliEnv({ dataDir: createTestDataDir("json-eula-environment"), acceptEula: true }),
      exitCode: ErrorCodes.SUCCESS,
      check: (doc) =>
        assert.deepEqual(doc, {
          schemaVersion: "1.0.0",
          command: "eula",
          accepted: true,
          acceptedViaEnvironment: true,
        }),
      checkStderr: (stderr) => {
        if (flags.includes("--quiet")) {
          assert.notInclude(stderr, "accepted via environment");
        } else {
          assert.include(stderr, "accepted via environment");
        }
      },
    })
  ),
  deployJsonCase("deployLaunch", "--launch"),
  deployJsonCase("deployLaunchQuiet", "--launch", "--quiet"),
  deployJsonCase("deployWithoutLaunch"),
  (() => {
    // A rejected launch still prints the deployment's own record, as before, and exits 1.
    const base = deployJsonCase("deployLaunchRejected", "--launch");
    return {
      ...base,
      name: base.name + " when launch rejects",
      env: () => ({ ...base.env!(), MCT_TEST_LAUNCH_ERROR: "true" }),
      exitCode: ErrorCodes.INIT_ERROR,
    };
  })(),
  {
    name: "info --json",
    args: ["info", "--json", "--isolated", "--quiet", "-i", simpleProject],
    exitCode: ErrorCodes.SUCCESS,
    check: checkInfo,
  },
  {
    name: "info --json --psw alpha",
    args: ["info", "--json", "--isolated", "--quiet", "-i", selectionProjects, "--psw", "alpha"],
    exitCode: ErrorCodes.SUCCESS,
    check: (doc) => {
      checkInfo(doc);
      assert.equal(doc.name, "alpha");
    },
  },
  {
    name: "info --json --single",
    args: ["info", "--json", "--isolated", "--quiet", "-i", selectionProjects, "--single"],
    exitCode: ErrorCodes.SUCCESS,
    check: (doc) => {
      checkInfo(doc);
      assert.equal(doc.name, "selection");
    },
  },
  {
    // Two projects print one envelope that lists each project's record, not a record per line.
    name: "info --json on two projects",
    args: ["info", "--json", "--isolated", "--quiet", "-i", selectionProjects],
    exitCode: ErrorCodes.SUCCESS,
    check: (doc) => {
      assert.deepInclude(doc, { command: "info", projectCount: 2, failed: 0 });
      assert.deepEqual(
        doc.results.map((record: any) => record.name),
        ["alpha", "beta"]
      );
      doc.results.forEach(checkInfo);
    },
  },
  {
    name: "upgrade --json --dry-run",
    args: [
      "upgrade",
      "--json",
      "--dry-run",
      "--quiet",
      "--to",
      COMMAND_CHANGES_REVIEWED_THROUGH,
      "-i",
      comprehensiveProject,
    ],
    exitCode: ErrorCodes.SUCCESS,
    check: (doc) => {
      assert.equal(doc.schemaVersion, "1.0.0");
      assert.equal(doc.command, "upgrade");
      assert.isTrue(doc.dryRun);
      assert.equal(doc.output, undefined, "a dry run has no output folder");
      assert.equal(doc.report.target.latestSource, "bundled", "a dry run doesn't use the network");
      assert.isAbove(doc.report.fileCount, 0);
      const path = "behavior_packs/comprehensive_bp/functions/complex_function.mcfunction";
      const lines = doc.report.findings
        .filter((f: { path: string }) => f.path === path)
        .map((f: { line?: number }) => f.line);
      assert.include(lines, 2, "function findings name the line, counting from 1");
    },
  },
  {
    name: "upgrade --list --json --offline",
    args: ["upgrade", "--list", "--json", "--offline", "--quiet"],
    exitCode: ErrorCodes.SUCCESS,
    check: (doc) => {
      assert.equal(doc.schemaVersion, "1.0.0");
      assert.equal(doc.command, "upgrade");
      assert.equal(doc.latestSource, "bundled");
      assert.deepEqual(
        doc.areas.map((area: { id: string }) => area.id),
        ["manifests", "scripts", "formatversions", "functions", "structures"]
      );
    },
  },
  {
    name: "deploy layout --json on a project whose scripts don't build",
    args: [
      "deploy",
      "layout",
      "--json",
      "-i",
      scriptBuildErrorProject,
      "-o",
      path.join(resultsRoot, "scriptBuildLayout"),
    ],
    exitCode: ErrorCodes.INIT_ERROR,
    check: checkScriptBuildFailure("deploy", "1.0.0"),
    checkStderr: (stderr) => assert.include(stderr, SCRIPT_BUILD_PROBLEM),
  },
  {
    name: "export world --json on a project whose scripts don't build",
    args: [
      "export",
      "world",
      "--json",
      "-i",
      scriptBuildErrorProject,
      "-o",
      path.join(resultsRoot, "scriptBuildWorld"),
    ],
    exitCode: ErrorCodes.VALIDATION_ERROR,
    schemaVersion: "2.0.0",
    check: checkScriptBuildFailure("export world", "2.0.0"),
  },
  {
    name: "validate --json",
    args: validateArgs(simpleProject, "simple"),
    exitCode: ErrorCodes.SUCCESS,
    check: checkValidate(false),
  },
  {
    name: "validate --json on a project with errors",
    args: validateArgs(projectWithErrors, "errors"),
    exitCode: ErrorCodes.VALIDATION_TESTFAIL,
    check: checkValidate(true),
    exceedsPipeBuffer: true,
  },
  {
    name: "validate --json --verbose --threads 2 on a project with errors",
    args: validateArgs(projectWithErrors, "errorsVerboseThreads", "--verbose", "--threads", "2"),
    exitCode: ErrorCodes.VALIDATION_TESTFAIL,
    check: checkValidate(true),
    exceedsPipeBuffer: true,
  },
  // A worker failure keeps each command's usual document; stderr and exit code 5 report it.
  taskFaultCase("validate", "producer-outer-type-error"),
  // The task fails while the CPU profiler runs in the worker.
  taskFaultCase("profileValidation", "producer-outer-type-error"),
  // The profiler runs in the validation worker and prints where it saved each profile.
  {
    name: "profileValidation --json --profile-mode cpu",
    ...profileRun("profileCpu", "--json", "--profile-mode", "cpu"),
    exitCode: ErrorCodes.SUCCESS,
    check: checkProfileValidation("cpu"),
    checkStderr: (stderr) => assertProfilerStatus(stderr, "CPU profile saved to "),
  },
  // The default memory mode also prints a summary, from separate write sites.
  {
    name: "profileValidation --json (default memory mode)",
    ...profileRun("profileMemory", "--json"),
    exitCode: ErrorCodes.SUCCESS,
    check: checkProfileValidation("memory"),
    checkStderr: assertMemoryProfileStatus,
  },
];

describe("cliJsonContract", () => {
  before(function () {
    this.timeout(60000);

    fs.rmSync(resultsRoot, { recursive: true, force: true });
    fs.cpSync(addonSource, projectWithErrors, {
      recursive: true,
      filter: (source) => {
        const topLevelName = path.relative(addonSource, source).split(path.sep)[0];
        return topLevelName !== "node_modules" && topLevelName !== "build";
      },
    });
    fs.cpSync(simpleProject, launchProject, { recursive: true });
    const scriptFiles = scriptProjectFiles("scriptBuildError", 4, {
      mainScript: 'import "./lib/greeting";\nconst x = 1 broken;\n',
    });
    for (const relativePath in scriptFiles) {
      const filePath = path.join(scriptBuildErrorProject, ...relativePath.split("/"));
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, scriptFiles[relativePath]);
    }
    for (const name of ["alpha", "beta"]) {
      fs.cpSync(simpleProject, path.join(selectionProjects, name), { recursive: true });
    }
  });

  for (const c of cases) {
    describe(c.name, () => {
      let run: ICliRun;

      before(async function () {
        this.timeout(60000);
        run = await runCli(c.args, c.cwd, c.env?.(), c.nodeArgs);
      });

      it(`should exit with code ${c.exitCode}`, () => {
        assert.equal(run.exitCode, c.exitCode, "stderr: " + run.stderr);
      });

      it("should write only one JSON document to stdout", () => {
        let doc: any;

        try {
          doc = JSON.parse(run.stdout);
        } catch (e) {
          assert.fail(`JSON.parse(stdout) failed (${e}). stdout starts with:\n${run.stdout.slice(0, 500)}`);
        }

        const schemaVersion = c.schemaVersion ?? "1.0.0";
        assert.equal(doc.schemaVersion, schemaVersion, `schemaVersion should be '${schemaVersion}'`);
        c.check(doc);
      });

      if (c.checkStderr) {
        it("should write its diagnostics to stderr", () => {
          c.checkStderr!(run.stderr);
        });
      }

      if (c.exceedsPipeBuffer) {
        it("should write more to stdout than a pipe buffer holds", () => {
          assert.isAbove(Buffer.byteLength(run.stdout), pipeBufferBytes);
        });
      }
    });
  }

  // The second run fails if it writes a report, so passing proves it used the first run's cached
  // result. ValidationWorkerResultReportingTest checks that --threads 3 reports a cached result the same way.
  it("validate --json preserves a cached worker result", async function () {
    this.timeout(60000);
    const args = validateArgs(simpleProject, "cached", "--threads", "1", "--quiet");
    const first = await runCli(args);
    const cached = await runCli(args, undefined, { ...cliEnv(), MCT_TEST_WORKER_FAULT: "producer-report-failure" }, [
      "--require",
      taskFaultInjector,
    ]);
    assert.equal(first.exitCode, ErrorCodes.SUCCESS, first.stderr);
    assert.equal(cached.exitCode, ErrorCodes.SUCCESS, cached.stderr);
    const firstDocument = JSON.parse(first.stdout);
    const cachedDocument = JSON.parse(cached.stdout);
    checkValidate(false)(firstDocument);
    checkValidate(false)(cachedDocument);
    assert.lengthOf(cachedDocument.projects, 1);
    assert.equal(firstDocument.projects[0].path, "/");
    // Cache hits return before project-folder hydration, so their existing JSON omits this path.
    assert.notProperty(cachedDocument.projects[0], "path");
    assert.equal(cachedDocument.projects[0].name, firstDocument.projects[0].name);
    assert.deepEqual(cachedDocument.projects[0].items, firstDocument.projects[0].items);
    for (const field of ["errors", "warnings", "recommendations"]) {
      assert.equal(cachedDocument[field], firstDocument[field]);
    }
  });

  // LocalToolsLaunchTest covers LocalTools.launchWorld's default launch logger, which other hosts use.
  const humanDeployment = deployRun("deployLaunchText", "--launch");
  for (const rejectsLaunch of [false, true]) {
    describe("deploy --test-world --launch without --json" + (rejectsLaunch ? " when launch rejects" : ""), () => {
      let run: ICliRun;

      before(async function () {
        this.timeout(60000);
        fs.rmSync(humanDeployment.launchFile, { force: true });
        run = await runNode([...humanDeployment.nodeArgs, cliPath, ...humanDeployment.args], humanDeployment.cwd, {
          ...humanDeployment.env(),
          MCT_TEST_LAUNCH_ERROR: rejectsLaunch ? "true" : undefined,
        });
      });

      it("keeps the launch notice on stdout and preserves the launch outcome", () => {
        assert.equal(run.exitCode, rejectsLaunch ? ErrorCodes.INIT_ERROR : ErrorCodes.SUCCESS, run.stderr);
        assert.include(run.stdout, launchNotice + "\n");
        assert.notInclude(run.stderr, "Running minecraft://");
        if (rejectsLaunch) {
          assert.include(run.stderr, "Error executing deploy: Test launch failure");
        }
        checkLaunch(humanDeployment.launchFile, true);
      });
    });
  }

  // A reader can stop before the document ends, as `mct validate --json | head -c 100` does. The
  // command still finishes and exits with its own code, without reporting an error writing stdout.
  describe("reader closes stdout early", () => {
    const earlyCases = [
      {
        name: "validate --json --warn-only on a project with errors",
        args: validateArgs(projectWithErrors, "earlyCloseWarnOnly", "--warn-only"),
        exitCode: ErrorCodes.SUCCESS,
      },
      {
        name: "validate --json on a project with errors",
        args: validateArgs(projectWithErrors, "earlyCloseErrors"),
        exitCode: ErrorCodes.VALIDATION_TESTFAIL,
      },
    ];

    for (const e of earlyCases) {
      describe(e.name, () => {
        let run: IEarlyCloseRun;

        before(async function () {
          this.timeout(60000);
          run = await runCliClosingStdoutEarly(e.args, 45000);
        });

        it(`should exit promptly with code ${e.exitCode}`, () => {
          assert.isFalse(run.timedOut, "The CLI should exit after its reader closes stdout");
          assert.equal(run.exitCode, e.exitCode, "stderr: " + run.stderr);
        });

        it("should not report an error writing to stdout", () => {
          assert.notMatch(run.stderr, /EPIPE|Uncaught exception/);
        });

        it("should start stdout with the JSON document", () => {
          assert.match(run.prefix, /^\{"schemaVersion":"1\.0\.0"/);
        });
      });
    }
  });

  // Without --json, profiler status is human-readable output, so it stays on stdout.
  describe("profileValidation without --json", () => {
    const humanCases = [
      {
        name: "--profile-mode cpu",
        folder: "profileCpuText",
        flags: ["--profile-mode", "cpu"],
        status: "CPU profile saved to ",
      },
      {
        name: "default memory mode",
        folder: "profileMemoryText",
        flags: [],
        status: "Heap sampling profile saved to ",
      },
    ];

    for (const h of humanCases) {
      describe(h.name, () => {
        let run: ICliRun;

        before(async function () {
          this.timeout(60000);
          const { args, cwd } = profileRun(h.folder, ...h.flags);
          run = await runCli(args, cwd);
        });

        it(`should exit with code ${ErrorCodes.SUCCESS}`, () => {
          assert.equal(run.exitCode, ErrorCodes.SUCCESS, "stderr: " + run.stderr);
        });

        it("should write profiler status to stdout, not stderr", () => {
          assertProfilerStatus(run.stdout, h.status);
          if (h.flags.length === 0) {
            assertMemoryProfileStatus(run.stdout);
          }
          assert.notInclude(run.stderr, h.status);
          assert.notInclude(run.stderr, "Memory profile summary");
        });
      });
    }

    // The only failure run without --json. The fault fails the final heap snapshot after profiling
    // ran, so the error has to reach stderr without a stack trace, and stdout must not announce a
    // finished profile.
    const failed = taskFaultCase("profileValidation", "producer-snapshot-failure", false);
    describe(failed.name, () => {
      let run: ICliRun;

      before(async function () {
        this.timeout(60000);
        run = await runCli(failed.args, failed.cwd, failed.env?.(), failed.nodeArgs);
      });

      it(`should exit with code ${failed.exitCode}`, () => {
        assert.equal(run.exitCode, failed.exitCode, "stderr: " + run.stderr);
      });

      it("should report the failure on stderr, without a stack trace", () => {
        failed.checkStderr!(run.stderr);
      });

      it("should not announce a finished profile", () => {
        assert.notMatch(run.stdout, /Profiling (?:complete|\(cpu\) complete)/);
      });
    });
  });
});
