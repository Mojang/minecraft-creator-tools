// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as path from "path";
import TestPaths from "../test/TestPaths";
import {
  buildPackSchemaRegistry,
  getBedrockPackType,
  IPackSchemaAssociation,
  toFileMatchFolder,
} from "../vscode/PackSchemaAssociations";

// Checks which bundled schema VS Code applies to a file, using the static contributes.jsonValidation
// entries the extension build generates and the registry PackSchemaRegistry builds for discovered packs.

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildJsonValidation, buildPackSchemaAssociations } = require(
  path.join(TestPaths.appRoot, "tools", "vscJsonValidation.js")
);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const catalog = require(path.join(TestPaths.appRoot, "node_modules", "@minecraft", "bedrock-schemas", "catalog.json"));

// Same matching as vscode-json-languageservice's FilePatternAssociation: a leading "/" is dropped, "**/" is
// prepended, the last matching pattern decides, and the glob is tested against the whole document URI.
// "**/" matches zero or more path segments, "*" stays within one segment, and an escaped "\xHH" stays literal.
function globToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith("**/", i)) {
      re += "(?:[^/]*/)*";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      re += ".*";
      i += 1;
    } else if (glob[i] === "*") {
      re += "[^/]*";
    } else if (glob.startsWith("\\x", i)) {
      re += glob.substring(i, i + 4);
      i += 3;
    } else {
      re += glob[i].replace(/[.+^${}()|[\]\\?]/g, "\\$&");
    }
  }
  return new RegExp("^" + re + "$");
}

function matches(fileMatch: string[], uri: string): boolean {
  let match = false;
  for (const pattern of fileMatch) {
    const include = !pattern.startsWith("!");
    const glob = (include ? pattern : pattern.substring(1)).replace(/^\//, "");
    if (globToRegex("**/" + glob).test(uri)) {
      match = include;
    }
  }
  return match;
}

function schemasFor(entries: { fileMatch: string[]; url: string }[], uri: string): string[] {
  return entries.filter((entry) => matches(entry.fileMatch, uri)).map((entry) => entry.url);
}

describe("VS Code extension jsonValidation", () => {
  // The JSON client prefixes extension fileMatch patterns that don't start with "/" with "/".
  const entries = buildJsonValidation(catalog);
  const associations: IPackSchemaAssociation[] = buildPackSchemaAssociations(catalog);

  it("applies static schemas only inside recognized pack folders, by the pack's top-level folder", () => {
    const cases: [string, string[]][] = [
      ["file:///work/web/src/entities/user.json", []],
      ["file:///work/web/src/models/entity/user.json", []],
      ["file:///work/web/items/catalog.json", []],
      ["file:///work/com.mojang/behavior_packs/MyPack/entities/x.json", ["./schemas/bp/entities/index.schema.json"]],
      ["file:///work/development_behavior_packs/MyPack/items/x.json", ["./schemas/bp/items/index.schema.json"]],
      ["file:///work/MyAddon/BP/entities/x.json", ["./schemas/bp/entities/index.schema.json"]],
      ["file:///work/MyAddon/RP/models/entity/robot.geo.json", ["./schemas/rp/models/index.schema.json"]],
      ["file:///work/MyAddon/RP/entity/robot.entity.json", ["./schemas/rp/entity/index.schema.json"]],
      ["file:///work/MyAddon/RP/animations/gm1/attachables/hat.animation.json", []],
      ["file:///work/addon/BP/loot_tables/entities/robot.json", ["./schemas/bp/loot_tables/index.schema.json"]],
      ["file:///work/addon/my_addon_bp/entities/mobs/robot.json", ["./schemas/bp/entities/index.schema.json"]],
      ["file:///work/addon/rp/animations/x.json", []],
      ["file:///work/addon/bp/entity/x.json", []],
      ["file:///work/vanilla/resource_pack/animations/actor.animation.json", []],
      ["file:///work/addon/pack_RP/textures/blocks/stone.texture_set.json", []],
      ["file:///work/addon/BP/node_modules/x/entities/y.json", []],
    ];

    for (const [uri, expected] of cases) {
      expect(schemasFor(entries, uri), uri).to.deep.equal(expected);
    }
  });

  it("applies schemas to a pack opened as the workspace root only after its manifest is found", () => {
    const resolveUrl = (url: string) => "file:///ext/" + url.substring(2);
    const entityUri = "file:///c:/work/My Pack/entities/x.json";

    expect(schemasFor(entries, entityUri)).to.deep.equal([]);
    expect(buildPackSchemaRegistry([], associations, resolveUrl)).to.deep.equal({ schemas: [] });

    const registry = buildPackSchemaRegistry(
      [{ folderPath: "/C:/work/My Pack", packType: "behavior" }],
      associations,
      resolveUrl
    );
    expect(schemasFor(registry.schemas, entityUri)).to.deep.equal([
      "file:///ext/schemas/bp/entities/index.schema.json",
    ]);
    expect(schemasFor(registry.schemas, "file:///c:/work/My Pack/entity/x.json")).to.deep.equal([]);
    expect(schemasFor(registry.schemas, "file:///c:/work/other/entities/x.json")).to.deep.equal([]);
    expect(schemasFor(registry.schemas, "file:///c:/work/My Pack/models/entities/x.json")).to.deep.equal([]);
  });

  it("escapes glob characters in a discovered pack folder", () => {
    expect(toFileMatchFolder("/C:/packs/[1] {a,b}#?/")).to.equal("/c:/packs/\\x5b1\\x5d \\x7ba\\x2cb\\x7d%23%3F");
    const registry = buildPackSchemaRegistry(
      [{ folderPath: "/packs/[1]", packType: "resource" }],
      associations,
      (url) => url
    );
    expect(schemasFor(registry.schemas, "file:///packs/[1]/entity/x.json")).to.deep.equal([
      "./schemas/rp/entity/index.schema.json",
    ]);
    expect(schemasFor(registry.schemas, "file:///packs/1/entity/x.json")).to.deep.equal([]);
  });

  it("reads the pack type from a manifest's modules, including JSONC manifests", () => {
    const manifest = (modules: unknown[]) =>
      JSON.stringify({ format_version: 2, header: { uuid: "a", version: [1, 0, 0] }, modules });
    expect(getBedrockPackType(manifest([{ type: "data" }]))).to.equal("behavior");
    expect(getBedrockPackType(manifest([{ type: "script" }]))).to.equal("behavior");
    expect(getBedrockPackType(manifest([{ type: "resources" }]))).to.equal("resource");
    expect(getBedrockPackType(manifest([{ type: "skin_pack" }]))).to.equal(undefined);
    expect(getBedrockPackType(JSON.stringify({ name: "web app", modules: [{ type: "data" }] }))).to.equal(undefined);
    expect(getBedrockPackType("{ not json")).to.equal(undefined);
    expect(getBedrockPackType('{ "header": { "uuid": "a" }, "modules": [{ "type": "data" }] } }')).to.equal(undefined);

    const jsoncResourceManifest =
      '\uFEFF{\n  // resource pack\n  "format_version": 2,\n  "header": { "uuid": "a", },\n' +
      '  "modules": [{ "type": "resources", /* client */ },],\n}';
    const packType = getBedrockPackType(jsoncResourceManifest);
    expect(packType).to.equal("resource");
    const registry = buildPackSchemaRegistry(
      [{ folderPath: "/work/Custom", packType: packType! }],
      associations,
      (url) => url
    );
    expect(schemasFor(registry.schemas, "file:///work/Custom/entity/x.json")).to.deep.equal([
      "./schemas/rp/entity/index.schema.json",
    ]);
  });
});
