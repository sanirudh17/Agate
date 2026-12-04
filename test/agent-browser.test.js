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
  assert.deepEqual(detect("Copy the total from this page into the Calculator app"), { app: "calc", file: "", pageNeeded: true });
});

test("app-task detection: Office/VLC by natural phrasing or file type, and the file the task names", () => {
  const bg = src("extension/background.js");
  const start = bg.indexOf("const DESKTOP_APPS = [");
  const end = bg.indexOf("function isDesktopTool(tool) {");
  const detect = new Function(`${bg.slice(start, end)}\nreturn detectDesktopTask;`)();
  assert.deepEqual(detect("Open C:\\Temp\\dq\\budget.xlsx in Excel and total column B."), { app: "Excel", file: "C:\\Temp\\dq\\budget.xlsx", pageNeeded: false });
  assert.equal(detect('Open "C:\\My Files\\report.docx" and add a line')?.file, "C:\\My Files\\report.docx");
  assert.equal(detect("Open the folder C:\\Temp\\dq\\files in File Explorer.")?.file, "C:\\Temp\\dq\\files");
  assert.equal(detect("Open C:\\m\\tone.wav in VLC and tell me how long it is")?.app, "vlc");
  assert.equal(detect("Make a slide deck in PowerPoint")?.app, "PowerPoint");
  assert.equal(detect("Open notes in Word")?.app, "Word");
  // Prose and web tasks stay web tasks
  assert.equal(detect("In a word, what is this page about?"), null);
  assert.equal(detect("Search Amazon for excel books"), null);
  assert.equal(detect("Find out how to excel at interviews"), null);
  // The pre-launch opens the named document, or folder for File Explorer
  assert.match(bg, /const file = f && \(run\.desktop\.app === "File Explorer" \? !hasExt : hasExt\) \? f : "";/);
});

