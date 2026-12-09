// 回答收尾尊重阅读位置回归（DESIGN.md「阅读与滚动」）。
// 规则：用户上滚即暂停自动跟随，流式增长和收尾不能将阅读位置拉回底部；点击「最新回答」或主动滚回
// 底部附近后恢复跟随；主动发送新问题时让本轮内容进入视野。
// 回归对象：App.tsx finishAssistant 的收尾帧曾无条件 forceFollowRef=true——用户上滚阅读后，回答
// 完成/停止/出错都会被强制拉回底部。LLM 走内嵌本地 mock（OpenAI 兼容 SSE），不依赖真实模型。
// 场景：
//  F1 留在底部正常完成：delta 期间持续贴底；完成后贴底、流式气泡卸下、全文与 mock 一致
//  F2 上滚后正常完成：流式增长与收尾都不拉动（scrollTop 前后差 ≤2px），全文落盘，回底钮可见
//  F3 上滚后停止：位置保持，已生成部分保留 + 「已停止」徽标
//  F4 上滚后出错：位置保持，就地错误块含服务返回的错误信息，问题消息保留
//  F5 上滚后点「最新回答」：回到底部并恢复跟随，后续 delta 与收尾继续贴底
//  F6 上滚后主动发新问题：本轮内容进入视野；再次上滚后后续 delta 不拉动
//  G  收尾窗口防塌缩（G2）：流式气泡卸下与本轮最终回答须同帧提交，不得出现两者皆无的中间帧。
//     两层采样：Node 侧 ≤80ms 轮询（逐样本判定）+ 页内 MutationObserver（逐次 DOM 提交判定，更密）。
//     结尾 G-poll 为轮询密度自检：收尾窗口 p95 ≤80ms，最大值与超限样本数如实列出。
//  注：send() 流式中不接受新问题（发送/停止共用主操作位），F6 的第二问在第一轮收尾后发出。
// 运行：PS_DIST=<隔离构建目录> npm run build && PS_DIST=<隔离构建目录> node qa/harness/scroll-follow-test.mjs
import http from 'node:http';
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, readSessionsMap, clearTaskStorage, seedLlmProfile } from './lib.mjs';

const rec = makeRecorder('scroll-follow');

// ---------- 内嵌本地 mock LLM（OpenAI 兼容 SSE；host_permissions 已覆盖 http://127.0.0.1/*） ----------
const SEG_COUNT = 12; // 正文分段数（每段约 200 字，总高度远超可滚 300px）
const SEG_GAP_MS = 350; // 每段间隔：给测试留出流式中上滚的时间
const ERR_DELAY_MS = 2500; // MOCKERR 延迟回 500：否则错误先于上滚到达，F4 的前置（流式中已上滚）无法成立
const PARA =
  '这是一段用于滚动跟随回归的模拟回答正文，内容本身没有实际含义，只用来撑起足够高的消息区，' +
  '以便在流式输出期间观察消息容器是否始终贴住底部，以及用户向上滚动阅读之后，回答收尾会不会把阅读位置强行拉回最下方。' +
  '每个分段独立成段，段落之间留有空行，模拟真实回答的排版节奏；分段按固定间隔依次到达，' +
  '测试脚本借此在回答尚未结束时模拟用户的滚轮操作，并记录消息容器每一刻的滚动位置与钉底状态，供断言逐项比对。';
const SEGS = Array.from({ length: SEG_COUNT }, (_, i) => `第${i + 1}段：${PARA}`);
const FULL = SEGS.join('\n\n'); // 流式收敛后的完整正文（F1/F2 全文一致断言的基准）
const ERR_TEXT = 'MOCKERR-模拟服务故障';
const reqLog = []; // mock 收到的对话请求（诊断证据）
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

