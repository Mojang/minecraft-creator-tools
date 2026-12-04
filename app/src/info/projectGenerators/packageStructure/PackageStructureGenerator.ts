// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import Project from "../../../app/Project";
import IProjectInfoGenerator from "../../IProjectInfoGenerator";
import ProjectInfoItem from "../../ProjectInfoItem";
import { MarketplaceOfferType } from "../../packaging/MarketplaceOfferType";
import { analyzePackageLayout } from "../../packaging/PackageLayoutAnalyzer";
import { getPackageEntrySource } from "../../packaging/PackageEntrySource";
import { analyzePackContents } from "../../packaging/PackContentAnalyzer";
import { resultFromTestWithMessage } from "../../tests/TestDefinition";
import { IValidationRuleProvider, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";
import { OfferTypeNotSpecified, PackageStructureValidationRules } from "./PackageStructureData";

/**
 * Checks the folder layout and selected file contents of a Marketplace submission package
 * (PKGSTRUCT). Runs only in the marketplace suite. For a zip it reads the archive's raw entry
 * list, so files the loader skips and folders inference ignores are still checked. For a loose
 * folder it walks what was loaded. The rules themselves live in
 * info/packaging/PackageLayoutAnalyzer.ts (paths) and PackContentAnalyzer.ts (contents).
 */
export default class PackageStructureGenerator implements IProjectInfoGenerator, IValidationRuleProvider {
  id = "PKGSTRUCT";
  title = "Marketplace Package Structure";
  canAlwaysProcess = true;

  /** Set by configureForSuite; the generator does nothing outside the marketplace suite. */
  performMarketplacePackagingValidations = false;
  marketplaceOfferType: MarketplaceOfferType | undefined = undefined;

  readonly validationRules: readonly ValidationRuleDefinition[] = PackageStructureValidationRules;

  async generate(project: Project): Promise<ProjectInfoItem[]> {
    // configureForSuite sets these on the shared generator instance just before each run. Read them
    // before the first await, so a concurrent validation (e.g. another HTTP request) can't change them.
    const enabled = this.performMarketplacePackagingValidations;
    const offerType = this.marketplaceOfferType;
    const folder = project.projectFolder;

    if (!enabled || !folder) {
      return [];
    }

    const source = await getPackageEntrySource(folder);
    const findings = [
      ...analyzePackageLayout({ ...source, offerType }),
      ...(await analyzePackContents({ ...source, offerType })),
    ];

    const results = findings.map((finding) => {
      const test = this.validationRules.find((r) => r.id === finding.rule)!;
      return resultFromTestWithMessage(test, this.id, finding.message);
    });

    if (!offerType) {
      results.push(resultFromTestWithMessage(OfferTypeNotSpecified, this.id));
    }

    return results;
  }

  summarize(): void {}
}
