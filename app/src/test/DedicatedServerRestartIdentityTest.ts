// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * DedicatedServer run identity across restarts, in process with fake child
 * processes (no BDS): a superseded process's delayed stdout lines and close
 * event must not act on the replacement, and a restart (direct, close-only,
 * or deployment-driven) must wait for the old process's exit AND its
 * complete finalization before launching.
 *
 * Positive steps wait for the state they cause (writeLine barriers, the stop
 * command reaching the fake process's stdin, the backup being entered).
 * "Still waiting" checks then give an unblocked restart SETTLE_MS to show
 * itself: it would reach onServerStarting within a few milliseconds, so the
 * window only has to outlast that, not any production timer. The listen delay
 * is long so debugger setup stays out of the way, as it did with the
 * production 3-second delay.
 */

import { expect } from "chai";
import { DedicatedServerStatus } from "../local/DedicatedServer";
import {
  DebugTestScope,
  IFakeServerProcess,
  createFakeProcess,
  waitOutWindow,
  waitUntil,
  writeLine,
} from "./DebugTestHelpers";

const SETTLE_MS = 50;

/** Commands the server wrote to a fake process's stdin, one entry per line. */
function captureStdin(proc: IFakeServerProcess): string[] {
  const lines: string[] = [];

  proc.stdin.on("data", (data: Buffer) => {
    lines.push(
      ...data
        .toString()
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
    );
  });

  return lines;
}

/** Let every pending promise continuation run. */
function flushPromiseContinuations(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("DedicatedServer restart identity", function () {
  let scope: DebugTestScope;

  beforeEach(function () {
    scope = new DebugTestScope();
  });

  afterEach(async function () {
    await scope.dispose();
  });

  /** A started-capable server with fake process A attached and its stdout wired. */
  async function createServerWithProcess(name: string, pid: number, options?: { autoRestartBaseDelayMs?: number }) {
    const { server, env } = await scope.createServer(name, {
      onDisk: true,
      timings: { debugListenDelayMs: 60000, ...options },
    });
    (server as any).runCommand = async () => {};
    server.debuggerStreamingEnabled = false;

    const procA = createFakeProcess(pid);
    server.attachProcess(procA as any);
    const stdoutA = scope.attachOutput(server);
    // Registered after the stdout drain, so it runs first on dispose: a
    // handler still awaiting this process's exit must not wedge the drain.
    scope.defer(() => {
      procA.emit("exit", 0);
    });

    return { server, env, procA, stdoutA };
  }

  describe("Process identity across restart", function () {
    it("ignores a superseded process's delayed lifecycle lines and close event", async function () {
      // Regression: only debugger readiness/failure lines carried a stream
      // identity. stopServer() writes "stop" and returns without waiting for
      // exit, so a restart can attach replacement process B while A's stdout
      // is still draining buffered lines and A's close event is still
      // pending. A's delayed "Server started" re-ran started handling and
      // debugger setup against B's run; A's delayed "Quit correctly" called
      // continueStopServer(), which cleared B's process handle and waited on
      // B's exit (leaving B running unmanaged); A's close event finalized -
      // and could auto-restart - against B.
      const { server, procA, stdoutA } = await createServerWithProcess("proc-identity-test", 50001);
      // finalizeStopServer's legacy backup would touch real world folders
      // this synthetic slot does not have.
      (server as any).doBackup = async () => {};

      let startedEvents = 0;
      server.onServerStarted.subscribe(() => startedEvents++);

      // ...then a restart supersedes A with process B.
      const procB = createFakeProcess(50002);
      server.attachProcess(procB as any);
      const stdoutB = scope.attachOutput(server);
      scope.defer(() => {
        procB.emit("exit", 0);
      });

      // B reaches the started state normally.
      await writeLine(server, stdoutB, "Server started.");
      expect(server.status).to.equal(DedicatedServerStatus.started);
      expect(startedEvents).to.equal(1);

      // A's delayed "Server started" drains after B became active - it
      // must not re-run started handling (or debugger setup) for B's run.
      await writeLine(server, stdoutA, "Server started.");
      expect(startedEvents, "a superseded process's Server started must be ignored").to.equal(1);

      // A's delayed "Quit correctly" must not clear B's process handle.
      await writeLine(server, stdoutA, "Quit correctly");
      expect(server.isProcessActive, "a superseded process's quit line must not clear the current handle").to.be.true;
      expect(server.status, "a superseded process's quit line must not stop the server").to.equal(
        DedicatedServerStatus.started
      );

      // A's close event must not finalize (or auto-restart) against B.
      procA.emit("close", 0);
      await flushPromiseContinuations();
      expect(server.isProcessActive, "a superseded process's close must not clear the current handle").to.be.true;
      expect(server.status).to.equal(DedicatedServerStatus.started);

      // B's OWN quit line still stops the server: the handle survived A's
      // noise, so continueStopServer takes it and finalizes once B exits.
      stdoutB.write("Quit correctly\n");
      await waitUntil(() => !server.isProcessActive, "the current process's quit line must clear the handle");
      procB.exitCode = 0;
      procB.emit("exit", 0);
      await waitUntil(() => server.status === DedicatedServerStatus.stopped, "the server to finalize the stop");
    });

    it("restart waits for the previous process's termination before attempting the replacement start", async function () {
      // Regression: startServer(true) awaited only DELIVERY of the stop
      // command, not the specific old child's exit, so the replacement
      // spawned while the old process still lived - two processes
      // contending for the slot, with the old one's buffered callbacks
      // racing the new one's startup. The restart must not begin its start
      // attempt (observable via onServerStarting) until the previous
      // process has terminated.
      const { server, procA, stdoutA } = await createServerWithProcess("restart-serialization-test", 50003);
      (server as any).doBackup = async () => {};
      const stdinA = captureStdin(procA);

      let startingEvents = 0;
      server.onServerStarting.subscribe(() => startingEvents++);

      // Reach the started state so startServer(true) takes the restart branch.
      await writeLine(server, stdoutA, "Server started.");
      expect(server.status).to.equal(DedicatedServerStatus.started);

      // A's exit is DELAYED past B's start attempt - the restart must
      // hold at the termination wait, not proceed. An explicit start with
      // no worldSettings keeps startServer from arming a periodic backup
      // interval that would keep the test process alive.
      let settled = false;
      const restartPromise = server.startServer(true, { mode: undefined, iagree: true }).then((result) => {
        settled = true;
        return result;
      });

      // The stop command was delivered; the restart now waits for A to exit.
      await waitUntil(() => stdinA.includes("stop"), "the restart to deliver the stop command");
      await waitOutWindow(SETTLE_MS);

      expect(startingEvents, "the replacement start must not begin while the previous process is alive").to.equal(0);
      expect(settled, "the restart must still be waiting on the previous process").to.be.false;

      // A finally terminates: the restart may now proceed. In this
      // synthetic slot the start then fails preflight (no BDS executable)
      // - fine; the regression is about ordering, not about spawning.
      procA.exitCode = 0;
      procA.emit("exit", 0);

      await restartPromise;
      expect(startingEvents, "the start attempt must begin only after the previous process terminated").to.equal(1);
    });

    it("restart waits for the previous run's complete finalization, not just its process exit", async function () {
      // Regression: on a graceful restart, continueStopServer() and the
      // restart's termination wait both unblock from the same process exit.
      // Finalization could then pause in doBackup() while the replacement
      // launched, and later dispatch onServerStopped, remove the
      // replacement's PID file, and write #status = stopped over the live
      // replacement. The restart must hold until finalization completes.
      const { server, procA, stdoutA } = await createServerWithProcess("restart-finalization-test", 50007);

      // Finalization parks inside the backup - the window the regression
      // exploits.
      let releaseBackup: () => void = () => {};
      const backupGate = new Promise<void>((resolve) => (releaseBackup = resolve));
      let backupEntered = false;
      (server as any).doBackup = async () => {
        backupEntered = true;
        await backupGate;
      };
      scope.defer(() => releaseBackup());

      let startingEvents = 0;
      server.onServerStarting.subscribe(() => startingEvents++);

      await writeLine(server, stdoutA, "Server started.");
      expect(server.status).to.equal(DedicatedServerStatus.started);

      // The graceful-stop acknowledgement begins continueStopServer, which
      // publishes its finalization and awaits the exit.
      stdoutA.write("Quit correctly\n");
      await waitUntil(() => !server.isProcessActive, "continueStopServer to take the process handle");

      let settled = false;
      const restartPromise = server.startServer(true, { mode: undefined, iagree: true }).then((result) => {
        settled = true;
        return result;
      });

      // The exit releases both waiters; finalization parks in the backup.
      procA.exitCode = 0;
      procA.emit("exit", 0);
      await waitUntil(() => backupEntered, "finalization to park in the backup");
      await waitOutWindow(SETTLE_MS);

      expect(startingEvents, "the replacement must not start while the old run's finalization is pending").to.equal(0);
      expect(settled, "the restart must still be holding on the previous run's finalization").to.be.false;

      // Finalization completes; only now may the restart proceed (it then
      // fails preflight in this synthetic slot, which is fine - the
      // regression is about ordering).
      releaseBackup();
      await restartPromise;
      expect(startingEvents, "the start attempt must begin only after finalization completed").to.equal(1);
    });

    it("a close-only restart adopts finalization and the late close cannot finalize or auto-restart", async function () {
      // Regression for the force-kill/crash edge: the old child exits
      // WITHOUT the graceful "Quit correctly" acknowledgement (so
      // continueStopServer never publishes a finalization), releasing the
      // restart's termination wait; its close event lands only later, as
      // late as the replacement's startup preflight, where the identity
      // guard rightly skips it - so with nobody finalizing, the backup
      // interval and shutdown backup leaked. The restart must adopt the
      // finalization before launching, and the late close must no-op.
      // A 5 ms auto-restart base keeps the longest possible backoff (16x)
      // inside the window checked below.
      const { server, procA, stdoutA } = await createServerWithProcess("restart-close-only-test", 50017, {
        autoRestartBaseDelayMs: 5,
      });
      const stdinA = captureStdin(procA);

      let backupRuns = 0;
      (server as any).doBackup = async () => {
        backupRuns++;
      };

      let startingEvents = 0;
      let stoppedEvents = 0;
      server.onServerStarting.subscribe(() => startingEvents++);
      server.onServerStopped.subscribe(() => stoppedEvents++);

      await writeLine(server, stdoutA, "Server started.");
      expect(server.status).to.equal(DedicatedServerStatus.started);

      // Restart: the old process exits (no "Quit correctly", no close yet).
      const restartPromise = server.startServer(true, { mode: undefined, iagree: true });
      await waitUntil(() => stdinA.includes("stop"), "the restart to deliver the stop command");
      procA.exitCode = 0;
      procA.emit("exit", 0);

      await restartPromise;
      expect(startingEvents, "the restart's own start attempt").to.equal(1);
      expect(stoppedEvents, "exactly one finalization - the adopted one").to.equal(1);
      expect(backupRuns, "the shutdown backup must not be skipped on the close-only path").to.equal(1);

      // A's close finally lands, after the replacement's startup began.
      procA.emit("close", 0);

      // Longer than the longest auto-restart backoff (5 ms x 16): a wrongly
      // surviving auto-restart would have re-entered startServer by now.
      await waitOutWindow(150);

      expect(stoppedEvents, "the late close must not run a second finalization").to.equal(1);
      expect(backupRuns, "the late close must not run a second backup").to.equal(1);
      expect(startingEvents, "the late close must not auto-restart against the replacement").to.equal(1);
    });

    it("a deployment-driven restart waits for the old process's exit and finalization before launching", async function () {
      // Regression: deploy() flips #status to stopped before calling
      // stopServer()/startServer(true), so a restart wait gated on #status
      // was skipped entirely on the deployment path - the replacement could
      // launch while the old process still owned the slot's files and ports,
      // and before the old run's finalization (including its backup)
      // completed. The launch is now serialized on run identity
      // (#activeProcess / #stopFinalization), which deployment cannot bypass.
      const { server, env, procA, stdoutA } = await createServerWithProcess("deploy-restart-test", 50021);
      const stdinA = captureStdin(procA);

      // Finalization parks inside the backup - the window the regression
      // exploits.
      let releaseBackup: () => void = () => {};
      const backupGate = new Promise<void>((resolve) => (releaseBackup = resolve));
      let backupEntered = false;
      (server as any).doBackup = async () => {
        backupEntered = true;
        await backupGate;
      };
      scope.defer(() => releaseBackup());

      let startingEvents = 0;
      server.onServerStarting.subscribe(() => startingEvents++);

      const deploySource = env.resultsFolder.ensureFolder("deploy-restart-src");
      await deploySource.ensureExists();

      await writeLine(server, stdoutA, "Server started.");
      expect(server.status).to.equal(DedicatedServerStatus.started);

      // deploy() takes the restart path: flips #status to stopped, delivers
      // "stop", and calls startServer(true) - the exact bypass sequence.
      let deploySettled = false;
      const deployPromise = server.deploy(deploySource, true, false).then(() => (deploySettled = true));
      await waitUntil(() => stdinA.includes("stop"), "the deployment to deliver the stop command");
      await waitOutWindow(SETTLE_MS);

      expect(startingEvents, "the replacement must not launch while the old process is alive").to.equal(0);
      expect(deploySettled, "the deploy must be holding on the old process's termination").to.be.false;

      // The old server acknowledges the stop; its finalization is
      // published, and parks in the backup once the process exits.
      stdoutA.write("Quit correctly\n");
      await waitUntil(() => !server.isProcessActive, "continueStopServer to take the process handle");
      procA.exitCode = 0;
      procA.emit("exit", 0);
      await waitUntil(() => backupEntered, "finalization to park in the backup");
      await waitOutWindow(SETTLE_MS);

      expect(startingEvents, "the replacement must not launch while the old run's finalization is pending").to.equal(0);
      expect(deploySettled, "the deploy must still be holding on the old run's finalization").to.be.false;

      // Finalization completes; only now may the launch proceed (it then
      // fails preflight in this synthetic slot, which is fine - the
      // regression is about ordering).
      releaseBackup();
      await deployPromise;
      expect(startingEvents, "the launch must begin only after the old run fully finalized").to.equal(1);
    });

    it("a rejecting shutdown backup is reported without wedging the restart or the stop state", async function () {
      // Regression: the finalization promise is awaited by restart, so a
      // doBackup() rejection propagated through the bare await and aborted
      // the restart with no process attached while #status still read
      // "started". The failure must be reported (onServerError) while the
      // stop bookkeeping (onServerStopped, #status = stopped) completes and
      // the restart proceeds.
      const { server, procA, stdoutA } = await createServerWithProcess("restart-backup-reject-test", 50019);

      (server as any).doBackup = async () => {
        throw new Error("disk full during shutdown backup");
      };

      let startingEvents = 0;
      let stoppedEvents = 0;
      const errors: string[] = [];
      server.onServerStarting.subscribe(() => startingEvents++);
      server.onServerStopped.subscribe(() => stoppedEvents++);
      server.onServerError.subscribe((_s, message) => errors.push(message));

      await writeLine(server, stdoutA, "Server started.");
      expect(server.status).to.equal(DedicatedServerStatus.started);

      stdoutA.write("Quit correctly\n");
      await waitUntil(() => !server.isProcessActive, "continueStopServer to take the process handle");
      procA.exitCode = 0;
      procA.emit("exit", 0);

      // The restart must NOT reject on the backup failure; it proceeds to
      // its own start attempt (which then fails preflight in this
      // synthetic slot - unrelated to the regression).
      await server.startServer(true, { mode: undefined, iagree: true });

      expect(startingEvents, "the restart must still reach its start attempt").to.equal(1);
      expect(stoppedEvents, "the stop bookkeeping must complete despite the backup failure").to.equal(1);
      expect(
        errors.some((message) => message.includes("Shutdown backup failed")),
        "the backup failure must be reported through onServerError"
      ).to.be.true;
    });
  });
});
