// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { mergeLangAppend } from "./LangAppendMerge";

describe("mergeLangAppend", () => {
  it("appends only the planned keys the current text doesn't have yet", () => {
    const current = "## Names\r\nentity.demo:a.name=Mine";
    const planned = "\nentity.demo:a.name=A\nentity.demo:b.name=B\n";
    expect(mergeLangAppend(current, planned)).to.deep.equal({
      text: "\r\nentity.demo:b.name=B\r\n",
      insertedCount: 1,
    });
  });

  it("appends nothing when every planned key is already present", () => {
    expect(mergeLangAppend("entity.demo:a.name=Mine\n", "\nentity.demo:a.name=A\n")).to.deep.equal({
      text: "",
      insertedCount: 0,
    });
  });
});
