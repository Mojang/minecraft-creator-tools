/**
 * pack-release.mjs — Checks the npm package (toolbuild/jsn) and packs its release tarball.
 *
 * WHY THE RELEASE NEEDS IT
 *   semantic-release (configured in the repository root package.json) attaches a .tgz of toolbuild/jsn
 *   to the GitHub release, and the public release also publishes that folder to npm as
 *   @minecraft/creator-tools. @semantic-release/npm writes the .tgz into its `tarballDir` in its prepare
 *   step, which runs before @semantic-release/exec rebuilds the package with the release version, so
 *   the asset used to come from the pre-release build and didn't match npm. The release build scripts
 *   (`updateversionsandreleasebuild` and `updateversionsandbuild`) clean-build the package and run this
 *   script last, so it packs the final build over that .tgz.
 *
 *   `npm publish <folder>` builds its tarball the way `npm pack` does, and npm packs a folder
 *   reproducibly (npm 10 and 11 give the same bytes). Only a lifecycle script could make them differ, or
 *   touch the tarball afterward, so this script refuses a package that has any (LIFECYCLE_SCRIPTS)
 *   before it runs npm. It checks that the tarball it writes matches the `npm pack --dry-run` it
 *   inspected and, for a package npm can publish (the public one), `npm publish --dry-run --offline`
 *   (run without the CI's OIDC variables, so npm doesn't exchange them for a publish token).
 *
 * WHAT IT CHECKS, using `npm pack --dry-run --json` (which applies the "files" list in
 * jsnode/package.json)
 *   - No source maps and no electron/. The Electron app packages electron/ (its main process) from
 *     toolbuild/jsn itself, and nothing the package runs loads it. The CLI doesn't enable source
 *     maps; its bundles aren't minified, so stack traces already name the function, and the
 *     `// src/...` comment above each module in the bundle gives its source file.
 *   - The files that consumers load are there (REQUIRED_FILES).
 *   - Every top-level folder of the build is either shipped or listed in EXCLUDED_TOP_LEVEL, so a new
 *     runtime folder can't be left out of the "files" allowlist by accident.
 *   - web/ holds exactly the files the web build emitted, which gulp's compileJsnWebBuild lists in
 *     toolbuild/jsn-web-assets.json. An incremental build leaves files from earlier builds behind.
 *   - The tarball and unpacked sizes stay within SIZE_BUDGET.
 *
 * USAGE (from app/, after `npm run jsnbuild`)
 *   npm run packrelease                    pack into the root release config's tarballDir
 *   npm run packrelease -- --dest <dir>    pack into <dir>
 *   npm run packrelease -- --check         check only; write nothing
 *
 * Tests: scripts/pack-release.test.mjs (`npm run test-pack-release`).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const PACKAGE_DIR = path.join(appRoot, "toolbuild", "jsn");
export const REPO_ROOT = path.resolve(appRoot, "..");

// Top-level build output that is deliberately not published.
export const EXCLUDED_TOP_LEVEL = new Set(["electron"]);

export const REQUIRED_FILES = [
  "package.json",
  "cli/index.mjs",
  "cli/TaskWorker.mjs",
  "cli/StructureSandboxWorker.mjs",
  "lib/index.lib.js",
  "web/web.js",
  "web/web.css",
  "dist/vs/loader.js",
  "data/gallery.json",
  "data/mccat.json",
  "res/latest/van/preview/metadata/index.json",
  "skills/creator-tools-cli/SKILL.md",
];

// Scripts that npm runs around `npm version`, `npm pack`, or `npm publish`, all of which the release
// runs in this folder. Any of them could change the files or the tarball after this script checks them.
export const LIFECYCLE_SCRIPTS = [
  "preversion",
  "version",
  "postversion",
  "prepublish",
  "prepublishOnly",
  "prepack",
  "prepare",
  "postpack",
  "publish",
  "postpublish",
];

// About 15% above the package as of 0.23.0 (32.8 MB packed, 121.1 MB unpacked, down from 45.1 MB and
// 187.1 MB with source maps and electron/). Raise it deliberately, with the reason in the PR, when
// the package needs to grow.
export const SIZE_BUDGET = { tarballBytes: 38_000_000, unpackedBytes: 140_000_000 };

export function findForbiddenFiles(packedPaths) {
  return packedPaths.filter((filePath) => filePath.endsWith(".map") || filePath.startsWith("electron/"));
}

export function findMissingFiles(packedPaths) {
  const packed = new Set(packedPaths);
  return REQUIRED_FILES.filter((filePath) => !packed.has(filePath));
}

/** Top-level build entries that are neither shipped nor deliberately excluded. */
export function findUnaccountedEntries(buildEntries, packedPaths) {
  const shippedTopLevel = new Set(packedPaths.map((filePath) => filePath.split("/")[0]));
  return buildEntries.filter(
    (entry) =>
      !entry.startsWith(".") && !entry.endsWith(".tgz") && !shippedTopLevel.has(entry) && !EXCLUDED_TOP_LEVEL.has(entry)
  );
}

