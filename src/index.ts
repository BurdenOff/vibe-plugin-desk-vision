/**
 * @vibecontrols/vibe-plugin-desk-vision
 *
 * Image and OCR targets for FluidGrids desktop robots (plan package P2-15,
 * BOFF-19237; fluidgrids-specs `contracts/desk-contract-v3.md` section 4,
 * document 05 section 7, document 26 DR10 and DR11).
 *
 * This is not a desk of its own. It adds two ways of finding things to the
 * desk provider that is in use: a picture of the element, and visible text
 * read by OCR. See `backend.ts`.
 *
 * The plugin registers a {@link VisionProvider} under its own provider type,
 * `desk-vision`, not under `desk`. The desk meta (`vibe-plugin-desk`) lists,
 * elects and routes only `desk` providers, so installing this plugin changes
 * nothing for existing desks. It is dormant until plan package P2-04a makes
 * the meta wrap the active provider with {@link VisionProvider.wrap} inside
 * its guard.
 *
 * Configuration (`vibe config --set <key>=<value>`, owner only):
 *   desk-vision.tesseract   absolute path of the Tesseract 5 program
 *                           (default: where the system package installs it)
 *   desk-vision.languages   Tesseract language data, such as `eng+deu`
 *                           (default: `eng`)
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  HostServices,
  PluginStopContext,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";
import type { DeskBackend } from "@vibecontrols/plugin-sdk/desk";
import { createLifecycleHooks } from "@vibecontrols/plugin-sdk/lifecycle";
import { BoundLogger } from "@vibecontrols/plugin-sdk/log";

import { VisionDesk } from "./backend.js";
import type { CaptureCheck } from "./capture.js";
import { findTesseract, type OcrEngine } from "./ocr.js";

const PLUGIN_NAME = "desk-vision";
const PLUGIN_PACKAGE_NAME = "@vibecontrols/vibe-plugin-desk-vision";
const PLUGIN_VERSION = getPluginVersion();

/** The provider type this plugin registers under. The desk meta does not route it yet (P2-04a). */
export const VISION_PROVIDER_TYPE = "desk-vision";

export const DESK_VISION_CONFIG = {
  tesseract: "desk-vision.tesseract",
  languages: "desk-vision.languages",
} as const;

/** What the desk meta finds under {@link VISION_PROVIDER_TYPE}. */
export interface VisionProvider {
  readonly kind: "vision";
  readonly deskContractVersion: 3;
  /** The OCR engine's version, or null when text cannot be read from pixels. */
  readonly ocrVersion: string | null;
  /**
   * Add image and OCR targets to a desk provider. Wrap once per provider and
   * put the result inside the desk guard; it keeps the refs of the last find.
   * Desks other than X11 need `captureCheck` (document 26, DR10).
   */
  wrap(
    backend: DeskBackend,
    options?: { captureCheck?: CaptureCheck },
  ): VisionDesk;
}

function getPluginVersion(): string {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 10 && dir && dir !== dirname(dir); i++) {
      const pkgPath = joinPath(dir, "package.json");
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
            name?: string;
            version?: string;
          };
          if (
            pkg.name === PLUGIN_PACKAGE_NAME &&
            typeof pkg.version === "string"
          ) {
            return pkg.version;
          }
        } catch {
          /* malformed package.json: keep walking up */
        }
      }
      dir = dirname(dir);
    }
  } catch {
    /* fall through */
  }
  return "0.0.0";
}

export function createVisionProvider(ocr?: OcrEngine): VisionProvider {
  return {
    kind: "vision",
    deskContractVersion: 3,
    ocrVersion: ocr?.version ?? null,
    wrap: (backend, options = {}) =>
      new VisionDesk(backend, {
        ...(ocr ? { ocr } : {}),
        ...(options.captureCheck ? { captureCheck: options.captureCheck } : {}),
      }),
  };
}

export interface DeskVisionPluginOptions {
  /** Replaces the Tesseract lookup. Tests only. */
  findTesseract?: typeof findTesseract;
}

export function createDeskVisionPlugin(
  options: DeskVisionPluginOptions = {},
): VibePluginFactory {
  return (ctx: ProfileContext): VibePlugin => {
    const log = new BoundLogger(ctx.logger, PLUGIN_NAME);

    const lifecycle = createLifecycleHooks({
      name: PLUGIN_NAME,
      telemetryEventName: "desk-vision.ready",
      onInit: async (host: HostServices) => {
        const read = async (key: string) =>
          (await host.getConfig?.(key))?.trim() || undefined;
        const configuredPath = await read(DESK_VISION_CONFIG.tesseract);
        const languages = await read(DESK_VISION_CONFIG.languages);
        const found = await (options.findTesseract ?? findTesseract)({
          ...(configuredPath ? { configuredPath } : {}),
          ...(languages ? { languages } : {}),
        });
        if (found.ok) {
          log.info(
            `OCR through Tesseract ${found.engine.version} (${found.engine.languages})`,
          );
        } else {
          log.warn(`OCR targets are not offered: ${found.reason}`);
        }
        host.serviceRegistry?.registerProvider?.(
          VISION_PROVIDER_TYPE,
          createVisionProvider(found.ok ? found.engine : undefined),
          PLUGIN_NAME,
        );
        log.info(
          "image and OCR targets registered; dormant until the desk meta speaks desk contract v3",
        );
      },
      onShutdown: (context?: PluginStopContext) => {
        log.info(`desk vision stopped (${context?.reason ?? "shutdown"})`);
      },
    });

    return {
      name: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      description:
        "RPA desk vision: image and OCR targets on top of the active desk provider",
      tags: ["backend", "provider"],
      capabilities: {
        telemetry: true,
      },
      onServerStart: lifecycle.onServerStart,
      onServerStop: lifecycle.onServerStop,
    };
  };
}

export const createPlugin: VibePluginFactory = createDeskVisionPlugin();

export default createPlugin;

export {
  VISION_REF_PREFIX,
  VisionDesk,
  type VisionDeskOptions,
  type VisionText,
} from "./backend.js";
export type { CaptureCheck, CaptureVerdict } from "./capture.js";
export { findTesseract, OCR_LIMITS, type OcrEngine } from "./ocr.js";
export type { OcrWord } from "./text.js";
