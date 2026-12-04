import * as exifrModule from "exifr";
// Handle CJS/ESM interop: esbuild wraps CJS default export, while ts-node uses named exports directly
const Exifr = (exifrModule as any).Exifr || (exifrModule as any).default?.Exifr;
import IFile from "./IFile";
import StorageUtilities from "./StorageUtilities";
import Log from "../core/Log";

/*
  Parses an image file, returning an any object with various metadata such as width and height

  available data is based on image format, see Exifr docs for info
*/
export async function parseImageMetadata(file: IFile): Promise<any | null> {
  let fileData: Uint8Array | null = null;

  try {
    if (!file.isContentLoaded) {
      await file.loadContent();
    }

    fileData = StorageUtilities.getContentsAsBinary(file);
  } catch (error) {
    Log.verbose("Error loading image content: " + error);
    return null;
  }

  if (!fileData) {
    return null;
  }

  try {
    const imageReader = new Exifr();
    const metadata = await imageReader.read(fileData).then(() => imageReader.parse());

    if (metadata && metadata.ImageWidth !== undefined && metadata.ImageHeight !== undefined) {
      return metadata;
    }
  } catch (error) {
    Log.verbose("Error parsing image metadata: " + error);
  }

  // Exifr only reads metadata segments, so a plain JFIF JPEG with no EXIF
  // block (the common case for exported world icons) parses as nothing;
  // recover the dimensions from the JPEG frame header instead.
  return parseJpegDimensions(fileData);
}

export type ImageFormat = "png" | "jpeg" | "gif" | "bmp" | "webp" | "unknown";

export interface IImageHeader {
  format: ImageFormat;
  width?: number;
  height?: number;

  /**
   * True when the image decodes to a single gray channel: a PNG of color type 0 without a
   * tRNS chunk, or a one-component JPEG.
   */
  isGrayscale?: boolean;
}

const PngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Collects the bytes readImageHeader needs from an image read in chunks. For a JPEG it keeps SOI
 * and the start-of-frame segment and skips every other segment by its length field, so the frame
 * header is found however much metadata (EXIF, XMP, Photoshop) comes before it, without holding
 * that metadata in memory. For any other format it keeps the first prefixBytes.
 */
export class ImageHeaderCollector {
  private readonly chunks: Uint8Array[] = [];
  private length = 0;
  private isJpeg?: boolean;
  private done = false;
  private readonly jpegBytes: number[] = [0xff, 0xd8];
  private segmentHeader: number[] = [];
  private skipBytes = 0;
  private keepBytes = 0;

  constructor(private readonly prefixBytes: number) {}

  /** Adds the next chunk of the file. Returns true once the header is complete, so reading can stop. */
  push(chunk: Uint8Array): boolean {
    if (this.done) {
      return true;
    }

    if (this.isJpeg === undefined) {
      this.chunks.push(chunk);
      this.length += chunk.length;

      if (this.length < 3) {
        return false;
      }

      const start = joinBytes(this.chunks, this.length);
      this.isJpeg = start[0] === 0xff && start[1] === 0xd8 && start[2] === 0xff;

      if (this.isJpeg) {
        this.feedJpeg(start, 2);
        return this.done;
      }

      this.chunks.length = 0;
      this.length = 0;
      chunk = start;
    }

    if (this.isJpeg) {
      this.feedJpeg(chunk, 0);
    } else {
      const take = Math.min(chunk.length, this.prefixBytes - this.length);
      this.chunks.push(chunk.subarray(0, take));
      this.length += take;
      this.done = this.length >= this.prefixBytes;
    }

    return this.done;
  }

  /**
   * The collected bytes, for readImageHeader. A JPEG that ended or broke off before a frame header
   * gets an EOI after SOI, so it still reads as a JPEG with no dimensions.
   */
  bytes(): Uint8Array {
    if (!this.isJpeg) {
      return joinBytes(this.chunks, this.length);
    }

    return Uint8Array.from(this.jpegBytes.length > 2 ? this.jpegBytes : [0xff, 0xd8, 0xff, 0xd9]);
  }

  // Walks the segments the way parseJpegFrame does, but across chunk boundaries.
  private feedJpeg(data: Uint8Array, start: number) {
    let index = start;

    while (index < data.length && !this.done) {
      if (this.skipBytes > 0) {
        const count = Math.min(this.skipBytes, data.length - index);
        this.skipBytes -= count;
        index += count;
        continue;
      }

      if (this.keepBytes > 0) {
        const count = Math.min(this.keepBytes, data.length - index);
        for (let i = 0; i < count; i++) {
          this.jpegBytes.push(data[index + i]);
        }
        this.keepBytes -= count;
        index += count;
        this.done = this.keepBytes === 0;
        continue;
      }

      const byte = data[index++];
      const header = this.segmentHeader;

      if (header.length === 0) {
        // Anything but a marker here is a malformed stream, so stop with what was found.
        this.done = byte !== 0xff;
        if (!this.done) {
          header.push(byte);
        }
      } else if (header.length === 1) {
        if (byte === 0xff) {
          continue; // Fill byte before a marker.
        }

        if (byte === 0x01 || (byte >= 0xd0 && byte <= 0xd8)) {
          this.segmentHeader = []; // A standalone marker with no length.
        } else if (byte === 0xd9 || byte === 0xda) {
          this.done = true; // End of image or start of scan: there's no frame header before the image data.
        } else {
          header.push(byte);
        }
      } else {
        header.push(byte);

        if (header.length === 4) {
          const marker = header[1];
          const payloadBytes = ((header[2] << 8) | header[3]) - 2;
          const isFrameHeader =
            marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

          if (payloadBytes < 0) {
            this.done = true;
          } else if (isFrameHeader) {
            this.jpegBytes.push(...header);
            this.keepBytes = payloadBytes;
            this.done = payloadBytes === 0;
          } else {
            this.skipBytes = payloadBytes;
          }

          this.segmentHeader = [];
        }
      }
    }
  }
}

