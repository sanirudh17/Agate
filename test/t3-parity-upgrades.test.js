import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  checkHardDenyBrowserUrl,
  checkHardDenyDesktopTarget,
  evaluateSurfacePolicy,
} from "../src/core/security.js";
import {
  filterCompactDiagnostics,
  formatBrowserSnapshot,
  stripSnapshotNoise,
} from "../src/browser/snapshot.js";
import {
  AGATE_MCP_TOOLS,
  createAgateMcpHandler,
  formatSnapshotText,
  normalizeBrowserName,
} from "../src/mcp/server.js";
import { CdpDriver, launchChrome, resolveChromePath } from "../src/browser/cdp-driver.js";
import { createComputerUseTools } from "../src/os/computer-use.js";

test("token diet: stripSnapshotNoise, compact diagnostics, deduplicated Page text, and MCP schema budget", () => {
  assert.equal(AGATE_MCP_TOOLS.length, 19);
  const schemaChars = JSON.stringify(AGATE_MCP_TOOLS).length;
  assert.ok(schemaChars < 8000, `MCP tool schema must stay <8000 chars (got ${schemaChars})`);

  assert.equal(stripSnapshotNoise("  Submit [cursor=pointer]\u200B  now  "), "Submit now");

  const diag = filterCompactDiagnostics({
    consoleEntries: [
      { level: "log", text: "boot ok" },
      { level: "info", text: "hydrated" },
      { level: "warning", text: "deprecated API" },
      { level: "error", text: "TypeError: boom" },
    ],
    networkEntries: [
      { status: 200, method: "GET", url: "https://example.com/app.js" },
      { status: 304, method: "GET", url: "https://example.com/style.css" },
      { status: 500, method: "POST", url: "https://example.com/api/save" },
      { failed: true, method: "GET", url: "https://example.com/api/me", errorText: "ERR_CONNECTION_REFUSED" },
    ],
  });
  assert.equal(diag.consoleErrors.length, 2);
  assert.equal(diag.failedNetwork.length, 2);

  // Interactive-heavy page omits duplicate Page text in default compact snapshot
  const els = Array.from({ length: 24 }, (_, i) => ({
    id: `e${i + 1}`,
    tag: "a",
    role: "link",
    label: `Article item #${i + 1} [cursor=pointer]`,
  }));
  const duplicateBody = els.map((e) => e.label).join(" ");
  const compactSnap = formatSnapshotText(
    7,
    {
      title: "News Feed [cursor=pointer]",
      url: "https://news.example.com/",
      elements: els,
      text: duplicateBody,
      console: [{ level: "log", text: "noise" }, { level: "error", text: "Uncaught 500" }],
      network: [{ status: 200, url: "/ok" }, { status: 502, method: "POST", url: "/api/submit" }],
    },
    { generation: 3 },
  );
  assert.match(compactSnap, /Tab #7 \(gen=3\): News Feed/);
  assert.ok(!compactSnap.includes("[cursor=pointer]"), "noise must be stripped");
  assert.ok(!compactSnap.includes("Page text:"), "redundant Page text should be omitted on interactive-heavy pages");
  assert.match(compactSnap, /\[console:error\] Uncaught 500/);
  assert.match(compactSnap, /\[net:502\] POST \/api\/submit/);
  assert.ok(!compactSnap.includes("noise"), "info/log console entries must be filtered out");

  // Compact formatBrowserSnapshot strips noise and skips duplicate visible text
  const tree = formatBrowserSnapshot(
    {
      url: "https://shop.example.com",
      title: "Shop",
      elements: els.slice(0, 8).map((e) => ({ ...e, ref: `@${e.id}` })),
      text: duplicateBody,
    },
    { compact: true },
  );
  assert.ok(!tree.includes("[cursor=pointer]"));
  assert.ok(!tree.includes("Visible text:"));
});

test("SurfacePolicy hard-denies internal browser URLs and desktop password managers/UAC while allowing normal apps", () => {
  for (const blocked of [
    "chrome://settings",
    "edge://flags",
    "devtools://devtools/bundled/inspector.html",
    "chrome-extension://abcdef/popup.html",
    "brave://wallet",
    "view-source:https://example.com",
    "about:config",
  ]) {
    const res = checkHardDenyBrowserUrl(blocked);
    assert.equal(res?.code, "PROTECTED_SURFACE", `Expected ${blocked} to be blocked`);
    assert.equal(res?.forHuman, true);
  }
  assert.equal(checkHardDenyBrowserUrl("https://example.com"), null);
  assert.equal(checkHardDenyBrowserUrl("about:blank"), null);

  for (const app of ["1Password", "Bitwarden", "KeePassXC", "consent.exe", "CredentialUIBroker", "LockApp", "Windows Security"]) {
    const res = checkHardDenyDesktopTarget({ app });
    assert.equal(res?.code, "PROTECTED_SURFACE", `Expected desktop target ${app} to be blocked`);
  }
  for (const okApp of ["Notepad", "Calculator", "Settings", "Visual Studio Code", "File Explorer"]) {
    assert.equal(checkHardDenyDesktopTarget({ app: okApp }), null, `Expected ${okApp} to be allowed`);
  }
  assert.equal(evaluateSurfacePolicy({ surface: "browser", url: "chrome://extensions" }).allowed, false);
  assert.equal(evaluateSurfacePolicy({ surface: "desktop", app: "1Password" }).allowed, false);
  assert.equal(evaluateSurfacePolicy({ surface: "desktop", app: "Calculator" }).allowed, true);
});

test("MCP enforces SurfacePolicy, inline snapshot:true on click/batch, idempotent batchId replay, and Dia/Arc normalization", async () => {
  assert.equal(normalizeBrowserName("Dia Browser"), "dia");
  assert.equal(normalizeBrowserName("Arc"), "arc");

  let relayCalls = [];
  const handler = createAgateMcpHandler({
    cdpFallbackEnabled: false,
    relayCaller: async (cmd, args) => {
      relayCalls.push({ cmd, args });
      if (cmd === "page.click") return { ok: true, tabId: 4, clicked: args.target || args.elementId };
      if (cmd === "page.observe") {
        return {
          tabId: 4,
          observation: {
            title: "Dashboard",
            url: "https://app.example.com",
            elements: [{ id: "e1", tag: "button", role: "button", label: "Save" }],
            text: "Dashboard ready",
          },
        };
      }
      if (cmd === "page.batch") {
        if (args.steps.some((s) => s.args?.target === "Broken")) {
          return {
            ok: false,
            tabId: 4,
            completedSteps: 1,
            failedStep: 2,
            error: "Broken not found",
            code: "NOT_FOUND",
            results: [
              { step: 1, tool: "page.type", ok: true },
              { step: 2, tool: "page.click", ok: false, error: "Broken not found", code: "NOT_FOUND" },
            ],
          };
        }
        return {
          ok: true,
          tabId: 4,
          completedSteps: args.steps.length,
          results: args.steps.map((s, i) => ({ step: i + 1, tool: s.tool, ok: true, verdict: "confirmed" })),
        };
      }
      return { ok: true };
    },
  });

  // 1) Hard-deny internal browser URL never touches relay
  const blocked = await handler.handleRpc({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "browser_open", arguments: { url: "chrome://settings" } },
  });
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /PROTECTED_SURFACE/);
  assert.equal(relayCalls.length, 0);

  // 2) browser_click with snapshot:true returns inline snapshot + generation in one tool call
  const clickRes = await handler.handleRpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "browser_click", arguments: { elementId: "@e1", snapshot: true, tabId: 4 } },
  });
  const clickText = clickRes.result.content[0].text;
  assert.match(clickText, /"generation":/);
  assert.match(clickText, /Tab #4 \(gen=/);
  assert.match(clickText, /@e1 \[button\] Save/);

  // 3) browser_batch with batchId replays idempotently without re-invoking relay
  const beforeCount = relayCalls.length;
  const batchArgs = {
    batchId: "submit-form-42",
    tabId: 4,
    snapshot: true,
    steps: [
      { op: "fill", target: "Email", text: "ada@example.com" },
      { op: "click", target: "Save" },
    ],
  };
  const b1 = await handler.handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_batch", arguments: batchArgs } });
  const callsAfterFirst = relayCalls.length;
  assert.ok(callsAfterFirst > beforeCount);
  const b1Json = JSON.parse(b1.result.content[0].text.split("\n\n")[0]);
  assert.equal(b1Json.ok, true);
  assert.equal(b1Json.completedCount, 2);
  assert.equal(typeof b1Json.generation, "number");

  const b2 = await handler.handleRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browser_batch", arguments: batchArgs } });
  assert.equal(relayCalls.length, callsAfterFirst, "Duplicate batchId must NOT re-execute relay steps");
  const b2Json = JSON.parse(b2.result.content[0].text.split("\n\n")[0]);
  assert.equal(b2Json.replayedFromBatchId, true);

  // 4) Partial failure returns exact completedCount and 0-based failedIndex
  const bFail = await handler.handleRpc({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "browser_batch",
      arguments: {
        tabId: 4,
        steps: [
          { op: "fill", target: "Email", text: "ada@example.com" },
          { op: "click", target: "Broken" },
        ],
      },
    },
  });
  assert.equal(bFail.result.isError, true);
  const bFailJson = JSON.parse(bFail.result.content[0].text.split("\n\n")[0]);
  assert.equal(bFailJson.completedCount, 1);
  assert.equal(bFailJson.failedIndex, 1);

  // 5) Zero-double-observe on Relay browser_click({ snapshot: true }) + navigate/skipObserve in browser_batch
  let singleTripCalls = [];
  const fastHandler = createAgateMcpHandler({
    cdpFallbackEnabled: false,
    relayCaller: async (cmd, args) => {
      singleTripCalls.push({ cmd, args });
      if (cmd === "page.click") {
        return {
          ok: true,
          tabId: 9,
          observation: { title: "After Click", url: "https://app.example.com/done", elements: [{ id: "e1", tag: "button", role: "button", label: "Next" }] },
        };
      }
      if (cmd === "page.batch") {
        return { ok: true, tabId: 9, completedSteps: args.steps.length, results: args.steps.map((s, i) => ({ step: i + 1, tool: s.tool, ok: true })) };
      }
      if (cmd === "page.read") {
        return { tabId: 9, page: { title: "Read Done", url: "https://app.example.com/done", text: "Clean read body" } };
      }
      return { ok: true };
    },
  });
  const clickOneTrip = await fastHandler.handleRpc({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "browser_click", arguments: { elementId: "@e1", snapshot: true, tabId: 9 } },
  });
  assert.equal(singleTripCalls.length, 1, "browser_click({ snapshot: true }) must reuse inline observation without a second page.observe round-trip");
  assert.equal(singleTripCalls[0].args.snapshot, true);
  assert.match(clickOneTrip.result.content[0].text, /After Click/);

  singleTripCalls = [];
  await fastHandler.handleRpc({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "browser_batch",
      arguments: {
        tabId: 9,
        read: true,
        steps: [
          { op: "navigate", url: "https://app.example.com/next" },
          { op: "click", target: "Next" },
        ],
      },
    },
  });
  assert.equal(singleTripCalls[0].cmd, "page.batch");
  assert.equal(singleTripCalls[0].args.skipObserve, true);
  assert.equal(singleTripCalls[0].args.steps[0].tool, "page.navigate");

  // Verify extension background.js wires hard-deny URL guard + inline batch navigation + single-trip click snapshot
  const bgJs = await readFile(resolve("extension/background.js"), "utf8");
  assert.match(bgJs, /isProtectedBrowserUrl/);
  assert.match(bgJs, /String\(remaining\[0\]\?\.tool \|\| ""\) === "page\.navigate"/);
  assert.match(bgJs, /if \(args\.snapshot\) inlineObs = obsAfter;/);
});

