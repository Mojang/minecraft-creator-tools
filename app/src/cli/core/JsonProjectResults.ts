// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * One JSON result per `--json` invocation for commands that work on each project (or world) in turn.
 *
 * A command adds one record per project it works on, and calls emit() once, at the end:
 * - With one project, its record is printed as soon as it's added, exactly as before, so single-project
 *   output keeps its shape and its place among other output.
 * - With two or more projects (or, for `perRecord` commands such as `world`, two or more records), one
 *   envelope is printed at the end instead of a record per line:
 *   { schemaVersion, command, projectCount, results, failed }. `projectCount` is how many projects were
 *   selected; `results` has one entry per project attempted (per world for `world`), in order, each the
 *   record a single-project run prints; `failed` counts the entries that failed. A project that failed
 *   without a record of its own gets { project, success: false, error }.
 *
 * track() runs a project's work and notices failures the command only reports (an error logged, or
 * thrown): the project's entry gets `success: false` and the error, or a failure entry is added when there's
 * no record. So in the envelope, `failed` is the number of entries with `success: false`. track() wraps the
 * logger's error() while the work runs, so calls mustn't overlap (commands work on projects one at a time).
 * Diagnostics and exit codes don't change; the command still sets them, so an error that doesn't set an exit
 * code can still count as failed.
 */

import type { ICommandContext } from "./ICommandContext";

/** The version of the multi-project envelope's own fields; each record keeps its own schemaVersion. */
const JSON_RESULTS_SCHEMA_VERSION = "1.0.0";

interface IJsonResultsEnvelope {
  schemaVersion: string;
  command: string;
  projectCount: number;
  results: object[];
  failed: number;
}

export interface IJsonRecordOptions {
  /** The record reports a failure. */
  failed?: boolean;
  /** Only shown in the envelope: a single-project run doesn't print it. */
  envelopeOnly?: boolean;
  /** What the envelope lists instead of `record`, such as the record with the project's name added. */
  inEnvelope?: object;
}

interface IJsonResult {
  record: object;
  inEnvelope: object;
  failed: boolean;
  envelopeOnly: boolean;
}

type JsonResultsContext = Pick<ICommandContext, "json" | "log" | "projects">;

export class JsonProjectResults {
  private readonly results: IJsonResult[] = [];
  private printedSingle = false;
  private emitted = false;

  constructor(
    private readonly context: JsonResultsContext,
    private readonly command: string,
    private readonly options: { perRecord?: boolean } = {}
  ) {}

  private get streamsSingle(): boolean {
    return !this.options.perRecord && this.context.projects.length <= 1;
  }

  /** Adds a project's record, the document a single-project run prints (only its first record is printed). */
  add(record: object, options: IJsonRecordOptions = {}): void {
    const result: IJsonResult = {
      record,
      inEnvelope: options.inEnvelope ?? record,
      failed: options.failed === true,
      envelopeOnly: options.envelopeOnly === true,
    };
    this.results.push(result);
    if (this.streamsSingle && !result.envelopeOnly && !this.printedSingle && this.context.json) {
      this.printedSingle = true;
      this.context.log.data(JSON.stringify(record));
    }
  }

  /** Adds a project that failed without a record of its own. */
  fail(project: string, error: string): void {
    this.add({ project, success: false, error }, { failed: true, envelopeOnly: true });
  }

  /**
   * Runs a project's work. If it throws or logs an error, the project counts as failed: its last record is
   * marked failed, or a failure entry is added when it has none. A thrown error is thrown again.
   */
  async track(project: string, work: () => Promise<void>): Promise<void> {
    const firstResult = this.results.length;
    const log = this.context.log;
    const logError = log.error;
    let reported: string | undefined;
    log.error = (message: string) => {
      reported ??= message;
      logError.call(log, message);
    };

    let thrown: unknown;
    let didThrow = false;
    try {
      await work();
    } catch (error) {
      thrown = error;
      didThrow = true;
    } finally {
      log.error = logError;
    }

    if (didThrow || reported !== undefined) {
      const message = didThrow ? (thrown instanceof Error ? thrown.message : String(thrown)) : reported!;
      const own = this.results.slice(firstResult);
      if (own.length > 0) {
        // The record a single project printed stays as it is; the envelope's entry shows the failure.
        const last = own[own.length - 1];
        last.failed = true;
        last.inEnvelope = { ...last.inEnvelope, success: false, error: message };
      } else {
        this.fail(project, message);
      }
    }
    if (didThrow) {
      throw thrown;
    }
  }

  /** The document emit() prints at the end, or undefined when there's nothing more to print. */
  document(): object | undefined {
    if (this.streamsSingle || (this.context.projects.length <= 1 && this.results.length <= 1)) {
      const only = this.results[0];
      return this.streamsSingle || !only || only.envelopeOnly ? undefined : only.record;
    }

    const envelope: IJsonResultsEnvelope = {
      schemaVersion: JSON_RESULTS_SCHEMA_VERSION,
      command: this.command,
      projectCount: this.context.projects.length,
      results: this.results.map((result) => result.inEnvelope),
      failed: this.results.filter((result) => result.failed).length,
    };
    return envelope;
  }

  /** Prints the result once, in --json mode. */
  emit(): void {
    if (!this.context.json || this.emitted) {
      return;
    }
    this.emitted = true;
    const document = this.document();
    if (document) {
      this.context.log.data(JSON.stringify(document));
    }
  }
}
