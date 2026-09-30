import * as L from './lib.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const page = await L.openExtPage(ctx, extId, 'options.html');
  await page.getByText('书童 PageSquire · 设置').waitFor({ timeout: 5000 });
  await page.locator('[data-testid=llm-base-url]').fill('https://open.bigmodel.cn/api/paas/v4');
  await page.locator('[data-testid=btn-save]').click();
  await page.waitForTimeout(1500);
  const outFile = path.join(L.SHOTS, 'uia-dump.txt').replace(/\\/g, '\\\\');
  const ps = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$out = @()
$procs = Get-Process -Name msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match '设置|PageSquire' }
foreach ($p in $procs) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $out += 'TOTAL=' + $all.Count
  $i = 0
  foreach ($el in $all) {
    $i++
    try {
      $name = $el.Current.Name
      $type = $el.Current.ControlType.ProgrammaticName
      $cid = $el.Current.AutomationId
      $rect = $el.Current.BoundingRectangle
      if ($name -or $cid) {
        $out += ("#$i type=$type cid=$cid name=[$name] rect=$([int]$rect.X),$([int]$rect.Y),$([int]$rect.Width),$([int]$rect.Height)")
      }
    } catch {}
  }
}
$out | Out-File -FilePath '${outFile}' -Encoding utf8
`;
  await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 30000 }, () => resolve());
  });
  const dump = fs.readFileSync(path.join(L.SHOTS, 'uia-dump.txt'), 'utf8');
  // 只打印包含关键词的行 + 总数
  const lines = dump.split(/\r?\n/);
  console.log(lines[0]);
  for (const ln of lines) {
    if (/允许|拒|Allow|Deny|气泡|书童|访问|数据|bigmodel/.test(ln)) console.log(ln);
  }
  await ctx.close();
} catch (e) {
  console.error('ERR', e);
  try { await ctx.close(); } catch {}
  process.exit(1);
}
