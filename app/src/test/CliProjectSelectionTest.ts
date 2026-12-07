// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Selection layouts, parsing, and command mutations run in process over disposable content.
 * Four serial CLI runs cover argv forwarding, legacy output-folder discovery, error streams/exit codes,
 * and a real filtered add. Each has isolated input, saved projects, HOME, and cwd; teardown awaits child closure.
 * CliJsonContractTest retains info's matching --psw and --single JSON output contracts.
 */
import { expect } from "chai";
import { ChildProcess, spawn } from "child_process";
import { CommanderError, OptionValues } from "commander";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import JSZip from "jszip";
import ClUtils, { TaskType } from "../cli/ClUtils";
import { getAllCommands, registerAllCommands } from "../cli/commands/index";
import { addCommand } from "../cli/commands/project/AddCommand";
import { fixCommand } from "../cli/commands/project/FixCommand";
import { worldCommand } from "../cli/commands/world/WorldCommand";
import ProjectUtilities from "../app/ProjectUtilities";
import { createCliProgram } from "../cli/core/CliProgram";
import { CommandContextFactory, ICommandArgs, IRawOptions } from "../cli/core/CommandContextFactory";
import { parseCommandLine } from "../cli/core/CommandLineHelp";
import { CommandRegistry, commandRegistry } from "../cli/core/CommandRegistry";
import { ICommandContext } from "../cli/core/ICommandContext";
import { BufferedLogger } from "../cli/core/Logger";
import { INVALID_PROJECT_PREFIX_OPTION_MESSAGE, isValidProjectPrefixOption } from "../cli/core/ProjectPrefixOption";
import LocalEnvironment from "../local/LocalEnvironment";
import NodeStorage from "../local/NodeStorage";
import ZipStorage from "../storage/ZipStorage";
import { diffTrees, snapshotTree } from "./CliTranscriptHarness";
import { cliEnv, createTestDataDir, DATA_DIR_ENV, setEnvironmentVariable } from "./TestDataDir";
import TestPaths, { ITestEnvironment } from "./TestPaths";

const CLI_PATH = path.resolve(TestPaths.appRoot, "toolbuild/jsn/cli/index.mjs");
const SAMPLE_PROJECT = TestPaths.sampleContentPath("simple");
const SAVED_PROJECTS = ["multi", "alpha", "beta", "alpha.zip", "missing"];
// A run takes about a second. One that hangs is killed after this long, which fails only its own cases.
const RUN_TIMEOUT_MS = 30000;

/** A folder `multi` holding projects `alpha` and `beta`, plus saved projects whose names a fallback could pick. */
interface ISandbox {
  root: string;
  multi: string;
  alpha: string;
  output: string;
  missing: string;
  saved: string;
}

function createSandbox(root: string, saved: string): ISandbox {
  const sandbox: ISandbox = {
    root,
    multi: path.join(root, "multi"),
    alpha: path.join(root, "multi", "alpha"),
    output: path.join(root, "output"),
    missing: path.join(root, "missing"),
    saved,
  };

  for (const name of ["alpha", "beta"]) {
    fs.cpSync(SAMPLE_PROJECT, path.join(sandbox.multi, name), { recursive: true });
  }

  for (const name of SAVED_PROJECTS) {
    fs.cpSync(SAMPLE_PROJECT, path.join(saved, name), { recursive: true });
  }

  return sandbox;
}

/** The top-level folders under `root` that a run changed, sorted. */
function changedProjects(before: ReturnType<typeof snapshotTree>, root: string): string[] {
  return [...new Set(diffTrees(before, snapshotTree(root)).map((change) => change.path.split("/")[0]))].sort();
}

function noMatchMessage(prefix: string): string {
  return `No projects match '--psw ${prefix}'. Check the prefix or use -i <path> to select a different folder.`;
}

