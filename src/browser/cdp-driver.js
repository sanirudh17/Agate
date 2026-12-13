import { spawn } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpConnection } from "./cdp.js";
import { buildOverlayScript, OVERLAY_REMOVE_SCRIPT } from "./overlay.js";
import { normalizeRef, parseFrameRef } from "./snapshot.js";
import { ToolError } from "../core/errors.js";
import { checkHardDenyBrowserUrl } from "../core/security.js";

export function resolveChromePath(explicit) {
  const local = process.env.LOCALAPPDATA ?? "";
  const candidates = [
    explicit,
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    `${local}\\Google\\Chrome\\Application\\chrome.exe`,
    `${local}\\Dia\\Application\\dia.exe`,
    `${local}\\Arc\\Application\\Arc.exe`,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Dia.app/Contents/MacOS/Dia",
    "/Applications/Arc.app/Contents/MacOS/Arc",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Event-driven DevTools readiness without sleep-polling:
 * races Chrome stderr (`DevTools listening on ws://...`) against `fs.watch` on
 * `DevToolsActivePort` inside the temporary user-data-dir.
 */
function awaitDevToolsEndpoint(child, userDataDir, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderrTail = "";
    let watcher = null;

    const cleanup = () => {
      clearTimeout(timer);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onError);
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
    };

    const done = (wsUrl) => {
      if (settled) return;
      settled = true;
      cleanup();
      const parsed = new URL(wsUrl);
      resolve({ wsUrl, port: Number(parsed.port) });
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const timer = setTimeout(() => {
      fail(new Error(`Chrome DevTools did not announce readiness within ${timeoutMs}ms: ${stderrTail}`));
    }, timeoutMs);

    const onStderr = (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
      const match = stderrTail.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) done(match[1]);
    };

    const tryActivePortFile = async () => {
      const file = join(userDataDir, "DevToolsActivePort");
      if (!existsSync(file)) return;
      try {
        const content = await readFile(file, "utf8");
        const [portLine, pathLine] = content.trim().split(/\r?\n/);
        const port = Number(portLine);
        if (port > 0 && pathLine) done(`ws://127.0.0.1:${port}${pathLine.trim()}`);
      } catch {
        /* file may still be flushing */
      }
    };

    const onExit = (code, signal) => {
      fail(new Error(`Chrome exited before DevTools became ready (code ${code}, signal ${signal ?? "none"}): ${stderrTail}`));
    };

    const onError = (error) => fail(error);

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);

    try {
      watcher = watch(userDataDir, (_eventType, filename) => {
        if (!filename || filename === "DevToolsActivePort") void tryActivePortFile();
      });
    } catch {
      /* stderr path remains primary */
    }
    void tryActivePortFile();
  });
}

export async function resolveCdpWsUrl(portOrUrl = 9222) {
  const raw = String(portOrUrl || "").trim();
  if (raw.startsWith("ws://") || raw.startsWith("wss://")) return raw;
  const base = raw.startsWith("http://") || raw.startsWith("https://")
    ? raw.replace(/\/+$/, "")
    : `http://127.0.0.1:${Number(raw) || 9222}`;
  const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(1500) });
  if (!res.ok) throw new Error(`CDP endpoint ${base}/json/version returned HTTP ${res.status}`);
  const info = await res.json();
  if (!info.webSocketDebuggerUrl) throw new Error(`No webSocketDebuggerUrl at ${base}/json/version`);
  return info.webSocketDebuggerUrl;
}

export async function launchChrome({
  chromePath,
  headless = true,
  background = false,
  incognito = false,
  port = 0,
  userDataDir: customUserDataDir = null,
  extraArgs = [],
  keepProfile = false,
  timeoutMs = 20000,
} = {}) {
  const executable = resolveChromePath(chromePath);
  if (!executable) {
    throw new Error("Could not find Chrome, Dia, Arc, or Edge. Pass --chrome <path> or set CHROME_PATH.");
  }

  const userDataDir = customUserDataDir || (await mkdtemp(join(tmpdir(), "universal-cua-")));
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-sync",
    "--disable-extensions",
    "--disable-popup-blocking",
    "--disable-prompt-on-repost",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--metrics-recording-only",
    "--mute-audio",
    "--no-pings",
    "--password-store=basic",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    ...(incognito ? ["--incognito"] : []),
    ...(headless
      ? ["--headless=new", "--disable-gpu", "--window-size=1280,900"]
      : background
        ? ["--window-size=1280,900", "--window-position=-2400,-2400"]
        : ["--start-maximized"]),
    ...extraArgs,
    "about:blank",
  ];

  const child = spawn(executable, args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: headless,
  });

  const { wsUrl, port: actualPort } = await awaitDevToolsEndpoint(child, userDataDir, timeoutMs);

  return {
    process: child,
    port: actualPort,
    wsUrl,
    userDataDir,
    executable,
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => {
          const timer = setTimeout(resolve, 2000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        await exited;
      }
      if (!keepProfile) {
        await rm(userDataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
      }
    },
  };
}

