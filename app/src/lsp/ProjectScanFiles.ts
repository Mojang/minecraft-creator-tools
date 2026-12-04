// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Chooses which files a whole-project diagnostics scan reads. Only files inside a discovered pack (plus the
 * root project config files) are Bedrock content; a workspace that also holds an unrelated app can have
 * thousands of other JSON or script files, and reading and publishing empty diagnostics for them is wasted work.
 */

import { getDocumentLanguage } from "./BedrockLanguageService";
import { normalizePath, WorkspaceIndex } from "./WorkspaceIndex";

/** Whether a project scan should diagnose the file; decided from its path alone, before it is read. */
export function isProjectScanFile(index: WorkspaceIndex, path: string): boolean {
  const normalized = normalizePath(path);
  const language = getDocumentLanguage(normalized);
  if (language === "other" || index.isExcluded(normalized)) return false;
  return language === "project" || index.getPackForFile(normalized) !== undefined;
}
