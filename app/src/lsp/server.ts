// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Bedrock language server (Node). Hosts BedrockLanguageService over the Language Server Protocol so
 * the same intelligence can be used by VS Code and any other LSP-capable editor.
 *
 * Initialization options (all optional):
 * - previewKnowledgePath: path to bedrock-knowledge.preview.json, registered as the Preview channel.
 *
 * Settings are read from the "mctools" configuration section.
 */

import * as fs from "fs";
import { fileURLToPath, pathToFileURL } from "url";
import {
  CodeAction,
  CodeActionKind,
  CompletionItem,
  CompletionItemKind as LspCompletionItemKind,
  createConnection,
  Diagnostic,
  DidChangeConfigurationNotification,
  DocumentSymbol,
  ErrorCodes,
  FileChangeType,
  InitializeParams,
  InitializeResult,
  InsertTextFormat,
  Location,
  MarkupKind,
  ProposedFeatures,
  RenameFile,
  ResponseError,
  SignatureHelp,
  SymbolInformation,
  SymbolKind,
  TextDocumentEdit,
  TextDocumentSyncKind,
  TextDocuments,
  TextEdit,
  WorkspaceEdit,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { CompletionItemKind } from "../langcore/json/JsonCompletionItems";
import { IDiagnostic } from "../langcore/json/JsonDiagnostics";
import { EDITOR_SETTING_FOR_FEATURE, IProjectFeatureSettings } from "../langcore/project/McProjectConfig";
import { getBedrockKnowledge, registerBedrockKnowledge, setActiveBedrockChannel } from "../knowledge/BedrockKnowledge";
import { BedrockChannel, IBedrockKnowledge } from "../knowledge/IBedrockKnowledge";
import {
  BEDROCK_REFERENCE_KINDS,
  BedrockReferenceKind,
  lookupBedrockReference,
} from "../knowledge/BedrockKnowledgeLookup";
import {
  BedrockLanguageService,
  getDocumentLanguage,
  getOrderedWorkspaceEdit,
  isLanguageServiceDiagnostic,
  ReferenceKind,
} from "./BedrockLanguageService";
import { isRealPathWithin } from "../vscode/WorkspacePathGuard";
import { buildProjectCheatSheet, getMissingLangEntryChanges, IGeneratedFileChange } from "./ProjectGenerators";
import { isProjectConfigFile } from "./ProjectConfigFiles";
import { ProjectDiagnosticsState } from "./ProjectDiagnosticsState";
import { isProjectScanFile } from "./ProjectScanFiles";
import { INDEXED_FILE_PATTERN as INDEXED_EXTENSIONS } from "./IndexedFiles";
import { listIndexedFiles, SKIPPED_DIRECTORIES } from "./IndexedFileDiscovery";
import { isUnder, IWorkspaceFileSystem, normalizePath, pathKey, WorkspaceIndexSet } from "./WorkspaceIndex";
import { detectCaseSensitivity } from "../core/PathCase";

const VALIDATION_DELAY_MS = 250;
const CONFIG_REBUILD_DELAY_MS = 400;
const DEPENDENTS_REFRESH_DELAY_MS = 500;

const nodeFileSystem: IWorkspaceFileSystem = {
  async readFile(filePath: string) {
    try {
      return await fs.promises.readFile(filePath, "utf8");
    } catch {
      return undefined;
    }
  },
  async exists(filePath: string) {
    try {
      await fs.promises.access(filePath);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "ENOENT";
    }
  },
  listFiles(root: string) {
    return listIndexedFiles(root, false);
  },
  isCaseSensitive(root: string) {
    return detectCaseSensitivity(root, async (p) => {
      try {
        const stat = await fs.promises.stat(p, { bigint: true });
        return `${stat.dev}:${stat.ino}`;
      } catch {
        return undefined;
      }
    });
  },
};

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const indexes = new WorkspaceIndexSet(nodeFileSystem);
const service = new BedrockLanguageService(indexes);
service.isPathWithin = isRealPathWithin;
const projectDiagnostics = new ProjectDiagnosticsState();
const pendingValidation = new Map<string, ReturnType<typeof setTimeout>>();
let workspaceRoots: string[] = [];
let supportsConfiguration = false;
let supportsWorkspaceFolders = false;
let supportsFileRename = false;
let supportsDocumentChanges = false;
let indexReady: Promise<void> = Promise.resolve();
/** Bumped when workspace folders are removed, so a project scan that started before stops publishing. */
let workspaceRootsGeneration = 0;
let rebuildQueue: Promise<void> = Promise.resolve();

function uriToPath(uri: string): string {
  return uri.startsWith("file:") ? normalizePath(fileURLToPath(uri)) : uri;
}

function pathToUri(filePath: string): string {
  return pathToFileURL(filePath).toString();
}

function toLspDiagnostic(d: IDiagnostic): Diagnostic {
  return {
    range: {
      start: { line: d.startLine - 1, character: Math.max(0, d.startColumn - 1) },
      end: { line: d.endLine - 1, character: Math.max(0, d.endColumn - 1) },
    },
    message: d.message,
    severity: d.severity,
    code: d.code,
    source: d.source,
  };
}

const COMPLETION_KIND_MAP: { [K in CompletionItemKind]: LspCompletionItemKind } = {
  [CompletionItemKind.Property]: LspCompletionItemKind.Property,
  [CompletionItemKind.Value]: LspCompletionItemKind.Value,
  [CompletionItemKind.Enum]: LspCompletionItemKind.Enum,
  [CompletionItemKind.EnumMember]: LspCompletionItemKind.EnumMember,
  [CompletionItemKind.Component]: LspCompletionItemKind.Module,
  [CompletionItemKind.Entity]: LspCompletionItemKind.Class,
  [CompletionItemKind.Block]: LspCompletionItemKind.Struct,
  [CompletionItemKind.Item]: LspCompletionItemKind.Field,
  [CompletionItemKind.Event]: LspCompletionItemKind.Event,
  [CompletionItemKind.Keyword]: LspCompletionItemKind.Keyword,
  [CompletionItemKind.File]: LspCompletionItemKind.File,
  [CompletionItemKind.Folder]: LspCompletionItemKind.Folder,
  [CompletionItemKind.Reference]: LspCompletionItemKind.Reference,
  [CompletionItemKind.Module]: LspCompletionItemKind.Module,
  [CompletionItemKind.Class]: LspCompletionItemKind.Class,
  [CompletionItemKind.Interface]: LspCompletionItemKind.Interface,
  [CompletionItemKind.Function]: LspCompletionItemKind.Function,
  [CompletionItemKind.Variable]: LspCompletionItemKind.Variable,
  [CompletionItemKind.Constant]: LspCompletionItemKind.Constant,
  [CompletionItemKind.Snippet]: LspCompletionItemKind.Snippet,
  [CompletionItemKind.Text]: LspCompletionItemKind.Text,
};

function isBedrockDocument(document: TextDocument): boolean {
  return getDocumentLanguage(uriToPath(document.uri), document.languageId) !== "other";
}

function readSetting(config: unknown, key: string): unknown {
  return key.split(".").reduce<any>((o, k) => (o === undefined || o === null ? undefined : o[k]), config);
}

function readEditorSettings(config: unknown): Partial<IProjectFeatureSettings> {
  const editorSettings: Partial<IProjectFeatureSettings> = {};
  for (const [feature, key] of Object.entries(EDITOR_SETTING_FOR_FEATURE)) {
    const value = readSetting(config, key);
    if (typeof value === "boolean") editorSettings[feature as keyof IProjectFeatureSettings] = value;
  }
  return editorSettings;
}

async function loadSettings(): Promise<void> {
  if (!supportsConfiguration) return;
  const config = (await connection.workspace.getConfiguration("mctools")) ?? {};
  service.editorSettings = readEditorSettings(config);

  // Each workspace folder can override settings, so read the section scoped to every folder.
  const folderSettings = new Map<string, Partial<IProjectFeatureSettings>>();
  if (workspaceRoots.length > 0) {
    const folderConfigs = await connection.workspace.getConfiguration(
      workspaceRoots.map((root) => ({ scopeUri: pathToUri(root), section: "mctools" }))
    );
    workspaceRoots.forEach((root, i) => folderSettings.set(root, readEditorSettings(folderConfigs?.[i] ?? {})));
  }
  service.folderEditorSettings = folderSettings;

  const channel = readSetting(config, "knowledge.channel");
  if (channel === "retail" || channel === "preview") {
    if (!setActiveBedrockChannel(channel as BedrockChannel)) {
      connection.console.warn(`Bedrock knowledge for the "${channel}" channel is not available; using Retail.`);
    }
  }
}

function loadPreviewKnowledge(previewKnowledgePath: unknown) {
  if (typeof previewKnowledgePath !== "string" || !fs.existsSync(previewKnowledgePath)) return;
  try {
    registerBedrockKnowledge(JSON.parse(fs.readFileSync(previewKnowledgePath, "utf8")) as IBedrockKnowledge);
  } catch (e) {
    connection.console.error(`Could not load Preview knowledge: ${e}`);
  }
}

const langLineCache = new Map<string, string[]>();

/** The open document for a path, compared with its workspace root's case rules, so a differently cased URI matches. */
function findOpenDocument(filePath: string): TextDocument | undefined {
  const caseSensitive = indexes.caseSensitiveFor(filePath);
  const wanted = pathKey(normalizePath(filePath), caseSensitive);
  return documents.all().find((d) => pathKey(uriToPath(d.uri), caseSensitive) === wanted);
}

function openDocumentText(filePath: string): string | undefined {
  return findOpenDocument(filePath)?.getText();
}
service.documentTextProvider = openDocumentText;
service.langLineReader = (location) => {
  const open = findOpenDocument(location.path);
  if (open) return open.getText().split(/\r?\n/)[location.line];
  let lines = langLineCache.get(location.path);
  if (!lines) {
    try {
      lines = fs.readFileSync(location.path, "utf8").split(/\r?\n/);
      langLineCache.set(location.path, lines);
    } catch {
      return undefined;
    }
  }
  return lines[location.line];
};

async function buildIndexes(): Promise<void> {
  const openPaths = documents
    .all()
    .map((d) => uriToPath(d.uri))
    .filter((p) => INDEXED_EXTENSIONS.test(p));
  // Open buffers (including unsaved .mcignore/.mcattributes/.mcdefinitions) take precedence over disk.
  await indexes.build(workspaceRoots, { overlay: openDocumentText, overlayPaths: openPaths });
  // Buffers may have changed while the disk scan ran, so apply their current text once more.
  for (const document of documents.all()) {
    const filePath = uriToPath(document.uri);
    if (INDEXED_EXTENSIONS.test(filePath)) await indexes.updateFile(filePath, document.getText());
  }
  langLineCache.clear();
  const all = indexes.all();
  const count = (size: (i: (typeof all)[number]) => number) => all.reduce((sum, i) => sum + size(i), 0);
  connection.console.log(
    `Indexed ${count((i) => i.packs.length)} pack(s): ${count((i) => i.functions.size)} functions, ` +
      `${count((i) => i.entities.size)} entities, ${count((i) => i.tags.size)} tags, ` +
      `${count((i) => i.objectives.size)} objectives.`
  );
  documents.all().forEach(scheduleValidation);
  await refreshProjectDiagnostics();
}

/** Rebuilds the index; rebuilds run one at a time so an older scan never replaces a newer one. */
function rebuildIndex(): Promise<void> {
  rebuildQueue = rebuildQueue.then(buildIndexes).catch((e) => {
    connection.console.error(`Could not index the workspace: ${e}`);
  });
  indexReady = rebuildQueue;
  return indexReady;
}

let configRebuildTimer: ReturnType<typeof setTimeout> | undefined;
let dependentsRefreshTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * When a file change alters the defined names (a function, entity, lang key, ...), diagnostics in other
 * files that refer to them may be stale: open documents other than the edited one, and closed files that
 * a project scan reported on. Debounced, so typing a new definition revalidates them once per pause.
 */
function scheduleDependentsRefresh(changedUri?: string) {
  if (dependentsRefreshTimer) clearTimeout(dependentsRefreshTimer);
  dependentsRefreshTimer = setTimeout(() => {
    dependentsRefreshTimer = undefined;
    documents.all().forEach((doc) => doc.uri !== changedUri && scheduleValidation(doc));
    void refreshProjectDiagnostics();
  }, DEPENDENTS_REFRESH_DELAY_MS);
}
/**
 * Project config files (.mcattributes, .mcdefinitions, .mcignore, manifests) shape the whole index, so
 * edits to them trigger a debounced full rebuild. The rebuild overlays open buffers, so unsaved text wins,
 * and it revalidates every open document when it finishes.
 */
function scheduleConfigRebuild() {
  if (configRebuildTimer) clearTimeout(configRebuildTimer);
  configRebuildTimer = setTimeout(() => {
    configRebuildTimer = undefined;
    void rebuildIndex();
  }, CONFIG_REBUILD_DELAY_MS);
}

/**
 * Project-scan results are keyed by file identity under the workspace's case rules, because one file can have URIs
 * spelled differently (the editor writes c%3A on Windows, Node writes c:). scanUris remembers where each file's
 * Problems were last published, so clearing them reaches the same entry.
 */
const scanUris = new Map<string, string>();

function scanKey(filePath: string): string {
  return pathKey(normalizePath(filePath), indexes.caseSensitiveFor(filePath));
}

/** The file a scan key names, spelled as it was published when known. */
function scanPath(key: string): string {
  const uri = scanUris.get(key);
  return uri ? uriToPath(uri) : key;
}

function clearScanResult(key: string) {
  void connection.sendDiagnostics({ uri: scanUris.get(key) ?? pathToUri(key), diagnostics: [] });
  scanUris.delete(key);
}

/** Publishes project-scan diagnostics for a file that is not open, computed from its text on disk. */
async function publishProjectDiagnostics(filePath: string): Promise<void> {
  const key = scanKey(filePath);
  const generation = projectDiagnostics.beginPublish(key);
  const text = await nodeFileSystem.readFile(filePath);
  // The file may have been deleted, opened, or read again while this read was pending.
  if (!projectDiagnostics.canPublish(key, generation) || findOpenDocument(filePath)) return;
  if (text === undefined) {
    projectDiagnostics.forget(key);
    clearScanResult(key);
    return;
  }
  const diagnostics = service.getDiagnostics(filePath, text);
  const uri = scanUris.get(key) ?? pathToUri(filePath);
  scanUris.set(key, uri);
  void connection.sendDiagnostics({ uri, diagnostics: diagnostics.map(toLspDiagnostic) });
}

/** Brings closed files' project-scan diagnostics up to date with the current settings and index. */
async function refreshProjectDiagnostics(): Promise<void> {
  const { recompute, clear } = projectDiagnostics.planRefresh(
    (key) => findOpenDocument(scanPath(key)) !== undefined,
    (key) => indexes.indexFor(scanPath(key)).isExcluded(scanPath(key))
  );
  for (const key of clear) clearScanResult(key);
  for (const key of recompute) await publishProjectDiagnostics(scanPath(key));
}

function scheduleValidation(document: TextDocument) {
  if (!isBedrockDocument(document)) return;
  const existing = pendingValidation.get(document.uri);
  if (existing) clearTimeout(existing);
  pendingValidation.set(
    document.uri,
    setTimeout(() => {
      pendingValidation.delete(document.uri);
      void validate(document);
    }, VALIDATION_DELAY_MS)
  );
}

async function validate(document: TextDocument) {
  await indexReady;
  // The document may have closed while the index was rebuilding; its Problems were cleared on close.
  if (documents.get(document.uri) !== document) return;
  const diagnostics = service.getDiagnostics(uriToPath(document.uri), document.getText(), document.languageId);
  void connection.sendDiagnostics({
    uri: document.uri,
    version: document.version,
    diagnostics: diagnostics.map(toLspDiagnostic),
  });
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
  supportsConfiguration = !!params.capabilities.workspace?.configuration;
  supportsWorkspaceFolders = !!params.capabilities.workspace?.workspaceFolders;
  const workspaceEdit = params.capabilities.workspace?.workspaceEdit;
  supportsDocumentChanges = !!workspaceEdit?.documentChanges;
  supportsFileRename = supportsDocumentChanges && !!workspaceEdit?.resourceOperations?.includes("rename");
  workspaceRoots = (params.workspaceFolders ?? []).map((f) => uriToPath(f.uri));
  if (workspaceRoots.length === 0 && params.rootUri) workspaceRoots = [uriToPath(params.rootUri)];
  loadPreviewKnowledge((params.initializationOptions as any)?.previewKnowledgePath);

  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: { triggerCharacters: [" ", "@", "[", "=", ",", ".", "/", ":", "§", "{"] },
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      renameProvider: { prepareProvider: true },
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      signatureHelpProvider: { triggerCharacters: [" "] },
      documentFormattingProvider: true,
      codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix, CodeActionKind.SourceFixAll] },
      executeCommandProvider: {
        commands: [
          "mctools.server.diagnoseProject",
          "mctools.server.reindex",
          "mctools.server.getMissingLangEntries",
          "mctools.server.getCheatSheet",
          "mctools.server.getKnowledgeInfo",
          "mctools.server.lookupReference",
          "mctools.server.getSearchedFiles",
        ],
      },
      workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
    },
    serverInfo: { name: "Minecraft Bedrock Language Server" },
  };
});

