// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import "mocha";
import HttpUtilities from "../../../local/HttpUtilities";
import { describePasscode, IServerPasscode, isInteractiveTerminal } from "./ServerPasscodes";

const GENERATED: IServerPasscode = {
  label: "Admin passcode",
  passcode: "abcd2345",
  flag: "--adminpc",
  setByFlag: false,
};

describe("ServerPasscodes", () => {
  describe("describePasscode", () => {
    it("shows a generated passcode, on its own, to an interactive terminal", () => {
      expect(describePasscode(GENERATED, true)).to.equal("Admin passcode: abcd2345");
    });

    it("leaves a generated passcode out of other output, and names the flag that sets one", () => {
      const line = describePasscode(GENERATED, false);

      expect(line).to.not.contain(GENERATED.passcode);
      expect(line).to.contain("--adminpc <passcode>");
    });

    it("doesn't print a passcode the user set with a flag", () => {
      for (const interactive of [true, false]) {
        const line = describePasscode({ ...GENERATED, setByFlag: true }, interactive);

        expect(line).to.not.contain(GENERATED.passcode);
        expect(line).to.contain("--adminpc");
      }
    });
  });

  describe("isInteractiveTerminal", () => {
    const cases: { name: string; stdout?: boolean; stderr?: boolean; env: NodeJS.ProcessEnv; expected: boolean }[] = [
      { name: "a terminal", stdout: true, stderr: true, env: {}, expected: true },
      { name: "a pipe or file", stdout: undefined, stderr: true, env: {}, expected: false },
      // With --json, informational lines go to stderr, which can be redirected on its own.
      { name: "stderr redirected to a file", stdout: true, stderr: undefined, env: {}, expected: false },
      { name: "a terminal in Azure Pipelines", stdout: true, stderr: true, env: { TF_BUILD: "True" }, expected: false },
      {
        name: "a Docker container's terminal",
        stdout: true,
        stderr: true,
        env: { MCTOOLS_HIDE_PASSCODES: "true" },
        expected: false,
      },
    ];

    for (const testCase of cases) {
      it(`is ${testCase.expected} for ${testCase.name}`, () => {
        expect(isInteractiveTerminal({ isTTY: testCase.stdout }, { isTTY: testCase.stderr }, testCase.env)).to.equal(
          testCase.expected
        );
      });
    }
  });

  describe("HttpUtilities.redactUrl", () => {
    const cases = [
      { url: "/?mode=mobviewer&pc=abcd2345#x", expected: "/?mode=mobviewer&pc=[redacted]#x" },
      { url: "/?PC=abcd2345", expected: "/?PC=[redacted]" },
      // URLSearchParams decodes the key, so the server's sign-in reads this as pc.
      { url: "/?p%63=abcd2345&mode=x", expected: "/?p%63=[redacted]&mode=x" },
      { url: "/api/content/pc=file.json", expected: "/api/content/pc=file.json" },
    ];

    for (const testCase of cases) {
      it(`redacts the passcode in ${testCase.url}`, () => {
        expect(HttpUtilities.redactUrl(testCase.url)).to.equal(testCase.expected);
      });
    }
  });
});
