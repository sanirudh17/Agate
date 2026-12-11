// Restore a minimized browser window *underneath* the user's apps for one capture, then minimize it
// again. Chromium draws nothing for a minimized window, and restoring it through the extension API
// activates it (it ignores focused:false on restore). Natively, SW_SHOWNOACTIVATE plus HWND_BOTTOM
// restores it without focus and behind every other window, so the user never sees it.
//
// One small PowerShell helper stays loaded (types compiled once) and is reused, so a capture costs
// ~100 ms here instead of ~1-2 s of PowerShell start-up. It exits after 5 idle minutes.
import { spawn } from "node:child_process";

const PS = String.raw`
Add-Type -Name P -Namespace AgatePeek -MemberDefinition @'
public delegate bool EP(System.IntPtr h, System.IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumWindows(EP f, System.IntPtr l);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(System.IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr a, int x, int y, int cx, int cy, uint f);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
'@
[Console]::Out.WriteLine("UP"); [Console]::Out.Flush()
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $cmd, $arg = $line.Split(" ", 2)
  if ($cmd -eq "PEEK") {
    $prefix = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($arg))
    $hit = @{ h = [IntPtr]::Zero }
    [void][AgatePeek.P]::EnumWindows({ param($h, $l)
      if (-not [AgatePeek.P]::IsWindowVisible($h) -or -not [AgatePeek.P]::IsIconic($h)) { return $true }
      $c = New-Object System.Text.StringBuilder 64; [void][AgatePeek.P]::GetClassName($h, $c, 64)
      if ($c.ToString() -ne "Chrome_WidgetWin_1") { return $true }
      $t = New-Object System.Text.StringBuilder 512; [void][AgatePeek.P]::GetWindowText($h, $t, 512)
      if ($t.ToString().StartsWith($prefix)) { $hit.h = $h; return $false }
      return $true
    }, [IntPtr]::Zero)
    $found = $hit.h
    if ($found -eq [IntPtr]::Zero) { [Console]::Out.WriteLine("NOTFOUND") }
    else {
      # 0x13 = SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE; HWND_BOTTOM = 1; 4 = SW_SHOWNOACTIVATE.
      [void][AgatePeek.P]::SetWindowPos($found, [IntPtr]1, 0, 0, 0, 0, 0x13)
      [void][AgatePeek.P]::ShowWindow($found, 4)
      [void][AgatePeek.P]::SetWindowPos($found, [IntPtr]1, 0, 0, 0, 0, 0x13)
      [Console]::Out.WriteLine("READY " + [long]$found)
    }
  } elseif ($cmd -eq "FOCUS") {
    $prefix = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($arg))
    $hit = @{ h = [IntPtr]::Zero }
    [void][AgatePeek.P]::EnumWindows({ param($h, $l)
      if (-not [AgatePeek.P]::IsWindowVisible($h)) { return $true }
      $c = New-Object System.Text.StringBuilder 64; [void][AgatePeek.P]::GetClassName($h, $c, 64)
      if ($c.ToString() -ne "Chrome_WidgetWin_1") { return $true }
      $t = New-Object System.Text.StringBuilder 512; [void][AgatePeek.P]::GetWindowText($h, $t, 512)
      if ($t.ToString().StartsWith($prefix)) { $hit.h = $h; return $false }
      return $true
    }, [IntPtr]::Zero)
    $found = $hit.h
    if ($found -eq [IntPtr]::Zero) { [Console]::Out.WriteLine("NOTFOUND") }
    else {
      if ([AgatePeek.P]::IsIconic($found)) { [void][AgatePeek.P]::ShowWindow($found, 9) } # SW_RESTORE
      [void][AgatePeek.P]::SetForegroundWindow($found)
      [Console]::Out.WriteLine("FOCUSED " + [long]$found)
    }
  } elseif ($cmd -eq "BOTTOM") {
    [void][AgatePeek.P]::SetWindowPos([IntPtr][long]$arg, [IntPtr]1, 0, 0, 0, 0, 0x13)
    [Console]::Out.WriteLine("OK")
  } elseif ($cmd -eq "MIN") {
    [void][AgatePeek.P]::ShowWindow([IntPtr][long]$arg, 7) # SW_SHOWMINNOACTIVE
    [Console]::Out.WriteLine("OK")
  }
  [Console]::Out.Flush()
}
`;

let helper = null;
let queue = Promise.resolve();
let idleTimer = null;
const parkedHandles = new Map(); // handle(string) -> { timer, parkedAt }

async function ensureHelperReady() {
  if (!helper) helper = startHelper();
  const h = helper;
  const ok = await Promise.race([h.up, new Promise((r) => setTimeout(() => r(false), 10000))]);
  if (!ok) return null;
  touchIdle();
  return h;
}

function startHelper() {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(PS, "utf16le").toString("base64")], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const h = { child, buf: "", waiters: [], up: null };
  h.up = new Promise((resolve) => h.waiters.push((line) => resolve(line === "UP")));
  child.stdout.on("data", (d) => {
    h.buf += d.toString();
    let i;
    while ((i = h.buf.indexOf("\n")) >= 0) {
      const line = h.buf.slice(0, i).trim();
      h.buf = h.buf.slice(i + 1);
      if (!line) continue;
      const w = h.waiters.shift();
      if (w) w(line);
    }
  });
  const fail = () => {
    if (helper === h) helper = null;
    for (const w of h.waiters.splice(0)) w("");
  };
  child.on("exit", fail);
  child.on("error", fail);
  // Never keep the MCP server or CLI alive just for this helper.
  child.unref();
  child.stdout.unref?.();
  child.stdin.unref?.();
  return h;
}

