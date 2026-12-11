/**
 * Image targets: find a small picture on the screen by normalised
 * cross-correlation (NCC).
 *
 * 1. Both images are shrunk until the picture is only a few pixels wide, and
 *    the picture is compared with every position of the small screen. Flat
 *    and much fainter areas are skipped, which is most of a desktop. A copy
 *    of the picture rarely lines up with the shrunk grid, so the picture is
 *    shrunk from several starting points ("phases") and each is compared:
 *    a missed copy would turn "two places match" into a click.
 * 2. Each good position is moved to the best pixel around it, first on the
 *    shrunk screen and then at full size, so the result is exact to the pixel.
 * 3. At full size the score is taken over red, green and blue together, so a
 *    red and a green icon of the same brightness are not the same picture.
 *
 * The expected scale is tried first, then the usual display scales. The first
 * scale with a match wins, so a match at the right size is never mixed with
 * one at another size.
 *
 * A caller that will act on the one match it finds asks the search to prove
 * that match unique (`proveUnique`). The search then goes on through every
 * other scale, and a match at another scale that is not in the same place
 * counts as a second match. A look-alike drawn at a size tried earlier can then
 * no longer hide the real target and pass the one-match check. A scale left
 * out because the comparison budget ran out marks the result crowded, so such
 * a caller refuses to act rather than trust an unproven match.
 *
 * Preparing the picture (resizing it and building its shrunk copies) is
 * charged to the same comparison budget as the comparisons, so a very large
 * picture cannot hold the event loop with work the budget does not see.
 */
import type { DeskBounds } from "@vibecontrols/plugin-sdk/desk";

import { crop, type Gray, halve, resize, toGray } from "./image.js";
import { Pacer } from "./pacer.js";
import type { Raster } from "./png.js";

export interface ImageMatch {
  /** In the pixels of the searched image. */
  bounds: DeskBounds;
  score: number;
  scale: number;
}

export interface ImageSearch {
  /** The part of the screen to search, inside the screen. */
  region: DeskBounds;
  threshold: number;
  /** Most matches returned. */
  max: number;
  /** The scale to try first (1 when the display scale did not change). */
  expectedScale?: number;
  signal: AbortSignal;
  /** Optional tighter comparison budget (clamped to `MAX_COMPARISONS`). */
  maxComparisons?: number;
  /** Optional tighter candidate cap (clamped to `MAX_CANDIDATES`). */
  maxCandidates?: number;
  /**
   * Search every scale, and return the matches of later scales that are not
   * in the same place as an earlier match, so a caller that needs exactly one
   * match sees every candidate. Off for a plain find, which keeps the first
   * scale with a match.
   */
  proveUnique?: boolean;
}

/** Scales tried around the expected one, nearest first. */
export const SCALE_STEPS = [
  1, 0.9, 1.1, 0.8, 1.25, 0.667, 1.5, 0.5, 2,
] as const;

/** A picture with less contrast than this (standard deviation, 0 to 255) matches any empty area. */
export const MIN_CONTRAST = 4;

/** Smallest side, in pixels, of a picture that can be searched for. */
export const MIN_SIDE = 6;

/** A screen area with less than this share of the picture's contrast is skipped. */
const CONTRAST_SHARE = 0.4;
/**
 * Pixel comparisons after which the search stops and marks the result crowded.
 * An ordinary desktop stays far below it at every scale; a screen full of
 * noise or video reaches it quickly. It counts work, not time, so the same
 * screen always gives the same answer, however busy the machine is.
 */
export const MAX_COMPARISONS = 200_000_000;
/** Smallest side of a picture at another scale than the expected one. */
const MIN_SCALED_SIDE = 10;
/** Positions compared at full size, per scale. */
export const MAX_CANDIDATES = 150;
/** Multiplier for raw coarse local maxima retained before spatial deduplication. */
const RAW_CANDIDATE_FACTOR = 16;
/** How far below the threshold a position of the shrunk screen may score. */
const COARSE_SLACK = 0.3;
/** The same once the shrunk picture lines up with the shrunk screen. */
const ALIGNED_SLACK = 0.2;
/** How far around a position the full-size picture is compared, in pixels. */
const FULL_REACH = 2;
/** Picture pixels compared per position of the shrunk screen. */
const MAX_SAMPLES = 150;