const mock = http.createServer((req, res) => {
  if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url ?? '')) {
    res.writeHead(404);
    res.end();
    return;
  }
  let body = '';
  req.on('data', (c) => {
    body += c;
  });
  req.on('end', () => {
    // 按请求体最后一条 user 消息分流
    let lastUser = '';
    try {
      lastUser = [...(JSON.parse(body).messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
    } catch {
      /* 请求体异常按默认流处理 */
    }
    if (lastUser.includes('MOCKERR')) {
      const entry = { kind: '500', answered: false };
      reqLog.push(entry);
      const tid = setTimeout(() => {
        if (res.destroyed) return;
        entry.answered = true;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: ERR_TEXT } }));
      }, ERR_DELAY_MS);
      tid.unref();
      res.on('close', () => clearTimeout(tid)); // 等待期间页面点停止 → 连接关闭
      return;
    }
    const entry = { kind: 'stream', segs: 0, ended: false };
    reqLog.push(entry);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const step = () => {
      if (entry.segs < SEGS.length) {
        const i = entry.segs;
        sse(res, { choices: [{ delta: { content: SEGS[i] + (i < SEGS.length - 1 ? '\n\n' : '') } }] });
        entry.segs = i + 1;
        return;
      }
      clearInterval(timer);
      entry.ended = true;
      sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }] }); // 收敛块
      res.write('data: [DONE]\n\n');
      res.end();
    };
    const timer = setInterval(step, SEG_GAP_MS);
    timer.unref();
    step(); // 首段立即到达，其后每 SEG_GAP_MS 一段；末段后隔一个间隔再发收敛块
    res.on('close', () => clearInterval(timer)); // 页面点停止 → SW 中止 fetch → 连接关闭
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- 通用：快照 / 轮询 / 断言辅助 ----------
const TOL = 2; // 位置断言容差（px）
const POLL_MS = 20; // 轮询睡眠：连同 evaluate 往返，实测间隔须 ≤80ms（见结尾 G-poll 断言）
const SETTLE_MS = 600; // 流式气泡卸下后继续观察的时长（收尾滚动在提交后的 effect 里，晚 1~2 帧）
const MIN_GAP = 300; // 「已离开底部」判定：距底像素
const pollGaps = []; // 同一轮询循环内相邻两次采样的间隔样本（见结尾 G-poll 断言）
const strip = (t) => (t ?? '').replace(/\s+/g, '');
const r1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : NaN);
const maxAbs = (arr) => (arr.length ? r1(Math.max(...arr.map(Math.abs))) : NaN);
const segCount = (t) => (t.match(/第\d+段/g) ?? []).length;
/** 该样本是否贴底（top≈max±TOL） */
const atBottom = (s) => !!s && Math.abs(s.top - s.max) <= TOL;
/** 上滚前后的位置差（px）；缺样本记 NaN */
const moved = (before, s) => (s ? r1(Math.abs(s.top - before.top)) : NaN);

/** 页面内快照函数（装到测试页 window；Node 侧轮询与页内塌缩哨兵共用）。
 *  「本轮回答」= 最后一个问题之后的第一个 article.answer（流式中即流式气泡 stream-answer）——
 *  多轮会话里上一轮的旧回答不能顶替本轮，否则塌缩帧会被漏判。 */
async function installSnap(page) {
  await page.evaluate(() => {
    window.__psSfSnap = () => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const el = root?.querySelector('[data-testid="ps-messages"]');
      if (!el) return null;
      const kids = Array.from(el.children);
      let qIdx = -1;
      let msgCount = 0;
      kids.forEach((k, i) => {
        if (k.classList.contains('question-wrap')) {
          qIdx = i;
          msgCount++;
        } else if (k.matches('article.answer')) msgCount++;
      });
      let cur = null;
      for (let i = qIdx + 1; i < kids.length && !cur; i++) {
        if (kids[i].matches('article.answer')) cur = kids[i];
      }
      const stream = !!cur?.matches('[data-testid="stream-answer"]');
      const txt = (cur?.querySelector('.answer-content')?.textContent ?? '').trim();
      const err = cur?.querySelector('.answer-error')?.textContent ?? '';
      const badge = !!cur?.querySelector('[data-testid="badge-incomplete-stopped"]');
      return {
        top: el.scrollTop,
        max: el.scrollHeight - el.clientHeight,
        nb: el.getAttribute('data-nb'), // '1'=钉底 / '0'=离开
        stream,
        segN: stream ? (txt.match(/第\d+段/g) ?? []).length : 0, // 流式中已到达的分段数（未钉底时用于数「后续 delta」）
        streamLen: stream ? txt.length : 0,
        // 本轮最终回答有内容：正文 / 就地错误 / 不完整徽标 任一存在
        finalHas: !!cur && !stream && (!!txt || !!err || badge),
        finalTxt: stream ? '' : txt,
        err,
        badge,
        question: kids[qIdx]?.querySelector('.question')?.textContent ?? '',
        msgCount,
        stop: !!root.querySelector('[data-testid="btn-stop"]'),
        btn: root.querySelectorAll('[data-testid="btn-scroll-bottom"]').length,
      };
    };
  });
}
const snap = (page) => page.evaluate(() => window.__psSfSnap?.() ?? null);

