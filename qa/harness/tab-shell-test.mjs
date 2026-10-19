// 1c Tab 壳验证（浮窗顶栏 = logo + 对话/任务(徽标)/历史 + 新对话 + 设置 + 收起）：
//  TS1. 三个 Tab 切换与内容正确（对话=消息+输入、任务=列表、历史=会话）
//  TS2. 任务 Tab 徽标：种 1 条 review 任务 → badge=1 + 对话流就绪提醒卡（R4）；对话「存进去」确认后归零、终态定格卡留存
//  TS3. 「＋」弹出层三项可用（页面总结发送 / 引用面板打开 / 自定义表单展开；1c 起设置上移顶栏）
//  TS4. 删除项不存在：btn-bili-convert / btn-menu / btn-pull-subtitle / session-bar 等旧入口计数=0；
//       R1 设置齿轮 btn-settings 在顶栏（ps-header 内）
//  TS5. 历史 Tab 切换会话生效（复用 scroll-memory 的多会话种子法）
//  TS6. 画布从 Tab 栏下方展开（几何不变）；画布开着点对话 Tab=关闭画布并切换（1d D9 修复"点 Tab 无反应"）
//  TS7. 浏览器级快捷键 Alt+Shift+S（toggle-squire）呼出/收起仍工作
//  TS8. 任务 Tab 行删除（R3）：终态任务直接删——记录/索引出清、对话流卡片随之消失
//  TS9. D5 全状态行可点：running 行 → 任务详情视图（阶段说明+停止+轨迹）；done 行 → 结果视图；
//       球红点在仅有运行中任务时也亮（D6）
//  TS10. E2 画布返回 = 上一页：任务 Tab 行进 → 返回 → 任务 Tab 激活；对话卡片进 → 返回 → 对话 Tab 激活
//  TS11. 1f F5 画布切 Tab 保留：画布开着（正文已输入）切到任务 Tab 再切回 → 画布重现且编辑内容保留
//        （切走即隐藏，卸载落盘最后 400ms 防抖编辑；Escape/返回仍真关闭）
//  TS12. 1f F4 任务列表纯 createdAt 倒序：种不同 createdAt 任务验证行序（最新在最上，不分状态分组）
//  TS13. 1g G1 键盘隔离：浮窗输入框聚焦按键（t/s/Ctrl+A）不冒泡到页面 document（计数=0）、
//        Ctrl+A 只全选浮窗内聚焦元素（页面选区不含页面文本）、Escape 自有快捷键仍工作
//  TS14. 1g G2 + 1h H1 流式贴底：大段流式（每帧 ~145px，>48px 即旧"量距底"判定的
//        误停跟条件）期间与完成后，消息容器保持贴底（gap ≤16px），且实测帧高 >60px
//  TS15. 1h H1/H2 stick-to-bottom：流式中滚轮上滚 → 停跟（gap 增长 >100px）+ 回底
//        悬浮钮出现 → 点击 → 贴底 + 按钮消失 + 后续帧恢复跟随
//  TS16. 卡片出生登记持久化：种遗留孤儿/出生A(锚点1)/出生B 三张 review 卡 → F5 重载 →
//        仅出生A卡重播且钉在时间线中段（孤儿与B卡不进对话流，只算角标）；新对话收起重开
//        0 张（修复前孤儿被收养进新会话贴底）；回出生会话A → A卡重播钉回原位
// LLM 走本地 mock（页面总结发送断言离线可重复）；写入断言依赖测试库 REST（离线则按 failed 降级断言，徽标同样归零）。
import http from 'node:http';
import {
  launchEdge,
  getExtId,
  openExtPage,
  makeRecorder,
  shot,
  clearTaskStorage,
  writeTaskRecord,
  writeSessionRecord,
  readTasksMap,
  VAULT,
  QA_DIR,
  readRestPort,
  readRestApiKey,
} from './lib.mjs';
import fs from 'node:fs';
import path from 'node:path';

const rec = makeRecorder('tab-shell');

// ---------- 本地 mock LLM（OpenAI 兼容 SSE；127.0.0.1 在 host_permissions 内） ----------
// 模式：single=单段回复（TS3）；stream14=大段慢流（TS14）；stream15=更长窗口（TS15：
// 流式中上滚停跟 → 回底钮 → 点击恢复跟随，需要点击后仍有增量帧，故段数更多间隔更长）
let llmMode = 'single';
// 每帧正文 repeat(13)≈138 字 → 气泡内 ~6 行 ≈145px/帧：单帧长高 >48px，复现 QA 实测
// "整张表格一帧进来"的大帧形态（旧 away≤48 量距判定在此形态下会误停跟）
const mkStreamSegs = (tag, n) =>
  Array.from({ length: n }, (_, i) => `${tag}第${i + 1}段：` + '流式收尾贴底验证正文。'.repeat(13));
const mock = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  if (llmMode === 'stream14' || llmMode === 'stream15') {
    const n = llmMode === 'stream14' ? 12 : 20;
    const gapMs = llmMode === 'stream14' ? 110 : 160;
    const tag = llmMode === 'stream14' ? 'TS14' : 'TS15';
    const segs = mkStreamSegs(tag, n);
    let i = 0;
    const timer = setInterval(() => {
      if (i < segs.length) {
        chunk({ choices: [{ delta: { content: segs[i] + '\n\n' } }] });
        i++;
      } else {
        clearInterval(timer);
        chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }, gapMs);
    req.on('close', () => clearInterval(timer));
    return;
  }
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'TS3总结回复：页面核心内容已分点。' } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// 测试库 REST 在线预检（TS2 在线分支依赖）
let restOk = false;
try {
  const res = await fetch(`http://127.0.0.1:${readRestPort()}/`, {
    headers: { Authorization: `Bearer ${readRestApiKey()}` },
  });
  restOk = res.ok;
} catch { /* offline */ }
console.log(`vault REST ${readRestPort()}: ${restOk ? 'online' : 'OFFLINE（TS2 按降级断言）'}`);