/** How far below the wanted score an estimate from such a sample may be. */
const SAMPLE_SLACK = 0.15;

/** A picture prepared for NCC: zero-mean values and their length. */
interface Pattern {
  width: number;
  height: number;
  values: Float32Array;
  norm: number;
}

/** Subtract the mean. `norm` is the square root of the sum of squares. */
function normalise(data: Float32Array | Uint8Array): {
  values: Float32Array;
  norm: number;
} {
  let sum = 0;
  for (const value of data) sum += value;
  const mean = sum / data.length;
  const values = new Float32Array(data.length);
  let squares = 0;
  for (let i = 0; i < data.length; i++) {
    const value = data[i]! - mean;
    values[i] = value;
    squares += value * value;
  }
  return { values, norm: Math.sqrt(squares) };
}

function patternOf(image: Gray): Pattern {
  return { width: image.width, height: image.height, ...normalise(image.data) };
}

/** NCC of two equally long value lists, -1 to 1. 0 when either is flat. */
export function correlation(
  a: Float32Array | Uint8Array,
  b: Float32Array | Uint8Array,
): number {
  const left = normalise(a);
  const right = normalise(b);
  if (left.norm < 1e-3 || right.norm < 1e-3) return 0;
  let sum = 0;
  for (let i = 0; i < left.values.length; i++) {
    sum += left.values[i]! * right.values[i]!;
  }
  return sum / (left.norm * right.norm);
}

/** NCC of the pattern with the screen at one position, every pixel. */
function scoreAt(screen: Gray, pattern: Pattern, x: number, y: number): number {
  const { width, height, values, norm } = pattern;
  let sum = 0;
  let squares = 0;
  let cross = 0;
  for (let row = 0; row < height; row++) {
    let at = (y + row) * screen.width + x;
    let t = row * width;
    for (let column = 0; column < width; column++) {
      const value = screen.data[at++]!;
      sum += value;
      squares += value * value;
      cross += value * values[t++]!;
    }
  }
  const spread = squares - (sum * sum) / values.length;
  return spread > 1e-3 && norm > 1e-3 ? cross / (Math.sqrt(spread) * norm) : 0;
}

interface Position {
  x: number;
  y: number;
  score: number;
}

interface SearchBudget {
  remaining: number;
  exhausted: boolean;
  charge(cost: number): boolean;
}

function createBudget(limit: number): SearchBudget {
  return {
    remaining: Math.max(0, limit),
    exhausted: limit <= 0,
    charge(cost: number): boolean {
      if (this.exhausted) return false;
      this.remaining -= cost;
      if (this.remaining < 0) {
        this.remaining = 0;
        this.exhausted = true;
        return false;
      }
      return true;
    },
  };
}

function compactPositions(positions: Position[], limit: number): void {
  positions.sort((a, b) => b.score - a.score);
  if (positions.length > limit) {
    positions.length = limit;
  }
}

/** A shrunk screen, with running totals that give the sum over any rectangle in four reads. */
interface Shrunk extends Gray {
  sums: Float64Array;
  squares: Float64Array;
}

async function withTotals(
  image: Gray,
  pacer: Pacer,
  signal: AbortSignal,
): Promise<Shrunk> {
  const { width, height, data } = image;
  const stride = width + 1;
  const sums = new Float64Array(stride * (height + 1));
  const squares = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    signal.throwIfAborted();
    let sum = 0;
    let square = 0;
    for (let x = 0; x < width; x++) {
      const value = data[y * width + x]!;
      sum += value;
      square += value * value;
      const at = (y + 1) * stride + x + 1;
      sums[at] = sums[at - stride]! + sum;
      squares[at] = squares[at - stride]! + square;
    }
    if (pacer.due) await pacer.tick();
  }
  return { ...image, sums, squares };
}

