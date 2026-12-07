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

/** Words the engine is less sure of than this are left out. */
const MIN_CONFIDENCE = 40;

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
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    w: Math.max(...boxes.map((b) => b.x + b.w)) - x,
    h: Math.max(...boxes.map((b) => b.y + b.h)) - y,
  };
}

/** Read Tesseract's TSV output. Boxes are in the pixels of the OCR input. */
export function parseTsv(tsv: string): OcrWord[] {
  const words: OcrWord[] = [];
  for (const row of tsv.split("\n")) {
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

/** Of words read twice at the same place, keep the one the engine is surest of. */
export function mergeWords(words: readonly OcrWord[]): OcrWord[] {
  const kept: OcrWord[] = [];
  for (const word of [...words].sort((a, b) => b.confidence - a.confidence)) {
    const { x, y, w, h } = word.bounds;
    const known = kept.some(({ bounds: other }) => {
      const across = shared(x, w, other.x, other.w);
      const down = shared(y, h, other.y, other.h);
      return (
        across > 0 &&
        down > 0 &&
        across * down > Math.min(w * h, other.w * other.h) / 2
      );
    });
    if (!known) kept.push(word);
  }
  return kept;
}

/**
 * Group words into segments, in reading order. A word joins the segment that
 * ends to its left on the same line, unless the gap is wider than the text is
 * high.
 */
export function segmentsOf(words: readonly OcrWord[]): TextSegment[] {
  const groups: Array<{ words: OcrWord[]; bounds: DeskBounds }> = [];
  for (const word of [...words].sort((a, b) => a.bounds.x - b.bounds.x)) {
    const { x, y, w, h } = word.bounds;
    let nearest: (typeof groups)[number] | undefined;
    let nearestGap = Infinity;
    for (const group of groups) {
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
    }
    if (nearest) {
      nearest.words.push(word);
      nearest.bounds = union([nearest.bounds, word.bounds]);
    } else {
      groups.push({ words: [word], bounds: word.bounds });
    }
  }
  const segments: TextSegment[] = groups.map((group) => ({
    ...group,
    text: cleanText(group.words.map((word) => word.text).join(" ")),
  }));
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
): TextMatch[] {
  const wanted = comparable(text);
  if (wanted === "") return [];
  if (mode === "exact") {
    return segments
      .filter((segment) => comparable(segment.text) === wanted)
      .map(({ text: found, bounds }) => ({
        text: found,
        bounds,
        segment: found,
      }));
  }
  const needle = wanted.toLowerCase();
  const matches: TextMatch[] = [];
  for (const segment of segments) {
    // The words of each match so far: a needle found twice in the same
    // words is one place on the screen, not two.
    const seen = new Set<string>();
    // Where each word starts and ends in the joined, comparable text.
    let joined = "";
    const spans = segment.words.map((word) => {
      if (joined !== "") joined += " ";
      const start = joined.length;
      joined += comparable(word.text).toLowerCase();
      return { word, start, end: joined.length };
    });
    for (
      let at = joined.indexOf(needle);
      at !== -1;
      at = joined.indexOf(needle, at + needle.length)
    ) {
      const held = spans
        .filter((span) => span.start < at + needle.length && span.end > at)
        .map((span) => span.word);
      if (held.length === 0) continue;
      const key = held
        .map((word) => spans.findIndex((s) => s.word === word))
        .join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({
        text: cleanText(held.map((word) => word.text).join(" ")),
        bounds: union(held.map((word) => word.bounds)),
        segment: segment.text,
      });
    }
  }
  return matches;
}
