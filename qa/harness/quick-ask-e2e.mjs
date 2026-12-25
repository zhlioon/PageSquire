// 快捷提问端到端（第三波：真实提交 + 转移 + Esc 逐层 + 旧用例保留）。
// 真实构建 + 无头 Edge + 全新 profile；模型指向本机 mock（chat-completions SSE），
// 可按需扣住/放行、注入失败、记录每个请求体；不再使用第一波的 data-ps-qa-quick-ask 测试桥。
// 命令（在仓库任意根目录）：
//   PS_DIST=.scratch/dist-a PS_QA_PROFILE=<全新目录> node qa/harness/quick-ask-e2e.mjs
// 覆盖（任务书 A-final R5.1–R5.8 与第一波保留矩阵）：
//   R5.1 空闲提交：1 次请求、选段＋追问与页面正文分列、收起动画、面板仍收起、
//        主输入框草稿原样、红点、连按 Enter 只有 1 次请求
//   R5.2 回答中提交 → 入队（待发送 1 可见、小窗「发送后排队」）、前条完成后恰再发 1 次且带前答
//   R5.3 队列满：小窗保留、输入在、「待发送队列已满」、无收起动画、不入队
//   R5.5 模型未配置：提示＋「去配置模型」、发送禁用、点它开 ?model= 设置页、配置后提交成功
//   R5.6 面板展开时提交：小窗直消无动画、面板保持展开、主草稿与已加引用原样
//   R5.7 请求失败：失败消息＋重试、红点、面板不自动展开
//   R5.8 转移：光标/选区恢复、恰 1 条引用、0 次请求、草稿清、主草稿与其他引用原样；
//        同页同文不同追问 → 两条并存；相同 → 仍 1 条；页面切换 → 不转移有提示
//   R8 Esc 逐层先关小窗（面板收起/展开、焦点在小窗/宿主页）
//   R3 页面切换/刷新清小窗与临时草稿
//   r2 新增（验收问题 2/3/5）：
//   S6b 钉住既定行为——面板展开时网页上真实拖选 → 面板收起 → 小窗流程照常
//       （用户 2026-12-23 确认：划选时收起面板是期望行为，只钉住不改产品）
//   S10h–S10k 布局随输入长高：引用行与输入框零重叠、输入框完全在容器内、容器在视口
//       边距内、不与选区重叠；换侧；限高时输入框内部滚动
//   S11f 转移保留反向选区的活动端（selectionDirection backward 照原样恢复）
//   保留：草稿隔离恢复、快捷键矩阵、设置开关、定位、动画细节、键盘细节、设置页快捷键分类
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('quick-ask-e2e');
const ctx = await launchEdge();

const PAGE_MAINBODY = 'MAINBODYMARK 页尾段落用于验证选区提问同时附带正文。';
const pageHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>快捷提问测试页</title><style>
body { margin: 24px; font: 16px/1.9 sans-serif; }
#host-ta { width: 360px; font: 16px/1.6 sans-serif; }
#p-narrow { max-width: 240px; }
#p-right { width: 200px; margin-left: auto; margin-right: 12px; }
</style></head><body>
<p id="p-a">这里的金色麦田随风起伏。</p>
<p id="p-b">山坡上紫色葡萄园连绵不绝。</p>
<p id="p-c">湖畔的白色芦苇轻轻摇曳。</p>
<textarea id="host-ta" rows="3">这是宿主页输入框里的一段文字，用来验证输入框内快捷键不触发快捷提问。</textarea>
<p id="p-narrow">窄栏段落：这一段故意限制宽度让它折成多行，用来验证多行选区时小窗不遮挡选中文字且完全落在视口之内，继续补充更多文字让段落至少折成三行以上才够用。</p>
<p id="p-right">靠右段落定位。</p>
<div style="height:900px">滚动垫一</div>
<p id="p-deep">深入页面中部的段落，滚动之后选中它验证小窗跟随滚动实时重定位。</p>
<div style="height:900px">滚动垫二</div>
<p id="p-tail">${PAGE_MAINBODY}</p>
<script>document.body.addEventListener('click', () => { window.__psQaClicks = (window.__psQaClicks || 0) + 1; });</script>
</body></html>`;

// ---- 模型 mock：可扣住（holdNext 计数）、可注错（failStatus）、可换回复（replyText）、记录 body ----
const bodies = [];
let requestCount = 0;
let holdNext = 0;
const held = []; // 被扣住的放行函数（FIFO）
let replyText = '第一答';
let failStatus = 0;
const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(pageHtml);
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    requestCount++;
    try { bodies.push(JSON.parse(raw)); } catch { bodies.push(null); }
    if (failStatus) {
      res.writeHead(failStatus, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'mock failure' } }));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const release = () => {
      try {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: replyText }, finish_reason: 'stop' }] }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } catch { /* 客户端已中止 */ }
    };
    if (holdNext > 0) { holdNext--; held.push(release); return; }
    release();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;
const releaseAll = () => { while (held.length) held.shift()(); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (fn, timeoutMs = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return true;
    await sleep(120);
  }
  return false;
};

let p = null;
let ctrl = null;

// ---- 播种：清会话、设置项、（可选）模型档案；内容脚本侧经 storage 变化自愈 ----
const seed = async ({ model = true } = {}) => {
  await ctrl.evaluate(async ({ baseUrl }) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.') || k.startsWith('ps.q.') || k.startsWith('ps.pages.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
    const patch = {
      'ps.settings': { ...s, autoExpand: false, sessionPerTab: false },
      'ps.ui': { ...ui, floatingVisible: false },
      'ps.wizardDone': true,
    };
    if (baseUrl) {
      patch['ps.modelProfiles.local'] = [
        { id: 'qa-suite-mock', name: 'QA套件mock', provider: '自定义', protocol: 'chat-completions', baseUrl, apiKey: 'k', model: 'm' },
      ];
      patch['ps.modelProfiles.meta'] = { sync: false, initialized: true, activeId: 'qa-suite-mock' };
    } else {
      // 无模型分支：档案整体清掉（background 回 blocked='missing'）
      await chrome.storage.local.remove(['ps.modelProfiles.local', 'ps.modelProfiles.meta']);
    }
    await chrome.storage.local.set(patch);
  }, { baseUrl: model ? `http://127.0.0.1:${port}` : null });
};
const seedNoModel = seed.bind(null, { model: false });
const patchSettings = async (patch) => {
  await ctrl.evaluate(async (patch) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...cur, ...patch } });
  }, patch);
  await sleep(800);
};

// ---- 宿主页操作 ----
const scriptSelect = (id, startIdx, len) =>
  p.evaluate(({ id, startIdx, len }) => {
    const el = document.getElementById(id);
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const n = walker.nextNode();
    if (!n) return null;
    const r = document.createRange();
    r.setStart(n, startIdx);
    r.setEnd(n, Math.min(startIdx + len, n.textContent.length));
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    return String(sel);
  }, { id, startIdx, len });
const scriptSelectRange = (fromId, fromIdx, toId, toIdx) =>
  p.evaluate(({ fromId, fromIdx, toId, toIdx }) => {
    const textNodeOf = (id) => {
      const walker = document.createTreeWalker(document.getElementById(id), NodeFilter.SHOW_TEXT);
      return walker.nextNode();
    };
    const a = textNodeOf(fromId);
    const b = textNodeOf(toId);
    if (!a || !b) return null;
    const r = document.createRange();
    r.setStart(a, fromIdx);
    r.setEnd(b, Math.min(toIdx, b.textContent.length));
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    return String(sel).length;
  }, { fromId, fromIdx, toId, toIdx });
const clearSelection = () => p.evaluate(() => document.getSelection()?.removeAllRanges());
const pressCombo = (key, target = 'body', over = {}) =>
  p.evaluate(({ key, target, over }) => {
    const el = target === 'body' ? document.body : target === 'host' ? document.getElementById('__pagesquire_host__') : document.querySelector(target);
    const e = new KeyboardEvent('keydown', { key, altKey: true, cancelable: true, bubbles: true, ...over });
    el.dispatchEvent(e);
    return e.defaultPrevented;
  }, { key, target, over });
/** 在视口内选段落并打开小窗（点图标） */
const openQuickAsk = async (id, startIdx, len) => {
  await scriptSelect(id, startIdx, len);
  await p.getByTestId('btn-page-quote').waitFor({ state: 'visible', timeout: 4000 });
  await p.getByTestId('btn-page-quote').click();
  await p.getByTestId('quick-ask').waitFor({ state: 'visible', timeout: 4000 });
  await sleep(120); // 等定位与聚焦落定
};
/** 点主图标把小窗转移到主面板（等编辑态出现） */
const transferViaBall = async () => {
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('quote-question').waitFor({ state: 'visible', timeout: 6000 });
  await sleep(150);
};
const closeQA = async () => {
  await p.keyboard.press('Escape');
  await p.getByTestId('quick-ask').waitFor({ state: 'hidden', timeout: 2500 });
};

// ---- 小窗状态读取 ----
const inputFocused = () =>
  p.evaluate(() => {
    const a = document.querySelector('#__pagesquire_host__')?.shadowRoot?.activeElement;
    return a?.getAttribute?.('data-testid') === 'quick-ask-input';
  });
const inputValue = () =>
  p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask-input]')?.value ?? null);
const hintVisible = async (timeout = 2500) => {
  try { await p.getByTestId('quick-ask-hint').waitFor({ state: 'visible', timeout }); return true; } catch { return false; }
};
const hintText = () =>
  p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask-hint]')?.textContent ?? '');
const sendDisabled = () => p.getByTestId('quick-ask-send').isDisabled();
const qaRect = () =>
  p.evaluate(() => {
    const el = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  });
const selRows = () =>
  p.evaluate(() => {
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount) return [];
    return [...sel.getRangeAt(0).getClientRects()]
      .filter((r) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth)
      .map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
  });
/** 小窗容器/引用行/输入框矩形与输入框滚动状态（r2 布局用例用） */
const qaInnerRects = () =>
  p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const box = root.querySelector('[data-testid=quick-ask]');
    if (!box) return null;
    const rectOf = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const input = box.querySelector('[data-testid=quick-ask-input]');
    return {
      box: rectOf(box),
      quote: rectOf(box.querySelector('[data-testid=quick-ask-quote]')),
      input: rectOf(input),
      inputScrollH: input.scrollHeight,
      inputClientH: input.clientHeight,
    };
  });
const dumpQAState = () =>
  p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__')?.shadowRoot;
    const qa = root?.querySelector('[data-testid=quick-ask]');
    return {
      qa: !!qa,
      style: qa?.getAttribute('style') ?? null,
      active: root?.activeElement?.getAttribute?.('data-testid') ?? String(root?.activeElement?.tagName ?? 'none'),
      selection: String(document.getSelection()).slice(0, 20),
      icon: !!root?.querySelector('[data-testid=btn-page-quote]'),
      ghost: !!root?.querySelector('[data-testid=quick-ask-ghost]'),
      ball: !!root?.querySelector('[data-testid=ps-ball]'),
    };
  }).catch(() => null);