const OBSERVE_EXPRESSION = String.raw`
(() => {
  const SELECTOR = [
    'a[href]','button','input','textarea','select','summary',
    '[role="button"]','[role="link"]','[role="checkbox"]','[role="radio"]','[role="tab"]',
    '[role="menuitem"]','[role="menuitemcheckbox"]','[role="menuitemradio"]','[role="option"]',
    '[role="textbox"]','[role="combobox"]','[role="switch"]','[role="searchbox"]',
    '[contenteditable="true"]','[tabindex]:not([tabindex="-1"])'
  ].join(',');

  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const buildSelector = (el) => {
    if (el.id) return '#' + CSS.escape(el.id);
    const name = el.getAttribute && el.getAttribute('name');
    const tag = el.tagName.toLowerCase();
    if (name) return tag + '[name="' + String(name).replace(/"/g, '\\"') + '"]';
    return tag;
  };
  const labelFor = (el) => {
    const by = el.getAttribute && el.getAttribute('aria-labelledby');
    if (by) {
      const text = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText ?? '').join(' ');
      if (clean(text)) return clean(text).slice(0, 120);
    }
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (clean(aria)) return clean(aria).slice(0, 120);
    if (el.labels && el.labels.length) {
      const text = clean(el.labels[0].innerText);
      if (text) return text.slice(0, 120);
    }
    const placeholder = el.getAttribute && el.getAttribute('placeholder');
    if (clean(placeholder)) return clean(placeholder).slice(0, 120);
    const wrap = el.closest && el.closest('label');
    if (wrap) {
      const text = clean(wrap.innerText);
      if (text) return text.slice(0, 120);
    }
    const title = el.getAttribute && el.getAttribute('title');
    if (clean(title)) return clean(title).slice(0, 120);
    const testId = el.getAttribute && el.getAttribute('data-testid');
    if (clean(testId)) return clean(testId).slice(0, 120);
    const name = el.getAttribute && el.getAttribute('name');
    if (clean(name)) return clean(name).slice(0, 120);
    return '';
  };

  const contextFor = (el, ownLabel) => {
    const scope = el.closest && el.closest('dialog[open], [role="dialog"], [role="alertdialog"], tr, [role="row"], li, [role="listitem"], article, form, [role="region"]');
    if (!scope || scope === el) return { context: '', inDialog: false };
    const inDialog = Boolean(el.closest && el.closest('dialog[open], [role="dialog"], [role="alertdialog"], [role="alert"]'));
    let label = clean(scope.getAttribute && (scope.getAttribute('aria-label') || scope.getAttribute('title')) || '');
    if (!label) {
      const h = scope.querySelector && scope.querySelector('h1, h2, h3, h4, th, [role="heading"], legend, strong');
      if (h && !h.contains(el)) label = clean(h.innerText || h.textContent || '');
    }
    if (!label && (scope.tagName === 'TR' || scope.getAttribute?.('role') === 'row')) {
      const firstCell = scope.querySelector && scope.querySelector('td, th, [role="cell"], [role="gridcell"]');
      if (firstCell && !firstCell.contains(el)) label = clean(firstCell.innerText || '');
    }
    label = label.slice(0, 48);
    if (!label || (ownLabel && label.toLowerCase() === ownLabel.toLowerCase())) return { context: '', inDialog };
    return { context: label, inDialog };
  };

  const SECRET_TOKEN = (t) => t.startsWith('cc-') || t === 'one-time-code' || t === 'current-password' || t === 'new-password';
  const SECRET_WORDS = /passw|passcode|secret|\btoken\b|\b(api|private|access|signing|auth|ssh|webhook|encryption) ?key\b|\b(security|verification|recovery|backup) ?code\b|card ?(number|num|no)\b|\b(pwd|otp|totp|2fa|mfa|pin|cvv|cvc|ssn)\b/i;
  const isSecretField = (el, type, lbl) => {
    if (el.tagName !== 'INPUT') return false;
    if (type === 'password') return true;
    try {
      const ws = getComputedStyle(el).webkitTextSecurity;
      if (ws && ws !== 'none') return true;
    } catch {}
    if (el.maxLength === 1 && /^(text|tel|number)$/.test(type)) return true;
    if (String(el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).some(SECRET_TOKEN)) return true;
    const parent = el.parentElement;
    const own = parent && parent.querySelectorAll('input, textarea, [contenteditable]').length === 1;
    const toggles = own ? Array.from(parent.querySelectorAll('button, [role="button"]'), (b) => b.getAttribute('aria-label') || b.textContent || '') : [];
    return [el.id, el.getAttribute('name'), el.getAttribute('placeholder'), el.getAttribute('aria-label'), lbl, ...toggles].some((raw) => {
      if (!raw) return false;
      const norm = String(raw).replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[\W_]+/g, ' ').toLowerCase();
      return SECRET_WORDS.test(norm);
    });
  };

  // OpenCode refs.ts pattern: stable monotonic refs per document so existing elements
  // keep their @eN ref across DOM mutations instead of shifting.
  const map = window.__agentEls instanceof Map ? window.__agentEls : new Map();
  const refByEl = window.__agentElRefMap instanceof WeakMap ? window.__agentElRefMap : new WeakMap();
  let nextSeq = Number(window.__agentNextRef) || 0;
  for (const [k, node] of map.entries()) {
    if (!node || !node.isConnected) map.delete(k);
  }
  const elements = [];
  const pendingAttrs = [];
  const collectDeep = (root, out = [], seen = new Set()) => {
    if (!root || out.length >= 400) return out;
    let matched = [];
    try { matched = root.querySelectorAll(SELECTOR); } catch {}
    for (let i = 0; i < matched.length && out.length < 400; i++) {
      const m = matched[i];
      if (!seen.has(m)) { seen.add(m); out.push(m); }
    }
    let all = [];
    try { all = root.querySelectorAll('*'); } catch {}
    for (let i = 0; i < all.length && out.length < 400; i++) {
      const host = all[i];
      if (host.id === '__agent_overlay_host') continue;
      if (host.shadowRoot) collectDeep(host.shadowRoot, out, seen);
    }
    return out;
  };
  const nodes = collectDeep(document);
  let index = 0;

  for (const el of nodes) {
    if (index >= 250) break;
    if (el.closest && el.closest('#__agent_overlay_host')) continue;
    const tag = el.tagName.toLowerCase();
    const type = clean(el.getAttribute('type')).toLowerCase();
    const role = clean(el.getAttribute('role')).toLowerCase();
    const isFileInput = tag === 'input' && type === 'file';
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (isFileInput) {
      if (el.disabled || (el.closest && el.closest('template'))) continue;
    } else {
      const visible =
        rect.width > 1 && rect.height > 1 &&
        style.display !== 'none' && style.visibility !== 'hidden' &&
        style.opacity !== '0' && style.pointerEvents !== 'none';
      if (!visible) continue;
    }

    index += 1;
    let id = refByEl.get(el);
    if (!id) {
      nextSeq += 1;
      id = 'e' + nextSeq;
      refByEl.set(el, id);
    }
    map.set(id, el);
    // Defer attribute writes until after the layout-read loop to avoid forced synchronous reflows.
    if (el.getAttribute('data-agent-id') !== id) pendingAttrs.push([el, id]);

    const isButtonInput = tag === 'input' && (type === 'submit' || type === 'button' || type === 'reset');
    const isFieldControl = (tag === 'input' && !isButtonInput) || tag === 'textarea' || tag === 'select' || el.isContentEditable;
    let text = isFieldControl ? '' : clean(el.innerText || (isButtonInput ? el.value : ''));
    if (!text && !isFieldControl) text = clean(el.getAttribute('aria-label'));
    const lbl = labelFor(el) || (isFileInput ? 'Attach file' : '');
    const scopeInfo = contextFor(el, lbl || text);

    const checkedState = (type === 'checkbox' || type === 'radio')
      ? Boolean(el.checked)
      : (role === 'checkbox' || role === 'switch' || role === 'radio')
        ? el.getAttribute('aria-checked') === 'true'
        : null;
    const expandedAttr = el.getAttribute('aria-expanded');
    const isSecret = isSecretField(el, type, lbl);
    const controlValue = isFileInput
      ? Array.from(el.files || []).map((f) => f.name).join(', ').slice(0, 140)
      : 'value' in el
        ? (isSecret ? (el.value ? '••••' : '') : String(el.value ?? '').slice(0, 140))
        : el.isContentEditable
          ? clean(el.innerText || el.textContent || '').slice(0, 140)
          : null;

    elements.push({
      id,
      ref: '@' + id,
      tag,
      type: type || (el.isContentEditable ? 'contenteditable' : null),
      role: role || null,
      name: clean(el.getAttribute('name')) || null,
      label: lbl,
      text: text.slice(0, 140),
      value: controlValue,
      placeholder: clean(el.getAttribute('placeholder')) || null,
      href: tag === 'a' ? el.getAttribute('href') : null,
      alt: clean(el.getAttribute('alt')) || null,
      src: clean(el.getAttribute('src')) || null,
      selector: buildSelector(el),
      checked: checkedState,
      ...(expandedAttr === 'true' || expandedAttr === 'false' ? { expanded: expandedAttr === 'true' } : {}),
      ...(el.getAttribute('aria-selected') === 'true' ? { selected: true } : {}),
      ...(el.getAttribute('aria-pressed') === 'true' ? { pressed: true } : {}),
      ...(el.getAttribute('aria-invalid') === 'true' ? { invalid: true } : {}),
      ...(scopeInfo.context ? { context: scopeInfo.context } : {}),
      ...(scopeInfo.inDialog ? { inDialog: true } : {}),
      required: Boolean(el.required) || el.getAttribute('aria-required') === 'true',
      sensitive: isSecret,
      disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
      readonly: Boolean(el.readOnly),
      options: tag === 'select'
        ? Array.from(el.options || []).map((option) => ({
            value: option.value,
            text: clean(option.text).slice(0, 80),
          }))
        : null,
      rect: {
        x: Math.round(rect.left * 10) / 10,
        y: Math.round(rect.top * 10) / 10,
        width: Math.round(rect.width * 10) / 10,
        height: Math.round(rect.height * 10) / 10,
      },
    });
  }

  for (let i = 0; i < pendingAttrs.length; i++) {
    pendingAttrs[i][0].setAttribute('data-agent-id', pendingAttrs[i][1]);
  }
  window.__agentEls = map;
  window.__agentElRefMap = refByEl;
  window.__agentNextRef = nextSeq;
  if (!window.__agateDocToken) {
    window.__agateDocToken = Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
  }
  const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
  const selText = sel ? clean(sel.toString()).slice(0, 500) : '';
  const mainEl = document.querySelector('main, [role="main"], article') || document.body;
  const rawText = clean(mainEl ? mainEl.innerText : (document.body ? document.body.innerText : ''));
  const compactText = rawText.length <= 4200
    ? rawText
    : rawText.slice(0, 2000) + ' … ' + rawText.slice(-2000);

  return {
    url: location.href,
    title: document.title,
    docToken: window.__agateDocToken,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scroll: {
      x: Math.round(window.scrollX),
      y: Math.round(window.scrollY),
      height: Math.round(document.documentElement.scrollHeight),
    },
    pageFacts: {
      devicePixelRatio: window.devicePixelRatio || 1,
      origin: location.origin,
      readyState: document.readyState,
    },
    selection: selText ? { text: selText, url: location.href } : null,
    elements,
    text: compactText,
  };
})()
`;

const KEY_MAP = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
};

const MODIFIER_BITS = {
  alt: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  win: 4,
  shift: 8,
};

function parseCdpKeySpec(input) {
  const parts = String(input ?? "").split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let modifiers = 0;
  while (parts.length > 1) {
    const bit = MODIFIER_BITS[parts[0].toLowerCase()];
    if (!bit) break;
    modifiers |= bit;
    parts.shift();
  }
  const keyName = parts.join("+");
  const named = KEY_MAP[keyName];
  if (named) return { ...named, modifiers };
  if (/^[a-zA-Z0-9]$/.test(keyName)) {
    const upper = keyName.toUpperCase();
    const isDigit = /^[0-9]$/.test(keyName);
    return {
      key: keyName,
      code: isDigit ? `Digit${keyName}` : `Key${upper}`,
      vk: upper.charCodeAt(0),
      modifiers,
    };
  }
  return null;
}

const AX_INTERESTING_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "menuitem",
  "option",
  "tab",
  "switch",
  "heading",
  "RootWebArea",
]);

function summarizeAxNodes(nodes = [], maxNodes = 80) {
  const summary = [];
  for (const node of nodes) {
    if (node.ignored) continue;
    const role = node.role?.value ?? "";
    const name = node.name?.value ?? "";
    const value = node.value?.value;
    if (!AX_INTERESTING_ROLES.has(role) && !name) continue;
    summary.push({
      nodeId: node.nodeId,
      backendDOMNodeId: node.backendDOMNodeId ?? null,
      role,
      name: String(name).slice(0, 120),
      ...(value !== undefined ? { value: String(value).slice(0, 120) } : {}),
    });
    if (summary.length >= maxNodes) break;
  }
  return { totalNodes: nodes.length, nodes: summary };
}

function summarizeDomSnapshot(snapshot) {
  const docs = snapshot?.documents ?? [];
  const strings = snapshot?.strings ?? [];
  let nodeCount = 0;
  let layoutNodeCount = 0;
  for (const doc of docs) {
    nodeCount += doc.nodes?.nodeType?.length ?? 0;
    layoutNodeCount += doc.layout?.nodeIndex?.length ?? 0;
  }
  return {
    documentCount: docs.length,
    nodeCount,
    layoutNodeCount,
    stringTableSize: strings.length,
  };
}

/**
 * Shared Chrome DevTools Protocol driver used by all product adapters.
 * Exposes both real CDP Input.* primitives (Comet / Agate) and realistic
 * DOM-automation primitives (Aside content-script path), plus parallel
 * perception (DOM descriptors, DOMSnapshot, AXTree, Page.captureScreenshot,
 * and Page.startScreencast).
 */
export class CdpDriver {
  #boundSessions = new Set();
  #bindingListenerAdded = false;
  #overlayActive = false;
  #controlHandler = null;
  #overlayOptions = { variant: "universal", blockInput: false, label: null };
  #navigationHooked = false;
  #screencastOff = null;
  #oopifHooked = false;
  #oopifEnabled = false;
  #nextFrameNum = 1;
  #frameSessions = new Map(); // frameNum -> { frameNum, sessionId, targetId, url, origin, crashed }
  #frameBySession = new Map(); // sessionId -> frameNum
  #focusEmulated = false;
  #diagnosticsHooked = false;
  #consoleEntries = [];
  #networkEntries = new Map();
  #isolatedWorldBySession = new Map(); // sessionId -> executionContextId
  #backendNodeByRef = new Map(); // fullId (e.g. "e3" or "f1e2") -> { backendNodeId, sessionId, docToken }
  #docTokenBySession = new Map(); // sessionId -> docToken

