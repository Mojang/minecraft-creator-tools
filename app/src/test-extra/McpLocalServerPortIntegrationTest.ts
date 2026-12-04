// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The MCP server's local HTTP server on real loopback listeners, and what designModel returns when
 * that server can't start or the headless browser crashes.
 *
 * src/test/McpLocalServerPortTest.ts unit-tests how the server picks its host and port, with
 * injected listen outcomes. These cases check what only the operating system shows: two MCP servers
 * that prefer the same port both listen, each reported URL reaches its own server, and a profile
 * whose saved serve host is 0.0.0.0 still gets a server on 127.0.0.1 only. designModel writes a real
 * project to a temporary folder; the headless browser is stubbed, and Bedrock Dedicated Server never
 * starts. McpMultiServerTest runs two `mct mcp` processes.
 *
 * Run: npm run test-mcp-integration
 */
import "../test/TestDataDir";
// TestPaths first: it loads the app's modules in an order their circular imports allow.
import TestPaths, { ITestEnvironment } from "../test/TestPaths";
import { strict as assert } from "assert";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import { PNG } from "pngjs";
import type LocalEnvironment from "../local/LocalEnvironment";
import LocalUtilities from "../local/LocalUtilities";
import MinecraftMcpServer from "../local/MinecraftMcpServer";
import PlaywrightPageRenderer, { RenderOptions, RenderResult } from "../local/PlaywrightPageRenderer";
import ServerManager from "../local/ServerManager";

const SESSION_ARGS = {
  sessionName: "test",
  packagedMcaddonOrMcworldFilePath: "/nope.mcaddon",
  testPlayerNameToUse: "p",
};

const CUBE_DESIGN = {
  identifier: "port_test_cube",
  textureSize: [64, 64],
  bones: [
    {
      name: "body",
      cubes: [
        {
          origin: [-8, 0, -8],
          size: [16, 16, 16],
          faces: {
            north: { background: { type: "solid", colors: ["#FF0000"] } },
            south: { background: { type: "solid", colors: ["#00FF00"] } },
            east: { background: { type: "solid", colors: ["#0000FF"] } },
            west: { background: { type: "solid", colors: ["#FFFF00"] } },
            up: { background: { type: "solid", colors: ["#FF00FF"] } },
            down: { background: { type: "solid", colors: ["#00FFFF"] } },
          },
        },
      ],
    },
  ],
};

/** Listens on 127.0.0.1 like another server would, and returns the port. */
async function holdPort(owned: http.Server[], port = 0): Promise<number> {
  const server = http.createServer((_req, res) => res.end("another server"));
  owned.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

function closeListener(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.setTimeout(5000, () => req.destroy(new Error("Request timed out.")));
    req.on("error", reject);
  });
}