/**
 * Compares the packed web/ files with the ones the web build emitted. `stale` lists packed files the
 * build didn't emit; `missing` lists emitted files that aren't packed.
 */
export function findWebAssetProblems(packedPaths, emittedAssets) {
  const expected = new Set(emittedAssets.filter((name) => !name.endsWith(".map")).map((name) => `web/${name}`));
  const packedWeb = packedPaths.filter((filePath) => filePath.startsWith("web/"));
  const packed = new Set(packedWeb);
  return {
    stale: packedWeb.filter((filePath) => !expected.has(filePath)),
    missing: [...expected].filter((filePath) => !packed.has(filePath)),
  };
}

export function findLifecycleScripts(manifest) {
  return LIFECYCLE_SCRIPTS.filter((name) => manifest.scripts?.[name] !== undefined);
}

export function findOverBudget(summary, budget = SIZE_BUDGET) {
  const problems = [];
  if (summary.size > budget.tarballBytes) {
    problems.push(`The tarball is ${formatBytes(summary.size)}, over the ${formatBytes(budget.tarballBytes)} budget.`);
  }
  if (summary.unpackedSize > budget.unpackedBytes) {
    problems.push(
      `The package unpacks to ${formatBytes(summary.unpackedSize)}, over the ${formatBytes(budget.unpackedBytes)} budget.`
    );
  }
  return problems;
}

export function findPackProblems({ summary, buildEntries, webAssets, budget = SIZE_BUDGET }) {
  const problems = [];
  const describe = (heading, paths) => {
    if (paths.length > 0) {
      problems.push(`${heading}:\n${paths.map((p) => `  ${p}`).join("\n")}`);
    }
  };

  describe("Files that must not ship (source maps, electron/)", findForbiddenFiles(summary.paths));
  describe("Required files that are missing", findMissingFiles(summary.paths));
  describe(
    'Build output that is neither in the "files" list of jsnode/package.json nor in EXCLUDED_TOP_LEVEL',
    findUnaccountedEntries(buildEntries, summary.paths)
  );

  if (webAssets === undefined) {
    problems.push("There's no list of the web build's files. Build the package with npm run jsnbuild.");
  } else {
    const web = findWebAssetProblems(summary.paths, webAssets);
    describe("Web files the web build didn't emit (clean the build with npm run jsnfullbuild)", web.stale);
    describe("Web files the web build emitted that the package lacks", web.missing);
  }
  problems.push(...findOverBudget(summary, budget));
  return problems;
}

/**
 * The folder where @semantic-release/npm writes the tarball that the GitHub release attaches, from
 * the release config in the root package.json.
 */
export function resolveReleaseTarballDir(rootManifest, rootDir, packageDir) {
  const plugins = rootManifest.release?.plugins ?? [];
  const npmPlugin = plugins
    .map((plugin) => (Array.isArray(plugin) ? plugin : [plugin, {}]))
    .find(([name]) => name === "@semantic-release/npm");

  if (!npmPlugin) {
    throw new Error("The root package.json has no @semantic-release/npm release plugin. Pass --dest <dir>.");
  }

  const options = npmPlugin[1] ?? {};
  // @semantic-release/npm trims tarballDir, so this does too.
  const tarballDir = typeof options.tarballDir === "string" ? options.tarballDir.trim() : "";
  if (!tarballDir) {
    throw new Error("@semantic-release/npm has no tarballDir, so the release attaches no tarball. Pass --dest <dir>.");
  }

  const pkgRoot = path.resolve(rootDir, options.pkgRoot ?? ".");
  if (path.relative(pkgRoot, packageDir) !== "") {
    throw new Error(`@semantic-release/npm publishes ${pkgRoot}, not ${packageDir}.`);
  }

  return path.resolve(rootDir, tarballDir);
}

export function readPackSummary(stdout) {
  const [result] = JSON.parse(stdout);
  return {
    filename: result.filename,
    size: result.size,
    unpackedSize: result.unpackedSize,
    entryCount: result.entryCount,
    integrity: result.integrity,
    paths: result.files.map((file) => file.path),
  };
}

export function webAssetsPath(packageDir) {
  return path.join(path.dirname(packageDir), "jsn-web-assets.json");
}

export function inspectPackage(packageDir, runNpm = runNpmCommand) {
  const summary = readPackSummary(runNpm(["pack", "--dry-run", "--json", "--ignore-scripts"], packageDir));
  const assetsPath = webAssetsPath(packageDir);
  const problems = findPackProblems({
    summary,
    buildEntries: fs.readdirSync(packageDir),
    webAssets: fs.existsSync(assetsPath) ? JSON.parse(fs.readFileSync(assetsPath, "utf8")) : undefined,
  });
  return { summary, problems };
}

/** The integrity `npm publish --dry-run --json` reports: npm 10 prints the result, npm 11 keys it by name. */
export function readPublishIntegrity(stdout) {
  const result = JSON.parse(stdout);
  return result.integrity ?? Object.values(result)[0]?.integrity;
}

/**
 * Checks the package and, unless `check` is set, packs it into `dest` or, by default, into the
 * tarballDir of the release config in `rootDir`/package.json. Throws when anything is wrong.
 */
