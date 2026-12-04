// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import ValidationCache, {
  affectsValidation,
  buildValidationToolResult,
  describeValidationSummary,
  IValidatable,
  IValidationItem,
  summarizeValidation,
  waitForProjectValidation,
  watchProjectItemSet,
} from "./ValidationCache";
import { InfoItemType } from "../info/IInfoItemData";
import { EventDispatcher } from "ste-events";

class FakeInfoSet implements IValidatable {
  completedGeneration = false;
  items: IValidationItem[] = [];
  runs: (boolean | undefined)[] = [];
  private _finish?: () => void;
  private _fail?: () => void;

  generateForProject(force?: boolean) {
    this.runs.push(force);
    return new Promise<void>((resolve, reject) => {
      this._finish = () => {
        this.completedGeneration = true;
        resolve();
      };
      this._fail = () => reject(new Error("validator crashed"));
    });
  }

  finish() {
    this._finish?.();
  }

  fail() {
    this._fail?.();
  }
}

const never = new Promise<void>(() => {});

describe("ValidationCache", () => {
  it("doesn't report a run invalidated while it ran as current", async () => {
    const cache = new ValidationCache();
    const infoSet = new FakeInfoSet();

    expect(await cache.waitForResults(infoSet, 0, never)).to.equal("running");
    cache.markStale(infoSet);
    const joined = cache.waitForResults(infoSet, 20, never);
    infoSet.finish();
    expect(await joined).to.equal("running");
    expect(infoSet.runs).to.deep.equal([false, true]);

    const refreshed = cache.waitForResults(infoSet, undefined, never);
    infoSet.finish();
    expect(await refreshed).to.equal("ready");
  });

  it("ends a wait for a project forgotten while it validated, without tracking or rerunning it", async () => {
    const cache = new ValidationCache();
    const infoSet = new FakeInfoSet();

    const waiting = cache.waitForResults(infoSet, undefined, never);
    cache.markStale(infoSet);
    cache.forget(infoSet);

    expect(await waiting).to.equal("cancelled");
    infoSet.finish();
    await Promise.resolve();
    expect(cache.has(infoSet)).to.equal(false);
    expect(infoSet.runs).to.have.length(1);
  });

  it("returns while a long run continues, then reuses its results until content changes", async () => {
    const cache = new ValidationCache();
    const infoSet = new FakeInfoSet();

    expect(await cache.waitForResults(infoSet, 5, never)).to.equal("running");
    expect(await cache.waitForResults(infoSet, 5, never)).to.equal("running");
    expect(infoSet.runs).to.deep.equal([false]);

    infoSet.finish();
    expect(await cache.waitForResults(infoSet, 5, never)).to.equal("ready");
    expect(infoSet.runs).to.have.length(1);

    cache.markAllStale();
    const rerun = cache.waitForResults(infoSet, undefined, never);
    infoSet.finish();
    expect(await rerun).to.equal("ready");
    expect(infoSet.runs).to.deep.equal([false, true]);
  });

  it("revalidates only the project whose content changed", async () => {
    const cache = new ValidationCache();
    const changed = new FakeInfoSet();
    const unrelated = new FakeInfoSet();

    for (const infoSet of [changed, unrelated]) {
      const run = cache.waitForResults(infoSet, undefined, never);
      infoSet.finish();
      await run;
    }

    cache.markStale(changed);
    const rerun = cache.waitForResults(changed, undefined, never);
    changed.finish();
    await rerun;
    expect(await cache.waitForResults(unrelated, 5, never)).to.equal("ready");

    expect(changed.runs).to.deep.equal([false, true]);
    expect(unrelated.runs).to.deep.equal([false]);
  });

  it("retries after a failed refresh instead of reporting the previous results as current", async () => {
    const cache = new ValidationCache();
    const infoSet = new FakeInfoSet();

    const first = cache.waitForResults(infoSet, undefined, never);
    infoSet.finish();
    await first;

    // A refresh that fails must not leave the old results looking current.
    cache.markAllStale();
    const failed = cache.waitForResults(infoSet, undefined, never);
    infoSet.fail();
    await failed.then(
      () => expect.fail("expected the failed refresh to reject"),
      () => undefined
    );

    // The retry also fails, after a save during it; that save's invalidation must survive too.
    const retry = cache.waitForResults(infoSet, 5, never);
    cache.markAllStale();
    infoSet.fail();
    await retry.then(
      () => expect.fail("expected the failed retry to reject"),
      () => undefined
    );

    expect(await cache.waitForResults(infoSet, 5, never)).to.equal("running");
    expect(await cache.waitForResults(infoSet, 5, never)).to.equal("running");
    infoSet.finish();
    expect(await cache.waitForResults(infoSet, 5, never)).to.equal("ready");
    expect(infoSet.runs).to.deep.equal([false, true, true, true]);
  });

  it("stops waiting when the request is cancelled", async () => {
    const infoSet = new FakeInfoSet();
    expect(await new ValidationCache().waitForResults(infoSet, 1000, Promise.resolve())).to.equal("cancelled");
  });

  it("bounds project loading and validation with one budget and cancellation", async () => {
    const cache = new ValidationCache();
    const infoSet = new FakeInfoSet();
    let finishLoad!: (project: FakeInfoSet) => void;
    const load = new Promise<FakeInfoSet>((resolve) => (finishLoad = resolve));
    const listeners: (() => void)[] = [];
    let disposed = 0;
    const token = {
      isCancellationRequested: false,
      onCancellationRequested: (listener: () => void) => {
        listeners.push(listener);
        return { dispose: () => disposed++ };
      },
    };
    const request = (waitMs: number) =>
      waitForProjectValidation(
        cache,
        () => load,
        (p) => p,
        waitMs,
        token
      );

    const cancelled = request(1000);
    listeners[0]();
    expect((await cancelled).status).to.equal("cancelled");

    const started = Date.now();
    expect((await request(20)).status).to.equal("running");
    expect(Date.now() - started).to.be.below(500);

    finishLoad(infoSet);
    const ready = request(1000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    infoSet.finish();
    const result = await ready;
    expect(result.status).to.equal("ready");
    expect(infoSet.runs).to.have.length(1);
    expect(disposed).to.equal(3);
  });

  it("revalidates after a delayed item re-inference, even when a run started before it finished", async () => {
    const cache = new ValidationCache();
    const infoSet = new FakeInfoSet();
    const project = {
      itemAdded: new EventDispatcher<any, any>(),
      get onItemAdded() {
        return this.itemAdded.asEvent();
      },
      onItemRemoved: new EventDispatcher<any, any>().asEvent(),
      onPropertyChanged: new EventDispatcher<any, string>().asEvent(),
    };
    let refreshes = 0;
    watchProjectItemSet(project, () => {
      cache.markAllStale();
      refreshes++;
    });

    const first = cache.waitForResults(infoSet, undefined, never);
    infoSet.finish();
    await first;

    // A file is created and a request validates before the project has re-inferred its items.
    cache.markAllStale();
    const early = cache.waitForResults(infoSet, undefined, never);
    project.itemAdded.dispatch(project, {});
    infoSet.finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(refreshes).to.equal(1);

    // The early request waits through the refresh instead of returning the pre-inference results.
    infoSet.finish();
    expect(await early).to.equal("ready");
    expect(infoSet.runs).to.deep.equal([false, true, true]);
  });
});

describe("affectsValidation", () => {
  it("ignores docs and source control files but not pack content", () => {
    const paths = ["/BP/entities/a.json", "/BP/scripts/main.ts", "/RP/textures/a.png", "/README.md", "/.git/index"];
    expect(paths.map(affectsValidation)).to.deep.equal([true, true, true, false, false]);
  });
});

describe("summarizeValidation", () => {
  it("counts project issues and lists the active file's issues, most severe first", () => {
    const items: IValidationItem[] = [
      { itemType: InfoItemType.recommendation, generatorId: "R", projectItemPath: "/RP/entity/a.json" },
      { itemType: InfoItemType.info, generatorId: "I", projectItemPath: "/RP/entity/a.json" },
      { itemType: InfoItemType.error, generatorId: "E", projectItemPath: "/RP/entity/a.json" },
      { itemType: InfoItemType.warning, generatorId: "W", projectItemPath: "/BP/items/b.json" },
    ];

    const summary = summarizeValidation(items, "RP\\entity\\A.json", 10, false);

    expect([summary.errorCount, summary.warningCount, summary.recommendationCount]).to.deep.equal([1, 1, 1]);
    expect(summary.fileIssues.map((i) => i.generatorId)).to.deep.equal(["E", "R"]);
    expect(summary.topIssues.map((i) => i.generatorId)).to.deep.equal(["E", "W", "R"]);
  });

  it("keeps issues for case-distinct files separate on a case-sensitive file system", () => {
    const items: IValidationItem[] = [
      { itemType: InfoItemType.error, generatorId: "Upper", projectItemPath: "/BP/items/Foo.json" },
      { itemType: InfoItemType.error, generatorId: "Lower", projectItemPath: "/BP/items/foo.json" },
    ];
    const fileIssues = (caseSensitive: boolean) =>
      summarizeValidation(items, "BP/items/foo.json", 10, caseSensitive).fileIssues.map((i) => i.generatorId);

    expect(fileIssues(true)).to.deep.equal(["Lower"]);
    expect(fileIssues(false)).to.deep.equal(["Upper", "Lower"]);
  });

  it("reports an internal validator failure as incomplete, never as clean", () => {
    const summary = summarizeValidation(
      [{ itemType: InfoItemType.internalProcessingError, generatorId: "X", projectItemPath: "/BP/a.json" }],
      undefined,
      10
    );

    expect([summary.errorCount, summary.internalErrorCount]).to.deep.equal([0, 1]);
    expect(summary.topIssues.map((i) => i.generatorId)).to.deep.equal(["X"]);
    expect(describeValidationSummary(summary)).to.contain("didn't complete").and.not.contain("No errors");
  });

  it("reports a failed check as an error in the language model tool result", () => {
    const result = buildValidationToolResult(
      [
        {
          itemType: InfoItemType.testCompleteFail,
          generatorId: "T",
          message: "Check failed",
          projectItemPath: "/BP/a.json",
        },
      ],
      20
    );

    expect([result.status, result.errors]).to.deep.equal(["complete", 1]);
    expect(result.topIssues).to.deep.equal([
      { type: "error", generator: "T", message: "Check failed", file: "/BP/a.json" },
    ]);
  });
});
