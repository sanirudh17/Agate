import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { formatBrowserSnapshot, parseFrameRef } from "../src/browser/snapshot.js";
import { classifyPageVerdict, findClosestElements } from "../src/browser/verdict.js";
import { buildStructuralLocator, isSafeStructureValue, SiteAtlas } from "../src/core/site-atlas.js";
import {
  detectDexterInstallation,
  DexterMotorClient,
  downloadHfModelFast,
  installDexterModel,
  listOptionalModels,
  readModelsManifest,
  uninstallDexterModel,
} from "../src/motor/dexter.js";
import { startAcpBridge, pruneObservationForTask } from "../src/daemon/acp-bridge.js";
import { AGATE_MCP_TOOLS, createAgateMcpHandler } from "../src/mcp/server.js";
import { CdpDriver, launchChrome, resolveChromePath } from "../src/browser/cdp-driver.js";

test("parseFrameRef parses top-frame and OpenBase-style cross-origin iframe refs", () => {
  assert.deepEqual(parseFrameRef("@e12"), { frameId: null, localId: "e12", fullId: "e12" });
  assert.deepEqual(parseFrameRef("f3e7"), { frameId: 3, localId: "e7", fullId: "f3e7" });
  assert.deepEqual(parseFrameRef("@f12e4"), { frameId: 12, localId: "e4", fullId: "f12e4" });
});

test("formatBrowserSnapshot renders cross-origin frames, frame refs, and page verdicts", () => {
  const text = formatBrowserSnapshot({
    url: "https://shop.example.com/item",
    title: "Item page",
    viewport: { width: 1280, height: 800 },
    verdict: { kind: "ok", reason: "" },
    frames: [{ frameId: 2, origin: "https://comments.example.org", url: "https://comments.example.org/embed", elementCount: 1 }],
    elements: [
      { id: "e1", tag: "button", role: "button", label: "Buy" },
      { id: "f2e1", ref: "@f2e1", tag: "button", role: "button", label: "Post comment", frameId: 2, frameOrigin: "https://comments.example.org" },
    ],
    text: "Product description",
  });
  assert.match(text, /Cross-origin frames \(1\): f2:https:\/\/comments\.example\.org/);
  assert.match(text, /\[@f2e1\].*frame="https:\/\/comments\.example\.org"/);
  assert.doesNotMatch(text, /^Verdict:/m);

  const errText = formatBrowserSnapshot({
    url: "https://coursera.org/learn/removed-course",
    title: "404 Not Found",
    verdict: { kind: "error_page", statusCode: 404, reason: "Error or removed page detected (HTTP 404)." },
    elements: [],
    text: "This course is no longer available.",
  });
  assert.match(errText, /Verdict: error_page/);
});

test("classifyPageVerdict classifies bot_check, 2fa, sign_in, rate_limited, error_page, canvas_only, and ok", () => {
  const bot = classifyPageVerdict({
    url: "https://www.amazon.com/errors/validateCaptcha",
    title: "Robot Check",
    handoff: { required: true, kind: "captcha", reason: "CAPTCHA challenge detected" },
    elements: [],
    text: "Enter the characters you see below",
  });
  assert.equal(bot.kind, "bot_check");
  assert.equal(bot.humanRequired, true);

  const twoFa = classifyPageVerdict({
    url: "https://accounts.example.com/2fa",
    title: "Verify",
    handoff: { required: true, kind: "2fa", reason: "2FA detected" },
    elements: [],
    text: "Enter the 6-digit code",
  });
  assert.equal(twoFa.kind, "2fa");
  assert.equal(twoFa.humanRequired, true);

  const signIn = classifyPageVerdict({
    url: "https://app.example.com/login",
    title: "Sign in",
    elements: [
      { id: "e1", tag: "input", type: "email", label: "Email" },
      { id: "e2", tag: "input", type: "password", label: "Password" },
    ],
    text: "Sign in to continue",
  });
  assert.equal(signIn.kind, "sign_in");
  assert.equal(signIn.humanRequired, true);

  const rate = classifyPageVerdict({
    url: "https://api.example.com/search",
    title: "429 Too Many Requests",
    elements: [],
    text: "429 Too Many Requests. Please retry in 15 seconds.",
  });
  assert.equal(rate.kind, "rate_limited");
  assert.equal(rate.retryAfterSec, 15);
  assert.equal(rate.humanRequired, false);

  const notFound = classifyPageVerdict({
    url: "https://www.coursera.org/learn/old",
    title: "Page Not Found",
    elements: [],
    text: "404 — This course is no longer available.",
  });
  assert.equal(notFound.kind, "error_page");
  assert.equal(notFound.statusCode, 404);

  const coursera404 = classifyPageVerdict({
    url: "https://www.coursera.org/learn/removed",
    title: "Coursera",
    elements: [{ id: "e1", tag: "a", label: "Explore" }],
    text: "We were not able to find the page you're looking for. Try browsing our course catalog.",
  });
  assert.equal(coursera404.kind, "error_page");

  const accessBlocked = classifyPageVerdict({
    url: "https://www.allrecipes.com/",
    title: "",
    elements: [{ id: "e1", tag: "a", label: "support" }],
    text: "If you are a reader experiencing an access issue, please contact support@people.inc.",
  });
  assert.equal(accessBlocked.kind, "bot_check");
  assert.equal(accessBlocked.humanRequired, true);

  const amazonWall = classifyPageVerdict({
    url: "https://www.amazon.com/errors/validateCaptcha",
    title: "Amazon.com",
    elements: [{ id: "e1", tag: "button", label: "Continue shopping" }],
    text: "Click the button below to continue shopping. Sorry, we just need to make sure you're not a robot.",
  });
  assert.equal(amazonWall.kind, "bot_check");
  assert.equal(amazonWall.humanRequired, true);

  const canvas = classifyPageVerdict({
    url: "https://excalidraw.com/",
    title: "Excalidraw",
    elements: [],
    text: "",
  });
  assert.equal(canvas.kind, "canvas_only");

  const ok = classifyPageVerdict({
    url: "https://example.com/",
    title: "Example",
    elements: [{ id: "e1", tag: "a", label: "More information" }],
    text: "Example domain body text.",
  });
  assert.equal(ok.kind, "ok");
});

