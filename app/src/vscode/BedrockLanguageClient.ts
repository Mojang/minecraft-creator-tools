// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Registers the client-side commands that the Bedrock language server's code actions and the command
 * palette rely on, and starts the server (core/server.js) once the workspace has Minecraft content.
 * See BedrockClientActivation.ts for when it starts.
 */

import { execFile } from "child_process";
import { randomUUID } from "crypto";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { LanguageClient, LanguageClientOptions, ServerOptions, TransportKind } from "vscode-languageclient/node";
import { checkWritePlan, createEmptyFileIfMissing, isRealPathWithin } from "./WorkspacePathGuard";
import { guardRename, IRenameDocumentState } from "./RenameGuard";
import { INDEXED_FILE_PATTERN } from "../lsp/IndexedFiles";
import {
  BEDROCK_LANGUAGE_IDS,
  getDocumentStartDecision,
  getManifestSearchFolders,
  isBedrockManifest,
  MANIFEST_GLOB,
  PROJECT_MARKER_GLOB,
} from "./BedrockClientActivation";
import { findChangedDocument, IEditedDocument, planEditedDocumentSaves } from "./EditedDocumentSaves";
import { mergeLangAppend } from "./LangAppendMerge";
import { describeLangEntriesOutcome } from "./LangEntriesOutcome";
import { getCodeActionProjectRoot, isUriString } from "./CodeActionTarget";
import { parseLangFile } from "../langcore/lang/LangLanguage";
import Log from "../core/Log";
import { BLOCKCEPTION_SETTING_EQUIVALENTS } from "../langcore/project/McProjectConfig";
import {
  addLanguageToLanguagesJson,
  findScriptModuleConflicts,
  generatePackManifests,
  getLineAppendText,
  getManifestScriptDependencies,
  getScriptTypingsMismatches,
  IGeneratedFileChange,
  IScriptModuleConflict,
  IScriptModuleDependency,
  SAFE_INSTALL_SPEC,
  scriptTypingsMatch,
} from "../lsp/ProjectGenerators";

const BLOCKCEPTION_EXTENSION_ID = "BlockceptionLtd.blockceptionvscodeminecraftbedrockdevelopmentextension";

/** How many manifest.json files the startup probe reads before giving up. */
const MANIFEST_PROBE_LIMIT = 20;

/** How many folders above a JSON document to look for a pack manifest. */
const MANIFEST_SEARCH_DEPTH = 6;

let client: LanguageClient | undefined;
let startPromise: Promise<LanguageClient | undefined> | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
let stopped = false;
const foldersWithoutManifest = new Set<string>();
let manifestWatcher: vscode.FileSystemWatcher | undefined;

/**
 * Registers the client commands and starts the language server once the workspace has Minecraft content:
 * a Bedrock document opens, a pack manifest or project file is found, or a command needs the server.
 * The server indexes every workspace root when it starts, so it doesn't start in unrelated workspaces.
 */
export function registerBedrockLanguageClient(context: vscode.ExtensionContext): void {
  extensionContext = context;
  registerClientCommands(context);

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((document) => void considerDocument(document)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      foldersWithoutManifest.clear();
      void probeWorkspace();
    })
  );
  watchManifestsUntilStart(context);
  for (const document of vscode.workspace.textDocuments) {
    void considerDocument(document);
  }
  void probeWorkspace();
}

/**
 * Until the client starts, a manifest.json created or changed after a document was probed would stay hidden by
 * foldersWithoutManifest, so watch manifests, forget earlier misses, and start when a Bedrock manifest appears.
 */
function watchManifestsUntilStart(context: vscode.ExtensionContext) {
  manifestWatcher = vscode.workspace.createFileSystemWatcher(MANIFEST_GLOB);
  const onManifest = async (uri: vscode.Uri) => {
    foldersWithoutManifest.clear();
    if (!startPromise && !stopped && (await isBedrockManifestFile(uri))) {
      await ensureBedrockLanguageClient();
    }
  };
  manifestWatcher.onDidCreate((uri) => void onManifest(uri));
  manifestWatcher.onDidChange((uri) => void onManifest(uri));
  manifestWatcher.onDidDelete(() => foldersWithoutManifest.clear());
  context.subscriptions.push(manifestWatcher);
}

function disposeManifestWatcher() {
  manifestWatcher?.dispose();
  manifestWatcher = undefined;
  foldersWithoutManifest.clear();
}

/**
 * Starts the language client if it isn't running yet; safe to call any number of times. Concurrent callers share
 * one attempt. A failed attempt is forgotten and the manifest watcher re-armed, so a later document, manifest, or
 * command tries again; nothing retries after stopBedrockLanguageClient().
 */
