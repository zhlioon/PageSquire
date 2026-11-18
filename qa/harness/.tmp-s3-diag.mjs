// S3 诊断 v2：真实模型走「引入字幕」全链路 + SW console 监听
import * as L from './lib.mjs';

const ctx = await L.launchEdge(); // 共享 profile：真实 settings + 已授权
try {
  // 监听 SW console
  ctx.on('console', (m) => {
    const t = m.text();
    if (/subtitle|bili|error|Error/i.test(t)) console.log('[sw-console]', t.slice(0, 220));
  });
  for (const sw of ctx.serviceWorkers()) {
    sw.on('console', (m) => {
      const t = m.text();
      if (/subtitle|bili|error|Error/i.test(t)) console.log('[sw-console]', t.slice(0, 220));
    });
  }
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.ui': { floatingVisible: false } });
  });
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://www.bilibili.com/video/BV1GJ411x7h7', { waitUntil: 'load', timeout: 45000 });
  await p.waitForTimeout(2000);
  await p.getByTestId('ps-ball').click().catch(() => {});
  await p.getByTestId('ps-panel').waitFor({ timeout: 6000 });
  await p.locator('[data-testid=ps-composer]').fill('把这个视频的字幕引入进来');
  await p.keyboard.press('Enter');
  for (let i = 0; i < 20; i++) {
    await p.waitForTimeout(3000);
    const st = await ctrl.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      let msgs = [];
      let sub = null;
      for (const k of Object.keys(all)) {
        if (!k.startsWith('ps.s.')) continue;
        const s = all[k];
        if (s?.messages?.length) {
          msgs = s.messages.slice(-2).map((m) => `${m.role[0]}:${(m.content ?? '').slice(0, 70)}`);
          if (s.subtitleSource) sub = { chars: s.subtitleSource.chars, lines: s.subtitleSource.lines };
        }
      }
      return { msgs, sub };
    });
    console.log(`[t+${(i + 1) * 3}s]`, JSON.stringify(st).slice(0, 320));
    if (st.sub) { console.log('SUBTITLE OK'); break; }
    if (i >= 8 && st.msgs.some((m) => /字幕|失败|无法/.test(m))) break;
  }
} finally {
  await ctx.close().catch(() => {});
}