test("findClosestElements ranks best matching visible controls for single-step recovery", () => {
  const elements = [
    { id: "e1", role: "link", label: "Home" },
    { id: "e2", role: "button", label: "Apply Filters" },
    { id: "e3", role: "button", label: "Apply Coupon Code" },
    { id: "e4", role: "textbox", label: "Search hotels" },
  ];
  const hits = findClosestElements(elements, "apply filter", 3);
  assert.equal(hits[0].ref, "@e2");
  assert.equal(hits[1].ref, "@e3");
  assert.equal(hits.length, 3);
});

test("SiteAtlas stores structure-only affordances, rejects secrets/PII, decays on miss, and reads domain skills", () => {
  const dir = mkdtempSync(join(tmpdir(), "agate-atlas-"));
  const filePath = join(dir, "site-atlas.json");
  const skillsDir = join(dir, "domain-skills");
  let now = 1_700_000_000_000;
  try {
    const atlas = new SiteAtlas({ filePath, skillsDir, nowFn: () => now });

    // Strict PII & secret rejection
    assert.equal(isSafeStructureValue('input[name="q"]'), true);
    assert.equal(isSafeStructureValue("user@example.com"), false);
    assert.equal(isSafeStructureValue("sk-1234567890abcdef1234567890"), false);
    assert.equal(isSafeStructureValue("eyJhbGciOiJIUzI1NiJ9.payload"), false);
    assert.equal(atlas.recordAffordance("https://shop.example.com/p", "search", "user@example.com"), null);

    // Structural locator builder ignores text/values & password inputs
    assert.equal(buildStructuralLocator({ tag: "input", name: "q", type: "search", value: "secret" }), 'input[name="q"]');
    assert.equal(buildStructuralLocator({ tag: "input", type: "password" }), null);

    // Observe page learns searchbox + rate limit pacing
    atlas.observePage({
      url: "https://shop.example.com/search",
      elements: [{ tag: "input", type: "search", name: "q", label: "Search products" }],
      verdict: { kind: "ok" },
    });
    atlas.observePage({
      url: "https://shop.example.com/search",
      elements: [],
      verdict: { kind: "rate_limited", retryAfterSec: 5 },
    });

    // Domain skill file support
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(join(skillsDir, "shop.example.com.md"), "Use ?sort=price_asc for cheapest items.", "utf8");

    const lines = atlas.formatPromptLines("https://shop.example.com/item/42");
    assert.ok(lines.some((l) => l.includes('input[name="q"]')));
    assert.ok(lines.some((l) => l.includes("HTTP 429")));
    assert.ok(lines.some((l) => l.includes("sort=price_asc")));

    // Confidence decay & automatic prune below 0.2
    const after1 = atlas.recordMiss("https://shop.example.com", "search");
    assert.equal(after1.confidence, 0.25);
    const after2 = atlas.recordMiss("https://shop.example.com", "search");
    assert.equal(after2, null);

    // Persistence across reload
    const reloaded = new SiteAtlas({ filePath, skillsDir, nowFn: () => now });
    assert.ok(reloaded.getOrigin("https://shop.example.com")?.limit?.retryAfterSec === 5);

    // Expiry after 8 days clears 7d rate limit
    now += 8 * 24 * 60 * 60 * 1000;
    assert.equal(reloaded.getOrigin("https://shop.example.com"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DexterMotorClient speaks JSON-RPC 2.0 MCP over stdio, handles act/user_takeover/close cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agate-dexter-"));
  const fakeScript = join(dir, "fake-dexter-mcp.mjs");
  writeFileSync(
    fakeScript,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "fake-dexter" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "act" }, { name: "close" }] } }) + "\\n");
  } else if (msg.method === "tools/call") {
    if (msg.params?.name === "act") {
      const instr = String(msg.params?.arguments?.instruction || "");
      if (instr.includes("TAKEOVER")) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "Stopped: user took over mouse" }], isError: false } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "Completed: " + instr }], isError: false } }) + "\\n");
      }
    } else if (msg.params?.name === "close") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "closed" }] } }) + "\\n");
    }
  }
});
`,
    "utf8",
  );

  const client = new DexterMotorClient({
    command: process.execPath,
    args: [fakeScript],
    idleMs: 0,
  });
  try {
    const res = await client.act({ instruction: "drag slider to 75%", region: { x: 10, y: 20, w: 400, h: 300 } });
    assert.equal(res.ok, true);
    assert.equal(res.verdict, "confirmed");
    assert.equal(res.model, "Dexter-1-0.8B");
    assert.match(res.summary, /drag slider to 75%/);

    const takeover = await client.act({ instruction: "TAKEOVER test" });
    assert.equal(takeover.ok, false);
    assert.equal(takeover.verdict, "user_takeover");
    assert.equal(takeover.code, "USER_TAKEOVER");
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detectDexterInstallation detects DEXTER_HOME launcher and running server honestly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agate-dex-det-"));
  const exe = join(dir, "dexter.exe");
  writeFileSync(exe, "stub", "utf8");
  try {
    const found = await detectDexterInstallation({
      env: { DEXTER_HOME: dir },
      probeFn: async (_host, port) => port === 8766,
    });
    assert.equal(found.available, true);
    assert.equal(found.mode, "mcp-local");
    assert.equal(found.command, exe);
    assert.equal(found.serverReachable, true);
    assert.equal(found.serverUrl, "ws://127.0.0.1:8766/ws");

    const missing = await detectDexterInstallation({
      env: {},
      existsFn: () => false,
      probeFn: async () => false,
    });
    assert.equal(missing.available, false);
    assert.equal(missing.mode, "unavailable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP bridge exposes /health dexter status, /motor/status, /motor/act, /atlas, and enriches /decide with verdicts + atlas", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agate-bridge-upg-"));
  const atlas = new SiteAtlas({ filePath: join(dir, "atlas.json"), skillsDir: join(dir, "skills") });
  let capturedPromptObs = null;
  const fakeBrain = {
    isReady: true,
    sessionId: "s-1",
    async start() {},
    async decide({ observation }) {
      capturedPromptObs = observation;
      return { thought: "check", done: true, summary: "Done." };
    },
    async close() {},
  };
  const fakeDexter = {
    isRunning: true,
    async act({ instruction }) {
      return { ok: true, verdict: "confirmed", model: "Dexter-1-0.8B", summary: `Moved mouse: ${instruction}` };
    },
    async close() {},
  };
  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    brainFactory: () => fakeBrain,
    providersFactory: async () => [{ id: "opencode", installed: true, models: [{ id: "mock" }], defaultModel: "mock" }],
    siteAtlas: atlas,
    dexterClient: fakeDexter,
    dexterDetector: async () => ({ available: true, mode: "mcp-local", command: "dexter.exe", serverReachable: true, serverUrl: "ws://127.0.0.1:8766/ws" }),
  });
  try {
    const health = await (await fetch(`${bridge.url}/health`)).json();
    assert.equal(health.dexter.available, true);
    assert.equal(health.dexter.mode, "mcp-local");

    const motorAct = await (
      await fetch(`${bridge.url}/motor/act`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ instruction: "drag volume slider to 75%" }),
      })
    ).json();
    assert.equal(motorAct.ok, true);
    assert.match(motorAct.summary, /drag volume slider to 75%/);

    // /decide classifies 404 verdict + learns search affordance in Site Atlas
    const dec = await (
      await fetch(`${bridge.url}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "Read item details",
          step: 1,
          reflex: false,
          observation: {
            url: "https://store.example.com/search",
            title: "Store Search",
            elements: [{ id: "e1", tag: "input", type: "search", name: "q", label: "Search store" }],
            text: "Welcome to Store",
          },
        }),
      })
    ).json();
    assert.equal(dec.ok, true);
    assert.ok(Array.isArray(capturedPromptObs?.atlasLines));
    assert.ok(capturedPromptObs.atlasLines.some((l) => l.includes('input[name="q"]')));

    const atlasRes = await (await fetch(`${bridge.url}/atlas`)).json();
    assert.equal(atlasRes.ok, true);
    assert.equal(atlasRes.origins.length, 1);

    const cleared = await (await fetch(`${bridge.url}/atlas`, { method: "DELETE" })).json();
    assert.equal(cleared.deleted, 1);
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP server keeps 19 tools under 8000 chars and routes drag, hover, grid screenshot, and forHuman handoff", async () => {
  assert.equal(AGATE_MCP_TOOLS.length, 19);
  assert.ok(JSON.stringify(AGATE_MCP_TOOLS).length < 8000);

  const calls = [];
  let obsCount = 0;
  const relayCaller = async (command, args) => {
    calls.push({ command, args });
    if (command === "page.dragAt") return { ok: true, verdict: "confirmed", from: { x: args.x1, y: args.y1 }, to: { x: args.x2, y: args.y2 } };
    if (command === "page.hoverAt") return { ok: true, verdict: "confirmed", x: args.x, y: args.y };
    if (command === "page.screenshot") return { ok: true, tabId: 3, mimeType: "image/jpeg", data: Buffer.from("img").toString("base64"), grid: Boolean(args.grid) };
    if (command === "tabs.switch") return { ok: true, tabId: args.tabId };
    if (command === "page.observe") {
      obsCount += 1;
      if (obsCount === 1) {
        return {
          ok: true,
          tabId: 3,
          observation: {
            url: "https://example.com/check",
            title: "Verify human",
            handoff: { required: true, kind: "captcha", reason: "CAPTCHA detected" },
            elements: [],
            text: "Please verify you are human",
          },
        };
      }
      return {
        ok: true,
        tabId: 3,
        observation: {
          url: "https://example.com/results",
          title: "Results",
          elements: [{ id: "e1", tag: "button", label: "Continue" }],
          text: "Results loaded cleanly.",
        },
      };
    }
    throw new Error(`unexpected ${command}`);
  };

  const mcp = createAgateMcpHandler({ relayCaller });
  try {
    const drag = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "browser_click_at", arguments: { x: 100, y: 200, toX: 300, toY: 200 } },
    });
    assert.match(drag.result.content[0].text, /"x":300/);

    const hover = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "browser_click_at", arguments: { x: 150, y: 250, action: "hover" } },
    });
    assert.match(hover.result.content[0].text, /"x":150/);

    const shot = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "browser_screenshot", arguments: { grid: true } },
    });
    assert.equal(calls.find((c) => c.command === "page.screenshot").args.grid, true);
    assert.ok(shot.result.content.some((c) => c.type === "image"));

    const handoff = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "browser_wait", arguments: { forHuman: true, show: false, timeoutMs: 5000 } },
    });
    assert.match(handoff.result.content[0].text, /"handoffCleared":true/);
    assert.match(handoff.result.content[0].text, /@e1/);
  } finally {
    mcp.close();
  }
});

