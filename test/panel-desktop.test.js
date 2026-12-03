import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DESKTOP_TOOLS_DOC, isDesktopTool, runDesktopActions, toWorkerSteps } from "../src/os/panel-desktop.js";
import { formatStepUserPrompt, buildDecisionSystemPrompt } from "../src/brains/prompt.js";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("desktop actions become one worker batch that ends with a deep, full read of the app", () => {
  const { steps, owner } = toWorkerSteps(
    [
      { tool: "desktop.launch", args: { app: "calc" } },
      { tool: "desktop.click", args: { target: "Seven" } },
      { tool: "desktop.click", args: { target: "@d5" } },
      { tool: "desktop.click", args: { elementId: "ed6" } },
      { tool: "desktop.fill", args: { target: "Search", text: "edition", submit: true } },
      { tool: "desktop.scroll", args: { to: "Windows info" } },
    ],
    {},
  );
  assert.deepEqual(steps[0], { op: "launch", app: "calc" });
  assert.deepEqual(steps[1], { op: "clickRef", ref: "Seven" });
  assert.equal(steps[2].ref, "@d5");
  assert.equal(steps[3].ref, "@d6");
  assert.equal(steps[4].op, "fillRef");
  assert.equal(steps[5].op, "key"); // submit:true presses Enter right after the fill
  assert.deepEqual(steps[6], { op: "scrollTo", target: "Windows info", app: "@last" });
  const last = steps[steps.length - 1];
  assert.equal(last.op, "snapshot");
  assert.equal(last.app, "@last");
  assert.equal(last.disableDiffing, true);
  assert.ok(last.maxDepth >= 9, "store apps nest page content 6-8 levels down");
  assert.deepEqual(owner, [0, 1, 2, 3, 4, 4, 5, -1]);
});

test("desktop actions on a known app target it first; desktop.read passes its query to the closing read", () => {
  const { steps } = toWorkerSteps([{ tool: "desktop.read", args: { query: "Edition" } }], { app: "Settings" });
  assert.deepEqual(steps[0], { op: "app", title: "Settings" });
  assert.equal(steps[steps.length - 1].query, "Edition");
  assert.ok(isDesktopTool("desktop.scroll"));
  assert.ok(!isDesktopTool("desktop.clickRef"), "browser UIA fallback tools are not panel desktop tools");
});

test("a batch that stops early marks the rest skipped and still reads the app", async () => {
  const calls = [];
  const worker = {
    async call(op, payload) {
      calls.push(op);
      if (op === "batch") return { ok: false, failedStep: 1, code: "NOT_FOUND", error: "NOT_FOUND: nothing named 'Nine'", results: [{ ok: false, code: "NOT_FOUND", error: "NOT_FOUND" }] };
      if (op === "snapshot") return { ok: true, windowTitle: "Calculator", totalCount: 30, elements: [{ ref: "@d1", role: "Button", name: "Seven" }], texts: ["Display is 0"] };
      return { ok: true };
    },
  };
  const out = await runDesktopActions(worker, [{ tool: "desktop.click", args: { target: "Nine" } }, { tool: "desktop.click", args: { target: "Equals" } }], { app: "calc", fresh: true });
  assert.equal(calls[0], "stop", "a new run clears an old Stop first");
  assert.equal(out.ok, false);
  assert.equal(out.results[0].verdict, "NOT_FOUND");
  assert.equal(out.results[1].verdict, "skipped");
  assert.match(out.snapshotText, /Seven/);
});

test("the planner sees desktop tools, the app's controls, and no empty browser page on an app task", () => {
  assert.match(DESKTOP_TOOLS_DOC, /desktop\.launch/);
  assert.match(DESKTOP_TOOLS_DOC, /desktop\.scroll/);
  assert.match(DESKTOP_TOOLS_DOC, /Never guess a value/);
  const prompt = formatStepUserPrompt({
    task: "Open Calculator and compute 7+2",
    step: 2,
    tools: DESKTOP_TOOLS_DOC,
    perception: { url: "desktop://calc", title: "calc", elements: [], text: "", desktopOnly: true, desktopApp: "calc", desktopSnapshot: '- Button "Seven" [@d1]' },
    history: [],
  });
  assert.match(prompt, /DESKTOP APP \(calc\)/);
  assert.match(prompt, /Button "Seven" \[@d1\]/);
  assert.doesNotMatch(prompt, /CURRENT PAGE/);
  assert.match(buildDecisionSystemPrompt({}), /Windows desktop apps/);
});

