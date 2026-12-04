import { spawn } from "node:child_process";
import { BrainError } from "../core/errors.js";
import {
  QA_NEEDS_BROWSING_RULE,
  buildDecisionSystemPrompt,
  formatStepUserPrompt,
  resolveDecisionWithRepair,
} from "./prompt.js";

// A provider's short-lived refusal (a burst limit), worth one or two retries.
export const RATE_LIMITED = /usage limit reached|rate.?limit|too many requests|\b429\b|resource.?exhausted|overloaded/i;
export const RATE_LIMIT_WAITS_MS = [5000, 15000];

/**
 * OpenCode ACP speaks newline-delimited JSON-RPC over stdio (verified against
 * `opencode acp` v2.4.0).
 */
export function spawnAcpTransport({
  command = "opencode",
  args = ["acp"],
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const isWindows = process.platform === "win32";
  const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`;
  const child = isWindows
    ? spawn([command, ...args].map(quote).join(" "), {
        cwd,
        env,
        shell: true,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    : spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

  const listeners = new Set();
  const closeListeners = new Set();
  let buffer = "";
  let stderr = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("{")) continue;
      try {
        const message = JSON.parse(line);
        for (const listener of listeners) listener(message);
      } catch {
        /* ignore non-JSON lines */
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-8000);
  });

  // Once the process is gone, writes to its stdin fail only asynchronously ("write after end"), so a
  // request sent then would wait out its whole timeout. Remember it and fail such sends at once.
  let closed = false;
  child.stdin.on("error", () => { closed = true; });
  child.on("exit", (code, signal) => {
    closed = true;
    for (const listener of closeListeners) {
      listener(new Error(`ACP process exited (code ${code}, signal ${signal ?? "none"})`));
    }
  });

  child.on("error", (error) => {
    closed = true;
    for (const listener of closeListeners) listener(error);
  });

  return {
    get stderr() {
      return stderr;
    },
    child,
    get closed() {
      return closed || child.stdin.destroyed || child.stdin.writableEnded;
    },
    send(message) {
      if (closed || child.stdin.destroyed || child.stdin.writableEnded) throw new Error("ACP process exited (transport closed)");
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      closed = true;
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    },
  };
}

export class AcpClient {
  #transport;
  #nextId = 1;
  #pending = new Map();
  #notificationHandlers = new Set();
  #requestHandler = null;

  constructor(transport, { timeoutMs = 180000, logger = console } = {}) {
    this.#transport = transport;
    this.timeoutMs = timeoutMs;
    this.logger = logger;

    transport.onMessage((message) => this.#onMessage(message));
    transport.onClose?.((error) => this.#failAll(error));
  }

  onNotification(handler) {
    this.#notificationHandlers.add(handler);
    return () => this.#notificationHandlers.delete(handler);
  }

  setRequestHandler(handler) {
    this.#requestHandler = handler;
  }

  notify(method, params = {}) {
    try {
      this.#transport.send({ jsonrpc: "2.0", method, params });
    } catch {
      /* transport closed */
    }
  }

  cancelPending(reason = "Cancelled by user") {
    const err = new BrainError(reason);
    for (const [id, pending] of this.#pending.entries()) {
      if (pending.method === "session/prompt") {
        clearTimeout(pending.timer);
        this.#pending.delete(id);
        pending.reject(err);
      }
    }
  }

  request(method, params = {}) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`ACP request ${method} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      this.#pending.set(id, { resolve, reject, timer, method });
      try {
        this.#transport.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  #onMessage(message) {
    if (!message || typeof message !== "object") return;

    if (message.id !== undefined && message.method) {
      void this.#handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new Error(`ACP ${pending.method} failed: ${message.error.message} (${message.error.code})`),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.method) {
      for (const handler of this.#notificationHandlers) {
        try {
          handler(message.method, message.params);
        } catch {
          /* listener errors must not break the protocol */
        }
      }
    }
  }

  async #handleServerRequest(message) {
    let result;
    try {
      if (!this.#requestHandler) throw new Error(`Unsupported client method: ${message.method}`);
      result = await this.#requestHandler(message.method, message.params ?? {});
    } catch (error) {
      this.#transport.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: error.message },
      });
      return;
    }
    this.#transport.send({ jsonrpc: "2.0", id: message.id, result: result ?? {} });
  }

  #failAll(error) {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }

  close() {
    this.#transport.close();
  }
}

const EFFORT_RANK_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "default"];

const EFFORT_LABELS = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  default: "Default",
};

/**
 * Normalize ACP `thought_level` / `effort` choices into an ordered list of `{ id, label }`.
 * Drops the redundant `"default"` alias whenever concrete effort stops exist (GOAT pattern),
 * so e.g. `hy4-flash-free` cleanly exposes `[None, High]` and `beam-free` exposes `[Low, Medium, High, XHigh, Max]`.
 */
