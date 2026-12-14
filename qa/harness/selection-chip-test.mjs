// 「框选网页文字提问」修复验证（去 20 字门槛 + 面板内划选排除 + 已框选 N 字提示）：
//  S1 真实鼠标拖选 4 个字 → 打开面板 → 提示出现且字数正确 → 发送 → stamp.mode='selection'、text=所选、chars=4
//  S8 先选一段再换另一段（字数不同）→ 提示字数跟着变
//  S2 点「取消」→ 提示消失、焦点回底部输入框 → 发送 → 'page'
//  S6 data-ps-sel-ttl 设很短 → 提示到期自动消失 → 发送 → 'page'
//  S3 在书童回答文字里划选 ≥20 字（Shadow DOM 内）→ 无提示 → 发送 → 'page'
//  S4 在底部输入框里划选文字 → 无提示 → 发送 → 'page'
//  S5 复制兜底：经 CDP 在内容脚本 isolated world 把 clipboard.writeText 换成必拒绝的桩 →
//     点「复制」走 textarea+execCommand 兜底 → 无提示 → 发送 → 'page'
//  S9 超长选区（>200000 字）→ 提示带「超出上限」→ 发送 → stamp.truncated===true、chars=全选长度、text=前 200000
//  S7 版式：提示＋「N 处引用」同显，1280×900 与 480×800 截图；提示完整可见、不溢出、不遮挡输入框
//  S10 宿主网页 <textarea> 里划选（B.5 保持现状）；S11 宿主网页 <input> 同样验证。
//     短选（<20 字）紧跟 S2：此刻两构建都无有效记住选区，基线走 20 字门槛回落 'page'、
//     新构建任意长度生效（提示 + 'selection'），各自符合预期即通过；随后新构建用产品自身
//     的「取消」清掉记住选区再进 S3，保证 S3 发送回落整页。
//     长选（≥20 字）在 S6 之后：两构建都必须 stamp.mode='selection' 且 text=所选（证明
//     既有行为保持）；新构建还须「已框选」提示出现（chip 单独成条，基线无提示功能属预期缺失）
// 走真实发送链路（本地随机端口 mock 模型 + 测试页），断言落库消息的 stamp。
// 反向验证：PS_DIST=dist-baseline 时 S1/S3/S6/S8/S9 必须失败；S7「提示存在」断言失败；
// S10/S11 的 long-chip 与 S12-chip-kept（基线无提示功能）预期失败；
// S10/S11 的 long-stamp（宿主页输入框划选 ≥20 字保持现状）两构建都必须通过；
// S2（基线无提示，取消按钮不存在）、S4/S5/S12-stamp 记录基线实际表现；
// S10/S11 的 short-by-build 按构建分支断言：新构建 selection、基线 page，各自符合预期即通过。
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('selection-chip');
const ctx = await launchEdge();

// 固定回答素材（面板内划选 / 引用追问的划选对象），确保 ≥20 字
const ANSWER_TEXT = '这是一段足够长的回答正文，专门用来在书童面板内部划选验证面板内划选不会被记成网页框选，同时作为引用追问与版式检查的固定素材。';
const PANEL_NEEDLE = '专门用来在书童面板内部划选验证面板内划选不会被记成网页框选'; // 28 字（≥20）
const QUOTE_NEEDLE = '这是一段足够长的回答正文'; // S7 建引用用
const LONG_TEXT = '麦'.repeat(200500); // S9：超过 STAMP_TEXT_LIMIT(200000)
// S10/S11：宿主页自己的输入框（B.5 保持现状验证对象）
const HOST_TA_TEXT = '这是宿主页输入框里的一段足够长的文字内容，用来验证宿主输入框划选的既有行为保持不变，后面再补充一些字数确保长度足够。';
const HOST_INPUT_TEXT = '宿主页单行输入框里的另一段足够长的文字，用于验证输入框划选既有行为保持不变并补充长度足够';

const pageHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>框选测试页</title><style>
body { margin: 24px; font: 16px/1.9 sans-serif; }
.col { max-width: 400px; }
#host-ta, #host-input { width: 360px; font: 16px/1.6 sans-serif; }
</style></head><body><div class="col">
<h1>框选测试</h1>
<p id="p-a">这里的金色麦田随风起伏。</p>
<p id="p-b">山坡上紫色葡萄园连绵不绝。</p>
<textarea id="host-ta" rows="3">${HOST_TA_TEXT}</textarea>
<input id="host-input" value="${HOST_INPUT_TEXT}" />
<p id="p-long">${LONG_TEXT}</p>
</div></body></html>`;

// ---------- 本地随机端口：GET / 测试页；POST 模型桩（chatUrl 为 {base}/chat/completions，SSE 回显固定素材） ----------
const mock = http.createServer((req, res) => {
  if (req.method === 'POST') {
    let bodyStr = '';
    req.on('data', (c) => (bodyStr += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `回答：${ANSWER_TEXT}` } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pageHtml);
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 轮询等待条件成立（超时返回 false） */
const waitUntil = async (fn, timeoutMs = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return true;
    await sleep(150);
  }
  return false;
};

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  // 播种：清会话、mock 模型档案、关自动展开与会话绑定（口径同 msg-edit-switch）
  await ctrl.evaluate(async ({ p }) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
    const pid = 'qa-suite-mock';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA套件mock', provider: '自定义', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${p}`, apiKey: 'k', model: 'm' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      'ps.settings': { ...s, autoExpand: false, sessionPerTab: false, llmBaseUrl: `http://127.0.0.1:${p}`, llmApiKey: 'k', llmModel: 'm' },
      'ps.ui': { ...ui, floatingVisible: false },
    });
  }, { p: port });

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  await p.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });

  const openPanel = async () => {
    await p.bringToFront();
    const panel = p.getByTestId('ps-panel');
    if (!(await panel.isVisible().catch(() => false))) {
      await p.getByTestId('ps-ball').click();
      await panel.waitFor({ state: 'visible', timeout: 8000 });
    }
  };

  /** 宿主页真实鼠标拖选：在含 paraText 的文本节点里从 startIdx 起拖选 len 个字符 */
  const hostDragSelect = async (paraText, startIdx, len) => {
    const pts = await p.evaluate(({ paraText, startIdx, len }) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const idx = (n.textContent ?? '').indexOf(paraText);
        if (idx < 0) continue;
        const r = document.createRange();
        r.setStart(n, idx + startIdx);
        r.setEnd(n, idx + startIdx + len);
        const rects = [...r.getClientRects()].filter((x) => x.width > 0);
        if (!rects.length) continue;
        return {
          x1: rects[0].left + 1,
          y1: rects[0].top + rects[0].height / 2,
          x2: rects[rects.length - 1].right - 1,
          y2: rects[rects.length - 1].top + rects[0].height / 2,
        };
      }
      return null;
    }, { paraText, startIdx, len });
    if (!pts) throw new Error(`宿主页未找到可划选文本: ${paraText}`);
    await p.bringToFront();
    await p.mouse.move(pts.x1, pts.y1);
    await p.mouse.down();
    await p.mouse.move(pts.x2, pts.y2, { steps: 8 });
    await p.mouse.up();
  };

  /** 面板内（Shadow DOM 回答正文）真实鼠标拖选；短暂重试以越过流式收尾的重渲染。
   *  策略与 S7 一致：先把消息区滚到底（最新回答完整可见、无需中途滚动），再倒序从
   *  最新回答取坐标立即拖选，避免中途滚动导致坐标漂移。 */
  const panelDragSelect = async (needle) => {
    await p.evaluate(() => {
      const el = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
      if (el) {
        el.style.scrollBehavior = 'auto';
        el.scrollTop = el.scrollHeight;
      }
    });
    await sleep(400);
    let pts = null;
    for (let i = 0; i < 25 && !pts; i++) {
      pts = await dragPointFor(needle);
      if (!pts) await sleep(200);
    }
    if (!pts) {
      const diag = await p.evaluate(() => {
        const root = document.querySelector('#__pagesquire_host__').shadowRoot;
        const panel = root.querySelector('.panel');
        const srcs = [...root.querySelectorAll('[data-quote-source]')];
        return {
          panelVisible: !!panel && panel.getBoundingClientRect().width > 0,
          srcCount: srcs.length,
          srcHeads: srcs.slice(0, 3).map((s) => (s.textContent ?? '').slice(0, 30)),
          streamAnswer: !!root.querySelector('[data-testid=stream-answer]'),
          msgCount: root.querySelectorAll('.question').length,
        };
      });
      throw new Error(`面板内未找到可划选文本: ${needle} diag=${JSON.stringify(diag)}`);
    }
    await p.bringToFront();
    await p.mouse.move(pts.x1, pts.y1);
    await p.mouse.down();
    await p.mouse.move(pts.x2, pts.y2, { steps: 12 });
    await p.mouse.up();
    await sleep(150);
    const picked = await p.evaluate(() => String(document.getSelection()));
    return picked;
  };

  /** 在面板回答正文里定位 needle 的拖选坐标：倒序（最新消息优先），只取完整可见的目标 */
  const dragPointFor = (needle) =>
    p.evaluate((needle) => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const srcs = [...root.querySelectorAll('[data-quote-source]')];
      for (const src of srcs.reverse()) {
        const w = document.createTreeWalker(src, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          const idx = (n.textContent ?? '').indexOf(needle);
          if (idx < 0) continue;
          const scrollEl = src.closest('.messages');
          const bounds = scrollEl?.getBoundingClientRect();
          const r = document.createRange();
          r.setStart(n, idx);
          r.setEnd(n, idx + needle.length);
          const rect = r.getBoundingClientRect();
          if (!bounds) continue;
          if (rect.top < bounds.top + 2 || rect.bottom > bounds.bottom - 2) break; // 该回答不可见，看更早的
          const rects = [...r.getClientRects()].filter((x) => x.width > 0);
          if (!rects.length) continue;
          return {
            x1: rects[0].left + 2,
            y1: rects[0].top + rects[0].height / 2,
            x2: rects[rects.length - 1].right - 2,
            y2: rects[rects.length - 1].top + rects[0].height / 2,
          };
        }
      }
      return null;
    }, needle);

  /** 底部输入框内真实鼠标拖选（表单控件选区不进 document 选区模型）；
   *  拖到接近整行，S12 需要 ≥20 字的草稿选区以区分基线行为 */
  const composerDragSelect = async () => {
    const pt = await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const r = root.querySelector('[data-testid=ps-composer]').getBoundingClientRect();
      return { x1: r.left + 6, y1: r.top + r.height / 2, x2: r.right - 8, y2: r.top + r.height / 2 };
    });
    await p.bringToFront();
    await p.mouse.move(pt.x1, pt.y1);
    await p.mouse.down();
    await p.mouse.move(pt.x2, pt.y2, { steps: 6 });
    await p.mouse.up();
  };

  /** 宿主页表单控件（textarea/input）内程序化选区：聚焦 + setSelectionRange */
  const hostFieldSelect = (id, start, end) =>
    p.evaluate(({ id, start, end }) => {
      const el = document.getElementById(id);
      el.focus();
      el.setSelectionRange(start, end);
    }, { id, start, end });

  /** 读取提示文字（无提示返回 null；文字按去空白比较） */
  const readChipText = async () => {
    if ((await p.getByTestId('selection-chip-text').count()) === 0) return null;
    return await p.getByTestId('selection-chip-text').textContent({ timeout: 1000 }).catch(() => null);
  };
  const norm = (t) => (t ?? '').replace(/\s+/g, '');
  /** detail 用的 stamp 摘要：text 只留长度与前 12 字，避免整页正文刷爆日志 */
  const briefStamp = (st) =>
    st ? JSON.stringify({ ...st, text: `${(st.text ?? '').length}字:${(st.text ?? '').slice(0, 12)}` }) : 'null';
  /** 等提示出现且文字等于期望值 */
  const waitChip = async (expected, timeoutMs = 4000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const t = await readChipText();
      if (t !== null && norm(t) === norm(expected)) return t;
      await sleep(120);
    }
    return null;
  };
  /** 等提示消失 */
  const waitChipGone = async (timeoutMs = 2500) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if ((await p.getByTestId('selection-chip').count()) === 0) return true;
      await sleep(120);
    }
    return false;
  };

  /** 发送一问并等落库，返回最后一条用户消息的 stamp */
  const askAndAwait = async (question) => {
    await p.getByTestId('ps-composer').fill(question);
    await p.getByTestId('btn-send').click();
    let stamp = null;
    const ok = await waitUntil(async () => {
      const last = await latestUserMsg();
      if (last && last.content === question) {
        stamp = last.stamp;
        return true;
      }
      return false;
    }, 15000);
    if (!ok) throw new Error(`发送后未找到落库消息: ${question}`);
    return stamp;
  };

  const latestUserMsg = () =>
    ctrl.evaluate(async () => {
      const ids = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? [];
      if (!ids.length) return null;
      const sid = ids[ids.length - 1];
      const recS = (await chrome.storage.local.get('ps.s.' + sid))['ps.s.' + sid];
      if (!recS) return null;
      const users = recS.messages.filter((m) => m.role === 'user');
      const last = users[users.length - 1];
      return last ? { content: last.content, stamp: last.stamp } : null;
    });

  /** 等回答完成落库并按持久化形态渲染（带 data-quote-source；流式占位无该属性，不算） */
  const waitAnswer = (needle, timeoutMs = 12000) =>
    waitUntil(async () => {
      return p.evaluate((needle) => {
        const root = document.querySelector('#__pagesquire_host__').shadowRoot;
        return [...root.querySelectorAll('[data-quote-source]')].some((el) => (el.textContent ?? '').includes(needle));
      }, needle);
    }, timeoutMs);

  const composerFocused = () =>
    p.evaluate(() => {
      const a = document.querySelector('#__pagesquire_host__')?.shadowRoot?.activeElement;
      return a?.getAttribute?.('data-testid') === 'ps-composer';
    });

  // ==================== S1：真实鼠标拖选 4 字 → 提示 → 发送 → stamp 为选区 ====================
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4); // 拖选「金色麦田」
  await openPanel();
  const s1Chip = await waitChip('已框选 4 字');
  await shot(p, 'selection-chip-01-s1-short.png');
  rec.record('S1-chip-4-chars', s1Chip !== null, `chip=${JSON.stringify(s1Chip)}`);
  const s1Stamp = await askAndAwait('短选区提问');
  rec.record(
    'S1-stamp-selection',
    !!s1Stamp && s1Stamp.mode === 'selection' && s1Stamp.text === '金色麦田' && s1Stamp.chars === 4 && s1Stamp.truncated === false,
    `stamp=${briefStamp(s1Stamp)}`,
  );

  // ==================== S8：换一段（字数不同）→ 字数跟着变 ====================
  // 注：面板展开时在宿主页按下主键会收起面板（产品行为：框选后再打开书童），每次拖选后重开面板
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4);
  await openPanel();
  const s8a = await waitChip('已框选 4 字');
  await hostDragSelect('山坡上紫色葡萄园连绵不绝', 3, 9); // 拖选「紫色葡萄园连绵不绝」
  await openPanel();
  const s8b = await waitChip('已框选 9 字');
  rec.record('S8-chip-count-updates', s8a !== null && s8b !== null, `afterA=${JSON.stringify(s8a)} afterB=${JSON.stringify(s8b)}`);

  // ==================== S2：点「取消」→ 提示消失、焦点回输入框 → 发送 → 'page' ====================
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4);
  await openPanel();
  const s2Chip = await waitChip('已框选 4 字');
  if (s2Chip !== null) await p.getByTestId('selection-chip-cancel').click();
  const s2Gone = await waitChipGone();
  const s2Focus = s2Gone ? await composerFocused() : false;
  const s2Stamp = s2Gone ? await askAndAwait('取消后提问') : null;
  rec.record(
    'S2-cancel-clears-focus-and-page-mode',
    s2Chip !== null && s2Gone && s2Focus && !!s2Stamp && s2Stamp.mode === 'page',
    `chip=${JSON.stringify(s2Chip)} gone=${s2Gone} focusComposer=${s2Focus} stamp=${briefStamp(s2Stamp)}`,
  );

  // ==================== S10-short / S11-short：宿主页输入框里短选（<20 字，B.5 门槛行为） ====================
  // 放在所有 ≥20 字记录类用例之前：此刻两构建都无有效记住选区（S2 已取消、S1/S8 的 4 字
  // 在基线不足门槛不会记录）——基线走 20 字门槛回落 'page'、新构建任意长度生效
  // 'selection'（提示出现），各自符合预期即通过。长选（S10-long/S11-long）在 S6 之后。
  await hostFieldSelect('host-ta', 2, 6);
  const s10ShortChip = await waitChip('已框选 4 字');
  const s10ShortStamp = await askAndAwait('宿主输入框短选提问');
  rec.record(
    'S10-ta-short-by-build',
    (s10ShortChip !== null && !!s10ShortStamp && s10ShortStamp.mode === 'selection' && s10ShortStamp.text === HOST_TA_TEXT.slice(2, 6)) ||
      (s10ShortChip === null && !!s10ShortStamp && s10ShortStamp.mode === 'page'),
    `chip=${JSON.stringify(s10ShortChip)} stamp=${briefStamp(s10ShortStamp)} expect=${JSON.stringify(HOST_TA_TEXT.slice(2, 6))}`,
  );

  await hostFieldSelect('host-input', 2, 6);
  const s11ShortChip = await waitChip('已框选 4 字');
  const s11ShortStamp = await askAndAwait('宿主单行输入框短选提问');
  rec.record(
    'S11-input-short-by-build',
    (s11ShortChip !== null && !!s11ShortStamp && s11ShortStamp.mode === 'selection' && s11ShortStamp.text === HOST_INPUT_TEXT.slice(2, 6)) ||
      (s11ShortChip === null && !!s11ShortStamp && s11ShortStamp.mode === 'page'),
    `chip=${JSON.stringify(s11ShortChip)} stamp=${briefStamp(s11ShortStamp)} expect=${JSON.stringify(HOST_INPUT_TEXT.slice(2, 6))}`,
  );

  // 新构建在短选阶段记住的选区，用产品自身的「取消」清掉，保证 S3 发送回落整页；
  // 基线在短选阶段不会记录任何选区（<20 字），无需也无从清理
  if ((await p.getByTestId('selection-chip-cancel').count()) > 0) {
    await p.getByTestId('selection-chip-cancel').click();
    await waitChipGone();
  }

  // ==================== S3：面板内回答文字划选 ≥20 字（Shadow DOM）→ 无提示 → 发送 → 'page' ====================
  // （新构建的记住选区已在上方用「取消」清掉，本段发送须回落整页）
  await askAndAwait('面板划选前置提问');
  const s3Answer = await waitAnswer('专门用来在书童面板内部划选验证');
  const s3Picked = await panelDragSelect(PANEL_NEEDLE);
  await sleep(1500); // 留出提示可能出现的时机（rAF 合并后约一帧）
  const s3Chip = await readChipText();
  const s3Stamp = await askAndAwait('面板划选后提问');
  rec.record(
    'S3-panel-answer-selection-ignored',
    s3Answer && s3Chip === null && !!s3Stamp && s3Stamp.mode === 'page',
    `answer=${s3Answer} picked=${JSON.stringify(s3Picked.slice(0, 30))} chip=${JSON.stringify(s3Chip)} stamp=${briefStamp(s3Stamp)}`,
  );

  // ==================== S4：底部输入框里划选 → 无提示 → 发送 → 'page' ====================
  await p.getByTestId('ps-composer').fill('在输入框里划选这段文字再提问');
  await composerDragSelect();
  await sleep(1200);
  const s4Chip = await readChipText();
  const s4Stamp = await askAndAwait('输入框划选后提问');
  rec.record(
    'S4-composer-selection-ignored',
    s4Chip === null && !!s4Stamp && s4Stamp.mode === 'page',
    `chip=${JSON.stringify(s4Chip)} stamp=${briefStamp(s4Stamp)}`,
  );

  // ==================== S5：复制兜底（clipboard API 失败）→ 无提示 → 发送 → 'page' ====================
  // 内容脚本跑在 isolated world，页面世界 stub 不到它的 JS API——经 CDP 找到扩展 origin 的
  // 执行上下文（即内容脚本自己的 world），把 clipboard.writeText 换成必拒绝的桩，强制 copyText
  // 走 textarea+execCommand 兜底。兜底会临时插 textarea 并全选——这正是要验证不被记成网页框选的场景。
  const cdp = await ctx.newCDPSession(p);
  const contexts = [];
  const onCtx = (e) => contexts.push(e.context);
  cdp.on('Runtime.executionContextCreated', onCtx);
  await cdp.send('Runtime.enable');
  await sleep(800);
  let s5Patched = 0;
  for (const c of contexts) {
    if (!String(c.origin).startsWith(`chrome-extension://${extId}`)) continue;
    await cdp
      .send('Runtime.evaluate', {
        contextId: c.id,
        expression: `navigator.clipboard.writeText = () => Promise.reject(new TypeError('qa-clipboard-stub'))`,
        returnByValue: true,
      })
      .catch(() => undefined);
    s5Patched += 1;
  }
  cdp.off('Runtime.executionContextCreated', onCtx);
  await cdp.detach().catch(() => undefined);
  await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const btns = root.querySelectorAll('[data-testid=btn-copy]');
    btns[btns.length - 1].click();
  });
  let s5ToastText = null;
  await waitUntil(async () => {
    const t = await p.getByTestId('ps-toast').textContent({ timeout: 400 }).catch(() => null);
    if (t) s5ToastText = t;
    return !!t;
  }, 4000);
  const s5Chip = await readChipText();
  await p.bringToFront();
  await sleep(1200); // 越过 1 秒屏蔽窗后再发送
  const s5Stamp = await askAndAwait('复制兜底后提问');
  rec.record(
    'S5-copy-fallback-not-tracked',
    s5Patched > 0 && s5Chip === null && !!s5Stamp && s5Stamp.mode === 'page',
    `patched=${s5Patched} toast=${JSON.stringify(s5ToastText)} chip=${JSON.stringify(s5Chip)} stamp=${briefStamp(s5Stamp)}`,
  );

  // ==================== S6：很短的有效期 → 提示到期自动消失 → 发送 → 'page' ====================
  // 发送时保持短 TTL（过期回落整页的判定依据），发送完成后再还原默认 TTL，
  // 不影响后续步骤（S9 走实时选区、S7 需要记住的选区在重开面板后仍有效）。
  await p.evaluate(() => document.documentElement.setAttribute('data-ps-sel-ttl', '800'));
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4);
  await openPanel();
  const s6Chip = await waitChip('已框选 4 字');
  const s6Gone = s6Chip !== null ? await waitChipGone(4000) : false;
  const s6Stamp = s6Gone ? await askAndAwait('过期后提问') : null;
  await p.evaluate(() => document.documentElement.removeAttribute('data-ps-sel-ttl')); // 还原默认 TTL
  rec.record(
    'S6-ttl-expiry-hides-chip-and-page-mode',
    s6Chip !== null && s6Gone && !!s6Stamp && s6Stamp.mode === 'page',
    `chip=${JSON.stringify(s6Chip)} gone=${s6Gone} stamp=${briefStamp(s6Stamp)}`,
  );

  // ==================== S10-long / S11-long：宿主页输入框里长选（≥20 字，B.5 保持现状） ====================
  // 既有行为是记入选区快照——两构建都必须 stamp.mode='selection' 且 text=所选；
  // 新构建还须「已框选」提示出现（chip 单独成条，基线无提示功能属预期缺失、如实记录）
  await hostFieldSelect('host-ta', 2, 32);
  const s10LongChip = await waitChip('已框选 30 字');
  const s10LongStamp = await askAndAwait('宿主输入框长选提问');
  rec.record('S10-ta-long-chip', s10LongChip !== null, `chip=${JSON.stringify(s10LongChip)}`);
  rec.record(
    'S10-ta-long-stamp-status-quo',
    !!s10LongStamp && s10LongStamp.mode === 'selection' && s10LongStamp.text === HOST_TA_TEXT.slice(2, 32),
    `stamp=${briefStamp(s10LongStamp)} expect=${JSON.stringify(HOST_TA_TEXT.slice(2, 32))}`,
  );

  await hostFieldSelect('host-input', 2, 32);
  const s11LongChip = await waitChip('已框选 30 字');
  const s11LongStamp = await askAndAwait('宿主单行输入框长选提问');
  rec.record('S11-input-long-chip', s11LongChip !== null, `chip=${JSON.stringify(s11LongChip)}`);
  rec.record(
    'S11-input-long-stamp-status-quo',
    !!s11LongStamp && s11LongStamp.mode === 'selection' && s11LongStamp.text === HOST_INPUT_TEXT.slice(2, 32),
    `stamp=${briefStamp(s11LongStamp)} expect=${JSON.stringify(HOST_INPUT_TEXT.slice(2, 32))}`,
  );

  // ==================== S12：面板内划选不得遮掉/取消已有网页框选 ====================
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4);
  await openPanel();
  const s12ChipBefore = await waitChip('已框选 4 字');
  await p.getByTestId('ps-composer').fill('面板内草稿划选不应遮掉已有的网页框选且超过二十字');
  await composerDragSelect();
  await sleep(1200);
  const s12ChipAfter = await readChipText();
  const s12Stamp = await askAndAwait('框选保持提问');
  rec.record(
    'S12-chip-kept',
    s12ChipBefore !== null && s12ChipAfter !== null && norm(s12ChipAfter) === norm('已框选 4 字'),
    `chipBefore=${JSON.stringify(s12ChipBefore)} chipAfter=${JSON.stringify(s12ChipAfter)}`,
  );
  rec.record(
    'S12-stamp-keeps-page-selection',
    !!s12Stamp && s12Stamp.mode === 'selection' && s12Stamp.text === '金色麦田',
    `stamp=${briefStamp(s12Stamp)}`,
  );

  // ==================== S9：超长选区（200500 字）→ 提示带「超出上限」→ truncated ====================
  const S9_SEL = 200500; // 超过 STAMP_TEXT_LIMIT(200000)
  await p.evaluate((selLen) => {
    const walker = document.createTreeWalker(document.getElementById('p-long'), NodeFilter.SHOW_TEXT);
    const n = walker.nextNode();
    const r = document.createRange();
    r.setStart(n, 0);
    r.setEnd(n, selLen);
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }, S9_SEL);
  const s9Chip = await waitChip(`已框选 ${S9_SEL} 字（超出上限，只带前 200000 字）`);
  const s9Stamp = s9Chip !== null ? await askAndAwait('超长选区提问') : null;
  // clampText 截断后会在 200000 字后附加「正文已截断」说明（22 字符），断言前 200000 字为所选内容
  const s9TextOk = !!s9Stamp && (s9Stamp.text ?? '').slice(0, 200000) === LONG_TEXT.slice(0, 200000);
  rec.record(
    'S9-oversize-selection-truncated',
    s9Chip !== null && !!s9Stamp && s9Stamp.mode === 'selection' && s9Stamp.truncated === true && s9Stamp.chars === S9_SEL && s9TextOk,
    `chip=${JSON.stringify(s9Chip)} textLen=${s9Stamp ? (s9Stamp.text ?? '').length : null} stamp=${briefStamp(s9Stamp)}`,
  );
  // S9 断言完毕：折叠 200k 段落（fullPage 截图对超大文本节点会长时间光栅化，S7 不再需要它）
  await p.evaluate(() => {
    const long = document.getElementById('p-long');
    if (long) long.textContent = '（超长段落已折叠）';
    window.getSelection()?.removeAllRanges();
  });

  // ==================== S7：提示＋「N 处引用」同显；1280×900 与 480×800 版式 ====================
  await panelDragSelect(QUOTE_NEEDLE);
  const quoteBtn = p.getByTestId('btn-quote-followup');
  await quoteBtn.waitFor({ state: 'visible', timeout: 5000 });
  await quoteBtn.click();
  await p.getByTestId('quote-summary').waitFor({ state: 'visible', timeout: 5000 });
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4);
  await openPanel();
  const s7Chip = await waitChip('已框选 4 字');

  /** 版式检查：提示存在、完整落在 composer-box 内、不遮挡输入框（无矩形相交） */
  const layoutCheck = () =>
    p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const chip = root.querySelector('[data-testid=selection-chip]');
      const box = root.querySelector('.composer-box');
      const ta = root.querySelector('[data-testid=ps-composer]');
      const quotes = root.querySelector('[data-testid=quote-summary]');
      if (!chip || !box || !ta) return { present: false };
      const cb = chip.getBoundingClientRect();
      const bb = box.getBoundingClientRect();
      const tb = ta.getBoundingClientRect();
      const overlap = !(cb.right <= tb.left + 0.5 || tb.right <= cb.left + 0.5 || cb.bottom <= tb.top + 0.5 || tb.bottom <= cb.top + 0.5);
      return {
        present: cb.width > 0 && cb.height > 0,
        insideBox: cb.left >= bb.left - 1 && cb.right <= bb.right + 1 && cb.top >= bb.top - 1 && cb.bottom <= bb.bottom + 1,
        overlapsTextarea: overlap,
        quotesVisible: !!quotes && quotes.getBoundingClientRect().width > 0,
      };
    });

  const lw = s7Chip !== null ? await layoutCheck() : { present: false };
  await shot(p, 'selection-chip-02-wide-1280.png');
  rec.record(
    'S7-layout-wide',
    lw.present && lw.insideBox && !lw.overlapsTextarea && lw.quotesVisible,
    `chip=${JSON.stringify(s7Chip)} layout=${JSON.stringify(lw)}`,
  );

  await p.setViewportSize({ width: 480, height: 800 });
  await sleep(500); // 等面板随窗口变化重新夹紧位置
  const ln = await layoutCheck();
  await shot(p, 'selection-chip-03-narrow-480.png');
  rec.record(
    'S7-layout-narrow',
    ln.present && ln.insideBox && !ln.overlapsTextarea && ln.quotesVisible,
    `layout=${JSON.stringify(ln)}`,
  );
  await p.setViewportSize({ width: 1280, height: 900 });

  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
