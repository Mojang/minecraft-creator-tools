// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Owns the state set up for each workspace folder (see createFolderState), keyed by the folder's URI, so a
 * removed folder or deactivation releases its watcher, subscriptions, registrations, and project. A folder
 * released while its setup is still running is disposed as soon as that setup finishes, so a removed folder
 * can't be re-registered by a late setup. This module doesn't import "vscode" so it can be unit tested.
 *
 * The registry also owns the in-flight setup per key (see ensure), so callers join the current setup instead of
 * reading provisional lookups a setup publishes before it's committed. Releasing a key drops its in-flight setup,
 * so a folder re-added while a cancelled setup is still running gets a fresh setup rather than the cancelled one.
 * A setup's teardown should only remove lookups that still point at its own objects, because a newer setup for
 * the same key may already have replaced them.
 */
export default class FolderStateRegistry<T extends { dispose(): void }> {
  private _states = new Map<string, T>();
  private _pending = new Map<string, { promise?: Promise<T> }>();

  /** Returns the committed state for key, or joins the setup in progress, or starts one with setUp. */
  ensure(key: string, setUp: () => Promise<T>): Promise<T> {
    const state = this._states.get(key);
    if (state) {
      return Promise.resolve(state);
    }
    const pending = this._pending.get(key)?.promise;
    return pending ?? this.add(key, setUp);
  }

  /**
   * Runs setUp for key and keeps the state it returns. Rejects with setUp's error, or (after disposing the new
   * state) when key is released or set up again before setUp finishes.
   */
  add(key: string, setUp: () => Promise<T>): Promise<T> {
    const claim: { promise?: Promise<T> } = {};
    this._pending.set(key, claim);
    claim.promise = this._commit(key, claim, setUp);
    return claim.promise;
  }

  private async _commit(key: string, claim: object, setUp: () => Promise<T>): Promise<T> {
    let state: T;
    try {
      state = await setUp();
    } catch (error) {
      if (this._pending.get(key) === claim) {
        this._pending.delete(key);
      }
      throw error;
    }

    if (this._pending.get(key) !== claim) {
      state.dispose();
      throw new Error(`Workspace folder ${key} was removed before its setup finished.`);
    }

    this._pending.delete(key);
    this._states.get(key)?.dispose();
    this._states.set(key, state);
    return state;
  }

  get(key: string): T | undefined {
    return this._states.get(key);
  }

  /** Disposes the state for key (or cancels its pending setup). Returns false when there was no state to dispose. */
  release(key: string): boolean {
    this._pending.delete(key);
    const state = this._states.get(key);
    if (!state) {
      return false;
    }
    this._states.delete(key);
    state.dispose();
    return true;
  }

  releaseAll() {
    for (const key of [...this._pending.keys(), ...this._states.keys()]) {
      this.release(key);
    }
  }
}
