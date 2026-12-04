// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Guards the one-pass type-check of the mocha tests. The mocha scripts run transpile-only, so
 * `npm run typecheck-tests` (`tsc` over `tsconfig.test.json`) is where their types are checked:
 * `npm test` runs it before any test, and every file `test-default` and `test-unit` load must be a
 * root of `tsconfig.test.json`, or a type error in it would never fail CI. Parses the config only;
 * building the program takes too long for a unit test.
 */

// tsconfig.test.json doesn't list Node's types, and ts-node may type-check this file on its own.
/// <reference types="node" />

import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import TestPaths from "./TestPaths";

const srcRoot = path.resolve(TestPaths.appRoot, "src");
const unitTestSetup = path.join(srcRoot, "test", "unitTestSetup.ts");

function readScripts(): Record<string, string> {
  return JSON.parse(fs.readFileSync(path.resolve(TestPaths.appRoot, "package.json"), "utf8")).scripts;
}

function readTestConfig(): ts.ParsedCommandLine {
  const config = ts.getParsedCommandLineOfConfigFile(
    path.resolve(TestPaths.appRoot, "tsconfig.test.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        assert.fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      },
    }
  );
  assert(config, "tsconfig.test.json must load.");
  assert.deepEqual(config.errors, []);
  return config;
}

function listFiles(folder: string): string[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(folder, entry.name);
    return entry.isDirectory() ? listFiles(entryPath) : [entryPath];
  });
}

// The files the globs in the test-default and test-unit scripts load, checked against those scripts below.
function mochaFiles(): { testDefault: string[]; testUnit: string[] } {
  const files = listFiles(srcRoot);
  const topFolder = (file: string) => path.relative(srcRoot, file).split(path.sep)[0];

  return {
    testDefault: files.filter((file) => topFolder(file) === "test" && file.endsWith("Test.ts")),
    testUnit: [
      unitTestSetup,
      ...files.filter((file) => file.endsWith(".spec.ts") && !topFolder(file).startsWith("test")),
    ],
  };
}

describe("Test type-check coverage", function () {
  it("type-checks the tests with one compiler pass", () => {
    assert.equal(readScripts()["typecheck-tests"], "tsc --noEmit -p tsconfig.test.json");
  });

  it("type-checks before npm test runs any test", () => {
    assert.equal(readScripts()["test"], "npm run typecheck-tests && npm run test-default && npm run test-unit");
  });

  it("loads the files this test expects in test-default and test-unit", () => {
    const scripts = readScripts();
    const expected: [string, string[]][] = [
      ["test-default", ["-p tsconfig.test.json", "src/test/**/*Test.ts"]],
      [
        "test-unit",
        ["-p tsconfig.test.json", "--file src/test/unitTestSetup.ts", '"src/**/*.spec.ts"', '--exclude "src/test*/**"'],
      ],
    ];

    for (const [script, parts] of expected) {
      for (const part of parts) {
        assert(scripts[script].includes(part), `${script} should include ${part}: ${scripts[script]}`);
      }
    }
  });

  it("roots the compiler at every file test-default and test-unit load", () => {
    const roots = new Set(readTestConfig().fileNames.map((file) => path.resolve(file)));
    const { testDefault, testUnit } = mochaFiles();

    assert(testDefault.length > 0 && testUnit.length > 1, "Expected to find mocha test files under src/.");
    assert.deepEqual(
      [...testDefault, ...testUnit].filter((file) => !roots.has(file)).map((file) => path.relative(srcRoot, file)),
      []
    );
  });

  it("keeps strict checking on", () => {
    const { options } = readTestConfig();

    assert.equal(options.strict, true);
    assert.notEqual(options.noCheck, true);
    assert.notEqual(options.noResolve, true);
  });
});
