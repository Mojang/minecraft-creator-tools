// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import { spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo, Socket } from "net";
import * as path from "path";
import TestPaths from "./TestPaths";
import { cliEnv, setEnvironmentVariable } from "./TestDataDir";
import { copyFixture, diffTrees, snapshotTree, STRIPPED_ENV_VARS } from "./CliTranscriptHarness";
import Database from "../minecraft/Database";
import { METADATA_REQUEST_TIMEOUT_MS } from "../core/MetadataRequest";

/**
 * Guarantee: when a metadata lookup fails, the CLI still completes in one process, on the thread
 * that does the lookup, with clean output. A lookup that never settles must not end the process
 * early or keep it running, and a hostile name in a lookup failure must not reach the terminal raw.
 *
 * Each scenario starts the built CLI once, through a loopback proxy that drops or refuses its
 * CONNECT, and checks the run in several `it`s. Together they cover a lookup the timer has to end on
 * the main thread (fix, info) and in a validation worker, no lookup at all, and a refused lookup
 * whose report has to be escaped in JSON and human output. A dropped CONNECT waits for the lookup's bound, so
 * those runs set MCT_TEST_METADATA_TIMEOUT_MS to shorten it. The timing rules are unit tested in
 * MetadataRequest.spec.ts, what Database does with each response in DatabaseMetadata.spec.ts, and
 * natural exit after every network outcome in MetadataRequestTest.ts.
 */

const CHILD_LIMIT_MS = METADATA_REQUEST_TIMEOUT_MS + 10000;
// Long enough that the CONNECT reaches the proxy before the bound expires, even on a loaded runner.
const SHORT_TIMEOUT_MS = 1000;
const CLI = path.join(TestPaths.appRoot, "toolbuild/jsn/cli/index.mjs");
const TRACE = path.join(TestPaths.appRoot, "src/test/fixtures/metadataConnectionTrace.cjs");
const MANIFEST = "behavior_packs/StarterTestsTutorial/manifest.json";
const UNSAFE_MODULE_NAME = "bad\u001b[2J\r\u0085\u009b31m\u0000name";
const ESCAPED_UNSAFE_MODULE_NAME = "bad\\u001b[2J\\u000d\\u0085\\u009b31m\\u0000name";
const VERSION_FALLBACK = "Using bundled retail Minecraft version";

interface IScenario {
  command: "fix" | "info" | "validate";
  /** What the proxy does with each CONNECT. */
  connect: "drop" | "refuse";
  json: boolean;
  /** Pins the Minecraft version, so the CLI doesn't look it up. */
  pinVersion?: boolean;
  /** Adds a script module dependency, so the CLI looks it up in the npm registry. */
  moduleName?: string;
}

interface ICliRun {
  code: number | null;
  timedOut: boolean;
  duration: number;
  /** CONNECT targets the proxy received. */
  requests: string[];
  /** The thread each outbound connection came from. */
  origins: { isMainThread: boolean }[];
  stdout: string;
  stderr: string;
  openSockets: number;
  changes: ReturnType<typeof diffTrees>;
  manifest: { header: { min_engine_version: number[] } };
  evidence: string;
}

