/**
 * Text read from pixels: turning Tesseract's word boxes into the pieces of
 * text a person sees, and matching a `text` target against them.
 *
 * The text comes from whatever is on the screen, so it is untrusted (document
 * 26, DR11). It is cleaned of control and invisible characters and capped
 * here, it only ever leaves in the result fields that the desk guard marks
 * `UNTRUSTED`, and it is never put in an error message or a log line.
 */
import type { DeskBounds } from "@vibecontrols/plugin-sdk/desk";

/** One word as the OCR engine reports it. */
export interface OcrWord {
  text: string;
  /** 0 to 100. */
  confidence: number;
  bounds: DeskBounds;
}

/** Words that stand together on a line: a label, a button caption, a menu entry. */
export interface TextSegment {
  text: string;
  bounds: DeskBounds;
  words: readonly OcrWord[];
}

export interface TextMatch {
  /** The text found (for `contains`, the words that hold it). */
  text: string;
  bounds: DeskBounds;
  /** The whole segment the match is part of. */
  segment: string;
}

/** Longest text of one match or segment that leaves the desk. */
export const MAX_SEGMENT_CHARS = 1_000;

/** Maximum OCR words parsed or merged in one read. */
export const MAX_OCR_WORDS = 4_000;

/** Maximum grouped line/block segments produced in one read. */
export const MAX_OCR_SEGMENTS = 1_500;

/** Maximum text matches returned from a single search. */
export const MAX_TEXT_MATCHES = 500;

/** Maximum total characters retained across parsed words or grouped segments. */
export const MAX_OCR_TOTAL_CHARS = 256_000;

/** Maximum TSV rows scanned in one OCR read. */
export const MAX_TSV_ROWS = 50_000;

/** Maximum inner-loop comparison/matching steps allowed per OCR post-processing call. */
export const MAX_OCR_WORK_STEPS = 250_000;

/** Raised when OCR post-processing exceeds its configured work or output budget. */
export class OcrBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OcrBudgetError";
  }
}

export interface TextWorkOptions {
  signal?: AbortSignal;
  maxWords?: number;
  maxSegments?: number;
  maxMatches?: number;
  maxTotalChars?: number;
  maxRows?: number;
  maxWorkSteps?: number;
}

/** Words the engine is less sure of than this are left out. */
const MIN_CONFIDENCE = 40;

/** Spatial grid cell size (in pixels) for word deduplication. */
const MERGE_CELL_SIZE = 64;
const MAX_CELLS_PER_WORD = 64;

/** Vertical band size (in pixels) for grouping words into segments. */
const SEGMENT_BAND_HEIGHT = 32;
const MAX_BANDS_PER_GROUP = 16;

function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    signal.throwIfAborted();
  }
}

function chargeWork(
  steps: number,
  maxSteps: number,
  signal: AbortSignal | undefined,
): void {
  if ((steps & 0xff) === 0) checkAbort(signal);
  if (steps > maxSteps) {
    throw new OcrBudgetError(
      "the OCR text processing budget was exceeded; give the target a smaller region",
    );
  }
}

/**
 * Control, format (zero-width, bidirectional), private-use and unassigned
 * characters, which a person at the screen cannot see.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu;

/** Screen text as it may leave the desk: visible characters, single spaces, capped. */
export function cleanText(text: string, max = MAX_SEGMENT_CHARS): string {
  const clean = text.replace(/\s+/gu, " ").replace(INVISIBLE, "").trim();
  // Cut by code points, so no character is split into a lone surrogate.
  return clean.length <= max ? clean : Array.from(clean).slice(0, max).join("");
}

/**
 * Lines of screen text as one value, one line each, capped as a whole at
 * {@link MAX_SEGMENT_CHARS} like a single segment. Each line is cleaned
 * already; this keeps a large area full of text to the same bound.
 */
export function cleanLines(lines: readonly string[]): string {
  const joined = lines.join("\n");
  return joined.length <= MAX_SEGMENT_CHARS
    ? joined
    : Array.from(joined).slice(0, MAX_SEGMENT_CHARS).join("");
}

/** The form two texts are compared in: typographic quotes, dashes and ligatures are plain. */
export function comparable(text: string): string {
  return cleanText(text.normalize("NFKC"))
    .replace(/[\u2018\u2019\u201b\u2032]/gu, "'")
    .replace(/[\u201c\u201d\u201f\u2033]/gu, '"')
    .replace(/[\u2010-\u2015\u2212]/gu, "-");
}

function union(boxes: readonly DeskBounds[]): DeskBounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of boxes) {
    if (box.x < minX) minX = box.x;
    if (box.y < minY) minY = box.y;
    const right = box.x + box.w;
    const bottom = box.y + box.h;
    if (right > maxX) maxX = right;
    if (bottom > maxY) maxY = bottom;
  }
  return {
    x: minX,
    y: minY,
    w: maxX - minX,
    h: maxY - minY,
  };
}

