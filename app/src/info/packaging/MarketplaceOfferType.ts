// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The kind of Marketplace offer a submission package is for. The marketplace
 * validation suite needs it for rules that depend on intent (for example,
 * behavior packs are only allowed in add-on offers, and the required Store Art
 * differs per offer). It is always supplied by the caller (the `--offer-type`
 * CLI option or the `mctoffertype` header on `/api/validate`), never inferred.
 */
export enum MarketplaceOfferType {
  world = "world",
  addOn = "addon",
  skin = "skin",
  texture = "texture",
  persona = "persona",
  music = "music",
  mashup = "mashup",
  edu = "edu",
}

export const MarketplaceOfferTypeNames: readonly string[] = Object.values(MarketplaceOfferType);

/** Parses an offer type name case-insensitively; returns undefined for anything unrecognized. */
export function parseMarketplaceOfferType(value: string | undefined | null): MarketplaceOfferType | undefined {
  if (!value) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();

  return MarketplaceOfferTypeNames.includes(normalized) ? (normalized as MarketplaceOfferType) : undefined;
}

/**
 * Reads the `mctoffertype` header of an /api/validate request. Undefined error means the request
 * may proceed with offerType (undefined when the header is absent). A header that isn't a known
 * offer type, or that's sent without `mctsuite: marketplace`, is an error rather than ignored.
 */
export function parseOfferTypeHeader(
  offerHeader: string | string[] | undefined,
  isMarketplaceSuite: boolean
): { offerType?: MarketplaceOfferType; error?: string } {
  if (offerHeader === undefined) {
    return {};
  }

  const offerType = typeof offerHeader === "string" ? parseMarketplaceOfferType(offerHeader) : undefined;

  if (offerType === undefined || !isMarketplaceSuite) {
    return {
      error: `The mctoffertype header must be one of ${MarketplaceOfferTypeNames.join(", ")}, and needs mctsuite: marketplace.`,
    };
  }

  return { offerType };
}
