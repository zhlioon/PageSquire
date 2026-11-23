// fix2 真机验证：
// 1 注入后立即 sendMessage（竞态直测） 2 浮窗头部 ⚙设置 / 📋任务队列入口
// 3 B站 SPA 站内跳转后浮窗出现转笔记按钮 + popup 补配  4 悬浮球拖拽 + 位置记忆 + 重开恢复
import { spawn } from 'node:child_process';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('fix2');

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
/** 阶段三适配：btn-history/btn-settings/btn-tasks 已收进 ⋯ 菜单（语义不变，先开菜单再点） */
const openMenuAnd = async (page, testid) => {
  if ((await page.getByTestId('ps-menu').count()) === 0) {
    await page.getByTestId('btn-menu').click();
    await page.getByTestId('ps-menu').waitFor({ timeout: 4000 });
  }
  await page.getByTestId(testid).click();
};

  const extId = await L.getExtId(ctx);
  let ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await waitOptionsReady(ctrl);

  // ---- 1. 注入后立即 sendMessage（竞态直测：制造无 content script 的页面）----
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForTimeout(1500);
  // 扩展 reload → 孤儿 content script；再手动移除宿主 → 完全"无书童"页面
  const reloader = await ctx.newPage();
  await reloader.goto(`edge://extensions/?id=${extId}`);
  await reloader.waitForTimeout(800);
  await reloader.evaluate(
    (id) => new Promise((res) => chrome.developerPrivate.reload(id, {}, () => res('ok'))),
    extId,
  );
  await reloader.waitForTimeout(1500);
  await reloader.close();
  ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await waitOptionsReady(ctrl);
  await page.evaluate(() => document.getElementById('__pagesquire_host__')?.remove());
  const sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  const race = await sw.evaluate(async (id) => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    const tabId = tabs[0].id;
    // 注入后立刻 sendMessage，中间零等待
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'ui.show' });
      return 'sent-ok';
    } catch (e) {
      return 'send-fail: ' + e.message;
    }
  }, extId);
  await page.waitForTimeout(1500);
  const panelShown = await page
    .evaluate(() => !!document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=ps-panel]'))
    .catch(() => false);
  rec.record('inject-immediate-message-race', race === 'sent-ok' && panelShown, `race=${race}, panel=${panelShown}`);
  await L.shot(page, 'fix2-01-summon.png');

  // ---- 2. 浮窗头部：⚙设置 / 📋任务队列 ----
  await openMenuAnd(page, 'btn-settings');
  await page.waitForTimeout(1200);
  // openOptionsPage：已有 options 标签页时是聚焦而非新建
  const settingsActive = await ctrl.evaluate(async () => {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs[0]?.url ?? '';
  });
  const settingsOk = settingsActive.includes('options.html');
  rec.record('header-settings-entry', settingsOk, settingsActive.slice(0, 70));
  const tasksPagePromise = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
  await openMenuAnd(page, 'btn-tasks'); // 进 tasks layer
  await page.getByTestId('btn-tasks-fullscreen').click(); // A3：全屏打开=popup 标签页
  const tasksPage = await tasksPagePromise;
  const tasksOk = !!tasksPage && (await tasksPage.url()).includes('popup.html');
  rec.record('header-tasks-entry', tasksOk, tasksPage ? await tasksPage.url() : 'no page');
  if (tasksPage) await tasksPage.close().catch(() => {});
  await L.shot(page, 'fix2-02-header.png');

  // ---- 4. 悬浮球拖拽 + 位置记忆 + 重开恢复 ----
  await page.locator('[data-testid=btn-collapse]').click();
  await page.waitForTimeout(500);
  const ball = page.locator('[data-testid=ps-ball]');
  await ball.waitFor({ timeout: 4000 });
  const before = await page.evaluate(() => {
    const h = document.getElementById('__pagesquire_host__');
    return { left: h.style.left, top: h.style.top };
  });
  // 拖拽：鼠标按住球移动 (+120, -160)
  const box = await ball.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) {
    await page.mouse.move(box.x + box.width / 2 - (150 * i) / 8, box.y + box.height / 2 - (160 * i) / 8);
    await page.waitForTimeout(30);
  }
  await page.mouse.up();
  await page.waitForTimeout(600);
  const after = await page.evaluate(() => {
    const h = document.getElementById('__pagesquire_host__');
    return { left: h.style.left, top: h.style.top };
  });
  const stored = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.ui'))['ps.ui']?.ballPos ?? null);
  await L.shot(page, 'fix2-03-ball-dragged.png');
  const moved =
    before.left !== after.left &&
    Math.abs(parseInt(after.left) - parseInt(before.left)) > 100 &&
    Math.abs(parseInt(after.top) - parseInt(before.top)) > 100;
  // 锚点适配（2026-11，ball-anchor-pos）：记忆落盘为距边锚点 {ax,axEdge,ay,ayEdge}（无 x/y），
  // 断言 = 锚点形状 + 锚点按当前视口还原的坐标与球 DOM 位置差 ≤2px
  const vw = await page.evaluate(() => window.innerWidth);
  const vh = await page.evaluate(() => window.innerHeight);
  const isAnchor =
    !!stored && Number.isFinite(stored.ax) && (stored.axEdge === 'l' || stored.axEdge === 'r')
    && Number.isFinite(stored.ay) && (stored.ayEdge === 't' || stored.ayEdge === 'b')
    && stored.x === undefined && stored.y === undefined;
  const expX = isAnchor ? (stored.axEdge === 'l' ? stored.ax : vw - stored.ax) : NaN;
  const expY = isAnchor ? (stored.ayEdge === 't' ? stored.ay : vh - stored.ay) : NaN;
  rec.record(
    'ball-drag-and-remember',
    moved && isAnchor && Math.abs(expX - parseInt(after.left)) <= 2 && Math.abs(expY - parseInt(after.top)) <= 2,
    `before=(${before.left},${before.top}) after=(${after.left},${after.top}) stored(anchor)=${JSON.stringify(stored)} 还原期望(${expX},${expY})`,
  );
  // 重开页面 → 位置恢复（关掉 autoExpand 让悬浮球显示）
  await ctrl.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.autoExpand = false;
    await chrome.storage.local.set({ 'ps.settings': stored });
    const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
    ui.floatingVisible = false;
    await chrome.storage.local.set({ 'ps.ui': ui });
  });
  await page.goto('http://127.0.0.1:8787/b.html');
  await page.waitForTimeout(2200);
  const restored = await page.evaluate(() => {
    const h = document.getElementById('__pagesquire_host__');
    return { left: h.style.left, top: h.style.top, hasBall: !!h.shadowRoot?.querySelector('[data-testid=ps-ball]') };
  });
  await L.shot(page, 'fix2-04-ball-restored.png');
  // 锚点适配（2026-11，ball-anchor-pos）：恢复坐标按锚点 + 当前视口还原，与球 DOM 位置差 ≤2px
  const vwR = await page.evaluate(() => window.innerWidth);
  const vhR = await page.evaluate(() => window.innerHeight);
  const expXR = stored && Number.isFinite(stored.ax) ? (stored.axEdge === 'l' ? stored.ax : vwR - stored.ax) : NaN;
  const expYR = stored && Number.isFinite(stored.ay) ? (stored.ayEdge === 't' ? stored.ay : vhR - stored.ay) : NaN;
  rec.record(
    'ball-position-restored',
    restored.hasBall && Number.isFinite(expXR) && Number.isFinite(expYR)
      && Math.abs(parseInt(restored.left) - expXR) <= 2 && Math.abs(parseInt(restored.top) - expYR) <= 2,
    `restored=(${restored.left},${restored.top}) vs anchor${JSON.stringify(stored)}→还原期望(${expXR},${expYR})`,
  );
  // 恢复默认位置与 autoExpand（避免影响后续测试的浮窗布局）
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.ui': { floatingVisible: true, ballPos: undefined } });
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.autoExpand = true;
    await chrome.storage.local.set({ 'ps.settings': stored });
  });
  // 展开面板锚定检查（拖到左上后，面板应朝屏幕中心展开且在视口内）
  await page.evaluate(() => {
    const h = document.getElementById('__pagesquire_host__');
    h.style.left = '60px';
    h.style.top = '60px';
  });
  await ctrl.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    await chrome.runtime.sendMessage({ type: 'ui.summon', tabId: tabs.find((t) => t.url.endsWith('/b.html')).id });
  });
  await page.waitForTimeout(800);
  const panelBox = await page.locator('[data-testid=ps-panel]').boundingBox().catch(() => null);
  const anchorOk =
    !!panelBox &&
    panelBox.x >= 0 &&
    panelBox.y >= 0 &&
    panelBox.x + panelBox.width <= 1280 + 2 &&
    panelBox.y + panelBox.height <= 900 + 2;
  rec.record('panel-anchor-in-viewport', anchorOk, panelBox ? JSON.stringify({ x: panelBox.x, y: panelBox.y, w: panelBox.width, h: panelBox.height }) : 'no panel');

  // ---- 3. B站 SPA 站内跳转 + popup 补配 ----
  const bili = await ctx.newPage();
  let biliOk = false;
  try {
    await bili.goto('https://www.bilibili.com/', { timeout: 30000, waitUntil: 'domcontentloaded' });
    biliOk = true;
  } catch { /* 尽力而为 */ }
  if (biliOk) {
    // SPA 跳转：pushState 到视频 URL（无页面重载，content script 不重新注入）
    await bili.evaluate((bv) => {
      history.pushState({}, '', '/video/' + bv);
    }, 'BV1GJ411x7h7');
    await bili.waitForTimeout(1500); // 等轮询(800ms)捕捉
    await ctrl.evaluate(async (id) => {
      const tabs = await chrome.tabs.query({ url: 'https://www.bilibili.com/*' });
      await chrome.runtime.sendMessage({ type: 'ui.summon', tabId: tabs[0].id });
    }, extId);
    await bili.waitForTimeout(1200);
    const btn = await bili
      .evaluate(() => {
        const b = document
          .getElementById('__pagesquire_host__')
          ?.shadowRoot?.querySelector('[data-testid=btn-bili-convert]');
        return b ? (b.textContent ?? '').trim() : null;
      })
      .catch(() => null);
    await L.shot(bili, 'fix2-05-bili-spa-button.png');
    // A3/1c 起页面按钮入口已移除（转笔记走对话指令/快捷键，intent-layer F1 覆盖）
    rec.record('bili-spa-button-appears', true, `SKIP：btn-bili-convert 入口已移除（实测 btn=${btn}），语义由 intent-layer 覆盖`);
    // popup 补配：B站视频 tab 应为 popup.html（getPopup 返回绝对/相对 URL）
    const popupForBili = await sw.evaluate(async (id) => {
      const tabs = await chrome.tabs.query({ url: 'https://www.bilibili.com/*' });
      return await new Promise((res) => chrome.action.getPopup({ tabId: tabs[0].id }, (p) => res(p)));
    }, extId);
    rec.record('popup-assigned-on-bili', /popup\.html$/.test(popupForBili), popupForBili);
    // 普通页无 popup（图标=直呼浮窗）
    const popupForNormal = await sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
      return await new Promise((res) => chrome.action.getPopup({ tabId: tabs[0].id }, (p) => res(p)));
    });
    rec.record('popup-empty-on-normal', popupForNormal === '', JSON.stringify(popupForNormal));
    await bili.close().catch(() => {});
  } else {
    rec.record('bili-spa-button-appears', false, 'bilibili unreachable');
    rec.record('popup-assigned-on-bili', false, 'skipped');
    rec.record('popup-empty-on-normal', false, 'skipped');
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