/** Every local best position of the pattern on the shrunk screen that scores at least `lowest`. */
async function coarse(
  screen: Shrunk,
  pattern: Pattern,
  lowest: number,
  pacer: Pacer,
  signal: AbortSignal,
  budget: SearchBudget,
  maxRawCandidates: number,
): Promise<{ positions: Position[]; truncated: boolean }> {
  const { width: w, height: h, data } = screen;
  const { width: tw, height: th } = pattern;
  const columns = w - tw + 1;
  const rows = h - th + 1;
  if (columns < 1 || rows < 1) return { positions: [], truncated: false };

  const { sums, squares } = screen;
  const stride = w + 1;

  // A long, thin picture keeps many pixels even at this level; an even
  // spread of them is enough to rank positions.
  const area = tw * th;
  const step = Math.max(1, Math.ceil(area / MAX_SAMPLES));
  const picked: number[] = [];
  for (let i = 0; i < area; i += step) picked.push(i);
  const sample = normalise(
    Float32Array.from(picked, (i) => pattern.values[i]!),
  );
  const offsets = Int32Array.from(
    picked,
    (i) => Math.floor(i / tw) * w + (i % tw),
  );
  const count = picked.length;
  const { values, norm } = sample;
  // A flat sample has no likeness score anywhere (0 / 0).
  if (norm < 1e-3) return { positions: [], truncated: false };

  const deviation = pattern.norm / Math.sqrt(area);
  const low = (deviation * CONTRAST_SHARE) ** 2;
  const scores = new Float32Array(columns * rows);
  for (let y = 0; y < rows; y++) {
    signal.throwIfAborted();
    const top = y * stride;
    const bottom = (y + th) * stride;
    for (let x = 0; x < columns; x++) {
      if ((x & 0xff) === 0) signal.throwIfAborted();
      const sum =
        sums[bottom + x + tw]! -
        sums[bottom + x]! -
        sums[top + x + tw]! +
        sums[top + x]!;
      const square =
        squares[bottom + x + tw]! -
        squares[bottom + x]! -
        squares[top + x + tw]! +
        squares[top + x]!;
      const variance = square / area - (sum / area) ** 2;
      if (variance < low) continue;
      if (!budget.charge(count)) {
        return { positions: [], truncated: true };
      }
      const origin = y * w + x;
      let cross = 0;
      for (let i = 0; i < count; i++) {
        cross += data[origin + offsets[i]!]! * values[i]!;
      }
      let score = cross / (Math.sqrt(variance * count) * norm);
      // The spread is that of every pixel, so a score from a sample is only an
      // estimate, and one beside the right place can come out higher.
      if (step > 1 && score >= lowest - SAMPLE_SLACK) {
        if (!budget.charge(area)) {
          return { positions: [], truncated: true };
        }
        score = scoreAt(screen, pattern, x, y);
      }
      scores[y * columns + x] = score;
    }
    if (pacer.due) await pacer.tick();
  }

  const found: Position[] = [];
  let truncated = false;
  const compactAt = maxRawCandidates * 2;
  for (let y = 0; y < rows; y++) {
    signal.throwIfAborted();
    for (let x = 0; x < columns; x++) {
      const at = y * columns + x;
      const score = scores[at]!;
      // Also skips a score that is not a number.
      if (!(score >= lowest)) continue;
      if (!budget.charge(1)) {
        return { positions: found, truncated: true };
      }
      let best = true;
      for (let dy = -1; dy <= 1 && best; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= columns || ny >= rows) continue;
          const other = scores[ny * columns + nx]!;
          // Equal neighbours: the first in reading order stands for all.
          if (
            other > score ||
            (other === score && (dy < 0 || (dy === 0 && dx < 0)))
          ) {
            best = false;
            break;
          }
        }
      }
      if (best) {
        found.push({ x, y, score });
        if (found.length >= compactAt) {
          compactPositions(found, maxRawCandidates);
          truncated = true;
        }
      }
    }
    if (pacer.due) await pacer.tick();
  }
  if (found.length > maxRawCandidates) {
    compactPositions(found, maxRawCandidates);
    truncated = true;
  }
  return {
    positions: found,
    truncated,
  };
}

function overlaps(a: DeskBounds, b: DeskBounds): boolean {
  return (
    Math.abs(a.x - b.x) < Math.max(a.w, b.w) / 2 &&
    Math.abs(a.y - b.y) < Math.max(a.h, b.h) / 2
  );
}

/**
 * True when two matches, possibly found at different scales, mark the same
 * place: their centres are less than half the larger size apart on each axis.
 */
