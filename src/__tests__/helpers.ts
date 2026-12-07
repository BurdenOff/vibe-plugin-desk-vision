import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

import type {
  DeskAction,
  DeskActionType,
  DeskBackend,
  DeskBackendResult,
  DeskBounds,
  DeskProviderCapabilities,
} from "@vibecontrols/plugin-sdk/desk";

import { crop } from "../image.js";
import type { OcrEngine } from "../ocr.js";
import { decodePng, type Raster } from "../png.js";
import type { OcrWord } from "../text.js";

export const LIMITS = {
  maxWidth: 4096,
  maxHeight: 4096,
  maxPixels: 10_000_000,
} as const;

/** gnome-calculator on a 1920 by 1080 screen; in the second one 77 was typed and the pointer is on the 7 key. */
export const CALCULATOR = fixture("calculator.png");
export const CALCULATOR_77 = fixture("calculator-77.png");
export const WINDOW: DeskBounds = { x: 777, y: 305, w: 365, h: 497 };
export const KEY_7: DeskBounds = { x: 794, y: 609, w: 63, h: 44 };
export const CALC_WINDOW = {
  app: "gnome-calculator",
  title: "Calculator",
  bounds: WINDOW,
  state: "normal",
  focused: true,
} as const;

function fixture(name: string): Uint8Array {
  return readFileSync(join(import.meta.dir, "fixtures", name));
}

export function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "desk-vision-")));
}

export function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

export interface PngParts {
  width: number;
  height: number;
  depth?: number;
  colorType?: number;
  interlace?: number;
  palette?: number[];
  /** Filter byte and row bytes, for every row. */
  rows: Uint8Array;
}

export function png(parts: PngParts): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(parts.width, 0);
  header.writeUInt32BE(parts.height, 4);
  header[8] = parts.depth ?? 8;
  header[9] = parts.colorType ?? 2;
  header[12] = parts.interlace ?? 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    ...(parts.palette ? [chunk("PLTE", Uint8Array.from(parts.palette))] : []),
    chunk("IDAT", deflateSync(parts.rows)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

export function encode(image: Raster): Buffer {
  const stride = image.width * 3;
  const rows = new Uint8Array((stride + 1) * image.height);
  for (let y = 0; y < image.height; y++) {
    rows.set(
      image.rgb.subarray(y * stride, (y + 1) * stride),
      y * (stride + 1) + 1,
    );
  }
  return png({ width: image.width, height: image.height, rows });
}

export function blank(width: number, height: number, gray = 200): Raster {
  return {
    width,
    height,
    rgb: new Uint8Array(width * height * 3).fill(gray),
  };
}

export function paste(onto: Raster, image: Raster, x: number, y: number): void {
  for (let row = 0; row < image.height; row++) {
    onto.rgb.set(
      image.rgb.subarray(row * image.width * 3, (row + 1) * image.width * 3),
      ((y + row) * onto.width + x) * 3,
    );
  }
}

/** A part of the calculator screen. */
export function part(area: DeskBounds): Raster {
  return crop(decodePng(CALCULATOR, LIMITS), area);
}

type ActContext = Parameters<DeskBackend["act"]>[1];

/** A desk whose screen is `screen`; it records every action it gets. */
export class FakeDesk implements DeskBackend {
  readonly log: DeskAction[] = [];
  readonly contexts: ActContext[] = [];
  screen: Uint8Array = CALCULATOR;
  windows: unknown[] = [CALC_WINDOW];
  /** Answers instead of the default, by action. */
  answers: Partial<Record<DeskActionType, DeskBackendResult>> = {};
  /** Runs before each action. */
  before: (action: DeskAction) => void = () => undefined;
  capabilities?: () => DeskProviderCapabilities;

  constructor(
    readonly kind: "x11" | "windows" = "x11",
    readonly actions: readonly DeskActionType[] = [
      "screenshot",
      "snapshot",
      "click",
      "type",
      "key",
      "scroll",
      "list_windows",
      "get",
    ],
  ) {
    this.capabilities = () => ({
      actions: [...actions],
      targetKinds: ["ref", "point", "window"],
      selectorPlatforms: [],
    });
  }

  /** What reached the desk and could change it. */
  get inputs(): DeskAction[] {
    return this.log.filter(
      ({ type }) => type !== "screenshot" && type !== "list_windows",
    );
  }

  async act(
    action: DeskAction,
    context: ActContext,
  ): Promise<DeskBackendResult> {
    this.before(action);
    this.log.push(action);
    this.contexts.push(context);
    const answer = this.answers[action.type];
    if (answer) return answer;
    if (action.type === "screenshot") {
      return { ok: true, screenshotPng: this.screen };
    }
    if (action.type === "list_windows") {
      // The fixtures are plain data; the desk contract's window type has the same fields.
      return { ok: true, windows: this.windows } as DeskBackendResult;
    }
    return { ok: true };
  }
}

export function word(
  text: string,
  x: number,
  y: number,
  w = text.length * 8,
  h = 12,
  confidence = 90,
): OcrWord {
  return { text, confidence, bounds: { x, y, w, h } };
}

export class FakeOcr implements OcrEngine {
  readonly version = "5.0.0";
  readonly regions: DeskBounds[] = [];
  error: Error | null = null;

  constructor(public words: OcrWord[] = []) {}

  async read(_image: Raster, region: DeskBounds): Promise<OcrWord[]> {
    this.regions.push(region);
    if (this.error) throw this.error;
    return this.words;
  }
}
