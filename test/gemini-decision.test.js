import test from "node:test";
import assert from "node:assert/strict";
import {
  GeminiDecisionBrain,
  GeminiDecisionClient,
  createGeminiDecisionAddon,
} from "../src/addons/gemini-decision.js";
import { BrainError } from "../src/core/errors.js";
import { createAgent } from "../src/factory.js";
import { FakeDriver } from "./helpers/fake-driver.js";

test("GeminiDecisionClient throws truthful BrainError when API key is missing", async () => {
  const client = new GeminiDecisionClient({ apiKey: "" });
  await assert.rejects(
    client.decide({ input: "hi", questions: { ok: { type: "noul", instructions: "ok?" } } }),
    BrainError,
  );
});

test("GeminiDecisionBrain routes single-pass zero-output-token choices and tracks stats", async () => {
  const seenRequests = [];
  const brain = createGeminiDecisionAddon({
    apiKey: "gm-test",
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      seenRequests.push({ url, body });
      if (seenRequests.length === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            answers: {
              is_done: { type: "noul", noul: 0.02, confidence: 0.98 },
              action_kind: { type: "choice", choice: "fill_field", confidence: 0.95 },
              target_element: { type: "choice", choice: "e1", confidence: 0.97 },
              value_preset: { type: "choice", choice: "full_name", confidence: 0.96 },
            },
            usage: { total_input_tokens: 180, total_output_tokens: 0 },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          answers: {
            is_done: { type: "noul", noul: 0.99, confidence: 0.99 },
            action_kind: { type: "choice", choice: "done", confidence: 0.99 },
          },
          usage: { total_input_tokens: 140, total_output_tokens: 0 },
        }),
      };
    },
  });

  const d1 = await brain.decide({
    task: "Fill in the signup form",
    observation: {
      url: "http://127.0.0.1/signup",
      title: "Acme",
      elements: [
        { id: "e1", tag: "input", type: "text", label: "Full name", value: "" },
        { id: "e2", tag: "button", type: "submit", text: "Create my account" },
      ],
      text: "Create your workspace",
    },
    history: [],
    step: 1,
  });

  assert.equal(d1.action.tool, "page.type");
  assert.equal(d1.action.args.elementId, "e1");
  assert.equal(d1.action.args.text, "Ada Lovelace");
  assert.equal(seenRequests[0].url, "https://generativelanguage.googleapis.com/v1beta/decisions");
  assert.equal(seenRequests[0].body.model, "gemini-decision-1");

  const d2 = await brain.decide({
    task: "Fill in the signup form",
    observation: { url: "http://127.0.0.1/signup", title: "Acme", elements: [], text: "Welcome aboard!" },
    history: [],
    step: 2,
  });
  assert.equal(d2.done, true);
  assert.equal(brain.stats.calls, 2);
  assert.equal(brain.stats.totalOutputTokens, 0);
  assert.equal(brain.stats.totalInputTokens, 320);
});

test("GeminiDecisionBrain escalates to System-2 fallbackBrain when confidence is below threshold", async () => {
  let escalated = false;
  const fallbackBrain = {
    name: "mock",
    async decide() {
      escalated = true;
      return { thought: "escalated to System-2", action: { tool: "page.click", args: { elementId: "e2" } } };
    },
  };

  const brain = new GeminiDecisionBrain({
    apiKey: "gm-test",
    minConfidence: 0.7,
    fallbackBrain,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        answers: {
          is_done: { type: "noul", noul: 0.1, confidence: 0.5 },
          action_kind: { type: "choice", choice: "click", confidence: 0.35 },
          target_element: { type: "choice", choice: "e1", confidence: 0.3 },
        },
        usage: { total_input_tokens: 100, total_output_tokens: 0 },
      }),
    }),
  });

  const decision = await brain.decide({
    task: "ambiguous step",
    observation: {
      url: "https://example.test",
      title: "Test",
      elements: [
        { id: "e1", tag: "button", text: "A" },
        { id: "e2", tag: "button", text: "B" },
      ],
      text: "",
    },
    history: [],
    step: 1,
  });

  assert.equal(escalated, true);
  assert.equal(brain.stats.escalations, 1);
  assert.equal(decision.action.args.elementId, "e2");
});

test("createAgent supports opt-in addon: 'decision' without replacing core brains", () => {
  const driver = new FakeDriver();
  const coreAgent = createAgent({ product: "trycua", brain: "mock", driver });
  assert.equal(coreAgent.brain.name, "mock");

  const hybridAgent = createAgent({ product: "trycua", brain: "mock", addon: "decision", apiKey: "k", driver });
  assert.equal(hybridAgent.brain.name, "gemini-decision");
  assert.equal(hybridAgent.brain.fallbackBrain.name, "mock");
  assert.equal(hybridAgent.brain.meta.addon, "gemini-decision-1");
});

test("GeminiDecisionBrain plans an entire multi-field form in ONE single-pass parallel decision", async () => {
  let apiCalls = 0;
  const brain = createGeminiDecisionAddon({
    apiKey: "gm-test",
    batch: true,
    fetchImpl: async () => {
      apiCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          answers: {
            is_done: { type: "noul", noul: 0.01, confidence: 0.99 },
            should_batch_form: { type: "noul", noul: 0.98, confidence: 0.98 },
            fill_e1: { type: "choice", choice: "full_name", confidence: 0.99 },
            fill_e2: { type: "choice", choice: "email", confidence: 0.99 },
            select_e3: { type: "choice", choice: "11-50", confidence: 0.95 },
            check_e4: { type: "noul", noul: 0.95, confidence: 0.95 },
            batch_submit: { type: "choice", choice: "e5", confidence: 0.99 },
          },
          usage: { total_input_tokens: 320, total_output_tokens: 0 },
        }),
      };
    },
  });

  const d = await brain.decide({
    task: "Fill in the signup form and submit it",
    observation: {
      url: "http://127.0.0.1/signup",
      title: "Acme",
      elements: [
        { id: "e1", tag: "input", type: "text", label: "Full name", value: "" },
        { id: "e2", tag: "input", type: "email", label: "Work email", value: "" },
        { id: "e3", tag: "select", label: "Team size", value: "", options: [{ value: "", text: "Choose" }, { value: "11-50", text: "11-50" }] },
        { id: "e4", tag: "input", type: "checkbox", label: "Agree to Terms", checked: false },
        { id: "e5", tag: "button", type: "submit", text: "Create my account" },
      ],
      text: "Create your workspace",
    },
    history: [],
    step: 1,
  });

  assert.equal(apiCalls, 1);
  assert.equal(Array.isArray(d.actions), true);
  assert.equal(d.actions.length, 5);
  assert.deepEqual(
    d.actions.map((a) => `${a.tool}:${a.args.elementId}`),
    ["page.type:e1", "page.type:e2", "page.select:e3", "page.click:e4", "page.click:e5"],
  );
});