export function normalizeEffortOptions(rawOptions = []) {
  const seen = new Set();
  const parsed = [];
  for (const item of Array.isArray(rawOptions) ? rawOptions : []) {
    const id = String(typeof item === "string" ? item : item?.value ?? item?.id ?? "").trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const rawLabel = typeof item === "object" ? item?.name || item?.label : "";
    const label = EFFORT_LABELS[key] || (rawLabel ? String(rawLabel).trim() : id.charAt(0).toUpperCase() + id.slice(1));
    parsed.push({ id, label, _rank: EFFORT_RANK_ORDER.indexOf(key) });
  }
  const concrete = parsed.filter((p) => p.id.toLowerCase() !== "default");
  const list = concrete.length ? concrete : parsed;
  list.sort((a, b) => {
    const ra = a._rank < 0 ? 50 : a._rank;
    const rb = b._rank < 0 ? 50 : b._rank;
    return ra - rb;
  });
  return list.map(({ id, label }) => ({ id, label }));
}

/**
 * Map any requested effort (e.g. saved "low") onto the closest effort actually supported
 * by the active model (e.g. "none" on a [none, high] model like hy4-flash-free),
 * preventing ACP `-32602 Invalid params: effort not found` errors.
 */
export function resolveSupportedEffort(requested, availableIds = []) {
  const avail = (Array.isArray(availableIds) ? availableIds : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (!avail.length) return null;
  const req = String(requested ?? "").trim().toLowerCase();
  if (!req) return null;
  const exact = avail.find((a) => a.toLowerCase() === req);
  if (exact) return exact;

  const concrete = avail.filter((a) => a.toLowerCase() !== "default");
  const pool = concrete.length ? concrete : avail;
  const rankOf = (v) => {
    const idx = EFFORT_RANK_ORDER.indexOf(String(v).toLowerCase());
    return idx >= 0 ? idx : 3;
  };
  const reqRank = rankOf(req);
  let best = pool[0];
  let bestDist = Infinity;
  for (const candidate of pool) {
    const dist = Math.abs(rankOf(candidate) - reqRank);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

/**
 * Real OpenCode ACP brain (defaults to `opencode/deepseek-v4.1-flash-free`).
 * Reuses one ACP session across turns and supports batched action plans.
 */
export class AcpBrain {
  name = "acp";

  #chunks = [];
  #thoughts = [];
  #started = false;
  #startPromise = null;
  #ownsTransport;
  #client = null;
  #sessionId = null;
  #isFreshSession = true;
  #systemPromptSent = false;
  #availableModels = [];
  #effortConfigId = null;
  #availableEfforts = [];
  #availableEffortOptions = [];
  #currentEffort = "";

  constructor({
    command = "opencode",
    args = ["acp"],
    cwd = process.cwd(),
    model = "opencode/deepseek-v4.1-flash-free",
    effort = "",
    product = "agate",
    batch = true,
    vision = false,
    allowTools = false,
    transport = null,
    timeoutMs = 180000,
    logger = console,
  } = {}) {
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.model = model;
    this.effort = effort;
    this.product = product;
    this.batch = batch;
    this.vision = vision;
    this.allowTools = allowTools;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.#ownsTransport = !transport;
    this.transport = transport ?? spawnAcpTransport({ command, args, cwd });
  }

  get sessionId() {
    return this.#sessionId;
  }

  get availableModels() {
    return [...this.#availableModels];
  }

  get availableEfforts() {
    return [...this.#availableEfforts];
  }

  get availableEffortOptions() {
    return this.#availableEffortOptions.map((o) => ({ ...o }));
  }

  get currentEffort() {
    return this.#currentEffort || this.effort || "";
  }

  get isReady() {
    return this.#started && Boolean(this.#sessionId) && !this.transport?.closed;
  }

  get isFreshSession() {
    return this.#started && Boolean(this.#sessionId) && this.#isFreshSession;
  }

  #extractSessionConfig(session) {
    const models = [];
    const seen = new Set();
    const pushModel = (id, label) => {
      const cleanId = String(id ?? "").trim();
      if (!cleanId || seen.has(cleanId)) return;
      seen.add(cleanId);
      models.push({ id: cleanId, label: String(label || cleanId) });
    };
    const configOptions = Array.isArray(session?.configOptions) ? session.configOptions : [];
    let sawEffortConfig = false;
    for (const opt of configOptions) {
      if (opt?.id === "model" || opt?.configId === "model" || opt?.category === "model") {
        for (const choice of opt.options ?? []) {
          if (choice?.value) pushModel(choice.value, choice.name || choice.label || choice.value);
          else if (Array.isArray(choice?.options)) {
            for (const sub of choice.options) {
              if (sub?.value) pushModel(sub.value, sub.name || sub.label || sub.value);
            }
          }
        }
      }
      if (opt?.category === "thought_level" || opt?.id === "effort" || opt?.id === "thought_level") {
        sawEffortConfig = true;
        this.#effortConfigId = opt.id || opt.configId || "effort";
        const rawOpts = opt.options ?? [];
        const vals = rawOpts.map((c) => c?.value).filter(Boolean);
        this.#availableEfforts = vals;
        this.#availableEffortOptions = normalizeEffortOptions(rawOpts);
        if (opt.currentValue) this.#currentEffort = String(opt.currentValue);
      }
    }
    if (configOptions.length > 0 && !sawEffortConfig) {
      this.#effortConfigId = null;
      this.#availableEfforts = [];
      this.#availableEffortOptions = [];
    }
    const rawModels = session?.models?.availableModels ?? session?.models ?? [];
    if (Array.isArray(rawModels)) {
      for (const m of rawModels) {
        if (typeof m === "string") pushModel(m, m);
        else if (m?.modelId || m?.id) pushModel(m.modelId || m.id, m.name || m.label || m.modelId || m.id);
      }
    }
    if (models.length) this.#availableModels = models;
  }

  async #applySessionConfig() {
    if (!this.#client || !this.#sessionId) return;
    // Step 1: Select model FIRST and extract its updated per-model configOptions (e.g. hy4-flash-free -> [none, high])!
    if (this.model) {
      try {
        const modelResp = await this.#client.request("session/set_config_option", {
          sessionId: this.#sessionId,
          configId: "model",
          value: this.model,
        });
        if (modelResp && Array.isArray(modelResp.configOptions)) {
          this.#extractSessionConfig(modelResp);
        }
      } catch (error) {
        this.logger.warn?.(`Could not select ACP model "${this.model}": ${error.message}`);
      }
    }
    // Step 2: Apply effort ONLY after mapping to an option supported by this exact model
    if (this.effort && this.#effortConfigId && this.#availableEfforts.length) {
      const targetEffort = resolveSupportedEffort(this.effort, this.#availableEfforts);
      if (targetEffort) {
        try {
          const effResp = await this.#client.request("session/set_config_option", {
            sessionId: this.#sessionId,
            configId: this.#effortConfigId,
            value: targetEffort,
          });
          this.#currentEffort = targetEffort;
          if (effResp && Array.isArray(effResp.configOptions)) {
            this.#extractSessionConfig(effResp);
          }
        } catch (error) {
          this.logger.warn?.(`Could not set ACP effort "${targetEffort}": ${error.message}`);
        }
      }
    }
  }

  async start() {
    if (this.#started) return this;
    if (this.#startPromise) return this.#startPromise;

    this.#startPromise = (async () => {
      const client = new AcpClient(this.transport, { timeoutMs: this.timeoutMs, logger: this.logger });
      this.#client = client;
      this.transport.onClose?.(() => {
        this.#started = false;
        this.#startPromise = null;
        this.#sessionId = null;
      });

      client.setRequestHandler((method, params) => {
        switch (method) {
          case "session/request_permission": {
            if (!this.allowTools) return { outcome: { outcome: "cancelled" } };
            const options = params.options ?? [];
            const allow =
              options.find((option) => /allow/i.test(option.kind ?? "")) ??
              options.find((option) => /allow|approve|accept|yes/i.test(option.name ?? "")) ??
              options[0];
            if (!allow) return { outcome: { outcome: "cancelled" } };
            return { outcome: { outcome: "selected", optionId: allow.optionId } };
          }
          case "elicitation/create":
            return { action: "decline" };
          case "fs/read_text_file":
            return { content: "" };
          case "fs/write_text_file":
            return {};
          default:
            throw new Error(`Unsupported client method: ${method}`);
        }
      });

      client.onNotification((method, params) => {
        if (method !== "session/update") return;
        if (params?.sessionId !== this.#sessionId) return;
        const update = params.update;
        if (!update) return;

        if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
          this.#chunks.push(update.content.text);
        } else if (update.sessionUpdate === "agent_message" && update.content?.type === "text") {
          this.#chunks.push(update.content.text);
        } else if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text") {
          this.#thoughts.push(update.content.text);
        } else if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
          this.#extractSessionConfig({ configOptions: update.configOptions });
        }
      });

      await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "universal-computer-use-agent", version: "1.0.0" },
      });

      const session = await client.request("session/new", {
        cwd: this.cwd,
        mcpServers: [],
      });
      this.#sessionId = session.sessionId;
      this.#isFreshSession = true;
      this.#extractSessionConfig(session);
      await this.#applySessionConfig();

      this.#started = true;
      return this;
    })();

    return this.#startPromise;
  }

  async setModel(model) {
    if (!model || model === this.model) return this.model;
    this.model = model;
    if (this.#started && this.#client && this.#sessionId) {
      await this.#applySessionConfig();
    }
    return this.model;
  }

  async setEffort(effort) {
    if (!effort || effort === this.effort) return this.effort;
    this.effort = effort;
    if (this.#started && this.#client && this.#sessionId) {
      await this.#applySessionConfig();
    }
    return this.effort;
  }

  async resetSession({ model, effort } = {}) {
    await this.start();
    if (model) this.model = model;
    if (effort) this.effort = effort;
    const session = await this.#client.request("session/new", {
      cwd: this.cwd,
      mcpServers: [],
    });
    this.#sessionId = session.sessionId;
    this.#isFreshSession = true;
    this.#extractSessionConfig(session);
    this.#systemPromptSent = false;
    await this.#applySessionConfig();
    return this.#sessionId;
  }

  async #prompt(blocks) {
    await this.start();
    this.#isFreshSession = false;
    this.#chunks = [];
    this.#thoughts = [];
    // Free tiers answer a burst of requests with "usage limit reached" / "rate limit" for a few
    // seconds (OpenCode's free models did, then answered again): wait and try twice more before
    // failing the task. A quota that is really used up still fails, after ~20 s.
    let response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await this.#client.request("session/prompt", {
          sessionId: this.#sessionId,
          prompt: blocks,
        });
        break;
      } catch (err) {
        if (attempt >= RATE_LIMIT_WAITS_MS.length || !RATE_LIMITED.test(String(err?.message || err))) throw err;
        await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_WAITS_MS[attempt]));
        this.#chunks = [];
        this.#thoughts = [];
      }
    }
    if (response?.stopReason === "cancelled") {
      throw new BrainError("The ACP agent cancelled the turn");
    }
    if (response?.stopReason === "refusal") {
      throw new BrainError("The ACP agent refused the turn");
    }
    // How the turn was spent, so slow decisions can be told apart: thinking or reading.
    const usage = response?.usage || {};
    this.lastTurn = {
      thinkChars: this.#thoughts.join("").length,
      inputTokens: usage.inputTokens ?? null,
      outputTokens: usage.outputTokens ?? null,
    };
    return {
      text: this.#chunks.join(""),
      reasoning: this.#thoughts.join(""),
    };
  }

  async decide({ task, perception, observation, history, tools, step, images = [] }) {
    const current = perception ?? observation;
    const stepText = formatStepUserPrompt({
      task,
      step,
      tools,
      perception: current,
      history,
    });
    const text = this.#systemPromptSent
      ? `Reply with ONLY one raw JSON decision object.\n\n${stepText}`
      : `${buildDecisionSystemPrompt({ batch: this.batch, product: this.product })}\n\n${stepText}`;

    const blocks = [{ type: "text", text }];
    if (this.vision && current?.screenshot?.data) {
      blocks.push({
        type: "image",
        mimeType: current.screenshot.mimeType ?? "image/jpeg",
        data: current.screenshot.data,
      });
    }
    for (const img of images || []) {
      if (img?.data && img?.mimeType) {
        blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
      }
    }

    const first = await this.#prompt(blocks);
    this.#systemPromptSent = true;

    return resolveDecisionWithRepair(
      first,
      (repairPrompt) => this.#prompt([{ type: "text", text: repairPrompt }]),
      `ACP brain (${this.model ?? "default"})`,
    );
  }

  async ask({ question, pageText, title, url, screenshotBase64, screenshotMimeType = "image/jpeg" }) {
    const sourceRule = screenshotBase64
      ? "Be direct, structured, and accurate. Ground your answer in the page content and attached image (never complain about missing tools)."
      : "Be direct, structured, and accurate. Ground your answer in the provided page/transcript content (never mention screenshots or missing tools).";
    const blocks = [
      {
        type: "text",
        text: [
          "Answer the user's question about this web page or video.",
          sourceRule,
          QA_NEEDS_BROWSING_RULE,
          "",
          `QUESTION: ${question}`,
          `PAGE: ${title ?? ""} — ${url ?? ""}`,
          "",
          "PAGE CONTENT:",
          String(pageText ?? "").slice(0, 28000),
        ].join("\n"),
      },
    ];

    if (screenshotBase64) {
      blocks.push({ type: "image", mimeType: screenshotMimeType, data: screenshotBase64 });
    }

    const answer = await this.#prompt(blocks);
    return answer.text.trim() || "(the model returned no text)";
  }

  cancelTurn() {
    if (this.#client && this.#sessionId) {
      this.#client.notify("session/cancel", { sessionId: this.#sessionId });
      this.#client.cancelPending("Turn cancelled by user");
    }
  }

  async close() {
    if (this.#ownsTransport) this.#client?.close();
  }
}
