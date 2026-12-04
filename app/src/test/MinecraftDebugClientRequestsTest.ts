// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Correlated debugger requests (protocol v7+) over a real loopback socket:
 * the exact request envelope per negotiated version (nested pre-Cereal on v7,
 * flat on v8+), resolution only on an explicit success flag, Minecraft-reported
 * failures, timeouts, send failures, orphan responses, and rejecting every
 * pending request on disconnect. DebugRequestManagerTest covers the
 * bookkeeping in isolation.
 */

import { expect, assert } from "chai";
import { DebugRequestError } from "../debugger/DebugRequestManager";
import { ProtocolVersion } from "../debugger/IMinecraftDebugProtocol";
import { DebugTestScope, waitUntil } from "./DebugTestHelpers";

describe("Debug client requests", function () {
  let scope: DebugTestScope;

  beforeEach(function () {
    scope = new DebugTestScope();
  });

  afterEach(async function () {
    await scope.dispose();
  });

  describe("MinecraftDebugClient", function () {
    describe("Correlated Debugger Requests (protocol v7+)", function () {
      async function connectV10() {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportEmptyTabs });
        const client = await scope.connectClient(mockServer);
        expect(client.isConnected).to.be.true;

        return { mockServer, client };
      }

      it("sends the exact debugger-request envelope and resolves with the response args", async function () {
        const { mockServer, client } = await connectV10();

        const responsePromise = client.sendRequest("listBreakpoints", { module: "test-module-uuid" });

        const wireRequest = await mockServer.waitForMessage("debugger-request");

        expect(wireRequest).to.deep.equal({
          type: "debugger-request",
          request_seq: wireRequest.request_seq,
          request: "listBreakpoints",
          args: { module: "test-module-uuid" },
        });
        expect(typeof wireRequest.request_seq).to.equal("number");

        mockServer.sendDebuggeeResponse(wireRequest.request_seq as number, {
          args: { breakpoints: [] },
          success: true,
        });

        const result = await responsePromise;
        expect(result).to.deep.equal({ breakpoints: [] });
        expect(client.pendingRequestCount).to.equal(0);
      });

      it("sends the nested pre-Cereal envelope on a v7 session and settles on the correlated response", async function () {
        // v7 (SupportDebuggerRequests) predates Cereal serialization: the
        // official request-manager nests the correlated fields under
        // `request` and switches to the flat top-level shape only at v8. A
        // v7 server cannot deserialize the flat shape, so every request
        // would be rejected or time out.
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportDebuggerRequests });
        const client = await scope.connectClient(mockServer);
        expect(client.isConnected).to.be.true;

        const responsePromise = client.sendRequest("listBreakpoints", { module: "test-module-uuid" });

        const wireRequest = await mockServer.waitForMessage("debugger-request");
        const nested = wireRequest.request as { request_seq?: number; request?: string; args?: unknown };

        expect(wireRequest).to.deep.equal({
          type: "debugger-request",
          request: {
            request_seq: nested.request_seq,
            request: "listBreakpoints",
            args: { module: "test-module-uuid" },
          },
        });
        expect(typeof nested.request_seq, "the sequence rides inside the nested request").to.equal("number");
        expect(wireRequest.request_seq, "no flat field may leak into the v7 envelope").to.be.undefined;

        mockServer.sendDebuggeeResponse(nested.request_seq as number, { args: { breakpoints: [] }, success: true });

        const result = await responsePromise;
        expect(result).to.deep.equal({ breakpoints: [] });
        expect(client.pendingRequestCount, "the settled request must clear pending state").to.equal(0);
      });

      it("sends the flat Cereal envelope on a v8 session and settles on the correlated response", async function () {
        const mockServer = await scope.startMockServer({ protocolVersion: ProtocolVersion.SupportCerealSerialization });
        const client = await scope.connectClient(mockServer);
        expect(client.isConnected).to.be.true;

        const responsePromise = client.sendRequest("listBreakpoints", { module: "test-module-uuid" });

        const wireRequest = await mockServer.waitForMessage("debugger-request");

        expect(wireRequest).to.deep.equal({
          type: "debugger-request",
          request_seq: wireRequest.request_seq,
          request: "listBreakpoints",
          args: { module: "test-module-uuid" },
        });
        expect(typeof wireRequest.request_seq).to.equal("number");

        mockServer.sendDebuggeeResponse(wireRequest.request_seq as number, {
          args: { breakpoints: [] },
          success: true,
        });

        const result = await responsePromise;
        expect(result).to.deep.equal({ breakpoints: [] });
        expect(client.pendingRequestCount, "the settled request must clear pending state").to.equal(0);
      });

      it("rejects a debuggee-response that omits the success flag", async function () {
        // The official request-manager rejects on !envelope.success and
        // resolves only an explicit true: a malformed response - or a failed
        // one that omits the flag - must never be reported as success (the
        // UI would assume an operation completed when Minecraft rejected it).
        const { mockServer, client } = await connectV10();

        const responsePromise = client.sendRequest("getState");
        const wireRequest = await mockServer.waitForMessage("debugger-request");

        mockServer.sendDebuggeeResponse(wireRequest.request_seq as number, { args: { state: "ok" } });

        try {
          await responsePromise;
          assert.fail("should have rejected");
        } catch (e: any) {
          expect(e).to.be.instanceOf(DebugRequestError);
          expect(e.kind).to.equal("rejected");
          expect(e.message).to.include("did not report success");
        }
        expect(client.pendingRequestCount).to.equal(0);
      });

      it("rejects a legacy response envelope that omits the success flag", async function () {
        // The pre-v7 DAP-style "response" envelope correlates through the
        // same manager and follows the same rule: missing success rejects.
        const { mockServer, client } = await connectV10();

        const responsePromise = client.sendRequest("getState");
        const wireRequest = await mockServer.waitForMessage("debugger-request");

        mockServer.sendEnvelope({
          type: "response",
          request_seq: wireRequest.request_seq,
          command: "getState",
          body: { state: "ok" },
        });

        try {
          await responsePromise;
          assert.fail("should have rejected");
        } catch (e: any) {
          expect(e).to.be.instanceOf(DebugRequestError);
          expect(e.kind).to.equal("rejected");
        }
        expect(client.pendingRequestCount).to.equal(0);
      });

      it("rejects with the Minecraft-reported failure message", async function () {
        const { mockServer, client } = await connectV10();

        const responsePromise = client.sendRequest("setBreakpoint", { line: 10 });
        const wireRequest = await mockServer.waitForMessage("debugger-request");

        mockServer.sendDebuggeeResponse(wireRequest.request_seq as number, {
          success: false,
          responseMessage: "breakpoints not allowed here",
        });

        try {
          await responsePromise;
          assert.fail("should have rejected");
        } catch (e: any) {
          expect(e).to.be.instanceOf(DebugRequestError);
          expect(e.kind).to.equal("rejected");
          expect(e.message).to.include("breakpoints not allowed here");
          expect(e.message).to.include("setBreakpoint");
        }
      });

      it("times out with an actionable error when no response arrives", async function () {
        const { client } = await connectV10();

        try {
          await client.sendRequest("neverAnswered", undefined, 20);
          assert.fail("should have timed out");
        } catch (e: any) {
          expect(e).to.be.instanceOf(DebugRequestError);
          expect(e.kind).to.equal("timeout");
          expect(e.message).to.include("neverAnswered");
          expect(e.message).to.include("20ms");
        }

        expect(client.pendingRequestCount, "a timed-out request must not leak").to.equal(0);
      });

      it("settles the tracked request immediately when the send itself fails", async function () {
        // Regression: tracking preceded wire serialization, so unserializable
        // args threw out of sendRequest BEFORE the promise was returned -
        // the caller got the throw, while the tracked entry and its timer
        // lived on until the timeout and rejected with no handler attached.
        const { client } = await connectV10();

        try {
          const circular: any = {};
          circular.self = circular;

          let rejection: any;

          // Must NOT throw synchronously; the failure arrives as a rejected
          // promise the caller can actually handle.
          await client.sendRequest("inertRequest", circular).catch((e) => (rejection = e));

          expect(rejection, "the send failure must surface through the returned promise").to.be.instanceOf(
            DebugRequestError
          );
          expect(rejection.message).to.include("could not be sent");
          expect(client.pendingRequestCount, "the failed request must not leave a tracked entry/timer").to.equal(0);
        } finally {
          client.disconnect();
        }
      });

      it("surfaces an unknown request_seq as an invalid-correlation error and stays connected", async function () {
        const { mockServer, client } = await connectV10();

        const errors: string[] = [];
        client.onError.subscribe((_, error) => {
          errors.push(error.message);
        });

        mockServer.sendDebuggeeResponse(9999, { args: { bogus: true } });
        await waitUntil(
          () => errors.some((m) => m.includes("Invalid response correlation")),
          "the invalid-correlation error"
        );

        expect(errors.some((m) => m.includes("Invalid response correlation") && m.includes("9999"))).to.be.true;
        expect(client.isConnected, "an orphan response must not take down the session").to.be.true;
      });

      it("rejects every pending request on disconnect without leaks", async function () {
        const { mockServer, client } = await connectV10();

        const first = client.sendRequest("a").then(
          () => "resolved",
          (e: any) => e
        );
        const second = client.sendRequest("b").then(
          () => "resolved",
          (e: any) => e
        );

        await mockServer.waitForMessage("debugger-request");
        expect(client.pendingRequestCount).to.equal(2);

        client.disconnect();

        const [firstOutcome, secondOutcome] = await Promise.all([first, second]);

        for (const outcome of [firstOutcome, secondOutcome]) {
          expect(outcome).to.be.instanceOf(DebugRequestError);
          expect((outcome as DebugRequestError).kind).to.equal("disconnected");
        }
        expect(client.pendingRequestCount, "disconnect must clear all pending requests").to.equal(0);
      });

      it("rejects sendRequest with an actionable error on a pre-v7 session", async function () {
        const mockServer = await scope.startMockServer({
          protocolVersion: ProtocolVersion.SupportBreakpointsAsRequest,
        });
        const client = await scope.connectClient(mockServer);

        try {
          await client.sendRequest("anything");
          assert.fail("should have rejected");
        } catch (e: any) {
          expect(e.message).to.include("v7");
          expect(e.message).to.include("negotiated v6");
        }
      });
    });
  });
});
