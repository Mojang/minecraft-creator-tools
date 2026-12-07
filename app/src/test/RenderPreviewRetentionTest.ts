// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * renderProjectContent's saved previews on disk: after a save, <project>/.mct/previews keeps only the newest
 * MAX_SAVED_PREVIEWS of the tool's own previews; links, other files, locked files, and a folder replaced while
 * cleaning up are left alone; a failed save removes nothing; and `save: false` writes and removes nothing.
 * The ordering rules are unit tested in PreviewRetention.spec.ts.
 */

import { expect } from "chai";
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import MinecraftMcpServer from "../local/MinecraftMcpServer";
import { folderIdentity, isRenderPreviewName, MAX_SAVED_PREVIEWS, prunePreviewImages } from "../local/PreviewRetention";
import TestPaths, { ITestEnvironment } from "./TestPaths";

/** A name in the format renderProjectContent saves, `index` milliseconds after a fixed time. */
function previewName(index: number): string {
  return `render-item-ruby-${1700000000000 + index}-${index.toString(16).padStart(8, "0")}.png`;
}

function writeFile(root: string, relativePath: string, content: string | object | Buffer) {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(
    fullPath,
    typeof content === "object" && !Buffer.isBuffer(content) ? JSON.stringify(content) : content
  );
}

describe("renderProjectContent saved previews", () => {
  let env: ITestEnvironment;
  let server: any;
  let scratch: string;
  const checkPath = (target: string, kind: "file" | "folder") => {
    const check = server._validateMcpPath(target, kind);
    if (!check.valid) {
      throw new Error(check.error);
    }
  };

  before(async () => {
    env = await TestPaths.createTestEnvironment();
    server = new MinecraftMcpServer();
    server._creatorTools = env.creatorTools;
    fs.mkdirSync(path.join(TestPaths.appRoot, "debugoutput"), { recursive: true });
    // The tool refuses paths through a link, such as macOS's /var -> /private/var.
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(TestPaths.appRoot, "debugoutput", "render-previews-")));
  });

  after(() => {
    if (scratch) {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("removes old previews only from the folder it checked, never through a link, and reports a locked one", () => {
    const folder = path.join(scratch, "prune");
    const outside = path.join(scratch, "prune-outside");
    fs.mkdirSync(folder);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "inner.png"), "png");
    const previews = [0, 1, 2].map(previewName);
    for (const name of [...previews, "render-final.png"]) {
      fs.writeFileSync(path.join(folder, name), "png");
    }
    // A junction on Windows, which doesn't need administrator rights.
    fs.symlinkSync(outside, path.join(folder, previewName(9)), "junction");
    // A file another app has open can't be removed on Windows.
    const unlink = (target: string) => {
      if (path.basename(target) === previews[0]) {
        throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
      }
      fs.unlinkSync(target);
    };

    expect(prunePreviewImages(folder, 1, checkPath, { unlink })).to.deep.equal({
      removed: 1,
      failed: 1,
      incomplete: true,
    });
    expect(fs.readdirSync(folder).sort()).to.deep.equal(
      [previews[0], previews[2], previewName(9), "render-final.png"].sort()
    );
    expect(fs.readdirSync(outside)).to.deep.equal(["inner.png"]);

    const replaced = path.join(scratch, "replaced");
    fs.mkdirSync(replaced);
    previews.forEach((name) => fs.writeFileSync(path.join(replaced, name), "png"));
    let folderChecks = 0;
    // The folder is checked once before it's read, then again before each removal: swap it before the first one.
    const removed = prunePreviewImages(replaced, 0, (target, kind) => {
      if (kind === "folder" && ++folderChecks === 2) {
        fs.renameSync(replaced, `${replaced}-moved`);
        fs.mkdirSync(replaced);
        previews.forEach((name) => fs.writeFileSync(path.join(replaced, name), "png"));
      }
    });
    expect(removed).to.deep.equal({ removed: 0, failed: 0, incomplete: true });
    expect(fs.readdirSync(replaced).sort()).to.deep.equal([...previews].sort());
    expect(fs.readdirSync(`${replaced}-moved`).sort()).to.deep.equal([...previews].sort());
  });

  it("keeps the newest previews counting the one it saves, and removes nothing without a save", async () => {
    const project = path.join(scratch, "project");
    const icon = new PNG({ width: 16, height: 16 });
    icon.data.fill(200);
    writeFile(project, "behavior_packs/bp/items/ruby.json", {
      format_version: "1.21.40",
      "minecraft:item": { description: { identifier: "demo:ruby" }, components: { "minecraft:icon": "ruby" } },
    });
    writeFile(project, "resource_packs/rp/textures/item_texture.json", {
      resource_pack_name: "rp",
      texture_data: { ruby: { textures: "textures/items/ruby" } },
    });
    writeFile(project, "resource_packs/rp/textures/items/ruby.png", PNG.sync.write(icon));
    const previewFolder = path.join(project, ".mct", "previews");
    const old = Array.from({ length: MAX_SAVED_PREVIEWS + 2 }, (_, i) => previewName(i));
    const others = ["designmodel-ruby-1700000000000-00000000.png", "designstructure-ruby-1700000000000-00000000.png"];
    [...old, ...others].forEach((name) => writeFile(previewFolder, name, "png"));
    const before = fs.readdirSync(previewFolder).sort();
    const request = { projectPath: project, contentType: "item", name: "ruby" };

    const notSaved = await server._renderProjectContentOp({ ...request, save: false });

    expect(notSaved.content[0]).to.include({ type: "image" });
    expect(notSaved.content[1].text).to.contain("Not saved, because save is false.");
    expect(notSaved.structuredContent.previewImagePath).to.equal(undefined);
    expect(fs.readdirSync(previewFolder).sort()).to.deep.equal(before);

    const createImageFile = MinecraftMcpServer.createImageFile;
    MinecraftMcpServer.createImageFile = () => {
      throw new Error("disk full");
    };
    let failed: any;
    try {
      failed = await server._renderProjectContentOp(request);
    } finally {
      MinecraftMcpServer.createImageFile = createImageFile;
    }

    expect(failed.structuredContent.notes.join()).to.contain("Couldn't save a copy under .mct/previews: disk full");
    expect(fs.readdirSync(previewFolder).sort()).to.deep.equal(before);

    // The oldest was returned by a recent call, through another spelling of the folder where the file system
    // ignores case (the same folder by identity), else through the same spelling.
    const alias = path.join(project, ".MCT", "Previews");
    const spelling = folderIdentity(alias) === folderIdentity(previewFolder) ? alias : previewFolder;
    server._rememberPreview(path.join(spelling, old[0]));
    const saved = await server._renderProjectContentOp(request);

    const savedName = path.basename(saved.structuredContent.previewImagePath);
    const remaining = fs.readdirSync(previewFolder);
    expect(isRenderPreviewName(savedName)).to.equal(true);
    expect(remaining.filter(isRenderPreviewName).sort()).to.deep.equal([old[0], ...old.slice(4), savedName].sort());
    expect(remaining).to.include.members(others);
    expect(saved.structuredContent.notes).to.include("Removed 3 older previews from .mct/previews.");
  });

  it("doesn't claim a full-size copy when it scales down an image it didn't save", () => {
    const noise = new PNG({ width: 800, height: 800 });
    randomBytes(noise.data.length).copy(noise.data);

    const result = server._renderProjectContentResult(
      { projectPath: scratch, presentation: { view: "three-quarter", allViews: false }, size: 800, save: false },
      { kind: "model", contentType: "model", label: "noise", sources: [], notes: [] },
      PNG.sync.write(noise)
    );

    expect(result.structuredContent.notes).to.deep.equal([
      "The returned image was scaled down to fit in the response, and no full-size copy was saved.",
    ]);
  });
});