test("OS computer-use enforces SurfacePolicy, idempotent batchId, generation counter, and worker protected-overlay guard", async () => {
  let workerCalls = 0;
  const mockWorker = {
    async call(op, payload) {
      workerCalls += 1;
      if (op === "batch") {
        return { ok: true, results: payload.steps.map((s) => ({ op: s.op, ok: true })) };
      }
      return { ok: true };
    },
    close() {},
  };

  const { tools } = createComputerUseTools({ platform: "win32", worker: mockWorker });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

  // Protected desktop apps fail closed BEFORE touching the worker
  await assert.rejects(() => byName["os.snapshot"].handler({ app: "1Password" }), /PROTECTED_SURFACE/);
  await assert.rejects(() => byName["os.launch"].handler({ app: "Bitwarden" }), /PROTECTED_SURFACE/);
  await assert.rejects(
    () => byName["os.batch"].handler({ steps: [{ op: "app", title: "KeePassXC" }, { op: "clickRef", ref: "@d1" }] }),
    /PROTECTED_SURFACE/,
  );
  assert.equal(workerCalls, 0);

  // Idempotent os.batch with batchId executes once and replays cached result
  const r1 = await byName["os.batch"].handler({
    batchId: "calc-add-1",
    steps: [
      { op: "app", title: "Calculator" },
      { op: "clickRef", ref: "Seven" },
    ],
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.completedCount, 2);
  assert.equal(r1.generation, 1);
  assert.equal(workerCalls, 1);

  const r2 = await byName["os.batch"].handler({
    batchId: "calc-add-1",
    steps: [
      { op: "app", title: "Calculator" },
      { op: "clickRef", ref: "Seven" },
    ],
  });
  assert.equal(r2.replayedFromBatchId, true);
  assert.equal(workerCalls, 1, "Duplicate os.batch batchId must not re-invoke worker");

  // Worker PowerShell script wires live protected foreground overlay check
  const ps = await readFile(resolve("src/os/win32-uia-worker.ps1"), "utf8");
  assert.match(ps, /function Test-ProtectedForegroundOverlay/);
  assert.match(ps, /code = "PROTECTED_SURFACE"/);
});

test("live CDP: open Shadow DOM piercing, sibling-insertion immunity + isolated-world backendNodeId recovery, and URL hard-deny", async (t) => {
  if (!resolveChromePath()) {
    t.skip("No local Chromium binary installed");
    return;
  }
  const chrome = await launchChrome({ headless: true });
  let driver = null;
  try {
    driver = await CdpDriver.connect(chrome.wsUrl);

    // 1) Hard-deny internal browser URL in CdpDriver
    await assert.rejects(() => driver.open("chrome://settings"), /PROTECTED_SURFACE/);

    // 2) Fixture with open Shadow DOM button + target button that gets shifted by dynamic sibling inserts
    const html = `<!doctype html><html><body>
      <div id="host"></div>
      <div id="btn-row">
        <button id="target-btn" onclick="window.__clicked=(window.__clicked||[]);window.__clicked.push('ORIGINAL')">Confirm Action</button>
      </div>
      <script>
        const host = document.getElementById('host');
        const sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML = '<button id="shadow-btn" onclick="window.__shadowClicked=true">Shadow Save</button>';
      </script>
    </body></html>`;
    await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);

    const obs = await driver.observe({ includeOopif: false });
    const shadowEl = obs.elements.find((e) => (e.text || e.label) === "Shadow Save");
    const targetEl = obs.elements.find((e) => (e.text || e.label) === "Confirm Action");
    assert.ok(shadowEl, "observe() must pierce open Shadow DOM and discover Shadow Save button");
    assert.ok(targetEl, "observe() must discover Confirm Action button");

    // Click inside open Shadow DOM
    await driver.domClick(shadowEl.ref);
    const shadowClicked = await driver.evaluate("Boolean(window.__shadowClicked)");
    assert.equal(shadowClicked, true, "Shadow DOM button click must fire");

    // 1) Automatic zero-setup recovery if page scripts wipe window.__agentEls (still keeps data-agent-id)
    await driver.evaluate(`window.__agentEls.clear();`);
    const autoRec = await driver.resolveElement(targetEl.ref);
    assert.equal(autoRec.recoveredByAttr, true, "Must auto-recover via deep data-agent-id without manual pinning");

    // 2) Pin targetEl to real CDP backendNodeId, then insert 3 decoy buttons with the SAME label BEFORE it,
    //    wipe window.__agentEls, AND remove data-agent-id to simulate maximum hostile DOM/script tampering!
    const backendNodeId = await driver.pinRefBackendNode(targetEl.ref);
    assert.ok(typeof backendNodeId === "number" && backendNodeId > 0, "pinRefBackendNode must return valid CDP backendNodeId");

    await driver.evaluate(`(() => {
      const row = document.getElementById('btn-row');
      const orig = document.getElementById('target-btn');
      orig.removeAttribute('data-agent-id');
      for (let i = 0; i < 3; i++) {
        const decoy = document.createElement('button');
        decoy.textContent = 'Confirm Action';
        decoy.onclick = () => { window.__clicked = (window.__clicked || []); window.__clicked.push('DECOY_' + i); };
        row.insertBefore(decoy, orig);
      }
      window.__agentEls.clear();
    })()`);

    // Resolve via isolated-world CDP backendNodeId and click at exact coordinates!
    const resolved = await driver.resolveElement(targetEl.ref);
    assert.equal(resolved.resolvedViaBackendNodeId, true, "Must recover exact node via isolated-world CDP backendNodeId");
    await driver.clickPoint(resolved.x, resolved.y);
    const clickedLog = await driver.evaluate("window.__clicked || []");
    assert.deepEqual(clickedLog, ["ORIGINAL"], "Must click the exact ORIGINAL button, never a newly inserted decoy sibling");
  } finally {
    await driver?.close().catch(() => {});
    await chrome.close().catch(() => {});
  }
});
