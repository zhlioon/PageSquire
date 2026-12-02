// UI 修复三项判定模块白盒单元测试（独立 QA 编写，不改产品代码）
// 被测对象（本轮未提交重构的纯函数）：
//   - src/content/wheel-guard.ts    canScrollAxis / canScrollInWheelDirection / decideWheel
//   - src/content/unread-rules.ts   isAtBottom / finishAction / canClearUnread
//   - src/content/ui-layout.ts      initialPanelVisible
// 套路沿用 note-card-unit-test.mjs：项目内置 esbuild 把目标 TS 打包到 qa/tmp/ui-fixes-unit/
// 后由 Node 直接 import；被测元素一律普通对象伪造，getStyle 一律注入（不用浏览器默认值）。
// 运行：node qa/harness/ui-fixes-unit-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT_DIR = path.join(ROOT, 'qa', 'tmp', 'ui-fixes-unit');
const RESULT_PATH = path.join(ROOT, 'qa', 'shots', 'ui-fixes-unit-results.json');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });

const require = createRequire(path.join(ROOT, 'package.json'));
const esbuild = require('esbuild');

// 打包目标 TS 模块（ESM + browser 平台；三模块均不在顶层触碰浏览器全局，Node 可直接导入）
async function bundleModule(relEntry, outName) {
  const outfile = path.join(OUT_DIR, outName);
  await esbuild.build({
    entryPoints: [path.join(ROOT, relEntry)],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
  });
  return import(pathToFileURL(outfile).href + `?t=${Date.now()}`);
}

const wheelMod = await bundleModule('src/content/wheel-guard.ts', 'wheel-guard.bundle.mjs');
const unreadMod = await bundleModule('src/content/unread-rules.ts', 'unread-rules.bundle.mjs');
const layoutMod = await bundleModule('src/content/ui-layout.ts', 'ui-layout.bundle.mjs');

const { canScrollAxis, canScrollInWheelDirection, decideWheel } = wheelMod;
const { isAtBottom, finishAction, canClearUnread } = unreadMod;
const { initialPanelVisible } = layoutMod;

const results = [];
let pass = 0;
let fail = 0;

function check(group, name, cond, detail = '') {
  const ok = Boolean(cond);
  if (ok) {
    pass++;
    console.log(`PASS [${group}] ${name}`);
  } else {
    fail++;
    console.log(`FAIL [${group}] ${name}${detail ? ` -> ${detail}` : ''}`);
  }
  results.push({ group, name, ok, detail: ok ? '' : String(detail) });
}

// ---------- 伪造元素与注入样式 ----------
// 默认：纵向可滚（300/100，scrollTop=0 距底 200），横向不可滚；overflow 两轴均 auto
function fakeEl(opts = {}) {
  const { classes = [], style, ...nums } = opts;
  return {
    scrollTop: 0,
    scrollLeft: 0,
    clientHeight: 100,
    clientWidth: 100,
    scrollHeight: 300,
    scrollWidth: 100,
    classList: { contains: (name) => classes.includes(name) },
    ...nums,
    _style: style ?? { overflowY: 'auto', overflowX: 'auto' },
  };
}
// 注入式样式读取：从伪造元素的 _style 取（真实现由 getComputedStyle 注入，结构一致）
const injectedGetStyle = (el) => el._style;
// 会抛异常的样式读取：用于验证提前返回路径不触碰 getStyle
const throwingGetStyle = () => {
  throw new Error('getStyle 不应被调用');
};
// 在 try/catch 内调用，避免 getStyle 被意外调用时用例直接崩掉
function callSafe(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, error: e };
  }
}

