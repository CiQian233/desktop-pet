# Full-screen detector for CalicoPet's "hide while a full-screen app is on the
# pet's display" switch.
#
# One hidden, long-lived process. The main process writes a request line to
# stdin ("q <pet window handle> <app pid>") roughly every two seconds and this
# script answers with exactly one JSON line on stdout. It never polls on its
# own: when the main process stops asking (switch off, pet hidden, screen
# locked) nothing runs, and when stdin closes -- the main process is gone, even
# if it crashed -- the loop ends and the process exits. A watchdog ends it too
# if questions stop arriving for a quarter of an hour.
#
# The measurements are plain Win32 calls; deciding what they mean is
# src/main/fullscreen-policy.ts, which is unit-tested without this script.
#
# Launched by src/main/fullscreen-watch.ts with:
#   powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <this file>
#
# The C# below is kept to what Windows PowerShell 5.1's built-in compiler
# accepts (C# 5): no string interpolation, no expression-bodied members.
#
# NOTE: ASCII-only on purpose (Windows PowerShell 5.1 reads .ps1 as ANSI).

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class CalicoFullscreenProbe {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int awareness);
  [DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int state);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int size);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);

  const uint MonitorDefaultToNearest = 2;
  const int GwlExStyle = -20;
  const long WsExTransparent = 0x00000020L;
  const long WsExNoActivate = 0x08000000L;
  const int RectTolerance = 2;

  static string Json(string value) {
    StringBuilder sb = new StringBuilder();
    sb.Append((char)34);
    for (int i = 0; i < value.Length; i++) {
      char c = value[i];
      if (c == (char)34 || c == (char)92) { sb.Append((char)92); sb.Append(c); }
      else if (c < 32 || c > 126) sb.Append("\\u" + ((int)c).ToString("x4"));
      else sb.Append(c);
    }
    sb.Append((char)34);
    return sb.ToString();
  }

  static string Bool(bool value) { return value ? "true" : "false"; }

  static bool IsNamed(string path, string name) {
    return path.EndsWith("\\" + name, StringComparison.OrdinalIgnoreCase);
  }

  // The desktop, the taskbar and the shell surfaces (Start, search, the
  // Alt-Tab switcher, the text-input panel, the lock screen) are the size of
  // the display but are not what this probe is looking for.
  static bool IsShell(IntPtr hwnd, uint pid, ref string image, ref bool known) {
    StringBuilder cls = new StringBuilder(256);
    GetClassName(hwnd, cls, cls.Capacity);
    string name = cls.ToString();
    if (name == "Progman" || name == "WorkerW" || name == "Shell_TrayWnd" || name == "Shell_SecondaryTrayWnd") return true;
    string windows = System.IO.Path.GetFullPath(System.IO.Path.Combine(Environment.SystemDirectory, "..")).TrimEnd('\\');
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return false;
    try {
      StringBuilder sb = new StringBuilder(1024);
      int size = sb.Capacity;
      if (!QueryFullProcessImageName(process, 0, sb, ref size)) return false;
      image = sb.ToString(0, size);
      known = true;
      if (image.StartsWith(windows + "\\SystemApps\\", StringComparison.OrdinalIgnoreCase)) return true;
      if (image.StartsWith(windows + "\\ImmersiveControlPanel\\", StringComparison.OrdinalIgnoreCase)) return true;
      if (image.IndexOf("\\WindowsApps\\MicrosoftWindows.Client.", StringComparison.OrdinalIgnoreCase) >= 0) return true;
      return String.Equals(image, windows + "\\explorer.exe", StringComparison.OrdinalIgnoreCase)
        || IsNamed(image, "SearchHost.exe")
        || IsNamed(image, "TextInputHost.exe")
        || IsNamed(image, "WidgetService.exe")
        || IsNamed(image, "ShellInfrastructureHost.exe")
        || IsNamed(image, "LockAppHost.exe");
    } finally { CloseHandle(process); }
  }

  // Use true physical monitor/window rectangles on high-DPI and mixed-DPI setups.
  public static void EnableDpiAwareness() {
    try {
      if (SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return;
    } catch { }
    try {
      SetProcessDpiAwareness(2);
    } catch { }
  }

  // Ends this process if main stops asking for a long time (main itself is
  // wedged). Managed code only: a timer callback cannot run PowerShell.
  static System.Threading.Timer idle;
  public static void ArmWatchdog(int ms) {
    if (idle != null) idle.Dispose();
    idle = new System.Threading.Timer(delegate { Environment.Exit(0); }, null, ms, System.Threading.Timeout.Infinite);
  }

  public static string Query(long petHwnd, int appPid) {
    IntPtr fg = GetForegroundWindow();
    bool foreground = fg != IntPtr.Zero;
    bool shell = false, own = false, minimized = false, visible = false, noActivate = false, clickThrough = false;
    bool sameMonitor = false, coversMonitor = false, known = false;
    int left = 0, top = 0, width = 0, height = 0, state = 0;
    uint pid = 0;
    string image = "";
    if (foreground) {
      GetWindowThreadProcessId(fg, out pid);
      own = pid == (uint)appPid;
      visible = IsWindowVisible(fg);
      minimized = IsIconic(fg);
      long extended = (long)GetWindowLong(fg, GwlExStyle) & 0xffffffffL;
      noActivate = (extended & WsExNoActivate) != 0;
      clickThrough = (extended & WsExTransparent) != 0;
      RECT r;
      GetWindowRect(fg, out r);
      left = r.Left; top = r.Top; width = r.Right - r.Left; height = r.Bottom - r.Top;
      if (!own) shell = IsShell(fg, pid, ref image, ref known);
      if (!shell && !own) {
        IntPtr petMonitor = MonitorFromWindow(new IntPtr(petHwnd), MonitorDefaultToNearest);
        IntPtr fgMonitor = MonitorFromWindow(fg, MonitorDefaultToNearest);
        sameMonitor = petMonitor != IntPtr.Zero && petMonitor == fgMonitor;
        if (sameMonitor) {
          MONITORINFO mi = new MONITORINFO();
          mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
          if (GetMonitorInfo(fgMonitor, ref mi)) {
            coversMonitor = Math.Abs(r.Left - mi.rcMonitor.Left) <= RectTolerance && Math.Abs(r.Top - mi.rcMonitor.Top) <= RectTolerance
              && Math.Abs(r.Right - mi.rcMonitor.Right) <= RectTolerance && Math.Abs(r.Bottom - mi.rcMonitor.Bottom) <= RectTolerance;
          }
        }
      }
    }
    SHQueryUserNotificationState(out state);
    StringBuilder sb = new StringBuilder();
    sb.Append("{\"ok\":true,\"foreground\":").Append(Bool(foreground))
      .Append(",\"own\":").Append(Bool(own)).Append(",\"shell\":").Append(Bool(shell))
      .Append(",\"visible\":").Append(Bool(visible)).Append(",\"minimized\":").Append(Bool(minimized))
      .Append(",\"noActivate\":").Append(Bool(noActivate)).Append(",\"clickThrough\":").Append(Bool(clickThrough))
      .Append(",\"sameMonitor\":").Append(Bool(sameMonitor)).Append(",\"coversMonitor\":").Append(Bool(coversMonitor))
      .Append(",\"state\":").Append(state).Append(",\"pid\":").Append(pid)
      .Append(",\"imageKnown\":").Append(Bool(known)).Append(",\"image\":").Append(Json(image))
      .Append(",\"left\":").Append(left).Append(",\"top\":").Append(top)
      .Append(",\"width\":").Append(width).Append(",\"height\":").Append(height).Append("}");
    return sb.ToString();
  }
}
"@

try {
  [CalicoFullscreenProbe]::EnableDpiAwareness()
  # armed before every blocking read: no question for a quarter of an hour ends the process
  [CalicoFullscreenProbe]::ArmWatchdog(900000)
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    $out = $null
    try {
      $parts = $line.Trim() -split '\s+'
      if ($parts.Length -ge 3 -and $parts[0] -eq 'q') {
        $out = [CalicoFullscreenProbe]::Query([long]$parts[1], [int]$parts[2])
      }
    } catch { $out = $null }
    if ($null -eq $out) { $out = '{"ok":false}' }
    [Console]::Out.WriteLine($out)
    [Console]::Out.Flush()
    [CalicoFullscreenProbe]::ArmWatchdog(900000)
  }
} catch {
  # stdin gone or broken: nothing left to answer for
} finally {
  exit 0
}
