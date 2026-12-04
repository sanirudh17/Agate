import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The model behind the side panel only decides the next steps: it never needs tools of its own.
// Coding agents bring their own (writing files, running code, the user's MCP servers such as a
// database) and use them without asking Agate. With page text in the prompt, a page could get
// them to act on this computer. So every brain runs in an empty folder of its own, never in the
// user's project, where each agent's own configuration turns its tools off:
// - OpenCode: opencode.json denies every permission and disables every tool but "read". OpenCode's
//   free models refuse a request with no tool at all ("Free usage limit reached", even with quota
//   left), so read stays on; it reaches only this empty folder (external_directory is denied).
// - Antigravity (agy): started with its own config folder (`--gemini-dir`), so the user's MCP
//   servers, hooks and rules are not loaded, and a PreToolUse hook there denies every tool call.
//   It also makes its prompt about half the size (26.8k -> 12.4k tokens), so it answers faster.
export const BRAIN_SANDBOX_CONFIG = {
  $schema: "https://opencode.ai/config.json",
  permission: { "*": "deny", read: "allow" },
  tools: { "*": false, read: true },
};

const DENY_REASON = "Agate's model only decides the next step: it has no tools here.";

export function defaultBrainSandboxDir() {
  return path.join(os.tmpdir(), "agate-brain");
}

function writeDenyHooks(dir) {
  mkdirSync(dir, { recursive: true });
  const win = process.platform === "win32";
  const script = path.join(dir, win ? "agate-deny.cmd" : "agate-deny.sh");
  const decision = JSON.stringify({ decision: "deny", reason: DENY_REASON });
  writeFileSync(
    script,
    win ? `@echo off\r\nmore > nul\r\necho ${decision}\r\n` : `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '${decision}'\n`,
    win ? undefined : { mode: 0o755 },
  );
  const hooks = {
    "agate-no-tools": {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `"${script}"`, timeout: 5 }] }],
    },
  };
  writeFileSync(path.join(dir, "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`);
}

// JSON with comments and trailing commas (OpenCode's opencode.jsonc). null when it does not parse.
export function parseJsonc(text) {
  let out = "";
  let inStr = false;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (c === "\\") out += s[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && s[i + 1] === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return null;
  }
}

// The MCP servers the user's own OpenCode config starts (their names only). OpenCode merges that
// config with the sandbox's, so each would start with every brain (about 160 MB here, and slower
// starts) although the brain may call no tool: the sandbox switches each one off by name.
export function userOpencodeMcpNames({ env = process.env, home = os.homedir(), read = (f) => readFileSync(f, "utf8") } = {}) {
  const base = env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, "opencode") : path.join(home, ".config", "opencode");
  const files = [env.OPENCODE_CONFIG, ...["opencode.jsonc", "opencode.json", "config.json"].map((f) => path.join(base, f))].filter(Boolean);
  const names = new Set();
  for (const f of files) {
    let text;
    try {
      text = read(f);
    } catch {
      continue;
    }
    const cfg = parseJsonc(text);
    const mcp = cfg?.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {};
    // OpenCode 1 lists servers by name under "mcp"; OpenCode 2 also under "mcp.servers".
    for (const name of Object.keys(mcp)) if (name !== "servers") names.add(name);
    if (mcp.servers && typeof mcp.servers === "object") for (const name of Object.keys(mcp.servers)) names.add(name);
  }
  return [...names];
}

// Each server switched off with a complete entry: OpenCode drops a partial one ({ enabled: false })
// and starts the server anyway. The command is a placeholder that never runs (the user's own
// command is not copied). This form works in OpenCode 1 and 2 (checked on 2.4.4: no MCP process).
export function brainSandboxConfig(mcpNames = []) {
  if (!mcpNames.length) return BRAIN_SANDBOX_CONFIG;
  return {
    ...BRAIN_SANDBOX_CONFIG,
    mcp: Object.fromEntries(mcpNames.map((n) => [n, { type: "local", command: ["agate-mcp-off"], enabled: false }])),
  };
}

export function prepareBrainSandbox(dir = defaultBrainSandboxDir(), { mcpNames } = {}) {
  mkdirSync(dir, { recursive: true });
  let names = mcpNames;
  if (!names) {
    try {
      names = userOpencodeMcpNames();
    } catch {
      names = [];
    }
  }
  writeFileSync(path.join(dir, "opencode.json"), `${JSON.stringify(brainSandboxConfig(names), null, 2)}\n`);
  // Antigravity reads hooks from the workspace (.agents) and from its config folder's config/.
  writeDenyHooks(path.join(dir, ".agents"));
  writeDenyHooks(path.join(dir, "gemini", "config"));
  return dir;
}

// Extra arguments that keep an agent inside the sandbox's own configuration.
export function sandboxAgentArgs(providerId, dir = defaultBrainSandboxDir()) {
  if (providerId === "antigravity") return ["--gemini-dir", path.join(dir, "gemini")];
  return [];
}
