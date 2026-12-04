// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * McDiagnosticProvider - Shows MCTools validation results in VS Code's Problems panel.
 *
 * Validation runs over the whole project (ProjectInfoSet), which can take minutes on
 * large add-ons, so it never runs on the edit path:
 * - Results come from the project's indevInfoSet through the shared ValidationCache,
 *   which runs one validation at a time per project and reuses finished results.
 *   @minecraft /validate and the validateProject LM tool share the same cache.
 * - Opening a Minecraft JSON file publishes cached results for it, or starts a
 *   background run and publishes when it finishes.
 * - ExtensionManager calls scheduleRefresh(folder) when a workspace folder's storage
 *   reports a changed file that can affect validation (see affectsValidation), and when
 *   that folder's project finishes adding or removing items after files
 *   are created or deleted (Project re-infers those on a delay, so the raw storage
 *   event would be too early). Saves reach the storage through its file
 *   watcher; unsaved edits aren't validated because the project reads from disk.
 * - Only the changed folder is refreshed, only when it has open Minecraft files, and
 *   only open files get diagnostics.
 * - The resource-scoped "mctools.diagnostics.enable" setting turns this automatic reporting
 *   off: those files get no diagnostics, and a folder with no enabled files isn't validated.
 *   The setting is checked again after validation finishes, so a run already in progress
 *   can't refill Problems, and turning it back on republishes. Validation the user asks for
 *   (@minecraft /validate, the validateProject tool) doesn't depend on it.
 * - Each diagnostic carries McDiagnosticData for McCodeActionProvider.
 *
 * @see ValidationCache for run sharing and staleness
 * @see McCodeActionProvider for the corresponding quick-fix provider
 */

import * as vscode from "vscode";
import Project from "../../app/Project";
import ProjectInfoItem from "../../info/ProjectInfoItem";
import { InfoItemType } from "../../info/IInfoItemData";
import Log from "../../core/Log";
import InfoGeneratorTopicUtilities from "../../info/InfoGeneratorTopicUtilities";
import ValidationCache, { isItemForFile } from "../ValidationCache";
import { getFolderCaseSensitivity } from "../FolderCaseSensitivity";

/**
 * Data attached to each diagnostic for use by CodeActionProvider
 */
export interface McDiagnosticData {
  generatorId: string;
  generatorIndex: number;
  projectItemPath?: string;
  updaterId?: string;
  updaterIndex?: number;
  fixData?: any;
}

const REFRESH_DELAY_MS = 1000;
const NEVER = new Promise<void>(() => {});
const DIAGNOSTICS_ENABLE_SETTING = "mctools.diagnostics.enable";

function isDiagnosticsEnabled(uri: vscode.Uri): boolean {
  return vscode.workspace.getConfiguration("mctools", uri).get<boolean>("diagnostics.enable", true);
}

export default class McDiagnosticProvider implements vscode.Disposable {
  private diagnosticCollection: vscode.DiagnosticCollection;
  private disposables: vscode.Disposable[] = [];
  private projectProvider: (uri: vscode.Uri) => Promise<Project | undefined>;
  private validationCache: ValidationCache;
  private refreshing = new Set<string>();
  private refreshAgain = new Set<string>();
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingFolders = new Set<string>();
  private pendingAllFolders = false;

