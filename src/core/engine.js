import { BrainError, StoppedError } from "./errors.js";
import { classifyPageVerdict } from "../browser/verdict.js";

const TOOL_RESULT_LIMIT = 4000;
const DEFAULT_MAX_BATCH = 10;
const NAVIGATION_TOOLS = new Set(["tabs.open", "tabs.activate", "tabs.close", "page.navigate"]);

function roundMs(ms) {
  return Math.round(ms * 10) / 10;
}

function clip(value, limit = TOOL_RESULT_LIMIT) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= limit) return value;
  return `${text.slice(0, limit)}… [truncated ${text.length - limit} chars]`;
}

function extractActions(decision, maxBatchSize) {
  if (Array.isArray(decision.actions) && decision.actions.length > 0) {
    const invalid = decision.actions.find((a) => !a || typeof a.tool !== "string" || !a.tool.length);
    if (invalid) return null;
    return decision.actions.slice(0, maxBatchSize);
  }
  if (decision.action && typeof decision.action.tool === "string" && decision.action.tool.length > 0) {
    return [decision.action];
  }
  return null;
}

function shouldBreakBatch(action, result) {
  if (result?.ok === false) return true;
  if (NAVIGATION_TOOLS.has(action.tool)) return true;
  if (action.args?.submit === true) return true;
  if (result?.navigated === true) return true;
  return false;
}

function summarizeObservationFingerprint(obs) {
  if (!obs) return null;
  const elements = obs.elements ?? [];
  const elSig = elements
    .map((el) => `${el.id}:${el.tag}:${el.value ?? ""}:${el.checked ?? ""}`)
    .join("|");
  return {
    url: obs.url ?? "",
    title: obs.title ?? "",
    elementCount: elements.length,
    elSig,
    textPrefix: String(obs.text ?? "").slice(0, 400),
    emptyRequiredCount: elements.filter(
      (el) => el.required && !el.disabled && !el.value && el.checked !== true,
    ).length,
  };
}

function diffFingerprints(prev, curr) {
  if (!prev || !curr) return { changed: true, urlChanged: false, elementsChanged: true, textChanged: true };
  const urlChanged = prev.url !== curr.url;
  const elementsChanged = prev.elSig !== curr.elSig;
  const textChanged = prev.textPrefix !== curr.textPrefix;
  return {
    changed: urlChanged || elementsChanged || textChanged,
    urlChanged,
    elementsChanged,
    textChanged,
  };
}

/**
 * Universal perceive -> decide -> act engine.
 *
 * Shared across every product adapter (Agate, Aside, Comet, Dia, Universal)
 * and every brain (ACP, Anthropic, Gemini, Mock). Supports single-action and
 * batched-action decisions with per-action checkpoint gating and exact timing.
 */
