/**
 * Desktop (Windows app) control for the side-panel agent.
 *
 * The model plans `desktop.*` actions; every action of one decision runs in ONE worker round trip
 * (`batch`), and the same trip ends with a fresh snapshot of the app, so the next decision sees the
 * result without a second call. Targets are control names ("Save", "Seven") or `@dN` refs; the worker
 * verifies each action (ok:false + a code when it did not happen).
 */
import { spawn } from "node:child_process";
import { formatDesktopSnapshot } from "../browser/snapshot.js";
import { createComputerUseTools, parseKeyChord } from "./computer-use.js";

export const DESKTOP_TOOLS_DOC = [
  "- WINDOWS APPS (desktop.*): only for installed Windows apps (Calculator, Notepad, File Explorer, Settings, Paint, Word…), never for websites. They run in the background without taking the user's screen.",
  '- desktop.launch({ app, file? }): Open or attach to an app ("calc", "notepad", "File Explorer"). Its controls come back in DESKTOP APP. file: a full path to open in it (a document in "Excel"/"Word", a folder in "File Explorer"); that file\'s window becomes the target. Only file (no app): it opens in its default app. NOT_INSTALLED: that app is not on this PC; use another one.',
  '- desktop.click({ target }): Click a control by its name ("Seven", "Save") or @dN ref from DESKTOP APP.',
  '- desktop.fill({ target, text, submit?: false }): Put text into an edit box (name or @dN); submit:true presses Enter (not in store apps: there, fill and then click the suggestion or button).',
  '- desktop.key({ key }): Key or chord ("Enter", "Escape", "Ctrl+S").  desktop.type({ text }): Type at the focused control. Store apps (Calculator, Settings) refuse background keys: use desktop.click / desktop.fill by name there.',
  '- File Explorer shows the folder under "Folder:" (full names, types, sizes, dates): read it there. Rename: desktop.fill the item (target "notes", text "notes-old.txt"). New folder: desktop.key Ctrl+Shift+N, then desktop.type its name, then desktop.key Enter (its New menu opens out of view).',
  '- Excel shows the sheet\'s cells under "Cells:" (row numbers, column letters): read values there; no scrolling or Name Box needed.',
  '- Office in the background: Excel: desktop.fill a cell by its name ("B6", text "=SUM(B2:B5)") or click it, then desktop.type/key (Enter, Tab, arrows) work; Word: desktop.key Ctrl+End then desktop.type text and Enter add text at the cursor. desktop.key Ctrl+S saves in Excel, Word and PowerPoint.',
  '- desktop.scroll({ to }): Bring a control or text into view by name ("About", "Windows specifications"), or "end" / "top". Use it for anything below the visible part of a page; clicking a Pane does not scroll.',
  '- desktop.visualAct({ instruction, app? }): FIRST CHOICE when optional local Dexter-1 0.8B is installed — pixel-level click/drag on Windows & Electron apps (auto GPU -> CPU fallback). Fall back to UIA desktop.click/desktop.fill if unavailable or for bulk background text entry.',
  '- desktop.wait({ text, timeoutMs?: 8000 }): Wait until text appears in the app.  desktop.read({ query? }): Fresh controls and text of the app.',
  '- A value you need but do not see in DESKTOP APP (an edition, a version, a total): desktop.read({ query: "<its label>" }) searches the whole page, off-screen too, and returns the label with the value after it. Never guess a value.',
  '- Optional app on any desktop.* action ({ app: "Notepad" }) switches the target window. Batch several desktop.* actions in one `actions` array (e.g. click Seven, Plus, Two, Equals) — they run in one trip.',
].join("\n");

const SNAPSHOT_NODES = 80;
// The target window is not there (closed by the user, crashed).
const GONE_CODES = new Set(["NO_TARGET_WINDOW", "WINDOW_NOT_FOUND", "TARGET_GONE"]);
// Store apps (Settings, Calculator) nest their page content 6-8 levels down: depth 5 shows only the
// title bar and the navigation. Depth 9 reads the whole page in ~0.25 s.
const SNAPSHOT_DEPTH = 9;

/** The part of a window title that names an opened file or folder: "C:\\a\\Budget.xlsx" -> "Budget". */
export function fileWindowName(file) {
  const leaf = String(file).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(file);
  return leaf.replace(/\.[a-z0-9]{1,5}$/i, "");
}