function samePlace(a: DeskBounds, b: DeskBounds): boolean {
  return (
    Math.abs(a.x + a.w / 2 - (b.x + b.w / 2)) < Math.max(a.w, b.w) / 2 &&
    Math.abs(a.y + a.h / 2 - (b.y + b.h / 2)) < Math.max(a.h, b.h) / 2
  );
}

/** The best of every group of overlapping matches. */
function distinct(matches: ImageMatch[]): ImageMatch[] {
  const kept: ImageMatch[] = [];
  for (const match of matches.sort((a, b) => b.score - a.score)) {
    if (!kept.some((other) => overlaps(other.bounds, match.bounds))) {
      kept.push(match);
    }
  }
  return kept;
}

/**
 * The picture without its first `left` columns and `top` rows and its last
 * `margin` columns and rows, halved `levels` times.
 */
function shrinkFrom(
  image: Gray,
  left: number,
  top: number,
  levels: number,
  margin = 0,
): Gray {
  const width = image.width - left - margin;
  const height = image.height - top - margin;
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const from = (y + top) * image.width + left;
    data.set(image.data.subarray(from, from + width), y * width);
  }
  let out: Gray = { width, height, data };
  for (let i = 0; i < levels; i++) out = halve(out);
  return out;
}

/**
 * Smallest standard deviation (0 to 255) of a shrunk part of the picture. A
 * picture whose contrast is all at its edge, such as an empty field with a
 * thin border, loses that edge when the part is cut out and shrunk.
 */
const MIN_PART_CONTRAST = 1;

function flat(pattern: Pattern): boolean {
  return pattern.norm / Math.sqrt(pattern.values.length) < MIN_PART_CONTRAST;
}

/**
 * The shrunk parts of the picture compared on the shrunk screen, one per
 * starting point, with the levels and margin they were made with. Each part
 * leaves out a margin, so the comparison never takes in what is next to a
 * copy; when that leaves a part flat, the margin is kept, and when a part is
 * still flat, the picture is shrunk less.
 */
function phaseParts(
  gray: Gray,
  most: number,
  budget: SearchBudget,
): {
  levels: number;
  parts: Array<{ left: number; top: number; pattern: Pattern }>;
} | null {
  // Each shrunk part starts as a copy of most of the picture.
  const copyCost = gray.width * gray.height;
  for (let levels = most; ; levels--) {
    const factor = 1 << levels;
    // Two starting points a side for a factor of 2 or 4, four for 8 or 16.
    const phases = factor === 1 ? 1 : factor <= 4 ? 2 : 4;
    // The nearest one is at most this far off.
    const margin = (factor / phases) >> 1;
    for (const cut of margin > 0 ? [margin, 0] : [0]) {
      const parts: Array<{ left: number; top: number; pattern: Pattern }> = [];
      for (let py = 0; py < phases; py++) {
        for (let px = 0; px < phases; px++) {
          const left = cut + (px * factor) / phases;
          const top = cut + (py * factor) / phases;
          if (!budget.charge(copyCost)) return null;
          const pattern = patternOf(shrinkFrom(gray, left, top, levels, cut));
          parts.push({ left, top, pattern });
        }
      }
      // At full size the part is the whole picture, which has contrast.
      if (levels === 0 || !parts.some(({ pattern }) => flat(pattern))) {
        return { levels, parts };
      }
    }
  }
}

/** How often both images are halved before the first comparison. */
export function levelsFor(width: number, height: number): number {
  let levels = 0;
  while (
    levels < 4 &&
    Math.min(width, height) >> (levels + 1) >= 5 &&
    (width >> (levels + 1)) * (height >> (levels + 1)) >= 60
  ) {
    levels++;
  }
  return levels;
}

/** Standard deviation of an image's brightness. */
export function contrast(image: Raster): number {
  const { norm, values } = normalise(toGray(image).data);
  return norm / Math.sqrt(values.length);
}

/** What an image search found. */
export interface ImageSearchResult {
  /** At most `max` matches, in reading order. */
  matches: ImageMatch[];
  /** More matches exist than were returned, or the list may be incomplete (`crowded`). */
  truncated: boolean;
  /**
   * More places looked like the picture than the search compares at full
   * size, so a real match may be missing from `matches`. A caller that needs
   * exactly one match must treat this as ambiguous.
   */
  crowded: boolean;
}

