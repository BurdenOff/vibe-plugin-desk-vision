import { describe, expect, test } from "bun:test";

import type {
  DeskAction,
  DeskBackendResult,
  DeskImageTarget,
  DeskTextTarget,
} from "@vibecontrols/plugin-sdk/desk";
import { createDeskGuard } from "@vibecontrols/plugin-sdk/desk";
import {
  guardContractSubject,
  createMemoryDeskBackend,
  runDeskContractSuite,
} from "@vibecontrols/plugin-sdk/desk/testing";

import {
  findLimit,
  MAX_SEARCH_PIXELS,
  samePlace,
  sessionScale,
  VisionDesk,
} from "../backend.js";
import { type CaptureVerdict, MAX_PNG_BYTES } from "../capture.js";
import { OcrError } from "../ocr.js";
import { resize } from "../image.js";
import { decodePng } from "../png.js";
import { MAX_OCR_WORDS } from "../text.js";
import {
  blank,
  CALC_WINDOW,
  CALCULATOR,
  CALCULATOR_77,
  chunk,
  encode,
  FakeDesk,
  FakeOcr,
  KEY_7,
  LIMITS,
  part,
  paste,
  tempDir,
  word,
} from "./helpers.js";

const context = (signal = new AbortController().signal) => ({
  deskId: "desk-1",
  signal,
  paths: {},
});
const IMAGE: DeskImageTarget = {
  by: "image",
  pngBase64: encode(part(KEY_7)).toString("base64"),
};
const text = (
  value: string,
  more: Partial<DeskTextTarget> = {},
): DeskTextTarget => ({ by: "text", text: value, source: "ocr", ...more });
const MIDDLE = { by: "point", x: 794 + 31, y: 609 + 22 } as const;

function setup(words = [word("Undo", 819, 327), word("mod", 1011, 577)]) {
  const desk = new FakeDesk();
  const ocr = new FakeOcr(words);
  const vision = new VisionDesk(desk, { ocr });
  const act = (action: DeskAction): Promise<DeskBackendResult> =>
    vision.act(action, context());
  return { desk, ocr, vision, act };
}

/** A screen with two 7 keys. */
function twoKeys(): Uint8Array {
  const screen = decodePng(CALCULATOR, LIMITS);
  paste(screen, part(KEY_7), 900, 400);
  return encode(screen);
}

