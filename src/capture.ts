/**
 * The rule for which screenshots this plugin may look at (document 26, DR10):
 * only a masked one, never an unmasked copy.
 *
 * - The X11 desk masks secret fields itself and says so when it could not
 *   (its `screenshot` result then carries a warning in `text`). Any such
 *   warning refuses the capture.
 * - Every other desk's masking is best effort or partial today (Windows and
 *   macOS: BOFF-18783; the browser desk masks password fields of the top
 *   document only). Their captures are used only when the caller gives an
 *   on-machine check that approves each capture. No check, a check that finds
 *   other content, one that cannot decide and one that fails all refuse it.
 */
import type {
  DeskBackend,
  DeskBackendResult,
} from "@vibecontrols/plugin-sdk/desk";

import { decodePng, PngError, type Raster } from "./png.js";

/** The desks whose own masking is enough. */
const SELF_MASKING_KINDS: ReadonlySet<string> = new Set(["x11"]);

/** Maximum compressed screenshot PNG size accepted before capture check or decode. */
export const MAX_PNG_BYTES = 32 * 1024 * 1024;

/** Maximum decoded working-memory bytes permitted for a screenshot PNG. */
export const MAX_DECODED_BYTES = 256 * 1024 * 1024;

/** The largest screenshot: two 8K screens, subject to compressed and decoded byte caps. */
const SCREEN_LIMITS = {
  maxWidth: 32_767,
  maxHeight: 32_767,
  maxPixels: 68_000_000,
  maxBytes: MAX_PNG_BYTES,
  maxDecodedBytes: MAX_DECODED_BYTES,
} as const;

/** What the on-machine check says about one capture. */
export type CaptureVerdict =
  | {
      verdict: "approved";
      /** Screen coordinates of the image's top left pixel (default 0, 0). */
      origin?: { x: number; y: number };
      /** Image pixels per screen coordinate (default 1). */
      pixelRatio?: number;
    }
  | { verdict: "contaminated" | "inconclusive" };

/**
 * Checks, at capture time and on the machine, that an image holds only
 * approved and masked content. The desk meta provides it (P2-04a).
 */
export type CaptureCheck = (
  png: Uint8Array,
  context: { deskId: string; signal: AbortSignal },
) => Promise<CaptureVerdict>;

/** One masked screenshot and how its pixels map to screen coordinates. */
export interface Frame {
  image: Raster;
  origin: { x: number; y: number };
  pixelRatio: number;
}

type ActContext = Parameters<DeskBackend["act"]>[1];

export type CaptureResult =
  { ok: true; frame: Frame } | { ok: false; result: DeskBackendResult };

const refuse = (reason: string, message: string): CaptureResult => ({
  ok: false,
  result: {
    ok: false,
    error: { code: "DESK_UNAVAILABLE", message, detail: { reason } },
  },
});

async function checkCapture(
  check: CaptureCheck,
  png: Uint8Array,
  context: ActContext,
): Promise<CaptureVerdict> {
  try {
    return await check(png, { deskId: context.deskId, signal: context.signal });
  } catch {
    return { verdict: "inconclusive" };
  }
}

/** Take a screenshot through the desk provider and decode it, if the rule above allows it. */
export async function captureFrame(
  backend: DeskBackend,
  context: ActContext,
  check: CaptureCheck | undefined,
): Promise<CaptureResult> {
  if (!check && !SELF_MASKING_KINDS.has(backend.kind)) {
    return refuse(
      "capture_check_missing",
      `image and OCR targets are off on a ${backend.kind} desk: nothing checks that its screenshots are masked`,
    );
  }
  const shot = await backend.act({ type: "screenshot" }, context);
  if (!shot.ok) return { ok: false, result: shot };
  if (!shot.screenshotPng || shot.screenshotPng.length === 0) {
    return refuse("screenshot_empty", "the screenshot was empty");
  }
  if (shot.screenshotPng.byteLength > MAX_PNG_BYTES) {
    return refuse(
      "screenshot_too_large",
      "the screenshot exceeds the maximum allowed size",
    );
  }
  if (shot.text !== undefined && shot.text !== "") {
    return refuse(
      "screenshot_unmasked",
      "the desk could not mask secret fields, so the screenshot is not used",
    );
  }
  let origin = { x: 0, y: 0 };
  let pixelRatio = 1;
  if (check) {
    const verdict = await checkCapture(check, shot.screenshotPng, context);
    if (verdict.verdict !== "approved") {
      return refuse(
        `capture_${verdict.verdict}`,
        "the on-machine check did not approve the screenshot, so it is not used",
      );
    }
    origin = verdict.origin ?? origin;
    pixelRatio = verdict.pixelRatio ?? pixelRatio;
    if (
      !Number.isFinite(origin.x) ||
      !Number.isFinite(origin.y) ||
      !(pixelRatio >= 0.25 && pixelRatio <= 8)
    ) {
      return refuse(
        "capture_inconclusive",
        "the on-machine check gave no usable screen position",
      );
    }
  }
  try {
    const image = decodePng(shot.screenshotPng, SCREEN_LIMITS);
    return { ok: true, frame: { image, origin, pixelRatio } };
  } catch (err) {
    return refuse(
      "screenshot_unreadable",
      err instanceof PngError
        ? `the screenshot cannot be read: ${err.message}`
        : "the screenshot cannot be read",
    );
  }
}
