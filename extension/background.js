/**
 * Agate MV3 Service Worker.
 *
 * Drives browser tabs via Fast DOM (`content.js`) or on-demand `chrome.debugger` CDP `Input.*`,
 * powered by auto-detected local ACP & CLI agents (`http://127.0.0.1:49200`):
 * OpenCode, Antigravity (ACP), Claude Code, Codex, Pi Agent, and Grok CLI.
 * Also hosts the Live Extension Relay client so terminal coding agents (`agate mcp` / `agate ext`)
 * can control your real logged-in Chromium tabs seamlessly.
 */
const DEFAULT_BRIDGE_URL = "http://127.0.0.1:49200";
// A final answer that gives up on part of the task (see the agent loop's one-time push back).
const ANSWER_GAP = /\b(?:does not|doesn't|did not|didn't|could not|couldn't|cannot|can't|unable to|no longer|not (?:yet )?(?:been )?(?:include|provide|list|mention|show|found|available|exist|retriev|visible|display|confirm|verif|load|select|appl|complet|sort)\w*|(?:isn't|aren't|wasn't|weren't|haven't|hasn't) (?:yet )?(?:been )?(?:shown|visible|display|listed|loaded|select|appl|complet|set|found|confirm|verif|available)\w*|found no|no results|still needs?|I (?:haven't|have not)|(?:don't|do not) (?:include|list|show|mention|contain|have)\w*|no [^.\n]{0,140}?(?:was|were) found|none (?:was |were )?found|not on (?:this|the) page)\b/i;
const DEFAULT_PROVIDER = "opencode";
const DEFAULT_MODEL = "opencode/deepseek-v4.1-flash-free";
const DEFAULT_EFFORT = "low";

// A tab without Agate's page script (opened before the extension was reloaded, or a document that
// replaced it) gets it injected once and the message sent again, for every message, not only actions:
// otherwise a run that switched to such a tab saw a blank page and then failed with "Receiving end
// does not exist".
async function sendTabMessage(tabId, message, timeoutMs = 8000) {
  try {
    return await sendTabMessageOnce(tabId, message, timeoutMs);
  } catch (err) {
    if (message?.type === "UA_PING" || !/Receiving end does not exist|Could not establish connection/i.test(err?.message || "")) throw err;
    const ready = await ensureContentScript(tabId).catch(() => ({ restricted: true }));
    if (ready.restricted || ready.blocked) throw err;
    return sendTabMessageOnce(tabId, message, timeoutMs);
  }
}

function sendTabMessageOnce(tabId, message, timeoutMs = 8000) {
  // The deadline travels with the message: if the page is frozen (native dialog, hung script) the
  // message must expire instead of running late after we already reported failure.
  if (message && typeof message === "object" && !message.deadline) message = { ...message, deadline: Date.now() + timeoutMs };
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Tab ${tabId} did not respond to ${message?.type || "message"} within ${timeoutMs}ms`));
    }, timeoutMs);
    chrome.tabs.sendMessage(tabId, message).then(
      (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// The Q&A model's marker (QA_NEEDS_BROWSING in src/brains/prompt.js), or an answer that says the
// open page lacks it and something else must be visited.
function needsBrowsing(text) {
  const t = String(text || "").trim();
  if (/^\W{0,3}NEEDS_BROWSING\b/.test(t)) return true;
  return t.length < 900 &&
    /\b(?:not|no|nothing|none)\b[^.\n]{0,80}\b(?:on|in|from) (?:the |this )?(?:current|provided|open|given)? ?(?:page|tab|homepage|screen)\b/i.test(t) &&
    /\b(?:you would need to|you'd need to|need to (?:navigate|go|search|visit|open)|navigate to|search (?:for|on)|visit)\b/i.test(t);
}

function classifyIntent(task, tabUrl = "") {
  const t = String(task || "").trim();
  const u = String(tabUrl || "").trim();
  if (/^(clear|remove|hide)\s+(all\s+)?highlight/i.test(t)) return { kind: "clear_highlights" };
  if (/^(highlight|mark|spot|show all elements|show everything on screen)/i.test(t)) {
    const rest = t
      .replace(/^(highlight|mark|spot)\s*(everything|all(\s+elements)?(\s+on\s+(this\s+)?(screen|page))?)?\s*(about|matching|for|with)?\s*/i, "")
      .trim();
    const isAll = !rest || /^(everything|all|screen|page|this page|this screen)$/i.test(rest);
    return { kind: "highlight", mode: isAll ? "all" : "query", query: isAll ? "" : rest };
  }
  // Standalone "copy all content on this page/screen" (without pasting/opening another tab):
  // bypasses CSS user-select:none / oncopy blockers immediately in 1 step!
  if (
    /^(?:please\s+|can you\s+)?copy\s+(?:all\s+)?(?:the\s+)?(?:content|text|everything|page|screen)(?:\s+(?:from|of|on)\s+(?:this\s+)?(?:page|screen|tab))?(?:\s+to\s+clipboard)?[.!]?$/i.test(t)
  ) {
    return { kind: "copy_page" };
  }
  // Natural conversational Q&A on the active tab:
  // "what should I reply?", "how many pages?", "extract key insights from this YouTube video", or pasted YouTube link summary
  const hasPastedYtUrl = /(?:youtube\.com\/(?:watch|shorts|live)|youtu\.be\/)/i.test(t);
  const isTabYtVideo = /(?:youtube\.com\/(?:watch\?[^\s#]*\bv=|shorts\/|live\/)|youtu\.be\/)/i.test(u);
  const isTabPdf = /\.pdf(?:[?#]|$)/i.test(u);
  const mentionsPdf = /\b(?:this|the)\s+(?:pdf|document|policy|contract|report)\b/i.test(t);
  const asksVideoAnalysis =
    /\b(summari[sz](?:e|ing|ation)|summary|insights?|takeaways?|key\s+points?|main\s+points?|bullet\s*points?|timestamps?|transcript|chapters?|explain|what\s+(?:is\s+this|happens?|is\s+happening|did\s+they\s+say)|tl;?dr|highlights?|notes?|overview|recap|breakdown|e?xtract)\b/i.test(t);
  const explicitExecuteVerb =
    /\b(click|press|fill|type|submit|select|open|scroll|go to|navigate|sign in|log in|buy|search|filter|compose|delete|archive|star|check|uncheck|send it|send the|new tab|switch tab|paste|enter|wait|subscribe|like|dislike|comment|post|share|skip|pause|play|upload|download)\b/i.test(t);
  const isYouTubeInsightRequest = (hasPastedYtUrl || isTabYtVideo) && (asksVideoAnalysis || /\bthis\s+video\b/i.test(t)) && !explicitExecuteVerb;
  const isPdfQuestion = (isTabPdf || mentionsPdf) && !explicitExecuteVerb;
  const isAdvisoryOrDraftQuestion =
    isYouTubeInsightRequest ||
    isPdfQuestion ||
    /\b(what should i (?:reply|say|write|respond|do)|how should i (?:reply|respond|do this|print)|how do i (?:print|save|export|do)|how many pages|draft a reply|suggest a reply|give me a reply|transcript of (?:pages?|this video)|summari[sz]e (?:pages?|this video)|e?xtract (?:the )?(?:\d+\s+)?(?:key\s+)?(?:insights?|takeaways?|highlights?|transcript)|give me (?:the )?(?:\d+\s+)?(?:most\s+important\s+|key\s+|short\s+)?(?:insights?|takeaways?|bullet\s*points?|points?|summary))\b/i.test(t);
  if (isAdvisoryOrDraftQuestion && !explicitExecuteVerb) return { kind: "qa" };

  const hasActionVerb =
    /\b(click|press|fill|type|submit|select|open|scroll|go to|navigate|sign in|log in|buy|search|filter|compose|reply|delete|archive|star|check|uncheck|send|new tab|switch tab|copy|paste|enter|wait|answer)\b/i.test(t);
  const isQuestion =
    /^(what|who|why|when|where|how|explain|summari[sz]e|describe|read|list|tell me|give me|is there|does this|can you read)\b/i.test(t) ||
    /\?$/.test(t);
  if (isQuestion && !hasActionVerb) return { kind: "qa" };
  return { kind: "act" };
}

// Windows-app tasks ("open Calculator and work out 17*23", "rename report.txt in File Explorer"):
// the agent drives the app with desktop.* tools. The page is only observed when the task also
// mentions it (copying page text into Notepad, ...).
// [pattern, app to open]. Only names that mean the Windows app: "paint" alone is a web search for
// paint as often as it is the app, so it needs "MS Paint", "Paint app", "open Paint"...
const DESKTOP_APPS = [
  [/\b(?:calculator|calc)(?: app)?\b/i, "calc"],
  [/\bnotepad\b/i, "notepad"],
  [/\b(?:ms ?paint|microsoft paint|paint app|(?:open|in|launch|start|using) paint)\b/i, "mspaint"],
  [/\bfile explorer\b|\bwindows explorer\b/i, "File Explorer"],
  [/\b(?:windows settings|settings app|pc settings)\b/i, "Settings"],
  [/\bcontrol panel\b/i, "Control Panel"],
  [/\btask manager\b/i, "Task Manager"],
  [/\bwordpad\b/i, "wordpad"],
  [/\bsnipping tool\b/i, "Snipping Tool"],
  [/\bsticky notes\b/i, "Sticky Notes"],
  [/\bcharacter map\b/i, "Character Map"],
  [/\b(?:clock app|alarms (?:&|and) clock)\b/i, "Clock"],
  // "in Word" only with a capital W ("in a word" stays prose); a .docx/.xlsx/.pptx file names its app.
  [/\b(?:[Mm]icrosoft [Ww]ord|MS [Ww]ord|ms word|[Ww]ord app)\b|\b(?:in|open|using|with|launch|start|into) Word\b|\.docx?\b/, "Word"],
  [/\b(?:microsoft excel|ms excel|excel app|(?:in|open|using|with|launch|start|into) excel)\b|\.(?:xlsx|xlsm|xls)\b/i, "Excel"],
  [/\b(?:microsoft powerpoint|powerpoint app|(?:in|open|using|with|launch|start|into) powerpoint)\b|\.pptx?\b/i, "PowerPoint"],
  [/\bvlc\b/i, "vlc"],
  [/\b(?:outlook app|new outlook)\b/i, "Outlook"],
  [/\bonenote\b/i, "OneNote"],
  [/\b(?:windows terminal|command prompt)\b/i, "Terminal"],
  [/\b(?:photos app|media player|sound recorder)\b/i, ""],
];
const DESKTOP_HINT_RE = /\b(on my (?:computer|pc|laptop|desktop)|desktop app|windows app|in windows|my (?:documents|downloads|desktop) folder|this pc)\b/i;
const PAGE_HINT_RE = /\b(?:this|the current|the open) (?:page|tab|site|website|article|video|email)\b|\bfrom (?:the )?(?:page|browser|website|web)\b|https?:\/\/|\bwww\./i;
// A web task that merely mentions an app's name ("use an online calculator", "search Amazon for
// paint brushes"): the browser is the place, unless the task explicitly says app/Windows.
const WEB_HINT_RE = /\b(?:online|website|web ?site|web ?page|in (?:the )?browser|search (?:the )?web|google|bing|amazon|youtube|wikipedia|reddit|[a-z0-9-]+\.(?:com|org|net|io|dev|ai|co|edu|gov|app)\b)/i;
const EXPLICIT_APP_RE = /\b(?:app|application|windows|desktop|on my (?:computer|pc|laptop))\b/i;

function detectDesktopTask(task) {
  const t = String(task || "");
  const hit = DESKTOP_APPS.find(([re]) => re.test(t));
  if (!hit && !DESKTOP_HINT_RE.test(t)) return null;
  // A web task, or one about the open page ("the mortgage calculator on this page"), unless it says
  // app/Windows explicitly. (The desktop tools stay available to the model either way.)
  if ((WEB_HINT_RE.test(t) || PAGE_HINT_RE.test(t)) && !EXPLICIT_APP_RE.test(t)) return null;
  return { app: hit ? hit[1] : "", file: hit ? taskFilePath(t) : "", pageNeeded: PAGE_HINT_RE.test(t) };
}

/** A Windows path the task names ("open C:\\Reports\\Q3.xlsx in Excel"): quoted, or up to the next space. */
function taskFilePath(t) {
  const m = String(t || "").match(/"([A-Za-z]:[\\/][^"]+)"|'([A-Za-z]:[\\/][^']+)'|([A-Za-z]:[\\/][^\s"'<>|,;]*)/);
  if (!m) return "";
  return (m[1] || m[2] || m[3]).replace(/[.,;:!?)]+$/, "");
}

function isDesktopTool(tool) {
  return /^desktop\.(launch|click|fill|key|type|wait|read|scroll)$/.test(String(tool || ""));
}

function describeDesktopAction(action) {
  const a = action.args || {};
  const target = a.target || (a.elementId ? `@${a.elementId}` : "");
  if (action.tool === "desktop.launch") return [a.app || a.name || target || "", a.file || a.path || ""].filter(Boolean).join(" ");
  if (action.tool === "desktop.click") return target;
  if (action.tool === "desktop.fill") return target;
  if (action.tool === "desktop.key") return a.key || "";
  if (action.tool === "desktop.wait") return a.text || "";
  if (action.tool === "desktop.scroll") return a.to || a.target || "";
  return a.app || "";
}

/** Run one decision's desktop.* actions through the bridge; false when one of them failed. */
async function runDesktopGroup(run, group, { step, bridgeUrl, history, emitRunEvent }) {
  run.desktop.active = true;
  const t0 = performance.now();
  let out;
  try {
    const res = await fetch(`${String(bridgeUrl).replace(/\/+$/, "")}/os/desktop-run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: group, app: run.desktop.app, fresh: run.desktop.fresh }),
      signal: combineSignal(run.abortController.signal, 60000),
    });
    out = await res.json().catch(() => null);
  } catch (err) {
    if (run.stopped) return false;
    out = { ok: false, error: `Desktop control unavailable: ${err.message}`, results: [] };
  }
  run.desktop.fresh = false;
  watchDesktopStop(run, bridgeUrl);
  if (out?.app) run.desktop.app = out.app;
  if (out?.snapshotText) run.desktop.snapshot = out.snapshotText;
  const perMs = Math.round((performance.now() - t0) / Math.max(1, group.length));
  group.forEach((action, i) => {
    const r = out?.results?.[i] || (out?.ok ? { ok: true, verdict: "confirmed" } : { ok: false, verdict: "error", error: out?.error });
    // (A success can carry a note for the model, e.g. that a store app refused the Enter after a fill.)
    const verdict = r.ok ? r.verdict || "confirmed" : `${r.code || r.verdict || "error"}${r.error ? `: ${String(r.error).slice(0, 220)}` : ""}`;
    history.push({ step, tool: action.tool, args: action.args, verdict });
    emitRunEvent({
      type: "action",
      step,
      tool: action.tool,
      label: describeDesktopAction(action),
      actionMs: perMs,
      ok: r.ok,
      verdict: r.ok ? "confirmed" : r.code || r.verdict || "error",
      detail: `Tool: ${action.tool}\nArgs: ${JSON.stringify(action.args || {}, null, 2)}\nResult: ${JSON.stringify(r, null, 2)}${i === group.length - 1 && out?.windowTitle ? `\nWindow: ${out.windowTitle}` : ""}`,
    });
  });
  if (out?.stopped && !run.stopped) {
    // Stop was pressed on the desktop pill (or Ctrl+Alt+Esc): the whole run ends, not just this step.
    stopRun(null, "Stopped from the desktop pill");
    return false;
  }
  return out?.ok !== false;
}

/**
 * The desktop pill's Stop (and Ctrl+Alt+Esc) lives in the Windows worker, not in this extension:
 * poll it while the run thinks, so pressing it ends the run at once instead of the agent carrying on.
 * Started after the run's first desktop step, which clears any earlier Stop.
 */
function watchDesktopStop(run, bridgeUrl) {
  if (run.desktop.stopWatch) return;
  const base = String(bridgeUrl).replace(/\/+$/, "");
  let inFlight = false;
  run.desktop.stopWatch = setInterval(async () => {
    if (run.stopped || run.finished || currentRun !== run) {
      clearInterval(run.desktop.stopWatch);
      return;
    }
    if (inFlight) return;
    inFlight = true;
    try {
      const res = await fetch(`${base}/os/desktop-stopped`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const st = await res.json().catch(() => null);
      if (st?.stopped && !run.stopped && currentRun === run) stopRun(null, "Stopped from the desktop pill");
    } catch {
      /* bridge unreachable: the run's own calls will fail and end it */
    } finally {
      inFlight = false;
    }
  }, 600);
}

function buildLocalPageSummary(page) {
  const lines = [`${page.title || "Current page"}`, page.url];
  if (page.selection) lines.push("", `Selected text: "${page.selection}"`);
  if (page.headings?.length) {
    const unique = [...new Set(page.headings.map((h) => h.text))].slice(0, 8);
    lines.push("", "Key sections:", ...unique.map((h) => `• ${h}`));
  }
  if (page.paragraphs?.length) {
    lines.push("", page.paragraphs.slice(0, 3).join("\n\n").slice(0, 520));
  } else if (page.text) {
    lines.push("", page.text.slice(0, 480));
  }
  return lines.join("\n");
}

function bridgeOfflineMessage(base) {
  return `Local agent bridge is offline at ${base}. Double-click start-bridge.cmd or run: agate bridge (or npm run bridge)`;
}

async function fetchBridgeHealth(bridgeUrl = DEFAULT_BRIDGE_URL) {
  const base = String(bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  let lastErr = "Bridge offline";
  // Retry once with a generous 5s timeout so transient bridge startup/provider scans never flap to "Offline"
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${base}/health`, { method: "GET", signal: AbortSignal.timeout(5000) });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        lastErr = data?.error || `HTTP ${res.status}`;
      } else {
        return {
          ok: true,
          url: base,
          provider: data.provider || DEFAULT_PROVIDER,
          model: data.model || DEFAULT_MODEL,
          ready: Boolean(data.ready),
          busy: Boolean(data.busy),
          extensionConnected: Boolean(data.extensionConnected),
          installedProviders: data.installedProviders || [],
        };
      }
    } catch (err) {
      lastErr = err?.message || "Bridge offline";
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 450));
  }
  return { ok: false, url: base, error: lastErr };
}

async function fetchBridgeProviders(bridgeUrl = DEFAULT_BRIDGE_URL, refresh = false) {
  const base = String(bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  try {
    const res = await fetch(refresh ? `${base}/providers/refresh` : `${base}/providers`, {
      method: refresh ? "POST" : "GET",
      headers: refresh ? { "content-type": "application/json" } : undefined,
      body: refresh ? "{}" : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) return { ok: false, url: base, providers: [], error: data?.error || `HTTP ${res.status}` };
    return {
      ok: true,
      url: base,
      activeProvider: data.activeProvider || DEFAULT_PROVIDER,
      activeModel: data.activeModel || DEFAULT_MODEL,
      providers: data.providers || [],
    };
  } catch (err) {
    return { ok: false, url: base, providers: [], error: err?.message || "Bridge offline" };
  }
}

async function fetchModelEfforts(bridgeUrl = DEFAULT_BRIDGE_URL, provider = DEFAULT_PROVIDER, model = DEFAULT_MODEL, effort = "") {
  const base = String(bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/model/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, model, effort }),
      signal: AbortSignal.timeout(12000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) {
      return {
        ok: true,
        provider: data.provider || provider,
        model: data.model || model,
        efforts: Array.isArray(data.efforts) ? data.efforts : [],
        currentEffort: data.currentEffort || "",
      };
    }
  } catch {
    /* offline */
  }
  return null;
}

async function resetBridgeSession(
  bridgeUrl = DEFAULT_BRIDGE_URL,
  provider = DEFAULT_PROVIDER,
  model = DEFAULT_MODEL,
  effort = DEFAULT_EFFORT,
) {
  const base = String(bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  try {
    await fetch(`${base}/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, model, effort }),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    /* ignore when offline */
  }
}

function combineSignal(abortSignal, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs);
  if (!abortSignal) return timer;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([abortSignal, timer]);
  return abortSignal;
}

async function answerPageQuestion({
  bridgeUrl = DEFAULT_BRIDGE_URL,
  provider = DEFAULT_PROVIDER,
  model = DEFAULT_MODEL,
  effort = DEFAULT_EFFORT,
  task,
  page,
  attachments = [],
  screenshotBase64 = "",
  signal = null,
}) {
  const base = String(bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task,
        page,
        provider,
        model,
        effort,
        attachments,
        ...(screenshotBase64 ? { screenshotBase64, screenshotMimeType: "image/jpeg" } : {}),
      }),
      signal: combineSignal(signal, 90000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok && data.text) {
      return { text: data.text, model: `${data.provider || provider}:${data.model || model}` };
    }
  } catch (err) {
    if (signal?.aborted) throw new Error("__STOPPED__");
    /* fallback below */
  }
  return { text: buildLocalPageSummary(page), model: "local-dom" };
}

async function inspectOpenPdfOnBridge(bridgeUrl, pdfUrl) {
  const base = String(bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/pdf/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: pdfUrl, maxChars: 28000 }),
      signal: AbortSignal.timeout(18000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) return data;
  } catch {
    /* fallback below for cookie-gated https PDFs */
  }
  // Authenticated / cookie-gated https:// PDF fallback: fetch with browser session cookies & send base64 to bridge!
  if (/^https?:\/\//i.test(String(pdfUrl || ""))) {
    try {
      const pdfRes = await fetch(pdfUrl, { credentials: "include", signal: AbortSignal.timeout(15000) });
      if (pdfRes.ok) {
        const ab = await pdfRes.arrayBuffer();
        if (ab.byteLength > 0 && ab.byteLength <= 15 * 1024 * 1024) {
          const bytes = new Uint8Array(ab);
          let bin = "";
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          const base64 = btoa(bin);
          const r2 = await fetch(`${base}/pdf/inspect`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ base64, maxChars: 28000 }),
            signal: AbortSignal.timeout(18000),
          });
          const d2 = await r2.json().catch(() => null);
          if (r2.ok && d2?.ok) return d2;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function inspectYouTubeOnBridge(bridgeUrl, ytUrl) {
  const base = String(bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/youtube/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: ytUrl }),
      signal: AbortSignal.timeout(18000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) return data;
  } catch {
    /* ignore */
  }
  return null;
}

// One malformed or empty model reply ("returned invalid decision JSON", "gave no reply") is asked
// again once instead of ending the run (GPT-6 at low effort now and then garbles a ref).
async function decideWithBridge(opts) {
  try {
    return await decideWithBridgeOnce(opts);
  } catch (err) {
    if (err?.message === "__STOPPED__" || !/invalid decision JSON|gave no reply/i.test(String(err?.message || ""))) throw err;
    return decideWithBridgeOnce(opts);
  }
}

