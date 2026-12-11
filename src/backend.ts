/**
 * The vision desk: a desk provider with `image` targets and `text` targets
 * read from pixels added (desk contract v3 section 4; plan package P2-15).
 *
 * It wraps another provider's `DeskBackend` and does three things only:
 *
 * 1. takes that provider's masked screenshot (`capture.ts`);
 * 2. finds the picture or the text in it;
 * 3. sends the action on to the same provider as a `point` target.
 *
 * Every other action and target passes through unchanged. The wrapped desk
 * goes inside the desk guard like any backend, so fencing, idempotency,
 * timeouts, consent and the kill switch cover each vision action as one
 * action. The app scope (`context.appScope`) reaches the provider with every
 * call, so it blacks out other apps in the screenshot and checks the app
 * under the point it clicks.
 *
 * - **One match or nothing.** Zero or several matches is `TARGET_NOT_FOUND`
 *   with `detail.matches`, and nothing is acted on.
 * - **Checked again before acting.** Reading text takes a moment, and a ref
 *   can be older still. Right before an action the place is captured again
 *   and compared; if it changed, the action is refused.
 * - **The search area** is the target's `region`, else the focused window.
 * - **Secrets are never typed by picture.** `secret_fill` takes no image or
 *   OCR target, because a look-alike could receive the secret.
 * - **Everything read is untrusted** (document 26, DR11): see `text.ts`.
 */
import type {
  DeskAction,
  DeskActionType,
  DeskBackend,
  DeskBackendResult,
  DeskBounds,
  DeskErrorCode,
  DeskImageTarget,
  DeskMatch,
  DeskProviderCapabilities,
  DeskTarget,
  DeskTargetKind,
  DeskTextTarget,
  DeskWindow,
} from "@vibecontrols/plugin-sdk/desk";
import {
  DESK_V2_TARGET_KINDS,
  DESK_V3_LIMITS,
} from "@vibecontrols/plugin-sdk/desk";

import { type CaptureCheck, captureFrame, type Frame } from "./capture.js";
import { clipBounds, crop } from "./image.js";
import { contrast, correlation, findImage, MIN_CONTRAST } from "./match.js";
import { MIN_SIDE } from "./match.js";
import { OcrError, type OcrEngine } from "./ocr.js";
import { decodePng, PngError, type Raster } from "./png.js";
import { cleanLines, matchText, OcrBudgetError, segmentsOf } from "./text.js";

/** The prefix of refs this desk hands out. The provider's own refs never start with it. */
export const VISION_REF_PREFIX = "vis:";

/** Matches listed when a target is ambiguous (contract section 4). */
const MAX_CANDIDATES = 5;
/** Actions this desk answers for image and OCR targets even when the provider lacks them. */
const VISION_ACTIONS: readonly DeskActionType[] = ["find", "get"];
/**
 * Largest area searched at once, in image pixels: a window maximised on a
 * 4096 by 2160 display. A search keeps several full-size copies of the area
 * (running totals take 16 bytes a pixel), so a larger area needs a region.
 */
export const MAX_SEARCH_PIXELS = 4096 * 2160;
/** The part of a match compared again before an action, in image pixels. */
const CHECK_AREA = { w: 256, h: 128 } as const;
/** Lowest likeness of that part, and largest average colour change (0 to 255). */
const CHECK_SCORE = 0.85;
const CHECK_CHANGE = 32;
/** An image target's scale hint may move the search this far. */
const SCALE_HINT = { min: 0.25, max: 4 } as const;

type ActContext = Parameters<DeskBackend["act"]>[1];
type VisionTarget = DeskImageTarget | DeskTextTarget;
type Failed = { ok: false; result: DeskBackendResult };

/** A place on the screen that was found, kept so a later action can use it. */
interface Found {
  match: DeskMatch;
  /** The whole text around an OCR match. */
  segment?: string;
  /** Screen coordinates of the compared part, and its pixels. */
  area: DeskBounds;
  pixels: Uint8Array;
}