test("bridge: desktop endpoints, desktop tools on Windows, and no done:true before the app was used", () => {
  const bridge = src("src/daemon/acp-bridge.js");
  for (const ep of ["/os/desktop-warm", "/os/desktop-stop", "/os/desktop-observe", "/os/desktop-run"]) assert.ok(bridge.includes(ep), ep);
  assert.match(bridge, /process\.platform === "win32" \? `\$\{baseDoc\}\\n\$\{DESKTOP_TOOLS_DOC\}` : baseDoc/);
  assert.match(bridge, /isPrematureDesktopDone/);
  assert.match(bridge, /body\.command === "agent\.run" \? 300000 : 90000/);
});

test("side panel: app tasks skip the page, open the named app up front, batch desktop actions, and Stop reaches the worker", () => {
  const bg = src("extension/background.js");
  assert.match(bg, /function detectDesktopTask\(task\)/);
  assert.match(bg, /if \(desktopTask && intent\.kind === "qa"\) intent = \{ kind: "act" \};/);
  assert.match(bg, /if \(run\.desktop\.only\) \{/);
  assert.match(bg, /\/os\/desktop-run/);
  assert.match(bg, /\/os\/desktop-stop/);
  assert.match(bg, /\/os\/desktop-warm/);
  assert.match(bg, /const nav = run\.desktop\.active \? null : parseNavigationIntent\(task\);/);
  // No raw control characters (a stray \b once turned a regex into a literal backspace).
  assert.ok(!bg.includes("\x08"), "background.js holds a raw backspace character");
});

test("worker: a background-opened store app is read through its separate content window", () => {
  const ps = src("src/os/win32-uia-worker.ps1");
  assert.match(ps, /public static IntPtr DetachedCoreWindow\(IntPtr frame\)/);
  assert.match(ps, /function Get-UiaWindowElement\(\[IntPtr\]\$h\)/);
  assert.match(ps, /try \{ return Get-UiaWindowElement \$lh \} catch \{\}/);
  // Either half of a background store app (cloaked frame or its content window) counts as open, so
  // the agent never launches a second copy and clicks into its empty window.
  assert.match(ps, /public static bool IsLiveAppWindow\(IntPtr h\)/);
  assert.equal((ps.match(/-not \[UniversalNativeInput\]::IsLiveAppWindow\(/g) || []).length, 2);
  // Virtualized pages: scrollTo pages through until the name exists.
  assert.match(ps, /\$sp\.Scroll\(\[System\.Windows\.Automation\.ScrollAmount\]::NoAmount, \[System\.Windows\.Automation\.ScrollAmount\]::LargeIncrement\)/);
  // A query read includes off-screen text and the value after each matching label.
  assert.match(ps, /\$textCap = if \(\$hasQuery\) \{ 400 \} else \{ 40 \}/);
});

test("a closed target app is reopened by name before anything runs, never swapped for another app", async () => {
  const batches = [];
  const worker = {
    async call(op, payload) {
      if (op === "batch") {
        batches.push(payload.steps.map((s) => s.op));
        if (batches.length === 1) return { ok: false, failedStep: 1, code: "NO_TARGET_WINDOW", results: [{ ok: false, code: "NO_TARGET_WINDOW" }] };
        return { ok: true, results: [{ ok: true }, { ok: true }, { ok: true, windowTitle: "Settings", totalCount: 20, elements: [{ ref: "@d1", role: "ListItem", name: "System" }] }] };
      }
      return { ok: true };
    },
  };
  const out = await runDesktopActions(worker, [{ tool: "desktop.click", args: { target: "System" } }], { app: "Settings" });
  assert.deepEqual(batches, [["app", "clickRef", "snapshot"], ["launch", "clickRef", "snapshot"]]);
  assert.equal(out.ok, true);
  assert.match(out.snapshotText, /System/);
});

test("Stop pressed on the desktop pill ends the batch without another read and is reported as stopped", async () => {
  const ops = [];
  const worker = {
    async call(op) {
      ops.push(op);
      if (op === "batch") return { ok: false, failedStep: 2, code: "STOPPED_BY_USER", results: [{ ok: true }, { ok: false, code: "STOPPED_BY_USER" }] };
      if (op === "stopState") return { ok: true, stopped: true };
      return { ok: true };
    },
  };
  const out = await runDesktopActions(worker, [{ tool: "desktop.click", args: { target: "One" } }, { tool: "desktop.click", args: { target: "Two" } }], { app: "calc" });
  assert.equal(out.stopped, true);
  assert.ok(!ops.includes("snapshot"), "no further reading after Stop");
  const { desktopStopState } = await import("../src/os/panel-desktop.js");
  assert.deepEqual(await desktopStopState(worker), { ok: true, stopped: true });
});

test("worker: '@last' never falls back to the app in front; Stop is readable after its 10 s hold", () => {
  const ps = src("src/os/win32-uia-worker.ps1");
  const fn = ps.slice(ps.indexOf("function Get-UiaTargetWindow"), ps.indexOf("function Get-UiaTargetWindow") + 1200);
  assert.match(fn, /NEVER fall back to the app in front[\s\S]*?return \$null\r?\n  \}/);
  assert.doesNotMatch(fn.slice(0, fn.indexOf("return $null")), /\$appFilter = ""/);
  assert.match(ps, /public static int StopTick\(\)/);
  assert.match(ps, /"stopState" \{/);
  const bg = src("extension/background.js");
  assert.match(bg, /function watchDesktopStop\(run, bridgeUrl\)/);
  assert.match(bg, /\/os\/desktop-stopped/);
  assert.match(bg, /if \(out\?\.stopped && !run\.stopped\)/);
  assert.match(src("src/daemon/acp-bridge.js"), /urlPath === "\/os\/desktop-stopped"/);
});

test("worker: a store app Windows suspended in the background is resumed before it is read or used", () => {
  const ps = src("src/os/win32-uia-worker.ps1");
  assert.match(ps, /public interface IAgatePackageDebugSettings/);
  assert.match(ps, /public static bool ResumeIfSuspended\(IntPtr h\)/);
  // Suspended apps answer no message: detected with a direct WM_NULL probe, not IsWindowHung.
  assert.match(ps, /if \(content == IntPtr\.Zero \|\| !Unresponsive\(content, 80\)\) return false;/);
  assert.match(ps, /function Get-UiaWindowElement\(\[IntPtr\]\$h\) \{\r?\n  \[void\]\[UniversalNativeInput\]::ResumeIfSuspended\(\$h\)/);
});

test("worker: drop-down lists report their current choice (Selection pattern, then a child text)", () => {
  const ps = src("src/os/win32-uia-worker.ps1");
  assert.match(ps, /if \(\[string\]::IsNullOrEmpty\(\$val\) -and \$role -eq "ComboBox" -and -not \$c\.IsOffscreen\) \{/);
  assert.match(ps, /\$sel = @\(\$sp\.Current\.GetSelection\(\)\)/);
});

test("a fill whose Enter a store app refuses in the background counts as done, with how to go on", async () => {
  const { runDesktopActions, toWorkerSteps } = await import("../src/os/panel-desktop.js");
  const { submits, steps } = toWorkerSteps([{ tool: "desktop.fill", args: { target: "Search box", text: "mouse pointer", submit: true } }], { app: "Settings" });
  assert.equal(steps[submits.values().next().value].op, "key");
  const worker = {
    async call(op) {
      if (op === "batch") {
        return { ok: false, failedStep: 3, code: "BACKGROUND_UNAVAILABLE", error: "keyboard input needs the target window in front", results: [{ ok: true }, { ok: true }, { ok: false, code: "BACKGROUND_UNAVAILABLE" }] };
      }
      return { ok: true, elements: [{ ref: "@d1", role: "ListItem", name: "Mouse pointer size" }], totalCount: 20, windowTitle: "Settings" };
    },
  };
  const out = await runDesktopActions(worker, [{ tool: "desktop.fill", args: { target: "Search box", text: "mouse pointer", submit: true } }], { app: "Settings" });
  assert.equal(out.results[0].ok, true);
  assert.match(out.results[0].verdict, /Enter could not be pressed in the background/);
});
