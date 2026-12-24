// 隔离界面单测：错误区「重试」描边按钮（AnswerError 组件 + FLOAT_CSS 真实样式）。
// 不依赖扩展构建、不加载扩展、无头浏览器（headless Edge channel）、不联网、临时 profile：
//   命令（在仓库任意根目录或 worktree）：node qa/harness/retry-button-ui-unit.mjs
// 写法沿 quick-ask-unit.mjs（esbuild 内存打包真实 TS 模块）＋ playwright-core 无头注入，
// Shadow DOM 结构照 content/index.tsx 的 mount()（host → attachShadow → style(FLOAT_CSS) → render）。
// 覆盖：
//   V1  计算样式逐项：高 32 / 圆角 9 / 左右内边距 12 / 字号 13 / 字重 500 / 1px 暖边界 /
//       白底 / 主文字色 / 图标 16 / 图文间距 6 / 操作区与错误正文间距 8 / 操作区左对齐
//   V2  悬停：背景 = --ps-surface-inset，悬停前后尺寸不变
//   K1  键盘：Tab 可聚焦且 :focus-visible 生效、焦点环 3px 柔和环 3px 外偏移、Enter/Space 触发
//   D1  禁用：disabled、透明度 0.45、点击不触发
//   R1  执行中：文案「重试中…」、禁用、宽度与「重试」态一致、同步连点只回调一次
//   M1  状态矩阵：普通失败 / modelIssue+模型可用 / modelIssue+模型不可用 / checkTask /
//       历史失败（出现条件与现状逐条等价，既有 testid 全保留）
//   W1  长错误文字换行不溢出；320/360px 窄容器按钮不被挤出或截断
//   Z1  CSS zoom 125%/150% 下布局仍成立（模拟方式：容器 CSS zoom，非 deviceScaleFactor）
//   G1  全局 .secondary / .text-button 关键计算样式未被本改动改变（同页对照）
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

// 兼容任意仓库根/worktree：esbuild 沿 package.json 向上解析；playwright-core 优先 qa/harness/node_modules
const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
const require = createRequire(path.join(import.meta.dirname, '../../package.json'));
const { build } = require('esbuild');
let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch {
  ({ chromium } = require(path.join(import.meta.dirname, 'node_modules/playwright-core')));
}

/** esbuild 不识别 vite 的 ?raw 后缀：测试专用内联插件（把文件读成字符串模块） */
const rawPlugin = {
  name: 'raw-import',
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: path.resolve(path.dirname(args.importer), args.path.replace(/\?raw$/, '')),
      namespace: 'raw',
    }));
    b.onLoad({ filter: /.*/, namespace: 'raw' }, async (args) => {
      const fs = await import('node:fs/promises');
      return { contents: await fs.readFile(args.path, 'utf8'), loader: 'text' };
    });
  },
};