async function decideWithBridgeOnce({
  bridgeUrl = DEFAULT_BRIDGE_URL,
  provider = DEFAULT_PROVIDER,
  model = DEFAULT_MODEL,
  effort = DEFAULT_EFFORT,
  task,
  obs,
  history,
  attachments = [],
  memory = {},
  tabContext = null,
  noSubmit = false,
  screenshotBase64 = "",
  step,
  signal = null,
  desktop = null,
}) {
  const base = String(bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  const t0 = performance.now();
  let res;
  try {
    res = await fetch(`${base}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task,
        observation: obs,
        history,
        attachments,
        memory,
        tabContext,
        noSubmit,
        ...(screenshotBase64 ? { screenshotBase64, screenshotMimeType: "image/jpeg" } : {}),
        ...(desktop ? { desktop } : {}),
        step,
        provider,
        model,
        effort,
      }),
      signal: combineSignal(signal, 150000),
    });
  } catch (err) {
    if (signal?.aborted) throw new Error("__STOPPED__");
    throw new Error(bridgeOfflineMessage(base));
  }
  if (signal?.aborted) throw new Error("__STOPPED__");
  const data = await res.json().catch(() => null);
  const decideMs = data?.decideMs ?? Math.round(performance.now() - t0);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `Agent bridge HTTP ${res.status}`);
  }
  return {
    decideMs,
    decision: data.decision,
    provider: data.provider || provider,
    model: data.model || model,
    effort: data.effort || effort,
    prunedElements: data.prunedElements,
    totalElements: data.totalElements,
    turn: data.turn || null,
  };
}

/**
 * When a page is restricted (edge://, chrome://, Edge Copilot NTP, PDF) or yields
 * zero HTML interactive elements (closed Shadow DOM / canvas), enrich observation
 * with a live viewport screenshot + silent Windows UIA browser controls (no desktop border!).
 */
async function enrichNonInteractiveObservation(run, obs) {
  const result = { obs, screenshotBase64: "" };
  const tab = await chrome.tabs.get(run.tabId).catch(() => null);
  if (tab?.active && typeof tab.windowId === "number") {
    try {
      // In Agate's background window this call can take minutes or never return: time-box it.
      const rawUrl = await withTimeout(chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 72 }), 1500, "captureVisibleTab timed out");
      // Overlay a CSS-pixel coordinate grid for canvas/non-HTML pages so multimodal brains pick exact coordinates.
      const gridded = await annotateScreenshotWithGrid(rawUrl, { viewport: obs?.viewport, step: 100, format: "jpeg", quality: 75 }).catch(() => rawUrl);
      const m = String(gridded || rawUrl || "").match(/^data:image\/jpeg;base64,(.+)$/);
      if (m) result.screenshotBase64 = m[1];
    } catch {
      /* restricted capture on some internal views — UIA fallback below still works */
    }
  }
  const base = String(run.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/os/browser-observe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: "" }),
      signal: combineSignal(run.abortController?.signal, 10000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok && Array.isArray(data.elements) && data.elements.length) {
      const uiaElements = data.elements
        .filter((e) => e && (e.name || e.value) && e.rect?.width > 8 && e.rect?.height > 8)
        .slice(0, 90)
        .map((e) => ({
          id: String(e.ref || "").replace(/^@/, ""),
          ref: e.ref,
          tag: "uia",
          role: String(e.role || "control").toLowerCase(),
          label: String(e.name || "").slice(0, 120),
          text: String(e.name || e.value || "").slice(0, 140),
          value: e.value ? String(e.value).slice(0, 120) : null,
          rect: e.rect,
          uia: true,
        }));
      const uiaText = uiaElements.map((e) => e.text).filter(Boolean).join(" · ").slice(0, 2500);
      result.obs = {
        ...obs,
        elements: [...(obs.elements || []), ...uiaElements],
        text: [obs.text || "", uiaText].filter(Boolean).join("\n").slice(0, 4000),
        meta: {
          ...(obs.meta || {}),
          uiaFallback: true,
          hint:
            "This page has restricted/non-interactive HTML. Visible UI controls have been captured via Windows Accessibility (@dN refs) and screenshot. " +
            "Use desktop.clickRef({ ref: \"@dN\" }), desktop.fillRef({ ref: \"@dN\", text }), page.clickAt({ x, y }), or page.googleLens({}).",
        },
      };
    }
  } catch (err) {
    if (run.abortController?.signal?.aborted) throw new Error("__STOPPED__");
  }
  return result;
}

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

let panelPort = null;
let currentRun = null;

// Set while a run started from the bridge (agent.run) is in progress: it receives the same events
// the side panel does, so the run can be checked end to end without the panel open.
let runEventTap = null;

function post(event) {
  try { runEventTap?.(event); } catch { /* ignore */ }
  try {
    panelPort?.postMessage(event);
  } catch {
    /* side panel closed */
  }
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const ownPrefix = chrome.runtime?.getURL?.("") || "";
  if (tab && ownPrefix && tab.url?.startsWith(ownPrefix)) {
    const allTabs = await chrome.tabs.query({ currentWindow: true });
    const other = allTabs.find((t) => t.id !== tab.id && !t.url?.startsWith(ownPrefix));
    if (other) return other;
  }
  return tab || null;
}

// Browser-internal and protected store pages (new tab, chrome://, edge://,
// chrome-error://, view-source:, extension stores) cannot host a content script,
// but they are still perfectly usable starting points: the agent can navigate away
// from them. Never hard-fail just because the tab is blank or restricted.
const RESTRICTED_URL_RE =
  /^(?:(?:chrome|edge|brave|opera|vivaldi|about|chrome-extension|edge-extension|moz-extension|devtools|view-source|chrome-error|edge-error):|https?:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)\b)/i;

function isRestrictedUrl(url) {
  return !url || RESTRICTED_URL_RE.test(url);
}

async function waitForTabReady(tabId, timeoutMs = 8000, expectedUrl = "") {
  let tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error("Active tab is no longer available.");
  const effectiveUrl = tab.pendingUrl || tab.url || "";
  const isWaitingForNewNav =
    Boolean(tab.pendingUrl) ||
    (Boolean(expectedUrl) && (isRestrictedUrl(tab.url) || tab.status !== "complete")) ||
    (tab.status === "loading" && !tab.url);

  if (!isWaitingForNewNav && isRestrictedUrl(effectiveUrl)) {
    return { restricted: true, tab };
  }
  if (!isWaitingForNewNav && tab.status === "complete" && !isRestrictedUrl(tab.url)) {
    return { restricted: false, tab };
  }

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const onUpd = (id, info, updatedTab) => {
      if (id !== tabId) return;
      const curUrl = updatedTab?.url || info.url || "";
      if (info.status === "complete") {
        // Ignore a stale "complete" fired for the previous restricted/blank URL before navigation commits
        if (expectedUrl && isRestrictedUrl(curUrl) && updatedTab?.pendingUrl) return;
        finish();
      }
    };
    chrome.tabs.onUpdated.addListener(onUpd);
    // Guard against race where tab finished loading right before listener attached
    chrome.tabs.get(tabId).then((fresh) => {
      if (fresh && fresh.status === "complete" && !fresh.pendingUrl && (!expectedUrl || !isRestrictedUrl(fresh.url))) {
        finish();
      }
    }).catch(finish);
  });

  tab = (await chrome.tabs.get(tabId).catch(() => null)) || tab;
  return { restricted: isRestrictedUrl(tab.url), tab };
}

// Like waitForTabReady, but done as soon as the page is usable: ad- and tracker-heavy pages can stay
// "loading" for 10+ s after their content is on screen. Usable = the content script answers on the
// expected page, the DOM is parsed, and the body text has stopped changing for one check.
async function waitForTabUsable(tabId, timeoutMs = 12000, expectedUrl = "") {
  let done = false;
  const full = waitForTabReady(tabId, timeoutMs, expectedUrl).catch(() => {}).then(() => { done = true; });
  const early = (async () => {
    await new Promise((r) => setTimeout(r, 220));
    let lastLen = -1;
    while (!done) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return;
      if (!tab.pendingUrl && !isRestrictedUrl(tab.url)) {
        const pong = await sendTabMessage(tabId, { type: "UA_PING" }, 600).catch(() => null);
        if (pong?.ok && pong.readyState !== "loading" && pong.textLen > 0) {
          // Settled: live counters and rotating ads keep nudging the text, so "unchanged" means within 2%.
          if (lastLen > 0 && Math.abs(pong.textLen - lastLen) <= Math.max(40, lastLen * 0.02)) return;
          lastLen = pong.textLen;
        }
      }
      await new Promise((r) => setTimeout(r, 160));
    }
  })();
  await Promise.race([full, early]);
}

async function ensureContentScript(tabId, expectedUrl = "") {
  // Already answering on a parsed page: don't wait for the last ad or tracker to finish loading.
  const quick = await chrome.tabs.get(tabId).catch(() => null);
  if (quick && !quick.pendingUrl && !isRestrictedUrl(quick.url)) {
    const pong = await sendTabMessage(tabId, { type: "UA_PING" }, 500).catch(() => null);
    if (pong?.ok && pong.readyState && pong.readyState !== "loading") return { restricted: false, tab: quick };
  }
  const ready = await waitForTabReady(tabId, 8000, expectedUrl);
  if (ready.restricted) return { restricted: true, tab: ready.tab };
  try {
    const pong = await sendTabMessage(tabId, { type: "UA_PING" }, 1200);
    if (!pong?.ok) throw new Error("content script missing");
    return { restricted: false, tab: ready.tab };
  } catch {
    try {
      // executeScript never settles while a native JS dialog is open, so it must be time-boxed.
      const inject = Promise.all([
        chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["dialog-guard.js"], world: "MAIN" }).catch(() => null),
        chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] }),
      ]);
      const outcome = await Promise.race([inject.then(() => "ok"), new Promise((r) => setTimeout(() => r("timeout"), 2500))]);
      if (outcome === "timeout") return { restricted: false, blocked: true, tab: ready.tab };
      await new Promise((r) => setTimeout(r, 60));
      return { restricted: false, tab: ready.tab };
    } catch (err) {
      // Treat any non-scriptable page (store page, PDF viewer, file:// without permission,
      // error page) as restricted rather than hard-failing, so navigation tasks still work.
      return { restricted: true, tab: ready.tab, reason: err?.message || "restricted page" };
    }
  }
}

/** A synthetic observation for blank/browser-internal tabs so the agent can navigate. */
async function restrictedObservation(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const url = tab?.url || "about:blank";
  return {
    url,
    title: tab?.title || "New Tab",
    viewport: { width: 0, height: 0 },
    scroll: { x: 0, y: 0, height: 0 },
    elements: [],
    text: "",
    restricted: true,
    meta: {
      unknown: true,
      warning:
        "This is a blank or browser-internal page (new tab, about:, chrome://, edge://). " +
        "It has no page content. Use page.navigate({ url }) or tabs.open({ url }) with a full https:// URL to reach a real website.",
    },
  };
}

const KNOWN_SITE_ALIASES = {
  "google docs": "https://docs.google.com",
  "google drive": "https://drive.google.com",
  "google sheets": "https://sheets.google.com",
  "google slides": "https://slides.google.com",
  "google maps": "https://maps.google.com",
  "google calendar": "https://calendar.google.com",
  "google translate": "https://translate.google.com",
  "github trending": "https://github.com/trending",
  "hacker news": "https://news.ycombinator.com",
  "hackernews": "https://news.ycombinator.com",
  "hn": "https://news.ycombinator.com",
  "wikipedia": "https://en.wikipedia.org",
  "github": "https://github.com",
  "youtube": "https://www.youtube.com",
  "gmail": "https://mail.google.com",
  "reddit": "https://www.reddit.com",
  "google": "https://www.google.com",
  "chatgpt": "https://chatgpt.com",
  "claude": "https://claude.ai",
  "linkedin": "https://www.linkedin.com",
  "notion": "https://www.notion.so",
  "amazon": "https://www.amazon.com",
  "lobsters": "https://lobste.rs",
  "stackoverflow": "https://stackoverflow.com",
  "stack overflow": "https://stackoverflow.com",
};

const ALIAS_PATTERN =
  "google\\s+docs|google\\s+drive|google\\s+sheets|google\\s+slides|google\\s+maps|google\\s+calendar|google\\s+translate|github\\s+trending|hacker\\s*news|hn|wikipedia|github|youtube|gmail|reddit|google|chatgpt|claude|linkedin|notion|amazon|lobsters|stack\\s*overflow";

const ALIAS_RE = new RegExp(
  `\\b(?:go\\s+to|navigate\\s+to|open|visit|load)\\s+(?:a\\s+new\\s+tab\\s+(?:and\\s+)?(?:go\\s+to\\s+|open\\s+|navigate\\s+to\\s+)?)?(${ALIAS_PATTERN})\\b(?!\\s+(?:docs|drive|sheets|slides|maps|calendar|meet|cloud|translate|trending|issues|gist|studio|music|shorts|repo|article|page|link|tab)\\b)`,
  "i",
);

const PURE_ALIAS_RE = new RegExp(
  `^(?:please\\s+|can you\\s+|could you\\s+)?(?:open|go to|navigate to|visit|load|launch)\\s+(?:a\\s+)?(?:new\\s+tab\\s+(?:and\\s+)?(?:go\\s+to\\s+|open\\s+|navigate\\s+to\\s+)?)?(?:the\\s+)?(${ALIAS_PATTERN})(?:\\s+(?:in\\s+(?:a\\s+)?)?new\\s+tab)?(?:\\s+(?:for\\s+me|please|now))?[.!]?$`,
  "i",
);

/**
 * Deterministic navigation fast-path: "open x.com" or "go to Wikipedia, search for..."
 * executes immediately in 0ms LLM time without burning a reasoning turn on a blank tab.
 */
function parseNavigationIntent(task) {
  const text = String(task || "").trim();
  const wantsNewTab = /\bnew\s+tab\b/i.test(text);
  const match = text.match(
    /\b(?:go\s+to|navigate\s+to|open|visit|load|launch)\s+(?:a\s+new\s+tab\s+(?:and\s+)?(?:go\s+to\s+|open\s+|navigate\s+to\s+)?)?(?:the\s+)?(?:website\s+|site\s+|url\s+)?((?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?)/i,
  );
  if (match) {
    const raw = match[1].replace(/[.,!?;:]+$/, "");
    const url = normalizeUrl(raw);
    if (url) return { url, wantsNewTab };
  }
  const aliasMatch = text.match(ALIAS_RE);
  if (aliasMatch) {
    const key = aliasMatch[1].toLowerCase().replace(/\s+/g, " ");
    const url = KNOWN_SITE_ALIASES[key] || KNOWN_SITE_ALIASES[key.replace(/\s+/g, "")];
    if (url) return { url, wantsNewTab };
  }
  return null;
}

/** True when the whole task is just "open/go to <site>" with nothing else to do. */
function isPureNavigationTask(task) {
  const text = String(task || "").trim();
  return (
    /^(?:please\s+|can you\s+|could you\s+)?(?:open|go to|navigate to|visit|load|launch)\s+(?:a\s+)?(?:new\s+tab\s+(?:and\s+)?(?:go\s+to\s+|open\s+|navigate\s+to\s+)?)?(?:the\s+)?(?:website\s+|site\s+|url\s+)?(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?(?:\s+(?:in\s+(?:a\s+)?)?new\s+tab)?(?:\s+(?:for\s+me|please|now))?[.!]?$/i.test(
      text,
    ) || PURE_ALIAS_RE.test(text)
  );
}

function normalizedHost(rawUrl) {
  try {
    return new URL(normalizeUrl(rawUrl) || rawUrl).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

function destinationKey(rawUrl) {
  try {
    const u = new URL(normalizeUrl(rawUrl) || rawUrl);
    const host = u.hostname.replace(/^www\./i, "").toLowerCase();
    const port = u.port ? `:${u.port}` : "";
    const path = u.pathname.replace(/\/+$/, "");
    return `${host}${port}${path}${u.search || ""}`;
  } catch {
    return "";
  }
}

function isDuplicateNav(tool, targetUrl, currentUrl, lastNavigatedUrl) {
  const targetKey = destinationKey(targetUrl);
  if (!targetKey) return false;
  const currentKey = destinationKey(currentUrl);
  const lastKey = destinationKey(lastNavigatedUrl);
  if (targetKey === currentKey || (lastKey && targetKey === lastKey)) return true;
  // For page.navigate to a bare domain root ("https://x.com"), don't reload if already on that host (e.g. x.com/home).
  if (tool === "page.navigate") {
    try {
      const t = new URL(normalizeUrl(targetUrl) || targetUrl);
      const isBareRoot = (t.pathname === "/" || t.pathname === "") && !t.search;
      if (isBareRoot && normalizedHost(targetUrl) === normalizedHost(currentUrl)) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

function parseCrossOriginRef(id) {
  const m = /^@?f(\d+)(e\d+)$/i.exec(String(id ?? "").trim());
  if (!m) return null;
  return { frameId: Number(m[1]), localId: m[2].toLowerCase() };
}

/**
 * Inspect visible cross-origin iframes (embedded comment widgets, video players, forms, maps)
 * via MV3 chrome.scripting.executeScript({ allFrames: true }) — zero debugger infobar.
 * Strictly skips CAPTCHA/bot-wall frames (surfacing them as human handoff instead) and
 * masks password/card/OTP fields just like content.js.
 */
async function observeCrossOriginFrames(tabId, topObs) {
  if (!topObs || typeof chrome?.scripting?.executeScript !== "function") return topObs;
  let topOrigin = "";
  try {
    topOrigin = new URL(topObs.url || "").origin;
  } catch {
    topOrigin = "";
  }
  let results = null;
  try {
    results = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        args: [topOrigin],
        func: (parentOrigin) => {
          try {
            if (window === window.top) return null;
            const url = location.href || "";
            if (!url || url === "about:blank" || url.startsWith("javascript:")) return null;
            const origin = location.origin || "";
            if (parentOrigin && origin === parentOrigin) return null;
            const vw = window.innerWidth || 0;
            const vh = window.innerHeight || 0;
            if (vw < 40 || vh < 30) return null;
            const CAPTCHA_RE = /challenges\.cloudflare\.com|recaptcha|hcaptcha|arkoselabs|funcaptcha|captcha-delivery\.com|awswaf/i;
            if (CAPTCHA_RE.test(url)) {
              const kind = /challenges\.cloudflare\.com/i.test(url) ? "cloudflare" : "captcha";
              return { captchaFrame: true, kind, origin, url };
            }
            const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
            const isSecret = (el) => {
              const t = String(el.type || "").toLowerCase();
              if (t === "password") return true;
              const ac = String(el.getAttribute?.("autocomplete") || "").toLowerCase();
              if (/\b(cc-number|cc-csc|cc-exp|one-time-code|current-password|new-password)\b/.test(ac)) return true;
              const hint = `${el.name || ""} ${el.id || ""} ${el.getAttribute?.("aria-label") || ""} ${el.placeholder || ""}`;
              return /\b(card.?number|cvv|cvc|security.?code|passcode|otp|one-time)\b/i.test(hint);
            };
            const SEL = [
              "a[href]", "button", "input:not([type='hidden'])", "textarea", "select",
              "[role='button']", "[role='link']", "[role='checkbox']", "[role='radio']",
              "[role='tab']", "[role='textbox']", "[role='combobox']", "[role='switch']",
              "[role='slider']", "[contenteditable='true']",
            ].join(",");
            const map = new Map();
            const elements = [];
            let idx = 0;
            for (const el of document.querySelectorAll(SEL)) {
              if (elements.length >= 25) break;
              const r = el.getBoundingClientRect();
              if (r.width < 6 || r.height < 6 || r.bottom < 0 || r.top > vh + 80) continue;
              const st = getComputedStyle(el);
              if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) continue;
              idx += 1;
              const localId = `e${idx}`;
              map.set(localId, el);
              const tag = el.tagName.toLowerCase();
              const secret = isSecret(el);
              const label = clean(
                el.getAttribute("aria-label") ||
                  el.getAttribute("title") ||
                  el.getAttribute("placeholder") ||
                  el.labels?.[0]?.innerText ||
                  el.innerText ||
                  el.value ||
                  "",
              ).slice(0, 100);
              const rawVal = "value" in el ? String(el.value ?? "") : el.isContentEditable ? clean(el.innerText || "") : "";
              elements.push({
                localId,
                tag,
                type: tag === "input" ? (el.type || "text").toLowerCase() : el.isContentEditable ? "contenteditable" : undefined,
                role: el.getAttribute("role") || undefined,
                label: label || undefined,
                text: clean(el.innerText || "").slice(0, 100) || undefined,
                value: secret ? (rawVal ? "[REDACTED]" : "") : rawVal ? rawVal.slice(0, 80) : undefined,
                placeholder: clean(el.getAttribute("placeholder") || "").slice(0, 60) || undefined,
                disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true") || undefined,
                checked: typeof el.checked === "boolean" && (el.type === "checkbox" || el.type === "radio") ? el.checked : undefined,
                secret: secret || undefined,
              });
            }
            window.__agateFrameEls = map;
            const text = clean(document.body?.innerText || "").slice(0, 1200);
            if (!elements.length && text.length < 20) return null;
            return { origin, url, elements, text };
          } catch {
            return null;
          }
        },
      }),
      1500,
      "cross-origin frame observe timed out",
    );
  } catch {
    return topObs;
  }
  if (!Array.isArray(results) || !results.length) return topObs;

  const frames = [];
  const extraEls = [];
  const extraTexts = [];
  let handoff = topObs.handoff || null;

  for (const r of results) {
    if (!r || !r.frameId || !r.result) continue;
    if (r.result.captchaFrame) {
      if (!handoff) {
        handoff = {
          required: true,
          kind: r.result.kind || "captcha",
          reason: `Embedded ${r.result.kind || "verification"} frame (${r.result.origin}) detected — complete it manually, then resume.`,
        };
      }
      continue;
    }
    if (frames.length >= 8) continue;
    const fid = r.frameId;
    const origin = r.result.origin || r.result.url || `frame-${fid}`;
    const els = Array.isArray(r.result.elements) ? r.result.elements : [];
    frames.push({ frameId: fid, origin, url: r.result.url || "", elementCount: els.length });
    for (const el of els) {
      const id = `f${fid}${el.localId}`;
      extraEls.push({
        ...el,
        id,
        ref: `@${id}`,
        frameId: fid,
        frameOrigin: origin,
      });
    }
    if (r.result.text) {
      extraTexts.push(`[Embedded frame f${fid} (${origin})]\n${r.result.text}`);
    }
  }

  if (!frames.length && !handoff) return topObs;
  return {
    ...topObs,
    elements: [...(topObs.elements || []), ...extraEls],
    text: [topObs.text || "", ...extraTexts].filter(Boolean).join("\n\n").slice(0, 6000),
    ...(frames.length ? { frames } : {}),
    ...(handoff ? { handoff } : {}),
  };
}

/**
 * Execute an action (`page.click`, `page.type`, `page.select`, `page.press`, `page.scroll`)
 * directly inside a cross-origin child frame targeted by `f<frameId>e<N>`.
 */
async function actInCrossOriginFrame(tabId, frameId, localId, action) {
  if (typeof chrome?.scripting?.executeScript !== "function") {
    return { ok: false, verdict: "error", error: "chrome.scripting unavailable for cross-origin frame action" };
  }
  try {
    const res = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        args: [localId, action],
        func: (elId, act) => {
          const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
          const tool = act?.tool || "";
          const args = act?.args || {};
          if (tool === "page.scroll") {
            const dx = Number(args.dx ?? 0);
            const dy = Number(args.dy ?? 400);
            const beforeY = window.scrollY;
            window.scrollBy(dx, dy);
            return { ok: true, verdict: window.scrollY !== beforeY ? "confirmed" : "no movement", frameScrollY: window.scrollY };
          }
          if (tool === "page.press") {
            const key = String(args.key || "Enter");
            const active = document.activeElement || document.body;
            active?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
            active?.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
            return { ok: true, verdict: "confirmed", key };
          }
          const map = window.__agateFrameEls;
          const el = map && map.get(elId);
          if (!el || !el.isConnected) {
            const available = map
              ? [...map.entries()]
                  .filter(([, n]) => n && n.isConnected)
                  .slice(0, 5)
                  .map(([k, n]) => `${k} (${clean(n.getAttribute?.("aria-label") || n.innerText || n.placeholder || n.tagName).slice(0, 40)})`)
              : [];
            return {
              ok: false,
              code: "STALE_REF",
              verdict: "error",
              error: `STALE_REF: Frame element ${elId} not found.${available.length ? ` Closest in frame: ${available.join(", ")}` : ""}`,
            };
          }
          const isSecret = () => {
            const t = String(el.type || "").toLowerCase();
            if (t === "password") return true;
            const ac = String(el.getAttribute?.("autocomplete") || "").toLowerCase();
            if (/\b(cc-number|cc-csc|cc-exp|one-time-code|current-password|new-password)\b/.test(ac)) return true;
            const hint = `${el.name || ""} ${el.id || ""} ${el.getAttribute?.("aria-label") || ""} ${el.placeholder || ""}`;
            return /\b(card.?number|cvv|cvc|security.?code|passcode|otp|one-time)\b/i.test(hint);
          };
          el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          if (typeof el.focus === "function") el.focus({ preventScroll: true });
          if (tool === "page.click") {
            const r = el.getBoundingClientRect();
            const opts = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
            el.dispatchEvent(new PointerEvent("pointerdown", opts));
            el.dispatchEvent(new MouseEvent("mousedown", opts));
            el.dispatchEvent(new PointerEvent("pointerup", opts));
            el.dispatchEvent(new MouseEvent("mouseup", opts));
            if (typeof el.click === "function") el.click();
            else el.dispatchEvent(new MouseEvent("click", opts));
            return { ok: true, verdict: "confirmed", clicked: elId, frame: location.origin };
          }
          if (tool === "page.type") {
            if (isSecret()) {
              return { ok: false, code: "SECRET_FIELD", verdict: "handoff", error: "Password, payment card, and OTP fields inside embedded frames require the user." };
            }
            const text = String(args.text ?? "");
            if (el.isContentEditable) {
              if (args.clear !== false) el.textContent = "";
              document.execCommand("insertText", false, text);
            } else if ("value" in el) {
              const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const desc = Object.getOwnPropertyDescriptor(proto, "value");
              const next = args.clear !== false ? text : `${el.value || ""}${text}`;
              if (desc?.set) desc.set.call(el, next);
              else el.value = next;
              el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
            }
            if (args.submit) {
              el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
              el.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            }
            return { ok: true, verdict: "confirmed", typed: text.length, frame: location.origin };
          }
          if (tool === "page.select") {
            const want = String(args.value ?? "").trim().toLowerCase();
            if (el.tagName === "SELECT") {
              const opt = [...el.options].find((o) => o.value.toLowerCase() === want || clean(o.text).toLowerCase() === want || clean(o.text).toLowerCase().includes(want));
              if (!opt) return { ok: false, verdict: "error", error: `Option "${args.value}" not found in embedded select` };
              el.value = opt.value;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return { ok: true, verdict: "confirmed", selected: opt.value, frame: location.origin };
            }
            return { ok: false, verdict: "error", error: "Embedded element is not a <select>" };
          }
          return { ok: false, verdict: "error", error: `Unsupported cross-origin frame tool: ${tool}` };
        },
      }),
      8000,
      "cross-origin frame action timed out",
    );
    return res?.[0]?.result || { ok: false, verdict: "error", error: `Cross-origin frame f${frameId} did not answer (it may have navigated or closed)` };
  } catch (err) {
    return { ok: false, verdict: "error", error: `Cross-origin frame f${frameId} action failed: ${err?.message || err}` };
  }
}

function computeObsFingerprint(obs) {
  const vals = (obs.elements || [])
    .filter((el) => el.value || el.checked)
    .map((el) => `${el.id}:${el.value ?? ""}:${el.checked ?? ""}`)
    .join("|");
  return `${obs.url}::${obs.elements?.length || 0}::${vals}::${(obs.text || "").slice(0, 320)}`;
}

async function executeCdpAction(tabId, action) {
  const { tool, args = {} } = action;
  const target = { tabId };

  if (tool === "page.scroll" || tool === "page.select") {
    return chrome.tabs.sendMessage(tabId, { type: "UA_ACT", action });
  }

  if (tool === "page.press") {
    const key = String(args.key || "Enter");
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { type: "rawKeyDown", key });
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { type: "keyUp", key });
    return { ok: true, verdict: "confirmed", key };
  }

  const loc = await chrome.tabs.sendMessage(tabId, { type: "UA_LOCATE", elementId: args.elementId });
  if (!loc?.ok) return loc || { ok: false, error: `Could not locate ${args.elementId}` };

  if (tool === "page.click") {
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x: loc.x, y: loc.y });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: loc.x,
      y: loc.y,
      button: "left",
      clickCount: 1,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: loc.x,
      y: loc.y,
      button: "left",
      clickCount: 1,
    });
    return {
      ok: true,
      verdict: loc.intercepted ? "suspected_noop" : "confirmed",
      clicked: args.elementId,
      x: loc.x,
      y: loc.y,
      transport: "cdp",
    };
  }

  if (tool === "page.type") {
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: loc.x,
      y: loc.y,
      button: "left",
      clickCount: 1,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: loc.x,
      y: loc.y,
      button: "left",
      clickCount: 1,
    });
    if (args.clear !== false) {
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        modifiers: 2,
      });
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        modifiers: 2,
      });
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
      });
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
      });
    }
    const text = String(args.text ?? "");
    await chrome.debugger.sendCommand(target, "Input.insertText", { text });
    const check = await chrome.tabs.sendMessage(tabId, {
      type: "UA_VERIFY_VALUE",
      elementId: args.elementId,
      expectedText: text,
    });
    if (check?.verdict === "confirmed") {
      if (args.submit) {
        await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        });
        await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        });
      }
      return { ok: true, verdict: "confirmed", elementId: args.elementId, typed: text.length, submitted: Boolean(args.submit), transport: "cdp" };
    }
    return chrome.tabs.sendMessage(tabId, { type: "UA_ACT", action });
  }

  return chrome.tabs.sendMessage(tabId, { type: "UA_ACT", action });
}

async function runViaDaemon({ daemonUrl, daemonToken, task }) {
  const base = daemonUrl.replace(/\/+$/, "");
  const headers = { "content-type": "application/json" };
  if (daemonToken) headers.authorization = `Bearer ${daemonToken}`;

  const t0 = performance.now();
  const cmdBody = /^os:\s*/i.test(task)
    ? { command: "os", payload: { sub: "snapshot", allowOsInput: true, args: { query: task.replace(/^os:\s*/i, "").trim() } } }
    : { command: "health", payload: {} };

  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers,
    body: JSON.stringify(cmdBody),
  });
  const data = await res.json().catch(() => null);
  const elapsed = Math.round(performance.now() - t0);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `Local daemon HTTP ${res.status}`);
  }
  return { elapsed, result: data };
}

function normalizeUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(trimmed)) return `https://${trimmed}`;
  return "";
}

async function activateRunTab(run, nextTabId, { transport, showVisuals, pushPrev = true } = {}) {
  const prevId = run.tabId;
  if (prevId && prevId !== nextTabId) {
    await chrome.tabs.sendMessage(prevId, { type: "UA_OVERLAY_STOP" }).catch(() => {});
    if (run.cdpAttached) {
      await chrome.debugger.detach({ tabId: prevId }).catch(() => {});
      run.cdpAttached = false;
    }
    if (pushPrev) run.tabStack.push(prevId);
  }
  const switched = await chrome.tabs.update(nextTabId, { active: true });
  run.tabId = nextTabId;
  await waitForTabReady(run.tabId, 7000).catch(() => {});
  const ready = await ensureContentScript(run.tabId).catch(() => ({ restricted: true }));
  if (!ready.restricted) {
    await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_START", showVisuals }).catch(() => {});
  }
  if (transport === "cdp" && !ready.restricted) {
    try {
      await chrome.debugger.attach({ tabId: run.tabId }, "1.3");
      run.cdpAttached = true;
    } catch {
      run.cdpAttached = false;
    }
  }
  run.statusMessage = `Working on ${switched?.title || "tab"}…`;
  post({ type: "tab", title: switched?.title || "", url: switched?.url || "" });
  post({ type: "state", state: run.paused ? "paused" : "running", message: run.statusMessage });
  return switched;
}

/**
 * Park Agate's minimized agent window underneath the user's apps for the remainder of the run
 * (SW_SHOWNOACTIVATE + HWND_BOTTOM via the local bridge). This eliminates both the 0x0 viewport
 * issue and the 4-peek ceiling on lazy-rendering pages (Google Maps reviews, infinite lists)
 * without ever activating or showing the window in front of the user's apps.
 */
async function parkMinimizedAgentWindow(run, tabTitle) {
  if (!run || run.stopped) return false;
  const base = String(run.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/os/browser-park`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        windowTitle: tabTitle || "",
        existingHandle: run.parkedWindowHandle || null,
        leaseMs: 90000,
      }),
      signal: combineSignal(run.abortController?.signal, 5000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok && data.handle) {
      run.parkedWindowHandle = String(data.handle);
      return true;
    }
  } catch {
    /* non-Windows or bridge unavailable — fall back to one-shot peek */
  }
  return false;
}

async function unparkMinimizedAgentWindow(run) {
  if (!run?.parkedWindowHandle) return;
  const handle = run.parkedWindowHandle;
  run.parkedWindowHandle = null;
  const base = String(run.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  await fetch(`${base}/os/browser-unpark`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle }),
    signal: AbortSignal.timeout(2500),
  }).catch(() => {});
}

/**
 * Lazy pages load more (Google Maps' reviews, comment threads, infinite lists) only while they are
 * drawn, and Agate's minimized window is not drawn: a scroll there stops at "the bottom" and a find
 * misses text that a person would see after scrolling. Park the window underneath the user's apps
 * (never in front, never focused) for the run so lazy pages keep rendering smoothly with no 4-peek stall.
 */
async function retryWhileRendered(run, action, first) {
  const tool = action?.tool;
  const verdict = String(first?.verdict || "");
  const stuck =
    (tool === "page.scroll" && Number(action.args?.dy ?? 600) > 0 && /^no movement/.test(verdict)) ||
    (tool === "page.find" && /^not found/.test(verdict));
  if (!stuck || run.stopped) return first;
  const tab = await chrome.tabs.get(run.tabId).catch(() => null);
  const win = tab ? await chrome.windows.get(tab.windowId).catch(() => null) : null;
  if (!tab?.title) return first;
  if (!run.parkedWindowHandle && win?.state !== "minimized") return first;

  // Prefer continuous run-scoped parking underneath user apps (eliminates 4-peek ceiling).
  const parked = await parkMinimizedAgentWindow(run, tab.title);
  if (parked) {
    await new Promise((r) => setTimeout(r, 380));
    let again = null;
    try {
      for (let i = 0; i < (tool === "page.scroll" ? 3 : 1); i++) {
        again = await sendTabMessage(run.tabId, { type: "UA_ACT", action }, 10000);
        if (!/^no movement|^not found/.test(String(again?.verdict || ""))) break;
        await new Promise((r) => setTimeout(r, 450));
      }
    } catch {
      again = null;
    }
    return again || first;
  }

  // Fallback to one-shot peek (when run-scoped parking is unavailable).
  if ((run.renderPeeks || 0) >= 4) return first;
  run.renderPeeks = (run.renderPeeks || 0) + 1;
  const base = String(run.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  const shown = fetch(`${base}/os/browser-peek`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ windowTitle: tab.title, ms: 2200 }),
    signal: combineSignal(run.abortController?.signal, 9000),
  }).then((r) => r.json()).catch(() => null);
  await new Promise((r) => setTimeout(r, 400));
  let again = null;
  try {
    // A scroll gets a few goes, so content that loads as it nears the end has time to arrive.
    for (let i = 0; i < (tool === "page.scroll" ? 3 : 1); i++) {
      again = await sendTabMessage(run.tabId, { type: "UA_ACT", action }, 10000);
      if (!/^no movement|^not found/.test(String(again?.verdict || ""))) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  } catch {
    again = null;
  }
  await shown; // the window is minimized again before the next look
  return again || first;
}

async function executeBrowserAction(run, action, { transport, showVisuals }) {
  const { tool, args = {} } = action;

  if (tool === "memory.save") {
    const key = String(args.key || "notes").trim() || "notes";
    const text = String(args.text ?? "");
    run.memory[key] = text.slice(0, 14000);
    return { ok: true, verdict: "confirmed", key, chars: run.memory[key].length };
  }

  if (tool === "page.upload") {
    const list = Array.isArray(run.attachments) ? run.attachments : [];
    const wantedName = String(args.fileName || args.name || "").trim().toLowerCase();
    let chosen = null;
    if (wantedName) {
      chosen = list.find((f) => String(f?.name || "").toLowerCase() === wantedName) ||
        list.find((f) => String(f?.name || "").toLowerCase().includes(wantedName));
    } else if (typeof args.index === "number" && list[args.index]) {
      chosen = list[args.index];
    } else if (list.length > 0) {
      chosen = list[0];
    }
    const uploadArgs = {
      elementId: args.elementId || "",
      target: args.target || "",
      fileName: args.fileName || chosen?.name || "attachment.txt",
      mimeType: args.mimeType || chosen?.type || "application/octet-stream",
      append: Boolean(args.append),
    };
    if (typeof args.base64 === "string" && args.base64) {
      uploadArgs.base64 = args.base64;
    } else if (typeof args.text === "string") {
      uploadArgs.text = args.text;
    } else if (chosen?.dataUrl) {
      uploadArgs.base64 = String(chosen.dataUrl).replace(/^data:[^;]+;base64,/i, "");
    } else if (typeof chosen?.textContent === "string") {
      uploadArgs.text = chosen.textContent;
    } else {
      return {
        ok: false,
        verdict: "error",
        error: `No uploaded attachment found matching "${args.fileName || "(default)"}". Available: ${list.map((f) => f.name).join(", ") || "none"}.`,
      };
    }
    return sendTabMessage(run.tabId, { type: "UA_ACT", action: { tool: "page.upload", args: uploadArgs } }, 12000);
  }

  if (tool === "page.copyAll") {
    const key = String(args.key || "copied").trim() || "copied";
    const scope = String(args.scope || "auto");
    const res = await chrome.tabs.sendMessage(run.tabId, { type: "UA_COPY_TEXT", scope, maxChars: 14000 });
    if (!res?.ok) return { ok: false, verdict: "error", error: res?.error || "Could not copy page text" };
    run.memory[key] = res.text || "";
    return {
      ok: true,
      verdict: "confirmed",
      key,
      source: res.source,
      chars: res.chars,
      preview: (res.text || "").slice(0, 220),
    };
  }

  if (tool === "page.pasteMemory") {
    const key = String(args.key || "copied").trim();
    const stored = run.memory[key];
    if (!stored) {
      return { ok: false, verdict: "error", error: `No memory saved under key "${key}". Call page.copyAll first.` };
    }
    const text = `${args.prefix ? String(args.prefix) : ""}${stored}${args.suffix ? String(args.suffix) : ""}`;
    const allowSubmit = Boolean(args.submit) && !(run.noSubmit && run.tabId === run.originTabId);
    return chrome.tabs.sendMessage(run.tabId, {
      type: "UA_ACT",
      action: { tool: "page.type", args: { elementId: args.elementId, text, clear: args.clear !== false, submit: allowSubmit } },
    });
  }

  if (tool === "page.waitResponse") {
    const timeoutMs = Math.max(3000, Math.min(90000, Number(args.timeoutMs) || 45000));
    const quietMs = Math.max(800, Math.min(6000, Number(args.quietMs) || 2000));
    const saveKey = String(args.saveKey || "answers").trim() || "answers";
    run.statusMessage = "Waiting for AI response…";
    post({ type: "state", state: "running", message: run.statusMessage });

    // Check whether tab is hidden/backgrounded — if so, drive wait loop inside the MV3 Service Worker
    // (never throttled by Chrome background tab timers!) so switching apps or tabs NEVER stalls replies!
    const probe = await sendTabMessage(run.tabId, { type: "UA_CHECK_STREAM" }, 4000).catch(() => null);
    let res;
    if (probe?.hidden) {
      const start = Date.now();
      const initialLen = Number(probe.textLen || 0);
      let lastLen = initialLen;
      let sawGrowth = false;
      let quietSince = null;
      let reason = "timeout";
      while (Date.now() - start < timeoutMs) {
        if (run.stopped) throw new Error("__STOPPED__");
        await new Promise((r) => setTimeout(r, 320));
        if (run.stopped) throw new Error("__STOPPED__");
        const cur = await sendTabMessage(run.tabId, { type: "UA_CHECK_STREAM" }, 4000).catch(() => null);
        if (!cur?.ok) continue;
        if (cur.textLen !== lastLen) {
          if (cur.textLen > initialLen + 15) sawGrowth = true;
          lastLen = cur.textLen;
          quietSince = null;
        }
        if (!cur.streaming && (sawGrowth || Date.now() - start > 4500)) {
          if (quietSince === null) quietSince = Date.now();
          if (Date.now() - quietSince >= quietMs) {
            reason = sawGrowth ? "stream_settled" : "page_settled";
            break;
          }
        }
      }
      const copied = await sendTabMessage(run.tabId, { type: "UA_COPY_TEXT", scope: "auto", maxChars: 14000 }, 6000).catch(() => null);
      res = {
        ok: true,
        verdict: "confirmed",
        reason,
        waitedMs: Date.now() - start,
        chars: copied?.chars || 0,
        preview: String(copied?.text || "").slice(0, 260),
        text: copied?.text || "",
        background: true,
      };
    } else {
      res = await chrome.tabs.sendMessage(run.tabId, { type: "UA_WAIT_RESPONSE", timeoutMs, quietMs });
    }
    if (res?.ok && res.text) {
      run.memory[saveKey] = res.text.slice(0, 14000);
    }
    run.statusMessage = "Working…";
    post({ type: "state", state: "running", message: run.statusMessage });
    return {
      ok: Boolean(res?.ok),
      verdict: res?.verdict || "confirmed",
      reason: res?.reason,
      waitedMs: res?.waitedMs,
      savedKey: saveKey,
      chars: res?.chars || 0,
      preview: res?.preview || "",
    };
  }

  if (tool === "page.googleLens") {
    const saveKey = String(args.saveKey || "lensAnswer").trim() || "lensAnswer";
    const closePanel = args.closePanel !== false;
    run.statusMessage = "Locating region for Google Lens…";
    post({ type: "state", state: "running", message: run.statusMessage });
    const rectRes = await chrome.tabs
      .sendMessage(run.tabId, {
        type: "UA_COMPUTE_SCREEN_RECT",
        elementId: args.elementId || "",
        selector: args.selector || "",
        textMatch: args.textMatch || "",
        padding: Number(args.padding) || 24,
      })
      .catch(() => ({ ok: true, x1: 0, y1: 0, x2: 0, y2: 0 }));
    const base = String(run.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
    run.statusMessage = "Running Google Lens…";
    post({ type: "state", state: "running", message: run.statusMessage });
    // Temporarily hide in-tab overlay pill so it never sits over the Lens drag area
    await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_STOP" }).catch(() => {});
    let lensData = null;
    try {
      const res = await fetch(`${base}/os/google-lens`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          x1: rectRes?.x1 ?? 0,
          y1: rectRes?.y1 ?? 0,
          x2: rectRes?.x2 ?? 0,
          y2: rectRes?.y2 ?? 0,
          ...(rectRes?.safeX ? { safeX: rectRes.safeX } : {}),
          ...(rectRes?.safeY ? { safeY: rectRes.safeY } : {}),
          app: args.app || "",
          timeoutMs: Number(args.timeoutMs) || 15000,
          closePanel,
          silentOverlay: true,
        }),
        signal: combineSignal(run.abortController?.signal, 45000),
      });
      lensData = await res.json().catch(() => null);
      if (!res.ok || !lensData?.ok) {
        return { ok: false, verdict: "error", error: lensData?.error || `Google Lens HTTP ${res.status}` };
      }
    } catch (err) {
      if (run.abortController?.signal?.aborted) throw new Error("__STOPPED__");
      return { ok: false, verdict: "error", error: err?.message || "Google Lens bridge request failed" };
    } finally {
      if (!run.stopped) {
        await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_START", showVisuals }).catch(() => {});
        run.statusMessage = "Working…";
        post({ type: "state", state: "running", message: run.statusMessage });
      }
    }
    if (lensData.answerText) {
      run.memory[saveKey] = String(lensData.answerText).slice(0, 14000);
    }
    return {
      ok: true,
      verdict: "confirmed",
      savedKey: saveKey,
      activationMode: lensData.activationMode,
      closeClicked: Boolean(lensData.closeClicked),
      waitedMs: lensData.waitedMs,
      chars: (lensData.answerText || "").length,
      preview: String(lensData.answerText || "").slice(0, 260),
    };
  }

  if (tool === "page.visualAct") {
    const instruction = String(args.instruction || "").trim();
    if (!instruction) return { ok: false, verdict: "error", error: "page.visualAct requires a short instruction (e.g. 'drag the slider to 75%')" };
    const base = String(run.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
    run.statusMessage = `Dexter visual act: ${instruction.slice(0, 32)}…`;
    post({ type: "state", state: "running", message: run.statusMessage });
    try {
      // Strictly browser-tab image inference via /motor/predict -> in-tab page.clickAt / page.dragAt
      // (zero OS desktop touch; works in background-parked Chrome windows without moving the user's cursor).
      const shot = await captureTabScreenshot(run.tabId, { format: "jpeg", quality: 75 }).catch(() => null);
      if (shot?.data) {
        const res = await fetch(`${base}/motor/predict`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            imageBase64: shot.data,
            instruction,
            viewportWidth: shot.viewport?.width,
            viewportHeight: shot.viewport?.height,
            maxSeconds: Number(args.maxSeconds) || 15,
          }),
          signal: combineSignal(run.abortController?.signal, 120000),
        });
        const pred = await res.json().catch(() => null);
        if (pred?.ok && Array.isArray(pred.actions) && pred.actions.length) {
          for (const act of pred.actions) {
            if (act.type === "drag") {
              await sendTabMessage(run.tabId, { type: "UA_ACTION", tool: "page.dragAt", args: { x1: act.x1, y1: act.y1, x2: act.x2, y2: act.y2 } }, 12000);
            } else if (act.type === "click") {
              await sendTabMessage(run.tabId, { type: "UA_ACTION", tool: "page.clickAt", args: { x: act.x, y: act.y, button: act.button || "left" } }, 12000);
            } else if (act.type === "move") {
              await sendTabMessage(run.tabId, { type: "UA_ACTION", tool: "page.hoverAt", args: { x: act.x, y: act.y } }, 12000);
            }
          }
          return { ok: true, verdict: "confirmed", mode: "browser-tab-image", model: "Dexter-1-0.8B", instruction, actions: pred.actions, inferenceSeconds: pred.inferenceSeconds };
        }
        if (pred) return { ok: false, verdict: "error", ...pred };
      }
      const res = await fetch(`${base}/motor/act`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instruction,
          ...(args.window ? { window: String(args.window) } : {}),
          ...(args.region ? { region: args.region } : {}),
          timeoutMs: Number(args.timeoutMs) || 45000,
        }),
        signal: combineSignal(run.abortController?.signal, 50000),
      });
      const data = await res.json().catch(() => null);
      return { ok: Boolean(data?.ok), verdict: data?.verdict || (data?.ok ? "confirmed" : "error"), ...(data || {}) };
    } catch (err) {
      if (run.abortController?.signal?.aborted) throw new Error("__STOPPED__");
      return { ok: false, verdict: "error", error: err?.message || "Dexter visual motor request failed" };
    } finally {
      if (!run.stopped) {
        run.statusMessage = "Working…";
        post({ type: "state", state: "running", message: run.statusMessage });
      }
    }
  }

  if (tool === "desktop.clickRef" || tool === "desktop.fillRef") {
    const base = String(run.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
    const op = tool === "desktop.clickRef" ? "clickRef" : "fillRef";
    const ref = String(args.ref || args.elementId || "");
    try {
      const res = await fetch(`${base}/os/browser-act`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op, ref, text: args.text, submit: Boolean(args.submit) }),
        signal: combineSignal(run.abortController?.signal, 14000),
      });
      const data = await res.json().catch(() => null);
      return { ok: Boolean(data?.ok), verdict: data?.ok ? "confirmed" : "error", ...(data || {}) };
    } catch (err) {
      if (run.abortController?.signal?.aborted) throw new Error("__STOPPED__");
      return { ok: false, verdict: "error", error: err?.message || "Native browser action failed" };
    }
  }

  if (tool === "tabs.open") {
    const targetUrl = normalizeUrl(args.url);
    if (!targetUrl) {
      return { ok: false, verdict: "error", error: `Invalid URL for tabs.open: ${args.url}` };
    }
    const host = normalizedHost(targetUrl);
    const destKey = destinationKey(targetUrl) || host;
    // Reuse an already-opened helper tab for this destination so multi-tab runs never spawn duplicates
    const existingId = destKey ? run.openedTabs.get(destKey) : null;
    if (existingId) {
      const alive = await chrome.tabs.get(existingId).catch(() => null);
      if (alive?.id) {
        await activateRunTab(run, alive.id, { transport, showVisuals, pushPrev: true });
        return { ok: true, verdict: "confirmed", tabId: alive.id, url: alive.url || targetUrl, reusedTab: true };
      }
      run.openedTabs.delete(destKey);
    }

    // Cleanly remove takeover border from previous tab while keeping that tab OPEN untouched
    const prevId = run.tabId;
    await chrome.tabs.sendMessage(prevId, { type: "UA_OVERLAY_STOP" }).catch(() => {});
    if (run.cdpAttached) {
      await chrome.debugger.detach({ tabId: prevId }).catch(() => {});
      run.cdpAttached = false;
    }
    run.tabStack.push(prevId);
    const created = await createTabAnyWindow(targetUrl, args.active !== false);
    if (!created?.id) return { ok: false, verdict: "error", error: "Failed to open new tab" };
    await ensureAgateTabGroup(created.id).catch(() => {});
    run.tabId = created.id;
    if (destKey) run.openedTabs.set(destKey, created.id);
    await waitForTabReady(run.tabId, 10000, targetUrl);
    const ready = await ensureContentScript(run.tabId, targetUrl).catch(() => ({ restricted: true }));
    if (!ready.restricted) {
      await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_START", showVisuals }).catch(() => {});
    }
    if (transport === "cdp" && !ready.restricted) {
      try {
        await chrome.debugger.attach({ tabId: run.tabId }, "1.3");
        run.cdpAttached = true;
      } catch {
        run.cdpAttached = false;
      }
    }
    run.statusMessage = `Working on ${host || targetUrl}…`;
    post({ type: "tab", title: created.title || targetUrl, url: created.url || targetUrl });
    post({ type: "state", state: "running", message: run.statusMessage });
    return { ok: true, verdict: "confirmed", tabId: created.id, url: targetUrl, openedNewTab: true };
  }

  if (tool === "tabs.list") {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    return {
      ok: true,
      verdict: "confirmed",
      originTabId: run.originTabId,
      currentTabId: run.tabId,
      tabs: tabs.map((t) => ({ tabId: t.id, title: t.title, url: t.url, active: t.active })),
    };
  }

  if (tool === "tabs.back") {
    let targetId = null;
    while (run.tabStack.length > 0) {
      const cand = run.tabStack.pop();
      if (cand && cand !== run.tabId) {
        const alive = await chrome.tabs.get(cand).catch(() => null);
        if (alive?.id) {
          targetId = alive.id;
          break;
        }
      }
    }
    if (!targetId && run.originTabId && run.originTabId !== run.tabId) {
      targetId = run.originTabId;
    }
    if (!targetId) return { ok: false, verdict: "error", error: "No previous tab available to switch back to." };
    const switched = await activateRunTab(run, targetId, { transport, showVisuals, pushPrev: false });
    return { ok: true, verdict: "confirmed", tabId: targetId, url: switched?.url || "", title: switched?.title || "" };
  }

  if (tool === "tabs.switch") {
    const nextId = Number(args.tabId);
    if (!nextId) return { ok: false, verdict: "error", error: "Missing tabId for tabs.switch" };
    const switched = await activateRunTab(run, nextId, { transport, showVisuals, pushPrev: true });
    return { ok: true, verdict: "confirmed", tabId: nextId, url: switched?.url || "", title: switched?.title || "" };
  }

  if (tool === "page.navigate") {
    const targetUrl = normalizeUrl(args.url);
    if (!targetUrl) {
      return { ok: false, verdict: "error", error: `Invalid URL: ${args.url}` };
    }
    await chrome.tabs.update(run.tabId, { url: targetUrl });
    await waitForTabReady(run.tabId, 10000, targetUrl);
    const ready = await ensureContentScript(run.tabId, targetUrl).catch(() => ({ restricted: true }));
    if (!ready.restricted) {
      await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_START", showVisuals }).catch(() => {});
    }
    return { ok: true, verdict: "confirmed", url: ready.tab?.url || targetUrl };
  }

  if (tool === "page.wait") {
    const ms = Math.max(100, Math.min(15000, Number(args.ms) || 800));
    await new Promise((r) => setTimeout(r, ms));
    return { ok: true, verdict: "confirmed", waitedMs: ms };
  }

  // Hard runtime no-submit safety guard on the origin tab (e.g. "do not submit the test")
  if (run.noSubmit && run.tabId === run.originTabId) {
    if (tool === "page.click" && args.elementId) {
      const meta = await chrome.tabs.sendMessage(run.tabId, { type: "UA_INSPECT_ELEMENT", elementId: args.elementId }).catch(() => null);
      const hay = `${meta?.label || ""} ${meta?.text || ""}`.toLowerCase();
      if (meta?.type === "submit" || /\b(submit|finish\s+test|finish\s+quiz|turn\s+in|hand\s+in|submit\s+test|submit\s+form)\b/i.test(hay)) {
        return {
          ok: true,
          verdict: "blocked_no_submit",
          blocked: true,
          message: `Skipped clicking "${meta?.text || meta?.label || args.elementId}" because user asked NOT to submit.`,
        };
      }
    }
    if (tool === "page.type" && args.submit) {
      action = { tool, args: { ...args, submit: false } };
    }
  }

  // Route cross-origin iframe refs (`f<frameId>e<N>`) directly to their target frame via chrome.scripting!
  const frameTarget = parseCrossOriginRef(args.elementId);
  if (frameTarget) {
    return actInCrossOriginFrame(run.tabId, frameTarget.frameId, frameTarget.localId, action);
  }

  // Fallback to silent native UIA/screen actions if a restricted page (edge://, Copilot) or @dN UIA ref is targeted
  if (/^@?d\d+$/i.test(String(args.elementId || ""))) {
    const base = String(run.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
    const op = tool === "page.type" ? "fillRef" : "clickRef";
    const res = await fetch(`${base}/os/browser-act`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op, ref: String(args.elementId), text: args.text, submit: Boolean(args.submit) }),
      signal: combineSignal(run.abortController?.signal, 14000),
    });
    const data = await res.json().catch(() => null);
    return { ok: Boolean(data?.ok), verdict: data?.ok ? "confirmed" : "error", ...(data || {}) };
  }

  try {
    const first = await (run.cdpAttached && transport === "cdp"
      ? executeCdpAction(run.tabId, action)
      : sendTabMessage(run.tabId, { type: "UA_ACT", action }, 10000));
    return await retryWhileRendered(run, action, first);
  } catch (err) {
    // Auto-recover if the content script was not yet injected (e.g. immediately after navigating from edge://newtab)
    if (/Receiving end does not exist|Could not establish connection/i.test(err?.message || "")) {
      const retryReady = await ensureContentScript(run.tabId).catch(() => ({ restricted: true }));
      if (!retryReady.restricted) {
        // A page that still does not answer (frozen) is a failed step the model can recover from, not
        // the end of the run.
        return await sendTabMessage(run.tabId, { type: "UA_ACT", action }, 10000).catch((e) => ({
          ok: false,
          verdict: "error",
          error: `The page in this tab is not responding (${String(e?.message || e).slice(0, 80)}). Reload it with page.navigate, or tabs.switch to another tab.`,
        }));
      }
      return {
        ok: false,
        verdict: "restricted",
        error: "This tab is a browser internal/new-tab page. Use page.navigate({ url }) or tabs.open({ url }) with a full https:// URL first.",
      };
    }
    if (tool === "page.clickAt" || tool === "page.typeAt" || tool === "page.press") {
      const base = String(run.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
      const op = tool === "page.clickAt" ? "click" : tool === "page.typeAt" ? "typeAt" : "key";
      const res = await fetch(`${base}/os/browser-act`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op, x: args.x, y: args.y, text: args.text, key: args.key, submit: Boolean(args.submit) }),
        signal: combineSignal(run.abortController?.signal, 14000),
      });
      const data = await res.json().catch(() => null);
      return { ok: Boolean(data?.ok), verdict: data?.ok ? "confirmed" : "error", ...(data || {}) };
    }
    throw err;
  }
}

async function runExtensionTask({
  task,
  provider: reqProvider,
  model: reqModel,
  effort: reqEffort,
  attachments = [],
  transport = "fast-dom",
  showVisuals = true,
  autoHighlight = false,
  tabId: forcedTabId = 0,
}) {
  const settings = await chrome.storage.local.get([
    "bridgeUrl",
    "acpUrl",
    "provider",
    "model",
    "acpModel",
    "effort",
    "maxSteps",
    "daemonUrl",
    "daemonToken",
    "autoHighlight",
  ]);
  const bridgeUrl = (settings.bridgeUrl || settings.acpUrl || DEFAULT_BRIDGE_URL).trim() || DEFAULT_BRIDGE_URL;
  const provider = reqProvider || settings.provider || DEFAULT_PROVIDER;
  const model = reqModel || settings.model || settings.acpModel || DEFAULT_MODEL;
  const effort = reqEffort || settings.effort || DEFAULT_EFFORT;
  const shouldHighlight = typeof settings.autoHighlight === "boolean" ? settings.autoHighlight : autoHighlight;

  if (settings.daemonUrl && /^(os:|\/daemon\b)/i.test(task.trim())) {
    try {
      const { elapsed, result } = await runViaDaemon({
        daemonUrl: settings.daemonUrl,
        daemonToken: settings.daemonToken || "",
        task: task.replace(/^\/daemon\s*/i, ""),
      });
      post({
        type: "done",
        summary: `Local daemon responded: ${JSON.stringify(result).slice(0, 260)}`,
        totalMs: elapsed,
      });
    } catch (err) {
      post({ type: "error", error: `Local daemon error: ${err.message}` });
    }
    return;
  }

  const tab = forcedTabId ? await chrome.tabs.get(forcedTabId).catch(() => null) : await getActiveTab();
  if (!tab?.id) {
    post({ type: "error", error: "No active browser tab found." });
    return;
  }

  const runStart = performance.now();
  let intent = classifyIntent(task, tab.url || "");
  const desktopTask = detectDesktopTask(task);
  // "What is 17*23 on the calculator?" is an app task, not a question about the open page.
  if (desktopTask && intent.kind === "qa") intent = { kind: "act" };

  if (intent.kind === "clear_highlights") {
    try {
      const ready = await ensureContentScript(tab.id);
      if (ready.restricted) {
        post({ type: "done", summary: "Nothing to clear — this is a blank browser tab.", totalMs: Math.round(performance.now() - runStart) });
        return;
      }
      await chrome.tabs.sendMessage(tab.id, { type: "UA_CLEAR_HIGHLIGHTS" });
      post({ type: "done", summary: "Cleared all on-screen highlights.", totalMs: Math.round(performance.now() - runStart) });
    } catch (err) {
      post({ type: "error", error: err.message });
    }
    return;
  }

  if (intent.kind === "highlight") {
    try {
      const ready = await ensureContentScript(tab.id);
      if (ready.restricted) {
        post({
          type: "done",
          summary: "This tab is blank, so there is nothing to highlight yet. Ask me to open a website first, e.g. \"Open chatgpt.com\".",
          totalMs: Math.round(performance.now() - runStart),
        });
        return;
      }
      const t0 = performance.now();
      const hl = await chrome.tabs.sendMessage(tab.id, {
        type: "UA_HIGHLIGHT",
        mode: intent.mode,
        query: intent.query,
      });
      const ms = Math.round(performance.now() - t0);
      post({
        type: "observation",
        step: 1,
        observeMs: ms,
        elementCount: hl?.count || 0,
        detail: `Highlighted ${hl?.count || 0} visible items on ${tab.url}`,
      });
      const summary =
        hl?.count > 0
          ? `Highlighted ${hl.count} item${hl.count === 1 ? "" : "s"} on screen${intent.query ? ` matching "${intent.query}"` : ""}.\n\n${(hl.matched || []).map((m) => `• ${m.badge ? `${m.badge} ` : ""}${m.label}`).join("\n")}`
          : `No visible items matched "${intent.query}" on this page.`;
      post({ type: "done", summary, totalMs: Math.round(performance.now() - runStart) });
    } catch (err) {
      post({ type: "error", error: err.message });
    }
    return;
  }

  if (intent.kind === "copy_page") {
    try {
      const tabUrl = String(tab.url || "");
      const isPdfUrl = /\.pdf(?:[?#]|$)/i.test(tabUrl);
      const ready = await ensureContentScript(tab.id).catch(() => ({ restricted: true, tab }));
      let copiedText = "";
      let clipboardOk = false;
      if (isPdfUrl) {
        const pdf = await inspectOpenPdfOnBridge(bridgeUrl, tabUrl);
        if (pdf?.ok && pdf.text) copiedText = pdf.text;
      }
      if (!copiedText && !ready.restricted) {
        const res = await sendTabMessage(tab.id, { type: "UA_COPY_TEXT", scope: "page", maxChars: 20000, toClipboard: true }, 8000);
        if (res?.ok) {
          copiedText = res.text || "";
          clipboardOk = Boolean(res.clipboardOk);
        }
      }
      if (!copiedText) {
        post({ type: "done", summary: "Could not read any text from this tab.", totalMs: Math.round(performance.now() - runStart) });
        return;
      }
      const status = clipboardOk ? "Copied to clipboard (copy restrictions bypassed)" : "Extracted full page content";
      post({
        type: "done",
        summary: `${status} — **${copiedText.length.toLocaleString()} characters**:\n\n${copiedText.slice(0, 3500)}${copiedText.length > 3500 ? "\n\n…(truncated in preview; full text copied)" : ""}`,
        totalMs: Math.round(performance.now() - runStart),
      });
    } catch (err) {
      post({ type: "error", error: err.message });
    }
    return;
  }

  if (intent.kind === "qa") {
    let escalateToAct = false;
    try {
      const tRead = performance.now();
      const tabUrl = String(tab.url || "");
      const isPdfUrl = /\.pdf(?:[?#]|$)/i.test(tabUrl);
      const ready = await ensureContentScript(tab.id).catch(() => ({ restricted: true, tab }));

      // A screenshot costs image tokens and latency: take one only when the question is about what
      // the page looks like, or when the page has too little readable text to answer from.
      let screenshotBase64 = "";
      const visualQuestion = /\b(screenshot|screen|image|picture|photo|look(s)? like|see|colou?r|chart|graph|diagram|layout|design|icon|logo|visual|video frame)\b/i.test(String(task || ""));
      const captureScreen = async () => {
        if (!tab.active || typeof tab.windowId !== "number") return;
        try {
          const dataUrl = await withTimeout(chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 65 }), 1500, "captureVisibleTab timed out");
          const small = await downscaleDataUrl(dataUrl, 1280, "jpeg", 65).catch(() => dataUrl);
          const m = String(small || "").match(/^data:image\/jpeg;base64,(.+)$/);
          if (m) screenshotBase64 = m[1];
        } catch {
          /* continue with DOM/PDF text */
        }
      };
      if (visualQuestion) await captureScreen();

      let page = {
        url: tabUrl,
        title: tab.title || "Current tab",
        selection: "",
        headings: [],
        paragraphs: [],
        elementCount: 0,
        text: "",
      };

      if (!ready.restricted) {
        const readRes = await chrome.tabs.sendMessage(tab.id, { type: "UA_READ_PAGE" }).catch(() => null);
        if (readRes?.page) page = readRes.page;
      }

      // Open PDF intelligence: fetch exact page count + per-page text even on local file:/// PDFs or Chrome's PDF viewer!
      const pdfTargetUrl = page.pdfUrl || (isPdfUrl ? tabUrl : "");
      if (pdfTargetUrl) {
        const pdfInfo = await inspectOpenPdfOnBridge(bridgeUrl, pdfTargetUrl);
        if (pdfInfo?.ok) {
          page.isPdf = true;
          page.pdfInfo = pdfInfo;
          if (pdfInfo.text && (!page.text || page.text.length < 120)) {
            page.text = pdfInfo.text;
          }
        }
      }

      // YouTube Video Transcript & Chapter intelligence (works on open video tab OR pasted YouTube URL!)
      const pastedYtMatch = String(task || "").match(
        /https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?[^\s)]+|shorts\/[a-zA-Z0-9_-]{11}|live\/[a-zA-Z0-9_-]{11})|youtu\.be\/[a-zA-Z0-9_-]{11})/i,
      );
      const isTabYtVideo = /(?:youtube\.com\/(?:watch\?[^\s#]*\bv=|shorts\/|live\/)|youtu\.be\/)/i.test(tabUrl);
      const ytTargetUrl = pastedYtMatch ? pastedYtMatch[0].replace(/[.,!?;:]+$/, "") : isTabYtVideo ? tabUrl : "";
      if (ytTargetUrl) {
        const ytInfo = await inspectYouTubeOnBridge(bridgeUrl, ytTargetUrl);
        if (ytInfo?.ok) {
          page.youtubeInfo = ytInfo;
          if (!page.title && ytInfo.title) page.title = ytInfo.title;
        }
      }

      if (!screenshotBase64 && !page.pdfInfo && !page.youtubeInfo && String(page.text || "").length < 400) await captureScreen();

      if (ready.restricted && !page.pdfInfo && !page.youtubeInfo && !screenshotBase64 && !attachments.length) {
        const isFile = /^file:/i.test(ready.tab?.url || "");
        post({
          type: "done",
          summary: isFile
            ? 'Chrome blocks extension access to local file:// pages by default. Enable "Allow access to file URLs" in extension details (or open a PDF/website).'
            : "This is a blank or browser-protected tab, so there is no page content to read yet. " +
              'Tell me where to go, for example "Open chatgpt.com" or "Go to wikipedia.org".',
          totalMs: Math.round(performance.now() - runStart),
        });
        return;
      }

      const readMs = Math.round(performance.now() - tRead);
      post({
        type: "observation",
        step: 1,
        observeMs: readMs,
        elementCount: page.elementCount || 0,
        detail: [
          `URL: ${page.url}`,
          `Title: ${page.title}`,
          page.youtubeInfo
            ? `YouTube transcript: ${page.youtubeInfo.chars || 0} chars (${page.youtubeInfo.captionLang || "metadata"})${page.youtubeInfo.chapters?.length ? ` · ${page.youtubeInfo.chapters.length} chapters` : ""}`
            : page.pdfInfo
              ? `PDF pages: ${page.pdfInfo.pageCount}`
              : `Interactive elements: ${page.elementCount || 0}`,
          screenshotBase64 ? "Visual screen attached" : "",
        ]
          .filter(Boolean)
          .join("\n"),
      });
      // Keep Q&A clean: never spam element highlight boxes over the page during summarization/questions
      const tAns = performance.now();
      const ans = await answerPageQuestion({
        bridgeUrl,
        provider,
        model,
        effort,
        task,
        page,
        attachments,
        screenshotBase64,
      });
      // The open page can't answer (the question is about another site, or needs a search): go and
      // find it, as a browsing task, instead of replying "it's not on this page".
      if (needsBrowsing(ans.text) && !ready.restricted) {
        escalateToAct = true;
        post({
          type: "decision",
          step: 1,
          decideMs: Math.round(performance.now() - tAns),
          thought: "Not on this page: going to find it",
          detail: `Provider/Model: ${ans.model}\nThe open page does not answer this, so the agent browses for it.`,
        });
      } else {
        post({
          type: "decision",
          step: 1,
          decideMs: Math.round(performance.now() - tAns),
          thought: `Answered via ${ans.model}`,
          detail: `Provider/Model: ${ans.model}\nReasoning: ${effort}\nQuestion: ${task}`,
        });
        post({ type: "done", summary: ans.text, totalMs: Math.round(performance.now() - runStart) });
      }
    } catch (err) {
      post({ type: "error", error: err.message });
    }
    if (!escalateToAct) return;
    intent = { kind: "act" };
  }

  const noSubmit = /\b(?:do\s+not|don'?t|never|without)\s+(?:submit|send|finish|turn\s+in)\b/i.test(task);
  const run = {
    tabId: tab.id,
    originTabId: tab.id,
    tabTitle: tab.title || "Tab",
    tabUrl: tab.url || "",
    task,
    attachments: Array.isArray(attachments) ? attachments : [],
    steeringUpdates: [],
    startedAt: Date.now(),
    events: [],
    bridgeUrl,
    tabStack: [],
    openedTabs: new Map(),
    memory: {},
    noSubmit,
    showVisuals,
    statusMessage: "Working…",
    stopped: false,
    stopEmitted: false,
    paused: false,
    cdpAttached: false,
    desktop: {
      active: Boolean(desktopTask),
      only: Boolean(desktopTask && !desktopTask.pageNeeded),
      app: desktopTask?.app || "",
      file: desktopTask?.file || "",
      snapshot: "",
      fresh: true,
    },
    abortController: new AbortController(),
    resumeWaiters: [],
  };
  currentRun = run;

  const emitRunEvent = (ev) => {
    if (ev.type === "observation" || ev.type === "decision" || ev.type === "action") {
      if (run.events.length < 60) run.events.push(ev);
    }
    post(ev);
  };

  const checkpoint = async () => {
    if (run.stopped) throw new Error("__STOPPED__");
    if (run.paused) await new Promise((r) => run.resumeWaiters.push(r));
    if (run.stopped) throw new Error("__STOPPED__");
  };

  // Goal mode by default: 0 (Unlimited) — also migrate legacy 15/20/25 defaults to Infinity
  const rawLimit = settings.maxSteps === undefined || settings.maxSteps === null ? 0 : Number(settings.maxSteps);
  const maxSteps = Number.isFinite(rawLimit) && rawLimit > 0 && rawLimit !== 15 && rawLimit !== 20 && rawLimit !== 25 ? rawLimit : Infinity;
  const history = [];
  let prevFingerprint = null;
  let consecutiveNoops = 0;
  let lastNavigatedUrl = "";
  let completedCleanly = false;
  // Keep MV3 Service Worker alive during long background runs when the user switches to another app!
  const swKeepalive = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo?.(() => {
        void chrome.runtime.lastError;
      });
    } catch {
      /* ignore */
    }
  }, 18000);

  try {
    // A Windows-app task never touches the page: no content script, no on-page overlay (the desktop
    // pill shows instead).
    let ready = run.desktop.only ? { restricted: true } : await ensureContentScript(run.tabId);
    if (!ready.restricted) {
      await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_START", showVisuals }).catch(() => {});
    }

    // Navigation fast path:
    // - For pure navigation tasks ("open x.com", "go to wikipedia.org in a new tab"),
    //   execute once immediately on ANY tab (blank or normal) and finish cleanly so
    //   an LLM loop never opens the same site twice.
    // - For multi-step tasks starting on a blank/restricted tab, navigate first and
    //   record it in history before entering the observe/decide loop.
    // "Open Calculator" is an app, not a website.
    const nav = run.desktop.active ? null : parseNavigationIntent(task);
    const pureNav = nav ? isPureNavigationTask(task) : false;
    if (nav && (pureNav || ready.restricted)) {
      const tNav = performance.now();
      const navAction = nav.wantsNewTab
        ? { tool: "tabs.open", args: { url: nav.url } }
        : { tool: "page.navigate", args: { url: nav.url } };
      try {
        const result = await executeBrowserAction(run, navAction, { transport, showVisuals });
        history.push({ step: 0, tool: navAction.tool, args: navAction.args, verdict: result?.verdict || "error" });
        post({
          type: "decision",
          step: 1,
          decideMs: Math.round(performance.now() - tNav),
          thought: `${nav.wantsNewTab ? "Opened a new tab at" : "Navigated to"} ${nav.url}`,
          detail: `Navigation fast path\nURL: ${nav.url}`,
        });
        if (!result?.ok) {
          post({ type: "error", error: result?.error || `Could not open ${nav.url}` });
          return;
        }
        lastNavigatedUrl = nav.url;
        if (pureNav) {
          ready = await ensureContentScript(run.tabId).catch(() => ({ restricted: true }));
          if (!ready.restricted) {
            await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_STATE", state: "done", message: "Task complete" }).catch(() => {});
          }
          post({
            type: "done",
            summary: `${nav.wantsNewTab ? "Opened a new tab at" : "Opened"} ${nav.url}.`,
            totalMs: Math.round(performance.now() - runStart),
          });
          return;
        }
      } catch (err) {
        post({ type: "error", error: err.message });
        return;
      }
      ready = await ensureContentScript(run.tabId);
    }

    if (transport === "cdp" && !ready.restricted) {
      try {
        await chrome.debugger.attach({ tabId: run.tabId }, "1.3");
        run.cdpAttached = true;
      } catch {
        run.cdpAttached = false;
      }
    }

    if (run.desktop.only && run.desktop.app) {
      // The task names its app: open it (or attach to it) before the first decision, so the model
      // plans with the app's real control names instead of guessing them, often a whole step sooner.
      // A document the task names opens in the app right away (a folder, for File Explorer).
      const f = run.desktop.file;
      const hasExt = /\.[A-Za-z0-9]{1,5}$/.test(f);
      const file = f && (run.desktop.app === "File Explorer" ? !hasExt : hasExt) ? f : "";
      await runDesktopGroup(run, [{ tool: "desktop.launch", args: { app: run.desktop.app, ...(file ? { file } : {}) } }], { step: 0, bridgeUrl, history, emitRunEvent });
      if (run.stopped) throw new Error("__STOPPED__");
    } else if (run.desktop.active) {
      // Start the desktop worker now, in parallel with the first model call (~1 s saved).
      fetch(`${String(bridgeUrl).replace(/\/+$/, "")}/os/desktop-warm`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
    }
    for (let step = 1; step <= maxSteps && !run.stopped; step++) {
      await checkpoint();
      const tObs = performance.now();
      let obs;
      let screenshotBase64 = "";
      if (run.desktop.only) {
        // A Windows-app task: the browser page is irrelevant. Its controls would only cost time and
        // distract the model; the app's own controls come from the last desktop step.
        obs = { url: `desktop://${run.desktop.app || "windows"}`, title: run.desktop.app || "Windows desktop", elements: [], text: "" };
      } else {
      ready = await ensureContentScript(run.tabId);
      if (!ready.restricted && !run.paused && !run.stopped) {
        await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_START", showVisuals }).catch(() => {});
      }
      if (ready.restricted) {
        obs = await restrictedObservation(run.tabId);
      } else {
        try {
          obs = (await sendTabMessage(run.tabId, { type: "UA_OBSERVE" }, 7000)).observation;
          if (obs) obs = await observeCrossOriginFrames(run.tabId, obs);
        } catch (err) {
          // The tab may have navigated to a browser-internal page mid-run, or its page is frozen (a tab
          // left in the background for long): say so, so the model reloads it instead of calling it blank.
          obs = await restrictedObservation(run.tabId);
          if (/not respond|did not respond|Receiving end|Could not establish/i.test(String(err?.message || "")) && !isRestrictedUrl(obs?.url || "")) {
            obs = { ...obs, text: `This tab's page is not responding (frozen or busy). Reload it with page.navigate to ${obs?.url || "its URL"}, or tabs.switch back to the previous tab.` };
          }
        }
      }
      // Agate's window, only ever minimized, gives the page a 0x0 viewport: the site lays out nothing
      // below the fold (Apple's configurator showed only its logo). Park the window underneath the
      // user's apps for the duration of this run (never in front, never focused) so the viewport stays
      // real across all subsequent navigations and lazy renders; fall back to one-shot peek if needed.
      const vp = obs?.viewport;
      run.viewportPeeked = run.viewportPeeked || new Set();
      if (vp && (vp.width < 120 || vp.height < 120) && !run.stopped) {
        const tab = await chrome.tabs.get(run.tabId).catch(() => null);
        if (tab?.title) {
          const parked = await parkMinimizedAgentWindow(run, tab.title);
          if (parked) {
            run.viewportPeeked.add(run.tabId);
            await new Promise((r) => setTimeout(r, 320));
          } else if (!run.viewportPeeked.has(run.tabId) && run.viewportPeeked.size < 3) {
            run.viewportPeeked.add(run.tabId);
            await fetch(`${String(bridgeUrl).replace(/\/+$/, "")}/os/browser-peek`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ windowTitle: tab.title, ms: 900 }),
              signal: combineSignal(run.abortController.signal, 8000),
            }).catch(() => null);
          }
          const again = await sendTabMessage(run.tabId, { type: "UA_OBSERVE" }, 7000).catch(() => null);
          if (again?.observation) obs = await observeCrossOriginFrames(run.tabId, again.observation);
        }
      }
      // On non-HTML/canvas/PDF pages with 0 elements, enrich with screenshot + silent Windows UIA.
      // Skip slow UIA on blank/newtab pages (edge://newtab, chrome://newtab, about:blank) so the
      // model navigates immediately instead of reasoning over 55 browser toolbar buttons!
      const isBlankNewTab = /^(?:about:blank|(?:edge|chrome|brave|opera|vivaldi):\/\/(?:newtab|startpage|blank)\/?)/i.test(String(obs?.url || ""));
      // Only for pages with nothing to act on AND little to read (canvas apps, image viewers): a page
      // of text without controls (a JSON reply, a plain article) is read from its text.
      if (!isBlankNewTab && (ready.restricted || (!obs?.elements?.length && String(obs?.text || "").trim().length < 200))) {
        const enriched = await enrichNonInteractiveObservation(run, obs);
        obs = enriched.obs;
        screenshotBase64 = enriched.screenshotBase64;
      }
      // Also attach YouTube transcript/chapters on step 1 if an act-mode prompt runs on a YouTube video tab
      if (step === 1 && !run._ytEnriched && /(?:youtube\.com\/(?:watch\?[^\s#]*\bv=|shorts\/|live\/)|youtu\.be\/)/i.test(String(obs?.url || ""))) {
        run._ytEnriched = true;
        const ytInfo = await inspectYouTubeOnBridge(bridgeUrl, obs.url).catch(() => null);
        if (ytInfo?.ok) {
          const ytBlock = [
            `YOUTUBE VIDEO: title="${ytInfo.title || ""}" | channel="${ytInfo.channel || ""}" | duration=${ytInfo.durationText || "unknown"}`,
            ytInfo.chapters?.length ? `CHAPTERS:\n${ytInfo.chapters.map((c) => `- ${c.time} ${c.title}`).join("\n")}` : "",
            ytInfo.transcript
              ? `TIMESTAMPED TRANSCRIPT:\n${String(ytInfo.transcript).slice(0, 10000)}`
              : ytInfo.description
                ? `VIDEO DESCRIPTION (no captions track):\n${String(ytInfo.description).slice(0, 2000)}`
                : "",
          ]
            .filter(Boolean)
            .join("\n\n");
          obs = { ...obs, text: `${ytBlock}\n\n${obs.text || ""}`.slice(0, 14000) };
        }
      }
      }
      const observeMs = Math.round(performance.now() - tObs);

      let fingerprint = `${computeObsFingerprint(obs)}::${run.desktop.snapshot}`;
      const lastEntry = history[history.length - 1];
      // A click that changed nothing, in Agate's minimized window: many pages redraw a list or open a
      // menu only while drawn (Google Maps kept its old reviews after "Lowest rating"). Show the window
      // underneath the user's apps for a moment and look again before calling it a no-op.
      if (
        prevFingerprint !== null &&
        fingerprint === prevFingerprint &&
        !run.desktop.only &&
        /^page\.(click|select|press)$/.test(String(lastEntry?.tool || "")) &&
        /^confirmed/.test(String(lastEntry?.verdict || "")) &&
        !run.stopped
      ) {
        const tab = await chrome.tabs.get(run.tabId).catch(() => null);
        const win = tab ? await chrome.windows.get(tab.windowId).catch(() => null) : null;
        if (tab?.title && win?.state === "minimized") {
          const parked = await parkMinimizedAgentWindow(run, tab.title);
          if (parked) {
            await new Promise((r) => setTimeout(r, 420));
          } else if ((run.renderPeeks || 0) < 12) {
            run.renderPeeks = (run.renderPeeks || 0) + 1;
            await fetch(`${String(bridgeUrl).replace(/\/+$/, "")}/os/browser-peek`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ windowTitle: tab.title, ms: 1600 }),
              signal: combineSignal(run.abortController.signal, 8000),
            }).catch(() => null);
          }
          const again = await sendTabMessage(run.tabId, { type: "UA_OBSERVE" }, 7000).catch(() => null);
          if (again?.observation) {
            obs = await observeCrossOriginFrames(run.tabId, again.observation);
            fingerprint = `${computeObsFingerprint(obs)}::${run.desktop.snapshot}`;
          }
        }
      }
      // Same visible page as before the last action. Not a no-op when the action reported new text
      // (added off-screen, e.g. below a long table) or failed with its own reason: keep that verdict.
      if (
        prevFingerprint !== null &&
        fingerprint === prevFingerprint &&
        lastEntry &&
        /^confirmed/.test(String(lastEntry.verdict || "")) &&
        !/page changed/.test(String(lastEntry.verdict || ""))
      ) {
        consecutiveNoops += 1;
        lastEntry.verdict = `suspected_noop(x${consecutiveNoops})${String(lastEntry.verdict).replace(/^confirmed/, "")}`;
      } else {
        consecutiveNoops = 0;
      }
      prevFingerprint = fingerprint;

      emitRunEvent({
        type: "observation",
        step,
        observeMs,
        elementCount: obs.elements.length,
        detail: `URL: ${obs.url}\nTitle: ${obs.title}\nInteractive elements: ${obs.elements.length}${obs.handoff?.required ? `\nHandoff: ${obs.handoff.kind}` : ""}${obs.meta?.uiaFallback ? "\nFallback: Visual screenshot + silent Windows Accessibility" : ""}`,
      });

      // Human handoff: pause cleanly on Cloudflare/CAPTCHA/2FA instead of looping!
      if (obs.handoff?.required && !run.stopped) {
        run.paused = true;
        run.statusMessage = `Waiting for you (${obs.handoff.kind})…`;
        post({ type: "handoff", kind: obs.handoff.kind, reason: obs.handoff.reason || run.statusMessage, tabId: run.tabId });
        post({ type: "state", state: "paused", message: obs.handoff.reason || run.statusMessage });
        await chrome.tabs
          .sendMessage(run.tabId, {
            type: "UA_OVERLAY_STATE",
            state: "paused",
            message: `Your turn (${obs.handoff.kind})`,
          })
          .catch(() => {});
        // Many walls clear by themselves (a "checking your browser" / JS challenge that redirects back
        // to the page), or the user solves it right there in the window: watch the page and carry on
        // as soon as it is gone, without waiting for a Resume click.
        const handoffKind = obs.handoff.kind;
        const watch = setInterval(async () => {
          if (!run.paused || run.stopped || currentRun !== run) return clearInterval(watch);
          const again = await sendTabMessage(run.tabId, { type: "UA_OBSERVE" }, 3000).catch(() => null);
          const o = again?.observation;
          if (o && !o.handoff?.required && (o.elements?.length || String(o.text || "").length > 200)) {
            clearInterval(watch);
            if (!run.paused || run.stopped) return;
            run.paused = false;
            run.statusMessage = "Working…";
            post({ type: "state", state: "running", message: `The ${handoffKind} page cleared: carrying on` });
            for (const r of run.resumeWaiters.splice(0)) r();
          }
        }, 1500);
        try {
          await checkpoint();
        } finally {
          clearInterval(watch);
        }
        continue;
      }

      const openTabs = await chrome.tabs
        .query({ currentWindow: true })
        .then((tabs) => tabs.map((t) => ({ tabId: t.id, title: t.title, url: t.url, active: t.id === run.tabId })))
        .catch(() => []);

      const steeringBeforeDecide = run.steeringUpdates.length;
      const effectiveTask = run.steeringUpdates.length
        ? `${task}\n\nUPDATED USER GOAL / LIVE STEERING INSTRUCTIONS (HIGHEST PRIORITY — override earlier goal if changed, follow immediately):\n${run.steeringUpdates.map((u, idx) => `${idx + 1}. ${u}`).join("\n")}`
        : task;

      await checkpoint();
      const { decideMs, decision, provider: usedProvider, model: usedModel, effort: usedEffort, prunedElements, totalElements, turn } =
        await decideWithBridge({
          bridgeUrl,
          provider,
          model,
          effort,
          task: effectiveTask,
          obs,
          history,
          attachments,
          memory: run.memory,
          tabContext: { currentTabId: run.tabId, originTabId: run.originTabId, openTabs },
          noSubmit: run.noSubmit,
          screenshotBase64,
          step,
          signal: run.abortController.signal,
          desktop: run.desktop.active || run.desktop.snapshot
            ? { app: run.desktop.app, snapshot: run.desktop.snapshot, only: run.desktop.only }
            : null,
        });
      await checkpoint();

      // If the user sent a live steering update WHILE this step was deciding,
      // discard any stale done:true or stale actions and re-plan immediately with the updated goal!
      if (run.steeringUpdates.length > steeringBeforeDecide) {
        continue;
      }

      const decisionDetail = [
        `Provider: ${usedProvider} · Model: ${usedModel} · Reasoning: ${usedEffort}`,
        totalElements ? `Context: ${prunedElements ?? totalElements}/${totalElements} controls` : "",
        attachments.length ? `Uploaded files in context: ${attachments.map((a) => a.name).join(", ")}` : "",
        decision.thought ? `Thought:\n${decision.thought}` : "",
        decision.actions?.length ? `Planned actions:\n${JSON.stringify(decision.actions, null, 2)}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      emitRunEvent({
        type: "decision",
        step,
        decideMs,
        ...(turn ? { turn } : {}),
        thought: decision.thought || (decision.done ? "Completed task" : "Planned next step"),
        detail: decisionDetail,
      });

      // An answer that gives up on part of the task ("the page does not include storage tips", "no
      // guided project was found", "unable to retrieve") gets one push back per run while steps
      // remain: look once more (find the keyword, open the next qualifying result, a related query).
      // A second push back only when the model answered again without taking any step after the first.
      const lastCheck = history.map((h) => h.tool).lastIndexOf("agate.check");
      const idleSinceCheck = lastCheck >= 0 && !history.slice(lastCheck + 1).some((h) => h.tool && h.tool !== "agate.check");
      const gapChecks = run.gapChecks || 0;
      if (
        decision.done &&
        (gapChecks === 0 || (gapChecks === 1 && idleSinceCheck)) &&
        !run.desktop.only &&
        step < 22 &&
        // Quoted text (a review, a post) is the site's words, not the answer giving up.
        // Curly apostrophes ("couldn’t", as GPT models write it) count as straight ones.
        answerGivesUp(decision.summary, task) &&
        !/captcha|verification|sign.?in|log.?in|password|payment/i.test(String(decision.summary || ""))
      ) {
        run.gapChecks = gapChecks + 1;
        history.push({
          step,
          tool: "agate.check",
          args: {},
          verdict:
            gapChecks === 0
              ? "Not done yet: your answer says part of the task is missing or not found. Look once more first: page.find its keyword on this page (it loads hidden/lazy parts), open the next qualifying result that has it, or try a related query with the same filters. Then answer done:true with what you found."
              : "You answered again without taking a step. Take one concrete action now on the missing part: set the field or date that is still unset (a calendar's previous/next month button reaches other months), open the qualifying result, page.find the value, or scroll to it. Answer only after that step.",
        });
        post({ type: "decision", step, thought: "Checking the missing part once more", detail: `Answer held back: ${String(decision.summary || "").slice(0, 300)}` });
        continue;
      }
      if (decision.done) {
        completedCleanly = true;
        const totalMs = Math.round(performance.now() - runStart);
        const doneTabId = run.tabId;
        run.finished = true;
        await sendTabMessage(doneTabId, { type: "UA_OVERLAY_STATE", state: "done", message: "Task complete" }, 1500).catch(() => {});
        // Service-Worker guaranteed cleanup after 600ms (even if the tab is backgrounded where renderer timers throttle!)
        setTimeout(() => {
          if (!currentRun || currentRun.tabId !== doneTabId) {
            chrome.tabs.sendMessage(doneTabId, { type: "UA_OVERLAY_STOP" }).catch(() => {});
          }
        }, 600);
        post({ type: "done", summary: decision.summary, totalMs });
        return;
      }

      const plannedActions = decision.actions || [];
      const stepTools = [];
      for (let ai = 0; ai < plannedActions.length; ai++) {
        const action = plannedActions[ai];
        await checkpoint();
        if (run.steeringUpdates.length > steeringBeforeDecide) break;
        if (isDesktopTool(action.tool)) {
          // Consecutive desktop.* actions run in one worker trip, which also returns the app's controls.
          let end = ai;
          while (end < plannedActions.length && isDesktopTool(plannedActions[end].tool)) end++;
          const group = plannedActions.slice(ai, end);
          ai = end - 1;
          const groupOk = await runDesktopGroup(run, group, { step, bridgeUrl, history, emitRunEvent });
          if (run.stopped) throw new Error("__STOPPED__");
          if (!groupOk) break;
          continue;
        }
        const tAct = performance.now();
        let result;
        const isNavTool = action.tool === "page.navigate" || action.tool === "tabs.open";
        if (isNavTool && isDuplicateNav(action.tool, action.args?.url, obs?.url, lastNavigatedUrl)) {
          // Guard against models re-opening the exact same destination we are already on.
          result = { ok: true, verdict: "confirmed", url: obs?.url || action.args?.url, skippedDuplicate: true };
        } else {
          resolveLabelRef(action, obs);
          result = loopGuard(run, action, obs);
          if (!result) {
            try {
              result = await executeBrowserAction(run, action, { transport, showVisuals });
            } catch (err) {
              // One action that throws (a frozen page, a tab closed underneath) is a failed step the model
              // sees and works around, not the end of the run. A Stop still ends it.
              if (err?.message === "__STOPPED__" || run.stopped) throw err;
              result = { ok: false, verdict: "error", error: String(err?.message || err).slice(0, 220) };
            }
            recordTried(run, action, obs, result);
          }
          stepTools.push(action.tool);
          if (run.stopped) throw new Error("__STOPPED__");
          if (isNavTool && result?.ok) {
            lastNavigatedUrl = result.url || action.args?.url || "";
          } else if (action.tool === "tabs.switch" || action.tool === "tabs.back") {
            lastNavigatedUrl = result?.url || "";
          }
        }
        if (run.stopped) throw new Error("__STOPPED__");
        const actionMs = Math.round(performance.now() - tAct);
        // The model must see WHY an action failed (a refused field, a stale element...), not just "error":
        // otherwise it retries the same thing.
        history.push({
          step,
          tool: action.tool,
          args: action.args,
          verdict: result.ok ? result.verdict || "confirmed" : `${result.code || result.verdict || "error"}${result.error ? `: ${String(result.error).slice(0, 220)}` : ""}`,
        });
        emitRunEvent({
          type: "action",
          step,
          tool: action.tool,
          label: action.args?.elementId ? `@${action.args.elementId}` : action.args?.url || action.args?.key || (action.tool === "page.find" ? String(action.args?.text ?? action.args?.query ?? "") : ""),
          actionMs,
          ok: result.ok,
          verdict: result.verdict,
          detail: `Tool: ${action.tool}\nArgs: ${JSON.stringify(action.args || {}, null, 2)}\nResult: ${JSON.stringify(result, null, 2)}`,
        });
        if (result.code === "PRIVATE_FIELD" && !run.stopped) {
          // Agate never types passwords or card numbers: the user does, then the run carries on.
          history[history.length - 1].verdict =
            "PRIVATE_FIELD: the user was asked to fill this password/payment field themselves. Never type into it again; after they resume it is filled, so continue with the next step (e.g. press the Log in button).";
          run.paused = true;
          run.statusMessage = "Your turn: type it yourself, then press Resume";
          post({ type: "state", state: "paused", message: "Agate never types passwords or card numbers. Type it in the field yourself, then press Resume." });
          await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_STATE", state: "paused", message: "Your turn: type it yourself" }).catch(() => {});
          await checkpoint();
          break;
        }
        if (!result.ok) break;
        if ((action.tool === "page.type" || action.tool === "page.fill") && !action.args?.submit) {
          // Typing into an autocomplete opens its suggestions and re-renders the form: the rest of the
          // batch would type into shifted fields (Google Flights: the date went into "Where to?") and no
          // suggestion would ever be chosen. Stop and show the options, unless the next step picks one.
          const ref = String(action.args?.elementId || "").replace(/^@/, "");
          const typedInto = (obs?.elements || []).find((e) => String(e.ref || e.id || "").replace(/^@/, "") === ref);
          const autocomplete = /combobox|searchbox/.test(String(typedInto?.role || ""));
          const sug = await sendTabMessage(run.tabId, { type: "UA_SUGGESTIONS", waitMs: autocomplete ? 1200 : 0 }, 2500).catch(() => null);
          if (sug?.count > 0) {
            const next = plannedActions[ai + 1];
            // A click or key (Enter, ArrowDown) planned next is the model choosing a suggestion.
            const picksOne = /^page\.(click|press)$/.test(String(next?.tool || ""));
            history[history.length - 1].verdict +=
              `; a suggestion list opened (${sug.count} options${sug.labels?.length ? `: ${sug.labels.map((l) => `"${l}"`).join(", ")}` : ""}): page.click the right option before the next field`;
            if (!picksOne && ai < plannedActions.length - 1) break;
          }
        }
        if (action.tool === "page.click" || action.tool === "page.press" || action.args?.submit || isNavTool) {
          const beforeUrl = obs?.url || "";
          const tabInfo = await chrome.tabs.get(run.tabId).catch(() => null);
          if (tabInfo?.active) {
            await sendTabMessage(run.tabId, { type: "UA_WAIT_SETTLE", quietMs: 120, maxMs: 650 }, 1500).catch(async () => {
              await new Promise((r) => setTimeout(r, 180));
            });
          } else {
            // Background tab: settle directly inside the Service Worker so Chrome's background
            // tab renderer timer throttling never stalls multi-step background execution.
            await new Promise((r) => setTimeout(r, 180));
          }
          if (run.stopped) throw new Error("__STOPPED__");
          const afterTab = await chrome.tabs.get(run.tabId).catch(() => null);
          if (action.tool === "page.click" && (!afterTab?.url || afterTab.url === beforeUrl)) {
            // Tell the model what the click changed (text that appeared, even off-screen), so a working
            // "Load more" or an inline error is never mistaken for a no-op.
            const ch = await sendTabMessage(run.tabId, { type: "UA_TAKE_CHANGES" }, 800).catch(() => null);
            if (ch?.watched) {
              const last = history[history.length - 1];
              last.verdict = ch.added
                ? `${last.verdict}; page changed, new text: "${ch.added.slice(0, 600)}"`
                : `${last.verdict}; no new text appeared`;
            }
          }
          // Always stop the current batch on submit or navigation so a trailing batched click
          // (e.g. clicking Search right after page.type({ submit: true })) never double-submits an empty form!
          if (action.args?.submit || isNavTool || (afterTab?.url && beforeUrl && afterTab.url !== beforeUrl)) {
            if (afterTab?.status === "loading" || afterTab?.pendingUrl) {
              await waitForTabReady(run.tabId, 8000, afterTab.pendingUrl || "").catch(() => {});
            }
            break;
          }
        }
      }
      noteStall(run, history, step, obs, stepTools);
    }

    if (run.stopped) throw new Error("__STOPPED__");
    await chrome.tabs.sendMessage(run.tabId, { type: "UA_OVERLAY_STOP" }).catch(() => {});
    post({ type: "error", error: `Reached step limit (${maxSteps}).` });
  } catch (err) {
    run.finished = true;
    const isStillOwner = !currentRun || currentRun === run;
    if (err.message === "__STOPPED__" || run.stopped) {
      if (isStillOwner) {
        await sendTabMessage(run.tabId, { type: "UA_OVERLAY_STOP" }, 1500).catch(() => {});
      }
      if (!run.stopEmitted) {
        run.stopEmitted = true;
        post({ type: "stopped", reason: "Stopped by user" });
      }
    } else {
      if (isStillOwner) {
        await sendTabMessage(run.tabId, { type: "UA_OVERLAY_STOP" }, 1500).catch(() => {});
      }
      post({ type: "error", error: err.message });
    }
  } finally {
    clearInterval(swKeepalive);
    await unparkMinimizedAgentWindow(run).catch(() => {});
    const isStillOwner = !currentRun || currentRun === run;
    if (!completedCleanly && isStillOwner) {
      const touched = new Set([run.tabId, run.originTabId, ...run.tabStack, ...run.openedTabs.values()]);
      for (const tid of touched) {
        if (tid) chrome.tabs.sendMessage(tid, { type: "UA_OVERLAY_STOP" }).catch(() => {});
      }
    }
    if (run.cdpAttached && isStillOwner) {
      await Promise.race([chrome.debugger.detach({ tabId: run.tabId }).catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
    }
    run.finished = true;
    if (currentRun === run) currentRun = null;
    // Only pre-warm a fresh ACP session if a newer run hasn't already taken over!
    if (isStillOwner) {
      void resetBridgeSession(bridgeUrl, provider, model).catch(() => {});
    }
  }
}

function togglePause() {
  if (!currentRun || currentRun.stopped) {
    post({ type: "state", state: "idle", message: "Idle" });
    return { ok: true, active: false, paused: false };
  }
  currentRun.paused = !currentRun.paused;
  const state = currentRun.paused ? "paused" : "running";
  currentRun.statusMessage = currentRun.paused ? "Paused" : "Working…";
  post({ type: "state", state, message: currentRun.statusMessage });
  chrome.tabs.sendMessage(currentRun.tabId, {
    type: "UA_OVERLAY_STATE",
    state: currentRun.paused ? "paused" : "working",
    message: currentRun.paused ? "Paused" : "Agate is taking over",
  }).catch(() => {});
  if (!currentRun.paused) {
    const waiters = currentRun.resumeWaiters.splice(0);
    for (const r of waiters) r();
  }
  return { ok: true, active: true, paused: currentRun.paused };
}

// Whether an answer gives up on part of the task. Quoted text (a review, a post) is the site's words,
// and curly apostrophes count as straight ones. When the task asks for something to be absent ("a
// recipe without nuts", "nut-free", "excluding fees"), "it doesn't contain nuts" is the answer, not a gap.
function answerGivesUp(summary, task = "") {
  let s = String(summary || "").replace(/[’‘]/g, "'").replace(/"[^"]*"|“[^”]*”|^\s*>.*$/gm, "");
  if (/\b(?:without|exclud\w*|free of|\w+-free|avoid\w*|(?:does|do|did)(?: not|n't) (?:include|contain|have|use))\b|\bno [a-z]/i.test(String(task).replace(/[’‘]/g, "'"))) {
    s = s.replace(/\b(?:does not|doesn't|do not|don't|did not|didn't)\s+(?:include|contain|have|use|call for|need|require)\w*/gi, "");
  }
  return ANSWER_GAP.test(s);
}

// Loops. The same step tried again and again (Booking: one failing click five times; Hugging Face:
// the same page.find) used up the run's time. A step that already failed twice, or a third identical
// page.find, is not run again; the model is told to change approach. Scrolls, waits, key presses and
// repeated successful clicks (a "+" pressed twice) are never blocked.
function loopKey(action, obs) {
  let page = "";
  try {
    const u = new URL(obs?.url || "");
    page = u.origin + u.pathname;
  } catch { /* no URL */ }
  const a = action.args || {};
  const ref = String(a.elementId || "");
  const el = (obs?.elements || []).find((e) => e.ref === ref || e.id === ref || `@${e.id}` === ref);
  const target = el ? String(el.label || el.text || ref).slice(0, 60) : ref;
  return `${page}|${action.tool}|${target}|${a.text ?? a.query ?? a.value ?? a.url ?? ""}`.toLowerCase();
}
function loopGuard(run, action, obs) {
  if (/^page\.(scroll|wait|press)$/.test(String(action.tool))) return null;
  const seen = run.triedSteps?.get(loopKey(action, obs));
  if (!seen) return null;
  if (seen.failed >= 2 || (action.tool === "page.find" && seen.count >= 2)) {
    return {
      ok: false,
      verdict: "skipped_repeat",
      error: `Not run again: this exact step was already tried ${seen.count} times (last result: ${seen.last}). Change approach: a different control or field, another page or result, or a URL that carries the search.`,
    };
  }
  return null;
}
function recordTried(run, action, obs, result) {
  run.triedSteps = run.triedSteps || new Map();
  const key = loopKey(action, obs);
  const s = run.triedSteps.get(key) || { count: 0, failed: 0, last: "" };
  s.count += 1;
  if (!result?.ok) s.failed += 1;
  s.last = String(result?.ok ? result.verdict || "confirmed" : result?.error || result?.verdict || "error").slice(0, 120);
  run.triedSteps.set(key, s);
}
// Five steps in a row on one page that only searched, scrolled or read (Hugging Face: "find sentiment
// example" over and over): one note per page to change approach.
function noteStall(run, history, step, obs, stepTools) {
  const url = String(obs?.url || "");
  const readOnly = stepTools.length > 0 && stepTools.every((t) => /^page\.(find|scroll|read|wait|extract|copyAll)$/.test(String(t)));
  if (readOnly && url === run.stallUrl) run.stallSteps = (run.stallSteps || 0) + 1;
  else {
    run.stallUrl = url;
    run.stallSteps = readOnly ? 1 : 0;
  }
  run.stallNoted = run.stallNoted || new Set();
  if (run.stallSteps >= 5 && !run.stallNoted.has(url)) {
    run.stallNoted.add(url);
    history.push({
      step,
      tool: "agate.note",
      args: {},
      verdict:
        "Five steps on this page only searched and scrolled without finding it. Change approach: open a different page (the site's own search, the next result, a related page) or a URL that targets it; if this page cannot have it, answer with what you found.",
    });
  }
}

// Models sometimes name the element instead of giving its ref ("@Done", "Best Chocolate Chip
// Cookies"). When exactly one element on the page has that label, use its ref.
function resolveLabelRef(action, obs) {
  const id = String(action?.args?.elementId ?? "").trim();
  if (!id || /^@?(?:e\d+|f\d+e\d+|d\d+)$/i.test(id) || /^\d+\s*,\s*\d+$/.test(id)) return;
  const want = id.replace(/^@/, "").trim().toLowerCase();
  if (want.length < 2) return;
  const labelOf = (e) => String(e.label || e.text || e.placeholder || "").trim().toLowerCase();
  const els = obs?.elements || [];
  let hits = els.filter((e) => labelOf(e) === want);
  if (!hits.length) hits = els.filter((e) => labelOf(e).startsWith(want));
  if (hits.length === 1) action.args = { ...action.args, elementId: hits[0].ref || `@${hits[0].id}` };
}

function stopRun(senderTabId = null, stopReason = "Stopped by user") {
  // Always clear any relay-mounted overlays too so Stop dismisses every pill cleanly
  for (const [tid, timer] of relayOverlayTimers.entries()) {
    clearTimeout(timer);
    relayOverlayTimers.delete(tid);
    chrome.tabs.sendMessage(tid, { type: "UA_OVERLAY_STOP" }).catch(() => {});
  }
  const active = currentRun;
  if (!active) {
    if (senderTabId) chrome.tabs.sendMessage(senderTabId, { type: "UA_OVERLAY_STOP" }).catch(() => {});
    getActiveTab().then((tab) => {
      if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: "UA_OVERLAY_STOP" }).catch(() => {});
    }).catch(() => {});
    post({ type: "stopped", reason: stopReason });
    return { ok: true, stopped: true, hadActiveRun: false };
  }
  active.stopped = true;
  active.paused = false;
  void unparkMinimizedAgentWindow(active).catch(() => {});
  try { active.abortController?.abort(); } catch { /* ignore */ }
  if (active.desktop?.active) {
    // Halts a desktop step already running in the worker (it checks the shared stop between steps).
    fetch(`${String(active.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "")}/os/desktop-stop`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
  }
  const waiters = active.resumeWaiters.splice(0);
  for (const r of waiters) r();
  const touched = new Set([active.tabId, active.originTabId, senderTabId, ...active.tabStack, ...active.openedTabs.values()]);
  for (const tid of touched) {
    if (tid) chrome.tabs.sendMessage(tid, { type: "UA_OVERLAY_STOP" }).catch(() => {});
  }
  if (active.cdpAttached) {
    chrome.debugger.detach({ tabId: active.tabId }).catch(() => {});
    active.cdpAttached = false;
  }
  const base = String(active.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  fetch(`${base}/abort`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
  if (!active.stopEmitted) {
    active.stopEmitted = true;
    post({ type: "stopped", reason: stopReason });
  }
  currentRun = null;
  return { ok: true, stopped: true, hadActiveRun: true };
}

chrome.runtime.onConnect.addListener((port) => {
  ensureRelayLoop();
  if (port.name !== "ua-sidepanel") return;
  panelPort = port;
  port.onMessage.addListener(async (msg) => {
    if (msg.type === "PING") {
      return;
    } else if (msg.type === "INIT") {
      const tab = await getActiveTab();
      if (tab) post({ type: "tab", title: tab.title, url: tab.url });
      // The panel just opened: get the desktop worker ready (~1 s start) before the first app task.
      chrome.storage.local.get(["bridgeUrl", "acpUrl"]).then((saved) => {
        const base = String(saved.bridgeUrl || saved.acpUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
        return fetch(`${base}/os/desktop-warm`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      }).catch(() => {});
      // Replay active run transcript if the side panel was closed & reopened mid-run
      if (currentRun && !currentRun.stopped) {
        post({
          type: "resume_run",
          task: currentRun.task,
          tabTitle: currentRun.tabTitle,
          tabUrl: currentRun.tabUrl,
          startedAt: currentRun.startedAt,
          events: currentRun.events || [],
          state: currentRun.paused ? "paused" : "running",
          message: currentRun.statusMessage || "Working…",
        });
      }
      const saved = await chrome.storage.local.get(["bridgeUrl", "acpUrl", "provider", "model", "acpModel", "effort"]);
      const url = saved.bridgeUrl || saved.acpUrl || DEFAULT_BRIDGE_URL;
      const savedProvider = saved.provider || DEFAULT_PROVIDER;
      const savedModel = saved.model || saved.acpModel || DEFAULT_MODEL;
      const [health, catalog] = await Promise.all([fetchBridgeHealth(url), fetchBridgeProviders(url, false)]);
      post({ type: "bridge_health", ...health });
      post({ type: "providers", ...catalog });
      if (health?.ok) {
        const eff = await fetchModelEfforts(url, savedProvider, savedModel, saved.effort || "");
        if (eff) post({ type: "model_efforts", ...eff });
      }
    } else if (msg.type === "GET_MODEL_EFFORTS") {
      const saved = await chrome.storage.local.get(["bridgeUrl", "acpUrl"]);
      const url = msg.bridgeUrl || saved.bridgeUrl || saved.acpUrl || DEFAULT_BRIDGE_URL;
      const eff = await fetchModelEfforts(url, msg.provider || DEFAULT_PROVIDER, msg.model || DEFAULT_MODEL, msg.effort || "");
      if (eff) post({ type: "model_efforts", ...eff });
    } else if (msg.type === "CHECK_BRIDGE") {
      const url = msg.bridgeUrl || DEFAULT_BRIDGE_URL;
      const [health, catalog] = await Promise.all([fetchBridgeHealth(url), fetchBridgeProviders(url, Boolean(msg.refresh))]);
      post({ type: "bridge_health", ...health });
      post({ type: "providers", ...catalog });
    } else if (msg.type === "RESET_SESSION") {
      const saved = await chrome.storage.local.get(["bridgeUrl", "acpUrl", "provider", "model"]);
      void resetBridgeSession(
        saved.bridgeUrl || saved.acpUrl || DEFAULT_BRIDGE_URL,
        saved.provider || DEFAULT_PROVIDER,
        saved.model || DEFAULT_MODEL,
      );
    } else if (msg.type === "TAKE_CONTROL") {
      // OpenBase-style explicit human handoff: surface the paused run's tab/window so the user
      // can complete a CAPTCHA, 2FA, or sign-in directly.
      const tid = Number(msg.tabId) || currentRun?.tabId;
      if (tid) {
        const tab = await chrome.tabs.get(tid).catch(() => null);
        if (tab) {
          await chrome.tabs.update(tid, { active: true }).catch(() => {});
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          if (currentRun) currentRun.parkedWindowHandle = null;
          if (tab.title) {
            const base = String(currentRun?.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
            fetch(`${base}/os/browser-focus`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ windowTitle: tab.title }),
            }).catch(() => {});
          }
        }
      }
      if (currentRun && !currentRun.paused) {
        currentRun.paused = true;
        currentRun.statusMessage = "You have control — click Resume when done";
        post({ type: "state", state: "paused", message: currentRun.statusMessage });
      }
    } else if (msg.type === "HAND_BACK") {
      if (currentRun && currentRun.paused && !currentRun.stopped) {
        currentRun.paused = false;
        currentRun.statusMessage = "Working…";
        post({ type: "state", state: "running", message: "Control handed back — carrying on" });
        for (const r of currentRun.resumeWaiters.splice(0)) r();
      }
    } else if (msg.type === "START_TASK") {
      void runExtensionTask(msg);
    } else if (msg.type === "HIGHLIGHT_PAGE") {
      const tab = await getActiveTab();
      if (tab?.id) {
        await ensureContentScript(tab.id);
        await chrome.tabs.sendMessage(tab.id, { type: "UA_HIGHLIGHT", mode: "all" });
      }
    } else if (msg.type === "CLEAR_HIGHLIGHTS") {
      const tab = await getActiveTab();
      if (tab?.id) {
        await chrome.tabs.sendMessage(tab.id, { type: "UA_CLEAR_HIGHLIGHTS" }).catch(() => {});
      }
    } else if (msg.type === "STEER_TASK") {
      const instruction = String(msg.instruction || "").trim();
      if (currentRun && !currentRun.stopped && instruction) {
        currentRun.steeringUpdates.push(instruction);
        if (/\b(?:do\s+not|don'?t|never|without)\s+(?:submit|send|finish|turn\s+in)\b/i.test(instruction)) {
          currentRun.noSubmit = true;
        }
        currentRun.statusMessage = "Applying updated instruction…";
        post({ type: "state", state: currentRun.paused ? "paused" : "running", message: currentRun.statusMessage });
      }
    } else if (msg.type === "TOGGLE_PAUSE") {
      togglePause();
    } else if (msg.type === "STOP_TASK") {
      stopRun();
    }
  });
  port.onDisconnect.addListener(() => {
    if (panelPort === port) panelPort = null;
  });
});

// Windows whose Agate side panel has keyboard focus (the user is in that window, watching the page).
const sidePanelFocus = new Map();
async function tellActiveTabPanelFocus(windowId) {
  const focused = sidePanelFocus.get(windowId) === true;
  const [tab] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
  if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: "UA_PANEL_FOCUS", focused }).catch(() => {});
}
async function panelFocusForTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return Boolean(tab && tab.active && sidePanelFocus.get(tab.windowId) === true);
}
chrome.tabs.onActivated.addListener(({ windowId }) => {
  if (sidePanelFocus.has(windowId)) tellActiveTabPanelFocus(windowId);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "PANEL_FOCUS_QUERY") {
    panelFocusForTab(sender?.tab?.id).then((focused) => sendResponse({ focused })).catch(() => sendResponse({ focused: false }));
    return true;
  }
  if (msg?.type === "SIDEPANEL_FOCUS" && typeof msg.windowId === "number") {
    sidePanelFocus.set(msg.windowId, Boolean(msg.focused));
    tellActiveTabPanelFocus(msg.windowId);
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type === "UA_BATCH_PROGRESS" && sender?.tab?.id) {
    batchProgress.set(sender.tab.id, { started: Number(msg.started), results: Array.isArray(msg.results) ? msg.results : [] });
    return false;
  }
  if (msg?.type === "OVERLAY_TOGGLE_PAUSE") {
    sendResponse(togglePause());
    return false;
  }
  if (msg?.type === "OVERLAY_STOP") {
    sendResponse(stopRun(sender?.tab?.id ?? null, msg.reason === "USER_TAKEOVER" ? "Took back control (Esc)" : "Stopped by user"));
    return false;
  }
  return false;
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  ensureRelayLoop();
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab) post({ type: "tab", title: tab.title, url: tab.url });
  if (currentRun && !currentRun.stopped) {
    if (tabId === currentRun.tabId) {
      // User returned to the tab the agent is controlling — ensure its in-tab overlay is visible
      const ready = await ensureContentScript(tabId).catch(() => ({ restricted: true }));
      if (!ready.restricted) {
        await chrome.tabs.sendMessage(tabId, { type: "UA_OVERLAY_START", showVisuals: currentRun.showVisuals }).catch(() => {});
        if (currentRun.paused) {
          await chrome.tabs.sendMessage(tabId, { type: "UA_OVERLAY_STATE", state: "paused", message: "Paused" }).catch(() => {});
        }
      }
      post({
        type: "state",
        state: currentRun.paused ? "paused" : "running",
        message: currentRun.statusMessage || "Working…",
      });
    } else {
      // User switched to another tab — let the agent keep working quietly in the background on run.tabId!
      const bgName = String(currentRun.tabTitle || "background tab").slice(0, 26);
      post({
        type: "state",
        state: currentRun.paused ? "paused" : "running",
        message: currentRun.paused ? "Paused" : `Working in background (${bgName})…`,
      });
    }
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  ensureRelayLoop();
  if (tab.active && (info.title || info.url)) post({ type: "tab", title: tab.title, url: tab.url });
  // Re-mount agent border & cursor automatically if the active run tab finishes navigating/reloading
  if (currentRun && !currentRun.stopped && tabId === currentRun.tabId && info.status === "complete") {
    const ready = await ensureContentScript(tabId).catch(() => ({ restricted: true }));
    if (!ready.restricted) {
      await chrome.tabs.sendMessage(tabId, { type: "UA_OVERLAY_START", showVisuals: currentRun.showVisuals }).catch(() => {});
      if (currentRun.paused) {
        await chrome.tabs.sendMessage(tabId, { type: "UA_OVERLAY_STATE", state: "paused", message: "Paused" }).catch(() => {});
      }
    }
  }
});

/* ═══════════════════════════════════════════════════════════════════════════
   LIVE EXTENSION RELAY — Lets terminal coding agents (`agate mcp` / `agate ext`)
   drive the user's real logged-in Chromium browser through the local Agate bridge.
   ═══════════════════════════════════════════════════════════════════════════ */
let relayLoopRunning = false;
let lastRelayTabId = null;
function rememberRelayTab(id) {
  lastRelayTabId = id || null;
  chrome.storage.session?.set?.({ lastRelayTabId: lastRelayTabId || 0 }).catch?.(() => {});
}
let agateGroupId = null;
const relayOverlayTimers = new Map();

/** Purple "Agate" Chrome tab group so agent tabs stay cleanly separated from personal tabs. */
async function ensureAgateTabGroup(tabId) {
  if (!tabId || typeof chrome.tabs?.group !== "function") return null;
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return null;
    if (agateGroupId !== null && chrome.tabGroups?.get) {
      const existing = await chrome.tabGroups.get(agateGroupId).catch(() => null);
      if (!existing || existing.windowId !== tab.windowId) agateGroupId = null;
    }
    if (agateGroupId !== null) {
      await chrome.tabs.group({ groupId: agateGroupId, tabIds: [tabId] });
      return agateGroupId;
    }
    const gid = await chrome.tabs.group({ tabIds: [tabId] });
    agateGroupId = gid;
    if (typeof chrome.tabGroups?.update === "function") {
      await chrome.tabGroups.update(gid, { title: "Agate", color: "purple" }).catch(() => {});
    }
    return gid;
  } catch {
    return null;
  }
}
const RELAY_BROWSER = (() => {
  const ua = String(navigator?.userAgent || "");
  if (/\bEdg\//i.test(ua)) return "edge";
  if (/\bOPR\//i.test(ua)) return "opera";
  if (/\bBrave\b/i.test(ua)) return "brave";
  return "chrome";
})();
const RELAY_CLIENT_ID = `${RELAY_BROWSER}_${Math.random().toString(36).slice(2, 10)}`;

function bumpRelayOverlay(tabId, agent = "", hideAfterMs = 6500) {
  if (!tabId || (currentRun && currentRun.tabId === tabId)) return;
  chrome.tabs.sendMessage(tabId, { type: "UA_OVERLAY_START", showVisuals: true, agent: String(agent || "") }).catch(() => {});
  const prev = relayOverlayTimers.get(tabId);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    relayOverlayTimers.delete(tabId);
    if (!currentRun || currentRun.tabId !== tabId) {
      chrome.tabs.sendMessage(tabId, { type: "UA_OVERLAY_STOP" }).catch(() => {});
    }
  }, hideAfterMs);
  relayOverlayTimers.set(tabId, timer);
}

async function resolveRelayTabId(requestedTabId, command = "") {
  if (requestedTabId !== undefined && requestedTabId !== null && Number(requestedTabId) > 0) {
    const t = await chrome.tabs.get(Number(requestedTabId)).catch(() => null);
    if (t?.id) {
      rememberRelayTab(t.id);
      return t.id;
    }
    throw new Error(`Tab ${requestedTabId} not found`);
  }
  // "Current tab" means the tab the agent last worked in (e.g. one it opened in the background),
  // never whatever the human happens to be looking at.
  if (!lastRelayTabId) {
    const saved = await chrome.storage.session?.get?.("lastRelayTabId").catch(() => null);
    if (saved?.lastRelayTabId) lastRelayTabId = Number(saved.lastRelayTabId);
  }
  if (lastRelayTabId) {
    const pinned = await chrome.tabs.get(lastRelayTabId).catch(() => null);
    if (pinned?.id) return pinned.id;
    lastRelayTabId = null;
  }
  // The agent's tab is gone: continue in Agate's own window, never in the user's tab.
  const own = await agentWindow();
  if (own) {
    const [t] = await chrome.tabs.query({ active: true, windowId: own.id }).catch(() => []);
    if (t?.id) {
      rememberRelayTab(t.id);
      return t.id;
    }
  }
  // Going somewhere new needs no user tab at all: open it in Agate's (background) window.
  if (command === "page.navigate") {
    const created = await createTabInAgentWindow("about:blank", true);
    if (created?.id) {
      rememberRelayTab(created.id);
      return created.id;
    }
  }
  // Only reading ("what's on my screen") may fall back to the tab the user is looking at; an
  // action there needs the tab named explicitly, so Agate never clicks or types into it by accident.
  if (/^page\.(click|clickAt|dragAt|hoverAt|type|typeAt|press|select|upload|scroll|batch|dismissCookies)$/.test(command)) {
    throw new Error("NO_AGENT_TAB: Agate has no tab of its own open. Open the page first (browser_open), or pass tabId to act on one of the user's tabs.");
  }
  const active = await getActiveTab();
  if (active?.id) {
    rememberRelayTab(active.id);
    return active.id;
  }
  const all = await chrome.tabs.query({});
  const ownPrefix = chrome.runtime?.getURL?.("") || "";
  const usable = all.find((t) => t.id && (!ownPrefix || !t.url?.startsWith(ownPrefix)));
  if (usable?.id) {
    rememberRelayTab(usable.id);
    return usable.id;
  }
  throw new Error("No browser tab is open.");
}

/** Shrinks a captured screenshot to at most maxWidth CSS pixels wide (HiDPI captures are 2-3x larger). */
async function downscaleDataUrl(dataUrl, maxWidth, format, quality) {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap !== "function") return dataUrl;
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  if (bmp.width <= maxWidth) {
    bmp.close?.();
    return dataUrl;
  }
  const w = maxWidth;
  const h = Math.round((bmp.height * maxWidth) / bmp.width);
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const out = await canvas.convertToBlob({ type: format === "png" ? "image/png" : "image/jpeg", quality: (quality || 70) / 100 });
  const buf = new Uint8Array(await out.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return `data:${out.type};base64,${btoa(bin)}`;
}

/**
 * Draw a non-destructive CSS-pixel coordinate grid onto a screenshot via OffscreenCanvas
 * so multimodal models can pinpoint exact (x, y) coordinates on canvas apps, maps, and games.
 */
async function annotateScreenshotWithGrid(dataUrl, { viewport, step = 100, format = "jpeg", quality = 76 } = {}) {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap !== "function") return dataUrl;
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  const w = bmp.width;
  const h = bmp.height;
  const cssW = Math.max(100, Number(viewport?.width) || w);
  const cssH = Math.max(100, Number(viewport?.height) || h);
  const scaleX = w / cssW;
  const scaleY = h / cssH;
  const gridStep = Math.max(50, Math.min(250, Number(step) || 100));

  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();

  ctx.save();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(124, 58, 237, 0.34)";
  ctx.font = "bold 11px monospace";
  for (let x = gridStep; x < cssW; x += gridStep) {
    const px = Math.round(x * scaleX) + 0.5;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.stroke();
    ctx.fillStyle = "rgba(15, 15, 22, 0.78)";
    ctx.fillRect(px - 14, 2, 28, 14);
    ctx.fillStyle = "#f4f0ff";
    ctx.fillText(String(x), px - 11, 13);
  }
  for (let y = gridStep; y < cssH; y += gridStep) {
    const py = Math.round(y * scaleY) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(w, py);
    ctx.stroke();
    ctx.fillStyle = "rgba(15, 15, 22, 0.78)";
    ctx.fillRect(2, py - 7, 30, 14);
    ctx.fillStyle = "#f4f0ff";
    ctx.fillText(String(y), 4, py + 4);
  }
  ctx.restore();

  const out = await canvas.convertToBlob({ type: format === "png" ? "image/png" : "image/jpeg", quality: (quality || 76) / 100 });
  const buf = new Uint8Array(await out.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return `data:${out.type};base64,${btoa(bin)}`;
}

/** Open a tab even when the browser runs with no window (Edge startup boost, all windows closed). */
function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

async function captureViaDebugger(tabId, format, quality) {
  const target = { tabId };
  let attachedHere = false;
  try {
    await withTimeout(chrome.debugger.attach(target, "1.3"), 2000, "debugger attach timed out");
    attachedHere = true;
  } catch (err) {
    // Already attached by an agent run in this tab: reuse that session.
    if (!/already attached/i.test(err?.message || "")) throw err;
  }
  try {
    const shot = await withTimeout(
      chrome.debugger.sendCommand(target, "Page.captureScreenshot", {
        format,
        ...(format === "jpeg" ? { quality } : {}),
        fromSurface: true,
      }),
      3500,
      "devtools capture timed out",
    );
    if (!shot?.data) throw new Error("empty capture");
    return `data:image/${format};base64,${shot.data}`;
  } finally {
    // Always let go, even after a timeout, so a stuck session can never wedge later captures.
    if (attachedHere) await chrome.debugger.detach(target).catch(() => {});
  }
}

// The browser window that last gained OS focus. Gains are reported reliably; losing focus to another
// app often is not (no WINDOW_ID_NONE on Windows), and windows.get's "focused" flag stays true for the
// last-active browser window, so this only answers "did the user click into this window?".
let osFocusedWindowId;
chrome.windows.onFocusChanged.addListener((id) => {
  osFocusedWindowId = id;
  chrome.storage.session.set({ osFocusedWindowId: id }).catch(() => {});
});
async function windowHasOsFocus(windowId) {
  if (osFocusedWindowId === undefined) {
    const s = await chrome.storage.session.get("osFocusedWindowId").catch(() => ({}));
    if (s && "osFocusedWindowId" in s) osFocusedWindowId = s.osFocusedWindowId;
  }
  return osFocusedWindowId === undefined ? null : osFocusedWindowId === windowId;
}

// The agent's own browser window: opened without focus so the user's window and tab are never touched.
// Its id is kept in local storage so an extension reload or update finds the same window again; window
// ids restart with the browser, so the stored id is dropped at browser startup.
let agentWindowId = null;
chrome.runtime.onStartup.addListener(() => {
  agentWindowId = null;
  chrome.storage.local.remove("agentWindowId").catch(() => {});
});
async function agentWindow() {
  if (agentWindowId === null) {
    const s = await chrome.storage.local.get("agentWindowId").catch(() => ({}));
    agentWindowId = s?.agentWindowId ?? null;
  }
  if (agentWindowId !== null) {
    const w = await chrome.windows.get(agentWindowId).catch(() => null);
    if (w) return w;
    agentWindowId = null;
  }
  return null;
}
async function createTabInAgentWindow(url, active = true) {
  const existing = await agentWindow();
  if (existing) return chrome.tabs.create({ url, windowId: existing.id, active });
  // Minimized and unfocused: a focused:false window still opens on top of the user's apps (Chromium
  // shows it without activating it), covering the screen. Minimized, it only appears in the taskbar;
  // reading, clicking and typing all work there, and screenshots render through DevTools.
  // (focused:false must not be passed: Chromium then shows the window inactive at normal size and
  // ignores the minimized state.)
  const win = await chrome.windows.create({ url, type: "normal", state: "minimized" });
  agentWindowId = win.id;
  chrome.storage.local.set({ agentWindowId: win.id }).catch(() => {});
  return win?.tabs?.[0] || null;
}

// The service worker can restart at any time, so read the id from storage rather than memory alone.
async function isAgentWindowTab(tab) {
  if (!tab) return false;
  const w = await agentWindow().catch(() => null);
  return Boolean(w && tab.windowId === w.id);
}

async function createTabAnyWindow(url, active) {
  try {
    return await chrome.tabs.create({ url, active });
  } catch (err) {
    if (!/no current window|no window/i.test(err?.message || "")) throw err;
    const win = await chrome.windows.create({ url, focused: Boolean(active) });
    return win?.tabs?.[0] || null;
  }
}

const PAGE_BLOCKED_RE = /did not respond|PAGE_BLOCKED|expired before the page|is frozen/i;

/**
 * Like sendTabMessage, but notices within ~2s when the page's main thread is frozen (a native
 * dialog or a hung script): a cheap ping that the content script answers instantly stops answering.
 */
const batchProgress = new Map();

function navigatedError(tabId, url) {
  const err = new Error(`Tab ${tabId} navigated${url ? ` to ${url}` : ""}`);
  err.code = "NAVIGATED";
  err.url = url || "";
  return err;
}

function sendTabMessageWatched(tabId, message, timeoutMs) {
  return new Promise(async (resolve, reject) => {
    const startUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url || "";
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearInterval(watch);
      fn(v);
    };
    // A page that unloads (form submit, link) is a navigation, not a freeze.
    const navigated = async () => {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      // Only a different document counts: iframes and same-page loads also flip status to "loading".
      const next = t?.pendingUrl || t?.url || "";
      return t && next && next !== startUrl ? t : null;
    };
    sendTabMessage(tabId, message, timeoutMs).then(
      (v) => finish(resolve, v),
      async (e) => {
        const t = await navigated();
        finish(reject, t ? navigatedError(tabId, t.pendingUrl || t.url) : e);
      },
    );
    let misses = 0;
    const watch = setInterval(async () => {
      const pong = await sendTabMessage(tabId, { type: "UA_PING" }, 600).catch(() => null);
      misses = pong?.ok ? 0 : misses + 1;
      if (misses < 2) return;
      const t = await navigated();
      finish(reject, t ? navigatedError(tabId, t.pendingUrl || t.url) : new Error(`Tab ${tabId} is frozen (no response to ping) during ${message?.type || "message"}`));
    }, 900);
  });
}

/**
 * Runs one relay command. If a native JS dialog froze the page, report PAGE_BLOCKED with the tab's
 * title: the bridge then presses the dialog's button through Windows UI Automation (no focus steal).
 */
async function handleRelayCommandSafe(command, args = {}) {
  let res;
  let blockedError = null;
  // A native dialog can pull Agate's own window to the front. Unless the user had clicked into that
  // window themselves (focus *gains* are reported reliably), the bridge hands focus back afterwards.
  // The user's own windows are never touched.
  const preTabId = Number(args.tabId) > 0 ? Number(args.tabId) : lastRelayTabId;
  const preTab = preTabId ? await chrome.tabs.get(preTabId).catch(() => null) : null;
  const restoreFocusAfterDialog =
    Boolean(preTab) && (await isAgentWindowTab(preTab)) && (await windowHasOsFocus(preTab.windowId)) !== true;
  try {
    res = await handleRelayCommand(command, args);
    if (res?.code === "PAGE_BLOCKED" || res?.code === "EXPIRED") blockedError = res.error || res.code;
  } catch (err) {
    if (!PAGE_BLOCKED_RE.test(err?.message || "")) throw err;
    blockedError = err.message;
  }
  if (!blockedError) return res;
  const tabId = Number(args.tabId) > 0 ? Number(args.tabId) : lastRelayTabId;
  const tab = tabId ? await chrome.tabs.get(tabId).catch(() => null) : null;
  return {
    ok: false,
    code: "PAGE_BLOCKED",
    tabId,
    tabTitle: tab?.title || "",
    tabActive: Boolean(tab?.active),
    agentWindow: await isAgentWindowTab(tab),
    restoreFocus: restoreFocusAfterDialog,
    accept: args.dialog === "accept",
    error: `${blockedError} (the page is not responding; it may be busy or showing a dialog)`,
  };
}

async function handleRelayCommand(command, args = {}) {
  // Same as the panel's Stop button.
  if (command === "agent.stop") {
    return stopRun(null, "Stopped by user");
  }

  // Whether a run is going, and whether it waits for the user (CAPTCHA, sign-in, a password).
  if (command === "agent.status") {
    const run = currentRun && !currentRun.stopped ? currentRun : null;
    return { ok: true, running: Boolean(run), paused: Boolean(run?.paused), message: run?.statusMessage || "", tabId: run?.tabId ?? null };
  }

  // Choose the side panel's model from outside (CLI / agent): saved like the panel's own picker.
  if (command === "settings.model") {
    const provider = String(args.provider || "").trim();
    const model = String(args.model || "").trim();
    if (!provider || !model) return { ok: false, error: "settings.model needs provider and model" };
    const next = { provider, model, ...(args.effort ? { effort: String(args.effort), effortDefaultV2: true } : {}) };
    await chrome.storage.local.set(next);
    return { ok: true, ...next };
  }

  if (command === "ext.reload") {
    // Dev convenience: pick up an edited unpacked build without touching edge://extensions.
    setTimeout(() => chrome.runtime.reload(), 150);
    return { ok: true, reloading: true, version: chrome.runtime.getManifest().version };
  }
  if (command === "tabs.list") {
    const tabs = await chrome.tabs.query({});
    const agentWinId = (await agentWindow().catch(() => null))?.id ?? null;
    const ownPrefix = chrome.runtime?.getURL?.("") || "";
    return {
      ok: true,
      tabs: tabs
        .filter((t) => !ownPrefix || !t.url?.startsWith(ownPrefix))
        .map((t) => ({
          tabId: t.id,
          windowId: t.windowId,
          title: t.title || "",
          url: t.url || "",
          active: Boolean(t.active),
          ...(agateGroupId !== null && t.groupId === agateGroupId ? { agateGroup: true } : {}),
          ...(agentWinId !== null && t.windowId === agentWinId ? { agentWindow: true } : {}),
        })),
    };
  }

  if (command === "tabs.open") {
    const targetUrl = normalizeUrl(args.url);
    if (!targetUrl) return { ok: false, error: `Invalid URL: ${args.url}` };
    // Default: Agate's own background window. show:true opens it in the user's window instead.
    const inAgentWindow = !(args.show === true || args.window === "user");
    const created = inAgentWindow
      ? await createTabInAgentWindow(targetUrl, true)
      : await createTabAnyWindow(targetUrl, args.active !== false);
    if (!created?.id) return { ok: false, error: "Failed to open new tab" };
    if (!inAgentWindow) await ensureAgateTabGroup(created.id).catch(() => {});
    rememberRelayTab(created.id);
    await waitForTabUsable(created.id, 12000, targetUrl).catch(() => {});
    const tab = await chrome.tabs.get(created.id).catch(() => created);
    const out = { ok: true, tabId: created.id, title: tab?.title || "", url: tab?.url || targetUrl };
    // A window that has only ever been minimized gives its pages a 0x0 viewport: sites then render
    // their phone layout (menus behind a hamburger, max-width queries true). The MCP server can show
    // the window once underneath the user's apps to give it a real size; it reads after that.
    if (inAgentWindow) {
      const pong = await sendTabMessage(created.id, { type: "UA_PING" }, 800).catch(() => null);
      if (pong?.ok && (pong.vw < 120 || pong.vh < 120)) {
        const win = await chrome.windows.get(tab.windowId).catch(() => null);
        out.needsViewport = { windowId: tab.windowId, windowTitle: tab?.title || "", state: win?.state || "" };
        if (args.deferRead !== false) return out;
      }
    }
    if (args.snapshot || args.read) {
      const ready = await ensureContentScript(created.id, targetUrl).catch(() => ({ restricted: true }));
      if (!ready.restricted) {
        if (args.read) {
          let r = await sendTabMessage(created.id, { type: "UA_READ_PAGE" }, 7000).catch(() => null);
          if (!r?.page?.text) {
            await new Promise((res) => setTimeout(res, 280));
            r = await sendTabMessage(created.id, { type: "UA_READ_PAGE" }, 7000).catch(() => null);
          }
          if (r?.page) out.page = r.page;
        } else {
          const r = await sendTabMessage(created.id, { type: "UA_OBSERVE" }, 7000).catch(() => null);
          if (r?.observation) out.observation = r.observation;
        }
      }
    }
    return out;
  }

  if (command === "tabs.switch") {
    const id = Number(args.tabId);
    if (!id) return { ok: false, error: "Missing tabId" };
    const switched = await chrome.tabs.update(id, { active: true });
    rememberRelayTab(id);
    // Never steal OS foreground focus from the user's current app unless explicitly requested!
    if (args.focus === true && typeof switched?.windowId === "number") {
      await chrome.windows.update(switched.windowId, { focused: true }).catch(() => {});
    }
    return { ok: true, tabId: id, title: switched?.title || "", url: switched?.url || "" };
  }

  if (command === "tabs.readBatch") {
    // Read up to 8 open tabs (or background-opened URLs) in PARALLEL in 1 call!
    const maxCharsPerTab = Math.max(400, Math.min(8000, Number(args.maxCharsPerTab) || 2600));
    const ownPrefix = chrome.runtime?.getURL?.("") || "";
    let targetIds = Array.isArray(args.tabIds) ? args.tabIds.map(Number).filter((n) => n > 0).slice(0, 8) : [];
    const openedTempIds = [];

    if (Array.isArray(args.urls) && args.urls.length > 0) {
      const opened = await Promise.all(
        args.urls.slice(0, 8).map(async (rawUrl) => {
          const u = normalizeUrl(rawUrl);
          if (!u) return null;
          const created = await createTabInAgentWindow(u, false).catch(() => null);
          if (!created?.id) return null;
          openedTempIds.push(created.id);
          await waitForTabUsable(created.id, 12000, u).catch(() => {});
          return { tabId: created.id, expectedUrl: u };
        }),
      );
      targetIds = opened.filter(Boolean);
    } else if (!targetIds.length) {
      const all = await chrome.tabs.query({});
      targetIds = all
        .filter((t) => t.id && (!ownPrefix || !t.url?.startsWith(ownPrefix)) && !isRestrictedUrl(t.url))
        .slice(0, 8)
        .map((t) => ({ tabId: t.id, expectedUrl: "" }));
    } else {
      targetIds = targetIds.map((tid) => ({ tabId: tid, expectedUrl: "" }));
    }

    const pages = await Promise.all(
      targetIds.map(async ({ tabId: tid, expectedUrl }) => {
        try {
          const ready = await ensureContentScript(tid, expectedUrl).catch(() => ({ restricted: true }));
          const tab = await chrome.tabs.get(tid).catch(() => null);
          if (ready.restricted) {
            return { tabId: tid, url: tab?.url || expectedUrl || "", title: tab?.title || "", text: "", restricted: true };
          }
          let r = await sendTabMessage(tid, { type: "UA_READ_PAGE" }, 8000).catch(() => null);
          if (!r?.page?.text) {
            await new Promise((res) => setTimeout(res, 280));
            r = await sendTabMessage(tid, { type: "UA_READ_PAGE" }, 8000).catch(() => null);
          }
          const p = r?.page || {};
          return {
            tabId: tid,
            url: p.url || tab?.url || expectedUrl || "",
            title: p.title || tab?.title || "",
            text: String(p.text || "").slice(0, maxCharsPerTab),
          };
        } catch (err) {
          return { tabId: tid, error: err?.message || String(err) };
        }
      }),
    );

    if (args.closeOpened === true && openedTempIds.length) {
      await Promise.all(openedTempIds.map((tid) => chrome.tabs.remove(tid).catch(() => {})));
    }
    return { ok: true, count: pages.length, pages };
  }

  if (command === "tabs.close") {
    const id = Number(args.tabId);
    if (!id) return { ok: false, error: "Missing tabId" };
    if (lastRelayTabId === id) lastRelayTabId = null;
    await chrome.tabs.remove(id);
    return { ok: true, closedTabId: id };
  }

  const tabId = await resolveRelayTabId(args.tabId, command);

  const isProtectedBrowserUrl = (raw) => {
    const s = String(raw || "").trim().toLowerCase();
    if (!s) return false;
    if (/^(?:chrome|chrome-extension|devtools|edge|brave|vivaldi|opera|moz-extension|safari-extension|safari-web-extension):\/\//.test(s)) return true;
    if (s.startsWith("view-source:")) return true;
    if (s.startsWith("about:") && s !== "about:blank" && !s.startsWith("about:blank#")) return true;
    return false;
  };

  if (command === "page.navigate") {
    if (isProtectedBrowserUrl(args.url)) {
      return { ok: false, code: "PROTECTED_SURFACE", forHuman: true, error: `PROTECTED_SURFACE: Browser-internal URL (${args.url}) is protected and cannot be automated.` };
    }
    const targetUrl = normalizeUrl(args.url);
    if (!targetUrl) return { ok: false, error: `Invalid URL: ${args.url}` };
    await chrome.tabs.update(tabId, { url: targetUrl });
    await waitForTabUsable(tabId, 12000, targetUrl).catch(() => {});
    const ready = await ensureContentScript(tabId, targetUrl).catch(() => ({ restricted: true }));
    if (!ready.restricted && args.showVisuals !== false) bumpRelayOverlay(tabId, args.agent);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const out = { ok: true, tabId, url: tab?.url || targetUrl, title: tab?.title || "" };
    if (!ready.restricted && (args.snapshot || args.read)) {
      if (args.read) {
        const r = await sendTabMessage(tabId, { type: "UA_READ_PAGE" }, 6000).catch(() => null);
        if (r?.page) out.page = r.page;
      } else {
        const r = await sendTabMessage(tabId, { type: "UA_OBSERVE" }, 6000).catch(() => null);
        if (r?.observation) out.observation = r.observation;
      }
    }
    return out;
  }

  if (command === "page.screenshot") {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return { ok: false, error: `Tab ${tabId} not found` };
    // captureVisibleTab only sees the active tab: show the agent's tab for one frame, then give the
    // user's tab back immediately.
    const ownWindow = await isAgentWindowTab(tab);
    const win0 = await chrome.windows.get(tab.windowId).catch(() => null);
    let restoreTabId = null;
    if (!tab.active) {
      // In Agate's own window the agent's tab simply stays in front; only a user window gets its tab back.
      if (!ownWindow) {
        const [userTab] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
        restoreTabId = userTab?.id ?? null;
      }
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      await new Promise((r) => setTimeout(r, 120));
    }
    // Chromium draws nothing for a minimized window, and restoring it through the extension API
    // activates it (focused:false is ignored on restore). Agate's MCP server restores it natively
    // underneath the user's apps and asks again; the extension never steals focus to take a picture.
    if (win0?.state === "minimized") {
      if (restoreTabId) await chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
      const fresh = await chrome.tabs.get(tabId).catch(() => tab);
      return { ok: false, code: "WINDOW_MINIMIZED", tabId, windowId: tab.windowId, windowTitle: fresh?.title || "", agentWindow: ownWindow,
        error: "The tab's window is minimized; use browser_snapshot or browser_read, which work in the background." };
    }
    const format = args.format === "png" ? "png" : "jpeg";
    const quality = format === "jpeg" ? Math.max(30, Math.min(95, Number(args.quality) || 70)) : undefined;
    try {
      let dataUrl;
      let via = "tab";
      try {
        // Agate's window sits behind the user's apps, where captureVisibleTab only times out: go
        // straight to DevTools unless the user is looking at it.
        if (ownWindow && (await windowHasOsFocus(tab.windowId)) !== true) throw new Error("agent window in background");
        dataUrl = await withTimeout(
          chrome.tabs.captureVisibleTab(tab.windowId, quality ? { format, quality } : { format }),
          1500,
          "captureVisibleTab timed out",
        );
      } catch (captureErr) {
        via = "devtools";
        // A window that has never been on screen (Agate's window behind a maximized app) has no frame
        // to copy. DevTools can render one on demand; attach only for this single capture.
        dataUrl = await captureViaDebugger(tabId, format, quality).catch(() => {
          throw captureErr;
        });
      } finally {
        if (restoreTabId) await chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
      }
      let finalUrl = await downscaleDataUrl(dataUrl, 1280, format, quality).catch(() => dataUrl);
      if (args.grid === true) {
        const pong = await sendTabMessage(tabId, { type: "UA_PING" }, 600).catch(() => null);
        finalUrl = await annotateScreenshotWithGrid(finalUrl || dataUrl, {
          viewport: pong?.vw && pong?.vh ? { width: pong.vw, height: pong.vh } : null,
          step: Number(args.gridStep) || 100,
          format,
          quality: quality || 76,
        }).catch(() => finalUrl);
      }
      const m = String(finalUrl || dataUrl || "").match(/^data:(image\/(?:png|jpeg));base64,(.+)$/);
      if (!m) return { ok: false, error: "Could not capture tab screenshot" };
      return { ok: true, tabId, mimeType: m[1], data: m[2], url: tab.url || "", title: tab.title || "", via, ...(args.grid ? { grid: true } : {}) };
    } catch (err) {
      return {
        ok: false,
        code: "CAPTURE_FAILED",
        tabId,
        error: `Could not capture the tab (${err?.message || "captureVisibleTab failed"}). Use browser_snapshot or browser_read, which work in the background.`,
      };
    }
  }

  if (command === "page.overlay") {
    const ready = await ensureContentScript(tabId).catch(() => ({ restricted: true }));
    if (ready.restricted) return { ok: false, error: "Cannot mount overlay on restricted tab" };
    const prevTimer = relayOverlayTimers.get(tabId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      relayOverlayTimers.delete(tabId);
    }
    if (args.action === "stop") {
      await sendTabMessage(tabId, { type: "UA_OVERLAY_STOP" }, 4000).catch(() => {});
    } else {
      await sendTabMessage(tabId, { type: "UA_OVERLAY_START", showVisuals: true, agent: String(args.agent || "") }, 4000).catch(() => {});
    }
    return { ok: true, tabId };
  }

  const ready = await ensureContentScript(tabId);
  if (ready.blocked) return { ok: false, code: "PAGE_BLOCKED", tabId, error: `Tab ${tabId} is not responding` };
  if (ready.restricted) {
    if (command === "page.observe") {
      const obs = await restrictedObservation(tabId);
      return { ok: true, tabId, observation: obs };
    }
    return { ok: false, error: `Tab ${tabId} (${ready.tab?.url || "restricted"}) cannot run DOM scripts; navigate to an https:// URL first.` };
  }

  if (command === "page.observe") {
    const res = await sendTabMessageWatched(tabId, { type: "UA_OBSERVE" }, 8000);
    const obs = res?.observation ? await observeCrossOriginFrames(tabId, res.observation) : null;
    return { ok: true, tabId, observation: obs };
  }

  // Runs the side panel's agent on one of Agate's own tabs and returns what the panel would show.
  if (command === "agent.run") {
    if (currentRun && !currentRun.stopped && !currentRun.finished) {
      // A run whose tab was closed (its caller gave up and closed it) can never finish: stop it.
      const alive = await chrome.tabs.get(currentRun.tabId).then(() => true).catch(() => false);
      if (alive) return { ok: false, code: "BUSY", error: "A side-panel run is already in progress." };
      stopRun(null, "The run's tab was closed");
    }
    if (!args.task || !tabId) return { ok: false, error: "agent.run needs task and tabId" };
    const events = [];
    const started = Date.now();
    const finished = new Promise((resolve) => {
      runEventTap = (ev) => {
        if (events.length < 200) events.push({ t: Date.now() - started, ...ev });
        if (ev.type === "done" || ev.type === "error" || ev.type === "stopped") resolve(ev);
      };
    });
    const timeoutMs = Math.min(Number(args.timeoutMs) || 120000, 300000);
    void runExtensionTask({ task: String(args.task), tabId, provider: args.provider, model: args.model, effort: args.effort, transport: "fast-dom", showVisuals: args.showVisuals !== false });
    const end = await Promise.race([finished, new Promise((r) => setTimeout(() => r({ type: "timeout" }), timeoutMs))]);
    runEventTap = null;
    if (end.type === "timeout" && currentRun) { currentRun.stopped = true; currentRun.abortController?.abort(); }
    return { ok: end.type === "done", tabId, result: end, totalMs: Date.now() - started, events };
  }

  if (command === "page.viewport") {
    const pong = await sendTabMessage(tabId, { type: "UA_PING" }, 800).catch(() => null);
    return { ok: Boolean(pong?.ok), tabId, width: pong?.vw ?? 0, height: pong?.vh ?? 0 };
  }

  if (command === "page.read") {
    const res = await sendTabMessageWatched(tabId, { type: "UA_READ_PAGE", offset: Number(args.offset) || 0, maxChars: Number(args.maxChars) || 0 }, 8000);
    return { ok: true, tabId, page: res?.page || null };
  }

  if (command === "page.copyAll") {
    const res = await sendTabMessage(tabId, { type: "UA_COPY_TEXT", scope: args.scope || "auto", maxChars: Number(args.maxChars) || 14000 }, 8000);
    return { ...(res || { ok: false }), tabId };
  }

  if (command === "page.wait") {
    const timeoutMs = Math.max(250, Math.min(30000, Number(args.timeoutMs) || 8000));
    const urlContains = String(args.urlContains || "").trim().toLowerCase();
    if (urlContains) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const t = await chrome.tabs.get(tabId).catch(() => null);
        if (t?.url && t.url.toLowerCase().includes(urlContains)) {
          await waitForTabReady(tabId, 4000).catch(() => {});
          const readyAfter = await ensureContentScript(tabId).catch(() => ({ restricted: true }));
          const obs = readyAfter.restricted ? null : (await sendTabMessage(tabId, { type: "UA_OBSERVE" }, 5000).catch(() => null))?.observation;
          return { ok: true, matched: true, tabId, url: t.url, title: t.title || "", observation: obs };
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      const cur = await chrome.tabs.get(tabId).catch(() => null);
      return { ok: true, matched: false, tabId, url: cur?.url || "", title: cur?.title || "" };
    }
    const res = await sendTabMessage(
      tabId,
      {
        type: "UA_WAIT_CONDITION",
        text: args.text || "",
        textGone: args.textGone || "",
        selector: args.selector || "",
        hidden: Boolean(args.hidden),
        quietMs: args.quietMs || 250,
        timeoutMs,
      },
      timeoutMs + 2500,
    );
    // If tab is hidden/backgrounded (user switched apps or tabs), drive deterministic polling from the
    // MV3 Service Worker (never throttled!) instead of bailing out early with matched:false!
    if (res?.background && !res?.matched) {
      const wantText = String(args.text || "").trim();
      const wantGone = String(args.textGone || "").trim();
      const wantSelector = String(args.selector || "").trim();
      const wantHidden = Boolean(args.hidden);
      const t0 = Date.now();
      if (!wantText && !wantGone && !wantSelector) {
        const settleMs = Math.max(120, Math.min(2000, Number(args.quietMs) || 250));
        await new Promise((r) => setTimeout(r, settleMs));
        const obs = (await sendTabMessage(tabId, { type: "UA_OBSERVE" }, 5000).catch(() => null))?.observation;
        return { ok: true, matched: true, background: true, waitedMs: Date.now() - t0, tabId, observation: obs };
      }
      const deadline = t0 + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
        const chk = await sendTabMessage(
          tabId,
          { type: "UA_CHECK_CONDITION", text: wantText, textGone: wantGone, selector: wantSelector, hidden: wantHidden, includeObs: true },
          5000,
        ).catch(() => null);
        if (chk?.matched) {
          return { ok: true, matched: true, background: true, waitedMs: Date.now() - t0, tabId, observation: chk.observation || null };
        }
      }
      const obs = (await sendTabMessage(tabId, { type: "UA_OBSERVE" }, 5000).catch(() => null))?.observation;
      return { ok: true, matched: false, background: true, waitedMs: Date.now() - t0, tabId, observation: obs };
    }
    return { ...(res || { ok: false }), tabId };
  }

  if (command === "page.batch") {
    if (args.showVisuals !== false) bumpRelayOverlay(tabId, args.agent);
    const steps = Array.isArray(args.steps) ? args.steps : [];
    const done = [];
    const navigations = [];
    let offset = 0;
    let remaining = steps;
    for (let hop = 0; hop < 8; hop++) {
      // Execute leading/inline page.navigate steps directly in the service worker, then resume remaining steps on the loaded page.
      while (remaining.length && String(remaining[0]?.tool || "") === "page.navigate") {
        const navStep = remaining.shift();
        const rawUrl = navStep?.args?.url || "";
        if (isProtectedBrowserUrl(rawUrl)) {
          return {
            ok: false,
            code: "PROTECTED_SURFACE",
            forHuman: true,
            failedStep: offset + 1,
            completedSteps: done.length,
            error: `Step ${offset + 1} (page.navigate) blocked: PROTECTED_SURFACE (${rawUrl})`,
            results: [...done, { step: offset + 1, tool: "page.navigate", ok: false, code: "PROTECTED_SURFACE", error: `PROTECTED_SURFACE (${rawUrl})` }],
            ...(navigations.length ? { navigations } : {}),
            tabId,
          };
        }
        const targetUrl = normalizeUrl(rawUrl);
        if (!targetUrl) {
          return {
            ok: false,
            failedStep: offset + 1,
            completedSteps: done.length,
            error: `Step ${offset + 1} (page.navigate) failed: Invalid URL ${rawUrl}`,
            results: [...done, { step: offset + 1, tool: "page.navigate", ok: false, error: `Invalid URL ${rawUrl}` }],
            ...(navigations.length ? { navigations } : {}),
            tabId,
          };
        }
        await chrome.tabs.update(tabId, { url: targetUrl });
        await waitForTabUsable(tabId, 12000, targetUrl).catch(() => {});
        const readyNav = await ensureContentScript(tabId, targetUrl).catch(() => ({ restricted: true }));
        if (!readyNav.restricted && args.showVisuals !== false) bumpRelayOverlay(tabId, args.agent);
        const tabNav = await chrome.tabs.get(tabId).catch(() => null);
        done.push({ step: offset + 1, tool: "page.navigate", ok: true, navigated: true, url: tabNav?.url || targetUrl });
        navigations.push({ afterStep: offset + 1, url: tabNav?.url || targetUrl });
        offset += 1;
        if (remaining.length && readyNav.restricted) {
          return {
            ok: false,
            completedSteps: done.length,
            failedStep: offset + 1,
            error: `Step ${offset + 1} could not run: navigated to a restricted page (${tabNav?.url || targetUrl})`,
            results: done,
            navigations,
            tabId,
          };
        }
      }
      if (!remaining.length) {
        const obs = args.skipObserve ? null : (await sendTabMessage(tabId, { type: "UA_OBSERVE" }, 5000).catch(() => null))?.observation;
        return {
          ok: true,
          completedSteps: done.length,
          results: done,
          ...(navigations.length ? { navigations } : {}),
          ...(obs ? { observation: obs } : {}),
          tabId,
        };
      }
      // Split at the next inline page.navigate step so content script runs only the contiguous DOM chunk.
      const nextNavIdx = remaining.findIndex((s) => String(s?.tool || "") === "page.navigate");
      const chunk = nextNavIdx >= 0 ? remaining.slice(0, nextNavIdx) : remaining;
      const tailAfterChunk = nextNavIdx >= 0 ? remaining.slice(nextNavIdx) : [];
      batchProgress.delete(tabId);
      try {
        const res = await sendTabMessageWatched(
          tabId,
          {
            type: "UA_BATCH",
            steps: chunk,
            skipObserve: Boolean(args.skipObserve) || tailAfterChunk.length > 0,
            ...(args.dialog ? { dialog: args.dialog } : {}),
          },
          35000,
        );
        const shifted = (res?.results || []).map((r) => ({ ...r, step: (r.step || 0) + offset }));
        if (res?.ok !== false && tailAfterChunk.length > 0) {
          done.push(...shifted);
          offset += chunk.length;
          remaining = tailAfterChunk;
          continue;
        }
        return {
          ...(res || { ok: false }),
          ...(res?.failedStep ? { failedStep: res.failedStep + offset } : {}),
          ...(res?.error && offset ? { error: String(res.error).replace(/^Step (\d+)/, (_, n) => `Step ${Number(n) + offset}`) } : {}),
          completedSteps: done.length + (res?.completedSteps ?? shifted.filter((r) => r.ok).length),
          results: [...done, ...shifted],
          ...(navigations.length ? { navigations } : {}),
          tabId,
        };
      } catch (err) {
        if (err?.code !== "NAVIGATED") throw err;
        // The step that was running caused the page to load: it succeeded. Continue with the rest on the new page.
        const prog = batchProgress.get(tabId) || { started: 0, results: [] };
        let idx = Math.max(0, prog.started);
        for (const r of prog.results) done.push({ ...r, step: (r.step || 0) + offset });
        const startedTool = String(chunk[idx]?.tool || "");
        if (startedTool === "page.wait") {
          idx -= 1; // a wait interrupted by the page load is re-run on the new page
        } else {
          done.push({ step: offset + idx + 1, tool: startedTool, ok: true, navigated: true });
        }
        await waitForTabReady(tabId, 15000).catch(() => {});
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        navigations.push({ afterStep: offset + Math.max(idx, 0) + (idx >= 0 ? 1 : 0), url: tab?.url || err.url });
        remaining = [...chunk.slice(idx + 1), ...tailAfterChunk];
        offset += idx + 1;
        const ready = await ensureContentScript(tabId).catch(() => ({ restricted: true }));
        if (!remaining.length || ready.restricted) {
          const obs = ready.restricted || args.skipObserve ? null : (await sendTabMessage(tabId, { type: "UA_OBSERVE" }, 5000).catch(() => null))?.observation;
          return {
            ok: remaining.length === 0,
            completedSteps: done.length,
            results: done,
            navigations,
            ...(remaining.length ? { failedStep: offset + 1, error: `Step ${offset + 1} could not run: the page navigated to a page Agate cannot script (${tab?.url || ""})` } : {}),
            ...(obs ? { observation: obs } : {}),
            tabId,
          };
        }
      }
    }
    return { ok: false, error: "Too many navigations in one batch", results: done, navigations, tabId };
  }

  const domTools = new Set(["page.click", "page.type", "page.select", "page.upload", "page.dismissCookies", "page.press", "page.scroll", "page.find", "page.clickAt", "page.typeAt", "page.dragAt", "page.hoverAt"]);
  if (domTools.has(command)) {
    if (args.showVisuals !== false) bumpRelayOverlay(tabId, args.agent);
    const cleanArgs = { ...args, fast: true };
    delete cleanArgs.tabId;
    delete cleanArgs.showVisuals;
    delete cleanArgs.snapshot;
    const frameTarget = parseCrossOriginRef(cleanArgs.elementId);
    const res = frameTarget
      ? await actInCrossOriginFrame(tabId, frameTarget.frameId, frameTarget.localId, { tool: command, args: cleanArgs })
      : await sendTabMessageWatched(tabId, { type: "UA_ACT", action: { tool: command, args: cleanArgs } }, 10000);
    // Auto post-action settle + compact fresh page state (avoids an extra snapshot turn!)
    let postState = null;
    let inlineObs = null;
    if (res?.ok && args.includeState !== false) {
      const tInfo = await chrome.tabs.get(tabId).catch(() => null);
      if (tInfo?.active) {
        await sendTabMessage(tabId, { type: "UA_WAIT_SETTLE", quietMs: 60, maxMs: 280 }, 500).catch(() => {});
      } else {
        await new Promise((r) => setTimeout(r, 60));
      }
      const readyAfter = await ensureContentScript(tabId).catch(() => ({ restricted: true }));
      if (!readyAfter.restricted) {
        const obsAfter = (await sendTabMessage(tabId, { type: "UA_OBSERVE" }, 4000).catch(() => null))?.observation;
        if (obsAfter) {
          if (args.snapshot) inlineObs = obsAfter;
          postState = {
            url: obsAfter.url,
            title: obsAfter.title,
            elementCount: obsAfter.elements?.length || 0,
            textPreview: String(obsAfter.text || "").slice(0, 420),
          };
        }
      }
    }
    return { ...(res || { ok: false }), tabId, ...(postState ? { postState } : {}), ...(inlineObs ? { observation: inlineObs } : {}) };
  }

  return { ok: false, error: `Unsupported relay command: ${command}` };
}

