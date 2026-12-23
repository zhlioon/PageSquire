// 白盒单测：快捷提问第一波的三个纯模块（不开浏览器、不联网）。
// 命令（在仓库任意根目录）：node qa/harness/quick-ask-unit.mjs
// 写法沿 quote-page-selection-unit-test.mjs：esbuild 内存打包真实 TS 模块后断言。
// 覆盖：
//   quick-ask-draft.ts（R6 草稿）：
//     D1 互不覆盖   D2 相同选段恢复   D3 clear/clearAll   D4 上限 50 淘汰最久未读写
//     D5 size       D6 读取刷新使用序（get 也是「读写」）
//   quick-ask-position.ts（R7 定位）：
//     P1 屏幕中央（末行下方、左对齐末行）  P2 选区贴视口底（放上方）
//     P3 选区贴视口顶（下方）              P4 左右夹紧（贴左/贴右/超宽输入）
//     P5 多行选区（左对齐末行、下方按末行）P6 上方空间更大且放得下 → 上方
//     P7 两侧都不放不下整窗：空间大的一侧 + maxHeight（≥120 保 120，不足取可用）
//     P8 极矮视口：合法坐标、渲染高度= min(高, maxHeight) 不越界、被迫重叠取重叠小侧
//     P9 320/360/390 窄窗不越界           P10 repositionQuickAsk 回退与空值
//     P11 clampBoxIntoViewport            P12 quickAskWidth
//   r2 口径（验收问题 2）：maxHeight=所选一侧的可用高度（盒体可长高的上限），不是放置
//     时刻的实测高度——
//     P13 下方/上方放得下：maxHeight=该侧可用高度、与实测高度无关
//     P15 repositionQuickAsk 长高换侧   P16 repositionQuickAsk 长高限高（留空间大的一侧）
//   quick-ask-shortcut.ts（R8 判定）+ shortcuts.ts 元数据：
//     K1 组合匹配/大小写  K2 不匹配（含多修饰）  K3 组合输入中  K4 浮窗内
//     K5 可编辑元素目标   K6 无选区             K7 纯修饰键    K8 keyCode 229
//     M1 META 顺序与文案  M2 默认键 Alt+Q       M3 resolve 兼容老配置（不改写）
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(import.meta.dirname, '../../package.json'))('esbuild');

