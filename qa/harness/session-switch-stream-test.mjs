// 生成中手动切换会话专项套件（T1 历史层切换 / T2 新对话）。
//  被修缺陷：生成中经历史层切换会话后，面板停在旧会话——onSwitch 原用发后不管的 settlePendingStream，
//  收尾（finishAssistant）末尾的 setActive(旧会话) 晚于切换落地：收尾要 3 次存储往返、切换只要 1 次；
//  结果存储与页面绑定已是目标会话，显示却被设回旧会话。修法：切换前 await stopStreamingAndWait() 等收尾落盘。
//  - 全程 mock LLM（离线确定性）：含 SLOW 的提问以 300ms/段慢速流式 40 段（约 12 秒），客户端中止计数
//  - 测试页由 ctx.route 在 127.0.0.1:59721 提供；autoExpand=true 让面板自动展开
//  用例：
//    T1 生成中经历史层切到另一会话 → 面板消息列表显示目标会话且稳定；旧会话保留已生成部分并标记 stopped
//    T2 生成中点「新对话」→ 空白新会话且稳定；旧会话同样标记 stopped（同机制的另一手动入口）
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, readSessionsMap, writeSessionRecord, clearSessionStorage, clearTaskStorage } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('session-switch-stream');
const ctx = await launchEdge();

