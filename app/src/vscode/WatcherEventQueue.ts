// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import Log from "../core/Log";

/**
 * Runs file system watcher operations one at a time, in the order the events were delivered.
 *
 * Each watcher event does asynchronous work (lookups, reloads). Run independently, an older operation can finish
 * last: a slow reload can overwrite newer bytes, or an atomic save's delete can resume after its create and remove
 * the replacement. A single chain also orders events on a directory against events on its descendants.
 * After dispose(), operations that haven't started are skipped.
 */
export default class WatcherEventQueue {
  private _tail: Promise<void> = Promise.resolve();
  private _disposed = false;

  /** Queues an operation; the returned promise settles once it has run (or been skipped) and never rejects. */
  enqueue(description: string, operation: () => Promise<void> | void): Promise<void> {
    this._tail = this._tail.then(async () => {
      if (this._disposed) {
        return;
      }

      try {
        await operation();
      } catch (error) {
        Log.debug(`Failed to ${description}: ${error}`);
      }
    });

    return this._tail;
  }

  dispose() {
    this._disposed = true;
  }
}
