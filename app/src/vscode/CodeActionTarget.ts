// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Picks the project folder a project-wide code action (adding to .mcdefinitions or .mcattributes) edits.
 * The server passes the diagnostic's document path as the first command argument; the target is the
 * workspace folder that contains that document. It never falls back to the active editor's folder or the
 * first workspace folder, because a Problems-panel action can run while another root's editor has focus.
 */

/** Whether a code action argument is a URI string (`file:///...`) rather than a file path (`C:/...`, `/home/...`). */
export function isUriString(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]+:\/\//.test(value);
}

/**
 * Returns the folder that contains `documentPath`, using `getFolderFor` (which wraps
 * `workspace.getWorkspaceFolder`), or undefined when the argument is missing or the document is outside
 * every workspace folder.
 */
export function getCodeActionProjectRoot<TFolder>(
  documentPath: unknown,
  getFolderFor: (documentPath: string) => TFolder | undefined
): TFolder | undefined {
  if (typeof documentPath !== "string" || documentPath.length === 0) return undefined;
  return getFolderFor(documentPath);
}
