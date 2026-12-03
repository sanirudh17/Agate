import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { startAcpBridge } from "../src/daemon/acp-bridge.js";
import { AGATE_BROWSER_MCP_TOOLS, AGATE_MCP_TOOLS, createAgateMcpHandler } from "../src/mcp/server.js";

test("Agate extension relay dispatches commands, returns results, and reports extensionConnected in /health", async () => {
  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    providersFactory: async () => [],
  });

  try {
    // Before any extension connects, /health reports extensionConnected=false and /relay/command returns 503
    const healthBefore = await fetch(`${bridge.url}/health`).then((r) => r.json());
    assert.equal(healthBefore.ok, true);
    assert.equal(healthBefore.brand, "agate");
    assert.equal(healthBefore.extensionConnected, false);

    const offlineRes = await fetch(`${bridge.url}/relay/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "tabs.list", args: {} }),
    });
    assert.equal(offlineRes.status, 503);
    const offlineJson = await offlineRes.json();
    assert.equal(offlineJson.code, "EXTENSION_NOT_CONNECTED");

    // Start a simulated extension long-poll worker
    const pollPromise = fetch(`${bridge.url}/relay/poll?waitMs=4000`).then((r) => r.json());
    // Wait briefly so the poller registers on the bridge
    await new Promise((r) => setTimeout(r, 40));

    const healthLive = await fetch(`${bridge.url}/health`).then((r) => r.json());
    assert.equal(healthLive.extensionConnected, true);

    // Send a relay command while poller is waiting
    const cmdPromise = fetch(`${bridge.url}/relay/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "tabs.list", args: {} }),
    }).then((r) => r.json());

    const polled = await pollPromise;
    assert.equal(polled.ok, true);
    assert.equal(polled.command.command, "tabs.list");

    // Post back the simulated extension result
    const postRes = await fetch(`${bridge.url}/relay/result`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: polled.command.id,
        result: {
          ok: true,
          tabs: [{ tabId: 42, title: "Agate Quiz", url: "https://quiz.local/", active: true }],
        },
      }),
    }).then((r) => r.json());
    assert.equal(postRes.ok, true);

    const cmdResult = await cmdPromise;
    assert.equal(cmdResult.ok, true);
    assert.equal(cmdResult.result.tabs[0].tabId, 42);
    assert.equal(cmdResult.result.tabs[0].title, "Agate Quiz");
  } finally {
    await bridge.close();
  }
});

test("Agate MCP handler exposes browser_* and desktop_* tools and routes calls over live relay + OS worker", async () => {
  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    providersFactory: async () => [],
  });

  let stopPoller = false;
  const pollerLoop = (async () => {
    while (!stopPoller) {
      try {
        const data = await fetch(`${bridge.url}/relay/poll?waitMs=1200`).then((r) => r.json());
        const item = data?.command;
        if (!item) continue;
        let result = { ok: true };
        if (item.command === "tabs.list") {
          result = {
            ok: true,
            tabs: [{ tabId: 7, title: "Example Dashboard", url: "https://example.com/app", active: true }],
          };
        } else if (item.command === "page.observe") {
          result = {
            ok: true,
            tabId: item.args.tabId || 7,
            observation: {
              title: "Example Dashboard",
              url: "https://example.com/app",
              elements: [{ id: "e1", tag: "button", role: "button", label: "Deploy Now" }],
              text: "Welcome to Example Dashboard",
            },
          };
        } else if (item.command === "page.click") {
          result = { ok: true, verdict: "confirmed", clicked: item.args.elementId || item.args.target, postState: { url: "https://example.com/app", title: "Example Dashboard", elementCount: 1 } };
        } else if (item.command === "page.batch") {
          result = {
            ok: true,
            tabId: item.args.tabId || 7,
            completedSteps: item.args.steps.length,
            results: item.args.steps.map((s, i) => ({ step: i + 1, tool: s.tool, ok: true })),
            observation: {
              title: "Example Dashboard",
              url: "https://example.com/app",
              elements: [
                { id: "e1", tag: "button", role: "button", label: "Deploy Now" },
                { id: "e2", tag: "div", role: "status", label: "Deployed!" },
              ],
              text: "Deployed!",
            },
          };
        } else if (item.command === "page.wait") {
          result = { ok: true, matched: true, waitedMs: 12, tabId: item.args.tabId || 7, url: "https://example.com/app" };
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

  await new Promise((r) => setTimeout(r, 60));

  const mcp = createAgateMcpHandler({ bridgeUrl: bridge.url });

  try {
    const init = await mcp.handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(init.result.serverInfo.name, "agate");
    assert.match(init.result.instructions, /browser only, never the desktop/);
    assert.match(init.result.instructions, /Read a page: browser_open/);

    const listed = await mcp.handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(listed.result.tools.length, AGATE_BROWSER_MCP_TOOLS.length);
    assert.equal(listed.result.tools.length, 19);
    assert.ok(listed.result.tools.some((t) => t.name === "browser_find"));
    assert.ok(listed.result.tools.every((t) => t.name.startsWith("browser_")));
    assert.ok(listed.result.tools.some((t) => t.name === "browser_upload"));
    assert.ok(listed.result.tools.some((t) => t.name === "browser_read_batch"));

    const blockedDesktop = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "desktop_windows", arguments: {} },
    });
    assert.equal(blockedDesktop.result.isError, true);
    assert.match(blockedDesktop.result.content[0].text, /strictly browser-only/);

    const tabsCall = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "browser_tabs", arguments: {} },
    });
    assert.match(tabsCall.result.content[0].text, /tabId=7.*Example Dashboard/);

    const snapCall = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "browser_snapshot", arguments: { tabId: 7 } },
    });
    assert.match(snapCall.result.content[0].text, /@e1 \[button\] Deploy Now/);

    const clickCall = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "browser_click", arguments: { target: "Deploy Now", tabId: 7 } },
    });
    assert.match(clickCall.result.content[0].text, /"clicked":"Deploy Now"/);

    const batchCall = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "browser_batch",
        arguments: {
          tabId: 7,
          steps: [
            { op: "fill", target: "Email", text: "ada@example.com" },
            { tool: "click", target: "Deploy Now" },
          ],
        },
      },
    });
    assert.match(batchCall.result.content[0].text, /"steps":"2\/2 ok"/);
    assert.match(batchCall.result.content[0].text, /\[NEW\] @e2/);

    const waitCall = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "browser_wait", arguments: { text: "Deployed!", tabId: 7 } },
    });
    assert.match(waitCall.result.content[0].text, /"matched":true/);
  } finally {
    stopPoller = true;
    mcp.close();
    await bridge.close();
    await pollerLoop;
  }
});

