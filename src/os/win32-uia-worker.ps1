[Console]::InputEncoding  = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase

$nativeDll = Join-Path $env:TEMP "universal-cua-native-v79.dll"
$nativeCs = @"
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

// Windows' package debug API: Resume wakes a store app the system suspended (no setting changes).
[ComImport, Guid("F27C3930-8029-4AD1-94E3-3DBA417810C1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAgatePackageDebugSettings {
  int EnableDebugging([MarshalAs(UnmanagedType.LPWStr)] string packageFullName, [MarshalAs(UnmanagedType.LPWStr)] string debuggerCommandLine, IntPtr environment);
  int DisableDebugging([MarshalAs(UnmanagedType.LPWStr)] string packageFullName);
  int Suspend([MarshalAs(UnmanagedType.LPWStr)] string packageFullName);
  int Resume([MarshalAs(UnmanagedType.LPWStr)] string packageFullName);
}

public class UniversalWinInfo {
  public long hwnd;
  public string title;
  public int x;
  public int y;
  public int width;
  public int height;
}

public class UniversalNativeInput {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public INPUTUNION u;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] private static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);

  private static bool dpiInitialized = false;
  public static void EnableDpiAwareness() {
    if (dpiInitialized) return;
    dpiInitialized = true;
    try {
      // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)-4
      if (SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return;
    } catch {}
    try { SetProcessDPIAware(); } catch {}
  }

  public static Rectangle GetFullScreenBounds() {
    EnableDpiAwareness();
    Rectangle b = Screen.PrimaryScreen.Bounds;
    int smW = GetSystemMetrics(0);
    int smH = GetSystemMetrics(1);
    int w = Math.Max(b.Width, smW);
    int h = Math.Max(b.Height, smH);
    return new Rectangle(b.Left, b.Top, w, h);
  }
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", SetLastError = true)]
  private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] private static extern bool IsHungAppWindow(IntPtr hWnd);

  // Orca-grade DWMWA_CLOAKED check: skips windows hidden on other Win11 virtual desktops
  public static bool IsWindowCloaked(IntPtr hWnd) {
    try {
      int cloaked = 0;
      return DwmGetWindowAttribute(hWnd, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0;
    } catch { return false; }
  }

  public static bool IsWindowHung(IntPtr hWnd, uint timeoutMs) {
    IntPtr res;
    if (SendMessageTimeout(hWnd, 0, IntPtr.Zero, IntPtr.Zero, 0x0002, timeoutMs, out res) != IntPtr.Zero) return false;
    return Marshal.GetLastWin32Error() == 1460 || IsHungAppWindow(hWnd);
  }

  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "FindWindowExW")] private static extern IntPtr FindWindowExU(IntPtr parent, IntPtr after, string cls, string title);
  // A UWP app's frame (ApplicationFrameWindow, ApplicationFrameHost) receives its content window
  // (a CoreWindow of the app's own process) only once the shell has shown it. Opened in the
  // background, the app can stay cloaked with the content still a separate top-level window: the frame
  // then holds nothing but its title bar, and UI Automation must read the content window instead.
  public static IntPtr DetachedCoreWindow(IntPtr frame) {
    try {
      if (frame == IntPtr.Zero || GetClassNameSafe(frame) != "ApplicationFrameWindow") return IntPtr.Zero;
      if (FindWindowExU(frame, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null) != IntPtr.Zero) return IntPtr.Zero;
      int len = GetWindowTextLength(frame);
      if (len <= 0) return IntPtr.Zero;
      var sb = new StringBuilder(len + 1);
      GetWindowText(frame, sb, sb.Capacity);
      IntPtr core = FindWindowExU(IntPtr.Zero, IntPtr.Zero, "Windows.UI.Core.CoreWindow", sb.ToString());
      return core != IntPtr.Zero && IsWindowVisible(core) ? core : IntPtr.Zero;
    } catch { return IntPtr.Zero; }
  }

  // A window Agate can drive: shown, or a store app opened in the background whose frame is cloaked
  // while its content window (CoreWindow) is live - asked about either half of that pair.
  public static bool IsLiveAppWindow(IntPtr h) {
    if (IsUsableWindow(h)) return true;
    if (DetachedCoreWindow(h) != IntPtr.Zero) return true;
    try {
      if (h == IntPtr.Zero || GetClassNameSafe(h) != "Windows.UI.Core.CoreWindow" || !IsWindowVisible(h)) return false;
      int len = GetWindowTextLength(h);
      if (len <= 0) return false;
      var sb = new StringBuilder(len + 1);
      GetWindowText(h, sb, sb.Capacity);
      IntPtr frame = FindWindowExU(IntPtr.Zero, IntPtr.Zero, "ApplicationFrameWindow", sb.ToString());
      return frame != IntPtr.Zero && DetachedCoreWindow(frame) != IntPtr.Zero;
    } catch { return false; }
  }

  // The window that holds a store app's UI: its CoreWindow (inside the frame, or still separate).
  public static IntPtr StoreContentWindow(IntPtr h) {
    if (h == IntPtr.Zero) return IntPtr.Zero;
    string cls = GetClassNameSafe(h);
    if (cls == "Windows.UI.Core.CoreWindow") return h;
    if (cls != "ApplicationFrameWindow") return IntPtr.Zero;
    IntPtr child = FindWindowExU(h, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null);
    return child != IntPtr.Zero ? child : DetachedCoreWindow(h);
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern int GetPackageFullName(IntPtr hProcess, ref uint len, StringBuilder name);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")] private static extern IntPtr SendMessageTimeoutU(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
  // A suspended app answers no message at all: not even WM_NULL within the timeout.
  private static bool Unresponsive(IntPtr h, uint ms) { IntPtr r; return SendMessageTimeoutU(h, 0, IntPtr.Zero, IntPtr.Zero, 0x0002, ms, out r) == IntPtr.Zero; }
  // Windows suspends a store app whose window is not on screen (opened in the background, or left
  // behind for a while): its UI tree goes empty and nothing can be read or clicked. Resume it.
  // Only for the app Agate is about to use; returns true when it was suspended and is running again.
  public static bool ResumeIfSuspended(IntPtr h) {
    try {
      IntPtr content = StoreContentWindow(h);
      if (content == IntPtr.Zero || !Unresponsive(content, 80)) return false;
      uint pid = PidOf(content);
      IntPtr proc = OpenProcess(0x1000, false, pid);
      if (proc == IntPtr.Zero) return false;
      string full = null;
      try {
        uint len = 0;
        GetPackageFullName(proc, ref len, null);
        if (len > 0) { var sb = new StringBuilder((int)len); if (GetPackageFullName(proc, ref len, sb) == 0) full = sb.ToString(); }
      } finally { CloseHandle(proc); }
      if (string.IsNullOrEmpty(full)) return false;
      var s = (IAgatePackageDebugSettings)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("B1AEC16F-2383-4852-B0E9-8F0B1DC66B4D")));
      try { if (s.Resume(full) != 0) return false; } finally { Marshal.ReleaseComObject(s); }
      for (int i = 0; i < 20 && Unresponsive(content, 50); i++) Thread.Sleep(25);
      return true;
    } catch { return false; }
  }

  public static string GetClassNameSafe(IntPtr hWnd) {
    try {
      var sb = new StringBuilder(256);
      int n = GetClassName(hWnd, sb, sb.Capacity);
      return n > 0 ? sb.ToString() : "";
    } catch { return ""; }
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFOW { public int cb; public string r, d, t; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, si, so, se; }
  [StructLayout(LayoutKind.Sequential)] struct PROCINFO { public IntPtr hp, ht; public int pid, tid; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOW si, out PROCINFO pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  // Start an app minimized and never activated (SW_SHOWMINNOACTIVE, as cua-driver does), so it can't
  // cover the user's screen or take the keyboard. Returns the pid, or 0 (the caller falls back).
  public static int LaunchQuiet(string exe, string args) {
    var si = new STARTUPINFOW(); si.cb = Marshal.SizeOf(typeof(STARTUPINFOW)); si.flags = 1; si.show = 7;
    var cmd = new StringBuilder("\"" + exe + "\"" + (string.IsNullOrEmpty(args) ? "" : " " + args));
    PROCINFO pi;
    string cwd = null; try { cwd = System.IO.Path.GetDirectoryName(exe); if (!System.IO.Directory.Exists(cwd)) cwd = null; } catch { cwd = null; }
    if (!CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, cwd, ref si, out pi)) return 0;
    CloseHandle(pi.hp); CloseHandle(pi.ht);
    return pi.pid;
  }

  // Put a window behind every other window without activating it (it stays usable for UIA).
  public static void SendToBack(IntPtr h) {
    h = RootOf(h); if (h == IntPtr.Zero) return;
    if (IsIconic(h)) return; // launched minimized: it stays so until Agate needs it
    SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x0013);
  }

  // Silently wake a minimized window behind the user's active app (SW_SHOWNOACTIVATE + HWND_BOTTOM)
  // so Windows UIA controls become drivable in the background without stealing foreground focus!
  public static bool RestoreBackgroundWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero || !IsIconic(hWnd)) return false;
    try {
      ShowWindow(hWnd, 4); // SW_SHOWNOACTIVATE
      SetWindowPos(hWnd, new IntPtr(1), 0, 0, 0, 0, 0x0013); // HWND_BOTTOM | SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE
      // An app that started minimized (Agate launches them that way) has no normal position yet and
      // restores as a sliver at -32000: give it a proper place, still at the bottom and inactive.
      RECT r;
      if (GetWindowRect(hWnd, out r) && (r.Left < -10000 || r.Top < -10000 || (r.Right - r.Left) < 300 || (r.Bottom - r.Top) < 200)) {
        Rectangle wa = Screen.PrimaryScreen.WorkingArea;
        int w = Math.Min(wa.Width, Math.Max(900, wa.Width * 2 / 3)), h = Math.Min(wa.Height, Math.Max(600, wa.Height * 3 / 4));
        SetWindowPos(hWnd, new IntPtr(1), wa.Left + (wa.Width - w) / 2, wa.Top + (wa.Height - h) / 2, w, h, 0x0010); // SWP_NOACTIVATE
      }
      Thread.Sleep(55);
      return true;
    } catch { return false; }
  }

  public static string GetTitleSafe(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "";
    int len = GetWindowTextLength(hWnd);
    if (len <= 0) return "";
    var sb = new StringBuilder(len + 1);
    GetWindowText(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static void Click(int x, int y, uint downFlag, uint upFlag, int clickCount) {
    UniversalDesktopOverlay.ClearPoint(x, y);
    AgateInputLease.Take(); UniversalDesktopOverlay.MarkRealInput(); AgatePresence.MarkInject();
    SetCursorPos(x, y);
    int n = Math.Max(1, Math.Min(3, clickCount));
    var inputs = new INPUT[n * 2];
    for (int i = 0; i < n; i++) {
      inputs[i * 2].type = 0; inputs[i * 2].u.mi.dwFlags = downFlag;
      inputs[i * 2 + 1].type = 0; inputs[i * 2 + 1].u.mi.dwFlags = upFlag;
    }
    SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Hover(int x, int y) {
    AgateInputLease.Take(); UniversalDesktopOverlay.MarkRealInput(); AgatePresence.MarkInject();
    SetCursorPos(x, y);
  }

  public static void SmoothMove(int tx, int ty, int steps) {
    AgateInputLease.Take(); UniversalDesktopOverlay.MarkRealInput(); AgatePresence.MarkInject();
    POINT cur;
    if (!GetCursorPos(out cur)) {
      SetCursorPos(tx, ty);
      return;
    }
    int n = Math.Max(1, Math.Min(8, steps));
    for (int i = 1; i <= n; i++) {
      double t = (double)i / n;
      double ease = 1.0 - Math.Pow(1.0 - t, 3.0);
      int nx = cur.X + (int)Math.Round((tx - cur.X) * ease);
      int ny = cur.Y + (int)Math.Round((ty - cur.Y) * ease);
      SetCursorPos(nx, ny);
      if (i < n) Thread.Sleep(5);
    }
  }

  public static void Wheel(int x, int y, int deltaY) {
    UniversalDesktopOverlay.ClearPoint(x, y);
    AgateInputLease.Take(); UniversalDesktopOverlay.MarkRealInput(); AgatePresence.MarkInject();
    SetCursorPos(x, y);
    var inputs = new INPUT[1];
    inputs[0].type = 0;
    inputs[0].u.mi.dwFlags = 0x0800; // MOUSEEVENTF_WHEEL
    inputs[0].u.mi.mouseData = unchecked((uint)deltaY);
    SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Drag(int x1, int y1, int x2, int y2, int steps) {
    UniversalDesktopOverlay.ClearPoint(x1, y1); UniversalDesktopOverlay.ClearPoint(x2, y2);
    AgateInputLease.Take(); UniversalDesktopOverlay.MarkRealInput(); AgatePresence.MarkInject();
    int count = Math.Max(6, Math.Min(40, steps));
    SetCursorPos(x1, y1);
    Thread.Sleep(40);
    var down = new INPUT[1];
    down[0].type = 0; down[0].u.mi.dwFlags = 0x0002;
    SendInput(1, down, Marshal.SizeOf(typeof(INPUT)));
    try {
    Thread.Sleep(55);
    for (int i = 1; i <= count; i++) {
      double t = (double)i / count;
      double ease = t < 0.5 ? 2.0 * t * t : 1.0 - Math.Pow(-2.0 * t + 2.0, 2.0) / 2.0;
      int cx = x1 + (int)Math.Round((x2 - x1) * ease);
      int cy = y1 + (int)Math.Round((y2 - y1) * ease);
      SetCursorPos(cx, cy);
      Thread.Sleep(11);
    }
    Thread.Sleep(55);
    } finally {
      // Never leave the user's left button held down, whatever happened mid-drag.
      var up = new INPUT[1];
      up[0].type = 0; up[0].u.mi.dwFlags = 0x0004;
      SendInput(1, up, Marshal.SizeOf(typeof(INPUT)));
      AgatePresence.MarkInject();
    }
  }

  public static void TypeUnicode(string text) {
    AgateInputLease.Take(); UniversalDesktopOverlay.MarkRealInput(); AgatePresence.MarkInject();
    var list = new List<INPUT>(text.Length * 2);
    foreach (char c in text) {
      if (c == '\r') continue;
      if (c == '\n' || c == '\t') {
        ushort vk = (ushort)(c == '\n' ? 0x0D : 0x09);
        var kd = new INPUT { type = 1 }; kd.u.ki.wVk = vk; list.Add(kd);
        var ku = new INPUT { type = 1 }; ku.u.ki.wVk = vk; ku.u.ki.dwFlags = 0x0002; list.Add(ku);
        continue;
      }
      var down = new INPUT { type = 1 };
      down.u.ki.wScan = c;
      down.u.ki.dwFlags = 0x0004;
      var up = new INPUT { type = 1 };
      up.u.ki.wScan = c;
      up.u.ki.dwFlags = 0x0004 | 0x0002;
      list.Add(down); list.Add(up);
    }
    if (list.Count > 0) SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    AgatePresence.MarkInject();
  }

  public static void KeyChord(ushort[] mods, ushort vk) {
    AgateInputLease.Take(); UniversalDesktopOverlay.MarkRealInput(); AgatePresence.MarkInject();
    var list = new List<INPUT>();
    foreach (ushort m in mods) {
      var d = new INPUT { type = 1 }; d.u.ki.wVk = m; list.Add(d);
    }
    var kd = new INPUT { type = 1 }; kd.u.ki.wVk = vk; list.Add(kd);
    var ku = new INPUT { type = 1 }; ku.u.ki.wVk = vk; ku.u.ki.dwFlags = 0x0002; list.Add(ku);
    for (int i = mods.Length - 1; i >= 0; i--) {
      var u = new INPUT { type = 1 }; u.u.ki.wVk = mods[i]; u.u.ki.dwFlags = 0x0002; list.Add(u);
    }
    SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    AgatePresence.MarkInject();
  }

  public static List<UniversalWinInfo> ListWindows() {
    var results = new List<UniversalWinInfo>();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd) || IsWindowCloaked(hWnd)) return true;
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      string t = sb.ToString();
      if (t.IndexOf("UniversalAgentDesktopOverlay", StringComparison.OrdinalIgnoreCase) >= 0) return true;
      if (string.Equals(t, "Program Manager", StringComparison.OrdinalIgnoreCase)) return true;
      RECT r;
      GetWindowRect(hWnd, out r);
      results.Add(new UniversalWinInfo {
        hwnd = hWnd.ToInt64(),
        title = t,
        x = r.Left, y = r.Top,
        width = r.Right - r.Left, height = r.Bottom - r.Top
      });
      return true;
    }, IntPtr.Zero);
    return results;
  }

  public static string NormalizeText(string s) {
    if (string.IsNullOrEmpty(s)) return "";
    return s
      .Replace('\u2018', '\'').Replace('\u2019', '\'')
      .Replace('\u201C', '"').Replace('\u201D', '"')
      .Replace('\u2013', '-').Replace('\u2014', '-')
      .Replace('\u00A0', ' ')
      .Trim();
  }

  // Process.GetProcessById walks every process on the machine (5-20 ms each, ~0.5 s for one window
  // search). Ask the process itself for its image path instead: microseconds.
  [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageNameW(IntPtr h, int flags, StringBuilder path, ref int size);
  public static string ProcessNameOf(uint pid) {
    if (pid == 0) return "";
    IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (h != IntPtr.Zero) {
      try {
        var sb = new StringBuilder(1024); int n = sb.Capacity;
        if (QueryFullProcessImageNameW(h, 0, sb, ref n)) return System.IO.Path.GetFileNameWithoutExtension(sb.ToString(0, n));
      } finally { CloseHandle(h); }
    }
    try { using (var p = Process.GetProcessById((int)pid)) return p.ProcessName ?? ""; } catch { return ""; }
  }
  private static string GetProcessNameCached(IntPtr hWnd, Dictionary<uint, string> cache) {
    try {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pid == 0) return "";
      string cached;
      if (cache.TryGetValue(pid, out cached)) return cached;
      string name = ProcessNameOf(pid);
      cache[pid] = name;
      return name;
    } catch {
      return "";
    }
  }

  private static bool IsShellNoiseWindow(string title, string proc) {
    if (string.Equals(title, "Program Manager", StringComparison.OrdinalIgnoreCase)) return true;
    if (title.StartsWith("Jump List", StringComparison.OrdinalIgnoreCase)) return true;
    if (title.IndexOf("AgentCursorOverlay", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    if (title.IndexOf("UniversalAgentDesktopOverlay", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    if (string.Equals(proc, "ShellExperienceHost", StringComparison.OrdinalIgnoreCase)) return true;
    if (string.Equals(proc, "StartMenuExperienceHost", StringComparison.OrdinalIgnoreCase)) return true;
    if (string.Equals(proc, "SearchHost", StringComparison.OrdinalIgnoreCase)) return true;
    return false;
  }

  private static bool IsHostTerminalOrEditor(string proc) {
    if (string.IsNullOrEmpty(proc)) return false;
    string p = proc.ToLowerInvariant();
    return p == "windowsterminal" || p == "openconsole" || p == "cmd" || p == "pwsh" ||
           p == "powershell" || p == "conhost" || p == "code" || p == "cursor" ||
           p == "windsurf" || p == "opencode" || p == "goat";
  }

  private static bool MatchesExpectedProc(string proc, string expectedProcs) {
    if (string.IsNullOrEmpty(expectedProcs)) return true;
    if (string.IsNullOrEmpty(proc)) return false;
    foreach (string part in expectedProcs.Split('|')) {
      string p = part.Trim();
      if (!string.IsNullOrEmpty(p) && string.Equals(proc, p, StringComparison.OrdinalIgnoreCase)) return true;
    }
    return false;
  }

  public static IntPtr FindWindowByTitle(string needle) {
    return FindWindowByTitle(needle, "");
  }

  public static IntPtr FindWindowByTitle(string needle, string expectedProcs) {
    string q = NormalizeText(needle);
    if (string.IsNullOrEmpty(q)) return IntPtr.Zero;
    bool hasProcConstraint = !string.IsNullOrWhiteSpace(expectedProcs);
    var procCache = new Dictionary<uint, string>(32);
    IntPtr exactOnScreen = IntPtr.Zero;
    IntPtr suffixOnScreen = IntPtr.Zero;
    IntPtr appOnScreen = IntPtr.Zero;
    IntPtr terminalOnScreen = IntPtr.Zero;
    IntPtr visibleMin = IntPtr.Zero;
    IntPtr hiddenMatch = IntPtr.Zero;

    EnumWindows((hWnd, lParam) => {
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      string title = NormalizeText(sb.ToString());
      if (title.StartsWith("Jump List", StringComparison.OrdinalIgnoreCase) ||
          title.IndexOf("AgentCursorOverlay", StringComparison.OrdinalIgnoreCase) >= 0) {
        return true;
      }

      bool visible = IsWindowVisible(hWnd) && !IsWindowCloaked(hWnd);
      bool exact = string.Equals(title, q, StringComparison.OrdinalIgnoreCase);
      bool suffix = title.EndsWith(" - " + q, StringComparison.OrdinalIgnoreCase) ||
                    title.EndsWith(" | " + q, StringComparison.OrdinalIgnoreCase);
      bool titleSub = exact || suffix || title.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0;

      string proc = "";
      if (hasProcConstraint) {
        proc = GetProcessNameCached(hWnd, procCache);
        if (!MatchesExpectedProc(proc, expectedProcs)) return true;
        // explorer.exe also owns the taskbar, Task Switching, the desktop and tray popups:
        // "File Explorer" means a folder window (CabinetWClass) only.
        if (string.Equals(proc, "explorer", StringComparison.OrdinalIgnoreCase) &&
            (!string.Equals(GetClassNameSafe(hWnd), "CabinetWClass", StringComparison.Ordinal) ||
             !IsWindowVisible(hWnd))) return true; // Windows keeps a hidden, empty folder window pre-made
        // ApplicationFrameHost hosts multiple Win11 UWP apps (Calculator, Settings, Photos):
        // require exact title match when matched through ApplicationFrameHost.
        if (string.Equals(proc, "ApplicationFrameHost", StringComparison.OrdinalIgnoreCase) && !exact) return true;
        if (!titleSub && !string.Equals(proc, q, StringComparison.OrdinalIgnoreCase)) {
          // Process matched an explicit known alias (e.g. CalculatorApp, Notepad, msedge, chrome, explorer)
          titleSub = true;
        }
      } else {
        if (!titleSub && visible) {
          proc = GetProcessNameCached(hWnd, procCache);
          if (!string.IsNullOrEmpty(proc) &&
              (string.Equals(proc, q, StringComparison.OrdinalIgnoreCase) ||
               proc.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0)) {
            titleSub = true;
          }
        }
      }
      if (!titleSub) return true;

      if (visible && string.IsNullOrEmpty(proc)) {
        proc = GetProcessNameCached(hWnd, procCache);
      }
      if (IsShellNoiseWindow(title, proc)) return true;

      bool isHostTerm = !hasProcConstraint && IsHostTerminalOrEditor(proc) &&
                        !string.Equals(proc, q, StringComparison.OrdinalIgnoreCase) &&
                        q.IndexOf("terminal", StringComparison.OrdinalIgnoreCase) < 0 &&
                        q.IndexOf("code", StringComparison.OrdinalIgnoreCase) < 0;

      if (visible) {
        RECT r;
        GetWindowRect(hWnd, out r);
        if (!IsIconic(hWnd) && r.Left > -10000 && r.Top > -10000 && (r.Right - r.Left) > 80) {
          if (exact && !isHostTerm) {
            exactOnScreen = hWnd;
            return false;
          }
          if (suffix && !isHostTerm && suffixOnScreen == IntPtr.Zero) {
            suffixOnScreen = hWnd;
          } else if (!isHostTerm && appOnScreen == IntPtr.Zero) {
            appOnScreen = hWnd;
          } else if (isHostTerm && terminalOnScreen == IntPtr.Zero) {
            terminalOnScreen = hWnd;
          }
        } else if (visibleMin == IntPtr.Zero && !isHostTerm) {
          visibleMin = hWnd;
        }
      } else if (hiddenMatch == IntPtr.Zero && !isHostTerm) {
        hiddenMatch = hWnd;
      }
      return true;
    }, IntPtr.Zero);

    if (exactOnScreen != IntPtr.Zero) return exactOnScreen;
    if (suffixOnScreen != IntPtr.Zero) return suffixOnScreen;
    if (appOnScreen != IntPtr.Zero) return appOnScreen;
    if (visibleMin != IntPtr.Zero) return visibleMin;
    if (terminalOnScreen != IntPtr.Zero) return terminalOnScreen;
    return hiddenMatch;
  }

  public static long FocusHwnd(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return 0;
    RECT r;
    GetWindowRect(hWnd, out r);
    if (!IsWindowVisible(hWnd) || IsIconic(hWnd) || r.Left < -10000 || r.Top < -10000) {
      ShowWindow(hWnd, 9); // SW_RESTORE
    }
    uint fgPid;
    IntPtr fg = GetForegroundWindow();
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint curTid = GetCurrentThreadId();
    bool attached = false;
    if (fgTid != 0 && fgTid != curTid) {
      attached = AttachThreadInput(curTid, fgTid, true);
    }
    try {
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(curTid, fgTid, false);
    }
    return hWnd.ToInt64();
  }

  public static long FocusWindow(string needle) {
    return FocusWindow(needle, "");
  }

  public static long FocusWindow(string needle, string expectedProcs) {
    IntPtr hWnd = FindWindowByTitle(needle, expectedProcs);
    if (hWnd != IntPtr.Zero) CancelGuard();
    return FocusHwnd(hWnd);
  }

  public static long SetWindowState(string needle, int cmd) {
    IntPtr hWnd = FindWindowByTitle(needle);
    if (hWnd == IntPtr.Zero) return 0;
    ShowWindow(hWnd, cmd);
    return hWnd.ToInt64();
  }

  public static long MoveResizeWindow(string needle, int x, int y, int width, int height) {
    IntPtr hWnd = FindWindowByTitle(needle);
    if (hWnd == IntPtr.Zero) return 0;
    SetWindowPos(hWnd, IntPtr.Zero, x, y, width, height, 0x0004); // SWP_NOZORDER
    return hWnd.ToInt64();
  }

  // ---- Safe action primitives (v24): liveness, hit-testing, background text, foreground swap ----
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
  private static extern IntPtr SendMessageTimeoutText(IntPtr hWnd, uint msg, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
  private static extern IntPtr SendMessageTimeoutBuf(IntPtr hWnd, uint msg, IntPtr wParam, StringBuilder lParam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);

  // A key for a classic Win32 text box (Edit/RichEdit), posted straight to the control: no foreground,
  // no real keyboard. Only for plain keys (no modifiers): their state comes from the real keyboard.
  public static bool PostKeyToEdit(IntPtr edit, ushort vk) {
    if (edit == IntPtr.Zero || !IsWindow(edit)) return false;
    string cls = GetClassNameSafe(edit);
    if (cls != "Edit" && !cls.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase) && !cls.StartsWith("RICHEDIT", StringComparison.Ordinal)) return false;
    uint scan = MapVirtualKey(vk, 0);
    IntPtr down = new IntPtr(1 | (int)(scan << 16));
    IntPtr up = new IntPtr(unchecked((int)(1 | (scan << 16) | 0xC0000000u)));
    if (!PostMessage(edit, 0x0100, new IntPtr(vk), down)) return false;          // WM_KEYDOWN
    if (vk == 0x0D) PostMessage(edit, 0x0102, new IntPtr(0x0D), down);          // WM_CHAR for Enter
    PostMessage(edit, 0x0101, new IntPtr(vk), up);                              // WM_KEYUP
    return true;
  }

  public static IntPtr RootOf(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return IntPtr.Zero;
    IntPtr r = GetAncestor(hWnd, 2); // GA_ROOT
    return r == IntPtr.Zero ? hWnd : r;
  }

  public static uint PidOf(IntPtr hWnd) {
    uint pid = 0;
    if (hWnd != IntPtr.Zero) GetWindowThreadProcessId(hWnd, out pid);
    return pid;
  }

  public static uint ForegroundPid() { return PidOf(GetForegroundWindow()); }

  // A point is safe to click physically only if it lies on the virtual screen and the topmost
  // window under it belongs to the target process — never the user's other apps or the desktop.
  public static bool PointHitsProcess(int x, int y, uint pid) {
    Rectangle vs = SystemInformation.VirtualScreen;
    if (x < vs.Left || y < vs.Top || x >= vs.Right || y >= vs.Bottom) return false;
    UniversalDesktopOverlay.ClearPoint(x, y);
    POINT p; p.X = x; p.Y = y;
    IntPtr h = WindowFromPoint(p);
    if (h == IntPtr.Zero) return false;
    return PidOf(h) == pid || PidOf(RootOf(h)) == pid;
  }

  // Background text entry straight into a Win32 edit control (no focus, no keyboard).
  public static bool SetTextBackground(IntPtr hWnd, string text) {
    IntPtr res;
    return SendMessageTimeoutText(hWnd, 0x000C, IntPtr.Zero, text ?? "", 0x0002, 1500, out res) != IntPtr.Zero; // WM_SETTEXT
  }

  public static string GetTextBackground(IntPtr hWnd) {
    var sb = new StringBuilder(4096);
    IntPtr res;
    SendMessageTimeoutBuf(hWnd, 0x000D, new IntPtr(sb.Capacity), sb, 0x0002, 1500, out res); // WM_GETTEXT
    return sb.ToString();
  }

  public static void PostChars(IntPtr hWnd, string text) {
    foreach (char c in text ?? "") {
      if (c == '\r') continue;
      PostMessage(hWnd, 0x0102, new IntPtr(c == '\n' ? 13 : (int)c), IntPtr.Zero); // WM_CHAR
    }
  }

  // Briefly bring a window forward for input that has no background path, then hand the
  // foreground (and the user's cursor) back. Returns the previous foreground window.
  public static IntPtr BeginForegroundSwap(IntPtr target, out POINT cursor) {
    CancelGuard(); // the agent is deliberately bringing its target forward for real input
    AgateInputLease.Take();
    GetCursorPos(out cursor);
    IntPtr prev = GetForegroundWindow();
    if (target != IntPtr.Zero && RootOf(prev) != RootOf(target)) FocusHwnd(target);
    return prev;
  }

  public static void EndForegroundSwap(IntPtr prev, POINT cursor) {
    SetCursorPos(cursor.X, cursor.Y);
    if (prev != IntPtr.Zero && IsWindow(prev) && RootOf(GetForegroundWindow()) != RootOf(prev)) {
      bool wasMin = IsIconic(prev);
      // Verified hand-back (retries past the foreground lock); a bare SetForegroundWindow can be
      // refused and leave the desktop or another app in front.
      BringToFront(prev);
      if (wasMin) ShowWindow(prev, 6); // keep it minimized if it was
    }
  }

  // Hand the foreground back if a background action made the target app raise itself.
  [DllImport("user32.dll")] private static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

  // Returns true only when the user's window really is in front again.
  public static bool RestoreForegroundIfStolen(IntPtr prev, uint targetPid) {
    if (prev == IntPtr.Zero || !IsWindow(prev)) return false;
    IntPtr now = GetForegroundWindow();
    if (RootOf(now) == RootOf(prev)) return false;
    if (targetPid != 0 && PidOf(now) != targetPid) return false;
    FocusHwnd(prev);
    if (RootOf(GetForegroundWindow()) == RootOf(prev)) return true;
    SwitchToThisWindow(RootOf(prev), true);
    Thread.Sleep(15);
    if (RootOf(GetForegroundWindow()) == RootOf(prev)) return true;
    // Sandboxed (UWP) apps refuse thread attachment. A bare Alt tap counts as user input and lifts
    // the foreground lock; it lands in the app that just grabbed focus (ours), never the user's.
    AgatePresence.MarkInject();
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    AgatePresence.MarkInject();
    SetForegroundWindow(RootOf(prev));
    Thread.Sleep(15);
    return RootOf(GetForegroundWindow()) == RootOf(prev);
  }
  [DllImport("user32.dll")] private static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

  // Visible and not cloaked (minimized counts: it is restored silently before use).
  public static bool IsUsableWindow(IntPtr h) {
    if (h == IntPtr.Zero || !IsWindow(h)) return false;
    if (IsIconic(h)) return true;
    return IsWindowVisible(h) && !IsWindowCloaked(h);
  }

  public static bool IsForeground(IntPtr h) { return h != IntPtr.Zero && RootOf(GetForegroundWindow()) == RootOf(h); }

  // Apps often raise themselves a moment AFTER a background action returns (Explorer after its
  // address box is set, UWP apps after an invoke). Keep watching for a short while on a background
  // thread, even when no further command arrives, and hand the user's window back if the target
  // (or a UWP CoreWindow) took the foreground. A newer guard or an explicit focus cancels it.
  private static int guardGen = 0;
  public static void GuardForeground(IntPtr prev, uint pid, int ms) {
    int gen = Interlocked.Increment(ref guardGen);
    if (prev == IntPtr.Zero || pid == 0) return;
    ArmSentinel(prev, pid, ms);
    var t = new Thread(() => {
      DateTime end = DateTime.UtcNow.AddMilliseconds(ms);
      while (DateTime.UtcNow < end && gen == guardGen) {
        try {
          IntPtr now = GetForegroundWindow();
          if (AgatePresence.SinceUserClickMs() < 700) break; // the user took over
          if (now != IntPtr.Zero && RootOf(now) != RootOf(prev) &&
              (PidOf(now) == pid || GetClassNameSafe(now) == "Windows.UI.Core.CoreWindow")) {
            RestoreForegroundIfStolen(prev, 0);
          }
        } catch {}
        Thread.Sleep(30);
      }
    });
    t.IsBackground = true;
    t.Start();
  }
  public static void CancelGuard() { Interlocked.Increment(ref guardGen); sentinelUntil = DateTime.MinValue; }

  // Instant version of the guard: a WinEvent hook on EVENT_SYSTEM_FOREGROUND fires the moment any
  // window takes the foreground, so a UWP app that activates itself on a UIA Invoke (Calculator,
  // Settings) is sent back within a frame or two instead of at the end of the command.
  // (LockSetForegroundWindow does not stop it: the system activates UWP apps, not the app itself.)
  delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr mod, WinEventProc proc, uint pid, uint tid, uint flags);
  [DllImport("user32.dll")] static extern int GetMessage(out MSGS m, IntPtr h, uint a, uint b);
  [StructLayout(LayoutKind.Sequential)] struct MSGS { public IntPtr h; public uint m; public IntPtr w, l; public uint t; public int x, y; }
  static WinEventProc sentinelProc;
  static Thread sentinelThread;
  static volatile IntPtr sentinelPrev = IntPtr.Zero;
  static volatile uint sentinelPid = 0;
  static DateTime sentinelUntil = DateTime.MinValue;
  public static int SentinelRestores = 0;
  public static string SentinelLog = "";
  public static bool SentinelDebug = !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AGATE_SENTINEL_DEBUG"));
  public static void ArmSentinel(IntPtr prev, uint pid, int ms) {
    if (prev == IntPtr.Zero) return;
    sentinelPrev = RootOf(prev); sentinelPid = pid;
    sentinelUntil = DateTime.UtcNow.AddMilliseconds(ms);
    StartSentinel();
  }
  // Started with the worker, so the hook is already listening when the first command runs.
  public static void StartSentinel() {
    if (sentinelThread != null) return;
    sentinelProc = (hook, ev, hwnd, obj, child, thread, time) => {
      try {
        if (SentinelDebug) SentinelLog += "ev:" + GetClassNameSafe(hwnd) + (DateTime.UtcNow > sentinelUntil ? "(off)" : "") + ";";
        if (DateTime.UtcNow > sentinelUntil || hwnd == IntPtr.Zero) return;
        // The user clicked just now: this switch is theirs. Stop guarding for this command.
        if (AgatePresence.SinceUserClickMs() < 700) { sentinelUntil = DateTime.MinValue; return; }
        IntPtr p = sentinelPrev; IntPtr root = RootOf(hwnd);
        if (p == IntPtr.Zero || root == p || !IsWindow(p)) return;
        string cls = GetClassNameSafe(hwnd);
        uint wp = PidOf(hwnd);
        if ((sentinelPid != 0 && wp == sentinelPid) || cls == "Windows.UI.Core.CoreWindow" || cls == "ApplicationFrameWindow") {
          var sw0 = System.Diagnostics.Stopwatch.StartNew();
          bool okR = false;
          // Fast path: an unassigned key press (0xFF, no app reacts) gives this process foreground
          // rights, then switch straight back. UWP apps refuse thread attachment, so this is what works.
          AgatePresence.MarkInject(); keybd_event(0xFF, 0, 0, UIntPtr.Zero); keybd_event(0xFF, 0, 2, UIntPtr.Zero); AgatePresence.MarkInject();
          SetForegroundWindow(p);
          for (int k = 0; k < 10 && !okR; k++) { if (RootOf(GetForegroundWindow()) == p) okR = true; else Thread.Sleep(2); }
          // The event can arrive a moment before the switch completes: keep checking for ~200 ms.
          for (int i = 0; i < 14 && !okR; i++) {
            okR = RestoreForegroundIfStolen(p, 0);
            if (okR) break;
            IntPtr cur = RootOf(GetForegroundWindow());
            if (i > 2 && cur == p) break;
            Thread.Sleep(15);
          }
          if (SentinelDebug) SentinelLog += "restore=" + okR + "/" + sw0.ElapsedMilliseconds + "ms;";
          if (okR) Interlocked.Increment(ref SentinelRestores);
        }
      } catch {}
    };
    sentinelThread = new Thread(() => {
      SetWinEventHook(3, 3, IntPtr.Zero, sentinelProc, 0, 0, 0x0002); // EVENT_SYSTEM_FOREGROUND, OUTOFCONTEXT|SKIPOWNPROCESS
      MSGS m; while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) {}
    });
    sentinelThread.IsBackground = true;
    sentinelThread.Start();
    // Warm the callback path (JIT) so the first real steal is answered just as fast.
    try { GetClassNameSafe(GetForegroundWindow()); PidOf(GetForegroundWindow()); RootOf(GetForegroundWindow()); } catch {}
  }
  public static bool SentinelActive() { return sentinelPrev != IntPtr.Zero && DateTime.UtcNow <= sentinelUntil && IsWindow(sentinelPrev); }
  public static void SentinelTarget(uint pid) { if (pid != 0) sentinelPid = pid; }
  public static void SentinelTail(int ms) { DateTime t = DateTime.UtcNow.AddMilliseconds(ms); if (sentinelUntil > t) sentinelUntil = t; }

  // An explicit "bring this window forward". Returns true only when Windows really put it in front:
  // SetForegroundWindow can be refused silently (foreground lock), so every step is checked.
  private static bool WaitForeground(IntPtr h, int ms) {
    for (int t = 0; t <= ms; t += 15) { if (IsForeground(h)) return true; Thread.Sleep(15); }
    return false;
  }
  public static bool BringToFront(IntPtr hWnd) {
    IntPtr h = RootOf(hWnd);
    if (h == IntPtr.Zero || !IsWindow(h)) return false;
    CancelGuard();
    if (IsForeground(h)) return true;
    FocusHwnd(h);
    if (WaitForeground(h, 120)) return true;
    SwitchToThisWindow(h, true);
    if (WaitForeground(h, 120)) return true;
    // A synthetic press of an unassigned key (0xFF, no app reacts to it) makes this process the
    // last input source, which lifts the foreground lock without typing into the user's window.
    AgatePresence.MarkInject();
    keybd_event(0xFF, 0, 0, UIntPtr.Zero);
    keybd_event(0xFF, 0, 2, UIntPtr.Zero);
    AgatePresence.MarkInject();
    BringWindowToTop(h);
    SetForegroundWindow(h);
    return WaitForeground(h, 250);
  }
}

// Real input (the one mouse and keyboard) is a shared resource: parallel Agate sessions take turns.
// Held from a session's first physical input until its request ends; waits at most 8 s.
// Is the human using the machine? Windows' last-input time covers everyone's input, so every Agate
// worker writes the time of its own injected input into a small shared block; input newer than that
// is the user's. A polling thread also notices real mouse clicks and the Ctrl+Alt+Esc stop chord.
public static class AgatePresence {
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  static System.IO.MemoryMappedFiles.MemoryMappedFile mmf;
  static System.IO.MemoryMappedFiles.MemoryMappedViewAccessor view;
  static Thread poll;
  static volatile int lastClickTick = 0;
  static volatile int stopTick = 0;
  public static volatile string StopSource = "";

  static void EnsureShared() {
    if (view != null) return;
    try {
      mmf = System.IO.MemoryMappedFiles.MemoryMappedFile.CreateOrOpen("Local\\AgateInjectTick", 16);
      view = mmf.CreateViewAccessor(0, 16);
    } catch {}
  }
  public static void MarkInject() {
    EnsureShared();
    try { if (view != null) view.Write(0, Environment.TickCount); } catch {}
  }
  static int LastInject() { EnsureShared(); try { return view != null ? view.ReadInt32(0) : 0; } catch { return 0; } }

  // Milliseconds since the user's own last input (int.MaxValue when the newest input was Agate's).
  public static int UserIdleMs() {
    var li = new LASTINPUTINFO(); li.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref li)) return int.MaxValue;
    int last = unchecked((int)li.dwTime);
    // Injected input is stamped a little after it is sent: allow 150 ms of slack.
    if (unchecked(last - LastInject()) <= 150) return int.MaxValue;
    return Math.Max(0, unchecked(Environment.TickCount - last));
  }
  public static int SinceUserClickMs() { int t = lastClickTick; return t == 0 ? int.MaxValue : unchecked(Environment.TickCount - t); }

  // Stop is shared by every Agate worker (same block): one press stops all desktop agents.
  public static void RequestStop(string source) {
    int t = Environment.TickCount; if (t == 0) t = 1;
    stopTick = t; StopSource = source;
    EnsureShared(); try { if (view != null) view.Write(4, t); } catch {}
  }
  // A stop holds for 10 s, so an agent issuing one command after another cannot run straight past it.
  public static bool StopActive() {
    int t = stopTick;
    EnsureShared(); try { if (view != null) { int sh = view.ReadInt32(4); if (sh != 0) t = sh; } } catch {}
    return t != 0 && unchecked(Environment.TickCount - t) < 10000;
  }
  // Non-zero from the moment Stop is pressed (pill, Ctrl+Alt+Esc, the side panel) until a new run clears it:
  // unlike StopActive it does not lapse after 10 s, so an agent thinking for longer still sees it.
  public static int StopTick() {
    int t = stopTick;
    EnsureShared(); try { if (view != null) t = view.ReadInt32(4); } catch {}
    return t;
  }
  public static void ClearStop() { stopTick = 0; EnsureShared(); try { if (view != null) view.Write(4, 0); } catch {} }

  public static void Start() {
    if (poll != null) return;
    EnsureShared();
    poll = new Thread(() => {
      while (true) {
        try {
          bool injectedRecently = unchecked(Environment.TickCount - LastInject()) < 200;
          if (!injectedRecently && ((GetAsyncKeyState(0x01) & 0x8001) != 0 || (GetAsyncKeyState(0x02) & 0x8001) != 0 || (GetAsyncKeyState(0x04) & 0x8001) != 0))
            lastClickTick = Environment.TickCount == 0 ? 1 : Environment.TickCount;
          if ((GetAsyncKeyState(0x11) & 0x8000) != 0 && (GetAsyncKeyState(0x12) & 0x8000) != 0 && (GetAsyncKeyState(0x1B) & 0x8001) != 0)
            RequestStop("hotkey");
        } catch {}
        Thread.Sleep(30);
      }
    });
    poll.IsBackground = true;
    poll.Start();
  }
}

