// 白盒单测：默认快捷键方案（功能一）——不开浏览器、不联网。
// 命令（在仓库任意根目录或任意 git worktree）：node qa/harness/shortcut-rules-unit-test.mjs
// 写法沿 quick-ask-unit.mjs：esbuild 内存打包真实 TS 模块后断言；manifest 与源码用文件只读断言。
// 覆盖：
//   D1 新默认值表逐项（sourcesPanel 默认不绑定）
//   D2 manifest.json 命令清单与默认键（四个命令，浮窗和截图注释有默认键，
//      无 summon-new-chat；权限/host_permissions 与基线一致，不含新增项）
//   N1-N6 normalizeCombo：大小写、修饰键顺序、别名去重、无损（Escape 原样）与幂等、
//      主键为「+」的组合保真（Ctrl++ / Ctrl + + → Ctrl++）、空格键归一（旧写法
//      'Ctrl+ ' / 'Ctrl+Spacebar' → Space 口径）
//   F1-F2 formatKeyCombo：空格产出 Space（旧写法 'Ctrl+ ' 的来源修复）、Process /
//      Unidentified / Dead / 纯修饰键防御性返回 null
//   V1 浏览器保留键拦截（Ctrl+N/T/W 系 + Ctrl+Tab / Ctrl+Shift+Tab，Chromium 保留命令）
//   V2 Windows 系统键拦截（Alt+Tab、Alt+F4、Alt+Escape、Ctrl+Escape、
//      Ctrl+Shift+Escape、Ctrl+Alt+Delete，系统先消费页面收不到）
//   V3 文本编辑按键拦截（Ctrl+A/C/X/V/Z/Y/Shift+Z，绑走会劫持浮窗输入）
//   V4 合法组合放行 + 不过度拦截（Ctrl+1/D/F/P/S/G 等可保存；Alt+Shift+T 只提醒不拦）
//   V6-V7 输入／编辑／焦点导航键整体禁绑（Enter/Tab/Backspace/Delete/Space/Insert/
//      方向键/Home/End/PageUp/PageDown，不论修饰键）；Esc 与 F 键仍可单独使用；
//      Ctrl+Space / Alt+Space 文案点明常被系统占用；裸键拦截优先级
//   R1-R3 风险提醒分流：每个风险键可保存且有提醒文案（Ctrl+Space 已从风险表移除——
//      空格键被编辑键规则整体禁绑，断言改为「被拦截」）；保留/系统键不重复出风险提示
//   C1-C7 冲突判定：浮窗内互斥、与快捷提问互斥（跨生效范围仍拦）、与浏览器级实际绑定
//      互斥（含修饰键顺序差异）、禁用项不参与冲突、生效键位两两冲突检测（常驻提示）、
//      恢复默认冲突判定、可编辑目标运行时兜底判定
//   M1-M5 升级兼容（resolvePanelShortcuts）：旧配置缺键→新默认、''→保留禁用、
//      显式自定义值保留（含大小写差异归一）、sourcesPanel 未配置→不绑定、恢复默认→新默认状态
//   S1-S2 源码文本断言：S1 summon-new-chat / ui.newChat / onSummonNewChat 全链路移除；
//      S2 浮窗首次加载、设置热更新均过滤已保存的编辑和导航键
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(import.meta.dirname, '../../package.json'))('esbuild');

