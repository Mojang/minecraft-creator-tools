// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Lets form fields that hold typed input until it's committed (dataformux/Range.tsx) commit it at the moment the user
 * starts a command, so a command started from the keyboard, without moving focus out of the field, still includes
 * what it shows. Commits never happen in the awaits or nested saves of a command that leaves the field in place, so
 * input typed while such a command runs is left for a later one. The commit points are:
 *   - blur and unmount of the field (a click on a command blurs it first);
 *   - ProjectEditor's F3 and F5 shortcuts, before they start an export or deploy, and save() (Ctrl+S), before its
 *     first await;
 *   - just before ProjectEditor persists the active editor to replace it (selecting or closing a tab, including
 *     Ctrl+W, or changing mode or reference), even after a command's awaits: the field goes away either way, and its
 *     unmount commit alone would come after that persist and leave the edit out of the file;
 *   - a new variant's OK, before its copy (its dialog then stays modal until the variant is saved, so the editor can't
 *     be edited meanwhile);
 *   - the project save participant, only for a save whose caller asks for it (IProjectSaveContext.commitStagedEdits,
 *     set by the host's Save All). That save waits for commits that finish later, such as a version change being
 *     written into the pack manifests (Project Settings).
 */
import type IProjectSaveContext from "../app/IProjectSaveContext";

const committers = new Set<() => unknown>();

/**
 * Registers a field's commit callback, which can return a promise for a commit that finishes later. Returns a function
 * that unregisters it.
 */
export function registerFieldEditCommitter(commit: () => unknown): () => void {
  committers.add(commit);

  return () => {
    committers.delete(commit);
  };
}

/**
 * Commits what every registered field holds. The commits start right away; the promise resolves once those that finish
 * later have, and never rejects (a field reports its own failures).
 */
export function commitFieldEdits(): Promise<void> {
  const pending: Promise<void>[] = [];

  for (const commit of Array.from(committers)) {
    const result = commit();

    if (result instanceof Promise) {
      pending.push(
        result.then(
          () => undefined,
          () => undefined
        )
      );
    }
  }

  return Promise.all(pending).then(() => undefined);
}

/** Commits for a project save participant: only when the save's caller asked for it (see IProjectSaveContext). */
export async function commitFieldEditsForSave(context: IProjectSaveContext) {
  if (context.commitStagedEdits) {
    await commitFieldEdits();
  }
}
