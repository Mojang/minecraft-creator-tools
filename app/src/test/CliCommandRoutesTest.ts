// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Commands in the render and export groups parse, guard, and run through their group paths
 * (`mct render model`). The one-word names those commands had before the groups existed
 * (DEPRECATED_COMMAND_NAMES) still run them, unlisted, with a deprecation warning on stderr; the exportaddon
 * transcript (CliTranscriptTest) runs one with the built CLI. The subprocess cases exercise the built
 * entry point with closed stdin, isolated profiles and real exports;
 * renderer artifacts and the browser-ready stream handshake live in CliRenderGpuSmokeTest.
 */
import { expect } from "chai";
import { CommanderError } from "commander";
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import JSZip from "jszip";
import { TaskType } from "../cli/ClUtils";
import { getAllCommands } from "../cli/commands";
import {
  CommandRegistry,
  DEPRECATED_COMMAND_NAMES,
  formatDeprecatedCommandWarning,
  getCommandPath,
} from "../cli/core/CommandRegistry";
import { createCliProgram } from "../cli/core/CliProgram";
import { parseCommandLine } from "../cli/core/CommandLineHelp";
import { isDryRunSupported } from "../cli/core/DryRunGuard";
import { getRenderGpuOptions } from "../cli/commands/render/RenderGpuOptions";
import { buildCliEnvironment, copyFixture, diffTrees, snapshotTree } from "./CliTranscriptHarness";
import { cliEnv, createTestDataDir } from "./TestDataDir";
import TestPaths from "./TestPaths";

const commands = getAllCommands().filter((command) => getCommandPath(command.metadata.name).length > 1);

/** Every way to ask for help with the group commands and their groups. */
const helpCases = [
  ["--help"],
  ["--all-commands"],
  ["render", "--help"],
  ["export", "--help"],
  ["help", "render"],
  ["help", "export"],
  ...commands.flatMap(({ metadata }) => [
    [...getCommandPath(metadata.name), "--help"],
    ["help", ...getCommandPath(metadata.name)],
  ]),
];

/** Command lines that parsing rejects, so the CLI exits 1 before it starts anything. */
const rejectedCases = [
  ["render"],
  ["export"],
  ["--json", "-o", "must not exist", "render"],
  ["render", "modle", "--width", "32"],
  ["help", "render", "modle"],
  ["export", "adddon", "--format", "mcaddon"],
  ["render", "model"],
  ["render", "model", "--no-such-option"],
  ["render", "model", "x", "--dry-run"],
  ["export", "world", "--dry-run"],
  ["render", "--", "--json"],
  ["render", "mo\u001b[31mdel"],
  ["render", "vanilla", "blo\rck", "stone"],
  ["--if", "", "export", "addon"],
  ["render", "model", "x", "--psw", ""],
];

