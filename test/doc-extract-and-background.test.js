import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { extractDocxText, extractDocumentText, extractPdfText } from "../src/core/doc-extract.js";
import { formatAttachmentsForPrompt, startAcpBridge } from "../src/daemon/acp-bridge.js";
import { createAgateMcpHandler, inferMimeType } from "../src/mcp/server.js";

/** Build a real valid ZIP/DOCX buffer (Deflate method 8) with zero external dependencies. */
function buildMinimalZip(files) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    const compBuf = deflateRawSync(rawBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); // local file header signature
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(0, 6); // flags
    lh.writeUInt16LE(8, 8); // Deflate
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); // central dir signature
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10); // Deflate
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildMinimalFlatePdf(contentStream, cmapStream = "") {
  const parts = [Buffer.from("%PDF-1.4\n", "latin1")];
  if (cmapStream) {
    const compCmap = deflateSync(Buffer.from(cmapStream, "latin1"));
    parts.push(
      Buffer.from(`1 0 obj\n<< /Length ${compCmap.length} /Filter /FlateDecode >>\nstream\n`, "latin1"),
      compCmap,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    );
  }
  const compContent = deflateSync(Buffer.from(contentStream, "latin1"));
  parts.push(
    Buffer.from(`2 0 obj\n<< /Length ${compContent.length} /Filter /FlateDecode >>\nstream\n`, "latin1"),
    compContent,
    Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  );
  return Buffer.concat(parts);
}

test("extractDocxText reads real Deflate-compressed Word .docx paragraphs, tables, and XML entities", () => {
  const docx = buildMinimalZip({
    "word/header1.xml": "<w:hdr><w:p><w:r><w:t>Agate Issue Specification</w:t></w:r></w:p></w:hdr>",
    "word/document.xml":
      "<w:document><w:body>" +
      "<w:p><w:r><w:t>Title: Background Tab &amp; Overlay Fix</w:t></w:r></w:p>" +
      "<w:p><w:r><w:t>Priority: High</w:t></w:r></w:p>" +
      "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Browser</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Chrome &quot;130&quot;</w:t></w:r></w:p></w:tc></w:tr></w:tbl>" +
      "</w:body></w:document>",
  });

  const res = extractDocxText(docx);
  assert.equal(res.ok, true);
  assert.equal(res.format, "docx");
  assert.match(res.text, /Agate Issue Specification/);
  assert.match(res.text, /Title: Background Tab & Overlay Fix/);
  assert.match(res.text, /Priority: High/);
  assert.match(res.text, /Browser\tChrome "130"/);
});

test("extractPdfText decodes FlateDecode PDF streams, TJ arrays, and ToUnicode CMaps", () => {
  const cmap = [
    "begincmap",
    "4 beginbfchar",
    "<0001> <0041>", // A
    "<0002> <0067>", // g
    "<0003> <0061>", // a
    "<0004> <0074>", // t
    "endbfchar",
    "1 beginbfrange",
    "<0005> <0005> <0065>", // e
    "endbfrange",
    "endcmap",
  ].join("\n");

  const stream = [
    "BT",
    "/F1 12 Tf",
    "72 720 Td",
    "(Bug Report: PDF Reading Works) Tj",
    "0 -18 Td",
    "[(Steps:) -200 (Upload) -180 (PDF)] TJ",
    "0 -18 Td",
    "<00010002000300040005> Tj",
    "ET",
  ].join("\n");

  const pdf = buildMinimalFlatePdf(stream, cmap);
  const res = extractPdfText(pdf);
  assert.equal(res.ok, true);
  assert.equal(res.format, "pdf");
  assert.match(res.text, /Bug Report: PDF Reading Works/);
  assert.match(res.text, /Steps: Upload PDF/);
  assert.match(res.text, /Agate/);
});

test("formatAttachmentsForPrompt automatically extracts text from base64 PDF and DOCX uploads", () => {
  const docx = buildMinimalZip({
    "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Word Spec: Login timeout on slow Wi-Fi</w:t></w:r></w:p></w:body></w:document>",
  });
  const pdf = buildMinimalFlatePdf("BT (PDF Spec: Reproduce via Chrome background tab) Tj ET");

  const promptBlock = formatAttachmentsForPrompt([
    {
      name: "bug-spec.docx",
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size: docx.length,
      dataUrl: `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${docx.toString("base64")}`,
    },
    {
      name: "trace-report.pdf",
      type: "application/pdf",
      size: pdf.length,
      dataUrl: `data:application/pdf;base64,${pdf.toString("base64")}`,
    },
  ]);

  assert.match(promptBlock, /DOCUMENT \(DOCX\): bug-spec\.docx/);
  assert.match(promptBlock, /Word Spec: Login timeout on slow Wi-Fi/);
  assert.match(promptBlock, /DOCUMENT \(PDF\): trace-report\.pdf/);
  assert.match(promptBlock, /PDF Spec: Reproduce via Chrome background tab/);
  assert.match(promptBlock, /page\.upload/);

  const viaUnified = extractDocumentText(`data:application/pdf;base64,${pdf.toString("base64")}`, { fileName: "trace-report.pdf" });
  assert.equal(viaUnified.ok, true);
  assert.match(viaUnified.text, /Reproduce via Chrome background tab/);
});

