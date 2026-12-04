// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import Storage from "../storage/Storage";
import WatcherEventQueue from "./WatcherEventQueue";

const path = "/bp/entities/cow.json";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("WatcherEventQueue", () => {
  it("applies an atomic save's delete before its create even when the delete's lookup is slower", async () => {
    const storage = new Storage();
    (await storage.rootFolder.ensureFileFromRelativePath(path)).setContent("old");
    const queue = new WatcherEventQueue();
    const events: string[] = [];
    const deleteLookup = deferred();

    const deleted = queue.enqueue("delete", async () => {
      await deleteLookup.promise;
      const file = await storage.rootFolder.getFileFromRelativePath(path);
      events.push(`removed ${file?.storageRelativePath}`);
      await file?.deleteThisFile();
    });
    const created = queue.enqueue("create", async () => {
      const file = await storage.rootFolder.ensureFileFromRelativePath(path);
      file.setContent("new");
      events.push(`added ${file.storageRelativePath}`);
    });

    deleteLookup.resolve();
    await Promise.all([deleted, created]);

    const file = storage.rootFolder.getFolderFromRelativePathLocal("/bp/entities")?.files["cow.json"];
    expect(file?.content).to.equal("new");
    expect(events).to.deep.equal([`removed ${path}`, `added ${path}`]);
  });

  it("keeps running after a failed operation and skips pending ones once disposed", async () => {
    const queue = new WatcherEventQueue();
    const ran: string[] = [];
    const gate = deferred();

    void queue.enqueue("fail", () => Promise.reject(new Error("lookup failed")));
    const first = queue.enqueue("first", async () => {
      ran.push("first");
      await gate.promise;
    });
    const pending = queue.enqueue("pending", () => {
      ran.push("pending");
    });

    await new Promise((r) => setTimeout(r, 0));
    queue.dispose();
    gate.resolve();
    await Promise.all([first, pending]);

    expect(ran).to.deep.equal(["first"]);
  });
});
