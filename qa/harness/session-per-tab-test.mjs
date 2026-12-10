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
//        空白标签页零卡片；开任务层之前先读提醒（运行中+失败+未读转写卡片，遗留 review 归一
//        ready 算「未读卡片」）→ 任务 Tab 四任务全列出不受收养门槛影响 → 开任务层后工具栏
//        ackAt 照旧落盘（只清绿✓角标），但面板状态点/计数不清除（R5：读到卡片才清）
//    T9b 空白页挂着时 ③ queued→failed 实时翻转仍不入对话流（失败/运行中与已读表无关）
//    T9c 正向防过度修复：出生会话明确的卡（③实时收养入流 + ④持久化出生重播）在出生
//        会话的对话流照常渲染、锚点位置不变；孤儿/null 出生仍不混入；③被合法盖章出生=SEED
//    T10 空白态挂载+实时翻转后出生登记不再被盖章成 null（①缺省未写null/②原null不变/③未写null）
//    T9d（逐任务已读表专项，T9c 之后执行；判定收敛在 src/content/task-reminder.ts，读到检测
//        在 App.tsx 的 IntersectionObserver）：仅一条未读 ready（卡片在视野外）→ 状态点/菜单
//        计数/aria 数字/绿✓角标都亮；打开「后台任务」层只清工具栏绿✓、面板不清（R5）；只开
//        关「更多」菜单不清；层开着时又有任务完成仍提醒；卡片滚入阅读区（含程序定位/切会话）
//        才逐张清除并落盘 ps.taskCardSeen（视野上方滚出/下方未滚到都不清）；其它会话的未读
//        卡片继续提醒直到各自被读到；A 页读到 B 页同步熄灭；done 不提醒、失败照旧；R7 升级
//        迁移（旧口径已 ack 的不亮、未 ack 的亮，此后 ackAt 变化不影响面板）；R11 无卡且无
//        正文的 ready 不造成死提醒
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
    // 开关现居设置页「对话与通知」分类（11af7d6 分类导航重排：页面默认落在「AI 模型」分类，
    // 需先切分类才能看到该开关）。保护点不变：会话按标签页绑定默认开启；老存储无键 → 合并默认 true
    await ctrl.getByTestId('settings-nav-conversation').click();
    const defOn = await ctrl.getByTestId('session-per-tab').isChecked().catch(() => null);
    rec.record('T1a-default-on-legacy-storage', defOn === true, `对话与通知分类 session-per-tab checked=${defOn}（老存储无键→合并默认 true）`);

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

  // ================= T9/T10/T9d. 空白新鲜态不收养任务卡 + 未读转写卡片提醒 =================
  // T6 已把 sessionPerTab 关掉，这里恢复默认开（本组前置）。播种四形态任务：
  //  ① 遗留孤儿（review，无 sessionId 无出生登记）
  //  ② null 出生已盖章（failed，cardBirthSessionId:null + cardAnchor:1）
  //  ③ 带 sessionId=SEED 的 queued（T9b 实时转失败对象；T9c 挂载帧收养对象）
  //  ④ 出生登记=SEED+锚点1 的 review 卡（T9c 持久化出生重播 + 锚点不变验证）
  // 提醒断言已迁移到「没看过的 ready/failed」语义（逐任务已看表 ps.taskCardSeen，判定在
  // src/content/task-reminder.ts；读到检测在 App.tsx 的 IntersectionObserver；进入后台任务
  // 由 ackDone 批量记已看）：段首显式清 ps.taskCardSeen 与 D4 版本标记让期望确定（标记缺失时
  // 面板挂载会跑 D4 迁移并把当时的 ready/failed 记为已看——本组在挂载后才播种，不受影响）；
  // 本组种子都无卡片或卡片在视野外 → ready 全程保持没看过，直到开任务层或读到卡片
  {
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
    });
    await clearSessionStorage(ctrl);
    await clearTaskStorage(ctrl);
    // 显式清掉 ps.taskCardSeen（已看表）与 ps.taskCardSeenMigrated（D4 版本标记）：套件前面
    // 步骤可能留下旧值，不清会让 T9a 的期望漂移。清掉后面板按「无已看记录」处理——种子 ready
    // （遗留 review 读取时归一）与 failed 一律算没看过；ps.taskAckAt 已退役，顺带清掉残留
    await ctrl.evaluate(async () => { await chrome.storage.local.remove(['ps.taskAckAt', 'ps.taskCardSeen', 'ps.taskCardSeenMigrated']); });
    // 先开面板再播种：D4 迁移在挂载帧跑掉（此刻任务表为空 → 只写标记），此后播种的任务才是
    // 「之后新出现的」→ 按没看过计。先播种再挂载会被迁移当作存量旧账记为已看（那是升级语义）
    const p9 = await openTab(URL_C);
    for (let i = 0; i < 20; i++) { // 等 D4 迁移在挂载帧写完版本标记，再开始播种
      const mk = await ctrl.evaluate(async () =>
        (await chrome.storage.local.get('ps.taskCardSeenMigrated'))['ps.taskCardSeenMigrated']);
      if (mk === true) break;
      await sleep(250);
    }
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
    await p9.waitForTimeout(800); // 播种经 storage 事件到达已挂载的面板（继续 chip / 任务列表落定）

    // ---------- T9a：空白标签页（挂载于播种前）→ 对话区零卡片 ----------
    const aCards = await p9.getByTestId('task-cards').count();
    const aCardN = await p9.getByTestId('task-card').count();
    const aMsgs = await msgTotal(p9);
    const aChips = await chipsCount(p9);
    rec.record('T9a-blank-tab-zero-cards', aCards === 0 && aCardN === 0 && aMsgs === 0 && aChips === 1,
      `task-cards容器=${aCards} task-card=${aCardN} msgs=${aMsgs} chips=${aChips}（四形态任务一张都不入空白对话流，空白新鲜态成立）`);
    await shot(p9, 'session-per-tab-08-T9a-blank.png');

    // ---------- T9a-2：打开任务层之前读提醒 ----------
    // 新语义（D1）：提醒 = 没看过的 ready（转写结果）+ 没看过的 failed；运行中一律不算
    //（ps.taskCardSeen 无条目；面板读存储时把遗留 review 归一为 ready）。已看表为空 → 种子
    // ①④（review→ready，无卡片但 noteBody 非空、ensureCard 可补卡 → 不被 R11 排除）与
    // ②failed 计入。期望从存储观测推算不写死：③queued 会被后台接手处理（无网/无字幕→
    // failed），排队期间不计、转 failed 后计入，期望函数随存储实时推算
    const normStatus9 = (s) => (s === 'review' ? 'ready' : s);
    const reminderCountNew9 = (map, seen) => Object.values(map).filter((t) => {
      const st = normStatus9(t.status);
      if (st !== 'ready' && st !== 'failed') return false; // D1：运行中/done/cancelled 不计
      return !(seen && seen[t.id] !== undefined);
    }).length;
    // 期望数为 0 时菜单不渲染 .menu-count，读数是空串——比较统一走 cntOf
    const cntOf = (n) => (n > 0 ? String(n) : '');
    const readSeen9 = () => ctrl.evaluate(async () => (await chrome.storage.local.get('ps.taskCardSeen'))['ps.taskCardSeen'] ?? {});
    // 开菜单读计数与 aria 再确定性关菜单（只开菜单不清除提醒，可安全反复读）
    const readMenuReminder9 = async (p) => {
      await p.getByTestId('btn-menu').click();
      await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
      const cnt = (await p.getByTestId('ps-menu').locator('.menu-count').textContent({ timeout: 1200 }).catch(() => '')) ?? '';
      const aria = (await p.getByTestId('btn-menu').getAttribute('aria-label')) ?? '';
      await p.getByTestId('btn-menu').click();
      await p.waitForTimeout(150);
      const dot = await p.getByTestId('btn-menu').evaluate((el) => el.classList.contains('has-pending'));
      return { cnt, aria, dot };
    };
    let pre9 = { cnt: '', aria: '', dot: null };
    let expectPre9 = -1;
    for (let i = 0; i < 12; i++) {
      expectPre9 = reminderCountNew9(await readTasksMap(ctrl), await readSeen9());
      pre9 = await readMenuReminder9(p9);
      if (pre9.cnt === cntOf(expectPre9) && pre9.dot === (expectPre9 > 0)) break;
      await sleep(250);
    }
    rec.record('T9a-reminder-before-layer-includes-unseen',
      pre9.cnt === cntOf(expectPre9) && pre9.dot === (expectPre9 > 0) && pre9.aria.includes(`${expectPre9}项没看过的后台任务`),
      `开层前 count=${pre9.cnt}/${expectPre9} dot=${pre9.dot} aria=${pre9.aria}（提醒=没看过的ready①④+failed②；queued③运行中不计入）`);

    // ---------- T9a-3：打开任务层 → 记为已看（D2 入口①）+ 列表完整性照旧 ----------
    await p9.getByTestId('btn-menu').click();
    await p9.getByTestId('ps-menu').waitFor({ timeout: 3000 });
    await p9.getByTestId('btn-tasks').click();
    await p9.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
    await p9.waitForTimeout(400); // 列表渲染落定
    const rows9a = await p9.getByTestId('ps-tasks-layer').getByTestId('task-card').evaluateAll((els) => els.map((e) => `${e.dataset.taskId}:${e.dataset.status}`));
    const rowIds = rows9a.map((r) => r.split(':')[0]);
    const listedAll = ['t9_orphan', 't9_nullborn', 't9_sid', 't9_born'].every((id) => rowIds.includes(id));
    rec.record('T9a-tasks-layer-lists-all', listedAll,
      `rows=[${rows9a.join(',')}]（四任务全列出，不受收养门槛影响；遗留 review 读取时归一为 ready 显示）`);

    // 返回主界面后再读（D2：打开任务层＝记为已看——ready①④ 与 failed② 落盘已看条目，
    // 状态点/计数/工具栏角标一并消除；queued③ 不在 ack 范围，若此刻已被后台转 failed 则
    // 计 1，仍在排队计 0，期望从存储实时推算）
    await p9.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click(); // 返回对话
    await p9.waitForTimeout(300);
    let post9 = { cnt: '', aria: '', dot: null };
    let seenPost9 = {};
    for (let i = 0; i < 12; i++) {
      post9 = await readMenuReminder9(p9);
      seenPost9 = await readSeen9();
      if (seenPost9['t9_orphan'] !== undefined && seenPost9['t9_nullborn'] !== undefined && seenPost9['t9_born'] !== undefined) break;
      await sleep(250);
    }
    const expectPost9 = reminderCountNew9(await readTasksMap(ctrl), seenPost9);
    rec.record('T9a-layer-open-marks-seen-clears-reminder',
      seenPost9['t9_orphan'] !== undefined && seenPost9['t9_nullborn'] !== undefined && seenPost9['t9_born'] !== undefined
        && post9.cnt === cntOf(expectPost9) && post9.dot === (expectPost9 > 0),
      `返回后 count=${post9.cnt}/${expectPost9} dot=${post9.dot} seen={orphan:${seenPost9['t9_orphan'] ?? '无'}, nullborn:${seenPost9['t9_nullborn'] ?? '无'}, born:${seenPost9['t9_born'] ?? '无'}}（开层记已看：ready①④+failed② 消除；queued③ 不在 ack 范围，层开着被 ack 记为已看时期望=0，读数为空串）`);

    // ---------- T9b：空白页挂着时 ③ 实时转入 failed → 仍不入对话流 ----------
    // SW 可能已把 queued ③ 自行终态化：若已非 queued，先归位 cancelled（非可见态）
    // 再翻转，保证发生一次真实的"非就绪→failed"实时帧转换（prev∉{review,failed}→failed）。
    // ③ 若在 T9a-3 开层期间已被 ack 记为已看，翻转前清掉它的条目——本用例的本意是
    // 「新失败且没看过 → 计入」，清条目让期望确定为 1，不因 ack 时序退化成空过
    const pre9b = await readTasksMap(ctrl);
    const flipPath = pre9b['t9_sid']?.status === 'queued' ? 'queued→failed' : 'cancelled→failed';
    if (flipPath === 'cancelled→failed') {
      await writeTaskRecord(ctrl, { ...base9, id: 't9_sid', title: 'T9带会话卡·排队', status: 'cancelled', sessionId: SEED });
      await p9.waitForTimeout(600); // 让中间帧（cancelled，非可见态）落定
    }
    await ctrl.evaluate(async () => {
      const cur = (await chrome.storage.local.get('ps.taskCardSeen'))['ps.taskCardSeen'] ?? {};
      if ('t9_sid' in cur) {
        delete cur['t9_sid'];
        await chrome.storage.local.set({ 'ps.taskCardSeen': cur });
      }
    });
    await p9.waitForTimeout(300); // 已看表更新传播落定
    await writeTaskRecord(ctrl, { ...base9, id: 't9_sid', title: 'T9带会话卡·排队', status: 'failed', sessionId: SEED, error: '该视频没有可用的字幕' });
    await p9.waitForTimeout(1500); // storage.onChanged → refreshTasks 实时帧落定
    const bCards = await p9.getByTestId('task-cards').count();
    const bCardN = await p9.getByTestId('task-card').count();
    // 计数语义（D1）：③ 翻成 failed 且已看条目已清 → 必计入；①②④ 已在 T9a-3 开层时
    // 记为已看 → 不计。期望确定为 1，不从存储观测推算（避免 ack 时序让它空过）
    let b9 = { cnt: '', aria: '', dot: null };
    let expectB9 = -1;
    for (let i = 0; i < 12; i++) {
      expectB9 = reminderCountNew9(await readTasksMap(ctrl), await readSeen9());
      b9 = await readMenuReminder9(p9);
      if (expectB9 === 1 && b9.cnt === '1' && b9.dot === true) break;
      await sleep(250);
    }
    rec.record('T9b-live-flip-still-excluded', bCards === 0 && bCardN === 0 && expectB9 === 1 && b9.cnt === cntOf(expectB9) && b9.dot === true,
      `flip=${flipPath} task-cards容器=${bCards} task-card=${bCardN} count=${b9.cnt}/${expectB9}（要求恰为1） dot=${b9.dot}（实时翻转帧仍不入流；③新失败且已清已看条目 → 必计入）`);

    // ---------- T10：空白态挂载 + 实时翻转后，出生登记不再被盖章成 null ----------
    const m10 = await readTasksMap(ctrl);
    const birthO = m10['t9_orphan']?.cardBirthSessionId;
    const birthN = m10['t9_nullborn']?.cardBirthSessionId;
    const birthS = m10['t9_sid']?.cardBirthSessionId;
    rec.record('T10-no-null-birth-stamping',
      birthO === undefined && birthN === null && birthS === undefined,
      `孤儿①=${JSON.stringify(birthO)} null出生②=${JSON.stringify(birthN)} 带会话③=${JSON.stringify(birthS)}（①保持缺省未写null；②原null不变；③未写null）`);

    // ---------- T9c：正向防过度修复——出生会话明确的 failed 卡照常渲染，review 卡按统一笔记卡片设计不重复入聊天流 ----------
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
    // 统一笔记卡片设计：聊天流只渲染 failed 态任务卡（③ 落尾部组），不再重复渲染多余 review 态任务卡（④ 不入流）
    const cTail = await p9.locator('.task-cards', { hasText: 'T9带会话卡' }).evaluate((el) => !el.nextElementSibling).catch(() => false);
    rec.record('T9c-birth-session-cards-render',
      keptSeed && hasC && !hasD && noOrphanNull && cTail,
      `F5会话延续=${keptSeed} ③failed入流=${hasC}(尾部组=${cTail}) ④review不重复入流=${!hasD} 孤儿/null出生混入=${!noOrphanNull}`);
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

    // ================= T9d. 「已看」表专项（判定：src/content/task-reminder.ts；读到检测：App.tsx IO） =================
    // 「没看过」= ready/failed 且 ps.taskCardSeen 无条目（D1）；清除入口有两个（D2）：在对话里
    // 被读到（浮窗展开 + 主对话视图 + 露出 ≥ min(卡高/2, 阅读区高/2)，逐张落盘）与打开后台任务
    // 层（ackDone 把当时全部 ready/failed 批量落盘）；只开菜单不清除。ps.taskAckAt 已退役。
    // 卡片会话把未读卡片夹在两段长回复之间：面板钉底停在末尾回复 → 卡片在视野上方 = 未读。
    // 种子只用后台不会接手的终态（ready/failed/done），避免 queued 被管线处理导致计数漂移
    await clearTaskStorage(ctrl);
    await ctrl.evaluate(async () => { await chrome.storage.local.remove(['ps.taskAckAt', 'ps.taskCardSeen', 'ps.taskCardSeenMigrated']); });
    const badge9 = () => ctrl.evaluate(() => new Promise((res) => chrome.action.getBadgeText({}, (r) => res(typeof r === 'string' ? r : r?.text ?? ''))));
    const seedReady9 = (id, title, updatedAt, extra = {}) => writeTaskRecord(ctrl, { ...base9, id, title, status: 'ready', noteBody: '正文', updatedAt, ...extra });
    const removeTask9 = async (id) => {
      await ctrl.evaluate(async (tid) => {
        await chrome.storage.local.remove('ps.t.' + tid);
        const cur = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'];
        const ids = (Array.isArray(cur) ? cur : Object.keys(cur ?? {})).filter((i) => i !== tid);
        await chrome.storage.local.set({ 'ps.tasks': ids });
      }, id);
    };
    const closeTasksLayer9 = async (p) => {
      await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
      await p.waitForTimeout(300);
      await p.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click(); // 返回对话
      await p.waitForTimeout(300);
    };
    const switchSession9 = async (p, title) => {
      await p.getByTestId('btn-history').click();
      await p.getByTestId('ps-history-layer').waitFor({ timeout: 3000 });
      await p.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]', { hasText: title }).click();
      await p.waitForTimeout(700); // 切会话 + 阅读位置恢复（钉底）落定
    };
    // 面板在 Shadow DOM 里：从主世界经 host 元素进 shadowRoot 操作滚动容器/卡片几何。
    // scrollTop 直设与 scrollIntoView 都会在浮窗内产生真实滚动（IO 路径与用户滚动一致）
    const scrollTop9 = (p) => p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const el = root?.querySelector('[data-testid="ps-messages"]');
      if (el) el.scrollTop = 0;
    });
    const scrollCard9 = (p, tid) => p.evaluate((id) => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      root?.querySelector(`[data-note-task-id="${id}"]`)?.scrollIntoView({ block: 'center' });
    }, tid);
    const nowD = Date.now();
    const longText9 = '用于把笔记卡片推出阅读区视野的长段落内容。'.repeat(60);
    const noteMsg9 = (mid, taskId, title) => ({
      role: 'assistant', content: '', ts: nowD, mid,
      note: { title, body: 'T9d 笔记卡片正文，用于滚动与已读验证。'.repeat(12), sourceUrl: 'https://example.com/t9d', sourceType: 'web', taskId, status: 'draft' },
    });
    // 卡片会话：[提问, 长回复A, 卡片, 长回复B] —— 钉底停在 B，卡片在视野上方
    await writeSessionRecord(ctrl, {
      id: 'spt-t9d', title: 'T9d-卡片会话', createdAt: nowD - 1000, updatedAt: nowD,
      messages: [
        { role: 'user', content: 'T9d 会话提问 MRK-T9D', ts: nowD - 1000 },
        { role: 'assistant', content: longText9, ts: nowD - 900, mid: 'm_t9d_a' },
        noteMsg9('m_t9d_c1', 't9d_r1', 'T9d未读卡片'),
        { role: 'assistant', content: longText9, ts: nowD - 800, mid: 'm_t9d_b' },
      ],
    });

    // T9d-1 仅一条没看过的 ready（卡片在会话里但停在视野上方）→ 状态点 + 菜单计数 + aria 数字 + 绿✓角标
    {
      await seedReady9('t9d_r1', 'T9d未读卡片·视野外', Date.now(), { sessionId: 'spt-t9d', mid: 'm_t9d_c1' });
      await switchSession9(p9, 'T9d-卡片会话');
      let d1 = { cnt: '', aria: '', dot: null };
      let badge1 = '';
      for (let i = 0; i < 16; i++) {
        d1 = await readMenuReminder9(p9);
        badge1 = await badge9();
        if (d1.dot && d1.cnt === '1' && badge1 === '✓' && d1.aria.includes('1项没看过的后台任务')) break;
        await sleep(250);
      }
      rec.record('T9d-1-unread-card-reminds',
        d1.dot === true && d1.cnt === '1' && d1.aria.includes('1项没看过的后台任务') && badge1 === '✓',
        `dot=${d1.dot} count=${d1.cnt} aria=${d1.aria} badge=${JSON.stringify(badge1)}（仅一条没看过的 ready：卡片停在视野上方没看过 → 点亮/计数1/aria含数字/绿✓）`);
      await shot(p9, 'session-per-tab-10-T9d1-unread-card.png');
    }



    // T9d-5 视野判定（R2/R3）：卡片在视野上方（钉底停在末尾回复）不清除 → 程序滚动把卡片滚入
    // 阅读区中央 → 读到 → 逐张落盘 ps.taskCardSeen 且计数清零；再在视野下方追加一张未读卡片
    // （面板未钉底不跟随）→ 不清除 → 滚到底部读到才清除
    {
      await scrollCard9(p9, 't9d_r1'); // scrollIntoView 中央 = 卡片完整露出 ≥ 一半（Shadow DOM 内真实滚动）
      let d5 = { cnt: '', dot: null }; let seen5 = {};
      for (let i = 0; i < 16; i++) {
        d5 = await readMenuReminder9(p9);
        seen5 = await readSeen9();
        if (d5.dot === false && d5.cnt === '' && seen5['t9d_r1'] > 0) break;
        await sleep(250);
      }
      rec.record('T9d-5-scroll-card-read-clears-and-persists',
        d5.dot === false && d5.cnt === '' && seen5['t9d_r1'] > 0,
        `滚入视野后 dot=${d5.dot} count=${d5.cnt} seen[t9d_r1]=${seen5['t9d_r1'] ?? '无'}（卡片露出达标 → 落盘已读并清提醒；刷新/重载后保持）`);
      await shot(p9, 'session-per-tab-12-T9d5-scroll-read-clears.png');
      // 视野下方未滚到：面板此刻未钉底（停在卡片中央）→ 追加消息不跟随 → 新卡片在视野下方
      await scrollTop9(p9);
      await p9.waitForTimeout(300);
      await ctrl.evaluate(async ({ sid, msg }) => {
        const rec2 = (await chrome.storage.local.get('ps.s.' + sid))['ps.s.' + sid];
        rec2.messages.push(msg);
        rec2.updatedAt = Date.now();
        await chrome.storage.local.set({ ['ps.s.' + sid]: rec2 });
      }, { sid: 'spt-t9d', msg: noteMsg9('m_t9d_c2', 't9d_r6', 'T9d下方卡片') });
      await seedReady9('t9d_r6', 'T9d下方卡片·未滚到', Date.now(), { sessionId: 'spt-t9d', mid: 'm_t9d_c2' });
      let below6 = { cnt: '', dot: null };
      for (let i = 0; i < 16; i++) {
        below6 = await readMenuReminder9(p9);
        if (below6.dot === true && below6.cnt === '1') break; // 卡片在下方未读到 → 仍提醒
        await sleep(250);
      }
      rec.record('T9d-5b-below-viewport-still-reminded',
        below6.dot === true && below6.cnt === '1',
        `追加视野下方卡片后 dot=${below6.dot} count=${below6.cnt}（下方还没滚到 → 不清除）`);
      await scrollCard9(p9, 't9d_r6'); // 滚到底部读到
      let read6 = { cnt: '', dot: null }; let seen6 = {};
      for (let i = 0; i < 16; i++) {
        read6 = await readMenuReminder9(p9);
        seen6 = await readSeen9();
        if (read6.dot === false && read6.cnt === '' && seen6['t9d_r6'] > 0) break;
        await sleep(250);
      }
      rec.record('T9d-5c-scrolled-down-reads',
        read6.dot === false && read6.cnt === '' && seen6['t9d_r6'] > 0,
        `滚到下方卡片后 dot=${read6.dot} count=${read6.cnt} seen[t9d_r6]=${seen6['t9d_r6'] ?? '无'}（滚入视野读到 → 清除并落盘）`);
    }

    // T9d-6 切到卡片所在会话并看到卡片 → 清除（R4 跨会话：清除前其它会话的未读卡片持续提醒）
    {
      await writeSessionRecord(ctrl, {
        id: 'spt-t9d2', title: 'T9d2-另一会话', createdAt: nowD - 500, updatedAt: nowD - 400,
        messages: [
          { role: 'user', content: 'T9d2 提问 MRK-T9D2', ts: nowD - 500 },
          noteMsg9('m_t9d2_c', 't9d_s1', 'T9d2另一会话卡片'),
        ],
      });
      await seedReady9('t9d_s1', 'T9d另一会话卡片', Date.now(), { sessionId: 'spt-t9d2', mid: 'm_t9d2_c' });
      let pre6 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) { // p9 仍在 spt-t9d：另一会话的未读卡片继续提醒
        pre6 = await readMenuReminder9(p9);
        if (pre6.dot && pre6.cnt === '1') break;
        await sleep(250);
      }
      await switchSession9(p9, 'T9d2-另一会话'); // 卡片是末条消息 → 切换后钉底即入视野
      let post6 = { cnt: '', dot: null }; let seen6b = {};
      for (let i = 0; i < 16; i++) {
        post6 = await readMenuReminder9(p9);
        seen6b = await readSeen9();
        if (post6.dot === false && post6.cnt === '' && seen6b['t9d_s1'] > 0) break;
        await sleep(250);
      }
      rec.record('T9d-6-switch-session-read-clears',
        pre6.dot === true && pre6.cnt === '1' && post6.dot === false && post6.cnt === '' && seen6b['t9d_s1'] > 0,
        `切换前 dot=${pre6.dot} count=${pre6.cnt} → 切到 T9d2 并看到卡片后 dot=${post6.dot} count=${post6.cnt} seen[t9d_s1]=${seen6b['t9d_s1'] ?? '无'}（其它会话的未读卡片持续提醒直到读到）`);
      await shot(p9, 'session-per-tab-13-T9d6-switch-session-read.png');
    }

    // T9d-2 打开「后台任务」层 = 记为已看（D2 入口①）：面板状态点/计数与工具栏绿✓一并消除，
    // 已看表落盘条目（旧断言「开层只清角标、面板提醒不清」基于 ackAt 口径，已被 D2 取代）
    {
      await seedReady9('t9d_r2', 'T9d开层前未看', Date.now());
      let pre2 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        pre2 = await readMenuReminder9(p9);
        if (pre2.dot && pre2.cnt === '1') break;
        await sleep(250);
      }
      await p9.getByTestId('btn-menu').click();
      await p9.getByTestId('ps-menu').waitFor({ timeout: 3000 });
      await p9.getByTestId('btn-tasks').click();
      await closeTasksLayer9(p9);
      let r2 = { cnt: '', dot: null }; let badgePost = ''; let seenPost = {};
      for (let i = 0; i < 12; i++) {
        r2 = await readMenuReminder9(p9);
        badgePost = await badge9();
        seenPost = await readSeen9();
        if (r2.dot === false && r2.cnt === '' && badgePost === '' && seenPost['t9d_r2'] !== undefined) break;
        await sleep(250);
      }
      rec.record('T9d-2-layer-open-marks-seen-clears-all',
        pre2.dot === true && pre2.cnt === '1' && r2.dot === false && r2.cnt === '' && badgePost === '' && seenPost['t9d_r2'] !== undefined,
        `开层前 dot=${pre2.dot} count=${pre2.cnt} → 返回后 dot=${r2.dot} count=${r2.cnt} badge=${JSON.stringify(badgePost)} seen[t9d_r2]=${seenPost['t9d_r2'] ?? '无'}（开层记已看：面板点/计数/绿✓全消）`);
      await shot(p9, 'session-per-tab-11-T9d2-layer-marks-seen.png');
    }

    // T9d-3 只开/关「更多」菜单不清除：种新未看任务后完整开-读-关菜单周期，点/计数仍在、已看表无条目
    {
      await seedReady9('t9d_r3', 'T9d菜单不清除·对照', Date.now());
      let pre3 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        pre3 = await readMenuReminder9(p9);
        if (pre3.dot && pre3.cnt === '1') break;
        await sleep(250);
      }
      const seenBefore3 = await readSeen9();
      const after3 = await readMenuReminder9(p9); // 开菜单读计数再关掉 = 一次完整「只开菜单」周期
      const seenAfter3 = await readSeen9();
      rec.record('T9d-3-menu-open-no-clear',
        pre3.dot === true && pre3.cnt === '1' && after3.dot === true && after3.cnt === '1' && JSON.stringify(seenAfter3) === JSON.stringify(seenBefore3),
        `开/关菜单前后 dot=${pre3.dot}/${after3.dot} count=${pre3.cnt}/${after3.cnt} seen ${JSON.stringify(seenBefore3)}→${JSON.stringify(seenAfter3)}（只开菜单不清除）`);
      await removeTask9('t9d_r3');
      let back3 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        back3 = await readMenuReminder9(p9);
        if (back3.dot === false && back3.cnt === '') break;
        await sleep(250);
      }
    }

    // T9d-4 D8「本次未读」快照：打开层时未看任务带「未读」标记并排到分区最前（对照：
    // 已看的 u0 排到未读组之后）；层开着期间新出现/新转入的未看任务并入快照（标记显示），
    // 同时被 ack 重发记为已看（D2 页面开着期间新完成的也算看过）——关层后点/计数不再包含它们
    {
      await seedReady9('t9d_u0', 'T9d已看对照·更早', Date.now() - 120000);
      await ctrl.evaluate(async () => { // u0 预先记为已看（等价此前已在对话里读到）
        const cur = (await chrome.storage.local.get('ps.taskCardSeen'))['ps.taskCardSeen'] ?? {};
        cur['t9d_u0'] = Date.now();
        await chrome.storage.local.set({ 'ps.taskCardSeen': cur });
      });
      await seedReady9('t9d_u1', 'T9d未读·层打开时', Date.now());
      let pre4 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        pre4 = await readMenuReminder9(p9);
        if (pre4.dot && pre4.cnt === '1') break; // 仅 u1 未看（u0 已看）
        await sleep(250);
      }
      await p9.getByTestId('btn-menu').click();
      await p9.getByTestId('ps-menu').waitFor({ timeout: 3000 });
      await p9.getByTestId('btn-tasks').click();
      await p9.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
      let mark1 = false; let order0 = false;
      for (let i = 0; i < 12 && !(mark1 && order0); i++) {
        await p9.waitForTimeout(250);
        mark1 = (await p9.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="t9d_u1"][data-unread="1"]').count()) === 1;
        const ids4 = await p9.getByTestId('ps-tasks-layer').getByTestId('task-card').evaluateAll((els) => els.map((e) => e.dataset.taskId));
        order0 = ids4.indexOf('t9d_u1') > -1 && ids4.indexOf('t9d_u1') < ids4.indexOf('t9d_u0');
      }
      // 层开着时再完成一条，updatedAt 更旧（自然排序应排 u1 之后）→ 与 u1 同入未读组，都在 u0 之前
      await seedReady9('t9d_u2', 'T9d层开着时完成', Date.now() - 60000);
      let mark2 = false; let orderOk4 = false;
      for (let i = 0; i < 12 && !(mark2 && orderOk4); i++) {
        await p9.waitForTimeout(250);
        mark2 = (await p9.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="t9d_u2"][data-unread="1"]').count()) === 1;
        const ids4 = await p9.getByTestId('ps-tasks-layer').getByTestId('task-card').evaluateAll((els) => els.map((e) => e.dataset.taskId));
        const iu1 = ids4.indexOf('t9d_u1');
        const iu2 = ids4.indexOf('t9d_u2');
        const iu0 = ids4.indexOf('t9d_u0');
        orderOk4 = iu1 > -1 && iu2 > -1 && iu0 > iu1 && iu0 > iu2;
      }
      rec.record('T9d-4-pane-unread-mark-and-first',
        mark1 && order0 && mark2 && orderOk4,
        `u1带标记=${mark1} 且排到已看 u0 之前=${order0}；层开着完成的 u2 带标记=${mark2} 且未读组整体在 u0 前=${orderOk4}（D8：本次未读快照驱动标记与分区置顶，层开着新出现的也并入）`);
      await shot(p9, 'session-per-tab-11b-T9d4-pane-unread.png');
      await closeTasksLayer9(p9);
      let post4 = { cnt: '', dot: null }; let seenPost4 = {};
      for (let i = 0; i < 12; i++) {
        post4 = await readMenuReminder9(p9);
        seenPost4 = await readSeen9();
        if (post4.dot === false && post4.cnt === '' && seenPost4['t9d_u1'] !== undefined && seenPost4['t9d_u2'] !== undefined) break;
        await sleep(250);
      }
      rec.record('T9d-4b-layer-open-acks-while-open-completions',
        post4.dot === false && post4.cnt === '' && seenPost4['t9d_u1'] !== undefined && seenPost4['t9d_u2'] !== undefined,
        `关层后 dot=${post4.dot} count=${post4.cnt} seen={u1:${seenPost4['t9d_u1'] ?? '无'}, u2:${seenPost4['t9d_u2'] ?? '无'}}（层开着期间新完成的也算看过，D2）`);
      for (const id of ['t9d_u0', 't9d_u1', 't9d_u2']) await removeTask9(id);
    }

    // T9d-7 存入 done 不再提醒：种无卡片 ready（计数1）→ 写成 done → 计数清零
    {
      await seedReady9('t9d_r7', 'T9d待存入', Date.now());
      let pre7 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        pre7 = await readMenuReminder9(p9);
        if (pre7.dot && pre7.cnt === '1') break;
        await sleep(250);
      }
      await writeTaskRecord(ctrl, { ...base9, id: 't9d_r7', title: 'T9d待存入', status: 'done', notePath: '11_Generate/.ps-qa/T9d.md', updatedAt: Date.now() });
      let post7 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        post7 = await readMenuReminder9(p9);
        if (post7.dot === false && post7.cnt === '') break;
        await sleep(250);
      }
      rec.record('T9d-7-done-not-reminded',
        pre7.dot === true && pre7.cnt === '1' && post7.dot === false && post7.cnt === '',
        `存入前 dot=${pre7.dot} count=${pre7.cnt} → r7 写成 done → dot=${post7.dot} count=${post7.cnt}（done=已存入笔记不再提醒，与已读表无关）`);
    }

    // T9d-8 失败的已看语义（D1）：没看过的 failed 计入（updatedAt 很旧也算）；落盘已看后
    // 不计；清掉条目后重新计入
    {
      await writeTaskRecord(ctrl, { ...base9, id: 't9d_r8', title: 'T9d失败·已看语义', status: 'failed', error: '该视频没有可用的字幕', updatedAt: Date.now() - 60000 });
      let post8 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        post8 = await readMenuReminder9(p9);
        if (post8.dot && post8.cnt === '1') break;
        await sleep(250);
      }
      // 直接在已看表补条目（等价 ackDone 落盘后的形态）→ 失败不再计入
      await ctrl.evaluate(async () => {
        const cur = (await chrome.storage.local.get('ps.taskCardSeen'))['ps.taskCardSeen'] ?? {};
        cur['t9d_r8'] = Date.now();
        await chrome.storage.local.set({ 'ps.taskCardSeen': cur });
      });
      let seen8 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        seen8 = await readMenuReminder9(p9);
        if (seen8.dot === false && seen8.cnt === '') break;
        await sleep(250);
      }
      // 清掉条目 → 重新算没看过，重新计入
      await ctrl.evaluate(async () => {
        const cur = (await chrome.storage.local.get('ps.taskCardSeen'))['ps.taskCardSeen'] ?? {};
        delete cur['t9d_r8'];
        await chrome.storage.local.set({ 'ps.taskCardSeen': cur });
      });
      let back8 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        back8 = await readMenuReminder9(p9);
        if (back8.dot === true && back8.cnt === '1') break;
        await sleep(250);
      }
      rec.record('T9d-8-failed-unseen-semantics',
        post8.dot === true && post8.cnt === '1' && seen8.dot === false && seen8.cnt === '' && back8.dot === true && back8.cnt === '1',
        `新失败 dot=${post8.dot}/${post8.cnt} → 落盘已看 dot=${seen8.dot}/${seen8.cnt} → 清条目 dot=${back8.dot}/${back8.cnt}（失败与已看表相关：没看过才计）`);
      await removeTask9('t9d_r8');
      let gone8 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        gone8 = await readMenuReminder9(p9);
        if (gone8.dot === false && gone8.cnt === '') break;
        await sleep(250);
      }
    }

    // T9d-9 跨标签页同步：A 标签页读到卡片 → B 标签页的状态点/计数经 ps.taskCardSeen 同步消失
    {
      const p9b = await openTab(URL_C);
      // p9 此刻在 spt-t9d2（已读到）；新未读卡片追加在 spt-t9d —— A 页未读到前两页都亮
      await ctrl.evaluate(async ({ sid, msg }) => {
        const rec2 = (await chrome.storage.local.get('ps.s.' + sid))['ps.s.' + sid];
        rec2.messages.push(msg);
        rec2.updatedAt = Date.now();
        await chrome.storage.local.set({ ['ps.s.' + sid]: rec2 });
      }, { sid: 'spt-t9d', msg: noteMsg9('m_t9d_c3', 't9d_r9', 'T9d跨页同步卡片') });
      await seedReady9('t9d_r9', 'T9d跨页同步', Date.now(), { sessionId: 'spt-t9d', mid: 'm_t9d_c3' });
      let dotA = null; let dotB = null;
      for (let i = 0; i < 12; i++) { // 两页浮窗都应亮（r9 未被任何页面读到）
        dotA = await p9.getByTestId('btn-menu').evaluate((el) => el.classList.contains('has-pending'));
        dotB = await p9b.getByTestId('btn-menu').evaluate((el) => el.classList.contains('has-pending'));
        if (dotA === true && dotB === true) break;
        await sleep(250);
      }
      await switchSession9(p9, 'T9d-卡片会话'); // A 切到卡片所在会话 → 钉底读到（R9 同路径）
      let cntA = ''; let dotAAfter = null; let cntB = ''; let dotBAfter = null;
      for (let i = 0; i < 16; i++) {
        const rA = await readMenuReminder9(p9);
        const rB = await readMenuReminder9(p9b);
        cntA = rA.cnt; dotAAfter = rA.dot;
        cntB = rB.cnt; dotBAfter = rB.dot;
        if (dotAAfter === false && cntA === '' && dotBAfter === false && cntB === '') break;
        await sleep(250);
      }
      rec.record('T9d-9-read-syncs-across-tabs',
        dotA === true && dotB === true && dotAAfter === false && cntA === '' && dotBAfter === false && cntB === '',
        `A/B 两页 dot=${dotA}/${dotB} → A 切会话读到卡片后 A dot=${dotAAfter} count=${cntA}，B dot=${dotBAfter} count=${cntB}（已读表经 storage 同步到所有浮窗）`);
      await shot(p9b, 'session-per-tab-14-T9d9-cross-tab-read-sync.png');
      await p9b.close();
      // 同时关掉 p9：T9d-10 要验证「键不存在 → 挂载触发迁移」，任何活着的面板都会因已读表
      // 被清而把视野内卡片重新标记（键被重建 → 迁移按设计透传跳过）。真实升级时扩展重载会
      // 销毁全部旧面板，不存在该干扰；此处收齐面板等价于升级后的首帧
      await p9.close();
    }

    // T9d-10 D4 升级兼容（一次性）：存量用户 ps.taskCardSeen 键已存在（可能为空表），迁移以
    // 版本标记 ps.taskCardSeenMigrated 为界——标记缺失时首帧把当时全部 ready/failed 记为已看
    //（只提醒之后新出现的），顺带清除退役的 ps.taskAckAt
    let p9c = null; // 升级后唯一存活的面板，T9d-11 续用
    {
      // 收干净前面各步的种子（只留 done 态 r7，不参与迁移与计数），让本组计数期望确定
      for (const id of ['t9d_r1', 't9d_r6', 't9d_s1', 't9d_r9', 't9d_r2', 't9d_u0', 't9d_u1', 't9d_u2']) {
        await removeTask9(id);
      }
      await sleep(400);
      await seedReady9('t9d_old', 'T9d升级·存量ready', Date.now() - 5000);
      await seedReady9('t9d_new', 'T9d升级·存量ready2', Date.now());
      await ctrl.evaluate(async () => {
        await chrome.storage.local.remove(['ps.taskCardSeen', 'ps.taskCardSeenMigrated']);
        await chrome.storage.local.set({ 'ps.taskCardSeen': {} }); // 空表已存在的形态：不是迁移依据
      });
      p9c = await openTab(URL_C); // 新挂载 → D4 迁移把存量 ready/failed 记为已看
      let mig = { cnt: '', dot: null }; let seenMig = {}; let marker10 = null; let ackLeft10 = 'unset';
      for (let i = 0; i < 16; i++) {
        mig = await readMenuReminder9(p9c);
        seenMig = await readSeen9();
        marker10 = (await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.taskCardSeenMigrated'))['ps.taskCardSeenMigrated'])) ?? null;
        ackLeft10 = await ctrl.evaluate(async () => {
          const v = (await chrome.storage.local.get('ps.taskAckAt'))['ps.taskAckAt'];
          return v === undefined ? 'removed' : 'present';
        });
        if (mig.cnt === '' && mig.dot === false && seenMig['t9d_old'] !== undefined && seenMig['t9d_new'] !== undefined && marker10 === true) break;
        await sleep(250);
      }
      rec.record('T9d-10-upgrade-migration-v2',
        mig.cnt === '' && mig.dot === false && seenMig['t9d_old'] !== undefined && seenMig['t9d_new'] !== undefined && marker10 === true && ackLeft10 === 'removed',
        `升级挂载后 count=${mig.cnt} dot=${mig.dot} seen={old:${seenMig['t9d_old'] ?? '无'}, new:${seenMig['t9d_new'] ?? '无'}} marker=${marker10} taskAckAt=${ackLeft10}（存量 ready 全部记为已看：升级首帧不亮，只提醒之后新出现的；标记落盘、退役键清除）`);
      // 标记只写一次：清掉已看条目但保留标记 → 重载后迁移不再重跑，任务重新算没看过并点亮
      //（若迁移以「键是否存在」为界，此步会因重跑迁移而保持不亮 → 失败）
      await ctrl.evaluate(async () => { await chrome.storage.local.remove('ps.taskCardSeen'); });
      await p9c.reload({ waitUntil: 'load' });
      await p9c.getByTestId('ps-panel').waitFor({ timeout: 8000 });
      await p9c.waitForTimeout(1200);
      let after10 = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        after10 = await readMenuReminder9(p9c);
        if (after10.dot === true && after10.cnt === '2') break;
        await sleep(250);
      }
      rec.record('T9d-10b-migration-marker-runs-once',
        after10.dot === true && after10.cnt === '2',
        `标记保留、已看表清空并重载后 dot=${after10.dot} count=${after10.cnt}（迁移只做一次：不再把存量任务重新记为已看）`);
      await shot(p9c, 'session-per-tab-15-T9d10-upgrade.png');
      await removeTask9('t9d_old');
      await removeTask9('t9d_new');
    }

    // T9d-11 R11 防死提醒：无卡片且 noteBody 缺失的 ready（ensureCard 补不出）不造成永远清不掉的
    // 提醒；对照组：同样无卡片但 noteBody 非空（可补卡）→ 照常计入。（p9 已在 T9d-9 关闭，本块用 p9c）
    {
      await clearTaskStorage(ctrl);
      await p9c.waitForTimeout(600); // 面板任务列表清空落定
      await seedReady9('t9d_stuck', 'T9d死提醒·无卡无正文', Date.now(), { noteBody: undefined });
      let stuck = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        stuck = await readMenuReminder9(p9c);
        if (stuck.dot === false && stuck.cnt === '') break;
        await sleep(250);
      }
      rec.record('T9d-11-unsurfaceable-not-reminded',
        stuck.dot === false && stuck.cnt === '',
        `种无卡片且无正文的 ready → dot=${stuck.dot} count=${stuck.cnt}（R11：ensureCard 补不出卡片，不计死提醒）`);
      await seedReady9('t9d_ok', 'T9d对照·无卡有正文', Date.now());
      let ok = { cnt: '', dot: null };
      for (let i = 0; i < 12; i++) {
        ok = await readMenuReminder9(p9c);
        if (ok.dot === true && ok.cnt === '1') break;
        await sleep(250);
      }
      rec.record('T9d-11b-cardless-with-body-still-reminded',
        ok.dot === true && ok.cnt === '1',
        `种无卡片但有正文的 ready → dot=${ok.dot} count=${ok.cnt}（可经任务卡「查看」补卡定位 → 照常提醒）`);
      await shot(p9c, 'session-per-tab-16-T9d11-r11.png');
    }

    await p9c.close();
    // 清场：不遗留任务/会话/已读表/D4 标记给后续套件（ps.taskAckAt 已退役，顺带清残留）
    await clearTaskStorage(ctrl);
    await clearSessionStorage(ctrl);
    await ctrl.evaluate(async () => { await chrome.storage.local.remove(['ps.taskAckAt', 'ps.taskCardSeen', 'ps.taskCardSeenMigrated']); });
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