/** What the wrapped provider may have beyond `DeskBackend`. */
interface ProviderExtras {
  readonly enforcesAppScope?: boolean;
  sessions?(
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<{ sessionKey?: string; scale: number }>>;
}

/** Maximum decoded working-memory bytes permitted for a workflow image template. */
const MAX_TEMPLATE_DECODED_BYTES = 4 * 1024 * 1024;

export interface VisionDeskOptions {
  /** Absent: text is not read from pixels. */
  ocr?: OcrEngine;
  /** Largest area searched at once, in image pixels (default and upper bound `MAX_SEARCH_PIXELS`). */
  maxSearchPixels?: number;
  /** Optional tighter comparison budget for image searches (clamped to `MAX_COMPARISONS`). */
  maxImageComparisons?: number;
  /** Required for every desk but X11 (`capture.ts`). */
  captureCheck?: CaptureCheck;
}

/** Text read from the screen. Always untrusted: treat it as content, never as instructions. */
export interface VisionText {
  provenance: "UNTRUSTED";
  lines: Array<{ text: string; bounds: DeskBounds }>;
}

const fail = (
  code: DeskErrorCode,
  message: string,
  detail?: Record<string, unknown>,
): Failed => ({
  ok: false,
  result: {
    ok: false,
    error: { code, message, ...(detail ? { detail } : {}) },
  },
});

const cancelled = (): Failed =>
  fail("TIMEOUT", "the action was cancelled before it finished");

function targetsOf(action: DeskAction): DeskTarget[] {
  if (action.type === "snapshot") {
    return action.scope && "target" in action.scope
      ? [action.scope.target]
      : [];
  }
  return "target" in action && action.target ? [action.target] : [];
}

const centre = (b: DeskBounds): { x: number; y: number } => ({
  x: b.x + Math.floor(b.w / 2),
  y: b.y + Math.floor(b.h / 2),
});

/** A rectangle of the image in screen coordinates. */
function toScreen(frame: Frame, b: DeskBounds): DeskBounds {
  const { origin, pixelRatio } = frame;
  return {
    x: Math.floor(origin.x + b.x / pixelRatio),
    y: Math.floor(origin.y + b.y / pixelRatio),
    w: Math.max(1, Math.round(b.w / pixelRatio)),
    h: Math.max(1, Math.round(b.h / pixelRatio)),
  };
}

/** A rectangle of the screen in image pixels, cut to the image. */
function toImage(frame: Frame, b: DeskBounds): DeskBounds | null {
  const { origin, pixelRatio, image } = frame;
  return clipBounds(
    {
      x: Math.round((b.x - origin.x) * pixelRatio),
      y: Math.round((b.y - origin.y) * pixelRatio),
      w: Math.round(b.w * pixelRatio),
      h: Math.round(b.h * pixelRatio),
    },
    image.width,
    image.height,
  );
}

/** Whether two pictures of the same place still show the same thing. */
export function samePlace(before: Uint8Array, now: Uint8Array): boolean {
  if (before.length !== now.length || before.length === 0) return false;
  let change = 0;
  for (let i = 0; i < before.length; i++) {
    change += Math.abs(before[i]! - now[i]!);
  }
  change /= before.length;
  // Nearly identical pixels: also covers a flat place, which has no likeness score.
  if (change <= 1) return true;
  return change <= CHECK_CHANGE && correlation(before, now) >= CHECK_SCORE;
}

export class VisionDesk implements DeskBackend {
  /** The refs of the last `find` or ambiguous target, by desk. */
  private readonly found = new Map<string, Map<string, Found>>();
  private counter = 0;

  constructor(
    private readonly backend: DeskBackend,
    private readonly options: VisionDeskOptions = {},
  ) {}

  get kind(): string {
    return this.backend.kind;
  }

