// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Language service tests for multi-root workspaces, index rebuilds, project-scan diagnostics, and
 * context-sensitive identifiers, Molang fields, and escaped command strings in JSON.
 */

import { expect } from "chai";

import { BedrockLanguageService } from "../lsp/BedrockLanguageService";
import { INDEXED_FILE_PATTERN } from "../lsp/IndexedFiles";
import { isProjectConfigFile } from "../lsp/ProjectConfigFiles";
import { IWorkspaceFileSystem, WorkspaceIndex, WorkspaceIndexSet } from "../lsp/WorkspaceIndex";

class MemoryFileSystem implements IWorkspaceFileSystem {
  public readonly isCaseSensitive?: (root: string) => Promise<boolean>;
  private readonly files: { [path: string]: string };

  /** caseSensitive, when given, is what the file system reports when its case rule is probed. */
  constructor(files: { [path: string]: string }, caseSensitive?: boolean) {
    this.files = files;
    if (caseSensitive !== undefined) this.isCaseSensitive = async () => caseSensitive;
  }

  async readFile(path: string): Promise<string | undefined> {
    return this.files[path];
  }

  async listFiles(root: string): Promise<string[]> {
    return Object.keys(this.files).filter((p) => p.startsWith(root + "/"));
  }
}

const manifest = (scripts: boolean) =>
  JSON.stringify({
    format_version: 2,
    header: { name: "BP", uuid: "11111111-1111-1111-1111-111111111111", min_engine_version: [1, 21, 0] },
    modules: [
      { type: "data", uuid: "22222222-2222-2222-2222-222222222222", version: [1, 0, 0] },
      ...(scripts ? [{ type: "script", uuid: "33333333-3333-3333-3333-333333333333", version: [1, 0, 0] }] : []),
    ],
  });

const at = (text: string, needle: string, delta = 1) => {
  const offset = text.indexOf(needle) + delta;
  const lines = text.substring(0, offset).split("\n");
  return { line: lines.length - 1, character: lines[lines.length - 1].length };
};
const codes = (service: BedrockLanguageService, path: string, text: string) =>
  service.getDiagnostics(path, text).map((d) => d.code);

async function serviceFor(files: { [path: string]: string }, roots = ["/ws"]) {
  const indexes = new WorkspaceIndexSet(new MemoryFileSystem(files));
  await indexes.build(roots);
  return { indexes, service: new BedrockLanguageService(indexes) };
}