connection.onInitialized(async () => {
  if (supportsConfiguration) {
    void connection.client.register(DidChangeConfigurationNotification.type, { section: "mctools" });
  }
  if (supportsWorkspaceFolders) {
    connection.workspace.onDidChangeWorkspaceFolders(async (event) => {
      const removed = new Set(event.removed.map((f) => uriToPath(f.uri)));
      workspaceRoots = workspaceRoots.filter((r) => !removed.has(r)).concat(event.added.map((f) => uriToPath(f.uri)));
      if (removed.size > 0) workspaceRootsGeneration++;
      // Files under a removed root (and no remaining one) leave the project, so their scan results go too.
      const roots = workspaceRoots.map(normalizePath);
      const leaving = projectDiagnostics.forgetWhere(
        (key) => !roots.some((root) => isUnder(scanPath(key), root, indexes.caseSensitiveFor(root))),
        (key) => findOpenDocument(scanPath(key)) !== undefined
      );
      for (const key of leaving) clearScanResult(key);
      // Added folders can have their own resource-scoped settings, so read them before revalidating.
      try {
        await loadSettings();
      } catch (e) {
        connection.console.error(`Could not read settings for the workspace folders: ${e}`);
      }
      await rebuildIndex();
    });
  }
  await loadSettings();
  await rebuildIndex();
});