/** Turn desktop.* actions into worker batch steps; owner[i] = the action that produced step i. */
export function toWorkerSteps(actions, { app = "", fresh = false } = {}) {
  const steps = [];
  const owner = [];
  // Indexes of the Enter steps that submit a fill: optional, see runDesktopActions.
  const submits = new Set();
  let current = String(app || "");
  let targeted = false;
  const push = (step, idx) => {
    steps.push(step);
    owner.push(idx);
  };
  actions.forEach((action, idx) => {
    const tool = String(action?.tool || "");
    const args = action?.args && typeof action.args === "object" ? action.args : {};
    const target = String(args.target ?? args.elementId ?? args.ref ?? args.name ?? "").trim();
    const ref = /^e?d\d+$/i.test(target.replace(/^@/, "")) ? `@${target.replace(/^@/, "").replace(/^e(?=d\d)/i, "")}` : target;
    const wantApp = String(args.app || "").trim();
    if (tool === "desktop.launch") {
      const file = String(args.file ?? args.path ?? "").trim();
      // Only a file: it opens in its default app (the worker starts the file itself).
      const launchApp = wantApp || String(args.name || args.target || "").trim() || (file ? "default app" : "");
      if (!launchApp) return;
      push({ op: "launch", app: launchApp, ...(file ? { file } : {}) }, idx);
      // A file opens in its own window, titled by the file (or folder) name: later steps go to that
      // window, never to another window of the same app the user has open.
      current = file ? fileWindowName(file) : launchApp;
      targeted = true;
      return;
    }
    if ((wantApp && wantApp !== current) || (!targeted && (wantApp || current))) {
      push({ op: "app", title: wantApp || current }, idx);
      current = wantApp || current;
      targeted = true;
    }
    if (tool === "desktop.click") push({ op: "clickRef", ref }, idx);
    else if (tool === "desktop.fill") {
      push({ op: "fillRef", ref, text: String(args.text ?? "") }, idx);
      if (args.submit) {
        submits.add(steps.length);
        push({ op: "key", ...parseKeyChord("Enter") }, idx);
      }
    } else if (tool === "desktop.key") push({ op: "key", ...parseKeyChord(String(args.key || "Enter")) }, idx);
    else if (tool === "desktop.type") push({ op: "type", text: String(args.text ?? "") }, idx);
    else if (tool === "desktop.scroll") push({ op: "scrollTo", target: String(args.to ?? args.target ?? args.direction ?? "end"), app: "@last" }, idx);
    else if (tool === "desktop.wait") push({ op: "wait", app: "@last", text: String(args.text ?? ""), timeoutMs: Math.min(30000, Number(args.timeoutMs) || 8000) }, idx);
    else if (tool === "desktop.read") {
      /* the closing snapshot reads the app; a query narrows it */
    }
  });
  const query = actions.find((a) => a?.tool === "desktop.read")?.args?.query || "";
  // The closing read: full (not a diff), so the model always sees the whole current state.
  steps.push({ op: "snapshot", app: current && !targeted ? current : "@last", query: String(query), maxNodes: SNAPSHOT_NODES, maxDepth: SNAPSHOT_DEPTH, disableDiffing: true });
  owner.push(-1);
  return { steps, owner, submits, app: current, fresh };
}

export function isDesktopTool(tool) {
  return /^desktop\.(launch|click|fill|key|type|wait|read|scroll|visualAct)$/.test(String(tool || ""));
}

/**
 * Run one decision's desktop actions. Returns per-action results, the app's fresh snapshot (text
 * for the model) and the current app.
 */
