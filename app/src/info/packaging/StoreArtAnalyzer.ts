// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * STORE ART ANALYZER
 * ==================
 *
 * Checks the `Store Art/` and `Marketing Art/` folders of a Marketplace submission against the
 * rules the Marketplace ingestion service applies (its CheckStoreImages and CheckMarketingAssets
 * checks). It's a pure function: the caller supplies the raw entry list and a header for each
 * art file, read with storage/ImageUtilites.ts readImageHeader.
 *
 * STORE ART (every offer)
 * -----------------------
 * Preview media (`.ogg` and `.webm`, any case) is skipped, as ingestion checks it separately.
 * Each other file must use the `.jpg` extension (`.png` for persona offers), exact case, and contain
 * only letters, digits, `.`, `-` and `_`. Its bytes must really be a JPEG (PNG for persona).
 * The file name decides the image kind, by case-insensitive substring, in this order:
 *   panorama    height 450, at most 4000 wide
 *   keyart      any size, never counted against a limit
 *   thumbnail   800x450 (256x256 and in color for persona; 800x450 or 480x270 for Education)
 *   screenshot  800x450
 *   packicon    256x256
 * Any other name is rejected. Required counts depend on what the package contains:
 *   thumbnails   exactly 1 when there is a world, skin pack, persona, resource pack, or Education offer
 *   screenshots  5 to 10 with a world or a standalone resource pack (none required for Education)
 *   packicons    exactly 1 when any resource or behavior pack is present, including a world's own packs
 *   panoramas    exactly 1 with a world (none for Education)
 * Images that fail the extension, name or format check aren't counted.
 *
 * MARKETING ART (every offer except persona)
 * ------------------------------------------
 * Needs a key art (`*keyart.png`, `*keyart_2.jpg`...), a partner art (`*partnerart.png`) and,
 * for worlds and standalone resource packs, at least 5 screenshots (`*screenshot_0.png`...).
 * PNG and JPEG images must be at least 1920x1080, whichever of .png or .jpg they're named. PSD
 * files are accepted without checks. Other files in the folder are ignored.
 *
 * Paths are relative to the package root: the generator removes a wrapper folder (PKGSTRUCT:104)
 * and normalizes backslashes before calling analyzeStoreArt.
 *
 * A package with no `Store Art/` entries at all gets no findings here; PKGSTRUCT already
 * reports the missing folder.
 *
 * Related files:
 * - info/projectGenerators/storeArt/: the STOREART generator that reports these findings.
 * - info/packaging/PackageLayoutAnalyzer.ts: the folder layout these paths follow.
 * - docs/MarketplacePackaging.md: the creator-facing description of each rule.
 */

import { IImageHeader, ImageFormat } from "../../storage/ImageUtilites";
import { MarketplaceOfferType } from "./MarketplaceOfferType";

export enum StoreArtRule {
  wrongExtension = 101,
  invalidFileName = 102,
  wrongImageFormat = 103,
  wrongDimensions = 104,
  grayscaleThumbnail = 105,
  unrecognizedName = 106,
  imageCount = 107,
  keyArtMissing = 108,
  partnerArtMissing = 109,
  marketingScreenshotsMissing = 110,
  marketingImageTooSmall = 111,
}

export interface IStoreArtFinding {
  rule: StoreArtRule;
  message: string;
  path?: string;
}

export interface IStoreArtInput {
  entries: readonly { path: string; isDirectory: boolean }[];
  /** The header of an art file, or undefined when it couldn't be read. */
  getHeader: (path: string) => IImageHeader | undefined;
  offerType?: MarketplaceOfferType;
}

export const StoreArtPrefix = "store art/";
export const MarketingArtPrefix = "marketing art/";

const BedrockWidth = 800;
const BedrockHeight = 450;
const EduWidth = 480;
const EduHeight = 270;
const SmallSize = 256;
const PanoramaHeight = 450;
const PanoramaMaxWidth = 4000;
const MarketingMinWidth = 1920;
const MarketingMinHeight = 1080;
const MarketingScreenshotsRequired = 5;

