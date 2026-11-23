// 悬浮球位置记忆「距边锚点」真机验证（分支 codex/ball-anchor-pos，被测构建 dist-migration）。
// 背景：旧实现存视口左上坐标 {x,y}，每页挂载按当前视口 clamp 后把夹过的值回写镜像/存储——
// 同标签页每经过一个更窄页面球单向缩一点、回宽页面不恢复。修复后记忆存锚点
// {ax, axEdge:'l'|'r', ay, ayEdge:'t'|'b'}（每轴距较近边的距离 + 靠哪条边），
// clamp 只作用显示永不回写；旧 {x,y} 读取时按当前视口归一兼容。
// 用例（headless 下滚动条不占布局宽，模拟「更窄页面」用 setViewportSize——对代码而言
// 滚动条/缩放/窗口变化都是视口宽度变化，属合法模拟）：
//  D1 同视口往返零漂移 + 镜像出现 ballA
//  D2 核心回归：贴右缘球经 1280→1265→1280 右缘间隙恒定，锚点不被夹紧污染（旧实现此步必挂）
//  D3 旧数据兼容：种旧格式 {x,y} → 归一显示 + 视口往返近边距离不变 + 不回写污染
//  D4 左锚：左缘球经 1280→1400 左距不变（不跳右边）
//  D5 极端缩小：贴右缘球缩到 800 仍可见，回 1280 间隙恢复（clamp 未污染记忆）
//  D6 拖拽落盘形状：ps.ui.ballPos 为锚点形状（无 x/y），镜像 ballA 同步
//  D7 跨标签页同步：B 标签页拖球 → A 标签页球位跟随一致
//  D8 面板不回归：拖球后锚点展开/收起回球位；面板拖拽记忆行为不变
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';

const rec = makeRecorder('ball-anchor');
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;

// —— 锚点换算的 Node 侧镜像（与 src/content/ui-layout.ts toBallAnchor/fromBallAnchor 同口径，
//    仅用于算期望值做断言，不参与被测行为） ——
const vw0 = 1280, vh0 = 900; // 基准视口（launchEdge 默认）
const toAnchor = (x, y, vw = vw0, vh = vh0) => ({
  ax: x <= vw / 2 ? x : vw - x,
  axEdge: x <= vw / 2 ? 'l' : 'r',
  ay: y <= vh / 2 ? y : vh - y,
  ayEdge: y <= vh / 2 ? 't' : 'b',
});
const fromAnchor = (a, vw = vw0, vh = vh0) => ({
  x: a.axEdge === 'l' ? a.ax : vw - a.ax,
  y: a.ayEdge === 't' ? a.ay : vh - a.ay,
});

