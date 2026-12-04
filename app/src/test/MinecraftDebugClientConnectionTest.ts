// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * MinecraftDebugClient connection lifecycle against a real loopback socket:
 * state, the TCP retry loop and its cancellation, the ProtocolEvent
 * handshake window, transport-level attach failures and how they classify
 * as debug ownership, disconnect handling, and socket identity across
 * reconnects.
 *
 * Clients use FAST_CLIENT_TIMINGS (same retry shape as production, scaled to
 * milliseconds), so no case waits out the real 15-second retry schedule or
 * 10-second handshake window; DebugTimingDefaultsTest pins the production
 * defaults. The mock endpoint is stubs/debugger/MockMinecraftDebugServer on an
 * ephemeral port.
 */

import { expect, assert } from "chai";
import { Socket, createServer } from "net";
import MinecraftDebugClient from "../debugger/MinecraftDebugClient";
import { DebugConnectionState, IStatData, ProtocolVersion } from "../debugger/IMinecraftDebugProtocol";
import { deriveDebugOwnership } from "../debugger/DiagnosticsSchemaUtilities";
import {
  DebugTestScope,
  FAST_CLIENT_RETRY_WINDOW_MS,
  FAST_CLIENT_TIMINGS,
  getFreePort,
  waitForConnected,
  waitForEvent,
  waitOutWindow,
  waitUntil,
} from "./DebugTestHelpers";

