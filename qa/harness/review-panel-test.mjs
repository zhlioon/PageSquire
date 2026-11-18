// A 方案验证：浮窗内审阅待确认笔记 + 通知直达链路（1b 适配：入口改走「任务」Tab；1c 画布=唯一形态）
//  T1. 有 review 任务 → 任务 Tab 徽标计数；收起态由悬浮球红点承担提醒
//  T2. 任务 Tab 行点开 → 编辑器正文/标签就位
//  T3. 编辑草稿防抖落盘到任务记录（跨入口接力）
//  T4. 确认写入 → done 结果页 + 测试库真实落盘（frontmatter/tags/编辑正文）+ 徽标计数回落
//  T5. ui.openReview 直达（通知点击后 SW 发出的同款消息）：收起态唤起浮窗并展开指定任务
//  T6. Escape 逐层关闭：关画布不关面板
//  T7. 回落深链 popup.html?task=<id>：任务台自动展开该任务编辑器
//  T8. R6 画布「存入 Obsidian」按钮直存（沿用画布草稿）；成功后画布关闭回上一页（E2：任务行进→任务 Tab）+ 定格卡（R5/R4）
//  T9. E3 画布头部结构：.rev-head 独立块内标题区/提示行纵向堆叠（提示行 static 定位，不遮标题）
import fs from 'node:fs';
import path from 'node:path';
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

const rec = makeRecorder('review-panel');

// 测试库 REST 在线预检（T4 依赖；离线则该项记 SKIP）
let restOk = false;
try {
  const res = await fetch(`http://127.0.0.1:${readRestPort()}/`, {
    headers: { Authorization: `Bearer ${readRestApiKey()}` },
  });
  restOk = res.ok;
} catch { /* offline */ }
console.log(`vault REST ${readRestPort()}: ${restOk ? 'online' : 'OFFLINE（T4 将记 SKIP）'}`);

const TASK1 = 't_qa_rev_panel1'; // bili：T1-T4 主角
const TASK2 = 't_qa_rev_panel2'; // chat：T5 直达主角
const BODY1 = 'QA-REVIEW-BODY 首段要点。\n\n## 小节\n\n- 要点一\n- 要点二';
const EDIT1 = 'QA-REVIEW-EDITED 编辑后正文。';

