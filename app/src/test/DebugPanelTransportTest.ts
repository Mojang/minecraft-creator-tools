// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * How the debug panel reaches its managed server: REST calls through
 * HttpStorage (web, including remote sessions) and the Electron debug IPC
 * channels, whose preload whitelist must cover every debug command.
 */

import { expect } from "chai";
import { AddressInfo } from "net";
import { createServer as createHttpTestServer } from "http";
import * as fs from "fs";
// Import TestPaths first: it loads the app module graph in a working order.
// Loading HttpStorage first hits a circular import in which GitHubFile's base
// class (FileBase) is still undefined.
import TestPaths from "./TestPaths";
import HttpStorage from "../storage/HttpStorage";
import { AppServiceProxyCommands } from "../core/AppServiceProxy";

describe("Debug panel transport", function () {
  describe("Storage-aware server requests", function () {
    /**
     * The debug panel's REST calls (status/pause/profiler/reattach) go through
     * HttpStorage.fetchApi so they target the managed server the storage
     * represents (its baseUrl origin - which in remote sessions differs from
     * the page origin) and carry the auth token the updateState permission
     * check requires.
     */

    it("targets the storage baseUrl origin and forwards the auth token", async function () {
      const received: { url?: string; method?: string; auth?: string } = {};

      const httpServer = createHttpTestServer((req, res) => {
        received.url = req.url;
        received.method = req.method;
        received.auth = req.headers["authorization"];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true }));
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "localhost", () => resolve()));
      const port = (httpServer.address() as AddressInfo).port;

      // Remote-style absolute base URL. There is no window/page origin in
      // this environment, so the request only succeeds if the URL is derived
      // from the storage's baseUrl - the managed server - not the page.
      const storage = new HttpStorage(`http://localhost:${port}/api/worldContent/0/`);
      storage.authToken = "test-token-123";

      try {
        const response = await storage.fetchApi("/api/0/debug/reattach", { method: "POST" });

        expect(response.ok).to.be.true;
        expect(received.url).to.equal("/api/0/debug/reattach");
        expect(received.method).to.equal("POST");
        expect(received.auth, "auth token must be forwarded for permission-checked endpoints").to.equal(
          "Bearer mctauth=test-token-123"
        );
      } finally {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    });

    it("resolves API paths against the baseUrl origin, not the path", function () {
      const storage = new HttpStorage("https://remote.example.com:6126/api/worldContent/0/");

      expect(storage.resolveServerUrl("/api/0/status?slotConfig=true")).to.equal(
        "https://remote.example.com:6126/api/0/status?slotConfig=true"
      );
    });
  });
});

describe("Electron debug IPC preload boundary", function () {
  // AppServiceProxy.sendAsync sends "async<command>|<position>" through the
  // preload whitelist; a command absent from preload.ts throws "PLD: Unknown
  // command" in the renderer even when the main process registered a handler
  // for it - a handler-only test cannot catch that. This static source check
  // keeps the enum, the preload whitelist, and the main-process registrations
  // in sync so a new debug command cannot silently break the Electron path
  // (e.g., asyncgetDebugStatus, which powers late-mount hydration).
  it("whitelists every debug command in preload.ts and registers its main-process handler", function () {
    const debugCommands = Object.values(AppServiceProxyCommands).filter(
      (c) => c.startsWith("debug") || c.startsWith("getDebug")
    );

    expect(debugCommands.length).to.be.greaterThan(0);

    const preloadSource = fs.readFileSync(TestPaths.appRoot + "src/electron/preload.ts", "utf8");
    const handlerSource = fs.readFileSync(TestPaths.appRoot + "src/electron/DedicatedServerCommandHandler.ts", "utf8");

    for (const command of debugCommands) {
      const channel = "async" + command;
      expect(preloadSource, `preload.ts is missing a case for ${channel}`).to.include(`case "${channel}":`);
      expect(handlerSource, `DedicatedServerCommandHandler.ts does not register ${channel}`).to.include(
        `this._ipcMain.handle("${channel}"`
      );
    }
  });
});
