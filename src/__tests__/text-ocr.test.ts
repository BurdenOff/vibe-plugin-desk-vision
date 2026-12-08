import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import {
  enlargement,
  findTesseract,
  OCR_LIMITS,
  OcrError,
  runProgram,
  TESSERACT_PATHS,
} from "../ocr.js";
import { decodePng } from "../png.js";
import {
  cleanText,
  comparable,
  MAX_OCR_WORDS,
  matchText,
  mergeWords,
  OcrBudgetError,
  parseTsv,
  segmentsOf,
} from "../text.js";
import {
  blank,
  CALCULATOR,
  CALCULATOR_77,
  LIMITS,
  tempDir,
  WINDOW,
  word,
} from "./helpers.js";

const signal = new AbortController().signal;

describe("text", () => {
  test("drops characters a person cannot see", () => {
    expect(cleanText(" Sa​ve‮ \n now\u0000 ")).toBe("Save now");
    expect(cleanText("x".repeat(5000))).toHaveLength(1000);
    // The cap never splits a character into a lone surrogate.
    const capped = cleanText(`${"x".repeat(999)}\u{1F600}y`);
    expect(Array.from(capped)).toHaveLength(1000);
    expect(capped.endsWith("\u{1F600}")).toBe(true);
    expect(comparable("“Don’t” – ﬁle")).toBe('"Don\'t" - file');
  });

  test("parses Tesseract's TSV", () => {
    const row = (...cells: Array<string | number>) => cells.join("\t");
    const tsv = [
      row(
        "level",
        "page_num",
        "block_num",
        "par_num",
        "line_num",
        "word_num",
        "left",
        "top",
        "width",
        "height",
        "conf",
        "text",
      ),
      row(1, 1, 0, 0, 0, 0, 0, 0, 100, 100, -1, ""),
      row(5, 1, 1, 1, 1, 1, 10, 20, 30, 12, 96.5, "Save"),
      row(5, 1, 1, 1, 1, 2, 50, 20, 30, 12, 12, "noise"),
      row(5, 1, 1, 1, 1, 3, 50, 20, 30, 12, 95, " "),
      row(5, 1, 1, 1, 1, 4, "x", 20, 30, 12, 95, "bad"),
      row(5, 1, 1, 1, 1, 5, 50, 20, 0, 12, 95, "flat"),
      row(5, 1),
    ].join("\n");
    expect(parseTsv(tsv)).toEqual([
      {
        text: "Save",
        confidence: 96.5,
        bounds: { x: 10, y: 20, w: 30, h: 12 },
      },
    ]);
  });

  test("merges two readings of the same words", () => {
    const merged = mergeWords([
      word("Sawe", 10, 10, 32, 12, 50),
      word("Save", 11, 10, 32, 12, 95),
      word("as", 48, 12, 16, 10, 60),
    ]);
    expect(merged.map((w) => w.text)).toEqual(["Save", "as"]);
  });

  test("groups words into labels, in reading order", () => {
    const segments = segmentsOf([
      word("Cancel", 200, 101),
      word("as", 47, 103, 16, 9),
      word("Title", 10, 10),
      word("Save", 10, 100),
      word("Below", 10, 116),
    ]);
    expect(segments.map((s) => s.text)).toEqual([
      "Title",
      "Save as",
      "Cancel",
      "Below",
    ]);
    expect(segments[1]!.bounds).toEqual({ x: 10, y: 100, w: 53, h: 12 });
    expect(segmentsOf([])).toEqual([]);
  });

  test("exact takes the whole label, contains a part of it", () => {
    const segments = segmentsOf([
      word("Save", 10, 10),
      word("Save", 10, 50),
      word("as", 47, 50),
    ]);
    expect(matchText(segments, "Save", "exact").map((m) => m.bounds.y)).toEqual(
      [10],
    );
    expect(matchText(segments, "save", "exact")).toEqual([]);
    expect(matchText(segments, "​", "exact")).toEqual([]);
    expect(matchText(segments, "SAVE", "contains")).toHaveLength(2);
    // A word that holds the text twice is still one place.
    const twice = matchText(
      segmentsOf([word("Username/Name", 0, 10)]),
      "name",
      "contains",
    );
    expect(twice).toHaveLength(1);
    expect(matchText(segments, "ve a", "contains")).toEqual([
      {
        text: "Save as",
        segment: "Save as",
        bounds: { x: 10, y: 50, w: 53, h: 12 },
      },
    ]);
  });

  test("enforces OCR word, segment, match, output, and work budgets and honours abort", () => {
    const tsvRow = (i: number, text = "w") =>
      `5\t1\t1\t1\t1\t${i}\t${(i % 50) * 20}\t${Math.floor(i / 50) * 20}\t15\t12\t95\t${text}`;

    // parseTsv bounds words, rows, total chars, and checks abort.
    const manyRows = Array.from({ length: 12 }, (_, i) => tsvRow(i)).join("\n");
    expect(() => parseTsv(manyRows, { maxWords: 5 })).toThrow(OcrBudgetError);
    expect(() => parseTsv(manyRows, { maxRows: 5 })).toThrow(OcrBudgetError);
    expect(() =>
      parseTsv(
        Array.from({ length: 5 }, (_, i) => tsvRow(i, "abcdefghij")).join("\n"),
        { maxTotalChars: 25 },
      ),
    ).toThrow(OcrBudgetError);
    expect(() =>
      parseTsv(Array.from({ length: 300 }, (_, i) => tsvRow(i)).join("\n"), {
        signal: AbortSignal.abort(new Error("aborted-parse")),
      }),
    ).toThrow("aborted-parse");

    // mergeWords bounds distinct words, work steps, and handles oversized boxes.
    const distinctWords = Array.from({ length: 20 }, (_, i) =>
      word(`w${i}`, i * 100, 10, 20, 12, 90),
    );
    expect(() => mergeWords(distinctWords, { maxWords: 5 })).toThrow(
      OcrBudgetError,
    );
    expect(() => mergeWords(distinctWords, { maxWorkSteps: 5 })).toThrow(
      OcrBudgetError,
    );
    expect(() =>
      mergeWords(distinctWords, {
        signal: AbortSignal.abort(new Error("aborted-merge")),
      }),
    ).toThrow("aborted-merge");
    // Oversized box falls back cleanly without breaking overlap deduplication.
    const giant = word("Giant", 0, 0, 2000, 2000, 95);
    const inside = word("Small", 10, 10, 20, 12, 50);
    expect(mergeWords([giant, inside]).map((w) => w.text)).toEqual(["Giant"]);

    // segmentsOf bounds words, segments, output chars, work steps, and tall boxes.
    expect(() => segmentsOf(distinctWords, { maxWords: 5 })).toThrow(
      OcrBudgetError,
    );
    expect(() => segmentsOf(distinctWords, { maxSegments: 5 })).toThrow(
      OcrBudgetError,
    );
    expect(() => segmentsOf(distinctWords, { maxTotalChars: 10 })).toThrow(
      OcrBudgetError,
    );
    expect(() => segmentsOf(distinctWords, { maxWorkSteps: 5 })).toThrow(
      OcrBudgetError,
    );
    expect(() =>
      segmentsOf(distinctWords, {
        signal: AbortSignal.abort(new Error("aborted-seg")),
      }),
    ).toThrow("aborted-seg");
    const tall = segmentsOf([
      word("Tall", 10, 10, 20, 800),
      word("Next", 40, 10, 20, 800),
    ]);
    expect(tall).toHaveLength(1);
    expect(tall[0]!.text).toBe("Tall Next");

    // matchText bounds matches and work steps in both exact and contains modes.
    const repeatedSegments = segmentsOf(
      Array.from({ length: 20 }, (_, i) => word("Save", 10, i * 40)),
    );
    expect(() =>
      matchText(repeatedSegments, "Save", "exact", { maxMatches: 5 }),
    ).toThrow(OcrBudgetError);
    expect(() =>
      matchText(repeatedSegments, "Save", "contains", { maxMatches: 5 }),
    ).toThrow(OcrBudgetError);
    expect(() =>
      matchText(repeatedSegments, "Save", "contains", { maxWorkSteps: 5 }),
    ).toThrow(OcrBudgetError);
    expect(() =>
      matchText(repeatedSegments, "Save", "exact", {
        signal: AbortSignal.abort(new Error("aborted-match")),
      }),
    ).toThrow("aborted-match");

    // Default MAX_OCR_WORDS cap is enforced.
    expect(OCR_LIMITS.maxWords).toBe(MAX_OCR_WORDS);
  });
});

