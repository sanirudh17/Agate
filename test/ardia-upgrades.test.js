import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeReadback } from "../src/browser/readback.js";
import {
  buildIncrementalSnapshotText,
  diffBrowserSnapshots,
  findReboundElement,
  formatBrowserChanges,
  formatFormSummary,
  matchSemanticElement,
} from "../src/browser/changes.js";
import { parseBatchInput } from "../src/core/batch-parser.js";
import { appendSiteNote, getSiteNote, listSiteNotes, setSiteNote } from "../src/core/notes.js";
import { tryReflexDecision } from "../src/browser/reflex.js";
import { createComputerUseTools } from "../src/os/computer-use.js";

test("judgeReadback verifies formatted phones, dates, numbers, emails, maxlength, and secrets safely", () => {
  assert.equal(judgeReadback({ type: "tel", value: "(555) 123-4567" }, "5551234567").status, "ok");
  assert.equal(judgeReadback({ type: "tel", value: "(555) 123" }, "5551234567").status, "did_not_commit");
  assert.equal(judgeReadback({ type: "date", value: "11/24/2026" }, "2026-11-24").status, "ok");
  assert.equal(judgeReadback({ type: "number", value: "1000.00" }, "1000").status, "ok");
  assert.equal(judgeReadback({ type: "email", value: "ADA@Example.com" }, "ada@example.com").status, "ok");
  assert.equal(judgeReadback({ type: "text", value: "12345", maxLength: 5 }, "123456789").status, "did_not_commit");
  assert.match(judgeReadback({ type: "text", value: "12345", maxLength: 5 }, "123456789").reason, /maxlength cut it to 5/);

  const secretOk = judgeReadback({ type: "password", length: 12 }, "supersecret!");
  assert.equal(secretOk.status, "ok");
  assert.equal(secretOk.held, null, "Secret value must never be echoed back");
});

test("diffBrowserSnapshots detects changes, SPA ref rebinding, incremental snapshots, semantic matching, and form inventory", () => {
  const before = {
    url: "https://app.example/signup",
    title: "Sign up",
    elements: [
      { id: "e1", ref: "@e1", tag: "input", type: "text", label: "Full name", value: "", required: true },
      { id: "e2", ref: "@e2", tag: "input", type: "email", label: "Email", value: "", required: true },
      { id: "e3", ref: "@e3", tag: "button", text: "Submit" },
      { id: "e4", ref: "@e4", tag: "a", text: "Terms" },
      { id: "e5", ref: "@e5", tag: "a", text: "Privacy" },
      { id: "e6", ref: "@e6", tag: "a", text: "Help" },
    ],
  };
  const after = {
    url: "https://app.example/signup",
    title: "Sign up",
    elements: [
      { id: "e1", ref: "@e1", tag: "input", type: "text", label: "Full name", value: "Ada Lovelace", required: true },
      { id: "e2", ref: "@e2", tag: "input", type: "email", label: "Email", value: "", required: true },
      { id: "e9", ref: "@e9", tag: "button", text: "Submit" },
      { id: "e4", ref: "@e4", tag: "a", text: "Terms" },
      { id: "e5", ref: "@e5", tag: "a", text: "Privacy" },
      { id: "e6", ref: "@e6", tag: "a", text: "Help" },
    ],
  };

  const diff = diffBrowserSnapshots(before, after);
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.rebound.length, 1);
  assert.equal(diff.rebound[0].from, "@e3");
  assert.equal(diff.rebound[0].to, "@e9");
  assert.match(formatBrowserChanges(diff), /↻ @e3→@e9/);
  assert.match(formatBrowserChanges(diff), /Ada Lovelace/);

  const inc = buildIncrementalSnapshotText(before, after);
  assert.ok(inc && inc.includes("Incremental diff"));

  const rebound = findReboundElement({ role: "button", name: "Submit" }, after.elements);
  assert.equal(rebound?.ref, "@e9");

  const sem = matchSemanticElement(after.elements, { kind: "label", query: "Email" });
  assert.equal(sem?.ref, "@e2");

  const form = formatFormSummary(after);
  assert.equal(form.fields.length, 2);
  assert.match(form.text, /Form fields \(2\)/);
});

