// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Pins the production timing windows of the script debugger. MinecraftDebugClient
 * and DedicatedServer take their retry, handshake, listen-delay, readiness,
 * reconnect, reattach, and auto-restart windows as injectable timings so tests
 * can pass short ones; these cases keep the production defaults from drifting
 * unnoticed.
 */

import { expect } from "chai";
import MinecraftDebugClient, {
  DEFAULT_DEBUG_CLIENT_TIMINGS,
  PROTOCOL_HANDSHAKE_TIMEOUT_MS,
  connectRetryDelayMs,
} from "../debugger/MinecraftDebugClient";
import { DEFAULT_DEDICATED_SERVER_TIMINGS } from "../local/DedicatedServer";

describe("Debugger timing defaults", function () {
  describe("Debug client timings", function () {
    it("keeps the production retry schedule and handshake window as the defaults", function () {
      expect(DEFAULT_DEBUG_CLIENT_TIMINGS).to.deep.equal({
        connectAttempts: 5,
        connectRetryBaseDelayMs: 1000,
        connectAttemptTimeoutMs: 5000,
        handshakeTimeoutMs: 10000,
      });
      expect(PROTOCOL_HANDSHAKE_TIMEOUT_MS).to.equal(10000);
      expect(new MinecraftDebugClient().timings).to.deep.equal(DEFAULT_DEBUG_CLIENT_TIMINGS);

      // 0 + 1000 + 2000 + 4000 + 8000 ms between the five dials.
      const schedule = [0, 1, 2, 3, 4].map((attempt) =>
        connectRetryDelayMs(attempt, DEFAULT_DEBUG_CLIENT_TIMINGS.connectRetryBaseDelayMs)
      );
      expect(schedule).to.deep.equal([0, 1000, 2000, 4000, 8000]);
    });

    it("applies partial timing overrides on top of the defaults", function () {
      const client = new MinecraftDebugClient({ handshakeTimeoutMs: 50 });

      expect(client.timings).to.deep.equal({ ...DEFAULT_DEBUG_CLIENT_TIMINGS, handshakeTimeoutMs: 50 });
    });
  });

  describe("Dedicated server timings", function () {
    it("keeps the production debugger and restart windows as the defaults", function () {
      expect(DEFAULT_DEDICATED_SERVER_TIMINGS).to.deep.equal({
        debugListenDelayMs: 3000,
        debugListenerReadyTimeoutMs: 15000,
        debugReconnectBaseDelayMs: 2000,
        reattachSettleSlackMs: 2000,
        autoRestartBaseDelayMs: 1000,
      });
    });
  });
});