export async function runDesktopActions(worker, actions, { app = "", fresh = false } = {}) {
  const t0 = Date.now();
  if (fresh) await worker.call("stop", { clear: true }, 4000).catch(() => {});
  // Handle desktop.visualAct actions (optional Dexter-1 0.8B pixel-level mouse/drag on canvas/Electron apps)
  const hasVisual = actions.some((a) => a?.tool === "desktop.visualAct");
  if (hasVisual) {
    const cu = createComputerUseTools({ worker });
    const visualTool = cu.tools.find((t) => t.name === "os.visualAct");
    const perAction = [];
    let currentApp = String(app || "");
    for (const action of actions) {
      if (action?.tool === "desktop.visualAct") {
        const a = action.args || {};
        const targetApp = String(a.app || currentApp || "").trim();
        const vr = await visualTool.handler({
          instruction: String(a.instruction || ""),
          app: targetApp,
          mode: String(a.mode || "auto"),
        });
        perAction.push(vr?.ok ? { ok: true, verdict: "confirmed", ...vr } : { ok: false, verdict: vr?.code || "error", error: vr?.error || "visualAct failed" });
        if (targetApp) currentApp = targetApp;
      } else {
        const single = await runDesktopActions(worker, [action], { app: currentApp, fresh: false });
        perAction.push(single.results?.[0] || { ok: single.ok, verdict: single.ok ? "confirmed" : "error", error: single.error });
        if (single.app) currentApp = single.app;
      }
    }
    const snap = await worker.call("snapshot", { app: currentApp || "@last", maxNodes: SNAPSHOT_NODES, maxDepth: SNAPSHOT_DEPTH, disableDiffing: true }, 15000).catch(() => null);
    const ok = perAction.every((r) => r?.ok !== false);
    return {
      ok,
      stopped: false,
      results: perAction,
      app: currentApp,
      windowTitle: snap?.windowTitle || "",
      snapshotText: snap && snap.ok !== false ? formatDesktopSnapshot(snap) : "",
      ms: Date.now() - t0,
    };
  }
  const { steps, owner, submits, app: nextApp } = toWorkerSteps(actions, { app });
  const runBatch = async () => {
    try {
      return await worker.call("batch", { steps, delivery: "background" }, 45000);
    } catch (err) {
      return { ok: false, error: err.message, results: [] };
    }
  };
  let res = await runBatch();
  // The app was closed since the last step (or crashed): reopen it by name and run the actions again.
  // Only when nothing has run yet (the targeting step itself failed), so no action is repeated.
  if (res?.ok === false && res.failedStep === 1 && steps[0]?.op === "app" && GONE_CODES.has(String(res.code || res.results?.[0]?.code || ""))) {
    steps[0] = { op: "launch", app: steps[0].title };
    res = await runBatch();
  }
  const results = Array.isArray(res?.results) ? res.results : [];
  const perAction = actions.map(() => ({ ok: true, verdict: "confirmed" }));
  results.forEach((r, i) => {
    const idx = owner[i];
    if (idx < 0 || idx === undefined) return;
    if (r?.ok === false) perAction[idx] = { ok: false, verdict: r.code || "error", code: r.code, error: r.error };
    // What the step had to do differently (a dialog the app opened first, a rebuilt control found by
    // name, Office input done through the app's automation): the model plans with it.
    else if (r?.note || r?.reResolved || r?.did) perAction[idx] = { ok: true, verdict: `confirmed: ${r.note || r.reResolved || r.did}` };
  });
  // A fill whose text went in but whose Enter could not be pressed (store apps such as Settings
  // refuse keys in the background) did its part: say so, and how to go on, instead of "failed".
  const failedIdx = res?.failedStep ? res.failedStep - 1 : -1;
  if (submits.has(failedIdx) && String(res.code || results[failedIdx]?.code || "") === "BACKGROUND_UNAVAILABLE") {
    perAction[owner[failedIdx]] = {
      ok: true,
      verdict: "confirmed: the text is in the box, but Enter could not be pressed in the background (this app refuses background keys). Click a suggestion or the app's search/submit button instead.",
    };
  }
  // The batch itself broke (the worker threw, timed out or died) before it reported every step: an
  // action with no result of its own did not demonstrably happen. Never call it "confirmed".
  if (res?.ok === false && !res?.failedStep) {
    const reported = new Set(results.map((_, i) => owner[i]).filter((idx) => idx >= 0));
    actions.forEach((_, idx) => {
      if (!reported.has(idx)) perAction[idx] = { ok: false, verdict: res.code || "error", code: res.code, error: res.error || "the step did not report a result" };
    });
  }
  // Steps never reached after a failure did not happen.
  if (res?.failedStep) {
    const failedOwner = owner[res.failedStep - 1];
    actions.forEach((_, idx) => {
      if (failedOwner >= 0 && idx > failedOwner) perAction[idx] = { ok: false, verdict: "skipped", error: "not run: an earlier step failed" };
    });
  }
  const stopped = res?.code === "STOPPED_BY_USER" || results.some((r) => r?.code === "STOPPED_BY_USER");
  let snapshot = results.length === steps.length ? results[results.length - 1] : null;
  if ((!snapshot || snapshot.ok === false) && !stopped) {
    // The batch stopped early: still show the model where things stand, in ITS app (by name, so a
    // closed window is never swapped for whatever app the user has in front).
    snapshot = await worker.call("snapshot", { app: nextApp || "@last", maxNodes: SNAPSHOT_NODES, maxDepth: SNAPSHOT_DEPTH, disableDiffing: true }, 15000).catch(() => null);
  }
  // A window that just opened is often still building its UI: Calculator's first snapshot holds only
  // its "System" menu. Planning on that makes the model guess (and fail) control names, so read
  // again until the controls are there (or 3 s pass).
  if (!stopped && steps.some((s) => s.op === "launch" || s.op === "app")) {
    // totalCount: every control the read found, before a query filtered them.
    const count = (s) => Number(s?.totalCount ?? (Array.isArray(s?.elements) ? s.elements.length : 0)) || 0;
    const query = steps[steps.length - 1]?.query || "";
    const until = Date.now() + 3000;
    // (Also when the first read failed: the window may not have been registered yet.)
    while (res?.ok !== false && (!snapshot || snapshot.ok === false || count(snapshot) < 5) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 200));
      // The exact window first (not a copy of the app the user opened), then the app by name.
      const read = (target) => worker.call("snapshot", { app: target, query, maxNodes: SNAPSHOT_NODES, maxDepth: SNAPSHOT_DEPTH, disableDiffing: true }, 8000).catch(() => null);
      let again = await read("@last");
      if ((!again || again.ok === false) && nextApp) again = await read(nextApp);
      if (again && again.ok !== false) snapshot = again;
    }
  }
  const ok = res?.ok !== false;
  // The window a launch attached to is titled by the app, not the file ("Media Player" for tone.wav),
  // or is a dialog the app opened first: later decisions must target THAT window by its title.
  const lastLaunch = results.filter((r, i) => steps[i]?.op === "launch" && r?.ok !== false && r?.window).pop();
  const followApp = lastLaunch && nextApp && !String(lastLaunch.window).toLowerCase().includes(String(nextApp).toLowerCase()) ? String(lastLaunch.window) : nextApp;
  return {
    ok,
    stopped,
    code: ok ? undefined : res?.code,
    error: ok ? undefined : res?.error,
    results: perAction,
    app: followApp,
    windowTitle: snapshot?.windowTitle || "",
    snapshotText: snapshot && snapshot.ok !== false ? formatDesktopSnapshot(snapshot) : "",
    ms: Date.now() - t0,
  };
}

