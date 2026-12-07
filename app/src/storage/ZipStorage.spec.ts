// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import JSZip from "jszip";
import { StorageErrorStatus } from "./IStorage";
import ZipImportError, { ZipImportErrorCode } from "./ZipImportError";
import ZipStorage from "./ZipStorage";

// JSZip resolves "../" segments when it loads an archive, so these are the unsafe forms that survive
// loading: an absolute path, a backslash traversal and a drive letter.
const unsafeEntryNames = ["/abs/marker-abs.json", "..\\marker-backslash.json", "C:/marker-drive.json"];

async function zipWith(name: string, type: "uint8array" | "base64") {
  const zip = new JSZip();
  zip.file("ok/safe.json", "{}");
  zip.file(name, "{}");

  return zip.generateAsync({ type });
}

describe("ZipStorage entry path validation", () => {
  it("rejects unsafe entry paths without echoing the entry name", async () => {
    for (const name of unsafeEntryNames) {
      const zs = new ZipStorage();
      let caught: unknown;

      try {
        await zs.loadFromUint8Array((await zipWith(name, "uint8array")) as Uint8Array);
      } catch (e) {
        caught = e;
      }

      expect(ZipImportError.is(caught), name).to.equal(true);
      const error = caught as ZipImportError;
      expect(error.code).to.equal(ZipImportErrorCode.invalidPath);
      expect(error.statusCode).to.equal(422);
      expect(error.message).to.contain("unsafe path");
      expect(error.message).not.to.contain("marker");
      expect(zs.errorStatus).to.equal(StorageErrorStatus.unprocessable);
      expect(zs.errorMessage).to.equal(error.message);
    }
  });

  it("rejects unsafe entry paths from base64 before building the folder tree", async () => {
    const zs = new ZipStorage();

    await zs.loadFromBase64((await zipWith("..\\marker-backslash.json", "base64")) as string);

    expect(zs.errorStatus).to.equal(StorageErrorStatus.unprocessable);
    expect(zs.errorMessage).to.contain("unsafe path");
    expect(zs.errorMessage).not.to.contain("marker");
    expect(Object.keys(zs.rootFolder.folders)).to.deep.equal([]);
  });

  it("loads tar's './' root entry from base64, which uploads still reject", async () => {
    const zip = new JSZip();
    zip.file("./ok/safe.json", '{"a":1}');
    const zs = new ZipStorage();

    await zs.loadFromBase64(await zip.generateAsync({ type: "base64" }));

    expect(zs.errorStatus).to.equal(undefined);
    const file = zs.rootFolder.folders["ok"]?.files["safe.json"];
    expect(file, "the loader should build the folder tree").to.not.equal(undefined);
    await file!.loadContent();
    expect(file!.content).to.equal('{"a":1}');

    let uploadError: unknown;

    try {
      await new ZipStorage().loadFromUint8Array(await zip.generateAsync({ type: "uint8array" }));
    } catch (e) {
      uploadError = e;
    }

    expect((uploadError as ZipImportError).code).to.equal(ZipImportErrorCode.invalidPath);
  });
});

describe("ZipFile saving", () => {
  it("reads back what was saved over an entry the archive already had", async () => {
    const zip = new JSZip();
    zip.file("texts/en_US.lang", "tile.demo:a.name=A\n");
    const zs = new ZipStorage();
    await zs.loadFromUint8Array(await zip.generateAsync({ type: "uint8array" }));
    const file = (await zs.rootFolder.getFileFromRelativePath("/texts/en_US.lang"))!;
    await file.loadContent();

    file.setContent("tile.demo:a.name=A\ntile.demo:b.name=B\n");
    await file.saveContent();
    await file.loadContent(true);

    expect(file.content).to.equal("tile.demo:a.name=A\ntile.demo:b.name=B\n");
  });
});
