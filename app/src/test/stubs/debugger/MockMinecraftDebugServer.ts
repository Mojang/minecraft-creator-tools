// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * MockMinecraftDebugServer
 *
 * Simulates Minecraft's script debug endpoint on a real loopback TCP socket,
 * speaking the length-prefixed protocol through the real
 * DebugMessageStreamParser. The MinecraftDebugClient* and
 * DedicatedServerDebug* tests use it as the contract boundary behind the
 * debugger adapter seam (see docs/adr/0001-minecraft-debugger-reuse.md).
 *
 * - Listens on an ephemeral port by default (`port` is valid after start()),
 *   so tests never collide on fixed ports or with each other.
 * - Every wait (`waitForClientCount`, `waitForMessage`, `waitFor`) is driven
 *   by the server's own events, never by a fixed delay.
 * - `singleClientMode` reproduces Minecraft's single-client endpoint: while one
 *   client is attached, later connections are accepted and closed without a
 *   ProtocolEvent (the ownership-conflict signature).
 */

import { AddressInfo, Server, Socket, createServer } from "net";
import { EventEmitter } from "events";
import DebugMessageStreamParser from "../../../debugger/DebugMessageStreamParser";
import { IStatData, ProtocolVersion } from "../../../debugger/IMinecraftDebugProtocol";

export type MockReceivedMessage = { type?: string; [key: string]: unknown };

export interface IMockMinecraftDebugServerOptions {
  /** Version advertised in the ProtocolEvent. Default: v6 (SupportBreakpointsAsRequest). */
  protocolVersion?: number;
  /** Port to listen on. Default 0 (ephemeral). */
  port?: number;
}

export default class MockMinecraftDebugServer {
  private _server: Server | undefined;
  private _clients: Socket[] = [];
  private _requestedPort: number;
  private _port: number = 0;
  private _protocolVersion: number;
  private _changed = new EventEmitter();
  private _receivedMessages: MockReceivedMessage[] = [];
  private _totalConnectionCount: number = 0;

  /** Send the ProtocolEvent as soon as a client connects (like real Minecraft). */
  sendProtocolEventOnConnect: boolean = true;
  /** Advertise require_passcode, so a client without a passcode must reject the session. */
  requirePasscode: boolean = false;
  /** Accept-then-close every connection after the first (single-client endpoint). */
  singleClientMode: boolean = false;
  /**
   * Delay before the ProtocolEvent is sent on connect, simulating a slow but
   * valid negotiation.
   */
  protocolEventDelayMs: number = 0;

  constructor(options?: IMockMinecraftDebugServerOptions) {
    this._requestedPort = options?.port ?? 0;
    this._protocolVersion = options?.protocolVersion ?? ProtocolVersion.SupportBreakpointsAsRequest;
    this._changed.setMaxListeners(0);
  }

  /** The bound port; valid after start(). */
  get port(): number {
    return this._port;
  }

  /** Clients currently attached (closed sockets are removed). */
  get clientCount(): number {
    return this._clients.length;
  }

  /** Total connections accepted over the server's lifetime, including ones later closed. */
  get totalConnectionCount(): number {
    return this._totalConnectionCount;
  }

