import { describe, expect, test } from "bun:test";

import { decodePng, estimateDecodedBytes, PngError } from "../png.js";
import { CALCULATOR, chunk, LIMITS, png } from "./helpers.js";

const decode = (file: Uint8Array) => decodePng(file, LIMITS);
const gray = (value: number) => [value, value, value];

describe("decodePng", () => {
  test("reads a real screenshot", () => {
    const { width, height, rgb } = decode(CALCULATOR);
    expect([width, height, rgb.length]).toEqual([1920, 1080, 1920 * 1080 * 3]);
    // The orange "=" key.
    const at = (790 * 1920 + 1070) * 3;
    expect([...rgb.subarray(at, at + 3)]).toEqual([255, 120, 0]);
  });

  test("undoes every row filter", () => {
    const rows = Uint8Array.from([
      ...[0, 10, 20, 30, 40, 50, 60],
      ...[1, 10, 20, 30, 30, 30, 30],
      ...[2, 1, 1, 1, 1, 1, 1],
      ...[3, 5, 5, 5, 5, 5, 5],
      ...[4, 1, 1, 1, 1, 1, 1],
    ]);
    expect([...decode(png({ width: 2, height: 5, rows })).rgb]).toEqual([
      ...[10, 20, 30, 40, 50, 60],
      ...[10, 20, 30, 40, 50, 60],
      ...[11, 21, 31, 41, 51, 61],
      ...[10, 15, 20, 30, 38, 45],
      ...[11, 16, 21, 31, 39, 46],
    ]);
  });

  test("reads gray, alpha, 16-bit and palette images", () => {
    const one = (
      colorType: number,
      depth: number,
      bytes: number[],
      width = 1,
      palette?: number[],
    ) => [
      ...decode(
        png({
          width,
          height: 1,
          colorType,
          depth,
          rows: Uint8Array.from([0, ...bytes]),
          ...(palette ? { palette } : {}),
        }),
      ).rgb,
    ];
    expect(one(0, 8, [7])).toEqual(gray(7));
    expect(one(0, 1, [0b10000000], 2)).toEqual([...gray(255), ...gray(0)]);
    expect(one(0, 16, [9, 1])).toEqual(gray(9));
    expect(one(4, 8, [7, 0])).toEqual(gray(7));
    expect(one(6, 8, [1, 2, 3, 0])).toEqual([1, 2, 3]);
    expect(one(2, 16, [1, 0, 2, 0, 3, 0])).toEqual([1, 2, 3]);
    expect(one(3, 4, [0x10], 2, [1, 2, 3, 4, 5, 6])).toEqual([
      4, 5, 6, 1, 2, 3,
    ]);
    expect(() => one(3, 8, [2], 1, [1, 2, 3])).toThrow("out of range");
    expect(() => one(3, 8, [0])).toThrow("palette is missing");
  });

  test("refuses a damaged or hostile file", () => {
    const good = png({
      width: 1,
      height: 1,
      rows: Uint8Array.from([0, 1, 2, 3]),
    });
    const rows = new Uint8Array(4);
    const cases: Array<[Uint8Array, string]> = [
      [Buffer.from("GIF89a, not a PNG"), "not a PNG"],
      [good.subarray(0, 20), "cut off"],
      [good.subarray(0, 33), "no data"],
      [
        Buffer.concat([good.subarray(0, 8), chunk("IDAT", rows)]),
        "header is missing",
      ],
      [Buffer.concat([good.subarray(0, 33), good.subarray(8)]), "bad header"],
      [png({ width: 1, height: 1, rows, interlace: 1 }), "interlaced"],
      [png({ width: 1, height: 1, rows, colorType: 5 }), "unknown colour"],
      [png({ width: 1, height: 1, rows, depth: 4 }), "unknown colour"],
      [png({ width: 0, height: 1, rows }), "too large"],
      [png({ width: 5000, height: 1, rows }), "too large"],
      [png({ width: 4096, height: 4096, rows }), "too large"],
      [png({ width: 1, height: 2, rows }), "cut off"],
      [
        png({ width: 1, height: 1, rows: Uint8Array.from([9, 0, 0, 0]) }),
        "unknown row filter",
      ],
      // More data than the header allows (a decompression bomb).
      [
        png({ width: 1, height: 1, rows: new Uint8Array(5_000_000) }),
        "damaged",
      ],
    ];
    for (const [file, message] of cases) {
      expect(() => decode(file)).toThrow(PngError);
      expect(() => decode(file)).toThrow(message);
    }
  });

  test("enforces compressed byte cap and decoded memory budget before allocation (including 16-bit RGBA)", () => {
    const small = png({
      width: 2,
      height: 2,
      rows: new Uint8Array((2 * 3 + 1) * 2),
    });
    expect(() =>
      decodePng(small, { ...LIMITS, maxBytes: small.byteLength - 1 }),
    ).toThrow("too large");

    // Build a minimal 16-bit RGBA PNG header claiming 8000x8000 (64M pixels):
    // within SCREEN_LIMITS pixel cap (68M), but 16-bit RGBA needs ~1.2 GiB across
    // inflate, unfilter, and RGB output buffers. Header must be rejected before
    // any decompression or pixel allocation.
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(8000, 0);
    ihdr.writeUInt32BE(8000, 4);
    ihdr[8] = 16; // 16-bit depth
    ihdr[9] = 6; // RGBA
    ihdr[12] = 0; // non-interlaced
    const forged16BitRgba = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk(
        "IDAT",
        Uint8Array.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]),
      ),
      chunk("IEND", new Uint8Array(0)),
    ]);

    expect(estimateDecodedBytes(8000, 8000, 6, 16)).toBeGreaterThan(
      1_200_000_000,
    );
    expect(() =>
      decodePng(forged16BitRgba, {
        maxWidth: 32_767,
        maxHeight: 32_767,
        maxPixels: 68_000_000,
        maxDecodedBytes: 256 * 1024 * 1024,
      }),
    ).toThrow("memory budget");
  });
});