test("Agate relay prefers Chrome over Edge and honors waitConnectMs grace window without flaking", async () => {
  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    providersFactory: async () => [],
  });
  try {
    // 1. Grace window: send command 120ms BEFORE Chrome connects; must succeed without 503 flap!
    const cmdPromise = fetch(`${bridge.url}/relay/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "tabs.list", browser: "chrome", waitConnectMs: 2000 }),
    }).then((r) => r.json());

    await new Promise((r) => setTimeout(r, 120));
    const chromePoll = await fetch(`${bridge.url}/relay/poll?waitMs=2000&browser=chrome&clientId=c1`).then((r) => r.json());
    assert.equal(chromePoll.command.command, "tabs.list");
    await fetch(`${bridge.url}/relay/result`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: chromePoll.command.id, result: { ok: true, tabs: [{ tabId: 99, title: "Chrome Tab" }] } }),
    });
    const res = await cmdPromise;
    assert.equal(res.ok, true);
    assert.equal(res.result.tabs[0].tabId, 99);

    // 2. Multi-browser priority: Edge connects first, Chrome connects second -> command routes to Chrome!
    const edgePollP = fetch(`${bridge.url}/relay/poll?waitMs=800&browser=edge&clientId=e1`).then((r) => r.json());
    const chromePollP = fetch(`${bridge.url}/relay/poll?waitMs=2000&browser=chrome&clientId=c1`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 50));

    const routedCmdP = fetch(`${bridge.url}/relay/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "tabs.list", browser: "chrome" }),
    }).then((r) => r.json());

    const chromeGot = await chromePollP;
    assert.equal(chromeGot.command?.command, "tabs.list");
    await fetch(`${bridge.url}/relay/result`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: chromeGot.command.id, result: { ok: true, from: "chrome" } }),
    });
    const routedRes = await routedCmdP;
    assert.equal(routedRes.result.from, "chrome");
    const edgeGot = await edgePollP;
    assert.equal(edgeGot.command, null);
  } finally {
    await bridge.close();
  }
});

test("CLI `node src/cli.js mcp` speaks JSON-RPC 2.0 over stdio cleanly", async () => {
  const cliPath = resolve("src/cli.js");
  const child = spawn(process.execPath, [cliPath, "mcp"], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const replies = [];
  let buf = "";
  const gotTwo = new Promise((resolveDone, rejectDone) => {
    const timer = setTimeout(() => rejectDone(new Error("MCP stdio timed out")), 6000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        replies.push(JSON.parse(line));
        if (replies.length >= 2) {
          clearTimeout(timer);
          resolveDone();
        }
      }
    });
    child.on("error", rejectDone);
  });

  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");

  await gotTwo;
  child.stdin.end();
  await new Promise((r) => child.once("close", r));

  assert.equal(replies[0].result.serverInfo.name, "agate");
  assert.equal(replies[1].result.tools.length, AGATE_BROWSER_MCP_TOOLS.length);
  assert.ok(replies[1].result.tools.every((t) => t.name.startsWith("browser_")));
});
