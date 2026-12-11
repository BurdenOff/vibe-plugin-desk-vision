import { describe, expect, test } from "bun:test";

import type { DeskBounds } from "@vibecontrols/plugin-sdk/desk";

import { clipBounds, resize, toPgm } from "../image.js";
import { contrast, correlation, findImage } from "../match.js";
import { decodePng, type Raster } from "../png.js";
import {
  blank,
  CALCULATOR,
  CALCULATOR_77,
  KEY_7,
  LIMITS,
  part,
  paste,
} from "./helpers.js";

const screen = decodePng(CALCULATOR, LIMITS);
const signal = new AbortController().signal;

const find = (
  on: Raster,
  picture: Raster,
  options: {
    threshold?: number;
    region?: DeskBounds;
    expectedScale?: number;
    max?: number;
    proveUnique?: boolean;
    maxComparisons?: number;
  } = {},
) =>
  findImage(on, picture, {
    region: { x: 0, y: 0, w: on.width, h: on.height },
    threshold: 0.9,
    max: 20,
    signal,
    ...options,
  });

const PARTS: Record<string, DeskBounds> = {
  key: KEY_7,
  glyph: { x: 815, y: 620, w: 22, h: 22 },
  "tall key": { x: 1062, y: 705, w: 63, h: 92 },
  "thin label": { x: 896, y: 326, w: 60, h: 12 },
  "close button": { x: 1101, y: 320, w: 26, h: 26 },
  "block of keys": { x: 790, y: 555, w: 250, h: 250 },
};

describe("findImage on the golden 1920 by 1080 screenshot", () => {
  for (const [name, bounds] of Object.entries(PARTS)) {
    test(`finds the ${name} once, to the pixel, within 500 ms`, async () => {
      const picture = part(bounds);
      let fastest = Infinity;
      for (let i = 0; i < 4; i++) {
        const start = performance.now();
        const { matches, truncated, crowded } = await find(screen, picture);
        fastest = Math.min(fastest, performance.now() - start);
        expect(matches.map((m) => m.bounds)).toEqual([bounds]);
        expect(matches[0]!.score).toBeGreaterThan(0.99);
        expect(truncated).toBe(false);
        expect(crowded).toBe(false);
      }
      expect(fastest).toBeLessThan(500);
    });
  }

  test("still finds a key that is darker because the pointer is on it", async () => {
    const hovered = decodePng(CALCULATOR_77, LIMITS);
    const { matches } = await find(hovered, part(KEY_7));
    expect(matches.map((m) => m.bounds)).toEqual([KEY_7]);
  });

  test("searches only the region", async () => {
    const region = { x: 0, y: 0, w: 780, h: 1080 };
    expect((await find(screen, part(KEY_7), { region })).matches).toEqual([]);
  });
});