/** The positions of `picture` in `screen`, in reading order. */
export async function findImage(
  screen: Raster,
  picture: Raster,
  search: ImageSearch,
): Promise<ImageSearchResult> {
  const { region, threshold, signal } = search;
  signal.throwIfAborted();
  const pacer = new Pacer(signal);
  const area = crop(screen, region);
  const full = toGray(area);
  const shrunk: Shrunk[] = [];
  const expected = search.expectedScale ?? 1;
  const maxComparisons =
    search.maxComparisons !== undefined
      ? Math.min(search.maxComparisons, MAX_COMPARISONS)
      : MAX_COMPARISONS;
  const maxCandidates =
    search.maxCandidates !== undefined
      ? Math.max(1, Math.min(search.maxCandidates, MAX_CANDIDATES))
      : MAX_CANDIDATES;
  const maxRawCandidates = maxCandidates * RAW_CANDIDATE_FACTOR;
  const budget = createBudget(maxComparisons);
  // More places looked like the picture than are compared at full size, or the
  // comparison budget was exhausted mid-search, so a real match may have been
  // left out: the matches are not the whole list.
  let crowded = budget.exhausted;

  /** The screen halved `levels` times. */
  const screenAt = async (levels: number): Promise<Shrunk> => {
    let image = full;
    for (let level = 0; level <= levels; level++) {
      signal.throwIfAborted();
      if (level > 0) image = halve(image);
      shrunk[level] ??= await withTotals(image, pacer, signal);
      image = shrunk[level]!;
    }
    return shrunk[levels]!;
  };

  /** Every place the picture matches at one size. */
  const searchSize = async (
    scaled: Raster,
    scale: number,
  ): Promise<ImageMatch[]> => {
    const { width, height } = scaled;
    /** Move each position to the best one within `reach` pixels; drop those below `lowest`. */
    const follow = async (
      from: readonly Position[],
      reach: number,
      scoreOf: (x: number, y: number) => number | null,
      lowest: number,
    ): Promise<Position[]> => {
      const kept = new Map<number, Position>();
      for (const { x, y } of from) {
        signal.throwIfAborted();
        if (budget.exhausted) {
          crowded = true;
          break;
        }
        let best: Position | null = null;
        const right = Math.min(area.width - width, x + reach);
        const bottom = Math.min(area.height - height, y + reach);
        for (let ty = Math.max(0, y - reach); ty <= bottom; ty++) {
          signal.throwIfAborted();
          for (let tx = Math.max(0, x - reach); tx <= right; tx++) {
            const score = scoreOf(tx, ty);
            if (score === null) {
              crowded = true;
              return [...kept.values()];
            }
            if (!best || score > best.score) best = { x: tx, y: ty, score };
            // Building an aligned copy of a large picture takes a while.
            if (pacer.due) await pacer.tick();
          }
        }
        if (best && best.score >= lowest) {
          kept.set(best.y * area.width + best.x, best);
        }
        if (pacer.due) await pacer.tick();
      }
      return [...kept.values()];
    };
    if (!budget.charge(width * height)) {
      crowded = true;
      return [];
    }
    const gray = toGray(scaled);
    const prepared = phaseParts(gray, levelsFor(width, height), budget);
    if (!prepared) {
      crowded = true;
      return [];
    }
    const { levels, parts } = prepared;
    const factor = 1 << levels;
    const small = await screenAt(levels);
    const positions: Position[] = [];
    const compactAt = maxRawCandidates * 2;
    for (const { left, top, pattern: part } of parts) {
      signal.throwIfAborted();
      if (budget.exhausted) {
        crowded = true;
        break;
      }
      const found = await coarse(
        small,
        part,
        Math.max(0.2, threshold - COARSE_SLACK),
        pacer,
        signal,
        budget,
        maxRawCandidates,
      );
      if (found.truncated) crowded = true;
      for (const { x, y, score } of found.positions) {
        positions.push({ x: x * factor - left, y: y * factor - top, score });
        if (positions.length >= compactAt) {
          compactPositions(positions, maxRawCandidates);
          crowded = true;
        }
      }
      if (budget.exhausted) {
        crowded = true;
        break;
      }
    }
    if (budget.exhausted) {
      crowded = true;
      return [];
    }
    signal.throwIfAborted();
    positions.sort((a, b) => b.score - a.score);
    let candidates: Position[] = [];
    for (let i = 0; i < positions.length; i++) {
      if ((i & 0x3f) === 0) {
        signal.throwIfAborted();
        if (pacer.due) await pacer.tick();
      }
      const position = positions[i]!;
      const near = candidates.some(
        ({ x, y }) =>
          Math.abs(x - position.x) < factor &&
          Math.abs(y - position.y) < factor,
      );
      if (near) continue;
      if (candidates.length >= maxCandidates) {
        crowded = true;
        break;
      }
      candidates.push(position);
    }

    // A neighbouring starting point can score best, so a candidate may be
    // several pixels off. Still on the shrunk screen, try every pixel around
    // it, each with the picture shrunk from the starting point that lines up.
    if (levels > 0 && candidates.length > 0 && !budget.exhausted) {
      const aligned = new Map<number, Pattern>();
      const alignedScore = (x: number, y: number): number | null => {
        const left = (factor - (x % factor)) % factor;
        const top = (factor - (y % factor)) % factor;
        const key = top * factor + left;
        let part = aligned.get(key);
        if (!part) {
          // The copy is made from the whole picture before it is shrunk.
          if (!budget.charge(gray.data.length)) return null;
          part = patternOf(shrinkFrom(gray, left, top, levels));
          aligned.set(key, part);
        }
        if (!budget.charge(part.values.length)) return null;
        return scoreAt(small, part, (x + left) / factor, (y + top) / factor);
      };
      candidates = await follow(
        candidates,
        factor >> 1,
        alignedScore,
        threshold - ALIGNED_SLACK,
      );
    }
    if (budget.exhausted) {
      crowded = true;
      return [];
    }
    const pattern = patternOf(gray);
    candidates = await follow(
      candidates,
      FULL_REACH,
      (x, y) => {
        if (!budget.charge(pattern.values.length)) return null;
        return scoreAt(full, pattern, x, y);
      },
      threshold - COARSE_SLACK,
    );
    if (budget.exhausted) {
      crowded = true;
      return [];
    }

    const matches: ImageMatch[] = [];
    const rgbCost = width * height * 3;
    for (const { x, y } of candidates) {
      signal.throwIfAborted();
      if (!budget.charge(rgbCost)) {
        crowded = true;
        break;
      }
      const bounds = { x, y, w: width, h: height };
      const score = correlation(crop(area, bounds).rgb, scaled.rgb);
      if (score >= threshold) matches.push({ bounds, score, scale });
      if (pacer.due) await pacer.tick();
    }
    return distinct(matches);
  };

  /** The matches of the first scale that had any. */
  let first: ImageMatch[] | null = null;
  /** Matches at later scales in another place (only with `proveUnique`). */
  const elsewhere: ImageMatch[] = [];
  for (const step of SCALE_STEPS) {
    signal.throwIfAborted();
    if (budget.exhausted) {
      crowded = true;
      break;
    }
    const scale = expected * step;
    const width = Math.round(picture.width * scale);
    const height = Math.round(picture.height * scale);
    if (
      Math.min(width, height) < (step === 1 ? MIN_SIDE : MIN_SCALED_SIDE) ||
      width > area.width ||
      height > area.height
    ) {
      continue;
    }
    // Resizing reads and writes every pixel of the scaled picture.
    if (!budget.charge(width * height)) {
      crowded = true;
      break;
    }
    const kept = await searchSize(resize(picture, width, height), scale);
    if (budget.exhausted) {
      crowded = true;
    }
    if (kept.length > 0) {
      if (!first) {
        first = kept;
        if (!search.proveUnique) break;
      } else {
        for (const match of kept) {
          const seen = [...first, ...elsewhere].some((other) =>
            samePlace(other.bounds, match.bounds),
          );
          if (!seen) elsewhere.push(match);
        }
      }
    }
    if (budget.exhausted) break;
  }
  if (!first) return { matches: [], truncated: crowded, crowded };
  const all = [...first, ...elsewhere];
  all.sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);
  return {
    matches: all.slice(0, search.max).map((match) => ({
      ...match,
      bounds: {
        ...match.bounds,
        x: match.bounds.x + region.x,
        y: match.bounds.y + region.y,
      },
    })),
    truncated: all.length > search.max || crowded,
    crowded,
  };
}