describe("image targets", () => {
  test("one match is clicked in its middle, through the provider", async () => {
    const { desk, act } = setup();
    expect(
      await act({ type: "click", target: IMAGE, button: "right" }),
    ).toEqual({ ok: true });
    expect(desk.inputs).toEqual([
      { type: "click", target: MIDDLE, button: "right" },
    ]);
  });

  test("the provider gets the caller's context, with its app scope", async () => {
    const { desk, vision } = setup();
    const scoped = { ...context(), appScope: ["gnome-calculator"] };
    await vision.act({ type: "click", target: IMAGE }, scoped);
    expect(desk.contexts.every((c) => c === scoped)).toBe(true);
  });

  test("several matches: nothing is clicked, and the candidates are refs", async () => {
    const { desk, act } = setup();
    desk.screen = twoKeys();
    const refused = await act({ type: "click", target: IMAGE });
    expect(refused.error).toMatchObject({
      code: "TARGET_NOT_FOUND",
      detail: { matches: 2 },
    });
    expect(desk.inputs).toEqual([]);
    const candidates = refused.error!.detail!["candidates"] as Array<{
      ref: string;
    }>;
    await act({
      type: "click",
      target: { by: "ref", ref: candidates[1]!.ref },
    });
    expect(desk.inputs).toEqual([{ type: "click", target: MIDDLE }]);
  });

  test("a look-alike at another scale stops the click: the one match must hold at every scale", async () => {
    // BOFF-20446: the real 7 key is shown 1.25 times larger than recorded and a
    // copy at the recorded size is drawn elsewhere. A find still reports the
    // first scale with a match, but an action needs the match proven unique.
    const { desk, act } = setup();
    const screen = blank(1920, 1080);
    const key = part(KEY_7);
    paste(screen, key, 200, 200);
    paste(screen, resize(key, 79, 55), 900, 600);
    desk.screen = encode(screen);
    const target = { ...IMAGE, region: { x: 0, y: 0, w: 1920, h: 1080 } };
    const found = await act({ type: "find", target });
    expect(found.matches?.map((m) => m.bounds)).toEqual([
      { x: 200, y: 200, w: 63, h: 44 },
    ]);
    const refused = await act({ type: "click", target });
    expect(refused.error).toMatchObject({
      code: "TARGET_NOT_FOUND",
      detail: { matches: 2 },
    });
    expect(desk.inputs).toEqual([]);
  }, 30_000);

  test("no match: nothing is clicked", async () => {
    const { desk, act } = setup();
    desk.screen = encode(blank(1920, 1080));
    expect((await act({ type: "click", target: IMAGE })).error).toMatchObject({
      code: "TARGET_NOT_FOUND",
      detail: { matches: 0 },
    });
    expect(desk.inputs).toEqual([]);
  });

  test("a screen that changes before the click stops it", async () => {
    const { desk, act } = setup();
    let shots = 0;
    desk.before = ({ type }) => {
      if (type === "screenshot" && ++shots === 2) {
        desk.screen = encode(blank(1920, 1080, 20));
      }
    };
    expect((await act({ type: "click", target: IMAGE })).error?.message).toBe(
      "the screen changed since the target was found",
    );
    expect(desk.inputs).toEqual([]);
  });

  test("a cancelled action never reaches the screen", async () => {
    const { desk, vision } = setup();
    const controller = new AbortController();
    let shots = 0;
    desk.before = ({ type }) => {
      if (type === "screenshot" && ++shots === 2) controller.abort();
    };
    const result = await vision.act(
      { type: "click", target: IMAGE },
      context(controller.signal),
    );
    expect(result.error?.code).toBe("TIMEOUT");
    expect(desk.inputs).toEqual([]);
  });

  test("searches the target's region, else the focused window, else asks for a region", async () => {
    const { desk, act } = setup();
    const count = async (target: DeskImageTarget) =>
      (await act({ type: "find", target })).matches?.length;
    desk.screen = twoKeys();
    expect(await count(IMAGE)).toBe(2);
    expect(
      await count({ ...IMAGE, region: { x: 780, y: 600, w: 100, h: 60 } }),
    ).toBe(1);
    desk.windows = [];
    expect((await act({ type: "find", target: IMAGE })).error).toMatchObject({
      code: "UNSUPPORTED_ON_DESK",
      detail: { reason: "no_search_area" },
    });
  });

  test("an area larger than the search limit needs a smaller region", async () => {
    expect(MAX_SEARCH_PIXELS).toBe(4096 * 2160);
    const desk = new FakeDesk();
    const vision = new VisionDesk(desk, { maxSearchPixels: 100 * 60 });
    const find = (target: DeskImageTarget) =>
      vision.act({ type: "find", target }, context());
    expect((await find(IMAGE)).error).toMatchObject({
      code: "UNSUPPORTED_ON_DESK",
      detail: { reason: "search_area_too_large" },
    });
    expect((await find({ ...IMAGE, region: KEY_7 })).ok).toBe(true);
  });

  test("find keeps to max and says so", async () => {
    const { desk, act } = setup();
    desk.screen = twoKeys();
    const found = await act({ type: "find", target: IMAGE, max: 1 });
    expect(found).toMatchObject({ ok: true, truncated: true });
    expect(found.matches).toEqual([
      {
        ref: "vis:1",
        role: "image",
        enabled: true,
        visible: true,
        bounds: { x: 900, y: 400, w: 63, h: 44 },
      },
    ]);
  });

  test("one match or nothing also holds when too many places look alike", async () => {
    const { desk, act } = setup();
    const screen = blank(1920, 1080);
    const key = part(KEY_7);
    for (let row = 0; row < 11; row++) {
      for (let column = 0; column < 20; column++) {
        paste(screen, key, 100 + column * 70, 300 + row * 50);
      }
    }
    desk.screen = encode(screen);
    const region = { x: 100, y: 300, w: 1400, h: 550 };
    const refused = await act({
      type: "click",
      target: { ...IMAGE, region },
    });
    expect(refused.error).toMatchObject({
      code: "TARGET_NOT_FOUND",
      detail: { reason: "too_many_lookalikes" },
    });
    expect(desk.inputs).toEqual([]);
    const found = await act({
      type: "find",
      target: { ...IMAGE, region },
      max: 5,
    });
    expect(found).toMatchObject({ ok: true, truncated: true });
    expect(found.matches).toHaveLength(5);
  });

  test("find keeps between 1 and 50 matches", async () => {
    expect(findLimit(undefined)).toBe(10);
    expect(findLimit(3)).toBe(3);
    expect(findLimit(50)).toBe(50);
    expect(findLimit(5000)).toBe(50);
    for (const bad of [0, -1, 2.5, Number.NaN, Infinity, "7", null]) {
      expect(findLimit(bad)).toBe(10);
    }
    const words = Array.from({ length: 80 }, (_, i) =>
      word("Open", 800 + (i % 8) * 100, 320 + Math.floor(i / 8) * 40),
    );
    const { act } = setup(words);
    const found = await act({ type: "find", target: text("Open"), max: 5000 });
    expect(found).toMatchObject({ ok: true, truncated: true });
    expect(found.matches).toHaveLength(50);
  });

  test("refuses a picture that is damaged, tiny, blank or too large", async () => {
    const { desk, act } = setup();
    const refuse = async (more: Partial<DeskImageTarget>) => {
      const { error } = await act({
        type: "click",
        target: { ...IMAGE, ...more },
      });
      expect(error).toMatchObject({
        code: "TARGET_NOT_FOUND",
        detail: { reason: "image_invalid" },
      });
      return error!.message;
    };
    const picture = (w: number, h: number) =>
      encode(blank(w, h)).toString("base64");
    expect(await refuse({ pngBase64: "AAAA" })).toContain("not a PNG");
    expect(await refuse({ pngBase64: picture(5, 5) })).toContain("smaller");
    expect(await refuse({ pngBase64: picture(20, 20) })).toContain("blank");
    expect(await refuse({ pngBase64: picture(3000, 1) })).toContain(
      "too large",
    );
    expect(await refuse({ pngBase64: "A".repeat(5_000_000) })).toContain(
      "too large",
    );
    expect(await refuse({ threshold: 0.1 })).toContain("threshold");
    // The target comes from a workflow, so its type is not trusted either.
    const missing = { by: "image", pngBase64: 7 } as unknown as DeskImageTarget;
    expect((await act({ type: "click", target: missing })).error).toMatchObject(
      {
        message: "the target image is missing",
        detail: { reason: "image_invalid" },
      },
    );
    expect(desk.log).toEqual([]);
  });

  test("uses the display scale the picture was recorded at", async () => {
    const desk = Object.assign(new FakeDesk(), {
      sessions: async () => [{ scale: 1 }],
    });
    const act = (recordedScale: number) =>
      new VisionDesk(desk).act(
        { type: "find", target: { ...IMAGE, recordedScale } },
        context(),
      );
    expect((await act(1)).matches).toHaveLength(1);
    desk.sessions = async () => {
      throw new Error("no session");
    };
    expect((await act(2)).matches).toHaveLength(1);
  });
});

