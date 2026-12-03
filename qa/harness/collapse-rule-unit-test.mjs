// 0.4.3 面板「失焦收起」判定白盒单元测试（只测不改产品代码）
// 被测对象：src/content/collapse-rule.ts
//   - shouldCollapseOnBlur(probe)   网页失焦后是否收起浮窗面板
//   - BLUR_COLLAPSE_DEBOUNCE_MS     window.blur 后的防抖窗口
// 套路沿用 ui-fixes-unit-test.mjs：项目内置 esbuild 把目标 TS 打包到 qa/tmp/collapse-rule-unit/
// 后由 Node 直接 import；被测模块为纯函数，不触碰 chrome / DOM。
// 规则来源（用户需求 0.4.3）：
//   收起 = 点网页空白处 / 点网页内 iframe / 同一浏览器窗口内点地址栏·浏览器菜单·书童扩展弹窗
//   不收起 = 切到浏览器外的应用（如微信）/ 切换标签页再切回 / 切另一个浏览器窗口 / 窗口最小化
// 运行：node qa/harness/collapse-rule-unit-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT_DIR = path.join(ROOT, 'qa', 'tmp', 'collapse-rule-unit');
const RESULT_PATH = path.join(ROOT, 'qa', 'shots', 'collapse-rule-unit-results.json');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });

const require = createRequire(path.join(ROOT, 'package.json'));
const esbuild = require('esbuild');

const outfile = path.join(OUT_DIR, 'collapse-rule.bundle.mjs');
await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/content/collapse-rule.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  logLevel: 'silent',
});
const { shouldCollapseOnBlur, BLUR_COLLAPSE_DEBOUNCE_MS } = await import(pathToFileURL(outfile).href + `?t=${Date.now()}`);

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

/** 默认探测：页面可见、焦点不在 iframe、后台探测成功 */
const probe = (over = {}) => ({
  visibilityState: 'visible',
  focusInPageIframe: false,
  windowFocused: true,
  tabActive: true,
  probeFailed: false,
  ...over,
});

// ---------- S 命名场景（用户规则逐条映射） ----------
const SCENARIOS = [
  ['S01 点地址栏（窗口仍聚焦、本标签前台）→ 收起', probe(), true],
  ['S02 点浏览器菜单 / 书童扩展弹窗（同窗口界面夺焦）→ 收起', probe(), true],
  ['S03 切到浏览器外的应用（窗口失焦）→ 不收起', probe({ windowFocused: false }), false],
  ['S04 切另一个浏览器窗口（本窗口失焦、标签仍前台）→ 不收起', probe({ windowFocused: false, tabActive: true }), false],
  ['S05 切换到其他标签页（本标签失活）→ 不收起', probe({ tabActive: false }), false],
  ['S06 切标签页（页面已隐藏）→ 不收起', probe({ visibilityState: 'hidden' }), false],
  ['S07 窗口最小化（页面隐藏）→ 不收起', probe({ visibilityState: 'hidden', windowFocused: false }), false],
  ['S08 点网页内 iframe（本地判定）→ 收起', probe({ focusInPageIframe: true }), true],
  ['S09 后台探测失败 → 保守不收起', probe({ probeFailed: true }), false],
  ['S10 页面隐藏 + 焦点在 iframe → 不收起（隐藏优先）', probe({ visibilityState: 'hidden', focusInPageIframe: true }), false],
  ['S11 焦点在 iframe + 后台探测失败 → 仍收起（iframe 不依赖后台）', probe({ focusInPageIframe: true, probeFailed: true }), true],
  ['S12 visibilityState=prerender → 不收起（仅 visible 才可能收起）', probe({ visibilityState: 'prerender' }), false],
  ['S13 窗口失焦 + 标签失活（切外部应用的另一形态）→ 不收起', probe({ windowFocused: false, tabActive: false }), false],
  ['S14 窗口失焦但焦点进了页面内 iframe → 收起（点击 iframe 本身就是网页内操作）', probe({ focusInPageIframe: true, windowFocused: false }), true],
];
for (const [name, input, want] of SCENARIOS) {
  const got = shouldCollapseOnBlur(input);
  check('场景', name, got === want, `want=${want} got=${got} input=${JSON.stringify(input)}`);
}