describe("findImage", () => {
  // A missed copy would turn "two places match" into a click.
  for (const [name, bounds] of Object.entries(PARTS)) {
    test(`finds both copies of the ${name} wherever they are`, async () => {
      const picture = part(bounds);
      for (let i = 0; i < 16; i++) {
        const on = blank(620, 330, [250, 30, 200][i % 3]!);
        const places = [
          { x: 5 + i, y: 40 - i },
          { x: 300 + ((i * 7) % 16), y: 30 + ((i * 5) % 16) },
        ];
        for (const { x, y } of places) paste(on, picture, x, y);
        const { matches } = await find(on, picture);
        expect(
          matches
            .map(({ bounds: { x, y } }) => ({ x, y }))
            .sort((a, b) => a.x - b.x),
        ).toEqual(places);
      }
    });
  }

  test("finds a picture shown at another display scale", async () => {
    const picture = part({ x: 790, y: 555, w: 130, h: 100 });
    for (const scale of [0.8, 1.25, 1.5, 2]) {
      const on = blank(500, 400);
      const w = Math.round(130 * scale);
      const h = Math.round(100 * scale);
      paste(on, resize(picture, w, h), 33, 21);
      const [match] = (await find(on, picture)).matches;
      expect(match?.bounds).toEqual({ x: 33, y: 21, w, h });
      const hinted = await find(on, picture, { expectedScale: scale });
      expect(hinted.matches[0]?.bounds).toEqual({ x: 33, y: 21, w, h });
    }
  });

  test("tells two colours of the same brightness apart", async () => {
    const icon = (r: number, g: number): Raster => {
      const image = blank(20, 20, 255);
      for (let y = 5; y < 15; y++) {
        for (let x = 5; x < 15; x++) image.rgb.set([r, g, 0], (y * 20 + x) * 3);
      }
      return image;
    };
    const on = blank(200, 100, 255);
    paste(on, icon(0, 110), 120, 40);
    expect((await find(on, icon(216, 0))).matches).toEqual([]);
    expect((await find(on, icon(0, 110))).matches).toHaveLength(1);
  });

  test("says when there are more matches than asked for", async () => {
    const on = blank(400, 100);
    for (const x of [10, 110, 210]) paste(on, part(KEY_7), x, 20);
    const { matches, truncated } = await find(on, part(KEY_7), { max: 2 });
    expect(matches.map((m) => m.bounds.x)).toEqual([10, 110]);
    expect(truncated).toBe(true);
  });

  test("says when more places look like the picture than it compares", async () => {
    // 220 copies: more than the 150 places compared at full size, so a match
    // left out cannot be ruled out.
    const icon = part(KEY_7);
    const on = blank(20 * 70, 11 * 50);
    for (let row = 0; row < 11; row++) {
      for (let column = 0; column < 20; column++) {
        paste(on, icon, column * 70, row * 50);
      }
    }
    const crowded = await find(on, icon, { max: 51 });
    expect(crowded.crowded).toBe(true);
    expect(crowded.truncated).toBe(true);
    expect(crowded.matches.length).toBeGreaterThan(0);
    // The same picture a few times is not crowded.
    const few = await find(on, icon, {
      region: { x: 0, y: 0, w: 210, h: 50 },
      max: 51,
    });
    expect(few).toMatchObject({ crowded: false, truncated: false });
    expect(few.matches).toHaveLength(3);
  });

  test("finds a picture whose contrast is all at its edge", async () => {
    // An empty field: a flat inside and a 1 pixel border. Shrunk without its
    // edge it would be flat and match nothing.
    const field = (w: number, h: number): Raster => {
      const image = blank(w, h, 255);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (x === 0 || y === 0 || x === w - 1 || y === h - 1) {
            image.rgb.fill(0, (y * w + x) * 3, (y * w + x) * 3 + 3);
          }
        }
      }
      return image;
    };
    for (const [w, h, x, y] of [
      [48, 48, 137, 61],
      [200, 24, 101, 203],
    ] as const) {
      const on = blank(400, 300, 255);
      paste(on, field(w, h), x, y);
      const { matches } = await find(on, field(w, h));
      expect(matches.map((m) => m.bounds)).toEqual([{ x, y, w, h }]);
    }
  });

  test("a picture larger than the screen matches nothing", async () => {
    expect((await find(blank(30, 30), part(KEY_7))).matches).toEqual([]);
  });

  test("gives the event loop a turn and stops when cancelled", async () => {
    const noise = blank(1920, 1080);
    let seed = 1;
    for (let i = 0; i < noise.rgb.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise.rgb[i] = seed >> 16;
    }
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stopped")), 5);
    await expect(
      findImage(noise, part(KEY_7), {
        region: { x: 0, y: 0, w: 1920, h: 1080 },
        threshold: 0.9,
        max: 5,
        signal: controller.signal,
      }),
    ).rejects.toThrow("stopped");
  });

  test("stops mid-scale when comparison budget is exhausted and marks result crowded", async () => {
    const result = await findImage(screen, part(KEY_7), {
      region: { x: 0, y: 0, w: screen.width, h: screen.height },
      threshold: 0.9,
      max: 10,
      signal,
      maxComparisons: 500,
    });
    expect(result.crowded).toBe(true);
    expect(result.truncated).toBe(true);
  });

  test("caps candidate storage and marks result crowded when candidate cap is exceeded", async () => {
    const icon = part(KEY_7);
    const on = blank(6 * 70, 2 * 50);
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 6; col++) {
        paste(on, icon, col * 70, row * 50);
      }
    }
    const result = await findImage(on, icon, {
      region: { x: 0, y: 0, w: on.width, h: on.height },
      threshold: 0.9,
      max: 20,
      signal,
      maxCandidates: 3,
    });
    expect(result.crowded).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.matches.length).toBeLessThanOrEqual(3);
  });

  test("a look-alike at a scale tried earlier cannot hide the real target when uniqueness is proven", async () => {
    // BOFF-20446: the real target is shown at 1.25 times its recorded size and
    // a copy of the recorded picture is drawn at 1 (the first scale tried).
    const picture = part({ x: 790, y: 555, w: 130, h: 100 });
    const on = blank(520, 420);
    paste(on, picture, 12, 15);
    const real = resize(picture, 163, 125);
    paste(on, real, 300, 260);
    // A plain find still returns the first scale with a match only.
    const plain = await find(on, picture);
    expect(plain.matches.map((m) => m.bounds)).toEqual([
      { x: 12, y: 15, w: 130, h: 100 },
    ]);
    expect(plain.crowded).toBe(false);
    // Proving uniqueness searches every scale and sees both places.
    const proven = await find(on, picture, { proveUnique: true });
    expect(proven.crowded).toBe(false);
    expect(proven.matches.map((m) => m.bounds)).toEqual([
      { x: 12, y: 15, w: 130, h: 100 },
      { x: 300, y: 260, w: 163, h: 125 },
    ]);
    expect(proven.matches.map((m) => m.scale)).toEqual([1, 1.25]);
  });

  test("proving uniqueness does not count one place twice across scales", async () => {
    for (const [name, bounds] of Object.entries(PARTS)) {
      const { matches, crowded } = await find(screen, part(bounds), {
        proveUnique: true,
      });
      expect({ name, bounds: matches.map((m) => m.bounds) }).toEqual({
        name,
        bounds: [bounds],
      });
      expect(crowded).toBe(false);
    }
    // Every scale of six pictures on a full screen: slower than one find.
  }, 60_000);

  test("a scale left out for budget leaves a proven search crowded", async () => {
    const icon = part(KEY_7);
    const on = blank(300, 200);
    paste(on, icon, 40, 30);
    const at = (maxComparisons: number, proveUnique: boolean) =>
      find(on, icon, { maxComparisons, proveUnique });
    // The smallest budget with which a plain find is complete.
    let low = 1;
    let high = 50_000_000;
    expect((await at(high, false)).crowded).toBe(false);
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((await at(middle, false)).crowded) low = middle + 1;
      else high = middle;
    }
    const plain = await at(high, false);
    expect(plain.matches.map((m) => m.bounds)).toEqual([
      { x: 40, y: 30, w: 63, h: 44 },
    ]);
    expect(plain.crowded).toBe(false);
    // The same budget cannot cover the other scales, so the one match is not
    // proven unique, and a caller that acts on it refuses.
    const proven = await at(high, true);
    expect(proven.crowded).toBe(true);
    expect(proven.truncated).toBe(true);
    // With the full budget the proof completes.
    const full = await find(on, icon, { proveUnique: true });
    expect(full.crowded).toBe(false);
    expect(full.matches).toHaveLength(1);
  });

  test("preparing the picture is charged to the comparison budget", async () => {
    // The screen is the picture itself, so there is a single position and the
    // comparisons cost about four times the picture's area. Building the
    // shrunk copies of the picture costs many times more than that.
    const picture = resize(part({ x: 790, y: 555, w: 250, h: 250 }), 400, 200);
    const area = 400 * 200;
    const on = blank(400, 200);
    paste(on, picture, 0, 0);
    const full = await find(on, picture);
    expect(full.matches.map((m) => m.bounds)).toEqual([
      { x: 0, y: 0, w: 400, h: 200 },
    ]);
    const tight = await find(on, picture, { maxComparisons: 8 * area });
    expect(tight.crowded).toBe(true);
    expect(tight.matches).toEqual([]);
  });

  test("rejects immediately when signal is already aborted", async () => {
    await expect(
      findImage(screen, part(KEY_7), {
        region: { x: 0, y: 0, w: screen.width, h: screen.height },
        threshold: 0.9,
        max: 5,
        signal: AbortSignal.abort(new Error("pre-aborted")),
      }),
    ).rejects.toThrow("pre-aborted");
  });
});

