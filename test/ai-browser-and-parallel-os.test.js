import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { countPdfPages, extractPdfText } from "../src/core/doc-extract.js";
import { startAcpBridge } from "../src/daemon/acp-bridge.js";
import { createComputerUseTools, PersistentPowerShellWorker } from "../src/os/computer-use.js";

function buildMultiPagePdf(pageTexts) {
  const parts = [Buffer.from("%PDF-1.4\n", "latin1")];
  parts.push(Buffer.from(`1 0 obj\n<< /Type /Pages /Count ${pageTexts.length} /Kids [2 0 R] >>\nendobj\n`, "latin1"));
  pageTexts.forEach((txt, idx) => {
    const pageObjNum = idx * 2 + 2;
    const streamObjNum = pageObjNum + 1;
    parts.push(Buffer.from(`${pageObjNum} 0 obj\n<< /Type /Page /Contents ${streamObjNum} 0 R >>\nendobj\n`, "latin1"));
    const comp = deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${txt}) Tj ET`, "latin1"));
    parts.push(
      Buffer.from(`${streamObjNum} 0 obj\n<< /Length ${comp.length} /Filter /FlateDecode >>\nstream\n`, "latin1"),
      comp,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    );
  });
  parts.push(Buffer.from("%%EOF\n", "latin1"));
  return Buffer.concat(parts);
}

test("PDF page counting, per-page extraction, and /pdf/inspect + multimodal /qa work end-to-end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agate-pdf-qa-"));
  const pdfPath = join(dir, "sample-guide.pdf");
  const pdfBuf = buildMultiPagePdf([
    "Page One: Introduction to Agate",
    "Page Two: Background Multi-Agent Execution",
    "Page Three: Print Pages 2 to 3 Instructions",
  ]);
  await writeFile(pdfPath, pdfBuf);

  assert.equal(countPdfPages(pdfBuf), 3);
  const direct = extractPdfText(pdfBuf);
  assert.equal(direct.ok, true);
  assert.equal(direct.pageCount, 3);
  assert.equal(direct.pages.length, 3);
  assert.match(direct.pages[1].text, /Background Multi-Agent Execution/);

  let capturedAsk = null;
  const fakeBrain = {
    isReady: true,
    isFreshSession: true,
    sessionId: "s-qa",
    model: "fake-vision",
    effort: "low",
    async start() {},
    async resetSession() {},
    async ask(payload) {
      capturedAsk = payload;
      return `This PDF has ${payload.pageText.includes("total_pages=3") ? "3" : "?"} pages.`;
    },
    async close() {},
  };

  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    providersFactory: async () => [],
    brainFactory: () => fakeBrain,
  });

  try {
    // 1. Inspect local file:/// PDF directly via POST /pdf/inspect
    const pdfRes = await fetch(`${bridge.url}/pdf/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: pathToFileURL(pdfPath).href }),
    }).then((r) => r.json());
    assert.equal(pdfRes.ok, true);
    assert.equal(pdfRes.pageCount, 3);
    assert.equal(pdfRes.pages.length, 3);
    assert.match(pdfRes.text, /Print Pages 2 to 3 Instructions/);

    // 2. Ask a Dia/Comet-style screen + PDF question via POST /qa with live screenshotBase64
    const qaRes = await fetch(`${bridge.url}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: "How many pages are in this PDF and how do I print pages 2-3?",
        page: {
          title: "sample-guide.pdf",
          url: pathToFileURL(pdfPath).href,
          isPdf: true,
          pdfInfo: pdfRes,
          text: pdfRes.text,
        },
        screenshotBase64: Buffer.from("fake-jpeg-frame").toString("base64"),
      }),
    }).then((r) => r.json());

    assert.equal(qaRes.ok, true);
    assert.match(qaRes.text, /3 pages/);
    assert.ok(capturedAsk, "Brain.ask should have been invoked");
    assert.match(capturedAsk.pageText, /OPEN PDF DOCUMENT METADATA: total_pages=3/);
    assert.match(capturedAsk.pageText, /\[Page 2\]/);
    assert.equal(capturedAsk.screenshotBase64, Buffer.from("fake-jpeg-frame").toString("base64"));
  } finally {
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Copy-disabled bypass, AI-browser intents, Ego-Lite dialog guard, and Windows desktop UX hardening are wired", async () => {
  const [contentJs, bgJs, sidepanelJs, cdpJs, ps1, daemonJs] = await Promise.all([
    readFile(resolve("extension/content.js"), "utf8"),
    readFile(resolve("extension/background.js"), "utf8"),
    readFile(resolve("extension/sidepanel.js"), "utf8"),
    readFile(resolve("src/browser/cdp-driver.js"), "utf8"),
    readFile(resolve("src/os/win32-uia-worker.ps1"), "utf8"),
    readFile(resolve("src/daemon/session-daemon.js"), "utf8"),
  ]);

  // 1. Copy-disabled bypass + Shadow DOM + same-origin iframe reading
  assert.match(contentJs, /function extractFullUnrestrictedText\(/);
  assert.match(contentJs, /function writeTextBypassingCopyLocks\(/);
  assert.match(contentJs, /window\.addEventListener\("copy", allowCopy, true\)/);
  assert.match(contentJs, /function detectPdfOnPage\(/);

  // 2. Dia/Comet conversational Q&A, pendingUrl waitForTabReady fix, and Markdown prose formatting
  assert.match(bgJs, /kind: "copy_page"/);
  assert.match(bgJs, /what should i \(\?:reply\|say\|write\|respond\|do\)/i);
  assert.match(bgJs, /how many pages/);
  assert.match(bgJs, /inspectOpenPdfOnBridge/);
  assert.match(bgJs, /screenshotBase64/);
  assert.match(bgJs, /tab\.pendingUrl/);
  assert.match(sidepanelJs, /function renderFormattedProse\(/);

  // 3. Ego-Lite unexpected JS dialog auto-handler
  assert.match(cdpJs, /Page\.javascriptDialogOpening/);
  assert.match(cdpJs, /Page\.handleJavaScriptDialog/);

  // 4. Windows-only UIA worker: cached zero-lag bitmap, 12s steady overlay, minimized-window restore, web-wrapper skip, clipboard
  assert.match(ps1, /RestoreBackgroundWindow/);
  assert.match(ps1, /ShowWindow\(hWnd, 4\)/);
  assert.match(ps1, /private Bitmap cachedBmp/);
  assert.match(ps1, /idleTimer\.Interval = 12000/);
  assert.match(ps1, /\$isTransparentWrapper/);
  assert.match(ps1, /"clipboard"/);
  assert.match(daemonJs, /IDLE_SHUTDOWN_MS/);

  // 5. computer-use.js exposes os.clipboard
  const worker = new PersistentPowerShellWorker();
  const cu = createComputerUseTools({ platform: "win32", worker });
  assert.ok(cu.tools.some((t) => t.name === "os.clipboard"));
});

test("Audit regressions: CLI boolean flags never swallow positional args & extension alias fast-path protects sub-products", async () => {
  const { parseArgs } = await import("../src/cli.js");
  const p1 = parseArgs(["os", "launch", "--snap", "calc", "--session", "s1", "--allow-os-input"]);
  assert.equal(p1.snap, true);
  assert.equal(p1["allow-os-input"], true);
  assert.deepEqual(p1._, ["os", "launch", "calc"]);

  const p2 = parseArgs(["os", "click", "--allow-os-input", "@d31", "@d32", "--query", "Display"]);
  assert.equal(p2["allow-os-input"], true);
  assert.equal(p2.query, "Display");
  assert.deepEqual(p2._, ["os", "click", "@d31", "@d32"]);

  // Verify extension background.js navigation alias fast-path + pure nav + sub-product protection
  const bgJs = await readFile(resolve("extension/background.js"), "utf8");
  const start = bgJs.indexOf("const KNOWN_SITE_ALIASES =");
  const end = bgJs.indexOf("function normalizedHost(");
  assert.ok(start > 0 && end > start);
  const normalizeFn = `function normalizeUrl(u){ const s = String(u||"").trim(); return /^https?:\\/\\//i.test(s) ? s : "https://" + s; }`;
  const runNav = new Function(`${normalizeFn}\n${bgJs.slice(start, end)}\nreturn { parseNavigationIntent, isPureNavigationTask };`);
  const { parseNavigationIntent, isPureNavigationTask } = runNav();

  assert.equal(parseNavigationIntent("Go to Wikipedia, search for Ada Lovelace")?.url, "https://en.wikipedia.org");
  assert.equal(isPureNavigationTask("Go to Wikipedia, search for Ada Lovelace"), false);
  assert.equal(parseNavigationIntent("Open Hacker News")?.url, "https://news.ycombinator.com");
  assert.equal(isPureNavigationTask("Open Hacker News"), true);
  assert.equal(parseNavigationIntent("Open Google Docs")?.url, "https://docs.google.com");
  assert.equal(parseNavigationIntent("Open GitHub Trending")?.url, "https://github.com/trending");
  assert.equal(parseNavigationIntent("Open the GitHub repo settings"), null);
  assert.equal(parseNavigationIntent("Open Google Cloud Console"), null);
});
