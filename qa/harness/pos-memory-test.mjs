// 面板位置记忆（U5）验证：对话框记住上次关闭（收缩）时的位置。
// 场景：
//  S1. 老用户回归（仅球位记忆、无 panelPos）→ 仍按球锚点展开（行为不回归）
//  S2. 全局 panelPos 记忆 + 新标签页（无镜像）→ 直接在记忆位置展开
//  S3. 主链路：拖 header 到左上 → 收起 → 重开，回到拖后位置（主诉修复）
//  S4. 收起状态下挪球 → 重开面板仍在记忆位置（不再被球重新锚定）
//  S5. 调宽：左右球锚、记忆位置均固定右缘，左缘跟随指针，收起重开不漂移
//  S6. 展开态 F5：首帧即在记忆位置（无右下角占位→跳转）
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';

const rec = makeRecorder('pos-memory');
const ctx = await launchEdge(); // 视口 1280×900
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;

try {
  await ctx.route('https://example.com/', (route) => route.fulfill({
    contentType: 'text/html', body: '<!DOCTYPE html><title>位置记忆测试</title>',
  }));
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  const setUi = async (ui) => {
    await ctrl.evaluate(async (patch) => {
      const cur = (await chrome.storage.local.get(['ps.ui', 'ps.settings'])) ?? {};
      await chrome.storage.local.set({
        'ps.ui': patch, // 整体替换，场景间互不污染
        'ps.settings': { ...(cur['ps.settings'] ?? {}), autoExpand: false },
      });
    }, ui);
  };
  const readUi = () => ctrl.evaluate(async () => (await chrome.storage.local.get('ps.ui'))['ps.ui']);
  const hostPos = (page) =>
    page.evaluate(() => {
      const h = document.getElementById('__pagesquire_host__');
      if (!h) return null;
      const r = h.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top) };
    });
  const openPanel = async (page) => {
    if ((await page.getByTestId('ps-panel').count()) !== 1) {
      await page.getByTestId('ps-ball').click();
    }
    await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });
    await page.waitForTimeout(300); // 等异步读回与落盘稳定
  };
  const dragBy = async (page, from, dx, dy, during) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(from.x + (dx * i) / 12, from.y + (dy * i) / 12);
      await page.waitForTimeout(20);
    }
    await during?.();
    await page.mouse.up();
    await page.waitForTimeout(400); // setUiState + 镜像落盘
  };
  // 同时检查拖动中的实际边界和松手后的状态，防止只改宽度、松手回跳等问题。
  const resize = async (page, id, dx, expectedShift = dx) => {
    const panel = page.getByTestId('ps-panel');
    const before = await panel.boundingBox();
    const handle = await page.getByTestId('btn-resize').boundingBox();
    let during;
    await dragBy(page, { x: handle.x + 3, y: handle.y + 200 }, dx, 0, async () => {
      during = await panel.boundingBox();
    });
    const after = await panel.boundingBox();
    const ui = await readUi();
    const mirror = await page.evaluate(() => JSON.parse(sessionStorage.getItem('__pagesquire_ui__')));
    rec.record(id,
      [during, after].every(r => near(r.x, before.x + expectedShift) && near(r.y, before.y)
        && near(r.x + r.width, before.x + before.width, 1))
      && near(after.width, ui.panelWidth) && near(after.width, mirror.w)
      && (ui.panelPos ? near(after.x, ui.panelPos.x) && near(after.x, mirror.panel?.x) : !mirror.panel),
      JSON.stringify({ before, dx, during, after, storageX: ui.panelPos?.x, mirrorX: mirror.panel?.x }));
  };
  const newPage = async (url = 'https://example.com/') => {
    const page = await ctx.newPage();
    await page.bringToFront();
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForTimeout(1200); // 覆盖注入 + 异步读回窗口
    return page;
  };

  // ---------- S1. 老用户回归：仅球位记忆 → 按球锚点展开（旧行为不变） ----------
  await setUi({ floatingVisible: false, ballPos: { x: 1000, y: 700 }, panelWidth: 400 });
  const q1 = await newPage();
  await openPanel(q1);
  const s1 = await hostPos(q1);
  // 球左缘 1000 + 36 宽 - 面板宽 400 = 636；y 被钳进视口（顶 8）
  rec.record('S1-legacy-ball-anchor', near(s1.x, 636) && near(s1.y, 8),
    `expect(636,8) got(${s1.x},${s1.y})`);
  await resize(q1, 'S1b-right-ball-widen', -50);
  rec.record('S1c-right-ball-still-anchored', !(await readUi()).panelPos);
  await q1.setViewportSize({ width: 390, height: 844 });
  await q1.locator('[data-testid="ps-panel"][data-width="374"]').waitFor({ timeout: 5000 });
  rec.record('S1c-narrow-keeps-preference', (await readUi()).panelWidth === 450);
  await resize(q1, 'S1c-narrow-from-displayed-width', 10);
  await q1.close();

  await setUi({ floatingVisible: false, ballPos: { x: 120, y: 700 }, panelWidth: 400 });
  const left = await newPage();
  await openPanel(left);
  await resize(left, 'S1d-left-ball-widen', -50);
  await resize(left, 'S1e-left-edge-clamp', -68, -62);
  await resize(left, 'S1f-min-width', 200, 152);
  await left.close();

  // ---------- S2. 全局 panelPos + 新标签页（无镜像）→ 记忆位置展开 ----------
  await setUi({ floatingVisible: false, panelPos: { x: 60, y: 40 }, panelWidth: 400 });
  const q2 = await newPage();
  await openPanel(q2);
  const s2 = await hostPos(q2);
  rec.record('S2-storage-panelpos-restore', near(s2.x, 60) && near(s2.y, 40),
    `expect(60,40) got(${s2.x},${s2.y})`);
  await shot(q2, 'pos-memory-02-storage-restore.png');
  await q2.close();

  // ---------- S3. 主链路：拖 header → 收起 → 重开回到拖后位置 ----------
  await setUi({ floatingVisible: false }); // 无任何位置记忆，球默认右下(1214,834)
  const p = await newPage();
  await openPanel(p);
  const p0 = await hostPos(p); // 默认锚点 ≈ (860,260)
  // A3 顶栏拖拽点：会话标题按钮占左侧 ~2/3，动作按钮占右端——中段间隙（~x+290）可拖
  await dragBy(p, { x: p0.x + 290, y: p0.y + 27 }, -420, -300);
  const p1 = await hostPos(p);
  rec.record('S3a-header-drag-moves-panel', p1.x < p0.x - 300 && (p1.y < p0.y - 150 || p1.y <= 10), // y 触顶钳制（clampPanelPos 上限 8）同样算移动生效
    `p0(${p0.x},${p0.y}) → p1(${p1.x},${p1.y})`);
  await shot(p, 'pos-memory-01-header-dragged.png');
  const ui1 = await readUi();
  const mir1 = await p.evaluate(() => sessionStorage.getItem('__pagesquire_ui__'));
  const mir1Panel = (() => { try { return JSON.parse(mir1).panel; } catch { return null; } })();
  rec.record('S3b-panelpos-persisted',
    !!ui1?.panelPos && near(ui1.panelPos.x, p1.x) && near(ui1.panelPos.y, p1.y)
      && !!mir1Panel && near(mir1Panel.x, p1.x) && near(mir1Panel.y, p1.y),
    `storage=${JSON.stringify(ui1?.panelPos)} mirror=${mir1} p1(${p1.x},${p1.y})`);
  // 收起 → 重开：回到拖后位置（主诉：不再回默认锚点）
  await p.getByTestId('btn-collapse').click();
  await p.waitForTimeout(300);
  await openPanel(p);
  const p2 = await hostPos(p);
  rec.record('S3c-reopen-at-remembered-pos', near(p2.x, p1.x) && near(p2.y, p1.y),
    `p1(${p1.x},${p1.y}) reopen(${p2.x},${p2.y})`);
  await shot(p, 'pos-memory-03-reopen-remembered.png');

  // ---------- S4. 收起状态下挪球 → 重开仍在记忆位置（不被球重新锚定） ----------
  await p.getByTestId('btn-collapse').click();
  await p.waitForTimeout(300);
  const ballBox = await p.getByTestId('ps-ball').boundingBox();
  await dragBy(p, { x: ballBox.x + ballBox.width / 2, y: ballBox.y + ballBox.height / 2 }, -200, -150);
  let uiBall = null;
  for (let i = 0; i < 10; i++) {
    uiBall = await readUi();
    if (uiBall?.ballPos) break;
    await p.waitForTimeout(200);
  }
  rec.record('S4a-ball-move-persisted', !!uiBall?.ballPos, `ballPos=${JSON.stringify(uiBall?.ballPos)}`);
  await openPanel(p);
  const p3 = await hostPos(p);
  rec.record('S4b-panel-not-reattached-to-ball', near(p3.x, p1.x) && near(p3.y, p1.y),
    `p1(${p1.x},${p1.y}) reopen(${p3.x},${p3.y})`);

  // ---------- S5. 调宽：有记忆位置时也只移动左边；收起重开不漂移 ----------
  await resize(p, 'S5a-widen-fixed-right', -80);
  await resize(p, 'S5a-narrow-fixed-right', 30);
  const afterR = await hostPos(p);
  await p.getByTestId('btn-collapse').click();
  await p.waitForTimeout(300);
  await openPanel(p);
  const p4 = await hostPos(p);
  rec.record('S5b-reopen-after-resize-same-pos', near(p4.x, afterR.x) && near(p4.y, afterR.y),
    `(${afterR.x},${afterR.y}) reopen(${p4.x},${p4.y})`);

  // ---------- S6. 展开态 F5：首帧即在记忆位置（无占位→跳转） ----------
  await p.addInitScript((t) => {
    window.__pos = { first: null, frames: 0, outlier: false };
    const near2 = (a, b) => Math.abs(a - b) <= 2;
    const tick = () => {
      window.__pos.frames++;
      const h = document.getElementById('__pagesquire_host__');
      if (h) {
        const r = h.getBoundingClientRect();
        const x = Math.round(r.left);
        const y = Math.round(r.top);
        if (window.__pos.first === null) window.__pos.first = { x, y };
        if (!near2(x, t.x) || !near2(y, t.y)) window.__pos.outlier = true;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, p4);
  await p.bringToFront();
  await p.reload({ waitUntil: 'load' });
  await p.waitForTimeout(1500);
  const probe = await p.evaluate(() => window.__pos);
  rec.record('S6-refresh-first-frame-at-remembered',
    !!probe?.first && near(probe.first.x, p4.x) && near(probe.first.y, p4.y)
      && !probe.outlier && probe.frames > 10,
    `first(${probe?.first?.x},${probe?.first?.y}) expect(${p4.x},${p4.y}) outlier=${probe?.outlier} frames=${probe?.frames}`);
  await shot(p, 'pos-memory-04-refresh-open.png');
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