/** ≤80ms 轮询快照，直到 done(s, samples) 为真或超时；返回全部样本。
 *  tag 标记轮询所属阶段（诊断用）。间隔只统计循环内相邻两次采样之间的时间。 */
async function poll(page, done, { maxMs = 15000, tag = '' } = {}) {
  const out = [];
  const t0 = Date.now();
  let last = 0;
  let ok = false;
  for (;;) {
    const s = await snap(page);
    const now = Date.now();
    if (last) pollGaps.push({ ms: now - last, tag });
    last = now;
    if (s) out.push(s);
    if (s && done(s, out)) {
      ok = true;
      break;
    }
    if (now - t0 > maxMs) break;
    await page.waitForTimeout(POLL_MS);
  }
  return { ok, samples: out };
}

/** 流式中「增量已消化」的样本：连续 4 次轮询正文长度不变（跟随 effect 在提交后 1~2 帧才执行，
 *  留足时间）且内容已可滚（max>300）——贴底断言只看这些样本 */
function settled(samples) {
  const out = [];
  for (let i = 3; i < samples.length; i++) {
    const w = samples.slice(i - 3, i + 1);
    if (w.every((s) => s.stream && s.streamLen === w[0].streamLen) && w[3].max > 300) out.push(w[3]);
  }
  return out;
}

/** 页内塌缩哨兵（G2 防回归的第二层）：MutationObserver 逐次 DOM 提交检查，比 Node 侧轮询更密。
 *  卸下时回报被观察的消息容器是否仍在文档中（面板若被重建，哨兵会空转——不能让断言空过）。 */
let guardId = 0;
async function armGuard(page) {
  guardId = await page.evaluate(() => {
    const S = (window.__psSfGuard ??= { seq: 0, live: {} });
    const id = ++S.seq;
    const root = document.getElementById('__pagesquire_host__').shadowRoot;
    const g = (S.live[id] = { checks: 0, collapse: 0 });
    g.mo = new MutationObserver(() => {
      const s = window.__psSfSnap();
      if (!s) return; // 消息容器不在（面板收起）时不判定
      g.checks++;
      if (!s.stream && !s.finalHas && s.msgCount > 0) g.collapse++;
    });
    g.el = root.querySelector('[data-testid="ps-messages"]');
    g.mo.observe(g.el, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-testid', 'class'] });
    return id;
  });
}
async function disarmGuard(page) {
  const r = guardId
    ? await page.evaluate((gid) => {
        const g = window.__psSfGuard?.live[gid];
        if (!g) return { checks: 0, collapse: 0, attached: false };
        g.mo.disconnect();
        delete window.__psSfGuard.live[gid];
        return { checks: g.checks, collapse: g.collapse, attached: g.el.isConnected };
      }, guardId)
    : { checks: 0, collapse: 0, attached: false };
  guardId = 0;
  return r;
}

/** 收尾窗口监控：从调用起 ≤80ms 轮询，直到流式气泡卸下且回答落定（再观察 SETTLE_MS）。
 *  G2 防塌缩：逐样本检查「流式气泡在 或 本轮最终回答有内容」，消息区非空而两者皆无 = 塌缩帧 */
async function watchFinish(page, maxMs = 15000) {
  let finishedAt = 0;
  const { ok, samples } = await poll(
    page,
    (s) => {
      const fin = !s.stream && !s.stop && s.finalHas;
      if (fin && !finishedAt) finishedAt = Date.now();
      return fin && Date.now() - finishedAt >= SETTLE_MS;
    },
    { maxMs, tag: 'finish' },
  );
  const finIdx = samples.findIndex((s) => !s.stream && !s.stop && s.finalHas);
  return {
    finished: ok,
    during: samples.slice(0, finIdx < 0 ? samples.length : finIdx).filter((s) => s.stream),
    after: samples[samples.length - 1] ?? null,
    collapse: samples.filter((s) => !s.stream && !s.finalHas && s.msgCount > 0).length,
    n: samples.length,
  };
}
const guardRecord = (id, f, gr) =>
  rec.record(
    `${id}-no-collapse-frame`,
    f.collapse === 0 && gr.collapse === 0 && gr.checks >= 1 && gr.attached === true,
    `pollCollapse=${f.collapse}/${f.n} moCollapse=${gr.collapse}/${gr.checks} observerAttached=${gr.attached}`,
  );

/** 模拟用户上滚：鼠标移到消息区发真实滚轮（trusted；onWheel 解除钉底与非程序 scroll 两条通道
 *  都走真实路径），等滚动落定且距底 >MIN_GAP、data-nb='0'。真实滚轮未达预期时兜底合成 wheel + 直接设 scrollTop。 */
async function userScrollUp(page) {
  // poll 以 (当前样本, 全部样本) 调用；这里看的是样本序列
  const settledDown = (_cur, out) => {
    const n = out.length;
    if (n < 5) return false;
    const s = out[n - 1];
    if (s.nb !== '0' || s.max - s.top < MIN_GAP) return false;
    return out.slice(-5).every((x) => Math.abs(x.top - s.top) <= 0.5);
  };
  const box = await page.getByTestId('ps-messages').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -450);
  let via = 'mouse.wheel';
  let r = await poll(page, settledDown, { maxMs: 2500, tag: 'scrollUp' });
  if (!r.ok) {
    via = 'synthetic-wheel+scrollTop';
    await page.getByTestId('ps-messages').evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -450, bubbles: true, cancelable: true }));
      el.scrollTop = Math.max(0, el.scrollTop - 450);
    });
    r = await poll(page, settledDown, { maxMs: 2500, tag: 'scrollUpFallback' });
  }
  const s = r.samples[r.samples.length - 1] ?? null;
  // tail：末尾 3 个样本（落定失败时定位「为什么没落定」）
  return { ok: r.ok, via, tail: r.samples.slice(-3), ...(s ?? {}) };
}

