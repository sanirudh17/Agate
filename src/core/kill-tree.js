import { spawn } from "node:child_process";

/**
 * End a child process and everything it started. On Windows a model CLI is launched through
 * `cmd.exe /c "opencode acp"`, so `child.kill()` ends only cmd.exe: the real opencode.exe or
 * codex.exe (and the MCP server it loads) kept running, holding memory and, for a timed-out turn,
 * still spending model quota. taskkill /T ends the whole tree.
 */
export function killTree(child, { spawnImpl = spawn, platform = process.platform } = {}) {
  if (!child) return;
  const running = child.exitCode === null && child.signalCode === null;
  if (platform === "win32" && child.pid && running) {
    try {
      const k = spawnImpl("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      k.on?.("error", () => {
        try { child.kill(); } catch { /* ignore */ }
      });
      k.unref?.();
      return;
    } catch {
      /* fall through to a plain kill */
    }
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
}
