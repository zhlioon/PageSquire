import * as L from './lib.mjs';
import { execFile } from 'node:child_process';
import path from 'node:path';

function screenShot(name) {
  const out = path.join(L.SHOTS, name);
  const ps = `Add-Type -AssemblyName System.Drawing;Add-Type -AssemblyName System.Windows.Forms;$b=[System.Windows.Forms.SystemInformation]::VirtualScreen;$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height;$g=[System.Drawing.Graphics]::FromImage($bmp);$g.CopyFromScreen($b.X,$b.Y,0,0,$bmp.Size);$bmp.Save('${out.replace(/\\/g, '\\\\')}');$g.Dispose();$bmp.Dispose()`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 10000 }, (err) => {
      if (err) console.error('screenshot err', err.message);
      resolve();
    });
  });
}

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const page = await L.openExtPage(ctx, extId, 'options.html');
  page.on('console', (m) => console.log('[page]', m.type(), m.text().slice(0, 200)));
  await page.getByText('书童 PageSquire · 设置').waitFor({ timeout: 5000 });
  await page.locator('[data-testid=llm-base-url]').fill('https://open.bigmodel.cn/api/paas/v4');
  await page.locator('[data-testid=llm-api-key]').fill(L.readLlmApiKey());
  await page.locator('[data-testid=btn-save]').click();
  await page.waitForTimeout(1500);
  // UIA 点击气泡"允许"
  await new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, 'grant-bubble.ps1')],
      { timeout: 15000 },
      (err, stdout) => {
        console.log('GRANT:', stdout.trim() || (err ? err.message : 'no output'));
        resolve();
      },
    );
  });
  await page.waitForTimeout(2500);
  const status = await page.evaluate(() => {
    const s = document.querySelector('.actions .status');
    const btn = document.querySelector('[data-testid=btn-save]');
    return { status: s ? s.textContent : null, btn: btn ? btn.textContent : null };
  });
  console.log('STATUS', JSON.stringify(status));
  // 再等 2 秒看权限结果
  await page.waitForTimeout(2000);
  const perm = await page.evaluate(() =>
    chrome.permissions.contains({ origins: ['https://open.bigmodel.cn/*'] }),
  );
  console.log('PERM', perm);
  const stored = await page.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings']?.llmBaseUrl);
  console.log('STORED baseUrl', stored);
  await ctx.close();
} catch (e) {
  console.error('ERR', e);
  try { await ctx.close(); } catch {}
  process.exit(1);
}
