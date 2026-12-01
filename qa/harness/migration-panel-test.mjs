// A3 迁移冒烟（问答界面 agent 自测）：
// 1 唤出浮窗（ui.show） 2 顶栏四元素 3 来源入口在输入区 4 拖拽输入框高度变化
// 5 展开时宿主滚动锁定 / 收起恢复 6 Esc 逐层（sources → 主界面 → 收起） 7 更多菜单
// 截图存 .scratch/。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';
import { chromium } from 'playwright-core';

const SHOTS = L.SHOTS;
fs.mkdirSync(SHOTS, { recursive: true });
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name), fullPage: false });

const rec = L.makeRecorder('migration-panel');
const server = spawn(process.execPath, [path.join(L.ROOT, 'qa', 'harness', 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

// 独立 profile（避免与其他套件/残留实例抢 qa/tmp/edge-profile 的 Singleton 锁）
const PROFILE = path.join(L.ROOT, '.scratch', 'tmp-smoke-profile');
const ctx = await chromium.launchPersistentContext(PROFILE, {
  channel: 'msedge',
  headless: true,
  viewport: { width: 1280, height: 900 },
  args: [
    `--disable-extensions-except=${L.DIST}`,
    `--load-extension=${L.DIST}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-popup-blocking',
    '--lang=zh-CN',
  ],
});
try {
  const extId = await L.getExtId(ctx);
  // options 页由设置 agent 同步迁移中，标题文案不稳定——只当 chrome.* 执行上下文用
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await page0Ready(ctrl);
  async function page0Ready(p) {
    await p.waitForLoadState('domcontentloaded');
    await p.waitForTimeout(600);
  }

  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForTimeout(1500);

  const sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  await sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    await chrome.tabs.sendMessage(tabs[0].id, { type: 'ui.show' });
  });
  await page.waitForTimeout(900);

  const inShadow = (expr) =>
    page.evaluate(`(() => { const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector(${JSON.stringify(expr)}); return !!el; })()`);

  // ---- 1. 顶栏四元素：标题(history) + 新对话 + 更多 + 收起 ----
  const header4 = {
    history: await inShadow('[data-testid=btn-history]'),
    newChat: await inShadow('[data-testid=btn-new-chat]'),
    menu: await inShadow('[data-testid=btn-menu]'),
    collapse: await inShadow('[data-testid=btn-collapse]'),
    panel: await inShadow('[data-testid=ps-panel]'),
    messages: await inShadow('[data-testid=ps-messages]'),
  };
  rec.record(
    'topbar-four-elements',
    Object.values(header4).every(Boolean),
    JSON.stringify(header4),
  );
  await shot(page, 'smoke-01-topbar.png');

  // ---- 2. 来源入口在输入区（composer 内），＋按钮与发送/模型入口同排 ----
  // A（状态收敛）适配：composer-status 已删除（流式状态文字唯一载体在正文区），该槽位流式/非流式
  // 恒为模型切换入口 btn-model-entry。本冒烟不发起对话（非流式），断言模型入口占据该位置即可点
  const composerBits = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const trigger = root?.querySelector('[data-testid=btn-source-trigger]');
    const composerBox = trigger?.closest('.composer-box');
    const modelEntry = composerBox?.querySelector('[data-testid=btn-model-entry]');
    return {
      trigger: !!trigger,
      inComposer: !!composerBox,
      plus: !!composerBox?.querySelector('[data-testid=btn-plus]'),
      modelEntry: !!modelEntry,
      modelEntryEnabled: modelEntry ? !modelEntry.disabled : false,
      send: !!composerBox?.querySelector('[data-testid=btn-send]'),
      statusGone: !composerBox?.querySelector('[data-testid=composer-status]'),
    };
  });
  rec.record(
    'source-trigger-in-composer',
    composerBits.trigger && composerBits.inComposer && composerBits.plus && composerBits.modelEntry && composerBits.modelEntryEnabled && composerBits.send && composerBits.statusGone,
    JSON.stringify(composerBits),
  );

  // ---- 3. 拖拽输入框高度变化（上拖 60px → textarea 变高；aria-valuenow 同步） ----
  const box = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const el = root?.querySelector('[data-testid=composer-resize]');
    const r = el?.getBoundingClientRect();
    return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  });
  const before = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const ta = root?.querySelector('[data-testid=ps-composer]');
    const handle = root?.querySelector('[data-testid=composer-resize]');
    return { h: ta?.getBoundingClientRect().height ?? 0, now: handle?.getAttribute('aria-valuenow') };
  });
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) {
    await page.mouse.move(box.x, box.y - (60 * i) / 6);
    await page.waitForTimeout(30);
  }
  await page.mouse.up();
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const ta = root?.querySelector('[data-testid=ps-composer]');
    const handle = root?.querySelector('[data-testid=composer-resize]');
    return { h: ta?.getBoundingClientRect().height ?? 0, now: handle?.getAttribute('aria-valuenow') };
  });
  rec.record(
    'composer-drag-height',
    after.h > before.h + 40 && Number(after.now) > Number(before.now),
    `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
  );
  await shot(page, 'smoke-02-composer-tall.png');

  // ---- 4. 展开时宿主滚动锁定（html overflow hidden + body position fixed） ----
  const locked = await page.evaluate(() => ({
    rootOverflow: document.documentElement.style.overflow,
    bodyPosition: getComputedStyle(document.body).position,
    bodyTop: document.body.style.top,
  }));
  rec.record(
    'host-scroll-locked-when-expanded',
    locked.rootOverflow === 'hidden' && locked.bodyPosition === 'fixed',
    JSON.stringify(locked),
  );

  // ---- 5. Esc 逐层：sources layer → Esc 回主界面 → Esc 收起（launcher 出现 + 宿主恢复） ----
  await page.evaluate(() => {
    document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=btn-source-trigger]')?.click();
  });
  await page.waitForTimeout(400);
  const layerOpen = await inShadow('[data-testid=ps-sources-drawer]');
  await shot(page, 'smoke-03-sources-layer.png');
  await page.keyboard.press('Escape'); // 关 sources → 主界面
  await page.waitForTimeout(400);
  const layerClosed = !(await inShadow('[data-testid=ps-sources-drawer]'));
  const stillOpen = await inShadow('[data-testid=ps-panel]');
  await page.keyboard.press('Escape'); // 收起浮窗
  await page.waitForTimeout(500);
  const collapsed = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return {
      launcher: !!root?.querySelector('[data-testid=ps-ball]'),
      panelGone: !root?.querySelector('[data-testid=ps-panel]'),
      rootOverflow: document.documentElement.style.overflow,
      bodyPosition: getComputedStyle(document.body).position,
    };
  });
  rec.record(
    'esc-layer-then-collapse',
    layerOpen && layerClosed && stillOpen,
    `layerOpen=${layerOpen} layerClosed=${layerClosed} stillOpen=${stillOpen}`,
  );
  rec.record(
    'host-scroll-restored-when-collapsed',
    collapsed.launcher && collapsed.panelGone && collapsed.rootOverflow !== 'hidden' && collapsed.bodyPosition !== 'fixed',
    JSON.stringify(collapsed),
  );
  await shot(page, 'smoke-04-launcher.png');

  // ---- 6. launcher 纯图标点击展开 + 更多菜单三入口 ----
  await page.getByTestId('ps-ball').click();
  await page.waitForTimeout(600);
  const reopened = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return {
      panel: !!root?.querySelector('[data-testid=ps-panel]'),
      againLocked: document.documentElement.style.overflow === 'hidden',
    };
  });
  rec.record('launcher-reexpand-and-relock', reopened.panel && reopened.againLocked, JSON.stringify(reopened));

  await page.evaluate(() => {
    document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=btn-menu]')?.click();
  });
  await page.waitForTimeout(300);
  const menu = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const m = root?.querySelector('[data-testid=ps-menu]');
    return {
      open: !!m,
      tasks: !!m?.querySelector('[data-testid=btn-tasks]'),
      summarize: !!m?.querySelector('[data-testid=btn-summarize]'),
      settings: !!m?.querySelector('[data-testid=btn-settings]'),
    };
  });
  rec.record('more-menu-three-items', menu.open && menu.tasks && menu.summarize && menu.settings, JSON.stringify(menu));
  await shot(page, 'smoke-05-more-menu.png');

  // 「整理本次对话」：仅填入输入框
  await page.evaluate(() => {
    document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=btn-summarize]')?.click();
  });
  await page.waitForTimeout(300);
  const summarized = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return {
      text: root?.querySelector('[data-testid=ps-composer]')?.value ?? '',
      menuClosed: !root?.querySelector('[data-testid=ps-menu]'),
    };
  });
  rec.record(
    'summarize-fills-composer',
    summarized.text.includes('提炼成一篇笔记') && summarized.menuClosed,
    JSON.stringify(summarized),
  );

  // ---- 7. 更多菜单 → 笔记与任务（tasks layer，A3 任务卡形态 + 全屏打开） ----
  await page.evaluate(() => {
    document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=btn-menu]')?.click();
  });
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=btn-tasks]')?.click();
  });
  await page.waitForTimeout(400);
  const tasksLayer = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const layer = root?.querySelector('[data-testid=ps-tasks-layer]');
    return {
      layer: !!layer,
      fullscreen: !!layer?.querySelector('[data-testid=btn-tasks-fullscreen]'),
      empty: !!layer?.querySelector('[data-testid=tasks-empty]'),
    };
  });
  rec.record('tasks-layer-open', tasksLayer.layer && tasksLayer.fullscreen, JSON.stringify(tasksLayer));
  await shot(page, 'smoke-06-tasks-layer.png');

  // ---- 8. 历史层（顶栏标题进入）与关闭 ----
  await page.keyboard.press('Escape'); // 关 tasks layer
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=btn-history]')?.click();
  });
  await page.waitForTimeout(400);
  const historyLayer = await inShadow('[data-testid=ps-history-layer]');
  await shot(page, 'smoke-07-history-layer.png');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const historyClosed = !(await inShadow('[data-testid=ps-history-layer]'));
  rec.record('history-layer-open-and-esc', historyLayer && historyClosed, `open=${historyLayer} closed=${historyClosed}`);

  // ---- 8b. ＋ 弹出层：快捷指令/自定义指令/引用管理入口 ----
  await page.evaluate(() => {
    document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=btn-plus]')?.click();
  });
  await page.waitForTimeout(300);
  const plusPop = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const pop = root?.querySelector('[data-testid=plus-pop]');
    return {
      open: !!pop,
      chips: pop?.querySelectorAll('.chip').length ?? 0,
      custom: !!pop?.querySelector('[data-testid=btn-custom-cmd]'),
      sources: !!pop?.querySelector('[data-testid=btn-sources]'),
    };
  });
  rec.record(
    'plus-pop-entries',
    plusPop.open && plusPop.chips > 0 && plusPop.custom && plusPop.sources,
    JSON.stringify(plusPop),
  );
  await shot(page, 'smoke-11-plus-pop.png');

  // ---- 9. 卸载恢复：刷新页面后宿主不被遗留锁死 ----
  await page.reload();
  await page.waitForTimeout(1500);
  const afterReload = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return {
      rootOverflow: document.documentElement.style.overflow,
      bodyPosition: getComputedStyle(document.body).position,
      hasHost: !!root,
    };
  });
  // autoExpand 默认 true → 刷新后浮窗自动展开，锁定应重新存在（视为合法）；
  // 关键断言：宿主存在且样式与展开态自洽（展开=锁定，收起=恢复），此处只验证无"面板不在但锁死"的孤儿态
  const panelVisible = await inShadow('[data-testid=ps-panel]');
  const consistent = panelVisible
    ? afterReload.rootOverflow === 'hidden'
    : afterReload.rootOverflow !== 'hidden' && afterReload.bodyPosition !== 'fixed';
  rec.record('reload-scroll-lock-consistent', afterReload.hasHost && consistent, JSON.stringify({ ...afterReload, panelVisible }));

  await ctrl.close().catch(() => {});
  await page.close().catch(() => {});
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch {}
  server.kill();
  process.exit(2);
}
server.kill();
process.exit(rec.finish() ? 0 : 1);
