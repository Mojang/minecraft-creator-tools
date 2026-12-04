// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Runs "Validate Project Including World Data" in a separate Node process.
 *
 * A full world scan can hold gigabytes, and the extension host is shared with every other
 * extension, so running the scan there can freeze or crash all of them. The scan runs in
 * core/worldValidationWorker.js (see worldValidationWorker.ts), started with fork() and
 * ELECTRON_RUN_AS_NODE so VS Code's executable runs it as plain Node. A child process is used
 * rather than a worker thread because Electron's V8 shares one pointer-compression cage across
 * every isolate in a process, so a worker thread's heap still counts against the host's.
 *
 * Protocol (IPC messages):
 *   host  -> child: { type: "start", folderPath, contentRoot }
 *   child -> host:  { type: "progress", message } (any number), then exactly one of
 *                   { type: "result", items } or { type: "error", message }
 *
 * The returned promise settles exactly once: on the first result or error message, on
 * cancellation, or when the child closes without reporting (a crash, or running out of its
 * --max-old-space-size heap). Settling always kills the child if it's still running, so
 * cancellation and failures release its memory.
 *
 * This module doesn't import "vscode" so it can be unit tested with fixture child scripts.
 */

import { fork } from "child_process";
import { IValidationItem } from "./ValidationCache";

/** Heap limit for the child. A larger world fails with an out-of-memory result instead of a crash. */
export const DEFAULT_WORLD_VALIDATION_HEAP_MB = 3072;

const STDERR_TAIL_LENGTH = 4096;

const OUT_OF_MEMORY_PATTERN = /heap out of memory|reached heap limit|allocation failed/i;

export interface IWorldValidationStartMessage {
  type: "start";
  folderPath: string;
  contentRoot: string;
}

export type WorldValidationChildMessage =
  | { type: "progress"; message: string }
  | { type: "result"; items: IValidationItem[] }
  | { type: "error"; message: string };

export type WorldValidationOutcome =
  | { status: "completed"; items: IValidationItem[] }
  | { status: "cancelled" }
  | { status: "failed"; message: string; outOfMemory: boolean };

export interface IWorldValidationRunOptions {
  /** Absolute path to the child script. */
  modulePath: string;
  /** Local folder to validate. */
  folderPath: string;
  /** Extension root that holds data/ (forms, schemas, content). */
  contentRoot: string;
  maxOldSpaceSizeMb?: number;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export function runWorldValidationProcess(options: IWorldValidationRunOptions): Promise<WorldValidationOutcome> {
  return new Promise<WorldValidationOutcome>((resolve) => {
    if (options.signal?.aborted) {
      resolve({ status: "cancelled" });
      return;
    }

    let settled = false;
    let stderrTail = "";
    // Checked as stderr arrives: V8 prints the out-of-memory message first and a native stack trace after it,
    // which can be longer than the tail kept for the failure message.
    let outOfMemory = false;

    const child = fork(options.modulePath, [], {
      execArgv: [`--max-old-space-size=${options.maxOldSpaceSizeMb ?? DEFAULT_WORLD_VALIDATION_HEAP_MB}`],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    const onAbort = () => settle({ status: "cancelled" });

    const settle = (outcome: WorldValidationOutcome) => {
      if (settled) {
        return;
      }

      settled = true;
      options.signal?.removeEventListener("abort", onAbort);

      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }

      resolve(outcome);
    };

    options.signal?.addEventListener("abort", onAbort);

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      const text = stderrTail + chunk;
      outOfMemory = outOfMemory || OUT_OF_MEMORY_PATTERN.test(text);
      stderrTail = text.slice(-STDERR_TAIL_LENGTH);
    });

    child.on("message", (message: WorldValidationChildMessage) => {
      if (settled || !message || typeof message !== "object") {
        return;
      }

      switch (message.type) {
        case "progress":
          options.onProgress?.(message.message);
          break;
        case "result":
          settle({ status: "completed", items: Array.isArray(message.items) ? message.items : [] });
          break;
        case "error":
          settle({ status: "failed", message: message.message, outOfMemory: false });
          break;
      }
    });

    child.on("error", (error: Error) => {
      settle({ status: "failed", message: error.message, outOfMemory: false });
    });

    // "close" fires after the IPC channel and stderr are drained, so a final result message
    // is never lost to an exit that happens to arrive first.
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      settle(describeAbnormalExit(code, signal, stderrTail, outOfMemory));
    });

    const start: IWorldValidationStartMessage = {
      type: "start",
      folderPath: options.folderPath,
      contentRoot: options.contentRoot,
    };

    child.send(start, (error: Error | null) => {
      if (error) {
        settle({ status: "failed", message: `Couldn't start validation: ${error.message}`, outOfMemory: false });
      }
    });
  });
}

function describeAbnormalExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrTail: string,
  outOfMemory: boolean
): WorldValidationOutcome {
  if (outOfMemory) {
    return {
      status: "failed",
      message: "The world is too large to validate within the memory limit for world validation.",
      outOfMemory: true,
    };
  }

  const how = signal ? `was stopped (${signal})` : `exited with code ${code}`;
  const lastLine = stderrTail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .pop();

  return {
    status: "failed",
    message: `The validation process ${how} before reporting results.${lastLine ? ` ${lastLine}` : ""}`,
    outOfMemory: false,
  };
}
