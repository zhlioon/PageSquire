// 「网页框选文字并入引用清单」验证（取代旧「已框选 N 字」提示的套件；文件名保留）：
// 网页框选与回答引用走同一个「N 处引用」胶囊与悬浮清单：每条可见原文、可写追问、可逐条
// 移除；发送仍只带选中文字、不带整页内容；保留「落定后 5 分钟自动移除」（D1）与
// data-ps-sel-ttl 测试桥。旧提示（selection-chip）已删除。
// 用例（对应任务书 3.3 A–F）：
//  S1 A1/B1/B2/E1/F1/F2：拖选「金色麦田」→ 清单 1 条（网页选中标注＋说明行＋原文完整可见）→
//     发送 → stamp 逐字段=现行（mode=selection/text/chars=4/truncated=false）＋落库 quotes 带
//     origin='page' 条目 → 模型请求最后一条 user content 含【用户在页面选中的文字】\n金色麦田、
//     无「书童回答选段」标题
//  S2 A4：连续框选两段 → 清单 2 条（序号 1/2，均为网页选中）
//  S3 B3/E3/F4：第二条写追问（✎ → 输入 → Enter 保存、焦点回输入框）→ 主输入框为空可发送 →
//     请求含【选中文字 2】＋针对该段的问题；落库 quotes 第二条带追问
//  S4 A4/E4：回答引用与网页选中同列（回答引用在前）→ 发送后回答引用清掉、网页选中仍在 →
//     落库 quotes 三条齐全 → 续问仍带选中文字块（历史轮不带，F3）
//  S5 B4/D4：移除一条 → 发送只带剩余一条；再移除全部 → 胶囊消失、焦点回输入框 → 发送 'page'
//  S6 D1/D3：data-ps-sel-ttl 设短 → 条目到期自动消失 → 发送 'page'；编辑小窗开着时条目
//     过期 → 小窗随之关闭
//  S7 C1/C2：面板内划选（回答正文／输入框／复制兜底）不进清单
//  S8 C4：宿主页 <textarea> 里划选照常进清单
//  S9 A2 落定规则：拖选中途停顿再继续不拆成两条；程序化选区（非按住）停止变化后落定
//  S10 B6/E1：超长选区（200500 字）→ 条目带「超出上限」标注 → 发送 truncated=true、
//      text=前 200000、chars=200500
//  S11 A5：新建对话、切换会话后网页选中仍在；刷新标签页后消失
//  S12 版式：清单＋说明行 1280×900 与 480×800 截图
//  S13 R3：有效期按条目加入时算——桥设短后已有条目不受影响
//  S14 R4：另种含两种空轮形态（纯空轮／缺 id 追问条目）的旧会话并从历史切换进入，
//          两条空轮都补占位文字、不报错、不拦截
// 反向验证（由主控在基线构建执行）：S1/S2/S3/S4/S5/S6/S8/S9/S10/S11 的清单类断言在基线失败。
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('selection-chip');
const ctx = await launchEdge();

// 固定回答素材（面板内划选 / 引用追问的划选对象）
const ANSWER_TEXT = '这是一段足够长的回答正文，专门用来在书童面板内部划选验证面板内划选不会被记成网页框选，同时作为引用追问与版式检查的固定素材。';
const PANEL_NEEDLE = '专门用来在书童面板内部划选验证面板内划选不会被记成网页框选'; // 28 字
const LONG_TEXT = '麦'.repeat(200500); // S10：超过 STAMP_TEXT_LIMIT(200000)
const HOST_TA_TEXT = '这是宿主页输入框里的一段足够长的文字内容，用来验证宿主输入框划选的既有行为保持不变，后面再补充一些字数确保长度足够。';

const pageHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>框选测试页</title><style>
body { margin: 24px; font: 16px/1.9 sans-serif; }
.col { max-width: 400px; }
#host-ta { width: 360px; font: 16px/1.6 sans-serif; }
</style></head><body><div class="col">
<h1>框选测试</h1>
<p id="p-a">这里的金色麦田随风起伏。</p>
<p id="p-b">山坡上紫色葡萄园连绵不绝。</p>
<p id="p-c">湖畔的白色芦苇轻轻摇曳。</p>
<textarea id="host-ta" rows="3">${HOST_TA_TEXT}</textarea>
<p id="p-long">${LONG_TEXT}</p>
</div></body></html>`;

// ---------- 本地随机端口：GET / 测试页；POST 模型桩（SSE 回显固定素材；捕获请求体） ----------
const bodies = []; // 捕获的模型请求体（JSON）
const mock = http.createServer((req, res) => {
  if (req.method === 'POST') {
    let bodyStr = '';
    req.on('data', (c) => (bodyStr += c));
    req.on('end', () => {
      try { bodies.push(JSON.parse(bodyStr)); } catch { bodies.push(null); }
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
  // 播种：清会话、mock 模型档案、关自动展开与会话绑定（口径同 msg-edit-switch）。
  // 全新 profile 的已知竞态（任务书 1）：设置页首次初始化可能晚于假模型档案写入并覆盖它
  //（表现＝「未配置模型」，套件中段某次发送起全部失效）——写后复读 activeId 与 llmBaseUrl，
  // 被覆盖就等一会重写，直到连续两次读回稳定为止。
  await ctrl.evaluate(async ({ p }) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const pid = 'qa-suite-mock';
    const baseUrl = `http://127.0.0.1:${p}`;
    const writeAll = async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
      await chrome.storage.local.set({
        'ps.modelProfiles.local': [
          { id: pid, name: 'QA套件mock', provider: '自定义', protocol: 'chat-completions', baseUrl, apiKey: 'k', model: 'm' },
        ],
        'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
        'ps.settings': { ...s, autoExpand: false, sessionPerTab: false, llmBaseUrl: baseUrl, llmApiKey: 'k', llmModel: 'm' },
        'ps.ui': { ...ui, floatingVisible: false },
      });
    };
    for (let attempt = 0; attempt < 12; attempt++) {
      await writeAll();
      await new Promise((r) => setTimeout(r, 700));
      const meta = (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'];
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      if (meta?.activeId === pid && s.llmBaseUrl === baseUrl) {
        await new Promise((r) => setTimeout(r, 500));
        const meta2 = (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'];
        const s2 = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
        if (meta2?.activeId === pid && s2.llmBaseUrl === baseUrl) return; // 连续两次稳定
      }
    }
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

  /** 宿主页真实鼠标拖选：在含 paraText 的文本节点里从 startIdx 起拖选 len 个字符。
   *  opts.pause：拖到一半停顿 pauseMs 再继续（A2 中途停顿用例）；opts.noUp：不松开（自检用）。
   *  两个确定性保障（R5-1，杜绝「按下面板上、松开段落上」拖出一大段后悄悄带病继续）：
   *  ① 拖选前轮询 document.elementFromPoint(x1, y1) 的最上层元素不在面板内（面板按窄版
   *     铺在段落上方时等版式回流），上限 3 秒，等不到抛带标签与坐标的诊断错误；
   *  ② 松开后核对 document.getSelection() 等于预期的那几个字，不等就抛错并打印实际
   *     选区前 40 字。 */
  const hostDragSelect = async (paraText, startIdx, len, opts = {}) => {
    const expected = paraText.slice(startIdx, startIdx + len);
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
          xm: rects[Math.floor(rects.length / 2)].left + 1,
          x2: rects[rects.length - 1].right - 1,
          y2: rects[rects.length - 1].top + rects[0].height / 2,
        };
      }
      return null;
    }, { paraText, startIdx, len });
    if (!pts) throw new Error(`宿主页未找到可划选文本: ${paraText}`);
    const pointClear = await waitUntil(async () => {
      return p.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        if (!el) return false;
        const host = document.getElementById('__pagesquire_host__');
        if (!host) return true;
        if (el === host || host.contains(el)) return false;
        const root = el.getRootNode();
        return !(root instanceof ShadowRoot && root.host === host);
      }, { x: pts.x1, y: pts.y1 });
    }, 3000);
    if (!pointClear) {
      const diag = await p.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return { tag: el?.tagName ?? null, cls: String(el?.className ?? '').slice(0, 60), inPanelShadow: String(el?.getRootNode?.()?.host?.id ?? '') === '__pagesquire_host__' };
      }, { x: pts.x1, y: pts.y1 });
      throw new Error(`拖选落点被面板覆盖（elementFromPoint x=${pts.x1} y=${pts.y1}）：${JSON.stringify(diag)}`);
    }
    await p.bringToFront();
    await p.mouse.move(pts.x1, pts.y1);
    await p.mouse.down();
    await p.mouse.move(pts.xm ?? pts.x2, pts.y2, { steps: 6 });
    if (opts.pause) {
      await sleep(opts.pause);
      await p.mouse.move(pts.x2, pts.y2, { steps: 6 });
    } else {
      await p.mouse.move(pts.x2, pts.y2, { steps: 8 });
    }
    if (!opts.noUp) {
      await p.mouse.up();
      const picked = await p.evaluate(() => String(document.getSelection()));
      if (picked.trim() !== expected.trim()) {
        throw new Error(`拖选落空：预期「${expected}」，实际选区前 40 字「${picked.slice(0, 40)}」`);
      }
    }
  };

  /** 面板内（Shadow DOM 回答正文）真实鼠标拖选；倒序从最新回答取坐标，先滚到底确保可见 */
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
    if (!pts) throw new Error(`面板内未找到可划选文本: ${needle}`);
    await p.bringToFront();
    await p.mouse.move(pts.x1, pts.y1);
    await p.mouse.down();
    await p.mouse.move(pts.x2, pts.y2, { steps: 12 });
    await p.mouse.up();
    await sleep(150);
    return p.evaluate(() => String(document.getSelection()));
  };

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
          if (rect.top < bounds.top + 2 || rect.bottom > bounds.bottom - 2) break;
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

  /** 底部输入框内真实鼠标拖选（表单控件选区不进 document 选区模型） */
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

  /** 宿主页表单控件内程序化选区（聚焦 + setSelectionRange；非按住方式） */
  const hostFieldSelect = (id, start, end) =>
    p.evaluate(({ id, start, end }) => {
      const el = document.getElementById(id);
      el.focus();
      el.setSelectionRange(start, end);
    }, { id, start, end });

  /** 宿主页程序化 document 选区（脚本设置选区，非按住方式；A2 落定规则的另一种） */
  const hostScriptSelect = (paraText, startIdx, len) =>
    p.evaluate(({ paraText, startIdx, len }) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const idx = (n.textContent ?? '').indexOf(paraText);
        if (idx < 0) continue;
        const r = document.createRange();
        r.setStart(n, idx + startIdx);
        r.setEnd(n, idx + startIdx + len);
        const sel = document.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        return true;
      }
      return false;
    }, { paraText, startIdx, len });

  const norm = (t) => (t ?? '').replace(/\s+/g, '');

  /** 引用胶囊与悬浮清单的读取/操作 */
  const quoteSummary = () => p.getByTestId('composer-quotes').getByTestId('quote-summary');
  const quoteCount = async () => {
    const t = await quoteSummary().textContent({ timeout: 1000 }).catch(() => null);
    const m = t?.match(/(\d+)\s*处引用/);
    return m ? Number(m[1]) : 0;
  };
  const waitQuoteCount = async (expected, timeoutMs = 4000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if ((await quoteCount()) === expected) return true;
      await sleep(120);
    }
    return false;
  };
  /** 悬停胶囊打开清单，返回清单行数据（序号/标注/原文/追问） */
  const openPopoverAndRead = async () => {
    await quoteSummary().hover();
    await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
    return p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const rows = [...root.querySelectorAll('[data-testid="quote-popover"] [data-testid="composer-quote-row"]')];
      return rows.map((row) => ({
        page: !!row.querySelector('[data-testid="quote-origin-page"]'),
        text: (row.querySelector('blockquote')?.textContent ?? '').trim(),
        question: [...row.querySelectorAll('.quote-popover-content p')].filter((el) => !el.hasAttribute('data-testid')).map((el) => el.textContent.trim()).join('|'),
      }));
    });
  };
  const closePopover = async () => {
    await p.mouse.move(60, 300); // 移出胶囊与浮层，等自动关闭
    await waitUntil(async () => {
      const root = await p.evaluate(() => !!document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid="quote-popover"]'));
      return !root;
    }, 2000);
  };

  /** 打开第 n 条（1 起）的追问编辑小窗并保存追问；断言焦点回输入框 */
  const editRowQuestion = async (n, question) => {
    await quoteSummary().hover();
    await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
    await p.getByTestId('btn-quote-edit').nth(n - 1).click();
    const editor = p.getByTestId('quote-editor');
    await editor.waitFor({ state: 'visible', timeout: 4000 });
    await p.getByTestId('quote-question').fill(question);
    await p.keyboard.press('Enter'); // B3：Enter 保存并关闭、焦点回主输入框
    await editor.waitFor({ state: 'hidden', timeout: 4000 }).catch(() => undefined);
  };

  /** 发送一问并等落库，返回全部会话里最新的一条用户消息（跨会话按 ts 取；
   *  S13 在「切回旧会话」后发送、S14 切进非末位的种会话发送——ps.sessions 末位
   *  都不是发送目标，不能只看末位） */
  const latestUserMsg = () =>
    ctrl.evaluate(async () => {
      const ids = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? [];
      let best = null;
      for (const sid of ids) {
        const recS = (await chrome.storage.local.get('ps.s.' + sid))['ps.s.' + sid];
        if (!recS) continue;
        const users = recS.messages.filter((m) => m.role === 'user');
        const last = users[users.length - 1];
        if (last && (!best || last.ts > best.ts)) {
          best = { content: last.content, stamp: last.stamp, quotes: last.quotes ?? [], ts: last.ts };
        }
      }
      return best;
    });

  /** 模型请求里最后一条 user 消息的 content（按捕获顺序） */
  const lastRequestUserContent = () => {
    const body = bodies[bodies.length - 1];
    const users = (body?.messages ?? []).filter((m) => m.role === 'user');
    return users.length ? users[users.length - 1].content : null;
  };

  const askAndAwait = async (question) => {
    await p.getByTestId('ps-composer').fill(question);
    await p.getByTestId('btn-send').click();
    let msg = null;
    const ok = await waitUntil(async () => {
      const last = await latestUserMsg();
      if (last && last.content === question) {
        msg = last;
        return true;
      }
      return false;
    }, 15000);
    if (!ok) {
      // 诊断：各会话尾部（最后一条 user 消息）与面板输入框现值
      const tails = await ctrl.evaluate(async () => {
        const ids = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? [];
        const out = [];
        for (const sid of ids) {
          const recS = (await chrome.storage.local.get('ps.s.' + sid))['ps.s.' + sid];
          if (!recS) continue;
          const users = recS.messages.filter((m) => m.role === 'user');
          out.push({ sid: sid.slice(0, 16), n: recS.messages.length, last: String(users[users.length - 1]?.content ?? '').slice(0, 24) });
        }
        return out;
      }).catch((e) => 'dump-fail: ' + String(e));
      const inputNow = await p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid="ps-composer"]')?.value ?? null);
      throw new Error(`发送后未找到落库消息: ${question}；会话尾部=${JSON.stringify(tails)}；输入框现值=${JSON.stringify(inputNow)}`);
    }
    return msg;
  };

  const composerFocused = () =>
    p.evaluate(() => {
      const a = document.querySelector('#__pagesquire_host__')?.shadowRoot?.activeElement;
      return a?.getAttribute?.('data-testid') === 'ps-composer';
    });

  /** 等回答完成落库并按持久化形态渲染（带 data-quote-source；流式占位无该属性，不算） */
  const waitAnswer = (needle, timeoutMs = 12000) =>
    waitUntil(async () => {
      return p.evaluate((needle) => {
        const root = document.querySelector('#__pagesquire_host__').shadowRoot;
        return [...root.querySelectorAll('[data-quote-source]')].some((el) => (el.textContent ?? '').includes(needle));
      }, needle);
    }, timeoutMs);

  // ==================== S1：拖选 → 清单出现 → 悬停看原文与标注 → 发送逐字段 ====================
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4); // 拖选「金色麦田」
  await openPanel();
  await quoteSummary().waitFor({ state: 'visible', timeout: 5000 });
  const s1Count = await quoteCount();
  const s1Rows = await openPopoverAndRead();
  const noteVisible = await p.getByTestId('quote-page-note').isVisible().catch(() => false);
  await shot(p, 'selection-chip-01-s1-list.png');
  rec.record(
    'S1-list-entry-annotated',
    s1Count === 1 && s1Rows.length === 1 && s1Rows[0].page && s1Rows[0].text === '金色麦田' && noteVisible,
    `count=${s1Count} rows=${JSON.stringify(s1Rows)} note=${noteVisible}`,
  );
  await closePopover();
  // E1/F1：单条无追问 → 邮戳与请求逐字段=现行
  const s1Msg = await askAndAwait('短选区提问');
  const s1StampOk = !!s1Msg.stamp && s1Msg.stamp.mode === 'selection' && s1Msg.stamp.text === '金色麦田' && s1Msg.stamp.chars === 4 && s1Msg.stamp.truncated === false;
  const s1QuotesOk = s1Msg.quotes.length === 1 && s1Msg.quotes[0].origin === 'page' && s1Msg.quotes[0].text === '金色麦田' && !s1Msg.quotes[0].question && typeof s1Msg.quotes[0].at === 'number';
  const s1ReqOk = (await waitUntil(() => bodies.length > 0, 3000)) && String(lastRequestUserContent()).includes('【用户在页面选中的文字】\n金色麦田') && !String(lastRequestUserContent()).includes('书童回答选段');
  rec.record(
    'S1-stamp-request-verbatim',
    s1StampOk && s1QuotesOk && s1ReqOk,
    `stamp=${JSON.stringify(s1Msg.stamp)} quotes=${JSON.stringify(s1Msg.quotes)} req=${s1ReqOk}`,
  );

  // ==================== S2：连续框选两段 → 清单 2 条 ====================
  await hostDragSelect('山坡上紫色葡萄园连绵不绝', 3, 9); // 拖选「紫色葡萄园连绵不绝」
  await openPanel();
  const s2Ok = await waitQuoteCount(2);
  const s2Rows = s2Ok ? await openPopoverAndRead() : [];
  rec.record(
    'S2-two-selections-two-rows',
    s2Ok && s2Rows.length === 2 && s2Rows.every((r) => r.page) && s2Rows[0].text === '金色麦田' && s2Rows[1].text === '紫色葡萄园连绵不绝',
    `ok=${s2Ok} rows=${JSON.stringify(s2Rows)}`,
  );
  await closePopover();

  // ==================== S3：第二条写追问 → 主输入框为空可发送 → 请求带原文与追问 ====================
  await editRowQuestion(2, '葡萄园的第二段追问');
  const s3Focus = await composerFocused();
  // 主输入框为空：发送按钮可用（E3，与回答引用一致）
  const s3SendEnabled = await p.getByTestId('btn-send').isEnabled();
  const s3Before = bodies.length;
  await p.getByTestId('btn-send').click();
  let s3Msg = null;
  const s3Sent = await waitUntil(async () => {
    const last = await latestUserMsg();
    if (last && last.content === '' && last.quotes.length >= 2) {
      s3Msg = last;
      return true;
    }
    return false;
  }, 15000);
  const s3ReqOk = await waitUntil(() => bodies.length > s3Before, 5000);
  const s3ReqContent = lastRequestUserContent() ?? '';
  rec.record(
    'S3-question-edit-and-empty-send',
    s3Focus && s3SendEnabled && s3Sent && s3ReqOk
      && s3Msg.quotes[1]?.question === '葡萄园的第二段追问'
      && s3ReqContent.includes('【选中文字 2】\n紫色葡萄园连绵不绝\n针对该段的问题：葡萄园的第二段追问')
      && s3ReqContent.includes('【选中文字 1】\n金色麦田'),
    `focus=${s3Focus} enabled=${s3SendEnabled} sent=${s3Sent} quotes=${JSON.stringify(s3Msg?.quotes)} req=${JSON.stringify(s3ReqContent).slice(0, 160)}`,
  );

  // ==================== S4：回答引用与网页选中同列 → 发送后回答引用清掉、网页选中仍在 ====================
  const s4Answer = await waitAnswer('专门用来在书童面板内部划选验证');
  await panelDragSelect(PANEL_NEEDLE);
  const quoteBtn = p.getByTestId('btn-quote-followup');
  await quoteBtn.waitFor({ state: 'visible', timeout: 5000 });
  await quoteBtn.click();
  const s4CountOk = await waitQuoteCount(3);
  const s4Rows = s4CountOk ? await openPopoverAndRead() : [];
  const s4OrderOk = s4Rows.length === 3 && !s4Rows[0].page && s4Rows[1].page && s4Rows[2].page; // 回答引用在前（A4）
  await closePopover();
  const s4Before = bodies.length;
  await p.getByTestId('ps-composer').fill('第三轮提问');
  await p.getByTestId('btn-send').click();
  let s4Msg = null;
  const s4Sent = await waitUntil(async () => {
    const last = await latestUserMsg();
    if (last && last.content === '第三轮提问') {
      s4Msg = last;
      return true;
    }
    return false;
  }, 15000);
  // 发送后回答引用清掉、网页选中保留（E4）：清草稿发生在 assistant 占位落库之后，
  // 轮询等清单收敛到 2（避免在落库满足的瞬间读到清空前的 3）
  const s4AfterSettled = await waitUntil(async () => (await quoteCount()) === 2, 3000);
  const s4AfterCount = s4AfterSettled ? 2 : await quoteCount();
  await openPanel();
  const s4ReqOk = await waitUntil(() => bodies.length > s4Before, 5000);
  const s4ReqContent = lastRequestUserContent() ?? '';
  rec.record(
    'S4-mixed-list-and-post-send-retention',
    s4OrderOk && s4Sent && s4AfterCount === 2 && !!s4Msg
      && s4Msg.quotes.length === 3 && typeof s4Msg.quotes[0].sourceMid === 'string' && !s4Msg.quotes[0].origin
      && s4Msg.quotes.filter((q) => q.origin === 'page').length === 2
      && s4ReqContent.includes('【用户在页面选中的文字】') && s4ReqContent.includes('回答选段'),
    `order=${JSON.stringify(s4Rows.map((r) => r.page))} sent=${s4Sent} after=${s4AfterCount} quotes=${JSON.stringify(s4Msg?.quotes?.map((q) => [q.origin, q.sourceMid ? 'mid' : 'nomid', q.text.slice(0, 6)]))} reqHit=${s4ReqContent.includes('回答选段')}`,
  );

  // S4b（R1 不变量，界面侧）：第二轮请求里任何 user 消息都非空；上一轮（S3 的空输入＋
  // 网页选中追问轮）带【针对选中文字的追问】与该追问、不带选中文字原文；最新轮照旧带
  // 选中文字块（F1/F2 不受历史轮新块影响）
  {
    const s4Body = bodies[bodies.length - 1];
    const s4Users = (s4Body?.messages ?? []).filter((m) => m.role === 'user');
    const s4NoEmpty = s4Users.every((m) => String(m.content ?? '').trim().length > 0);
    // 上一轮 = 含 S3 追问文本的历史轮（最新轮的追问出现在选中文字块里，不含「针对选中文字的追问」标题）
    const s4Prev = s4Users.find((m) => String(m.content ?? '').includes('葡萄园的第二段追问') && !String(m.content ?? '').includes('【选中文字'));
    const s4PrevOk = !!s4Prev && String(s4Prev.content).includes('【针对选中文字的追问】')
      && !String(s4Prev.content).includes('紫色葡萄园连绵不绝');
    rec.record(
      'S4b-history-turn-invariant',
      s4NoEmpty && s4PrevOk && s4ReqContent.includes('【用户在页面选中的文字】'),
      `users=${s4Users.length} noEmpty=${s4NoEmpty} prevOk=${s4PrevOk} prev=${JSON.stringify(s4Prev ? String(s4Prev.content).slice(0, 120) : null)}`,
    );
  }

  // ==================== S5：移除一条 → 只带剩余；移除全部 → 胶囊消失、发送 'page' ====================
  await openPanel();
  await quoteSummary().hover();
  await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
  await p.getByTestId('btn-quote-remove').first().click(); // 移除第 1 条（金色麦田）
  const s5MidCount = await waitQuoteCount(1);
  await closePopover();
  const s5MsgA = await askAndAwait('移除后提问');
  await quoteSummary().waitFor({ state: 'visible', timeout: 5000 });
  await quoteSummary().hover();
  await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
  await p.getByTestId('btn-quote-remove').first().click(); // 移除最后一条
  const s5Gone = await waitUntil(async () => (await p.getByTestId('composer-quotes').count()) === 0, 3000);
  const s5Focus = s5Gone ? await composerFocused() : false;
  const s5MsgB = s5Gone ? await askAndAwait('清空后提问') : null;
  rec.record(
    'S5-remove-one-then-all',
    s5MidCount && s5Gone && s5Focus
      && !!s5MsgA?.stamp && s5MsgA.stamp.mode === 'selection' && s5MsgA.stamp.text === '紫色葡萄园连绵不绝'
      && !!s5MsgB?.stamp && s5MsgB.stamp.mode === 'page',
    `mid=${s5MidCount} gone=${s5Gone} focus=${s5Focus} stampA=${JSON.stringify(s5MsgA?.stamp)} stampB=${JSON.stringify(s5MsgB?.stamp)}`,
  );

  // ==================== S6：很短的 TTL → 到期自动消失 → 发送 'page'；编辑窗随之关闭 ====================
  await p.evaluate(() => document.documentElement.setAttribute('data-ps-sel-ttl', '1200'));
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4);
  await openPanel();
  const s6Appeared = await waitQuoteCount(1);
  const s6Gone = s6Appeared ? await waitUntil(async () => (await quoteCount()) === 0, 4000) : false;
  const s6Msg = s6Gone ? await askAndAwait('过期后提问') : null;
  rec.record(
    'S6-ttl-expiry-clears-and-page-mode',
    s6Appeared && s6Gone && !!s6Msg?.stamp && s6Msg.stamp.mode === 'page',
    `appeared=${s6Appeared} gone=${s6Gone} stamp=${JSON.stringify(s6Msg?.stamp)}`,
  );

  // D3：编辑小窗开着时该条过期 → 小窗随之关闭。TTL 给 8 秒：拖选→打开清单→点 ✎ 的
  // 累计耗时在慢环境下可能逼近 5 秒，窗口太短会让条目在点击瞬间过期（按钮 detach）。
  await p.evaluate(() => document.documentElement.setAttribute('data-ps-sel-ttl', '8000'));
  await hostDragSelect('山坡上紫色葡萄园连绵不绝', 3, 9);
  await openPanel();
  const s6bAppeared = await waitQuoteCount(1);
  let s6bClosed = false;
  if (s6bAppeared) {
    await quoteSummary().hover();
    await p.getByTestId('btn-quote-edit').first().click();
    await p.getByTestId('quote-editor').waitFor({ state: 'visible', timeout: 4000 });
    await p.keyboard.type('占位');
    s6bClosed = await waitUntil(async () => {
      const root = await p.evaluate(() => !!document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid="quote-editor"]'));
      const count = await quoteCount();
      return !root && count === 0;
    }, 13000);
  }
  await p.evaluate(() => document.documentElement.removeAttribute('data-ps-sel-ttl'));
  rec.record('S6b-editor-closes-on-expiry', s6bAppeared && s6bClosed, `appeared=${s6bAppeared} closed=${s6bClosed}`);

  // ==================== S7：面板内划选（回答正文／输入框／复制兜底）不进清单 ====================
  // 清单此刻为空；面板内划选后仍为空 → 发送 'page'（C5：不得误删已有网页选中由 S4 覆盖）
  const s7a = await panelDragSelect(PANEL_NEEDLE);
  await sleep(800);
  const s7CountA = await quoteCount();
  const s7MsgA = await askAndAwait('面板划选后提问');
  await p.getByTestId('ps-composer').fill('在输入框里划选这段文字再提问超过二十个字');
  await composerDragSelect();
  await sleep(800);
  const s7CountB = await quoteCount();
  const s7MsgB = await askAndAwait('输入框划选后提问');
  // 复制兜底：经 CDP 在内容脚本 world 换掉 clipboard.writeText，强制走 textarea+execCommand 兜底
  const cdp = await ctx.newCDPSession(p);
  const contexts = [];
  const onCtx = (e) => contexts.push(e.context);
  cdp.on('Runtime.executionContextCreated', onCtx);
  await cdp.send('Runtime.enable');
  await sleep(800);
  let s7Patched = 0;
  for (const c of contexts) {
    if (!String(c.origin).startsWith(`chrome-extension://${extId}`)) continue;
    await cdp
      .send('Runtime.evaluate', {
        contextId: c.id,
        expression: `navigator.clipboard.writeText = () => Promise.reject(new TypeError('qa-clipboard-stub'))`,
        returnByValue: true,
      })
      .catch(() => undefined);
    s7Patched += 1;
  }
  cdp.off('Runtime.executionContextCreated', onCtx);
  await cdp.detach().catch(() => undefined);
  await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const btns = root.querySelectorAll('[data-testid=btn-copy]');
    btns[btns.length - 1].click();
  });
  await waitUntil(async () => {
    const t = await p.getByTestId('ps-toast').textContent({ timeout: 400 }).catch(() => null);
    return !!t;
  }, 4000);
  await sleep(1200); // 越过 1 秒屏蔽窗
  const s7CountC = await quoteCount();
  const s7MsgC = await askAndAwait('复制兜底后提问');
  rec.record(
    'S7-panel-selections-not-tracked',
    s7Patched > 0 && s7CountA === 0 && s7CountB === 0 && s7CountC === 0
      && s7MsgA.stamp?.mode === 'page' && s7MsgB.stamp?.mode === 'page' && s7MsgC.stamp?.mode === 'page',
    `patched=${s7Patched} counts=${s7CountA}/${s7CountB}/${s7CountC} stamps=${JSON.stringify([s7MsgA.stamp?.mode, s7MsgB.stamp?.mode, s7MsgC.stamp?.mode])}`,
  );

  // ==================== S8：宿主页 <textarea> 里划选照常进清单（C4） ====================
  await hostFieldSelect('host-ta', 2, 6);
  await openPanel();
  const s8Appeared = await waitQuoteCount(1);
  const s8Rows = s8Appeared ? await openPopoverAndRead() : [];
  rec.record(
    'S8-host-textarea-selection-tracked',
    s8Appeared && s8Rows.length === 1 && s8Rows[0].page && s8Rows[0].text === HOST_TA_TEXT.slice(2, 6),
    `appeared=${s8Appeared} rows=${JSON.stringify(s8Rows)}`,
  );
  // 清掉：移除（顺带覆盖 × 清选区高亮路径）
  await quoteSummary().hover();
  await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
  await p.getByTestId('btn-quote-remove').first().click();
  await waitUntil(async () => (await quoteCount()) === 0, 3000);
  await closePopover();

  // ==================== S9：落定规则（A2） ====================
  // a) 拖选中途停顿再继续不拆成两条
  // b) 脚本设选区 300ms 落定。关键前置：先等面板聚焦落定——openPanel 的 show() 会在 50ms
  //    后把焦点移进输入框（ps-composer），焦点从网页移入的那一刻 document 选区会被替换成
  //    输入框自己的（空）选区：脚本设选区若落在这次聚焦之前或之间，网页选区会被聚焦清掉，
  //    300ms 后落定时取到空、不产生条目（S9b 首次不落定的真实原因，非 selectionchange
  //    节流）。故先轮询 activeElement 已是 ps-composer（上限 2 秒）再设选区，此后落定一次
  //    即成，不再重试兜底。
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4, { pause: 700 });
  await openPanel();
  const s9aOk = await waitQuoteCount(1);
  const s9FocusSettled = await waitUntil(composerFocused, 2000);
  // 非按住方式（脚本设置选区）：选区停止变化 300ms 后落定
  await hostScriptSelect('山坡上紫色葡萄园连绵不绝', 3, 9);
  const s9bOk = await waitUntil(async () => (await quoteCount()) === 2, 5000);
  rec.record('S9-settle-rules', s9aOk && s9FocusSettled && s9bOk, `pauseOne=${s9aOk} focusSettled=${s9FocusSettled} scriptSettleTwo=${s9bOk} firstTry=${s9bOk}`);

  // ==================== S10：超长选区（200500 字）→ 截断标注 → truncated ====================
  // 先清掉 S9 的两条
  await quoteSummary().hover();
  await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
  while ((await p.getByTestId('btn-quote-remove').count()) > 0) {
    await p.getByTestId('btn-quote-remove').first().click();
    await sleep(150);
  }
  await closePopover();
  await waitUntil(async () => (await quoteCount()) === 0, 3000);
  await p.evaluate((selLen) => {
    const walker = document.createTreeWalker(document.getElementById('p-long'), NodeFilter.SHOW_TEXT);
    const n = walker.nextNode();
    const r = document.createRange();
    r.setStart(n, 0);
    r.setEnd(n, selLen);
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }, 200500);
  await openPanel();
  const s10Appeared = await waitQuoteCount(1);
  // B6 标注在悬浮清单行内：悬停打开清单后读取
  let s10OversizeNote = false;
  if (s10Appeared) {
    await quoteSummary().hover();
    await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
    s10OversizeNote = await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      return !!root.querySelector('[data-testid="quote-page-oversize"]');
    });
    await closePopover();
  }
  // S10 断言完毕：折叠 200k 段落（fullPage 截图对超大文本节点会长时间光栅化）
  await p.evaluate(() => {
    const long = document.getElementById('p-long');
    if (long) long.textContent = '（超长段落已折叠）';
    window.getSelection()?.removeAllRanges();
  });
  await closePopover();
  const s10Msg = s10Appeared ? await askAndAwait('超长选区提问') : null;
  const s10TextOk = !!s10Msg && (s10Msg.stamp.text ?? '').slice(0, 200000) === LONG_TEXT.slice(0, 200000);
  rec.record(
    'S10-oversize-note-and-stamp',
    s10Appeared && s10OversizeNote && !!s10Msg && s10Msg.stamp.mode === 'selection' && s10Msg.stamp.truncated === true && s10Msg.stamp.chars === 200500 && s10TextOk,
    `appeared=${s10Appeared} note=${s10OversizeNote} stamp=${JSON.stringify(s10Msg ? { ...s10Msg.stamp, text: `${s10Msg.stamp.text.length}字` } : null)}`,
  );

  // ==================== S11：新建对话与切换会话后仍在；刷新后消失（A5） ====================
  // 先清掉 S10 遗留的超长条目，让计数从 0 开始
  await quoteSummary().hover();
  await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
  while ((await p.getByTestId('btn-quote-remove').count()) > 0) {
    await p.getByTestId('btn-quote-remove').first().click();
    await sleep(150);
  }
  await closePopover();
  await waitUntil(async () => (await quoteCount()) === 0, 3000);
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4);
  await openPanel();
  const s11Base = await waitQuoteCount(1);
  await p.getByTestId('btn-new-chat').click();
  await sleep(600);
  await openPanel();
  const s11AfterNewChat = await quoteCount();
  // 切回原会话（第一个会话 = 本次发送的会话；history 层按数据渲染，用 data-sid 精确定位）
  const firstSid = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.sessions'))['ps.sessions'][0]);
  await p.getByTestId('btn-history').click();
  await p.getByTestId('ps-history-layer').waitFor({ state: 'visible', timeout: 5000 });
  await p.locator(`[data-sid="${firstSid}"]`).click();
  await sleep(600);
  await openPanel();
  const s11AfterSwitch = await quoteCount();
  // 刷新标签页：清单消失（内容脚本内存）。浮窗展开状态按标签页记忆（DESIGN 7.1），
  // 刷新后可能直接恢复展开面板（球隐藏），openPanel 两种状态都能进
  await p.reload({ waitUntil: 'load' });
  await openPanel();
  await sleep(400);
  const s11AfterReload = await quoteCount();
  rec.record(
    'S11-survives-chat-switch-dies-on-reload',
    s11Base && s11AfterNewChat === 1 && s11AfterSwitch === 1 && s11AfterReload === 0,
    `base=${s11Base} newChat=${s11AfterNewChat} switch=${s11AfterSwitch} reload=${s11AfterReload}`,
  );

  // ==================== S12：版式两档截图（清单＋说明行同显） ====================
  // S11 的 reload 会还原被折叠的超长段落（200500 字），fullPage 截图对超大文本节点
  // 光栅化耗时过长，先再折叠一次
  await p.evaluate(() => {
    const long = document.getElementById('p-long');
    if (long && (long.textContent ?? '').length > 1000) long.textContent = '（超长段落已折叠）';
  });
  await hostDragSelect('这里的金色麦田随风起伏', 3, 4);
  await openPanel();
  await waitQuoteCount(1);
  /** 版式检查：胶囊存在、说明行可见且完整落在 composer-box 内、不遮挡输入框 */
  const layoutCheck = () =>
    p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const pill = root.querySelector('[data-testid=composer-quotes]');
      const note = root.querySelector('[data-testid=quote-page-note]');
      const box = root.querySelector('.composer-box');
      const ta = root.querySelector('[data-testid=ps-composer]');
      if (!pill || !box || !ta) return { present: false };
      const pb = pill.getBoundingClientRect();
      const bb = box.getBoundingClientRect();
      const tb = ta.getBoundingClientRect();
      const overlap = !(pb.right <= tb.left + 0.5 || tb.right <= pb.left + 0.5 || pb.bottom <= tb.top + 0.5 || tb.bottom <= tb.top + 0.5);
      const noteOk = !note || (note.getBoundingClientRect().width > 0);
      return {
        present: pb.width > 0 && pb.height > 0,
        insideBox: pb.left >= bb.left - 1 && pb.right <= bb.right + 1 && pb.top >= bb.top - 1 && pb.bottom <= bb.bottom + 1,
        overlapsTextarea: overlap,
        noteOk,
      };
    });
  const lw = await layoutCheck();
  await shot(p, 'selection-chip-02-wide-1280.png');
  rec.record('S12-layout-wide', lw.present && lw.insideBox && !lw.overlapsTextarea && lw.noteOk, `layout=${JSON.stringify(lw)}`);

  await p.setViewportSize({ width: 480, height: 800 });
  await sleep(500);
  const ln = await layoutCheck();
  await shot(p, 'selection-chip-03-narrow-480.png');
  rec.record('S12-layout-narrow', ln.present && ln.insideBox && !ln.overlapsTextarea && ln.noteOk, `layout=${JSON.stringify(ln)}`);
  await p.setViewportSize({ width: 1280, height: 900 });
  await sleep(500); // 恢复宽版后等版式回流落定（与窄版切换同款；拖选落点另有 R5-1 轮询兜底）

  // ==================== S13：有效期按条目加入时算（R3） ====================
  // S12 留下 1 条（金色麦田，默认 5 分钟）→ 再框选一段（紫色葡萄园，默认）→ 桥设短 1.5s →
  // 框选第三段（白色芦苇，加入时读短桥）→ 第三条到期消失、前两条按各自到期时刻不受影响；
  // 桥恢复后发送仍按前两条的选中文字（D2「多条各自计时」在测试里可验证）。
  await hostDragSelect('山坡上紫色葡萄园连绵不绝', 3, 9);
  await openPanel();
  const s13Two = await waitQuoteCount(2);
  await p.evaluate(() => document.documentElement.setAttribute('data-ps-sel-ttl', '1500'));
  await hostDragSelect('湖畔的白色芦苇轻轻摇曳', 3, 4); // 拖选「白色芦苇」
  await openPanel();
  const s13Three = await waitQuoteCount(3);
  const s13AfterTtl = await waitUntil(async () => (await quoteCount()) === 2, 5000);
  await p.evaluate(() => document.documentElement.removeAttribute('data-ps-sel-ttl'));
  // 前两条仍是金色麦田＋紫色葡萄园（原文未过期、未被桥改动清掉）
  const s13Rows = await openPopoverAndRead();
  const s13Kept = s13Rows.length === 2 && s13Rows[0].text === '金色麦田' && s13Rows[1].text === '紫色葡萄园连绵不绝';
  await closePopover();
  const s13Msg = s13Kept ? await askAndAwait('部分过期后提问') : null;
  const s13StampOk = !!s13Msg && s13Msg.stamp.mode === 'selection' && s13Msg.stamp.text === '金色麦田\n\n紫色葡萄园连绵不绝' && s13Msg.stamp.chars === 15;
  rec.record(
    'S13-per-entry-expiry',
    s13Two && s13Three && s13AfterTtl && s13Kept && s13StampOk,
    `two=${s13Two} three=${s13Three} backToTwo=${s13AfterTtl} kept=${JSON.stringify(s13Rows)} stamp=${JSON.stringify(s13Msg ? { mode: s13Msg.stamp.mode, text: s13Msg.stamp.text, chars: s13Msg.stamp.chars } : null)}`,
  );

  // ==================== S14：历史空轮的旧对话照常发出（R4） ====================
  // 另种一个独立的旧会话（含两种空轮形态：纯空轮、追问条目缺 id/text 被拼装丢弃的空轮）
  // 加入 ps.sessions，从「会话历史」点进去切换——面板从存储加载整个会话（确定性），
  // 发送走面板内存会话，请求历史里两条空轮都应为固定占位「（这一轮没有文字内容）」，
  // 不报错、无空 user 消息；缺 id 条目的追问被拼装丢弃、不进请求。
  // 注意：不种进当前活动会话——面板靠 storage.onChanged → refreshSessions 异步刷新才看
  // 得到种进去的消息，固定 sleep 等刷新是竞态（机器稍慢必现 placeholder=false）；也不用
  // 「追问条目连 text 都没有」的形态做界面用例（那种极脏数据会让面板渲染崩溃，既有问题
  // 与本套件无关，主控已另行记录）。
  const emptyTurnSid = 'qa-empty-turn';
  // 种会话之前先等面板不在生成中＋当前活动会话最近一轮回答已落盘：面板的
  // storage.onChanged 处理在流式期间会跳过 refreshSessions（App.tsx
  // `if (!streamingRef.current) void refreshSessions(false)`），流没结束时种进去的
  // 会话不会出现在历史列表，且之后不会再有触发刷新的事件。条件是通用的（不绑定
  // S13 是否发送成功——前面某步失败时 S14 仍能独立验证自己要验的东西）。
  const s14PrevSettled = await waitUntil(async () => {
    const streaming = await p.evaluate(() => !!document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid="btn-stop"]'));
    if (streaming) return false;
    return ctrl.evaluate(async () => {
      const aid = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'];
      if (!aid) return false;
      const recS = (await chrome.storage.local.get('ps.s.' + aid))['ps.s.' + aid];
      if (!recS) return false;
      const assistants = recS.messages.filter((m) => m.role === 'assistant');
      const last = assistants[assistants.length - 1];
      return !!last && !!String(last.content ?? '').trim();
    });
  }, 15000);
  if (!s14PrevSettled) throw new Error('S14 前置未就绪：面板仍在生成中或最近一轮回答 15 秒内未落盘');
  const s14Seeded = await ctrl.evaluate(async () => {
    const ids = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? [];
    if (ids.includes('qa-empty-turn')) return false;
    const now = Date.now();
    await chrome.storage.local.set({
      'ps.sessions': [...ids, 'qa-empty-turn'],
      'ps.s.qa-empty-turn': {
        id: 'qa-empty-turn',
        title: '含空轮的旧会话（S14）',
        createdAt: now - 86400000,
        updatedAt: now - 3600000,
        messages: [
          { role: 'user', content: '', ts: now - 86400000 },
          { role: 'assistant', content: '旧回答。', ts: now - 86400000 + 1000 },
          { role: 'user', content: '', ts: now - 3600000, quotes: [{ text: '旧回答选段', question: '旧的追问' }] },
          { role: 'assistant', content: '第二个旧回答。', ts: now - 3600000 + 1000 },
        ],
      },
    });
    return true;
  });
  // 从会话历史切换进种会话（面板从存储加载整个会话）；开层后等列表出现该会话（storage
  // 事件驱动的 refreshSessions 异步完成）→ 点击 → 等历史弹层收起且面板标题切到该会话
  // （切换完成，此后发送走的是含空轮的内存会话）
  await p.getByTestId('btn-history').click();
  await p.getByTestId('ps-history-layer').waitFor({ state: 'visible', timeout: 5000 });
  const s14ListReady = await waitUntil(async () => {
    return p.evaluate(() => !!document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-sid="qa-empty-turn"]'));
  }, 10000);
  if (!s14ListReady) {
    const diag = await p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      return {
        items: [...root.querySelectorAll('[data-testid="history-item"]')].map((el) => el.getAttribute('data-sid')),
      };
    });
    throw new Error(`S14 种会话未出现在历史列表（等了 10 秒）：${JSON.stringify(diag)}`);
  }
  await p.locator('[data-sid="qa-empty-turn"]').click();
  await p.getByTestId('ps-history-layer').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => undefined);
  const s14Switched = await waitUntil(async () => {
    const title = await p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid="btn-history"] .session-title')?.textContent ?? '');
    return String(title).includes('含空轮的旧会话');
  }, 5000);
  const s14Before = bodies.length;
  // 切换完成（onSwitch 的 loadDraftForSession 是异步收尾）后发送；不用 askAndAwait——
  // 手写轮询带时间线，落库时刻一目了然（askAndAwait 15 秒窗曾等不到晚到的落库）
  let s14Msg = null;
  const s14Timeline = [];
  if (s14Seeded && s14Switched) {
    await p.getByTestId('ps-composer').fill('切进旧会话后提问');
    await p.getByTestId('btn-send').click();
    const t0 = Date.now();
    while (Date.now() - t0 < 25000 && !s14Msg) {
      await sleep(500);
      const last = await latestUserMsg();
      s14Timeline.push(`${Math.round((Date.now() - t0) / 500) * 0.5}s:${last ? String(last.content).slice(0, 10) : 'null'}`);
      if (last && last.content === '切进旧会话后提问') s14Msg = last;
    }
  }
  // 落库后 SW 组装发出的请求可能还在路上——等 mock 收到本次请求
  const s14ReqArrived = s14Msg ? await waitUntil(() => bodies.length > s14Before, 5000) : false;
  let s14ErrToast = false;
  {
    const t0 = Date.now();
    while (Date.now() - t0 < 2000) {
      const cls = await p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid="ps-toast"]')?.className ?? null);
      if (cls && String(cls).includes('err')) { s14ErrToast = true; break; }
      await sleep(150);
    }
  }
  const s14Body = bodies[bodies.length - 1];
  const s14Users = s14ReqArrived ? (s14Body?.messages ?? []).filter((m) => m.role === 'user') : [];
  const s14Placeholders = s14Users.filter((m) => m.content === '（这一轮没有文字内容）').length;
  const s14NoEmpty = s14Users.every((m) => String(m.content ?? '').trim().length > 0);
  const s14DroppedQuestion = s14ReqArrived && !JSON.stringify(s14Body?.messages ?? []).includes('旧的追问');
  rec.record(
    'S14-history-empty-turn-continues',
    s14Seeded && s14Switched && !!s14Msg && s14ReqArrived && !s14ErrToast && s14Placeholders === 2 && s14NoEmpty && s14DroppedQuestion,
    `seeded=${s14Seeded} switched=${s14Switched} sent=${!!s14Msg} reqArrived=${s14ReqArrived} errToast=${s14ErrToast} placeholders=${s14Placeholders} noEmpty=${s14NoEmpty} droppedQuestion=${s14DroppedQuestion} timeline=${s14Timeline.join(',')}`,
  );

  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
