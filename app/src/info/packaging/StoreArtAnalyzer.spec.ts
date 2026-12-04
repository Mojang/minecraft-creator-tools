// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { IImageHeader } from "../../storage/ImageUtilites";
import { MarketplaceOfferType } from "./MarketplaceOfferType";
import { analyzeStoreArt, StoreArtRule } from "./StoreArtAnalyzer";

const jpeg = (width: number, height: number): IImageHeader => ({ format: "jpeg", width, height });
const png = (width: number, height: number, isGrayscale = false): IImageHeader => ({
  format: "png",
  width,
  height,
  isGrayscale,
});

type Files = { [path: string]: IImageHeader | undefined };

/** A world with its own resource pack and every Store Art and Marketing Art image it needs. */
const validWorld: Files = {
  "Content/world_template/level.dat": undefined,
  "Content/world_template/resource_packs/rp/manifest.json": undefined,
  "Store Art/thumbnail_0.jpg": jpeg(800, 450),
  "Store Art/panorama_0.jpg": jpeg(2400, 450),
  "Store Art/packicon_0.jpg": jpeg(256, 256),
  "Store Art/keyart.jpg": jpeg(1920, 1080),
  "Marketing Art/Pack_MarketingKeyArt.png": png(1920, 1080),
  "Marketing Art/Pack_PartnerArt.psd": undefined,
  "Marketing Art/notes.txt": undefined,
};
for (let i = 0; i < 5; i++) {
  validWorld[`Store Art/screenshot_${i}.jpg`] = jpeg(800, 450);
  validWorld[`Marketing Art/Pack_MarketingScreenshot_${i}.jpg`] = jpeg(3840, 2160);
}

const marketingArt: Files = Object.fromEntries(
  Object.entries(validWorld).filter(([path]) => path.startsWith("Marketing Art/"))
);

function run(files: Files, offerType?: MarketplaceOfferType) {
  const findings = analyzeStoreArt({
    entries: Object.keys(files).map((path) => ({ path, isDirectory: false })),
    getHeader: (path) => files[path],
    offerType,
  });

  return findings.map((f) => f.rule).sort();
}

describe("analyzeStoreArt", () => {
  const cases: { name: string; files: Files; offerType?: MarketplaceOfferType; expected: StoreArtRule[] }[] = [
    { name: "accepts a complete world", files: validWorld, offerType: MarketplaceOfferType.world, expected: [] },
    {
      name: "checks each Store Art file's extension, name, format, size and kind",
      files: {
        "Content/skin_pack/skins.json": undefined,
        "Store Art/thumbnail.JPG": jpeg(800, 450),
        "Store Art/my thumbnail.jpg": jpeg(800, 450),
        "Store Art/thumbnail.jpg": png(800, 450),
        "Store Art/screenshot_0.jpg": jpeg(640, 360),
        "Store Art/cover.jpg": jpeg(800, 450),
        ...marketingArt,
      },
      expected: [
        StoreArtRule.wrongExtension,
        StoreArtRule.invalidFileName,
        StoreArtRule.wrongImageFormat,
        StoreArtRule.wrongDimensions,
        StoreArtRule.unrecognizedName,
        StoreArtRule.imageCount,
      ],
    },
    {
      name: "requires panorama, pack icon and screenshot counts for a world",
      files: {
        "Content/world_template/level.dat": undefined,
        "Content/world_template/behavior_packs/bp/manifest.json": undefined,
        "Store Art/thumbnail_0.jpg": jpeg(800, 450),
        ...marketingArt,
      },
      expected: [StoreArtRule.imageCount, StoreArtRule.imageCount, StoreArtRule.imageCount],
    },
    {
      name: "skips preview media and reads Marketing Art size whatever the extension, like ingestion",
      files: {
        ...validWorld,
        "Store Art/0b6f6c2e-1d3a-4c5e-9f00-2a7b8c9d0e1f.ogg": undefined,
        "Store Art/preview.webm": undefined,
        "Marketing Art/Pack_MarketingKeyArt.png": jpeg(1920, 1080),
      },
      expected: [],
    },
    {
      name: "requires Marketing Art without an offer type",
      files: Object.fromEntries(Object.entries(validWorld).filter(([path]) => !path.includes("PartnerArt"))),
      expected: [StoreArtRule.partnerArtMissing],
    },
    {
      name: "requires a color PNG thumbnail for persona content, and no Marketing Art",
      files: { "Content/persona/piece.json": undefined, "Store Art/thumbnail.png": png(256, 256, true) },
      expected: [StoreArtRule.grayscaleThumbnail],
    },
    {
      name: "uses the Education rules without an offer type when the world has an education.json",
      files: {
        ...marketingArt,
        "Content/world_template/level.dat": undefined,
        "Content/world_template/education.json": undefined,
        "Store Art/thumbnail.jpg": jpeg(480, 270),
      },
      // The standard rules would add STOREART:104 for the thumbnail and 107 for panorama and screenshots.
      expected: [],
    },
    {
      name: "accepts an Education thumbnail size and still requires Marketing Art",
      files: { "Content/world_template/level.dat": undefined, "Store Art/thumbnail.jpg": jpeg(480, 270) },
      offerType: MarketplaceOfferType.edu,
      expected: [StoreArtRule.keyArtMissing, StoreArtRule.partnerArtMissing, StoreArtRule.marketingScreenshotsMissing],
    },
    {
      name: "checks Marketing Art image sizes",
      files: { ...validWorld, "Marketing Art/Pack_MarketingKeyArt.png": png(1280, 720) },
      offerType: MarketplaceOfferType.world,
      expected: [StoreArtRule.marketingImageTooSmall],
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(run(c.files, c.offerType)).to.deep.equal([...c.expected].sort());
    });
  }
});
