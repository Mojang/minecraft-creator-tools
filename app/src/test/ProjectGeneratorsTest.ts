// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ProjectGeneratorsTest - editor-buffer-safe project edits (languages.json, line-based project files), per-pack
 * localization generation, and Script API typings resolution in ProjectGenerators.
 */

import { expect } from "chai";
import {
  addLanguageToLanguagesJson,
  findScriptModuleConflicts,
  getLineAppendText,
  getMissingLangEntryChanges,
  getScriptTypingsMismatches,
  IScriptModuleDependency,
} from "../lsp/ProjectGenerators";
import { WorkspaceIndex } from "../lsp/WorkspaceIndex";

describe("ProjectGenerators editor edits", () => {
  it("adds a language to the current, unsaved languages.json text and refuses malformed text", () => {
    expect(JSON.parse(addLanguageToLanguagesJson('["fr_FR", "de_DE"]', "en_US").text!)).to.deep.equal([
      "fr_FR",
      "de_DE",
      "en_US",
    ]);
    expect(addLanguageToLanguagesJson('["en_US"]', "en_US")).to.deep.equal({});
    const malformed = addLanguageToLanguagesJson('["fr_FR", ', "en_US");
    expect(malformed.text).to.equal(undefined);
    expect(malformed.error).to.contain("languages.json");
  });

  it("inserts a language in place, keeping comments, trailing commas, indentation, and CRLF", () => {
    const text = '// languages\r\n[\r\n    "fr_FR", // French\r\n    "de_DE",\r\n]\r\n';
    expect(addLanguageToLanguagesJson(text, "en_US").text).to.equal(
      '// languages\r\n[\r\n    "fr_FR", // French\r\n    "de_DE",\r\n    "en_US",\r\n]\r\n'
    );
  });

  it("appends a project file line once, keeping the file's line endings", () => {
    expect(getLineAppendText("a=1\r\nb=2", "c=3", "\r\n")).to.equal("\r\nc=3\r\n");
    expect(getLineAppendText("a=1\n", "c=3")).to.equal("c=3\n");
    expect(getLineAppendText("", "c=3")).to.equal("c=3\n");
    expect(getLineAppendText("a=1\r\n c=3 \r\n", "c=3", "\r\n")).to.equal(undefined);
  });
});

describe("Missing localization entries", () => {
  const manifest = (uuid: string, type: "data" | "resources", dependsOn?: string) =>
    JSON.stringify({
      format_version: 2,
      header: { name: uuid, uuid, version: [1, 0, 0] },
      modules: [{ type, uuid: `${uuid}-m`, version: [1, 0, 0] }],
      ...(dependsOn ? { dependencies: [{ uuid: dependsOn, version: [1, 0, 0] }] } : {}),
    });
  const twoPairs = (): { [path: string]: string } => ({
    "/ws/a_bp/manifest.json": manifest("a-bp", "data", "a-rp"),
    "/ws/a_bp/entities/ghost.json": '{ "minecraft:entity": { "description": { "identifier": "a:ghost" } } }',
    "/ws/a_rp/manifest.json": manifest("a-rp", "resources"),
    "/ws/b_bp/manifest.json": manifest("b-bp", "data", "b-rp"),
    "/ws/b_bp/items/wand.json": '{ "minecraft:item": { "description": { "identifier": "b:wand" } } }',
    "/ws/b_rp/manifest.json": manifest("b-rp", "resources"),
    "/ws/b_rp/texts/languages.json": '["fr_FR"]',
    "/ws/b_rp/entity/pet.json": '{ "minecraft:client_entity": { "description": { "identifier": "b:pet" } } }',
  });
  const build = async (files: { [path: string]: string }, caseSensitive?: boolean) => {
    const index = new WorkspaceIndex(
      {
        readFile: async (path) => files[path],
        listFiles: async (root) => Object.keys(files).filter((p) => p.startsWith(root + "/")),
      },
      { caseSensitive }
    );
    await index.build(["/ws"]);
    return index;
  };
  const textsByPath = (changes: { path: string; text: string }[]) =>
    Object.fromEntries(changes.map((c) => [c.path, c.text]));

  it("matches an existing language file with the file system's case rules", async () => {
    const files = {
      "/ws/a_bp/manifest.json": manifest("a-bp", "data", "a-rp"),
      "/ws/a_bp/entities/ghost.json": '{ "minecraft:entity": { "description": { "identifier": "a:ghost" } } }',
      "/ws/a_rp/manifest.json": manifest("a-rp", "resources"),
      "/ws/a_rp/texts/en_us.lang": "entity.a:ghost.name=Ghost\n",
    };
    const langChange = async (caseSensitive: boolean) => {
      const result = await getMissingLangEntryChanges(await build(files, caseSensitive), "en_US");
      return result.changes.find((c) => c.path.endsWith(".lang"));
    };

    // Case-sensitive: en_us.lang is a different file, so the requested en_US.lang is created with every key.
    expect(await langChange(true)).to.deep.include({
      path: "/ws/a_rp/texts/en_US.lang",
      append: false,
      text: "entity.a:ghost.name=Ghost\nitem.spawn_egg.entity.a:ghost.name=Spawn Ghost\n",
    });
    // Case-insensitive: en_us.lang is the same file, so only the missing key is appended to it.
    expect(await langChange(false)).to.deep.include({
      path: "/ws/a_rp/texts/en_us.lang",
      append: true,
      text: "\nitem.spawn_egg.entity.a:ghost.name=Spawn Ghost\n",
    });
  });

  it("writes each pack's keys to the resource pack its behavior pack depends on", async () => {
    const result = await getMissingLangEntryChanges(await build(twoPairs()));
    expect(result.error).to.equal(undefined);
    expect(textsByPath(result.changes)).to.deep.equal({
      "/ws/a_rp/texts/en_US.lang": "entity.a:ghost.name=Ghost\nitem.spawn_egg.entity.a:ghost.name=Spawn Ghost\n",
      "/ws/a_rp/texts/languages.json": '[\n  "en_US"\n]\n',
      "/ws/b_rp/texts/en_US.lang":
        "entity.b:pet.name=Pet\nitem.spawn_egg.entity.b:pet.name=Spawn Pet\nitem.b:wand.name=Wand\n",
      "/ws/b_rp/texts/languages.json": '[\n  "fr_FR",\n  "en_US"\n]',
    });
    expect(result.added).to.equal(5);
  });

  it("reports content in an unlinked behavior pack instead of picking a resource pack", async () => {
    const result = await getMissingLangEntryChanges(
      await build({
        ...twoPairs(),
        "/ws/c_bp/manifest.json": manifest("c-bp", "data"),
        "/ws/c_bp/blocks/ore.json": '{ "minecraft:block": { "description": { "identifier": "c:ore" } } }',
      })
    );
    expect(result.unresolved!.map((u) => [u.behaviorPack, u.ids])).to.deep.equal([["/ws/c_bp", ["c:ore"]]]);
    expect(result.error).to.contain("/ws/c_bp").and.contain("c:ore");
    expect(result.changes.some((c) => c.text.includes("c:ore"))).to.equal(false);
    expect(result.added).to.equal(5);
  });

  it("registers the language in languages.json when every key is already localized", async () => {
    const files = {
      "/ws/a_bp/manifest.json": manifest("a-bp", "data", "a-rp"),
      "/ws/a_bp/entities/ghost.json": '{ "minecraft:entity": { "description": { "identifier": "a:ghost" } } }',
      "/ws/a_rp/manifest.json": manifest("a-rp", "resources"),
      "/ws/a_rp/texts/en_US.lang": "entity.a:ghost.name=Ghost\nitem.spawn_egg.entity.a:ghost.name=Spawn Ghost\n",
    };
    const languagesPath = "/ws/a_rp/texts/languages.json";

    const missingFile = await getMissingLangEntryChanges(await build(files));
    expect(missingFile.added).to.equal(0);
    expect(missingFile.changes).to.deep.equal([
      { path: languagesPath, append: false, text: '[\n  "en_US"\n]\n', registersLanguage: "en_US" },
    ]);

    const incomplete = await getMissingLangEntryChanges(await build({ ...files, [languagesPath]: '["fr_FR"]' }));
    expect(incomplete.added).to.equal(0);
    expect(incomplete.changes.map((c) => [c.path, c.registersLanguage, JSON.parse(c.text)])).to.deep.equal([
      [languagesPath, "en_US", ["fr_FR", "en_US"]],
    ]);
  });
});