connection.onDidChangeConfiguration(async () => {
  await loadSettings();
  documents.all().forEach(scheduleValidation);
  await indexReady;
  await refreshProjectDiagnostics();
});

/**
 * Indexed files beneath a path when it's a folder; undefined when it's a file, a link, or gone. Like the full build's
 * discovery, it doesn't follow links, a folder inside a pack keeps its lib and build folders, and .mcignore applies
 * to each file when it's indexed.
 */
async function indexedFilesInFolder(folderPath: string): Promise<string[] | undefined> {
  try {
    if (!(await fs.promises.lstat(folderPath)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const inPack = !!indexes.indexFor(folderPath).getPackForFile(`${normalizePath(folderPath)}/x`);
  return (await listIndexedFiles(folderPath, inPack)).map(normalizePath);
}

/**
 * Whether a change to a file means a full rebuild: a project config file (attributes, definitions, ignore rules, or a
 * manifest) that isn't in an excluded folder, so a build tool writing a copy of a pack into build/ costs nothing.
 * A manifest counts only if discovery would read it (WorkspaceIndex.isPackManifest). .mcignore isn't applied to the
 * other config files, so a change to .mcignore itself always rebuilds.
 */
function needsRebuild(filePath: string): boolean {
  if (!isProjectConfigFile(filePath)) return false;
  const normalized = normalizePath(filePath);
  const index = indexes.indexFor(normalized);
  // Before a root's index is built, folder names could only be judged against the absolute path, so it counts.
  if (!index.roots.some((root) => index.isUnder(normalized, root))) return true;
  if (/(^|\/)manifest\.json$/i.test(normalized)) return index.isPackManifest(normalized);
  return !index.isInExcludedFolder(normalized);
}

/**
 * Whether a path is inside node_modules or .git, relative to its innermost workspace root. Such events are dropped
 * before any file system work, so an install that rewrites thousands of files there costs nothing. Other exclusions
 * (tooling folders outside packs, .mcignore) apply per file when it's indexed, since a pattern can re-include one.
 */
function isInSkippedFolder(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  const root = workspaceRoots
    .map(normalizePath)
    .filter((r) => isUnder(normalized, r, indexes.caseSensitiveFor(r)))
    .sort((x, y) => y.length - x.length)[0];
  if (!root) return false;
  return normalized
    .substring(root.length + 1)
    .split("/")
    .some((segment) => SKIPPED_DIRECTORIES.has(segment.toLowerCase()));
}

/** Clears Problems a project scan published at deleted paths or under them, in one pass over the scan results. */
function forgetScanResultsAt(deletedPaths: string[]) {
  if (deletedPaths.length === 0) return;
  const deleted = new Set(deletedPaths.map(scanKey));
  // Keys are already folded to the case rule, so a key and its parent folders compare exactly.
  const isGone = (key: string) => {
    for (let folder = key; folder.includes("/"); folder = folder.substring(0, folder.lastIndexOf("/"))) {
      if (deleted.has(folder)) return true;
    }
    return deleted.has(key);
  };
  for (const key of projectDiagnostics.forgetWhere(isGone)) clearScanResult(key);
}

/**
 * The client watches every path, because a folder that is created, deleted, or moved can be reported as one event
 * for the folder rather than one per file. A created folder stands for the indexed files in it, and a deleted path
 * removes whatever the index has at or under it. Deletions apply first, so a move (delete, then create) ends with
 * the new files. Batches apply one at a time, in the order they arrive: a later batch can recreate a file an
 * earlier one deletes, and must not be undone by the earlier batch finishing last.
 */
let watchedChanges: Promise<void> = Promise.resolve();
connection.onDidChangeWatchedFiles(({ changes }) => {
  watchedChanges = watchedChanges
    .then(() => applyWatchedChanges(changes))
    .catch((e) => {
      connection.console.error(`Could not update the index for changed files: ${e}`);
    });
  return watchedChanges;
});

async function applyWatchedChanges(changes: { uri: string; type: FileChangeType }[]): Promise<void> {
  const deleted: string[] = [];
  const updated = new Set<string>();
  let rebuild = false;
  for (const change of changes) {
    const changedPath = uriToPath(change.uri);
    if (isInSkippedFolder(changedPath)) continue;
    if (change.type === FileChangeType.Deleted) {
      deleted.push(changedPath);
      rebuild ||= needsRebuild(changedPath) || indexes.hasPackAt(changedPath);
      continue;
    }
    const inFolder = change.type === FileChangeType.Created ? await indexedFilesInFolder(changedPath) : undefined;
    for (const file of inFolder ?? (INDEXED_EXTENSIONS.test(changedPath) ? [changedPath] : [])) {
      updated.add(file);
      rebuild ||= needsRebuild(file);
    }
  }
  if (deleted.length === 0 && updated.size === 0) return;

  let definitionsChanged = indexes.removePaths(deleted);
  forgetScanResultsAt(deleted);
  for (const deletedPath of deleted) {
    if (INDEXED_EXTENSIONS.test(deletedPath)) {
      void connection.sendDiagnostics({ uri: pathToUri(deletedPath), diagnostics: [] });
    }
  }
  langLineCache.clear();
  if (rebuild) {
    await rebuildIndex();
    return;
  }
  // Open buffers are indexed from their text as it changes; .mcignore'd files are dropped by updateFiles.
  const closed = Array.from(updated).filter((filePath) => !findOpenDocument(filePath));
  definitionsChanged = (await indexes.updateFiles(closed)) || definitionsChanged;
  for (const filePath of closed) {
    if (projectDiagnostics.isScanned(scanKey(filePath))) await publishProjectDiagnostics(filePath);
  }
  documents.all().forEach(scheduleValidation);
  if (definitionsChanged) scheduleDependentsRefresh();
}

documents.onDidChangeContent(async (event) => {
  const filePath = uriToPath(event.document.uri);
  if (isProjectConfigFile(filePath)) {
    scheduleConfigRebuild();
  } else if (INDEXED_EXTENSIONS.test(filePath)) {
    await indexReady;
    if (await indexes.updateFile(filePath, event.document.getText())) scheduleDependentsRefresh(event.document.uri);
  }
  if (documents.get(event.document.uri) === event.document) scheduleValidation(event.document);
});

documents.onDidClose(async (event) => {
  const filePath = uriToPath(event.document.uri);
  const pending = pendingValidation.get(event.document.uri);
  if (pending) {
    clearTimeout(pending);
    pendingValidation.delete(event.document.uri);
  }
  // A closed buffer may have been discarded, so the index must reflect the file on disk again.
  if (isProjectConfigFile(filePath)) {
    scheduleConfigRebuild();
  } else if (INDEXED_EXTENSIONS.test(filePath)) {
    await indexReady;
    langLineCache.delete(filePath);
    // No text: the index takes its generation before reading, so a newer watcher update can't be overwritten.
    const definitionsChanged = await indexes.updateFile(filePath);
    documents.all().forEach(scheduleValidation);
    if (definitionsChanged) scheduleDependentsRefresh();
  }
  // Problems found by "Diagnose project" stay listed after the file is closed; others go with the editor.
  const key = scanKey(filePath);
  if (projectDiagnostics.isScanned(key)) {
    await publishProjectDiagnostics(filePath);
  } else {
    projectDiagnostics.invalidate(key);
    void connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
  }
});

connection.onCompletion(async (params): Promise<CompletionItem[]> => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  await indexReady;
  return service
    .getCompletions(uriToPath(document.uri), document.getText(), params.position, document.languageId)
    .map((item) => ({
      label: item.label,
      kind: COMPLETION_KIND_MAP[item.kind] ?? LspCompletionItemKind.Text,
      detail: item.detail,
      documentation: item.documentation ? { kind: MarkupKind.Markdown, value: item.documentation } : undefined,
      insertText: item.replaceRange ? undefined : item.insertText,
      textEdit: item.replaceRange ? { range: item.replaceRange, newText: item.insertText ?? item.label } : undefined,
      insertTextFormat: item.isSnippet ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
      sortText: item.sortText,
      filterText: item.filterText,
      deprecated: item.deprecated,
    }));
});

connection.onHover(async (params) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return null;
  await indexReady;
  const hover = service.getHover(uriToPath(document.uri), document.getText(), params.position, document.languageId);
  if (!hover) return null;
  const value = hover.sections
    .map((s) => (s.isCode ? "```" + (s.language ?? "") + "\n" + s.markdown + "\n```" : s.markdown))
    .join("\n\n");
  return { contents: { kind: MarkupKind.Markdown, value } };
});

connection.onDefinition(async (params): Promise<Location[]> => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  await indexReady;
  return service
    .getDefinition(uriToPath(document.uri), document.getText(), params.position, document.languageId)
    .map((loc) => ({
      uri: pathToUri(loc.path),
      range: { start: { line: loc.line, character: loc.character }, end: { line: loc.line, character: loc.character } },
    }));
});