export function ensureBedrockLanguageClient(): Promise<LanguageClient | undefined> {
  if (stopped || !extensionContext) return Promise.resolve(undefined);
  if (!startPromise) {
    const context = extensionContext;
    disposeManifestWatcher();
    const attempt: Promise<LanguageClient | undefined> = startClient(context).catch((e) => {
      Log.error("Could not start the Bedrock language server: " + e);
      if (startPromise === attempt) {
        startPromise = undefined;
        if (!stopped) watchManifestsUntilStart(context);
      }
      return undefined;
    });
    startPromise = attempt;
  }
  return startPromise;
}

async function startClient(context: vscode.ExtensionContext): Promise<LanguageClient> {
  const serverModule = context.asAbsolutePath(path.join("core", "server.js"));
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: { execArgv: ["--nolazy", "--inspect=6029"] },
    },
  };

  // Every path, not just indexed files: a folder that is moved, created, or deleted can be reported only as one event
  // for the folder, and the server updates the indexed files beneath it.
  const fileEvents = vscode.workspace.createFileSystemWatcher("**/*");
  context.subscriptions.push(fileEvents);

  const documentSelector = [
    ...BEDROCK_LANGUAGE_IDS.map((language) => ({ scheme: "file", language })),
    // The server only acts on JSON inside a detected behavior or resource pack.
    { scheme: "file", language: "json" },
    { scheme: "file", language: "jsonc" },
  ];
  const clientOptions: LanguageClientOptions = {
    documentSelector,
    synchronize: { configurationSection: "mctools", fileEvents },
    initializationOptions: {
      previewKnowledgePath: context.asAbsolutePath(path.join("knowledge", "bedrock-knowledge.preview.json")),
    },
    middleware: {
      // The server checks file moves; also refuse a rename whose edits reach a file outside the workspace, or
      // whose ranges no longer match a file's text.
      provideRenameEdits: async (document, position, newName, token, next) => {
        // The client drops the document versions the server attaches to edits, so check documents here.
        const result = await guardRename({
          snapshot: () => renameDocumentStates(documentSelector),
          searched: (uris) => searchedByServer(uris, document.uri.toString()),
          rename: async () => next(document, position, newName, token),
          targets: (edit) => edit.entries().map(([uri]) => uri.toString()),
          allowed: (edit) =>
            isSafeWritePlan(
              edit.entries().map(([uri]) => uri),
              "edit"
            ),
        });
        if ("edit" in result) return result.edit;
        const name = vscode.workspace.asRelativePath(vscode.Uri.parse(result.uri));
        vscode.window.showWarningMessage(
          result.refused === "unsaved"
            ? `Save ${name} before renaming: scripts are read from disk, and it has unsaved changes.`
            : `${name} changed while the rename was being prepared. Try the rename again.`
        );
        return undefined;
      },
    },
  };

  const newClient = new LanguageClient(
    "mctoolsBedrock",
    "Minecraft Bedrock Language Server",
    serverOptions,
    clientOptions
  );
  client = newClient;
  warnIfRunningAwayFromRemoteWorkspace(context);
  try {
    await newClient.start();
  } catch (e) {
    // Clean up the partial start so the next attempt begins fresh.
    if (client === newClient) client = undefined;
    fileEvents.dispose();
    try {
      await newClient.dispose();
    } catch (disposeError) {
      Log.debug("Could not dispose the Bedrock language client after a failed start: " + disposeError);
    }
    throw e;
  }
  return newClient;
}

async function considerDocument(document: vscode.TextDocument): Promise<void> {
  if (startPromise || stopped) return;
  const decision = getDocumentStartDecision(document.languageId, document.uri.path);
  if (decision === "start" || (decision === "checkPack" && (await isInsidePack(document.uri)))) {
    await ensureBedrockLanguageClient();
  }
}

/** Looks for a Bedrock manifest.json in the document's folder and the folders above it, within its workspace folder. */
async function isInsidePack(uri: vscode.Uri): Promise<boolean> {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  if (!workspaceFolder) return false;
  for (const folderPath of getManifestSearchFolders(uri.path, workspaceFolder.uri.path, MANIFEST_SEARCH_DEPTH)) {
    const folder = uri.with({ path: folderPath });
    const key = folder.toString();
    if (foldersWithoutManifest.has(key)) continue;
    if (await isBedrockManifestFile(vscode.Uri.joinPath(folder, "manifest.json"))) return true;
    // Remembered only while the manifest watcher runs, which forgets these when a manifest appears.
    if (manifestWatcher) foldersWithoutManifest.add(key);
  }
  return false;
}