// ============================================================
// A. canScrollAxis
// ============================================================
{
  const g = 'canScrollAxis';

  // --- delta=0 → false ---
  check(g, 'delta=0（y 轴）→ false', canScrollAxis(fakeEl(), 'y', 0, injectedGetStyle) === false);
  check(g, 'delta=0（x 轴）→ false', canScrollAxis(fakeEl(), 'x', 0, injectedGetStyle) === false);

  // --- clientSize<=0 → false ---
  check(
    g, 'clientHeight=0（y 轴，delta>0）→ false',
    canScrollAxis(fakeEl({ clientHeight: 0 }), 'y', 5, injectedGetStyle) === false,
  );
  check(
    g, 'clientWidth=0（x 轴，delta<0）→ false',
    canScrollAxis(fakeEl({ clientWidth: 0, scrollWidth: 300 }), 'x', -5, injectedGetStyle) === false,
  );

  // --- 内容刚好装下：scrollSize-clientSize 0/1/2 ---
  check(
    g, '内容刚好装下（scrollHeight-clientHeight=0）→ false',
    canScrollAxis(fakeEl({ scrollHeight: 100 }), 'y', 5, injectedGetStyle) === false,
  );
  check(
    g, '内容刚好多 1px（差值=1，容差内视为装下）→ false',
    canScrollAxis(fakeEl({ scrollHeight: 101 }), 'y', 5, injectedGetStyle) === false,
  );
  check(
    g, '内容多 2px 且未到边界（差值=2）→ true',
    canScrollAxis(fakeEl({ scrollHeight: 102 }), 'y', 5, injectedGetStyle) === true,
  );

  // --- 方向 × 边界（delta<0：scrollPos>0；delta>0：未到底） ---
  check(
    g, '向上（delta<0）scrollTop=0（已在顶）→ false',
    canScrollAxis(fakeEl({ scrollTop: 0 }), 'y', -5, injectedGetStyle) === false,
  );
  check(
    g, '向上（delta<0）scrollTop=1（距顶 1px）→ true',
    canScrollAxis(fakeEl({ scrollTop: 1 }), 'y', -5, injectedGetStyle) === true,
  );
  check(
    g, '向左（delta<0）scrollLeft=0（已在左端）→ false',
    canScrollAxis(fakeEl({ scrollLeft: 0, scrollWidth: 300 }), 'x', -5, injectedGetStyle) === false,
  );
  check(
    g, '向下（delta>0）恰好在底（scrollTop+clientH===scrollH）→ false',
    canScrollAxis(fakeEl({ scrollTop: 200 }), 'y', 5, injectedGetStyle) === false,
  );
  check(
    g, '向下（delta>0）距底 1px（容差内视为到底）→ false',
    canScrollAxis(fakeEl({ scrollTop: 199 }), 'y', 5, injectedGetStyle) === false,
  );
  check(
    g, '向下（delta>0）距底 2px → true',
    canScrollAxis(fakeEl({ scrollTop: 198 }), 'y', 5, injectedGetStyle) === true,
  );

  // --- overflow 取值（y 轴看 overflowY；deltaY=-5、scrollTop=1 保证不在边界） ---
  check(
    g, "overflowY='auto' → true",
    canScrollAxis(fakeEl({ scrollTop: 1, style: { overflowY: 'auto', overflowX: 'auto' } }), 'y', -5, injectedGetStyle) === true,
  );
  check(
    g, "overflowY='scroll' → true",
    canScrollAxis(fakeEl({ scrollTop: 1, style: { overflowY: 'scroll', overflowX: 'auto' } }), 'y', -5, injectedGetStyle) === true,
  );
  check(
    g, "overflowY='overlay' → true",
    canScrollAxis(fakeEl({ scrollTop: 1, style: { overflowY: 'overlay', overflowX: 'auto' } }), 'y', -5, injectedGetStyle) === true,
  );
  check(
    g, "overflowY='visible' → false",
    canScrollAxis(fakeEl({ scrollTop: 1, style: { overflowY: 'visible', overflowX: 'auto' } }), 'y', -5, injectedGetStyle) === false,
  );
  check(
    g, "overflowY='hidden' → false",
    canScrollAxis(fakeEl({ scrollTop: 1, style: { overflowY: 'hidden', overflowX: 'auto' } }), 'y', -5, injectedGetStyle) === false,
  );
  check(
    g, "overflowY='clip' → false",
    canScrollAxis(fakeEl({ scrollTop: 1, style: { overflowY: 'clip', overflowX: 'auto' } }), 'y', -5, injectedGetStyle) === false,
  );
  check(
    g, "overflowY=''（空串）→ false",
    canScrollAxis(fakeEl({ scrollTop: 1, style: { overflowY: '', overflowX: 'auto' } }), 'y', -5, injectedGetStyle) === false,
  );

  // --- 两轴取值不同：y 轴只看 overflowY ---
  check(
    g, '两轴不同·y 向上（overflowY=auto / overflowX=visible）→ true（只看 y）',
    canScrollAxis(fakeEl({ scrollTop: 1, style: { overflowY: 'auto', overflowX: 'visible' } }), 'y', -5, injectedGetStyle) === true,
  );
  check(
    g, '两轴不同·y 向上（overflowY=hidden / overflowX=auto）→ false（不受 x 干扰）',
    canScrollAxis(fakeEl({ scrollTop: 1, style: { overflowY: 'hidden', overflowX: 'auto' } }), 'y', -5, injectedGetStyle) === false,
  );

  // --- 两轴取值不同：x 轴只看 overflowX（deltaX>0，scrollLeft 距右端 2px） ---
  check(
    g, '两轴不同·x 向右（overflowX=scroll / overflowY=hidden）→ true（只看 x）',
    canScrollAxis(
      fakeEl({ scrollLeft: 198, scrollWidth: 300, style: { overflowY: 'hidden', overflowX: 'scroll' } }),
      'x', 5, injectedGetStyle,
    ) === true,
  );
  check(
    g, '两轴不同·x 向右（overflowX=clip / overflowY=auto）→ false（不受 y 干扰）',
    canScrollAxis(
      fakeEl({ scrollLeft: 198, scrollWidth: 300, style: { overflowY: 'auto', overflowX: 'clip' } }),
      'x', 5, injectedGetStyle,
    ) === false,
  );

  // --- 提前返回时不读样式（注入会抛异常的 getStyle） ---
  const earlyDelta = callSafe(() => canScrollAxis(fakeEl(), 'y', 0, throwingGetStyle));
  check(
    g, '提前返回·delta=0 不读样式',
    earlyDelta.ok && earlyDelta.value === false,
    earlyDelta.ok ? `返回值=${earlyDelta.value}` : `getStyle 被调用：${earlyDelta.error.message}`,
  );
  const earlyClient = callSafe(() => canScrollAxis(fakeEl({ clientHeight: 0 }), 'y', 5, throwingGetStyle));
  check(
    g, '提前返回·clientSize<=0 不读样式',
    earlyClient.ok && earlyClient.value === false,
    earlyClient.ok ? `返回值=${earlyClient.value}` : `getStyle 被调用：${earlyClient.error.message}`,
  );
  const earlyBoundary = callSafe(() => canScrollAxis(fakeEl({ scrollTop: 200 }), 'y', 5, throwingGetStyle));
  check(
    g, '提前返回·已到边界（恰好在底）不读样式',
    earlyBoundary.ok && earlyBoundary.value === false,
    earlyBoundary.ok ? `返回值=${earlyBoundary.value}` : `getStyle 被调用：${earlyBoundary.error.message}`,
  );
}

