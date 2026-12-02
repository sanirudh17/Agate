import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summarizeOsAction } from "../src/cli.js";
import { startAcpBridge } from "../src/daemon/acp-bridge.js";
import { createAgateMcpHandler } from "../src/mcp/server.js";

const relay = (url, body) =>
  fetch(`${url}/relay/command`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("summarizeOsAction reports success, partial failure, and foreground hand-back", () => {
  assert.equal(
    summarizeOsAction({ ok: true, total: 2, foregroundRestored: true, results: [{ ok: true, mode: "uia-invoke", restored: true }, { ok: true, mode: "uia-invoke" }] }),
    "Action ok: 2/2 (uia-invoke) | foreground handed back; restored minimized window",
  );
  assert.equal(
    summarizeOsAction({ ok: false, total: 3, failedStep: 2, results: [{ ok: true, mode: "uia-invoke" }, { ok: false, error: "STALE_REF: gone" }] }),
    "Action FAILED at step 2/3: STALE_REF: gone",
  );
  assert.equal(summarizeOsAction({ ok: false, code: "OCCLUDED", error: "covered" }), "Action FAILED at action: covered");
  assert.equal(summarizeOsAction({ windowTitle: "x" }), "");
});

test("bridge drops a timed-out relay command so a reconnecting extension never runs it late", async () => {
  const bridge = await startAcpBridge({ port: 0, warmOnStart: false, providersFactory: async () => [] });
  try {
    // Register the extension, then let its poll end so nothing is listening.
    await fetch(`${bridge.url}/relay/poll?waitMs=200&browser=edge&clientId=t1`).then((r) => r.json());
    const res = await relay(bridge.url, { command: "page.click", args: { target: "Delete everything" }, timeoutMs: 1000 });
    assert.equal(res.status, 504);
    const late = await fetch(`${bridge.url}/relay/poll?waitMs=300&browser=edge&clientId=t1`).then((r) => r.json());
    assert.equal(late.command, null, "expired command must not be delivered");
  } finally {
    await bridge.close();
  }
});

test("explicit browser is strict: a command for brave is not run by a connected edge", async () => {
  const bridge = await startAcpBridge({ port: 0, warmOnStart: false, providersFactory: async () => [] });
  try {
    await fetch(`${bridge.url}/relay/poll?waitMs=200&browser=edge&clientId=e1`).then((r) => r.json());
    const res = await relay(bridge.url, { command: "tabs.list", browser: "brave", strictBrowser: true, waitConnectMs: 0 });
    assert.equal(res.status, 503);
    const json = await res.json();
    assert.equal(json.code, "EXTENSION_NOT_CONNECTED");
    assert.deepEqual(json.connectedBrowsers, ["edge"]);
  } finally {
    await bridge.close();
  }
});

test("MCP never silently falls back to a temporary browser: it reports RELAY_DOWN", async () => {
  const relayCaller = async () => {
    const err = new Error("Agate browser extension is not connected");
    err.code = "EXTENSION_NOT_CONNECTED";
    err.connectedBrowsers = ["edge"];
    throw err;
  };
  const mcp = createAgateMcpHandler({ relayCaller });
  try {
    const res = await mcp.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_tabs", arguments: { browser: "chrome" } } });
    const text = res.result?.content?.[0]?.text || res.error?.message || "";
    assert.equal(res.result?.isError ?? true, true);
    assert.match(text, /RELAY_DOWN/);
    assert.match(text, /connected in edge/);
    assert.match(text, /isolated:true/);
  } finally {
    mcp.close();
  }
});

test("extension wiring: dialog guard in MAIN world, expiring messages, non-blocking relay loop", () => {
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  const guard = manifest.content_scripts.find((c) => c.js.includes("dialog-guard.js"));
  assert.equal(guard.world, "MAIN");
  assert.equal(guard.run_at, "document_start");
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.match(bg, /deadline: Date\.now\(\) \+ timeoutMs/);
  assert.match(bg, /void runRelayItem\(base, item\)/);
  assert.match(bg, /createTabAnyWindow\(targetUrl/);
  const content = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
  assert.match(content, /code: "EXPIRED"/);
  assert.match(content, /waitForPageCondition/);
});