describe("pixel helpers", () => {
  test("contrast and correlation", () => {
    expect(contrast(blank(8, 8))).toBe(0);
    expect(contrast(part(KEY_7))).toBeGreaterThan(4);
    const a = Uint8Array.from([0, 50, 100]);
    expect(correlation(a, Uint8Array.from([10, 60, 110]))).toBeCloseTo(1);
    expect(correlation(a, Uint8Array.from([100, 50, 0]))).toBeCloseTo(-1);
    expect(correlation(a, new Uint8Array(3))).toBe(0);
  });

  test("clipBounds", () => {
    expect(clipBounds({ x: -5, y: 2, w: 10, h: 99 }, 20, 10)).toEqual({
      x: 0,
      y: 2,
      w: 5,
      h: 8,
    });
    expect(clipBounds({ x: 30, y: 0, w: 5, h: 5 }, 20, 10)).toBeNull();
  });

  test("toPgm enlarges", () => {
    const image = blank(2, 1, 0);
    image.rgb.fill(90, 3);
    const pgm = Buffer.from(toPgm(image, 3));
    expect(pgm.subarray(0, 11).toString("latin1")).toBe("P5\n6 3\n255\n");
    expect([...pgm.subarray(11, 17)]).toEqual([0, 0, 30, 60, 90, 90]);
  });
});
