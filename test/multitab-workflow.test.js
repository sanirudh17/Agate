import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EXTENSION_TOOLS_DOC, pruneObservationForTask, startAcpBridge } from "../src/daemon/acp-bridge.js";

function make10QuestionQuizObservation() {
  const elements = [
    { id: "e1", tag: "a", role: "link", text: "Home", rect: { x: 10, y: 10, width: 60, height: 24 } },
    { id: "e2", tag: "a", role: "link", text: "Courses", rect: { x: 80, y: 10, width: 70, height: 24 } },
  ];
  let idx = 3;
  for (let q = 1; q <= 10; q++) {
    for (const opt of ["A", "B", "C", "D"]) {
      elements.push({
        id: `e${idx}`,
        ref: `@e${idx}`,
        tag: "input",
        type: "radio",
        role: "radio",
        name: `q${q}`,
        label: `Q${q} Option ${opt}`,
        checked: false,
        rect: { x: 40, y: 80 + q * 90, width: 18, height: 18 },
      });
      idx++;
    }
  }
  elements.push({
    id: `e${idx}`,
    ref: `@e${idx}`,
    tag: "button",
    type: "submit",
    role: "button",
    text: "Submit Test",
    rect: { x: 40, y: 1100, width: 120, height: 40 },
  });
  return {
    url: "https://quiz.example.com/exam-10",
    title: "10-Question Practice Test",
    viewport: { width: 1280, height: 800 },
    scroll: { x: 0, y: 0, height: 1300 },
    elements,
    text: Array.from({ length: 10 }, (_, i) => `Question ${i + 1}: Sample prompt? A) OptA B) OptB C) OptC D) OptD`).join("\n"),
  };
}

test("multi-tab quiz->ChatGPT->answers->fill benchmark preserves all 40 radio options, cross-tab memory, tabContext, and noSubmit", async () => {
  // 1. Verify all 5 multi-tab / streaming tools are documented
  for (const tool of ["page.copyAll", "page.pasteMemory", "page.waitResponse", "memory.save", "tabs.back"]) {
    assert.ok(EXTENSION_TOOLS_DOC.includes(tool), `Missing tool in EXTENSION_TOOLS_DOC: ${tool}`);
  }

  // 2. Verify pruning preserves ALL 40 radio options on a 10-question quiz (never drops Q5-Q10)
  const quizObs = make10QuestionQuizObservation();
  const pruned = pruneObservationForTask(quizObs, "Enter all 10 answers and do not submit", 120);
  const radios = pruned.elements.filter((e) => e.type === "radio");
  assert.equal(radios.length, 40, "All 40 radio options across 10 questions must survive pruning");

  // 3. Verify /decide injects cross-tab memory, tabContext, and noSubmit into the brain prompt
  const seenTasks = [];
  const fakeBrain = {
    isReady: true,
    sessionId: "quiz-sess",
    async start() { return this; },
    async resetSession() { return "quiz-sess"; },
    async decide({ task, observation }) {
      seenTasks.push({ task, count: observation.elements.length });
      return {
        thought: "Select Q1-Q10 answers without submitting",
        actions: [
          { tool: "page.click", args: { elementId: "e4" } },
          { tool: "page.click", args: { elementId: "e8" } },
        ],
      };
    },
    async ask() { return "ok"; },
    async close() {},
  };

  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    brainFactory: () => fakeBrain,
  });

  try {
    const res = await fetch(`${bridge.url}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: "Copy all 10 questions, ask chatgpt.com, switch back and enter all answers and do not submit the test",
        observation: quizObs,
        history: [{ step: 4, tool: "tabs.back", args: {}, verdict: "confirmed" }],
        memory: {
          questions: "Q1..Q10 full text",
          answers: "1. B\n2. B\n3. A\n4. D\n5. C\n6. A\n7. B\n8. C\n9. D\n10. A",
        },
        tabContext: {
          currentTabId: 101,
          originTabId: 101,
          openTabs: [
            { tabId: 101, title: "10-Question Practice Test", url: "https://quiz.example.com/exam-10", active: true },
            { tabId: 202, title: "ChatGPT", url: "https://chatgpt.com/", active: false },
          ],
        },
        noSubmit: true,
        step: 5,
      }),
    });
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.prunedElements, 43, "Quiz observation should keep all 43 controls (not capped at 45)");
    assert.equal(seenTasks.length, 1);
    assert.match(seenTasks[0].task, /CROSS-TAB MEMORY/);
    assert.match(seenTasks[0].task, /10\. A/);
    assert.match(seenTasks[0].task, /originTabId=101/);
    assert.match(seenTasks[0].task, /DO NOT SUBMIT/);
  } finally {
    await bridge.close();
  }
});

test("extension scripts implement cross-tab persistence, streaming waiter, ProseMirror paste, and no-submit guard", () => {
  const extDir = path.resolve(import.meta.dirname, "../extension");
  const bg = fs.readFileSync(path.join(extDir, "background.js"), "utf8");
  const content = fs.readFileSync(path.join(extDir, "content.js"), "utf8");

  // Multi-tab overlay + working-state persistence across tab switches & reloads
  assert.match(bg, /async function activateRunTab/);
  assert.match(bg, /run\.openedTabs/);
  assert.match(bg, /tool === "tabs\.back"/);
  assert.match(bg, /tool === "page\.copyAll"/);
  assert.match(bg, /tool === "page\.pasteMemory"/);
  assert.match(bg, /tool === "page\.waitResponse"/);
  assert.match(bg, /blocked_no_submit/);
  assert.match(bg, /if \(currentRun && !currentRun\.stopped && tabId === currentRun\.tabId && info\.status === "complete"\)/);

  // Content script streaming AI waiter + assistant message extractor + ChatGPT send button
  assert.match(content, /function copyCleanPageText/);
  assert.match(content, /function waitForStreamingResponse/);
  assert.match(content, /data-message-author-role="assistant"/);
  assert.match(content, /data-testid="send-button"/);
  assert.match(content, /data-testid="stop-button"/);
});