describe("Language service workspace roots", () => {
  it("scopes .mcignore, .mcdefinitions, .mcattributes, and folder settings to each root", async () => {
    const { indexes, service } = await serviceFor(
      {
        "/a/BP/manifest.json": manifest(false),
        "/a/.mcignore": "skip/\n",
        "/a/.mcdefinitions": "tag=from_a\n",
        "/a/.mcattributes": "diagnostic.tags=true\n",
        "/a/skip/BP/manifest.json": manifest(false),
        "/a/skip/BP/functions/s.mcfunction": "tag @s add skipped_a\n",
        "/b/BP/manifest.json": manifest(false),
        "/b/skip/BP/manifest.json": manifest(false),
        "/b/skip/BP/functions/s.mcfunction": "tag @s add kept_b\n",
      },
      ["/a", "/b"]
    );
    const a = indexes.indexFor("/a/BP/functions/x.mcfunction");
    const b = indexes.indexFor("/b/BP/functions/x.mcfunction");
    expect([a.tags.has("from_a"), a.tags.has("skipped_a"), a.tags.has("kept_b")]).to.deep.equal([true, false, false]);
    expect([b.tags.has("from_a"), b.tags.has("kept_b")]).to.deep.equal([false, true]);

    // Both folders turn tag checks off; /a's .mcattributes turns them back on for /a only.
    service.folderEditorSettings.set("/a", { tagDiagnostics: false });
    service.folderEditorSettings.set("/b", { tagDiagnostics: false });
    expect(codes(service, "/a/BP/functions/x.mcfunction", "say @e[tag=nope]")).to.include("TAG_UNDEFINED");
    expect(codes(service, "/b/BP/functions/x.mcfunction", "say @e[tag=nope]")).to.not.include("TAG_UNDEFINED");
  });

  it("loads project configuration only from the workspace root, not nested folders", async () => {
    const { indexes, service } = await serviceFor({
      "/ws/.mcattributes": "diagnostic.tags=true\n",
      "/ws/.mcdefinitions": "tag=from_root\n",
      "/ws/BP/manifest.json": manifest(false),
      "/ws/BP/functions/main.mcfunction": "tag @s add main_tag\n",
      "/ws/samples/old/.mcattributes": "diagnostic.tags=false\n",
      "/ws/samples/old/.mcdefinitions": "tag=from_nested\n",
      "/ws/samples/old/.mcignore": "BP/\n",
    });
    const index = indexes.indexFor("/ws/BP/functions/main.mcfunction");
    expect([index.tags.has("from_root"), index.tags.has("from_nested"), index.tags.has("main_tag")]).to.deep.equal([
      true,
      false,
      true,
    ]);
    expect(index.isExcluded("/ws/BP/functions/main.mcfunction")).to.equal(false);

    service.folderEditorSettings.set("/ws", { tagDiagnostics: false });
    expect(codes(service, "/ws/BP/functions/x.mcfunction", "say @e[tag=nope]")).to.include("TAG_UNDEFINED");
  });

  it("keeps case-distinct roots, files, and .mcignore rules apart on a case-sensitive file system", async () => {
    const files = {
      "/work/Pack/.mcignore": "BP/functions/skip.mcfunction\n",
      "/work/Pack/BP/manifest.json": manifest(false),
      "/work/Pack/BP/functions/a.mcfunction": "tag @s add upper_root\n",
      "/work/Pack/BP/functions/A.mcfunction": "tag @s add upper_root_second_file\n",
      "/work/pack/BP/manifest.json": manifest(false),
      "/work/pack/BP/functions/a.mcfunction": "tag @s add lower_root\n",
    };
    // The case rule comes from probing the file system, not from the platform.
    const sensitive = new WorkspaceIndexSet(new MemoryFileSystem(files, true));
    await sensitive.build(["/work/Pack", "/work/pack"]);
    const upper = sensitive.indexFor("/work/Pack/BP/functions/a.mcfunction");
    const lower = sensitive.indexFor("/work/pack/BP/functions/a.mcfunction");
    expect(upper).to.not.equal(lower);
    expect([
      upper.tags.has("upper_root"),
      upper.tags.has("upper_root_second_file"),
      upper.tags.has("lower_root"),
    ]).to.deep.equal([true, true, false]);
    expect([lower.tags.has("lower_root"), lower.tags.has("upper_root")]).to.deep.equal([true, false]);
    expect(upper.getPackForFile("/work/pack/BP/functions/a.mcfunction")).to.equal(undefined);
    expect([
      upper.isExcluded("/work/Pack/BP/functions/skip.mcfunction"),
      upper.isExcluded("/work/Pack/BP/functions/Skip.mcfunction"),
    ]).to.deep.equal([true, false]);

    // Removing one of two case-distinct files leaves the other's definitions.
    sensitive.removeFile("/work/Pack/BP/functions/A.mcfunction");
    expect([upper.tags.has("upper_root"), upper.tags.has("upper_root_second_file")]).to.deep.equal([true, false]);

    // A case-insensitive file system treats them as one root and one file, and ignores regardless of case.
    const insensitive = new WorkspaceIndexSet(new MemoryFileSystem(files, false));
    await insensitive.build(["/work/Pack", "/work/pack"]);
    expect(insensitive.all()).to.have.length(1);
    expect(insensitive.indexFor("/work/pack/BP/functions/a.mcfunction")).to.equal(insensitive.all()[0]);
    expect(insensitive.all()[0].isExcluded("/work/Pack/BP/functions/Skip.mcfunction")).to.equal(true);
  });

  it("overlays open documents, including unsaved config files, when rebuilding", async () => {
    const open: { [path: string]: string } = {
      "/ws/.mcignore": "",
      "/ws/BP/functions/unsaved.mcfunction": "tag @s add unsaved\n",
    };
    const indexes = new WorkspaceIndexSet(
      new MemoryFileSystem({
        "/ws/.mcignore": "ignored/\n",
        "/ws/BP/manifest.json": manifest(false),
        "/ws/ignored/BP/manifest.json": manifest(false),
        "/ws/ignored/BP/functions/x.mcfunction": "tag @s add was_ignored\n",
      })
    );
    await indexes.build(["/ws"], { overlay: (p) => open[p], overlayPaths: Object.keys(open) });
    expect(indexes.indexFor().tags.has("unsaved")).to.equal(true);
    expect(indexes.indexFor().tags.has("was_ignored")).to.equal(true);
  });

  it("rebuilds from an unsaved .mcattributes buffer and restores the disk version once it closes", async () => {
    expect(["/ws/.mcattributes", "/ws/BP/manifest.json", "/ws/.mcignore"].every(isProjectConfigFile)).to.equal(true);
    expect(isProjectConfigFile("/ws/BP/functions/x.mcfunction")).to.equal(false);

    const indexes = new WorkspaceIndexSet(
      new MemoryFileSystem({ "/ws/.mcattributes": "diagnostic.tags=true\n", "/ws/BP/manifest.json": manifest(false) })
    );
    const service = new BedrockLanguageService(indexes);
    const fn = "/ws/BP/functions/x.mcfunction";
    const open: { [path: string]: string } = { "/ws/.mcattributes": "diagnostic.tags=false\n" };
    await indexes.build(["/ws"], { overlay: (p) => open[p], overlayPaths: Object.keys(open) });
    expect(codes(service, fn, "say @e[tag=nope]")).to.not.include("TAG_UNDEFINED");

    await indexes.build(["/ws"]);
    expect(codes(service, fn, "say @e[tag=nope]")).to.include("TAG_UNDEFINED");
  });

  it("keeps every definition of a name, so removing one copy leaves the other active", async () => {
    const entity = `{ "minecraft:entity": { "description": { "identifier": "test:ghost" } } }`;
    const index = new WorkspaceIndex(
      new MemoryFileSystem({
        "/ws/BP/manifest.json": manifest(false),
        "/ws/BP/entities/a.json": entity,
        "/ws/BP/entities/b.json": entity,
        "/ws/BP/functions/f.mcfunction": "tag @s add external\n",
        "/ws/.mcdefinitions": "tag=external\n",
      })
    );
    await index.build(["/ws"]);
    expect(index.getDefinitionLocations("entity", "test:ghost")).to.have.length(2);
    index.removeFile("/ws/BP/entities/a.json");
    expect(index.entities.get("test:ghost")?.location.path).to.equal("/ws/BP/entities/b.json");
    index.removeFile("/ws/BP/functions/f.mcfunction");
    expect(index.tags.has("external")).to.equal(true);
  });

  it("reports an update as changing definitions only when names change, not when one moves", async () => {
    const fn = "/ws/BP/functions/f.mcfunction";
    const index = new WorkspaceIndex(
      new MemoryFileSystem({ "/ws/BP/manifest.json": manifest(false), [fn]: "tag @s add a\n" })
    );
    await index.build(["/ws"]);
    expect(await index.updateFile(fn, "\n\ntag @s add a\n")).to.equal(false);
    expect(await index.updateFile(fn, "tag @s add a\ntag @s add b\n")).to.equal(true);
    expect(index.removeFile(fn)).to.equal(true);
  });

  it("indexes script tags and objectives only from Script API calls in script packs, outside comments and strings", async () => {
    const { indexes } = await serviceFor({
      "/ws/BP/manifest.json": manifest(true),
      "/ws/BP/scripts/main.js":
        `import { world } from "@minecraft/server";\nconst helper = makeHelper();\n` +
        `for (const p of world.getPlayers()) p.addTag("live");\nhelper.addTag("helper_tag");\n` +
        `world.scoreboard.addObjective("api_score");\nhelper.addObjective("helper_score");\n` +
        `// p.addTag("line_comment");\n/* world.scoreboard.addObjective("block_comment") */\n` +
        `const doc = \`p.addTag("in_string")\`;`,
      "/ws/BP/scripts/plain.js": `p.addTag("no_import");`,
      "/ws/DP/manifest.json": manifest(false),
      "/ws/DP/scripts/main.js": `import { world } from "@minecraft/server";\nworld.addTag("data_pack");`,
      "/ws/tools/build.js": `import { world } from "@minecraft/server";\nworld.addTag("tooling");`,
    });
    const index = indexes.indexFor();
    const tags = index.getIds("tag");
    expect(tags).to.include("live");
    expect(
      tags.filter((t) => ["helper_tag", "no_import", "line_comment", "in_string", "data_pack", "tooling"].includes(t))
    ).to.deep.equal([]);
    expect(["api_score", "helper_score", "block_comment"].map((o) => index.objectives.has(o))).to.deep.equal([
      true,
      false,
      false,
    ]);
  });

  it("indexes command definitions only from behavior pack functions", async () => {
    const add = (name: string) => `scoreboard objectives add ${name} dummy\ntag @s add ${name}\n`;
    const { indexes } = await serviceFor({
      "/ws/BP/manifest.json": manifest(false),
      "/ws/BP/functions/setup.mcfunction": add("bp_function"),
      "/ws/BP/docs/example.mcfunction": add("bp_loose"),
      "/ws/RP/manifest.json": JSON.stringify({
        format_version: 2,
        header: { name: "RP", uuid: "44444444-4444-4444-4444-444444444444", min_engine_version: [1, 21, 0] },
        modules: [{ type: "resources", uuid: "55555555-5555-5555-5555-555555555555", version: [1, 0, 0] }],
      }),
      "/ws/RP/functions/setup.mcfunction": add("rp_function"),
      "/ws/docs/setup.mcfunction": add("loose"),
    });
    const index = indexes.indexFor();
    for (const name of ["bp_function", "bp_loose", "rp_function", "loose"]) {
      const expected = name === "bp_function";
      expect([index.tags.has(name), index.objectives.has(name)], name).to.deep.equal([expected, expected]);
    }
  });

  it("replays file changes and deletions, including of a whole folder, that arrive while a rebuild is scanning", async () => {
    const files: { [path: string]: string } = {
      "/ws/BP/manifest.json": manifest(false),
      "/ws/BP/functions/a.mcfunction": "tag @s add old_a\n",
      "/ws/BP/functions/b.mcfunction": "tag @s add old_b\n",
      "/ws/BP/functions/sub/c.mcfunction": "tag @s add old_c\n",
      "/ws/BP2/manifest.json": manifest(false),
      "/ws/BP2/functions/d.mcfunction": "tag @s add old_d\n",
    };
    let release: () => void = () => {};
    const paused = new Promise<void>((resolve) => (release = resolve));
    let scanned: () => void = () => {};
    const readA = new Promise<void>((resolve) => (scanned = resolve));
    const fs = new MemoryFileSystem(files);
    const indexes = new WorkspaceIndexSet({
      listFiles: (root) => fs.listFiles(root),
      async readFile(path) {
        const text = await fs.readFile(path);
        if (path.endsWith("a.mcfunction") && text?.includes("old_a")) {
          scanned();
          await paused;
        }
        return text;
      },
    });
    const build = indexes.build(["/ws"]);
    await readA;
    files["/ws/BP/functions/a.mcfunction"] = "tag @s add new_a\n";
    await indexes.updateFile("/ws/BP/functions/a.mcfunction");
    delete files["/ws/BP/functions/b.mcfunction"];
    indexes.removeFile("/ws/BP/functions/b.mcfunction");
    // A folder move can be reported as one event for the folder.
    delete files["/ws/BP/functions/sub/c.mcfunction"];
    indexes.removePaths(["/ws/BP/functions/sub"]);
    // A whole pack deleted: its manifest-derived state goes as well as its files.
    delete files["/ws/BP2/manifest.json"];
    delete files["/ws/BP2/functions/d.mcfunction"];
    indexes.removePaths(["/ws/BP2"]);
    release();
    await build;
    expect(indexes.indexFor().getIds("tag").sort()).to.deep.equal(["new_a"]);
    const index = indexes.indexFor();
    expect([index.functions.has("b"), index.functions.has("sub/c"), index.functions.has("d")]).to.deep.equal([
      false,
      false,
      false,
    ]);
    expect(index.getPackForFile("/ws/BP2/functions/d.mcfunction")).to.equal(undefined);
  });

  it("commits only the newest update of a file, and never one that a removal superseded", async () => {
    const path = "/ws/BP/functions/a.mcfunction";
    const files: { [path: string]: string } = { "/ws/BP/manifest.json": manifest(false), [path]: "" };
    const pending: ((text: string | undefined) => void)[] = [];
    let deferReads = false;
    const fs = new MemoryFileSystem(files);
    const index = new WorkspaceIndex({
      listFiles: (root) => fs.listFiles(root),
      readFile: (p) =>
        deferReads && p === path ? new Promise<string | undefined>((resolve) => pending.push(resolve)) : fs.readFile(p),
    });
    await index.build(["/ws"]);
    deferReads = true;

    const older = index.updateFile(path);
    const newer = index.updateFile(path);
    pending[1]("tag @s add newer\n");
    await newer;
    pending[0]("tag @s add older\n");
    await older;
    expect(index.getIds("tag")).to.deep.equal(["newer"]);

    // An update that finds the file gone (a closed buffer whose file was deleted) removes it.
    const gone = index.updateFile(path);
    pending[2](undefined);
    await gone;
    expect([index.getIds("tag"), index.files.has(path)]).to.deep.equal([[], false]);

    const update = index.updateFile(path);
    index.removeFile(path);
    pending[3]("tag @s add resurrected\n");
    await update;
    expect([index.getIds("tag"), index.functions.has("a"), index.files.has(path)]).to.deep.equal([[], false, false]);

    // Deleting the folder supersedes a pending update of a file in it, as deleting the file does.
    const inFolder = index.updateFile(path);
    index.removePaths(["/ws/BP/functions"]);
    pending[4]("tag @s add ghost\n");
    await inFolder;
    expect([index.getIds("tag"), index.functions.has("a")]).to.deep.equal([[], false]);
  });

  it("discovers standalone .molang files without indexing declarations from them", async () => {
    expect(["/ws/RP/x.molang", "/ws/.mcignore"].every((p) => INDEXED_FILE_PATTERN.test(p))).to.equal(true);
    expect(INDEXED_FILE_PATTERN.test("/ws/notes.txt")).to.equal(false);
    const { indexes } = await serviceFor({
      "/ws/BP/manifest.json": manifest(true),
      "/ws/BP/scripts/x.molang": "v.tag = 1; q.has_tag('nope');",
    });
    const index = indexes.indexFor();
    expect(index.getIds("tag")).to.deep.equal([]);
    expect(index.files.has("/ws/BP/scripts/x.molang")).to.equal(false);
  });
});

