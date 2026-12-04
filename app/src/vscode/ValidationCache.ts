// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Shares one project validation between the Problems panel, @minecraft /validate,
 * and the Copilot validateProject tool.
 *
 * Full project validation can take minutes, which is longer than a chat request
 * should block and far too long to repeat on every edit. ValidationCache runs one
 * validation per project info set in the background, lets a caller wait only up to
 * a time budget (or until it's cancelled), and reuses the finished results until
 * workspace content changes. summarizeValidation then narrows the results to the
 * file the user has open.
 *
 * This module doesn't import "vscode" so it can be unit tested.
 */

import Log from "../core/Log";
import { DEFAULT_CASE_SENSITIVE, pathKey } from "../core/PathCase";
import { InfoItemType } from "../info/IInfoItemData";
import { IEvent } from "ste-events";

export interface IValidationItem {
  itemType: InfoItemType;
  generatorId: string;
  message?: string;
  projectItemPath?: string | null;
}

export interface IValidatable {
  readonly completedGeneration: boolean;
  readonly items: IValidationItem[];
  generateForProject(force?: boolean): Promise<void>;
}

export type ValidationWaitResult = "ready" | "running" | "cancelled";

interface IRunState {
  stale: boolean;
  /** Counts invalidations, so a waiter can tell whether one arrived while its run was in progress. */
  changes: number;
  run?: Promise<void>;
  /** The value of changes when the current run started. */
  runStart?: number;
  /** Called when the project is forgotten, so waits for it end at once; each wait removes its own when it ends. */
  onForget: Set<() => void>;
}

export default class ValidationCache {
  private _states = new WeakMap<IValidatable, IRunState>();
  private _known = new Set<IValidatable>();

  /** Marks every known project stale so the next request for each revalidates. */
  markAllStale() {
    for (const target of this._known) {
      this.markStale(target);
    }
  }

  /** Call when one project's content changes so only its next request revalidates. */
  markStale(target: IValidatable) {
    const state = this._getState(target);
    state.stale = true;
    state.changes++;
  }

  /**
   * Drops a released project so the cache no longer retains it. A run still in progress finishes on its own,
   * but its outcome is no longer tracked.
   */
  forget(target: IValidatable) {
    this._states.get(target)?.onForget.forEach((listener) => listener());
    this._states.delete(target);
    this._known.delete(target);
  }

  has(target: IValidatable) {
    return this._known.has(target);
  }

  /**
   * Starts validation if needed (or joins the one in progress) and waits up to
   * waitMs, or until it finishes when waitMs is undefined. A run that was invalidated
   * while it ran doesn't count: the wait continues into the refresh, within the same
   * budget. The run keeps going in the background after a timeout or cancel, and its
   * results are used by the next request.
   */
  async waitForResults(
    target: IValidatable,
    waitMs: number | undefined,
    cancelled: Promise<void>
  ): Promise<ValidationWaitResult> {
    let run = this._ensureRun(target);

    if (!run) {
      return "ready";
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ValidationWaitResult>((resolve) => {
      if (waitMs !== undefined) {
        timer = setTimeout(() => resolve("running"), waitMs);
      }
    });
    const stopped = cancelled.then((): ValidationWaitResult => "cancelled");

    // The state this wait belongs to. If the target is forgotten meanwhile (its folder was removed), the wait ends at
    // once rather than recreating the state, which would keep the released project and could start another run.
    const state = this._getState(target);
    let onForget: () => void = () => {};
    const forgotten = new Promise<ValidationWaitResult>((resolve) => (onForget = () => resolve("cancelled")));
    state.onForget.add(onForget);

    try {
      while (run) {
        const started = state.runStart ?? 0;
        const outcome = await Promise.race([run.then((): "done" => "done"), timeout, stopped, forgotten]);
        if (outcome !== "done") {
          return outcome;
        }
        if (this._states.get(target) !== state) {
          return "cancelled";
        }
        // A change while the run was in progress means its results are already out of date.
        run = state.changes !== started ? this._ensureRun(target) : undefined;
      }
      return "ready";
    } finally {
      state.onForget.delete(onForget);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private _getState(target: IValidatable): IRunState {
    let state = this._states.get(target);

    if (!state) {
      state = { stale: false, changes: 0, onForget: new Set() };
      this._states.set(target, state);
      this._known.add(target);
    }

    return state;
  }

  private _ensureRun(target: IValidatable): Promise<void> | undefined {
    const state = this._getState(target);

    if (state.run) {
      return state.run;
    }

    if (target.completedGeneration && !state.stale) {
      return undefined;
    }

    // Clear the flag before the run starts, so a save during the run makes the
    // next request revalidate again.
    const force = state.stale;
    state.stale = false;

    const run = target.generateForProject(force);
    state.run = run;
    state.runStart = state.changes;

    // A failed run leaves the previous generation's results in place, so mark them stale before releasing the
    // run; otherwise the next request would treat those old results as current instead of retrying. Callers
    // that stop waiting don't observe failures, so they're logged here instead of left unhandled.
    run.then(
      () => {
        if (state.run === run) state.run = undefined;
      },
      (error) => {
        state.stale = true;
        if (state.run === run) state.run = undefined;
        Log.debug(`Project validation failed: ${error}`);
      }
    );

    return run;
  }
}

/** The parts of vscode.CancellationToken that waitForProjectValidation uses. */
export interface ICancellationSignal {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

export type ProjectValidationResult<TProject> =
  | { status: "ready"; project: TProject }
  | { status: "running" }
  | { status: "cancelled" }
  | { status: "unavailable" };

/**
 * Loads a project and waits for its validation within one budget that covers both steps, so a slow first load
 * can't use up the budget and then start a fresh wait. Cancellation also ends either step. Loading and
 * validation keep going in the background and later requests reuse them.
 */
export async function waitForProjectValidation<TProject>(
  cache: ValidationCache,
  loadProject: () => Promise<TProject | undefined>,
  getTarget: (project: TProject) => IValidatable,
  waitMs: number,
  token: ICancellationSignal
): Promise<ProjectValidationResult<TProject>> {
  if (token.isCancellationRequested) {
    return { status: "cancelled" };
  }

  const deadline = Date.now() + waitMs;
  let listener: { dispose(): void } | undefined;
  const cancelled = new Promise<void>((resolve) => {
    listener = token.onCancellationRequested(() => resolve());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"running">((resolve) => {
    timer = setTimeout(() => resolve("running"), waitMs);
  });

  try {
    const load = loadProject();
    // The load may settle after this request has stopped waiting; nobody else observes its failure.
    load.catch((error) => Log.debug(`Project load failed: ${error}`));

    const loaded = await Promise.race([
      load.then((project) => ({ project })),
      timeout,
      cancelled.then((): "cancelled" => "cancelled"),
    ]);

    if (loaded === "running" || loaded === "cancelled") {
      return { status: loaded };
    }

    if (loaded.project === undefined) {
      return { status: "unavailable" };
    }

    const result = await cache.waitForResults(getTarget(loaded.project), Math.max(0, deadline - Date.now()), cancelled);

    return result === "ready" ? { status: "ready", project: loaded.project } : { status: result };
  } finally {
    clearTimeout(timer);
    listener?.dispose();
  }
}

const IGNORED_SEGMENTS = new Set([".git", ".vscode", ".idea", "node_modules"]);
const IGNORED_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".gitignore", ".gitattributes", ".editorconfig"]);

/**
 * False for workspace files that can't change validation results (docs, editor and source control files), so
 * saving them doesn't revalidate the project. Everything else counts, including types validators don't read today.
 */
export function affectsValidation(storageRelativePath: string): boolean {
  const segments = storageRelativePath.replace(/\\/g, "/").toLowerCase().split("/");
  if (segments.some((segment) => IGNORED_SEGMENTS.has(segment))) {
    return false;
  }
  const name = segments[segments.length - 1];
  const dot = name.lastIndexOf(".");
  return dot < 0 || !IGNORED_EXTENSIONS.has(name.substring(dot));
}

/** The Project events raised after its item set changes. */
export interface IProjectItemSetEvents {
  readonly onItemAdded: IEvent<any, any>;
  readonly onItemRemoved: IEvent<any, any>;
  readonly onPropertyChanged: IEvent<any, string>;
}

/**
 * Calls onChanged when the project finishes adding or removing items. Project re-infers items for created and
 * deleted files on a debounce timer after the storage event, so validation that should see the new item set has to
 * wait for these events rather than the raw storage event. Returns a function that unsubscribes.
 */
export function watchProjectItemSet(project: IProjectItemSetEvents, onChanged: () => void): () => void {
  const onPropertyChanged = (_sender: any, property: string) => {
    if (property === "items") {
      onChanged();
    }
  };
  const unsubscribers = [
    project.onItemAdded.subscribe(onChanged),
    project.onItemRemoved.subscribe(onChanged),
    project.onPropertyChanged.subscribe(onPropertyChanged),
  ];

  return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
}

export interface IValidationSummary {
  errorCount: number;
  warningCount: number;
  recommendationCount: number;
  /**
   * Validators that failed internally. When this is above zero validation is incomplete, so the absence of
   * errors doesn't mean the content is valid.
   */
  internalErrorCount: number;
  /** Issues in the active file, most severe first. */
  fileIssues: IValidationItem[];
  /** The most severe issues across the project, used when no file is active. */
  topIssues: IValidationItem[];
}

const ISSUE_RANK: { [type: number]: number } = {
  [InfoItemType.internalProcessingError]: 0,
  [InfoItemType.testCompleteFail]: 1,
  [InfoItemType.error]: 1,
  [InfoItemType.warning]: 2,
  [InfoItemType.recommendation]: 3,
};

function normalizePath(path: string, caseSensitive: boolean) {
  return pathKey(path.replace(/\\/g, "/").replace(/^\/+/, ""), caseSensitive);
}

/**
 * True when a validation item belongs to the file at relativePath (relative to the workspace folder). Pass the
 * folder's case rule (see getFolderCaseSensitivity); the platform default applies otherwise.
 */
export function isItemForFile(
  item: IValidationItem,
  relativePath: string,
  caseSensitive: boolean = DEFAULT_CASE_SENSITIVE
) {
  return (
    !!item.projectItemPath &&
    normalizePath(item.projectItemPath, caseSensitive) === normalizePath(relativePath, caseSensitive)
  );
}

/**
 * Counts issues across the project and picks the ones to show. relativePath is
 * the active file relative to the workspace folder, or undefined when no file is open.
 */
export function summarizeValidation(
  items: IValidationItem[],
  relativePath: string | undefined,
  maxIssues: number,
  caseSensitive: boolean = DEFAULT_CASE_SENSITIVE
): IValidationSummary {
  const issues = items
    .filter((item) => ISSUE_RANK[item.itemType] !== undefined)
    .sort((a, b) => ISSUE_RANK[a.itemType] - ISSUE_RANK[b.itemType]);

  return {
    errorCount: issues.filter((item) => ISSUE_RANK[item.itemType] === 1).length,
    warningCount: issues.filter((item) => item.itemType === InfoItemType.warning).length,
    recommendationCount: issues.filter((item) => item.itemType === InfoItemType.recommendation).length,
    internalErrorCount: issues.filter((item) => item.itemType === InfoItemType.internalProcessingError).length,
    fileIssues: relativePath ? issues.filter((item) => isItemForFile(item, relativePath, caseSensitive)) : [],
    topIssues: issues.slice(0, maxIssues),
  };
}

/** Issue type names reported to language model tools. Failed checks are reported as errors. */
export function getIssueTypeName(itemType: InfoItemType): string | undefined {
  switch (itemType) {
    case InfoItemType.internalProcessingError:
      return "internalProcessingError";
    case InfoItemType.error:
    case InfoItemType.testCompleteFail:
      return "error";
    case InfoItemType.warning:
      return "warning";
    case InfoItemType.recommendation:
      return "recommendation";
    default:
      return undefined;
  }
}

/** JSON result for the validateProject language model tool, built from the same summary as the other surfaces. */
export function buildValidationToolResult(items: IValidationItem[], maxIssues: number) {
  const summary = summarizeValidation(items, undefined, maxIssues);
  const internalErrors = summary.internalErrorCount;

  return {
    status: internalErrors > 0 ? "incomplete" : "complete",
    totalItems: items.length,
    errors: summary.errorCount,
    warnings: summary.warningCount,
    recommendations: summary.recommendationCount,
    internalErrors,
    ...(internalErrors > 0
      ? { message: "Some validators failed with an internal error, so not all content was checked." }
      : {}),
    topIssues: summary.topIssues.map((item) => ({
      type: getIssueTypeName(item.itemType),
      generator: item.generatorId,
      message: item.message,
      file: item.projectItemPath,
    })),
  };
}

/** One-line Markdown headline for a summary. Never reports a clean result when a validator failed. */
export function describeValidationSummary(summary: IValidationSummary): string {
  const { errorCount, warningCount, recommendationCount, internalErrorCount } = summary;
  const counts = `**${errorCount}** errors, **${warningCount}** warnings, and **${recommendationCount}** recommendations`;
  if (internalErrorCount > 0) {
    return (
      `⚠️ **Validation didn't complete:** ${internalErrorCount} validator(s) failed with an internal error, ` +
      `so some content wasn't checked. Found ${counts} in the content that was checked.`
    );
  }
  if (errorCount === 0 && warningCount === 0) {
    return "✅ **No errors or warnings found in the project.**";
  }
  return `The project has ${counts}.`;
}
