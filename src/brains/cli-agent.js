import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainError } from "../core/errors.js";
import {
  QA_NEEDS_BROWSING_RULE,
  buildDecisionSystemPrompt,
  formatStepUserPrompt,
  resolveDecisionWithRepair,
} from "./prompt.js";

// Isolated empty workspace so CLI brains (Codex / Claude) never waste 10-20s
// scanning project files, loading repo AGENTS.md/CLAUDE.md, or starting MCPs.
const FAST_CLI_CWD = join(tmpdir(), "agate-cli-scratch");
try {
  mkdirSync(FAST_CLI_CWD, { recursive: true });
} catch {}

function runCliTurn({ command, args, stdinText, cwd, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const isWindows = process.platform === "win32";
    const quote = (v) => `"${String(v).replace(/"/g, '\\"')}"`;
    const child = isWindows
      ? spawn([command, ...args].map(quote).join(" "), {
          cwd,
          shell: true,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        })
      : spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch {}
      reject(new BrainError(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(new BrainError(`${command} failed to spawn: ${err.message}`));
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        reject(new BrainError(`${command} exited with code ${code}: ${stderr.trim() || "(no output)"}`));
        return;
      }
      resolve({ text: stdout.trim(), reasoning: "" });
    });

    try {
      child.stdin.write(stdinText);
      child.stdin.end();
    } catch (err) {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(new BrainError(`${command} stdin error: ${err.message}`));
      }
    }
  });
}

function buildCliArgs(providerId, model, effort, cwd) {
  switch (providerId) {
    case "claude": {
      const args = ["-p", "--output-format", "text", "--tools", "", "--no-session-persistence"];
      if (model) args.push("--model", model);
      if (effort) args.push("--effort", effort === "xhigh" ? "max" : effort);
      return args;
    }
    case "codex": {
      const args = ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "--ignore-rules"];
      if (cwd) args.push("-C", cwd);
      if (model) args.push("-m", model);
      if (effort) args.push("-c", `model_reasoning_effort=${effort}`);
      args.push("-");
      return args;
    }
    case "grok": {
      const args = ["-p"];
      if (model) args.push("-m", model);
      return args;
    }
    case "pi": {
      const args = ["-p"];
      if (model) args.push("--model", model);
      return args;
    }
    default: {
      const args = ["-p"];
      if (model) args.push("--model", model);
      return args;
    }
  }
}

/**
 * Local CLI agent brain adapter for BYOS coding agents (Claude Code, Codex, Pi, Grok CLI).
 * Passes each decision/Q&A prompt via stdin with zero external API keys required.
 */
export class CliAgentBrain {
  name = "cli-agent";

  constructor({
    providerId,
    command,
    model = "",
    effort = "low",
    cwd = FAST_CLI_CWD,
    product = "agate",
    batch = true,
    timeoutMs = 120000,
    logger = console,
  }) {
    this.providerId = providerId;
    this.command = command;
    this.model = model;
    this.effort = effort;
    this.cwd = cwd || FAST_CLI_CWD;
    this.product = product;
    this.batch = batch;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.sessionId = `${providerId}-${Date.now().toString(36)}`;
    this.isReady = true;
  }

  async start() {
    this.isReady = true;
    return this;
  }

  async setModel(model) {
    if (model) this.model = model;
    return this.model;
  }

  async setEffort(effort) {
    if (effort) this.effort = effort;
    return this.effort;
  }

  async resetSession({ model, effort } = {}) {
    if (model) this.model = model;
    if (effort) this.effort = effort;
    this.sessionId = `${this.providerId}-${Date.now().toString(36)}`;
    return this.sessionId;
  }

  async decide({ task, perception, observation, history, tools, step }) {
    const current = perception ?? observation;
    const stepText = formatStepUserPrompt({ task, step, tools, perception: current, history });
    const prompt = `${buildDecisionSystemPrompt({ batch: this.batch, product: this.product })}\n\n${stepText}`;
    const args = buildCliArgs(this.providerId, this.model, this.effort, this.cwd);

    const first = await runCliTurn({
      command: this.command,
      args,
      stdinText: prompt,
      cwd: this.cwd,
      timeoutMs: this.timeoutMs,
    });

    return resolveDecisionWithRepair(
      first,
      (repairPrompt) =>
        runCliTurn({
          command: this.command,
          args,
          stdinText: `${prompt}\n\nPrevious reply:\n${first.text.slice(0, 1200)}\n\n${repairPrompt}`,
          cwd: this.cwd,
          timeoutMs: this.timeoutMs,
        }),
      `${this.providerId} CLI (${this.model || "default"})`,
    );
  }

  async ask({ question, pageText, title, url }) {
    const prompt = [
      "Answer the user's question about this web page.",
      "Be concise. Use only the provided page content.",
      QA_NEEDS_BROWSING_RULE,
      "",
      `QUESTION: ${question}`,
      `PAGE: ${title ?? ""} — ${url ?? ""}`,
      "",
      "PAGE TEXT:",
      String(pageText ?? "").slice(0, 24000),
    ].join("\n");

    const args = buildCliArgs(this.providerId, this.model, this.effort, this.cwd);
    const out = await runCliTurn({
      command: this.command,
      args,
      stdinText: prompt,
      cwd: this.cwd,
      timeoutMs: this.timeoutMs,
    });
    return out.text || "(the model returned no text)";
  }

  async close() {}
}