connection.onReferences(async (params): Promise<Location[]> => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  await indexReady;
  const symbol = service.getSymbolAt(uriToPath(document.uri), document.getText(), params.position, document.languageId);
  if (!symbol) return [];
  return (await service.findReferences(symbol, params.context.includeDeclaration)).map((r) => ({
    uri: pathToUri(r.path),
    range: r.range,
  }));
});

connection.onPrepareRename(async (params) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return null;
  await indexReady;
  const symbol = service.prepareRename(
    uriToPath(document.uri),
    document.getText(),
    params.position,
    document.languageId
  );
  if (!symbol) throw new ResponseError(ErrorCodes.InvalidRequest, "Only workspace definitions can be renamed.");
  return { range: symbol.range, placeholder: symbol.name };
});

connection.onRenameRequest(async (params): Promise<WorkspaceEdit | null> => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return null;
  await indexReady;
  const symbol = service.prepareRename(
    uriToPath(document.uri),
    document.getText(),
    params.position,
    document.languageId
  );
  if (!symbol) return null;
  // The edits are computed from open buffers and saved files over several awaits. If a buffer that was open changes
  // or closes meanwhile, the ranges may not match its text any more, so refuse rather than return a mixed result.
  // (A buffer opened meanwhile was read from disk; the client refuses the edit if that buffer has unsaved changes.)
  const versions = new Map(documents.all().map((d) => [d.uri, d.version]));
  const result = await service.getRenameEdits(symbol, params.newName, supportsFileRename);
  if (typeof result === "string") throw new ResponseError(ErrorCodes.InvalidRequest, result);
  if (Array.from(versions).some(([uri, version]) => documents.get(uri)?.version !== version)) {
    throw new ResponseError(ErrorCodes.InvalidRequest, "Files changed while the rename was being prepared. Try again.");
  }
  if (!supportsDocumentChanges) {
    const changes: { [uri: string]: TextEdit[] } = {};
    result.changes.forEach((c) => (changes[findOpenDocument(c.path)?.uri ?? pathToUri(c.path)] = c.edits));
    return { changes };
  }
  // Edits to an open buffer carry the version they were computed from, so an editor that checks versions refuses
  // them if the buffer changes first (vscode-languageclient drops them; the extension's client checks itself).
  // A moved file's edits address its new path, which has no open buffer yet.
  return {
    documentChanges: getOrderedWorkspaceEdit(result).map((op) => {
      if (op.kind === "rename") return RenameFile.create(pathToUri(op.oldPath), pathToUri(op.newPath));
      const document = findOpenDocument(op.path);
      return TextDocumentEdit.create(
        document ? { uri: document.uri, version: document.version } : { uri: pathToUri(op.path), version: null },
        op.edits
      );
    }),
  };
});

