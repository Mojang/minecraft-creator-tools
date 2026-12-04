// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { InfoItemType } from "../../IInfoItemData";
import { ProjectInfoSuite } from "../../IProjectInfoData";
import { StoreArtRule } from "../../packaging/StoreArtAnalyzer";
import { defineValidationRule, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";

const rule = (spec: { ruleIndex: number; name: string; title: string }): ValidationRuleDefinition =>
  defineValidationRule({
    generatorId: "STOREART",
    ruleIndex: spec.ruleIndex,
    name: spec.name,
    title: spec.title,
    severities: [InfoItemType.error],
    suites: [ProjectInfoSuite.marketplace],
    source: {
      file: "app/src/info/projectGenerators/storeArt/StoreArtData.ts",
      symbol: `StoreArtTests.${spec.name[0].toUpperCase()}${spec.name.substring(1)}`,
    },
  });

/** Rule indexes match StoreArtRule, so analyzer findings map straight onto these definitions. */
export const StoreArtTests = {
  WrongExtension: rule({
    ruleIndex: StoreArtRule.wrongExtension,
    name: "wrongExtension",
    title: "Store Art File Has the Wrong Extension",
  }),
  InvalidFileName: rule({
    ruleIndex: StoreArtRule.invalidFileName,
    name: "invalidFileName",
    title: "Store Art File Name Has Invalid Characters",
  }),
  WrongImageFormat: rule({
    ruleIndex: StoreArtRule.wrongImageFormat,
    name: "wrongImageFormat",
    title: "Store Art Image Is Not the Required Format",
  }),
  WrongDimensions: rule({
    ruleIndex: StoreArtRule.wrongDimensions,
    name: "wrongDimensions",
    title: "Store Art Image Has the Wrong Size",
  }),
  GrayscaleThumbnail: rule({
    ruleIndex: StoreArtRule.grayscaleThumbnail,
    name: "grayscaleThumbnail",
    title: "Persona Thumbnail Is Grayscale",
  }),
  UnrecognizedName: rule({
    ruleIndex: StoreArtRule.unrecognizedName,
    name: "unrecognizedName",
    title: "Store Art File Name Not Recognized",
  }),
  ImageCount: rule({
    ruleIndex: StoreArtRule.imageCount,
    name: "imageCount",
    title: "Wrong Number of Store Art Images",
  }),
  KeyArtMissing: rule({
    ruleIndex: StoreArtRule.keyArtMissing,
    name: "keyArtMissing",
    title: "Marketing Key Art Missing",
  }),
  PartnerArtMissing: rule({
    ruleIndex: StoreArtRule.partnerArtMissing,
    name: "partnerArtMissing",
    title: "Marketing Partner Art Missing",
  }),
  MarketingScreenshotsMissing: rule({
    ruleIndex: StoreArtRule.marketingScreenshotsMissing,
    name: "marketingScreenshotsMissing",
    title: "Not Enough Marketing Screenshots",
  }),
  MarketingImageTooSmall: rule({
    ruleIndex: StoreArtRule.marketingImageTooSmall,
    name: "marketingImageTooSmall",
    title: "Marketing Art Image Too Small or Unreadable",
  }),
} as const;

export const StoreArtValidationRules: readonly ValidationRuleDefinition[] = Object.values(StoreArtTests);
