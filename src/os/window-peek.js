// Restore a minimized browser window *underneath* the user's apps for one capture, then minimize it
// again. Chromium draws nothing for a minimized window, and restoring it through the extension API
// activates it (it ignores focused:false on restore). Natively, SW_SHOWNOACTIVATE plus HWND_BOTTOM
// restores it without focus and behind every other window, so the user never sees it.
import { spawn } from "node:child_process";

const PS = String.raw`
param([string]$prefix)
Add-Type -Name P -Namespace AgatePeek -MemberDefinition @'
public delegate bool EP(System.IntPtr h, System.IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumWindows(EP f, System.IntPtr l);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(System.IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr a, int x, int y, int cx, int cy, uint f);
'@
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
if ($found -eq [IntPtr]::Zero) { [Console]::Out.WriteLine("NOTFOUND"); exit 0 }
# 0x13 = SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE; HWND_BOTTOM = 1.
[void][AgatePeek.P]::SetWindowPos($found, [IntPtr]1, 0, 0, 0, 0, 0x13)
[void][AgatePeek.P]::ShowWindow($found, 4)
[void][AgatePeek.P]::SetWindowPos($found, [IntPtr]1, 0, 0, 0, 0, 0x13)
[Console]::Out.WriteLine("READY " + [long]$found)
$task = [Console]::In.ReadLineAsync()
[void]$task.Wait(12000)
[void][AgatePeek.P]::ShowWindow($found, 7)
[Console]::Out.WriteLine("DONE")
`;

const ENCODED = (prefix) =>
  Buffer.from(`& {${PS}} -prefix '${String(prefix).replace(/'/g, "''")}'`, "utf16le").toString("base64");

/**
 * Run fn() while the minimized browser window whose title starts with titlePrefix is restored
 * underneath the user's apps. Returns fn's result, or null when it could not be done (not Windows,
 * no such window).
 */
export async function withBrowserWindowUnderneath(titlePrefix, fn) {
  if (process.platform !== "win32" || !String(titlePrefix || "").trim()) return null;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", ENCODED(titlePrefix)], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  let out = "";
  const ready = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 8000);
    child.stdout.on("data", (d) => {
      out += d.toString();
      if (/READY \d+/.test(out)) { clearTimeout(timer); resolve(true); }
      else if (/NOTFOUND/.test(out)) { clearTimeout(timer); resolve(false); }
    });
    child.on("exit", () => { clearTimeout(timer); resolve(/READY/.test(out)); });
  });
  if (!ready) {
    child.kill();
    return null;
  }
  try {
    return await fn();
  } finally {
    // Minimize it again (SW_SHOWMINNOACTIVE) and let the helper exit.
    try { child.stdin.write("done\n"); child.stdin.end(); } catch {}
    await new Promise((r) => { const t = setTimeout(r, 1500); child.on("exit", () => { clearTimeout(t); r(); }); });
  }
}
