// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { InfoItemType } from "../../IInfoItemData";
import { ProjectInfoSuite } from "../../IProjectInfoData";
import { defineValidationRule, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";

export enum CheckPackIconsGeneratorTest {
  NoIconFound = 101,
  MultipleIconsFound = 102,
  IconNotValidImage = 103,
  IconNotValidSize = 104,
  IconNotPng = 105,
}

/**
 * CPACKICON rule definitions, keyed by rule index. CheckPackIconsGenerator
 * builds each result from its rule's definition, so the severity a result is
 * reported at always matches the catalog.
 */
export const PackIconRules: Readonly<Record<CheckPackIconsGeneratorTest, ValidationRuleDefinition>> = {
  // Minecraft loads a pack without an icon and shows a default one, so a
  // missing icon is a warning rather than an error.
  [CheckPackIconsGeneratorTest.NoIconFound]: defineValidationRule({
    generatorId: "CPACKICON",
    ruleIndex: CheckPackIconsGeneratorTest.NoIconFound,
    name: "noIconFound",
    title: "Pack Icon Not Found",
    severities: [InfoItemType.warning],
    suites: [ProjectInfoSuite.defaultInDevelopment, ProjectInfoSuite.marketplace],
    source: {
      file: "app/src/info/projectGenerators/checkPackIcons/CheckPackIconsData.ts",
      symbol: "PackIconRules",
    },
  }),
  [CheckPackIconsGeneratorTest.MultipleIconsFound]: defineValidationRule({
    generatorId: "CPACKICON",
    ruleIndex: CheckPackIconsGeneratorTest.MultipleIconsFound,
    name: "multipleIconsFound",
    title: "Multiple Pack Icons Found",
    severities: [InfoItemType.error],
    suites: [ProjectInfoSuite.defaultInDevelopment, ProjectInfoSuite.marketplace],
    source: {
      file: "app/src/info/projectGenerators/checkPackIcons/CheckPackIconsData.ts",
      symbol: "PackIconRules",
    },
  }),
  [CheckPackIconsGeneratorTest.IconNotValidImage]: defineValidationRule({
    generatorId: "CPACKICON",
    ruleIndex: CheckPackIconsGeneratorTest.IconNotValidImage,
    name: "iconNotValidImage",
    title: "Pack Icon Is Not a Valid Image",
    severities: [InfoItemType.error],
    suites: [ProjectInfoSuite.defaultInDevelopment, ProjectInfoSuite.marketplace],
    source: {
      file: "app/src/info/projectGenerators/checkPackIcons/CheckPackIconsData.ts",
      symbol: "PackIconRules",
    },
  }),
  [CheckPackIconsGeneratorTest.IconNotValidSize]: defineValidationRule({
    generatorId: "CPACKICON",
    ruleIndex: CheckPackIconsGeneratorTest.IconNotValidSize,
    name: "iconNotValidSize",
    title: "Pack Icon Is Not a Valid Size",
    severities: [InfoItemType.error],
    suites: [ProjectInfoSuite.defaultInDevelopment, ProjectInfoSuite.marketplace],
    source: {
      file: "app/src/info/projectGenerators/checkPackIcons/CheckPackIconsData.ts",
      symbol: "PackIconRules",
    },
  }),
  [CheckPackIconsGeneratorTest.IconNotPng]: defineValidationRule({
    generatorId: "CPACKICON",
    ruleIndex: CheckPackIconsGeneratorTest.IconNotPng,
    name: "iconNotPng",
    title: "Pack Icon Is Not a PNG",
    description:
      "pack_icon.png isn't really a PNG (for example, a JPEG renamed to .png). Marketplace ingestion reports this as a warning that will become an error. Checked only in the marketplace suite.",
    severities: [InfoItemType.warning],
    suites: [ProjectInfoSuite.defaultInDevelopment, ProjectInfoSuite.marketplace],
    source: {
      file: "app/src/info/projectGenerators/checkPackIcons/CheckPackIconsData.ts",
      symbol: "PackIconRules",
    },
  }),
};

/** The CPACKICON validation-rule inventory (see CheckPackIconsGenerator). */
export const PackIconValidationRules: readonly ValidationRuleDefinition[] = Object.values(PackIconRules);
