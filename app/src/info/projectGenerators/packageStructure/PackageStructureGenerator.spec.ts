// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import JSZip from "jszip";
import ZipStorage from "../../../storage/ZipStorage";
import { createStubProject } from "../../../test/stubs/app/projects/StubProject";
import { InfoItemType } from "../../IInfoItemData";
import { MarketplaceOfferType } from "../../packaging/MarketplaceOfferType";
import PackageStructureGenerator from "./PackageStructureGenerator";

async function projectFromZip(paths: string[], contents: Record<string, string> = {}) {
  const zip = new JSZip();
  for (const path of paths) {
    zip.file(path, contents[path] ?? "{}");
  }

  const storage = new ZipStorage();
  await storage.loadFromUint8Array(await zip.generateAsync({ type: "uint8array" }));

  return createStubProject([], [], { projectFolder: storage.rootFolder });
}

describe("PackageStructureGenerator", () => {
  const worldWithBehaviorPack = [
    "Content/world_template/manifest.json",
    "Content/world_template/level.dat",
    "Content/world_template/levelname.txt",
    "Content/behavior_packs/bp/manifest.json",
    "Store Art/thumbnail_0.jpg",
  ];

  const cases: {
    name: string;
    paths: string[];
    offerType?: MarketplaceOfferType;
    contents?: Record<string, string>;
    expected: { [index: number]: InfoItemType };
  }[] = [
    {
      name: "reads the raw zip, including files the loader skips",
      paths: [
        "Pack/Content/skin_pack/manifest.json",
        "Pack/Store Art/thumbnail_0.jpg",
        "Pack/Content/skin_pack/art.psd2",
      ],
      expected: { 104: InfoItemType.error, 115: InfoItemType.warning, 117: InfoItemType.info },
    },
    {
      name: "applies offer-type rules when an offer type is given",
      paths: worldWithBehaviorPack,
      offerType: MarketplaceOfferType.world,
      expected: { 108: InfoItemType.warning },
    },
    {
      name: "reports content rules from the zip's file bytes",
      paths: ["Content/skin_pack/manifest.json", "Content/skin_pack/Texts/en_US.lang", "Store Art/thumbnail_0.jpg"],
      contents: { "Content/skin_pack/manifest.json": '{ "header": { "version": "1.0.0.0" } }' },
      offerType: MarketplaceOfferType.skin,
      expected: { 118: InfoItemType.error, 119: InfoItemType.error },
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const generator = new PackageStructureGenerator();
      generator.performMarketplacePackagingValidations = true;
      generator.marketplaceOfferType = c.offerType;

      const results = await generator.generate(await projectFromZip(c.paths, c.contents));
      const actual: { [index: number]: InfoItemType } = {};
      for (const r of results) {
        expect(r.generatorId).to.equal("PKGSTRUCT");
        actual[r.generatorIndex] = r.itemType;
      }

      expect(actual).to.deep.equal(c.expected);
    });
  }
});