const SYMBOL_KIND: { [kind in ReferenceKind]: SymbolKind } = {
  function: SymbolKind.Function,
  entity: SymbolKind.Class,
  item: SymbolKind.Object,
  block: SymbolKind.Struct,
  tag: SymbolKind.Key,
  objective: SymbolKind.Variable,
  langKey: SymbolKind.String,
};

connection.onDocumentSymbol(async (params): Promise<DocumentSymbol[]> => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  return service.getDocumentSymbols(uriToPath(document.uri), document.getText(), document.languageId).map((s) => ({
    name: s.name,
    detail: s.detail,
    kind: SYMBOL_KIND[s.kind],
    range: s.range,
    selectionRange: s.selectionRange,
  }));
});

connection.onWorkspaceSymbol(async (params): Promise<SymbolInformation[]> => {
  await indexReady;
  return service.getWorkspaceSymbols(params.query).map((s) => ({
    name: s.name,
    kind: SYMBOL_KIND[s.kind],
    location: { uri: pathToUri(s.path), range: s.range },
    containerName: s.containerName,
  }));
});

connection.onSignatureHelp(async (params): Promise<SignatureHelp | null> => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return null;
  return service.getSignatureHelp(uriToPath(document.uri), document.getText(), params.position, document.languageId);
});

