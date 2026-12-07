// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The game clamps a subpack memory_performance_tier above 5 to tier 5, and a resource pack with subpacks always
 * loads one of them, so the pack's minimum performance tier is 5. Marketplace ingestion reads that tier, so it mustn't
 * come out as 0 when the subpack's tier is out of range. The fixture is the TEXTUREIMAGE:425 tier-6 pair's accepting
 * project: its base texture is too small to raise the tier on its own.
 */

import { expect } from "chai";
import { TextureRulePairs } from "./validationRulePairs/TextureRulePairs";
import { cleanUpFixtureOutput, runValidationPipeline } from "./ValidationRuleHarness";

describe("Subpack performance tier", () => {
  it("reports a tier-6 subpack's clamped tier as the minimum performance tier", async () => {
    const recipe = TextureRulePairs.find(
      (pair) => pair.accepting.id === "harness-textureimage-tier-6-clamped-accept"
    )!.accepting;

    try {
      const result = await runValidationPipeline(recipe);

      expect(result.infoSet.info.minimumSupportablePerformanceTier).to.equal(5);
    } finally {
      cleanUpFixtureOutput(recipe.id);
    }
  });
});
