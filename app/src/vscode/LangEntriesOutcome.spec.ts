// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { describeLangEntriesOutcome } from "./LangEntriesOutcome";

describe("describeLangEntriesOutcome", () => {
  it("applies a language registration even when no entries are added", () => {
    const outcome = describeLangEntriesOutcome(0, ["en_US"]);
    expect(outcome.apply).to.equal(true);
    expect(outcome.summary).to.contain("No localization entries were missing").and.contain("en_US");
    expect(describeLangEntriesOutcome(0, [])).to.deep.equal({
      apply: false,
      summary: "Every custom entity, block, and item already has a localized name",
    });
  });
});
