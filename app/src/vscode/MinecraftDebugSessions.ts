// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Tracks the Minecraft Bedrock Debugger sessions that are attached, and decides when Creator Tools may run
 * /reload through them (see MinecraftDebuggerIntegration.ts).
 *
 * The Debugger's reload command sends /reload to every attached session; it has no per-session form. So
 * every decision is about all attached sessions, and each session is placed by its launch configuration:
 * - "local": a "connect" session (the Debugger connects to the game, usually Bedrock Dedicated Server)
 *   whose host is a loopback address. The Debugger defaults a missing host to localhost. In a remote
 *   window (SSH, WSL, a container, a codespace) the Debugger runs on the remote machine, so its loopback is
 *   that machine, and these sessions count as remote.
 * - "remote": a "connect" session to any other host.
 * - "unverified": a "listen" session (the game connects to this PC's debugger with /script debugger
 *   connect, the usual setup for the Minecraft client). The Debugger listens on every network interface and
 *   doesn't report where the game connected from, so it could be on another machine.
 *
 * The user agrees to two different things, kept apart:
 * - "Reload now" (the explicit command's question) covers that command only.
 * - "Reload on save" (asked once per unverified session) is standing permission for automatic reloads.
 *   It also covers the command, which asks for less.
 *
 * Agreement belongs to one run of a session's debug adapter. VS Code keeps the session ID when it restarts
 * a session, so each add() starts a new lifetime with its own key ("<id>#<n>"), and agreement, questions,
 * and pending reloads use those keys. An answer to a question about an earlier lifetime changes nothing.
 *
 * Reload on save never runs when Creator Tools can't see every session: in a remote window, where the
 * Debugger can run in another extension host, or when Creator Tools may have started after a debug session
 * did (see isTrackingCompleteAtActivation()).
 *
 * This module doesn't import "vscode", so it can be unit tested.
 */

/** Debug type of Minecraft Bedrock Debugger sessions. */
export const MINECRAFT_DEBUG_TYPE = "minecraft-js";

/** The parts of a debug session this module uses. `configuration` is the resolved launch configuration. */
export interface IMinecraftDebugSession {
  id: string;
  configuration: { mode?: unknown; host?: unknown };
}

/** True for localhost and loopback addresses (127.0.0.0/8 and ::1). */
export function isLoopbackHost(host: string): boolean {
  const h = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");

  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") {
    return true;
  }

  const octets = h.split(".");

  return octets.length === 4 && octets[0] === "127" && octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255);
}

export type DebugSessionLocation = { kind: "local" } | { kind: "remote"; host: string } | { kind: "unverified" };

/**
 * Where a session's game is, as far as its launch configuration shows. `remoteName` is VS Code's
 * env.remoteName: set in a remote window, where the Debugger's loopback is the remote machine.
 */
export function getSessionLocation(session: IMinecraftDebugSession, remoteName?: string): DebugSessionLocation {
  const { mode, host } = session.configuration;

  if (mode === "listen") {
    return { kind: "unverified" };
  }

  const target = typeof host === "string" && host.trim().length > 0 ? host.trim() : "localhost";

  if (!isLoopbackHost(target)) {
    return { kind: "remote", host: target };
  }

  return remoteName ? { kind: "remote", host: `${target} (${remoteName})` } : { kind: "local" };
}

/** Attached sessions that aren't verified to be on this PC, and how to describe them to the user. */
export interface INonLocalSessions {
  ids: string[];
  /** Remote hosts, then a note for games that connected to this PC's debugger; without duplicates. */
  descriptions: string[];
}

export const UNVERIFIED_SESSION_DESCRIPTION = "a game that connects to this PC's debugger from an unknown address";

/** What the user agrees to: one reload from the command, or automatic reloads when functions are saved. */
export type ReloadConsent = "command" | "save";

/**
 * How long after the extension host starts an activation still counts as part of starting the window. The
 * manifest's onStartupFinished event normally activates Creator Tools well within this time, so a later
 * activation probably means it was just installed, turned on, or allowed by Workspace Trust, possibly
 * while debug sessions were running. A slow startup can exceed it, which only turns reload on save off.
 */
