// 0.5.0 修复独立 E2E：F3 空返守卫（finish reason = length 且正文为零）
//  背景见 qa/INDEPENDENT_QA_0.5.0_FIX_E2E_2026-12-09.md：
//   - 候选包（修复后）：不再自动重试，直接显示新文案「模型用完了本次输出额度（N token）…」（N=请求体 max_tokens），
//     模型请求恰好 1 次；
//   - 基线包（修复前）：旧行为自动重试一次（恰 2 次请求），错误文案「模型未返回内容（已自动重试一次）」。
//  运行（分别对两个构建各跑一次）：
//   PS_DIST=.scratch/050-fix/candidate-dist PS_EMPTY_EXPECT=new PS_QA_PROFILE=<profile> node qa/harness/chat-050-fix-e2e.mjs
//   PS_DIST=.scratch/050-fix/prefix-dist   PS_EMPTY_EXPECT=old PS_QA_PROFILE=<profile> node qa/harness/chat-050-fix-e2e.mjs
//  全程本地 mock LLM（SSE chat-completions；每次请求只回 finish_reason='length' 的空帧），无真实网络、不读 .env。
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, seedLlmProfile } from './lib.mjs';
import http from 'node:http';

const expect = process.env.PS_EMPTY_EXPECT === 'old' ? 'old' : 'new';
const rec = makeRecorder(`chat-050-fix-e2e-${expect}`);
const ctx = await launchEdge();

// ---------- 本地 mock LLM：每轮都吐「零正文 + finish_reason=length」----------
const captured = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = null;
    try {
      parsed = JSON.parse(body);
      captured.push(parsed);
    } catch { /* ignore */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  // 归一化：清会话 + 关自动展开 + 关 per-tab + 指向 mock LLM（多模型改造后走 seedLlmProfile 恢复旧行为）
  await ctrl.evaluate(async (port) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...cur, autoExpand: false, sessionPerTab: false, floatingVisible: false },
      'ps.ui': { floatingVisible: false },
    });
  }, mockPort);
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: 'mock-key', model: 'mock-model' });

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(500);

  const reqBefore = captured.length;
  await p.locator('[data-testid=ps-composer]').fill('为整个视频做总结');
  await p.getByTestId('btn-send').click();

  // 轮询会话末条 error（SW 落盘），最长 20s
  let lastMsg = null;
  for (let i = 0; i < 40 && !lastMsg?.error; i++) {
    await sleep(500);
    lastMsg = await ctrl.evaluate(async () => {
      const raw = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'];
      const ids = Array.isArray(raw) ? raw : Object.keys(raw ?? {});
      if (!ids.length) return null;
      const recs = await chrome.storage.local.get(ids.map((i) => 'ps.s.' + i));
      const sess = Object.values(recs)
        .filter(Boolean)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
      return sess?.messages?.[sess.messages.length - 1] ?? null;
    });
  }
  await shot(p, `chat-050-fix-e2e-${expect}.png`);

  const capNum = captured[reqBefore]?.max_tokens;
  const capStr = typeof capNum === 'number' ? capNum.toLocaleString('en-US') : String(capNum);
  const reqs = captured.length - reqBefore;
  const err = lastMsg?.error ?? '';

  if (expect === 'new') {
    // 候选包：恰 1 次请求 + F3 新文案（含额度数字），不得出现旧文案
    rec.record('F3-new-length-empty-no-retry', reqs === 1, `reqs=${reqs}（应为 1：length 空返不重试）`);
    rec.record('F3-new-message-with-budget',
      err.includes('模型用完了本次输出额度') && err.includes(`${capStr} token`),
      `cap=${capStr} err=${err.slice(0, 90)}`);
    rec.record('F3-new-no-old-message', !err.includes('已自动重试一次'), `err=${err.slice(0, 60)}`);
  } else {
    // 基线包（反向对照）：旧行为 = 自动重试一次（恰 2 次请求）+ 旧文案
    rec.record('OLD-behavior-retried-once', reqs === 2, `reqs=${reqs}（旧行为应为 2）`);
    rec.record('OLD-message-old-text',
      err.includes('模型未返回内容（已自动重试一次）') && !err.includes('模型用完了本次输出额度'),
      `err=${err.slice(0, 90)}`);
  }
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
