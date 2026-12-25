// 页面记录（R2）＋长文分流（R4）＋按章读取（R6）＋参考资料层（R8）浏览器级套件。
// 真实 Edge + 扩展构建（PS_DIST）；本地随机端口 mock 模型（SSE）与测试页。
// 覆盖：整页提问写 ps.pages 记录（正文不落消息）、同文本零改写、参考资料行长文标签、
//       选中文字条目分列、请求带简介不带深处正文、章节工具端到端读回原文标记、空态文案。
import http from 'node:http';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('page-store-browser');
const ctx = await L.launchEdge();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (fn, timeoutMs = 12000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return true;
    await sleep(200);
  }
  return false;
};

// ---------- 测试页：>200k 正文、两章（>150 字/章）、JSON-LD 导语、深处标记 ----------
const SECTION_FILL = '这是一段完整的事实陈述句子，用来填充章节正文并保证章节判定通过最少字符数校验。';
function sectionBody(i, chars) {
  let s = `第${i}章正文开头的陈述句。`;
  while (s.length < chars) s += SECTION_FILL;
  return s;
}
const LONG_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>长文验收页</title>
<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', headline: '长文验收页', description: '这是编辑撰写的文章摘要，足够长并且不出现在正文文本之中即可通过判定。' })}</script>
</head><body><article>
<h1>长文验收页</h1>
<h2>章甲 方法</h2>
<p>章甲开头即含 CH1-MARKER 供按章读取核对。${sectionBody(1, 100000)} WRONG-NEAR 同名选段。</p>
<h2>章乙 结论</h2>
<p>${sectionBody(2, 50000)} DEEP-DEEP-MARK 不得整页进请求。</p>
<p>${sectionBody(2, 10000)} RIGHT-BEFORE <span id="focus">同名选段</span> RIGHT-AFTER ${sectionBody(2, 40000)}</p>
</article></body></html>`;

const NOHEAD_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>无章节长文页</title></head><body><article>
<h1>无章节长文页</h1>
<p>${sectionBody(9, 26000)} NOHEAD-TAIL-MARK。</p>
</article></body></html>`;

const BLANK_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>空白控制页</title></head><body></body></html>`;

// ---------- mock 模型：捕获请求体；MRK-CHAPTER 问句走工具调用读第 1 章 ----------
let captured = [];
let chatStage = 0;
const mock = http.createServer((req, res) => {
  if (req.method === 'POST') {
    let bodyStr = '';
    req.on('data', (c) => (bodyStr += c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(bodyStr || '{}'); } catch { /* ignore */ }
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');
      const lastContent = String(lastUser?.content ?? '');
      const hasToolResult = (body.messages ?? []).some((m) => m.role === 'tool');
      captured.push({ body, tool: (body.tools ?? []).map((t) => t.function?.name) });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (lastContent.includes('MRK-CHAPTER') && !hasToolResult) {
        // 第一段：调用 read_chat_reference(source=1, chapter=1)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_ch1', type: 'function', function: { name: 'read_chat_reference', arguments: JSON.stringify({ source: 1, chapter: 1 }) } }] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else if (hasToolResult) {
        // 第二段：若工具回执带回了章甲标记，把它写进最终回答
        const toolMsg = (body.messages ?? []).find((m) => m.role === 'tool');
        const got = String(toolMsg?.content ?? '').includes('CH1-MARKER') ? 'CH1-MARKER' : '未读到标记';
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `按章读取结果：${got}` } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `回答：已了解页面内容。${lastContent.slice(0, 12)}` } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  const url = (req.url ?? '/').split('?')[0];
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(url === '/blank.html' ? BLANK_PAGE : url === '/nohead.html' ? NOHEAD_PAGE : LONG_PAGE);
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;
const BASE = `http://127.0.0.1:${port}`;

