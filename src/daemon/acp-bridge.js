import { appendFile, readFile } from "node:fs/promises";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageVersion } from "../install/installer.js";
import { AcpBrain, normalizeEffortOptions, resolveSupportedEffort } from "../brains/acp.js";
import { CliAgentBrain } from "../brains/cli-agent.js";
import { prepareBrainSandbox, sandboxAgentArgs } from "../brains/sandbox.js";
import { extractSearchQuery, tryReflexDecision } from "../browser/reflex.js";
import { normalizeRef } from "../browser/snapshot.js";
import { extractDocumentText, extractPdfText, isRichDocumentFile } from "../core/doc-extract.js";
import { fenceUntrustedContent, PROMPT_INJECTION_FENCE_RULE } from "../core/security.js";
import { extractYouTubeVideoId, fetchYouTubeTranscript, findYouTubeUrlInText } from "../core/youtube.js";
import { PersistentPowerShellWorker, prewarmDesktopWorker } from "../os/computer-use.js";
import { DESKTOP_TOOLS_DOC, desktopStopState, observeDesktop, requestSharedStop, runDesktopActions } from "../os/panel-desktop.js";
import { dismissNativeBrowserDialog } from "../os/browser-dialog.js";
import {
  bringBrowserWindowToFront,
  parkBrowserWindowUnderneath,
  unparkAllBrowserWindows,
  unparkBrowserWindow,
  withBrowserWindowUnderneath,
} from "../os/window-peek.js";
import { classifyPageVerdict } from "../browser/verdict.js";
import { SiteAtlas } from "../core/site-atlas.js";
import {
  closeSharedDexterImageMotor,
  detectDexterInstallation,
  DexterMotorClient,
  getSharedDexterImageMotor,
  isSharedDexterWarm,
  warmSharedDexterImageMotor,
} from "../motor/dexter.js";
import { recalledRelayBrowser, rememberRelayBrowser } from "../core/agate-browser.js";
import { discoverProviders, getProviderSpec } from "./provider-registry.js";

import { DEFAULT_ACP_BRIDGE_EFFORT, DEFAULT_ACP_BRIDGE_MODEL, DEFAULT_ACP_BRIDGE_PORT, DEFAULT_ACP_BRIDGE_PROVIDER } from "../core/defaults.js";
const BRIDGE_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BRIDGE_VERSION = packageVersion(BRIDGE_REPO_ROOT);

export { DEFAULT_ACP_BRIDGE_EFFORT, DEFAULT_ACP_BRIDGE_MODEL, DEFAULT_ACP_BRIDGE_PORT, DEFAULT_ACP_BRIDGE_PROVIDER };

export const EXTENSION_TOOLS_DOC = [
  '- page.click({ elementId }): Click element (button, link, radio, checkbox, option).',
  '- page.type({ elementId, text, clear?: true, submit?: false }): Type into input/textarea/composer (submit:true sends).',
  '- page.select({ elementId, value }): Choose <select> option.',
  '- page.upload({ elementId?, fileName }): Attach a user-uploaded file (by fileName) to a <input type="file"> on the page.',
  '- page.press({ key }): Press key ("Enter", "Escape", "Tab", "ArrowDown").',
  '- page.scroll({ dx?: 0, dy?: 600 }): Scroll viewport. Page text in the observation follows the scroll position.',
  '- page.find({ text }): Search the WHOLE page (below the view too) for words, get each match with the text around it, and scroll to the first. Use it for anything far down a long page (reviews, comments, a row, a section) instead of scrolling step by step.',
  '- page.clickAt({ x, y, button?, clickCount? }) / page.dragAt({ x1, y1, x2, y2, steps? }) / page.hoverAt({ x, y }) / page.typeAt({ x, y, text, submit?: false }): Coordinate actions for canvas, sliders, maps, and non-HTML cards.',
  '- Cross-origin embedded frames use @f<frameId>e<N> refs (e.g. f2e1) with page.click/page.type/page.select.',
  '- page.copyAll({ key?: "copied", scope?: "auto"|"assistant"|"page" }): Copy clean page or latest AI reply to memory[key].',
  '- page.pasteMemory({ elementId, key, prefix?: "", submit?: false }): Paste memory[key] into input/ChatGPT composer.',
  '- page.waitResponse({ timeoutMs?: 45000, quietMs?: 2000, saveKey?: "answers" }): Wait for streaming AI reply and save to memory[saveKey].',
  '- memory.save({ key, text }): Save notes/answers across tabs.',
  '- tabs.open({ url }): Open a new tab WITHOUT closing or overwriting the current tab.',
  '- page.navigate({ url }) | tabs.switch({ tabId }) | tabs.back() | tabs.list() | page.wait({ ms?: 800 }).',
  '- FORMATTING: When returning done:true with a multi-item summary, format `summary` cleanly using Markdown line breaks and bullet (`- `) or numbered (`1. `) lists with proper punctuation (NEVER a single wall-of-text paragraph).',
].join("\n");

const UIA_FALLBACK_TOOLS_DOC = [
  '- desktop.clickRef({ ref }): Click browser Accessibility control @dN on restricted pages.',
  '- desktop.fillRef({ ref, text, submit?: false }): Type into @dN control on restricted pages.',
].join("\n");

const DEXTER_MOTOR_TOOLS_DOC = [
  '- DEXTER-FIRST VISUAL-MOTOR PRIORITY (Dexter-1 0.8B is installed): prefer `page.visualAct({ instruction })` as your FIRST choice for mouse clicks, drags, sliders, toggles, dropdowns, modals, and canvas widgets (runs strictly inside the browser tab, zero OS touch). Fall back to DOM `page.click` / `page.type` / `page.select` only if `page.visualAct` fails or for multi-field text entry.',
  '- page.visualAct({ instruction, region? }): Execute a visual-motor click or drag (e.g. "Click the Apply button", "Drag the volume slider to 75%") via Dexter-1 0.8B (auto GPU -> CPU fallback).',
].join("\n");

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "onto", "page", "screen",
  "tab", "please", "want", "you", "can", "could", "would", "all", "are", "was", "were",
  "have", "has", "had", "not", "but", "what", "how", "why", "who", "when", "where", "your",
  "my", "our", "its", "their", "about", "email", "emails", "mail", "click", "type", "fill",
]);

function extractTaskTokens(task) {
  return [...new Set(
    String(task ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9@._-]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !STOP_WORDS.has(w)),
  )];
}

function isEditableControl(el) {
  if (!el || el.disabled || el.readonly) return false;
  if (el.tag === "textarea" || el.tag === "select") return true;
  if (el.type === "contenteditable") return true;
  if (el.tag === "input") {
    const t = String(el.type || "text").toLowerCase();
    return ["text", "email", "tel", "url", "search", "number", "date", "time", "radio", "file"].includes(t);
  }
  return ["textbox", "searchbox", "combobox", "radio", "listbox"].includes(
    String(el.role || "").toLowerCase(),
  );
}

function isToggleControl(el) {
  if (!el || el.disabled || el.readonly) return false;
  const t = String(el.type || "").toLowerCase();
  const r = String(el.role || "").toLowerCase();
  return (el.tag === "input" && t === "checkbox") || r === "checkbox" || r === "switch";
}

function isQuizLikeObservation(observation) {
  const els = observation?.elements ?? [];
  let radioCount = 0;
  let fieldCount = 0;
  for (const el of els) {
    if (el.type === "radio" || el.role === "radio") radioCount += 1;
    else if (isEditableControl(el)) fieldCount += 1;
  }
  return radioCount >= 6 || fieldCount >= 8;
}

function formatCrossTabMemory(memory) {
  if (!memory || typeof memory !== "object") return "";
  const entries = Object.entries(memory).filter(([, v]) => typeof v === "string" && v.trim());
  if (!entries.length) return "";
  const parts = ["CROSS-TAB MEMORY (saved earlier in this run — use directly without switching back):"];
  for (const [k, v] of entries.slice(0, 6)) {
    parts.push(`--- memory.${k} (${v.length} chars) ---\n${v.slice(0, 9500)}`);
  }
  return parts.join("\n\n");
}

function formatTabContext(tabContext) {
  if (!tabContext || typeof tabContext !== "object") return "";
  const lines = [
    `TAB CONTEXT: currentTabId=${tabContext.currentTabId ?? "?"}, originTabId=${tabContext.originTabId ?? "?"}`,
  ];
  if (Array.isArray(tabContext.openTabs) && tabContext.openTabs.length) {
    for (const t of tabContext.openTabs.slice(0, 12)) {
      lines.push(`  - tabId=${t.tabId}${t.active ? " [ACTIVE]" : ""}${t.tabId === tabContext.originTabId ? " [ORIGIN]" : ""}: "${String(t.title || "").slice(0, 50)}" (${String(t.url || "").slice(0, 80)})`);
    }
  }
  return lines.join("\n");
}

/**
 * Compact large web-app observations (e.g. Gmail with 200+ row icons/checkboxes)
 * down to the top `maxElements` highest-signal controls while preserving DOM order.
 */
