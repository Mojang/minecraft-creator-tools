// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * How DedicatedServer attaches its MinecraftDebugClient to a debug endpoint
 * (a MockMinecraftDebugServer on loopback) and recovers or stops: reattach
 * after another debugger releases the endpoint, concurrent reattach callers,
 * recovery from a transport failure, cancellation of a superseded attach,
 * typed passcode rejection vs. external ownership, reconnect after a
 * handshake timeout, and stop canceling armed reconnects and retry loops.
 *
 * Servers and their clients use FAST_SERVER_TIMINGS / FAST_CLIENT_TIMINGS
 * (tens of milliseconds instead of the 2-15 second production windows).
 * Races that depend on WHICH attempt dials first are driven by waiting for
 * the client to park in its retry backoff, not by sleeping.
 */

import { expect } from "chai";
import { ProtocolVersion } from "../debugger/IMinecraftDebugProtocol";
import { DebuggerFailureKind, DebuggerLifecycleStage } from "../debugger/DebuggerLifecycle";
import DebugPortRegistry from "../debugger/DebugPortRegistry";
import MinecraftDebugClient from "../debugger/MinecraftDebugClient";
import { DedicatedServerStatus } from "../local/DedicatedServer";
import {
  DebugTestScope,
  FAST_CLIENT_RETRY_WINDOW_MS,
  FAST_CLIENT_TIMINGS,
  getFreeDebugPorts,
  getFreePort,
  waitOutWindow,
  waitUntil,
  writeLine,
} from "./DebugTestHelpers";

/** True while the client's connect() loop is parked in its retry backoff. */
function isInRetryBackoff(client: MinecraftDebugClient | undefined): boolean {
  return client !== undefined && (client as any)._connectBackoffCancel !== undefined;
}

