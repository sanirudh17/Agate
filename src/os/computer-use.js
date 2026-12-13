import { spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectDexterInstallation,
  DexterMotorClient,
  DEXTER_INSTALL_HINT,
  getSharedDexterImageMotor,
  isSharedDexterWarm,
  warmSharedDexterImageMotor,
} from "../motor/dexter.js";
import { checkHardDenyDesktopTarget } from "../core/security.js";

const WORKER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "win32-uia-worker.ps1");

/**
 * Build the desktop worker's native DLL in the background if this version's DLL isn't there yet
 * (first run after an install or update), so the first real desktop command doesn't pay ~10 s.
 * No window; exits as soon as the DLL is written.
 */
export function prewarmDesktopWorker() {
  if (process.platform !== "win32") return false;
  try {
    const head = readFileSync(WORKER_SCRIPT, "utf8").slice(0, 4000);
    const m = /universal-cua-native-v(\d+)\.dll/.exec(head);
    if (!m) return false;
    const dll = join(process.env.TEMP || tmpdir(), `universal-cua-native-v${m[1]}.dll`);
    if (existsSync(dll)) return false;
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", WORKER_SCRIPT], {
      env: { ...process.env, AGATE_WARM_ONLY: "1" },
      stdio: "ignore",
      windowsHide: true,
      detached: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const NAMED_VK = {
  Enter: 0x0d,
  Tab: 0x09,
  Escape: 0x1b,
  Esc: 0x1b,
  Backspace: 0x08,
  Delete: 0x2e,
  Space: 0x20,
  ArrowUp: 0x26,
  Up: 0x26,
  ArrowDown: 0x28,
  Down: 0x28,
  ArrowLeft: 0x25,
  Left: 0x25,
  ArrowRight: 0x27,
  Right: 0x27,
  Home: 0x24,
  End: 0x23,
  PageUp: 0x21,
  PageDown: 0x22,
  F1: 0x70,
  F2: 0x71,
  F3: 0x72,
  F4: 0x73,
  F5: 0x74,
  F6: 0x75,
  F7: 0x76,
  F8: 0x77,
  F9: 0x78,
  F10: 0x79,
  F11: 0x7a,
  F12: 0x7b,
};

const MOD_VK = {
  ctrl: 0x11,
  control: 0x11,
  shift: 0x10,
  alt: 0x12,
  win: 0x5b,
  meta: 0x5b,
  cmd: 0x5b,
};

/** Parse chords like `Ctrl+L`, `Alt+Tab`, `Shift+Enter`, or single keys like `Enter`. */
export function parseKeyChord(input) {
  const parts = String(input ?? "")
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error("Key cannot be empty");

  const modifiers = [];
  while (parts.length > 1) {
    const mod = MOD_VK[parts[0].toLowerCase()];
    if (!mod) break;
    modifiers.push(mod);
    parts.shift();
  }

  const key = parts.join("+");
  let vk = NAMED_VK[key];
  if (vk === undefined && /^[a-zA-Z0-9]$/.test(key)) {
    vk = key.toUpperCase().charCodeAt(0);
  }
  if (vk === undefined) {
    throw new Error(`Unsupported OS key "${input}"`);
  }
  return { modifiers, vk, key };
}

/**
 * Persistent PowerShell Win32 + Windows UI Automation (UIA) worker.
 * Loads `win32-uia-worker.ps1` via `-File` ONCE on first use; serves
 * subsequent commands over newline-delimited JSON stdio with zero sleeps.
 */
export class PersistentPowerShellWorker {
  #child = null;
  #startPromise = null;
  #nextId = 1;
  #pending = new Map();
  #buffer = "";
  #env = {};

  /** @param {{ session?: string }} [opts] session names this worker's cursor (colour + tag) on screen. */
  constructor({ session = "" } = {}) {
    if (session) this.#env = { AGATE_SESSION: String(session) };
  }

  async #ensureStarted() {
    if (this.#child && !this.#child.killed) return;
    if (this.#startPromise) return this.#startPromise;

    this.#startPromise = new Promise((resolve, reject) => {
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", WORKER_SCRIPT],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...this.#env } },
      );
      this.#child = child;
      let stderr = "";
      let ready = false;

      const timer = setTimeout(() => {
        if (!ready) reject(new Error(`OS worker startup timed out: ${stderr}`));
      }, 20000);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        this.#buffer += chunk;
        let idx;
        while ((idx = this.#buffer.indexOf("\n")) >= 0) {
          const line = this.#buffer.slice(0, idx).trim();
          this.#buffer = this.#buffer.slice(idx + 1);
          if (!line.startsWith("{")) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!ready && msg.ready) {
            ready = true;
            clearTimeout(timer);
            resolve();
            continue;
          }
          const pending = this.#pending.get(msg.id);
          if (!pending) continue;
          this.#pending.delete(msg.id);
          clearTimeout(pending.timer);
          if (msg.ok) pending.resolve(msg.result);
          else pending.reject(new Error(msg.error || "OS worker command failed"));
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-4000);
      });

      child.on("exit", (code) => {
        clearTimeout(timer);
        const err = new Error(`OS worker exited (code ${code}): ${stderr}`);
        if (!ready) reject(err);
        for (const p of this.#pending.values()) {
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.#pending.clear();
        this.#child = null;
        this.#startPromise = null;
      });
    });

    return this.#startPromise;
  }

  /** Start PowerShell now (it takes ~1 s) so the first real command doesn't wait for it. */
  warm() {
    if (process.platform !== "win32") return;
    this.#ensureStarted().catch(() => {});
  }

  async call(op, payload = {}, timeoutMs = 15000) {
    await this.#ensureStarted();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`OS worker op "${op}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`);
    });
  }

  close() {
    try {
      this.#child?.stdin.end();
      this.#child?.kill();
    } catch {
      /* ignore */
    }
    this.#child = null;
    this.#startPromise = null;
  }
}