function joinBytes(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1 && chunks[0].length === length) {
    return chunks[0];
  }

  const joined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }

  return joined;
}

/**
 * Identifies an image by its leading bytes rather than its file extension, and reads its
 * dimensions from the header. Width and height are missing when the header is truncated.
 */
export function readImageHeader(bytes: Uint8Array): IImageHeader {
  if (PngSignature.every((b, i) => bytes[i] === b)) {
    return readPngHeader(bytes);
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const frame = parseJpegFrame(bytes);
    return frame
      ? { format: "jpeg", width: frame.width, height: frame.height, isGrayscale: frame.components === 1 }
      : { format: "jpeg" };
  }

  if (bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 4)) === "GIF8") {
    return { format: "gif" };
  }

  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { format: "bmp" };
  }

  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP"
  ) {
    return { format: "webp" };
  }

  return { format: "unknown" };
}

function readPngHeader(bytes: Uint8Array): IImageHeader {
  // Signature(8), then the IHDR chunk: length(4) = 13, type(4) = "IHDR", width(4), height(4),
  // bit depth(1), color type(1), three more bytes and a CRC(4). A truncated or misplaced IHDR
  // means the image can't be decoded, so report no dimensions.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (bytes.length < 33 || view.getUint32(8) !== 13 || String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") {
    return { format: "png" };
  }
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const colorType = bytes[25];

  let hasTransparency = false;
  let reachedImageData = false;
  let offset = 8;

  // Ancillary chunks such as tRNS must appear before the first IDAT chunk.
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));

    if (type === "tRNS") {
      hasTransparency = true;
      break;
    }

    if (type === "IDAT" || type === "IEND") {
      reachedImageData = true;
      break;
    }

    offset += 12 + length;
  }

  // When the bytes end (a header-only read) before tRNS or the image data, a gray image might
  // still have transparency, so whether it's grayscale is unknown.
  const isGrayscale = colorType !== 0 || hasTransparency ? false : reachedImageData ? true : undefined;

  return { format: "png", width, height, isGrayscale };
}

function parseJpegDimensions(bytes: Uint8Array): { ImageWidth: number; ImageHeight: number } | null {
  const frame = parseJpegFrame(bytes);
  return frame ? { ImageWidth: frame.width, ImageHeight: frame.height } : null;
}

/**
 * Reads the dimensions and component count from a JPEG's start-of-frame segment by
 * walking the marker segments from SOI. Returns null when the bytes are not
 * a JPEG, a segment is malformed or truncated, or no frame header appears
 * before the entropy-coded data.
 */
function parseJpegFrame(bytes: Uint8Array): { width: number; height: number; components: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  let index = 2;

  while (index < bytes.length) {
    // Every segment starts with 0xFF; anything else here is a malformed stream.
    if (bytes[index] !== 0xff) {
      return null;
    }

    // Consume optional fill bytes: markers may be padded with repeated 0xFF.
    while (index < bytes.length && bytes[index] === 0xff) {
      index++;
    }

    if (index >= bytes.length) {
      return null;
    }

    const marker = bytes[index];
    index++;

    // Standalone markers carry no length: TEM (0x01), RST0–RST7 (0xD0–0xD7),
    // and a stray SOI (0xD8). EOI (0xD9) before any frame header means the
    // stream has no dimensions to read.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    if (marker === 0xd9) {
      return null;
    }

    // SOS (0xDA) starts the entropy-coded data; every frame header sits
    // before it, so reaching here without one means the JPEG is malformed.
    if (marker === 0xda) {
      return null;
    }

    // Remaining markers carry a two-byte big-endian length that includes the
    // length field itself; the whole declared payload must be present.
    if (index + 1 >= bytes.length) {
      return null;
    }

    const segmentLength = (bytes[index] << 8) | bytes[index + 1];

    if (segmentLength < 2 || index + segmentLength > bytes.length) {
      return null;
    }

    // SOF0–SOF15 carry the frame dimensions; 0xC4 (DHT), 0xC8 (JPG), and
    // 0xCC (DAC) share the range but are not frame headers.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      // Length(2) + precision(1) + height(2) + width(2) + component count(1), then three bytes
      // per component.
      if (segmentLength < 8 || segmentLength < 8 + 3 * bytes[index + 7]) {
        return null;
      }

      return {
        height: (bytes[index + 3] << 8) | bytes[index + 4],
        width: (bytes[index + 5] << 8) | bytes[index + 6],
        components: bytes[index + 7],
      };
    }

    index += segmentLength;
  }

  return null;
}

/**
 * Returns the real format of a file whose content is already loaded, from its leading bytes
 * rather than its extension.
 */
export function getLoadedImageFormat(file: IFile): ImageFormat {
  const bytes = StorageUtilities.getContentsAsBinary(file);
  return bytes ? readImageHeader(bytes).format : "unknown";
}

export function isPackIcon(file?: IFile | null): boolean {
  return !!file && file.name.includes("pack_icon") && file.name.endsWith(".png");
}

export function isWorldIcon(file?: IFile): boolean {
  return !!file && file.name.includes("world_icon") && file.name.endsWith(".jpeg");
}
