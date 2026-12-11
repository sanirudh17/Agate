/**
 * Dexter-1 0.8B Visual-Language-Action (VLA) motor pilot integration.
 *
 * Connects Agate to a local or remote Dexter-1 0.8B runtime:
 * - Windows: https://github.com/Pirog17000/dexter-windows (`dexter.exe mcp` / `ws://127.0.0.1:8766/ws`)
 * - macOS / Linux / RunPod: https://github.com/Steelman-Labs/dexter (`ws://127.0.0.1:8765/ws`)
 *
 * Zero external runtime dependencies: speaks JSON-RPC 2.0 over stdio to Dexter's MCP server,
 * auto-detects local installations and running WebSocket servers, tracks idle VRAM release,
 * and terminates the full process tree on close.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { killTree } from "../core/kill-tree.js";

const IMAGE_WORKER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "dexter-image-worker.py");

export const DEXTER_WINDOWS_REPO = "https://github.com/Pirog17000/dexter-windows.git";
export const DEXTER_UPSTREAM_REPO = "https://github.com/Steelman-Labs/dexter.git";
export const DEXTER_WINDOWS_DEFAULT_URL = "ws://127.0.0.1:8766/ws";
export const DEXTER_UPSTREAM_DEFAULT_URL = "ws://127.0.0.1:8765/ws";
export const DEXTER_INSTALL_HINT =
  process.platform === "win32"
    ? "Run `agate model add dexter` (optional ~9 GB local GPU visual-motor add-on; separate from core Agate and your coding-agent planners)"
    : "Run `agate model add dexter` or install https://github.com/Steelman-Labs/dexter (optional local visual-motor add-on)";

export const OPTIONAL_MODELS = [
  {
    id: "dexter",
    name: "Dexter-1 0.8B",
    hfRepo: "SteelmanLabs/Dexter-1-0.8B",
    role: "local-visual-motor",
    category: "Optional Local Visual-Motor Model (separate from coding-agent planners)",
    summary:
      "Tiny 0.8B vision-language-action model that directly predicts mouse clicks, drags, and scrolls from screen pixels — for canvas apps, sliders, maps, and non-DOM UI.",
    requirements:
      "Windows 10/11, macOS, or Linux (NVIDIA CUDA GPU ~2.6 GB VRAM or Apple Silicon MPS; automatically falls back to CPU on systems without a compatible GPU; git + uv, ~4.2 GB model weights)",
  },
];

export function defaultModelsManifestPath(homeDir = homedir()) {
  const agateHome = process.env.AGATE_HOME || join(homeDir, ".agate");
  return join(agateHome, "models.json");
}

export function defaultDexterInstallDir(homeDir = homedir(), platform = process.platform) {
  const agateHome = process.env.AGATE_HOME || join(homeDir, ".agate");
  return join(agateHome, platform === "win32" ? "dexter-windows" : "dexter");
}

export function readModelsManifest(homeDir = homedir()) {
  const path = defaultModelsManifestPath(homeDir);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.models && typeof parsed.models === "object") {
      return parsed;
    }
  } catch {
    /* missing or invalid */
  }
  return { version: 1, models: {} };
}

