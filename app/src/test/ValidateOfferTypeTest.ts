/**
 * How `validate` handles --offer-type, tested in process with a mock worker pool
 * (stubs/cli/MockCommandContext.ts). The offer type only means something to the marketplace suite,
 * so it's rejected with any other suite rather than silently ignored.
 */

import { assert } from "chai";
import "../app/Project";
import type Project from "../app/Project";
import { ErrorCodes } from "../cli/core/ICommandContext";
import { validateCommand } from "../cli/commands/validate/ValidateCommand";
import LocalEnvironment from "../local/LocalEnvironment";
import { createMockContext, MockLogger, MockWorkerPool } from "./stubs/cli/MockCommandContext";

const project = { name: "pkg", localFolderPath: "/mock/pkg.zip", containerName: "pkg.zip" } as unknown as Project;

async function run(suite: string) {
  const log = new MockLogger();
  const pool = new MockWorkerPool(() => ({ success: true, result: [] }));
  const context = createMockContext({
    log,
    workerPool: pool,
    projects: [project],
    projectCount: 1,
    localEnv: { displayInfo: false, logToStdError: false } as unknown as LocalEnvironment,
    validation: { suite, outputMci: false, aggregateReports: false, warnOnly: false },
    commandOptions: { offerType: "world" },
  });

  await validateCommand.execute(context);
  return { context, log, pool };
}

describe("validate --offer-type", () => {
  it("is rejected outside the marketplace suite, before any validation runs", async () => {
    const { context, log, pool } = await run("main");

    assert.equal(context.exitCode, ErrorCodes.INIT_ERROR);
    assert.isTrue(log.hasMessage("error", "--offer-type only applies to the marketplace suite"));
    assert.lengthOf(pool.calls, 0);
  });

  it("is passed to the validation worker with the marketplace suite", async () => {
    const { pool } = await run("marketplace");

    assert.lengthOf(pool.calls, 1);
    assert.deepInclude((pool.calls[0].task.args as any).arguments, { suite: "marketplace", offerType: "world" });
  });
});
