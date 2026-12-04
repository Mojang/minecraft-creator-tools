// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Classifies a Bedrock pack from its manifest's module types. Shared by the language server's workspace
 * index and the VS Code extension's schema associations so both agree on which folders are behavior or
 * resource packs. "data", "script", and the legacy "javascript" module make a behavior pack.
 */

export type ManifestPackType = "behavior" | "resource" | "skin" | "world_template" | "unknown";

const BEHAVIOR_MODULE_TYPES = ["data", "script", "javascript"];

export function getManifestModuleTypes(manifest: any): string[] {
  return Array.isArray(manifest?.modules) ? manifest.modules.map((module: any) => module?.type) : [];
}

export function getManifestPackType(manifest: any): ManifestPackType {
  const types = getManifestModuleTypes(manifest);
  if (types.some((type) => BEHAVIOR_MODULE_TYPES.includes(type))) return "behavior";
  if (types.includes("resources")) return "resource";
  if (types.includes("skin_pack")) return "skin";
  if (types.includes("world_template")) return "world_template";
  return "unknown";
}