/**
 * OS-level computer-use tools (permission: "os", disabled unless --allow-os-input).
 * Combines `agent-desktop`-style Windows UI Automation semantic refs (`@d1`,
 * `InvokePattern`/`ValuePattern`/`TogglePattern` + `STALE_REF`) with fast
 * Win32 `SendInput` fallback and desktop perception (`os.windows`, `os.snapshot`,
 * `os.screenshot`).
 */
export function createComputerUseTools({
  platform = process.platform,
  session = "",
  worker = new PersistentPowerShellWorker({ session }),
} = {}) {
  const ensureWindows = () => {
    if (platform !== "win32") {
      throw new Error(
        `OS-level computer use is only implemented for Windows in this repo (host is ${platform}).`,
      );
    }
  };

  let osGeneration = 0;
  const osBatchResultsById = new Map();

  const assertAllowedDesktopTarget = ({ app = "", title = "" } = {}) => {
    const deny = checkHardDenyDesktopTarget({ app, title });
    if (deny) {
      const err = new Error(`PROTECTED_SURFACE: ${deny.reason}`);
      err.code = "PROTECTED_SURFACE";
      err.forHuman = true;
      throw err;
    }
  };

  const recordOsBatch = (batchId, result) => {
    const key = String(batchId || "").trim();
    if (!key) return;
    osBatchResultsById.set(key, result);
    while (osBatchResultsById.size > 100) {
      const oldest = osBatchResultsById.keys().next().value;
      if (!oldest) break;
      osBatchResultsById.delete(oldest);
    }
  };

  const toolsList = [
      {
        name: "os.windows",
        description: "List visible top-level desktop windows with hwnd, title, and bounds.",
        permission: "os",
        input: { type: "object", properties: {} },
        handler: async () => {
          ensureWindows();
          return worker.call("windows", {});
        },
      },
      {
        name: "os.snapshot",
        description:
          "Capture a Windows UI Automation accessibility snapshot with semantic @d1 refs, optional phrase query, subtree rootRef, StatusBar text, and incremental diffing.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            app: { type: "string" },
            query: { type: "string" },
            rootRef: { type: "string" },
            disableDiffing: { type: "boolean" },
            maxDepth: { type: "integer" },
            maxNodes: { type: "integer" },
          },
        },
        handler: async ({ app = "", query = "", rootRef = "", disableDiffing = false, maxDepth = 5, maxNodes = 120 } = {}) => {
          ensureWindows();
          assertAllowedDesktopTarget({ app });
          const res = await worker.call("snapshot", { app, query, rootRef, disableDiffing, maxDepth, maxNodes }, 20000);
          osGeneration += 1;
          return res && typeof res === "object" ? { ...res, generation: res.generation ?? res.gen ?? osGeneration } : res;
        },
      },
      {
        name: "os.wait",
        description:
          "Deterministic native wait (zero blind sleeps): polls UIA or window list every 80ms until --text, --enabled, or --window-title matches, returning fresh @dN refs immediately.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            app: { type: "string" },
            text: { type: "string" },
            enabled: { type: "string" },
            windowTitle: { type: "string" },
            timeoutMs: { type: "integer" },
          },
        },
        handler: async ({ app = "", text = "", enabled = "", windowTitle = "", timeoutMs = 10000 } = {}) => {
          ensureWindows();
          return worker.call("wait", { app, text, enabled, windowTitle, timeoutMs }, Math.max(15000, timeoutMs + 5000));
        },
      },
      {
        name: "os.scrollCollect",
        description:
          "Scan a virtualized Windows desktop list (e.g. File Explorer) inside ONE single worker round-trip by scrolling until convergence and deduplicating all items + StatusBar count.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            app: { type: "string" },
            maxScrolls: { type: "integer" },
            dy: { type: "integer" },
            x: { type: "integer" },
            y: { type: "integer" },
          },
        },
        handler: async ({ app = "", maxScrolls = 80, dy = 700, x, y } = {}) => {
          ensureWindows();
          return worker.call("scrollCollect", { app, maxScrolls, dy, ...(x ? { x } : {}), ...(y ? { y } : {}) }, 90000);
        },
      },
      {
        name: "os.stop",
        description: "Stop every Agate desktop agent for 10 s (same as Ctrl+Alt+Esc or the pill's Stop). clear:true resumes.",
        permission: "os",
        input: { type: "object", properties: { clear: { type: "boolean" } } },
        handler: async ({ clear = false }) => {
          ensureWindows();
          return worker.call("stop", { clear: Boolean(clear) });
        },
      },
      {
        name: "os.scrollTo",
        description:
          "Bring a control into view by name in the background (UIA ScrollIntoView, no mouse). target 'end'/'bottom'/'top' scrolls the main scrollable area.",
        permission: "os",
        input: {
          type: "object",
          properties: { target: { type: "string", minLength: 1 }, app: { type: "string" } },
          required: ["target"],
        },
        handler: async ({ target, app = "" }) => {
          ensureWindows();
          return worker.call("scrollTo", { target, app });
        },
      },
      {
        name: "os.clickRef",
        description:
          "Invoke/toggle/select/expand a desktop UI Automation element by @dN ref in the background. Restores minimized owners, returns STALE_REF for dead refs, and only uses real input (delivery auto = brief focus swap, handed back) when the point provably belongs to the target app.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            ref: { type: "string", minLength: 1 },
            app: { type: "string" },
            delivery: { type: "string", enum: ["auto", "background", "foreground"] },
            waitForWindow: { type: "boolean" },
            preferDexter: { type: "boolean" },
          },
          required: ["ref"],
        },
        handler: async ({ ref, app = "", delivery = "auto", waitForWindow = false, preferDexter = true }) => {
          ensureWindows();
          assertAllowedDesktopTarget({ app });
          const isExplicitRef = /^@?[dt]\d+$/i.test(String(ref || "").trim());
          // Dexter-First Priority when Dexter-1 is already warm (0ms cold launch!); if Dexter is installed
          // but still warming up in the background, kick off background warm() and execute immediately via
          // Windows UIA so the user never waits 35s on a cold first launch.
          if (!isExplicitRef && preferDexter !== false && delivery !== "background") {
            const dex = await detectDexterInstallation().catch(() => ({ available: false }));
            if (dex?.available) {
              if (isSharedDexterWarm()) {
                const visualTool = toolsList.find((t) => t.name === "os.visualAct");
                if (visualTool) {
                  const vres = await visualTool
                    .handler({ instruction: `Click "${String(ref).trim()}"`, app, mode: "auto" })
                    .catch(() => null);
                  if (vres?.ok) return { ...vres, dexterFirst: true };
                }
              } else {
                void warmSharedDexterImageMotor();
              }
            }
          }
          return worker.call("clickRef", { ref, app, delivery, waitForWindow });
        },
      },
      {
        name: "os.fillRef",
        description:
          "Set text on a desktop UI Automation element by @dN ref in the background (ValuePattern with readback verdict, WM_SETTEXT for Win32 edits); returns STALE_REF for dead refs.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            ref: { type: "string", minLength: 1 },
            app: { type: "string" },
            text: { type: "string" },
            delivery: { type: "string", enum: ["auto", "background", "foreground"] },
          },
          required: ["ref", "text"],
        },
        handler: async ({ ref, app = "", text, delivery = "auto" }) => {
          ensureWindows();
          assertAllowedDesktopTarget({ app });
          return worker.call("fillRef", { ref, app, text, delivery });
        },
      },
      {
        name: "os.focus",
        description: "Bring a desktop window matching title substring to the foreground (auto-restores minimized windows and optionally launches if missing).",
        permission: "os",
        input: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1 },
            launchIfMissing: { type: "boolean" },
          },
          required: ["title"],
        },
        handler: async ({ title, launchIfMissing = false }) => {
          ensureWindows();
          assertAllowedDesktopTarget({ title });
          return worker.call("focus", { title, launchIfMissing: Boolean(launchIfMissing) });
        },
      },
      {
        name: "os.launch",
        description: "Launch an application (chrome, edge, notepad, or exe path) or focus/restore it if already open.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            app: { type: "string", minLength: 1 },
            title: { type: "string" },
          },
          required: ["app"],
        },
        handler: async ({ app, title }) => {
          ensureWindows();
          assertAllowedDesktopTarget({ app, title });
          return worker.call("launch", { app, ...(title ? { title } : {}) }, 15000);
        },
      },
      {
        name: "os.omnibox",
        description: "One-shot browser address bar navigation: launches/restores Chrome or Edge, types query via UIA ValuePattern, and invokes the matching history autocomplete URL.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1 },
            app: { type: "string" },
            match: { type: "string" },
          },
          required: ["query"],
        },
        handler: async ({ query, app = "Chrome", match }) => {
          ensureWindows();
          assertAllowedDesktopTarget({ app });
          return worker.call("omnibox", { query, app, ...(match ? { match } : {}) }, 15000);
        },
      },
      {
        name: "os.batch",
        description:
          "Execute multiple desktop OS steps (launch, focus, click, clickRef, fillRef, key, type, paste, scroll, snapshot, wait, overlay) inside ONE single worker round-trip for 5x-10x faster workflows.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            steps: { type: "array" },
            delivery: { type: "string", enum: ["auto", "background", "foreground"] },
            batchId: { type: "string" },
          },
          required: ["steps"],
        },
        handler: async ({ steps, delivery = "auto", batchId = "" }) => {
          ensureWindows();
          const bKey = String(batchId || "").trim();
          if (bKey && osBatchResultsById.has(bKey)) {
            const cached = osBatchResultsById.get(bKey);
            return cached && typeof cached === "object" ? { ...cached, replayedFromBatchId: true } : cached;
          }
          const rawSteps = Array.isArray(steps) ? steps : [];
          for (const step of rawSteps) {
            if (step && typeof step === "object") {
              assertAllowedDesktopTarget({ app: step.app, title: step.title });
            }
          }
          const prepared = rawSteps.map((step) => {
            if (step?.op === "key" && typeof step.key === "string" && step.vk === undefined) {
              const parsed = parseKeyChord(step.key);
              return { ...step, ...parsed };
            }
            return step;
          });
          const res = await worker.call("batch", { steps: prepared, delivery }, 30000);
          osGeneration += 1;
          let enriched = res;
          if (res && typeof res === "object") {
            const list = Array.isArray(res.results) ? res.results : [];
            const failIdx = list.findIndex((r) => r && r.ok === false);
            const completedCount = failIdx >= 0 ? failIdx : list.filter((r) => r?.ok !== false).length;
            enriched = {
              ...res,
              generation: osGeneration,
              completedCount,
              ...(failIdx >= 0 ? { failedIndex: failIdx } : {}),
            };
          }
          if (bKey) recordOsBatch(bKey, enriched);
          return enriched;
        },
      },
      {
        name: "os.click",
        description: "Move the OS mouse cursor to screen coordinates and click (Win32 SendInput, clickCount 1-3).",
        permission: "os",
        input: {
          type: "object",
          properties: {
            x: { type: "integer" },
            y: { type: "integer" },
            button: { type: "string", enum: ["left", "right", "middle"] },
            clickCount: { type: "integer" },
          },
          required: ["x", "y"],
        },
        handler: async ({ x, y, button = "left", clickCount = 1 }) => {
          ensureWindows();
          return worker.call("click", { x, y, button, clickCount });
        },
      },
      {
        name: "os.hover",
        description: "Hover the OS cursor over screen coordinates (x, y) or a desktop @dN ref.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            ref: { type: "string" },
            x: { type: "integer" },
            y: { type: "integer" },
          },
        },
        handler: async ({ ref, x, y } = {}) => {
          ensureWindows();
          return worker.call("hover", ref ? { ref } : { x, y });
        },
      },
      {
        name: "os.drag",
        description: "Drag the OS mouse pointer smoothly from (x1, y1) to (x2, y2).",
        permission: "os",
        input: {
          type: "object",
          properties: {
            x1: { type: "integer" },
            y1: { type: "integer" },
            x2: { type: "integer" },
            y2: { type: "integer" },
            steps: { type: "integer" },
          },
          required: ["x1", "y1", "x2", "y2"],
        },
        handler: async ({ x1, y1, x2, y2, steps = 8 }) => {
          ensureWindows();
          return worker.call("drag", { x1, y1, x2, y2, steps });
        },
      },
      {
        name: "os.scroll",
        description: "Scroll with the native mouse wheel at screen coordinates (x, y).",
        permission: "os",
        input: {
          type: "object",
          properties: {
            x: { type: "integer" },
            y: { type: "integer" },
            dy: { type: "integer" },
          },
          required: ["x", "y", "dy"],
        },
        handler: async ({ x, y, dy }) => {
          ensureWindows();
          return worker.call("scroll", { x, y, dy });
        },
      },
      {
        name: "os.paste",
        description: "Paste long/multiline/IME text via Ctrl+V and restore the user's previous clipboard.",
        permission: "os",
        input: {
          type: "object",
          properties: { text: { type: "string" }, delivery: { type: "string", enum: ["auto", "background", "foreground"] } },
          required: ["text"],
        },
        handler: async ({ text, delivery = "auto" }) => {
          ensureWindows();
          return worker.call("paste", { text, delivery });
        },
      },
      {
        name: "os.minimize",
        description: "Minimize a desktop window matching title substring.",
        permission: "os",
        input: {
          type: "object",
          properties: { title: { type: "string", minLength: 1 } },
          required: ["title"],
        },
        handler: async ({ title }) => {
          ensureWindows();
          return worker.call("minimize", { title });
        },
      },
      {
        name: "os.restore",
        description: "Restore a desktop window matching title substring.",
        permission: "os",
        input: {
          type: "object",
          properties: { title: { type: "string", minLength: 1 } },
          required: ["title"],
        },
        handler: async ({ title }) => {
          ensureWindows();
          return worker.call("restore", { title });
        },
      },
      {
        name: "os.setWindowFrame",
        description: "Move and resize a desktop window via SetWindowPos.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1 },
            x: { type: "integer" },
            y: { type: "integer" },
            width: { type: "integer" },
            height: { type: "integer" },
          },
          required: ["title", "x", "y", "width", "height"],
        },
        handler: async ({ title, x, y, width, height }) => {
          ensureWindows();
          return worker.call("setWindowFrame", { title, x, y, width, height });
        },
      },
      {
        name: "os.type",
        description: "Type unicode text into the focused OS window via Win32 SendInput.",
        permission: "os",
        input: {
          type: "object",
          properties: { text: { type: "string" }, delivery: { type: "string", enum: ["auto", "background", "foreground"] } },
          required: ["text"],
        },
        handler: async ({ text, delivery = "auto" }) => {
          ensureWindows();
          return worker.call("type", { text, delivery });
        },
      },
      {
        name: "os.key",
        description: "Press a key or chord in the focused OS window (e.g. Enter, Ctrl+L, Alt+Tab).",
        permission: "os",
        input: {
          type: "object",
          properties: { key: { type: "string", minLength: 1 }, delivery: { type: "string", enum: ["auto", "background", "foreground"] } },
          required: ["key"],
        },
        handler: async ({ key, delivery = "auto" }) => {
          ensureWindows();
          const parsed = parseKeyChord(key);
          return worker.call("key", { ...parsed, delivery });
        },
      },
      {
        name: "os.googleLens",
        description:
          "Open Chrome/Edge Google Lens, drag a precision selection rectangle (x1,y1)->(x2,y2) around a question/region, read the side-panel answer via UIA, and close the Lens side panel (X button).",
        permission: "os",
        input: {
          type: "object",
          properties: {
            x1: { type: "integer" },
            y1: { type: "integer" },
            x2: { type: "integer" },
            y2: { type: "integer" },
            app: { type: "string" },
            safeX: { type: "integer" },
            safeY: { type: "integer" },
            timeoutMs: { type: "integer" },
            closePanel: { type: "boolean" },
            screenshotPath: { type: "string" },
          },
          required: ["x1", "y1", "x2", "y2"],
        },
        handler: async ({ x1, y1, x2, y2, app = "", safeX, safeY, timeoutMs = 15000, closePanel = true, screenshotPath } = {}) => {
          ensureWindows();
          return worker.call(
            "googleLens",
            {
              x1,
              y1,
              x2,
              y2,
              app,
              ...(safeX ? { safeX } : {}),
              ...(safeY ? { safeY } : {}),
              timeoutMs,
              closePanel: Boolean(closePanel),
              ...(screenshotPath ? { screenshotPath } : {}),
            },
            Math.max(25000, timeoutMs + 10000),
          );
        },
      },
      {
        name: "os.clipboard",
        description: "Read, write, or clear the Windows clipboard cleanly (agent-desktop clipboard support).",
        permission: "os",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["get", "set", "clear"] },
            text: { type: "string" },
          },
        },
        handler: async ({ action = "get", text = "" } = {}) => {
          ensureWindows();
          return worker.call("clipboard", { action, text });
        },
      },
      {
        name: "os.screenshot",
        description: "Capture a specific app window (PrintWindow) or the full desktop virtual screen as PNG.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            app: { type: "string" },
            path: { type: "string", minLength: 1 },
          },
        },
        handler: async ({ app, path } = {}) => {
          ensureWindows();
          assertAllowedDesktopTarget({ app });
          return worker.call("screenshot", { ...(app ? { app } : {}), ...(path ? { path } : {}) }, 20000);
        },
      },
      {
        name: "os.visualAct",
        description:
          "Delegate a short pixel-level click or drag instruction on a Windows or Electron app (canvas, custom UI, sliders) to the optional local Dexter-1 0.8B visual-motor model.",
        permission: "os",
        input: {
          type: "object",
          properties: {
            instruction: { type: "string", minLength: 1 },
            app: { type: "string" },
            mode: { type: "string", enum: ["auto", "image", "desktop"] },
            timeoutMs: { type: "integer" },
          },
          required: ["instruction"],
        },
        handler: async ({ instruction, app = "", mode = "auto", timeoutMs = 60000 } = {}) => {
          ensureWindows();
          assertAllowedDesktopTarget({ app });
          const prompt = String(instruction ?? "").trim();
          if (!prompt) return { ok: false, code: "INVALID_INSTRUCTION", error: "instruction is required" };
          const info = await detectDexterInstallation();
          if (!info.available) {
            return { ok: false, code: "DEXTER_NOT_INSTALLED", error: `Dexter-1 0.8B is not installed. ${DEXTER_INSTALL_HINT}` };
          }
          // 1) Try native live-desktop Dexter MCP first when requested (auto/desktop)
          if (mode !== "image" && info.command) {
            const client = new DexterMotorClient({ command: info.command, args: info.args, idleMs: 0 });
            try {
              const live = await client.act({ instruction: prompt, ...(app ? { window: app } : {}), timeoutMs });
              if (live?.ok) return live;
              const bitbltBlocked = /Windows did not let|ACCESS_DENIED|cannot capture/i.test(`${live?.error || ""} ${live?.summary || ""}`);
              if (mode === "desktop" || !bitbltBlocked) return live;
            } finally {
              await client.close().catch(() => {});
            }
          }
          // 2) Window-screenshot fallback (works on occluded Electron/native windows via PrintWindow + DexterImageMotor)
          const imgMotor = await getSharedDexterImageMotor();
          if (!imgMotor) {
            return { ok: false, code: "DEXTER_NOT_INSTALLED", error: `Dexter-1 0.8B image runtime unavailable. ${DEXTER_INSTALL_HINT}` };
          }
          const tmpShot = join(tmpdir(), `agate-os-visual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
          try {
            const shot = await worker.call("screenshot", { ...(app ? { app } : {}), path: tmpShot }, 20000);
            if (!shot?.ok || !existsSync(tmpShot)) {
              return { ok: false, code: "SCREENSHOT_FAILED", error: shot?.error || "Failed to capture app/desktop screenshot for Dexter" };
            }
            const ox = Number(shot.x ?? shot.left ?? 0) || 0;
            const oy = Number(shot.y ?? shot.top ?? 0) || 0;
            const pred = await imgMotor.predict({
              imagePath: tmpShot,
              instruction: prompt,
              viewportWidth: Number(shot.width) || undefined,
              viewportHeight: Number(shot.height) || undefined,
            });
            if (!pred?.ok) return { ok: false, model: "Dexter-1-0.8B", instruction: prompt, error: pred?.error || "Dexter image prediction failed" };
            const executed = [];
            for (const act of pred.actions || []) {
              if (act.type === "drag") {
                await worker.call("drag", { x1: ox + act.x1, y1: oy + act.y1, x2: ox + act.x2, y2: oy + act.y2, steps: 16 });
                executed.push({ ...act, screenX1: ox + act.x1, screenY1: oy + act.y1, screenX2: ox + act.x2, screenY2: oy + act.y2 });
              } else if (act.type === "click") {
                await worker.call("click", { x: ox + act.x, y: oy + act.y, button: act.button || "left", clicks: 1 });
                executed.push({ ...act, screenX: ox + act.x, screenY: oy + act.y });
              }
            }
            return {
              ok: true,
              verdict: "confirmed",
              mode: "window-image-dexter",
              model: "Dexter-1-0.8B",
              instruction: prompt,
              ...(app ? { app } : {}),
              actions: executed,
              inferenceSeconds: pred.inferenceSeconds,
            };
          } finally {
            try { unlinkSync(tmpShot); } catch {}
          }
        },
      },
    ];
  return { worker, tools: toolsList };
}
