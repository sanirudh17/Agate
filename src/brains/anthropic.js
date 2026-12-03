import { BrainError } from "../core/errors.js";
import {
  QA_NEEDS_BROWSING_RULE,
  buildDecisionSystemPrompt,
  formatStepUserPrompt,
  resolveDecisionWithRepair,
} from "./prompt.js";

/**
 * Direct Anthropic Messages API brain (`https://api.anthropic.com/v1/messages`) with zero external deps.
 */
export class AnthropicBrain {
  name = "anthropic";

  constructor({
    apiKey = process.env.ANTHROPIC_API_KEY,
    baseUrl = "https://api.anthropic.com",
    model = "claude-sonnet-4-20250514",
    maxTokens = 1024,
    product = "aside",
    batch = true,
    vision = false,
    fetchImpl = globalThis.fetch,
    timeoutMs = 60000,
  } = {}) {
    this.apiKey = apiKey ?? null;
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.model = model;
    this.maxTokens = maxTokens;
    this.product = product;
    this.batch = batch;
    this.vision = vision;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  #requireKey() {
    if (!this.apiKey) {
      throw new BrainError(
        "Missing ANTHROPIC_API_KEY for AnthropicBrain. Set ANTHROPIC_API_KEY or pass --brain acp --model opencode/deepseek-v4.1-flash-free.",
      );
    }
  }

  async #callMessages({ system, messages }) {
    this.#requireKey();
    const response = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: this.maxTokens,
        ...(system ? { system } : {}),
        messages,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const msg = payload?.error?.message ?? `HTTP ${response.status}`;
      throw new BrainError(`Anthropic API error (${response.status}): ${msg}`);
    }

    const blocks = Array.isArray(payload?.content) ? payload.content : [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
    return { text, reasoning: "" };
  }

  async decide({ task, perception, observation, history, tools, step }) {
    const current = perception ?? observation;
    const system = buildDecisionSystemPrompt({ batch: this.batch, product: this.product });
    const stepText = formatStepUserPrompt({ task, step, tools, perception: current, history });

    const content = [{ type: "text", text: stepText }];
    if (this.vision && current?.screenshot?.data) {
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: current.screenshot.mimeType ?? "image/jpeg",
          data: current.screenshot.data,
        },
      });
    }

    const first = await this.#callMessages({
      system,
      messages: [{ role: "user", content }],
    });

    return resolveDecisionWithRepair(
      first,
      (repairPrompt) =>
        this.#callMessages({
          system,
          messages: [
            { role: "user", content },
            { role: "assistant", content: first.text || "(invalid)" },
            { role: "user", content: repairPrompt },
          ],
        }),
      `AnthropicBrain (${this.model})`,
    );
  }

  async ask({ question, pageText, title, url, screenshotBase64, screenshotMimeType = "image/jpeg" }) {
    const content = [
      {
        type: "text",
        text: [
          "Answer the user's question concisely using only the page content and attached screenshot.",
          QA_NEEDS_BROWSING_RULE,
          `QUESTION: ${question}`,
          `PAGE: ${title ?? ""} — ${url ?? ""}`,
          "",
          "PAGE TEXT:",
          String(pageText ?? "").slice(0, 12000),
        ].join("\n"),
      },
    ];
    if (screenshotBase64) {
      content.push({
        type: "image",
        source: { type: "base64", media_type: screenshotMimeType, data: screenshotBase64 },
      });
    }

    const answer = await this.#callMessages({
      messages: [{ role: "user", content }],
    });
    return answer.text.trim() || "(the model returned no text)";
  }
}
