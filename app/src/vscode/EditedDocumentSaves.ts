// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * A document a command edits, keyed by URI string, with whether it had unsaved changes before the edit and the
 * version its edit was computed from.
 */
export interface IEditedDocument {
  uri: string;
  wasDirty: boolean;
  version: number;
}

/**
 * The first edited document that changed, or closed, since its edit was computed; currentVersion returns undefined for
 * a closed document. Applying the edit to it would insert at an old position or replace newer text, so the command
 * should stop and be run again.
 */
export function findChangedDocument(
  documents: IEditedDocument[],
  currentVersion: (uri: string) => number | undefined
): string | undefined {
  return documents.find((document) => currentVersion(document.uri) !== document.version)?.uri;
}

/**
 * Decides which edited documents to save: the ones that were clean before the edit, so the change reaches disk,
 * while documents that already had unsaved changes stay unsaved so the user's own edits aren't saved for them.
 * A URI listed more than once is planned once, using its first state.
 */
export function planEditedDocumentSaves(documents: IEditedDocument[]): { save: string[]; leaveUnsaved: string[] } {
  const seen = new Set<string>();
  const save: string[] = [];
  const leaveUnsaved: string[] = [];

  for (const document of documents) {
    if (seen.has(document.uri)) continue;
    seen.add(document.uri);
    (document.wasDirty ? leaveUnsaved : save).push(document.uri);
  }

  return { save, leaveUnsaved };
}