const qaVisible = async (timeout = 4000) => {
  try {
    await p.getByTestId('quick-ask').waitFor({ state: 'visible', timeout });
    return true;
  } catch (e) {
    console.log('[dbg qaVisible timeout]', JSON.stringify(await dumpQAState()));
    throw e;
  }
};
const qaHidden = async (timeout = 4000) => {
  try {
    await p.getByTestId('quick-ask').waitFor({ state: 'hidden', timeout });
    return true;
  } catch (e) {
    console.log('[dbg qaHidden timeout]', JSON.stringify(await dumpQAState()));
    throw e;
  }
};

// ---- 动画捕获（页面内轮询，避免 CDP 往返错过短动画）----
const enterCapture = (windowMs = 2500) =>
  p.evaluate((windowMs) => new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      const box = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask]');
      if (box) {
        const anims = box.getAnimations();
        if (anims.length) return resolve({ found: true, duration: Number(anims[0].effect.getTiming().duration) });
      }
      if (Date.now() - t0 > windowMs) return resolve({ found: false });
      setTimeout(tick, 5);
    };
    tick();
  }), windowMs);
const ghostCapture = (windowMs = 3000) =>
  p.evaluate((windowMs) => new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      const g = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask-ghost]');
      if (g) {
        const a = g.getAnimations()[0];
        if (a) {
          const kfs = a.effect.getKeyframes();
          const last = kfs[kfs.length - 1] ?? {};
          const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(String(last.transform ?? ''));
          return resolve({
            found: true,
            duration: Number(a.effect.getTiming().duration),
            dx: m ? parseFloat(m[1]) : null,
            dy: m ? parseFloat(m[2]) : null,
          });
        }
      }
      if (Date.now() - t0 > windowMs) return resolve({ found: false });
      setTimeout(tick, 15);
    };
    tick();
  }), windowMs);
const ballCenter = () =>
  p.evaluate(() => {
    const b = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=ps-ball]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });

// ---- 面板与存储 ----
const openPanel = async () => {
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'visible', timeout: 8000 });
  const t0 = Date.now();
  while (Date.now() - t0 < 3000 && !(await p.evaluate(() =>
    document.querySelector('#__pagesquire_host__')?.shadowRoot?.activeElement?.getAttribute?.('data-testid') === 'ps-composer'))) await sleep(120);
};
const composerValue = () =>
  p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=ps-composer]')?.value ?? null);
const ballDotVisible = () => p.getByTestId('ball-dot').isVisible().catch(() => false);
/** needle 是问题或选段追问；模拟回答固定，不能用问题文字去匹配回答。 */
const waitReplyStored = (needle, timeoutMs = 15000) =>
  waitUntil(async () => ctrl.evaluate(async (needle) => {
    const ids = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? [];
    for (const sid of ids) {
      const s = (await chrome.storage.local.get('ps.s.' + sid))['ps.s.' + sid];
      if (!s) continue;
      const [q, a] = s.messages.slice(-2);
      if (q?.role !== 'user' || a?.role !== 'assistant' || !a.content?.trim() || a.error) continue;
      if (!needle || q.content.includes(needle) || q.quotes?.some((quote) => quote.question.includes(needle))) return true;
    }
    return false;
  }, needle), timeoutMs);
