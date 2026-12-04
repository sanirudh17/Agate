import test from "node:test";
import assert from "node:assert/strict";
import { AcpClient, spawnAcpTransport } from "../src/brains/acp.js";

test("a request to an ACP process that has exited fails at once instead of waiting out its timeout", async () => {
  const transport = spawnAcpTransport({ command: process.execPath, args: ["-e", "process.exit(0)"] });
  await new Promise((resolve) => transport.child.once("exit", resolve));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(transport.closed, true);
  const client = new AcpClient(transport, { timeoutMs: 60000, logger: { warn() {} } });
  const t0 = Date.now();
  await assert.rejects(client.request("session/set_config_option", {}), /exited/);
  assert.ok(Date.now() - t0 < 1000, "rejected quickly");
});

test("a provider's short-lived limit is retried (5 s, then 15 s) before the decision fails", async () => {
  const { RATE_LIMITED, RATE_LIMIT_WAITS_MS } = await import("../src/brains/acp.js");
  assert.match("ACP session/prompt failed: Internal error: Free usage limit reached. Connect a provider", RATE_LIMITED);
  assert.match("429 Too Many Requests", RATE_LIMITED);
  assert.match("RESOURCE_EXHAUSTED: quota", RATE_LIMITED);
  assert.doesNotMatch("The ACP agent refused the turn", RATE_LIMITED);
  assert.deepEqual(RATE_LIMIT_WAITS_MS, [5000, 15000]);
  const src = (await import("node:fs")).readFileSync(new URL("../src/brains/acp.js", import.meta.url), "utf8");
  assert.ok(src.includes("if (attempt >= RATE_LIMIT_WAITS_MS.length || !RATE_LIMITED.test(String(err?.message || err))) throw err;"));
});
