// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Script lang key references: a translate property counts only inside a RawMessage written straight into a
 * @minecraft/server call that takes one, so renaming a .lang key leaves unrelated translate properties alone.
 */

import { expect } from "chai";
import { findReferenceRanges } from "./BedrockLanguageService";

const KEY = "entity.test:ghost.name";
const IMPORT = `import { world } from "@minecraft/server";`;
const UNRELATED = [
  `const config = { translate: "${KEY}" };`,
  `register({ translate: "${KEY}" }); helper.sendMessage({ translate: "${KEY}" });`,
  `world.sendMessage(config); const nested = { label: { rawtext: [{ translate: "${KEY}" }] } };`,
  `world.getPlayers()[0].onScreenDisplay.setTitle("x", { translate: "${KEY}" });`,
];

describe("Script localization references", () => {
  const cases: [name: string, lines: string[], expected: string[]][] = [
    [
      "RawMessages in proven @minecraft/server calls",
      [
        IMPORT,
        ...UNRELATED,
        `world.sendMessage({ rawtext: [{ text: "a" }, { "translate": "${KEY}", with: { rawtext: [{ translate: "${KEY}" }] } }] });`,
        `world.getPlayers()[0].onScreenDisplay.setTitle({ translate: "${KEY}" }, { subtitle: { translate: "${KEY}" } });`,
      ],
      ["5:61", "5:118", "6:61", "6:114"],
    ],
    ["no @minecraft/server import", [`world.sendMessage({ translate: "${KEY}" });`, ...UNRELATED], []],
  ];
  for (const [name, lines, expected] of cases) {
    it(`finds lang keys only in ${name}`, () => {
      const ranges = findReferenceRanges("langKey", KEY, "/ws/BP/scripts/main.js", lines.join("\n"));
      expect(ranges.map((r) => `${r.start.line}:${r.start.character}`)).to.have.members(expected);
      for (const r of ranges) expect(lines[r.start.line].substring(r.start.character, r.end.character)).to.equal(KEY);
    });
  }
});
