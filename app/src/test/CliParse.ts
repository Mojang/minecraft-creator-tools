// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Parses an `mct` command line in process, the way cli/index.ts does before it starts anything, and
 * captures what Commander prints. Help, `--version`, and usage errors end inside parseCommandLine(),
 * so an exit code here means the built CLI exits during parsing too, before it loads Creator Tools,
 * checks global options, or runs a command.
 */
import { CommanderError } from "commander";
import { getAllCommands } from "../cli/commands";
import { createCliProgram } from "../cli/core/CliProgram";
import { parseCommandLine } from "../cli/core/CommandLineHelp";
import { CommandRegistry } from "../cli/core/CommandRegistry";

export interface ICliParseResult {
  /** Commander's exit code when parsing ended the run (help, version, or an error); undefined when a command would run. */
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
}

export function parseCliInProcess(args: string[]): ICliParseResult {
  const registry = new CommandRegistry();
  registry.registerAll(getAllCommands());
  const result: ICliParseResult = { exitCode: undefined, stdout: "", stderr: "" };
  const program = createCliProgram({
    registry,
    includeDebugOptions: false,
    showAllCommands: args.includes("--all-commands"),
    prepare: (command) =>
      command.exitOverride().configureOutput({
        writeOut: (text) => (result.stdout += text),
        writeErr: (text) => (result.stderr += text),
        getOutHasColors: () => false,
        getErrHasColors: () => false,
      }),
  });

  try {
    parseCommandLine(program, ["node", "mct", ...args]);
  } catch (error) {
    if (!(error instanceof CommanderError)) {
      throw error;
    }
    result.exitCode = error.exitCode;
  }

  return result;
}
