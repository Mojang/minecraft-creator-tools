// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ScriptBuildTest - Builds a TypeScript project's scripts in process, as `mct export` and `mct deploy` do in
 * Node.js, and checks what reaches the pack. In Node.js, esbuild-wasm used to print the bundle to stdout
 * instead of returning it, so exports shipped an empty scripts/ folder. The fixture's imports also cover how
 * they resolve (a subfolder's relative imports, index.ts, @minecraft/vanilla-data), and a missing import, which
 * used to load as an empty module. The CLI's stdout and exit codes for these runs are in CliScriptExportTest.
 */

import { assert } from "chai";
import CreatorTools from "../app/CreatorTools";
import Project from "../app/Project";
import ProjectExporter from "../app/ProjectExporter";
import ZipStorage from "../storage/ZipStorage";
import TestPaths from "./TestPaths";
import { assertScriptBundle, scriptProjectFiles } from "./ScriptProjectFixture";

describe("scriptBuild", function () {
  this.timeout(20000);

  let creatorTools: CreatorTools;

  before(async () => {
    creatorTools = (await TestPaths.createTestEnvironment({ isLocalNode: true })).creatorTools;
  });

  async function loadProject(files = scriptProjectFiles("demo", 1, { resourcePack: true })) {
    const projectFolder = new ZipStorage().rootFolder;

    for (const path in files) {
      (await projectFolder.ensureFileFromRelativePath("/" + path)).setContent(files[path]);
    }

    const project = new Project(creatorTools, "demo", null);
    project.setProjectFolder(projectFolder);
    await project.inferProjectItemsFromFiles();

    return { project, projectFolder };
  }

  async function exportScripts(project: Project) {
    const bytes = await ProjectExporter.generateMCAddonAsZip(creatorTools, project, false);

    assert.instanceOf(bytes, Uint8Array, JSON.stringify(ProjectExporter.getScriptBuildErrors(project)));
    const addon = new ZipStorage();
    await addon.loadFromUint8Array(bytes as Uint8Array);
    const packScripts = await addon.rootFolder.getFolderFromRelativePath("/demo_bp/scripts");
    await packScripts?.load(true);

    const scripts: { [name: string]: string } = {};
    for (const name in packScripts?.files) {
      await packScripts!.files[name]!.loadContent();
      scripts[name] = packScripts!.files[name]!.content as string;
    }

    return scripts;
  }

  it("puts the bundle of every imported script in the pack's entry script", async () => {
    const { project, projectFolder } = await loadProject();

    const scripts = await exportScripts(project);

    assert.deepEqual(Object.keys(scripts), ["main.js"], "the pack has no TypeScript source");
    assertScriptBundle(scripts["main.js"]);
    const written = await projectFolder.getFileFromRelativePath("/dist/scripts/main.js");
    assert.equal(written?.content, scripts["main.js"], "the bundle is also in the project's dist/scripts/");
  });

  it("keeps the behavior pack's own entry script when scripts/ has no source for it", async () => {
    // The project's other TypeScript makes it buildable, but nothing in scripts/ is the entry.
    const authored = 'import { world } from "@minecraft/server";\nworld.sendMessage("authored");\n';
    const files = scriptProjectFiles("demo", 1, { resourcePack: true });
    delete files["scripts/main.ts"];
    files["behavior_packs/demo/scripts/main.js"] = authored;
    const { project } = await loadProject(files);

    const scripts = await exportScripts(project);

    assert.deepEqual(scripts, { "main.js": authored });
  });

  const failures: { name: string; mainScript?: string; entry?: string; problem: RegExp }[] = [
    {
      name: "doesn't parse",
      mainScript: 'import { world } from "@minecraft/server";\nworld.sendMessage("x"\nconst = 1;\n',
      problem: /^scripts\/main\.ts:3:1: Expected "\)" but found "const"$/,
    },
    {
      name: "imports a script that doesn't exist",
      mainScript: 'import { greeting } from "./lib/missing";\ngreeting("x");\n',
      problem: /^scripts\/main\.ts:1:26: Couldn't find the script 'scripts\/lib\/missing'$/,
    },
    {
      name: "entry climbs out of scripts/",
      entry: "scripts/../main.js",
      problem:
        /^The script entry 'scripts\/\.\.\/main\.js' in the behavior pack's manifest\.json isn't a path to a file/,
    },
    {
      name: "entry isn't in scripts/",
      entry: "script/main.js",
      problem: /^The script entry 'script\/main\.js' in the behavior pack's manifest\.json isn't in scripts\//,
    },
  ];

  for (const { name, mainScript, entry, problem } of failures) {
    it(`fails the export, naming the problem, when a script ${name}`, async () => {
      const { project } = await loadProject(scriptProjectFiles("demo", 1, { resourcePack: true, mainScript, entry }));

      const bytes = await ProjectExporter.generateMCAddonAsZip(creatorTools, project, false);

      assert.isUndefined(bytes);
      const errors = ProjectExporter.getScriptBuildErrors(project) ?? [];
      assert.lengthOf(errors, 1, JSON.stringify(errors));
      assert.match(errors[0], problem);
    });
  }
});
