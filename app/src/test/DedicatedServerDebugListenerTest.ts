// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * DedicatedServer's script-debugger listener flow, in process (no BDS):
 * single-flight, attempt-scoped startup of `script debugger listen`, the
 * streaming-disabled handoff that leaves the socket free for the official
 * debugger extension, and the debugStage notifications that carry the
 * attempted port to web panels and launch profiles.
 *
 * Servers come from DebugTestScope.createServer, which applies
 * FAST_SERVER_TIMINGS (10 ms listen delay instead of 3 s) and releases
 * debugger work, polling, and port reservations after each test. Tests that
 * let the real DebugPortRegistry reserve ports pick free ones with
 * getFreeDebugPorts; the rest stub the registry with controllable promises.
 */

import { expect } from "chai";
import { DebuggerFailureKind, DebuggerLifecycleStage } from "../debugger/DebuggerLifecycle";
import DebugPortRegistry from "../debugger/DebugPortRegistry";
import { DEBUG_PANEL_SUBSCRIPTION_EVENTS } from "../app/IServerNotification";
import DedicatedServer from "../local/DedicatedServer";
import {
  DebugTestScope,
  getFreeDebugPorts,
  getFreePort,
  waitForConnected,
  waitUntil,
  writeLine,
} from "./DebugTestHelpers";