export function pruneObservationForTask(observation, task = "", maxElements = 65) {
  if (!observation || !Array.isArray(observation.elements)) return observation;
  const elements = observation.elements;
  if (elements.length <= maxElements) return observation;

  const tokens = extractTaskTokens(task);
  const labelCounts = new Map();

  const scored = elements.map((el, index) => {
    const hay = `${el.label || ""} ${el.text || ""} ${el.placeholder || ""} ${el.name || ""} ${el.context || ""} ${el.href || ""}`.toLowerCase();
    let score = 0;

    // OpenCode snapshot rank(): controls inside an open dialog/modal/alert take top priority
    if (el.inDialog) score += 260;
    if (el.invalid) score += 90;
    if (isEditableControl(el)) score += 120;
    if (isToggleControl(el)) score += 95;
    if (el.required) score += 60;
    if (el.type === "file") score += 75;
    if (el.role === "searchbox" || el.type === "search" || /search|filter/i.test(hay)) score += 55;
    if (el.tag === "button" || el.role === "button" || el.type === "submit") {
      score += 28;
      if (el.type === "submit" || /\b(create|submit|open\s+issue|save|post|publish|file)\b/i.test(hay)) score += 95;
      // The button that runs a form (Booking's and Google Flights' "Search", a date picker's "Done"):
      // with a calendar open, its days crowded it out and the model could not submit the search.
      if (/^(?:search|done|apply|submit|continue|confirm|update|find|go|ok|explore|show results)$/i.test(String(el.label || el.text || "").trim())) score += 220;
    }
    if (el.role === "tab" || el.role === "menuitem") score += 24;
    // Paging controls: a calendar's 60 day checkboxes outscored its "Previous month" arrow, so the
    // model could never reach December from March (Booking).
    if (/^(?:previous|prev|next|earlier|later|show more|load more|see more|more results)\b|\b(?:previous|next) (?:month|week|year|page)\b/i.test(String(el.label || el.text || "").trim())) score += 130;
    if (el.tag === "a" || el.role === "link") score += 16;
    if (el.value) score += 25;

    for (const tok of tokens) {
      if (hay.includes(tok)) score += 70;
    }

    const y = el.rect?.y ?? 9999;
    if (y >= 0 && y < 220) score += 32;
    else if (y < 480) score += 12;

    const sig = `${el.role || el.tag}::${String(el.label || el.text || "").trim().toLowerCase().slice(0, 32)}`;
    const seen = (labelCounts.get(sig) ?? 0) + 1;
    labelCounts.set(sig, seen);
    if (seen > 3 && !isEditableControl(el) && !tokens.some((tok) => hay.includes(tok))) {
      // Strongly demote repetitive table/inbox row checkboxes (e.g. 200 Gmail "Select" checkboxes)
      score -= isToggleControl(el) ? 140 : 60;
    }

    return { el, index, score };
  });

  const kept = scored
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, maxElements)
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.el);

  return {
    ...observation,
    elements: kept,
    // Enough of the page to read a result, a review or a table section (it follows the scroll
    // position), not just its header: ~750 tokens.
    text: String(observation.text ?? "").slice(0, 5000),
  };
}

/**
 * Extract base64 image blocks from user-uploaded attachments for multimodal ACP turns.
 */
export function extractImageAttachments(attachments = []) {
  if (!Array.isArray(attachments)) return [];
  const out = [];
  for (const file of attachments.slice(0, 4)) {
    if (typeof file?.dataUrl !== "string") continue;
    const match = file.dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/i);
    if (match) out.push({ mimeType: match[1], data: match[2], name: file.name || "image" });
  }
  return out;
}

/**
 * Format user-uploaded files into concise prompt context so any provider can read them.
 */
export function formatAttachmentsForPrompt(attachments = []) {
  if (!Array.isArray(attachments) || !attachments.length) return "";
  const fileNames = attachments.slice(0, 6).map((f) => String(f?.name || "file"));
  const parts = [
    `USER UPLOADED FILES (extract every relevant parameter when filling forms/issues; attach files to <input type="file"> using page.upload({ fileName }) — available: ${fileNames.join(", ")}):`,
  ];
  for (const file of attachments.slice(0, 6)) {
    const name = String(file?.name || "file");
    const mime = String(file?.type || "application/octet-stream");
    const size = Number(file?.size) || 0;
    if (typeof file?.textContent === "string" && file.textContent.trim()) {
      parts.push(`--- FILE: ${name} (${mime}, ${size} bytes) ---\n${file.textContent.slice(0, 16000)}`);
    } else if (typeof file?.dataUrl === "string" && isRichDocumentFile(name, mime)) {
      const extracted = extractDocumentText(file.dataUrl, { fileName: name, mimeType: mime, maxChars: 16000 });
      if (extracted.ok && extracted.text) {
        parts.push(
          `--- DOCUMENT (${extracted.format.toUpperCase()}): ${name} (${mime}, ${size} bytes, extracted ${extracted.chars} chars; also uploadable via page.upload) ---\n${extracted.text}`,
        );
      } else {
        parts.push(
          `--- DOCUMENT: ${name} (${mime}, ${size} bytes; ${extracted.note || "unreadable binary"}; uploadable via page.upload) ---`,
        );
      }
    } else if (file?.dataUrl && /^image\//i.test(mime)) {
      parts.push(`--- IMAGE FILE: ${name} (${mime}, ${size} bytes, attached as image; also uploadable via page.upload) ---`);
    } else {
      parts.push(`--- FILE: ${name} (${mime}, ${size} bytes; uploadable via page.upload) ---`);
    }
  }
  return parts.join("\n\n");
}

/**
 * Normalize a provider decision into the exact shape the MV3 extension expects.
 */
export function normalizeExtensionDecision(raw) {
  if (!raw || typeof raw !== "object") {
    return { thought: "No decision returned", done: true, summary: "Done.", actions: [] };
  }
  const thought = typeof raw.thought === "string" ? raw.thought : "";
  if (raw.done === true) {
    return {
      thought,
      done: true,
      summary: typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim() : thought || "Done.",
      actions: [],
    };
  }

  const rawActions = Array.isArray(raw.actions)
    ? raw.actions
    : raw.action && typeof raw.action === "object"
      ? [raw.action]
      : [];

  const actions = rawActions
    .filter((a) => a && typeof a.tool === "string" && a.tool.trim())
    .map((a) => {
      const args = a.args && typeof a.args === "object" ? { ...a.args } : {};
      if (args.elementId !== undefined && args.elementId !== null) {
        args.elementId = normalizeRef(args.elementId);
      } else if (args.ref !== undefined && args.ref !== null) {
        args.elementId = normalizeRef(args.ref);
        delete args.ref;
      } else if (args.id !== undefined && args.id !== null) {
        args.elementId = normalizeRef(args.id);
        delete args.id;
      }
      return { tool: a.tool.trim(), args };
    });

  return {
    thought,
    done: actions.length === 0,
    summary: actions.length === 0 ? thought || "No further actions." : "",
    actions,
  };
}

function formatExtensionHistory(history = []) {
  return (Array.isArray(history) ? history : []).slice(-10).map((entry, idx) => ({
    step: entry.step ?? idx + 1,
    action: {
      tool: entry.tool ?? entry.action?.tool ?? "unknown",
      args: entry.args ?? entry.action?.args ?? {},
    },
    result: entry.verdict ?? entry.result ?? "ok",
  }));
}

function readJsonBody(req, maxBytes = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(req, res, statusCode, payload) {
  if (!res || res.writableEnded || res.destroyed) return;
  const origin = req.headers.origin;
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": origin || "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    "cache-control": "no-store",
  };
  try {
    res.writeHead(statusCode, headers);
    res.end(JSON.stringify(payload));
  } catch {
    /* client aborted the HTTP request while bridge was still running — keep bridge alive! */
  }
}

const FALSE_TOOL_REFUSAL_RE =
  /\b(?:cannot interact|can'?t interact|no browser(?: click)? tools|tools? (?:are |is )?(?:not|un)(?:available|exposed)|not exposed in this environment|unable to (?:click|interact|control)|don'?t have access to (?:the )?browser|cannot click)\b/i;

function isFalseToolRefusal(decision, obs) {
  if (!decision?.done) return false;
  if (!Array.isArray(obs?.elements) || obs.elements.length === 0) return false;
  const hay = `${decision.thought || ""} ${decision.summary || ""}`;
  return FALSE_TOOL_REFUSAL_RE.test(hay);
}

/**
 * Start a warm persistent localhost HTTP bridge that auto-detects installed
 * local coding agents (OpenCode, Antigravity ACP, Claude Code, Codex, Pi, Grok CLI),
 * exposes a live Provider + Model catalog, and executes browser decisions & Q&A.
 */
function inferCliModelEfforts(providerId, modelId = "") {
  const p = String(providerId || "").toLowerCase();
  const m = String(modelId || "").toLowerCase();
  if (p === "claude") {
    if (/haiku/.test(m)) return [];
    return normalizeEffortOptions(["low", "medium", "high", "max"]);
  }
  if (p === "codex") {
    if (/luna|mini|nano/.test(m)) return normalizeEffortOptions(["low", "medium", "high"]);
    return normalizeEffortOptions(["low", "medium", "high", "xhigh"]);
  }
  if (p === "grok") {
    if (/mini/.test(m)) return normalizeEffortOptions(["low", "high"]);
    return normalizeEffortOptions(["low", "medium", "high"]);
  }
  if (p === "pi") {
    return normalizeEffortOptions(["low", "medium", "high"]);
  }
  return normalizeEffortOptions(["low", "medium", "high", "xhigh"]);
}

