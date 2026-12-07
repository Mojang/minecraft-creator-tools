// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * A first-come, first-served async lock with shared and exclusive holders. Any number of
 * shared holders run together; an exclusive holder runs alone. A waiting exclusive request
 * holds back shared requests that arrive after it, so it can't be starved.
 *
 * Neither kind is reentrant: code holding the lock must not ask for it again (directly or
 * through a method that takes it), or it waits on itself.
 */
export default class AsyncReadWriteLock {
  #sharedHolders = 0;
  #exclusiveHeld = false;
  #waiting: { exclusive: boolean; grant: () => void }[] = [];

  async runShared<T>(work: () => Promise<T>): Promise<T> {
    await this.#acquire(false);

    try {
      return await work();
    } finally {
      this.#release(false);
    }
  }

  async runExclusive<T>(work: () => Promise<T>): Promise<T> {
    await this.#acquire(true);

    try {
      return await work();
    } finally {
      this.#release(true);
    }
  }

  #canGrant(exclusive: boolean) {
    return exclusive ? !this.#exclusiveHeld && this.#sharedHolders === 0 : !this.#exclusiveHeld;
  }

  #take(exclusive: boolean) {
    if (exclusive) {
      this.#exclusiveHeld = true;
    } else {
      this.#sharedHolders++;
    }
  }

  #acquire(exclusive: boolean): Promise<void> {
    if (this.#waiting.length === 0 && this.#canGrant(exclusive)) {
      this.#take(exclusive);

      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.#waiting.push({ exclusive, grant: resolve });
    });
  }

  #release(exclusive: boolean) {
    if (exclusive) {
      this.#exclusiveHeld = false;
    } else {
      this.#sharedHolders--;
    }

    while (this.#waiting.length > 0 && this.#canGrant(this.#waiting[0].exclusive)) {
      const next = this.#waiting.shift()!;

      this.#take(next.exclusive);
      next.grant();
    }
  }
}
