// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import SecurityUtilities from "./SecurityUtilities";

describe("SecurityUtilities path segments", function () {
  it("accepts only names every platform opens as themselves", function () {
    const safe = ["my_bp", "My Pack (v1.2)", " leading space", "...hidden", "pack.v2", "console", "con_pack"];
    const unsafe = [
      "",
      ".",
      "..",
      " .. ", // trims to ".."
      ".. ", // Windows drops the trailing space
      "pack.", // Windows opens "pack"
      "a/b",
      "..\\escape",
      "C:",
      "pack:stream",
      "what?",
      "tab\there",
      "nul\0byte",
      "CON",
      "nul.json",
      "com1 .bp", // Windows ignores the space before the extension
      "lpt¹",
      "c1\u009bcontrol",
      "x".repeat(256),
      "é".repeat(128), // 128 characters, 256 bytes in UTF-8
    ];

    for (const name of safe) {
      expect(SecurityUtilities.isSafePathSegment(name), JSON.stringify(name)).to.equal(true);
    }
    for (const name of unsafe) {
      expect(SecurityUtilities.isSafePathSegment(name), JSON.stringify(name)).to.equal(false);
    }
  });

  it("makes a display name into a safe folder name, or uses the fallback", function () {
    const cases: [string, string][] = [
      ["My World - Dec 06 11:34", "My World - Dec 06 11_34"],
      ["../../escape", ".._.._escape"],
      ["trailing dots...", "trailing dots"],
      ["..", "world"],
      [" .. ", "world"],
      ["nul", "world"],
      ["", "world"],
    ];

    for (const [name, expected] of cases) {
      expect(SecurityUtilities.toSafePathSegment(name, "world"), JSON.stringify(name)).to.equal(expected);
    }
  });

  it("keeps made-safe names within 255 bytes, cut between characters", function () {
    const utf8Length = (text: string) => new TextEncoder().encode(text).length;

    for (const name of ["é".repeat(200), "名".repeat(100) + ":", "🙂".repeat(80) + "?"]) {
      for (const safe of [
        SecurityUtilities.toSafePathSegment(name, "world"),
        SecurityUtilities.toDistinctSafePathSegment(name, "project"),
      ]) {
        expect(utf8Length(safe), safe).to.be.at.most(255);
        expect(SecurityUtilities.isSafePathSegment(safe), safe).to.equal(true);
        // A character cut in half wouldn't survive encoding to UTF-8 and back.
        expect(new TextDecoder().decode(new TextEncoder().encode(safe))).to.equal(safe);
      }
    }
  });

  it("keeps names that would make the same safe folder name apart", function () {
    const changed = SecurityUtilities.toDistinctSafePathSegment("Mob Pack: Halloween", "project");

    expect(changed).to.match(/^Mob Pack_ Halloween_[0-9a-f]{8}$/);
    expect(SecurityUtilities.toDistinctSafePathSegment("Mob Pack_ Halloween", "project")).to.equal(
      "Mob Pack_ Halloween"
    );
    expect(SecurityUtilities.toDistinctSafePathSegment("Mob Pack? Halloween", "project")).to.not.equal(changed);
    expect(SecurityUtilities.isSafePathSegment(SecurityUtilities.toDistinctSafePathSegment("..", "project"))).to.equal(
      true
    );
  });
});