// ============================================================
// B. canScrollInWheelDirection 主方向判定
// ============================================================
{
  const g = 'canScrollInWheelDirection';
  // 仅 y 可滚（横向装下）/ 仅 x 可滚（纵向装下），overflow 两轴均 auto
  const yOnly = () => fakeEl({ scrollWidth: 100, scrollHeight: 300 });
  const xOnly = () => fakeEl({ scrollHeight: 100, scrollWidth: 300 });

  // |deltaY| >= |deltaX| → y 轴：仅 y 可滚 → true，仅 x 可滚 → false
  check(
    g, "(0,5) 主方向 y（仅 y 可滚→true / 仅 x 可滚→false）",
    canScrollInWheelDirection(yOnly(), 0, 5, injectedGetStyle) === true &&
      canScrollInWheelDirection(xOnly(), 0, 5, injectedGetStyle) === false,
  );
  check(
    g, "(3,3) 相等取 y（仅 y 可滚→true / 仅 x 可滚→false）",
    canScrollInWheelDirection(yOnly(), 3, 3, injectedGetStyle) === true &&
      canScrollInWheelDirection(xOnly(), 3, 3, injectedGetStyle) === false,
  );
  check(
    g, "(-4,10) |deltaY| 大 → y 轴（仅 y 可滚→true / 仅 x 可滚→false）",
    canScrollInWheelDirection(yOnly(), -4, 10, injectedGetStyle) === true &&
      canScrollInWheelDirection(xOnly(), -4, 10, injectedGetStyle) === false,
  );

  // |deltaY| < |deltaX| → x 轴：仅 x 可滚 → true，仅 y 可滚 → false
  check(
    g, "(5,0) 主方向 x（仅 x 可滚→true / 仅 y 可滚→false）",
    canScrollInWheelDirection(xOnly(), 5, 0, injectedGetStyle) === true &&
      canScrollInWheelDirection(yOnly(), 5, 0, injectedGetStyle) === false,
  );
  check(
    g, "(4,-3) |deltaX| 大 → x 轴（仅 x 可滚→true / 仅 y 可滚→false）",
    canScrollInWheelDirection(xOnly(), 4, -3, injectedGetStyle) === true &&
      canScrollInWheelDirection(yOnly(), 4, -3, injectedGetStyle) === false,
  );
}