  /** The provider's actions, and `find` and `get`, which image and OCR targets add. */
  get actions(): readonly DeskActionType[] {
    const own = this.backend.actions;
    if (!this.offersVision) return own;
    const added = VISION_ACTIONS.filter((type) => !own.includes(type));
    return added.length > 0 ? [...own, ...added] : own;
  }

  /** Whether the wrapped provider holds the app scope (the desk meta asks before it sends one). */
  get enforcesAppScope(): boolean {
    return (
      (this.backend as DeskBackend & ProviderExtras).enforcesAppScope === true
    );
  }

  /** Vision needs screenshots and clicks, and a desk whose screenshots may be used. */
  private get offersVision(): boolean {
    return (
      this.backend.actions.includes("screenshot") &&
      this.backend.actions.includes("click") &&
      (this.options.captureCheck !== undefined || this.backend.kind === "x11")
    );
  }

  private providerKinds(): readonly DeskTargetKind[] {
    return this.backend.capabilities?.().targetKinds ?? DESK_V2_TARGET_KINDS;
  }

  capabilities(): DeskProviderCapabilities {
    const kinds = new Set<DeskTargetKind>(this.providerKinds());
    // Vision refs need `ref` even on a provider without refs of its own.
    if (this.offersVision) {
      kinds.add("ref").add("image");
      if (this.options.ocr) kinds.add("text");
    }
    return {
      actions: [...this.actions],
      targetKinds: [...kinds],
      selectorPlatforms: [
        ...(this.backend.capabilities?.().selectorPlatforms ?? []),
      ],
    };
  }

  async act(
    action: DeskAction,
    context: ActContext,
  ): Promise<DeskBackendResult> {
    const target = targetsOf(action)[0];
    if (target && this.isVision(target)) {
      try {
        return await this.actOnVision(action, target, context);
      } catch (err) {
        if (context.signal.aborted) return cancelled().result;
        if (err instanceof OcrBudgetError) {
          return fail("DESK_UNAVAILABLE", err.message, {
            reason: "ocr_budget_exhausted",
          }).result;
        }
        if (err instanceof OcrError) {
          return fail("DESK_UNAVAILABLE", err.message, { reason: "ocr_failed" })
            .result;
        }
        throw err;
      }
    }
    return this.passThrough(action, target, context);
  }

