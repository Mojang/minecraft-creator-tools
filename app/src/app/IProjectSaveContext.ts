// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Passed by a caller of Project.save() to the project's save participants (see Project.addSaveParticipant), so a
 * participant can tell what kind of save it's part of.
 */
export default interface IProjectSaveContext {
  /**
   * This save is the user's own save command (the host's Save All, the error overlay's Save), so participants commit
   * form fields' typed input first (see dataformux/FieldEditCommits.ts). Saves made inside other operations (export,
   * deploy, adding items) leave it unset, so input typed while they run isn't pulled into them. ProjectEditor.save()
   * commits on its own, before its first await, and leaves it unset too.
   */
  commitStagedEdits?: boolean;
}