function ask(h, line, timeoutMs) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(""), timeoutMs);
    h.waiters.push((reply) => { clearTimeout(t); resolve(reply); });
    try { h.child.stdin.write(line + "\n"); } catch { clearTimeout(t); resolve(""); }
  });
}

function touchIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    try { helper?.child.stdin.end(); } catch {}
    helper = null;
  }, 5 * 60 * 1000);
  idleTimer.unref?.();
}

/**
 * Run fn() while the minimized browser window whose title starts with titlePrefix is restored
 * underneath the user's apps. Returns fn's result, or null when it could not be done (not Windows,
 * no such window).
 */
export function withBrowserWindowUnderneath(titlePrefix, fn) {
  if (process.platform !== "win32" || !String(titlePrefix || "").trim()) return Promise.resolve(null);
  const run = async () => {
    if (!helper) helper = startHelper();
    const h = helper;
    if (!(await Promise.race([h.up, new Promise((r) => setTimeout(() => r(false), 10000))]))) return null;
    touchIdle();
    const reply = await ask(h, `PEEK ${Buffer.from(String(titlePrefix), "utf8").toString("base64")}`, 4000);
    const m = /^READY (\d+)/.exec(reply);
    if (!m) return null;
    try {
      return await fn();
    } finally {
      await ask(h, `MIN ${m[1]}`, 2000);
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

/** Start the helper ahead of time (cheap; it idles out after 5 minutes). */
export function prewarmWindowPeek() {
  if (process.platform !== "win32" || helper) return;
  helper = startHelper();
  touchIdle();
}

/**
 * Park a minimized browser window underneath all user apps (SW_SHOWNOACTIVATE + HWND_BOTTOM)
 * for continuous rendering during an active run, eliminating the 4-peek wall and 0x0 viewport
 * stalls on lazy-loading pages (Maps reviews, infinite lists, dynamic SPAs).
 * Automatically re-minimizes after `leaseMs` (default 60s, max 180s) if not explicitly unparked.
 */
export function parkBrowserWindowUnderneath(titlePrefix, { leaseMs = 60000, existingHandle = null } = {}) {
  if (process.platform !== "win32") return Promise.resolve({ ok: false, reason: "unsupported_platform" });
  const ttl = Math.max(5000, Math.min(180000, Number(leaseMs) || 60000));
  const run = async () => {
    const h = await ensureHelperReady();
    if (!h) return { ok: false, reason: "helper_unavailable" };
    let handle = existingHandle ? String(existingHandle) : null;
    if (handle && parkedHandles.has(handle)) {
      await ask(h, `BOTTOM ${handle}`, 2000);
    } else {
      if (!String(titlePrefix || "").trim()) return { ok: false, reason: "missing_title" };
      const reply = await ask(h, `PEEK ${Buffer.from(String(titlePrefix), "utf8").toString("base64")}`, 4000);
      const m = /^READY (\d+)/.exec(reply);
      if (!m) return { ok: false, reason: "not_found" };
      handle = m[1];
    }
    const prev = parkedHandles.get(handle);
    if (prev?.timer) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      void unparkBrowserWindow(handle).catch(() => {});
    }, ttl);
    timer.unref?.();
    parkedHandles.set(handle, { timer, parkedAt: Date.now() });
    return { ok: true, handle, leaseMs: ttl };
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

/** Re-minimize a previously parked browser window (SW_SHOWMINNOACTIVE). */
export function unparkBrowserWindow(handle) {
  const key = String(handle || "").trim();
  if (!key) return Promise.resolve({ ok: false });
  const prev = parkedHandles.get(key);
  if (prev?.timer) clearTimeout(prev.timer);
  parkedHandles.delete(key);
  if (process.platform !== "win32") return Promise.resolve({ ok: false });
  const run = async () => {
    const h = await ensureHelperReady();
    if (!h) return { ok: false };
    const reply = await ask(h, `MIN ${key}`, 2000);
    return { ok: reply === "OK", handle: key };
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

/** Unpark every currently parked window (used on shutdown or cleanup). */
export async function unparkAllBrowserWindows() {
  const handles = [...parkedHandles.keys()];
  await Promise.all(handles.map((handle) => unparkBrowserWindow(handle).catch(() => {})));
  return { ok: true, count: handles.length };
}

/**
 * Restore and focus a browser window ONLY for explicit human handoff (Take Control on CAPTCHA/2FA/login).
 */
export function bringBrowserWindowToFront(titlePrefix) {
  if (process.platform !== "win32" || !String(titlePrefix || "").trim()) {
    return Promise.resolve({ ok: false, reason: "unsupported_or_empty" });
  }
  const run = async () => {
    const h = await ensureHelperReady();
    if (!h) return { ok: false, reason: "helper_unavailable" };
    const reply = await ask(h, `FOCUS ${Buffer.from(String(titlePrefix), "utf8").toString("base64")}`, 4000);
    const m = /^FOCUSED (\d+)/.exec(reply);
    if (!m) return { ok: false, reason: "not_found" };
    // Clear parked status since the user now owns the foreground window.
    const prev = parkedHandles.get(m[1]);
    if (prev?.timer) clearTimeout(prev.timer);
    parkedHandles.delete(m[1]);
    return { ok: true, handle: m[1] };
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

export function listParkedBrowserWindows() {
  return [...parkedHandles.entries()].map(([handle, meta]) => ({ handle, parkedAt: meta.parkedAt }));
}
