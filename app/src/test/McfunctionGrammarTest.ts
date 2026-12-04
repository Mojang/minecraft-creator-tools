// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * McfunctionGrammarTest - keeps the VS Code mcfunction TextMate grammar's selector rule in step with the
 * selectors the language service accepts (SELECTOR_TYPES). The grammar's selector patterns are also valid
 * JavaScript regular expressions, so they're checked here without a TextMate engine. Also checks that the
 * extension's grammars don't inject into plain JSON.
 */

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";

import { SELECTOR_TYPES } from "../langcore/mcfunction/CommandParser";
import TestPaths from "./TestPaths";

describe("mcfunction grammar selectors", () => {
  const grammar = JSON.parse(
    fs.readFileSync(path.join(TestPaths.appRoot, "vscode", "syntaxes", "mcfunction.tmLanguage.json"), "utf8")
  );
  const begin = new RegExp(grammar.repository.selector.begin, "y");
  const end = new RegExp(grammar.repository.selector.end);

  for (const selector of Object.keys(SELECTOR_TYPES)) {
    it(`highlights @${selector} with and without arguments`, () => {
      for (const text of [`@${selector} `, `@${selector}[tag=x]`]) {
        begin.lastIndex = 0;
        const match = begin.exec(text);
        expect(match?.[1], text).to.equal(`@${selector}`);
        expect(match?.[2], text).to.equal(text.includes("[") ? "[" : undefined);
      }

      const bare = `@${selector} `;
      expect(end.exec(bare)?.index, "bare selector ends after its name").to.equal(selector.length + 1);
    });
  }

  for (const text of ["@x", "@v", "@c", "@init", "@ab"]) {
    it(`doesn't highlight ${text}`, () => {
      begin.lastIndex = 0;
      expect(begin.exec(text)).to.equal(null);
    });
  }
});

describe("VS Code grammar contributions", () => {
  // TextMate can't see file paths, so a grammar injected into source.json would also color unrelated JSON files.
  it("don't inject into JSON", () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(TestPaths.appRoot, "vscode", "package.json"), "utf8"));
    const injectingIntoJson = packageJson.contributes.grammars.filter((grammar: any) =>
      grammar.injectTo?.some((scope: string) => scope === "source.json" || scope.startsWith("source.json."))
    );

    expect(injectingIntoJson).to.deep.equal([]);
  });
});
