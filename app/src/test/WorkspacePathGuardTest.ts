// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * WorkspacePathGuardTest - creating files under a workspace must not follow links that lead outside it, or overwrite
 * a file that appeared meanwhile.
 */

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import { createEmptyFileIfMissing, isRealPathWithin } from "../vscode/WorkspacePathGuard";
import TestPaths from "./TestPaths";

describe("WorkspacePathGuard", () => {
  const base = path.join(TestPaths.appRoot, "debugoutput", "workspacePathGuard");
  const workspace = path.join(base, "workspace");
  const outside = path.join(base, "outside");
  const functions = path.join(workspace, "BP", "functions");

  before(() => {
    fs.rmSync(base, { recursive: true, force: true });
    fs.mkdirSync(functions, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    // A junction on Windows (no admin rights needed); a directory symlink elsewhere.
    fs.symlinkSync(outside, path.join(functions, "link"), "junction");
  });

  after(() => fs.rmSync(base, { recursive: true, force: true }));

  it("allows new nested paths in the workspace and rejects paths through a link that leaves it", async () => {
    expect(await isRealPathWithin(workspace, path.join(functions, "new", "deeper", "a.mcfunction"))).to.equal(true);
    expect(await isRealPathWithin(workspace, path.join(functions, "link", "a.mcfunction"))).to.equal(false);
    expect(await isRealPathWithin(workspace, path.join(functions, "link", "new", "a.mcfunction"))).to.equal(false);
    expect(await isRealPathWithin(workspace, path.join(outside, "a.mcfunction"))).to.equal(false);
  });

  it("creates a missing file empty and keeps one that already exists", async () => {
    const created = path.join(functions, "created.mcfunction");
    expect(await createEmptyFileIfMissing(created)).to.equal(true);
    expect(fs.readFileSync(created, "utf8")).to.equal("");
    // As if another tool wrote it after the command checked that it was missing.
    fs.writeFileSync(created, "say kept\n");
    expect(await createEmptyFileIfMissing(created)).to.equal(false);
    expect(fs.readFileSync(created, "utf8")).to.equal("say kept\n");
  });
});