describe("Script API typings", () => {
  const dep = (version: string, manifestPath: string, moduleName = "@minecraft/server"): IScriptModuleDependency => ({
    moduleName,
    version,
    manifestPath,
  });

  it("reports modules that packs request at different versions, independent of discovery order", () => {
    const deps = [
      dep("2.0.0", "/b/manifest.json"),
      dep("1.17.0", "/a/manifest.json"),
      dep("2.0.0", "/c/manifest.json"),
    ];
    const expected = [
      {
        moduleName: "@minecraft/server",
        versions: [
          { version: "1.17.0", manifestPaths: ["/a/manifest.json"] },
          { version: "2.0.0", manifestPaths: ["/b/manifest.json", "/c/manifest.json"] },
        ],
      },
    ];
    expect(findScriptModuleConflicts(deps)).to.deep.equal(expected);
    expect(findScriptModuleConflicts([...deps].reverse())).to.deep.equal(expected);
    expect(findScriptModuleConflicts([dep("2.0.0", "/a"), dep("2.0.0", "/b")])).to.deep.equal([]);
  });

  it("leaves the install spec unset when npm has no matching published build", () => {
    const deps = [dep("2.11.0-beta", "/a"), dep("9.0.0", "/a", "@minecraft/server-ui")];
    const published = { "@minecraft/server": ["2.10.0", "2.11.0"], "@minecraft/server-ui": ["2.0.0"] };
    expect(getScriptTypingsMismatches(deps, {}, published).map((m) => m.installSpec)).to.deep.equal([
      undefined,
      undefined,
    ]);
    // Before (or without) an npm lookup there is nothing to resolve against.
    expect(getScriptTypingsMismatches([dep("2.0.0", "/a")], {})[0].installSpec).to.equal(undefined);
    expect(
      getScriptTypingsMismatches([dep("2.0.0", "/a")], {}, { "@minecraft/server": ["2.0.0"] })[0].installSpec
    ).to.equal("@minecraft/server@2.0.0");
  });

  it("asks an explicit sync to fix a stale package.json even when node_modules matches", () => {
    const deps = [dep("2.0.0", "/a")];
    const published = { "@minecraft/server": ["1.17.0", "2.0.0"] };
    const installed = { "@minecraft/server": "2.0.0" };
    expect(getScriptTypingsMismatches(deps, installed, published)).to.deep.equal([]);
    expect(
      getScriptTypingsMismatches(deps, installed, published, "retail", { "@minecraft/server": "^1.17.0" }).map(
        (m) => m.installSpec
      )
    ).to.deep.equal(["@minecraft/server@2.0.0"]);
    expect(
      getScriptTypingsMismatches(deps, installed, published, "retail", { "@minecraft/server": "^2.0.0" })
    ).to.deep.equal([]);
  });
});
