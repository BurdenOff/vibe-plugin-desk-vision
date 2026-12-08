/**
 * The OCR engine: the Tesseract 5 command line program (document 23), run
 * once per read.
 *
 * - It is started from an absolute path, without a shell, with a fixed
 *   argument list. Nothing from a workflow or from the screen is an argument.
 * - The picture goes in through standard input and the words come back
 *   through standard output, so no screen content is written to disk.
 * - It gets a minimal environment, and is killed when the action is cancelled,
 *   when it takes too long or when it answers too much.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import type { DeskBounds } from "@vibecontrols/plugin-sdk/desk";

import { crop, toPgm } from "./image.js";
import type { Raster } from "./png.js";
import {
  MAX_OCR_SEGMENTS,
  MAX_OCR_TOTAL_CHARS,
  MAX_OCR_WORDS,
  MAX_OCR_WORK_STEPS,
  MAX_TSV_ROWS,
  mergeWords,
  type OcrWord,
  parseTsv,
} from "./text.js";

/** Where the operating systems' Tesseract packages install the program. */
export const TESSERACT_PATHS: Readonly<Record<string, readonly string[]>> = {
  linux: ["/usr/bin/tesseract", "/usr/local/bin/tesseract"],
  darwin: ["/opt/homebrew/bin/tesseract", "/usr/local/bin/tesseract"],
  win32: ["C:\\Program Files\\Tesseract-OCR\\tesseract.exe"],
};

export const OCR_LIMITS = {
  /** One read. */
  timeoutMs: 30_000,
  /** The version and language check at start. */
  probeTimeoutMs: 10_000,
  /** Words of one read. */
  maxOutputBytes: 8 * 1024 * 1024,
  /** Pixels of the enlarged picture. */
  maxInputPixels: 36_000_000,
  /** A region up to this many screen pixels high is read as one line of text. */
  singleLineHeight: 40,
  /** Maximum parsed and merged words per read. */
  maxWords: MAX_OCR_WORDS,
  /** Maximum grouped line/block segments per read. */
  maxSegments: MAX_OCR_SEGMENTS,
  /** Maximum total output characters retained per read. */
  maxTotalChars: MAX_OCR_TOTAL_CHARS,
  /** Maximum TSV rows scanned per layout pass. */
  maxRows: MAX_TSV_ROWS,
  /** Maximum inner-loop comparison steps during OCR post-processing. */
  maxWorkSteps: MAX_OCR_WORK_STEPS,
} as const;

/**
 * Tesseract's page layouts. A window is read twice at the same time: as
 * scattered text (11), which finds labels anywhere, and as one block (6),
 * which finds single letters and digits. A word that only one of them finds
 * still counts, so a second match is not missed.
 */
const LAYOUTS = { line: ["7"], window: ["11", "6"] } as const;

const DEFAULT_LANGUAGES = "eng";
const LANGUAGES = /^[A-Za-z0-9_]{2,32}(?:\+[A-Za-z0-9_]{2,32}){0,7}$/;

export class OcrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OcrError";
  }
}

interface RunOptions {
  input?: Uint8Array;
  signal?: AbortSignal;
  timeoutMs: number;
  maxOutputBytes: number;
}

/** Windows needs its system folder to load libraries; nothing else is passed on. */
function childEnv(): Record<string, string> {
  const systemRoot = process.env["SystemRoot"];
  return {
    LC_ALL: "C.UTF-8",
    // More threads make small reads slower, not faster.
    OMP_THREAD_LIMIT: "1",
    ...(process.platform === "win32" && systemRoot
      ? { SystemRoot: systemRoot }
      : {}),
  };
}

/** Run the program and return its standard output. */
export function runProgram(
  path: string,
  args: readonly string[],
  options: RunOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new OcrError("cancelled"));
      return;
    }
    const child = spawn(path, [...args], {
      env: childEnv(),
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const parts: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error: OcrError | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) {
        child.kill("SIGKILL");
        reject(error);
      } else {
        resolve(Buffer.concat(parts));
      }
    };
    const onAbort = (): void => finish(new OcrError("cancelled"));
    const timer = setTimeout(
      () => finish(new OcrError("the OCR engine took too long")),
      options.timeoutMs,
    );
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", () =>
      finish(new OcrError("the OCR engine did not start")),
    );
    child.stdout.on("data", (part: Buffer) => {
      size += part.length;
      if (size > options.maxOutputBytes) {
        finish(new OcrError("the OCR engine answered too much"));
        return;
      }
      parts.push(part);
    });
    child.on("close", (code) =>
      finish(
        code === 0
          ? null
          : new OcrError("the OCR engine stopped with an error"),
      ),
    );
    // The engine may exit before it read everything; "close" reports that.
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? new Uint8Array(0));
  });
}

/** Reads the words in a part of an image. */
export interface OcrEngine {
  readonly version: string;
  read(
    image: Raster,
    region: DeskBounds,
    signal: AbortSignal,
    options?: OcrReadOptions,
  ): Promise<OcrWord[]>;
}