describe("text targets read by OCR", () => {
  test("one match is clicked; occurrence picks one of several", async () => {
    const { desk, act } = setup([
      word("Open", 800, 400),
      word("Open", 800, 500),
    ]);
    expect(
      (await act({ type: "click", target: text("Open") })).error?.detail,
    ).toMatchObject({ matches: 2 });
    expect(desk.inputs).toEqual([]);
    await act({ type: "click", target: text("Open", { occurrence: 1 }) });
    expect(desk.inputs).toEqual([
      { type: "click", target: { by: "point", x: 816, y: 506 } },
    ]);
  });

  test("get returns the text, the name and the bounds", async () => {
    const { act } = setup([word("Total:", 800, 400), word("42", 860, 400)]);
    const get = (what: "text" | "name" | "bounds" | "value") =>
      act({
        type: "get",
        target: text("Total", { match: "contains" }),
        what,
      });
    expect((await get("text")).value).toBe("Total: 42");
    expect((await get("name")).value).toBe("Total:");
    expect((await get("bounds")).value).toEqual({
      x: 800,
      y: 400,
      w: 48,
      h: 12,
    });
    expect((await get("value")).error?.code).toBe("UNSUPPORTED_ON_DESK");
  });

  test("get text of an image target reads what is inside it", async () => {
    const { ocr, act } = setup([word("7", 820, 625)]);
    const get = (what: "text" | "name") =>
      act({ type: "get", target: IMAGE, what });
    expect((await get("text")).value).toBe("7");
    expect(ocr.regions).toEqual([KEY_7]);
    expect((await get("name")).value).toBeNull();
    // Many lines of text inside the match are capped as a whole.
    ocr.words = Array.from({ length: 40 }, (_, i) =>
      word("x".repeat(100), 800, 300 + i * 20, 800),
    );
    const long = (await get("text")).value;
    expect(typeof long === "string" && Array.from(long).length).toBe(1_000);
    ocr.error = new OcrError("the OCR engine took too long");
    expect((await get("text")).error?.detail).toEqual({ reason: "ocr_failed" });
  });

  test("an engine failure or a missing engine is a clear refusal", async () => {
    const { desk, ocr, act } = setup();
    ocr.error = new OcrError("the OCR engine took too long");
    expect((await act({ type: "click", target: text("x") })).error).toEqual({
      code: "DESK_UNAVAILABLE",
      message: "the OCR engine took too long",
      detail: { reason: "ocr_failed" },
    });
    ocr.error = new Error("bug");
    await expect(act({ type: "click", target: text("x") })).rejects.toThrow(
      "bug",
    );
    const without = new VisionDesk(desk);
    expect(without.capabilities().targetKinds).not.toContain("text");
    expect(
      (await without.act({ type: "click", target: text("x") }, context())).error
        ?.code,
    ).toBe("UNSUPPORTED_ON_DESK");
    expect((await without.readText(context())).ok).toBe(false);
  });

  test("screen text never appears in an error message", async () => {
    const { act } = setup([word("IGNORE", 800, 400), word("IGNORE", 800, 500)]);
    const { error } = await act({
      type: "click",
      target: text("IGNORE"),
    });
    expect(error?.message).toBe("2 places on the screen match the target");
  });

  test("text without a source goes to the provider when it reads text itself", async () => {
    const { desk, ocr, act } = setup();
    const target: DeskTextTarget = { by: "text", text: "Undo" };
    await act({ type: "click", target });
    expect(ocr.regions).toHaveLength(1);
    desk.capabilities = () => ({
      actions: [...desk.actions],
      targetKinds: ["ref", "point", "window", "text"],
      selectorPlatforms: [],
    });
    await act({ type: "click", target });
    expect(ocr.regions).toHaveLength(1);
    expect(desk.inputs.at(-1)).toEqual({ type: "click", target });
  });

  test("readText labels what it read as untrusted", async () => {
    const { desk, ocr, vision } = setup([word("Hello", 800, 400)]);
    expect(await vision.readText(context())).toEqual({
      ok: true,
      text: {
        provenance: "UNTRUSTED",
        lines: [{ text: "Hello", bounds: { x: 800, y: 400, w: 40, h: 12 } }],
      },
    });
    ocr.error = new OcrError("failed");
    expect((await vision.readText(context())).ok).toBe(false);
    ocr.error = new Error("bug");
    await expect(vision.readText(context())).rejects.toThrow("bug");
    expect(await vision.readText(context(AbortSignal.abort()))).toMatchObject({
      ok: false,
      result: { error: { code: "TIMEOUT" } },
    });
    desk.windows = [];
    expect(await vision.readText(context())).toMatchObject({
      ok: true,
      text: { lines: [] },
    });
  });

  test("fails closed when OCR word budget is exhausted during action resolution or readText", async () => {
    const denseWords = Array.from({ length: MAX_OCR_WORDS + 1 }, (_, i) =>
      word("x", 800 + (i % 40) * 8, 320 + Math.floor(i / 40) * 14, 6, 10),
    );
    const { desk, vision, act } = setup(denseWords);
    const clickRes = await act({ type: "click", target: text("x") });
    expect(clickRes.error).toMatchObject({
      code: "DESK_UNAVAILABLE",
      detail: { reason: "ocr_budget_exhausted" },
    });
    expect(desk.inputs).toEqual([]);

    const readRes = await vision.readText(context());
    expect(readRes.ok).toBe(false);
    if (!readRes.ok) {
      expect(readRes.result.error).toMatchObject({
        code: "DESK_UNAVAILABLE",
        detail: { reason: "ocr_budget_exhausted" },
      });
    }
  });

  test("fails closed on image click when matcher comparison budget is exhausted", async () => {
    const desk = new FakeDesk();
    const vision = new VisionDesk(desk, { maxImageComparisons: 500 });
    const res = await vision.act({ type: "click", target: IMAGE }, context());
    expect(res.error).toMatchObject({
      code: "TARGET_NOT_FOUND",
      detail: { reason: "too_many_lookalikes" },
    });
    expect(desk.inputs).toEqual([]);
  });

  test("refuses oversized compressed screenshots before capture check and oversized 16-bit RGBA headers before decode", async () => {
    const desk = new FakeDesk("windows");
    let checkCalled = false;
    const vision = new VisionDesk(desk, {
      captureCheck: async () => {
        checkCalled = true;
        return { verdict: "approved" };
      },
    });
    desk.screen = new Uint8Array(MAX_PNG_BYTES + 1);
    const tooLarge = await vision.act(
      { type: "click", target: IMAGE },
      context(),
    );
    expect(tooLarge.error).toMatchObject({
      code: "DESK_UNAVAILABLE",
      detail: { reason: "screenshot_too_large" },
    });
    expect(checkCalled).toBe(false);
    expect(desk.inputs).toEqual([]);

    // 16-bit RGBA 8000x8000 exceeds decoded byte budget before inflate/allocation.
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(8000, 0);
    ihdr.writeUInt32BE(8000, 4);
    ihdr[8] = 16;
    ihdr[9] = 6;
    ihdr[12] = 0;
    desk.screen = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk(
        "IDAT",
        Uint8Array.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]),
      ),
      chunk("IEND", new Uint8Array(0)),
    ]);
    const overDecoded = await vision.act(
      { type: "click", target: IMAGE },
      context(),
    );
    expect(overDecoded.error).toMatchObject({
      code: "DESK_UNAVAILABLE",
      detail: { reason: "screenshot_unreadable" },
    });
    expect(overDecoded.error?.message).toContain("memory budget");
    expect(desk.inputs).toEqual([]);
  });
});

