import test from "node:test";
import assert from "node:assert/strict";
import {
  EXTENSION_TOOLS_DOC,
  formatAttachmentsForPrompt,
  normalizeExtensionDecision,
  pruneObservationForTask,
  startAcpBridge,
} from "../src/daemon/acp-bridge.js";
import { PROVIDER_SPECS } from "../src/daemon/provider-registry.js";

function makeGmailLikeObservation(rowCount = 50) {
  const elements = [
    { id: "e1", ref: "@e1", tag: "button", role: "button", label: "Main menu", rect: { x: 10, y: 12, w: 32, h: 32 } },
    { id: "e5", ref: "@e5", tag: "input", type: "text", role: "combobox", label: "Search mail", placeholder: "Search mail", value: "", rect: { x: 240, y: 12, w: 500, h: 40 } },
    { id: "e6", ref: "@e6", tag: "button", role: "button", label: "Show search options", rect: { x: 750, y: 12, w: 32, h: 32 } },
    { id: "e13", ref: "@e13", tag: "button", role: "button", label: "Compose", rect: { x: 12, y: 74, w: 120, h: 48 } },
    { id: "e25", ref: "@e25", tag: "button", role: "button", label: "More", rect: { x: 260, y: 78, w: 28, h: 28 } },
  ];
  let idx = 30;
  for (let i = 0; i < rowCount; i++) {
    const y = 160 + i * 38;
    elements.push(
      { id: `e${idx}`, ref: `@e${idx}`, tag: "div", role: "checkbox", label: "Select", checked: false, rect: { x: 180, y, w: 18, h: 18 } },
      { id: `e${idx + 1}`, ref: `@e${idx + 1}`, tag: "button", role: "button", label: "Not starred", rect: { x: 205, y, w: 18, h: 18 } },
      { id: `e${idx + 2}`, ref: `@e${idx + 2}`, tag: "a", role: "link", label: i === 2 ? "Google Play Order Receipt" : `Newsletter ${i}`, text: i === 2 ? "Google Play Order Receipt" : `Newsletter ${i}`, rect: { x: 260, y, w: 400, h: 24 } },
      { id: `e${idx + 3}`, ref: `@e${idx + 3}`, tag: "button", role: "button", label: "Archive", rect: { x: 700, y, w: 18, h: 18 } },
    );
    idx += 4;
  }
  return {
    url: "https://mail.google.com/mail/u/0/#inbox",
    title: "Inbox (321) - user@gmail.com - Gmail",
    elements,
    text: "Inbox Primary Promotions Social Google Play Order Receipt ".repeat(40),
  };
}

test("pruneObservationForTask shrinks 205-element Gmail page while preserving Search mail and task matches", () => {
  const obs = makeGmailLikeObservation(50);
  assert.equal(obs.elements.length, 205);

  const pruned = pruneObservationForTask(obs, "Filter my email for emails from Google Play", 50);
  assert.equal(pruned.elements.length, 50);

  const ids = new Set(pruned.elements.map((e) => e.id));
  assert.ok(ids.has("e5"), "Search mail input must be preserved");
  assert.ok(ids.has("e13"), "Compose button near top must be preserved");
  assert.ok(
    pruned.elements.some((e) => /google play/i.test(e.label || "")),
    "Task-keyword matching element must be preserved",
  );
  // Repetitive 'Not starred' / 'Select' buttons should be heavily collapsed
  const starCount = pruned.elements.filter((e) => e.label === "Not starred").length;
  assert.ok(starCount <= 5, `Expected repeated row buttons collapsed, got ${starCount}`);
});

test("normalizeExtensionDecision normalizes single action, batched actions, @ refs, and done", () => {
  const single = normalizeExtensionDecision({
    thought: "Search for Google Play",
    action: { tool: "page.type", args: { elementId: "@e5", text: "Google Play", submit: true } },
  });
  assert.equal(single.done, false);
  assert.equal(single.actions.length, 1);
  assert.equal(single.actions[0].args.elementId, "e5");

  const done = normalizeExtensionDecision({
    thought: "Filtered inbox shown",
    done: true,
    summary: "Showing emails from Google Play.",
  });
  assert.equal(done.done, true);
  assert.equal(done.summary, "Showing emails from Google Play.");
  assert.deepEqual(done.actions, []);
});