const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---- 前置：归一化 UI 状态（防遗留），种 2 条 review 任务 ----
  // T8 卡片定格核验依赖旧「跨标签页会话延续」语义（新标签页接续种子 active 会话 rev-panel-s）——
  // 会话绑定标签页默认开（c601c12）会让新标签页空白 → 显式关闭维持原语义
  const sptKeep = process.env.PS_SPT_KEEP === '1';
  await ctrl.evaluate(async ({ port, key, dir, sptKeep }) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': { ...cur, autoExpand: false, sessionPerTab: sptKeep ? true : false, restPort: port, restApiKey: key, noteDir: dir },
    });
  }, { port: readRestPort(), key: readRestApiKey(), dir: QA_DIR, sptKeep });
  await clearTaskStorage(ctrl);
  // 会话上下文：卡片出生登记持久化后，无会话关联的 review 任务不再进对话流——
  // 种一条活跃会话并让任务带上 sessionId（对齐真实链路：对话/快捷键入队都记录会话）
  await writeSessionRecord(ctrl, {
    id: 'rev-panel-s', title: '审阅链路会话', createdAt: Date.now() - 5000, updatedAt: Date.now() - 1000,
    messages: [{ role: 'user', content: '审阅前置消息', ts: Date.now() - 4000 }],
  });
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.activeSessionId': 'rev-panel-s' });
  });
  const now = Date.now();
  await writeTaskRecord(ctrl, {
    id: TASK1, kind: 'bili', bvid: 'BV1QAReview000', page: 1,
    title: 'QA审阅链路-浮窗确认', status: 'review',
    createdAt: now - 2000, updatedAt: now - 1000, attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1QAReview000',
    noteBody: BODY1, draftTags: ['测试标签A', '浮窗审阅'], draftLinks: [],
    sessionId: 'rev-panel-s',
  });
  await writeTaskRecord(ctrl, {
    id: TASK2, kind: 'chat', bvid: '', page: 1,
    title: 'QA审阅链路-归档直达', status: 'review',
    createdAt: now - 1000, updatedAt: now, attempts: 1,
    sourceUrl: 'https://example.com/qa-chat',
    noteBody: 'QA-CHAT-ARCHIVE 归档正文，供直达用。', draftTags: ['归档'], draftLinks: [],
    sessionId: 'rev-panel-s',
  });

  // ---------- T1. 任务 Tab 徽标 + 待确认行（1b：原 session-bar「待确认 N」chip 已删） ----------
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  const dot0 = await p.getByTestId('ball-dot').count();
  const panel0 = await p.getByTestId('ps-panel').count();
  rec.record('T1a-collapsed-ball-dot', dot0 === 1 && panel0 === 0,
    `collapsed dot=${dot0} panel=${panel0}（收起态由悬浮球红点承担提醒）`);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 5000 });
  const badgeText = await p.getByTestId('ps-menu').locator('.menu-count').innerText();
  await p.getByTestId('btn-menu').click(); // 确定性关菜单
  await p.waitForTimeout(200);
  rec.record('T1b-menu-count', badgeText.trim() === '2', `menuCount="${badgeText}"`);
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 5000 });
  await p.getByTestId('btn-tasks').click();
  await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
  const rows = await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-status="review"]').count();
  rec.record('T1c-task-rows', rows === 2, `review rows=${rows}`);
  await shot(p, 'review-panel-01-tasks-tab.png');

  // ---------- T2. 待确认行点开 → 编辑器就位 ----------
  // 1f F4：列表纯 createdAt 倒序——TASK2（较新）现在是首行，按 task-id 点 TASK1
  await p.locator(`[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="${TASK1}"]`).click();
  const body = p.getByTestId('review-body');
  await body.waitFor({ timeout: 5000 });
  const v2 = await body.inputValue();
  const tags2 = await p.getByTestId('review-tags').inputValue();
  rec.record('T2-editor-filled', v2.includes('QA-REVIEW-BODY') && tags2.includes('测试标签A'),
    `body=${v2.slice(0, 24)}… tags="${tags2}"`);
  await shot(p, 'review-panel-02-editor.png');

  // ---------- T9. E3 画布头部：标题区与提示行为独立块纵向堆叠（互不侵占、超长不遮标题） ----------
  const revHead = p.locator('[data-testid="review-editor"] .rev-head');
  const headCount = await revHead.count();
  const titleInHead = await revHead.locator('.rev-title').count();
  // A3：review 态提示行类名为 note-state ok（failed/writing 态才是 .rev-hint）——按 testid 定位
  const hintInHead = await revHead.locator('[data-testid="rev-hint"]').count();
  const hintDisplay = await revHead.locator('[data-testid="rev-hint"]').evaluate((el) => getComputedStyle(el).position);
  rec.record('T9-canvas-head-stacked',
    headCount === 1 && titleInHead === 1 && hintInHead === 1 && hintDisplay === 'static',
    `head=${headCount} title=${titleInHead} hint=${hintInHead} hintPosition=${hintDisplay}`);

  // ---------- T3. 编辑草稿防抖落盘 ----------
  await body.fill(BODY1 + '\n\n' + EDIT1);
  await p.waitForTimeout(900); // 防抖 400ms + storage 往返
  const after = (await readTasksMap(ctrl))[TASK1];
  rec.record('T3-draft-persisted', !!after?.noteBody?.includes(EDIT1),
    `record noteBody contains EDIT1=${!!after?.noteBody?.includes(EDIT1)}`);

  // ---------- T4. 确认写入 → done 结果页 + 测试库落盘 + 计数回落 ----------
  if (!restOk) {
    rec.record('T4-confirm-write', true, 'SKIP：测试库 REST 离线（前置缺 Obsidian@' + readRestPort() + '）');
  } else {
    // 1a 起画布无确认按钮：关闭审阅画布，经对话指令写入（草稿已在 T3 防抖落盘）。
    // 套件种了两条 review 任务，而「存进去」默认选 createdAt 最新（=TASK2）——
    // 用《标题》指名 TASK1，顺带覆盖标题选中路径
    for (let i = 0; i < 3 && (await p.getByTestId('ps-review-drawer').count()) > 0; i++) {
      await p.getByTestId('btn-review-close').click();
      await p.waitForTimeout(250);
    }
    // A3：note layer 已由 btn-review-close 关闭（origin=task-row → 回 tasks layer）；关层回主界面
    if ((await p.getByTestId('ps-tasks-layer').count()) === 1) {
      await p.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click();
      await p.waitForTimeout(250);
    }
    await p.locator('[data-testid=ps-composer]').fill('存进去《浮窗确认》');
    await p.keyboard.press('Enter');
    await p.waitForTimeout(1500);
    let doneTask = null;
    for (let i = 0; i < 20 && !doneTask?.notePath; i++) {
      doneTask = (await readTasksMap(ctrl))[TASK1];
      if (doneTask?.status !== 'done') {
        await p.waitForTimeout(800);
        doneTask = (await readTasksMap(ctrl))[TASK1];
      }
    }
    const pathOk = !!doneTask?.notePath && doneTask.status === 'done';
    let noteOk = false;
    let fmOk = false;
    if (pathOk) {
      const f = path.join(VAULT, doneTask.notePath);
      try {
        const md = fs.readFileSync(f, 'utf8');
        noteOk = md.includes(EDIT1) && md.includes('QA-REVIEW-BODY');
        fmOk = md.startsWith('---') && md.includes('title:') && md.includes('source_type: bilibili') && md.includes('测试标签A');
      } catch { /* 文件不存在 */ }
    }
    rec.record('T4a-done-with-path', pathOk, `status=${doneTask?.status} notePath=${doneTask?.notePath ?? ''}`);
    rec.record('T4b-note-in-vault', noteOk && fmOk, `edit-in-note=${noteOk} frontmatter=${fmOk}`);
    await p.waitForTimeout(600);
    // 1b：入口计数回落断言迁移到任务 Tab 徽标（badge 常驻 header，任何 Tab 下都可读）
    await p.getByTestId('btn-menu').click();
    await p.getByTestId('ps-menu').waitFor({ timeout: 5000 });
    const badgeAfterText = await p.getByTestId('ps-menu').locator('.menu-count').innerText().catch(() => '');
    await p.getByTestId('btn-menu').click();
    await p.waitForTimeout(200);
    rec.record('T4c-count-falls-back', badgeAfterText.trim() === '1', `menuCount="${badgeAfterText}"`);
    await shot(p, 'review-panel-03-after-confirm.png');
  }

  // ---------- T5. ui.openReview 直达（通知点击后的同款消息路径） ----------
  // 逐层关画布（编辑器→列表→关；1b 起画布让位 header，但仍先收干净再收起面板）
  for (let i = 0; i < 3 && (await p.getByTestId('ps-review-drawer').count()) > 0; i++) {
    await p.getByTestId('btn-review-close').click();
    await p.waitForTimeout(250);
  }
  await p.getByTestId('btn-collapse').click();
  await p.waitForTimeout(400);
  const collapsed = (await p.getByTestId('ps-panel').count()) === 0;
  // 从 SW 上下文发消息（与 SW openTaskReview 完全同源：活动 tab → ui.show → ui.openReview；
  // options 页无 tabs 权限，查不到非 host 白名单页的 tab）
  let sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  if (!sw) {
    // SW 已被 idle 回收：经扩展页唤醒后重新定位 worker
    await ctrl.evaluate(() => chrome.runtime.sendMessage({ type: 'sw.wake' }).catch(() => undefined));
    await p.waitForTimeout(800);
    sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  }
  const sent = await sw.evaluate(async (taskId) => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) return false;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'ui.show' });
    } catch { /* ignore */ }
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'ui.openReview', taskId });
      return true;
    } catch {
      return false;
    }
  }, TASK2);
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.getByTestId('review-body').waitFor({ timeout: 5000 });
  const v5 = await p.getByTestId('review-body').inputValue();
  rec.record('T5-openReview-direct', collapsed && sent && v5.includes('QA-CHAT-ARCHIVE'),
    `collapsed=${collapsed} sent=${sent} body=${v5.slice(0, 20)}…`);
  await shot(p, 'review-panel-04-openReview-direct.png');

  // ---------- T6. Escape 关抽屉不关面板 ----------
  await p.keyboard.press('Escape');
  await p.waitForTimeout(300);
  const drawerGone = (await p.getByTestId('ps-review-drawer').count()) === 0;
  const panelAlive = (await p.getByTestId('ps-panel').count()) === 1;
  rec.record('T6-escape-closes-drawer-only', drawerGone && panelAlive,
    `drawerGone=${drawerGone} panelAlive=${panelAlive}`);

  // ---------- T7. 回落深链：popup.html?task= 自动展开编辑器 ----------
  const pop = await openExtPage(ctx, extId, `popup.html?task=${TASK2}`);
  await pop.getByTestId('review-editor').waitFor({ timeout: 8000 });
  const v7 = await pop.getByTestId('review-body').inputValue();
  rec.record('T7-deeplink-popup', v7.includes('QA-CHAT-ARCHIVE'), `popup body=${v7.slice(0, 20)}…`);
  await shot(pop, 'review-panel-05-deeplink-popup.png');

  // ---------- T8. R6 画布「存入 Obsidian」按钮：沿用画布草稿写入，成功后画布关闭直达对话 ----------
  if (!restOk) {
    rec.record('T8-canvas-confirm-write', true, 'SKIP：测试库 REST 离线');
  } else {
    await p.getByTestId('btn-menu').click();
    await p.getByTestId('ps-menu').waitFor({ timeout: 5000 });
    await p.getByTestId('btn-tasks').click();
    await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
    await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-status="review"]').first().click();
    await p.getByTestId('review-body').waitFor({ timeout: 5000 });
    await p.getByTestId('btn-confirm-write').click();
    let t8 = null;
    for (let i = 0; i < 30; i++) {
      await p.waitForTimeout(600);
      t8 = (await readTasksMap(ctrl))[TASK2];
      if (t8 && (t8.status === 'done' || t8.status === 'failed')) break;
    }
    await p.waitForTimeout(400); // 等 storage 事件驱动画布关闭与卡片定格
    const drawerClosed = (await p.getByTestId('ps-review-drawer').count()) === 0;
    // E2：本任务行进入画布 → 存入成功后回任务 Tab（上一页）；frozenCard 需切回对话核验
    const backOnTasks = (await p.getByTestId('ps-tasks-layer').count()) === 1;
    await p.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click();
    await p.waitForTimeout(300);
    const frozenCard = await p.getByTestId('task-card').count();
    rec.record('T8-canvas-confirm-write',
      t8?.status === 'done' && !!t8?.notePath && drawerClosed && backOnTasks && frozenCard >= 1,
      `status=${t8?.status} path=${t8?.notePath ?? ''} drawerClosed=${drawerClosed} backOnTasks=${backOnTasks} frozenCard=${frozenCard}`);
    await shot(p, 'review-panel-06-canvas-write.png');
  }

  // ---- 清理 ----
  await clearTaskStorage(ctrl);
  await pop.close();
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
