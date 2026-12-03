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
  assert.match(content, /const intercepted = Boolean\(cover\);\r?\n      cx = ax;\r?\n      cy = ay;\r?\n      startChangeWatch\(el\);/);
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
  assert.match(content, /if \(key\.length === 1 && isPrivateInput\(target\)\) \{/);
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
  assert.match(content, /if \(el\.ownerDocument !== document \|\| innerWidth < 120 \|\| innerHeight < 120\) return "";/);
});

test("app-task detection: Windows apps by explicit name; web tasks that mention an app's name stay web tasks", () => {
  const bg = src("extension/background.js");
  const start = bg.indexOf("const DESKTOP_APPS = [");
  const end = bg.indexOf("function isDesktopTool(tool) {");
  const detect = new Function(`${bg.slice(start, end)}\nreturn detectDesktopTask;`)();
  const app = (t) => detect(t)?.app ?? null;
  // Windows apps
  assert.equal(app("Open Calculator and work out 17 times 23"), "calc");
  assert.equal(app("Use the Calculator app to find the square root of 144"), "calc");
  assert.equal(app("Open Windows Settings, go to System > About and tell me the Windows edition."), "Settings");
  assert.equal(app("Check in Windows Settings whether Bluetooth is on or off."), "Settings");
  assert.equal(app("Open Character Map and tell me which font is selected."), "Character Map");
  assert.equal(app("Open MS Paint"), "mspaint");
  assert.equal(app("Rename report.txt in File Explorer"), "File Explorer");
  assert.equal(detect("How much free space is on my computer?")?.app, "");
  // Web tasks
  assert.equal(detect("Search Amazon for paint brushes under $10"), null);
  assert.equal(detect("Use an online calculator to convert 5 miles to km"), null);
  assert.equal(detect("Open settings and enable dark mode"), null);
  assert.equal(detect("Use the mortgage calculator on this page with 300000 at 5%"), null);
  assert.equal(detect("Paint the fence blue in my to-do list"), null);
  assert.equal(detect("Fill in the sign-up form"), null);
  // Explicit app wins over a web mention; page + app means both.
  assert.deepEqual(detect("Copy the total from this page into the Calculator app"), { app: "calc", pageNeeded: true });
});

test("custom drop-down never picks a look-alike outside it (a nav link with the option's text)", () => {
  const content = src("extension/content.js");
  assert.match(content, /optionCandidates\(box, \{ page: false \}\)/);
  assert.match(content, /match = pick\(optionCandidates\(box\)\.filter\(fresh\)\);/);
});

test("secret fields: card numbers and one-time codes are masked like passwords; card fields refused like passwords", () => {
  const content = src("extension/content.js");
  assert.match(content, /function isSecretField\(el\)/);
  assert.match(content, /t\.startsWith\("cc-"\) \|\| t === "one-time-code"/);
  assert.match(content, /\? isSecretField\(el\)\r?\n\s+\? el\.value \? "••••" : ""/);
  assert.match(content, /if \(key\.length === 1 && isPrivateInput\(target\)\) \{/);
  assert.match(content, /if \(isPrivateInput\(el\)\) \{/);
});

test("clicks (from Orbit): shadow-aware cover check, label counts as the control, covers named, disabled waited for", () => {
  const content = src("extension/content.js");
  assert.match(content, /while \(hit\.shadowRoot\) \{/);
  assert.match(content, /if \(labels\.some\(\(l\) => inside\(l, hit\)\)\) \{/);
  assert.match(content, /suspected_noop: covered by \$\{cover\}/);
  assert.match(content, /code: "COVERED", error: `Not clicked: covered by/);
  assert.match(content, /async function stillDisabled\(el\)/);
  assert.match(content, /code: "DISABLED"/);
});

test("the planner never takes an irreversible final step the task did not ask for (Google's computer-use guidance)", async () => {
  const { buildDecisionSystemPrompt } = await import("../src/brains/prompt.js");
  const prompt = buildDecisionSystemPrompt({ batch: true });
  assert.match(prompt, /Irreversible final steps \(pay, place order, delete, send, publish, transfer, cancel a subscription\): click them ONLY when the task explicitly says to/);
});

test("page reading: several <article> cards are not 'the main content' (one product card is not the page)", () => {
  const content = src("extension/content.js");
  assert.match(content, /function primaryRegion\(root\)/);
  assert.match(content, /if \(articles\.length === 1\) return articles\[0\];/);
  assert.doesNotMatch(content, /querySelector\??\.?\("main, article, \[role='main'\]"\)/);
  const daemon = src("src/daemon/session-daemon.js");
  assert.doesNotMatch(daemon, /document\.querySelector\('main, article, \[role="main"\]'\)/);
});

test("background-window screenshots are time-boxed, and text pages without controls skip the visual fallback", () => {
  const bg = src("extension/background.js");
  assert.doesNotMatch(bg, /= await chrome\.tabs\.captureVisibleTab\(/);
  assert.equal((bg.match(/withTimeout\(chrome\.tabs\.captureVisibleTab\(/g) || []).length, 2);
  assert.match(bg, /\(!obs\?\.elements\?\.length && String\(obs\?\.text \|\| ""\)\.trim\(\)\.length < 200\)/);
});

test("click waits up to 2.5 s for a disabled button to turn on (background-window timers run once a second)", () => {
  assert.match(src("extension/content.js"), /async function stillDisabled\(el\) \{\r?\n\s*const until = Date\.now\(\) \+ 2500;/);
});

test("agent detection: a slow `where` is retried, only 'not found' (exit 1) means not installed", () => {
  const reg = src("src/daemon/provider-registry.js");
  assert.match(reg, /if \(err\?\.code === 1\) throw err;\s*return execFileAsync\(locator, \[name\], \{ timeout: 10000/);
});
