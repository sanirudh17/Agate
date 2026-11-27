import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildDecisionSystemPrompt } from "../src/brains/prompt.js";
import {
  EXTENSION_TOOLS_DOC,
  formatAttachmentsForPrompt,
  pruneObservationForTask,
  startAcpBridge,
} from "../src/daemon/acp-bridge.js";
import { AGATE_MCP_INSTRUCTIONS, createAgateMcpHandler, inferMimeType } from "../src/mcp/server.js";

test("GOAT provider icons exist as valid SVGs and sidepanel applies is-ink to monochrome GOAT glyphs", async () => {
  const iconsDir = resolve("extension/icons/agents");
  const expected = {
    claude: /#D97757/i,
    codex: /viewBox="100 100 411 411"/,
    grok: /viewBox="0 0 24 24"/,
    opencode: /viewBox="0 0 32 40"/,
    pi: /viewBox="165\.29 165\.29 469\.43 469\.43"/,
    antigravity: /<svg\b/,
  };

  for (const [name, pattern] of Object.entries(expected)) {
    const svg = await readFile(join(iconsDir, `${name}.svg`), "utf8");
    assert.match(svg, /^<svg[\s\S]*<\/svg>\s*$/, `${name}.svg must be a valid SVG document`);
    assert.match(svg, pattern, `${name}.svg must match official GOAT vector geometry`);
  }

  const sidepanelJs = await readFile(resolve("extension/sidepanel.js"), "utf8");
  for (const mono of ["opencode", "codex", "pi", "grok"]) {
    assert.match(
      sidepanelJs,
      new RegExp(`${mono}:\\s*'<img class="agent-icon is-ink" src="icons/agents/${mono}\\.svg"`),
      `${mono} should use is-ink in PROVIDER_GLYPHS`,
    );
  }
  assert.match(
    sidepanelJs,
    /claude:\s*'<img class="agent-icon" src="icons\/agents\/claude\.svg"/,
    "claude should preserve native #D97757 brand color without is-ink",
  );
});

test("formatAttachmentsForPrompt preserves long .md issue specs up to 16k chars and advertises page.upload", () => {
  const longBody = "# Bug Report\n" + "Detailed reproduction context line.\n".repeat(360);
  assert.ok(longBody.length > 10000 && longBody.length < 16000);

  const formatted = formatAttachmentsForPrompt([
    { name: "issue-spec.md", type: "text/markdown", size: longBody.length, textContent: longBody },
    { name: "crash.png", type: "image/png", size: 4200, dataUrl: "data:image/png;base64,iVBORw0KGgo=" },
  ]);

  assert.match(formatted, /page\.upload\(\{ fileName \}\)/);
  assert.match(formatted, /issue-spec\.md, crash\.png/);
  assert.ok(formatted.includes(longBody.trim()), "Full 12k+ .md content must not be truncated at 8000 chars");
  assert.match(EXTENSION_TOOLS_DOC, /page\.upload\(\{ elementId\?, fileName \}\)/);
});

test("pruneObservationForTask keeps all multi-field mock GitHub issue controls despite 200+ nav links", () => {
  const navClutter = Array.from({ length: 190 }, (_, i) => ({
    id: `e${i + 1}`,
    tag: "a",
    role: "link",
    label: `Repo Nav Item ${i + 1}`,
    text: `Repo Nav Item ${i + 1}`,
    href: `/org/repo/item-${i + 1}`,
    rect: { x: 10, y: 20 + (i % 4) * 20, width: 80, height: 24 },
  }));

  // Local mock GitHub issues/new form controls (below the fold & visually hidden file input)
  const formControls = [
    { id: "e191", tag: "input", type: "text", label: "Add a title", placeholder: "Title", required: true, rect: { x: 100, y: 260, width: 600, height: 36 } },
    { id: "e192", tag: "textarea", label: "Add a description", placeholder: "Leave a comment", required: true, rect: { x: 100, y: 340, width: 600, height: 220 } },
    { id: "e193", tag: "select", label: "Severity", options: [{ value: "high", text: "High" }], rect: { x: 100, y: 620, width: 220, height: 32 } },
    { id: "e194", tag: "div", type: "contenteditable", role: "textbox", label: "Steps to reproduce", rect: { x: 100, y: 740, width: 600, height: 120 } },
    { id: "e195", tag: "input", type: "checkbox", label: "I searched existing issues", checked: false, required: true, rect: { x: 100, y: 900, width: 16, height: 16 } },
    { id: "e196", tag: "input", type: "file", label: "Attach file", rect: { x: 0, y: 950, width: 0, height: 0 } },
    { id: "e197", tag: "button", type: "submit", role: "button", label: "Create", text: "Create", rect: { x: 560, y: 1080, width: 110, height: 36 } },
  ];

  const pruned = pruneObservationForTask(
    {
      url: "http://127.0.0.1:4173/mock-github/issues/new",
      title: "New Issue · Mock Repo",
      elements: [...navClutter, ...formControls],
      text: "New bug report template",
    },
    "Fill this bug report form from rough notes and attach crash.log",
    65,
  );

  const keptIds = new Set(pruned.elements.map((e) => e.id));
  for (const ctrl of formControls) {
    assert.ok(keptIds.has(ctrl.id), `Expected form control ${ctrl.id} (${ctrl.label}) to survive pruning`);
  }
});

