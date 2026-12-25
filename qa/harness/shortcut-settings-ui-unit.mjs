// 隔离界面单测：设置页「快捷键」卡片（ShortcutsCard 真实交互）。
// 不依赖扩展构建、不加载扩展、无头浏览器（headless Edge channel）、不联网、临时 profile：
//   命令（在仓库任意根目录或 worktree）：node qa/harness/shortcut-settings-ui-unit.mjs
// 写法沿 retry-button-ui-unit.mjs（esbuild 内存打包真实 TS 模块 ＋ playwright-core 无头注入）；
// chrome.* 用最小 mock（commands.getAll 可按场景注入绑定清单），组件状态用 Harness 自持
// （patch → setState，与设置页真实「待保存设置」同构）。light DOM 直渲染，无 Shadow DOM。
// 覆盖（第二轮快捷键修复）：
//   R1  录制拦截：输入/编辑键（Shift+Enter / Backspace / Shift+Tab / Delete / ArrowDown）
//       与空格键（Ctrl+Space / Alt+Space）→ 不保存、就地 hk-err（空格键文案含「常被系统占用」）
//   R2  录制过滤输入法组合事件：Process 键名与「普通键名＋组合态」（仅 isComposing /
//       仅 keyCode 229 / 双标志）三类事件 → 不录入、保持录制态、无 hk-err；随后正常
//       组合仍可录入
//   R3  「恢复默认」冲突：禁用新对话 → 引用页面绑 Alt+N → 恢复新对话 → 不应用、hk-err；
//       把引用页面改走后恢复成功
//   R4  旧配置浮窗内冲突常驻提示（每次渲染按生效键位计算）：newChat 与 historyDrawer
//       同为 Alt+N → 两行都有 hk-conflict，文案互指对方
//   R5  与浏览器级命令冲突常驻提示：mock getAll 返回 Alt+C → 复制最后一条回复行出现
//       hk-browser-conflict
//   R6  旧配置里的编辑键位（sourcesPanel: 'Backspace'）→ 就近提示「影响浮窗内输入」且键位
//       不被自动清除
//   R8  旧配置里的文本编辑基础键（copyLastReply: 'Ctrl+V'）→ 就近提示「已不允许绑定」且
//       键位不被自动清除
//   R9  旧配置里的浏览器保留键（newChat: 'Ctrl+N'）→ 就近提示「已不允许绑定」
//   R10 旧配置里的保留键且主键为编辑键（newChat: 'Ctrl+Tab'）→ 提示为「已不允许绑定」，
//       不误报「影响浮窗内输入」（保留键页面收不到，与浮窗内输入无关）
//   R7  浏览器级说明文案含「表示当前没有绑定快捷键」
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

/** 设置页样式表不在本测范围（只断言 DOM 存在与文案）：CSS 导入一律 stub 成空模块 */
const cssStub = {
  name: 'css-stub',
  setup(b) {
    b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'css-stub' }));
    b.onLoad({ filter: /.*/, namespace: 'css-stub' }, () => ({ contents: '', loader: 'js' }));
  },
};