public static class AgateInputLease {
  private static Mutex m = null;
  private static bool owned = false;
  public static void Take() {
    try {
      if (owned) return;
      if (m == null) m = new Mutex(false, "Local\\AgateRealInputLease");
      bool got = false;
      try { got = m.WaitOne(8000); } catch (AbandonedMutexException) { got = true; }
      owned = got;
    } catch {}
  }
  public static void ReleaseAll() {
    try { if (owned && m != null) { owned = false; m.ReleaseMutex(); } } catch { owned = false; }
  }
}

internal static class AgateLayered {
  [StructLayout(LayoutKind.Sequential)]
  private struct BLENDFUNCTION { public byte BlendOp; public byte BlendFlags; public byte SourceConstantAlpha; public byte AlphaFormat; }
  [StructLayout(LayoutKind.Sequential)]
  private struct SIZE { public int cx; public int cy; }
  [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
  private static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref UniversalNativeInput.POINT pptDst, ref SIZE psize,
    IntPtr hdcSrc, ref UniversalNativeInput.POINT pptSrc, uint crKey, ref BLENDFUNCTION pblend, uint dwFlags);
  [DllImport("user32.dll", ExactSpelling = true)] private static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll", ExactSpelling = true)] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("gdi32.dll", ExactSpelling = true)] private static extern IntPtr CreateCompatibleDC(IntPtr hDC);
  [DllImport("gdi32.dll", ExactSpelling = true)] private static extern bool DeleteDC(IntPtr hdc);
  [DllImport("gdi32.dll", ExactSpelling = true)] private static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);
  [DllImport("gdi32.dll", ExactSpelling = true)] private static extern bool DeleteObject(IntPtr hObject);

  // True 32-bit premultiplied ARGB compositing.
  public static void Push(IntPtr hwnd, Bitmap bmp, int left, int top) {
    IntPtr screenDc = GetDC(IntPtr.Zero);
    IntPtr memDc = CreateCompatibleDC(screenDc);
    IntPtr hBitmap = IntPtr.Zero, oldBitmap = IntPtr.Zero;
    try {
      hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
      oldBitmap = SelectObject(memDc, hBitmap);
      var size = new SIZE { cx = bmp.Width, cy = bmp.Height };
      var src = new UniversalNativeInput.POINT { X = 0, Y = 0 };
      var dst = new UniversalNativeInput.POINT { X = left, Y = top };
      var blend = new BLENDFUNCTION { BlendOp = 0, BlendFlags = 0, SourceConstantAlpha = 255, AlphaFormat = 1 };
      UpdateLayeredWindow(hwnd, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, 2);
    } finally {
      if (oldBitmap != IntPtr.Zero) SelectObject(memDc, oldBitmap);
      if (hBitmap != IntPtr.Zero) DeleteObject(hBitmap);
      DeleteDC(memDc);
      ReleaseDC(IntPtr.Zero, screenDc);
    }
  }

  public static GraphicsPath RoundedRect(RectangleF r, float radius) {
    var path = new GraphicsPath();
    float d = Math.Min(radius * 2f, Math.Min(r.Width, r.Height));
    path.AddArc(r.X, r.Y, d, d, 180, 90);
    path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
    path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    path.CloseFigure();
    return path;
  }

  public static Font HudFont(float px) {
    try { return new Font("Segoe UI Variable Text", px, FontStyle.Regular, GraphicsUnit.Pixel); } catch {}
    try { return new Font("Segoe UI", px, FontStyle.Regular, GraphicsUnit.Pixel); } catch {}
    return new Font(FontFamily.GenericSansSerif, px, FontStyle.Regular, GraphicsUnit.Pixel);
  }

  public static float DpiScale(Control c) {
    try { using (var g = c.CreateGraphics()) { return Math.Max(1f, g.DpiX / 96f); } } catch { return 1f; }
  }
}

// The status pill: a dark capsule with the agent's pulsing accent dot, who is acting and the current
// step, and a Stop button. It never takes focus (WS_EX_NOACTIVATE, MA_NOACTIVATE); only the visible
// capsule takes clicks, the rest is see-through. The static layer is drawn once per text change and
// each animation frame only repaints the dot.
public class UniversalDesktopPillForm : Form {
  private string text = "Agate working";
  private double phase = 0;
  private DateTime last = DateTime.UtcNow;
  private int anchorX = 0, anchorBottom = 0;
  private Bitmap baseBmp = null, frame = null;
  private string baseKey = "";
  private RectangleF capsule, stopRect;
  private float dotX, dotY, sc = 1f;
  private bool hoverStop = false;
  private readonly System.Windows.Forms.Timer anim;

  public UniversalDesktopPillForm() {
    this.Text = "AgateDesktopPill";
    this.AutoScaleMode = AutoScaleMode.None;
    this.FormBorderStyle = FormBorderStyle.None;
    this.ShowInTaskbar = false;
    this.TopMost = true;
    this.StartPosition = FormStartPosition.Manual;
    this.Bounds = new Rectangle(-400, -400, 10, 10);
    this.anim = new System.Windows.Forms.Timer();
    this.anim.Interval = 50;
    this.anim.Tick += (s, e) => { if (this.Visible) this.Render(); else this.anim.Stop(); };
  }

  protected override bool ShowWithoutActivation { get { return true; } }
  // TOPMOST | TOOLWINDOW | LAYERED | NOACTIVATE (not TRANSPARENT: the capsule takes the Stop click).
  protected override CreateParams CreateParams {
    get { CreateParams cp = base.CreateParams; cp.ExStyle |= 0x08080088; return cp; }
  }
  protected override void WndProc(ref Message m) {
    const int WM_MOUSEACTIVATE = 0x21, WM_NCHITTEST = 0x84, WM_SETCURSOR = 0x20, WM_LBUTTONDOWN = 0x201, WM_MOUSEMOVE = 0x200, WM_MOUSELEAVE = 0x2A3;
    if (m.Msg == WM_MOUSEACTIVATE) { m.Result = new IntPtr(3); return; } // MA_NOACTIVATE
    if (m.Msg == WM_NCHITTEST) {
      int x = unchecked((short)(m.LParam.ToInt64() & 0xFFFF)) - this.Left, y = unchecked((short)((m.LParam.ToInt64() >> 16) & 0xFFFF)) - this.Top;
      m.Result = this.capsule.Contains(x, y) ? new IntPtr(1) : new IntPtr(-1); // HTCLIENT : HTTRANSPARENT
      return;
    }
    if (m.Msg == WM_SETCURSOR) {
      Point p = this.PointToClient(Cursor.Position);
      Cursor.Current = this.stopRect.Contains(p) ? Cursors.Hand : Cursors.Default;
      m.Result = new IntPtr(1); return;
    }
    if (m.Msg == WM_MOUSEMOVE) {
      int x = unchecked((short)(m.LParam.ToInt64() & 0xFFFF)), y = unchecked((short)((m.LParam.ToInt64() >> 16) & 0xFFFF));
      bool h = this.stopRect.Contains(x, y);
      if (h != this.hoverStop) { this.hoverStop = h; this.baseKey = ""; this.Render(); }
      TrackLeave();
    }
    if (m.Msg == WM_MOUSELEAVE) { if (this.hoverStop) { this.hoverStop = false; this.baseKey = ""; this.Render(); } }
    if (m.Msg == WM_LBUTTONDOWN) {
      int x = unchecked((short)(m.LParam.ToInt64() & 0xFFFF)), y = unchecked((short)((m.LParam.ToInt64() >> 16) & 0xFFFF));
      if (this.stopRect.Contains(x, y)) { AgatePresence.RequestStop("pill"); this.SetText("Stopped"); }
      m.Result = IntPtr.Zero; return;
    }
    base.WndProc(ref m);
  }
  [StructLayout(LayoutKind.Sequential)] struct TRACKMOUSEEVENT { public int cbSize; public uint dwFlags; public IntPtr hwnd; public uint hover; }
  [DllImport("user32.dll")] static extern bool TrackMouseEvent(ref TRACKMOUSEEVENT t);
  private void TrackLeave() { var t = new TRACKMOUSEEVENT(); t.cbSize = Marshal.SizeOf(typeof(TRACKMOUSEEVENT)); t.dwFlags = 2; t.hwnd = this.Handle; TrackMouseEvent(ref t); }
  protected override void Dispose(bool disposing) {
    if (disposing) { try { this.anim.Dispose(); } catch {} if (this.baseBmp != null) { this.baseBmp.Dispose(); this.baseBmp = null; } if (this.frame != null) { this.frame.Dispose(); this.frame = null; } }
    base.Dispose(disposing);
  }

  public void SetText(string t) { this.text = string.IsNullOrEmpty(t) ? "Agate working" : t; if (this.Visible) this.Render(); }
  // Anchored at the bottom centre of the target window, so it never covers title bars or tabs.
  public void Place(int centerX, int bottom) { this.anchorX = centerX; this.anchorBottom = bottom; }
  private DateTime holdUntil = DateTime.MinValue;
  public void HoldHidden(int ms) { this.holdUntil = DateTime.UtcNow.AddMilliseconds(ms); this.Conceal(); }
  public void Reveal() {
    if (DateTime.UtcNow < this.holdUntil) return;
    if (!this.Visible) { this.last = DateTime.UtcNow; this.Show(); }
    this.Render();
    if (!this.anim.Enabled) this.anim.Start();
  }
  public void Conceal() { this.anim.Stop(); if (this.Visible) this.Hide(); }

  private static string Who() {
    string a = (Environment.GetEnvironmentVariable("AGATE_AGENT") ?? "").Trim();
    return a.Length > 18 ? a.Substring(0, 18) : a;
  }

  // Background, text and Stop button: redrawn only when the text, hover or scale changes.
  private void BuildBase() {
    string who = Who();
    string label = (who.Length > 0 ? who + " · " : "") + this.text;
    if (label.Length > 52) label = label.Substring(0, 51) + "…";
    string key = label + "|" + this.sc + "|" + this.hoverStop + "|" + UniversalDesktopOverlay.Accent.ToArgb();
    if (key == this.baseKey && this.baseBmp != null) return;
    this.baseKey = key;
    using (var font = AgateLayered.HudFont(11f * sc))
    using (var sf = new StringFormat(StringFormat.GenericTypographic) { FormatFlags = StringFormatFlags.NoWrap | StringFormatFlags.MeasureTrailingSpaces }) {
      float margin = 10f * sc, h = (float)Math.Round(26f * sc);
      FontFamily ff = font.FontFamily;
      RectangleF ink, cap;
      using (var gp = new GraphicsPath()) { gp.AddString(label, ff, (int)FontStyle.Regular, font.Size, PointF.Empty, sf); ink = gp.GetBounds(); }
      using (var hp = new GraphicsPath()) { hp.AddString("H", ff, (int)FontStyle.Regular, font.Size, PointF.Empty, sf); cap = hp.GetBounds(); }
      float padX = 10f * sc, dotD = 4.6f * sc, gapX = 9f * sc, stopW = 22f * sc, sepGap = 8f * sc;
      float w = (float)Math.Round(padX + dotD + gapX + ink.Width + sepGap + 1f * sc + 4f * sc + stopW + 4.5f * sc);
      int bw = (int)Math.Ceiling(w + margin * 2), bh = (int)Math.Ceiling(h + margin * 2);
      if (this.baseBmp == null || this.baseBmp.Width != bw || this.baseBmp.Height != bh) {
        if (this.baseBmp != null) this.baseBmp.Dispose();
        this.baseBmp = new Bitmap(bw, bh, System.Drawing.Imaging.PixelFormat.Format32bppPArgb);
        if (this.frame != null) { this.frame.Dispose(); this.frame = null; }
      }
      using (var g = Graphics.FromImage(this.baseBmp)) {
        g.Clear(Color.Transparent);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        var rect = new RectangleF(margin, margin, w, h);
        this.capsule = rect;
        for (int i = 3; i >= 1; i--) {
          var sr = new RectangleF(rect.X - i * 0.6f * sc, rect.Y + i * 1.6f * sc, rect.Width + i * 1.2f * sc, rect.Height + i * 0.6f * sc);
          using (var sp = AgateLayered.RoundedRect(sr, sr.Height / 2f))
          using (var sb = new SolidBrush(Color.FromArgb(22, 0, 0, 0))) { g.FillPath(sb, sp); }
        }
        using (var path = AgateLayered.RoundedRect(rect, h / 2f)) {
          using (var bg = new LinearGradientBrush(new PointF(0, rect.Top), new PointF(0, rect.Bottom), Color.FromArgb(246, 24, 24, 27), Color.FromArgb(246, 9, 9, 11))) g.FillPath(bg, path);
          using (var rim = new Pen(Color.FromArgb(28, 255, 255, 255), Math.Max(1f, sc))) g.DrawPath(rim, path);
        }
        this.dotX = rect.X + padX + dotD / 2f; this.dotY = rect.Y + h / 2f;
        float textL = rect.X + padX + dotD + gapX;
        float dy = rect.Y + h / 2f - (cap.Y + cap.Height / 2f);
        using (var tp = new GraphicsPath()) {
          tp.AddString(label, ff, (int)FontStyle.Regular, font.Size, new PointF(textL - ink.X, dy), sf);
          using (var tb = new SolidBrush(Color.FromArgb(248, 237, 237, 239))) g.FillPath(tb, tp);
        }
        // hairline separator, then the Stop button (a rounded square in a soft red circle)
        float sepX = textL + ink.Width + sepGap;
        using (var sp = new Pen(Color.FromArgb(34, 255, 255, 255), Math.Max(1f, sc))) g.DrawLine(sp, sepX, rect.Y + 6f * sc, sepX, rect.Bottom - 6f * sc);
        float bx = sepX + 4f * sc, by = rect.Y + (h - stopW) / 2f;
        this.stopRect = new RectangleF(bx, by, stopW, stopW);
        using (var cb = new SolidBrush(Color.FromArgb(this.hoverStop ? 86 : 44, 240, 110, 117))) g.FillEllipse(cb, this.stopRect);
        float q = 7f * sc;
        using (var sq = AgateLayered.RoundedRect(new RectangleF(bx + (stopW - q) / 2f, by + (stopW - q) / 2f, q, q), 1.6f * sc))
        using (var qb = new SolidBrush(Color.FromArgb(250, 246, 164, 169))) g.FillPath(qb, sq);
      }
    }
  }

  private void Render() {
    if (!this.IsHandleCreated || this.IsDisposed) return;
    this.sc = AgateLayered.DpiScale(this);
    DateTime now = DateTime.UtcNow;
    double dt = Math.Min(0.08, (now - this.last).TotalSeconds);
    this.last = now;
    this.phase = (this.phase + dt * 0.55) % 1.0; // one ring every ~1.8 s
    BuildBase();
    if (this.frame == null) this.frame = new Bitmap(this.baseBmp.Width, this.baseBmp.Height, System.Drawing.Imaging.PixelFormat.Format32bppPArgb);
    using (var g = Graphics.FromImage(this.frame)) {
      g.CompositingMode = CompositingMode.SourceCopy;
      g.DrawImageUnscaled(this.baseBmp, 0, 0);
      g.CompositingMode = CompositingMode.SourceOver;
      g.SmoothingMode = SmoothingMode.AntiAlias;
      Color band = UniversalDesktopOverlay.Accent;
      double f = this.phase % 1.0;
      float rr = (float)(2.6f + f * 3f) * sc;
      using (var rp = new Pen(Color.FromArgb((int)(255 * (1 - f) * 0.5), band.R, band.G, band.B), Math.Max(1f, sc)))
        g.DrawEllipse(rp, dotX - rr, dotY - rr, rr * 2, rr * 2);
      float cr = 2.3f * sc;
      using (var cb = new SolidBrush(band)) g.FillEllipse(cb, dotX - cr, dotY - cr, cr * 2, cr * 2);
    }
    int bw = this.frame.Width, bh = this.frame.Height;
    int left = this.anchorX - bw / 2;
    int top = this.anchorBottom - bh;
    var nb = new Rectangle(left, top, bw, bh);
    if (this.Bounds != nb) this.Bounds = nb;
    AgateLayered.Push(this.Handle, this.frame, left, top);
  }
}

public class UniversalDesktopOverlayForm : Form {
  private int cursorX = -200;
  private int cursorY = -200;
  private bool showCursor = false;
  private bool active = false;
  private int pulseStage = 0;
  private string statusText = "Agate working";
  private bool hasSelectionBox = false;
  private Rectangle selectionBox = Rectangle.Empty;
  private Rectangle lastFrame = Rectangle.Empty;
  private float glowT = 0f;
  private Bitmap cachedBmp = null;
  private readonly UniversalDesktopPillForm pill;
  public void HidePillIfAt(int x, int y) { if (this.pill.Bounds.Contains(x, y)) this.pill.HoldHidden(600); }
  private readonly System.Windows.Forms.Timer idleTimer;
  private readonly System.Windows.Forms.Timer pulseTimer;
  private readonly System.Windows.Forms.Timer statusResetTimer;
  private readonly System.Windows.Forms.Timer watchTimer;
  private readonly System.Windows.Forms.Timer fadeTimer;

  public UniversalDesktopOverlayForm() {
    UniversalNativeInput.EnableDpiAwareness();
    this.Text = "UniversalAgentDesktopOverlay";
    this.AutoScaleMode = AutoScaleMode.None;
    this.FormBorderStyle = FormBorderStyle.None;
    this.ShowInTaskbar = false;
    this.TopMost = true;
    this.StartPosition = FormStartPosition.Manual;
    this.Bounds = UniversalNativeInput.GetFullScreenBounds();
    this.pill = new UniversalDesktopPillForm();
    var ph = this.pill.Handle; // create on this UI thread

    // Keep overlay steady across multi-step LLM thinking pauses (12s) so it never blinks off/on mid-task
    this.idleTimer = new System.Windows.Forms.Timer();
    this.idleTimer.Interval = 12000;
    this.idleTimer.Tick += (s, e) => { this.HideOverlay(); };

    // Prevents transient action labels ("Pressing Enter") from lingering after the action finishes
    this.statusResetTimer = new System.Windows.Forms.Timer();
    this.statusResetTimer.Interval = 900;
    this.statusResetTimer.Tick += (s, e) => {
      this.statusResetTimer.Stop();
      if (this.statusText != "Agate working") { this.statusText = "Agate working"; this.pill.SetText(this.statusText); }
    };

    this.pulseTimer = new System.Windows.Forms.Timer();
    this.pulseTimer.Interval = 32;
    this.pulseTimer.Tick += (s, e) => {
      if (this.pulseStage > 0) { this.pulseStage--; this.RenderLayered(); } else { this.pulseTimer.Stop(); }
    };

    // Visuals follow the user's attention: shown only while the window Agate acts on is in front
    // (or Agate is using the real mouse/keyboard). Switch to it and they appear; switch away and they go.
    this.fadeTimer = new System.Windows.Forms.Timer();
    this.fadeTimer.Interval = 16;
    this.fadeTimer.Tick += (s, e) => {
      this.glowT = Math.Min(1f, this.glowT + 0.07f); // ~230 ms ease-in of the edge glow
      this.RenderLayered();
      if (this.glowT >= 1f) this.fadeTimer.Stop();
    };

    this.watchTimer = new System.Windows.Forms.Timer();
    this.watchTimer.Interval = 150;
    this.watchTimer.Tick += (s, e) => { this.ApplyVisibility(); };
  }

  protected override void Dispose(bool disposing) {
    if (disposing) {
      try { this.idleTimer.Dispose(); } catch {}
      try { this.statusResetTimer.Dispose(); } catch {}
      try { this.pulseTimer.Dispose(); } catch {}
      try { this.watchTimer.Dispose(); } catch {}
      try { this.fadeTimer.Dispose(); } catch {}
      try { this.pill.Dispose(); } catch {}
      if (this.cachedBmp != null) { this.cachedBmp.Dispose(); this.cachedBmp = null; }
    }
    base.Dispose(disposing);
  }

  protected override bool ShowWithoutActivation { get { return true; } }

  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      // WS_EX_TOPMOST (0x8) | WS_EX_TRANSPARENT (0x20) | WS_EX_TOOLWINDOW (0x80) | WS_EX_LAYERED (0x80000) | WS_EX_NOACTIVATE (0x08000000)
      cp.ExStyle |= 0x080800A8;
      return cp;
    }
  }

  private void SyncFullBounds() {
    Rectangle full = UniversalNativeInput.GetFullScreenBounds();
    if (this.Bounds != full) this.Bounds = full;
  }

  private void Touch() {
    this.active = true;
    this.idleTimer.Stop();
    this.idleTimer.Start();
    if (!this.watchTimer.Enabled) this.watchTimer.Start();
  }

  public void ApplyVisibility() {
    bool want = this.active && UniversalDesktopOverlay.InFront();
    if (!want) {
      if (this.Visible) this.Hide();
      this.pill.Conceal();
      return;
    }
    Rectangle frame;
    bool hasFrame = UniversalDesktopOverlay.TryTargetFrame(out frame);
    // No on-screen target window (off-screen, or not known yet): draw nothing over the user's screen.
    if (!hasFrame) {
      if (this.Visible) this.Hide();
      this.pill.Conceal();
      return;
    }
    Rectangle full = UniversalNativeInput.GetFullScreenBounds();
    Rectangle area = hasFrame ? frame : full;
    this.pill.Place(area.Left + area.Width / 2, area.Bottom - (int)Math.Round(6 * AgateLayered.DpiScale(this)));
    // No known target window: no glow at all (it used to outline the whole screen during launches).
    Rectangle glowArea = hasFrame ? frame : Rectangle.Empty;
    bool changed = !this.Visible || glowArea != this.lastFrame;
    this.lastFrame = glowArea;
    if (!this.Visible) { SyncFullBounds(); this.glowT = 0f; this.Show(); this.fadeTimer.Start(); }
    this.pill.Reveal();
    if (changed) this.RenderLayered();
  }

  public void ActivateOverlay(string label) {
    string next = string.IsNullOrEmpty(label) ? "Agate working" : label;
    this.statusText = next;
    this.pill.SetText(next);
    SyncFullBounds();
    if (!this.showCursor || this.cursorX < 0 || this.cursorY < 0) {
      this.cursorX = this.Width / 2;
      this.cursorY = (int)Math.Round(this.Height * 0.09);
      this.showCursor = true;
    }
    this.statusResetTimer.Stop();
    if (next != "Agate working") this.statusResetTimer.Start();
    this.Touch();
    this.ApplyVisibility();
    this.RenderLayered();
  }

  public void SetAgentCursor(int x, int y, bool pulse) {
    SyncFullBounds();
    this.cursorX = x - this.Bounds.Left;
    this.cursorY = y - this.Bounds.Top;
    this.showCursor = true;
    this.Touch();
    this.ApplyVisibility();
    if (pulse && this.Visible) { this.pulseStage = 7; this.pulseTimer.Start(); }
    this.RenderLayered();
  }

  public void SetSelectionBox(int x1, int y1, int x2, int y2) {
    SyncFullBounds();
    int left = Math.Min(x1, x2) - this.Bounds.Left;
    int top = Math.Min(y1, y2) - this.Bounds.Top;
    this.selectionBox = new Rectangle(left, top, Math.Max(2, Math.Abs(x2 - x1)), Math.Max(2, Math.Abs(y2 - y1)));
    this.hasSelectionBox = true;
    this.Touch();
    this.ApplyVisibility();
    this.RenderLayered();
  }

  public void ClearSelectionBox() {
    this.hasSelectionBox = false;
    this.RenderLayered();
  }

  public void HideOverlay() {
    this.active = false;
    this.idleTimer.Stop();
    this.statusResetTimer.Stop();
    this.pulseTimer.Stop();
    this.watchTimer.Stop();
    this.fadeTimer.Stop();
    this.glowT = 0f;
    this.showCursor = false;
    this.hasSelectionBox = false;
    this.lastFrame = Rectangle.Empty;
    this.Hide();
    this.pill.Conceal();
    if (this.cachedBmp != null) { this.cachedBmp.Dispose(); this.cachedBmp = null; }
  }

  private void RenderLayered() {
    if (!this.IsHandleCreated || this.IsDisposed || !this.Visible) return;
    int w = Math.Max(1, this.Width);
    int h = Math.Max(1, this.Height);
    if (this.cachedBmp == null || this.cachedBmp.Width != w || this.cachedBmp.Height != h) {
      if (this.cachedBmp != null) this.cachedBmp.Dispose();
      this.cachedBmp = new Bitmap(w, h, System.Drawing.Imaging.PixelFormat.Format32bppPArgb);
    }
    var bmp = this.cachedBmp;
    Color accent = UniversalDesktopOverlay.Accent;
    using (var g = Graphics.FromImage(bmp)) {
      g.Clear(Color.Transparent);
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.PixelOffsetMode = PixelOffsetMode.HighQuality;
      g.CompositingQuality = CompositingQuality.HighQuality;
      g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
      float scale = AgateLayered.DpiScale(this);

      // 1. A soft glow rising from the inside edges of the window being worked on (no drawn line),
      //    faded in when the overlay appears.
      {
        Rectangle area = this.lastFrame;
        var r = new RectangleF(area.Left - this.Bounds.Left, area.Top - this.Bounds.Top, area.Width, area.Height);
        float depth = 30f * scale;
        int edgeA = area.IsEmpty ? 0 : (int)(86 * this.glowT);
        if (edgeA > 0) {
          Color c0 = Color.FromArgb(edgeA, accent.R, accent.G, accent.B);
          Color c1 = Color.FromArgb(0, accent.R, accent.G, accent.B);
          var blend = new ColorBlend(3) { Colors = new Color[] { c0, Color.FromArgb(edgeA / 4, accent.R, accent.G, accent.B), c1 }, Positions = new float[] { 0f, 0.45f, 1f } };
          using (var br = new LinearGradientBrush(new PointF(0, r.Top - 0.5f), new PointF(0, r.Top + depth), c0, c1) { InterpolationColors = blend }) g.FillRectangle(br, r.Left, r.Top, r.Width, depth);
          using (var br = new LinearGradientBrush(new PointF(0, r.Bottom + 0.5f), new PointF(0, r.Bottom - depth), c0, c1) { InterpolationColors = blend }) g.FillRectangle(br, r.Left, r.Bottom - depth, r.Width, depth);
          using (var br = new LinearGradientBrush(new PointF(r.Left - 0.5f, 0), new PointF(r.Left + depth, 0), c0, c1) { InterpolationColors = blend }) g.FillRectangle(br, r.Left, r.Top, depth, r.Height);
          using (var br = new LinearGradientBrush(new PointF(r.Right + 0.5f, 0), new PointF(r.Right - depth, 0), c0, c1) { InterpolationColors = blend }) g.FillRectangle(br, r.Right - depth, r.Top, depth, r.Height);
        }
      }

      if (this.hasSelectionBox && this.selectionBox.Width > 4 && this.selectionBox.Height > 4) {
        var sr = new RectangleF(this.selectionBox.X, this.selectionBox.Y, this.selectionBox.Width, this.selectionBox.Height);
        using (var sp = AgateLayered.RoundedRect(sr, 10f * scale)) {
          using (var sFill = new SolidBrush(Color.FromArgb(24, accent.R, accent.G, accent.B))) { g.FillPath(sFill, sp); }
          using (var sStroke = new Pen(Color.FromArgb(220, accent.R, accent.G, accent.B), 2f * scale)) { g.DrawPath(sStroke, sp); }
        }
      }

      // 2. The agent cursor (in this session's colour), its click ripple and its name tag.
      if (this.showCursor) {
        float cx = (float)Math.Round((double)this.cursorX);
        float cy = (float)Math.Round((double)this.cursorY);
        if (this.pulseStage > 0) {
          float prog = (8 - this.pulseStage) / 7f;
          float rad = (6f + prog * 18f) * scale;
          int alpha = Math.Max(18, (int)(225 * (1f - prog)));
          using (var rp = new Pen(Color.FromArgb(alpha, accent.R, accent.G, accent.B), 1.8f * scale)) {
            g.DrawEllipse(rp, cx - rad, cy - rad, rad * 2f, rad * 2f);
          }
        }
        PointF[] outerArrow = new PointF[] {
          new PointF(cx, cy), new PointF(cx + 16.5f * scale, cy + 8.6f * scale),
          new PointF(cx + 9.2f * scale, cy + 10.8f * scale), new PointF(cx + 6.1f * scale, cy + 18.2f * scale),
        };
        PointF[] shadowArrow = new PointF[] {
          new PointF(cx + 1f * scale, cy + 1.5f * scale), new PointF(cx + 17.5f * scale, cy + 10.1f * scale),
          new PointF(cx + 10.2f * scale, cy + 12.3f * scale), new PointF(cx + 7.1f * scale, cy + 19.7f * scale),
        };
        PointF[] accentArrow = new PointF[] {
          new PointF(cx + 2.4f * scale, cy + 2.7f * scale), new PointF(cx + 12.6f * scale, cy + 8.0f * scale),
          new PointF(cx + 8.0f * scale, cy + 9.4f * scale), new PointF(cx + 6.0f * scale, cy + 14.2f * scale),
        };
        using (var shBr = new SolidBrush(Color.FromArgb(72, 0, 0, 0)))
        using (var fillBr = new SolidBrush(Color.FromArgb(250, 12, 12, 16)))
        using (var rimPen = new Pen(Color.FromArgb(245, 243, 238, 248), 1.6f * scale) { LineJoin = LineJoin.Miter })
        using (var accPen = new Pen(Color.FromArgb(235, accent.R, accent.G, accent.B), 1.1f * scale) { LineJoin = LineJoin.Miter }) {
          g.FillPolygon(shBr, shadowArrow);
          g.FillPolygon(fillBr, outerArrow);
          g.DrawPolygon(rimPen, outerArrow);
          g.DrawPolygon(accPen, accentArrow);
        }
      }
    }
    AgateLayered.Push(this.Handle, bmp, this.Bounds.Left, this.Bounds.Top);
  }
}

