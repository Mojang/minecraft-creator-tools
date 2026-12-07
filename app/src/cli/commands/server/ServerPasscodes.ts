// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * How `serve`, `view`, and `edit` take passcodes, and show them without leaking them.
 *
 * A passcode never goes into a printed URL or other output that's kept: terminal scrollback, CI logs,
 * Docker logs, and log files. URLs are also copied and shared. So:
 *
 * - Printed URLs never carry a passcode. `view` and `edit` still open the browser with the passcode in
 *   the URL's fragment (#tempPasscode=, which browsers don't send to the server), so it signs in.
 * - A passcode the user chose with a flag isn't printed: they know it.
 * - A generated passcode is printed on its own line only to an interactive terminal: stdout and stderr
 *   are both terminals (with --json, informational lines go to stderr), no CI variable is set, and
 *   MCTOOLS_HIDE_PASSCODES isn't set. The Docker images set it, because `docker run -t` gives the
 *   server a terminal whose output still ends up in container logs. Anywhere else the passcode is left
 *   out, and the line names the flag that sets one.
 */

import { ICommandContext } from "../../core/ICommandContext";
import { ITerminalStream } from "../../core/Prompt";

/** A passcode the server signs users in with, and the flag that sets it. */
export interface IServerPasscode {
  /** What the passcode is for, starting with a capital, such as "Admin passcode". */
  label: string;
  /** The passcode, as LocalEnvironment stores it. */
  passcode: string;
  /** The flag that sets it, such as "--adminpc". */
  flag: string;
  /** True when the user set it with the flag. */
  setByFlag: boolean;
}

/**
 * Environment variables that mean output goes to a log even when it looks like a terminal: the ones CI
 * systems set, and MCTOOLS_HIDE_PASSCODES, which the Docker images set.
 */
const LOGGED_OUTPUT_VARIABLES = [
  "CI",
  "GITHUB_ACTIONS",
  "TF_BUILD",
  "JENKINS_URL",
  "BUILDKITE",
  "MCTOOLS_HIDE_PASSCODES",
];

/**
 * Applies the passcode flags (--adminpc, --updatepc, --displaypc, --fullropc) to the environment, before
 * LocalEnvironment.setDefaults() generates the rest.
 */
export function applyPasscodeOptions(context: ICommandContext): void {
  const localEnv = context.localEnv;
  const server = context.server;

  if (server.adminPasscode) {
    localEnv.setAdminPasscodeAndRandomizeComplement(server.adminPasscode);
  }
  if (server.displayReadOnlyPasscode) {
    localEnv.setDisplayReadOnlyPasscodeAndRandomizeComplement(server.displayReadOnlyPasscode);
  }
  if (server.fullReadOnlyPasscode) {
    localEnv.setFullReadOnlyPasscodeAndRandomizeComplement(server.fullReadOnlyPasscode);
  }
  if (server.updateStatePasscode) {
    localEnv.setUpdateStatePasscodeAndRandomizeComplement(server.updateStatePasscode);
  }
}

/** True when output goes to a person at a terminal, not to a pipe, a file, or a CI or container log. */
export function isInteractiveTerminal(
  stdout: ITerminalStream = process.stdout,
  stderr: ITerminalStream = process.stderr,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return stdout.isTTY === true && stderr.isTTY === true && !LOGGED_OUTPUT_VARIABLES.some((name) => env[name]);
}

/** The line that tells the user how to sign in with a passcode, without printing it where it would be kept. */
export function describePasscode(passcode: IServerPasscode, interactive: boolean): string {
  if (passcode.setByFlag) {
    return `${passcode.label}: the one you set with ${passcode.flag}.`;
  }

  if (interactive) {
    return `${passcode.label}: ${passcode.passcode}`;
  }

  return (
    `${passcode.label}: not shown, because output isn't an interactive terminal. ` +
    `Set one with ${passcode.flag} <passcode>.`
  );
}
