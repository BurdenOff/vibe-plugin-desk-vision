/**
 * A small PNG decoder for the two images this plugin reads: the desk
 * provider's screenshot and the picture in an `image` target.
 *
 * The picture in a target comes from a workflow, so it is untrusted input.
 * The size in the header is checked against the caller's limit before
 * anything is decompressed, and decompression stops at the exact size that
 * header implies. Interlaced files are refused: no screenshot tool needs them.
 */
import { inflateSync } from "node:zlib";

/** An 8-bit RGB image, row by row, without padding. */
export interface Raster {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

export interface PngLimits {
  maxWidth: number;
  maxHeight: number;
  maxPixels: number;
  /** Maximum compressed PNG input size in bytes. */
  maxBytes?: number;
  /**
   * Maximum decoded working-memory bytes across inflate, unfilter, and RGB
   * buffers (accounting for channel count and bit depth), checked from IHDR
   * before allocating any pixel buffer.
   */
  maxDecodedBytes?: number;
}

export class PngError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PngError";
  }
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Samples per pixel of each PNG colour type. */
const CHANNELS: Readonly<Record<number, number>> = {
  0: 1,
  2: 3,
  3: 1,
  4: 2,
  6: 4,
};

/** The bit depths PNG allows for each colour type. */
const DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

interface Header {
  width: number;
  height: number;
  depth: number;
  colorType: number;
}

interface Parsed extends Header {
  palette: Uint8Array | null;
  data: Uint8Array;
}

/**
 * Estimate the peak working-memory bytes required to decode a PNG with the
 * given IHDR dimensions, color type, and bit depth (covering sample footprint
 * `width * height * channels * bytesPerChannel` and the combined inflate,
 * unfilter, and RGB output buffers).
 */
export function estimateDecodedBytes(
  width: number,
  height: number,
  colorType: number,
  depth: number,
): number {
  const channels = CHANNELS[colorType]!;
  const bytesPerChannel = Math.max(1, Math.ceil(depth / 8));
  const rowBytes = Math.ceil((width * channels * depth) / 8);
  const rawBytes = (rowBytes + 1) * height;
  const unfilteredBytes = rowBytes * height;
  const rgbBytes = colorType === 2 && depth === 8 ? 0 : width * height * 3;
  const sampleBytes = width * height * channels * bytesPerChannel;
  return Math.max(sampleBytes, rawBytes + unfilteredBytes + rgbBytes);
}

function parseChunks(png: Uint8Array, limits: PngLimits): Parsed {
  if (limits.maxBytes !== undefined && png.byteLength > limits.maxBytes) {
    throw new PngError("the PNG file is too large");
  }
  if (png.length < 8 || SIGNATURE.some((byte, index) => png[index] !== byte)) {
    throw new PngError("not a PNG file");
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let header: Header | null = null;
  let palette: Uint8Array | null = null;
  const parts: Uint8Array[] = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const start = offset + 8;
    if (length > png.length - start - 4)
      throw new PngError("a chunk is cut off");
    if (header === null && type !== 0x49484452) {
      throw new PngError("the header is missing");
    }
    switch (type) {
      case 0x49484452: {
        // IHDR
        if (header !== null || length !== 13) throw new PngError("bad header");
        header = {
          width: view.getUint32(start),
          height: view.getUint32(start + 4),
          depth: view.getUint8(start + 8),
          colorType: view.getUint8(start + 9),
        };
        if (view.getUint8(start + 12) !== 0) {
          throw new PngError("interlaced PNG files are not supported");
        }
        if (!DEPTHS[header.colorType]?.includes(header.depth)) {
          throw new PngError("unknown colour type or bit depth");
        }
        if (
          header.width < 1 ||
          header.height < 1 ||
          header.width > limits.maxWidth ||
          header.height > limits.maxHeight ||
          header.width * header.height > limits.maxPixels
        ) {
          throw new PngError("the image is empty or too large");
        }
        if (
          limits.maxDecodedBytes !== undefined &&
          estimateDecodedBytes(
            header.width,
            header.height,
            header.colorType,
            header.depth,
          ) > limits.maxDecodedBytes
        ) {
          throw new PngError("the decoded image exceeds the memory budget");
        }
        break;
      }
      case 0x504c5445: // PLTE
        palette = png.subarray(start, start + length);
        break;
      case 0x49444154: // IDAT
        parts.push(png.subarray(start, start + length));
        break;
      case 0x49454e44: // IEND
        offset = png.length;
        continue;
      default:
        break;
    }
    offset = start + length + 4;
  }
  if (header === null || parts.length === 0) {
    throw new PngError("the image has no data");
  }
  if (header.colorType === 3 && palette === null) {
    throw new PngError("the palette is missing");
  }
  return { ...header, palette, data: Buffer.concat(parts) };
}

