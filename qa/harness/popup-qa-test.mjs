// 任务台「页面问答」死按钮修复验证：
//  S1. popup.html 直接以标签页打开（无来源参数，如快捷键 open-tasks）→ 按钮隐藏
//  S2. 面板「任务 Tab→全屏打开」（带 ?summon=来源页）→ 按钮可见 → 点击唤回来源页浮窗
//      + 激活来源标签页 + 任务台标签页自动关闭（1b：原「⋯→任务队列」入口已删，open.page 语义不变）
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';

const rec = makeRecorder('popup-qa');
const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': { ...cur, autoExpand: false },
    });
  });

  // ---------- S1. 无来源参数的标签页形态 → 按钮隐藏 ----------
  const p1 = await openExtPage(ctx, extId, 'popup.html');
  await p1.waitForTimeout(800); // 等 checked 判定完成
  const qaCount1 = await p1.getByTestId('popup-qa').count();
  rec.record('S1-no-param-hidden', qaCount1 === 0, `popup-qa count=${qaCount1}`);
  await p1.close();

  // ---------- S2. 任务 Tab「全屏打开」→ 唤回来源页 ----------
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(300);

  const popPromise = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
  await p.getByTestId('tab-tasks').click();
  await p.getByTestId('btn-tasks-fullscreen').click();
  const pop = await popPromise;
  const popUrl = pop ? pop.url() : '';
  rec.record('S2a-opened-with-summon-param', !!pop && popUrl.includes('popup.html?summon='),
    `url=${popUrl}`);
  // 按钮 in source page form should appear
  await pop?.getByTestId('popup-qa').waitFor({ timeout: 5000 });
  rec.record('S2b-button-visible', true, 'popup-qa 可见（有来源参数）');
  const closePromise = pop?.waitForEvent('close', { timeout: 8000 }).catch(() => null);
  await pop?.getByTestId('popup-qa').click();
  const closed = (await closePromise) !== null;
  rec.record('S2c-console-tab-closed', closed, '任务台标签页已自动关闭');
  await p.waitForTimeout(600);
  const vis = await p.evaluate(() => document.visibilityState);
  const panel = await p.getByTestId('ps-panel').count();
  rec.record('S2d-source-tab-activated-panel-visible', vis === 'visible' && panel === 1,
    `visibility=${vis} panel=${panel}`);
  await shot(p, 'popup-qa-01-back-to-page.png');

  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
