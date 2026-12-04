// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Reads entry names straight from a zip's central directory.
 *
 * JSZip stores entries in an object keyed by name, so when an archive contains the same name
 * twice only one survives. Extracting such an archive on Windows/.NET fails, so packaging
 * validation needs the full list. This reader only walks the end-of-central-directory record
 * (including ZIP64) and the central directory file headers; it doesn't decompress anything.
 * Like JSZip, it takes the last end-of-central-directory signature and allows bytes prepended to
 * the archive (such as a self-extractor stub). Names are decoded as UTF-8, JSZip's default; the
 * Info-ZIP Unicode Path extra field isn't read. Names are returned exactly as stored. It never
 * throws: a damaged archive returns undefined.
 */

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CDFH_SIGNATURE = 0x02014b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;

export function readCentralDirectoryNames(data: Uint8Array): string[] | undefined {
  try {
    return readNames(data);
  } catch {
    return undefined;
  }
}

/** Names that occur more than once, each reported once. Backslashes count as '/'. */
export function findDuplicateNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const name of names.map((n) => n.replace(/\\/g, "/"))) {
    if (seen.has(name)) {
      duplicates.add(name);
    } else {
      seen.add(name);
    }
  }

  return Array.from(duplicates);
}

function readNames(data: Uint8Array): string[] | undefined {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const eocd = findEocd(view);

  if (eocd < 0) {
    return undefined;
  }

  let entryCount = view.getUint16(eocd + 10, true);
  let cdSize = view.getUint32(eocd + 12, true);
  let cdOffset = view.getUint32(eocd + 16, true);
  // Where the central directory should end: at the ZIP64 record when there is one, else here.
  let cdEnd = eocd;

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locator = eocd - 20;

    if (!hasSignature(view, locator, ZIP64_EOCD_LOCATOR_SIGNATURE)) {
      return undefined;
    }

    // The locator's offset doesn't count prepended bytes, so when the record isn't there, search
    // backwards for it as JSZip does.
    let zip64Eocd = Number(view.getBigUint64(locator + 8, true));

    if (!hasSignature(view, zip64Eocd, ZIP64_EOCD_SIGNATURE)) {
      zip64Eocd = lastIndexOfSignature(view, ZIP64_EOCD_SIGNATURE, locator - 4);
    }

    if (zip64Eocd < 0 || zip64Eocd + 56 > data.byteLength) {
      return undefined;
    }

    entryCount = Number(view.getBigUint64(zip64Eocd + 32, true));
    cdSize = Number(view.getBigUint64(zip64Eocd + 40, true));
    cdOffset = Number(view.getBigUint64(zip64Eocd + 48, true));
    cdEnd = zip64Eocd;
  }

  // Offsets are relative to the start of the zip itself, so shift them past any prepended bytes.
  const prepended = cdEnd - (cdOffset + cdSize);
  if (prepended > 0 && !hasSignature(view, cdOffset, CDFH_SIGNATURE)) {
    cdOffset += prepended;
  }

  const decoder = new TextDecoder("utf-8");
  const names: string[] = [];
  let pos = cdOffset;

  // Like JSZip, read every consecutive file header rather than trusting the declared count.
  while (pos + 46 <= data.byteLength && view.getUint32(pos, true) === CDFH_SIGNATURE) {
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const nameStart = pos + 46;

    if (nameStart + nameLength > data.byteLength) {
      return undefined;
    }

    names.push(decoder.decode(data.subarray(nameStart, nameStart + nameLength)));
    pos = nameStart + nameLength + extraLength + commentLength;
  }

  return names.length === 0 && entryCount > 0 ? undefined : names;
}

function lastIndexOfSignature(view: DataView, signature: number, from: number) {
  for (let pos = Math.min(from, view.byteLength - 4); pos >= 0; pos--) {
    if (view.getUint32(pos, true) === signature) {
      return pos;
    }
  }

  return -1;
}

function hasSignature(view: DataView, at: number, signature: number) {
  return at >= 0 && at + 4 <= view.byteLength && view.getUint32(at, true) === signature;
}

function findEocd(view: DataView): number {
  const lowest = Math.max(0, view.byteLength - EOCD_MIN_SIZE - MAX_COMMENT_SIZE);

  for (let pos = view.byteLength - EOCD_MIN_SIZE; pos >= lowest; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      return pos;
    }
  }

  return -1;
}
