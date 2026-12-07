// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * CliScriptExportTest - Runs the built CLI's `export addon`, `export world`, and `deploy layout` on TypeScript
 * projects, for what only a separate process shows. esbuild-wasm builds the scripts in a child process that shares
 * the CLI's stdout and stderr: it used to print the bundle to stdout, which broke --json and left the pack's scripts/
 * folder empty, and its error log crashed it when stderr was a file. So each run checks that stdout is one JSON
 * document, unpacks what the command wrote, and sends stderr to a file. One run per command; a project whose scripts
 * don't build goes with the others, so each run also checks that it fails with a non-zero exit code and names the
 * problem. ScriptBuildTest covers the build itself in process.
 */

import { assert } from "chai";
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import "../app/Project";
import { ErrorCodes } from "../cli/core/ICommandContext";
import ZipStorage from "../storage/ZipStorage";
import { buildCliEnvironment, NetworkBlocker } from "./CliTranscriptHarness";
import { assertScriptBundle, scriptProjectFiles } from "./ScriptProjectFixture";
import { cliEnv, createTestDataDir, DATA_DIR_ENV } from "./TestDataDir";
import TestPaths from "./TestPaths";

const cliPath = path.join(TestPaths.appRoot, "toolbuild", "jsn", "cli", "index.mjs");
// The import is in test/, a folder that project listings leave out; looking for it mustn't create it.
const BUILD_PROBLEM = "scripts/main.ts:1:8: Couldn't find the script 'scripts/test/missing'";