test("ACP HTTP bridge serves /health, /decide, /qa, /reset with CORS headers and session isolation", async () => {
  const calls = [];
  let sessionNum = 0;

  const fakeBrainFactory = ({ model }) => ({
    model,
    isReady: false,
    sessionId: null,
    async start() {
      this.isReady = true;
      this.sessionId = `sess_${++sessionNum}`;
      return this;
    },
    async setModel(next) {
      this.model = next;
      calls.push({ op: "setModel", model: next });
      return next;
    },
    async resetSession({ model: next } = {}) {
      if (next) this.model = next;
      this.sessionId = `sess_${++sessionNum}`;
      calls.push({ op: "resetSession", sessionId: this.sessionId, model: this.model });
      return this.sessionId;
    },
    async decide({ task, observation, step }) {
      calls.push({ op: "decide", task, step, elementCount: observation.elements.length, model: this.model });
      return {
        thought: `Search "${task}"`,
        action: { tool: "page.type", args: { elementId: "@e5", text: "Google Play", submit: true } },
      };
    },
    async ask({ question, title }) {
      calls.push({ op: "ask", question, title, model: this.model });
      return `Summary of ${title}: Inbox with Google Play receipt.`;
    },
    async close() {},
  });

  const bridge = await startAcpBridge({
    port: 0,
    model: "opencode/beam-free",
    brainFactory: fakeBrainFactory,
    warmOnStart: true,
  });

  try {
    // 1. CORS preflight
    const preflight = await fetch(`${bridge.url}/decide`, {
      method: "OPTIONS",
      headers: { Origin: "chrome-extension://abcdefghijklmnop" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "chrome-extension://abcdefghijklmnop");

    // 2. /health
    const healthRes = await fetch(`${bridge.url}/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.engine, "acp");
    assert.equal(health.model, "opencode/beam-free");
    assert.equal(health.ready, true);

    // 3. /decide on 205-element Gmail observation (pruned automatically)
    const decRes = await fetch(`${bridge.url}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: "chrome-extension://abcdefghijklmnop" },
      body: JSON.stringify({
        task: "Filter my email for emails from Google Play",
        observation: makeGmailLikeObservation(50),
        history: [],
        step: 1,
        model: "opencode/beam-free",
      }),
    });
    const dec = await decRes.json();
    assert.equal(dec.ok, true);
    assert.equal(dec.totalElements, 205);
    assert.equal(dec.prunedElements, 45);
    assert.equal(dec.decision.actions[0].tool, "page.type");
    assert.equal(dec.decision.actions[0].args.elementId, "e5");
    assert.equal(dec.decision.actions[0].args.submit, true);

    // 4. /qa with model switch to opencode/tidepool-alpha-free
    const qaRes = await fetch(`${bridge.url}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: "What is on the screen?",
        page: { title: "Gmail Inbox", url: "https://mail.google.com", text: "Google Play receipt" },
        model: "opencode/tidepool-alpha-free",
      }),
    });
    const qa = await qaRes.json();
    assert.equal(qa.ok, true);
    assert.equal(qa.model, "opencode/tidepool-alpha-free");
    assert.match(qa.text, /Gmail Inbox/);

    // 5. /reset
    const resetRes = await fetch(`${bridge.url}/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const reset = await resetRes.json();
    assert.equal(reset.ok, true);
    assert.ok(reset.sessionId);

    // 6. /providers returns provider catalog
    const provRes = await fetch(`${bridge.url}/providers`);
    const prov = await provRes.json();
    assert.equal(prov.ok, true);
    assert.ok(Array.isArray(prov.providers) && prov.providers.length >= 6);
  } finally {
    await bridge.close();
  }
});

test("provider registry covers all 6 requested agents and tools doc exposes tabs.open + attachments", () => {
  const ids = PROVIDER_SPECS.map((p) => p.id);
  for (const id of ["opencode", "antigravity", "claude", "codex", "pi", "grok"]) {
    assert.ok(ids.includes(id), `Missing provider spec: ${id}`);
  }
  assert.match(EXTENSION_TOOLS_DOC, /tabs\.open/);
  assert.match(EXTENSION_TOOLS_DOC, /WITHOUT closing or overwriting the current tab/);
  const codex = PROVIDER_SPECS.find((p) => p.id === "codex");
  assert.ok(codex.fallbackModels.every((m) => /^gpt-6/.test(m.id)), "Codex must only list enabled GPT-6 models");
  assert.match(codex.defaultModel, /^gpt-6\./);
  const pi = PROVIDER_SPECS.find((p) => p.id === "pi");
  assert.ok(pi.fallbackModels.every((m) => !/^gpt-5\./.test(m.id)), "Pi must not offer retired GPT-5 models");
  const att = formatAttachmentsForPrompt([{ name: "notes.txt", type: "text/plain", size: 12, textContent: "hello world" }]);
  assert.match(att, /notes\.txt/);
  assert.match(att, /hello world/);
});

test("POST /abort cancels only the active turn without disconnecting or closing the bridge", async () => {
  let cancelled = 0;
  let closed = 0;
  let pendingReject = null;
  const fakeBrain = {
    sessionId: "sess-keepalive",
    model: "opencode/beam-free",
    isReady: true,
    async start() { return this; },
    async resetSession() { return this.sessionId; },
    async setModel(m) { this.model = m; return m; },
    cancelTurn() {
      cancelled += 1;
      if (pendingReject) {
        const rej = pendingReject;
        pendingReject = null;
        rej(new Error("Turn cancelled by user"));
      }
    },
    async decide({ step }) {
      if (step === 1) {
        return new Promise((_res, rej) => { pendingReject = rej; });
      }
      return { thought: "Proceeding cleanly", done: true, summary: "Bridge stayed alive", actions: [] };
    },
    async close() { closed += 1; },
  };
  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: true,
    brainFactory: () => fakeBrain,
    providersFactory: async () => [{ id: "opencode", name: "OpenCode", protocol: "acp", installed: true, defaultModel: "opencode/beam-free", models: [] }],
  });
  try {
    // Start a hanging step-1 decide, then hit /abort (Stop button)
    const hanging = fetch(`${bridge.url}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "Solve quiz", observation: { url: "https://quiz.test", elements: [] }, step: 1, reflex: false }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const abRes = await fetch(`${bridge.url}/abort`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const ab = await abRes.json();
    assert.equal(ab.ok, true);
    assert.equal(ab.bridgeAlive, true);
    assert.equal(cancelled, 1);
    assert.equal(closed, 0, "Stop/abort must NEVER close the brain or kill the bridge");

    await hanging.catch(() => {});

    // Verify bridge is STILL healthy and handles the very next request immediately
    const h = await (await fetch(`${bridge.url}/health`)).json();
    assert.equal(h.ok, true);
    const next = await (await fetch(`${bridge.url}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "Next question", observation: { url: "https://quiz.test", elements: [] }, step: 2, reflex: false }),
    })).json();
    assert.equal(next.ok, true);
    assert.equal(next.decision.done, true);
  } finally {
    await bridge.close();
  }
});

