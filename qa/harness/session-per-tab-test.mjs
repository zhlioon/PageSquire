// 会话绑定标签页（sessionPerTab，默认开）专项套件 T1-T8（被测提交 c601c12）。
//  - 全程 mock LLM（离线确定性）；测试页用 ctx.route 造 127.0.0.1 不同端口 = 不同 origin
//    （P1=59711 同源起始页 / P2=59712 跨源页），autoExpand=true 让新标签页面板自动展开。
//  - 用例：
//    T1 默认开（老存储无键=合并默认勾选）+ 懒建 + 跨 origin 标签页隔离
//    T2 空白首屏 continue-chips 一键接续 + toast「已接续会话」
//    T3 同标签页 F5 续原会话
//    T4 同标签页跨 origin 整页往返（去=空白+chips，回=原会话恢复）
//    T5 空白态「＋新对话」守卫（只聚焦输入框，不建会话）
//    T7 删除本页绑定会话 → 本页回空白（不被全局 active 重指带去别的会话）
//    T8 跨标签页隔离（A 新建/发送写全局 active 不牵连 B 当前显示）
//    T6（末位回归，因需全局关闭开关）sessionPerTab=false 回退现状：新页跟全局 active；空白态无 chips
//    T9/T10（46c75dd 空白态不收养任务卡专项，T6 之后执行并重新打开开关）：
//    T9a 播种四形态任务（遗留孤儿/null出生盖章/带sessionId排队/出生登记+锚点）→ 新 origin
//        空白标签页零卡片；任务 Tab 四任务全列出+角标不受收养门槛影响
//    T9b 空白页挂着时 ③ queued→failed 实时翻转仍不入对话流
//    T9c 正向防过度修复：出生会话明确的卡（③实时收养入流 + ④持久化出生重播）在出生
//        会话的对话流照常渲染、锚点位置不变；孤儿/null 出生仍不混入；③被合法盖章出生=SEED
//    T10 空白态挂载+实时翻转后出生登记不再被盖章成 null（①缺省未写null/②原null不变/③未写null）
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, readSessionsMap, writeSessionRecord, clearSessionStorage, clearTaskStorage, writeTaskRecord, readTasksMap } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('session-per-tab');
const ctx = await launchEdge();

