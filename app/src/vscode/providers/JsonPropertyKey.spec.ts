// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { isAtJsonPropertyKey } from "./JsonPropertyKey";

describe("isAtJsonPropertyKey", () => {
  it("checks the occurrence under the cursor when the same word is both a key and a value on one line", () => {
    const text = '{"minecraft:zombie":{},"type":"minecraft:zombie"}';
    const keyOffset = text.indexOf("minecraft:zombie") + 3;
    const valueOffset = text.lastIndexOf("minecraft:zombie") + 3;

    expect([isAtJsonPropertyKey(text, keyOffset), isAtJsonPropertyKey(text, valueOffset)]).to.deep.equal([true, false]);
  });
});
