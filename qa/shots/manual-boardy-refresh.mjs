// 人工观察脚本（写入允许目录 qa/shots/，运行后可留档或删除）：
// 复刻 Boardy 场景 —— 真实 key + 真实模型通道：
//  ① 问一个关于页面的问题（基于初始快照作答）
//  ② evaluate 往页面 DOM 追加独特标记段落 ZEDMARK-7749
//  ③ 对浮窗说「你继续查看当前的页面信息，页面上有什么新内容？」
//  观察：最终回答是否含标记；是否有重扫回执；流式是否有两段感（时间线采样）。
import { launchEdge, getExtId, openExtPage, readLlmApiKey, readLlmModel, readSessionsMap, shot } from '../harness/lib.mjs';

const ctx = await launchEdge();
const log = (...a) => console.log(...a);

/** 等最后一条 AI 气泡文本稳定（连续 N 次采样不变且非空）→ 返回 {text, samples} */
async function waitStableAi(p, timeoutMs = 90000, stableCount = 8, interval = 600) {
  const t0 = Date.now();
  let last = '';
  let stable = 0;
  const samples = [];
  while (Date.now() - t0 < timeoutMs) {
    const txt = await p
      .locator('.msg.ai .bubble')
      .last()
      .evaluate((el) => el.textContent ?? '')
      .catch(() => '');
    if (txt && txt === last) stable++;
    else stable = 0;
    last = txt;
    if (samples.length === 0 || samples[samples.length - 1].len !== txt.length) {
      samples.push({ t: Date.now() - t0, len: txt.length, tail: txt.slice(-24) });
    }
    if (txt && stable >= stableCount && txt.length > 10) return { text: txt, samples, ok: true };
    await p.waitForTimeout(interval);
  }
  return { text: last, samples, ok: false };
}

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  const key = readLlmApiKey();
  const model = readLlmModel();
  log(`[setup] 真实端点设置 model=${model} baseUrl=https://open.bigmodel.cn/api/coding/paas/v4`);
  await ctrl.evaluate(async ({ key, model }) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': {
        ...cur,
        autoExpand: false,
        llmBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
        llmApiKey: key,
        llmModel: model,
      },
    });
  }, { key, model });

  // 本地可控假页（route 兜底，无外网依赖；http 页同样注入内容脚本）
  const PAGE_URL = 'http://127.0.0.1:59993/qa-boardy-live.html';
  await ctx.route(PAGE_URL, (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><title>Boardy 项目看板</title></head>
<body><article>
<h1>Boardy 项目看板</h1>
<p>待办：修复登录页在 Safari 下的样式错位（负责人：小李，截止周三）。</p>
<p>进行中：支付回调重试逻辑改造，当前在联调阶段。</p>
<p>已完成：v2.4 版本发布说明已归档。</p>
</article></body></html>`,
    }),
  );

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(PAGE_URL, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await p.getByTestId('btn-new-chat').click();
  await p.waitForTimeout(700);

  // ---------- ① 基于初始快照提问 ----------
  log('\n[步骤①] 提问：这个页面上现在有哪些内容？简要概括');
  await p.locator('.ps-input').fill('这个页面上现在有哪些内容？简要概括一下');
  await p.getByTestId('btn-send').click();
  const r1 = await waitStableAi(p);
  log(`[步骤①] 回答(稳定=${r1.ok}，长度=${r1.text.length})：\n${r1.text.slice(0, 400)}`);
  const stampBefore = await p.evaluate(() => document.querySelector('article')?.textContent ?? '');
  log(`[步骤①] 此刻页面正文含标记? ${stampBefore.includes('ZEDMARK-7749')}(应为 false)`);

  // ---------- ② DOM 追加独特标记 ----------
  log('\n[步骤②] evaluate 追加标记段落 ZEDMARK-7749');
  await p.evaluate(() => {
    const el = document.createElement('p');
    el.textContent = '紧急插播：ZEDMARK-7749 号系统已上线，所有节点进入维护模式，周三凌晨两点重启。';
    document.querySelector('article')?.appendChild(el);
  });
  const domOk = await p.evaluate(() => document.body.textContent.includes('ZEDMARK-7749'));
  log(`[步骤②] DOM 已含标记=${domOk}`);

  // ---------- ③ 要求继续查看当前页面 ----------
  log('\n[步骤③] 提问：你继续查看当前的页面信息，页面上有什么新内容？');
  await p.locator('.ps-input').fill('你继续查看当前的页面信息，页面上有什么新内容？');
  await p.getByTestId('btn-send').click();
  const t0 = Date.now();
  // 时间线采样：每 300ms 记录最后 AI 气泡长度（观察两段感/中途停顿）
  const timeline = [];
  const r3 = await (async () => {
    let last = '';
    let stable = 0;
    while (Date.now() - t0 < 120000) {
      const txt = await p
        .locator('.msg.ai .bubble')
        .last()
        .evaluate((el) => el.textContent ?? '')
        .catch(() => '');
      if (txt && txt === last) stable++;
      else stable = 0;
      last = txt;
      const prev = timeline[timeline.length - 1];
      if (!prev || prev.len !== txt.length) {
        timeline.push({ t: Date.now() - t0, len: txt.length, tail: txt.slice(-20) });
      }
      if (txt && stable >= 10 && txt.length > 10) return { text: txt, ok: true };
      await p.waitForTimeout(300);
    }
    return { text: last, ok: false };
  })();
  log(`[步骤③] 回答(稳定=${r3.ok}，耗时=${Math.round((Date.now() - t0) / 1000)}s)：\n${r3.text.slice(0, 600)}`);

  // ---------- 观察 A：回答是否含标记 ----------
  const answerHasMark = r3.text.includes('ZEDMARK-7749');
  log(`\n[观察A] 最终回答含 ZEDMARK-7749 = ${answerHasMark}`);

  // ---------- 观察 B：会话记录（用户邮戳=提问时刻旧快照；assistant=最终回答） ----------
  const sid = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId']);
  const sess = sid ? (await readSessionsMap(ctrl))[sid] : null;
  const msgs = sess?.messages ?? [];
  const userMsg = msgs.find((m) => m.role === 'user');
  const aiMsg = msgs.filter((m) => m.role === 'assistant').pop();
  const stampText = userMsg?.stamp?.text ?? '';
  const stampOld = stampText && !stampText.includes('ZEDMARK-7749');
  const aiPersistMark = !!aiMsg?.content?.includes('ZEDMARK-7749');
  const receiptInUi = /已重新扫描页面|重新扫描/.test(r3.text);
  log(`[观察B] 会话消息数=${msgs.length} 用户邮戳含旧正文=${!!stampText} 邮戳不含标记(stampOld)=${stampOld} 落盘assistant含标记=${aiPersistMark}`);
  log(`[观察B] UI 可见面文案中出现「已重新扫描页面」回执 = ${receiptInUi}`);

  // ---------- 观察 C：流式两段感（时间线） ----------
  // 两段感判定：气泡长度增长出现 ≥1 次 ≥2.5s 的停顿后继续增长（工具轮+重抓+回喂轮的空档）
  let gaps = [];
  for (let i = 1; i < timeline.length; i++) {
    const dt = timeline[i].t - timeline[i - 1].t;
    if (dt >= 2500 && timeline[i].len > timeline[i - 1].len) gaps.push({ at: timeline[i].t, gapMs: dt, lenBefore: timeline[i - 1].len, lenAfter: timeline[i].len });
  }
  log(`[观察C] 增长时间线 ${timeline.length} 段（采样粒度300ms）：`);
  for (const s of timeline.slice(0, 30)) log(`    t+${String(s.t).padStart(6)}ms len=${String(s.len).padStart(4)} tail="${s.tail}"`);
  log(`[观察C] ≥2.5s 停顿后继续增长（两段感证据）= ${gaps.length > 0} ${JSON.stringify(gaps)}`);

  await shot(p, 'manual-boardy-refresh.png');
  log('\n[结论] answerHasMark=' + answerHasMark + ' stampOld=' + stampOld + ' aiPersistMark=' + aiPersistMark + ' twoSegmentGaps=' + gaps.length);
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(0);
