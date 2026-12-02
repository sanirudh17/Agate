import test from "node:test";
import assert from "node:assert/strict";
import { AcpBrain, AnthropicBrain, GeminiBrain, MockBrain, createBrain, DEFAULT_REAL_MODEL } from "../src/brains/index.js";
import { extractJson, isDecision } from "../src/brains/prompt.js";
import { BrainError } from "../src/core/errors.js";

function scriptedAcpTransport(respond) {
  const listeners = new Set();
  const sent = [];
  const emit = (msg) => {
    for (const fn of listeners) fn(msg);
  };
  return {
    sent,
    emit,
    send(msg) {
      sent.push(msg);
      const replies = respond(msg, sent) ?? [];
      queueMicrotask(() => {
        for (const r of replies) emit(r);
      });
    },
    onMessage(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onClose() {
      return () => {};
    },
    close() {},
  };
}

test("extractJson and isDecision support single and batched decision objects", () => {
  const batch = extractJson('```json\n{"thought":"go","actions":[{"tool":"page.click","args":{"elementId":"e1"}}]}\n```');
  assert.equal(isDecision(batch), true);
  assert.equal(isDecision({ thought: "missing tool", actions: [{}] }), false);
  assert.equal(isDecision({ done: true, summary: "finished" }), true);
});

test("MockBrain executes batched form fill + submit in 2 steps total", async () => {
  const brain = new MockBrain({ batch: true });
  const obs = {
    title: "Acme",
    text: "Create your workspace",
    elements: [
      { id: "e1", tag: "input", type: "text", label: "Full name", value: "" },
      { id: "e2", tag: "input", type: "email", label: "Work email", value: "" },
      { id: "e3", tag: "button", type: "submit", text: "Create my account" },
    ],
  };

  const d1 = await brain.decide({ task: "Fill in the signup form and submit it", observation: obs });
  assert.equal(Array.isArray(d1.actions), true);
  assert.equal(d1.actions.length, 3);

  const d2 = await brain.decide({
    task: "Fill in the signup form and submit it",
    observation: { title: "Acme", text: "Welcome aboard, Ada!", elements: [] },
  });
  assert.equal(d2.done, true);
  assert.match(d2.summary, /Welcome aboard/);
});

test("AcpBrain defaults to opencode/deepseek-v4.1-flash-free, parses batched JSON, repairs prose, and denies tools", async () => {
  let promptCalls = 0;
  let permReply = null;

  const transport = scriptedAcpTransport((msg) => {
    if (msg.method === "initialize") {
      return [{ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }];
    }
    if (msg.method === "session/new") {
      return [{ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses-1" } }];
    }
    if (msg.method === "session/set_config_option") {
      return [{ jsonrpc: "2.0", id: msg.id, result: {} }];
    }
    if (msg.method === "session/prompt") {
      promptCalls += 1;
      if (promptCalls === 1) {
        return [
          { jsonrpc: "2.0", id: 88, method: "session/request_permission", params: { options: [{ optionId: "allow", kind: "allow" }] } },
          {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "ses-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me think..." } } },
          },
          { jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } },
        ];
      }
      return [
        {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "ses-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: '{"thought":"repaired","actions":[{"tool":"page.click","args":{"elementId":"e1"}}]}' },
            },
          },
        },
        { jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } },
      ];
    }
    if (msg.id === 88) permReply = msg.result;
    return [];
  });

  const brain = createBrain({ brain: "acp", product: "trycua", transport });
  assert.equal(brain.model, DEFAULT_REAL_MODEL);
  assert.equal(DEFAULT_REAL_MODEL, "opencode/deepseek-v4.1-flash-free");

  const decision = await brain.decide({
    task: "click",
    observation: { url: "https://x.test", title: "X", elements: [], text: "" },
    history: [],
    tools: "- page.click(elementId: string)",
    step: 1,
  });

  assert.equal(decision.actions[0].tool, "page.click");
  assert.deepEqual(permReply, { outcome: { outcome: "cancelled" } });
  const setModel = transport.sent.find((m) => m.method === "session/set_config_option");
  assert.equal(setModel.params.value, "opencode/deepseek-v4.1-flash-free");
});

test("AnthropicBrain and GeminiBrain send valid HTTP requests and fail truthfully when key missing", async () => {
  const noKeyAnthropic = new AnthropicBrain({ apiKey: "" });
  await assert.rejects(
    noKeyAnthropic.decide({ task: "t", observation: {}, history: [], tools: "", step: 1 }),
    BrainError,
  );

  let seenAnthropic = null;
  const anthropic = new AnthropicBrain({
    apiKey: "sk-ant-test",
    vision: true,
    fetchImpl: async (url, init) => {
      seenAnthropic = { url, headers: init.headers, body: JSON.parse(init.body) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: "text", text: '{"thought":"ok","action":{"tool":"page.click","args":{"elementId":"e1"}}}' }],
        }),
      };
    },
  });
  const ad = await anthropic.decide({
    task: "click",
    observation: { url: "https://a.test", elements: [], text: "", screenshot: { data: "QUJD", mimeType: "image/jpeg" } },
    history: [],
    tools: "",
    step: 1,
  });
  assert.equal(ad.action.tool, "page.click");
  assert.equal(seenAnthropic.url, "https://api.anthropic.com/v1/messages");
  assert.equal(seenAnthropic.body.messages[0].content[1].type, "image");

  const noKeyGemini = new GeminiBrain({ apiKey: "" });
  await assert.rejects(
    noKeyGemini.decide({ task: "t", observation: {}, history: [], tools: "", step: 1 }),
    BrainError,
  );

  let seenGemini = null;
  const gemini = new GeminiBrain({
    apiKey: "gm-test",
    model: "gemini-3.5-flash-lite",
    fetchImpl: async (url, init) => {
      seenGemini = { url, headers: init.headers, body: JSON.parse(init.body) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"thought":"ok","done":true,"summary":"done"}' }] } }],
        }),
      };
    },
  });
  const gd = await gemini.decide({ task: "read", observation: {}, history: [], tools: "", step: 1 });
  assert.equal(gd.done, true);
  assert.match(seenGemini.url, /gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(seenGemini.body.generationConfig.responseMimeType, "application/json");
});
