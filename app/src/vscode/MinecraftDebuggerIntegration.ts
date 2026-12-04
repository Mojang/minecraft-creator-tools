// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * MINECRAFT BEDROCK DEBUGGER INTEGRATION
 *
 * Creator Tools opens no connection to the game here. The official Minecraft Bedrock Debugger extension
 * (mojang-studios.minecraft-debugger) owns the connection, as ADR-0001 asks
 * (docs/adr/0001-minecraft-debugger-reuse.md). This module adds three things on top of it, in desktop
 * VS Code only:
 *
 * 1. Content log problems from a debug session (read-only). A debug adapter tracker reads the output
 *    events of "minecraft-js" sessions. Content log entries and script errors that name a workspace file
 *    become Problems on that file (DebuggerOutputReader in ContentLogProblems.ts). Starting a session clears
 *    them.
 * 2. Content log files, on request. "Show Content Log Problems" loads the newest content log file into
 *    Problems, and "Open Latest Content Log" opens it. Files are found and parsed by
 *    app/src/local/ContentLog.ts, the reader the CLI and server use, in the Minecraft and Minecraft Preview
 *    log folders on this PC plus the mctools.contentLog.directories setting.
 * 3. /reload, through the Debugger's minecraft-debugger.minecraftReload command, which reaches every
 *    attached session (MinecraftDebugSessions.ts decides when):
 *    - "Reload Functions and Scripts in Minecraft" runs it when the user asks. It asks first, once per
 *      session, for each session that isn't verified to be on this PC, and every time when Creator Tools
 *      can't see every session.
 *    - Saving a .mcfunction file runs it only when the user has turned on
 *      mctools.debugger.reloadFunctionsOnSave (off by default, local user settings only), it's an explicit
 *      save of the active editor's file in a workspace folder, Creator Tools sees every session, no session
 *      is on another machine, and the user has agreed (once per session) to reload any listen session.
 *
 * EXECUTION BOUNDARY. The Debugger channel is for a person debugging their own content. Creator Tools
 * doesn't route automation or AI-initiated execution through it: the MCP server, the @minecraft chat
 * participant, and the language model tools never call the Debugger's commands or mctools.reloadMinecraft,
 * and nothing here runs a command other than /reload. Keep it that way. Automation belongs on the
 * platform's shared, pack-owned connection model, not on a product-specific path through the Debugger.
 * VS Code reports another extension's save of the active file like a person's, so reload on save narrows
 * saves down to the focused window's active editor, but can't prove who saved.
 *
 * MAPPING PROBLEMS TO FILES. An entry names a pack-relative path (entities/pig.json), a workspace-relative
 * path from the Debugger's source maps (./src/main.ts, or ./<folder name>/src/main.ts in a multi-root
 * workspace), or an absolute path. Every file must be local and resolve, through links, inside a workspace
 * folder, checked again each time it's used. Workspace-relative paths are resolved against the workspace
 * folder; pack-relative paths are searched for in the workspace and attached only when they match one
 * file, or one in the pack the entry names. Each batch looks up at most MAX_FILE_LOOKUPS paths and each
 * session at most MAX_SESSION_LOOKUPS new ones. Found paths are looked up again after FOUND_REFRESH_MS or
 * when the file stops being usable, and paths that weren't found after NOT_FOUND_RETRY_MS, then less often,
 * then never. A pack-relative path's "[]{}" are searched as any one character, then matched literally. A JSON path's line is found by
 * reading the file only when it's at most MAX_JSON_SOURCE_BYTES, once per batch and within
 * MAX_JSON_BATCH_BYTES per batch; a file past those, or one that fails to parse, gets the problem on its
 * first line. Mapping yields to the event loop after MAX_TURN_MS of work. Batches are mapped one at a time (ProblemBatchQueue),
 * and each file keeps at most MAX_PROBLEMS_PER_FILE problems: errors before warnings, and recent errors
 * before older ones.
 *
 * PITFALLS
 * - The Debugger's reload command has no per-session form, so the checks are about every attached session,
 *   not the selected one. Sessions are tracked by lifecycle events rather than
 *   vscode.debug.activeDebugSession, which is only the session selected in the UI. A session is tracked
 *   when its tracker is created, before the Debugger connects, because onDidStartDebugSession fires only
 *   after the attach, when the Debugger can already send /reload to it. The manifest's
 *   onDebugAdapterProtocolTracker:minecraft-js activation event makes sure this module is listening before
 *   any session starts. That only holds when Creator Tools runs in the same extension host as the
 *   Debugger and was active before any session started. Otherwise (a remote window, or Creator Tools
 *   activated late, for example just after being installed) reload on save is off and the command always
 *   asks.
 * - onDidStartDebugSession can arrive after a short-lived session already stopped and ended, so it only adds
 *   sessions this host's tracker never saw (in another extension host, or started before Creator Tools was
 *   listening), and seeing one marks tracking incomplete. IDs the tracker saw are kept for the window's
 *   lifetime, because the late start event can come after the end event. The tracker removes its sessions by
 *   lifetime, because the end event of a restarted session's earlier run can arrive after the restart.
 * - VS Code keeps a session's ID when it restarts the session, so agreement and pending reloads belong to
 *   one run of the adapter (MinecraftDebugSessions lifetime keys), not to the ID.
 * - Sessions can attach while reload on save waits or while a question is open. Reload on save only runs
 *   if the attached sessions are the same ones as when the file was saved, and the command checks again
 *   after its question. Answering the reload-on-save question doesn't reload; the next save does.
 * - The Debugger (through at least 1.61) removes every session's reload listener when any one session
 *   ends, so after that, reload may reach none of the sessions still attached. Restarting the debug
 *   session fixes it.
 * - In Creator Tools' managed Bedrock Dedicated Server mode, Creator Tools' diagnostics connection holds the
 *   server's one debug port, so the Debugger can't attach and the live features don't run (see
 *   MinecraftDebuggerHandoffNotice). The content log file commands still work.
 * - The content log stream is the Debugger's output text, not a documented contract. If its format changes,
 *   problems stop appearing; nothing else breaks.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as vscode from "vscode";