export const STARTUP_ACTIVATION_WINDOW_MS = 2 * 60_000;

/**
 * Whether Creator Tools can expect to track every Minecraft debug session from activation: no debug session
 * was selected (only the selected one would be visible), and it activated while the window was starting.
 * This is a heuristic. It can't catch an adapter that started in the moments just before a late activation
 * within the startup window; once VS Code reports such a session's start, markTrackingIncomplete() covers it.
 */
export function isTrackingCompleteAtActivation(debugSessionSelected: boolean, hostUptimeMs: number): boolean {
  return !debugSessionSelected && hostUptimeMs <= STARTUP_ACTIVATION_WINDOW_MS;
}

export interface IMinecraftDebugSessionsOptions {
  /** VS Code's env.remoteName: set in a remote window. */
  remoteName?: string;
  /**
   * False when sessions may have started before Creator Tools could track them: it started while a debug
   * session was running, so only the selected session can be seen.
   */
  trackingComplete?: boolean;
}

/** The Minecraft debug sessions that are attached, by session ID. */
export class MinecraftDebugSessions {
  #sessions = new Map<string, { session: IMinecraftDebugSession; key: string }>();
  #lifetimes = 0;
  /** Lifetimes the user agreed to reload with the command, though they aren't verified to be on this PC. */
  #confirmedForCommand = new Set<string>();
  #trackingComplete: boolean;
  /** Unverified lifetimes the user agreed to reload automatically when functions are saved. */
  #confirmedForSave = new Set<string>();
  /** Unverified lifetimes reload on save already asked about, so it asks only once. */
  #asked = new Set<string>();

  constructor(private readonly options: IMinecraftDebugSessionsOptions = {}) {
    this.#trackingComplete = options.trackingComplete !== false;
  }

  get size() {
    return this.#sessions.size;
  }

  /** Whether this is a remote window, where loopback is the remote machine. */
  get remoteWindow() {
    return (this.options.remoteName ?? "").length > 0;
  }

  /** Whether every attached session is known: not a remote window, and tracking started before any session. */
  get seesAllSessions() {
    return !this.remoteWindow && this.#trackingComplete;
  }

  /** Records that a session started without being tracked from its start, so tracking isn't complete. */
  markTrackingIncomplete() {
    this.#trackingComplete = false;
  }

