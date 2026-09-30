# Click the "Allow" button of the extension permission bubble.
# SAFETY: only touches the QA Edge instance launched with our dedicated
# user-data-dir (matched by process command line), never the user's browser.
param([int]$TimeoutSec = 10)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

# allow / que-ding built from char codes to keep this file pure ASCII (no BOM needed)
$btnAllow = -join @([char]0x5141, [char]0x8BB8)
$btnOk = -join @([char]0x786E, [char]0x5B9A)

$profileMark = 'edge-profile'
$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
  $qaPids = Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'" |
    Where-Object { $_.CommandLine -like "*$profileMark*" } |
    ForEach-Object { $_.ProcessId }
  foreach ($procId in $qaPids) {
    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($null -eq $p -or $p.MainWindowHandle -eq 0) { continue }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
    if ($null -eq $root) { continue }
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    $btns = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    foreach ($b in $btns) {
      $name = $b.Current.Name
      if ($name -eq $btnAllow -or $name -eq 'Allow' -or $name -eq 'OK' -or $name -eq $btnOk) {
        Write-Output "INVOKING: $name"
        $invoke = $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $invoke.Invoke()
        exit 0
      }
    }
  }
  Start-Sleep -Milliseconds 400
}
Write-Output "NO-BUTTON"
exit 1
