// emoji 去除冒烟：浮窗菜单/抽屉删除按钮/popup 齿轮均正常渲染，可见文本无彩色 emoji。
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';

const rec = makeRecorder('emoji-smoke');
const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    // autoExpand 归一化：flash-test E 场景会遗留 true，面板自动展开则无球可点
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': { ...cur, autoExpand: false },
    });
  });

  // ---------- 浮窗：菜单文案 + 抽屉删除按钮（trash SVG） ----------
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  const menuTexts = await p.getByTestId('ps-menu').locator('button').allTextContents();
  rec.record('menu-texts-no-emoji', menuTexts.join('|') === '历史会话|任务队列|设置',
    `texts=${JSON.stringify(menuTexts)}`);
  await p.getByTestId('btn-history').click();
  await p.locator('.session-item').first().waitFor({ timeout: 3000 });
  const delSvg = await p.locator('.session-item .del svg').count();
  rec.record('drawer-del-svg', delSvg >= 1, `svg count=${delSvg}`);
  // 删除按钮 hover 才可见（既有设计）：悬停后截图供视觉核验
  await p.locator('.session-item').first().hover();
  await p.waitForTimeout(300);
  await shot(p, 'emoji-smoke-01-drawer.png');

  // ---------- popup：齿轮按钮 SVG ----------
  const pop = await openExtPage(ctx, extId, 'popup.html');
  const gearSvg = await pop.getByTestId('popup-settings').locator('svg').count();
  rec.record('popup-gear-svg', gearSvg === 1, `svg count=${gearSvg}`);
  await shot(pop, 'emoji-smoke-02-popup.png');

  await pop.close();
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