describe("DedicatedServer debug listener", function () {
  let scope: DebugTestScope;

  beforeEach(function () {
    scope = new DebugTestScope();
  });

  afterEach(async function () {
    await scope.dispose();
  });

  describe("Listener startup is single-flight and attempt-scoped", function () {
    /**
     * startDebuggerListener must be single-flight (concurrent Retry/timer
     * entries share one reservation and one listen command) and every
     * completion - pending reservations, the readiness timeout, and BDS
     * confirmation/failure lines - must be tied to the attempt that produced
     * it. These tests resolve reservations in reverse order across superseded
     * attempts and stop mid-reservation, proving stale completions are
     * released/ignored instead of acting on the wrong attempt.
     */

    interface IListenerHarness {
      server: DedicatedServer;
      reserveCalls: number[];
      releasedPorts: (number | undefined)[];
      listenCommands: string[];
      resolveReservation: (index: number, port: number | undefined) => void;
    }

    async function createListenerHarness(name: string): Promise<IListenerHarness> {
      const reserveCalls: number[] = [];
      const releasedPorts: (number | undefined)[] = [];
      const listenCommands: string[] = [];
      const pendingReservations: ((reservation: { port: number; token: number } | undefined) => void)[] = [];

      // Stubbed before the server exists, so the scope restores them after
      // the server's own cleanup has run.
      scope.replace(DebugPortRegistry, "reserve", async (preferredPort: number) => {
        reserveCalls.push(preferredPort);
        return new Promise<{ port: number; token: number } | undefined>((resolve) => pendingReservations.push(resolve));
      });
      scope.replace(DebugPortRegistry, "release", (reservation: { port: number; token: number } | undefined) => {
        releasedPorts.push(reservation?.port);
      });

      const { server } = await scope.createServer(name);
      server.debugOutboundConnect = false; // these tests exercise the legacy inbound listen flow

      // The listen command would otherwise try to write to a nonexistent
      // BDS stdin; capture it instead.
      (server as any).runCommand = async (command: string) => {
        listenCommands.push(command);
      };

      return {
        server: server,
        reserveCalls: reserveCalls,
        releasedPorts: releasedPorts,
        listenCommands: listenCommands,
        // Distinct token per resolved reservation, mirroring the tokenized
        // claims the real registry hands out.
        resolveReservation: (index, port) =>
          pendingReservations[index](port === undefined ? undefined : { port: port, token: 1000 + index }),
      };
    }

    it("concurrent entries share one reservation and one listen command", async function () {
      const harness = await createListenerHarness("listener-singleflight");

      const first = harness.server.startDebuggerListener();
      const second = harness.server.startDebuggerListener();

      harness.resolveReservation(0, 19850);
      await Promise.all([first, second]);

      expect(harness.reserveCalls.length, "only one reservation may be made").to.equal(1);
      expect(
        harness.listenCommands.filter((c) => c.startsWith("script debugger listen")).length,
        "only one listen command may be issued"
      ).to.equal(1);
      expect(harness.server.debugPort).to.equal(19850);
      expect(harness.server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.waitingForReadiness);
    });

    it("stop while the reservation is pending releases it without any later stage transition", async function () {
      const harness = await createListenerHarness("listener-stop-midreserve");

      const startPromise = harness.server.startDebuggerListener();

      // Stop begins while DebugPortRegistry.reserve is still pending.
      harness.server.cancelDebuggerWork("server stop requested");

      const transitionsAfterStop: DebuggerLifecycleStage[] = [];
      harness.server.debuggerLifecycle.onStageChanged.subscribe((_tracker, data) => {
        transitionsAfterStop.push(data.stage);
      });

      harness.resolveReservation(0, 19851);
      await startPromise;

      expect(harness.releasedPorts, "the late reservation must be released").to.include(19851);
      expect(transitionsAfterStop, "no stage transition may occur after stop").to.deep.equal([]);
      expect(harness.server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.stopping);
    });

    it("a rejected listen command unwinds the attempt, releases the reservation, and fails the lifecycle", async function () {
      // Regression: runCommand() reaches streamWrite(), which rejects with
      // EPIPE if BDS exits while the listen command is being delivered. The
      // delay/reconnect timers float startDebuggerListener(), so a rejection
      // would be an unhandled main-process rejection - and it previously left
      // #awaitingDebuggerListening true with the reservation retained,
      // permanently blocking retries.
      const harness = await createListenerHarness("listener-listen-epipe");

      (harness.server as any).runCommand = async () => {
        throw new Error("write EPIPE");
      };

      // Floating callers do not await this promise: it must RESOLVE (the
      // await below would fail the test on a rejection).
      const startPromise = harness.server.startDebuggerListener();

      harness.resolveReservation(0, 19855);
      await startPromise;

      expect(harness.releasedPorts, "the failed attempt's reservation must be released").to.include(19855);
      expect(harness.server.debuggerLifecycle.stage, "the lifecycle must fail, not hang").to.equal(
        DebuggerLifecycleStage.failed
      );
      expect(harness.server.debuggerLifecycle.failureKind).to.equal(DebuggerFailureKind.serverStartup);

      // The unwind must not leave the flow half-armed: a later retry must
      // be able to start a fresh attempt (new reservation) instead of
      // being skipped as "already starting" forever.
      const retryPromise = harness.server.startDebuggerListener();
      expect(harness.reserveCalls.length, "a retry must reach a fresh reservation").to.equal(2);

      harness.resolveReservation(1, undefined);
      await retryPromise;
    });

    it("reverse-order outcomes: the superseded attempt is released, stale BDS lines are ignored", async function () {
      const harness = await createListenerHarness("listener-reverse-order");

      // Attempt A begins; its reservation stays pending...
      const startA = harness.server.startDebuggerListener();

      // ...a restart supersedes it and attempt B begins.
      harness.server.cancelDebuggerWork("supersede attempt A");
      const startB = harness.server.startDebuggerListener();

      // Outcomes resolve in REVERSE order: B first, then A's stale one.
      harness.resolveReservation(1, 19861);
      await startB;
      harness.resolveReservation(0, 19860);
      await startA;

      expect(harness.releasedPorts, "the superseded attempt's late reservation must be released").to.include(19860);
      expect(harness.releasedPorts, "the active attempt's reservation must be kept").to.not.include(19861);
      expect(harness.server.debugPort, "the active attempt's reservation must win").to.equal(19861);
      expect(harness.server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.waitingForReadiness);

      // A stale confirmation for the superseded attempt's port must not
      // complete the active attempt.
      harness.server.handleDebuggerListening("Debugger listening on port 19860");
      expect(harness.server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.waitingForReadiness);

      // The active attempt's own confirmation IS accepted. Nothing listens on
      // 19861, so the client it starts is torn down by the scope cleanup.
      harness.server.handleDebuggerListening("Debugger listening on port 19861");
      expect(harness.server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.connectingTcp);

      // A late failure line after the listener is already up must not tear
      // the attempt down or release its reservation.
      harness.server.handleDebuggerFailedToStart("Failed to start debugger");
      expect(harness.server.debuggerLifecycle.stage).to.not.equal(DebuggerLifecycleStage.failed);
      expect(harness.releasedPorts).to.not.include(19861);
    });

    it("does not rewind an attempt that failed while the listen command write was completing", async function () {
      // Deferred-write regression: BDS can emit "Failed to start debugger"
      // while runCommand()'s stdin write is still completing. The failure
      // handler releases the reservation and fails the lifecycle WITHOUT
      // advancing the attempt id (the attempt settled, it was not
      // superseded), so the post-await continuation used to pass its
      // generation check, rewind the terminal failure to waitingForReadiness,
      // and arm a readiness timeout for the already-settled attempt.
      const port = await getFreeDebugPorts();
      const { server } = await scope.createServer("early-fail-test");
      server.port = port - 12; // preferred debug port = base port + 12
      // These regressions exercise the legacy inbound listen flow.
      server.debugOutboundConnect = false;

      // The failure line lands while the awaited write is completing.
      (server as any).runCommand = async () => {
        server.handleDebuggerFailedToStart("Failed to start debugger: port already in use");
      };

      await server.startDebuggerListener();

      expect(
        server.debuggerLifecycle.stage,
        "the continuation must not overwrite a terminal failure with waitingForReadiness"
      ).to.equal(DebuggerLifecycleStage.failed);
      expect(server.debuggerLifecycle.failureKind).to.equal(DebuggerFailureKind.portOccupied);
      expect(DebugPortRegistry.reservedBy(port), "the failed attempt's reservation stays released").to.be.undefined;
    });

    it("does not rewind an attempt whose readiness was confirmed while the listen command write was completing", async function () {
      // Companion to the early-failure case: an early "Debugger listening"
      // clears #awaitingDebuggerListening and settles the flow (idle here,
      // since streaming is disabled). The continuation must not move the
      // settled flow backward to waitingForReadiness or arm a readiness
      // timeout that would later fail it.
      const port = await getFreeDebugPorts();
      const { server } = await scope.createServer("early-ready-test");
      server.port = port - 12; // preferred debug port = base port + 12
      // These regressions exercise the legacy inbound listen flow.
      server.debugOutboundConnect = false;
      // Settle at "idle" on confirmation instead of dialing a TCP endpoint.
      server.debuggerStreamingEnabled = false;

      // The confirmation lands while the awaited write is completing.
      (server as any).runCommand = async () => {
        server.handleDebuggerListening(`Debugger listening on port ${port}`);
      };

      await server.startDebuggerListener();

      expect(
        server.debuggerLifecycle.stage,
        "the continuation must not move a settled flow back to waitingForReadiness"
      ).to.equal(DebuggerLifecycleStage.idle);
    });

    it("ignores a delayed failure line from a replaced process while the current one awaits readiness", async function () {
      // Deferred regression: stdout lines carry the identity of the stream
      // that produced them. Old process A's stdout can still be draining
      // buffered lines when replacement process B is already awaiting its
      // "Debugger listening" confirmation - A's delayed "Failed to start
      // debugger" must not release B's reservation or fail B's listener, and
      // B's own confirmation must still be accepted afterwards.
      const port = await getFreeDebugPorts();
      const { server } = await scope.createServer("stale-stdout-test");
      server.port = port - 12; // preferred debug port = base port + 12
      (server as any).runCommand = async () => {};
      // Keep the accepted confirmation from dialing a real TCP endpoint - the
      // listener flow then settles at "idle" instead of connecting a client.
      server.debuggerStreamingEnabled = false;

      // Process A's stream attaches first...
      const stdoutA = scope.attachOutput(server);

      // ...then A is replaced (restart): process B's stream attaches, and B's
      // listener attempt reserves the port and awaits confirmation.
      const stdoutB = scope.attachOutput(server);

      await server.startDebuggerListener();
      expect(server.debuggerLifecycle.stage).to.equal(DebuggerLifecycleStage.waitingForReadiness);
      expect(DebugPortRegistry.reservedBy(port)).to.not.be.undefined;

      // A's delayed failure line drains AFTER B began awaiting readiness.
      await writeLine(server, stdoutA, "Failed to start debugger: port already in use");

      expect(
        server.debuggerLifecycle.stage,
        "a replaced process's failure line must not fail the current attempt"
      ).to.equal(DebuggerLifecycleStage.waitingForReadiness);
      expect(DebugPortRegistry.reservedBy(port), "the current attempt's reservation must survive").to.not.be.undefined;

      // B's own confirmation must still complete the attempt.
      await writeLine(server, stdoutB, `Debugger listening on port ${port}`);
      expect(server.debuggerLifecycle.stage, "the current process's confirmation must be accepted").to.equal(
        DebuggerLifecycleStage.idle
      );
    });
  });

  describe("Web panel debugStage plumbing", function () {
    /**
     * ServerManager broadcasts debugger lifecycle transitions as "debugStage"
     * WebSocket notifications, and HttpServer drops any notification a client
     * has not subscribed to. This regression drives a real lifecycle failure
     * through DedicatedServer -> ServerManager -> HttpServer's subscription
     * filter, with the subscriber using the EXACT subscription list the web
     * panel sends (DEBUG_PANEL_SUBSCRIPTION_EVENTS), and asserts a failed
     * stage and the dynamically reserved debug port reach that subscriber -
     * i.e., the lifecycle feature works over WebSocket, not just Electron IPC.
     */

    it("delivers failed stage and reserved debug port to a web-panel subscriber", async function () {
      const debugPort = await getFreeDebugPorts();
      const { server, dsm } = await scope.createServer("debugstage-test");
      const httpServer = await dsm.ensureHttpServer(await getFreePort());
      scope.defer(() => dsm.stopWebServer("debugstage test complete"));

      server.debugOutboundConnect = false; // these tests exercise the legacy inbound listen flow
      server.port = debugPort - 12; // preferred debug port = base port + 12

      // Wire the stage event the way ServerManager wires managed servers.
      server.onDebugStageChanged.subscribe((dsm as any).bubbleDebugStageChanged);

      // A "web panel" client, registered through HttpServer's real connection
      // and subscription handling, subscribing with the panel's exact list.
      const received: { body?: { eventName?: string; [key: string]: unknown } }[] = [];
      const fakeSocket = {
        send: (json: string) => received.push(JSON.parse(json)),
        on: () => {},
        close: () => {},
      };

      (httpServer as any).handleWebSocketConnection(fakeSocket, { headers: {}, socket: {} });
      (httpServer as any).handleWebSocketMessage(
        fakeSocket,
        Buffer.from(
          JSON.stringify({
            header: {
              version: 1,
              requestId: "debugstage-sub",
              messageType: "subscriptionRequest",
              messagePurpose: "subscribe",
            },
            body: { eventNames: DEBUG_PANEL_SUBSCRIPTION_EVENTS, slot: 0 },
          })
        )
      );

      expect(DEBUG_PANEL_SUBSCRIPTION_EVENTS).to.include("debugStage");

      // Drive the real listener flow: reserves a dynamic debug port and
      // transitions startingListener -> waitingForReadiness (which carries
      // the reserved port)...
      await server.startDebuggerListener();

      // ...then BDS reports the listener could not start -> stage "failed".
      server.handleDebuggerFailedToStart("Failed to start debugger: port already in use");

      const stageBodies = received
        .map((m) => m.body as { eventName?: string; stage?: string; failureKind?: string; debugPort?: number })
        .filter((b) => b !== undefined && b.eventName === "debugStage");

      const readiness = stageBodies.find((b) => b.stage === DebuggerLifecycleStage.waitingForReadiness);
      expect(readiness, "readiness stage must reach the web subscriber").to.not.be.undefined;
      expect(readiness?.debugPort, "reserved debug port must reach the web subscriber").to.equal(debugPort);

      const failed = stageBodies.find((b) => b.stage === DebuggerLifecycleStage.failed);
      expect(failed, "failed stage must reach the web subscriber").to.not.be.undefined;
      expect(failed?.failureKind).to.equal(DebuggerFailureKind.portOccupied);
    });

    it("reports the actually attempted dynamic port after the reservation is released", async function () {
      // Regression: handleDebuggerFailedToStart releases #debugPortReservation
      // BEFORE dispatching the failed stage event, so the event (and the
      // late-mount snapshot) previously fell back to the preferred port. If
      // the preferred port was occupied and the attempt used the next one,
      // reporting the preferred port is exactly the misleading diagnosis
      // dynamic allocation exists to avoid.
      const preferredPort = await getFreeDebugPorts(2);
      const fallbackPort = preferredPort + 1;
      const { server } = await scope.createServer("attempted-port-test");
      server.debugOutboundConnect = false; // these tests exercise the legacy inbound listen flow
      server.port = preferredPort - 12; // preferred debug port = base port + 12

      // Another owner holds the preferred port, so this attempt reserves the fallback.
      const held = await DebugPortRegistry.reserve(preferredPort, "attempted-port-other-owner");
      scope.defer(() => DebugPortRegistry.release(held));
      expect(held?.port).to.equal(preferredPort);

      const stageEvents: { stage: string; debugPort?: number }[] = [];
      server.onDebugStageChanged.subscribe((_server, data) =>
        stageEvents.push({ stage: data.stage, debugPort: data.debugPort })
      );

      (server as any).runCommand = async () => {};

      await server.startDebuggerListener();
      expect(server.debugPort).to.equal(fallbackPort);

      // BDS reports the listener failed; the reservation is released before
      // the failed stage event is dispatched.
      server.handleDebuggerFailedToStart("Failed to start debugger: port already in use");

      const failed = stageEvents.find((e) => e.stage === DebuggerLifecycleStage.failed);
      expect(failed?.debugPort, "the failed event must report the attempted dynamic port").to.equal(fallbackPort);
      expect(server.debugPort, "the snapshot port must survive the release").to.equal(fallbackPort);
      expect(DebugPortRegistry.reservedBy(fallbackPort), "the reservation itself must be released").to.be.undefined;
    });

    it("a collision on the preferred port surfaces the fallback port in stage events for the launch profile", async function () {
      // Regression: launch-profile generation runs at the deployment
      // boundary with only the STATIC slot derivation. When the preferred
      // port is occupied the listener reserves a fallback, and the stage
      // events are the channel that carries the confirmed port back to the
      // session boundary (VscDedicatedServerManager.watchForDebugPortFallback
      // rewrites the managed profile from them) - without the port in these
      // events, F5 keeps targeting the stale preferred port.
      const preferredPort = await getFreeDebugPorts(2);
      const fallbackPort = preferredPort + 1;
      const { server } = await scope.createServer("fallback-port-test");
      server.debugOutboundConnect = false; // inbound listen flow
      server.port = preferredPort - 12; // preferred debug port = base port + 12

      // Another owner holds the preferred port, so this attempt reserves the fallback.
      const held = await DebugPortRegistry.reserve(preferredPort, "fallback-port-other-owner");
      scope.defer(() => DebugPortRegistry.release(held));
      expect(held?.port).to.equal(preferredPort);

      const stageEvents: { stage: string; debugPort?: number }[] = [];
      server.onDebugStageChanged.subscribe((_server, data) =>
        stageEvents.push({ stage: data.stage, debugPort: data.debugPort })
      );

      (server as any).runCommand = async () => {};

      await server.startDebuggerListener();

      expect(server.debugPort, "the attempt must land on the fallback port").to.equal(fallbackPort);

      const waitingIndex = stageEvents.findIndex((e) => e.stage === DebuggerLifecycleStage.waitingForReadiness);
      expect(waitingIndex, "the flow must reach waitingForReadiness").to.be.greaterThan(-1);
      expect(stageEvents[waitingIndex].debugPort, "the readiness stage event must carry the fallback port").to.equal(
        fallbackPort
      );
      // Events BEFORE the reservation legitimately snapshot the preferred
      // port (the boundary watcher ignores them - the port equals the slot
      // derivation); from the reservation onward the stale port must be gone.
      expect(
        stageEvents.slice(waitingIndex).some((e) => e.debugPort === preferredPort),
        "no post-reservation stage event may advertise the stale preferred port"
      ).to.be.false;
    });
  });
});