/** Undo the row filters in place. `raw` holds one filter byte before each row. */
function unfilter(
  raw: Uint8Array,
  rowBytes: number,
  height: number,
  step: number,
): Uint8Array {
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const from = y * (rowBytes + 1);
    const to = y * rowBytes;
    const up = to - rowBytes;
    const filter = raw[from]!;
    if (filter > 4) throw new PngError("unknown row filter");
    if (filter === 0) {
      out.set(raw.subarray(from + 1, from + 1 + rowBytes), to);
      continue;
    }
    for (let i = 0; i < rowBytes; i++) {
      const value = raw[from + 1 + i]!;
      const left = i >= step ? out[to + i - step]! : 0;
      const above = y > 0 ? out[up + i]! : 0;
      let predicted: number;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = above;
      else if (filter === 3) predicted = (left + above) >> 1;
      else {
        const corner = y > 0 && i >= step ? out[up + i - step]! : 0;
        const p = left + above - corner;
        const pl = Math.abs(p - left);
        const pa = Math.abs(p - above);
        const pc = Math.abs(p - corner);
        predicted = pl <= pa && pl <= pc ? left : pa <= pc ? above : corner;
      }
      out[to + i] = value + predicted;
    }
  }
  return out;
}

/** Decode a PNG to RGB. Transparency is dropped. Throws {@link PngError}. */
export function decodePng(png: Uint8Array, limits: PngLimits): Raster {
  const { width, height, depth, colorType, palette, data } = parseChunks(
    png,
    limits,
  );
  const channels = CHANNELS[colorType]!;
  const rowBytes = Math.ceil((width * channels * depth) / 8);
  const expected = (rowBytes + 1) * height;
  let raw: Uint8Array;
  try {
    raw = inflateSync(data, { maxOutputLength: expected });
  } catch {
    throw new PngError("the image data is damaged");
  }
  if (raw.length !== expected) throw new PngError("the image data is cut off");
  const pixels = unfilter(
    raw,
    rowBytes,
    height,
    Math.max(1, (channels * depth) >> 3),
  );
  if (colorType === 2 && depth === 8) return { width, height, rgb: pixels };

  const rgb = new Uint8Array(width * height * 3);
  const max = (1 << Math.min(depth, 8)) - 1;
  /** One sample: 8 bits or less as stored, 16 bits as the high byte. */
  const sample = (y: number, index: number): number => {
    const row = y * rowBytes;
    if (depth === 8) return pixels[row + index]!;
    if (depth === 16) return pixels[row + index * 2]!;
    const bit = index * depth;
    const shift = 8 - depth - (bit & 7);
    return (pixels[row + (bit >> 3)]! >> shift) & max;
  };
  let out = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const first = sample(y, x * channels);
      if (colorType === 3) {
        const entry = first * 3;
        if (palette === null || entry + 2 >= palette.length) {
          throw new PngError("a palette index is out of range");
        }
        rgb[out++] = palette[entry]!;
        rgb[out++] = palette[entry + 1]!;
        rgb[out++] = palette[entry + 2]!;
      } else if (channels >= 3) {
        rgb[out++] = first;
        rgb[out++] = sample(y, x * channels + 1);
        rgb[out++] = sample(y, x * channels + 2);
      } else {
        const gray = depth < 8 ? Math.round((first * 255) / max) : first;
        rgb[out++] = gray;
        rgb[out++] = gray;
        rgb[out++] = gray;
      }
    }
  }
  return { width, height, rgb };
}