connection.onDocumentFormatting(async (params): Promise<TextEdit[]> => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  return service.getFormattingEdits(uriToPath(document.uri), document.getText(), document.languageId);
});

connection.onCodeAction(async (params): Promise<CodeAction[]> => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  await indexReady;
  // Only our own diagnostics get fixes; JSON-language and other extensions' diagnostics also arrive here.
  const lspDiagnostics = params.context.diagnostics.filter((d) => isLanguageServiceDiagnostic(d.source, d.code));
  const diagnostics: IDiagnostic[] = lspDiagnostics.map((d) => ({
    startLine: d.range.start.line + 1,
    startColumn: d.range.start.character + 1,
    endLine: d.range.end.line + 1,
    endColumn: d.range.end.character + 1,
    message: d.message,
    severity: d.severity ?? 1,
    code: String(d.code),
    source: d.source ?? "",
  }));
  const only = params.context.only;

  return service
    .getCodeActions(uriToPath(document.uri), document.getText(), diagnostics, document.languageId, only)
    .filter((a) => !only || only.some((kind) => a.kind.startsWith(kind)))
    .map((action) => ({
      title: action.title,
      kind: action.kind === "source.fixAll" ? CodeActionKind.SourceFixAll : CodeActionKind.QuickFix,
      isPreferred: action.isPreferred,
      diagnostics: lspDiagnostics.filter((d) => action.diagnosticCodes?.includes(String(d.code))),
      edit: action.edits ? { changes: { [document.uri]: action.edits } } : undefined,
      command: action.command,
    }));
});

