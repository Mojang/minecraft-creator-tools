// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import { spawn } from "child_process";
import { buildSync } from "esbuild";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo, Socket } from "net";
import * as path from "path";
import TestPaths from "./TestPaths";
import { cliEnv, setEnvironmentVariable } from "./TestDataDir";
import { STRIPPED_ENV_VARS } from "./CliTranscriptHarness";
import { METADATA_REQUEST_TIMEOUT_MS } from "../core/MetadataRequest";

/**
 * Guarantee: a one-shot Node process that makes metadata requests exits on its own once they
 * settle, whatever the network did. A socket, timer, or listener the request code leaks keeps the
 * process alive, and only a separate process without process.exit shows that. The child also lists
 * what is still keeping it alive once its requests settle, so a leak fails with its handle type.
 *
 * One child runs every outcome over real loopback sockets: 12 CONNECTs the proxy drops, 12 it
 * leaves hanging, a response whose bytes keep arriving, 12 responses, an HTTP failure, and a cancelled response.
 * The first three use a 1-second bound. The rest keep the production bound, so a timer they leaked
 * would hold the child open for 10 seconds. The timing rules themselves are unit tested in
 * MetadataRequest.spec.ts, and what Database and ServerManager do with each response in
 * DatabaseMetadata.spec.ts and ServerManagerDiscovery.spec.ts.
 */
