// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Decides when the Bedrock language client should start. The language server indexes every workspace
 * root when it starts, so it only starts once the workspace shows signs of Minecraft content: a Bedrock
 * document opens, a pack manifest or project file is found, or a command needs the server.
 */

import { parsePackManifest } from "./PackSchemaAssociations";

/** Our language IDs plus the ones registered by the Blockception extension, so either can be active. */
export const BEDROCK_LANGUAGE_IDS = [
  "mcfunction",
  "minecraft-lang",
  "molang",
  "minecraft-project",
  "bc-mcfunction",
  "bc-minecraft-language",
  "bc-minecraft-molang",
  "bc-minecraft-project",
];

/** Files that only exist in Minecraft projects, as a findFiles glob. */
export const PROJECT_MARKER_GLOB = "{**/.mcattributes,**/.mcdefinitions,**/.mcproject/**}";

export const MANIFEST_GLOB = "**/manifest.json";

export type DocumentStartDecision = "start" | "checkPack" | "ignore";

/**
 * "start" for Bedrock documents, "checkPack" for JSON that only matters inside a pack (the caller looks
 * for a Bedrock manifest above it), and "ignore" for everything else.
 */
export function getDocumentStartDecision(languageId: string, fileName: string): DocumentStartDecision {
  if (BEDROCK_LANGUAGE_IDS.includes(languageId)) {
    return "start";
  }

  const baseName = fileName.split(/[\\/]/).pop()?.toLowerCase() ?? "";

  if (baseName === ".mcattributes" || baseName === ".mcdefinitions" || baseName.endsWith(".mcfunction")) {
    return "start";
  }

  if (languageId === "json" || languageId === "jsonc") {
    return "checkPack";
  }

  return "ignore";
}

/** True for a Bedrock pack manifest (format_version plus header.uuid), not a web app or browser extension manifest. */
export function isBedrockManifest(text: string): boolean {
  const manifest = parsePackManifest(text);

  return (
    manifest !== undefined &&
    (typeof manifest.format_version === "number" || typeof manifest.format_version === "string") &&
    typeof manifest.header === "object" &&
    manifest.header !== null &&
    typeof manifest.header.uuid === "string"
  );
}

/**
 * The folders to check for a pack manifest, from the document's folder upward, stopping at the workspace root
 * and after maxDepth folders. Paths are vscode.Uri paths ("/" separated).
 */
export function getManifestSearchFolders(documentPath: string, rootPath: string, maxDepth: number): string[] {
  const root = rootPath.replace(/\/$/, "");
  const folders: string[] = [];
  let folder = documentPath.substring(0, documentPath.lastIndexOf("/"));

  while (folders.length < maxDepth && (folder === root || folder.startsWith(root + "/"))) {
    folders.push(folder);
    if (folder === root) break;
    folder = folder.substring(0, folder.lastIndexOf("/"));
  }

  return folders;
}
