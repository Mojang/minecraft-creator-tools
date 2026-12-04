// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Checks the debug-addon skill's validate-summary.mjs, a standalone script agents run to decide
 * whether an add-on is clean. It's tested as a process because its verdict is its exit code and
 * RESULT line. A stand-in for the CLI (through the script's MCT_CLI override) returns a fixed report,
 * so no real validation runs.
 */

import { expect } from "chai";
import "mocha";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import "./TestDataDir";
import TestPaths from "./TestPaths";

const SCRIPT = path.join(
  TestPaths.repoRoot,
  "plugins",
  "minecraft",
  "skills",
  "debug-addon",
  "scripts",
  "validate-summary.mjs"
);

const FAKE_CLI = `
const fs = require("fs");
process.stdout.write(fs.readFileSync(process.env.FAKE_REPORT, "utf8"));
process.exit(Number(process.env.FAKE_EXIT));
`;

// Custom particles that use the vanilla atlas get this warning, since vanilla textures aren't in the project.
const VANILLA_PARTICLE_ATLAS = {
  type: "warning",
  message: "Link to texture is not found in this pack",
  data: "/resource_packs/demo/particles/mote.json to `textures/particle/particles`",
  path: "/resource_packs/demo/particles/mote.json",
  generatorId: "UNLINK",
};

const ICON_SIZE_ERROR = {
  type: "error",
  message: "pack_icon must be square with size 2, 4, 8, 16, 32, 64, 128, or 256. Found [20 x 10] on pack_icon.png",
  generatorId: "CPACKICON",
};

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

describe("validate-summary.mjs", () => {
  let root: string;
  let project: string;

  before(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mct-validate-summary-"));
    // A space in the stand-in's path checks that MCT_CLI keeps the path as one argument.
    fs.mkdirSync(path.join(root, "fake cli"));
    fs.writeFileSync(path.join(root, "fake cli", "fake-cli.cjs"), FAKE_CLI);
    project = path.join(root, "addon");

    // A manifest the CLI would flag, with object-valued modules and dependencies, must not crash the
    // script's own manifest checks.
    writeJson(path.join(project, "behavior_packs", "broken", "manifest.json"), {
      format_version: 2,
      header: { name: "broken", uuid: "aaaaaaaa-0000-4000-8000-000000000001", version: [1, 0, 0] },
      modules: { type: "data" },
      dependencies: { uuid: "x" },
    });
    // An older add-on declaring @minecraft/server by UUID, plus a dependency on a pack that isn't here.
    writeJson(path.join(project, "behavior_packs", "scripted", "manifest.json"), {
      format_version: 2,
      header: { name: "scripted", uuid: "aaaaaaaa-0000-4000-8000-000000000002", version: [1, 0, 0] },
      modules: [{ type: "data", uuid: "aaaaaaaa-0000-4000-8000-000000000003", version: [1, 0, 0] }],
      dependencies: [
        { uuid: "b26a4d4c-afdf-4690-88f8-931846312678", version: [0, 1, 0] },
        { uuid: "aaaaaaaa-0000-4000-8000-0000000000ff", version: [1, 0, 0] },
      ],
    });
    // A leftover copy under .mct/ is Creator Tools' scratch space, not a pack.
    writeJson(path.join(project, ".mct", "scratch", "gen", "behavior_packs", "scripted", "manifest.json"), {
      format_version: 2,
      header: { name: "copy", uuid: "aaaaaaaa-0000-4000-8000-000000000002", version: [1, 0, 0] },
      modules: [],
    });
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function run(report: object, exitCode: number, args: string[] = []) {
    const reportFile = path.join(root, `report-${exitCode}.json`);
    writeJson(reportFile, report);
    return spawnSync(process.execPath, [SCRIPT, project, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        MCT_CLI: JSON.stringify([process.execPath, path.join(root, "fake cli", "fake-cli.cjs")]),
        FAKE_REPORT: reportFile,
        FAKE_EXIT: String(exitCode),
      },
    });
  }

  it("doesn't report a partial run as clean when the CLI exits with 5", () => {
    // One project's processing error sets exit code 5, and a second project that failed outright
    // is simply missing from the JSON, with nothing on stderr in JSON mode.
    const processingError = { type: "internalProcessingError", message: "Check failed", generatorId: "JSON" };
    const result = run(
      {
        schemaVersion: "1.0.0",
        command: "validate",
        projects: [{ name: "addon", items: [processingError] }],
        errors: 1,
        warnings: 0,
      },
      5
    );

    expect(result.status, result.stderr).to.equal(2);
    expect(result.stdout).to.match(/RESULT: INCOMPLETE - /);
  });

  it("sorts icon, vanilla texture, and pack dependency findings into the right sections", () => {
    const result = run(
      {
        schemaVersion: "1.0.0",
        command: "validate",
        projects: [{ name: "addon", items: [ICON_SIZE_ERROR, VANILLA_PARTICLE_ATLAS] }],
      },
      3
    );

    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.include("[CPACKICON104] pack_icon must be square");
    expect(result.stdout).to.include("the CLI reports this as an error");
    expect(result.stdout).to.match(
      /RESULT: .*The Creator Tools CLI counts 1 of the Marketplace-related findings as errors/
    );
    expect(result.stdout).not.to.include("RESULT: CLEAN");

    const packDeps = result.stdout.split("\n").filter((line) => line.includes("[PACKDEP]"));
    expect(packDeps, "only the dependency on a missing pack").to.have.length(1);
    expect(result.stdout).to.include("aaaaaaaa-0000-4000-8000-0000000000ff");
    expect(result.stdout).not.to.include("b26a4d4c-afdf-4690-88f8-931846312678");
    expect(result.stdout, "the .mct/ copy isn't a second pack").not.to.include("[PACKUUID]");

    const vanillaSection = result.stdout.split("\nVANILLA REFERENCES")[1]?.split("\n\n")[0] ?? "";
    expect(vanillaSection, "the vanilla particle atlas is a vanilla reference").to.include(
      "textures/particle/particles"
    );
    expect(result.stdout).to.match(/: 0 error\(s\), 1 warning\(s\), 1 vanilla reference/);
  });

  it("keeps Marketplace findings as errors in a marketplace run", () => {
    const result = run(
      { schemaVersion: "1.0.0", command: "validate", projects: [{ name: "addon", items: [ICON_SIZE_ERROR] }] },
      3,
      ["--suite", "marketplace"]
    );

    expect(result.status, result.stderr).to.equal(1);
    expect(result.stdout).to.match(/: 1 error\(s\)/);
    expect(result.stdout).not.to.include("Marketplace-related findings as errors");
  });
});
