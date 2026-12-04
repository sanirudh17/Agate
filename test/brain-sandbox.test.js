import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRAIN_SANDBOX_CONFIG, prepareBrainSandbox, sandboxAgentArgs } from "../src/brains/sandbox.js";

test("the model's folder denies every tool of its own (files, code, the user's MCP servers)", () => {
  // No user MCP servers here: the test must not depend on this machine's OpenCode config.
  const dir = prepareBrainSandbox(path.join(mkdtempSync(path.join(os.tmpdir(), "agate-test-")), "brain"), { mcpNames: [] });
  const cfg = JSON.parse(readFileSync(path.join(dir, "opencode.json"), "utf8"));
  // Everything denied but reading this (empty) folder: OpenCode's free models refuse a request
  // that carries no tool at all. external_directory stays denied, so nothing outside is readable.
  assert.deepEqual(cfg.permission, { "*": "deny", read: "allow" });
  assert.deepEqual(cfg.tools, { "*": false, read: true });
  assert.equal(cfg.permission.external_directory, undefined, "outside the folder falls under * = deny");
  assert.deepEqual(cfg, BRAIN_SANDBOX_CONFIG);
});

test("the bridge runs every model in that folder, never in the project", () => {
  const bridge = readFileSync(new URL("../src/daemon/acp-bridge.js", import.meta.url), "utf8");
  assert.equal((bridge.match(/cwd: sandboxCwd\(\),/g) || []).length, 2);
  assert.doesNotMatch(bridge, /new AcpBrain\(\{[^}]*\n\s+cwd,\n/);
});

test("Antigravity gets its own config folder (no user MCP servers) where a hook denies every tool", () => {
  // No user MCP servers here: the test must not depend on this machine's OpenCode config.
  const dir = prepareBrainSandbox(path.join(mkdtempSync(path.join(os.tmpdir(), "agate-test-")), "brain"), { mcpNames: [] });
  assert.deepEqual(sandboxAgentArgs("antigravity", dir), ["--gemini-dir", path.join(dir, "gemini")]);
  assert.deepEqual(sandboxAgentArgs("opencode", dir), []);
  for (const hooksDir of [path.join(dir, ".agents"), path.join(dir, "gemini", "config")]) {
    const hooks = JSON.parse(readFileSync(path.join(hooksDir, "hooks.json"), "utf8"));
    const group = hooks["agate-no-tools"].PreToolUse[0];
    assert.equal(group.matcher, "*");
    const script = group.hooks[0].command.replace(/^"|"$/g, "");
    assert.match(readFileSync(script, "utf8"), /"decision":"deny"/);
  }
  const bridge = readFileSync(new URL("../src/daemon/acp-bridge.js", import.meta.url), "utf8");
  assert.match(bridge, /sandboxAgentArgs\(providerId, brainCwd\)/);
});

test("codex brain: no user config (MCP servers, plugins, hooks) and its own PC/web tools off", async () => {
  const { buildCliArgs, CODEX_BRAIN_FEATURES_OFF } = await import("../src/brains/cli-agent.js");
  const args = buildCliArgs("codex", "gpt-6-luna", "low", "SANDBOX");
  assert.ok(args.includes("--ignore-user-config"));
  assert.equal(args[args.indexOf("-s") + 1], "read-only");
  for (const f of ["computer_use", "browser_use", "shell_tool", "apps", "plugins", "hooks", "code_mode_host"]) {
    assert.ok(CODEX_BRAIN_FEATURES_OFF.includes(f), f);
    assert.ok(args.includes(`features.${f}=false`), f);
  }
  assert.ok(args.includes('web_search="disabled"'));
  assert.equal(args[args.indexOf("-C") + 1], "SANDBOX");
});

test("codex transcript fallback reads only the agent's last message, never the echoed prompt", async () => {
  const { lastAgentMessage } = await import("../src/brains/cli-agent.js");
  const t = 'model: gpt-6-luna\n--------\nuser\nShapes: {"thought":"short reason","done":true,"summary":"what happened"}\n\ncodex\n{"thought":"go","action":{"tool":"page.click","args":{"elementId":"e3"}}}\ntokens used\n16,177\n';
  assert.equal(lastAgentMessage(t), '{"thought":"go","action":{"tool":"page.click","args":{"elementId":"e3"}}}');
  assert.equal(lastAgentMessage('user\n{"thought":"x","done":true,"summary":"y"}\n'), "");
});

test("cli brain: no reply at all is retried once and then reported with the CLI's own error lines", () => {
  const src = readFileSync(new URL("../src/brains/cli-agent.js", import.meta.url), "utf8");
  assert.ok(src.includes("gave no reply"));
  assert.ok(src.includes("if (!/gave no reply/.test(String(err?.message))) throw err;"));
});

test("codex brain: every prompt says there are no tools; the no-reply error quotes only the CLI's log lines", () => {
  const src = readFileSync(new URL("../src/brains/cli-agent.js", import.meta.url), "utf8");
  assert.ok(src.includes("${stepText}${note}") && /providerId === "codex" \? `[^`]*\$\{CODEX_NO_TOOLS_NOTE\}`/.test(src));
  assert.ok(src.includes('...(this.providerId === "codex" ? ["", CODEX_NO_TOOLS_ANSWER_NOTE] : []),'));
  assert.ok(src.includes("(?:ERROR|WARN|error:|warning:)"));
});

test("a decision missing its closing braces is completed; the step prompt carries today's date", async () => {
  const { extractJson, formatStepUserPrompt, todayLine } = await import("../src/brains/prompt.js");
  assert.deepEqual(extractJson('{"thought":"Find Big Mac","action":{"tool":"page.find","args":{"query":"Big Mac"}}'), { thought: "Find Big Mac", action: { tool: "page.find", args: { query: "Big Mac" } } });
  assert.equal(extractJson('{"thought":"cut off in a string'), null);
  assert.match(todayLine(new Date(2026, 11, 4)), /^TODAY: Friday, December 4, 2026 /);
  assert.match(formatStepUserPrompt({ task: "t", step: 1, tools: "", perception: null, history: [] }), /\nTODAY: /);
});

test("the Codex note turns off Codex's own tools but says the page actions in the decision are how it acts", async () => {
  const { CODEX_NO_TOOLS_NOTE } = await import("../src/brains/cli-agent.js");
  assert.match(CODEX_NO_TOOLS_NOTE, /own tools \(shell, code, files, web search\) are off/);
  assert.match(CODEX_NO_TOOLS_NOTE, /through the page\.\* \/ tabs\.\* actions in your JSON decision/);
});

test("codex transcript: a decision followed by an empty second message is still found", async () => {
  const { lastAgentMessage } = await import("../src/brains/cli-agent.js");
  const t = 'user\n<prompt with {"thought":"example"}>\nwarning: Code Mode is unavailable\ncodex\n{"thought":"Search","action":{"tool":"page.type","args":{"elementId":"@e3","text":"speaker"}}}\ncodex\ntokens used\n4,972\n';
  assert.equal(lastAgentMessage(t), '{"thought":"Search","action":{"tool":"page.type","args":{"elementId":"@e3","text":"speaker"}}}');
});

test("site shortcut: a one-step search URL is shown only on Booking, arXiv and Google Flights; results must name an item", async () => {
  const { siteSearchHint, formatStepUserPrompt, buildDecisionSystemPrompt } = await import("../src/brains/prompt.js");
  assert.match(siteSearchHint("https://www.booking.com/index.html")[0], /searchresults\.html\?ss=<place>&checkin=YYYY-MM-DD/);
  assert.match(siteSearchHint("https://arxiv.org/")[0], /search\/advanced\?advanced=&terms-0-operator=AND/);
  assert.match(siteSearchHint("https://www.google.com/travel/flights/")[0], /travel\/flights\?q=Flights%20from%20<origin>/);
  assert.deepEqual(siteSearchHint("https://www.google.com/search?q=x"), []);
  assert.deepEqual(siteSearchHint("https://www.allrecipes.com/"), []);
  assert.deepEqual(siteSearchHint("not a url"), []);
  const p = formatStepUserPrompt({ task: "t", step: 1, tools: "", perception: { url: "https://arxiv.org/list/cs", elements: [] }, history: [] });
  assert.match(p, /SITE SHORTCUT/);
  const q = formatStepUserPrompt({ task: "t", step: 1, tools: "", perception: { url: "https://github.com/", elements: [] }, history: [] });
  assert.doesNotMatch(q, /SITE SHORTCUT/);
  assert.match(buildDecisionSystemPrompt(), /names at least one specific item/);
});

test("the brain sandbox switches off the user's OpenCode MCP servers by name (both config formats, JSONC), without copying their commands", async () => {
  const { userOpencodeMcpNames, brainSandboxConfig, parseJsonc, BRAIN_SANDBOX_CONFIG } = await import("../src/brains/sandbox.js");
  const jsonc = `{
    // a comment with "quotes" and a url https://x.test/a
    "$schema": "https://opencode.ai/config.json", /* block */
    "mcp": {
      "rea": { "type": "local", "command": ["rea-mcp", "--token=SECRET"], },
      "servers": { "agate": { "type": "local", "command": ["agate", "mcp"] } },
    },
  }`;
  assert.equal(parseJsonc(jsonc).$schema, "https://opencode.ai/config.json");
  assert.equal(parseJsonc("{ not json"), null);
  const files = { [path.join("H", ".config", "opencode", "opencode.jsonc")]: jsonc };
  const read = (f) => { if (f in files) return files[f]; throw new Error("ENOENT"); };
  const names = userOpencodeMcpNames({ env: {}, home: "H", read });
  assert.deepEqual(names.sort(), ["agate", "rea"]);
  const cfg = brainSandboxConfig(names);
  assert.deepEqual(cfg.mcp.rea, { type: "local", command: ["agate-mcp-off"], enabled: false });
  assert.ok(!JSON.stringify(cfg).includes("SECRET"));
  assert.deepEqual(cfg.permission, BRAIN_SANDBOX_CONFIG.permission);
  assert.equal(brainSandboxConfig([]), BRAIN_SANDBOX_CONFIG);
  assert.deepEqual(userOpencodeMcpNames({ env: {}, home: "nowhere", read }), []);
});
