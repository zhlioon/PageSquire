// A 方案验证：浮窗内审阅待确认笔记 + 通知直达链路
//  T1. 有 review 任务 → session-bar「待确认 N」入口常驻，点击打开抽屉列表
//  T2. 列表点开 → 编辑器正文/标签就位
//  T3. 编辑草稿防抖落盘到任务记录（跨入口接力）
//  T4. 确认写入 → done 结果页 + 测试库真实落盘（frontmatter/tags/编辑正文）+ 入口计数回落
//  T5. ui.openReview 直达（通知点击后 SW 发出的同款消息）：收起态唤起浮窗并展开指定任务
//  T6. Escape 逐层关闭：关抽屉不关面板
//  T7. 回落深链 popup.html?task=<id>：任务台自动展开该任务编辑器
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
  await ctrl.evaluate(async ({ port, key, dir }) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': { ...cur, autoExpand: false, restPort: port, restApiKey: key, noteDir: dir },
    });
  }, { port: readRestPort(), key: readRestApiKey(), dir: QA_DIR });
  await clearTaskStorage(ctrl);
  const now = Date.now();
  await writeTaskRecord(ctrl, {
    id: TASK1, kind: 'bili', bvid: 'BV1QAReview000', page: 1,
    title: 'QA审阅链路-浮窗确认', status: 'review',
    createdAt: now - 2000, updatedAt: now - 1000, attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1QAReview000',
    noteBody: BODY1, draftTags: ['测试标签A', '浮窗审阅'], draftLinks: [],
  });
  await writeTaskRecord(ctrl, {
    id: TASK2, kind: 'chat', bvid: '', page: 1,
    title: 'QA审阅链路-归档直达', status: 'review',
    createdAt: now - 1000, updatedAt: now, attempts: 1,
    sourceUrl: 'https://example.com/qa-chat',
    noteBody: 'QA-CHAT-ARCHIVE 归档正文，供直达用。', draftTags: ['归档'], draftLinks: [],
  });

  // ---------- T1. 待确认入口 + 抽屉列表 ----------
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  const chip0 = await p.getByTestId('btn-review-entry').count();
  rec.record('T1a-chip-hidden-when-collapsed', chip0 === 0, `collapsed chip=${chip0}（收起态球上不显示，入口在面板内）`);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  const chip = p.getByTestId('btn-review-entry');
  await chip.waitFor({ timeout: 5000 });
  const chipText = await chip.innerText();
  rec.record('T1b-entry-chip', /待确认\s*2/.test(chipText), `chip text="${chipText}"`);
  await chip.click();
  await p.getByTestId('ps-review-drawer').waitFor({ timeout: 5000 });
  const items = await p.getByTestId('review-item').count();
  rec.record('T1c-drawer-list', items === 2, `review-item=${items}`);
  await shot(p, 'review-panel-01-drawer-list.png');

  // ---------- T2. 编辑器就位 ----------
  await p.getByTestId('review-item').first().click();
  const body = p.getByTestId('review-body');
  await body.waitFor({ timeout: 5000 });
  const v2 = await body.inputValue();
  const tags2 = await p.getByTestId('review-tags').inputValue();
  rec.record('T2-editor-filled', v2.includes('QA-REVIEW-BODY') && tags2.includes('测试标签A'),
    `body=${v2.slice(0, 24)}… tags="${tags2}"`);
  await shot(p, 'review-panel-02-editor.png');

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
    // 1a 起画布无确认按钮：关闭审阅抽屉，经对话指令写入（草稿已在 T3 防抖落盘）。
    // 套件种了两条 review 任务，而「存进去」默认选 createdAt 最新（=TASK2）——
    // 用《标题》指名 TASK1，顺带覆盖标题选中路径
    for (let i = 0; i < 3 && (await p.getByTestId('ps-review-drawer').count()) > 0; i++) {
      await p.getByTestId('btn-review-close').click();
      await p.waitForTimeout(250);
    }
    await p.locator('.ps-input').fill('存进去《浮窗确认》');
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
    const chipAfter = p.getByTestId('btn-review-entry');
    const chipAfterText = (await chipAfter.count()) ? await chipAfter.innerText() : '';
    rec.record('T4c-count-falls-back', /待确认\s*1/.test(chipAfterText), `chip text="${chipAfterText}"`);
    await shot(p, 'review-panel-03-after-confirm.png');
  }

  // ---------- T5. ui.openReview 直达（通知点击后的同款消息路径） ----------
  // 先逐层关抽屉（编辑器→列表→关；抽屉覆盖 header，必须先收才能点收起）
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

  // ---- 清理 ----
  await clearTaskStorage(ctrl);
  await pop.close();
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
