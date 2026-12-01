// 方案C 关页续答回归（原为复现"回复永久丢失"的验证套件，修复后断言翻转）：
//  S1. 页A流式中关页 → LLM 请求不被中止 → SW 续跑落盘 → 页B自动出现完整回复
//  S2. 用户主动「停止」仍立即中止（chat.stop 语义不被续答破坏），部分内容标记已停止
//  S3. 关页后续跑失败（连接被毁）→ SW 落错误消息（兜底，不静默丢失）
import { launchEdge, getExtId, openExtPage, makeRecorder, seedLlmProfile } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('chat-tabclose');
const ctx = await launchEdge();

// ---------- mock LLM：按 mode 决定行为；侦测每条请求是正常收尾还是被中止 ----------
// mode: {kind:'finish',after} 发首段后延迟收尾 | {kind:'hang'} 只发首段挂住 | {kind:'kill',after} 延迟毁连接
let mode = { kind: 'hang' };
const reqs = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  const info = { normalEnd: false, aborted: false };
  reqs.push(info);
  res.on('close', () => {
    if (res.writableEnded) info.normalEnd = true;
    else info.aborted = true;
  });
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '开头一段。' } }] })}\n\n`);
    if (mode.kind === 'finish') {
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '结尾结论。' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }, mode.after);
    } else if (mode.kind === 'kill') {
      setTimeout(() => res.destroy(), mode.after);
    }
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  // S1 依赖旧「跨标签页会话延续」语义（关页A后页B接续同会话）——会话绑定标签页默认开（c601c12）
  // 会让页B空白待接续 → 显式关闭；PS_SPT_KEEP=1 可复现新默认下的失败形态
  const sptKeep = process.env.PS_SPT_KEEP === '1';
  await ctrl.evaluate(async ({ p, sptKeep }) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...s, autoExpand: false, sessionPerTab: sptKeep ? true : false, llmBaseUrl: `http://127.0.0.1:${p}`, llmApiKey: 'k', llmModel: 'm' },
      'ps.ui': { floatingVisible: false },
    });
  }, { p: port, sptKeep });

  // 多模型改造适配：生效 LLM 配置由 active 档案派生（见 lib.seedLlmProfile），旧式 ps.settings 播种会被清 key
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k', model: 'm' });

  // ---------- S1. 关页续答 ----------
  mode = { kind: 'finish', after: 2500 };
  const pA = await ctx.newPage();
  await pA.bringToFront();
  await pA.goto('https://example.com/', { waitUntil: 'load' });
  await pA.waitForTimeout(1200);
  await pA.getByTestId('ps-ball').click();
  await pA.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await pA.locator('[data-testid=ps-composer]').fill('关页续答测试');
  await pA.getByTestId('btn-send').click();
  for (let i = 0; i < 50 && reqs.length < 1; i++) await sleep(200);
  await sleep(600); // 流式中
  await pA.close(); // 关页（2.5s 后 mock 才收尾）
  // 页B：跨站打开（autoExpand=false 时新标签默认收起，点球展开查看后台续答结果）
  const pB = await ctx.newPage();
  await pB.bringToFront();
  await pB.goto('https://example.org/', { waitUntil: 'load', timeout: 45000 });
  await pB.waitForTimeout(800);
  if ((await pB.getByTestId('ps-panel').count()) !== 1) {
    await pB.getByTestId('ps-ball').waitFor({ timeout: 8000 });
    await pB.getByTestId('ps-ball').click();
    await pB.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  }
  // SW 续跑完成后落盘 → ps.s.* storage 事件 → 页B自动出现完整回复
  let reply = null;
  for (let i = 0; i < 40 && !reply; i++) {
    await sleep(300);
    reply = await pB.locator('article.answer .answer-content', { hasText: '结尾结论' }).count().catch(() => 0);
  }
  rec.record('S1-reply-recovered-on-B', reply === 1,
    `req=${JSON.stringify(reqs[0])} replyBubbles=${reply}`);
  rec.record('S1b-llm-not-aborted', reqs[0] && !reqs[0].aborted && reqs[0].normalEnd,
    `req=${JSON.stringify(reqs[0])}`);

  // ---------- S2. 主动停止语义不被续答破坏 ----------
  mode = { kind: 'hang' };
  await pB.locator('[data-testid=ps-composer]').fill('停止语义测试');
  await pB.getByTestId('btn-send').click();
  for (let i = 0; i < 50 && reqs.length < 2; i++) await sleep(200);
  await pB.getByTestId('btn-stop').waitFor({ timeout: 5000 });
  await pB.waitForTimeout(400);
  await pB.getByTestId('btn-stop').click();
  await pB.waitForTimeout(800);
  const badge = await pB.getByTestId('badge-incomplete-stopped').count();
  rec.record('S2-stop-still-aborts', badge >= 1 && reqs[1].aborted === true,
    `badge=${badge} req=${JSON.stringify(reqs[1])}`);
  await sleep(2000); // 确认不被后续覆盖
  const badge2 = await pB.getByTestId('badge-incomplete-stopped').count();
  const full = await pB.locator('article.answer .answer-content', { hasText: '结尾结论' }).count();
  rec.record('S2b-stopped-not-overwritten', badge2 >= 1 && full === 1, `badge=${badge2} full=${full}`);

  // ---------- S3. 关页后续跑失败 → 错误落盘兜底 ----------
  mode = { kind: 'kill', after: 2000 };
  const pA2 = await ctx.newPage();
  await pA2.bringToFront();
  await pA2.goto('https://example.com/', { waitUntil: 'load' });
  await pA2.waitForTimeout(800);
  if ((await pA2.getByTestId('ps-panel').count()) !== 1) {
    await pA2.getByTestId('ps-ball').waitFor({ timeout: 8000 });
    await pA2.getByTestId('ps-ball').click();
  }
  await pA2.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await pA2.locator('[data-testid=ps-composer]').fill('失败兜底测试');
  await pA2.getByTestId('btn-send').click();
  for (let i = 0; i < 50 && reqs.length < 3; i++) await sleep(200);
  await pA2.close(); // 2s 后 mock 毁连接 → SW onError（已 detached）→ 落错误消息
  let errBubble = null;
  for (let i = 0; i < 40 && !errBubble; i++) {
    await sleep(300);
    errBubble = await pB.locator('[data-testid=answer-error]').count().catch(() => 0);
  }
  const store = await ctrl.evaluate(async () => {
    const id = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'];
    const s = (await chrome.storage.local.get('ps.s.' + id))['ps.s.' + id];
    const last = s?.messages?.filter((m) => m.role === 'assistant').pop();
    return { error: last?.error ?? '', content: last?.content ?? '' };
  });
  rec.record('S3-error-persisted-after-kill', errBubble >= 1 && !!store.error,
    `errBubble=${errBubble} storage=${JSON.stringify(store)}`);

  await pB.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
