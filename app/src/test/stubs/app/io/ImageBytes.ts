// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Builds minimal image files for tests: enough for format and dimension sniffing, not for decoding pixels. */

function chunk(type: string, data: number[]) {
  const length = [24, 16, 8, 0].map((shift) => (data.length >>> shift) & 0xff);
  return [...length, ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0];
}

const u32 = (n: number) => [24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff);

/** A header-only PNG. colorType defaults to 6 (RGBA). */
export function makePng(width: number, height: number, options: { colorType?: number; trns?: boolean } = {}) {
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [...u32(width), ...u32(height), 8, options.colorType ?? 6, 0, 0, 0]),
    ...(options.trns ? chunk("tRNS", [0, 0]) : []),
    ...chunk("IDAT", []),
    ...chunk("IEND", []),
  ]);
}

/** A header-only baseline JPEG with a JFIF segment before the frame header. */
export function makeJpeg(width: number, height: number, components = 3) {
  const jfif = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0, 0, 1, 0, 1, 0, 0];
  const sofLength = 8 + components * 3;
  const sof = [0xff, 0xc0, 0, sofLength, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, components];
  for (let i = 0; i < components; i++) {
    sof.push(i + 1, 0x11, 0);
  }

  return new Uint8Array([0xff, 0xd8, ...jfif, ...sof, 0xff, 0xd9]);
}

/**
 * The JPEG with metadata segments (empty APP1, as EXIF and XMP use) of the largest size inserted after
 * SOI, so its frame header comes after about 64 KB per segment of metadata.
 */
export function withMetadataSegments(jpeg: Uint8Array, segments: number) {
  const segment = new Uint8Array(65537);
  segment.set([0xff, 0xe1, 0xff, 0xff]);

  const padded = new Uint8Array(jpeg.length + segments * segment.length);
  padded.set(jpeg.subarray(0, 2));
  for (let i = 0; i < segments; i++) {
    padded.set(segment, 2 + i * segment.length);
  }
  padded.set(jpeg.subarray(2), 2 + segments * segment.length);

  return padded;
}
