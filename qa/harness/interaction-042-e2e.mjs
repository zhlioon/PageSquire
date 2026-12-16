// 0.4.2 交互专项端到端测试套件（无头 Edge + 独立临时 profile + 本地 mock）
// 覆盖 6 项需求：
// 1. 字幕获取前登录检查与失败回执引导
// 2. 统一进行中状态（15px 次要色、统一间距、品牌圆点、循环透明度省略号、prefers-reduced-motion）
// 3. 原文旁追问浮层（上下避让、自动聚焦、暂存、关闭保留、面板收起不残留）
// 4. 底部引用标识与浮层（悬浮保持输入焦点、移入操作、Esc 仅关浮层、键盘可访问、编辑回原文/旧引用条目附近、长内容滚动）
// 5. 已发送气泡单行引用摘要（固定高度、悬浮快照、仅填逐段问题时气泡正文直接展示）
// 6. 网页外失焦收起（空白处、iframe、扩展 popup、工具栏去抖、面板内不误关；切标签/切窗口不收起）
// 0.4.3 追加：
// 14. 原位追问浮窗与白色主面板分层（强边界 + 轻分区底 + 弹出阴影；内输入框纯白；摘录左竖线）
// 0.4.4 修订（15~17）：原位追问浮窗改为「逐条录入、汇总后统一提交」——Enter 确认本条保存到底部输入框（不发送）、
//       Shift+Enter 换行、IME 组合态（isComposing / keyCode 229）不触发；空内容按 Enter 等同「完成」（引用保留）；
//       多处逐条录入后在底部汇总一次发送，正文按序包含每处摘录与问题，发送后草稿清空。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from './node_modules/playwright-core/index.mjs';
import { DIST, makeRecorder, clearSessionStorage, clearTaskStorage, seedLlmProfile } from './lib.mjs';

const rec = makeRecorder('interaction-042-e2e');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-042-e2e-'));

// ---- 本地 mock 网页服务 ----
const webServer = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>PageSquire 0.4.2 ${req.url}</title>
    <body style="font-family:system-ui;padding:24px">
      <h1>0.4.2 交互验证页 ${req.url}</h1>
      <p id="blank" style="padding:16px;border:1px solid #ddd">网页空白区域</p>
      <iframe id="page-iframe" srcdoc="<button id='iframe-btn'>页面内iframe按钮</button>" style="width:260px;height:110px"></iframe>
    </body></html>`);
});
await new Promise((r) => webServer.listen(0, '127.0.0.1', r));
const webBase = `http://127.0.0.1:${webServer.address().port}`;

// ---- 本地 mock LLM（OpenAI 兼容 SSE，支持思考延迟、工具调用与搜索流） ----
let llmMode = 'reply'; // 'reply' | 'tool-subtitle' | 'tool-feedback'
let llmDelayMs = 0;
let llmReplyText = '默认回答。';
let llmFeedDelayMs = 0;
let llmFirstBody = '';
const capturedBodies = [];