describe("Debug listener handoff (streaming disabled)", function () {
  let scope: DebugTestScope;

  beforeEach(function () {
    scope = new DebugTestScope();
  });

  afterEach(async function () {
    await scope.dispose();
  });

  /**
   * The MinecraftDebuggerHandoffNotice prescribes: turn off
   * enableDebuggerStreaming, restart the server, then attach the official
   * VS Code Minecraft Debugger extension. That handoff only works if opening
   * the BDS listener is decoupled from MCT's own diagnostics client: with
   * enableDebugger=true and enableDebuggerStreaming=false, the
   * `script debugger listen` command must still be issued on the
   * slot-derived port, while MCT must NOT connect its own client - leaving
   * the single permitted debug socket free for the extension.
   */
  it("still opens the BDS listener and leaves the socket free for the official extension", async function () {
    const debugPort = await getFreeDebugPorts();
    const { server } = await scope.createServer("handoff-test");
    server.port = debugPort - 12; // slot-derived debug port = base port + 12

    server.debuggerEnabled = true;
    server.debuggerStreamingEnabled = false;
    // The handoff leaves a BDS-side listener open for the external debugger,
    // which only exists in the inbound direction ('script debugger listen');
    // the default outbound direction has no BDS-side listener to hand off.
    server.debugOutboundConnect = false;

    const commands: string[] = [];
    (server as any).runCommand = async (command: string) => {
      commands.push(command);
    };

    const stdout = scope.attachOutput(server);
    await writeLine(server, stdout, "Server started.");

    // The listen command is issued after the (injected) listen delay.
    await waitUntil(
      () => commands.includes(`script debugger listen ${debugPort}`),
      "the listener must be opened even with streaming disabled"
    );

    // BDS confirms the listener; MCT must NOT connect its own client.
    await writeLine(server, stdout, `Debugger listening on port ${debugPort}`);

    expect(server.debugClient, "MCT must not occupy the debug socket when streaming is off").to.be.undefined;

    // The official extension (an external client) can occupy the socket:
    // simulate BDS's listener on the same port and attach an external
    // debug client - nothing from MCT contends for the single permitted
    // connection.
    const bdsListener = await scope.startMockServer({ port: debugPort });

    const extensionClient = scope.createClient();
    await extensionClient.connect("localhost", debugPort);
    await waitForConnected(extensionClient);
    await bdsListener.waitForClientCount(1);

    expect(extensionClient.isConnected, "the official extension must be able to attach").to.be.true;
    expect(bdsListener.clientCount, "only the external debugger occupies the socket").to.equal(1);
    expect(server.debugClient, "MCT must still not have connected").to.be.undefined;
  });

  it("outbound mode with streaming disabled still arms the BDS listener for the external debugger", async function () {
    // Regression: in outbound mode the streaming-off branch returned without
    // reserving a port or issuing any listen command, so the handoff
    // guidance's promise - disable MCT streaming and BDS keeps listening for
    // the official extension - was non-functional: VS Code had nothing to
    // attach to. The flow must arm the inbound listener (used by nothing
    // else while streaming is off) and park at idle with the socket free.
    const debugPort = await getFreeDebugPorts();
    const { server } = await scope.createServer("handoff-outbound-test");
    server.port = debugPort - 12; // listen port = base port + 12

    server.debuggerEnabled = true;
    server.debuggerStreamingEnabled = false;
    server.debugOutboundConnect = true;

    const commands: string[] = [];
    (server as any).runCommand = async (command: string) => {
      commands.push(command);
    };

    const stdout = scope.attachOutput(server);
    await writeLine(server, stdout, "Server started.");

    // The listen command is issued after the (injected) listen delay.
    await waitUntil(
      () => commands.some((c) => c.startsWith("script debugger listen")),
      "the listener must be armed even in outbound mode when streaming is off"
    );

    const listenCommand = commands.find((c) => c.startsWith("script debugger listen"));
    const listenPort = parseInt(listenCommand!.split(" ").pop() as string, 10);

    // BDS confirms the listener; MCT must park at idle without connecting
    // its own client - the socket stays free for the official extension.
    await writeLine(server, stdout, `Debugger listening on port ${listenPort}`);

    expect(server.debuggerLifecycle.stage, "the flow must settle at idle with the listener armed").to.equal(
      DebuggerLifecycleStage.idle
    );
    expect(server.debugClient, "MCT must not occupy the debug socket when streaming is off").to.be.undefined;
  });
});