  constructor(projectProvider: (uri: vscode.Uri) => Promise<Project | undefined>, validationCache: ValidationCache) {
    this.projectProvider = projectProvider;
    this.validationCache = validationCache;
    this.diagnosticCollection = vscode.languages.createDiagnosticCollection("mctools");
    this.disposables.push(this.diagnosticCollection);

    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
        if (folder && this.isMinecraftFile(doc) && isDiagnosticsEnabled(doc.uri)) {
          void this.refreshFolder(folder);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.diagnosticCollection.delete(doc.uri);
      }),
      vscode.workspace.onDidChangeConfiguration((event) => this.onConfigurationChanged(event))
    );

    this.refreshOpenFolders();
  }

  /**
   * Revalidates (debounced) the given workspace folder, identified by its URI string, if it has open Minecraft
   * files. Without a folder, every folder with open Minecraft files is refreshed.
   */
  public scheduleRefresh(folderUri?: string): void {
    if (folderUri === undefined) {
      this.pendingAllFolders = true;
    } else {
      this.pendingFolders.add(folderUri);
    }

    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      const only = this.pendingAllFolders ? undefined : this.pendingFolders;
      this.pendingAllFolders = false;
      this.pendingFolders = new Set<string>();
      this.refreshOpenFolders(only);
    }, REFRESH_DELAY_MS);
  }

  /** Clears files where "mctools.diagnostics.enable" was turned off, and republishes where it was turned on. */
  private onConfigurationChanged(event: vscode.ConfigurationChangeEvent): void {
    const disabled: vscode.Uri[] = [];
    this.diagnosticCollection.forEach((uri) => {
      if (event.affectsConfiguration(DIAGNOSTICS_ENABLE_SETTING, uri) && !isDiagnosticsEnabled(uri)) {
        disabled.push(uri);
      }
    });
    disabled.forEach((uri) => this.diagnosticCollection.delete(uri));

    const enabledFolders = new Map<string, vscode.WorkspaceFolder>();
    for (const doc of this.getOpenMinecraftDocuments()) {
      const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
      if (folder && event.affectsConfiguration(DIAGNOSTICS_ENABLE_SETTING, doc.uri) && isDiagnosticsEnabled(doc.uri)) {
        enabledFolders.set(folder.uri.toString(), folder);
      }
    }
    for (const folder of enabledFolders.values()) {
      void this.refreshFolder(folder);
    }
  }

  /**
   * Check if a document is a Minecraft-related file
   */
  private isMinecraftFile(document: vscode.TextDocument): boolean {
    if (document.languageId !== "json") {
      return false;
    }

    const relativePath = vscode.workspace.asRelativePath(document.uri);
    return (
      relativePath.includes("behavior_pack") ||
      relativePath.includes("resource_pack") ||
      relativePath.includes("/BP/") ||
      relativePath.includes("/RP/") ||
      relativePath.includes("\\BP\\") ||
      relativePath.includes("\\RP\\") ||
      relativePath.includes("/entities/") ||
      relativePath.includes("/entity/") ||
      relativePath.includes("\\entities\\") ||
      relativePath.includes("\\entity\\") ||
      relativePath.includes("/blocks/") ||
      relativePath.includes("\\blocks\\") ||
      relativePath.includes("/items/") ||
      relativePath.includes("\\items\\") ||
      relativePath.includes("manifest.json")
    );
  }

  private getOpenMinecraftDocuments(folder?: vscode.WorkspaceFolder): vscode.TextDocument[] {
    return vscode.workspace.textDocuments.filter(
      (doc) =>
        this.isMinecraftFile(doc) &&
        (!folder || vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString() === folder.uri.toString())
    );
  }

  private refreshOpenFolders(only?: Set<string>): void {
    const folders = new Map<string, vscode.WorkspaceFolder>();

    for (const doc of this.getOpenMinecraftDocuments()) {
      const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
      if (folder && (!only || only.has(folder.uri.toString()))) {
        folders.set(folder.uri.toString(), folder);
      }
    }

    for (const folder of folders.values()) {
      void this.refreshFolder(folder);
    }
  }

  /**
   * Waits for current validation results for a folder's project and publishes them
   * for its open Minecraft files. A request that arrives mid-run reruns afterwards,
   * which revalidates if content changed and otherwise just republishes.
   */
  private async refreshFolder(folder: vscode.WorkspaceFolder): Promise<void> {
    const key = folder.uri.toString();

    if (this.refreshing.has(key)) {
      this.refreshAgain.add(key);
      return;
    }

    if (!this.getOpenMinecraftDocuments(folder).some((doc) => isDiagnosticsEnabled(doc.uri))) {
      return;
    }

    this.refreshing.add(key);

    try {
      const project = await this.projectProvider(folder.uri);
      if (!project) {
        return;
      }

      const infoSet = project.indevInfoSet;
      // "cancelled" means the project was released while it validated (its folder was removed); don't publish it.
      if ((await this.validationCache.waitForResults(infoSet, undefined, NEVER)) !== "ready") {
        return;
      }
      const caseSensitive = await getFolderCaseSensitivity(folder.uri);

      for (const doc of this.getOpenMinecraftDocuments(folder)) {
        if (!isDiagnosticsEnabled(doc.uri)) {
          continue;
        }

        const relativePath = vscode.workspace.asRelativePath(doc.uri, false);
        const diagnostics: vscode.Diagnostic[] = [];

        for (const item of infoSet.items) {
          if (isItemForFile(item, relativePath, caseSensitive)) {
            const diagnostic = await this.createDiagnostic(doc, item);
            if (diagnostic) {
              diagnostics.push(diagnostic);
            }
          }
        }

        // Creating diagnostics awaits, so check again; the setting may have been turned off meanwhile.
        if (isDiagnosticsEnabled(doc.uri)) {
          this.diagnosticCollection.set(doc.uri, diagnostics);
        }
      }
    } catch (error) {
      Log.debug(`Validation error for ${folder.name}: ${error}`);
    } finally {
      this.refreshing.delete(key);

      if (this.refreshAgain.delete(key)) {
        void this.refreshFolder(folder);
      }
    }
  }
  /**
   * Convert a ProjectInfoItem to a VS Code Diagnostic
   */
  private async createDiagnostic(
    document: vscode.TextDocument,
    item: ProjectInfoItem
  ): Promise<vscode.Diagnostic | undefined> {
    // Map MCTools severity to VS Code severity
    let severity: vscode.DiagnosticSeverity;
    switch (item.itemType) {
      case InfoItemType.error:
      case InfoItemType.testCompleteFail:
        severity = vscode.DiagnosticSeverity.Error;
        break;
      case InfoItemType.warning:
        severity = vscode.DiagnosticSeverity.Warning;
        break;
      case InfoItemType.recommendation:
        severity = vscode.DiagnosticSeverity.Information;
        break;
      case InfoItemType.info:
        severity = vscode.DiagnosticSeverity.Hint;
        break;
      default:
        // Skip internal/aggregation items
        return undefined;
    }

    // Try to find the range in the document
    const range = await this.findRangeForItem(document, item);

    const message = item.message || `${item.generatorId}: Issue ${item.generatorIndex}`;

    const diagnostic = new vscode.Diagnostic(range, message, severity);
    diagnostic.source = "MCTools";
    diagnostic.code = `${item.generatorId}.${item.generatorIndex}`;

    // Attach data for CodeActionProvider
    const data: McDiagnosticData = {
      generatorId: item.generatorId,
      generatorIndex: item.generatorIndex,
      projectItemPath: item.projectItemPath ?? undefined,
    };

    // Check if this item has an associated updater
    if (item.dataObject && (item.dataObject as any).updaterId) {
      data.updaterId = (item.dataObject as any).updaterId;
      data.updaterIndex = (item.dataObject as any).updaterIndex;
    }

    // Store the data for CodeActionProvider to access
    (diagnostic as any).mcToolsData = data;

    return diagnostic;
  }

  /**
   * Try to find the source location for an info item.
   *
   * Uses suggestedLineToken from form.json files when available, falling back
   * to heuristics based on generator ID.
   */
  private async findRangeForItem(document: vscode.TextDocument, item: ProjectInfoItem): Promise<vscode.Range> {
    const text = document.getText();

    // Try to find specific content from the item
    if (item.content) {
      const index = text.indexOf(item.content);
      if (index >= 0) {
        const start = document.positionAt(index);
        const end = document.positionAt(index + item.content.length);
        return new vscode.Range(start, end);
      }
    }

    // Try to get suggestedLineToken from form.json topic data
    if (item.generatorId) {
      try {
        const topicData = await InfoGeneratorTopicUtilities.getTopicData(item.generatorId, item.generatorIndex);
        if (topicData?.suggestedLineToken) {
          const token = topicData.suggestedLineToken;
          const escapedToken = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

          // If suggestedLineShouldHaveData is true and we have data, look for both token and data on same line
          if (topicData.suggestedLineShouldHaveData && item.data) {
            const dataStr = String(item.data);
            const escapedData = dataStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            // Build pattern: token ... data on same line (no newlines between)
            const combinedPattern = new RegExp(
              `"${escapedToken}"[^\\n]*${escapedData}|${escapedData}[^\\n]*"${escapedToken}"`,
              "i"
            );
            const combinedMatch = text.match(combinedPattern);
            if (combinedMatch && combinedMatch.index !== undefined) {
              const start = document.positionAt(combinedMatch.index);
              const end = document.positionAt(combinedMatch.index + combinedMatch[0].length);
              return new vscode.Range(start, end);
            }
          }

          // Build a pattern that matches the token as a JSON property
          const tokenPattern = new RegExp(`"${escapedToken}"\\s*:\\s*[^,}\\]]+`, "i");
          const match = text.match(tokenPattern);
          if (match && match.index !== undefined) {
            const start = document.positionAt(match.index);
            const end = document.positionAt(match.index + match[0].length);
            return new vscode.Range(start, end);
          }
          // Also try simple string search if pattern doesn't match
          const simpleIndex = text.indexOf(`"${token}"`);
          if (simpleIndex >= 0) {
            const lineEndIndex = text.indexOf("\n", simpleIndex);
            const end = lineEndIndex > simpleIndex ? lineEndIndex : simpleIndex + token.length + 2;
            const start = document.positionAt(simpleIndex);
            const endPos = document.positionAt(end);
            return new vscode.Range(start, endPos);
          }
        }
      } catch {
        // Ignore errors loading topic data
      }
    }

    // Fallback: Try to find format_version for format version issues
    if (item.generatorId === "FORMATVER" || item.generatorId?.includes("FORMAT")) {
      const versionPattern = /"format_version"\s*:\s*"[^"]+"/i;
      const match = text.match(versionPattern);
      if (match && match.index !== undefined) {
        const start = document.positionAt(match.index);
        const end = document.positionAt(match.index + match[0].length);
        return new vscode.Range(start, end);
      }
    }

    // Fallback: Try to find identifier for entity/block/item issues
    if (item.generatorId === "ENTITYTYPE" || item.generatorId === "BLOCKTYPE" || item.generatorId === "ITEMTYPE") {
      const identifierPattern = /"identifier"\s*:\s*"[^"]+"/;
      const match = text.match(identifierPattern);
      if (match && match.index !== undefined) {
        const start = document.positionAt(match.index);
        const end = document.positionAt(match.index + match[0].length);
        return new vscode.Range(start, end);
      }
    }

    // Default to first line if we can't find a specific location
    return new vscode.Range(0, 0, 0, 0);
  }

  public dispose(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }

    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }
}
