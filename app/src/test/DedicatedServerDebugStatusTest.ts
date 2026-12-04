// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * What DedicatedServer's debug status snapshots carry for panels that mount
 * late (web /status slotConfig and the Electron debug-status IPC both serve
 * getDebugSlotConfig / buildDebugSlotConfig), and what the support
 * diagnostics snapshot must never carry.
 */

import { expect } from "chai";
import { IDiagnosticsTabDescriptor, ProtocolVersion } from "../debugger/IMinecraftDebugProtocol";
import { DebuggerFailureKind, DebuggerLifecycleStage } from "../debugger/DebuggerLifecycle";
import MinecraftDebugClient from "../debugger/MinecraftDebugClient";
import { DebugTestScope, waitForConnected, waitUntil } from "./DebugTestHelpers";
// Import after DebugTestHelpers, which loads the app module graph in a
// working order. Loading HttpServer first hits a circular import in which
// GitHubFile's base class (FileBase) is still undefined.
import { buildDebugSlotConfig } from "../local/HttpServer";

describe("DedicatedServer debug status", function () {
  let scope: DebugTestScope;

  beforeEach(function () {
    scope = new DebugTestScope();
  });

  afterEach(async function () {
    await scope.dispose();
  });

  describe("late mount", function () {
    describe("Late-Mount Hydration", function () {
      /**
       * The diagnostics panel is only mounted while its tab is open, so the
       * one-shot debugConnected / debugSchema events may fire long before it
       * subscribes. Both hydration surfaces — web /status and the Electron
       * debug-status IPC — serve DedicatedServer.getDebugSlotConfig(); this
       * proves that snapshot carries the full session AND schema when the
       * connection and SchemaEvent negotiation happened with no subscriber.
       */
      it("provides full session and schema for panels that mount after negotiation", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });

        const { server } = await scope.createServer("late-mount-test");
        server.port = mockServer.port - 12; // debugPort = base port + 12

        // Connection AND schema negotiation happen while nothing is mounted
        // or subscribed — the live events fire into the void, exactly as when
        // the Stats tab is closed.
        await server.connectDebugClient();
        await waitForConnected(server.debugClient as MinecraftDebugClient);

        const descriptors: IDiagnosticsTabDescriptor[] = [
          {
            name: "server_tick",
            title: "Server Tick",
            stat_group_id: "server_tick_timings",
            data_source: "server",
            display_type: "line_chart",
          } as IDiagnosticsTabDescriptor,
        ];
        mockServer.sendSchemaEvent(descriptors);
        await waitUntil(() => server.getDebugSlotConfig().debugSchema !== undefined, "the schema to reach the server");

        // A panel mounting NOW must be able to hydrate everything from the
        // snapshot: connection, capabilities, module, endpoint, ownership,
        // and the already-negotiated schema.
        const slotConfig = server.getDebugSlotConfig();

        expect(slotConfig.debugConnectionState).to.equal("connected");
        expect(slotConfig.debugProtocolVersion).to.equal(ProtocolVersion.SupportEmptyTabs);
        expect(slotConfig.debugCapabilities?.supportsEmptyTabs).to.be.true;
        expect(slotConfig.debugTargetModuleUuid).to.equal("test-module-uuid");
        expect(slotConfig.debugPlugins?.length).to.equal(1);
        expect(slotConfig.debugHost).to.equal("localhost");
        expect(slotConfig.debugPort).to.equal(mockServer.port);
        expect(slotConfig.debugOwnership).to.equal("attachedByMct");
        expect(slotConfig.debugSchema).to.deep.equal(descriptors);
        expect(slotConfig.debuggerEnabled).to.be.true;
        expect(slotConfig.debuggerStreamingEnabled).to.be.true;

        // After disconnect the snapshot must not leak the stale session or
        // schema into the next mount.
        server.disconnectDebugClient();
        const after = server.getDebugSlotConfig();
        expect(after.debugConnectionState).to.not.equal("connected");
        expect(after.debugSchema).to.be.undefined;
      });
    });
  });

  describe("Web panel debugStage plumbing", function () {
    it("includes the lifecycle snapshot in the slot status config for late-mount web hydration", async function () {
      // Live debugStage notifications only cover transitions after the panel
      // subscribes, and the panel is mounted only while the Stats tab is
      // open. The /status slotConfig therefore carries the CURRENT lifecycle
      // snapshot - the web analog of the getDebugStatus IPC - so a terminal
      // failure that happened pre-mount still reaches the header/recovery UI.
      const { server } = await scope.createServer("web-late-stage");
      server.debugOutboundConnect = false; // these tests exercise the legacy inbound listen flow
      server.port = 19890 - 12; // debugPort = base port + 12 = 19890

      // The flow settles terminally while NO web client is subscribed.
      server.debuggerLifecycle.fail(
        DebuggerFailureKind.listenerReadiness,
        "BDS did not confirm 'Debugger listening' on port 19890 within 15s."
      );

      const slotConfig = buildDebugSlotConfig(server);

      expect(slotConfig.debugStage, "the pre-mount terminal failure must be in the snapshot").to.equal(
        DebuggerLifecycleStage.failed
      );
      expect(slotConfig.debugFailureKind).to.equal(DebuggerFailureKind.listenerReadiness);
      expect(slotConfig.debugStageMessage).to.include("did not confirm");
      expect(slotConfig.debugPort).to.equal(19890);
    });
  });

  describe("Support diagnostics privacy", function () {
    it("the diagnostics snapshot never carries a raw module UUID key", async function () {
      // Regression: getDebugDiagnostics() included the raw
      // sessionInfo.targetModuleUuid. Module UUIDs are creator-identifying
      // (the evidence sanitizer strips them for exactly that reason), and
      // this snapshot is serialized over IPC and written verbatim to the
      // clipboard by the panel's Copy Diagnostic Details action. Only the
      // derived hasTargetModule boolean may appear.
      const { server } = await scope.createServer("diagnostics-privacy-test");

      const diagnostics = server.getDebugDiagnostics();

      expect(diagnostics.hasTargetModule, "no session yet - the derived boolean must be unknown").to.be.undefined;
      expect(JSON.stringify(diagnostics)).to.not.include("targetModuleUuid");
    });
  });
});