async function isBedrockManifestFile(uri: vscode.Uri): Promise<boolean> {
  try {
    return isBedrockManifest(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
  } catch {
    return false;
  }
}

/** A small, bounded search for pack manifests and Minecraft project files. */
async function probeWorkspace(): Promise<void> {
  if (startPromise || stopped || !vscode.workspace.workspaceFolders?.length) return;
  try {
    if ((await vscode.workspace.findFiles(PROJECT_MARKER_GLOB, "**/node_modules/**", 1)).length > 0) {
      await ensureBedrockLanguageClient();
      return;
    }
    for (const manifest of await vscode.workspace.findFiles(
      MANIFEST_GLOB,
      "**/node_modules/**",
      MANIFEST_PROBE_LIMIT
    )) {
      if (startPromise || stopped) return;
      if (await isBedrockManifestFile(manifest)) {
        await ensureBedrockLanguageClient();
        return;
      }
    }
  } catch (e) {
    Log.debug("Could not search the workspace for Minecraft packs: " + e);
  }
}

/**
 * The language server reads pack files with Node's file system, so it only works on the machine that has the
 * workspace. In a remote window (SSH, WSL, dev container, Codespaces) the extension has to run in the remote
 * (workspace) extension host, where those documents use the file: scheme. When it runs on the local UI side
 * instead, workspace documents use vscode-remote: and nothing would be checked, so say so instead of failing silently.
 */
function warnIfRunningAwayFromRemoteWorkspace(context: vscode.ExtensionContext) {
  if (!vscode.env.remoteName || context.extension.extensionKind !== vscode.ExtensionKind.UI) return;
  if (!vscode.workspace.workspaceFolders?.some((f) => f.uri.scheme !== "file")) return;
  void vscode.window
    .showWarningMessage(
      "Minecraft Bedrock language features (problems, completion, go to definition) don't work in this remote " +
        `window because the extension is running locally. Add "${context.extension.id}": ["workspace"] to the ` +
        "remote.extensionKind setting, then reload the window.",
      "Open Setting"
    )
    .then((choice) => {
      if (choice === "Open Setting") {
        void vscode.commands.executeCommand("workbench.action.openSettings", "remote.extensionKind");
      }
    });
}

/** The open documents, as RenameGuard compares them before and after a rename. */
function renameDocumentStates(selector: vscode.DocumentSelector): IRenameDocumentState[] {
  return vscode.workspace.textDocuments.map((d) => ({
    uri: d.uri.toString(),
    version: d.version,
    isDirty: d.isDirty,
    synced: vscode.languages.match(selector, d) > 0,
    searchable:
      d.uri.scheme === "file" && INDEXED_FILE_PATTERN.test(d.uri.path) && !!vscode.workspace.getWorkspaceFolder(d.uri),
  }));
}

/**
 * The first of these documents that the server searches for references to a symbol in the origin document, or the
 * first of them when the server can't say; undefined when there are none.
 */
async function searchedByServer(uris: string[], origin: string): Promise<string | undefined> {
  if (uris.length === 0) return undefined;
  try {
    const searched = (await executeServerCommand("mctools.server.getSearchedFiles", [uris, origin])) as
      | string[]
      | undefined;
    return searched ? searched[0] : uris[0];
  } catch {
    return uris[0];
  }
}

/** Runs a server command, starting the language server first if needed. */
async function executeServerCommand(command: string, args: unknown[] = []): Promise<unknown> {
  const languageClient = await ensureBedrockLanguageClient();
  return languageClient?.sendRequest("workspace/executeCommand", { command, arguments: args });
}

/** Look up a command, Molang name, block, identifier, or enum in the active Bedrock Knowledge snapshot. */
export async function lookupBedrockReference(
  name: string,
  kind?: string
): Promise<{ found: boolean; markdown: string } | undefined> {
  return (await executeServerCommand("mctools.server.lookupReference", [name, kind ?? "auto"])) as
    | { found: boolean; markdown: string }
    | undefined;
}

export async function stopBedrockLanguageClient(): Promise<void> {
  stopped = true;
  disposeManifestWatcher();
  await startPromise;
  await client?.stop();
  client = undefined;
}

function getProjectRoot(): vscode.Uri | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  return (active && vscode.workspace.getWorkspaceFolder(active)?.uri) ?? vscode.workspace.workspaceFolders?.[0]?.uri;
}

/**
 * The workspace folder of the document a project-wide code action came from. Refuses (rather than
 * using the active editor's folder) when the document is gone from the workspace or the argument is missing.
 */
function getCodeActionRoot(documentPath: unknown, fileName: string): vscode.Uri | undefined {
  const folder = getCodeActionProjectRoot(documentPath, (p) =>
    vscode.workspace.getWorkspaceFolder(isUriString(p) ? vscode.Uri.parse(p) : vscode.Uri.file(p))
  );
  if (!folder) {
    Log.debug(`Skipped a ${fileName} code action: its document is not in an open workspace folder.`);
    vscode.window.showWarningMessage(
      `Couldn't update ${fileName}: the file with this problem isn't in an open workspace folder.`
    );
  }
  return folder?.uri;
}

/**
 * Whether every file an operation will touch is a local file inside an open workspace folder, after following
 * links. Warns and returns false otherwise, so the caller stops before changing anything.
 */
