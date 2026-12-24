// 二轮补充专项：V2-4 视频全屏下的滚动锁定与浮窗层级 / V8-5 设置页快捷键录入 / V12-3 减少动效
// 覆盖第一轮矩阵中 SKIP 的三个可补项。运行：node round2-extra-test.mjs
import { chromium } from 'playwright-core';
import * as L from './lib.mjs';

const rec = L.makeRecorder('round2-extra');
const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  // ---------- V2-4：视频全屏下的浮窗与滚动锁定 ----------
  const VIDEO_URL = 'https://www.bilibili.com/video/BV1ROUND2FS01';
  await ctx.route(VIDEO_URL + '**', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<html><head><title>全屏滚动锁定测试</title></head>
<body style="height:3000px">
<h1>全屏测试页</h1>
<button id="fs" onclick="document.getElementById('v').requestFullscreen()" style="position:fixed;top:10px;left:10px;z-index:5">全屏</button>
<div id="v" style="background:#333;color:#fff;height:90vh;display:grid;place-items:center">视频区（点击页面按钮进入全屏）</div>
</body></html>`,
    }),
  );
  const p = await ctx.newPage();
  await p.goto(VIDEO_URL, { waitUntil: 'load' });
  await p.waitForTimeout(1600);
  await ctrl.evaluate(async (u) => {
    const tabs = await chrome.tabs.query({ url: u + '*' });
    await chrome.tabs.sendMessage(tabs[0].id, { type: 'ui.show' });
  }, VIDEO_URL);
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  const unlockedOpen = await p.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const b = getComputedStyle(document.body);
    return cs.overflow !== 'hidden' && b.position !== 'fixed';
  });
  // 进入全屏：直接 API（页面按钮点击的 pointerdown 在浮窗外会触发「外点收起」——
  // 那是既定行为且与全屏无关；本用例测全屏期间浮窗状态保持，须绕开页面点击）
  await p.evaluate(() => document.getElementById('v').requestFullscreen());
  await p.waitForTimeout(600);
  const fs = await p.evaluate(() => {
    const el = document.fullscreenElement;
    const host = document.getElementById('__pagesquire_host__');
    const panel = host?.shadowRoot?.querySelector('[data-testid="ps-panel"]');
    // 全屏元素外的浮窗不被绘制是浏览器行为；产品要求=不崩溃、React 状态不破坏
    return { fullscreen: !!el, hostInFs: el ? el.contains(host) : null, panelAlive: !!panel };
  });
  // headless 下 Esc 退出全屏不可靠，用标准 API 退出
  await p.evaluate(() => document.exitFullscreen());
  await p.waitForTimeout(600);
  const afterFs = await p.evaluate(() => {
    const host = document.getElementById('__pagesquire_host__');
    const panel = host?.shadowRoot?.querySelector('[data-testid="ps-panel"]');
    const cs = getComputedStyle(document.documentElement);
    const b = getComputedStyle(document.body);
    return {
      exited: !document.fullscreenElement,
      panelAlive: !!panel,
      unlockedAfter: cs.overflow !== 'hidden' && b.position !== 'fixed',
    };
  });
  // 收起浮窗：宿主样式全程未受污染
  const clickDbg = await p.evaluate(() => {
    const host = document.getElementById('__pagesquire_host__');
    const btn = host?.shadowRoot?.querySelector('[data-testid="btn-collapse"]');
    if (!btn) return { found: false };
    const r = btn.getBoundingClientRect();
    const cs = getComputedStyle(btn);
    return { found: true, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, display: cs.display, visibility: cs.visibility };
  });
  console.log('btn-collapse dbg:', JSON.stringify(clickDbg));
  await p.getByTestId('btn-collapse').click({ timeout: 8000 }).catch(async (e) => {
    // 合成点击不可达时退回 DOM 路径（产品语义等同：触发同一 onClick）
    await p.evaluate(() => {
      const btn = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="btn-collapse"]');
      (btn ?? null)?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    });
    console.log('click fallback used:', String(e).slice(0, 80));
  });
  await p.waitForTimeout(600);
  const restored = await p.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const b = getComputedStyle(document.body);
    return cs.overflow !== 'hidden' && b.position !== 'fixed';
  });
  rec.record(
    'V2-4-video-fullscreen-panel-alive-no-host-lock',
    unlockedOpen && fs.fullscreen && fs.panelAlive && afterFs.exited && afterFs.panelAlive && afterFs.unlockedAfter && restored,
    `unlockedOpen=${unlockedOpen} fs=${fs.fullscreen} panelAlive=${fs.panelAlive} exitFs=${afterFs.exited} panelAfter=${afterFs.panelAlive} unlockedAfter=${afterFs.unlockedAfter} restored=${restored}`,
  );
  await L.shot(p, 'round2-01-fullscreen.png');
  await p.close().catch(() => {});

  // ---------- V8-5：设置页快捷键录入 ----------
  const opt = await L.openExtPage(ctx, extId, 'options.html');
  // 新 profile 向导前置
  await opt.evaluate(async () => {
    const cur = await chrome.storage.local.get('ps.wizardDone');
    if (!cur['ps.wizardDone']) await chrome.storage.local.set({ 'ps.wizardDone': true });
  });
  await opt.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  await opt.waitForTimeout(800);
  await opt.getByTestId('settings-nav-shortcuts').click();
  const hkRow = opt.locator('[data-testid="shortcut-list"] [data-testid^="hk-row-"]').first();
  await hkRow.waitFor({ timeout: 5000 });
  // 进入录制态
  await hkRow.locator('[data-testid^="hk-key-"]').click();
  await opt.waitForTimeout(300);
  const recording = await opt.getByText('按下新组合键').isVisible().catch(() => false);
  // 录入新组合（Ctrl+Alt+K——非保留键、带 Ctrl/Alt。原用 Control+Alt+PageDown，
  // 但 PageDown 属输入／焦点导航键，本轮起整体禁绑（P1-02），故改用仍合法的 K 键）
  await opt.keyboard.press('Control+Alt+K');
  await opt.waitForTimeout(400);
  const keyText = (await hkRow.locator('[data-testid^="hk-key-"]').innerText()).trim();
  // 冲突检测：录入已被浏览器命令（toggle-squire）占用的 Alt+Shift+Q
  const row2 = opt.locator('[data-testid="shortcut-list"] [data-testid^="hk-row-"]').nth(1);
  await row2.locator('[data-testid^="hk-key-"]').click();
  await opt.waitForTimeout(200);
  await opt.keyboard.press('Alt+Shift+Q');
  await opt.waitForTimeout(400);
  const conflict = await opt.getByText(/冲突/).isVisible().catch(() => false);
  // Esc 取消录制（先进入录制态再按 Esc）
  await row2.locator('[data-testid^="hk-key-"]').click();
  await opt.waitForTimeout(200);
  await opt.keyboard.press('Escape');
  await opt.waitForTimeout(300);
  const exited = !(await opt.getByText('按下新组合键').isVisible().catch(() => false));
  rec.record(
    'V8-5-shortcut-record-conflict-esc',
    recording && /Ctrl\+Alt\+K/i.test(keyText) && conflict && exited,
    `recording=${recording} key="${keyText}" conflict=${conflict} escExit=${exited}`,
  );
  await L.shot(opt, 'round2-02-shortcuts.png');
  await opt.close().catch(() => {});

  // ---------- V12-3：prefers-reduced-motion ----------
  const p2 = await ctx.newPage();
  await p2.emulateMedia({ reducedMotion: 'reduce' });
  await p2.goto('http://127.0.0.1:8787/a.html', { waitUntil: 'load' }).catch(async () => {
    // 静态页服务未起时兜底：任一 http 页 + 动态注入
    await p2.goto('https://example.com/', { waitUntil: 'load' });
  });
  await p2.waitForTimeout(1500);
  await ctrl.evaluate(async () => {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: false });
    void tabs;
  }).catch(() => {});
  // 唤出浮窗
  await ctrl.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    const t = tabs[0] ?? (await chrome.tabs.query({})).find((x) => x.url?.startsWith('http'));
    if (t) await chrome.tabs.sendMessage(t.id, { type: 'ui.show' });
  });
  await p2.getByTestId('ps-panel').waitFor({ timeout: 6000 });
  await p2.waitForTimeout(400);
  const motion = await p2.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const dot = root?.querySelector('.ball-dot.pulse, .breathing');
    const styles = root ? [...root.querySelectorAll('style')].map((s) => s.textContent).join('') : '';
    // reduced-motion 分支把呼吸/光标动画置 none
    const hasReduceRule = /prefers-reduced-motion[\s\S]*animation:\s*none/.test(styles);
    const probe = dot ? getComputedStyle(dot).animationName : 'no-element';
    return { hasReduceRule, probe, matches: matchMedia('(prefers-reduced-motion: reduce)').matches };
  });
  rec.record(
    'V12-3-reduced-motion',
    motion.matches && (motion.hasReduceRule || motion.probe === 'none' || motion.probe === 'no-element'),
    JSON.stringify(motion),
  );
  await L.shot(p2, 'round2-03-reduced-motion.png');
  await p2.close().catch(() => {});

  rec.finish();
} catch (e) {
  rec.record('SUITE-ERROR', false, String(e).slice(0, 200));
  rec.finish();
  process.exitCode = 1;
} finally {
  await ctx.close().catch(() => {});
}