export async function startAcpBridge({
  host = "127.0.0.1",
  port = DEFAULT_ACP_BRIDGE_PORT,
  provider = DEFAULT_ACP_BRIDGE_PROVIDER,
  model = DEFAULT_ACP_BRIDGE_MODEL,
  effort = DEFAULT_ACP_BRIDGE_EFFORT,
  cwd = process.cwd(),
  brainFactory = null,
  providersFactory = null,
  warmOnStart = true,
  // A model process (opencode acp with its MCP server: 100-300 MB) unused this long is closed and
  // started again on the next request (a few seconds). /decide and /qa keep no chat state in it.
  brainIdleMs = Number(process.env.AGATE_BRAIN_IDLE_MS) || 15 * 60 * 1000,
  siteAtlas: customSiteAtlas = null,
  dexterClient: customDexterClient = null,
  dexterDetector = null,
  logger = console,
} = {}) {
  let activeProvider = provider;
  let activeModel = model;
  let activeEffort = effort || DEFAULT_ACP_BRIDGE_EFFORT;
  const brainPool = new Map();
  let osWorker = null;
  // The side panel's own desktop worker: its own queue, so desktop steps never wait behind a model call.
  let panelOsWorker = null;
  let panelOsQueue = Promise.resolve();
  const panelWorker = () => (panelOsWorker ||= new PersistentPowerShellWorker({ session: "panel" }));
  // Give the memory back when the panel has not used Windows apps for 10 minutes.
  let panelOsIdle = null;
  const touchPanelOs = () => {
    clearTimeout(panelOsIdle);
    panelOsIdle = setTimeout(() => {
      try { panelOsWorker?.close(); } catch { /* ignore */ }
      panelOsWorker = null;
    }, 10 * 60 * 1000);
    panelOsIdle.unref?.();
  };
  let panelOsBusy = 0;
  const panelOs = (fn) => {
    touchPanelOs();
    panelOsBusy += 1;
    const run = panelOsQueue.then(fn, fn).finally(() => { panelOsBusy -= 1; });
    panelOsQueue = run.catch(() => {});
    return run;
  };
  let busy = false;
  let lastError = null;
  let queue = Promise.resolve();
  const dynamicModelsByProvider = {};
  let cachedProviders = [];

  // Live Extension Relay: lets terminal coding agents (`agate mcp` / `agate ext`)
  // drive the user's real logged-in Chromium browser through the Agate extension.
  // Supports multi-browser registration (prefers Google Chrome by default) and
  // zero-flap grace waiting so commands never fail during poll turnarounds.
  const relayQueue = [];
  const relayPollers = [];
  const relayPending = new Map();
  const relayWaiters = [];
  const relayClients = new Map();
  let relaySeq = 0;
  let lastRelaySeenMs = 0;
  let lastRelayBrowser = recalledRelayBrowser();
  const RELAY_TTL_MS = 45000;

  function pruneRelayClients() {
    const now = Date.now();
    for (const [cid, info] of relayClients.entries()) {
      if (now - info.lastSeenMs > RELAY_TTL_MS) relayClients.delete(cid);
    }
  }

  function isExtensionConnected() {
    pruneRelayClients();
    return relayPollers.length > 0 || relayClients.size > 0 || (lastRelaySeenMs > 0 && Date.now() - lastRelaySeenMs < RELAY_TTL_MS);
  }

  function connectedBrowsers() {
    pruneRelayClients();
    return [...new Set([...relayClients.values()].map((c) => c.browser || "chrome"))];
  }

  function notifyRelayConnected() {
    while (relayWaiters.length > 0) {
      const w = relayWaiters.shift();
      clearTimeout(w.timer);
      w.resolve(true);
    }
  }

  function waitForExtensionConnection(maxWaitMs = 3000) {
    if (isExtensionConnected()) return Promise.resolve(true);
    if (maxWaitMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const idx = relayWaiters.indexOf(entry);
          if (idx >= 0) relayWaiters.splice(idx, 1);
          resolve(isExtensionConnected());
        }, maxWaitMs),
      };
      relayWaiters.push(entry);
    });
  }

  function pickPollerIndex(preferredBrowser = "chrome", strict = false) {
    if (!relayPollers.length) return -1;
    const pref = String(preferredBrowser || "chrome").toLowerCase();
    const matchIdx = relayPollers.findIndex((p) => p.browser === pref && !p.res.writableEnded && !p.res.destroyed);
    if (matchIdx >= 0 || strict) return matchIdx;
    return relayPollers.findIndex((p) => !p.res.writableEnded && !p.res.destroyed);
  }

  function dispatchRelayQueue() {
    for (let qi = 0; qi < relayQueue.length && relayPollers.length > 0; ) {
      const item = relayQueue[qi];
      const idx = pickPollerIndex(item.preferredBrowser || "chrome", Boolean(item.strictBrowser));
      if (idx < 0) {
        qi++; // waits for its own browser; don't hold up the rest of the queue
        continue;
      }
      const [poller] = relayPollers.splice(idx, 1);
      clearTimeout(poller.timer);
      if (poller.res.writableEnded || poller.res.destroyed) continue;
      relayQueue.splice(qi, 1);
      sendJson(poller.req, poller.res, 200, { ok: true, command: item });
    }
  }

  async function refreshProviders(probeModels = true) {
    if (providersFactory) {
      cachedProviders = await providersFactory({ probeModels, dynamicModelsByProvider });
    } else {
      cachedProviders = await discoverProviders({ probeModels, dynamicModelsByProvider });
    }
    // Never sit on a default model the provider doesn't actually offer: /health must report a model that works.
    const info = cachedProviders.find((p) => p.id === activeProvider);
    if (info?.modelsProbed && activeModel === DEFAULT_ACP_BRIDGE_MODEL && !info.models.some((m) => m.id === activeModel)) {
      const pick = info.models.find((m) => /-free$/i.test(m.id)) || info.models[0];
      if (pick?.id) {
        logger?.warn?.(`[agate] default model ${activeModel} is not offered by ${activeProvider}; using ${pick.id}`);
        activeModel = pick.id;
      }
    }
    return cachedProviders;
  }

  function findProviderInfo(providerId) {
    return cachedProviders.find((p) => p.id === providerId) ?? getProviderSpec(providerId);
  }

  // Privacy-safe local Site Atlas (structure-only per-origin memory) & Dexter-1 0.8B motor pilot.
  const siteAtlas = customSiteAtlas ?? new SiteAtlas();
  let dexterStatusCache = null;
  let dexterStatusAt = 0;
  let dexterClient = customDexterClient ?? null;
  let dexterImageMotor = null;
  async function getDexterStatus(fresh = false) {
    if (!fresh && dexterStatusCache && Date.now() - dexterStatusAt < 30000) return dexterStatusCache;
    dexterStatusCache = dexterDetector
      ? await dexterDetector()
      : await detectDexterInstallation();
    dexterStatusAt = Date.now();
    return dexterStatusCache;
  }

  // Models run in an empty folder where their own tools are off, never in the project (see sandbox.js).
  let brainCwd = null;
  const sandboxCwd = () => {
    if (!brainCwd) {
      try {
        brainCwd = prepareBrainSandbox();
      } catch (error) {
        logger.warn?.(`Could not prepare the model's sandbox folder: ${error.message}`);
        brainCwd = cwd;
      }
    }
    return brainCwd;
  };

  const createBrain = (providerId, selectedModel, selectedEffort) => {
    const info = findProviderInfo(providerId);
    const spec = getProviderSpec(providerId);
    if (brainFactory) {
      return brainFactory({
        provider: providerId,
        model: selectedModel,
        effort: selectedEffort,
        command: info.command ?? spec.binaries[0],
        protocol: spec.protocol,
        cwd,
        logger,
      });
    }
    if (spec.protocol === "acp") {
      return new AcpBrain({
        command: info.command ?? spec.binaries[0],
        // brainCwd is the sandbox folder (or the project, if it could not be made).
        args: [...(spec.acpArgs ?? ["acp"]), ...(sandboxCwd() !== cwd ? sandboxAgentArgs(providerId, brainCwd) : [])],
        model: selectedModel,
        effort: selectedEffort,
        cwd: sandboxCwd(),
        product: "agate",
        batch: true,
        vision: false,
        allowTools: false,
        logger,
      });
    }
    return new CliAgentBrain({
      providerId,
      command: info.command ?? spec.binaries[0],
      model: selectedModel,
      effort: selectedEffort,
      cwd: sandboxCwd(),
      product: "agate",
      batch: true,
      logger,
    });
  };

  // Idle brains give their memory back. One per provider used would otherwise stay for the bridge's
  // whole life (switching between OpenCode, Gemini and others kept each one running).
  const brainUsedAt = new Map();
  const closeBrain = (b) => Promise.resolve().then(() => b?.close?.()).catch(() => {});
  function reapIdleBrains(now = Date.now()) {
    if (busy) return 0;
    let closed = 0;
    for (const [id, b] of brainPool) {
      if (now - (brainUsedAt.get(id) ?? 0) < brainIdleMs) continue;
      brainPool.delete(id);
      brainUsedAt.delete(id);
      closeBrain(b);
      closed += 1;
    }
    return closed;
  }
  const brainSweep = setInterval(reapIdleBrains, Math.max(1000, Math.min(60000, brainIdleMs)));
  brainSweep.unref?.();

  async function ensureBrain(requestedProvider, requestedModel, requestedEffort) {
    const nextProvider = requestedProvider || activeProvider;
    brainUsedAt.set(nextProvider, Date.now());
    const info = findProviderInfo(nextProvider);
    const nextModel = requestedModel || (nextProvider === activeProvider ? activeModel : info.defaultModel);
    const nextEffort = requestedEffort || activeEffort;

    let brain = brainPool.get(nextProvider) || null;
    // A brain whose agent process has exited is rebuilt now, not after a request times out on it.
    const needsRecreate = !brain || Boolean(brain.transport?.closed) || (brain.isReady === false && brain.sessionId === null);

    if (needsRecreate) {
      if (brain) await brain.close?.().catch(() => {});
      brain = createBrain(nextProvider, nextModel, nextEffort);
      brainPool.set(nextProvider, brain);
      activeProvider = nextProvider;
      activeModel = nextModel;
      activeEffort = nextEffort;
      await brain.start?.();
      if (Array.isArray(brain.availableModels) && brain.availableModels.length) {
        dynamicModelsByProvider[nextProvider] = brain.availableModels;
        await refreshProviders(false);
      }
      return brain;
    }

    activeProvider = nextProvider;
    await brain.start?.();
    if (nextModel && nextModel !== brain.model) {
      if (typeof brain.setModel === "function") await brain.setModel(nextModel);
      else brain.model = nextModel;
    }
    if (nextEffort && nextEffort !== brain.effort) {
      if (typeof brain.setEffort === "function") await brain.setEffort(nextEffort);
      else brain.effort = nextEffort;
    }
    activeModel = nextModel;
    activeEffort = nextEffort;
    return brain;
  }

  function enqueue(fn) {
    const run = queue.then(async () => {
      busy = true;
      try {
        return await fn();
      } finally {
        busy = false;
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || "/", `http://${host}:${port || 49200}`);
    const urlPath = parsedUrl.pathname;

    if (req.method === "OPTIONS") {
      const origin = req.headers.origin;
      res.writeHead(204, {
        "access-control-allow-origin": origin || "*",
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-allow-headers": "content-type, authorization",
        "access-control-max-age": "600",
      });
      res.end();
      return;
    }

    if (req.method === "GET" && urlPath === "/health") {
      const curBrain = brainPool.get(activeProvider);
      const dexter = await getDexterStatus(false).catch(() => ({ available: false, mode: "unavailable" }));
      sendJson(req, res, 200, {
        ok: true,
        brand: "agate",
        version: BRIDGE_VERSION,
        engine: "acp",
        provider: activeProvider,
        model: activeModel,
        effort: activeEffort,
        efforts: Array.isArray(curBrain?.availableEffortOptions) && curBrain.availableEffortOptions.length
          ? curBrain.availableEffortOptions
          : inferCliModelEfforts(activeProvider, activeModel),
        ready: Boolean(curBrain?.isReady ?? curBrain?.sessionId),
        busy,
        extensionConnected: isExtensionConnected(),
        browsers: connectedBrowsers(),
        dexter: {
          available: Boolean(dexter?.available),
          mode: dexter?.mode || "unavailable",
          serverUrl: dexter?.serverUrl || null,
          serverReachable: Boolean(dexter?.serverReachable),
        },
        pid: process.pid,
        sessionId: curBrain?.sessionId ?? null,
        installedProviders: cachedProviders.filter((p) => p.installed).map((p) => p.id),
        lastError,
      });
      return;
    }

    if (req.method === "GET" && urlPath === "/motor/status") {
      const status = await getDexterStatus(true);
      sendJson(req, res, 200, {
        ok: true,
        ...status,
        running: Boolean(dexterClient?.isRunning || dexterImageMotor?.isRunning || isSharedDexterWarm()),
        warm: Boolean(dexterImageMotor?.isWarm || isSharedDexterWarm()),
      });
      return;
    }

    if (req.method === "GET" && urlPath === "/atlas") {
      const originParam = parsedUrl.searchParams.get("origin") || parsedUrl.searchParams.get("url") || "";
      if (originParam) {
        sendJson(req, res, 200, {
          ok: true,
          origin: originParam,
          entry: siteAtlas.getOrigin(originParam),
          hints: siteAtlas.formatPromptLines(originParam),
        });
      } else {
        sendJson(req, res, 200, { ok: true, origins: siteAtlas.listOrigins() });
      }
      return;
    }

    if (req.method === "DELETE" && urlPath === "/atlas") {
      const originParam = parsedUrl.searchParams.get("origin") || parsedUrl.searchParams.get("url") || null;
      const result = siteAtlas.clearOrigin(originParam);
      sendJson(req, res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === "GET" && urlPath === "/relay/poll") {
      lastRelaySeenMs = Date.now();
      let waitMs = 20000;
      let browser = "chrome";
      let clientId = "default";
      try {
        const parsed = new URL(req.url || "/relay/poll", "http://127.0.0.1");
        const q = Number(parsed.searchParams.get("waitMs"));
        if (Number.isFinite(q) && q >= 200 && q <= 25000) waitMs = q;
        const b = parsed.searchParams.get("browser");
        if (b) browser = String(b).toLowerCase();
        const cid = parsed.searchParams.get("clientId");
        if (cid) clientId = String(cid);
      } catch {
        /* default params */
      }
      relayClients.set(clientId, { browser, lastSeenMs: lastRelaySeenMs });
      if (lastRelayBrowser !== browser) rememberRelayBrowser(browser);
      lastRelayBrowser = browser;
      notifyRelayConnected();
      if (relayQueue.length > 0) {
        let nextIdx = relayQueue.findIndex((it) => !it.preferredBrowser || it.preferredBrowser === browser);
        if (nextIdx < 0) nextIdx = relayQueue.findIndex((it) => !it.strictBrowser);
        if (nextIdx >= 0) {
          const item = relayQueue.splice(nextIdx, 1)[0];
          sendJson(req, res, 200, { ok: true, command: item });
          return;
        }
      }
      // Replace any stale poller from the exact same clientId so reconnects never leave duplicate zombie pollers
      for (let i = relayPollers.length - 1; i >= 0; i--) {
        if (relayPollers[i].clientId === clientId) {
          const old = relayPollers.splice(i, 1)[0];
          clearTimeout(old.timer);
          sendJson(old.req, old.res, 200, { ok: true, command: null, replaced: true });
        }
      }
      const poller = { req, res, browser, clientId, timer: null };
      const removePoller = () => {
        const idx = relayPollers.indexOf(poller);
        if (idx >= 0) relayPollers.splice(idx, 1);
      };
      poller.timer = setTimeout(() => {
        removePoller();
        lastRelaySeenMs = Date.now();
        relayClients.set(clientId, { browser, lastSeenMs: lastRelaySeenMs });
        sendJson(req, res, 200, { ok: true, command: null });
      }, waitMs);
      req.on("close", () => {
        clearTimeout(poller.timer);
        removePoller();
      });
      relayPollers.push(poller);
      return;
    }

    if (req.method === "GET" && urlPath === "/providers") {
      if (!cachedProviders.length) await refreshProviders(true);
      sendJson(req, res, 200, {
        ok: true,
        activeProvider,
        activeModel,
        activeEffort,
        providers: cachedProviders,
      });
      return;
    }

    if (req.method !== "POST") {
      sendJson(req, res, 405, { ok: false, error: `Method ${req.method} not allowed` });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(req, res, 400, { ok: false, error: error.message });
      return;
    }

    try {
      if (urlPath === "/providers/refresh") {
        const providers = await refreshProviders(true);
        sendJson(req, res, 200, { ok: true, activeProvider, activeModel, activeEffort, providers });
        return;
      }

      if (urlPath === "/reset") {
        const result = await enqueue(async () => {
          const b = await ensureBrain(body.provider || activeProvider, body.model || activeModel, body.effort || activeEffort);
          const sessionId =
            typeof b.resetSession === "function"
              ? await b.resetSession({ model: body.model || activeModel, effort: body.effort || activeEffort })
              : b.sessionId ?? null;
          lastError = null;
          return { ok: true, engine: "acp", provider: activeProvider, model: activeModel, effort: activeEffort, sessionId };
        });
        sendJson(req, res, 200, result);
        return;
      }

      if (urlPath === "/decide") {
        const baseTask = String(body.task ?? "").trim();
        if (!baseTask) {
          sendJson(req, res, 400, { ok: false, error: "Missing required field: task" });
          return;
        }
        const attachNote = formatAttachmentsForPrompt(body.attachments);
        const memoryNote = formatCrossTabMemory(body.memory);
        const tabNote = formatTabContext(body.tabContext);
        const noSubmitNote = body.noSubmit
          ? "CRITICAL CONSTRAINT: The user explicitly said DO NOT SUBMIT the test/form on the origin tab. Fill/select every answer option, then return done:true WITHOUT clicking Submit."
          : "";
        const imageBlocks = extractImageAttachments(body.attachments);
        if (typeof body.screenshotBase64 === "string" && body.screenshotBase64.length > 100) {
          imageBlocks.unshift({
            mimeType: body.screenshotMimeType || "image/jpeg",
            data: body.screenshotBase64,
            name: "viewport.jpg",
          });
        }
        const fullTask = [baseTask, noSubmitNote, tabNote, memoryNote, attachNote].filter(Boolean).join("\n\n");
        const rawObs = body.observation ?? {};
        const verdict = classifyPageVerdict(rawObs);
        const step = Number(body.step) || 1;
        const totalElements = Array.isArray(rawObs.elements) ? rawObs.elements.length : 0;
        const defaultCap = isQuizLikeObservation(rawObs) ? 120 : 45;
        const maxElements = Number(body.maxElements) || defaultCap;
        const prunedObs = pruneObservationForTask(rawObs, baseTask, maxElements);
        if (verdict && verdict.kind !== "ok") prunedObs.verdict = verdict;
        if (!body.desktop?.only && rawObs?.url) {
          siteAtlas.observePage({ ...rawObs, verdict });
          const atlasLines = siteAtlas.formatPromptLines(rawObs.url);
          if (atlasLines.length) prunedObs.atlasLines = atlasLines;
        }
        // Windows app context from the side panel: the app's current controls, and whether the
        // browser page matters for this task at all.
        if (body.desktop && typeof body.desktop === "object") {
          prunedObs.desktopApp = String(body.desktop.app || "");
          prunedObs.desktopSnapshot = String(body.desktop.snapshot || "").slice(0, 9000);
          prunedObs.desktopOnly = Boolean(body.desktop.only);
        }

        // Zero-reasoning deterministic reflex (<1ms) for obvious single-click targets
        // or post-click arrival confirmation — skips 10-30s LLM round-trips cleanly.
        if (body.reflex !== false && !body.desktop?.only && !attachNote && !imageBlocks.length) {
          const reflex = tryReflexDecision({
            task: baseTask,
            observation: rawObs,
            history: body.history,
            step,
          });
          if (reflex) {
            sendJson(req, res, 200, {
              ok: true,
              engine: "reflex",
              provider: "reflex",
              model: "deterministic-reflex",
              effort: "instant",
              decideMs: 1,
              totalElements,
              prunedElements: Array.isArray(prunedObs?.elements) ? prunedObs.elements.length : 0,
              decision: normalizeExtensionDecision(reflex),
            });
            return;
          }
        }

        const result = await enqueue(async () => {
          const reqProvider = body.provider || activeProvider;
          const reqEffort = body.effort || activeEffort;
          const b = await ensureBrain(reqProvider, body.model, reqEffort);
          // Use the already pre-warmed fresh ACP session on step 1 with 0ms setup lag!
          // Only create a fresh session when step 1 sees a previously-used session or every 8 steps.
          const needsReset = (step <= 1 && b.isFreshSession !== true) || (step > 1 && step % 8 === 1);
          if (typeof b.resetSession === "function" && needsReset) {
            await b.resetSession({ model: body.model || activeModel, effort: reqEffort });
          }
          const dexterStatus = await getDexterStatus(false).catch(() => ({ available: false }));
          const docParts = [EXTENSION_TOOLS_DOC];
          if (rawObs.meta?.uiaFallback) docParts.push(UIA_FALLBACK_TOOLS_DOC);
          if (dexterStatus?.available) docParts.push(DEXTER_MOTOR_TOOLS_DOC);
          const baseDoc = docParts.join("\n");
          const toolsDoc = body.tools || (process.platform === "win32" ? `${baseDoc}\n${DESKTOP_TOOLS_DOC}` : baseDoc);
          const t0 = performance.now();
          let rawDecision = await b.decide({
            task: fullTask,
            observation: prunedObs,
            history: formatExtensionHistory(body.history),
            tools: toolsDoc,
            step,
            images: imageBlocks,
          });
          let normalized = normalizeExtensionDecision(rawDecision);
          // Guard 1: reject false "browser tools not exposed" refusals from coding-agent models.
          // Guard 2 (premature-done guard): reject step-1 done:true when the task
          // explicitly asks to search/click/fill and zero browser interaction has occurred yet.
          const isPrematureSearchDone = (() => {
            if (!normalized.done || step > 1) return false;
            const hist = Array.isArray(body.history) ? body.history : [];
            const didInteract = hist.some((h) => ["page.type", "page.click", "page.select"].includes(h?.tool || h?.action?.tool));
            if (didInteract) return false;
            const q = extractSearchQuery(baseTask);
            if (!q) return false;
            const toks = q.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
            const titleUrl = `${rawObs.title || ""} ${rawObs.url || ""}`.toLowerCase();
            return toks.length > 0 && !toks.every((w) => titleUrl.includes(w)) && Array.isArray(prunedObs?.elements) && prunedObs.elements.length > 0;
          })();
          // A Windows-app task "answered" before any desktop action ran: the app was never used.
          const isPrematureDesktopDone =
            normalized.done &&
            prunedObs?.desktopOnly &&
            !(Array.isArray(body.history) ? body.history : []).some((h) => String(h?.tool || h?.action?.tool || "").startsWith("desktop."));
          if (isPrematureDesktopDone) {
            rawDecision = await b.decide({
              task: [
                "CORRECTION: You returned done:true without using the Windows app. Answers must come from the app, not from memory.",
                "Output ONLY a raw JSON object whose actions start with desktop.launch({ app }) and then the desktop.click / desktop.fill steps.",
                "",
                fullTask,
              ].join("\n"),
              observation: prunedObs,
              history: formatExtensionHistory(body.history),
              tools: toolsDoc,
              step,
              images: imageBlocks,
            });
            normalized = normalizeExtensionDecision(rawDecision);
          } else if (isFalseToolRefusal(normalized, prunedObs) || isPrematureSearchDone) {
            const correction = isPrematureSearchDone
              ? [
                  `CORRECTION: You returned done:true on "${rawObs.title || rawObs.url}" without executing the requested search!`,
                  "Do NOT answer from memory. Output ONLY a raw JSON object with `page.type` (with submit:true) or `page.click` on the search control in CURRENT PAGE right now.",
                  "",
                  fullTask,
                ].join("\n")
              : [
                  "CORRECTION: The Chrome/Edge extension AUTOMATICALLY executes every `page.*` and `tabs.*` action you output in your JSON — you DO have full browser control!",
                  "Do NOT say tools are unavailable or return done:true. Output ONLY a raw JSON object with the concrete `page.click` / `page.type` action using an elementId from CURRENT PAGE right now.",
                  "",
                  fullTask,
                ].join("\n");
            rawDecision = await b.decide({
              task: correction,
              observation: prunedObs,
              history: formatExtensionHistory(body.history),
              tools: toolsDoc,
              step,
              images: imageBlocks,
            });
            normalized = normalizeExtensionDecision(rawDecision);
          }
          const decideMs = Math.round(performance.now() - t0);
          lastError = null;
          return {
            ok: true,
            engine: "acp",
            provider: activeProvider,
            model: activeModel,
            effort: activeEffort,
            decideMs,
            ...(b.lastTurn ? { turn: b.lastTurn } : {}),
            totalElements,
            prunedElements: Array.isArray(prunedObs?.elements) ? prunedObs.elements.length : 0,
            decision: normalized,
          };
        });
        sendJson(req, res, 200, result);
        return;
      }

      if (urlPath === "/pdf/inspect") {
        try {
          let buf = null;
          if (typeof body.base64 === "string" && body.base64.trim()) {
            const raw = body.base64.replace(/^data:[^;]+;base64,/i, "");
            buf = Buffer.from(raw, "base64");
          } else if (typeof body.url === "string" && body.url.trim()) {
            const rawUrl = body.url.trim();
            if (/^file:\/\//i.test(rawUrl)) {
              const localPath = fileURLToPath(rawUrl);
              buf = await readFile(localPath);
            } else if (/^https?:\/\//i.test(rawUrl)) {
              const r = await fetch(rawUrl, { signal: AbortSignal.timeout(15000) });
              if (!r.ok) throw new Error(`HTTP ${r.status} fetching PDF`);
              buf = Buffer.from(await r.arrayBuffer());
            } else {
              throw new Error(`Unsupported PDF URL scheme: ${rawUrl}`);
            }
          } else {
            sendJson(req, res, 400, { ok: false, error: "Provide url or base64 for /pdf/inspect" });
            return;
          }
          const extracted = extractPdfText(buf, { maxChars: Number(body.maxChars) || 20000 });
          sendJson(req, res, 200, {
            ok: true,
            pageCount: extracted.pageCount || 0,
            pages: (extracted.pages || []).slice(0, 60).map((p) => ({
              page: p.page,
              text: p.text.slice(0, 2000),
            })),
            chars: extracted.chars,
            truncated: extracted.truncated,
            text: extracted.text,
            ...(extracted.note ? { note: extracted.note } : {}),
          });
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: err?.message || String(err) });
        }
        return;
      }

      if (urlPath === "/model/config") {
        const reqProvider = String(body.provider || activeProvider || DEFAULT_ACP_BRIDGE_PROVIDER).trim();
        const reqModel = String(body.model || activeModel || DEFAULT_ACP_BRIDGE_MODEL).trim();
        const reqEffort = String(body.effort || activeEffort || "").trim();
        const spec = getProviderSpec(reqProvider);
        if (spec.protocol === "acp") {
          try {
            const cfg = await enqueue(async () => {
              const b = await ensureBrain(reqProvider, reqModel, reqEffort);
              const efforts = Array.isArray(b.availableEffortOptions) ? b.availableEffortOptions : [];
              const ids = efforts.map((e) => e.id);
              const currentEffort = resolveSupportedEffort(reqEffort || b.currentEffort, ids) || b.currentEffort || "";
              return { provider: reqProvider, model: reqModel, efforts, currentEffort };
            });
            sendJson(req, res, 200, { ok: true, ...cfg });
          } catch (err) {
            const fallback = inferCliModelEfforts(reqProvider, reqModel);
            sendJson(req, res, 200, {
              ok: true,
              provider: reqProvider,
              model: reqModel,
              efforts: fallback,
              currentEffort: resolveSupportedEffort(reqEffort, fallback.map((e) => e.id)) || "",
              note: err?.message,
            });
          }
          return;
        }
        const efforts = inferCliModelEfforts(reqProvider, reqModel);
        const currentEffort = resolveSupportedEffort(reqEffort, efforts.map((e) => e.id)) || "";
        sendJson(req, res, 200, { ok: true, provider: reqProvider, model: reqModel, efforts, currentEffort });
        return;
      }

      if (urlPath === "/youtube/inspect") {
        try {
          const rawUrl = String(body.url || body.videoId || "").trim();
          if (!rawUrl) {
            sendJson(req, res, 400, { ok: false, error: "Provide url or videoId for /youtube/inspect" });
            return;
          }
          const yt = await fetchYouTubeTranscript(rawUrl, { maxChars: Number(body.maxChars) || 18000 });
          sendJson(req, res, yt.ok ? 200 : 422, yt);
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: err?.message || String(err) });
        }
        return;
      }

      if (urlPath === "/qa") {
        const task = String(body.task ?? "").trim();
        const page = body.page ?? {};
        if (!task) {
          sendJson(req, res, 400, { ok: false, error: "Missing required field: task" });
          return;
        }
        const attachNote = formatAttachmentsForPrompt(body.attachments);
        const imageBlocks = extractImageAttachments(body.attachments);
        const liveShotBase64 = typeof body.screenshotBase64 === "string" && body.screenshotBase64.length > 0
          ? body.screenshotBase64.replace(/^data:image\/[^;]+;base64,/i, "")
          : "";
        const effectiveShot = imageBlocks[0]?.data || liveShotBase64 || undefined;
        const effectiveMime = imageBlocks[0]?.mimeType || (body.screenshotMimeType || "image/jpeg");

        const result = await enqueue(async () => {
          const reqProvider = body.provider || activeProvider;
          const reqEffort = body.effort || activeEffort;
          const b = await ensureBrain(reqProvider, body.model, reqEffort);
          if (typeof b.resetSession === "function") {
            await b.resetSession({ model: body.model || activeModel, effort: reqEffort });
          }
          const t0 = performance.now();
          let ytInfo = page.youtubeInfo && typeof page.youtubeInfo === "object" ? page.youtubeInfo : null;
          if (!ytInfo) {
            const pastedYt = findYouTubeUrlInText(task);
            const ytTarget = pastedYt || (extractYouTubeVideoId(page.url) ? page.url : "");
            if (ytTarget) {
              const fetched = await fetchYouTubeTranscript(ytTarget, { maxChars: 16000 }).catch(() => null);
              if (fetched?.ok) ytInfo = fetched;
            }
          }
          const ytSummary = ytInfo
            ? [
                `YOUTUBE VIDEO METADATA: title="${ytInfo.title || ""}" | channel="${ytInfo.channel || ""}" | duration=${ytInfo.durationText || "unknown"}${ytInfo.captionLang ? ` | captions=${ytInfo.captionLang}${ytInfo.isAutoGenerated ? " (auto)" : ""}` : ""}`,
                Array.isArray(ytInfo.chapters) && ytInfo.chapters.length
                  ? `CHAPTERS:\n${ytInfo.chapters.map((c) => `- ${c.time} ${c.title}`).join("\n")}`
                  : "",
                ytInfo.transcript
                  ? [
                      `TIMESTAMPED TRANSCRIPT:\n${String(ytInfo.transcript).slice(0, 16000)}`,
                      "OUTPUT STYLE: Deliver crisp, high-signal, confident insights directly from the transcript. Lead each numbered point with a bold takeaway title, cite exact `[MM:SS]` timestamps, and explain each point clearly in your own natural analytical voice rather than stringing together verbatim quotes (use brief quotes sparingly only when a phrase is essential). Never apologize about screenshots or missing tools.",
                    ].join("\n\n")
                  : [
                      ytInfo.description
                        ? `VIDEO DESCRIPTION (no spoken captions track available):\n${String(ytInfo.description).slice(0, 2800)}`
                        : "",
                      "NOTE: YouTube has no spoken caption track for this video (for example, a visual/music/ambient showcase clip). Give a confident, well-structured summary from the title, channel, duration, description, chapters, and visible page/comment context — state briefly in one clause that the video has no spoken dialogue/captions, and NEVER apologize about screenshots or ask the user to open YouTube's transcript panel.",
                    ]
                      .filter(Boolean)
                      .join("\n\n"),
              ]
                .filter(Boolean)
                .join("\n\n")
            : "";
          const pdfInfo = page.pdfInfo && typeof page.pdfInfo === "object" ? page.pdfInfo : null;
          const pdfSummary = pdfInfo
            ? [
                `OPEN PDF DOCUMENT METADATA: total_pages=${pdfInfo.pageCount ?? "unknown"}`,
                Array.isArray(pdfInfo.pages) && pdfInfo.pages.length
                  ? pdfInfo.pages
                      .slice(0, 40)
                      .map((p) => `[Page ${p.page}]\n${String(p.text || "").slice(0, 750)}`)
                      .join("\n\n")
                  : "",
                pdfInfo.pages?.length
                  ? "PDF OUTPUT STYLE: Cite exact page numbers (e.g. `Page 4 of 22`), separate sections with blank lines and bold headings, use concise bullet points for key details, and use Markdown tables for structured limits/schedules/comparisons."
                  : "",
              ]
                .filter(Boolean)
                .join("\n\n")
            : "";
          const pageParts = [
            ytSummary,
            pdfSummary,
            page.selection ? `USER SELECTION: ${page.selection}` : "",
            Array.isArray(page.headings) && page.headings.length
              ? `HEADINGS: ${page.headings.map((h) => h.text || h).filter(Boolean).slice(0, 20).join(" | ")}`
              : "",
            attachNote,
            // Long pages (reviews, comments, long tables) are read whole up to ~6k tokens.
            String(page.text ?? "").slice(0, 24000),
          ].filter(Boolean);
          // Skip attaching live viewport screenshot on YouTube transcript Q&A or large multi-page text PDFs (>400 chars extracted)
          // while preserving multimodal viewport screenshots for scanned/short PDFs and general page Q&A.
          const isLargeTextPdf = Boolean(pdfInfo?.pages?.length >= 3 && String(pdfInfo.text || "").length > 400);
          const qaShot = imageBlocks[0]?.data || (ytInfo || isLargeTextPdf ? undefined : liveShotBase64 || undefined);
          const text = await b.ask({
            question: task,
            title: page.title ?? "",
            url: page.url ?? "",
            pageText: `${PROMPT_INJECTION_FENCE_RULE}\n\n${fenceUntrustedContent(pageParts.join("\n\n"), "page")}`,
            screenshotBase64: qaShot,
            screenshotMimeType: effectiveMime,
          });
          const decideMs = Math.round(performance.now() - t0);
          lastError = null;
          return {
            ok: true,
            engine: "acp",
            provider: activeProvider,
            model: activeModel,
            effort: activeEffort,
            decideMs,
            text,
          };
        });
        sendJson(req, res, 200, result);
        return;
      }

      if (req.method === "POST" && urlPath === "/relay/result") {
        lastRelaySeenMs = Date.now();
        const id = String(body.id || "");
        const pending = relayPending.get(id);
        if (pending) {
          relayPending.delete(id);
          clearTimeout(pending.timer);
          pending.resolve(body.result ?? { ok: Boolean(body.ok), error: body.error });
        }
        sendJson(req, res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && urlPath === "/relay/command") {
        const command = String(body.command || "").trim();
        if (!command) {
          sendJson(req, res, 400, { ok: false, error: "Missing required field: command" });
          return;
        }
        const waitConnectMs = Math.max(0, Math.min(12000, Number(body.waitConnectMs ?? 0)));
        const strictBrowser = body.strictBrowser ? String(body.browser || "chrome").toLowerCase() : "";
        const strictOk = () => !strictBrowser || connectedBrowsers().includes(strictBrowser);
        if (!isExtensionConnected() || !strictOk()) {
          let connected = await waitForExtensionConnection(waitConnectMs);
          if (connected && !strictOk()) {
            const t0 = Date.now();
            while (!strictOk() && Date.now() - t0 < waitConnectMs) await new Promise((r) => setTimeout(r, 150));
            connected = strictOk();
          }
          if (!connected) {
            sendJson(req, res, 503, {
              ok: false,
              code: "EXTENSION_NOT_CONNECTED",
              lastBrowser: lastRelayBrowser || null,
              connectedBrowsers: connectedBrowsers(),
              error:
                `Agate browser extension is not connected to the local relay. Open ${lastRelayBrowser ? lastRelayBrowser[0].toUpperCase() + lastRelayBrowser.slice(1) : "your browser"} with the Agate extension enabled.`,
            });
            return;
          }
        }
        const timeoutMs = Math.max(1000, Math.min(body.command === "agent.run" ? 300000 : 90000, Number(body.timeoutMs) || 20000));
        const id = `relay_${++relaySeq}_${Date.now()}`;
        const resultPromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            relayPending.delete(id);
            // Never let a timed-out command be picked up later by a reconnecting extension.
            const qi = relayQueue.findIndex((it) => it.id === id);
            if (qi >= 0) relayQueue.splice(qi, 1);
            reject(new Error(`Agate extension timed out after ${timeoutMs}ms executing ${command}`));
          }, timeoutMs);
          relayPending.set(id, { resolve, reject, timer });
        });
        relayQueue.push({
          id,
          command,
          preferredBrowser: String(body.browser || "chrome").toLowerCase(),
          strictBrowser: Boolean(strictBrowser),
          args: body.args && typeof body.args === "object" ? body.args : {},
          timeoutMs,
          createdAt: Date.now(),
        });
        dispatchRelayQueue();
        try {
          let result = await resultPromise;
          // A native JS dialog froze the agent's tab: press its button through UIA (background, no focus).
          if (result?.code === "PAGE_BLOCKED" && result.tabActive && result.tabTitle) {
            const d = await dismissNativeBrowserDialog({
              tabTitle: result.tabTitle,
              accept: Boolean(result.accept),
              restoreFocus: Boolean(result.restoreFocus),
            });
            if (d.handled) {
              result = {
                ok: false,
                code: "DIALOG_ANSWERED",
                tabId: result.tabId,
                dialog: { type: d.type, message: d.message, result: d.result },
                ...(result.restoreFocus ? { focusRestored: Boolean(d.focusRestored) } : {}),
                error:
                  `A native ${d.type}${d.message ? ` ("${String(d.message).slice(0, 160)}")` : ""} froze the page and Agate ${d.result} it. ` +
                  `${command} may have partly run - check the page, then continue${d.result === "dismissed" ? ' (pass dialog:"accept" to accept it)' : ""}.`,
              };
            }
          }
          sendJson(req, res, 200, { ok: result?.ok !== false, id, command, result });
        } catch (err) {
          sendJson(req, res, 504, { ok: false, id, command, error: err.message });
        }
        return;
      }

      if (req.method === "POST" && urlPath === "/abort") {
        // Cancel ONLY the in-flight ACP turn cleanly — NEVER close/kill the bridge or child process!
        for (const b of brainPool.values()) {
          try {
            b?.cancelTurn?.();
          } catch {
            /* ignore */
          }
        }
        busy = false;
        sendJson(req, res, 200, { ok: true, aborted: true, bridgeAlive: true });
        return;
      }

      // Side-panel desktop control: one decision's desktop.* actions per call, app snapshot included.
      if (req.method === "POST" && urlPath.startsWith("/os/desktop-")) {
        if (process.platform !== "win32") {
          sendJson(req, res, 200, { ok: false, code: "UNSUPPORTED", error: "Windows app control needs Windows." });
          return;
        }
        if (urlPath === "/os/desktop-warm") {
          touchPanelOs();
          panelWorker().warm();
          sendJson(req, res, 200, { ok: true });
          return;
        }
        if (urlPath === "/os/desktop-stop") {
          // Directly through shared memory: the panel worker may be busy inside a batch.
          const stopped = await requestSharedStop();
          sendJson(req, res, 200, { ok: true, stopped });
          return;
        }
        if (urlPath === "/os/desktop-stopped") {
          // Did the user press Stop on the desktop pill (or Ctrl+Alt+Esc)? While a batch runs the
          // worker itself refuses the next step and the batch reports it, so don't queue behind it.
          if (panelOsBusy > 0 || !panelOsWorker) {
            sendJson(req, res, 200, { ok: true, stopped: false, busy: panelOsBusy > 0 });
            return;
          }
          const out = await panelOs(() => desktopStopState(panelWorker()));
          sendJson(req, res, 200, out);
          return;
        }
        if (urlPath === "/os/desktop-observe") {
          const out = await panelOs(() => observeDesktop(panelWorker(), String(body.app || "")));
          sendJson(req, res, 200, out);
          return;
        }
        if (urlPath === "/os/desktop-run") {
          const actions = Array.isArray(body.actions) ? body.actions : [];
          const out = await panelOs(() => runDesktopActions(panelWorker(), actions, { app: String(body.app || ""), fresh: Boolean(body.fresh) }));
          // Opt-in trace for diagnosing desktop runs (a local file; app content stays on this PC).
          if (process.env.AGATE_DESKTOP_LOG) {
            const line = { t: new Date().toISOString(), app: body.app, fresh: Boolean(body.fresh), actions, ok: out.ok, code: out.code, error: out.error, results: out.results, outApp: out.app, windowTitle: out.windowTitle, ms: out.ms, snapshot: String(out.snapshotText || "").slice(0, 1500) };
            appendFile(process.env.AGATE_DESKTOP_LOG, `${JSON.stringify(line)}\n`).catch(() => {});
          }
          sendJson(req, res, 200, out);
          return;
        }
      }

      // Agate's agent window, minimized since it was made, gives its pages a 0x0 viewport (sites then
      // lay out nothing below the fold, or a phone layout). Show it once underneath the user's apps,
      // never activated, long enough for the page to take a real size; it stays that size after.
      if (req.method === "POST" && urlPath === "/os/browser-peek") {
        const title = String(body.windowTitle || "").trim();
        const ms = Math.max(200, Math.min(2500, Number(body.ms) || 900));
        const done = await withBrowserWindowUnderneath(title, () => new Promise((r) => setTimeout(() => r(true), ms))).catch(() => null);
        sendJson(req, res, 200, { ok: Boolean(done) });
        return;
      }

      if (req.method === "POST" && urlPath === "/os/browser-park") {
        const title = String(body.windowTitle || "").trim();
        const leaseMs = Math.max(5000, Math.min(180000, Number(body.leaseMs) || 60000));
        const existingHandle = body.existingHandle ? String(body.existingHandle) : null;
        const out = await parkBrowserWindowUnderneath(title, { leaseMs, existingHandle }).catch(() => ({ ok: false }));
        sendJson(req, res, 200, out);
        return;
      }

      if (req.method === "POST" && urlPath === "/os/browser-unpark") {
        const handle = body.handle ? String(body.handle) : null;
        const out = handle
          ? await unparkBrowserWindow(handle).catch(() => ({ ok: false }))
          : await unparkAllBrowserWindows().catch(() => ({ ok: false }));
        sendJson(req, res, 200, out);
        return;
      }

      if (req.method === "POST" && urlPath === "/os/browser-focus") {
        const title = String(body.windowTitle || "").trim();
        const out = await bringBrowserWindowToFront(title).catch(() => ({ ok: false }));
        sendJson(req, res, 200, out);
        return;
      }

      if (req.method === "POST" && urlPath === "/motor/act") {
        const instruction = String(body.instruction || "").trim();
        if (!instruction) {
          sendJson(req, res, 400, { ok: false, error: "Missing required field: instruction" });
          return;
        }
        const status = await getDexterStatus(false);
        if (!dexterClient) {
          if (!status?.available || !status.command) {
            sendJson(req, res, 503, {
              ok: false,
              code: "DEXTER_UNAVAILABLE",
              error: `Dexter-1 0.8B is not installed or configured. ${status?.hint || ""}`,
              dexter: status,
            });
            return;
          }
          dexterClient = new DexterMotorClient({ command: status.command, args: status.args });
        }
        const result = await enqueue(() =>
          dexterClient.act({
            instruction,
            window: body.window,
            region: body.region,
            timeoutMs: Number(body.timeoutMs) || 45000,
          }),
        );
        sendJson(req, res, result.ok ? 200 : 200, result);
        return;
      }

      if (req.method === "POST" && urlPath === "/motor/predict") {
        const instruction = String(body.instruction || "").trim();
        if (!instruction || (!body.imageBase64 && !body.imagePath)) {
          sendJson(req, res, 400, { ok: false, error: "Missing required fields: instruction and imageBase64 (or imagePath)" });
          return;
        }
        const status = await getDexterStatus(false);
        if (!dexterImageMotor || !dexterImageMotor.isRunning) {
          dexterImageMotor = await getSharedDexterImageMotor();
          if (!dexterImageMotor) {
            sendJson(req, res, 503, {
              ok: false,
              code: "DEXTER_UNAVAILABLE",
              error: `Dexter-1 0.8B is not installed or configured. ${status?.hint || ""}`,
              dexter: status,
            });
            return;
          }
        }
        if (body.onlyIfWarm && !dexterImageMotor.isWarm) {
          void dexterImageMotor.warm();
          sendJson(req, res, 200, { ok: false, warming: true, code: "DEXTER_WARMING" });
          return;
        }
        const result = await enqueue(() =>
          dexterImageMotor.predict({
            imageBase64: body.imageBase64,
            imagePath: body.imagePath,
            instruction,
            viewportWidth: body.viewportWidth ?? body.viewport?.width,
            viewportHeight: body.viewportHeight ?? body.viewport?.height,
            cursorX: body.cursorX,
            cursorY: body.cursorY,
            maxSeconds: Number(body.maxSeconds) || 15,
            timeoutMs: Number(body.timeoutMs) || 150000,
          }),
        );
        sendJson(req, res, 200, result);
        return;
      }

      if (req.method === "POST" && urlPath === "/motor/close") {
        if (dexterClient) {
          await dexterClient.close().catch(() => {});
          if (!customDexterClient) dexterClient = null;
        }
        if (dexterImageMotor || isSharedDexterWarm()) {
          await closeSharedDexterImageMotor().catch(() => {});
          dexterImageMotor = null;
        }
        sendJson(req, res, 200, { ok: true, closed: true });
        return;
      }

      if (req.method === "POST" && urlPath === "/os/browser-observe") {
        if (process.platform !== "win32") {
          sendJson(req, res, 200, { ok: false, elements: [], error: "UIA browser observe requires Windows." });
          return;
        }
        const app = String(body.app || "");
        const result = await enqueue(async () => {
          if (!osWorker) osWorker = new PersistentPowerShellWorker();
          return osWorker.call(
            "snapshot",
            { app, maxDepth: 7, maxNodes: 110, disableDiffing: true, silentOverlay: true },
            14000,
          );
        });
        sendJson(req, res, 200, result);
        return;
      }

      if (req.method === "POST" && urlPath === "/os/browser-act") {
        if (process.platform !== "win32") {
          sendJson(req, res, 400, { ok: false, error: "Native browser action requires Windows." });
          return;
        }
        const op = String(body.op || "");
        const result = await enqueue(async () => {
          if (!osWorker) osWorker = new PersistentPowerShellWorker();
          if (op === "clickRef") {
            return osWorker.call("clickRef", { ref: String(body.ref || ""), silentOverlay: true }, 12000);
          }
          if (op === "fillRef") {
            const r = await osWorker.call("fillRef", { ref: String(body.ref || ""), text: String(body.text ?? ""), silentOverlay: true }, 12000);
            if (body.submit) {
              await osWorker.call("key", { modifiers: [], vk: 0x0d, key: "Enter", silentOverlay: true }, 5000).catch(() => {});
            }
            return r;
          }
          if (op === "click") {
            return osWorker.call("click", { x: Math.round(Number(body.x)), y: Math.round(Number(body.y)), button: body.button || "left", clickCount: 1, silentOverlay: true }, 10000);
          }
          if (op === "typeAt") {
            await osWorker.call("click", { x: Math.round(Number(body.x)), y: Math.round(Number(body.y)), button: "left", clickCount: 1, silentOverlay: true }, 10000);
            const r = await osWorker.call("type", { text: String(body.text ?? ""), silentOverlay: true }, 10000);
            if (body.submit) {
              await osWorker.call("key", { modifiers: [], vk: 0x0d, key: "Enter", silentOverlay: true }, 5000).catch(() => {});
            }
            return r;
          }
          if (op === "key") {
            const k = String(body.key || "Enter");
            const vk = k === "Enter" ? 0x0d : k === "Escape" ? 0x1b : k === "Tab" ? 0x09 : k === "Backspace" ? 0x08 : 0x0d;
            return osWorker.call("key", { modifiers: [], vk, key: k, silentOverlay: true }, 6000);
          }
          return { ok: false, error: `Unsupported browser-act op: ${op}` };
        });
        sendJson(req, res, 200, result);
        return;
      }

      if (req.method === "POST" && urlPath === "/os/google-lens") {
        if (process.platform !== "win32") {
          sendJson(req, res, 400, { ok: false, error: "Native Google Lens desktop drag requires Windows." });
          return;
        }
        const x1 = Number(body.x1 ?? 0);
        const y1 = Number(body.y1 ?? 0);
        const x2 = Number(body.x2 ?? 0);
        const y2 = Number(body.y2 ?? 0);
        if (![x1, y1, x2, y2].every(Number.isFinite)) {
          sendJson(req, res, 400, { ok: false, error: "x1, y1, x2, y2 screen coordinates must be numeric." });
          return;
        }
        const timeoutMs = Math.max(4000, Math.min(35000, Number(body.timeoutMs) || 15000));
        const result = await enqueue(async () => {
          if (!osWorker) osWorker = new PersistentPowerShellWorker();
          return osWorker.call(
            "googleLens",
            {
              x1: Math.round(x1),
              y1: Math.round(y1),
              x2: Math.round(x2),
              y2: Math.round(y2),
              app: String(body.app || ""),
              silentOverlay: body.silentOverlay !== false,
              ...(Number.isFinite(Number(body.safeX)) ? { safeX: Math.round(Number(body.safeX)) } : {}),
              ...(Number.isFinite(Number(body.safeY)) ? { safeY: Math.round(Number(body.safeY)) } : {}),
              timeoutMs,
              closePanel: body.closePanel !== false,
              ...(body.screenshotPath ? { screenshotPath: String(body.screenshotPath) } : {}),
            },
            Math.max(25000, timeoutMs + 10000),
          );
        });
        sendJson(req, res, 200, result);
        return;
      }

      sendJson(req, res, 404, { ok: false, error: `Unknown endpoint ${urlPath}` });
    } catch (error) {
      lastError = error.message;
      const failedProvider = body?.provider || activeProvider;
      if (/exited|closed|broken|EPIPE|timed out/i.test(error.message)) {
        const dead = brainPool.get(failedProvider);
        await dead?.close?.().catch(() => {});
        brainPool.delete(failedProvider);
      }
      sendJson(req, res, 502, { ok: false, error: error.message });
    }
  });

  const FETCH_BAD_PORTS = new Set([5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
  let actualPort = port;
  for (let attempt = 0; attempt < 5; attempt++) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    actualPort = typeof addr === "object" && addr ? addr.port : port;
    if (port !== 0 || !FETCH_BAD_PORTS.has(actualPort)) break;
    await new Promise((r) => server.close(() => r()));
  }
  const url = `http://${host}:${actualPort}`;
  // A real bridge (not a test's port-0 one): pre-warm desktop DLL and optional Dexter-1 in the background
  // so the user's very first visual click pays 0ms cold launch instead of waiting for weight load.
  if (port !== 0) prewarmDesktopWorker();
  if (port !== 0 && warmOnStart !== false && process.env.AGATE_NO_DEXTER_PREWARM !== "1") {
    void warmSharedDexterImageMotor();
  }

  await refreshProviders(true);
  const requestedInfo = cachedProviders.find((p) => p.id === activeProvider);
  if (requestedInfo && !requestedInfo.installed) {
    const firstInstalled = cachedProviders.find((p) => p.installed);
    if (firstInstalled) {
      activeProvider = firstInstalled.id;
      activeModel = firstInstalled.defaultModel;
    }
  }

  let warmMs = null;
  if (warmOnStart) {
    const t0 = performance.now();
    try {
      await ensureBrain(activeProvider, activeModel, activeEffort);
      warmMs = Math.round(performance.now() - t0);
    } catch (error) {
      lastError = error.message;
      logger.warn?.(`Bridge warmup deferred (${activeProvider}): ${error.message}`);
    }
  }

  return {
    url,
    host,
    port: actualPort,
    provider: activeProvider,
    model: activeModel,
    effort: activeEffort,
    providers: cachedProviders,
    warmMs,
    async close() {
      while (relayWaiters.length > 0) {
        const w = relayWaiters.shift();
        clearTimeout(w.timer);
        w.resolve(false);
      }
      while (relayPollers.length > 0) {
        const p = relayPollers.shift();
        clearTimeout(p.timer);
        sendJson(p.req, p.res, 200, { ok: true, command: null, closing: true });
      }
      for (const [id, pending] of relayPending.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("Agate bridge shutting down"));
        relayPending.delete(id);
      }
      clearInterval(brainSweep);
      await unparkAllBrowserWindows().catch(() => {});
      await dexterClient?.close?.().catch(() => {});
      if (dexterImageMotor || port !== 0) {
        await closeSharedDexterImageMotor().catch(() => {});
        dexterImageMotor = null;
      }
      await new Promise((resolve) => server.close(() => resolve()));
      osWorker?.close?.();
      panelOsWorker?.close?.();
      clearTimeout(panelOsIdle);
      osWorker = null;
      for (const b of brainPool.values()) {
        await b?.close?.().catch(() => {});
      }
      brainPool.clear();
    },
  };
}