test("ACP bridge automatically rejects false 'browser tools not exposed' refusal and retries into a real page.click", async () => {
  let attempt = 0;
  const fakeBrain = {
    sessionId: "sess-refusal",
    model: "opencode/beam-free",
    isReady: true,
    async start() { return this; },
    async resetSession() { return this.sessionId; },
    async setModel(m) { this.model = m; return m; },
    async decide({ task }) {
      attempt += 1;
      if (attempt === 1) {
        return {
          thought: "No browser click tools available",
          done: true,
          summary: "Cannot interact with page: browser page.* tools are not exposed in this environment. Correct answer for Q1 is Brazil.",
        };
      }
      assert.match(task, /CORRECTION:.*AUTOMATICALLY executes/i);
      return {
        thought: "Click Brazil",
        actions: [{ tool: "page.click", args: { elementId: "e1" } }],
      };
    },
    async close() {},
  };
  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: true,
    brainFactory: () => fakeBrain,
    providersFactory: async () => [{ id: "opencode", name: "OpenCode", protocol: "acp", installed: true, defaultModel: "opencode/beam-free", models: [] }],
  });
  try {
    const res = await fetch(`${bridge.url}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: "Complete this quiz for me",
        observation: {
          url: "https://www.geniusquiz.co/quiz/football",
          title: "Football Quiz",
          elements: [
            { id: "e1", ref: "@e1", tag: "button", text: "A Brazil" },
            { id: "e2", ref: "@e2", tag: "button", text: "B Italy" },
          ],
          text: "Which country has won the most FIFA World Cups?",
        },
        step: 1,
        reflex: false,
      }),
    });
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(attempt, 2);
    assert.equal(data.decision.done, false);
    assert.equal(data.decision.actions[0].tool, "page.click");
    assert.equal(data.decision.actions[0].args.elementId, "e1");
  } finally {
    await bridge.close();
  }
});

test("an idle brain process is closed after brainIdleMs and started again on the next request", async () => {
  let made = 0;
  let closed = 0;
  const brainFactory = () => {
    made += 1;
    return {
      model: "opencode/beam-free",
      effort: "low",
      async start() {},
      async decide() { return { thought: "ok", done: true, summary: "fine" }; },
      async close() { closed += 1; },
    };
  };
  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: true,
    brainIdleMs: 300,
    brainFactory,
    providersFactory: async () => [{ id: "opencode", name: "OpenCode", protocol: "acp", installed: true, defaultModel: "opencode/beam-free", models: [] }],
  });
  try {
    assert.equal(made, 1);
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(closed, 1, "the idle brain was closed");
    const res = await fetch(`${bridge.url}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "t", observation: { url: "https://a.test", elements: [] }, step: 1, reflex: false }),
    });
    assert.equal(res.status, 200);
    assert.equal(made, 2, "a new brain was started for the request");
  } finally {
    await bridge.close();
  }
});