/** 发问（输入框填入 + 点发送） */
async function ask(page, question) {
  await page.getByTestId('ps-composer').fill(question);
  await page.getByTestId('btn-send').click();
}
/** 等流式气泡出现（stream-answer 在 DOM = 回答仍在生成） */
const waitStream = (page, maxMs = 8000) => poll(page, (s) => s.stream, { maxMs, tag: 'streamStart' });
/** 等流式正文长到至少 n 段（或提前收尾） */
const growTo = (page, n, maxMs = 8000) => poll(page, (s) => !s.stream || s.segN >= n, { maxMs, tag: 'grow' });
/** 等「回到底部且恢复钉底」（点「最新回答」/ 发新问题之后） */
const waitRepinned = (page, maxMs = 4000) =>
  poll(page, (s) => s.stream && Math.abs(s.top - s.max) <= TOL && s.nb === '1', { maxMs, tag: 'repin' });

/** 从会话存储取指定问题之后的那条助手消息（落盘真相） */
async function storedAnswer(ctrl, question) {
  const map = await readSessionsMap(ctrl);
  for (const s of Object.values(map)) {
    const msgs = s.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user' && msgs[i].content === question) {
        return msgs.slice(i + 1).find((m) => m.role === 'assistant') ?? null;
      }
    }
  }
  return null;
}
const preDetail = (st, up) =>
  `streamStarted=${st.ok} via=${up.via} scrollOk=${up.ok} stream=${up.stream} nb=${up.nb} top=${r1(up.top)} max=${r1(up.max)} gap=${r1(up.max - up.top)} seg=${up.segN}` +
  (up.ok ? '' : ` tail=${JSON.stringify(up.tail?.map((s) => [r1(s.top), r1(s.max), s.nb, s.stream]))}`);
const prePass = (st, up) =>
  st.ok && up.ok && up.stream && up.nb === '0' && up.max - up.top > MIN_GAP && up.max > MIN_GAP;

/** 收尾断言量完之后补一张「回到底部」的截图：未钉底时点「最新回答」，让停在视口下方的
 *  「已停止」徽标 / 错误块进入视野供目检（只为取证，不参与断言）。 */
