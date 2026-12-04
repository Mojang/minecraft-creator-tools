// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * MarketplaceArtRulePairs — paired E2E coverage for the marketplace-suite
 * checks that an in-package image's bytes match the format its name promises,
 * as the Marketplace's decoder requires: CPACKICON:105 (pack_icon.png),
 * CWI:105 (world_icon.jpeg), and CSPJ:121 (skin textures). Each rejecting
 * fixture swaps one image for the other format under the same name.
 */

import { InfoItemType } from "../../info/IInfoItemData";
import { ProjectInfoSuite } from "../../info/IProjectInfoData";
import { ValidationRuleCoveragePair } from "../ValidationRuleHarness";
import { makeJpeg } from "../stubs/app/io/ImageBytes";
import {
  BpRoot,
  SkinManifestPath,
  SkinPackRoot,
  SkinsJsonPath,
  WtRoot,
  coveragePairFromBase,
  json,
  langFiles,
  minimalBpFiles,
  pngBytes,
  skinManifest,
  worldTemplateFiles,
} from "./PairFixtureBuilders";

const PackIconPath = `${BpRoot}/pack_icon.png`;
const WorldIconPath = `${WtRoot}/world_icon.jpeg`;
const SkinTexturePath = `${SkinPackRoot}/harness_one_custom.png`;

const skinPackFiles = {
  [SkinManifestPath]: json(skinManifest()),
  [SkinsJsonPath]: json({
    serialize_name: "harness_sp",
    localization_name: "harness_sp",
    skins: [
      {
        localization_name: "harness_one",
        geometry: "geometry.humanoid.custom",
        texture: "harness_one_custom.png",
        type: "paid",
      },
    ],
  }),
  ...langFiles(SkinPackRoot, { "skinpack.harness_sp": "Harness Skin Pack", "skin.harness_sp.harness_one": "One" }),
};

export const MarketplaceArtRulePairs: readonly ValidationRuleCoveragePair[] = [
  coveragePairFromBase({
    ruleKey: "CPACKICON:105",
    category: "project",
    suite: ProjectInfoSuite.marketplace,
    baseFiles: minimalBpFiles(),
    accepting: {
      id: "harness-cpackicon-real-png-accept",
      description: "pack_icon.png whose bytes are PNG; CPACKICON:105 must stay quiet.",
      files: { [PackIconPath]: pngBytes(16, 16) },
    },
    rejecting: {
      id: "harness-cpackicon-real-png-reject",
      description: "pack_icon.png whose bytes are JPEG; CPACKICON:105 must flag it.",
      files: { [PackIconPath]: makeJpeg(16, 16) },
    },
    rejectingExpectation: {
      severity: InfoItemType.warning,
      count: 1,
      message: "is not a valid PNG image (its contents are jpeg)",
    },
  }),

  coveragePairFromBase({
    ruleKey: "CWI:105",
    category: "project",
    suite: ProjectInfoSuite.marketplace,
    baseFiles: worldTemplateFiles(),
    accepting: {
      id: "harness-cwi-real-jpeg-accept",
      description: "world_icon.jpeg whose bytes are JPEG; CWI:105 must stay quiet.",
      files: { [WorldIconPath]: makeJpeg(800, 450) },
    },
    rejecting: {
      id: "harness-cwi-real-jpeg-reject",
      description: "world_icon.jpeg whose bytes are PNG; CWI:105 must flag it.",
      files: { [WorldIconPath]: pngBytes(800, 450) },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      message: "is not a valid JPEG image (its contents are png)",
    },
  }),

  coveragePairFromBase({
    ruleKey: "CSPJ:121",
    category: "project",
    suite: ProjectInfoSuite.marketplace,
    baseFiles: skinPackFiles,
    accepting: {
      id: "harness-cspj-real-png-accept",
      description: "Skin texture whose bytes are PNG; CSPJ:121 must stay quiet.",
      files: { [SkinTexturePath]: pngBytes(64, 64) },
    },
    rejecting: {
      id: "harness-cspj-real-png-reject",
      description: "Skin texture named .png whose bytes are JPEG; CSPJ:121 must flag it.",
      files: { [SkinTexturePath]: makeJpeg(64, 64) },
    },
    rejectingExpectation: {
      severity: InfoItemType.error,
      count: 1,
      message: "is not a valid PNG image (its contents are jpeg)",
    },
  }),
];
