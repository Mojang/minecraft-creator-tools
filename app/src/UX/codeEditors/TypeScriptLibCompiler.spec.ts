// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import Storage from "../../storage/Storage";
import IFolder from "../../storage/IFolder";
import { createFakeTypeScriptMonaco } from "../../test/stubs/codeEditors/FakeTypeScriptMonaco";
import { getMonacoUriForFile } from "./TypeScriptEmitter";
import TypeScriptLibCompiler, { TypeScriptLibCompileStatus, TypeScriptLibProject } from "./TypeScriptLibCompiler";

function createScriptProject() {
  const storage = new Storage();
  const scripts = storage.rootFolder.ensureFolder("scripts");
  const libScripts = storage.rootFolder.ensureFolder("lib").ensureFolder("scripts");

  const project = {
    projectFolder: storage.rootFolder,
    ensureDefaultScriptsFolder: async () => scripts,
    ensureLibScriptsFolder: async () => libScripts,
  } as unknown as TypeScriptLibProject;

  return { storage, scripts, libScripts, project };
}

function createGate() {
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));

  return { gate, open };
}

function fileNames(folder: IFolder) {
  return Object.keys(folder.files).filter((name) => folder.files[name]);
}

describe("TypeScriptLibCompiler", () => {
  it("writes a script's JavaScript to lib/scripts, except in a read-only project", async () => {
    const { storage, scripts, libScripts, project } = createScriptProject();
    const main = scripts.ensureFile("main.ts");
    main.setContent("export {};");
    const fake = createFakeTypeScriptMonaco();
    const compiler = new TypeScriptLibCompiler();

    const written = await compiler.compile(fake.monaco, project, main, { save: true });

    expect(written.status).to.equal(TypeScriptLibCompileStatus.written);
    expect(libScripts.files["main.js"]?.content).to.equal("// emitted\nexport {};");

    main.setContent("export const changed = 1;");
    storage.readOnly = true;

    const readOnly = await compiler.compile(fake.monaco, project, main, { save: true });

    expect(readOnly.status).to.equal(TypeScriptLibCompileStatus.skipped);
    expect(libScripts.files["main.js"]?.content).to.equal("// emitted\nexport {};");
  });

  it("reports a compile the worker fails, and writes nothing", async () => {
    const { scripts, libScripts, project } = createScriptProject();
    const main = scripts.ensureFile("main.ts");
    main.setContent("export {};");
    const fake = createFakeTypeScriptMonaco({ failingEmits: 2, workerError: "worker crashed" });

    const result = await new TypeScriptLibCompiler().compile(fake.monaco, project, main, { save: true });

    expect(result).to.deep.equal({ status: TypeScriptLibCompileStatus.failed, error: "worker crashed" });
    expect(fileNames(libScripts)).to.deep.equal([]);
  });

  it("doesn't let an older compile overwrite a newer compile's output", async () => {
    const { scripts, libScripts, project } = createScriptProject();
    const main = scripts.ensureFile("main.ts");
    main.setContent("export const version = 1;");
    const { gate, open } = createGate();
    const firstEmit = createGate();
    const fake = createFakeTypeScriptMonaco({ firstEmitGate: gate, onFirstEmitStarted: firstEmit.open });
    const compiler = new TypeScriptLibCompiler();

    const older = compiler.compile(fake.monaco, project, main, { save: true });
    await firstEmit.gate;
    main.setContent("export const version = 2;");
    const newer = await compiler.compile(fake.monaco, project, main, { save: true });
    open();

    expect(newer.status).to.equal(TypeScriptLibCompileStatus.written);
    expect((await older).status).to.equal(TypeScriptLibCompileStatus.skipped);
    expect(libScripts.files["main.js"]?.content).to.equal("// emitted\nexport const version = 2;");
  });

  it("writes nothing for a script renamed while it compiled, even to a name with the same Monaco URI", async () => {
    const { scripts, libScripts, project } = createScriptProject();
    // Monaco URIs turn spaces into "__", so both names map to the same URI.
    const script = scripts.ensureFile("Old Name.ts");
    script.setContent("export {};");
    const { gate, open } = createGate();
    const fake = createFakeTypeScriptMonaco({ firstEmitGate: gate });

    const compiling = new TypeScriptLibCompiler().compile(fake.monaco, project, script, { save: true });
    await script.moveTo("/scripts/Old__Name.ts");
    open();

    expect((await compiling).status).to.equal(TypeScriptLibCompileStatus.skipped);
    expect(fileNames(libScripts)).to.deep.equal([]);
  });

  it("doesn't write or change the shared model for compiles still running when it's cancelled", async () => {
    const { scripts, libScripts, project } = createScriptProject();
    const main = scripts.ensureFile("main.ts");
    main.setContent("export const closedProject = 1;");
    const uri = getMonacoUriForFile(main);
    const { gate, open } = createGate();
    const firstEmit = createGate();
    const fake = createFakeTypeScriptMonaco({
      firstEmitGate: gate,
      onFirstEmitStarted: firstEmit.open,
      failingEmits: 1,
    });
    const compiler = new TypeScriptLibCompiler();

    const compiling = compiler.compile(fake.monaco, project, main, { save: true });
    await firstEmit.gate;
    // The editor closes, and another project's script at the same path takes over the model.
    compiler.cancelAll();
    fake.editModel(uri, "export const openProject = 2;");
    // The first attempt fails, which would otherwise retry with this project's text.
    open();

    expect((await compiling).status).to.equal(TypeScriptLibCompileStatus.skipped);
    expect(fake.getEmitCalls()).to.equal(1);
    expect(fake.models.get(uri)).to.equal("export const openProject = 2;");
    expect(fileNames(libScripts)).to.deep.equal([]);
  });
});
