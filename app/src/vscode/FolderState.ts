// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import Log from "../core/Log";

/**
 * The steps that set up the storage and project for one workspace folder. Each step that subscribes to events or
 * registers state returns the function that undoes it, so a failed setup can be torn down completely.
 */
export interface IFolderStateSteps<S, P extends { dispose(): void }> {
  /** Creates the storage and its file system watcher; the returned function stops and releases them. */
  createStorage(): [S, () => void];
  /** Registers the storage's event subscriptions and lookups; the returned function removes them. */
  registerStorage(storage: S): () => void;
  /** Creates the project over the storage, or undefined when no project can be created. */
  createProject(storage: S): P | undefined;
  /** Subscribes to the project's item events; the returned function unsubscribes. */
  watchProject(project: P): () => void;
  inferProject(project: P): Promise<void>;
}

export interface IFolderState<S, P> {
  storage: S;
  project: P | undefined;
  /** Undoes every step, newest first. */
  dispose(): void;
}

/**
 * Runs the folder setup steps. If any step fails, everything set up so far is undone (newest first: project
 * item listeners, the project, storage registrations, then the storage and its watcher) before the error is
 * rethrown, so a retry starts from a clean slate and the failed project and folder tree aren't retained by
 * leftover event subscriptions.
 */
export async function createFolderState<S, P extends { dispose(): void }>(
  steps: IFolderStateSteps<S, P>
): Promise<IFolderState<S, P>> {
  const cleanups: (() => void)[] = [];

  const dispose = () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()!;
      try {
        cleanup();
      } catch (error) {
        Log.debug(`Failed to release folder state: ${error}`);
      }
    }
  };

  try {
    const [storage, releaseStorage] = steps.createStorage();
    cleanups.push(releaseStorage);
    cleanups.push(steps.registerStorage(storage));

    const project = steps.createProject(storage);

    if (project) {
      cleanups.push(() => project.dispose());
      cleanups.push(steps.watchProject(project));
      await steps.inferProject(project);
    }

    return { storage, project, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
