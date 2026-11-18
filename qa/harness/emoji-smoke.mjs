// emoji 去除冒烟：浮窗「＋」弹出层/历史 Tab 删除按钮/popup 齿轮均正常渲染，可见文本无彩色 emoji。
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

  // ---------- 浮窗：「＋」弹出层文案 + 历史 Tab 删除按钮（trash SVG） ----------
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
  const popTexts = await p.getByTestId('plus-pop').locator('button').allTextContents();
  // 三个核心项（页面总结/＋自定义指令/引用管理）齐备且不含「设置」（1c 起设置上移顶栏齿轮）；
  // 库内可能存有自定义指令（追加项），断言包含而非全等
  const coreOk =
    ['页面总结', '＋ 自定义指令', '引用管理'].every((t) => popTexts.includes(t)) && !popTexts.includes('设置');
  rec.record('plus-pop-texts-no-emoji', coreOk, `texts=${JSON.stringify(popTexts)}`);
  await shot(p, 'emoji-smoke-01-plus-pop.png');
  await p.getByTestId('btn-plus').click(); // 收起弹出层
  await p.getByTestId('btn-history').click();
  await p.getByTestId('ps-history-layer').waitFor({ timeout: 3000 });
  await p.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]').first().waitFor({ timeout: 3000 });
  // A3：删除按钮 = .history-del（内含 Icon svg）
  const delSvg = await p.locator('[data-testid="ps-history-layer"] .history-del svg').count();
  rec.record('history-del-svg', delSvg >= 1, `svg count=${delSvg}`);
  await p.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]').first().hover();
  await p.waitForTimeout(300);
  await shot(p, 'emoji-smoke-02-history.png');

  // ---------- popup：齿轮按钮 SVG ----------
  const pop = await openExtPage(ctx, extId, 'popup.html');
  const gearSvg = await pop.getByTestId('popup-settings').locator('svg').count();
  rec.record('popup-gear-svg', gearSvg === 1, `svg count=${gearSvg}`);
  await shot(pop, 'emoji-smoke-03-popup.png');

  await pop.close();
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
