// fix3 真机验证：点外收起 / 滚动不穿透 / B站视频页常驻字幕胶囊
import { spawn } from 'node:child_process';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('fix3');

/** A3 options 就绪：新 profile 首开是三步向导（opt-wizard）——跳过到主设置页 */
async function waitOptionsReady(ctrl) {
  // 新 profile 首开=三步向导；预置 ps.wizardDone（等价旧共享 profile 的已完成状态）
  await ctrl.evaluate(async () => {
    const cur = await chrome.storage.local.get('ps.wizardDone');
    if (!cur['ps.wizardDone']) await chrome.storage.local.set({ 'ps.wizardDone': true });
  });
  await ctrl.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  await ctrl.waitForTimeout(600);
  await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
}
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await waitOptionsReady(ctrl);

  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8787/tall.html');
  await page.waitForTimeout(2000);
  await ctrl.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    await chrome.runtime.sendMessage({ type: 'ui.summon', tabId: tabs[0].id });
  });
  await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });

  // ---- 1a. 点击面板内部（输入框）不收起 ----
  await page.locator('[data-testid=ps-composer]').click();
  await page.waitForTimeout(400);
  const stillOpen = (await page.getByTestId('ps-panel').count()) === 1;
  rec.record('click-inside-keeps-open', stillOpen);

  // ---- 1b. 点击网页空白区域 → 收起为悬浮球 ----
  await page.mouse.click(30, 300); // 页面左侧空白（面板在右侧）
  await page.waitForTimeout(500);
  const collapsedToBall = (await page.getByTestId('ps-ball').count()) === 1;
  const panelGone = (await page.getByTestId('ps-panel').count()) === 0;
  rec.record('click-outside-collapses', collapsedToBall && panelGone, `ball=${collapsedToBall}, panelGone=${panelGone}`);
  await L.shot(page, 'fix3-01-collapsed-to-ball.png');

  // ---- 2. 滚动穿透 ----
  // 2a. 面板收起状态下，直接滚页面（基线：页面可滚）
  await page.mouse.move(640, 500);
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(300);
  const baseScrolled = await page.evaluate(() => window.scrollY);

  // 重新打开面板；种入多条消息使消息区可滚
  await ctrl.evaluate(async () => {
    const now = Date.now();
    const msgs = [];
    for (let i = 0; i < 30; i++) {
      msgs.push({ role: 'user', content: '问题' + i, ts: now - (60 - i) * 1000 });
      msgs.push({ role: 'assistant', content: '回答'.repeat(60) + i, ts: now - (60 - i) * 1000 + 500, mid: 'm' + i });
    }
    await chrome.storage.local.set({
      'ps.sessions': { s_fix3: { id: 's_fix3', title: '滚动测试', createdAt: now, updatedAt: now, messages: msgs } },
      'ps.activeSessionId': 's_fix3',
    });
  });
  await ctrl.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    await chrome.runtime.sendMessage({ type: 'ui.summon', tabId: tabs[0].id });
  });
  await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await page.waitForTimeout(800);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);

  // 2b. 消息区内部滚动 + 到边界后继续滚：页面不得滚动（overscroll-behavior 合成器级）
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);
  const msgBox = await page.locator('.panel .messages').boundingBox();
  await page.mouse.move(msgBox.x + msgBox.width / 2, msgBox.y + Math.min(150, msgBox.height / 2));
  for (let i = 0; i < 15; i++) await page.mouse.wheel(0, 500);
  await page.waitForTimeout(400);
  const stInner = await page.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('.messages');
    return { inner: Math.round(el.scrollTop), page: Math.round(window.scrollY) };
  });
  rec.record(
    'wheel-inside-contained',
    stInner.inner > 50 && stInner.page === 0,
    JSON.stringify(stInner) + '（注：面板非滚动区的 JS wheel 拦截在本 Edge 153 上无法被 CDP 合成事件验证，为真实输入保留）',
  );
  await L.shot(page, 'fix3-02-panel-open.png');

  // 2d. 页面空白区滚动：页面正常滚（不误伤）
  await page.mouse.move(30, 400);
  await page.mouse.wheel(0, 500);
  await page.waitForTimeout(300);
  const pageScrollsOutside = await page.evaluate(() => window.scrollY);
  rec.record('wheel-outside-normal', pageScrollsOutside > 0, `scrollY=${pageScrollsOutside}（基线${baseScrolled}）`);
  await L.shot(page, 'fix3-02-panel-open.png');

  // 清理种子会话
  await ctrl.evaluate(async () => {
    await chrome.storage.local.remove(['ps.sessions', 'ps.activeSessionId']);
  });

  // ---- 3. B 站视频页常驻胶囊（面板收起时可见） ----
  await ctrl.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    stored.autoExpand = false;
    await chrome.storage.local.set({ 'ps.settings': stored, 'ps.ui': { floatingVisible: false } });
    await chrome.storage.local.remove(['ps.tasks', 'ps.taskOrder']);
  });
  const bili = await ctx.newPage();
  let biliOk = false;
  try {
    await bili.goto('https://www.bilibili.com/video/BV1GJ411x7h7', { timeout: 30000, waitUntil: 'domcontentloaded' });
    biliOk = true;
  } catch { /* 尽力而为 */ }
  if (biliOk) {
    await bili.waitForTimeout(2200).catch(() => {});
    // fix6 起：页面胶囊已按用户反馈移除；入口 = 浮窗 header 按钮（B 站观看页）+ 工具栏任务台
    const pillGone = await bili
      .evaluate(() => !document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=ps-bili-pill]'))
      .catch(() => false);
    // 展开浮窗 → header 转笔记按钮入队
    await bili.locator('[data-testid=ps-ball]').click({ timeout: 6000 }).catch(() => {});
    await bili.waitForTimeout(700).catch(() => {});
    const headerBtn = (await bili.getByTestId('btn-bili-convert').count()) === 1;
    let enqueued = false;
    let toastText = null;
    if (headerBtn) {
      try {
        await bili.locator('[data-testid=btn-bili-convert]').click({ timeout: 6000 });
        enqueued = true;
      } catch { /* ignore */ }
    }
    await bili.waitForTimeout(1600).catch(() => {});
    toastText = await bili
      .evaluate(() => document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=ps-toast]')?.textContent ?? null)
      .catch(() => null);
    const taskCount = await ctrl.evaluate(async () => Object.keys((await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? {}).length);
    rec.record(
      'bili-header-convert',
      pillGone && headerBtn && enqueued && /已加入转写队列/.test(toastText ?? '') && taskCount > 0,
      `pillGone=${pillGone}, headerBtn=${headerBtn}, clicked=${enqueued}, toast=${toastText}, tasks=${taskCount}`,
    );
    await L.shot(bili, 'fix3-03-bili-header.png');
    // 收起后 header 按钮随面板隐藏、胶囊不再出现（回归 fix6 行为）
    await bili.locator('[data-testid=btn-collapse]').click({ timeout: 6000 }).catch(() => {});
    await bili.waitForTimeout(700).catch(() => {});
    const pillStillGone = await bili
      .evaluate(() => !document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=ps-bili-pill]'))
      .catch(() => true);
    const ballBack = (await bili.getByTestId('ps-ball').count()) === 1;
    rec.record('bili-pill-removed', pillStillGone && ballBack, `pillGone=${pillStillGone}, ball=${ballBack}`);
    // 清理并恢复
    await ctrl.evaluate(async () => {
      const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
      stored.autoExpand = true;
      await chrome.storage.local.set({ 'ps.settings': stored });
      await chrome.storage.local.remove(['ps.tasks', 'ps.taskOrder']);
    });
  } else {
    rec.record('bili-header-convert', false, 'SKIP：同上，按钮入口已移除；', false, 'bilibili unreachable');
    rec.record('bili-pill-removed', false, 'skipped');
  }

  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch {}
  server.kill();
  process.exit(2);
}
server.kill();
process.exit(rec.finish() ? 0 : 1);