public static class UniversalDesktopOverlay {
  public static volatile bool Suppressed = false;
  // The window Agate is working on. Visuals appear only while it (or a dialog it owns) is in front.
  public static long Target = 0;
  // Set once Agate uses the real mouse/keyboard in the current request: that is always visible work.
  public static volatile bool RealInput = false;
  public static Color Accent = Color.FromArgb(255, 169, 139, 220);
  public static string AgentTag = "";
  private static readonly object sync = new object();
  private static UniversalDesktopOverlayForm form = null;
  private static Thread uiThread = null;
  private static ManualResetEvent readyEvent = null;
  private static int lastX = -1;
  private static int lastY = -1;

  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out UniversalNativeInput.RECT value, int size);

  // One amethyst shade per session so parallel agents are told apart; the default session keeps lavender.
  public static void SetAgent(string name) {
    string n = (name ?? "").Trim();
    if (n.Length == 0 || n.Equals("default", StringComparison.OrdinalIgnoreCase)) { AgentTag = ""; return; }
    Color[] palette = new Color[] {
      // Amethyst shades only: lavender, orchid, violet, mauve, lilac, plum.
      Color.FromArgb(255, 169, 139, 220), Color.FromArgb(255, 196, 140, 232), Color.FromArgb(255, 155, 112, 222),
      Color.FromArgb(255, 214, 150, 210), Color.FromArgb(255, 190, 160, 235), Color.FromArgb(255, 180, 120, 200),
    };
    uint h = 0;
    foreach (char ch in n) h = unchecked(h * 31 + ch);
    Accent = palette[h % (uint)palette.Length];
    AgentTag = n.Length > 24 ? n.Substring(0, 24) : n;
  }

  // Agate's own real click must never land on its pill: hide the pill if it covers the point.
  public static void ClearPoint(int x, int y) {
    try {
      if (form == null || form.IsDisposed || !form.IsHandleCreated) return;
      form.Invoke((Action)(() => form.HidePillIfAt(x, y)));
    } catch {}
  }

  public static void BeginRequest(long target) {
    Target = target;
    RealInput = false;
  }

  public static void SetTarget(long hwnd) {
    if (hwnd == 0) return;
    Target = UniversalNativeInput.RootOf(new IntPtr(hwnd)).ToInt64();
    UniversalNativeInput.SentinelTarget(UniversalNativeInput.PidOf(new IntPtr(Target)));
    Reevaluate();
  }

  public static void MarkRealInput() {
    if (RealInput) return;
    RealInput = true;
    Reevaluate();
  }

  public static bool InFront() {
    if (RealInput) return true;
    // A background command is guarding the user's window: the target is only ever in front by
    // accident (a UWP app activating itself) and is sent straight back, so draw nothing.
    if (UniversalNativeInput.SentinelActive()) return false;
    long t = Target;
    if (t == 0) return false;
    IntPtr target = new IntPtr(t);
    if (!UniversalNativeInput.IsWindow(target) || IsIconic(target)) return false;
    IntPtr root = UniversalNativeInput.RootOf(target);
    IntPtr fg = UniversalNativeInput.RootOf(GetForegroundWindow());
    for (int i = 0; i < 6 && fg != IntPtr.Zero; i++) {
      if (fg == root) return true;
      fg = GetWindow(fg, 4); // GW_OWNER: a dialog the target owns counts as the target
    }
    return false;
  }

  public static bool TryTargetFrame(out Rectangle frame) {
    frame = Rectangle.Empty;
    long t = Target;
    if (t == 0) return false;
    IntPtr h = UniversalNativeInput.RootOf(new IntPtr(t));
    UniversalNativeInput.RECT r;
    bool ok = DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(UniversalNativeInput.RECT))) == 0; // DWMWA_EXTENDED_FRAME_BOUNDS
    if (!ok) ok = UniversalNativeInput.GetWindowRect(h, out r);
    if (!ok || (r.Right - r.Left) < 80 || (r.Bottom - r.Top) < 60) return false;
    frame = Rectangle.Intersect(new Rectangle(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top), UniversalNativeInput.GetFullScreenBounds());
    return frame.Width > 0 && frame.Height > 0;
  }

  public static void Reevaluate() {
    try {
      if (form != null && !form.IsDisposed && form.IsHandleCreated) form.BeginInvoke((Action)(() => form.ApplyVisibility()));
    } catch {}
  }

  private static void EnsureStarted() {
    lock (sync) {
      if (form != null && !form.IsDisposed && form.IsHandleCreated) return;
      UniversalNativeInput.EnableDpiAwareness();
      readyEvent = new ManualResetEvent(false);
      uiThread = new Thread(() => {
        try {
          UniversalNativeInput.EnableDpiAwareness();
          Application.EnableVisualStyles();
          form = new UniversalDesktopOverlayForm();
          var h = form.Handle; // force handle creation
          readyEvent.Set();
          Application.Run();
        } catch {
          readyEvent.Set();
        }
      });
      uiThread.SetApartmentState(ApartmentState.STA);
      uiThread.IsBackground = true;
      uiThread.Start();
    }
    readyEvent.WaitOne(1200);
  }

  public static void Show(string label) {
    if (Suppressed) return;
    try {
      EnsureStarted();
      if (form != null && !form.IsDisposed && form.IsHandleCreated) {
        form.BeginInvoke((Action)(() => form.ActivateOverlay(label)));
      }
    } catch {}
  }

  public static void ShowSelection(int x1, int y1, int x2, int y2) {
    if (Suppressed) return;
    try {
      EnsureStarted();
      if (form != null && !form.IsDisposed && form.IsHandleCreated) {
        form.BeginInvoke((Action)(() => form.SetSelectionBox(x1, y1, x2, y2)));
      }
    } catch {}
  }

  public static void ClearSelection() {
    if (Suppressed) return;
    try {
      if (form != null && !form.IsDisposed && form.IsHandleCreated) {
        form.BeginInvoke((Action)(() => form.ClearSelectionBox()));
      }
    } catch {}
  }

  public static void GlideFast(int tx, int ty, bool pulse) {
    if (Suppressed) return;
    try {
      EnsureStarted();
      if (form == null || form.IsDisposed || !form.IsHandleCreated) return;
      form.BeginInvoke((Action)(() => form.SetAgentCursor(tx, ty, pulse)));
      lastX = tx;
      lastY = ty;
    } catch {}
  }

  public static void GlideTo(int tx, int ty, bool pulse) {
    if (Suppressed) return;
    try {
      EnsureStarted();
      if (form == null || form.IsDisposed || !form.IsHandleCreated) return;
      // Nobody can see it: jump straight there instead of spending ~70 ms animating.
      if (!InFront()) { GlideFast(tx, ty, false); return; }
      var bounds = UniversalNativeInput.GetFullScreenBounds();
      int sx = lastX >= 0 ? lastX : bounds.Left + (bounds.Width / 2);
      int sy = lastY >= 0 ? lastY : bounds.Top + (int)Math.Round(bounds.Height * 0.09);
      int steps = 6;
      for (int i = 1; i <= steps; i++) {
        double t = (double)i / steps;
        double ease = 1.0 - Math.Pow(1.0 - t, 3.0);
        int nx = sx + (int)Math.Round((tx - sx) * ease);
        int ny = sy + (int)Math.Round((ty - sy) * ease);
        bool isLast = (i == steps);
        form.BeginInvoke((Action)(() => form.SetAgentCursor(nx, ny, pulse && isLast)));
        if (!isLast) Thread.Sleep(12);
      }
      lastX = tx;
      lastY = ty;
    } catch {}
  }

  public static void ShowAtWindow(long hwndVal, string label) {
    try {
      if (hwndVal != 0) SetTarget(hwndVal);
      Show(label);
      if (hwndVal != 0) {
        UniversalNativeInput.RECT r;
        if (UniversalNativeInput.GetWindowRect(new IntPtr(hwndVal), out r) && (r.Right - r.Left) > 80 && (r.Bottom - r.Top) > 60) {
          GlideTo((r.Left + r.Right) / 2, r.Top + Math.Min(120, (r.Bottom - r.Top) / 3), false);
        }
      }
    } catch {}
  }

  public static void Hide() {
    try {
      if (form != null && !form.IsDisposed && form.IsHandleCreated) {
        form.BeginInvoke((Action)(() => form.HideOverlay()));
      }
    } catch {}
  }
}

public class UniversalUiaWalkResult {
  public ArrayList Elements = new ArrayList();
  public ArrayList StaticTexts = new ArrayList();
  public ArrayList StatusBarNodes = new ArrayList();
  public int FinalIndex = 0;
}

public static class UniversalUiaWalker {
  private static readonly HashSet<string> InteractiveRoles = new HashSet<string>(StringComparer.Ordinal) {
    "Button","Edit","CheckBox","RadioButton","ComboBox","MenuItem","TabItem","Hyperlink","ListItem","TreeItem","DataItem","Slider"
  };
  private static readonly HashSet<string> WebContainerRoles = new HashSet<string>(StringComparer.Ordinal) {
    "Group","Custom","Pane","Document","Section"
  };
  private static readonly HashSet<string> OffscreenSkipRoles = new HashSet<string>(StringComparer.Ordinal) {
    "ListItem","TreeItem","DataItem","MenuItem","TabItem","Table","DataGrid"
  };
  private static readonly Regex WsCollapse = new Regex(@"\s+", RegexOptions.Compiled);
  private static CacheRequest _cr;

  private static CacheRequest GetCacheRequest() {
    if (_cr != null) return _cr;
    var cr = new CacheRequest();
    cr.TreeScope = TreeScope.Element | TreeScope.Children;
    cr.TreeFilter = Automation.ControlViewCondition;
    cr.Add(AutomationElement.ControlTypeProperty);
    cr.Add(AutomationElement.NameProperty);
    cr.Add(AutomationElement.AutomationIdProperty);
    cr.Add(AutomationElement.IsEnabledProperty);
    cr.Add(AutomationElement.IsOffscreenProperty);
    cr.Add(AutomationElement.BoundingRectangleProperty);
    cr.Add(AutomationElement.IsInvokePatternAvailableProperty);
    cr.Add(AutomationElement.IsValuePatternAvailableProperty);
    cr.Add(AutomationElement.IsTogglePatternAvailableProperty);
    cr.Add(AutomationElement.IsSelectionItemPatternAvailableProperty);
    cr.Add(AutomationElement.IsExpandCollapsePatternAvailableProperty);
    cr.Add(AutomationElement.IsScrollPatternAvailableProperty);
    cr.Add(ScrollPattern.VerticallyScrollableProperty);
    cr.Add(ScrollPattern.HorizontallyScrollableProperty);
    cr.Add(ValuePattern.ValueProperty);
    _cr = cr;
    return cr;
  }

  private struct WalkEntry {
    public AutomationElement Node;
    public int Depth;
    public int RawDepth;
    public bool ChildrenCached;
  }

  public static UniversalUiaWalkResult Walk(
    AutomationElement root,
    int maxDepth,
    int maxNodes,
    bool hasQuery,
    bool isChromiumWin,
    long targetHwnd,
    Hashtable uiaMap,
    Hashtable uiaRefHwnd,
    Hashtable uiaRefName
  ) {
    var result = new UniversalUiaWalkResult();
    var cr = GetCacheRequest();
    var queue = new Queue<WalkEntry>();
    var seenTexts = new HashSet<string>(StringComparer.Ordinal);
    int textCap = hasQuery ? 400 : 40;
    int queueCap = Math.Max(320, maxNodes * 4);
    int idx = uiaMap != null ? uiaMap.Count : 0;

    using (cr.Activate()) {
      AutomationElement cachedRoot = root.GetUpdatedCache(cr);
      queue.Enqueue(new WalkEntry { Node = cachedRoot, Depth = 0, RawDepth = 0, ChildrenCached = true });

      while (queue.Count > 0 && idx < maxNodes) {
        var entry = queue.Dequeue();
        var node = entry.Node;
        int depth = entry.Depth;
        int rawDepth = entry.RawDepth;
        try {
          var c = node.Cached;
          string progName = c.ControlType != null ? c.ControlType.ProgrammaticName : "";
          string role = progName.StartsWith("ControlType.", StringComparison.Ordinal) ? progName.Substring(12) : progName;
          if (role == "StatusBar" && result.StatusBarNodes.Count < 2) result.StatusBarNodes.Add(node);

          var patterns = new List<string>(4);
          string val = null;
          bool hasNonValuePattern = false;

          if ((bool)node.GetCachedPropertyValue(AutomationElement.IsInvokePatternAvailableProperty)) { patterns.Add("Invoke"); hasNonValuePattern = true; }
          if ((bool)node.GetCachedPropertyValue(AutomationElement.IsValuePatternAvailableProperty)) {
            patterns.Add("Value");
            try {
              object rawVal = node.GetCachedPropertyValue(ValuePattern.ValueProperty, true);
              if (rawVal != null && rawVal != AutomationElement.NotSupported) val = Convert.ToString(rawVal, CultureInfo.InvariantCulture);
            } catch {}
          }
          if (string.IsNullOrEmpty(val) && role == "ComboBox" && !c.IsOffscreen) {
            object spObj;
            try {
              if (node.TryGetCurrentPattern(SelectionPattern.Pattern, out spObj) && spObj is SelectionPattern) {
                var sel = ((SelectionPattern)spObj).Current.GetSelection();
                if (sel != null && sel.Length > 0) val = sel[0].Current.Name;
              }
            } catch {}
            if (string.IsNullOrEmpty(val)) {
              try {
                var kid = TreeWalker.ControlViewWalker.GetFirstChild(node);
                for (int k = 0; kid != null && k < 3 && string.IsNullOrEmpty(val); k++) {
                  string kr = kid.Current.ControlType.ProgrammaticName;
                  if (kr.IndexOf("Text", StringComparison.Ordinal) >= 0 || kr.IndexOf("Edit", StringComparison.Ordinal) >= 0) val = kid.Current.Name;
                  kid = TreeWalker.ControlViewWalker.GetNextSibling(kid);
                }
              } catch {}
            }
          }
          if (string.IsNullOrEmpty(val) && role == "Edit") {
            object tpObj;
            try {
              if (node.TryGetCurrentPattern(TextPattern.Pattern, out tpObj) && tpObj is TextPattern) {
                string t = ((TextPattern)tpObj).DocumentRange.GetText(256);
                if (t != null) val = t.Trim();
              }
            } catch {}
          }
          if (role == "Document" && !c.IsOffscreen) {
            object tpObj;
            try {
              if (node.TryGetCurrentPattern(TextPattern.Pattern, out tpObj) && tpObj is TextPattern) {
                string rawDoc = ((TextPattern)tpObj).DocumentRange.GetText(3000);
                if (!string.IsNullOrEmpty(rawDoc)) {
                  string docText = WsCollapse.Replace(rawDoc, " ").Trim();
                  if (docText.Length > (val != null ? val.Length : 0)) val = docText;
                }
              }
            } catch {}
          }
          if ((bool)node.GetCachedPropertyValue(AutomationElement.IsTogglePatternAvailableProperty)) { patterns.Add("Toggle"); hasNonValuePattern = true; }
          if ((bool)node.GetCachedPropertyValue(AutomationElement.IsSelectionItemPatternAvailableProperty)) { patterns.Add("Select"); hasNonValuePattern = true; }
          if ((bool)node.GetCachedPropertyValue(AutomationElement.IsExpandCollapsePatternAvailableProperty)) { patterns.Add("Expand"); hasNonValuePattern = true; }

          bool scrollable = false;
          if ((bool)node.GetCachedPropertyValue(AutomationElement.IsScrollPatternAvailableProperty)) {
            try {
              object vScr = node.GetCachedPropertyValue(ScrollPattern.VerticallyScrollableProperty, true);
              object hScr = node.GetCachedPropertyValue(ScrollPattern.HorizontallyScrollableProperty, true);
              if (true.Equals(vScr) || true.Equals(hScr)) {
                patterns.Add("Scroll");
                scrollable = true;
                hasNonValuePattern = true;
              }
            } catch {}
          }

          bool isInteractive = patterns.Count > 0 || InteractiveRoles.Contains(role);
          bool isWebContainer = isChromiumWin && WebContainerRoles.Contains(role);
          if (isWebContainer && isInteractive) {
            isInteractive = hasNonValuePattern;
          }

          if (isInteractive && !c.IsOffscreen) {
            idx += 1;
            string rKey = "@d" + idx.ToString(CultureInfo.InvariantCulture);
            string nm = c.Name ?? "";
            if (uiaMap != null) uiaMap[rKey] = node;
            if (uiaRefHwnd != null) uiaRefHwnd[rKey] = targetHwnd;
            if (uiaRefName != null) {
              var meta = new Hashtable(2);
              meta["name"] = nm;
              meta["role"] = role;
              uiaRefName[rKey] = meta;
            }
            Hashtable rectHt = null;
            System.Windows.Rect r = c.BoundingRectangle;
            if (!double.IsInfinity(r.Left) && !double.IsNaN(r.Left) && !double.IsInfinity(r.Width) && !double.IsNaN(r.Width)) {
              rectHt = new Hashtable(4);
              rectHt["x"] = (int)Math.Round(r.Left);
              rectHt["y"] = (int)Math.Round(r.Top);
              rectHt["width"] = (int)Math.Round(r.Width);
              rectHt["height"] = (int)Math.Round(r.Height);
            }
            var el = new Hashtable(9);
            el["ref"] = rKey;
            el["role"] = role;
            el["name"] = nm;
            el["automationId"] = c.AutomationId ?? "";
            el["value"] = val;
            el["enabled"] = c.IsEnabled;
            el["scrollable"] = scrollable;
            el["patterns"] = patterns.ToArray();
            el["rect"] = rectHt;
            result.Elements.Add(el);
          } else if (role == "Text" && (!c.IsOffscreen || hasQuery) && result.StaticTexts.Count < textCap) {
            string tn = (c.Name ?? "").Trim();
            if (tn.Length > 0 && seenTexts.Add(tn)) {
              result.StaticTexts.Add(tn.Length > 200 ? tn.Substring(0, 200) + "\u2026" : tn);
            }
          }

          bool isTransparentWrapper = isWebContainer && !isInteractive;
          int nextDepth = isTransparentWrapper ? depth : depth + 1;
          bool skipOffscreen = !hasQuery && c.IsOffscreen && OffscreenSkipRoles.Contains(role);
          if (depth < maxDepth && rawDepth < 24 && !skipOffscreen && queue.Count < queueCap) {
            AutomationElement expandNode = node;
            if (!entry.ChildrenCached) {
              try { expandNode = node.GetUpdatedCache(cr); } catch { expandNode = null; }
            }
            if (expandNode != null) {
              AutomationElementCollection kids = expandNode.CachedChildren;
              int count = kids != null ? kids.Count : 0;
              for (int ci = 0; ci < count && queue.Count < queueCap; ci++) {
                queue.Enqueue(new WalkEntry { Node = kids[ci], Depth = nextDepth, RawDepth = rawDepth + 1, ChildrenCached = false });
              }
            }
          }
        } catch {}
      }
    }
    result.FinalIndex = idx;
    return result;
  }

  [StructLayout(LayoutKind.Sequential)] private struct WPOINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] private struct WRECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindowExW(IntPtr p, IntPtr a, string cls, string t);
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr h, out WRECT r);
  [DllImport("user32.dll")] private static extern bool ScreenToClient(IntPtr h, ref WPOINT pt);
  [DllImport("user32.dll")] private static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);

  // Chromium/Electron UIA Invoke()/Toggle() synchronously block UIAutomationCore for ~2025ms per click
  // waiting on an ACK Chromium omits. Posting WM_LBUTTONDOWN/UP directly to Chrome_RenderWidgetHostHWND
  // when the control lies inside the renderer viewport delivers the real DOM click in ~10ms, 100% in
  // the background without stealing focus or touching the physical mouse (~150x faster on Electron apps).
  public static bool PostClickChromium(IntPtr topHwnd, int sx, int sy) {
    if (topHwnd == IntPtr.Zero) return false;
    IntPtr rwh = FindWindowExW(topHwnd, IntPtr.Zero, "Chrome_RenderWidgetHostHWND", null);
    if (rwh == IntPtr.Zero) return false;
    WRECT wr;
    if (!GetWindowRect(rwh, out wr)) return false;
    if (sx < wr.Left || sx >= wr.Right || sy < wr.Top || sy >= wr.Bottom) return false;
    WPOINT pt = new WPOINT { X = sx, Y = sy };
    if (!ScreenToClient(rwh, ref pt)) return false;
    IntPtr lp = (IntPtr)(((pt.Y & 0xFFFF) << 16) | (pt.X & 0xFFFF));
    PostMessageW(rwh, 0x0200, IntPtr.Zero, lp); // WM_MOUSEMOVE
    PostMessageW(rwh, 0x0201, (IntPtr)1, lp);   // WM_LBUTTONDOWN
    PostMessageW(rwh, 0x0202, IntPtr.Zero, lp); // WM_LBUTTONUP
    return true;
  }
}

public static class UniversalFastJson {
  public static string Serialize(object obj, int maxDepth = 10) {
    var sb = new StringBuilder(512);
    WriteValue(sb, obj, 0, maxDepth);
    return sb.ToString();
  }

  private static void WriteString(StringBuilder sb, string s) {
    sb.Append('"');
    for (int i = 0; i < s.Length; i++) {
      char ch = s[i];
      switch (ch) {
        case '"': sb.Append("\\\""); break;
        case '\\': sb.Append("\\\\"); break;
        case '\b': sb.Append("\\b"); break;
        case '\f': sb.Append("\\f"); break;
        case '\n': sb.Append("\\n"); break;
        case '\r': sb.Append("\\r"); break;
        case '\t': sb.Append("\\t"); break;
        default:
          if (ch < 0x20) sb.Append("\\u").Append(((int)ch).ToString("x4", CultureInfo.InvariantCulture));
          else sb.Append(ch);
          break;
      }
    }
    sb.Append('"');
  }

  private static void WriteValue(StringBuilder sb, object val, int depth, int maxDepth) {
    if (val == null || val == DBNull.Value) { sb.Append("null"); return; }
    // Unwrap PowerShell PSObject wrappers cleanly (including PSCustomObject properties)
    if (val.GetType().FullName == "System.Management.Automation.PSObject") {
      var baseProp = val.GetType().GetProperty("BaseObject");
      object baseObj = baseProp != null ? baseProp.GetValue(val, null) : null;
      if (baseObj != null && baseObj.GetType().FullName == "System.Management.Automation.PSCustomObject") {
        var propsProp = val.GetType().GetProperty("Properties");
        var psProps = propsProp != null ? propsProp.GetValue(val, null) as IEnumerable : null;
        if (psProps != null) {
          sb.Append('{');
          bool firstPs = true;
          foreach (object pInfo in psProps) {
            if (pInfo == null) continue;
            var pt = pInfo.GetType();
            var nameProp = pt.GetProperty("Name");
            var valProp = pt.GetProperty("Value");
            if (nameProp == null || valProp == null) continue;
            string pName = Convert.ToString(nameProp.GetValue(pInfo, null), CultureInfo.InvariantCulture) ?? "";
            object pVal = null;
            try { pVal = valProp.GetValue(pInfo, null); } catch {}
            if (!firstPs) sb.Append(',');
            firstPs = false;
            WriteString(sb, pName);
            sb.Append(':');
            WriteValue(sb, pVal, depth + 1, maxDepth);
          }
          sb.Append('}');
          return;
        }
      }
      val = baseObj;
      if (val == null) { sb.Append("null"); return; }
    }
    if (val is string) { WriteString(sb, (string)val); return; }
    if (val is bool) { sb.Append(((bool)val) ? "true" : "false"); return; }
    if (val is int || val is long || val is short || val is byte || val is uint || val is ulong) {
      sb.Append(Convert.ToString(val, CultureInfo.InvariantCulture)); return;
    }
    if (val is double) {
      double d = (double)val;
      if (double.IsNaN(d) || double.IsInfinity(d)) sb.Append("null");
      else sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
      return;
    }
    if (val is float) {
      float f = (float)val;
      if (float.IsNaN(f) || float.IsInfinity(f)) sb.Append("null");
      else sb.Append(f.ToString("R", CultureInfo.InvariantCulture));
      return;
    }
    if (val is decimal) { sb.Append(((decimal)val).ToString(CultureInfo.InvariantCulture)); return; }
    if (depth >= maxDepth) { WriteString(sb, Convert.ToString(val, CultureInfo.InvariantCulture) ?? ""); return; }
    if (val is IDictionary) {
      sb.Append('{');
      bool first = true;
      foreach (DictionaryEntry de in (IDictionary)val) {
        if (!first) sb.Append(',');
        first = false;
        WriteString(sb, Convert.ToString(de.Key, CultureInfo.InvariantCulture) ?? "");
        sb.Append(':');
        WriteValue(sb, de.Value, depth + 1, maxDepth);
      }
      sb.Append('}');
      return;
    }
    if (val is IEnumerable) {
      sb.Append('[');
      bool first = true;
      foreach (object item in (IEnumerable)val) {
        if (!first) sb.Append(',');
        first = false;
        WriteValue(sb, item, depth + 1, maxDepth);
      }
      sb.Append(']');
      return;
    }
    // Plain C# DTO (e.g. UniversalWinInfo)
    var t = val.GetType();
    var fields = t.GetFields(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance);
    var props = t.GetProperties(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance);
    if (fields.Length > 0 || props.Length > 0) {
      sb.Append('{');
      bool first = true;
      foreach (var fi in fields) {
        if (!first) sb.Append(',');
        first = false;
        WriteString(sb, fi.Name);
        sb.Append(':');
        WriteValue(sb, fi.GetValue(val), depth + 1, maxDepth);
      }
      foreach (var pi in props) {
        if (!pi.CanRead || pi.GetIndexParameters().Length > 0) continue;
        if (!first) sb.Append(',');
        first = false;
        WriteString(sb, pi.Name);
        sb.Append(':');
        object pv = null;
        try { pv = pi.GetValue(val, null); } catch {}
        WriteValue(sb, pv, depth + 1, maxDepth);
      }
      sb.Append('}');
      return;
    }
    WriteString(sb, Convert.ToString(val, CultureInfo.InvariantCulture) ?? "");
  }
}
"@

