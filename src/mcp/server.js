import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { CdpDriver, launchChrome } from "../browser/cdp-driver.js";
import { extractDocumentText, isRichDocumentFile } from "../core/doc-extract.js";
import { detectHandoffGate, fenceUntrustedContent, PROMPT_INJECTION_FENCE_RULE } from "../core/security.js";
import { extractYouTubeVideoId, fetchYouTubeTranscript } from "../core/youtube.js";
import { DEFAULT_ACP_BRIDGE_PORT, startAcpBridge } from "../daemon/acp-bridge.js";

const MIME_BY_EXT = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".html": "text/html",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".rtf": "application/rtf",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".zip": "application/zip",
};

export function inferMimeType(filePath) {
  const ext = extname(String(filePath || "")).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

const SERVER_INFO = {
  name: "agate",
  version: "1.2.0",
};

const PROTOCOL_VERSION = "2024-11-05";

/**
 * Injected directly into every MCP host's system instructions on `initialize`.
 * Strictly browser-only (ZERO Windows desktop/OS control), defaults to Google Chrome,
 * and supports any user-specified Chromium browser (edge, brave, opera, vivaldi, etc.).
 */
export const AGATE_MCP_INSTRUCTIONS = [
  "Agate Browser MCP — Strictly BROWSER-ONLY (NEVER controls Windows desktop/OS). Chrome default (pass browser:\"edge\"|\"brave\"|\"opera\"|\"vivaldi\" only if asked). ZERO over-reasoning — call ONE tool immediately:",
  "- IF opening a URL -> browser_open({ url, read: true }) or browser_open({ url, snapshot: true }) in 1 call.",
  "- Read 2-8 URLs/tabs in parallel -> browser_read_batch({ urls|tabIds }) in 1 call.",
  "- Click/type by label (no prior snapshot needed) -> browser_click({ target }) / browser_type({ target, text, submit }).",
  "- Multi-step form/workflow -> ONE browser_batch({ steps: [...] }) call; attach local files with browser_upload({ filePath }). Map every relevant field accurately; never fabricate or skip required fields.",
  "- Wait for UI/URL/text -> browser_wait({ text|selector|urlContains }) (never sleep loops).",
  "- Trust ok:true + postState; skip redundant checks. On STALE_REF -> browser_snapshot({ full: true }) once.",
  "- On HANDOFF REQUIRED (cloudflare/captcha/2fa/payment) -> STOP and ask the user.",
  `- ${PROMPT_INJECTION_FENCE_RULE} Never hallucinate unobserved page data.`,
].join("\n");

const LOCAL_APP_DATA = process.env.LOCALAPPDATA ?? "";

const BROWSER_EXECUTABLES = {
  chrome: [
    process.env.AGATE_CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    `${LOCAL_APP_DATA}\\Google\\Chrome\\Application\\chrome.exe`,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ],
  edge: [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    `${LOCAL_APP_DATA}\\Microsoft\\Edge\\Application\\msedge.exe`,
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ],
  brave: [
    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    "C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    `${LOCAL_APP_DATA}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  opera: [
    `${LOCAL_APP_DATA}\\Programs\\Opera\\opera.exe`,
    `${LOCAL_APP_DATA}\\Programs\\Opera GX\\opera.exe`,
    "C:\\Program Files\\Opera\\opera.exe",
  ],
  vivaldi: [
    `${LOCAL_APP_DATA}\\Vivaldi\\Application\\vivaldi.exe`,
    "C:\\Program Files\\Vivaldi\\Application\\vivaldi.exe",
  ],
};

export function normalizeBrowserName(raw) {
  const s = String(raw || "chrome").trim().toLowerCase();
  if (!s || s === "google chrome" || s === "chromium") return "chrome";
  if (s === "msedge" || s === "microsoft edge") return "edge";
  if (s === "brave browser") return "brave";
  return s;
}

export function resolveBrowserExecutable(browser = "chrome") {
  const key = normalizeBrowserName(browser);
  const candidates = (BROWSER_EXECUTABLES[key] || BROWSER_EXECUTABLES.chrome).filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

let embeddedBridge = null;
const browserLaunchTimes = new Map();

async function ensureRelayBridgeAvailable(base) {
  try {
    const res = await fetch(`${base}/health`, { method: "GET", signal: AbortSignal.timeout(1200) });
    if (res.ok) return true;
  } catch {
    /* not running yet */
  }
  try {
    const parsed = new URL(base);
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return false;
    const port = Number(parsed.port || DEFAULT_ACP_BRIDGE_PORT);
    if (!embeddedBridge) {
      embeddedBridge = await startAcpBridge({
        host: "127.0.0.1",
        port,
        warmOnStart: false,
        providersFactory: async () => [],
      });
    }
    return true;
  } catch {
    return false;
  }
}

function tryAutoLaunchBrowser(browser = "chrome", initialUrl = "") {
  const key = normalizeBrowserName(browser);
  const now = Date.now();
  if (now - (browserLaunchTimes.get(key) || 0) < 10000) return false;
  const exe = resolveBrowserExecutable(key);
  if (!exe) return false;
  browserLaunchTimes.set(key, now);
  try {
    const args = initialUrl ? [initialUrl] : [];
    const child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Call the Agate Live Extension Relay hosted by `agate bridge` (`http://127.0.0.1:49200`).
 * Controls the user's real Chromium browser (Google Chrome by default, or any browser the
 * user explicitly specifies) via the Agate MV3 extension.
 * Auto-starts a lightweight local relay bridge if offline and auto-launches the target browser if closed.
 */
export async function callExtensionRelay(
  command,
  args = {},
  {
    bridgeUrl = `http://127.0.0.1:${DEFAULT_ACP_BRIDGE_PORT}`,
    timeoutMs = 20000,
    browser = "chrome",
    autoLaunchBrowser = true,
  } = {},
) {
  const base = String(bridgeUrl).replace(/\/+$/, "");
  const targetBrowser = normalizeBrowserName(browser);

  const sendOnce = async (waitConnectMs) => {
    const res = await fetch(`${base}/relay/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command, args, timeoutMs, browser: targetBrowser, waitConnectMs }),
      signal: AbortSignal.timeout(timeoutMs + waitConnectMs + 3000),
    });
    const data = await res.json().catch(() => null);
    return { res, data };
  };

  let resp;
  try {
    resp = await sendOnce(2500);
  } catch (err) {
    const started = await ensureRelayBridgeAvailable(base);
    if (!started) {
      throw new Error(
        `Cannot reach Agate bridge at ${base} (${err?.message || "offline"}). Start it with: agate bridge (or double-click start-bridge.cmd).`,
      );
    }
    resp = await sendOnce(2500);
  }

  if (resp.res.status === 503 && resp.data?.code === "EXTENSION_NOT_CONNECTED" && autoLaunchBrowser) {
    const launched = tryAutoLaunchBrowser(targetBrowser);
    if (launched) {
      resp = await sendOnce(8000);
    }
  }

  if (!resp.res.ok || !resp.data?.ok) {
    throw new Error(resp.data?.error || resp.data?.result?.error || `Relay error (HTTP ${resp.res.status})`);
  }
  return resp.data.result;
}

export function formatSnapshotText(tabId, obs, { full = false } = {}) {
  if (!obs) return `Tab ${tabId}: (empty observation)`;
  const handoff = obs.handoff?.required ? obs.handoff : detectHandoffGate(obs);
  const allEls = Array.isArray(obs.elements) ? obs.elements : [];

  // Ultra-compact snapshot: cap default interactive dump so dense pages
  // (like Hacker News) stay ~3.5k-4.5k chars instead of bloating context to 20k+ chars!
  const maxItems = full ? 140 : 65;
  const maxExcerpt = full ? 2400 : 900;
  const lines = [];
  let charBudget = full ? 14000 : 4200;

  for (const el of allEls.slice(0, maxItems)) {
    const id = el.id || el.ref || "";
    const tag = el.role || el.tag || "el";
    const text = String(el.label || el.text || el.placeholder || el.name || "").replace(/\s+/g, " ").trim().slice(0, full ? 100 : 72);
    const val = el.value ? ` val=${JSON.stringify(String(el.value).slice(0, 48))}` : "";
    const chk = el.checked ? " [x]" : "";
    const line = `  @${id} [${tag}] ${text}${val}${chk}`;
    if (!full && charBudget - line.length < 0 && lines.length >= 20) break;
    lines.push(line);
    charBudget -= line.length + 1;
  }

  const omitted = allEls.length - lines.length;
  const header = [
    `Tab #${tabId}: ${obs.title || "(untitled)"}`,
    `URL: ${obs.url || ""}`,
    ...(handoff ? [`HANDOFF REQUIRED [${handoff.kind}]: ${handoff.reason}`] : []),
    `Elements (${lines.length}${omitted > 0 ? ` of ${allEls.length}; pass full:true for all` : ""}):`,
  ];
  const excerpt = obs.text ? `\nPage text:\n${String(obs.text).slice(0, maxExcerpt)}` : "";
  const body = [...header, ...lines].join("\n") + excerpt;
  return fenceUntrustedContent(body, `tab-${tabId}`);
}

const BROWSER_PROP = {
  type: "string",
  description: 'Target browser: "chrome" (default), "edge", "brave", "opera", "vivaldi". Omit to use Google Chrome.',
};

export const AGATE_MCP_TOOLS = [
  {
    name: "browser_tabs",
    description: "List all open tabs in Google Chrome (or the specified browser) via Agate.",
    inputSchema: {
      type: "object",
      properties: { browser: BROWSER_PROP },
    },
  },
  {
    name: "browser_open",
    description:
      "Open a new browser tab at the given URL (including localhost dev servers) in Google Chrome by default or a specified browser. Pass snapshot:true or read:true to inspect the loaded page in ONE single call.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to open (e.g. https://github.com or http://localhost:3000)" },
        active: { type: "boolean", description: "Whether to focus the new tab (default true)" },
        snapshot: { type: "boolean", description: "Also return @eN DOM snapshot in the same call (1-shot!)" },
        read: { type: "boolean", description: "Also return full clean page text in the same call (1-shot!)" },
        isolated: { type: "boolean", description: "Launch a clean isolated test window (great for localhost dev testing without touching personal tabs)" },
        browser: BROWSER_PROP,
      },
      required: ["url"],
    },
  },
  {
    name: "browser_switch_tab",
    description: "Activate an existing browser tab by tabId (stays quiet in the background unless focus:true is passed).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Tab ID from browser_tabs" },
        focus: { type: "boolean", description: "Bring the browser window to foreground focus (default false so background work never steals focus)" },
        browser: BROWSER_PROP,
      },
      required: ["tabId"],
    },
  },
  {
    name: "browser_close_tab",
    description: "Close a browser tab by tabId.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Tab ID to close" },
        browser: BROWSER_PROP,
      },
      required: ["tabId"],
    },
  },
  {
    name: "browser_navigate",
    description:
      "Navigate the active (or specified tabId) tab to a URL. Pass snapshot:true or read:true to inspect the loaded page in ONE single call.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target URL" },
        tabId: { type: "integer", description: "Optional tabId (defaults to active tab)" },
        snapshot: { type: "boolean", description: "Also return @eN DOM snapshot in the same call (1-shot!)" },
        read: { type: "boolean", description: "Also return full clean page text in the same call (1-shot!)" },
        isolated: { type: "boolean", description: "Launch a clean isolated test window (great for localhost dev testing without touching personal tabs)" },
        browser: BROWSER_PROP,
      },
      required: ["url"],
    },
  },
  {
    name: "browser_snapshot",
    description:
      "Capture a clean indexed DOM snapshot (@e1, @e2, ...) of visible interactive controls and page text on the active or specified tab (works on background tabs too!). Emits compact incremental diffs on repeat visits to the same URL unless full:true.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Optional tabId (defaults to active tab)" },
        full: { type: "boolean", description: "Return complete tree instead of incremental diff (default false)" },
        browser: BROWSER_PROP,
      },
    },
  },
  {
    name: "browser_read",
    description: "Read full structured text, headings, and selected text from the active or specified tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Optional tabId (defaults to active tab)" },
        browser: BROWSER_PROP,
      },
    },
  },
  {
    name: "browser_read_batch",
    description:
      "Read up to 8 open tabs (or background-opened URLs) in PARALLEL in ONE single call — 4x-8x faster for cross-tab research and comparison.",
    inputSchema: {
      type: "object",
      properties: {
        tabIds: { type: "array", items: { type: "integer" }, description: "Optional list of tabIds to read in parallel (defaults to up to 8 open non-internal tabs)" },
        urls: { type: "array", items: { type: "string" }, description: "Optional list of up to 8 URLs to open quietly in the Agate tab group and read in parallel" },
        maxCharsPerTab: { type: "integer", description: "Max characters per tab (default 2600)" },
        closeOpened: { type: "boolean", description: "Close tabs opened via urls after reading (default false)" },
        browser: BROWSER_PROP,
      },
    },
  },
  {
    name: "browser_click",
    description:
      "Click an element by @eN elementId OR refless semantic target label (e.g. \"Sign in\", \"Next\") — zero prior snapshot needed! Supports right/middle click, double-click, and modifiers. Auto-settles and returns fresh postState.",
    inputSchema: {
      type: "object",
      properties: {
        elementId: { type: "string", description: "Element ref like e3 or @e3 (optional if target is given)" },
        target: { type: "string", description: "Refless visible label/text to click without a prior snapshot (e.g. \"Submit\")" },
        button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button (default left)" },
        clickCount: { type: "integer", description: "Click count: 1 (default) or 2 for double-click" },
        modifiers: { type: "array", items: { type: "string" }, description: 'Optional modifier keys (e.g. ["Control"], ["Shift"])' },
        tabId: { type: "integer", description: "Optional tabId (defaults to active tab)" },
        browser: BROWSER_PROP,
      },
    },
  },
  {
    name: "browser_type",
    description:
      "Type text into an input/textarea/contenteditable by @eN elementId OR refless target label (e.g. \"Email\", \"Search\"). Auto-settles and returns fresh postState.",
    inputSchema: {
      type: "object",
      properties: {
        elementId: { type: "string", description: "Element ref like e2 or @e2 (optional if target is given)" },
        target: { type: "string", description: "Refless input label/placeholder (e.g. \"Email\")" },
        text: { type: "string", description: "Text to enter" },
        clear: { type: "boolean", description: "Clear existing value first (default true)" },
        submit: { type: "boolean", description: "Press Enter/Submit after typing (default false)" },
        tabId: { type: "integer", description: "Optional tabId (defaults to active tab)" },
        browser: BROWSER_PROP,
      },
      required: ["text"],
    },
  },
  {
    name: "browser_select",
    description: "Select an option in a <select> dropdown by @eN elementId or refless target label.",
    inputSchema: {
      type: "object",
      properties: {
        elementId: { type: "string", description: "Element ref like e4 (optional if target is given)" },
        target: { type: "string", description: "Refless select label" },
        value: { type: "string", description: "Option value or visible label" },
        tabId: { type: "integer", description: "Optional tabId" },
        browser: BROWSER_PROP,
      },
      required: ["value"],
    },
  },
  {
    name: "browser_upload",
    description:
      "Attach a local file (e.g. `.md`, `.log`, `.png`, `.pdf`) directly to a page's `<input type=\"file\">` without opening an OS file picker. Omit elementId/target to auto-select the page's file input.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Absolute or workspace path to the local file to attach" },
        elementId: { type: "string", description: "Optional @eN ref of the <input type=\"file\"> or its dropzone label" },
        target: { type: "string", description: "Optional refless label/text for the file input" },
        append: { type: "boolean", description: "Append to already-attached files instead of replacing (default false)" },
        tabId: { type: "integer", description: "Optional tabId (defaults to active tab)" },
        browser: BROWSER_PROP,
      },
      required: ["filePath"],
    },
  },
  {
    name: "browser_batch",
    description:
      "Execute multiple browser steps (click, fill/type, select, press, scroll, wait) in ONE single extension round-trip (5x faster for forms & multi-step workflows) and return the fresh post-batch snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: "Ordered list of step objects (e.g. { op: \"fill\", target: \"Email\", text: \"...\" } or { tool: \"page.click\", args: { target: \"Submit\" } })",
          items: { type: "object" },
        },
        tabId: { type: "integer", description: "Optional tabId (defaults to active tab)" },
        browser: BROWSER_PROP,
      },
      required: ["steps"],
    },
  },
  {
    name: "browser_wait",
    description:
      "Deterministic event-driven wait (zero blind sleeps): waits via MutationObserver/tab events until text appears, selector exists, URL contains substring, or DOM settles, returning fresh state.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Wait until this visible text appears on the page" },
        selector: { type: "string", description: "Wait until this CSS selector matches" },
        urlContains: { type: "string", description: "Wait until tab URL contains this substring" },
        quietMs: { type: "integer", description: "DOM quiet settle window in ms (default 250)" },
        timeoutMs: { type: "integer", description: "Max wait timeout in ms (default 8000)" },
        tabId: { type: "integer", description: "Optional tabId" },
        browser: BROWSER_PROP,
      },
    },
  },
  {
    name: "browser_press",
    description: "Press a keyboard key on the page (Enter, Escape, Tab, ArrowDown, etc.).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name" },
        tabId: { type: "integer", description: "Optional tabId" },
        browser: BROWSER_PROP,
      },
      required: ["key"],
    },
  },
  {
    name: "browser_scroll",
    description: "Scroll the page viewport vertically or horizontally.",
    inputSchema: {
      type: "object",
      properties: {
        dy: { type: "number", description: "Vertical pixels (positive = down, negative = up)" },
        dx: { type: "number", description: "Horizontal pixels (default 0)" },
        tabId: { type: "integer", description: "Optional tabId" },
        browser: BROWSER_PROP,
      },
    },
  },
  {
    name: "browser_click_at",
    description: "Click at viewport (x, y) coordinates (fallback for canvas or custom controls).",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        tabId: { type: "integer" },
        browser: BROWSER_PROP,
      },
      required: ["x", "y"],
    },
  },
  {
    name: "browser_screenshot",
    description: "Capture a live screenshot of the browser tab viewport. Pass ifChanged:true to skip redundant image tokens when the viewport is visually unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Optional tabId (defaults to active tab)" },
        format: { type: "string", enum: ["jpeg", "png"], description: "Image format (default jpeg)" },
        ifChanged: { type: "boolean", description: "Return { unchanged: true } without image payload if identical to previous capture on this tab" },
        browser: BROWSER_PROP,
      },
    },
  },
];

