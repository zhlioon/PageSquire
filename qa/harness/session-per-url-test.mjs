// 会话绑定粒度=标签页×URL（镜像 sids）专项套件 B1-B13。
//  实现语义（被测提交：ui-layout.ts sids/pageKey/bindSidToPage/migrateLegacySid + App.tsx
//  switchSessionForPage 800ms 轮询）：
//   - 同 URL 刷新续原会话；站内/跨站换 URL（真实导航或 SPA pushState 轮询检测）→ 新空白会话；
//     后退回看过的 URL → 恢复该页原会话；sessionPerTab=false 换页跟全局；hash 变化不算换页；
//     旧格式镜像（单 sid）挂载迁移；空白会话懒建；生成中换页旧会话标记 stopped 且请求中止。
//  - 全程 mock LLM（离线确定性）：普通提问即时回执；含 SLOW 慢速流式 40 段（约 12s），客户端中止计数。
//  - 测试页由 ctx.route 在 127.0.0.1 造：59731 同源（/p1.html /p2.html /p4.html /spa.html）、
//    59732 跨源（/p3.html）；autoExpand=true 让面板自动展开。
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, readSessionsMap, writeSessionRecord, clearSessionStorage, clearTaskStorage } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('session-per-url');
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
      lastUser = String((JSON.parse(body).messages ?? []).filter((m) => m.role === 'user').pop()?.content ?? '');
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
      if (i <= SLOW_TOTAL) chunk(`慢流${mark}第${i}段。`);
      else {
        done = true;
        clearInterval(timer);
        finish();
        slowStats.completed++;
      }
    }, 300);
    timer.unref?.();
    // 只认响应端的关闭：客户端中止（页面/SW 断开）时计 aborted
    res.on('close', () => {
      if (!res.writableEnded && !done) {
        done = true;
        clearInterval(timer);
        slowStats.aborted++;
      }
    });
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- 测试页：同源 59731 多 path + 跨源 59732 ----------
const BASE = 'http://127.0.0.1:59731';
const URL_Q = 'http://127.0.0.1:59732/p3.html';
const pageHtml = (title, tag) => `<!doctype html><html><head><title>${title}</title></head>
<body><article><h1>${title}</h1><p>${tag} PageSquire 会话按 URL 绑定专项测试页正文。</p></article></body></html>`;
await ctx.route(`${BASE}/p1.html`, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml('QA-U1-起始页', 'QA-U1') }));
await ctx.route(`${BASE}/p2.html`, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml('QA-U2-同源新页', 'QA-U2') }));
await ctx.route(`${BASE}/p4.html`, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml('QA-U4-懒建页', 'QA-U4') }));
await ctx.route(`${BASE}/spa.html`, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml('QA-SPA-路由页', 'QA-SPA') }));
await ctx.route(URL_Q, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml('QA-U3-跨源页', 'QA-U3') }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ctrl; // options.html 控制页（storage 读写）
const MIRROR_KEY = '__pagesquire_ui__';
const count = (p, id) => p.getByTestId(id).count().catch(() => 0);
const userBubble = (p, marker) => p.locator('.question-wrap .question', { hasText: marker }).count().catch(() => 0);
const aiBubble = (p, marker) => p.locator('article.answer .answer-content', { hasText: marker }).count().catch(() => 0);
const msgTotal = (p) => p.getByTestId('ps-messages').locator('.question-wrap, article.answer').count().catch(() => 0);
const chipsCount = (p) => p.getByTestId('continue-chips').count().catch(() => 0);
const sessCount = () => ctrl.evaluate(async () => ((await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? []).length);
const sessByMarker = async (marker) => {
  const map = await readSessionsMap(ctrl);
  return Object.values(map).find((s) => (s.messages ?? []).some((m) => (m?.content ?? '').includes(marker))) ?? null;
};
/** 镜像 sids 原样读回 */
const pageSids = (p) =>
  p.evaluate((key) => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? 'null')?.sids ?? null;
    } catch {
      return null;
    }
  }, MIRROR_KEY);
const mirrorRaw = (p) => p.evaluate((key) => sessionStorage.getItem(key), MIRROR_KEY);