describe("Language service context-sensitive references", () => {
  const BASE = {
    "/ws/BP/manifest.json": manifest(false),
    "/ws/BP/functions/util/heal.mcfunction": "say heal\n",
    "/ws/BP/functions/setup.mcfunction": "scoreboard objectives add kills dummy\ntag @s add hunter\n",
    "/ws/.mcdefinitions": "objective=money\n",
  };

  it("renames an entity without touching an item that shares its identifier", async () => {
    const use = "summon test:thing\ngive @s test:thing\n";
    const { service } = await serviceFor({
      ...BASE,
      "/ws/BP/entities/thing.json": `{ "minecraft:entity": { "description": { "identifier": "test:thing" } } }`,
      "/ws/BP/items/thing.json": `{ "minecraft:item": { "description": { "identifier": "test:thing" } } }`,
      "/ws/BP/functions/use.mcfunction": use,
    });
    const path = "/ws/BP/functions/use.mcfunction";
    expect(service.getSymbolAt(path, use, at(use, "test:thing"))).to.deep.include({ kind: "entity" });
    expect(service.getSymbolAt(path, use, at(use, "@s test:thing", 4))).to.deep.include({ kind: "item" });

    const result = await service.getRenameEdits({ kind: "entity", name: "test:thing", path }, "test:spirit", true);
    if (typeof result === "string") throw new Error(result);
    const edited = result.changes.flatMap((c) => c.edits.map((e) => `${c.path}:${e.range.start.line}`));
    expect(edited).to.have.members(["/ws/BP/entities/thing.json:0", `${path}:0`]);
  });

  it("maps positions in escaped JSON command strings", async () => {
    const json = `{ "minecraft:entity": { "events": { "e": { "queue_command": { "command": [
  "execute if entity @s[name=\\"A B\\"] run function util/heal",
  "execute if entity @s[name=\\"A B\\"] run function "
] } } } } }`;
    const path = "/ws/BP/entities/e.json";
    const { service } = await serviceFor({ ...BASE, [path]: json });
    const fn = at(json, "util/heal", 3);
    expect(service.getDefinition(path, json, fn)[0]?.path).to.equal("/ws/BP/functions/util/heal.mcfunction");
    expect(service.getHover(path, json, fn)?.sections[0].markdown).to.contain("functions/util/heal.mcfunction");
    const end = at(json, 'function "\n', "function ".length);
    expect(service.getCompletions(path, json, end).map((c) => c.label)).to.include("util/heal");
  });

  it("indexes tags and objectives with escaped quoted names in JSON commands at the name's source position", async () => {
    const json = `{ "minecraft:entity": { "events": { "e": { "run_command": { "command": [
  "tag @s add \\"quest started\\"",
  "scoreboard objectives add \\"quest score\\" dummy"
] } } } } }`;
    const path = "/ws/BP/entities/q.json";
    const { indexes, service } = await serviceFor({ ...BASE, [path]: json });
    const index = indexes.indexFor(path);
    // At the name itself, past its escaped opening quote, so a rename can tell it's the declaration.
    expect(index.tags.get("quest started")).to.deep.include({ path, ...at(json, "quest started", 0) });
    expect(index.objectives.get("quest score")).to.deep.include({ path, ...at(json, "quest score", 0) });
    const use = 'say @e[tag="quest started",scores={"quest score"=1}]';
    const found = codes(service, "/ws/BP/functions/use.mcfunction", use);
    expect(found).to.not.include("TAG_UNDEFINED");
    expect(found).to.not.include("OBJECTIVE_UNDEFINED");
  });

  it("finds and renames references only in JSON inside a discovered pack", async () => {
    const use = "give @s test:thing\n";
    const path = "/ws/BP/functions/use.mcfunction";
    const { service } = await serviceFor({
      ...BASE,
      "/ws/BP/items/thing.json": `{ "minecraft:item": { "description": { "identifier": "test:thing" } } }`,
      "/ws/BP/recipes/r.json": `{ "item": "test:thing" }`,
      "/ws/tools/config.json": `{ "item": "test:thing" }`,
      [path]: use,
    });
    const symbol = { kind: "item" as const, name: "test:thing", path };
    const refs = (await service.findReferences(symbol)).map((r) => r.path);
    expect(refs).to.include("/ws/BP/recipes/r.json");
    expect(refs).to.not.include("/ws/tools/config.json");

    const result = await service.getRenameEdits(symbol, "test:other", true);
    if (typeof result === "string") throw new Error(result);
    expect(result.changes.map((c) => c.path)).to.have.members([
      "/ws/BP/items/thing.json",
      "/ws/BP/recipes/r.json",
      path,
    ]);
  });

  it("completes objectives for each entry inside scores={...}", async () => {
    const { service } = await serviceFor(BASE);
    const complete = (line: string) =>
      service
        .getCompletions("/ws/BP/functions/x.mcfunction", line, { line: 0, character: line.length })
        .map((c) => c.label);
    expect(complete("say @e[scores={kills=1,")).to.include.members(["kills", "money"]);
    expect(complete("say @e[scores={kills=1,money=")).to.not.include("kills");
    expect(complete("say @e[scores={kills=1},tag=")).to.include("hunter");
  });

  it("reads Molang only from Molang fields, not prose that looks like it", async () => {
    const json = `{ "minecraft:entity": { "components": { "minecraft:rideable": {
  "interact_text": "Hold q.no_such_query to ride (fast)",
  "condition": "q.no_such_query_exists"
} } } }`;
    const { service } = await serviceFor({ ...BASE, "/ws/BP/entities/r.json": json });
    const lines = service.getDiagnostics("/ws/BP/entities/r.json", json).map((d) => d.startLine);
    expect(lines.length).to.be.greaterThan(0);
    expect(lines.every((line) => line === 3)).to.equal(true);
  });

  it("checks numeric expressions in known Molang fields", async () => {
    const path = "/ws/RP/animations/a.json";
    const check = (scale: string) =>
      codes(service, path, `{ "animations": { "animation.a": { "bones": { "b": { "scale": "${scale}" } } } } }`);
    const { service } = await serviceFor({ ...BASE, "/ws/RP/manifest.json": manifest(false) });
    expect(check("1 / 0")).to.include("MOLANG_DIVISION_BY_ZERO");
    expect(check("1.0")).to.deep.equal([]);
    expect(check("(1 + 2")).to.include("MOLANG_PARSE_ERROR");
  });

  it("rejects renaming a function or entity defined in more than one pack", async () => {
    const entity = `{ "minecraft:entity": { "description": { "identifier": "test:dup" } } }`;
    const { service } = await serviceFor({
      ...BASE,
      "/ws/BP2/manifest.json": manifest(false),
      "/ws/BP/functions/util/init.mcfunction": "function util/init\n",
      "/ws/BP2/functions/util/init.mcfunction": "function util/init\n",
      "/ws/BP/entities/dup.json": entity,
      "/ws/BP2/entities/dup.json": entity,
    });
    const path = "/ws/BP/functions/util/init.mcfunction";
    expect(await service.getRenameEdits({ kind: "function", name: "util/init", path }, "util/start", true)).to.match(
      /defined in 2 files/
    );
    expect(await service.getRenameEdits({ kind: "entity", name: "test:dup", path }, "test:other", true)).to.match(
      /defined in 2 files/
    );
  });

  it("goes to definitions from entity, item, block, and localization fields in pack JSON", async () => {
    const json = `{ "minecraft:entity": { "components": {
  "minecraft:spawn_entity": { "entities": [{ "spawn_entity": "test:thing", "spawn_item": "test:thing" }] },
  "minecraft:x": { "places_block": "test:stone", "minecraft:display_name": "entity.test:thing.name" },
  "minecraft:interact": { "interact_text": "test:thing" }
} } }`;
    const path = "/ws/BP/entities/user.json";
    const { service } = await serviceFor({
      ...BASE,
      "/ws/BP/entities/thing.json": `{ "minecraft:entity": { "description": { "identifier": "test:thing" } } }`,
      "/ws/BP/items/thing.json": `{ "minecraft:item": { "description": { "identifier": "test:thing" } } }`,
      "/ws/BP/blocks/stone.json": `{ "minecraft:block": { "description": { "identifier": "test:stone" } } }`,
      "/ws/RP/manifest.json": manifest(false),
      "/ws/RP/texts/en_US.lang": "entity.test:thing.name=Thing\n",
      "/ws/RP/texts/de_DE.lang": "entity.test:thing.name=Ding\n",
      [path]: json,
    });
    const paths = (needle: string, delta = 2) =>
      service.getDefinition(path, json, at(json, needle, delta)).map((l) => l.path);
    expect(paths('"spawn_entity": "test', 18)).to.deep.equal(["/ws/BP/entities/thing.json"]);
    expect(paths('"spawn_item": "test', 16)).to.deep.equal(["/ws/BP/items/thing.json"]);
    expect(paths("test:stone")).to.deep.equal(["/ws/BP/blocks/stone.json"]);
    expect(paths("entity.test:thing.name").sort()).to.deep.equal([
      "/ws/RP/texts/de_DE.lang",
      "/ws/RP/texts/en_US.lang",
    ]);
    expect(paths('"interact_text": "test', 19)).to.deep.equal([]);
  });
});