test("extension scripts parse cleanly with node --check", () => {
  for (const file of ["extension/background.js", "extension/content.js", "extension/sidepanel.js"]) {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  }
  const bg = readFileSync("extension/background.js", "utf8");
  assert.match(bg, /observeCrossOriginFrames/);
  assert.match(bg, /parkMinimizedAgentWindow/);
  assert.match(bg, /annotateScreenshotWithGrid/);
  assert.match(bg, /TAKE_CONTROL/);
});

test("live headless Chromium CDP: OOPIF cross-origin iframe observe + click, and focus-emulation scroll", async (t) => {
  const chromePath = resolveChromePath();
  if (!chromePath) {
    t.skip("No local Chrome/Edge binary found for live CDP test");
    return;
  }

  // Two distinct local origins (127.0.0.1 vs localhost) so Chromium spawns a real cross-origin OOPIF!
  const childServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <h2>Embedded Cross-Origin Widget</h2>
      <button id="embedBtn" onclick="document.getElementById('status').textContent='EMBED_CLICKED'">Approve Embed</button>
      <div id="status">waiting</div>
    </body></html>`);
  });
  await new Promise((r) => childServer.listen(0, "127.0.0.1", r));
  const childPort = childServer.address().port;

  const parentServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="height:2400px">
      <h1>Host Page</h1>
      <button id="hostBtn">Host Action</button>
      <iframe id="xframe" src="http://localhost:${childPort}/" style="width:420px;height:220px;border:1px solid #999"></iframe>
    </body></html>`);
  });
  await new Promise((r) => parentServer.listen(0, "127.0.0.1", r));
  const parentPort = parentServer.address().port;

  const browser = await launchChrome({ headless: true });
  let driver = null;
  try {
    driver = await CdpDriver.connect(browser.wsUrl);
    await driver.open(`http://127.0.0.1:${parentPort}/`, { waitUntil: "load" });
    await new Promise((r) => setTimeout(r, 400));

    const obs = await driver.observe({ includeOopif: true });
    assert.ok(obs.elements.some((e) => e.label === "Host Action" || e.text === "Host Action"));

    // Verify cross-origin iframe controls were discovered with f<N>e<M> refs!
    const embedBtn = obs.elements.find((e) => /^f\d+e\d+$/.test(e.id) && /Approve Embed/i.test(e.text || e.label || ""));
    assert.ok(embedBtn, `Expected cross-origin iframe button in observation, got elements: ${JSON.stringify(obs.elements.map((e) => ({ id: e.id, text: e.text })))}`);
    assert.ok(obs.frames?.length >= 1, "Expected obs.frames to list the cross-origin iframe");

    // Click the cross-origin button by its f<N>e<M> ref!
    const clickRes = await driver.click(embedBtn.id);
    assert.equal(clickRes.ok, true);
    await new Promise((r) => setTimeout(r, 150));

    const obsAfter = await driver.observe({ includeOopif: true });
    assert.match(obsAfter.text, /EMBED_CLICKED/, "Expected click inside cross-origin OOPIF to update child frame DOM");

    // Verify scroll works cleanly
    const scrolled = await driver.scroll(0, 500);
    assert.equal(scrolled.ok, true);
    assert.ok(scrolled.y > 0, `Expected page to scroll down, got y=${scrolled.y}`);
  } finally {
    try { await driver?.cdp?.close?.(); } catch {}
    await browser.close();
    childServer.closeAllConnections?.();
    parentServer.closeAllConnections?.();
    childServer.close();
    parentServer.close();
  }
});