/** Read Tesseract's TSV output. Boxes are in the pixels of the OCR input. */
export function parseTsv(
  tsv: string,
  options: TextWorkOptions = {},
): OcrWord[] {
  const maxWords = options.maxWords ?? MAX_OCR_WORDS;
  const maxRows = options.maxRows ?? MAX_TSV_ROWS;
  const maxTotalChars = options.maxTotalChars ?? MAX_OCR_TOTAL_CHARS;
  const { signal } = options;

  const words: OcrWord[] = [];
  let rows = 0;
  let totalChars = 0;
  let start = 0;

  while (start <= tsv.length) {
    const end = tsv.indexOf("\n", start);
    const row = end === -1 ? tsv.slice(start) : tsv.slice(start, end);
    start = end === -1 ? tsv.length + 1 : end + 1;

    rows++;
    if ((rows & 0xff) === 0) checkAbort(signal);
    if (rows > maxRows) {
      throw new OcrBudgetError(
        "the OCR engine returned too many rows; give the target a smaller region",
      );
    }
    if (row.length === 0) continue;

    const cells = row.split("\t");
    // Level 5 is a word; the text is the last cell.
    if (cells.length < 12 || cells[0] !== "5") continue;
    const numbers = cells.slice(1, 11).map(Number);
    if (numbers.some((n) => !Number.isFinite(n))) continue;
    const [x, y, w, h, confidence] = numbers.slice(5);
    const text = cleanText(cells.slice(11).join(" "));
    if (text === "" || confidence! < MIN_CONFIDENCE || w! < 1 || h! < 1) {
      continue;
    }
    if (words.length >= maxWords) {
      throw new OcrBudgetError(
        "the OCR engine returned too many words; give the target a smaller region",
      );
    }
    totalChars += text.length;
    if (totalChars > maxTotalChars) {
      throw new OcrBudgetError(
        "the OCR engine returned too much text; give the target a smaller region",
      );
    }
    words.push({
      text,
      confidence: confidence!,
      bounds: { x: x!, y: y!, w: w!, h: h! },
    });
  }
  return words;
}

/** How many pixels two spans share; negative is the gap between them. */
const shared = (a: number, aLength: number, b: number, bLength: number) =>
  Math.min(a + aLength, b + bLength) - Math.max(a, b);

function overlapsHalf(a: DeskBounds, b: DeskBounds): boolean {
  const across = shared(a.x, a.w, b.x, b.w);
  const down = shared(a.y, a.h, b.y, b.h);
  return (
    across > 0 && down > 0 && across * down > Math.min(a.w * a.h, b.w * b.h) / 2
  );
}

/** Of words read twice at the same place, keep the one the engine is surest of. */
export function mergeWords(
  words: readonly OcrWord[],
  options: TextWorkOptions = {},
): OcrWord[] {
  const maxWords = options.maxWords ?? MAX_OCR_WORDS;
  const maxWorkSteps = options.maxWorkSteps ?? MAX_OCR_WORK_STEPS;
  const { signal } = options;

  checkAbort(signal);
  if (words.length > maxWords * 2) {
    throw new OcrBudgetError(
      "the OCR engine returned too many words to merge; give the target a smaller region",
    );
  }

  const kept: OcrWord[] = [];
  const grid = new Map<string, OcrWord[]>();
  const large: OcrWord[] = [];
  const seen = new Set<OcrWord>();
  let steps = 0;

  const sorted = [...words].sort((a, b) => b.confidence - a.confidence);
  for (const word of sorted) {
    chargeWork(++steps, maxWorkSteps, signal);
    const { x, y, w, h } = word.bounds;
    const minCx = Math.floor(x / MERGE_CELL_SIZE);
    const maxCx = Math.floor((x + w) / MERGE_CELL_SIZE);
    const minCy = Math.floor(y / MERGE_CELL_SIZE);
    const maxCy = Math.floor((y + h) / MERGE_CELL_SIZE);
    const cellCount = (maxCx - minCx + 1) * (maxCy - minCy + 1);

    let known = false;
    seen.clear();

    if (cellCount <= MAX_CELLS_PER_WORD) {
      for (let cy = minCy; cy <= maxCy && !known; cy++) {
        for (let cx = minCx; cx <= maxCx && !known; cx++) {
          const bucket = grid.get(`${cx},${cy}`);
          if (!bucket) continue;
          for (const other of bucket) {
            if (seen.has(other)) continue;
            seen.add(other);
            chargeWork(++steps, maxWorkSteps, signal);
            if (overlapsHalf(word.bounds, other.bounds)) {
              known = true;
              break;
            }
          }
        }
      }
      if (!known) {
        for (const other of large) {
          chargeWork(++steps, maxWorkSteps, signal);
          if (overlapsHalf(word.bounds, other.bounds)) {
            known = true;
            break;
          }
        }
      }
    } else {
      for (const other of kept) {
        chargeWork(++steps, maxWorkSteps, signal);
        if (overlapsHalf(word.bounds, other.bounds)) {
          known = true;
          break;
        }
      }
    }

    if (known) continue;
    if (kept.length >= maxWords) {
      throw new OcrBudgetError(
        "the OCR engine returned too many distinct words; give the target a smaller region",
      );
    }
    kept.push(word);
    if (cellCount <= MAX_CELLS_PER_WORD) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        for (let cx = minCx; cx <= maxCx; cx++) {
          const key = `${cx},${cy}`;
          const bucket = grid.get(key);
          if (bucket) bucket.push(word);
          else grid.set(key, [word]);
        }
      }
    } else {
      large.push(word);
    }
  }
  return kept;
}

