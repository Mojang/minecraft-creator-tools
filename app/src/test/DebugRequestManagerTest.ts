// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Unit tests for DebugRequestManager: sequence allocation, correlated
 * response resolution (only an explicit success flag resolves), timeouts,
 * send failures, and rejecting every pending request on disconnect.
 */

import { expect, assert } from "chai";
import DebugRequestManager, { DebugRequestError } from "../debugger/DebugRequestManager";

describe("Debug requests", function () {
  describe("DebugRequestManager", function () {
    it("allocates monotonically increasing sequence numbers", function () {
      const manager = new DebugRequestManager();

      const first = manager.allocateSequence();
      const second = manager.allocateSequence();
      const third = manager.allocateSequence();

      expect(second).to.equal(first + 1);
      expect(third).to.equal(second + 1);
    });

    it("resolves a tracked request with the response body", async function () {
      const manager = new DebugRequestManager();
      const seq = manager.allocateSequence();

      const promise = manager.track(seq, "getState", 5000);

      expect(manager.pendingCount).to.equal(1);
      expect(manager.resolveResponse(seq, true, { state: "ok" })).to.be.true;

      expect(await promise).to.deep.equal({ state: "ok" });
      expect(manager.pendingCount).to.equal(0);
    });

    it("rejects a response with an absent success flag (only explicit true resolves)", async function () {
      // Mirrors the official request-manager: reject on !success. A
      // malformed response, or a failure that carries response_message but
      // omits success, must never settle as success.
      const manager = new DebugRequestManager();
      const seq = manager.allocateSequence();

      const promise = manager.track(seq, "getState", 5000);
      manager.resolveResponse(seq, undefined, { state: "ok" });

      try {
        await promise;
        assert.fail("should have rejected");
      } catch (e: any) {
        expect(e).to.be.instanceOf(DebugRequestError);
        expect(e.kind).to.equal("rejected");
        expect(e.message).to.include("did not report success");
      }
      expect(manager.pendingCount).to.equal(0);
    });

    it("rejects a flagless response with the supplied peer message", async function () {
      const manager = new DebugRequestManager();
      const seq = manager.allocateSequence();

      const promise = manager.track(seq, "enableProfiler", 5000);
      manager.resolveResponse(seq, undefined, undefined, "profiler not available");

      try {
        await promise;
        assert.fail("should have rejected");
      } catch (e: any) {
        expect(e).to.be.instanceOf(DebugRequestError);
        expect(e.message).to.include("profiler not available");
      }
    });

    it("rejects a failed request with the peer-reported message", async function () {
      const manager = new DebugRequestManager();
      const seq = manager.allocateSequence();

      const promise = manager.track(seq, "setBreakpoint", 5000);
      manager.resolveResponse(seq, false, undefined, "not allowed");

      try {
        await promise;
        assert.fail("should have rejected");
      } catch (e: any) {
        expect(e).to.be.instanceOf(DebugRequestError);
        expect(e.kind).to.equal("rejected");
        expect(e.command).to.equal("setBreakpoint");
        expect(e.message).to.include("not allowed");
      }
      expect(manager.pendingCount).to.equal(0);
    });

    it("times out a request with an actionable error and no leak", async function () {
      const manager = new DebugRequestManager();
      const seq = manager.allocateSequence();

      const promise = manager.track(seq, "slowRequest", 10);

      try {
        await promise;
        assert.fail("should have timed out");
      } catch (e: any) {
        expect(e).to.be.instanceOf(DebugRequestError);
        expect(e.kind).to.equal("timeout");
        expect(e.message).to.include("slowRequest");
        expect(e.message).to.include("10ms");
      }

      expect(manager.pendingCount).to.equal(0);
      // A late response after the timeout is an unknown sequence.
      expect(manager.resolveResponse(seq, true, {})).to.be.false;
    });

    it("returns false for an unknown request sequence", function () {
      const manager = new DebugRequestManager();

      expect(manager.resolveResponse(12345, true, {})).to.be.false;
    });

    it("rejectSendFailure settles one tracked request immediately and clears its timeout", async function () {
      const manager = new DebugRequestManager();
      const seq = manager.allocateSequence();

      const promise = manager.track(seq, "getState", 5000);
      expect(manager.pendingCount).to.equal(1);

      expect(manager.rejectSendFailure(seq, "circular structure in args")).to.be.true;
      expect(manager.pendingCount, "the unsendable request must not stay pending until its timeout").to.equal(0);

      try {
        await promise;
        assert.fail("should have rejected");
      } catch (e: any) {
        expect(e).to.be.instanceOf(DebugRequestError);
        expect(e.kind).to.equal("sendFailure");
        expect(e.message).to.include("could not be sent");
        expect(e.message).to.include("circular structure in args");
      }

      // Already settled: a second rejection attempt is a no-op.
      expect(manager.rejectSendFailure(seq, "again")).to.be.false;
    });

    it("rejects every pending request on rejectAll and clears state", async function () {
      const manager = new DebugRequestManager();

      const seqA = manager.allocateSequence();
      const seqB = manager.allocateSequence();

      const outcomes = Promise.all(
        [manager.track(seqA, "a", 60000), manager.track(seqB, "b", 60000)].map((p) =>
          p.then(
            () => "resolved",
            (e: any) => e
          )
        )
      );

      expect(manager.pendingCount).to.equal(2);
      manager.rejectAll("Socket closed");

      for (const outcome of await outcomes) {
        expect(outcome).to.be.instanceOf(DebugRequestError);
        expect((outcome as DebugRequestError).kind).to.equal("disconnected");
        expect((outcome as DebugRequestError).message).to.include("Socket closed");
      }

      expect(manager.pendingCount).to.equal(0);
      expect(manager.resolveResponse(seqA, true, {}), "cleared requests must not resolve later").to.be.false;
    });
  });
});