const FormatNames: { [format in ImageFormat]: string } = {
  png: "PNG",
  jpeg: "JPEG",
  gif: "GIF",
  bmp: "BMP",
  webp: "WebP",
  unknown: "an unknown format",
};

interface IPackageContents {
  hasWorldTemplate: boolean;
  hasSkinPack: boolean;
  hasPersona: boolean;
  hasResourcePack: boolean;
  hasExternalTexturePack: boolean;
  isEdu: boolean;
}

interface IImageCount {
  name: string;
  has: number;
  requires: number;
  limit?: number;
}

const MarketingKeyArt = /keyart(_\d+)?\.(png|jpg|psd)/i;
const MarketingScreenshot = /screenshot_\d\.(png|jpg|psd)/i;
const MarketingPartnerArt = /partnerart.(png|jpg|psd)/i;

/** Ingestion checks these previews separately from the Store Art images. */
const PreviewExtensions = new Set([".ogg", ".webm"]);

/**
 * True for the files whose headers analyzeStoreArt reads. Store Art files with any other
 * extension fail STOREART:101 without being read.
 */
export function isArtFilePath(path: string) {
  const lower = path.toLowerCase();

  if (lower.startsWith(StoreArtPrefix)) {
    return path.endsWith(".jpg") || path.endsWith(".png");
  }

  const leaf = leafOf(lower);
  return (
    lower.startsWith(MarketingArtPrefix) &&
    !lower.endsWith(".psd") &&
    [MarketingKeyArt, MarketingScreenshot, MarketingPartnerArt].some((r) => r.test(leaf))
  );
}

export function analyzeStoreArt(input: IStoreArtInput): IStoreArtFinding[] {
  const contents = getPackageContents(input.entries, input.offerType);
  const findings: IStoreArtFinding[] = [];

  if (input.entries.some((e) => e.path.toLowerCase().startsWith(StoreArtPrefix))) {
    findings.push(...checkStoreArt(input, contents));
  }

  if (!contents.hasPersona && input.offerType !== MarketplaceOfferType.persona) {
    findings.push(...checkMarketingArt(input, contents));
  }

  return findings;
}

function getPackageContents(
  entries: readonly { path: string; isDirectory: boolean }[],
  offerType: MarketplaceOfferType | undefined
): IPackageContents {
  const paths = entries.map((e) => e.path.toLowerCase());
  const isAddOn = offerType === MarketplaceOfferType.addOn;
  const externalPack = isAddOn ? /^content\/(resource|behavior)_packs\/[^/]+\// : /^content\/resource_packs\/[^/]+\//;
  const worldPack = /^content\/world_template\/(resource|behavior)_packs\/[^/]+\//;
  const hasExternalTexturePack = paths.some((p) => externalPack.test(p));

  return {
    hasWorldTemplate: paths.some((p) => p.startsWith("content/world_template/") && !worldPack.test(p)),
    hasSkinPack: paths.some((p) => p.startsWith("content/skin_pack/")),
    hasPersona: paths.some((p) => p.startsWith("content/persona/")),
    hasResourcePack: hasExternalTexturePack || paths.some((p) => worldPack.test(p)),
    hasExternalTexturePack,
    // Without an offer type, an education.json marks an Education world, as it does for CWI.
    isEdu: offerType
      ? offerType === MarketplaceOfferType.edu
      : paths.some((p) => p.startsWith("content/") && p.endsWith("/education.json")),
  };
}

function leafOf(path: string) {
  return path.substring(path.lastIndexOf("/") + 1);
}

function extensionOf(leaf: string) {
  const dot = leaf.lastIndexOf(".");
  return dot < 0 ? "" : leaf.substring(dot);
}