// ---------- mock LLM（OpenAI 兼容 SSE）：回执回显用户问题里的 MRK-xxx 标记 ----------
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let lastUser = '';
    try {
      const parsed = JSON.parse(body);
      const usr = (parsed?.messages ?? []).filter((m) => m.role === 'user').pop();
      lastUser = usr?.content ?? '';
    } catch { /* ignore */ }
    const mark = (lastUser.match(/MRK-[A-Z0-9-]+/) ?? ['MRK-GENERIC'])[0];
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `回执${mark}：内容已收悉。` } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- 测试页：127.0.0.1 不同端口 = 不同 origin（sessionStorage 按 tab+origin 隔离） ----------
const PORT_A = 59711;
const PORT_B = 59712;
const PORT_C = 59713;
const URL_A = `http://127.0.0.1:${PORT_A}/p1.html`;
const URL_B = `http://127.0.0.1:${PORT_B}/p2.html`;
const URL_C = `http://127.0.0.1:${PORT_C}/p3.html`;
const pageHtml = (title, tag) => `<!doctype html><html><head><title>${title}</title></head>
<body><article><h1>${title}</h1><p>${tag} PageSquire 会话绑定标签页专项测试页正文。</p></article></body></html>`;
await ctx.route(URL_A, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml('QA-P1-起始页', 'QA-P1') }));
await ctx.route(URL_B, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml('QA-P2-跨源页', 'QA-P2') }));
await ctx.route(URL_C, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml('QA-P3-T9空白页', 'QA-P3') }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ctrl; // options.html 控制页（storage 读写）
const sessCount = () => ctrl.evaluate(async () => ((await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? []).length);
const sessByMarker = async (marker) => {
  const map = await readSessionsMap(ctrl);
  return Object.values(map).find((s) => (s.messages ?? []).some((m) => (m?.content ?? '').includes(marker))) ?? null;
};
const activeId = () => ctrl.evaluate(async () => (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '');

/** 新标签页打开测试页：autoExpand=true → 面板自动展开（无球可点） */
async function openTab(url) {
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(url, { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await p.waitForTimeout(500); // 挂载异步读回稳定
  return p;
}
/** 发送一条消息并等 mock 回执渲染完成（marker 同时用于回执与落盘断言） */
async function sendAndWait(p, text, timeout = 15000) {
  await p.locator('[data-testid=ps-composer]').fill(text);
  await p.getByTestId('btn-send').click();
  for (let i = 0; i < timeout / 250; i++) {
    if ((await p.locator('article.answer .answer-content', { hasText: text.match(/MRK-[A-Z0-9-]+/)?.[0] ?? '回执' }).count().catch(() => 0)) >= 1) return true;
    await sleep(250);
  }
  return false;
}
const msgTotal = (p) => p.getByTestId('ps-messages').locator('.question-wrap, article.answer').count();
const userBubble = (p, marker) => p.locator('.question-wrap .question', { hasText: marker }).count();
const aiBubble = (p, marker) => p.locator('article.answer .answer-content', { hasText: marker }).count();
const chipsCount = (p) => p.getByTestId('continue-chips').count();

try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---------- 前置归一化：清会话；autoExpand=true；LLM 指向 mock；ps.settings 删除 sessionPerTab
  //（老存储无此键 = 合并默认 true，T1 默认开断言的前置） ----------
  const orig = await ctrl.evaluate(async (p) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    return { llmBaseUrl: cur.llmBaseUrl, llmApiKey: cur.llmApiKey, llmModel: cur.llmModel };
  }, mockPort);
  await clearSessionStorage(ctrl);
  await ctrl.evaluate(async (p) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const s = { ...(cur['ps.settings'] ?? {}) };
    delete s.sessionPerTab; // 模拟老存储：无此键
    const pid = 'qa-suite-mock';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA套件mock', provider: '自定义', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${p}`, apiKey: 'mock-key', model: 'mock-model' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      'ps.settings': { ...s, autoExpand: true, llmBaseUrl: `http://127.0.0.1:${p}`, llmApiKey: 'mock-key', llmModel: 'mock-model' },
      'ps.ui': { floatingVisible: false },
    });
  }, mockPort);
  await ctrl.reload({ waitUntil: 'domcontentloaded' }); // options 页重挂载，getSettings 合并默认
  await ctrl.waitForTimeout(800);

  // ================= T1. 默认开 + 懒建 + 跨 origin 标签页隔离 =================
  {
    const defOn = await ctrl.getByTestId('session-per-tab').isChecked().catch(() => null);
    rec.record('T1a-default-on-legacy-storage', defOn === true, `session-per-tab checked=${defOn}（老存储无键→合并默认 true）`);

    const pA = await openTab(URL_A);
    const blankA = (await msgTotal(pA)) === 0;
    const noChipsEmptyStore = (await chipsCount(pA)) === 0; // 无会话 → 无 chips
    rec.record('T1b-first-tab-blank-no-session', blankA && noChipsEmptyStore,
      `msgs=${await msgTotal(pA)} chips=${await chipsCount(pA)}`);

    const sent1 = await sendAndWait(pA, 'T1 标签页A首条 MRK-A1');
    const nAfterA = await sessCount();
    const sA = await sessByMarker('MRK-A1');
    rec.record('T1c-lazy-create-on-first-send', sent1 && nAfterA === 1 && (sA?.messages?.length ?? 0) === 2,
      `sent=${sent1} sessions=${nAfterA} msgsOfA=${sA?.messages?.length}`);

    const pB = await openTab(URL_B); // 跨 origin 新标签页
    const blankB = (await msgTotal(pB)) === 0;
    const chipsB = await chipsCount(pB);
    const chipsText = chipsB ? await pB.getByTestId('continue-chips').textContent() : '';
    const chip0 = chipsB ? await pB.getByTestId('continue-chip-0').count() : 0;
    const chip1 = chipsB ? await pB.getByTestId('continue-chip-1').count() : 0;
    const more = chipsB ? await pB.getByTestId('continue-more').count() : 0;
    rec.record('T1d-new-tab-blank-with-chips',
      blankB && chipsB === 1 && chip0 === 1 && chip1 === 0 && more === 1 && chipsText.includes('QA-P1-起始页') && chipsText.includes('继续最近会话'),
      `msgs=${await msgTotal(pB)} chips=${chipsB} chip0=${chip0} chip1=${chip1} more=${more} text=${chipsText.slice(0, 80)}`);
    await shot(pB, 'session-per-tab-01-T1-blank-chips.png');

    const nBeforeSend = await sessCount(); // 发送前：懒建 → 仍 1 个会话
    rec.record('T1e-no-session-before-send', nBeforeSend === 1, `sessions=${nBeforeSend}`);

    const sent2 = await sendAndWait(pB, 'T1 标签页B首条 MRK-B1');
    const nAfterB = await sessCount();
    const sA2 = await sessByMarker('MRK-A1');
    rec.record('T1f-second-tab-own-session', sent2 && nAfterB === 2 && (sA2?.messages?.length ?? 0) === 2,
      `sent=${sent2} sessions=${nAfterB} msgsOfA=${sA2?.messages?.length}（A 会话未被 B 牵连）`);
    const aStillOwn = (await userBubble(pA, 'MRK-A1')) === 1 && (await userBubble(pA, 'MRK-B1')) === 0;
    rec.record('T1g-tabA-panel-unaffected', aStillOwn, `A面板 userA1=${await userBubble(pA, 'MRK-A1')} userB1=${await userBubble(pA, 'MRK-B1')}`);

    // ================= T3. 同标签页 F5 续原会话（复用 T1 的标签页 B） =================
    await pB.reload({ waitUntil: 'load' });
    await pB.waitForTimeout(1500);
    await pB.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    const t3Keep = (await userBubble(pB, 'MRK-B1')) === 1 && (await aiBubble(pB, 'MRK-B1')) === 1;
    const t3NotA = (await userBubble(pB, 'MRK-A1')) === 0;
    rec.record('T3-f5-keeps-session', t3Keep && t3NotA,
      `reload后 userB1=${await userBubble(pB, 'MRK-B1')} aiB1=${await aiBubble(pB, 'MRK-B1')} userA1=${await userBubble(pB, 'MRK-A1')} msgs=${await msgTotal(pB)}`);
    await shot(pB, 'session-per-tab-02-T3-f5.png');

    // ================= T2. chips 一键接续（新标签页 C，同 origin 新 tab 亦为空白） =================
    const pC = await openTab(URL_A);
    const cBlank = (await msgTotal(pC)) === 0 && (await chipsCount(pC)) === 1;
    const chip0Text = await pC.getByTestId('continue-chip-0').textContent().catch(() => '');
    const chip0IsB = chip0Text.includes('QA-P2-跨源页'); // S_B 最近更新 → chip-0
    rec.record('T2a-chip0-is-most-recent', cBlank && chip0IsB, `blank=${cBlank} chip0=${chip0Text.slice(0, 50)}`);

    await pC.getByTestId('continue-chip-0').click();
    await pC.waitForTimeout(400);
    let toastSeen = false;
    for (let i = 0; i < 10; i++) {
      const t = await pC.getByTestId('ps-toast').textContent().catch(() => '');
      if (t.includes('已接续会话')) { toastSeen = true; break; }
      await sleep(200);
    }
    const shownB = (await userBubble(pC, 'MRK-B1')) === 1;
    rec.record('T2b-chip-click-continues', shownB && toastSeen,
      `显示S_B消息=${shownB} toast已接续会话=${toastSeen} msgs=${await msgTotal(pC)}`);
    await shot(pC, 'session-per-tab-03-T2-continued.png');

    const nBeforeC = await sessCount();
    const sBBefore = await sessByMarker('MRK-B1');
    const sentC = await sendAndWait(pC, 'T2 接续后追问 MRK-C1');
    const nAfterC = await sessCount();
    const sBAfter = await sessByMarker('MRK-B1');
    rec.record('T2c-send-appends-not-creates', sentC && nAfterC === nBeforeC && (sBAfter?.messages?.length ?? 0) === (sBBefore?.messages?.length ?? 0) + 2,
      `sent=${sentC} sessions ${nBeforeC}→${nAfterC} S_B消息 ${(sBBefore?.messages?.length ?? 0)}→${(sBAfter?.messages?.length ?? 0)}`);

    // ================= T4. 同标签页跨 origin 整页往返（复用标签页 A，绑定 S_A） =================
    await pA.goto(URL_B, { waitUntil: 'load' });
    await pA.waitForTimeout(1500);
    await pA.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    const t4Blank = (await msgTotal(pA)) === 0 && (await chipsCount(pA)) === 1;
    const t4NoA = (await userBubble(pA, 'MRK-A1')) === 0;
    rec.record('T4a-crossorigin-blank-chips', t4Blank && t4NoA,
      `msgs=${await msgTotal(pA)} chips=${await chipsCount(pA)} 仍显示A消息=${(await userBubble(pA, 'MRK-A1')) > 0}`);
    await pA.goBack({ waitUntil: 'load' });
    await pA.waitForTimeout(1500);
    await pA.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    const t4Back = (await userBubble(pA, 'MRK-A1')) === 1 && (await aiBubble(pA, 'MRK-A1')) === 1;
    rec.record('T4b-back-restores-session', t4Back, `回原origin后 userA1=${await userBubble(pA, 'MRK-A1')} msgs=${await msgTotal(pA)}`);
    await shot(pA, 'session-per-tab-04-T4-restored.png');

    // ================= T5. 空白态「＋新对话」守卫 =================
    const pD = await openTab(URL_A); // 新 tab → 空白
    const nBeforePlus = await sessCount();
    await pD.getByTestId('btn-new-chat').click();
    await pD.waitForTimeout(700);
    const nAfterPlus = await sessCount();
    const focused = await pD.evaluate(() => {
      const h = document.getElementById('__pagesquire_host__');
      const a = h?.shadowRoot?.activeElement;
      return !!(a && a.dataset?.testid === 'ps-composer');
    });
    const stillBlank = (await msgTotal(pD)) === 0 && (await chipsCount(pD)) === 1;
    rec.record('T5-plus-guard-blank', nAfterPlus === nBeforePlus && focused && stillBlank,
      `sessions ${nBeforePlus}→${nAfterPlus} 输入框聚焦=${focused} 仍空白=${stillBlank}`);

    await pA.close();
    await pB.close();
    await pC.close();
    await pD.close();
  }

  // ================= T7. 删除本页绑定会话 → 本页回空白（不被全局重指带走） =================
  {
    await clearSessionStorage(ctrl);
    const now = Date.now();
    await writeSessionRecord(ctrl, {
      id: 'spt-t7-s1', title: 'T7-S1-绑定会话', createdAt: now - 7200e3, updatedAt: now - 30e3,
      messages: [
        { role: 'user', content: 'T7 绑定会话提问 MRK-T7S1', ts: now - 7200e3 },
        { role: 'assistant', content: 'T7 绑定会话回复 MRK-T7S1', ts: now - 7100e3, mid: 'm_t7s1' },
      ],
    });
    await writeSessionRecord(ctrl, {
      id: 'spt-t7-s2', title: 'T7-S2-另一会话', createdAt: now - 7000e3, updatedAt: now - 60e3,
      messages: [
        { role: 'user', content: 'T7 另一会话提问 MRK-T7S2', ts: now - 7000e3 },
        { role: 'assistant', content: 'T7 另一会话回复 MRK-T7S2', ts: now - 6900e3, mid: 'm_t7s2' },
      ],
    });
    await ctrl.evaluate(async () => {
      await chrome.storage.local.set({ 'ps.activeSessionId': 'spt-t7-s1' }); // 全局 active=S1：删除时会重指到 S2
    });

    const pE = await openTab(URL_A); // 空白 + chips（S1 最近 → chip-0）
    await pE.getByTestId('continue-chip-0').click(); // 绑定 S1（chips 切换写本页 sid）
    await pE.waitForTimeout(400);
    const bound = (await userBubble(pE, 'MRK-T7S1')) === 1;
    rec.record('T7a-tab-bound-to-s1', bound, `chip点击后显示S1消息=${bound}`);

    await pE.getByTestId('btn-history').click();
    await pE.getByTestId('ps-history-layer').waitFor({ timeout: 3000 });
    const row = pE.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]', { hasText: 'T7-S1-绑定会话' });
    await row.locator('.history-del').click(); // A3：删除 → 应用内确认弹层（ask-confirm-*）
    await pE.getByTestId('ask-confirm-overlay').waitFor({ timeout: 3000 });
    await pE.getByTestId('ask-confirm-ok').click();
    await pE.waitForTimeout(500);
    await pE.keyboard.press('Escape'); // 关历史层回主界面
    await pE.waitForTimeout(500);
    const t7Blank = (await msgTotal(pE)) === 0 && (await chipsCount(pE)) === 1;
    const t7NotS2 = (await userBubble(pE, 'MRK-T7S2')) === 0;
    const store7 = await ctrl.evaluate(async () => {
      const idx = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? [];
      const s1 = (await chrome.storage.local.get('ps.s.spt-t7-s1'))['ps.s.spt-t7-s1'];
      const active = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'];
      return { idxLen: idx.length, s1Gone: !s1, active };
    });
    rec.record('T7b-delete-bound-back-to-blank',
      t7Blank && t7NotS2 && store7.idxLen === 1 && store7.s1Gone,
      `本页空白=${t7Blank} 仍显示S2消息=${!t7NotS2} idx=${store7.idxLen} s1删除=${store7.s1Gone} 全局active=${store7.active}（已重指S2但本页未跟随）`);
    await shot(pE, 'session-per-tab-05-T7-deleted-blank.png');
    await pE.close();
  }

  // ================= T8. 跨标签页隔离：A 的新建/发送不牵连 B 当前显示 =================
  {
    await clearSessionStorage(ctrl);
    const pA8 = await openTab(URL_A);
    const okA = await sendAndWait(pA8, 'T8 标签页A第1条 MRK-T8A1');
    const pB8 = await openTab(URL_B);
    const okB = await sendAndWait(pB8, 'T8 标签页B第1条 MRK-T8B1');
    const n8 = await sessCount();
    const sB8 = await sessByMarker('MRK-T8B1');
    rec.record('T8a-two-tabs-two-sessions', okA && okB && n8 === 2 && (sB8?.messages?.length ?? 0) === 2,
      `sentA=${okA} sentB=${okB} sessions=${n8} S_B消息=${sB8?.messages?.length}`);

    // A 再发一条（不动全局 active 的路径）+ ＋新对话（写全局 active=S_A2）——两条都压在 B 的显示上
    const okA2 = await sendAndWait(pA8, 'T8 标签页A第2条 MRK-T8A2');
    await pA8.getByTestId('btn-new-chat').click();
    await pA8.waitForTimeout(800);
    const n8b = await sessCount();
    const act8 = await activeId();
    const sB8b = await sessByMarker('MRK-T8B1');
    const bShown = (await userBubble(pB8, 'MRK-T8B1')) === 1;
    const bNoA = (await userBubble(pB8, 'MRK-T8A1')) === 0 && (await userBubble(pB8, 'MRK-T8A2')) === 0;
    const bMsgs = await msgTotal(pB8);
    rec.record('T8b-B-unaffected-by-A',
      okA2 && n8b === 3 && !!act8 && act8 !== sB8b?.id && bShown && bNoA && bMsgs === 2,
      `A2发送=${okA2} sessions=${n8b} 全局active=${act8?.slice(0, 12)}（≠S_B=${sB8b?.id?.slice(0, 12)}） B显示T8B1=${bShown} B混入A消息=${!bNoA} B msgs=${bMsgs}`);
    await shot(pB8, 'session-per-tab-06-T8-B-isolated.png');
    await pA8.close();
    await pB8.close();
  }

  // ================= T6.（末位执行）关闭开关回退现状 =================
  {
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: false } }); // 模拟设置页保存关闭
    });
    await ctrl.waitForTimeout(400);
    const sB6 = await sessByMarker('MRK-T8B1'); // 有消息的会话 → 指为全局 active
    await ctrl.evaluate(async (id) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': id });
    }, sB6?.id ?? 'spt-none');
    const pF = await openTab(URL_B); // perTab=false：新页跟全局 active（S_B）
    const fShows = (await userBubble(pF, 'MRK-T8B1')) === 1;
    const fChips = await chipsCount(pF);
    rec.record('T6a-off-follows-global-active', fShows && fChips === 0,
      `新页显示全局active会话消息=${fShows} chips=${fChips} msgs=${await msgTotal(pF)}`);

    await pF.getByTestId('btn-new-chat').click(); // ＋ → 新空会话 → 空白态
    await pF.waitForTimeout(800);
    const n6 = await sessCount(); // 空的 S_A2 被清理 + 新建 1 → 仍 3
    const fBlankNoChips = (await msgTotal(pF)) === 0 && (await chipsCount(pF)) === 0;
    rec.record('T6b-off-blank-no-chips', fBlankNoChips && n6 === 3,
      `空白态chips=${await chipsCount(pF)} msgs=${await msgTotal(pF)} sessions=${n6}（清理空S_A2+新建1）`);
    await shot(pF, 'session-per-tab-07-T6-off.png');
    await pF.close();
  }

  // ================= T9/T10. 空白新鲜态不收养任务卡（被测提交 46c75dd 专项） =================
  // T6 已把 sessionPerTab 关掉，这里恢复默认开（本组前置）。播种四形态任务：
  //  ① 遗留孤儿（review，无 sessionId 无出生登记）
  //  ② null 出生已盖章（failed，cardBirthSessionId:null + cardAnchor:1）
  //  ③ 带 sessionId=SEED 的 queued（T9b 实时转失败对象；T9c 挂载帧收养对象）
  //  ④ 出生登记=SEED+锚点1 的 review 卡（T9c 持久化出生重播 + 锚点不变验证）
  {
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
    });
    await clearSessionStorage(ctrl);
    await clearTaskStorage(ctrl);
    const now9 = Date.now();
    const SEED = 'spt-t9-seed';
    await writeSessionRecord(ctrl, {
      id: SEED, title: 'T9-出生会话', createdAt: now9 - 60000, updatedAt: now9 - 30000,
      messages: [
        { role: 'user', content: 'T9 会话提问 MRK-T9SEED', ts: now9 - 60000 },
        { role: 'assistant', content: 'T9 会话回复 MRK-T9SEED', ts: now9 - 59000, mid: 'm_t9' },
      ],
    });
    const base9 = { kind: 'bili', bvid: 'BVT9QA', page: 1, attempts: 1, createdAt: now9 - 50000, updatedAt: now9 - 40000 };
    await writeTaskRecord(ctrl, { ...base9, id: 't9_orphan', title: 'T9孤儿卡·遗留无出生', status: 'review', noteBody: '正文' });
    await writeTaskRecord(ctrl, { ...base9, id: 't9_nullborn', title: 'T9空出生卡·null盖章', status: 'failed', error: '该视频没有可用的字幕', cardBirthSessionId: null, cardAnchor: 1 });
    await writeTaskRecord(ctrl, { ...base9, id: 't9_sid', title: 'T9带会话卡·排队', status: 'queued', sessionId: SEED });
    await writeTaskRecord(ctrl, { ...base9, id: 't9_born', title: 'T9出生登记卡·锚点中段', status: 'review', noteBody: '正文', cardBirthSessionId: SEED, cardAnchor: 1 });
    await ctrl.evaluate(async (id) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': id });
    }, SEED);

    // ---------- T9a：新 origin 空白标签页 → 对话区零卡片 ----------
    const p9 = await openTab(URL_C);
    const aCards = await p9.getByTestId('task-cards').count();
    const aCardN = await p9.getByTestId('task-card').count();
    const aMsgs = await msgTotal(p9);
    const aChips = await chipsCount(p9);
    rec.record('T9a-blank-tab-zero-cards', aCards === 0 && aCardN === 0 && aMsgs === 0 && aChips === 1,
      `task-cards容器=${aCards} task-card=${aCardN} msgs=${aMsgs} chips=${aChips}（四形态任务一张都不入空白对话流，空白新鲜态成立）`);
    await shot(p9, 'session-per-tab-08-T9a-blank.png');

    // 任务 Tab 列表/角标不受收养门槛影响：四任务全列出。角标=运行中+review 数
    //（注：③queued 是真实后台任务形态——SW 会自行接手处理（无网/无字幕→failed），
    //  角标期望从观测到的行状态推算，不写死数字；列表完整性才是断言核心）
    await p9.getByTestId('btn-menu').click();
    await p9.getByTestId('ps-menu').waitFor({ timeout: 3000 });
    await p9.getByTestId('btn-tasks').click();
    await p9.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
    await p9.waitForTimeout(400); // 列表渲染落定
    const rows9a = await p9.getByTestId('ps-tasks-layer').getByTestId('task-card').evaluateAll((els) => els.map((e) => `${e.dataset.taskId}:${e.dataset.status}`));
    const rowIds = rows9a.map((r) => r.split(':')[0]);
    const listedAll = ['t9_orphan', 't9_nullborn', 't9_sid', 't9_born'].every((id) => rowIds.includes(id));
    // A3 角标语义迁移：tab-tasks-badge → 更多按钮 has-pending 状态点 + 菜单计数（review+failed）
    const RUNNING = ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'];
    const expectCount = rows9a.filter((r) => ['review', 'failed'].includes(r.split(':')[1])).length;
    const expectDot = rows9a.some((r) => RUNNING.includes(r.split(':')[1]) || r.split(':')[1] === 'review');
    let count9a = '';
    let dot9a = false;
    for (let i = 0; i < 10; i++) { // 计数与列表同源，短暂轮询防读到中间帧
      await p9.getByTestId('btn-menu').click();
      await p9.getByTestId('ps-menu').waitFor({ timeout: 3000 });
      count9a = await p9.getByTestId('ps-menu').locator('.menu-count').textContent().catch(() => '');
      await p9.getByTestId('btn-menu').click(); // 确定性关菜单
      await p9.waitForTimeout(200);
      dot9a = await p9.getByTestId('btn-menu').evaluate((el) => el.classList.contains('has-pending'));
      if (count9a === String(expectCount) && dot9a === expectDot) break;
      await sleep(200);
    }
    rec.record('T9a-tasks-layer-lists-all', listedAll && count9a === String(expectCount) && dot9a === expectDot,
      `rows=[${rows9a.join(',')}] count=${count9a}/${expectCount} dot=${dot9a}/${expectDot}（四任务全列出，菜单计数=review+failed，状态点=运行中或review，不受收养门槛影响）`);
    await p9.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click(); // 返回主界面
    await p9.waitForTimeout(300);

    // ---------- T9b：空白页挂着时 ③ 实时转入 failed → 仍不入对话流 ----------
    // SW 可能已把 queued ③ 自行终态化：若已非 queued，先归位 cancelled（非可见态）
    // 再翻转，保证发生一次真实的"非就绪→failed"实时帧转换（prev∉{review,failed}→failed）
    const pre9b = await readTasksMap(ctrl);
    const flipPath = pre9b['t9_sid']?.status === 'queued' ? 'queued→failed' : 'cancelled→failed';
    if (flipPath === 'cancelled→failed') {
      await writeTaskRecord(ctrl, { ...base9, id: 't9_sid', title: 'T9带会话卡·排队', status: 'cancelled', sessionId: SEED });
      await p9.waitForTimeout(600); // 让中间帧（cancelled，非可见态）落定
    }
    await writeTaskRecord(ctrl, { ...base9, id: 't9_sid', title: 'T9带会话卡·排队', status: 'failed', sessionId: SEED, error: '该视频没有可用的字幕' });
    await p9.waitForTimeout(1500); // storage.onChanged → refreshTasks 实时帧落定
    const bCards = await p9.getByTestId('task-cards').count();
    const bCardN = await p9.getByTestId('task-card').count();
    // A3 计数语义：review①④ + failed②③ = 4
    let count9b = '';
    for (let i = 0; i < 10; i++) {
      await p9.getByTestId('btn-menu').click();
      await p9.getByTestId('ps-menu').waitFor({ timeout: 3000 });
      count9b = await p9.getByTestId('ps-menu').locator('.menu-count').textContent().catch(() => '');
      await p9.getByTestId('btn-menu').click();
      await p9.waitForTimeout(200);
      if (count9b === '4') break;
      await sleep(200);
    }
    rec.record('T9b-live-flip-still-excluded', bCards === 0 && bCardN === 0 && count9b === '4',
      `flip=${flipPath} task-cards容器=${bCards} task-card=${bCardN} count=${count9b}（实时翻转帧仍不入流；review+failed=4）`);

    // ---------- T10：空白态挂载 + 实时翻转后，出生登记不再被盖章成 null ----------
    const m10 = await readTasksMap(ctrl);
    const birthO = m10['t9_orphan']?.cardBirthSessionId;
    const birthN = m10['t9_nullborn']?.cardBirthSessionId;
    const birthS = m10['t9_sid']?.cardBirthSessionId;
    rec.record('T10-no-null-birth-stamping',
      birthO === undefined && birthN === null && birthS === undefined,
      `孤儿①=${JSON.stringify(birthO)} null出生②=${JSON.stringify(birthN)} 带会话③=${JSON.stringify(birthS)}（①保持缺省未写null；②原null不变；③未写null）`);

    // ---------- T9c：正向防过度修复——出生会话明确的卡照常渲染、锚点不变 ----------
    await p9.getByTestId('continue-chip-0').click(); // 空白首屏 chips 接续 → 本标签页绑定 SEED
    await p9.waitForTimeout(500);
    await p9.reload({ waitUntil: 'load' }); // 同标签页 F5 → 会话延续 + 挂载帧重播出生卡
    await p9.waitForTimeout(1500);
    await p9.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await p9.waitForTimeout(800);
    const keptSeed = (await userBubble(p9, 'MRK-T9SEED')) === 1;
    const titles9c = await p9.getByTestId('task-card').evaluateAll((els) => els.map((e) => e.textContent ?? ''));
    const hasC = titles9c.some((t) => t.includes('T9带会话卡'));
    const hasD = titles9c.some((t) => t.includes('T9出生登记卡'));
    const noOrphanNull = !titles9c.some((t) => t.includes('T9孤儿卡') || t.includes('T9空出生卡'));
    // ④ 持久化锚点1（2条消息的时间线中段）→ 其卡片组后仍随消息节点；③（无锚点）落尾部组
    const dPinnedMid = await p9.locator('.task-cards', { hasText: 'T9出生登记卡' }).evaluate((el) => !!el.nextElementSibling).catch(() => false);
    const cTail = await p9.locator('.task-cards', { hasText: 'T9带会话卡' }).evaluate((el) => !el.nextElementSibling).catch(() => false);
    rec.record('T9c-birth-session-cards-render',
      keptSeed && hasC && hasD && noOrphanNull && dPinnedMid && cTail,
      `F5会话延续=${keptSeed} ③入流=${hasC}(尾部组=${cTail}) ④入流=${hasD}(中段锚点=${dPinnedMid}) 孤儿/null出生混入=${!noOrphanNull}`);
    await shot(p9, 'session-per-tab-09-T9c-birth-session.png');
    // ③ 在出生会话被合法盖章出生=SEED（非 null）；④ 出生与锚点原样未被改写
    let m9c = {};
    for (let i = 0; i < 12; i++) {
      m9c = await readTasksMap(ctrl);
      if (m9c['t9_sid']?.cardBirthSessionId === SEED) break; // persistCardBirth 异步落盘
      await sleep(250);
    }
    rec.record('T9c-legit-birth-stamped',
      m9c['t9_sid']?.cardBirthSessionId === SEED && m9c['t9_born']?.cardBirthSessionId === SEED && m9c['t9_born']?.cardAnchor === 1,
      `③出生=${m9c['t9_sid']?.cardBirthSessionId} ④出生=${m9c['t9_born']?.cardBirthSessionId} ④锚点=${m9c['t9_born']?.cardAnchor}（正常会话内盖章的是出生会话，非null）`);

    await p9.close();
    // 清场：不遗留任务/会话给后续套件
    await clearTaskStorage(ctrl);
    await clearSessionStorage(ctrl);
  }

  // ---------- 收尾：恢复 LLM 设置与会话绑定默认（不污染后续套件） ----------
  await ctrl.evaluate(async (o) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...cur, llmBaseUrl: o.llmBaseUrl, llmApiKey: o.llmApiKey, llmModel: o.llmModel, sessionPerTab: true, autoExpand: false },
    });
  }, orig);
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
