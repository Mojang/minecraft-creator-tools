// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import type { ICommandContext } from "./ICommandContext";
import { BufferedLogger } from "./Logger";
import { JsonProjectResults } from "./JsonProjectResults";

const RECORD = { schemaVersion: "1.0.0", command: "info", name: "alpha" };

function collector(projectCount: number, options: { perRecord?: boolean } = {}) {
  const log = new BufferedLogger();
  const context = { json: true, log, projects: new Array(projectCount).fill({}) } as Pick<
    ICommandContext,
    "json" | "log" | "projects"
  >;
  const results = new JsonProjectResults(context, "info", options);
  const printed = () => log.messages.filter((m) => m.level === "data").map((m) => JSON.parse(m.message));
  return { results, printed, log };
}

describe("JsonProjectResults", () => {
  it("prints one project's record as it is, when it's added, even if the project fails afterwards", async () => {
    const { results, printed } = collector(1);

    await results
      .track("alpha", async () => {
        results.add(RECORD);
        expect(printed()).to.deep.equal([RECORD]);
        throw new Error("launch failed");
      })
      .catch(() => undefined);
    results.fail("alpha", "ignored");
    results.emit();

    expect(printed()).to.deep.equal([RECORD]);
  });

  it("prints one envelope for two projects, with one outcome each, including failures it only logged", async () => {
    const { results, printed, log } = collector(2);

    await results.track("alpha", async () => results.add(RECORD));
    await results.track("beta", async () => log.error("Unknown item type 'x'."));
    results.emit();
    results.emit();

    expect(printed()).to.deep.equal([
      {
        schemaVersion: "1.0.0",
        command: "info",
        projectCount: 2,
        results: [RECORD, { project: "beta", success: false, error: "Unknown item type 'x'." }],
        failed: 1,
      },
    ]);
  });

  it("lists a project's record, not a second entry, when the project fails after adding it", async () => {
    const { results } = collector(2);

    await results
      .track("alpha", async () => {
        results.add(RECORD, { inEnvelope: { ...RECORD, project: "alpha" } });
        throw new Error("launch failed");
      })
      .catch(() => undefined);

    expect(results.document()).to.deep.include({
      results: [{ ...RECORD, project: "alpha", success: false, error: "launch failed" }],
      failed: 1,
    });
  });

  it("prints one envelope for one project with two worlds, and nothing for one project with none", () => {
    const twoWorlds = collector(1, { perRecord: true });
    twoWorlds.results.add(RECORD);
    twoWorlds.results.add(RECORD);
    twoWorlds.results.emit();
    const noWorlds = collector(1, { perRecord: true });
    noWorlds.results.emit();

    expect(twoWorlds.printed()).to.deep.equal([
      { schemaVersion: "1.0.0", command: "info", projectCount: 1, results: [RECORD, RECORD], failed: 0 },
    ]);
    expect(noWorlds.printed()).to.deep.equal([]);
  });
});