export function packRelease({ packageDir, rootDir, dest, check = false, runNpm = runNpmCommand, log = console.log }) {
  const manifestPath = path.join(packageDir, "package.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`${packageDir} has no package.json. Build it first with npm run jsnbuild.`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const lifecycleScripts = findLifecycleScripts(manifest);
  if (lifecycleScripts.length > 0) {
    throw new Error(
      `The package has lifecycle scripts that could change what npm publishes after this check: ${lifecycleScripts.join(", ")}.`
    );
  }

  const { summary, problems } = inspectPackage(packageDir, runNpm);
  log(
    `${summary.filename}: ${formatBytes(summary.size)} packed, ${formatBytes(summary.unpackedSize)} unpacked, ` +
      `${summary.entryCount} files.`
  );
  if (problems.length > 0) {
    throw new Error(`The npm package isn't ready to release:\n${problems.join("\n")}`);
  }
  if (check) {
    return { summary };
  }

  const releaseDest = dest === undefined;
  const destDir =
    dest ??
    resolveReleaseTarballDir(
      JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")),
      rootDir,
      packageDir
    );
  fs.mkdirSync(destDir, { recursive: true });

  const packed = readPackSummary(
    runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", destDir], packageDir)
  );
  const tarballPath = path.join(destDir, packed.filename);
  const fileIntegrity = `sha512-${hashFile(tarballPath, "sha512", "base64")}`;

  if (fileIntegrity !== packed.integrity) {
    throw new Error(`${tarballPath} doesn't match the integrity npm reported (${packed.integrity}).`);
  }
  if (packed.integrity !== summary.integrity) {
    throw new Error(
      "Packing the folder twice gave different bytes, so the tarball might not match what npm publishes."
    );
  }
  // npm refuses to publish a private package (the internal build), even as a dry run.
  if (manifest.private !== true) {
    const publishArgs = [
      "publish",
      "--dry-run",
      "--offline",
      "--ignore-scripts",
      "--json",
      "--tag",
      "packrelease-check",
    ];
    if (readPublishIntegrity(runNpm(publishArgs, packageDir, withoutIdToken(process.env))) !== packed.integrity) {
      throw new Error(`npm publish --dry-run would upload different bytes than ${tarballPath}.`);
    }
  }

  const otherTarballs = fs.readdirSync(destDir).filter((name) => name.endsWith(".tgz") && name !== packed.filename);
  if (releaseDest && otherTarballs.length > 0) {
    throw new Error(`The release would also attach these tarballs from ${destDir}:\n  ${otherTarballs.join("\n  ")}`);
  }

  log(`Packed ${tarballPath}`);
  log(`  sha256 ${hashFile(tarballPath, "sha256", "hex")}`);
  log(`  ${packed.integrity}`);
  return { summary, tarballPath };
}

/**
 * The npm that started this script (npm_execpath), so the release packs with the same npm as
 * semantic-release; otherwise the npm that ships with this Node. Running npm-cli.js with Node avoids
 * the Windows shell, which would split paths that contain spaces.
 */
function findNpmCli() {
  const nodeDir = path.dirname(process.execPath);
  return [
    process.env.npm_execpath,
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((candidate) => candidate && path.basename(candidate) === "npm-cli.js" && fs.existsSync(candidate));
}

/**
 * npm 11 tries trusted publishing whenever a CI provides an OIDC token, even for `publish --dry-run
 * --offline`, and fetches the token over the network. Without these variables it skips that.
 */
function withoutIdToken(env) {
  const result = { ...env };
  for (const name of ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "NPM_ID_TOKEN"]) {
    delete result[name];
  }
  return result;
}

function runNpmCommand(args, cwd, env = process.env) {
  const npmCli = findNpmCli();
  if (!npmCli) {
    throw new Error("Couldn't find npm-cli.js. Run this script through npm: npm run packrelease.");
  }

  const result = spawnSync(process.execPath, [npmCli, ...args], {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
  });
  if (result.error) {
    throw new Error(`Could not run npm ${args.join(" ")}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(" ")} failed with exit code ${result.status}:\n${result.stderr}`);
  }
  return result.stdout;
}

function formatBytes(bytes) {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function hashFile(filePath, algorithm, encoding) {
  return createHash(algorithm).update(fs.readFileSync(filePath)).digest(encoding);
}

function parseArgs(argv) {
  const options = { check: false, dest: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--check") {
      options.check = true;
    } else if (argv[i] === "--dest" && argv[i + 1]) {
      options.dest = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${argv[i]}\nUsage: pack-release.mjs [--check | --dest <dir>]`);
    }
  }
  return options;
}

// Node runs the main module from its real path, so compare real paths: a symlinked or junctioned
// checkout must still run, or the release would keep the stale tarball without an error.
function isMainModule() {
  try {
    return (
      process.argv[1] !== undefined &&
      fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    packRelease({ packageDir: PACKAGE_DIR, rootDir: REPO_ROOT, ...parseArgs(process.argv.slice(2)) });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