describe("cliScriptExport", function () {
  this.timeout(30000);

  const blocker = new NetworkBlocker();
  let root: string;
  let projects: string;

  before(async () => {
    await blocker.start();
    root = createTestDataDir("cli-script-export");
    projects = path.join(root, "projects");

    const write = (name: string, files: { [path: string]: string }) => {
      for (const relativePath in files) {
        const filePath = path.join(projects, name, ...relativePath.split("/"));
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, files[relativePath]);
      }
    };

    write("full", scriptProjectFiles("full", 1, { resourcePack: true }));
    write("bponly", scriptProjectFiles("bponly", 2));
    // Without scripts/test/, so the test can check that looking for ./test/missing doesn't create it.
    const broken = scriptProjectFiles("broken", 3, { mainScript: 'import "./test/missing";\n' });
    delete broken["scripts/test/constructor/helper.ts"];
    write("broken", broken);
  });

  after(async () => blocker.stop());

  /** Runs the built CLI; stderr goes to a file, where esbuild-wasm's own error log used to crash it. */
  async function runCli(name: string, args: string[]): Promise<{ exitCode: number | null; doc: any; stderr: string }> {
    const stderrPath = path.join(root, name + ".stderr.txt");
    const stderrFd = fs.openSync(stderrPath, "w");
    const data = path.join(root, "data-" + name);
    let stdout = "";
    let exitCode: number | null;

    try {
      exitCode = await new Promise<number | null>((resolve, reject) => {
        const proc = spawn(process.execPath, [cliPath, ...args], {
          cwd: root,
          env: {
            ...buildCliEnvironment(data, blocker.url, cliEnv({ dataDir: data })),
            [DATA_DIR_ENV]: data,
            NO_COLOR: "1",
          },
          stdio: ["ignore", "pipe", stderrFd],
        });
        // Ends the run before mocha's timeout, which wouldn't stop it.
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          reject(new Error(`mct ${args.join(" ")} didn't finish. stdout:\n${stdout}`));
        }, 25000);
        proc.stdout!.setEncoding("utf8");
        proc.stdout!.on("data", (chunk: string) => (stdout += chunk));
        proc.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        proc.on("close", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    } finally {
      fs.closeSync(stderrFd);
    }

    const stderr = fs.readFileSync(stderrPath, "utf8");

    let doc: any;
    try {
      doc = JSON.parse(stdout);
    } catch (e) {
      assert.fail(`stdout should be one JSON document (${e}). stdout starts with:\n${stdout.slice(0, 500)}\n${stderr}`);
    }
    assert.notMatch(stderr, /\n\s+at /, "nothing crashed");

    return { exitCode, doc, stderr };
  }

  /** The entry script of the behavior pack at packPath in a .mcaddon, .mcpack, or .mcworld. */
  async function readBundle(archivePath: string, packPath: string): Promise<string> {
    const archive = new ZipStorage();
    await archive.loadFromUint8Array(new Uint8Array(fs.readFileSync(archivePath)));
    const scripts = await archive.rootFolder.getFolderFromRelativePath(packPath + "/scripts");
    await scripts?.load(true);
    assert.deepEqual(Object.keys(scripts?.files ?? {}), ["main.js"], `${packPath}/scripts in ${archivePath}`);

    const bundle = scripts!.files["main.js"]!;
    await bundle.loadContent();
    return bundle.content as string;
  }

  /** The record of each of the three projects in a run's envelope, by project name. */
  function byProject(doc: any, command: string, recordSchemaVersion: string) {
    assert.deepInclude(doc, { schemaVersion: "1.0.0", command, projectCount: 3, failed: 1 });
    for (const record of doc.results) {
      assert.deepInclude(record, { schemaVersion: recordSchemaVersion, command });
    }
    return Object.fromEntries(doc.results.map((record: any) => [record.project, record]));
  }

  it("exports .mcaddon and .mcpack files with each project's bundle", async () => {
    const out = path.join(root, "addons");
    const { exitCode, doc } = await runCli("addon", ["export", "addon", "--json", "-i", projects, "-o", out]);

    assert.equal(exitCode, ErrorCodes.VALIDATION_ERROR);
    const records = byProject(doc, "export addon", "2.0.0");
    assert.deepInclude(records.full, { success: true, format: "mcaddon" });
    assert.deepInclude(records.bponly, { success: true, format: "mcpack" });
    assert.equal(records.broken.success, false);
    assert.include(records.broken.error, BUILD_PROBLEM);

    assertScriptBundle(await readBundle(path.join(out, "full.mcaddon"), "/full_bp"));
    assertScriptBundle(await readBundle(path.join(out, "bponly.mcpack"), "/bponly_bp"));
    assert.isFalse(fs.existsSync(path.join(out, "broken.mcpack")));
    assert.isFalse(fs.existsSync(path.join(projects, "broken", "scripts", "test")), "the lookup created no folder");
  });

  it("exports a world with the project's bundle", async () => {
    const out = path.join(root, "worlds");
    const { exitCode, doc } = await runCli("world", ["export", "world", "--json", "-i", projects, "-o", out]);

    assert.equal(exitCode, ErrorCodes.VALIDATION_ERROR);
    const records = byProject(doc, "export world", "2.0.0");
    assert.equal(records.full.success, true);
    assert.include(records.broken.error, BUILD_PROBLEM);

    assertScriptBundle(await readBundle(path.join(out, "full.mcworld"), "/behavior_packs/full"));
  });

  it("deploys each project's bundle and reports the one whose scripts don't build", async () => {
    const out = path.join(root, "layout");
    const { exitCode, doc, stderr } = await runCli("deploy", ["deploy", "layout", "--json", "-i", projects, "-o", out]);

    assert.equal(exitCode, ErrorCodes.INIT_ERROR);
    const records = byProject(doc, "deploy", "1.0.0");
    assert.equal(records.full.success, true);
    assert.include(records.broken.error, BUILD_PROBLEM);
    assert.include(stderr, BUILD_PROBLEM);

    assertScriptBundle(fs.readFileSync(path.join(out, "full_bp", "scripts", "main.js"), "utf8"));
    assert.isFalse(fs.existsSync(path.join(out, "broken_bp")));
  });
});
