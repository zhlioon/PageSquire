// 白盒单测：默认快捷键方案（功能一）——不开浏览器、不联网。
// 命令（在仓库任意根目录或任意 git worktree）：node qa/harness/shortcut-rules-unit-test.mjs
// 写法沿 quick-ask-unit.mjs：esbuild 内存打包真实 TS 模块后断言；manifest 与源码用文件只读断言。
// 覆盖：
//   D1 新默认值表逐项（sourcesPanel 默认不绑定）
//   D2 manifest.json 命令清单与默认键（三个命令；仅 toggle-squire 带 Alt+Shift+Q；
//      无 summon-new-chat；权限/host_permissions 与基线一致，不含新增项）
//   N1-N5 normalizeCombo：大小写、修饰键顺序、别名去重、无损（Escape 原样）与幂等、
//      主键为「+」的组合保真（Ctrl++ / Ctrl + + → Ctrl++）
//   V1 浏览器保留键拦截（Ctrl+N/T/W 系 + Ctrl+Tab / Ctrl+Shift+Tab，Chromium 保留命令）
//   V2 Windows 系统键拦截（Alt+Tab、Alt+F4、Alt+Escape、Ctrl+Escape、
//      Ctrl+Shift+Escape、Ctrl+Alt+Delete，系统先消费页面收不到）
//   V3 文本编辑按键拦截（Ctrl+A/C/X/V/Z/Y/Shift+Z，绑走会劫持浮窗输入）
//   V4 合法组合放行 + 不过度拦截（Ctrl+1/D/F/P/S/G 等可保存；Alt+Shift+T 只提醒不拦）
//   R1-R3 风险提醒分流：每个风险键（含 Alt+Shift+T、Ctrl+Space）可保存且有提醒文案；
//      保留/系统键不重复出风险提示
//   C1-C4 冲突判定：浮窗内互斥、与快捷提问互斥（跨生效范围仍拦）、与浏览器级实际绑定
//      互斥（含修饰键顺序差异）、禁用项不参与冲突
//   M1-M5 升级兼容（resolvePanelShortcuts）：旧配置缺键→新默认、''→保留禁用、
//      显式自定义值保留（含大小写差异归一）、sourcesPanel 未配置→不绑定、恢复默认→新默认状态
//   S1 源码文本断言：summon-new-chat / ui.newChat / onSummonNewChat 全链路移除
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
  validateCombo, browserReservedReason, windowsReservedReason, textEditBlockReason,
  comboRiskHint, panelConflict, browserCommandConflict,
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
  assert.deepEqual(names, ['bili-convert', 'open-tasks', 'toggle-squire'], '浏览器级命令只剩三个');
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
  assert.equal(manifest.version, '0.6.0', '版本号不动');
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
  for (const c of ['Escape', 'Alt+N', 'Ctrl+Shift+T', 'Meta+P', 'F12', 'Ctrl++', '+']) {
    assert.equal(m.normalizeCombo(m.normalizeCombo(c)), m.normalizeCombo(c), `幂等：${JSON.stringify(c)}`);
  }
});
record('N5-normalize-plus-main-key-preserved', () => {
  // formatKeyCombo 对 Ctrl+加号键产出 Ctrl++，规范化必须保真（回归：曾退化成 Ctrl 导致键位失配）
  assert.equal(m.normalizeCombo('Ctrl++'), 'Ctrl++');
  assert.equal(m.normalizeCombo('Ctrl + +'), 'Ctrl++', '带空格写法同归一');
  assert.equal(m.normalizeCombo('Alt++'), 'Alt++');
  assert.equal(m.normalizeCombo('+'), '+', '裸 + 键保真');
  assert.equal(m.resolvePanelShortcuts({ stopOrCollapse: 'Ctrl++' }).stopOrCollapse, 'Ctrl++', '已保存键位不因规范化失配');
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
  for (const c of ['Ctrl+A', 'Ctrl+C', 'Ctrl+X', 'Ctrl+V', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z']) {
    assert.ok(m.validateCombo(c), `拦截文本编辑键 ${c}`);
    const reason = m.textEditBlockReason(c);
    assert.ok(reason && /文本编辑按键/.test(reason), `textEditBlockReason 文案 ${c}`);
  }
});

// ---------- V4 合法组合放行 + 不过度拦截 ----------
record('V4-legal-combos-pass', () => {
  assert.equal(m.validateCombo('Alt+Shift+Q'), null);
  assert.equal(m.validateCombo('Alt+R'), null);
  assert.equal(m.validateCombo('Ctrl+Alt+PageDown'), null);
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

// ---------- R1-R3 风险提醒分流 ----------
const RISK_KEYS = [
  'Alt+Shift+S',
  'Alt+Shift+N',
  'Alt+Shift+T', // Chrome/Edge 工具栏聚焦（页面可接管，不拦、只提醒）
  'Ctrl+Space', // Windows 输入法切换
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
  assert.ok(/输入法/.test(m.comboRiskHint('Ctrl+Space')), 'Ctrl+Space 文案指向输入法切换');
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

const failed = results.filter((r) => !r.pass);
console.log(`\n=== shortcut-rules-unit: ${results.length - failed.length}/${results.length} passed ===`);
process.exit(failed.length === 0 ? 0 : 1);