test("parseBatchInput handles both JSON arrays and line-oriented heredoc commands", () => {
  const fromJson = parseBatchInput('[["click","e1"],["fill","e2","Ada"]]');
  assert.deepEqual(fromJson, [["click", "e1"], ["fill", "e2", "Ada"]]);

  const fromLines = parseBatchInput(`
    # comment line
    launch explorer
    key Ctrl+L
    type "C:\\Users\\alice"
    find role button click --name Save
  `);
  assert.deepEqual(fromLines, [
    ["launch", "explorer"],
    ["key", "Ctrl+L"],
    ["type", "C:\\Users\\alice"],
    ["find", "role", "button", "click", "--name", "Save"],
  ]);
});

test("per-site notes persist, deduplicate, and list cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ua-notes-test-"));
  try {
    await appendSiteNote("https://www.smallpdf.com/pdf-filler", "Word to PDF is in top nav", { dir });
    await appendSiteNote("https://smallpdf.com/word-to-pdf", "Word to PDF is in top nav", { dir });
    const note = await getSiteNote("smallpdf.com", { dir });
    assert.equal(note?.host, "smallpdf.com");
    assert.equal(note?.text, "- Word to PDF is in top nav");

    await setSiteNote("smallpdf.com", "- Updated hint", { dir });
    const list = await listSiteNotes({ dir });
    assert.equal(list.length, 1);
    assert.equal(list[0].host, "smallpdf.com");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("os.batch parses key chords and exposes os.scrollCollect", async () => {
  const calls = [];
  const fakeWorker = {
    async call(op, payload) {
      calls.push({ op, payload });
      return { ok: true, op, count: 1 };
    },
    close() {},
  };
  const { tools } = createComputerUseTools({ worker: fakeWorker, platform: "win32" });
  const batchTool = tools.find((t) => t.name === "os.batch");
  const scrollCollectTool = tools.find((t) => t.name === "os.scrollCollect");
  assert.ok(batchTool);
  assert.ok(scrollCollectTool);

  await batchTool.handler({
    steps: [
      { op: "launch", app: "explorer" },
      { op: "key", key: "Ctrl+L" },
      { op: "type", text: "C:\\Users\\alice" },
    ],
  });
  assert.equal(calls[0].op, "batch");
  assert.equal(calls[0].payload.steps[1].vk, 0x4c);
  assert.deepEqual(calls[0].payload.steps[1].modifiers, [0x11]);

  await scrollCollectTool.handler({ app: "File Explorer", maxScrolls: 12 });
  assert.equal(calls[1].op, "scrollCollect");
  assert.equal(calls[1].payload.app, "File Explorer");

  const waitTool = tools.find((t) => t.name === "os.wait");
  assert.ok(waitTool);
  await waitTool.handler({ app: "Notepad", text: "Saved", timeoutMs: 4000 });
  assert.equal(calls[2].op, "wait");
  assert.equal(calls[2].payload.text, "Saved");
});

test("tryReflexDecision resolves obvious single-click + arrival in 0ms and skips complex/form tasks", () => {
  const obs1 = {
    url: "https://smallpdf.com/pdf-filler",
    title: "PDF Form Filler",
    elements: [
      { id: "e1", tag: "a", text: "Compress PDF", href: "/compress-pdf" },
      { id: "e35", tag: "a", text: "Word to PDF", href: "/word-to-pdf" },
      { id: "e36", tag: "a", text: "PDF to Word", href: "/pdf-to-word" },
    ],
  };
  const step1 = tryReflexDecision({
    task: "In this website find and go with the option of word to pdf conversion",
    observation: obs1,
    history: [],
    step: 1,
  });
  // Wait: both "Word to PDF" and "PDF to Word" share tokens [word, pdf] unless href/phrase breaks tie!
  // Let's verify exact phrase/order or check how it handles unique vs similar targets:
  assert.ok(step1, "Should resolve Word to PDF immediately");
  assert.equal(step1.actions[0].tool, "page.click");
  assert.equal(step1.actions[0].args.elementId, "e35");

  const step2 = tryReflexDecision({
    task: "In this website find and go with the option of word to pdf conversion",
    observation: { url: "https://smallpdf.com/word-to-pdf", title: "Word to PDF Converter", elements: [] },
    history: [{ step: 1, tool: "page.click", args: { elementId: "e35" } }],
    step: 2,
  });
  assert.equal(step2?.done, true);

  // Complex form/typing/multi-step tasks must NEVER trigger reflex
  const formTask = tryReflexDecision({
    task: "Click Word to PDF and upload my resume",
    observation: obs1,
    history: [],
    step: 1,
  });
  assert.equal(formTask, null);
});
