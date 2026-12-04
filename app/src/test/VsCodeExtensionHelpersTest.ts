// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * VsCodeExtensionHelpersTest - pure helpers behind the VS Code extension: mapping file watcher URIs to
 * storage paths, and deciding when to start the Bedrock language client.
 */

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import TestPaths from "./TestPaths";
import { getStorageRelativePath, IUriParts } from "../vscode/WatchedUriPath";
import {
  getDocumentStartDecision,
  getManifestSearchFolders,
  isBedrockManifest,
} from "../vscode/BedrockClientActivation";
import { findChangedDocument, planEditedDocumentSaves } from "../vscode/EditedDocumentSaves";
import { getBedrockPackType } from "../vscode/PackSchemaAssociations";

const file = (path: string, authority = ""): IUriParts => ({ scheme: "file", authority, path });

describe("getStorageRelativePath", () => {
  const root = file("/c:/My Projects/proj");

  const cases: [string, IUriParts, string | undefined][] = [
    ["a name with a space", file("/c:/My Projects/proj/BP/entities/my mob.json"), "/BP/entities/my mob.json"],
    ["a percent sign", file("/c:/My Projects/proj/BP/100% done.json"), "/BP/100% done.json"],
    [
      "an escape-like name, not decoded again",
      file("/c:/My Projects/proj/BP/100%25 done.json"),
      "/BP/100%25 done.json",
    ],
    ["non-ASCII folders and names", file("/c:/My Projects/proj/RP/textes/café/über.png"), "/RP/textes/café/über.png"],
    ["a different drive letter case", file("/C:/My Projects/proj/BP/a.json"), "/BP/a.json"],
    ["a sibling root that shares a prefix", file("/c:/My Projects/proj2/BP/a.json"), undefined],
    ["the root itself", file("/c:/My Projects/proj"), undefined],
    ["a path outside the root", file("/c:/Other/BP/a.json"), undefined],
    ["a different scheme", { scheme: "untitled", authority: "", path: "/c:/My Projects/proj/a.json" }, undefined],
  ];

  for (const [name, target, expected] of cases) {
    it(`handles ${name}`, () => {
      expect(getStorageRelativePath(root, target)).to.equal(expected);
    });
  }

  it("matches the remote authority", () => {
    const remoteRoot = { scheme: "vscode-remote", authority: "ssh-remote+box", path: "/home/me/proj/" };
    const inside = { ...remoteRoot, path: "/home/me/proj/BP/a b.json" };

    expect(getStorageRelativePath(remoteRoot, inside)).to.equal("/BP/a b.json");
    expect(getStorageRelativePath(remoteRoot, { ...inside, authority: "ssh-remote+other" })).to.equal(undefined);
  });
});

describe("Bedrock language client start", () => {
  const decisions: [string, string, string][] = [
    ["mcfunction", "/w/BP/functions/a.mcfunction", "start"],
    ["bc-minecraft-language", "/w/RP/texts/en_US.lang", "start"],
    ["plaintext", "/w/.mcattributes", "start"],
    ["json", "/w/BP/entities/a.json", "checkPack"],
    ["jsonc", "/w/tsconfig.json", "checkPack"],
    ["typescript", "/w/src/index.ts", "ignore"],
  ];

  for (const [languageId, fileName, expected] of decisions) {
    it(`returns ${expected} for ${languageId} ${fileName}`, () => {
      expect(getDocumentStartDecision(languageId, fileName)).to.equal(expected);
    });
  }

  it("recognizes only Bedrock pack manifests", () => {
    const pack = { format_version: 2, header: { name: "P", uuid: "6f4b0d0e-1111-4a4a-8b8b-000000000000" } };

    expect(isBedrockManifest(JSON.stringify(pack))).to.equal(true);
    expect(isBedrockManifest("\uFEFF" + JSON.stringify(pack))).to.equal(true);
    expect(isBedrockManifest(JSON.stringify({ manifest_version: 3, name: "Browser extension" }))).to.equal(false);
    expect(isBedrockManifest(JSON.stringify({ name: "PWA", short_name: "P", start_url: "/" }))).to.equal(false);
    expect(isBedrockManifest(JSON.stringify({ format_version: 2, header: { name: "No uuid" } }))).to.equal(false);
    expect(isBedrockManifest("{ not json")).to.equal(false);

    const jsoncBehaviorManifest =
      '{\n  // custom-named behavior pack\n  "format_version": 2,\n' +
      '  "header": { "name": "P", "uuid": "6f4b0d0e-1111-4a4a-8b8b-000000000000", },\n' +
      '  "modules": [{ "type": "data" }],\n}';
    expect(isBedrockManifest(jsoncBehaviorManifest)).to.equal(true);
    expect(isBedrockManifest('{ /* browser */ "manifest_version": 3, "name": "Ext", }')).to.equal(false);
  });
});