$nativeRefs = @(
  "System.Drawing",
  "System.Windows.Forms",
  [System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location,
  [System.Windows.Rect].Assembly.Location
)
if (Test-Path $nativeDll) {
  try {
    [void][System.Reflection.Assembly]::LoadFrom($nativeDll)
  } catch {
    Add-Type -TypeDefinition $nativeCs -ReferencedAssemblies $nativeRefs
  }
} else {
  try {
    Add-Type -TypeDefinition $nativeCs -ReferencedAssemblies $nativeRefs -OutputAssembly $nativeDll -OutputType Library
    [void][System.Reflection.Assembly]::LoadFrom($nativeDll)
  } catch {
    Add-Type -TypeDefinition $nativeCs -ReferencedAssemblies $nativeRefs
  }
}
# Warm-up run (after an install or update): build the native DLL ahead of time, then exit.
if ($env:AGATE_WARM_ONLY) { exit 0 }

# Enable Per-Monitor-V2 DPI awareness immediately so screen bounds, WinForms overlay,
# and UIA coordinates match physical pixels 1:1 on 125%/150%/200% Windows scaling.
[UniversalNativeInput]::EnableDpiAwareness()

$script:uiaMap = @{}
$script:uiaRefHwnd = @{}
# Name and role each @dN ref had when it was read, to find the control again if the app rebuilds it.
$script:uiaRefName = @{}
$script:lastTargetHwnd = 0
$script:pendingForeground = $null
$script:uiaGen = 0
$script:prevSnapshotByWindow = @{}

# An Office app's program (Click-to-Run or MSI, 64- or 32-bit), else its Start Menu shortcut.
function Find-OfficeApp([string]$exeName, [string]$label) {
  foreach ($d in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if (-not $d) { continue }
    foreach ($sub in @("Microsoft Office\root\Office16", "Microsoft Office\Office16", "Microsoft Office\root\Office15", "Microsoft Office\Office15")) {
      $p = Join-Path (Join-Path $d $sub) $exeName
      if (Test-Path -LiteralPath $p) { return @($p, $label, [IO.Path]::GetFileNameWithoutExtension($exeName)) }
    }
  }
  $inst = Find-InstalledApp $label
  if ($null -ne $inst) { return $inst }
  return @($exeName, $label, [IO.Path]::GetFileNameWithoutExtension($exeName))
}

function Resolve-KnownExecutable([string]$name) {
  switch -Regex ($name.Trim().ToLowerInvariant()) {
    "^(google )?chrome$" { return @("C:\Program Files\Google\Chrome\Application\chrome.exe", "Chrome", "chrome") }
    "^(microsoft )?edge$" { return @("C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", "Edge", "msedge") }
    "^(calc|calculator)$" { return @("calc.exe", "Calculator", "CalculatorApp|ApplicationFrameHost") }
    "^notepad$" { return @("notepad.exe", "Notepad", "Notepad|notepad") }
    "^(vs ?code|code)$" { return @("code", "Visual Studio Code", "Code") }
    "^(file )?explorer$" { return @("explorer.exe", "File Explorer", "explorer") }
    "^(terminal|wt)$" { return @("wt.exe", "Terminal", "WindowsTerminal") }
    "^((windows )?settings)$" { return @("ms-settings:", "Settings", "ApplicationFrameHost|SystemSettings") }
    "^((microsoft|ms) )?excel$" { return (Find-OfficeApp "EXCEL.EXE" "Excel") }
    "^((microsoft|ms) )?word$" { return (Find-OfficeApp "WINWORD.EXE" "Word") }
    "^((microsoft|ms) )?powerpoint$" { return (Find-OfficeApp "POWERPNT.EXE" "PowerPoint") }
    "^(ms ?paint|(microsoft )?paint)$" { return @("mspaint.exe", "Paint", "mspaint") }
    "^vlc( media player)?$" {
      foreach ($d in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) { $v = Join-Path $d "VideoLAN\VLC\vlc.exe"; if ($d -and (Test-Path -LiteralPath $v)) { return @($v, "VLC media player", "vlc") } }
      return @("vlc.exe", "VLC media player", "vlc")
    }
    # A file with no app named: no program; the file opens in its default app.
    "^default app$" { return @("", "", "") }
    default {
      # An exe path: its windows are found by process ("seek.exe" -> process seek).
      if ($name -match '\.exe$' -and $name -match '[\\/]') {
        $pn = [IO.Path]::GetFileNameWithoutExtension($name)
        return @($name, $pn, $pn)
      }
      # An installed app by its Start Menu name ("Seek", "Obsidian", "Todoist").
      $inst = Find-InstalledApp $name
      if ($null -ne $inst) { return $inst }
      return @($name, $name, "")
    }
  }
}

# Start Menu shortcuts, indexed once per worker (a directory listing, ~20 ms). Exact name only, so a
# window title ("Fix Tray Restore Flash") never turns into an app launch.
$script:startMenuIndex = $null
function Find-InstalledApp([string]$name) {
  $k = $name.Trim().ToLowerInvariant()
  if (-not $k -or $k.StartsWith("@")) { return $null }
  if ($null -eq $script:startMenuIndex) {
    $script:startMenuIndex = @{}
    foreach ($root in @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs", "$env:ProgramData\Microsoft\Windows\Start Menu\Programs")) {
      try {
        foreach ($f in [IO.Directory]::EnumerateFiles($root, "*.lnk", [IO.SearchOption]::AllDirectories)) {
          $bn = [IO.Path]::GetFileNameWithoutExtension($f).ToLowerInvariant()
          if (-not $script:startMenuIndex.ContainsKey($bn)) { $script:startMenuIndex[$bn] = $f }
        }
      } catch {}
    }
  }
  $lnk = $script:startMenuIndex[$k]
  if (-not $lnk) {
    # A Store app ("Media Player", "Sound Recorder"): it has no .lnk; start it by its app ID.
    if ($null -eq $script:startApps) {
      $script:startApps = @{}
      try { foreach ($sa in @(Get-StartApps)) { $sn = ([string]$sa.Name).ToLowerInvariant(); if ($sn -and -not $script:startApps.ContainsKey($sn)) { $script:startApps[$sn] = [string]$sa.AppID } } } catch {}
    }
    $aid = $script:startApps[$k]
    if ($aid -and $aid -match '!') { return @("shell:AppsFolder\$aid", $name.Trim(), "") }
    return $null
  }
  $target = ""
  try { $target = [string](New-Object -ComObject WScript.Shell).CreateShortcut($lnk).TargetPath } catch {}
  if (-not $target -or $target -notmatch '\.exe$' -or $target -match '\\(explorer|cmd|powershell|pwsh|rundll32)\.exe$') { return $null }
  return @($target, [IO.Path]::GetFileNameWithoutExtension($lnk), [IO.Path]::GetFileNameWithoutExtension($target))
}

# The cells of the active sheet in an Excel window, as rows of text (the used range, up to 60 rows by
# 15 columns): the accessibility tree only holds the cells on screen, and few of them. "" if not Excel.
function Get-ExcelSheetText([IntPtr]$hwnd) {
  try {
    $root = [UniversalNativeInput]::RootOf($hwnd)
    if ([UniversalNativeInput]::GetClassNameSafe($root) -ne "XLMAIN") { return "" }
    Initialize-OfficeOM
    $win = [AgateOfficeOM]::WindowObject($root, "EXCEL7")
    if ($null -eq $win) { return "" }
    $sheet = $win.ActiveSheet
    $used = $sheet.UsedRange
    $r0 = [int]$used.Row; $c0 = [int]$used.Column
    $nr = [Math]::Min([int]$used.Rows.Count, 60); $nc = [Math]::Min([int]$used.Columns.Count, 15)
    $block = $sheet.Range($sheet.Cells.Item($r0, $c0), $sheet.Cells.Item($r0 + $nr - 1, $c0 + $nc - 1))
    $vals = $block.Value2
    $colName = { param([int]$n) $t = ""; while ($n -gt 0) { $m = ($n - 1) % 26; $t = [string][char](65 + $m) + $t; $n = [int][Math]::Floor(($n - 1) / 26) }; $t }
    $sb = New-Object System.Text.StringBuilder
    $cols = @(for ($j = 0; $j -lt $nc; $j++) { & $colName ($c0 + $j) })
    [void]$sb.Append("Sheet '$($sheet.Name)' $($used.Address($false, $false)) ($([int]$used.Rows.Count) rows x $([int]$used.Columns.Count) columns); active cell $($win.ActiveCell.Address($false, $false))")
    [void]$sb.Append([Environment]::NewLine + "     " + ($cols -join " | "))
    for ($i = 1; $i -le $nr; $i++) {
      $cells = @(for ($j = 1; $j -le $nc; $j++) { $v = if ($nr -eq 1 -and $nc -eq 1) { $vals } else { $vals[$i, $j] }; if ($null -eq $v) { "" } else { ([string]$v).Replace([Environment]::NewLine, " ") } })
      [void]$sb.Append([Environment]::NewLine + ("{0,3}: " -f ($r0 + $i - 1)) + ($cells -join " | "))
    }
    if ([int]$used.Rows.Count -gt $nr) { [void]$sb.Append([Environment]::NewLine + "... $([int]$used.Rows.Count - $nr) more rows") }
    return $sb.ToString()
  } catch { return "" }
}

# The contents of the folder an Explorer window shows (up to 80 items): full names with extensions,
# type, size and date, from the Shell itself. The accessibility tree hides extensions and holds only
# the rows on screen, often without their sizes. "" if the window is not Explorer.
function Get-ExplorerFolderText([IntPtr]$hwnd) {
  try {
    $root = [UniversalNativeInput]::RootOf($hwnd)
    if ([UniversalNativeInput]::GetClassNameSafe($root) -ne "CabinetWClass") { return "" }
    $view = Get-ExplorerShellView ([long]$root)
    if ($null -eq $view) { return "" }
    $folder = $view.Document.Folder
    $items = @($folder.Items())
    $nl = [Environment]::NewLine
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append("$([string]$folder.Self.Path) ($($items.Count) items) - name | type | size | modified")
    $n = 0
    foreach ($it in $items) {
      if ($n -ge 80) { [void]$sb.Append($nl + "... $($items.Count - 80) more"); break }
      $p = [string]$it.Path
      $nm = if ($p -and -not $p.StartsWith("::")) { [IO.Path]::GetFileName($p) } else { [string]$it.Name }
      $size = if ($it.IsFolder) { "" } else { "$([long]$it.Size) bytes" }
      $when = ""; try { $when = ([DateTime]$it.ModifyDate).ToString("yyyy-MM-dd HH:mm") } catch {}
      $type = if ($it.IsFolder) { "folder" } else { [string]$it.Type }
      [void]$sb.Append($nl + "- $nm | $type | $size | $when")
      $n++
    }
    return $sb.ToString()
  } catch { return "" }
}

# The UI Automation element for a window; a UWP frame whose content is still a separate window reads that.
function Get-UiaWindowElement([IntPtr]$h) {
  [void][UniversalNativeInput]::ResumeIfSuspended($h)
  $core = [UniversalNativeInput]::DetachedCoreWindow($h)
  if ($core -ne [IntPtr]::Zero) { try { return [System.Windows.Automation.AutomationElement]::FromHandle($core) } catch {} }
  return [System.Windows.Automation.AutomationElement]::FromHandle($h)
}

function Get-UiaTargetWindow([string]$appFilter) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  # "@last" = the window the previous snapshot/action targeted, so post-action readback
  # (--query/--snap) never silently reads whatever app happens to be in front.
  if ($appFilter -eq "@last") {
    $lh = [IntPtr][long]$script:lastTargetHwnd
    if ($lh -ne [IntPtr]::Zero -and [UniversalNativeInput]::IsWindow($lh)) {
      if ([UniversalNativeInput]::IsIconic($lh)) { [void][UniversalNativeInput]::RestoreBackgroundWindow($lh) }
      try { return Get-UiaWindowElement $lh } catch {}
    }
    # The window is gone (closed, crashed). NEVER fall back to the app in front: that is the user's
    # (WhatsApp, a document...), and reading or clicking it would act on the wrong app. The caller
    # gets "not found" and reopens its own app by name.
    return $null
  }
  if ([string]::IsNullOrWhiteSpace($appFilter)) {
    $fg = [UniversalNativeInput]::GetForegroundWindow()
    if ($fg -ne [IntPtr]::Zero) {
      try { return [System.Windows.Automation.AutomationElement]::FromHandle($fg) } catch {}
    }
    return $root
  }
  $resolved = Resolve-KnownExecutable $appFilter
  $expectedProc = if ($resolved.Count -ge 3) { [string]$resolved[2] } else { "" }
  $needle = if (-not [string]::IsNullOrWhiteSpace($expectedProc)) { [string]$resolved[1] } else { $appFilter }
  # Process-aware Win32 lookup so e.g. "Calculator" never matches a terminal tab titled "OC | Agate Calculator"
  $hwnd = [UniversalNativeInput]::FindWindowByTitle($needle, $expectedProc)
  # A known app whose only window is hidden or cloaked (suspended) is not really open.
  # (A UWP app opened in the background stays cloaked but is live: its content window is separate.)
  if ($hwnd -ne [IntPtr]::Zero -and $expectedProc -and -not [UniversalNativeInput]::IsLiveAppWindow($hwnd)) { $hwnd = [IntPtr]::Zero }
  if ($hwnd -ne [IntPtr]::Zero) {
    # Minimized windows cannot expose live UIA trees until woken; restore silently BEHIND the user's
    # active app (SW_SHOWNOACTIVATE + HWND_BOTTOM) so background agents drive minimized apps with zero focus stealing!
    if ([UniversalNativeInput]::IsIconic($hwnd)) {
      [void][UniversalNativeInput]::RestoreBackgroundWindow($hwnd)
    }
    try { return Get-UiaWindowElement $hwnd } catch {}
  }
  # A known app (calc, explorer, notepad...) is found by process above; if it isn't there, it isn't
  # open: skip the slow name walk over every top-level window.
  if (-not [string]::IsNullOrWhiteSpace($expectedProc)) { return $null }
  # Fallback: normalized UIA root walk
  $normFilter = [UniversalNativeInput]::NormalizeText($appFilter)
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $child = $walker.GetFirstChild($root)
  while ($null -ne $child) {
    try {
      $name = [UniversalNativeInput]::NormalizeText([string]$child.Current.Name)
      if ($name -and $name.IndexOf($normFilter, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        return $child
      }
    } catch {}
    $child = $walker.GetNextSibling($child)
  }
  return $null
}

function Matches-Query($el, [string]$query) {
  if ([string]::IsNullOrWhiteSpace($query)) { return $true }
  $hay = "$($el.role) $($el.name) $($el.automationId) $($el.value)".ToLowerInvariant()
  $q = $query.Trim().ToLowerInvariant()
  if ($hay.Contains($q)) { return $true }
  foreach ($word in ($q -split '\s+')) {
    if ($word.Length -gt 1 -and $hay.Contains($word)) { return $true }
  }
  return $false
}

function Get-QuickWindowState([long]$hwndVal = 0) {
  $fg = if ($hwndVal -ne 0) { [IntPtr]$hwndVal } else { [UniversalNativeInput]::GetForegroundWindow() }
  $title = [UniversalNativeInput]::GetTitleSafe($fg)
  $focused = $null
  try {
    $fe = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($null -ne $fe) {
      $fc = $fe.Current
      $fRole = ($fc.ControlType.ProgrammaticName -replace '^ControlType\.', '')
      $fVal = $null
      $fvp = $null
      if ($fe.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$fvp)) {
        try { $fVal = $fvp.Current.Value } catch {}
      }
      $focused = @{ role = $fRole; name = $fc.Name; automationId = $fc.AutomationId; value = $fVal }
    }
  } catch {}
  return @{ windowTitle = $title; focused = $focused }
}

function Take-UiaSnapshot([string]$appFilter, [int]$maxDepth, [int]$maxNodes, [string]$query, [bool]$disableDiffing, [string]$rootRef = "") {
  $target = $null
  if (-not [string]::IsNullOrWhiteSpace($rootRef)) {
    $rk = if ($rootRef.StartsWith("@")) { $rootRef } else { "@$rootRef" }
    $target = $script:uiaMap[$rk]
    if ($null -eq $target) {
      return @{ ok = $false; code = "STALE_REF"; error = "STALE_REF: Subtree root $rk not found - take a fresh os.snapshot" }
    }
  } else {
    $target = Get-UiaTargetWindow $appFilter
  }
  if ($null -eq $target) {
    $avail = @([UniversalNativeInput]::ListWindows() | Select-Object -First 8 | ForEach-Object { $_.title })
    return @{ ok = $false; error = "No window matching '$appFilter'. Available: $($avail -join ' | ')"; code = "WINDOW_NOT_FOUND"; availableWindows = $avail }
  }
  $script:uiaGen += 1
  # Remember which top-level window owns every ref so actions can check liveness, restore
  # minimized windows and pin readback to the same window.
  $targetHwnd = 0
  if (-not [string]::IsNullOrWhiteSpace($rootRef) -and $script:uiaRefHwnd.ContainsKey($rk)) {
    $targetHwnd = [long]$script:uiaRefHwnd[$rk]
  } else {
    try { $targetHwnd = [long][UniversalNativeInput]::RootOf([IntPtr]$target.Current.NativeWindowHandle) } catch {}
  }
  if ($targetHwnd -ne 0) { $script:lastTargetHwnd = $targetHwnd; [UniversalDesktopOverlay]::SetTarget([long]$targetHwnd) }
  if ([string]::IsNullOrWhiteSpace($rootRef)) { $script:uiaMap = @{}; $script:uiaRefHwnd = @{}; $script:uiaRefName = @{} }
  $isChromiumWin = $false
  try {
    $th = [IntPtr]$target.Current.NativeWindowHandle
    if ($th -ne [IntPtr]::Zero) {
      $cls = [UniversalNativeInput]::GetClassNameSafe($th)
      $isChromiumWin = ($cls -match 'Chrome_WidgetWin|Electron')
    }
  } catch {}
  if ($isChromiumWin -and [string]::IsNullOrWhiteSpace($rootRef)) { Sync-WebTree $target }
  $allElements = New-Object System.Collections.ArrayList
  $staticTexts = New-Object System.Collections.ArrayList
  $statusBarNodes = New-Object System.Collections.ArrayList
  # A query is a search: off-screen text counts too (a value further down a page, a virtualized row).
  $hasQuery = -not [string]::IsNullOrWhiteSpace($query)
  $usedCompiledWalker = $false
  try {
    $walkRes = [UniversalUiaWalker]::Walk($target, $maxDepth, $maxNodes, $hasQuery, $isChromiumWin, [long]$targetHwnd, $script:uiaMap, $script:uiaRefHwnd, $script:uiaRefName)
    $allElements = $walkRes.Elements
    $staticTexts = $walkRes.StaticTexts
    $statusBarNodes = $walkRes.StatusBarNodes
    $usedCompiledWalker = $true
  } catch {
    $usedCompiledWalker = $false
  }

  if (-not $usedCompiledWalker) {
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  # SOTA UIA CacheRequest: prefetch all properties & pattern availability flags in batched COM calls
  # instead of 10-12 cross-process COM round-trips per control (5x-15x faster snapshots on WinUI/UWP/Win32).
  $cr = New-Object System.Windows.Automation.CacheRequest
  $cr.TreeScope = [System.Windows.Automation.TreeScope]::Element -bor [System.Windows.Automation.TreeScope]::Children
  $cr.TreeFilter = [System.Windows.Automation.Automation]::ControlViewCondition
  $cr.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::NameProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsTogglePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsSelectionItemPatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsExpandCollapsePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsScrollPatternAvailableProperty)
  $cr.Add([System.Windows.Automation.ScrollPattern]::VerticallyScrollableProperty)
  $cr.Add([System.Windows.Automation.ScrollPattern]::HorizontallyScrollableProperty)
  $cr.Add([System.Windows.Automation.ValuePattern]::ValueProperty)

  $queue = New-Object System.Collections.Queue
  $seenTexts = @{}
  $textCap = if ($hasQuery) { 400 } else { 40 }
  $queueCap = [Math]::Max(320, $maxNodes * 4)
  $scope = $cr.Activate()
  try {
    $cachedRoot = $target.GetUpdatedCache($cr)
    # Tuple: (element, logicalDepth, rawDepth, childrenCached)
    $queue.Enqueue(@($cachedRoot, 0, 0, $true))
    $idx = $script:uiaMap.Count

    while ($queue.Count -gt 0 -and $idx -lt $maxNodes) {
      $pair = $queue.Dequeue()
      $node = $pair[0]
      $depth = $pair[1]
      $rawDepth = if ($pair.Count -ge 3) { $pair[2] } else { $depth }
      $hasChildrenCached = if ($pair.Count -ge 4) { [bool]$pair[3] } else { $true }
      try {
        $c = $node.Cached
        $role = ($c.ControlType.ProgrammaticName -replace '^ControlType\.', '')
        if ($role -eq "StatusBar" -and $statusBarNodes.Count -lt 2) { [void]$statusBarNodes.Add($node) }
        $patterns = @()
        $val = $null
        if ([bool]$node.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty)) { $patterns += "Invoke" }
        if ([bool]$node.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty)) {
          $patterns += "Value"
          try {
            $rawVal = $node.GetCachedPropertyValue([System.Windows.Automation.ValuePattern]::ValueProperty, $true)
            if ($rawVal -ne [System.Windows.Automation.AutomationElement]::NotSupported) { $val = [string]$rawVal }
          } catch {}
        }
        if ([string]::IsNullOrEmpty($val) -and $role -eq "ComboBox" -and -not $c.IsOffscreen) {
          # Drop-down lists (Settings' display resolution, Character Map's font) expose their current
          # choice only through the Selection pattern: without it the agent cannot tell what is set.
          $sp = $null
          try {
            if ($node.TryGetCurrentPattern([System.Windows.Automation.SelectionPattern]::Pattern, [ref]$sp)) {
              $sel = @($sp.Current.GetSelection())
              if ($sel.Count -gt 0) { $val = [string]$sel[0].Current.Name }
            }
          } catch {}
          if ([string]::IsNullOrEmpty($val)) {
            # Some list boxes keep it in a child text or edit control instead.
            try {
              $kid = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetFirstChild($node)
              for ($k = 0; $null -ne $kid -and $k -lt 3 -and [string]::IsNullOrEmpty($val); $k++) {
                $kr = $kid.Current.ControlType.ProgrammaticName
                if ($kr -match 'Text|Edit') { $val = [string]$kid.Current.Name }
                $kid = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetNextSibling($kid)
              }
            } catch {}
          }
        }
        if ([string]::IsNullOrEmpty($val) -and $role -eq "Edit") {
          $tp = $null
          if ($node.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
            try { $val = $tp.DocumentRange.GetText(256).Trim() } catch {}
          }
        }
        # A document body (Word, WordPad, a PDF or mail reader): its text is the content the task is
        # about. Its name is only "Page 1 content"; read the text itself, the first ~3,000 characters.
        if ($role -eq "Document" -and -not $c.IsOffscreen) {
          $tp = $null
          if ($node.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
            try { $docText = ($tp.DocumentRange.GetText(3000) -replace '\s+', ' ').Trim(); if ($docText.Length -gt ([string]$val).Length) { $val = $docText } } catch {}
          }
        }
        if ([bool]$node.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsTogglePatternAvailableProperty)) { $patterns += "Toggle" }
        if ([bool]$node.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsSelectionItemPatternAvailableProperty)) { $patterns += "Select" }
        if ([bool]$node.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsExpandCollapsePatternAvailableProperty)) { $patterns += "Expand" }
        $scrollable = $false
        if ([bool]$node.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsScrollPatternAvailableProperty)) {
          try {
            $vScr = $node.GetCachedPropertyValue([System.Windows.Automation.ScrollPattern]::VerticallyScrollableProperty, $true)
            $hScr = $node.GetCachedPropertyValue([System.Windows.Automation.ScrollPattern]::HorizontallyScrollableProperty, $true)
            if (($vScr -eq $true) -or ($hScr -eq $true)) {
              $patterns += "Scroll"
              $scrollable = $true
            }
          } catch {}
        }

        $isInteractive = ($patterns.Count -gt 0) -or ($role -in @("Button","Edit","CheckBox","RadioButton","ComboBox","MenuItem","TabItem","Hyperlink","ListItem","TreeItem","DataItem","Slider"))
        $isWebContainer = $isChromiumWin -and ($role -in @("Group","Custom","Pane","Document","Section"))
        if ($isWebContainer -and $isInteractive) {
          # Chromium reports a Value pattern on plain wrapper divs; only real actions make them controls.
          $isInteractive = @($patterns | Where-Object { $_ -ne "Value" }).Count -gt 0
        }
        if ($isInteractive -and -not $c.IsOffscreen) {
          $idx += 1
          $ref = "@d$idx"
          $script:uiaMap[$ref] = $node
          $script:uiaRefHwnd[$ref] = $targetHwnd
          $script:uiaRefName[$ref] = @{ name = [string]$c.Name; role = $role }
          $r = $c.BoundingRectangle
          $rect = $null
          if (-not [double]::IsInfinity($r.Left) -and -not [double]::IsNaN($r.Left)) {
            $rect = @{ x = [int][Math]::Round($r.Left); y = [int][Math]::Round($r.Top); width = [int][Math]::Round($r.Width); height = [int][Math]::Round($r.Height) }
          }
          [void]$allElements.Add(@{
            ref = $ref
            role = $role
            name = $c.Name
            automationId = $c.AutomationId
            value = $val
            enabled = $c.IsEnabled
            scrollable = $scrollable
            patterns = $patterns
            rect = $rect
          })
        } elseif ($role -eq "Text" -and (-not $c.IsOffscreen -or $hasQuery) -and $staticTexts.Count -lt $textCap) {
          # Labels, results and status lines: the agent must be able to read them, not just click.
          $tn = ([string]$c.Name).Trim()
          if ($tn.Length -gt 0 -and -not $seenTexts.ContainsKey($tn)) {
            $seenTexts[$tn] = $true
            [void]$staticTexts.Add($(if ($tn.Length -gt 200) { $tn.Substring(0, 200) + "…" } else { $tn }))
          }
        }

        # agent-desktop Web Wrapper depth-skipping: anonymous Chromium/Electron Group/Custom/Pane containers
        # do not burn logical depth budget (guarded by rawDepth < 24 so deep DOM trees stay fast).
        # In web/Electron apps every layout div is a Group: containers (named or not, with generated ids
        # like "_r_25_") cost no depth, so deep pages (settings panes, dialogs) are reached; maxNodes bounds it.
        $isTransparentWrapper = $isWebContainer -and (-not $isInteractive)
        $nextDepth = if ($isTransparentWrapper) { $depth } else { $depth + 1 }
        # Skip expanding off-screen virtualized list/tree/menu subtrees on non-query snapshots,
        # and fetch CachedChildren lazily only when actually expanding a dequeued node (eliminates
        # 60-85% of cross-process COM GetUpdatedCache calls on Electron/Chromium/WinUI trees).
        $skipOffscreenSubtree = (-not $hasQuery) -and $c.IsOffscreen -and ($role -in @("ListItem","TreeItem","DataItem","MenuItem","TabItem","Table","DataGrid"))
        if ($depth -lt $maxDepth -and $rawDepth -lt 24 -and -not $skipOffscreenSubtree -and $queue.Count -lt $queueCap) {
          $expandNode = $node
          if (-not $hasChildrenCached) {
            try { $expandNode = $node.GetUpdatedCache($cr) } catch { $expandNode = $null }
          }
          if ($null -ne $expandNode) {
            $children = $expandNode.CachedChildren
            for ($ci = 0; $ci -lt $children.Count -and $queue.Count -lt $queueCap; $ci++) {
              $queue.Enqueue(@($children[$ci], $nextDepth, $rawDepth + 1, $false))
            }
          }
        }
      } catch {}
    }
  } finally {
    if ($null -ne $scope) { $scope.Dispose() }
  }
  }

  $winTitle = ""
  try { $winTitle = $target.Current.Name } catch {}
  $filtered = @($allElements | Where-Object { Matches-Query $_ $query })

  # Incremental AX state diffing (unless disableDiffing or query filter requested)
  $winKey = if ([string]::IsNullOrWhiteSpace($winTitle)) { "__root__" } else { $winTitle }
  $prevSigs = $script:prevSnapshotByWindow[$winKey]
  $currSigs = @{}
  foreach ($el in $allElements) {
    $k = "$($el.role)|$($el.automationId)|$($el.name)"
    $currSigs[$k] = "$($el.value)|$($el.enabled)|$($el.ref)"
  }
  $script:prevSnapshotByWindow[$winKey] = $currSigs

  $diffInfo = $null
  if (-not $disableDiffing -and [string]::IsNullOrWhiteSpace($query) -and $null -ne $prevSigs) {
    $added = @()
    $changed = @()
    $removed = @()
    foreach ($el in $allElements) {
      $k = "$($el.role)|$($el.automationId)|$($el.name)"
      if (-not $prevSigs.ContainsKey($k)) { $added += $el }
      elseif ($prevSigs[$k] -ne $currSigs[$k]) { $changed += $el }
    }
    foreach ($k in $prevSigs.Keys) {
      if (-not $currSigs.ContainsKey($k)) { $removed += $k }
    }
    $diffInfo = @{
      isDiff = $true
      addedCount = $added.Count
      changedCount = $changed.Count
      removedCount = $removed.Count
      added = $added
      changed = $changed
      removed = $removed
    }
  }

  $statusBarTexts = @()
  if ([string]::IsNullOrWhiteSpace($query)) {
    try {
      $sb = if ($statusBarNodes.Count -gt 0) { $statusBarNodes[0] } else { $null }
      # Never run unbounded FindFirst(Descendants, StatusBar) on Chromium/Electron windows:
      # walking 5,000-25,000 DOM UIA nodes just to miss a native StatusBar stalls snapshots by 1.5-6s!
      if ($null -eq $sb -and -not $isChromiumWin) {
        $sbCond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::StatusBar
        )
        $sb = $target.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $sbCond)
      }
      if ($null -ne $sb) {
        $txtCond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Text
        )
        $txts = $sb.FindAll([System.Windows.Automation.TreeScope]::Descendants, $txtCond)
        foreach ($t in $txts) {
          $nm = [string]$t.Current.Name
          if (-not [string]::IsNullOrWhiteSpace($nm)) { $statusBarTexts += $nm.Trim() }
        }
      }
    } catch {}
  }

  $sheetText = ""
  if ([string]::IsNullOrWhiteSpace($query)) { try { $sheetText = Get-ExcelSheetText ([IntPtr][long]$target.Current.NativeWindowHandle) } catch {} }
  $folderText = ""
  if ([string]::IsNullOrWhiteSpace($query)) { try { $folderText = Get-ExplorerFolderText ([IntPtr][long]$target.Current.NativeWindowHandle) } catch {} }

  return @{
    ok = $true
    gen = $script:uiaGen
    windowTitle = $winTitle
    sheet = $sheetText
    folder = $folderText
    statusBar = ($statusBarTexts -join " | ")
    totalCount = $allElements.Count
    truncated = ($queue.Count -gt 0)
    remainingCount = $queue.Count
    elements = $filtered
    texts = $(
      # Skip text that merely repeats a control's own name (list rows, button captions).
      $ctlNames = @{}; foreach ($el in $allElements) { if ($el.name) { $ctlNames[[string]$el.name] = $true } }
      $tx = @($staticTexts | Where-Object { -not $ctlNames.ContainsKey($_) })
      if ([string]::IsNullOrWhiteSpace($query)) { $tx } else {
        # Each match plus the line after it: labels and their values are neighbours ("Edition", "Windows 11 Home").
        $keep = New-Object System.Collections.ArrayList
        for ($ti = 0; $ti -lt $tx.Count; $ti++) {
          if ($tx[$ti].IndexOf($query, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            if (-not $keep.Contains($tx[$ti])) { [void]$keep.Add($tx[$ti]) }
            if ($ti + 1 -lt $tx.Count -and -not $keep.Contains($tx[$ti + 1])) { [void]$keep.Add($tx[$ti + 1]) }
          }
        }
        @($keep)
      }
    )
    diff = $diffInfo
  }
}

# ---------------------------------------------------------------------------------------------
# Safe ref actions. Every clickRef/fillRef (single or batched) goes through these:
#   1. the ref must still exist and its window must still be alive        -> else STALE_REF
#   2. a minimized owner window is restored silently behind the user's app
#   3. background UIA patterns first (Invoke/Toggle/Select/Expand, Value, WM_SETTEXT/WM_CHAR)
#   4. physical input only as a last resort, and only when the click point provably belongs to the
#      target process; delivery "auto" swaps the foreground briefly and hands it (and the cursor)
#      back, "background" refuses with BACKGROUND_UNAVAILABLE instead.
# Nothing here ever reports ok:true for input that went somewhere else.
# ---------------------------------------------------------------------------------------------
# Read-only probe for wait conditions: finds text without touching the @dN ref map, so a wait
# inside a batch never renumbers the refs that later steps use.
function Find-UiaText([string]$appFilter, [string]$needle) {
  $win = Get-UiaTargetWindow $appFilter
  if ($null -eq $win) { return $null }
  $q = $needle.Trim()
  $cr = New-Object System.Windows.Automation.CacheRequest
  $cr.Add([System.Windows.Automation.AutomationElement]::NameProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
  $cr.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::None
  $scope = $cr.Activate()
  try {
    $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($e in $all) {
      $n = [string]$e.Cached.Name
      if ($n -and $n.IndexOf($q, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        return @{ name = $n; enabled = [bool]$e.Cached.IsEnabled; role = ($e.Cached.ControlType.ProgrammaticName -replace '^ControlType\.', '') }
      }
    }
  } catch {} finally { $scope.Dispose() }
  return $null
}

# Chromium/Electron windows that are covered by another window stop producing frames, and their
# accessibility tree only updates with a frame: after a click the tree keeps showing the old page
# until the next action. A no-op ScrollIntoView on the page root forces that update (no visible
# change, no focus change). Called before every read of such a window.
$script:webDocCache = @{}
$script:webDocLastSync = @{}
function Sync-WebTree($winEl) {
  if ($null -eq $winEl) { return }
  try {
    $h = [IntPtr]$winEl.Current.NativeWindowHandle
    if ($h -eq [IntPtr]::Zero) { return }
    if ([UniversalNativeInput]::GetClassNameSafe($h) -notmatch '^Chrome_WidgetWin') { return }
    # Foreground Chromium/Electron windows already produce live frames; recently synced ones need no repeat sleep.
    if ([UniversalNativeInput]::GetForegroundWindow() -eq $h) { return }
    $key = [long]$h
    $nowTicks = [DateTime]::UtcNow.Ticks
    if ($script:webDocLastSync.ContainsKey($key) -and (($nowTicks - [long]$script:webDocLastSync[$key]) -lt 2000000)) { return }
    $doc = $script:webDocCache[$key]
    $p = $null
    $okDoc = $false
    if ($null -ne $doc) { try { $okDoc = $doc.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p) } catch { $okDoc = $false } }
    if (-not $okDoc) {
      $c = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
      $doc = $winEl.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $c)
      if ($null -eq $doc) { return }
      $script:webDocCache[$key] = $doc
      if (-not $doc.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p)) { return }
    }
    $p.ScrollIntoView()
    $script:webDocLastSync[$key] = [DateTime]::UtcNow.Ticks
    Start-Sleep -Milliseconds 30
  } catch {}
}

function Wait-UiaCondition([string]$appFilter, [string]$wantText, [string]$wantEnabled, [string]$wantWinTitle, [int]$timeoutMs) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
    if (-not [string]::IsNullOrWhiteSpace($wantWinTitle)) {
      $wins = @([UniversalNativeInput]::ListWindows() | Where-Object { $_.title.IndexOf($wantWinTitle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })
      if ($wins.Count -gt 0) { return @{ ok = $true; condition = "windowTitle"; windows = $wins; waitedMs = [int]$sw.ElapsedMilliseconds } }
    } else {
      $needle = if (-not [string]::IsNullOrWhiteSpace($wantEnabled)) { $wantEnabled } else { $wantText }
      Sync-WebTree (Get-UiaTargetWindow $appFilter)
      $hit = Find-UiaText $appFilter $needle
      if ($null -ne $hit -and ([string]::IsNullOrWhiteSpace($wantEnabled) -or $hit.enabled)) {
        return @{ ok = $true; condition = $(if ($wantEnabled) { "enabled" } else { "text" }); matched = $hit; waitedMs = [int]$sw.ElapsedMilliseconds }
      }
    }
    if ([AgatePresence]::StopActive()) { return @{ ok = $false; code = "STOPPED_BY_USER"; error = $script:stoppedError; waitedMs = [int]$sw.ElapsedMilliseconds } }
    # Most UI settles within a few hundred ms: check often at first, then ease off.
    Start-Sleep -Milliseconds $(if ($sw.ElapsedMilliseconds -lt 800) { 40 } else { 100 })
  }
  $what = if ($wantWinTitle) { "window '$wantWinTitle'" } elseif ($wantEnabled) { "'$wantEnabled' to be enabled" } else { "text '$wantText'" }
  return @{ ok = $false; code = "WAIT_TIMEOUT"; error = "Timed out after $($timeoutMs)ms waiting for $what"; waitedMs = [int]$sw.ElapsedMilliseconds }
}

