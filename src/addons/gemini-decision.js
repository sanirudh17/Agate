import { formatBrowserSnapshot } from "../browser/snapshot.js";
import { BrainError } from "../core/errors.js";
import { formatHistoryForModel } from "../brains/prompt.js";

export const GEMINI_DECISION_MODEL = "gemini-decision-1";
export const GEMINI_DECISION_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";

/**
 * Separate, opt-in System-1 Decision Add-on powered by Google's `gemini-decision-1`
 * Decisions API (0 output tokens, single prefill pass, up to 1,000 parallel questions,
 * 200 RPM / 50k TPM / 10k RPD free tier).
 *
 * Plugs into the universal engine's `brain.decide()` contract without modifying or replacing
 * the core generative brains (`AcpBrain`, `AnthropicBrain`, `GeminiBrain`, `MockBrain`).
 */
export class GeminiDecisionClient {
  constructor({
    apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? process.env.GEMINI_API_KEY,
    endpoint = GEMINI_DECISION_ENDPOINT,
    model = GEMINI_DECISION_MODEL,
    fetchImpl = globalThis.fetch,
    timeoutMs = 30000,
  } = {}) {
    this.apiKey = apiKey ?? null;
    this.endpoint = endpoint;
    this.model = model;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async decide({ input, questions }) {
    if (!this.apiKey) {
      throw new BrainError(
        "Missing GOOGLE_GENERATIVE_AI_API_KEY or GEMINI_API_KEY for GeminiDecisionAddon.",
      );
    }
    const t0 = performance.now();
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify({
        model: this.model,
        input,
        questions,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const payload = await response.json().catch(() => null);
    const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
    if (!response.ok) {
      const detail = payload?.error?.message ?? `HTTP ${response.status}`;
      throw new BrainError(`Gemini Decisions API error (${response.status}): ${detail}`);
    }

    return {
      answers: payload?.answers ?? {},
      usage: payload?.usage ?? payload?.usageMetadata ?? {},
      latencyMs,
    };
  }
}

function describeChoiceCriterion(el) {
  const parts = [el.role || el.tag];
  if (el.label) parts.push(`label="${el.label}"`);
  if (el.text) parts.push(`text="${el.text}"`);
  if (el.placeholder) parts.push(`placeholder="${el.placeholder}"`);
  if (el.value) parts.push(`currentValue="${el.value}"`);
  else if (el.tag === "input" || el.tag === "textarea") parts.push("EMPTY");
  if (el.checked !== null && el.checked !== undefined) parts.push(`checked=${el.checked}`);
  if (el.href) parts.push(`href="${el.href}"`);
  return parts.join(" ").slice(0, 180);
}

function isTextInput(el) {
  if (!el || el.disabled || el.readonly) return false;
  if (el.tag === "textarea") return true;
  if (el.tag === "input") {
    const t = (el.type || "text").toLowerCase();
    return ["text", "email", "tel", "url", "search", "number", "date", "time"].includes(t);
  }
  return el.role === "textbox" || el.role === "searchbox";
}

function isCheckbox(el) {
  return Boolean(el && !el.disabled && (el.type === "checkbox" || el.role === "checkbox"));
}

function isButtonOrSubmit(el) {
  if (!el || el.disabled) return false;
  return (
    el.tag === "button" ||
    el.role === "button" ||
    (el.tag === "input" && ["submit", "button"].includes((el.type || "").toLowerCase()))
  );
}

function extractQuotedLiterals(task) {
  const hits = [];
  const regex = /["“']([^"”']{1,120})["”']/g;
  let m;
  while ((m = regex.exec(String(task ?? ""))) !== null) {
    if (m[1].trim()) hits.push(m[1].trim());
  }
  return [...new Set(hits)];
}

const VALUE_PRESETS = {
  full_name: { value: "Ada Lovelace", desc: "A realistic person's full name" },
  email: { value: "ada.lovelace@example.com", desc: "A realistic work or personal email address" },
  company: { value: "Analytical Engines Ltd", desc: "A realistic company or organization name" },
  use_case: { value: "Building a fast universal computer-use agent.", desc: "A short project description, message, or note" },
  phone: { value: "+1 555 0100", desc: "A realistic phone number" },
  city: { value: "London", desc: "A city or location name" },
  website: { value: "https://example.com", desc: "A website URL" },
  number_42: { value: "42", desc: "A numeric quantity" },
};

function resolvePresetValue(key, quoted) {
  if (!key || key === "skip") return null;
  if (key.startsWith("quoted_")) return quoted[Number(key.slice(7))] ?? null;
  return VALUE_PRESETS[key]?.value ?? null;
}

/**
 * Ultra-fast System-1 Computer-Use Brain Add-on (`gemini-decision-1`).
 *
 * Leverages `gemini-decision-1`'s parallel multi-question prefill (up to 1,000 questions
 * in ONE ~400-600ms zero-output-token pass!):
 * - On multi-field forms (`batch: true`), evaluates EVERY empty input, EVERY unset dropdown,
 *   EVERY unchecked checkbox, and the Submit button simultaneously in ONE single API call
 *   and emits a batched `actions: [...]` plan -> completes an entire form in ~1-1.5s total!
 * - On non-form steps, selects `action_kind` + `target_element` in one ~400ms call.
 * - Escalates to optional `fallbackBrain` (System-2) whenever confidence falls below threshold.
 */
export class GeminiDecisionBrain {
  name = "gemini-decision";

  constructor({
    apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? process.env.GEMINI_API_KEY,
    endpoint = GEMINI_DECISION_ENDPOINT,
    model = GEMINI_DECISION_MODEL,
    batch = true,
    doneThreshold = 0.78,
    minConfidence = 0.45,
    fallbackBrain = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 30000,
  } = {}) {
    this.model = model;
    this.batch = batch;
    this.doneThreshold = doneThreshold;
    this.minConfidence = minConfidence;
    this.fallbackBrain = fallbackBrain;
    this.client = new GeminiDecisionClient({ apiKey, endpoint, model, fetchImpl, timeoutMs });
    this.stats = {
      calls: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalLatencyMs: 0,
      escalations: 0,
    };
  }

  async decide({ task, perception, observation, history = [], tools, step, session, adapter }) {
    const current = perception ?? observation;
    const elements = (current?.elements ?? []).filter((el) => !el.disabled);

    const inputText = [
      `GOAL: ${task}`,
      `STEP: ${step ?? 1}`,
      "",
      "CURRENT PAGE:",
      formatBrowserSnapshot(current, { interactiveOnly: true, includeText: true, textLimit: 5000 }),
      "",
      "PREVIOUS ACTIONS:",
      formatHistoryForModel(history),
    ].join("\n");

    const questions = {
      is_done: {
        type: "noul",
        instructions:
          "Has the user's GOAL already been completed and confirmed on the CURRENT PAGE (e.g. a confirmation message appears or the target page is reached)? Return false if required form fields are still empty or unsubmitted.",
      },
      action_kind: {
        type: "choice",
        instructions: "Choose the single best next action kind to advance the GOAL right now.",
        criteria: {
          fill_field: "Type text into an empty visible text input or textarea field.",
          select_option: "Choose an option in a visible <select> dropdown that is still unset.",
          click: "Click a visible button, link, checkbox, radio, or submit control.",
          scroll_down: "Scroll down to reveal controls not yet visible.",
          scroll_up: "Scroll up to reveal controls above the viewport.",
          press_enter: "Press Enter on the currently focused element.",
          done: "No further action is needed; the goal is already satisfied on the page.",
        },
      },
    };

    const byId = new Map();
    for (const el of elements.slice(0, 250)) byId.set(el.id, el);

    if (elements.length >= 2) {
      const elementCriteria = {};
      for (const el of elements.slice(0, 250)) {
        elementCriteria[el.id] = describeChoiceCriterion(el);
      }
      questions.target_element = {
        type: "choice",
        instructions:
          "Select the exact next interactive element id to act on right now. Prefer filling empty fields, selecting unset dropdowns, and checking required consent checkboxes BEFORE clicking Submit.",
        criteria: elementCriteria,
      };
    }

    const emptyTextFields = elements.filter((el) => isTextInput(el) && !el.value);
    const unsetSelects = elements.filter(
      (el) => el.tag === "select" && (!el.value || el.value === "") && Array.isArray(el.options),
    );
    const uncheckedBoxes = elements.filter((el) => isCheckbox(el) && !el.checked);
    const buttons = elements.filter(isButtonOrSubmit);
    const quoted = extractQuotedLiterals(task);

    const buildPresetCriteria = (includeSkip) => {
      const criteria = includeSkip ? { skip: "Leave this field empty / do not fill it for the current goal" } : {};
      quoted.forEach((q, idx) => {
        criteria[`quoted_${idx}`] = `Exact value "${q}" explicitly requested in the user's goal`;
      });
      for (const [k, info] of Object.entries(VALUE_PRESETS)) {
        criteria[k] = `${info.desc} ("${info.value}")`;
      }
      return criteria;
    };

    // Parallel multi-field batch planning: ask about EVERY empty field, dropdown, checkbox,
    // and submit button simultaneously in the exact same single ~450ms prefill pass!
    const formCandidateCount = emptyTextFields.length + unsetSelects.length + uncheckedBoxes.length;
    const enableBatchForm = this.batch && formCandidateCount >= 2;

    if (enableBatchForm) {
      questions.should_batch_form = {
        type: "noul",
        instructions:
          "Does the GOAL ask to fill out the visible form (multiple empty fields/selects/checkboxes) on this page?",
      };

      for (const field of emptyTextFields.slice(0, 12)) {
        questions[`fill_${field.id}`] = {
          type: "choice",
          instructions: `Choose the realistic value to type into field @${field.id} (${describeChoiceCriterion(field)}), or "skip" if it should not be filled.`,
          criteria: buildPresetCriteria(true),
        };
      }

      for (const box of uncheckedBoxes.slice(0, 6)) {
        questions[`check_${box.id}`] = {
          type: "noul",
          instructions: `Should checkbox @${box.id} (${describeChoiceCriterion(box)}) be checked to complete the GOAL?`,
        };
      }

      if (buttons.length >= 1) {
        const submitCriteria = { none: "Do not click any submit/action button yet" };
        for (const btn of buttons.slice(0, 12)) {
          submitCriteria[btn.id] = describeChoiceCriterion(btn);
        }
        questions.batch_submit = {
          type: "choice",
          instructions: "Which button should be clicked last to submit the form after filling the fields?",
          criteria: submitCriteria,
        };
      }
    } else if (emptyTextFields.length > 0) {
      questions.value_preset = {
        type: "choice",
        instructions:
          "If the next action fills an empty text input or textarea, choose the most appropriate value for that field.",
        criteria: buildPresetCriteria(false),
      };
    }

    for (const sel of unsetSelects.slice(0, 6)) {
      const opts = sel.options.filter((o) => o.value !== "");
      if (opts.length >= 2) {
        const criteria = enableBatchForm ? { skip: "Leave dropdown unchanged" } : {};
        for (const opt of opts.slice(0, 50)) {
          criteria[opt.value] = `${opt.text || opt.value} (option for "${sel.label || sel.name || sel.id}")`;
        }
        questions[`select_${sel.id}`] = {
          type: "choice",
          instructions: `Choose the best option for dropdown "${sel.label || sel.name || sel.id}".`,
          criteria,
        };
      }
    }

    const { answers, usage, latencyMs } = await this.client.decide({
      input: inputText,
      questions,
    });

    this.stats.calls += 1;
    this.stats.totalInputTokens += usage.total_input_tokens ?? usage.inputTokenCount ?? 0;
    this.stats.totalOutputTokens += usage.total_output_tokens ?? usage.outputTokenCount ?? 0;
    this.stats.totalLatencyMs = Math.round((this.stats.totalLatencyMs + latencyMs) * 10) / 10;

    const doneProb = answers.is_done?.noul ?? 0;
    const kind = answers.action_kind?.choice ?? "click";
    const kindConf = answers.action_kind?.confidence ?? 0;
    const isReadGoal = /^(read|summari[sz]e|tell me|what is|extract|describe|explain|check)/i.test(String(task ?? "").trim());
    const hasEmptyRequired = elements.some((el) => el.required && isTextInput(el) && !el.value);
    const allowDone = !(step === 1 && !isReadGoal && hasEmptyRequired);

    if (allowDone && (doneProb >= this.doneThreshold || (kind === "done" && doneProb >= 0.5))) {
      const excerpt = String(current?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 220);
      return {
        thought: `gemini-decision-1 [${latencyMs}ms]: goal complete (p_done=${doneProb.toFixed(2)})`,
        done: true,
        summary: excerpt || "Goal completed.",
      };
    }

    // Fast-path: emit ONE batched action plan from the single parallel prefill pass!
    if (enableBatchForm && (answers.should_batch_form?.noul ?? 0) >= 0.6) {
      const actions = [];
      for (const field of emptyTextFields.slice(0, 12)) {
        const val = resolvePresetValue(answers[`fill_${field.id}`]?.choice, quoted);
        if (val) {
          actions.push({ tool: "page.type", args: { elementId: field.id, text: val, clear: true } });
        }
      }
      for (const sel of unsetSelects.slice(0, 6)) {
        const chosen = answers[`select_${sel.id}`]?.choice;
        if (chosen && chosen !== "skip") {
          actions.push({ tool: "page.select", args: { elementId: sel.id, value: chosen } });
        }
      }
      for (const box of uncheckedBoxes.slice(0, 6)) {
        if ((answers[`check_${box.id}`]?.noul ?? 0) >= 0.55) {
          actions.push({ tool: "page.click", args: { elementId: box.id } });
        }
      }
      const submitId = answers.batch_submit?.choice;
      if (submitId && submitId !== "none" && byId.has(submitId)) {
        actions.push({ tool: "page.click", args: { elementId: submitId } });
      }
      if (actions.length > 0) {
        return {
          thought: `gemini-decision-1 [${latencyMs}ms]: single-pass parallel batch (${actions.length} actions, 0 output tokens)`,
          actions,
        };
      }
    }

    // Escalate to optional System-2 generative fallback brain when confidence is low.
    if (this.fallbackBrain && kindConf < this.minConfidence) {
      this.stats.escalations += 1;
      return this.fallbackBrain.decide({
        task,
        perception: current,
        observation: current,
        history,
        tools,
        step,
        session,
        adapter,
      });
    }

    if (kind === "scroll_down") {
      return {
        thought: `gemini-decision-1 [${latencyMs}ms]: scroll down (conf=${kindConf.toFixed(2)})`,
        action: { tool: "page.scroll", args: { dx: 0, dy: 600 } },
      };
    }
    if (kind === "scroll_up") {
      return {
        thought: `gemini-decision-1 [${latencyMs}ms]: scroll up (conf=${kindConf.toFixed(2)})`,
        action: { tool: "page.scroll", args: { dx: 0, dy: -600 } },
      };
    }
    if (kind === "press_enter") {
      return {
        thought: `gemini-decision-1 [${latencyMs}ms]: press Enter (conf=${kindConf.toFixed(2)})`,
        action: { tool: "page.press", args: { key: "Enter" } },
      };
    }

    const chosenId =
      elements.length === 1
        ? elements[0].id
        : answers.target_element?.choice ?? elements[0]?.id;
    const targetConf = elements.length === 1 ? 1 : (answers.target_element?.confidence ?? 0);
    const el = byId.get(chosenId);

    if (!el) {
      if (this.fallbackBrain) {
        this.stats.escalations += 1;
        return this.fallbackBrain.decide({ task, perception: current, observation: current, history, tools, step, session, adapter });
      }
      return {
        thought: `gemini-decision-1 [${latencyMs}ms]: no interactive target available`,
        done: true,
        summary: String(current?.text ?? "").slice(0, 200) || "No actionable elements.",
      };
    }

    if (el.tag === "select" || kind === "select_option") {
      const selAnswer = answers[`select_${el.id}`]?.choice;
      const firstValid = (el.options ?? []).find((o) => o.value !== "")?.value ?? "";
      const chosenValue = selAnswer && selAnswer !== "skip" ? selAnswer : firstValid;
      if (chosenValue) {
        return {
          thought: `gemini-decision-1 [${latencyMs}ms]: select "${chosenValue}" on @${el.id} (conf=${targetConf.toFixed(2)})`,
          action: { tool: "page.select", args: { elementId: el.id, value: chosenValue } },
        };
      }
    }

    if (isTextInput(el) && (kind === "fill_field" || !el.value)) {
      const textValue =
        resolvePresetValue(answers.value_preset?.choice ?? answers[`fill_${el.id}`]?.choice, quoted) ??
        quoted[0] ??
        "Sample input";
      return {
        thought: `gemini-decision-1 [${latencyMs}ms]: fill @${el.id} with "${textValue}" (conf=${targetConf.toFixed(2)})`,
        action: { tool: "page.type", args: { elementId: el.id, text: textValue, clear: true } },
      };
    }

    return {
      thought: `gemini-decision-1 [${latencyMs}ms]: click @${el.id} (conf=${targetConf.toFixed(2)})`,
      action: { tool: "page.click", args: { elementId: el.id } },
    };
  }

  async ask({ question, pageText, title, url }) {
    if (this.fallbackBrain?.ask) {
      return this.fallbackBrain.ask({ question, pageText, title, url });
    }
    const { answers, latencyMs } = await this.client.decide({
      input: `Page: ${title ?? ""} (${url ?? ""})\nText: ${String(pageText ?? "").slice(0, 6000)}`,
      questions: {
        answerable: {
          type: "noul",
          instructions: `Can the question "${question}" be answered directly from this page?`,
        },
      },
    });
    const p = answers.answerable?.noul ?? 0;
    return `gemini-decision-1 is a zero-output-token decision model (answerable probability=${p.toFixed(2)} in ${latencyMs}ms). Pair with a generative brain (e.g. --brain acp --model opencode/deepseek-v4.1-flash-free) for free-form Q&A.`;
  }

  async close() {
    await this.fallbackBrain?.close?.();
  }
}

export function createGeminiDecisionAddon(options = {}) {
  return new GeminiDecisionBrain(options);
}
