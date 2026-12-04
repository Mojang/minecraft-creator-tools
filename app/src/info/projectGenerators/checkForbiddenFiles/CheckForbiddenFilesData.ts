// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
import { TestDefinition } from "../../tests/TestDefinition";
import { PackType } from "../../../minecraft/Pack";
import { InfoItemType } from "../../IInfoItemData";
import { ProjectInfoSuite } from "../../IProjectInfoData";
import { defineValidationRule, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";

export type PackageType = PackType | "WorldTemplate";

export enum ForbiddenTest {
  FailedToReadFile = "FailedToReadFile",
  ExtNotInAllowList = "ExtNotInAllowList",
  InvalidFileName = "InvalidFileName",
  ContainsInvalidCharacter = "ContainsInvalidCharacter",
}

const rule = (spec: { ruleIndex: number; name: string; title: string }) =>
  defineValidationRule({
    generatorId: "FORBFILE",
    ruleIndex: spec.ruleIndex,
    name: spec.name,
    title: spec.title,
    // A warning in the default suite and an error in the marketplace suite (see CheckForbiddenFilesGenerator).
    severities: [InfoItemType.warning, InfoItemType.error],
    suites: [ProjectInfoSuite.defaultInDevelopment, ProjectInfoSuite.marketplace],
    source: {
      file: "app/src/info/projectGenerators/checkForbiddenFiles/CheckForbiddenFilesData.ts",
      symbol: "ForbiddenTests",
    },
  });

export const ForbiddenTests: Record<ForbiddenTest, TestDefinition> = {
  // FailedToReadFile is a reserved slot with no emission site in the
  // generator, so it is not part of the catalogable rule inventory below.
  FailedToReadFile: { id: 101, title: "Failed To Read File" },
  ExtNotInAllowList: rule({ ruleIndex: 102, name: "extNotInAllowList", title: "File Does Not Have Allowed Extension" }),
  InvalidFileName: rule({ ruleIndex: 103, name: "invalidFileName", title: "File Name Is Blocked" }),
  ContainsInvalidCharacter: rule({
    ruleIndex: 104,
    name: "containsInvalidCharacter",
    title: "File Name Contains Invalid Character",
  }),
} as const;

/** The FORBFILE validation-rule inventory (see CheckForbiddenFilesGenerator). */
export const ForbiddenFilesValidationRules: readonly ValidationRuleDefinition[] = [
  ForbiddenTests.ExtNotInAllowList as ValidationRuleDefinition,
  ForbiddenTests.InvalidFileName as ValidationRuleDefinition,
  ForbiddenTests.ContainsInvalidCharacter as ValidationRuleDefinition,
];

const SharedBPRPExtensions = [
  ".json",
  ".txt",
  ".lang",
  ".material",
  ".mcfunction",
  ".nbt",
  ".png",
  ".tga",
  ".jpg",
  ".jpeg",
  ".hdr",
  ".wav",
  ".ogg",
  ".fsb",
  ".mcstructure",
] as const;

export const AllowedExtensionsByType: Record<PackageType, Set<string> | "*"> = {
  [PackType.resource]: new Set([...SharedBPRPExtensions]),
  [PackType.behavior]: new Set([...SharedBPRPExtensions, ".js", ".ts"]),
  [PackType.skin]: new Set([".json", ".lang", ".png", ".tga", ".jpg", ".jpeg", ".mcstructure"]),
  [PackType.persona]: new Set([".json", ".lang", ".png", ".tga", ".mcstructure"]),
  [PackType.design]: "*",
  WorldTemplate: "*",
} as const;

const SharedBPRPBlockedFiles = [
  "font/emoticons.json",
  "credits/end.txt",
  "items_client.json",
  "items_offsets_clients.json",
  "texts/languages_names.json",
  "shaders/",
  "ui/mcoin.png",
] as const;

/*
  Marketplace encryption writes its own contents.json into each pack, so a copy shipped by the
  creator becomes a duplicate archive entry; ingestion's validator blocks it anywhere in a pack.
  In theory you would skip it for "SystemResourcePacks", but that's a marketplace concept mctools
  doesn't model.
*/
const EncryptionOutputFiles = ["contents.json"];

/**
 * Lowercase entries that block a file, matched against its path within the pack. A file entry
 * ("ui/mcoin.png") blocks a path that equals it or ends with "/" + it. A folder entry ("shaders/")
 * blocks every file under a folder with that name. Matching is case-insensitive and on segment
 * boundaries, so "UI/MCoin.png" is blocked but "ui/mcoin.png.bak" and "foo_contents.json" aren't.
 */
export const BlockedFilesByType: Record<PackageType, readonly string[]> = {
  [PackType.resource]: [...SharedBPRPBlockedFiles, ...EncryptionOutputFiles],
  [PackType.behavior]: [...SharedBPRPBlockedFiles, ...EncryptionOutputFiles],
  [PackType.skin]: ["ui/mcoin.png", ...EncryptionOutputFiles],
  [PackType.persona]: [],
  [PackType.design]: [],
  WorldTemplate: ["ui/mcoin.png", ...EncryptionOutputFiles],
} as const;

export function isBlockedPath(type: PackageType, path: string): boolean {
  const lowerPath = "/" + path.replace(/\\/g, "/").toLowerCase().replace(/^\/+/, "");

  return BlockedFilesByType[type].some((entry) =>
    entry.endsWith("/") ? lowerPath.includes("/" + entry) : lowerPath.endsWith("/" + entry)
  );
}
