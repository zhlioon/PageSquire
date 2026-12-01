// 1c Tab 壳验证 —— A3 迁移版（Tab 移除→layer 形态，业务断言保持；2026-11-18 验收 agent 改）：
//  TS1. 主界面=消息+输入；更多菜单开 tasks layer（卡列表+全屏钮）；顶栏标题开 history layer（会话行+当前高亮）
//  TS2. 待确认徽标语义：种 1 条 review 任务 → 更多按钮 has-pending 状态点 + 菜单计数；对话流就绪提醒卡（R4）；
//       对话「存进去」确认后状态点归零、终态定格卡留存
//  TS3. 「＋」弹出层三项可用（页面总结发送 / 引用面板打开 / 自定义表单展开；设置在更多菜单内）
//  TS4. 删除项不存在：btn-bili-convert / btn-pull-subtitle / session-bar 等旧入口计数=0；
//       设置入口 = 更多菜单 btn-settings（A3 形态）
//  TS5. history layer 切换会话生效（复用 scroll-memory 的多会话种子法）
//  TS6. note layer（画布）全屏覆盖 workspace；Esc/返回关闭（A3：无 Tab，origin 决定返回去向）
//  TS7. 浏览器级快捷键 Alt+Shift+S（toggle-squire）链路
//  TS8. tasks layer 卡片删除（R3+A3 确认弹层）：终态任务直接删——记录/索引出清、对话流卡片随之消失
//  TS9. D5 全状态整卡可点：running 卡 → 任务详情视图（阶段说明+停止+轨迹）；done 卡 → 结果视图；
//       球红点在仅有运行中任务时也亮（D6）
//  TS10. E2 返回 = 上一页：任务卡进 → 返回 → tasks layer；对话卡片进 → 返回 → 主界面
//  TS11. 1f F5 画布编辑保留（A3：层关闭重开）：编辑正文 → 关层 → 重开，正文与记录均保留
//  TS12. 1f F4 任务列表纯 createdAt 倒序：种不同 createdAt 任务验证卡序（最新在最上，不分状态分组）
//  TS13. 1g G1 键盘隔离：浮窗输入框聚焦按键（t/s/Ctrl+A）不冒泡到页面 document（计数=0）、
//        Ctrl+A 只全选浮窗内聚焦元素（页面选区不含页面文本）、Escape 自有快捷键仍工作
//  TS14. 1g G2 + 1h H1 流式贴底：大段流式（每帧 ~145px）期间与完成后，消息容器保持贴底（gap ≤16px）
//  TS15. 1h H1/H2 stick-to-bottom：流式中滚轮上滚 → 停跟（gap 增长 >100px）+ 回底
//        悬浮钮出现 → 点击 → 贴底 + 按钮消失 + 后续帧恢复跟随
//  TS16. 卡片出生登记持久化：种遗留孤儿/出生A(锚点1)/出生B 三张 review 卡 → F5 重载 →
//        仅出生A卡重播且钉在时间线中段；新对话收起重开 0 张；回出生会话A → A卡重播钉回原位
// LLM 走本地 mock；写入断言依赖测试库 REST（离线则按 failed 降级断言，状态点同样归零）。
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
  seedLlmProfile,
} from './lib.mjs';
import fs from 'node:fs';
import path from 'node:path';

const rec = makeRecorder('tab-shell');

// ---------- 本地 mock LLM（OpenAI 兼容 SSE） ----------
let llmMode = 'single';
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

