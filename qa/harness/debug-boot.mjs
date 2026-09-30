import { spawn } from 'node:child_process';
import path from 'node:path';
import * as L from './lib.mjs';

const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const page = await ctx.newPage();
  page.on('console', (m) => {
    const t = m.text();
    if (t.includes('[ps')) console.log('[console]', t.slice(0, 160));
  });
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForTimeout(2000);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  const boot = await ctrl.evaluate(async () =>
    (await chrome.storage.local.get(['ps.dbg.boot', 'ps.dbg.regport', 'ps.dbg.onconnect'])),
  );
  console.log('BOOT-TRACE:', JSON.stringify(boot));
  await ctrl.evaluate(async () => {
    const t = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    await chrome.tabs.sendMessage(t[0].id, { type: 'ui.show' });
  });
  await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await page.locator('.ps-input').fill('一句话介绍量子计算');
  await page.getByTestId('btn-send').click();
  await page.waitForTimeout(12000);
  const trace2 = await ctrl.evaluate(async () =>
    (await chrome.storage.local.get(['ps.dbg.boot', 'ps.dbg.regport', 'ps.dbg.onconnect'])),
  );
  console.log('TRACE-AFTER-SEND:', JSON.stringify(trace2));
  const bubble = await page
    .locator('.msg.ai .bubble')
    .last()
    .evaluate((el) => el.textContent?.slice(0, 80) ?? '')
    .catch(() => '');
  console.log('BUBBLE:', JSON.stringify(bubble));
  await ctx.close();
} catch (e) {
  console.error('ERR', e);
  try { await ctx.close(); } catch {}
}
server.kill();