test("desktop.launch opens a file in its own window, and refuses a path that is not there", async () => {
  const { toWorkerSteps, fileWindowName } = await import("../src/os/panel-desktop.js");
  assert.equal(fileWindowName("C:\\a\\Budget.xlsx"), "Budget");
  assert.equal(fileWindowName("C:\\a\\Reports\\"), "Reports");
  const { steps } = toWorkerSteps([
    { tool: "desktop.launch", args: { app: "Excel", file: "C:\\a\\Budget.xlsx" } },
    { tool: "desktop.click", args: { target: "Name Box" } },
  ]);
  assert.deepEqual(steps[0], { op: "launch", app: "Excel", file: "C:\\a\\Budget.xlsx" });
  const later = toWorkerSteps([{ tool: "desktop.click", args: { target: "Save" } }], { app: "Budget" }).steps;
  assert.deepEqual(later[0], { op: "app", title: "Budget" });
  const ps = src("src/os/win32-uia-worker.ps1");
  assert.match(ps, /if \(-not \(Test-Path -LiteralPath \$file\)\) \{ return @\{ hwnd = 0; launched = \$false; title = \$needle; code = "FILE_NOT_FOUND"/);
  assert.match(ps, /"\^\(\(microsoft\|ms\) \)\?excel\$" \{ return \(Find-OfficeApp "EXCEL\.EXE" "Excel"\) \}/);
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

test("desktop: a control the app rebuilt (stale @dN) is found again by its name and role, only when unambiguous", () => {
  const ps = src("src/os/win32-uia-worker.ps1");
  assert.match(ps, /\$script:uiaRefName\[\$ref\] = @\{ name = \[string\]\$c\.Name; role = \$role \}/);
  assert.match(ps, /function Resolve-StaleByName\(/);
  assert.match(ps, /if \(-not \$r2\.ok -or \$r2\.ambiguous\) \{ return \$failed \}/);
});

test("long pages: observation text follows the scroll position, page.find searches the whole page, Q&A reads ~24k chars", () => {
  const content = src("extension/content.js");
  assert.match(content, /if \(sy < 200 \|\| top\.length < budget\) return withAlts\(top\);/);
  assert.match(content, /scrolled \$\{Math\.round\(sy\)\}px down; text from the current view:/);
  assert.match(content, /if \(tool === "page\.find"\) \{/);
  assert.match(content, /target\.scrollIntoView\(\{ block: "center", behavior: "instant" \}\)/);
  assert.match(content, /function readPageContent\(offset = 0, limit = 24000\)/);
  const bridge = src("src/daemon/acp-bridge.js");
  assert.match(bridge, /- page\.find\(\{ text \}\): Search the WHOLE page/);
  assert.match(bridge, /String\(page\.text \?\? ""\)\.slice\(0, 24000\)/);
});

test("page Q&A that the open page can't answer turns into a browsing task (WebVoyager Google Search--16)", () => {
  const bg = src("extension/background.js");
  const start = bg.indexOf("function needsBrowsing(text) {");
  const end = start + bg.slice(start).search(/\r?\n\}\r?\n/) + 4;
  const needsBrowsing = new Function(`${bg.slice(start, end)}\nreturn needsBrowsing;`)();
  assert.equal(needsBrowsing("NEEDS_BROWSING"), true);
  assert.equal(needsBrowsing("**NEEDS_BROWSING**"), true);
  assert.equal(
    needsBrowsing("The provided page is the Google homepage (`https://www.google.com/`), which does not contain any information about the OpenAI community on Reddit. * **Member count:** Not visible on the current page. To find this information, you would need to navigate to `https://www.reddit.com/r/OpenAI/`."),
    true,
  );
  assert.equal(needsBrowsing("The slideshow title on this page is **Sample Slide Show**."), false);
  assert.equal(needsBrowsing("There are 6 quotes by Albert Einstein on the first 3 pages."), false);
  assert.equal(needsBrowsing("The page does not list a price for this item."), false);
  assert.match(bg, /if \(!escalateToAct\) return;\s*intent = \{ kind: "act" \};/);
  for (const f of ["acp", "cli-agent", "anthropic", "gemini"]) assert.match(src(`src/brains/${f}.js`), /QA_NEEDS_BROWSING_RULE,/);
});

test("planner rules: superlatives use the site's sort/filter; an empty search is broadened once before 'none exist'", () => {
  const prompt = src("src/brains/prompt.js");
  assert.match(prompt, /Latest \/ newest \/ cheapest \/ highest-rated \/ lowest-rated \(a one-star review\) \/ most-reviewed: set the site's own sort or filter/);
  assert.match(prompt, /A search that finds nothing: try up to two broader or related queries/);
});

test("image results (Wolfram|Alpha pods, charts): informative alt text reaches the model, icons and logos don't", () => {
  const content = src("extension/content.js");
  assert.match(content, /function imageAltText\(maxLen\)/);
  assert.match(content, /!\(\/\\d\/\.test\(alt\) \|\| alt\.split\(\/\\s\+\/\)\.length >= 4\)/);
  assert.match(content, /img\.closest\("a, button, nav, header, footer"\)/);
  assert.match(content, /\[Image text: \$\{alts\}\]/);
});

test("a CAPTCHA/challenge pause ends by itself once the page no longer shows the wall; the model sees the page text the extension sends", async () => {
  const bg = src("extension/background.js");
  assert.match(bg, /if \(o && !o\.handoff\?\.required && \(o\.elements\?\.length \|\| String\(o\.text \|\| ""\)\.length > 200\)\)/);
  assert.match(bg, /The \$\{handoffKind\} page cleared: carrying on/);
  assert.match(src("src/daemon/acp-bridge.js"), /text: String\(observation\.text \?\? ""\)\.slice\(0, 5000\),/);
  // What reaches the model: ~4000 characters with the sections appended at the end, lines kept
  // (it was cut at 1200, so image text, dates and joined table rows never arrived).
  const { formatStepUserPrompt } = await import("../src/brains/prompt.js");
  const text = `${"Box score ".repeat(380)}\n[Table rows (halves joined):\nKeyonte George #3 | 40 19 5-13\nAce Bailey #19 | 38 13 5-12]`;
  const prompt = formatStepUserPrompt({ task: "t", step: 2, tools: "", perception: { url: "https://x", title: "x", elements: [], text }, history: [] });
  assert.match(prompt, /\nKeyonte George #3 \| 40 19 5-13\nAce Bailey #19 \| 38 13 5-12\]/);
});

test("planner: number conditions count ratings as reviews and answer with the closest item, never only 'none'", async () => {
  const { buildDecisionSystemPrompt } = await import("../src/brains/prompt.js");
  const prompt = String(buildDecisionSystemPrompt({}));
  assert.match(prompt, /sites count "ratings" and "reviews" separately/);
  assert.match(prompt, /never only "none"/);
});

test("a 0x0 page viewport in the agent's window is fixed once per run by showing it underneath", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.ok(bg.includes("!run.viewportPeeked.has(run.tabId) && run.viewportPeeked.size < 3"));
  assert.ok(bg.includes("/os/browser-peek`"));
  const bridge = readFileSync(new URL("../src/daemon/acp-bridge.js", import.meta.url), "utf8");
  assert.ok(bridge.includes('urlPath === "/os/browser-peek"'));
  assert.ok(bridge.includes("withBrowserWindowUnderneath(title,"));
});

test("planner: accuracy rules for rankings, lists, quotes, multi-part tasks, sources and computed results", async () => {
  const { buildDecisionSystemPrompt } = await import("../src/brains/prompt.js");
  const p = String(buildDecisionSystemPrompt({ batch: true }));
  for (const re of [/A 10\/10 from a handful of votes is noise/, /open the well-known candidates by name/, /give EVERY item it lists/, /quote its words/, /answer every part/, /authoritative source/, /the site's computed result as shown/, /lowest-rated \(a one-star review\)/]) {
    assert.match(p, re);
  }
});

test("step budget: wrap up past step 18, answer now past 26", async () => {
  const { stepBudgetNote, formatStepUserPrompt } = await import("../src/brains/prompt.js");
  assert.deepEqual(stepBudgetNote(5), []);
  assert.match(stepBudgetNote(18)[0], /Wrap up/);
  assert.match(stepBudgetNote(30)[0], /Answer NOW/);
  assert.match(formatStepUserPrompt({ task: "t", step: 27, tools: "", perception: { desktopOnly: true }, history: [] }), /BUDGET: step 27/);
});

test("page reading: whole-page candidates, menu roles, visible-first find with a lazy-load sweep, panel scrolling", () => {
  const cs = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
  // Controls below a long menu are reachable: the pool is the whole page, pruned to the view later.
  assert.ok(cs.includes("const MAX_COLLECT = 3000;"));
  assert.ok(!/found\.length >= 200/.test(cs));
  assert.ok(cs.includes("++offscreenFields > 60"));
  // Google Maps' review sort options.
  assert.ok(cs.includes(`'[role="menuitemradio"]'`));
  // A hidden match (closed menu) is listed last and never the scroll target.
  assert.ok(cs.includes("(hidden: in a closed menu, tab or dialog)"));
  assert.ok(cs.includes("const target = ordered.find((f) => f.visible)?.block;"));
  // Not found: sweep down so lazy sections load, then restore.
  assert.ok(cs.includes("for (let i = 0; i < 14 && !found.matches.length; i++) {"));
  // Scroll moves the page's scrolling panel when the window cannot scroll; never a crawling smooth scroll in the background.
  assert.ok(cs.includes("function scrollTarget(fromEl, dy = 1) {"));
  assert.ok(cs.includes("const watched = !document.hidden && document.hasFocus();"));
  // Text from the view skips sticky headers and follows a scrolled panel.
  assert.ok(cs.includes("p.getBoundingClientRect().bottom < topEdge || isPinned(p)"));
});

test("planner: related searches keep filters; open the next result for a missing part; hidden find matches", async () => {
  const { buildDecisionSystemPrompt } = await import("../src/brains/prompt.js");
  const p = String(buildDecisionSystemPrompt({ batch: true }));
  assert.match(p, /astrophysics -> physics; keep the same filters/);
  assert.match(p, /open the next qualifying result that has it/);
  assert.match(p, /A match marked hidden is in a closed menu or dialog/);
});

test("a stuck scroll or find in the minimized agent window is retried once while the window is shown underneath", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.ok(bg.includes("async function retryWhileRendered(run, action, first) {"));
  assert.ok(bg.includes("return await retryWhileRendered(run, action, first);"));
  assert.ok(bg.includes('win?.state !== "minimized"'));
  assert.ok(bg.includes("(run.renderPeeks || 0) >= 4"));
});

test("an answer that gives up on part of the task is pushed back once; quotes and CAPTCHA handoffs are not", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  const re = eval(bg.match(/const ANSWER_GAP = (\/.*\/i);/)[1]);
  const strip = (s) => s.replace(/"[^"]*"|“[^”]*”|^\s*>.*$/gm, "");
  assert.ok(re.test(strip("How to Store: This recipe page does not include storage instructions.")));
  assert.ok(re.test(strip("No Coursera Guided Project related to Astrophysics suitable for advanced learners was found:")));
  assert.ok(re.test(strip("One-star review: Unable to retrieve a 1-star review")));
  assert.ok(!re.test(strip('The latest review says: > "Easy to make. I didn\'t change a thing."')));
  assert.ok(!re.test(strip("The most popular tool is OpenCV with 91.8k stars")));
  // GPT-6 phrasings from the fresh benchmark (curly apostrophes made straight first).
  const gpt = (s) => strip(s.replace(/[’‘]/g, "'"));
  assert.ok(re.test(gpt("- Version: v45.6.1 - Date: Not shown in the current page snapshot.")));
  assert.ok(re.test(gpt("Wolfram|Alpha shows a total-calories comparison, but the calorie values aren’t visible in the current page snapshot.")));
  assert.ok(re.test(gpt("The arXiv physics search found no results for non-commutative geometry John.")));
  assert.ok(re.test(gpt("I haven’t completed the search: the page still shows March 1–7, 2027.")));
  assert.ok(re.test(gpt("The Stockholm to Toronto search has not been verified, and results have not been sorted by total travel time.")));
  assert.ok(re.test(gpt("Paris is set for Feb 14–21, 2027, for 2 adults. I haven’t searched for available hotels yet.")));
  assert.ok(re.test(gpt("It’s a Mediterranean-style grilled fish recipe; the listed ingredients don’t include olives.")));
  assert.ok(!re.test(gpt("The results are shown below: Hollywood Boulders, 4.7 stars.")));
  assert.ok(!re.test(gpt("Guardians of the Galaxy Vol. 3 premiered on April 22, 2023; wide release May 5, 2023.")));
  // One push back, and a firmer second only when the model answered again without taking a step.
  assert.ok(bg.includes("(gapChecks === 0 || (gapChecks === 1 && idleSinceCheck)) &&"));
  assert.ok(bg.includes('tool: "agate.check",'));
  // A click that changed nothing in the minimized window: look again while it is shown underneath.
  assert.ok(bg.includes('/^page\\.(click|select|press)$/.test(String(lastEntry?.tool || ""))'));
});

test("bot walls beyond Cloudflare/reCAPTCHA (Amazon checkpoint, AWS WAF, DataDome, PerimeterX) pause for the user; empty site search ends with a site: web search", async () => {
  const cs = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
  assert.ok(cs.includes("awswaf-captcha"));
  assert.ok(cs.includes('iframe[src*="captcha-delivery.com"]'));
  assert.ok(cs.includes("const shortPage = String(pageText || \"\").length < 1800;"));
  assert.ok(/enter the characters you see/.test(cs));
  const { buildDecisionSystemPrompt } = await import("../src/brains/prompt.js");
  assert.match(String(buildDecisionSystemPrompt({ batch: true })), /one web search restricted to the site/);
});

test("a run whose tab was closed never blocks the next one; finished is set as soon as the result is sent", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.ok(bg.includes("const alive = await chrome.tabs.get(currentRun.tabId).then(() => true).catch(() => false);"));
  assert.ok(bg.includes(`stopRun(null, "The run's tab was closed");`));
  assert.ok((bg.match(/run\.finished = true;/g) || []).length >= 3);
  assert.ok(bg.includes("await Promise.race([chrome.debugger.detach({ tabId: run.tabId }).catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);"));
  assert.ok(bg.includes('.replace(/[’‘]/g, "\'")'));
});

test("dates drawn in a shadow root (GitHub's relative-time) reach the page text the model reads", () => {
  const content = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
  assert.ok(content.includes('document.querySelectorAll("relative-time, time-ago, local-time")'));
  assert.ok(content.includes("[Dates: ${dates}]"));
  assert.ok((content.match(/shadowDates\(\)/g) || []).length >= 2);
});

test("controls inside a focusable container (Booking's calendar panel) are collected; split tables are joined; long image text is kept", () => {
  const content = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
  assert.ok(content.includes("if (seen.has(p) && standsForChildren(p)) return true;"));
  for (const role of ["tabpanel", "dialog", "region", "listbox", "grid"]) assert.ok(content.includes(`"${role}"`), role);
  assert.ok(content.includes("function splitTableRows(maxLen = 2400)"));
  assert.ok(content.includes("[Table rows (halves joined):"));
  assert.ok(content.includes("out.push(alt.slice(0, 600));"));
});

test("pruning keeps a calendar's month arrows next to its 60 day checkboxes; typing that opens suggestions stops the batch", async () => {
  const { pruneObservationForTask } = await import("../src/daemon/acp-bridge.js");
  const days = Array.from({ length: 61 }, (_, i) => ({ id: `e${i + 30}`, role: "checkbox", label: `Day ${i + 1}, March 2027`, rect: { x: 500, y: 450 + i, width: 30, height: 30 } }));
  const els = [{ id: "e1", role: "combobox", label: "Enter destination", rect: { y: 360 } }, { id: "e19", tag: "button", role: "button", label: "Previous month", rect: { y: 460 } }, { id: "e20", tag: "button", role: "button", label: "Next month", rect: { y: 460 } }, ...days, ...Array.from({ length: 20 }, (_, i) => ({ id: `x${i}`, tag: "a", role: "link", label: `Deal ${i}`, rect: { y: 100 } }))];
  const kept = pruneObservationForTask({ elements: els, text: "" }, "Find a hotel in Paris from February 14-21, 2027").elements.map((e) => e.label);
  assert.ok(kept.includes("Previous month") && kept.includes("Next month"));
  // With the calendar open, the form's Search button is still there to press.
  const withSearch = [...els, { id: "e99", tag: "button", role: "button", label: "Search", rect: { y: 340 } }, ...Array.from({ length: 30 }, (_, i) => ({ id: `f${i}`, role: "checkbox", label: `Day ${i + 1}, February 2027`, rect: { y: 500 } }))];
  assert.ok(pruneObservationForTask({ elements: withSearch, text: "" }, "Find a hotel in Paris from February 14-21, 2027").elements.some((e) => e.label === "Search"));
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.ok(bg.includes('{ type: "UA_SUGGESTIONS", waitMs: autocomplete ? 1200 : 0 }'));
  assert.ok(bg.includes("if (!picksOne && ai < plannedActions.length - 1) break;"));
  const content = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
  assert.ok(content.includes('message?.type === "UA_SUGGESTIONS"'));
});

test("an element named by its label instead of its ref is resolved when exactly one element has that label", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  const fn = bg.match(/function resolveLabelRef\(action, obs\) \{[\s\S]*?\n\}/)[0];
  const resolveLabelRef = new Function(`${fn}; return resolveLabelRef;`)();
  const obs = { elements: [{ id: "e19", ref: "@e19", label: "Previous month" }, { id: "e44", ref: "@e44", label: "Done" }, { id: "e7", ref: "@e7", label: "Best Chocolate Chip Cookies" }, { id: "e8", ref: "@e8", label: "Best Brownies" }] };
  const run = (elementId) => { const a = { tool: "page.click", args: { elementId } }; resolveLabelRef(a, obs); return a.args.elementId; };
  assert.equal(run("@Done"), "@e44");
  assert.equal(run("Best Chocolate Chip Cookies"), "@e7");
  assert.equal(run("Best"), "Best", "two elements start with it: left alone");
  assert.equal(run("@e19"), "@e19");
  assert.equal(run("640,300"), "640,300");
  assert.ok(bg.includes("resolveLabelRef(action, obs);"));
});

test("every message to a tab that lost Agate's page script re-injects it once and is sent again", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.ok(bg.includes("async function sendTabMessage(tabId, message, timeoutMs = 8000) {"));
  assert.ok(bg.includes('if (message?.type === "UA_PING" || !/Receiving end does not exist|Could not establish connection/i.test(err?.message || "")) throw err;'));
  assert.ok(bg.includes("return sendTabMessageOnce(tabId, message, timeoutMs);"));
});

test("a frozen tab or an action that throws is a failed step the model sees, not the end of the run", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.ok(bg.includes("This tab's page is not responding (frozen or busy). Reload it with page.navigate"));
  assert.ok(bg.includes('if (err?.message === "__STOPPED__" || run.stopped) throw err;'));
  assert.ok(bg.includes("The page in this tab is not responding ("));
});

test("a malformed or empty model reply is asked again once before the run gives up", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.ok(bg.includes("async function decideWithBridge(opts) {"));
  assert.ok(bg.includes("/invalid decision JSON|gave no reply/i.test("));
  assert.ok(bg.includes("return decideWithBridgeOnce(opts);"));
});

