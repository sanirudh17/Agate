import { spawn } from "node:child_process";
import { killTree } from "../core/kill-tree.js";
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

/**
 * The agent's own last message in a Codex transcript ("codex" line … "tokens used"), never the echoed
 * prompt, whose example JSON must not pass for a decision. "" when there is none.
 */
export function lastAgentMessage(transcript) {
  const lines = String(transcript || "").replace(/\r/g, "").split("\n");
  // The latest message that says something: Codex sometimes ends with an empty second "codex"
  // message after its decision (then stdout is empty too), which hid the decision.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() !== "codex") continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t === "tokens used" || t === "codex") {
        end = j;
        break;
      }
    }
    const msg = lines.slice(i + 1, end).join("\n").trim();
    if (msg) return msg.slice(0, 4000);
  }
  return "";
}

// `turns`: the brain's set of running turns; Stop (cancelTurn) ends each one's process tree at once
// instead of letting it run on (spending quota, holding the bridge's queue) for up to two minutes.
function runCliTurn({ command, args, stdinText, cwd, timeoutMs = 120000, turns = null }) {
  return new Promise((resolveTurn, rejectTurn) => {
    let cancel = null;
    const resolve = (v) => {
      turns?.delete(cancel);
      resolveTurn(v);
    };
    const reject = (e) => {
      turns?.delete(cancel);
      rejectTurn(e);
    };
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
      killTree(child);
      reject(new BrainError(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    cancel = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      killTree(child);
      reject(new BrainError(`${command} turn cancelled by user`));
    };
    turns?.add(cancel);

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
      // Nothing on stdout (Codex ended its turn without a final message): its transcript is on stderr,
      // where a decision may still be found, and the error then says what happened.
      const reasoning = stdout.trim() ? "" : lastAgentMessage(stderr);
      if (!stdout.trim() && !reasoning) {
        // No reply at all: say what the CLI reported (a dropped stream, a rate limit) instead of "no text".
        // Only the CLI's own log lines ("2026-…Z ERROR …", "error: …"), never the echoed page text.
        const said = stderr.split(/\r?\n/).filter((l) => /^(?:\d{4}-\d\d-\d\dT\S+\s+)?(?:ERROR|WARN|error:|warning:)/.test(l.trim())).slice(-3).join(" | ");
        reject(new BrainError(`${command} gave no reply${said ? `: ${said.slice(0, 300)}` : ""}`));
        return;
      }
      resolve({ text: stdout.trim(), reasoning });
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

// Codex features that act on the PC, the web or other agents (codex 0.173 `codex features list`).
export const CODEX_BRAIN_FEATURES_OFF = [
  "apps", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "computer_use",
  "hooks", "plugins", "remote_plugin", "plugin_sharing", "shell_tool", "unified_exec", "multi_agent",
  "memories", "image_generation", "skill_search", "skill_mcp_dependency_install", "in_app_browser",
  "in_app_local_automation", "goals", "view_image", "worktrees", "tool_suggest",
  "code_mode_host", "code_mode", "collaboration_modes", "sleep_tool", "steer", "incremental_tools",
];

// GPT-6 in Codex keeps a code tool that the lockdown can only disable, not remove; every call to it
// fails, and after a few it ends the turn with no reply. Told up front, it answers at once.
// Worded so the model knows it still acts: "you have no tools" alone made it answer that it could not
// use the browser at all.
export const CODEX_NO_TOOLS_NOTE = "Codex's own tools (shell, code, files, web search) are off in this turn and any call to them fails: do not call one. You act on the page only through the page.* / tabs.* actions in your JSON decision, which Agate carries out. Reply at once with that JSON decision.";
const CODEX_NO_TOOLS_ANSWER_NOTE = "Codex's own tools (shell, code, files, web search) are off in this turn: do not call one. Answer at once from the page text.";

export function buildCliArgs(providerId, model, effort, cwd) {
  switch (providerId) {
    case "claude": {
      const args = ["-p", "--output-format", "text", "--tools", "", "--no-session-persistence"];
      if (model) args.push("--model", model);
      if (effort) args.push("--effort", effort === "xhigh" ? "max" : effort);
      return args;
    }
    case "codex": {
      // Page text is in the prompt, so the model must have nothing to act with: no user config (its
      // MCP servers such as open-computer-use, plugins, hooks), and Codex's own built-in tools off
      // (computer use, browser, shell, apps, plugins, memories). Login still comes from CODEX_HOME.
      const args = ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "--ignore-rules", "--ignore-user-config"];
      for (const f of CODEX_BRAIN_FEATURES_OFF) args.push("-c", `features.${f}=false`);
      args.push("-c", "web_search=\"disabled\"", "-c", "tools.web_search=false");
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
  #turns = new Set();
  // Bumped by Stop: a retry or repair turn of a decision that was stopped never starts.
  #generation = 0;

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
    const note = this.providerId === "codex" ? `\n\n${CODEX_NO_TOOLS_NOTE}` : "";
    const prompt = `${buildDecisionSystemPrompt({ batch: this.batch, product: this.product })}\n\n${stepText}${note}`;
    const args = buildCliArgs(this.providerId, this.model, this.effort, this.cwd);

    const gen = this.#generation;
    const run = (stdinText) => {
      if (gen !== this.#generation) return Promise.reject(new BrainError(`${this.command} turn cancelled by user`));
      return runCliTurn({ command: this.command, args, stdinText, cwd: this.cwd, timeoutMs: this.timeoutMs, turns: this.#turns });
    };
    const turn = () => run(prompt);
    // A turn with no reply at all is usually a dropped stream: one more try before the run fails.
    const first = await turn().catch(async (err) => {
      if (!/gave no reply/.test(String(err?.message))) throw err;
      await new Promise((r) => setTimeout(r, 2000));
      return turn();
    });

    return resolveDecisionWithRepair(
      first,
      (repairPrompt) => run(`${prompt}\n\nPrevious reply:\n${first.text.slice(0, 1200)}\n\n${repairPrompt}`),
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
      ...(this.providerId === "codex" ? ["", CODEX_NO_TOOLS_ANSWER_NOTE] : []),
    ].join("\n");

    const args = buildCliArgs(this.providerId, this.model, this.effort, this.cwd);
    const out = await runCliTurn({
      command: this.command,
      args,
      stdinText: prompt,
      cwd: this.cwd,
      timeoutMs: this.timeoutMs,
      turns: this.#turns,
    });
    return out.text || "(the model returned no text)";
  }

  // Stop: end every running turn's process tree now.
  cancelTurn() {
    this.#generation += 1;
    for (const cancel of [...this.#turns]) cancel();
  }

  async close() {
    this.cancelTurn();
  }
}
