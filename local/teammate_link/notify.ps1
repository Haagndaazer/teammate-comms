$StartPid = [int]$env:TC_NOTIFY_PID
$Title = [string]$env:TC_NOTIFY_TITLE
$Text = [string]$env:TC_NOTIFY_TEXT
$Seconds = 300

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TcWin {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hwnd);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public static IntPtr PseudoOf(uint wanted) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate (IntPtr hwnd, IntPtr l) {
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      if (pid != wanted) return true;
      StringBuilder name = new StringBuilder(64);
      GetClassName(hwnd, name, 64);
      if (name.ToString() == "PseudoConsoleWindow") { found = hwnd; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static bool Raise(IntPtr hwnd) {
    if (!IsWindow(hwnd)) return false;
    if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
    uint other; uint fg = GetWindowThreadProcessId(GetForegroundWindow(), out other);
    uint me = GetCurrentThreadId();
    AttachThreadInput(me, fg, true);
    BringWindowToTop(hwnd);
    bool ok = SetForegroundWindow(hwnd);
    AttachThreadInput(me, fg, false);
    return ok;
  }
}
"@

$target = [IntPtr]::Zero
$walk = $StartPid
for ($i = 0; $i -lt 16 -and $walk; $i++) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$walk" -ErrorAction SilentlyContinue
  if (-not $p) { break }
  $pseudo = [TcWin]::PseudoOf([uint32]$walk)
  if ($pseudo -ne [IntPtr]::Zero) { $target = [TcWin]::GetAncestor($pseudo, 3); break }
  if ($p.Name -eq "Code.exe") {
    $main = (Get-Process -Id $walk -ErrorAction SilentlyContinue).MainWindowHandle
    if ($main -and $main -ne 0) { $target = $main; break }
  }
  $walk = $p.ParentProcessId
}

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Information
$icon.Text = "Teammate Comms"
$icon.Visible = $true
$script:over = $false
$done = { if (-not $script:over) { $script:over = $true; $icon.Visible = $false; $icon.Dispose(); [System.Windows.Forms.Application]::Exit() } }
$icon.add_BalloonTipClicked({ if ($target -ne [IntPtr]::Zero) { [void][TcWin]::Raise($target) }; & $done })
$icon.add_BalloonTipClosed({ & $done })
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = $Seconds * 1000
$timer.add_Tick({ & $done })
$timer.Start()
$icon.ShowBalloonTip(10000, $Title, $Text, [System.Windows.Forms.ToolTipIcon]::Info)
[System.Windows.Forms.Application]::Run()
