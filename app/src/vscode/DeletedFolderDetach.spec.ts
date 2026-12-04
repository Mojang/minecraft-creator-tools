// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import Storage from "../storage/Storage";
import { detachDeletedFolder } from "./DeletedFolderDetach";

describe("detachDeletedFolder", () => {
  it("reports every loaded descendant once and detaches only the deleted folder", async () => {
    const storage = new Storage();
    const root = storage.rootFolder;
    await root.ensureFileFromRelativePath("/bp/entities/cow.json");
    await root.ensureFileFromRelativePath("/bp/entities/nested/pig.json");
    await root.ensureFileFromRelativePath("/bp/manifest.json");
    await root.ensureFileFromRelativePath("/bp/items/stick.json");

    const removed: string[] = [];
    const deleted = root.getFolderFromRelativePathLocal("/bp/entities")!;

    detachDeletedFolder(deleted, (path) => removed.push(path));

    expect(removed.sort()).to.deep.equal(["/bp/entities/cow.json", "/bp/entities/nested/pig.json"]);
    expect(root.getFolderFromRelativePathLocal("/bp/entities")).to.equal(undefined);
    expect(root.getFolderFromRelativePathLocal("/bp/items")).to.not.equal(undefined);
    expect(root.getFolderFromRelativePathLocal("/bp")!.files["manifest.json"]).to.not.equal(undefined);
  });
});
