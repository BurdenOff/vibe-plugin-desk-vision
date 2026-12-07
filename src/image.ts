/** Pixel helpers shared by the image matcher, the OCR input and the re-check before an action. */
import type { DeskBounds } from "@vibecontrols/plugin-sdk/desk";

import type { Raster } from "./png.js";

/** A grayscale image, 0 to 255. */
export interface Gray {
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array;
}

/** The part of `region` inside `width` by `height`, or null when nothing is left. */
export function clipBounds(
  region: DeskBounds,
  width: number,
  height: number,
): DeskBounds | null {
  const x = Math.max(0, Math.floor(region.x));
  const y = Math.max(0, Math.floor(region.y));
  const right = Math.min(width, Math.ceil(region.x + region.w));
  const bottom = Math.min(height, Math.ceil(region.y + region.h));
  return right > x && bottom > y ? { x, y, w: right - x, h: bottom - y } : null;
}

/** Copy a part of an image. `area` must lie inside it. */
export function crop(image: Raster, area: DeskBounds): Raster {
  const rgb = new Uint8Array(area.w * area.h * 3);
  for (let y = 0; y < area.h; y++) {
    const from = ((area.y + y) * image.width + area.x) * 3;
    rgb.set(image.rgb.subarray(from, from + area.w * 3), y * area.w * 3);
  }
  return { width: area.w, height: area.h, rgb };
}

export function toGray(image: Raster): Gray {
  const data = new Float32Array(image.width * image.height);
  const { rgb } = image;
  for (let i = 0, p = 0; i < data.length; i++, p += 3) {
    data[i] = 0.299 * rgb[p]! + 0.587 * rgb[p + 1]! + 0.114 * rgb[p + 2]!;
  }
  return { width: image.width, height: image.height, data };
}

/** Halve an image by averaging 2 by 2 blocks. An odd last row or column is dropped. */
export function halve(image: Gray): Gray {
  const width = image.width >> 1;
  const height = image.height >> 1;
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * 2 * image.width;
    for (let x = 0; x < width; x++) {
      const at = row + x * 2;
      const below = at + image.width;
      data[y * width + x] =
        (image.data[at]! +
          image.data[at + 1]! +
          image.data[below]! +
          image.data[below + 1]!) /
        4;
    }
  }
  return { width, height, data };
}

/**
 * Resize an image. Enlarging interpolates between pixels; shrinking averages
 * every source pixel a target pixel covers, so thin lines do not vanish.
 */
export function resize(image: Raster, width: number, height: number): Raster {
  if (width === image.width && height === image.height) return image;
  const rgb = new Uint8Array(width * height * 3);
  const xs = weights(image.width, width);
  const ys = weights(image.height, height);
  for (let y = 0; y < height; y++) {
    const rows = ys[y]!;
    for (let x = 0; x < width; x++) {
      const columns = xs[x]!;
      let r = 0;
      let g = 0;
      let b = 0;
      for (const [sy, wy] of rows) {
        for (const [sx, wx] of columns) {
          const p = (sy * image.width + sx) * 3;
          const w = wx * wy;
          r += image.rgb[p]! * w;
          g += image.rgb[p + 1]! * w;
          b += image.rgb[p + 2]! * w;
        }
      }
      const out = (y * width + x) * 3;
      rgb[out] = Math.round(r);
      rgb[out + 1] = Math.round(g);
      rgb[out + 2] = Math.round(b);
    }
  }
  return { width, height, rgb };
}

/** For each target position, the source positions it is made of and their weights (which add up to 1). */
function weights(from: number, to: number): Array<Array<[number, number]>> {
  const ratio = from / to;
  const out: Array<Array<[number, number]>> = [];
  for (let i = 0; i < to; i++) {
    if (ratio <= 1) {
      const centre = Math.min(from - 1, Math.max(0, (i + 0.5) * ratio - 0.5));
      const low = Math.floor(centre);
      const part = centre - low;
      out.push(
        part > 0 && low + 1 < from
          ? [
              [low, 1 - part],
              [low + 1, part],
            ]
          : [[low, 1]],
      );
      continue;
    }
    const start = i * ratio;
    const end = Math.min(from, (i + 1) * ratio);
    const entry: Array<[number, number]> = [];
    for (let s = Math.floor(start); s < end; s++) {
      const covered = Math.min(end, s + 1) - Math.max(start, s);
      if (covered > 1e-9) entry.push([s, covered / (end - start)]);
    }
    out.push(entry);
  }
  return out;
}

/** Enlarge a grayscale image by a whole factor, as an 8-bit PGM file (the OCR engine's input). */
export function toPgm(image: Raster, factor: number): Uint8Array {
  const gray = toGray(image);
  const width = gray.width * factor;
  const height = gray.height * factor;
  const header = Buffer.from(`P5\n${width} ${height}\n255\n`, "latin1");
  const out = new Uint8Array(header.length + width * height);
  out.set(header);
  const xs = weights(gray.width, width);
  const ys = weights(gray.height, height);
  let at = header.length;
  for (let y = 0; y < height; y++) {
    const rows = ys[y]!;
    const [y0, wy0] = rows[0]!;
    const y1 = rows[1]?.[0] ?? y0;
    for (let x = 0; x < width; x++) {
      const columns = xs[x]!;
      const [x0, wx0] = columns[0]!;
      const x1 = columns[1]?.[0] ?? x0;
      const top =
        gray.data[y0 * gray.width + x0]! * wx0 +
        gray.data[y0 * gray.width + x1]! * (1 - wx0);
      const bottom =
        gray.data[y1 * gray.width + x0]! * wx0 +
        gray.data[y1 * gray.width + x1]! * (1 - wx0);
      out[at++] = Math.round(top * wy0 + bottom * (1 - wy0));
    }
  }
  return out;
}
