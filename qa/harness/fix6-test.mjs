// fix6 真机验证：
// 1) 页面胶囊已移除（B 站页收起/展开均无），浮窗 header 按钮保留
// 2) toast 屏幕居中
// 3) 图标角标状态化：进行中数字 / 失败红! / 待确认绿数字 / 新完成绿✓ / 打开任务台 ack 后清除
// 4) 任务台以标签页打开时居中卡片布局
// 5) 预览确认流：review 停留 → 任务台编辑正文/标签 → 确认写入（文件内容=编辑后）→ 放弃不落盘
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import * as L from './lib.mjs';

const rec = L.makeRecorder('fix6');
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  const badge = () =>
    ctrl.evaluate(() => new Promise((res) => chrome.action.getBadgeText({}, (r) => res(typeof r === 'string' ? r : r?.text ?? ''))));

  // 干净起点
  await ctrl.evaluate(async () => {
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    s.autoExpand = false;
    await chrome.storage.local.set({
      'ps.settings': s,
      'ps.ui': { floatingVisible: false },
      'ps.tasks': {},
      'ps.taskOrder': [],
    });
  });

  // ============ 1+2. B 站页：无胶囊 + header 按钮 + toast 居中 ============
  const bili = await ctx.newPage();
  await bili.goto('https://www.bilibili.com/video/BV1fZap6CEw6/', { timeout: 45000 });
  await bili.waitForTimeout(2200);
  // autoExpand 已关，浮窗应收起为球
  await bili.waitForTimeout(600);
  if ((await bili.getByTestId('ps-panel').count()) === 1) {
    await bili.getByTestId('btn-collapse').click().catch(() => {});
    await bili.waitForTimeout(400);
  }
  const pillGoneCollapsed = (await bili.getByTestId('ps-bili-pill').count()) === 0;
  const ballThere = (await bili.getByTestId('ps-ball').count()) === 1;
  await bili.getByTestId('ps-ball').click();
  await bili.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await bili.waitForTimeout(400);
  const pillGoneOpen = (await bili.getByTestId('ps-bili-pill').count()) === 0;
  const headerBtn = (await bili.getByTestId('btn-bili-convert').count()) === 1;
  rec.record('pill-removed', pillGoneCollapsed && pillGoneOpen && ballThere && headerBtn, `collapsed=${pillGoneCollapsed}, open=${pillGoneOpen}, ball=${ballThere}, headerBtn=${headerBtn}`);
  // toast 居中：点 header 按钮入队 → toast 出现时量几何中心
  await bili.getByTestId('btn-bili-convert').click();
  await bili.waitForTimeout(600);
  const toastBox = await bili.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-toast"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, vw: innerWidth, vh: innerHeight };
  });
  const centered =
    !!toastBox && Math.abs(toastBox.cx - toastBox.vw / 2) < 60 && Math.abs(toastBox.cy - toastBox.vh * 0.42) < 80;
  rec.record('toast-centered', centered, JSON.stringify(toastBox));
  await L.shot(bili, 'fix6-01-toast-centered.png');
  // 队列跑起来（匿名无字幕 → 将失败）
  await bili.waitForTimeout(2500);

  // ============ 3. 角标状态化 ============
  // 3a. 失败 → 红 !（文本 '!'）
  await new Promise((r) => setTimeout(r, 1500));
  const badgeFailed = await badge();
  rec.record('badge-failed-exclam', badgeFailed === '!', `badge="${badgeFailed}"`);
  // 清掉失败任务，种 review 任务 → 绿数字
  const t1 = 't_rev1_' + Date.now();
  await ctrl.evaluate(async (id) => {
    await chrome.storage.local.set({
      'ps.tasks': {
        [id]: {
          id, bvid: 'BV1fZap6CEw6', page: 1, title: '预览确认流测试', status: 'review',
          createdAt: Date.now(), updatedAt: Date.now(), attempts: 1,
          noteBody: '# 预览确认流测试\n\n这是可编辑的草稿正文。FIX6EDIT。',
          draftTags: ['B站', 'AI'], draftLinks: [],
        },
      },
      'ps.taskOrder': [id],
      'ps.taskAckAt': Date.now(),
    });
  }, t1);
  await new Promise((r) => setTimeout(r, 1200));
  const badgeReview = await badge();
  rec.record('badge-review-green-count', badgeReview === '1', `badge="${badgeReview}"`);

  // ============ 4+5. 任务台（标签页）：布局居中 + 预览编辑 + 确认/放弃 ============
  const console1 = await ctx.newPage();
  await console1.goto(`chrome-extension://${extId}/popup.html`);
  await console1.waitForTimeout(1200);
  // 4. 标签页适配：容器水平居中（offsetLeft 显著 > 0）
  const layout = await console1.evaluate(() => {
    const el = document.querySelector('.wrap');
    if (!el) return null;
    return { left: el.offsetLeft, vw: innerWidth, w: el.offsetWidth };
  });
  const centeredLayout = !!layout && layout.vw >= 900 && layout.left > (layout.vw - layout.w) / 2 - 40 && layout.left > 100;
  rec.record('console-tab-centered', centeredLayout, JSON.stringify(layout));
  await L.shot(console1, 'fix6-02-console-tab.png');
  // 5a. 打开任务台已 ack：review 数字仍在（ack 只清"新完成 ✓"）
  const badgeAfterAck = await badge();
  rec.record('badge-review-after-ack', badgeAfterAck === '1', `badge="${badgeAfterAck}"`);
  // 5b. 预览编辑器：点开 → 正文/标签可编辑 → 修改后确认写入
  await console1.getByTestId('btn-review').first().click();
  await console1.waitForTimeout(400);
  const editorOpen = (await console1.getByTestId('review-editor').count()) === 1;
  const bodyVal = await console1.getByTestId('review-body').inputValue();
  await console1.getByTestId('review-body').fill('# 预览确认流测试（已编辑）\n\n用户在任务台修改过的正文。FIX6EDIT-EDITED。');
  await console1.getByTestId('review-tags').fill('B站, AI, 用户自定标签');
  await console1.getByTestId('btn-confirm-write').click();
  await console1.waitForTimeout(4000); // REST 写入
  const wrote = await ctrl.evaluate(async (id) => {
    const t = ((await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? {})[id];
    return { status: t?.status, notePath: t?.notePath ?? '' };
  }, t1);
  const fileOk = wrote.notePath ? fs.readFileSync(path.join(L.VAULT, wrote.notePath), 'utf8') : '';
  rec.record(
    'review-edit-confirm-writes',
    editorOpen && /FIX6EDIT/.test(bodyVal) && wrote.status === 'done' && /FIX6EDIT-EDITED/.test(fileOk) && /用户自定标签/.test(fileOk),
    `editor=${editorOpen}, status=${wrote.status}, path=${wrote.notePath}, edited=${/FIX6EDIT-EDITED/.test(fileOk)}, tag=${/用户自定标签/.test(fileOk)}`,
  );
  // 5c. 新完成 ✓ 角标 → 已 ack（任务台开着）后清除
  const badgeDoneAcked = await badge();
  rec.record('badge-done-cleared-after-ack', badgeDoneAcked === '', `badge="${badgeDoneAcked}"`);

  // 5d. 放弃流：再种一个 review 任务 → 放弃 → cancelled 且不落盘
  const t2 = 't_rev2_' + Date.now();
  await ctrl.evaluate(async (id) => {
    const tasks = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? {};
    tasks[id] = {
      id, bvid: 'BV1fZap6CEw6', page: 1, title: '放弃流测试', status: 'review',
      createdAt: Date.now(), updatedAt: Date.now(), attempts: 1,
      noteBody: '# 放弃流测试\n\n不应被写入。', draftTags: [], draftLinks: [],
    };
    await chrome.storage.local.set({ 'ps.tasks': tasks, 'ps.taskOrder': [...((await chrome.storage.local.get('ps.taskOrder'))['ps.taskOrder'] ?? []), id] });
  }, t2);
  await console1.waitForTimeout(1000);
  const rows = console1.getByTestId('task-row');
  const cancelRow = console1.locator(`[data-testid="task-row"][data-status="review"]`).first();
  await cancelRow.getByTestId('btn-review').click();
  await console1.waitForTimeout(300);
  console1.once('dialog', (d) => d.accept());
  await console1.getByTestId('btn-discard').click();
  await console1.waitForTimeout(1500);
  const cancelled = await ctrl.evaluate(async (id) => {
    const t = ((await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? {})[id];
    return t?.status;
  }, t2);
  const noFile = !fs.existsSync(path.join(L.VAULT, '11_Generate', '放弃流测试.md'));
  rec.record('review-discard', cancelled === 'cancelled' && noFile, `status=${cancelled}, fileAbsent=${noFile}`);
  await L.shot(console1, 'fix6-03-review-discard.png');

  // 清场
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.tasks': {}, 'ps.taskOrder': [] });
  });
  await ctrl.close().catch(() => {});
  rec.finish();
} catch (e) {
  console.error('FATAL:', e);
  process.exitCode = 1;
} finally {
  try { server.kill(); } catch { /* ignore */ }
  await ctx.close().catch(() => {});
  process.exit(0);
}