try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async ({ p }) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.') || k.startsWith('ps.pages.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
    const pid = 'qa-page-store-mock';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA页面记录mock', provider: '自定义', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${p}`, apiKey: 'k', model: 'm' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      'ps.settings': { ...s, autoExpand: false, sessionPerTab: false, llmBaseUrl: `http://127.0.0.1:${p}`, llmApiKey: 'k', llmModel: 'm' },
      'ps.ui': { ...ui, floatingVisible: false },
    });
  }, { p: port });

  const page = await ctx.newPage();
  await page.bringToFront();
  await page.goto(`${BASE}/long.html`, { waitUntil: 'load' });
  await page.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });

  const openPanel = async () => {
    const panel = page.getByTestId('ps-panel');
    if (!(await panel.isVisible().catch(() => false))) {
      await page.getByTestId('ps-ball').click();
      await panel.waitFor({ state: 'visible', timeout: 8000 });
    }
  };
  const ask = async (q) => {
    await openPanel();
    const composer = page.getByTestId('ps-composer');
    await composer.click();
    await composer.fill(q);
    await page.getByTestId('btn-send').click();
  };
  const readAll = () => ctrl.evaluate(async () => chrome.storage.local.get(null));
  const sessionsIn = (store) =>
    Object.entries(store)
      .filter(([k]) => k.startsWith('ps.s.'))
      .map(([, v]) => v)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  const latestAssistant = async () => {
    const st = await readAll();
    const s = sessionsIn(st)[0];
    return s ? [...s.messages].reverse().find((m) => m.role === 'assistant')?.content ?? '' : '';
  };
  const waitReply = async (prevContent = '', timeoutMs = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const st = await readAll();
      const s = sessionsIn(st)[0];
      const ai = s ? [...s.messages].reverse().find((m) => m.role === 'assistant' && !m.error) : null;
      const done = !(await page.getByTestId('stream-answer').isVisible().catch(() => false));
      if (ai && (ai.content ?? '').length > 0 && ai.content !== prevContent && done) return ai;
      await sleep(250);
    }
    return null;
  };
  const openSources = async () => {
    await openPanel();
    if ((await page.getByTestId('ps-sources-drawer').count()) === 1) return;
    await page.getByTestId('btn-plus').click();
    await page.getByTestId('btn-sources').click();
    await page.getByTestId('ps-sources-drawer').waitFor({ timeout: 5000 });
    await sleep(300);
  };
  const closeSources = async () => {
    if ((await page.getByTestId('ps-sources-drawer').count()) === 1) {
      await page.getByTestId('ps-sources-drawer').locator('button').first().click();
      await sleep(300);
    }
  };

  // ---------- 用例 1：整页提问 → 记录写入、消息正文置空、请求带简介不带深处正文 ----------
  const prev1 = await latestAssistant();
  await ask('第一问 MRK1');
  await waitReply(prev1);
  const st1 = await readAll();
  const s1 = sessionsIn(st1)[0];
  const msg1 = s1 ? [...s1.messages].reverse().find((m) => m.role === 'user') : null;
  const pagesKey1 = `ps.pages.${s1.id}`;
  const record1 = Object.values(st1[pagesKey1] ?? {})[0];
  rec.record('record-written-message-body-empty',
    !!msg1 && msg1.stamp?.mode === 'page' && (msg1.stamp?.text ?? '') === ''
      && (msg1.stamp?.chars ?? 0) > 200000 && msg1.stamp?.truncated === true
      && !!record1 && record1.text.length > 200000 && record1.truncated === true,
    JSON.stringify({ stampText: msg1?.stamp?.text, chars: msg1?.stamp?.chars, recLen: record1?.text?.length }));

  rec.record('record-outline-and-lead',
    !!record1 && (record1.outline?.length ?? 0) >= 2 && !!record1.lead && record1.leadSource === 'jsonld' && record1.leadInBody === false,
    JSON.stringify({ chapters: record1?.outline?.length, lead: record1?.lead?.slice(0, 12), source: record1?.leadSource }));

  const req1 = captured.find((c) => (c.body.messages ?? []).some((m) => m.role === 'user' && String(m.content).includes('MRK1')));
  const sys1 = String(req1?.body.messages.find((m) => m.role === 'system')?.content ?? '');
  rec.record('request-carries-brief-not-deep-body',
    sys1.includes('【当前页面简介｜长文验收页】') && sys1.includes('共 2 章') && sys1.includes('页面导语（网站结构化描述）')
      && sys1.includes('chapter= 按章读取') && !sys1.includes('DEEP-DEEP-MARK'),
    JSON.stringify({ hasBrief: sys1.includes('【当前页面简介'), deep: sys1.includes('DEEP-DEEP-MARK'), sysLen: sys1.length }));

  // ---------- 用例 2：章节工具端到端（MRK-CHAPTER → read_chat_reference chapter=1 → 回执带回章甲标记） ----------
  const prev2 = await latestAssistant();
  await ask('请读这一页的第一章并告诉我章甲的标记 MRK-CHAPTER');
  const reply2 = await waitReply(prev2, 45000);
  rec.record('chapter-tool-end-to-end',
    !!reply2 && /CH1-MARKER/.test(reply2.content ?? ''),
    JSON.stringify({ answer: (reply2?.content ?? '').slice(0, 40) }));

  // ---------- 用例 3：同文本追问零改写（capturedAt 不变） ----------
  const beforeAt = record1.capturedAt;
  const prev3 = await latestAssistant();
  await ask('第二问 MRK2');
  await waitReply(prev3);
  const record2 = Object.values((await readAll())[pagesKey1] ?? {})[0];
  rec.record('same-text-reuses-record-in-browser',
    !!record2 && record2.capturedAt === beforeAt && record2.text.length > 200000,
    JSON.stringify({ beforeAt, afterAt: record2?.capturedAt }));

  // ---------- 用例 4：参考资料层标签（长文行/已截断/每轮带简介/简介进入上下文） ----------
  await openSources();
  const drawerText = await page.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
  rec.record('drawer-long-row-labels',
    drawerText.includes('页面正文 · 长文') && drawerText.includes('每轮带简介') && drawerText.includes('已截断')
      && drawerText.includes('简介进入上下文') && !drawerText.includes('自动概要'),
    JSON.stringify({ hasLong: drawerText.includes('页面正文 · 长文'), brief: drawerText.includes('每轮带简介'), included: drawerText.includes('简介进入上下文'), summary: drawerText.includes('自动概要暂无'), drawerHead: drawerText.slice(0, 300) }));

  // ---------- 用例 4b：无章节长文 → 行标自动概要暂无 ----------
  await closeSources();
  await page.goto(`${BASE}/nohead.html`, { waitUntil: 'load' });
  await sleep(500);
  const prevNohead = await latestAssistant();
  await ask('无章节页提问 MRKNOHEAD');
  await waitReply(prevNohead);
  await openSources();
  const drawerNohead = await page.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
  // 无章节长文必有概要状态行；具体状态与后台生成竞速（生成中/已有/暂无均算有标注）
  rec.record('drawer-nohead-summary-state',
    drawerNohead.includes('每轮带简介') && /自动概要(生成中|已有|暂无)/.test(drawerNohead),
    JSON.stringify({ brief: drawerNohead.includes('每轮带简介'), state: (drawerNohead.match(/自动概要(生成中|已有|暂无)/) ?? [])[0] }));
  await closeSources();
  await page.goto(`${BASE}/long.html`, { waitUntil: 'load' });
  await sleep(500);

  // ---------- 用例 5：框选提问 → 选中文字条目分列、页面正文条目仍在 ----------
  // 选中第二个同名短语并转移至主面板，检验定位不依赖全文首次匹配。
  if (await page.getByTestId('ps-panel').isVisible().catch(() => false)) {
    await page.getByTestId('btn-collapse').click();
    await page.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
    await sleep(300);
  }
  await page.locator('#focus').scrollIntoViewIfNeeded();
  await page.locator('#focus').evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el.firstChild);
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });
  await page.getByTestId('btn-page-quote').click();
  await page.getByTestId('quick-ask').waitFor({ state: 'visible', timeout: 5000 });
  await page.getByTestId('ps-ball').click();
  await page.getByTestId('quote-question').waitFor({ state: 'visible', timeout: 5000 });
  await page.getByTestId('quote-question').press('Enter');
  const prev4 = await latestAssistant();
  await ask('针对选区提问 MRKSEL');
  await waitReply(prev4);
  await sleep(400);
  await openSources();
  const drawerText5 = await page.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
  rec.record('drawer-selection-entry-separated',
    drawerText5.includes('选中文字') && drawerText5.includes('选中 ') && drawerText5.includes('页面正文 · 长文'),
    JSON.stringify({ hasSel: drawerText5.includes('选中文字'), hasPage: drawerText5.includes('页面正文 · 长文') }));
  // 资料抽屉固定在视口，截取当前窗口即可，避免渲染整篇 20 万字测试页。
  await page.screenshot({ path: path.join(L.SHOTS, 'page-store-drawer.png') });

  // 选段远离正文开头，验证长文简介、选中位置的前后文及本轮重点同时到达。
  const reqSel = captured.filter((c) => (c.body.messages ?? []).some((m) => m.role === 'user' && String(m.content).includes('MRKSEL')));
  const sysSel = String(reqSel.at(-1)?.body.messages.find((m) => m.role === 'system')?.content ?? '');
  const messages = reqSel.at(-1)?.body.messages ?? [];
  const content = JSON.stringify(messages);
  const selected = messages.filter(m => m.role === 'user').at(-1)?.content ?? '';
  rec.record('selection-request-brief-and-local-context',
    sysSel.includes('【当前页面简介｜长文验收页】') && sysSel.includes('页面导语（网站结构化描述）')
      && /页面 \d+｜长文验收页/.test(sysSel) && !sysSel.includes('【当前页面正文')
      && selected.includes('【用户在页面选中的文字】') && selected.includes('同名选段')
      && content.includes('RIGHT-BEFORE') && content.includes('RIGHT-AFTER')
      && !content.includes('WRONG-NEAR') && !content.includes('DEEP-DEEP-MARK'),
    JSON.stringify({ brief: sysSel.includes('【当前页面简介'), before: content.includes('RIGHT-BEFORE'),
      after: content.includes('RIGHT-AFTER'), wrong: content.includes('WRONG-NEAR') }));

  // ---------- 用例 5b（B6）：后台把概要写进存储 → 打开着的抽屉实时刷新（事件驱动，不轮询） ----------
  {
    const stNow = await readAll();
    const sidNow = sessionsIn(stNow)[0]?.id;
    const longKey = Object.keys(stNow[`ps.pages.${sidNow}`] ?? {}).find((k) => k.includes('long.html'));
    await ctrl.evaluate(async ({ sid, key }) => {
      const k = `ps.pages.${sid}`;
      const map = (await chrome.storage.local.get(k))[k] ?? {};
      const r = map[key];
      if (!r) return;
      r.summaryState = 'ready';
      r.summary = { text: '这是已经生成的自动概要内容。', at: Date.now() };
      await chrome.storage.local.set({ [k]: map });
    }, { sid: sidNow, key: longKey });
    // 抽屉仍处于打开状态：直接断言其文字随存储变更自动更新
    const liveOk = await waitUntil(async () => {
      const t = await page.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
      return t.includes('自动概要已有');
    }, 5000);
    rec.record('B6-summary-state-live-refresh', liveOk, JSON.stringify({ liveOk }));
    await closeSources();
  }

  // ---------- 用例 5c（B5）：同文本追问不覆盖概要状态 ----------
  {
    const prevB5 = await latestAssistant();
    await ask('第三问 MRK3');
    await waitReply(prevB5);
    await sleep(400);
    await openSources();
    const drawerB5 = await page.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
    rec.record('B5-summary-state-kept-after-same-text-ask',
      drawerB5.includes('自动概要已有'),
      JSON.stringify({ kept: drawerB5.includes('自动概要已有') }));
    await closeSources();
  }
  await closeSources();

  // ---------- 用例 6：空白页新会话 → 空态文案含长文说明 ----------
  await page.goto(`${BASE}/blank.html`, { waitUntil: 'load' });
  await sleep(600);
  await openPanel();
  // 新对话（会话按页面绑定已关，走「新对话」入口）
  const plus = page.getByTestId('btn-new-chat');
  if ((await plus.count()) === 1) {
    await plus.click();
    await sleep(400);
  }
  await openSources();
  const emptyText = await page.getByTestId('sources-empty').evaluate((el) => el.textContent ?? '');
  rec.record('empty-state-mentions-brief-policy',
    emptyText.includes('长文只带简介') && emptyText.includes('同一页面只保留最新一份正文'),
    JSON.stringify({ head: emptyText.slice(0, 30) }));
} catch (e) {
  rec.record('suite-error', false, String(e).slice(0, 200));
}

process.exit(rec.finish() ? 0 : 1);
