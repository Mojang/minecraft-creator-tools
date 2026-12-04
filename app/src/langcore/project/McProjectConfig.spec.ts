// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import "mocha";
import { parseMcIgnore } from "./McProjectConfig";

describe("parseMcIgnore", () => {
  const cases: { patterns: string; caseSensitive: boolean; ignored: string[]; kept: string[] }[] = [
    {
      patterns: "[Bb][Pp]/**",
      caseSensitive: true,
      ignored: ["BP/a.json", "bp/a.json", "Bp\\functions\\x.mcfunction"],
      kept: ["RP/a.json", "BPX/a.json", "pack/BP/a.json"],
    },
    {
      patterns: "[a-c][p]/**",
      caseSensitive: true,
      ignored: ["bp/a.json"],
      kept: ["BP/a.json", "dp/a.json"],
    },
    {
      patterns: "[a-c][p]/**",
      caseSensitive: false,
      ignored: ["bp/a.json", "BP/a.json"],
      kept: ["dp/a.json", "pack/BP/a.json"],
    },
    { patterns: "[!a-c]x.txt", caseSensitive: true, ignored: ["dx.txt"], kept: ["bx.txt", "/x.txt"] },
    {
      patterns: "**/*.{tmp,bak}",
      caseSensitive: true,
      ignored: ["a.tmp", "deep/dir/b.bak"],
      kept: ["a.tmpx", "a.txt", "a.{tmp,bak}"],
    },
    { patterns: "{a,b{c,d}}.json", caseSensitive: true, ignored: ["a.json", "x/bd.json"], kept: ["b.json"] },
    { patterns: "BP/**/temp", caseSensitive: true, ignored: ["BP/temp/a", "BP/x/y/temp"], kept: ["RP/temp/a"] },
    { patterns: "/dist\n*.log", caseSensitive: true, ignored: ["dist/a", "x/y.log"], kept: ["src/dist/a"] },
    { patterns: "build/", caseSensitive: true, ignored: ["nested/build/out.json"], kept: ["builder/out.json"] },
    { patterns: "*.tmp\n!keep.tmp", caseSensitive: true, ignored: ["a/b.tmp"], kept: ["x/keep.tmp"] },
  ];

  it("matches Blockception-compatible glob patterns", () => {
    for (const { patterns, caseSensitive, ignored, kept } of cases) {
      const ignore = parseMcIgnore(patterns, caseSensitive);
      for (const path of ignored) {
        expect(ignore.isIgnored(path), `${patterns} (caseSensitive=${caseSensitive}) ignores ${path}`).to.equal(true);
      }
      for (const path of kept) {
        expect(ignore.isIgnored(path), `${patterns} (caseSensitive=${caseSensitive}) keeps ${path}`).to.equal(false);
      }
    }
  });

  it("skips a malformed pattern, reports it by line, and keeps the other patterns", () => {
    const ignore = parseMcIgnore("*.tmp\n# comment\n[z-a]\n!keep.tmp");

    expect(ignore.isIgnored("a/b.tmp")).to.equal(true);
    expect(ignore.isIgnored("a/keep.tmp")).to.equal(false);
    expect(ignore.isIgnored("z")).to.equal(false);
    expect(ignore.patternCount).to.equal(2);
    expect(ignore.errors.map((e) => e.line)).to.deep.equal([2]);
    expect(ignore.errors[0].message).to.contain('"z-a"');
  });

  it("matches a pattern with many globstars against a long path without backtracking", () => {
    const ignore = parseMcIgnore("**a**a**a**a**a**a**a**a**a!");
    const path = "a".repeat(1000);

    // A backtracking matcher takes exponential time here; this one takes a few milliseconds. The bound is loose so
    // a busy test machine doesn't fail it.
    const started = Date.now();
    expect(ignore.isIgnored(path)).to.equal(false);
    expect(ignore.isIgnored(path + "!")).to.equal(true);
    expect(Date.now() - started).to.be.lessThan(2000);
  });
});