// ---------- mock LLM（OpenAI 兼容 SSE）：普通提问即时回执；含 SLOW 的提问慢速流式 ----------
const SLOW_TOTAL = 40;
const slowStats = { aborted: 0, completed: 0 };
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let lastUser = '';
    try {
      const parsed = JSON.parse(body);
      lastUser = String((parsed?.messages ?? []).filter((m) => m.role === 'user').pop()?.content ?? '');
    } catch { /* ignore */ }
    const mark = (lastUser.match(/MRK-[A-Z0-9-]+/) ?? ['MRK-GENERIC'])[0];
    const chunk = (text) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    const finish = () => {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    if (!/SLOW/.test(lastUser)) {
      chunk(`回执${mark}：内容已收悉。`);
      finish();
      return;
    }
    let i = 0;
    let done = false;
    const timer = setInterval(() => {
      if (done) return;
      i++;
      if (i <= SLOW_TOTAL) {
        chunk(`慢流${mark}第${i}段。`);
      } else {
        done = true;
        clearInterval(timer);
        finish();
        slowStats.completed++;
      }
    }, 300);
    // 只认响应端的关闭：Node 18+ 的 req 'close' 在请求体读完时就触发，不能当客户端断开用
    res.on('close', () => {
      if (!res.writableEnded) {
        done = true;
        clearInterval(timer);
        slowStats.aborted++;
      }
    });
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- 测试页：单一 origin，按路径提供 ----------
const BASE = 'http://127.0.0.1:59721';
const pageHtml = `<!doctype html><html><head><title>SSS-测试页</title></head>
<body><article><h1>SSS-测试页</h1><p>PageSquire 生成中切换会话专项测试页正文。</p></article></body></html>`;
await ctx.route(`${BASE}/**`, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ctrl; // options.html 控制页（storage 读写）
const count = (p, id) => p.getByTestId(id).count().catch(() => 0);
const userBubble = (p, marker) => p.locator('.question-wrap .question', { hasText: marker }).count().catch(() => 0);
const aiBubble = (p, marker) => p.locator('article.answer .answer-content', { hasText: marker }).count().catch(() => 0);
const titleOf = (p) => p.locator('.session-title').textContent().catch(() => '');
const sessByMarker = async (marker) => {
  const map = await readSessionsMap(ctrl);
  return Object.values(map).find((s) => (s.messages ?? []).some((m) => (m?.content ?? '').includes(marker))) ?? null;
};
const activeId = () => ctrl.evaluate(async () => (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '');
const pageSids = (p) =>
  p.evaluate(() =>
    (JSON.parse(sessionStorage.getItem('__pagesquire_ui__') ?? 'null')?.sids ?? []).map((e) => `${new URL(e.u).pathname}→${e.sid}`),
  );

async function waitUntil(p, fn, timeout = 6000, step = 150) {
  const t0 = Date.now();
  for (;;) {
    let ok = false;
    try { ok = !!(await fn(p)); } catch { ok = false; }
    if (ok) return true;
    if (Date.now() - t0 > timeout) return false;
    await sleep(step);
  }
}
/** 连续 holdMs 内条件必须始终成立（抓「稍后被旧会话收尾覆盖回去」这类竞态） */
async function holds(p, fn, holdMs = 3000, step = 250) {
  const t0 = Date.now();
  do {
    let ok = false;
    try { ok = !!(await fn(p)); } catch { ok = false; }
    if (!ok) return false;
    await sleep(step);
  } while (Date.now() - t0 < holdMs);
  return true;
}
/** 新标签页打开测试页：autoExpand=true → 面板自动展开 */
async function openTab(url) {
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(url, { waitUntil: 'load' });
  await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await p.waitForTimeout(700); // 挂载异步读回稳定
  return p;
}
/** 发送一条慢速流式提问，等到已输出若干段（确保证明「生成中」） */
async function sendSlow(p, text) {
  await p.locator('[data-testid=ps-composer]').fill(text);
  await p.getByTestId('btn-send').click();
  await p.getByTestId('stream-answer').waitFor({ timeout: 8000 });
  await p.locator('[data-testid=stream-answer] .answer-content', { hasText: '第4段' }).waitFor({ timeout: 8000 });
  return (await count(p, 'stream-answer')) === 1;
}
/** 切换后旧会话的落盘形态：末条 = 已停止的回答，保留已生成部分且未跑完 */
const stoppedShape = (s) => {
  const last = s?.messages?.at(-1);
  return {
    role: last?.role,
    incomplete: last?.incomplete,
    partial: /第\d+段/.test(last?.content ?? '') && !/第40段/.test(last?.content ?? ''),
  };
};

try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---------- 前置归一化：清会话；autoExpand=true；LLM 指向 mock；会话按页面绑定开启 ----------
  const orig = await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    return { llmBaseUrl: cur.llmBaseUrl, llmApiKey: cur.llmApiKey, llmModel: cur.llmModel };
  });
  await clearSessionStorage(ctrl);
  await clearTaskStorage(ctrl);
  await ctrl.evaluate(async (port) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const pid = 'qa-suite-mock';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA套件mock', provider: '自定义', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'mock-key', model: 'mock-model' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      'ps.settings': {
        ...(cur['ps.settings'] ?? {}),
        autoExpand: true,
        sessionPerTab: true,
        llmBaseUrl: `http://127.0.0.1:${port}`,
        llmApiKey: 'mock-key',
        llmModel: 'mock-model',
      },
      'ps.ui': { floatingVisible: false },
    });
  }, mockPort);

  // 切换目的地：预置一个带消息的会话
  const now = Date.now();
  await writeSessionRecord(ctrl, {
    id: 'sss-target', title: 'SSS-切换目标会话', createdAt: now - 7200e3, updatedAt: now - 60e3,
    messages: [
      { role: 'user', content: '目标会话提问 MRK-TARGET', ts: now - 7100e3 },
      { role: 'assistant', content: '目标会话回复 MRK-TARGET', ts: now - 7000e3, mid: 'm_sss_target' },
    ],
  });

  const p = await openTab(`${BASE}/a`); // 空白新鲜态（本 origin 无页面绑定）

  // ================= T1. 生成中经历史层切到另一会话 =================
  const streaming0 = await sendSlow(p, '流式提问 MRK-SLOWA SLOW'); // 首条消息懒建 S_A，随后进入慢速流式
  rec.record('T1a-streaming-before-switch', streaming0, `stream-answer=${await count(p, 'stream-answer')}`);
  const aborted0 = slowStats.aborted;

  await p.getByTestId('btn-history').click();
  await p.getByTestId('ps-history-layer').waitFor({ timeout: 3000 });
  await p.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]', { hasText: 'MRK-TARGET' }).click();

  const t1Switched = await waitUntil(
    p,
    async (q) => (await count(q, 'ps-history-layer')) === 0 && (await userBubble(q, 'MRK-TARGET')) === 1,
    5000,
  );
  rec.record('T1b-switch-lands-on-target',
    t1Switched && (await aiBubble(p, 'MRK-TARGET')) === 1 && (await userBubble(p, 'MRK-SLOWA')) === 0 && (await count(p, 'stream-answer')) === 0,
    `目标提问=${await userBubble(p, 'MRK-TARGET')} 目标回复=${await aiBubble(p, 'MRK-TARGET')} 旧会话提问=${await userBubble(p, 'MRK-SLOWA')} 流式气泡=${await count(p, 'stream-answer')}`);
  rec.record('T1c-target-stable-not-reverted-to-old',
    await holds(p, async (q) =>
      (await userBubble(q, 'MRK-TARGET')) === 1 && (await userBubble(q, 'MRK-SLOWA')) === 0 && (await count(q, 'stream-answer')) === 0),
    '切换后连续 3 秒面板始终是目标会话');
  rec.record('T1d-title-is-target', (await titleOf(p)) === 'SSS-切换目标会话', `title=${await titleOf(p)}`);
  await shot(p, 'session-switch-stream-01-T1-target.png');

  const sA = await sessByMarker('MRK-SLOWA');
  const shapeA = stoppedShape(sA);
  rec.record('T1e-old-session-preserved-stopped',
    sA?.messages?.length === 2 && shapeA.role === 'assistant' && shapeA.incomplete === 'stopped' && shapeA.partial && slowStats.aborted === aborted0 + 1,
    `msgs=${sA?.messages?.length} role=${shapeA.role} incomplete=${shapeA.incomplete} 保留已生成部分=${shapeA.partial} 模型请求中止 ${aborted0}→${slowStats.aborted}`);
  rec.record('T1f-binding-follows-target',
    JSON.stringify(await pageSids(p)) === JSON.stringify(['/a→sss-target']) && (await activeId()) === 'sss-target',
    `页面绑定=${JSON.stringify(await pageSids(p))} 全局active=${await activeId()}`);

  // 切换后的目标会话在刷新后仍是当前会话（绑定已落盘，不依赖内存状态）
  await p.reload({ waitUntil: 'load' });
  await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await p.waitForTimeout(900);
  rec.record('T1g-f5-keeps-target', (await userBubble(p, 'MRK-TARGET')) === 1 && (await userBubble(p, 'MRK-SLOWA')) === 0,
    `reload后 目标提问=${await userBubble(p, 'MRK-TARGET')} 旧会话提问=${await userBubble(p, 'MRK-SLOWA')}`);
  const sA2 = await sessByMarker('MRK-SLOWA');
  rec.record('T1h-old-session-untouched-after-switch', sA2?.messages?.length === 2 && sA2?.messages?.at(-1)?.incomplete === 'stopped',
    `msgs=${sA2?.messages?.length} incomplete=${sA2?.messages?.at(-1)?.incomplete}`);

  // ================= T2. 生成中点「新对话」（同机制的另一手动入口） =================
  const streaming1 = await sendSlow(p, '目标会话流式追问 MRK-SLOWB SLOW'); // 在目标会话里进入慢速流式
  rec.record('T2a-streaming-before-new-chat', streaming1, `stream-answer=${await count(p, 'stream-answer')}`);
  const aborted1 = slowStats.aborted;
  await p.getByTestId('btn-new-chat').click();
  const t2Blank = await waitUntil(p, async (q) => (await count(q, 'ps-empty')) === 1, 5000);
  rec.record('T2b-new-chat-lands-on-blank', t2Blank && (await count(p, 'stream-answer')) === 0, `ps-empty=${await count(p, 'ps-empty')} 流式气泡=${await count(p, 'stream-answer')}`);
  rec.record('T2c-blank-stable-not-reverted-to-old',
    await holds(p, async (q) =>
      (await count(q, 'ps-empty')) === 1 && (await userBubble(q, 'MRK-SLOWB')) === 0 && (await userBubble(q, 'MRK-TARGET')) === 0 && (await count(q, 'stream-answer')) === 0),
    '新对话后连续 3 秒面板始终是空白新会话');
  await shot(p, 'session-switch-stream-02-T2-blank.png');
  const sTarget = await sessByMarker('MRK-SLOWB');
  const shapeB = stoppedShape(sTarget);
  rec.record('T2d-old-session-preserved-stopped',
    sTarget?.id === 'sss-target' && sTarget?.messages?.length === 4 && shapeB.role === 'assistant' && shapeB.incomplete === 'stopped' && shapeB.partial && slowStats.aborted === aborted1 + 1,
    `msgs=${sTarget?.messages?.length} role=${shapeB.role} incomplete=${shapeB.incomplete} 保留已生成部分=${shapeB.partial} 模型请求中止 ${aborted1}→${slowStats.aborted}`);
  rec.record('T2e-binding-follows-new-session', (await pageSids(p)).length === 1 && !(await pageSids(p))[0].endsWith('→sss-target'),
    `页面绑定=${JSON.stringify(await pageSids(p))}`);

  await p.close();
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);

  // ---------- 收尾：恢复 LLM 设置（不污染后续套件） ----------
  await ctrl.evaluate(async (o) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...cur, ...o, autoExpand: false } });
  }, orig);
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