async function getRelayBridgeUrl() {
  try {
    const saved = await chrome.storage.local.get(["bridgeUrl", "acpUrl"]);
    return (saved.bridgeUrl || saved.acpUrl || DEFAULT_BRIDGE_URL).trim().replace(/\/+$/, "") || DEFAULT_BRIDGE_URL;
  } catch {
    return DEFAULT_BRIDGE_URL;
  }
}

function scheduleRelayKeepalive() {
  try {
    chrome.alarms?.create?.("agate-relay-keepalive", { periodInMinutes: 0.5 });
  } catch {
    /* alarms unavailable */
  }
}

async function runRelayItem(base, item) {
  // A whole agent run (agent.run) may take minutes; single commands are capped at 90 s.
  const capMs = item.command === "agent.run" ? 300000 : 90000;
  const budgetMs = Math.max(1000, Math.min(capMs, Number(item.timeoutMs) || 20000) - 400);
  let timer;
  let result;
  try {
    result = await Promise.race([
      handleRelayCommandSafe(item.command, item.args || {}),
      new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, code: "TIMEOUT", error: `${item.command} did not finish within ${budgetMs}ms and was abandoned (late page messages expire and never run).` }),
          budgetMs,
        );
      }),
    ]);
  } catch (err) {
    result = { ok: false, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
  await fetch(`${base}/relay/result`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: item.id, result }),
    signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}

