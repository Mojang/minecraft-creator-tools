// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Process test: each case forks testfixtures/worldValidationFixture.js, which stands in for the
// real world-validation child so the host-side lifecycle is tested without a world.

import { expect } from "chai";
import * as path from "path";
import { runWorldValidationProcess, WorldValidationOutcome } from "./WorldValidationProcess";

const FIXTURE = path.join(__dirname, "testfixtures", "worldValidationFixture.js");

function run(mode: string, options?: { signal?: AbortSignal; onProgress?: (message: string) => void }) {
  return runWorldValidationProcess({
    modulePath: FIXTURE,
    folderPath: mode,
    contentRoot: "",
    signal: options?.signal,
    onProgress: options?.onProgress,
  });
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number) {
  for (let i = 0; i < 100 && isRunning(pid); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  return !isRunning(pid);
}

describe("WorldValidationProcess", () => {
  it("reports progress and resolves with the child's result", async () => {
    const progress: string[] = [];
    const outcome = await run("result", { onProgress: (message) => progress.push(message) });

    expect(progress).to.deep.equal(["Scanning world"]);
    expect(outcome).to.deep.equal({
      status: "completed",
      items: [{ itemType: 1, generatorId: "WORLDDATA", message: "Unexpected command", projectItemPath: "/db" }],
    });
  });

  it("kills the child when cancelled", async () => {
    const abort = new AbortController();
    let pid = 0;

    const outcome = await run("hang", {
      signal: abort.signal,
      onProgress: (message) => {
        pid = Number(message);
        abort.abort();
      },
    });

    expect(outcome).to.deep.equal({ status: "cancelled" });
    expect(pid).to.be.greaterThan(0);
    expect(await waitForExit(pid)).to.equal(true);
  });

  it("turns a crash or running out of memory into a failure, and later runs still work", async () => {
    const crash = (await run("crash")) as Extract<WorldValidationOutcome, { status: "failed" }>;

    expect(crash.status).to.equal("failed");
    expect(crash.outOfMemory).to.equal(false);
    expect(crash.message).to.contain("exited with code 3");
    expect(crash.message).to.contain("Something went wrong in the scan");

    const oom = (await run("oom")) as Extract<WorldValidationOutcome, { status: "failed" }>;

    expect(oom.status).to.equal("failed");
    expect(oom.outOfMemory).to.equal(true);

    expect((await run("result")).status).to.equal("completed");
  });
});
