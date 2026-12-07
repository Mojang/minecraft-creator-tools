// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IProjectVariant from "./IProjectVariant";
import Project from "./Project";

/** The highest device tier the game defines (HardwareMemoryTier TIER_5); tiers run from 0. */
export const MaxUnifiedPerformanceTier = 5;

export default class ProjectVariant {
  private _data: IProjectVariant;

  private _isDefault: boolean;
  private _project: Project;

  constructor(parent: Project, data: IProjectVariant) {
    this._project = parent;
    this._data = data;

    this._isDefault = this._data.label === "";
  }

  static canonicalizeVariantLabel(variantLabel: string) {
    return variantLabel.toLowerCase().trim();
  }

  /** Whether a manifest value is a whole number the game's JSON reader treats as an int (signed 32-bit). */
  static isEngineInt(value: unknown): boolean {
    return Number.isInteger(value) && (value as number) >= -2147483648 && (value as number) <= 2147483647;
  }

  get isDefault() {
    return this._isDefault;
  }

  /**
   * The subpack's device tier on the unified 0–5 scale, or undefined when it doesn't name one. This follows how the
   * game reads a format_version 1 or 2 manifest (PackManifestLegacyParser::parseSubpacks): a 32-bit whole-number
   * memory_performance_tier is clamped into 0–5, and a subpack whose tier fields hold no such number gets tier 0.
   * Differences that remain: the game reads memory_tier first when both fields are whole numbers, maps memory_tier
   * with slightly different thresholds, and gives tier 0 to a subpack that has neither field, which this leaves
   * untiered.
   */
  get effectiveUnifiedTier() {
    const performanceTier = this.memoryPerformanceTier;
    const memoryTier = this.memoryTier;

    if (ProjectVariant.isEngineInt(performanceTier)) {
      return Math.min(Math.max(performanceTier as number, 0), MaxUnifiedPerformanceTier);
    }

    if (!ProjectVariant.isEngineInt(memoryTier)) {
      return performanceTier === undefined && memoryTier === undefined ? undefined : 0;
    }

    const legacyTier = memoryTier as number;

    // per specified mappings of previous subpack tiers (where each number corresponds to 512mb of device memory)
    // to updated, broader, unified tiers that adds in device profile info
    if (legacyTier < 11) {
      return 0;
    }

    if (legacyTier <= 11) {
      return 1;
    }

    if (legacyTier <= 12) {
      return 2;
    }

    if (legacyTier <= 18) {
      return 3;
    }

    if (legacyTier <= 31) {
      return 4;
    }

    return 5;
  }

  get memoryPerformanceTier() {
    return this._data.memoryPerformanceTier;
  }

  set memoryPerformanceTier(newTier: number | undefined) {
    this._data.memoryPerformanceTier = newTier;
  }

  get memoryTier() {
    return this._data.memoryTier;
  }

  set memoryTier(newTier: number | undefined) {
    this._data.memoryTier = newTier;
  }

  get title() {
    return this._data.title;
  }

  set title(newTitle: string | undefined) {
    this._data.title = newTitle;
  }
}
