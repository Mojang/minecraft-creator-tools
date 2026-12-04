/**
 * Mock `ICommandContext` pieces for running CLI commands in process, without a built CLI, worker
 * threads, the file system, or the network.
 *
 * - `MockLogger` records every message with its level (`error` for what `ConsoleLogger` prints to
 *   stderr, `data` for what `--json` prints to stdout).
 * - `MockWorkerPool` answers each task with `respond` (by default an empty success) and records
 *   which pool method the command called, so a test can feed a command any worker outcome.
 * - `createMockContext()` builds a context with both; pass overrides for the fields a test needs.
 */

import { ICommandContext, ILogger, IWorkerPool, IWorkerTask, IWorkerResult } from "../../../cli/core/ICommandContext";
import { TaskType, OutputType } from "../../../cli/ClUtils";
import Project from "../../../app/Project";
import CreatorTools from "../../../app/CreatorTools";
import LocalEnvironment from "../../../local/LocalEnvironment";

/**
 * Mock logger that captures all log messages for verification.
 */
export class MockLogger implements ILogger {
  messages: { level: string; message: string }[] = [];

  info(message: string): void {
    this.messages.push({ level: "info", message });
  }

  warn(message: string): void {
    this.messages.push({ level: "warn", message });
  }

  error(message: string): void {
    this.messages.push({ level: "error", message });
  }

  verbose(message: string): void {
    this.messages.push({ level: "verbose", message });
  }

  debug(message: string): void {
    this.messages.push({ level: "debug", message });
  }

  success(message: string): void {
    this.messages.push({ level: "success", message });
  }

  data(message: string): void {
    this.messages.push({ level: "data", message });
  }

  progress(_current: number, _total: number, _message?: string): void {
    // No-op for tests
  }

  clear(): void {
    this.messages = [];
  }

  hasMessage(level: string, contains: string): boolean {
    return this.messages.some((m) => m.level === level && m.message.includes(contains));
  }
}

/** Answers one worker task. */
export type MockWorkerResponder = (task: IWorkerTask<unknown, unknown>) => IWorkerResult<unknown>;

/**
 * Mock worker pool that executes tasks synchronously.
 */
export class MockWorkerPool implements IWorkerPool {
  readonly concurrency: number = 1;

  /** The pool method each task arrived through, in order. */
  readonly calls: { method: "execute" | "executeBatch"; task: IWorkerTask<unknown, unknown> }[] = [];

  constructor(private readonly respond?: MockWorkerResponder) {}

  async executeBatch<TArgs, TResult>(
    tasks: IWorkerTask<TArgs, TResult>[],
    onProgress?: (completed: number, total: number) => void
  ): Promise<IWorkerResult<TResult>[]> {
    const results: IWorkerResult<TResult>[] = [];
    for (let i = 0; i < tasks.length; i++) {
      results.push(this.answer(tasks[i], "executeBatch"));
      if (onProgress) {
        onProgress(i + 1, tasks.length);
      }
    }
    return results;
  }

  async execute<TArgs, TResult>(task: IWorkerTask<TArgs, TResult>): Promise<IWorkerResult<TResult>> {
    return this.answer(task, "execute");
  }

  async shutdown(): Promise<void> {
    // No-op
  }

  private answer<TArgs, TResult>(
    task: IWorkerTask<TArgs, TResult>,
    method: "execute" | "executeBatch"
  ): IWorkerResult<TResult> {
    const untypedTask = task as unknown as IWorkerTask<unknown, unknown>;
    this.calls.push({ method, task: untypedTask });

    if (this.respond) {
      return this.respond(untypedTask) as IWorkerResult<TResult>;
    }

    // Return a mock success result
    return {
      success: true,
      result: undefined as unknown as TResult,
    };
  }
}

/**
 * Create a minimal mock context for testing commands.
 * Commands can be tested with various context configurations.
 */
export function createMockContext(overrides: Partial<ICommandContext> = {}): ICommandContext {
  const mockLogger = new MockLogger();
  const mockWorkerPool = new MockWorkerPool();

  let _exitCode = 0;

  const baseContext: ICommandContext = {
    // Core Infrastructure
    creatorTools: undefined as unknown as CreatorTools,
    localEnv: undefined as unknown as LocalEnvironment,
    workerPool: mockWorkerPool,
    log: mockLogger,

    // Projects
    projects: [],
    projectCount: 0,
    isSingleProject: false,

    // Input/Output
    inputFolder: "/mock/input",
    inputFolderSpecified: false,
    inputFolderAutoDiscovered: false,
    outputFolder: "/mock/output",
    inputStorage: undefined as any,
    outputStorage: undefined as any,
    inputWorkFolder: undefined as any,
    outputWorkFolder: undefined as any,

    // Global Options
    threads: 1,
    force: false,
    isolated: true,
    debug: false,
    verbose: false,
    quiet: false,
    json: false,
    yes: false,
    dryRun: false,
    outputType: OutputType.normal,
    taskType: TaskType.noCommand,

    // Command Arguments
    subCommand: undefined,
    propertyValue: undefined,
    searchTerm: undefined,
    mode: undefined,
    type: undefined,
    newName: undefined,
    projectStartsWith: undefined,
    commandOptions: {},

    // Grouped Options
    server: {
      port: 6126,
      runOnce: false,
    },
    world: {
      betaApis: false,
      editor: false,
      ensureWorld: false,
      testWorld: false,
      launch: false,
    },
    validation: {
      suite: undefined,
      exclusionList: undefined,
      outputMci: false,
      aggregateReports: false,
      warnOnly: false,
    },

    // Exit State
    exitCode: 0,
    setExitCode(code: number): void {
      if (code > _exitCode) {
        _exitCode = code;
      }
      (this as any).exitCode = _exitCode;
    },

    // Utility Methods
    async forEachProject(fn: (project: Project, index: number) => Promise<void>, _label?: string): Promise<void> {
      for (let i = 0; i < this.projects.length; i++) {
        await fn(this.projects[i], i);
      }
    },
  };

  return { ...baseContext, ...overrides };
}