async function runCli(scenario: IScenario): Promise<ICliRun> {
  const resultsRoot = path.join(TestPaths.testRoot, "results");
  fs.mkdirSync(resultsRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(resultsRoot, "metadata-"));
  const sockets = new Set<Socket>();
  const requests: string[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(503).end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("connect", (req, socket) => {
    requests.push(req.url || "");
    socket.on("end", () => socket.end());
    socket.resume();
    if (scenario.connect === "drop") socket.destroy();
    else socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const project = path.join(root, "project");
    copyFixture(TestPaths.sampleContentPath("simple"), project);
    const manifestPath = path.join(project, MANIFEST);
    if (scenario.moduleName) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.dependencies = [{ module_name: scenario.moduleName, version: "2.0.0" }];
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    }
    const before = snapshotTree(project);
    const home = path.join(root, "home");
    fs.mkdirSync(home);
    const trace = path.join(root, "connections.jsonl");
    const env = cliEnv({ dataDir: path.join(root, "data") });
    for (const name of STRIPPED_ENV_VARS) {
      if (name !== "MCTOOLS_DATA_DIR") {
        setEnvironmentVariable(env, name, undefined);
      }
    }
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      setEnvironmentVariable(env, name, `http://127.0.0.1:${port}`);
    }
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      MCT_TEST_PROXY_PORT: String(port),
      MCT_TEST_CONNECTION_TRACE: trace,
    });
    if (scenario.connect === "drop") env.MCT_TEST_METADATA_TIMEOUT_MS = String(SHORT_TIMEOUT_MS);
    if (scenario.pinVersion) env.MCT_TEST_PINNED_MC_VERSION = "1.26.20";
    if (scenario.moduleName) env.NO_COLOR = "1";

    const args: string[] = [scenario.command];
    if (scenario.command === "fix") args.push("setnewestminengineversion");
    args.push("-i", project, "--offline");
    if (scenario.json) args.push("--json");
    if (scenario.command === "validate") args.push("--threads", "1", "--force", "--ot", "noreports");

    const start = Date.now();
    const child = spawn(process.execPath, ["--unhandled-rejections=strict", "--require", TRACE, CLI, ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, CHILD_LIMIT_MS);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    }).finally(() => clearTimeout(timer));
    const duration = Date.now() - start;
    const origins = fs.existsSync(trace)
      ? fs
          .readFileSync(trace, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
    return {
      code,
      timedOut,
      duration,
      requests,
      origins,
      stdout,
      stderr,
      // The peer must observe closure; MetadataRequestTest separately rules out leaked handles.
      openSockets: sockets.size,
      changes: diffTrees(before, snapshotTree(project)),
      manifest: JSON.parse(fs.readFileSync(manifestPath, "utf8")),
      evidence: JSON.stringify({ code, timedOut, duration, requests, origins, stdout: stdout.slice(0, 2000), stderr }),
    };
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function assertCompleted(run: ICliRun, code: number) {
  assert.isFalse(run.timedOut, run.evidence);
  assert.strictEqual(run.code, code, run.evidence);
  assert.notInclude(run.stderr, "MaxListenersExceededWarning", run.evidence);
  assert.notInclude(run.stderr, "Unhandled", run.evidence);
  assert.isBelow(run.duration, METADATA_REQUEST_TIMEOUT_MS, run.evidence);
}

function assertConnections(run: ICliRun, target: string, fromMainThread: boolean) {
  assert.deepEqual(run.requests, [target], run.evidence);
  assert.isNotEmpty(run.origins, run.evidence);
  assert.isTrue(
    run.origins.every((origin) => origin.isMainThread === fromMainThread),
    run.evidence
  );
  assert.strictEqual(run.openSockets, 0, run.evidence);
}

/** Checks the validate --json document for the simple sample. */
function assertValidateResult(run: ICliRun, errors: number) {
  const result = JSON.parse(run.stdout);
  assert.strictEqual(result.schemaVersion, "1.0.0", run.evidence);
  assert.strictEqual(result.command, "validate", run.evidence);
  assert.lengthOf(result.projects, 1, run.evidence);
  assert.isTrue(
    result.projects[0].items.some((item: { generatorId: string }) => item.generatorId === "MINENGINEVER"),
    run.evidence
  );
  assert.strictEqual(result.errors, errors, run.evidence);
  assert.strictEqual(result.recommendations, 1, run.evidence);
  assert.deepEqual(run.changes, [], run.evidence);
  return result;
}

/** Checks that stderr holds the registry warning, whole and escaped, inside its trusted log prefix. */
function assertRegistryWarning(run: ICliRun, onlyOutput: boolean) {
  const diagnostic =
    `Could not load registry for '${ESCAPED_UNSAFE_MODULE_NAME}': Request failed with status code 503 ` +
    "Latest script package checks are unavailable; existing dependencies are unchanged.";
  // eslint-disable-next-line no-control-regex
  const prefix = /^(\x1b\[33m)?\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] \[WARN +\] /m.exec(run.stderr);
  assert.isNotNull(prefix, run.evidence);
  const warning = prefix![0] + diagnostic + (prefix![1] ? "\x1b[0m\n" : "\n");
  assert.strictEqual(run.stderr.slice(prefix!.index, prefix!.index + warning.length), warning, run.evidence);
  if (onlyOutput) assert.strictEqual(run.stderr, warning, run.evidence);
}

describe("CLI metadata request completion", function () {
  this.timeout(CHILD_LIMIT_MS + 5000);

  describe("fix --json when the proxy drops the version lookup", () => {
    let run: ICliRun;
    before(async () => {
      run = await runCli({ command: "fix", connect: "drop", json: true });
    });

    it("waits for the lookup's bound, then exits 0", () => {
      assertCompleted(run, 0);
      assert.include(run.stderr, `timed out after ${SHORT_TIMEOUT_MS} ms`, run.evidence);
    });

    it("reports the bundled fallback on stderr", () => {
      assert.include(run.stderr, VERSION_FALLBACK, run.evidence);
    });

    it("looks the version up once, on the main thread", () => {
      assertConnections(run, "raw.githubusercontent.com:443", true);
    });

    it("writes the bundled version and nothing else", () => {
      const result = JSON.parse(run.stdout);
      assert.strictEqual(result.projectCount, 1, run.evidence);
      assert.lengthOf(result.fixes, 1, run.evidence);
      assert.strictEqual(result.fixes[0].updatedCount, 1, run.evidence);
      assert.deepEqual(
        run.manifest.header.min_engine_version,
        Database.fallbackMinecraftVersion.split(".").map(Number),
        run.evidence
      );
      assert.deepEqual(run.changes, [{ kind: "changed", path: MANIFEST }], run.evidence);
    });
  });

  describe("validate --json when the proxy drops the version lookup in a worker", () => {
    let run: ICliRun;
    before(async () => {
      run = await runCli({ command: "validate", connect: "drop", json: true });
    });

    it("waits for the lookup's bound, then exits 0", () => {
      assertCompleted(run, 0);
      assert.include(run.stderr, `timed out after ${SHORT_TIMEOUT_MS} ms`, run.evidence);
    });

    it("reports the bundled fallback on stderr", () => {
      assert.include(run.stderr, VERSION_FALLBACK, run.evidence);
    });

    it("looks the version up once, from the worker thread", () => {
      assertConnections(run, "raw.githubusercontent.com:443", false);
    });

    it("prints the validation result on stdout", () => {
      assertValidateResult(run, 0);
    });
  });

  describe("info --json when the proxy drops the registry lookup", () => {
    let run: ICliRun;
    before(async () => {
      run = await runCli({
        command: "info",
        connect: "drop",
        json: true,
        pinVersion: true,
        moduleName: "@minecraft/server",
      });
    });

    it("waits for the lookup's bound, then exits 0", () => {
      assertCompleted(run, 0);
      assert.include(run.stderr, `timed out after ${SHORT_TIMEOUT_MS} ms`, run.evidence);
    });

    it("reports that script package checks are unavailable on stderr", () => {
      assert.include(run.stderr, "Latest script package checks are unavailable", run.evidence);
    });

    it("looks the module up once, on the main thread", () => {
      assertConnections(run, "registry.npmjs.org:443", true);
    });

    it("prints the info result on stdout and changes nothing", () => {
      const result = JSON.parse(run.stdout);
      assert.strictEqual(result.schemaVersion, "1.0.0", run.evidence);
      assert.strictEqual(result.command, "info", run.evidence);
      assert.strictEqual(result.itemCount, 6, run.evidence);
      assert.lengthOf(result.items, 6, run.evidence);
      assert.strictEqual(result.counts.recommendations, 1, run.evidence);
      assert.deepEqual(run.changes, [], run.evidence);
    });
  });

  describe("validate --json with the version pinned", () => {
    let run: ICliRun;
    before(async () => {
      run = await runCli({ command: "validate", connect: "drop", json: true, pinVersion: true });
    });

    it("exits 0 with nothing on stderr", () => {
      assertCompleted(run, 0);
      assert.strictEqual(run.stderr, "", run.evidence);
    });

    it("makes no connection from any thread", () => {
      assert.deepEqual(run.requests, [], run.evidence);
      assert.deepEqual(run.origins, [], run.evidence);
    });

    it("prints the validation result on stdout", () => {
      assertValidateResult(run, 0);
    });
  });

  for (const json of [true, false]) {
    describe(`validate${json ? " --json" : ""} when the registry refuses a module with control characters in its name`, () => {
      let run: ICliRun;
      before(async () => {
        run = await runCli({
          command: "validate",
          connect: "refuse",
          json,
          pinVersion: true,
          moduleName: UNSAFE_MODULE_NAME,
        });
      });

      it("exits 4 for the manifest errors, without waiting for a timeout", () => {
        assertCompleted(run, 4);
      });

      it("looks the module up once, from the worker thread", () => {
        assertConnections(run, "registry.npmjs.org:443", false);
      });

      it(
        json
          ? "writes only the escaped registry warning to stderr"
          : "writes the escaped registry warning to stderr inside its log prefix",
        () => {
          // Human-mode CHKMANIF diagnostics are a separate rendering path, so only JSON mode
          // requires stderr to hold nothing else.
          assertRegistryWarning(run, json);
        }
      );

      it(json ? "keeps the raw module name in the JSON result" : "prints the validation report on stdout", () => {
        if (!json) {
          assert.include(run.stdout, "Validat", run.evidence);
          assert.deepEqual(run.changes, [], run.evidence);
          return;
        }
        const result = assertValidateResult(run, 2);
        assert.isTrue(
          result.projects[0].items.some(
            (item: { generatorId: string; message: string }) =>
              item.generatorId === "SCRIPTMODULE" && item.message.includes(UNSAFE_MODULE_NAME)
          ),
          run.evidence
        );
      });
    });
  }
});
