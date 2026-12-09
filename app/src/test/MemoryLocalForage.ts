// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * An in-memory localForage driver for tests of BrowserStorage, which stores to IndexedDB in a
 * browser. Its keys outlive any one BrowserStorage, so a test "reloads the page" by opening a new
 * BrowserStorage with the same name.
 *
 * Tests can make writes fail or simulate the page closing part-way through, and can hold a read
 * or write until they release it, to run other storage calls while it's in progress.
 */

import localforage from "localforage";
import BrowserStorage from "../storage/BrowserStorage";

const DRIVER_NAME = "mctoolsTestMemoryDriver";

export const storedKeys = new Map<string, unknown>();

interface IFaults {
  /** Number of writes (sets and removes) allowed before the page "closes". */
  writesBeforeClose?: number;
  /** Writes so far since the faults were set. */
  writes: number;
  isClosed: boolean;
  /** Holds a write until the test releases it. */
  holdWrite?: IHold;
  /** Holds a read, after it has read the value, until the test releases it. */
  holdRead?: IHold;
  /** Fails the next write to a key it accepts, without closing the page. */
  failWrite?: (key: string) => boolean;
}

interface IHold {
  matches: (key: string) => boolean;
  reached: () => void;
  release: Promise<void>;
}

let faults: IFaults = { writes: 0, isClosed: false };
let reads = 0;
let installed: Promise<void> | undefined;

async function write(key: string, apply: () => void) {
  const hold = faults.holdWrite;

  if (hold && hold.matches(key)) {
    faults.holdWrite = undefined;
    hold.reached();
    await hold.release;
  }

  if (faults.isClosed) {
    throw new Error("The page closed.");
  }

  if (faults.failWrite?.(key)) {
    faults.failWrite = undefined;
    throw new Error("The write failed.");
  }

  if (faults.writesBeforeClose !== undefined && faults.writes >= faults.writesBeforeClose) {
    faults.isClosed = true;
    throw new Error("The page closed.");
  }

  faults.writes++;
  apply();
}

const memoryDriver: LocalForageDriver = {
  _driver: DRIVER_NAME,
  _support: true,
  async _initStorage() {},
  async getItem<T>(key: string): Promise<T | null> {
    if (faults.isClosed) {
      throw new Error("The page closed.");
    }

    reads++;
    const value = storedKeys.has(key) ? (storedKeys.get(key) as T) : null;
    const hold = faults.holdRead;

    if (hold && hold.matches(key)) {
      faults.holdRead = undefined;
      hold.reached();
      await hold.release;
    }

    return value;
  },
  async setItem<T>(key: string, value: T): Promise<T> {
    await write(key, () => storedKeys.set(key, value));

    return value;
  },
  async removeItem(key: string) {
    await write(key, () => storedKeys.delete(key));
  },
  async clear() {
    storedKeys.clear();
  },
  async length() {
    return storedKeys.size;
  },
  async key(index: number) {
    return Array.from(storedKeys.keys())[index];
  },
  async keys() {
    return Array.from(storedKeys.keys());
  },
  async iterate() {
    return undefined as any;
  },
};

let wasConfigured: boolean | undefined;

/**
 * Points localForage at the in-memory driver, with no keys and no faults. Call
 * releaseMemoryLocalForage when the tests are done. Another test may have switched localForage to
 * its own driver since, so this switches back each time.
 */
export async function useMemoryLocalForage() {
  if (wasConfigured === undefined) {
    wasConfigured = BrowserStorage.isConfigured;
  }

  // BrowserStorage would otherwise configure localForage for IndexedDB, which Node doesn't have.
  BrowserStorage.isConfigured = true;

  if (!installed) {
    installed = (async () => {
      // localForage picks a default driver when it loads; let that attempt settle first, or its
      // failure overwrites the driver set here.
      await localforage.ready().catch(() => undefined);
      await localforage.defineDriver(memoryDriver);
      await localforage.setDriver(DRIVER_NAME);
    })();
  }

  await installed;
  await localforage.setDriver(DRIVER_NAME);

  storedKeys.clear();
  faults = { writes: 0, isClosed: false };
  reads = 0;
}

export function releaseMemoryLocalForage() {
  storedKeys.clear();
  faults = { writes: 0, isClosed: false };

  if (wasConfigured !== undefined) {
    BrowserStorage.isConfigured = wasConfigured;
    wasConfigured = undefined;
  }
}

/** Makes the page "close" after `count` more writes: that write and every later call fail. */
export function closePageAfterWrites(count: number) {
  faults = { writes: 0, isClosed: false, writesBeforeClose: count };
}

/** Clears faults, as reopening the page would. Stored keys are kept. */
export function reopenPage() {
  faults = { writes: 0, isClosed: false };
}

/** Fails the next write to a key that `matches` accepts; later writes succeed. */
export function failNextWrite(matches: (key: string) => boolean) {
  faults.failWrite = matches;
}

/** Writes (sets and removes) since the faults were last set or cleared. */
export function writesSoFar() {
  return faults.writes;
}

/** Reads since the driver was last set up by useMemoryLocalForage. */
export function readsSoFar() {
  return reads;
}

function hold(kind: "holdRead" | "holdWrite", matches: (key: string) => boolean): Promise<() => void> {
  return new Promise((resolveReached) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));

    faults[kind] = { matches, reached: () => resolveReached(release), release: released };
  });
}

/**
 * Holds the next write to a key that `matches` accepts. Resolves once that write starts, with a
 * function that lets it continue.
 */
export function holdNextWrite(matches: (key: string) => boolean): Promise<() => void> {
  return hold("holdWrite", matches);
}

/**
 * Holds the next read of a key that `matches` accepts, after it has read the stored value, so the
 * reader gets that value late. Resolves once the read starts, with a function that lets it finish.
 */
export function holdNextRead(matches: (key: string) => boolean): Promise<() => void> {
  return hold("holdRead", matches);
}
