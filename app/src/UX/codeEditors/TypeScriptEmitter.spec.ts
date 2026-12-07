// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import IFile from "../../storage/IFile";
import ZipStorage from "../../storage/ZipStorage";
import { createFakeTypeScriptMonaco as createFakeMonaco } from "../../test/stubs/codeEditors/FakeTypeScriptMonaco";
import { emitTypeScriptFile, getMonacoUriForFile, TypeScriptEmitStatus } from "./TypeScriptEmitter";

function createScriptFile(name: string, content?: string): IFile {
  const file = new ZipStorage().rootFolder.ensureFolder("scripts").ensureFile(name);

  if (content !== undefined) {
    file.setContent(content);
  }

  return file;
}

describe("emitTypeScriptFile", () => {
  it("creates a missing model before emitting instead of failing with 'Could not find source file'", async () => {
    const fake = createFakeMonaco();
    const file = createScriptFile("Utilities.ts", "export const answer = 42;");

    const result = await emitTypeScriptFile(fake.monaco, file);

    expect(result.status).to.equal(TypeScriptEmitStatus.emitted);
    expect(result.javaScript).to.equal("// emitted\nexport const answer = 42;");
    expect(fake.models.get(getMonacoUriForFile(file))).to.equal("export const answer = 42;");
  });

  it("compiles the file's text, not an earlier file's text left in a model no editor shows", async () => {
    const fake = createFakeMonaco();
    const file = createScriptFile("Helpers.ts", "export const current = 2;");
    fake.models.set(getMonacoUriForFile(file), "export const earlier = 1;");

    const result = await emitTypeScriptFile(fake.monaco, file);

    expect(result.javaScript).to.equal("// emitted\nexport const current = 2;");
  });

  it("compiles a model an editor shows only when it shows the file's text", async () => {
    const file = createScriptFile("main.ts", "\uFEFFexport const thisProject = 1;\rexport {};");
    const uri = getMonacoUriForFile(file);
    const otherText = createFakeMonaco({ attachedModels: [uri] });
    const sameText = createFakeMonaco({ attachedModels: [uri] });
    // Models are keyed by path, so an open editor can show another project's file at this path.
    otherText.models.set(uri, "export const otherProject = 2;");
    // Monaco's getValue() leaves out the byte order mark and normalizes line endings.
    sameText.models.set(uri, "export const thisProject = 1;\nexport {};");

    expect((await emitTypeScriptFile(otherText.monaco, file)).status).to.equal(TypeScriptEmitStatus.outOfSync);
    expect(otherText.getEmitCalls()).to.equal(0);
    expect((await emitTypeScriptFile(sameText.monaco, file)).status).to.equal(TypeScriptEmitStatus.emitted);
  });

  it("drops the output when the model changes while the worker compiles it", async () => {
    const file = createScriptFile("main.ts", "export const version = 1;");
    const uri = getMonacoUriForFile(file);
    let fake: ReturnType<typeof createFakeMonaco> | undefined;
    fake = createFakeMonaco({ onFirstEmitStarted: () => fake?.editModel(uri, "export const other = 2;") });

    const result = await emitTypeScriptFile(fake.monaco, file);

    expect(result.status).to.equal(TypeScriptEmitStatus.outOfSync);
  });

  it("skips a file with no content, even when a stale model for its path exists", async () => {
    const fake = createFakeMonaco();
    // A scripts-folder entry left behind by a rename: listed, but its content is gone.
    const file = createScriptFile("OldName.ts");
    fake.models.set(getMonacoUriForFile(file), "export const old = 1;");

    const result = await emitTypeScriptFile(fake.monaco, file);

    expect(result.status).to.equal(TypeScriptEmitStatus.noSource);
    expect(fake.getEmitCalls()).to.equal(0);
  });

  it("retries once, so a worker that fails the first time still emits", async () => {
    const fake = createFakeMonaco({ failingEmits: 1 });
    const file = createScriptFile("main.ts", "export {};");

    const result = await emitTypeScriptFile(fake.monaco, file);

    expect(result.status).to.equal(TypeScriptEmitStatus.emitted);
    expect(fake.getEmitCalls()).to.equal(2);
  });

  it("reports a worker that keeps failing or never answers instead of rejecting or waiting forever", async () => {
    const failing = createFakeMonaco({ failingEmits: 2, workerError: "worker crashed" });
    const hanging = createFakeMonaco({ hang: true });
    const file = createScriptFile("main.ts", "export {};");

    const failed = await emitTypeScriptFile(failing.monaco, file);
    const timedOut = await emitTypeScriptFile(hanging.monaco, file, { timeoutMs: 5 });

    expect(failed.status).to.equal(TypeScriptEmitStatus.failed);
    expect(failed.error).to.equal("worker crashed");
    expect(timedOut.status).to.equal(TypeScriptEmitStatus.failed);
    expect(timedOut.error).to.contain("didn't respond");
    expect(hanging.getEmitCalls()).to.equal(2);
  });
});
