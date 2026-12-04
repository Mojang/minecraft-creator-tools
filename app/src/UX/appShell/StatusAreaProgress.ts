// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * When the status area shows its progress bar (the pickaxe), and when it must re-render
 * to hide it.
 *
 * The bar shows while an operation is active. A validation progress message ("... (42%)")
 * also keeps it on screen for a short grace period after it arrives, so a quick validation
 * pass still registers. Nothing else re-renders the status area when that grace period
 * ends, so StatusArea schedules a re-render with `ProgressRecheckTimer`; without it the
 * bar stayed at "Validation complete (100%)" until the 20-second message fade-out.
 */

export const PROGRESS_GRACE_MS = 2000;

export interface IStatusProgressInput {
  hasActiveOperations: boolean;
  /** The latest status is a validation message carrying a percentage. */
  isValidationProgress: boolean;
  /** When the latest status arrived, in epoch milliseconds (0 if unknown). */
  lastStatusTime: number;
  now: number;
}

export interface IStatusProgressVisibility {
  showProgress: boolean;
  /** Milliseconds until `showProgress` changes without a new status; undefined if only a new status can change it. */
  recheckAfterMs?: number;
}

export function getStatusProgressVisibility(
  input: IStatusProgressInput,
  graceMs: number = PROGRESS_GRACE_MS
): IStatusProgressVisibility {
  if (input.hasActiveOperations) {
    return { showProgress: true };
  }

  if (!input.isValidationProgress) {
    return { showProgress: false };
  }

  const graceRemainingMs = graceMs - (input.now - input.lastStatusTime);
  if (graceRemainingMs <= 0) {
    return { showProgress: false };
  }

  return { showProgress: true, recheckAfterMs: graceRemainingMs };
}

export interface ITimerHost {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const globalTimers: ITimerHost = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

/**
 * Holds at most one pending re-render. Each `update` replaces the previous one, so a
 * newer status cancels the check scheduled for an older one; `dispose` cancels it on unmount.
 */
export class ProgressRecheckTimer {
  private _handle: unknown;

  constructor(
    private readonly _onRecheck: () => void,
    private readonly _timers: ITimerHost = globalTimers
  ) {}

  get isPending(): boolean {
    return this._handle !== undefined;
  }

  update(recheckAfterMs: number | undefined): void {
    this.dispose();

    if (recheckAfterMs === undefined) {
      return;
    }

    this._handle = this._timers.setTimeout(() => {
      this._handle = undefined;
      this._onRecheck();
    }, recheckAfterMs);
  }

  dispose(): void {
    if (this._handle !== undefined) {
      this._timers.clearTimeout(this._handle);
      this._handle = undefined;
    }
  }
}
