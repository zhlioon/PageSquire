import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import * as L from './lib.mjs';

const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async (model) => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.noteDir = '11_Generate/.ps-qa/';
    stored.tagRulesPath = '11_Generate/.ps-qa/rules-test.md';
    stored.llmModel = model;
    await chrome.storage.local.set({ 'ps.settings': stored });
    await chrome.storage.local.remove(['ps.sessions', 'ps.activeSessionId']);
  }, L.readLlmModel());

  const page = await ctx.newPage();
  page.on('console', (m) => {
    const t = m.text();
    if (t.includes('[ps') || m.type() === 'error') console.log('[console]', m.type(), t.slice(0, 200));
  });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 250)));
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForTimeout(2000);
  await ctrl.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    await chrome.tabs.sendMessage(tabs.find((t) => t.url.endsWith('/a.html')).id, { type: 'ui.show' });
  });
  await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });

  // 直接种一条已完成的会话（跳过 LLM 问答），专注调试存入链路
  await ctrl.evaluate(async () => {
    const now = Date.now();
    await chrome.storage.local.set({
      'ps.sessions': {
        s_dbg: {
          id: 's_dbg',
          title: '调试会话',
          createdAt: now,
          updatedAt: now,
          messages: [
            { role: 'user', content: '总结', ts: now, stamp: { title: '量子计算入门科普 - 测试页A', url: 'http://127.0.0.1:8787/a.html', text: '量子比特' } },
            { role: 'assistant', content: '这是一条用于调试存入功能的 AI 回复，内容关于量子计算。', ts: now, mid: 'm_dbg_1' },
          ],
        },
      },
      'ps.activeSessionId': 's_dbg',
    });
  });
  await page.waitForTimeout(1500); // 等 storage 监听刷新（流式未进行）

  await page.locator('.msg.ai').last().hover();
  console.log('btn count:', await page.getByTestId('btn-save-note').count());
  const clickedViaDom = await page.evaluate(() => {
    const host = document.getElementById('__pagesquire_host__');
    const btn = host?.shadowRoot?.querySelector('[data-testid=btn-save-note]');
    if (!btn) return 'no-btn';
    btn.click();
    return 'dom-clicked';
  });
  console.log(clickedViaDom);
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(5000);
    const state = await page.evaluate(() => {
      const toast = document.querySelector('[data-testid=ps-toast]');
      const host = document.getElementById('__pagesquire_host__');
      const btn = host?.shadowRoot?.querySelector('[data-testid=btn-save-note]');
      const saved = host?.shadowRoot?.querySelector('.saved');
      return {
        toast: toast ? toast.textContent : null,
        btnText: btn ? btn.textContent : null,
        saved: saved ? saved.textContent : null,
      };
    });
    console.log(`t=${(i + 1) * 5}s`, JSON.stringify(state));
    if (state.toast || state.saved) break;
  }
  // vault 侧检查
  const dir = path.join(L.VAULT, '11_Generate/.ps-qa');
  console.log('vault files:', fs.readdirSync(dir).filter((f) => f.includes('量子')));
  await ctx.close();
} catch (e) {
  console.error('ERR', e);
  try { await ctx.close(); } catch {}
}
server.kill();