/**
 * Group words into segments, in reading order. A word joins the segment that
 * ends to its left on the same line, unless the gap is wider than the text is
 * high.
 */
export function segmentsOf(
  words: readonly OcrWord[],
  options: TextWorkOptions = {},
): TextSegment[] {
  const maxWords = options.maxWords ?? MAX_OCR_WORDS;
  const maxSegments = options.maxSegments ?? MAX_OCR_SEGMENTS;
  const maxTotalChars = options.maxTotalChars ?? MAX_OCR_TOTAL_CHARS;
  const maxWorkSteps = options.maxWorkSteps ?? MAX_OCR_WORK_STEPS;
  const { signal } = options;

  checkAbort(signal);
  if (words.length > maxWords) {
    throw new OcrBudgetError(
      "too many OCR words to group into segments; give the target a smaller region",
    );
  }

  interface Group {
    words: OcrWord[];
    bounds: DeskBounds;
    minBand: number;
    maxBand: number;
    isTall: boolean;
  }

  const groups: Group[] = [];
  const bands = new Map<number, Group[]>();
  const tallGroups: Group[] = [];
  const checked = new Set<Group>();
  let steps = 0;

  const indexGroup = (group: Group): void => {
    const minBand = Math.floor(group.bounds.y / SEGMENT_BAND_HEIGHT);
    const maxBand = Math.floor(
      (group.bounds.y + group.bounds.h) / SEGMENT_BAND_HEIGHT,
    );
    const span = maxBand - minBand + 1;
    if (span > MAX_BANDS_PER_GROUP) {
      if (!group.isTall) {
        group.isTall = true;
        tallGroups.push(group);
      }
      group.minBand = minBand;
      group.maxBand = maxBand;
      return;
    }
    const start = group.minBand;
    const end = group.maxBand;
    for (let b = minBand; b <= maxBand; b++) {
      if (start <= end && b >= start && b <= end) continue;
      const bucket = bands.get(b);
      if (bucket) bucket.push(group);
      else bands.set(b, [group]);
    }
    group.minBand = minBand;
    group.maxBand = maxBand;
  };

  for (const word of [...words].sort((a, b) => a.bounds.x - b.bounds.x)) {
    chargeWork(++steps, maxWorkSteps, signal);
    const { x, y, w, h } = word.bounds;
    const minBand = Math.floor(y / SEGMENT_BAND_HEIGHT);
    const maxBand = Math.floor((y + h) / SEGMENT_BAND_HEIGHT);
    let nearest: Group | undefined;
    let nearestGap = Infinity;

    const consider = (group: Group): void => {
      chargeWork(++steps, maxWorkSteps, signal);
      const { bounds } = group;
      const gap = -shared(x, w, bounds.x, bounds.w);
      if (
        gap <= Math.max(h, bounds.h) &&
        gap < nearestGap &&
        shared(y, h, bounds.y, bounds.h) >= Math.min(h, bounds.h) / 2
      ) {
        nearest = group;
        nearestGap = gap;
      }
    };

    if (maxBand - minBand + 1 <= MAX_BANDS_PER_GROUP) {
      checked.clear();
      for (let b = minBand; b <= maxBand; b++) {
        const bucket = bands.get(b);
        if (!bucket) continue;
        for (const group of bucket) {
          if (checked.has(group)) continue;
          checked.add(group);
          consider(group);
        }
      }
      for (const group of tallGroups) {
        if (checked.has(group)) continue;
        checked.add(group);
        consider(group);
      }
    } else {
      for (const group of groups) {
        consider(group);
      }
    }

    if (nearest) {
      nearest.words.push(word);
      nearest.bounds = union([nearest.bounds, word.bounds]);
      indexGroup(nearest);
    } else {
      if (groups.length >= maxSegments) {
        throw new OcrBudgetError(
          "too many OCR text segments on the screen; give the target a smaller region",
        );
      }
      const group: Group = {
        words: [word],
        bounds: word.bounds,
        minBand: 1,
        maxBand: 0,
        isTall: false,
      };
      groups.push(group);
      indexGroup(group);
    }
  }

  let totalChars = 0;
  const segments: TextSegment[] = [];
  for (const group of groups) {
    chargeWork(++steps, maxWorkSteps, signal);
    const text = cleanText(group.words.map((word) => word.text).join(" "));
    totalChars += text.length;
    if (totalChars > maxTotalChars) {
      throw new OcrBudgetError(
        "the OCR output is too large; give the target a smaller region",
      );
    }
    segments.push({
      words: group.words,
      bounds: group.bounds,
      text,
    });
  }
  // Reading order: segments whose centres are within half a line are one row.
  const rows = [...segments].sort(
    (a, b) => a.bounds.y + a.bounds.h / 2 - (b.bounds.y + b.bounds.h / 2),
  );
  const ordered: TextSegment[] = [];
  let row: TextSegment[] = [];
  let rowCentre = 0;
  const flush = (): void => {
    row.sort((a, b) => a.bounds.x - b.bounds.x);
    ordered.push(...row);
    row = [];
  };
  for (const segment of rows) {
    chargeWork(++steps, maxWorkSteps, signal);
    const centre = segment.bounds.y + segment.bounds.h / 2;
    if (row.length > 0 && centre - rowCentre > segment.bounds.h / 2) flush();
    if (row.length === 0) rowCentre = centre;
    row.push(segment);
  }
  flush();
  return ordered;
}