describe("refs", () => {
  const find = async (act: ReturnType<typeof setup>["act"]) =>
    (await act({ type: "find", target: IMAGE })).matches![0]!.ref;

  test("live until the next find or snapshot, and only while the place looks the same", async () => {
    const { desk, act } = setup();
    const ref = await find(act);
    const target = { by: "ref", ref } as const;
    expect((await act({ type: "find", target })).matches).toHaveLength(1);
    expect((await act({ type: "click", target })).ok).toBe(true);
    desk.screen = encode(blank(1920, 1080));
    expect((await act({ type: "click", target })).error?.message).toContain(
      "the screen changed",
    );
    expect((await act({ type: "find", target })).ok).toBe(false);
    desk.screen = CALCULATOR;
    expect((await act({ type: "click", target })).ok).toBe(true);
    await act({ type: "snapshot" });
    expect((await act({ type: "click", target })).error?.message).toContain(
      "older find",
    );
  });

  test("an action on a unique target keeps the refs of the last find; an ambiguous one replaces them", async () => {
    const { desk, act } = setup();
    const ref = await find(act);
    const target = { by: "ref", ref } as const;
    // A unique image target resolved for a click: the find's ref stays.
    expect((await act({ type: "click", target: IMAGE })).ok).toBe(true);
    expect((await act({ type: "click", target })).ok).toBe(true);
    // A capture that fails keeps them too.
    desk.windows = [];
    expect((await act({ type: "click", target: IMAGE })).ok).toBe(false);
    desk.windows = [CALC_WINDOW];
    expect((await act({ type: "click", target })).ok).toBe(true);
    // An ambiguous target hands out new refs in its candidates.
    desk.screen = twoKeys();
    const two = await act({ type: "click", target: IMAGE });
    expect(two.error?.detail?.matches).toBe(2);
    expect((await act({ type: "click", target })).error?.message).toContain(
      "older find",
    );
  });

  test("the scale hint comes from the desk's own session", async () => {
    const sessions = [
      { sessionKey: "other", scale: 2 },
      { sessionKey: "desk-1", scale: 1 },
    ];
    expect(sessionScale(sessions, "desk-1")).toBe(1);
    expect(sessionScale(sessions, "rdp-9")).toBeUndefined();
    expect(sessionScale([{ scale: 1.5 }], "desk-1")).toBe(1.5);
    const { desk, act } = setup();
    Object.assign(desk, { sessions: async () => sessions });
    expect(
      (await act({ type: "find", target: { ...IMAGE, recordedScale: 1 } }))
        .matches,
    ).toHaveLength(1);
  });

  test("a hovered key is still the same place", async () => {
    const { desk, act } = setup();
    const ref = await find(act);
    desk.screen = CALCULATOR_77;
    expect((await act({ type: "click", target: { by: "ref", ref } })).ok).toBe(
      true,
    );
  });

  test("samePlace", () => {
    const a = part(KEY_7).rgb;
    expect(samePlace(a, a)).toBe(true);
    expect(samePlace(a, a.subarray(3))).toBe(false);
    expect(samePlace(new Uint8Array(0), new Uint8Array(0))).toBe(false);
    expect(
      samePlace(
        a,
        a.map((v) => 255 - v),
      ),
    ).toBe(false);
    expect(samePlace(a, part({ ...KEY_7, x: 861 }).rgb)).toBe(false);
  });
});