test("Agate MCP supports PDF/DOCX upload previews, conditional screenshots (ifChanged), advanced clicks, and non-focus-stealing tab switch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agate-doc-mcp-"));
  const docxPath = join(dir, "issue-brief.docx");
  const docx = buildMinimalZip({
    "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Extracted Word Brief Content</w:t></w:r></w:p></w:body></w:document>",
  });
  await writeFile(docxPath, docx);

  assert.equal(inferMimeType("a.doc"), "application/msword");
  assert.equal(inferMimeType("a.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(inferMimeType("a.pdf"), "application/pdf");

  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    providersFactory: async () => [],
  });

  const seen = [];
  let shotData = Buffer.from("frame-1-bytes").toString("base64");
  let stop = false;
  const poller = (async () => {
    while (!stop) {
      try {
        const data = await fetch(`${bridge.url}/relay/poll?waitMs=1000`).then((r) => r.json());
        const item = data?.command;
        if (!item) continue;
        seen.push(item);
        let result = { ok: true };
        if (item.command === "page.upload") {
          result = { ok: true, verdict: "confirmed", uploaded: item.args.fileName, mimeType: item.args.mimeType, filesCount: 1 };
        } else if (item.command === "page.screenshot") {
          result = { ok: true, tabId: 5, mimeType: "image/jpeg", data: shotData, url: "https://app.local", title: "App" };
        } else if (item.command === "page.click") {
          result = { ok: true, verdict: "confirmed", clicked: item.args.target, button: item.args.button, clickCount: item.args.clickCount };
        } else if (item.command === "tabs.switch") {
          result = { ok: true, tabId: item.args.tabId, focus: item.args.focus };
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
    // 1. Upload .docx -> exact DOCX MIME type + extractedTextPreview
    const up = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "browser_upload", arguments: { filePath: docxPath, tabId: 5 } },
    });
    const upJson = JSON.parse(up.result.content[0].text);
    assert.equal(upJson.ok, true);
    assert.equal(upJson.mimeType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    assert.match(upJson.extractedTextPreview, /Extracted Word Brief Content/);

    // 2. Conditional screenshot (vercel-labs/agent-browser ifChanged pattern)
    const shot1 = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "browser_screenshot", arguments: { tabId: 5, ifChanged: true } },
    });
    assert.equal(shot1.result.content.length, 2);
    assert.equal(shot1.result.content[1].type, "image");

    const shot2 = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "browser_screenshot", arguments: { tabId: 5, ifChanged: true } },
    });
    assert.equal(shot2.result.content.length, 1);
    assert.match(shot2.result.content[0].text, /unchanged since the last screenshot/);

    shotData = Buffer.from("frame-2-changed").toString("base64");
    const shot3 = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "browser_screenshot", arguments: { tabId: 5, ifChanged: true } },
    });
    assert.equal(shot3.result.content.length, 2);

    // 3. Advanced mouse click (right-click, double-click, modifiers)
    const clk = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "browser_click", arguments: { target: "Row 1", button: "right", clickCount: 2, modifiers: ["Control"], tabId: 5 } },
    });
    assert.match(clk.result.content[0].text, /"button":"right"/);
    const clkCmd = seen.find((c) => c.command === "page.click");
    assert.deepEqual(clkCmd.args.modifiers, ["Control"]);

    // 4. Background-safe tab switch defaults to focus:false (never steals OS window focus)
    const sw = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "browser_switch_tab", arguments: { tabId: 5 } },
    });
    assert.equal(JSON.parse(sw.result.content[0].text).focus, false);
  } finally {
    stop = true;
    mcp.close();
    await bridge.close();
    await poller;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Background execution hardening is wired across extension background/content and CDP driver", async () => {
  const [bgJs, contentJs, cdpJs] = await Promise.all([
    readFile(resolve("extension/background.js"), "utf8"),
    readFile(resolve("extension/content.js"), "utf8"),
    readFile(resolve("src/browser/cdp-driver.js"), "utf8"),
  ]);

  assert.match(bgJs, /swKeepalive = setInterval/, "MV3 run keepalive prevents 30s service worker suspension");
  assert.match(bgJs, /UA_CHECK_CONDITION/, "Background page.wait must poll from unthrottled Service Worker");
  assert.match(bgJs, /UA_CHECK_STREAM/, "Background page.waitResponse must poll from unthrottled Service Worker");
  assert.match(bgJs, /lastRelayTabId/, "Relay must pin last target tab when browser loses OS focus");
  assert.match(bgJs, /args\.focus === true/, "tabs.switch must not steal OS focus by default");

  assert.match(contentJs, /observedUrl !== location\.href/, "Stale document ref protection must invalidate old @eN refs on URL change");
  assert.match(contentJs, /if \(!document\.hidden\) await sleep\(120\)/, "Submit delay must skip throttled setTimeout in background tabs");
  assert.match(contentJs, /if \(document\.hidden\) removeOverlay\(\)/, "Overlay done cleanup must be immediate in background tabs");

  assert.match(cdpJs, /--disable-background-timer-throttling/);
  assert.match(cdpJs, /--disable-backgrounding-occluded-windows/);
  assert.match(cdpJs, /Page\.setWebLifecycleState/);
});