describe("Debug client connection", function () {
  let scope: DebugTestScope;

  beforeEach(function () {
    scope = new DebugTestScope();
  });

  afterEach(async function () {
    await scope.dispose();
  });

  describe("MinecraftDebugClient", function () {
    describe("Connection State Management", function () {
      it("should start in disconnected state", function () {
        const client = new MinecraftDebugClient();
        expect(client.state).to.equal(DebugConnectionState.Disconnected);
        expect(client.isConnected).to.be.false;
      });

      it("should have valid session info when disconnected", function () {
        const client = new MinecraftDebugClient();
        const sessionInfo = client.sessionInfo;

        expect(sessionInfo.state).to.equal(DebugConnectionState.Disconnected);
        expect(sessionInfo.protocolVersion).to.equal(ProtocolVersion.Unknown);
        expect(sessionInfo.host).to.equal("localhost");
        expect(sessionInfo.port).to.equal(19144);
      });

      it("should throw when connecting while already connected", async function () {
        const mockServer = await scope.startMockServer();
        const client = scope.createClient();
        await client.connect("localhost", mockServer.port);

        try {
          await client.connect("localhost", mockServer.port);
          assert.fail("Should have thrown");
        } catch (e: any) {
          expect(e.message).to.include("Already connected");
        }
      });
    });

    describe("Connection Retry Logic", function () {
      it("should retry connection on failure", async function () {
        const port = await getFreePort();
        const client = scope.createClient();
        const startTime = Date.now();

        try {
          // Nothing listens on this port: every dial is refused.
          await client.connect("localhost", port);
          assert.fail("Should have thrown");
        } catch (e: any) {
          const elapsed = Date.now() - startTime;

          // All five attempts ran, separated by the full exponential backoff
          // (10 + 20 + 40 + 80 ms with the fast timings).
          expect(elapsed, "connect() must back off between its attempts").to.be.at.least(FAST_CLIENT_RETRY_WINDOW_MS);
          expect(e.message).to.include("Failed to connect");
          expect(e.message).to.include(String(port));
          expect(e.message).to.include(`after ${FAST_CLIENT_TIMINGS.connectAttempts} attempts`);
        }

        expect(client.state).to.equal(DebugConnectionState.Error);

        // Transport-level failure (nothing listening: listener not ready,
        // refused, firewall) must carry the typed "connectFailed" reason and
        // must NOT classify as external ownership - even if the 10-second
        // fallback (listenerConfirmed=false) or a real confirmation
        // (listenerConfirmed=true) said the listener should be up.
        expect(client.lastAttachFailure).to.equal("connectFailed");
        for (const listenerConfirmed of [false, true]) {
          expect(
            deriveDebugOwnership({
              clientConnected: false,
              attachFailure: client.lastAttachFailure,
              listenerConfirmed: listenerConfirmed,
              debuggerEnabled: true,
              streamingEnabled: true,
            }),
            `connectFailed with listenerConfirmed=${listenerConfirmed}`
          ).to.equal("unknown");
        }
      });

      it("disconnect during the retry loop cancels the attempt before a socket is assigned", async function () {
        // Deferred regression: cancel while the TCP retry/backoff is pending,
        // THEN bring the endpoint up. The dead attempt must never dial it.
        const port = await getFreePort();
        // A long backoff keeps the loop parked between dials while the test acts.
        const client = scope.createClient({ ...FAST_CLIENT_TIMINGS, connectRetryBaseDelayMs: 50 });
        let rejectionMessage = "";

        const connectPromise = client.connect("localhost", port).catch((e: any) => {
          rejectionMessage = e?.message ? String(e.message) : String(e);
        });

        // The first dial was refused and the loop is sleeping before its retry.
        await waitUntil(() => (client as any)._connectBackoffCancel !== undefined, "the retry backoff to begin");
        client.disconnect();

        // The endpoint comes up AFTER the cancel (as it would when a server
        // restarts); a live attempt would dial it on its next retry.
        const mockServer = await scope.startMockServer({ port: port });

        await connectPromise;

        // Cover the window where the canceled loop's later dials would land.
        await waitOutWindow(100);

        expect(rejectionMessage, "connect() must settle as canceled").to.include("canceled");
        expect(client.state).to.equal(DebugConnectionState.Disconnected);
        expect(mockServer.totalConnectionCount, "no later connection may occur after disconnect").to.equal(0);
      });

      it("should successfully connect to mock server", async function () {
        const mockServer = await scope.startMockServer();
        const client = scope.createClient();

        const connected = waitForEvent(client.onConnected, "onConnected");
        await client.connect("localhost", mockServer.port);
        await connected;

        expect(client.state).to.equal(DebugConnectionState.Connected);
      });

      it("disconnect during a pending TCP dial destroys the dialing socket immediately", async function () {
        // Deferred regression: cancel while the TCP dial itself is IN FLIGHT
        // (SYN sent, no reply yet). Generation invalidation alone cannot
        // reach this socket - it is only assigned to _socket after the dial
        // succeeds - so without an explicit destroy the obsolete dial could
        // still complete its handshake and briefly consume Minecraft's
        // single-client debugger slot before the generation check released
        // it. 192.0.2.1 (TEST-NET-1, RFC 5737) never answers, keeping the
        // dial pending until the per-attempt timeout.
        const client = scope.createClient({ ...FAST_CLIENT_TIMINGS, connectAttemptTimeoutMs: 5000 });
        let rejectionMessage = "";

        const connectPromise = client.connect("192.0.2.1", 19144).catch((e: any) => {
          rejectionMessage = e?.message ? String(e.message) : String(e);
        });

        // Grab the retained in-flight dial socket.
        await waitUntil(
          () => (client as any)._pendingDialSocket !== undefined,
          "the in-flight dial socket to be retained for cancellation"
        );
        const pendingSocket: { destroyed: boolean } = (client as any)._pendingDialSocket;

        const disconnectAt = Date.now();
        client.disconnect();

        // The dial dies NOW - not whenever it would have settled on its own.
        expect(pendingSocket.destroyed, "disconnect must destroy the pending dial socket").to.equal(true);

        // And the canceled connect() settles promptly instead of waiting out
        // the per-attempt timeout plus backoff windows.
        await connectPromise;
        expect(Date.now() - disconnectAt, "canceled connect() must settle promptly").to.be.lessThan(1000);
        expect(rejectionMessage, "connect() must settle as canceled").to.include("canceled");
        expect(client.state).to.equal(DebugConnectionState.Disconnected);
      });

      it("disconnect during the retry backoff interrupts the sleep instead of waiting it out", async function () {
        // Regression: the backoff sleep was a plain setTimeout promise, so a
        // cancellation arriving mid-sleep still waited out the remaining
        // window (up to 16s at the later attempts) before the post-sleep
        // generation check aborted. disconnect() now resolves the pending
        // sleep immediately.
        const port = await getFreePort();
        // A 5-second backoff: waiting it out instead of interrupting it would
        // blow the 500 ms bound below.
        const client = scope.createClient({ ...FAST_CLIENT_TIMINGS, connectRetryBaseDelayMs: 5000 });
        let rejectionMessage = "";

        // Nothing listens on this port: the first dial fails in milliseconds
        // and the loop enters its backoff sleep.
        const connectPromise = client.connect("127.0.0.1", port).catch((e: any) => {
          rejectionMessage = e?.message ? String(e.message) : String(e);
        });

        await waitUntil(() => (client as any)._connectBackoffCancel !== undefined, "the retry backoff to begin");

        const disconnectAt = Date.now();
        client.disconnect();
        await connectPromise;

        expect(Date.now() - disconnectAt, "cancellation must interrupt the backoff sleep").to.be.lessThan(500);
        expect(rejectionMessage, "connect() must settle as canceled").to.include("canceled");
        expect(client.state).to.equal(DebugConnectionState.Disconnected);
      });
    });

    describe("Protocol Handshake", function () {
      it("should receive and process ProtocolEvent", async function () {
        const mockServer = await scope.startMockServer({
          protocolVersion: ProtocolVersion.SupportBreakpointsAsRequest,
        });
        const client = scope.createClient();

        const protocolEvent = waitForEvent(client.onProtocol, "onProtocol");
        await client.connect("localhost", mockServer.port);
        const event = await protocolEvent;

        expect(event.version).to.equal(ProtocolVersion.SupportBreakpointsAsRequest);
      });

      it("should timeout if no ProtocolEvent received, destroying the socket so the endpoint frees up", async function () {
        // singleClientMode makes a leak observable: if the timed-out socket
        // were dereferenced without destroy(), the server would still count
        // one attached client and every subsequent attach would be
        // accepted-then-closed - the exact regression this guards against.
        const mockServer = await scope.startMockServer();
        mockServer.sendProtocolEventOnConnect = false;
        mockServer.singleClientMode = true;

        const client = scope.createClient({ ...FAST_CLIENT_TIMINGS, handshakeTimeoutMs: 50 });
        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected after the handshake timeout");

        await client.connect("localhost", mockServer.port);
        await mockServer.waitForClientCount(1);

        // Remain silent through the (injected) handshake window.
        const disconnectReason = await disconnected;

        expect(client.state).to.not.equal(DebugConnectionState.Connected);
        expect(disconnectReason).to.include("handshake timeout");
        expect(client.lastAttachFailure).to.equal("handshakeFailed");

        // The timed-out socket must be destroyed, not just dropped: the
        // server's view of its client count must return to zero before
        // another attach is attempted.
        await mockServer.waitForClientCount(0);

        // With the endpoint free again, a fresh attach must fully negotiate.
        mockServer.sendProtocolEventOnConnect = true;
        const retryClient = scope.createClient();
        await retryClient.connect("localhost", mockServer.port);
        await waitForConnected(retryClient);

        expect(retryClient.isConnected, "retry attach must succeed once the leaked socket is gone").to.be.true;
      });
    });

    describe("Debug Ownership Classification", function () {
      /**
       * "attachedExternally" must rest on POSITIVE contention evidence - a
       * confirmed listener whose socket accepts and then closes before the
       * ProtocolEvent handshake (Minecraft's single-client busy signature).
       * These tests drive the REAL client against real sockets so the typed
       * failure reasons come from actual transport behavior, then assert how
       * deriveDebugOwnership classifies them.
       */

      it("reports handshakeFailed when the socket is accepted but closed before ProtocolEvent", async function () {
        // Raw TCP endpoint that accepts and immediately closes - the shape of
        // a busy endpoint, but WITHOUT listener confirmation it stays unknown.
        const server = createServer((socket) => socket.destroy());
        await new Promise<void>((resolve) => server.listen(0, "localhost", () => resolve()));
        scope.defer(() => new Promise<void>((resolve) => server.close(() => resolve())));
        const port = (server.address() as { port: number }).port;

        const client = scope.createClient();
        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected after the accept-then-close");
        await client.connect("localhost", port);
        await disconnected;

        expect(client.isConnected).to.be.false;
        expect(client.lastAttachFailure).to.equal("handshakeFailed");

        expect(
          deriveDebugOwnership({
            clientConnected: false,
            attachFailure: client.lastAttachFailure,
            listenerConfirmed: false,
            debuggerEnabled: true,
            streamingEnabled: true,
          }),
          "handshake close without listener confirmation is not ownership evidence"
        ).to.equal("unknown");
      });

      it("classifies a genuine single-client conflict as attachedExternally", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        mockServer.singleClientMode = true;

        // First debugger (the "VS Code" role) attaches and owns the endpoint.
        const otherDebugger = await scope.connectClient(mockServer);
        expect(otherDebugger.isConnected).to.be.true;

        // MCT's attach attempt: TCP accepted, then closed before handshake.
        const mctClient = scope.createClient();
        const disconnected = waitForEvent(mctClient.onDisconnected, "onDisconnected for the contended attach");
        await mctClient.connect("localhost", mockServer.port);
        await disconnected;

        expect(mctClient.isConnected).to.be.false;
        expect(mctClient.lastAttachFailure).to.equal("handshakeFailed");

        // Confirmed listener + accepted-then-closed socket = positive evidence.
        expect(
          deriveDebugOwnership({
            clientConnected: false,
            attachFailure: mctClient.lastAttachFailure,
            listenerConfirmed: true,
            debuggerEnabled: true,
            streamingEnabled: true,
          })
        ).to.equal("attachedExternally");

        // The attached debugger itself still classifies as attachedByMct.
        expect(
          deriveDebugOwnership({
            clientConnected: otherDebugger.isConnected,
            attachFailure: undefined,
            listenerConfirmed: true,
            debuggerEnabled: true,
            streamingEnabled: true,
          })
        ).to.equal("attachedByMct");
      });

      it("reports unattached only when no attempt has failed and streaming is enabled", function () {
        expect(
          deriveDebugOwnership({
            clientConnected: false,
            attachFailure: undefined,
            listenerConfirmed: false,
            debuggerEnabled: true,
            streamingEnabled: true,
          })
        ).to.equal("unattached");

        expect(
          deriveDebugOwnership({
            clientConnected: false,
            attachFailure: undefined,
            listenerConfirmed: false,
            debuggerEnabled: false,
            streamingEnabled: false,
          })
        ).to.equal("unknown");
      });
    });

    describe("Disconnect Handling", function () {
      it("should handle server disconnect gracefully", async function () {
        const mockServer = await scope.startMockServer();
        const client = await scope.connectClient(mockServer);

        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected after the server stops");

        // Stop the server to simulate disconnect
        await mockServer.stop();
        await disconnected;

        expect(client.state).to.equal(DebugConnectionState.Disconnected);
      });

      it("should update sessionInfo.errorMessage on disconnect", async function () {
        const mockServer = await scope.startMockServer();
        const client = await scope.connectClient(mockServer);

        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected after the server stops");

        // Stop the server to trigger error
        await mockServer.stop();
        await disconnected;

        const sessionInfo = client.sessionInfo;
        expect(sessionInfo.errorMessage).to.not.be.undefined;
      });

      it("should allow reconnection after disconnect", async function () {
        const mockServer = await scope.startMockServer();
        const client = await scope.connectClient(mockServer);

        client.disconnect();
        expect(client.state).to.equal(DebugConnectionState.Disconnected);

        // Reconnect
        await client.connect("localhost", mockServer.port);
        await waitForConnected(client);

        expect(client.isConnected).to.be.true;
      });
    });
  });

  describe("Session Info Export", function () {
    it("should provide complete session info for HTTP API", async function () {
      const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportProfilerCaptures });
      const client = await scope.connectClient(mockServer);

      // Send some stats to update lastStatTick with proper IStatData structure
      const testStat: IStatData = {
        name: "TestStat",
        parent_name: "",
        id: "test_stat",
        full_id: "test_stat",
        parent_id: "",
        parent_full_id: "",
        values: [42],
        children_string_values: [],
        should_aggregate: false,
        tick: 100,
      };
      const stats = waitForEvent(client.onStats, "onStats");
      mockServer.sendStatEvent(100, [testStat]);
      await stats;

      const sessionInfo = client.sessionInfo;

      // Verify all fields expected by ISlotConfig are present
      expect(sessionInfo).to.have.property("state");
      expect(sessionInfo).to.have.property("protocolVersion");
      expect(sessionInfo).to.have.property("lastStatTick");
      expect(sessionInfo).to.have.property("host");
      expect(sessionInfo).to.have.property("port");
      expect(sessionInfo).to.have.property("plugins");
      expect(sessionInfo).to.have.property("capabilities");

      expect(sessionInfo.state).to.equal(DebugConnectionState.Connected);
      expect(sessionInfo.protocolVersion).to.equal(ProtocolVersion.SupportProfilerCaptures);
      expect(sessionInfo.lastStatTick).to.equal(100);
    });

    it("should map connection state to readable string", function () {
      function getConnectionStateString(state: DebugConnectionState): string {
        switch (state) {
          case DebugConnectionState.Disconnected:
            return "disconnected";
          case DebugConnectionState.Connecting:
            return "connecting";
          case DebugConnectionState.Connected:
            return "connected";
          case DebugConnectionState.Error:
            return "error";
          default:
            return "unknown";
        }
      }

      expect(getConnectionStateString(DebugConnectionState.Disconnected)).to.equal("disconnected");
      expect(getConnectionStateString(DebugConnectionState.Connecting)).to.equal("connecting");
      expect(getConnectionStateString(DebugConnectionState.Connected)).to.equal("connected");
      expect(getConnectionStateString(DebugConnectionState.Error)).to.equal("error");
    });
  });

  describe("Socket identity across reconnect", function () {
    it("a stale socket's delayed close cannot tear down the replacement session", function () {
      // Regression: session socket handlers were not identity-gated and a
      // torn-down socket's listeners stayed attached. Node defers "close" to
      // a later tick, so after disconnect-then-reconnect, old socket A's
      // buffered close arrived while replacement socket B was mid-handshake:
      // _handleDisconnect() destroyed this._socket - by then B - and killed
      // the replacement session.
      const client = new MinecraftDebugClient();
      const anyClient = client as any;

      const disconnects: string[] = [];
      client.onDisconnected.subscribe((_c, reason) => disconnects.push(reason));

      const socketA = new Socket();
      const socketB = new Socket();

      // A session on socket A...
      anyClient._state = DebugConnectionState.Connecting;
      anyClient._beginSession(socketA);

      // ...is torn down (the teardown detaches A's listeners)...
      anyClient.disconnectWithError("Inert test teardown of socket A");
      expect(disconnects).to.have.length(1);

      // ...and a replacement session begins its handshake on socket B.
      anyClient._state = DebugConnectionState.Connecting;
      anyClient._beginSession(socketB);

      // A's deferred close arrives late: the replacement must be untouched.
      socketA.emit("close");

      expect(anyClient._state, "the replacement session must stay in its handshake").to.equal(
        DebugConnectionState.Connecting
      );
      expect(socketB.destroyed, "the replacement socket must not be destroyed").to.equal(false);
      expect(disconnects, "no second disconnect may be dispatched").to.have.length(1);

      // B's OWN close still ends the session normally.
      socketB.emit("close");
      expect(disconnects).to.deep.equal(["Inert test teardown of socket A", "Socket closed"]);
    });

    it("a superseded socket is identity-gated even when its listeners were never detached", function () {
      // Second line of defense behind the teardown detach: with A's
      // listeners still attached, A's events must neither end the session
      // nor feed the parser once B is the active socket.
      const client = new MinecraftDebugClient();
      const anyClient = client as any;

      const disconnects: string[] = [];
      client.onDisconnected.subscribe((_c, reason) => disconnects.push(reason));

      const socketA = new Socket();
      const socketB = new Socket();

      anyClient._state = DebugConnectionState.Connecting;
      anyClient._beginSession(socketA);
      anyClient._beginSession(socketB);

      socketA.emit("close");
      socketA.emit("data", Buffer.from("00000003\n{}\n"));

      expect(anyClient._state, "the active session must stay in its handshake").to.equal(
        DebugConnectionState.Connecting
      );
      expect(socketB.destroyed).to.equal(false);
      expect(disconnects).to.have.length(0);

      client.disconnect();
      expect(disconnects).to.deep.equal(["Client requested disconnect"]);
    });
  });
});