async function writePackage(filePath: string): Promise<void> {
  const zip = new JSZip();
  for (const [relativePath, entry] of snapshotTree(SAMPLE_PROJECT)) {
    if (!entry.isFolder) {
      zip.file(relativePath, fs.readFileSync(path.join(SAMPLE_PROJECT, relativePath)));
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, await zip.generateAsync({ type: "nodebuffer" }));
}

/**
 * Parses `mct <args>` in process with the real program (createCliProgram and parseCommandLine, as cli/index.ts
 * does), capturing Commander's output and exit code instead of exiting.
 */
function parseCli(args: string[]): {
  stdout: string;
  stderr: string;
  exitCode: number;
  options: OptionValues;
  taskType: TaskType;
} {
  const output = { stdout: "", stderr: "" };
  const registry = new CommandRegistry();
  registry.registerAll(getAllCommands());

  const program = createCliProgram({
    registry,
    includeDebugOptions: false,
    showAllCommands: false,
    prepare: (command) =>
      command.exitOverride().configureOutput({
        writeOut: (text) => (output.stdout += text),
        writeErr: (text) => (output.stderr += text),
        getOutHasColors: () => false,
        getErrHasColors: () => false,
      }),
  });

  let exitCode = 0;

  try {
    parseCommandLine(program, ["node", "mct", ...args]);
  } catch (e) {
    if (!(e instanceof CommanderError)) {
      throw e;
    }

    exitCode = e.exitCode;
  }

  return { ...output, exitCode, options: program.opts(), taskType: registry.getCapturedState().taskType };
}

/** The rejection's message, or undefined when the promise resolves. */
async function getRejection(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

interface ICliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

describe("built CLI project selection", function () {
  // Outlast the child timeout so a hung CLI fails its own case before teardown removes its folders.
  this.timeout(RUN_TIMEOUT_MS + 5000);

  let root: string | undefined;
  let sandbox: ISandbox;
  let child: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  let inputBefore: ReturnType<typeof snapshotTree>;
  let savedBefore: ReturnType<typeof snapshotTree>;

  before(() => {
    expect(fs.existsSync(CLI_PATH), "Build the CLI first: npm run jsncorebuild").to.equal(true);
  });

  beforeEach(() => {
    child = undefined;
    closed = undefined;
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mct-project-selection-")));
    sandbox = createSandbox(root, path.join(root, "profile", "cli", "projects"));
    for (const folder of ["work", "home"]) {
      fs.mkdirSync(path.join(root, folder));
    }
    // Stop cwd auto-discovery here rather than letting it reach the repository.
    fs.writeFileSync(path.join(root, "work", "package.json"), "{}");
    inputBefore = snapshotTree(sandbox.multi);
    savedBefore = snapshotTree(sandbox.saved);
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await closed;
    if (root) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  function runCli(args: string[], acceptEula = false): Promise<ICliResult> {
    const home = path.join(sandbox.root, "home");
    const proc = spawn(process.execPath, [CLI_PATH, "--offline", ...args], {
      cwd: path.join(sandbox.root, "work"),
      env: {
        ...cliEnv({ dataDir: path.join(sandbox.root, "profile"), acceptEula }),
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        MCT_NO_OPEN_BROWSER: "1",
        HTTP_PROXY: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "localhost,127.0.0.1",
        NODE_USE_ENV_PROXY: "1",
        NODE_NO_WARNINGS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    closed = new Promise((resolve) => proc.once("close", () => resolve()));

    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
      }, RUN_TIMEOUT_MS);

      proc.stdout.setEncoding("utf8");
      proc.stderr.setEncoding("utf8");
      proc.stdout.on("data", (chunk: string) => (stdout += chunk));
      proc.stderr.on("data", (chunk: string) => (stderr += chunk));
      proc.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      proc.on("close", (exitCode) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(new Error(`CLI timed out.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        } else {
          resolve({ exitCode, stdout, stderr });
        }
      });
    });
  }

  it("forwards --single and --psw, rejecting a child-name prefix with clean JSON stdout and no changes", async () => {
    // Dropping either option would select a project and turn this into a successful mutation.
    const result = await runCli([
      "fix",
      "randomizealluids",
      "-i",
      sandbox.multi,
      "--single",
      "--psw",
      "alpha",
      "-o",
      sandbox.output,
      "--json",
      "--quiet",
    ]);
    const output = JSON.stringify(result);
    expect(result.exitCode, output).to.equal(1);
    expect(result.stdout, output).to.equal("");
    expect(result.stderr, output).to.include(noMatchMessage("alpha"));
    expect(result.stderr, output).not.to.match(/^\s+at /m);
    expect(snapshotTree(sandbox.multi)).to.deep.equal(inputBefore);
    expect(snapshotTree(sandbox.saved)).to.deep.equal(savedBefore);
    expect(fs.existsSync(sandbox.output), "-o exists").to.equal(false);
  });

  it("doesn't create a new -o or use a saved project when the legacy scan finds no match without -i", async () => {
    const result = await runCli(["fix", "randomizealluids", "-o", sandbox.missing, "--psw", "zzz", "--json"]);
    const output = JSON.stringify(result);
    expect(result.exitCode, output).to.equal(1);
    expect(result.stdout, output).to.equal("");
    expect(result.stderr, output).to.include(noMatchMessage("zzz"));
    expect(fs.existsSync(sandbox.missing), "-o exists").to.equal(false);
    expect(snapshotTree(sandbox.saved)).to.deep.equal(savedBefore);
  });

  it("reports an unmatched prefix on stderr in human mode, with no second no-match message or project output", async () => {
    const result = await runCli(["info", "-i", sandbox.multi, "--psw", "zzz"]);
    const output = JSON.stringify(result);
    expect(result.exitCode, output).to.equal(1);
    expect(result.stderr, output).to.include(noMatchMessage("zzz"));
    expect(result.stdout, output).not.to.match(/No projects match|Project name:|Analyzing project/);
    expect(snapshotTree(sandbox.multi)).to.deep.equal(inputBefore);
    expect(snapshotTree(sandbox.saved)).to.deep.equal(savedBefore);
  });

  it("an add that fails on two projects prints one document that counts both failures", async () => {
    const result = await runCli(["add", "notatype", "-i", sandbox.multi, "--yes", "--json"], true);
    const output = JSON.stringify(result);

    expect(result.exitCode, output).to.equal(1);
    const document = JSON.parse(result.stdout);
    expect(document, output).to.deep.include({ schemaVersion: "1.0.0", command: "add", projectCount: 2, failed: 2 });
    expect(
      document.results.map((entry: { project: string; success: boolean }) => [entry.project, entry.success])
    ).to.have.deep.members([
      ["alpha", false],
      ["beta", false],
    ]);
    expect(snapshotTree(sandbox.multi)).to.deep.equal(inputBefore);
  });

  it("a real add changes only the matching project and prints exactly its JSON result", async () => {
    const result = await runCli(
      [
        "add",
        "loot_table",
        "selected_loot",
        "-i",
        sandbox.multi,
        "-o",
        sandbox.output,
        "--psw",
        "alpha",
        "--yes",
        "--json",
      ],
      true
    );
    const output = JSON.stringify(result);
    expect(result.exitCode, output).to.equal(0);
    expect(
      result.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line)),
      output
    ).to.deep.equal([
      { schemaVersion: "1.0.0", command: "add", success: true, added: "selected_loot", type: "loot_table" },
    ]);
    expect(changedProjects(inputBefore, sandbox.multi)).to.deep.equal(["alpha"]);
    expect(snapshotTree(path.join(sandbox.multi, "beta"))).to.deep.equal(snapshotTree(SAMPLE_PROJECT));
    expect(snapshotTree(sandbox.saved)).to.deep.equal(savedBefore);
  });
});

describe("parsing --psw and --single", () => {
  const parsed: { args: string[]; options: { projectStartsWith?: string; single?: boolean } }[] = [
    { args: ["info", "--psw", "alpha"], options: { projectStartsWith: "alpha" } },
    { args: ["info", "--project-starts-with=alpha"], options: { projectStartsWith: "alpha" } },
    // Case is kept here; CommandContextFactory ignores it when it compares names.
    { args: ["--psw", "ALP", "info"], options: { projectStartsWith: "ALP" } },
    { args: ["info", "--single", "--psw", "mu"], options: { projectStartsWith: "mu", single: true } },
  ];

  for (const { args, options } of parsed) {
    it(`reads ${JSON.stringify(args)}`, () => {
      const result = parseCli(args);

      expect(result.exitCode, result.stderr).to.equal(0);
      expect(result.taskType).to.equal(TaskType.info);
      expect(result.options.projectStartsWith).to.equal(options.projectStartsWith);
      expect(result.options.single).to.equal(options.single);
    });
  }

  it("keeps valid prefix bytes under both flag names", () => {
    expect(isValidProjectPrefixOption(undefined)).to.equal(true);

    for (const prefix of ["alpha", "ALP", " leading space", "-dash", "\u00e9"]) {
      for (const flag of ["--psw", "--project-starts-with"]) {
        const result = parseCli(["info", flag, prefix, "--single"]);

        expect(result.exitCode, result.stderr).to.equal(0);
        expect(result.options).to.include({ projectStartsWith: prefix, single: true });
        expect(isValidProjectPrefixOption(prefix)).to.equal(true);
      }
    }
  });

  const rejected: { args: string[]; names: RegExp }[] = [
    { args: ["--psw", ""], names: /--psw|--project-starts-with/ },
    { args: ["--project-starts-with", ""], names: /--psw|--project-starts-with/ },
    { args: ["--project-starts-with="], names: /--psw|--project-starts-with/ },
    { args: ["--psw"], names: /--psw|--project-starts-with/ },
    { args: ["--project-starts-with"], names: /--psw|--project-starts-with/ },
    // The input-file check comes first, so an empty --if isn't hidden by a valid selector.
    { args: ["--if", "", "--psw", "alpha"], names: /--if\/--input-file/ },
  ];

  for (const { args, names } of rejected) {
    it(`rejects ${JSON.stringify(args)} while parsing, before startup`, () => {
      const result = parseCli(["fix", "randomizealluids", "-i", "multi", "--json", ...args]);

      expect(result.exitCode, result.stderr).to.equal(1);
      expect(result.stdout).to.equal("");
      expect(result.stderr).to.match(names);
    });
  }
});

describe("project selection in the command context", function () {
  // Builds command contexts over real folders and packages in a temporary folder; no CLI process.
  this.timeout(10000);

  let env: ITestEnvironment;
  let tempRoot: string;
  let sandbox: ISandbox;
  let index = 0;
  let restore: () => void;

  before(async () => {
    // CommandContextFactory finds the command for a task type in the registry that the CLI fills at startup.
    if (commandRegistry.getAll().length === 0) {
      registerAllCommands();
    }

    env = await TestPaths.createTestEnvironment();
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mct-project-selection-context-")));
  });

  beforeEach(() => {
    const root = path.join(tempRoot, String(index++));
    const { creatorTools } = env;
    const projectsStorage = creatorTools.projectsStorage;
    const localFileExists = creatorTools.localFileExists;

    sandbox = createSandbox(root, path.join(root, "saved"));

    // Saved projects live in the sandbox, so a fallback to one would show up as a change or a wrong project.
    creatorTools.projectsStorage = new NodeStorage(sandbox.saved, "");
    // Match the local-file access callbacks installed by the CLI (ClUtils.getCreatorTools).
    creatorTools.localFileExists = ClUtils.localFileExists;
    restore = () => {
      creatorTools.projectsStorage = projectsStorage;
      creatorTools.localFileExists = localFileExists;
    };
  });

  afterEach(() => restore());

  after(() => {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  function createContext(
    taskType: TaskType,
    options: IRawOptions,
    args?: ICommandArgs,
    localEnv: LocalEnvironment = env.localEnv
  ): Promise<ICommandContext> {
    return CommandContextFactory.create(env.creatorTools, localEnv, taskType, { quiet: true, ...options }, args);
  }

  /** The names of the projects a context for `info` selects, or the error it fails with. */
  async function select(options: IRawOptions): Promise<string[] | string> {
    try {
      const context = await createContext(TaskType.info, options);

      return context.projects.map((project) => project.name);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  describe("which projects CommandContextFactory selects", () => {
    const selections: { name: string; options: (s: ISandbox) => IRawOptions; projects: string[] }[] = [
      { name: "no selector", options: (s) => ({ inputFolder: s.multi }), projects: ["alpha", "beta"] },
      { name: "a prefix", options: (s) => ({ inputFolder: s.multi, projectStartsWith: "alpha" }), projects: ["alpha"] },
      {
        name: "a prefix in another case",
        options: (s) => ({ inputFolder: s.multi, projectStartsWith: "ALP" }),
        projects: ["alpha"],
      },
      { name: "--single", options: (s) => ({ inputFolder: s.multi, single: true }), projects: ["multi"] },
      {
        name: "--single and a prefix of the folder's name",
        options: (s) => ({ inputFolder: s.multi, single: true, projectStartsWith: "mu" }),
        projects: ["multi"],
      },
      {
        name: "a project folder given with a trailing separator",
        options: (s) => ({ inputFolder: s.alpha + path.sep, projectStartsWith: "alpha" }),
        projects: ["alpha"],
      },
      {
        name: "--single and a folder given with a trailing separator",
        options: (s) => ({ inputFolder: s.multi + path.sep, single: true, projectStartsWith: "multi" }),
        projects: ["multi"],
      },
    ];

    for (const { name, options, projects } of selections) {
      it(`selects ${JSON.stringify(projects)} with ${name}, and changes nothing`, async () => {
        const before = snapshotTree(sandbox.root);

        expect(await select(options(sandbox))).to.deep.equal(projects);
        expect(diffTrees(before, snapshotTree(sandbox.root))).to.deep.equal([]);
      });
    }

    for (const multiLevel of [false, true]) {
      it(`filters ${multiLevel ? "multi-level" : "direct"} packages by full filename, never falling back to the folder`, async () => {
        const packages = path.join(sandbox.root, "packages");

        await writePackage(path.join(packages, ...(multiLevel ? ["first"] : []), "alpha-release.zip"));
        await writePackage(path.join(packages, ...(multiLevel ? ["second"] : []), "beta.zip"));
        const before = snapshotTree(sandbox.root);

        expect(await select({ inputFolder: packages })).to.deep.equal(["alpha-release.zip", "beta.zip"]);

        for (const prefix of ["alpha-release", "alpha-release.zip"]) {
          expect(await select({ inputFolder: packages, projectStartsWith: prefix }), prefix).to.deep.equal([
            "alpha-release.zip",
          ]);
        }

        for (const prefix of ["zzz", "packages"]) {
          expect(await select({ inputFolder: packages, projectStartsWith: prefix }), prefix).to.equal(
            noMatchMessage(prefix)
          );
        }

        expect(diffTrees(before, snapshotTree(sandbox.root))).to.deep.equal([]);
      });
    }

    const explicitPackages: { name: string; options: IRawOptions; projects?: string[] }[] = [
      { name: "a prefix of its filename", options: { projectStartsWith: "alp" }, projects: ["alpha.zip"] },
      { name: "its full filename", options: { projectStartsWith: "alpha.zip" }, projects: ["alpha.zip"] },
      { name: "--single", options: { single: true }, projects: ["alpha.zip"] },
      {
        name: "--single and its full filename",
        options: { single: true, projectStartsWith: "alpha.zip" },
        projects: ["alpha.zip"],
      },
      { name: "an unmatched prefix", options: { projectStartsWith: "zzz" } },
      { name: "its pack's display title", options: { projectStartsWith: "Starter Hello World Tests" } },
    ];

    for (const { name, options, projects } of explicitPackages) {
      it(`${projects ? "selects" : "rejects"} an --if package with ${name}, never the saved project with its name`, async () => {
        const inputFile = path.join(sandbox.root, "alpha.zip");

        await writePackage(inputFile);
        const before = snapshotTree(sandbox.root);

        if (projects) {
          const context = await createContext(TaskType.info, { inputFile, ...options });
          const folder = await context.projects[0].ensureProjectFolder();

          expect(context.projects.map((project) => project.name)).to.deep.equal(projects);
          expect(folder.storage, "the project's storage").to.be.instanceOf(ZipStorage);
        } else {
          expect(await getRejection(createContext(TaskType.info, { inputFile, ...options }))).to.equal(
            noMatchMessage(options.projectStartsWith as string)
          );
        }

        expect(diffTrees(before, snapshotTree(sandbox.root))).to.deep.equal([]);
      });
    }

    for (const { name, prepare, error } of [
      { name: "a missing", prepare: () => {}, error: "Could not find input package" },
      {
        name: "an unreadable",
        prepare: (file: string) => fs.writeFileSync(file, "not a package"),
        error: "Can't open package",
      },
    ]) {
      it(`still rejects ${name} --if package when a selector would match it`, async () => {
        const inputFile = path.join(sandbox.root, "alpha.zip");

        prepare(inputFile);
        const before = snapshotTree(sandbox.root);
        const rejection = await getRejection(
          createContext(TaskType.fix, { inputFile, projectStartsWith: "alpha", dryRun: true, json: true })
        );

        expect(rejection, "the context should be rejected").to.be.a("string");
        expect(rejection).to.include(error);
        expect(diffTrees(before, snapshotTree(sandbox.root))).to.deep.equal([]);
      });
    }

    it("rejects invalid raw prefixes before direct callers select any folder", async () => {
      const before = snapshotTree(sandbox.root);

      for (const projectStartsWith of ["", true, false, null, 0, [], {}]) {
        const rejection = await getRejection(
          createContext(TaskType.fix, {
            inputFolder: path.join(sandbox.root, "missing-input"),
            outputFolder: path.join(sandbox.root, "missing-output"),
            projectStartsWith,
          })
        );

        expect(rejection, JSON.stringify(projectStartsWith)).to.equal(INVALID_PROJECT_PREFIX_OPTION_MESSAGE);
      }

      expect(diffTrees(before, snapshotTree(sandbox.root))).to.deep.equal([]);
    });
  });

  describe("an unmatched prefix", () => {
    const noMatches: { name: string; taskType: TaskType; options: (s: ISandbox) => IRawOptions; prefix: string }[] = [
      { name: "info", taskType: TaskType.info, options: (s) => ({ inputFolder: s.multi }), prefix: "zzz" },
      { name: "fix", taskType: TaskType.fix, options: (s) => ({ inputFolder: s.multi }), prefix: "zzz" },
      {
        name: "fix with --dry-run",
        taskType: TaskType.fix,
        options: (s) => ({ inputFolder: s.multi, dryRun: true }),
        prefix: "zzz",
      },
      { name: "add", taskType: TaskType.add, options: (s) => ({ inputFolder: s.multi, yes: true }), prefix: "zzz" },
      {
        name: "world, which writes to -o",
        taskType: TaskType.world,
        options: (s) => ({ inputFolder: s.multi, betaApis: true }),
        prefix: "zzz",
      },
      {
        name: "a prefix that matches only the folder holding the projects",
        taskType: TaskType.info,
        options: (s) => ({ inputFolder: s.multi }),
        prefix: "multi",
      },
      { name: "a single project", taskType: TaskType.info, options: (s) => ({ inputFolder: s.alpha }), prefix: "zzz" },
      {
        name: "--single and a prefix of a project inside the folder",
        taskType: TaskType.fix,
        options: (s) => ({ inputFolder: s.multi, single: true }),
        prefix: "alpha",
      },
      {
        name: "fix without -i, whose project is a new -o",
        taskType: TaskType.fix,
        options: (s) => ({ outputFolder: s.missing }),
        prefix: "zzz",
      },
      {
        name: "fix without -i, whose project is a new -o, with --dry-run",
        taskType: TaskType.fix,
        options: (s) => ({ outputFolder: s.missing, dryRun: true }),
        prefix: "zzz",
      },
    ];

    for (const { name, taskType, options, prefix } of noMatches) {
      it(`fails for ${name}, without creating -o or changing any project`, async () => {
        const before = snapshotTree(sandbox.root);
        const rejection = await getRejection(
          createContext(taskType, { outputFolder: sandbox.output, ...options(sandbox), projectStartsWith: prefix })
        );

        expect(rejection).to.equal(noMatchMessage(prefix));
        expect(fs.existsSync(sandbox.output), "-o exists").to.equal(false);
        expect(fs.existsSync(sandbox.missing), "the new -o exists").to.equal(false);
        expect(diffTrees(before, snapshotTree(sandbox.root))).to.deep.equal([]);
      });
    }
  });

  describe("commands, given a selector", () => {
    /** Runs `command` on `context` with output captured, returning the JSON documents it printed. */
    async function execute(
      command: { execute(context: ICommandContext): Promise<void> },
      context: ICommandContext
    ): Promise<{ log: BufferedLogger; documents: unknown[] }> {
      const log = new BufferedLogger();

      await command.execute({ ...context, log });

      const documents = log.messages.filter(({ level }) => level === "data").map(({ message }) => JSON.parse(message));

      return { log, documents };
    }

    it("fix on two projects still reports what was done when the second throws, without a count for it", async () => {
      const context = await createContext(
        TaskType.fix,
        { inputFolder: sandbox.multi, outputFolder: sandbox.output, json: true },
        { subCommand: "randomizealluids" }
      );
      const randomizeAllUids = ProjectUtilities.randomizeAllUids;
      ProjectUtilities.randomizeAllUids = async (project) => {
        if (project.name === "beta") {
          throw new Error("disk full");
        }
        return randomizeAllUids(project);
      };
      const log = new BufferedLogger();
      let thrown: unknown;
      try {
        await fixCommand.execute({ ...context, log });
      } catch (error) {
        thrown = error;
      } finally {
        ProjectUtilities.randomizeAllUids = randomizeAllUids;
      }

      expect((thrown as Error).message).to.equal("disk full");
      const documents = log.messages.filter(({ level }) => level === "data").map(({ message }) => JSON.parse(message));
      expect(documents).to.deep.equal([
        {
          schemaVersion: "1.0.0",
          command: "fix",
          projectCount: 2,
          fixes: [
            { project: "alpha", fix: "randomizealluids", updatedCount: 1 },
            { project: "beta", fix: "randomizealluids", error: "disk full" },
          ],
        },
      ]);
    });

    for (const filtered of [false, true]) {
      it(`fix changes ${filtered ? "only the matching project" : "every project without a selector"}`, async () => {
        const before = snapshotTree(sandbox.multi);
        const savedBefore = snapshotTree(sandbox.saved);
        const projects = filtered ? ["alpha"] : ["alpha", "beta"];
        const context = await createContext(
          TaskType.fix,
          {
            inputFolder: sandbox.multi,
            outputFolder: sandbox.output,
            json: true,
            projectStartsWith: filtered ? "alpha" : undefined,
          },
          { subCommand: "randomizealluids" }
        );
        const { documents } = await execute(fixCommand, context);

        expect(context.exitCode).to.equal(0);
        expect(documents).to.deep.equal([
          {
            schemaVersion: "1.0.0",
            command: "fix",
            projectCount: projects.length,
            fixes: projects.map((project) => ({ project, fix: "randomizealluids", updatedCount: 1 })),
          },
        ]);
        expect(changedProjects(before, sandbox.multi)).to.deep.equal(projects);
        expect(diffTrees(savedBefore, snapshotTree(sandbox.saved))).to.deep.equal([]);
      });

      it(`world set changes ${filtered ? "only the matching project" : "every project without a selector"}`, async () => {
        const before = snapshotTree(sandbox.multi);
        const savedBefore = snapshotTree(sandbox.saved);
        const projects = filtered ? ["alpha"] : ["alpha", "beta"];
        const context = await createContext(
          TaskType.world,
          {
            inputFolder: sandbox.multi,
            outputFolder: sandbox.output,
            betaApis: true,
            json: true,
            projectStartsWith: filtered ? "alpha" : undefined,
          },
          { mode: "set" }
        );
        const { documents } = await execute(worldCommand, context);

        // One world prints its record; two print one envelope that lists them.
        expect(context.exitCode).to.equal(0);
        expect(documents).to.have.length(1);
        const worlds = projects.length > 1 ? (documents[0] as any).results : documents;
        if (projects.length > 1) {
          expect(documents[0]).to.include({ schemaVersion: "1.0.0", command: "world", projectCount: 2, failed: 0 });
        }
        expect(worlds).to.have.length(projects.length);
        for (const world of worlds) {
          expect(world).to.include({ schemaVersion: "1.0.0", command: "world" });
        }

        expect(changedProjects(before, sandbox.multi)).to.deep.equal(projects);
        expect(diffTrees(savedBefore, snapshotTree(sandbox.saved))).to.deep.equal([]);
      });
    }

    for (const { name, options, projects } of [
      { name: "no selector", options: {}, projects: ["alpha", "beta"] },
      { name: "--psw alpha", options: { projectStartsWith: "alpha" }, projects: ["alpha"] },
      { name: "--single", options: { single: true }, projects: ["multi"] },
    ]) {
      it(`fix --dry-run previews exactly the selected projects with ${name}`, async () => {
        const before = snapshotTree(sandbox.root);
        const context = await createContext(
          TaskType.fix,
          { inputFolder: sandbox.multi, outputFolder: sandbox.output, dryRun: true, ...options },
          { subCommand: "randomizealluids" }
        );
        const { log } = await execute(fixCommand, context);
        const prefix = "Dry run: would apply fix 'randomizealluids' to project: ";
        const previewed = log.messages
          .filter(({ message }) => message.startsWith(prefix))
          .map(({ message }) => message.substring(prefix.length))
          .sort();

        expect(previewed).to.deep.equal(projects);
        expect(diffTrees(before, snapshotTree(sandbox.root))).to.deep.equal([]);
      });
    }

    for (const dryRun of [false, true]) {
      it(`fix without -i binds a matching new -o to its path, ${dryRun ? "without creating it under --dry-run" : "and creates it"}`, async () => {
        const savedBefore = snapshotTree(sandbox.saved);
        const context = await createContext(
          TaskType.fix,
          { outputFolder: sandbox.missing, projectStartsWith: "miss", json: true, dryRun },
          { subCommand: "randomizealluids" }
        );
        const folder = await context.projects[0].ensureProjectFolder();
        const { documents } = await execute(fixCommand, context);

        expect(context.projects.map((project) => project.name)).to.deep.equal(["missing"]);
        expect(path.resolve(folder.fullPath)).to.equal(sandbox.missing);
        expect(documents).to.deep.equal([
          {
            schemaVersion: "1.0.0",
            command: "fix",
            projectCount: 1,
            fixes: dryRun ? [] : [{ project: "missing", fix: "randomizealluids", updatedCount: 1 }],
          },
        ]);
        expect(fs.existsSync(sandbox.missing), "-o exists").to.equal(!dryRun);
        expect(snapshotTree(sandbox.missing)).to.deep.equal(new Map());
        expect(diffTrees(savedBefore, snapshotTree(sandbox.saved))).to.deep.equal([]);
      });
    }

    it("add refuses to run without the EULA, even when a selector matches and --yes is set", async () => {
      // A new data folder, so no EULA acceptance saved by an earlier test applies. LocalEnvironment reads the
      // folder's path when it's created.
      const previousDataDir = process.env[DATA_DIR_ENV];
      let localEnv: LocalEnvironment;

      setEnvironmentVariable(process.env, DATA_DIR_ENV, createTestDataDir("selection-eula"));

      try {
        localEnv = new LocalEnvironment(false);
      } finally {
        setEnvironmentVariable(process.env, DATA_DIR_ENV, previousDataDir);
      }

      const before = snapshotTree(sandbox.root);
      const context = await createContext(
        TaskType.add,
        { inputFolder: sandbox.multi, outputFolder: sandbox.output, projectStartsWith: "alpha", yes: true, json: true },
        { type: "loot_table", newName: "selected_loot" },
        localEnv
      );

      expect(context.projects.map((project) => project.name)).to.deep.equal(["alpha"]);

      const { log, documents } = await execute(addCommand, context);

      expect(context.exitCode).to.equal(1);
      expect(log.getErrors().join("\n")).to.include("EULA not accepted");
      expect(documents).to.deep.equal([]);
      expect(diffTrees(before, snapshotTree(sandbox.root))).to.deep.equal([]);
    });
  });
});
