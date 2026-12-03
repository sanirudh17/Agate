import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("a failed action tells the model why (code and message), not just 'error'", () => {
  const bg = src("extension/background.js");
  assert.match(bg, /verdict: result\.ok \? result\.verdict \|\| "confirmed" : `\$\{result\.code \|\| result\.verdict \|\| "error"\}\$\{result\.error \? `: \$\{String\(result\.error\)\.slice\(0, 220\)\}` : ""\}`/);
});

test("a click reports the text it made appear, and the no-op check keeps that and failure reasons", () => {
  const content = src("extension/content.js");
  assert.match(content, /if \(tool === "page\.click"\) \{\r?\n      startChangeWatch\(el\);/);
  assert.match(content, /function takeChanges\(\)/);
  assert.match(content, /message\?\.type === "UA_TAKE_CHANGES"/);
  const bg = src("extension/background.js");
  assert.match(bg, /page changed, new text:/);
  // suspected_noop only replaces a plain "confirmed" without reported changes, and keeps its details.
  assert.match(bg, /\/\^confirmed\/\.test\(String\(lastEntry\.verdict \|\| ""\)\) &&\r?\n        !\/page changed\/\.test/);
  assert.doesNotMatch(bg, /history\[history\.length - 1\]\.verdict = `suspected_noop\(x\$\{consecutiveNoops\}\)`;/);
});

test("password and card fields: never typed, not even key by key; the run hands the field to the user", () => {
  const content = src("extension/content.js");
  assert.match(content, /if \(key\.length === 1 && target instanceof HTMLInputElement && target\.type === "password"\) \{/);
  const bg = src("extension/background.js");
  assert.match(bg, /if \(result\.code === "PRIVATE_FIELD" && !run\.stopped\) \{/);
  assert.match(bg, /Agate never types passwords or card numbers\. Type it in the field yourself, then press Resume\./);
});

test("custom (ARIA/div) drop-downs: page.select opens them, clicks the option by text and checks it took", () => {
  const content = src("extension/content.js");
  assert.match(content, /if \(tool === "page\.select" && !\(el instanceof HTMLSelectElement\)\) \{/);
  assert.match(content, /async function selectCustomOption\(box, wanted\)/);
  assert.match(content, /\[role="option"\], \[role="menuitem"\]/);
});

test("same-origin frames are part of the page: walked, positioned in page coordinates, never 'intercepted'", () => {
  const content = src("extension/content.js");
  assert.match(content, /if \(el\.tagName === "IFRAME" \|\| el\.tagName === "FRAME"\) \{/);
  assert.match(content, /function rectOf\(el\)/);
  assert.match(content, /const r = rectOf\(el\);/);
  assert.match(content, /document\.hidden \|\| el\.ownerDocument !== document \? null : document\.elementFromPoint\(cx, cy\)/);
});