/** A stand-in for the Tesseract program. */
function program(script: string): string {
  const path = join(tempDir(), "tesseract");
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

const FAKE = (version: string, read: string) =>
  program(`case "$1" in
--version) echo "tesseract ${version}";;
--list-langs) printf 'List of available languages (2):\\neng\\nosd\\n';;
*) ${read};;
esac`);

describe("the OCR program", () => {
  const run = (script: string, options = {}) =>
    runProgram(program(script), [], {
      timeoutMs: 5_000,
      maxOutputBytes: 1_000,
      ...options,
    });

  test("gets the picture on stdin and a minimal environment", async () => {
    process.env["DESK_VISION_TEST_SECRET"] = "leak";
    try {
      const out = await run("cat; env", { input: Buffer.from("pixels ") });
      expect(out.toString()).toStartWith("pixels ");
      expect(out.toString()).toContain("OMP_THREAD_LIMIT=1");
      expect(out.toString()).not.toContain("leak");
    } finally {
      delete process.env["DESK_VISION_TEST_SECRET"];
    }
  });

  test("is stopped when it takes too long, answers too much, fails or is cancelled", async () => {
    await expect(run("exec sleep 9", { timeoutMs: 50 })).rejects.toThrow(
      "took too long",
    );
    await expect(run("exec yes")).rejects.toThrow("answered too much");
    await expect(run("exit 3")).rejects.toThrow("stopped with an error");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(
      run("exec sleep 9", { signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    await expect(
      run("exec sleep 9", { signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    await expect(
      runProgram("/nonexistent/tesseract", [], {
        timeoutMs: 1_000,
        maxOutputBytes: 10,
      }),
    ).rejects.toThrow(OcrError);
  });

  test("is found only at a known or configured place, as version 5 with the languages", async () => {
    const reason = async (options: Parameters<typeof findTesseract>[0]) => {
      const found = await findTesseract(options);
      return found.ok ? "found" : found.reason;
    };
    const good = FAKE("5.3.4", "true");
    expect(await reason({ configuredPath: good })).toBe("found");
    expect(await reason({ configuredPath: "tesseract" })).toContain("absolute");
    expect(await reason({ configuredPath: tempDir() })).toContain(
      "not installed",
    );
    expect(await reason({ platform: "plan9" })).toContain("not installed");
    expect(await reason({ configuredPath: FAKE("4.1.1", "true") })).toContain(
      "Tesseract 5",
    );
    expect(await reason({ configuredPath: good, languages: "deu" })).toContain(
      "no data for: deu",
    );
    expect(
      await reason({ configuredPath: good, languages: "--psm 0" }),
    ).toContain("not a language list");
    expect(await reason({ configuredPath: program("exit 1") })).toContain(
      "stopped with an error",
    );
  });

  test("reads a window twice and a line once, and returns screen positions", async () => {
    const line = (psm: string, x: number, text: string) =>
      `[ "$8" = ${psm} ] && printf '5\\t1\\t1\\t1\\t1\\t1\\t${x}\\t60\\t30\\t36\\t90\\t${text}\\n'`;
    const found = await findTesseract({
      configuredPath: FAKE(
        "5.5.0",
        `cat >/dev/null; ${line("11", 30, "Save")}; ${line("6", 300, "7")}; ${line("7", 30, "line")}; true`,
      ),
    });
    if (!found.ok) throw new Error(found.reason);
    const image = blank(400, 300);
    const read = async (h: number) =>
      (
        await found.engine.read(image, { x: 100, y: 50, w: 200, h }, signal)
      ).map((w) => [w.text, w.bounds]);
    expect(await read(100)).toEqual([
      ["Save", { x: 110, y: 70, w: 10, h: 12 }],
      ["7", { x: 200, y: 70, w: 10, h: 12 }],
    ]);
    expect(await read(30)).toEqual([["line", { x: 110, y: 70, w: 10, h: 12 }]]);
    // On a HiDPI capture a line is twice as many image pixels high.
    const hidpi = await found.engine.read(
      image,
      { x: 100, y: 50, w: 200, h: 60 },
      signal,
      { pixelRatio: 2 },
    );
    expect(hidpi.map((w) => w.text)).toEqual(["line"]);
    await expect(
      found.engine.read(image, { x: 0, y: 0, w: 9000, h: 9000 }, signal),
    ).rejects.toThrow("too large");
  });

  test("enlarges less when the region is large", () => {
    const factor = (w: number, h: number) => enlargement({ x: 0, y: 0, w, h });
    expect(factor(400, 500)).toBe(3);
    expect(factor(1920, 1080)).toBe(2);
    expect(factor(3840, 2160)).toBe(1);
    expect(OCR_LIMITS.maxInputPixels).toBeGreaterThanOrEqual(7680 * 4320);
  });
});

// `boff sanity` skips these where Tesseract is not installed; the PR check's
// own job sets TESSERACT_REQUIRED=1, so a missing program fails there.
const installed = (TESSERACT_PATHS[process.platform] ?? []).some(existsSync);
describe.if(installed || process.env["TESSERACT_REQUIRED"] === "1")(
  "the real Tesseract 5 on the golden screenshots",
  () => {
    const segments = async (file: Uint8Array) => {
      const found = await findTesseract();
      if (!found.ok) throw new Error(found.reason);
      return segmentsOf(
        await found.engine.read(decodePng(file, LIMITS), WINDOW, signal),
      );
    };

    test("reads labels and single digits", async () => {
      const found = await segments(CALCULATOR);
      for (const text of ["mod", "7", "8", "9", "4", "5", "6"]) {
        expect(matchText(found, text, "exact")).toHaveLength(1);
      }
      const [seven] = matchText(found, "7", "exact");
      expect(
        Math.abs(seven!.bounds.x + seven!.bounds.w / 2 - 825),
      ).toBeLessThan(3);
    }, 30_000);

    test("reads the display", async () => {
      expect(
        matchText(await segments(CALCULATOR_77), "77", "contains"),
      ).toHaveLength(1);
    }, 30_000);
  },
);