  /** Lifetime keys of the attached sessions, sorted, to tell whether the recipients of a reload changed. */
  keys(): string[] {
    return [...this.#sessions.values()].map((entry) => entry.key).sort();
  }

  /**
   * Adds a session, starting a new lifetime for it even if its ID is already attached (a restart). Returns
   * the lifetime key.
   */
  add(session: IMinecraftDebugSession): string {
    this.delete(session.id);

    const key = `${session.id}#${++this.#lifetimes}`;
    this.#sessions.set(session.id, { session, key });

    return key;
  }

  /** Removes a session, whichever lifetime it's in. */
  delete(id: string) {
    const key = this.#sessions.get(id)?.key;

    if (key) {
      this.deleteLifetime(key);
    }
  }

  /** Removes one lifetime of a session; does nothing if the session was restarted since. */
  deleteLifetime(key: string) {
    for (const [id, entry] of this.#sessions) {
      if (entry.key === key) {
        this.#sessions.delete(id);
      }
    }

    this.#confirmedForCommand.delete(key);
    this.#confirmedForSave.delete(key);
    this.#asked.delete(key);
  }

  clear() {
    this.#sessions.clear();
    this.#confirmedForCommand.clear();
    this.#confirmedForSave.clear();
    this.#asked.clear();
  }

  /** Hosts on other machines that attached sessions reach, without duplicates. */
  remoteHosts(): string[] {
    const hosts = new Set<string>();

    for (const { session } of this.#sessions.values()) {
      const location = getSessionLocation(session, this.options.remoteName);

      if (location.kind === "remote") {
        hosts.add(location.host);
      }
    }

    return [...hosts];
  }

  /**
   * Sessions that aren't verified to be on this PC and that the user hasn't agreed to reload this way. Its
   * `ids` are lifetime keys.
   */
  needingConfirmation(consent: ReloadConsent): INonLocalSessions {
    const ids: string[] = [];
    const hosts = new Set<string>();
    let unverified = false;

    for (const { session, key } of this.#sessions.values()) {
      const location = getSessionLocation(session, this.options.remoteName);
      const confirmed =
        this.#confirmedForSave.has(key) || (consent === "command" && this.#confirmedForCommand.has(key));

      if (location.kind === "local" || confirmed) {
        continue;
      }

      ids.push(key);

      if (location.kind === "remote") {
        hosts.add(location.host);
      } else {
        unverified = true;
      }
    }

    return { ids, descriptions: [...hosts, ...(unverified ? [UNVERIFIED_SESSION_DESCRIPTION] : [])] };
  }

  /**
   * Records that the user agreed to reload these lifetimes this way. Keys of lifetimes that already ended,
   * or were restarted, are ignored. Returns how many were recorded.
   */
  confirm(keys: string[], consent: ReloadConsent): number {
    const confirmed = consent === "save" ? this.#confirmedForSave : this.#confirmedForCommand;
    const current = new Set(this.keys());
    let recorded = 0;

    for (const key of keys) {
      if (current.has(key)) {
        confirmed.add(key);
        recorded++;
      }
    }

    return recorded;
  }

  /** Records that reload on save asked about these lifetimes. Returns false when it already had. */
  markAsked(keys: string[]): boolean {
    const isNew = keys.some((key) => !this.#asked.has(key));

    keys.forEach((key) => this.#asked.add(key));

    return isNew;
  }
}

export interface IReloadOnSaveInput {
  /** The mctools.debugger.reloadFunctionsOnSave setting. */
  enabled: boolean;
  /**
   * Whether this was an explicit save (not auto save) of the document in the focused window's active editor.
   * VS Code reports another extension's save the same way, so this narrows saves down without proving a
   * person made them.
   */
  manualSave: boolean;
  /** Path of the saved file. */
  filePath: string;
  /** Whether the saved file is a local file in a workspace folder. */
  inWorkspace: boolean;
  sessions: MinecraftDebugSessions;
}

export type ReloadOnSaveDecision =
  | { reload: true }
  | {
      reload: false;
      reason: "disabled" | "notManualSave" | "notFunction" | "outsideWorkspace" | "untracked" | "noSession";
    }
  | { reload: false; reason: "remoteSession"; hosts: string[] }
  | { reload: false; reason: "needsConfirmation"; sessions: INonLocalSessions };

/** Whether saving a file should run /reload in the attached sessions. */
export function decideReloadOnSave(input: IReloadOnSaveInput): ReloadOnSaveDecision {
  if (!input.enabled) {
    return { reload: false, reason: "disabled" };
  }

  // Auto save would reload half-written functions every time typing pauses.
  if (!input.manualSave) {
    return { reload: false, reason: "notManualSave" };
  }

  // /reload picks up functions; scripts have the Debugger's own minecraft-debugger.reloadOnSourceChanges.
  if (!input.filePath.toLowerCase().endsWith(".mcfunction")) {
    return { reload: false, reason: "notFunction" };
  }

  if (!input.inWorkspace) {
    return { reload: false, reason: "outsideWorkspace" };
  }

  if (!input.sessions.seesAllSessions) {
    return { reload: false, reason: "untracked" };
  }

  if (input.sessions.size === 0) {
    return { reload: false, reason: "noSession" };
  }

  const hosts = input.sessions.remoteHosts();

  if (hosts.length > 0) {
    return { reload: false, reason: "remoteSession", hosts };
  }

  const unconfirmed = input.sessions.needingConfirmation("save");

  return unconfirmed.ids.length > 0
    ? { reload: false, reason: "needsConfirmation", sessions: unconfirmed }
    : { reload: true };
}