async function isSafeWritePlan(targets: vscode.Uri[], verb: string): Promise<boolean> {
  const roots = (vscode.workspace.workspaceFolders ?? [])
    .filter((f) => f.uri.scheme === "file")
    .map((f) => f.uri.fsPath);
  const nonFile = targets.find((t) => t.scheme !== "file");
  const check = nonFile
    ? { ok: false as const, refused: nonFile.toString() }
    : await checkWritePlan(
        roots,
        targets.map((t) => t.fsPath)
      );
  if (check.ok) return true;
  Log.debug(`Refused to ${verb} ${check.refused}: it is outside the workspace or links outside it.`);
  vscode.window.showWarningMessage(
    `Couldn't ${verb} ${check.refused}: it's outside the workspace or links to a location outside it.`
  );
  return false;
}

/**
 * Adds a line to a line-based project file through its TextDocument, so unsaved edits in an open editor are kept.
 * Saves the document afterward unless it already had unsaved changes.
 */
async function appendLine(file: vscode.Uri, line: string) {
  if (!(await isSafeWritePlan([file], "update"))) return;
  let doc: vscode.TextDocument | undefined;
  try {
    doc = await vscode.workspace.openTextDocument(file);
  } catch {
    // The file does not exist yet.
  }
  const edit = new vscode.WorkspaceEdit();
  if (!doc) {
    // Fails if the file appears before the edit applies, rather than skipping the line.
    edit.createFile(file, { contents: new TextEncoder().encode(line + "\n"), ignoreIfExists: false });
  } else {
    const text = doc.getText();
    const insert = getLineAppendText(text, line, doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");
    if (insert === undefined) return;
    edit.insert(file, doc.positionAt(text.length), insert);
  }
  const wasDirty = doc?.isDirty ?? false;
  const version = doc?.version;
  if (!(await isSafeWritePlan([file], "update"))) return;
  if (doc && (doc.isClosed || doc.version !== version)) {
    vscode.window.showErrorMessage(
      `${vscode.workspace.asRelativePath(file)} changed while the line was being added. Run the command again.`
    );
    return;
  }
  if (!(await vscode.workspace.applyEdit(edit))) {
    vscode.window.showErrorMessage(`Couldn't update ${vscode.workspace.asRelativePath(file)}.`);
    return;
  }
  if (doc && !wasDirty) await doc.save();
}

async function createFunctionFile(filePath: string): Promise<void> {
  const uri = vscode.Uri.file(path.normalize(filePath));
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  const refuse = () =>
    vscode.window.showErrorMessage(`Cannot create a function file outside the workspace: ${filePath}`);
  // Follow links and junctions too: a folder inside the workspace can point outside it.
  const isInside = async () => !!folder && (await isRealPathWithin(folder.uri.fsPath, uri.fsPath));
  if (!uri.fsPath.endsWith(".mcfunction") || !folder || !(await isInside())) {
    refuse();
    return;
  }
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
  // Check again right before creating, in case a folder on the path was replaced with a link meanwhile.
  if (!(await isInside())) {
    refuse();
    return;
  }
  // An existing file, even one created during the checks above, is opened as it is.
  await createEmptyFileIfMissing(uri.fsPath);
  await vscode.window.showTextDocument(uri);
}

function registerClientCommands(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.commands.registerCommand("mctools.createFunctionFile", (filePath: string) => createFunctionFile(filePath)),

    vscode.commands.registerCommand(
      "mctools.addProjectDefinition",
      async (documentPath: unknown, kind: string, value: string) => {
        const root = getCodeActionRoot(documentPath, ".mcdefinitions");
        if (root) await appendLine(vscode.Uri.joinPath(root, ".mcdefinitions"), `${kind}=${value}`);
      }
    ),

    vscode.commands.registerCommand(
      "mctools.disableDiagnosticInProject",
      async (documentPath: unknown, code: string) => {
        const root = getCodeActionRoot(documentPath, ".mcattributes");
        if (root) await appendLine(vscode.Uri.joinPath(root, ".mcattributes"), `diagnostic.disable.${code}=true`);
      }
    ),

    vscode.commands.registerCommand("mctools.diagnoseProject", async () => {
      const result = (await executeServerCommand("mctools.server.diagnoseProject")) as
        | { files: number; problems: number; interrupted?: boolean }
        | undefined;
      if (result?.interrupted) {
        vscode.window.showWarningMessage(
          `Stopped after ${result.files} files because the workspace folders changed. Run the check again to see every problem.`
        );
      } else if (result) {
        vscode.window.showInformationMessage(`Checked ${result.files} files and found ${result.problems} problems.`);
      }
    }),

    vscode.commands.registerCommand("mctools.reindexProject", async () => {
      await executeServerCommand("mctools.server.reindex");
    }),

    vscode.commands.registerCommand("mctools.selectKnowledgeChannel", async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: "Retail", description: "Validate against the released game", value: "retail" },
          { label: "Preview", description: "Validate against Minecraft Preview", value: "preview" },
        ],
        { placeHolder: "Which version of Minecraft should content be validated against?" }
      );
      if (pick) {
        await vscode.workspace
          .getConfiguration("mctools")
          .update("knowledge.channel", pick.value, vscode.ConfigurationTarget.Workspace);
      }
    }),

    vscode.commands.registerCommand("mctools.migrateFromBlockception", () => migrateFromBlockception()),

    vscode.commands.registerCommand("mctools.generateManifests", () => generateManifests()),
    vscode.commands.registerCommand("mctools.addMissingLangEntries", () => addMissingLangEntries()),
    vscode.commands.registerCommand("mctools.createCheatSheet", async () => {
      const markdown = (await executeServerCommand("mctools.server.getCheatSheet")) as string | undefined;
      if (markdown) {
        const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: markdown });
        await vscode.window.showTextDocument(doc);
      }
    }),
    vscode.commands.registerCommand("mctools.syncScriptTypings", () => syncScriptTypings(false)),
    vscode.commands.registerCommand("mctools.lookupReferenceData", (name: string, kind?: string) =>
      lookupBedrockReference(String(name ?? ""), kind)
    ),
    vscode.commands.registerCommand("mctools.lookupReference", async () => {
      const name = await vscode.window.showInputBox({
        prompt: "Command, Molang query, block, identifier, or command enum to look up",
        placeHolder: "e.g. /camera, q.is_sneaking, minecraft:oak_log",
      });
      if (!name) return;
      const result = await lookupBedrockReference(name);
      if (result) {
        const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: result.markdown });
        await vscode.commands.executeCommand("markdown.showPreview", doc.uri);
      }
    })
  );
  if (vscode.workspace.getConfiguration("mctools").get<boolean>("scriptTypings.checkOnStartup", true)) {
    void syncScriptTypings(true).catch(() => undefined);
  }
}