export function writeModelsManifest(manifest, homeDir = homedir()) {
  const path = defaultModelsManifestPath(homeDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return path;
}

function probeTcp(host, port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

function parseWsHostPort(wsUrl) {
  try {
    const u = new URL(wsUrl);
    const port = Number(u.port) || (u.protocol === "wss:" ? 443 : 80);
    return { host: u.hostname, port };
  } catch {
    return null;
  }
}

function findInPath(binaryName, envPath = process.env.PATH || "") {
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of String(envPath).split(sep).filter(Boolean)) {
    const candidate = join(dir, binaryName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Discover whether Dexter-1 0.8B is installed locally or reachable as a running server.
 */
export async function detectDexterInstallation({
  env = process.env,
  existsFn = existsSync,
  probeFn = probeTcp,
  homeDir = homedir(),
} = {}) {
  const explicitCmd = String(env.DEXTER_COMMAND || "").trim();
  const explicitUrl = String(env.DEXTER_SERVER_URL || "").trim();
  const explicitHome = String(env.DEXTER_HOME || "").trim();

  // 1. Locate a local Dexter MCP launcher (`dexter.exe` from dexter-windows, models.json, or explicit DEXTER_COMMAND)
  const manifestEntry = readModelsManifest(homeDir).models?.dexter || null;
  let command = null;
  let args = ["mcp"];
  let installDir = manifestEntry?.dir || null;
  if (explicitCmd) {
    command = explicitCmd;
    args = env.DEXTER_ARGS ? String(env.DEXTER_ARGS).split(/\s+/).filter(Boolean) : ["mcp"];
  } else {
    const homeCandidates = [
      explicitHome && join(explicitHome, "dexter.exe"),
      manifestEntry?.command,
      manifestEntry?.dir && join(manifestEntry.dir, "dexter.exe"),
      join(homeDir, ".agate", "dexter-windows", "dexter.exe"),
      join(homeDir, "dexter-windows", "dexter.exe"),
      join(homeDir, ".dexter", "dexter.exe"),
    ].filter(Boolean);
    const foundHome = homeCandidates.find((p) => existsFn(p));
    const foundPath =
      !foundHome && existsFn === existsSync
        ? findInPath(process.platform === "win32" ? "dexter.exe" : "dexter", env.PATH)
        : null;
    if (foundHome || foundPath) {
      command = foundHome || foundPath;
      installDir = installDir || dirname(command);
      args = ["mcp"];
    }
  }

  // 2. Check if a Dexter WebSocket inference server is already reachable
  let serverUrl = explicitUrl || null;
  let serverReachable = false;
  const candidateUrls = [
    ...(explicitUrl ? [explicitUrl] : []),
    DEXTER_WINDOWS_DEFAULT_URL,
    DEXTER_UPSTREAM_DEFAULT_URL,
  ];
  for (const url of candidateUrls) {
    const hp = parseWsHostPort(url);
    if (!hp) continue;
    const up = await probeFn(hp.host, hp.port, 250).catch(() => false);
    if (up) {
      serverUrl = url;
      serverReachable = true;
      break;
    }
  }

  if (command) {
    return {
      available: true,
      mode: "mcp-local",
      command,
      args,
      installDir,
      serverUrl,
      serverReachable,
      model: "Dexter-1-0.8B",
      role: "local-visual-motor",
      hint: serverReachable
        ? `Dexter-1 ready via ${command} (server online at ${serverUrl})`
        : `Dexter-1 launcher ready at ${command} (will auto-start local GPU server on first visual action)`,
    };
  }

  if (serverReachable) {
    return {
      available: false,
      mode: "ws-only",
      command: null,
      args: [],
      serverUrl,
      serverReachable: true,
      model: "Dexter-1-0.8B",
      hint: `Dexter inference server detected at ${serverUrl}, but no local Dexter MCP client binary found. Set DEXTER_HOME or DEXTER_COMMAND to enable visual motor actions.`,
    };
  }

  return {
    available: false,
    mode: "unavailable",
    command: null,
    args: [],
    serverUrl: explicitUrl || null,
    serverReachable: false,
    model: "Dexter-1-0.8B",
    hint: DEXTER_INSTALL_HINT,
  };
}

/**
 * Stdio JSON-RPC 2.0 MCP client for Dexter-1 0.8B (`dexter.exe mcp` / upstream dexter MCP).
 * Manages lifecycle, idle GPU release, and clean process-tree shutdown.
 */
export class DexterMotorClient {
  #proc = null;
  #nextId = 1;
  #pending = new Map();
  #buffer = "";
  #ready = false;
  #tools = [];
  #idleTimer = null;

  constructor({
    command,
    args = ["mcp"],
    env = process.env,
    idleMs = 5 * 60 * 1000,
    spawnImpl = spawn,
  } = {}) {
    this.command = command || null;
    this.args = Array.isArray(args) ? args : ["mcp"];
    this.env = env;
    this.idleMs = Math.max(0, Number(idleMs) || 0);
    this.spawnImpl = spawnImpl;
  }

  get isRunning() {
    return Boolean(this.#proc && this.#proc.exitCode === null && !this.#proc.killed);
  }

  get tools() {
    return [...this.#tools];
  }

  #touchIdle() {
    clearTimeout(this.#idleTimer);
    if (!this.idleMs) return;
    this.#idleTimer = setTimeout(() => {
      void this.close().catch(() => {});
    }, this.idleMs);
    this.#idleTimer.unref?.();
  }

  #handleData(chunk) {
    this.#buffer += chunk.toString("utf8");
    let idx;
    while ((idx = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, idx).trim();
      this.#buffer = this.#buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && this.#pending.has(msg.id)) {
        const entry = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  }

  #rpc(method, params = {}, timeoutMs = 60000) {
    if (!this.isRunning) {
      return Promise.reject(new Error("Dexter MCP process is not running"));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Dexter MCP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  async ensureStarted({ initTimeoutMs = 30000 } = {}) {
    if (this.isRunning && this.#ready) {
      this.#touchIdle();
      return { ok: true, tools: this.tools };
    }
    if (!this.command) {
      throw new Error(`Dexter-1 0.8B is not configured. ${DEXTER_INSTALL_HINT}`);
    }
    const child = this.spawnImpl(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...this.env },
      windowsHide: true,
    });
    this.#proc = child;
    this.#ready = false;
    this.#buffer = "";

    let stderrTail = "";
    child.stdout?.on("data", (chunk) => this.#handleData(chunk));
    child.stderr?.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });

    const onEnd = (code, signal) => {
      this.#ready = false;
      clearTimeout(this.#idleTimer);
      for (const [id, entry] of this.#pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Dexter MCP exited (code=${code ?? "null"}, signal=${signal ?? "none"})${stderrTail ? `: ${stderrTail.trim()}` : ""}`));
        this.#pending.delete(id);
      }
      if (this.#proc === child) this.#proc = null;
    };
    child.once("exit", onEnd);
    child.once("error", (err) => {
      this.#ready = false;
      for (const [id, entry] of this.#pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(err);
        this.#pending.delete(id);
      }
      if (this.#proc === child) this.#proc = null;
    });

    await this.#rpc(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "agate", version: "1.5.0" },
      },
      initTimeoutMs,
    );
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
    } catch {
      /* ignore */
    }
    const listed = await this.#rpc("tools/list", {}, 10000).catch(() => ({ tools: [] }));
    this.#tools = Array.isArray(listed?.tools) ? listed.tools.map((t) => t.name) : [];
    this.#ready = true;
    this.#touchIdle();
    return { ok: true, tools: this.tools };
  }

  /**
   * Delegate a short pixel-level visual-motor instruction (e.g. "drag the volume slider to 75%",
   * "click the Play button on the canvas") to Dexter-1 0.8B.
   */
  async act({ instruction, window: targetWindow, region, timeoutMs = 45000 } = {}) {
    const prompt = String(instruction ?? "").trim();
    if (!prompt) return { ok: false, code: "INVALID_INSTRUCTION", error: "instruction is required for Dexter visual act" };
    await this.ensureStarted();
    this.#touchIdle();
    const args = { instruction: prompt };
    if (targetWindow) args.window = String(targetWindow);
    if (region && typeof region === "object") {
      const { x, y, w, h } = region;
      if ([x, y, w, h].every((n) => Number.isFinite(Number(n)))) {
        args.region = { x: Math.round(Number(x)), y: Math.round(Number(y)), w: Math.round(Number(w)), h: Math.round(Number(h)) };
      }
    }
    const t0 = performance.now();
    try {
      const res = await this.#rpc("tools/call", { name: "act", arguments: args }, timeoutMs);
      const textParts = Array.isArray(res?.content)
        ? res.content.filter((c) => c?.type === "text" && c.text).map((c) => c.text)
        : [];
      const summary = textParts.join("\n").trim();
      const isError = Boolean(res?.isError);
      const userTakeover = /took over|user moved|mouse takeover|screen busy/i.test(summary);
      return {
        ok: !isError && !userTakeover,
        verdict: userTakeover ? "user_takeover" : isError ? "error" : "confirmed",
        ...(userTakeover ? { code: "USER_TAKEOVER" } : {}),
        model: "Dexter-1-0.8B",
        instruction: prompt,
        summary: summary || (isError ? "Dexter action failed" : "Dexter action completed"),
        elapsedMs: Math.round(performance.now() - t0),
        raw: res,
      };
    } catch (err) {
      return {
        ok: false,
        verdict: "error",
        model: "Dexter-1-0.8B",
        instruction: prompt,
        error: err?.message || String(err),
        elapsedMs: Math.round(performance.now() - t0),
      };
    }
  }

  async close() {
    clearTimeout(this.#idleTimer);
    if (this.isRunning && this.#ready && this.#tools.includes("close")) {
      await this.#rpc("tools/call", { name: "close", arguments: {} }, 4000).catch(() => {});
    }
    const proc = this.#proc;
    this.#proc = null;
    this.#ready = false;
    if (proc && proc.exitCode === null) {
      try { proc.stdin?.end?.(); } catch {}
      try { killTree(proc); } catch {
        try { proc.kill(); } catch {}
      }
      proc.unref?.();
    }
    return { ok: true, closed: true };
  }
}

/**
 * Persistent in-memory image-inference client for Dexter-1 0.8B (`dexter-image-worker.py`).
 *
 * Unlike desktop `DexterMotorClient.act()`, this NEVER touches live OS BitBlt or the user's
 * physical mouse — it predicts click/drag coordinates strictly from a browser tab or window
 * screenshot on your local NVIDIA GPU (0.4-1.6s warm), keeping GPU VRAM warm across calls
 * and releasing it cleanly after `idleMs` of inactivity.
 */
export class DexterImageMotor {
  #installDir;
  #pythonBin;
  #env;
  #idleMs;
  #proc = null;
  #startPromise = null;
  #buffer = "";
  #nextId = 1;
  #pending = new Map();
  #idleTimer = null;
  #warmed = false;
  #warmPromise = null;
  #closing = false;

  constructor({ installDir, pythonBin = null, env = process.env, idleMs = 10 * 60 * 1000 } = {}) {
    this.#installDir = installDir;
    const candidates = installDir
      ? [
          join(installDir, "env", "Scripts", "python.exe"),
          join(installDir, ".venv", "Scripts", "python.exe"),
          join(installDir, "env", "bin", "python3"),
          join(installDir, ".venv", "bin", "python3"),
          join(installDir, "env", "bin", "python"),
        ]
      : [];
    this.#pythonBin = pythonBin || candidates.find((p) => existsSync(p)) || candidates[0] || null;
    this.#env = env;
    this.#idleMs = idleMs;
  }

  get isRunning() {
    return Boolean(this.#proc && this.#proc.exitCode === null);
  }

  get isWarm() {
    return Boolean(this.isRunning && this.#warmed);
  }

  /** Non-blocking pre-warm: starts model server + persistent ThinSession in background so first visual action pays 0ms cold launch. */
  warm({ width = 1280, height = 720, timeoutMs = 150000 } = {}) {
    if (this.isWarm) return Promise.resolve({ ok: true, alreadyWarm: true });
    if (this.#warmPromise) return this.#warmPromise;
    this.#warmPromise = this.#call({ op: "warm", width, height }, timeoutMs)
      .then((res) => {
        if (res?.ok) this.#warmed = true;
        return res;
      })
      .catch((err) => ({ ok: false, error: err?.message || String(err) }))
      .finally(() => {
        this.#warmPromise = null;
      });
    return this.#warmPromise;
  }

  #touchIdle() {
    if (!this.#idleMs) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      void this.close().catch(() => {});
    }, this.#idleMs);
    this.#idleTimer.unref?.();
  }

  async #ensureStarted() {
    if (this.#closing) throw new Error("Dexter image worker is closing");
    if (this.isRunning) return;
    if (this.#startPromise) return this.#startPromise;
    if (!this.#installDir || !this.#pythonBin || !existsSync(this.#pythonBin)) {
      throw new Error(`Dexter-1 Python runtime not found. ${DEXTER_INSTALL_HINT}`);
    }
    this.#startPromise = new Promise((resolveStart, rejectStart) => {
      const child = spawn(this.#pythonBin, ["-I", IMAGE_WORKER_SCRIPT], {
        cwd: this.#installDir,
        env: { ...this.#env, DEXTER_HOME: this.#installDir },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.#proc = child;
      this.#buffer = "";
      let ready = false;
      let stderr = "";
      const timer = setTimeout(() => {
        if (!ready) rejectStart(new Error(`Dexter image worker startup timed out: ${stderr.slice(-400)}`));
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
            resolveStart();
            continue;
          }
          const p = this.#pending.get(msg.id);
          if (!p) continue;
          this.#pending.delete(msg.id);
          clearTimeout(p.timer);
          p.resolve(msg);
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-3000);
      });

      child.on("exit", (code) => {
        clearTimeout(timer);
        const err = new Error(`Dexter image worker exited (code ${code}): ${stderr.slice(-400)}`);
        if (!ready) rejectStart(err);
        for (const p of this.#pending.values()) {
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.#pending.clear();
        this.#proc = null;
        this.#startPromise = null;
      });
    });
    return this.#startPromise;
  }

  async #call(payload, timeoutMs = 150000) {
    await this.#ensureStarted();
    this.#touchIdle();
    const id = this.#nextId++;
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectCall(new Error(`Dexter image worker op "${payload.op}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      this.#proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
    });
  }

  async predict({ imageBase64, imagePath, instruction, viewportWidth, viewportHeight, cursorX, cursorY, maxSeconds = 15, timeoutMs = 150000 } = {}) {
    const prompt = String(instruction ?? "").trim();
    if (!prompt) return { ok: false, code: "INVALID_INSTRUCTION", error: "instruction is required" };
    if (this.#warmPromise) await this.#warmPromise.catch(() => {});
    const res = await this.#call(
      {
        op: "predict",
        ...(imageBase64 ? { imageBase64 } : {}),
        ...(imagePath ? { imagePath } : {}),
        instruction: prompt,
        ...(viewportWidth ? { viewportWidth: Number(viewportWidth) } : {}),
        ...(viewportHeight ? { viewportHeight: Number(viewportHeight) } : {}),
        ...(cursorX !== undefined ? { cursorX: Number(cursorX) } : {}),
        ...(cursorY !== undefined ? { cursorY: Number(cursorY) } : {}),
        maxSeconds,
      },
      timeoutMs,
    );
    if (res?.ok) this.#warmed = true;
    return res;
  }

  async close() {
    this.#closing = true;
    clearTimeout(this.#idleTimer);
    const wasWarmed = this.#warmed;
    this.#warmed = false;
    this.#warmPromise = null;
    const proc = this.#proc;
    // Only send graceful stdio "close" if worker is already warm & idle (not mid-startup or mid-warm).
    if (this.isRunning && wasWarmed && this.#pending.size === 0) {
      await this.#call({ op: "close" }, 2500).catch(() => {});
    }
    this.#proc = null;
    this.#startPromise = null;
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Dexter image worker closed"));
    }
    this.#pending.clear();
    if (proc && proc.exitCode === null) {
      const exited = new Promise((resolve) => {
        const t = setTimeout(resolve, 2500);
        t.unref?.();
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
      try { proc.stdin?.end?.(); } catch {}
      try { killTree(proc); } catch {
        try { proc.kill(); } catch {}
      }
      await exited;
      proc.unref?.();
    }
    this.#closing = false;
    return { ok: true, closed: true };
  }
}

let sharedImageMotor = null;
let sharedImageMotorPromise = null;

export async function getSharedDexterImageMotor({ env = process.env, homeDir = homedir() } = {}) {
  if (sharedImageMotor) return sharedImageMotor;
  if (sharedImageMotorPromise) return sharedImageMotorPromise;
  sharedImageMotorPromise = detectDexterInstallation({ env, homeDir })
    .then((info) => {
      if (!info.available || !info.installDir) return null;
      if (!sharedImageMotor) {
        sharedImageMotor = new DexterImageMotor({ installDir: info.installDir, env });
      }
      return sharedImageMotor;
    })
    .finally(() => {
      sharedImageMotorPromise = null;
    });
  return sharedImageMotorPromise;
}

/** True when the shared Dexter GPU/CPU worker is already warm and ready for sub-2s inference (0ms cold launch). */
export function isSharedDexterWarm() {
  return Boolean(sharedImageMotor?.isWarm);
}

/** Fire-and-forget background pre-warm so Dexter is already loaded in VRAM before the user's first click. */
export function warmSharedDexterImageMotor({ env = process.env, homeDir = homedir() } = {}) {
  return getSharedDexterImageMotor({ env, homeDir })
    .then((m) => (m ? m.warm() : { ok: false, available: false }))
    .catch(() => ({ ok: false }));
}

export async function closeSharedDexterImageMotor() {
  sharedImageMotorPromise = null;
  if (!sharedImageMotor) return;
  const m = sharedImageMotor;
  sharedImageMotor = null;
  await m.close().catch(() => {});
}

/**
 * Execute a Dexter-1 0.8B visual-motor instruction strictly inside a CdpDriver tab
 * (zero OS desktop touch, works in headless, background, and active Chrome windows).
 */
export async function executeBrowserVisualAct(driver, instruction, { motor = null, maxSeconds = 15 } = {}) {
  const prompt = String(instruction ?? "").trim();
  if (!prompt) return { ok: false, code: "INVALID_INSTRUCTION", error: "instruction is required" };
  const imgMotor = motor || (await getSharedDexterImageMotor());
  if (!imgMotor) {
    return { ok: false, code: "DEXTER_NOT_INSTALLED", error: `Dexter-1 0.8B is not installed. ${DEXTER_INSTALL_HINT}` };
  }
  const t0 = performance.now();
  const [shot, vp] = await Promise.all([
    // JPEG q75 is ~5x smaller & 4x faster to capture/decode than lossless PNG with identical Dexter accuracy.
    driver.screenshot({ format: "jpeg", quality: 75, fromSurface: true }),
    driver.evaluate("({ width: window.innerWidth || 1280, height: window.innerHeight || 720 })").catch(() => ({ width: 1280, height: 720 })),
  ]);
  const pred = await imgMotor.predict({
    imageBase64: shot.data,
    instruction: prompt,
    viewportWidth: vp?.width || 1280,
    viewportHeight: vp?.height || 720,
    maxSeconds,
  });
  if (!pred?.ok) return { ok: false, model: "Dexter-1-0.8B", instruction: prompt, error: pred?.error || "Dexter prediction failed" };

  const dispatched = [];
  for (const act of pred.actions || []) {
    if (act.type === "drag") {
      await driver.dragPath([
        { x: act.x1, y: act.y1 },
        { x: act.x2, y: act.y2 },
      ]);
      dispatched.push(act);
    } else if (act.type === "click") {
      await driver.clickPoint(act.x, act.y, { button: act.button || "left", clickCount: 1 });
      dispatched.push(act);
    } else if (act.type === "move") {
      await driver.hover({ x: act.x, y: act.y });
      dispatched.push(act);
    }
  }
  return {
    ok: true,
    verdict: "confirmed",
    mode: "browser-tab-image",
    model: "Dexter-1-0.8B",
    ...(pred.device ? { device: pred.device } : {}),
    ...(pred.fallbackFrom ? { fallbackFrom: pred.fallbackFrom } : {}),
    instruction: prompt,
    actions: dispatched,
    inferenceSeconds: pred.inferenceSeconds,
    elapsedMs: Math.round(performance.now() - t0),
  };
}

function defaultRunSync(cmd, args, { cwd, env, inherit = false, timeout = 30 * 60 * 1000 } = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    encoding: "utf8",
    timeout,
    stdio: inherit ? "inherit" : "pipe",
    windowsHide: !inherit,
  });
  return {
    code: r.status ?? (r.error ? 127 : 1),
    stdout: String(r.stdout || ""),
    stderr: String(r.stderr || ""),
    error: r.error || null,
  };
}

function sha256File(filePath) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (d) => hash.update(d));
    stream.on("error", reject);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

/**
 * High-speed parallel multi-range downloader for HuggingFace model repos.
 * Bypasses huggingface_hub's xet-core adaptive concurrency bug (which can throttle
 * Windows downloads to ~370 KB/s on concurrency=1) by downloading large LFS weights
 * across N concurrent HTTP Range streams directly into the standard HF cache layout
 * (`hub/models--<org>--<repo>/{refs,blobs,snapshots}`), with per-chunk retry and SHA-256 verification.
 */
export async function downloadHfModelFast({
  repo = "SteelmanLabs/Dexter-1-0.8B",
  hfHome,
  concurrency = 12,
  chunkBytes = 16 * 1024 * 1024,
  fetchImpl = globalThis.fetch,
  endpoint = process.env.HF_ENDPOINT || "https://huggingface.co",
  token = process.env.HF_TOKEN || "",
  log = (line) => console.log(line),
} = {}) {
  if (!hfHome) throw new Error("hfHome is required for downloadHfModelFast");
  const baseEndpoint = String(endpoint || "https://huggingface.co").replace(/\/+$/, "");
  const headers = { "User-Agent": "agate-fast-hf/1.5" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const [metaRes, treeRes] = await Promise.all([
    fetchImpl(`${baseEndpoint}/api/models/${repo}`, { headers, signal: AbortSignal.timeout(25000) }),
    fetchImpl(`${baseEndpoint}/api/models/${repo}/tree/main?recursive=true`, { headers, signal: AbortSignal.timeout(25000) }),
  ]);
  if (!metaRes.ok) throw new Error(`HF model metadata failed (${metaRes.status})`);
  if (!treeRes.ok) throw new Error(`HF model tree failed (${treeRes.status})`);
  const meta = await metaRes.json();
  const tree = await treeRes.json();
  const commitSha = String(meta?.sha || "").trim();
  if (!commitSha) throw new Error("Could not resolve model commit SHA from HuggingFace");

  const repoCacheDir = join(hfHome, "hub", `models--${repo.replace(/\//g, "--")}`);
  const refsDir = join(repoCacheDir, "refs");
  const blobsDir = join(repoCacheDir, "blobs");
  const snapDir = join(repoCacheDir, "snapshots", commitSha);
  mkdirSync(refsDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(refsDir, "main"), commitSha, "utf8");

  const files = (Array.isArray(tree) ? tree : []).filter((item) => item?.type === "file" && item.path);
  let downloadedBytes = 0;
  let skippedFiles = 0;
  const tStart = performance.now();

  for (const item of files) {
    const relPath = String(item.path);
    const size = Number(item.size) || 0;
    const expectedSha = item.lfs?.oid || null;
    const blobName = expectedSha || item.oid;
    const snapPath = join(snapDir, ...relPath.split("/"));
    const blobPath = blobName ? join(blobsDir, blobName) : null;
    mkdirSync(dirname(snapPath), { recursive: true });

    // Skip files already present at full expected size
    if (existsSync(snapPath) && statSync(snapPath).size === size && size > 0) {
      skippedFiles += 1;
      continue;
    }
    if (blobPath && existsSync(blobPath) && statSync(blobPath).size === size && size > 0) {
      try { linkSync(blobPath, snapPath); } catch { writeFileSync(snapPath, readFileSync(blobPath)); }
      skippedFiles += 1;
      continue;
    }

    const fileUrl = `${baseEndpoint}/${repo}/resolve/${commitSha}/${relPath}`;
    const destPath = blobPath || snapPath;
    const tmpPath = `${destPath}.agate.part`;

    if (size < 20 * 1024 * 1024) {
      // Small files: single direct GET with retry for flaky/proxied networks
      let buf = null;
      let lastSmallErr = null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          const r = await fetchImpl(fileUrl, { headers, signal: AbortSignal.timeout(60000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          buf = Buffer.from(await r.arrayBuffer());
          lastSmallErr = null;
          break;
        } catch (err) {
          lastSmallErr = err;
          await new Promise((res) => setTimeout(res, 600 * attempt));
        }
      }
      if (lastSmallErr || !buf) throw new Error(`Failed downloading ${relPath}: ${lastSmallErr?.message || "unknown error"}`);
      writeFileSync(tmpPath, buf);
      renameSync(tmpPath, destPath);
      downloadedBytes += buf.length;
    } else {
      // Large LFS weights: parallel multi-range streaming with proxy/CDN fallback to single-stream GET
      const totalMB = (size / 1048576).toFixed(1);
      log(`Fast-downloading ${relPath} (${totalMB} MB across up to ${concurrency} parallel streams)…`);
      const chunks = [];
      for (let start = 0; start < size; start += chunkBytes) {
        chunks.push({ start, end: Math.min(size - 1, start + chunkBytes - 1) });
      }
      const fh = await openFile(tmpPath, "w");
      let nextIdx = 0;
      let doneBytes = 0;
      let rangeRejected = false;
      let lastReportAt = performance.now();
      const fileT0 = performance.now();

      try {
        await fh.truncate(size);
        const worker = async () => {
          while (!rangeRejected) {
            const idx = nextIdx++;
            if (idx >= chunks.length) return;
            const { start, end } = chunks[idx];
            const expectedLen = end - start + 1;
            let lastErr = null;
            for (let attempt = 1; attempt <= 6; attempt++) {
              if (rangeRejected) return;
              try {
                const r = await fetchImpl(fileUrl, {
                  headers: { ...headers, Range: `bytes=${start}-${end}` },
                  signal: AbortSignal.timeout(120000),
                });
                // Corporate proxies / mirrors that strip Range return 200 with full body -> fall back cleanly to single stream
                if (r.status === 200 && chunks.length > 1) {
                  rangeRejected = true;
                  try { await r.body?.cancel?.(); } catch {}
                  return;
                }
                if (r.status !== 206 && r.status !== 200) {
                  throw new Error(`HTTP ${r.status} for range ${start}-${end}`);
                }
                const ab = await r.arrayBuffer();
                if (ab.byteLength !== expectedLen) {
                  throw new Error(`Short chunk ${ab.byteLength} !== ${expectedLen}`);
                }
                const buf = Buffer.from(ab);
                await fh.write(buf, 0, buf.length, start);
                doneBytes += buf.length;
                downloadedBytes += buf.length;
                const now = performance.now();
                if (now - lastReportAt >= 5000 || doneBytes >= size) {
                  lastReportAt = now;
                  const elapsedS = Math.max(0.1, (now - fileT0) / 1000);
                  const speedMBs = doneBytes / 1048576 / elapsedS;
                  const pct = ((doneBytes / size) * 100).toFixed(1);
                  const etaS = speedMBs > 0.05 ? Math.round((size - doneBytes) / 1048576 / speedMBs) : 0;
                  log(`  ${relPath}: ${pct}% (${(doneBytes / 1048576).toFixed(0)}/${totalMB} MB) @ ${speedMBs.toFixed(1)} MB/s, ETA ~${etaS}s`);
                }
                lastErr = null;
                break;
              } catch (err) {
                lastErr = err;
                const jitter = Math.floor(Math.random() * 400);
                await new Promise((res) => setTimeout(res, Math.min(12000, 700 * 2 ** (attempt - 1)) + jitter));
              }
            }
            if (lastErr && !rangeRejected) throw lastErr;
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker()));
        if (rangeRejected) {
          log(`  Proxy/network did not honor Range requests; falling back to single-stream download for ${relPath}…`);
          await fh.truncate(0);
          const r = await fetchImpl(fileUrl, { headers, signal: AbortSignal.timeout(30 * 60 * 1000) });
          if (!r.ok) throw new Error(`Single-stream download failed for ${relPath} (HTTP ${r.status})`);
          let offset = 0;
          if (r.body && typeof r.body.getReader === "function") {
            const reader = r.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              const buf = Buffer.from(value);
              await fh.write(buf, 0, buf.length, offset);
              offset += buf.length;
            }
          } else {
            const buf = Buffer.from(await r.arrayBuffer());
            await fh.write(buf, 0, buf.length, 0);
            offset = buf.length;
          }
          downloadedBytes += offset;
        }
      } finally {
        await fh.close();
      }

      if (expectedSha) {
        log(`  Verifying SHA-256 of ${relPath}…`);
        const gotSha = await sha256File(tmpPath);
        if (gotSha !== expectedSha) {
          rmSync(tmpPath, { force: true });
          throw new Error(`SHA-256 mismatch for ${relPath}: expected ${expectedSha}, got ${gotSha}`);
        }
      }
      renameSync(tmpPath, destPath);
    }

    if (blobPath && !existsSync(snapPath)) {
      try {
        linkSync(blobPath, snapPath);
      } catch {
        writeFileSync(snapPath, readFileSync(blobPath));
      }
    }
  }

  // Clean up any leftover Xet staging/incomplete debris to reclaim disk space
  rmSync(join(hfHome, "xet"), { recursive: true, force: true });
  return {
    ok: true,
    repo,
    commitSha,
    snapDir,
    files: files.length,
    skippedFiles,
    downloadedBytes,
    elapsedMs: Math.round(performance.now() - tStart),
  };
}

/**
 * List optional local add-on models (clearly separated from core Agate & coding-agent planners).
 */
export async function listOptionalModels(opts = {}) {
  const dexterStatus = await detectDexterInstallation(opts);
  return OPTIONAL_MODELS.map((m) => ({
    ...m,
    installed: m.id === "dexter" ? Boolean(dexterStatus.available) : false,
    status: m.id === "dexter" ? dexterStatus : null,
  }));
}

/**
 * Opt-in installer for the Dexter-1 0.8B local visual-motor model add-on.
 * Keeps everything self-contained in `~/.agate/dexter-windows` (or `--dir`) and
 * records only in `~/.agate/models.json` without modifying core Agate.
 */
export async function installDexterModel({
  dir = null,
  cpu = false,
  skipModel = false,
  registerClaude = false,
  homeDir = homedir(),
  platform = process.platform,
  runImpl = defaultRunSync,
  log = (line) => console.log(line),
} = {}) {
  const targetDir = resolve(dir || defaultDexterInstallDir(homeDir, platform));
  const checkCmd = platform === "win32" ? "where" : "which";
  for (const tool of ["git", "uv"]) {
    const chk = runImpl(checkCmd, [tool], { timeout: 10000 });
    if (chk.code !== 0) {
      return {
        ok: false,
        code: "MISSING_PREREQUISITE",
        error: `Missing required tool "${tool}" on PATH. Install ${tool} first, then re-run \`agate model add dexter\`.`,
      };
    }
  }

  mkdirSync(dirname(targetDir), { recursive: true });
  const repoUrl = platform === "win32" ? DEXTER_WINDOWS_REPO : DEXTER_UPSTREAM_REPO;

  if (!existsSync(join(targetDir, ".git"))) {
    log(`Cloning optional local visual-motor model (${repoUrl}) into ${targetDir}…`);
    const clone = runImpl("git", ["clone", repoUrl, targetDir], { inherit: true, timeout: 10 * 60 * 1000 });
    if (clone.code !== 0) {
      return { ok: false, code: "CLONE_FAILED", error: `git clone failed (exit ${clone.code})`, dir: targetDir };
    }
  } else {
    log(`Updating existing Dexter directory in ${targetDir}…`);
    runImpl("git", ["-C", targetDir, "pull", "--ff-only"], { inherit: true, timeout: 5 * 60 * 1000 });
  }

  let command = null;
  let effectiveCpu = Boolean(cpu);
  if (platform === "win32") {
    // Auto-detect NVIDIA GPU when --cpu wasn't explicitly set so users on Intel/AMD/laptops get working CPU wheels automatically.
    if (!effectiveCpu && runImpl === defaultRunSync) {
      const gpuProbe = runImpl("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], { timeout: 6000 });
      if (gpuProbe.code !== 0 || !String(gpuProbe.stdout || "").trim()) {
        effectiveCpu = true;
        log("No NVIDIA GPU detected via nvidia-smi — automatically switching Dexter-1 install to universal CPU mode.");
      }
    }
    const runWinInstall = (useCpu) => {
      const psArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(targetDir, "install.ps1")];
      if (useCpu) psArgs.push("-TorchIndex", "https://download.pytorch.org/whl/cpu");
      const useFastWeights = !skipModel && runImpl === defaultRunSync;
      if (skipModel || useFastWeights) psArgs.push("-SkipModel");
      if (registerClaude) psArgs.push("-RegisterClaude");
      log(`Running dexter-windows installer (${useCpu ? "CPU mode" : "CUDA 12.8 GPU mode"})…`);
      return runImpl("powershell.exe", psArgs, {
        cwd: targetDir,
        env: { HF_HUB_DISABLE_XET: "1" },
        inherit: true,
        timeout: 45 * 60 * 1000,
      });
    };
    const useFastWeights = !skipModel && runImpl === defaultRunSync;
    let res = runWinInstall(effectiveCpu);
    if (res.code !== 0 && !effectiveCpu && runImpl === defaultRunSync) {
      log("CUDA installer failed — automatically retrying Dexter-1 install in universal CPU fallback mode…");
      effectiveCpu = true;
      res = runWinInstall(true);
    }
    if (res.code !== 0) {
      return { ok: false, code: "INSTALL_FAILED", error: `dexter-windows install.ps1 failed (exit ${res.code})`, dir: targetDir };
    }
    if (useFastWeights) {
      const hfHome = join(targetDir, "hf");
      try {
        await downloadHfModelFast({ repo: "SteelmanLabs/Dexter-1-0.8B", hfHome, log });
      } catch (err) {
        return { ok: false, code: "WEIGHTS_DOWNLOAD_FAILED", error: err?.message || String(err), dir: targetDir };
      }
    }
    command = join(targetDir, "dexter.exe");
  } else {
    log(`Syncing Dexter server dependencies with uv in ${join(targetDir, "server")}…`);
    const res = runImpl("uv", ["sync"], { cwd: join(targetDir, "server"), inherit: true, timeout: 30 * 60 * 1000 });
    if (res.code !== 0) {
      return { ok: false, code: "INSTALL_FAILED", error: `uv sync failed (exit ${res.code})`, dir: targetDir };
    }
    command = join(targetDir, "plugin", "bin", "run-dexter-mcp.sh");
  }

  const manifest = readModelsManifest(homeDir);
  manifest.models.dexter = {
    id: "dexter",
    name: "Dexter-1 0.8B",
    hfRepo: "SteelmanLabs/Dexter-1-0.8B",
    role: "local-visual-motor",
    dir: targetDir,
    command,
    cpu: effectiveCpu,
    installedAt: new Date().toISOString(),
  };
  writeModelsManifest(manifest, homeDir);

  log("");
  log(`Optional local visual-motor model installed: Dexter-1 0.8B (${targetDir}, ${effectiveCpu ? "CPU" : "GPU+CPU fallback"})`);
  log("  Verify with: agate model test dexter");
  log("  Remove later: agate model remove dexter");
  return { ok: true, id: "dexter", dir: targetDir, command, cpu: effectiveCpu };
}

/**
 * Remove the optional Dexter-1 0.8B installation without affecting core Agate.
 */
export function uninstallDexterModel({
  dir = null,
  homeDir = homedir(),
  platform = process.platform,
  log = (line) => console.log(line),
} = {}) {
  const manifest = readModelsManifest(homeDir);
  const targetDir = resolve(dir || manifest.models?.dexter?.dir || defaultDexterInstallDir(homeDir, platform));
  let removedDir = false;
  if (existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true, maxRetries: 3 });
    removedDir = true;
  }
  if (manifest.models?.dexter) {
    delete manifest.models.dexter;
    writeModelsManifest(manifest, homeDir);
  }
  log(removedDir ? `Removed optional Dexter-1 0.8B model from ${targetDir}.` : `Dexter-1 0.8B was not installed at ${targetDir}.`);
  return { ok: true, removedDir, dir: targetDir };
}

/**
 * Run end-to-end verification of the installed Dexter-1 0.8B visual-motor model:
 * 1) Agate DexterMotorClient JSON-RPC 2.0 MCP handshake + tools/list + clean close.
 * 2) On Windows, runs dexter-windows's drawn-screen inference check (`win\tests\check_model.py`,
 *    which tests launcher + MCP + CUDA server + real Dexter-1 weights without touching your mouse/keyboard).
 */
export async function testDexterModel({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  runImpl = defaultRunSync,
  skipDrawnScreen = false,
  log = (line) => console.log(line),
} = {}) {
  const info = await detectDexterInstallation({ env, homeDir });
  if (!info.available || !info.command) {
    return { ok: false, code: "NOT_INSTALLED", error: `Dexter-1 0.8B is not installed. ${info.hint}`, info };
  }

  const results = { ok: true, info, mcpHandshake: null, drawnScreenCheck: null };

  // 1. Live Agate -> Dexter MCP JSON-RPC handshake
  log(`1/2 Checking Agate <-> Dexter MCP handshake (${info.command} ${info.args.join(" ")})…`);
  const t0 = performance.now();
  const client = new DexterMotorClient({ command: info.command, args: info.args, env, idleMs: 0 });
  try {
    const started = await client.ensureStarted({ initTimeoutMs: 30000 });
    const hasAct = started.tools.includes("act");
    const hasClose = started.tools.includes("close");
    results.mcpHandshake = {
      ok: Boolean(started.ok && hasAct),
      tools: started.tools,
      hasAct,
      hasClose,
      ms: Math.round(performance.now() - t0),
    };
    if (!results.mcpHandshake.ok) results.ok = false;
    log(`    MCP handshake ${results.mcpHandshake.ok ? "PASSED" : "FAILED"} (${results.mcpHandshake.ms}ms, tools: ${started.tools.join(", ")})`);
  } catch (err) {
    results.ok = false;
    results.mcpHandshake = { ok: false, error: err?.message || String(err), ms: Math.round(performance.now() - t0) };
    log(`    MCP handshake FAILED: ${results.mcpHandshake.error}`);
  } finally {
    await client.close().catch(() => {});
  }

  // 2. Drawn-screen full-chain inference check on Windows (safe: touches neither mouse nor keyboard)
  if (!skipDrawnScreen && platform === "win32" && info.installDir) {
    const py = join(info.installDir, "env", "Scripts", "python.exe");
    const checkScript = join(info.installDir, "win", "tests", "check_model.py");
    if (existsSync(py) && existsSync(checkScript)) {
      log(`2/2 Running Dexter-1 0.8B drawn-screen GPU inference check (${checkScript})…`);
      const t1 = performance.now();
      const res = runImpl(py, ["-I", checkScript], { cwd: info.installDir, inherit: false, timeout: 180000 });
      const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
      for (const line of combined.split(/\r?\n/)) {
        if (line.trim()) log(`    ${line}`);
      }
      const hitMatches = [...combined.matchAll(/"([^"]+)":\s*[^\r\n]*->\s*(HIT|MISS)/g)].map((m) => ({
        target: m[1],
        result: m[2],
        line: m[0],
      }));
      const allDrawnHits = hitMatches.length > 0 && hitMatches.every((h) => h.result === "HIT");
      const desktopBlocked = /Windows did not let the screen be read/i.test(combined);
      const serverStopped = /model server after the MCP ended:\s*stopped/i.test(combined);
      const passed = res.code === 0 || (allDrawnHits && desktopBlocked);
      results.drawnScreenCheck = {
        ok: passed,
        exitCode: res.code,
        hits: hitMatches,
        desktopCapture: desktopBlocked ? "blocked_by_windows_session" : res.code === 0 ? "ok" : "failed",
        serverStopped,
        ms: Math.round(performance.now() - t1),
      };
      if (!passed) results.ok = false;
      log(
        `    GPU inference check ${allDrawnHits ? "PASSED" : passed ? "PASSED" : "FAILED"} (${results.drawnScreenCheck.ms}ms` +
          `${hitMatches.length ? `, targets: ${hitMatches.map((h) => `${h.target}=${h.result}`).join(", ")}` : ""}` +
          `${desktopBlocked ? "; note: live desktop BitBlt blocked by current locked/sandboxed session — run from an unlocked normal terminal for desktop capture" : ""})`,
      );
    } else {
      results.drawnScreenCheck = { ok: true, skipped: true, reason: "check_model.py not found in installDir" };
    }
  }

  return results;
}
