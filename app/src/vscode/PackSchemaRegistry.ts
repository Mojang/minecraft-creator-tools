// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Associates the bundled Bedrock JSON schemas with packs found through their manifest.json, wherever
 * they are: a pack opened as the workspace root, or a pack folder whose name the static
 * contributes.jsonValidation patterns don't recognize (see app/tools/vscJsonValidation.js).
 *
 * VS Code's JSON language features (1.131 and later) read schema associations from the registry files
 * extensions list under contributes.jsonValidationRegistry, and reread one when a file watcher reports
 * it changed. The build points that contribution at REGISTRY_URI, which this module serves from memory
 * through a read-only file system provider, so nothing is written to the user's settings or workspace.
 * The registry lists no schemas until a Bedrock manifest is found, so other workspaces get no Bedrock
 * schemas from it. Older VS Code versions ignore the contribution and use only the static patterns.
 *
 * Both the desktop (extension.ts) and browser (webextension.ts) entry points register it, so this module
 * must stay webworker-safe: no Node modules, only vscode.workspace.fs, findFiles, and vscode.Uri helpers.
 */

import * as vscode from "vscode";
import Log from "../core/Log";
import { MANIFEST_GLOB } from "./BedrockClientActivation";
import { DiscoveredPackSet } from "./DiscoveredPackSet";
import { buildPackSchemaRegistry, getBedrockPackType, IPackSchemaAssociation } from "./PackSchemaAssociations";

export const REGISTRY_SCHEME = "mctools-schemas";
export const REGISTRY_URI = vscode.Uri.from({ scheme: REGISTRY_SCHEME, path: "/registry.json" });

export function registerPackSchemaRegistry(context: vscode.ExtensionContext): void {
  const registry = new PackSchemaRegistryProvider();
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(REGISTRY_SCHEME, registry, { isReadonly: true }),
    registry
  );

  let associations: IPackSchemaAssociation[] | undefined;
  const packSet = new DiscoveredPackSet((key) => !!vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(key)));
  const publish = () => {
    if (!associations) return;
    const content = buildPackSchemaRegistry([...packSet.packs.values()], associations, (url) =>
      vscode.Uri.joinPath(context.extensionUri, url).toString()
    );
    registry.update(JSON.stringify(content));
  };

  const readManifest = (uri: vscode.Uri) =>
    packSet.read(uri.toString(), async () => {
      const packType = getBedrockPackType(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
      return packType ? { folderPath: vscode.Uri.joinPath(uri, "..").path, packType } : undefined;
    });

  const discover = async () => {
    packSet.reset();
    try {
      associations ??= JSON.parse(
        new TextDecoder().decode(
          await vscode.workspace.fs.readFile(vscode.Uri.joinPath(context.extensionUri, "packSchemaAssociations.json"))
        )
      ) as IPackSchemaAssociation[];
      // No result cap: a cap would make findFiles return an arbitrary subset, and packs left out would silently
      // lose their schema associations.
      const manifests = await vscode.workspace.findFiles(MANIFEST_GLOB, "**/node_modules/**");
      for (const manifest of manifests) {
        await readManifest(manifest);
      }
    } catch (e) {
      Log.debug("Could not find Bedrock packs for JSON schema associations: " + e);
    }
    publish();
  };

  const watcher = vscode.workspace.createFileSystemWatcher(MANIFEST_GLOB);
  const onManifest = async (uri: vscode.Uri) => {
    if (uri.path.includes("/node_modules/")) return;
    if (await readManifest(uri)) publish();
  };
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate((uri) => void onManifest(uri)),
    watcher.onDidChange((uri) => void onManifest(uri)),
    watcher.onDidDelete((uri) => {
      if (packSet.delete(uri.toString())) publish();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void discover())
  );

  void discover();
}

/** Serves the registry file from memory and reports each update to the JSON language features' watcher. */
class PackSchemaRegistryProvider implements vscode.FileSystemProvider, vscode.Disposable {
  private content = new TextEncoder().encode(JSON.stringify({ schemas: [] }));
  private mtime = Date.now();
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;

  update(json: string) {
    this.content = new TextEncoder().encode(json);
    this.mtime = Date.now();
    this.changes.fire([{ type: vscode.FileChangeType.Changed, uri: REGISTRY_URI }]);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    if (uri.path === "/") {
      return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
    }
    this.assertRegistry(uri);
    return { type: vscode.FileType.File, ctime: 0, mtime: this.mtime, size: this.content.byteLength };
  }

  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    if (uri.path !== "/") throw vscode.FileSystemError.FileNotADirectory(uri);
    return [["registry.json", vscode.FileType.File]];
  }

  readFile(uri: vscode.Uri): Uint8Array {
    this.assertRegistry(uri);
    return this.content;
  }

  createDirectory(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  writeFile(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  delete(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  rename(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  dispose() {
    this.changes.dispose();
  }

  private assertRegistry(uri: vscode.Uri) {
    if (uri.path !== REGISTRY_URI.path) throw vscode.FileSystemError.FileNotFound(uri);
  }
}