const SESS_A = 'tabshell-a';
const SESS_B = 'tabshell-b';
const TASK_DONE = 't_qa_tab_done';
const TASK_REV = 't_qa_tab_review';
const REV_BODY = 'TS2 写入正文：Tab 壳徽标回落验证。';

const mkMsgs = (tag, n) =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `${tag}-第${i + 1}条：` + 'Tab 壳测试内容。'.repeat(10),
    ts: Date.now() - (n - i) * 60e3,
  }));

const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---- 前置：归一化 UI/LLM/REST，清库，种 2 会话 + 1 条 done 任务 ----
  const orig = await ctrl.evaluate(async ({ port, key, dir, llmPort }) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const s = cur['ps.settings'] ?? {};
    return { llmBaseUrl: s.llmBaseUrl, llmApiKey: s.llmApiKey, llmModel: s.llmModel };
  }, { key: readRestApiKey(), dir: QA_DIR, llmPort: mockPort });
  await ctrl.evaluate(async ({ llmPort, key, dir, port }) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': {
        ...cur['ps.settings'],
        llmBaseUrl: `http://127.0.0.1:${llmPort}`,
        llmApiKey: 'mock-key',
        llmModel: 'mock-model',
        restPort: port,
        restApiKey: key,
        noteDir: dir,
        autoExpand: false,
        previewBeforeWrite: true,
        // 会话绑定标签页默认开（c601c12）改变了 TS1c/TS16 依赖的旧语义（新标签页/重载跟全局
        // activeSessionId）：本套件显式关掉以维持其原「跨标签页会话延续」语义
        sessionPerTab: false,
      },
    });
  }, { llmPort: mockPort, key: readRestApiKey(), dir: QA_DIR, port: readRestPort() });
  await clearTaskStorage(ctrl);
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
  });
  await writeSessionRecord(ctrl, {
    id: SESS_A, title: 'Tab壳会话A', createdAt: Date.now() - 7200e3, updatedAt: Date.now() - 60e3,
    messages: mkMsgs('TS1-A', 3),
  });
  await writeSessionRecord(ctrl, {
    id: SESS_B, title: 'Tab壳会话B', createdAt: Date.now() - 7000e3, updatedAt: Date.now(),
    messages: mkMsgs('TS5-B', 2),
  });
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.activeSessionId': 'tabshell-a' });
  });
  const now = Date.now();
  await writeTaskRecord(ctrl, {
    id: TASK_DONE, kind: 'bili', bvid: 'BV1QATABSHELL1', page: 1,
    title: 'Tab壳已完成任务', status: 'done', notePath: '11_Generate/.ps-qa/Tab壳已完成任务.md',
    createdAt: now - 9000, updatedAt: now - 1000, attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1QATABSHELL1',
    noteBody: 'done 正文', draftTags: [], draftLinks: [],
  });

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(500);
  const paneOn = (id) => p.getByTestId(id).evaluate((el) => el.classList.contains('on'));

  // ---------- TS1. 三个 Tab 切换与内容 ----------
  const chatOn0 = await paneOn('pane-chat');
  const tasksOn0 = await paneOn('pane-tasks');
  const histOn0 = await paneOn('pane-history');
  const msgCount = await p.getByTestId('ps-messages').count();
  const inputCount = await p.locator('.ps-input').count();
  const badgeHidden0 = (await p.getByTestId('tab-tasks-badge').count()) === 0; // 无运行中/待确认 → 徽标隐藏
  rec.record('TS1a-chat-tab-default', chatOn0 && !tasksOn0 && !histOn0 && msgCount === 1 && inputCount === 1 && badgeHidden0,
    `chat=${chatOn0} tasks=${tasksOn0} history=${histOn0} messages=${msgCount} input=${inputCount} badgeHidden=${badgeHidden0}`);
  await p.getByTestId('tab-tasks').click();
  await p.waitForTimeout(200);
  const tasksOn1 = await paneOn('pane-tasks');
  const doneRows = await p.locator('[data-testid="panel-task-row"][data-status="done"]').count();
  const openNoteBtn = await p.getByTestId('btn-row-open-note').count();
  const rowText = await p.getByTestId('pane-tasks').textContent();
  const fsBtn = await p.getByTestId('btn-tasks-fullscreen').count();
  rec.record('TS1b-tasks-tab-list',
    tasksOn1 && doneRows === 1 && openNoteBtn === 1 && fsBtn === 1 && rowText.includes('Tab壳已完成任务') && rowText.includes('.ps-qa'),
    `tasksOn=${tasksOn1} doneRows=${doneRows} openNote=${openNoteBtn} fullscreenBtn=${fsBtn} notePathInRow=${rowText.includes('.ps-qa')}`);
  await p.getByTestId('tab-history').click();
  await p.getByTestId('pane-history').waitFor({ timeout: 3000 });
  const histOn1 = await paneOn('pane-history');
  const sessRows = await p.locator('[data-testid="pane-history"] .session-item').count();
  const activeRows = await p.locator('[data-testid="pane-history"] .session-item.active').count();
  const newChatBtn = await p.getByTestId('pane-history').locator('button.minibtn', { hasText: '新对话' }).count();
  rec.record('TS1c-history-tab-sessions', histOn1 && sessRows === 2 && activeRows === 1 && newChatBtn === 1,
    `historyOn=${histOn1} rows=${sessRows} active=${activeRows} newChatBtn=${newChatBtn}`);
  await shot(p, 'tab-shell-01-history.png');
  await p.getByTestId('tab-chat').click();
  await p.waitForTimeout(200);

  // ---------- TS4. 删除项不存在（旧按钮/旧容器类名计数=0）+ R1 设置按钮在顶栏 ----------
  const gone = {
    'btn-bili-convert': await p.getByTestId('btn-bili-convert').count(),
    'btn-menu': await p.getByTestId('btn-menu').count(),
    'btn-pull-subtitle': await p.getByTestId('btn-pull-subtitle').count(),
    'btn-review-entry': await p.getByTestId('btn-review-entry').count(),
    'btn-open-settings': await p.getByTestId('btn-open-settings').count(),
  };
  const goneCls = {
    '.session-bar': await p.locator('.session-bar').count(),
    '.header-menu': await p.locator('.header-menu').count(),
    '.menu-backdrop': await p.locator('.menu-backdrop').count(),
    '.bili-convert': await p.locator('.bili-convert').count(),
  };
  // R1：设置入口上移顶栏（齿轮 iconbtn，位于收起按钮旁）
  const headerSettings = await p.getByTestId('ps-header').getByTestId('btn-settings').count();
  const allGone = Object.values(gone).every((n) => n === 0) && Object.values(goneCls).every((n) => n === 0);
  rec.record('TS4-legacy-entries-gone', allGone && headerSettings === 1,
    `testids=${JSON.stringify(gone)} classes=${JSON.stringify(goneCls)} headerSettings=${headerSettings}`);

  // ---------- TS3. 「＋」弹出层三项（R1 起设置项上移顶栏） ----------
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
  const popButtons = await p.getByTestId('plus-pop').locator('button').allTextContents();
  const threeItems =
    ['页面总结', '＋ 自定义指令', '引用管理'].every((t) => popButtons.includes(t)) && !popButtons.includes('设置');
  rec.record('TS3a-plus-pop-items', threeItems, `items=${JSON.stringify(popButtons)}`);
  // 页面总结：点击即发送（mock LLM 回复；断言用户消息与回复落会话）
  await p.getByTestId('plus-pop').getByText('页面总结', { exact: true }).click();
  let sumUser = false;
  for (let i = 0; i < 40 && !sumUser; i++) {
    await p.waitForTimeout(300);
    sumUser = await p.locator('.msg.user .bubble', { hasText: '请总结这个页面的核心内容' }).count() > 0;
  }
  let sumReply = null;
  for (let i = 0; i < 40 && !sumReply; i++) {
    await p.waitForTimeout(300);
    sumReply = await p.locator('.msg.ai .bubble', { hasText: 'TS3总结回复' }).count().catch(() => 0);
  }
  const popClosed = (await p.getByTestId('plus-pop').count()) === 0; // 动作后弹出层收起
  rec.record('TS3b-summarize-sends', sumUser && sumReply === 1 && popClosed,
    `userMsg=${sumUser} reply=${sumReply} popClosed=${popClosed}`);
  // 自定义指令：展开原 cmd-form 小表单
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-custom-cmd').click();
  await p.waitForTimeout(200);
  const cmdForm = await p.locator('.cmd-form').count();
  const cmdLabelInput = await p.locator('.cmd-form input').count();
  rec.record('TS3c-custom-cmd-form', cmdForm === 1 && cmdLabelInput === 1, `form=${cmdForm} input=${cmdLabelInput}`);
  await p.locator('.cmd-form .minibtn.ghost').click(); // 取消收起
  // 引用管理：打开引用面板
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-sources').click();
  await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 3000 });
  const srcOpen = await p.getByTestId('ps-sources-drawer').count();
  rec.record('TS3d-sources-panel-opens', srcOpen === 1, `drawer=${srcOpen}`);
  await p.locator('[data-testid="ps-sources-drawer"] .iconbtn').first().click(); // 返回关闭
  await p.waitForTimeout(200);

  // ---------- TS5. 历史 Tab 切换会话生效 ----------
  await p.getByTestId('tab-history').click();
  await p.getByTestId('pane-history').waitFor({ timeout: 3000 });
  await p.locator('[data-testid="pane-history"] .session-item', { hasText: 'Tab壳会话B' }).click();
  await p.waitForTimeout(500);
  const backOnChat = await paneOn('pane-chat');
  const bMsg = await p.locator('.msg.user .bubble', { hasText: 'TS5-B-第1条' }).count();
  const activeId = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId']);
  rec.record('TS5-switch-session', backOnChat && bMsg >= 1 && activeId === SESS_B,
    `backOnChat=${backOnChat} bMsg=${bMsg} activeId=${activeId}`);

  // ---------- TS2a + TS6. 种 review 任务 → 徽标=1；画布从 Tab 下方展开；画布开着点 Tab=画布隐藏并切换（1f F5） ----------
  await writeTaskRecord(ctrl, {
    id: TASK_REV, kind: 'chat', bvid: '', page: 1,
    title: 'Tab壳徽标任务', status: 'review',
    createdAt: Date.now() - 2000, updatedAt: Date.now() - 1000, attempts: 1,
    sourceUrl: 'https://example.com/qa-tabshell',
    noteBody: REV_BODY, draftTags: ['Tab壳'], draftLinks: [],
  });
  await p.waitForTimeout(600); // storage 事件驱动徽标/列表刷新
  const badge1 = await p.getByTestId('tab-tasks-badge').innerText();
  rec.record('TS2a-badge-counts-review', badge1.trim() === '1', `badge="${badge1}"`);
  // R4：就绪任务在对话流出现提醒卡片；运行中任务不渲染（全程无运行中态卡片）
  const readyCards = await p.locator('[data-testid="task-card"][data-status="review"]').count();
  const runningCards = await p.getByTestId('task-card').evaluateAll(
    (els) =>
      els.filter((el) =>
        ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'].includes(el.dataset.status),
      ).length,
  );
  rec.record('TS2a2-ready-card-in-chat', readyCards === 1 && runningCards === 0,
    `readyCard=${readyCards} runningCards=${runningCards}`);
  await p.getByTestId('tab-tasks').click();
  await p.getByTestId('pane-tasks').waitFor({ timeout: 3000 });
  await p.locator('[data-testid="panel-task-row"][data-status="review"]').first().click();
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  const headerBox = await p.getByTestId('ps-header').boundingBox();
  const drawerBox = await p.getByTestId('ps-review-drawer').boundingBox();
  const below = !!headerBox && !!drawerBox && drawerBox.y >= headerBox.y + headerBox.height - 1;
  // 1f F5：画布开着点对话 Tab → 画布 DOM 消失（切走隐藏，切回重现）+ 对话页激活
  await p.getByTestId('tab-chat').click();
  await p.waitForTimeout(300);
  const chatOnDuring = await paneOn('pane-chat');
  const drawerGoneOnTab = (await p.getByTestId('ps-review-drawer').count()) === 0;
  rec.record('TS6-tab-click-hides-drawer', below && chatOnDuring && drawerGoneOnTab,
    `below=${below} chatOnDuring=${chatOnDuring} drawerHiddenOnTab=${drawerGoneOnTab}`);
  await shot(p, 'tab-shell-02-drawer-below-tabs.png');
  // 画布被 Tab 点击隐藏（F5），无需再点返回按钮

  // ---------- TS10. E2 返回 = 上一页：任务 Tab 行进画布 → 返回 → 任务 Tab；对话卡片进 → 返回 → 对话 ----------
  // 1f F5：TS6 切到对话 Tab 后画布只是隐藏（reviewOpen 仍真）——先切回任务 Tab 验证「切回自动重现」，
  // 再用返回按钮真关闭，然后按原 TS10 流程从行进入验证返回语义
  await p.getByTestId('tab-tasks').click();
  await p.waitForTimeout(300);
  const drawerReappear = (await p.getByTestId('ps-review-drawer').count()) === 1;
  await p.getByTestId('btn-review-close').click(); // 真关闭（返回按钮语义不变）
  await p.waitForTimeout(300);
  await p.locator('[data-testid="panel-task-row"][data-status="review"]').first().click();
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  await p.getByTestId('btn-review-close').click();
  await p.waitForTimeout(300);
  const backOnTasks = await paneOn('pane-tasks');
  const drawerGoneA = (await p.getByTestId('ps-review-drawer').count()) === 0;
  rec.record('TS10a-return-to-tasks-tab', backOnTasks && drawerGoneA && drawerReappear,
    `tasksOn=${backOnTasks} drawerGone=${drawerGoneA} reappearAfterTabBack=${drawerReappear}`);
  // 对话卡片（就绪卡）进画布 → 返回 → 对话 Tab
  await p.getByTestId('tab-chat').click();
  await p.waitForTimeout(300);
  await p.locator('[data-testid="task-card"][data-status="review"]').first().click();
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  await p.getByTestId('btn-review-close').click();
  await p.waitForTimeout(300);
  const backOnChat10 = await paneOn('pane-chat');
  const drawerGoneB = (await p.getByTestId('ps-review-drawer').count()) === 0;
  rec.record('TS10b-return-to-chat-tab', backOnChat10 && drawerGoneB,
    `chatOn=${backOnChat10} drawerGone=${drawerGoneB}`);
  await shot(p, 'tab-shell-07-return-origin.png');

  // ---------- TS11. 1f F5 画布切 Tab 保留：输入后切走再切回，画布重现且编辑内容不丢 ----------
  // TASK_REV 仍是 review；从对话卡片进画布 origin=chat-card → 画布在 chat Tab 上显示。
  // 切走的瞬间画布卸载，useNoteDraft 把最后 400ms 防抖内的编辑立即落盘；切回重挂载从记录恢复。
  await p.locator('[data-testid="task-card"][data-status="review"]').first().click();
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  await p.getByTestId('review-body').fill(REV_BODY + '\nTS11编辑增量');
  await p.getByTestId('tab-tasks').click(); // 切走：画布隐藏
  await p.waitForTimeout(300);
  const drawerHidden11 = (await p.getByTestId('ps-review-drawer').count()) === 0;
  await p.getByTestId('tab-chat').click(); // 切回：画布自动重现
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  const v11 = await p.getByTestId('review-body').inputValue();
  const rec11 = (await readTasksMap(ctrl))[TASK_REV];
  rec.record('TS11-canvas-keeps-edit-across-tabs',
    drawerHidden11 && v11.includes('TS11编辑增量') && !!rec11?.noteBody?.includes('TS11编辑增量'),
    `hidden=${drawerHidden11} bodyKept=${v11.includes('TS11编辑增量')} recordKept=${!!rec11?.noteBody?.includes('TS11编辑增量')}`);
  await shot(p, 'tab-shell-08-canvas-keep.png');
  await p.getByTestId('btn-review-close').click(); // 返回按钮仍真关闭（语义不变）
  await p.waitForTimeout(300);

  // ---------- TS2b. 对话「存进去」确认 → 任务终结 → 徽标归零 ----------
  await p.getByTestId('tab-chat').click();
  await p.locator('.ps-input').fill('存进去');
  await p.keyboard.press('Enter');
  let t2 = null;
  for (let i = 0; i < 30; i++) {
    await p.waitForTimeout(500);
    t2 = (await readTasksMap(ctrl))[TASK_REV];
    if (t2 && (t2.status === 'done' || t2.status === 'failed')) break;
  }
  const badgeAfter = (await p.getByTestId('tab-tasks-badge').count())
    ? await p.getByTestId('tab-tasks-badge').innerText()
    : '';
  let vaultOk = false;
  if (t2?.status === 'done' && t2.notePath) {
    try {
      vaultOk = fs.readFileSync(path.join(VAULT, t2.notePath), 'utf8').includes(REV_BODY.slice(0, 8));
    } catch { /* 文件不存在 */ }
  }
  const termOk = t2?.status === 'done' || t2?.status === 'failed';
  await p.waitForTimeout(600); // 等 storage 事件驱动卡片定格渲染
  // R4：确认写入后从可见态定格（done/failed 卡片留在对话流，无确认按钮也可感知结果）
  const frozenCard = await p.getByTestId('task-card').count();
  const pass = termOk && badgeAfter.trim() === '' && frozenCard >= 1 && (restOk ? t2?.status === 'done' && vaultOk : true);
  rec.record('TS2b-confirm-clears-badge', pass,
    `status=${t2?.status} notePath=${t2?.notePath ?? ''} vault=${vaultOk} badge="${badgeAfter}" frozenCard=${frozenCard} rest=${restOk ? 'online' : 'offline降级'}`);

  // ---------- TS8. 任务 Tab 行删除（R3）：终态任务直接删（记录+索引出清，卡片随之消失） ----------
  await p.getByTestId('tab-tasks').click();
  await p.waitForTimeout(300);
  const rowSel = '[data-testid="panel-task-row"]';
  const rowsBefore = await p.locator(rowSel).count();
  const recsBefore = Object.keys(await readTasksMap(ctrl)).length;
  await p.locator(rowSel).first().hover(); // 删除按钮 hover 才可见（参照历史 Tab 会话删除）
  await p.locator(rowSel).first().getByTestId('btn-task-delete').click();
  let delOk = false;
  let rowsAfter = rowsBefore;
  for (let i = 0; i < 20 && !delOk; i++) {
    await p.waitForTimeout(300);
    rowsAfter = await p.locator(rowSel).count();
    delOk =
      rowsAfter === rowsBefore - 1 && Object.keys(await readTasksMap(ctrl)).length === recsBefore - 1;
  }
  const chatCardsAfterDel = await p.getByTestId('task-card').count();
  rec.record('TS8-task-row-delete', delOk && chatCardsAfterDel === 0,
    `rows=${rowsBefore}→${rowsAfter} recs=${recsBefore}→${Object.keys(await readTasksMap(ctrl)).length} chatCards=${chatCardsAfterDel}`);
  await shot(p, 'tab-shell-04-task-delete.png');

  // ---------- TS9. D5 全状态行可点：running 行 → 任务详情视图（阶段+停止+轨迹）；done 行 → 结果视图 ----------
  const TASK_RUN = 't_qa_tab_running';
  await writeTaskRecord(ctrl, {
    id: TASK_RUN, kind: 'bili', bvid: 'BV1QATABRUN1', page: 1,
    title: 'Tab壳运行中任务', status: 'transcribing',
    createdAt: Date.now() - 1500, updatedAt: Date.now(), attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1QATABRUN1',
    subtitle: Array.from({ length: 12 }, (_, i) => ({ from: i * 5, to: i * 5 + 5, content: `TS9字幕第${i + 1}行` })),
    subtitleLang: '中文（自动生成）',
    steps: [
      { at: Date.now() - 1400, event: '入队', detail: 'B站视频 · Tab壳运行中任务' },
      { at: Date.now() - 700, event: '字幕抓取完成', detail: '12 条' },
    ],
  });
  await p.waitForTimeout(600);
  await p.getByTestId('tab-tasks').click();
  await p.getByTestId('pane-tasks').waitFor({ timeout: 3000 });
  await p.locator(`[data-testid="panel-task-row"][data-task-id="${TASK_RUN}"]`).click();
  await p.getByTestId('rev-running').waitFor({ timeout: 4000 });
  const runViewText = await p.getByTestId('rev-running').textContent();
  const runStopBtn = await p.getByTestId('btn-canvas-stop').count();
  rec.record('TS9a-running-row-detail-view',
    runViewText.includes('转写中') && runStopBtn === 1 && runViewText.includes('入队') && runViewText.includes('轨迹'),
    `stage=${runViewText.includes('转写中')} stop=${runStopBtn} trail=${runViewText.includes('入队')}`);
  await shot(p, 'tab-shell-05-running-detail.png');
  await p.getByTestId('btn-review-close').click();
  await p.waitForTimeout(300);
  // 球红点=运行中也亮（D6）：收起面板后仅剩运行中任务 → 红点出现
  await p.getByTestId('btn-collapse').click();
  await p.waitForTimeout(400);
  const dotRunning = await p.getByTestId('ball-dot').count();
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  // done 行 → 结果视图（notePath + 打开笔记 + 轨迹）
  await p.getByTestId('tab-tasks').click();
  await p.getByTestId('pane-tasks').waitFor({ timeout: 3000 });
  await p.locator('[data-testid="panel-task-row"][data-task-id="t_qa_tab_done"]').click();
  await p.getByTestId('rev-done').waitFor({ timeout: 4000 });
  const doneViewText = await p.getByTestId('rev-done').textContent();
  const doneOpenNote = await p.getByTestId('rev-done').getByTestId('btn-open-note').count();
  rec.record('TS9b-done-row-result-view', doneViewText.includes('.ps-qa') && doneOpenNote === 1 && dotRunning === 1,
    `path=${doneViewText.includes('.ps-qa')} openNote=${doneOpenNote} dotWhileRunning=${dotRunning}`);
  await shot(p, 'tab-shell-06-done-result.png');
  await p.getByTestId('btn-review-close').click();
  await p.waitForTimeout(300);
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);

  // ---------- TS12. 1f F4 任务列表纯 createdAt 倒序（最新在最上，不分状态分组） ----------
  {
    const now12 = Date.now();
    const mk = (id, created) => ({
      id, kind: 'chat', bvid: '', page: 1, title: `排序_${id}`, status: 'done',
      createdAt: created, updatedAt: created, attempts: 1,
      sourceUrl: 'https://example.com/qa-ts12', noteBody: 'x', notePath: '11_Generate/.ps-qa/x.md',
    });
    await writeTaskRecord(ctrl, mk('t_qa_ts12_old', now12 - 30000));
    await writeTaskRecord(ctrl, mk('t_qa_ts12_mid', now12 - 20000));
    await writeTaskRecord(ctrl, mk('t_qa_ts12_new', now12 - 5000));
    await p.waitForTimeout(600); // storage 事件驱动列表刷新
    await p.getByTestId('tab-tasks').click();
    await p.getByTestId('pane-tasks').waitFor({ timeout: 3000 });
    const ids12 = await p
      .locator('[data-testid="panel-task-row"]')
      .evaluateAll((els) => els.map((e) => e.dataset.taskId));
    const iNew = ids12.indexOf('t_qa_ts12_new');
    const iMid = ids12.indexOf('t_qa_ts12_mid');
    const iOld = ids12.indexOf('t_qa_ts12_old');
    // 相对序断言（对串行执行器偶发复活 TS9 任务的容错）：new 在 mid 前、mid 在 old 前 = 倒序
    rec.record('TS12-task-list-desc-order',
      iNew > -1 && iMid > iNew && iOld > iMid,
      `order=${JSON.stringify(ids12)}`);
    await clearTaskStorage(ctrl);
    await p.waitForTimeout(300);
  }

  // ---------- TS13. 1g G1 键盘隔离：浮窗内按键不冒泡到页面；Ctrl+A 只全选浮窗内聚焦元素 ----------
  {
    // 页面侧 document 计数器（气泡阶段——GitHub 等站点的快捷键监听同层注册）
    await p.evaluate(() => {
      window.__kbd = { keydown: 0, keyup: 0, keypress: 0 };
      for (const t of ['keydown', 'keyup', 'keypress']) {
        document.addEventListener(t, () => window.__kbd[t]++);
      }
    });
    await p.getByTestId('tab-chat').click();
    await p.waitForTimeout(200);
    const inp = p.locator('.ps-input');
    await inp.fill('TS13选中测文本'); // fill 自带聚焦（Shadow DOM 内的输入框）
    await p.keyboard.press('t');
    await p.keyboard.press('s');
    await p.keyboard.press('Control+a');
    const counts = await p.evaluate(() => window.__kbd);
    // Ctrl+A 后：全选发生在浮窗输入框内（选区覆盖全文）；页面选区不包含页面正文
    // （注：新版 Chrome 会把控件内选区透出到 document.getSelection()，故断言"不含页面文本"
    // 而非"为空"——透出的正是浮窗输入框自己的文本）
    const sel = await inp.evaluate((el) => ({ s: el.selectionStart, e: el.selectionEnd, len: el.value.length }));
    const pageSel = await p.evaluate(() => String(document.getSelection() ?? ''));
    const pageSelClean = !pageSel.includes('Example Domain') && !pageSel.includes('illustrative');
    // Escape 自有快捷键仍工作（App 的 document 捕获监听先于宿主边界冒泡拦截执行）：收起面板
    await p.keyboard.press('Escape');
    let panelGone13 = false;
    for (let i = 0; i < 10 && !panelGone13; i++) {
      await p.waitForTimeout(150);
      panelGone13 = (await p.getByTestId('ps-panel').count()) === 0;
    }
    const countsAfterEsc = await p.evaluate(() => window.__kbd);
    await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
    await p.waitForTimeout(300);
    rec.record('TS13-keyboard-isolation',
      counts.keydown === 0 && sel.s === 0 && sel.e === sel.len && pageSelClean &&
        panelGone13 && countsAfterEsc.keydown === 0,
      `keydown=${counts.keydown} keyup=${counts.keyup} keypress=${counts.keypress} sel=${sel.s}-${sel.e}/${sel.len} pageSelClean=${pageSelClean} escCollapsed=${panelGone13} escBubbleCount=${countsAfterEsc.keydown}`);
    await shot(p, 'tab-shell-09-kbd-isolation.png');
  }

  // ---------- TS14. 1g G2 + 1h H1 流式贴底：大段帧（每帧 ~145px）期间与完成后保持贴底 ----------
  {
    llmMode = 'stream14';
    const msgs14 = p.getByTestId('ps-messages');
    const bottomGap = () =>
      msgs14.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    const lastTxt = () =>
      p.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent ?? '').catch(() => '');
    await p.locator('.ps-input').fill('TS14流式贴底问题');
    await p.getByTestId('btn-send').click();
    // 流式中段：第 4→8 段之间采样帧高（>60px 证明单帧长高超过旧 48px 守卫——本用例
    // 覆盖的正是旧"量距底"判定会误停跟的大帧形态），并断言中段贴底（H1 钉底跟随）
    let midOk = false;
    let hAt4 = 0;
    let hAt8 = 0;
    for (let i = 0; i < 100 && !midOk; i++) {
      await p.waitForTimeout(120);
      const txt = await lastTxt();
      const h = await msgs14.evaluate((el) => el.scrollHeight);
      if (txt.includes('TS14第4段') && !hAt4) hAt4 = h;
      if (txt.includes('TS14第8段')) hAt8 = h;
      if (hAt4 && hAt8) midOk = (await bottomGap()) <= 16;
    }
    const frameH = hAt4 && hAt8 ? Math.round((hAt8 - hAt4) / 4) : 0;
    // 完成后：流式气泡换成落盘消息（停止按钮消失 + 末段在场），收尾帧仍贴底（G2 同帧提交 + 强制跟随）
    let finished14 = false;
    for (let i = 0; i < 80 && !finished14; i++) {
      await p.waitForTimeout(150);
      const stopGone = (await p.getByTestId('btn-stop').count()) === 0;
      finished14 = stopGone && (await lastTxt()).includes('TS14第12段');
    }
    await p.waitForTimeout(400); // 等收尾帧渲染稳定
    const gapAfter = await bottomGap();
    const scrollable14 = await msgs14.evaluate((el) => el.scrollHeight > el.clientHeight);
    rec.record('TS14-stream-finish-stick-bottom',
      midOk && finished14 && scrollable14 && gapAfter <= 16 && frameH > 60,
      `midStick=${midOk} frameH=${frameH}px(>60 即覆盖旧48px守卫形态) finished=${finished14} scrollable=${scrollable14} gapAfter=${gapAfter}`);
    await shot(p, 'tab-shell-10-stream-bottom.png');
    llmMode = 'single';
  }

  // ---------- TS15. 1h H1/H2 stick-to-bottom：流式中上滚 → 停跟 + 回底钮；点击回底后恢复跟随 ----------
  {
    llmMode = 'stream15';
    const msgs15 = p.getByTestId('ps-messages');
    const gap15 = () => msgs15.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    const lastTxt = () =>
      p.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent ?? '').catch(() => '');
    await p.locator('.ps-input').fill('TS15停跟与回底');
    await p.getByTestId('btn-send').click();
    // 流式正文已滚出高度且当前钉底贴底时再上滚（前置会话已有长消息，消息区必然可滚）
    let warmed = false;
    for (let i = 0; i < 60 && !warmed; i++) {
      await p.waitForTimeout(120);
      warmed = (await lastTxt()).includes('TS15第2段') && (await gap15()) <= 16;
    }
    const gapBeforeWheel = await gap15();
    // 鼠标移到消息区上 → 滚轮上滚 400px（CDP 合成滚轮会命中 shadow DOM 内滚动容器，
    // 我们正需要收到 wheel；若 headless 偶发未达容器，退化为合成 WheelEvent + scrollTop 直改）
    await msgs15.hover();
    await p.mouse.wheel(0, -400);
    // 停跟判定：解除钉底后增量不再拉动 → gap 增长 >100px
    let stopped = false;
    let via = 'mouse.wheel';
    for (let i = 0; i < 12 && !stopped; i++) {
      await p.waitForTimeout(120);
      stopped = (await gap15()) > 100;
    }
    if (!stopped) {
      via = 'synthetic-wheel+scrollTop';
      await msgs15.evaluate((el) => {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true, cancelable: true }));
        el.scrollTop = Math.max(0, el.scrollTop - 400);
      });
      for (let i = 0; i < 12 && !stopped; i++) {
        await p.waitForTimeout(120);
        stopped = (await gap15()) > 100;
      }
    }
    // 回底悬浮钮出现（未钉底且内容可滚）→ 点击 → 贴底 + 按钮消失
    let btnShown = false;
    for (let i = 0; i < 10 && !btnShown; i++) {
      await p.waitForTimeout(120);
      btnShown = (await p.getByTestId('btn-scroll-bottom').count()) === 1;
    }
    await p.getByTestId('btn-scroll-bottom').click();
    let rePinned = false;
    for (let i = 0; i < 12 && !rePinned; i++) {
      await p.waitForTimeout(120);
      rePinned = (await gap15()) <= 16;
    }
    const btnGone = (await p.getByTestId('btn-scroll-bottom').count()) === 0;
    // 恢复钉底后：再等一帧新增量（点击时编号 +2，或末段 20 已到）仍贴底
    const segAtClick = await lastTxt();
    const m15 = /TS15第(\d+)段/.exec(segAtClick);
    const nAtClick = m15 ? Number(m15[1]) : 0;
    let nextFrame = false;
    for (let i = 0; i < 40 && !nextFrame; i++) {
      await p.waitForTimeout(120);
      const t = await lastTxt();
      const laterSeg = nAtClick > 0 && (t.includes(`TS15第${nAtClick + 2}段`) || t.includes('TS15第20段'));
      nextFrame = laterSeg && (await gap15()) <= 16;
    }
    // 等流自然收尾（不占用后续步骤的流式窗口；收尾帧 G2 强制贴底不回归）
    let fin15 = false;
    for (let i = 0; i < 80 && !fin15; i++) {
      await p.waitForTimeout(150);
      fin15 = (await p.getByTestId('btn-stop').count()) === 0 && (await lastTxt()).includes('TS15第20段');
    }
    rec.record('TS15-unpin-repin-bottom-btn',
      warmed && stopped && btnShown && rePinned && btnGone && nextFrame && fin15,
      `warmed=${warmed} gapBeforeWheel=${gapBeforeWheel} stopped=${stopped}(via=${via}) btn=${btnShown} rePinned=${rePinned} btnGone=${btnGone} followNextFrame=${nextFrame} finished=${fin15}`);
    await shot(p, 'tab-shell-11-stick-bottom.png');
    llmMode = 'single';
  }

  // ---------- TS7. 快捷键 Alt+Shift+S（toggle-squire）链路 ----------
  // 平台限制：CDP 合成键盘事件不进入浏览器加速键管道（实测 debug-kbd：真实注册的命令
  // 对合成按键无响应），物理按键无法自动化。改为两段等价验证：
  //  a) chrome.commands.getAll：toggle-squire 仍注册且绑定 Alt+Shift+S；
  //  b) 命令处理器的同款下游消息（SW → tabs.sendMessage ui.toggle）：面板收起→再唤起。
  const cmdInfo = await ctrl.evaluate(
    () => chrome.commands.getAll().then((all) => all.find((c) => c.name === 'toggle-squire')),
  );
  const cmdBound = cmdInfo?.shortcut === 'Alt+Shift+S' && !!cmdInfo?.description;
  let sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  if (!sw) {
    await ctrl.evaluate(() => chrome.runtime.sendMessage({ type: 'sw.wake' }).catch(() => undefined));
    await p.waitForTimeout(800);
    sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  }
  const sent = await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) return false;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'ui.toggle' });
      return true;
    } catch {
      return false;
    }
  });
  let collapsed = false;
  for (let i = 0; i < 10 && !collapsed; i++) {
    await p.waitForTimeout(200);
    collapsed = (await p.getByTestId('ps-panel').count()) === 0;
  }
  const ballBack = (await p.getByTestId('ps-ball').count()) === 1;
  const sent2 = await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) return false;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'ui.toggle' });
      return true;
    } catch {
      return false;
    }
  });
  let reopened = false;
  for (let i = 0; i < 10 && !reopened; i++) {
    await p.waitForTimeout(200);
    reopened = (await p.getByTestId('ps-panel').count()) === 1;
  }
  rec.record('TS7-toggle-squire-shortcut', cmdBound && sent && collapsed && ballBack && sent2 && reopened,
    `cmdBound=${cmdBound}(${cmdInfo?.shortcut ?? '未注册'}) sent=${sent}/${sent2} collapsed=${collapsed} ball=${ballBack} reopened=${reopened}`);
  await shot(p, 'tab-shell-03-final.png');

  // ---------- TS16. 卡片出生登记持久化（重载后防窜卡/防钉底） ----------
  // 三种形态：遗留孤儿（无任何出生信息）、出生会话A+锚点1（钉在时间线中段）、出生会话B（仅 sessionId 回退）。
  // 修复前：登记只在内存——重载后三张卡全部被收养进"当前打开的会话"并贴底（用户复发场景）。
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);
  {
    const n16 = Date.now();
    await writeTaskRecord(ctrl, {
      id: 't_qa_ts16_legacy', kind: 'bili', bvid: 'BV1TS16LEGACY', page: 1,
      title: 'TS16遗留孤儿卡', status: 'review',
      createdAt: n16 - 3000, updatedAt: n16, attempts: 1,
      noteBody: 'x', draftTags: [], draftLinks: [],
    });
    await writeTaskRecord(ctrl, {
      id: 't_qa_ts16_born', kind: 'bili', bvid: 'BV1TS16BORN', page: 1,
      title: 'TS16出生会话A卡', status: 'review',
      createdAt: n16 - 2000, updatedAt: n16, attempts: 1,
      noteBody: 'x', draftTags: [], draftLinks: [],
      cardBirthSessionId: 'tabshell-a', cardAnchor: 1,
    });
    await writeTaskRecord(ctrl, {
      id: 't_qa_ts16_other', kind: 'bili', bvid: 'BV1TS16OTHER', page: 1,
      title: 'TS16出生会话B卡', status: 'review',
      createdAt: n16 - 1000, updatedAt: n16, attempts: 1,
      noteBody: 'x', draftTags: [], draftLinks: [],
      sessionId: 'tabshell-b',
    });
    // 重载后面板回到会话A（显式设定，避免受套件前段活跃会话影响）
    await ctrl.evaluate(async () => {
      await chrome.storage.local.set({ 'ps.activeSessionId': 'tabshell-a' });
    });
    // F5：内容脚本内存登记清零，重播全靠持久化出生信息。
    // 刷新闪现修复：面板开着的 F5 会经 sessionStorage 镜像自动恢复展开（球隐藏）——直接等面板，兜底点球
    await p.reload({ waitUntil: 'load' });
    await p.waitForTimeout(1500);
    if ((await p.getByTestId('ps-panel').count()) !== 1) {
      await p.getByTestId('ps-ball').click();
      await p.getByTestId('ps-panel').waitFor({ timeout: 6000 });
    }
    await p.waitForTimeout(700);
    const cardsA = await p.getByTestId('task-card').evaluateAll((els) => els.map((e) => e.textContent ?? ''));
    const onlyBorn = cardsA.length === 1 && cardsA[0]?.includes('TS16出生会话A卡');
    // 锚点=1 且会话A有 3 条消息 → 卡片钉在时间线中段（后随消息节点），不是贴底
    const pinnedMid = await p
      .locator('.task-cards')
      .first()
      .evaluate((el) => !!el.nextElementSibling)
      .catch(() => false);
    const domSeq = await p
      .getByTestId('ps-messages')
      .evaluate((el) => [...el.children].map((c) => `${c.className || c.tagName}`).join(' | '))
      .catch((e) => 'seq失败:' + String(e).slice(0, 40));
    console.log('TS16 DOM序列:', domSeq);
    const bornRec = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.t.t_qa_ts16_born'))['ps.t.t_qa_ts16_born']);
    console.log('TS16 born记录:', JSON.stringify({ anchor: bornRec?.cardAnchor, birth: bornRec?.cardBirthSessionId, status: bornRec?.status, sid: bornRec?.sessionId }));    const badge3 = (await p.getByTestId('tab-tasks-badge').textContent().catch(() => '')) === '3';
    rec.record('TS16-reload-birth-session-only', onlyBorn && pinnedMid && badge3,
      `cards=${cardsA.length} onlyBorn=${onlyBorn} pinnedMid=${pinnedMid} badge3=${badge3}`);
    await shot(p, 'tab-shell-04-card-birth-a.png');

    // 新对话 → 收起重开（reseed）：修复前孤儿卡被收养进新会话贴底；修复后 0 张
    await p.getByTestId('btn-new-chat').click();
    await p.waitForTimeout(400);
    await p.getByTestId('btn-collapse').click();
    await p.waitForTimeout(400);
    await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 6000 });
    await p.waitForTimeout(700);
    const cardsNew = await p.getByTestId('task-card').count();
    const badgeNew = (await p.getByTestId('tab-tasks-badge').textContent().catch(() => '')) === '3';
    rec.record('TS16-new-chat-no-adoption', cardsNew === 0 && badgeNew,
      `newChatCards=${cardsNew}（应0） badge=${badgeNew}`);

    // 回出生会话A：重开面板重播 → A 卡钉回原位
    await p.getByTestId('tab-history').click();
    await p.locator('[data-testid="pane-history"] .session-item', { hasText: 'Tab壳会话A' }).click();
    await p.waitForTimeout(400);
    await p.getByTestId('btn-collapse').click();
    await p.waitForTimeout(400);
    await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 6000 });
    await p.waitForTimeout(700);
    const cardsBack = await p.getByTestId('task-card').evaluateAll((els) => els.map((e) => e.textContent ?? ''));
    const backBorn = cardsBack.length === 1 && cardsBack[0]?.includes('TS16出生会话A卡');
    rec.record('TS16-back-to-birth-session', backBorn, `cards=${cardsBack.length} backBorn=${backBorn}`);
    await shot(p, 'tab-shell-05-card-birth-back.png');
  }

  // ---- 清理 ----
  await clearTaskStorage(ctrl);
  await ctrl.evaluate(async (o) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...cur, llmBaseUrl: o.llmBaseUrl, llmApiKey: o.llmApiKey, llmModel: o.llmModel },
    });
  }, orig);
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