  /** All parsed client -> server messages, in arrival order. */
  get receivedMessages(): MockReceivedMessage[] {
    return this._receivedMessages;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this._server = createServer((socket) => this._handleConnection(socket));
      this._server.once("error", reject);
      this._server.listen(this._requestedPort, "localhost", () => {
        this._port = (this._server!.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const client of this._clients) {
      client.destroy();
    }
    this._clients = [];

    const server = this._server;
    this._server = undefined;

    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /**
   * Resolve once `predicate` holds, re-checking on every connection, close,
   * and received message. Rejects with `description` after `timeoutMs`.
   */
  waitFor(predicate: () => boolean, description: string, timeoutMs: number = 2000): Promise<void> {
    if (predicate()) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const check = () => {
        if (predicate()) {
          clearTimeout(timer);
          this._changed.off("change", check);
          resolve();
        }
      };

      const timer = setTimeout(() => {
        this._changed.off("change", check);
        reject(new Error(`MockMinecraftDebugServer: timed out after ${timeoutMs}ms waiting for ${description}`));
      }, timeoutMs);

      this._changed.on("change", check);
    });
  }

  /** Wait until exactly `count` clients are attached server-side. */
  waitForClientCount(count: number, timeoutMs?: number): Promise<void> {
    return this.waitFor(() => this._clients.length === count, `${count} attached client(s)`, timeoutMs);
  }

  /** Wait until a client -> server message of `type` has arrived, and return the first one. */
  async waitForMessage(type: string, timeoutMs?: number): Promise<MockReceivedMessage> {
    await this.waitFor(
      () => this._receivedMessages.some((m) => m.type === type),
      `client message "${type}" (received: ${JSON.stringify(this._receivedMessages.map((m) => m.type))})`,
      timeoutMs
    );

    return this._receivedMessages.find((m) => m.type === type)!;
  }

  /** Send the ProtocolEvent that establishes the debug session. */
  sendProtocolEvent(socket?: Socket): void {
    this.sendEnvelope(
      {
        type: "event",
        event: {
          type: "ProtocolEvent",
          version: this._protocolVersion,
          require_passcode: this.requirePasscode ? true : undefined,
          plugins: [
            {
              module_uuid: "test-module-uuid",
              name: "TestPlugin",
            },
          ],
        },
      },
      socket
    );
  }

  /** Send a StatEvent2 with the given statistics. */
  sendStatEvent(tick: number, stats: IStatData[], socket?: Socket): void {
    this.sendEnvelope({ type: "event", event: { type: "StatEvent2", tick: tick, stats: stats } }, socket);
  }

  /** Send a SchemaEvent (protocol v9+). Accepts unknown payloads for malformed-descriptor tests. */
  sendSchemaEvent(descriptors: unknown, socket?: Socket): void {
    this.sendEnvelope({ type: "event", event: { type: "SchemaEvent", descriptors: descriptors } }, socket);
  }

  /** Send a PrintEvent (console output). */
  sendPrintEvent(category: string, message: string, socket?: Socket): void {
    this.sendEnvelope({ type: "event", event: { type: "PrintEvent", category: category, message: message } }, socket);
  }

  /**
   * Send a correlated debuggee-response (protocol v7+). Top-level envelope,
   * exactly as the official DebuggeeResponseEnvelope arrives on the wire.
   */
  sendDebuggeeResponse(
    requestSeq: number,
    options?: { args?: unknown; success?: boolean; responseMessage?: string },
    socket?: Socket
  ): void {
    const envelope: { [key: string]: unknown } = {
      type: "debuggee-response",
      request_seq: requestSeq,
    };

    if (options?.args !== undefined) {
      envelope.args = options.args;
    }
    if (options?.success !== undefined) {
      envelope.success = options.success;
    }
    if (options?.responseMessage !== undefined) {
      envelope.response_message = options.responseMessage;
    }

    this.sendEnvelope(envelope, socket);
  }

  /** Frame and send any JSON envelope to every attached client (or one socket). */
  sendEnvelope(envelope: unknown, socket?: Socket): void {
    const jsonBuffer = Buffer.from(JSON.stringify(envelope));

    // Length prefix: 8 hex digits + newline; the length includes the trailing newline.
    const lengthHeader = ("00000000" + (jsonBuffer.byteLength + 1).toString(16)).slice(-8) + "\n";
    const frame = Buffer.concat([Buffer.from(lengthHeader), jsonBuffer, Buffer.from("\n")]);

    this._write(frame, socket);
  }

  /** Write raw bytes to every attached client, bypassing framing - for malformed-input tests. */
  sendRawBytes(data: Buffer): void {
    this._write(data);
  }

  private _write(data: Buffer, socket?: Socket): void {
    const targets = socket ? [socket] : this._clients;

    for (const client of targets) {
      if (!client.destroyed) {
        client.write(data);
      }
    }
  }

  private _handleConnection(socket: Socket): void {
    this._totalConnectionCount++;

    if (this.singleClientMode && this._clients.length >= 1) {
      // Endpoint is owned: accept, then close without ever speaking.
      socket.destroy();
      this._changed.emit("change");
      return;
    }

    this._clients.push(socket);

    socket.on("close", () => {
      const index = this._clients.indexOf(socket);

      if (index >= 0) {
        this._clients.splice(index, 1);
      }

      this._changed.emit("change");
    });

    // A client that resets the connection must not crash the test process.
    socket.on("error", () => {});

    const inboundParser = new DebugMessageStreamParser();
    inboundParser.onMessage.subscribe((_, message) => {
      this._receivedMessages.push(message as MockReceivedMessage);
      this._changed.emit("change");
    });

    socket.on("data", (data) => inboundParser.write(data));

    if (this.sendProtocolEventOnConnect) {
      if (this.protocolEventDelayMs > 0) {
        setTimeout(() => {
          if (!socket.destroyed) {
            this.sendProtocolEvent(socket);
          }
        }, this.protocolEventDelayMs);
      } else {
        this.sendProtocolEvent(socket);
      }
    }

    this._changed.emit("change");
  }
}