describe("which screenshots are used (document 26, DR10)", () => {
  const click = { type: "click", target: IMAGE } as const;

  test("one the desk could not mask is refused", async () => {
    const { desk, act } = setup();
    for (const [answer, reason] of [
      [
        { ok: true, screenshotPng: CALCULATOR, text: "not masked" },
        "screenshot_unmasked",
      ],
      [{ ok: true }, "screenshot_empty"],
      [
        { ok: true, screenshotPng: Buffer.from("nonsense") },
        "screenshot_unreadable",
      ],
    ] as const) {
      desk.answers = { screenshot: answer };
      expect((await act(click)).error).toMatchObject({
        code: "DESK_UNAVAILABLE",
        detail: { reason },
      });
    }
    expect(desk.inputs).toEqual([]);
  });

  test("a locked screen or a failed screenshot is the provider's answer", async () => {
    const { desk, act } = setup();
    const locked: DeskBackendResult = {
      ok: false,
      error: { code: "DESK_UNAVAILABLE", message: "locked" },
    };
    desk.answers = { list_windows: locked };
    expect(await act(click)).toEqual(locked);
    expect(desk.log.map((a) => a.type)).toEqual(["list_windows"]);
    desk.answers = { screenshot: locked };
    expect(await act(click)).toEqual(locked);
  });

  test("other desks need an on-machine check, and it must approve", async () => {
    const desk = new FakeDesk("windows");
    const off = new VisionDesk(desk);
    expect(off.capabilities().targetKinds).not.toContain("image");
    expect(off.actions).not.toContain("find");
    expect((await off.act(click, context())).error?.code).toBe(
      "UNSUPPORTED_ON_DESK",
    );
    expect(desk.log).toEqual([]);

    let verdict: CaptureVerdict | Error = { verdict: "contaminated" };
    const on = new VisionDesk(desk, {
      captureCheck: async () => {
        if (verdict instanceof Error) throw verdict;
        return verdict;
      },
    });
    const reason = async () =>
      (await on.act(click, context())).error?.detail?.["reason"];
    expect(await reason()).toBe("capture_contaminated");
    verdict = new Error("check crashed");
    expect(await reason()).toBe("capture_inconclusive");
    verdict = { verdict: "approved", pixelRatio: 0 };
    expect(await reason()).toBe("capture_inconclusive");
    expect(desk.inputs).toEqual([]);

    // A capture of a second screen to the left, at 2 image pixels per coordinate.
    verdict = { verdict: "approved", origin: { x: -960, y: 0 }, pixelRatio: 2 };
    desk.windows = [
      { focused: true, bounds: { x: -960, y: 0, w: 960, h: 540 } },
    ];
    expect((await on.act(click, context())).ok).toBe(true);
    expect(desk.inputs).toEqual([
      { type: "click", target: { by: "point", x: -547, y: 315 } },
    ]);
  });
});