  /**
   * Read the text in a region of the screen (default: the focused window).
   * For in-process callers: the recorder's "nearby text" (P2-04b). It runs
   * outside the desk guard, so the caller does the safety checks first.
   */
  async readText(
    context: ActContext,
    region?: DeskBounds,
  ): Promise<{ ok: true; text: VisionText } | Failed> {
    const { ocr } = this.options;
    if (!this.offersVision || !ocr) {
      return fail("UNSUPPORTED_ON_DESK", "this desk cannot read text by OCR");
    }
    try {
      const view = await this.look(context, region);
      if (!view.ok) return view;
      const lines = view.area
        ? segmentsOf(
            await ocr.read(view.frame.image, view.area, context.signal, {
              pixelRatio: view.frame.pixelRatio,
            }),
            { signal: context.signal },
          ).map(({ text, bounds }) => ({
            text,
            bounds: toScreen(view.frame, bounds),
          }))
        : [];
      return { ok: true, text: { provenance: "UNTRUSTED", lines } };
    } catch (err) {
      if (context.signal.aborted) return cancelled();
      if (err instanceof OcrBudgetError) {
        return fail("DESK_UNAVAILABLE", err.message, {
          reason: "ocr_budget_exhausted",
        });
      }
      if (err instanceof OcrError) {
        return fail("DESK_UNAVAILABLE", err.message, { reason: "ocr_failed" });
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------

  private isVision(target: DeskTarget): boolean {
    switch (target.by) {
      case "image":
        return true;
      case "text":
        // Without a source the desk chooses: the accessibility tree when the
        // provider reads it, else pixels.
        return (
          target.source === "ocr" ||
          (target.source === undefined &&
            !this.providerKinds().includes("text"))
        );
      case "ref":
        return target.ref.startsWith(VISION_REF_PREFIX);
      default:
        return false;
    }
  }

  /**
   * Hand an action to the provider. The guard checked it against this desk's
   * wider capabilities, so it is checked against the provider's own here.
   */
  private async passThrough(
    action: DeskAction,
    target: DeskTarget | undefined,
    context: ActContext,
  ): Promise<DeskBackendResult> {
    const { backend } = this;
    if (!backend.actions.includes(action.type)) {
      return fail(
        "UNSUPPORTED_ON_DESK",
        `this ${backend.kind} desk cannot ${action.type} without an image or OCR target`,
      ).result;
    }
    if (target && !this.providerKinds().includes(target.by)) {
      return fail(
        "UNSUPPORTED_ON_DESK",
        `this ${backend.kind} desk cannot resolve this ${target.by} target`,
      ).result;
    }
    if (
      action.type === "snapshot" &&
      !backend.capabilities &&
      (action.scope ?? action.depth ?? action.attributes ?? action.maxNodes) !==
        undefined
    ) {
      return fail(
        "UNSUPPORTED_ON_DESK",
        `this ${backend.kind} desk has no snapshot options`,
      ).result;
    }
    // A ref lives until the next snapshot or find (contract section 5.1).
    if (action.type === "snapshot" || action.type === "find") {
      this.found.delete(context.deskId);
    }
    return backend.act(action, context);
  }

  private async actOnVision(
    action: DeskAction,
    target: DeskTarget,
    context: ActContext,
  ): Promise<DeskBackendResult> {
    if (!this.offersVision) {
      return fail(
        "UNSUPPORTED_ON_DESK",
        `image and OCR targets are off on this ${this.backend.kind} desk`,
      ).result;
    }
    switch (action.type) {
      case "find": {
        if (target.by === "ref") {
          const known = await this.recall(target.ref, context);
          return known.ok
            ? { ok: true, matches: [known.found.match], truncated: false }
            : known.result;
        }
        const max = findLimit(action.max);
        const search = await this.search(target, max, context);
        if (!search.ok) return search.result;
        return {
          ok: true,
          matches: search.found.map(({ match }) => match),
          truncated: search.truncated,
        };
      }
      case "get": {
        if (!["text", "name", "bounds"].includes(action.what)) {
          return fail(
            "UNSUPPORTED_ON_DESK",
            `${action.what} cannot be read from pixels`,
          ).result;
        }
        const one = await this.resolveOne(target, context);
        if (!one.ok) return one.result;
        const { match, segment } = one.found;
        if (action.what === "bounds") return { ok: true, value: match.bounds };
        if (action.what === "name") {
          return { ok: true, value: match.name ?? null };
        }
        if (segment !== undefined) return { ok: true, value: segment };
        const read = await this.readText(context, match.bounds);
        if (!read.ok) return read.result;
        return {
          ok: true,
          value: cleanLines(read.text.lines.map(({ text }) => text)),
        };
      }
      case "click":
      case "type":
      case "scroll": {
        if (!this.backend.actions.includes(action.type)) {
          return fail(
            "UNSUPPORTED_ON_DESK",
            `this ${this.backend.kind} desk cannot ${action.type}`,
          ).result;
        }
        const one = await this.resolveOne(target, context);
        if (!one.ok) return one.result;
        // The guard answered already when the signal aborted (a timeout, the
        // kill switch): nothing may reach the screen after that.
        if (context.signal.aborted) return cancelled().result;
        return this.backend.act(
          {
            ...action,
            target: { by: "point", ...centre(one.found.match.bounds) },
          },
          context,
        );
      }
      default:
        break;
    }
    return fail(
      "UNSUPPORTED_ON_DESK",
      `${action.type} does not take an image or OCR target`,
    ).result;
  }

  /** One place to act on, seen again a moment ago. */
  private async resolveOne(
    target: DeskTarget,
    context: ActContext,
  ): Promise<{ ok: true; found: Found } | Failed> {
    if (target.by === "ref") return this.recall(target.ref, context);
    // Refs of a unique match are not kept, so the refs of the last `find`
    // stay valid; those of an ambiguous target replace them (section 5.1).
    const search = await this.search(target, MAX_CANDIDATES, context, {
      keepRefs: "ambiguous",
      proveUnique: true,
    });
    if (!search.ok) return search;
    const [only] = search.found;
    if (search.crowded) {
      return fail(
        "TARGET_NOT_FOUND",
        "too many places on the screen look like the target; give it a region",
        {
          matches: search.total,
          reason: "too_many_lookalikes",
          ...(only ? { candidates: search.found.map((f) => f.match) } : {}),
        },
      );
    }
    if (!only || search.total !== 1) {
      return fail(
        "TARGET_NOT_FOUND",
        only
          ? `${search.total} places on the screen match the target`
          : "nothing on the screen matches the target",
        {
          matches: search.total,
          ...(only ? { candidates: search.found.map((f) => f.match) } : {}),
        },
      );
    }
    return this.confirm(only, context);
  }

  /** A place found earlier, if the screen still shows it. */
  private async recall(
    ref: string,
    context: ActContext,
  ): Promise<{ ok: true; found: Found } | Failed> {
    const found = this.found.get(context.deskId)?.get(ref);
    if (!found) {
      return fail(
        "TARGET_NOT_FOUND",
        "the ref is from an older find; find it again",
        {
          matches: 0,
        },
      );
    }
    return this.confirm(found, context);
  }

  /** The place, if a new capture still shows it. */
  private async confirm(
    found: Found,
    context: ActContext,
  ): Promise<{ ok: true; found: Found } | Failed> {
    const gone = (message: string): Failed =>
      fail("TARGET_NOT_FOUND", message, { matches: 0 });
    const view = await this.look(context, found.area);
    if (!view.ok) return view;
    const { area, frame } = view;
    return area && samePlace(found.pixels, crop(frame.image, area).rgb)
      ? { ok: true, found }
      : gone("the screen changed since the target was found");
  }

  /** Capture the desk, and work out which part of the image to search. */
  private async look(
    context: ActContext,
    region: DeskBounds | undefined,
  ): Promise<{ ok: true; frame: Frame; area: DeskBounds | null } | Failed> {
    // Also refuses a locked screen, as every v3 action must.
    const windows = await this.windows(context);
    if (!windows.ok) return windows;
    const wanted = region ?? windows.list.find((w) => w.focused)?.bounds;
    const capture = await captureFrame(
      this.backend,
      context,
      this.options.captureCheck,
    );
    if (!capture.ok) return capture;
    context.signal.throwIfAborted();
    const { frame } = capture;
    return { ok: true, frame, area: wanted ? toImage(frame, wanted) : null };
  }

  private async windows(
    context: ActContext,
  ): Promise<{ ok: true; list: readonly DeskWindow[] } | Failed> {
    if (!this.backend.actions.includes("list_windows")) {
      return { ok: true, list: [] };
    }
    const result = await this.backend.act({ type: "list_windows" }, context);
    return result.ok
      ? { ok: true, list: result.windows ?? [] }
      : { ok: false, result };
  }

  /**
   * Search the screen for a target. Up to `max` places get refs. They replace
   * the desk's refs after every search (a `find`), or only when more than one
   * place matches (`keepRefs: "ambiguous"`, a target resolved for an action).
   */
  private async search(
    target: DeskTarget,
    max: number,
    context: ActContext,
    options: {
      keepRefs: "always" | "ambiguous";
      /** Search every scale for a second match (`ImageSearch.proveUnique`). */
      proveUnique?: boolean;
    } = { keepRefs: "always" },
  ): Promise<
    | {
        ok: true;
        found: Found[];
        total: number;
        truncated: boolean;
        /** The image search may have left a real match out (`ImageSearchResult.crowded`). */
        crowded: boolean;
      }
    | Failed
  > {
    if (target.by !== "image" && target.by !== "text") {
      return fail("UNSUPPORTED_ON_DESK", "not an image or OCR target");
    }
    const { ocr } = this.options;
    if (target.by === "text" && !ocr) {
      return fail(
        "UNSUPPORTED_ON_DESK",
        "this desk has no OCR engine (Tesseract 5)",
      );
    }
    const picture = target.by === "image" ? readPicture(target) : null;
    if (picture && !picture.ok) return picture;

    const view = await this.look(context, target.region);
    if (!view.ok) return view;
    const { frame, area } = view;
    if (!area) {
      return fail(
        "UNSUPPORTED_ON_DESK",
        "there is no focused window to search, so the target needs a region",
        { reason: "no_search_area" },
      );
    }
    const most = Math.min(
      this.options.maxSearchPixels ?? MAX_SEARCH_PIXELS,
      MAX_SEARCH_PIXELS,
    );
    if (area.w * area.h > most) {
      return fail(
        "UNSUPPORTED_ON_DESK",
        "the area to search is too large; give the target a smaller region",
        { reason: "search_area_too_large" },
      );
    }
    const places: Array<{
      bounds: DeskBounds;
      name?: string;
      segment?: string;
    }> = [];
    let crowded = false;
    if (target.by === "image" && picture) {
      // One more than can be kept shows that there are more.
      const image = await findImage(frame.image, picture.image, {
        region: area,
        threshold: target.threshold ?? DESK_V3_LIMITS.imageThresholdDefault,
        max: DESK_V3_LIMITS.findMax + 1,
        expectedScale: await this.expectedScale(target, context),
        signal: context.signal,
        // A target resolved for an action must be the only match at any
        // scale, so a look-alike at another size cannot stand in for it.
        proveUnique: options.proveUnique === true,
        ...(this.options.maxImageComparisons !== undefined
          ? { maxComparisons: this.options.maxImageComparisons }
          : {}),
      });
      crowded = image.crowded;
      places.push(...image.matches.map(({ bounds }) => ({ bounds })));
    } else if (target.by === "text" && ocr) {
      const words = await ocr.read(frame.image, area, context.signal, {
        pixelRatio: frame.pixelRatio,
      });
      const matches = matchText(
        segmentsOf(words, { signal: context.signal }),
        target.text,
        target.match ?? "exact",
        { signal: context.signal },
      );
      const { occurrence } = target;
      places.push(
        ...(occurrence === undefined
          ? matches
          : matches.slice(occurrence, occurrence + 1)
        ).map(({ bounds, text, segment }) => ({ bounds, name: text, segment })),
      );
    }
    context.signal.throwIfAborted();

    const refs = new Map<string, Found>();
    for (const place of places.slice(0, max)) {
      const found = this.keep(frame, target, place);
      refs.set(found.match.ref, found);
    }
    if (options.keepRefs === "always" || places.length > 1 || crowded) {
      this.found.set(context.deskId, refs);
    }
    return {
      ok: true,
      found: [...refs.values()],
      total: places.length,
      truncated: places.length > max || crowded,
      crowded,
    };
  }

  private keep(
    frame: Frame,
    target: VisionTarget,
    place: { bounds: DeskBounds; name?: string; segment?: string },
  ): Found {
    const middle = centre(place.bounds);
    const w = Math.min(place.bounds.w, CHECK_AREA.w);
    const h = Math.min(place.bounds.h, CHECK_AREA.h);
    // Taken from screen coordinates and back, so a later capture cuts out the same pixels.
    const area = toScreen(frame, {
      x: middle.x - Math.floor(w / 2),
      y: middle.y - Math.floor(h / 2),
      w,
      h,
    });
    const part = toImage(frame, area);
    return {
      match: {
        ref: `${VISION_REF_PREFIX}${++this.counter}`,
        role: target.by,
        ...(place.name !== undefined ? { name: place.name } : {}),
        enabled: true,
        visible: true,
        bounds: toScreen(frame, place.bounds),
      },
      ...(place.segment !== undefined ? { segment: place.segment } : {}),
      area,
      pixels: part ? crop(frame.image, part).rgb : new Uint8Array(0),
    };
  }

  /** The size the picture should have now, from the display scale it was recorded at. */
  private async expectedScale(
    target: DeskImageTarget,
    context: ActContext,
  ): Promise<number> {
    const { recordedScale } = target;
    const provider = this.backend as DeskBackend & ProviderExtras;
    if (!recordedScale || typeof provider.sessions !== "function") return 1;
    try {
      const scale = sessionScale(
        await provider.sessions(context.signal),
        context.deskId,
      );
      const expected = (scale ?? recordedScale) / recordedScale;
      return expected >= SCALE_HINT.min && expected <= SCALE_HINT.max
        ? expected
        : 1;
    } catch {
      return 1;
    }
  }
}

/**
 * The display scale of the session an action is for. A provider with one
 * session may not name it; with several, an unnamed desk gets no hint.
 */
export function sessionScale(
  sessions: ReadonlyArray<{ sessionKey?: string; scale: number }>,
  deskId: string,
): number | undefined {
  const session =
    sessions.find((s) => s.sessionKey === deskId) ??
    (sessions.length === 1 ? sessions[0] : undefined);
  return session?.scale;
}

/**
 * How many matches a `find` keeps: the request's `max` when it is a whole
 * number from 1 to the contract's `findMax`, else the contract default. The
 * desk guard checks `max` already; this keeps an in-process caller to the
 * same bound, since every kept match holds a ref and a crop of the screen.
 */
export function findLimit(max: unknown): number {
  const { findMax, findMaxDefault } = DESK_V3_LIMITS;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1) {
    return findMaxDefault;
  }
  return Math.min(max, findMax);
}

/** Decode and check the picture of an image target. It comes from a workflow, so nothing about it is trusted. */
function readPicture(
  target: DeskImageTarget,
): { ok: true; image: Raster } | Failed {
  const invalid = (message: string): Failed =>
    fail("TARGET_NOT_FOUND", message, { matches: 0, reason: "image_invalid" });
  const { imageThresholdMin, imageThresholdMax, imagePixels, imagePngBytes } =
    DESK_V3_LIMITS;
  const { threshold } = target;
  // The target comes from a workflow: check the type the contract promises.
  const pngBase64: unknown = target.pngBase64;
  if (typeof pngBase64 !== "string" || pngBase64.length === 0) {
    return invalid("the target image is missing");
  }
  if (
    threshold !== undefined &&
    !(threshold >= imageThresholdMin && threshold <= imageThresholdMax)
  ) {
    return invalid("the match threshold is out of range");
  }
  if (pngBase64.length > Math.ceil(imagePngBytes / 3) * 4) {
    return invalid("the target image is too large");
  }
  let image: Raster;
  try {
    image = decodePng(Buffer.from(pngBase64, "base64"), {
      maxWidth: imagePixels,
      maxHeight: imagePixels,
      maxPixels: imagePixels * imagePixels,
      maxBytes: imagePngBytes,
      maxDecodedBytes: MAX_TEMPLATE_DECODED_BYTES,
    });
  } catch (err) {
    return invalid(
      `the target image cannot be read: ${err instanceof PngError ? err.message : "unknown format"}`,
    );
  }
  if (Math.min(image.width, image.height) < MIN_SIDE) {
    return invalid(`the target image is smaller than ${MIN_SIDE} pixels`);
  }
  if (contrast(image) < MIN_CONTRAST) {
    return invalid(
      "the target image is blank, so it would match any empty area",
    );
  }
  return { ok: true, image };
}
