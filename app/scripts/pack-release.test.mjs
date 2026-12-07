import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  REQUIRED_FILES,
  findPackProblems,
  findUnaccountedEntries,
  findWebAssetProblems,
  packRelease,
  resolveReleaseTarballDir,
} from "./pack-release.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(scriptsDir, "..", "jsnode", "package.json"), "utf8"));

// What gulp's compileJsnWebBuild writes to toolbuild/jsn-web-assets.json: the files the web build emitted.
const webAssets = ["chunks/30.aaaaaaaa.js", "chunks/vendor-misc.bbbbbbbb.js", "30.web.css", "web.css", "web.js"];

function writeFixture(root, relativePath, contents = "x") {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function withTempDir(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mct-pack-release-"));
  try {
    return callback(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("pack-release", () => {
  it("replaces the release asset with the final build, without source maps or electron/", () => {
    withTempDir((root) => {
      const packageDir = path.join(root, "app", "toolbuild", "jsn");
      writeFixture(
        root,
        "package.json",
        JSON.stringify({
          release: { plugins: [["@semantic-release/npm", { pkgRoot: "./app/toolbuild/jsn", tarballDir: "dist" }]] },
        })
      );
      writeFixture(
        packageDir,
        "package.json",
        JSON.stringify({ name: "fixture", version: "1.0.0", files: manifest.files })
      );
      for (const filePath of REQUIRED_FILES.filter((p) => p !== "package.json")) {
        writeFixture(packageDir, filePath);
      }
      writeFixture(root, "app/toolbuild/jsn-web-assets.json", JSON.stringify(webAssets));
      for (const filePath of [
        ...webAssets.map((name) => `web/${name}`),
        "mc/creator_tools_ingame.mcaddon",
        "cli/index.mjs.map",
        "lib/index.lib.js.map",
        "electron/main.mjs",
        "electron/main.mjs.map",
      ]) {
        writeFixture(packageDir, filePath);
      }
      // What @semantic-release/npm packed before the release build.
      writeFixture(root, "dist/fixture-1.0.0.tgz", "pre-release build");

      // The fixture isn't private, so this also checks the tarball against npm publish --dry-run.
      const { summary, tarballPath } = packRelease({ packageDir, rootDir: root, log: () => {} });

      assert.equal(tarballPath, path.join(root, "dist", "fixture-1.0.0.tgz"));
      assert.equal(
        `sha512-${createHash("sha512").update(fs.readFileSync(tarballPath)).digest("base64")}`,
        summary.integrity
      );
      assert.ok(summary.paths.includes("web/chunks/vendor-misc.bbbbbbbb.js"));
      assert.ok(summary.paths.includes("mc/creator_tools_ingame.mcaddon"));
      assert.deepEqual(
        summary.paths.filter((p) => p.endsWith(".map") || p.startsWith("electron/")),
        []
      );
    });
  });

  it("reports maps, electron/, missing files, and output over budget", () => {
    const paths = ["package.json", "cli/index.mjs", "cli/index.mjs.map", "electron/main.mjs", "data/a.json"];
    const problems = findPackProblems({
      summary: { paths, size: 2, unpackedSize: 2 },
      buildEntries: ["cli", "data", "electron", "package.json"],
      webAssets: [],
      budget: { tarballBytes: 1, unpackedBytes: 1 },
    });

    assert.match(problems[0], /must not ship[\s\S]*cli\/index\.mjs\.map[\s\S]*electron\/main\.mjs/);
    assert.match(problems[1], /missing[\s\S]*cli\/TaskWorker\.mjs[\s\S]*data\/gallery\.json/);
    assert.match(problems[2], /tarball is/);
    assert.match(problems[3], /unpacks to/);
    assert.equal(problems.length, 4);
  });

  it("refuses lifecycle scripts before it runs npm", () => {
    withTempDir((root) => {
      writeFixture(
        root,
        "package.json",
        JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { postpack: "x", postpublish: "y", test: "z" } })
      );
      const runNpm = () => assert.fail("npm must not run");

      assert.throws(
        () => packRelease({ packageDir: root, rootDir: root, runNpm, log: () => {} }),
        /postpack, postpublish\./
      );
    });
  });

  it("finds web files that differ from what the web build emitted", () => {
    const paths = [
      "web/web.js",
      "web/web.css",
      "web/chunks/999.aaaaaaaa.js",
      "web/chunks/777.0f5adbdd.js",
      "web/999.web.css",
      "cli/index.mjs",
    ];

    assert.deepEqual(findWebAssetProblems(paths, [...webAssets, "chunks/30.aaaaaaaa.js.map"]), {
      stale: ["web/chunks/999.aaaaaaaa.js", "web/chunks/777.0f5adbdd.js", "web/999.web.css"],
      missing: ["web/chunks/30.aaaaaaaa.js", "web/chunks/vendor-misc.bbbbbbbb.js", "web/30.web.css"],
    });
  });

  it("flags build output that is neither shipped nor deliberately excluded", () => {
    const entries = ["cli", "electron", "knowledge", ".DS_Store", "mctools-int-0.0.1.tgz"];

    assert.deepEqual(findUnaccountedEntries(entries, ["cli/index.mjs"]), ["knowledge"]);
  });

  it("finds the tarball folder in the semantic-release config and checks it packs this package", () => {
    const repo = path.resolve("/repo");
    const packageDir = path.join(repo, "app", "toolbuild", "jsn");
    const config = (options) => ({
      release: { plugins: ["@semantic-release/commit-analyzer", ["@semantic-release/npm", options]] },
    });

    assert.equal(
      resolveReleaseTarballDir(config({ pkgRoot: "./app/toolbuild/jsn", tarballDir: " dist " }), repo, packageDir),
      path.join(repo, "dist")
    );
    assert.throws(
      () => resolveReleaseTarballDir(config({ pkgRoot: "./app/toolbuild/lib", tarballDir: "dist" }), repo, packageDir),
      /publishes/
    );
    assert.throws(
      () => resolveReleaseTarballDir(config({ pkgRoot: "./app/toolbuild/jsn" }), repo, packageDir),
      /tarballDir/
    );
  });

  it("runs when started through a symlinked or junctioned folder", () => {
    withTempDir((root) => {
      const link = path.join(root, "scripts");
      fs.symlinkSync(scriptsDir, link, "junction");

      const result = spawnSync(process.execPath, [path.join(link, "pack-release.mjs"), "--no-such-option"], {
        encoding: "utf8",
      });

      fs.rmSync(link);

      assert.equal(result.status, 1);
      assert.match(result.stderr, /Unknown argument: --no-such-option/);
    });
  });
});