// ---------- D 防御：缺字段 / 异常值一律不收起 ----------
check('防御', '空对象不收起', shouldCollapseOnBlur({}) === false);
check('防御', '缺 visibilityState 不收起', shouldCollapseOnBlur({ focusInPageIframe: false, windowFocused: true, tabActive: true, probeFailed: false }) === false);
check('防御', 'visibilityState 大小写不匹配（VISIBLE）不收起', shouldCollapseOnBlur(probe({ visibilityState: 'VISIBLE' })) === false);
check('防御', '字符串 "true" 不被当作布尔真（windowFocused:"true", tabActive:"true"）→ 不收起', shouldCollapseOnBlur(probe({ windowFocused: 'true', tabActive: 'true' })) === false);

// ---------- E 穷举不变量（3 种可见性 × 4 个布尔 = 48 组合） ----------
const VIS = ['visible', 'hidden', 'prerender'];
const BOOLS = [true, false];
let combos = 0;
let badHidden = 0;
let badProbeFail = 0;
let badSpec = 0;
let badMonotonic = 0;
for (const visibilityState of VIS) {
  for (const focusInPageIframe of BOOLS) {
    for (const windowFocused of BOOLS) {
      for (const tabActive of BOOLS) {
        for (const probeFailed of BOOLS) {
          const input = { visibilityState, focusInPageIframe, windowFocused, tabActive, probeFailed };
          const got = shouldCollapseOnBlur(input);
          combos++;
          // I1 页面不可见（切标签/最小化）一律不收起，与其余字段无关
          if (visibilityState !== 'visible' && got !== false) badHidden++;
          // I2 后台探测失败且焦点不在 iframe → 不收起（宁可少收起）
          if (probeFailed && !focusInPageIframe && got !== false) badProbeFail++;
          // I3 完整规格：可见 且（焦点进 iframe 或（探测成功 且 窗口聚焦 且 标签前台））
          const spec = visibilityState === 'visible' && (focusInPageIframe || (!probeFailed && windowFocused && tabActive));
          if (got !== spec) badSpec++;
          // I4 单调：窗口失焦 / 标签失活 / 探测失败都不会让「不收起」变成「收起」
          const base = shouldCollapseOnBlur({ ...input, windowFocused: true, tabActive: true, probeFailed: false });
          if (got && !base) badMonotonic++;
        }
      }
    }
  }
}
check('穷举', `组合数 = ${combos}`, combos === 48, `combos=${combos}`);
check('穷举', 'I1 页面不可见一律不收起', badHidden === 0, `违例=${badHidden}`);
check('穷举', 'I2 探测失败（非 iframe）一律不收起', badProbeFail === 0, `违例=${badProbeFail}`);
check('穷举', 'I3 与规则规格逐组合一致', badSpec === 0, `违例=${badSpec}`);
check('穷举', 'I4 失焦/失活/探测失败不会反而触发收起', badMonotonic === 0, `违例=${badMonotonic}`);

// ---------- T 防抖常量 ----------
check('防抖', 'BLUR_COLLAPSE_DEBOUNCE_MS 为 200', BLUR_COLLAPSE_DEBOUNCE_MS === 200, `got=${BLUR_COLLAPSE_DEBOUNCE_MS}`);
check('防抖', 'BLUR_COLLAPSE_DEBOUNCE_MS 在 150~400ms（短于人的切回动作、长于焦点抖动）', BLUR_COLLAPSE_DEBOUNCE_MS >= 150 && BLUR_COLLAPSE_DEBOUNCE_MS <= 400, `got=${BLUR_COLLAPSE_DEBOUNCE_MS}`);

const byGroup = {};
for (const r of results) {
  byGroup[r.group] ??= { total: 0, pass: 0 };
  byGroup[r.group].total++;
  if (r.ok) byGroup[r.group].pass++;
}
const summary = {
  suite: 'collapse-rule-unit',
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
