// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import NodeStorage from "./NodeStorage";

describe("NodeStorage read limits", function () {
  let folder: string;

  beforeEach(function () {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mct-nodestorage-")));
  });

  afterEach(function () {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it("reads a file at exactly the limit, and not one that grew past it after the size check", function () {
    const storage = new NodeStorage(folder, "");
    storage.maxFileBytes = 10;
    const exact = path.join(folder, "exact.bin");
    const growing = path.join(folder, "growing.json");
    fs.writeFileSync(exact, Buffer.alloc(10, 1));
    fs.writeFileSync(growing, "{}");

    expect(storage.readFileBounded(exact)?.length).to.equal(10);
    expect(storage.canReadFile(growing)).to.equal(true);

    fs.appendFileSync(growing, " ".repeat(20));

    expect(storage.readFileBounded(growing)).to.equal(undefined);
    expect(storage.skipped.largeFiles).to.equal(1);
  });

  it("leaves an oversized file's content unloaded and loads ordinary files", async function () {
    const storage = new NodeStorage(folder, "");
    storage.maxFileBytes = 10;
    fs.writeFileSync(path.join(folder, "large.json"), JSON.stringify({ padding: "x".repeat(50) }));
    fs.writeFileSync(path.join(folder, "small.json"), "{}");

    const large = storage.rootFolder.ensureFile("large.json");
    const small = storage.rootFolder.ensureFile("small.json");
    await large.loadContent(false);
    await small.loadContent(false);

    expect(large.content).to.equal(null);
    expect(small.content).to.equal("{}");
  });
});