test("loop breaker: a step that failed twice or a third identical find is skipped; scrolls and successful repeats are not; five read-only steps on a page get one note", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  const pick = (name) => bg.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
  const api = new Function(`${pick("loopKey")}\n${pick("loopGuard")}\n${pick("recordTried")}\n${pick("noteStall")}\nreturn { loopGuard, recordTried, noteStall };`)();
  const run = {};
  const obs = { url: "https://www.booking.com/?x=1", elements: [{ id: "e39", ref: "@e39", label: "Increase Adults (now 2)" }] };
  const click = { tool: "page.click", args: { elementId: "@e39" } };
  api.recordTried(run, click, obs, { ok: true, verdict: "confirmed" });
  api.recordTried(run, click, obs, { ok: true, verdict: "confirmed" });
  assert.equal(api.loopGuard(run, click, obs), null, "a + pressed again is fine");
  const bad = { tool: "page.click", args: { elementId: "@e7" } };
  api.recordTried(run, bad, obs, { ok: false, error: "not clickable" });
  assert.equal(api.loopGuard(run, bad, obs), null);
  api.recordTried(run, bad, obs, { ok: false, error: "not clickable" });
  assert.equal(api.loopGuard(run, bad, obs).verdict, "skipped_repeat");
  const find = { tool: "page.find", args: { query: "sentiment" } };
  api.recordTried(run, find, obs, { ok: true, verdict: "not found" });
  api.recordTried(run, find, obs, { ok: true, verdict: "not found" });
  assert.equal(api.loopGuard(run, find, obs).verdict, "skipped_repeat");
  const scroll = { tool: "page.scroll", args: { dy: 600 } };
  for (let i = 0; i < 4; i++) api.recordTried(run, scroll, obs, { ok: false });
  assert.equal(api.loopGuard(run, scroll, obs), null);
  const history = [];
  for (let s = 1; s <= 6; s++) api.noteStall(run, history, s, { url: "https://hf.co/docs/x" }, ["page.find"]);
  assert.equal(history.filter((h) => h.tool === "agate.note").length, 1);
  assert.ok(bg.includes("result = loopGuard(run, action, obs);") && bg.includes("noteStall(run, history, step, obs, stepTools);"));
});