function expectRejectionText(args: string[], stderr: string) {
  expect(stderr).not.to.match(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  if (args.includes("modle")) {
    expect(stderr).to.include('unknown command "modle" for "mct render"');
    expect(stderr).to.include("Did you mean this?\n  model");
    expect(stderr).to.include("Run `mct help render`");
  }
}

function parse(args: string[]) {
  const registry = new CommandRegistry();
  registry.registerAll(getAllCommands());
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  const program = createCliProgram({
    registry,
    includeDebugOptions: false,
    showAllCommands: args.includes("--all-commands"),
    prepare: (command) =>
      command.exitOverride().configureOutput({
        writeOut: (text) => {
          stdout += text;
        },
        writeErr: (text) => {
          stderr += text;
        },
        getOutHasColors: () => false,
        getErrHasColors: () => false,
      }),
  });
  try {
    parseCommandLine(program, ["node", "mct", ...args]);
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    exitCode = error.exitCode;
  }
  return { registry, program, stdout, stderr, exitCode, state: registry.getCapturedState() };
}

function requiredArgs(command: (typeof commands)[number]): string[] {
  return (command.metadata.arguments ?? [])
    .filter((argument) => argument.required)
    .map((argument) => argument.choices?.[0] ?? "file with spaces");
}

function expectOutputDestination(actual: string, expected: string, pathApi: Pick<typeof path, "resolve"> = path) {
  // Export results can retain mixed separators on Windows. Resolve only the destination
  // assertion; raw outputPath and stdout parity between routes are checked separately.
  expect(pathApi.resolve(actual)).to.equal(pathApi.resolve(expected));
}

describe("Export destination assertions", () => {
  for (const work of [String.raw`D:\runner\work`, String.raw`\\server\share\work`]) {
    it(`accepts mixed Win32 separators without equating raw output strings: ${work}`, () => {
      const actual = work + String.raw`\packages/Demo Pack.mcpack`;
      const expected = path.win32.join(work, "packages/Demo Pack.mcpack");
      expect(actual).not.to.equal(expected);
      expectOutputDestination(actual, expected, path.win32);
    });
  }

  for (const destination of ["different/Demo Pack.mcpack", "packages/Different Pack.mcpack"]) {
    it(`still rejects a different Win32 destination: ${destination}`, () => {
      const actual = String.raw`D:\runner\work\packages/Demo Pack.mcpack`;
      const expected = path.win32.join(String.raw`D:\runner\work`, destination);
      expect(() => expectOutputDestination(actual, expected, path.win32)).to.throw();
    });
  }
});

describe("Task command routes", () => {
  it("registers the six group commands by their full names, without duplicate implementations", () => {
    const { registry } = parse(["version"]);
    expect(commands.map(({ metadata }) => metadata.name).sort()).to.deep.equal([
      "export addon",
      "export world",
      "render batch",
      "render model",
      "render skin",
      "render skinpack",
      "render structure",
      "render vanilla",
    ]);
    expect(registry.getAll()).to.have.length(getAllCommands().length);
    for (const command of commands) {
      expect(registry.get(command.metadata.name)).to.equal(command);
      expect(registry.getByTaskType(command.metadata.taskType)).to.equal(command);
      expect(command.metadata.aliases ?? []).to.deep.equal([]);
    }
  });

  it("rejects duplicate and deprecated names and names outside a known group, and keeps a group command's alias in it", () => {
    const registry = new CommandRegistry();
    registry.register(commands[0]);
    const withName = (name: string, aliases?: string[]) => ({
      metadata: { ...commands[1].metadata, name, aliases },
      configure: () => {},
      execute: async () => {},
    });
    expect(() => registry.register(withName(commands[0].metadata.name))).to.throw("already registered");
    expect(() => registry.register(withName("rendermodel"))).to.throw("deprecated command name");
    expect(() => registry.register(withName("draw model"))).to.throw("COMMAND_GROUPS");
    expect(() => registry.register(withName("render model preview"))).to.throw("COMMAND_GROUPS");
    const aliased = withName("render sample", ["s"]);
    registry.register(aliased);
    expect([registry.get("render s"), registry.has("s")]).to.deep.equal([aliased, false]);
  });

  it("lists only task leaves, without a second implicit Commander help command", () => {
    for (const [group, names] of [
      ["render", ["model", "batch", "skin", "skinpack", "vanilla", "structure"]],
      ["export", ["addon", "world"]],
    ] as const) {
      const help = parse([group, "--help"]).stdout;
      const section = help.split("AVAILABLE COMMANDS\n")[1].split("\n\n")[0];
      expect([...section.matchAll(/^  (\w+):/gm)].map((match) => match[1])).to.deep.equal(names);
    }
  });

  it("lists the groups in root help, with or without --all-commands", () => {
    for (const args of [["--help"], ["--all-commands"]]) {
      const help = parse(args).stdout;
      for (const name of ["render", "export", "buildstructure"]) expect(help).to.include(`  ${name}:`);
      expect(help).not.to.match(/compatibility command/i);
    }
  });

  it("runs each deprecated one-word name exactly as its group command, without listing it", () => {
    const listed = parse(["--help"]).stdout + parse(["--all-commands"]).stdout;
    for (const [name, route] of Object.entries(DEPRECATED_COMMAND_NAMES)) {
      const command = commands.find(({ metadata }) => metadata.name === route)!;
      const args = [...requiredArgs(command), "--json", "-q"];
      const warning = formatDeprecatedCommandWarning(name) + "\n";
      const expected = parse(["--offline", ...getCommandPath(route), ...args]);
      const result = parse(["--offline", name, ...args]);
      expect(result.exitCode, result.stderr).to.equal(0);
      expect(result.stdout, name).to.equal(expected.stdout);
      expect(result.stderr, name).to.equal(warning);
      expect(result.state).to.deep.equal(expected.state);
      expect(result.program.opts()).to.deep.equal(expected.program.opts());
      const leaf = result.program.commands.find((candidate) => candidate.name() === name)!;
      expect(result.registry.getForCommand(leaf), name).to.equal(command);
      expect(parse([name, ...args, "--dry-run"]).exitCode, name).to.equal(isDryRunSupported(route) ? 0 : 1);
      expect(listed, name).not.to.match(new RegExp(`^ {2}${name}:`, "m"));
    }
  });

  it("warns for a deprecated name on help and usage errors too, and shows its group command's help", () => {
    const help = parse(["rm", "--help"]);
    expect(help.stderr).to.equal(formatDeprecatedCommandWarning("rm") + "\n");
    expect(help.stdout).to.equal(parse(["render", "model", "--help"]).stdout);
    const helpCommand = parse(["help", "rm"]);
    expect(helpCommand.stdout).to.equal(help.stdout);
    expect(helpCommand.stderr).to.equal(help.stderr);

    const usageError = parse(["rendermodel", "--no-such-flag"]);
    expect(usageError.exitCode).to.equal(1);
    expect(usageError.stderr).to.match(/^Warning: `mct rendermodel` is deprecated/);
    expect(usageError.stderr).to.include("Run `mct help render model` for more information.");
  });

  for (const command of commands) {
    const { metadata } = command;
    const route = getCommandPath(metadata.name);
    const positional = requiredArgs(command);
    it(`${metadata.name} captures its arguments and options through the group`, () => {
      const result = parse([...route, ...positional]);
      expect(result.exitCode, result.stderr).to.equal(0);
      expect(result.state.taskType).to.equal(metadata.taskType);
      (metadata.arguments ?? [])
        .filter((argument) => argument.required)
        .forEach((argument, index) => expect(result.state.args[argument.contextField!]).to.equal(positional[index]));
      const group = result.program.commands.find((candidate) => candidate.name() === route[0])!;
      const leaf = group.commands.find((candidate) => candidate.name() === route[1])!;
      expect(result.registry.getForCommand(leaf)).to.equal(command);
      expect(result.registry.getHelpMetadata(leaf)?.globalOptionGroups).to.deep.equal(metadata.globalOptionGroups);
    });

    it(`${metadata.name} keeps global options before, between and after the route`, () => {
      const globals = ["--json", "--offline", "-q", "-i", "render", "-o", "export", "--psw", "Demo"];
      const expected = parse([...globals, ...route, ...positional]);
      expect(expected.exitCode, expected.stderr).to.equal(0);
      expect(expected.state.taskType).to.equal(metadata.taskType);
      expect(expected.program.opts()).to.include({ json: true, inputFolder: "render", outputFolder: "export" });
      for (const args of [
        [route[0], ...globals, route[1], ...positional],
        [...route, ...globals, ...positional],
        [...route, ...positional, ...globals],
      ]) {
        const result = parse(args);
        expect(result.exitCode, result.stderr).to.equal(0);
        expect(result.state).to.deep.equal(expected.state);
        expect(result.program.opts()).to.deep.equal(expected.program.opts());
      }
    });

    it(`${metadata.name} preserves its dry-run policy and contextual help`, () => {
      const result = parse([...route, ...positional, "--dry-run"]);
      const supported = isDryRunSupported(metadata.name);
      expect(result.exitCode).to.equal(supported ? 0 : 1);
      expect(result.state.taskType).to.equal(supported ? metadata.taskType : TaskType.noCommand);
      if (!supported)
        expect(result.stderr).to.equal(
          `error: \`mct ${route.join(" ")}\` doesn't support --dry-run yet, so nothing was changed.\n`
        );
      const help = parse([...route, "--help"]);
      expect(help.stdout).to.equal(parse(["help", ...route]).stdout);
      expect(help.stdout.includes("--dry-run")).to.equal(supported);
      expect(help.stdout).to.include(`mct ${route.join(" ")}`);
    });
  }

  for (const name of ["model", "batch"]) {
    it(`render ${name} captures leaf options without losing negated flags or values`, () => {
      const local = [
        "--port",
        "6789",
        "--port-start",
        "6500",
        "--port-end",
        "6599",
        "--width",
        "320",
        "--height",
        "240",
        "--render-wait-ms",
        "50",
        "--canvas-timeout-ms",
        "1234",
      ];
      // The last of --gpu and --no-gpu wins; CliGpuRenderingTest covers every combination for each command.
      for (const [flags, useHardwareGpu] of [
        [["--gpu", "--no-gpu"], false],
        [["--no-gpu", "--gpu"], true],
      ] as const) {
        const result = parse([
          "--offline",
          "render",
          name,
          "input.json",
          ...local,
          "--vanilla",
          "--no-vanilla",
          ...flags,
        ]);
        expect(result.exitCode, result.stderr).to.equal(0);
        expect(result.state.taskType).to.equal(name === "model" ? TaskType.renderModel : TaskType.renderBatch);
        expect(result.state.commandOptions).to.include({
          port: "6789",
          width: "320",
          height: "240",
          renderWaitMs: "50",
          canvasTimeoutMs: "1234",
          vanilla: false,
        });
        expect(getRenderGpuOptions(result.state.commandOptions)).to.deep.equal({ useHardwareGpu });
      }
    });
  }

  it("does not consume operands after -- as routes or flags", () => {
    const result = parse(["-i", "export", "render", "model", "--", "--render.geo.json", "image \n name.png"]);
    expect(result.exitCode).to.equal(0);
    expect(result.state.args).to.deep.equal({ mode: "--render.geo.json", newName: "image \n name.png" });
    expect(result.program.opts().inputFolder).to.equal("export");
  });

  // The built CLI handles help and these rejections inside parseCommandLine, before it starts anything, so each
  // command line is checked here. "Built task command routes" starts the CLI for a few of them.
  for (const args of helpCases) {
    it(`${args.join(" ")} prints help on stdout and exits 0`, () => {
      const result = parse(args);
      expect(result.exitCode, result.stderr).to.equal(0);
      expect(result.stderr).to.equal("");
      expect(result.stdout).to.include("USAGE");
    });
  }

  for (const args of rejectedCases) {
    it(`rejects ${JSON.stringify(args)} with exit 1 and nothing on stdout`, () => {
      const result = parse(args);
      expect(result.exitCode, result.stderr).to.equal(1);
      expect(result.stdout).to.equal("");
      expect(result.stderr).not.to.equal("");
      expectRejectionText(args, result.stderr);
    });
  }
});

describe("Built task command routes", function () {
  this.timeout(60000);
  const cli = path.resolve(TestPaths.appRoot, "toolbuild/jsn/cli/index.mjs");
  let root: string;
  let work: string;
  let profile: string;
  const launchMarker = "UNEXPECTED_ROUTE_SIDE_EFFECT";
  const guard = `
    require("node:net").Server.prototype.listen = function () { throw new Error("${launchMarker}: listen"); };
    require(${JSON.stringify(require.resolve("playwright"))}).chromium.launch = async () => { throw new Error("${launchMarker}: browser"); };
    import(require("node:url").pathToFileURL(process.argv[1]).href).catch(error => { process.stderr.write(String(error)); process.exitCode = 1; });
  `;

  beforeEach(() => {
    const results = path.join(TestPaths.testRoot, "results");
    fs.mkdirSync(results, { recursive: true });
    root = fs.mkdtempSync(path.join(results, "cli-command-routes-"));
    work = path.join(root, "work");
    profile = path.join(root, "profile");
    fs.mkdirSync(work);
    copyFixture(TestPaths.sampleContentPath("simple"), path.join(work, "Demo Addon"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  async function run(args: string[], guardEffects = false, input?: string) {
    return new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [...(guardEffects ? ["-e", guard] : []), cli, ...args], {
        cwd: work,
        env: buildCliEnvironment(
          profile,
          "http://127.0.0.1:9",
          cliEnv({ dataDir: createTestDataDir("command-routes") })
        ),
        timeout: 45000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.once("error", reject);
      child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
      child.stdin.end(input);
    });
  }

  // One run for each way the entry point gets to help: root help (which also lists the bundled skills),
  // --all-commands (handled before Commander parses), a route's --help, and the help command. Every other help
  // command line is checked in process in "Task command routes".
  for (const args of [["--help"], ["--all-commands"], ["render", "model", "--help"], ["help", "export", "addon"]]) {
    it(`${args.join(" ")} completes before filesystem, server, or browser effects`, async () => {
      const before = snapshotTree(root);
      const result = await run(args, true);
      expect(result.exitCode, result.stderr).to.equal(0);
      expect(result.stderr).to.equal("");
      expect(result.stdout).to.include("USAGE");
      expect(diffTrees(before, snapshotTree(root))).to.deep.equal([]);
    });
  }

  // One run for a Commander usage error, one with --json and an -o that must not be created, and one rejected by
  // parseCommandLine after Commander parses. Every rejected command line is checked in process.
  for (const args of [
    ["render", "modle", "--width", "32"],
    ["--json", "-o", "must not exist", "render"],
    ["--if", "", "export", "addon"],
  ]) {
    it(`rejects ${JSON.stringify(args)} before startup`, async () => {
      const before = snapshotTree(root);
      const result = await run(args, true);
      expect(result.exitCode, result.stderr).to.equal(1);
      expect(result.stdout).to.equal("");
      expect(result.stderr).not.to.include(launchMarker);
      expectRejectionText(args, result.stderr);
      expect(diffTrees(before, snapshotTree(root))).to.deep.equal([]);
    });
  }

  // The route runs end to end once per behavior. That every global-option placement parses to the same command
  // and options is checked in process in "Task command routes". The exportaddon transcript (CliTranscriptTest) runs a
  // deprecated name end to end.
  it("exports a real package through the route with global options after it", async () => {
    const projectBefore = snapshotTree(path.join(work, "Demo Addon"));
    const result = await run([
      "export",
      "addon",
      "--json",
      "-q",
      "--offline",
      "-i",
      "Demo Addon",
      "-o",
      "packages",
      "--of",
      "packages/Demo Pack.mcpack",
    ]);
    expect(result.exitCode, result.stderr + result.stdout).to.equal(0);
    expect(result.stderr).to.equal("");
    const record = JSON.parse(result.stdout);
    expect(record).to.have.all.keys(
      "schemaVersion",
      "command",
      "project",
      "success",
      "outputPath",
      "format",
      "extension",
      "bytes"
    );
    expect(record).to.include({
      schemaVersion: "2.0.0",
      command: "export addon",
      project: "Demo Addon",
      success: true,
      format: "mcpack",
      extension: ".mcpack",
    });
    expectOutputDestination(record.outputPath, path.join(work, "packages/Demo Pack.mcpack"));
    const bytes = fs.readFileSync(record.outputPath);
    expect(record.bytes).to.equal(bytes.length);
    const zip = await JSZip.loadAsync(bytes);
    expect(Object.keys(zip.files).some((name) => name.endsWith("/manifest.json"))).to.equal(true);
    expect(diffTrees(projectBefore, snapshotTree(path.join(work, "Demo Addon")))).to.deep.equal([]);
  });

  it("keeps multiple-project JSON as separate records rather than adding an envelope", async () => {
    const collection = path.join(work, "projects");
    copyFixture(TestPaths.sampleContentPath("simple"), path.join(collection, "One"));
    copyFixture(TestPaths.sampleContentPath("simple"), path.join(collection, "Two"));
    const result = await run(["export", "addon", "-i", "projects", "-o", "packages", "--json", "-q", "--offline"]);
    expect(result.exitCode, result.stderr).to.equal(0);
    const records = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records.map((record) => record.project).sort()).to.deep.equal(["One", "Two"]);
    for (const record of records) {
      expect(record).to.include({ schemaVersion: "2.0.0", command: "export addon", success: true });
      expect(fs.existsSync(record.outputPath)).to.equal(true);
    }
  });

  it("keeps package targeting and project selectors on the existing input path", async () => {
    const created = await run([
      "export",
      "addon",
      "-i",
      "Demo Addon",
      "-o",
      "packages",
      "--of",
      "packages/Demo.mcpack",
      "--offline",
      "--json",
    ]);
    expect(created.exitCode, created.stderr).to.equal(0);
    const sourceFile = path.join(work, "packages/Demo.mcpack");
    const original = fs.readFileSync(sourceFile);
    const result = await run([
      "--if",
      sourceFile,
      "--single",
      "--psw",
      "Demo",
      "export",
      "addon",
      "-o",
      "repacked",
      "--json",
      "-q",
      "--offline",
    ]);
    expect(result.exitCode, result.stderr).to.equal(0);
    const record = JSON.parse(result.stdout);
    expect(record).to.include({ schemaVersion: "2.0.0", command: "export addon", success: true });
    expect(fs.existsSync(record.outputPath)).to.equal(true);
    expect(fs.readFileSync(sourceFile)).to.deep.equal(original);

    const rejected = await run([
      "export",
      "addon",
      "--if",
      sourceFile,
      "--psw",
      "not selected",
      "-o",
      "must not exist",
      "--json",
      "--offline",
    ]);
    expect(rejected.exitCode, rejected.stderr).to.equal(1);
    expect(rejected.stdout).to.equal("");
    expect(fs.existsSync(path.join(work, "must not exist"))).to.equal(false);
    expect(fs.readFileSync(sourceFile)).to.deep.equal(original);
  });

  it("preserves frame-based failure and closed-stdin completion for render batch", async () => {
    const manifest = path.join(work, "missing geometry.json");
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        renders: [{ geometryPath: "missing.geo.json", outputPath: path.join(work, "must not exist.png") }],
      })
    );
    const result = await run([
      "render",
      "batch",
      manifest,
      "--stdin",
      "-i",
      "Demo Addon",
      "--offline",
      "--no-gpu",
      "--no-vanilla",
    ]);
    expect(result.exitCode, result.stderr).to.equal(0);
    expect(result.stdout.match(/^RENDER_(DONE|ERROR)$/gm)).to.deep.equal(["RENDER_ERROR"]);
    expect(result.stderr, result.stderr).to.include("Could not find geometry file");
    expect(fs.existsSync(path.join(work, "must not exist.png"))).to.equal(false);
  });
});
