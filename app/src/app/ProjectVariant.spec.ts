// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import Project from "./Project";
import ProjectVariant from "./ProjectVariant";

describe("ProjectVariant.effectiveUnifiedTier", () => {
  const cases: { subpack: { memoryPerformanceTier?: unknown; memoryTier?: unknown }; tier: number | undefined }[] = [
    { subpack: { memoryPerformanceTier: 3 }, tier: 3 },
    // The game clamps a whole-number memory_performance_tier into 0–5.
    { subpack: { memoryPerformanceTier: 6 }, tier: 5 },
    { subpack: { memoryPerformanceTier: -1 }, tier: 0 },
    // A value that isn't a 32-bit whole number isn't a tier: the game uses memory_tier if it is one, or else tier 0.
    { subpack: { memoryPerformanceTier: 4.5, memoryTier: 32 }, tier: 5 },
    { subpack: { memoryPerformanceTier: "4" }, tier: 0 },
    { subpack: { memoryPerformanceTier: 2147483648 }, tier: 0 },
    { subpack: { memoryTier: 11.5 }, tier: 0 },
    { subpack: {}, tier: undefined },
  ];

  for (const { subpack, tier } of cases) {
    it(`is ${tier} for ${JSON.stringify(subpack)}`, () => {
      const variant = new ProjectVariant({} as Project, { label: "sub", ...(subpack as object) });

      expect(variant.effectiveUnifiedTier).to.equal(tier);
    });
  }
});
