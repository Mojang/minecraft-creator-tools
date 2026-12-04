// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import {
  getStatusProgressVisibility,
  IStatusProgressInput,
  IStatusProgressVisibility,
  ITimerHost,
  PROGRESS_GRACE_MS,
  ProgressRecheckTimer,
} from "./StatusAreaProgress";

const now = 1_000_000;

describe("getStatusProgressVisibility", () => {
  const cases: { name: string; input: IStatusProgressInput; expected: IStatusProgressVisibility }[] = [
    {
      name: "shows while an operation is active, with no timed recheck",
      input: { hasActiveOperations: true, isValidationProgress: false, lastStatusTime: now - 60_000, now },
      expected: { showProgress: true },
    },
    {
      name: "shows a fresh validation progress message and rechecks when the grace period ends",
      input: { hasActiveOperations: false, isValidationProgress: true, lastStatusTime: now - 500, now },
      expected: { showProgress: true, recheckAfterMs: PROGRESS_GRACE_MS - 500 },
    },
    {
      name: "hides a validation progress message once the grace period has passed",
      input: { hasActiveOperations: false, isValidationProgress: true, lastStatusTime: now - PROGRESS_GRACE_MS, now },
      expected: { showProgress: false },
    },
    {
      name: "hides when the latest status isn't validation progress",
      input: { hasActiveOperations: false, isValidationProgress: false, lastStatusTime: now, now },
      expected: { showProgress: false },
    },
  ];

  for (const { name, input, expected } of cases) {
    it(name, () => {
      expect(getStatusProgressVisibility(input)).to.deep.equal(expected);
    });
  }
});

class FakeTimers implements ITimerHost {
  private _nextHandle = 1;
  readonly pending = new Map<number, { callback: () => void; ms: number }>();

  setTimeout(callback: () => void, ms: number): unknown {
    const handle = this._nextHandle++;
    this.pending.set(handle, { callback, ms });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  fireAll(): void {
    const due = [...this.pending.entries()];
    this.pending.clear();
    for (const [, timer] of due) {
      timer.callback();
    }
  }
}

describe("ProgressRecheckTimer", () => {
  it("re-renders once when the scheduled recheck is due", () => {
    const timers = new FakeTimers();
    let rechecks = 0;
    const recheck = new ProgressRecheckTimer(() => rechecks++, timers);

    recheck.update(1500);
    expect([...timers.pending.values()].map((t) => t.ms)).to.deep.equal([1500]);

    timers.fireAll();
    expect(rechecks).to.equal(1);
    expect(recheck.isPending).to.equal(false);
  });

  it("keeps at most one pending recheck: a newer status replaces it, and one that needs none cancels it", () => {
    const timers = new FakeTimers();
    const recheck = new ProgressRecheckTimer(() => {}, timers);

    recheck.update(1500);
    recheck.update(2000);
    expect([...timers.pending.values()].map((t) => t.ms)).to.deep.equal([2000]);

    recheck.update(undefined);
    expect(timers.pending.size).to.equal(0);
    expect(recheck.isPending).to.equal(false);
  });

  it("cancels the pending recheck on dispose, so it can't fire after unmount", () => {
    const timers = new FakeTimers();
    let rechecks = 0;
    const recheck = new ProgressRecheckTimer(() => rechecks++, timers);

    recheck.update(1500);
    recheck.dispose();
    timers.fireAll();

    expect(rechecks).to.equal(0);
  });
});