async function readJsonFile(uri: vscode.Uri): Promise<any | undefined> {
  try {
    return JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
  } catch {
    return undefined;
  }
}

/**
 * Published versions of an npm package. Runs outside the workspace: on Windows npm.cmd needs a shell, and cmd.exe
 * looks for a command in the current folder before PATH, so an npm.cmd committed to the workspace would run instead.
 */
function npmViewVersions(moduleName: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["view", moduleName, "versions", "--json"],
      { cwd: os.homedir(), shell: process.platform === "win32", timeout: 30000 },
      (error, stdout) => {
        try {
          resolve(error ? [] : (JSON.parse(stdout) as string[]));
        } catch {
          resolve([]);
        }
      }
    );
  });
}

/**
 * Makes the @minecraft/* typings in package.json match the script modules that pack manifests depend on.
 * In quiet mode (startup) it only checks installed versions and offers to sync; it never touches the network.
 */
async function syncScriptTypings(quiet: boolean): Promise<void> {
  const root = getProjectRoot();
  if (!root) return;
  const packageJsonUri = vscode.Uri.joinPath(root, "package.json");
  const packageJson = await readJsonFile(packageJsonUri);
  if (quiet && !packageJson) return;

  const dependencies: IScriptModuleDependency[] = [];
  for (const manifest of await vscode.workspace.findFiles(
    new vscode.RelativePattern(root, "**/manifest.json"),
    "**/node_modules/**",
    200
  )) {
    const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(manifest));
    dependencies.push(...getManifestScriptDependencies(text, manifest.fsPath));
  }
  if (dependencies.length === 0) {
    if (!quiet) vscode.window.showInformationMessage("No pack manifest depends on a @minecraft script module.");
    return;
  }

  const installed: { [name: string]: string | undefined } = {};
  const declared: { [name: string]: string | undefined } = {};
  for (const name of new Set(dependencies.map((d) => d.moduleName))) {
    const nodeModule = await readJsonFile(
      vscode.Uri.joinPath(root, "node_modules", ...name.split("/"), "package.json")
    );
    declared[name] = packageJson?.devDependencies?.[name] ?? packageJson?.dependencies?.[name] ?? undefined;
    installed[name] = nodeModule?.version ?? declared[name];
  }

  const conflicts = findScriptModuleConflicts(dependencies);
  // The startup check only cares whether the typings in use match; an explicit sync also fixes package.json.
  let mismatches = getScriptTypingsMismatches(dependencies, installed, {}, "retail", quiet ? undefined : declared);
  if (quiet) {
    // When packs disagree and the installed typings already match one of them, the user has chosen; don't nag.
    mismatches = mismatches.filter((m) => {
      const conflict = conflicts.find((c) => c.moduleName === m.moduleName);
      return !(conflict && m.installed && conflict.versions.some((v) => scriptTypingsMatch(v.version, m.installed!)));
    });
  }
  if (mismatches.length === 0) {
    if (!quiet) vscode.window.showInformationMessage("Script API typings already match your pack manifests.");
    return;
  }
  if (quiet) {
    const names = [...new Set(mismatches.map((m) => m.moduleName))].join(", ");
    const choice = await vscode.window.showInformationMessage(
      `The typings for ${names} don't match the versions your pack manifest depends on.`,
      "Sync Typings",
      "Don't Check Again"
    );
    if (choice === "Don't Check Again") {
      await vscode.workspace
        .getConfiguration("mctools")
        .update("scriptTypings.checkOnStartup", false, vscode.ConfigurationTarget.Workspace);
    }
    if (choice !== "Sync Typings") return;
  }

  // One package.json installs one version of each module, so packs that disagree need an explicit choice.
  let selected = dependencies;
  if (conflicts.length > 0) {
    const chosen = await chooseConflictingVersions(conflicts);
    if (!chosen) {
      vscode.window.showWarningMessage(
        "Script API typings weren't synced because packs in this folder depend on different versions: " +
          conflicts.map((c) => `${c.moduleName} (${c.versions.map((v) => v.version).join(" vs. ")})`).join("; ") +
          ". Choose a version, or open each pack as its own workspace folder."
      );
      return;
    }
    selected = dependencies.filter((d) => !chosen.has(d.moduleName) || chosen.get(d.moduleName) === d.version);
  }
  mismatches = getScriptTypingsMismatches(selected, installed, {}, "retail", declared);
  if (mismatches.length === 0) {
    vscode.window.showInformationMessage("Script API typings already match the selected versions.");
    return;
  }

  const channel =
    vscode.workspace.getConfiguration("mctools").get<string>("knowledge.channel") === "preview" ? "preview" : "retail";
  const available: { [name: string]: string[] } = {};
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Looking up Script API typings on npm" },
    async () => {
      for (const name of new Set(mismatches.map((m) => m.moduleName))) {
        available[name] = await npmViewVersions(name);
      }
    }
  );
  mismatches = getScriptTypingsMismatches(selected, installed, available, channel, declared);

  // Only install when every requested module resolved to a published build; a partial install leaves the
  // typings inconsistent, and a guessed version would just fail in the terminal.
  const unresolved = mismatches.filter((m) => !m.installSpec || !SAFE_INSTALL_SPEC.test(m.installSpec));
  if (unresolved.length > 0) {
    vscode.window.showWarningMessage(
      "Couldn't find published typings for " +
        unresolved.map((m) => `${m.moduleName} ${m.version}`).join(", ") +
        ". Check the versions in your pack manifest, or your connection to npm."
    );
    return;
  }
  const specs = [...new Set(mismatches.map((m) => m.installSpec!))];
  const terminal = vscode.window.createTerminal({ name: "Minecraft Script API typings", cwd: root });
  terminal.show();
  terminal.sendText(`npm install --save-dev ${specs.join(" ")}`);
}

