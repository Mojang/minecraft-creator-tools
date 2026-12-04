// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import JSZip from "jszip";
import ZipStorage from "../../../storage/ZipStorage";
import { makeJpeg, makePng, withMetadataSegments } from "../../../test/stubs/app/io/ImageBytes";
import { createStubProject } from "../../../test/stubs/app/projects/StubProject";
import { InfoItemType } from "../../IInfoItemData";
import { MarketplaceOfferType } from "../../packaging/MarketplaceOfferType";
import StoreArtGenerator from "./StoreArtGenerator";

async function projectFromZip(files: { [path: string]: Uint8Array }) {
  const zip = new JSZip();
  for (const path in files) {
    zip.file(path, files[path]);
  }

  const storage = new ZipStorage();
  await storage.loadFromUint8Array(await zip.generateAsync({ type: "uint8array" }));

  return createStubProject([], [], { projectFolder: storage.rootFolder });
}

function marketplaceGenerator(offerType?: MarketplaceOfferType) {
  const generator = new StoreArtGenerator();
  generator.performMarketplacePackagingValidations = true;
  generator.marketplaceOfferType = offerType;
  return generator;
}

const indexes = (results: { generatorIndex: number }[]) => results.map((r) => r.generatorIndex).sort();

describe("StoreArtGenerator", () => {
  // PSDs aren't read, so they satisfy Marketing Art without image bytes.
  const marketingArt: { [path: string]: Uint8Array } = {
    "Marketing Art/Pack_MarketingKeyArt.psd": new Uint8Array(),
    "Marketing Art/Pack_PartnerArt.psd": new Uint8Array(),
  };
  for (let i = 0; i < 5; i++) {
    marketingArt[`Marketing Art/Pack_MarketingScreenshot_${i}.psd`] = new Uint8Array();
  }

  const skinPack = {
    "Content/skin_pack/skins.json": new TextEncoder().encode("{}"),
    "Store Art/thumbnail_0.jpg": makePng(800, 450),
    "Store Art/screenshot_0.jpg": makeJpeg(640, 360),
    ...marketingArt,
  };

  const cases: { name: string; files: { [path: string]: Uint8Array } }[] = [
    { name: "reads each Store Art image's real format and size from the zip", files: skinPack },
    {
      name: "checks the art inside a wrapper folder",
      files: Object.fromEntries(Object.entries(skinPack).map(([path, bytes]) => ["Release/" + path, bytes])),
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const results = await marketplaceGenerator().generate(await projectFromZip(c.files));

      for (const r of results) {
        expect(r.generatorId).to.equal("STOREART");
        expect(r.itemType).to.equal(InfoItemType.error);
      }

      expect(indexes(results)).to.deep.equal([103, 104, 107]);
    });
  }

  it("reads a JPEG whose frame header follows more than 4 MB of metadata", async () => {
    const project = await projectFromZip({
      "Content/world_template/level.dat": new Uint8Array(),
      "Store Art/thumbnail_0.jpg": withMetadataSegments(makeJpeg(480, 270), 70),
      ...marketingArt,
    });

    expect(indexes(await marketplaceGenerator(MarketplaceOfferType.edu).generate(project))).to.deep.equal([]);
  });

  it("keeps the offer type it started with when another validation reconfigures the shared generator", async () => {
    const project = await projectFromZip({
      "Content/world_template/level.dat": new Uint8Array(),
      "Store Art/thumbnail_0.jpg": makeJpeg(480, 270),
      ...marketingArt,
    });
    const generator = marketplaceGenerator(MarketplaceOfferType.edu);

    const pending = generator.generate(project);
    generator.marketplaceOfferType = MarketplaceOfferType.world;

    // Education accepts a 480x270 thumbnail; a world would also get STOREART:104.
    expect(indexes(await pending)).to.deep.equal([]);
  });
});