/** Whether Stop was pressed (desktop pill, Ctrl+Alt+Esc, the side panel) since this run began. */
export async function desktopStopState(worker) {
  const r = await worker.call("stopState", {}, 4000).catch(() => null);
  return { ok: Boolean(r), stopped: Boolean(r?.stopped) };
}

/** Current controls of an app (or of the window Agate last used). */
export async function observeDesktop(worker, app = "") {
  const snap = await worker.call("snapshot", { app: app || "@last", maxNodes: SNAPSHOT_NODES, maxDepth: SNAPSHOT_DEPTH, disableDiffing: true }, 15000).catch((err) => ({ ok: false, error: err.message }));
  if (!snap || snap.ok === false) return { ok: false, error: snap?.error || "no snapshot", snapshotText: "" };
  return { ok: true, windowTitle: snap.windowTitle || "", snapshotText: formatDesktopSnapshot(snap) };
}

/**
 * Stop every Agate desktop worker now, even one busy in a long batch (its queue would make a normal
 * "stop" command wait for the batch). Writes the shared stop tick directly, like Ctrl+Alt+Esc.
 */
export function requestSharedStop() {
  if (process.platform !== "win32") return Promise.resolve(false);
  const ps = [
    "$m = [System.IO.MemoryMappedFiles.MemoryMappedFile]::CreateOrOpen('Local\\AgateInjectTick', 16)",
    "$v = $m.CreateViewAccessor()",
    "$t = [Environment]::TickCount; if ($t -eq 0) { $t = 1 }",
    "$v.Write(4, [int]$t); $v.Dispose(); $m.Dispose()",
  ].join("\n");
  return new Promise((resolve) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")], { stdio: "ignore", windowsHide: true });
    child.on("exit", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
}
