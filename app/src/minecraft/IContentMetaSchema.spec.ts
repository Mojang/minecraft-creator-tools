// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { CONTENT_NAMESPACE_PATTERN, toContentNamespace } from "./IContentMetaSchema";

describe("Content namespaces", () => {
  it("turns a creator's name into a namespace generated content can use", () => {
    expect(toContentNamespace("José Smith!")).to.equal("jose_smith");
    expect(toContentNamespace("李明")).to.equal("custom");
    expect(toContentNamespace("Minecraft")).to.equal("custom");
  });

  it("rejects namespaces that can't go into paths, identifiers, and scripts", () => {
    for (const namespace of ['demo"x', "a..b", "MINECRAFT", "minecon", ".hidden", "with space"]) {
      expect(CONTENT_NAMESPACE_PATTERN.test(namespace), namespace).to.equal(false);
    }
    expect(CONTENT_NAMESPACE_PATTERN.test("My_Mod.v2-beta")).to.equal(true);
  });
});
