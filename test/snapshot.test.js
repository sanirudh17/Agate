import test from "node:test";
import assert from "node:assert/strict";
import { formatBrowserSnapshot, formatDesktopSnapshot, normalizeRef } from "../src/browser/snapshot.js";

test("normalizeRef handles both @e1 and e1 seamlessly", () => {
  assert.equal(normalizeRef("@e1"), "e1");
  assert.equal(normalizeRef("e1"), "e1");
  assert.equal(normalizeRef("  @e42 "), "e42");
});

test("formatBrowserSnapshot emits compact agent-browser style @eN interactive lines", () => {
  const text = formatBrowserSnapshot({
    url: "http://127.0.0.1/signup",
    title: "Acme Cloud",
    viewport: { width: 1280, height: 900 },
    scroll: { x: 0, y: 0, height: 1000 },
    meta: { unknown: true, warning: "Dia unknown" },
    elements: [
      { id: "e1", ref: "@e1", tag: "input", type: "email", label: "Work email", value: "", placeholder: "you@company.com" },
      { id: "e2", ref: "@e2", tag: "select", label: "Team size", options: [{ value: "", text: "Choose" }, { value: "11-50", text: "11-50" }] },
      { id: "e3", ref: "@e3", tag: "button", type: "submit", text: "Create my account" },
    ],
    text: "Create your workspace.",
  });

  assert.match(text, /URL: http:\/\/127\.0\.0\.1\/signup/);
  assert.match(text, /Warning: Dia unknown/);
  assert.match(text, /- textbox "Work email" \[@e1\] type=email value="" placeholder="you@company\.com"/);
  assert.match(text, /- combobox "Team size" \[@e2\] options=\["11-50"\]/);
  assert.match(text, /- button "Create my account" \[@e3\]/);
});

test("formatBrowserSnapshot explains blank/browser-internal tabs so the agent navigates", () => {
  const text = formatBrowserSnapshot({
    url: "edge://newtab/",
    title: "New tab",
    viewport: { width: 1280, height: 900 },
    scroll: { x: 0, y: 0, height: 900 },
    elements: [],
    text: "",
    restricted: true,
  });

  assert.match(text, /Interactive elements \(0\):/);
  assert.match(text, /blank or browser-internal/);
  assert.match(text, /page\.navigate\(\{ url \}\) or tabs\.open\(\{ url \}\)/);
});

test("formatDesktopSnapshot emits compact agent-desktop style @dN UIA lines", () => {
  const text = formatDesktopSnapshot({
    gen: 2,
    windowTitle: "Untitled - Notepad",
    elements: [
      {
        ref: "@d1",
        role: "Edit",
        name: "Text Editor",
        automationId: "15",
        value: "hello",
        enabled: true,
        patterns: ["Value"],
        rect: { x: 10, y: 50, width: 600, height: 400 },
      },
    ],
    texts: ["Ln 1, Col 6"],
  });

  assert.match(text, /Window: Untitled - Notepad \(gen=2, total=1\)/);
  assert.match(text, /- Edit "Text Editor" \[@d1\] id="15" value="hello"$/m);
  assert.doesNotMatch(text, /rect=|patterns=/);
  assert.match(text, /Text \(1\):\n- "Ln 1, Col 6"/);
});
