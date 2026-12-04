// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import { checkWritePlan, IPathGuardFileSystem, isRealPathWithin } from "./WorkspacePathGuard";

/**
 * Fake case-sensitive file system: `links` maps an existing path to its real location, `existing` lists
 * paths that resolve to themselves. Anything else is ENOENT.
 */
function fakeFileSystem(existing: string[], links: Record<string, string>): IPathGuardFileSystem {
  const resolveReal = (p: string): string => {
    for (const [link, dest] of Object.entries(links)) {
      if (p === link || p.startsWith(link + path.sep)) return dest + p.slice(link.length);
    }
    if (existing.includes(p)) return p;
    const error = new Error("ENOENT") as NodeJS.ErrnoException;
    error.code = "ENOENT";
    throw error;
  };
  return {
    realpath: async (p) => {
      const real = resolveReal(p);
      if (real !== p && !existing.includes(real)) resolveReal(real);
      return real;
    },
    lstat: async (p) => {
      if (existing.includes(p) || links[p] !== undefined) return {};
      const error = new Error("ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    },
  };
}

describe("WorkspacePathGuard", () => {
  const root = path.resolve("/work/pack");
  const sibling = path.resolve("/work/Pack");
  const functions = path.join(root, "functions");
  const fs = fakeFileSystem([root, sibling, functions, path.join(functions, "Sub")], {
    [path.join(functions, "link")]: sibling,
  });

  it("refuses create and rename destinations that link to a sibling differing only by case", async () => {
    expect(await isRealPathWithin(root, path.join(functions, "link", "new.mcfunction"), fs)).to.equal(false);
    expect(await isRealPathWithin(root, path.join(functions, "link", "a", "renamed.mcfunction"), fs)).to.equal(false);
  });

  it("allows mixed-case paths that stay inside the root", async () => {
    expect(await isRealPathWithin(root, path.join(functions, "Sub", "New.mcfunction"), fs)).to.equal(true);
    expect(await isRealPathWithin(root, path.join(functions, "NewDir", "Other.mcfunction"), fs)).to.equal(true);
  });
});

describe("checkWritePlan on disk", () => {
  const base = path.resolve(__dirname, "..", "..", "debugoutput", "writePlanGuard");
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  let fileLinked = true;

  before(() => {
    fs.rmSync(base, { recursive: true, force: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "attrs"), "");
    // Junctions need no admin rights on Windows; file symlinks may, so that case is skipped without them.
    fs.symlinkSync(outside, path.join(ws, "behavior_packs"), "junction");
    fs.symlinkSync(ws, path.join(base, "wsLink"), "junction");
    try {
      fs.symlinkSync(path.join(outside, "attrs"), path.join(ws, ".mcattributes"), "file");
    } catch {
      fileLinked = false;
    }
  });

  after(() => fs.rmSync(base, { recursive: true, force: true }));

  it("refuses the whole plan when any target escapes through a linked file or folder", async function () {
    const valid = path.join(ws, "resource_packs", "p", "manifest.json");
    const linkedDir = path.join(ws, "behavior_packs", "p", "manifest.json");
    expect(await checkWritePlan([ws], [valid, linkedDir])).to.deep.equal({ ok: false, refused: linkedDir });
    expect(await checkWritePlan([ws], [path.join(base, "elsewhere.txt")])).to.include({ ok: false });
    if (!fileLinked) this.skip();
    expect(await checkWritePlan([ws], [path.join(ws, ".mcattributes")])).to.include({ ok: false });
  });

  it("allows new nested files, including under a workspace opened through a link", async () => {
    const nested = path.join(ws, "resource_packs", "p", "texts", "en_US.lang");
    expect(await checkWritePlan([ws], [nested])).to.deep.equal({ ok: true });
    const viaLink = path.join(base, "wsLink");
    expect(await checkWritePlan([viaLink], [path.join(viaLink, "texts", "en_US.lang")])).to.deep.equal({ ok: true });
  });
});
