// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { findStaticScriptLiterals, findStaticScriptStrings, scanScript, SCRIPT_COMMAND_CALL } from "./ScriptCodeScan";

describe("ScriptCodeScan", () => {
  it("blanks regex literals after control conditions but keeps division as code", () => {
    const call = `dim.runCommand("say")`;
    const cases: [script: string, codeCalls: number][] = [
      [`if (enabled) /dim.runCommand("function tick")/.test(input); ${call};`, 1],
      [`while (f(a)) /dim.runCommand("x")/.exec(s); ${call};`, 1],
      [`for (;;) /dim.runCommand("x")/g.test(s); ${call};`, 1],
      [`if (a) { } else /dim.runCommand("x")/.test(s); ${call};`, 1],
      [`const r = (a + b) / c / d; ${call};`, 1],
      [`const r = f(x) / 2 / dim.runCommand("x");`, 1],
      [`const r = obj.if(x) / dim.runCommand("x") / 2;`, 1],
    ];
    for (const [script, codeCalls] of cases) {
      const matches = scanScript(script).code.match(/dim\.runCommand\(/g) ?? [];
      expect(matches.length, script).to.equal(codeCalls);
    }
  });

  it("reads static strings continued across a Windows line break, or followed by a long comment", () => {
    const comment = `/* ${"a long note ".repeat(30)} */`;
    const script = `d.runCommand("tag @s add \\\r\nfoo"); d.runCommand("tag @s add bar" ${comment});`;
    const commands = findStaticScriptStrings(script, scanScript(script), SCRIPT_COMMAND_CALL).map((c) => c.value);
    expect(commands).to.deep.equal(["tag @s add foo", "tag @s add bar"]);
    // A call cut off at the end of the file isn't a whole argument.
    const truncated = 'd.runCommand("tag @s add z"';
    expect(findStaticScriptStrings(truncated, scanScript(truncated), SCRIPT_COMMAND_CALL)).to.deep.equal([]);
  });

  it("leaves out literals that are only part of a concatenated value", () => {
    const script = [
      'a = "one" + x;',
      'b += "two";',
      'c = x + ( /* note */ ("three"));',
      'd = f("four") + x;',
      'e = ("five");',
      'g = "six"',
      "++n;",
      "h = `seven${x}`;",
    ].join("\n");
    const values = findStaticScriptLiterals(script, scanScript(script)).map((literal) => literal.value);
    expect(values).to.deep.equal(["four", "five", "six"]);
  });

  it("scans a large call-dense script in linear time", () => {
    const line = `if (a) /x/.test(s); obj.if(f(1)) / 2; run("q");\n`;
    const script = line.repeat(40000);
    const started = Date.now();
    const scan = scanScript(script);
    expect(Date.now() - started).to.be.lessThan(2000);
    expect(scan.code.length).to.equal(script.length);
    expect(scan.code.match(/run\(" "\)/g)?.length).to.equal(40000);
  });
});
