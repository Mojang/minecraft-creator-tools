// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import CreatorToolsHost from "../app/CreatorToolsHost";
import {
  ensureManifestDependency,
  GENERATED_SCRIPT_ENTRY_MARKER,
  geometryIdentifiers,
  isGeneratedScript,
  mergeLangText,
  mergeLanguagesText,
  relativeImportSpecifier,
  wireGeneratedScripts,
} from "./GeneratedContentMerge";

const LEVER = "scripts/demo_lever.js";
const OUR_ENTRY = `${GENERATED_SCRIPT_ENTRY_MARKER}\nimport "./demo_lever.js";\n`;

function manifestWith(modules: object[], dependencies?: object[]): any {
  return { format_version: 2, header: {}, modules, dependencies };
}

describe("GeneratedContentMerge", () => {
  const originalRandom = CreatorToolsHost.generateCryptoRandomNumber;

  before(() => {
    CreatorToolsHost.generateCryptoRandomNumber = (toVal: number) => Math.floor(Math.random() * toVal);
  });

  after(() => {
    CreatorToolsHost.generateCryptoRandomNumber = originalRandom;
  });

  it("reads geometry identifiers from both model formats, ignoring keys that aren't geometries", () => {
    const model = {
      format_version: "1.8.0",
      "minecraft:geometry": [{ description: { identifier: "geometry.demo.new" } }],
      "geometry.demo.child:geometry.demo.parent": { bones: [] },
      "geometry.demo.note": "not a model",
    };
    expect(geometryIdentifiers(model)).to.deep.equal(["geometry.demo.new", "geometry.demo.child"]);
  });

  it("mergeLangText adds only missing keys and keeps the creator's values", () => {
    const merged = mergeLangText("tile.demo:lamp.name=My Lamp", "tile.demo:lamp.name=Glow Lamp\nitem.demo:a.name=A\n");
    expect(merged).to.equal("tile.demo:lamp.name=My Lamp\nitem.demo:a.name=A\n");
    expect(mergeLangText(merged, "item.demo:a.name=Other\n")).to.equal(undefined);
  });

  it("mergeLanguagesText adds en_US to a list, keeping its comments, and leaves a file that isn't a list", () => {
    expect(mergeLanguagesText('[\n  // shipped\n  "fr_FR"\n]', ["en_US"], "l.json").text).to.equal(
      '[\n  // shipped\n  "fr_FR",\n  "en_US"\n]'
    );
    expect(mergeLanguagesText('["en_US"]', ["en_US"], "l.json")).to.deep.equal({});
    expect(mergeLanguagesText('{ "en_US": true }', ["en_US"], "l.json").warning).to.contain("l.json isn't a JSON list");
  });

  it("gives a pack without scripts a script module, a server dependency, and an entry that imports the script", () => {
    const manifest = manifestWith([{ type: "data" }]);
    const result = wireGeneratedScripts(manifest, [LEVER], undefined);

    expect(manifest.modules[1]).to.include({ type: "script", entry: "scripts/main.js" });
    expect(manifest.dependencies).to.deep.equal([{ module_name: "@minecraft/server", version: "2.0.0" }]);
    expect(result).to.deep.equal({ entryPath: "scripts/main.js", entryText: OUR_ENTRY, warnings: [] });
  });

  it("adds only missing imports to an entry Creator Tools created", () => {
    const manifest = manifestWith(
      [{ type: "script", entry: "./scripts/main.js" }],
      [{ module_name: "@minecraft/server", version: "2.4.0" }]
    );

    expect(wireGeneratedScripts(manifest, [LEVER], OUR_ENTRY).entryText).to.equal(undefined);
    expect(wireGeneratedScripts(manifest, [LEVER, "scripts/x_lever.js"], OUR_ENTRY).entryText).to.equal(
      OUR_ENTRY + 'import "./x_lever.js";\n'
    );
    expect(manifest.modules).to.have.length(1);
    expect(manifest.dependencies).to.have.length(1);
  });

  const leftAlone = [
    {
      name: "the creator's own entry, even with the import in a comment",
      modules: [{ type: "script", entry: "scripts/src/index.js" }],
      entry: '/*\nimport "../demo_lever.js";\n*/\nimport { world } from "@minecraft/server";\n',
      expected: 'import "../demo_lever.js";',
    },
    {
      name: "an entry that isn't there (built from source, say)",
      modules: [{ type: "script", entry: "scripts/src/index.js" }],
      entry: undefined,
      expected: "copy scripts/demo_lever.js next to that source",
    },
    {
      name: "a scripts/main.js no script module runs, even one that imports the script",
      modules: [{ type: "data" }],
      entry: 'import "./demo_lever.js";\n',
      expected: 'Add a script module with "entry": "scripts/main.js"',
    },
    {
      name: "an entry outside the pack",
      modules: [{ type: "script", entry: "../shared/main.js" }],
      entry: undefined,
      expected: "isn't a path inside the pack",
    },
    {
      name: "a pack whose @minecraft/server is older than 2.0.0",
      modules: [{ type: "script", entry: "scripts/main.js" }],
      entry: GENERATED_SCRIPT_ENTRY_MARKER + "\n",
      dependencies: [{ module_name: "@minecraft/server", version: "1.15.0" }],
      expected: "@minecraft/server 2.0.0 or later",
    },
  ];

  for (const scenario of leftAlone) {
    it(`leaves ${scenario.name} alone and says what to do`, () => {
      const manifest = manifestWith(scenario.modules, scenario.dependencies);
      const before = JSON.stringify(manifest);
      const result = wireGeneratedScripts(manifest, [LEVER], scenario.entry);

      expect(result.entryText).to.equal(undefined);
      expect(result.warnings).to.have.length(1);
      expect(result.warnings[0]).to.contain(scenario.expected);
      expect(JSON.stringify(manifest)).to.equal(before);
    });
  }

  it("links to a resource pack's version in the style of the depending manifest's format", () => {
    const uuid = "0f3b2a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const format2 = manifestWith([]);
    const format3 = { ...manifestWith([]), format_version: 3 };

    ensureManifestDependency(format2, { uuid: uuid.toUpperCase(), version: "1.2.3" });
    ensureManifestDependency(format2, { uuid, version: [1, 2, 4] });
    ensureManifestDependency(format3, { uuid, version: "1.2.3-beta" });

    expect(format2.dependencies).to.deep.equal([{ uuid: uuid.toUpperCase(), version: [1, 2, 4] }]);
    expect(format3.dependencies).to.deep.equal([{ uuid, version: "1.2.3-beta" }]);
    expect(ensureManifestDependency(format2, { uuid, version: "1..3" })).to.equal(false);
    expect(ensureManifestDependency(format2, { uuid: "", version: [1, 0, 0] })).to.equal(false);
  });

  it("recognizes a generated script by its lines, not just its marker", () => {
    const generated = '// Generated marker\nconst COMPONENT = "demo:lever_toggle";\nregister(COMPONENT);\n';

    expect(isGeneratedScript(generated.replace(/\n/g, "\r\n"), generated)).to.equal(true);
    expect(
      isGeneratedScript('// Generated marker\nconst COMPONENT = "demo:lever_toggle";\nold();\n', generated)
    ).to.equal(false);
  });

  it("builds import specifiers relative to the entry", () => {
    expect(relativeImportSpecifier("scripts/main.js", LEVER)).to.equal("./demo_lever.js");
    expect(relativeImportSpecifier("scripts/src/index.js", LEVER)).to.equal("../demo_lever.js");
  });
});
