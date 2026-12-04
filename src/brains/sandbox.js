import { mkdirSync, writeFileSync } from "node:fs";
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

export function prepareBrainSandbox(dir = defaultBrainSandboxDir()) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "opencode.json"), `${JSON.stringify(BRAIN_SANDBOX_CONFIG, null, 2)}\n`);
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
