# PrintWindow capture of the QA Edge main window only (matched by "edge-profile" in command line).
# Never captures the user's desktop or other windows.
param([string]$OutPath)
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Win32PS {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
$qaPids = Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'" | Where-Object { $_.CommandLine -like '*edge-profile*' } | ForEach-Object { $_.ProcessId }
foreach ($procId in $qaPids) {
  $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if ($null -eq $p -or $p.MainWindowHandle -eq 0) { continue }
  $h = $p.MainWindowHandle
  $r = New-Object Win32PS+RECT
  [Win32PS]::GetWindowRect($h, [ref]$r) | Out-Null
  $w = $r.Right - $r.Left
  $ht = $r.Bottom - $r.Top
  if ($w -le 0 -or $ht -le 0) { continue }
  $bmp = New-Object System.Drawing.Bitmap $w, $ht
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  [Win32PS]::PrintWindow($h, $hdc, 2) | Out-Null
  $g.ReleaseHdc($hdc)
  $bmp.Save($OutPath)
  Write-Output done
  exit 0
}
Write-Output NO-WINDOW
exit 1
