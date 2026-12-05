# Real-input check of the pet window's focus policy. Manual and opt-in, NOT in CI.
#
# Petting or dragging the cat must not take keyboard focus away from whatever
# the user is working in, and petting must still be seen to work. The context
# menu must open, close on a click outside and on Esc, and leave the window
# non-activatable once the user is back at work. A stray WM_CLOSE (what Alt+F4
# sends) must not take the pet down either.
#
# This script injects real mouse and keyboard input, so it is built around one
# rule: it never fights the person at the computer.
#   - It starts only after -IdleSeconds without any input, and gives up with
#     exit code 3 (nothing was clicked) after -MaxWaitSeconds.
#   - Every click first verifies that the window under the cursor is one of
#     the windows this script created itself.
#   - If the mouse moves on its own, or any outside input is seen between two
#     injected inputs, the run stops at once (exit code 1) and reports how far
#     it got.
#   - A held left button is released again on the way out, and the cursor is
#     put back only if nobody has touched it.
#
# Usage:  powershell -File scripts\verify-focus.ps1 [-IdleSeconds 30]
# Exit codes: 0 pass, 1 fail or interrupted, 3 skipped (the computer was in use).
# Evidence:  <LogDir>\focus.json (all measured values).
param(
  [int]$IdleSeconds = 30,
  [int]$MaxWaitSeconds = 400,
  [string]$LogDir = 'dist\smoke'
)