describe("DedicatedServer debug attach", function () {
  let scope: DebugTestScope;

  beforeEach(function () {
    scope = new DebugTestScope();
  });

  afterEach(async function () {
    await scope.dispose();
  });

  describe("reattach", function () {
    describe("Debug Ownership Classification", function () {
      it("recovers the endpoint via reattach after the other debugger releases it", async function () {
        // Regression for the "Check again" action: fail the first attach
        // (endpoint owned by another debugger), release the endpoint, invoke
        // the server-side reattach, and prove the second attach negotiates.
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        mockServer.singleClientMode = true;

        const { server } = await scope.createServer("reattach-test");
        server.port = mockServer.port - 12; // debugPort = base port + 12

        // Another debugger (the "VS Code" role) owns the endpoint.
        const otherDebugger = await scope.connectClient(mockServer);
        expect(otherDebugger.isConnected).to.be.true;

        // First attach: TCP accepted then closed before the handshake — the
        // failure must latch with its typed reason and leave no live client.
        await server.connectDebugClient();
        await waitUntil(() => server.debugAttachFailure !== undefined, "the first attach to fail");
        expect(server.debugClient?.isConnected ?? false).to.be.false;
        expect(server.debugAttachFailure).to.equal("handshakeFailed");

        // The user stops the other debugger, releasing the endpoint...
        otherDebugger.disconnect();
        await mockServer.waitForClientCount(0);

        // ...and clicks "Check again": reattach must clear the latch, discard
        // the stale client, and complete a real protocol negotiation.
        const result = await server.reattachDebugClient();

        expect(result.connected, "reattach must connect after the endpoint is released").to.be.true;
        expect(result.ownership).to.equal("attachedByMct");
        expect(server.debugClient?.isConnected).to.be.true;
        expect(server.debugClient?.sessionInfo.protocolVersion).to.equal(ProtocolVersion.SupportEmptyTabs);
        expect(server.debugAttachFailure).to.be.undefined;
        expect(server.debugOwnership).to.equal("attachedByMct");

        // Reattach while already attached must keep the session, not drop it.
        const again = await server.reattachDebugClient();
        expect(again.connected).to.be.true;
        expect(server.debugClient?.isConnected).to.be.true;
      });

      it("shares one in-flight reattach across concurrent callers and honors the full handshake window", async function () {
        // The reattach waits out the client's whole handshake window: a
        // negotiation that is slow but inside the window is VALID and must be
        // reported as connected (a shorter internal deadline would misreport
        // it as disconnected). Scaled down: a 150 ms negotiation inside a
        // 600 ms window, with no extra settle slack.
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        mockServer.protocolEventDelayMs = 150;

        const { server } = await scope.createServer("slow-handshake-test", {
          timings: { reattachSettleSlackMs: 0, debugClient: { ...FAST_CLIENT_TIMINGS, handshakeTimeoutMs: 600 } },
        });
        server.port = mockServer.port - 12; // debugPort = base port + 12

        // Concurrent callers (e.g., a double-clicked retry, or two panels)
        // must share the single in-flight attempt and both receive its
        // settled outcome - not a premature state snapshot.
        const [first, second] = await Promise.all([server.reattachDebugClient(), server.reattachDebugClient()]);

        expect(first.connected, "slow-but-valid handshake must be reported as connected").to.be.true;
        expect(second.connected, "concurrent caller must receive the shared settled outcome").to.be.true;
        expect(first.ownership).to.equal("attachedByMct");
        expect(second.ownership).to.equal("attachedByMct");
        expect(mockServer.totalConnectionCount, "concurrent reattach must not open a second connection").to.equal(1);
      });

      it("recovers from an initial connectFailed state via reattach once the listener appears", async function () {
        // Regression for the neutral "Retry connection" action: a transport-
        // level failure (nothing listening yet) latches as retryable
        // "unknown", and the same server-side reattach must recover it.
        const port = await getFreePort();
        const { server } = await scope.createServer("connectfailed-test");
        server.port = port - 12; // debugPort = base port + 12

        // A mounted panel learns about attach failures only through
        // onDebugDisconnected - the client itself never dispatches it for a
        // TCP-level failure (it errors before ever reaching Connecting from
        // the subscriber's perspective), so the server must broadcast the
        // terminal state or panels stay on "Connecting..." forever.
        let disconnectedReason: string | undefined;
        server.onDebugDisconnected.subscribe((_server, reason) => {
          disconnectedReason = reason;
        });

        // Nothing listening: the initial attach exhausts its (fast) retries.
        await server.connectDebugClient();

        expect(server.debugClient).to.be.undefined;
        expect(server.debugAttachFailure).to.equal("connectFailed");
        expect(server.debugOwnership).to.equal("unknown");
        expect(disconnectedReason, "initial TCP attach failure must notify mounted panels").to.not.be.undefined;

        // The listener comes up (e.g., BDS finished starting)...
        await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs, port: port });

        // ...and retrying must clear the latch and negotiate a session.
        const result = await server.reattachDebugClient();

        expect(result.connected, "reattach must recover from an initial connectFailed state").to.be.true;
        expect(result.ownership).to.equal("attachedByMct");
        expect(server.debugAttachFailure).to.be.undefined;
      });

      it("cancels an in-flight automatic attach superseded by reattach so it cannot affect the replacement", async function () {
        // Regression for the reattach-vs-dialing race: an automatic attach
        // (client A) is mid-dial when a reattach discards it and creates
        // client B. A's dial must be CANCELLED - if it survives, A connects
        // first, consumes Minecraft's single-client endpoint (singleClientMode
        // below), its orphaned callbacks mutate/clear the shared client state,
        // and B falsely reports an external-owner/handshake failure.
        const port = await getFreePort();
        const { server } = await scope.createServer("reattach-race-test", {
          // Both clients park in a 50 ms backoff after their refused first dial.
          timings: { debugClient: { ...FAST_CLIENT_TIMINGS, connectRetryBaseDelayMs: 50 } },
        });
        server.port = port - 12; // debugPort = base port + 12

        // Client A: automatic attach; its first dial is refused (nothing is
        // listening yet), parking it in its retry backoff - a paused, resumable dial.
        const attachA = server.connectDebugClient();
        const clientA = server.debugClient;
        await waitUntil(() => isInRetryBackoff(clientA), "client A to park in its retry backoff");

        // Reattach discards A mid-dial and starts client B, which also parks.
        const reattachPromise = server.reattachDebugClient();
        await waitUntil(
          () => server.debugClient !== clientA && isInRetryBackoff(server.debugClient),
          "replacement client B to park in its retry backoff"
        );

        // The endpoint comes up while both dials would still be pending. A's
        // next retry is due BEFORE B's - if A wasn't cancelled, A wins the
        // endpoint and B gets the accept-then-close busy signature.
        const mockServer = await scope.startMockServer({
          protocolVersion: ProtocolVersion.SupportEmptyTabs,
          port: port,
        });
        mockServer.singleClientMode = true;

        const result = await reattachPromise;
        await attachA;

        expect(result.connected, "reattach's client must win the endpoint, not the discarded dial").to.be.true;
        expect(result.ownership).to.equal("attachedByMct");
        expect(server.debugClient?.isConnected).to.be.true;
        expect(server.debugAttachFailure).to.be.undefined;
        expect(mockServer.totalConnectionCount, "the discarded client's dial must never reach the endpoint").to.equal(
          1
        );

        // Let any orphaned completion window elapse: A must not clear or
        // mutate the state that now belongs to B.
        await waitOutWindow(FAST_CLIENT_RETRY_WINDOW_MS);
        expect(server.debugClient?.isConnected, "discarded client must not clear the replacement").to.be.true;
        expect(server.debugAttachFailure).to.be.undefined;
        expect(server.debugOwnership).to.equal("attachedByMct");
      });

      it("a typed passcode rejection does not classify as external ownership", async function () {
        // Regression: the passcode rejection lands as a pre-handshake
        // disconnect, so the client records the generic accept-then-close
        // signature (handshakeFailed). Copied into the server's
        // attach-failure latch while the listener is CONFIRMED,
        // deriveDebugOwnership read that as "another debugger owns the
        // endpoint" - the panel then paired the real passcode failure with
        // the wrong stop-the-other-debugger instruction. A typed rejection
        // (passcode, protocol mismatch, settings) must clear the latch:
        // Minecraft explained the refusal, it is not contention evidence.
        const debugPort = await getFreeDebugPorts();
        const { server } = await scope.createServer("passcode-own-test");
        server.port = debugPort - 12; // preferred debug port = base port + 12
        server.debuggerEnabled = true;
        server.debuggerStreamingEnabled = true;
        server.debugOutboundConnect = false; // inbound listen flow

        const commands: string[] = [];
        (server as any).runCommand = async (command: string) => {
          commands.push(command);
        };

        const stdout = scope.attachOutput(server);
        await writeLine(server, stdout, "Server started.");

        // The listen command is issued after the (injected) listen delay.
        await waitUntil(() => commands.includes(`script debugger listen ${debugPort}`), "the listen command");

        // BDS's listener demands a passcode the client does not have. BDS
        // confirms the listener, then MCT dials.
        const bds = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs, port: debugPort });
        bds.requirePasscode = true;

        await writeLine(server, stdout, `Debugger listening on port ${debugPort}`);
        await waitUntil(
          () => server.debuggerLifecycle.stage === DebuggerLifecycleStage.failed,
          "the passcode rejection must fail the lifecycle"
        );

        expect(server.debuggerLifecycle.failureKind).to.equal(DebuggerFailureKind.passcode);
        expect(server.debugAttachFailure, "a typed rejection must clear the attach-failure latch").to.be.undefined;
        expect(server.debugOwnership, "a typed rejection must not read as external ownership").to.not.equal(
          "attachedExternally"
        );
        expect(server.getDebugSlotConfig().debugOwnership).to.not.equal("attachedExternally");
      });
    });
  });

  describe("Handshake timeout recovery", function () {
    /**
     * A missing ProtocolEvent within the handshake window proves only that
     * the peer was slow or silent (overloaded BDS, contended endpoint) - not
     * that an incompatible protocol version was observed. It must therefore
     * classify as the retryable handshakeTimeout kind and flow into the
     * automatic reconnect path, not the permanent protocolMismatch failure.
     * This exercises the full loop: slow first handshake -> timeout ->
     * scheduled reconnect -> successful second handshake.
     */
    it("reconnects and completes the handshake after a slow first attempt", async function () {
      // The endpoint accepts the connection but stays SILENT on the first
      // attempt - the handshake-timeout signature.
      const mockServer = await scope.startMockServer();
      mockServer.sendProtocolEventOnConnect = false;

      // The mock occupies the port, so real reservation probing would skip
      // it; hand out the port directly.
      scope.replace(DebugPortRegistry, "reserve", async () => ({ port: mockServer.port, token: -1 }));
      scope.replace(DebugPortRegistry, "release", () => {});

      const { server } = await scope.createServer("handshake-timeout-test", {
        // The test starts the listener itself, so keep the automatic
        // listen-delay timer out of the way.
        timings: { debugListenDelayMs: 60000, debugClient: { ...FAST_CLIENT_TIMINGS, handshakeTimeoutMs: 50 } },
      });
      server.debugOutboundConnect = false; // these tests exercise the legacy inbound listen flow
      server.port = mockServer.port - 12; // debugPort = base port + 12
      (server as any).runCommand = async () => {};

      const stdout = scope.attachOutput(server);

      const stagesSeen: DebuggerLifecycleStage[] = [];
      server.debuggerLifecycle.onStageChanged.subscribe((_tracker, data) => {
        stagesSeen.push(data.stage);

        // ...the peer recovers before the reconnect backoff elapses.
        if (data.stage === DebuggerLifecycleStage.reconnecting) {
          mockServer.sendProtocolEventOnConnect = true;
        }
      });

      // Reach a live run, bring the listener up, and start the client.
      await writeLine(server, stdout, "Server started.");
      expect(server.status).to.equal(DedicatedServerStatus.started);

      await server.startDebuggerListener();
      server.handleDebuggerListening(`Debugger listening on port ${mockServer.port}`);

      // The first attempt connects but its handshake times out; the
      // scheduled reconnect then completes the handshake.
      await waitUntil(
        () => server.debuggerLifecycle.stage === DebuggerLifecycleStage.connected,
        "the retry must complete the handshake"
      );

      expect(stagesSeen, "a handshake timeout must schedule a reconnect, not fail permanently").to.include(
        DebuggerLifecycleStage.reconnecting
      );
      expect(server.debugClient?.isConnected).to.be.true;
      expect(stagesSeen, "a handshake timeout must never classify as a permanent failure").to.not.include(
        DebuggerLifecycleStage.failed
      );
    });
  });

  describe("Stop cancels debugger work", function () {
    /**
     * Deferred regressions for the graceful-stop window: #status stays
     * "started" from the stop request until the BDS process exits, so status
     * checks alone cannot keep armed reconnect timers or in-flight TCP retry
     * loops from acting after a stop. Each test induces pending debugger work,
     * begins the stop (cancelDebuggerWork - invoked by stopServer the moment
     * a stop is requested), lets the deferred work's (injected) schedule
     * elapse, and proves no later connection or stage transition occurs.
     */

    it("stop during the reconnect backoff cancels the armed reconnect", async function () {
      // Nothing must ever connect to the debug endpoint after the stop.
      const mockServer = await scope.startMockServer();

      const { server } = await scope.createServer("stop-backoff-test", {
        timings: { debugListenDelayMs: 100, debugReconnectBaseDelayMs: 50 },
      });
      server.debugOutboundConnect = false; // these tests exercise the legacy inbound listen flow
      server.port = mockServer.port - 12; // debugPort = base port + 12

      // Persisted settings allow debugging, so setup arms the listen-delay
      // timer right after it publishes the values it read.
      (server.properties as any).readPersistedAllowInboundScriptDebugging = async () => true;
      (server.properties as any).readPersistedAllowOutboundScriptDebugging = async () => true;

      const stdout = scope.attachOutput(server);

      // Simulate BDS reaching "Server started." - the run state during
      // which a graceful stop leaves #status at "started".
      await writeLine(server, stdout, "Server started.");
      expect(server.status).to.equal(DedicatedServerStatus.started);
      await waitUntil(
        () => server.getDebugDiagnostics().inboundScriptDebuggingEnabled === true,
        "setup to arm the listen-delay timer"
      );

      // A debugger drop arms a reconnect...
      (server as any).scheduleDebugReconnect(DebuggerFailureKind.prematureClose, "test-induced drop");
      expect(server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.reconnecting);

      // ...and the user stops the server before the backoff elapses.
      server.cancelDebuggerWork("server stop requested");
      expect(server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.stopping);

      const transitionsAfterStop: DebuggerLifecycleStage[] = [];
      server.debuggerLifecycle.onStageChanged.subscribe((_tracker, data) => {
        transitionsAfterStop.push(data.stage);
      });

      // Elapse the armed reconnect backoff (50 ms) AND the listen-delay
      // timer setup armed (100 ms), with margin.
      await waitOutWindow(200);

      expect(transitionsAfterStop, "no stage transition may occur after stop begins").to.deep.equal([]);
      expect(server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.stopping);
      expect(mockServer.totalConnectionCount, "no debug connection may occur after stop begins").to.equal(0);
    });

    it("stop during the TCP retry loop aborts the pending attempt", async function () {
      const port = await getFreePort();
      const { server } = await scope.createServer("stop-tcpretry-test");
      server.debugOutboundConnect = false; // these tests exercise the legacy inbound listen flow
      server.port = port - 12; // debugPort = base port + 12

      // Nothing is listening yet, so connectDebugClient enters its TCP retry
      // loop; wait until it is parked between dials.
      const connectPromise = server.connectDebugClient();
      await waitUntil(() => isInRetryBackoff(server.debugClient), "the TCP retry loop to back off");
      expect(server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.connectingTcp);

      // Stop begins mid-retry...
      server.cancelDebuggerWork("server stop requested");
      expect(server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.stopping);

      const transitionsAfterStop: DebuggerLifecycleStage[] = [];
      server.debuggerLifecycle.onStageChanged.subscribe((_tracker, data) => {
        transitionsAfterStop.push(data.stage);
      });

      // ...then the endpoint comes up, as it would when the server restarts.
      // The canceled attempt must not attach to it and take its single slot.
      const mockServer = await scope.startMockServer({ port: port });

      // Cover the canceled loop's whole remaining dial schedule.
      await connectPromise;
      await waitOutWindow(FAST_CLIENT_RETRY_WINDOW_MS);

      expect(mockServer.totalConnectionCount, "canceled TCP retry must never attach").to.equal(0);
      expect(transitionsAfterStop, "no stage transition may occur after stop begins").to.deep.equal([]);
      expect(server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.stopping);
    });
  });
});