const bundle = await build({
  stdin: {
    contents: `
export {
  PANEL_SHORTCUT_META, DEFAULT_PANEL_SHORTCUTS, resolvePanelShortcuts, normalizeCombo,
  formatKeyCombo, validateCombo, browserReservedReason, windowsReservedReason,
  textEditBlockReason, inputEditBlockReason, runtimeShortcuts, changedShortcutConflict,
  comboRiskHint, panelConflict, browserCommandConflict, restoreConflictReason,
  findPanelConflicts, savedComboWarning,
} from './src/shared/shortcuts';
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

// ---------- D1 新默认值表 ----------
record('D1-default-table', () => {
  assert.equal(m.DEFAULT_PANEL_SHORTCUTS.stopOrCollapse, 'Escape');
  assert.equal(m.DEFAULT_PANEL_SHORTCUTS.newChat, 'Alt+N');
  assert.equal(m.DEFAULT_PANEL_SHORTCUTS.copyLastReply, 'Alt+C');
  assert.equal(m.DEFAULT_PANEL_SHORTCUTS.historyDrawer, 'Alt+H');
  assert.equal(m.DEFAULT_PANEL_SHORTCUTS.quickAsk, 'Alt+Q');
  assert.equal(m.DEFAULT_PANEL_SHORTCUTS.sourcesPanel, '', 'sourcesPanel 默认不绑定');
  // 默认表不含 Alt+R / Alt+Shift 系旧默认键
  for (const v of Object.values(m.DEFAULT_PANEL_SHORTCUTS)) {
    assert.ok(!/Alt\+Shift/.test(v), `浮窗内默认键不应占用 Alt+Shift 系：${v}`);
    assert.notEqual(v, 'Alt+R', '浮窗内默认键不应再有 Alt+R');
  }
});

// ---------- D2 manifest.json 命令清单与默认键 ----------
const manifest = JSON.parse(fs.readFileSync(path.join(srcRoot, 'public/manifest.json'), 'utf8'));
record('D2-manifest-commands', () => {
  const cmds = manifest.commands ?? {};
  const names = Object.keys(cmds).sort();
  assert.deepEqual(names, ['bili-convert', 'open-tasks', 'region-annotation', 'toggle-squire']);
  assert.equal(cmds['region-annotation'].suggested_key.default, 'Alt+Shift+V');
  assert.equal(cmds['toggle-squire'].suggested_key.default, 'Alt+Shift+Q');
  assert.equal(cmds['toggle-squire'].description, '呼出/收起书童浮窗');
  assert.ok(!('summon-new-chat' in cmds), 'summon-new-chat 已彻底移除');
  assert.ok(!('suggested_key' in cmds['bili-convert']), 'bili-convert 默认不绑定');
  assert.ok(!('suggested_key' in cmds['open-tasks']), 'open-tasks 默认不绑定');
});
record('D2-manifest-permissions-unchanged', () => {
  // 基线 9a5b21a 的权限清单：本次改动不新增任何权限
  assert.deepEqual(manifest.permissions, [
    'storage',
    'notifications',
    'offscreen',
    'alarms',
    'scripting',
    'activeTab',
    'unlimitedStorage',
  ]);
  assert.equal(manifest.version, JSON.parse(fs.readFileSync(path.join(srcRoot, 'package.json'), 'utf8')).version);
  assert.ok(Array.isArray(manifest.host_permissions) && manifest.host_permissions.length > 0);
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*', 'http://*/*']);
});

// ---------- N1-N5 规范化 ----------
record('N1-normalize-case', () => {
  assert.equal(m.normalizeCombo('alt+shift+q'), 'Alt+Shift+Q');
  assert.equal(m.normalizeCombo('SHIFT+ALT+Q'), 'Alt+Shift+Q');
  assert.equal(m.normalizeCombo('Alt+q'), 'Alt+Q');
  assert.equal(m.normalizeCombo('ctrl+shift+n'), 'Ctrl+Shift+N');
});
record('N2-normalize-modifier-order', () => {
  assert.equal(m.normalizeCombo('Shift+Alt+Q'), 'Alt+Shift+Q');
  assert.equal(m.normalizeCombo('Alt+Ctrl+P'), 'Ctrl+Alt+P');
  assert.equal(m.normalizeCombo('Meta+Ctrl+A'), 'Ctrl+Meta+A');
});
record('N3-normalize-aliases-dedupe', () => {
  assert.equal(m.normalizeCombo('control+alt+del'), 'Ctrl+Alt+Delete');
  assert.equal(m.normalizeCombo('option+esc'), 'Alt+Escape');
  assert.equal(m.normalizeCombo('Ctrl+ctrl+A'), 'Ctrl+A');
  assert.equal(m.normalizeCombo('Cmd+P'), 'Meta+P');
});
record('N4-normalize-lossless-idempotent', () => {
  assert.equal(m.normalizeCombo('Escape'), 'Escape');
  assert.equal(m.normalizeCombo('F5'), 'F5');
  assert.equal(m.normalizeCombo('ArrowUp'), 'ArrowUp');
  assert.equal(m.normalizeCombo(''), '');
  for (const c of ['Escape', 'Alt+N', 'Ctrl+Shift+T', 'Meta+P', 'F12', 'Ctrl++', '+', 'Ctrl+Space', 'Shift+Space', 'Space']) {
    assert.equal(m.normalizeCombo(m.normalizeCombo(c)), m.normalizeCombo(c), `幂等：${JSON.stringify(c)}`);
  }
});
record('N5-normalize-plus-main-key-preserved', () => {
  // formatKeyCombo 对 Ctrl+加号键产出 Ctrl++，规范化必须保真（回归：曾退化成 Ctrl 导致键位失配）
  assert.equal(m.normalizeCombo('Ctrl++'), 'Ctrl++');
  assert.equal(m.normalizeCombo('Ctrl + +'), 'Ctrl++', '带空格写法同归一');
  assert.equal(m.normalizeCombo('Alt++'), 'Alt++');
  assert.equal(m.normalizeCombo('+'), '+', '裸 + 键保真');
  assert.equal(m.normalizeCombo('Ctrl+'), 'Ctrl++', '以 + 结尾 = 主键「+」键本身');
  assert.equal(m.resolvePanelShortcuts({ stopOrCollapse: 'Ctrl++' }).stopOrCollapse, 'Ctrl++', '已保存键位不因规范化失配');
});
record('N6-normalize-space-main-key', () => {
  // 空格键统一归一为 Space（P2-01：旧写法末尾空格曾被 trim 退化成「+」键 Ctrl++）
  assert.equal(m.normalizeCombo('Ctrl+ '), 'Ctrl+Space', '旧写法末尾空格 = 空格键');
  assert.equal(m.normalizeCombo('Ctrl+Space'), 'Ctrl+Space');
  assert.equal(m.normalizeCombo('control+space'), 'Ctrl+Space', '大小写与别名');
  assert.equal(m.normalizeCombo('Shift+ '), 'Shift+Space');
  assert.equal(m.normalizeCombo('Ctrl+Shift+ '), 'Ctrl+Shift+Space');
  assert.equal(m.normalizeCombo('Ctrl+Spacebar'), 'Ctrl+Space', '旧命名 Spacebar');
  assert.equal(m.normalizeCombo('Ctrl + '), 'Ctrl+Space', '带空格分隔写法的空白主键段');
  assert.equal(m.normalizeCombo('Space'), 'Space');
  assert.equal(m.normalizeCombo(' '), '', '纯空白＝无有效段（不凭空造出空格键绑定）');
  // 「+」键语义不能被空格归一破坏（末段空串与末段空白字符是两个键）
  assert.equal(m.normalizeCombo('Ctrl++'), 'Ctrl++');
  assert.equal(m.normalizeCombo('Ctrl + +'), 'Ctrl++');
  assert.equal(m.normalizeCombo('Ctrl+N'), 'Ctrl+N', '常规键位语义不变');
  assert.equal(m.normalizeCombo('Alt+N'), 'Alt+N');
  // 幂等
  for (const c of ['Ctrl+Space', 'Shift+Space', 'Ctrl+Shift+Space', 'Space', 'Ctrl++', 'Ctrl + +']) {
    assert.equal(m.normalizeCombo(m.normalizeCombo(c)), m.normalizeCombo(c), `幂等：${JSON.stringify(c)}`);
  }
});

// ---------- F1-F2 formatKeyCombo ----------
const ev = (key, mods = {}) => ({
  key,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift,
  metaKey: !!mods.meta,
});
record('F1-format-space-uses-space-name', () => {
  assert.equal(m.formatKeyCombo(ev(' ', { ctrl: true })), 'Ctrl+Space', 'Ctrl+空格产出 Space 口径');
  assert.equal(m.formatKeyCombo(ev(' ', { ctrl: true, shift: true })), 'Ctrl+Shift+Space');
  assert.equal(m.formatKeyCombo(ev(' ')), 'Space');
  assert.equal(m.formatKeyCombo(ev('Spacebar', { ctrl: true })), 'Ctrl+Space', '旧命名 Spacebar 同归一');
  // 旧配置 'Ctrl+ ' 规范化后的串必须等于实际按下时的产出（旧配置不因修复继续失效）
  assert.equal(
    m.resolvePanelShortcuts({ sourcesPanel: 'Ctrl+ ' }).sourcesPanel,
    m.formatKeyCombo(ev(' ', { ctrl: true })),
    '旧配置规范化 = 实际按键产出',
  );
  assert.equal(m.resolvePanelShortcuts({ sourcesPanel: 'Ctrl+ ' }).sourcesPanel, 'Ctrl+Space');
});
record('F2-format-ime-and-modifier-null', () => {
  // 输入法组合态键名与纯修饰键防御性返回 null（P2-02）
  assert.equal(m.formatKeyCombo(ev('Process', { alt: true })), null, 'Process');
  assert.equal(m.formatKeyCombo(ev('Unidentified')), null, 'Unidentified');
  assert.equal(m.formatKeyCombo(ev('Dead')), null, 'Dead');
  for (const k of ['Control', 'Alt', 'Shift', 'Meta']) {
    assert.equal(m.formatKeyCombo(ev(k)), null, `纯修饰键 ${k}`);
  }
  assert.equal(m.formatKeyCombo(ev('', { ctrl: true })), null, '空 key');
});

// ---------- V1 浏览器保留键拦截 ----------
record('V1-browser-reserved-blocked', () => {
  for (const c of [
    'Ctrl+N',
    'Ctrl+T',
    'Ctrl+W',
    'Ctrl+Shift+N',
    'Ctrl+Shift+T',
    'Ctrl+Shift+W',
    'Ctrl+Tab', // 切换标签页（Chromium 保留命令）
    'Ctrl+Shift+Tab', // 反向切换标签页
  ]) {
    assert.ok(m.validateCombo(c), `拦截浏览器保留键 ${c}`);
    assert.ok(m.browserReservedReason(c), `browserReservedReason 命中 ${c}`);
  }
});
record('V1b-browser-reserved-normalized', () => {
  assert.ok(m.validateCombo('ctrl+tab'), '小写仍拦截');
  assert.equal(m.browserReservedReason('Shift+Ctrl+Tab'), m.browserReservedReason('Ctrl+Shift+Tab'), '顺序差异不绕过');
});

// ---------- V2 Windows 系统键拦截 ----------
record('V2-windows-system-keys-blocked', () => {
  for (const c of [
    'Alt+Tab', // 切换应用
    'Alt+F4', // 关闭活动项目
    'Alt+Escape', // 循环切换窗口（formatKeyCombo 产出 Escape 拼写）
    'Ctrl+Escape', // 开始菜单
    'Ctrl+Shift+Escape', // 任务管理器
    'Ctrl+Alt+Delete', // 安全屏
  ]) {
    assert.ok(m.validateCombo(c), `拦截 Windows 系统键 ${c}`);
    const reason = m.windowsReservedReason(c);
    assert.ok(reason && /Windows 系统快捷键/.test(reason), `windowsReservedReason 文案 ${c}`);
  }
});

// ---------- V3 文本编辑按键拦截 ----------
record('V3-text-edit-keys-blocked', () => {
  for (const c of ['Ctrl+A', 'Ctrl+C', 'Ctrl+X', 'Ctrl+V', 'Ctrl+Shift+V', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z']) {
    assert.ok(m.validateCombo(c), `拦截文本编辑键 ${c}`);
    const reason = m.textEditBlockReason(c);
    assert.ok(reason && /文本编辑按键/.test(reason), `textEditBlockReason 文案 ${c}`);
  }
});

// ---------- V4 合法组合放行 + 不过度拦截 ----------
record('V4-legal-combos-pass', () => {
  assert.equal(m.validateCombo('Alt+Shift+Q'), null);
  assert.equal(m.validateCombo('Alt+R'), null);
  assert.equal(m.validateCombo('Ctrl+Alt+K'), null, 'Ctrl+Alt+K 可保存（原 V8-5 用 PageDown，现已属编辑导航键禁绑）');
  assert.equal(m.validateCombo('Escape'), null);
  assert.equal(m.validateCombo('F2'), null);
  assert.equal(m.validateCombo('Ctrl++'), null, 'Ctrl+加号键可保存（主键 + 保真）');
});
record('V4b-no-over-blocking', () => {
  // 不在浏览器保留清单 / 不破坏输入的组合必须放行（网页与浮窗可接管）
  for (const c of ['Ctrl+1', 'Ctrl+D', 'Ctrl+F', 'Ctrl+P', 'Ctrl+S', 'Ctrl+G']) {
    assert.equal(m.validateCombo(c), null, `${c} 不应被拦`);
    assert.equal(m.browserReservedReason(c), null, `${c} 非保留键`);
    assert.equal(m.windowsReservedReason(c), null, `${c} 非 Windows 系统键`);
    assert.equal(m.textEditBlockReason(c), null, `${c} 非文本编辑键`);
  }
});
record('V5-blocked-keys-not-flagged-reserved', () => {
  assert.equal(m.browserReservedReason('Alt+Shift+Q'), null);
  assert.equal(m.browserReservedReason('Escape'), null);
  assert.equal(m.browserReservedReason('Alt+Shift+T'), null, '焦点工具栏不在保留表（页面可接管，只提醒）');
  assert.equal(m.windowsReservedReason('Alt+Shift+Q'), null);
  assert.equal(m.textEditBlockReason('Alt+C'), null, '浮窗默认复制键 Alt+C 不在文本编辑表');
});

// ---------- V6-V7 输入／编辑／焦点导航键整体禁绑（P1-02）----------
const INPUT_EDIT_KEYS = [
  'Enter', 'Tab', 'Backspace', 'Delete', 'Space', 'Insert',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
];
const MOD_SETS = [[], ['Ctrl'], ['Alt'], ['Shift'], ['Ctrl', 'Shift']];
record('V6-input-edit-keys-blocked-all-modifiers', () => {
  for (const key of INPUT_EDIT_KEYS) {
    for (const mods of MOD_SETS) {
      const combo = [...mods, key].join('+');
      const reason = m.validateCombo(combo);
      assert.ok(reason, `拦截输入／编辑键 ${combo}`);
      assert.ok(m.inputEditBlockReason(combo), `inputEditBlockReason 命中 ${combo}`);
      // 主键恰为 Tab／Delete 的保留键／系统键（Ctrl+Tab、Alt+Tab、Ctrl+Alt+Delete 等）
      // 文案优先说「页面收不到」，其余组合说影响浮窗内输入
      const reserved = m.browserReservedReason(combo) ?? m.windowsReservedReason(combo);
      if (reserved) {
        assert.equal(reason, reserved, `${combo} 文案优先报保留/系统原因：${reason}`);
      } else {
        assert.ok(/输入／编辑按键/.test(reason), `${combo} 文案说清影响浮窗内输入：${reason}`);
      }
    }
  }
});
record('V6-space-system-occupied-copy', () => {
  // Ctrl+Space（Windows 输入法切换）与 Alt+Space（窗口菜单）文案点明常被系统占用
  const ctrlSpace = m.validateCombo('Ctrl+Space');
  const altSpace = m.validateCombo('Alt+Space');
  assert.ok(/常被系统占用/.test(ctrlSpace), `Ctrl+Space 文案：${ctrlSpace}`);
  assert.ok(/常被系统占用/.test(altSpace), `Alt+Space 文案：${altSpace}`);
  assert.equal(m.runtimeShortcuts({ newChat: 'Ctrl+ ', quickAsk: 'Alt+Space' }).newChat, null);
  assert.equal(m.runtimeShortcuts({ quickAsk: 'Alt+Space' }).quickAsk, null);
});
record('V6-bare-key-priority-over-plain-key-rule', () => {
  // 拦截顺序：裸 Backspace 报编辑键原因，不是「字符键必须搭配修饰键」
  const bare = m.validateCombo('Backspace');
  assert.ok(bare && /输入／编辑按键/.test(bare), `裸 Backspace 文案：${bare}`);
  assert.ok(!/字符键必须搭配/.test(bare), '不得误报「字符键必须搭配修饰键」');
  for (const c of ['ArrowLeft', 'Home', 'Insert', 'Space']) {
    const reason = m.validateCombo(c);
    assert.ok(reason && /输入／编辑按键/.test(reason) && !/字符键必须搭配/.test(reason), `裸 ${c} 同走编辑键文案：${reason}`);
  }
});
record('V7-still-allowed-combos', () => {
  // 可单独使用的键只剩 Esc 与 F 功能键；带修饰键的常规组合不受影响
  for (const c of ['Escape', 'F5', 'Shift+F5', 'Alt+N', 'Ctrl+Shift+K', 'Alt+Shift+Q']) {
    assert.equal(m.validateCombo(c), null, `${c} 仍放行`);
  }
  // 裸字符键走「字符键必须搭配修饰键」分支：文案不再写「方向键等可单独使用」
  // （方向键已归输入／编辑键整体禁绑，见 V6）
  const plainMsg = m.validateCombo('a');
  assert.ok(plainMsg && /仅 Esc、F1-F12 可单独使用/.test(plainMsg) && !/方向键/.test(plainMsg), `裸字符键文案：${plainMsg}`);
});
record('V8-legacy-saved-combo-warning-classification', () => {
  // 保留键／系统键的拦截文案优先于输入／编辑键文案：主键恰为 Tab／Delete 的组合
  // 页面根本收不到，与浮窗内输入无关，不能报「输入／编辑按键」
  for (const c of ['Ctrl+Tab', 'Ctrl+Shift+Tab']) {
    const reason = m.validateCombo(c);
    assert.ok(/浏览器保留键/.test(reason) && !/输入／编辑按键/.test(reason), `${c} 文案：${reason}`);
  }
  for (const c of ['Alt+Tab', 'Ctrl+Alt+Delete']) {
    const reason = m.validateCombo(c);
    assert.ok(/Windows 系统快捷键/.test(reason) && !/输入／编辑按键/.test(reason), `${c} 文案：${reason}`);
  }
  // 其余键文案不变：输入／编辑键仍报影响浮窗内输入
  for (const c of ['Backspace', 'Shift+Enter', 'Ctrl+Space', 'Alt+Space']) {
    const reason = m.validateCombo(c);
    assert.ok(/输入／编辑按键/.test(reason), `${c} 仍走输入／编辑键文案：${reason}`);
  }
  // 设置页「已保存但现在不允许」提示（savedComboWarning）分类同口径：
  // 保留键／系统键走通用文案，不报「影响浮窗内输入」；输入／编辑键报输入类文案；
  // 其余已不允许的组合（文本编辑基础键等）走通用文案
  for (const c of ['Ctrl+Tab', 'Alt+Tab', 'Ctrl+N', 'Ctrl+V']) {
    const warn = m.savedComboWarning(c);
    assert.ok(warn && /已不允许绑定/.test(warn) && !/影响浮窗内输入/.test(warn), `${c} 提示走通用文案：${warn}`);
  }
  for (const c of ['Backspace', 'Shift+Enter', 'Ctrl+Space']) {
    const warn = m.savedComboWarning(c);
    assert.ok(warn && /影响浮窗内输入/.test(warn), `${c} 提示报输入类文案：${warn}`);
  }
  for (const c of ['Alt+N', 'Alt+Shift+Q', 'Ctrl+Alt+K']) {
    assert.equal(m.savedComboWarning(c), null, `仍允许的组合无提示：${c}`);
  }
});

// ---------- R1-R3 风险提醒分流 ----------
const RISK_KEYS = [
  'Alt+Shift+S',
  'Alt+Shift+N',
  'Alt+Shift+T', // Chrome/Edge 工具栏聚焦（页面可接管，不拦、只提醒）
  'Alt+R',
  'Alt+A',
  'Ctrl+Alt+W',
  'Ctrl+Alt+A',
  'Ctrl+Shift+A',
  'Alt+Shift+R',
];
record('R1-risk-keys-saveable', () => {
  for (const c of RISK_KEYS) {
    assert.equal(m.validateCombo(c), null, `风险键可保存：${c}`);
    assert.equal(m.browserReservedReason(c), null, `风险键不在浏览器保留表：${c}`);
    assert.equal(m.windowsReservedReason(c), null, `风险键不在 Windows 系统表：${c}`);
    assert.equal(m.textEditBlockReason(c), null, `风险键不在文本编辑表：${c}`);
    assert.equal(m.inputEditBlockReason(c), null, `风险键不在输入／编辑键表：${c}`);
  }
});
record('R2-risk-keys-have-hint', () => {
  for (const c of RISK_KEYS) {
    const hint = m.comboRiskHint(c);
    assert.ok(hint, `风险键有提醒文案：${c}`);
    assert.ok(/冲突/.test(hint), `文案用「可能与…冲突」语气：${hint}`);
    assert.ok(!/已检测到|已被占用/.test(hint), `文案不得声称已探测到占用：${hint}`);
  }
  assert.ok(/工具栏聚焦/.test(m.comboRiskHint('Alt+Shift+T')), 'Alt+Shift+T 文案指向工具栏聚焦');
});
record('R2b-ctrl-space-removed-from-risk-table', () => {
  // Ctrl+Space 已从风险表移除（P2-01-c）：空格键被编辑键规则整体禁绑，留着是死数据
  assert.equal(m.comboRiskHint('Ctrl+Space'), null, 'Ctrl+Space 不再出风险提示');
  assert.ok(m.validateCombo('Ctrl+Space'), 'Ctrl+Space 改为直接拦截（输入／编辑键）');
});
record('R3-risk-hint-normalized-and-negative', () => {
  assert.equal(m.comboRiskHint('alt+shift+n'), m.comboRiskHint('Alt+Shift+N'));
  assert.equal(m.comboRiskHint('Ctrl+Q'), null, '无风险键返回 null');
  assert.equal(m.comboRiskHint('Ctrl+N'), null, '被拦保留键不重复出风险提示');
});

// ---------- C1-C4 冲突判定 ----------
record('C1-panel-mutual-conflict', () => {
  const taken = [
    { id: 'newChat', label: '新对话', combo: 'Alt+N' },
    { id: 'quickAsk', label: '快捷提问', combo: 'Alt+Q' },
  ];
  assert.equal(m.panelConflict('Alt+N', taken), '与「新对话」冲突');
});
record('C2-panel-conflict-vs-quickask-across-scope', () => {
  const taken = [{ id: 'quickAsk', label: '快捷提问', combo: 'alt+q' }]; // 已保存键位带小写
  assert.equal(m.panelConflict('Alt+Q', taken), '与「快捷提问」冲突', '生效范围不同也拦截');
  assert.equal(m.panelConflict('ALT+q', taken), '与「快捷提问」冲突', '大小写差异不绕过');
});
record('C3-panel-disabled-not-conflicting', () => {
  const taken = [
    { id: 'newChat', label: '新对话', combo: null },
    { id: 'quickAsk', label: '快捷提问', combo: null },
  ];
  assert.equal(m.panelConflict('Alt+N', taken), null, '禁用项不参与冲突');
});
record('C4-browser-command-conflict-normalized', () => {
  const bound = [
    { name: 'toggle-squire', shortcut: 'Alt+Shift+Q', description: '呼出/收起书童浮窗' },
    { name: 'bili-convert', shortcut: '', description: '把当前视频转成笔记' },
  ];
  assert.ok(m.browserCommandConflict('Alt+Shift+Q', bound));
  assert.ok(m.browserCommandConflict('shift+alt+q', bound), '顺序与大小写差异不绕过');
  assert.equal(m.browserCommandConflict('Alt+Shift+N', bound), null, '未绑定命令与其他键不冲突');
  assert.ok(/浮窗内收不到/.test(m.browserCommandConflict('Alt+Shift+Q', bound)), '文案点明浏览器先消费');
});
record('C5-find-panel-conflicts-persistent-hint', () => {
  // P1-01-a 常驻提示：生效键位相同的启用中动作两两检出（覆盖旧配置本来就冲突等来源）
  const conflicts = m.findPanelConflicts(m.resolvePanelShortcuts({ newChat: 'Alt+N', historyDrawer: 'Alt+N' }));
  const ids = conflicts.map((c) => c.id);
  assert.ok(ids.includes('newChat') && ids.includes('historyDrawer'), `两行动作都被标记：${JSON.stringify(conflicts)}`);
  const nc = conflicts.find((c) => c.id === 'newChat');
  assert.equal(nc?.other, 'historyDrawer', 'newChat 的冲突对方是 historyDrawer');
  // 禁用项与不同键不误报
  assert.equal(m.findPanelConflicts(m.resolvePanelShortcuts({ newChat: 'Alt+N', historyDrawer: '' })).length, 0, '禁用不参与');
  assert.equal(m.findPanelConflicts(m.resolvePanelShortcuts(null)).length, 0, '默认键位互不冲突');
});
record('C6-restore-conflict-reason', () => {
  // P1-01-b 场景：禁用 newChat → sourcesPanel 绑 Alt+N → 恢复 newChat（默认 Alt+N）→ 冲突
  const resolved = m.resolvePanelShortcuts({ newChat: '', sourcesPanel: 'Alt+N' });
  const taken = m.PANEL_SHORTCUT_META.filter((x) => x.id !== 'newChat').map((x) => ({
    id: x.id,
    label: x.label,
    combo: resolved[x.id],
  }));
  const msg = m.restoreConflictReason(m.DEFAULT_PANEL_SHORTCUTS.newChat, taken);
  assert.ok(msg && /引用页面/.test(msg) && /Alt\+N/.test(msg), `恢复冲突文案：${msg}`);
  assert.ok(/请先更改或禁用/.test(msg), '文案点明怎么办');
  // 无冲突不报（taken 需排除被恢复动作自身；Alt+Q 与其余启用动作键位均不同）
  const takenQa = m.PANEL_SHORTCUT_META.filter((x) => x.id !== 'quickAsk').map((x) => ({
    id: x.id,
    label: x.label,
    combo: resolved[x.id],
  }));
  assert.equal(m.restoreConflictReason(m.DEFAULT_PANEL_SHORTCUTS.quickAsk, takenQa), null, '无冲突返回 null');
  // 默认不绑定的动作（''）恢复永不冲突
  assert.equal(m.restoreConflictReason(m.DEFAULT_PANEL_SHORTCUTS.sourcesPanel, taken), null);
});
record('C7-runtime-keeps-navigation-and-editing', () => {
  for (const key of ['Backspace', 'Shift+Enter', 'Shift+Tab', 'Tab', 'Delete', 'ArrowDown', 'Home',
    'PageUp', 'Ctrl+Space', 'Ctrl+V', 'Ctrl+Shift+V', 'Ctrl+A', 'Ctrl+Shift+Z']) {
    const cfg = Object.freeze({ sourcesPanel: key, quickAsk: key });
    assert.equal(m.runtimeShortcuts(cfg).sourcesPanel, null, key);
    assert.equal(m.runtimeShortcuts(cfg).quickAsk, null, key);
    assert.equal(m.resolvePanelShortcuts(cfg).sourcesPanel, key, '设置页保留旧键位');
  }
  for (const key of ['Alt+N', 'Escape', 'Alt+Shift+Q', 'Ctrl+Alt+K', '']) {
    assert.equal(m.runtimeShortcuts({ newChat: key }).newChat, key || null);
  }
});

record('C8-save-or-reset-only-blocks-new-conflicts', () => {
  const original = m.resolvePanelShortcuts({ newChat: 'Alt+J' });
  const defaults = m.resolvePanelShortcuts();
  const commands = [{ name: 'toggle-squire', shortcut: 'alt+n' }];
  assert.equal(m.changedShortcutConflict(original, defaults, commands).id, 'newChat');
  assert.equal(m.changedShortcutConflict(original, defaults, []), null);
  assert.equal(m.changedShortcutConflict(defaults, { ...defaults, newChat: null }, commands), null);
  assert.equal(m.changedShortcutConflict(defaults, { ...defaults, sourcesPanel: 'Alt+J' }, commands), null);
  assert.equal(m.changedShortcutConflict(defaults, { ...defaults, sourcesPanel: 'Alt+H' }, []).id, 'sourcesPanel');
});

// ---------- M1-M5 升级兼容 ----------
record('M1-resolve-new-defaults', () => {
  const map = m.resolvePanelShortcuts(null);
  assert.equal(map.stopOrCollapse, 'Escape');
  assert.equal(map.newChat, 'Alt+N');
  assert.equal(map.copyLastReply, 'Alt+C');
  assert.equal(map.historyDrawer, 'Alt+H');
  assert.equal(map.quickAsk, 'Alt+Q');
  assert.equal(map.sourcesPanel, null, 'sourcesPanel 未配置 → 不绑定');
});
record('M2-resolve-legacy-missing-key-uses-new-default', () => {
  // 老用户只配过部分动作：缺的键落新默认（含 sourcesPanel → 不绑定）
  const map = m.resolvePanelShortcuts({ newChat: 'Alt+X' });
  assert.equal(map.newChat, 'Alt+X', '显式自定义保留');
  assert.equal(map.sourcesPanel, null, '未配置动作落新默认（不绑定）');
  assert.equal(map.quickAsk, 'Alt+Q');
});
record('M3-resolve-explicit-disable-preserved', () => {
  const map = m.resolvePanelShortcuts({ sourcesPanel: '', quickAsk: '' });
  assert.equal(map.sourcesPanel, null, "'' → 保留禁用");
  assert.equal(map.quickAsk, null, "'' → 保留禁用");
});
record('M4-resolve-explicit-alt-r-preserved', () => {
  // 默认不绑定后，用户仍可重新设置 Alt+R 或其他合法组合
  assert.equal(m.resolvePanelShortcuts({ sourcesPanel: 'Alt+R' }).sourcesPanel, 'Alt+R');
  assert.equal(m.resolvePanelShortcuts({ sourcesPanel: 'alt+r' }).sourcesPanel, 'Alt+R', '已保存键位规范化');
});
record('M5-reset-to-default-state', () => {
  // 「恢复」= 删除该动作的配置项；「全部恢复默认」= 清空配置。两者都应回到新默认状态
  const cfg = { sourcesPanel: 'Alt+R', newChat: 'Ctrl+J' };
  const { sourcesPanel, ...rest } = cfg; // 单行恢复：删键
  void sourcesPanel;
  const mapRow = m.resolvePanelShortcuts(rest);
  assert.equal(mapRow.sourcesPanel, null, '单行恢复 → sourcesPanel 回到默认不绑定');
  assert.equal(mapRow.newChat, 'Ctrl+J', '未恢复的动作不受影响');
  const mapAll = m.resolvePanelShortcuts({}); // 全部恢复默认
  assert.deepEqual(mapAll, m.resolvePanelShortcuts(null), '全部恢复默认 = 新默认状态');
});
record('M6-resolve-legacy-space-combo', () => {
  // P2-01：旧版本保存的 'Ctrl+ ' / 'Alt+ ' 规范化到 Space 口径，与实际按键产出一致
  assert.equal(m.resolvePanelShortcuts({ sourcesPanel: 'Ctrl+ ' }).sourcesPanel, 'Ctrl+Space');
  assert.equal(m.resolvePanelShortcuts({ newChat: 'Alt+ ' }).newChat, 'Alt+Space');
  assert.equal(m.resolvePanelShortcuts({ quickAsk: 'Shift+ ' }).quickAsk, 'Shift+Space');
  assert.equal(
    m.resolvePanelShortcuts({ sourcesPanel: 'Ctrl+ ' }).sourcesPanel,
    m.formatKeyCombo({ key: ' ', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }),
    '旧配置串 = 用户实际按下时 formatKeyCombo 的产出',
  );
});

// ---------- S1 源码文本断言 ----------
record('S1-summon-new-chat-removed-from-source', () => {
  const bg = fs.readFileSync(path.join(srcRoot, 'src/background/index.ts'), 'utf8');
  const ci = fs.readFileSync(path.join(srcRoot, 'src/content/index.tsx'), 'utf8');
  const app = fs.readFileSync(path.join(srcRoot, 'src/content/App.tsx'), 'utf8');
  assert.ok(!bg.includes('summon-new-chat'), 'background 不再含 summon-new-chat');
  assert.ok(!bg.includes('ui.newChat'), 'background 不再发 ui.newChat');
  assert.ok(!ci.includes('ui.newChat'), 'content/index.tsx 不再含 ui.newChat');
  assert.ok(!app.includes('ui.newChat'), 'App.tsx 不再含 ui.newChat');
  assert.ok(!app.includes('onSummonNewChat'), 'App.tsx 不再含 onSummonNewChat');
  // 公共逻辑仍在：toggle-squire 链路、ui.show/ui.toggle、onNewChat、浮窗新对话按钮
  assert.ok(bg.includes("'toggle-squire'"), 'toggle-squire 分支保留');
  assert.ok(bg.includes("'bili-convert'") && bg.includes("'open-tasks'"), '其余两个命令分支保留');
  assert.ok(app.includes("'ui.toggle'") && app.includes("'ui.show'"), '公共消息处理保留');
  assert.ok(app.includes('onNewChat'), 'onNewChat 业务保留');
  assert.ok(app.includes('btn-new-chat'), '浮窗内新建对话按钮保留');
});

// 首次加载和设置热更新均走保护逻辑，不依赖焦点落点。
record('S2-runtime-protection-wiring', () => {
  const app = fs.readFileSync(path.join(srcRoot, 'src/content/App.tsx'), 'utf8');
  assert.equal((app.match(/setShortcuts\(runtimeShortcuts\(/g) ?? []).length, 2);
  assert.ok(!app.includes('setShortcuts(resolvePanelShortcuts('));
});

const failed = results.filter((r) => !r.pass);
console.log(`\n=== shortcut-rules-unit: ${results.length - failed.length}/${results.length} passed ===`);
process.exit(failed.length === 0 ? 0 : 1);
