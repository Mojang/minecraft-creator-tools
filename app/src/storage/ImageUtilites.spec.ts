// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { makeJpeg, makePng, withMetadataSegments } from "../test/stubs/app/io/ImageBytes";
import { IImageHeader, ImageHeaderCollector, readImageHeader } from "./ImageUtilites";

describe("readImageHeader", () => {
  const cases: { name: string; bytes: Uint8Array; expected: IImageHeader }[] = [
    {
      name: "PNG",
      bytes: makePng(256, 128),
      expected: { format: "png", width: 256, height: 128, isGrayscale: false },
    },
    {
      name: "grayscale PNG",
      bytes: makePng(800, 450, { colorType: 0 }),
      expected: { format: "png", width: 800, height: 450, isGrayscale: true },
    },
    {
      name: "gray PNG with transparency",
      bytes: makePng(800, 450, { colorType: 0, trns: true }),
      expected: { format: "png", width: 800, height: 450, isGrayscale: false },
    },
    {
      name: "JPEG",
      bytes: makeJpeg(800, 450),
      expected: { format: "jpeg", width: 800, height: 450, isGrayscale: false },
    },
    {
      name: "one-component JPEG",
      bytes: makeJpeg(1920, 1080, 1),
      expected: { format: "jpeg", width: 1920, height: 1080, isGrayscale: true },
    },
    {
      name: "gray PNG cut off before its image data, so transparency is unknown",
      bytes: makePng(800, 450, { colorType: 0 }).subarray(0, 33),
      expected: { format: "png", width: 800, height: 450, isGrayscale: undefined },
    },
    { name: "PNG cut off inside its IHDR chunk", bytes: makePng(64, 64).subarray(0, 26), expected: { format: "png" } },
    {
      name: "JPEG whose frame header is missing its component descriptors",
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 8, 8, 0, 10, 0, 10, 3, 0xff, 0xd9]),
      expected: { format: "jpeg" },
    },
    { name: "GIF", bytes: new TextEncoder().encode("GIF89a"), expected: { format: "gif" } },
    { name: "text", bytes: new TextEncoder().encode("{}"), expected: { format: "unknown" } },
  ];

  for (const c of cases) {
    it(`reads a ${c.name}`, () => {
      expect(readImageHeader(c.bytes)).to.deep.equal(c.expected);
    });
  }
});

describe("ImageHeaderCollector", () => {
  const headerBytes = 4 * 1024 * 1024;

  it("finds a JPEG's frame header after more metadata than a fixed prefix holds, keeping only the header", () => {
    const jpeg = withMetadataSegments(makeJpeg(800, 450), 70);
    expect(readImageHeader(jpeg.subarray(0, headerBytes))).to.deep.equal({ format: "jpeg" });

    const collector = new ImageHeaderCollector(headerBytes);
    let done = false;
    for (let offset = 0; offset < jpeg.length && !done; offset += 16384) {
      done = collector.push(jpeg.subarray(offset, offset + 16384));
    }

    expect(done).to.equal(true);
    expect(readImageHeader(collector.bytes())).to.deep.equal({
      format: "jpeg",
      width: 800,
      height: 450,
      isGrayscale: false,
    });
    expect(collector.bytes().length).to.be.below(64);
  });

  it("still reports a JPEG that ends or breaks off before its frame header", () => {
    const soi = [0xff, 0xd8];
    const cases = [
      [...soi, 0xff],
      [...soi, 0xff, 0xe1, 0x00, 0x01],
      [...soi, 0xff, 0xda, 0x00, 0x08],
    ];

    for (const bytes of cases) {
      const collector = new ImageHeaderCollector(headerBytes);
      collector.push(Uint8Array.from(bytes));
      expect(readImageHeader(collector.bytes())).to.deep.equal({ format: "jpeg" });
    }
  });

  it("keeps the first bytes of other formats", () => {
    const collector = new ImageHeaderCollector(40);
    collector.push(makePng(256, 128).subarray(0, 2));
    collector.push(makePng(256, 128).subarray(2));

    expect(collector.bytes()).to.deep.equal(makePng(256, 128).subarray(0, 40));
  });
});