$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class FocusProbe {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern IntPtr GetTopWindow(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")] private static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("kernel32.dll")] private static extern uint GetTickCount();
  // Milliseconds since the last input of any kind, injected input included.
  public static uint IdleMilliseconds() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    GetLastInputInfo(ref info);
    return GetTickCount() - info.dwTime;
  }
  // Tick count of the last input of any kind. It stays the same as long as
  // nothing new arrives, so it tells injected input and outside input apart.
  public static uint LastInputTick() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    GetLastInputInfo(ref info);
    return info.dwTime;
  }
  public static uint Pid(IntPtr hwnd) { uint pid; GetWindowThreadProcessId(hwnd, out pid); return pid; }
  public static IntPtr[] VisibleWindowsForPid(uint wanted) {
    var found = new List<IntPtr>();
    EnumWindows((hwnd, _) => {
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      RECT r; GetWindowRect(hwnd, out r);
      if (pid == wanted && IsWindowVisible(hwnd) && r.Right - r.Left > 20 && r.Bottom - r.Top > 20) found.Add(hwnd);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
  public static int ExStyle(IntPtr hwnd) { return GetWindowLong(hwnd, -20); }
  // True when window a is above window b in the Z order.
  public static bool IsAbove(IntPtr a, IntPtr b) {
    for (IntPtr h = GetTopWindow(IntPtr.Zero); h != IntPtr.Zero; h = GetWindow(h, 2)) {
      if (h == a) return true;
      if (h == b) return false;
    }
    return false;
  }
  // What the window answers when Windows asks whether a left click may
  // activate it: 1 = MA_ACTIVATE, 3 = MA_NOACTIVATE, 4 = MA_NOACTIVATEANDEAT.
  public static int MouseActivateAnswer(IntPtr hwnd) {
    return (int)SendMessage(hwnd, 0x0021, hwnd, (IntPtr)(1 | (0x0201 << 16)));
  }
  // Pixels of a screen rectangle as ARGB ints (one per pixel; the cursor is
  // not part of the picture).
  public static int[] Capture(int x, int y, int w, int h) {
    using (var bmp = new System.Drawing.Bitmap(w, h, System.Drawing.Imaging.PixelFormat.Format32bppArgb)) {
      using (var g = System.Drawing.Graphics.FromImage(bmp)) {
        g.CopyFromScreen(x, y, 0, 0, new System.Drawing.Size(w, h), System.Drawing.CopyPixelOperation.SourceCopy);
      }
      var data = bmp.LockBits(new System.Drawing.Rectangle(0, 0, w, h), System.Drawing.Imaging.ImageLockMode.ReadOnly, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
      var pixels = new int[w * h];
      Marshal.Copy(data.Scan0, pixels, 0, pixels.Length);
      bmp.UnlockBits(data);
      return pixels;
    }
  }
  // Number of pixels whose colour differs between two captures.
  public static int CountChanged(int[] a, int[] b) {
    int n = Math.Min(a.Length, b.Length), changed = 0;
    for (int i = 0; i < n; i++) if ((a[i] & 0xFFFFFF) != (b[i] & 0xFFFFFF)) changed++;
    return changed;
  }
  public static void LeftClick() { LeftDown(); LeftUp(); }
  public static void RightClick() { mouse_event(0x0008, 0, 0, 0, UIntPtr.Zero); mouse_event(0x0010, 0, 0, 0, UIntPtr.Zero); }
  public static void LeftDown() { mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero); }
  public static void LeftUp() { mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero); }
  public static void PressEscape() { keybd_event(0x1B, 0, 0, UIntPtr.Zero); keybd_event(0x1B, 0, 2, UIntPtr.Zero); }
}
"@
[FocusProbe]::SetProcessDPIAware() | Out-Null
# Every helper is called once up front, with harmless arguments, so that a
# mistyped binding fails here: before any window is opened or input injected.
$p0 = New-Object FocusProbe+POINT
foreach ($probe in @(
  { [FocusProbe]::Pid([IntPtr]::Zero) },
  { [FocusProbe]::VisibleWindowsForPid([uint32]0) },
  { [FocusProbe]::WindowFromPoint($p0) },
  { [FocusProbe]::GetAncestor([IntPtr]::Zero, 2) },
  { [FocusProbe]::GetForegroundWindow() },
  { [FocusProbe]::IsAbove([IntPtr]::Zero, [IntPtr]::Zero) },
  { [FocusProbe]::ExStyle([IntPtr]::Zero) },
  { [FocusProbe]::IdleMilliseconds() },
  { [FocusProbe]::LastInputTick() },
  { [FocusProbe]::Capture(0, 0, 2, 2) },
  { [FocusProbe]::CountChanged((New-Object int[] 4), (New-Object int[] 4)) }
)) { [void](& $probe) }

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$env:ELECTRON_RUN_AS_NODE = $null
$env:NODE_OPTIONS = $null
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$logDirFull = Join-Path $root $LogDir
New-Item -ItemType Directory -Force -Path $logDirFull | Out-Null
$work = Join-Path ([System.IO.Path]::GetTempPath()) ('calicopet-focus-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)

$result = [ordered]@{ check = 'focus' }
$petProc = $null
$targetProc = $null
$backdropProc = $null
$cursor0 = New-Object FocusProbe+POINT
[FocusProbe]::GetCursorPos([ref]$cursor0) | Out-Null
$script:lastSet = $null
$script:ownTick = [uint32]0
$script:leftHeld = $false
$exitCode = 1

# Injected clicks update the system's "last input" time as well, so idle time
# alone cannot tell the two apart. Every injected input is followed by a note
# of the tick it produced; a different tick later means somebody else typed,
# clicked or moved the mouse in the meantime.
function Note-OwnInput {
  Start-Sleep -Milliseconds 80
  $script:ownTick = [FocusProbe]::LastInputTick()
}

function Move-To([int]$x, [int]$y) {
  if ($script:ownTick -eq 0) {
    if ([FocusProbe]::IdleMilliseconds() -lt $IdleSeconds * 1000) {
      throw 'interrupted: the computer is in use again; no input was injected'
    }
  } elseif ([FocusProbe]::LastInputTick() -ne $script:ownTick) {
    throw 'interrupted: outside keyboard or mouse input since the last injected input; stopping here'
  }
  if ($script:lastSet -ne $null) {
    $now = New-Object FocusProbe+POINT
    [FocusProbe]::GetCursorPos([ref]$now) | Out-Null
    if ([math]::Abs($now.X - $script:lastSet.X) -gt 8 -or [math]::Abs($now.Y - $script:lastSet.Y) -gt 8) {
      throw "interrupted: the mouse moved on its own (expected $($script:lastSet.X),$($script:lastSet.Y), found $($now.X),$($now.Y)); stopping here"
    }
  }
  [FocusProbe]::SetCursorPos($x, $y) | Out-Null
  $script:lastSet = New-Object FocusProbe+POINT
  $script:lastSet.X = $x
  $script:lastSet.Y = $y
  Start-Sleep -Milliseconds 120
}

function Assert-PointOwnedBy($pt, [uint32]$ownerPid, [string]$what) {
  $top = [FocusProbe]::GetAncestor([FocusProbe]::WindowFromPoint($pt), 2)
  $actual = [FocusProbe]::Pid($top)
  if ($actual -ne $ownerPid) {
    throw "refusing to click $what at $($pt.X),$($pt.Y): the window there belongs to pid $actual, expected $ownerPid"
  }
}

function Click-Target([IntPtr]$hwnd, [uint32]$ownerPid) {
  $r = New-Object FocusProbe+RECT
  if (-not [FocusProbe]::GetWindowRect($hwnd, [ref]$r)) { throw 'GetWindowRect failed for the target' }
  $pt = New-Object FocusProbe+POINT
  $pt.X = [int](($r.Left + $r.Right) / 2)
  $pt.Y = [int](($r.Top + $r.Bottom) / 2)
  Assert-PointOwnedBy $pt $ownerPid 'the target window'
  Move-To $pt.X $pt.Y
  [FocusProbe]::LeftClick()
  Note-OwnInput
}

function Get-PetRect([IntPtr]$hwnd) {
  $r = New-Object FocusProbe+RECT
  if (-not [FocusProbe]::GetWindowRect($hwnd, [ref]$r)) { throw 'GetWindowRect failed for the pet' }
  return @($r.Left, $r.Top, ($r.Right - $r.Left), ($r.Bottom - $r.Top))
}

function Get-PetPoint([IntPtr]$hwnd) {
  # Body of the default 3x sit pose: content (120,141) of the 240x216 window.
  $rect = Get-PetRect $hwnd
  $pt = New-Object FocusProbe+POINT
  $pt.X = $rect[0] + [int]($rect[2] * 120 / 240)
  $pt.Y = $rect[1] + [int]($rect[3] * 141 / 216)
  return $pt
}

function Click-Pet([IntPtr]$hwnd, [uint32]$ownerPid, [bool]$right) {
  $pt = Get-PetPoint $hwnd
  Assert-PointOwnedBy $pt $ownerPid 'the pet'
  Move-To $pt.X $pt.Y
  if ($right) { [FocusProbe]::RightClick() } else { [FocusProbe]::LeftClick() }
  Note-OwnInput
}

function Get-ForegroundName([uint32]$petPid, [uint32]$targetPid) {
  $fg = [FocusProbe]::GetForegroundWindow()
  if ($fg -eq [IntPtr]::Zero) { return 'none' }
  $ownerPid = [FocusProbe]::Pid($fg)
  if ($ownerPid -eq $targetPid) { return 'target' }
  if ($ownerPid -eq $petPid) { return 'pet' }
  return "other(pid $ownerPid)"
}

function Test-NoActivate([IntPtr]$hwnd) {
  return (([FocusProbe]::ExStyle($hwnd) -band 0x08000000) -ne 0)
}

try {
  # 0. only on a quiet desktop
  $waitStart = Get-Date
  while ([FocusProbe]::IdleMilliseconds() -lt $IdleSeconds * 1000) {
    if (((Get-Date) - $waitStart).TotalSeconds -gt $MaxWaitSeconds) {
      $result.skipped = "the computer stayed in use for $MaxWaitSeconds s; no input was injected"
      $exitCode = 3
      throw 'SKIPPED'
    }
    Start-Sleep -Milliseconds 500
  }
  $result.waitedForIdleSeconds = [int]((Get-Date) - $waitStart).TotalSeconds

  # 1. the pet, on an isolated config: parked mid-screen, at rest, no bubbles
  $userData = Join-Path $work 'userdata'
  New-Item -ItemType Directory -Force -Path $userData | Out-Null
  $config = '{"configVersion":1,"x":1400,"y":700,"mode":"rest","petName":"FocusTest","naturalEnabled":false,"randomChatter":false,"bubblesEnabled":false}'
  [System.IO.File]::WriteAllText((Join-Path $userData 'pet-config.json'), $config, $utf8)
  $env:PET_USER_DATA_DIR = $userData
  $env:PET_LOG = Join-Path $logDirFull 'focus.log'
  Remove-Item Env:PET_SMOKE_MS -ErrorAction SilentlyContinue
  Remove-Item Env:PET_TEST_PROBE -ErrorAction SilentlyContinue
  Remove-Item Env:PET_TEST_CONFIG -ErrorAction SilentlyContinue
  $petProc = Start-Process -FilePath $electron -ArgumentList (@('.') + @('--user-data-dir', $userData)) -PassThru -WorkingDirectory $root
  $pet = [IntPtr]::Zero
  for ($i = 0; $i -lt 150 -and $pet -eq [IntPtr]::Zero; $i++) {
    Start-Sleep -Milliseconds 100
    $handles = @([FocusProbe]::VisibleWindowsForPid([uint32]$petProc.Id))
    if ($handles.Count -gt 0) { $pet = $handles[0] }
  }
  if ($pet -eq [IntPtr]::Zero) { throw 'no visible pet window found' }
  # let the cat settle where it is going to sit (it drops to the ground first)
  $stable = 0
  $last = ''
  for ($i = 0; $i -lt 80 -and $stable -lt 5; $i++) {
    Start-Sleep -Milliseconds 150
    $p = Get-PetPoint $pet
    $now = "$($p.X),$($p.Y)"
    if ($now -eq $last) { $stable++ } else { $stable = 0; $last = $now }
  }
  $petPid = [uint32]$petProc.Id

  # 2. a plain window standing in for "the app the user is typing in". It is
  #    always on top and started after the pet, so it starts out above it.
  $targetDir = Join-Path $work 'target'
  New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $targetDir 'package.json'), '{"name":"focus-target","main":"main.js"}', $utf8)
  [System.IO.File]::WriteAllText((Join-Path $targetDir 'index.html'), '<!DOCTYPE html><html><head><meta charset="utf-8"><title>CalicoPet focus test</title></head><body style="margin:0;background:rgb(45,106,79);color:white;font:16px sans-serif;padding:12px">CalicoPet focus test target - safe to click</body></html>', $utf8)
  $targetMain = @"
// A plain focusable window standing in for "the app the user is typing in".
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
app.setPath('userData', path.join(__dirname, 'userdata'));
app.whenReady().then(() => {
  const win = new BrowserWindow({ x: 150, y: 150, width: 320, height: 220, show: false, alwaysOnTop: true, title: 'CalicoPet focus test' });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    fs.writeFileSync(path.join(__dirname, 'hwnd.txt'), String(win.getNativeWindowHandle().readBigUInt64LE()));
  });
});
"@
  [System.IO.File]::WriteAllText((Join-Path $targetDir 'main.js'), $targetMain.Replace("`r`n", "`n") + "`n", $utf8)
  $targetProc = Start-Process -FilePath $electron -ArgumentList $targetDir -PassThru -WorkingDirectory $targetDir
  $hwndFile = Join-Path $targetDir 'hwnd.txt'
  for ($i = 0; $i -lt 150 -and -not (Test-Path $hwndFile); $i++) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $hwndFile)) { throw 'the target window never reported its handle' }
  $target = [IntPtr][long]((Get-Content $hwndFile -Raw).Trim())
  $targetPid = [uint32]$targetProc.Id
  Start-Sleep -Milliseconds 600

  # 3. a plain, static surface right behind the cat. It is not always on
  #    top, so the pet stays above it, and it is shown without being
  #    activated above whatever the user has open: what is seen behind the
  #    cat no longer depends on the user's screen. The pixel comparison
  #    in step 4 needs that.
  $petRect = Get-PetRect $pet
  $backdropDir = Join-Path $work 'backdrop'
  New-Item -ItemType Directory -Force -Path $backdropDir | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $backdropDir 'package.json'), '{"name":"focus-backdrop","main":"main.js"}', $utf8)
  [System.IO.File]::WriteAllText((Join-Path $backdropDir 'index.html'), '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;background:rgb(32,48,64)"></body></html>', $utf8)
  $backdropMain = @"
