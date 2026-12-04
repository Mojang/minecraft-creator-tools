// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import JSZip from "jszip";
import { findDuplicateNames, readCentralDirectoryNames } from "./ZipCentralDirectory";
import ZipStorage from "./ZipStorage";

/**
 * Builds a zip of empty stored entries; unlike JSZip it can repeat a name. With zip64, the
 * end-of-central-directory record defers to ZIP64 end records, as an archive over 4 GB would.
 */
export function buildStoredZip(names: string[], options: { zip64?: boolean } = {}): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const name of names) {
    const nameBytes = encoder.encode(name);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 10, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 10, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }

  const cdSize = centrals.reduce((sum, c) => sum + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, options.zip64 ? 0xffff : names.length, true);
  ev.setUint16(10, options.zip64 ? 0xffff : names.length, true);
  ev.setUint32(12, options.zip64 ? 0xffffffff : cdSize, true);
  ev.setUint32(16, options.zip64 ? 0xffffffff : offset, true);

  const zip64Parts: Uint8Array[] = [];
  if (options.zip64) {
    const record = new Uint8Array(56);
    const rv = new DataView(record.buffer);
    rv.setUint32(0, 0x06064b50, true);
    rv.setBigUint64(4, BigInt(44), true);
    rv.setUint16(12, 45, true);
    rv.setUint16(14, 45, true);
    rv.setBigUint64(24, BigInt(names.length), true);
    rv.setBigUint64(32, BigInt(names.length), true);
    rv.setBigUint64(40, BigInt(cdSize), true);
    rv.setBigUint64(48, BigInt(offset), true);

    const locator = new Uint8Array(20);
    const lv = new DataView(locator.buffer);
    lv.setUint32(0, 0x07064b50, true);
    lv.setBigUint64(8, BigInt(offset + cdSize), true);
    lv.setUint32(16, 1, true);

    zip64Parts.push(record, locator);
  }

  const parts = [...locals, ...centrals, ...zip64Parts, eocd];
  const result = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let pos = 0;

  for (const part of parts) {
    result.set(part, pos);
    pos += part.length;
  }

  return result;
}

describe("ZipCentralDirectory", () => {
  it("reads every central directory name, including repeats", () => {
    const names = readCentralDirectoryNames(buildStoredZip(["Content/a.json", "Store Art/x.jpg", "Content/a.json"]));

    expect(names).to.deep.equal(["Content/a.json", "Store Art/x.jpg", "Content/a.json"]);
    expect(findDuplicateNames(names!)).to.deep.equal(["Content/a.json"]);
  });

  for (const zip64 of [false, true]) {
    it(`reads a${zip64 ? " ZIP64" : ""} zip with bytes prepended to it, as JSZip does`, () => {
      const zip = buildStoredZip(["Content/a.json", "Content/a.json"], { zip64 });
      const withStub = new Uint8Array(16 + zip.length);
      withStub.set(zip, 16);

      expect(readCentralDirectoryNames(withStub)).to.deep.equal(["Content/a.json", "Content/a.json"]);
    });
  }

  it("returns undefined for bytes that aren't a zip", () => {
    expect(readCentralDirectoryNames(new Uint8Array([1, 2, 3, 4]))).to.equal(undefined);
  });
});

describe("ZipStorage entry inventory", () => {
  it("records entries that ZipFolder filters out and duplicates JSZip collapses", async () => {
    const jsz = new JSZip();
    jsz.file("Content/world_template/manifest.json", "{}");
    jsz.file("__MACOSX/._manifest.json", "x");
    jsz.file("Content/notes.docx", "x");

    const storage = new ZipStorage();
    await storage.loadFromUint8Array(await jsz.generateAsync({ type: "uint8array" }));
    const paths = storage.getEntryInventory()!.entries.map((entry) => entry.path);

    expect(paths).to.include.members(["__MACOSX/._manifest.json", "Content/notes.docx"]);

    const dupStorage = new ZipStorage();
    await dupStorage.loadFromUint8Array(buildStoredZip(["Content/a.json", "Content/a.json"]));

    expect(dupStorage.getEntryInventory()!.duplicatePaths).to.deep.equal(["Content/a.json"]);
  });

  it("lists only the current archive's uploaded entries, not folders the loader adds", async () => {
    const storage = new ZipStorage();
    await storage.loadFromUint8Array(buildStoredZip(["Content/world_template/resource_packs/rp/manifest.json"]));

    expect(storage.getEntryInventory()!.entries.map((e) => e.path)).to.deep.equal([
      "Content/world_template/resource_packs/rp/manifest.json",
    ]);

    // JSZip merges a second archive into the same map; the inventory describes only the new one.
    await storage.loadFromUint8Array(buildStoredZip(["Store Art/thumbnail.jpg"]));
    expect(storage.getEntryInventory()!.entries.map((e) => e.path)).to.deep.equal(["Store Art/thumbnail.jpg"]);
  });

  it("lists entries by the names the zip stores, not JSZip's resolved keys", async () => {
    const storage = new ZipStorage();
    await storage.loadFromUint8Array(
      buildStoredZip(["Content/skin_pack/skins.json", "notes/../Content/skin_pack/x.json"])
    );
    const inventory = storage.getEntryInventory()!;

    expect(inventory.entries.map((e) => e.path)).to.deep.equal([
      "Content/skin_pack/skins.json",
      "notes/../Content/skin_pack/x.json",
    ]);
    expect(inventory.unreadablePaths).to.deep.equal(["notes/../Content/skin_pack/x.json"]);
  });

  it("stops inflating an entry at the byte budget, and reads nothing after dispose", async () => {
    const jsz = new JSZip();
    jsz.file("big.json", new Uint8Array(1024 * 1024), { compression: "DEFLATE" });

    const storage = new ZipStorage();
    await storage.loadFromUint8Array(await jsz.generateAsync({ type: "uint8array" }));

    expect(await storage.readEntryBytes("big.json", 1024)).to.equal(undefined);
    expect((await storage.readEntryBytes("big.json", 2 * 1024 * 1024))!.length).to.equal(1024 * 1024);

    let scanned = 0;
    expect(await storage.scanEntryBytes("big.json", (chunk) => (scanned += chunk.length) < 0, 1024)).to.equal(true);
    expect(scanned).to.equal(1024);

    storage.dispose();
    expect(await storage.scanEntryBytes("big.json", () => true, 1024)).to.equal(false);
    expect(storage.getEntryInventory()).to.equal(undefined);
  });

  it("still rejects a damaged entry when the reader stops early", async () => {
    const jsz = new JSZip();
    jsz.file("thumb.jpg", new Uint8Array(4096), { compression: "STORE" });
    const zip = await jsz.generateAsync({ type: "uint8array" });

    // Overstate the uncompressed size in the central directory, so the entry is short.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const central = zip.findIndex((_, i) => i + 4 <= zip.length && view.getUint32(i, true) === 0x02014b50);
    view.setUint32(central + 24, 4097, true);

    const storage = new ZipStorage();
    await storage.loadFromUint8Array(zip);
    expect(await storage.scanEntryBytes("thumb.jpg", () => true, 1024 * 1024)).to.equal(false);
  });
});