test("optional model CLI/installer cleanly separates Dexter-1 0.8B from core Agate in models.json", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "agate-model-opt-"));
  const origAgateHome = process.env.AGATE_HOME;
  process.env.AGATE_HOME = join(fakeHome, ".agate");
  try {
    const before = await listOptionalModels({ env: {}, homeDir: fakeHome, existsFn: () => false, probeFn: async () => false });
    assert.equal(before.length, 1);
    assert.equal(before[0].id, "dexter");
    assert.equal(before[0].role, "local-visual-motor");
    assert.equal(before[0].installed, false);

    // Missing prerequisite reports a clean error without touching disk
    const missRes = await installDexterModel({
      homeDir: fakeHome,
      platform: "win32",
      runImpl: (cmd, args) => (args[0] === "uv" ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "ok", stderr: "" }),
      log: () => {},
    });
    assert.equal(missRes.ok, false);
    assert.equal(missRes.code, "MISSING_PREREQUISITE");

    // Mock successful Windows opt-in install writes ~/.agate/models.json separately
    const calls = [];
    const okRes = await installDexterModel({
      homeDir: fakeHome,
      platform: "win32",
      cpu: true,
      skipModel: true,
      runImpl: (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "git" && args[0] === "clone") {
          const target = args[2];
          mkdirSync(join(target, ".git"), { recursive: true });
          writeFileSync(join(target, "dexter.exe"), "stub", "utf8");
        }
        return { code: 0, stdout: "ok", stderr: "" };
      },
      log: () => {},
    });
    assert.equal(okRes.ok, true);
    const psCall = calls.find((c) => c.cmd === "powershell.exe");
    assert.ok(psCall, "Expected powershell.exe install.ps1 call");
    assert.ok(psCall.args.includes("-TorchIndex"));
    assert.ok(psCall.args.includes("https://download.pytorch.org/whl/cpu"));
    assert.ok(psCall.args.includes("-SkipModel"));

    const manifest = readModelsManifest(fakeHome);
    assert.equal(manifest.models.dexter.role, "local-visual-motor");

    const detected = await detectDexterInstallation({ env: {}, homeDir: fakeHome, probeFn: async () => false });
    assert.equal(detected.available, true);
    assert.equal(detected.role, "local-visual-motor");

    // Clean uninstall removes the model dir and manifest entry
    const un = uninstallDexterModel({ homeDir: fakeHome, platform: "win32", log: () => {} });
    assert.equal(un.ok, true);
    assert.equal(un.removedDir, true);
    assert.equal(readModelsManifest(fakeHome).models.dexter, undefined);

    // SKILL.md properly distinguishes the optional GPU visual-motor model from core DOM/UIA tools
    const skillText = readFileSync("skill/SKILL.md", "utf8");
    assert.match(skillText, /Optional Local Visual-Motor Model/);
    assert.match(skillText, /agate model add dexter/);
  } finally {
    if (origAgateHome === undefined) delete process.env.AGATE_HOME;
    else process.env.AGATE_HOME = origAgateHome;
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("OpenCode upgrades: row/dialog context, ARIA flags, dialog pruning priority, and textGone/hidden wait", async () => {
  // 1. formatBrowserSnapshot renders OpenCode ARIA flags + enclosing row/dialog context
  const snap = formatBrowserSnapshot({
    url: "https://booking.example.com/results",
    title: "Hotels",
    elements: [
      { id: "e1", tag: "button", role: "button", label: "Select", context: "Hotel Alpha", expanded: false },
      { id: "e2", tag: "button", role: "button", label: "Select", context: "Hotel Beta", selected: true },
      { id: "e3", tag: "input", role: "textbox", label: "Email", invalid: true, required: true, inDialog: true },
    ],
    text: "Results",
  });
  assert.match(snap, /\[@e1\].*expanded=false.*in "Hotel Alpha"/);
  assert.match(snap, /\[@e2\].*selected.*in "Hotel Beta"/);
  assert.match(snap, /\[@e3\].*invalid required/);

  // 2. pruneObservationForTask preserves open dialog controls (OpenCode rank 1) even on crowded pages
  const crowded = Array.from({ length: 100 }, (_, i) => ({
    id: `e${i + 1}`,
    tag: "a",
    role: "link",
    label: `Nav link ${i + 1}`,
    rect: { x: 0, y: 10, width: 80, height: 20 },
  }));
  crowded.push({
    id: "e101",
    tag: "button",
    role: "button",
    label: "Confirm modal",
    inDialog: true,
    rect: { x: 300, y: 600, width: 120, height: 36 },
  });
  const pruned = pruneObservationForTask({ url: "https://example.com", elements: crowded, text: "" }, "finish action", 20);
  assert.ok(pruned.elements.some((e) => e.id === "e101"), "Dialog control must survive pruning");

  // 3. MCP browser_wait forwards textGone & hidden cleanly
  const seen = [];
  const mcp = createAgateMcpHandler({
    relayCaller: async (cmd, args) => {
      seen.push({ cmd, args });
      return { ok: true, matched: true, waitedMs: 120, tabId: 4 };
    },
  });
  try {
    const res = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "browser_wait", arguments: { textGone: "Loading...", selector: ".spinner", hidden: true } },
    });
    assert.match(res.result.content[0].text, /"matched":true/);
    assert.equal(seen[0].args.textGone, "Loading...");
    assert.equal(seen[0].args.hidden, true);
  } finally {
    mcp.close();
  }
});