# Name targeting: "Save", "Button:Save" or "button:Save" resolve to a control in the target window
# (the window set by the last snapshot/action/"app" step; never whatever app the user has in front).
$script:nameRefSeq = 0
function Resolve-TargetRef([string]$target, [string]$appFilter, [string]$purpose) {
  $t = $target.Trim()
  if ($t -match '^@?[dt]\d+$') { return @{ ok = $true; ref = $t } }
  $role = ""
  $name = $t
  if ($t -match '^([A-Za-z]+):(.+)$') { $role = $Matches[1]; $name = $Matches[2] }
  $name = $name.Trim().Trim('"').Trim("'")
  if (-not $name) { return @{ ok = $false; code = "NOT_FOUND"; error = "Empty control name" } }
  $filter = if ($appFilter) { $appFilter } else { "@last" }
  if ($filter -eq "@last") {
    $lh = [IntPtr][long]$script:lastTargetHwnd
    if ($lh -eq [IntPtr]::Zero -or -not [UniversalNativeInput]::IsWindow($lh)) {
      return @{ ok = $false; code = "NO_TARGET_WINDOW"; error = "NO_TARGET_WINDOW: no app chosen for '$name'. Pass --app, add an 'app <title>' step, or take a snapshot first." }
    }
  }
  $win = Get-UiaTargetWindow $filter
  if (($null -eq $win -or $win -eq [System.Windows.Automation.AutomationElement]::RootElement) -and $filter -ne "@last") {
    $known = Resolve-KnownExecutable $filter
    if ($known.Count -ge 3 -and [string]$known[2]) {
      $bg = Start-AppInBackground $filter ""
      if ([long]$bg.hwnd -ne 0) { $win = Get-UiaWindowElement ([IntPtr][long]$bg.hwnd) }
    }
  }
  if ($null -eq $win -or $win -eq [System.Windows.Automation.AutomationElement]::RootElement) {
    return @{ ok = $false; code = "NO_TARGET_WINDOW"; error = "NO_TARGET_WINDOW: no window matches '$filter'" }
  }
  Sync-WebTree $win
  $clickRoles = @("Button", "SplitButton", "MenuItem", "Hyperlink", "TabItem", "ListItem", "TreeItem", "DataItem", "CheckBox", "RadioButton", "ComboBox")
  $fillRoles = @("Edit", "ComboBox", "Document", "Spinner")
  $preferred = if ($purpose -eq "fill") { $fillRoles } else { $clickRoles }
  $cr = New-Object System.Windows.Automation.CacheRequest
  $cr.Add([System.Windows.Automation.AutomationElement]::NameProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsTogglePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsSelectionItemPatternAvailableProperty)
  $scope = $cr.Activate()
  $best = $null; $bestScore = -1; $ties = 0
  # What the window shows, for a NOT_FOUND that says why ("Calculator is in Date calculation mode")
  # instead of only "not found": the agent can then switch mode or view in one step.
  $visible = New-Object System.Collections.Generic.List[string]
  try {
    # Fast path 0 (0ms): check already-snapshotted @dN elements in the same target window before any UIA walk.
    $winHwnd = 0
    try { $winHwnd = [long]$win.Current.NativeWindowHandle } catch {}
    if ($winHwnd -ne 0 -and $script:uiaRefName.Count -gt 0) {
      foreach ($rk in @($script:uiaRefName.Keys)) {
        if ($script:uiaRefHwnd[$rk] -ne $winHwnd) { continue }
        $meta = $script:uiaRefName[$rk]
        if (-not $meta -or -not ($meta.name -ieq $name)) { continue }
        if ($role -and -not ($role -ieq $meta.role)) { continue }
        $cachedEl = $script:uiaMap[$rk]
        if ($null -ne $cachedEl) {
          try {
            if ([string]$cachedEl.Current.Name -ieq $name -and -not $cachedEl.Current.IsOffscreen) {
              return @{ ok = $true; ref = $rk; name = [string]$meta.name; role = [string]$meta.role; fromCache = $true }
            }
          } catch {}
        }
      }
    }
    # Fast path 1: let UI Automation match the exact name inside the app (no full-tree walk); only when
    # nothing is named exactly that, search interactive ControlTypes first (skipping thousands of unnamed
    # Electron layout Groups/Customs) before falling back to TrueCondition.
    $AE = [System.Windows.Automation.AutomationElement]
    $CT = [System.Windows.Automation.ControlType]
    $exact = New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $name, [System.Windows.Automation.PropertyConditionFlags]::IgnoreCase)
    $candidates = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $exact)
    if ($null -eq $candidates -or $candidates.Count -eq 0) {
      $isWinChromium = $false
      try { if ($winHwnd -ne 0) { $isWinChromium = ([UniversalNativeInput]::GetClassNameSafe([IntPtr]$winHwnd) -match 'Chrome_WidgetWin|Electron') } } catch {}
      if ($isWinChromium) {
        $roleConds = [System.Windows.Automation.Condition[]]@(
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Button)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Edit)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Hyperlink)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::MenuItem)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::TabItem)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::ListItem)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::TreeItem)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::DataItem)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::CheckBox)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::RadioButton)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::ComboBox)),
          (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Slider))
        )
        $candidates = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.OrCondition($roleConds)))
      }
      if ($null -eq $candidates -or $candidates.Count -eq 0) {
        $candidates = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      }
    }
    foreach ($e in $candidates) {
      $n = [string]$e.Cached.Name
      if (-not $n) { continue }
      $r = $e.Cached.ControlType.ProgrammaticName -replace '^ControlType\.', ''
      if ($visible.Count -lt 15 -and -not $e.Cached.IsOffscreen -and ($preferred -contains $r -or $r -eq "Text") -and
          $n -notmatch '^(Minimize|Maximize|Restore|Close)\b|^System$') {
        $short = if ($n.Length -gt 40) { $n.Substring(0, 40) + "..." } else { $n }
        if (-not $visible.Contains($short)) { [void]$visible.Add($short) }
      }
      if ($role -and $r -ne $role -and -not ($role -ieq $r)) { continue }
      $score = 0
      if ($n -ieq $name) { $score = 300 }
      elseif ($n.StartsWith($name, [System.StringComparison]::OrdinalIgnoreCase)) { $score = 200 }
      elseif ($n.IndexOf($name, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $score = 100 }
      else { continue }
      if ($preferred -contains $r) { $score += 40 } elseif ($r -eq "Text" -or $r -eq "Pane" -or $r -eq "Group") { $score -= 50 }
      if ($e.Cached.IsEnabled) { $score += 10 }
      if (-not $e.Cached.IsOffscreen) { $score += 5 }
      # Two controls with the same name (a list row and the button inside it): pick the one UIA can
      # click in the background, so no real mouse input is needed.
      if ($purpose -ne "fill") {
        $AEp = [System.Windows.Automation.AutomationElement]
        if ([bool]$e.GetCachedPropertyValue($AEp::IsInvokePatternAvailableProperty) -or
            [bool]$e.GetCachedPropertyValue($AEp::IsTogglePatternAvailableProperty)) { $score += 8 }
        elseif ([bool]$e.GetCachedPropertyValue($AEp::IsSelectionItemPatternAvailableProperty)) { $score += 4 }
      }
      if ($score -gt $bestScore) { $best = $e; $bestScore = $score; $ties = 0 } elseif ($score -eq $bestScore) { $ties += 1 }
    }
  } catch {} finally { $scope.Dispose() }
  if ($null -eq $best) {
    $where = try { [string]$win.Current.Name } catch { $filter }
    $shows = if ($visible.Count) { ". It shows: $($visible -join ', ') (the app may be in another mode or view; switch it, or snapshot for every control)" } else { "" }
    return @{ ok = $false; code = "NOT_FOUND"; error = "NOT_FOUND: no control named '$name'$(if ($role) { " ($role)" }) in '$where'$shows" }
  }
  # The cache request runs in Full mode, so $best is already a live element: no second tree walk.
  $live = $best
  $script:nameRefSeq += 1
  $k = "@t$($script:nameRefSeq)"
  $script:uiaMap[$k] = $live
  $wh = 0
  try { $wh = [long]$win.Current.NativeWindowHandle } catch {}
  if ($wh -ne 0) { $script:uiaRefHwnd[$k] = $wh }
  $out = @{ ok = $true; ref = $k; name = [string]$best.Cached.Name; role = ($best.Cached.ControlType.ProgrammaticName -replace '^ControlType\.', '') }
  if ($ties -gt 0) { $out.ambiguous = $ties + 1 }
  return $out
}

# The window's main vertical scroll area (the largest visible one that can still scroll), or $null.
function Get-MainScroller($win) {
  $AE = [System.Windows.Automation.AutomationElement]
  $cond = New-Object System.Windows.Automation.PropertyCondition($AE::IsScrollPatternAvailableProperty, $true)
  $best = $null; $bestArea = 0
  foreach ($e in $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) {
    try {
      $sp = $e.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
      if (-not $sp.Current.VerticallyScrollable -or $sp.Current.VerticalViewSize -ge 99.9) { continue }
      if ($e.Current.IsOffscreen) { continue }
      $r = $e.Current.BoundingRectangle; $area = $r.Width * $r.Height
      if ($area -gt $bestArea) { $best = $sp; $bestArea = $area }
    } catch {}
  }
  return $best
}

# Bring a control into view by name, with no mouse: UIA ScrollItemPattern on the best match (named
# controls first, then any element with that name). "end"/"bottom" and "top" scroll the main
# scrollable area. Works on background windows; the user's pointer and focus are untouched.
function Invoke-ScrollTo([string]$target, [string]$appFilter) {
  $filter = if ($appFilter) { $appFilter } else { "@last" }
  $win = Get-UiaTargetWindow $filter
  if ($null -eq $win -or $win -eq [System.Windows.Automation.AutomationElement]::RootElement) {
    return @{ ok = $false; code = "NO_TARGET_WINDOW"; error = "NO_TARGET_WINDOW: no window matches '$filter'" }
  }
  Sync-WebTree $win
  try { $wh = [long]$win.Current.NativeWindowHandle; if ($wh -ne 0) { $script:lastTargetHwnd = [long][UniversalNativeInput]::RootOf([IntPtr]$wh); [UniversalDesktopOverlay]::SetTarget($script:lastTargetHwnd) } } catch {}
  $AE = [System.Windows.Automation.AutomationElement]
  $name = $target.Trim().Trim('"').Trim("'")
  if ($name -match '^(end|bottom|top|start)$') {
    $pct = if ($name -match '^(end|bottom)$') { 100 } else { 0 }
    # Web/Electron pages: the main content often has no ScrollPattern (only side panels do), so
    # bring the page's last (or first) element into view, i.e. the bottom of the page as a person sees it.
    $docCond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
    $doc = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $docCond)
    if ($null -ne $doc) {
      # Elements come back in page order: take the last one below the visible area (or the first one
      # above it, for top) and scroll it into view. Nothing there means the page is already at that end.
      $vr = $doc.Current.BoundingRectangle
      $pick = $null
      foreach ($e in $doc.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
        try {
          $r = $e.Current.BoundingRectangle
          if ($r.IsEmpty -or $r.Height -le 0) { continue }
          if ($pct -eq 100 -and $r.Top -ge $vr.Bottom - 2) { $pick = $e }
          elseif ($pct -eq 0 -and $r.Bottom -le $vr.Top + 2) { $pick = $e; break }
        } catch {}
      }
      if ($null -eq $pick) { return @{ ok = $true; scrolledTo = $name; alreadyThere = $true } }
      $p = $null
      if ($pick.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p)) {
        try {
          $p.ScrollIntoView()
          Start-Sleep -Milliseconds 150
          return @{ ok = $true; scrolledTo = $name; item = ([string]$pick.Current.Name) }
        } catch {}
      }
    }
    $best = Get-MainScroller $win
    if ($null -eq $best) { return @{ ok = $false; code = "NOT_SCROLLABLE"; error = "NOT_SCROLLABLE: nothing in this window scrolls" } }
    $best.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, $pct)
    Start-Sleep -Milliseconds 120
    return @{ ok = $true; scrolledTo = $name; percent = [Math]::Round($best.Current.VerticalScrollPercent) }
  }
  $exact = New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $name, [System.Windows.Automation.PropertyConditionFlags]::IgnoreCase)
  $found = @($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $exact))
  if ($found.Count -eq 0) {
    $found = @($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) |
      Where-Object { try { ([string]$_.Current.Name).IndexOf($name, [StringComparison]::OrdinalIgnoreCase) -ge 0 } catch { $false } } | Select-Object -First 12)
  }
  # A page that is still loading after the previous click: give the name up to 2.5 s to appear.
  $deadline = [DateTime]::UtcNow.AddMilliseconds(2500)
  while ($found.Count -eq 0 -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 150
    Sync-WebTree $win
    $found = @($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $exact))
  }
  if ($found.Count -eq 0) {
    # Virtualized pages and lists (Settings, long lists) build their rows only as they scroll into
    # view: page through the main scroll area (down from here, then from the top) until the name exists.
    $sp = Get-MainScroller $win
    if ($null -ne $sp) {
      foreach ($pass in 0, 1) {
        if ($pass -eq 1) { try { $sp.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, 0) } catch {}; Start-Sleep -Milliseconds 120 }
        for ($k = 0; $k -lt 25 -and $found.Count -eq 0; $k++) {
          $before = -1
          try { $before = $sp.Current.VerticalScrollPercent; $sp.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::LargeIncrement) } catch { break }
          Start-Sleep -Milliseconds 120
          $found = @($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $exact))
          $after = -1; try { $after = $sp.Current.VerticalScrollPercent } catch {}
          if ($found.Count -eq 0 -and [Math]::Abs($after - $before) -lt 0.5) { break }
        }
        if ($found.Count -gt 0) { break }
      }
    }
  }
  if ($found.Count -eq 0) { return @{ ok = $false; code = "NOT_FOUND"; error = "NOT_FOUND: nothing named '$name' in '$([string]$win.Current.Name)'" } }
  # Controls scroll reliably; static text often reports success without moving.
  $ordered = @($found | Sort-Object { $r = ($_.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''); if ($r -in @("Text","Group","Pane","Custom")) { 1 } else { 0 } })
  foreach ($e in $ordered) {
    try {
      if (-not $e.Current.IsOffscreen) { return @{ ok = $true; target = [string]$e.Current.Name; role = ($e.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''); alreadyVisible = $true } }
      $p = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p)) {
        $p.ScrollIntoView()
        Start-Sleep -Milliseconds 150
        if (-not $e.Current.IsOffscreen) { return @{ ok = $true; target = [string]$e.Current.Name; role = ($e.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '') } }
      }
    } catch {}
  }
  return @{ ok = $false; code = "NOT_SCROLLABLE"; error = "NOT_SCROLLABLE: found '$name' but could not bring it into view" }
}

function Invoke-TargetAction([string]$target, [string]$appFilter, [string]$purpose, [string]$text, [string]$delivery, [bool]$fast) {
  # A click or fill ends any pending Explorer rename; typing right after THIS click may name what it creates.
  $script:explorerRename = $null
  $script:lastClickAt = [DateTime]::UtcNow
  # An Excel cell by its address ("B6"): Excel's accessibility layer accepts a value and reports it
  # back without putting it in the workbook, so write and check it through Excel itself.
  if ($target -match '^\$?[A-Za-z]{1,3}\$?\d{1,7}$' -and $delivery -ne "foreground") {
    $cellRes = @(Invoke-ExcelCell $target $purpose $text) | Where-Object { $_ -is [hashtable] } | Select-Object -Last 1
    if ($null -ne $cellRes) { return $cellRes }
  }
  # A fill on a file or folder in File Explorer renames it (committed, unlike the in-place box).
  if ($purpose -eq "fill" -and $delivery -ne "foreground") {
    $rnRes = @(Invoke-ExplorerItemRename $target $text) | Where-Object { $_ -is [hashtable] } | Select-Object -Last 1
    if ($null -ne $rnRes) { return $rnRes }
  }
  $r = Resolve-TargetRef $target $appFilter $purpose
  # Pages and dialogs that are still loading (Electron/web apps rebuild their tree after each
  # navigation): a name that isn't there yet usually appears within a second or two.
  $deadline = [DateTime]::UtcNow.AddMilliseconds(2500)
  while (-not $r.ok -and $r.code -eq "NOT_FOUND" -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 150
    $r = Resolve-TargetRef $target $appFilter $purpose
  }
  if (-not $r.ok) { $r = Resolve-StaleByName $r $target $appFilter $purpose }
  if (-not $r.ok) { return $r }
  # An Excel cell picked by its @dN ref: same as by address (its name ends with the address).
  if ([string]$r.role -eq "DataItem" -and $delivery -ne "foreground") {
    $cm = [regex]::Match([string]$r.name, '\b([A-Z]{1,3}\d{1,7})\s*$')
    if ($cm.Success) { $cellRes = @(Invoke-ExcelCell $cm.Groups[1].Value $purpose $text) | Where-Object { $_ -is [hashtable] } | Select-Object -Last 1; if ($null -ne $cellRes) { return $cellRes } }
  }
  $res = if ($purpose -eq "fill") { Invoke-RefFill $r.ref $text $delivery } else { Invoke-RefClick $r.ref $delivery $fast }
  if (-not $res.ok -and [string]$res.code -eq "STALE_REF") {
    $again = Resolve-StaleByName $res $target $appFilter $purpose
    if ($again.ok) {
      $res = if ($purpose -eq "fill") { Invoke-RefFill $again.ref $text $delivery } else { Invoke-RefClick $again.ref $delivery $fast }
      $r = $again
    }
  }
  if ($r.name) { $res.target = $r.name; $res.role = $r.role; if ($r.ambiguous) { $res.ambiguous = $r.ambiguous } }
  if ($r.reResolved) { $res.reResolved = $r.reResolved }
  return $res
}

# A @dN ref whose control the app rebuilt (a menu that re-rendered, a page that refreshed): find the
# control again by the name and role it had in the snapshot. Only an unambiguous match counts.
function Resolve-StaleByName($failed, [string]$target, [string]$appFilter, [string]$purpose) {
  if ([string]$failed.code -ne "STALE_REF" -or $target -notmatch '^@?d\d+$') { return $failed }
  $k = if ($target.StartsWith("@")) { $target } else { "@$target" }
  $meta = $script:uiaRefName[$k]
  if ($null -eq $meta -or [string]::IsNullOrWhiteSpace([string]$meta.name)) { return $failed }
  $r2 = Resolve-TargetRef ([string]$meta.name) $appFilter $purpose
  if (-not $r2.ok -or $r2.ambiguous) { return $failed }
  if ($meta.role -and $r2.role -and [string]$r2.role -ne [string]$meta.role) { return $failed }
  $r2.reResolved = "$k was rebuilt by the app; used the control named '$($meta.name)'"
  return $r2
}

function Get-RefTarget([string]$ref) {
  $r = if ($ref.StartsWith("@")) { $ref } else { "@$ref" }
  $el = $script:uiaMap[$r]
  if ($null -eq $el) {
    return @{ ok = $false; ref = $r; code = "STALE_REF"; error = "STALE_REF: Desktop ref $r not found - take a fresh os.snapshot" }
  }
  $hwnd = [IntPtr]::Zero
  if ($script:uiaRefHwnd.ContainsKey($r)) { $hwnd = [IntPtr][long]$script:uiaRefHwnd[$r] }
  if ($hwnd -ne [IntPtr]::Zero -and -not [UniversalNativeInput]::IsWindow($hwnd)) {
    return @{ ok = $false; ref = $r; code = "STALE_REF"; error = "STALE_REF: the window that owned $r was closed - take a fresh os.snapshot" }
  }
  $restored = $false
  if ($hwnd -ne [IntPtr]::Zero -and [UniversalNativeInput]::IsIconic($hwnd)) {
    $restored = [UniversalNativeInput]::RestoreBackgroundWindow($hwnd)
  }
  $pid0 = 0
  try {
    $pid0 = [uint32]$el.Current.ProcessId
    $null = $el.Current.BoundingRectangle
  } catch {
    return @{ ok = $false; ref = $r; code = "STALE_REF"; error = "STALE_REF: Desktop ref $r is no longer available - take a fresh os.snapshot" }
  }
  if ($pid0 -ne 0 -and -not (Get-Process -Id $pid0 -ErrorAction SilentlyContinue)) {
    return @{ ok = $false; ref = $r; code = "STALE_REF"; error = "STALE_REF: the app that owned $r has exited - take a fresh os.snapshot" }
  }
  if ($hwnd -ne [IntPtr]::Zero) { $script:lastTargetHwnd = [long]$hwnd; [UniversalDesktopOverlay]::SetTarget([long]$hwnd) }
  return @{ ok = $true; ref = $r; el = $el; hwnd = $hwnd; pid = $pid0; restored = $restored }
}

function Get-RefCenter($el) {
  try {
    $r = $el.Current.BoundingRectangle
    if ([double]::IsInfinity($r.Left) -or [double]::IsNaN($r.Left) -or $r.Width -le 0 -or $r.Height -le 0 -or $r.Left -lt -10000) { return $null }
    return @([int][Math]::Round($r.Left + $r.Width / 2), [int][Math]::Round($r.Top + $r.Height / 2))
  } catch { return $null }
}

$script:stoppedError = "STOPPED_BY_USER: the user pressed Stop (Ctrl+Alt+Esc or the pill). Nothing more was sent. Don't continue: tell the user and wait for them."

# Real mouse/keyboard input never fights the user's own: Stop wins outright, and while the user is
# typing or moving the mouse Agate waits for a pause (up to 2.5 s) before touching the real input.
function Wait-UserIdle {
  if ([AgatePresence]::StopActive()) { return @{ ok = $false; code = "STOPPED_BY_USER"; error = $script:stoppedError } }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ([AgatePresence]::UserIdleMs() -lt 350) {
    if ([AgatePresence]::StopActive()) { return @{ ok = $false; code = "STOPPED_BY_USER"; error = $script:stoppedError } }
    if ($sw.ElapsedMilliseconds -gt 2500) {
      return @{ ok = $false; code = "USER_ACTIVE"; error = "USER_ACTIVE: the user is using the mouse or keyboard, so no real input was sent. Retry in a moment." }
    }
    Start-Sleep -Milliseconds 60
  }
  return $null
}

function Invoke-Physical($t, [string]$delivery, [scriptblock]$action) {
  # Runs $action (which sends real input) only when it can provably reach the target.
  if ($delivery -eq "background") {
    return @{ ok = $false; ref = $t.ref; code = "BACKGROUND_UNAVAILABLE"; error = "BACKGROUND_UNAVAILABLE: $($t.ref) has no UI Automation action; retry with --foreground to allow a brief focus swap" }
  }
  $busy = Wait-UserIdle
  if ($busy) { $busy.ref = $t.ref; return $busy }
  $cursor = New-Object UniversalNativeInput+POINT
  $prev = [UniversalNativeInput]::BeginForegroundSwap($t.hwnd, [ref]$cursor)
  try {
    Start-Sleep -Milliseconds 30
    return (& $action)
  } finally {
    if ($delivery -ne "foreground") { [UniversalNativeInput]::EndForegroundSwap($prev, $cursor) }
  }
}

function Invoke-RefClick([string]$ref, [string]$delivery = "auto", [bool]$fast = $false) {
  $script:lastFill = $null # a click moves on from the field
  $t = Get-RefTarget $ref
  if (-not $t.ok) { return $t }
  $el = $t.el
  $center = Get-RefCenter $el
  if ($null -ne $center) {
    try {
      if ($fast) { [UniversalDesktopOverlay]::GlideFast($center[0], $center[1], $true) }
      else { [UniversalDesktopOverlay]::GlideTo($center[0], $center[1], $true) }
    } catch {}
  }
  $isChromiumTarget = $false
  if ($t.hwnd -ne [IntPtr]::Zero) {
    try { $isChromiumTarget = ([UniversalNativeInput]::GetClassNameSafe($t.hwnd) -match 'Chrome_WidgetWin|Electron') } catch {}
  }
  # Fast path for Electron/Chromium renderer controls: bypasses UIAutomationCore's 2025ms synchronous Invoke/Toggle stall.
  if ($isChromiumTarget -and $null -ne $center) {
    try {
      if (-not [bool]$el.Current.IsEnabled) {
        return @{ ok = $false; ref = $t.ref; code = "NOT_ENABLED"; error = "NOT_ENABLED: $($t.ref) is disabled" }
      }
      if ([UniversalUiaWalker]::PostClickChromium($t.hwnd, [int]$center[0], [int]$center[1])) {
        Start-Sleep -Milliseconds 25
        return @{ ok = $true; ref = $t.ref; mode = "chromium-postclick"; x = $center[0]; y = $center[1]; restored = $t.restored }
      }
    } catch [System.Windows.Automation.ElementNotAvailableException] {
      return @{ ok = $false; ref = $t.ref; code = "STALE_REF"; error = "STALE_REF: Desktop ref $($t.ref) is no longer available - take a fresh os.snapshot" }
    } catch {}
  }
  try {
    $p = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); return @{ ok = $true; ref = $t.ref; mode = "uia-invoke"; restored = $t.restored } }
    if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { $p.Toggle(); return @{ ok = $true; ref = $t.ref; mode = "uia-toggle"; state = [string]$p.Current.ToggleState; restored = $t.restored } }
    if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { $p.Select(); return @{ ok = $true; ref = $t.ref; mode = "uia-select"; restored = $t.restored } }
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) {
      $st = $p.Current.ExpandCollapseState
      if ($st -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) { $p.Collapse(); $m = "uia-collapse" } else { $p.Expand(); $m = "uia-expand" }
      return @{ ok = $true; ref = $t.ref; mode = $m; restored = $t.restored }
    }
  } catch [System.Windows.Automation.ElementNotAvailableException] {
    return @{ ok = $false; ref = $t.ref; code = "STALE_REF"; error = "STALE_REF: Desktop ref $($t.ref) is no longer available - take a fresh os.snapshot" }
  } catch [System.InvalidOperationException] {
    return @{ ok = $false; ref = $t.ref; code = "NOT_ENABLED"; error = "NOT_ENABLED: $($t.ref) refused the action (disabled or read-only)" }
  }
  if ($null -eq $center) {
    return @{ ok = $false; ref = $t.ref; code = "NOT_INTERACTABLE"; error = "NOT_INTERACTABLE: $($t.ref) has no UI Automation action and no on-screen position" }
  }
  return Invoke-Physical $t $delivery {
    $c = Get-RefCenter $el
    if ($null -eq $c) { return @{ ok = $false; ref = $t.ref; code = "NOT_INTERACTABLE"; error = "NOT_INTERACTABLE: $($t.ref) is off-screen" } }
    if (-not [UniversalNativeInput]::PointHitsProcess($c[0], $c[1], [uint32]$t.pid)) {
      return @{ ok = $false; ref = $t.ref; code = "OCCLUDED"; error = "OCCLUDED: another window covers $($t.ref) at ($($c[0]),$($c[1])); nothing was clicked" }
    }
    [UniversalNativeInput]::Click($c[0], $c[1], 0x0002, 0x0004, 1)
    return @{ ok = $true; ref = $t.ref; mode = "sendinput"; x = $c[0]; y = $c[1]; restored = $t.restored }
  }
}

function Invoke-RefFill([string]$ref, [string]$text, [string]$delivery = "auto") {
  $t = Get-RefTarget $ref
  if (-not $t.ok) { return $t }
  $el = $t.el
  $text = [string]$text
  $retype = $false
  try {
    $role = ($el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '')
    if ($role -eq "ComboBox") {
      $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $text)
      $item = $el.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
      $sel = $null
      if ($null -ne $item -and $item.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sel)) {
        $sel.Select()
        return @{ ok = $true; ref = $t.ref; selected = $text; mode = "uia-combobox-select"; verdict = "confirmed" }
      }
    }
    $p = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p) -and -not $p.Current.IsReadOnly) {
      $p.SetValue($text)
      $script:lastFill = @{ el = $el; text = $text; at = [DateTime]::UtcNow; win = [long][UniversalNativeInput]::RootOf([IntPtr][long]$t.hwnd) }
      $back = ""
      try { $back = [string]$p.Current.Value } catch {}
      $verdict = if ($back -eq $text) { "confirmed" } elseif ($back.Replace("`r", "") -eq $text.Replace("`r", "")) { "confirmed" } else { "unverified" }
      # Some toolkits (GPUI/Zed apps such as Seek, some custom editors) accept the UIA value but their
      # own input model never sees it: no readback means the app didn't take it. Type it for real.
      if ($verdict -eq "confirmed" -or $delivery -eq "background") {
        return @{ ok = $true; ref = $t.ref; typed = $text.Length; mode = "uia-value"; verdict = $verdict; restored = $t.restored }
      }
      $retype = $true
    }
    $nh = [IntPtr]$el.Current.NativeWindowHandle
    if ($nh -ne [IntPtr]::Zero) {
      $cls = [UniversalNativeInput]::GetClassNameSafe($nh)
      if ($cls -match '^(Edit|RichEdit\w*|RICHEDIT\w*|WindowsForms10\.EDIT.*)$') {
        if ([UniversalNativeInput]::SetTextBackground($nh, $text)) {
          $back = [UniversalNativeInput]::GetTextBackground($nh)
          return @{ ok = $true; ref = $t.ref; typed = $text.Length; mode = "win32-settext"; verdict = $(if ($back -eq $text) { "confirmed" } else { "unverified" }) }
        }
      }
    }
  } catch [System.Windows.Automation.ElementNotAvailableException] {
    return @{ ok = $false; ref = $t.ref; code = "STALE_REF"; error = "STALE_REF: Desktop ref $($t.ref) is no longer available - take a fresh os.snapshot" }
  } catch [System.InvalidOperationException] {
    return @{ ok = $false; ref = $t.ref; code = "NOT_ENABLED"; error = "NOT_ENABLED: $($t.ref) is read-only or disabled" }
  }
  return Invoke-Physical $t $delivery {
    try { $el.SetFocus() } catch {}
    Start-Sleep -Milliseconds 25
    if ($retype) { [UniversalNativeInput]::KeyChord([uint16[]]@(0x11), [uint16]0x41); Start-Sleep -Milliseconds 20 } # Ctrl+A: replace, don't append
    $hasFocus = $false
    try { $hasFocus = [bool]$el.Current.HasKeyboardFocus } catch {}
    if (-not $hasFocus) {
      # Toolkits that ignore UIA SetFocus (GPUI/Zed apps, some games and custom UIs): click the field
      # itself, only where the point provably belongs to the target app.
      try {
        $br = $el.Current.BoundingRectangle
        $fx = [int]($br.Left + [Math]::Min($br.Width / 2, 40)); $fy = [int]($br.Top + $br.Height / 2)
        if ($br.Width -gt 0 -and [UniversalNativeInput]::PointHitsProcess($fx, $fy, [uint32]$t.pid)) {
          [UniversalNativeInput]::Click($fx, $fy, 0x0002, 0x0004, 1)
          Start-Sleep -Milliseconds 40
          $hasFocus = $true
          if ($retype) { [UniversalNativeInput]::KeyChord([uint16[]]@(0x11), [uint16]0x41); Start-Sleep -Milliseconds 20 }
        }
      } catch {}
    }
    if (-not $hasFocus -and [UniversalNativeInput]::ForegroundPid() -ne [uint32]$t.pid) {
      return @{ ok = $false; ref = $t.ref; code = "NOT_FOCUSABLE"; error = "NOT_FOCUSABLE: could not focus $($t.ref); nothing was typed" }
    }
    # Read the field before and after typing (not for passwords): keystrokes that never landed
    # come back as NOT_APPLIED instead of a silent ok.
    $vp = $null; $before = $null
    $secret = $false; try { $secret = [bool]$el.Current.IsPassword } catch {}
    if (-not $secret -and $el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { try { $before = [string]$vp.Current.Value } catch { $vp = $null } } else { $vp = $null }
    [UniversalNativeInput]::TypeUnicode($text)
    $verdict = "unverified"
    if ($null -ne $vp -and $text.Length -gt 0) {
      $want = $text.Replace("`r", "")
      $deadline = [DateTime]::UtcNow.AddMilliseconds(400)
      do {
        $after = $null; try { $after = ([string]$vp.Current.Value).Replace("`r", "") } catch {}
        if ($null -ne $after -and $after.Contains($want)) { $verdict = "confirmed"; break }
        if ($null -ne $after -and $after -ne $before) { $verdict = "changed" }
        Start-Sleep -Milliseconds 40
      } while ([DateTime]::UtcNow -lt $deadline)
      if ($verdict -eq "unverified") {
        return @{ ok = $false; ref = $t.ref; code = "NOT_APPLIED"; error = "NOT_APPLIED: typed into $($t.ref) but its text did not change"; mode = "sendinput" }
      }
    }
    $script:lastFill = @{ el = $el; text = $text; at = [DateTime]::UtcNow; win = [long][UniversalNativeInput]::RootOf([IntPtr][long]$t.hwnd) }
    return @{ ok = $true; ref = $t.ref; typed = $text.Length; mode = "sendinput"; verdict = $verdict; restored = $t.restored }
  }
}

# "fill X, then key Enter": a value set through UI Automation doesn't move keyboard focus, so the
# key would land elsewhere in the app (Explorer's address bar, search boxes). Right before a key
# press, put focus back in the field just filled and re-apply its text if focusing reset it.
function Restore-FillFocus {
  $lf = $script:lastFill
  $script:lastFill = $null
  if ($null -eq $lf -or ([DateTime]::UtcNow - $lf.at).TotalSeconds -gt 20) { return }
  # Only in the window the key is going to; never pull another app forward.
  if ($lf.win -ne [long][UniversalNativeInput]::RootOf([IntPtr][long]$script:lastTargetHwnd)) { return }
  try {
    $lf.el.SetFocus()
    Start-Sleep -Milliseconds 50
    $vp = $null
    if ($lf.el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and [string]$vp.Current.Value -ne $lf.text) {
      $vp.SetValue($lf.text)
      Start-Sleep -Milliseconds 30
    }
  } catch {}
}