async function waitPanel(p, timeout = 8000) {
  await p.getByTestId('ps-panel').waitFor({ timeout });
  await p.waitForTimeout(700); // 挂载异步读回稳定
}
/** 新标签页打开测试页：autoExpand=true → 面板自动展开 */
async function openTab(url) {
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(url, { waitUntil: 'load' });
  await waitPanel(p);
  return p;
}
async function sendAndWait(p, text, timeout = 15000) {
  await p.locator('[data-testid=ps-composer]').fill(text);
  await p.getByTestId('btn-send').click();
  const mark = text.match(/MRK-[A-Z0-9-]+/)?.[0] ?? '回执';
  for (let i = 0; i < timeout / 250; i++) {
    if ((await p.locator('article.answer .answer-content', { hasText: mark }).count().catch(() => 0)) >= 1) return true;
    await sleep(250);
  }
  return false;
}
async function waitUntil(fn, timeout = 6000, step = 200) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      v = null;
    }
    if (v) return v;
    if (Date.now() - t0 > timeout) return null;
    await sleep(step);
  }
}

try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---------- 前置归一化：清会话/任务；autoExpand=true；LLM→mock；sessionPerTab=true ----------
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
    // 0.4.x（156d903）设置页新增首次配置向导：ps.wizardDone 未置位且留有向导草稿时，打开设置页
    // 落在向导页、常规设置页不渲染（B13 断言的分区开关找不到）。模拟已走过向导的既有用户，
    // 并清掉首次打开页面时自动暂存的草稿
    await chrome.storage.local.remove('ps.wizardDraft');
    await chrome.storage.local.set({ 'ps.wizardDone': true });
  }, mockPort);

  // ================= B1. 同 URL F5 → 续原会话 =================
  const p = await openTab(`${BASE}/p1.html`);
  const ok1 = await sendAndWait(p, 'B1 首条 MRK-B1');
  const sB1 = await sessByMarker('MRK-B1');
  await p.reload({ waitUntil: 'load' });
  await waitPanel(p);
  const b1keep = (await userBubble(p, 'MRK-B1')) === 1 && (await aiBubble(p, 'MRK-B1')) === 1;
  const b1sids = await pageSids(p);
  rec.record('B1-f5-keeps-session', ok1 && b1keep && b1sids?.length === 1 && b1sids[0]?.sid === sB1?.id && b1sids[0]?.u === `${BASE}/p1.html`,
    `sent=${ok1} F5后 userB1=${await userBubble(p, 'MRK-B1')} aiB1=${await aiBubble(p, 'MRK-B1')} sids=${JSON.stringify(b1sids)}`);
  await shot(p, 'session-per-url-01-B1-f5.png');

  // ================= B2. 同 origin 不同 path 跳转 → 新空白会话 =================
  await p.goto(`${BASE}/p2.html`, { waitUntil: 'load' });
  await waitPanel(p);
  const b2blank = (await msgTotal(p)) === 0;
  const b2chips = await chipsCount(p);
  const b2old = (await userBubble(p, 'MRK-B1')) === 0;
  const b2n = await sessCount();
  rec.record('B2-new-path-blank-session', b2blank && b2chips === 1 && b2old,
    `msgs=${await msgTotal(p)} chips=${b2chips} 仍显示B1消息=${!b2old} sessions=${b2n}（换 path 未新建记录，空白懒建）`);
  await shot(p, 'session-per-url-02-B2-blank.png');

  // ================= B3. 后退回原 path → 恢复原会话 =================
  await p.goBack({ waitUntil: 'load' });
  await waitPanel(p);
  const b3back = (await userBubble(p, 'MRK-B1')) === 1 && (await aiBubble(p, 'MRK-B1')) === 1;
  const b3sids = await pageSids(p);
  rec.record('B3-back-restores-session', b3back && b3sids?.length === 1 && b3sids[0]?.u === `${BASE}/p1.html`,
    `回退后 userB1=${await userBubble(p, 'MRK-B1')} aiB1=${await aiBubble(p, 'MRK-B1')} sids=${JSON.stringify(b3sids)}`);
  await shot(p, 'session-per-url-03-B3-restored.png');

  // ================= B4. 跨 origin 跳转 → 空白；返回 → 恢复 =================
  await p.goto(URL_Q, { waitUntil: 'load' });
  await waitPanel(p);
  const b4blank = (await msgTotal(p)) === 0 && (await userBubble(p, 'MRK-B1')) === 0;
  const b4chips = await chipsCount(p);
  await p.goBack({ waitUntil: 'load' });
  await waitPanel(p);
  const b4back = (await userBubble(p, 'MRK-B1')) === 1 && (await aiBubble(p, 'MRK-B1')) === 1;
  rec.record('B4-crossorigin-blank-then-restore', b4blank && b4chips === 1 && b4back,
    `跨源 msgs=${b4blank ? 0 : await msgTotal(p)} chips=${b4chips} 返回后 userB1=${await userBubble(p, 'MRK-B1')} aiB1=${await aiBubble(p, 'MRK-B1')}`);
  await shot(p, 'session-per-url-04-B4-crossorigin.png');
  await p.close();

  // ================= B5. SPA 跳转（pushState）→ 约 0.8~2s 内切空白会话 =================
  const ps = await openTab(`${BASE}/spa.html`);
  const ok5 = await sendAndWait(ps, 'B5 SPA 首条 MRK-SPA1');
  const before5 = await msgTotal(ps);
  const t0 = Date.now();
  await ps.evaluate(() => history.pushState(null, '', '/spa2'));
  const switched = await waitUntil(async () => (await msgTotal(ps)) === 0 && (await count(ps, 'stream-answer')) === 0, 5000, 100);
  const elapsed = Date.now() - t0;
  const b5sids = await pageSids(ps);
  rec.record('B5-spa-pushstate-switches-blank', ok5 && !!switched && elapsed <= 3000,
    `sent=${ok5} 切换前msgs=${before5} pushState→空白耗时=${elapsed}ms（800ms 轮询检测） sids=${JSON.stringify(b5sids)}（/spa2 空白无绑定，/spa.html 绑定保留）`);
  await shot(ps, 'session-per-url-05-B5-spa.png');

  // ================= B6. 生成中 SPA 跳转 → 旧会话 stopped、请求中止、新页空白 =================
  await ps.locator('[data-testid=ps-composer]').fill('B6 生成中 MRK-SLOW6 SLOW');
  await ps.getByTestId('btn-send').click();
  await ps.getByTestId('stream-answer').waitFor({ timeout: 8000 });
  await ps.locator('[data-testid=stream-answer] .answer-content', { hasText: '第4段' }).waitFor({ timeout: 8000 });
  const aborted0 = slowStats.aborted;
  await ps.evaluate(() => history.pushState(null, '', '/spa3'));
  const b6switched = await waitUntil(async () => (await msgTotal(ps)) === 0 && (await count(ps, 'stream-answer')) === 0, 6000, 100);
  const sSlow6 = await sessByMarker('MRK-SLOW6');
  const last6 = sSlow6?.messages?.at(-1);
  const b6partial = /第\d+段/.test(last6?.content ?? '') && !/第40段/.test(last6?.content ?? '');
  const b6sids = await pageSids(ps);
  rec.record('B6-midstream-spa-switch',
    !!b6switched && sSlow6?.messages?.length === 2 && last6?.role === 'assistant' && last6?.incomplete === 'stopped' && b6partial && slowStats.aborted === aborted0 + 1,
    `切换=${!!b6switched} 旧会话msgs=${sSlow6?.messages?.length} 末条role=${last6?.role} incomplete=${last6?.incomplete} 保留部分=${b6partial} 模型请求中止 ${aborted0}→${slowStats.aborted} sids=${JSON.stringify(b6sids)}`);
  await shot(ps, 'session-per-url-06-B6-midstream.png');
  await ps.close();

  // ================= B8. sessionPerTab=false → 站内跳转后跟全局（旧语义回归） =================
  await ctrl.evaluate(async (id) => {
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: false }, 'ps.activeSessionId': id });
  }, sB1?.id ?? '');
  const p8 = await openTab(`${BASE}/p2.html`); // perTab 关：新页跟全局 active（S_B1）
  const b8shows = (await userBubble(p8, 'MRK-B1')) === 1 && (await aiBubble(p8, 'MRK-B1')) === 1;
  const b8chips = await chipsCount(p8);
  rec.record('B8-perTab-off-follows-global', b8shows && b8chips === 0,
    `站内新页显示全局active会话消息=${b8shows} chips=${b8chips} msgs=${await msgTotal(p8)}`);
  await shot(p8, 'session-per-url-07-B8-global.png');
  await p8.close();
  await ctrl.evaluate(async () => {
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
  });

  // ================= B9. 旧格式镜像（单 sid）挂载迁移：旧 sid 归当前页名下 =================
  const now9 = Date.now();
  await writeSessionRecord(ctrl, {
    id: 'spu-legacy', title: 'B9-旧格式会话', createdAt: now9 - 7200e3, updatedAt: now9 - 60e3,
    messages: [
      { role: 'user', content: 'B9 旧格式提问 MRK-LEGACY', ts: now9 - 7100e3 },
      { role: 'assistant', content: 'B9 旧格式回复 MRK-LEGACY', ts: now9 - 7000e3, mid: 'm_legacy' },
    ],
  });
  const p9 = await ctx.newPage();
  // 导航前手写旧格式镜像（仅 /p1.html 生效，避免污染后续 goto）
  await p9.addInitScript((key) => {
    if (location.pathname === '/p1.html') {
      sessionStorage.setItem(key, JSON.stringify({ v: 1, sid: 'spu-legacy' }));
    }
  }, MIRROR_KEY);
  await p9.bringToFront();
  await p9.goto(`${BASE}/p1.html`, { waitUntil: 'load' });
  await waitPanel(p9);
  const b9shows = (await userBubble(p9, 'MRK-LEGACY')) === 1 && (await aiBubble(p9, 'MRK-LEGACY')) === 1;
  const b9raw = await mirrorRaw(p9);
  let b9parsed = null;
  try {
    b9parsed = JSON.parse(b9raw ?? 'null');
  } catch { /* ignore */ }
  const b9migrated = b9parsed?.sid === undefined && b9parsed?.sids?.length === 1 && b9parsed.sids[0]?.u === `${BASE}/p1.html` && b9parsed.sids[0]?.sid === 'spu-legacy';
  // 再换 path → 空白（旧 sid 不再跟到新页）
  await p9.goto(`${BASE}/p2.html`, { waitUntil: 'load' });
  await waitPanel(p9);
  const b9blank = (await msgTotal(p9)) === 0 && (await userBubble(p9, 'MRK-LEGACY')) === 0;
  rec.record('B9-legacy-sid-migrates-to-page', b9shows && b9migrated && b9blank,
    `刷新后显示LEGACY=${b9shows} 迁移=${b9migrated}（sid键已清，归/p1.html名下：${JSON.stringify(b9parsed?.sids)}） 换path后空白=${b9blank}`);
  await shot(p9, 'session-per-url-08-B9-migrated.png');

  // ================= B10. 换页后不发送直接再换页 → 会话记录数不增加（懒建） =================
  const n10a = await sessCount();
  await p9.goto(`${BASE}/p4.html`, { waitUntil: 'load' });
  await waitPanel(p9);
  await sleep(1200); // 轮询/挂载全落定
  await p9.goto(`${BASE}/p2.html`, { waitUntil: 'load' });
  await waitPanel(p9);
  await sleep(1200);
  const n10b = await sessCount();
  rec.record('B10-lazy-no-create-on-navigate', n10b === n10a, `连续换页不发消息 sessions ${n10a}→${n10b}（空白会话懒建，不发送不落记录）`);

  // ================= B11. pushState 只改 hash → 不切会话 =================
  await p9.goto(`${BASE}/p1.html`, { waitUntil: 'load' });
  await waitPanel(p9);
  const b11bound = (await userBubble(p9, 'MRK-LEGACY')) === 1; // p1 绑定=LEGACY（B9 迁移）
  await p9.evaluate(() => history.pushState(null, '', '#sec1'));
  await sleep(2200); // 跨过至少两个 800ms 轮询周期
  const b11keep = (await userBubble(p9, 'MRK-LEGACY')) === 1 && (await msgTotal(p9)) === 2;
  await p9.evaluate(() => history.pushState(null, '', '#sec2'));
  await sleep(1500);
  const b11keep2 = (await userBubble(p9, 'MRK-LEGACY')) === 1;
  rec.record('B11-hash-change-no-switch', b11bound && b11keep && b11keep2,
    `#sec1后 userLEGACY=${await userBubble(p9, 'MRK-LEGACY')} msgs=${await msgTotal(p9)} #sec2后 userLEGACY=${await userBubble(p9, 'MRK-LEGACY')}（hash 不算换页）`);
  await shot(p9, 'session-per-url-09-B11-hash.png');
  await p9.close();

  // ================= B12. 空白页「继续最近会话」chips 可用且接续后消息正确（回归） =================
  const p12 = await openTab(`${BASE}/p2.html`);
  const cBlank = (await msgTotal(p12)) === 0 && (await chipsCount(p12)) === 1;
  const chip0Text = await p12.getByTestId('continue-chip-0').textContent().catch(() => '');
  await p12.getByTestId('continue-chip-0').click();
  const toastSeen = await waitUntil(async () => {
    const t = await p12.getByTestId('ps-toast').textContent().catch(() => '');
    return t.includes('已接续会话') ? t : null;
  }, 5000);
  await sleep(400); // 切换绑定落定
  const msgsBefore = await msgTotal(p12);
  const sids12a = await pageSids(p12); // 本页 (/p2.html) 应已绑定被接续会话
  const n12a = await sessCount();
  const ok12 = await sendAndWait(p12, 'B12 接续后追问 MRK-B12');
  const n12b = await sessCount();
  const msgsAfter = await msgTotal(p12);
  const b12msgs = (await userBubble(p12, 'MRK-B12')) === 1 && (await aiBubble(p12, 'MRK-B12')) === 1;
  const s12After = await sessByMarker('MRK-B12');
  rec.record('B12-continue-chips-regression',
    cBlank && !!toastSeen && msgsBefore > 0 && ok12 && b12msgs && n12b === n12a && msgsAfter === msgsBefore + 2,
    `blank=${cBlank} chip0="${chip0Text.slice(0, 40)}" toast=${!!toastSeen} 接续后msgs=${msgsBefore}(已带消息) 追加发送=${ok12} sessions ${n12a}→${n12b} msgs=${msgsBefore}→${msgsAfter}(+2) 本页绑定=${JSON.stringify(sids12a)} 落入会话=${s12After?.id}`);
  await shot(p12, 'session-per-url-10-B12-chips.png');
  await p12.close();

  // ================= B13. 设置页开关文案「换页面后使用新会话」 =================
  // 0.4.x（156d903/11af7d6）设置页改为分类导航 + 首次配置向导：开关位于「对话与通知」分区，
  // 需点导航切换（default=model 分区，其余分区为 hidden section 不在可视区）
  const opt = await openExtPage(ctx, extId, 'options.html');
  await opt.getByTestId('settings-nav-conversation').waitFor({ timeout: 8000 });
  await opt.getByTestId('settings-nav-conversation').click();
  await opt.waitForTimeout(400);
  const optHasLabel = await opt.getByText('换页面后使用新会话', { exact: false }).count().catch(() => 0);
  const optToggle = await opt.getByTestId('session-per-tab').count().catch(() => 0);
  const optChecked = await opt.getByTestId('session-per-tab').isChecked().catch(() => null);
  const optVisible = await opt.getByTestId('session-per-tab').isVisible().catch(() => false);
  rec.record('B13-options-label-text', optHasLabel >= 1 && optToggle === 1 && optChecked === true && optVisible,
    `文案命中=${optHasLabel} toggle=${optToggle} checked=${optChecked} visible=${optVisible}`);
  await shot(opt, 'session-per-url-11-B13-options.png');
  await opt.close();

  // ---------- 收尾：恢复 LLM 设置与存储（不污染后续套件） ----------
  await ctrl.evaluate(async (o) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...cur, ...o, autoExpand: false, sessionPerTab: true } });
  }, orig);
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  await ctrl.close();
} catch (e) {
  rec.record('harness-error', false, String(e?.stack ?? e).split('\n').slice(0, 3).join(' | ').slice(0, 400));
} finally {
  await ctx.close().catch(() => {});
  mock.closeAllConnections?.();
  await new Promise((r) => {
    mock.close(r);
    setTimeout(r, 2000).unref?.();
  });
}
process.exit(rec.finish() ? 0 : 1);