export async function runAgent({
  task,
  brain,
  tools,
  adapter,
  browser,
  session,
  maxSteps = session?.maxSteps ?? 20,
  maxBatchSize = DEFAULT_MAX_BATCH,
  onEvent = () => {},
}) {
  const target = adapter ?? browser;
  if (!target || typeof target.observe !== "function") {
    throw new TypeError("runAgent requires an adapter or browser with observe()");
  }

  const runStart = performance.now();
  const history = [];
  const stepTimings = [];
  let prevFingerprint = null;
  let consecutiveNoops = 0;
  let anyStateChanged = false;
  let step = 0;

  const buildTimingSummary = () => {
    const totalMs = roundMs(performance.now() - runStart);
    const observeMs = roundMs(stepTimings.reduce((acc, s) => acc + s.observeMs, 0));
    const decideMs = roundMs(stepTimings.reduce((acc, s) => acc + s.decideMs, 0));
    const actMs = roundMs(stepTimings.reduce((acc, s) => acc + s.actMs, 0));
    return { totalMs, observeMs, decideMs, actMs, steps: stepTimings };
  };

  try {
    for (step = 1; step <= maxSteps; step++) {
      const stepStart = performance.now();
      await session.checkpoint();

      const obsStart = performance.now();
      const observeOpts = { includeScreenshot: Boolean(brain?.vision) };
      const perception = await target.observe(observeOpts);
      if (perception && !perception.verdict) {
        const verdict = classifyPageVerdict(perception);
        if (verdict && verdict.kind !== "ok") perception.verdict = verdict;
      }
      const observeMs = roundMs(performance.now() - obsStart);
      const currFingerprint = summarizeObservationFingerprint(perception);
      const obsDiff = diffFingerprints(prevFingerprint, currFingerprint);
      if (prevFingerprint && obsDiff.changed) {
        anyStateChanged = true;
      }
      if (prevFingerprint && !obsDiff.changed && history.length > 0) {
        consecutiveNoops += 1;
        const lastEntry = history[history.length - 1];
        if (lastEntry && !lastEntry.warning) {
          lastEntry.warning = "suspected_noop: page state did not visibly change after previous action";
        }
      } else {
        consecutiveNoops = 0;
      }
      prevFingerprint = currFingerprint;
      onEvent({ type: "observation", step, perception, observation: perception, observeMs, diff: obsDiff });

      const decideStart = performance.now();
      const decision = await brain.decide({
        task,
        perception,
        observation: perception,
        history,
        tools: tools.describe(),
        toolList: tools.list(),
        step,
        session,
        adapter: target,
      });
      const decideMs = roundMs(performance.now() - decideStart);

      if (!decision || typeof decision !== "object") {
        throw new BrainError("The brain returned no decision object");
      }

      onEvent({ type: "decision", step, decision, decideMs });

      if (decision.done === true) {
        const summary = decision.summary ?? "done";
        const totalMs = roundMs(performance.now() - stepStart);
        stepTimings.push({ step, observeMs, decideMs, actMs: 0, totalMs, actionsCount: 0 });
        onEvent({ type: "step-timing", step, observeMs, decideMs, actMs: 0, totalMs, actionsCount: 0 });
        const verification = {
          stateChanged: anyStateChanged,
          emptyRequiredFields: currFingerprint?.emptyRequiredCount ?? 0,
          consecutiveNoops,
        };
        session.finish(summary);
        const timing = buildTimingSummary();
        onEvent({ type: "done", step, summary, timing, verification });
        return { ok: true, summary, steps: step, history, timing, verification };
      }

      const actions = extractActions(decision, maxBatchSize);
      if (!actions) {
        throw new BrainError("The brain returned neither a done flag nor valid action(s)");
      }

      const actStart = performance.now();
      let executedCount = 0;

      for (let batchIndex = 0; batchIndex < actions.length; batchIndex++) {
        const action = actions[batchIndex];
        // A pause or stop issued while the brain was deciding or mid-batch always wins.
        await session.checkpoint();

        const oneStart = performance.now();
        let result;
        try {
          result = await tools.execute(action.tool, action.args ?? {}, {
            adapter: target,
            browser: target,
            session,
            logger: tools.logger,
          });
        } catch (error) {
          if (error instanceof StoppedError) throw error;
          result = { ok: false, error: error.message, code: error.code ?? "tool_error" };
          onEvent({ type: "tool-error", step, batchIndex, action, error: error.message });
        }

        const actionMs = roundMs(performance.now() - oneStart);
        executedCount += 1;

        const entry = {
          step,
          batchIndex,
          thought: batchIndex === 0 ? (decision.thought ?? "") : "",
          action,
          result: clip(result),
          actionMs,
        };
        history.push(entry);
        onEvent({ type: "action", step, ...entry });

        if (shouldBreakBatch(action, result)) break;
      }

      const actMs = roundMs(performance.now() - actStart);
      const totalMs = roundMs(performance.now() - stepStart);
      const timingRow = { step, observeMs, decideMs, actMs, totalMs, actionsCount: executedCount };
      stepTimings.push(timingRow);
      onEvent({ type: "step-timing", ...timingRow });
    }

    session.finish(`Stopped after ${maxSteps} steps without completing`);
    const timing = buildTimingSummary();
    onEvent({ type: "limit", step: maxSteps, timing });
    return { ok: false, reason: "max-steps", steps: maxSteps, history, timing };
  } catch (error) {
    const timing = buildTimingSummary();
    if (error instanceof StoppedError) {
      onEvent({ type: "stopped", step, reason: error.reason, timing });
      return { ok: false, reason: error.reason, steps: step, history, timing };
    }
    session.fail(error);
    onEvent({ type: "error", step, error: error.message, timing });
    throw error;
  }
}