function ensureRelayLoop() {
  scheduleRelayKeepalive();
  if (relayLoopRunning) return;
  relayLoopRunning = true;
  (async () => {
    let backoffMs = 800;
    while (relayLoopRunning) {
      const base = await getRelayBridgeUrl();
      try {
        const pollUrl = `${base}/relay/poll?waitMs=20000&browser=${encodeURIComponent(RELAY_BROWSER)}&clientId=${encodeURIComponent(RELAY_CLIENT_ID)}`;
        const res = await fetch(pollUrl, {
          method: "GET",
          signal: AbortSignal.timeout(26000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json().catch(() => null);
        backoffMs = 800;
        const item = data?.command;
        if (item && item.id && item.command) {
          // Never await here: one frozen page must not stop the relay from serving other commands.
          void runRelayItem(base, item);
        }
      } catch {
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(4000, Math.round(backoffMs * 1.35));
      }
    }
  })().finally(() => {
    relayLoopRunning = false;
  });
}

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name === "agate-relay-keepalive") ensureRelayLoop();
});
chrome.windows?.onFocusChanged?.addListener(() => ensureRelayLoop());
chrome.runtime.onStartup?.addListener(() => ensureRelayLoop());
chrome.runtime.onInstalled?.addListener(() => ensureRelayLoop());
// Defer initial relay poll until after MV3 service worker module evaluation/activation finishes
// so Reload in chrome://extensions / edge://extensions never races with a top-level long-poll fetch.
setTimeout(() => ensureRelayLoop(), 250);