const bundle = await build({
  stdin: {
    contents: `
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { h } from 'preact';
import { AnswerError } from './src/content/AnswerError';
import { FLOAT_CSS } from './src/content/styles';

const W = window;
W.retryCalls = 0; W.editCalls = 0; W.settingsCalls = 0; W.harnessCalls = { n: 0 };

const base = {
  error: '请求失败（mock 错误）',
  mid: 'm1',
  isLast: true,
  prevIsUser: true,
  streaming: false,
  editing: false,
  modelBlocked: false,
  retrying: false,
  onRetry: () => { W.retryCalls += 1; },
  onEdit: () => { W.editCalls += 1; },
  onOpenSettings: () => { W.settingsCalls += 1; },
};

const scenario = (id, inner, style) =>
  h('div', { 'data-scenario': id, style: style ?? '' }, inner);

const ae = (props) => h(AnswerError, Object.assign({}, base, props));

// 连点容器：照真实 App 链路模拟两层防护——
//   同步 ref（对应 retryReply 的 sendingRef，同一 JS 任务内连点直接拦下）
//   + state（对应 setRetryingMsg，渲染「重试中…」并禁用，preact 异步生效）
function ClickHarness() {
  const [retrying, setRetrying] = useState(false);
  const lock = { current: false };
  return scenario('s-click', ae({
    retrying,
    onRetry: () => {
      if (lock.current) return;
      lock.current = true;
      W.harnessCalls.n += 1;
      setRetrying(true);
    },
  }));
}

const host = document.createElement('div');
host.id = '__ui_test_host__';
document.body.appendChild(host);
const rootEl = host.attachShadow({ mode: 'open' });
const styleEl = document.createElement('style');
styleEl.textContent = FLOAT_CSS;
rootEl.appendChild(styleEl);
const container = document.createElement('div');
rootEl.appendChild(container);

render(
  h('div', { class: 'panel', 'data-testid': 'panel' }, [
    scenario('s-normal', ae({})),
    scenario('s-issue-ok', ae({ modelIssue: { profileId: 'p1' } })),
    scenario('s-issue-blocked', ae({ modelIssue: { profileId: 'p1' }, modelBlocked: true })),
    scenario('s-checktask', ae({ checkTaskBeforeRetry: true })),
    scenario('s-history', ae({ isLast: false })),
    scenario('s-retrying', ae({ retrying: true })),
    scenario('s-streaming', ae({ streaming: true })),
    scenario('s-long', ae({ error: '长错误文字'.repeat(60) })),
    scenario('s-w320', scenario('s-w320-inner', ae({ modelIssue: { profileId: 'p1' } }), 'width:320px;')),
    scenario('s-w360', scenario('s-w360-inner', ae({}), 'width:360px;')),
    scenario('s-zoom125', scenario('s-zoom125-inner', ae({}), 'width:320px;zoom:1.25;')),
    scenario('s-zoom150', scenario('s-zoom150-inner', ae({ modelIssue: { profileId: 'p1' }, modelBlocked: true }), 'width:320px;zoom:1.5;')),
    h(ClickHarness),
    // 对照组：全局共享类未被错误区改动波及
    scenario('s-secondary-ref', h('button', { class: 'secondary', type: 'button' }, '次要')),
    scenario('s-textbutton-ref', h('button', { class: 'text-button', type: 'button' }, '文字操作')),
  ]),
  container,
);
`,
    resolveDir: srcRoot,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  plugins: [rawPlugin],
});

const results = [];
function record(id, pass, detail = '') {
  results.push({ id, pass: !!pass, detail: String(detail).slice(0, 200) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${pass ? '' : '  -- ' + String(detail).slice(0, 300)}`);
}

const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 640, height: 900 } });
  page.on('pageerror', (e) => console.log('PAGE-ERROR: ' + e.message));
  await page.goto('about:blank');
  await page.evaluate(bundle.outputFiles[0].text);

  const sc = (id, sel) => sel ? `[data-scenario="${id}"] ${sel}` : `[data-scenario="${id}"]`;

  const cs = (id, sel, prop) => page.evaluate(
    ({ scSel, prop }) => getComputedStyle(document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel))[prop],
    { scSel: sc(id, sel), prop },
  );
  const rect = (id, sel) => page.evaluate(
    ({ scSel }) => {
      const r = document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel).getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
    },
    { scSel: sc(id, sel) },
  );
  // token 解析值（getComputedStyle 返回 rgb() 形式；getPropertyValue 只回原始字面值，
  // 用探针元素把 var() 解析成计算色再比对）
  const cssVar = (name) => page.evaluate(
    ({ name }) => {
      const root = document.getElementById('__ui_test_host__').shadowRoot;
      const probe = document.createElement('span');
      probe.style.color = 'var(' + name + ')';
      root.querySelector('.panel').appendChild(probe);
      const v = getComputedStyle(probe).color;
      probe.remove();
      return v;
    },
    { name },
  );

  // ===== V1 计算样式逐项 =====
  const warm = await cssVar('--ps-border-warm');
  const panel = await cssVar('--ps-surface-panel');
  const textPrimary = await cssVar('--ps-text-primary');
  const inset = await cssVar('--ps-surface-inset');
  const r1 = await rect('s-normal', '.error-cta');
  record('V1-height-32', Math.abs(r1.h - 32) < 0.5, `h=${r1.h}`);
  record('V1-radius-9', (await cs('s-normal', '.error-cta', 'borderRadius')) === '9px');
  const padL = await cs('s-normal', '.error-cta', 'paddingLeft');
  const padR = await cs('s-normal', '.error-cta', 'paddingRight');
  record('V1-padding-12', padL === '12px' && padR === '12px', `l=${padL} r=${padR}`);
  record('V1-font-13', (await cs('s-normal', '.error-cta', 'fontSize')) === '13px');
  record('V1-weight-500', (await cs('s-normal', '.error-cta', 'fontWeight')) === '500');
  const bw = await cs('s-normal', '.error-cta', 'borderTopWidth');
  const bc = await cs('s-normal', '.error-cta', 'borderTopColor');
  record('V1-border-1-warm', bw === '1px' && bc === warm, `w=${bw} c=${bc} var=${warm}`);
  const bg = await cs('s-normal', '.error-cta', 'backgroundColor');
  record('V1-bg-panel', bg === panel, `bg=${bg} var=${panel}`);
  const fg = await cs('s-normal', '.error-cta', 'color');
  record('V1-text-primary', fg === textPrimary, `c=${fg} var=${textPrimary}`);
  const svgW = await cs('s-normal', '.error-cta svg', 'width');
  const svgH = await cs('s-normal', '.error-cta svg', 'height');
  record('V1-icon-16', svgW === '16px' && svgH === '16px', `${svgW}x${svgH}`);
  record('V1-gap-6', (await cs('s-normal', '.error-cta', 'gap')) === '6px');
  const mTop = await cs('s-normal', '.model-help-actions', 'marginTop');
  record('V1-actions-mt-8', mTop === '8px', `mt=${mTop}`);
  // 操作区与错误正文实测间距：文本 Range 底 → 操作区顶 = margin-top 8px（行盒 leading 另计，区间核对）
  const gapM = await page.evaluate(
    ({ scSel }) => {
      const err = document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel);
      const actions = err.querySelector('.model-help-actions');
      const range = document.createRange();
      range.setStart(err.firstChild, 0);
      range.setEnd(err.firstChild, err.firstChild.textContent.length);
      const tr = range.getBoundingClientRect();
      const ar = actions.getBoundingClientRect();
      return { gap: ar.top - tr.bottom };
    },
    { scSel: sc('s-normal', '.answer-error') },
  );
  record('V1-gap-error-to-actions', gapM.gap >= 8 && gapM.gap <= 14, `gap=${gapM.gap}（margin 8 + 行盒 leading）`);
  // 操作区左对齐：与错误正文内容左缘一致（容器左 + border 1 + padding 12）
  const errTextX = await page.evaluate(
    ({ scSel }) => {
      const el = document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel);
      return el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).borderLeftWidth) + parseFloat(getComputedStyle(el).paddingLeft);
    },
    { scSel: sc('s-normal', '.answer-error') },
  );
  const actionsX = (await rect('s-normal', '.model-help-actions')).x;
  record('V1-actions-left', Math.abs(actionsX - errTextX) < 0.5, `actions=${actionsX} content=${errTextX}`);

  // ===== V2 悬停 =====
  const wBefore = (await rect('s-normal', '.error-cta')).w;
  const hBefore = (await rect('s-normal', '.error-cta')).h;
  await page.locator(sc('s-normal', '.error-cta')).hover();
  await page.waitForTimeout(150); // 等背景过渡（--ps-duration-fast 120ms）完成
  const hoverBg = await cs('s-normal', '.error-cta', 'backgroundColor');
  record('V2-hover-inset', hoverBg === inset, `bg=${hoverBg} var=${inset}`);
  const rAfter = await rect('s-normal', '.error-cta');
  record('V2-hover-no-resize', Math.abs(rAfter.w - wBefore) < 0.5 && Math.abs(rAfter.h - hBefore) < 0.5,
    `before=${wBefore}x${hBefore} after=${rAfter.w}x${rAfter.h}`);

  // ===== K1 键盘 =====
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  await page.keyboard.press('Tab');
  const kb = await page.evaluate(() => {
    const root = document.getElementById('__ui_test_host__').shadowRoot;
    const el = root.activeElement;
    if (!el) return { focused: false };
    const csEl = getComputedStyle(el);
    return {
      focused: true,
      isRetry: el.getAttribute('data-testid') === 'btn-retry-reply',
      fv: el.matches(':focus-visible'),
      outlineW: csEl.outlineWidth,
      outlineC: csEl.outlineColor,
      outlineS: csEl.outlineStyle,
      outlineO: csEl.outlineOffset,
    };
  });
  record('K1-tab-focus-retry', kb.focused && kb.isRetry, JSON.stringify(kb));
  record('K1-focus-visible-ring', kb.fv && kb.outlineW === '3px' && kb.outlineS === 'solid' && kb.outlineO === '3px',
    `fv=${kb.fv} w=${kb.outlineW} o=${kb.outlineO}`);
  record('K1-ring-color-soft', kb.outlineC === 'rgba(184, 60, 54, 0.44)', `c=${kb.outlineC}`);
  await page.keyboard.press('Enter');
  const callsAfterEnter = await page.evaluate(() => window.retryCalls);
  record('K1-enter-triggers', callsAfterEnter === 1, `calls=${callsAfterEnter}`);
  await page.keyboard.press('Space');
  const callsAfterSpace = await page.evaluate(() => window.retryCalls);
  record('K1-space-triggers', callsAfterSpace === 2, `calls=${callsAfterSpace}`);

  // ===== D1 禁用态（s-streaming：渲染但禁用）=====
  const dis = await page.evaluate(
    ({ scSel }) => {
      const el = document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel);
      return { disabled: el.disabled, opacity: getComputedStyle(el).opacity };
    },
    { scSel: sc('s-streaming', '.error-cta') },
  );
  record('D1-disabled-attr', dis.disabled === true, JSON.stringify(dis));
  record('D1-opacity-45', dis.opacity === '0.45', `opacity=${dis.opacity}`);
  await page.evaluate(
    ({ scSel }) => { document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel).click(); },
    { scSel: sc('s-streaming', '.error-cta') },
  );
  const callsAfterDisClick = await page.evaluate(() => window.retryCalls);
  record('D1-click-noop', callsAfterDisClick === 2, `calls=${callsAfterDisClick}（应仍为 2）`);

  // ===== R1 执行中 =====
  const retTxt = await page.evaluate(
    ({ scSel }) => {
      const el = document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel);
      return { text: el.textContent, disabled: el.disabled };
    },
    { scSel: sc('s-retrying', '.error-cta') },
  );
  record('R1-label', retTxt.text === '重试中…', `text=${retTxt.text}`);
  record('R1-disabled', retTxt.disabled === true);
  const wNormal = (await rect('s-normal', '.error-cta')).w;
  const wRetrying = (await rect('s-retrying', '.error-cta')).w;
  record('R1-width-stable', Math.abs(wNormal - wRetrying) < 0.5, `normal=${wNormal} retrying=${wRetrying}`);
  // 同步连点：第一次回调置位 retrying（preact 同步重渲染禁用）→ 随后两次 click 均不触发
  await page.evaluate(
    ({ scSel }) => {
      const el = document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel);
      el.click();
      el.click();
    },
    { scSel: sc('s-click', '.error-cta') },
  );
  const harness = await page.evaluate(
    () => {
      const el = document.getElementById('__ui_test_host__').shadowRoot.querySelector('[data-scenario="s-click"] .error-cta');
      return { n: window.harnessCalls.n, label: el.textContent, disabled: el.disabled };
    },
  );
  record('R1-double-click-once', harness.n === 1 && harness.disabled === true,
    `calls=${harness.n} label=${harness.label} disabled=${harness.disabled}`);

  // ===== M1 状态矩阵 =====
  const matrix = await page.evaluate(() => {
    const root = document.getElementById('__ui_test_host__').shadowRoot;
    const one = (id) => {
      const wrap = root.querySelector(`[data-scenario="${id}"]`);
      return {
        cta: wrap.querySelectorAll('.error-cta').length,
        text: wrap.querySelectorAll('.text-button').length,
        testids: Array.from(wrap.querySelectorAll('[data-testid]')).map((el) => el.getAttribute('data-testid')),
        actionsText: wrap.querySelector('.model-help-actions') ? wrap.querySelector('.model-help-actions').textContent : '',
      };
    };
    return {
      normal: one('s-normal'),
      issueOk: one('s-issue-ok'),
      issueBlocked: one('s-issue-blocked'),
      checkTask: one('s-checktask'),
      history: one('s-history'),
    };
  });
  record('M1-normal', matrix.normal.cta === 1 && matrix.normal.text === 0 && matrix.normal.testids.includes('btn-retry-reply'), JSON.stringify(matrix.normal));
  record('M1-issue-ok', matrix.issueOk.cta === 1 && matrix.issueOk.text === 1 &&
    matrix.issueOk.testids.includes('btn-retry-reply') && matrix.issueOk.testids.includes('btn-error-model-settings'), JSON.stringify(matrix.issueOk));
  record('M1-issue-blocked', matrix.issueBlocked.cta === 1 && matrix.issueBlocked.text === 0 &&
    matrix.issueBlocked.testids.includes('btn-error-model-settings') && !matrix.issueBlocked.testids.includes('btn-retry-reply'), JSON.stringify(matrix.issueBlocked));
  record('M1-checktask-text-only', matrix.checkTask.cta === 0 && matrix.checkTask.text === 0 &&
    matrix.checkTask.actionsText.includes('操作可能已执行，请先核对笔记或后台任务。'), JSON.stringify(matrix.checkTask));
  record('M1-history-edit-only', matrix.history.cta === 0 && matrix.history.text === 1 &&
    matrix.history.testids.every((t) => t !== 'btn-retry-reply') && matrix.history.actionsText.includes('编辑原问题'), JSON.stringify(matrix.history));

  // ===== W1 换行与窄容器 =====
  const long = await page.evaluate(
    ({ scSel }) => {
      const el = document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel);
      const csEl = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const btn = el.querySelector('.error-cta').getBoundingClientRect();
      return { sw: el.scrollWidth, cw: el.clientWidth, h: r.height, ow: csEl.overflowWrap, btnRight: btn.right, boxRight: r.right };
    },
    { scSel: sc('s-long', '.answer-error') },
  );
  record('W1-long-wrap', long.sw <= long.cw + 1 && long.ow === 'anywhere' && long.h > 40,
    `sw=${long.sw} cw=${long.cw} h=${long.h} ow=${long.ow}`);
  record('W1-long-btn-inside', long.btnRight <= long.boxRight + 0.6, `btn=${long.btnRight} box=${long.boxRight}`);
  for (const [id, wrapId, w] of [['320', 's-w320-inner', 320], ['360', 's-w360-inner', 360]]) {
    const m = await page.evaluate(
      ({ scSel, expectW }) => {
        const wrap = document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel);
        const wr = wrap.getBoundingClientRect();
        const els = Array.from(wrap.querySelectorAll('.error-cta, .text-button')).map((el) => el.getBoundingClientRect());
        const err = wrap.querySelector('.answer-error').getBoundingClientRect();
        return { wrapW: wr.width, inside: els.every((r2) => r2.right <= wr.right + 0.6), errFits: err.width <= expectW + 0.6, n: els.length };
      },
      { scSel: sc(wrapId, null), expectW: w },
    );
    record(`W1-w${id}-inside`, m.inside && m.n > 0, JSON.stringify(m));
    record(`W1-w${id}-err-fits`, m.errFits, `wrap=${w} ${JSON.stringify(m)}`);
  }

  // ===== Z1 缩放（容器 CSS zoom 模拟浏览器缩放，非 deviceScaleFactor）=====
  for (const [id, factor] of [['125', 1.25], ['150', 1.5]]) {
    const z = await page.evaluate(
      ({ scSel, factor }) => {
        const wrap = document.getElementById('__ui_test_host__').shadowRoot.querySelector(scSel);
        const wr = wrap.getBoundingClientRect();
        const btn = wrap.querySelector('.error-cta, .text-button').getBoundingClientRect();
        const err = wrap.querySelector('.answer-error').getBoundingClientRect();
        return { zoomApplied: Math.abs(wr.width - 320 * factor) < 1.5, inside: btn.right <= wr.right + 0.6, errInside: err.right <= wr.right + 0.6 };
      },
      { scSel: sc(`s-zoom${id}-inner`, null), factor },
    );
    record(`Z1-zoom${id}-fits`, z.zoomApplied && z.inside && z.errInside, JSON.stringify(z));
  }

  // ===== G1 全局共享类未变（同页对照）=====
  const ref = await page.evaluate(
    ({ warm }) => {
      const root = document.getElementById('__ui_test_host__').shadowRoot;
      const s = getComputedStyle(root.querySelector('[data-scenario="s-secondary-ref"] .secondary'));
      const t = getComputedStyle(root.querySelector('[data-scenario="s-textbutton-ref"] .text-button'));
      return {
        sMinH: s.minHeight, sPad: s.padding, sFs: s.fontSize, sBorder: s.borderTopWidth + '|' + s.borderTopColor,
        sBg: s.backgroundColor, sRadius: s.borderRadius,
        tFs: t.fontSize, tColor: t.color, tPad: t.padding, tBg: t.backgroundColor,
        warm,
      };
    },
    { warm },
  );
  record('G1-secondary-intact', ref.sMinH === '37px' && ref.sPad === '8px 13px' && ref.sFs === '13px' &&
    ref.sBorder === '1px|' + ref.warm && ref.sBg === 'rgb(255, 255, 255)' && ref.sRadius === '9px', JSON.stringify(ref));
  record('G1-textbutton-intact', ref.tFs === '12px' && ref.tColor === 'rgb(161, 68, 60)' && ref.tPad === '0px' &&
    ref.tBg === 'rgba(0, 0, 0, 0)', JSON.stringify(ref));

} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.pass);
console.log(`\n=== retry-button-ui-unit: ${results.length - failed.length}/${results.length} PASS ===`);
if (failed.length) {
  console.log('FAILED: ' + failed.map((f) => f.id).join(', '));
  process.exit(1);
}