# A plain key right after a fill into a Win32 Edit (Explorer's address bar, classic dialogs) is posted
# to that control in the background. Returns $null when it doesn't apply.
function Send-PostedKey($mods, [uint16]$vk) {
  if (@($mods).Count -gt 0) { return $null }
  if ($vk -notin @(0x0D, 0x09, 0x1B, 0x08, 0x2E, 0x25, 0x26, 0x27, 0x28, 0x23, 0x24)) { return $null }
  $lf = $script:lastFill
  if ($null -eq $lf -or ([DateTime]::UtcNow - $lf.at).TotalSeconds -gt 20) { return $null }
  if ($lf.win -ne [long][UniversalNativeInput]::RootOf([IntPtr][long]$script:lastTargetHwnd)) { return $null }
  # File Explorer: Enter after typing a folder path is a navigation. Do it through the Shell's own
  # window object (works minimized and behind other apps) instead of a real Enter in the XAML box.
  if ($vk -eq 0x0D -and [UniversalNativeInput]::GetClassNameSafe([IntPtr][long]$lf.win) -eq "CabinetWClass") {
    $dest = [Environment]::ExpandEnvironmentVariables(([string]$lf.text).Trim().Trim('"'))
    if ($dest -match '^shell:' -or (($dest -match '^([a-zA-Z]:\\|\\\\)') -and (Test-Path -LiteralPath $dest -PathType Container))) {
      try {
        $w = Get-ExplorerShellView ([long]$lf.win)
        if ($null -ne $w) {
          $w.Navigate2($dest)
          $script:lastFill = $null
          Start-Sleep -Milliseconds 120
          return @{ ok = $true; mode = "shell-navigate" }
        }
      } catch {}
    }
  }
  $eh = [IntPtr]::Zero
  try { $eh = [IntPtr]$lf.el.Current.NativeWindowHandle } catch {}
  if ($eh -eq [IntPtr]::Zero) {
    # Explorer's address box: the UIA element is the band; its Edit is the focused native window.
    try { $f = [System.Windows.Automation.AutomationElement]::FocusedElement; if ($f -and [long]$f.Current.ProcessId -eq [long][UniversalNativeInput]::PidOf([IntPtr][long]$lf.win)) { $eh = [IntPtr]$f.Current.NativeWindowHandle } } catch {}
  }
  if (-not [UniversalNativeInput]::PostKeyToEdit($eh, $vk)) { return $null }
  $script:lastFill = $null
  Start-Sleep -Milliseconds 60
  return @{ ok = $true; mode = "posted" }
}

# Compiled the first time Office input is needed (not at every worker start).
function Initialize-OfficeOM {
  if ("AgateOfficeOM" -as [type]) { return }
  try {
    Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class AgateOfficeOM {
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid, [MarshalAs(UnmanagedType.IDispatch)] out object obj);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  // The Office object model's Window for the document pane (class childClass) inside a top window.
  public static object WindowObject(IntPtr top, string childClass) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(top, (h, l) => { var sb = new StringBuilder(64); GetClassName(h, sb, 64); if (sb.ToString() == childClass) { found = h; return false; } return true; }, IntPtr.Zero);
    if (found == IntPtr.Zero) return null;
    Guid iid = new Guid("00020400-0000-0000-C000-000000000046");
    object o;
    return AccessibleObjectFromWindow(found, 0xFFFFFFF0, ref iid, out o) >= 0 ? o : null;
  }
}
"@
  } catch {}
}

# Office keeps keyboard input for the window in front, so in the background typing and keys are
# refused. Its own automation (COM) works on a background window without touching focus: typing,
# Enter/Tab/arrows/Home/End and Ctrl+S become calls on the document shown in the TARGET window (matched
# by its window handle; another Office window, such as the user's own, is never touched).
# Returns $null when this doesn't apply (not Office, unknown key, no matching document).
function Invoke-OfficeInput([string]$kind, $mods, [uint16]$vk, [string]$text) {
  $th = [IntPtr][long]$script:lastTargetHwnd
  if ($th -eq [IntPtr]::Zero) { return $null }
  $root = [UniversalNativeInput]::RootOf($th)
  $cls = [UniversalNativeInput]::GetClassNameSafe($root)
  $progId = switch ($cls) { "XLMAIN" { "Excel.Application" } "OpusApp" { "Word.Application" } "PPTFrameClass" { "PowerPoint.Application" } default { "" } }
  if (-not $progId) { return $null }
  Initialize-OfficeOM
  $ctrl = @($mods) -contains [uint16]0x11
  $others = @(@($mods) | Where-Object { [uint16]$_ -ne [uint16]0x11 })
  if ($others.Count -gt 0) { return $null }
  # The document pane of THIS window hands out its own Window object (works before Office registers
  # itself for GetActiveObject, which it only does after its window first loses focus).
  $win = $null
  $pane = switch ($progId) { "Excel.Application" { "EXCEL7" } "Word.Application" { "_WwG" } default { "mdiClass" } }
  try { $win = [AgateOfficeOM]::WindowObject($root, $pane) } catch { $win = $null }
  if ($null -eq $win) {
    try {
      $app = [Runtime.InteropServices.Marshal]::GetActiveObject($progId)
      if ($progId -eq "Excel.Application") {
        foreach ($wb in @($app.Workbooks)) { foreach ($w in @($wb.Windows)) { if ([long]$w.Hwnd -eq [long]$root) { $win = $w } } }
      } else {
        foreach ($w in @($app.Windows)) { if ([long]$w.Hwnd -eq [long]$root) { $win = $w } }
      }
    } catch { $win = $null }
  }
  if ($null -eq $win) { return $null }
  $done = { param($what) @{ ok = $true; mode = "office-automation"; did = $what } }
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    try {
      if ($progId -eq "Excel.Application") {
        $cell = $win.ActiveCell
        if ($kind -eq "type") {
          if ($text.StartsWith("=")) { $cell.Formula = $text } else { $cell.Value2 = $text }
          return (& $done "entered '$text' in $($cell.Address($false, $false))")
        }
        if ($ctrl -and $vk -eq 0x53) { [void]$win.Parent.Save(); return (& $done "saved $($win.Parent.Name)") }
        if ($ctrl) { return $null }
        $off = switch ($vk) { 0x0D { @(1, 0) } 0x28 { @(1, 0) } 0x09 { @(0, 1) } 0x27 { @(0, 1) } 0x26 { @(-1, 0) } 0x25 { @(0, -1) } default { $null } }
        if ($null -eq $off) { return $null }
        $next = $cell.Offset($off[0], $off[1])
        [void]$next.Select()
        return (& $done "moved to $($next.Address($false, $false))")
      }
      if ($progId -eq "Word.Application") {
        $sel = $win.Selection
        if ($kind -eq "type") { [void]$sel.TypeText($text); return (& $done "typed $($text.Length) characters") }
        if ($ctrl -and $vk -eq 0x53) { [void]$win.Document.Save(); return (& $done "saved $($win.Document.Name)") }
        if ($ctrl -and $vk -eq 0x23) { [void]$sel.EndKey(6); return (& $done "moved to the end of the document") }
        if ($ctrl -and $vk -eq 0x24) { [void]$sel.HomeKey(6); return (& $done "moved to the start of the document") }
        if ($ctrl) { return $null }
        switch ($vk) {
          0x0D { [void]$sel.TypeParagraph(); return (& $done "new paragraph") }
          0x08 { [void]$sel.TypeBackspace(); return (& $done "backspace") }
          0x23 { [void]$sel.EndKey(5); return (& $done "end of line") }
          0x24 { [void]$sel.HomeKey(5); return (& $done "start of line") }
          0x25 { [void]$sel.MoveLeft(1, 1); return (& $done "left") }
          0x27 { [void]$sel.MoveRight(1, 1); return (& $done "right") }
          0x26 { [void]$sel.MoveUp(5, 1); return (& $done "up") }
          0x28 { [void]$sel.MoveDown(5, 1); return (& $done "down") }
        }
        return $null
      }
      if ($ctrl -and $vk -eq 0x53) { [void]$win.Presentation.Save(); return (& $done "saved $($win.Presentation.Name)") }
      return $null
    } catch {
      # Office rejects calls while it is busy (a cell in edit mode, a dialog): retry briefly.
      if ($attempt -eq 2) { return @{ ok = $false; code = "APP_BUSY"; error = "APP_BUSY: the Office app did not accept the input ($($_.Exception.Message)); a dialog may be open in it" } }
      Start-Sleep -Milliseconds 250
    }
  }
  return $null
}

# The Shell view of the folder an Explorer window SHOWS. Windows 11 Explorer has tabs, and every tab
# reports the same window handle: the shown tab is the one whose folder the window's title names
# ("files - File Explorer"). $null when that can't be told apart: never act on another tab's folder.
function Get-ExplorerShellView([long]$hwnd) {
  $cands = @()
  foreach ($w in @((New-Object -ComObject Shell.Application).Windows())) {
    if ($null -eq $w) { continue }
    $wh = 0; try { $wh = [long]$w.HWND } catch {}
    if ($wh -eq $hwnd) { $cands += $w }
  }
  if ($cands.Count -eq 0) { return $null }
  $title = ([UniversalNativeInput]::GetTitleSafe([IntPtr]$hwnd) -replace '\s+-\s+File Explorer.*$', '').Trim()
  $hits = @($cands | Where-Object { ([string]$_.LocationName).Trim() -eq $title })
  if ($hits.Count -eq 1) { return $hits[0] }
  if ($cands.Count -eq 1 -and -not $title) { return $cands[0] }
  return $null
}

# File Explorer in the background, through the Shell's own window object (the target window only):
# Ctrl+Shift+N makes "New folder", and typing right after it names it, as in Explorer; F2 then typing
# renames the selected item; Enter accepts. Returns $null when this doesn't apply.
$script:explorerRename = $null
function Invoke-ExplorerInput([string]$kind, $mods, [uint16]$vk, [string]$text) {
  $th = [IntPtr][long]$script:lastTargetHwnd
  if ($th -eq [IntPtr]::Zero) { return $null }
  $root = [UniversalNativeInput]::RootOf($th)
  if ([UniversalNativeInput]::GetClassNameSafe($root) -ne "CabinetWClass") { return $null }
  $pending = $script:explorerRename
  if ($pending -and ($pending.win -ne [long]$root -or ([DateTime]::UtcNow - $pending.at).TotalSeconds -gt 60)) { $pending = $null; $script:explorerRename = $null }
  if ($kind -eq "type" -and -not $pending) {
    # Made with a click (New > Folder, New > Text Document): Explorer waits in rename mode for its
    # name. Take the item of that kind just created in this window's folder.
    try {
      $w = Get-ExplorerShellView ([long]$root)
      $dir = if ($null -ne $w) { [string]$w.Document.Folder.Self.Path } else { "" }
      if ($dir -and (Test-Path -LiteralPath $dir -PathType Container)) {
        $fresh = Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue |
          Where-Object { $_.Name -match '^New (folder|.+)( \(\d+\))?' -and $_.CreationTimeUtc -gt [DateTime]::UtcNow.AddSeconds(-30) -and $script:lastClickAt -and $_.CreationTimeUtc -gt $script:lastClickAt.AddMilliseconds(-300) } |
          Sort-Object CreationTimeUtc -Descending | Select-Object -First 1
        if ($fresh) { $pending = @{ win = [long]$root; path = $fresh.FullName; at = [DateTime]::UtcNow }; $script:explorerRename = $pending }
      }
    } catch {}
  }
  if ($kind -eq "type") {
    if (-not $pending) { return $null }
    $name = $text.Trim()
    if (-not $name -or $name -match '[\\/:*?"<>|]') { return @{ ok = $false; code = "BAD_NAME"; error = "BAD_NAME: '$text' is not a valid file name" } }
    # Explorer selects only the base name of a file for renaming: typed text keeps the extension.
    $oldExt = [IO.Path]::GetExtension([string]$pending.path)
    if ($oldExt -and (Test-Path -LiteralPath $pending.path -PathType Leaf) -and -not [IO.Path]::GetExtension($name)) { $name = $name + $oldExt }
    $dest = Join-Path ([IO.Path]::GetDirectoryName([string]$pending.path)) $name
    if ((Test-Path -LiteralPath $dest) -and $dest -ne $pending.path) { return @{ ok = $false; code = "NAME_TAKEN"; error = "NAME_TAKEN: '$name' already exists in this folder" } }
    try { Rename-Item -LiteralPath $pending.path -NewName $name -ErrorAction Stop } catch { return @{ ok = $false; code = "RENAME_FAILED"; error = "RENAME_FAILED: $($_.Exception.Message)" } }
    $script:explorerRename = @{ win = $pending.win; path = $dest; at = [DateTime]::UtcNow }
    return @{ ok = $true; mode = "shell"; did = "named it '$name'" }
  }
  $m = @($mods | ForEach-Object { [uint16]$_ })
  $shellWin = $null
  try { $shellWin = Get-ExplorerShellView ([long]$root) } catch {}
  if ($null -eq $shellWin) { return $null }
  if ($vk -eq 0x4E -and $m.Count -eq 2 -and ($m -contains 0x11) -and ($m -contains 0x10)) {
    $dir = [string]$shellWin.Document.Folder.Self.Path
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return $null }
    $name = "New folder"; $i = 2
    while (Test-Path -LiteralPath (Join-Path $dir $name)) { $name = "New folder ($i)"; $i++ }
    $path = Join-Path $dir $name
    try { New-Item -ItemType Directory -Path $path -ErrorAction Stop | Out-Null } catch { return @{ ok = $false; code = "CREATE_FAILED"; error = "CREATE_FAILED: $($_.Exception.Message)" } }
    $script:explorerRename = @{ win = [long]$root; path = $path; at = [DateTime]::UtcNow }
    return @{ ok = $true; mode = "shell"; did = "created '$name' (type a name now to rename it)" }
  }
  if ($vk -eq 0x71 -and $m.Count -eq 0) {
    $sel = @($shellWin.Document.SelectedItems())
    if ($sel.Count -ne 1) { return @{ ok = $false; code = "NO_SELECTION"; error = "NO_SELECTION: select exactly one item (click it) before F2" } }
    $script:explorerRename = @{ win = [long]$root; path = [string]$sel[0].Path; at = [DateTime]::UtcNow }
    return @{ ok = $true; mode = "shell"; did = "renaming '$($sel[0].Name)' (type the new name)" }
  }
  if ($vk -eq 0x0D -and $m.Count -eq 0 -and $pending) { $script:explorerRename = $null; return @{ ok = $true; mode = "shell"; did = "accepted" } }
  return $null
}

# Fill or click (select) one cell of the workbook in the TARGET Excel window, and read it back from
# the workbook. $null when the target is not an Excel window.
function Invoke-ExcelCell([string]$addr, [string]$purpose, [string]$text) {
  $th = [IntPtr][long]$script:lastTargetHwnd
  if ($th -eq [IntPtr]::Zero) { return $null }
  $root = [UniversalNativeInput]::RootOf($th)
  if ([UniversalNativeInput]::GetClassNameSafe($root) -ne "XLMAIN") { return $null }
  Initialize-OfficeOM
  $win = $null
  try { $win = [AgateOfficeOM]::WindowObject($root, "EXCEL7") } catch {}
  if ($null -eq $win) { return $null }
  $a = $addr.ToUpperInvariant().Replace('$', '')
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    try {
      $cell = $win.ActiveSheet.Range($a)
      if ($purpose -eq "fill") {
        if ($text.StartsWith("=")) { $cell.Formula = $text } else { $cell.Value2 = $text }
        # Excel parses what it is given as if typed ("4200" shows "4,200", "2027-01-02" a date):
        # the check is that the cell now holds something, and the model sees what it shows.
        $back = [string]$cell.Formula
        $shown = [string]$cell.Text
        # "#####": the column is too narrow to show it; say what the cell holds instead.
        if ($shown -match '^#+$') { $shown = "$([string]$cell.Value2) (column too narrow to display it)" }
        if ($text -and -not $back) {
          return @{ ok = $false; code = "NOT_SET"; error = "NOT_SET: $a is still empty after writing '$text'"; target = $a }
        }
        # The filled cell becomes the active one, as after typing in it: Enter/Tab then move on from it.
        try { [void]$cell.Select() } catch {}
        return @{ ok = $true; verdict = "confirmed"; mode = "office-automation"; target = $a; role = "Cell"; value = $shown; note = "$a now shows '$shown'" }
      }
      [void]$cell.Select()
      return @{ ok = $true; verdict = "confirmed"; mode = "office-automation"; target = $a; role = "Cell"; value = [string]$cell.Text }
    } catch {
      if ($attempt -eq 2) { return @{ ok = $false; code = "APP_BUSY"; error = "APP_BUSY: Excel did not accept the change ($($_.Exception.Message)); a cell may be in edit mode or a dialog open"; target = $a } }
      Start-Sleep -Milliseconds 250
    }
  }
  return $null
}

# Fill on an item of the folder an Explorer window shows ("notes" -> "notes-old.txt"): rename the
# file itself. Filling Explorer's in-place name box sets its text but never commits the rename.
# $null when this doesn't apply (not Explorer, no item of that exact name, text not a file name).
function Invoke-ExplorerItemRename([string]$target, [string]$text) {
  $th = [IntPtr][long]$script:lastTargetHwnd
  if ($th -eq [IntPtr]::Zero) { return $null }
  $root = [UniversalNativeInput]::RootOf($th)
  if ([UniversalNativeInput]::GetClassNameSafe($root) -ne "CabinetWClass") { return $null }
  $name = $target
  if ($target -match '^@?e?d\d+$') {
    $ref = "@" + ($target.TrimStart('@') -replace '^e', '')
    $known = $script:uiaRefName[$ref]
    if ($null -eq $known) { return $null }
    $name = [string]$known.name
  }
  $new = $text.Trim()
  if (-not $name -or -not $new -or $new -match '[\\/:*?"<>|]') { return $null }
  $view = Get-ExplorerShellView ([long]$root)
  if ($null -eq $view) { return $null }
  $dir = [string]$view.Document.Folder.Self.Path
  if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return $null }
  $match = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq $name -or ((-not $_.PSIsContainer) -and $_.BaseName -eq $name) })
  if ($match.Count -ne 1) { return $null }
  $item = $match[0]
  # Explorer edits only the base name of a file: a name typed without an extension keeps it.
  if (-not $item.PSIsContainer -and $item.Extension -and -not [IO.Path]::GetExtension($new)) { $new = $new + $item.Extension }
  if ($item.Name -eq $new) { return $null }
  if (Test-Path -LiteralPath (Join-Path $dir $new)) { return @{ ok = $false; code = "NAME_TAKEN"; error = "NAME_TAKEN: '$new' already exists in this folder"; target = $name } }
  try { Rename-Item -LiteralPath $item.FullName -NewName $new -ErrorAction Stop } catch { return @{ ok = $false; code = "RENAME_FAILED"; error = "RENAME_FAILED: $($_.Exception.Message)"; target = $name } }
  # Close any open in-place name box without committing it (it still holds the old name).
  try { $view.Refresh() } catch {}
  $script:explorerRename = $null
  return @{ ok = $true; verdict = "confirmed"; mode = "shell"; target = $name; note = "renamed '$($item.Name)' to '$new'" }
}

# Office first, then File Explorer.
function Invoke-AppInput([string]$kind, $mods, [uint16]$vk, [string]$text) {
  # Only the result object: a COM call whose return value slipped into the output must not turn
  # the result into an array (the caller sets .key on it).
  $r = @(Invoke-OfficeInput $kind $mods $vk $text) | Where-Object { $_ -is [hashtable] } | Select-Object -Last 1
  if ($null -eq $r) { $r = @(Invoke-ExplorerInput $kind $mods $vk $text) | Where-Object { $_ -is [hashtable] } | Select-Object -Last 1 }
  return $r
}

# The agent's target window is the one the user has in front (keys can go to it directly).
function Test-TargetInFront {
  $th = [IntPtr][long]$script:lastTargetHwnd
  if ($th -eq [IntPtr]::Zero) { return $false }
  return ([UniversalNativeInput]::RootOf([UniversalNativeInput]::GetForegroundWindow()) -eq [UniversalNativeInput]::RootOf($th))
}

function Use-TargetKeyboard([string]$delivery, [scriptblock]$action) {
  # Keyboard input goes to the agent's target window (last snapshot/focus/launch), never to
  # whatever app the user happens to be typing in. Already in front -> send directly.
  $busy = Wait-UserIdle
  if ($busy) { return $busy }
  $th = [IntPtr][long]$script:lastTargetHwnd
  if ($th -eq [IntPtr]::Zero -or -not [UniversalNativeInput]::IsWindow($th)) { return (& $action) }
  $fgRoot = [UniversalNativeInput]::RootOf([UniversalNativeInput]::GetForegroundWindow())
  if ($fgRoot -eq [UniversalNativeInput]::RootOf($th)) { return (& $action) }
  if ($delivery -eq "background") {
    return @{ ok = $false; code = "BACKGROUND_UNAVAILABLE"; error = "BACKGROUND_UNAVAILABLE: keyboard input needs the target window in front; retry with --foreground" }
  }
  $cursor = New-Object UniversalNativeInput+POINT
  $prev = [UniversalNativeInput]::BeginForegroundSwap($th, [ref]$cursor)
  try {
    Start-Sleep -Milliseconds 40
    $r = (& $action)
    if ($r -is [hashtable]) { $r.foregroundSwap = $true }
    return $r
  } finally {
    if ($delivery -ne "foreground") { [UniversalNativeInput]::EndForegroundSwap($prev, $cursor) }
  }
}

function Restore-UserForeground([IntPtr]$prevFg, $res) {
  # Some apps (UWP Calculator, WinForms buttons) raise themselves when invoked through UIA.
  # Background actions hand the foreground straight back so the user keeps typing where they were.
  if ($prevFg -eq [IntPtr]::Zero) { return }
  # The user clicked during the command: whatever is in front now is their choice.
  if ([AgatePresence]::SinceUserClickMs() -lt 1500) { return }
  $tp = [uint32][UniversalNativeInput]::PidOf([IntPtr][long]$script:lastTargetHwnd)
  if ($tp -eq 0) { return }
  if ([UniversalNativeInput]::PidOf($prevFg) -eq $tp) { return }
  # UWP apps (Calculator, Settings...) take focus with a CoreWindow owned by the app's own process,
  # not the ApplicationFrameHost that owns the frame we targeted: treat that window as the target too.
  $nowFg = [UniversalNativeInput]::GetForegroundWindow()
  $stealPid = $tp
  if ($nowFg -ne [IntPtr]::Zero -and [UniversalNativeInput]::PidOf($nowFg) -ne $tp) {
    $cls = [UniversalNativeInput]::GetClassNameSafe($nowFg)
    if ($cls -eq "Windows.UI.Core.CoreWindow" -or $cls -eq "ApplicationFrameWindow") { $stealPid = [uint32]0 }
  }
  $loops = if ($nowFg -eq $prevFg -and $stealPid -ne 0) { 1 } else { 4 }
  for ($i = 0; $i -lt $loops; $i++) {
    if ([UniversalNativeInput]::RestoreForegroundIfStolen($prevFg, $stealPid)) { $res.foregroundRestored = $true; break }
    if ($i + 1 -lt $loops) { Start-Sleep -Milliseconds 30 }
  }
  # UWP/WinUI apps can activate themselves a few hundred ms later; keep guarding for 1.5 s and
  # hand the foreground back on the next request (usually the --query/--snap readback).
  $script:pendingForeground = @{ prev = [long]$prevFg; pid = $tp; until = [DateTime]::UtcNow.AddMilliseconds(1500) }
  [UniversalNativeInput]::GuardForeground($prevFg, $tp, 1500)
}

# Open (or find) an app WITHOUT taking the user's foreground: start it, wait for its window, and hand
# the foreground straight back if the new window grabbed it. Returns the window handle (0 if none).
# A program that can be started with a file argument: a full path that exists, or a name on PATH.
function Test-LaunchableProgram([string]$exe) {
  if (-not $exe -or $exe -match '^[a-z][a-z0-9+.-]+:') { return $false }
  if ([IO.Path]::IsPathRooted($exe)) { return (Test-Path -LiteralPath $exe) }
  return [bool](Get-Command $exe -CommandType Application -ErrorAction SilentlyContinue)
}

