import * as L from './lib.mjs';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const page = await L.openExtPage(ctx, extId, 'options.html');
  await page.getByText('书童 PageSquire · 设置').waitFor({ timeout: 5000 });
  await page.locator('[data-testid=llm-base-url]').fill('https://open.bigmodel.cn/api/paas/v4');
  await page.locator('[data-testid=btn-save]').click();
  await page.waitForTimeout(1500);
  // 枚举我方窗口（标题含 书童/设置）的按钮
  const ps = `Add-Type -AssemblyName UIAutomationClient;Add-Type -AssemblyName UIAutomationTypes;$procs=Get-Process -Name msedge -ErrorAction SilentlyContinue | Where-Object {$_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match '书童|设置'};foreach($p in $procs){Write-Output ('WIN: '+$p.MainWindowTitle);$root=[System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle);$cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button);$btns=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$cond);Write-Output ('count='+$btns.Count);foreach($b in $btns){Write-Output ('BTN: ['+$b.Current.Name+']')}}`;
  await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 20000 }, (err, stdout) => {
      console.log(err ? 'PS-ERR ' + err.message : stdout);
      resolve();
    });
  });
  await ctx.close();
} catch (e) {
  console.error('ERR', e);
  try { await ctx.close(); } catch {}
  process.exit(1);
}
