import test from "node:test";
import assert from "node:assert/strict";
import { startDaemonServer } from "../src/daemon/session-daemon.js";

test("session daemon enforces bearer auth, serves health, and gates OS commands", async () => {
  const daemon = await startDaemonServer({
    session: "unit-test-session",
    product: "trycua",
    allowOsInput: false,
    persistState: false,
  });

  try {
    const unauth = await fetch(`http://127.0.0.1:${daemon.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "health" }),
    });
    assert.equal(unauth.status, 401);

    const healthRes = await fetch(`http://127.0.0.1:${daemon.port}/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${daemon.token}`,
      },
      body: JSON.stringify({ command: "health" }),
    });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.product, "trycua");
    assert.equal(health.browserRunning, false);

    const deniedOs = await fetch(`http://127.0.0.1:${daemon.port}/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${daemon.token}`,
      },
      body: JSON.stringify({ command: "os", payload: { sub: "windows", allowOsInput: false } }),
    });
    assert.equal(deniedOs.status, 400);
    const deniedBody = await deniedOs.json();
    assert.equal(deniedBody.code, "permission_denied");
  } finally {
    await daemon.shutdown();
  }
});
