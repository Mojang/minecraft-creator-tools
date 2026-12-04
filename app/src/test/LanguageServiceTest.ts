// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * LanguageServiceTest - tests for the editor-neutral BedrockLanguageService, the cross-pack
 * WorkspaceIndex, .lang language support, and project configuration files (.mcattributes,
 * .mcdefinitions, .mcignore, mc-disable comments).
 */

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";

import {
  BedrockLanguageService,
  findReferenceRanges,
  getDocumentLanguage,
  getOrderedWorkspaceEdit,
  IRange,
  isValidFunctionName,
  ReferenceKind,
  tokenizeCommand,
  upgradeLegacyExecute,
} from "../lsp/BedrockLanguageService";
import { isRealPathWithin } from "../vscode/WorkspacePathGuard";
import TestPaths from "./TestPaths";
import { getCoordinateComponents } from "../langcore/mcfunction/CommandOverloadMatcher";
import { IWorkspaceFileSystem, WorkspaceIndex } from "../lsp/WorkspaceIndex";
import {
  buildProjectCheatSheet,
  generatePackManifests,
  getManifestScriptDependencies,
  getMissingLangEntryChanges,
  getScriptTypingsMismatches,
  resolveScriptTypingsVersion,
  SAFE_INSTALL_SPEC,
  scriptTypingsMatch,
} from "../lsp/ProjectGenerators";
import {
  getExpectedLangKeys,
  langCompletionGenerator,
  langDiagnosticGenerator,
  parseLangFile,
} from "../langcore/lang/LangLanguage";
import {
  filterSuppressedDiagnostics,
  getDisabledCodes,
  getEquivalentCodes,
  parseDisableDirectives,
  parseMcAttributes,
  parseMcDefinitions,
  resolveProjectFeatureSettings,
} from "../langcore/project/McProjectConfig";
import { DiagnosticSeverity, IDiagnostic } from "../langcore/json/JsonDiagnostics";

class MemoryFileSystem implements IWorkspaceFileSystem {
  private readonly files: { [path: string]: string };

  constructor(files: { [path: string]: string }) {
    this.files = files;
  }

  async readFile(path: string): Promise<string | undefined> {
    return this.files[path];
  }

  async listFiles(root: string): Promise<string[]> {
    return Object.keys(this.files).filter((p) => p.startsWith(root + "/"));
  }

  async exists(path: string): Promise<boolean> {
    return path in this.files;
  }
}

const BP_MANIFEST = JSON.stringify({
  format_version: 2,
  header: { name: "Test BP", uuid: "11111111-1111-1111-1111-111111111111", min_engine_version: [1, 21, 0] },
  modules: [
    { type: "data", uuid: "22222222-2222-2222-2222-222222222222", version: [1, 0, 0] },
    { type: "script", language: "javascript", uuid: "55555555-5555-5555-5555-555555555555", version: [1, 0, 0] },
  ],
});

const RP_MANIFEST = JSON.stringify({
  format_version: 2,
  header: { name: "Test RP", uuid: "33333333-3333-3333-3333-333333333333", min_engine_version: [1, 21, 0] },
  modules: [{ type: "resources", uuid: "44444444-4444-4444-4444-444444444444", version: [1, 0, 0] }],
});

const ENTITY = `{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "test:ghost" },
    "component_groups": { "angry": { "minecraft:type_family": { "family": ["ghost", "monster"] } } },
    "components": { "minecraft:health": { "value": 10 } },
    "events": { "test:anger": {}, "test:calm": {} }
  }
}`;

const ITEM = `{ "format_version": "1.21.0", "minecraft:item": { "description": { "identifier": "test:wand" } } }`;

const ROOT = "/ws";

function baseFiles(): { [path: string]: string } {
  return {
    [`${ROOT}/BP/manifest.json`]: BP_MANIFEST,
    [`${ROOT}/BP/functions/setup.mcfunction`]:
      "scoreboard objectives add kills dummy\ntag @s add hunter\nfunction util/heal\n",
    [`${ROOT}/BP/functions/util/heal.mcfunction`]: "effect @s instant_health 1 1\n",
    [`${ROOT}/BP/entities/ghost.json`]: ENTITY,
    [`${ROOT}/BP/items/wand.json`]: ITEM,
    [`${ROOT}/BP/scripts/main.js`]:
      `import { world } from "@minecraft/server";\n` +
      `world.getPlayers()[0].addTag("scripted"); world.scoreboard.addObjective("deaths");`,
    [`${ROOT}/RP/manifest.json`]: RP_MANIFEST,
    [`${ROOT}/RP/texts/en_US.lang`]: "entity.test:ghost.name=Ghost\n",
    [`${ROOT}/RP/texts/de_DE.lang`]: "entity.test:ghost.name=Geist\n",
    [`${ROOT}/.mcdefinitions`]: "tag=external\nobjective=money\ntag=!hunter_old\n",
    [`${ROOT}/.mcignore`]: "ignored/\n",
    [`${ROOT}/ignored/BP/manifest.json`]: BP_MANIFEST,
    [`${ROOT}/ignored/BP/functions/skip.mcfunction`]: "tag @s add should_not_index\n",
  };
}

async function createService(extra: { [path: string]: string } = {}) {
  const index = new WorkspaceIndex(new MemoryFileSystem({ ...baseFiles(), ...extra }));
  await index.build([ROOT]);
  return new BedrockLanguageService(index);
}

async function createIndexed(extra: { [path: string]: string } = {}) {
  const service = await createService(extra);
  return { service, index: service.indexFor() };
}

const FN = `${ROOT}/BP/functions/test.mcfunction`;
const codesOf = (diagnostics: IDiagnostic[]) => diagnostics.map((d) => d.code);
const labelsOf = (items: { label: string }[]) => items.map((i) => i.label);

/** A file's text after applying its single-line rename edits. */
function applyRenameEdits(
  result: { changes: { path: string; edits: { range: IRange; newText: string }[] }[] },
  path: string,
  text: string
): string {
  const lines = text.split("\n");
  const edits = [...(result.changes.find((c) => c.path === path)?.edits ?? [])];
  edits.sort((a, b) => b.range.start.line - a.range.start.line || b.range.start.character - a.range.start.character);
  for (const { range, newText } of edits) {
    const line = lines[range.start.line];
    lines[range.start.line] = line.substring(0, range.start.character) + newText + line.substring(range.end.character);
  }
  return lines.join("\n");
}

describe("Lang language", () => {
  it("parses entries with tab comments", () => {
    const parsed = parseLangFile("## header\nitem.test:wand.name=Wand\t## a comment\n");
    expect(parsed.entries).to.have.length(1);
    expect(parsed.entries[0].key).to.equal("item.test:wand.name");
    expect(parsed.entries[0].value).to.equal("Wand");
    expect(parsed.entries[0].comment).to.equal("a comment");
    expect(parsed.entries[0].line).to.equal(2);
  });

  it("reports common .lang mistakes", () => {
    const codes = codesOf(
      langDiagnosticGenerator.analyze(
        ["# bad comment", "no separator", "=empty", "a.b=1", "a.b=2", "x.y=value ## needs tab"].join("\n")
      )
    );
    expect(codes).to.include("LANG_SINGLE_HASH_COMMENT");
    expect(codes).to.include("LANG_MISSING_SEPARATOR");
    expect(codes).to.include("LANG_EMPTY_KEY");
    expect(codes).to.include("LANG_DUPLICATE_KEY");
    expect(codes).to.include("LANG_INLINE_COMMENT_NEEDS_TAB");
  });

  it("does not flag valid files", () => {
    expect(langDiagnosticGenerator.analyze("## comment\nitem.test:wand.name=Wand\t## note\n")).to.deep.equal([]);
  });

  it("produces the keys the game looks up for custom content", () => {
    const keys = getExpectedLangKeys({ entities: ["test:ghost"], blocks: ["test:ore"], items: ["test:wand"] }).map(
      (k) => k.key
    );
    expect(keys).to.deep.equal([
      "entity.test:ghost.name",
      "item.spawn_egg.entity.test:ghost.name",
      "tile.test:ore.name",
      "item.test:wand.name",
    ]);
  });

  it("completes missing keys, comments, and format codes", () => {
    const keys = langCompletionGenerator.generateCompletions({
      lineText: "",
      cursorOffset: 0,
      documentText: "entity.test:ghost.name=Ghost\n",
      entities: ["test:ghost"],
    });
    expect(labelsOf(keys)).to.include("item.spawn_egg.entity.test:ghost.name");
    expect(labelsOf(keys)).to.not.include("entity.test:ghost.name");
    expect(labelsOf(keys)).to.include("##");

    const formats = langCompletionGenerator.generateCompletions({ lineText: "a=", cursorOffset: 2, documentText: "" });
    expect(formats.some((f) => f.insertText === "§c")).to.equal(true);
  });
});

describe("Project configuration files", () => {
  it("parses .mcattributes with lowercased keys", () => {
    const attributes = parseMcAttributes("# comment\nDiagnostic.Enable=false\ndiagnostic.disable.TAG_UNDEFINED=true\n");
    expect(attributes.get("diagnostic.enable")).to.equal("false");
    expect(Array.from(getDisabledCodes(attributes))).to.include("tag_undefined");
    expect(resolveProjectFeatureSettings(attributes).diagnosticsEnabled).to.equal(false);
  });

  it("parses .mcdefinitions includes and exclusions", () => {
    const definitions = parseMcDefinitions("tag=a\ntag=!b\n// comment\nobjective = score \n");
    expect(Array.from(definitions.get("tag")!.include)).to.deep.equal(["a"]);
    expect(Array.from(definitions.get("tag")!.exclude)).to.deep.equal(["b"]);
    expect(Array.from(definitions.get("objective")!.include)).to.deep.equal(["score"]);
  });

  it("suppresses diagnostics with mc-disable comments and Blockception codes", () => {
    const diagnostic = (line: number, code: string): IDiagnostic => ({
      startLine: line,
      startColumn: 1,
      endLine: line,
      endColumn: 2,
      message: "",
      severity: DiagnosticSeverity.Warning,
      source: "test",
      code,
    });
    const text = "# mc-disable-next-line minecraft.tag.missing\ntag @s add x\nsay hi\n";
    const directives = parseDisableDirectives(text);
    const kept = filterSuppressedDiagnostics(
      [diagnostic(2, "TAG_UNDEFINED"), diagnostic(3, "TAG_UNDEFINED"), diagnostic(3, "OBJECTIVE_UNDEFINED")],
      directives,
      new Set(["objective_undefined"])
    );
    expect(kept).to.have.length(1);
    expect(kept[0].startLine).to.equal(3);
    expect(kept[0].code).to.equal("TAG_UNDEFINED");

    const fileWide = parseDisableDirectives("// mc-disable FUNCTION_NOT_FOUND\n");
    expect(filterSuppressedDiagnostics([diagnostic(5, "FUNCTION_NOT_FOUND")], fileWide)).to.deep.equal([]);
    expect(getEquivalentCodes("TAG_UNDEFINED")).to.include("minecraft.tag.missing");
  });
});

describe("WorkspaceIndex", () => {
  it("indexes lib and build folders inside a pack, but not a pack copied into a build folder", async () => {
    const { index } = await createIndexed({
      [`${ROOT}/BP/functions/lib/math.mcfunction`]: "say math\n",
      [`${ROOT}/build/BP/manifest.json`]: BP_MANIFEST,
      [`${ROOT}/build/BP/functions/copy.mcfunction`]: "say copy\n",
      // A stray manifest in a pack's build folder doesn't start a pack, whichever manifest is listed first.
      [`${ROOT}/BP/functions/build/manifest.json`]: BP_MANIFEST,
      [`${ROOT}/BP/functions/build/tool.mcfunction`]: "say tool\n",
    });
    expect(index.functions.has("lib/math")).to.equal(true);
    expect(index.functions.has("copy")).to.equal(false);
    expect(index.functions.has("build/tool")).to.equal(true);
    // The file watcher uses the same rule, so a change to the stray manifest doesn't rebuild the index.
    expect(index.isPackManifest(`${ROOT}/BP/functions/build/manifest.json`)).to.equal(false);
    expect(index.isPackManifest(`${ROOT}/BP/manifest.json`)).to.equal(true);
  });

  it("detects packs, definitions, and runtime-created names across packs", async () => {
    const { index } = await createIndexed();
    expect(index.packs.map((p) => p.type).sort()).to.deep.equal(["behavior", "resource"]);
    expect(index.getPackForFile(FN)?.minEngineVersion).to.equal("1.21.0");
    expect(index.getIds("function").sort()).to.deep.equal(["setup", "util/heal"]);
    expect(index.getIds("entity")).to.deep.equal(["test:ghost"]);
    expect(index.getIds("item")).to.deep.equal(["test:wand"]);
    expect(index.getIds("event").sort()).to.deep.equal(["test:anger", "test:calm"]);
    expect(index.getIds("family").sort()).to.deep.equal(["ghost", "monster"]);
    expect(index.tags.has("hunter")).to.equal(true);
    expect(index.tags.has("scripted")).to.equal(true);
    expect(index.objectives.has("kills")).to.equal(true);
    expect(index.objectives.has("deaths")).to.equal(true);
    expect(index.langKeys.get("de_DE")?.has("entity.test:ghost.name")).to.equal(true);
  });

  it("merges .mcdefinitions and honors .mcignore", async () => {
    const { index } = await createIndexed();
    expect(index.tags.has("external")).to.equal(true);
    expect(index.objectives.has("money")).to.equal(true);
    expect(index.tags.has("should_not_index")).to.equal(false);
    expect(index.packs.some((p) => p.root.includes("ignored"))).to.equal(false);
  });

  it("updates and removes single files", async () => {
    const { index } = await createIndexed();
    await index.updateFile(`${ROOT}/BP/functions/new.mcfunction`, "tag @s add fresh\n");
    expect(index.functions.has("new")).to.equal(true);
    expect(index.tags.has("fresh")).to.equal(true);
    index.removeFile(`${ROOT}/BP/functions/new.mcfunction`);
    expect(index.functions.has("new")).to.equal(false);
    expect(index.tags.has("fresh")).to.equal(false);
  });

  it("indexes tags and objectives only from command text, not comments or JSON prose", async () => {
    const { index } = await createIndexed({
      [`${ROOT}/BP/functions/notes.mcfunction`]: "# tag @s add commented\n  # scoreboard objectives add old dummy\n",
      [`${ROOT}/BP/entities/talker.json`]: `{
  "minecraft:entity": {
    "description": { "identifier": "test:talker", "note": "run tag @s add prose to mark it" },
    "events": { "e": { "queue_command": { "command": ["tag @s add from_event"] } } }
  }
}`,
    });
    expect(index.tags.has("commented")).to.equal(false);
    expect(index.objectives.has("old")).to.equal(false);
    expect(index.tags.has("prose")).to.equal(false);
    expect(index.tags.has("from_event")).to.equal(true);
  });

  it("indexes creation commands only at real command boundaries", async () => {
    const { index } = await createIndexed({
      [`${ROOT}/BP/functions/say.mcfunction`]:
        "say scoreboard objectives add retired dummy\nsay tag @s add retired\n" +
        "scoreboard objectives add real dummy\nexecute as @a run tag @s add realtag\n",
    });
    expect(index.objectives.has("retired")).to.equal(false);
    expect(index.tags.has("retired")).to.equal(false);
    expect(index.objectives.has("real")).to.equal(true);
    expect(index.tags.has("realtag")).to.equal(true);
  });
});

