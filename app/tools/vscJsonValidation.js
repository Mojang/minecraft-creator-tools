// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Builds the VS Code extension's JSON schema associations from the @minecraft/bedrock-schemas catalog.
//
// Catalog patterns match anywhere in a workspace ("**/entities/**/*.json"). A static
// contributes.jsonValidation entry is active in every workspace and can't check for a pack manifest,
// so those patterns would put the Bedrock entity schema on src/entities/user.json in a web app. The
// catalog patterns are therefore turned into pack-relative patterns ("entities/**/*.json"), and the
// extension anchors them two ways:
//
// - buildJsonValidation: the static contribution, anchored under pack folder names that only Bedrock
//   projects use (behavior_packs/<pack>/, MyAddon_BP/, resource_pack/, ...). See PACK_ROOTS.
// - buildPackSchemaAssociations: the pack-relative patterns by pack type, which the extension anchors
//   at runtime to the folders of discovered Bedrock manifests (a pack opened as the workspace root, or
//   a pack folder with any other name). See app/src/vscode/PackSchemaRegistry.ts.
//
// Anchoring at the pack root also settles nested folder names: RP/models/entity/x.geo.json is under
// models/, so it doesn't match the client entity pattern "entity/**/*.json", and
// RP/textures/blocks/x.texture_set.json doesn't match the BP block pattern.

const COMMON_EXCLUSIONS = ["!**/node_modules/**"];

// Folder names that mark Bedrock packs. VS Code matches paths case-sensitively on Linux and remote
// hosts, so the short names are listed in each casing in use.
// - packContainers hold packs as direct children (behavior_packs/MyPack/, development_behavior_packs/MyPack/).
// - packFolders are pack roots themselves (behavior_pack/, BP/, bp/, MyAddon_BP/, MyAddonBP/, my_addon_bp/).
const PACK_ROOTS = {
  behavior: { packContainers: ["*behavior_packs"], packFolders: ["behavior_pack", "bp", "*BP", "*_bp"] },
  resource: { packContainers: ["*resource_packs"], packFolders: ["resource_pack", "rp", "*RP", "*_rp"] },
};

/** Static fileMatch prefixes for a pack type, each ending in "/". */
function packRootPrefixes(packType) {
  const roots = PACK_ROOTS[packType];
  return [...roots.packContainers.map((name) => `**/${name}/*/`), ...roots.packFolders.map((name) => `**/${name}/`)];
}

function packTypeOf(url) {
  return url.includes("/schemas/bp/") ? "behavior" : url.includes("/schemas/rp/") ? "resource" : undefined;
}

/** "**\/entities/**\/*.json" becomes "entities/**\/*.json"; "**\/tick.json" stays as it is. */
function toPackRelative(pattern) {
  const folder = /^\*\*\/([^/*]+)\/(\*\*\/\*\.json)$/.exec(pattern);
  return folder ? `${folder[1]}/${folder[2]}` : pattern;
}

/**
 * The catalog's schemas with pack-relative fileMatch patterns and the pack type they apply to.
 * Schemas that aren't for a behavior or resource pack are left out.
 * @param {{ schemas: { fileMatch: string[], url: string }[] }} catalog
 * @returns {{ packType: "behavior" | "resource", fileMatch: string[], url: string }[]}
 */
function buildPackSchemaAssociations(catalog) {
  const associations = [];
  for (const schema of catalog.schemas) {
    const packType = packTypeOf(schema.url);
    if (packType) {
      associations.push({ packType, fileMatch: schema.fileMatch.map(toPackRelative), url: schema.url });
    }
  }
  return associations;
}

/**
 * The static contributes.jsonValidation entries, anchored under Bedrock pack folder names.
 * @param {{ schemas: { fileMatch: string[], url: string }[] }} catalog
 * @returns {{ fileMatch: string[], url: string }[]}
 */
function buildJsonValidation(catalog) {
  return buildPackSchemaAssociations(catalog).map(({ packType, fileMatch, url }) => {
    const anchored = [];
    for (const prefix of packRootPrefixes(packType)) {
      for (const pattern of fileMatch) {
        anchored.push(prefix + pattern);
      }
    }
    return { fileMatch: [...anchored, ...COMMON_EXCLUSIONS], url };
  });
}

module.exports = { buildJsonValidation, buildPackSchemaAssociations };