/** Asks which version to install for each module that packs request at different versions. */
async function chooseConflictingVersions(conflicts: IScriptModuleConflict[]): Promise<Map<string, string> | undefined> {
  const chosen = new Map<string, string>();
  for (const conflict of conflicts) {
    const pick = await vscode.window.showQuickPick(
      conflict.versions.map((v) => ({
        label: v.version,
        description: v.manifestPaths.map((p) => vscode.workspace.asRelativePath(p)).join(", "),
      })),
      {
        title: `Packs depend on different versions of ${conflict.moduleName}`,
        placeHolder: "Which version should the typings in package.json match?",
        ignoreFocusOut: true,
      }
    );
    if (!pick) return undefined;
    chosen.set(conflict.moduleName, pick.label);
  }
  return chosen;
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "my_pack"
  );
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/** Creates a linked behavior + resource pack manifest pair with fresh UUIDs. */
async function generateManifests(): Promise<void> {
  const root = getProjectRoot();
  if (!root) {
    vscode.window.showErrorMessage("Open a folder before generating pack manifests.");
    return;
  }
  const name = await vscode.window.showInputBox({
    prompt: "Pack name",
    value: path.basename(root.fsPath),
    validateInput: (v) => (v.trim().length === 0 ? "Enter a pack name." : undefined),
  });
  if (!name) return;

  const info = (await executeServerCommand("mctools.server.getKnowledgeInfo")) as { gameVersion: string } | undefined;
  const manifests = generatePackManifests({
    name: name.trim(),
    minEngineVersion: info?.gameVersion ?? "1.21.0",
    createUuid: () => randomUUID(),
  });

  const slug = slugify(name);
  const targets = [
    { uri: vscode.Uri.joinPath(root, "behavior_packs", slug, "manifest.json"), content: manifests.behavior },
    { uri: vscode.Uri.joinPath(root, "resource_packs", slug, "manifest.json"), content: manifests.resource },
  ];
  for (const t of targets) {
    if (await fileExists(t.uri)) {
      vscode.window.showErrorMessage(`${vscode.workspace.asRelativePath(t.uri)} already exists.`);
      return;
    }
  }

  const uris = targets.map((t) => t.uri);
  if (!(await isSafeWritePlan(uris, "create"))) return;
  const edit = new vscode.WorkspaceEdit();
  for (const t of targets) {
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(t.uri, ".."));
    edit.createFile(t.uri, { contents: new TextEncoder().encode(JSON.stringify(t.content, null, 2) + "\n") });
  }
  // Check again after creating folders, in case one on the path was replaced with a link meanwhile.
  if (!(await isSafeWritePlan(uris, "create"))) return;
  if (await vscode.workspace.applyEdit(edit)) {
    await vscode.window.showTextDocument(targets[0].uri);
  } else {
    vscode.window.showErrorMessage("Couldn't create the pack manifests.");
  }
}