describe("BedrockLanguageService diagnostics", () => {
  it("reports missing functions, objectives, tags, and entities", async () => {
    const service = await createService();
    const text = [
      "function missing/fn",
      "function util/heal",
      "scoreboard players set @s nope 1",
      "scoreboard players operation @s kills += @s unknown_obj",
      "execute if score @s kills matches 1 run say ok",
      "tag @s remove x",
      "say @e[tag=nonexistent]",
      "say @e[tag=hunter,scores={kills=1,bad_score=2}]",
      "summon test:missing",
      "summon test:ghost",
      "summon zombie",
    ].join("\n");
    const diagnostics = service.getDiagnostics(FN, text);
    const at = (line: number) => diagnostics.filter((d) => d.startLine === line).map((d) => d.code);

    expect(at(1)).to.include("FUNCTION_NOT_FOUND");
    expect(at(2)).to.not.include("FUNCTION_NOT_FOUND");
    expect(at(3)).to.include("OBJECTIVE_UNDEFINED");
    expect(at(4).filter((c) => c === "OBJECTIVE_UNDEFINED")).to.have.length(1);
    expect(at(5)).to.not.include("OBJECTIVE_UNDEFINED");
    expect(at(7)).to.include("TAG_UNDEFINED");
    expect(at(8)).to.deep.equal(["OBJECTIVE_UNDEFINED"]);
    expect(at(9)).to.include("ENTITY_UNDEFINED");
    expect(at(10)).to.not.include("ENTITY_UNDEFINED");
    expect(at(11)).to.not.include("ENTITY_UNDEFINED");

    const operation = diagnostics.find((d) => d.startLine === 4 && d.code === "OBJECTIVE_UNDEFINED")!;
    expect(text.split("\n")[3].substring(operation.startColumn - 1, operation.endColumn - 1)).to.equal("unknown_obj");
  });

  it("checks quoted and negated selector entity types without their quotes", async () => {
    const service = await createService();
    const text = 'say @e[type="test:ghost"]\nsay @e[type=!"test:ghost"]\nsay @e[type=!"test:nope"]';
    const diagnostics = service.getDiagnostics(FN, text).filter((d) => d.code === "ENTITY_UNDEFINED");
    expect(diagnostics).to.have.length(1);
    const [missing] = diagnostics;
    expect(missing.startLine).to.equal(3);
    expect(missing.message).to.include('"test:nope"');
    expect(text.split("\n")[2].substring(missing.startColumn - 1, missing.endColumn - 1)).to.equal("test:nope");
  });

  it("reads selector arguments outside quoted names only", async () => {
    const service = await createService();
    const text = [
      'kill @e[name="boss,tag=fiction"]',
      'kill @e[name="boss,type=custom:label"]',
      'kill @e[name="a]\\"b",tag=real_missing]',
    ].join("\n");
    const diagnostics = service
      .getDiagnostics(FN, text)
      .filter((d) => d.code === "TAG_UNDEFINED" || d.code === "ENTITY_UNDEFINED");
    expect(diagnostics.map((d) => [d.startLine, d.code])).to.deep.equal([[3, "TAG_UNDEFINED"]]);
    const [tag] = diagnostics;
    expect(text.split("\n")[2].substring(tag.startColumn - 1, tag.endColumn - 1)).to.equal("real_missing");
  });

  it("honors mc-disable comments and .mcattributes", async () => {
    const service = await createService({
      [`${ROOT}/.mcattributes`]: "diagnostic.disable.minecraft.objective.missing=true\n",
    });
    const text = "# mc-disable-next-line FUNCTION_NOT_FOUND\nfunction missing\nscoreboard players set @s nope 1\n";
    expect(service.getDiagnostics(FN, text)).to.deep.equal([]);
  });

  it("can be disabled for tags only", async () => {
    const service = await createService({ [`${ROOT}/.mcattributes`]: "diagnostic.tags=false\n" });
    expect(codesOf(service.getDiagnostics(FN, "say @e[tag=nonexistent]"))).to.not.include("TAG_UNDEFINED");
  });

  it("validates .lang files", async () => {
    const service = await createService();
    expect(codesOf(service.getDiagnostics(`${ROOT}/RP/texts/en_US.lang`, "# bad\n"))).to.include(
      "LANG_SINGLE_HASH_COMMENT"
    );
  });

  it("checks commands and Molang embedded in pack JSON only", async () => {
    const service = await createService();
    const json = `{
  "minecraft:entity": {
    "events": { "e": { "queue_command": { "command": ["function missing_from_event"] } } },
    "components": { "minecraft:rideable": { "condition": "q.no_such_query_exists" } }
  }
}`;
    const inPack = codesOf(service.getDiagnostics(`${ROOT}/BP/entities/other.json`, json));
    expect(inPack).to.include("FUNCTION_NOT_FOUND");
    expect(inPack.length).to.be.greaterThan(1);
    expect(service.getDiagnostics(`${ROOT}/package.json`, json)).to.deep.equal([]);
  });

  it("reads generic Molang keys only inside a recognized Bedrock document", async () => {
    const service = await createService();
    const molangCodes = (path: string, json: object) =>
      codesOf(service.getDiagnostics(`${ROOT}/${path}`, JSON.stringify(json))).filter((c) => c?.startsWith("MOLANG_"));
    const condition = { condition: "q.custom_flag" };
    const controller = { animation_controllers: { "controller.animation.x": { states: { default: condition } } } };
    expect(molangCodes("RP/animation_controllers/x.json", controller)).to.not.be.empty;
    expect(molangCodes("BP/config/settings.json", { settings: condition })).to.be.empty;
  });

  it("versions embedded Molang by the document format_version", async () => {
    const service = await createService();
    const entity = (formatVersion: string) => `{
  "format_version": "${formatVersion}",
  "minecraft:entity": { "components": { "minecraft:rideable": { "condition": "query.block_property('x')" } } }
}`;
    const codes = (formatVersion: string) =>
      codesOf(service.getDiagnostics(`${ROOT}/BP/entities/old.json`, entity(formatVersion)));
    expect(codes("1.16.0")).to.not.include("MOLANG_QUERY_UNAVAILABLE");
    expect(codes("1.21.0")).to.include("MOLANG_QUERY_UNAVAILABLE");
  });

  it("checks embedded Molang against the query set of its context", async () => {
    const service = await createService();
    const unavailable = (path: string, json: object) =>
      codesOf(service.getDiagnostics(`${ROOT}/${path}`, JSON.stringify(json))).includes("MOLANG_QUERY_UNAVAILABLE");
    const noise = "query.noise(v.x, v.z) > 0";
    const anyTag = "query.any_tag('wood')";
    const entityCondition = (expr: string) => ({
      "minecraft:entity": { components: { "minecraft:rideable": { condition: expr } } },
    });
    expect(unavailable("BP/features/f.json", { "minecraft:scatter_feature": { iterations: noise } })).to.equal(false);
    expect(unavailable("BP/entities/e.json", entityCondition(noise))).to.equal(true);
    expect(unavailable("BP/items/i.json", { "minecraft:item": { block: { tags: anyTag } } })).to.equal(false);
    expect(unavailable("BP/entities/e.json", entityCondition(anyTag))).to.equal(true);
  });

  it("reads a Molang array as one expression when matching braces", async () => {
    const service = await createService();
    const entity = (closing: string) => `{
  "minecraft:client_entity": { "description": { "scripts": { "pre_animation": [
    "(v.armed) ? {",
    "  t.raise = q.anim_time;",
    "${closing}"
  ] } } }
}`;
    const parseErrors = (closing: string) =>
      codesOf(service.getDiagnostics(`${ROOT}/BP/entities/old.json`, entity(closing))).filter(
        (c) => c === "MOLANG_PARSE_ERROR"
      ).length;
    expect(parseErrors("};")).to.equal(0);
    expect(parseErrors("v.done = 1;")).to.equal(1);
  });

  it("keeps parse errors in a Molang array whose delimiters match in count but not in order", async () => {
    const service = await createService();
    const parseErrors = (elements: string[]) =>
      codesOf(
        service.getDiagnostics(
          `${ROOT}/BP/entities/old.json`,
          `{ "minecraft:client_entity": { "description": { "scripts": { "pre_animation": ${JSON.stringify(elements)} } } } }`
        )
      ).filter((c) => c === "MOLANG_PARSE_ERROR").length;
    expect(parseErrors(["v.a = q.anim_time);", "v.b = (q.anim_time;"])).to.be.greaterThan(0);
    expect(parseErrors(["v.a = (q.anim_time[0;", "v.b = 1);]"])).to.be.greaterThan(0);
  });

  it("checks keyword-only Molang in fields that always hold it", async () => {
    const service = await createService();
    const parseErrors = (path: string, json: object) =>
      codesOf(service.getDiagnostics(`${ROOT}/${path}`, JSON.stringify(json))).filter((c) => c === "MOLANG_PARSE_ERROR")
        .length;
    const rotation = (expr: string) => ({
      animations: { "animation.test.spin": { bones: { body: { rotation: [expr, 0, 0] } } } },
    });
    expect(parseErrors("RP/animations/a.json", rotation("this + 1"))).to.equal(0);
    expect(parseErrors("RP/animations/a.json", rotation("this + )"))).to.be.greaterThan(0);
    expect(parseErrors("BP/config/notes.json", { notes: { rotation: "this + )" } })).to.equal(0);
  });

  it("checks and completes Molang in keyframed bone transforms", async () => {
    const service = await createService();
    const keyframes = (expr: string) =>
      JSON.stringify({
        animations: {
          "animation.test": {
            bones: { root: { rotation: { "0.0": [expr, 0, 0], "1.5": { pre: [expr, 0, 0], lerp_mode: "q." } } } },
          },
        },
      });
    const codes = codesOf(service.getDiagnostics(`${ROOT}/RP/animations/a.json`, keyframes("q.not_real")));
    expect(codes.filter((c) => c === "MOLANG_UNKNOWN_QUERY")).to.have.length(2);
    const json = keyframes("q.");
    const at = { line: 0, character: json.indexOf("q.") + 2 };
    expect(labelsOf(service.getCompletions(`${ROOT}/RP/animations/a.json`, json, at))).to.include("query.is_on_ground");
    const lerpAt = { line: 0, character: json.lastIndexOf("q.") + 2 };
    expect(service.getCompletions(`${ROOT}/RP/animations/a.json`, json, lerpAt)).to.deep.equal([]);
  });

  it("does not run reference checks without a behavior pack", async () => {
    const index = new WorkspaceIndex(new MemoryFileSystem({ [`${ROOT}/a.mcfunction`]: "function nope\n" }));
    await index.build([ROOT]);
    const service = new BedrockLanguageService(index);
    expect(codesOf(service.getDiagnostics(`${ROOT}/a.mcfunction`, "function nope\n"))).to.not.include(
      "FUNCTION_NOT_FOUND"
    );
  });
  it("keeps indexing with a malformed .mcignore rule, and reports the rule as a problem", async () => {
    const ignorePath = `${ROOT}/.mcignore`;
    const ignoreText = "ignored/\n[z-a]\n";
    const service = await createService({ [ignorePath]: ignoreText });

    expect(service.indexFor().functions.has("setup")).to.equal(true);
    expect(service.indexFor().functions.has("skip")).to.equal(false);
    const diagnostics = service.getDiagnostics(ignorePath, ignoreText);
    expect(diagnostics.map((d) => [d.code, d.startLine])).to.deep.equal([["MCIGNORE_INVALID_PATTERN", 2]]);
  });
});