const bundle = await build({
  stdin: {
    contents: `
import { render } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import { h } from 'preact';
import { App, ShortcutsCard } from './src/options/App';

// ---- chrome 最小 mock：ShortcutsCard 只用到 commands.getAll（异步）；storage/tabs 兜底 ----
const W = window;
W.__mockCommands = [];
W.chrome = {
  commands: { getAll: () => Promise.resolve(W.__mockCommands) },
  storage: {
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    sync: { get: async () => ({}), set: async () => {} },
  },
  tabs: { create: async () => {} },
};

// Harness：自持 Settings 状态（patch 合并，与设置页「待保存设置」同构），逐场景重挂载
function Harness({ initial }) {
  const [s, setS] = useState(initial);
  return h(ShortcutsCard, { s, patch: (p) => setS((prev) => ({ ...prev, ...p })) });
}

const rootEl = document.createElement('div');
rootEl.id = '__hk_test_root__';
document.body.appendChild(rootEl);

// 完整设置页走真实保存函数，所有读写都在测试内存中。
W.__settings = () => {
  const db = W.db = { 'ps.wizardDone': true, 'ps.settings': { panelShortcuts: { newChat: 'Alt+J' } } };
  W.chrome.runtime = { getManifest: () => ({ version: 'test' }) };
  W.chrome.storage.onChanged = { addListener() {}, removeListener() {} };
  W.chrome.storage.local.get = async () => structuredClone(db);
  W.chrome.storage.local.set = async p => Object.assign(db, structuredClone(p));
  W.__mockCommands = [{ name: 'toggle-squire', description: '呼出书童', shortcut: 'Alt+N' }];
  render(h(App, {}), rootEl);
};

// 渲染一个场景（覆盖上一场景：先卸载清 effect 监听，再挂新 wrapper）
W.__renderScenario = (name, initial, commands) => {
  W.__mockCommands = commands ?? [];
  render(null, rootEl);
  const wrap = document.createElement('div');
  wrap.setAttribute('data-scenario', name);
  rootEl.appendChild(wrap);
  render(h(Harness, { initial: initial ?? {} }), wrap);
};

// 查询辅助：场景 wrapper 内取元素文本（无则 null）
W.__q = (scope, sel) => {
  const wrap = document.querySelector('[data-scenario="' + scope + '"]');
  if (!wrap) return null;
  const el = wrap.querySelector(sel);
  return el ? el.textContent : null;
};

// 输入法组合事件（isComposing / keyCode 只读，defineProperty 注入；window 捕获监听可收到）。
// 带 Alt 修饰：无修饰的 Process 本会被「字符键必须搭配修饰键」拦下，带修饰才暴露
// 「IME 事件被录成 Alt+Process」的缺陷。opts 可指定键名与组合态标志：
// 普通键名（如 'k'）＋组合态是设置页这一层过滤的独立回归面——formatKeyCombo 对
// Process 的防御挡不住它们，只有设置页过滤能拦。
W.__dispatchImeKeydown = (opts = {}) => {
  const { key = 'Process', isComposing = true, keyCode = 229 } = opts;
  const ev = new KeyboardEvent('keydown', { key, altKey: true, bubbles: true, cancelable: true });
  if (isComposing) Object.defineProperty(ev, 'isComposing', { get: () => true });
  if (keyCode != null) Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
  window.dispatchEvent(ev);
};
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
  plugins: [cssStub],
});

const results = [];
function record(id, pass, detail = '') {
  results.push({ id, pass: !!pass, detail: String(detail).slice(0, 200) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${pass ? '' : '  -- ' + String(detail).slice(0, 300)}`);
}

const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  page.on('pageerror', (e) => console.log('PAGE-ERROR: ' + e.message));
  await page.goto('about:blank');
  await page.evaluate(bundle.outputFiles[0].text);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const render = (name, initial, commands) =>
    page.evaluate(({ name, initial, commands }) => window.__renderScenario(name, initial, commands), { name, initial, commands });
  const qText = async (scope, sel) =>
    page.evaluate(({ scope, sel }) => window.__q(scope, sel), { scope, sel });
  const click = (scope, sel) => page.click(`[data-scenario="${scope}"] ${sel}`);

  // ===== R1 录制拦截：输入/编辑键 + 空格键（引用页面默认不绑定，保存前应保持「已禁用」）=====
  await render('r1', {}, []);
  const blocked = [
    ['Shift+Enter', /输入／编辑按键/],
    ['Backspace', /输入／编辑按键/],
    ['Shift+Tab', /输入／编辑按键/],
    ['Control+Shift+v', /文本编辑按键/],
    ['Delete', /输入／编辑按键/],
    ['ArrowDown', /输入／编辑按键/],
    ['Control+Space', /输入／编辑按键.*常被系统占用/],
    ['Alt+Space', /输入／编辑按键.*常被系统占用/],
  ];
  for (const [press, pattern] of blocked) {
    await click('r1', '[data-testid="hk-key-sourcesPanel"]');
    await sleep(120);
    await page.keyboard.press(press);
    await sleep(180);
    const err = await qText('r1', '[data-testid="hk-row-sourcesPanel"] [data-testid="hk-err"]');
    record(`R1-block-${press}`, !!err && pattern.test(err), `err=${JSON.stringify(err)}`);
    await page.keyboard.press('Escape'); // 退出录制态，键位应保持「已禁用」（未保存）
    await sleep(100);
    const keyAfter = await qText('r1', '[data-testid="hk-key-sourcesPanel"]');
    record(`R1-not-saved-${press}`, keyAfter === '已禁用', `key=${JSON.stringify(keyAfter)}`);
  }
  record('R1-nothing-saved', (await qText('r1', '[data-testid="hk-key-sourcesPanel"]')) === '已禁用');

  // ===== R2 录制过滤输入法组合事件 =====
  // 每个变体独立进入录制态，派发后断言「仍停在录制态、没有 hk-err、键位未变」：
  // 设置页这一层的过滤一旦被删，普通键名＋组合态会被 formatKeyCombo 放行并录成
  // Alt+K 之类保存（退出录制态、键位更新），此处即翻红。
  const imeVariants = [
    { name: 'isComposing-only', key: 'k', isComposing: true, keyCode: null },
    { name: 'keyCode229-only', key: 'k', isComposing: false, keyCode: 229 },
    { name: 'both-flags', key: 'k', isComposing: true, keyCode: 229 },
    { name: 'process-key', key: 'Process', isComposing: true, keyCode: 229 },
  ];
  await render('r2', {}, []);
  let r2Ok = true;
  const r2Detail = [];
  for (const v of imeVariants) {
    await click('r2', '[data-testid="hk-key-quickAsk"]');
    await sleep(120);
    await page.evaluate((opts) => window.__dispatchImeKeydown(opts), v);
    await sleep(180);
    const keyText = await qText('r2', '[data-testid="hk-key-quickAsk"]');
    const errText = await qText('r2', '[data-testid="hk-row-quickAsk"] [data-testid="hk-err"]');
    const ok = keyText === '按下新组合键…' && errText === null;
    r2Ok = r2Ok && ok;
    r2Detail.push(`${v.name}: key=${JSON.stringify(keyText)} err=${JSON.stringify(errText)}`);
    await page.keyboard.press('Escape'); // 退出录制态，进入下一变体
    await sleep(100);
  }
  record('R2-ime-ignored', r2Ok, r2Detail.join(' | '));
  await click('r2', '[data-testid="hk-key-quickAsk"]');
  await sleep(120);
  await page.keyboard.press('Control+Shift+K');
  await sleep(180);
  const keyValid = await qText('r2', '[data-testid="hk-key-quickAsk"]');
  record('R2-valid-after-ime', keyValid === 'Ctrl+Shift+K', `key=${JSON.stringify(keyValid)}`);

  // ===== R3 「恢复默认」冲突 =====
  await render('r3', {}, []);
  await click('r3', '[aria-label="禁用新对话快捷键"]');
  await sleep(150);
  await click('r3', '[data-testid="hk-key-sourcesPanel"]');
  await sleep(120);
  await page.keyboard.press('Alt+n');
  await sleep(180);
  const spKey = await qText('r3', '[data-testid="hk-key-sourcesPanel"]');
  await click('r3', '[aria-label="恢复新对话默认快捷键"]');
  await sleep(180);
  const ncKey = await qText('r3', '[data-testid="hk-key-newChat"]');
  const ncErr = await qText('r3', '[data-testid="hk-row-newChat"] [data-testid="hk-err"]');
  record(
    'R3-restore-blocked',
    spKey === 'Alt+N' && ncKey === '已禁用' && !!ncErr && /恢复后与「引用页面」冲突/.test(ncErr) && /请先更改或禁用/.test(ncErr),
    `sourcesPanel=${JSON.stringify(spKey)} newChat=${JSON.stringify(ncKey)} err=${JSON.stringify(ncErr)}`,
  );
  await click('r3', '[aria-label="禁用引用页面快捷键"]'); // 把引用页面改走
  await sleep(150);
  await click('r3', '[aria-label="恢复新对话默认快捷键"]');
  await sleep(180);
  const ncKey2 = await qText('r3', '[data-testid="hk-key-newChat"]');
  const ncErr2 = await qText('r3', '[data-testid="hk-row-newChat"] [data-testid="hk-err"]');
  record('R3-restore-ok-after-move', ncKey2 === 'Alt+N' && ncErr2 === null, `newChat=${JSON.stringify(ncKey2)} err=${JSON.stringify(ncErr2)}`);

  // ===== R4 旧配置浮窗内冲突常驻提示 =====
  await render('r4', { panelShortcuts: { newChat: 'Alt+N', historyDrawer: 'Alt+N' } }, []);
  await sleep(150);
  const ncConflict = await qText('r4', '[data-testid="hk-row-newChat"] [data-testid="hk-conflict"]');
  const hdConflict = await qText('r4', '[data-testid="hk-row-historyDrawer"] [data-testid="hk-conflict"]');
  record(
    'R4-conflict-both-rows',
    !!ncConflict && /「历史会话」/.test(ncConflict) && /同键只有一个动作会生效/.test(ncConflict)
      && !!hdConflict && /「新对话」/.test(hdConflict) && /同键只有一个动作会生效/.test(hdConflict),
    `newChat=${JSON.stringify(ncConflict)} historyDrawer=${JSON.stringify(hdConflict)}`,
  );
  // 无冲突的行不出提示（同页对照）
  const qaConflict = await qText('r4', '[data-testid="hk-row-quickAsk"] [data-testid="hk-conflict"]');
  record('R4-clean-row-no-hint', qaConflict === null, `quickAsk=${JSON.stringify(qaConflict)}`);

  // ===== R5 与浏览器级命令冲突常驻提示 =====
  await render('r5', {}, [{ name: 'toggle-squire', description: '呼出/收起书童浮窗', shortcut: 'Alt+C' }]);
  await sleep(250); // getAll 异步返回后渲染
  const bcHint = await qText('r5', '[data-testid="hk-row-copyLastReply"] [data-testid="hk-browser-conflict"]');
  record(
    'R5-browser-conflict-hint',
    !!bcHint && /浏览器级命令「呼出\/收起书童浮窗」/.test(bcHint) && /浏览器先消费该键，浮窗内收不到/.test(bcHint),
    `hint=${JSON.stringify(bcHint)}`,
  );
  const ncBc = await qText('r5', '[data-testid="hk-row-newChat"] [data-testid="hk-browser-conflict"]');
  record('R5-clean-row-no-hint', ncBc === null, `newChat=${JSON.stringify(ncBc)}`);

  // ===== R6 旧配置里的编辑键位：就近提示且不清除 =====
  await render('r6', { panelShortcuts: { sourcesPanel: 'Backspace' } }, []);
  await sleep(150);
  const warn = await qText('r6', '[data-testid="hk-row-sourcesPanel"] [data-testid="hk-edit-warn"]');
  const r6Key = await qText('r6', '[data-testid="hk-key-sourcesPanel"]');
  record(
    'R6-edit-key-warning-kept',
    !!warn && /影响浮窗内输入/.test(warn) && /不能再新绑定/.test(warn) && r6Key === 'Backspace',
    `warn=${JSON.stringify(warn)} key=${JSON.stringify(r6Key)}`,
  );

  // ===== R8 旧配置里的文本编辑基础键：提示「已不允许绑定」且不清除 =====
  await render('r8', { panelShortcuts: { copyLastReply: 'Ctrl+V' } }, []);
  await sleep(150);
  const vWarn = await qText('r8', '[data-testid="hk-row-copyLastReply"] [data-testid="hk-edit-warn"]');
  const vKey = await qText('r8', '[data-testid="hk-key-copyLastReply"]');
  record(
    'R8-textedit-key-warning-kept',
    !!vWarn && /已不允许绑定/.test(vWarn) && !/影响浮窗内输入/.test(vWarn) && vKey === 'Ctrl+V',
    `warn=${JSON.stringify(vWarn)} key=${JSON.stringify(vKey)}`,
  );

  // ===== R9 旧配置里的浏览器保留键：提示「已不允许绑定」=====
  await render('r9', { panelShortcuts: { newChat: 'Ctrl+N' } }, []);
  await sleep(150);
  const nWarn = await qText('r9', '[data-testid="hk-row-newChat"] [data-testid="hk-edit-warn"]');
  const nKey = await qText('r9', '[data-testid="hk-key-newChat"]');
  record(
    'R9-reserved-key-warning',
    !!nWarn && /已不允许绑定/.test(nWarn) && nKey === 'Ctrl+N',
    `warn=${JSON.stringify(nWarn)} key=${JSON.stringify(nKey)}`,
  );

  // ===== R10 保留键（主键为编辑键）走通用文案，不误报影响输入 =====
  await render('r10', { panelShortcuts: { newChat: 'Ctrl+Tab' } }, []);
  await sleep(150);
  const ctWarn = await qText('r10', '[data-testid="hk-row-newChat"] [data-testid="hk-edit-warn"]');
  const ctKey = await qText('r10', '[data-testid="hk-key-newChat"]');
  record(
    'R10-reserved-tab-key-generic-copy',
    !!ctWarn && /已不允许绑定/.test(ctWarn) && !/影响浮窗内输入/.test(ctWarn) && ctKey === 'Ctrl+Tab',
    `warn=${JSON.stringify(ctWarn)} key=${JSON.stringify(ctKey)}`,
  );

  // ===== R7 浏览器级说明文案 =====
  await render('r7', {}, []);
  const info = await qText('r7', '.browser-shortcuts .shortcuts-info');
  record('R7-browser-desc-copy', !!info && info.includes('表示当前没有绑定快捷键'), `info=${JSON.stringify(info?.slice(0, 80))}`);

  // 新页面隔离前面的组件夹具。安全上下文用于空密钥指纹，不访问网络。
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }));
  await page.goto('https://pagesquire.invalid/');
  await page.evaluate(bundle.outputFiles[0].text);
  await page.evaluate(() => window.__settings());
  const byId = id => page.getByTestId(id);
  await byId('settings-nav-shortcuts').click();
  await byId('browser-commands').getByText('Alt+N').waitFor();
  await byId('hk-row-newChat').locator('.small-action').first().click();
  record('R11-single-restore-blocked', await byId('hk-key-newChat').innerText() === 'Alt+J' && await byId('hk-err').count() === 1);
  await page.getByText('全部恢复默认', { exact: true }).click();
  record('R12-all-restore-blocked', await byId('hk-key-newChat').innerText() === 'Alt+J' && await byId('hk-err').count() === 1);

  await byId('settings-nav-notes').click();
  await byId('transcribe-prompt').locator('..').locator('summary').click();
  await byId('transcribe-prompt').fill('qa-settings');
  await byId('settings-nav-shortcuts').click();
  await byId('hk-key-sourcesPanel').click();
  await sleep(120);
  await page.keyboard.press('Alt+k');
  await byId('hk-key-sourcesPanel').filter({ hasText: 'Alt+K' }).waitFor({ timeout: 3000 });
  // 不发 focus 事件，模拟浏览器绑定在录制和落盘之间发生变化。
  await page.evaluate(() => { window.__mockCommands[0].shortcut = 'Alt+K'; });
  await byId('btn-save').click();
  await page.locator('.status.err').filter({ hasText: '快捷键未保存' }).waitFor({ timeout: 3000 });
  const saved = () => page.evaluate(() => window.db['ps.settings']);
  const partial = await saved();
  record('R13-save-rechecks-browser', partial.panelShortcuts.newChat === 'Alt+J' && !partial.panelShortcuts.sourcesPanel);
  record('R14-unrelated-settings-saved', partial.transcribePromptOverride === 'qa-settings');
  record('R15-preserve-pending', await byId('hk-key-sourcesPanel').innerText() === 'Alt+K' && await byId('opt-save-state').innerText() === '待保存');
  await page.evaluate(() => { window.__mockCommands[0].shortcut = 'Alt+Shift+Q'; });
  await byId('btn-save').click();
  await page.waitForFunction(() => window.db['ps.settings'].panelShortcuts.sourcesPanel === 'Alt+K', null, { timeout: 3000 });
  record('R16-resave-after-release', (await saved()).panelShortcuts.sourcesPanel === 'Alt+K');
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.pass);
console.log(`\n=== shortcut-settings-ui-unit: ${results.length - failed.length}/${results.length} PASS ===`);
if (failed.length) {
  console.log('FAILED: ' + failed.map((f) => f.id).join(', '));
  process.exit(1);
}