function checkStoreArt(input: IStoreArtInput, contents: IPackageContents): IStoreArtFinding[] {
  const findings: IStoreArtFinding[] = [];
  const persona = contents.hasPersona;
  const expectedExtension = persona ? ".png" : ".jpg";
  const expectedFormat: ImageFormat = persona ? "png" : "jpeg";

  const thumbnails: IImageCount = { name: "thumbnail", has: 0, requires: 0 };
  const screenshots: IImageCount = { name: "screenshot", has: 0, requires: 0 };
  const panoramas: IImageCount = { name: "panorama", has: 0, requires: 0 };
  const packIcons: IImageCount = { name: "packicon", has: 0, requires: 0 };

  const files = input.entries.filter((e) => !e.isDirectory && e.path.toLowerCase().startsWith(StoreArtPrefix));

  for (const { path } of files) {
    const leaf = leafOf(path);
    const extension = extensionOf(leaf);
    const add = (rule: StoreArtRule, message: string) => findings.push({ rule, message, path });

    if (PreviewExtensions.has(extension.toLowerCase())) {
      continue;
    }

    if (extension !== expectedExtension) {
      add(StoreArtRule.wrongExtension, `${path}: Store Art images must use the ${expectedExtension} extension.`);
      continue;
    }

    if (!/^[a-zA-Z._\-\d]*$/.test(leaf) || leaf.substring(0, leaf.length - extension.length).endsWith(".")) {
      add(
        StoreArtRule.invalidFileName,
        `${path}: use only letters, digits, '.', '-' and '_' in Store Art file names, and don't end the name before the extension with '.'.`
      );
      continue;
    }

    const header = input.getHeader(path);

    if (!header || header.format === "unknown") {
      add(StoreArtRule.wrongImageFormat, `${path} isn't a readable image.`);
      continue;
    }

    if (header.format !== expectedFormat) {
      add(
        StoreArtRule.wrongImageFormat,
        `${path} isn't a ${FormatNames[expectedFormat]} image. Its contents are ${FormatNames[header.format]}.`
      );
      continue;
    }

    if (header.width === undefined || header.height === undefined) {
      add(StoreArtRule.wrongImageFormat, `${path} isn't a readable image.`);
      continue;
    }

    const size = `${header.width}x${header.height}`;
    const lower = leaf.toLowerCase();

    if (lower.includes("panorama")) {
      panoramas.has++;

      if (header.height !== PanoramaHeight) {
        add(StoreArtRule.wrongDimensions, `${path}: a panorama must be ${PanoramaHeight} pixels high. It's ${size}.`);
      } else if (header.width > PanoramaMaxWidth) {
        add(
          StoreArtRule.wrongDimensions,
          `${path}: a panorama can be at most ${PanoramaMaxWidth} pixels wide. It's ${size}.`
        );
      }

      continue;
    }

    if (/keyart\d*/.test(lower)) {
      continue;
    }

    let width = BedrockWidth;
    let height = BedrockHeight;
    let isThumbnail = false;

    if (lower.includes("thumbnail")) {
      thumbnails.has++;
      isThumbnail = true;

      if (persona) {
        width = SmallSize;
        height = SmallSize;
      }
    } else if (lower.includes("screenshot")) {
      screenshots.has++;
    } else if (lower.includes("packicon")) {
      packIcons.has++;
      width = SmallSize;
      height = SmallSize;
    } else {
      add(
        StoreArtRule.unrecognizedName,
        `${path}: Store Art file names must contain thumbnail, screenshot, panorama, packicon or keyart.`
      );
      continue;
    }

    if (contents.isEdu && isThumbnail) {
      const isBedrock = header.width === BedrockWidth && header.height === BedrockHeight;
      const isEduSize = header.width === EduWidth && header.height === EduHeight;

      if (!isBedrock && !isEduSize) {
        add(
          StoreArtRule.wrongDimensions,
          `${path} must be ${BedrockWidth}x${BedrockHeight} or ${EduWidth}x${EduHeight}. It's ${size}.`
        );
      }
    } else if (header.width !== width || header.height !== height) {
      add(StoreArtRule.wrongDimensions, `${path} must be ${width}x${height}. It's ${size}.`);
    }

    if (persona && isThumbnail && header.isGrayscale) {
      add(StoreArtRule.grayscaleThumbnail, `${path}: a persona thumbnail must be in color, not grayscale.`);
    }
  }

  if (
    contents.hasExternalTexturePack ||
    contents.hasResourcePack ||
    contents.hasWorldTemplate ||
    contents.hasSkinPack ||
    persona
  ) {
    thumbnails.requires = 1;
  }

  if (contents.hasExternalTexturePack || contents.hasWorldTemplate) {
    screenshots.requires = 5;
    screenshots.limit = 10;
  }

  if (contents.hasResourcePack) {
    packIcons.requires = 1;
  }

  if (contents.hasWorldTemplate) {
    panoramas.requires = 1;
  }

  if (contents.isEdu) {
    thumbnails.requires = 1;
    panoramas.requires = 0;
    screenshots.requires = 0;
  }

  thumbnails.limit = 1;

  for (const count of [thumbnails, screenshots, panoramas, packIcons]) {
    const message = checkCount(count);
    if (message) {
      findings.push({ rule: StoreArtRule.imageCount, message });
    }
  }

  return findings;
}

