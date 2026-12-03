import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The model behind the side panel only decides the next steps: it never needs tools of its own.
// Coding agents (OpenCode, Gemini...) bring their own (writing files, running code, the user's
// MCP servers) and use them without asking Agate. With page text in the prompt, a page could get
// them to act on this computer. So every brain runs in an empty folder of its own, where an
// OpenCode config denies every tool, never in the user's project.
export const BRAIN_SANDBOX_CONFIG = {
  $schema: "https://opencode.ai/config.json",
  permission: { "*": "deny" },
  tools: { "*": false },
};

export function prepareBrainSandbox(dir = path.join(os.tmpdir(), "agate-brain")) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "opencode.json"), `${JSON.stringify(BRAIN_SANDBOX_CONFIG, null, 2)}\n`);
  return dir;
}