export interface OcrReadOptions {
  /** Image pixels per screen pixel of the capture (2 on a HiDPI display). Default 1. */
  pixelRatio?: number;
}

/** Screen text is small for an OCR engine, so the picture is enlarged: 3 times, or less for a large region. */
export function enlargement(region: DeskBounds): number {
  for (const factor of [3, 2]) {
    if (
      region.w * region.h * factor * factor <=
      OCR_LIMITS.maxInputPixels / 2
    ) {
      return factor;
    }
  }
  return 1;
}

export class TesseractEngine implements OcrEngine {
  constructor(
    readonly path: string,
    readonly version: string,
    readonly languages: string,
  ) {}

  async read(
    image: Raster,
    region: DeskBounds,
    signal: AbortSignal,
    options: OcrReadOptions = {},
  ): Promise<OcrWord[]> {
    if (region.w * region.h > OCR_LIMITS.maxInputPixels) {
      throw new OcrError("the region is too large to read");
    }
    const factor = enlargement(region);
    const input = toPgm(crop(image, region), factor);
    // The region is in image pixels; the line height is in screen pixels.
    const screenHeight = region.h / (options.pixelRatio ?? 1);
    const layouts =
      screenHeight <= OCR_LIMITS.singleLineHeight
        ? LAYOUTS.line
        : LAYOUTS.window;
    const stop = new AbortController();
    const combinedSignal = AbortSignal.any([signal, stop.signal]);
    const readings = await Promise.all(
      layouts.map(async (layout) => {
        const tsv = await runProgram(
          this.path,
          [
            "stdin",
            "stdout",
            "-l",
            this.languages,
            "--dpi",
            "300",
            "--psm",
            layout,
            "-c",
            "tessedit_create_tsv=1",
            // Sauvola: one threshold per neighbourhood. A window has light and
            // dark areas, and one threshold for all of it loses text.
            "-c",
            "thresholding_method=2",
          ],
          {
            input,
            signal: combinedSignal,
            timeoutMs: OCR_LIMITS.timeoutMs,
            maxOutputBytes: OCR_LIMITS.maxOutputBytes,
          },
        );
        return parseTsv(tsv.toString("utf8"), {
          signal: combinedSignal,
          maxWords: OCR_LIMITS.maxWords,
          maxRows: OCR_LIMITS.maxRows,
          maxTotalChars: OCR_LIMITS.maxTotalChars,
        });
      }),
      // One failed reading ends the other.
    ).finally(() => stop.abort());
    signal.throwIfAborted();
    return mergeWords(readings.flat(), {
      signal,
      maxWords: OCR_LIMITS.maxWords,
      maxWorkSteps: OCR_LIMITS.maxWorkSteps,
    }).map((word) => ({
      ...word,
      bounds: {
        x: region.x + Math.floor(word.bounds.x / factor),
        y: region.y + Math.floor(word.bounds.y / factor),
        w: Math.max(1, Math.round(word.bounds.w / factor)),
        h: Math.max(1, Math.round(word.bounds.h / factor)),
      },
    }));
  }
}

export interface FindTesseractOptions {
  /** `desk-vision.tesseract`, set by the machine's owner. */
  configuredPath?: string;
  /** `desk-vision.languages`, set by the machine's owner. */
  languages?: string;
  /** Tests only. */
  platform?: string;
}

export type FoundTesseract =
  { ok: true; engine: TesseractEngine } | { ok: false; reason: string };

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Find a Tesseract 5 with the wanted languages. Never searches PATH. */
export async function findTesseract(
  options: FindTesseractOptions = {},
): Promise<FoundTesseract> {
  const languages = options.languages ?? DEFAULT_LANGUAGES;
  if (!LANGUAGES.test(languages)) {
    return {
      ok: false,
      reason: "desk-vision.languages is not a language list",
    };
  }
  const { configuredPath } = options;
  if (configuredPath !== undefined && !isAbsolute(configuredPath)) {
    return {
      ok: false,
      reason: "desk-vision.tesseract must be an absolute path",
    };
  }
  const paths =
    configuredPath !== undefined
      ? [configuredPath]
      : (TESSERACT_PATHS[options.platform ?? process.platform] ?? []);
  const path = paths.find(isProgram);
  if (path === undefined) {
    return { ok: false, reason: "Tesseract is not installed" };
  }
  const probe = {
    timeoutMs: OCR_LIMITS.probeTimeoutMs,
    maxOutputBytes: 64 * 1024,
  };
  try {
    const version = /^tesseract v?(\d+\.\d+[\w.-]{0,32})/m.exec(
      (await runProgram(path, ["--version"], probe)).toString("utf8"),
    )?.[1];
    if (!version?.startsWith("5.")) {
      return { ok: false, reason: "Tesseract 5 is needed" };
    }
    const installed = (await runProgram(path, ["--list-langs"], probe))
      .toString("utf8")
      .split(/\r?\n/);
    const missing = languages.split("+").filter((l) => !installed.includes(l));
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `Tesseract has no data for: ${missing.join(", ")}`,
      };
    }
    return { ok: true, engine: new TesseractEngine(path, version, languages) };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "Tesseract did not answer",
    };
  }
}