const ctx = await launchEdge(); // 视口 1280×900
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // 每用例整表重置 ps.ui（避免互相污染）；ps.settings 只合并 autoExpand
  const seed = async (ui) => {
    await ctrl.evaluate(async (u) => {
      const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.ui': u, 'ps.settings': { ...cur, autoExpand: false } });
    }, { floatingVisible: false, ...ui });
  };
  const readUi = () =>
    ctrl.evaluate(async () => (await chrome.storage.local.get('ps.ui'))['ps.ui']);
  const ballRect = (page) =>
    page.evaluate(() => {
      const b = document
        .getElementById('__pagesquire_host__')
        ?.shadowRoot?.querySelector('[data-testid="ps-ball"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    });
  const hostRect = (page) =>
    page.evaluate(() => {
      const h = document.getElementById('__pagesquire_host__');
      if (!h) return null;
      const r = h.getBoundingClientRect();
      return { left: Math.round(r.left), top: Math.round(r.top) };
    });
  const mirror = (page) =>
    page.evaluate(() => {
      try {
        return JSON.parse(sessionStorage.getItem('__pagesquire_ui__') ?? 'null');
      } catch {
        return null;
      }
    });
  const vwOf = (page) => page.evaluate(() => window.innerWidth);
  /** 新标签页打开页面并等注入/异步读回窗口（每页 sessionStorage 独立 = 无镜像的干净标签页） */
  const newPage = async (url = 'https://example.com/', wait = 1200) => {
    const page = await ctx.newPage();
    await page.bringToFront();
    await page.setViewportSize({ width: vw0, height: vh0 }); // 显式回到基准视口
    await page.goto(url, { waitUntil: 'load' });
    await page.getByTestId('ps-ball').waitFor({ timeout: 8000 });
    await page.waitForTimeout(wait);
    return page;
  };
  /** 真实鼠标拖球到目标左上角 (tx,ty)：pointerdown 球心 → 分步 move → pointerup（>5px 阈值生效） */
  const dragBallTo = async (page, tx, ty) => {
    const box = await page.getByTestId('ps-ball').boundingBox();
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(cx + ((tx + box.width / 2 - cx) * i) / 10, cy + ((ty + box.height / 2 - cy) * i) / 10);
      await page.waitForTimeout(15);
    }
    await page.mouse.up();
    await page.waitForTimeout(600); // setUiState（异步）+ 镜像落盘
  };
  const setVw = async (page, width) => {
    await page.setViewportSize({ width, height: vh0 });
    await page.waitForTimeout(400); // resize 监听重算显示坐标
  };
  /** 右缘间隙 = 视口右缘 - 球右缘 */
  const rightGap = (page) =>
    page.evaluate(() => {
      const b = document
        .getElementById('__pagesquire_host__')
        ?.shadowRoot?.querySelector('[data-testid="ps-ball"]');
      if (!b) return null;
      return Math.round(window.innerWidth - b.getBoundingClientRect().right);
    });
  /** 把视口调宽再调回，断言右缘间隙恒定 + 锚点未被夹紧污染（D2/D5 共用） */
  const roundTrip = async (page, id, gap0, anchorBefore) => {
    await setVw(page, 1265);
    const gapN = await rightGap(page);
    const mirN = await mirror(page);
    const uiN = await readUi();
    const vwN = await vwOf(page);
    await setVw(page, vw0);
    const gapB = await rightGap(page);
    const mirB = await mirror(page);
    const uiB = await readUi();
    const ok =
      near(gapN, gap0) && near(gapB, gap0)
      && mirN?.ballA?.ax === anchorBefore.ax && mirN?.ballA?.axEdge === anchorBefore.axEdge
      && mirB?.ballA?.ax === anchorBefore.ax && mirB?.ballA?.axEdge === anchorBefore.axEdge
      && uiN?.ballPos?.ax === anchorBefore.ax && uiN?.ballPos?.axEdge === anchorBefore.axEdge
      && uiB?.ballPos?.ax === anchorBefore.ax && uiB?.ballPos?.axEdge === anchorBefore.axEdge;
    rec.record(id, ok,
      `gap0=${gap0} →@1265=${gapN}(vw=${vwN}) →回1280=${gapB}；锚点 ax: mirror(${mirB?.ballA?.ax}/${mirB?.ballA?.axEdge}) storage(${uiB?.ballPos?.ax}/${uiB?.ballPos?.axEdge}) 期望(${anchorBefore.ax}/${anchorBefore.axEdge})`);
  };

  // ---------- D1. 同视口往返零漂移 + 镜像出现 ballA ----------
  await seed({});
  const p1 = await newPage();
  await dragBallTo(p1, 1170, 700);
  const b1 = await ballRect(p1);
  const mir1 = await mirror(p1);
  await p1.reload({ waitUntil: 'load' });
  await p1.getByTestId('ps-ball').waitFor({ timeout: 8000 });
  await p1.waitForTimeout(1200);
  const b2 = await ballRect(p1);
  const mir1b = await mirror(p1);
  rec.record('D1-same-viewport-roundtrip', !!b1 && !!b2 && near(b1.left, b2.left) && near(b1.top, b2.top)
      && !!mir1?.ballA && !!mir1b?.ballA,
    `drag后(${Math.round(b1?.left ?? -1)},${Math.round(b1?.top ?? -1)}) F5后(${Math.round(b2?.left ?? -1)},${Math.round(b2?.top ?? -1)}) Δ(${Math.round(Math.abs((b2?.left ?? 0) - (b1?.left ?? 0)))},${Math.round(Math.abs((b2?.top ?? 0) - (b1?.top ?? 0)))}) ballA=${JSON.stringify(mir1b?.ballA)}`);
  await shot(p1, 'ball-anchor-01-D1.png');
  await p1.close();

  // ---------- D2. 核心回归（旧实现必挂）：贴右缘球跨 1265 往返间隙恒定 ----------
  await seed({});
  const p2 = await newPage();
  await dragBallTo(p2, vw0 - 63, 700); // 球左缘 1217 → 右缘间隙 27
  const gap2 = await rightGap(p2);
  const ui2 = await readUi();
  const anchor2 = ui2?.ballPos; // 拖拽落盘的锚点（期望 ax=63/r）
  rec.record('D2a-right-edge-drag', near(gap2, 27) && anchor2?.ax === 63 && anchor2?.axEdge === 'r',
    `gap=${gap2} ballPos=${JSON.stringify(anchor2)}`);
  if (anchor2?.ax != null) await roundTrip(p2, 'D2b-narrow-roundtrip-no-drift', gap2, anchor2);
  else rec.record('D2b-narrow-roundtrip-no-drift', false, `ballPos 非锚点：${JSON.stringify(anchor2)}`);
  await shot(p2, 'ball-anchor-02-D2.png');
  await p2.close();

  // ---------- D3. 旧数据兼容：种旧格式 {x,y} → 归一显示 + 往返近边距离不变 ----------
  await seed({ ballPos: { x: 1000, y: 700 } }); // 旧坐标格式（无镜像）
  const p3 = await newPage();
  const b3 = await ballRect(p3);
  const gap3a = await rightGap(p3); // 期望 1280-1036=244
  const ui3 = await readUi();
  await setVw(p3, 1265);
  const gap3n = await rightGap(p3);
  await setVw(p3, vw0);
  const gap3b = await rightGap(p3);
  const ui3b = await readUi();
  rec.record('D3-legacy-xy-normalized', !!b3 && near(b3.left, 1000) && near(b3.top, 700)
      && near(gap3a, 244) && near(gap3n, 244) && near(gap3b, 244)
      && ui3?.ballPos?.x === 1000 && ui3b?.ballPos?.x === 1000 && ui3b?.ballPos?.ax === undefined,
    `球(${Math.round(b3?.left ?? -1)},${Math.round(b3?.top ?? -1)}) 右间隙 1280前=${gap3a}@1265=${gap3n}回1280=${gap3b}；ps.ui.ballPos 仍旧格式=${JSON.stringify(ui3b?.ballPos)}`);
  await shot(p3, 'ball-anchor-03-D3.png');
  await p3.close();

  // ---------- D4. 左锚：左缘球跨变宽左距不变 ----------
  await seed({});
  const p4 = await newPage();
  await dragBallTo(p4, 8, 400);
  const b4 = await ballRect(p4);
  const mir4 = await mirror(p4);
  await setVw(p4, 1400);
  const b4w = await ballRect(p4);
  rec.record('D4-left-anchor', !!b4 && !!b4w && near(b4.left, 8) && near(b4w.left, 8) && near(b4w.top, b4.top)
      && mir4?.ballA?.axEdge === 'l',
    `拖后左距=${Math.round(b4?.left ?? -1)} →@1400 左距=${Math.round(b4w?.left ?? -1)} 顶=${Math.round(b4w?.top ?? -1)} ballA=${JSON.stringify(mir4?.ballA)}`);
  await shot(p4, 'ball-anchor-04-D4.png');
  await p4.close();

  // ---------- D5. 极端缩小：贴右缘球缩到 800 仍可见，回 1280 间隙恢复 ----------
  await seed({});
  const p5 = await newPage();
  await dragBallTo(p5, vw0 - 63, 700);
  const gap5 = await rightGap(p5);
  const anchor5 = (await readUi())?.ballPos;
  await setVw(p5, 800);
  const b5s = await ballRect(p5);
  const vw5 = await vwOf(p5);
  const visible = !!b5s && b5s.right <= vw5 && b5s.left >= 0 && b5s.bottom <= vh0;
  await setVw(p5, vw0);
  const gap5b = await rightGap(p5);
  const ui5b = await readUi();
  rec.record('D5-extreme-shrink', visible && near(gap5b, gap5)
      && ui5b?.ballPos?.ax === anchor5?.ax && ui5b?.ballPos?.axEdge === anchor5?.axEdge,
    `gap0=${gap5} 缩到800球=${JSON.stringify(b5s)}(vw=${vw5},可见=${visible}) 回1280 gap=${gap5b} ballPos.ax=${ui5b?.ballPos?.ax}(期望${anchor5?.ax})`);
  await shot(p5, 'ball-anchor-05-D5.png');
  await p5.close();

  // ---------- D6. 拖拽落盘形状：锚点形状 + 镜像同步 ----------
  await seed({});
  const p6 = await newPage();
  await dragBallTo(p6, 500, 300);
  const ui6 = await readUi();
  const mir6 = await mirror(p6);
  const bp = ui6?.ballPos;
  const anchorShape = !!bp && Number.isFinite(bp.ax) && (bp.axEdge === 'l' || bp.axEdge === 'r')
    && Number.isFinite(bp.ay) && (bp.ayEdge === 't' || bp.ayEdge === 'b')
    && bp.x === undefined && bp.y === undefined;
  const sync = !!mir6?.ballA && mir6.ballA.ax === bp?.ax && mir6.ballA.axEdge === bp?.axEdge
    && mir6.ballA.ay === bp?.ay && mir6.ballA.ayEdge === bp?.ayEdge;
  const exp6 = fromAnchor(bp ?? { ax: 0, axEdge: 'l', ay: 0, ayEdge: 't' });
  const b6 = await ballRect(p6);
  rec.record('D6-anchor-shape-persisted', anchorShape && sync && !!b6 && near(exp6.x, b6.left) && near(exp6.y, b6.top),
    `ballPos=${JSON.stringify(bp)} anchor形状=${anchorShape} 镜像ballA=${JSON.stringify(mir6?.ballA)} 还原期望(${Math.round(exp6.x)},${Math.round(exp6.y)}) 实际(${Math.round(b6?.left ?? -1)},${Math.round(b6?.top ?? -1)})`);
  await shot(p6, 'ball-anchor-06-D6.png');
  await p6.close();

  // ---------- D7. 跨标签页同步：B 拖球 → A 跟随 ----------
  await seed({});
  const pa = await newPage();
  const pb = await newPage();
  await dragBallTo(pb, 400, 300);
  const bb = await ballRect(pb);
  await pb.waitForTimeout(600); // storage 事件传播到 A
  const ba = await ballRect(pa);
  rec.record('D7-cross-tab-sync', !!ba && !!bb && near(ba.left, bb.left) && near(ba.top, bb.top),
    `B拖后(${Math.round(bb?.left ?? -1)},${Math.round(bb?.top ?? -1)}) A跟随(${Math.round(ba?.left ?? -1)},${Math.round(ba?.top ?? -1)})`);
  await shot(pa, 'ball-anchor-07-D7-tabA.png');
  await pa.close();
  await pb.close();

  // ---------- D8. 面板不回归：锚点展开/收起回球位 + 面板拖拽记忆 ----------
  await seed({});
  const p8 = await newPage();
  await dragBallTo(p8, 900, 300);
  const b8 = await ballRect(p8);
  await p8.getByTestId('ps-ball').click();
  await p8.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p8.waitForTimeout(400);
  const hOpen = await hostRect(p8);
  const inVp = !!hOpen && hOpen.left >= 0 && hOpen.top >= 0 && hOpen.left <= vw0 && hOpen.top <= vh0;
  await p8.getByTestId('btn-collapse').click();
  await p8.waitForTimeout(400);
  const hBack = await hostRect(p8);
  rec.record('D8a-panel-anchor-and-collapse', inVp && !!hBack && !!b8 && near(hBack.left, b8.left) && near(hBack.top, b8.top),
    `展开host(${hOpen?.left},${hOpen?.top}) 收起host(${hBack?.left},${hBack?.top}) 球(${Math.round(b8?.left ?? -1)},${Math.round(b8?.top ?? -1)}) 视口内=${inVp}`);
  // 面板拖拽记忆（S5 式抽测）：拖 header → 收 → 开回原位
  await p8.getByTestId('ps-ball').click();
  await p8.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p8.waitForTimeout(400);
  const h0 = await hostRect(p8);
  const dfrom = { x: h0.left + 290, y: h0.top + 27 }; // 顶栏可拖间隙（同 pos-memory S3 取点）
  await p8.mouse.move(dfrom.x, dfrom.y);
  await p8.mouse.down();
  for (let i = 1; i <= 10; i++) {
    await p8.mouse.move(dfrom.x - (200 * i) / 10, dfrom.y - (100 * i) / 10);
    await p8.waitForTimeout(15);
  }
  await p8.mouse.up();
  await p8.waitForTimeout(500);
  const h1 = await hostRect(p8);
  await p8.getByTestId('btn-collapse').click();
  await p8.waitForTimeout(300);
  await p8.getByTestId('ps-ball').click();
  await p8.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p8.waitForTimeout(400);
  const h2 = await hostRect(p8);
  rec.record('D8b-panel-drag-memory', near(h2.left, h1.left) && near(h2.top, h1.top),
    `拖后(${h1?.left},${h1?.top}) 收起重开(${h2?.left},${h2?.top})`);
  await shot(p8, 'ball-anchor-08-D8.png');
  await p8.close();

  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
