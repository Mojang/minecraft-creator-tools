// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Shared helpers for the script-debugger tests (MinecraftDebugClient*Test,
 * DedicatedServerDebug*Test, DedicatedServerRestartIdentityTest).
 *
 * - FAST_CLIENT_TIMINGS / FAST_SERVER_TIMINGS replace the production retry,
 *   handshake, listen-delay, and reconnect windows, so no test waits out a
 *   real timer. The production defaults are pinned by their own unit tests.
 * - waitUntil / waitForEvent wait for a condition or an event, never a fixed
 *   duration. waitOutWindow is only for "nothing happens" checks, and only
 *   with an injected (tens of ms) window.
 * - DebugTestScope owns everything a test starts (mock servers, clients,
 *   DedicatedServers and the process listeners their ServerManager adds,
 *   stdout streams, stubbed statics) and releases it in afterEach, even when
 *   an assertion fails, so nothing leaks into the next test or keeps the
 *   mocha process alive.
 */

import { EventEmitter } from "events";
import * as fs from "fs";
import { AddressInfo, createServer } from "net";
import * as path from "path";
import { PassThrough } from "stream";
import { IEvent } from "ste-events";
import MinecraftDebugClient, { IDebugClientTimings } from "../debugger/MinecraftDebugClient";
import DebugPortRegistry from "../debugger/DebugPortRegistry";
import DedicatedServer, { IDedicatedServerTimings } from "../local/DedicatedServer";
import NodeStorage from "../local/NodeStorage";
import ServerManager from "../local/ServerManager";
import TestPaths, { ITestEnvironment } from "./TestPaths";
import MockMinecraftDebugServer, { IMockMinecraftDebugServerOptions } from "./stubs/debugger/MockMinecraftDebugServer";

/** Client timings for tests: the same retry shape as production, scaled to milliseconds. */
export const FAST_CLIENT_TIMINGS: Readonly<IDebugClientTimings> = Object.freeze({
  connectAttempts: 5,
  connectRetryBaseDelayMs: 10,
  connectAttemptTimeoutMs: 500,
  handshakeTimeoutMs: 300,
});

/** Total time a fast client spends in retry backoff before it gives up (10 + 20 + 40 + 80 ms). */
export const FAST_CLIENT_RETRY_WINDOW_MS = 150;

/** DedicatedServer timings for tests; every debug client it creates uses FAST_CLIENT_TIMINGS. */
export const FAST_SERVER_TIMINGS: Readonly<IDedicatedServerTimings> = Object.freeze({
  debugListenDelayMs: 10,
  debugListenerReadyTimeoutMs: 1000,
  debugReconnectBaseDelayMs: 20,
  reattachSettleSlackMs: 100,
  autoRestartBaseDelayMs: 50,
  debugClient: FAST_CLIENT_TIMINGS,
});

/**
 * Resolve once `predicate` holds, polling every 5 ms. Rejects with
 * `description` after `timeoutMs`, so a failure names what never happened.
 */
