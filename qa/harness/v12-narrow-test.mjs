// V12/V3 快检套件：390px 窄视口 + 输入框高度自适应（随内容增减/上限夹紧/长内容内滚）。
// 依据 docs/migration-matrix.md V12（窄窗口）；V3 断言 2026-12-01 随手动拖拽调高移除改写。
// 运行：PS_QA_PROFILE=<独立profile> timeout 300 node v12-narrow-test.mjs
import { launchEdge, getExtId, openExtPage, makeRecorder } from './lib.mjs';

const rec = makeRecorder('v12-narrow');
const ctx = await launchEdge({ width: 390, height: 780 });
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async () => {
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.ui': { floatingVisible: false }, 'ps.settings': { ...s, autoExpand: false } });
  });
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1500);
  const ballVisible = await p.getByTestId('ps-ball').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.right <= window.innerWidth && r.bottom <= window.innerHeight && r.width > 0;
  });
  rec.record('V12a-launcher-in-viewport-390px', ballVisible);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 6000 });
  await p.waitForTimeout(600);
  const panel = await p.getByTestId('ps-panel').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), w: Math.round(r.width), right: Math.round(r.right), vw: window.innerWidth, over: r.right > window.innerWidth + 1 || r.x < -1 };
  });
  rec.record('V12b-panel-clamped-390px', !panel.over, JSON.stringify(panel)); // 已知缺陷 D4：430 最小宽 > 视口
  // V3（2026-12-01 自适应轮）：随内容行数增减 + 清空回落 + 超上限停住转内滚；
  // 键盘调高/双击复位已随手动拖拽一并移除（composer-resize testid 不应存在）
  const h = () => p.getByTestId('ps-composer').evaluate((el) => Math.round(el.getBoundingClientRect().height));
  const h0 = await h();
  await p.getByTestId('ps-composer').focus();
  for (let i = 0; i < 2; i++) {
    await p.keyboard.type(`行${i + 1}`);
    await p.keyboard.press('Shift+Enter'); // Enter=发送，换行必须 Shift+Enter
  }
  await p.waitForTimeout(200);
  const h3 = await h(); // 3 行（含末尾空行）≈ 32~72px 带（23.8px/行 + 取整）
  await p.getByTestId('ps-composer').fill('');
  await p.waitForTimeout(200);
  const hReset = await h();
  const handleGone = (await p.getByTestId('composer-resize').count()) === 0;
  rec.record('V3a-autogrow-and-reset', h0 === 32 && h3 > 64 && h3 < 92 && hReset === 32 && handleGone,
    `h0=${h0} 3行=${h3} 清空=${hReset} handleGone=${handleGone}`);
  // V3b 超上限：30 行 → 恰在本视口上限（280，workspace=644 时三项上限的最小值）停住并转框内滚动
  await p.getByTestId('ps-composer').fill(Array.from({ length: 30 }, (_, i) => `第${i + 1}行`).join('\n'));
  await p.waitForTimeout(300);
  const capped = await p.getByTestId('ps-composer').evaluate((el) => ({
    h: Math.round(el.getBoundingClientRect().height),
    inner: el.scrollHeight > el.clientHeight,
  }));
  rec.record('V3b-over-cap-stops-at-280', capped.h === 280 && capped.inner, JSON.stringify(capped));
  // V3c 长内容：输入框自身内滚 + 输入框内滚动不联动消息区。注意 msgs 贴底（钉底程序
  // 滚动）是正常行为，其 scrollTop 终值随消息高度变化，不能作为「内容外泄」依据
  // （D1 修复去掉 smooth 后贴底瞬时完成，旧断言 <100 依赖动画中间态，不可靠）
  await p.getByTestId('ps-composer').fill('长'.repeat(600));
  await p.waitForTimeout(300);
  const inner = await p.getByTestId('ps-composer').evaluate((el) => el.scrollHeight > el.clientHeight);
  const msgsTopBefore = await p.getByTestId('ps-messages').evaluate((el) => Math.round(el.scrollTop));
  await p.getByTestId('ps-composer').evaluate((el) => {
    el.scrollTop += 40; // 输入框内滚（不触发 focus 联动）
  });
  await p.waitForTimeout(150);
  const msgsTopAfter = await p.getByTestId('ps-messages').evaluate((el) => Math.round(el.scrollTop));
  rec.record('V3c-long-content-inner-scroll', inner && msgsTopAfter === msgsTopBefore,
    `inner=${inner} msgsTop ${msgsTopBefore}→${msgsTopAfter}(应相等=无联动)`);
} catch (e) { rec.record('SUITE-ERROR', false, String(e).slice(0, 150)); }
finally { await ctx.close(); }
process.exit(rec.finish() ? 0 : 1);