describe("BedrockLanguageService completions, hover, and definitions", () => {
  it("completes command names, functions, tags, objectives, and selector arguments", async () => {
    const service = await createService();
    const complete = (line: string) => labelsOf(service.getCompletions(FN, line, { line: 0, character: line.length }));

    expect(complete("")).to.include("scoreboard");
    expect(complete("function ")).to.include.members(["setup", "util/heal"]);
    expect(complete("tag @s add ")).to.include.members(["hunter", "external"]);
    expect(complete("say @e[tag=")).to.include.members(["hunter", "scripted"]);
    expect(complete("say @e[type=")).to.include("test:ghost");
    expect(complete("say @e[scores={")).to.include.members(["kills", "money"]);
    expect(complete("execute as @a run ")).to.include("say");
  });

  it("completes custom lang keys from the index", async () => {
    const service = await createService();
    const labels = labelsOf(service.getCompletions(`${ROOT}/RP/texts/en_US.lang`, "\n", { line: 1, character: 0 }));
    expect(labels).to.include.members(["entity.test:ghost.name", "item.test:wand.name"]);
  });

  it("honors the JSON completion setting", async () => {
    const json = `{ "minecraft:entity": { "events": { "e": { "queue_command": { "command": ["function "] } } } } }`;
    const position = { line: 0, character: json.indexOf("function ") + "function ".length };
    const path = `${ROOT}/BP/entities/other.json`;
    expect(labelsOf((await createService()).getCompletions(path, json, position))).to.include("util/heal");
    const disabled = await createService({ [`${ROOT}/.mcattributes`]: "completion.json=false\n" });
    expect(disabled.getCompletions(path, json, position)).to.deep.equal([]);
  });

  it("completes empty and partly typed embedded commands and Molang", async () => {
    const service = await createService();
    const command = `{ "minecraft:entity": { "events": { "e": { "queue_command": { "command": "" } } } } }`;
    const commandAt = { line: 0, character: command.indexOf('""') + 1 };
    expect(labelsOf(service.getCompletions(`${ROOT}/BP/entities/other.json`, command, commandAt))).to.include("say");
    const molang = `{ "minecraft:client_entity": { "description": { "scripts": { "pre_animation": ["q."] } } } }`;
    const molangAt = { line: 0, character: molang.indexOf("q.") + 2 };
    expect(labelsOf(service.getCompletions(`${ROOT}/RP/entity/ghost.json`, molang, molangAt))).to.include(
      "query.is_on_ground"
    );
    expect(service.getDiagnostics(`${ROOT}/BP/entities/other.json`, command)).to.deep.equal([]);
  });

  it("replaces the whole token under the cursor, keeping a selector's negation and the text around it", async () => {
    const service = await createService();
    // "¦" marks the cursor; the result applies the item's edit as the editor does.
    const accept = (path: string, marked: string, label: string) => {
      const cursor = marked.indexOf("¦");
      const text = marked.replace("¦", "");
      const item = service.getCompletions(path, text, { line: 0, character: cursor }).find((c) => c.label === label)!;
      const { start, end } = item.replaceRange!;
      return text.substring(0, start.character) + (item.insertText ?? item.label) + text.substring(end.character);
    };
    const command = (value: string) =>
      `{ "minecraft:entity": { "events": { "e": { "queue_command": { "command": ["${value}"] } } } } }`;
    const molang = (value: string) =>
      `{ "animation_controllers": { "c": { "states": { "s": { "transitions": [{ "t": "${value}" }] } } } } }`;
    const entityJson = `${ROOT}/BP/entities/other.json`;

    expect(accept(FN, "kill @e[tag=!hun¦", "hunter")).to.equal("kill @e[tag=!hunter");
    expect(accept(FN, 'tag @s add "hu¦nter elite"', "hunter")).to.equal("tag @s add hunter");
    expect(accept(FN, 'kill @e[tag="hun"¦,name="keeper"]', "hunter")).to.equal('kill @e[tag=hunter,name="keeper"]');
    expect(accept(FN, 'kill @e[tag="hu¦nter,elite"]', "hunter")).to.equal("kill @e[tag=hunter]");
    expect(accept(FN, "summon minecraft:zo¦mbie ~ ~ ~", "minecraft:zombie")).to.equal("summon minecraft:zombie ~ ~ ~");
    expect(accept(FN, "kill @e[type=!test:gh¦ost,tag=x]", "test:ghost")).to.equal("kill @e[type=!test:ghost,tag=x]");
    expect(accept(FN, "kill @e[ty¦pe=zombie]", "type")).to.equal("kill @e[type=zombie]");
    expect(
      accept(entityJson, command('execute as @e[name=\\"a b\\"] run summon minecraft:zo¦mbie'), "minecraft:zombie")
    ).to.equal(command('execute as @e[name=\\"a b\\"] run summon minecraft:zombie'));
    expect(accept(entityJson, molang('q.x(\\"a\\") && query.is_on_gr¦ound'), "query.is_on_ground")).to.equal(
      molang('q.x(\\"a\\") && query.is_on_ground')
    );
  });

  it("hovers functions and lang values from other languages", async () => {
    const service = await createService();
    service.langLineReader = () => "entity.test:ghost.name=Geist";
    const fnHover = service.getHover(FN, "function util/heal", { line: 0, character: 12 });
    expect(fnHover?.sections[0].markdown).to.contain("functions/util/heal.mcfunction");
    const langHover = service.getHover(`${ROOT}/RP/texts/en_US.lang`, "entity.test:ghost.name=Ghost", {
      line: 0,
      character: 3,
    });
    expect(JSON.stringify(langHover)).to.contain("Geist");
  });

  it("goes to definitions across packs", async () => {
    const service = await createService();
    const fn = service.getDefinition(FN, "function util/heal", { line: 0, character: 12 });
    expect(fn[0].path).to.equal(`${ROOT}/BP/functions/util/heal.mcfunction`);
    const entity = service.getDefinition(FN, "summon test:ghost", { line: 0, character: 10 });
    expect(entity[0].path).to.equal(`${ROOT}/BP/entities/ghost.json`);
    const tag = service.getDefinition(FN, "tag @s remove hunter", { line: 0, character: 16 });
    expect(tag[0].path).to.equal(`${ROOT}/BP/functions/setup.mcfunction`);
    expect(service.getDefinition(FN, "tag @s remove external", { line: 0, character: 16 })).to.deep.equal([]);
  });

  it("resolves a name shared by a tag and an objective by its command parameter", async () => {
    const service = await createService({
      [`${ROOT}/BP/functions/active.mcfunction`]: "tag @s add active\nscoreboard objectives add active dummy\n",
    });
    const lineOf = (text: string) =>
      service.getDefinition(FN, text, { line: 0, character: text.indexOf("active") + 1 });
    expect(lineOf("tag @s remove active").map((l) => l.line)).to.deep.equal([0]);
    expect(lineOf("execute if entity @s[tag=active]").map((l) => l.line)).to.deep.equal([0]);
    expect(lineOf("scoreboard players set @s active 1").map((l) => l.line)).to.deep.equal([1]);
    expect(lineOf("say active")).to.deep.equal([]);
  });

  it("treats only a grammar-confirmed execute ... run as a nested command", async () => {
    const service = await createService();
    const cases: [line: string, executed: boolean][] = [
      ["say run function util/heal", false],
      ["execute as @a run say run function util/heal", false],
      ["execute as run run function util/heal", true],
      ["execute as @a run execute at @s run function util/heal", true],
    ];
    for (const [line, executed] of cases) {
      const target = { line: 0, character: line.indexOf("util/heal") + 6 };
      const prefix = line.substring(0, line.indexOf("util/heal"));
      const partial = line.substring(0, line.lastIndexOf("function")) + "fun";
      const complete = (text: string) =>
        labelsOf(service.getCompletions(FN, text, { line: 0, character: text.length }));
      const hover = JSON.stringify(service.getHover(FN, line, target) ?? "");
      const diagnostics = codesOf(service.getDiagnostics(FN, line.replace("util/heal", "missing")));

      expect(diagnostics.includes("FUNCTION_NOT_FOUND"), line).to.equal(executed);
      expect(findReferenceRanges("function", "util/heal", FN, line).length, line).to.equal(executed ? 1 : 0);
      expect(service.getDefinition(FN, line, target).length, line).to.equal(executed ? 1 : 0);
      expect(hover.includes("util/heal.mcfunction"), line).to.equal(executed);
      expect(complete(prefix).includes("util/heal"), line).to.equal(executed);
      expect(complete(partial).includes("function"), line).to.equal(executed);
    }
    expect(labelsOf(service.getCompletions(FN, "execute as run run ", { line: 0, character: 19 }))).to.include("say");
  });
});

describe("BedrockLanguageService code actions", () => {
  it("upgrades legacy execute syntax", () => {
    expect(upgradeLegacyExecute("execute @a ~ ~ ~ say hi")).to.equal("execute as @a at @s run say hi");
    expect(upgradeLegacyExecute("execute @e[type=zombie] ~ ~1 ~ detect ~ ~-1 ~ stone -1 say hi")).to.equal(
      "execute as @e[type=zombie] at @s positioned ~ ~1 ~ if block ~ ~-1 ~ stone run say hi"
    );
    expect(upgradeLegacyExecute("execute @a ~ ~ ~ execute @s ~ ~ ~ say hi")).to.equal(
      "execute as @a at @s as @s at @s run say hi"
    );
    expect(upgradeLegacyExecute("execute @a ~ ~ ~ detect ~ ~ ~ stone 2 say hi")).to.equal(undefined);
    expect(upgradeLegacyExecute("execute @a ~ ~ ~ execute @s ~ ~ ~ detect ~ ~ ~ stone 2 say hi")).to.equal(undefined);
    expect(upgradeLegacyExecute("execute @a ~ ~ ~ execute as @s run say hi")).to.equal(
      "execute as @a at @s run execute as @s run say hi"
    );
    expect(upgradeLegacyExecute("execute as @a run say hi")).to.equal(undefined);
  });

  it("tokenizes commands keeping selectors and quotes together", () => {
    expect(tokenizeCommand('tp @e[type=zombie, r=5] "a b" ~').map((t) => t.value)).to.deep.equal([
      "tp",
      "@e[type=zombie, r=5]",
      '"a b"',
      "~",
    ]);
    // An even backslash run before a quote is an encoded backslash, so the quote closes; an odd run escapes it.
    expect(
      tokenizeCommand(String.raw`execute if entity @e[name="dir\\"] run say "a\" b"`).map((t) => t.value)
    ).to.deep.equal(["execute", "if", "entity", String.raw`@e[name="dir\\"]`, "run", "say", String.raw`"a\" b"`]);
  });

  it("splits coordinate tokens in linear time", () => {
    expect(getCoordinateComponents("~1~-2^")).to.deep.equal(["~1", "~-2", "^"]);
    expect(getCoordinateComponents("1.5")).to.deep.equal(["1.5"]);
    expect(getCoordinateComponents("~x")).to.equal(undefined);
    const start = Date.now();
    expect(getCoordinateComponents("0".repeat(5000) + "x")).to.equal(undefined);
    expect(Date.now() - start).to.be.lessThan(500);
  });

  it("only offers to create functions inside the pack", async () => {
    expect(isValidFunctionName("util/heal")).to.equal(true);
    expect(isValidFunctionName("../escape")).to.equal(false);
    expect(isValidFunctionName("util/../../escape")).to.equal(false);
    expect(isValidFunctionName("/abs")).to.equal(false);
    const service = await createService();
    const text = "function util/../../escape";
    const actions = service.getCodeActions(FN, text, service.getDiagnostics(FN, text));
    expect(actions.some((a) => a.command?.command === "mctools.createFunctionFile")).to.equal(false);
  });

  it("offers fixes and suppressions for diagnostics", async () => {
    const service = await createService();
    const text = 'execute @a ~ ~ ~ say hi\nfunction missing\nsay @e[tag=!"nope"]';
    const diagnostics = service.getDiagnostics(FN, text);
    const actions = service.getCodeActions(FN, text, diagnostics);

    const upgrade = actions.find((a) => a.title === "Convert to the current execute syntax");
    expect(upgrade?.isPreferred).to.equal(true);
    expect(upgrade?.edits?.[0].newText).to.equal("execute as @a at @s run say hi");

    const create = actions.find((a) => a.command?.command === "mctools.createFunctionFile");
    expect(create?.command?.arguments[0]).to.equal(`${ROOT}/BP/functions/missing.mcfunction`);

    const declare = actions.find((a) => a.command?.command === "mctools.addProjectDefinition");
    expect(declare?.command?.arguments).to.deep.equal([FN, "tag", "nope"]);

    expect(actions.some((a) => a.title === "Disable TAG_UNDEFINED for this line")).to.equal(true);
    const disable = actions.find((a) => a.command?.command === "mctools.disableDiagnosticInProject");
    expect(disable?.command?.arguments[0]).to.equal(FN);
  });

  it("converts all legacy execute commands only where the pack's version reports them", async () => {
    const legacyManifest = JSON.stringify({
      format_version: 2,
      header: { name: "Old BP", uuid: "88888888-8888-8888-8888-888888888888", min_engine_version: [1, 19, 0] },
      modules: [{ type: "data", uuid: "99999999-9999-9999-9999-999999999999", version: [1, 0, 0] }],
    });
    const legacyFn = `${ROOT}/OldBP/functions/old.mcfunction`;
    const service = await createService({ [`${ROOT}/OldBP/manifest.json`]: legacyManifest });
    const text = "execute @a ~ ~ ~ say hi\nexecute @p ~ ~ ~ say hi";
    // As the Source Action menu asks: no diagnostics at the cursor, only the action kind.
    const fixAll = (path: string) =>
      service.getCodeActions(path, text, [], undefined, ["source.fixAll"]).find((a) => a.kind === "source.fixAll");

    expect(fixAll(legacyFn)).to.equal(undefined);
    expect(applyRenameEdits({ changes: [{ path: FN, edits: fixAll(FN)!.edits! }] }, FN, text)).to.equal(
      "execute as @a at @s run say hi\nexecute as @p at @s run say hi"
    );
  });

  it("offers quick fixes only for its own diagnostics, not other sources at the same range", async () => {
    const service = await createService();
    const text = "say @e[tag=nope]";
    const own = service.getDiagnostics(FN, text).find((d) => d.code === "TAG_UNDEFINED")!;
    const foreign = { ...own, code: "FOREIGN_CODE", source: "json" };
    // The core validator's Problems share the "MCTools" source; their suppressions aren't this service's.
    const core = { ...own, code: "FORMATVER.1" };
    const quickFixCodes = (diagnostics: (typeof own)[]) =>
      service
        .getCodeActions(FN, text, diagnostics)
        .filter((a) => a.kind === "quickfix")
        .flatMap((a) => a.diagnosticCodes ?? []);
    expect(new Set(quickFixCodes([own, foreign, core]))).to.deep.equal(new Set(["TAG_UNDEFINED"]));
    expect(quickFixCodes([foreign])).to.deep.equal([]);
  });

  it("suppresses Molang diagnostics with // comments that the Molang file still parses", async () => {
    const service = await createService();
    const path = `${ROOT}/RP/animations/a.molang`;
    const text = "query.not_a_query; 'a // b';";
    const diagnostics = service.getDiagnostics(path, text);
    expect(diagnostics).to.have.length.greaterThan(0);
    const code = String(diagnostics[0].code);
    for (const title of [`Disable ${code} for this line`, `Disable ${code} for this file`]) {
      const edit = service.getCodeActions(path, text, diagnostics).find((a) => a.title === title)!.edits![0];
      expect(edit.newText.startsWith("//"), title).to.equal(true);
      expect(service.getDiagnostics(path, edit.newText + text), title).to.deep.equal([]);
    }
  });
});

