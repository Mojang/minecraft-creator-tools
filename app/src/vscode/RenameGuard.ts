// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Decides whether a rename's edits can still be applied, from snapshots of the open documents taken when the rename
 * is requested and when its edits come back. The language server reads synced buffers (Bedrock languages and JSON)
 * from the editor, but other indexed files, such as pack scripts, from disk. Edits computed from text the editor
 * no longer has would land in the wrong place. Free of VS Code imports so it can be unit tested; the client asks
 * the server which of the unsaved documents it actually searches.
 */

export interface IRenameDocumentState {
  uri: string;
  version: number;
  isDirty: boolean;
  /** Whether the client syncs this document's text to the server. */
  synced: boolean;
  /** Whether the server might search it: an indexed kind of file inside a workspace folder. */
  searchable: boolean;
}

/** Documents the server would read from disk although they have unsaved changes; the server says which it searches. */
export function unsavedUnsyncedDocuments(documents: IRenameDocumentState[]): string[] {
  return documents.filter((d) => d.searchable && !d.synced && d.isDirty).map((d) => d.uri);
}

/**
 * The first document whose edits would be stale: a target, or a synced document the server may have read, that
 * changed or closed since the rename was requested; a target that wasn't open then, whose text the server may have
 * read before an edit; or a target the server read from disk that now has unsaved changes.
 */
export function findStaleDocument(
  before: IRenameDocumentState[],
  after: IRenameDocumentState[],
  targets: string[]
): string | undefined {
  const now = new Map(after.map((d) => [d.uri, d]));
  const targetSet = new Set(targets);
  for (const document of before) {
    if (!targetSet.has(document.uri) && !(document.synced && document.searchable)) continue;
    if (now.get(document.uri)?.version !== document.version) return document.uri;
  }
  const wasOpen = new Set(before.map((d) => d.uri));
  return targets.find((target) => {
    const document = now.get(target);
    return !!document && (!wasOpen.has(target) || (!document.synced && document.isDirty));
  });
}

/** What guardRename needs from the editor and the language server. */
export interface IRenameGuardHost<TEdit> {
  /** The open documents as they are now. */
  snapshot(): IRenameDocumentState[];
  /** The first of these documents that the server searches (or the first of them if it can't say). */
  searched(uris: string[]): Promise<string | undefined>;
  /** Asks the server for the rename's edits. */
  rename(): Promise<TEdit | null | undefined>;
  /** The documents the edits change. */
  targets(edit: TEdit): string[];
  /** Whether the edits may be applied at all; reports its own refusal. */
  allowed(edit: TEdit): Promise<boolean>;
}

export type RenameGuardResult<TEdit> =
  | { edit: TEdit | null | undefined }
  | { refused: "unsaved" | "changed"; uri: string };

/**
 * Requests a rename and returns its edits only if they still match the documents. Every step that waits lets the
 * user keep editing, and the server's index can change too (a script can become indexed), so after the edits come
 * back every unsaved document is asked about again, and the final check uses a snapshot taken after the last wait:
 * an unsaved document the server wasn't asked about by then is refused rather than assumed to be outside the search.
 */
export async function guardRename<TEdit>(host: IRenameGuardHost<TEdit>): Promise<RenameGuardResult<TEdit>> {
  const before = host.snapshot();
  const searched = await host.searched(unsavedUnsyncedDocuments(before));
  if (searched) return { refused: "unsaved", uri: searched };

  const edit = await host.rename();
  if (!edit) return { edit };
  const targets = host.targets(edit);
  if (!(await host.allowed(edit))) return { edit: undefined };

  const unsaved = unsavedUnsyncedDocuments(host.snapshot());
  const searchedAfter = await host.searched(unsaved);
  if (searchedAfter) return { refused: "unsaved", uri: searchedAfter };

  const final = host.snapshot();
  const vetted = new Set(unsaved);
  const stale =
    findStaleDocument(before, final, targets) ?? unsavedUnsyncedDocuments(final).find((uri) => !vetted.has(uri));
  return stale ? { refused: "changed", uri: stale } : { edit };
}