async function shotAtBottom(page, name) {
  if ((await page.getByTestId('btn-scroll-bottom').count()) === 1) {
    await page.getByTestId('btn-scroll-bottom').click();
    await poll(page, (s) => atBottom(s) && s.nb === '1', { maxMs: 2000, tag: 'shotJump' });
  }
  await shot(page, name);
}

let ctx;
try {
  ctx = await launchEdge(); // 视口 1280×900
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // 会话存储清理 + 设置注入：LLM 指向本地 mock（chatUrl 会拼 /chat/completions）。
  // sessionPerTab 显式关掉：开着时新标签页进空会话，后续用例拿不到前面累积的可滚内容
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': { ...cur, autoExpand: false, sessionPerTab: false },
    });
  });
  // 多模型改造适配：生效 LLM 配置由 active 档案派生（见 lib.seedLlmProfile），旧式 ps.settings 播种会被清 key
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: 'mock', model: 'mock' });
  await clearTaskStorage(ctrl);

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  p.setDefaultTimeout(8000);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(400);
  await installSnap(p);

  /** 单个用例隔离：执行异常记为 FAIL 不中断后续用例；页内哨兵保证被卸下 */
  const runCase = async (id, fn) => {
    try {
      await fn();
    } catch (e) {
      // 消息首行 + 本文件内的堆栈行（定位抛出点）
      const where = String(e?.stack ?? '')
        .split('\n')
        .find((l) => l.includes('scroll-follow-test.mjs'));
      rec.record(`${id}-harness-error`, false, `${String(e?.message ?? e).split('\n')[0].slice(0, 200)} @ ${where?.trim() ?? '?'}`);
    } finally {
      await disarmGuard(p);
    }
  };

  // ============ F1 留在底部正常完成（全程不滚动） ============
  await runCase('F1', async () => {
    const q = '请概括这份材料讲了什么';
    await ask(p, q);
    const st = await waitStream(p);
    await armGuard(p);
    const f = await watchFinish(p);
    const gr = await disarmGuard(p);
    const ss = settled(f.during);
    const worst = maxAbs(ss.map((s) => s.top - s.max));
    rec.record(
      'F1-mid-stream-pinned',
      st.ok && ss.length >= 3 && worst <= TOL,
      `streamStarted=${st.ok} settledSamples=${ss.length} worstTopMinusMax=${worst} max=${r1(ss.at(-1)?.max)}`,
    );
    rec.record(
      'F1-finish-bottom',
      f.finished && atBottom(f.after),
      `finished=${f.finished} top=${r1(f.after?.top)} max=${r1(f.after?.max)}`,
    );
    rec.record(
      'F1-stream-answer-gone',
      f.finished && !f.after?.stream && !f.after?.stop,
      `stream=${f.after?.stream} stop=${f.after?.stop}`,
    );
    const ai = await storedAnswer(ctrl, q);
    rec.record(
      'F1-final-content-matches-mock',
      !!ai && ai.content === FULL && !ai.error && strip(f.after?.finalTxt) === strip(FULL),
      `storedLen=${ai?.content?.length} expectLen=${FULL.length}(含段间空行) domTextLen=${strip(f.after?.finalTxt).length} expectTextLen=${strip(FULL).length} error=${ai?.error ?? 'none'}`,
    );
    rec.record('F1-pinned-after-finish', f.after?.nb === '1', `nb=${f.after?.nb}`);
    guardRecord('F1', f, gr);
    await shot(p, 'scroll-follow-01-f1-bottom.png');
  });

  // ============ F2 上滚后正常完成 ============
  await runCase('F2', async () => {
    const q = '第二问：我在上方阅读时回答正常结束';
    await ask(p, q);
    const st = await waitStream(p);
    await armGuard(p);
    await growTo(p, 3);
    const up = await userScrollUp(p);
    const f = await watchFinish(p);
    const gr = await disarmGuard(p);
    rec.record('F2-pre-unpinned-while-streaming', prePass(st, up), preDetail(st, up));
    const drift = maxAbs(f.during.map((s) => s.top - up.top));
    rec.record(
      'F2-stream-growth-no-pull',
      f.during.length >= 3 && drift <= TOL,
      `samples=${f.during.length} maxDrift=${drift} lastSeg=${f.during.at(-1)?.segN}`,
    );
    const delta = moved(up, f.after);
    rec.record(
      'F2-finish-keeps-reading-position',
      f.finished && delta <= TOL,
      `finished=${f.finished} topBefore=${r1(up.top)} topAfter=${r1(f.after?.top)} delta=${delta} max=${r1(f.after?.max)} nb=${f.after?.nb}`,
    );
    const ai = await storedAnswer(ctrl, q);
    rec.record(
      'F2-final-content-saved',
      !!ai && ai.content === FULL && !ai.error,
      `storedLen=${ai?.content?.length} expectLen=${FULL.length} error=${ai?.error ?? 'none'}`,
    );
    const btnVisible = await p.getByTestId('btn-scroll-bottom').isVisible().catch(() => false);
    rec.record(
      'F2-jump-bottom-visible',
      f.finished && f.after?.nb === '0' && f.after?.btn === 1 && btnVisible,
      `nb=${f.after?.nb} btn=${f.after?.btn} visible=${btnVisible}`,
    );
    guardRecord('F2', f, gr);
    await shot(p, 'scroll-follow-02-f2-unpinned-kept.png');
  });

  // ============ F3 上滚后停止 ============
  await runCase('F3', async () => {
    const q = '第三问：我在上方阅读时手动停止';
    await ask(p, q);
    const st = await waitStream(p);
    await armGuard(p);
    await growTo(p, 3);
    const up = await userScrollUp(p);
    await p.getByTestId('btn-stop').click();
    const f = await watchFinish(p);
    const gr = await disarmGuard(p);
    rec.record('F3-pre-unpinned-while-streaming', prePass(st, up), preDetail(st, up));
    const delta = moved(up, f.after);
    rec.record(
      'F3-stop-keeps-reading-position',
      f.finished && delta <= TOL,
      `finished=${f.finished} topBefore=${r1(up.top)} topAfter=${r1(f.after?.top)} delta=${r1(delta)} max=${r1(f.after?.max)} nb=${f.after?.nb}`,
    );
    const ai = await storedAnswer(ctrl, q);
    const c = ai?.content ?? '';
    const badgeCount = await p.getByTestId('badge-incomplete-stopped').count();
    rec.record(
      'F3-stopped-badge-shown',
      f.finished && !!f.after?.badge && badgeCount === 1,
      `badgeInTurn=${!!f.after?.badge} badgeCount=${badgeCount}`,
    );
    rec.record(
      'F3-partial-content-kept',
      !!ai && ai.incomplete === 'stopped' && !ai.error && c.length > 0 && c.length < FULL.length && FULL.startsWith(c) && strip(f.after?.finalTxt) === strip(c),
      `storedSegs=${segCount(c)}/${SEG_COUNT} storedLen=${c.length} domLen=${strip(f.after?.finalTxt).length} incomplete=${ai?.incomplete} error=${ai?.error ?? 'none'}`,
    );
    guardRecord('F3', f, gr);
    await shot(p, 'scroll-follow-03-f3-stopped-kept.png');
    await shotAtBottom(p, 'scroll-follow-03b-f3-stopped-badge.png');
  });

  // ============ F4 上滚后出错 ============
  await runCase('F4', async () => {
    const q = '第四问：服务故障 MOCKERR 演示';
    await ask(p, q);
    const st = await waitStream(p);
    await armGuard(p);
    const up = await userScrollUp(p); // 等错误传回期间上滚（mock 延迟 ERR_DELAY_MS 才回 500）
    const f = await watchFinish(p);
    const gr = await disarmGuard(p);
    rec.record('F4-pre-unpinned-while-streaming', prePass(st, up), preDetail(st, up));
    const delta = moved(up, f.after);
    rec.record(
      'F4-error-keeps-reading-position',
      f.finished && delta <= TOL,
      `finished=${f.finished} topBefore=${r1(up.top)} topAfter=${r1(f.after?.top)} delta=${r1(delta)} max=${r1(f.after?.max)} nb=${f.after?.nb}`,
    );
    const ai = await storedAnswer(ctrl, q);
    const errCount = await p.getByTestId('answer-error').count();
    rec.record(
      'F4-answer-error-has-mockerr',
      f.finished && !!f.after?.err.includes('MOCKERR') && errCount === 1 && !!ai?.error?.includes('MOCKERR'),
      `domError="${(f.after?.err ?? '').slice(0, 80)}" storedError="${(ai?.error ?? 'none').slice(0, 80)}" errorCount=${errCount}`,
    );
    rec.record(
      'F4-question-kept',
      f.after?.question === q && (await p.locator('.question', { hasText: 'MOCKERR' }).count()) === 1,
      `question="${(f.after?.question ?? '').slice(0, 40)}"`,
    );
    guardRecord('F4', f, gr);
    await shot(p, 'scroll-follow-04-f4-error-kept.png');
    await shotAtBottom(p, 'scroll-follow-04b-f4-error-block.png');
  });

  // ============ F5 上滚后点「最新回答」 ============
  await runCase('F5', async () => {
    const q = '第五问：上滚后点最新回答回到底部';
    await ask(p, q);
    const st = await waitStream(p);
    await armGuard(p);
    await growTo(p, 3);
    const up = await userScrollUp(p);
    // 0.4.1（f6fcda9）起回底按钮与未读联动（D6）：上滚后有新 delta 到达（回答签名变化且未跟随）
    // 才渲染按钮，不再随「未钉底+远离底部」即时出现——改为窗口内等待按钮可见（保护的用户行为
    // 不变：未钉底阅读时「最新回答」入口出现并可点）
    const btnShown = await (async () => {
      const t0 = Date.now();
      for (;;) {
        if (await p.getByTestId('btn-scroll-bottom').isVisible().catch(() => false)) return true;
        if (Date.now() - t0 > 3000) return false;
        await new Promise((r) => setTimeout(r, 150));
      }
    })();
    const segAtClick = up.segN;
    if (btnShown) await p.getByTestId('btn-scroll-bottom').click(); // 文案「最新回答」
    const rp = await waitRepinned(p, 2000);
    const re = rp.samples.at(-1);
    const f = await watchFinish(p);
    const gr = await disarmGuard(p);
    const ss = settled([...rp.samples, ...f.during]).filter((s) => s.segN > segAtClick);
    const worst = maxAbs(ss.map((s) => s.top - s.max));
    rec.record('F5-pre-unpinned-while-streaming', prePass(st, up) && btnShown, `${preDetail(st, up)} btnShown=${btnShown}`);
    rec.record(
      'F5-latest-answer-repins-bottom',
      rp.ok && !!re?.stream && re.nb === '1' && re.btn === 0,
      `repinned=${rp.ok} top=${r1(re?.top)} max=${r1(re?.max)} nb=${re?.nb} btn=${re?.btn}`,
    );
    rec.record(
      'F5-follow-after-repin',
      ss.length >= 3 && worst <= TOL,
      `settledSamples=${ss.length} worstTopMinusMax=${worst} lastSeg=${ss.at(-1)?.segN}`,
    );
    rec.record(
      'F5-finish-still-bottom',
      f.finished && atBottom(f.after) && f.after?.nb === '1',
      `finished=${f.finished} top=${r1(f.after?.top)} max=${r1(f.after?.max)} nb=${f.after?.nb}`,
    );
    guardRecord('F5', f, gr);
    await shot(p, 'scroll-follow-05-f5-repin-bottom.png');
  });

  // ============ F6 上滚后主动发新问题 ============
  await runCase('F6', async () => {
    const q1 = '第六问甲：上滚阅读等第一轮结束';
    const q2 = '第六问乙：随后主动追问';
    // 第一轮：流式中上滚
    await ask(p, q1);
    const st = await waitStream(p);
    await armGuard(p);
    await growTo(p, 3);
    const up1 = await userScrollUp(p);
    const f1 = await watchFinish(p);
    const gr1 = await disarmGuard(p);
    rec.record('F6-pre-round1-unpinned-while-streaming', prePass(st, up1), preDetail(st, up1));
    guardRecord('F6a', f1, gr1);

    // send() 首行的 streaming 守卫会拦下流式中的新问题（发送与停止共用主操作位），第二问只能在第一轮
    // 收尾后发出。发问前确保用户处于上滚阅读态：第一轮收尾若把位置拉回了底部（F2 缺陷），重新上滚
    const cur = await snap(p);
    const up2 = cur && cur.nb === '0' && cur.max - cur.top > MIN_GAP ? null : await userScrollUp(p);
    const atSend = up2 ?? up1;
    const sendInfo = `rescrolled=${!!up2} nbAtSend=${atSend.nb} gapAtSend=${r1(atSend.max - atSend.top)}`;

    // 第二轮：发新问题 → 本轮内容进入视野
    await ask(p, q2);
    const rp = await waitRepinned(p);
    const re = rp.samples.at(-1);
    await armGuard(p);
    const g2 = await growTo(p, 3);
    const ss = settled([...rp.samples, ...g2.samples]);
    rec.record(
      'F6-new-question-enters-view',
      rp.ok && !!re?.stream && re.nb === '1' && re.btn === 0 && atSend.nb === '0' && atSend.max - atSend.top > MIN_GAP,
      `${sendInfo} repinned=${rp.ok} top=${r1(re?.top)} max=${r1(re?.max)} nb=${re?.nb} btn=${re?.btn} settledAtBottom=${ss.length}/${maxAbs(ss.map((s) => s.top - s.max))}`,
    );
    await shot(p, 'scroll-follow-06-f6-new-question-follow.png');

    // 再次上滚 → 后续 delta 不拉动
    const up3 = await userScrollUp(p);
    const gd = await poll(p, (s) => !s.stream || s.segN >= up3.segN + 3, { maxMs: 6000, tag: 'laterDeltas' });
    const f2 = await watchFinish(p);
    const gr2 = await disarmGuard(p);
    const later = gd.samples.filter((s) => s.stream && s.segN > up3.segN);
    const drift = maxAbs(later.map((s) => s.top - up3.top));
    rec.record('F6-pre-rescroll-unpinned-while-streaming', prePass({ ok: true }, up3), preDetail({ ok: true }, up3));
    rec.record(
      'F6-later-deltas-no-pull',
      later.length >= 3 && new Set(later.map((s) => s.segN)).size >= 3 && drift <= TOL,
      `samples=${later.length} laterSegs=${new Set(later.map((s) => s.segN)).size} maxDrift=${drift} topAtScroll=${r1(up3.top)} topAfterFinish=${r1(f2.after?.top)}`,
    );
    guardRecord('F6b', f2, gr2);
    await shot(p, 'scroll-follow-07-f6-rescroll-no-pull.png');
  });
} catch (e) {
  rec.record('harness-error', false, String(e?.stack ?? e).split('\n').slice(0, 3).join(' | ').slice(0, 400));
} finally {
  await ctx?.close().catch(() => {});
  mock.closeAllConnections?.();
  await new Promise((r) => {
    mock.close(r);
    setTimeout(r, 2000).unref?.();
  });
}