let projectScans: Promise<unknown> = Promise.resolve();

/** "Check Entire Project for Problems": diagnoses every pack file and keeps the results listed while files are closed. */
async function diagnoseProject(): Promise<{ files: number; problems: number; interrupted: boolean }> {
  await indexReady;
  let problemCount = 0;
  const scanned = new Set<string>();
  // Removing a workspace folder clears what this scan published under it (see forgetWhere), and the scan stops
  // rather than publish more for a folder that's gone.
  const rootsGeneration = workspaceRootsGeneration;
  scan: for (const root of workspaceRoots) {
    for (const filePath of await nodeFileSystem.listFiles(root)) {
      if (rootsGeneration !== workspaceRootsGeneration) break scan;
      const normalized = normalizePath(filePath);
      if (!isProjectScanFile(indexes.indexFor(normalized), normalized)) continue;
      const key = scanKey(normalized);
      if (scanned.has(key)) continue;
      // A token taken before the read is dropped if the file is deleted or closed and cleared meanwhile.
      const generation = projectDiagnostics.beginPublish(key);
      const diskText = findOpenDocument(normalized) ? undefined : await nodeFileSystem.readFile(normalized);
      if (!projectDiagnostics.isCurrent(key, generation) || rootsGeneration !== workspaceRootsGeneration) continue;
      const open = findOpenDocument(normalized);
      const text = open?.getText() ?? diskText;
      if (text === undefined) continue;
      const diagnostics = service.getDiagnostics(normalized, text, open?.languageId);
      // An open file's Problems go to the editor's URI, so they replace its own rather than add a second entry.
      const uri = open?.uri ?? pathToUri(normalized);
      const previousUri = scanUris.get(key);
      if (previousUri && previousUri !== uri) void connection.sendDiagnostics({ uri: previousUri, diagnostics: [] });
      scanUris.set(key, uri);
      scanned.add(key);
      problemCount += diagnostics.length;
      void connection.sendDiagnostics({ uri, diagnostics: diagnostics.map(toLspDiagnostic) });
    }
  }
  const recorded = Array.from(scanned).filter((key) => projectDiagnostics.hasToken(key));
  // A scan stopped by a folder change didn't reach every file, so it adds to the last results instead of
  // replacing them; clearing files it never read would hide their problems.
  const interrupted = rootsGeneration !== workspaceRootsGeneration;
  const stale = interrupted
    ? projectDiagnostics.addScanned(recorded)
    : projectDiagnostics.recordScan(recorded, (key) => findOpenDocument(scanPath(key)) !== undefined);
  for (const key of stale) clearScanResult(key);
  return { files: recorded.length, problems: problemCount, interrupted };
}