// 测试库 REST 在线预检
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
  const orig = await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get(['ps.settings'])) ?? {};
    const s = cur['ps.settings'] ?? {};
    return { llmBaseUrl: s.llmBaseUrl, llmApiKey: s.llmApiKey, llmModel: s.llmModel };
  });
  await ctrl.evaluate(async ({ key, dir, port }) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': {
        ...cur['ps.settings'],
        restPort: port,
        restApiKey: key,
        noteDir: dir,
        autoExpand: false,
        previewBeforeWrite: true,
        sessionPerTab: false,
      },
    });
  }, { key: readRestApiKey(), dir: QA_DIR, port: readRestPort() });
  // 多模型改造适配：生效 LLM 配置由 active 档案派生（见 lib.seedLlmProfile），旧式 ps.settings 播种会被清 key
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: 'mock-key', model: 'mock-model' });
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
  // A3 无 Tab：主界面 = 无任何 layer 打开
  const layerOpen = (id) => p.getByTestId(id).evaluate((el) => el.classList.contains('layer')).catch(() => false);
  // 打开 tasks layer：更多菜单 → 笔记与任务
  const openTasks = async () => {
    await p.getByTestId('btn-menu').click();
    await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
    await p.getByTestId('btn-tasks').click();
    await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
  };
  // 稳健唤出：等球出现（最多 6s），超时转储 shadow 状态辅助定位
  const ensureBall = async () => {
    try {
      await p.getByTestId('ps-ball').waitFor({ timeout: 6000 });
    } catch {
      const st = await p.evaluate(() => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        return root ? [...root.children[1].children].map((x) => `${x.tagName}.${x.className}`) : null;
      });
      console.log('ensureBall 转储:', JSON.stringify(st));
      throw new Error('ps-ball 未出现: ' + JSON.stringify(st));
    }
  };
  const openHistory = async () => {
    await p.getByTestId('btn-history').click();
    await p.getByTestId('ps-history-layer').waitFor({ timeout: 3000 });
  };
  await ensureBall();
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(500);
  // 确定性关更多菜单（Esc 落空会直通收起浮窗，造成 flake）
  const closeMenu = async () => {
    if ((await p.getByTestId('ps-menu').count()) === 1) {
      await p.getByTestId('btn-menu').click();
      await p.waitForTimeout(250);
    }
  };

  // ---------- TS1. 主界面默认态 + tasks/history 层 ----------
  const anyLayer = await p.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return root?.querySelectorAll('.layer').length ?? 0;
  });
  const msgCount = await p.getByTestId('ps-messages').count();
  const inputCount = await p.getByTestId('ps-composer').count();
  const pendingHidden0 = !(await p.getByTestId('btn-menu').evaluate((el) => el.classList.contains('has-pending')));
  rec.record('TS1a-main-view-default',
    anyLayer === 0 && msgCount === 1 && inputCount === 1 && pendingHidden0,
    `layers=${anyLayer} messages=${msgCount} input=${inputCount} pendingDot=${!pendingHidden0}`);
  await openTasks();
  const doneCards = await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-status="done"]').count();
  const openNoteBtn = await p.getByTestId('btn-card-open-note').count();
  const layerText = await p.getByTestId('ps-tasks-layer').textContent();
  const fsBtn = await p.getByTestId('btn-tasks-fullscreen').count();
  rec.record('TS1b-tasks-layer-list',
    doneCards === 1 && openNoteBtn === 1 && fsBtn === 1 && layerText.includes('Tab壳已完成任务') && layerText.includes('.ps-qa'),
    `doneCards=${doneCards} openNote=${openNoteBtn} fullscreenBtn=${fsBtn} notePathInLayer=${layerText.includes('.ps-qa')}`);
  await p.keyboard.press('Escape'); // 关层回主界面
  await p.waitForTimeout(300);
  await openHistory();
  const sessRows = await p.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]').count();
  const activeRows = await p.locator('[data-testid="ps-history-layer"] [data-testid="history-item"].active').count();
  const newChatBtn = await p.getByTestId('btn-new-chat').count(); // A3：新对话在顶栏常驻（非历史层内）
  rec.record('TS1c-history-layer-sessions', sessRows === 2 && activeRows === 1 && newChatBtn === 1,
    `rows=${sessRows} active=${activeRows} topbarNewChat=${newChatBtn}`);
  await shot(p, 'tab-shell-01-history.png');
  await p.keyboard.press('Escape');
  await p.waitForTimeout(300);

  // ---------- TS4. 删除项不存在 + 设置入口在更多菜单 ----------
  const gone = {
    'btn-bili-convert': await p.getByTestId('btn-bili-convert').count(),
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
  // A3：设置入口 = 更多菜单内 btn-settings（顶栏不再有独立齿轮）
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  const menuSettings = await p.getByTestId('ps-menu').getByTestId('btn-settings').count();
  const allGone = Object.values(gone).every((n) => n === 0) && Object.values(goneCls).every((n) => n === 0);
  rec.record('TS4-legacy-entries-gone', allGone && menuSettings === 1,
    `testids=${JSON.stringify(gone)} classes=${JSON.stringify(goneCls)} menuSettings=${menuSettings}`);
  await closeMenu(); // 关菜单（btn-menu 再点切换，确定性）
  await p.waitForTimeout(200);

  // ---------- TS3. 「＋」弹出层三项 ----------
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
  const popButtons = await p.getByTestId('plus-pop').locator('button').allTextContents();
  const threeItems =
    popButtons.some((t) => t.includes('页面总结')) && popButtons.some((t) => t.includes('自定义指令')) && popButtons.some((t) => t.includes('引用管理')) && !popButtons.some((t) => t.includes('设置'));
  rec.record('TS3a-plus-pop-items', threeItems, `items=${JSON.stringify(popButtons)}`);
  // 页面总结：点击即发送（mock LLM 回复；断言用户消息与回复落会话）
  await p.getByTestId('plus-pop').getByText('页面总结', { exact: true }).click();
  let sumUser = false;
  for (let i = 0; i < 40 && !sumUser; i++) {
    await p.waitForTimeout(300);
    sumUser = await p.locator('.question-wrap .question', { hasText: '请总结这个页面的核心内容' }).count() > 0;
  }
  let sumReply = null;
  for (let i = 0; i < 40 && !(sumReply > 0); i++) {
    await p.waitForTimeout(300);
    sumReply = await p.locator('article.answer .answer-content', { hasText: 'TS3总结回复' }).count().catch(() => 0);
  }
  const popClosed = (await p.getByTestId('plus-pop').count()) === 0;
  rec.record('TS3b-summarize-sends', sumUser && sumReply === 1 && popClosed,
    `userMsg=${sumUser} reply=${sumReply} popClosed=${popClosed}`);
  // 自定义指令：展开 cmd-form 小表单
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-custom-cmd').click();
  await p.waitForTimeout(200);
  const cmdForm = await p.locator('.cmd-form').count();
  const cmdLabelInput = await p.locator('.cmd-form input').count();
  rec.record('TS3c-custom-cmd-form', cmdForm === 1 && cmdLabelInput === 1, `form=${cmdForm} input=${cmdLabelInput}`);
  await p.locator('.cmd-form .secondary').first().click(); // 取消收起
  // 引用管理：打开 sources 层
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-sources').click();
  await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 3000 });
  const srcOpen = await p.getByTestId('ps-sources-drawer').count();
  rec.record('TS3d-sources-layer-opens', srcOpen === 1, `layer=${srcOpen}`);
  await p.keyboard.press('Escape'); // 返回关闭
  await p.waitForTimeout(200);

  // ---------- TS5. history layer 切换会话生效 ----------
  await openHistory();
  await p.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]', { hasText: 'Tab壳会话B' }).click();
  await p.waitForTimeout(500);
  const bMsg = await p.locator('.question-wrap .question', { hasText: 'TS5-B-第1条' }).count();
  const activeId = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId']);
  const layerGone5 = (await p.getByTestId('ps-history-layer').count()) === 0; // 选中即回主对话
  rec.record('TS5-switch-session', bMsg >= 1 && activeId === SESS_B && layerGone5,
    `backOnMain=${layerGone5} bMsg=${bMsg} activeId=${activeId}`);

  // ---------- TS2a + TS6. 种 review 任务 → 状态点+计数；note layer 覆盖 workspace；Esc 返回去向 ----------
  await writeTaskRecord(ctrl, {
    id: TASK_REV, kind: 'chat', bvid: '', page: 1,
    title: 'Tab壳徽标任务', status: 'review',
    createdAt: Date.now() - 2000, updatedAt: Date.now() - 1000, attempts: 1,
    sourceUrl: 'https://example.com/qa-tabshell',
    noteBody: REV_BODY, draftTags: ['Tab壳'], draftLinks: [],
  });
  await p.waitForTimeout(600); // storage 事件驱动状态点/列表刷新
  const pending1 = await p.getByTestId('btn-menu').evaluate((el) => el.classList.contains('has-pending'));
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  const menuCount1 = await p.getByTestId('ps-menu').locator('.menu-count').innerText();
  await closeMenu();
  await p.waitForTimeout(200);
  rec.record('TS2a-pending-dot-and-count', pending1 && menuCount1.trim() === '1',
    `hasPending=${pending1} menuCount="${menuCount1.trim()}"`);
  // R4：就绪任务在对话流出现提醒卡片；运行中任务不渲染
  const readyCards = await p.locator('[data-testid="task-card"][data-status="review"]').count();
  const runningCards = await p.getByTestId('task-card').evaluateAll(
    (els) =>
      els.filter((el) =>
        ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'].includes(el.dataset.status),
      ).length,
  );
  rec.record('TS2a2-ready-card-in-chat', readyCards === 1 && runningCards === 0,
    `readyCard=${readyCards} runningCards=${runningCards}`);
  await openTasks();
  await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-status="review"]').first().click();
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  // A3：note layer = workspace 内全屏覆盖层；顶栏仍可见
  const headerBox = await p.getByTestId('ps-header').boundingBox();
  const drawerBox = await p.getByTestId('ps-review-drawer').boundingBox();
  const coversWorkspace = !!headerBox && !!drawerBox && drawerBox.y >= headerBox.y + headerBox.height - 1;
  // Esc（origin=task-row）→ 回 tasks layer
  await p.keyboard.press('Escape');
  await p.waitForTimeout(300);
  const backToTasks6 = (await p.getByTestId('ps-tasks-layer').count()) === 1;
  const drawerGone6 = (await p.getByTestId('ps-review-drawer').count()) === 0;
  rec.record('TS6-note-layer-and-esc-back', coversWorkspace && backToTasks6 && drawerGone6,
    `coversWorkspace=${coversWorkspace} escBackToTasks=${backToTasks6} drawerGone=${drawerGone6}`);
  await shot(p, 'tab-shell-02-note-layer.png');
  await p.keyboard.press('Escape'); // 回主界面
  await p.waitForTimeout(300);

  // ---------- TS10. E2 返回 = 上一页：任务卡进 → 返回 → tasks layer；对话卡片进 → 返回 → 主界面 ----------
  await openTasks();
  await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-status="review"]').first().click();
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  await p.getByTestId('btn-review-close').click();
  await p.waitForTimeout(300);
  const backOnTasks = (await p.getByTestId('ps-tasks-layer').count()) === 1;
  const drawerGoneA = (await p.getByTestId('ps-review-drawer').count()) === 0;
  rec.record('TS10a-return-to-tasks-layer', backOnTasks && drawerGoneA,
    `tasksLayer=${backOnTasks} drawerGone=${drawerGoneA}`);
  // 对话卡片（就绪卡）进画布 → 返回 → 主界面
  await p.keyboard.press('Escape'); // 关 tasks layer 回主界面
  await p.waitForTimeout(300);
  await p.locator('[data-testid="task-card"][data-status="review"]').first().click();
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  await p.getByTestId('btn-review-close').click();
  await p.waitForTimeout(300);
  const anyLayer10 = await p.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return root?.querySelectorAll('.layer').length ?? 0;
  });
  const drawerGoneB = (await p.getByTestId('ps-review-drawer').count()) === 0;
  rec.record('TS10b-return-to-chat', anyLayer10 === 0 && drawerGoneB,
    `layers=${anyLayer10} drawerGone=${drawerGoneB}`);
  await shot(p, 'tab-shell-07-return-origin.png');

  // ---------- TS11. 画布编辑保留（层关闭重开；useNoteDraft 防抖落盘 → 记录恢复） ----------
  await p.locator('[data-testid="task-card"][data-status="review"]').first().click();
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  await p.getByTestId('review-body').fill(REV_BODY + '\nTS11编辑增量');
  await p.waitForTimeout(700); // 400ms 防抖落盘
  await p.getByTestId('btn-review-close').click(); // 关层
  await p.waitForTimeout(300);
  const drawerHidden11 = (await p.getByTestId('ps-review-drawer').count()) === 0;
  await p.locator('[data-testid="task-card"][data-status="review"]').first().click(); // 重开
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  const v11 = await p.getByTestId('review-body').inputValue();
  const rec11 = (await readTasksMap(ctrl))[TASK_REV];
  rec.record('TS11-canvas-keeps-edit-across-reopen',
    drawerHidden11 && v11.includes('TS11编辑增量') && !!rec11?.noteBody?.includes('TS11编辑增量'),
    `hidden=${drawerHidden11} bodyKept=${v11.includes('TS11编辑增量')} recordKept=${!!rec11?.noteBody?.includes('TS11编辑增量')}`);
  await shot(p, 'tab-shell-08-canvas-keep.png');
  await p.getByTestId('btn-review-close').click();
  await p.waitForTimeout(300);

  // ---------- TS2b. 对话「存进去」确认 → 任务终结 → 状态点归零 ----------
  await p.getByTestId('ps-composer').fill('存进去');
  await p.keyboard.press('Enter');
  let t2 = null;
  for (let i = 0; i < 30; i++) {
    await p.waitForTimeout(500);
    t2 = (await readTasksMap(ctrl))[TASK_REV];
    if (t2 && (t2.status === 'done' || t2.status === 'failed')) break;
  }
  await p.waitForTimeout(600); // 等 storage 事件驱动状态点/卡片定格渲染
  const pendingAfter = await p.getByTestId('btn-menu').evaluate((el) => el.classList.contains('has-pending'));
  let vaultOk = false;
  if (t2?.status === 'done' && t2.notePath) {
    try {
      vaultOk = fs.readFileSync(path.join(VAULT, t2.notePath), 'utf8').includes(REV_BODY.slice(0, 8));
    } catch { /* 文件不存在 */ }
  }
  const termOk = t2?.status === 'done' || t2?.status === 'failed';
  const frozenCard = await p.getByTestId('task-card').count();
  const pass = termOk && !pendingAfter && frozenCard >= 1 && (restOk ? t2?.status === 'done' && vaultOk : true);
  rec.record('TS2b-confirm-clears-pending-dot', pass,
    `status=${t2?.status} notePath=${t2?.notePath ?? ''} vault=${vaultOk} pendingAfter=${pendingAfter} frozenCard=${frozenCard} rest=${restOk ? 'online' : 'offline降级'}`);

  // ---------- TS8. tasks layer 卡片删除（终态直接删，A3 确认弹层） ----------
  await openTasks();
  const rowSel = '[data-testid="ps-tasks-layer"] [data-testid="task-card"]';
  const rowsBefore = await p.locator(rowSel).count();
  const recsBefore = Object.keys(await readTasksMap(ctrl)).length;
  await p.locator(rowSel).first().locator('> .task-delete').click();
  await p.getByTestId('ask-confirm-overlay').waitFor({ timeout: 3000 });
  await shot(p, 'tab-shell-04-task-delete-confirm.png');
  await p.getByTestId('ask-confirm-ok').click();
  let delOk = false;
  let rowsAfter = rowsBefore;
  for (let i = 0; i < 20 && !delOk; i++) {
    await p.waitForTimeout(300);
    rowsAfter = await p.locator(rowSel).count();
    delOk =
      rowsAfter === rowsBefore - 1 && Object.keys(await readTasksMap(ctrl)).length === recsBefore - 1;
  }
  // 确定性回主界面：点层顶「返回对话」，再确认无任何 layer（Esc 可能被卡片/确认弹层焦点吃掉）
  await p.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click();
  for (let i = 0; i < 10; i++) {
    await p.waitForTimeout(150);
    if ((await p.evaluate(() => document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelectorAll('.layer').length ?? 0)) === 0) break;
  }
  await p.waitForTimeout(300);
  const chatCardsAfterDel = await p.getByTestId('task-card').count();
  rec.record('TS8-task-card-delete', delOk && chatCardsAfterDel === 0,
    `rows=${rowsBefore}→${rowsAfter} recs=${recsBefore}→${Object.keys(await readTasksMap(ctrl)).length} chatCards=${chatCardsAfterDel}`);
  await shot(p, 'tab-shell-04-task-delete.png');

  // ---------- TS9. D5 全状态整卡可点：running 卡 → 详情视图；done 卡 → 结果视图 ----------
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
  await openTasks();
  await p.locator(`[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="${TASK_RUN}"]`).click();
  await p.getByTestId('rev-running').waitFor({ timeout: 4000 });
  const runViewText = await p.getByTestId('rev-running').textContent();
  const runStopBtn = await p.getByTestId('btn-canvas-stop').count();
  rec.record('TS9a-running-card-detail-view',
    runViewText.includes('转写中') && runStopBtn === 1 && runViewText.includes('入队') && runViewText.includes('轨迹'),
    `stage=${runViewText.includes('转写中')} stop=${runStopBtn} trail=${runViewText.includes('入队')}`);
  await shot(p, 'tab-shell-05-running-detail.png');
  await p.getByTestId('btn-review-close').click();
  await p.waitForTimeout(300);
  // 球红点=运行中也亮（D6）：收起面板后仅剩运行中任务 → 红点出现
  await p.keyboard.press('Escape'); // 关 tasks layer
  await p.waitForTimeout(200);
  await p.getByTestId('btn-collapse').click();
  await p.waitForTimeout(400);
  const dotRunning = await p.getByTestId('ball-dot').count();
  await ensureBall();
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  // done 卡 → 结果视图（notePath + 打开笔记 + 轨迹）
  await openTasks();
  await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="t_qa_tab_done"]').click();
  await p.getByTestId('rev-done').waitFor({ timeout: 4000 });
  const doneViewText = await p.getByTestId('rev-done').textContent();
  const doneOpenNote = await p.getByTestId('rev-done').getByTestId('btn-open-note').count();
  rec.record('TS9b-done-card-result-view', doneViewText.includes('.ps-qa') && doneOpenNote === 1 && dotRunning === 1,
    `path=${doneViewText.includes('.ps-qa')} openNote=${doneOpenNote} dotWhileRunning=${dotRunning}`);
  await shot(p, 'tab-shell-06-done-result.png');
  await p.getByTestId('btn-review-close').click();
  await p.waitForTimeout(300);
  await p.keyboard.press('Escape');
  await p.waitForTimeout(200);
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);

  // ---------- TS12. 任务列表纯 createdAt 倒序 ----------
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
    await p.waitForTimeout(600);
    await openTasks();
    const ids12 = await p
      .locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"]')
      .evaluateAll((els) => els.map((e) => e.dataset.taskId));
    const iNew = ids12.indexOf('t_qa_ts12_new');
    const iMid = ids12.indexOf('t_qa_ts12_mid');
    const iOld = ids12.indexOf('t_qa_ts12_old');
    rec.record('TS12-task-list-desc-order',
      iNew > -1 && iMid > iNew && iOld > iMid,
      `order=${JSON.stringify(ids12)}`);
    await p.keyboard.press('Escape');
    await clearTaskStorage(ctrl);
    await p.waitForTimeout(300);
  }

  // ---------- TS13. 1g G1 键盘隔离 ----------
  {
    await p.bringToFront();
    await p.evaluate(() => {
      window.__kbd = { keydown: 0, keyup: 0, keypress: 0 };
      for (const t of ['keydown', 'keyup', 'keypress']) {
        document.addEventListener(t, () => window.__kbd[t]++);
      }
    });
    await p.waitForTimeout(200);
    const inp = p.getByTestId('ps-composer');
    await inp.fill('TS13选中测文本');
    await p.keyboard.press('t');
    await p.keyboard.press('s');
    await p.keyboard.press('Control+a');
    const counts = await p.evaluate(() => window.__kbd);
    const sel = await inp.evaluate((el) => ({ s: el.selectionStart, e: el.selectionEnd, len: el.value.length }));
    const pageSel = await p.evaluate(() => String(document.getSelection() ?? ''));
    const pageSelClean = !pageSel.includes('Example Domain') && !pageSel.includes('illustrative');
    await p.keyboard.press('Escape');
    let panelGone13 = false;
    for (let i = 0; i < 10 && !panelGone13; i++) {
      await p.waitForTimeout(150);
      panelGone13 = (await p.getByTestId('ps-panel').count()) === 0;
    }
    const countsAfterEsc = await p.evaluate(() => window.__kbd);
    await ensureBall();
  await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
    await p.waitForTimeout(300);
    rec.record('TS13-keyboard-isolation',
      counts.keydown === 0 && sel.s === 0 && sel.e === sel.len && pageSelClean &&
        panelGone13 && countsAfterEsc.keydown === 0,
      `keydown=${counts.keydown} keyup=${counts.keyup} keypress=${counts.keypress} sel=${sel.s}-${sel.e}/${sel.len} pageSelClean=${pageSelClean} escCollapsed=${panelGone13} escBubbleCount=${countsAfterEsc.keydown}`);
    await shot(p, 'tab-shell-09-kbd-isolation.png');
  }

  // ---------- TS14. 流式贴底：大段帧期间与完成后保持贴底 ----------
  {
    llmMode = 'stream14';
    const msgs14 = p.getByTestId('ps-messages');
    const bottomGap = () =>
      msgs14.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    const lastTxt = () =>
      p.locator('article.answer .answer-content').last().evaluate((el) => el.textContent ?? '').catch(() => '');
    await p.getByTestId('ps-composer').fill('TS14流式贴底问题');
    await p.getByTestId('btn-send').click();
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
    let finished14 = false;
    for (let i = 0; i < 80 && !finished14; i++) {
      await p.waitForTimeout(150);
      const stopGone = (await p.getByTestId('btn-stop').count()) === 0;
      finished14 = stopGone && (await lastTxt()).includes('TS14第12段');
    }
    await p.waitForTimeout(400);
    const gapAfter = await bottomGap();
    const scrollable14 = await msgs14.evaluate((el) => el.scrollHeight > el.clientHeight);
    rec.record('TS14-stream-finish-stick-bottom',
      midOk && finished14 && scrollable14 && gapAfter <= 16 && frameH > 60,
      `midStick=${midOk} frameH=${frameH}px(>60 即覆盖旧48px守卫形态) finished=${finished14} scrollable=${scrollable14} gapAfter=${gapAfter}`);
    await shot(p, 'tab-shell-10-stream-bottom.png');
    llmMode = 'single';
  }

  // ---------- TS15. stick-to-bottom：上滚停跟 + 回底钮；点击回底后恢复跟随 ----------
  {
    llmMode = 'stream15';
    const msgs15 = p.getByTestId('ps-messages');
    const gap15 = () => msgs15.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    const lastTxt = () =>
      p.locator('article.answer .answer-content').last().evaluate((el) => el.textContent ?? '').catch(() => '');
    await p.getByTestId('ps-composer').fill('TS15停跟与回底');
    await p.getByTestId('btn-send').click();
    let warmed = false;
    for (let i = 0; i < 60 && !warmed; i++) {
      await p.waitForTimeout(120);
      warmed = (await lastTxt()).includes('TS15第2段') && (await gap15()) <= 16;
    }
    const gapBeforeWheel = await gap15();
    await msgs15.hover();
    await p.mouse.wheel(0, -400);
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
    await ctrl.evaluate(async () => {
      await chrome.storage.local.set({ 'ps.activeSessionId': 'tabshell-a' });
    });
    await p.reload({ waitUntil: 'load' });
    await p.waitForTimeout(1500);
    if ((await p.getByTestId('ps-panel').count()) !== 1) {
      await ensureBall();
  await p.getByTestId('ps-ball').click();
      await p.getByTestId('ps-panel').waitFor({ timeout: 6000 });
    }
    await p.waitForTimeout(700);
    const cardsA = await p.getByTestId('task-card').evaluateAll((els) => els.map((e) => e.textContent ?? ''));
    const onlyBorn = cardsA.length === 1 && cardsA[0]?.includes('TS16出生会话A卡');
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
    console.log('TS16 born记录:', JSON.stringify({ anchor: bornRec?.cardAnchor, birth: bornRec?.cardBirthSessionId, status: bornRec?.status, sid: bornRec?.sessionId }));
    // 徽标语义迁移：3 条 review → 菜单计数=3（tab-tasks-badge 已不存在）
    await p.getByTestId('btn-menu').click();
    await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
    const menuCount3 = await p.getByTestId('ps-menu').locator('.menu-count').innerText().catch(() => '');
    await closeMenu();
    const badge3 = menuCount3.trim() === '3';
    rec.record('TS16-reload-birth-session-only', onlyBorn && pinnedMid && badge3,
      `cards=${cardsA.length} onlyBorn=${onlyBorn} pinnedMid=${pinnedMid} menuCount3=${menuCount3.trim()}`);
    await shot(p, 'tab-shell-04-card-birth-a.png');

    // 新对话 → 收起重开（reseed）：孤儿卡不被收养
    await p.getByTestId('btn-new-chat').click();
    await p.waitForTimeout(400);
    await p.getByTestId('btn-collapse').click();
    await p.waitForTimeout(400);
    await ensureBall();
  await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 6000 });
    await p.waitForTimeout(700);
    const cardsNew = await p.getByTestId('task-card').count();
    await p.getByTestId('btn-menu').click();
    await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
    const menuCountNew = await p.getByTestId('ps-menu').locator('.menu-count').innerText().catch(() => '');
    await closeMenu();
    const badgeNew = menuCountNew.trim() === '3';
    rec.record('TS16-new-chat-no-adoption', cardsNew === 0 && badgeNew,
      `newChatCards=${cardsNew}（应0） menuCount=${menuCountNew.trim()}`);

    // 回出生会话A：重开面板重播 → A 卡钉回原位
    await openHistory();
    await p.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]', { hasText: 'Tab壳会话A' }).click();
    await p.waitForTimeout(400);
    await p.getByTestId('btn-collapse').click();
    await p.waitForTimeout(400);
    await ensureBall();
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