// ============================================================
// C. decideWheel
// ============================================================
{
  const g = 'decideWheel';
  const scrollableY = (extra = {}) => fakeEl({ ...extra }); // 默认纵向可滚且未到边界（scrollTop=0，向下可走）
  const atBottomY = (extra = {}) => fakeEl({ scrollTop: 200, ...extra }); // 纵向到底
  const overflowHiddenY = () => fakeEl({ style: { overflowY: 'hidden', overflowX: 'auto' } });
  const yOnlyScrollable = () => fakeEl(); // 只能纵向滚（横向装下），纵向默认未到边界
  const panelNode = () => fakeEl({ classes: ['panel'], scrollHeight: 100, scrollWidth: 100 }); // .panel 本体不可滚
  const ballNode = () => fakeEl({ classes: ['ps-ball'] }); // 收起态悬浮球（默认纵向可滚，用于验证不误判）

  // --- 'pass' 分支 ---
  const ctrlR = callSafe(() =>
    decideWheel({ path: [scrollableY(), panelNode()], deltaX: 0, deltaY: 5, ctrlKey: true, getStyle: throwingGetStyle }));
  check(
    g, "ctrlKey=true → 'pass'（路径含 .panel 且有可滚元素，且不调用 getStyle）",
    ctrlR.ok && ctrlR.value === 'pass',
    ctrlR.ok ? `返回值=${ctrlR.value}` : `getStyle 被调用：${ctrlR.error.message}`,
  );
  const zeroR = callSafe(() =>
    decideWheel({ path: [scrollableY(), panelNode()], deltaX: 0, deltaY: 0, ctrlKey: false, getStyle: throwingGetStyle }));
  check(
    g, "deltaX=0 且 deltaY=0 → 'pass'（且不调用 getStyle）",
    zeroR.ok && zeroR.value === 'pass',
    zeroR.ok ? `返回值=${zeroR.value}` : `getStyle 被调用：${zeroR.error.message}`,
  );
  check(
    g, "路径不含 .panel（收起态悬浮球 + 普通网页节点，即使可滚）→ 'pass'",
    decideWheel({ path: [ballNode(), fakeEl()], deltaX: 0, deltaY: 5, ctrlKey: false, getStyle: injectedGetStyle }) === 'pass',
  );
  check(
    g, "空 path → 'pass'",
    decideWheel({ path: [], deltaX: 0, deltaY: 5, ctrlKey: false, getStyle: throwingGetStyle }) === 'pass',
  );

  // --- 'scroll' 分支 ---
  check(
    g, ".panel 之前有主方向可滚元素 → 'scroll'",
    decideWheel({ path: [scrollableY(), panelNode()], deltaX: 0, deltaY: 5, ctrlKey: false, getStyle: injectedGetStyle }) === 'scroll',
  );
  check(
    g, "嵌套：内层不可滚、外层（.panel）可滚 → 'scroll'",
    decideWheel({ path: [atBottomY(), scrollableY({ classes: ['panel'] })], deltaX: 0, deltaY: 5, ctrlKey: false, getStyle: injectedGetStyle }) === 'scroll',
  );
  check(
    g, "嵌套：内层可滚、外层（.panel）不可滚 → 'scroll'",
    decideWheel({ path: [scrollableY(), atBottomY({ classes: ['panel'] })], deltaX: 0, deltaY: 5, ctrlKey: false, getStyle: injectedGetStyle }) === 'scroll',
  );

  // --- 'block' 分支 ---
  check(
    g, ".panel 前元素在边界（到底）→ 'block'",
    decideWheel({ path: [atBottomY(), panelNode()], deltaX: 0, deltaY: 5, ctrlKey: false, getStyle: injectedGetStyle }) === 'block',
  );
  check(
    g, ".panel 前元素滚轮方向不符（只能纵向滚、主方向横向）→ 'block'",
    decideWheel({ path: [yOnlyScrollable(), panelNode()], deltaX: 5, deltaY: 0, ctrlKey: false, getStyle: injectedGetStyle }) === 'block',
  );
  check(
    g, ".panel 前元素 overflow 不符（overflowY=hidden）→ 'block'",
    decideWheel({ path: [overflowHiddenY(), panelNode()], deltaX: 0, deltaY: 5, ctrlKey: false, getStyle: injectedGetStyle }) === 'block',
  );
  check(
    g, "可滚元素在 .panel 之后（只看 panel 之前的节点）→ 'block'",
    decideWheel({ path: [panelNode(), scrollableY()], deltaX: 0, deltaY: 5, ctrlKey: false, getStyle: injectedGetStyle }) === 'block',
  );
  check(
    g, "面板本体只能纵向滚、事件主方向横向 → 'block'",
    decideWheel({ path: [scrollableY({ classes: ['panel'] })], deltaX: 5, deltaY: 0, ctrlKey: false, getStyle: injectedGetStyle }) === 'block',
  );
}