describe("Document language detection", () => {
  it("maps our and Blockception language IDs", () => {
    expect(getDocumentLanguage("x.txt", "bc-mcfunction")).to.equal("mcfunction");
    expect(getDocumentLanguage("x.txt", "bc-minecraft-language")).to.equal("lang");
    expect(getDocumentLanguage("x.txt", "bc-minecraft-molang")).to.equal("molang");
    expect(getDocumentLanguage("x.txt", "bc-minecraft-project")).to.equal("project");
    expect(getDocumentLanguage("C:\\p\\.mcattributes")).to.equal("project");
    expect(getDocumentLanguage("a/b.MCFUNCTION")).to.equal("mcfunction");
    expect(getDocumentLanguage("a/b.txt")).to.equal("other");
  });
});

describe("BedrockLanguageService references, rename, symbols, signature help, and formatting", () => {
  const USE = `${ROOT}/BP/functions/use.mcfunction`;
  const USE_TEXT =
    "execute as @a[tag=hunter] run scoreboard players add @s kills 1\ntag @s remove hunter\nsay hunter\n";
  const at = (text: string, needle: string, line = 0, delta = 1) => ({
    line,
    character: text.split("\n")[line].indexOf(needle) + delta,
  });
  const withUse = () => createService({ [USE]: USE_TEXT });

  it("finds tag references in selectors and tag commands, but not in free text", async () => {
    const service = await withUse();
    const symbol = service.getSymbolAt(USE, USE_TEXT, at(USE_TEXT, "hunter"));
    expect(symbol).to.deep.include({ kind: "tag", name: "hunter" });
    const refs = await service.findReferences(symbol!);
    expect(
      refs.map((r) => `${r.path.substring(ROOT.length)}:${r.range.start.line}:${r.range.start.character}`)
    ).to.have.members([
      "/BP/functions/setup.mcfunction:1:11",
      "/BP/functions/use.mcfunction:0:18",
      "/BP/functions/use.mcfunction:1:14",
    ]);
    expect(await service.findReferences(symbol!, false)).to.have.length(2);
  });

  it("finds objective references across commands and scripts", async () => {
    const service = await withUse();
    const symbol = service.getSymbolAt(USE, USE_TEXT, at(USE_TEXT, "kills"));
    expect(symbol).to.deep.include({ kind: "objective", name: "kills" });
    const refs = await service.findReferences(symbol!);
    expect(refs.map((r) => r.path.substring(ROOT.length))).to.have.members([
      "/BP/functions/setup.mcfunction",
      "/BP/functions/use.mcfunction",
    ]);
    const scripted = await service.findReferences({ kind: "objective", name: "deaths" });
    expect(scripted.map((r) => r.path.substring(ROOT.length))).to.deep.equal(["/BP/scripts/main.js"]);
  });

  it("prefers open document text over disk when searching", async () => {
    const service = await withUse();
    service.documentTextProvider = (path) => (path === USE ? "tag @a remove hunter\ntag @a remove hunter" : undefined);
    const refs = await service.findReferences({ kind: "tag", name: "hunter" });
    expect(refs.filter((r) => r.path === USE)).to.have.length(2);
  });

  it("renames a function by renaming its file and updating callers", async () => {
    const service = await withUse();
    const setup = baseFiles()[`${ROOT}/BP/functions/setup.mcfunction`];
    const symbol = service.prepareRename(`${ROOT}/BP/functions/setup.mcfunction`, setup, at(setup, "util/heal", 2));
    expect(symbol).to.deep.include({ kind: "function", name: "util/heal" });

    const result = await service.getRenameEdits(symbol!, "util/restore", true);
    if (typeof result === "string") throw new Error(result);
    expect(result.fileRenames).to.deep.equal([
      { oldPath: `${ROOT}/BP/functions/util/heal.mcfunction`, newPath: `${ROOT}/BP/functions/util/restore.mcfunction` },
    ]);
    expect(result.changes).to.have.length(1);
    expect(result.changes[0].edits[0]).to.deep.equal({
      range: { start: { line: 2, character: 9 }, end: { line: 2, character: 18 } },
      newText: "util/restore",
    });
    expect(await service.getRenameEdits(symbol!, "util/restore", false)).to.be.a("string");
    expect(await service.getRenameEdits(symbol!, "bad name", true)).to.be.a("string");
    expect(await service.getRenameEdits(symbol!, "util/../../escape", true)).to.be.a("string");
  });

  it("renames an entity identifier in JSON, commands, and lang keys", async () => {
    const service = await withUse();
    const path = `${ROOT}/BP/entities/ghost.json`;
    const symbol = service.prepareRename(path, ENTITY, at(ENTITY, "test:ghost", 3, 2));
    expect(symbol).to.deep.include({ kind: "entity", name: "test:ghost" });
    const result = await service.getRenameEdits(symbol!, "test:spirit", true);
    if (typeof result === "string") throw new Error(result);
    expect(result.changes.map((c) => c.path.substring(ROOT.length))).to.have.members([
      "/BP/entities/ghost.json",
      "/RP/texts/en_US.lang",
      "/RP/texts/de_DE.lang",
    ]);
    const lang = result.changes.find((c) => c.path.endsWith("en_US.lang"))!.edits;
    expect(lang).to.have.length(1);
    expect(lang[0].range.start.character).to.equal(0);
    expect(lang[0].newText).to.equal("entity.test:spirit.name");
    expect(await service.getRenameEdits(symbol!, "spirit", true)).to.be.a("string");
    expect(await service.getRenameEdits(symbol!, "test:wand", true)).to.not.be.a("string");
    expect(service.prepareRename(FN, "summon minecraft:pig", { line: 0, character: 10 })).to.equal(undefined);
  });

  it("renames identifiers referenced by component fields, including array elements", async () => {
    const path = `${ROOT}/BP/entities/larva.json`;
    const text =
      '{ "minecraft:entity": { "description": { "identifier": "test:larva" }, "components": {\n' +
      '  "minecraft:transformation": { "into": "test:ghost<test:grown>" },\n' +
      '  "minecraft:breedable": { "breed_items": ["test:wand", "minecraft:wheat"],\n' +
      '    "breeds_with": [{ "mate_type": "test:ghost", "baby_type": "test:ghost" }] },\n' +
      '  "minecraft:shooter": { "def": "test:ghost" },\n' +
      '  "minecraft:interact": { "interactions": [{ "interact_text": "test:ghost", "on_interact": { "into": "test:ghost" } }] } } } }';
    const itemPath = `${ROOT}/BP/items/egg.json`;
    const itemText =
      '{ "minecraft:item": { "description": { "identifier": "test:egg" }, "components": {\n' +
      '  "minecraft:entity_placer": { "entity": "test:ghost" }, "test:note": { "entity": "test:ghost" } } } }';
    const service = await createService({ [path]: text, [itemPath]: itemText });
    const plan = async (kind: ReferenceKind, name: string, newName: string) => {
      const result = await service.getRenameEdits({ kind, name }, newName, true);
      if (typeof result === "string") throw new Error(result);
      return result;
    };
    const entity = await plan("entity", "test:ghost", "test:spirit");
    expect(applyRenameEdits(entity, path, text)).to.equal(
      text
        .replace('"test:ghost<', '"test:spirit<')
        .replace(
          '"mate_type": "test:ghost", "baby_type": "test:ghost"',
          '"mate_type": "test:spirit", "baby_type": "test:spirit"'
        )
        .replace('"def": "test:ghost"', '"def": "test:spirit"')
    );
    expect(applyRenameEdits(entity, itemPath, itemText)).to.equal(itemText.replace("test:ghost", "test:spirit"));
    const item = await plan("item", "test:wand", "test:staff");
    expect(applyRenameEdits(item, path, text)).to.equal(text.replace('"test:wand"', '"test:staff"'));
  });

  it("renames items in recipes' string fields and in scripts that spell them with escapes", async () => {
    const furnace = `${ROOT}/BP/recipes/smelt.json`;
    const furnaceText = '{ "minecraft:recipe_furnace": { "input": "test:wand", "output": "test:wand" } }';
    const smithing = `${ROOT}/BP/recipes/upgrade.json`;
    const smithingText =
      '{ "minecraft:recipe_smithing_transform": { "template": "minecraft:netherite_upgrade_smithing_template",' +
      ' "base": "test:wand", "addition": "minecraft:netherite_ingot", "result": "test:wand" } }';
    // The same field names outside a recipe, or in a recipe-shaped object that isn't a file's root, mean something else.
    const other = `${ROOT}/BP/items/notes.json`;
    const otherText =
      '[{ "test:notes": { "input": "test:wand", "output": "test:wand", "result": "test:wand" } },' +
      ' { "minecraft:recipe_furnace": { "input": "test:wand" } }]';
    // A script that runs or creates the item only through escaped strings; the last receiver isn't the Script API.
    const script = `${ROOT}/BP/scripts/escaped_ids.js`;
    const scriptText = String.raw`import { world, ItemStack } from "@minecraft/server";
const dim = world.getDimension("overworld");
dim.runCommand("give @a test:w\u0061nd"); new ItemStack("test:\x77and");
const other = { runCommand() {} }; other.runCommand("give @a test:w\u0061nd");`;
    const service = await createService({
      [furnace]: furnaceText,
      [smithing]: smithingText,
      [other]: otherText,
      [script]: scriptText,
    });

    const result = await service.getRenameEdits({ kind: "item", name: "test:wand" }, "test:staff", true);
    if (typeof result === "string") throw new Error(result);
    expect(applyRenameEdits(result, furnace, furnaceText)).to.equal(furnaceText.replace(/test:wand/g, "test:staff"));
    expect(applyRenameEdits(result, smithing, smithingText)).to.equal(smithingText.replace(/test:wand/g, "test:staff"));
    expect(result.changes.some((c) => c.path === other)).to.equal(false);
    expect(applyRenameEdits(result, script, scriptText)).to.equal(
      scriptText
        .replace(String.raw`dim.runCommand("give @a test:w\u0061nd")`, 'dim.runCommand("give @a test:staff")')
        .replace(String.raw`"test:\x77and"`, '"test:staff"')
    );
  });

  it("renames a block's key in the resource pack's blocks.json catalog", async () => {
    const blockPath = `${ROOT}/BP/blocks/ore.json`;
    const blockText = '{ "minecraft:block": { "description": { "identifier": "test:ore" } } }';
    const catalogPath = `${ROOT}/RP/blocks.json`;
    const catalogText = '{ "format_version": "1.21.40", "test:ore": { "sound": "stone", "textures": "test:ore" } }';
    const otherPath = `${ROOT}/BP/items/notes.json`;
    const otherText = '{ "test:ore": { "note": "test:ore" } }';
    const service = await createService({
      [blockPath]: blockText,
      [catalogPath]: catalogText,
      [otherPath]: otherText,
      [FN]: "setblock ~ ~ ~ test:ore",
    });
    const result = await service.getRenameEdits({ kind: "block", name: "test:ore" }, "test:gem", true);
    if (typeof result === "string") throw new Error(result);
    expect(applyRenameEdits(result, blockPath, blockText)).to.equal(blockText.replace("test:ore", "test:gem"));
    expect(applyRenameEdits(result, catalogPath, catalogText)).to.equal(
      catalogText.replace('"test:ore":', '"test:gem":')
    );
    expect(applyRenameEdits(result, FN, "setblock ~ ~ ~ test:ore")).to.equal("setblock ~ ~ ~ test:gem");
    expect(result.changes.some((c) => c.path === otherPath)).to.equal(false);
  });

  it("renames item references to a block's item form in packs that load the block, and refuses when unclear", async () => {
    const manifest = (uuid: string, dependency?: [string, number[]], type = "data") =>
      JSON.stringify({
        format_version: 2,
        header: { name: uuid, uuid, version: [1, 0, 0], min_engine_version: [1, 21, 0] },
        modules: [{ type, uuid: uuid.replace(/^./, "f"), version: [1, 0, 0] }],
        dependencies: dependency ? [{ uuid: dependency[0], version: dependency[1] }] : [],
      });
    const blockPack = "a0000000-0000-4000-8000-000000000000";
    const resourcePack = "d0000000-0000-4000-8000-000000000000";
    // The resource pack that the block's pack depends on holds an attachable for the block's item.
    const attachablePath = `${ROOT}/OreRP/attachables/ore.json`;
    const attachableText = '{ "minecraft:attachable": { "description": { "identifier": "test:ore" } } }';
    const blockPath = `${ROOT}/OreBP/blocks/ore.json`;
    const blockText = '{ "minecraft:block": { "description": { "identifier": "test:ore" } } }';
    const recipePath = `${ROOT}/CraftBP/recipes/ore.json`;
    const recipeText = '{ "minecraft:recipe_shapeless": { "ingredients": [{ "item": "test:ore" }] } }';
    const furnacePath = `${ROOT}/CraftBP/recipes/smelt_ore.json`;
    const furnaceText = '{ "minecraft:recipe_furnace": { "input": "test:ore", "output": "minecraft:iron_ingot" } }';
    const lootPath = `${ROOT}/OreBP/loot_tables/ore.json`;
    const lootText = '{ "pools": [{ "entries": [{ "type": "item", "name": "test:ore" }] }] }';
    const langPath = `${ROOT}/CraftBP/texts/en_US.lang`;
    const files = {
      [`${ROOT}/OreBP/manifest.json`]: manifest(blockPack, [resourcePack, [1, 0, 0]]),
      [`${ROOT}/OreRP/manifest.json`]: manifest(resourcePack, undefined, "resources"),
      [attachablePath]: attachableText,
      // An item with the same ID in a pack that nothing here depends on isn't what these references mean.
      [`${ROOT}/OtherBP/manifest.json`]: manifest("e0000000-0000-4000-8000-000000000000"),
      [`${ROOT}/OtherBP/items/ore.json`]: '{ "minecraft:item": { "description": { "identifier": "test:ore" } } }',
      [blockPath]: blockText,
      [lootPath]: lootText,
      [`${ROOT}/CraftBP/manifest.json`]: manifest("b0000000-0000-4000-8000-000000000000", [blockPack, [1, 0, 0]]),
      [recipePath]: recipeText,
      [furnacePath]: furnaceText,
      // A block's display name is tile.<id>.name, so this key isn't the block's.
      [langPath]: "item.test:ore.name=Ore\n",
    };
    const service = await createService(files);

    const symbol = service.prepareRename(recipePath, recipeText, { line: 0, character: recipeText.indexOf("ore") });
    expect(symbol).to.deep.include({ kind: "block", name: "test:ore" });
    const result = await service.getRenameEdits(symbol!, "test:gem", true);
    if (typeof result === "string") throw new Error(result);
    for (const [path, text] of [
      [blockPath, blockText],
      [recipePath, recipeText],
      [furnacePath, furnaceText],
      [lootPath, lootText],
      [attachablePath, attachableText],
    ]) {
      expect(applyRenameEdits(result, path, text), path).to.equal(text.replace("test:ore", "test:gem"));
    }
    expect(result.changes.some((c) => c.path === langPath)).to.equal(false);
    // Renaming the unrelated pack's item leaves the references that mean the block alone.
    const otherItem = await service.getRenameEdits(
      { kind: "item", name: "test:ore", path: blockPath },
      "test:nugget",
      true
    );
    if (typeof otherItem === "string") throw new Error(otherItem);
    const blockReferences = [recipePath, lootPath, attachablePath];
    expect(otherItem.changes.filter((c) => blockReferences.includes(c.path))).to.deep.equal([]);
    expect(otherItem.changes.some((c) => c.path === `${ROOT}/OtherBP/items/ore.json`)).to.equal(true);

    // This pack needs version 2 of the block's pack, so it may not see this block.
    const newerRecipe = `${ROOT}/NewerBP/recipes/ore.json`;
    const unclear = await createService({
      ...files,
      [`${ROOT}/NewerBP/manifest.json`]: manifest("c0000000-0000-4000-8000-000000000000", [blockPack, [2, 0, 0]]),
      [newerRecipe]: recipeText,
    });
    expect(await unclear.getRenameEdits(symbol!, "test:gem", true)).to.contain(newerRecipe);

    // A world can apply a pack with neither dependency, so its recipe could mean the block or the other item.
    const worldRecipe = `${ROOT}/WorldBP/recipes/ore.json`;
    const world = await createService({
      ...files,
      [`${ROOT}/WorldBP/manifest.json`]: manifest("f1000000-0000-4000-8000-000000000000"),
      [worldRecipe]: recipeText,
    });
    const itemSymbol = { kind: "item" as const, name: "test:ore", path: `${ROOT}/OtherBP/items/ore.json` };
    expect(await world.getRenameEdits(itemSymbol, "test:nugget", true)).to.contain(worldRecipe);
  });

  it("refuses a rename whose declaration changed since indexing, but not one whose caller was deleted", async () => {
    const files: { [path: string]: string } = {
      ...baseFiles(),
      [FN]: "summon test:ghost",
      [`${ROOT}/BP/functions/old.mcfunction`]: "summon test:ghost",
    };
    const index = new WorkspaceIndex(new MemoryFileSystem(files));
    await index.build([ROOT]);
    const service = new BedrockLanguageService(index);
    const rename = () => service.getRenameEdits({ kind: "entity", name: "test:ghost" }, "test:spirit", true);

    // Changed on disk before the file watcher reports it.
    delete files[`${ROOT}/BP/functions/old.mcfunction`];
    expect(await rename()).to.not.be.a("string");
    // The entity now has another ID; a command in the same file still names the old one, but isn't its declaration.
    files[`${ROOT}/BP/entities/ghost.json`] = ENTITY.replace('"test:ghost"', '"test:shade"').replace(
      '"test:anger": {}',
      '"test:anger": { "queue_command": { "command": "summon test:ghost" } }'
    );
    expect(await rename()).to.contain("no longer defined");
  });

  /**
   * An index whose next read of pausedPath after pause() returns the file's text only after release(); pause()
   * resolves when that read starts. Only one read waits, so a rename that reads the file again finishes and fails its
   * assertion instead of timing out. After failReads(), later reads of pausedPath fail although the file exists.
   */
  async function indexPausingReadsOf(files: { [path: string]: string }, pausedPath: string) {
    const memory = new MemoryFileSystem(files);
    let release: () => void = () => {};
    let reading: (() => void) | undefined;
    let failing = false;
    const index = new WorkspaceIndex({
      listFiles: (root) => memory.listFiles(root),
      exists: (path) => memory.exists(path),
      async readFile(path) {
        if (failing && path === pausedPath) return undefined;
        const text = await memory.readFile(path);
        if (reading && path === pausedPath) {
          reading();
          reading = undefined;
          await new Promise<void>((resolve) => (release = resolve));
        }
        return text;
      },
    });
    await index.build([ROOT]);
    const pause = () => new Promise<void>((resolve) => (reading = resolve));
    return { index, pause, release: () => release(), failReads: () => (failing = true) };
  }

  it("refuses a rename when its declaration leaves the index while references are being read", async () => {
    const entityPath = `${ROOT}/BP/entities/ghost.json`;
    const files: { [path: string]: string } = { ...baseFiles(), [FN]: "summon test:ghost" };
    const { index, pause, release } = await indexPausingReadsOf(files, FN);
    const service = new BedrockLanguageService(index);

    const readStarted = pause();
    const rename = service.getRenameEdits({ kind: "entity", name: "test:ghost" }, "test:spirit", true);
    await readStarted;
    delete files[entityPath];
    index.removeFile(entityPath);
    release();
    expect(await rename).to.contain("no longer defined");
  });

  it("keeps a rename when a file declaring the name is reindexed unchanged while references are being read", async () => {
    const other = `${ROOT}/BP/functions/other.mcfunction`;
    const files: { [path: string]: string } = { ...baseFiles(), [FN]: "tag @s add scout", [other]: "tag @s add scout" };
    const { index, pause, release } = await indexPausingReadsOf(files, other);
    const service = new BedrockLanguageService(index);
    const first = service.getDefinitionLocation({ kind: "tag", name: "scout" })!.path;

    const readStarted = pause();
    const rename = service.getRenameEdits({ kind: "tag", name: "scout" }, "stalker", true);
    await readStarted;
    // Reindexing moves the file's definitions after the other file's, so the first definition changes.
    await index.updateFile(first, files[first]);
    release();
    expect(await rename).to.not.be.a("string");

    // A file rewritten on disk after it was read, here during the last other check, gets no edits from its old text.
    service.isPathWithin = async () => {
      files[other] = "say moved\ntag @s add scout";
      return true;
    };
    expect(await service.getRenameEdits({ kind: "tag", name: "scout" }, "stalker", true)).to.equal(
      `${other} changed while the rename was being prepared. Try the rename again.`
    );
  });

  it("refuses a rename when a file changes, or can't be read, between its identifier and localization scans", async () => {
    const caller = `${ROOT}/BP/functions/caller.mcfunction`;
    const translated = 'tellraw @a {"rawtext":[{"translate":"entity.test:ghost.name"}]}';
    const changed = `${caller} changed while the rename was being prepared. Try the rename again.`;
    // Each case changes the caller after the identifier scan has read it, so only the localization scan sees it.
    const cases: { before: string; after?: string; changeBack?: boolean; refusal: string }[] = [
      // A new summon, which the localization scan has nothing to edit in, so only comparing every read notices it.
      { before: "say hi", after: "summon test:ghost", refusal: changed },
      // A new translation, which the localization scan edits, changed back before the final check.
      { before: "say hi", after: translated, changeBack: true, refusal: changed },
      // A read failure, so the localization scan might miss the translation the file has.
      { before: translated, refusal: `Couldn't read ${caller}` },
    ];
    for (const { before, after, changeBack, refusal } of cases) {
      const files: { [path: string]: string } = { ...baseFiles(), [caller]: before };
      const { index, pause, release, failReads } = await indexPausingReadsOf(files, caller);
      const service = new BedrockLanguageService(index);
      if (changeBack) {
        service.isPathWithin = async () => {
          files[caller] = before;
          return true;
        };
      }

      const readStarted = pause();
      const rename = service.getRenameEdits({ kind: "entity", name: "test:ghost" }, "test:spirit", true);
      await readStarted;
      if (after === undefined) failReads();
      else files[caller] = after;
      release();
      expect(await rename, after ?? "read failure").to.contain(refusal);
    }
  });

  it("moves translations of an identifier's derived lang key with it, and refuses a taken key", async () => {
    const itemPath = `${ROOT}/BP/items/wand.json`;
    const itemText =
      '{ "minecraft:item": { "description": { "identifier": "test:wand" },\n' +
      '  "components": { "minecraft:display_name": { "value": "item.test:wand.name" } } },\n' +
      '  "notes": "item.test:wand.name" }';
    const scriptPath = `${ROOT}/BP/scripts/wand.js`;
    const scriptText =
      'import { world } from "@minecraft/server";\nworld.sendMessage({ rawtext: [{ translate: "item.test:wand.name" }] });';
    const langPath = `${ROOT}/RP/texts/en_US.lang`;
    const langText = "item.test:wand.name=Wand\n";
    // The translate key is spelled with a JSON escape in the source: \u0077 is "w".
    const eventPath = `${ROOT}/BP/entities/carrier.json`;
    const eventText = String.raw`{ "minecraft:entity": { "description": { "identifier": "test:carrier" }, "events": { "e": { "queue_command": { "command": "tellraw @a {\"rawtext\":[{\"translate\":\"item.test:\u0077and.name\"}]}" } } } } }`;
    const service = await createService({
      [itemPath]: itemText,
      [scriptPath]: scriptText,
      [langPath]: langText,
      [FN]: 'tellraw @a {"rawtext":[{"translate":"item.test:wand.name"}]}',
      [eventPath]: eventText,
    });
    const result = await service.getRenameEdits({ kind: "item", name: "test:wand" }, "test:staff", true);
    if (typeof result === "string") throw new Error(result);
    const command = JSON.parse(applyRenameEdits(result, eventPath, eventText))["minecraft:entity"].events.e
      .queue_command.command;
    expect(command).to.equal('tellraw @a {"rawtext":[{"translate":"item.test:staff.name"}]}');
    expect(applyRenameEdits(result, itemPath, itemText)).to.equal(
      itemText
        .replace('"identifier": "test:wand"', '"identifier": "test:staff"')
        .replace('"value": "item.test:wand', '"value": "item.test:staff')
    );
    expect(applyRenameEdits(result, scriptPath, scriptText)).to.equal(scriptText.replace("test:wand", "test:staff"));
    expect(applyRenameEdits(result, langPath, langText)).to.equal("item.test:staff.name=Wand\n");
    expect(applyRenameEdits(result, FN, 'tellraw @a {"rawtext":[{"translate":"item.test:wand.name"}]}')).to.contain(
      "item.test:staff.name"
    );

    const taken = await createService({ [itemPath]: itemText, [langPath]: langText + "item.test:staff.name=Staff\n" });
    expect(await taken.getRenameEdits({ kind: "item", name: "test:wand" }, "test:staff", true)).to.match(
      /already exists/
    );
    // Item references to the block's item form would start to mean the renamed item.
    const block = '{ "minecraft:block": { "description": { "identifier": "test:staff" } } }';
    const blockTaken = await createService({ [itemPath]: itemText, [`${ROOT}/BP/blocks/staff.json`]: block });
    expect(await blockTaken.getRenameEdits({ kind: "item", name: "test:wand" }, "test:staff", true)).to.match(
      /block named "test:staff" already exists/
    );
  });

  it("renames lang keys across languages", async () => {
    const service = await withUse();
    const path = `${ROOT}/RP/texts/en_US.lang`;
    const symbol = service.prepareRename(path, "entity.test:ghost.name=Ghost\n", { line: 0, character: 3 });
    expect(symbol).to.deep.include({ kind: "langKey", name: "entity.test:ghost.name" });
    const result = await service.getRenameEdits(symbol!, "entity.test:ghost.title", true);
    if (typeof result === "string") throw new Error(result);
    expect(result.changes).to.have.length(2);
  });

  it("does not offer rename for lang keys the workspace does not define", async () => {
    const service = await withUse();
    const path = `${ROOT}/BP/items/sign.json`;
    const text = '{ "rawtext": [{ "translate": "item.apple.name" }] }';
    expect(service.getSymbolAt(path, text, at(text, "item.apple.name", 0, 2))).to.deep.include({
      kind: "langKey",
      name: "item.apple.name",
    });
    expect(service.prepareRename(path, text, at(text, "item.apple.name", 0, 2))).to.equal(undefined);
  });

  it("renames functions and lang keys only where the game reads them", async () => {
    const calls = `${ROOT}/BP/functions/calls.mcfunction`;
    const script = `${ROOT}/BP/scripts/tick.js`;
    const prose = `${ROOT}/BP/items/prose.json`;
    const service = await createService({
      [`${ROOT}/BP/functions/tick.mcfunction`]: "say tick\n",
      [`${ROOT}/BP/functions/tick.json`]: `{ "values": ["tick"] }`,
      [calls]:
        '# function tick\nexecute as @a run function tick\ntellraw @a {"rawtext":[{"translate":"entity.test:ghost.name"}]}\n',
      [script]:
        'function tick() { dim.runCommand("function tick"); }\n' +
        'world.sendMessage({ translate: "entity.test:ghost.name" }); log("entity.test:ghost.name");\n' +
        'import { world } from "@minecraft/server"; const dim = world.getDimension("overworld");\n',
      [prose]: `{ "minecraft:item": { "description": { "identifier": "test:prose", "note": "entity.test:ghost.name" },
        "components": { "minecraft:display_name": { "value": "entity.test:ghost.name" } } } }`,
    });
    const edited = async (kind: "function" | "langKey", name: string, newName: string) => {
      const result = await service.getRenameEdits({ kind, name }, newName, true);
      if (typeof result === "string") throw new Error(result);
      return result.changes.flatMap((c) =>
        c.edits.map((e) => `${c.path.substring(ROOT.length)}:${e.range.start.line}`)
      );
    };
    expect(await edited("function", "tick", "loop")).to.have.members([
      "/BP/functions/tick.json:0",
      "/BP/functions/calls.mcfunction:1",
      "/BP/scripts/tick.js:0",
    ]);
    expect(await edited("langKey", "entity.test:ghost.name", "entity.test:ghost.title")).to.have.members([
      "/RP/texts/en_US.lang:0",
      "/RP/texts/de_DE.lang:0",
      "/BP/functions/calls.mcfunction:2",
      "/BP/scripts/tick.js:1",
      "/BP/items/prose.json:1",
    ]);
  });

  it("renames entity types, tags, and objectives in Script API entity filters", async () => {
    const script = `${ROOT}/BP/scripts/queries.ts`;
    const real = String.raw`dim.getEntities({ type: "test:ghost", tags: [configured, "hunter"], location: { x: 0, y: 0, z: 0 } });
world.getPlayers({ "excludeTypes": ["test:ghost"], excludeTags: ["h\u0075nter"] });
world.getPlayers()[0].getEntitiesFromViewDirection({ type: "test:ghost", tags: ["hunter"] });
dim.getEntitiesFromRay(origin, { x: 0, y: -1, z: 0 }, { type: "test:ghost", excludeTags: ["hunter"] });
dim.getEntities({ scoreOptions: [{ objective: "kills", minScore: 1 }] });`;
    // A look-alike receiver, a plain object with the same properties, and an object that isn't the whole argument
    // aren't queries.
    const lookAlike = `const finder = { getEntities() {} }; finder.getEntities({ type: "test:ghost", tags: ["hunter"] });
const notes = { type: "test:ghost", tags: ["hunter"] };
dim.getEntities({ type: "test:ghost", options: { tags: ["hunter"] } }.options);
dim.getEntities({ tags: ["hunter"].length ? ["other"] : [] });
dim.getEntities({ location: { objective: "kills" } });
dim.getEntitiesFromRay(...[], origin, { type: "test:ghost", tags: ["hunter"] }, options);
dim.getEntitiesFromRay(makeOrigin <Vector3, number>(), { x: 0, y: 0, z: 1, type: "test:ghost", tags: ["hunter"] });
dim.getEntitiesFromRay(makeOrigin/* c */<{ a: 1; b: 2 }, number>(), { type: "test:ghost", tags: ["hunter"] });
dim.getEntities({ tags: [configuredTag<Vector3, "hunter", number>()] });`;
    const scriptText =
      'import { world } from "@minecraft/server";\nconst dim = world.getDimension("overworld");\n' +
      `${real}\n${lookAlike}`;
    const service = await createService({ [script]: scriptText });
    const renamed = async (kind: ReferenceKind, name: string, newName: string) => {
      const result = await service.getRenameEdits({ kind, name }, newName, true);
      if (typeof result === "string") throw new Error(result);
      return applyRenameEdits(result, script, scriptText);
    };

    expect(await renamed("entity", "test:ghost", "test:spirit")).to.equal(
      scriptText.replace(real, real.replace(/test:ghost/g, "test:spirit"))
    );
    expect(await renamed("tag", "hunter", "stalker")).to.equal(
      scriptText.replace(real, real.replace(/"hunter"/g, '"stalker"').replace(String.raw`"h\u0075nter"`, '"stalker"'))
    );
    expect(await renamed("objective", "kills", "points")).to.equal(
      scriptText.replace(real, real.replace('"kills"', '"points"'))
    );
  });

  it("finds Script API calls written with a space, line break, or comment before the parenthesis", async () => {
    const path = `${ROOT}/BP/scripts/spaced.js`;
    for (const gap of [" ", "\n", "/* note */"]) {
      const text =
        'import { world } from "@minecraft/server";\nconst dim = world.getDimension("overworld");\n' +
        `dim.runCommand${gap}("function setup"); dim.spawnEntity${gap}("test:ghost", dim.location);\n` +
        `world.getPlayers()[0].addTag${gap}("scout");\n` +
        `const other = { runCommand() {} }; other.runCommand${gap}("function setup");`;
      const lines = text.split("\n");
      const found = (kind: ReferenceKind, name: string) =>
        findReferenceRanges(kind, name, path, text).map((r) =>
          lines[r.start.line].substring(r.start.character, r.end.character)
        );
      expect(found("function", "setup"), JSON.stringify(gap)).to.deep.equal(["setup"]);
      expect(found("entity", "test:ghost"), JSON.stringify(gap)).to.deep.equal(["test:ghost"]);
      expect(found("tag", "scout"), JSON.stringify(gap)).to.deep.equal(["scout"]);
      // A tag added this way is indexed too.
      expect((await createService({ [path]: text })).indexFor().tags.has("scout"), JSON.stringify(gap)).to.equal(true);
    }
  });

  it("reads script command strings as the script does, through escapes, for rename and definitions", async () => {
    const script = `${ROOT}/BP/scripts/escaped.js`;
    // The rawtext's quotes are escaped in the JavaScript literal; the game runs the decoded command.
    const scriptText =
      'import { world } from "@minecraft/server"; const dim = world.getDimension("overworld");\n' +
      String.raw`dim.runCommand("tellraw @a {\"rawtext\":[{\"translate\":\"entity.test:ghost.name\"}]}");` +
      '\ndim.runCommand("scoreboard objectives add bounty dummy");\n' +
      String.raw`world.getPlayers()[0].addTag("ru\x6eaway"); dim.runCommand("scoreboard objectives add partial" + id);` +
      String.raw`
dim.runCommand("tag @s add \"on duty\"");`;
    const service = await createService({ [script]: scriptText });

    const result = await service.getRenameEdits(
      { kind: "langKey", name: "entity.test:ghost.name" },
      "entity.test:wraith.name",
      true
    );
    if (typeof result === "string") throw new Error(result);
    expect(applyRenameEdits(result, script, scriptText)).to.equal(
      scriptText.replace("entity.test:ghost.name", "entity.test:wraith.name")
    );
    expect(service.indexFor().objectives.get("bounty")?.path).to.equal(script);
    // Decoded the same way for definitions; a literal that's only the start of a concatenation isn't a name.
    expect(service.indexFor().tags.has("runaway")).to.equal(true);
    expect(service.indexFor().objectives.has("partial")).to.equal(false);
    // A quoted name created there is its own declaration, so it can be renamed, starting from a use in a selector.
    const use = 'execute as @a[tag="on duty"] run say hi';
    const fromUse = await createService({ [script]: scriptText, [FN]: use });
    const symbol = fromUse.prepareRename(FN, use, { line: 0, character: use.indexOf("duty") });
    expect(symbol).to.deep.include({ kind: "tag", name: "on duty" });
    const definition = fromUse.getDefinition(FN, use, { line: 0, character: use.indexOf("duty") });
    expect(definition.map((d) => d.path)).to.deep.equal([script]);
    const quoted = await fromUse.getRenameEdits(symbol!, "off_duty", true);
    if (typeof quoted === "string") throw new Error(quoted);
    expect(applyRenameEdits(quoted, script, scriptText)).to.equal(scriptText.replace("on duty", "off_duty"));
    expect(applyRenameEdits(quoted, FN, use)).to.equal(use.replace("on duty", "off_duty"));
  });

  it("renames tags, objectives, and function calls only in executed commands", async () => {
    const money = `${ROOT}/BP/functions/money.mcfunction`;
    const notes = `${ROOT}/BP/scripts/notes.js`;
    const notesText =
      'const note = "scoreboard objectives add funds dummy";\n' +
      'world.scoreboard.getObjective("funds"); dim.runCommand("scoreboard players add @s funds 1");\n' +
      'import { world } from "@minecraft/server"; const dim = world.getDimension("overworld");\n';
    const service = await createService({
      [`${ROOT}/BP/functions/tick.mcfunction`]: "say tick\n",
      [money]:
        "# scoreboard objectives add funds\nscoreboard objectives add funds dummy\n" +
        "execute if score @s funds matches 1 run tag @a[scores={funds=1}] add rich\n" +
        "say run function tick\nfunction tick\nexecute as @a run function tick\n",
      [notes]: notesText,
    });
    const edited = async (kind: "function" | "objective", name: string, newName: string) => {
      const result = await service.getRenameEdits({ kind, name }, newName, true);
      if (typeof result === "string") throw new Error(result);
      return result.changes.flatMap((c) =>
        c.edits.map((e) => `${c.path.substring(ROOT.length)}:${e.range.start.line}:${e.range.start.character}`)
      );
    };
    expect(await edited("objective", "funds", "cash")).to.have.members([
      "/BP/functions/money.mcfunction:1:26",
      "/BP/functions/money.mcfunction:2:20",
      "/BP/functions/money.mcfunction:2:55",
      "/BP/scripts/notes.js:1:31",
      "/BP/scripts/notes.js:1:82",
    ]);
    expect(await edited("function", "tick", "loop")).to.have.members([
      "/BP/functions/money.mcfunction:4:9",
      "/BP/functions/money.mcfunction:5:27",
    ]);
  });

  it("renames schedule callers and escaped function names in JSON commands", async () => {
    const calls = `${ROOT}/BP/functions/calls.mcfunction`;
    const entity = `${ROOT}/BP/entities/caller.json`;
    const callsText = "function tick\nschedule on_area_loaded add 0 0 0 16 16 16 tick\n";
    const entityJson = (commands: string[]) =>
      `{ "minecraft:entity": { "events": { "e": { "queue_command": { "command": ${JSON.stringify(commands)} } } } } }`;
    // A ticking area that shares the function's name isn't a function argument.
    const entityText = entityJson([
      "schedule delay add tick 20t",
      "function \\u0074ick",
      "schedule on_area_loaded clear tickingarea tick",
    ]).replace("\\\\u", "\\u");
    const service = await createService({
      [`${ROOT}/BP/functions/tick.mcfunction`]: "say tick\n",
      [calls]: callsText,
      [entity]: entityText,
    });
    const result = await service.getRenameEdits({ kind: "function", name: "tick" }, "loop", true);
    if (typeof result === "string") throw new Error(result);
    const apply = (path: string, text: string) => applyRenameEdits(result, path, text);
    expect(apply(calls, callsText)).to.equal("function loop\nschedule on_area_loaded add 0 0 0 16 16 16 loop\n");
    expect(apply(entity, entityText)).to.equal(
      entityJson(["schedule delay add loop 20t", "function loop", "schedule on_area_loaded clear tickingarea tick"])
    );
  });

  it("renames translate keys only in rawtext messages, and names spelled with JSON escapes", async () => {
    const fn = `${ROOT}/BP/functions/text.mcfunction`;
    const fnText =
      'say translate:"entity.test:ghost.name"\n' +
      `tellraw @a {"rawtext":[{"text":"translate:'entity.test:ghost.name'"},{"translate":"entity.test:ghost.name"}]}\n` +
      'titleraw @a actionbar {"rawtext":[{"translate":"entity.test:ghost.name"}]}\n';
    const item = `${ROOT}/BP/items/wand.json`;
    const itemText = String.raw`{ "minecraft:item": { "description": { "identifier": "test:\u0077and" }, "components": { "minecraft:display_name": { "value": "item.test:\u0077and.name" } } } }`;
    const tick = `${ROOT}/BP/functions/tick.json`;
    const tickText = String.raw`{ "values": ["\u0074ick"] }`;
    const service = await createService({
      [`${ROOT}/RP/texts/en_US.lang`]: "entity.test:ghost.name=Ghost\nitem.test:wand.name=Wand\n",
      [`${ROOT}/BP/functions/tick.mcfunction`]: "say tick\n",
      [fn]: fnText,
      [item]: itemText,
      [tick]: tickText,
    });
    const rename = async (kind: ReferenceKind, name: string, newName: string) => {
      const result = await service.getRenameEdits({ kind, name }, newName, true);
      if (typeof result === "string") throw new Error(result);
      return result;
    };
    const ghost = await rename("langKey", "entity.test:ghost.name", "entity.test:ghost.title");
    expect(applyRenameEdits(ghost, fn, fnText)).to.equal(
      'say translate:"entity.test:ghost.name"\n' +
        `tellraw @a {"rawtext":[{"text":"translate:'entity.test:ghost.name'"},{"translate":"entity.test:ghost.title"}]}\n` +
        'titleraw @a actionbar {"rawtext":[{"translate":"entity.test:ghost.title"}]}\n'
    );
    const wand = JSON.parse(applyRenameEdits(await rename("item", "test:wand", "test:staff"), item, itemText));
    expect(wand["minecraft:item"].description.identifier).to.equal("test:staff");
    expect(wand["minecraft:item"].components["minecraft:display_name"].value).to.equal("item.test:staff.name");
    expect(JSON.parse(applyRenameEdits(await rename("function", "tick", "loop"), tick, tickText)).values).to.deep.equal(
      ["loop"]
    );
  });

  it("renames only whole names: selector tags, indented lang keys, and script commands", async () => {
    const tags = `${ROOT}/BP/functions/tags.mcfunction`;
    const tagsText =
      'tag @s add quest\nkill @e[tag=quest]\nkill @e[tag=!"quest"]\nkill @e[tag="quest started"]\nkill @e[tag=quest+extra]\n' +
      'kill @e[name="boss,tag=quest",tag=quest]\n' +
      'kill @e[name="foo,type=test:ghost",type=!"test:ghost"]\n' +
      'kill @e[name="a,item=test:wand",hasitem=[{item=test:wand},{item="test:wand",quantity=1}]]\n';
    const lang = `${ROOT}/RP/texts/en_US.lang`;
    const langText = "  entity.test:ghost.name=Ghost\n";
    const script = `${ROOT}/BP/scripts/spawn.js`;
    const scriptText =
      'import { world } from "@minecraft/server"; const dim = world.getDimension("overworld");\n' +
      'dim.spawnEntity("test:ghost", loc); dim.runCommand("summon test:ghost");\n' +
      'other.runCommand("summon test:ghost"); const note = "summon test:ghost";\n';
    const service = await createService({ [tags]: tagsText, [lang]: langText, [script]: scriptText });
    const renamed = async (kind: ReferenceKind, name: string, newName: string, path: string, text: string) => {
      const result = await service.getRenameEdits({ kind, name }, newName, true);
      if (typeof result === "string") throw new Error(result);
      return applyRenameEdits(result, path, text);
    };
    expect(await renamed("tag", "quest", "mission", tags, tagsText)).to.equal(
      'tag @s add mission\nkill @e[tag=mission]\nkill @e[tag=!"mission"]\nkill @e[tag="quest started"]\nkill @e[tag=quest+extra]\n' +
        'kill @e[name="boss,tag=quest",tag=mission]\n' +
        'kill @e[name="foo,type=test:ghost",type=!"test:ghost"]\n' +
        'kill @e[name="a,item=test:wand",hasitem=[{item=test:wand},{item="test:wand",quantity=1}]]\n'
    );
    const selectorsRenamed = async (kind: ReferenceKind, name: string, newName: string) =>
      (await renamed(kind, name, newName, tags, tagsText)).split("\n").slice(-3, -1);
    expect(await selectorsRenamed("entity", "test:ghost", "test:spirit")).to.deep.equal([
      'kill @e[name="foo,type=test:ghost",type=!"test:spirit"]',
      'kill @e[name="a,item=test:wand",hasitem=[{item=test:wand},{item="test:wand",quantity=1}]]',
    ]);
    expect(await selectorsRenamed("item", "test:wand", "test:staff")).to.deep.equal([
      'kill @e[name="foo,type=test:ghost",type=!"test:ghost"]',
      'kill @e[name="a,item=test:wand",hasitem=[{item=test:staff},{item="test:staff",quantity=1}]]',
    ]);
    expect(await renamed("langKey", "entity.test:ghost.name", "entity.test:ghost.title", lang, langText)).to.equal(
      "  entity.test:ghost.title=Ghost\n"
    );
    expect(await renamed("entity", "test:ghost", "test:spirit", script, scriptText)).to.equal(
      scriptText
        .replace('spawnEntity("test:ghost"', 'spawnEntity("test:spirit"')
        .replace('dim.runCommand("summon test:ghost")', 'dim.runCommand("summon test:spirit")')
    );
  });

  it("renames script API arguments only in real calls, not in API-shaped text inside literals", async () => {
    const doc = `${ROOT}/BP/scripts/doc.js`;
    const text = [
      `dim.runCommand("function tick"); p.addTag("hunter"); sb.getObjective('kills'); ` +
        `world.sendMessage({ "translate": \`entity.test:ghost.name\` }); dim.spawnEntity("test:ghost");`,
      `const a = "dim.runCommand('function tick') p.addTag('hunter') getObjective('kills') spawnEntity('test:ghost')";`,
      `const b = 'm({ translate: "entity.test:ghost.name" }) sb.addObjective("kills")';`,
      `const c = \`dim.runCommand("function tick") \${p.addTag("hunter")} { "translate": "entity.test:ghost.name" }\`;`,
      `const r = /addTag("hunter")/; // spawnEntity("test:ghost")`,
      `import { world } from "@minecraft/server"; const dim = world.getDimension("overworld"), p = dim, sb = world.scoreboard;`,
    ].join("\n");
    const service = await createService({ [`${ROOT}/BP/functions/tick.mcfunction`]: "say tick\n", [doc]: text });
    const cases: [kind: ReferenceKind, name: string, newName: string, lines: number[]][] = [
      ["function", "tick", "loop", [0]],
      ["tag", "hunter", "seeker", [0, 3]],
      ["objective", "kills", "score", [0]],
      ["langKey", "entity.test:ghost.name", "entity.test:ghost.title", [0]],
      ["entity", "test:ghost", "test:spirit", [0, 0]],
    ];
    for (const [kind, name, newName, lines] of cases) {
      const result = await service.getRenameEdits({ kind, name }, newName, true);
      if (typeof result === "string") throw new Error(result);
      const edits = result.changes.find((c) => c.path === doc)?.edits ?? [];
      expect(
        edits.map((e) => e.range.start.line),
        kind
      ).to.have.members(lines);
      for (const edit of edits) {
        const line = text.split("\n")[edit.range.start.line];
        const replaced = line.substring(edit.range.start.character, edit.range.end.character);
        // An entity rename also moves its derived lang key, which is replaced whole.
        expect([name, `entity.${name}.name`], kind).to.include(replaced);
      }
    }
  });

  it("renames script arguments only in calls proven to use @minecraft/server, not look-alike project code", async () => {
    const api = `${ROOT}/BP/scripts/api.js`;
    const apiText = [
      `import { world as w, ItemStack as Stack, BlockPermutation } from "@minecraft/server";`,
      `import * as mc from "@minecraft/server";`,
      `import { TagStore } from "./store";`,
      `const store = new TagStore(); const dim = w.getDimension("overworld");`,
      `w.afterEvents.playerSpawn.subscribe(({ player }) => { player.addTag("hunter"); store.addTag("hunter"); });`,
      `dim.spawnEntity("test:ghost"); dim.runCommand("tag @s add hunter"); new Stack("test:wand"); new mc.ItemStack("test:wand");`,
      `function record(target) { target.addTag("hunter"); target.spawnEntity("test:ghost"); }`,
      // The initializer goes on past the API call, so pick is a local store either way.
      `const pick = w.getPlayers().length ? store : store; pick.addTag("hunter"); pick.addTag("decoy");`,
      `BlockPermutation.resolve("test:ore"); const copy = { ...BlockPermutation.resolve("test:ore") };`,
    ].join("\n");
    const unrelated: { [path: string]: string } = {
      [`${ROOT}/BP/scripts/shadow.js`]:
        `import { world, ItemStack } from "@minecraft/server";\n` +
        `function make() { class ItemStack {} return new ItemStack("test:wand"); }\n` +
        `const records = { spawnEntity(id) { return id; } }; records.spawnEntity("test:ghost");`,
      [`${ROOT}/BP/scripts/plain.js`]: `p.addTag("hunter"); dim.spawnEntity("test:ghost"); new ItemStack("test:wand");`,
      // A local object whose name ends in an API class name.
      [`${ROOT}/BP/scripts/unicode.js`]:
        `import { BlockPermutation } from "@minecraft/server";\n` +
        `const 本地BlockPermutation = { resolve(id) { return id; } }; 本地BlockPermutation.resolve("test:ore");`,
      // An escaped parameter binds player, so the outer API player doesn't prove these calls.
      [`${ROOT}/BP/scripts/escaped.js`]:
        `import { world } from "@minecraft/server";\nconst player = world.getPlayers()[0];\n` +
        `function local(\\u0070layer) { player.addTag("hunter"); player.addTag("local_only"); }`,
      [`${ROOT}/BP/blocks/ore.json`]: `{ "format_version": "1.21.0", "minecraft:block": { "description": { "identifier": "test:ore" } } }`,
      // A typed later declarator rebinds p to a local store, so neither p call is proven.
      [`${ROOT}/BP/scripts/typed.ts`]:
        `import { world, Player } from "@minecraft/server";\n` +
        `world.getPlayers().forEach((p) => p.addTag("hunter"));\n` +
        `{ const spare = 0, p: TagStore = store; p.addTag("hunter"); p.addTag("decoy"); }\n` +
        `function local(store) { type Player = { addTag(s: string): void }; const q: Player = store; ` +
        `q.addTag("hunter"); q.addTag("local_only"); }`,
    };
    const service = await createService({ [api]: apiText, ...unrelated });
    expect(service.indexFor().tags.has("decoy")).to.equal(false);
    expect(service.indexFor().tags.has("local_only")).to.equal(false);
    const cases: [kind: ReferenceKind, name: string, newName: string, edits: string[]][] = [
      ["tag", "hunter", "seeker", ["4:69", "5:58"]],
      ["entity", "test:ghost", "test:spirit", ["5:17"]],
      ["item", "test:wand", "test:staff", ["5:79", "5:110"]],
      ["block", "test:ore", "test:rock", ["8:26", "8:82"]],
    ];
    for (const [kind, name, newName, expected] of cases) {
      const result = await service.getRenameEdits({ kind, name }, newName, true);
      if (typeof result === "string") throw new Error(result);
      const scripts = result.changes.filter((c) => c.path.includes("/scripts/") && !c.path.endsWith("main.js"));
      expect(
        scripts.map((c) => c.path),
        kind
      ).to.deep.equal([api]);
      const edits = scripts[0].edits.map((e) => `${e.range.start.line}:${e.range.start.character}`);
      expect(edits, kind).to.have.members(expected);
    }
  });

  it("refuses rename names that would break JSON or script string literals", async () => {
    const service = await createService({
      [`${ROOT}/BP/scripts/tags.js`]: `p.addTag('team'); m({ translate: "ui.title" }); sb.getObjective(\`kills\`);`,
    });
    const symbols: [ReferenceKind, string][] = [
      ["tag", "team"],
      ["objective", "kills"],
      ["langKey", "ui.title"],
    ];
    for (const [kind, name] of symbols) {
      for (const newName of [`player's`, `ui."title"`, "a`b", "a\\b", "${1+1}"]) {
        expect(await service.getRenameEdits({ kind, name }, newName, true), `${kind} ${newName}`).to.match(
          /can't contain quotes/
        );
      }
    }
  });

  it('keeps each selector\'s tag polarity, and refuses a new tag name starting with "!"', async () => {
    const path = `${ROOT}/BP/functions/guards.mcfunction`;
    const text = 'tag @s add guard\nkill @e[tag=guard]\nsay @e[tag=!guard]\nsay @e[tag="guard"]\nsay @e[tag=scout]\n';
    const service = await createService({ [path]: text });
    const symbol = service.prepareRename(path, text, at(text, "guard", 0));

    expect(await service.getRenameEdits(symbol!, "!scout", true)).to.match(/can't start with "!"/);
    const result = await service.getRenameEdits(symbol!, "sentry", true);
    if (typeof result === "string") throw new Error(result);
    expect(applyRenameEdits(result, path, text)).to.equal(text.replace(/guard/g, "sentry"));
  });

  it("refuses to rename names declared in .mcdefinitions", async () => {
    const path = `${ROOT}/BP/functions/external.mcfunction`;
    const text = "tag @a[tag=external] remove external\nscoreboard players add @s money 1\n";
    const service = await createService({ [path]: text });
    for (const [needle, line, newName] of [
      ["external", 0, "outside"],
      ["money", 1, "cash"],
    ] as const) {
      const symbol = service.prepareRename(path, text, at(text, needle, line));
      expect(symbol, needle).to.not.equal(undefined);
      expect(await service.getRenameEdits(symbol!, newName, true), needle).to.match(/\.mcdefinitions/);
    }

    const assets = await createService({
      [`${ROOT}/.mcdefinitions`]: "entity=ext:mob\nitem=ext:gem\nblock=ext:ore\n",
    });
    for (const [kind, name] of [
      ["entity", "ext:mob"],
      ["item", "ext:gem"],
      ["block", "ext:ore"],
    ] as const) {
      expect(await assets.getRenameEdits({ kind, name }, "ext:renamed", true), kind).to.match(/\.mcdefinitions/);
    }
  });

  it("refuses rename targets that .mcdefinitions includes or excludes", async () => {
    const service = await createService();
    expect(await service.getRenameEdits({ kind: "objective", name: "kills" }, "money", true)).to.match(/declared/);
    expect(await service.getRenameEdits({ kind: "tag", name: "hunter" }, "hunter_old", true)).to.match(/excluded/);
    expect(await service.getRenameEdits({ kind: "tag", name: "hunter" }, "stalker", true)).to.not.be.a("string");
  });

  it("finds and renames tags only in real JSON has_tag filters", async () => {
    // The second filter is a family test with a commented-out has_tag line, so its value isn't a tag. The last is held
    // under another key than "filters". has_tag is written with an escape throughout, as JSON allows.
    const filter = String.raw`{ "minecraft:entity": { "components": { "minecraft:environment_sensor": {
      "triggers": [{ "filters": { "value": "h\u0075nter", "test": "has_\u0074ag" }, "event": "x" },
      { "filters": { "test": "is_family",
        // "test": "has_\u0074ag",
        "value": "hunter" }, "event": "y" }] },
      "minecraft:mob_effect": { "entity_filter": { "test": "has_\u0074ag", "value": "hunter" } } } } }`;
    const path = `${ROOT}/BP/entities/sensor.json`;
    const service = await createService({ [path]: filter });
    const symbol = service.getSymbolAt(FN, "tag @s add hunter", { line: 0, character: 13 });
    expect(symbol).to.deep.include({ kind: "tag", name: "hunter" });

    const result = await service.getRenameEdits(symbol!, "stalker", true);
    if (typeof result === "string") throw new Error(result);
    expect(applyRenameEdits(result, path, filter)).to.equal(
      filter
        .replace(String.raw`h\u0075nter`, "stalker")
        .replace(String.raw`"has_\u0074ag", "value": "hunter"`, String.raw`"has_\u0074ag", "value": "stalker"`)
    );
  });

  it("lists document and workspace symbols", async () => {
    const service = await withUse();
    const setup = baseFiles()[`${ROOT}/BP/functions/setup.mcfunction`];
    const symbols = service.getDocumentSymbols(`${ROOT}/BP/functions/setup.mcfunction`, setup);
    expect(symbols.map((s) => `${s.kind}:${s.name}`)).to.deep.equal(["objective:kills", "tag:hunter"]);
    expect(symbols[0].selectionRange.start.character).to.equal("scoreboard objectives add ".length);
    const nested = service.getDocumentSymbols(FN, "say tag @s add fake\nexecute as @a run tag @s add real\n");
    expect(nested.map((s) => `${s.kind}:${s.name}`)).to.deep.equal(["tag:real"]);

    const lang = service.getDocumentSymbols("/x/en_US.lang", "## c\nitem.a:b.name=B\n");
    expect(lang.map((s) => `${s.kind}:${s.name}:${s.selectionRange.start.line}`)).to.deep.equal([
      "langKey:item.a:b.name:1",
    ]);

    const ghost = service.getWorkspaceSymbols("ghost");
    expect(ghost.some((s) => s.kind === "entity" && s.name === "test:ghost")).to.equal(true);
    expect(service.getWorkspaceSymbols("uhl").map((s) => s.name)).to.include("util/heal");
    expect(service.getWorkspaceSymbols("").length).to.be.greaterThan(5);
  });

  it("provides signature help with the active parameter", async () => {
    const service = await withUse();
    const help = service.getSignatureHelp(FN, "give @s ", { line: 0, character: 8 });
    expect(help).to.not.equal(null);
    const signature = help!.signatures[help!.activeSignature];
    expect(signature.label.startsWith("give <player: SELECTION>")).to.equal(true);
    const [start, end] = signature.parameters[help!.activeParameter].label;
    expect(signature.label.substring(start, end)).to.equal("<itemName: Item>");

    const nested = service.getSignatureHelp(FN, "execute as @a run give @s diamond ", { line: 0, character: 34 });
    const ns = nested!.signatures[0];
    expect(ns.label.substring(...ns.parameters[nested!.activeParameter].label)).to.equal("[amount: INT]");

    expect(service.getSignatureHelp(FN, "giv", { line: 0, character: 3 })).to.equal(null);
    expect(service.getSignatureHelp(FN, "# give @s ", { line: 0, character: 10 })).to.equal(null);
  });

  it("formats mcfunction and lang files without changing meaning", async () => {
    const service = await withUse();
    const edits = service.getFormattingEdits(
      FN,
      '  /tp  @s   ~ ~ ~  \n#  note  \nsay  hi   there\ntellraw @a {"rawtext":[{"text":"a  b"}]}\n'
    );
    expect(edits.map((e) => `${e.range.start.line}:${e.newText}`)).to.deep.equal(["0:tp @s ~ ~ ~", "1:#  note"]);
    const lang = service.getFormattingEdits("/x/en_US.lang", "  key =value \n## c  \n");
    expect(lang.map((e) => `${e.range.start.line}:${e.newText}`)).to.deep.equal(["0:key =value ", "1:## c"]);
  });

  it("keeps quoted strings and free-text arguments exactly when formatting", async () => {
    const service = await withUse();
    const edits = service.getFormattingEdits(
      FN,
      'tellraw  @a {"rawtext":[{"text":"a\\\\"},{"text":"x  y"}]}\nkick  @s first  second\n'
    );
    expect(edits.map((e) => `${e.range.start.line}:${e.newText}`)).to.deep.equal([
      '0:tellraw @a {"rawtext":[{"text":"a\\\\"},{"text":"x  y"}]}',
      "1:kick @s first  second",
    ]);
  });
});

describe("Function rename on disk", () => {
  const base = path.join(TestPaths.appRoot, "debugoutput", "functionRename");
  const root = path.join(base, "workspace").replace(/\\/g, "/");
  const functions = `${root}/BP/functions`;

  before(() => {
    fs.rmSync(base, { recursive: true, force: true });
    fs.mkdirSync(functions, { recursive: true });
    fs.mkdirSync(path.join(base, "outside"), { recursive: true });
    fs.mkdirSync(path.join(base, "outsidePack"), { recursive: true });
    // Junctions on Windows (no admin rights needed); directory symlinks elsewhere.
    fs.symlinkSync(path.join(base, "outside"), `${functions}/linked`, "junction");
    fs.symlinkSync(path.join(base, "outsidePack"), `${root}/LinkedBP`, "junction");
  });

  after(() => fs.rmSync(base, { recursive: true, force: true }));

  it("moves into a new nested folder but refuses edits that reach outside the workspace through a link", async () => {
    const files = {
      [`${root}/BP/manifest.json`]: BP_MANIFEST,
      [`${functions}/foo.mcfunction`]: "say hi\nfunction foo\n",
      [`${root}/LinkedBP/manifest.json`]: BP_MANIFEST.replace(/[0-9a-f]{8}-/g, "abcdef01-"),
      [`${root}/LinkedBP/functions/bar.mcfunction`]: "function bar\n",
    };
    const index = new WorkspaceIndex(new MemoryFileSystem(files));
    await index.build([root]);
    const service = new BedrockLanguageService(index);
    service.isPathWithin = isRealPathWithin;
    const symbol = { kind: "function" as const, name: "foo" };

    expect(await service.getRenameEdits(symbol, "linked/foo", true)).to.match(/outside the workspace/);
    // The whole pack links outside, so its real root and the destination resolve to the same outside tree.
    expect(await service.getRenameEdits({ kind: "function", name: "bar" }, "baz", true)).to.match(
      /outside the workspace/
    );
    const result = await service.getRenameEdits(symbol, "sub/foo", true);
    if (typeof result === "string") throw new Error(result);
    // The move comes first, and the edit inside the moved file targets its new path.
    expect(
      getOrderedWorkspaceEdit(result).map((op) => `${op.kind}:${op.kind === "rename" ? op.newPath : op.path}`)
    ).to.deep.equal([`rename:${functions}/sub/foo.mcfunction`, `edit:${functions}/sub/foo.mcfunction`]);
  });
});

describe("Project generators", () => {
  const buildIndex = async (extra: { [path: string]: string } = {}) => {
    const index = new WorkspaceIndex(new MemoryFileSystem({ ...baseFiles(), ...extra }));
    await index.build([ROOT]);
    return index;
  };

  it("generates a linked behavior and resource pack manifest pair", () => {
    let n = 0;
    const { behavior, resource } = generatePackManifests({
      name: "Demo",
      minEngineVersion: "1.26.60.5",
      createUuid: () => `uuid-${++n}`,
    }) as { behavior: any; resource: any };
    expect(resource.header.min_engine_version).to.deep.equal([1, 26, 60]);
    expect(resource.modules[0].type).to.equal("resources");
    expect(behavior.modules[0].type).to.equal("data");
    expect(behavior.dependencies[0].uuid).to.equal(resource.header.uuid);
    const uuids = [resource.header.uuid, resource.modules[0].uuid, behavior.header.uuid, behavior.modules[0].uuid];
    expect(new Set(uuids).size).to.equal(4);
  });

  it("adds only missing lang entries and creates languages.json", async () => {
    const result = await getMissingLangEntryChanges(await buildIndex());
    expect(result.added).to.equal(2);
    const lang = result.changes.find((c) => c.path.endsWith("en_US.lang"))!;
    expect(lang.append).to.equal(true);
    expect(lang.text).to.equal("\nitem.spawn_egg.entity.test:ghost.name=Spawn Ghost\nitem.test:wand.name=Wand\n");
    const languages = result.changes.find((c) => c.path.endsWith("languages.json"))!;
    expect(languages.append).to.equal(false);
    expect(JSON.parse(languages.text)).to.deep.equal(["en_US"]);
  });

  it("reports nothing to add when every name is localized", async () => {
    const index = await buildIndex({
      [`${ROOT}/RP/texts/en_US.lang`]:
        "entity.test:ghost.name=Ghost\nitem.spawn_egg.entity.test:ghost.name=Ghost Egg\nitem.test:wand.name=Wand\n",
      [`${ROOT}/RP/texts/languages.json`]: '["en_US"]',
    });
    expect(await getMissingLangEntryChanges(index)).to.deep.equal({ changes: [], added: 0 });
  });

  it("registers the language in an existing languages.json", async () => {
    const languagesPath = `${ROOT}/RP/texts/languages.json`;
    const withOther = await getMissingLangEntryChanges(await buildIndex({ [languagesPath]: '["fr_FR"]' }));
    const languages = withOther.changes.find((c) => c.path === languagesPath)!;
    expect(languages.overwrite).to.equal(true);
    expect(JSON.parse(languages.text)).to.deep.equal(["fr_FR", "en_US"]);

    const registered = await getMissingLangEntryChanges(await buildIndex({ [languagesPath]: '["en_US"]' }));
    expect(registered.changes.some((c) => c.path === languagesPath)).to.equal(false);

    const malformed = await getMissingLangEntryChanges(await buildIndex({ [languagesPath]: '{ "en_US": true }' }));
    expect(malformed.error).to.contain("languages.json");
    expect(malformed.changes).to.deep.equal([]);
  });

  it("builds a cheat sheet of project definitions", async () => {
    const sheet = buildProjectCheatSheet(await buildIndex());
    expect(sheet).to.include("## Functions");
    expect(sheet).to.include("`util/heal`");
    expect(sheet).to.include("`hunter`");
    expect(sheet).to.include("`kills`");
    expect(sheet).to.include("| `test:ghost` | ghost, monster | `test:anger`, `test:calm` |");
    expect(sheet).to.include("Test BP/functions/setup.mcfunction:1");
  });

  it("reads well-formed @minecraft script dependencies from manifests", () => {
    const deps = getManifestScriptDependencies(
      JSON.stringify({
        dependencies: [
          { module_name: "@minecraft/server", version: "2.11.0-beta" },
          { module_name: "@minecraft/server-ui", version: "2.0.0" },
          { module_name: "mojang-minecraft", version: "0.1.0" },
          { uuid: "33333333-3333-3333-3333-333333333333", version: [1, 0, 0] },
          { module_name: "@minecraft/server; rm -rf /", version: "1.0.0" },
          { module_name: "@minecraft/server-net", version: "1.0.0 && calc" },
        ],
      }),
      "/m.json"
    );
    expect(deps.map((d) => `${d.moduleName}@${d.version}`)).to.deep.equal([
      "@minecraft/server@2.11.0-beta",
      "@minecraft/server-ui@2.0.0",
    ]);
  });

  it("matches installed typings against manifest versions", () => {
    expect(scriptTypingsMatch("2.0.0", "^2.0.0")).to.equal(true);
    expect(scriptTypingsMatch("2.0.0", "2.1.0")).to.equal(false);
    expect(scriptTypingsMatch("2.11.0-beta", "2.11.0-beta.1.26.52-stable")).to.equal(true);
    expect(scriptTypingsMatch("2.11.0-beta", "2.11.0")).to.equal(false);
    expect(scriptTypingsMatch("2.0.0", "2.0.0-beta.1.21.0-stable")).to.equal(false);
  });

  it("resolves beta typings to the newest engine build for the channel", () => {
    const available = [
      "2.10.0",
      "2.11.0",
      "2.11.0-beta.1.26.50-preview.9",
      "2.11.0-beta.1.26.50-preview.27",
      "2.11.0-beta.1.26.50-stable",
      "2.11.0-beta.1.26.52-stable",
      "2.11.0-beta.1.26.9-stable",
      "2.11.0-rc.1.26.60-preview.20",
    ];
    expect(resolveScriptTypingsVersion("2.11.0-beta", available)).to.equal("2.11.0-beta.1.26.52-stable");
    expect(resolveScriptTypingsVersion("2.11.0-beta", available, "preview")).to.equal("2.11.0-beta.1.26.50-preview.27");
    expect(resolveScriptTypingsVersion("2.11.0", available)).to.equal("2.11.0");
    expect(resolveScriptTypingsVersion("9.0.0", available)).to.equal(undefined);

    const mismatches = getScriptTypingsMismatches(
      [
        { moduleName: "@minecraft/server", version: "2.11.0-beta", manifestPath: "/a" },
        { moduleName: "@minecraft/server-ui", version: "2.0.0", manifestPath: "/a" },
      ],
      { "@minecraft/server": "2.10.0", "@minecraft/server-ui": "2.0.0" },
      { "@minecraft/server": available }
    );
    expect(mismatches.map((m) => m.installSpec)).to.deep.equal(["@minecraft/server@2.11.0-beta.1.26.52-stable"]);
    expect(SAFE_INSTALL_SPEC.test(mismatches[0].installSpec ?? "")).to.equal(true);
    expect(SAFE_INSTALL_SPEC.test("@minecraft/server@1.0.0 && calc")).to.equal(false);
  });
});
