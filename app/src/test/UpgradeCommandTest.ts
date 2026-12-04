// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "../app/CreatorToolsHost";
import { assert } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Database from "../minecraft/Database";
import { upgradeCommand } from "../cli/commands/project/UpgradeCommand";
import { writeFailureMessage } from "../local/ContentUpgradeRunner";
import { UpgradeWriteError } from "../upgrade/ContentUpgrader";
import { ErrorCodes } from "../cli/core/ICommandContext";
import { createMockContext, MockLogger } from "./stubs/cli/MockCommandContext";
import { CommanderError } from "commander";
import { getAllCommands } from "../cli/commands/index";
import { createCliProgram } from "../cli/core/CliProgram";
import { parseCommandLine } from "../cli/core/CommandLineHelp";
import { CommandRegistry } from "../cli/core/CommandRegistry";
import { SELECTOR_ERROR_CODE } from "../cli/commands/project/UpgradeCommand";

/** The CommanderError code parsing `mct <args>` stops with, or undefined when it doesn't stop. */
function parseErrorCode(args: string[]): string | undefined {
  const registry = new CommandRegistry();
  registry.registerAll(getAllCommands());
  const program = createCliProgram({
    registry,
    includeDebugOptions: false,
    showAllCommands: false,
    prepare: (p) => p.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} }),
  });
  try {
    parseCommandLine(program, ["node", "mct", ...args]);
  } catch (e) {
    if (e instanceof CommanderError) return e.code;
    throw e;
  }
  return undefined;
}

describe("UpgradeCommand", () => {
  let root: string;
  let input: string;
  const lookups: string[] = [];
  const original = { latest: Database.getLatestVersionInfo, module: Database.getModuleDescriptor };

  before(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mct-upgrade-command-"));
    input = path.join(root, "input");
    fs.mkdirSync(path.join(input, "bp"), { recursive: true });
    fs.writeFileSync(
      path.join(input, "bp", "manifest.json"),
      JSON.stringify({
        format_version: 2,
        header: { name: "BP", uuid: "bp-uuid", version: [1, 0, 0], min_engine_version: [1, 16, 0] },
        modules: [{ type: "data", uuid: "m", version: [1, 0, 0] }],
        dependencies: [{ module_name: "@minecraft/server", version: "1.1.0" }],
      })
    );
    Database.getLatestVersionInfo = async (...args) => {
      lookups.push("latest");
      return original.latest.apply(Database, args);
    };
    Database.getModuleDescriptor = async (name) => {
      lookups.push(name);
      return undefined;
    };
  });

  after(() => {
    Database.getLatestVersionInfo = original.latest;
    Database.getModuleDescriptor = original.module;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const messages = (log: MockLogger, level: string) =>
    log.messages.filter((m) => m.level === level).map((m) => m.message);

  it("makes no network requests in a dry run or offline, and pins the previewed target", async () => {
    lookups.length = 0;
    const log = new MockLogger();
    const output = path.join(root, "offline-out");
    await upgradeCommand.execute(
      createMockContext({
        inputFolder: input,
        outputFolder: output,
        dryRun: true,
        isolated: false,
        log,
        commandOptions: {},
      })
    );
    assert.match(messages(log, "info").join("\n"), /Dry run: would upgrade .*--to 1\.\d+\.\d+ instead of --dry-run/s);
    assert.isFalse(fs.existsSync(output));

    await upgradeCommand.execute(
      createMockContext({ inputFolder: input, outputFolder: output, isolated: true, log, commandOptions: {} })
    );
    assert.isTrue(fs.existsSync(path.join(output, "upgrade-report.md")));
    assert.deepEqual(lookups, []);
  });

  it("refuses --if and --psw, which select projects the folder upgrade wouldn't use", async () => {
    // While parsing, before startup opens a package, including with --list.
    assert.equal(parseErrorCode(["upgrade", "--if", "missing.mcaddon", "--list"]), SELECTOR_ERROR_CODE);
    assert.equal(parseErrorCode(["upgrade", "--psw", "a"]), SELECTOR_ERROR_CODE);
    assert.isUndefined(parseErrorCode(["upgrade", "--list"]));

    // A package inside the folder is detected as a project, but isn't --if.
    const withPackage = createMockContext({
      inputFolder: input,
      dryRun: true,
      log: new MockLogger(),
      commandOptions: {},
      projects: [{ localFilePath: path.join(input, "backup.mcaddon") } as any],
    });
    await upgradeCommand.execute(withPackage);
    assert.equal(withPackage.exitCode, 0);

    for (const overrides of [{ inputFile: "x.mcaddon" }, { projectStartsWith: "a" }]) {
      const log = new MockLogger();
      const context = createMockContext({ inputFolder: input, log, commandOptions: {}, ...overrides });
      await upgradeCommand.execute(context);
      assert.match(messages(log, "error").join("\n"), /doesn't use --if or --psw/);
      assert.equal(context.exitCode, ErrorCodes.INIT_ERROR);
    }
  });

  it("names a temporary folder it couldn't remove after a write failure", () => {
    const e = new UpgradeWriteError(new Error("The disk is full."));
    e.leftoverFolder = "/out/.mct-upgrade-partial-x";
    const message = writeFailureMessage(e, "/out");
    assert.include(message, "/out/.mct-upgrade-partial-x");
    assert.notInclude(message, "nothing was put");
  });
});