// ============================================================
// D. isAtBottom
// ============================================================
{
  const g = 'isAtBottom';
  const mkMsg = (scrollTop, scrollHeight = 1000, clientHeight = 300) => ({ scrollTop, scrollHeight, clientHeight });

  check(g, 'null → false', isAtBottom(null) === false);
  check(g, 'undefined → false', isAtBottom(undefined) === false);
  check(g, '距底 47 → true', isAtBottom(mkMsg(653)) === true); // 1000-300-653=47
  check(g, '距底 48（默认阈值 48，含边界）→ true', isAtBottom(mkMsg(652)) === true); // 1000-300-652=48
  check(g, '距底 49 → false', isAtBottom(mkMsg(651)) === false); // 1000-300-651=49
  check(g, '距底 0（内容不满一屏）→ true', isAtBottom(mkMsg(0, 300, 300)) === true);
  check(g, '负距底（过滚 -10）→ true', isAtBottom(mkMsg(710)) === true); // 1000-300-710=-10
  check(g, '自定义 threshold=10：距底 10 → true', isAtBottom(mkMsg(690), 10) === true); // 1000-300-690=10
  check(g, '自定义 threshold=10：距底 11 → false', isAtBottom(mkMsg(689), 10) === false); // 1000-300-689=11
}

// ============================================================
// E. finishAction 全真值表（16 组合，期望值按判定规则手工列出）
// ============================================================
{
  const g = 'finishAction';
  // [visible, layerOpen, pinned, atBottom, expected] —— 手工推导：
  // !visible||layerOpen → 'mark'；否则 pinned → 'none'；否则 atBottom → 'recheck'；否则 'mark'
  const table = [
    [false, false, false, false, 'mark'],
    [false, false, false, true, 'mark'],
    [false, false, true, false, 'mark'],
    [false, false, true, true, 'mark'],
    [false, true, false, false, 'mark'],
    [false, true, false, true, 'mark'],
    [false, true, true, false, 'mark'],
    [false, true, true, true, 'mark'],
    [true, false, false, false, 'mark'],
    [true, false, false, true, 'recheck'],
    [true, false, true, false, 'none'],
    [true, false, true, true, 'none'],
    [true, true, false, false, 'mark'],
    [true, true, false, true, 'mark'],
    [true, true, true, false, 'mark'],
    [true, true, true, true, 'mark'],
  ];
  for (const [v, l, p, a, expected] of table) {
    const label = `visible=${v} layerOpen=${l} pinned=${p} atBottom=${a} → '${expected}'`;
    check(g, label, finishAction({ visible: v, layerOpen: l, pinned: p, atBottom: a }) === expected);
  }
}