const activeSessionId = () => ctrl.evaluate(async () => (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? null);
/** 面板展开时等流式收尾（生成中按 Esc 是「先停止」而非收面板，收面板前必须先落定） */
const waitPanelSettled = () =>
  waitUntil(async () => p.evaluate(() =>
    !document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=btn-stop]')), 15000);
const queueCountText = async () => {
  const t = await p.getByTestId('queue-count').textContent({ timeout: 1500 }).catch(() => null);
  return t;
};

try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');
  await seed({ model: true });
  await ctrl.reload({ waitUntil: 'domcontentloaded' });
  await sleep(400);

  p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  await p.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });

  // ==================== S2 真实提交基础（R5.1，面板收起、空闲） ====================
  // 先发一轮建立会话，再在主输入框留草稿（草稿随会话作用域保存；保护断言用）
  await openPanel();
  await p.getByTestId('ps-composer').fill('首轮建会话');
  await p.getByTestId('btn-send').click();
  await waitReplyStored('首轮建会话', 15000);
  await waitPanelSettled();
  await p.getByTestId('ps-composer').fill('主草稿保留');
  await p.keyboard.press('Escape');
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);

  await openQuickAsk('p-a', 3, 4); // 金色麦田
  const e10cDisabled = await sendDisabled();
  rec.record('S2a-empty-send-disabled', e10cDisabled, `disabled=${e10cDisabled}`);

  await p.getByTestId('quick-ask-input').fill('所选追问一');
  const beforeRequests = requestCount;
  const ghostP = ghostCapture();
  await p.keyboard.press('Enter');
  const reqOk = await waitUntil(() => requestCount === beforeRequests + 1, 10000);
  const lastBody = bodies.at(-1);
  const users = (lastBody?.messages ?? []).filter((m) => m.role === 'user');
  const lastUser = String(users.at(-1)?.content ?? '');
  const bodyOk = lastUser.includes('【用户在页面选中的文字】') && lastUser.includes('金色麦田')
    && lastUser.includes('所选追问一') && !lastUser.includes('MAINBODYMARK')
    && lastBody.messages.some((m) => m.role === 'system' && m.content.includes('【当前页面正文') && m.content.includes('MAINBODYMARK'));
  const ghost = await ghostP;
  const qaGone = await qaHidden(4000).then(() => true).catch(() => false);
  await sleep(300);
  const ghostLeft = (await p.getByTestId('quick-ask-ghost').count()) === 0;
  const ballStill = await p.getByTestId('ps-ball').isVisible();
  const dotOk = await waitUntil(() => ballDotVisible(), 10000);
  rec.record('S2b-real-submit-single-request', reqOk && bodyOk, `req=${requestCount - beforeRequests} bodyOk=${bodyOk} last=${JSON.stringify(lastUser.slice(0, 60))}`);
  rec.record('S2c-collapse-anim-panel-still', ghost.found && ghost.duration <= 220 && qaGone && ghostLeft && ballStill,
    `ghost=${JSON.stringify(ghost)} gone=${qaGone} ghostLeft=${ghostLeft} ball=${ballStill}`);
  rec.record('S2d-ball-dot-after-answer', dotOk, `dot=${dotOk}`);

  // 主输入框草稿原样、引用清单没有被 quick 提交写入
  await openPanel();
  const s2Composer = await composerValue();
  const s2Quotes = await p.evaluate(() => !!document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=composer-quotes]'));
  rec.record('S2e-composer-draft-untouched', s2Composer === '主草稿保留' && !s2Quotes, `composer=${JSON.stringify(s2Composer)} quotes=${s2Quotes}`);
  await p.keyboard.press('Escape');
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);

  // 连按 Enter 只有 1 次请求（提交中防重复）
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('连按提交');
  const beforeDouble = requestCount;
  await p.evaluate(() => {
    const input = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask-input]');
    for (let i = 0; i < 2; i++) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  });
  const dblOk = await waitUntil(() => requestCount === beforeDouble + 1, 10000);
  await sleep(600);
  rec.record('S2f-double-enter-single-request', dblOk && requestCount === beforeDouble + 1, `delta=${requestCount - beforeDouble}`);
  await qaHidden(5000).catch(() => {});
  await waitReplyStored('连按提交', 15000);

  // Shift+Enter 换行（不提交）
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('第一行');
  const beforeShift = requestCount;
  await p.keyboard.press('Shift+Enter');
  await sleep(150);
  const shiftVal = await inputValue();
  rec.record('S2g-shift-enter-newline', (await p.getByTestId('quick-ask').isVisible()) && (shiftVal ?? '').includes('\n') && requestCount === beforeShift,
    `val=${JSON.stringify(shiftVal)} delta=${requestCount - beforeShift}`);
  await closeQA();

  // ==================== S3 回答中提交 → 入队（R5.2） ====================
  replyText = '第一答';
  holdNext = 1;
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('在途回答一');
  const s3First = requestCount;
  await p.keyboard.press('Enter');
  await waitUntil(() => requestCount === s3First + 1 && held.length > 0, 10000); // 已发出并被扣住
  await qaHidden(5000).catch(() => {}); // sent：小窗收起
  // 忙时第二问：busy 提示 + queued
  await openQuickAsk('p-b', 3, 9);
  const busyHint = await hintVisible(2000) ? await hintText() : '';
  await p.getByTestId('quick-ask-input').fill('排队第二问');
  const s3Before = requestCount;
  const gP2 = ghostCapture();
  await p.keyboard.press('Enter');
  const g2 = await gP2;
  const s3QueuedGone = await qaHidden(4000).then(() => true).catch(() => false);
  const s3NoNewReq = requestCount === s3Before;
  rec.record('S3a-busy-hint-queued', busyHint.includes('发送后排队') && g2.found && s3QueuedGone && s3NoNewReq,
    `hint=${JSON.stringify(busyHint)} ghost=${g2.found} gone=${s3QueuedGone} delta=${requestCount - s3Before}`);

  // 主面板里「待发送 1」可见；随后先收面板再放行（放行后第二问流式中，Esc 是先停止）
  await openPanel();
  const qCount = await queueCountText();
  rec.record('S3b-queue-bar-count-1', qCount === '1', `count=${JSON.stringify(qCount)}`);
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await releaseAll(); // 放行第一答 → 完成后自动接续第二问
  const s3ReqOk = await waitUntil(() => requestCount === s3Before + 1, 15000);
  const secondBody = bodies.at(-1);
  const secondUsers = (secondBody?.messages ?? []).filter((m) => m.role === 'user');
  const carriesPrev = (JSON.stringify(secondBody?.messages ?? [])).includes('第一答')
    && String(secondUsers.at(-1)?.content ?? '').includes('排队第二问');
  rec.record('S3c-resume-dispatch-next', s3ReqOk && carriesPrev, `reqOk=${s3ReqOk} carries=${carriesPrev}`);
  rec.record('S3d-focus-only-this-turn', secondUsers.at(-1)?.content.includes('紫色葡萄园')
    && !secondUsers.at(-1)?.content.includes('金色麦田')
    && secondUsers.slice(0, -1).every((m) => !m.content.includes('【用户在页面选中的文字】'))
    && secondBody.messages.some((m) => m.role === 'system' && m.content.includes('MAINBODYMARK')));
  await waitReplyStored('排队第二问', 15000);

  // ==================== S4 队列满（R5.3） ====================
  replyText = '满载答';
  holdNext = 1;
  await openPanel();
  await p.getByTestId('ps-composer').fill('满载第一问');
  await p.getByTestId('btn-send').click();
  await waitUntil(() => held.length > 0, 10000);
  for (let i = 2; i <= 11; i++) {
    const before = requestCount;
    await p.getByTestId('ps-composer').fill(`满载第${i}问`);
    await p.getByTestId('btn-send').click();
    const okQ = await waitUntil(async () => (await queueCountText()) === String(i - 1), 8000);
    if (!okQ) throw new Error(`第 ${i} 问未入队（queue-count 未到 ${i - 1}）`);
    if (requestCount !== before) throw new Error('排队不应触发模型请求');
  }
  // 首问在途（流式中）：用收起按钮收面板，不按 Esc（生成中 Esc=先停止）
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);
  // 队列 10 条满：小窗提交 → full 保留
  await openQuickAsk('p-b', 3, 9);
  await p.getByTestId('quick-ask-input').fill('满了还要发');
  const s4Before = requestCount;
  const gNeg = ghostCapture(900);
  await p.keyboard.press('Enter');
  const gNegRes = await gNeg;
  await sleep(400);
  const s4Still = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  const s4Val = await inputValue();
  const s4Hint = await hintVisible(2000) ? await hintText() : '';
  rec.record('S4-queue-full-retained', s4Still && s4Val === '满了还要发' && !gNegRes.found
    && s4Hint.includes('待发送队列已满') && requestCount === s4Before,
    `open=${s4Still} val=${JSON.stringify(s4Val)} ghost=${gNegRes.found} hint=${JSON.stringify(s4Hint)} delta=${requestCount - s4Before}`);
  await closeQA();
  await clearSelection();
  // 清场：放行 10 条，等队列清空（在收起态等待，不占焦点）
  releaseAll();
  await waitUntil(async () => {
    const ids = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? []);
    for (const sid of ids) {
      const q = (await ctrl.evaluate(async (sid) => (await chrome.storage.local.get('ps.q.' + sid))['ps.q.' + sid], sid));
      if (q && ((q.items?.length ?? 0) > 0 || q.inflight)) return false;
    }
    return true;
  }, 60000);
  await sleep(400);

  // ==================== S5 动画细节（真实提交路径） ====================
  // 呼出动画 ≤150ms（先启动轮询再点图标）
  const entP5 = enterCapture();
  await openQuickAsk('p-a', 3, 4);
  const ent5 = await entP5;
  rec.record('S5a-enter-anim', ent5.found && ent5.duration <= 150, `enter=${JSON.stringify(ent5)}`);
  await closeQA();
  // 收起残影指向球实际位置；拖球后目标随之变化
  const collapseOnce = async (label) => {
    const boxNow = await qaRect();
    const ballNow = await ballCenter();
    const expectDx = ballNow.x - (boxNow.left + boxNow.width / 2);
    const expectDy = ballNow.y - (boxNow.top + boxNow.height / 2);
    const gP = ghostCapture();
    await p.getByTestId('quick-ask-send').click();
    const g = await gP;
    const gone = await qaHidden(3000).then(() => true).catch(() => false);
    await sleep(400);
    const ghostLeft = (await p.getByTestId('quick-ask-ghost').count()) === 0;
    // dy 容差 32：提交等待期间「发送后排队」提示行会短暂渲染（探针实测提交后 ~13ms，
    // 容器 +28.4px＝提示行 20.4＋间距 8，中心下移 ≤14.2px），动画起点取关闭时刻的实际
    // 盒体。修复前容器被 maxHeight 锁死、提示行溢出在容器矩形之外量不到，此容差是
    // 记录该既有行为，不是放宽动画目标断言（dx 保持精确；动画时长与目标仍是强断言）。
    const ok = g.found && g.duration <= 220 && g.dx !== null
      && Math.abs(g.dx - expectDx) < 6 && Math.abs(g.dy - expectDy) < 32 && gone && ghostLeft;
    rec.record(label, ok, `anim=${JSON.stringify(g)} expect=(${expectDx.toFixed(1)},${expectDy.toFixed(1)}) gone=${gone} ghostLeft=${ghostLeft}`);
  };
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('残影指向球');
  await collapseOnce('S5b-collapse-anim-to-ball');
  const ballBox = await p.getByTestId('ps-ball').boundingBox();
  await p.mouse.move(ballBox.x + ballBox.width / 2, ballBox.y + ballBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(320, 320, { steps: 8 });
  await p.mouse.up();
  await sleep(300);
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('拖球后再看残影');
  await collapseOnce('S5c-collapse-target-follows-ball');
  // 动画期间点击网页不被拦截、立即可再次划选
  await scriptSelect('p-a', 3, 4);
  await sleep(100);
  await p.getByTestId('btn-page-quote').click().catch(() => undefined);
  await qaVisible(2500).catch(() => undefined);
  await p.getByTestId('quick-ask-input').fill('动画期点击');
  const clickBefore = await p.evaluate(() => window.__psQaClicks || 0);
  const gP3 = ghostCapture();
  await p.getByTestId('quick-ask-send').click();
  const g3 = await gP3;
  await p.mouse.click(760, 480);
  await sleep(120);
  const clickAfter = await p.evaluate(() => window.__psQaClicks || 0);
  await scriptSelect('p-b', 3, 9);
  await sleep(500);
  const iconBack = await p.getByTestId('btn-page-quote').isVisible().catch(() => false);
  rec.record('S5d-ghost-not-block-page', g3.found && clickAfter === clickBefore + 1 && iconBack,
    `anim=${g3.found} clicks=${clickBefore}->${clickAfter} iconBack=${iconBack}`);
  await p.getByTestId('btn-page-quote').click().catch(() => undefined);
  await qaVisible(2500).catch(() => undefined);
  await closeQA();
  await clearSelection();
  // reduced-motion：无呼出动画、提交无残影
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await openQuickAsk('p-a', 3, 4);
  const rmEnter = await enterCapture(700);
  await p.getByTestId('quick-ask-input').fill('无动画模式');
  const gRm = ghostCapture(900);
  await p.getByTestId('quick-ask-send').click();
  const gRmRes = await gRm;
  const rmGone = await qaHidden(3000).then(() => true).catch(() => false);
  rec.record('S5e-reduced-motion', !rmEnter.found && rmGone && !gRmRes.found,
    `enter=${rmEnter.found} gone=${rmGone} ghost=${gRmRes.found}`);
  await p.emulateMedia({ reducedMotion: 'no-preference' });
  await clearSelection();
  await waitReplyStored('无动画模式', 15000);

  // ==================== S6 面板展开时提交（R5.6） ====================
  await openPanel();
  await p.getByTestId('ps-composer').fill('面板开草稿保留');
  await p.getByTestId('btn-send').click();
  await waitReplyStored('面板开草稿保留', 15000);
  // 面板内划选回答加一条引用（原有引用，转移与提交都不该动它）
  {
    await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const el = root.querySelector('.messages');
      el.style.scrollBehavior = 'auto';
      el.scrollTop = el.scrollHeight;
    });
    await sleep(300);
    const pts = await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const src = [...root.querySelectorAll('[data-quote-source]')].at(-1);
      if (!src) return null;
      const w = document.createTreeWalker(src, NodeFilter.SHOW_TEXT);
      const n = w.nextNode();
      if (!n) return null;
      const r = document.createRange();
      r.setStart(n, 0);
      r.setEnd(n, Math.min(10, n.textContent.length));
      const rects = [...r.getClientRects()].filter((x) => x.width > 0);
      if (!rects.length) return null;
      return { x1: rects[0].left + 2, y1: rects[0].top + rects[0].height / 2, x2: rects.at(-1).right - 2, y2: rects.at(-1).top + rects[0].height / 2 };
    });
    if (!pts) throw new Error('面板内未找到可划选回答');
    await p.mouse.move(pts.x1, pts.y1);
    await p.mouse.down();
    await p.mouse.move(pts.x2, pts.y2, { steps: 6 });
    await p.mouse.up();
    await sleep(200);
    const followup = p.getByTestId('btn-quote-followup');
    await followup.waitFor({ state: 'visible', timeout: 4000 });
    await followup.click();
    await p.getByTestId('quote-question').waitFor({ state: 'visible', timeout: 4000 });
    await p.getByTestId('quote-question').press('Enter'); // 空追问确认
    await sleep(200);
  }
  await p.getByTestId('ps-composer').fill('面板开草稿保留');
  const s6Quotes1 = await p.evaluate(() =>
    (document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=composer-quotes] [data-testid=quote-summary]')?.textContent ?? '').trim());
  // 网页选区 → Alt+Q 小窗 → 提交
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('面板开时的小窗提问');
  const s6Before = requestCount;
  const gNeg6 = ghostCapture(900);
  await p.getByTestId('quick-ask-send').click();
  const gNeg6Res = await gNeg6;
  const s6Gone = await qaHidden(3000).then(() => true).catch(() => false);
  const s6ReqOk = await waitUntil(() => requestCount === s6Before + 1, 10000);
  const s6Panel = await p.getByTestId('ps-panel').isVisible();
  await waitReplyStored('面板开时的小窗提问', 15000);
  const s6Composer = await composerValue();
  const s6QuotesAfter = await p.evaluate(() =>
    (document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=composer-quotes] [data-testid=quote-summary]')?.textContent ?? '').trim());
  rec.record('S6-panel-open-submit', s6Gone && !gNeg6Res.found && s6ReqOk && s6Panel
    && s6Composer === '面板开草稿保留' && s6QuotesAfter === s6Quotes1,
    `gone=${s6Gone} ghost=${gNeg6Res.found} req=${requestCount - s6Before} panel=${s6Panel} composer=${JSON.stringify(s6Composer)} quotes=${JSON.stringify(s6QuotesAfter)}`);
  await waitPanelSettled();
  // 小窗提交后焦点已落回网页：用收起按钮收面板（Esc 只处理浮窗内按键）
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);

  // ==================== S6b 钉住：面板展开时网页上真实拖选 → 面板收起 → 小窗流程照常 ====================
  // 用户 2026-12-23 确认：「划选时收起面板」是期望行为（外部验收问题 3 的裁定）——本用例
  // 只把这条既定行为钉住，不是缺陷回归。真实鼠标按下/拖动/松开（硬约束 18：落点不在面板上）。
  await p.evaluate(() => { window.scrollTo(0, 0); });
  await sleep(300);
  await openPanel();
  {
    const pts = await p.evaluate(() => {
      const el = document.getElementById('p-a');
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const n = w.nextNode();
      const r = document.createRange();
      r.setStart(n, 3);
      r.setEnd(n, 7);
      const b = r.getBoundingClientRect();
      return { x1: b.left + 1, y1: b.top + b.height / 2, x2: b.right - 1, y2: b.bottom - b.height / 2, text: n.textContent.slice(3, 7) };
    });
    await p.mouse.move(pts.x1, pts.y1);
    await p.mouse.down();
    await sleep(120);
    const collapsedOnDown = !(await p.getByTestId('ps-panel').isVisible().catch(() => false));
    await p.mouse.move(pts.x2, pts.y2, { steps: 5 });
    await p.mouse.up();
    await sleep(250);
    const dragSel = await p.evaluate(() => String(window.getSelection()));
    const stillCollapsed = !(await p.getByTestId('ps-panel').isVisible().catch(() => false));
    await p.getByTestId('btn-page-quote').waitFor({ state: 'visible', timeout: 4000 });
    await p.getByTestId('btn-page-quote').click();
    await qaVisible();
    const panelAfterIcon = await p.getByTestId('ps-panel').isVisible().catch(() => false);
    await p.getByTestId('quick-ask-input').fill('划选收起后的小窗提问');
    const s6bBefore = requestCount;
    await p.keyboard.press('Enter');
    const s6bReq = await waitUntil(() => requestCount === s6bBefore + 1, 10000);
    const s6bGone = await qaHidden(5000).then(() => true).catch(() => false);
    const s6bPanel = !(await p.getByTestId('ps-panel').isVisible().catch(() => false));
    await waitReplyStored('划选收起后的小窗提问', 15000);
    const s6bDot = await waitUntil(() => ballDotVisible(), 10000);
    rec.record('S6b-drag-select-collapses-panel-then-quick-ask',
      collapsedOnDown && dragSel.includes(pts.text) && stillCollapsed && !panelAfterIcon
      && s6bReq && s6bGone && s6bPanel && s6bDot,
      `down=${collapsedOnDown} sel=${JSON.stringify(dragSel)} still=${stillCollapsed} panelAfterIcon=${panelAfterIcon} req=${requestCount - s6bBefore} gone=${s6bGone} panelStayDown=${s6bPanel} dot=${s6bDot}`);
    await sleep(200);
  }

  // ==================== S6c 提示行出现后小窗重新落位（QA 退回第 1 轮·退回 2） ====================
  // 视口底部选段 → 小窗放上方；面板提交占住发送锁（请求扣住）期间小窗提交被本地拒绝
  // →「正在发送，请稍候」提示行在打开之后出现，小窗自然高度 +28.4px：必须按自然高度
  // 重新落位——盒底仍贴选区上沿、不盖选段，而不是向下长高压住选段。
  await p.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); });
  await sleep(400);
  {
    holdNext = 1; // 扣住面板提交的请求：发送锁稳定占用，小窗提交必被本地拒绝（S14 的裸时序竞态不进来）
    await openPanel();
    await p.getByTestId('ps-composer').fill('占锁并发提交');
    await scriptSelect('p-tail', 0, 5); // 页尾段落贴视口下沿 → 小窗放上方
    await sleep(200);
    const s6cRows = await selRows();
    const s6cSelTop = s6cRows[0].top;
    await pressCombo('q');
    await qaVisible();
    await sleep(250);
    await p.getByTestId('quick-ask-input').fill('撞锁的这一问');
    await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      root.querySelector('[data-testid=ps-composer]').focus();
    });
    await p.keyboard.press('Enter'); // 面板提交占锁
    await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      root.querySelector('[data-testid=quick-ask-input]').focus();
    });
    await p.keyboard.press('Enter'); // 小窗提交撞锁 → 本地拒绝、提示行出现
    const s6cHintOk = await waitUntil(async () => (await hintVisible(200)) && (await hintText()).includes('稍候'), 6000);
    await sleep(500);
    const m6c = await qaInnerRects();
    const vp6c = await p.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    const boxInVp6c = m6c && m6c.box.left >= 6 && m6c.box.top >= 6 && m6c.box.right <= vp6c.w - 6 && m6c.box.bottom <= vp6c.h - 6;
    const inputInBox6c = m6c && m6c.input.top >= m6c.box.top - 0.5 && m6c.input.bottom <= m6c.box.bottom + 0.5;
    const selOverlap6c = m6c ? Math.max(0, Math.min(m6c.box.bottom, s6cRows.at(-1).bottom) - Math.max(m6c.box.top, s6cRows[0].top)) : 999;
    const pinOk6c = m6c ? Math.abs(m6c.box.bottom - (s6cSelTop - 8)) < 3 : false;
    rec.record('S6c-error-hint-reposition-above',
      s6cHintOk && !!m6c && pinOk6c && selOverlap6c === 0 && boxInVp6c && inputInBox6c,
      `hint=${s6cHintOk} pin=${pinOk6c} boxBottom=${m6c?.box.bottom.toFixed(1)} selTop=${s6cSelTop.toFixed(1)} selOverlap=${selOverlap6c.toFixed(1)} boxInVp=${boxInVp6c} inputInBox=${inputInBox6c} box=${JSON.stringify(m6c?.box)}`);
    // 收尾：放行面板回答 → 落库 → 关小窗 → 收面板
    releaseAll();
    await waitReplyStored('占锁并发提交', 15000);
    await waitPanelSettled();
    await p.keyboard.press('Escape'); // 焦点在小窗输入框：Esc 只关小窗（生成中不冒泡停止）
    await qaHidden(3000);
    await p.getByTestId('btn-collapse').click();
    await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
    await sleep(300);
    await clearSelection();
    await p.evaluate(() => { window.scrollTo(0, 0); }); // 本场景把页面留在底部：回滚到顶，后续场景的选段才在视口内
    await sleep(300);
  }

  // ==================== S7 请求失败（R5.7） ====================
  replyText = '失败前文本';
  failStatus = 500;
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('失败注入提问');
  const s7Before = requestCount;
  await p.keyboard.press('Enter');
  const s7Req = await waitUntil(() => requestCount === s7Before + 1, 10000);
  await qaHidden(5000).catch(() => {}); // sent：提交成功小窗收起（失败发生在回答阶段）
  const s7Dot = await waitUntil(() => ballDotVisible(), 12000);
  await openPanel();
  const s7Retry = await p.getByTestId('btn-retry-reply').isVisible().catch(() => false);
  const s7ErrText = await p.evaluate(() =>
    [...document.querySelectorAll('__x__', document.querySelector('#__pagesquire_host__').shadowRoot.querySelectorAll('.msg-error, [data-testid=btn-retry-reply]'))].length);
  void s7ErrText;
  rec.record('S7-request-failure-retry-dot', s7Req && s7Dot && s7Retry, `req=${requestCount - s7Before} dot=${s7Dot} retry=${s7Retry}`);
  failStatus = 0;
  await p.locator('#p-tail').evaluate((el) => { el.textContent = 'CHANGED_AFTER_FAILURE'; });
  await p.getByTestId('btn-retry-reply').click();
  const retried = await waitUntil(() => requestCount > s7Before + 1);
  const retryBody = JSON.stringify(bodies.at(-1)?.messages ?? []);
  rec.record('S7b-retry-keeps-selection-and-page', retried && retryBody.includes('MAINBODYMARK')
    && !retryBody.includes('CHANGED_AFTER_FAILURE') && retryBody.includes('金色麦田') && retryBody.includes('失败注入提问'));
  await p.locator('#p-tail').evaluate((el, text) => { el.textContent = text; }, PAGE_MAINBODY);
  await waitPanelSettled();
  // 重试成功后重试按钮被移除，键盘焦点可能已经回到宿主页。
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);

  // ==================== S8 Esc 逐层先关小窗（R8） ====================
  // a) 面板收起 + 焦点在小窗：Esc 只关小窗，面板保持收起
  await openQuickAsk('p-a', 3, 4);
  await p.keyboard.press('Escape');
  const i1Gone = await qaHidden(2500).then(() => true).catch(() => false);
  const i1Ball = await p.getByTestId('ps-ball').isVisible();
  rec.record('S8a-esc-collapsed-qa-only', i1Gone && i1Ball, `gone=${i1Gone} ball=${i1Ball}`);
  // b) 面板展开 + 焦点在小窗：Esc 只关小窗、面板不收；再按 Esc 才收面板
  await openPanel();
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.keyboard.press('Escape');
  const i2QaGone = await qaHidden(2500).then(() => true).catch(() => false);
  const i2Panel = await p.getByTestId('ps-panel').isVisible();
  // 再按一次 Esc 走原有逐层链收面板（焦点仍在浮窗内——小窗关闭后焦点回到触发路径上；
  // 若焦点已滑出浮窗则用收起按钮兜底，断言只关心「面板未随第一次 Esc 收起」）
  await p.keyboard.press('Escape');
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 }).catch(() => undefined);
  if (await p.getByTestId('ps-panel').isVisible().catch(() => false)) {
    await p.getByTestId('btn-collapse').click();
    await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  }
  rec.record('S8b-esc-open-panel-qa-first', i2QaGone && i2Panel, `qaGone=${i2QaGone} panelStayed=${i2Panel}`);
  await sleep(200);
  // c) 焦点在宿主 textarea（不在小窗）+ 小窗开：Esc 仍先关小窗
  await openQuickAsk('p-a', 3, 4);
  await p.evaluate(() => document.getElementById('host-ta').focus());
  await sleep(100);
  await p.keyboard.press('Escape');
  const i3Gone = await qaHidden(2500).then(() => true).catch(() => false);
  rec.record('S8c-esc-focus-outside-qa', i3Gone, `gone=${i3Gone}`);
  await clearSelection();

  // ==================== S9 草稿隔离/恢复 + 快捷键矩阵（第一波保留） ====================
  // 草稿：两段互不覆盖、同段恢复
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('甲的问题');
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  await openQuickAsk('p-b', 3, 9);
  await p.getByTestId('quick-ask-input').fill('乙的问题');
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  await openQuickAsk('p-a', 3, 4);
  const d1 = await inputValue();
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  await openQuickAsk('p-b', 3, 9);
  const d2 = await inputValue();
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('S9a-drafts-independent', d1 === '甲的问题' && d2 === '乙的问题', `a=${JSON.stringify(d1)} b=${JSON.stringify(d2)}`);

  // 快捷键矩阵（合成事件，均不涉及提交）
  const noSelIntercepted = await (async () => { await clearSelection(); await sleep(200); return pressCombo('q'); })();
  const noSelOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('S9b-no-selection-not-intercepted', !noSelIntercepted && !noSelOpened, `intercepted=${noSelIntercepted} opened=${noSelOpened}`);
  await p.evaluate(() => { const el = document.getElementById('host-ta'); el.focus(); el.setSelectionRange(2, 6); });
  const taIntercepted = await pressCombo('q', '#host-ta');
  const taOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('S9c-editable-target-not-intercepted', !taIntercepted && !taOpened, `intercepted=${taIntercepted} opened=${taOpened}`);
  await openPanel();
  const inPanel1 = await pressCombo('q', 'body');
  const inPanel2 = await pressCombo('q', 'host');
  const inPanelOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('S9d-inside-panel-not-open', !inPanel1 && !inPanel2 && !inPanelOpened, `body=${inPanel1} host=${inPanel2} opened=${inPanelOpened}`);
  await p.keyboard.press('Escape');
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(200);
  await scriptSelect('p-a', 3, 4);
  const compIntercepted = await pressCombo('q', 'body', { isComposing: true });
  const compOpened1 = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  const compNormal = await pressCombo('q');
  const compOpened2 = await qaVisible(3000).then(() => true).catch(() => false);
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('S9e-composing-ignored', !compIntercepted && !compOpened1 && compNormal && compOpened2,
    `composing=${compIntercepted}/${compOpened1} normal=${compNormal}/${compOpened2}`);
  // 禁用与自定义键（设置热更新）
  await patchSettings({ panelShortcuts: { quickAsk: '' } });
  await scriptSelect('p-a', 3, 4);
  const disIntercepted = await pressCombo('q');
  const disOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('S9f-disabled-not-intercepted', !disIntercepted && !disOpened, `intercepted=${disIntercepted} opened=${disOpened}`);
  await patchSettings({ panelShortcuts: { quickAsk: 'Alt+K' } });
  const oldIntercepted = await pressCombo('q');
  const oldOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  const newIntercepted = await pressCombo('k');
  const newOpened = await qaVisible(3000).then(() => true).catch(() => false);
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('S9g-custom-key', !oldIntercepted && !oldOpened && newIntercepted && newOpened,
    `old=${oldIntercepted}/${oldOpened} new=${newIntercepted}/${newOpened}`);
  await patchSettings({ panelShortcuts: {} });
  await clearSelection();
  // 图标关 → 快捷键仍可用；两者都关 → 都不可用
  await patchSettings({ pageQuoteButton: false });
  await scriptSelect('p-a', 3, 4);
  await sleep(500);
  const iconGone = !(await p.getByTestId('btn-page-quote').isVisible().catch(() => false));
  const altQ1 = await pressCombo('q');
  const altQ1Opened = await qaVisible(3000).then(() => true).catch(() => false);
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('S9h-icon-off-shortcut-works', iconGone && altQ1 && altQ1Opened, `iconGone=${iconGone} intercepted=${altQ1} opened=${altQ1Opened}`);
  await patchSettings({ panelShortcuts: { quickAsk: '' } });
  await clearSelection();
  await sleep(300);
  await scriptSelect('p-a', 3, 4);
  await sleep(500);
  const iconGone2 = !(await p.getByTestId('btn-page-quote').isVisible().catch(() => false));
  const altQ2 = await pressCombo('q');
  const altQ2Opened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('S9i-both-off-neither-works', iconGone2 && !altQ2 && !altQ2Opened, `iconGone=${iconGone2} intercepted=${altQ2} opened=${altQ2Opened}`);
  await patchSettings({ pageQuoteButton: true, panelShortcuts: {} });
  await clearSelection();

  // ==================== S10 定位（第一波保留） ====================
  const vw = () => p.evaluate(() => innerWidth);
  const vh = () => p.evaluate(() => innerHeight);
  const openAndCheckPlacement = async (label, { allowOverlap = false, expectPlacement = null, expectLeftNear = null } = {}) => {
    const allRows = await selRows();
    const rows = allRows.filter((r) => r.bottom - r.top <= 120);
    await pressCombo('q');
    await qaVisible();
    await sleep(120);
    const box = await qaRect();
    const W = await vw(), H = await vh();
    const inViewport = box.left >= 6 && box.top >= 6 && box.right <= W - 6 && box.bottom <= H - 6;
    let noOverlap = true;
    let hitRows = null;
    if (!allowOverlap) {
      for (const r of rows) {
        const ox = Math.min(box.right, r.right) - Math.max(box.left, r.left);
        const oy = Math.min(box.bottom, r.bottom) - Math.max(box.top, r.top);
        if (ox > 1 && oy > 1) { noOverlap = false; hitRows = { r: { ...r }, ox, oy }; break; }
      }
    }
    const placement = await p.evaluate(() => {
      const el = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask]');
      if (!el) return null;
      const originY = (el.style.transformOrigin || '').trim().split(/\s+/)[1];
      return originY === '0%' ? 'below' : originY === '100%' ? 'above' : null;
    });
    let leftOk = true;
    if (expectLeftNear !== null && rows.length) {
      leftOk = Math.abs(rows.at(-1).left - box.left) < 12;
    }
    let placementOk = true;
    if (expectPlacement) placementOk = placement === expectPlacement || placement === null;
    rec.record(label, !!box && inViewport && noOverlap && leftOk && placementOk && rows.length > 0,
      `box=${JSON.stringify(box)} rows=${rows.length}/${allRows.length} inVp=${inViewport} noOverlap=${noOverlap} hit=${JSON.stringify(hitRows)} leftOk=${leftOk} placement=${placement}/${expectPlacement}`);
    return box;
  };
  await p.evaluate(() => { document.getElementById('p-deep').scrollIntoView({ block: 'center' }); });
  await sleep(300);
  await scriptSelect('p-deep', 6, 8);
  const e8aBox = await openAndCheckPlacement('S10a-center-below-aligned', { expectPlacement: 'below', expectLeftNear: true });
  const beforeTop = e8aBox.top;
  await p.evaluate(() => window.scrollBy(0, 120));
  await sleep(450);
  const afterBox = await qaRect();
  rec.record('S10b-scroll-follow', !!afterBox && Math.abs((afterBox.top - beforeTop) + 120) < 5,
    `before=${beforeTop} after=${afterBox?.top}`);
  await closeQA();
  await p.evaluate(() => {
    const r = document.getElementById('p-b').getBoundingClientRect();
    window.scrollBy(0, r.top - 60);
  });
  await sleep(300);
  await scriptSelect('p-b', 3, 9);
  await openAndCheckPlacement('S10c-near-top-below', { expectPlacement: 'below' });
  await closeQA();
  await p.evaluate(() => {
    const r = document.getElementById('p-deep').getBoundingClientRect();
    window.scrollBy(0, r.bottom - (innerHeight - 40));
  });
  await sleep(300);
  await scriptSelect('p-deep', 6, 8);
  await openAndCheckPlacement('S10d-near-bottom-above', { expectPlacement: 'above' });
  await closeQA();
  await p.evaluate(() => { document.getElementById('p-narrow').scrollIntoView({ block: 'center' }); });
  await sleep(300);
  await scriptSelect('p-narrow', 0, 60);
  await openAndCheckPlacement('S10e-multi-line-no-overlap', {});
  await closeQA();
  await p.evaluate(() => { window.scrollTo(0, 0); });
  await sleep(300);
  await scriptSelectRange('p-b', 3, 'p-deep', 8);
  const longRows = await selRows();
  const gaps = await p.evaluate((rows) => {
    const first = rows[0], last = rows[rows.length - 1];
    return { below: innerHeight - 8 - (last.bottom + 8), above: first.top - 8 - 8 };
  }, longRows);
  await openAndCheckPlacement('S10f-long-selection', { allowOverlap: Math.max(gaps.below, gaps.above) < 120 });
  await closeQA();
  for (const width of [320, 360, 390]) {
    await p.setViewportSize({ width, height: 700 });
    await sleep(400);
    await p.evaluate(() => { document.getElementById('p-narrow').scrollIntoView({ block: 'center' }); });
    await sleep(200);
    await scriptSelect('p-narrow', 0, 40);
    await pressCombo('q');
    await qaVisible();
    await sleep(120);
    const box = await qaRect();
    const W = await vw();
    const ok = box && box.left >= 6 && box.right <= W - 6 && box.top >= 6 && box.bottom <= 700 - 6;
    rec.record(`S10g-narrow-${width}`, !!ok, `box=${JSON.stringify(box)} vw=${W}`);
    await p.keyboard.press('Escape');
    await qaHidden(2500);
    await clearSelection();
  }
  await p.setViewportSize({ width: 1280, height: 900 });
  await sleep(400);

  // ==================== S10 布局随输入长高（验收问题 2 回归） ====================
  // 逐行输入（Shift+Enter 换行）后断言：引用行与输入框零重叠、输入框完全在容器内、
  // 容器在视口边距内、不与选区矩形重叠；限高时输入框内部滚动。选区矩形在打开小窗
  // 之前量好保存（聚焦输入框后网页选区可能不再绘制）。
  const checkGrowLayout = async (label, rows, { expectLimited = false } = {}) => {
    const m = await qaInnerRects();
    const W = await vw(), H = await vh();
    const quoteOverlap = Math.max(0, Math.min(m.quote.bottom, m.input.bottom) - Math.max(m.quote.top, m.input.top));
    const inputInBox = m.input.left >= m.box.left - 0.5 && m.input.right <= m.box.right + 0.5
      && m.input.top >= m.box.top - 0.5 && m.input.bottom <= m.box.bottom + 0.5;
    const boxInVp = m.box.left >= 6 && m.box.top >= 6 && m.box.right <= W - 6 && m.box.bottom <= H - 6;
    let selOverlap = 0;
    for (const r of rows) {
      const ox = Math.min(m.box.right, r.right) - Math.max(m.box.left, r.left);
      const oy = Math.min(m.box.bottom, r.bottom) - Math.max(m.box.top, r.top);
      if (ox > 1 && oy > 1) selOverlap += ox * oy;
    }
    const limitedOk = !expectLimited || m.inputScrollH > m.inputClientH;
    rec.record(label, quoteOverlap < 0.5 && inputInBox && boxInVp && selOverlap === 0 && limitedOk,
      `quoteOverlap=${quoteOverlap.toFixed(1)} inputInBox=${inputInBox} boxInVp=${boxInVp} selOverlap=${selOverlap.toFixed(1)} scrollH=${m.inputScrollH} clientH=${m.inputClientH} box=${JSON.stringify(m.box)} input=${JSON.stringify({ top: m.input.top, bottom: m.input.bottom, h: m.input.height })}`);
  };
  const typeLines = async (total, word, { clear = true } = {}) => {
    const input = p.getByTestId('quick-ask-input');
    if (clear) {
      await input.fill(''); // 清掉恢复的草稿，行数从 0 起算（同段文字的草稿会跨场景恢复）
      await sleep(80);
    }
    for (let i = 1; i <= total; i++) {
      if (i > 1) await input.press('Shift+Enter');
      await input.type(`第${i}行${word}`);
      await sleep(140);
    }
  };
  // S10h 页面顶部：下方空间充足 → 小窗随 2/6 行长高、不遮引用不越界
  await p.evaluate(() => { window.scrollTo(0, 0); });
  await sleep(300);
  await scriptSelect('p-a', 3, 4);
  {
    const rows = await selRows();
    await pressCombo('q');
    await qaVisible();
    await sleep(150);
    await typeLines(2, '顶');
    await checkGrowLayout('S10h-top-two-lines-fits', rows);
    await typeLines(4, '顶', { clear: false });
    await checkGrowLayout('S10h-top-six-lines-fits', rows);
    await closeQA();
    await clearSelection();
  }
  // S10i 视口底部：放上方 → 小窗向上长高、盒底始终贴选区上沿
  await p.evaluate(() => {
    const r = document.getElementById('p-deep').getBoundingClientRect();
    window.scrollBy(0, r.top - (innerHeight - 80));
  });
  await sleep(300);
  await scriptSelect('p-deep', 6, 8);
  {
    const rows = await selRows();
    const pinTop = rows[0].top;
    await pressCombo('q');
    await qaVisible();
    await sleep(150);
    await typeLines(2, '底');
    const m2 = await qaInnerRects();
    await checkGrowLayout('S10i-bottom-two-lines-above', rows);
    await typeLines(4, '底', { clear: false });
    const m6 = await qaInnerRects();
    await checkGrowLayout('S10i-bottom-six-lines-above', rows);
    const pinOk = Math.abs(m2.box.bottom - (pinTop - 8)) < 3 && Math.abs(m6.box.bottom - (pinTop - 8)) < 3;
    rec.record('S10i-box-bottom-pinned-above', pinOk, `pin2=${m2.box.bottom.toFixed(1)} pin6=${m6.box.bottom.toFixed(1)} selTop=${pinTop.toFixed(1)}`);
    await closeQA();
    await clearSelection();
  }
  // S10j 换侧：下方放得下 2 行、放不下 6 行 → 长高后换到上方（按盒体与选区行的几何
  // 关系判定；transformOrigin 只在呼出动画时设置，换侧后是旧值不可用）
  await p.evaluate(() => {
    const r = document.getElementById('p-deep').getBoundingClientRect();
    window.scrollBy(0, r.top - 720);
  });
  await sleep(300);
  await scriptSelect('p-deep', 6, 8);
  {
    const rows = await selRows();
    const lastBottom = rows.at(-1).bottom;
    const placeOf = async () => {
      const b = (await qaInnerRects()).box;
      return b.top >= lastBottom - 2 ? 'below' : 'above';
    };
    await pressCombo('q');
    await qaVisible();
    await sleep(150);
    await typeLines(2, '换');
    const p2 = await placeOf();
    await checkGrowLayout('S10j-two-lines-below', rows);
    await typeLines(4, '换', { clear: false });
    const p6 = await placeOf();
    await checkGrowLayout('S10j-six-lines-switched-above', rows);
    rec.record('S10j-side-switch-below-to-above', p2 === 'below' && p6 === 'above', `p2=${p2} p6=${p6} lastBottom=${lastBottom.toFixed(1)}`);
    await closeQA();
    await clearSelection();
  }
  // S10k 两侧都放不下：留在空间大的一侧、限高 → 输入框内部滚动、容器无溢出
  await p.setViewportSize({ width: 1280, height: 360 });
  await sleep(400);
  await p.evaluate(() => {
    const r = document.getElementById('p-deep').getBoundingClientRect();
    window.scrollBy(0, r.top - 165);
  });
  await sleep(300);
  await scriptSelect('p-deep', 6, 8);
  {
    const rows = await selRows();
    await pressCombo('q');
    await qaVisible();
    await sleep(150);
    await typeLines(6, '限');
    await checkGrowLayout('S10k-limited-internal-scroll', rows, { expectLimited: true });
    await closeQA();
    await clearSelection();
  }
  await p.setViewportSize({ width: 1280, height: 900 });
  await sleep(400);
  await p.evaluate(() => { window.scrollTo(0, 0); }); // 视口改小后页面停在深处：回滚到顶，后续选段才在视口内
  await sleep(300);

  // ==================== S10 焦点环完整（QA 退回第 1 轮·退回 1） ====================
  // 输入行的溢出兜底裁剪不得裁掉输入框外侧 2px 的焦点环（DESIGN §2.2/§7.2：小窗打开即
  // 聚焦，焦点环是「已聚焦、可直接输入」的提示）。做法：对输入框四周截图，在页面里用
  // canvas 解码后读边框外 1px 处四个边中点的像素，应为焦点环色 #B83C36（容差 25）。
  const isRingColor = (rgb) => Math.abs(rgb[0] - 184) <= 25 && Math.abs(rgb[1] - 60) <= 25 && Math.abs(rgb[2] - 54) <= 25;
  const checkFocusRing = async (label) => {
    const info = await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const input = root.querySelector('[data-testid=quick-ask-input]');
      const r = input.getBoundingClientRect();
      return { focused: root.activeElement === input, dpr: window.devicePixelRatio, rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
    });
    const pad = 8;
    const clip = { x: Math.floor(info.rect.left - pad), y: Math.floor(info.rect.top - pad), width: Math.ceil(info.rect.width + pad * 2), height: Math.ceil(info.rect.height + pad * 2) };
    const buf = await p.screenshot({ clip });
    const pixels = await p.evaluate(async ({ b64, rect, pad, dpr }) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + b64;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const px = (x, y) => { const d = g.getImageData(x, y, 1, 1).data; return [d[0], d[1], d[2]]; };
      // 输入框边框盒左上角在截图内的位置（截图起点取整造成的小偏移要补回）
      const ox = Math.round((rect.left - Math.floor(rect.left - pad)) * dpr);
      const oy = Math.round((rect.top - Math.floor(rect.top - pad)) * dpr);
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);
      return {
        top: [px(ox + Math.floor(w / 2), oy - 1), px(ox + Math.floor(w / 2), oy - 2)],
        bottom: [px(ox + Math.floor(w / 2), oy + h), px(ox + Math.floor(w / 2), oy + h + 1)],
        left: [px(ox - 1, oy + Math.floor(h / 2)), px(ox - 2, oy + Math.floor(h / 2))],
        right: [px(ox + w, oy + Math.floor(h / 2)), px(ox + w + 1, oy + Math.floor(h / 2))],
      };
    }, { b64: buf.toString('base64'), rect: info.rect, pad, dpr: info.dpr });
    const sides = ['top', 'bottom', 'left', 'right'];
    const ok = info.focused && sides.every((s) => pixels[s].some(isRingColor));
    rec.record(label, ok, `focused=${info.focused} top=${JSON.stringify(pixels.top)} bottom=${JSON.stringify(pixels.bottom)} left=${JSON.stringify(pixels.left)} right=${JSON.stringify(pixels.right)}`);
  };
  // S10l 常规一行状态：四边焦点环完整
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await sleep(250);
  await checkFocusRing('S10l-focus-ring-normal');
  await closeQA();
  await clearSelection();
  // S10m 限高状态（300 高视口、选段夹在中间、六行输入内部滚动）：四边焦点环仍完整
  await p.setViewportSize({ width: 1280, height: 300 });
  await sleep(400);
  await p.evaluate(() => { window.scrollTo(0, document.getElementById('p-deep').offsetTop - 150); });
  await sleep(400);
  await scriptSelect('p-deep', 6, 8);
  await pressCombo('q');
  await qaVisible();
  await sleep(200);
  {
    const input = p.getByTestId('quick-ask-input');
    await input.fill('');
    await sleep(80);
    for (let i = 1; i <= 6; i++) {
      if (i > 1) await input.press('Shift+Enter');
      await input.type(`第${i}行`);
      await sleep(150);
    }
    await sleep(300);
    await checkFocusRing('S10m-focus-ring-limited');
    await closeQA();
    await clearSelection();
  }
  await p.setViewportSize({ width: 1280, height: 900 });
  await sleep(400);
  await p.evaluate(() => { window.scrollTo(0, 0); });
  await sleep(300);

  // ==================== S11 转移（R5.8） ====================
  // 预置：主草稿 + 一条原有引用（回答引用）
  await openPanel();
  await p.getByTestId('ps-composer').fill('转移用主草稿');
  await p.getByTestId('btn-send').click();
  await waitReplyStored('转移用主草稿', 15000);
  await waitPanelSettled();
  {
    await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const el = root.querySelector('.messages');
      el.style.scrollBehavior = 'auto';
      el.scrollTop = el.scrollHeight;
    });
    await sleep(300);
    const pts = await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const src = [...root.querySelectorAll('[data-quote-source]')].at(-1);
      if (!src) return null;
      const w = document.createTreeWalker(src, NodeFilter.SHOW_TEXT);
      const n = w.nextNode();
      if (!n) return null;
      const r = document.createRange();
      r.setStart(n, 0);
      r.setEnd(n, Math.min(8, n.textContent.length));
      const rects = [...r.getClientRects()].filter((x) => x.width > 0);
      if (!rects.length) return null;
      return { x1: rects[0].left + 2, y1: rects[0].top + rects[0].height / 2, x2: rects.at(-1).right - 2, y2: rects.at(-1).top + rects[0].height / 2 };
    });
    if (!pts) throw new Error('转移预置：面板内未找到可划选回答');
    await p.mouse.move(pts.x1, pts.y1);
    await p.mouse.down();
    await p.mouse.move(pts.x2, pts.y2, { steps: 6 });
    await p.mouse.up();
    await sleep(200);
    const followup = p.getByTestId('btn-quote-followup');
    await followup.waitFor({ state: 'visible', timeout: 4000 });
    await followup.click();
    await p.getByTestId('quote-question').waitFor({ state: 'visible', timeout: 4000 });
    await p.getByTestId('quote-question').press('Enter');
    await sleep(200);
  }
  await p.getByTestId('ps-composer').fill('转移用主草稿');
  // 面板收起（转移入口是收起态主图标；草稿保留在会话作用域里）
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);
  // H1 基本转移：输入一半、光标在中间、框内选区
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('转移的问题甲');
  await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const input = root.querySelector('[data-testid=quick-ask-input]');
    input.focus();
    input.setSelectionRange(2, 5);
  });
  const h1BeforeReq = requestCount;
  await transferViaBall();
  const h1Checks = await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const q = root.querySelector('[data-testid=quote-question]');
    return {
      focused: root.activeElement === q,
      sel: q ? [q.selectionStart, q.selectionEnd] : null,
      val: q?.value ?? null,
      editorOpen: !!root.querySelector('[data-testid=quote-editor]'),
    };
  });
  // 胶囊在编辑态确认后出现（architecture §4：引用编辑态不渲染胶囊行）
  await p.getByTestId('quote-question').press('Enter');
  await sleep(250);
  const h1Count = await p.evaluate(() =>
    (document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=composer-quotes] [data-testid=quote-summary]')?.textContent ?? '').trim());
  const h1Composer = await composerValue();
  rec.record('S11a-transfer-basic', h1Checks.focused && h1Checks.editorOpen && h1Checks.val === '转移的问题甲'
    && h1Checks.sel[0] === 2 && h1Checks.sel[1] === 5 && h1Count.includes('2 处引用')
    && h1Composer === '转移用主草稿' && requestCount === h1BeforeReq,
    `checks=${JSON.stringify(h1Checks)} count=${JSON.stringify(h1Count)} composer=${JSON.stringify(h1Composer)} reqDelta=${requestCount - h1BeforeReq}`);
  // 小窗草稿已清（再开同段为空）；主草稿与其他引用原样
  await p.keyboard.press('Escape'); // 收面板
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);
  await openQuickAsk('p-a', 3, 4);
  const h1DraftAfter = await inputValue();
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('S11b-transfer-clears-draft-and-keeps', h1DraftAfter === '', `draft=${JSON.stringify(h1DraftAfter)}`);
  // H2 同页同文已有不同追问 → 两条并存、原追问不变
  await openPanel();
  await p.getByTestId('ps-composer').fill('转移用主草稿');
  await p.keyboard.press('Escape');
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(200);
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('转移的问题乙');
  await transferViaBall();
  const h2 = await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const q = root.querySelector('[data-testid=quote-question]');
    return { val: q?.value ?? null, focused: root.activeElement === q };
  });
  await p.getByTestId('quote-question').press('Enter'); // 确认后胶囊出现，读计数
  await sleep(250);
  const h2Count = await p.evaluate(() =>
    (document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=composer-quotes] [data-testid=quote-summary]')?.textContent ?? '').trim());
  rec.record('S11c-transfer-different-question-two-rows', h2Count.includes('3 处引用') && h2.val === '转移的问题乙' && h2.focused,
    `count=${JSON.stringify(h2Count)} val=${JSON.stringify(h2.val)} focused=${h2.focused}`);
  // 原条目追问未被覆盖（悬浮清单核对：甲仍在）
  await p.getByTestId('composer-quotes').getByTestId('quote-summary').hover();
  await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
  const h2Popover = await p.evaluate(() =>
    document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quote-popover]')?.textContent ?? '');
  rec.record('S11d-original-question-kept', h2Popover.includes('转移的问题甲') && h2Popover.includes('转移的问题乙'),
    `popover has both=${h2Popover.includes('转移的问题甲') && h2Popover.includes('转移的问题乙')}`);
  await p.keyboard.press('Escape');
  await p.getByTestId('quote-popover').waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  // 收面板（Esc 依赖焦点在浮窗内，悬浮操作后焦点位置不定，用收起按钮兜底）
  if (await p.getByTestId('ps-panel').isVisible().catch(() => false)) {
    await p.getByTestId('btn-collapse').click();
  }
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);
  // H3 同页同文追问相同 → 仍 1 条（不新建）
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('转移的问题乙');
  await transferViaBall();
  const h3 = await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const q = root.querySelector('[data-testid=quote-question]');
    return { val: q?.value ?? null, focused: root.activeElement === q };
  });
  await p.getByTestId('quote-question').press('Enter');
  await sleep(250);
  const h3Count = await p.evaluate(() =>
    (document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=composer-quotes] [data-testid=quote-summary]')?.textContent ?? '').trim());
  rec.record('S11e-transfer-same-question-one-row', h3Count.includes('3 处引用') && h3.val === '转移的问题乙' && h3.focused,
    `count=${JSON.stringify(h3Count)} val=${JSON.stringify(h3.val)} focused=${h3.focused}`);
  await sleep(150);
  await p.keyboard.press('Escape');
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);

  // ==================== S11f 转移保留反向选区的方向（验收问题 5 回归） ====================
  // 真实按键做出反向选区（光标移到第 5 字后，Shift+←×3 → 选区 2–5、方向 backward）→
  // 点主图标转移 → 编辑态 selectionStart/End/Direction 与转移前一致；再按 Shift+←
  // 从原活动端延伸（start 减 1、end 不变）；转移不发送。
  {
    await openQuickAsk('p-a', 3, 4);
    await p.getByTestId('quick-ask-input').fill('反向选区转移问');
    await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const input = root.querySelector('[data-testid=quick-ask-input]');
      input.focus();
      input.setSelectionRange(5, 5);
    });
    for (let i = 0; i < 3; i++) await p.keyboard.press('Shift+ArrowLeft');
    const before = await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const input = root.querySelector('[data-testid=quick-ask-input]');
      return { start: input.selectionStart, end: input.selectionEnd, dir: input.selectionDirection, value: input.value };
    });
    const s11fReq = requestCount;
    await transferViaBall();
    const after = await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const q = root.querySelector('[data-testid=quote-question]');
      return { focused: root.activeElement === q, start: q.selectionStart, end: q.selectionEnd, dir: q.selectionDirection, value: q.value };
    });
    await p.keyboard.press('Shift+ArrowLeft');
    await sleep(150);
    const extend = await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const q = root.querySelector('[data-testid=quote-question]');
      return { start: q.selectionStart, end: q.selectionEnd, dir: q.selectionDirection };
    });
    rec.record('S11f-transfer-keeps-backward-direction',
      before.dir === 'backward' && after.focused && after.value === before.value
      && after.start === before.start && after.end === before.end && after.dir === before.dir
      && extend.start === before.start - 1 && extend.end === before.end && extend.dir === 'backward'
      && requestCount === s11fReq,
      `before=${JSON.stringify(before)} after=${JSON.stringify(after)} extend=${JSON.stringify(extend)} reqDelta=${requestCount - s11fReq}`);
    await p.getByTestId('quote-question').press('Enter'); // 确认退出编辑态
    await sleep(200);
    await p.keyboard.press('Escape');
    await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
    await sleep(300);
  }

  // ==================== S12 页面切换（R2① / R3，需 sessionPerTab） ====================
  await patchSettings({ sessionPerTab: true });
  // 「页面切换瞬间」= 站内跳转已发生、内容脚本 800ms 轮询尚未推进 pageKey 基线：pushState 后
  // 立即点球。轮询相位随机（约 80% 命中窗口），未命中（toast=null）就把 URL 弹回重试
  let toastText = null;
  let s12Editor = false;
  let s12CountAfter = '0';
  for (let attempt = 0; attempt < 6 && !toastText; attempt++) {
    await openQuickAsk('p-a', 3, 4);
    await p.getByTestId('quick-ask-input').fill('切换前草稿');
    await p.evaluate(() => history.pushState({}, '', '/other-page'));
    await sleep(40);
    await p.getByTestId('ps-ball').click();
    toastText = await p.getByTestId('ps-toast').textContent({ timeout: 1200 }).catch(() => null);
    s12Editor = await p.getByTestId('quote-editor').isVisible().catch(() => false);
    await p.getByTestId('ps-panel').waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
    s12CountAfter = await p.evaluate(() =>
      (document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=composer-quotes] [data-testid=quote-summary]')?.textContent ?? '').match(/(\d+)\s*处引用/)?.[1] ?? '0');
    if (!toastText) {
      // 轮询已推进（走完了正常展开/转移路径）：弹回原 URL，等相位稳定后重试
      await waitPanelSettled();
      if (await p.getByTestId('ps-panel').isVisible().catch(() => false)) {
        await p.getByTestId('btn-collapse').click();
        await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
      }
      await p.evaluate(() => history.pushState({}, '', '/'));
      await sleep(1400);
    }
  }
  await sleep(1300); // 越过轮询：pageUrl prop 变化 → 小窗 reset（草稿随页面切换清掉）
  const j1QaGone = await qaHidden(2500).then(() => true).catch(() => false);
  rec.record('S12a-page-switch-no-transfer-toast', !!toastText && toastText.includes('页面已切换') && !s12Editor,
    `toast=${JSON.stringify(toastText)} editor=${s12Editor} countAfter=${s12CountAfter} qaResetGone=${j1QaGone}`);
  await waitPanelSettled();
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);
  // J2 刷新清临时草稿（新页面里同段小窗为空）
  await p.evaluate(() => history.pushState({}, '', '/'));
  await sleep(1300);
  await p.reload({ waitUntil: 'load' });
  await p.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });
  await openQuickAsk('p-a', 3, 4);
  const j2Val = await inputValue();
  rec.record('S12b-reload-clears-draft', j2Val === '', `val=${JSON.stringify(j2Val)}`);
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  await patchSettings({ sessionPerTab: false });
  await clearSelection();

  // ==================== S13 模型未配置（R5.5） ====================
  await seedNoModel();
  await p.reload({ waitUntil: 'load' });
  await p.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });
  await sleep(600); // init 的 refreshModelInfo 落定
  // 后台回执诊断（回执有 blocked 而 UI 没显示才属产品问题；两者皆无属环境/注入问题）
  const listReply = await ctrl.evaluate(async () =>
    chrome.runtime.sendMessage({ type: 'modelProfiles.list' }).catch((e) => ({ ok: false, message: String(e) })));
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('无模型也要填');
  // modelBlocked 来自 init 时异步刷新的 modelInfo——轮询等它出现（最多 6s）
  const m1HintOk = await waitUntil(async () => (await hintVisible(300)) && (await hintText()).includes('尚未配置 AI 模型'), 6000);
  const m1Hint = await hintVisible(300) ? await hintText() : '';
  const m1Disabled = await sendDisabled();
  const m1Settings = await p.getByTestId('quick-ask-settings').isVisible().catch(() => false);
  const m1SettingsText = await p.getByTestId('quick-ask-settings').textContent().catch(() => null);
  rec.record('S13a-no-model-blocked-entry', m1HintOk && m1Disabled && m1Settings && (m1SettingsText ?? '').includes('去配置模型'),
    `hintOk=${m1HintOk} disabled=${m1Disabled} hint=${JSON.stringify(m1Hint)} entry=${JSON.stringify(m1SettingsText)} list=${JSON.stringify(listReply)}`);
  // 点入口 → 带 ?model= 的设置页
  const [optionsPage] = await Promise.all([ctx.waitForEvent('page'), p.getByTestId('quick-ask-settings').click()]);
  await optionsPage.waitForURL(/options\.html\?model=/, { timeout: 8000 }).catch(() => {});
  const m2UrlOk = /options\.html\?model=/.test(optionsPage.url());
  rec.record('S13b-settings-entry-model-url', m2UrlOk, `url=${optionsPage.url()}`);
  // 配置好模型
  await optionsPage.evaluate(async (base) => {
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: 'qa-suite-mock', name: 'QA套件mock', provider: '自定义', protocol: 'chat-completions', baseUrl: base, apiKey: 'k', model: 'm' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'qa-suite-mock' },
    });
  }, `http://127.0.0.1:${port}`);
  await optionsPage.close();
  await p.bringToFront();
  // 面板开→收一次触发 modelInfo 刷新
  await openPanel();
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(400);
  await openQuickAsk('p-a', 3, 4);
  await p.getByTestId('quick-ask-input').fill('配置后提交');
  // modelBlocked 刷新（面板开合触发）是异步的：轮询等发送按钮恢复可用
  const m3Enabled = await waitUntil(async () => !(await sendDisabled()), 6000);
  const m3Before = requestCount;
  await p.keyboard.press('Enter');
  const m3Req = await waitUntil(() => requestCount === m3Before + 1, 10000);
  const m3Gone = await qaHidden(5000).then(() => true).catch(() => false);
  rec.record('S13c-submit-after-configured', m3Enabled && m3Req && m3Gone, `enabled=${m3Enabled} req=${requestCount - m3Before} gone=${m3Gone}`);
  await waitReplyStored('配置后提交', 15000);

  // ==================== S14 本地提交失败（R5.4） ====================
  // 并发双入口：面板提交占用发送锁（submitQuestion 内 sendingRef）期间，小窗提交被
  // 同步拒绝（{mode:'error', message:'正在发送，请稍候'}）→ 小窗保留、输入在、有错误提示。
  // （备选注入「删会话记录让后台回会话已不存在」不可行：删除触发 refreshSessions 自愈，
  //   内存活动会话被清后提交会懒建新会话照常成功。）
  await openPanel();
  await scriptSelect('p-b', 3, 9);
  await sleep(100);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('失败注入');
  await p.getByTestId('ps-composer').fill('面板并发提交');
  const s14Before = requestCount;
  const gNeg14 = ghostCapture(1500);
  // 键盘路径并发（点面板发送按钮的 pointerdown 会先收起小窗）：聚焦面板输入框按 Enter
  // 占住发送锁，再聚焦小窗输入框按 Enter 撞锁 → error
  await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    root.querySelector('[data-testid=ps-composer]').focus();
  });
  await p.keyboard.press('Enter'); // 面板提交先占发送锁（await 中）
  await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    root.querySelector('[data-testid=quick-ask-input]').focus();
  });
  await p.keyboard.press('Enter'); // 小窗提交立即撞锁 → error
  const gNeg14Res = await gNeg14;
  await sleep(400);
  const s14Still = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  const s14Val = await inputValue();
  const s14Hint = await hintVisible(2500) ? await hintText() : '';
  const s14ReqDelta = requestCount - s14Before;
  rec.record('S14-local-error-retained', s14Still && s14Val === '失败注入' && !gNeg14Res.found
    && s14Hint.includes('正在发送，请稍候') && s14ReqDelta === 1,
    `open=${s14Still} val=${JSON.stringify(s14Val)} ghost=${gNeg14Res.found} hint=${JSON.stringify(s14Hint)} delta=${s14ReqDelta}`);
  await waitReplyStored('面板并发提交', 15000);
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  await clearSelection();
  await waitPanelSettled();
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);

  // ==================== S15 设置页快捷键分类（第一波保留） ====================
  await ctrl.getByTestId('settings-nav-shortcuts').click();
  await ctrl.getByTestId('hk-row-quickAsk').waitFor({ state: 'visible', timeout: 4000 });
  const rowText = await ctrl.getByTestId('hk-key-quickAsk').textContent();
  await ctrl.getByRole('button', { name: '禁用快捷提问快捷键' }).click();
  const disabledText = await ctrl.getByTestId('hk-key-quickAsk').textContent();
  await ctrl.getByRole('button', { name: '恢复快捷提问默认快捷键' }).click();
  const restoredText = await ctrl.getByTestId('hk-key-quickAsk').textContent();
  await ctrl.getByTestId('hk-key-quickAsk').click();
  await sleep(150);
  const recordingText = await ctrl.getByTestId('hk-key-quickAsk').textContent();
  await ctrl.keyboard.press('Alt+n');
  await sleep(300);
  const panelErrText = await ctrl.getByTestId('hk-err').textContent({ timeout: 1500 }).catch(() => null);
  await ctrl.keyboard.press('Escape');
  const cmdKeys = await ctrl.evaluate(() =>
    [...document.querySelectorAll('[data-testid="browser-commands"] .browser-command-row kbd')]
      .map((k) => (k.textContent ?? '').trim())
      .filter((t) => t && t !== '未设置'));
  let browserErrText = null;
  if (cmdKeys.length > 0) {
    await ctrl.getByTestId('hk-key-quickAsk').click();
    await sleep(150);
    await ctrl.keyboard.press(cmdKeys[0]);
    await sleep(300);
    browserErrText = await ctrl.getByTestId('hk-err').textContent({ timeout: 1500 }).catch(() => null);
    await ctrl.keyboard.press('Escape');
  }
  rec.record('S15-options-shortcut-row', rowText === 'Alt+Q' && disabledText === '已禁用' && restoredText === 'Alt+Q'
    && !!panelErrText && panelErrText.includes('新对话')
    && (cmdKeys.length === 0 || (!!browserErrText && browserErrText.includes('浏览器级命令'))),
    `key=${rowText}->${disabledText}->${restoredText} recording=${JSON.stringify(recordingText)} panelErr=${JSON.stringify(panelErrText)} cmdKeys=${JSON.stringify(cmdKeys)} browserErr=${JSON.stringify(browserErrText)}`);

  // ==================== S16 空白新对话草稿迁移（R2 缺陷 1） ====================
  // 空白态（无活动会话）下主输入框已有草稿（可含引用），本页第一次提问若来自快捷提问小窗，
  // 由它新建会话后主草稿与引用必须原样转交给新会话（quick 不消费主草稿，也不是这次发送的
  // 内容）；空白草稿键清空、刷新后仍在。主面板首条发送的既有行为（发送的清掉、其余迁移）不变。
  // 模型请求一律不得误带主草稿与引用原文。
  const draftsBrief = () =>
    ctrl.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      const out = {};
      for (const [k, v] of Object.entries(all)) {
        if (!k.startsWith('ps.d.')) continue;
        out[k] = {
          composer: typeof v?.composer === 'string' ? v.composer : '',
          quotes: Array.isArray(v?.quotes) ? v.quotes.map((q) => String(q.text ?? '').slice(0, 12)) : [],
        };
      }
      return out;
    });
  const blankDraftsWithContent = (d) =>
    Object.entries(d).filter(([k, v]) => k.includes('__blank__') && ((v.composer ?? '').length > 0 || v.quotes.length > 0));
  const countQuoteSummaries = () =>
    p.evaluate(() =>
      document.querySelector('#__pagesquire_host__').shadowRoot.querySelectorAll('[data-testid=composer-quotes] [data-testid=quote-summary]').length);
  const collapsePanel = async () => {
    if (!(await p.getByTestId('ps-panel').isVisible().catch(() => false))) return;
    await p.keyboard.press('Escape');
    await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 }).catch(async () => {
      await p.getByTestId('btn-collapse').click();
      await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
    });
    await sleep(300);
  };
  /** S16a/S16b/S16c 共用流程：空白态写主草稿（withQuote 再加 1 条网页引用）→ 本页首次提问走小窗 →
   *  断言新会话主草稿与引用保留、刷新后仍在、空白键清空、请求不误带主草稿/引用 */
  const runBlankFirstQuick = async (label, { withQuote, perTab }) => {
    replyText = '空白迁移答';
    failStatus = 0;
    holdNext = 0;
    await seed();
    if (perTab) await patchSettings({ sessionPerTab: true });
    await p.reload({ waitUntil: 'load' });
    await p.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });
    await sleep(600);
    // ① 空白新对话：主输入框写入主问题草稿；withQuote 时先收面板、划选转移 1 条网页引用
    await openPanel();
    await p.getByTestId('ps-composer').fill('保留我的主问题草稿');
    if (withQuote) {
      await collapsePanel();
      await openQuickAsk('p-a', 3, 4); // 金色麦田
      await transferViaBall();
      await p.getByTestId('quote-question').press('Enter'); // 空追问确认 → 引用进清单
      await sleep(400);
    }
    await collapsePanel();
    const setupBlank = blankDraftsWithContent(await draftsBrief());
    rec.record(`${label}-setup-blank-draft`, setupBlank.length === 1 && setupBlank[0][1].composer === '保留我的主问题草稿'
      && (!withQuote || setupBlank[0][1].quotes.length === 1),
      `blank=${JSON.stringify(setupBlank)}`);
    // ② 本页首次提问来自小窗（由它新建会话）；主草稿/引用不是这次发送的内容
    // 先从正文移除主草稿里的摘录，避免把当前网页中合法出现的同一句话当成草稿泄漏。
    if (withQuote) await p.locator('#p-a').evaluate((el) => { el.textContent = '更新后的正文标记'; });
    await openQuickAsk(withQuote ? 'p-c' : 'p-a', 3, 4);
    await p.getByTestId('quick-ask-input').fill('新会话首问');
    const beforeReq = requestCount;
    await p.keyboard.press('Enter');
    const reqOk = await waitUntil(() => requestCount === beforeReq + 1, 10000);
    await sleep(1000);
    const reqBodies = bodies.slice(beforeReq);
    const leakOk = reqBodies.length === 1
      && !(JSON.stringify(reqBodies[0]?.messages ?? [])).includes('保留我的主问题草稿')
      && (!withQuote || (reqBodies[0].messages.some(m => m.role === 'system' && m.content.includes('更新后的正文标记'))
        && !JSON.stringify(reqBodies[0].messages).includes('金色麦田')));
    // ③ 展开主面板：主草稿与引用还在
    await openPanel();
    const composer1 = await composerValue();
    const quotes1 = await countQuoteSummaries();
    rec.record(`${label}-panel-kept`, composer1 === '保留我的主问题草稿' && quotes1 === (withQuote ? 1 : 0),
      `composer=${JSON.stringify(composer1)} quotes=${quotes1}`);
    await waitPanelSettled();
    // ④ 刷新后展开仍如此（草稿已迁移进新会话键）
    await collapsePanel();
    await p.reload({ waitUntil: 'load' });
    await p.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });
    await sleep(800);
    await openPanel();
    const composer2 = await composerValue();
    const quotes2 = await countQuoteSummaries();
    rec.record(`${label}-reload-kept`, composer2 === '保留我的主问题草稿' && quotes2 === (withQuote ? 1 : 0),
      `composer=${JSON.stringify(composer2)} quotes=${quotes2}`);
    // ⑤ 空白草稿键已清空（perTab 下键名带 pageKey，一并核对）
    const afterBlank = blankDraftsWithContent(await draftsBrief());
    rec.record(`${label}-blank-key-cleared`, afterBlank.length === 0, `blank=${JSON.stringify(afterBlank)}`);
    // ⑥ 模型请求不误带主草稿与引用原文
    rec.record(`${label}-request-no-leak`, reqOk && leakOk, `reqOk=${reqOk} leakOk=${leakOk} n=${reqBodies.length}`);
    await collapsePanel();
  };
  // T1a：主草稿 + 1 条引用（完整复现路径）
  await runBlankFirstQuick('S16a-blank-quick-with-quote', { withQuote: true, perTab: false });
  // T1b：只写主问题、不加引用的最简版
  await runBlankFirstQuick('S16b-blank-quick-text-only', { withQuote: false, perTab: false });
  // T1c：perTab 开启（空白草稿键带 pageKey）时同样成立
  await runBlankFirstQuick('S16c-blank-quick-per-tab', { withQuote: true, perTab: true });
  await patchSettings({ sessionPerTab: false });
  // T1d：主面板路径回归——空白态首条从主面板发送：发送的清掉、引用随消息带走、空白键不残留
  {
    replyText = '空白迁移答';
    failStatus = 0;
    holdNext = 0;
    await seed();
    await p.reload({ waitUntil: 'load' });
    await p.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });
    await sleep(600);
    await openPanel();
    await p.getByTestId('ps-composer').fill('面板首条主问题');
    await collapsePanel();
    await openQuickAsk('p-a', 3, 4);
    await transferViaBall();
    await p.getByTestId('quote-question').press('Enter');
    await sleep(400);
    const t1dBefore = requestCount;
    await p.getByTestId('btn-send').click();
    const t1dReq = await waitUntil(() => requestCount === t1dBefore + 1, 10000);
    await sleep(600);
    const t1dComposer = await composerValue();
    const t1dQuotes = await countQuoteSummaries();
    const t1dBodyHasMain = (JSON.stringify(bodies.at(-1)?.messages ?? [])).includes('面板首条主问题');
    const sent = bodies.at(-1)?.messages ?? [];
    rec.record('S16d-transferred-selection-with-page', t1dReq
      && sent.some(m => m.role === 'system' && m.content.includes('MAINBODYMARK'))
      && sent.some(m => m.role === 'user' && m.content.includes('金色麦田') && m.content.includes('【用户在页面选中的文字】')));
    rec.record('S16d-panel-first-send-cleared', t1dReq && t1dBodyHasMain && t1dComposer === '' && t1dQuotes === 0,
      `req=${requestCount - t1dBefore} composer=${JSON.stringify(t1dComposer)} quotes=${t1dQuotes} bodyHasMain=${t1dBodyHasMain}`);
    const t1dBlank = blankDraftsWithContent(await draftsBrief());
    rec.record('S16d-panel-blank-key-cleared', t1dBlank.length === 0, `blank=${JSON.stringify(t1dBlank)}`);
    await waitPanelSettled();
    await collapsePanel();
  }

  await p.close();
  await ctrl.close();
} finally {
  releaseAll();
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
