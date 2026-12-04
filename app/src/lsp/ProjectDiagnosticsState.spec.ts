// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Project-scan diagnostics for closed files are recomputed from an asynchronous disk read, so a read that
 * finishes late must not publish over a newer result or bring back diagnostics for a deleted file.
 */

import { expect } from "chai";
import { ProjectDiagnosticsState } from "./ProjectDiagnosticsState";

const URI = "file:///project/BP/entities/ghost.json";

/** Mirrors the server's recompute: take a token, await the read, then publish only if still current. */
function recompute(state: ProjectDiagnosticsState, read: Promise<string>, published: string[]) {
  const generation = state.beginPublish(URI);
  return read.then((result) => {
    if (state.canPublish(URI, generation)) published.push(result);
  });
}

function deferred() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((r) => (resolve = r));
  return { promise, resolve };
}

describe("ProjectDiagnosticsState", () => {
  it("drops a pending read when the file is deleted", async () => {
    const state = new ProjectDiagnosticsState();
    state.recordScan([URI]);
    const published: string[] = [];
    const read = deferred();
    const pending = recompute(state, read.promise, published);

    state.forget(URI);
    published.push("");
    read.resolve("stale problems");
    await pending;

    expect(published).to.deep.equal([""]);
  });

  it("publishes only the newest of overlapping reads", async () => {
    const state = new ProjectDiagnosticsState();
    state.recordScan([URI]);
    const published: string[] = [];
    const older = deferred();
    const newer = deferred();
    const pending = [recompute(state, older.promise, published), recompute(state, newer.promise, published)];

    newer.resolve("newer");
    older.resolve("older");
    await Promise.all(pending);

    expect(published).to.deep.equal(["newer"]);
  });

  it("drops a scan's pending read, and leaves the file unscanned, when it is deleted mid-scan", async () => {
    const state = new ProjectDiagnosticsState();
    const read = deferred();
    const generation = state.beginPublish(URI);
    const pending = read.promise.then(() => state.isCurrent(URI, generation));

    state.forget(URI);
    read.resolve("stale problems");

    expect(await pending).to.equal(false);
    expect(state.hasToken(URI)).to.equal(false);
  });

  it("keeps scanned files, forgets deleted ones, and returns stale files on a re-scan", () => {
    const state = new ProjectDiagnosticsState();
    expect(state.recordScan(["a", "b", "c"])).to.deep.equal([]);
    state.forget("c");
    expect(state.isScanned("c")).to.equal(false);
    expect(state.recordScan(["a"], (uri) => uri === "open")).to.deep.equal(["b"]);
    // A scan that stopped early adds to the last results rather than clearing files it didn't reach.
    expect(state.addScanned(["d"])).to.deep.equal([]);
    expect(["a", "d"].every((uri) => state.isScanned(uri))).to.equal(true);
  });

  it("recomputes closed scanned files after a settings or index change and drops newly excluded ones", () => {
    const state = new ProjectDiagnosticsState();
    state.recordScan(["closed", "open", "ignored"]);
    const plan = state.planRefresh(
      (uri) => uri === "open",
      (uri) => uri === "ignored"
    );
    expect(plan).to.deep.equal({ recompute: ["closed"], clear: ["ignored"] });
    expect(state.isScanned("ignored")).to.equal(false);
    expect(state.isScanned("open")).to.equal(true);
  });

  it("forgets only a removed folder's files, including ones a running scan published but hasn't recorded", () => {
    const state = new ProjectDiagnosticsState();
    state.recordScan(["/a/x", "/a/open", "/b/y"]);
    state.beginPublish("/a/pending");
    const removedA = (uri: string) => uri.startsWith("/a/");

    expect(state.forgetWhere(removedA, (uri) => uri === "/a/open")).to.deep.equal(["/a/x", "/a/pending"]);
    expect(state.hasToken("/a/pending")).to.equal(false);
    expect(
      state.planRefresh(
        () => false,
        () => false
      )
    ).to.deep.equal({ recompute: ["/b/y"], clear: [] });
  });
});