// ============================================================
// F. canClearUnread 全真值表（8 组合）
// ============================================================
{
  const g = 'canClearUnread';
  // visible && !layerOpen && atBottom
  const table = [
    [false, false, false, false],
    [false, false, true, false],
    [false, true, false, false],
    [false, true, true, false],
    [true, false, false, false],
    [true, false, true, true],
    [true, true, false, false],
    [true, true, true, false],
  ];
  for (const [v, l, a, expected] of table) {
    const label = `visible=${v} layerOpen=${l} atBottom=${a} → ${expected}`;
    check(g, label, canClearUnread({ visible: v, layerOpen: l, atBottom: a }) === expected);
  }
}

// ============================================================
// G. initialPanelVisible
// ============================================================
{
  const g = 'initialPanelVisible';
  check(g, 'autoExpand=true 且 mirror=null → true', initialPanelVisible(true, null) === true);
  check(g, 'autoExpand=true 且 mirror={v:0} → true', initialPanelVisible(true, { v: 0 }) === true);
  check(g, 'autoExpand=true 且 mirror={v:1} → true', initialPanelVisible(true, { v: 1 }) === true);
  check(g, 'autoExpand=false 且 mirror=null → false', initialPanelVisible(false, null) === false);
  check(g, 'autoExpand=false 且 mirror={v:1} → true', initialPanelVisible(false, { v: 1 }) === true);
  check(g, 'autoExpand=false 且 mirror={v:0} → false', initialPanelVisible(false, { v: 0 }) === false);
}

// ============================================================
// 输出统计与 JSON 产物
// ============================================================
const byGroup = {};
for (const r of results) {
  if (!byGroup[r.group]) byGroup[r.group] = { total: 0, pass: 0, fail: 0 };
  byGroup[r.group].total++;
  if (r.ok) byGroup[r.group].pass++;
  else byGroup[r.group].fail++;
}

const summary = {
  suite: 'ui-fixes-unit',
  timestamp: new Date().toISOString(),
  total: pass + fail,
  pass,
  fail,
  byGroup,
  cases: results,
};
fs.writeFileSync(RESULT_PATH, JSON.stringify(summary, null, 2), 'utf8');
console.log(`\nSUMMARY: total=${summary.total} pass=${pass} fail=${fail}`);
console.log(`JSON written to ${RESULT_PATH}`);
process.exit(fail > 0 ? 1 : 0);
