// 流异常收尾独立 E2E：chat-completions 流先吐半截正文，再以异常 finish_reason 收尾
// （PS_REASON 切换：sensitive／network_error／其他任意原因值如 OTHER）。验收：回答气泡下方
// 出现 badge-incomplete-interrupted，文案按原因分三档——sensitive/content_filter/refusal/safety
// 「被服务端拦截 · 内容可能不完整」、network_error「连接中断 · 内容可能不完整」、
// 其余原因「回答提前结束 · 内容可能不完整」；半截正文保留；落盘消息 incomplete='interrupted'
// + incompleteDetail、无 error。
// 运行（PS_DIST 必填，指向真实构建产物目录）：
//   PS_DIST=.scratch/dist-check PS_QA_PROFILE=<独立profile目录> PS_REASON=<原因> node qa/harness/chat-stream-abnormal-e2e.mjs
// 全程本地 mock LLM（SSE chat-completions），无真实网络、不读 .env。
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, seedLlmProfile } from './lib.mjs';
import http from 'node:http';

const reason = process.env.PS_REASON || 'sensitive';
const EXPECTED = {
  sensitive: '被服务端拦截 · 内容可能不完整',
  content_filter: '被服务端拦截 · 内容可能不完整',
  refusal: '被服务端拦截 · 内容可能不完整',
  safety: '被服务端拦截 · 内容可能不完整',
  network_error: '连接中断 · 内容可能不完整',
};
const expectedText = EXPECTED[reason.toLowerCase()] ?? '回答提前结束 · 内容可能不完整';
const PARTIAL = '这是写到一半就被服务端掐断的回答正文。';
const rec = makeRecorder(`chat-stream-abnormal-e2e-${reason}`);
const ctx = await launchEdge();

// ---------- 本地 mock LLM：先流半截正文，再以异常 finish_reason 收尾 ----------
let requestCount = 0;
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    requestCount++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: PARTIAL }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}\n\n`);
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
  // 归一化：清会话 + 关自动展开 + 关 per-tab + 指向 mock LLM
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...cur, autoExpand: false, sessionPerTab: false, floatingVisible: false },
      'ps.ui': { floatingVisible: false },
    });
  });
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: 'mock-key', model: 'mock-model' });

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(500);

  await p.locator('[data-testid=ps-composer]').fill('总结这个页面');
  await p.getByTestId('btn-send').click();

  // 等收尾徽标出现（done 落盘后渲染），最长 20s
  await p.locator('[data-testid=badge-incomplete-interrupted]').waitFor({ timeout: 20000 });
  await sleep(300);
  await shot(p, `chat-stream-abnormal-e2e-${reason}.png`);

  const badge = p.locator('[data-testid=badge-incomplete-interrupted]');
  const badgeText = (await badge.textContent())?.trim();
  const bubbleText = (await p.locator('.answer-content').last().textContent())?.trim();
  const errorCount = await p.locator('[data-testid=answer-error]').count();
  const truncatedCount = await p.locator('[data-testid=badge-incomplete-truncated]').count();

  rec.record(`${reason}-badge-visible`, await badge.isVisible(), `text=${badgeText}`);
  rec.record(`${reason}-badge-text`, badgeText === expectedText, `want=${expectedText} got=${badgeText}`);
  rec.record(`${reason}-partial-content-kept`, bubbleText?.includes(PARTIAL) ?? false, `bubble=${(bubbleText ?? '').slice(0, 60)}`);
  rec.record(`${reason}-no-error-bubble`, errorCount === 0, `errors=${errorCount}`);
  rec.record(`${reason}-no-truncated-badge`, truncatedCount === 0, `truncatedBadges=${truncatedCount}`);
  rec.record(`${reason}-single-request`, requestCount === 1, `requests=${requestCount}`);

  // 落盘消息核对（SW 会话存储）
  const stored = await ctrl.evaluate(async () => {
    const raw = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'];
    const ids = Array.isArray(raw) ? raw : Object.keys(raw ?? {});
    const recs = await chrome.storage.local.get(ids.map((i) => 'ps.s.' + i));
    const sess = Object.values(recs).filter(Boolean).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
    return sess?.messages?.find((m) => m.role === 'assistant') ?? null;
  });
  rec.record(`${reason}-stored-incomplete`, stored?.incomplete === 'interrupted', `incomplete=${stored?.incomplete}`);
  rec.record(`${reason}-stored-detail`, stored?.incompleteDetail === reason, `detail=${stored?.incompleteDetail}`);
  rec.record(`${reason}-stored-no-error`, !stored?.error, `error=${stored?.error}`);
  rec.record(`${reason}-stored-content`, stored?.content === PARTIAL, `content=${(stored?.content ?? '').slice(0, 40)}`);

  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
