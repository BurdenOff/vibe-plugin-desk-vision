import { describe, expect, test } from "bun:test";

import type {
  HostServices,
  ProfileContext,
} from "@vibecontrols/plugin-sdk/contract";

import createPlugin, {
  createDeskVisionPlugin,
  DESK_VISION_CONFIG,
  type VisionProvider,
} from "../index.js";
import { type findTesseract, TesseractEngine } from "../ocr.js";
import { FakeDesk, tempDir } from "./helpers.js";

type Find = typeof findTesseract;

async function start(find: Find, config: Record<string, string> = {}) {
  const lines: string[] = [];
  const log = (...parts: unknown[]) => void lines.push(parts.join(" "));
  const profile: ProfileContext = {
    name: "default",
    dataDir: tempDir(),
    logger: { info: log, warn: log, error: log, debug: log },
  };
  const providers: Array<{ type: string; name: string; provider: unknown }> =
    [];
  const host: HostServices = {
    serviceRegistry: {
      registerProvider: (type, provider, name) =>
        void providers.push({ type, name, provider }),
    },
    getConfig: async (key) => config[key],
  };
  const plugin = createDeskVisionPlugin({ findTesseract: find })(profile);
  await plugin.onServerStart?.({}, host);
  return { plugin, providers, text: () => lines.join("\n") };
}

describe("the plugin", () => {
  test("registers one provider under its own type, so no desk changes", async () => {
    let asked: Parameters<Find>[0];
    const { plugin, providers, text } = await start(
      async (options) => {
        asked = options;
        return {
          ok: true,
          engine: new TesseractEngine("/opt/t", "5.3.4", "deu"),
        };
      },
      {
        [DESK_VISION_CONFIG.tesseract]: " /opt/t ",
        [DESK_VISION_CONFIG.languages]: "deu",
      },
    );
    expect(asked).toEqual({ configuredPath: "/opt/t", languages: "deu" });
    expect(providers.map(({ type, name }) => [type, name])).toEqual([
      ["desk-vision", "desk-vision"],
    ]);
    const provider = providers[0]!.provider as VisionProvider;
    expect(provider).toMatchObject({
      kind: "vision",
      deskContractVersion: 3,
      ocrVersion: "5.3.4",
    });
    expect(provider.wrap(new FakeDesk()).capabilities().targetKinds).toContain(
      "text",
    );
    expect(
      provider
        .wrap(new FakeDesk("windows"), {
          captureCheck: async () => ({ verdict: "approved" }),
        })
        .capabilities().targetKinds,
    ).toContain("image");
    expect(plugin.version).toMatch(/^\d{4}\.\d{3,4}\.\d+$/);
    expect(text()).toContain("dormant");
    await plugin.onServerStop?.({ reason: "shutdown" });
    expect(text()).toContain("desk vision stopped (shutdown)");
  });

  test("offers image targets alone when Tesseract is missing", async () => {
    const { providers, text } = await start(async () => ({
      ok: false,
      reason: "Tesseract is not installed",
    }));
    const provider = providers[0]!.provider as VisionProvider;
    expect(provider.ocrVersion).toBeNull();
    const { targetKinds } = provider.wrap(new FakeDesk()).capabilities();
    expect(targetKinds).toContain("image");
    expect(targetKinds).not.toContain("text");
    expect(text()).toContain(
      "OCR targets are not offered: Tesseract is not installed",
    );
  });

  test("the default export is the factory the agent calls", () => {
    expect(typeof createPlugin).toBe("function");
  });
});