  constructor({ cdp, sessionId = null, targetId = null }) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.targetId = targetId;
    this.agentTargets = new Set();
    this.aiTabsGroup = new Set();
    if (targetId) this.agentTargets.add(targetId);
  }

  static async connect(portOrWsUrl, options = {}) {
    const raw = String(portOrWsUrl);
    let wsUrl = raw;
    if (!raw.startsWith("ws://") && !raw.startsWith("wss://")) {
      const response = await fetch(`http://127.0.0.1:${raw}/json/version`);
      if (!response.ok) throw new Error(`DevTools HTTP error ${response.status}`);
      const version = await response.json();
      wsUrl = version.webSocketDebuggerUrl;
    }
    const cdp = await CdpConnection.connect(wsUrl, options);
    const driver = new CdpDriver({ cdp });
    // Ego-Lite safety: auto-dismiss unexpected JS alert/confirm/beforeunload dialogs so background runs never freeze!
    cdp.on("Page.javascriptDialogOpening", () => {
      void cdp.send("Page.handleJavaScriptDialog", { accept: true }, driver.sessionId ?? undefined).catch(() => {});
    });
    return driver;
  }

  #send(method, params = {}, sessionId = this.sessionId ?? undefined) {
    return this.cdp.send(method, params, sessionId);
  }

  async #eval(expression, sessionId = this.sessionId ?? undefined) {
    const result = await this.#send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      sessionId,
    );
    if (result?.exceptionDetails) {
      const detail =
        result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        "evaluation failed";
      throw new ToolError(`Page evaluation failed: ${detail}`, "page.eval");
    }
    return result?.result?.value;
  }

  /**
   * OpenBase-style out-of-process iframe (OOPIF) auto-attach:
   * attaches cross-site iframe targets with flat sessions, detaches non-iframe
   * targets (workers), and retires frame refs on navigation, detach, or crash.
   */
  async enableOopif() {
    this.#oopifEnabled = true;
    if (!this.#oopifHooked) {
      this.#oopifHooked = true;
      this.cdp.on("Target.attachedToTarget", (params) => {
        const info = params?.targetInfo;
        const sid = params?.sessionId;
        if (!sid || !info) return;
        if (info.type === "page") return;
        if (info.type !== "iframe") {
          // Only keep iframe targets; detach workers/service workers immediately.
          void this.cdp.send("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
          return;
        }
        if (this.#frameBySession.has(sid)) return;
        if (this.#frameSessions.size >= 64) {
          void this.cdp.send("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
          return;
        }
        let origin = "";
        try {
          origin = new URL(info.url || "").origin;
        } catch {
          origin = "";
        }
        const frameNum = this.#nextFrameNum++;
        const entry = { frameNum, sessionId: sid, targetId: info.targetId, url: info.url || "", origin, crashed: false };
        this.#frameSessions.set(frameNum, entry);
        this.#frameBySession.set(sid, frameNum);
        void this.cdp.send("Page.enable", {}, sid).catch(() => {});
        void this.cdp.send("Runtime.enable", {}, sid).catch(() => {});
        // Nested OOPIFs inside OOPIFs
        void this.cdp
          .send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid)
          .catch(() => {});
        // Retire frame refs when the frame navigates to a new document (after its initial commit)
        const retire = (navParams) => {
          const curNum = this.#frameBySession.get(sid);
          const cur = curNum !== undefined ? this.#frameSessions.get(curNum) : null;
          if (!cur) return;
          const nextUrl = navParams?.frame?.url || navParams?.url || cur.url;
          let nextOrigin = "";
          try {
            nextOrigin = new URL(nextUrl || "").origin;
          } catch {
            nextOrigin = "";
          }
          // Initial empty -> first URL commit keeps the frameNum; subsequent navigations retire refs.
          if (!cur.url || cur.url === "about:blank") {
            cur.url = nextUrl;
            cur.origin = nextOrigin;
            return;
          }
          this.#frameSessions.delete(curNum);
          this.#frameBySession.delete(sid);
          const nextNum = this.#nextFrameNum++;
          const refreshed = { ...cur, frameNum: nextNum, url: nextUrl, origin: nextOrigin, crashed: false };
          this.#frameSessions.set(nextNum, refreshed);
          this.#frameBySession.set(sid, nextNum);
        };
        this.cdp.on(`${sid}:Page.frameNavigated`, retire);
      });

      this.cdp.on("Target.targetInfoChanged", (params) => {
        const info = params?.targetInfo;
        if (!info || info.type !== "iframe") return;
        for (const entry of this.#frameSessions.values()) {
          if (entry.targetId === info.targetId && info.url) {
            entry.url = info.url;
            try {
              entry.origin = new URL(info.url).origin;
            } catch {
              entry.origin = "";
            }
          }
        }
      });

      this.cdp.on("Target.detachedFromTarget", (params) => {
        const sid = params?.sessionId;
        if (!sid) return;
        const frameNum = this.#frameBySession.get(sid);
        if (frameNum !== undefined) {
          this.#frameBySession.delete(sid);
          this.#frameSessions.delete(frameNum);
        }
      });

      this.cdp.on("Target.targetCrashed", (params) => {
        const tid = params?.targetId;
        if (!tid) return;
        for (const entry of this.#frameSessions.values()) {
          if (entry.targetId === tid) entry.crashed = true;
        }
      });
    }

    if (this.sessionId) {
      // OpenCode child-targets.ts pattern: filter auto-attach strictly to iframe targets
      // so Chromium never spawns wasted sessions for workers/extensions; fall back if unsupported.
      await this.#send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: "iframe", exclude: false }, { exclude: true }],
      }).catch(() =>
        this.#send("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        }).catch(() => {}),
      );
    }
    return { ok: true, frames: this.#frameSessions.size };
  }

  /** UI-Harness-style focus emulation so hidden/background tabs still process focus-gated scroll & UI updates. */
  async setFocusEmulation(enabled = true) {
    await this.#send("Emulation.setFocusEmulationEnabled", { enabled: Boolean(enabled) }).catch(() => {});
    this.#focusEmulated = Boolean(enabled);
    return { ok: true, enabled: this.#focusEmulated };
  }

  /** Ensure a real non-zero viewport even when a browser window is minimized or off-screen. */
  async setViewportOverride({ width = 1280, height = 900, deviceScaleFactor = 1, mobile = false } = {}) {
    await this.#send("Emulation.setDeviceMetricsOverride", {
      width: Math.max(320, Math.round(Number(width) || 1280)),
      height: Math.max(240, Math.round(Number(height) || 900)),
      deviceScaleFactor: Number(deviceScaleFactor) || 1,
      mobile: Boolean(mobile),
    });
    return { ok: true, width, height };
  }

  async clearViewportOverride() {
    await this.#send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    return { ok: true };
  }

  /** OpenCode diagnostics.ts parity: capture console errors/warnings, uncaught exceptions, and failed HTTP requests. */
  async enableDiagnostics() {
    if (!this.#diagnosticsHooked) {
      this.#diagnosticsHooked = true;
      const pushConsole = (entry) => {
        this.#consoleEntries.push({ ...entry, timestampMs: Date.now() });
        if (this.#consoleEntries.length > 200) this.#consoleEntries.shift();
      };
      this.cdp.on("Runtime.consoleAPICalled", (ev) => {
        const level = ev?.type === "error" || ev?.type === "assert" ? "error" : ev?.type === "warning" ? "warning" : ev?.type === "debug" ? "debug" : "info";
        const text = (ev?.args || [])
          .map((a) => (a.type === "string" ? String(a.value) : a.value !== undefined ? JSON.stringify(a.value) : a.description || a.type))
          .join(" ")
          .slice(0, 1000);
        pushConsole({ level, text, source: ev?.stackTrace?.callFrames?.[0]?.url || "" });
      });
      this.cdp.on("Runtime.exceptionThrown", (ev) => {
        const d = ev?.exceptionDetails;
        pushConsole({
          level: "error",
          text: String(d?.exception?.description || d?.text || "Uncaught exception").slice(0, 1000),
          source: d?.url || "",
        });
      });
      this.cdp.on("Log.entryAdded", (ev) => {
        const e = ev?.entry;
        if (!e) return;
        pushConsole({
          level: e.level === "verbose" ? "debug" : e.level || "info",
          text: String(e.text || "").slice(0, 1000),
          source: e.url || "",
        });
      });
      this.cdp.on("Network.requestWillBeSent", (ev) => {
        if (!ev?.requestId) return;
        this.#networkEntries.set(ev.requestId, {
          requestId: ev.requestId,
          url: String(ev.request?.url || "").slice(0, 400),
          method: ev.request?.method || "GET",
          status: null,
          failed: false,
          errorText: "",
        });
        while (this.#networkEntries.size > 200) {
          const oldest = this.#networkEntries.keys().next().value;
          if (!oldest) break;
          this.#networkEntries.delete(oldest);
        }
      });
      this.cdp.on("Network.responseReceived", (ev) => {
        const rec = ev?.requestId ? this.#networkEntries.get(ev.requestId) : null;
        if (rec && ev.response) {
          rec.status = Number(ev.response.status) || 0;
          if (rec.status >= 400) rec.failed = true;
        }
      });
      this.cdp.on("Network.loadingFailed", (ev) => {
        const rec = ev?.requestId ? this.#networkEntries.get(ev.requestId) : null;
        if (rec) {
          rec.failed = true;
          rec.errorText = String(ev.errorText || "loadingFailed");
        }
      });
    }
    if (this.sessionId) {
      await Promise.all([
        this.#send("Log.enable").catch(() => {}),
        this.#send("Network.enable").catch(() => {}),
      ]);
    }
    return { ok: true };
  }

  getDiagnostics({ level = null, failedOnly = false } = {}) {
    const consoleLogs = level
      ? this.#consoleEntries.filter((e) => e.level === level)
      : [...this.#consoleEntries];
    const allNet = [...this.#networkEntries.values()];
    const network = failedOnly ? allNet.filter((r) => r.failed || (r.status && r.status >= 400)) : allNet;
    return {
      console: consoleLogs,
      errors: this.#consoleEntries.filter((e) => e.level === "error"),
      network,
      failedRequests: allNet.filter((r) => r.failed || (r.status && r.status >= 400)),
    };
  }

  async attach(targetId) {
    const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    this.sessionId = sessionId;
    this.targetId = targetId;
    this.#frameSessions.clear();
    this.#frameBySession.clear();
    this.#isolatedWorldBySession.clear();
    this.#backendNodeByRef.clear();
    this.#docTokenBySession.clear();
    await Promise.all([
      this.#send("Page.enable"),
      this.#send("Runtime.enable"),
    ]);
    await this.enableOopif().catch(() => {});
    await this.enableDiagnostics().catch(() => {});
    return this;
  }

  async open(url, { agentOwned = true, group = true, waitUntil = "domcontentloaded", timeoutMs = 10000 } = {}) {
    if (url) {
      const deny = checkHardDenyBrowserUrl(url);
      if (deny) {
        const err = new ToolError(`PROTECTED_SURFACE: ${deny.reason}`, "page.open");
        err.code = "PROTECTED_SURFACE";
        err.forHuman = true;
        throw err;
      }
    }
    let targetId = null;
    // Reuse Chrome's initial blank page tab on first open to avoid spawning a second renderer process
    if (!this.targetId) {
      try {
        const { targetInfos } = await this.cdp.send("Target.getTargets");
        const blank = targetInfos.find((t) => t.type === "page" && (!t.url || t.url === "about:blank"));
        if (blank) targetId = blank.targetId;
      } catch {
        /* fall through to Target.createTarget */
      }
    }
    if (!targetId) {
      const created = await this.cdp.send("Target.createTarget", { url: "about:blank" });
      targetId = created.targetId;
    }
    if (agentOwned) {
      this.agentTargets.add(targetId);
      if (group) this.aiTabsGroup.add(targetId);
    }
    await this.attach(targetId);
    if (url) {
      const navEvent =
        waitUntil === "load"
          ? this.cdp.once(`${this.sessionId}:Page.loadEventFired`, timeoutMs).catch(() => null)
          : Promise.race([
              this.cdp.once(`${this.sessionId}:Page.domContentEventFired`, timeoutMs).catch(() => null),
              this.cdp.once(`${this.sessionId}:Page.loadEventFired`, timeoutMs).catch(() => null),
            ]);
      await this.#send("Page.navigate", { url });
      await navEvent;
      if (waitUntil === "load") {
        await this.waitForLoad(Math.min(3000, timeoutMs));
      }
    }
    return this;
  }

  /** Navigate the currently attached tab to a new URL (matches extension page.navigate). */
  async navigate(url, { waitUntil = "domcontentloaded", timeoutMs = 15000 } = {}) {
    if (url) {
      const deny = checkHardDenyBrowserUrl(url);
      if (deny) {
        const err = new ToolError(`PROTECTED_SURFACE: ${deny.reason}`, "page.navigate");
        err.code = "PROTECTED_SURFACE";
        err.forHuman = true;
        throw err;
      }
    }
    if (!this.sessionId) return this.open(url, { waitUntil, timeoutMs });
    this.#frameSessions.clear();
    this.#frameBySession.clear();
    this.#isolatedWorldBySession.clear();
    this.#backendNodeByRef.clear();
    this.#docTokenBySession.clear();
    const navEvent =
      waitUntil === "load"
        ? this.cdp.once(`${this.sessionId}:Page.loadEventFired`, timeoutMs).catch(() => null)
        : Promise.race([
            this.cdp.once(`${this.sessionId}:Page.domContentEventFired`, timeoutMs).catch(() => null),
            this.cdp.once(`${this.sessionId}:Page.loadEventFired`, timeoutMs).catch(() => null),
          ]);
    await this.#send("Page.navigate", { url });
    await navEvent;
    if (waitUntil === "load") {
      await this.waitForLoad(Math.min(3000, timeoutMs));
    }
    const cur = await this.evaluate("({ url: location.href, title: document.title })").catch(() => ({ url, title: "" }));
    return { ok: true, navigated: true, url: cur?.url || url, title: cur?.title || "" };
  }

  /** Search the full page text for matching snippets (matches extension page.find). */
  async findText(query, { maxMatches = 8 } = {}) {
    const q = String(query ?? "").trim();
    if (!q) return { ok: false, error: "query is required" };
    return this.evaluate(`(() => {
      const needle = ${JSON.stringify(q.toLowerCase())};
      const text = String(document.body?.innerText || "");
      const lower = text.toLowerCase();
      const matches = [];
      let pos = 0;
      while (matches.length < ${Math.max(1, Math.min(20, Number(maxMatches) || 8))}) {
        const idx = lower.indexOf(needle, pos);
        if (idx < 0) break;
        const start = Math.max(0, idx - 120);
        const end = Math.min(text.length, idx + needle.length + 180);
        matches.push(text.slice(start, end).replace(/\\s+/g, " ").trim());
        pos = idx + needle.length;
      }
      return { ok: true, query: ${JSON.stringify(q)}, count: matches.length, matches };
    })()`);
  }

  /** Wait for text/selector to appear or disappear (OpenCode wait parity: textGone + hidden). */
  async waitFor({ text = null, textGone = null, selector = null, hidden = false, timeoutMs = 8000 } = {}) {
    const deadline = Date.now() + Math.max(200, Math.min(30000, Number(timeoutMs) || 8000));
    const startedAt = Date.now();
    while (Date.now() < deadline) {
      const ok = await this.evaluate(`(() => {
        const bodyText = String(document.body?.innerText || "");
        const checkVisible = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.display !== "none" && st.visibility !== "hidden";
        };
        if (${JSON.stringify(text)} && !bodyText.includes(${JSON.stringify(text || "")})) return false;
        if (${JSON.stringify(textGone)} && bodyText.includes(${JSON.stringify(textGone || "")})) return false;
        if (${JSON.stringify(selector)}) {
          const vis = checkVisible(${JSON.stringify(selector || "")});
          if (${Boolean(hidden)} ? vis : !vis) return false;
        }
        return true;
      })()`).catch(() => false);
      if (ok) return { ok: true, matched: true, waitedMs: Date.now() - startedAt };
      await new Promise((r) => setTimeout(r, 120));
    }
    return { ok: false, matched: false, waitedMs: Date.now() - startedAt, error: "wait timeout" };
  }

  ownsTarget(targetId = this.targetId) {
    return this.agentTargets.has(targetId);
  }

  ensureTabInAiTabsGroup(targetId = this.targetId) {
    if (!targetId) throw new ToolError("No targetId to add to Agent Tabs", "tabs.group");
    this.agentTargets.add(targetId);
    this.aiTabsGroup.add(targetId);
    return { ok: true, groupName: "Agent Tabs", targetId, count: this.aiTabsGroup.size };
  }

  async clearAiTabsGroup(keepTargetIds = []) {
    const keep = new Set(keepTargetIds);
    let closedCount = 0;
    for (const targetId of [...this.aiTabsGroup]) {
      if (keep.has(targetId)) continue;
      await this.closeTab(targetId).catch(() => {});
      closedCount += 1;
    }
    return { ok: true, closedCount };
  }

  async listTabs() {
    const { targetInfos } = await this.cdp.send("Target.getTargets");
    return targetInfos
      .filter((target) => target.type === "page")
      .map((target) => ({
        targetId: target.targetId,
        title: target.title,
        url: target.url,
        attached: target.attached,
        agentOwned: this.agentTargets.has(target.targetId),
        inAgentGroup: this.aiTabsGroup.has(target.targetId),
      }));
  }

  async closeTab(targetId) {
    await this.cdp.send("Target.closeTarget", { targetId });
    this.agentTargets.delete(targetId);
    this.aiTabsGroup.delete(targetId);
    if (targetId === this.targetId) {
      this.targetId = null;
      this.sessionId = null;
    }
    return { ok: true, closed: targetId };
  }

  async activateTab(targetId) {
    await this.attach(targetId);
    await this.waitForLoad();
    if (this.#overlayActive) {
      await this.installOverlay(this.#controlHandler, this.#overlayOptions).catch(() => {});
    }
    return { ok: true, targetId, url: await this.#eval("location.href"), navigated: true };
  }

  /** Event-driven page load wait (no sleep-polling). */
  async waitForLoad(timeoutMs = 15000) {
    const waitPromise = this.cdp
      .once(`${this.sessionId}:Page.loadEventFired`, timeoutMs)
      .then(() => true)
      .catch(() => false);

    try {
      const state = await this.#eval("document.readyState");
      if (state === "complete") return true;
    } catch {
      /* navigation swap in progress */
    }
    return waitPromise;
  }

  /* ---------------------------------------------------------------- */
  /* Perception primitives (all parallelizable via Promise.all)       */
  /* ---------------------------------------------------------------- */

  async evaluate(expression) {
    return this.#eval(expression);
  }

  async collectDomDescriptors() {
    return this.#eval(OBSERVE_EXPRESSION);
  }

  async captureDomSnapshot() {
    await this.#send("DOMSnapshot.enable").catch(() => {});
    const snapshot = await this.#send("DOMSnapshot.captureSnapshot", {
      computedStyles: ["display", "visibility", "opacity", "pointer-events"],
      includeDOMRects: true,
    });
    return {
      ok: true,
      summary: summarizeDomSnapshot(snapshot),
    };
  }

  async captureAxTree({ depth = 6, maxNodes = 80 } = {}) {
    await this.#send("Accessibility.enable").catch(() => {});
    const result = await this.#send("Accessibility.getFullAXTree", { depth });
    return summarizeAxNodes(result?.nodes ?? [], maxNodes);
  }

  async waitForDomChange({ timeoutMs = 8000, settleMs = 450 } = {}) {
    const start = performance.now();
    const res = await this.#eval(`new Promise((resolve) => {
      const root = document.querySelector('main, [role="main"], article') || document.body || document.documentElement;
      const beforeLen = (root?.innerText || '').length;
      let changed = false;
      let settleTimer = null;
      const done = (reason) => {
        obs.disconnect();
        clearTimeout(hardTimer);
        clearTimeout(settleTimer);
        resolve({ changed, reason, textLength: (root?.innerText || '').length });
      };
      const obs = new MutationObserver(() => {
        const nowLen = (root?.innerText || '').length;
        if (nowLen !== beforeLen) changed = true;
        if (changed) {
          clearTimeout(settleTimer);
          settleTimer = setTimeout(() => done('settled'), ${Math.max(100, Number(settleMs) || 450)});
        }
      });
      obs.observe(root, { childList: true, subtree: true, characterData: true });
      const hardTimer = setTimeout(() => done(changed ? 'timeout-after-change' : 'timeout'), ${Math.max(500, Number(timeoutMs) || 8000)});
    })`);
    return { ok: true, ...(res || {}), elapsedMs: Math.round(performance.now() - start) };
  }

  async screenshot({
    format = "jpeg",
    quality = 75,
    fromSurface = true,
    optimizeForSpeed = true,
  } = {}) {
    const params = { format, fromSurface, optimizeForSpeed, captureBeyondViewport: false };
    if (format === "jpeg") params.quality = quality;
    const { data } = await this.#send("Page.captureScreenshot", params);
    return {
      ok: true,
      format,
      mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
      data,
      bytes: Math.floor((data.length * 3) / 4),
    };
  }

  async startScreencast(
    onFrame,
    { format = "jpeg", quality = 60, maxWidth = 960, maxHeight = 600, everyNthFrame = 2 } = {},
  ) {
    await this.stopScreencast();
    this.#screencastOff = this.cdp.on(`${this.sessionId}:Page.screencastFrame`, (params) => {
      void this.#send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
      onFrame?.({
        data: params.data,
        metadata: params.metadata,
        format,
      });
    });
    await this.#send("Page.startScreencast", {
      format,
      quality,
      maxWidth,
      maxHeight,
      everyNthFrame,
    });
    return { ok: true, streaming: true };
  }

  async stopScreencast() {
    if (this.#screencastOff) {
      this.#screencastOff();
      this.#screencastOff = null;
    }
    if (this.sessionId && !this.cdp.closed) {
      await this.#send("Page.stopScreencast").catch(() => {});
    }
    return { ok: true, streaming: false };
  }

  async setInterceptFileChooser(enabled = true) {
    await this.#send("Page.setInterceptFileChooserDialog", { enabled: Boolean(enabled) });
    return { ok: true, enabled: Boolean(enabled) };
  }

  /** Event-driven download waiter (counterpart to Aside.waitForDownload). */
  async waitForDownload({ timeoutMs = 15000, expectedFilename } = {}) {
    const started = new Map();
    const offWill = this.cdp.on("Browser.downloadWillBegin", (params) => {
      if (params?.guid) started.set(params.guid, params.suggestedFilename ?? "");
    });
    try {
      const { params } = await this.cdp.once(
        "Browser.downloadProgress",
        (event) => {
          if (event?.state !== "completed" && event?.state !== "canceled") return false;
          if (!expectedFilename) return true;
          const name = started.get(event.guid) ?? "";
          return name.includes(expectedFilename);
        },
        timeoutMs,
      );
      if (params.state === "canceled") {
        throw new ToolError("Download was canceled", "browser.waitForDownload");
      }
      return {
        ok: true,
        guid: params.guid,
        filename: started.get(params.guid) ?? null,
        receivedBytes: params.receivedBytes ?? 0,
      };
    } finally {
      offWill();
    }
  }

  async #findIframeOffset(frameUrl) {
    if (!frameUrl) return { x: 0, y: 0, found: false };
    try {
      const box = await this.#eval(`(() => {
        const want = ${JSON.stringify(String(frameUrl))};
        let wantOrigin = '';
        try { wantOrigin = new URL(want).origin; } catch {}
        const iframes = Array.from(document.querySelectorAll('iframe, frame'));
        let fallback = null;
        for (const f of iframes) {
          const r = f.getBoundingClientRect();
          if (r.width < 10 || r.height < 10) continue;
          const src = f.src || '';
          if (src === want) return { x: r.left, y: r.top, width: r.width, height: r.height, found: true };
          if (!fallback && wantOrigin && src.startsWith(wantOrigin)) {
            fallback = { x: r.left, y: r.top, width: r.width, height: r.height, found: true };
          }
        }
        return fallback || { x: 0, y: 0, found: false };
      })()`);
      return box || { x: 0, y: 0, found: false };
    } catch {
      return { x: 0, y: 0, found: false };
    }
  }

  async collectCrossOriginFrames({ maxFrames = 10 } = {}) {
    if (!this.#frameSessions.size) return { frames: [], elements: [], textParts: [] };
    const CAPTCHA_FRAME_RE = /challenges\.cloudflare\.com|recaptcha|hcaptcha|arkoselabs|funcaptcha|captcha-delivery\.com|awswaf/i;
    const frames = [];
    const elements = [];
    const textParts = [];
    for (const entry of this.#frameSessions.values()) {
      if (frames.length >= maxFrames) break;
      if (entry.crashed || !entry.sessionId) continue;
      if (entry.url && CAPTCHA_FRAME_RE.test(entry.url)) continue;
      try {
        const sub = await this.#eval(OBSERVE_EXPRESSION, entry.sessionId);
        if (!sub) continue;
        const liveUrl = String(sub.url || entry.url || "");
        if (!liveUrl || liveUrl === "about:blank" || CAPTCHA_FRAME_RE.test(liveUrl)) continue;
        entry.url = liveUrl;
        try {
          entry.origin = new URL(liveUrl).origin;
        } catch {
          entry.origin = entry.origin || "";
        }
        const offset = await this.#findIframeOffset(liveUrl);
        const frameEls = Array.isArray(sub.elements) ? sub.elements : [];
        const frameText = String(sub.text || "").trim();
        if (!frameEls.length && frameText.length < 20) continue;
        frames.push({
          frameId: entry.frameNum,
          url: entry.url,
          origin: entry.origin || "",
          elementCount: frameEls.length,
        });
        for (const el of frameEls.slice(0, 30)) {
          const prefixedId = `f${entry.frameNum}${el.id}`;
          elements.push({
            ...el,
            id: prefixedId,
            ref: `@${prefixedId}`,
            frameId: entry.frameNum,
            frameOrigin: entry.origin || entry.url,
            rect: el.rect
              ? {
                  ...el.rect,
                  x: Math.round((el.rect.x || 0) + (offset.x || 0)),
                  y: Math.round((el.rect.y || 0) + (offset.y || 0)),
                }
              : el.rect,
          });
        }
        if (frameText) {
          textParts.push(`[Embedded frame f${entry.frameNum} (${entry.origin || entry.url})]\n${frameText.slice(0, 1200)}`);
        }
      } catch {
        /* frame may have detached or navigated mid-observe */
      }
    }
    return { frames, elements, textParts };
  }

  async observe({
    includeAx = false,
    includeDomSnapshot = false,
    includeScreenshot = false,
    includeOopif = true,
    screenshotOptions,
  } = {}) {
    const [dom, oopif, axSummary, domSnapshot, shot] = await Promise.all([
      this.collectDomDescriptors(),
      includeOopif ? this.collectCrossOriginFrames().catch(() => null) : Promise.resolve(null),
      includeAx ? this.captureAxTree().catch(() => null) : Promise.resolve(null),
      includeDomSnapshot ? this.captureDomSnapshot().catch(() => null) : Promise.resolve(null),
      includeScreenshot ? this.screenshot(screenshotOptions).catch(() => null) : Promise.resolve(null),
    ]);

    const mergedElements = [
      ...(dom?.elements ?? []),
      ...(oopif?.elements ?? []),
    ];
    const mergedText = [
      dom?.text || "",
      ...(oopif?.textParts ?? []),
    ]
      .filter(Boolean)
      .join("\n\n");

    if (dom?.docToken) {
      const prevTok = this.#docTokenBySession.get(this.sessionId);
      if (prevTok && prevTok !== dom.docToken) {
        this.#isolatedWorldBySession.delete(this.sessionId);
        this.#backendNodeByRef.clear();
      }
      this.#docTokenBySession.set(this.sessionId, dom.docToken);
    }

    return {
      ...dom,
      elements: mergedElements,
      text: mergedText,
      ...(oopif?.frames?.length ? { frames: oopif.frames } : {}),
      ...(axSummary ? { axSummary } : {}),
      ...(domSnapshot ? { domSnapshot: domSnapshot.summary } : {}),
      ...(shot ? { screenshot: shot } : {}),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Isolated-world CDP backendNodeId pinning (DOM-mutation resilient) */
  /* ---------------------------------------------------------------- */

  async #ensureIsolatedWorld(sessionId = this.sessionId) {
    const cached = this.#isolatedWorldBySession.get(sessionId);
    if (cached) return cached;
    const tree = await this.#send("Page.getFrameTree", {}, sessionId);
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) throw new ToolError("Could not determine CDP frameId for isolated world", "page.element");
    const { executionContextId } = await this.#send(
      "Page.createIsolatedWorld",
      { frameId, worldName: "agate_refs" },
      sessionId,
    );
    this.#isolatedWorldBySession.set(sessionId, executionContextId);
    return executionContextId;
  }

  /**
   * Pin a snapshot ref (`@eN` / `@fNeM`) to its real Chrome CDP `backendNodeId`
   * so it remains targetable via isolated-world `DOM.resolveNode` even if page scripts
   * wipe `window.__agentEls` or insert siblings before the target.
   */
  async pinRefBackendNode(elementId) {
    const parsed = parseFrameRef(elementId);
    let targetSessionId = this.sessionId;
    if (parsed.frameId !== null) {
      const frame = this.#frameSessions.get(parsed.frameId);
      if (!frame || frame.crashed) return null;
      targetSessionId = frame.sessionId;
    }
    const existing = this.#backendNodeByRef.get(parsed.fullId);
    const curDoc = this.#docTokenBySession.get(targetSessionId) || null;
    if (existing && existing.sessionId === targetSessionId && (!curDoc || existing.docToken === curDoc)) {
      return existing.backendNodeId;
    }
    const evalRes = await this.#send(
      "Runtime.evaluate",
      {
        expression: `window.__agentEls && window.__agentEls.get(${JSON.stringify(parsed.localId)})`,
        returnByValue: false,
      },
      targetSessionId,
    );
    const objectId = evalRes?.result?.objectId;
    if (!objectId) return null;
    try {
      const desc = await this.#send("DOM.describeNode", { objectId }, targetSessionId);
      const backendNodeId = desc?.node?.backendNodeId;
      if (typeof backendNodeId === "number" && backendNodeId > 0) {
        this.#backendNodeByRef.set(parsed.fullId, { backendNodeId, sessionId: targetSessionId, docToken: curDoc });
        return backendNodeId;
      }
      return null;
    } finally {
      await this.#send("Runtime.releaseObject", { objectId }, targetSessionId).catch(() => {});
    }
  }

  /**
   * Resolve and inspect a DOM node strictly by its CDP `backendNodeId` inside an
   * isolated CDP execution world (invisible to page scripts, pierces open Shadow DOM).
   */
  async resolveByBackendNodeId(backendNodeId, { sessionId = this.sessionId, focus = false, expectedDocToken = null } = {}) {
    if (typeof backendNodeId !== "number" || backendNodeId <= 0) return { ok: false };
    let executionContextId;
    try {
      executionContextId = await this.#ensureIsolatedWorld(sessionId);
    } catch {
      return { ok: false };
    }
    let resolved;
    try {
      resolved = await this.#send("DOM.resolveNode", { backendNodeId, executionContextId }, sessionId);
    } catch {
      // Execution context may have been recreated on navigation; retry once.
      this.#isolatedWorldBySession.delete(sessionId);
      try {
        executionContextId = await this.#ensureIsolatedWorld(sessionId);
        resolved = await this.#send("DOM.resolveNode", { backendNodeId, executionContextId }, sessionId);
      } catch {
        return { ok: false };
      }
    }
    const objectId = resolved?.object?.objectId;
    if (!objectId) return { ok: false };
    try {
      const res = await this.#send(
        "Runtime.callFunctionOn",
        {
          objectId,
          returnByValue: true,
          arguments: [{ value: Boolean(focus) }, { value: expectedDocToken || "" }],
          functionDeclaration: `function(shouldFocus, expectedTok) {
            if (!this || !this.isConnected) return { ok: false, reason: 'detached' };
            if (expectedTok && window.__agateDocToken && window.__agateDocToken !== expectedTok) {
              return { ok: false, reason: 'doc_navigated' };
            }
            this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            if (shouldFocus && typeof this.focus === 'function') this.focus({ preventScroll: true });
            const r = this.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const root = typeof this.getRootNode === 'function' ? this.getRootNode() : document;
            const hit = (root && typeof root.elementFromPoint === 'function')
              ? root.elementFromPoint(cx, cy)
              : (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(cx, cy) : null);
            const intercepted = Boolean(hit && hit !== this && !this.contains(hit) && !hit.contains(this) && !hit.closest?.('#__agent_overlay_host'));
            const anchor = this.closest ? this.closest('a[href]') : null;
            const opensNewTab = Boolean(anchor && (anchor.target === '_blank' || anchor.getAttribute('target') === '_blank'));
            return {
              ok: true,
              x: cx,
              y: cy,
              width: r.width,
              height: r.height,
              tag: String(this.tagName || '').toLowerCase(),
              opensNewTab,
              intercepted,
              interceptedBy: intercepted ? (String(hit.tagName || '').toLowerCase() + (hit.id ? '#' + hit.id : '')) : null,
              hasValue: 'value' in this ? String(this.value ?? '').length > 0 : Boolean(this.isContentEditable && (this.textContent || '').length > 0),
              resolvedViaBackendNodeId: true,
            };
          }`,
        },
        sessionId,
      );
      return res?.result?.value || { ok: false };
    } finally {
      await this.#send("Runtime.releaseObject", { objectId }, sessionId).catch(() => {});
    }
  }

  /* ---------------------------------------------------------------- */
  /* Element resolution + CDP Input.* (Comet / Agate path)           */
  /* ---------------------------------------------------------------- */

  async resolveElement(elementId, { focus = false } = {}) {
    const parsed = parseFrameRef(elementId);
    let targetSessionId = this.sessionId;
    let frameOffset = { x: 0, y: 0 };
    if (parsed.frameId !== null) {
      const frame = this.#frameSessions.get(parsed.frameId);
      if (!frame) {
        const err = new ToolError(
          `STALE_REF: Cross-origin frame f${parsed.frameId} navigated or closed — take a fresh snapshot`,
          "page.element",
        );
        err.code = "STALE_REF";
        throw err;
      }
      if (frame.crashed) {
        const err = new ToolError(
          `FRAME_CRASHED: Cross-origin frame f${parsed.frameId} crashed — reload or take a fresh snapshot`,
          "page.element",
        );
        err.code = "FRAME_CRASHED";
        throw err;
      }
      targetSessionId = frame.sessionId;
      frameOffset = await this.#findIframeOffset(frame.url);
    }

    const localId = parsed.localId;
    const expectedDocToken = this.#docTokenBySession.get(targetSessionId) || "";
    let info = await this.#eval(`(() => {
      if (${JSON.stringify(expectedDocToken)} && window.__agateDocToken && window.__agateDocToken !== ${JSON.stringify(expectedDocToken)}) {
        return { ok: false, reason: 'doc_navigated' };
      }
      let el = window.__agentEls && window.__agentEls.get(${JSON.stringify(localId)});
      let recoveredByAttr = false;
      if (!el || !el.isConnected) {
        // Automatic zero-setup recovery if page scripts cleared window.__agentEls:
        // search document + open Shadow DOM roots for the exact data-agent-id stamped at observe().
        const sel = '[data-agent-id="' + ${JSON.stringify(localId)} + '"]';
        const findDeep = (root) => {
          if (!root) return null;
          let hit = null;
          try { hit = root.querySelector(sel); } catch {}
          if (hit) return hit;
          let all = [];
          try { all = root.querySelectorAll('*'); } catch {}
          for (let i = 0; i < all.length; i++) {
            if (all[i].id === '__agent_overlay_host') continue;
            if (all[i].shadowRoot) {
              const sub = findDeep(all[i].shadowRoot);
              if (sub) return sub;
            }
          }
          return null;
        };
        el = findDeep(document);
        if (el && el.isConnected) {
          recoveredByAttr = true;
          if (window.__agentEls instanceof Map) window.__agentEls.set(${JSON.stringify(localId)}, el);
        }
      }
      if (!el || !el.isConnected) return { ok: false };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      if (${focus ? "true" : "false"} && typeof el.focus === 'function') {
        el.focus({ preventScroll: true });
      }
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (typeof window.__agentMoveCursor === 'function') window.__agentMoveCursor(cx, cy, true);
      const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
      const hit = (root && typeof root.elementFromPoint === 'function')
        ? root.elementFromPoint(cx, cy)
        : (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(cx, cy) : null);
      const intercepted = Boolean(hit && hit !== el && !el.contains(hit) && !hit.contains(el) && !hit.closest?.('#__agent_overlay_host'));
      const anchor = el.closest ? el.closest('a[href]') : null;
      const opensNewTab = Boolean(anchor && (anchor.target === '_blank' || anchor.getAttribute('target') === '_blank'));
      return {
        ok: true,
        x: cx,
        y: cy,
        width: r.width,
        height: r.height,
        tag: el.tagName.toLowerCase(),
        opensNewTab,
        intercepted,
        interceptedBy: intercepted ? (hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '')) : null,
        hasValue: 'value' in el ? String(el.value ?? '').length > 0 : Boolean(el.isContentEditable && (el.textContent || '').length > 0),
        ...(recoveredByAttr ? { recoveredByAttr: true } : {}),
      };
    })()`, targetSessionId);

    // Fallback: if page scripts wiped window.__agentEls, recover the exact DOM node via
    // pinned CDP backendNodeId inside an isolated CDP world (immune to page tampering & sibling inserts).
    if (!info?.ok && info?.reason !== "doc_navigated") {
      const pinned = this.#backendNodeByRef.get(parsed.fullId);
      if (pinned && pinned.sessionId === targetSessionId) {
        const byNode = await this.resolveByBackendNodeId(pinned.backendNodeId, {
          sessionId: targetSessionId,
          focus,
          expectedDocToken: pinned.docToken || expectedDocToken,
        });
        if (byNode?.ok) info = byNode;
      }
    }

    if (!info?.ok) {
      const err = new ToolError(
        `STALE_REF: Element ${elementId} is no longer on the page — take a fresh snapshot`,
        "page.element",
      );
      err.code = "STALE_REF";
      throw err;
    }
    return {
      ...info,
      x: info.x + (frameOffset.x || 0),
      y: info.y + (frameOffset.y || 0),
      frameSessionId: parsed.frameId !== null ? targetSessionId : null,
      localId,
    };
  }

  async setAllowInput(value) {
    if (!this.#overlayOptions.blockInput) return;
    try {
      await this.#eval(`window.__agentAllowInput = ${value ? "true" : "false"};`);
    } catch {
      /* page may have navigated */
    }
  }

  async clickPoint(x, y, { button = "left", clickCount = 1 } = {}) {
    await this.setAllowInput(true);
    try {
      // CDP messages on one WebSocket are processed strictly in FIFO order;
      // pipelining avoids 2 unnecessary round-trip stalls per click.
      await Promise.all([
        this.#send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x,
          y,
          button: "none",
          clickCount: 0,
        }),
        this.#send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button,
          buttons: button === "right" ? 2 : 1,
          clickCount,
        }),
        this.#send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button,
          buttons: 0,
          clickCount,
        }),
      ]);
    } finally {
      await this.setAllowInput(false);
    }
    return { ok: true, x: Math.round(x), y: Math.round(y), button };
  }

  async hover(target) {
    let x, y;
    if (typeof target === "string") {
      const info = await this.resolveElement(target);
      x = info.x;
      y = info.y;
    } else {
      x = Number(target.x);
      y = Number(target.y);
    }
    await this.setAllowInput(true);
    try {
      await this.#send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        button: "none",
        clickCount: 0,
      });
    } finally {
      await this.setAllowInput(false);
    }
    return { ok: true, x: Math.round(x), y: Math.round(y), mode: "cdp" };
  }

  async dragPath(points) {
    if (!Array.isArray(points) || points.length < 2) {
      throw new ToolError("dragPath requires at least 2 {x, y} points", "page.drag");
    }
    const start = points[0];
    const end = points[points.length - 1];
    await this.setAllowInput(true);
    try {
      await this.#send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: Number(start.x),
        y: Number(start.y),
        button: "none",
        clickCount: 0,
      });
      await this.#send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: Number(start.x),
        y: Number(start.y),
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      // Smoothly interpolate 2-point / long drag segments so HTML5 drag-and-drop, dnd-kit Kanban
      // boards, and custom pointer-event sliders reliably cross drag-activation thresholds.
      const expanded = [];
      for (let i = 1; i < points.length; i++) {
        const p0 = points[i - 1];
        const p1 = points[i];
        const dist = Math.hypot(Number(p1.x) - Number(p0.x), Number(p1.y) - Number(p0.y));
        const steps = points.length <= 3 && dist > 24 ? Math.min(9, Math.max(5, Math.round(dist / 50))) : 1;
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          expanded.push({
            x: Number(p0.x) + (Number(p1.x) - Number(p0.x)) * t,
            y: Number(p0.y) + (Number(p1.y) - Number(p0.y)) * t,
          });
        }
      }
      for (const pt of expanded) {
        await this.#send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: pt.x,
          y: pt.y,
          button: "left",
          buttons: 1,
          clickCount: 0,
        });
        if (expanded.length > 2) await new Promise((r) => setTimeout(r, 2));
      }
      await this.#send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: Number(end.x),
        y: Number(end.y),
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
    } finally {
      await this.setAllowInput(false);
    }
    return { ok: true, points: points.length, from: start, to: end, mode: "cdp" };
  }

  async click(elementId) {
    const normalized = normalizeRef(elementId);
    const info = await this.resolveElement(normalized);
    const evalSid = info.frameSessionId || this.sessionId;
    const localId = info.localId || normalized;
    if (info.width <= 0 || info.height <= 0) {
      await this.#eval(`window.__agentEls.get(${JSON.stringify(localId)})?.click()`, evalSid);
      return { ok: true, clicked: elementId, mode: "dom" };
    }

    let beforeTargets = null;
    if (info.opensNewTab) {
      try {
        const { targetInfos } = await this.cdp.send("Target.getTargets");
        beforeTargets = new Set(targetInfos.filter((t) => t.type === "page").map((t) => t.targetId));
      } catch {
        beforeTargets = null;
      }
    }

    const pointResult = await this.clickPoint(info.x, info.y);

    let openedTabId = null;
    if (beforeTargets) {
      const findFreshTab = async (waitMs) => {
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          const { targetInfos } = await this.cdp.send("Target.getTargets").catch(() => ({ targetInfos: [] }));
          const fresh = targetInfos.find((t) => t.type === "page" && !beforeTargets.has(t.targetId));
          if (fresh) return fresh.targetId;
          await new Promise((r) => setTimeout(r, 50));
        }
        return null;
      };

      openedTabId = await findFreshTab(550);
      // If first CDP click hit a sticky/hydrating target="_blank" link without spawning a tab,
      // automatically perform a DOM click fallback right inside this call (zero wasted retries!)
      if (!openedTabId) {
        await this.#eval(`(() => {
          const el = window.__agentEls && window.__agentEls.get(${JSON.stringify(normalized)});
          if (el && el.isConnected) el.click();
        })()`).catch(() => {});
        openedTabId = await findFreshTab(950);
      }

      if (openedTabId) {
        this.agentTargets.add(openedTabId);
        this.aiTabsGroup.add(openedTabId);
        await this.attach(openedTabId);
        await Promise.race([
          this.cdp.once(`${this.sessionId}:Page.domContentEventFired`, 6000).catch(() => null),
          this.cdp.once(`${this.sessionId}:Page.loadEventFired`, 6000).catch(() => null),
          new Promise((r) => setTimeout(r, 1200)),
        ]);
        // Carry active overlay (border + pill + ghost cursor) seamlessly into the new tab!
        if (this.#overlayActive) {
          await this.installOverlay(this.#controlHandler, this.#overlayOptions).catch(() => {});
        }
      }
    }

    const suspectedNoop = Boolean(info.intercepted || (info.opensNewTab && !openedTabId));
    return {
      ...pointResult,
      clicked: elementId,
      mode: "cdp",
      verdict: suspectedNoop ? "suspected_noop" : "confirmed",
      ...(openedTabId ? { openedTabId, navigated: true } : {}),
      ...(info.intercepted ? { interceptedBy: info.interceptedBy } : {}),
    };
  }

  async type(elementId, text, { clear = true, submit = false } = {}) {
    const normalized = normalizeRef(elementId);
    const info = await this.resolveElement(normalized, { focus: true });
    const modifier = process.platform === "darwin" ? 4 : 2;
    await this.setAllowInput(true);
    try {
      const cmds = [
        this.#send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: info.x,
          y: info.y,
          button: "left",
          buttons: 1,
          clickCount: 1,
        }),
        this.#send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: info.x,
          y: info.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
        }),
      ];
      if (clear && info.hasValue) {
        cmds.push(
          this.#send("Input.dispatchKeyEvent", {
            type: "rawKeyDown",
            modifiers: modifier,
            key: "a",
            code: "KeyA",
            windowsVirtualKeyCode: 65,
          }),
          this.#send("Input.dispatchKeyEvent", {
            type: "keyUp",
            modifiers: modifier,
            key: "a",
            code: "KeyA",
            windowsVirtualKeyCode: 65,
          }),
        );
      }
      cmds.push(this.#send("Input.insertText", { text }));
      await Promise.all(cmds);

      if (submit) {
        // Wait 2 animation frames (~32ms) so React/ProseMirror/Lexical commits text & enables Send
        await this.#eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))").catch(() => {});
        await Promise.all([
          this.#send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "Enter",
            code: "Enter",
            windowsVirtualKeyCode: 13,
            nativeVirtualKeyCode: 13,
            text: "\r",
          }),
          this.#send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "Enter",
            code: "Enter",
            windowsVirtualKeyCode: 13,
            nativeVirtualKeyCode: 13,
          }),
        ]);

        // Verify submit landed; if React/ProseMirror ignored Enter, click the enabled Send/Submit button
        await new Promise((r) => setTimeout(r, 110));
        await this.#eval(`(() => {
          const el = window.__agentEls && window.__agentEls.get(${JSON.stringify(info.localId || normalized)});
          if (!el || !el.isConnected) return true;
          const got = ('value' in el ? String(el.value ?? '') : String(el.textContent ?? '')).trim();
          const want = ${JSON.stringify(String(text).trim())};
          if (!want || !got.includes(want)) return true;
          const scope = el.closest('form') || el.parentElement?.parentElement?.parentElement || document;
          const sendBtn = scope.querySelector(
            'button[data-testid*="send" i]:not([disabled]), button[aria-label*="send" i]:not([disabled]), button[type="submit"]:not([disabled])'
          );
          if (sendBtn && sendBtn.getAttribute('aria-disabled') !== 'true') {
            sendBtn.click();
            return true;
          }
          return false;
        })()`, info.frameSessionId || this.sessionId).catch(() => {});
      }
    } finally {
      await this.setAllowInput(false);
    }

    // Zero-hallucination post-type readback check (<0.5ms): confirm the typed text landed;
    // if an exotic input swallowed insertText, repair via native value setter and re-verify.
    let verdict = "confirmed";
    if (!submit && text.length > 0) {
      try {
        const check = await this.#eval(`(() => {
          const el = window.__agentEls && window.__agentEls.get(${JSON.stringify(info.localId || normalized)});
          if (!el || !el.isConnected) return { ok: true };
          const want = ${JSON.stringify(String(text))};
          const got = 'value' in el ? String(el.value ?? '') : String(el.textContent ?? '');
          if (got.includes(want)) return { ok: true };
          if (!el.isContentEditable && 'value' in el) {
            const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const desc = Object.getOwnPropertyDescriptor(proto, 'value');
            if (desc && desc.set) desc.set.call(el, want);
            else el.value = want;
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: want }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: String(el.value ?? '').includes(want), repaired: true };
          }
          return { ok: false, actualLength: got.length };
        })()`, info.frameSessionId || this.sessionId);
        if (check && check.ok === false) verdict = "suspected_noop";
      } catch {
        /* page may have navigated */
      }
    }

    return { ok: true, typed: text.length, elementId, mode: "cdp", verdict };
  }

  async press(key) {
    const spec = parseCdpKeySpec(key);
    if (!spec) throw new ToolError(`Unsupported key "${key}"`, "page.press");

    await this.setAllowInput(true);
    try {
      await Promise.all([
        this.#send("Input.dispatchKeyEvent", {
          type: spec.text && !spec.modifiers ? "keyDown" : "rawKeyDown",
          modifiers: spec.modifiers ?? 0,
          key: spec.key,
          code: spec.code,
          windowsVirtualKeyCode: spec.vk,
          nativeVirtualKeyCode: spec.vk,
          ...(spec.text && !spec.modifiers ? { text: spec.text } : {}),
        }),
        this.#send("Input.dispatchKeyEvent", {
          type: "keyUp",
          modifiers: spec.modifiers ?? 0,
          key: spec.key,
          code: spec.code,
          windowsVirtualKeyCode: spec.vk,
          nativeVirtualKeyCode: spec.vk,
        }),
      ]);
    } finally {
      await this.setAllowInput(false);
    }
    return { ok: true, key, mode: "cdp" };
  }

  async scroll(dx = 0, dy = 600, { x = 640, y = 450 } = {}) {
    const before = await this.#eval("({ x: Math.round(window.scrollX), y: Math.round(window.scrollY) })").catch(() => ({ x: 0, y: 0 }));
    await this.setAllowInput(true);
    try {
      await this.#send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: Number(x),
        y: Number(y),
        deltaX: Number(dx),
        deltaY: Number(dy),
      });
    } finally {
      await this.setAllowInput(false);
    }
    let after = await this.#eval("({ x: Math.round(window.scrollX), y: Math.round(window.scrollY) })").catch(() => before);
    // UI-Harness pattern: hidden/focus-gated tabs can ignore mouseWheel until focus emulation is active.
    // Retry once with Emulation.setFocusEmulationEnabled without foregrounding Chrome.
    if (after.x === before.x && after.y === before.y && !this.#focusEmulated && (Math.abs(Number(dx)) > 0 || Math.abs(Number(dy)) > 0)) {
      await this.setFocusEmulation(true);
      await this.setAllowInput(true);
      try {
        await this.#send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: Number(x),
          y: Number(y),
          deltaX: Number(dx),
          deltaY: Number(dy),
        });
      } finally {
        await this.setAllowInput(false);
        await this.setFocusEmulation(false);
      }
      after = await this.#eval("({ x: Math.round(window.scrollX), y: Math.round(window.scrollY) })").catch(() => after);
      return { ok: true, ...after, mode: "cdp", focusEmulated: true };
    }
    return { ok: true, ...after, mode: "cdp" };
  }

  /* ---------------------------------------------------------------- */
  /* Content-script DOM automation primitives (Aside path)            */
  /* ---------------------------------------------------------------- */

  async domClick(elementId, { button = "left", clickCount = 1, modifiers = [] } = {}) {
    const normalized = normalizeRef(elementId);
    const btnName = String(button || "left").toLowerCase();
    const buttonCode = btnName === "right" ? 2 : btnName === "middle" ? 1 : 0;
    const count = Math.max(1, Math.min(3, Number(clickCount) || 1));
    const mods = Array.isArray(modifiers) ? modifiers.map((m) => String(m).toLowerCase()) : [];
    const res = await this.#eval(`(() => {
      const el = window.__agentEls && window.__agentEls.get(${JSON.stringify(normalized)});
      if (!el || !el.isConnected) return { ok: false, reason: 'missing' };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (typeof window.__agentMoveCursor === 'function') window.__agentMoveCursor(cx, cy, true);
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      const buttonCode = ${buttonCode};
      const clickCount = ${count};
      const mods = ${JSON.stringify(mods)};
      const opts = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: cx,
        clientY: cy,
        button: buttonCode,
        buttons: buttonCode === 2 ? 2 : buttonCode === 1 ? 4 : 1,
        detail: clickCount,
        ctrlKey: mods.includes('control') || mods.includes('ctrl'),
        shiftKey: mods.includes('shift'),
        altKey: mods.includes('alt'),
        metaKey: mods.includes('meta') || mods.includes('cmd') || mods.includes('command'),
      };
      for (let c = 1; c <= clickCount; c++) {
        const s = { ...opts, detail: c };
        el.dispatchEvent(new PointerEvent('pointerdown', s));
        el.dispatchEvent(new MouseEvent('mousedown', s));
        el.dispatchEvent(new PointerEvent('pointerup', { ...s, buttons: 0 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...s, buttons: 0 }));
        if (buttonCode === 0 && !opts.ctrlKey && !opts.shiftKey && !opts.altKey && !opts.metaKey && c === 1) {
          el.click();
        } else if (buttonCode === 2) {
          el.dispatchEvent(new MouseEvent('contextmenu', s));
        } else {
          el.dispatchEvent(new MouseEvent('click', s));
        }
      }
      if (clickCount >= 2 && buttonCode === 0) el.dispatchEvent(new MouseEvent('dblclick', opts));
      return { ok: true, x: Math.round(cx), y: Math.round(cy), button: ${JSON.stringify(btnName)}, clickCount };
    })()`);
    if (!res?.ok) {
      const err = new ToolError(`STALE_REF: Element ${elementId} is no longer on the page`, "page.click");
      err.code = "STALE_REF";
      throw err;
    }
    return { ...res, clicked: elementId, mode: "dom-automation" };
  }

  async keepTabLive() {
    // Chrome CDP Page.setWebLifecycleState prevents background tab freezing (vercel-labs/agent-browser pattern)
    await this.#send("Page.setWebLifecycleState", { state: "active" }).catch(() => {});
    return { ok: true, state: "active" };
  }

  async domType(elementId, text, { clear = true, submit = false } = {}) {
    const normalized = normalizeRef(elementId);
    const res = await this.#eval(`(() => {
      const el = window.__agentEls && window.__agentEls.get(${JSON.stringify(normalized)});
      if (!el || !el.isConnected) return { ok: false, reason: 'missing' };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });

      const nextText = ${JSON.stringify(String(text))};
      const clearFirst = ${clear ? "true" : "false"};

      if (el.isContentEditable) {
        if (clearFirst) el.textContent = '';
        if (typeof document.execCommand === 'function') {
          document.execCommand('insertText', false, nextText);
        } else {
          el.textContent = (el.textContent || '') + nextText;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: nextText }));
        }
      } else {
        const proto = el.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        const valueNow = clearFirst ? nextText : (String(el.value ?? '') + nextText);
        el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: nextText }));
        if (descriptor && descriptor.set) descriptor.set.call(el, valueNow);
        else el.value = valueNow;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: nextText }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }

      if (${submit ? "true" : "false"}) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        if (el.form && typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
      }
      return { ok: true, typed: nextText.length };
    })()`);
    if (!res?.ok) throw new ToolError(`Element ${elementId} is no longer on the page`, "page.type");
    return { ...res, elementId, mode: "dom-automation" };
  }

  async domPress(key) {
    const spec = parseCdpKeySpec(key);
    if (!spec) throw new ToolError(`Unsupported key "${key}"`, "page.press");
    await this.#eval(`(() => {
      const target = document.activeElement || document.body || document.documentElement;
      const init = {
        key: ${JSON.stringify(spec.key)},
        code: ${JSON.stringify(spec.code)},
        keyCode: ${spec.vk},
        which: ${spec.vk},
        bubbles: true,
        cancelable: true
      };
      target.dispatchEvent(new KeyboardEvent('keydown', init));
      target.dispatchEvent(new KeyboardEvent('keyup', init));
      return true;
    })()`);
    return { ok: true, key, mode: "dom-automation" };
  }

  async domScroll(dx = 0, dy = 600) {
    const scroll = await this.#eval(`(() => {
      window.scrollBy(${Number(dx)}, ${Number(dy)});
      return { x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
    })()`);
    return { ok: true, ...scroll, mode: "dom-automation" };
  }

  async selectOption(elementId, value) {
    const normalized = normalizeRef(elementId);
    const result = await this.#eval(`(() => {
      const el = window.__agentEls && window.__agentEls.get(${JSON.stringify(normalized)});
      if (!el) return { ok: false, reason: 'missing' };
      const wanted = ${JSON.stringify(String(value))};
      const options = Array.from(el.options || []);
      const match = options.find((o) => o.value === wanted)
        || options.find((o) => o.text.trim() === wanted)
        || options.find((o) => o.text.toLowerCase().includes(wanted.toLowerCase()));
      if (!match) return { ok: false, reason: 'no-option', options: options.map((o) => o.text.trim()) };
      el.value = match.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: match.value, text: match.text.trim() };
    })()`);
    if (!result?.ok) {
      throw new ToolError(
        `Could not select "${value}": ${result?.reason ?? "unknown"}${
          result?.options ? ` (options: ${result.options.join(", ")})` : ""
        }`,
        "page.select",
      );
    }
    return result;
  }

  async uploadFile(elementId, filePaths) {
    const files = (Array.isArray(filePaths) ? filePaths : [filePaths])
      .map((p) => String(p || "").trim())
      .filter(Boolean);
    if (!files.length) throw new ToolError("uploadFile requires at least one file path", "page.upload");

    await this.#send("DOM.enable").catch(() => {});
    const normalized = elementId ? normalizeRef(elementId) : "";
    const expr = `(() => {
      const id = ${JSON.stringify(normalized)};
      let el = id && window.__agentEls ? window.__agentEls.get(id) : null;
      if (el && el.tagName === 'INPUT' && el.type === 'file') return el;
      if (el && el.control && el.control.tagName === 'INPUT' && el.control.type === 'file') return el.control;
      if (el && el.querySelector) {
        const inner = el.querySelector('input[type="file"]:not([disabled])') || el.closest?.('form')?.querySelector('input[type="file"]:not([disabled])');
        if (inner) return inner;
      }
      return document.querySelector('input[type="file"]:not([disabled])');
    })()`;
    const evalRes = await this.#send("Runtime.evaluate", {
      expression: expr,
      returnByValue: false,
    });
    const objectId = evalRes?.result?.objectId;
    if (!objectId) {
      throw new ToolError(`No <input type="file"> found on page${elementId ? ` for ${elementId}` : ""}`, "page.upload");
    }
    try {
      await this.#send("DOM.setFileInputFiles", { objectId, files });
    } catch {
      await this.#send("DOM.getDocument", { depth: 0 }).catch(() => {});
      const { nodeId } = await this.#send("DOM.requestNode", { objectId });
      if (!nodeId) {
        await this.#send("Runtime.releaseObject", { objectId }).catch(() => {});
        throw new ToolError("Could not resolve DOM nodeId for file input", "page.upload");
      }
      await this.#send("DOM.setFileInputFiles", { nodeId, files });
    }
    await this.#send("Runtime.releaseObject", { objectId }).catch(() => {});
    return { ok: true, verdict: "confirmed", files, count: files.length, mode: "cdp" };
  }

  async getText() {
    return this.#eval("document.body ? document.body.innerText : ''");
  }

  /* ---------------------------------------------------------------- */
  /* Takeover overlay lifecycle                                       */
  /* ---------------------------------------------------------------- */

  async installOverlay(onControl, { variant = "universal", blockInput, label = null } = {}) {
    this.#controlHandler = onControl ?? this.#controlHandler;
    this.#overlayActive = true;

    if (!this.#boundSessions.has(this.sessionId)) {
      try {
        await this.cdp.send("Runtime.addBinding", { name: "__agentControl" }, this.sessionId);
      } catch (error) {
        if (!String(error.message).includes("already")) throw error;
      }
      this.#boundSessions.add(this.sessionId);
    }

    if (!this.#bindingListenerAdded) {
      this.cdp.on("Runtime.bindingCalled", (params, envelope) => {
        if (envelope?.sessionId !== this.sessionId) return;
        if (params?.name !== "__agentControl") return;
        try {
          const message = JSON.parse(params.payload);
          this.#controlHandler?.(message);
        } catch {
          /* ignore malformed binding payloads */
        }
      });
      this.#bindingListenerAdded = true;
    }

    this.#overlayOptions = { variant, blockInput, label };
    await this.#eval(buildOverlayScript(this.#overlayOptions));
    this.#hookNavigation();
    return { ok: true, variant, blockInput: Boolean(blockInput), label };
  }

  #hookNavigation() {
    if (this.#navigationHooked) return;
    this.#navigationHooked = true;
    this.cdp.on("Page.frameNavigated", (params, envelope) => {
      if (envelope?.sessionId !== this.sessionId) return;
      if (params?.frame?.parentId) return;
      void this.#reinjectOverlay();
    });
  }

  async #reinjectOverlay() {
    try {
      await this.#eval(buildOverlayScript(this.#overlayOptions));
    } catch {
      /* target closed or navigating again */
    }
  }

  async setOverlayState(state, message) {
    try {
      await this.#eval(
        `window.__agentSetState && window.__agentSetState(${JSON.stringify(state)}, ${JSON.stringify(message ?? "")});`,
      );
    } catch {
      /* page may have navigated */
    }
    return { ok: true, state };
  }

  async removeOverlay() {
    this.#overlayActive = false;
    try {
      await this.#eval(OVERLAY_REMOVE_SCRIPT);
    } catch {
      /* ignore */
    }
    return { ok: true };
  }

  async close() {
    await this.stopScreencast().catch(() => {});
    this.cdp.close();
  }
}