describe("Metadata requests in a one-shot Node process", function () {
  this.timeout(METADATA_REQUEST_TIMEOUT_MS + 10000);
  // Long enough that every CONNECT reaches the proxy before the bound expires, even on a loaded runner.
  const SHORT_TIMEOUT_MS = 1000;
  const sockets = new Set<Socket>();
  const connects: string[] = [];
  const intervals = new Set<ReturnType<typeof setInterval>>();
  let server: http.Server;
  let root: string;
  let result: {
    code: number | null;
    timedOut: boolean;
    duration: number;
    stdout: string;
    stderr: string;
  };
  let outcomes: {
    drop: string[];
    stall: string[];
    trickle: string[];
    listeners: number[];
    viaUtilities: unknown;
    failure: string;
    cancel: string;
    active: string[];
  };

  before(async () => {
    const bundle = buildSync({
      stdin: {
        // CreatorToolsHost first, as in unitTestSetup.ts, to settle a circular import.
        contents: `
          import "./src/app/CreatorToolsHost";
          export { requestMetadata } from "./src/core/MetadataRequest";
          export { default as LocalUtilities } from "./src/local/LocalUtilities";
        `,
        resolveDir: TestPaths.appRoot,
      },
      bundle: true,
      platform: "node",
      packages: "external",
      format: "cjs",
      write: false,
      logLevel: "silent",
    }).outputFiles[0].text;

    const results = path.join(TestPaths.testRoot, "results");
    fs.mkdirSync(results, { recursive: true });
    root = fs.mkdtempSync(path.join(results, "metadata-request-"));

    server = http.createServer((req, res) => {
      res.writeHead(req.url === "/failure" ? 503 : 200);
      if (req.url === "/success") {
        res.end(JSON.stringify({ value: "metadata" }));
      } else if (req.url === "/failure") {
        res.end();
      } else if (req.url === "/cancel") {
        res.write('{"value":');
      } else if (req.url === "/trickle") {
        res.write('{"value":"');
        const interval = setInterval(() => res.write("x"), 50);
        intervals.add(interval);
        res.once("close", () => {
          clearInterval(interval);
          intervals.delete(interval);
        });
      }
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.on("connect", (req, socket) => {
      connects.push(req.url || "");
      socket.on("end", () => socket.end());
      socket.resume();
      if (req.url?.startsWith("drop.")) socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const env = cliEnv({ dataDir: path.join(root, "data") });
    for (const name of STRIPPED_ENV_VARS) {
      if (name !== "MCTOOLS_DATA_DIR") setEnvironmentVariable(env, name, undefined);
    }
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      setEnvironmentVariable(env, name, `http://127.0.0.1:${port}`);
    }
    Object.assign(env, {
      NO_PROXY: "127.0.0.1",
      HOME: root,
      USERPROFILE: root,
      MCT_TEST_PROXY_PORT: String(port),
      MCT_TEST_CONNECTION_TRACE: path.join(root, "connections.jsonl"),
    });

    // No process.exit: the child must end because nothing is left running.
    const child = spawn(
      process.execPath,
      [
        "--unhandled-rejections=strict",
        "--require",
        path.join(TestPaths.appRoot, "src/test/fixtures/metadataConnectionTrace.cjs"),
        "-",
      ],
      { cwd: TestPaths.appRoot, env, stdio: ["pipe", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, METADATA_REQUEST_TIMEOUT_MS + 5000);
    const start = Date.now();
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdin.end(`${bundle}
      const { getEventListeners } = require("node:events");
      const api = module.exports;
      const base = "http://127.0.0.1:${port}";
      const outcome = (promise) => promise.then(() => "fulfilled", (error) => error.message);
      (async () => {
        const local = new api.LocalUtilities();
        local.metadataRequestTimeoutMs = ${SHORT_TIMEOUT_MS};
        const repeat = (count, url) => Promise.all(Array.from({ length: count }, () => outcome(local.getMetadataJson(url))));
        // Dropped CONNECTs go first and alone: nothing else may keep the process alive meanwhile.
        const drop = await repeat(12, "https://drop.metadata.test/version.json");
        const [stall, trickle] = await Promise.all([
          repeat(12, "https://stall.metadata.test/version.json"),
          repeat(1, base + "/trickle"),
        ]);

        const listeners = [];
        for (let i = 0; i < 12; i++) {
          const controller = new AbortController();
          await api.requestMetadata(base + "/success", { proxy: false }, controller);
          listeners.push(getEventListeners(controller.signal, "abort").length);
        }
        const viaUtilities = await new api.LocalUtilities().getMetadataJson(base + "/success");
        const failureController = new AbortController();
        const failure = await outcome(api.requestMetadata(base + "/failure", { proxy: false }, failureController));
        listeners.push(getEventListeners(failureController.signal, "abort").length);

        const controller = new AbortController();
        const reason = new Error("Caller cancelled metadata");
        // Cancel once part of the body has arrived, so the response is in flight.
        const config = { proxy: false, onDownloadProgress: () => controller.abort(reason) };
        const cancel = await api.requestMetadata(base + "/cancel", config, controller).then(
          () => "fulfilled",
          (error) => (error === reason ? "caller's reason" : String(error))
        );
        listeners.push(getEventListeners(controller.signal, "abort").length);

        // Everything has settled, so only stdio may keep the process alive. A socket or timer the
        // request code leaked shows up here by type. Closing handles takes a turn of the event loop.
        const alive = () => process.getActiveResourcesInfo().filter((type) => type !== "PipeWrap" && type !== "TTYWrap");
        const deadline = Date.now() + 2000;
        while (alive().length > 0 && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
        const active = alive();

        process.stdout.write(JSON.stringify({ drop, stall, trickle, listeners, viaUtilities, failure, cancel, active }));
      })().catch((error) => { process.stderr.write(error.stack); process.exitCode = 1; });
    `);
    const code = await closed.finally(() => clearTimeout(timer));
    result = { code, timedOut, duration: Date.now() - start, stdout, stderr };
    outcomes = JSON.parse(stdout || "{}");
  });

  after(async () => {
    for (const interval of intervals) clearInterval(interval);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const timedOutMessage = `Metadata request timed out after ${SHORT_TIMEOUT_MS} ms.`;

  it("exits on its own, before the production bound, with nothing on stderr", () => {
    const evidence = JSON.stringify(result);
    assert.isFalse(result.timedOut, evidence);
    assert.strictEqual(result.code, 0, evidence);
    assert.strictEqual(result.stderr, "", evidence);
    assert.isBelow(result.duration, METADATA_REQUEST_TIMEOUT_MS, evidence);
  });

  it("holds no socket, timer, or other handle once its requests settle", () => {
    assert.deepEqual(outcomes.active, []);
  });

  it("settles every CONNECT the proxy drops with the timeout", () => {
    assert.deepEqual(outcomes.drop, Array(12).fill(timedOutMessage));
    assert.lengthOf(
      connects.filter((target) => target === "drop.metadata.test:443"),
      12
    );
  });

  it("settles every CONNECT the proxy leaves hanging with the timeout", () => {
    assert.deepEqual(outcomes.stall, Array(12).fill(timedOutMessage));
    assert.lengthOf(
      connects.filter((target) => target === "stall.metadata.test:443"),
      12
    );
  });

  it("bounds the whole response even while bytes keep arriving", () => {
    assert.deepEqual(outcomes.trickle, [timedOutMessage]);
    assert.strictEqual(intervals.size, 0);
  });

  it("removes its abort listeners after real responses, an HTTP failure, and cancellation", () => {
    assert.deepEqual(outcomes.listeners, Array(14).fill(0));
    assert.deepEqual(outcomes.viaUtilities, { value: "metadata" });
    assert.strictEqual(outcomes.failure, "Request failed with status code 503");
    assert.strictEqual(outcomes.cancel, "caller's reason");
  });
});
