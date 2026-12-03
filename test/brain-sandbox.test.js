import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRAIN_SANDBOX_CONFIG, prepareBrainSandbox } from "../src/brains/sandbox.js";

test("the model's folder denies every tool of its own (files, code, the user's MCP servers)", () => {
  const dir = prepareBrainSandbox(path.join(mkdtempSync(path.join(os.tmpdir(), "agate-test-")), "brain"));
  const cfg = JSON.parse(readFileSync(path.join(dir, "opencode.json"), "utf8"));
  assert.deepEqual(cfg.permission, { "*": "deny" });
  assert.deepEqual(cfg.tools, { "*": false });
  assert.deepEqual(cfg, BRAIN_SANDBOX_CONFIG);
});

test("the bridge runs every model in that folder, never in the project", () => {
  const bridge = readFileSync(new URL("../src/daemon/acp-bridge.js", import.meta.url), "utf8");
  assert.equal((bridge.match(/cwd: sandboxCwd\(\),/g) || []).length, 2);
  assert.doesNotMatch(bridge, /new AcpBrain\(\{[^}]*\n\s+cwd,\n/);
});
