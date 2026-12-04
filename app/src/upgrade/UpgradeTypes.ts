// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Types shared by the content upgrader (ContentUpgrader.ts), its areas, and the `mct upgrade` command.
 * See ContentUpgrader.ts for how they fit together.
 */

import NpmModule from "../devproject/NpmModule";
import { IUpgradeTarget } from "./UpgradeTargets";

export type UpgradeAreaId = "manifests" | "scripts" | "formatversions" | "functions" | "structures";

export const UPGRADE_AREAS: readonly { id: UpgradeAreaId; title: string; description: string }[] = [
  {
    id: "manifests",
    title: "Manifests",
    description:
      "Raise min_engine_version in resource packs, and in behavior packs without commands (the functions area " +
      "raises a pack with commands). Bump changed pack versions, and keep pack dependencies and world pack " +
      "references in sync.",
  },
  {
    id: "scripts",
    title: "Script modules",
    description:
      "Move @minecraft/* script module dependencies to newer versions for the target, within the same major " +
      "version, and keep the pack's package.json in step. Needs the network.",
  },
  {
    id: "formatversions",
    title: "Item and block format versions",
    description:
      "Move behavior pack item and block definitions to the target format version, renaming components that changed.",
  },
  {
    id: "functions",
    title: "Functions",
    description:
      "Move a behavior pack's commands to the target's command version: rewrite old .mcfunction syntax where the " +
      "result does the same thing, and raise min_engine_version with them. A pack changes only when every " +
      "command checks out; otherwise its commands and version stay as they are.",
  },
  {
    id: "structures",
    title: "Command blocks in structures",
    description:
      "Move each command block in .mcstructure files to the target's command version, rewriting its command " +
      "where the result does the same thing. Each block changes on its own, and only when its command checks " +
      "out; otherwise it stays exactly as it was. Command blocks in worlds aren't changed.",
  },
];

/**
 * - equivalent: same behavior, applied.
 * - compensated: applied, with different text chosen to keep the old behavior as closely as the target
 *   allows; the report says what to check.
 * - versionRaised: a version Minecraft uses to decide behavior (min_engine_version, base_game_version, a
 *   format_version, or a script module version) moved up to the target. Applied, but the content can act
 *   differently at the new version, so it's on the playtest checklist.
 * - manualReview: equivalence can't be proven, so it's left unchanged with a suggestion.
 * - noEquivalent: the old capability has nothing that matches it at the target; left unchanged and the
 *   tradeoff is explained.
 * - blocked: skipped, because it would change or break content the upgrade leaves alone (for example,
 *   raising the engine version of a behavior pack with commands).
 */
export type UpgradeFindingKind =
  | "equivalent"
  | "compensated"
  | "versionRaised"
  | "manualReview"
  | "noEquivalent"
  | "blocked";

export const UPGRADE_FINDING_KINDS: readonly UpgradeFindingKind[] = [
  "equivalent",
  "compensated",
  "versionRaised",
  "manualReview",
  "noEquivalent",
  "blocked",
];

/** Kinds the upgrade left unchanged, which need the creator. */
export const ATTENTION_FINDING_KINDS: readonly UpgradeFindingKind[] = ["noEquivalent", "blocked", "manualReview"];

export interface IUpgradeFinding {
  area: UpgradeAreaId;
  kind: UpgradeFindingKind;
  /** Path relative to the content root, using forward slashes. */
  path: string;
  /** Line number in the file, starting at 1, for findings about one line of a function. */
  line?: number;
  /** Where inside the file, such as a JSON path. */
  location?: string;
  before?: string;
  after?: string;
  message: string;
  /** What the creator can do, for manualReview, noEquivalent, and blocked findings. */
  suggestion?: string;
}

/** Looks up a script module's published versions; undefined when they can't be loaded. */
export type ModuleLookup = (moduleName: string) => Promise<NpmModule | undefined>;

export interface IUpgradeOptions {
  target: IUpgradeTarget;
  /** Empty means every area. */
  areas: UpgradeAreaId[];
  /** Also raise a world template's base_game_version, which changes vanilla behavior. */
  includeBaseGameVersion?: boolean;
  /**
   * Looks up script module versions (the npm registry). Without it, as in a dry run or offline, the scripts
   * area leaves every module unchanged for review.
   */
  lookupModule?: ModuleLookup;
}

export interface IUpgradeAreaSummary {
  id: UpgradeAreaId;
  counts: { [kind in UpgradeFindingKind]: number };
}

export interface IDetectedVersions {
  /** Lowest min_engine_version among behavior and resource packs. */
  minEngineVersion?: string;
  baseGameVersion?: string;
}

export interface IUpgradeReport {
  target: IUpgradeTarget;
  areas: IUpgradeAreaSummary[];
  detected: IDetectedVersions;
  /**
   * Oldest Minecraft version that can use the upgraded content: the newest version any pack requires after
   * the upgrade, including requirements the upgrade left as they were. Undefined when no pack states one.
   */
  minimumClientVersion?: string;
  /** Files in the input. An applied upgrade copies all of them; changedFiles lists the ones it changed. */
  fileCount: number;
  changedFiles: string[];
  findings: IUpgradeFinding[];
  playtestChecklist: string[];
  /** Report-wide notes, such as files that couldn't be read and were copied unchanged. */
  notes: string[];
  dryRun: boolean;
}
