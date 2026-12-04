// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import Project from "../../../app/Project";
import { IImageHeader, readImageHeader } from "../../../storage/ImageUtilites";
import IProjectInfoGenerator from "../../IProjectInfoGenerator";
import ProjectInfoItem from "../../ProjectInfoItem";
import { MarketplaceOfferType } from "../../packaging/MarketplaceOfferType";
import { getPackageEntrySource } from "../../packaging/PackageEntrySource";
import { analyzeStoreArt, isArtFilePath } from "../../packaging/StoreArtAnalyzer";
import { toPackageRelativeEntries } from "../../packaging/PackageLayoutAnalyzer";
import { resultFromTestWithMessage } from "../../tests/TestDefinition";
import { IValidationRuleProvider, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";
import { StoreArtValidationRules } from "./StoreArtData";

/**
 * Checks the Store Art and Marketing Art images of a Marketplace submission (STOREART): names,
 * extensions, real image format, dimensions and required counts. Runs only in the marketplace
 * suite. For a zip it reads the archive's raw entries, so art the loader skips is still checked.
 * The rules themselves live in info/packaging/StoreArtAnalyzer.ts.
 */
export default class StoreArtGenerator implements IProjectInfoGenerator, IValidationRuleProvider {
  id = "STOREART";
  title = "Marketplace Store Art";
  canAlwaysProcess = true;

  /** Set by configureForSuite; the generator does nothing outside the marketplace suite. */
  performMarketplacePackagingValidations = false;
  marketplaceOfferType: MarketplaceOfferType | undefined = undefined;

  readonly validationRules: readonly ValidationRuleDefinition[] = StoreArtValidationRules;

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
    const entries = toPackageRelativeEntries(source.entries);
    const headers = new Map<string, IImageHeader | undefined>();

    for (const entry of entries) {
      if (!entry.isDirectory && isArtFilePath(entry.path)) {
        const bytes = await source.readHeader(entry.storagePath);
        headers.set(entry.path, bytes ? readImageHeader(bytes) : undefined);
      }
    }

    const findings = analyzeStoreArt({
      entries,
      getHeader: (path) => headers.get(path),
      offerType,
    });

    return findings.map((finding) => {
      const test = this.validationRules.find((r) => r.id === finding.rule)!;
      return resultFromTestWithMessage(test, this.id, finding.message);
    });
  }

  summarize(): void {}
}