console.log('mock 请求日志: ' + JSON.stringify(reqLog.map((e) => (e.kind === '500' ? { kind: 500, answered: e.answered } : { kind: 'stream', segs: e.segs, ended: e.ended }))));
// 轮询密度按阶段汇总（诊断）：各阶段最大间隔 / 超 80ms 的样本数 / 样本数
const byTag = new Map();
for (const g of pollGaps) {
  const t = byTag.get(g.tag) ?? { max: 0, over: 0, n: 0 };
  t.max = Math.max(t.max, g.ms);
  if (g.ms > 80) t.over++;
  t.n++;
  byTag.set(g.tag, t);
}
console.log('轮询间隔(按阶段): ' + [...byTag].map(([k, v]) => `${k} max=${v.max}ms >80ms:${v.over}/${v.n}`).join(' | '));
const finGaps = pollGaps.filter((g) => g.tag === 'finish').map((g) => g.ms);
const maxPoll = finGaps.length ? Math.max(...finGaps) : NaN;
const avgPoll = finGaps.length ? finGaps.reduce((a, b) => a + b, 0) / finGaps.length : NaN;
// 收尾窗口（watchFinish）的轮询间隔须 ≤80ms（G2 采样密度）；偶发的系统抖动不改变采样口径，
// 故以 p95 判定，最大值与超限样本数如实列出
const p95 = finGaps.length ? [...finGaps].sort((a, b) => a - b)[Math.floor(finGaps.length * 0.95)] : NaN;
rec.record(
  'G-poll-interval-le-80ms',
  finGaps.length > 0 && p95 <= 80,
  `finish窗口 p95=${p95}ms avg=${r1(avgPoll)}ms max=${maxPoll}ms >80ms:${finGaps.filter((x) => x > 80).length}/${finGaps.length}`,
);
process.exit(rec.finish() ? 0 : 1);
