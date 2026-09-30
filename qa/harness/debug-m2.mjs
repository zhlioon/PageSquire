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
      if (t.includes('[ps')) console.log('[console]', t.slice(0, 200));
    });
    await page.goto('http://127.0.0.1:8787/a.html');
    await page.waitForTimeout(2000);

  // SW 劫持 console 落 storage
  const sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  await sw.evaluate(() => {
    const orig = { error: console.error, warn: console.warn, log: console.log };
    for (const k of Object.keys(orig)) {
      console[k] = (...a) => {
        orig[k](...a);
        try {
          const line = a.map((x) => (x instanceof Error ? `${x.name}:${x.message}\n${x.stack}` : String(x))).join(' ');
          chrome.storage.local.get('ps.dbg').then((v) => {
            const arr = v['ps.dbg'] ?? [];
            arr.push(`[${new Date().toISOString()}] ${line.slice(0, 500)}`);
            chrome.storage.local.set({ 'ps.dbg': arr.slice(-50) });
          });
        } catch { /* ignore */ }
      };
    }
    chrome.runtime.onUnhandledRejection?.addListener?.((e) => {
      console.error('UNHANDLED', e);
    });
  });

  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  // 清空旧会话，从干净状态开始（必须在扩展页上下文操作 chrome.storage）
  await ctrl.evaluate(async () => {
    await chrome.storage.local.remove(['ps.sessions', 'ps.activeSessionId', 'ps.dbg']);
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    await chrome.tabs.sendMessage(tabs[0].id, { type: 'ui.show' });
  });
  await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });

  await page.locator('.ps-input').fill('这篇文章的原型机代号是什么？');
  await page.getByTestId('btn-send').click();

  // 轮询：SW 存活 + 气泡内容
  for (let i = 0; i < 30; i++) {
    const alive = await (async () => {
      try {
        const w = ctx.serviceWorkers().find((x) => x.url().includes('background.js'));
        if (!w) return 'gone-from-list';
        await w.evaluate(() => 1);
        return 'alive';
      } catch {
        return 'dead';
      }
    })();
    const bubble = await page
      .locator('.msg.ai .bubble')
      .last()
      .evaluate((el) => el.textContent?.slice(0, 80) ?? '')
      .catch(() => '');
    const cursor = await page.locator('.cursor').count().catch(() => -1);
    console.log(`t=${i * 2}s sw=${alive} cursor=${cursor} bubble=[${bubble}]`);
    if (bubble && cursor === 0) break;
    await page.waitForTimeout(2000);
  }

  const dbg = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.dbg'))['ps.dbg'] ?? []);
  console.log('SW-LOG:', JSON.stringify(dbg, null, 1).slice(0, 2500));
  const sessions = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.sessions'))['ps.sessions']);
  console.log(
    'SESSIONS:',
    sessions
      ? Object.values(sessions).map((s) => ({ t: s.title, msgs: s.messages.map((m) => ({ r: m.role, c: (m.content ?? '').slice(0, 40), e: m.error })) }))
      : null,
  );
  await ctx.close();
} catch (e) {
  console.error('ERR', e);
  try { await ctx.close(); } catch {}
}
server.kill();