export async function waitUntil(
  predicate: () => boolean,
  description: string,
  timeoutMs: number = 1500
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Resolve with the next value dispatched on a ste-events event. */
export function waitForEvent<TSender, TArgs>(
  event: IEvent<TSender, TArgs>,
  description: string,
  timeoutMs: number = 1500
): Promise<TArgs> {
  return new Promise<TArgs>((resolve, reject) => {
    const handler = (_sender: TSender, args: TArgs) => {
      clearTimeout(timer);
      event.unsubscribe(handler);
      resolve(args);
    };

    const timer = setTimeout(() => {
      event.unsubscribe(handler);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for event: ${description}`));
    }, timeoutMs);

    event.subscribe(handler);
  });
}

/**
 * Let an injected timing window elapse, for assertions that something does
 * NOT happen within it. Only use with a FAST_* window, never a production one.
 */
export function waitOutWindow(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A localhost port with nothing listening on it (bound once, then released). */
export async function getFreePort(): Promise<number> {
  const probe = createServer();

  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "localhost", () => resolve());
  });

  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  return port;
}

/**
 * The first of `count` consecutive ports that DebugPortRegistry's own probe
 * sees as free - for tests that let the real registry reserve a preferred
 * port (and, with count > 1, its fallback candidates).
 */
export async function getFreeDebugPorts(count: number = 1): Promise<number> {
  for (let tries = 0; tries < 20; tries++) {
    const base = await getFreePort();

    if (base + count > 65535) {
      continue;
    }

    let allFree = true;

    for (let port = base; port < base + count && allFree; port++) {
      allFree = await DebugPortRegistry.isPortFree(port);
    }

    if (allFree) {
      return base;
    }
  }

  throw new Error(`Could not find ${count} consecutive free ports for the debugger test`);
}

/** Wait until the client finished the ProtocolEvent handshake. */
export function waitForConnected(client: MinecraftDebugClient, timeoutMs?: number): Promise<void> {
  return waitUntil(() => client.isConnected, "the debug client to complete the handshake", timeoutMs);
}

let barrierCounter = 0;

/**
 * Frame barrier: send a PrintEvent and wait for the client to dispatch it.
 * The client handles frames in order, so every frame sent before the barrier
 * has been fully processed when this resolves - a deterministic replacement
 * for "sleep, then assert nothing happened".
 */
export async function frameBarrier(mock: MockMinecraftDebugServer, client: MinecraftDebugClient): Promise<void> {
  const marker = `barrier-${++barrierCounter}`;
  let seen = false;

  const handler = (_client: MinecraftDebugClient, event: { message?: string }) => {
    if (event.message === marker) {
      seen = true;
    }
  };

  client.onPrint.subscribe(handler);

  try {
    mock.sendPrintEvent("info", marker);
    await waitUntil(() => seen, `frame barrier ${marker} to reach the client`);
  } finally {
    client.onPrint.unsubscribe(handler);
  }
}

/** A stand-in for a BDS child process: stdin plus the exit/close events DedicatedServer listens for. */
export interface IFakeServerProcess extends EventEmitter {
  stdin: PassThrough;
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

export function createFakeProcess(pid: number): IFakeServerProcess {
  const proc = new EventEmitter() as IFakeServerProcess;
  proc.stdin = new PassThrough();
  proc.pid = pid;
  proc.exitCode = null;
  proc.signalCode = null;

  return proc;
}

/**
 * Write one line to a server's stdout stream and wait until directOutput()
 * has finished handling it. directOutput handles lines strictly in order and
 * records each one in outputLines last (including a superseded stream's
 * lines), so this is a deterministic barrier for the line's synchronous
 * effects. Don't use it for a line whose handling awaits something the test
 * still has to trigger (for example "Quit correctly" awaiting the process exit).
 */
export async function writeLine(server: DedicatedServer, stdout: PassThrough, line: string): Promise<void> {
  const before = server.outputLines.length;
  stdout.write(line + "\n");
  await waitUntil(() => server.outputLines.length > before, `the server to handle "${line}"`);
}

export interface ITestServerOptions {
  /**
   * Create the slot folder on disk under test/results (`<results>/<name>/`),
   * for flows that read or write server files. By default the slot path is
   * `<name>-path` and does not exist.
   */
  onDisk?: boolean;
  /** Overrides on top of FAST_SERVER_TIMINGS. */
  timings?: Partial<IDedicatedServerTimings>;
}

export interface ITestServer {
  server: DedicatedServer;
  dsm: ServerManager;
  env: ITestEnvironment;
  serverPath: string;
}

/**
 * Owns everything a debugger test starts and releases it in dispose().
 * Create one in beforeEach and dispose it in afterEach.
 */
export class DebugTestScope {
  private _cleanups: (() => void | Promise<void>)[] = [];

  /** Run `cleanup` on dispose (in reverse registration order). */
  defer(cleanup: () => void | Promise<void>): void {
    this._cleanups.push(cleanup);
  }

  /** Replace `target[key]` for this test only. */
  replace<T extends object, K extends keyof T>(target: T, key: K, value: unknown): void {
    const original = target[key];
    (target as any)[key] = value;
    this.defer(() => {
      (target as any)[key] = original;
    });
  }

  async startMockServer(options?: IMockMinecraftDebugServerOptions): Promise<MockMinecraftDebugServer> {
    const mock = new MockMinecraftDebugServer(options);
    this.defer(() => mock.stop());
    await mock.start();

    return mock;
  }

  /** A client with FAST_CLIENT_TIMINGS (or `timings`) that is disconnected on dispose. */
  createClient(timings: Partial<IDebugClientTimings> = FAST_CLIENT_TIMINGS): MinecraftDebugClient {
    const client = new MinecraftDebugClient(timings);
    this.defer(() => client.disconnect());

    return client;
  }

  /** Connect a fast client to the mock and wait for the handshake to complete. */
  async connectClient(mock: MockMinecraftDebugServer): Promise<MinecraftDebugClient> {
    const client = this.createClient();
    await client.connect("localhost", mock.port);
    await waitForConnected(client);

    return client;
  }

  /**
   * A DedicatedServer with FAST_SERVER_TIMINGS whose debugger work, polling,
   * and port reservations are released on dispose.
   */
  async createServer(name: string, options?: ITestServerOptions): Promise<ITestServer> {
    const env = await TestPaths.createTestEnvironment();
    const dsm = this.createServerManager(env);
    let serverPath = name + "-path";

    if (options?.onDisk) {
      // Normalized absolute path: startServer's validateFolderPath rejects
      // paths containing ".." segments.
      serverPath = path.resolve(env.resultsFolder.fullPath, name) + NodeStorage.platformFolderDelimiter;
      fs.mkdirSync(serverPath, { recursive: true });
    }

    const server = new DedicatedServer(name, dsm, env.localEnv, serverPath, env.resultsFolder, {
      timings: { ...FAST_SERVER_TIMINGS, ...options?.timings },
    });

    this.defer(() => {
      server.cancelDebuggerWork(`${name} test cleanup`);
      server.stopPlayerPositionPolling();
      DebugPortRegistry.releaseAllForOwner(serverPath);
    });

    return { server: server, dsm: dsm, env: env, serverPath: serverPath };
  }

  /**
   * A ServerManager whose process-level signal and uncaughtException
   * handlers are removed on dispose. Each ServerManager registers them in
   * its constructor; left in place they pile up across the shared mocha
   * process, and the uncaughtException one would exit it.
   */
  createServerManager(env: ITestEnvironment): ServerManager {
    const events = ["SIGTERM", "SIGINT", "SIGBREAK", "uncaughtException"] as const;
    const before = new Map(events.map((e) => [e, new Set(process.listeners(e as any))]));

    const dsm = new ServerManager(env.localEnv, env.creatorTools);

    for (const event of events) {
      const added = process.listeners(event as any).filter((l) => !before.get(event)!.has(l));
      this.defer(() => {
        for (const listener of added) {
          process.removeListener(event as any, listener);
        }
      });
    }

    return dsm;
  }

  /** Feed the server a fake stdout stream; it is ended and drained on dispose. */
  attachOutput(server: DedicatedServer): PassThrough {
    const stdout = new PassThrough();
    const outputDone = server.directOutput(stdout);

    this.defer(async () => {
      stdout.end();
      await outputDone;
    });

    return stdout;
  }

  async dispose(): Promise<void> {
    const cleanups = this._cleanups.reverse();
    this._cleanups = [];
    let firstError: unknown;

    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch (e) {
        firstError = firstError ?? e;
      }
    }

    if (firstError !== undefined) {
      throw firstError;
    }
  }
}