/** Adds localization entries for custom entities, blocks, and items that don't have names yet. */
async function addMissingLangEntries(): Promise<void> {
  const result = (await executeServerCommand("mctools.server.getMissingLangEntries")) as
    | { changes: IGeneratedFileChange[]; added: number; error?: string }
    | undefined;
  if (!result) return;
  if (result.error) {
    // Packs that couldn't be resolved are reported; entries for the other packs are still added.
    vscode.window.showErrorMessage(result.error);
    if (result.changes.length === 0) return;
  }
  // A change list with no added keys can still register the language in languages.json, so only an empty one
  // means there's nothing to do.
  if (result.changes.length === 0) {
    vscode.window.showInformationMessage(`${describeLangEntriesOutcome(0, []).summary}.`);
    return;
  }

  const targets = result.changes.map((change) => vscode.Uri.file(change.path));
  if (!(await isSafeWritePlan(targets, "update"))) return;
  const edit = new vscode.WorkspaceEdit();
  const openedDocuments = new Map<string, vscode.TextDocument>();
  const editedDocuments: IEditedDocument[] = [];
  const openForEdit = async (uri: vscode.Uri) => {
    const doc = await vscode.workspace.openTextDocument(uri);
    openedDocuments.set(doc.uri.toString(), doc);
    editedDocuments.push({ uri: doc.uri.toString(), wasDirty: doc.isDirty, version: doc.version });
    return doc;
  };
  const creates: vscode.Uri[] = [];
  // The server counted entries from its index; recount after dropping keys the current text already has.
  let added = result.added;
  const registeredLanguages: string[] = [];
  for (const change of result.changes) {
    const uri = vscode.Uri.file(change.path);
    if (change.addLanguage) {
      // The server read languages.json from disk; apply the change to the editor's current text instead.
      const doc = await openForEdit(uri);
      const text = doc.getText();
      const updated = addLanguageToLanguagesJson(text, change.addLanguage);
      if (updated.error) {
        vscode.window.showErrorMessage(`${vscode.workspace.asRelativePath(uri)}: ${updated.error}`);
        return;
      }
      if (updated.text !== undefined) {
        edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)), updated.text);
        registeredLanguages.push(change.addLanguage);
      }
    } else if (change.append) {
      const doc = await openForEdit(uri);
      const text = doc.getText();
      const merged = mergeLangAppend(text, change.text);
      added -= parseLangFile(change.text).entries.length - merged.insertedCount;
      if (merged.insertedCount > 0) {
        edit.insert(uri, doc.positionAt(text.length), merged.text);
      }
    } else {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
      // Fail rather than skip if the file appears before the edit applies, so success is never reported for
      // entries that weren't written.
      edit.createFile(uri, {
        contents: new TextEncoder().encode(change.text),
        overwrite: change.overwrite,
        ignoreIfExists: false,
      });
      if (!change.overwrite) creates.push(uri);
      if (change.registersLanguage) registeredLanguages.push(change.registersLanguage);
    }
  }
  // The server planned these files as new; if one exists now, its plan is out of date.
  for (const uri of creates) {
    if (await fileExists(uri)) {
      vscode.window.showErrorMessage(
        `${vscode.workspace.asRelativePath(uri)} was created while the entries were being prepared. Run the command again.`
      );
      return;
    }
  }
  const outcome = describeLangEntriesOutcome(added, registeredLanguages);
  if (!outcome.apply) {
    vscode.window.showInformationMessage(`${outcome.summary}.`);
    return;
  }
  // Check again after creating folders, in case one on the path was replaced with a link meanwhile.
  if (!(await isSafeWritePlan(targets, "update"))) return;
  // After the last wait: an edit computed from a document's earlier text would duplicate or overwrite newer edits.
  const changed = findChangedDocument(editedDocuments, (key) => {
    const doc = openedDocuments.get(key);
    return doc && !doc.isClosed ? doc.version : undefined;
  });
  if (changed) {
    vscode.window.showErrorMessage(
      `${vscode.workspace.asRelativePath(vscode.Uri.parse(changed))} changed while the entries were being prepared. Run the command again.`
    );
    return;
  }
  if (!(await vscode.workspace.applyEdit(edit))) {
    vscode.window.showErrorMessage("Couldn't add the localization entries. Run the command again.");
    return;
  }

  // Save the files that were clean before, so the entries reach disk; keep the user's unsaved edits unsaved.
  const plan = planEditedDocumentSaves(editedDocuments);
  const relativePath = (key: string) => vscode.workspace.asRelativePath(vscode.Uri.parse(key));
  const failedSaves: string[] = [];
  for (const key of plan.save) {
    let saved = false;
    try {
      saved = (await openedDocuments.get(key)?.save()) ?? false;
    } catch (e) {
      Log.debug(`Could not save ${key}: ${e}`);
    }
    if (!saved) failedSaves.push(relativePath(key));
  }

  await vscode.window.showTextDocument(vscode.Uri.file(result.changes[0].path));
  if (failedSaves.length > 0) {
    vscode.window.showErrorMessage(
      `${outcome.summary}, but couldn't save ${failedSaves.join(", ")}. Save the changes to keep them.`
    );
  } else if (plan.leaveUnsaved.length > 0) {
    vscode.window.showWarningMessage(
      `${outcome.summary}. ${plan.leaveUnsaved.map(relativePath).join(", ")} ` +
        "already had unsaved changes, so save them to keep these updates."
    );
  } else {
    vscode.window.showInformationMessage(`${outcome.summary}.`);
  }
}