test("Agate MCP browser_upload and browser_batch upload step read local .md files and relay page.upload cleanly (local mock only)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agate-issue-test-"));
  const mdPath = join(dir, "rough-bug-notes.md");
  const mdContent = "# Title: Overlay stays visible\n\n## Steps\n1. Run MCP tool\n2. Observe pill\n";
  await writeFile(mdPath, mdContent, "utf8");

  assert.equal(inferMimeType(mdPath), "text/markdown");
  assert.equal(inferMimeType("trace.log"), "text/plain");
  assert.equal(inferMimeType("shot.png"), "image/png");

  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    providersFactory: async () => [],
  });

  const receivedCommands = [];
  let stopPoller = false;
  const poller = (async () => {
    while (!stopPoller) {
      try {
        const data = await fetch(`${bridge.url}/relay/poll?waitMs=1000`).then((r) => r.json());
        const item = data?.command;
        if (!item) continue;
        receivedCommands.push(item);
        let result = { ok: true };
        if (item.command === "page.upload") {
          result = {
            ok: true,
            verdict: "confirmed",
            uploaded: item.args.fileName,
            mimeType: item.args.mimeType,
            bytes: Buffer.from(item.args.base64, "base64").length,
            filesCount: 1,
          };
        } else if (item.command === "page.batch") {
          result = {
            ok: true,
            tabId: 11,
            completedSteps: item.args.steps.length,
            results: item.args.steps.map((s, idx) => ({ step: idx + 1, tool: s.tool, ok: true })),
            observation: {
              url: "http://127.0.0.1:4173/mock-github/issues/new",
              title: "Mock Issue Form",
              elements: [],
              text: "Draft ready",
            },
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
    // 1. Direct browser_upload call
    const upRes = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "browser_upload", arguments: { filePath: mdPath, tabId: 11 } },
    });
    assert.notEqual(upRes.result.isError, true);
    const upPayload = JSON.parse(upRes.result.content[0].text);
    assert.equal(upPayload.ok, true);
    assert.equal(upPayload.uploaded, "rough-bug-notes.md");
    assert.equal(upPayload.mimeType, "text/markdown");
    assert.equal(upPayload.bytes, Buffer.byteLength(mdContent, "utf8"));

    // 2. Combined browser_batch filling a mock issue form + attaching file in ONE round-trip (no submit!)
    const batchRes = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "browser_batch",
        arguments: {
          tabId: 11,
          steps: [
            { op: "fill", target: "Add a title", text: "Overlay stays visible after response finishes" },
            { op: "fill", target: "Add a description", text: mdContent },
            { op: "select", target: "Severity", value: "High" },
            { op: "click", target: "I searched existing issues" },
            { op: "upload", filePath: mdPath },
          ],
        },
      },
    });
    assert.notEqual(batchRes.result.isError, true);
    assert.match(batchRes.result.content[0].text, /"completedSteps":5/);

    const batchCmd = receivedCommands.find((c) => c.command === "page.batch");
    assert.ok(batchCmd);
    const uploadStep = batchCmd.args.steps[4];
    assert.equal(uploadStep.tool, "page.upload");
    assert.equal(uploadStep.args.fileName, "rough-bug-notes.md");
    assert.equal(uploadStep.args.mimeType, "text/markdown");
    assert.equal(Buffer.from(uploadStep.args.base64, "base64").toString("utf8"), mdContent);

    // 3. System prompt & MCP instructions include structured form/issue filing guidance
    assert.match(buildDecisionSystemPrompt(), /rough notes OR uploaded files/i);
    assert.match(AGATE_MCP_INSTRUCTIONS, /browser_upload\(\{ filePath \}\)/);
  } finally {
    stopPoller = true;
    mcp.close();
    await bridge.close();
    await poller;
    await rm(dir, { recursive: true, force: true });
  }
});