export const AGATE_BROWSER_MCP_TOOLS = AGATE_MCP_TOOLS;

function stripAt(id) {
  return String(id ?? "").trim().replace(/^@/, "");
}

export function createAgateMcpHandler({
  bridgeUrl = `http://127.0.0.1:${DEFAULT_ACP_BRIDGE_PORT}`,
  relayCaller = callExtensionRelay,
  cdpFallbackEnabled = true,
} = {}) {
  const lastSnapshotsByTab = new Map();
  const lastShotHashByTab = new Map();
  let cdpChrome = null;
  let cdpDriver = null;
  let cdpBrowserName = null;
  let cdpOverlayHideTimer = null;

  function bumpCdpOverlayAutoHide(driver, delayMs = 1500) {
    clearTimeout(cdpOverlayHideTimer);
    cdpOverlayHideTimer = setTimeout(() => {
      cdpOverlayHideTimer = null;
      if (cdpDriver === driver) {
        driver.removeOverlay().catch(() => {});
      }
    }, delayMs);
  }

  async function ensureCdpBrowser(browserName = "chrome") {
    const wanted = normalizeBrowserName(browserName);
    if (cdpDriver && cdpBrowserName === wanted) return cdpDriver;
    if (cdpDriver) {
      clearTimeout(cdpOverlayHideTimer);
      await cdpDriver.close().catch(() => {});
      await cdpChrome?.close?.().catch(() => {});
      cdpDriver = null;
      cdpChrome = null;
    }
    const chromePath = resolveBrowserExecutable(wanted);
    if (!chromePath) {
      throw new Error(`Could not find browser executable for "${wanted}". Install Google Chrome or pass another installed browser.`);
    }
    cdpChrome = await launchChrome({ chromePath, headless: false });
    cdpDriver = await CdpDriver.connect(cdpChrome.wsUrl);
    cdpBrowserName = wanted;
    return cdpDriver;
  }

  function resolveCdpTargetId(obs, elementId, target) {
    if (elementId) return stripAt(elementId);
    const needle = String(target || "").trim().toLowerCase();
    if (!needle || !obs?.elements?.length) return null;
    let best = null;
    let bestScore = 0;
    for (const el of obs.elements) {
      const fields = [el.label, el.text, el.placeholder, el.name, el.href]
        .map((v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase())
        .filter(Boolean);
      let s = 0;
      for (const f of fields) {
        if (f === needle) s = Math.max(s, 100);
        else if (f.startsWith(needle)) s = Math.max(s, 85);
        else if (f.includes(needle)) s = Math.max(s, 65);
      }
      if (s > bestScore) { bestScore = s; best = el.id; }
    }
    return best;
  }

  async function executeViaCdpFallback(name, args = {}, browserName = "chrome") {
    const driver = await ensureCdpBrowser(browserName);
    const mutatingCdp = new Set([
      "browser_open",
      "browser_navigate",
      "browser_click",
      "browser_type",
      "browser_select",
      "browser_upload",
      "browser_batch",
      "browser_press",
      "browser_scroll",
      "browser_click_at",
    ]);
    if (mutatingCdp.has(name) && name !== "browser_open" && name !== "browser_navigate") {
      await driver.installOverlay(() => {}, { variant: "universal", blockInput: false, label: "Agate is taking over" }).catch(() => {});
    }
    try {
      return await runCdpFallbackTool(driver, name, args, browserName);
    } finally {
      // Automatically remove the in-tab overlay & pill quickly (1.5s) once the coding agent finishes!
      bumpCdpOverlayAutoHide(driver, 1500);
    }
  }

  async function runCdpFallbackTool(driver, name, args = {}, browserName = "chrome") {
    if (name === "browser_tabs") {
      const tabs = await driver.listTabs();
      const lines = tabs.map((t, i) => `- tabId=${i + 1}${t.active ? " [ACTIVE]" : ""}: "${t.title}" (${t.url})`);
      return { content: [{ type: "text", text: lines.length ? lines.join("\n") : "No open tabs." }] };
    }
    if (name === "browser_open" || name === "browser_navigate") {
      const url = /^https?:\/\//i.test(String(args.url || "")) ? String(args.url) : `https://${String(args.url || "")}`;
      await driver.open(url);
      await driver.keepTabLive().catch(() => {});
      await driver.installOverlay(() => {}, { variant: "universal", blockInput: false, label: "Agate is taking over" }).catch(() => {});
      if (args.read) {
        const txt = await driver.getText();
        const obs = await driver.observe();
        return {
          content: [
            {
              type: "text",
              text: fenceUntrustedContent(`Opened (${browserName}): ${obs.title}\n${obs.url}\n\n${txt || obs.text || ""}`, "open-read"),
            },
          ],
        };
      }
      if (args.snapshot) {
        const obs = await driver.observe();
        return { content: [{ type: "text", text: formatDiffOrFullSnapshot(1, obs, true) }] };
      }
      const obs = await driver.observe();
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, mode: "cdp", browser: browserName, url: obs.url, title: obs.title }) }] };
    }
    if (name === "browser_snapshot") {
      const obs = await driver.observe();
      return { content: [{ type: "text", text: formatDiffOrFullSnapshot(1, obs, Boolean(args.full)) }] };
    }
    if (name === "browser_read") {
      const obs = await driver.observe();
      const txt = await driver.getText();
      let ytBlock = "";
      if (extractYouTubeVideoId(obs.url)) {
        const yt = await fetchYouTubeTranscript(obs.url, { maxChars: 14000 }).catch(() => null);
        if (yt?.ok && yt.transcript) {
          ytBlock = `\n\nYouTube Transcript (${yt.durationText || ""}${yt.captionLang ? `, ${yt.captionLang}` : ""}):\n${yt.transcript}`;
        }
      }
      return {
        content: [
          {
            type: "text",
            text: fenceUntrustedContent(`Title: ${obs.title || ""}\nURL: ${obs.url || ""}\n\n${txt || obs.text || ""}${ytBlock}`, "read"),
          },
        ],
      };
    }
    if (name === "browser_read_batch") {
      const maxChars = Math.max(400, Math.min(12000, Number(args.maxCharsPerTab) || 2600));
      const closeOpened = Boolean(args.closeOpened);
      const blocks = [];
      if (Array.isArray(args.urls) && args.urls.length) {
        const prevTarget = driver.targetId;
        const openedTargets = [];
        for (const rawUrl of args.urls.slice(0, 8)) {
          const url = /^https?:\/\//i.test(String(rawUrl || "")) ? String(rawUrl) : `https://${String(rawUrl || "")}`;
          try {
            const created = await driver.cdp.send("Target.createTarget", { url: "about:blank" });
            const tid = created.targetId;
            openedTargets.push(tid);
            driver.agentTargets.add(tid);
            driver.aiTabsGroup.add(tid);
            await driver.attach(tid);
            await driver.cdp.send("Page.navigate", { url }, driver.sessionId);
            await driver.waitForLoad(8000);
            const obs = await driver.observe();
            const txt = await driver.getText();
            blocks.push(`--- Tab #${openedTargets.length}: ${obs.title || "(untitled)"} (${obs.url || url}) ---\n${String(txt || obs.text || "(empty)").slice(0, maxChars)}`);
          } catch (err) {
            blocks.push(`--- URL (${url}) ---\nError: ${err?.message || String(err)}`);
          }
        }
        if (closeOpened) {
          for (const tid of openedTargets) {
            await driver.closeTab(tid).catch(() => {});
          }
          if (prevTarget) await driver.attach(prevTarget).catch(() => {});
        }
      } else {
        const tabs = await driver.listTabs();
        const indices = Array.isArray(args.tabIds) && args.tabIds.length
          ? args.tabIds.map((n) => Math.max(0, Number(n) - 1)).filter((i) => i < tabs.length)
          : tabs.slice(0, 8).map((_, i) => i);
        const prevTarget = driver.targetId;
        for (const idx of indices.slice(0, 8)) {
          const t = tabs[idx];
          try {
            await driver.attach(t.targetId);
            const obs = await driver.observe();
            const txt = await driver.getText();
            blocks.push(`--- Tab #${idx + 1}: ${obs.title || t.title || "(untitled)"} (${obs.url || t.url || ""}) ---\n${String(txt || obs.text || "(empty)").slice(0, maxChars)}`);
          } catch (err) {
            blocks.push(`--- Tab #${idx + 1}: ${t.title || "(untitled)"} (${t.url || ""}) ---\nError: ${err?.message || String(err)}`);
          }
        }
        if (prevTarget) await driver.attach(prevTarget).catch(() => {});
      }
      return { content: [{ type: "text", text: fenceUntrustedContent(blocks.join("\n\n"), "read-batch") }] };
    }
    if (name === "browser_click") {
      const obs = await driver.observe();
      const id = resolveCdpTargetId(obs, args.elementId, args.target);
      if (!id) throw new Error(`Element "${args.elementId || args.target}" not found`);
      const res = await driver.domClick(id, {
        button: args.button || "left",
        clickCount: Number(args.clickCount) || 1,
        modifiers: Array.isArray(args.modifiers) ? args.modifiers : [],
      });
      const after = await driver.observe();
      return { content: [{ type: "text", text: JSON.stringify({ ...res, postState: { url: after.url, title: after.title, elementCount: after.elements?.length || 0 } }) }] };
    }
    if (name === "browser_type") {
      const obs = await driver.observe();
      const id = resolveCdpTargetId(obs, args.elementId, args.target);
      if (!id) throw new Error(`Element "${args.elementId || args.target}" not found`);
      const res = await driver.domType(id, String(args.text ?? ""), { clear: args.clear !== false, submit: Boolean(args.submit) });
      const after = await driver.observe();
      return { content: [{ type: "text", text: JSON.stringify({ ...res, postState: { url: after.url, title: after.title, elementCount: after.elements?.length || 0 } }) }] };
    }
    if (name === "browser_select") {
      const obs = await driver.observe();
      const id = resolveCdpTargetId(obs, args.elementId, args.target);
      if (!id) throw new Error(`Element "${args.elementId || args.target}" not found`);
      const res = await driver.selectOption(id, String(args.value ?? ""));
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_upload") {
      const absPath = resolve(String(args.filePath || ""));
      if (!args.filePath || !existsSync(absPath)) {
        throw new Error(`File not found for browser_upload: ${args.filePath}`);
      }
      const obs = await driver.observe();
      const id = args.elementId || args.target ? resolveCdpTargetId(obs, args.elementId, args.target) : "";
      const res = await driver.uploadFile(id || "", [absPath]);
      let extra = {};
      const fileName = basename(absPath);
      const mimeType = inferMimeType(absPath);
      if (isRichDocumentFile(fileName, mimeType)) {
        const buf = await readFile(absPath);
        const extracted = extractDocumentText(buf, { fileName, mimeType, maxChars: 600 });
        if (extracted.ok && extracted.text) {
          extra = { extractedChars: extracted.chars, extractedTextPreview: extracted.text };
        }
      }
      return { content: [{ type: "text", text: JSON.stringify({ ...res, ...extra }) }] };
    }
    if (name === "browser_batch") {
      const results = [];
      for (let i = 0; i < (args.steps || []).length; i++) {
        const s = args.steps[i];
        const op = String(s.tool || s.op || s.action || "").replace(/^page\./, "");
        const a = s.args && typeof s.args === "object" ? s.args : s;
        if (op === "click") {
          const obs = await driver.observe();
          const id = resolveCdpTargetId(obs, a.elementId || a.ref, a.target);
          if (!id) throw new Error(`Batch step ${i + 1}: target "${a.elementId || a.target}" not found`);
          results.push({
            step: i + 1,
            ok: true,
            ...(await driver.domClick(id, {
              button: a.button || "left",
              clickCount: Number(a.clickCount) || 1,
              modifiers: Array.isArray(a.modifiers) ? a.modifiers : [],
            })),
          });
        } else if (op === "type" || op === "fill") {
          const obs = await driver.observe();
          const id = resolveCdpTargetId(obs, a.elementId || a.ref, a.target);
          if (!id) throw new Error(`Batch step ${i + 1}: target "${a.elementId || a.target}" not found`);
          results.push({ step: i + 1, ok: true, ...(await driver.domType(id, String(a.text ?? ""), { clear: a.clear !== false, submit: Boolean(a.submit) })) });
        } else if (op === "select") {
          const obs = await driver.observe();
          const id = resolveCdpTargetId(obs, a.elementId || a.ref, a.target);
          if (!id) throw new Error(`Batch step ${i + 1}: select "${a.elementId || a.target}" not found`);
          results.push({ step: i + 1, ok: true, ...(await driver.selectOption(id, String(a.value ?? ""))) });
        } else if (op === "upload") {
          const absPath = resolve(String(a.filePath || ""));
          if (!a.filePath || !existsSync(absPath)) throw new Error(`Batch step ${i + 1}: file not found: ${a.filePath}`);
          const obs = await driver.observe();
          const id = a.elementId || a.ref || a.target ? resolveCdpTargetId(obs, a.elementId || a.ref, a.target) : "";
          results.push({ step: i + 1, ok: true, ...(await driver.uploadFile(id || "", [absPath])) });
        } else if (op === "dismissCookies") {
          const dismissed = await driver.evaluate(`(() => {
            const els = Array.from(document.querySelectorAll('button, a, [role="button"]'));
            const rx = /\\b(accept all|accept cookies|accept|agree|got it|allow all|reject all|i understand|ok)\\b/i;
            const hit = els.find((el) => {
              const r = el.getBoundingClientRect();
              if (r.width < 10 || r.height < 10) return false;
              const txt = (el.innerText || el.getAttribute('aria-label') || '').trim();
              if (!txt || txt.length > 40 || !rx.test(txt)) return false;
              const box = el.closest('[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[role="dialog"],[aria-modal="true"]');
              return Boolean(box);
            });
            if (!hit) return { dismissed: false };
            hit.click();
            return { dismissed: true, label: (hit.innerText || hit.getAttribute('aria-label') || '').trim() };
          })()`).catch(() => ({ dismissed: false }));
          results.push({ step: i + 1, ok: true, ...(dismissed || { dismissed: false }) });
        } else if (op === "press" || op === "key") {
          results.push({ step: i + 1, ok: true, ...(await driver.domPress(String(a.key || "Enter"))) });
        } else if (op === "scroll") {
          results.push({ step: i + 1, ok: true, ...(await driver.domScroll(Number(a.dx) || 0, Number(a.dy ?? 600))) });
        } else if (op === "wait") {
          await new Promise((r) => setTimeout(r, Math.max(50, Math.min(5000, Number(a.ms) || 250))));
          results.push({ step: i + 1, ok: true });
        }
      }
      const after = await driver.observe();
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, mode: "cdp", completedSteps: results.length, results }) + `\n\n${formatDiffOrFullSnapshot(1, after, false)}` }] };
    }
    if (name === "browser_press") {
      const res = await driver.domPress(String(args.key || "Enter"));
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_scroll") {
      const res = await driver.domScroll(Number(args.dx) || 0, Number(args.dy ?? 600));
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_click_at") {
      const res = await driver.clickAt(Number(args.x), Number(args.y));
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_wait") {
      const deadline = Date.now() + Math.max(250, Math.min(20000, Number(args.timeoutMs) || 6000));
      const wantText = String(args.text || "").toLowerCase();
      const wantUrl = String(args.urlContains || "").toLowerCase();
      let matched = false;
      let obs = null;
      while (Date.now() < deadline) {
        obs = await driver.observe();
        const textOk = !wantText || String(obs.text || "").toLowerCase().includes(wantText);
        const urlOk = !wantUrl || String(obs.url || "").toLowerCase().includes(wantUrl);
        if (textOk && urlOk) { matched = true; break; }
        await new Promise((r) => setTimeout(r, 150));
      }
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, matched, url: obs?.url || "" }) + (obs ? `\n\n${formatDiffOrFullSnapshot(1, obs, false)}` : "") }] };
    }
    if (name === "browser_screenshot") {
      clearTimeout(cdpOverlayHideTimer);
      cdpOverlayHideTimer = null;
      await driver.removeOverlay().catch(() => {});
      const shot = await driver.screenshot({ format: args.format === "png" ? "png" : "jpeg" });
      const digest = createHash("sha256").update(shot.data || "").digest("hex");
      const key = `cdp:${browserName}`;
      const unchanged = Boolean(args.ifChanged) && lastShotHashByTab.get(key) === digest;
      lastShotHashByTab.set(key, digest);
      if (unchanged) {
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, unchanged: true, browser: browserName }) }] };
      }
      return {
        content: [
          { type: "text", text: `Captured ${browserName} viewport screenshot` },
          { type: "image", data: shot.data, mimeType: shot.format === "png" ? "image/png" : "image/jpeg" },
        ],
      };
    }
    if (name === "browser_switch_tab" || name === "browser_close_tab") {
      const tabs = await driver.listTabs();
      const target = tabs[Math.max(0, Number(args.tabId || 1) - 1)];
      if (!target) throw new Error(`Tab ${args.tabId} not found`);
      const tid = target.targetId || target.id;
      if (name === "browser_switch_tab") await driver.activateTab(tid);
      else await driver.closeTab(tid);
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tabId: args.tabId, targetId: tid }) }] };
    }
    throw new Error(`Unsupported CDP fallback tool: ${name}`);
  }

  function formatDiffOrFullSnapshot(tabId, obs, full = false) {
    if (!obs) return `Tab ${tabId}: (empty observation)`;
    const prev = !full ? lastSnapshotsByTab.get(tabId) : null;
    const prevSigById = new Map();
    if (prev && prev.url === obs.url) {
      for (const el of prev.elements || []) {
        const sig = `${el.tag}|${el.role}|${el.label || el.text}|${el.value ?? ""}|${el.checked ?? ""}`;
        prevSigById.set(el.id, sig);
      }
    }
    lastSnapshotsByTab.set(tabId, { url: obs.url, elements: obs.elements || [] });

    if (prev && prev.url === obs.url && prevSigById.size > 0) {
      const changed = [];
      for (const el of obs.elements || []) {
        const sig = `${el.tag}|${el.role}|${el.label || el.text}|${el.value ?? ""}|${el.checked ?? ""}`;
        if (!prevSigById.has(el.id)) changed.push({ el, tag: "NEW" });
        else if (prevSigById.get(el.id) !== sig) changed.push({ el, tag: "CHANGED" });
      }
      if (changed.length > 0 && changed.length < Math.max(8, Math.floor((obs.elements?.length || 0) * 0.55))) {
        const lines = changed.slice(0, 60).map(({ el, tag }) => {
          const text = String(el.label || el.text || el.placeholder || el.name || "").replace(/\s+/g, " ").trim().slice(0, 100);
          const val = el.value ? ` value=${JSON.stringify(String(el.value).slice(0, 60))}` : "";
          const chk = el.checked ? " [checked]" : "";
          return `  [${tag}] @${el.id} [${el.role || el.tag}] ${text}${val}${chk}`;
        });
        return [
          `Tab #${tabId} (incremental diff — ${changed.length} changed of ${obs.elements?.length || 0} controls; pass full:true for all):`,
          `URL: ${obs.url || ""}`,
          ...lines,
        ].join("\n");
      }
    }
    return formatSnapshotText(tabId, obs, { full });
  }

  async function executeTool(name, args = {}) {
    if (!name || !name.startsWith("browser_")) {
      throw new Error(`Unknown Agate Browser MCP tool: ${name}. Agate MCP is strictly browser-only.`);
    }
    const targetBrowser = normalizeBrowserName(args.browser);
    // If already running a CDP browser session (or user passed isolated:true for localhost testing), route directly to it!
    if (args.isolated || (cdpDriver && cdpBrowserName === targetBrowser)) {
      return executeViaCdpFallback(name, args, targetBrowser);
    }
    const relayOpts = { bridgeUrl, browser: targetBrowser, autoLaunchBrowser: false };
    try {
      return await executeViaRelay(name, args, relayOpts);
    } catch (err) {
      // If no Agate extension is currently attached to the relay, automatically launch the requested
      // browser (Google Chrome by default!) via direct CDP with in-tab Agate overlay ONLY (never OS desktop!).
      if (cdpFallbackEnabled && /not connected|Cannot reach Agate bridge|EXTENSION_NOT_CONNECTED/i.test(err?.message || "")) {
        return executeViaCdpFallback(name, args, targetBrowser);
      }
      throw err;
    }
  }

  async function executeViaRelay(name, args = {}, relayOpts) {

    if (name === "browser_tabs") {
      const res = await relayCaller("tabs.list", {}, relayOpts);
      const lines = (res.tabs || []).map(
        (t) => `- tabId=${t.tabId}${t.active ? " [ACTIVE]" : ""}${t.agateGroup ? " [AGATE GROUP]" : ""}: "${t.title}" (${t.url})`,
      );
      return { content: [{ type: "text", text: lines.length ? lines.join("\n") : "No open browser tabs." }] };
    }
    if (name === "browser_open") {
      const res = await relayCaller(
        "tabs.open",
        { url: args.url, active: args.active !== false, snapshot: Boolean(args.snapshot), read: Boolean(args.read) },
        relayOpts,
      );
      if (res.page) {
        return { content: [{ type: "text", text: `Opened tab #${res.tabId}: ${res.page.title}\n${res.page.url}\n\n${res.page.text || ""}` }] };
      }
      if (res.observation) {
        return { content: [{ type: "text", text: formatDiffOrFullSnapshot(res.tabId, res.observation, true) }] };
      }
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_switch_tab") {
      const res = await relayCaller("tabs.switch", { tabId: args.tabId, focus: Boolean(args.focus) }, relayOpts);
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_close_tab") {
      const res = await relayCaller("tabs.close", { tabId: args.tabId }, relayOpts);
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_navigate") {
      const res = await relayCaller(
        "page.navigate",
        { url: args.url, tabId: args.tabId, snapshot: Boolean(args.snapshot), read: Boolean(args.read) },
        relayOpts,
      );
      if (res.page) {
        return { content: [{ type: "text", text: `Navigated tab #${res.tabId}: ${res.page.title}\n${res.page.url}\n\n${res.page.text || ""}` }] };
      }
      if (res.observation) {
        return { content: [{ type: "text", text: formatDiffOrFullSnapshot(res.tabId, res.observation, true) }] };
      }
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_snapshot") {
      const res = await relayCaller("page.observe", { tabId: args.tabId }, relayOpts);
      return { content: [{ type: "text", text: formatDiffOrFullSnapshot(res.tabId, res.observation, Boolean(args.full)) }] };
    }
    if (name === "browser_read") {
      const res = await relayCaller("page.read", { tabId: args.tabId }, relayOpts);
      const page = res.page || {};
      let bodyText = page.text || "";
      let pdfHeader = "";
      const pdfUrl = page.pdfUrl || (/\.pdf(?:[?#]|$)/i.test(String(page.url || "")) ? page.url : "");
      if (pdfUrl && (!bodyText || bodyText.length < 120)) {
        try {
          const base = String(bridgeUrl).replace(/\/+$/, "");
          const r = await fetch(`${base}/pdf/inspect`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: pdfUrl }),
            signal: AbortSignal.timeout(12000),
          });
          const pdfData = await r.json().catch(() => null);
          if (r.ok && pdfData?.ok) {
            pdfHeader = `PDF Pages: ${pdfData.pageCount}`;
            if (pdfData.text) bodyText = pdfData.text;
          }
        } catch {
          /* keep existing page text */
        }
      }
      let ytBlock = "";
      if (extractYouTubeVideoId(page.url)) {
        const yt = await fetchYouTubeTranscript(page.url, { maxChars: 14000 }).catch(() => null);
        if (yt?.ok && yt.transcript) {
          ytBlock = `\n\nYouTube Transcript (${yt.durationText || ""}${yt.captionLang ? `, ${yt.captionLang}` : ""}):\n${yt.transcript}`;
        }
      }
      const out = [`Title: ${page.title || ""}`, `URL: ${page.url || ""}`, ...(pdfHeader ? [pdfHeader] : []), "", bodyText + ytBlock].join("\n");
      return { content: [{ type: "text", text: fenceUntrustedContent(out, "read") }] };
    }
    if (name === "browser_read_batch") {
      const res = await relayCaller(
        "tabs.readBatch",
        {
          ...(Array.isArray(args.tabIds) ? { tabIds: args.tabIds } : {}),
          ...(Array.isArray(args.urls) ? { urls: args.urls } : {}),
          maxCharsPerTab: Number(args.maxCharsPerTab) || 2600,
          closeOpened: Boolean(args.closeOpened),
        },
        { ...relayOpts, timeoutMs: 35000 },
      );
      const blocks = (res.pages || []).map(
        (p) => `--- Tab #${p.tabId}: ${p.title || "(untitled)"} (${p.url || ""}) ---\n${p.error ? `Error: ${p.error}` : p.text || "(empty)"}`,
      );
      return { content: [{ type: "text", text: fenceUntrustedContent(blocks.join("\n\n"), "read-batch") }] };
    }
    if (name === "browser_click") {
      const res = await relayCaller(
        "page.click",
        {
          ...(args.elementId ? { elementId: stripAt(args.elementId) } : {}),
          ...(args.target ? { target: String(args.target) } : {}),
          ...(args.button ? { button: String(args.button) } : {}),
          ...(args.clickCount ? { clickCount: Number(args.clickCount) } : {}),
          ...(Array.isArray(args.modifiers) ? { modifiers: args.modifiers } : {}),
          tabId: args.tabId,
        },
        relayOpts,
      );
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_type") {
      const res = await relayCaller(
        "page.type",
        {
          ...(args.elementId ? { elementId: stripAt(args.elementId) } : {}),
          ...(args.target ? { target: String(args.target) } : {}),
          text: String(args.text ?? ""),
          clear: args.clear !== false,
          submit: Boolean(args.submit),
          tabId: args.tabId,
        },
        relayOpts,
      );
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_select") {
      const res = await relayCaller(
        "page.select",
        {
          ...(args.elementId ? { elementId: stripAt(args.elementId) } : {}),
          ...(args.target ? { target: String(args.target) } : {}),
          value: String(args.value ?? ""),
          tabId: args.tabId,
        },
        relayOpts,
      );
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_upload") {
      const absPath = resolve(String(args.filePath || ""));
      if (!args.filePath || !existsSync(absPath)) {
        throw new Error(`File not found for browser_upload: ${args.filePath}`);
      }
      const buf = await readFile(absPath);
      const fileName = basename(absPath);
      const mimeType = inferMimeType(absPath);
      const res = await relayCaller(
        "page.upload",
        {
          ...(args.elementId ? { elementId: stripAt(args.elementId) } : {}),
          ...(args.target ? { target: String(args.target) } : {}),
          fileName,
          mimeType,
          base64: buf.toString("base64"),
          append: Boolean(args.append),
          tabId: args.tabId,
        },
        relayOpts,
      );
      let extra = {};
      if (isRichDocumentFile(fileName, mimeType)) {
        const extracted = extractDocumentText(buf, { fileName, mimeType, maxChars: 600 });
        if (extracted.ok && extracted.text) {
          extra = { extractedChars: extracted.chars, extractedTextPreview: extracted.text };
        }
      }
      return { content: [{ type: "text", text: JSON.stringify({ ...res, ...extra }) }] };
    }
    if (name === "browser_batch") {
      const TOOL_MAP = {
        click: "page.click",
        type: "page.type",
        fill: "page.type",
        select: "page.select",
        upload: "page.upload",
        dismissCookies: "page.dismissCookies",
        press: "page.press",
        key: "page.press",
        scroll: "page.scroll",
        wait: "page.wait",
        clickAt: "page.clickAt",
        typeAt: "page.typeAt",
      };
      const steps = Array.isArray(args.steps)
        ? await Promise.all(
            args.steps.map(async (s) => {
              const rawTool = String(s.tool || s.op || s.action || "").trim();
              const tool = TOOL_MAP[rawTool] || rawTool;
              const rawArgs = s.args && typeof s.args === "object" ? { ...s.args } : { ...s };
              delete rawArgs.tool;
              delete rawArgs.op;
              delete rawArgs.action;
              if (rawArgs.elementId) rawArgs.elementId = stripAt(rawArgs.elementId);
              if (rawArgs.ref && !rawArgs.elementId) {
                rawArgs.elementId = stripAt(rawArgs.ref);
                delete rawArgs.ref;
              }
              if (tool === "page.upload" && rawArgs.filePath && !rawArgs.base64 && !rawArgs.text) {
                const absPath = resolve(String(rawArgs.filePath));
                if (!existsSync(absPath)) throw new Error(`File not found in batch upload: ${rawArgs.filePath}`);
                const buf = await readFile(absPath);
                rawArgs.fileName = rawArgs.fileName || basename(absPath);
                rawArgs.mimeType = rawArgs.mimeType || inferMimeType(absPath);
                rawArgs.base64 = buf.toString("base64");
                delete rawArgs.filePath;
              }
              return { tool, args: rawArgs };
            }),
          )
        : [];
      const res = await relayCaller("page.batch", { steps, tabId: args.tabId }, { ...relayOpts, timeoutMs: 40000 });
      const snap = res.observation ? `\n\n${formatDiffOrFullSnapshot(res.tabId, res.observation, false)}` : "";
      const summary = { ok: res.ok, tabId: res.tabId, completedSteps: res.completedSteps, failedStep: res.failedStep, results: res.results };
      return { content: [{ type: "text", text: JSON.stringify(summary) + snap }] };
    }
    if (name === "browser_wait") {
      const res = await relayCaller(
        "page.wait",
        {
          text: args.text || "",
          selector: args.selector || "",
          urlContains: args.urlContains || "",
          quietMs: args.quietMs || 250,
          timeoutMs: args.timeoutMs || 8000,
          tabId: args.tabId,
        },
        { ...relayOpts, timeoutMs: Math.max(12000, (Number(args.timeoutMs) || 8000) + 4000) },
      );
      const snap = res.observation ? `\n\n${formatDiffOrFullSnapshot(res.tabId, res.observation, false)}` : "";
      return { content: [{ type: "text", text: JSON.stringify({ ok: res.ok, matched: res.matched, waitedMs: res.waitedMs, url: res.url }) + snap }] };
    }
    if (name === "browser_press") {
      const res = await relayCaller("page.press", { key: String(args.key || "Enter"), tabId: args.tabId }, relayOpts);
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_scroll") {
      const res = await relayCaller(
        "page.scroll",
        { dx: Number(args.dx) || 0, dy: Number(args.dy ?? 600), tabId: args.tabId },
        relayOpts,
      );
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_click_at") {
      const res = await relayCaller(
        "page.clickAt",
        { x: Number(args.x), y: Number(args.y), tabId: args.tabId },
        relayOpts,
      );
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
    if (name === "browser_screenshot") {
      const res = await relayCaller(
        "page.screenshot",
        { tabId: args.tabId, format: args.format || "jpeg" },
        relayOpts,
      );
      if (res.data) {
        const digest = createHash("sha256").update(res.data).digest("hex");
        const key = `tab:${res.tabId ?? args.tabId ?? "active"}`;
        const unchanged = Boolean(args.ifChanged) && lastShotHashByTab.get(key) === digest;
        lastShotHashByTab.set(key, digest);
        if (unchanged) {
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, unchanged: true, tabId: res.tabId }) }] };
        }
        return {
          content: [
            { type: "text", text: `Captured tab #${res.tabId} (${res.title || res.url})` },
            { type: "image", data: res.data, mimeType: res.mimeType || "image/jpeg" },
          ],
        };
      }
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }

    throw new Error(`Unknown Agate Browser MCP tool: ${name}. Agate MCP is strictly browser-only.`);
  }

  async function handleRpc(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: AGATE_MCP_INSTRUCTIONS,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: AGATE_MCP_TOOLS },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      try {
        const result = await executeTool(toolName, toolArgs);
        return { jsonrpc: "2.0", id, result };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: err?.message || String(err) }],
          },
        };
      }
    }

    if (id === undefined || id === null) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return {
    handleRpc,
    close() {
      clearTimeout(cdpOverlayHideTimer);
      cdpOverlayHideTimer = null;
      cdpDriver?.close?.().catch?.(() => {});
      cdpChrome?.close?.().catch?.(() => {});
      cdpDriver = null;
      cdpChrome = null;
      embeddedBridge?.close?.().catch?.(() => {});
      embeddedBridge = null;
    },
  };
}

