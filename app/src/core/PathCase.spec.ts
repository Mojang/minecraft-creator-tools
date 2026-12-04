// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { detectCaseSensitivity, isUnder } from "./PathCase";

describe("isUnder", () => {
  it("contains descendants of nested and file system roots, but not the root itself", () => {
    expect(isUnder("/a/b/c.json", "/a/b", true)).to.equal(true);
    expect(isUnder("/a/bc.json", "/a/b", true)).to.equal(false);
    expect(isUnder("/a/b.json", "/", true)).to.equal(true);
    expect(isUnder("c:/Pack/b.json", "C:/", false)).to.equal(true);
    expect(isUnder("c:/Pack/b.json", "C:/", true)).to.equal(false);
    expect(isUnder("/", "/", true)).to.equal(false);
    expect(isUnder("C:/", "C:/", false)).to.equal(false);
  });
});

describe("detectCaseSensitivity", () => {
  it("reads the case rule from the file system, falling back only when it can't probe", async () => {
    const entries = ["/vol/Projects/MyPack"];
    const insensitive = async (p: string) =>
      entries.some((e) => e.toLowerCase() === p.toLowerCase()) ? "1" : undefined;
    const sensitive = async (p: string) => (entries.includes(p) ? "1" : undefined);

    expect(await detectCaseSensitivity("/vol/Projects/MyPack/", insensitive, true)).to.equal(false);
    expect(await detectCaseSensitivity("/vol/Projects/MyPack", sensitive, false)).to.equal(true);
    expect(await detectCaseSensitivity("/vol/Projects/Missing", sensitive, false)).to.equal(false);
    expect(await detectCaseSensitivity("/vol/Projects/123", sensitive, false)).to.equal(false);
  });

  it("uses the parent listing when metadata identities can't tell case twins apart", async () => {
    const sameMetadata = async () => "dir:0:0:0";

    const twins = async () => ["Pack", "PacK"];
    expect(await detectCaseSensitivity("/vol/Pack", sameMetadata, false, twins)).to.equal(true);

    const canonicalOnly = async () => ["Pack"];
    expect(await detectCaseSensitivity("/vol/Pack", sameMetadata, true, canonicalOnly)).to.equal(false);
  });
});
