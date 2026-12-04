// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Unit tests for the debug panel's late-mount hydration gate
 * (DebugPanelHydration.ts). The snapshot request (REST /status in web mode,
 * debug-status IPC in Electron) is asynchronous, so a snapshot that resolves
 * after a newer live event or a source swap must be discarded. Each test
 * resolves a controllable promise in the order under test; nothing waits.
 */

import { expect, assert } from "chai";
import { HydrationGate, applyHydrationSnapshot } from "../debugger/DebugPanelHydration";

describe("Debug panel hydration", function () {
  describe("late mount", function () {
    describe("Late-Mount Hydration Staleness", function () {
      /**
       * The hydration snapshot (REST /status in web mode, debug-status IPC in
       * Electron mode) is asynchronous: a live disconnect/schema/reconnect
       * event or a transport swap can land while the request is pending, and
       * the older response must then be DISCARDED - applying it would restore
       * stale connection, ownership, capabilities, or schema over newer live
       * state. These deferred regressions resolve the snapshot AFTER such an
       * event and verify it is ignored. They exercise the exact gate + apply
       * path DebugStatsPanel uses (DebugPanelHydration.ts): the panel's live
       * handlers call noteSessionEvent(), its mount/update lifecycle calls
       * setSource(), and both hydrators run through applyHydrationSnapshot.
       */

      function deferredSnapshot<T>(): { promise: Promise<T | undefined>; resolve: (value: T | undefined) => void } {
        let resolve!: (value: T | undefined) => void;
        const promise = new Promise<T | undefined>((r) => (resolve = r));
        return { promise: promise, resolve: resolve };
      }

      it("discards a snapshot that resolves after a newer live session event", async function () {
        // Same staleness rule for each of the live events the panel notes:
        // reconnect (debugConnected), disconnect (debugDisconnected), and
        // schema (debugSchema).
        for (const liveEvent of ["debugConnected", "debugDisconnected", "debugSchema"]) {
          const gate = new HydrationGate();
          gate.setSource("server-a");

          const snapshot = deferredSnapshot<{ debugConnectionState: string }>();
          let applied: { debugConnectionState: string } | undefined;

          const outcomePromise = applyHydrationSnapshot(
            gate,
            () => snapshot.promise,
            (value) => (applied = value)
          );

          // The live event arrives while the hydration request is pending...
          gate.noteSessionEvent();

          // ...and the older snapshot resolves afterwards.
          snapshot.resolve({ debugConnectionState: "connected" });

          expect(await outcomePromise, `snapshot must be superseded by ${liveEvent}`).to.equal("discarded");
          expect(applied, `stale snapshot must not be applied after ${liveEvent}`).to.be.undefined;
        }
      });

      it("discards a snapshot from a swapped-out minecraft instance and applies the new instance's", async function () {
        const gate = new HydrationGate();
        const minecraftA = { id: "instance-a" };
        const minecraftB = { id: "instance-b" };

        // Mount against instance A; its hydration request goes out.
        gate.setSource(minecraftA);
        const staleSnapshot = deferredSnapshot<string>();
        let staleApplied = false;
        const stalePromise = applyHydrationSnapshot(
          gate,
          () => staleSnapshot.promise,
          () => (staleApplied = true)
        );

        // The panel is repointed at instance B while A's request is still
        // pending (componentDidUpdate re-sources the gate before
        // re-hydrating), and B's hydration goes out.
        gate.setSource(minecraftB);
        const freshSnapshot = deferredSnapshot<string>();
        let freshApplied: string | undefined;
        const freshPromise = applyHydrationSnapshot(
          gate,
          () => freshSnapshot.promise,
          (value) => (freshApplied = value)
        );

        // Both responses arrive late, the stale one first.
        staleSnapshot.resolve("slot-config-from-instance-a");
        freshSnapshot.resolve("slot-config-from-instance-b");

        expect(await stalePromise, "old instance's snapshot must be discarded").to.equal("discarded");
        expect(await freshPromise, "active instance's snapshot must be applied").to.equal("applied");
        expect(staleApplied).to.be.false;
        expect(freshApplied).to.equal("slot-config-from-instance-b");
      });

      it("applies a snapshot when nothing supersedes it, and tolerates empty/failed fetches", async function () {
        const gate = new HydrationGate();
        const source = { id: "steady-source" };
        gate.setSource(source);
        // Re-setting the SAME source must not supersede (componentDidUpdate
        // runs on every render; only a real swap counts).
        gate.setSource(source);

        let applied: string | undefined;
        const outcome = await applyHydrationSnapshot(
          gate,
          async () => "slot-config",
          (value) => (applied = value)
        );

        expect(outcome).to.equal("applied");
        expect(applied).to.equal("slot-config");

        // A snapshot that resolves to nothing (e.g., non-OK response) and a
        // fetch that throws are reported distinctly and apply nothing.
        expect(
          await applyHydrationSnapshot(
            gate,
            async () => undefined,
            () => assert.fail("must not apply an empty snapshot")
          )
        ).to.equal("empty");

        expect(
          await applyHydrationSnapshot(
            gate,
            async () => {
              throw new Error("network down");
            },
            () => assert.fail("must not apply after a failed fetch")
          )
        ).to.equal("failed");
      });

      it("discards an older overlapping request after the newer one applied (newest-first resolution)", async function () {
        // The panel legitimately starts two same-source hydrations (one from
        // mount, one from the subscribe path). If the NEWER response applies
        // first and the older request resolves later, the older snapshot must
        // be discarded - not overwrite the fresher connection/schema/
        // ownership state it would otherwise regress.
        const gate = new HydrationGate();
        gate.setSource("server-a");

        const older = deferredSnapshot<string>();
        const olderPromise = applyHydrationSnapshot(
          gate,
          () => older.promise,
          () => assert.fail("older overlapping snapshot must not apply")
        );

        const newer = deferredSnapshot<string>();
        let newerApplied: string | undefined;
        const newerPromise = applyHydrationSnapshot(
          gate,
          () => newer.promise,
          (value) => (newerApplied = value)
        );

        // Newest-first: the newer response lands and applies...
        newer.resolve("fresh-slot-config");
        expect(await newerPromise).to.equal("applied");
        expect(newerApplied).to.equal("fresh-slot-config");

        // ...then the older response finally resolves and must be discarded.
        older.resolve("stale-slot-config");
        expect(await olderPromise).to.equal("discarded");
      });

      it("still applies the older snapshot when the newer overlapping request fails or is empty", async function () {
        // On web mount, _trySubscribe() and componentDidMount() legitimately
        // start two same-source hydrations back to back. Merely BEGINNING the
        // newer request must not invalidate the older: if the newer fetch
        // fails (or returns empty) while the older succeeds, the older usable
        // snapshot is the only one there is - discarding it would leave an
        // idle connected session stranded at "Connecting..." because nothing
        // retries once _hasSubscribed sticks.
        for (const newerOutcome of ["failed", "empty"] as const) {
          const gate = new HydrationGate();
          gate.setSource("server-a");

          const older = deferredSnapshot<string>();
          let olderApplied: string | undefined;
          const olderPromise = applyHydrationSnapshot(
            gate,
            () => older.promise,
            (value) => (olderApplied = value)
          );

          const newer = deferredSnapshot<string>();
          const newerPromise = applyHydrationSnapshot(
            gate,
            async () => {
              const value = await newer.promise;
              if (newerOutcome === "failed") {
                throw new Error("network down");
              }
              return value;
            },
            () => assert.fail("the newer unusable request must not apply")
          );

          // The newer request resolves unusable first...
          newer.resolve(undefined);
          expect(await newerPromise).to.equal(newerOutcome);

          // ...then the older usable response arrives and must still apply.
          older.resolve("only-usable-slot-config");
          expect(await olderPromise, `older snapshot must apply after newer ${newerOutcome}`).to.equal("applied");
          expect(olderApplied).to.equal("only-usable-slot-config");
        }
      });

      it("lets a newer usable snapshot overwrite an already-applied older one", async function () {
        // Oldest-first resolution: the older request applies, then the newer
        // (fresher) response arrives - newest-usable-wins means it applies
        // over the older state rather than being discarded.
        const gate = new HydrationGate();
        gate.setSource("server-a");

        const older = deferredSnapshot<string>();
        const olderPromise = applyHydrationSnapshot(
          gate,
          () => older.promise,
          () => {}
        );

        const newer = deferredSnapshot<string>();
        let newerApplied: string | undefined;
        const newerPromise = applyHydrationSnapshot(
          gate,
          () => newer.promise,
          (value) => (newerApplied = value)
        );

        older.resolve("older-slot-config");
        expect(await olderPromise).to.equal("applied");

        newer.resolve("fresher-slot-config");
        expect(await newerPromise).to.equal("applied");
        expect(newerApplied).to.equal("fresher-slot-config");
      });
    });
  });
});
