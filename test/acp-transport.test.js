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