/**
 * Match a text target.
 *
 * - `exact`: the whole segment is the text, letter case included. "Save" does
 *   not match a "Save as" button.
 * - `contains`: the text is part of a segment, in any letter case. The match
 *   covers only the words that hold it.
 */
export function matchText(
  segments: readonly TextSegment[],
  text: string,
  mode: "exact" | "contains",
  options: TextWorkOptions = {},
): TextMatch[] {
  const maxMatches = options.maxMatches ?? MAX_TEXT_MATCHES;
  const maxWorkSteps = options.maxWorkSteps ?? MAX_OCR_WORK_STEPS;
  const { signal } = options;

  checkAbort(signal);
  const wanted = comparable(text);
  if (wanted === "") return [];
  let steps = 0;

  if (mode === "exact") {
    const matches: TextMatch[] = [];
    for (const segment of segments) {
      chargeWork(++steps, maxWorkSteps, signal);
      if (comparable(segment.text) !== wanted) continue;
      if (matches.length >= maxMatches) {
        throw new OcrBudgetError(
          "too many text matches on the screen; give the target a smaller region",
        );
      }
      matches.push({
        text: segment.text,
        bounds: segment.bounds,
        segment: segment.text,
      });
    }
    return matches;
  }

  const needle = wanted.toLowerCase();
  const matches: TextMatch[] = [];
  for (const segment of segments) {
    chargeWork(++steps, maxWorkSteps, signal);
    // The words of each match so far: a needle found twice in the same
    // words is one place on the screen, not two.
    const seen = new Set<string>();
    // Where each word starts and ends in the joined, comparable text.
    let joined = "";
    const spans: Array<{ word: OcrWord; start: number; end: number }> = [];
    for (const word of segment.words) {
      chargeWork(++steps, maxWorkSteps, signal);
      if (joined !== "") joined += " ";
      const start = joined.length;
      joined += comparable(word.text).toLowerCase();
      spans.push({ word, start, end: joined.length });
    }
    let spanCursor = 0;
    for (
      let at = joined.indexOf(needle);
      at !== -1;
      at = joined.indexOf(needle, at + needle.length)
    ) {
      chargeWork(++steps, maxWorkSteps, signal);
      const matchEnd = at + needle.length;
      while (spanCursor < spans.length && spans[spanCursor]!.end <= at) {
        spanCursor++;
      }
      let first = -1;
      let last = -1;
      for (
        let i = spanCursor;
        i < spans.length && spans[i]!.start < matchEnd;
        i++
      ) {
        chargeWork(++steps, maxWorkSteps, signal);
        if (spans[i]!.end > at) {
          if (first === -1) first = i;
          last = i;
        }
      }
      if (first === -1) continue;
      const key = `${first},${last}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (matches.length >= maxMatches) {
        throw new OcrBudgetError(
          "too many text matches on the screen; give the target a smaller region",
        );
      }
      const held = spans.slice(first, last + 1).map((span) => span.word);
      matches.push({
        text: cleanText(held.map((word) => word.text).join(" ")),
        bounds: union(held.map((word) => word.bounds)),
        segment: segment.text,
      });
    }
  }
  return matches;
}