test("live headless Chromium CDP: stable monotonic refs survive DOM insertion + row context disambiguation", async (t) => {
  const chromePath = resolveChromePath();
  if (!chromePath) {
    t.skip("No local Chrome/Edge binary found");
    return;
  }
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <div id="top"></div>
      <table>
        <tr><td>Hotel Alpha</td><td><button id="b1">Select</button></td></tr>
        <tr><td>Hotel Beta</td><td><button id="b2">Select</button></td></tr>
      </table>
      <button id="insertBtn" onclick="const b=document.createElement('button');b.textContent='Banner Close';document.getElementById('top').appendChild(b);">Insert Banner</button>
    </body></html>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const browser = await launchChrome({ headless: true });
  let driver = null;
  try {
    driver = await CdpDriver.connect(browser.wsUrl);
    await driver.open(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load" });
    const obs1 = await driver.observe({ includeOopif: false });
    const alpha1 = obs1.elements.find((e) => e.context === "Hotel Alpha");
    const beta1 = obs1.elements.find((e) => e.context === "Hotel Beta");
    const insertBtn = obs1.elements.find((e) => /Insert Banner/.test(e.text || e.label || ""));
    assert.ok(alpha1 && beta1 && insertBtn, "Expected row-disambiguated buttons");

    // Insert a brand-new button ABOVE the table and re-observe
    await driver.click(insertBtn.id);
    const obs2 = await driver.observe({ includeOopif: false });
    const alpha2 = obs2.elements.find((e) => e.context === "Hotel Alpha");
    const beta2 = obs2.elements.find((e) => e.context === "Hotel Beta");
    const banner = obs2.elements.find((e) => /Banner Close/.test(e.text || e.label || ""));
    assert.ok(banner, "New banner button discovered");
    assert.equal(alpha2.id, alpha1.id, "Hotel Alpha Select ref must stay stable after DOM insertion");
    assert.equal(beta2.id, beta1.id, "Hotel Beta Select ref must stay stable after DOM insertion");
    assert.notEqual(banner.id, alpha1.id);
  } finally {
    try { driver?.cdp?.close?.(); } catch {}
    await browser.close();
    server.closeAllConnections?.();
    server.close();
  }
});

test("live headless Chromium CDP: smart secret masking and console/network diagnostics", async (t) => {
  const chromePath = resolveChromePath();
  if (!chromePath) {
    t.skip("No local Chrome/Edge binary found");
    return;
  }
  const server = http.createServer((req, res) => {
    if (req.url === "/api/fail") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "boom" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <input id="normal" type="text" name="city" value="Seattle" />
      <input id="cssMask" type="text" style="-webkit-text-security: disc" value="supersecret" />
      <input id="otp1" type="text" maxlength="1" value="7" />
      <input id="apiKey" type="text" name="apiKey" value="sk-live-123456" />
      <div>
        <input id="revealed" type="text" value="my-revealed-pass" />
        <button type="button" aria-label="Show password">Show</button>
      </div>
      <script>
        console.error("DIAG_CONSOLE_ERROR_42");
        fetch("/api/fail").catch(() => {});
        setTimeout(() => { throw new Error("DIAG_UNCAUGHT_BOOM"); }, 20);
      </script>
    </body></html>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const browser = await launchChrome({ headless: true });
  let driver = null;
  try {
    driver = await CdpDriver.connect(browser.wsUrl);
    await driver.open(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load" });
    await new Promise((r) => setTimeout(r, 150));

    const obs = await driver.observe({ includeOopif: false });
    const bySel = (id) => obs.elements.find((e) => e.selector === `#${id}`);
    assert.equal(bySel("normal").sensitive, false);
    assert.equal(bySel("normal").value, "Seattle");

    for (const id of ["cssMask", "otp1", "apiKey", "revealed"]) {
      const el = bySel(id);
      assert.ok(el, `Expected element #${id}`);
      assert.equal(el.sensitive, true, `#${id} must be flagged sensitive`);
      assert.equal(el.value, "••••", `#${id} value must be masked`);
    }

    const diag = driver.getDiagnostics({ failedOnly: true });
    assert.ok(diag.errors.some((e) => e.text.includes("DIAG_CONSOLE_ERROR_42")), "Should capture console.error");
    assert.ok(diag.errors.some((e) => e.text.includes("DIAG_UNCAUGHT_BOOM")), "Should capture uncaught exception");
    assert.ok(diag.failedRequests.some((r) => r.url.includes("/api/fail") && r.status === 500), "Should capture HTTP 500 request");
  } finally {
    try { driver?.cdp?.close?.(); } catch {}
    await browser.close();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Electron/OS worker & browser/MCP speed optimizations preserve all safety invariants", () => {
  const ps1 = readFileSync("src/os/win32-uia-worker.ps1", "utf8");
  assert.match(ps1, /\$statusBarNodes/, "StatusBar must be captured during bounded BFS");
  assert.match(ps1, /if \(\$null -eq \$sb -and -not \$isChromiumWin\)/, "Never run unbounded StatusBar Descendants scan on Chromium/Electron");
  assert.match(ps1, /if \(-not \$hasChildrenCached\)/, "Lazy GetUpdatedCache must avoid eager child IPC storms");
  assert.match(ps1, /GetForegroundWindow\(\) -eq \$h/, "Sync-WebTree must skip sleep when Electron window is already foreground");
  assert.match(ps1, /fromCache = \$true/, "Resolve-TargetRef must check cached snapshot refs before full UIA walk");

  const cdp = readFileSync("src/browser/cdp-driver.js", "utf8");
  assert.match(cdp, /pendingAttrs\.push/, "CdpDriver observe must defer setAttribute writes to prevent layout thrashing");

  const mcpSrc = readFileSync("src/mcp/server.js", "utf8");
  assert.match(mcpSrc, /resolveDirectOrObserve/, "MCP CDP handlers must skip pre-action observe when elementId is already known");
  assert.match(mcpSrc, /fastPostState/, "MCP click/type must use lightweight postState instead of full second observe");
  assert.match(mcpSrc, /\/motor\/predict/, "Browser MCP instruction mode must use strictly browser-tab /motor/predict");
  assert.match(mcpSrc, /executeBrowserVisualAct/, "Browser MCP CDP click_at must route instruction through executeBrowserVisualAct");

  const cuSrc = readFileSync("src/os/computer-use.js", "utf8");
  assert.match(cuSrc, /name:\s*"os\.visualAct"/, "Computer-Use must expose os.visualAct for Dexter-1 0.8B");
  const pdSrc = readFileSync("src/os/panel-desktop.js", "utf8");
  assert.match(pdSrc, /desktop\.visualAct/, "Panel desktop agent must support desktop.visualAct");
  const baseSrc = readFileSync("src/adapters/base.js", "utf8");
  assert.match(baseSrc, /page\.visualAct/, "Agent Browser BaseAdapter must expose page.visualAct");

  const pyWorker = readFileSync("src/motor/dexter-image-worker.py", "utf8");
  assert.match(pyWorker, /def detect_best_device/, "Dexter worker must auto-detect CUDA/MPS/CPU");
  assert.match(pyWorker, /_load_direct_runner_on\("cpu"\)/, "Dexter worker must auto-fall back to CPU if GPU load/inference fails");
  assert.match(pyWorker, /fallbackFrom/, "Dexter worker must honestly report fallbackFrom when CPU fallback triggers");
  assert.match(mcpSrc, /dexterFirst:\s*true/, "Browser MCP must prioritize Dexter-1 first when installed with automatic DOM fallback");
  assert.match(cuSrc, /dexterFirst:\s*true/, "Computer-Use os.clickRef must prioritize Dexter-1 first when installed with automatic UIA fallback");
});

test("downloadHfModelFast supports custom HF_ENDPOINT mirrors and falls back cleanly when a proxy rejects Range requests", async () => {
  const tmpHf = mkdtempSync(join(tmpdir(), "agate-hf-proxy-"));
  const payload = Buffer.alloc(21 * 1024 * 1024, 0x41); // 21 MB triggers multi-range path
  const seenUrls = [];
  let rangeCalls = 0;
  let fullCalls = 0;

  const mockFetch = async (url, opts = {}) => {
    seenUrls.push(String(url));
    if (String(url).includes("/api/models/")) {
      if (String(url).includes("/tree/main")) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ type: "file", path: "model.bin", size: payload.length, oid: "blob123" }],
        };
      }
      return { ok: true, status: 200, json: async () => ({ sha: "deadbeef1234" }) };
    }
    if (opts?.headers?.Range) {
      rangeCalls += 1;
      // Simulate corporate proxy stripping Range and returning 200 OK instead of 206
      return { ok: true, status: 200, body: { cancel: async () => {} }, arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) };
    }
    fullCalls += 1;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
    };
  };

  try {
    const res = await downloadHfModelFast({
      repo: "Org/TestModel",
      hfHome: tmpHf,
      endpoint: "https://hf-mirror.example.com",
      concurrency: 4,
      chunkBytes: 8 * 1024 * 1024,
      fetchImpl: mockFetch,
      log: () => {},
    });
    assert.equal(res.ok, true);
    assert.ok(seenUrls.every((u) => u.startsWith("https://hf-mirror.example.com/")), "Must honor custom HF_ENDPOINT mirror");
    assert.ok(rangeCalls >= 1, "Should attempt Range download first");
    assert.equal(fullCalls, 1, "Should fall back cleanly to single-stream GET when proxy returns 200 for Range");
    const saved = readFileSync(join(res.snapDir, "model.bin"));
    assert.equal(saved.length, payload.length);
  } finally {
    rmSync(tmpHf, { recursive: true, force: true });
  }
});