function checkCount(count: IImageCount): string | undefined {
  const found = `Store Art has ${count.has}.`;

  if (count.requires === 0 && count.limit !== undefined && count.has > count.limit) {
    return `This package can have at most ${count.limit} ${count.name} image(s). ${found}`;
  }

  if (count.requires > 0) {
    if (count.limit !== undefined) {
      if (count.has < count.requires || count.has > count.limit) {
        const range = count.requires === count.limit ? `exactly ${count.limit}` : `${count.requires} to ${count.limit}`;
        return `This package needs ${range} ${count.name} image(s). ${found}`;
      }
    } else if (count.has !== count.requires) {
      return `This package needs exactly ${count.requires} ${count.name} image(s). ${found}`;
    }
  }

  return undefined;
}

function checkMarketingArt(input: IStoreArtInput, contents: IPackageContents): IStoreArtFinding[] {
  const findings: IStoreArtFinding[] = [];
  let keyArt = 0;
  let screenshots = 0;
  let partnerArt = 0;

  const files = input.entries.filter((e) => !e.isDirectory && e.path.toLowerCase().startsWith(MarketingArtPrefix));

  for (const { path } of files) {
    const leaf = leafOf(path);

    if (MarketingKeyArt.test(leaf)) {
      keyArt++;
    } else if (MarketingScreenshot.test(leaf)) {
      screenshots++;
    } else if (MarketingPartnerArt.test(leaf)) {
      partnerArt++;
    } else {
      continue;
    }

    const finding = checkMarketingImage(path, leaf, input.getHeader);
    if (finding) {
      findings.push(finding);
    }
  }

  if (keyArt === 0) {
    findings.push({
      rule: StoreArtRule.keyArtMissing,
      message: "Marketing Art needs a key art image, named like ContentName_MarketingKeyArt.png (or .jpg or .psd).",
    });
  }

  if (partnerArt === 0) {
    findings.push({
      rule: StoreArtRule.partnerArtMissing,
      message: "Marketing Art needs a partner art image, named like ContentName_PartnerArt.png (or .jpg or .psd).",
    });
  }

  if ((contents.hasWorldTemplate || contents.hasExternalTexturePack) && screenshots < MarketingScreenshotsRequired) {
    findings.push({
      rule: StoreArtRule.marketingScreenshotsMissing,
      message: `Marketing Art needs ${MarketingScreenshotsRequired} screenshots but has ${screenshots}. Name them like ContentName_MarketingScreenshot_0.png (or .jpg or .psd).`,
    });
  }

  return findings;
}

function checkMarketingImage(
  path: string,
  leaf: string,
  getHeader: (path: string) => IImageHeader | undefined
): IStoreArtFinding | undefined {
  const extension = extensionOf(leaf).toLowerCase();

  if (extension.endsWith(".psd")) {
    return undefined;
  }

  // Ingestion reads the size from the file's own bytes whatever its extension, so a JPEG named
  // .png is accepted.
  const header = getHeader(path);
  const unreadable = !header || header.width === undefined || header.height === undefined;

  if (unreadable) {
    return { rule: StoreArtRule.marketingImageTooSmall, message: `${path} couldn't be read as an image.`, path };
  }

  if (header.width! < MarketingMinWidth || header.height! < MarketingMinHeight) {
    return {
      rule: StoreArtRule.marketingImageTooSmall,
      message: `${path} must be at least ${MarketingMinWidth}x${MarketingMinHeight}. It's ${header.width}x${header.height}.`,
      path,
    };
  }

  return undefined;
}