import { MinecraftDebuggerExtensionId } from "../devproject/MinecraftDebuggerExtension";
import {
  classifyContentLogPath,
  DebuggerOutputReader,
  findNewestContentLog,
  IContentLogProblem,
  JsonPathLineFinder,
  pickContentLogFile,
  ProblemBatchQueue,
  readContentLogProblems,
} from "./ContentLogProblems";
import {
  decideReloadOnSave,
  IMinecraftDebugSession,
  IReloadOnSaveInput,
  isTrackingCompleteAtActivation,
  MINECRAFT_DEBUG_TYPE,
  MinecraftDebugSessions,
} from "./MinecraftDebugSessions";
import { isRealPathWithin } from "./WorkspacePathGuard";

const RELOAD_COMMAND = "minecraft-debugger.minecraftReload";

/** How long after the last .mcfunction save reload on save waits, so saving several files reloads once. */
const RELOAD_ON_SAVE_DELAY_MS = 750;

/** Most new file paths looked up in the workspace for one batch of problems. */
const MAX_FILE_LOOKUPS = 50;

/** Most distinct file paths looked up for one session (or one Problems generation). */
const MAX_SESSION_LOOKUPS = 500;

/** How long a path that matched no workspace file is remembered before it's looked up again, each time. */
const NOT_FOUND_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000];

/** How long a path's workspace files are remembered before they're looked up again. */
const FOUND_REFRESH_MS = 5 * 60_000;

/** Most matches one relative path search returns; reaching it means the match can't be trusted to be unique. */
const MAX_SEARCH_RESULTS = 50;

/** Longest stretch of mapping between turns of the event loop. */
const MAX_TURN_MS = 10;

/** Most content log problems kept on one file, so a chatty session can't grow Problems without limit. */
const MAX_PROBLEMS_PER_FILE = 200;

/** Workspace files found for a path: an exact file the path names, or candidates to pick from. */
interface ICandidateLookup {
  exact?: string;
  candidates: string[];
  /** When to look the path up again; never when undefined. */
  refreshAt?: number;
  /** How many lookups in a row found nothing. */
  misses: number;
}