test("Dexter direct in-process runner, 1024x768 + TF32, multi-core CPU, shared daemon, and compiled C# UIA walker invariants", () => {
  const pyWorker = readFileSync("src/motor/dexter-image-worker.py", "utf8");
  assert.match(pyWorker, /class _CrossProcessLock/, "Worker must coordinate multi-process GPU startup with a file lock");
  assert.match(pyWorker, /def _load_direct_runner_on/, "Worker must run ModelRunner directly in-process (zero WebSocket/JPEG overhead)");
  assert.match(pyWorker, /allow_tf32\s*=\s*True/, "Worker must enable TF32 on CUDA GPUs");
  assert.match(pyWorker, /torch\.set_num_threads/, "Worker must enable multi-core PyTorch threads on CPU-only machines");
  assert.match(pyWorker, /VISION_W\s*=\s*int\(os\.environ\.get\("DEXTER_VISION_WIDTH"\)\s*or\s*1024\)/, "Worker must default to native 1024x768 Dexter vision grid");
  assert.match(pyWorker, /def _start_shared_http_server/, "Worker must expose shared loopback HTTP daemon so multiple Agate processes share one VRAM copy");
  assert.match(pyWorker, /DRAG_SETTLE_PASSES/, "Worker must detect drag-settle arrival on static pre-action screenshots");

  const ps1 = readFileSync("src/os/win32-uia-worker.ps1", "utf8");
  assert.match(ps1, /public static class UniversalUiaWalker/, "Windows OS worker must include compiled C# UniversalUiaWalker");
  assert.match(ps1, /public static bool PostClickChromium/, "Windows OS worker must bypass Chromium/Electron 2025ms UIA Invoke stall via background PostClickChromium");
  assert.match(ps1, /public static class UniversalFastJson/, "Windows OS worker must include compiled C# UniversalFastJson serializer");
  assert.match(ps1, /\[UniversalUiaWalker\]::Walk\(/, "Take-UiaSnapshot must invoke compiled C# UniversalUiaWalker with PS fallback");

  const dexJs = readFileSync("src/motor/dexter.js", "utf8");
  assert.match(dexJs, /export function isSharedDexterWarm/, "dexter.js must expose isSharedDexterWarm()");
  assert.match(dexJs, /export function warmSharedDexterImageMotor/, "dexter.js must expose background warmSharedDexterImageMotor()");
  assert.match(dexJs, /sharedImageMotorPromise/, "getSharedDexterImageMotor must deduplicate concurrent callers");

  const bridgeSrc = readFileSync("src/daemon/acp-bridge.js", "utf8");
  assert.match(bridgeSrc, /body\.onlyIfWarm && !dexterImageMotor\.isWarm/, "/motor/predict must support zero-stall onlyIfWarm mode");
  assert.match(bridgeSrc, /DEXTER_WARMING/, "/motor/predict must return DEXTER_WARMING while pre-warming in background");

  const mcpSrc = readFileSync("src/mcp/server.js", "utf8");
  assert.match(mcpSrc, /isSharedDexterWarm\(\)/, "CDP browser_click must avoid cold stall when Dexter is still warming");
  assert.match(mcpSrc, /onlyIfWarm:/, "Relay browser_click must pass onlyIfWarm to avoid 35s cold stall");

  const cuSrc = readFileSync("src/os/computer-use.js", "utf8");
  assert.match(cuSrc, /isSharedDexterWarm\(\)/, "OS os.clickRef must avoid cold stall when Dexter is still warming");
});