// A static surface shown behind the cat. It can never be activated.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
app.setPath('userData', path.join(__dirname, 'userdata'));
app.whenReady().then(() => {
  const [x, y, width, height] = process.env.FOCUS_BACKDROP.split(',').map(Number);
  const win = new BrowserWindow({ x, y, width, height, show: false, frame: false, focusable: false, skipTaskbar: true, resizable: false, title: 'CalicoPet focus backdrop' });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => {
    win.showInactive();
    fs.writeFileSync(path.join(__dirname, 'hwnd.txt'), String(win.getNativeWindowHandle().readBigUInt64LE()));
  });
});
"@
  [System.IO.File]::WriteAllText((Join-Path $backdropDir 'main.js'), $backdropMain.Replace("`r`n", "`n") + "`n", $utf8)
  $env:FOCUS_BACKDROP = "$($petRect[0] - 40),$($petRect[1] - 40),$($petRect[2] + 80),$($petRect[3] + 80)"
  $backdropProc = Start-Process -FilePath $electron -ArgumentList $backdropDir -PassThru -WorkingDirectory $backdropDir
  $hwndFile = Join-Path $backdropDir 'hwnd.txt'
  for ($i = 0; $i -lt 150 -and -not (Test-Path $hwndFile); $i++) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $hwndFile)) { throw 'the backdrop window never reported its handle' }
  Start-Sleep -Milliseconds 400

  # facts that need no input
  $result.nonActivatableAtRest = Test-NoActivate $pet
  $result.mouseActivateAnswer = [FocusProbe]::MouseActivateAnswer($pet)
  $result.petAboveTargetAtStart = [FocusProbe]::IsAbove($pet, $target)
  $windowsBefore = @([FocusProbe]::VisibleWindowsForPid($petPid)).Count
  if ($windowsBefore -ne 1) { throw "expected exactly one pet window at rest, found $windowsBefore" }

  # 3. the user is working in the target window ...
  Click-Target $target $targetPid
  Start-Sleep -Milliseconds 450
  $result.foregroundBefore = Get-ForegroundName $petPid $targetPid
  $result.petAboveTargetAfterTargetClick = [FocusProbe]::IsAbove($pet, $target)
  if ($result.foregroundBefore -ne 'target') {
    throw "could not bring the target window to the foreground (it is $($result.foregroundBefore))"
  }

  # 4. ... and pets the cat. Where does keyboard focus end up, and did the cat
  #    react at all? The window is captured before and after the click and
  #    compared with how far the picture drifts on its own while the cat just
  #    sits and breathes. Against a plain background, at the default 3x scale,
  #    two sit frames or a sit and a blink frame never differ by more than 1449
  #    pixels, while the first two pat frames differ from every sit frame by
  #    at least 3312. The corner of the pet window is transparent padding, so
  #    it shows the backdrop if that is really what sits behind the cat.
  $rect = $petRect
  $still0 = [FocusProbe]::Capture($rect[0], $rect[1], $rect[2], $rect[3])
  $c0 = $still0[0]
  $corner = @(($c0 -band 0xFF), (($c0 -shr 8) -band 0xFF), (($c0 -shr 16) -band 0xFF))
  $result.cornerRgb = $corner
  $result.backdropBehindCat = ([math]::Abs($corner[0] - 32) -le 24 -and [math]::Abs($corner[1] - 48) -le 24 -and [math]::Abs($corner[2] - 64) -le 24)
  Start-Sleep -Milliseconds 450
  $still1 = [FocusProbe]::Capture($rect[0], $rect[1], $rect[2], $rect[3])
  $result.idleDriftPx = [FocusProbe]::CountChanged($still0, $still1)
  Click-Pet $pet $petPid $false
  # the single tap waits DOUBLE_TAP_MS (280 ms) so that a double click can
  # still be told apart; the pat then shows its first two frames until 905 ms
  $pat = 0
  foreach ($delay in @(370, 300)) {
    Start-Sleep -Milliseconds $delay
    $shot = [FocusProbe]::Capture($rect[0], $rect[1], $rect[2], $rect[3])
    $pat = [math]::Max($pat, [FocusProbe]::CountChanged($still1, $shot))
  }
  $result.patChangePx = $pat
  $result.foregroundAfterPetClick = Get-ForegroundName $petPid $targetPid
  $result.petAboveTargetAfterPetClick = [FocusProbe]::IsAbove($pet, $target)

  # 5. a real drag: button down on the body, held past the long-press
  #    threshold, moved in steps, released. Proves that left-button input
  #    does reach a window that cannot be activated.
  $r0 = New-Object FocusProbe+RECT
  [FocusProbe]::GetWindowRect($pet, [ref]$r0) | Out-Null
  $start = Get-PetPoint $pet
  Assert-PointOwnedBy $start $petPid 'the pet (drag)'
  Move-To $start.X $start.Y
  [FocusProbe]::LeftDown()
  $script:leftHeld = $true
  Start-Sleep -Milliseconds 300
  $step = 30
  if ($r0.Left -lt 400) { $step = -30 }
  $x = $start.X
  for ($i = 0; $i -lt 6; $i++) { $x += $step; Move-To $x $start.Y }
  Start-Sleep -Milliseconds 250
  [FocusProbe]::LeftUp()
  $script:leftHeld = $false
  Note-OwnInput
  Start-Sleep -Milliseconds 1200
  $r1 = New-Object FocusProbe+RECT
  [FocusProbe]::GetWindowRect($pet, [ref]$r1) | Out-Null
  $result.dragMovedWindowPx = [math]::Abs($r1.Left - $r0.Left) + [math]::Abs($r1.Top - $r0.Top)
  $result.foregroundAfterDrag = Get-ForegroundName $petPid $targetPid

  # 6. back to work, then the context menu: open it on the cat and dismiss it
  #    by clicking the target window, as a user would to get back to work
  Click-Target $target $targetPid
  Start-Sleep -Milliseconds 350
  Click-Pet $pet $petPid $true
  Start-Sleep -Milliseconds 900
  $result.menuWindowsWhileOpen = (@([FocusProbe]::VisibleWindowsForPid($petPid)).Count - $windowsBefore)
  $result.foregroundWhileMenuOpen = Get-ForegroundName $petPid $targetPid
  Click-Target $target $targetPid
  Start-Sleep -Milliseconds 700
  $result.menuWindowsAfterOutsideClick = (@([FocusProbe]::VisibleWindowsForPid($petPid)).Count - $windowsBefore)
  $result.foregroundAfterOutsideClick = Get-ForegroundName $petPid $targetPid
  $result.nonActivatableAfterMenu = Test-NoActivate $pet

  # 7. the same menu must also close from the keyboard. Esc goes to whatever
  #    window is in the foreground, so this step is skipped (and reported as
  #    such) the moment there was any outside input since the last click.
  $result.escapeDismissal = 'skipped'
  if ([FocusProbe]::LastInputTick() -eq $script:ownTick) {
    Click-Pet $pet $petPid $true
    Start-Sleep -Milliseconds 900
    $result.menuWindowsSecondOpen = (@([FocusProbe]::VisibleWindowsForPid($petPid)).Count - $windowsBefore)
    if ([FocusProbe]::LastInputTick() -ne $script:ownTick) {
      $result.escapeDismissal = 'skipped: outside input arrived while the menu was open'
    } else {
      [FocusProbe]::PressEscape()
      Note-OwnInput
      Start-Sleep -Milliseconds 900
      $result.menuWindowsAfterEscape = (@([FocusProbe]::VisibleWindowsForPid($petPid)).Count - $windowsBefore)
      # Closing the menu from the keyboard leaves the cat window in the
      # foreground, exactly as before the window became non-activatable:
      # keystrokes go nowhere until the user clicks back into their work. They
      # must not be handed to whichever window happens to be next in Z order.
      $result.foregroundAfterEscape = Get-ForegroundName $petPid $targetPid
      # Going back to work is what makes the window non-activatable again.
      Click-Target $target $targetPid
      Start-Sleep -Milliseconds 450
      $result.foregroundAfterReturningToWork = Get-ForegroundName $petPid $targetPid
      $result.nonActivatableAfterReturningToWork = Test-NoActivate $pet
      $result.escapeDismissal = 'tested'
    }
  }

  # 8. what Alt+F4 sends: WM_CLOSE must not take the pet down
  [FocusProbe]::PostMessage($pet, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 800
  $result.petAliveAfterCloseMessage = (-not $petProc.HasExited) -and (@([FocusProbe]::VisibleWindowsForPid($petPid)).Count -gt 0)

  # verdict
  $script:failed = @()
  function Expect([string]$name, [bool]$condition) { if (-not $condition) { $script:failed += $name } }
  Expect 'nonActivatableAtRest' $result.nonActivatableAtRest
  Expect 'staticBackdropBehindCat' $result.backdropBehindCat
  Expect 'patIsSeen' (($result.patChangePx -ge 2000) -and ($result.patChangePx -ge 2 * $result.idleDriftPx))
  Expect 'petClickKeepsFocus' ($result.foregroundAfterPetClick -eq 'target')
  # the target is always on top and was started after the pet, so it starts
  # out above it; pressing the cat must bring the cat in front, as pressing
  # any window does, without activating it
  Expect 'petPressBringsCatToFront' ($result.petAboveTargetAfterPetClick -eq $true)
  Expect 'dragMovesWindow' ($result.dragMovedWindowPx -ge 120)
  Expect 'dragKeepsFocus' ($result.foregroundAfterDrag -eq 'target')
  Expect 'menuOpens' ($result.menuWindowsWhileOpen -eq 1)
  Expect 'menuClosesOnOutsideClick' ($result.menuWindowsAfterOutsideClick -eq 0)
  Expect 'focusReturnsOnOutsideClick' ($result.foregroundAfterOutsideClick -eq 'target')
  Expect 'nonActivatableAfterMenu' $result.nonActivatableAfterMenu
  if ($result.escapeDismissal -eq 'tested') {
    Expect 'menuClosesOnEscape' ($result.menuWindowsAfterEscape -eq 0)
    Expect 'menuCloseKeepsForegroundOffOtherWindows' ($result.foregroundAfterEscape -eq 'pet')
    Expect 'backToWorkReturnsFocus' ($result.foregroundAfterReturningToWork -eq 'target')
    Expect 'nonActivatableAfterReturningToWork' $result.nonActivatableAfterReturningToWork
  }
  Expect 'petSurvivesClose' $result.petAliveAfterCloseMessage
  $result.failedChecks = @($script:failed)
  $result.ok = ($script:failed.Count -eq 0)
  if ($script:failed.Count -eq 0) { $exitCode = 0 }
}
catch {
  if ($_.Exception.Message -eq 'SKIPPED') { $result.ok = $false } else {
    $result.ok = $false
    $result.error = $_.Exception.Message
  }
}
finally {
  if ($script:leftHeld) { [FocusProbe]::LeftUp() }
  if ($script:lastSet -ne $null) {
    $now = New-Object FocusProbe+POINT
    [FocusProbe]::GetCursorPos([ref]$now) | Out-Null
    $touched = ([math]::Abs($now.X - $script:lastSet.X) -gt 8 -or [math]::Abs($now.Y - $script:lastSet.Y) -gt 8)
    if (-not $touched) { [FocusProbe]::SetCursorPos($cursor0.X, $cursor0.Y) | Out-Null }
  }
  foreach ($p in @($petProc, $targetProc, $backdropProc)) {
    if ($p -ne $null -and -not $p.HasExited) { try { $p.Kill() } catch { } }
  }
  Remove-Item Env:PET_USER_DATA_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:PET_LOG -ErrorAction SilentlyContinue
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}

$json = $result | ConvertTo-Json -Compress -Depth 4
[System.IO.File]::WriteAllText((Join-Path $logDirFull 'focus.json'), $json, $utf8)
if ($exitCode -eq 3) {
  Write-Host "SKIP  focus            $($result.skipped)"
} elseif ($exitCode -eq 0) {
  $esc = if ($result.escapeDismissal -eq 'tested') { 'menuClosesOnEscape=True' } else { 'menuClosesOnEscape=skipped' }
  Write-Host "PASS  focus            rest=NoActivate patSeen=$($result.patChangePx)px(drift $($result.idleDriftPx)px) clickKeepsFocus=True pressBringsCatToFront=True dragMoved=$($result.dragMovedWindowPx)px dragKeepsFocus=True menuClosesOnOutsideClick=True $esc nonActivatableAfterMenu=True survivesClose=True"
} else {
  Write-Host "FAIL  focus            $json"
}
exit $exitCode
