// 刷新闪现回归验证：面板节点在整页加载期间是否出现过（rAF 采样 + 逐帧查 shadowRoot）。
// 场景：
//  A. floatingVisible=false 首次进入（无镜像）→ 全程不得出现面板
//  B. 展开面板后 F5（镜像=1）→ 面板应从首帧即在、最终仍在（不闪成球）
//  C. 收起面板后 F5（镜像=0）→ 全程不得出现面板（本次修复的主诉场景）
//  D. 跨站导航（另一 origin，无镜像，floatingVisible=false）→ 全程不得出现面板
//  E. autoExpand=true + 无镜像 → 面板应（异步读回后）出现并保持
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';

const rec = makeRecorder('flash-test');
const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  const setStorage = async (patchUi, patchSettings) => {
    await ctrl.evaluate(async ({ ui, s }) => {
      const cur = (await chrome.storage.local.get(['ps.ui', 'ps.settings'])) ?? {};
      await chrome.storage.local.set({
        'ps.ui': { ...(cur['ps.ui'] ?? {}), ...ui },
        'ps.settings': { ...(cur['ps.settings'] ?? {}), ...s },
      });
    }, { ui: patchUi, s: patchSettings });
  };

  // 每次导航前注入：从 document_start 起每帧检查 host 的 shadowRoot 里是否出现过面板/球
  const armFlashProbe = (page) =>
    page.addInitScript(() => {
      window.__ps = { panelSeen: false, ballSeen: false, panelFirst: null, ballFirst: null, frames: 0 };
      const tick = () => {
        window.__ps.frames++;
        const host = document.getElementById('__pagesquire_host__');
        if (host) {
          const sr = host.shadowRoot;
          if (sr?.querySelector('[data-testid="ps-panel"]')) {
            if (window.__ps.panelFirst === null) window.__ps.panelFirst = window.__ps.frames;
            window.__ps.panelSeen = true;
          }
          if (sr?.querySelector('[data-testid="ps-ball"]')) {
            if (window.__ps.ballFirst === null) window.__ps.ballFirst = window.__ps.frames;
            window.__ps.ballSeen = true;
          }
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  const readProbe = (page) => page.evaluate(() => window.__ps);

  // ---------- A. 收起态首次进入（无镜像，模拟老 bug 触发条件） ----------
  await setStorage({ floatingVisible: false }, { autoExpand: false });
  const p1 = await ctx.newPage();
  armFlashProbe(p1);
  await p1.bringToFront();
  await p1.goto('https://example.com/', { waitUntil: 'load' });
  await p1.waitForTimeout(1500); // 覆盖注入(document_idle)+异步读回窗口
  const a = await readProbe(p1);
  rec.record('A-no-mirror-collapsed', !a.panelSeen && a.ballSeen,
    `panelSeen=${a.panelSeen} ballSeen=${a.ballSeen} frames=${a.frames}`);
  await p1.close();

  // ---------- B. 展开后 F5（镜像=1，同步恢复） ----------
  const p2 = await ctx.newPage();
  armFlashProbe(p2);
  await p2.bringToFront();
  await p2.goto('https://example.com/', { waitUntil: 'load' });
  await p2.getByTestId('ps-ball').click();
  await p2.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p2.waitForTimeout(300);
  await p2.reload({ waitUntil: 'load' });
  await p2.waitForTimeout(1200);
  const b = await readProbe(p2);
  rec.record('B-refresh-expanded', b.panelSeen && !b.ballSeen,
    `panelSeen=${b.panelSeen} ballSeen=${b.ballSeen} panelFirst=${b.panelFirst} ballFirst=${b.ballFirst}`);
  await p2.close();
  // B 点开过面板 → 全局 floatingVisible=true；归一化，避免污染后续场景的异步读回结果
  await setStorage({ floatingVisible: false }, {});

  // ---------- C. 收起后 F5（镜像=0，主诉场景：不得闪现面板） ----------
  const p3 = await ctx.newPage();
  armFlashProbe(p3);
  await p3.bringToFront();
  await p3.goto('https://example.com/', { waitUntil: 'load' });
  await p3.getByTestId('ps-ball').click();
  await p3.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p3.getByTestId('btn-collapse').click(); // 收起（写镜像=0 与 floatingVisible=false）
  await p3.waitForTimeout(300);
  await p3.reload({ waitUntil: 'load' });
  await p3.waitForTimeout(1500);
  const c = await readProbe(p3);
  const cMirror = await p3.evaluate(() => {
    // 镜像为 JSON 快照（U5 起含布局字段）；兼容旧 '0'/'1' 纯字符串
    const raw = sessionStorage.getItem('__pagesquire_ui__');
    if (raw === '0') return '0';
    try {
      const m = JSON.parse(raw);
      return m && m.v === 0 ? '0' : 'other';
    } catch {
      return raw;
    }
  });
  rec.record('C-refresh-collapsed-noflash', !c.panelSeen && c.ballSeen && cMirror === '0',
    `panelSeen=${c.panelSeen} ballSeen=${c.ballSeen} mirror=${cMirror} frames=${c.frames}`);
  await shot(p3, 'flash-test-C.png');
  await p3.close();

  // ---------- D. 跨站导航（无镜像 + 全局收起态） ----------
  const p4 = await ctx.newPage();
  armFlashProbe(p4);
  await p4.bringToFront();
  await p4.goto('https://example.org/', { waitUntil: 'load', timeout: 45000 });
  await p4.waitForTimeout(1500);
  const d = await readProbe(p4);
  rec.record('D-cross-origin-collapsed', !d.panelSeen && d.ballSeen,
    `panelSeen=${d.panelSeen} ballSeen=${d.ballSeen}`);
  await p4.close();

  // ---------- E. autoExpand=true：首载允许"球→面板"纠偏（镜像回填），F5 必须即时恢复 ----------
  await setStorage({}, { autoExpand: true });
  const p5 = await ctx.newPage();
  armFlashProbe(p5);
  await p5.bringToFront();
  await p5.goto('https://example.com/', { waitUntil: 'load' });
  await p5.waitForTimeout(1500);
  const e1 = await readProbe(p5);
  const e1Open = await p5.getByTestId('ps-panel').count();
  rec.record('E1-auto-expand-opens', e1.panelSeen && e1Open === 1,
    `panelSeen=${e1.panelSeen} panelNow=${e1Open}`);
  await p5.reload({ waitUntil: 'load' });
  await p5.waitForTimeout(1200);
  const e2 = await readProbe(p5);
  rec.record('E2-auto-expand-refresh-instant', e2.panelSeen && !e2.ballSeen,
    `panelSeen=${e2.panelSeen} ballSeen=${e2.ballSeen} panelFirst=${e2.panelFirst} ballFirst=${e2.ballFirst}`);
  await p5.close();

  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
