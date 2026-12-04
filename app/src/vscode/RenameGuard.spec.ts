// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { findStaleDocument, guardRename, IRenameDocumentState, unsavedUnsyncedDocuments } from "./RenameGuard";

const doc = (uri: string, version = 1, changes: Partial<IRenameDocumentState> = {}): IRenameDocumentState => ({
  uri,
  version,
  isDirty: false,
  synced: uri.endsWith(".mcfunction"),
  searchable: true,
  ...changes,
});

describe("RenameGuard", () => {
  it("lists unsaved documents the server would read from disk, for the server to check", () => {
    const documents = [
      doc("a.mcfunction", 2, { isDirty: true }),
      doc("main.js", 2, { isDirty: true }),
      doc("outside.js", 2, { isDirty: true, searchable: false }),
      doc("saved.js"),
    ];
    expect(unsavedUnsyncedDocuments(documents)).to.deep.equal(["main.js"]);
  });

  it("finds targets and synced documents that changed, closed, opened, or gained unsaved changes", () => {
    const before = [doc("a.mcfunction"), doc("main.js"), doc("notes.json", 1, { synced: true, searchable: false })];
    const unchanged = [...before, doc("b.mcfunction")];

    expect(findStaleDocument(before, unchanged, ["a.mcfunction", "main.js"])).to.equal(undefined);
    expect(findStaleDocument(before, [doc("a.mcfunction"), doc("main.js")], [])).to.equal(undefined);
    expect(findStaleDocument(before, [doc("a.mcfunction", 2), doc("main.js")], [])).to.equal("a.mcfunction");
    expect(findStaleDocument(before, [doc("main.js")], [])).to.equal("a.mcfunction");
    // A target the server read from disk, edited during the request so it no longer even names the symbol.
    expect(
      findStaleDocument(before, [doc("a.mcfunction"), doc("main.js", 1, { isDirty: true })], ["main.js"])
    ).to.equal("main.js");
    // Opened, edited, and saved during the request: clean now, but the server may have read it before the edit.
    expect(findStaleDocument(before, [...before, doc("c.js", 3)], ["c.js"])).to.equal("c.js");
  });

  it("checks the documents again after the last wait, so an edit during the server's check is refused", async () => {
    let documents = [doc("a.mcfunction"), doc("unrelated.js")];
    let releaseCheck: () => void = () => {};
    let checking: () => void = () => {};
    const checkStarted = new Promise<void>((resolve) => (checking = resolve));
    const rename = guardRename({
      snapshot: () => documents,
      async searched(uris) {
        if (uris.length > 0) {
          checking();
          await new Promise<void>((resolve) => (releaseCheck = resolve));
        }
        return undefined;
      },
      rename: async () => {
        // The script gains unsaved changes while the server computes the edits, so it's checked afterwards.
        documents = [doc("a.mcfunction"), doc("unrelated.js", 2, { isDirty: true })];
        return "edit";
      },
      targets: () => ["a.mcfunction"],
      allowed: async () => true,
    });
    await checkStarted;
    documents = [doc("a.mcfunction", 2), doc("unrelated.js", 2, { isDirty: true })];
    releaseCheck();
    expect(await rename).to.deep.equal({ refused: "changed", uri: "a.mcfunction" });
  });

  it("asks about every unsaved document again once the edits are back, since the index may have changed", async () => {
    const documents = [doc("a.mcfunction"), doc("late.js", 2, { isDirty: true })];
    // The script isn't indexed when the rename starts, and is by the time the edits come back.
    const answers = [undefined, "late.js"];
    const result = await guardRename({
      snapshot: () => documents,
      searched: async (uris) => (uris.length > 0 ? answers.shift() : undefined),
      rename: async () => "edit",
      targets: () => ["a.mcfunction"],
      allowed: async () => true,
    });
    expect(result).to.deep.equal({ refused: "unsaved", uri: "late.js" });
  });
});