let diagnostics: vscode.DiagnosticCollection;
let reloadTimer: ReturnType<typeof setTimeout> | undefined;
let logFolders: string[] = [];
/** Incremented when a session starts or Problems are cleared, so mapping queued or running for older output is dropped. */
let generation = 0;
const batches = new ProblemBatchQueue(() => generation);
/** One reader per debug session, so partial lines from concurrent sessions never mix. */
const sessionReaders = new Set<DebuggerOutputReader>();
let sessions = new MinecraftDebugSessions();
/** Sessions this extension host's tracker has seen, so a late start event can't bring one back. Kept until dispose. */
const trackedSessionIds = new Set<string>();
/** Lookups for this generation, so repeated output doesn't search again. */
let candidateCache = new Map<string, ICandidateLookup>();
/** Explicit saves of the active editor's document in the focused window, by URI. */
const manualSaves = new Set<string>();

/**
 * Registers the content log commands, the Problems collection, the debug session tracker, and reload on save.
 * `clientLogFolders` are the Minecraft and Minecraft Preview content log folders on this PC (empty where
 * there's no client).
 */
export function registerMinecraftDebuggerIntegration(context: vscode.ExtensionContext, clientLogFolders: string[]) {
  // The commands are disabled on the web (enablement !isWeb), so nothing else runs there either.
  if (vscode.env.uiKind !== vscode.UIKind.Desktop) {
    return;
  }

  diagnostics = vscode.languages.createDiagnosticCollection("minecraft-content-log");
  logFolders = clientLogFolders.filter((folder) => folder.length > 0);
  // Activation normally comes before any Minecraft session starts (onDebugAdapterProtocolTracker), while the
  // window starts. Otherwise sessions may have started unseen, so tracking isn't complete.
  const active = vscode.debug.activeDebugSession;
  sessions = new MinecraftDebugSessions({
    remoteName: vscode.env.remoteName,
    trackingComplete: isTrackingCompleteAtActivation(active !== undefined, process.uptime() * 1000),
  });
  if (active?.type === MINECRAFT_DEBUG_TYPE) {
    sessions.add(toSessionInfo(active));
  }

  context.subscriptions.push(
    diagnostics,
    { dispose: dispose },

    // Sessions this host's tracker didn't see from their start: in another extension host, or started before
    // Creator Tools was listening. Either way, tracking isn't complete.
    vscode.debug.onDidStartDebugSession((session) => {
      if (session.type === MINECRAFT_DEBUG_TYPE && !trackedSessionIds.has(session.id)) {
        sessions.markTrackingIncomplete();
        sessions.add(toSessionInfo(session));
      }
    }),
    // The tracker removes the sessions it saw (by lifetime, so a late end event can't remove a restart).
    vscode.debug.onDidTerminateDebugSession((session) => {
      if (!trackedSessionIds.has(session.id)) {
        sessions.delete(session.id);
      }
    }),

    vscode.debug.registerDebugAdapterTrackerFactory(MINECRAFT_DEBUG_TYPE, {
      createDebugAdapterTracker: (session) => {
        trackedSessionIds.add(session.id);
        const lifetime = sessions.add(toSessionInfo(session));
        const reader = new DebuggerOutputReader((problems) => addLiveProblems(problems));
        const stop = () => {
          sessions.deleteLifetime(lifetime);
          if (sessionReaders.delete(reader)) {
            reader.finish();
          }
        };
        return {
          onWillStartSession: () => {
            // Starting a session clears Problems, including output still queued from earlier sessions.
            clearProblems();
            sessionReaders.add(reader);
          },
          onWillStopSession: stop,
          onExit: stop,
          onDidSendMessage: (message: any) => {
            if (message?.type === "event" && message.event === "output" && typeof message.body?.output === "string") {
              reader.append(message.body.output, message.body.category);
            }
          },
        };
      },
    }),

    vscode.workspace.onWillSaveTextDocument((event) => {
      const key = event.document.uri.toString();
      const isActiveEditor = vscode.window.activeTextEditor?.document === event.document;
      if (event.reason === vscode.TextDocumentSaveReason.Manual && vscode.window.state.focused && isActiveEditor) {
        manualSaves.add(key);
      } else {
        manualSaves.delete(key);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => onDidSave(document)),

    vscode.commands.registerCommand("mctools.openLatestContentLog", () => openLatestContentLog()),
    vscode.commands.registerCommand("mctools.loadContentLogProblems", () => loadLatestContentLogProblems()),
    vscode.commands.registerCommand("mctools.clearContentLogProblems", () => clearProblems()),
    vscode.commands.registerCommand("mctools.reloadMinecraft", () => reloadMinecraft())
  );
}

function toSessionInfo(session: vscode.DebugSession): IMinecraftDebugSession {
  return { id: session.id, configuration: { mode: session.configuration.mode, host: session.configuration.host } };
}

/** Clears content log Problems, drops output queued in every session, and abandons mapping queued or running. */
function clearProblems() {
  generation++;
  candidateCache = new Map();
  for (const reader of sessionReaders) {
    reader.reset();
  }
  diagnostics.clear();
}

function dispose() {
  cancelReloadOnSave();
  generation++;
  manualSaves.clear();
  for (const reader of sessionReaders) {
    reader.reset();
  }
  sessionReaders.clear();
  trackedSessionIds.clear();
  sessions.clear();
}

function cancelReloadOnSave() {
  if (reloadTimer) {
    clearTimeout(reloadTimer);
    reloadTimer = undefined;
  }
}

function isReloadOnSaveEnabled(): boolean {
  return vscode.workspace.getConfiguration("mctools").get<boolean>("debugger.reloadFunctionsOnSave", false);
}

function getReloadOnSaveInput(document: vscode.TextDocument, manualSave: boolean): IReloadOnSaveInput {
  return {
    enabled: isReloadOnSaveEnabled(),
    manualSave,
    filePath: document.uri.path,
    inWorkspace: document.uri.scheme === "file" && vscode.workspace.getWorkspaceFolder(document.uri) !== undefined,
    sessions,
  };
}

function onDidSave(document: vscode.TextDocument) {
  // Save participants (format on save) can change the document between the two events, so it's matched by URI.
  const manualSave = manualSaves.delete(document.uri.toString());

  const decision = decideReloadOnSave(getReloadOnSaveInput(document, manualSave));
  const recipients = sessions.keys();

  if (decision.reload) {
    scheduleReloadOnSave(document, recipients);
  } else if (decision.reason === "remoteSession") {
    vscode.window.setStatusBarMessage(
      `Minecraft wasn't reloaded on save, because a debug session is on another machine: ${decision.hosts.join(", ")}. ` +
        "Run Minecraft: Reload Functions and Scripts in Minecraft to reload.",
      8000
    );
  } else if (decision.reason === "untracked") {
    vscode.window.setStatusBarMessage(
      "Minecraft wasn't reloaded on save, because Creator Tools can't see every debug session in a remote window, " +
        "or when it started after this window did (reload the window to fix that). " +
        "Run Minecraft: Reload Functions and Scripts in Minecraft to reload.",
      8000
    );
  } else if (decision.reason === "needsConfirmation") {
    if (sessions.markAsked(decision.sessions.ids)) {
      void confirmReloadOnSave(decision.sessions.ids);
    } else {
      vscode.window.setStatusBarMessage(
        "Minecraft wasn't reloaded on save, because reload on save isn't on for this debug session. Restart the " +
          "debug session to be asked again, or run Minecraft: Reload Functions and Scripts in Minecraft to reload.",
        8000
      );
    }
  }
}

/**
 * Asks once whether to reload listen sessions automatically when functions are saved. Agreeing covers later
 * saves; the save that asked isn't reloaded, because the sessions may have changed while the question was
 * open. `keys` are lifetime keys, so an answer about a session that was restarted meanwhile does nothing.
 */
async function confirmReloadOnSave(keys: string[]) {
  const choice = await vscode.window.showInformationMessage(
    "A Minecraft debug session in listen mode accepts the game's connection on this PC's debugger, and the " +
      "Debugger doesn't report where the game connects from. Run /reload in it whenever you save a function?",
    "Reload on Save"
  );
  // Nothing is recorded for a session that ended or restarted while the question was open.
  if (choice === "Reload on Save" && sessions.confirm(keys, "save") > 0) {
    vscode.window.setStatusBarMessage("Reload on save is on for this Minecraft debug session.", 4000);
  }
}

function scheduleReloadOnSave(document: vscode.TextDocument, recipients: string[]) {
  cancelReloadOnSave();
  reloadTimer = setTimeout(() => {
    reloadTimer = undefined;
    // The setting, the workspace, or the sessions may have changed while waiting, so decide again for the
    // same save, and only reload the sessions that were attached when the file was saved.
    const sameRecipients = sessions.keys().join("\n") === recipients.join("\n");
    if (sameRecipients && decideReloadOnSave(getReloadOnSaveInput(document, true)).reload) {
      vscode.window.setStatusBarMessage(`Reloading Minecraft after saving ${path.basename(document.uri.path)}`, 4000);
      void runReload();
    }
  }, RELOAD_ON_SAVE_DELAY_MS);
}

async function reloadMinecraft(): Promise<void> {
  // This reload covers any save waiting to reload.
  cancelReloadOnSave();

  if (!vscode.extensions.getExtension(MinecraftDebuggerExtensionId)) {
    // ADR-0001: recommend the Debugger and show its page; never install it programmatically.
    const choice = await vscode.window.showInformationMessage(
      "Reloading Minecraft needs the Minecraft Bedrock Debugger extension.",
      "Show Extension"
    );
    if (choice === "Show Extension") {
      await vscode.commands.executeCommand("extension.open", MinecraftDebuggerExtensionId);
    }
    return;
  }

  if (sessions.size === 0) {
    vscode.window.showWarningMessage(
      "Minecraft isn't connected. Start a Minecraft Bedrock debug session, then run /script debugger connect in the game."
    );
    return;
  }

  if (!sessions.seesAllSessions) {
    // Some sessions may not be visible here, so every reload asks.
    const choice = await vscode.window.showWarningMessage(
      "This runs /reload in every attached Minecraft debug session. In a remote window, or when Creator Tools " +
        "started after this window did, it can't tell where every session is.",
      { modal: true },
      "Reload"
    );
    if (choice === "Reload") {
      await runReload();
    }
    return;
  }

  const asked = sessions.needingConfirmation("command");
  if (asked.ids.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `This runs /reload in every attached Minecraft debug session, including ${asked.descriptions.join(" and ")}.`,
      { modal: true },
      "Reload"
    );
    if (choice !== "Reload") {
      return;
    }
    // A session that attached while the question was open wasn't part of it, and if one turned up that
    // Creator Tools didn't see start, the question didn't warn that some sessions can't be seen.
    const attached = sessions.needingConfirmation("command").ids.some((id) => !asked.ids.includes(id));
    if (attached || !sessions.seesAllSessions) {
      vscode.window.showWarningMessage(
        "Another Minecraft debug session attached while you were asked, so Minecraft wasn't reloaded. Run the command again."
      );
      return;
    }
    sessions.confirm(asked.ids, "command");
  }

  if (sessions.size > 0) {
    await runReload();
  }
}

async function runReload() {
  try {
    await vscode.commands.executeCommand(RELOAD_COMMAND);
  } catch (e) {
    vscode.window.showErrorMessage(`Couldn't reload Minecraft: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function getContentLogFolders(): string[] {
  const configured = vscode.workspace.getConfiguration("mctools").get<string[]>("contentLog.directories") ?? [];
  return [...configured.filter((folder) => typeof folder === "string" && folder.length > 0), ...logFolders];
}

async function loadLatestContentLogProblems(): Promise<void> {
  const file = findNewestContentLog(getContentLogFolders());
  if (!file) {
    showNoContentLogWarning();
    return;
  }

  const name = path.basename(file.filePath);
  let problems: IContentLogProblem[];
  try {
    problems = readContentLogProblems(file);
  } catch (e) {
    vscode.window.showErrorMessage(`Couldn't read ${name}: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  // Replacing Problems starts a new generation, so live output queued before this is dropped. The run is
  // forced, so a queue full of that stale output can't turn it away.
  clearProblems();
  const result = await batches.run((batchGeneration) => addProblems(problems, true, batchGeneration), {
    force: true,
  });
  if (!result) {
    vscode.window.showWarningMessage(
      `Content log problems from ${name} weren't loaded, because Problems were cleared or a debug session started.`
    );
    return;
  }
  const unmatched = problems.length - result.mapped;
  vscode.window.showInformationMessage(
    problems.length === 0
      ? `${name} has no errors or warnings about pack files.`
      : `Loaded ${result.retained} content log problems from ${name}.` +
          (unmatched > 0 ? ` ${unmatched} couldn't be matched to exactly one workspace file.` : "") +
          (result.mapped > result.retained ? " Repeats, and problems past the limit for a file, aren't shown." : "")
  );
}

async function openLatestContentLog(): Promise<void> {
  const file = findNewestContentLog(getContentLogFolders());
  if (file) {
    await vscode.window.showTextDocument(vscode.Uri.file(file.filePath));
  } else {
    showNoContentLogWarning();
  }
}

function showNoContentLogWarning() {
  vscode.window.showWarningMessage(
    "No content log found. In Minecraft, turn on Settings > Creator > Content Log File, or add folders to the mctools.contentLog.directories setting."
  );
}

/** `fsPath` with "/" separators when it's a file that resolves, through links, inside a workspace folder. */
async function asWorkspaceFile(fsPath: string): Promise<string | undefined> {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
  if (!folder || folder.uri.scheme !== "file" || !(await isRealPathWithin(folder.uri.fsPath, fsPath))) {
    return undefined;
  }
  try {
    return (await fs.stat(fsPath)).isFile() ? fsPath.replace(/\\/g, "/") : undefined;
  } catch {
    return undefined;
  }
}

/** Workspace files a problem's path could refer to. */
async function lookUpContentLogFile(problem: IContentLogProblem): Promise<{ exact?: string; candidates: string[] }> {
  const target = classifyContentLogPath(problem.file);

  if (target.kind === "rejected") {
    return { candidates: [] };
  }

  if (target.kind === "absolute") {
    // A drive path from Windows names nothing on another platform.
    if (/^[A-Za-z]:\//.test(target.path) && process.platform !== "win32") {
      return { candidates: [] };
    }
    const found = await asWorkspaceFile(path.normalize(target.path));
    return { exact: found, candidates: [] };
  }

  if (problem.workspaceRelative) {
    // The Debugger's source-mapped paths are relative to the workspace folder, and start with the folder's
    // name in a multi-root workspace.
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file");
    const [first, ...rest] = target.path.split("/");
    const named = folders.filter((f) => f.name === first);
    const base =
      folders.length === 1
        ? path.join(folders[0].uri.fsPath, target.path)
        : named.length === 1 && rest.length > 0
          ? path.join(named[0].uri.fsPath, ...rest)
          : undefined;
    return { exact: base ? await asWorkspaceFile(base) : undefined, candidates: [] };
  }

  // The path goes into a glob. Characters with a meaning there ("[]{}"; paths can't contain "*?") are searched
  // for as any one character, and results that don't end with the literal path are dropped below.
  const glob = target.path.replace(/[[\]{}]/g, "?");
  const literal = "/" + target.path.toLowerCase();
  const uris = await vscode.workspace.findFiles(`**/${glob}`, "**/node_modules/**", MAX_SEARCH_RESULTS);
  if (uris.length >= MAX_SEARCH_RESULTS) {
    return { candidates: [] };
  }
  const candidates: string[] = [];
  for (const uri of uris) {
    const found = uri.scheme === "file" ? await asWorkspaceFile(uri.fsPath) : undefined;
    if (found && glob !== target.path && !("/" + found.toLowerCase()).endsWith(literal)) {
      continue;
    }
    if (found) {
      candidates.push(found);
    }
  }
  return { candidates };
}

function diagnosticKey(d: vscode.Diagnostic) {
  return `${d.severity}|${d.source ?? ""}|${d.range.start.line}|${d.message}`;
}

/**
 * Adds `added` to `existing`, without duplicates, keeping at most MAX_PROBLEMS_PER_FILE. When the file is
 * full, a new error replaces the oldest warning, or if there are only errors, the oldest error.
 */
function mergeDiagnostics(existing: readonly vscode.Diagnostic[], added: vscode.Diagnostic[]) {
  const keys = new Set(existing.map(diagnosticKey));
  const merged = [...existing];

  for (const d of added) {
    const key = diagnosticKey(d);
    if (keys.has(key)) {
      continue;
    }
    if (merged.length >= MAX_PROBLEMS_PER_FILE) {
      if (d.severity !== vscode.DiagnosticSeverity.Error) {
        continue;
      }
      const warning = merged.findIndex((m) => m.severity !== vscode.DiagnosticSeverity.Error);
      const [evicted] = merged.splice(warning >= 0 ? warning : 0, 1);
      keys.delete(diagnosticKey(evicted));
    }
    keys.add(key);
    merged.push(d);
  }

  return merged;
}

/** Queues live output from a debug session; it's dropped if Problems are cleared or a session starts first. */
function addLiveProblems(problems: IContentLogProblem[]) {
  batches.run((batchGeneration) => addProblems(problems, false, batchGeneration)).catch(() => undefined);
}

/**
 * Attaches problems to workspace files. Returns how many could be mapped to a file and how many content log
 * problems those files have afterwards, or undefined when Problems were cleared (or a session started)
 * before they could be added.
 */
async function addProblems(
  problems: IContentLogProblem[],
  replace: boolean,
  batchGeneration: number
): Promise<{ mapped: number; retained: number } | undefined> {
  const cache = candidateCache;
  const byFile = new Map<string, vscode.Diagnostic[]>();
  /** Whether each file was still usable when checked again in this batch. */
  const usable = new Map<string, boolean>();
  /** Reads each file at most once per batch, and only if it's small enough (see MAX_JSON_SOURCE_BYTES). */
  const jsonLines = new JsonPathLineFinder();
  let lookups = 0;
  let mapped = 0;

  let turnStarted = performance.now();

  for (const problem of problems) {
    // Give the event loop a turn now and then, so a large batch can't stall the extension host.
    if (performance.now() - turnStarted > MAX_TURN_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      turnStarted = performance.now();
    }
    // Stop early once this batch is stale, so it gives up its turn.
    if (generation !== batchGeneration) {
      return undefined;
    }

    const cacheKey = (problem.workspaceRelative ? "./" : "") + problem.file;
    let lookup = cache.get(cacheKey);
    if (!lookup || (lookup.refreshAt !== undefined && lookup.refreshAt <= Date.now())) {
      if (lookups >= MAX_FILE_LOOKUPS || (!lookup && cache.size >= MAX_SESSION_LOOKUPS)) {
        continue;
      }
      lookups++;
      const found = await lookUpContentLogFile(problem).catch(() => ({ exact: undefined, candidates: [] }));
      const missed = !found.exact && found.candidates.length === 0;
      const misses = missed ? (lookup?.misses ?? 0) + 1 : 0;
      const delay = missed ? NOT_FOUND_RETRY_MS[misses - 1] : FOUND_REFRESH_MS;
      lookup = { ...found, misses, refreshAt: delay === undefined ? undefined : Date.now() + delay };
      cache.set(cacheKey, lookup);
    }

    const file = lookup.exact ?? pickContentLogFile(problem, lookup.candidates);
    if (!file) {
      continue;
    }

    // The file may have been moved or replaced with a link since it was found; if so, look it up again later.
    if (!usable.has(file)) {
      usable.set(file, (await asWorkspaceFile(file)) !== undefined);
    }
    if (!usable.get(file)) {
      cache.delete(cacheKey);
      continue;
    }
    mapped++;

    let line = problem.line !== undefined ? Math.max(0, problem.line - 1) : 0;
    if (problem.line === undefined && problem.jsonPath.length > 0) {
      line = await jsonLines.lineOf(file, problem.jsonPath);
    }

    const message =
      problem.jsonPath.length > 0 ? `${problem.message} (${problem.jsonPath.join(" > ")})` : problem.message;
    const diagnostic = new vscode.Diagnostic(
      new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER),
      message,
      problem.level === "error" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning
    );
    diagnostic.source = problem.category ? `Minecraft ${problem.category}` : "Minecraft";
    const list = byFile.get(file) ?? [];
    list.push(diagnostic);
    byFile.set(file, list);
  }

  // A new session started (or Problems were cleared) while files were being located; this output is stale.
  if (generation !== batchGeneration) {
    return undefined;
  }

  let retained = 0;
  for (const [file, list] of byFile) {
    const uri = vscode.Uri.file(file);
    const merged = mergeDiagnostics(replace ? [] : (diagnostics.get(uri) ?? []), list);
    diagnostics.set(uri, merged);
    retained += merged.length;
  }
  return { mapped, retained };
}