connection.onExecuteCommand(async (params) => {
  if (params.command === "mctools.server.reindex") {
    await rebuildIndex();
    return { packs: indexes.all().reduce((sum, i) => sum + i.packs.length, 0) };
  }
  if (params.command === "mctools.server.diagnoseProject") {
    // One scan at a time: a scan that finished first must not have its results replaced by an older one.
    const scan = projectScans.then(diagnoseProject);
    projectScans = scan.then(
      () => undefined,
      () => undefined
    );
    return scan;
  }
  if (params.command === "mctools.server.getMissingLangEntries") {
    await indexReady;
    const language = typeof params.arguments?.[0] === "string" ? (params.arguments[0] as string) : undefined;
    // Each workspace folder is its own project, so each gets the entries its own packs need.
    const changes: IGeneratedFileChange[] = [];
    const errors: string[] = [];
    let added = 0;
    for (const index of indexes.all().filter((i) => i.packs.length > 0)) {
      const result = await getMissingLangEntryChanges(index, language);
      changes.push(...result.changes);
      added += result.added;
      if (result.error) errors.push(result.error);
    }
    return { changes, added, error: errors.length > 0 ? errors.join(" ") : undefined };
  }
  if (params.command === "mctools.server.getCheatSheet") {
    await indexReady;
    const projects = indexes.all().filter((i) => i.packs.length > 0);
    if (projects.length <= 1) return buildProjectCheatSheet(projects[0] ?? indexes.indexFor());
    return projects.map((i) => `<!-- ${i.roots[0]} -->\n\n${buildProjectCheatSheet(i)}`).join("\n\n---\n\n");
  }
  if (params.command === "mctools.server.lookupReference") {
    const [query, kind] = (params.arguments ?? []) as [string, string | undefined];
    const safeKind = BEDROCK_REFERENCE_KINDS.includes(kind as BedrockReferenceKind)
      ? (kind as BedrockReferenceKind)
      : "auto";
    return lookupBedrockReference(getBedrockKnowledge(), String(query ?? ""), safeKind);
  }
  if (params.command === "mctools.server.getSearchedFiles") {
    // Which of these documents a rename started in the origin document reads: files that the origin's index (the
    // one reference collection uses) searches. Without an origin, each file's own index decides.
    await indexReady;
    const uris = Array.isArray(params.arguments?.[0]) ? (params.arguments![0] as unknown[]) : [];
    const origin = params.arguments?.[1];
    const originPath = typeof origin === "string" && origin.startsWith("file:") ? uriToPath(origin) : undefined;
    return uris
      .filter((uri): uri is string => typeof uri === "string" && uri.startsWith("file:"))
      .filter((uri) => {
        const filePath = uriToPath(uri);
        const index = indexes.indexFor(originPath ?? filePath);
        return index.hasFile(filePath) && !index.isExcluded(filePath);
      });
  }
  if (params.command === "mctools.server.getKnowledgeInfo") {
    const knowledge = getBedrockKnowledge();
    return { channel: knowledge.channel, gameVersion: knowledge.gameVersion, source: knowledge.source };
  }
  return undefined;
});

documents.listen(connection);
connection.listen();
