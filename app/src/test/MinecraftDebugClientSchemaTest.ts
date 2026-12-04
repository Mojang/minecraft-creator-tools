// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * MinecraftDebugClient diagnostics schema (protocol v9+ SchemaEvent, v10
 * is_empty_tab) against a real loopback socket: capability negotiation,
 * delivery to typed consumers, the typed descriptor boundary, and the
 * schema's session lifetime across disconnects and reconnects.
 *
 * Positive cases wait for the onSchema / onError event; "nothing was
 * dispatched" cases wait on a frame barrier (frameBarrier) instead of a
 * fixed delay.
 */

import { expect } from "chai";
import { IDiagnosticsTabDescriptor, ProtocolVersion } from "../debugger/IMinecraftDebugProtocol";
import { DebugTestScope, frameBarrier, waitForConnected, waitUntil } from "./DebugTestHelpers";

describe("Debug client diagnostics schema", function () {
  let scope: DebugTestScope;

  beforeEach(function () {
    scope = new DebugTestScope();
  });

  afterEach(async function () {
    await scope.dispose();
  });

  describe("MinecraftDebugClient", function () {
    describe("Diagnostics Schema (protocol v10)", function () {
      const testDescriptors: IDiagnosticsTabDescriptor[] = [
        {
          name: "server_timing",
          stat_group_id: "server_timing",
          data_source: "server",
          display_type: "line_chart",
          title: "Server Timing",
          y_label: "ms",
          target_value: 50,
        },
        {
          name: "client_frames",
          stat_group_id: "client_frames",
          data_source: "client",
          display_type: "stacked_bar_chart",
          is_empty_tab: true,
        },
      ];

      it("should negotiate protocol v10 and report schema capabilities", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);

        const sessionInfo = client.sessionInfo;
        expect(sessionInfo.protocolVersion).to.equal(ProtocolVersion.SupportEmptyTabs);
        expect(sessionInfo.capabilities.supportsDiagnosticsSchema).to.be.true;
        expect(sessionInfo.capabilities.supportsEmptyTabs).to.be.true;
        expect(sessionInfo.capabilities.supportsProfiler).to.be.true;
      });

      it("should not report schema capabilities for pre-v9 servers", async function () {
        const mockServer = await scope.startMockServer({
          protocolVersion: ProtocolVersion.SupportBreakpointsAsRequest,
        });
        const client = await scope.connectClient(mockServer);

        const sessionInfo = client.sessionInfo;
        expect(sessionInfo.protocolVersion).to.equal(ProtocolVersion.SupportBreakpointsAsRequest);
        expect(sessionInfo.capabilities.supportsDiagnosticsSchema).to.be.false;
        expect(sessionInfo.capabilities.supportsEmptyTabs).to.be.false;
      });

      it("should receive a SchemaEvent and store it with the session", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);
        const receivedSchemas: IDiagnosticsTabDescriptor[][] = [];

        client.onSchema.subscribe((_, descriptors) => {
          receivedSchemas.push(descriptors);
        });

        expect(client.schema).to.be.undefined;

        mockServer.sendSchemaEvent(testDescriptors);
        await waitUntil(() => receivedSchemas.length === 1, "the SchemaEvent to dispatch");

        expect(receivedSchemas[0].length).to.equal(2);
        expect(receivedSchemas[0][0].name).to.equal("server_timing");
        expect(receivedSchemas[0][1].is_empty_tab).to.be.true;

        expect(client.schema).to.not.be.undefined;
        expect(client.sessionInfo.schema).to.deep.equal(testDescriptors);
      });

      it("should clear the schema on disconnect", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);

        mockServer.sendSchemaEvent(testDescriptors);
        await waitUntil(() => client.schema !== undefined, "the schema to be stored");

        client.disconnect();

        expect(client.schema).to.be.undefined;
        expect(client.sessionInfo.schema).to.be.undefined;
      });

      it("should survive a malformed SchemaEvent without crashing or storing it", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);
        let schemaDispatches = 0;

        client.onSchema.subscribe(() => {
          schemaDispatches++;
        });

        // descriptors is not an array - must be ignored, not crash
        mockServer.sendSchemaEvent("not-an-array");
        await frameBarrier(mockServer, client);

        expect(client.isConnected).to.be.true;
        expect(client.schema).to.be.undefined;
        expect(schemaDispatches).to.equal(0);

        // Partially-malformed schema still gets stored (valid descriptors render;
        // per-descriptor errors surface in the UI via buildSchemaModel)
        mockServer.sendSchemaEvent([testDescriptors[0], { name: "broken" }]);
        await frameBarrier(mockServer, client);

        expect(client.isConnected).to.be.true;
        expect(client.schema).to.not.be.undefined;
        expect(schemaDispatches).to.equal(1);
      });

      it("should renegotiate schema state across reconnects", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);

        mockServer.sendSchemaEvent(testDescriptors);
        await waitUntil(() => client.schema !== undefined, "the first session's schema");

        client.disconnect();
        expect(client.schema).to.be.undefined;

        // Reconnect: schema stays cleared until the server sends a new one
        await client.connect("localhost", mockServer.port);
        await waitForConnected(client);

        expect(client.isConnected).to.be.true;
        expect(client.schema).to.be.undefined;

        mockServer.sendSchemaEvent([testDescriptors[0]]);
        await waitUntil(() => client.schema !== undefined, "the reconnected session's schema");

        expect(client.schema?.length).to.equal(1);
      });
    });

    describe("Diagnostics Schema (protocol v9/v10)", function () {
      const testDescriptors: IDiagnosticsTabDescriptor[] = [
        {
          name: "server_timing",
          stat_group_id: "server_timing",
          data_source: "server",
          display_type: "line_chart",
          title: "Server Timing",
          y_label: "ms",
          target_value: 50,
        },
        {
          name: "client_frames",
          stat_group_id: "client_frames",
          data_source: "client",
          display_type: "stacked_bar_chart",
          is_empty_tab: true,
        },
      ];

      it("delivers SchemaEvent descriptors, including v10 is_empty_tab, to typed consumers", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);
        const receivedSchemas: IDiagnosticsTabDescriptor[][] = [];

        client.onSchema.subscribe((_, descriptors) => {
          receivedSchemas.push(descriptors);
        });

        expect(client.schema).to.be.undefined;

        mockServer.sendSchemaEvent(testDescriptors);
        await waitUntil(() => receivedSchemas.length === 1, "the SchemaEvent to dispatch");

        expect(receivedSchemas[0]).to.deep.equal(testDescriptors);
        expect(receivedSchemas[0][1].is_empty_tab, "v10 is_empty_tab must reach consumers").to.be.true;

        expect(client.schema).to.deep.equal(testDescriptors);
        expect(client.sessionInfo.schema).to.deep.equal(testDescriptors);

        // The schema belongs to the session and clears on disconnect.
        client.disconnect();
        expect(client.schema).to.be.undefined;
        expect(client.sessionInfo.schema).to.be.undefined;
      });

      it("surfaces a malformed SchemaEvent as an error without taking down the session", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);
        const errors: string[] = [];
        let schemaDispatches = 0;

        client.onError.subscribe((_, error) => {
          errors.push(error.message);
        });
        client.onSchema.subscribe(() => {
          schemaDispatches++;
        });

        // descriptors is not an array - must error actionably, not crash.
        mockServer.sendSchemaEvent("not-an-array");
        await waitUntil(
          () => errors.some((m) => m.includes("Malformed SchemaEvent")),
          "the Malformed SchemaEvent error"
        );

        expect(client.isConnected, "a malformed schema must not take down the session").to.be.true;
        expect(client.schema).to.be.undefined;
        expect(schemaDispatches).to.equal(0);
      });

      it("rejects invalid descriptors at the typed schema boundary without caching or dispatching", async function () {
        // The guard previously validated only that descriptors was an
        // array: [{}], unknown union values, and wrongly typed optional
        // arrays flowed through typed as IDiagnosticsTabDescriptor[] -
        // consumers (schema-driven renderers selecting components by
        // display_type, iterating optional arrays) were told the contract
        // held, and the invalid schema stayed cached for the session.
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);
        const errors: string[] = [];
        let schemaDispatches = 0;

        client.onError.subscribe((_, error) => {
          errors.push(error.message);
        });
        client.onSchema.subscribe(() => {
          schemaDispatches++;
        });

        const malformedPayloads: { label: string; descriptors: unknown; expectInMessage: string }[] = [
          { label: "empty object descriptor", descriptors: [{}], expectInMessage: "required string field 'name'" },
          {
            label: "unknown display_type union value",
            descriptors: [{ name: "x", stat_group_id: "x", data_source: "server", display_type: "pie_chart" }],
            expectInMessage: "'display_type'",
          },
          {
            label: "unknown data_source union value",
            descriptors: [{ name: "x", stat_group_id: "x", data_source: "cloud", display_type: "table" }],
            expectInMessage: "'data_source'",
          },
          {
            label: "wrongly typed optional array",
            descriptors: [
              {
                name: "x",
                stat_group_id: "x",
                data_source: "server",
                display_type: "table",
                statistic_ids: "not-an-array",
              },
            ],
            expectInMessage: "'statistic_ids'",
          },
        ];

        for (const payload of malformedPayloads) {
          errors.length = 0;

          mockServer.sendSchemaEvent(payload.descriptors);
          await frameBarrier(mockServer, client);

          expect(
            errors.some((m) => m.includes("Malformed SchemaEvent") && m.includes(payload.expectInMessage)),
            `${payload.label} must surface an actionable error naming the violation`
          ).to.be.true;
          expect(schemaDispatches, `${payload.label} must not dispatch a schema`).to.equal(0);
          expect(client.schema, `${payload.label} must not be cached`).to.be.undefined;
          expect(client.isConnected, `${payload.label} must not take down the session`).to.be.true;
        }
      });

      it("accepts an empty descriptor array as a valid (empty) schema", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);
        const receivedSchemas: IDiagnosticsTabDescriptor[][] = [];

        client.onSchema.subscribe((_, descriptors) => {
          receivedSchemas.push(descriptors);
        });

        mockServer.sendSchemaEvent([]);
        await frameBarrier(mockServer, client);

        expect(receivedSchemas.length, "an empty schema is valid and must dispatch").to.equal(1);
        expect(receivedSchemas[0]).to.deep.equal([]);
        expect(client.schema).to.deep.equal([]);
        expect(client.isConnected).to.be.true;
      });
    });
  });
});
