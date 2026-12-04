// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { DiscoveredPackSet } from "./DiscoveredPackSet";
import { IDiscoveredPack } from "./PackSchemaAssociations";

function deferred() {
  let resolve!: (pack: IDiscoveredPack | undefined) => void;
  const promise = new Promise<IDiscoveredPack | undefined>((r) => (resolve = r));
  return { load: () => promise, resolve };
}

const bp: IDiscoveredPack = { folderPath: "/w/bp", packType: "behavior" };
const rp: IDiscoveredPack = { folderPath: "/w/bp", packType: "resource" };

describe("DiscoveredPackSet", () => {
  it("keeps the newest manifest state when reads finish out of order, after deletes, and across rediscovery", async () => {
    const set = new DiscoveredPackSet(() => true);

    // An older read finishing last doesn't overwrite a newer one.
    const older = deferred();
    const newer = deferred();
    const olderRead = set.read("a", older.load);
    const newerRead = set.read("a", newer.load);
    newer.resolve(rp);
    older.resolve(bp);
    expect(await Promise.all([olderRead, newerRead])).to.deep.equal([false, true]);
    expect(set.packs.get("a")).to.equal(rp);

    // A read still pending when its manifest is deleted, or when rediscovery starts, doesn't bring it back.
    const beforeDelete = deferred();
    const deletedRead = set.read("b", beforeDelete.load);
    set.delete("b");
    beforeDelete.resolve(bp);
    const beforeReset = deferred();
    const resetRead = set.read("c", beforeReset.load);
    set.reset();
    beforeReset.resolve(bp);
    expect(await Promise.all([deletedRead, resetRead])).to.deep.equal([false, false]);
    expect([...set.packs.keys()]).to.deep.equal([]);
  });
});
