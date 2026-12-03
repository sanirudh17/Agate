import { BrainError } from "../core/errors.js";
import {
  QA_NEEDS_BROWSING_RULE,
  buildDecisionSystemPrompt,
  formatStepUserPrompt,
  resolveDecisionWithRepair,
} from "./prompt.js";

/**
 * Direct Google Gemini REST API brain (`generativelanguage.googleapis.com`).
 * Zero external SDK dependencies; supports native JSON mode and optional vision.
 */
export class GeminiBrain {
  name = "gemini";

  constructor({
    apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? process.env.GEMINI_API_KEY,
    baseUrl = "https://generativelanguage.googleapis.com/v1beta",
    model = "gemini-3.5-flash-lite",
    maxOutputTokens = 1024,
    product = "agate",
    batch = true,
    vision = false,
    fetchImpl = globalThis.fetch,
    timeoutMs = 60000,
  } = {}) {
    this.apiKey = apiKey ?? null;
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.model = model;
    this.maxOutputTokens = maxOutputTokens;
    this.product = product;
    this.batch = batch;
    this.vision = vision;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  #requireKey() {
    if (!this.apiKey) {
      throw new BrainError(
        "Missing GOOGLE_GENERATIVE_AI_API_KEY or GEMINI_API_KEY for GeminiBrain.",
      );
    }
  }

  async #generate({ systemPrompt, contents, jsonMode = true }) {
    this.#requireKey();
    const url = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`;
    const body = {
      contents,
      generationConfig: {
        maxOutputTokens: this.maxOutputTokens,
        ...(jsonMode ? { responseMimeType: "application/json" } : {}),
      },
      ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
    };

    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const msg = payload?.error?.message ?? `HTTP ${response.status}`;
      throw new BrainError(`Gemini API error (${response.status}): ${msg}`);
    }

    const parts = payload?.candidates?.[0]?.content?.parts ?? [];
    const text = parts.map((p) => p.text ?? "").join("");
    return { text, reasoning: "" };
  }

  async decide({ task, perception, observation, history, tools, step }) {
    const current = perception ?? observation;
    const systemPrompt = buildDecisionSystemPrompt({ batch: this.batch, product: this.product });
    const stepText = formatStepUserPrompt({ task, step, tools, perception: current, history });

    const parts = [{ text: stepText }];
    if (this.vision && current?.screenshot?.data) {
      parts.push({
        inline_data: {
          mime_type: current.screenshot.mimeType ?? "image/jpeg",
          data: current.screenshot.data,
        },
      });
    }

    const first = await this.#generate({
      systemPrompt,
      contents: [{ role: "user", parts }],
      jsonMode: true,
    });

    return resolveDecisionWithRepair(
      first,
      (repairPrompt) =>
        this.#generate({
          systemPrompt,
          contents: [
            { role: "user", parts },
            { role: "model", parts: [{ text: first.text || "{}" }] },
            { role: "user", parts: [{ text: repairPrompt }] },
          ],
          jsonMode: true,
        }),
      `GeminiBrain (${this.model})`,
    );
  }

  async ask({ question, pageText, title, url, screenshotBase64, screenshotMimeType = "image/jpeg" }) {
    const parts = [
      {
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
      parts.push({ inline_data: { mime_type: screenshotMimeType, data: screenshotBase64 } });
    }

    const answer = await this.#generate({
      contents: [{ role: "user", parts }],
      jsonMode: false,
    });
    return answer.text.trim() || "(the model returned no text)";
  }
}
