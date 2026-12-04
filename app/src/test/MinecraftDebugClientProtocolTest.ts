// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * MinecraftDebugClient wire protocol against a real loopback socket:
 * version negotiation, the exact outbound payload shapes per negotiated
 * version, actionable termination on malformed or unsupported input, and
 * StatEvent2 streaming.
 *
 * Every wait is for an event (handshake, disconnect, stats) or for a message
 * the mock server parsed, never a fixed delay. The inert-frame unit layer for
 * the same protocol lives in DebugProtocolConformanceTest.
 */

import { expect } from "chai";
import {
  DebugConnectionState,
  IStatData,
  MaxSupportedProtocolVersion,
  ProtocolVersion,
} from "../debugger/IMinecraftDebugProtocol";
import { DebugTestScope, waitForEvent, waitUntil } from "./DebugTestHelpers";

describe("Debug client protocol", function () {
  let scope: DebugTestScope;

  beforeEach(function () {
    scope = new DebugTestScope();
  });

  afterEach(async function () {
    await scope.dispose();
  });

  describe("MinecraftDebugClient", function () {
    describe("Protocol Version Negotiation", function () {
      /**
       * The client implements v10 (SupportEmptyTabs) and must negotiate
       * min(server, client): every older supported version keeps working
       * with its own capabilities, and a server newer than the client is
       * used at the client's maximum - never beyond it.
       */

      async function negotiate(serverVersion: number) {
        const mockServer = await scope.startMockServer({ protocolVersion: serverVersion });
        const client = await scope.connectClient(mockServer);

        const sessionInfo = client.sessionInfo;

        client.disconnect();
        await mockServer.stop();

        return sessionInfo;
      }

      it("negotiates v6, v8, v9, and v10 to the server-reported version", async function () {
        const cases: {
          server: number;
          expectRequests: boolean;
          expectSchema: boolean;
          expectEmptyTabs: boolean;
        }[] = [
          { server: 6, expectRequests: false, expectSchema: false, expectEmptyTabs: false },
          { server: 8, expectRequests: true, expectSchema: false, expectEmptyTabs: false },
          { server: 9, expectRequests: true, expectSchema: true, expectEmptyTabs: false },
          { server: 10, expectRequests: true, expectSchema: true, expectEmptyTabs: true },
        ];

        for (const c of cases) {
          const sessionInfo = await negotiate(c.server);

          expect(sessionInfo.state, `v${c.server} must connect`).to.equal(DebugConnectionState.Connected);
          expect(sessionInfo.protocolVersion, `v${c.server} negotiates to itself`).to.equal(c.server);
          expect(sessionInfo.capabilities.supportsDebuggerRequests).to.equal(c.expectRequests);
          expect(sessionInfo.capabilities.supportsDiagnosticsSchema).to.equal(c.expectSchema);
          expect(sessionInfo.capabilities.supportsEmptyTabs).to.equal(c.expectEmptyTabs);
        }
      });

      it("keeps supporting an old v1 server with minimal capabilities", async function () {
        const sessionInfo = await negotiate(ProtocolVersion.Initial);

        expect(sessionInfo.state).to.equal(DebugConnectionState.Connected);
        expect(sessionInfo.protocolVersion).to.equal(ProtocolVersion.Initial);
        expect(sessionInfo.capabilities.supportsCommands).to.be.false;
        expect(sessionInfo.capabilities.supportsProfiler).to.be.false;
        expect(sessionInfo.capabilities.supportsDebuggerRequests).to.be.false;
      });

      it("terminates on a fractional protocol version instead of negotiating it", async function () {
        // The version is a discrete integer enum: negotiating min(7.5, 10)
        // would advertise nonexistent v7.5 in the handshake response while
        // capability and serialization branches independently treat it as
        // v7 - the endpoints disagree about the wire shape on a session
        // left "connected" but unusable. Malformed termination, with NO
        // handshake response or resume ever sent, is the correct outcome.
        for (const version of [7.5, -0.5]) {
          const mockServer = await scope.startMockServer();
          mockServer.sendProtocolEventOnConnect = false;

          const client = scope.createClient();
          const disconnected = waitForEvent(client.onDisconnected, `onDisconnected for version ${version}`);

          await client.connect("localhost", mockServer.port);
          await mockServer.waitForClientCount(1);

          mockServer.sendEnvelope({
            type: "event",
            event: { type: "ProtocolEvent", version: version, plugins: [] },
          });
          const disconnectReason = await disconnected;

          // Anything the client sent before closing arrives before the close.
          await mockServer.waitForClientCount(0);

          expect(client.state, `version ${version} must terminate the session`).to.equal(
            DebugConnectionState.Disconnected
          );
          expect(disconnectReason).to.include("Malformed ProtocolEvent");
          expect(
            mockServer.receivedMessages.some((m) => m.type === "protocol" || m.type === "resume"),
            `no handshake response or resume may be sent for version ${version}`
          ).to.be.false;

          await mockServer.stop();
        }
      });

      it("caps a future server version at the client's v10 maximum", async function () {
        const sessionInfo = await negotiate(11);

        expect(sessionInfo.state).to.equal(DebugConnectionState.Connected);
        expect(sessionInfo.protocolVersion, "never negotiate beyond the client's maximum").to.equal(
          MaxSupportedProtocolVersion
        );
        expect(sessionInfo.capabilities.supportsEmptyTabs).to.be.true;
      });
    });

    describe("Outbound Message Serialization", function () {
      /**
       * The wire shape of minecraftCommand / startProfiler / stopProfiler
       * changed at v8 (SupportCerealSerialization): v5-v7 servers expect the
       * fields nested (command: {...}, profiler: {...}), v8+ expects them
       * flat at the top level. These assert the EXACT outbound JSON per
       * negotiated version - a shape newer than the negotiated version must
       * never be sent, and older servers keep their original shapes.
       */

      async function captureOutboundMessages(serverVersion: number) {
        const mockServer = await scope.startMockServer({ protocolVersion: serverVersion });
        const client = await scope.connectClient(mockServer);

        expect(client.state).to.equal(DebugConnectionState.Connected);

        client.sendCommand("say hello", "overworld");
        client.startProfiler();
        client.stopProfiler("captures/path");

        const command = await mockServer.waitForMessage("minecraftCommand");
        const start = await mockServer.waitForMessage("startProfiler");
        const stop = await mockServer.waitForMessage("stopProfiler");
        const protocolResponse = await mockServer.waitForMessage("protocol");

        client.disconnect();
        await mockServer.stop();

        return { command, start, stop, protocolResponse };
      }

      it("sends legacy nested payloads to pre-Cereal servers (v6 and v7)", async function () {
        for (const serverVersion of [
          ProtocolVersion.SupportBreakpointsAsRequest,
          ProtocolVersion.SupportDebuggerRequests,
        ]) {
          const { command, start, stop, protocolResponse } = await captureOutboundMessages(serverVersion);

          expect(command, `v${serverVersion} command shape`).to.deep.equal({
            type: "minecraftCommand",
            command: {
              command: "say hello",
              dimension_type: "overworld",
            },
          });

          expect(start, `v${serverVersion} startProfiler shape`).to.deep.equal({
            type: "startProfiler",
            profiler: {
              target_module_uuid: "test-module-uuid",
            },
          });

          expect(stop, `v${serverVersion} stopProfiler shape`).to.deep.equal({
            type: "stopProfiler",
            profiler: {
              captures_path: "captures/path",
              target_module_uuid: "test-module-uuid",
            },
          });

          expect(protocolResponse.version, "the handshake response carries the negotiated version").to.equal(
            serverVersion
          );
        }
      });

      it("sends flat Cereal payloads to v8 and v10 servers", async function () {
        for (const serverVersion of [ProtocolVersion.SupportCerealSerialization, ProtocolVersion.SupportEmptyTabs]) {
          const { command, start, stop } = await captureOutboundMessages(serverVersion);

          expect(command, `v${serverVersion} command shape`).to.deep.equal({
            type: "minecraftCommand",
            command: "say hello",
            dimension_type: "overworld",
          });

          expect(start, `v${serverVersion} startProfiler shape`).to.deep.equal({
            type: "startProfiler",
            target_module_uuid: "test-module-uuid",
          });

          expect(stop, `v${serverVersion} stopProfiler shape`).to.deep.equal({
            type: "stopProfiler",
            captures_path: "captures/path",
            target_module_uuid: "test-module-uuid",
          });
        }
      });
    });

    describe("Actionable protocol failures", function () {
      it("terminates the session when the ProtocolEvent has no numeric version", async function () {
        const mockServer = await scope.startMockServer();
        mockServer.sendProtocolEventOnConnect = false;

        const client = scope.createClient();
        const errors: string[] = [];

        client.onError.subscribe((_, error) => {
          errors.push(error.message);
        });
        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected");

        await client.connect("localhost", mockServer.port);
        await mockServer.waitForClientCount(1);

        // A ProtocolEvent missing its required version field.
        mockServer.sendEnvelope({ type: "event", event: { type: "ProtocolEvent", plugins: [] } });
        const disconnectReason = await disconnected;

        expect(client.state, "the session must terminate, not hang").to.equal(DebugConnectionState.Disconnected);
        expect(disconnectReason).to.include("Malformed ProtocolEvent");
        expect(errors.some((m) => m.includes("required integer 'version'"))).to.be.true;
      });

      it("terminates the session on an unsupported protocol version", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: 0 });

        const client = scope.createClient();
        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected");

        await client.connect("localhost", mockServer.port);
        const disconnectReason = await disconnected;

        expect(client.state).to.equal(DebugConnectionState.Disconnected);
        expect(disconnectReason).to.include("Unsupported debug protocol version 0");
        expect(disconnectReason, "the error must be actionable").to.include("MCT supports");
      });

      it("terminates the session on malformed framing instead of hanging", async function () {
        const mockServer = await scope.startMockServer();
        mockServer.sendProtocolEventOnConnect = false;

        const client = scope.createClient();
        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected");

        await client.connect("localhost", mockServer.port);
        await mockServer.waitForClientCount(1);

        // Not the debug protocol: no hex length header framing at all.
        mockServer.sendRawBytes(Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"));
        const disconnectReason = await disconnected;

        expect(client.state, "the session must terminate, not hang").to.equal(DebugConnectionState.Disconnected);
        expect(disconnectReason).to.include("Malformed debug protocol input");
      });

      it("emits no stats after a malformed frame disconnects the session, even from the same chunk", async function () {
        // Regression: the malformed frame's onError synchronously destroyed
        // the socket, but the parser loop continued and delivered a valid
        // StatEvent2 buffered in the SAME chunk; the stats event reached
        // consumers (DebugStatsPanel flips its connection status back to
        // connected on incoming stats) after the disconnect.
        const mockServer = await scope.startMockServer();
        const client = await scope.connectClient(mockServer);
        const statTicks: number[] = [];

        client.onStats.subscribe((_, stats) => {
          statTicks.push(stats.tick);
        });
        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected");

        expect(client.state, "the handshake must complete before the malformed chunk").to.equal(
          DebugConnectionState.Connected
        );

        const statJson = JSON.stringify({ type: "event", event: { type: "StatEvent2", tick: 4242, stats: [] } });
        const statFrame =
          ("00000000" + (Buffer.from(statJson).byteLength + 1).toString(16)).slice(-8) + "\n" + statJson + "\n";
        const badBody = "this is not json\n";
        const badFrame = ("00000000" + badBody.length.toString(16)).slice(-8) + "\n" + badBody;

        // The client handles one socket chunk synchronously, so once the
        // disconnect is observed, any stats from the same chunk would already
        // have been emitted.
        mockServer.sendRawBytes(Buffer.from(badFrame + statFrame));
        await disconnected;

        expect(statTicks, "no stats may be emitted after the disconnect").to.not.include(4242);
      });

      it("a throwing onError subscriber cannot bypass the framing-error disconnect", async function () {
        // Regression: the public onError dispatch used to run BEFORE the
        // disconnect cleanup, and ste-events propagates subscriber
        // exceptions - a throwing onError consumer aborted the parser
        // callback ahead of the socket teardown, escaping the socket data
        // handler as an uncaught exception with the session left alive.
        const mockServer = await scope.startMockServer();
        mockServer.sendProtocolEventOnConnect = false;

        const client = scope.createClient();

        client.onError.subscribe(() => {
          throw new Error("onError consumer bug");
        });
        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected");

        await client.connect("localhost", mockServer.port);
        await mockServer.waitForClientCount(1);

        mockServer.sendRawBytes(Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"));
        const disconnectReason = await disconnected;

        expect(client.state, "cleanup must run despite the throwing subscriber").to.equal(
          DebugConnectionState.Disconnected
        );
        expect(disconnectReason, "the original framing reason must be preserved").to.include(
          "Malformed debug protocol input"
        );
        expect(client.sessionInfo.errorMessage).to.include("Malformed debug protocol input");
      });

      it("a throwing onError subscriber cannot leave a malformed-ProtocolEvent session in Connecting", async function () {
        // Regression: for a malformed ProtocolEvent the public dispatch ran
        // before disconnectWithError; a throwing consumer's exception was
        // swallowed by the parser's message-dispatch catch, leaving the
        // client in Connecting until the unrelated handshake timeout.
        const mockServer = await scope.startMockServer();
        mockServer.sendProtocolEventOnConnect = false;
        mockServer.singleClientMode = true;

        // A handshake window far longer than this test, so only the malformed
        // ProtocolEvent itself can end the session.
        const client = scope.createClient({ handshakeTimeoutMs: 60000 });

        client.onError.subscribe(() => {
          throw new Error("onError consumer bug");
        });
        const disconnected = waitForEvent(client.onDisconnected, "onDisconnected");

        await client.connect("localhost", mockServer.port);
        await mockServer.waitForClientCount(1);

        mockServer.sendEnvelope({ type: "event", event: { type: "ProtocolEvent", plugins: [] } });
        const disconnectReason = await disconnected;

        expect(client.state, "the session must reach Disconnected immediately, not hang in Connecting").to.equal(
          DebugConnectionState.Disconnected
        );
        expect(disconnectReason).to.include("Malformed ProtocolEvent");
        expect((client as any)._handshakeTimeoutId, "the handshake timeout must be cleared by the disconnect").to.be
          .undefined;
        expect(client.pendingRequestCount, "no pending request may leak past the disconnect").to.equal(0);
      });

      it("survives a throwing event subscriber and keeps parsing subsequent frames", async function () {
        // A consumer exception over one VALID event is NOT malformed peer
        // input: ste-events dispatches subscribers synchronously without
        // catching, and the parser previously caught that throw in the same
        // try as JSON.parse, dispatched onError, and tore down the healthy
        // session (rejecting every pending request).
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);
        expect(client.isConnected).to.be.true;

        const receivedTicks: number[] = [];
        let shouldThrow = true;

        client.onStats.subscribe((_, data) => {
          receivedTicks.push(data.tick);
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error("downstream consumer bug");
          }
        });

        const mockStats: IStatData[] = [
          {
            name: "EntityCount",
            parent_name: "",
            id: "entity_count",
            full_id: "entity_count",
            parent_id: "",
            parent_full_id: "",
            values: [42],
            children_string_values: [],
            should_aggregate: false,
            tick: 1,
          },
        ];

        // The subscriber throws while handling this valid frame (a teardown
        // would happen synchronously in the same dispatch)...
        mockServer.sendStatEvent(1, mockStats);
        await waitUntil(() => receivedTicks.length === 1, "the first stats event");

        expect(client.isConnected, "a subscriber exception must not tear down the session").to.be.true;

        // ...and the stream stays parseable: a later valid frame still
        // delivers to the (now well-behaved) subscriber.
        mockServer.sendStatEvent(2, mockStats);
        await waitUntil(() => receivedTicks.length === 2, "the second stats event");

        expect(receivedTicks).to.deep.equal([1, 2]);
        expect(client.isConnected).to.be.true;
      });
    });

    describe("Statistics Streaming", function () {
      it("should receive and dispatch StatEvent2", async function () {
        const mockServer = await scope.startMockServer();
        const client = await scope.connectClient(mockServer);
        const receivedStats: { tick: number; stats: IStatData[] }[] = [];

        client.onStats.subscribe((_, data) => {
          receivedStats.push(data);
        });

        // Send some mock stats with proper IStatData structure
        const mockStats: IStatData[] = [
          {
            name: "EntityCount",
            parent_name: "",
            id: "entity_count",
            full_id: "entity_count",
            parent_id: "",
            parent_full_id: "",
            values: [42],
            children_string_values: [],
            should_aggregate: false,
            tick: 1,
          },
          {
            name: "ChunkCount",
            parent_name: "",
            id: "chunk_count",
            full_id: "chunk_count",
            parent_id: "",
            parent_full_id: "",
            values: [100],
            children_string_values: [],
            should_aggregate: false,
            tick: 1,
          },
        ];

        mockServer.sendStatEvent(1, mockStats);
        mockServer.sendStatEvent(2, mockStats);
        mockServer.sendStatEvent(3, mockStats);

        await waitUntil(() => receivedStats.length === 3, "all three stats events");

        const lastStats = receivedStats[receivedStats.length - 1];
        expect(lastStats.tick).to.equal(3);
        expect(lastStats.stats.length).to.equal(2);
      });

      it("should update sessionInfo with last stat tick", async function () {
        const mockServer = await scope.startMockServer();
        const client = await scope.connectClient(mockServer);

        // Initial state - no stats yet
        expect(client.sessionInfo.lastStatTick).to.equal(0);

        // Send stats
        const stats = waitForEvent(client.onStats, "onStats");
        mockServer.sendStatEvent(42, []);
        await stats;

        expect(client.sessionInfo.lastStatTick).to.equal(42);
      });
    });
  });
});
