// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { strict as assert } from "assert";
import { copyPickedFiles, PickedFileReadError, readPickedFiles } from "./PickedFiles";

// Like a file picked on Android: readable for a while, then access is withdrawn.
function pickedFile(name: string, bytes: number[], allowedReads: number) {
  const file = new File([new Uint8Array(bytes)], name, { type: "application/zip" });
  let reads = 0;

  file.arrayBuffer = async () => {
    if (reads++ >= allowedReads) {
      throw new DOMException("The requested file could not be read.", "NotReadableError");
    }

    return new Uint8Array(bytes).buffer;
  };

  return file;
}

describe("PickedFiles", () => {
  it("keeps a picked file readable after the browser withdraws access", async () => {
    const source = pickedFile("pack.mcaddon", [1, 2, 3], 1);

    const [copy] = await copyPickedFiles([source]);

    await assert.rejects(source.arrayBuffer(), { name: "NotReadableError" });
    assert.equal(copy.name, "pack.mcaddon");
    assert.equal(copy.type, "application/zip");
    assert.deepEqual(Array.from(new Uint8Array(await copy.arrayBuffer())), [1, 2, 3]);
  });

  it("names the picked file it couldn't read and keeps the browser's error", async () => {
    const files = [pickedFile("a.mcpack", [1], 1), pickedFile("world.mcworld", [2], 0)];

    await assert.rejects(readPickedFiles(files), (e: unknown) => {
      assert.ok(e instanceof PickedFileReadError);
      assert.equal(e.fileName, "world.mcworld");
      assert.equal((e.readError as DOMException).name, "NotReadableError");
      return true;
    });
  });
});
