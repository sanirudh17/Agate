import test from "node:test";
import assert from "node:assert/strict";
import { AgentSession } from "../src/core/session.js";
import { StoppedError } from "../src/core/errors.js";

test("session transitions idle -> running -> done cleanly", async () => {
  const session = new AgentSession({ maxSteps: 10 });
  assert.equal(session.state, "idle");
  session.start();
  assert.equal(session.state, "running");
  await session.checkpoint();
  session.finish("ok");
  assert.equal(session.state, "done");
  assert.equal(session.isTerminal, true);
});

test("pause blocks checkpoint until resume", async () => {
  const session = new AgentSession().start();
  session.pause();
  assert.equal(session.isPaused, true);

  let resumed = false;
  const gate = session.checkpoint().then(() => {
    resumed = true;
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(resumed, false);

  session.resume();
  await gate;
  assert.equal(resumed, true);
  assert.equal(session.state, "running");
});

test("stop rejects pending paused checkpoint with StoppedError", async () => {
  const session = new AgentSession().start();
  session.pause();
  const gate = session.checkpoint();
  session.stop("user cancelled");

  await assert.rejects(gate, (err) => {
    assert.ok(err instanceof StoppedError);
    assert.equal(err.reason, "user cancelled");
    return true;
  });
  assert.equal(session.state, "stopped");
  session.resume();
  assert.equal(session.state, "stopped");
});
