import test from "node:test";
import assert from "node:assert/strict";
import { runAgent } from "../src/core/engine.js";
import { AgentSession } from "../src/core/session.js";
import { ToolRegistry } from "../src/core/tools.js";
import { GeminiDecisionBrain } from "../src/addons/gemini-decision.js";
import { buildOverlayScript } from "../src/browser/overlay.js";

test("engine detects unchanged observation state and attaches suspected_noop warning + verification", async () => {
  let obsCalls = 0;
  const fakeBrowser = {
    async observe() {
      obsCalls += 1;
      return {
        url: "http://example.test/form",
        title: "Form",
        elements: [
          { id: "e1", tag: "input", type: "text", label: "Name", value: "", required: true, disabled: false },
          { id: "e2", tag: "button", label: "Submit", text: "Submit", disabled: false },
        ],
        text: "Please fill Name",
      };
    },
  };

  const tools = new ToolRegistry();
  tools.register({
    name: "page.click",
    description: "click",
    input: {
      type: "object",
      properties: { elementId: { type: "string" } },
      required: ["elementId"],
    },
    handler: async () => ({ ok: true, verdict: "confirmed" }),
  });

  const seenHistories = [];
  const brain = {
    async decide({ step, history }) {
      seenHistories.push(structuredClone(history));
      if (step <= 2) {
        return { thought: "click submit", action: { tool: "page.click", args: { elementId: "e2" } } };
      }
      return { thought: "stop now", done: true, summary: "Finished" };
    },
  };

  const session = new AgentSession({ maxSteps: 5 });
  session.start("Submit form");
  const events = [];
  const res = await runAgent({
    task: "Submit form",
    brain,
    tools,
    browser: fakeBrowser,
    session,
    onEvent: (e) => events.push(e),
  });

  assert.equal(res.ok, true);
  assert.equal(obsCalls, 3);
  // Step 2 saw step 1's action marked with suspected_noop because page did not change
  assert.match(seenHistories[1][0].warning, /suspected_noop/);
  assert.equal(res.verification.stateChanged, false);
  assert.equal(res.verification.emptyRequiredFields, 1);
  assert.equal(res.verification.consecutiveNoops, 2);
});

test("GeminiDecisionBrain blocks premature done=true on step 1 when required fields are empty", async () => {
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        usage: { total_input_tokens: 100, total_output_tokens: 0 },
        answers: {
          is_done: { noul: 0.92 },
          should_batch_form: { noul: 0.9 },
          fill_e1: { choice: "full_name" },
          fill_e2: { choice: "email" },
          batch_submit: { choice: "e3" },
        },
      };
    },
  });

  const brain = new GeminiDecisionBrain({ apiKey: "test-key", fetchImpl: fakeFetch, batch: true });
  const decision = await brain.decide({
    task: "Fill out the signup form and submit it",
    step: 1,
    history: [],
    observation: {
      url: "http://example.test/signup",
      title: "Signup",
      elements: [
        { id: "e1", tag: "input", type: "text", label: "Full name", value: "", required: true, disabled: false },
        { id: "e2", tag: "input", type: "email", label: "Email", value: "", required: true, disabled: false },
        { id: "e3", tag: "button", text: "Submit", disabled: false },
      ],
      text: "Sign up now",
    },
  });

  assert.equal(decision.done, undefined);
  assert.equal(Array.isArray(decision.actions), true);
  assert.equal(decision.actions.length, 3);
  assert.equal(decision.actions[0].tool, "page.type");
  assert.equal(decision.actions[2].tool, "page.click");
});

test("GeminiDecisionBrain still allows step-1 done=true for read/summarize goals", async () => {
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        usage: { total_input_tokens: 80, total_output_tokens: 0 },
        answers: { is_done: { noul: 0.95 } },
      };
    },
  });

  const brain = new GeminiDecisionBrain({ apiKey: "test-key", fetchImpl: fakeFetch });
  const decision = await brain.decide({
    task: "Summarize what is on this page",
    step: 1,
    history: [],
    observation: {
      url: "http://example.test/docs",
      title: "Docs",
      elements: [
        { id: "e1", tag: "input", type: "search", label: "Search", value: "", required: true, disabled: false },
      ],
      text: "Welcome to Acme Cloud documentation.",
    },
  });

  assert.equal(decision.done, true);
  assert.match(decision.summary, /Acme Cloud/);
});

test("overlay script compiles with hairline border, GPU ghost cursor, and cursor move hook", () => {
  const src = buildOverlayScript({
    accentColor: "#38bdf8",
    showGlow: false,
    showCursor: true,
    showBorder: true,
    label: "Universal Agent",
  });
  assert.doesNotThrow(() => new Function(src));
  assert.match(src, /\.hairline-border/);
  assert.match(src, /\.agent-cursor/);
  assert.match(src, /__agentMoveCursor/);
  assert.match(src, /pointer-events:\s*none/);
});