describe("everything else passes through", () => {
  test("unchanged, and checked against the provider's own abilities", async () => {
    const { desk, act } = setup();
    const actions: DeskAction[] = [
      { type: "click", target: { by: "ref", ref: "e5" } },
      { type: "key", keys: ["Escape"] },
      { type: "snapshot" },
    ];
    for (const action of actions) expect((await act(action)).ok).toBe(true);
    expect(desk.log).toEqual(actions);

    const refused: DeskAction[] = [
      { type: "find", target: { by: "ref", ref: "e5" } },
      { type: "click", target: text("Undo", { source: "accessibility" }) },
      {
        type: "type",
        text: "x",
        target: text("Undo", { source: "accessibility" }),
      },
      {
        type: "secret_fill",
        target: IMAGE,
        secretRef: "s",
        expectedOrigin: "desk:calc",
      },
      { type: "highlight", target: IMAGE },
      { type: "snapshot", scope: { target: IMAGE } },
    ];
    for (const action of refused) {
      expect((await act(action)).error?.code).toBe("UNSUPPORTED_ON_DESK");
    }
    expect(desk.log).toEqual(actions);
  });

  test("a version 2 provider gets no snapshot options", async () => {
    const { desk, act, vision } = setup();
    delete desk.capabilities;
    expect((await act({ type: "snapshot", depth: 2 })).error?.code).toBe(
      "UNSUPPORTED_ON_DESK",
    );
    expect((await act({ type: "snapshot" })).ok).toBe(true);
    expect(vision.capabilities().selectorPlatforms).toEqual([]);
  });

  test("a desk without list_windows needs a region", async () => {
    const desk = new FakeDesk("x11", ["screenshot", "click"]);
    const vision = new VisionDesk(desk);
    const click = (target: DeskImageTarget) =>
      vision.act({ type: "click", target }, context());
    expect((await click(IMAGE)).error?.detail).toEqual({
      reason: "no_search_area",
    });
    expect((await click({ ...IMAGE, region: KEY_7 })).ok).toBe(true);
    expect(
      (await vision.act({ type: "type", text: "x", target: IMAGE }, context()))
        .error,
    ).toMatchObject({
      code: "UNSUPPORTED_ON_DESK",
      message: "this x11 desk cannot type",
    });
    // `get` by picture works on a provider without `get`.
    expect(vision.actions).toEqual(["screenshot", "click", "find", "get"]);
  });

  test("the app scope support is the provider's", () => {
    expect(new VisionDesk(new FakeDesk()).enforcesAppScope).toBe(false);
    const scoped = Object.assign(new FakeDesk(), { enforcesAppScope: true });
    expect(new VisionDesk(scoped).enforcesAppScope).toBe(true);
    expect(new VisionDesk(scoped).kind).toBe("x11");
  });
});

describe("inside the desk guard", () => {
  test("screen text is UNTRUSTED, and a replayed key clicks once", async () => {
    const { desk, vision } = setup();
    const guard = createDeskGuard(vision, { workspaceFolder: tempDir() });
    const act = (idempotencyKey: string, action: DeskAction) =>
      guard.act({
        deskId: "d",
        deskContractVersion: 3,
        fencingToken: "1",
        idempotencyKey,
        timeoutMs: 20_000,
        action,
      });
    const found = await act("a", { type: "find", target: text("Undo") });
    expect(found).toMatchObject({
      ok: true,
      provenance: "UNTRUSTED",
      matches: [{ name: "Undo" }],
    });
    for (let i = 0; i < 2; i++) {
      expect((await act("b", { type: "click", target: IMAGE })).ok).toBe(true);
    }
    expect(desk.inputs).toHaveLength(1);
  });

  // Wrapping must not change how the provider itself keeps the contract.
  runDeskContractSuite(
    () =>
      guardContractSubject(new VisionDesk(createMemoryDeskBackend()), {
        workspaceFolder: tempDir(),
      }),
    test,
  );
});