function Start-AppInBackground([string]$app, [string]$title, [bool]$allowLaunch = $true, [string]$file = "") {
  $tsw = [Diagnostics.Stopwatch]::StartNew()
  $pair = Resolve-KnownExecutable $app
  $needle = if ($title) { $title } else { [string]$pair[1] }
  $expectedProc = if ($title) { "" } elseif ($pair.Count -ge 3) { [string]$pair[2] } else { "" }
  if ($file) {
    # A document or folder opens in a window titled by its name ("Budget.xlsx - Excel", "Reports"):
    # find that window, not some other window of the same app.
    $file = [Environment]::ExpandEnvironmentVariables($file.Trim('"'))
    # A doubled separator ("dq\\files", from JSON escaping) or "a\..\b": Explorer can't open those and
    # falls back to Documents. Use the plain full path.
    if ($file -match '^([a-zA-Z]:|\\\\)') { try { $file = [IO.Path]::GetFullPath($file) -replace '(?<!^)\\{2,}', '\' } catch {} }
    $leaf = [IO.Path]::GetFileName($file.TrimEnd('\', '/'))
    $needle = [regex]::Replace($leaf, '\.[A-Za-z0-9]{1,5}$', '')
    $expectedProc = ""
    # Never hand an app a path that is not there: it would open an error dialog in the app.
    if (-not (Test-Path -LiteralPath $file)) { return @{ hwnd = 0; launched = $false; title = $needle; code = "FILE_NOT_FOUND"; error = "FILE_NOT_FOUND: no file or folder at '$file'" } }
  }
  $h = [UniversalNativeInput]::FindWindowByTitle($needle, $expectedProc)
  # A hidden or cloaked window (a suspended UWP app such as Settings after it was closed, Explorer's
  # pre-made window) has no usable UI: open the app properly instead of driving an empty window.
  if ($h -ne [IntPtr]::Zero -and -not [UniversalNativeInput]::IsLiveAppWindow($h)) { $h = [IntPtr]::Zero }
  # An open Explorer window is reused only if it SHOWS that folder ("Program Files" is not "files").
  if ($h -ne [IntPtr]::Zero -and $file -and [string]$pair[0] -eq "explorer.exe") {
    $v0 = $null; try { $v0 = Get-ExplorerShellView ([long][UniversalNativeInput]::RootOf($h)) } catch {}
    $p0 = if ($null -ne $v0) { ([string]$v0.Document.Folder.Self.Path).TrimEnd('\', '/') } else { "" }
    if ($p0 -ne $file.TrimEnd('\', '/')) { $h = [IntPtr]::Zero }
  }
  if ($h -ne [IntPtr]::Zero) { return @{ hwnd = [long]$h; launched = $false; title = $needle } }
  if (-not $allowLaunch) { return @{ hwnd = 0; launched = $false; title = $needle } }
  $prevFg = [UniversalNativeInput]::GetForegroundWindow()
  $quotedFile = if ($file) { '"' + $file + '"' } else { "" }
  # The windows there before the launch: a window that appears after it is the one we opened.
  $winsBefore = @{}
  foreach ($w in [UniversalNativeInput]::ListWindows()) { $winsBefore[[long]$w.hwnd] = $true }
  if ([string]$pair[0] -eq "explorer.exe") {
    # A bare explorer.exe from a background process only pokes the shell and opens nothing;
    # with a folder it opens a real window. Minimized, so it can't take the user's focus.
    $xp = Join-Path $env:WINDIR "explorer.exe"
    $where = if ($file) { $quotedFile } else { "shell:MyComputerFolder" }
    if ([UniversalNativeInput]::LaunchQuiet($xp, $where) -eq 0) { Start-Process -FilePath "explorer.exe" -ArgumentList $where -WindowStyle Minimized }
  } elseif ($file -and -not (Test-LaunchableProgram ([string]$pair[0]))) {
    # No program path for this app (a Store app, an unknown name): the file's own default app opens it.
    $launchedPid = 0
    Start-Process -FilePath $file
  } else {
    $launchedPid = 0
    $exe = [string]$pair[0]
    # URIs (ms-settings:) have no process to hand back: start them plainly.
    if ($exe -match '^[a-z][a-z0-9+.-]+:') { Start-Process -FilePath $exe }
    else {
      # Born minimized and inactive (CreateProcess needs a full path; resolve bare names like calc.exe).
      $full = if ([System.IO.Path]::IsPathRooted($exe)) { $exe } else { $c = Get-Command $exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $c.Source } else { "" } }
      if ($full -and $full -notmatch '\.(lnk|url|bat|cmd)$') { $launchedPid = [UniversalNativeInput]::LaunchQuiet($full, $quotedFile) }
      if ($launchedPid -eq 0) {
        try {
          $launchedPid = if ($file) { (Start-Process -FilePath $exe -ArgumentList $quotedFile -PassThru -ErrorAction Stop).Id } else { (Start-Process -FilePath $exe -PassThru -ErrorAction Stop).Id }
        } catch {
          # Not installed (or not on this PC under that name): say so plainly, so the agent can use
          # another app (a .wav or .mp4 opens in Media Player) instead of retrying the same launch.
          return @{ hwnd = 0; launched = $false; title = $needle; code = "NOT_INSTALLED"; error = "NOT_INSTALLED: '$app' is not installed on this PC (no program '$exe'). Use another app for this, e.g. open the file with its default app (desktop.launch with only file)." }
        }
      }
    }
  }
  $tStarted = $tsw.ElapsedMilliseconds
  $script:launchDialogTitle = ""
  $deadline = [DateTime]::UtcNow.AddMilliseconds(8000)
  $otherAfter = [DateTime]::UtcNow.AddMilliseconds(3000)
  # A file opened by an app that titles its window by itself, not the file (Media Player, Photos),
  # or by the file's default app (no app named): after 2.5 s, take the NEW window that has the
  # app's name (default app: the new window), never one that was open before the launch.
  $newAfter = [DateTime]::UtcNow.AddMilliseconds(2500)
  $appTitle = if ($file -and -not $title) { [string]$pair[1] } else { "" }
  $anyNew = [bool]($file -and -not $title -and -not [string]$pair[0])
  while ([DateTime]::UtcNow -lt $deadline) {
    $h = [UniversalNativeInput]::FindWindowByTitle($needle, $expectedProc)
    if ($h -ne [IntPtr]::Zero) { break }
    if (($appTitle -or $anyNew) -and [DateTime]::UtcNow -gt $newAfter) {
      foreach ($w in [UniversalNativeInput]::ListWindows()) {
        if ($winsBefore.ContainsKey([long]$w.hwnd)) { continue }
        if ($anyNew -or ([string]$w.title).IndexOf($appTitle, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $h = [IntPtr][long]$w.hwnd; $needle = [string]$w.title; break }
      }
      if ($h -ne [IntPtr]::Zero) { break }
    }
    # After 3 s, a window of the new process that isn't the one we expect is a dialog it opened first.
    if ($launchedPid -and [DateTime]::UtcNow -gt $otherAfter -and @([UniversalNativeInput]::ListWindows() | Where-Object { [uint32][UniversalNativeInput]::PidOf([IntPtr][long]$_.hwnd) -eq [uint32]$launchedPid }).Count -gt 0) { break }
    Start-Sleep -Milliseconds 50
  }
  # File Explorer started without the shell (CreateProcess) can ignore the folder and open at its
  # default place (Documents). The NEW window we opened must show the folder asked for: navigate it
  # there, and never act on another folder.
  if ($h -ne [IntPtr]::Zero -and $file -and [string]$pair[0] -eq "explorer.exe" -and (Test-Path -LiteralPath $file -PathType Container)) {
    $xRoot = [long][UniversalNativeInput]::RootOf($h)
    $want = $file.TrimEnd('\', '/')
    for ($t = 0; $t -lt 3; $t++) {
      $view = $null; try { $view = Get-ExplorerShellView $xRoot } catch {}
      $shown = if ($null -ne $view) { ([string]$view.Document.Folder.Self.Path).TrimEnd('\', '/') } else { "" }
      if ($shown -and $shown -eq $want) { break }
      if ($null -ne $view -and -not $winsBefore.ContainsKey($xRoot)) { try { $view.Navigate2($want) } catch {} }
      Start-Sleep -Milliseconds 400
    }
    $view = $null; try { $view = Get-ExplorerShellView $xRoot } catch {}
    $shown = if ($null -ne $view) { ([string]$view.Document.Folder.Self.Path).TrimEnd('\', '/') } else { "" }
    if ($shown -ne $want) {
      return @{ hwnd = 0; launched = $true; title = $needle; code = "WRONG_FOLDER"; error = "WRONG_FOLDER: File Explorer opened '$shown' instead of '$want'; not acting on it" }
    }
    $needle = [IO.Path]::GetFileName($want)
  }
  if ($h -eq [IntPtr]::Zero -and $launchedPid) {
    # The new process shows something else first (VLC's first-run privacy dialog, a license or
    # "recover files" prompt): attach to that window so the agent can see it and deal with it.
    foreach ($w in [UniversalNativeInput]::ListWindows()) {
      if ([uint32][UniversalNativeInput]::PidOf([IntPtr][long]$w.hwnd) -eq [uint32]$launchedPid) {
        $h = [IntPtr][long]$w.hwnd
        $script:launchDialogTitle = [string]$w.title
        break
      }
    }
  }
  if ($h -eq [IntPtr]::Zero) {
    # No window we recognise yet, but the app may still pop up in front: guard the user's window.
    if ($prevFg -ne [IntPtr]::Zero -and $launchedPid) { [UniversalNativeInput]::GuardForeground($prevFg, [uint32]$launchedPid, 3000) }
    return @{ hwnd = 0; launched = $true; title = $needle }
  }
  $script:lastTargetHwnd = [long]$h
  # Watch this app from now on: new windows often take the foreground a few hundred ms after appearing.
  if ($prevFg -ne [IntPtr]::Zero -and [string]$req.delivery -ne "foreground") { [UniversalNativeInput]::ArmSentinel($prevFg, [uint32][UniversalNativeInput]::PidOf($h), 3000) }
  # Apps that ignore the minimized start (UWP, some Electron apps) still appear on top: put the new
  # window behind the user's apps right away, unless the user is already in it.
  if (-not [UniversalNativeInput]::IsForeground($h)) { [UniversalNativeInput]::SendToBack($h) }
  [UniversalDesktopOverlay]::SetTarget([long]$h)
  $tFound = $tsw.ElapsedMilliseconds
  $r = @{ hwnd = [long]$h; launched = $true; title = $needle }
  if ($script:launchDialogTitle) { $r.dialog = $script:launchDialogTitle; $r.note = "The app opened a window titled '$($script:launchDialogTitle)' first (a first-run, license or recovery prompt): it is the target now; answer it to get to the app." }
  # New apps activate themselves a moment after their window appears (UWP apps from a different
  # process than their frame). Hand the foreground back right away if it already happened, then let
  # the background guard keep watching for 2 s instead of blocking the agent here.
  if ($prevFg -ne [IntPtr]::Zero) {
    $tp = [uint32][UniversalNativeInput]::PidOf($h)
    if (-not [UniversalNativeInput]::IsForeground($prevFg)) {
      $now = [UniversalNativeInput]::GetForegroundWindow()
      if ([UniversalNativeInput]::PidOf($now) -eq $tp -or [UniversalNativeInput]::GetClassNameSafe($now) -eq "Windows.UI.Core.CoreWindow") {
        if ([UniversalNativeInput]::RestoreForegroundIfStolen($prevFg, 0)) { $r.foregroundRestored = $true }
      }
    }
    [UniversalNativeInput]::GuardForeground($prevFg, $tp, 2000)
  }
  $r.timing = @{ started = $tStarted; window = $tFound; total = $tsw.ElapsedMilliseconds }
  return $r
}

$script:protectedOverlayRx = '(?i)(?:\bconsent\b|credentialuibroker|\blockapp\b|\blogonui\b|1password|onepassword|bitwarden|keepass|dashlane|lastpass|proton\s*pass|nordpass|enpass|roboform|windows\s+security|user\s+account\s+control)'
$script:fgProcCache = @{}
function Test-ProtectedForegroundOverlay {
  try {
    $fg = [UniversalNativeInput]::GetForegroundWindow()
    if ($fg -eq [IntPtr]::Zero) { return $null }
    $len = [UniversalNativeInput]::GetWindowTextLength($fg)
    $title = ""
    if ($len -gt 0 -and $len -lt 512) {
      $sb = New-Object System.Text.StringBuilder ($len + 2)
      [void][UniversalNativeInput]::GetWindowText($fg, $sb, $sb.Capacity)
      $title = $sb.ToString()
    }
    if ($title -and ($title -match $script:protectedOverlayRx)) {
      return "PROTECTED_SURFACE: Protected foreground window '$title' is active — complete it manually."
    }
    $fpid = [uint32][UniversalNativeInput]::PidOf($fg)
    if ($fpid -gt 0) {
      $pname = $script:fgProcCache[$fpid]
      if (-not $pname) {
        try {
          $p = [System.Diagnostics.Process]::GetProcessById([int]$fpid)
          $pname = [string]$p.ProcessName
          if ($script:fgProcCache.Count -gt 64) { $script:fgProcCache.Clear() }
          $script:fgProcCache[$fpid] = $pname
        } catch {}
      }
      if ($pname -and ($pname -match $script:protectedOverlayRx)) {
        return "PROTECTED_SURFACE: Protected foreground process '$pname' is active — complete it manually."
      }
    }
  } catch {}
  return $null
}

try { [UniversalDesktopOverlay]::SetAgent([string]$env:AGATE_SESSION) } catch {}
try { [UniversalNativeInput]::StartSentinel() } catch {}
try { [AgatePresence]::Start() } catch {}
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $res = $null
    [UniversalDesktopOverlay]::Suppressed = [bool]$req.silentOverlay
    [UniversalDesktopOverlay]::BeginRequest([long]$script:lastTargetHwnd)
    if ([UniversalDesktopOverlay]::Suppressed) { [UniversalDesktopOverlay]::Hide() }
    # Background commands keep the user's window in front for their whole run: the sentinel sends
    # back any app that activates itself (UWP apps do on a UIA Invoke) within a frame or two.
    if ([AgatePresence]::StopActive() -and $req.op -notin @("windows", "screenshot", "snapshot", "ping", "close", "wait", "clipboard", "stop", "stopState")) {
      $out = @{ id = $id; ok = $true; result = @{ ok = $false; code = "STOPPED_BY_USER"; error = $script:stoppedError } } | ConvertTo-Json -Compress -Depth 4
      [Console]::Out.WriteLine($out); [Console]::Out.Flush()
      continue
    }
    if ($req.op -in @("click", "clickRef", "fillRef", "type", "key", "paste", "drag", "scroll", "batch")) {
      $protReason = Test-ProtectedForegroundOverlay
      if ($protReason) {
        $out = @{ id = $id; ok = $true; result = @{ ok = $false; code = "PROTECTED_SURFACE"; forHuman = $true; retryable = $false; error = $protReason } } | ConvertTo-Json -Compress -Depth 4
        [Console]::Out.WriteLine($out); [Console]::Out.Flush()
        continue
      }
    }
    $sentinelOp = $req.delivery -ne "foreground" -and $req.op -notin @("focus", "windows", "screenshot", "clipboard", "ping", "close", "stop", "stopState")
    if ($sentinelOp) {
      $opFg = [UniversalNativeInput]::GetForegroundWindow()
      $opPid = [uint32][UniversalNativeInput]::PidOf([IntPtr][long]$script:lastTargetHwnd)
      if ($opFg -ne [IntPtr]::Zero -and ($opPid -eq 0 -or [UniversalNativeInput]::PidOf($opFg) -ne $opPid)) { [UniversalNativeInput]::ArmSentinel($opFg, $opPid, 30000) }
      else { $sentinelOp = $false }
    }
    switch ($req.op) {
      "stopState" {
        $res = @{ ok = $true; stopped = ([AgatePresence]::StopTick() -ne 0); active = [AgatePresence]::StopActive() }
      }
      "stop" {
        if ($req.clear) { [AgatePresence]::ClearStop(); $res = @{ ok = $true; stopped = $false } }
        else { [AgatePresence]::RequestStop("cli"); $res = @{ ok = $true; stopped = $true; holdsMs = 10000 } }
      }
      "clipboard" {
        $cAct = if ($req.action) { [string]$req.action } else { "get" }
        if ($cAct -eq "set") {
          [System.Windows.Forms.Clipboard]::SetText([string]$req.text)
          $res = @{ ok = $true; action = "set"; chars = ([string]$req.text).Length }
        } elseif ($cAct -eq "clear") {
          [System.Windows.Forms.Clipboard]::Clear()
          $res = @{ ok = $true; action = "clear" }
        } else {
          $txt = ""
          try { if ([System.Windows.Forms.Clipboard]::ContainsText()) { $txt = [System.Windows.Forms.Clipboard]::GetText() } } catch {}
          $res = @{ ok = $true; action = "get"; text = $txt; chars = $txt.Length }
        }
      }
      "click" {
        $down = if ($req.button -eq "right") { 0x0008 } elseif ($req.button -eq "middle") { 0x0020 } else { 0x0002 }
        $up   = if ($req.button -eq "right") { 0x0010 } elseif ($req.button -eq "middle") { 0x0040 } else { 0x0004 }
        $cnt  = if ($req.clickCount) { [int]$req.clickCount } else { 1 }
        [UniversalDesktopOverlay]::Show("Agate is taking over")
        [UniversalDesktopOverlay]::GlideTo([int]$req.x, [int]$req.y, $true)
        [UniversalNativeInput]::Click([int]$req.x, [int]$req.y, [uint32]$down, [uint32]$up, $cnt)
        $res = @{ ok = $true; x = [int]$req.x; y = [int]$req.y; button = $req.button; clickCount = $cnt; mode = "sendinput" }
      }
      "overlay" {
        if ($req.action -eq "hide" -or $req.action -eq "off") {
          [UniversalDesktopOverlay]::Hide()
          $res = @{ ok = $true; visible = $false }
        } else {
          $lbl = if ($req.label) { [string]$req.label } else { "Agate is taking over" }
          [UniversalDesktopOverlay]::Show($lbl)
          $res = @{ ok = $true; visible = $true; label = $lbl }
        }
      }
      "hover" {
        [UniversalDesktopOverlay]::Show("Moving cursor")
        if ($req.ref) {
          $ref = [string]$req.ref
          if (-not $ref.StartsWith("@")) { $ref = "@$ref" }
          $el = $script:uiaMap[$ref]
          if ($null -eq $el) {
            $res = @{ ok = $false; code = "STALE_REF"; error = "STALE_REF: Desktop ref $ref not found" }
          } else {
            $r = $el.Current.BoundingRectangle
            $cx = [int][Math]::Round($r.Left + $r.Width / 2)
            $cy = [int][Math]::Round($r.Top + $r.Height / 2)
            [UniversalDesktopOverlay]::GlideTo($cx, $cy, $false)
            [UniversalNativeInput]::Hover($cx, $cy)
            $res = @{ ok = $true; ref = $ref; x = $cx; y = $cy }
          }
        } else {
          [UniversalDesktopOverlay]::GlideTo([int]$req.x, [int]$req.y, $false)
          [UniversalNativeInput]::Hover([int]$req.x, [int]$req.y)
          $res = @{ ok = $true; x = [int]$req.x; y = [int]$req.y }
        }
      }
      "drag" {
        [UniversalDesktopOverlay]::Show("Dragging")
        [UniversalDesktopOverlay]::GlideTo([int]$req.x1, [int]$req.y1, $true)
        $steps = if ($req.steps) { [int]$req.steps } else { 8 }
        [UniversalNativeInput]::Drag([int]$req.x1, [int]$req.y1, [int]$req.x2, [int]$req.y2, $steps)
        [UniversalDesktopOverlay]::GlideTo([int]$req.x2, [int]$req.y2, $true)
        $res = @{ ok = $true; from = @([int]$req.x1, [int]$req.y1); to = @([int]$req.x2, [int]$req.y2) }
      }
      "scroll" {
        [UniversalDesktopOverlay]::Show("Scrolling")
        [UniversalDesktopOverlay]::GlideTo([int]$req.x, [int]$req.y, $false)
        $delta = [int](-1 * ([int]$req.dy))
        [UniversalNativeInput]::Wheel([int]$req.x, [int]$req.y, $delta)
        $res = @{ ok = $true; x = [int]$req.x; y = [int]$req.y; dy = [int]$req.dy }
      }
      "type" {
        $preview = ([string]$req.text)
        if ($preview.Length -gt 24) { $preview = $preview.Substring(0, 24) + "..." }
        [UniversalDesktopOverlay]::Show("Typing $preview")
        $kDelivery = if ($req.delivery) { [string]$req.delivery } else { "auto" }
        $office = if ($kDelivery -ne "foreground" -and -not (Test-TargetInFront)) { Invoke-AppInput "type" @() 0 ([string]$req.text) } else { $null }
        if ($office) { $res = $office; break }
        $res = Use-TargetKeyboard $kDelivery {
          [UniversalNativeInput]::TypeUnicode([string]$req.text)
          $qs = Get-QuickWindowState
          @{ ok = $true; typed = ([string]$req.text).Length; mode = "sendinput"; windowTitle = $qs.windowTitle; focused = $qs.focused }
        }
      }
      "paste" {
        [UniversalDesktopOverlay]::Show("Pasting text")
        $hadText = $false
        $prevText = ""
        try {
          if ([System.Windows.Forms.Clipboard]::ContainsText()) {
            $hadText = $true
            $prevText = [System.Windows.Forms.Clipboard]::GetText()
          }
        } catch {}
        [System.Windows.Forms.Clipboard]::SetText([string]$req.text)
        $kDelivery = if ($req.delivery) { [string]$req.delivery } else { "auto" }
        $res = Use-TargetKeyboard $kDelivery {
          [UniversalNativeInput]::KeyChord([uint16[]]@(0x11), [uint16]0x56) # Ctrl+V
          # Apps read the clipboard asynchronously after Ctrl+V; restoring too early pastes stale text.
          Start-Sleep -Milliseconds 80
          $qs = Get-QuickWindowState
          @{ ok = $true; pasted = ([string]$req.text).Length; clipboardRestored = $true; mode = "clipboard-paste"; windowTitle = $qs.windowTitle; focused = $qs.focused }
        }
        try {
          if ($hadText) { [System.Windows.Forms.Clipboard]::SetText($prevText) }
          else { [System.Windows.Forms.Clipboard]::Clear() }
        } catch {}
      }
      "key" {
        [UniversalDesktopOverlay]::Show("Pressing $($req.key)")
        $mods = @()
        if ($req.modifiers) { $mods = @($req.modifiers | ForEach-Object { [uint16]$_ }) }
        $kDelivery = if ($req.delivery) { [string]$req.delivery } else { "auto" }
        $posted = if ($kDelivery -ne "foreground") { Send-PostedKey $mods ([uint16]$req.vk) } else { $null }
        if (-not $posted -and $kDelivery -ne "foreground" -and -not (Test-TargetInFront)) { $posted = Invoke-AppInput "key" $mods ([uint16]$req.vk) "" }
        if ($posted) { $posted.key = $req.key; $res = $posted }
        else { $res = Use-TargetKeyboard $kDelivery {
          Restore-FillFocus
          [UniversalNativeInput]::KeyChord([uint16[]]$mods, [uint16]$req.vk)
          Start-Sleep -Milliseconds 60
          $qs = Get-QuickWindowState
          @{ ok = $true; key = $req.key; mode = "sendinput"; windowTitle = $qs.windowTitle; focused = $qs.focused }
        } }
      }
      "wait" {
        $appFilter = if ($req.app) { [string]$req.app } else { "@last" }
        $timeoutMs = if ($req.timeoutMs) { [Math]::Min(120000, [Math]::Max(200, [int]$req.timeoutMs)) } else { 10000 }
        $res = Wait-UiaCondition $appFilter ([string]$req.text) ([string]$req.enabled) ([string]$req.windowTitle) $timeoutMs
      }
      "windows" {
        $wins = [UniversalNativeInput]::ListWindows()
        $res = @{ ok = $true; windows = $wins }
      }
      "launch" {
        $target = [string]$req.app
        $pair = Resolve-KnownExecutable $target
        $exe = $pair[0]
        $needle = if ($req.title) { [string]$req.title } else { $pair[1] }
        $expectedProc = if ($req.title) { "" } elseif ($pair.Count -ge 3) { [string]$pair[2] } else { "" }
        [UniversalDesktopOverlay]::Show("Opening $needle")
        if ([string]$req.delivery -ne "foreground") {
          $bg = Start-AppInBackground $target ([string]$req.title) $true ([string]$req.file)
          if ($bg.code) { $res = @{ ok = $false; code = [string]$bg.code; error = [string]$bg.error }; break }
          if ([long]$bg.hwnd -eq 0) { throw "Launched '$exe' but no matching window '$needle' appeared within 8s" }
          $script:lastTargetHwnd = [long]$bg.hwnd
          $res = @{ ok = $true; hwnd = [long]$bg.hwnd; app = $target; launched = [bool]$bg.launched; focused = $false }
          if ($bg.timing) { $res.timing = $bg.timing }
          if ($bg.foregroundRestored) { $res.foregroundRestored = $true }
          break
        }
        $existing = [UniversalNativeInput]::FocusWindow($needle, $expectedProc)
        if ($existing -ne 0) {
          [UniversalDesktopOverlay]::ShowAtWindow($existing, "Focused $needle")
          $res = @{ ok = $true; hwnd = $existing; app = $target; launched = $false; focused = [UniversalNativeInput]::BringToFront([IntPtr][long]$existing) }
        } else {
          Start-Process -FilePath $exe
          $deadline = [DateTime]::UtcNow.AddMilliseconds(6000)
          $hwnd = 0
          while ([DateTime]::UtcNow -lt $deadline) {
            $hwnd = [UniversalNativeInput]::FocusWindow($needle, $expectedProc)
            if ($hwnd -ne 0) { break }
            Start-Sleep -Milliseconds 60
          }
          if ($hwnd -eq 0) { throw "Launched '$exe' but no matching window '$needle' appeared within 6s" }
          [UniversalDesktopOverlay]::ShowAtWindow($hwnd, "Opened $needle")
          $res = @{ ok = $true; hwnd = $hwnd; app = $exe; launched = $true; focused = [UniversalNativeInput]::BringToFront([IntPtr][long]$hwnd) }
        }
      }
      "focus" {
        $t = [string]$req.title
        $pair = Resolve-KnownExecutable $t
        $needle = $pair[1]
        $expectedProc = if ($pair.Count -ge 3) { [string]$pair[2] } else { "" }
        [UniversalDesktopOverlay]::Show("Focusing $needle")
        $hwnd = [UniversalNativeInput]::FocusWindow($t, $expectedProc)
        if ($hwnd -eq 0 -and $needle -ne $t) { $hwnd = [UniversalNativeInput]::FocusWindow($needle, $expectedProc) }
        $launched = $false
        if ($hwnd -eq 0 -and ($req.launchIfMissing -ne $false)) {
          try {
            Start-Process -FilePath $pair[0]
            $launched = $true
            $deadline = [DateTime]::UtcNow.AddMilliseconds(6000)
            while ([DateTime]::UtcNow -lt $deadline) {
              $hwnd = [UniversalNativeInput]::FocusWindow($needle)
              if ($hwnd -ne 0) { break }
              Start-Sleep -Milliseconds 60
            }
          } catch {}
        }
        if ($hwnd -eq 0) {
          $avail = ([UniversalNativeInput]::ListWindows() | Select-Object -First 8 | ForEach-Object { $_.title }) -join " | "
          throw "No window matching '$t'. Open windows: $avail"
        }
        if (-not [UniversalNativeInput]::BringToFront([IntPtr][long]$hwnd)) {
          $script:lastTargetHwnd = [long][UniversalNativeInput]::RootOf([IntPtr][long]$hwnd)
          [UniversalDesktopOverlay]::SetTarget($script:lastTargetHwnd)
          throw "FOCUS_REFUSED: Windows kept '$needle' behind the current window. It is still the target, so background clicks and fills work; only use --foreground input if the user is fine with that."
        }
        [UniversalDesktopOverlay]::ShowAtWindow($hwnd, "Controlling $needle")
        $res = @{ ok = $true; hwnd = $hwnd; title = $t; launched = $launched; focused = $true }
      }
      "omnibox" {
        $appName = if ($req.app) { [string]$req.app } else { "Chrome" }
        $query = [string]$req.query
        $matchSub = if ($req.match) { [string]$req.match } else { $query }
        [UniversalDesktopOverlay]::Show("Navigating $appName")
        $hwnd = [UniversalNativeInput]::FocusWindow($appName)
        if ($hwnd -eq 0) {
          $exe = if ($appName -match "edge") { "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" } else { "C:\Program Files\Google\Chrome\Application\chrome.exe" }
          Start-Process -FilePath $exe
          $deadline = [DateTime]::UtcNow.AddMilliseconds(6000)
          while ([DateTime]::UtcNow -lt $deadline) {
            $hwnd = [UniversalNativeInput]::FocusWindow($appName)
            if ($hwnd -ne 0) { break }
            Start-Sleep -Milliseconds 60
          }
        }
        if ($hwnd -eq 0) { throw "Could not focus or launch browser '$appName'" }
        $winEl = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
        $editCond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Edit
        )
        $edits = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
        $addr = $null
        foreach ($e in $edits) {
          if ($e.Current.Name -match "Address") { $addr = $e; break }
        }
        if ($null -eq $addr) { throw "Address bar not found in '$appName'" }
        $vp = $null
        if ($addr.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
          $vp.SetValue($query)
        } else {
          $addr.SetFocus()
          [UniversalNativeInput]::TypeUnicode($query)
        }
        Start-Sleep -Milliseconds 350
        $itemCond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::ListItem
        )
        $items = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $itemCond)
        $picked = $null
        foreach ($it in $items) {
          $nm = [string]$it.Current.Name
          if ($nm -match "location from history" -and $nm.IndexOf($matchSub, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $picked = $it; break
          }
        }
        if ($null -eq $picked) {
          foreach ($it in $items) {
            $nm = [string]$it.Current.Name
            if ($nm.IndexOf($matchSub, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
              $picked = $it; break
            }
          }
        }
        if ($null -ne $picked) {
          $ip = $null
          $pickedName = [string]$picked.Current.Name
          if ($picked.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) {
            $ip.Invoke()
          } else {
            [UniversalNativeInput]::KeyChord([uint16[]]@(), [uint16]0x0D)
          }
          $res = @{ ok = $true; app = $appName; query = $query; selected = $pickedName; mode = "uia-omnibox-invoke" }
        } else {
          [UniversalNativeInput]::KeyChord([uint16[]]@(), [uint16]0x0D)
          $res = @{ ok = $true; app = $appName; query = $query; selected = $null; mode = "uia-omnibox-enter" }
        }
      }
      "minimize" {
        $hwnd = [UniversalNativeInput]::SetWindowState([string]$req.title, 6) # SW_MINIMIZE
        if ($hwnd -eq 0) { throw "No visible window matching '$($req.title)'" }
        $res = @{ ok = $true; hwnd = $hwnd; state = "minimized" }
      }
      "restore" {
        $hwnd = [UniversalNativeInput]::SetWindowState([string]$req.title, 9) # SW_RESTORE
        if ($hwnd -eq 0) { throw "No visible window matching '$($req.title)'" }
        $res = @{ ok = $true; hwnd = $hwnd; state = "restored" }
      }
      "setWindowFrame" {
        $hwnd = [UniversalNativeInput]::MoveResizeWindow([string]$req.title, [int]$req.x, [int]$req.y, [int]$req.width, [int]$req.height)
        if ($hwnd -eq 0) { throw "No visible window matching '$($req.title)'" }
        $res = @{ ok = $true; hwnd = $hwnd; frame = @{ x = [int]$req.x; y = [int]$req.y; width = [int]$req.width; height = [int]$req.height } }
      }
      "snapshot" {
        $appLabel = if ($req.app) { [string]$req.app } else { "screen" }
        # "@last" is an internal name: show the app's own title on the pill.
        if ($appLabel -eq "@last") { $lt = [UniversalNativeInput]::GetTitleSafe([IntPtr][long]$script:lastTargetHwnd); $appLabel = if ($lt) { $lt } else { "app" } }
        [UniversalDesktopOverlay]::Show("Reading $appLabel")
        $depth = if ($req.maxDepth) { [int]$req.maxDepth } else { 5 }
        $nodes = if ($req.maxNodes) { [int]$req.maxNodes } else { 120 }
        $query = if ($req.query) { [string]$req.query } else { "" }
        $disableDiff = [bool]$req.disableDiffing
        $rootRef = if ($req.rootRef) { [string]$req.rootRef } else { "" }
        $res = Take-UiaSnapshot ([string]$req.app) $depth $nodes $query $disableDiff $rootRef
        # A query that only hits containers (e.g. a web card whose name merely contains "Reload") means the
        # real control is deeper than the cheap default walk: search deeper once instead of making the agent guess.
        if (-not [string]::IsNullOrWhiteSpace($query) -and $depth -lt 14) {
          $q = $query.Trim().ToLowerInvariant()
          $direct = @($res.elements | Where-Object { $n = ([string]$_.name).Trim().ToLowerInvariant(); $n -eq $q -or ($n.StartsWith($q) -and $n.Length -le ($q.Length + 24)) })
          if ($direct.Count -eq 0) {
            $deep = Take-UiaSnapshot ([string]$req.app) 14 ([Math]::Max($nodes, 600)) $query $true $rootRef
            if ($deep.ok -and @($deep.elements).Count -gt 0) { $deep.deepSearch = $true; $res = $deep }
          }
        }
      }
      "scrollCollect" {
        $appLabel = if ($req.app) { [string]$req.app } else { "window" }
        [UniversalDesktopOverlay]::Show("Scanning $appLabel")
        $target = Get-UiaTargetWindow ([string]$req.app)
        if ($null -eq $target) {
          $res = @{ ok = $false; code = "WINDOW_NOT_FOUND"; error = "No window matching '$appLabel'" }
        } else {
          $sw = [System.Diagnostics.Stopwatch]::StartNew()
          $scPrevFg = [UniversalNativeInput]::GetForegroundWindow()
          $winTitle = ""
          try { $winTitle = $target.Current.Name } catch {}
          $isExplorer = $false
          try { $isExplorer = $target.Current.ClassName -eq "CabinetWClass" } catch {}
          $seen = New-Object 'System.Collections.Generic.Dictionary[string,hashtable]'
          $mode = ""
          $reachedEnd = $false
          $scrollCount = 0

          # 1. File Explorer: ask the shell for the folder contents directly - complete, instant, no scrolling.
          try {
            if ($target.Current.ClassName -eq "CabinetWClass") {
              $hw = [long]$target.Current.NativeWindowHandle
              foreach ($w in @(Get-ExplorerShellView $hw)) {
                if ($null -eq $w) { continue }
                foreach ($it in @($w.Document.Folder.Items())) {
                  $nm = [string]$it.Name
                  # Key by full path: with extensions hidden, foo.dll and foo.exe share the display name "foo".
                  $key = [string]$it.Path; if (-not $key) { $key = $nm }
                  if ($nm -and -not $seen.ContainsKey($key)) {
                    $seen[$key] = @{ name = $nm; type = $(if ($it.IsFolder) { "File folder" } else { [string]$it.Type }) }
                  }
                }
                $mode = "shell"
                break
              }
            }
          } catch {}

          if (-not $mode) {
            # Rows are ListItem (Explorer, WinUI), DataItem (WinForms/Win32 list views, grids) or TreeItem.
            $ctProp = [System.Windows.Automation.AutomationElement]::ControlTypeProperty
            $listItemCond = New-Object System.Windows.Automation.OrCondition(
              (New-Object System.Windows.Automation.PropertyCondition($ctProp, [System.Windows.Automation.ControlType]::ListItem)),
              (New-Object System.Windows.Automation.PropertyCondition($ctProp, [System.Windows.Automation.ControlType]::DataItem)),
              (New-Object System.Windows.Automation.PropertyCondition($ctProp, [System.Windows.Automation.ControlType]::TreeItem))
            )
            $expandBtnCond = New-Object System.Windows.Automation.PropertyCondition($ctProp, [System.Windows.Automation.ControlType]::Button)
            $rowCache = New-Object System.Windows.Automation.CacheRequest
            $rowCache.Add([System.Windows.Automation.AutomationElement]::NameProperty)
            $typePropCond = New-Object System.Windows.Automation.PropertyCondition(
              [System.Windows.Automation.AutomationElement]::AutomationIdProperty,
              "System.ItemTypeText"
            )
            $collect = {
              $rcScope = $rowCache.Activate()
              try { $rows = $target.FindAll([System.Windows.Automation.TreeScope]::Descendants, $listItemCond) } finally { $rcScope.Dispose() }
              foreach ($row in $rows) {
                try {
                  $nm = [string]$row.Cached.Name
                  if ([string]::IsNullOrWhiteSpace($nm) -or $seen.ContainsKey($nm)) { continue }
                  $itemType = ""
                  # Only Explorer-style views carry a per-row "type" field; looking it up elsewhere is pure cost.
                  if ($isExplorer) {
                    try {
                      $typeNode = $row.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $typePropCond)
                      $tvp = $null
                      if ($null -ne $typeNode -and $typeNode.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$tvp)) { $itemType = [string]$tvp.Current.Value }
                    } catch {}
                  } else {
                    # Tree-style file lists (Seek and other file managers): a folder row carries an
                    # "Expand <name>" button or can expand itself.
                    try {
                      $xb = $row.FindFirst([System.Windows.Automation.TreeScope]::Children, $expandBtnCond)
                      if (($null -ne $xb -and ([string]$xb.Current.Name).StartsWith("Expand", [StringComparison]::OrdinalIgnoreCase)) -or
                          [bool]$row.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsExpandCollapsePatternAvailableProperty)) { $itemType = "folder" }
                    } catch {}
                  }
                  $seen[$nm] = @{ name = $nm; type = $itemType }
                } catch {}
              }
            }
            # 2. Scroll through UIA ScrollPattern: works in the background, never touches the user's mouse.
            $scroller = $null
            try {
              $scrCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsScrollPatternAvailableProperty, $true)
              foreach ($cand in $target.FindAll([System.Windows.Automation.TreeScope]::Descendants, $scrCond)) {
                $sp = $cand.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
                if ($sp.Current.VerticallyScrollable) { $scroller = $sp; break }
              }
            } catch {}
            $maxScrolls = if ($req.maxScrolls) { [Math]::Min(200, [Math]::Max(1, [int]$req.maxScrolls)) } else { 80 }
            if ($null -ne $scroller) {
              $mode = "scrollpattern"
              try { $scroller.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, 0) } catch {}
              Start-Sleep -Milliseconds 60
              $staleRounds = 0
              for ($iter = 0; $iter -le $maxScrolls; $iter++) {
                $beforeCount = $seen.Count
                & $collect
                # Non-virtualized lists expose every row at once: two scrolls with nothing new means done.
                if ($iter -gt 0 -and $seen.Count -eq $beforeCount) { $staleRounds += 1; if ($staleRounds -ge 2) { $reachedEnd = $true; break } } else { $staleRounds = 0 }
                $pct = 100
                try { $pct = $scroller.Current.VerticalScrollPercent } catch {}
                if ($pct -ge 99.9 -or $pct -lt 0) { $reachedEnd = $true; break }
                try { $scroller.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::LargeIncrement) } catch { break }
                $scrollCount += 1
                Start-Sleep -Milliseconds 70
              }
              & $collect
              try { $scroller.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, 0) } catch {}
            } else {
              # 3. Last resort: the real mouse wheel over the list. Wheel events go to whatever window is
              # under the point, so the target is brought in front for the scroll (one brief swap), and
              # the user's window and cursor are put back afterwards. Never wheel into a covering app.
              $mode = "wheel"
              $wr = $target.Current.BoundingRectangle
              $sx = if ($req.x) { [int]$req.x } else { [int][Math]::Round($wr.Left + $wr.Width * 0.55) }
              $sy = if ($req.y) { [int]$req.y } else { [int][Math]::Round($wr.Top + $wr.Height * 0.55) }
              $dy = if ($req.dy) { [int]$req.dy } else { 700 }
              $tHwnd = [IntPtr]::Zero
              try { $tHwnd = [UniversalNativeInput]::RootOf([IntPtr]$target.Current.NativeWindowHandle) } catch {}
              $tPid = [UniversalNativeInput]::PidOf($tHwnd)
              $busyW = Wait-UserIdle
              if ($busyW) { throw ([string]$busyW.error) }
              $cursor = New-Object UniversalNativeInput+POINT
              $swapPrev = [UniversalNativeInput]::BeginForegroundSwap($tHwnd, [ref]$cursor)
              try {
                Start-Sleep -Milliseconds 60
                if (-not [UniversalNativeInput]::PointHitsProcess($sx, $sy, $tPid)) {
                  & $collect
                  $mode = "wheel-blocked"
                } else {
                  $staleRounds = 0
                  for ($iter = 0; $iter -le $maxScrolls; $iter++) {
                    $beforeCount = $seen.Count
                    & $collect
                    if ($iter -gt 0 -and $seen.Count -eq $beforeCount) { $staleRounds += 1; if ($staleRounds -ge 2) { $reachedEnd = $true; break } } else { $staleRounds = 0 }
                    if ($iter -lt $maxScrolls) {
                      if (-not [UniversalNativeInput]::PointHitsProcess($sx, $sy, $tPid)) { break } # something covered it mid-scroll
                      $scrollCount += 1
                      [UniversalNativeInput]::Wheel($sx, $sy, [int](-1 * $dy))
                      Start-Sleep -Milliseconds 90
                    }
                  }
                }
              } finally {
                [UniversalNativeInput]::EndForegroundSwap($swapPrev, $cursor)
              }
            }
          }

          $sbText = ""
          try {
            $sbCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::StatusBar)
            $sb = $target.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $sbCond)
            if ($null -ne $sb) {
              $txtCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
              $parts = @()
              foreach ($t in $sb.FindAll([System.Windows.Automation.TreeScope]::Descendants, $txtCond)) {
                $tn = [string]$t.Current.Name
                if (-not [string]::IsNullOrWhiteSpace($tn)) { $parts += $tn.Trim() }
              }
              $sbText = ($parts -join " | ")
            }
          } catch {}
          if (-not ($sbText -match '\d\s+items?\b')) {
            # Some apps show the count as plain text instead of in a StatusBar.
            try {
              $txtCond2 = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
              foreach ($t in $target.FindAll([System.Windows.Automation.TreeScope]::Descendants, $txtCond2)) {
                $tn = [string]$t.Current.Name
                if ($tn -match '^\s*[\d,.]+\s+items?\b') { $sbText = $(if ($sbText) { "$sbText | $tn" } else { $tn }); break }
              }
            } catch {}
          }
          $itemsList = @($seen.Values)
          $folders = @($itemsList | Where-Object { $_.type -match "folder" })
          # Say plainly when the list is incomplete instead of letting the agent trust a partial count.
          $expected = $null
          if ($sbText -match '([\d,.]+)\s+items?\b') { $expected = [int](($Matches[1]) -replace '[,.]', '') }
          # No count to compare with: complete only if the scroll provably reached the bottom.
          $complete = if ($null -ne $expected) { $itemsList.Count -ge $expected } else { $mode -eq "shell" -or $reachedEnd }
          $sw.Stop()
          $res = @{
            ok = $true
            mode = $mode
            windowTitle = $winTitle
            statusBar = $sbText
            count = $itemsList.Count
            expected = $expected
            complete = $complete
            folderCount = $folders.Count
            fileCount = ($itemsList.Count - $folders.Count)
            scrolls = $scrollCount
            ms = [int]$sw.ElapsedMilliseconds
            items = $itemsList
          }
          if ($null -ne $expected -and -not $complete) {
            $res.truncated = $true
            $res.warning = "Collected $($itemsList.Count) of $expected items; the list is incomplete."
          }
          # Scrolling some apps' lists can activate their window: hand focus straight back to the user.
          if ([UniversalNativeInput]::RestoreForegroundIfStolen($scPrevFg, [uint32][UniversalNativeInput]::PidOf([IntPtr][long]$target.Current.NativeWindowHandle))) { $res.foregroundRestored = $true }
        }
      }
      "scrollTo" {
        [UniversalDesktopOverlay]::Show("Scrolling to $($req.target)")
        $prevFg = [UniversalNativeInput]::GetForegroundWindow()
        $res = Invoke-ScrollTo ([string]$req.target) ([string]$req.app)
        # Chromium can activate its window while scrolling an element into view: hand focus back.
        if ($res.ok) { Restore-UserForeground $prevFg $res }
      }
      "clickRef" {
        [UniversalDesktopOverlay]::Show("Clicking")
        $delivery = if ($req.delivery) { [string]$req.delivery } else { "auto" }
        $prevFg = [UniversalNativeInput]::GetForegroundWindow()
        $beforeHwnds = $null
        if ([bool]$req.waitForWindow) {
          $beforeHwnds = @{}
          foreach ($w in [UniversalNativeInput]::ListWindows()) { $beforeHwnds[$w.hwnd] = $true }
        }
        $res = Invoke-TargetAction ([string]$req.ref) ([string]$req.app) "click" "" $delivery $false
        if ($res.ok -and $null -ne $beforeHwnds) {
          $winDeadline = [DateTime]::UtcNow.AddMilliseconds(350)
          do {
            foreach ($w in [UniversalNativeInput]::ListWindows()) {
              if (-not $beforeHwnds.ContainsKey($w.hwnd) -and $w.width -gt 120 -and $w.height -gt 80) {
                $res.openedWindow = @{ hwnd = $w.hwnd; title = $w.title }
                break
              }
            }
            if ($null -ne $res.openedWindow) { break }
            Start-Sleep -Milliseconds 40
          } while ([DateTime]::UtcNow -lt $winDeadline)
        }
        if ($res.ok -and $delivery -ne "foreground") { Restore-UserForeground $prevFg $res }
      }
      "batch" {
        [UniversalDesktopOverlay]::Show("Agate working")
        $delivery = if ($req.delivery) { [string]$req.delivery } else { "auto" }
        $prevFg = [UniversalNativeInput]::GetForegroundWindow()
        $movesFocus = $false
        $batchResults = @()
        $failedStep = $null
        $stepIndex = 0
        $script:prevBatchClick = ""
        foreach ($step in @($req.steps)) {
          $stepIndex += 1
          $sop = [string]$step.op
          $sres = $null
          $stepSw = [System.Diagnostics.Stopwatch]::StartNew()
          # One step's exception is that step's failure (the batch stops there and reports what ran),
          # never a lost batch whose finished steps are unknown.
          try {
          if ([AgatePresence]::StopActive()) {
            $sres = @{ ok = $false; code = "STOPPED_BY_USER"; error = $script:stoppedError }
          } elseif ($sop -in @("click", "clickRef", "fillRef", "type", "key", "paste", "drag", "scroll") -and ($protStep = Test-ProtectedForegroundOverlay)) {
            $sres = @{ ok = $false; code = "PROTECTED_SURFACE"; forHuman = $true; retryable = $false; error = $protStep }
          } elseif ($sop -eq "clickRef") {
            # The same control clicked again in one batch ("next month" x3, "+" x5): let the app's
            # animation settle first, or the repeat lands mid-transition and is dropped.
            if ($script:prevBatchClick -eq [string]$step.ref) { Start-Sleep -Milliseconds 350 }
            $script:prevBatchClick = [string]$step.ref
            $sres = Invoke-TargetAction ([string]$step.ref) ([string]$step.app) "click" "" $delivery $true
          } elseif ($sop -eq "fillRef") {
            [UniversalDesktopOverlay]::Show("Typing")
            $sres = Invoke-TargetAction ([string]$step.ref) ([string]$step.app) "fill" ([string]$step.text) $delivery $false
          } elseif ($sop -eq "app") {
            # Choose the window later name-targeted steps act on, without focusing it.
            $aw = Get-UiaTargetWindow ([string]$step.title)
            $ah = 0
            if ($null -ne $aw -and $aw -ne [System.Windows.Automation.AutomationElement]::RootElement) { try { $ah = [long]$aw.Current.NativeWindowHandle } catch {} }
            if ($ah -eq 0) {
              # A known app that isn't open yet (calc, notepad, ...): open it in the background.
              $known = Resolve-KnownExecutable ([string]$step.title)
              if ($known.Count -ge 3 -and [string]$known[2]) {
                $bg = Start-AppInBackground ([string]$step.title) ""
                if ([long]$bg.hwnd -ne 0) { $ah = [long]$bg.hwnd; $aw = Get-UiaWindowElement ([IntPtr]$ah) }
              }
            }
            if ($ah -eq 0) { $sres = @{ ok = $false; code = "NO_TARGET_WINDOW"; error = "NO_TARGET_WINDOW: no window matches '$($step.title)'" } }
            else { $script:lastTargetHwnd = $ah; [UniversalDesktopOverlay]::SetTarget([long]$ah); $sres = @{ ok = $true; app = [string]$aw.Current.Name } }
          } elseif ($sop -eq "launch") {
            $movesFocus = $true
            $lTarget = [string]$step.app
            $lPair = Resolve-KnownExecutable $lTarget
            $lNeedle = if ($step.title) { [string]$step.title } else { $lPair[1] }
            $lProc = if ($step.title) { "" } elseif ($lPair.Count -ge 3) { [string]$lPair[2] } else { "" }
            [UniversalDesktopOverlay]::Show("Opening $lNeedle")
            $lHwnd = 0
            $lLaunched = $false
            $lCode = ""; $lErr = ""; $lNote = ""
            if ($delivery -ne "foreground") {
              # Same as the launch command: open (or find) it in the background, keep the user's focus.
              $movesFocus = $false
              $lBg = Start-AppInBackground $lTarget ([string]$step.title) $true ([string]$step.file)
              $lHwnd = [long]$lBg.hwnd; $lLaunched = [bool]$lBg.launched; $lCode = [string]$lBg.code; $lErr = [string]$lBg.error; $lNote = [string]$lBg.note; $lWin = if ($lBg.dialog) { [string]$lBg.dialog } else { [string]$lBg.title }
            } else { $lHwnd = [UniversalNativeInput]::FocusWindow($lNeedle, $lProc) }
            if ($lHwnd -eq 0 -and $delivery -eq "foreground") {
              Start-Process -FilePath $lPair[0]
              $lLaunched = $true
              $lDeadline = [DateTime]::UtcNow.AddMilliseconds(6000)
              while ([DateTime]::UtcNow -lt $lDeadline) {
                $lHwnd = [UniversalNativeInput]::FocusWindow($lNeedle, $lProc)
                if ($lHwnd -ne 0) { break }
                Start-Sleep -Milliseconds 60
              }
            }
            if ($lHwnd -eq 0 -and $lCode) {
              $sres = @{ ok = $false; code = $lCode; error = $lErr }
            } elseif ($lHwnd -eq 0) {
              $sres = @{ ok = $false; error = "Launched '$($lPair[0])' but no window matching '$lNeedle' appeared" }
            } else {
              [UniversalDesktopOverlay]::ShowAtWindow($lHwnd, "Opened $lNeedle")
              $sres = @{ ok = $true; hwnd = $lHwnd; app = $lTarget; launched = $lLaunched }
              if ($lNote) { $sres.note = $lNote }
              if ($lWin) { $sres.window = $lWin }
            }
          } elseif ($sop -eq "focus") {
            $movesFocus = $true
            $fTitle = [string]$step.title
            $fPair = Resolve-KnownExecutable $fTitle
            $fNeedle = $fPair[1]
            $fProc = if ($fPair.Count -ge 3) { [string]$fPair[2] } else { "" }
            [UniversalDesktopOverlay]::Show("Focusing $fNeedle")
            $fHwnd = [UniversalNativeInput]::FocusWindow($fTitle, $fProc)
            if ($fHwnd -eq 0 -and $fNeedle -ne $fTitle) { $fHwnd = [UniversalNativeInput]::FocusWindow($fNeedle, $fProc) }
            if ($fHwnd -eq 0) {
              $sres = @{ ok = $false; error = "No window matching '$fTitle'" }
            } elseif (-not [UniversalNativeInput]::BringToFront([IntPtr][long]$fHwnd)) {
              $script:lastTargetHwnd = [long][UniversalNativeInput]::RootOf([IntPtr][long]$fHwnd); [UniversalDesktopOverlay]::SetTarget($script:lastTargetHwnd)
              $sres = @{ ok = $false; code = "FOCUS_REFUSED"; error = "FOCUS_REFUSED: Windows kept '$fNeedle' behind the current window (use 'app $fTitle' to target it in the background)" }
            } else {
              [UniversalDesktopOverlay]::ShowAtWindow($fHwnd, "Controlling $fNeedle")
              $sres = @{ ok = $true; hwnd = $fHwnd; title = $fTitle; focused = $true }
            }
          } elseif ($sop -eq "key") {
            [UniversalDesktopOverlay]::Show("Pressing $($step.key)")
            $kMods = @()
            if ($step.modifiers) { $kMods = @($step.modifiers | ForEach-Object { [uint16]$_ }) }
            $sres = if ($delivery -ne "foreground") { Send-PostedKey $kMods ([uint16]$step.vk) } else { $null }
            if (-not $sres -and $delivery -ne "foreground" -and -not (Test-TargetInFront)) { $sres = Invoke-AppInput "key" $kMods ([uint16]$step.vk) "" }
            if ($sres -and $sres -isnot [hashtable]) { $sres = @($sres) | Where-Object { $_ -is [hashtable] } | Select-Object -Last 1 }
            if ($sres) { $sres.key = $step.key }
            else { $sres = Use-TargetKeyboard $delivery { Restore-FillFocus; [UniversalNativeInput]::KeyChord([uint16[]]$kMods, [uint16]$step.vk); @{ ok = $true; key = $step.key; mode = "sendinput" } } }
          } elseif ($sop -eq "type") {
            $tp = [string]$step.text
            $tpShort = if ($tp.Length -gt 24) { $tp.Substring(0, 24) + "..." } else { $tp }
            [UniversalDesktopOverlay]::Show("Typing $tpShort")
            $sres = if ($delivery -ne "foreground" -and -not (Test-TargetInFront)) { Invoke-AppInput "type" @() 0 $tp } else { $null }
            if (-not $sres) { $sres = Use-TargetKeyboard $delivery { [UniversalNativeInput]::TypeUnicode($tp); @{ ok = $true; typed = $tp.Length; mode = "sendinput" } } }
          } elseif ($sop -eq "paste") {
            [UniversalDesktopOverlay]::Show("Pasting text")
            $hadText = $false; $prevText = ""
            try { if ([System.Windows.Forms.Clipboard]::ContainsText()) { $hadText = $true; $prevText = [System.Windows.Forms.Clipboard]::GetText() } } catch {}
            [System.Windows.Forms.Clipboard]::SetText([string]$step.text)
            $sres = Use-TargetKeyboard $delivery { [UniversalNativeInput]::KeyChord([uint16[]]@(0x11), [uint16]0x56); Start-Sleep -Milliseconds 60; @{ ok = $true; pasted = ([string]$step.text).Length; mode = "clipboard-paste" } }
            try { if ($hadText) { [System.Windows.Forms.Clipboard]::SetText($prevText) } else { [System.Windows.Forms.Clipboard]::Clear() } } catch {}
          } elseif ($sop -eq "scrollTo") {
            [UniversalDesktopOverlay]::Show("Scrolling to $($step.target)")
            $sres = Invoke-ScrollTo ([string]$step.target) ([string]$step.app)
          } elseif ($sop -eq "scroll") {
            $sx = if ($step.x) { [int]$step.x } else { 640 }
            $sy = if ($step.y) { [int]$step.y } else { 450 }
            $sdy = if ($step.dy) { [int]$step.dy } else { 300 }
            [UniversalDesktopOverlay]::Show("Scrolling")
            [UniversalDesktopOverlay]::GlideTo($sx, $sy, $false)
            [UniversalNativeInput]::Wheel($sx, $sy, [int](-1 * $sdy))
            $sres = @{ ok = $true; x = $sx; y = $sy; dy = $sdy }
          } elseif ($sop -eq "click") {
            $cx = [int]$step.x; $cy = [int]$step.y
            [UniversalDesktopOverlay]::Show("Clicking ($cx, $cy)")
            [UniversalDesktopOverlay]::GlideTo($cx, $cy, $true)
            [UniversalNativeInput]::Click($cx, $cy, 0x0002, 0x0004, 1)
            $sres = @{ ok = $true; x = $cx; y = $cy; mode = "sendinput" }
          } elseif ($sop -eq "snapshot") {
            $sNodes = if ($step.maxNodes) { [int]$step.maxNodes } else { 120 }
            $sDepth = if ($step.maxDepth) { [int]$step.maxDepth } else { 5 }
            $sres = Take-UiaSnapshot ([string]$step.app) $sDepth $sNodes ([string]$step.query) ([bool]$step.disableDiffing)
          } elseif ($sop -eq "wait") {
            if ($step.text -or $step.enabled -or $step.windowTitle) {
              $wApp = if ($step.app) { [string]$step.app } else { "@last" }
              $wTimeout = if ($step.timeoutMs) { [Math]::Min(60000, [Math]::Max(200, [int]$step.timeoutMs)) } else { 8000 }
              $sres = Wait-UiaCondition $wApp ([string]$step.text) ([string]$step.enabled) ([string]$step.windowTitle) $wTimeout
            } else {
              $ms = [Math]::Max(0, [Math]::Min(10000, [int]$step.ms))
              Start-Sleep -Milliseconds $ms
              $sres = @{ ok = $true; waitedMs = $ms }
            }
          } elseif ($sop -eq "overlay") {
            if ($step.action -eq "hide" -or $step.action -eq "off") { [UniversalDesktopOverlay]::Hide() }
            else { [UniversalDesktopOverlay]::Show($(if ($step.label) { [string]$step.label } else { "Agate working" })) }
            $sres = @{ ok = $true }
          } else {
            $sres = @{ ok = $false; error = "Unsupported batch op: $sop" }
          }
          } catch {
            $sres = @{ ok = $false; code = "STEP_ERROR"; error = "STEP_ERROR: $($_.Exception.Message)" }
          }
          # A value some call let slip into the output beside the result: keep only the result.
          if ($sres -isnot [hashtable]) { $sres = @($sres) | Where-Object { $_ -is [hashtable] } | Select-Object -Last 1; if ($null -eq $sres) { $sres = @{ ok = $false; code = "NO_RESULT"; error = "NO_RESULT: the step returned no result" } } }
          if ($sres.ok -and ($sop -eq "launch" -or $sop -eq "focus") -and $sres.hwnd) { $script:lastTargetHwnd = [long][UniversalNativeInput]::RootOf([IntPtr][long]$sres.hwnd); [UniversalDesktopOverlay]::SetTarget($script:lastTargetHwnd) }
          $sres.step = $stepIndex
          $sres.ms = [int]$stepSw.ElapsedMilliseconds
          $batchResults += $sres
          if ($sres.ok -eq $false) {
            if (-not $sres.retry -and [string]$sres.code -in @("NOT_FOUND", "NO_TARGET_WINDOW", "STALE_REF", "NOT_ENABLED", "NOT_FOCUSABLE", "BACKGROUND_UNAVAILABLE", "WAIT_TIMEOUT", "NOT_SCROLLABLE", "FOCUS_REFUSED", "USER_ACTIVE")) { $sres.retry = "safe" }
            $failedStep = $stepIndex; break
          }
        }
        $lastStep = if (@($req.steps).Count -gt 0) { @($req.steps)[-1] } else { $null }
        if ($null -eq $lastStep -or $lastStep.op -ne "overlay") {
          [UniversalDesktopOverlay]::Show("Agate working")
        }
        $res = @{ ok = ($null -eq $failedStep); count = $batchResults.Count; total = @($req.steps).Count; results = $batchResults }
        if ($null -ne $failedStep) {
          $res.failedStep = $failedStep
          $done = if ($failedStep -gt 1 -and [string]$batchResults[-1].code -ne "STOPPED_BY_USER") { " (steps 1-$($failedStep - 1) were done; don't repeat them)" } else { "" }
          $res.error = "Step $failedStep failed: " + [string]$batchResults[-1].error + $done
          $res.code = $batchResults[-1].code
          # "Nothing was changed" holds for the whole batch only when its first step failed.
          if ($batchResults[-1].retry) { $res.retry = if ($failedStep -eq 1) { $batchResults[-1].retry } else { "resume" } }
        }
        if (-not $movesFocus -and $delivery -ne "foreground") { Restore-UserForeground $prevFg $res }
      }
      "fillRef" {
        [UniversalDesktopOverlay]::Show("Typing")
        $delivery = if ($req.delivery) { [string]$req.delivery } else { "auto" }
        $prevFg = [UniversalNativeInput]::GetForegroundWindow()
        $res = Invoke-TargetAction ([string]$req.ref) ([string]$req.app) "fill" ([string]$req.text) $delivery $false
        if ($res.ok -and $delivery -ne "foreground") { Restore-UserForeground $prevFg $res }
      }
      "googleLens" {
        $appName = if ($req.app) { [string]$req.app } else { "" }
        $x1 = [int]$req.x1; $y1 = [int]$req.y1
        $x2 = [int]$req.x2; $y2 = [int]$req.y2
        $closePanel = if ($null -ne $req.closePanel) { [bool]$req.closePanel } else { $true }
        $timeoutMs = if ($req.timeoutMs) { [Math]::Max(4000, [Math]::Min(35000, [int]$req.timeoutMs)) } else { 15000 }
        $sw = [System.Diagnostics.Stopwatch]::StartNew()

        [UniversalDesktopOverlay]::Show("Opening Google Lens")
        $hwnd = [IntPtr]::Zero
        if ($appName) {
          $h = [UniversalNativeInput]::FocusWindow($appName)
          if ($h -ne 0) { $hwnd = [IntPtr]$h }
        }
        if ($hwnd -eq [IntPtr]::Zero) {
          $fg = [UniversalNativeInput]::GetForegroundWindow()
          $fgTitle = [UniversalNativeInput]::GetTitleSafe($fg)
          if ($fgTitle -match "Chrome|Edge|Brave|Chromium") {
            $hwnd = $fg
          } else {
            foreach ($cand in @("Chrome", "Edge")) {
              $h = [UniversalNativeInput]::FocusWindow($cand)
              if ($h -ne 0) { $hwnd = [IntPtr]$h; break }
            }
          }
        }
        if ($hwnd -eq [IntPtr]::Zero) { throw "No visible Chrome/Edge browser window found for Google Lens" }
        [void][UniversalNativeInput]::FocusHwnd($hwnd)
        Start-Sleep -Milliseconds 120

        $winRect = New-Object UniversalNativeInput+RECT
        [UniversalNativeInput]::GetWindowRect($hwnd, [ref]$winRect) | Out-Null
        $winW = [Math]::Max(1, $winRect.Right - $winRect.Left)
        $winH = [Math]::Max(1, $winRect.Bottom - $winRect.Top)
        if ($x1 -eq 0 -and $y1 -eq 0 -and $x2 -eq 0 -and $y2 -eq 0) {
          $x1 = [int][Math]::Round($winRect.Left + $winW * 0.10)
          $y1 = [int][Math]::Round($winRect.Top + $winH * 0.16)
          $x2 = [int][Math]::Round($winRect.Left + $winW * 0.68)
          $y2 = [int][Math]::Round($winRect.Top + $winH * 0.84)
        }
        $winEl = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)

        # Step 1: Activate Google Lens via toolbar button OR right-click context menu
        $activationMode = "none"
        $btnCond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Button
        )
        $lensBtn = $null
        try {
          $buttons = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
          foreach ($b in $buttons) {
            try {
              $nm = [string]$b.Current.Name
              if ($nm -match "Google Lens|Search with Google Lens|Visual Search") {
                $br = $b.Current.BoundingRectangle
                if (-not [double]::IsInfinity($br.Left) -and $br.Width -gt 4 -and $br.Height -gt 4) {
                  $lensBtn = $b; break
                }
              }
            } catch {}
          }
        } catch {}

        if ($null -ne $lensBtn) {
          $br = $lensBtn.Current.BoundingRectangle
          $bx = [int][Math]::Round($br.Left + $br.Width / 2)
          $by = [int][Math]::Round($br.Top + $br.Height / 2)
          [UniversalDesktopOverlay]::GlideTo($bx, $by, $true)
          $ip = $null
          if ($lensBtn.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) {
            $ip.Invoke()
            $activationMode = "toolbar-invoke"
          } else {
            [UniversalNativeInput]::Click($bx, $by, 0x0002, 0x0004, 1)
            $activationMode = "toolbar-click"
          }
        } else {
          $safeX = if ($req.safeX) { [int]$req.safeX } else { [Math]::Max($winRect.Left + 24, [Math]::Min($winRect.Right - 40, $x1 - 12)) }
          $safeY = if ($req.safeY) { [int]$req.safeY } else { [Math]::Max($winRect.Top + 130, [Math]::Min($winRect.Bottom - 40, $y1 - 12)) }
          [UniversalDesktopOverlay]::GlideTo($safeX, $safeY, $true)
          [UniversalNativeInput]::Click($safeX, $safeY, 0x0008, 0x0010, 1) # Right-click
          $menuItemCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::MenuItem
          )
          $menuItem = $null
          $menuDeadline = [DateTime]::UtcNow.AddMilliseconds(1400)
          while ([DateTime]::UtcNow -lt $menuDeadline) {
            try {
              $items = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Descendants, $menuItemCond)
              foreach ($it in $items) {
                try {
                  $nm = [string]$it.Current.Name
                  if ($nm -match "Search with Google Lens|Search image with Google Lens|Visual Search") {
                    $menuItem = $it; break
                  }
                } catch {}
              }
            } catch {}
            if ($null -ne $menuItem) { break }
            Start-Sleep -Milliseconds 70
          }
          if ($null -eq $menuItem) {
            [UniversalNativeInput]::KeyChord([uint16[]]@(), [uint16]0x1B)
            throw "Google Lens button/menu item not found in this browser window"
          }
          $mr = $menuItem.Current.BoundingRectangle
          if (-not [double]::IsInfinity($mr.Left) -and $mr.Width -gt 4) {
            [UniversalDesktopOverlay]::GlideTo([int][Math]::Round($mr.Left + $mr.Width / 2), [int][Math]::Round($mr.Top + $mr.Height / 2), $true)
          }
          $mip = $null
          if ($menuItem.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$mip)) {
            $mip.Invoke()
            $activationMode = "context-menu-invoke"
          } else {
            [UniversalNativeInput]::Click([int][Math]::Round($mr.Left + $mr.Width / 2), [int][Math]::Round($mr.Top + $mr.Height / 2), 0x0002, 0x0004, 1)
            $activationMode = "context-menu-click"
          }
        }

        # Step 2: Wait briefly for the Google Lens overlay canvas to arm, then drag the selection box
        Start-Sleep -Milliseconds 480
        [UniversalDesktopOverlay]::Show("Selecting question with Lens")
        [UniversalDesktopOverlay]::ShowSelection($x1, $y1, $x2, $y2)
        [UniversalDesktopOverlay]::GlideTo($x1, $y1, $false)
        [UniversalNativeInput]::Drag($x1, $y1, $x2, $y2, 20)
        [UniversalDesktopOverlay]::GlideTo($x2, $y2, $true)
        Start-Sleep -Milliseconds 220
        [UniversalDesktopOverlay]::ClearSelection()

        # Step 3: Poll Google Lens side panel UIA subtree until results stabilize
        [UniversalDesktopOverlay]::Show("Reading Google Lens answer")
        $pollDeadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
        $bestLines = @()
        $lastText = ""
        $quietStart = $null
        $panelEl = $null
        $panelRect = $null
        $paneOrDocCond = New-Object System.Windows.Automation.OrCondition(
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Pane)),
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document))
        )
        $textCond = New-Object System.Windows.Automation.OrCondition(
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)),
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Hyperlink))
        )

        while ([DateTime]::UtcNow -lt $pollDeadline) {
          $curLines = New-Object 'System.Collections.Generic.List[string]'
          $seenSet = New-Object 'System.Collections.Generic.HashSet[string]'
          try {
            $panes = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $paneOrDocCond)
            $sideCand = $null
            foreach ($p in $panes) {
              try {
                $pName = [string]$p.Current.Name
                $pr = $p.Current.BoundingRectangle
                if ([double]::IsInfinity($pr.Left) -or $pr.Width -lt 180 -or $pr.Height -lt 220) { continue }
                $isSideWidth = $pr.Width -lt ($winW * 0.52)
                if ($pName -match "Google Lens|Side Panel|Lens|Visual Search" -and $isSideWidth) {
                  $sideCand = $p; $panelRect = $pr; break
                }
                # Fallback: Chromium side panel WebView sits flush on right or left edge at <=45% width
                $atRight = ($winRect.Right - ($pr.Left + $pr.Width)) -lt 60
                $atLeft = ($pr.Left - $winRect.Left) -lt 80
                if ($isSideWidth -and ($atRight -or $atLeft) -and $pr.Height -gt ($winH * 0.55) -and $p.Current.ControlType -eq [System.Windows.Automation.ControlType]::Document) {
                  $sideCand = $p; $panelRect = $pr
                }
              } catch {}
            }
            if ($null -ne $sideCand) {
              $panelEl = $sideCand
              $tNodes = $sideCand.FindAll([System.Windows.Automation.TreeScope]::Descendants, $textCond)
              foreach ($tn in $tNodes) {
                try {
                  $txt = ([string]$tn.Current.Name).Trim()
                  if ($txt.Length -ge 2 -and $txt -notmatch "^(Close|Feedback|Send feedback|Sign in|Google Lens)$") {
                    if ($seenSet.Add($txt)) { $curLines.Add($txt) }
                  }
                } catch {}
              }
            }
          } catch {}

          $joined = ($curLines -join "`n").Trim()
          if ($joined.Length -ge 24) {
            $bestLines = @($curLines)
            if ($joined -eq $lastText) {
              if ($null -eq $quietStart) { $quietStart = [DateTime]::UtcNow }
              elseif (([DateTime]::UtcNow - $quietStart).TotalMilliseconds -ge 1100) { break }
            } else {
              $lastText = $joined
              $quietStart = $null
            }
          }
          Start-Sleep -Milliseconds 300
        }

        # Optional side-panel screenshot capture for vision backup
        $savedShot = $null
        if ($req.screenshotPath -and $null -ne $panelRect) {
          try {
            $sw2 = [Math]::Max(1, [int][Math]::Round($panelRect.Width))
            $sh2 = [Math]::Max(1, [int][Math]::Round($panelRect.Height))
            $sbmp = New-Object System.Drawing.Bitmap($sw2, $sh2)
            $sg = [System.Drawing.Graphics]::FromImage($sbmp)
            $sg.CopyFromScreen([int][Math]::Round($panelRect.Left), [int][Math]::Round($panelRect.Top), 0, 0, $sbmp.Size)
            $sg.Dispose()
            $sbmp.Save([string]$req.screenshotPath, [System.Drawing.Imaging.ImageFormat]::Png)
            $sbmp.Dispose()
            $savedShot = [string]$req.screenshotPath
          } catch {}
        }

        # Step 4: Close the Google Lens side panel (X button) so the webpage is ready for answer entry
        $closeClicked = $false
        if ($closePanel) {
          [UniversalDesktopOverlay]::Show("Closing Google Lens")
          $closeBtn = $null
          try {
            $allBtns = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
            foreach ($b in $allBtns) {
              try {
                $bn = [string]$b.Current.Name
                $br = $b.Current.BoundingRectangle
                if ([double]::IsInfinity($br.Left) -or $br.Width -lt 6 -or $br.Height -lt 6) { continue }
                if ($bn -match "Close side panel|Close Google Lens") {
                  $closeBtn = $b; break
                }
                if ($bn -eq "Close" -and $null -ne $panelRect) {
                  $inPanelX = ($br.Left -ge ($panelRect.Left - 30)) -and ($br.Left -le ($panelRect.Left + $panelRect.Width + 30))
                  $inHeaderY = ($br.Top -ge ($winRect.Top + 40)) -and ($br.Top -le ($panelRect.Top + 120))
                  if ($inPanelX -and $inHeaderY) { $closeBtn = $b; break }
                }
              } catch {}
            }
          } catch {}

          if ($null -ne $closeBtn) {
            $cr = $closeBtn.Current.BoundingRectangle
            $cx = [int][Math]::Round($cr.Left + $cr.Width / 2)
            $cy = [int][Math]::Round($cr.Top + $cr.Height / 2)
            [UniversalDesktopOverlay]::GlideTo($cx, $cy, $true)
            $cip = $null
            if ($closeBtn.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$cip)) {
              $cip.Invoke()
            } else {
              [UniversalNativeInput]::Click($cx, $cy, 0x0002, 0x0004, 1)
            }
            $closeClicked = $true
          } else {
            # Fallback: Escape dismisses the Lens overlay cleanly
            [UniversalNativeInput]::KeyChord([uint16[]]@(), [uint16]0x1B)
          }
          Start-Sleep -Milliseconds 180
        }

        [UniversalDesktopOverlay]::Show("Agate working")
        $answerText = ($bestLines -join "`n").Trim()
        if ($answerText.Length -gt 8000) { $answerText = $answerText.Substring(0, 8000) }
        $res = @{
          ok = $true
          activationMode = $activationMode
          answerText = $answerText
          lineCount = $bestLines.Count
          closeClicked = $closeClicked
          waitedMs = [int]$sw.ElapsedMilliseconds
          rect = @{ x1 = $x1; y1 = $y1; x2 = $x2; y2 = $y2 }
          screenshotPath = $savedShot
        }
      }
      "screenshot" {
        $bmp = $null
        $shotWarning = $null
        $scope = "virtual-screen"
        if ($req.app) {
          $hWnd = [UniversalNativeInput]::FindWindowByTitle([string]$req.app)
          if ($hWnd -eq [IntPtr]::Zero) { throw "No visible window matching '$($req.app)'" }
          $r = New-Object UniversalNativeInput+RECT
          [UniversalNativeInput]::GetWindowRect($hWnd, [ref]$r) | Out-Null
          $w = [Math]::Max(1, $r.Right - $r.Left)
          $h = [Math]::Max(1, $r.Bottom - $r.Top)
          $bmp = New-Object System.Drawing.Bitmap($w, $h)
          $g = [System.Drawing.Graphics]::FromImage($bmp)
          $hdc = $g.GetHdc()
          $okPw = [UniversalNativeInput]::PrintWindow($hWnd, $hdc, 2) # PW_RENDERFULLCONTENT
          $g.ReleaseHdc($hdc)
          if (-not $okPw) { $g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size) }
          $g.Dispose()
          $scope = "window:$($req.app)"
          # Chromium/Electron stop drawing while fully covered, so the picture can be an older frame.
          $shotWarning = $null
          if ([UniversalNativeInput]::GetClassNameSafe($hWnd) -match '^Chrome_WidgetWin' -and -not [UniversalNativeInput]::IsForeground($hWnd)) {
            $cx = [int](($r.Left + $r.Right) / 2); $cy = [int](($r.Top + $r.Bottom) / 2)
            if (-not [UniversalNativeInput]::PointHitsProcess($cx, $cy, [UniversalNativeInput]::PidOf($hWnd))) {
              $shotWarning = "COVERED_WEB_APP: this app is behind another window and may show an older frame; os snapshot is always current"
            }
          }
        } else {
          $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
          $bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
          $g = [System.Drawing.Graphics]::FromImage($bmp)
          $g.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bmp.Size)
          $g.Dispose()
        }
        $sz = "$($bmp.Width)x$($bmp.Height)"
        if ($req.path) {
          $bmp.Save([string]$req.path, [System.Drawing.Imaging.ImageFormat]::Png)
          $res = @{ ok = $true; path = [string]$req.path; size = $sz; scope = $scope }
          if ($shotWarning) { $res.warning = $shotWarning }
        } else {
          $ms = New-Object System.IO.MemoryStream
          $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
          $b64 = [Convert]::ToBase64String($ms.ToArray())
          $ms.Dispose()
          $res = @{ ok = $true; format = "png"; data = $b64; size = $sz; scope = $scope }
          if ($shotWarning) { $res.warning = $shotWarning }
        }
        $bmp.Dispose()
      }
      default { throw "Unknown op: $($req.op)" }
    }
    if ($null -ne $script:pendingForeground -and $req.op -ne "focus" -and $req.op -ne "launch") {
      $pf = $script:pendingForeground
      if ([DateTime]::UtcNow -gt $pf.until) { $script:pendingForeground = $null }
      elseif ([UniversalNativeInput]::RestoreForegroundIfStolen([IntPtr][long]$pf.prev, [uint32]$pf.pid)) {
        if ($res -is [hashtable]) { $res.foregroundRestored = $true }
      }
    } elseif ($req.op -eq "focus" -or $req.op -eq "launch") { $script:pendingForeground = $null }
    if (($req.op -eq "focus" -or $req.op -eq "launch") -and $res -is [hashtable] -and $res.ok -and $res.hwnd) {
      $script:lastTargetHwnd = [long][UniversalNativeInput]::RootOf([IntPtr][long]$res.hwnd)
    }
    # Retry disposition (as in agent-desktop/cua): "safe" when nothing reached the app, so an agent
    # can retry without double-clicking or double-typing.
    if ($res -is [hashtable] -and $res.ok -eq $false -and -not $res.retry -and $res.code) {
      if ([string]$res.code -in @("NOT_FOUND", "NO_TARGET_WINDOW", "STALE_REF", "NOT_ENABLED", "NOT_FOCUSABLE", "BACKGROUND_UNAVAILABLE", "WAIT_TIMEOUT", "NOT_SCROLLABLE", "WINDOW_NOT_FOUND", "FOCUS_REFUSED", "USER_ACTIVE")) { $res.retry = "safe" }
      elseif ([string]$res.code -eq "NOT_APPLIED") { $res.retry = "check-first" }
    }
    if ($sentinelOp) {
      [UniversalNativeInput]::SentinelTail(1500)
      if ($res -is [hashtable] -and [UniversalNativeInput]::SentinelRestores -gt 0) { $res.foregroundRestored = $true }
      [UniversalNativeInput]::SentinelRestores = 0
      if ($env:AGATE_SENTINEL_DEBUG -and $res -is [hashtable]) { $res.sentinel = [UniversalNativeInput]::SentinelLog }
      [UniversalNativeInput]::SentinelLog = ""
    }
    $payloadObj = @{ id = $id; ok = $true; result = $res }
    try {
      $out = [UniversalFastJson]::Serialize($payloadObj, 8)
    } catch {
      $out = $payloadObj | ConvertTo-Json -Compress -Depth 6
    }
    [Console]::Out.WriteLine($out)
    [Console]::Out.Flush()
  } catch {
    if ($sentinelOp) { [UniversalNativeInput]::SentinelTail(1500) }
    $err = @{ id = $req.id; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($err)
    [Console]::Out.Flush()
  }
  [AgateInputLease]::ReleaseAll()
}
