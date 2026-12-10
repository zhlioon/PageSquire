// 设置页顶栏版本号验证：
//  V1. 常规设置页顶栏出现 opt-version，文本与构建 manifest.json 的 version 完全相等
//  V2. 版本号在顶栏内可见、与品牌名同一行且位于其右侧（1280×900）
//  V3. 窄窗口（720×900）页面不横向溢出，保存状态文字仍可见
//  V4. 版本号文本不含字母 v（只显示版本号本身，无 v/版本 等前后缀）
// 反向验证：PS_DIST=dist-baseline（0.5.1 基线无版本号元素）时 V1 必须失败。
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const manifestVersion = JSON.parse(fs.readFileSync(path.join(L.DIST, 'manifest.json'), 'utf8')).version;
const rec = L.makeRecorder('options-version');
const ctx = await L.launchEdge({ width: 1280, height: 900 });
try {
  const extId = await L.getExtId(ctx);
  const page = await L.openExtPage(ctx, extId, 'options.html');
  // 与 migration-settings-test 同口径：写 key + wizardDone 跳过首次配置向导，进常规设置页
  await page.evaluate(async () => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...cur, llmApiKey: 'smoke-key', llmModel: 'smoke-model' },
      'ps.wizardDone': true,
    });
  });
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await page.locator('.opt-topbar').waitFor({ timeout: 8000 });

  // ---------- V1. 版本号元素存在且与 manifest version 完全相等 ----------
  const ver = page.getByTestId('opt-version');
  const verCount = await ver.count();
  const verText = verCount === 1 ? ((await ver.textContent()) ?? '').trim() : '';
  rec.record('V1-version-shown-matches-manifest', verCount === 1 && verText === manifestVersion,
    `text="${verText}" manifest=${manifestVersion}`);

  // ---------- V2. 顶栏内可见、与品牌名同一行且在其右侧（1280×900） ----------
  await L.shot(page, 'options-version-01-topbar.png');
  const layout = await page.evaluate(() => {
    const brandText = document.querySelector('.opt-brand > span');
    const verEl = document.querySelector('[data-testid="opt-version"]');
    const topbar = document.querySelector('.opt-topbar');
    if (!(brandText instanceof HTMLElement) || !(verEl instanceof HTMLElement) || !(topbar instanceof HTMLElement)) return null;
    const b = brandText.getBoundingClientRect();
    const v = verEl.getBoundingClientRect();
    const t = topbar.getBoundingClientRect();
    return {
      visible: v.width > 0 && v.height > 0,
      inTopbar: v.top >= t.top && v.bottom <= t.bottom,
      sameRow: Math.abs((b.top + b.bottom) / 2 - (v.top + v.bottom) / 2) < 6, // 垂直中心接近 = 同一行
      onRight: v.left >= b.right,
    };
  });
  rec.record('V2-version-inline-with-brand', !!layout && layout.visible && layout.inTopbar && layout.sameRow && layout.onRight,
    `layout=${JSON.stringify(layout)}`);

  // ---------- V3. 窄窗口不横向溢出、保存状态仍可见 ----------
  await page.setViewportSize({ width: 720, height: 900 });
  await page.waitForTimeout(300);
  const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  const verVisibleNarrow = await ver.isVisible();
  const saveVisible = await page.getByTestId('opt-save-state').isVisible();
  await L.shot(page, 'options-version-03-narrow.png');
  rec.record('V3-narrow-no-overflow-save-visible', noOverflow && verVisibleNarrow && saveVisible,
    `overflow=${!noOverflow} verVisible=${verVisibleNarrow} saveVisible=${saveVisible}`);

  // ---------- V4. 文本不含字母 v ----------
  rec.record('V4-no-v-in-text', verText !== '' && !verText.toLowerCase().includes('v'), `text="${verText}"`);

  await page.close();
} catch (e) {
  console.error('SUITE ERROR:', e);
  try { await ctx.close(); } catch { /* ignore */ }
  process.exit(2);
}
process.exit(rec.finish() ? 0 : 1);