function textOf(result: { content?: unknown }): string {
  return ((result.content ?? []) as { type: string; text?: string }[])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function portOf(url: string | undefined): number {
  return Number(/:(\d+)/.exec(url ?? "")?.[1]);
}

function findFiles(folder: string, extension: string): string[] {
  return (fs.readdirSync(folder, { recursive: true }) as string[]).filter((name) => name.endsWith(extension));
}

describe("MCP local HTTP server on real listeners", function () {
  this.timeout(10000);

  let environment: ITestEnvironment;
  let owned: http.Server[];
  let managers: ServerManager[];
  let undo: (() => void)[];
  let folders: string[];
  let restoreProcessListeners: () => void;

  before(async function () {
    environment = await TestPaths.createTestEnvironment({ contentWebRoot: "", isLocalNode: true });
  });

  beforeEach(function () {
    owned = [];
    managers = [];
    undo = [];
    folders = [];

    // ServerManager registers process handlers in its constructor; drop the ones a test adds.
    const signals = ["SIGINT", "SIGTERM", "SIGBREAK"] as const;
    const priorSignals = signals.map((signal) => new Set(process.listeners(signal)));
    const priorExceptions = new Set(process.listeners("uncaughtException"));
    restoreProcessListeners = () => {
      signals.forEach((signal, index) => {
        for (const listener of process.listeners(signal)) {
          if (!priorSignals[index].has(listener)) {
            process.removeListener(signal, listener);
          }
        }
      });
      for (const listener of process.listeners("uncaughtException")) {
        if (!priorExceptions.has(listener)) {
          process.removeListener("uncaughtException", listener);
        }
      }
    };
  });

  afterEach(async function () {
    try {
      for (const restore of undo.reverse()) {
        restore();
      }
      for (const manager of managers) {
        await manager.stopWebServer();
      }
      await Promise.all(owned.map(closeListener));
    } finally {
      restoreProcessListeners();
      for (const folder of folders) {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
  });

  function replace<T extends object, K extends keyof T>(target: T, key: K, value: T[K]) {
    const original = target[key];
    target[key] = value;
    undo.push(() => (target[key] = original));
  }

  /** A standalone `mct mcp` server whose sessions never start Bedrock Dedicated Server. */
  function createMcpServer(saved: { serverHostPort?: number; serverDomainName?: string } = {}) {
    const env = { ...saved, sslConfig: undefined, utilities: {}, load: async () => {} } as unknown as LocalEnvironment;
    const manager = new ServerManager(env, environment.creatorTools);
    managers.push(manager);
    // prepare() downloads Bedrock Dedicated Server on Windows and Linux.
    manager.prepare = async () => {};
    manager.ensureActiveServer = async () => undefined;

    const server = new MinecraftMcpServer() as any;
    server._env = env;
    server._creatorTools = environment.creatorTools;
    server._serverManager = manager;
    // Covered by McpEulaTest.
    server._eulaNotAcceptedResult = async () => undefined;
    return { server, manager };
  }

  /** Stands in for the headless browser. `render` decides each render's result. */
  function stubRenderer(render: (call: number) => Promise<RenderResult>) {
    const launches: string[] = [];
    let renders = 0;
    let connected = true;
    replace(PlaywrightPageRenderer.prototype, "initialize", async function (this: PlaywrightPageRenderer) {
      launches.push((this as any)._baseUrl);
      connected = true;
      return true;
    });
    replace(PlaywrightPageRenderer.prototype, "warmUp", async () => true);
    replace(PlaywrightPageRenderer.prototype, "isBrowserReady", () => connected);
    replace(PlaywrightPageRenderer.prototype, "renderModelFast", async (_url: string, _options?: RenderOptions) =>
      render(++renders)
    );
    return { launches, disconnect: () => (connected = false) };
  }

  async function designModel(server: any, modelId: string) {
    const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), "mct-port-test-"));
    folders.push(projectPath);
    const result = await server._designModelOp({
      design: { ...CUBE_DESIGN, identifier: modelId },
      modelId,
      projectPath,
      wireTo: false,
    });
    assert.notEqual(result.isError, true, textOf(result));
    assert.match(textOf(result), new RegExp(`Created model "${modelId}"`));
    assert.equal(findFiles(projectPath, `${modelId}.geo.json`).length, 1, "it writes the model either way");
    return result;
  }

  it("starts two MCP servers that prefer the same port on 127.0.0.1, even when serve saved 0.0.0.0", async function () {
    const saved = { serverHostPort: 6126, serverDomainName: "0.0.0.0" };
    const servers = [createMcpServer(saved), createMcpServer(saved)];
    const taken = await holdPort(owned);
    replace(LocalUtilities, "getRandomSafePort", () => taken);
    await Promise.all(servers.map(({ server }) => server._ensureLocalHttpServer("preview")));

    const urls: string[] = [];
    for (const { server } of servers) {
      const result = await server._createMinecraftSession(SESSION_ARGS);
      assert.notEqual(result.isError, true, textOf(result));
      const url = /http:\/\/127\.0\.0\.1:\d+/.exec(textOf(result))?.[0];
      assert(url, textOf(result));
      urls.push(url);
    }

    assert.notEqual(portOf(urls[0]), portOf(urls[1]), "the second server falls back to another port");
    assert(
      urls.every((url) => portOf(url) !== taken),
      "both fall back from the port held by this test"
    );
    for (const [index, { manager }] of servers.entries()) {
      const running = await manager.ensureHttpServer();
      assert.equal(running.port, portOf(urls[index]));
      assert.equal((running["_httpServer"]!.address() as AddressInfo).address, "127.0.0.1");

      // The reported URL reaches this server, not the other one.
      running.registerTempContent("/temp/owner.txt", `server ${index}`, "text/plain");
      assert.equal((await get(`${urls[index]}/temp/owner.txt`)).body, `server ${index}`);
    }
  });

  it("keeps designModel's files and explains the preview when the local server can't listen", async function () {
    const listen = http.Server.prototype.listen;
    replace(http.Server.prototype, "listen", function (this: http.Server) {
      process.nextTick(() =>
        this.emit("error", Object.assign(new Error("listen EPERM (sandboxed)"), { code: "EPERM" }))
      );
      return this;
    } as typeof listen);
    const renderer = stubRenderer(async () => ({ imageData: undefined, error: "unused" }));

    const result = await designModel(createMcpServer().server, "sandboxed");

    assert.match(textOf(result), /Preview: Creator Tools couldn't start the local HTTP server that previews use/);
    assert.match(textOf(result), /\(EPERM\)/);
    assert.deepEqual(renderer.launches, [], "no browser without a server to load from");
  });

  it("renders designModel previews from the port it bound, and recovers after the browser crashes", async function () {
    const png = new Uint8Array(PNG.sync.write(new PNG({ width: 1, height: 1 })));
    const taken = await holdPort(owned);
    replace(LocalUtilities, "getRandomSafePort", () => taken);
    const renderer = stubRenderer(async (call) => {
      if (call === 1) {
        throw new Error("page.goto: Target page, context or browser has been closed");
      }
      return { imageData: png };
    });
    const { server, manager } = createMcpServer();

    const crashed = await designModel(server, "crashed");
    assert.equal(renderer.launches.length, 1);
    const port = portOf(renderer.launches[0]);
    assert(port > 0 && port !== taken, `rendered from ${renderer.launches[0]}, preferred port ${taken}`);
    assert.match(crashed.structuredContent.previewStatus, /browser has been closed/);

    renderer.disconnect();
    const recovered = await designModel(server, "recovered");
    assert.equal(recovered.structuredContent.previewStatus, "generated");
    assert(recovered.content.some((item: { type: string }) => item.type === "image"));
    assert.deepEqual(renderer.launches.map(portOf), [port, port], "the relaunched browser uses the same server");

    await manager.stopWebServer();
    await holdPort(owned, port);
    const restarted = await designModel(server, "restarted");
    assert.equal(restarted.structuredContent.previewStatus, "generated");
    assert.equal(renderer.launches.length, 3, "a connected renderer cannot keep using the old listener");
    assert.notEqual(portOf(renderer.launches[2]), port);
    assert.equal(renderer.launches[2], (await manager.ensureHttpServer()).localUrl);
  });
});
