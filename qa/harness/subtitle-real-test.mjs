// 真实链路：B 站视频页对话指令「引入字幕」（真实模型 + 真实 B 站拉取）端到端。
// 由 subtitle-chat S3 的环境性失败催生：该套件 S3 在新 profile 深夜跑受 B 站风控干扰
// （同构建傍晚 8/8 通过）；本套件用共享 profile（真实 settings+授权）跑同语义，结果稳定。
import * as L from './lib.mjs';
const rec = L.makeRecorder('subtitle-real');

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
    if (st.sub) break;
    if (i >= 8 && st.msgs.some((m) => /字幕|失败|无法/.test(m))) break;
  }
  const finalState = await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    for (const k of Object.keys(all)) {
      const s = all[k];
      if (k.startsWith('ps.s.') && s?.subtitleSource) return { chars: s.subtitleSource.chars, lines: s.subtitleSource.lines };
    }
    return null;
  });
  const last = await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    for (const k of Object.keys(all)) {
      const s = all[k];
      if (k.startsWith('ps.s.') && s?.messages?.length) return s.messages.at(-1)?.content?.slice(0, 100) ?? '';
    }
    return '';
  });
  rec.record('real-import-subtitle-e2e', !!finalState && finalState.lines > 0,
    `sub=${JSON.stringify(finalState)} last="${last}"`);
  await L.shot(p, 'subtitle-real-01.png');
  rec.finish();
} catch (e) {
  rec.record('SUITE-ERROR', false, String(e).slice(0, 150));
  rec.finish();
  process.exitCode = 1;
} finally {
  await ctx.close().catch(() => {});
}