/**
 * Copy Blockception settings to their mctools equivalents (at the same scope). If the Blockception
 * extension is installed, offer to open its page so the user can disable it there (extensions can't
 * disable each other), since running both reports duplicate problems. Project files
 * (.mcattributes, .mcdefinitions, .mcignore) and mc-disable comments work unchanged.
 */
export async function migrateFromBlockception(): Promise<void> {
  const copied: string[] = [];
  const conflicts: string[] = [];

  const copy = async (
    bcValue: unknown,
    ourValue: unknown,
    bcSetting: string,
    ourSetting: string,
    update: () => Thenable<void>,
    scopeLabel = ""
  ) => {
    if (bcValue === undefined) return;
    if (ourValue !== undefined && ourValue !== bcValue) {
      conflicts.push(`${bcSetting} (${bcValue}) vs ${ourSetting} (${ourValue})${scopeLabel}`);
      return;
    }
    if (ourValue === undefined) {
      await update();
      copied.push(ourSetting + scopeLabel);
    }
  };

  for (const [bcSetting, ourSetting] of Object.entries(BLOCKCEPTION_SETTING_EQUIVALENTS)) {
    const bcInspect = vscode.workspace.getConfiguration().inspect(bcSetting);
    const ourSection = ourSetting.substring("mctools.".length);
    const ours = vscode.workspace.getConfiguration("mctools");
    const ourInspect = ours.inspect(ourSection);

    const scopes: [unknown, unknown, vscode.ConfigurationTarget][] = [
      [bcInspect?.globalValue, ourInspect?.globalValue, vscode.ConfigurationTarget.Global],
      [bcInspect?.workspaceValue, ourInspect?.workspaceValue, vscode.ConfigurationTarget.Workspace],
    ];
    for (const [bcValue, ourValue, target] of scopes) {
      await copy(bcValue, ourValue, bcSetting, ourSetting, () => ours.update(ourSection, bcValue, target));
    }

    // Settings attached to individual roots of a multi-root workspace.
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const bcFolderValue = vscode.workspace
        .getConfiguration(undefined, folder.uri)
        .inspect(bcSetting)?.workspaceFolderValue;
      const oursInFolder = vscode.workspace.getConfiguration("mctools", folder.uri);
      const ourFolderValue = oursInFolder.inspect(ourSection)?.workspaceFolderValue;
      await copy(
        bcFolderValue,
        ourFolderValue,
        bcSetting,
        ourSetting,
        () => oursInFolder.update(ourSection, bcFolderValue, vscode.ConfigurationTarget.WorkspaceFolder),
        ` (${folder.name})`
      );
    }
  }

  const summary = [
    copied.length > 0 ? `Copied ${copied.length} setting(s).` : "No Blockception settings needed copying.",
    conflicts.length > 0 ? `Kept your existing values for: ${conflicts.join("; ")}.` : "",
    "Project files (.mcattributes, .mcdefinitions, .mcignore) and mc-disable comments work as-is.",
  ]
    .filter((s) => s)
    .join(" ");

  const blockception = vscode.extensions.getExtension(BLOCKCEPTION_EXTENSION_ID);
  if (blockception) {
    // Extensions can't disable other extensions, so open its page and say what to select there.
    const choice = await vscode.window.showInformationMessage(
      `${summary} The Blockception extension is still installed and enabled; running both reports duplicate problems.`,
      "Open Blockception to Disable It",
      "Keep Both"
    );
    if (choice === "Open Blockception to Disable It") {
      try {
        await vscode.commands.executeCommand("extension.open", BLOCKCEPTION_EXTENSION_ID);
      } catch {
        await vscode.commands.executeCommand("workbench.extensions.search", `@id:${BLOCKCEPTION_EXTENSION_ID}`);
      }
      vscode.window.showInformationMessage(
        "On the Blockception extension page, select Disable (or Disable (Workspace)), then reload the window."
      );
    }
  } else {
    vscode.window.showInformationMessage(summary);
  }
}