test("an icon-only stepper button is named from its row (Booking's guest counts)", () => {
  const content = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
  assert.ok(content.includes("function iconButtonName(el) {"));
  assert.ok(content.includes("lbl = iconButtonName(el);"));
  assert.ok(content.includes('return `${kind}${ctx ? ` ${ctx}` : ""}${value ? ` (now ${value})` : ""}`.trim();'));
});

test("an answer that says the item lacks what the task excludes is not a give-up; a real give-up still is", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  const gap = bg.match(/^const ANSWER_GAP = .*;$/m)[0];
  const fn = bg.match(/function answerGivesUp\([^)]*\) \{[\s\S]*?\n\}/)[0];
  const answerGivesUp = new Function(`${gap}\n${fn}\nreturn answerGivesUp;`)();
  assert.equal(answerGivesUp("Easy Banana Bread: 4.7 stars, 1,200 reviews; it doesn’t contain nuts.", "Find a banana bread recipe without nuts"), false);
  assert.equal(answerGivesUp("This salad does not include meat.", "a vegetarian salad that does not include meat"), false);
  assert.equal(answerGivesUp("I couldn’t find a nut-free option with 4 stars.", "Find a nut-free banana bread"), true);
  assert.equal(answerGivesUp("The listed ingredients don’t include olives.", "Find a Mediterranean recipe with olives"), true);
  assert.equal(answerGivesUp("Reviewers wrote \"it does not work\" but the top pick is X.", "best mouse"), false);
  assert.ok(bg.includes("answerGivesUp(decision.summary, task) &&"));
});
