// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * How the MCP server's local HTTP server picks its host and port, and what its tools return when it
 * can't listen.
 *
 * Agent hosts run one `mct mcp` per session, so several MCP servers on one machine prefer the same
 * ports: 6128 for sessions and 6136-6336 for previews. The server listens on its preferred port, or
 * on a free port the OS picks when that one is taken, and only on 127.0.0.1, whatever host
 * `mct serve` saved in the profile.
 *
 * FakeNetwork stands in for the operating system: http.Server's listen() and address() never bind a
 * port, so these tests use no network, write no files, and start no process or browser. Bedrock
 * Dedicated Server is stubbed. Real listeners and tool runs are covered by
 * src/test-extra/McpLocalServerPortIntegrationTest.ts and McpMultiServerTest.ts
 * (npm run test-mcp-integration).
 */
import "../app/CreatorToolsHost";
import { strict as assert } from "assert";
import * as http from "http";
import { AddressInfo } from "net";
import type CreatorTools from "../app/CreatorTools";
import Log from "../core/Log";
import { HttpServerListenError } from "../local/HttpServer";
import type LocalEnvironment from "../local/LocalEnvironment";
import { UNSAFE_PORTS } from "../local/LocalUtilities";
import MinecraftMcpServer from "../local/MinecraftMcpServer";
import PlaywrightPageRenderer from "../local/PlaywrightPageRenderer";
import ServerManager from "../local/ServerManager";

const SESSION_PORT = 6128;
const SERVE_PORT = 6126;
const FIRST_FREE_PORT = 50000;
const SESSION_ARGS = {
  sessionName: "test",
  packagedMcaddonOrMcworldFilePath: "/nope.mcaddon",
  testPlayerNameToUse: "p",
};

interface IListenAttempt {
  port: number;
  address: string;
}

/**
 * Stands in for the operating system's TCP stack. listen() never binds: a port in `taken` fails with
 * EADDRINUSE and one in `refused` with its code, every port fails with `failAll` when it's set (as in
 * a sandbox that forbids listening), and port 0 gets the next free port. address() reports what a
 * server bound.
 */
class FakeNetwork {
  readonly attempts: IListenAttempt[] = [];
  readonly taken = new Set<number>();
  readonly refused = new Map<number, string>();
  failAll: string | undefined;
  #nextFreePort = FIRST_FREE_PORT;
  #bound = new WeakMap<http.Server, AddressInfo>();
  #originalListen = http.Server.prototype.listen;
  #originalAddress = http.Server.prototype.address;
  #originalClose = http.Server.prototype.close;

  install() {
    const network = this;
    http.Server.prototype.listen = function (this: http.Server, ...args: unknown[]) {
      network.#listen(this, args[0] as number, args[1] as string);
      return this;
    } as typeof http.Server.prototype.listen;
    http.Server.prototype.address = function (this: http.Server) {
      return network.#bound.get(this) ?? network.#originalAddress.call(this);
    };
    http.Server.prototype.close = function (this: http.Server, callback?: (error?: Error) => void) {
      const address = network.#bound.get(this);
      if (!address) {
        return network.#originalClose.call(this, callback);
      }
      network.taken.delete(address.port);
      network.#bound.delete(this);
      process.nextTick(() => {
        this.emit("close");
        callback?.();
      });
      return this;
    };
  }

  uninstall() {
    http.Server.prototype.listen = this.#originalListen;
    http.Server.prototype.address = this.#originalAddress;
    http.Server.prototype.close = this.#originalClose;
  }

  get ports(): number[] {
    return this.attempts.map((attempt) => attempt.port);
  }