/**
 * Start the Agate Browser-Only stdio MCP server.
 * Supports newline-delimited JSON-RPC 2.0 (MCP standard stdio) as well as Content-Length framing.
 */
export function startMcpServer({
  bridgeUrl = `http://127.0.0.1:${DEFAULT_ACP_BRIDGE_PORT}`,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const handler = createAgateMcpHandler({ bridgeUrl });
  let buffer = "";

  const writeMessage = (payload) => {
    if (!payload) return;
    output.write(`${JSON.stringify(payload)}\n`);
  };

  const processMessage = async (raw) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    const reply = await handler.handleRpc(msg);
    if (reply) writeMessage(reply);
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      if (/^Content-Length:\s*\d+/i.test(buffer)) {
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx < 0) break;
        const header = buffer.slice(0, sepIdx);
        const match = header.match(/Content-Length:\s*(\d+)/i);
        const len = match ? Number(match[1]) : 0;
        const bodyStart = sepIdx + 4;
        if (Buffer.byteLength(buffer.slice(bodyStart), "utf8") < len) break;
        const body = Buffer.from(buffer.slice(bodyStart), "utf8").subarray(0, len).toString("utf8");
        buffer = buffer.slice(bodyStart + body.length);
        void processMessage(body);
        continue;
      }
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.trim()) void processMessage(line);
    }
  };

  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    drainBuffer();
  });

  return new Promise((resolve) => {
    const finish = () => {
      handler.close();
      resolve();
    };
    input.once("end", finish);
    input.once("close", finish);
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}
