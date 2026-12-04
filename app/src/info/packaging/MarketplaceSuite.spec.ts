// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { ProjectInfoSuite } from "../IProjectInfoData";
import ProjectInfoSet from "../ProjectInfoSet";
import GeneratorRegistrations, { MarketplaceSuiteGeneratorIds } from "../registration/GeneratorRegistrations";
import { MarketplaceOfferType, parseMarketplaceOfferType, parseOfferTypeHeader } from "./MarketplaceOfferType";

describe("marketplace suite", () => {
  const allGenerators = [
    ...GeneratorRegistrations.projectGenerators,
    ...GeneratorRegistrations.itemGenerators,
    ...GeneratorRegistrations.fileGenerators,
  ];

  it("runs exactly the packaging generators, and the default suite skips the new ones", () => {
    const ids = (suite: ProjectInfoSuite) =>
      allGenerators.filter((g) => ProjectInfoSet.generatorMatchesSuite(g, suite)).map((g) => g.id);

    expect(ids(ProjectInfoSuite.marketplace)).to.have.members([...MarketplaceSuiteGeneratorIds]);
    expect(ids(ProjectInfoSuite.defaultInDevelopment)).to.not.include("PKGSTRUCT");
  });

  it("turns packaging checks on only for the marketplace suite", () => {
    const generator = GeneratorRegistrations.projectGenerators.find((g) => g.id === "PKGSTRUCT") as any;

    GeneratorRegistrations.configureForSuite(generator, ProjectInfoSuite.marketplace, MarketplaceOfferType.skin);
    expect([generator.performMarketplacePackagingValidations, generator.marketplaceOfferType]).to.deep.equal([
      true,
      MarketplaceOfferType.skin,
    ]);

    GeneratorRegistrations.configureForSuite(generator, ProjectInfoSuite.defaultInDevelopment);
    expect([generator.performMarketplacePackagingValidations, generator.marketplaceOfferType]).to.deep.equal([
      false,
      undefined,
    ]);
  });

  it("parses offer types case-insensitively", () => {
    const cases: [string | undefined, MarketplaceOfferType | undefined][] = [
      ["AddOn", MarketplaceOfferType.addOn],
      [" world ", MarketplaceOfferType.world],
      ["worlds", undefined],
      [undefined, undefined],
    ];

    for (const [input, expected] of cases) {
      expect(parseMarketplaceOfferType(input), String(input)).to.equal(expected);
    }
  });

  it("rejects an mctoffertype header that's unknown or sent without the marketplace suite", () => {
    expect(parseOfferTypeHeader(undefined, false)).to.deep.equal({});
    expect(parseOfferTypeHeader("World", true)).to.deep.equal({ offerType: MarketplaceOfferType.world });

    for (const [header, isMarketplace] of [
      ["worlds", true],
      ["world", false],
      [["world", "addon"], true],
    ] as const) {
      expect(parseOfferTypeHeader(header as string | string[], isMarketplace).error, String(header)).to.be.a("string");
    }
  });
});
