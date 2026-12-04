// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { InfoItemType } from "../../IInfoItemData";
import { ProjectInfoSuite } from "../../IProjectInfoData";
import { PackageLayoutRule } from "../../packaging/PackageLayoutAnalyzer";
import { PackContentRule } from "../../packaging/PackContentAnalyzer";
import { TestDefinition } from "../../tests/TestDefinition";
import {
  defineValidationRule,
  ValidationRuleDefinition,
  ValidationSeverity,
} from "../../tests/ValidationRuleDefinition";

const rule = (spec: {
  ruleIndex: number;
  name: string;
  title: string;
  severities?: readonly ValidationSeverity[];
}): ValidationRuleDefinition =>
  defineValidationRule({
    generatorId: "PKGSTRUCT",
    ruleIndex: spec.ruleIndex,
    name: spec.name,
    title: spec.title,
    severities: spec.severities ?? [InfoItemType.error],
    suites: [ProjectInfoSuite.marketplace],
    source: {
      file: "app/src/info/projectGenerators/packageStructure/PackageStructureData.ts",
      symbol: `PackageStructureTests.${spec.name[0].toUpperCase()}${spec.name.substring(1)}`,
    },
  });

/**
 * Rule indexes match PackageLayoutRule (101-116) and PackContentRule (118-124), so analyzer
 * findings map straight onto these definitions. 114 and 122 aren't used.
 */
export const PackageStructureTests = {
  ContentRootMissing: rule({
    ruleIndex: PackageLayoutRule.contentRootMissing,
    name: "contentRootMissing",
    title: "Content Folder Missing",
  }),
  StoreArtRootMissing: rule({
    ruleIndex: PackageLayoutRule.storeArtRootMissing,
    name: "storeArtRootMissing",
    title: "Store Art Folder Missing",
  }),
  RootFolderCasing: rule({
    ruleIndex: PackageLayoutRule.rootFolderCasing,
    name: "rootFolderCasing",
    title: "Root Folder Name Has Wrong Case",
  }),
  WrapperFolder: rule({
    ruleIndex: PackageLayoutRule.wrapperFolder,
    name: "wrapperFolder",
    title: "Package Is Inside a Wrapper Folder",
  }),
  AliasFolderName: rule({
    ruleIndex: PackageLayoutRule.aliasFolderName,
    name: "aliasFolderName",
    title: "Unrecognized Folder Name",
  }),
  OrphanedFiles: rule({
    ruleIndex: PackageLayoutRule.orphanedFiles,
    name: "orphanedFiles",
    title: "Files Outside Recognized Folders",
  }),
  FileInPackContainer: rule({
    ruleIndex: PackageLayoutRule.fileInPackContainer,
    name: "fileInPackContainer",
    title: "File Outside a Pack Folder",
  }),
  BehaviorPacksNotAllowed: rule({
    ruleIndex: PackageLayoutRule.behaviorPacksNotAllowed,
    name: "behaviorPacksNotAllowed",
    title: "Behavior Packs Only Allowed in Add-Ons",
    // Ingestion ships these packs without validating them rather than rejecting the package.
    severities: [InfoItemType.warning],
  }),
  NestedArchive: rule({
    ruleIndex: PackageLayoutRule.nestedArchive,
    name: "nestedArchive",
    title: "Archive Inside the Package",
  }),
  MisplacedPackFiles: rule({
    ruleIndex: PackageLayoutRule.misplacedPackFiles,
    name: "misplacedPackFiles",
    title: "Pack Files in the Wrong Folder",
  }),
  DuplicateEntries: rule({
    ruleIndex: PackageLayoutRule.duplicateEntries,
    name: "duplicateEntries",
    title: "Duplicate Zip Entries",
  }),
  CaseCollidingPaths: rule({
    ruleIndex: PackageLayoutRule.caseCollidingPaths,
    name: "caseCollidingPaths",
    title: "Paths Differ Only by Case",
    severities: [InfoItemType.warning],
  }),
  ManifestLookalike: rule({
    ruleIndex: PackageLayoutRule.manifestLookalike,
    name: "manifestLookalike",
    title: "File Name Ends in manifest.json",
    severities: [InfoItemType.warning],
  }),
  FilesSkippedOnLoad: rule({
    ruleIndex: PackageLayoutRule.filesSkippedOnLoad,
    name: "filesSkippedOnLoad",
    title: "Files Not Validated",
    severities: [InfoItemType.warning],
  }),
  PackageTooLarge: rule({
    ruleIndex: PackageLayoutRule.packageTooLarge,
    name: "packageTooLarge",
    title: "Package Larger Than 500 MB",
  }),
  ManifestVersionRejected: rule({
    ruleIndex: PackContentRule.manifestVersionRejected,
    name: "manifestVersionRejected",
    title: "Pack Version Not Accepted",
  }),
  PathCasingIgnored: rule({
    ruleIndex: PackContentRule.pathCasingIgnored,
    name: "pathCasingIgnored",
    title: "Localization Name Has Wrong Case",
  }),
  MusicPackStructure: rule({
    ruleIndex: PackContentRule.musicPackStructure,
    name: "musicPackStructure",
    title: "Music Pack Structure",
  }),
  MusicPackMetadata: rule({
    ruleIndex: PackContentRule.musicPackMetadata,
    name: "musicPackMetadata",
    title: "Music Pack Metadata",
  }),
  PersonaTextureInvalid: rule({
    ruleIndex: PackContentRule.personaTextureInvalid,
    name: "personaTextureInvalid",
    title: "Persona Texture Not PNG",
  }),
  SubpacksCasingIgnored: rule({
    ruleIndex: PackContentRule.subpacksCasingIgnored,
    name: "subpacksCasingIgnored",
    title: "Name Casing Ignored by Marketplace",
    severities: [InfoItemType.warning],
  }),
} as const;

/** An informational notice rather than a validation rule, so it stays out of the rule catalog. */
export const OfferTypeNotSpecified: TestDefinition = {
  id: 117,
  title: "Offer Type Not Specified",
  defaultMessage:
    "No offer type was given. The checks that depend on it allowed Content/behavior_packs/, required a world's own files when Content/world_template/ holds only packs, and used the Education Store Art rules only if the package has an education.json. Pass --offer-type (or the mctoffertype header) to check for a specific offer.",
  severity: InfoItemType.info,
};

export const PackageStructureValidationRules: readonly ValidationRuleDefinition[] =
  Object.values(PackageStructureTests);
