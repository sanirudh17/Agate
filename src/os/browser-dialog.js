/**
 * Recovers a browser tab frozen by a native JavaScript alert/confirm/prompt.
 *
 * The extension cannot close a dialog that is already open (CDP Page.enable stalls on the frozen
 * renderer), but on Windows the dialog is an ordinary UIA subtree of the browser window, so its
 * OK/Cancel button can be invoked in the background without focusing the window or moving the mouse.
 */
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = String.raw`
param([string]$Hint, [string]$Accept)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$T = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]
$wins = $A::RootElement.FindAll($T::Children, [System.Windows.Automation.Condition]::TrueCondition)
$btnCond = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Button)
foreach ($w in $wins) {
  $title = [string]$w.Current.Name
  if (-not $title.StartsWith($Hint)) { continue }
  if ($w.Current.ClassName -notlike 'Chrome_WidgetWin*') { continue }
  $buttons = $w.FindAll($T::Descendants, $btnCond)
  $ok = $null; $cancel = $null
  foreach ($b in $buttons) {
    $n = [string]$b.Current.Name
    if ($n -eq 'OK') { $ok = $b } elseif ($n -eq 'Cancel') { $cancel = $b }
  }
  if ($null -eq $ok) { continue }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $box = $walker.GetParent($ok)
  $msg = ''
  for ($i = 0; $i -lt 3 -and $null -ne $box -and -not $msg; $i++) {
    $texts = $box.FindAll($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Text)))
    $parts = @(); foreach ($t in $texts) { $tn = [string]$t.Current.Name; if ($tn -and $tn -ne $title) { $parts += $tn } }
    $msg = ($parts -join ' ').Trim()
    if (-not $msg) { $box = $walker.GetParent($box) }
  }
  $type = if ($null -ne $cancel) { 'confirm' } else { 'alert' }
  $press = if ($Accept -eq '1' -or $null -eq $cancel) { $ok } else { $cancel }
  $press.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
  $result = if ($press -eq $ok) { if ($type -eq 'alert') { 'acknowledged' } else { 'accepted' } } else { 'dismissed' }
  [Console]::Out.Write((@{ handled = $true; type = $type; message = $msg; result = $result } | ConvertTo-Json -Compress))
  exit 0
}
[Console]::Out.Write('{"handled":false}')
`;

let scriptPath = "";
function ensureScript() {
  if (!scriptPath) {
    scriptPath = join(tmpdir(), "agate-browser-dialog-v1.ps1");
    writeFileSync(scriptPath, "﻿" + SCRIPT, "utf8");
  }
  return scriptPath;
}

/**
 * @param {{ tabTitle: string, accept?: boolean, timeoutMs?: number }} opts
 * @returns {Promise<{handled: boolean, type?: string, message?: string, result?: string, error?: string}>}
 */
export function dismissNativeBrowserDialog({ tabTitle, accept = false, timeoutMs = 6000 } = {}) {
  if (process.platform !== "win32") return Promise.resolve({ handled: false, error: "native dialog recovery is Windows-only" });
  // Browser window titles are "<active tab title> and N more pages - Profile - Browser" / "<title> - Browser".
  const hint = String(tabTitle || "").trim().slice(0, 60);
  if (!hint) return Promise.resolve({ handled: false, error: "unknown tab title" });
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ensureScript(), "-Hint", hint, "-Accept", accept ? "1" : "0"],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        try {
          const parsed = JSON.parse(String(stdout || "").trim() || "{}");
          if (parsed && typeof parsed.handled === "boolean") return resolve(parsed);
        } catch {
          /* fall through */
        }
        resolve({ handled: false, error: err?.message || "no dialog found" });
      },
    );
  });
}
