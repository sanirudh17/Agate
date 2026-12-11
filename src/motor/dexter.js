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
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { killTree } from "../core/kill-tree.js";

export const DEXTER_WINDOWS_DEFAULT_URL = "ws://127.0.0.1:8766/ws";
export const DEXTER_UPSTREAM_DEFAULT_URL = "ws://127.0.0.1:8765/ws";
export const DEXTER_INSTALL_HINT =
  process.platform === "win32"
    ? "Install Dexter-1 0.8B for Windows: git clone https://github.com/Pirog17000/dexter-windows && powershell -ExecutionPolicy Bypass -File dexter-windows\\install.ps1 (then set DEXTER_HOME or put dexter.exe on PATH)"
    : "Install Dexter-1 0.8B: https://github.com/Steelman-Labs/dexter (then set DEXTER_SERVER_URL=ws://127.0.0.1:8765/ws or DEXTER_COMMAND)";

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

  // 1. Locate a local Dexter MCP launcher (`dexter.exe` from dexter-windows or explicit DEXTER_COMMAND)
  let command = null;
  let args = ["mcp"];
  if (explicitCmd) {
    command = explicitCmd;
    args = env.DEXTER_ARGS ? String(env.DEXTER_ARGS).split(/\s+/).filter(Boolean) : ["mcp"];
  } else {
    const homeCandidates = [
      explicitHome && join(explicitHome, "dexter.exe"),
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
      serverUrl,
      serverReachable,
      model: "Dexter-1-0.8B",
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
