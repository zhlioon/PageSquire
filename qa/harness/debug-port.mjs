import * as L from './lib.mjs';
import { spawn } from 'node:child_process';
import path from 'node:path';

const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  // 清空 dbg
  await ctrl.evaluate(async () => {
    await chrome.storage.local.remove('ps.dbg');
  });

  const sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  console.log('sw found:', !!sw);
  if (sw) {
    const state = await sw.evaluate(() => ({
      hasOnConnect: chrome.runtime.onConnect.hasListeners(),
      hasOnMessage: chrome.runtime.onMessage.hasListeners(),
    }));
    console.log('SW state:', JSON.stringify(state));
    // patch console
    await sw.evaluate(() => {
      const orig = console.log;
      console.log = (...a) => {
        orig(...a);
        try {
          const line = a.map((x) => String(x)).join(' ');
          chrome.storage.local.get('ps.dbg').then((v) => {
            const arr = v['ps.dbg'] ?? [];
            arr.push(line.slice(0, 300));
            chrome.storage.local.set({ 'ps.dbg': arr.slice(-50) });
          });
        } catch { /* */ }
      };
    });
  }

  // 实验1：从扩展页 connect
  const r1 = await ctrl.evaluate(
    () =>
      new Promise<string>((resolve) => {
        try {
          const p = chrome.runtime.connect({ name: 'ps-chat' });
          p.onMessage.addListener((m) => resolve('ext-page got: ' + JSON.stringify(m).slice(0, 120)));
          p.onDisconnect.addListener(() => resolve('ext-page disconnected: ' + chrome.runtime.lastError?.message));
          p.postMessage({ type: 'chat.start', session: { messages: [] } });
          setTimeout(() => resolve('ext-page timeout(8s)'), 8000);
        } catch (e) {
          resolve('ext-page throw: ' + String(e));
        }
      }),
  );
  console.log('EXP1:', r1);

  const dbg = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.dbg'))['ps.dbg'] ?? []);
  console.log('DBG after exp1:', JSON.stringify(dbg));

  // 实验2：真实 UI 路径（content script isolated world 里的 connect）
  const page = await ctx.newPage();
  page.on('console', (m) => {
    const t = m.text();
    if (t.includes('[ps')) console.log('[console]', t.slice(0, 200));
  });
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForTimeout(2000);
  await ctrl.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    await chrome.tabs.sendMessage(tabs[0].id, { type: 'ui.show' });
  });
  await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await ctrl.evaluate(async () => {
    await chrome.storage.local.remove(['ps.sessions', 'ps.activeSessionId']);
    await chrome.storage.local.set({ 'ps.dbg': [] });
  });
  await page.locator('.ps-input').fill('用一句话介绍量子计算');
  await page.getByTestId('btn-send').click();
  await page.waitForTimeout(9000);
  const bubble = await page
    .locator('.msg.ai .bubble')
    .last()
    .evaluate((el) => el.textContent?.slice(0, 100) ?? '')
    .catch(() => '');

  const dbg2 = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.dbg'))['ps.dbg'] ?? []);
  console.log('EXP2 bubble:', bubble);
  console.log('DBG after exp2:', JSON.stringify(dbg2));

  await ctx.close();
} catch (e) {
  console.error('ERR', e);
  try { await ctx.close(); } catch {}
}
server.kill();