function writeSse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  for (const obj of chunks) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const llmServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', async () => {
    const body = JSON.parse(raw || '{}');
    capturedBodies.push(body);
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const hasTool = msgs.some((m) => m.role === 'tool');
    if (llmMode === 'tool-subtitle' && !hasTool) {
      if (llmDelayMs) await sleep(llmDelayMs);
      const chunks = [];
      if (llmFirstBody) {
        chunks.push({ choices: [{ delta: { content: llmFirstBody }, finish_reason: null }] });
      }
      chunks.push({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'call_sub_1', type: 'function', function: { name: 'import_subtitle', arguments: '{}' } }],
            },
            finish_reason: null,
          },
        ],
      });
      chunks.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      return writeSse(res, chunks);
    }
    if (llmMode === 'tool-feedback' && !hasTool) {
      if (llmDelayMs) await sleep(llmDelayMs);
      return writeSse(res, [
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_fb_1',
                    type: 'function',
                    // 路 D 后不带局部参数的 scope=all 是整体读取入口；本场景验证工具运行状态 UI，
                    // 改用窗口读取的等价局部调用（提问「大家都在刷什么弹幕」对应播放点附近语义）
                    function: { name: 'read_video_feedback', arguments: JSON.stringify({ kind: 'danmaku', scope: 'window', position: 10 }) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    }
    if (hasTool && llmFeedDelayMs) await sleep(llmFeedDelayMs);
    if (!hasTool && llmDelayMs) await sleep(llmDelayMs);
    const toolReceipt = msgs.findLast((m) => m.role === 'tool')?.content ?? '';
    const answer = hasTool && toolReceipt.includes('请在当前浏览器登录 B 站后重试')
      ? '未能获取到字幕，请在当前浏览器登录 B 站后重试。'
      : llmReplyText;
    return writeSse(res, [
      { choices: [{ delta: { content: answer }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
  });
});
await new Promise((r) => llmServer.listen(0, '127.0.0.1', r));
const llmBase = `http://127.0.0.1:${llmServer.address().port}`;

const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'msedge',
  headless: true,
  viewport: { width: 1280, height: 900 },
  args: [
    `--disable-extensions-except=${DIST}`,
    `--load-extension=${DIST}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-popup-blocking',
    '--lang=zh-CN',
  ],
});

try {
  let sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;

  // Mock B 站接口：用于 I01（未登录空字幕）与 I02（工具运行状态停留窗口）
  let biliSubtitleDelayMs = 0;
  let biliDanmakuDelayMs = 0;
  await ctx.route(/api\.bilibili\.com|comment\.bilibili\.com/, async (route) => {
    const url = route.request().url();
    if (url.includes('/x/web-interface/nav')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: -101,
          data: {
            isLogin: false,
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        }),
      });
    }
    if (url.includes('/x/web-interface/view')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          data: {
            bvid: 'BV1042TEST01',
            aid: 123456,
            cid: 998877,
            title: '0.4.2 字幕与状态测试视频',
            duration: 300,
            owner: { name: '测试UP主' },
            desc: '测试视频简介',
            pages: [{ page: 1, cid: 998877, part: 'P1', duration: 300 }],
          },
        }),
      });
    }
    if (url.includes('/x/player/wbi/v2')) {
      if (biliSubtitleDelayMs) await sleep(biliSubtitleDelayMs);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ code: 0, data: { subtitle: { subtitles: [] } } }),
      });
    }
    if (url.includes('seg.so') || url.includes('list.so')) {
      if (biliDanmakuDelayMs) await sleep(biliDanmakuDelayMs);
      return route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        body: Buffer.alloc(0),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, data: {} }) });
  });
  await ctx.route(/^https:\/\/www\.bilibili\.com\/video\/BV1042TEST01/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>0.4.2 字幕测试视频_哔哩哔哩_bilibili</title><body><h1 class="video-title">0.4.2 字幕测试视频</h1></body></html>',
    }),
  );

  const ctrl = await ctx.newPage();
  await ctrl.goto(`chrome-extension://${extId}/options.html`);
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({
      'ps.settings': { autoExpand: false, sessionPerTab: false, taskNotifications: false },
      'ps.wizardDone': true,
    });
  });
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  await seedLlmProfile(ctrl, { baseUrl: llmBase, apiKey: 'test-key', model: 'mock-042' });

  const openPanel = async (p) => {
    await p.bringToFront();
    const panel = p.getByTestId('ps-panel');
    if (await panel.isVisible().catch(() => false)) return panel;
    const ball = p.getByTestId('ps-ball');
    await ball.waitFor({ state: 'visible', timeout: 15000 });
    await ball.click();
    await panel.waitFor({ state: 'visible', timeout: 8000 });
    return panel;
  };

  const selectTextInSource = async (p, snippet) => {
    const pts = await p.evaluate((needle) => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      for (const src of root.querySelectorAll('[data-quote-source]')) {
        const w = document.createTreeWalker(src, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          const idx = (n.textContent ?? '').indexOf(needle);
          if (idx >= 0) {
            const scrollEl = src.closest('.messages');
            const pBounds = scrollEl?.getBoundingClientRect();
            const preRange = document.createRange();
            preRange.setStart(n, idx);
            preRange.setEnd(n, idx + needle.length);
            const preRect = preRange.getBoundingClientRect();
            if (pBounds && (preRect.top < pBounds.top || preRect.bottom > pBounds.bottom)) {
              n.parentElement?.scrollIntoView({ block: 'center' });
            }
            const r = document.createRange();
            r.setStart(n, idx);
            r.setEnd(n, idx + needle.length);
            const rects = [...r.getClientRects()].filter((x) => x.width > 0 && (!pBounds || (x.top < pBounds.bottom && x.bottom > pBounds.top)));
            if (rects.length) {
              return {
                x1: rects[0].left + 2,
                y1: rects[0].top + rects[0].height / 2,
                x2: rects.at(-1).right - 2,
                y2: rects.at(-1).top + rects.at(-1).height / 2,
              };
            }
          }
        }
      }
      return null;
    }, snippet);
    assert.ok(pts, `未找到可划选文本: ${snippet}`);
    await p.mouse.move(pts.x1, pts.y1);
    await p.mouse.down();
    await p.mouse.move(pts.x2, pts.y2, { steps: 10 });
    await p.mouse.up();
    const btn = p.getByTestId('btn-quote-followup');
    await btn.waitFor({ state: 'visible', timeout: 5000 });
    return btn;
  };

  // ==================== I01 & I02：B 站登录提示 + 统一进行中状态 ====================
  const biliPage = await ctx.newPage();
  await biliPage.goto('https://www.bilibili.com/video/BV1042TEST01', { waitUntil: 'domcontentloaded' });
  await openPanel(biliPage);

  // I01 + I02a：触发思考中 -> 正文+正在提取字幕 -> 回喂思考中 -> 未登录提示完成
  llmMode = 'tool-subtitle';
  llmDelayMs = 600;
  llmFirstBody = '先为你查看一下视频字幕。';
  llmFeedDelayMs = 700;
  biliSubtitleDelayMs = 900;
  capturedBodies.length = 0;

  await biliPage.getByTestId('ps-composer').fill('帮我总结这个视频');
  await biliPage.getByTestId('btn-send').click();

  const readStatusStyle = (p) =>
    p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__')?.shadowRoot;
      const art = root?.querySelector('[data-testid=stream-answer]');
      const st = art?.querySelector('.stream-status');
      const head = art?.querySelector('.answer-head');
      const bodyDiv = art?.querySelector('.answer-content > div');
      const dot = st?.querySelector('.stream-status-dots span');
      const brandDot = art?.querySelector('.answer-head .answer-dot');
      if (!st) return null;
      const stRect = st.getBoundingClientRect();
      const refRect = (bodyDiv ?? head)?.getBoundingClientRect();
      return {
        text: st.textContent,
        testid: st.getAttribute('data-testid'),
        fontSize: getComputedStyle(st).fontSize,
        color: getComputedStyle(st).color,
        dotAnim: dot ? getComputedStyle(dot).animationName : null,
        hasBrandDot: !!brandDot,
        gapTop: refRect ? Math.round(stRect.top - refRect.bottom) : null,
      };
    });

  let thinkingSnap = null;
  let subToolSnap = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    const s = await readStatusStyle(biliPage);
    if (s?.testid === 'stream-placeholder' && !thinkingSnap) thinkingSnap = s;
    if (s?.testid === 'stream-tool-status' && s.text === '正在提取字幕...' && !subToolSnap) subToolSnap = s;
    if (thinkingSnap && subToolSnap) break;
    await sleep(60);
  }
  // 等待完整回复完成
  await biliPage.waitForFunction(
    () => !document.querySelector('#__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=stream-answer]'),
    undefined,
    { timeout: 15000 },
  );
  const toolReq = capturedBodies.find((b) => Array.isArray(b.messages) && b.messages.some((m) => m.role === 'tool'));
  const toolReceiptText = toolReq?.messages?.find((m) => m.role === 'tool')?.content ?? '';
  const lastAnswer = await biliPage.locator('article.answer .answer-content').last().textContent();
  rec.record(
    'I01-subtitle-login-e2e',
    toolReceiptText.includes('请在当前浏览器登录 B 站后重试') &&
      toolReceiptText.includes('请向用户说明上述失败原因及其中的操作建议') &&
      (lastAnswer ?? '').includes('请在当前浏览器登录 B 站后重试'),
    `receipt=${toolReceiptText.slice(0, 80)}`,
  );

  // I02b：再验证 read_video_feedback 状态 + prefers-reduced-motion 降级
  llmMode = 'tool-feedback';
  llmDelayMs = 200;
  llmFirstBody = '';
  llmFeedDelayMs = 200;
  biliDanmakuDelayMs = 1200;
  await biliPage.getByTestId('ps-composer').fill('大家都在刷什么弹幕？');
  await biliPage.getByTestId('btn-send').click();
  let fbSnap = null;
  let reducedAnim = null;
  const tFb = Date.now();
  while (Date.now() - tFb < 10000) {
    const s = await readStatusStyle(biliPage);
    if (s?.testid === 'stream-tool-status' && s.text === '正在读取弹幕与评论...') {
      fbSnap = s;
      const cdp = await ctx.newCDPSession(biliPage);
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await sleep(50);
      reducedAnim = await biliPage.evaluate(() => {
        const d = document.querySelector('#__pagesquire_host__')?.shadowRoot?.querySelector('.stream-status-dots span');
        return d ? getComputedStyle(d).animationName : null;
      });
      await cdp.send('Emulation.setEmulatedMedia', { features: [] });
      await cdp.detach();
      break;
    }
    await sleep(60);
  }
  await biliPage.waitForFunction(
    () => !document.querySelector('#__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=stream-answer]'),
    undefined,
    { timeout: 15000 },
  );
  const afterDoneStatus = await readStatusStyle(biliPage);
  rec.record(
    'I02-status-unified-style',
    !!thinkingSnap &&
      !!subToolSnap &&
      !!fbSnap &&
      thinkingSnap.fontSize === '15px' &&
      subToolSnap.fontSize === '15px' &&
      fbSnap.fontSize === '15px' &&
      thinkingSnap.color === 'rgb(119, 115, 111)' &&
      subToolSnap.color === 'rgb(119, 115, 111)' &&
      fbSnap.color === 'rgb(119, 115, 111)' &&
      thinkingSnap.hasBrandDot &&
      subToolSnap.hasBrandDot &&
      thinkingSnap.dotAnim === 'ps-status-dot' &&
      subToolSnap.dotAnim === 'ps-status-dot' &&
      reducedAnim === 'none' &&
      Math.abs((thinkingSnap.gapTop ?? -99) - (subToolSnap.gapTop ?? 99)) <= 2 &&
      afterDoneStatus === null,
    `think=${JSON.stringify(thinkingSnap)} sub=${JSON.stringify(subToolSnap)} fb=${JSON.stringify(fbSnap)} reduced=${reducedAnim}`,
  );
  await biliPage.close();

  // ==================== I03 ~ I08 & I12：引用交互全套 ====================
  await clearSessionStorage(ctrl);
  const pageA = await ctx.newPage();
  await pageA.goto(`${webBase}/a`);
  await openPanel(pageA);

  // 种一段足够长的回答，分别处于面板上半区和接近底部，便于测上下避让和长摘录滚动
  const TOP_SNIPPET = '顶部核心结论：缓存默认保留 24 小时后自动刷新。';
  const MID_SNIPPET = '中间关键规则：失败时自动重试两次再提示人工处理。';
  const BOT_SNIPPET = '底部补充说明：每次写入都会记录完整审计摘要供核对。';
  const LONG_SNIPPET = '超长段落摘录测试：' + '保留完整上下文以验证长摘录在浮层内部独立滚动且不会撑出主面板。'.repeat(12);
  const filler = Array.from({ length: 10 }, (_, i) => `过渡说明段落 ${i + 1}：用于拉开首尾选段在阅读区内的垂直间距。`).join('\n\n');

  llmMode = 'reply';
  llmDelayMs = 0;
  llmReplyText = `${TOP_SNIPPET}\n\n${MID_SNIPPET}\n\n${filler}\n\n${LONG_SNIPPET}\n\n${BOT_SNIPPET}`;
  await pageA.getByTestId('ps-composer').fill('请输出一份包含多段结论的长说明');
  await pageA.getByTestId('btn-send').click();
  await pageA.locator('[data-quote-source]').first().waitFor({ state: 'visible', timeout: 10000 });
  await pageA.waitForFunction(
    () => !document.querySelector('#__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=stream-answer]'),
    undefined,
    { timeout: 10000 },
  );

  // I03：原文旁追问浮层（顶部选段放下方、底部选段向上避让、直接聚焦、关闭保留、收起面板不残留）
  await pageA.evaluate(() => {
    const msgs = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
    msgs.scrollTop = 0;
  });
  await sleep(100);
  const topBtn = await selectTextInSource(pageA, TOP_SNIPPET);
  await topBtn.click();
  const editor = pageA.getByTestId('quote-editor');
  await editor.waitFor({ state: 'visible' });
  const topCheck = await pageA.evaluate((needle) => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    const panel = r.querySelector('[data-testid=ps-panel]').getBoundingClientRect();
    const ed = r.querySelector('[data-testid=quote-editor]').getBoundingClientRect();
    const q = r.querySelector('[data-testid=quote-question]');
    const src = r.querySelector('[data-quote-source]');
    const w = document.createTreeWalker(src, NodeFilter.SHOW_TEXT);
    let selRect = null;
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const idx = (n.textContent ?? '').indexOf(needle);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + needle.length);
        selRect = range.getBoundingClientRect();
        break;
      }
    }
    return {
      focused: r.activeElement === q,
      insidePanel: ed.left >= panel.left - 1 && ed.right <= panel.right + 1 && ed.top >= panel.top - 1 && ed.bottom <= panel.bottom + 1,
      belowSelection: selRect ? ed.top >= selRect.bottom - 2 : false,
    };
  }, TOP_SNIPPET);
  await pageA.getByTestId('quote-question').fill('第一段 24 小时能调吗？');
  // 点浮层外部关闭仍保留已输入内容
  await pageA.getByTestId('ps-composer').click();
  await editor.waitFor({ state: 'hidden' });

  // 滚到底部，划选接近底部的文字，验证向上避让
  await pageA.evaluate(() => {
    const msgs = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
    msgs.scrollTop = msgs.scrollHeight;
  });
  await sleep(150);
  const botBtn = await selectTextInSource(pageA, BOT_SNIPPET);
  await botBtn.click();
  await editor.waitFor({ state: 'visible' });
  const botCheck = await pageA.evaluate((needle) => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    const panel = r.querySelector('[data-testid=ps-panel]').getBoundingClientRect();
    const ed = r.querySelector('[data-testid=quote-editor]').getBoundingClientRect();
    const src = r.querySelector('[data-quote-source]');
    const w = document.createTreeWalker(src, NodeFilter.SHOW_TEXT);
    let selRect = null;
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const idx = (n.textContent ?? '').indexOf(needle);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + needle.length);
        selRect = range.getBoundingClientRect();
        break;
      }
    }
    return {
      insidePanel: ed.left >= panel.left - 1 && ed.right <= panel.right + 1 && ed.top >= panel.top - 1 && ed.bottom <= panel.bottom + 1,
      aboveSelection: selRect ? ed.bottom <= selRect.top + 2 : false,
    };
  }, BOT_SNIPPET);
  await pageA.getByTestId('quote-question').fill('底部审计摘要存多久？');
  // 打开编辑浮层时收起面板再展开，验证编辑浮层不残留但内容仍在
  await pageA.getByTestId('btn-collapse').click();
  await pageA.getByTestId('ps-ball').waitFor({ state: 'visible' });
  await pageA.getByTestId('ps-ball').click();
  await pageA.getByTestId('ps-panel').waitFor({ state: 'visible' });
  const editorResidual = await editor.count();
  rec.record(
    'I03-quote-editor-top-and-bottom-avoidance',
    topCheck.focused && topCheck.insidePanel && topCheck.belowSelection && botCheck.insidePanel && botCheck.aboveSelection && editorResidual === 0,
    `top=${JSON.stringify(topCheck)} bot=${JSON.stringify(botCheck)} residual=${editorResidual}`,
  );

  // I04：底部引用标识、悬浮保持输入焦点、移入操作、Esc 仅关浮层、离开自动关、键盘聚焦可看
  const composer = pageA.getByTestId('ps-composer');
  const summary = pageA.getByTestId('composer-quotes').getByTestId('quote-summary');
  const popover = pageA.getByTestId('quote-popover');
  await composer.click();
  await composer.fill('总问题草稿');
  const summaryText = (await summary.textContent())?.trim();
  await summary.hover();
  await popover.waitFor({ state: 'visible' });
  const focusWhileHover = await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    return r.activeElement?.getAttribute('data-testid');
  });
  // 指针移进浮层后保持打开
  await popover.hover();
  await sleep(260);
  const stayedOpen = await popover.isVisible();
  // 在保持输入框焦点的状态下按 Escape → 只关浮层，不关面板且输入框焦点不丢
  await pageA.keyboard.press('Escape');
  await popover.waitFor({ state: 'hidden' });
  const afterHoverEsc = await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    return { panel: !!r.querySelector('[data-testid=ps-panel]'), active: r.activeElement?.getAttribute('data-testid') };
  });
  // 键盘聚焦打开 + Esc 关闭
  await summary.focus();
  await popover.waitFor({ state: 'visible' });
  await pageA.keyboard.press('Escape');
  await popover.waitFor({ state: 'hidden' });
  // 悬浮后移走指针自动关闭
  await summary.hover();
  await popover.waitFor({ state: 'visible' });
  await pageA.mouse.move(10, 10);
  await popover.waitFor({ state: 'hidden', timeout: 2000 });
  rec.record(
    'I04-composer-quote-popover-hover-focus-esc',
    summaryText === '2 处引用' &&
      focusWhileHover === 'ps-composer' &&
      stayedOpen &&
      afterHoverEsc.panel &&
      afterHoverEsc.active === 'ps-composer',
    `summary=${summaryText} hoverFocus=${focusWhileHover} stayedOpen=${stayedOpen} afterEsc=${JSON.stringify(afterHoverEsc)}`,
  );

  // I05：编辑带 sourceMid 引用回到原文附近；编辑无 sourceMid 的旧引用落在该条目附近
  await summary.hover();
  await popover.waitFor({ state: 'visible' });
  await popover.getByRole('button', { name: '编辑第 1 处引用的追问' }).click();
  await editor.waitFor({ state: 'visible' });
  await sleep(150); // 确认滚回原文后首帧异步 scroll 不会误关编辑框
  const editStillOpen = await editor.isVisible();
  await pageA.getByTestId('quote-question').fill('第一段修改后的追问？');
  await editor.getByRole('button', { name: '完成' }).click();
  await editor.waitFor({ state: 'hidden' });

  // 注入一条旧引用（无 sourceMid）并刷新页面加载草稿，验证在条目附近编辑
  await sleep(300);
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const dk = Object.keys(all).find((k) => k.startsWith('ps.d.') && all[k]?.quotes?.length);
    if (!dk) throw new Error('未找到引用草稿键');
    const draft = all[dk];
    draft.quotes.push({ id: 'legacy_q_1', text: '历史旧引用摘录（无来源定位标识）', question: '旧引用问题' });
    await chrome.storage.local.set({ [dk]: draft });
  });
  await pageA.reload();
  await openPanel(pageA);
  await summary.waitFor({ state: 'visible' });
  await summary.hover();
  await popover.waitFor({ state: 'visible' });
  const legacyRowRect = await popover.getByTestId('composer-quote-row').nth(2).boundingBox();
  await popover.getByRole('button', { name: '编辑第 3 处引用的追问' }).click();
  await editor.waitFor({ state: 'visible' });
  const legacyEdRect = await editor.boundingBox();
  const panelRect = await pageA.getByTestId('ps-panel').boundingBox();
  const legacyNearRow =
    legacyRowRect &&
    legacyEdRect &&
    panelRect &&
    legacyEdRect.x >= panelRect.x - 1 &&
    legacyEdRect.x + legacyEdRect.width <= panelRect.x + panelRect.width + 1 &&
    legacyEdRect.y >= panelRect.y - 1 &&
    legacyEdRect.y + legacyEdRect.height <= panelRect.y + panelRect.height + 1 &&
    Math.abs(legacyEdRect.y + legacyEdRect.height - legacyRowRect.y) < 260;
  await editor.getByRole('button', { name: '完成' }).click();
  await editor.waitFor({ state: 'hidden' });
  rec.record(
    'I05-quote-edit-origin-and-legacy-fallback',
    editStillOpen && !!legacyNearRow,
    `editStillOpen=${editStillOpen} legacyRowY=${Math.round(legacyRowRect?.y ?? -1)} legacyEdY=${Math.round(legacyEdRect?.y ?? -1)}`,
  );

  // I06：超长引用内部滚动 + 删除一条不丢焦点 + 删空最后一条回输入框（先移除旧引用，保留前两条给 I07）
  await summary.hover();
  await popover.waitFor({ state: 'visible' });
  await popover.getByRole('button', { name: '移除第 3 处引用' }).click();
  await sleep(120);
  const afterRemoveOne = await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    return {
      rows: r.querySelectorAll('[data-testid=quote-popover] [data-testid=composer-quote-row]').length,
      inPanel: !!r.activeElement,
    };
  });
  await pageA.keyboard.press('Escape');
  await popover.waitFor({ state: 'hidden' });

  // I07：已发送气泡单行引用摘要 + 悬浮查看快照 + 消息高度固定
  llmReplyText = '已收到两条引用和总问题。';
  await pageA.getByTestId('btn-send').click();
  await pageA.waitForFunction(
    () => !document.querySelector('#__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=stream-answer]'),
    undefined,
    { timeout: 10000 },
  );
  const sentQuotes = pageA.getByTestId('sent-quotes').last();
  const sentBubble = sentQuotes.locator('..');
  const beforeBubbleH = (await sentBubble.boundingBox()).height;
  const sentSummaryText = (await sentQuotes.getByTestId('quote-summary').textContent())?.trim() ?? '';
  const sentOverflow = await sentQuotes.getByTestId('quote-summary').locator('span').evaluate((el) => {
    const s = getComputedStyle(el);
    return [s.whiteSpace, s.textOverflow];
  });
  await sentQuotes.getByTestId('quote-summary').hover();
  await popover.waitFor({ state: 'visible' });
  const afterBubbleH = (await sentBubble.boundingBox()).height;
  const popoverHasAll =
    (await popover.getByText(TOP_SNIPPET).isVisible()) &&
    (await popover.getByText('第一段修改后的追问？').isVisible()) &&
    (await popover.getByText(BOT_SNIPPET).isVisible());
  await pageA.keyboard.press('Escape');
  await popover.waitFor({ state: 'hidden' });
  rec.record(
    'I07-sent-bubble-single-line-and-fixed-height',
    sentSummaryText.startsWith('引用 2 处 · ') &&
      sentOverflow[0] === 'nowrap' &&
      sentOverflow[1] === 'ellipsis' &&
      Math.abs(afterBubbleH - beforeBubbleH) <= 1 &&
      popoverHasAll,
    `summary=${sentSummaryText.slice(0, 32)} h=${beforeBubbleH}->${afterBubbleH}`,
  );

  // I08：仅填写逐段问题（底部留空）时，气泡正文直接展示这些问题（1 条 & 2 条）+ 刷新后历史快照保留
  // 选超长段落（同时测 I06 滚动）和中间段落
  await pageA.evaluate(() => {
    const msgs = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
    msgs.scrollTop = 0;
  });
  await sleep(100);
  await (await selectTextInSource(pageA, MID_SNIPPET)).click();
  await editor.waitFor({ state: 'visible' });
  await pageA.getByTestId('quote-question').fill('仅逐段单问：两次重试间隔多久？');
  await editor.getByRole('button', { name: '完成' }).click();
  await editor.waitFor({ state: 'hidden' });
  assert.equal(await composer.inputValue(), '');
  llmReplyText = '单问已收到。';
  await pageA.getByTestId('btn-send').click();
  await pageA.waitForFunction(
    () => !document.querySelector('#__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=stream-answer]'),
    undefined,
    { timeout: 10000 },
  );
  const singleQuoteBody = (await pageA.locator('.question-wrap .question .question-body').last().textContent())?.trim();

  // 再测 2 条逐段问题 + 长摘录滚动
  await pageA.evaluate(() => {
    const msgs = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
    msgs.scrollTop = 0;
  });
  await sleep(100);
  await (await selectTextInSource(pageA, TOP_SNIPPET)).click();
  await editor.waitFor({ state: 'visible' });
  await pageA.getByTestId('quote-question').fill('逐段问A');
  await editor.getByRole('button', { name: '完成' }).click();
  await editor.waitFor({ state: 'hidden' });
  await (await selectTextInSource(pageA, LONG_SNIPPET)).click();
  await editor.waitFor({ state: 'visible' });
  await pageA.getByTestId('quote-question').fill('逐段问B');
  await editor.getByRole('button', { name: '完成' }).click();
  await editor.waitFor({ state: 'hidden' });

  // 检查长摘录浮层内部滚动
  await summary.hover();
  await popover.waitFor({ state: 'visible' });
  const longScrollable = await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    const bqs = [...r.querySelectorAll('[data-testid=quote-popover] blockquote')];
    return bqs.some((el) => el.scrollHeight > el.clientHeight);
  });
  await pageA.keyboard.press('Escape');
  await popover.waitFor({ state: 'hidden' });

  // 发送 2 条逐段问题（底部留空）
  llmReplyText = '双问已收到。';
  await pageA.getByTestId('btn-send').click();
  await pageA.waitForFunction(
    () => !document.querySelector('#__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=stream-answer]'),
    undefined,
    { timeout: 10000 },
  );
  const multiQuoteBody = (await pageA.locator('.question-wrap .question .question-body').last().textContent())?.trim();

  // 刷新页面后历史详情仍展示发送当时的原文快照
  await pageA.reload();
  await openPanel(pageA);
  const lastSent = pageA.getByTestId('sent-quotes').last();
  await lastSent.getByTestId('quote-summary').hover();
  await popover.waitFor({ state: 'visible' });
  const snapshotAfterReload = await popover.getByText(TOP_SNIPPET).isVisible();
  await pageA.keyboard.press('Escape');
  await popover.waitFor({ state: 'hidden' });

  rec.record(
    'I08-sent-bubble-quote-questions-only',
    singleQuoteBody === '仅逐段单问：两次重试间隔多久？' &&
      multiQuoteBody === '1. 逐段问A\n2. 逐段问B' &&
      snapshotAfterReload,
    `single=${singleQuoteBody} multi=${JSON.stringify(multiQuoteBody)} reloadSnapshot=${snapshotAfterReload}`,
  );

  // I06 补测：删空最后一条焦点回输入框
  await pageA.evaluate(() => {
    const msgs = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
    msgs.scrollTop = 0;
  });
  await sleep(100);
  await (await selectTextInSource(pageA, TOP_SNIPPET)).click();
  await editor.waitFor({ state: 'visible' });
  await editor.getByRole('button', { name: '完成' }).click();
  await editor.waitFor({ state: 'hidden' });
  await summary.hover();
  await popover.waitFor({ state: 'visible' });
  await popover.getByTestId('btn-quote-remove').click();
  await sleep(120);
  const focusAfterRemoveLast = await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    return r.activeElement?.getAttribute('data-testid');
  });
  rec.record(
    'I06-quote-remove-focus-and-long-scroll',
    afterRemoveOne.rows === 2 && afterRemoveOne.inPanel && longScrollable && focusAfterRemoveLast === 'ps-composer',
    `afterOne=${JSON.stringify(afterRemoveOne)} longScrollable=${longScrollable} focusLast=${focusAfterRemoveLast}`,
  );

  // I12：360px 窄视口下引用浮层与编辑浮层不出面板边界
  await pageA.setViewportSize({ width: 360, height: 700 });
  await sleep(250);
  await pageA.evaluate(() => {
    const msgs = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
    msgs.scrollTop = 0;
  });
  await sleep(100);
  await (await selectTextInSource(pageA, TOP_SNIPPET)).click();
  await editor.waitFor({ state: 'visible' });
  const narrowEditor = await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    const p = r.querySelector('[data-testid=ps-panel]').getBoundingClientRect();
    const e = r.querySelector('[data-testid=quote-editor]').getBoundingClientRect();
    const panelEl = r.querySelector('[data-testid=ps-panel]');
    return {
      inside: e.left >= p.left - 1 && e.right <= p.right + 1 && e.top >= p.top - 1 && e.bottom <= p.bottom + 1,
      noXOverflow: panelEl.scrollWidth - panelEl.clientWidth <= 1,
    };
  });
  await editor.getByRole('button', { name: '完成' }).click();
  await editor.waitFor({ state: 'hidden' });
  await summary.hover();
  await popover.waitFor({ state: 'visible' });
  const narrowPopover = await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    const p = r.querySelector('[data-testid=ps-panel]').getBoundingClientRect();
    const pop = r.querySelector('[data-testid=quote-popover]').getBoundingClientRect();
    return pop.left >= p.left - 1 && pop.right <= p.right + 1 && pop.top >= p.top - 1 && pop.bottom <= p.bottom + 1;
  });
  await pageA.keyboard.press('Escape');
  await pageA.setViewportSize({ width: 1280, height: 900 });
  await sleep(200);
  rec.record(
    'I12-narrow-viewport-layout',
    narrowEditor.inside && narrowEditor.noXOverflow && narrowPopover,
    `editor=${JSON.stringify(narrowEditor)} popoverInside=${narrowPopover}`,
  );

  // ==================== I14 ~ I17：原位追问浮窗视觉层次 + 逐条录入汇总发送（0.4.4） ====================
  // 新会话重新种一段回答，保证引用草稿从空开始；三段摘录分别供 I14 / I16 / I17 划选（I17 需第三处独立的底部选段）
  await pageA.getByTestId('btn-new-chat').click();
  await sleep(400);
  llmReplyText = `${TOP_SNIPPET}\n\n${MID_SNIPPET}\n\n${BOT_SNIPPET}`;
  await pageA.getByTestId('ps-composer').fill('I14 请输出一段说明');
  await pageA.getByTestId('btn-send').click();
  await pageA.locator('[data-quote-source]').first().waitFor({ state: 'visible', timeout: 10000 });
  const waitStreamDone = (p) =>
    p.waitForFunction(
      () => !document.querySelector('#__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=stream-answer]'),
      undefined,
      { timeout: 15000 },
    );
  await waitStreamDone(pageA);
  const lastUserText = () => {
    const body = capturedBodies.at(-1);
    return Array.isArray(body?.messages) ? (body.messages.findLast((m) => m.role === 'user')?.content ?? '') : '';
  };
  const activeTestid = (p) =>
    p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.activeElement?.getAttribute('data-testid') ?? null);
  const styleInShadow = (p, selector, props) =>
    p.evaluate(
      ({ selector: sel, props: list }) => {
        const el = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector(sel);
        if (!el) return null;
        const cs = getComputedStyle(el);
        return Object.fromEntries(list.map((k) => [k, cs[k]]));
      },
      { selector, props },
    );
  const quoteInput = pageA.getByTestId('quote-question');
  const scrollToTop = async () => {
    await pageA.evaluate(() => {
      document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages').scrollTop = 0;
    });
    await sleep(120);
  };

  // I14：浮窗与白色主面板分层——强边界 + 轻分区底 + 弹出阴影；内输入框纯白（共享 .field 规格）；摘录左竖线
  await scrollToTop();
  await (await selectTextInSource(pageA, TOP_SNIPPET)).click();
  await editor.waitFor({ state: 'visible' });
  const edStyle = await styleInShadow(pageA, '.quote-editor', ['borderTopWidth', 'borderTopColor', 'backgroundColor', 'boxShadow']);
  const qStyle = await styleInShadow(pageA, '.quote-editor .quote-question', ['backgroundColor', 'borderTopColor', 'paddingTop', 'paddingLeft', 'borderRadius', 'fontSize']);
  const bqStyle = await styleInShadow(pageA, '.quote-editor blockquote', ['borderLeftWidth', 'borderLeftColor']);
  const panelBg = await styleInShadow(pageA, '[data-testid=ps-panel]', ['backgroundColor']);
  rec.record(
    'I14-quote-editor-visual-layers',
    !!edStyle &&
      !!qStyle &&
      !!bqStyle &&
      edStyle.borderTopWidth === '1px' &&
      edStyle.borderTopColor === 'rgb(196, 191, 180)' && // --ps-border-strong
      edStyle.backgroundColor === 'rgb(248, 247, 245)' && // --ps-surface-inset
      (edStyle.boxShadow ?? '').includes('rgba(48, 36, 26, 0.125)') && // --ps-shadow-pop 第一层
      edStyle.backgroundColor !== panelBg?.backgroundColor && // 与主面板底色可区分
      qStyle.backgroundColor === 'rgb(255, 255, 255)' && // 输入框纯白
      qStyle.borderTopColor === 'rgb(221, 213, 203)' && // --ps-border-warm（共享 .field 暖边界）
      qStyle.paddingTop === '10px' &&
      qStyle.paddingLeft === '11px' &&
      qStyle.borderRadius === '8px' &&
      qStyle.fontSize === '13px' &&
      bqStyle.borderLeftWidth === '2px' &&
      bqStyle.borderLeftColor === 'rgb(221, 213, 203)',
    `editor=${JSON.stringify(edStyle)} input=${JSON.stringify(qStyle)} quote=${JSON.stringify(bqStyle)} panelBg=${panelBg?.backgroundColor}`,
  );

  // I15：逐条录入——Shift+Enter 换行不保存、IME 组合态（isComposing / keyCode 229）Enter 不触发、Enter 确认本条：
  // 浮窗关闭、全程不发送、本处引用连同追问保存到底部（1 处引用）、焦点回底部输入框
  const reqBeforeKeys = capturedBodies.length;
  await quoteInput.fill('I15 第一行');
  await quoteInput.press('Shift+Enter');
  await quoteInput.pressSequentially('第二行');
  const taValue = await quoteInput.inputValue();
  await quoteInput.evaluate((q) => {
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true, composed: true }));
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true, composed: true }));
  });
  await sleep(250);
  const noSaveBeforeEnter = capturedBodies.length === reqBeforeKeys && (await editor.isVisible()) && (await activeTestid(pageA)) === 'quote-question';
  await quoteInput.press('Enter');
  await editor.waitFor({ state: 'hidden', timeout: 5000 });
  await sleep(300); // 留出意外请求的窗口，确认 Enter 保存全程不发送
  const i15Focus = await activeTestid(pageA);
  rec.record(
    'I15-quote-editor-enter-save-to-composer',
    taValue === 'I15 第一行\n第二行' &&
      noSaveBeforeEnter &&
      capturedBodies.length === reqBeforeKeys &&
      (await summary.count()) === 1 &&
      ((await summary.textContent()) ?? '').trim() === '1 处引用' &&
      i15Focus === 'ps-composer' &&
      (await composer.inputValue()) === '',
    `value=${JSON.stringify(taValue)} noSaveBeforeEnter=${noSaveBeforeEnter} reqDelta=${capturedBodies.length - reqBeforeKeys} summary=${await summary.count()} focus=${i15Focus}`,
  );

  // I16：空内容按 Enter 等同「完成」——浮窗关闭、本处引用保留（不带问题）、不发送、焦点回底部输入框
  await scrollToTop();
  await (await selectTextInSource(pageA, MID_SNIPPET)).click();
  await editor.waitFor({ state: 'visible' });
  const reqBeforeEmpty = capturedBodies.length;
  await quoteInput.press('Enter');
  await editor.waitFor({ state: 'hidden', timeout: 5000 });
  await sleep(300);
  const i16Focus = await activeTestid(pageA);
  rec.record(
    'I16-quote-editor-empty-enter-saves-quote',
    capturedBodies.length === reqBeforeEmpty &&
      ((await summary.textContent()) ?? '').trim() === '2 处引用' &&
      i16Focus === 'ps-composer',
    `reqDelta=${capturedBodies.length - reqBeforeEmpty} summary=${(await summary.textContent())?.trim()} focus=${i16Focus}`,
  );

  // I17：多处逐条录入后汇总一次发送——第三处录入按 Enter 保存为「3 处引用」，底部填总问题后 Enter 恰好发出一次请求：
  // 用户消息首行为底部文字，其后按序包含每处摘录与「针对该段的问题」（无追问的选段不带该行）；发送后草稿清空、焦点留在底部输入框
  await pageA.evaluate(() => {
    const msgs = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
    msgs.scrollTop = msgs.scrollHeight;
  });
  await sleep(150);
  await (await selectTextInSource(pageA, BOT_SNIPPET)).click();
  await editor.waitFor({ state: 'visible' });
  await quoteInput.fill('I17 第三处追问');
  await quoteInput.press('Enter');
  await editor.waitFor({ state: 'hidden', timeout: 5000 });
  const i17Summary3 = ((await summary.textContent()) ?? '').trim();
  llmReplyText = '汇总回答已生成。';
  await composer.fill('  I17 总问题  ');
  const reqBeforeSend = capturedBodies.length;
  await composer.press('Enter');
  // 发送是异步链（落盘 → 建流 → 后台请求）：先等请求体真的到达 mock，再等流结束，避免 waitStreamDone 在流未开始时抢跑
  const reqDeadline = Date.now() + 10000;
  while (capturedBodies.length <= reqBeforeSend && Date.now() < reqDeadline) await sleep(100);
  await waitStreamDone(pageA);
  const i17User = lastUserText();
  const i17Focus = await activeTestid(pageA);
  const pos = (needle) => i17User.indexOf(needle);
  rec.record(
    'I17-quote-entries-aggregate-single-send',
    i17Summary3 === '3 处引用' &&
      capturedBodies.length === reqBeforeSend + 1 &&
      i17User.startsWith('I17 总问题') &&
      pos('【选段 1】') >= 0 && pos('【选段 1】') < pos('【选段 2】') && pos('【选段 2】') < pos('【选段 3】') &&
      pos(TOP_SNIPPET.slice(2)) >= 0 && pos(TOP_SNIPPET.slice(2)) < pos(MID_SNIPPET.slice(2)) && pos(MID_SNIPPET.slice(2)) < pos(BOT_SNIPPET.slice(2)) &&
      i17User.includes('针对该段的问题：I15 第一行\n第二行') &&
      i17User.includes('针对该段的问题：I17 第三处追问') &&
      i17User.split('针对该段的问题：').length === 3 && // 仅两处带追问；中间空追问的选段不生成问题行
      pos('针对该段的问题：I15 第一行\n第二行') < pos('针对该段的问题：I17 第三处追问') &&
      (await summary.count()) === 0 &&
      (await composer.inputValue()) === '' &&
      i17Focus === 'ps-composer',
    `summary3=${i17Summary3} reqDelta=${capturedBodies.length - reqBeforeSend} head=${i17User.slice(0, 30)} qCount=${i17User.split('针对该段的问题：').length - 1} summaryLeft=${await summary.count()} composer=${JSON.stringify(await composer.inputValue())} focus=${i17Focus}`,
  );

  // ==================== I09 ~ I11：网页外失焦收起 ====================
  const pageB = await ctx.newPage();
  await pageB.goto(`${webBase}/b`);
  await pageB.waitForSelector('[data-testid=ps-ball]', { timeout: 10000 });

  const panelOpen = (p) =>
    p.evaluate(() => !!document.querySelector('#__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=ps-panel]'));
  const hasDraftText = (marker) =>
    ctrl.evaluate(async (m) => {
      const all = await chrome.storage.local.get(null);
      return Object.entries(all).some(([k, v]) => k.startsWith('ps.d.') && v?.composer === m);
    }, marker);

  // I09：空白处、iframe、面板内部不误关
  await openPanel(pageA);
  await pageA.getByTestId('ps-composer').fill('草稿-I09-空白');
  await pageA.locator('#blank').click();
  await sleep(200);
  const blankOk = !(await panelOpen(pageA)) && (await hasDraftText('草稿-I09-空白'));

  await openPanel(pageA);
  await pageA.getByTestId('ps-composer').fill('草稿-I09-iframe');
  await pageA.frameLocator('#page-iframe').locator('#iframe-btn').click();
  await sleep(250);
  const iframeOk = !(await panelOpen(pageA)) && (await hasDraftText('草稿-I09-iframe'));

  await openPanel(pageA);
  await pageA.getByTestId('btn-menu').click();
  await sleep(150);
  const internalOk = await panelOpen(pageA);
  await pageA.getByTestId('btn-menu').click();
  rec.record('I09-blur-collapse-blank-and-iframe', blankOk && iframeOk && internalOk, `blank=${blankOk} iframe=${iframeOk} internal=${internalOk}`);

  // I10（0.4.3 规则）：原生标签切换 + 原生窗口切换均「不收起」——切走后草稿照常落盘，切回后面板仍展开、输入内容仍在
  const tabs = await ctrl.evaluate(() => chrome.tabs.query({}));
  const tabA = tabs.find((t) => t.url?.includes(`${webBase}/a`));
  const tabB = tabs.find((t) => t.url?.includes(`${webBase}/b`));
  assert.ok(tabA && tabB);

  await openPanel(pageA);
  await pageA.getByTestId('ps-composer').fill('草稿-I10-切标签');
  await ctrl.evaluate((id) => chrome.tabs.update(id, { active: true }), tabB.id);
  await sleep(500);
  const tabSwitchKept = await panelOpen(pageA);
  const tabDraftSaved = await hasDraftText('草稿-I10-切标签');
  await ctrl.evaluate((id) => chrome.tabs.update(id, { active: true }), tabA.id);
  await sleep(300);
  const tabBackKept = await panelOpen(pageA);
  const tabBackComposer = tabBackKept ? await pageA.getByTestId('ps-composer').inputValue() : '';
  const tabSwitchOk = tabSwitchKept && tabDraftSaved && tabBackKept && tabBackComposer === '草稿-I10-切标签';

  await pageA.getByTestId('ps-composer').fill('草稿-I10-切窗口');
  const win2 = await ctrl.evaluate(
    (url) => chrome.windows.create({ url, type: 'normal', focused: true, width: 700, height: 500 }),
    `${webBase}/win2`,
  );
  await sleep(500);
  const winSwitchKept = await panelOpen(pageA);
  const winDraftSaved = await hasDraftText('草稿-I10-切窗口');
  if (win2?.id) await ctrl.evaluate((id) => chrome.windows.remove(id), win2.id).catch(() => {});
  await ctrl.evaluate((id) => chrome.tabs.update(id, { active: true }), tabA.id);
  await sleep(300);
  const winBackKept = await panelOpen(pageA);
  const winSwitchOk = winSwitchKept && winDraftSaved && winBackKept;
  rec.record(
    'I10-tab-and-window-switch-keep-panel',
    tabSwitchOk && winSwitchOk,
    `tab: kept=${tabSwitchKept} draft=${tabDraftSaved} back=${tabBackKept} composer=${tabBackComposer} | win: kept=${winSwitchKept} draft=${winDraftSaved} back=${winBackKept}`,
  );

  // I11：打开扩展顶部 popup 收起 + 工具栏点击去抖 + 快捷键重开
  await ctrl.evaluate((id) => chrome.tabs.update(id, { active: true }), tabA.id);
  await openPanel(pageA);
  let popupOk = false;
  try {
    await ctrl.evaluate(async (id) => {
      await chrome.action.setPopup({ tabId: id, popup: 'popup.html' });
      await chrome.action.openPopup({ windowId: (await chrome.tabs.get(id)).windowId });
    }, tabA.id);
    await sleep(300);
    popupOk = !(await panelOpen(pageA));
    await ctrl.evaluate((id) => chrome.action.setPopup({ tabId: id, popup: '' }), tabA.id);
  } catch (e) {
    console.log('popup open note:', String(e));
  }

  await openPanel(pageA);
  await ctrl.evaluate(async (id) => {
    await chrome.tabs.sendMessage(id, { type: 'ui.collapse' });
    await new Promise((r) => setTimeout(r, 50));
    await chrome.tabs.sendMessage(id, { type: 'ui.toggle', source: 'action' });
  }, tabA.id);
  await sleep(200);
  const debounceOk = !(await panelOpen(pageA));

  await ctrl.evaluate((id) => chrome.tabs.sendMessage(id, { type: 'ui.toggle' }), tabA.id);
  await sleep(200);
  const shortcutOk = await panelOpen(pageA);
  rec.record('I11-blur-collapse-popup-and-action-debounce', popupOk && debounceOk && shortcutOk, `popup=${popupOk} debounce=${debounceOk} shortcut=${shortcutOk}`);

  // I13：QA 回归防线（QA-042-01 同标签页刷新保持展开 + QA-042-02 字幕预览重拉未登录提示 + QA-042-03/04 自定义快捷键与 IME 保护）
  await openPanel(pageA);
  await sleep(150);
  await pageA.reload({ waitUntil: 'domcontentloaded' });
  await sleep(500);
  const reloadKeptExpanded = await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__')?.shadowRoot;
    const raw = sessionStorage.getItem('__pagesquire_ui__');
    const mirror = raw ? JSON.parse(raw) : null;
    return { panel: !!r?.querySelector('[data-testid=ps-panel]'), v: mirror?.v };
  });

  // QA-042-03：自定义 stopOrCollapse = Alt+X 在 QuoteEditor 打开时只关编辑框不关面板 + keyCode=229 IME Esc 放行
  await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...cur, panelShortcuts: { stopOrCollapse: 'Alt+X' } } });
  });
  await sleep(250);
  await pageA.evaluate(() => {
    const msgs = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('.messages');
    msgs.scrollTop = 0;
  });
  await sleep(100);
  await (await selectTextInSource(pageA, TOP_SNIPPET)).click();
  await editor.waitFor({ state: 'visible' });
  // 模拟 Windows IME keyCode=229 兼容态 Escape（通过原生 KeyboardEventInit 传 keyCode 以穿透 Isolated World）
  await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    const q = r.querySelector('[data-testid=quote-question]');
    const ev = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true, composed: true });
    q.dispatchEvent(ev);
  });
  await sleep(100);
  const afterIme = { ed: await editor.isVisible(), panel: await panelOpen(pageA) };
  const imeKeptEditor = afterIme.ed && afterIme.panel;
  // 按自定义快捷键 Alt+X → 仅关闭 QuoteEditor，主面板保持展开
  await pageA.keyboard.press('Alt+x');
  await editor.waitFor({ state: 'hidden', timeout: 3000 });
  const altXKeptPanel = await panelOpen(pageA);
  // 还原默认快捷键
  await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    delete cur.panelShortcuts;
    await chrome.storage.local.set({ 'ps.settings': cur });
  });

  // QA-042-04：消息原位编辑框 IME Esc 保护
  if (!(await panelOpen(pageA))) await openPanel(pageA);
  await pageA.getByTestId('btn-edit-user-0').click();
  const editInput = pageA.getByTestId('msg-edit-input');
  await editInput.waitFor({ state: 'visible' });
  await pageA.evaluate(() => {
    const r = document.querySelector('#__pagesquire_host__').shadowRoot;
    const ta = r.querySelector('[data-testid=msg-edit-input]');
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, composed: true, isComposing: true });
    ta.dispatchEvent(ev);
  });
  await sleep(100);
  const msgEditImeKept = await editInput.isVisible();
  await pageA.getByTestId('msg-edit-cancel').click();

  // QA-042-02：字幕预览层截断重拉失败透出失败原因与「请在当前浏览器登录 B 站后重试」
  biliSubtitleDelayMs = 0;
  await ctrl.evaluate(async () => {
    const sid = 's_qa042_subpreview';
    const now = Date.now();
    await chrome.storage.local.set({
      [`ps.s.${sid}`]: {
        id: sid,
        title: '字幕预览登录提示测试',
        createdAt: now,
        updatedAt: now,
        subtitleSource: {
          bvid: 'BV1042TEST01',
          title: '0.4.2 字幕测试视频',
          url: 'https://www.bilibili.com/video/BV1042TEST01',
          lang: '中文',
          lines: 120,
          text: '[00:01] 截断测试行',
          truncated: true,
        },
        messages: [
          { role: 'user', content: '看字幕', ts: now - 1000 },
          { role: 'assistant', mid: 'm_sp_1', content: '好的', ts: now },
        ],
      },
      'ps.sessions': [sid],
      'ps.activeSessionId': sid,
    });
  });
  await pageA.reload({ waitUntil: 'domcontentloaded' });
  await openPanel(pageA);
  await pageA.getByTestId('btn-source-trigger').click();
  await pageA.getByTestId('btn-open-subtitle').click();
  const warnEl = pageA.getByTestId('subtitle-partial-warn');
  await warnEl.waitFor({ state: 'visible', timeout: 8000 });
  const warnText = (await warnEl.textContent()) ?? '';
  const subPreviewLoginOk = warnText.includes('未取到字幕') && warnText.includes('请在当前浏览器登录 B 站后重试');

  rec.record(
    'I13-reload-preserves-panel-and-subpreview-login-and-ime',
    reloadKeptExpanded.panel && reloadKeptExpanded.v === 1 && imeKeptEditor && altXKeptPanel && msgEditImeKept && subPreviewLoginOk,
    `reload=${JSON.stringify(reloadKeptExpanded)} imeEd=${imeKeptEditor} altXPanel=${altXKeptPanel} msgEditIme=${msgEditImeKept} subWarn=${warnText.slice(0, 60)}`,
  );

  await pageA.close();
  await pageB.close();
  await ctrl.close();
} finally {
  await ctx.close().catch(() => {});
  await new Promise((r) => webServer.close(r));
  await new Promise((r) => llmServer.close(r));
  fs.rmSync(profile, { recursive: true, force: true });
}

process.exit(rec.finish() ? 0 : 1);
