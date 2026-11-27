import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { startAcpBridge } from "../src/daemon/acp-bridge.js";
import { createAgateMcpHandler } from "../src/mcp/server.js";

test("parallel multi-tab browser_read_batch reads multiple tabs in 1 call with nonce fences", async () => {
  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    providersFactory: async () => [],
  });

  let stop = false;
  const poller = (async () => {
    while (!stop) {
      try {
        const data = await fetch(`${bridge.url}/relay/poll?waitMs=1000`).then((r) => r.json());
        const item = data?.command;
        if (!item) continue;
        let result = { ok: true };
        if (item.command === "tabs.readBatch") {
          result = {
            ok: true,
            count: 2,
            pages: [
              { tabId: 10, title: "Docs Tab", url: "https://docs.example", text: "API Reference Details" },
              { tabId: 11, title: "Issue Tab", url: "https://issues.example", text: "Bug Reproduction Notes" },
            ],
          };
        }
        await fetch(`${bridge.url}/relay/result`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: item.id, result }),
        });
      } catch {
        break;
      }
    }
  })();

  await new Promise((r) => setTimeout(r, 50));
  const mcp = createAgateMcpHandler({ bridgeUrl: bridge.url, cdpFallbackEnabled: false });

  try {
    const res = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "browser_read_batch", arguments: { tabIds: [10, 11], maxCharsPerTab: 1500 } },
    });
    assert.notEqual(res.result.isError, true);
    const out = res.result.content[0].text;
    assert.match(out, /<agate_page_data label="read-batch" nonce="[a-f0-9]{12}" untrusted="true">/);
    assert.match(out, /Tab #10: Docs Tab/);
    assert.match(out, /API Reference Details/);
    assert.match(out, /Tab #11: Issue Tab/);
    assert.match(out, /Bug Reproduction Notes/);
  } finally {
    stop = true;
    mcp.close();
    await bridge.close();
    await poller;
  }
});

test("Esc takeover, cookie rejection, follow-up queue, and Windows ScrollPattern are wired (Windows-only OS)", async () => {
  const [contentJs, sidepanelJs, ps1, cuJs] = await Promise.all([
    readFile(resolve("extension/content.js"), "utf8"),
    readFile(resolve("extension/sidepanel.js"), "utf8"),
    readFile(resolve("src/os/win32-uia-worker.ps1"), "utf8"),
    readFile(resolve("src/os/computer-use.js"), "utf8"),
  ]);

  // Esc instant takeover + cookie banner auto-reject
  assert.match(contentJs, /event\.key === "Escape"/);
  assert.match(contentJs, /reason: "USER_TAKEOVER"/);
  assert.match(contentJs, /tool === "page\.dismissCookies"/);
  assert.match(contentJs, /stopBtn\.title = "Stop \(Esc\)"/);
  assert.doesNotMatch(contentJs, /className = "esc-hint"/);

  // Composer follow-up queue (Ctrl+Enter while busy)
  assert.match(sidepanelJs, /function queueFollowUp\(/);
  assert.match(sidepanelJs, /function drainNextQueuedTask\(/);

  // Native Windows-only ScrollPattern detection (via batched UIA CacheRequest)
  assert.match(ps1, /ScrollPattern\]::VerticallyScrollableProperty/);
  assert.match(ps1, /CacheRequest/);
  assert.match(ps1, /scrollable = \$scrollable/);
  assert.match(cuJs, /only implemented for Windows/);
});