describe("Bedrock pack manifest search", () => {
  it("checks the document's folders up to the workspace root, within the depth limit", () => {
    expect(getManifestSearchFolders("/w/BP/entities/mobs/a.json", "/w/", 6)).to.deep.equal([
      "/w/BP/entities/mobs",
      "/w/BP/entities",
      "/w/BP",
      "/w",
    ]);
    expect(getManifestSearchFolders("/w/BP/entities/mobs/a.json", "/w", 2)).to.deep.equal([
      "/w/BP/entities/mobs",
      "/w/BP/entities",
    ]);
    expect(getManifestSearchFolders("/w2/BP/a.json", "/w", 6)).to.deep.equal([]);
  });
});

describe("Bedrock pack type classification", () => {
  const manifest = (type: string) => JSON.stringify({ header: { uuid: "a" }, modules: [{ type }] });

  it("treats legacy javascript modules as behavior packs and excludes skin packs", () => {
    expect(getBedrockPackType(manifest("javascript"))).to.equal("behavior");
    expect(getBedrockPackType(manifest("skin_pack"))).to.equal(undefined);
  });
});

describe("VS Code extension manifest", () => {
  it("hides every desktop-only command from the web command palette", () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(TestPaths.appRoot, "vscode", "package.json"), "utf8"));
    const paletteWhen = new Map<string, string>(
      packageJson.contributes.menus.commandPalette.map((entry: any) => [entry.command, entry.when])
    );
    const desktopOnly = packageJson.contributes.commands.filter((command: any) => command.enablement === "!isWeb");

    expect(desktopOnly.length).to.be.greaterThan(0);
    for (const command of desktopOnly) {
      expect(paletteWhen.get(command.command), command.command).to.equal("!isWeb");
    }
  });
});

describe("planEditedDocumentSaves", () => {
  it("saves only documents that were clean before the edit", () => {
    const plan = planEditedDocumentSaves([
      { uri: "file:///w/RP/texts/en_US.lang", wasDirty: false, version: 1 },
      { uri: "file:///w/RP/texts/languages.json", wasDirty: true, version: 1 },
      { uri: "file:///w/RP/texts/en_US.lang", wasDirty: true, version: 1 },
    ]);

    expect(plan).to.deep.equal({
      save: ["file:///w/RP/texts/en_US.lang"],
      leaveUnsaved: ["file:///w/RP/texts/languages.json"],
    });
  });

  it("finds a document that changed or closed after its edit was computed", () => {
    const documents = [
      { uri: "file:///w/RP/texts/en_US.lang", wasDirty: false, version: 3 },
      { uri: "file:///w/RP/texts/languages.json", wasDirty: false, version: 1 },
    ];
    const versions = (current: { [uri: string]: number }) => (uri: string) => current[uri];
    const lang = "file:///w/RP/texts/en_US.lang";
    const languages = "file:///w/RP/texts/languages.json";

    expect(findChangedDocument(documents, versions({ [lang]: 3, [languages]: 1 }))).to.equal(undefined);
    expect(findChangedDocument(documents, versions({ [lang]: 3, [languages]: 2 }))).to.equal(languages);
    expect(findChangedDocument(documents, versions({ [languages]: 1 }))).to.equal(lang);
  });
});