const bundle = await build({
  stdin: {
    contents: `
export { createQuickAskDrafts, QUICK_ASK_DRAFT_LIMIT } from './src/content/quick-ask-draft';
export {
  placeQuickAsk, repositionQuickAsk, rectsFromRange, clampBoxIntoViewport, quickAskWidth,
  QUICK_ASK_GAP, QUICK_ASK_MARGIN, QUICK_ASK_MIN_BOX_H,
} from './src/content/quick-ask-position';
export { shouldTriggerQuickAsk } from './src/content/quick-ask-shortcut';
export { PANEL_SHORTCUT_META, DEFAULT_PANEL_SHORTCUTS, resolvePanelShortcuts } from './src/shared/shortcuts';
`,
    resolveDir: srcRoot,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const m = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const results = [];
function record(id, fn) {
  try {
    fn();
    results.push({ id, pass: true });
    console.log(`PASS  ${id}`);
  } catch (e) {
    results.push({ id, pass: false, detail: String(e?.message ?? e) });
    console.log(`FAIL  ${id}  -- ${String(e?.message ?? e).slice(0, 300)}`);
  }
}

const VW = 1280, VH = 900;
const M = m.QUICK_ASK_MARGIN, G = m.QUICK_ASK_GAP;
const row = (left, top, right, bottom) => ({ left, top, right, bottom });
const place = (rects, { vw = VW, vh = VH, width = 360, height = 200 } = {}) =>
  m.placeQuickAsk({ rects, viewport: { width: vw, height: vh }, width, height });
const overlap = (rows, b) => {
  let sum = 0;
  for (const r of rows) {
    const w = Math.min(b.right, r.right) - Math.max(b.left, r.left);
    const h = Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top);
    if (w > 0 && h > 0) sum += w * h;
  }
  return sum;
};

// ==================== R6 草稿 ====================
record('D1-different-selections-isolated', () => {
  const d = m.createQuickAskDrafts();
  d.set('金色麦田', '问题甲');
  d.set('紫色葡萄园', '问题乙');
  assert.equal(d.get('金色麦田'), '问题甲');
  assert.equal(d.get('紫色葡萄园'), '问题乙');
  assert.equal(d.size, 2);
});

record('D2-same-selection-restores-and-overwrites', () => {
  const d = m.createQuickAskDrafts();
  d.set('金色麦田', '第一版');
  d.set('金色麦田', '第二版');
  assert.equal(d.get('金色麦田'), '第二版');
  assert.equal(d.size, 1);
});

record('D3-clear-one-and-clearAll', () => {
  const d = m.createQuickAskDrafts();
  d.set('甲', '1');
  d.set('乙', '2');
  d.clear('甲');
  assert.equal(d.get('甲'), undefined);
  assert.equal(d.get('乙'), '2');
  assert.equal(d.size, 1);
  d.clearAll();
  assert.equal(d.size, 0);
  assert.equal(d.get('乙'), undefined);
});

record('D4-limit-50-evicts-least-recently-used', () => {
  const d = m.createQuickAskDrafts(m.QUICK_ASK_DRAFT_LIMIT);
  for (let i = 0; i < 50; i++) d.set(`选段${i}`, `草稿${i}`);
  assert.equal(d.size, 50);
  d.get('选段0'); // 读取刷新使用序：选段0 变最新，选段1 成为最旧
  d.set('选段50', '新草稿'); // 第 51 条 → 淘汰最旧的 选段1
  assert.equal(d.size, 50);
  assert.equal(d.get('选段0'), '草稿0'); // 刚读过的保留
  assert.equal(d.get('选段50'), '新草稿');
  assert.equal(d.get('选段1'), undefined); // 最久未读写被淘汰
  assert.equal(d.get('选段2'), '草稿2');
});

record('D5-write-refreshes-recency-too', () => {
  const d = m.createQuickAskDrafts(m.QUICK_ASK_DRAFT_LIMIT);
  for (let i = 0; i < 50; i++) d.set(`选段${i}`, `草稿${i}`);
  d.set('选段0', '改写'); // 写入刷新使用序：选段1 成为最旧
  d.set('选段50', '新');
  assert.equal(d.get('选段0'), '改写');
  assert.equal(d.get('选段1'), undefined);
  assert.equal(d.get('选段2'), '草稿2');
});

// ==================== R7 定位 ====================
record('P1-center-goes-below-aligned-to-last-row', () => {
  const rows = [row(400, 400, 700, 420)];
  const p = place(rows);
  assert.equal(p.placement, 'below');
  assert.equal(p.left, 400); // 左缘对齐末行左缘
  assert.equal(p.top, 420 + G); // 末行下沿 + 间距
  // r2 口径：maxHeight=下方可用高度（末行下沿到视口底边距），不再是传入的实测高度
  assert.equal(p.maxHeight, VH - M - (420 + G));
  assert.ok(p.left >= M && p.left + 360 <= VW - M && p.top + 200 <= VH - M, '整窗在视口内');
  assert.equal(overlap(rows, { left: p.left, top: p.top, right: p.left + 360, bottom: p.top + 200 }), 0, '不与选区行重叠');
});

record('P2-near-bottom-goes-above', () => {
  const rows = [row(300, 860, 700, 880)];
  const p = place(rows);
  assert.equal(p.placement, 'above');
  assert.equal(p.top, 860 - G - 200);
  assert.ok(p.top >= M, '顶不越出');
  assert.equal(p.maxHeight, 860 - G - M, 'r2 口径：maxHeight=上方可用高度');
  assert.equal(overlap(rows, { left: p.left, top: p.top, right: p.left + 360, bottom: p.top + 200 }), 0);
});

record('P3-near-top-goes-below', () => {
  const rows = [row(300, 10, 700, 30)];
  const p = place(rows);
  assert.equal(p.placement, 'below');
  assert.equal(p.top, 30 + G);
  assert.equal(overlap(rows, { left: p.left, top: p.top, right: p.left + 360, bottom: p.top + 200 }), 0);
});

record('P4-horizontal-clamping', () => {
  const pLeft = place([row(2, 400, 200, 420)]);
  assert.equal(pLeft.left, M, '贴左夹紧到边距');
  const pRight = place([row(1100, 400, 1275, 420)]);
  assert.equal(pRight.left, VW - M - 360, '贴右夹紧：右缘留边距');
  const pOver = place([row(100, 400, 300, 420)], { width: 500 }); // 期望宽度超过视口
  assert.ok(pOver.left >= M && pOver.left + Math.min(500, VW - 16) <= VW - M, '超宽输入仍夹紧');
});

record('P5-multi-line-aligns-below-last-row', () => {
  const rows = [row(120, 300, 900, 320), row(140, 322, 700, 342)];
  const p = place(rows);
  assert.equal(p.placement, 'below');
  assert.equal(p.left, 140, '左缘对齐末行（第二行）左缘');
  assert.equal(p.top, 342 + G, '末行下沿 + 间距');
  assert.equal(overlap(rows, { left: p.left, top: p.top, right: p.left + 360, bottom: p.top + 200 }), 0);
});

record('P6-above-when-bigger-and-fits', () => {
  const rows = [row(300, 700, 700, 720)]; // 下方只剩 900-8-728=164 < 200
  const p = place(rows);
  assert.equal(p.placement, 'above');
  assert.equal(p.top, 700 - G - 200);
  // r2 口径：maxHeight=上方可用高度（700-8-8=684），不再是传入的实测高度
  assert.equal(p.maxHeight, 700 - G - M);
  assert.equal(overlap(rows, { left: p.left, top: p.top, right: p.left + 360, bottom: p.top + 200 }), 0);
});

record('P7-neither-fits-larger-side-with-maxHeight', () => {
  // 下方剩 150、上方剩 100：两侧都放不下整窗（200），取下方（更大、≥120），maxHeight=150
  const rows = [row(300, 116, 700, 734)];
  const belowAvail = VH - M - (734 + G); // 150
  const aboveAvail = 116 - G - M; // 100
  assert.ok(belowAvail > aboveAvail && belowAvail < 200 && belowAvail >= m.QUICK_ASK_MIN_BOX_H);
  const p = place(rows);
  assert.equal(p.placement, 'below');
  assert.equal(p.top, 734 + G);
  assert.equal(p.maxHeight, 150);
  assert.ok(p.top + Math.min(200, p.maxHeight) <= VH - M, '限制后的渲染高度不越出视口');
  assert.equal(overlap(rows, { left: p.left, top: p.top, right: p.left + 360, bottom: p.top + p.maxHeight }), 0, '限制高度后不与行重叠');
});

record('P7b-above-side-chosen-when-larger-under-120-floor', () => {
  // 上方剩 200、下方剩 100：两侧都不足整窗 240，取上方（更大、≥120）；盒底贴首行上沿，
  // 限制高度后的盒体完整落在上方空隙里，顶点不越出视口
  const rows = [row(300, 216, 700, 384)];
  const p = place(rows, { vh: 500, height: 240 });
  const belowAvail = 500 - M - (384 + G); // 100
  const aboveAvail = 216 - G - M; // 200
  assert.ok(aboveAvail > belowAvail && aboveAvail < 240 && aboveAvail >= m.QUICK_ASK_MIN_BOX_H);
  assert.equal(p.placement, 'above');
  assert.equal(p.top, 216 - G - 200);
  assert.equal(p.maxHeight, 200);
  assert.ok(p.top >= M, '顶点不越出视口顶');
  assert.equal(overlap(rows, { left: p.left, top: p.top, right: p.left + 360, bottom: p.top + p.maxHeight }), 0);
});

record('P8-extremely-short-viewport-legal-coords', () => {
  // vh=200、选区行 20..190：两侧都为负，被迫重叠；渲染高度 = min(200, maxHeight) 不越界
  const rows = [row(20, 20, 370, 190)];
  const p = place(rows, { vw: 390, vh: 200, height: 200 });
  assert.ok(p.top >= M, '顶点在视口内');
  assert.ok(p.left >= M && p.left + 360 <= 390 - M, '水平在视口内');
  const renderedH = Math.min(200, p.maxHeight);
  assert.ok(p.top + renderedH <= 200, '渲染高度不越出视口底');
  assert.ok(p.maxHeight >= 40, '极矮视口仍给出可渲染的盒高');
  // 被迫重叠时取重叠面积小的一侧：重算两侧候选并对比
  const candBelow = { left: p.placement === 'below' ? p.left : Math.min(Math.max(20, M), 390 - M - 360), top: p.placement === 'below' ? p.top : M };
  void candBelow;
  const chosenOverlap = overlap(rows, { left: p.left, top: p.top, right: p.left + 360, bottom: p.top + p.maxHeight });
  const otherTop = p.placement === 'below'
    ? Math.min(Math.max(20 - G - 200, M), Math.max(M, 200 - M - p.maxHeight))
    : Math.min(Math.max(190 + G, M), Math.max(M, 200 - M - p.maxHeight));
  const otherLeft = p.placement === 'below'
    ? Math.min(Math.max(20, M), Math.max(M, 390 - M - 360))
    : p.left;
  const otherOverlap = overlap(rows, { left: otherLeft, top: otherTop, right: otherLeft + 360, bottom: otherTop + p.maxHeight });
  assert.ok(chosenOverlap <= otherOverlap, `取重叠更小侧：chosen=${chosenOverlap} other=${otherOverlap}`);
});

record('P9-narrow-viewports-320-360-390', () => {
  for (const vw of [320, 360, 390]) {
    const width = m.quickAskWidth(vw);
    const p = place([row(vw / 2 - 40, 300, vw / 2 + 40, 320)], { vw, vh: 700, width });
    assert.ok(p.left >= M, `vw=${vw} 左不越界`);
    assert.ok(p.left + width <= vw - M, `vw=${vw} 右不越界`);
    assert.ok(p.top + Math.min(200, p.maxHeight) <= 700 - M, `vw=${vw} 底不越界`);
    assert.equal(overlap([{ left: vw / 2 - 40, top: 300, right: vw / 2 + 40, bottom: 320 }],
      { left: p.left, top: p.top, right: p.left + width, bottom: p.top + Math.min(200, p.maxHeight) }), 0, `vw=${vw} 不与行重叠`);
  }
  assert.equal(m.quickAskWidth(1280), 360);
  assert.equal(m.quickAskWidth(360), 344);
  assert.equal(m.quickAskWidth(320), 304);
});

record('P10-reposition-fallback-and-empty', () => {
  // Range 在 Node 里不可构造：range=null 时回退 lastRects（滚动/缩放后重定位的复用口径）
  const rows = [row(400, 400, 700, 420)];
  const rp = m.repositionQuickAsk({ range: null, lastRects: rows, viewport: { width: VW, height: VH }, height: 200 });
  assert.ok(rp);
  assert.deepEqual(rp.rects, rows);
  assert.equal(rp.result.placement, 'below');
  assert.equal(m.repositionQuickAsk({ range: null, lastRects: [], viewport: { width: VW, height: VH }, height: 200 }), null,
    '无 Range 且无残留矩形 → null（保持上次位置并夹紧）');
});

record('P11-clampBoxIntoViewport', () => {
  const c = m.clampBoxIntoViewport({ left: -50, top: 5000, width: 360, height: 200, viewport: { width: VW, height: VH } });
  assert.equal(c.left, M);
  assert.equal(c.top, VH - M - Math.min(200, VH - 16));
  const c2 = m.clampBoxIntoViewport({ left: 100, top: 100, width: 360, height: 200, viewport: { width: VW, height: VH } });
  assert.deepEqual(c2, { left: 100, top: 100 }, '视口内不动');
});

record('P12-placeQuickAsk-single-row-viewport-tiny-width', () => {
  // 200px 视口：期望宽度 360 → 夹紧到 184；左对齐仍不越界
  const p = place([row(10, 40, 190, 60)], { vw: 200, vh: 600, width: 360 });
  assert.ok(p.left >= M && p.left + 184 <= 200 - M, `left=${p.left}`);
});

// ==================== r2 口径：maxHeight=所选一侧的可用高度（验收问题 2） ====================
record('P13-maxheight-is-side-avail-not-measured-height', () => {
  const rows = [row(400, 400, 700, 420)];
  const belowAvail = VH - M - (420 + G); // 464
  // 下方放得下：无论实测高度多小，maxHeight 都是下方可用高度（盒体可长高的上限）
  const small = place(rows, { height: 50 });
  assert.equal(small.placement, 'below');
  assert.equal(small.top, 420 + G);
  assert.equal(small.maxHeight, belowAvail, 'maxHeight ≠ 实测高度 50');
  const exact = place(rows, { height: belowAvail });
  assert.equal(exact.placement, 'below');
  assert.equal(exact.maxHeight, belowAvail, '恰好放得下：maxHeight 仍=下方可用高度');
  // 上方放得下（选区贴底）：maxHeight=上方可用高度，盒底仍贴选区上沿
  const aboveRows = [row(300, 860, 700, 880)];
  const above = place(aboveRows, { height: 120 });
  assert.equal(above.placement, 'above');
  assert.equal(above.maxHeight, 860 - G - M);
  assert.equal(above.top, 860 - G - 120, '盒底贴选区上沿');
});

record('P15-reposition-grown-box-switches-side', () => {
  // 选区行 700..720：下方剩 164。初始高 130 放下方；长高到 400 重新定位 → 换到上方
  const rows = [row(400, 700, 700, 720)];
  const r1 = m.repositionQuickAsk({ range: null, lastRects: rows, viewport: { width: VW, height: VH }, height: 130 });
  assert.equal(r1.result.placement, 'below');
  assert.equal(r1.result.maxHeight, VH - M - 728); // 164=下方可用高度
  const r2 = m.repositionQuickAsk({ range: null, lastRects: rows, viewport: { width: VW, height: VH }, height: 400 });
  assert.equal(r2.result.placement, 'above', '下方放不下长高后的小窗 → 换到放得下的上方');
  assert.equal(r2.result.top, 700 - G - 400, '盒底仍贴选区上沿');
  assert.equal(r2.result.maxHeight, 700 - G - M);
});

record('P16-reposition-grown-box-limited-to-larger-side', () => {
  // P7 的几何（下方剩 150、上方剩 100）：长高后重新定位仍留在下方（空间大的一侧）、限高 150
  const rows = [row(300, 116, 700, 734)];
  const r1 = m.repositionQuickAsk({ range: null, lastRects: rows, viewport: { width: VW, height: VH }, height: 140 });
  assert.equal(r1.result.placement, 'below');
  assert.equal(r1.result.maxHeight, 150);
  const r2 = m.repositionQuickAsk({ range: null, lastRects: rows, viewport: { width: VW, height: VH }, height: 260 });
  assert.equal(r2.result.placement, 'below', '两侧都放不下 → 留在空间大的一侧');
  assert.equal(r2.result.maxHeight, 150, 'maxHeight=较大一侧可用高度（限高，输入框内部滚动）');
  assert.equal(r2.result.top, 734 + G);
});

// ==================== R8 判定 + shortcuts 元数据 ====================
const ev = (over = {}) => ({ key: 'q', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false, isComposing: false, keyCode: 81, ...over });
const ctx = (over = {}) => ({ insideHost: false, editableTarget: false, hasCandidate: true, ...over });

record('K1-combo-matches-including-uppercase', () => {
  assert.equal(m.shouldTriggerQuickAsk(ev(), 'Alt+Q', ctx()), true);
  assert.equal(m.shouldTriggerQuickAsk(ev({ key: 'Q' }), 'Alt+Q', ctx()), true, '单字符统一转大写');
});

record('K2-mismatch-rejected', () => {
  assert.equal(m.shouldTriggerQuickAsk(ev({ key: 'k' }), 'Alt+Q', ctx()), false);
  assert.equal(m.shouldTriggerQuickAsk(ev({ shiftKey: true }), 'Alt+Q', ctx()), false, '多修饰键 ≠ Alt+Q');
  assert.equal(m.shouldTriggerQuickAsk(ev({ altKey: false }), 'Alt+Q', ctx()), false);
});

record('K3-composing-rejected', () => {
  assert.equal(m.shouldTriggerQuickAsk(ev({ isComposing: true }), 'Alt+Q', ctx()), false);
});

record('K4-inside-host-rejected', () => {
  assert.equal(m.shouldTriggerQuickAsk(ev(), 'Alt+Q', ctx({ insideHost: true })), false);
});

record('K5-editable-target-rejected', () => {
  assert.equal(m.shouldTriggerQuickAsk(ev(), 'Alt+Q', ctx({ editableTarget: true })), false);
});

record('K6-no-candidate-rejected', () => {
  assert.equal(m.shouldTriggerQuickAsk(ev(), 'Alt+Q', ctx({ hasCandidate: false })), false);
});

record('K7-modifier-only-key-rejected', () => {
  assert.equal(m.shouldTriggerQuickAsk(ev({ key: 'Alt' }), 'Alt+Q', ctx()), false, '纯修饰键 formatKeyCombo=null');
});

record('K8-keycode-229-rejected', () => {
  assert.equal(m.shouldTriggerQuickAsk(ev({ keyCode: 229 }), 'Alt+Q', ctx()), false);
});

record('M1-meta-order-and-copy', () => {
  const ids = m.PANEL_SHORTCUT_META.map((x) => x.id);
  assert.deepEqual(ids, ['stopOrCollapse', 'newChat', 'copyLastReply', 'historyDrawer', 'sourcesPanel', 'quickAsk']);
  const qa = m.PANEL_SHORTCUT_META.find((x) => x.id === 'quickAsk');
  assert.equal(qa.label, '快捷提问');
  assert.equal(qa.desc, '网页上选中文字后，在选区附近打开快捷提问小窗（网页聚焦时生效）');
});

record('M2-default-alt-q', () => {
  assert.equal(m.DEFAULT_PANEL_SHORTCUTS.quickAsk, 'Alt+Q');
});

record('M3-resolve-keeps-legacy-config-and-defaults-new', () => {
  const full = m.resolvePanelShortcuts(null);
  assert.equal(full.quickAsk, 'Alt+Q');
  // 老用户：只配过旧动作、无 quickAsk 字段 → quickAsk 取默认，旧键位原样保留
  const legacy = m.resolvePanelShortcuts({ newChat: 'Alt+X', stopOrCollapse: '' });
  assert.equal(legacy.quickAsk, 'Alt+Q');
  assert.equal(legacy.newChat, 'Alt+X');
  assert.equal(legacy.stopOrCollapse, null);
  // 显式禁用 quickAsk → null（不注册监听）
  const disabled = m.resolvePanelShortcuts({ quickAsk: '' });
  assert.equal(disabled.quickAsk, null);
  // 显式自定义 → 生效
  assert.equal(m.resolvePanelShortcuts({ quickAsk: 'Alt+K' }).quickAsk, 'Alt+K');
});

const failed = results.filter((r) => !r.pass);
console.log(`\n=== quick-ask-unit: ${results.length - failed.length}/${results.length} passed ===`);
process.exit(failed.length === 0 ? 0 : 1);
