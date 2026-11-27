import { resolveAdapter } from "./adapters/index.js";
import { createGeminiDecisionAddon } from "./addons/gemini-decision.js";
import { createBrain } from "./brains/index.js";
import { askAboutPage } from "./core/chat.js";
import { runAgent } from "./core/engine.js";
import { AgentSession } from "./core/session.js";
import { ToolRegistry } from "./core/tools.js";
import { createComputerUseTools } from "./os/computer-use.js";

/**
 * Single universal factory: wires ONE engine, ONE session state machine,
 * ONE tool registry, ONE real/mock brain (plus optional opt-in add-ons like
 * `addon: "decision"` for Gemini Decision 1), and ONE product adapter.
 */
export function createAgent({
  product = "trycua",
  model,
  brain = "acp",
  addon = null,
  driver,
  maxSteps = 20,
  batch = true,
  vision = false,
  allowOsInput = false,
  blockInput,
  allowAcpTools = false,
  apiKey,
  baseUrl,
  cwd = process.cwd(),
  fetchImpl,
  transport,
  acpCommand = "opencode",
  logger = console,
} = {}) {
  if (!driver) throw new TypeError("createAgent requires a browser driver");

  const session = new AgentSession({ maxSteps, label: String(product) });
  const tools = new ToolRegistry({ allowOsInput, logger });
  const computerUse = createComputerUseTools();

  const adapter = resolveAdapter(product, {
    driver,
    osWorker: computerUse.worker,
    allowOsInput,
    blockInput,
    logger,
  });

  tools.registerAll(adapter.tools());
  tools.registerAll(computerUse.tools);

  const identity = adapter.identity();
  let brainInstance;
  if (String(brain).toLowerCase() === "decision") {
    brainInstance = createGeminiDecisionAddon({
      apiKey,
      model: model ?? undefined,
      fetchImpl,
    });
    brainInstance.meta = {
      addon: "gemini-decision-1",
      mode: "system-1-standalone",
      nativeBrainStatus: identity.id === "dia" ? "UNKNOWN" : "ADDON",
    };
  } else {
    const coreBrain = createBrain({
      brain,
      model,
      product: identity.id,
      batch,
      vision,
      allowTools: allowAcpTools,
      apiKey,
      baseUrl,
      cwd,
      fetchImpl,
      transport,
      acpCommand,
      logger,
    });
    if (String(addon ?? "").toLowerCase() === "decision") {
      brainInstance = createGeminiDecisionAddon({
        apiKey,
        fallbackBrain: coreBrain,
        fetchImpl,
      });
      brainInstance.meta = {
        addon: "gemini-decision-1",
        mode: `system-1+system-2(${coreBrain.name})`,
        nativeBrainStatus: coreBrain.meta?.nativeBrainStatus ?? "ADDON",
      };
    } else {
      brainInstance = coreBrain;
    }
  }

  return {
    session,
    brain: brainInstance,
    adapter,
    tools,
    product: identity,

    async run(task, { onEvent = () => {}, maxSteps: runMaxSteps = maxSteps, maxBatchSize, installTakeover = true } = {}) {
      if (installTakeover) {
        await adapter.takeover(session);
      }
      session.start();
      const result = await runAgent({
        task,
        brain: brainInstance,
        tools,
        adapter,
        session,
        maxSteps: runMaxSteps,
        maxBatchSize,
        onEvent,
      });
      if (installTakeover) {
        await adapter.setOverlayState(
          result.ok ? "done" : "stopped",
          result.ok ? "Task complete" : result.reason ?? "Stopped",
        );
      }
      return result;
    },

    async ask(question, { includeScreenshot = true } = {}) {
      return askAboutPage({
        adapter,
        question,
        brain: brainInstance,
        includeScreenshot,
      });
    },

    async close({ closeDriver = true } = {}) {
      session.stop("closed");
      await brainInstance.close?.();
      computerUse.worker?.close?.();
      if (closeDriver) {
        await adapter.close();
      } else {
        await adapter.driver.removeOverlay?.().catch(() => {});
      }
    },
  };
}
