// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import MolangEvaluator from "./MolangEvaluator";
import { createDefaultEntityContext } from "./IMolangContext";

describe("MolangEvaluator.evaluateCondition", function () {
  const cases: { expression: string; expected: boolean | undefined }[] = [
    { expression: "query.variant == 0", expected: true },
    { expression: "q.variant == 1", expected: false },
    { expression: "!query.is_baby && (query.variant < 2)", expected: true },
    { expression: "(query.variant == 0", expected: undefined },
    { expression: "math.random(0, 1) > 0.5", expected: undefined },
    { expression: "query.get_name == 'Dinnerbone'", expected: undefined },
    // The default context has no value for these, and evaluate() would read them as 0.
    { expression: "!query.is_on_ground", expected: undefined },
    { expression: "variable.is_enchanted", expected: undefined },
    // A known side or branch decides the result, so the unknown value doesn't matter here.
    { expression: "!query.is_baby || query.is_on_ground", expected: true },
    { expression: "query.is_baby ? query.is_on_ground : 1", expected: true },
    { expression: "!query.is_baby || math.pi", expected: true },
  ];

  for (const testCase of cases) {
    it(`reads ${JSON.stringify(testCase.expression)} as ${testCase.expected}`, function () {
      expect(new MolangEvaluator().evaluateCondition(testCase.expression, createDefaultEntityContext())).to.equal(
        testCase.expected
      );
    });
  }
});
