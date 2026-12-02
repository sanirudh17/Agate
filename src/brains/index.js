import { BrainError } from "../core/errors.js";
import { AcpBrain } from "./acp.js";
import { AnthropicBrain } from "./anthropic.js";
import { GeminiBrain } from "./gemini.js";
import { MockBrain } from "./mock.js";

import { DEFAULT_REAL_MODEL } from "../core/defaults.js";
export { DEFAULT_REAL_MODEL };

const PRODUCT_BRAIN_META = {
  aside: {
    nativeBrainStatus: "INFERRED",
    note: "Running local brain adapter for DOM-automation profile.",
  },
  comet: {
    nativeBrainStatus: "INFERRED",
    note: "Running local brain adapter for full-CDP profile.",
  },
  trycua: {
    nativeBrainStatus: "INFERRED",
    note: "Hybrid AXTree/DOM + optional vision planner.",
  },
  dia: {
    nativeBrainStatus: "UNKNOWN",
    note: "Running universal fallback brain.",
  },
  universal: {
    nativeBrainStatus: "CONFIRMED",
    note: "Universal real brain interface.",
  },
};

export function createBrain({
  brain = "acp",
  model,
  product = "trycua",
  batch = true,
  vision = false,
  allowTools = false,
  apiKey,
  baseUrl,
  cwd = process.cwd(),
  acpCommand = "opencode",
  transport = null,
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  const kind = brain === "auto" || !brain ? "acp" : String(brain).toLowerCase();
  const normalizedProduct = String(product ?? "trycua").toLowerCase();
  const canonicalProduct =
    normalizedProduct === "trikuwa" || normalizedProduct === "tri-kuwa" ? "trycua" : normalizedProduct;

  let instance;
  switch (kind) {
    case "acp":
      instance = new AcpBrain({
        command: acpCommand,
        cwd,
        model: model ?? DEFAULT_REAL_MODEL,
        product: canonicalProduct,
        batch,
        vision,
        allowTools,
        transport,
        logger,
      });
      break;
    case "anthropic":
      instance = new AnthropicBrain({
        apiKey,
        baseUrl,
        model: model ?? "claude-sonnet-4-20250514",
        product: canonicalProduct,
        batch,
        vision,
        fetchImpl,
      });
      break;
    case "gemini":
      instance = new GeminiBrain({
        apiKey,
        baseUrl,
        model: model ?? "gemini-3.5-flash-lite",
        product: canonicalProduct,
        batch,
        vision,
        fetchImpl,
      });
      break;
    case "mock":
      instance = new MockBrain({ batch });
      break;
    default:
      throw new BrainError(
        `Unknown brain "${brain}" (expected acp, anthropic, gemini, or mock)`,
      );
  }

  instance.meta = PRODUCT_BRAIN_META[canonicalProduct] ?? PRODUCT_BRAIN_META.universal;
  return instance;
}

export { AcpBrain, AnthropicBrain, GeminiBrain, MockBrain };
