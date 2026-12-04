// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "../app/CreatorToolsHost";
import { assert } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  IOutputClaim,
  checkUpgradePaths,
  outputRoot,
  publish,
  releaseOutput,
  runContentUpgrade,
} from "../local/ContentUpgradeRunner";
import { UpgradeInputError, UpgradeWriteError } from "../upgrade/ContentUpgrader";
import { FileSystemUpgradeSource } from "../local/FileSystemUpgradeFiles";

/** Every file under `root`, relative with "/" separators, mapped to its bytes. */
function inventory(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (folder: string, prefix: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(folder, entry.name), relative);
      else files.set(relative, fs.readFileSync(path.join(folder, entry.name)));
    }
  };
  walk(root, "");
  return files;
}

function expectInputError(run: () => unknown, field: string, pattern: RegExp) {
  try {
    run();
  } catch (e) {
    assert.instanceOf(e, UpgradeInputError);
    assert.equal((e as UpgradeInputError).field, field);
    assert.match((e as Error).message, pattern);
    return;
  }
  assert.fail("expected an UpgradeInputError");
}

describe("ContentUpgradeRunner", () => {
  let root: string;

  before(() => {
    // The native real path, as checkUpgradePaths uses: on Windows it also expands 8.3 short names (such as
    // CLOUDT~1 in a CI temp folder), which fs.realpathSync keeps.
    root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "mct-upgrade-runner-"));
    fs.mkdirSync(path.join(root, "input"));
    fs.mkdirSync(path.join(root, "full"));
    fs.writeFileSync(path.join(root, "full", "a.txt"), "x");
    fs.mkdirSync(path.join(root, "empty"));
    fs.writeFileSync(path.join(root, "world.mcworld"), "x");
    fs.writeFileSync(path.join(root, "afile"), "x");
    fs.symlinkSync(path.join(root, "input"), path.join(root, "link"), "junction");
  });

  after(() => fs.rmSync(root, { recursive: true, force: true }));

  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const cases: { name: string; input: string; output?: string; dryRun?: boolean; error?: [string, RegExp] }[] = [
    { name: "accepts a new output folder", input: "input", output: "new/copy" },
    { name: "accepts an empty output folder", input: "input", output: "empty" },
    { name: "needs no output for a dry run", input: "input", dryRun: true },
    { name: "rejects a missing input", input: "missing", dryRun: true, error: ["input", /doesn't exist/] },
    { name: "asks to extract packaged files", input: "world.mcworld", dryRun: true, error: ["input", /Extract it/] },
    { name: "requires an output when applying", input: "input", error: ["output", /Choose an output/] },
    { name: "rejects the input as output", input: "input", output: "input", error: ["output", /outside/] },
    { name: "rejects output inside the input", input: "input", output: "input/out", error: ["output", /outside/] },
    {
      name: "rejects a child named like a parent segment",
      input: "input",
      output: "input/..upgraded",
      error: ["output", /outside/],
    },
    { name: "rejects a link to the input", input: "input", output: "link", error: ["output", /outside/] },
    {
      name: "rejects a missing folder under a link to the input",
      input: "input",
      output: "link/generated/out",
      error: ["output", /outside/],
    },
    {
      name: "rejects output under the input reached through a link",
      input: "link",
      output: "input/out",
      error: ["output", /outside/],
    },
    ...(caseInsensitive
      ? [
          {
            name: "rejects the input in other letter case",
            input: "input",
            output: "INPUT/out",
            error: ["output", /outside/] as [string, RegExp],
          },
        ]
      : []),
    { name: "rejects a non-empty output", input: "input", output: "full", error: ["output", /isn't empty/] },
    {
      name: "rejects an output under a file",
      input: "input",
      output: "afile/sub",
      error: ["output", /through a file/],
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const run = () =>
        checkUpgradePaths(
          path.join(root, c.input),
          c.output ? path.join(root, c.output) : undefined,
          c.dryRun ?? false
        );
      if (c.error) expectInputError(run, c.error[0], c.error[1]);
      else run();
    });
  }

  it("writes a complete byte-for-byte copy, and creates nothing when it refuses", async () => {
    const input = path.join(root, "pack");
    const write = (relative: string, content: string | Uint8Array) => {
      const file = path.join(input, ...relative.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    write(
      "rp/manifest.json",
      JSON.stringify({
        format_version: 2,
        header: { name: "RP", uuid: "rp-uuid", version: [1, 0, 0], min_engine_version: [1, 16, 0] },
        modules: [{ type: "resources", uuid: "m", version: [1, 0, 0] }],
      })
    );
    // Folders, extensions, and bytes that project storage skips or decodes as text.
    write("rp/textures/test/token.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]));
    write("rp/shaders/glsl/x.vertex", "void main() {}\r\n");
    write("rp/metadata/info.json", "{}");
    write("rp/assets/payload.bin", new Uint8Array([0xff, 0x00, 0xfe, 0x80, 0xc3]));
    write("rp/fonts/f.otf", new Uint8Array([0x4f, 0x54, 0x54, 0x4f, 0x9c]));
    write("notes.xyz", "keep me");
    write(".git/HEAD", "ref: refs/heads/main");
    write(".mct/mcp/prefs.json", "{}");
    fs.mkdirSync(path.join(input, "rp", "empty"));
    const before = inventory(input);

    const preview = await runContentUpgrade({
      inputPath: input,
      outputPath: path.join(input, "out"),
      dryRun: true,
      useNetwork: false,
    });
    assert.match(preview.outputProblem!, /outside/);

    // An existing empty output works; the copy is staged next to it and leaves nothing else behind.
    const output = path.join(root, "upgraded-parent", "pack-upgraded");
    fs.mkdirSync(output, { recursive: true });
    const result = await runContentUpgrade({ inputPath: input, outputPath: output, dryRun: false, useNetwork: false });

    assert.deepEqual(inventory(input), before);
    assert.deepEqual(fs.readdirSync(path.dirname(output)), ["pack-upgraded"]);
    assert.isFalse(
      fs.readdirSync(output).some((name) => name.startsWith(".mct-upgrade-partial-")),
      "the staging folder is gone"
    );
    const after = inventory(output);
    assert.isTrue(fs.statSync(path.join(output, ".mct", "mcp")).isDirectory(), "a folder of left-out files stays");
    for (const [relative, bytes] of before) {
      if (relative.startsWith(".git/") || relative === ".mct/mcp/prefs.json")
        assert.isFalse(after.has(relative), relative);
      else if (relative !== "rp/manifest.json") assert.deepEqual(after.get(relative), bytes, relative);
    }
    assert.deepEqual(result.report.changedFiles, ["rp/manifest.json"]);
    assert.isTrue(fs.statSync(path.join(output, "rp", "empty")).isDirectory());
    assert.isTrue(fs.existsSync(result.reportPaths!.markdown));
    assert.isTrue(fs.existsSync(result.reportPaths!.json));

    const refusedOutput = path.join(input, "out");
    await assertRejects(
      runContentUpgrade({ inputPath: input, outputPath: refusedOutput, dryRun: false, useNetwork: false }),
      /outside/
    );
    assert.isFalse(fs.existsSync(refusedOutput));

    // A write failure removes the staging folder and every folder the run created for -o.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const locked = path.join(input, "rp", "locked.bin");
      fs.writeFileSync(locked, "x");
      fs.chmodSync(locked, 0);
      try {
        await assertRejects(
          runContentUpgrade({
            inputPath: input,
            outputPath: path.join(root, "fresh", "deep", "out"),
            dryRun: false,
            useNetwork: false,
          }),
          /permission denied/i,
          UpgradeWriteError
        );
        assert.isFalse(fs.existsSync(path.join(root, "fresh")));
      } finally {
        fs.rmSync(locked, { force: true });
      }
    }

    fs.symlinkSync(path.join(root, "full"), path.join(input, "rp", "linked"), "junction");
    const linkedOutput = path.join(root, "linked-upgraded");
    await assertRejects(
      runContentUpgrade({ inputPath: input, outputPath: linkedOutput, dryRun: false, useNetwork: false }),
      /symbolic links.*rp\/linked/
    );
    assert.isFalse(fs.existsSync(linkedOutput));
  });

  it("checks the output again before creating it, before each write, and before publishing", async () => {
    const input = path.join(root, "input");
    const claimFor = (name: string): [IOutputClaim, () => ReturnType<typeof checkUpgradePaths>] => [
      { input, output: path.join(root, name, "out"), createdFolders: [], published: [] },
      () => checkUpgradePaths(input, path.join(root, name, "out"), false),
    ];

    // A folder above -o became a link into the input while the upgrade planned: nothing is created there.
    fs.symlinkSync(input, path.join(root, "swapped"), "junction");
    assert.throws(() => outputRoot(...claimFor("swapped")), UpgradeInputError, /outside/);
    assert.deepEqual(fs.readdirSync(input), []);

    // The staging folder was replaced between writes: the next write is refused.
    const [restaged, restagedRecheck] = claimFor("restaged");
    const staging = outputRoot(restaged, restagedRecheck);
    fs.renameSync(staging, staging + "-old");
    fs.mkdirSync(staging);
    assert.throws(() => outputRoot(restaged, restagedRecheck), UpgradeInputError, /moved or replaced/);

    // -o was replaced before publishing: publishing refuses, and cleanup leaves the replacement alone.
    const [replaced, recheck] = claimFor("replaced");
    outputRoot(replaced, recheck);
    fs.renameSync(replaced.output, replaced.output + "-old");
    fs.mkdirSync(replaced.output);
    await assertRejects(publish(replaced), /moved or replaced/);
    releaseOutput(replaced);
    assert.isTrue(fs.existsSync(replaced.output), "the replacement stays");
    assert.lengthOf(fs.readdirSync(replaced.output + "-old"), 1, "the moved copy keeps its staging folder");

    // A staging folder that can't be removed is reported.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const [kept, keptRecheck] = claimFor("kept");
      const keptStaging = outputRoot(kept, keptRecheck);
      fs.writeFileSync(path.join(keptStaging, "manifest.json"), "{}");
      fs.chmodSync(keptStaging, 0o555);
      try {
        releaseOutput(kept);
        assert.equal(kept.leftover, keptStaging);
      } finally {
        fs.chmodSync(keptStaging, 0o755);
      }
    }
  });

  it("copies entries that readdir calls links but lstat doesn't, as Windows reports OneDrive files", async () => {
    const input = path.join(root, "onedrive");
    fs.mkdirSync(path.join(input, "bp"), { recursive: true });
    fs.writeFileSync(path.join(input, "bp", "manifest.json"), "{}");
    // Windows' readdir reports every reparse point as a link, so a OneDrive file or folder is neither a file nor a
    // folder to it; lstat reports only real links and junctions as links.
    const realReaddir = fs.promises.readdir;
    fs.promises.readdir = (async (folder: fs.PathLike, options: any) => {
      const entries: fs.Dirent[] = await (realReaddir as any)(folder, options);
      for (const entry of entries) {
        entry.isSymbolicLink = () => true;
        entry.isDirectory = () => false;
        entry.isFile = () => false;
      }
      return entries;
    }) as typeof fs.promises.readdir;
    try {
      assert.deepEqual((await new FileSystemUpgradeSource(input).list()).files, ["bp/manifest.json"]);
    } finally {
      fs.promises.readdir = realReaddir;
    }
  });
});

async function assertRejects(
  promise: Promise<unknown>,
  pattern: RegExp,
  type: typeof UpgradeInputError | typeof UpgradeWriteError = UpgradeInputError
) {
  try {
    await promise;
  } catch (e) {
    assert.instanceOf(e, type);
    assert.match((e as Error).message, pattern);
    return;
  }
  assert.fail("Expected the upgrade to be refused.");
}
