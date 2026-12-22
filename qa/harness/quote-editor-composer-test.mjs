// 0.7 引用编辑器整合进底部输入区（任务书 B）：独立悬浮 QuoteEditor 取消，编辑态渲染在
// .composer-box 内，普通态/编辑态两态互斥——任何时刻只有一个主要输入区域，编辑态无发送入口。
// 真实构建（PS_DIST）+ 无头 Edge + 本地 mock 模型（记录每个请求体与顺序），全新 PS_QA_PROFILE。
// 用法：cd <worktree> && PS_DIST=.scratch/dist-b PS_QA_PROFILE=<独立目录> node qa/harness/quote-editor-composer-test.mjs
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('quote-editor-composer');
const ctx = await launchEdge();

// 固定回答素材（面板内划选 → 书童回答引用）
const ANSWER_TEXT = '这是一段足够长的回答正文，专门用来在书童面板内部划选验证引用追问的固定素材，同时保证拖选坐标有足够宽度与行高。';
const PANEL_NEEDLE = '专门用来在书童面板内部划选验证引用追问'; // 20 字
const PAGE_A = '这里的金色麦田随风起伏。';
const PAGE_B = '山坡上紫色葡萄园连绵不绝。';
const PAGE_C = '湖畔的白色芦苇轻轻摇曳。';
const LONG_QUOTE = '长摘录段落：' + '引用编辑态的摘录区应当在窄面板内正常折行并内部滚动，不会撑出横向滚动条。'.repeat(12); // ≈ 576 字
const LONG_QUESTION = Array.from({ length: 10 }, (_, i) => `第${i + 1}行追问内容，用来把追问输入框撑到自动增高上限之后再内部滚动。`).join('\n');

const pageHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>引用编辑态测试页</title><style>
body { margin: 24px; font: 16px/1.9 sans-serif; }
.col { max-width: 420px; }
</style></head><body><div class="col">
<h1>引用编辑态测试</h1>
<p id="p-a">${PAGE_A}</p>
<p id="p-b">${PAGE_B}</p>
<p id="p-c">${PAGE_C}</p>
<p id="p-long">${LONG_QUOTE}</p>
</div></body></html>`;

// ---------- 本地随机端口：GET / 测试页；POST 模型桩（SSE 回显固定素材；捕获请求体） ----------
const bodies = [];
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
  // 播种：清会话、mock 模型档案、关自动展开与会话绑定（口径同 selection-chip 的稳定写法）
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
        if (meta2?.activeId === pid && s2.llmBaseUrl === baseUrl) return;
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
  const collapsePanel = async () => {
    const ball = p.getByTestId('ps-ball');
    if (!(await ball.isVisible().catch(() => false))) {
      await p.getByTestId('btn-collapse').click();
      await ball.waitFor({ state: 'visible', timeout: 5000 });
    }
  };
  const composerFocused = () =>
    p.evaluate(() => {
      const a = document.querySelector('#__pagesquire_host__')?.shadowRoot?.activeElement;
      return a?.getAttribute?.('data-testid') === 'ps-composer';
    });
  const editMode = () =>
    p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      return !!root.querySelector('[data-testid="quote-editor"]');
    });
  const waitForEdit = async (timeoutMs = 5000) => {
    if (!(await waitUntil(editMode, timeoutMs))) throw new Error('未进入引用编辑态');
    const q = p.getByTestId('quote-question');
    if (!(await waitUntil(() => q.evaluate((el) => el.matches(':focus')), 2500))) throw new Error('追问输入未聚焦');
  };
  const waitEditorGone = async (timeoutMs = 4000) => {
    if (!(await waitUntil(async () => !(await editMode()), timeoutMs))) throw new Error('引用编辑态未退出');
  };

  /** 宿主页真实鼠标拖选：在含 paraText 的文本节点里从 startIdx 起拖选 len 个字符；
   *  确定性保障同 selection-chip：落点不被面板覆盖（等版式回流）+ 松开后核对选区。 */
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
    if (!pointClear) throw new Error(`拖选落点被面板覆盖 x=${pts.x1} y=${pts.y1}`);
    await p.bringToFront();
    // 偶发「只拖中首字」的落空（与 selection-chip 同款环境抖动）：核对不符则清选区重拖一次，断言口径不变
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        await p.evaluate(() => document.getSelection()?.removeAllRanges());
        await sleep(200);
      }
      await p.mouse.move(pts.x1, pts.y1);
      await p.mouse.down();
      await p.mouse.move(pts.x2, pts.y2, { steps: 12 });
      if (opts.noUp) return;
      await p.mouse.up();
      const picked = await p.evaluate(() => String(document.getSelection()));
      if (picked.trim() === expected.trim()) return;
      if (attempt === 1) {
        throw new Error(`拖选落空（含重试）：预期「${expected}」，实际「${picked.slice(0, 40)}」`);
      }
    }
  };

  /** 面板内（Shadow DOM 回答正文）真实鼠标拖选（先滚到底确保可见） */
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

  /** 网页选区落定后点划选图标：0.7 起先开快捷提问小窗，点主图标转移进引用编辑态
   *  （本套件所有调用点都在 collapsePanel() 之后，转移入口的收起态主图标可用）。
   *  「编辑态聚焦」断言保留。 */
  const clickPageQuote = async () => {
    const logo = p.getByTestId('btn-page-quote');
    await logo.waitFor({ state: 'visible', timeout: 5000 });
    const size = await logo.boundingBox();
    if (!size || size.width > 24 || size.height > 24) throw Error('网页追问按钮超出紧凑尺寸');
    await logo.click();
    await p.getByTestId('quick-ask').waitFor({ state: 'visible', timeout: 5000 });
    await p.getByTestId('ps-ball').click();
    await waitForEdit();
  };

  /** 引用胶囊与悬浮清单 */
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
    await p.mouse.move(60, 300);
    await waitUntil(async () => {
      return p.evaluate(() => !document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid="quote-popover"]'));
    }, 2000);
  };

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
          best = { content: last.content, quotes: last.quotes ?? [], ts: last.ts };
        }
      }
      return best;
    });
  const lastRequestUserContent = () => {
    const body = bodies[bodies.length - 1];
    const users = (body?.messages ?? []).filter((m) => m.role === 'user');
    return users.length ? users[users.length - 1].content : null;
  };

  // ==================== 种一条回答：普通提问一轮（mock 记到 bodies[0]） ====================
  await openPanel();
  await p.getByTestId('ps-composer').fill('请输出固定素材回答');
  await p.getByTestId('btn-send').click();
  const seeded = await waitUntil(async () => {
    const root = await p.evaluate(() => !!document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-quote-source]'));
    return root;
  }, 15000);
  if (!seeded) throw new Error('前置回答未生成（mock 模型无回执）');
  await p.evaluate(() => {
    const el = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
    if (el) { el.style.scrollBehavior = 'auto'; el.scrollTop = el.scrollHeight; }
  });
  await sleep(300);

  // ==================== T10a：面板内划选 → 书童回答引用进入编辑态 ====================
  await panelDragSelect(PANEL_NEEDLE);
  await p.getByTestId('btn-quote-followup').waitFor({ state: 'visible', timeout: 5000 });
  await p.getByTestId('btn-quote-followup').click();
  await waitForEdit();
  await p.getByTestId('quote-question').fill('回答引用的逐段追问');
  await p.getByTestId('quote-question').press('Enter');
  await waitEditorGone();
  const t10aPill = await waitQuoteCount(1);
  rec.record('T10a-answer-quote-edit-cycle', t10aPill, `pill=${t10aPill}`);

  // ==================== T10b：两条网页选段逐条编辑（点图标路径，编辑态聚焦且确认不发送） ====================
  const reqBeforeT10 = bodies.length;
  await collapsePanel();
  await hostDragSelect(PAGE_A, 3, 4); // 「金色麦田」
  await clickPageQuote();
  await p.getByTestId('quote-question').fill('第一段网页追问');
  await p.getByTestId('quote-question').press('Enter');
  await waitEditorGone();
  await collapsePanel();
  await hostDragSelect(PAGE_B, 3, 9); // 「紫色葡萄园连绵不绝」
  await clickPageQuote();
  await p.getByTestId('quote-question').fill('第二段网页追问');
  await p.getByTestId('quote-question').press('Enter');
  await waitEditorGone();
  const t10Count = await waitQuoteCount(3);
  const t10Rows = t10Count ? await openPopoverAndRead() : [];
  const t10OrderOk = t10Rows.length === 3 && !t10Rows[0].page && t10Rows[0].question === '回答引用的逐段追问'
    && t10Rows[1].page && t10Rows[1].text === '金色麦田' && t10Rows[1].question === '第一段网页追问'
    && t10Rows[2].page && t10Rows[2].text === '紫色葡萄园连绵不绝' && t10Rows[2].question === '第二段网页追问';
  await closePopover();
  rec.record(
    'T10b-page-quotes-edit-and-popover-view',
    t10Count && t10OrderOk && bodies.length === reqBeforeT10,
    `count=${t10Count} rows=${JSON.stringify(t10Rows)} reqDelta=${bodies.length - reqBeforeT10}`,
  );

  // ==================== T10c：清单 ✎ 改追问 + 移除一条 + 重加 ====================
  await quoteSummary().hover();
  await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
  await p.getByTestId('btn-quote-edit').nth(2).click();
  await waitForEdit();
  await p.getByTestId('quote-question').fill('第二段网页追问改');
  await p.getByTestId('quote-question').press('Enter');
  await waitEditorGone();
  await quoteSummary().hover();
  await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
  await p.getByTestId('btn-quote-remove').nth(1).click(); // 移除「金色麦田」
  const afterRemove = await waitQuoteCount(2);
  await closePopover();
  await collapsePanel();
  await hostDragSelect(PAGE_A, 3, 4);
  await clickPageQuote();
  await p.getByTestId('quote-question').press('Enter'); // 空追问直接确认（重新加入的条目）
  await waitEditorGone();
  const reAddCount = await waitQuoteCount(3);
  rec.record(
    'T10c-edit-remove-readd',
    afterRemove && reAddCount,
    `afterRemove=${afterRemove} reAdd=${reAddCount}`,
  );

  // ==================== T10d：统一发送，请求带全部引用与逐段追问 ====================
  const reqBeforeSend = bodies.length;
  await p.getByTestId('ps-composer').fill('统一发送检查');
  await p.getByTestId('btn-send').click();
  let sentMsg = null;
  const sentOk = await waitUntil(async () => {
    const last = await latestUserMsg();
    if (last && last.content === '统一发送检查') { sentMsg = last; return true; }
    return false;
  }, 15000);
  const reqArrived = sentOk ? await waitUntil(() => bodies.length > reqBeforeSend, 5000) : false;
  const reqContent = lastRequestUserContent() ?? '';
  const quotesOk = !!sentMsg && sentMsg.quotes.length === 3
    && !sentMsg.quotes[0].origin && sentMsg.quotes[0].question === '回答引用的逐段追问'
    && sentMsg.quotes[1].origin === 'page' && sentMsg.quotes[1].question === '第二段网页追问改'
    && sentMsg.quotes[2].origin === 'page' && !sentMsg.quotes[2].question;
  const reqOk = reqArrived
    && reqContent.includes('【选段 1】') && reqContent.includes('针对该段的问题：回答引用的逐段追问')
    && reqContent.includes('【选中文字 1】') && reqContent.includes('针对该段的问题：第二段网页追问改');
  const consumedOk = await waitQuoteCount(0);
  rec.record(
    'T10d-aggregate-send-carries-all',
    sentOk && reqArrived && quotesOk && reqOk && consumedOk && bodies.length === reqBeforeSend + 1,
    `sent=${sentOk} req=${reqArrived} quotes=${JSON.stringify(sentMsg?.quotes?.map((q) => [q.origin ?? 'ans', q.question]))} reqOk=${reqOk} consumed=${consumedOk} reqDelta=${bodies.length - reqBeforeSend}`,
  );

  // ==================== T4：编辑前主输入框草稿在编辑态确认后原样恢复 ====================
  await openPanel();
  const DRAFT = '主输入框草稿在编辑态前后保持原样';
  await p.getByTestId('ps-composer').fill(DRAFT);
  await waitUntil(composerFocused, 2000);
  await collapsePanel();
  await hostDragSelect(PAGE_C, 3, 4); // 「白色芦苇」
  await clickPageQuote();
  await p.getByTestId('quote-question').fill('芦苇追问');
  await p.getByTestId('quote-question').press('Enter');
  await waitEditorGone();
  const draftKept = await waitUntil(async () => (await p.getByTestId('ps-composer').inputValue()) === DRAFT, 3000);
  rec.record('T4-composer-draft-preserved', draftKept, `input=${JSON.stringify(await p.getByTestId('ps-composer').inputValue())}`);

  // ==================== T2/T1：编辑态结构——单一输入容器、主输入区不渲染、无浮层定位 ====================
  await collapsePanel();
  await hostDragSelect(PAGE_A, 3, 4); // 同页同文去重 → 回到已有条目的编辑态
  await clickPageQuote();
  const struct = await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const panel = root.querySelector('[data-testid="ps-panel"]');
    const box = root.querySelector('.composer-box');
    const editor = root.querySelector('[data-testid="quote-editor"]');
    const st = editor ? getComputedStyle(editor) : null;
    const q = root.querySelector('[data-testid="quote-question"]');
    const qSt = q ? getComputedStyle(q) : null;
    return {
      boxCount: root.querySelectorAll('.composer-box').length,
      editorInBox: !!editor && !!editor.closest('.composer-box'),
      editorPosition: st?.position ?? null,
      editorBorder: st ? `${st.borderTopWidth}/${st.borderRightWidth}` : null,
      editorShadow: st?.boxShadow ?? null,
      boxBorderRadius: box ? getComputedStyle(box).borderTopLeftRadius : null,
      editorRadius: st?.borderTopLeftRadius ?? null,
      questionCount: root.querySelectorAll('[data-testid="quote-question"]').length,
      composerCount: root.querySelectorAll('[data-testid="ps-composer"]').length,
      pillCount: root.querySelectorAll('[data-testid="composer-quotes"]').length,
      sendCount: root.querySelectorAll('[data-testid="btn-send"],[data-testid="btn-stop"]').length,
      plusCount: root.querySelectorAll('[data-testid="btn-plus"]').length,
      sourceCount: root.querySelectorAll('[data-testid="btn-source-trigger"]').length,
      modelCount: root.querySelectorAll('[data-testid="btn-model-entry"]').length,
      questionResize: qSt?.resize ?? null,
      questionBorder: qSt ? `${qSt.borderTopWidth}/${qSt.borderBottomWidth}` : null,
      editorWidth: editor ? `${Math.round(editor.getBoundingClientRect().width)}` : null,
      boxWidth: box ? `${Math.round(box.getBoundingClientRect().width)}` : null,
      sourceLine: editor?.querySelector('.quote-editor-head span')?.textContent ?? null,
    };
  });
  rec.record(
    'T1-T2-edit-mode-single-input-inflow',
    struct.boxCount === 1 && struct.editorInBox && struct.editorPosition === 'static'
      && struct.editorBorder === '0px/0px' && struct.editorShadow === 'none'
      && struct.questionCount === 1 && struct.composerCount === 0 && struct.pillCount === 0
      && struct.sendCount === 0 && struct.plusCount === 0 && struct.sourceCount === 0 && struct.modelCount === 0
      && struct.questionResize === 'none' && struct.questionBorder === '0px/0px'
      && Number(struct.editorWidth) > 0 && Number(struct.editorWidth) <= Number(struct.boxWidth),
    JSON.stringify(struct),
  );
  // 来源行口径：同页网页选中 → 「网页选中 · 所选文字」
  rec.record('T2-source-line-page', struct.sourceLine === '网页选中 · 所选文字', `line=${JSON.stringify(struct.sourceLine)}`);

  // ==================== T5：Shift+Enter 换行不退出 ====================
  const q = p.getByTestId('quote-question');
  await q.fill('第一行');
  await q.press('Shift+Enter');
  await q.pressSequentially('第二行');
  const t5Value = await q.inputValue();
  const t5Still = await editMode();
  rec.record('T5-shift-enter-newline-stays', t5Still && t5Value === '第一行\n第二行', `value=${JSON.stringify(t5Value)} still=${t5Still}`);

  // ==================== T6：IME 组合期 Enter 不确认（isComposing / keyCode 229） ====================
  const reqBeforeIme = bodies.length;
  await q.evaluate((el) => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true, composed: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true, composed: true }));
  });
  await sleep(250);
  const t6Still = await editMode();
  rec.record('T6-ime-enter-no-confirm', t6Still, `still=${t6Still} reqDelta=${bodies.length - reqBeforeIme}`);

  // ==================== T3：编辑态 Enter → 回普通态、焦点回主输入框、胶囊更新、0 请求 ====================
  await q.press('Enter');
  await waitEditorGone();
  await sleep(300); // 留出意外请求窗口
  const t3Focus = await waitUntil(composerFocused, 3000);
  const t3Pill = await quoteCount();
  rec.record(
    'T3-enter-confirms-no-send',
    t3Focus && t3Pill === 2 && bodies.length === reqBeforeIme,
    `focus=${t3Focus} pill=${t3Pill} reqDelta=${bodies.length - reqBeforeIme}`,
  );
  // T4 复核：确认后主输入框草稿仍在
  const t4b = (await p.getByTestId('ps-composer').inputValue()) === DRAFT;
  rec.record('T4b-draft-intact-after-confirm', t4b, `ok=${t4b}`);

  // ==================== T7：Esc 退出、追问保留、不停止不收起 ====================
  const reqBeforeEsc = bodies.length;
  await collapsePanel();
  await hostDragSelect(PAGE_B, 3, 9); // 「紫色葡萄园连绵不绝」
  await clickPageQuote();
  await p.getByTestId('quote-question').fill('Esc 后应保留的追问');
  await p.keyboard.press('Escape');
  await waitEditorGone();
  await sleep(200);
  const t7State = await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    return {
      panel: !!root.querySelector('[data-testid="ps-panel"]'),
      ball: !!root.querySelector('[data-testid="ps-ball"]'),
      stop: !!root.querySelector('[data-testid="btn-stop"]'),
      composer: !!root.querySelector('[data-testid="ps-composer"]'),
      focused: root.activeElement?.getAttribute?.('data-testid') ?? null,
    };
  });
  const t7Rows = await openPopoverAndRead();
  const escKept = t7Rows.some((row) => row.question === 'Esc 后应保留的追问');
  await closePopover();
  rec.record(
    'T7-esc-exits-keeps-no-collapse',
    t7State.panel && !t7State.ball && !t7State.stop && t7State.composer && t7State.focused === 'ps-composer'
      && escKept && bodies.length === reqBeforeEsc,
    `state=${JSON.stringify(t7State)} kept=${escKept} reqDelta=${bodies.length - reqBeforeEsc}`,
  );

  // ==================== T8：点击 .composer-box 以外退出且内容保留（不强行移动焦点） ====================
  await collapsePanel();
  await hostDragSelect(PAGE_C, 3, 4);
  await clickPageQuote();
  await p.getByTestId('quote-question').fill('点外退出内容保留');
  // 消息区在 .composer-box 之外（不触发失焦收起，也不会误开顶栏入口）；点左上角空白处
  await p.locator('.messages').click({ position: { x: 30, y: 12 } });
  await waitEditorGone();
  const t8Rows = await openPopoverAndRead();
  const t8Kept = t8Rows.some((row) => row.question === '点外退出内容保留');
  const t8Focus = await p.evaluate(() => {
    const a = document.querySelector('#__pagesquire_host__')?.shadowRoot?.activeElement;
    return a?.getAttribute?.('data-testid') ?? null;
  });
  await closePopover();
  rec.record('T8-outside-click-dismiss-keeps', t8Kept && t8Focus !== 'quote-question', `kept=${t8Kept} focus=${t8Focus}`);

  // ==================== T9：「完成」按钮路径 ====================
  await quoteSummary().hover();
  await p.getByTestId('quote-popover').waitFor({ state: 'visible', timeout: 4000 });
  await p.getByTestId('btn-quote-edit').first().click();
  await waitForEdit();
  await p.getByTestId('quote-question').fill('完成按钮路径检查');
  const reqBeforeDone = bodies.length;
  await p.getByTestId('quote-edit-done').click();
  await waitEditorGone();
  const t9Focus = await waitUntil(composerFocused, 3000);
  await sleep(250);
  rec.record(
    'T9-done-button-confirm',
    t9Focus && bodies.length === reqBeforeDone,
    `focus=${t9Focus} reqDelta=${bodies.length - reqBeforeDone}`,
  );

  // ==================== T11：长引用（≈600 字）＋长追问（10 行）在 430/360 宽度下无溢出 ====================
  await collapsePanel();
  await waitUntil(composerFocused, 2000);
  // 脚本设长选区（非按住方式；先等面板焦点落定，防聚焦瞬间替换选区——selection-chip S9b 同款）
  await p.evaluate((selLen) => {
    const walker = document.createTreeWalker(document.getElementById('p-long'), NodeFilter.SHOW_TEXT);
    const n = walker.nextNode();
    const r = document.createRange();
    r.setStart(n, 0);
    r.setEnd(n, Math.min(n.textContent.length, selLen));
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }, 600);
  await clickPageQuote();
  await p.getByTestId('quote-question').fill(LONG_QUESTION);
  await sleep(200);
  const layoutAt = () =>
    p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const panel = root.querySelector('[data-testid="ps-panel"]');
      const box = root.querySelector('.composer-box');
      const editor = root.querySelector('[data-testid="quote-editor"]');
      const q = root.querySelector('[data-testid="quote-question"]');
      const done = root.querySelector('[data-testid="quote-edit-done"]');
      const blockquote = editor?.querySelector('blockquote');
      const fit = (el) => ({ sw: el.scrollWidth, cw: el.clientWidth, rect: el.getBoundingClientRect() });
      const pf = fit(panel); const bf = fit(box); const ef = fit(editor); const qf = fit(q);
      const doneRect = done?.getBoundingClientRect();
      const pr = pf.rect;
      return {
        panelNoX: pf.sw <= pf.cw + 1,
        boxNoX: bf.sw <= bf.cw + 1,
        editorNoX: ef.sw <= ef.cw + 1,
        questionNoX: qf.sw <= qf.cw + 1,
        quoteScroll: blockquote ? blockquote.scrollHeight > blockquote.clientHeight + 1 : false,
        questionScroll: q.scrollHeight > q.clientHeight + 1,
        questionMaxH: qf.rect.height <= 122,
        doneVisible: !!doneRect && doneRect.width > 0 && doneRect.height > 0
          && doneRect.left >= pr.left - 1 && doneRect.right <= pr.right + 1
          && doneRect.top >= pr.top - 1 && doneRect.bottom <= pr.bottom + 1,
        panelW: Math.round(pr.width),
        editorW: Math.round(ef.rect.width),
        questionH: Math.round(qf.rect.height),
      };
    });
  await p.setViewportSize({ width: 446, height: 800 });
  await sleep(500);
  const wide = await layoutAt();
  await shot(p, 'quote-editor-composer-wide-430.png');
  await p.setViewportSize({ width: 360, height: 800 });
  await sleep(500);
  const narrow = await layoutAt();
  await shot(p, 'quote-editor-composer-narrow-360.png');
  rec.record(
    'T11-long-quote-question-no-overflow',
    wide.panelNoX && wide.boxNoX && wide.editorNoX && wide.questionNoX && wide.quoteScroll && wide.questionScroll
      && wide.doneVisible && wide.questionMaxH
      && narrow.panelNoX && narrow.boxNoX && narrow.editorNoX && narrow.questionNoX && narrow.quoteScroll
      && narrow.questionScroll && narrow.doneVisible && narrow.questionMaxH,
    `wide=${JSON.stringify(wide)} narrow=${JSON.stringify(narrow)}`,
  );
  // 编辑态截图（桌面）供人工核对：恢复桌面宽度后截一张普通态+胶囊
  await p.setViewportSize({ width: 1280, height: 900 });
  await sleep(400);
  await shot(p, 'quote-editor-composer-edit-1280.png');
  await p.getByTestId('quote-edit-done').click();
  await waitEditorGone();
  await shot(p, 'quote-editor-composer-normal-1280.png');

  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