  #listen(server: http.Server, port: number, address: string) {
    Object.defineProperty(server, "listening", { configurable: true, get: () => this.#bound.has(server) });
    this.attempts.push({ port, address });
    const code = this.failAll ?? this.refused.get(port) ?? (this.taken.has(port) ? "EADDRINUSE" : undefined);
    process.nextTick(() => {
      if (code) {
        server.emit("error", Object.assign(new Error(`listen ${code}: ${address}:${port}`), { code }));
        return;
      }
      const bound = port === 0 ? this.#nextFreePort++ : port;
      this.taken.add(bound);
      this.#bound.set(server, { address, family: address.includes(":") ? "IPv6" : "IPv4", port: bound });
      server.emit("listening");
    });
  }
}

/** The settings HttpServer reads from the profile, as `mct serve` and `mct setserverprops --domain` save them. */
function createEnvironment(saved: { serverHostPort?: number; serverDomainName?: string } = {}): LocalEnvironment {
  return { ...saved, sslConfig: undefined, utilities: {}, load: async () => {} } as unknown as LocalEnvironment;
}

function textOf(result: { content?: unknown }): string {
  return ((result.content ?? []) as { type: string; text?: string }[])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

describe("MCP local HTTP server host and port", () => {
  let network: FakeNetwork;
  let managers: ServerManager[];
  let restoreProcessListeners: () => void;

  beforeEach(() => {
    network = new FakeNetwork();
    network.install();
    managers = [];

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

  afterEach(async () => {
    try {
      for (const manager of managers) {
        await manager.stopWebServer();
      }
    } finally {
      network.uninstall();
      restoreProcessListeners();
    }
  });

  function createManager(saved?: { serverHostPort?: number; serverDomainName?: string }): ServerManager {
    const manager = new ServerManager(createEnvironment(saved), {} as CreatorTools);
    managers.push(manager);
    return manager;
  }

  /** A standalone `mct mcp` server, as an agent host starts one, whose sessions never start Bedrock Dedicated Server. */
  function createMcpServer(saved?: { serverHostPort?: number; serverDomainName?: string }) {
    const manager = createManager(saved);
    const server = new MinecraftMcpServer() as any;
    server._env = manager.environment;
    server._creatorTools = {} as CreatorTools;
    server._serverManager = manager;
    // Covered by McpEulaTest.
    server._eulaNotAcceptedResult = async () => undefined;
    let bdsStarts = 0;
    // prepare() downloads Bedrock Dedicated Server on Windows and Linux.
    manager.prepare = async () => {};
    manager.ensureActiveServer = async () => {
      bdsStarts++;
      return undefined;
    };
    return { server, bdsStarts: () => bdsStarts };
  }

  describe("HttpServer", () => {
    for (const savedHost of ["0.0.0.0", "192.168.1.20"]) {
      it(`listens on 127.0.0.1 and the caller's port when serve saved ${savedHost}:${SERVE_PORT}`, async () => {
        const manager = createManager({ serverHostPort: SERVE_PORT, serverDomainName: savedHost });

        const running = await manager.ensureHttpServer(SESSION_PORT, { host: "localhost" });

        assert.deepEqual(network.attempts, [{ port: SESSION_PORT, address: "127.0.0.1" }]);
        assert.equal(running.port, SESSION_PORT);
        assert.equal(running.localUrl, `http://127.0.0.1:${SESSION_PORT}`);
      });

      it(`still listens on the saved ${savedHost}:${SERVE_PORT} for callers that don't choose, as serve does`, async () => {
        const running = await createManager({
          serverHostPort: SERVE_PORT,
          serverDomainName: savedHost,
        }).ensureHttpServer();

        assert.deepEqual(network.attempts, [{ port: SERVE_PORT, address: savedHost }]);
        const localHost = savedHost === "0.0.0.0" ? "127.0.0.1" : savedHost;
        assert.equal(running.localUrl, `http://${localHost}:${SERVE_PORT}`);
      });
    }

    it("falls back to a free port when another server already listens on the preferred one", async () => {
      const options = { host: "localhost", fallbackToFreePort: true };

      const first = await createManager().ensureHttpServer(SESSION_PORT, options);
      const second = await createManager().ensureHttpServer(SESSION_PORT, options);

      assert.equal(first.port, SESSION_PORT);
      assert.equal(second.port, FIRST_FREE_PORT, "the second server reports the port it bound");
      assert.deepEqual(network.ports, [SESSION_PORT, SESSION_PORT, 0]);
    });

    it("uses a bracketed loopback address for a wildcard IPv6 listener", async () => {
      const running = await createManager().ensureHttpServer(0, { host: "::" });

      assert.equal(running.localUrl, `http://[::1]:${FIRST_FREE_PORT}`);
    });

    it("falls back to a free port when the preferred port is reserved (EACCES)", async () => {
      network.refused.set(SESSION_PORT, "EACCES");

      const running = await createManager().ensureHttpServer(SESSION_PORT, { fallbackToFreePort: true });

      assert.equal(running.port, FIRST_FREE_PORT);
      assert.deepEqual(network.ports, [SESSION_PORT, 0]);
    });

    it("doesn't try another port when the OS or a sandbox forbids listening (EPERM)", async () => {
      network.failAll = "EPERM";

      await assert.rejects(
        createManager().ensureHttpServer(SESSION_PORT, { fallbackToFreePort: true }),
        (error: unknown) => {
          assert(error instanceof HttpServerListenError);
          assert.equal(error.code, "EPERM");
          assert.match(error.message, /sandbox/);
          return true;
        }
      );
      assert.deepEqual(network.ports, [SESSION_PORT], "every port fails the same way, so only one is tried");
    });

    it("reports a taken port instead of falling back unless the caller asks to", async () => {
      network.taken.add(SERVE_PORT);

      await assert.rejects(createManager({ serverHostPort: SERVE_PORT }).ensureHttpServer(), (error: unknown) => {
        assert(error instanceof HttpServerListenError);
        assert.equal(error.code, "EADDRINUSE");
        assert.equal(error.port, SERVE_PORT);
        return true;
      });
      assert.deepEqual(network.ports, [SERVE_PORT]);
    });

    for (const code of ["ENOTFOUND", "EIO"]) {
      it(`does not hide an unrelated ${code} failure behind another bind attempt`, async () => {
        network.failAll = code;

        await assert.rejects(createManager().ensureHttpServer(SESSION_PORT, { fallbackToFreePort: true }), { code });
        assert.deepEqual(network.ports, [SESSION_PORT]);
      });
    }

    it("shares a pending fallback, stops it, and can restart on another assigned port", async () => {
      network.taken.add(SESSION_PORT);
      const manager = createManager();
      const start = manager.ensureHttpServer(SESSION_PORT, { fallbackToFreePort: true });
      assert.equal(manager.ensureHttpServer(SESSION_PORT, { fallbackToFreePort: true }), start);
      const stop = manager.stopWebServer();
      const running = await start;
      assert.equal(running.port, FIRST_FREE_PORT);
      await stop;
      assert.equal(running.isListening, false);

      const restarted = await manager.ensureHttpServer(SESSION_PORT, { fallbackToFreePort: true });
      assert.equal(restarted.port, FIRST_FREE_PORT + 1);
      assert.equal(await manager.ensureHttpServer(), restarted);
      assert.deepEqual(network.ports, [SESSION_PORT, 0, SESSION_PORT, 0]);
    });

    it("logs an error a listening server reports instead of ending the process", async () => {
      const running = await createManager().ensureHttpServer(0);
      const logStart = Log.items.length;

      // Without a listener, emit() would throw this as an uncaught exception.
      running["_httpServer"]!.emit("error", new Error("Controlled accept failure"));

      assert(Log.items.slice(logStart).some((item) => item.message.includes("Controlled accept failure")));
    });
  });

  describe("MCP tools", () => {
    it("shares renderer startup but never reuses a pending renderer for a restarted listener", async () => {
      const prototype = PlaywrightPageRenderer.prototype;
      const original = {
        initialize: prototype.initialize,
        warmUp: prototype.warmUp,
        close: prototype.close,
        isBrowserReady: prototype.isBrowserReady,
      };
      let release!: () => void;
      const initialized = new Promise<void>((resolve) => (release = resolve));
      let starts = 0;
      let closes = 0;
      prototype.initialize = async () => {
        starts++;
        await initialized;
        return true;
      };
      prototype.warmUp = async () => true;
      prototype.close = async () => {
        closes++;
      };
      prototype.isBrowserReady = () => true;
      try {
        network.taken.add(SESSION_PORT);
        const { server } = createMcpServer();
        const firstListener = await server._ensureLocalHttpServer("session");
        const first = server._ensurePreviewRenderer(firstListener);
        assert.equal(server._ensurePreviewRenderer(firstListener), first);
        await server._serverManager.stopWebServer();
        const nextListener = await server._ensureLocalHttpServer("session");
        const next = server._ensurePreviewRenderer(nextListener);

        release();
        const [oldRenderer, newRenderer] = await Promise.all([first, next]);

        assert.notEqual(newRenderer, oldRenderer);
        assert.equal(newRenderer["_baseUrl"], nextListener.localUrl);
        assert.equal(starts, 2);
        assert.equal(closes, 1);
      } finally {
        release();
        Object.assign(prototype, original);
      }
    });

    for (const purpose of ["session", "preview"] as const) {
      it(`start the ${purpose} server on 127.0.0.1 even when serve saved 0.0.0.0`, async () => {
        const { server } = createMcpServer({ serverHostPort: SERVE_PORT, serverDomainName: "0.0.0.0" });

        await server._ensureLocalHttpServer(purpose);

        assert.equal(network.attempts.length, 1);
        const [{ port, address }] = network.attempts;
        assert.equal(address, "127.0.0.1");
        if (purpose === "session") {
          assert.equal(port, SESSION_PORT);
        } else {
          assert(port >= 6136 && port <= 6336 && !UNSAFE_PORTS.has(port), `preview port ${port}`);
        }
      });
    }

    it("createMinecraftSessionWithContent reports the URL of the port it bound when 6128 is taken", async () => {
      network.taken.add(SESSION_PORT);
      const mcp = createMcpServer();

      const result = await mcp.server._createMinecraftSession(SESSION_ARGS);

      assert.notEqual(result.isError, true, textOf(result));
      assert.match(textOf(result), new RegExp(`http://127\\.0\\.0\\.1:${FIRST_FREE_PORT}\\.`));
      assert(mcp.bdsStarts() > 0, "it went on to start the session");
    });

    it("reports the existing serve listener instead of claiming a different host or port", async () => {
      const { server } = createMcpServer({ serverHostPort: SERVE_PORT, serverDomainName: "192.168.1.20" });
      await server._serverManager.ensureHttpServer();

      const result = await server._createMinecraftSession(SESSION_ARGS);

      assert.match(textOf(result), new RegExp(`http://192\\.168\\.1\\.20:${SERVE_PORT}\\.`));
      assert.deepEqual(network.attempts, [{ port: SERVE_PORT, address: "192.168.1.20" }]);
    });

    for (const code of ["EPERM", "EACCES", "EADDRINUSE"]) {
      it(`createMinecraftSessionWithContent returns a tool error, not an exception, when it can't listen (${code})`, async () => {
        network.failAll = code;
        const mcp = createMcpServer();

        const result = await mcp.server._createMinecraftSession(SESSION_ARGS);

        assert.equal(result.isError, true);
        const text = textOf(result);
        assert.match(text, /couldn't start the local HTTP server that Minecraft sessions use/);
        assert.match(text, new RegExp(`\\(${code}\\)`));
        assert.match(text, /The MCP server is still running/);
        assert.doesNotMatch(text, /HttpServerListenError|Stop the process/);
        assert.deepEqual(network.ports, code === "EPERM" ? [SESSION_PORT] : [SESSION_PORT, 0]);
        assert.equal(mcp.bdsStarts(), 0, "it stops before starting Minecraft");

        // Nothing failed is cached: once listening works, the next call starts.
        network.failAll = undefined;
        assert.notEqual((await mcp.server._createMinecraftSession(SESSION_ARGS)).isError, true);
      });
    }

    it("designModel and designStructure explain a preview that the local server couldn't start", async () => {
      network.failAll = "EPERM";
      const { server } = createMcpServer();
      const describePreviewFailure = (MinecraftMcpServer as any)._describePreviewFailure;

      const failure = await server._ensureLocalHttpServer("preview").then(
        () => assert.fail("the local server shouldn't start"),
        (error: unknown) => error
      );

      assert.match(
        describePreviewFailure(failure),
        /^Creator Tools couldn't start the local HTTP server that previews use: .*\(EPERM\).*sandbox.*The MCP server is still running/
      );
      assert.equal(
        describePreviewFailure(new Error("page.goto: Page crashed")),
        "Preview generation failed: Error: page.goto: Page crashed"
      );
      const structurePreview = await server._renderStructurePreview(new Uint8Array(), undefined);
      assert.match(structurePreview.error, /couldn't start the local HTTP server that previews use/);
      assert.match(structurePreview.error, /\(EPERM\)/);
    });
  });
});
