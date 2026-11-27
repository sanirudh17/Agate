import test from "node:test";
import assert from "node:assert/strict";
import { runAgent } from "../src/core/engine.js";
import { AgentSession } from "../src/core/session.js";
import { ToolRegistry } from "../src/core/tools.js";
import { BrainError } from "../src/core/errors.js";
import { FakeDriver } from "./helpers/fake-driver.js";

function makeTools(driver, calls = []) {
  return new ToolRegistry()
    .register({
      name: "page.type",
      description: "type",
      input: {
        type: "object",
        properties: { elementId: { type: "string" }, text: { type: "string" } },
        required: ["elementId", "text"],
      },
      handler: async ({ elementId, text }) => {
        calls.push({ tool: "page.type", elementId, text });
        return driver.type(elementId, text);
      },
    })
    .register({
      name: "page.click",
      description: "click",
      input: { type: "object", properties: { elementId: { type: "string" } }, required: ["elementId"] },
      handler: async ({ elementId }) => {
        calls.push({ tool: "page.click", elementId });
        return driver.click(elementId);
      },
    })
    .register({
      name: "tabs.open",
      description: "open",
      input: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      handler: async ({ url }) => {
        calls.push({ tool: "tabs.open", url });
        await driver.open(url);
        return { ok: true, url, navigated: true };
      },
    })
    .register({
      name: "fail",
      description: "fail",
      input: { type: "object", properties: {} },
      handler: async () => {
        throw new Error("boom");
      },
    });
}

test("engine executes batched actions in one step and records per-step timing", async () => {
  const driver = new FakeDriver();
  const calls = [];
  const tools = makeTools(driver, calls);
  const session = new AgentSession().start();

  const decisions = [
    {
      thought: "fill and submit",
      actions: [
        { tool: "page.type", args: { elementId: "e1", text: "Ada Lovelace" } },
        { tool: "page.type", args: { elementId: "e2", text: "ada@example.com" } },
        { tool: "page.click", args: { elementId: "e5" } },
      ],
    },
    { thought: "confirmed", done: true, summary: "Welcome aboard" },
  ];

  let idx = 0;
  const result = await runAgent({
    task: "sign up",
    brain: { decide: async () => decisions[idx++] },
    tools,
    adapter: driver,
    session,
  });

  assert.equal(result.ok, true);
  assert.equal(result.steps, 2);
  assert.equal(calls.length, 3);
  assert.equal(driver.submitted, true);
  assert.equal(result.timing.steps.length, 2);
  assert.equal(result.timing.steps[0].actionsCount, 3);
  assert.ok(result.timing.totalMs >= 0);
});

test("engine aborts remaining batch actions after a tool failure or navigation", async () => {
  const driver = new FakeDriver();
  const calls = [];
  const tools = makeTools(driver, calls);
  const session = new AgentSession().start();

  const decisions = [
    {
      actions: [
        { tool: "fail", args: {} },
        { tool: "page.click", args: { elementId: "e5" } },
      ],
    },
    {
      actions: [
        { tool: "tabs.open", args: { url: "https://example.org" } },
        { tool: "page.click", args: { elementId: "e5" } },
      ],
    },
    { done: true, summary: "recovered" },
  ];

  let idx = 0;
  const result = await runAgent({
    task: "test safety breaks",
    brain: { decide: async () => decisions[idx++] },
    tools,
    adapter: driver,
    session,
  });

  assert.equal(result.ok, true);
  assert.equal(driver.submitted, false, "actions after error or navigation inside a batch must not execute");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, "tabs.open");
});

test("engine enforces mid-batch pause and stop checkpoints", async () => {
  const driver = new FakeDriver();
  const calls = [];
  const tools = makeTools(driver, calls);
  const session = new AgentSession().start();

  const brain = {
    async decide({ step }) {
      if (step === 1) {
        return {
          actions: [
            { tool: "page.type", args: { elementId: "e1", text: "Ada" } },
            { tool: "page.click", args: { elementId: "e5" } },
          ],
        };
      }
      return { done: true, summary: "done" };
    },
  };

  const running = runAgent({
    task: "pause mid-batch",
    brain,
    tools,
    adapter: driver,
    session,
    onEvent: (event) => {
      if (event.type === "action" && event.batchIndex === 0) session.pause();
    },
  });

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(session.state, "paused");
  assert.equal(calls.length, 1, "second action in batch must wait while paused");

  session.stop("stopped mid-batch");
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "stopped mid-batch");
  assert.equal(calls.length, 1);
});

test("engine fails session with BrainError on invalid decision shape", async () => {
  const driver = new FakeDriver();
  const session = new AgentSession().start();
  await assert.rejects(
    runAgent({
      task: "t",
      brain: { decide: async () => ({ thought: "incomplete" }) },
      tools: makeTools(driver),
      adapter: driver,
      session,
    }),
    BrainError,
  );
  assert.equal(session.state, "failed");
});
