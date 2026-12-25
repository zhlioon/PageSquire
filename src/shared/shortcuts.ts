// 浮窗内快捷键：动作清单、默认键与组合键的格式化/校验（content 匹配执行 + options 录制共用）。
// 与浏览器级 manifest commands 分层：浏览器级按键浏览器先消费、页面收不到；
// 浮窗内快捷键仅在浮窗展开且按键发生在浮窗内时拦截（不劫持页面与 B 站播放器按键）。
// 例外：quickAsk（快捷提问）不在浮窗内生效——它在宿主网页有焦点且有选中文字时触发。

export type PanelShortcutAction =
  | 'stopOrCollapse' // 先逐层关闭弹层与详情；回到主对话后，生成中停止回答，否则收起浮窗
  | 'newChat' // 新对话
  | 'copyLastReply' // 复制最后一条 AI 回复
  | 'historyDrawer' // 历史会话抽屉
  | 'sourcesPanel' // 引用页面面板
  | 'quickAsk'; // 快捷提问（宿主网页聚焦且有选中文字时生效，见文件头例外说明）

export interface PanelShortcutMeta {
  id: PanelShortcutAction;
  label: string;
  desc: string;
}

/** 动作清单（展示顺序 = 设置页顺序） */
export const PANEL_SHORTCUT_META: PanelShortcutMeta[] = [
  {
    id: 'stopOrCollapse',
    label: '停止 / 收起',
    desc: '优先关闭弹层或详情；回到主对话后，生成中停止回答，否则收起浮窗',
  },
  { id: 'newChat', label: '新对话', desc: '新建会话并聚焦输入框' },
  { id: 'copyLastReply', label: '复制最后一条回复', desc: '复制最近一条 AI 回复到剪贴板' },
  { id: 'historyDrawer', label: '历史会话', desc: '打开历史会话抽屉' },
  {
    id: 'sourcesPanel',
    label: '引用页面',
    desc: '打开引用页面面板（查看实际进入上下文的页面）；默认不设置快捷键，需要时点击键位自行录入',
  },
  { id: 'quickAsk', label: '快捷提问', desc: '网页上选中文字后，在选区附近打开快捷提问小窗（网页聚焦时生效）' },
];

/** 默认键（全 Alt 系：避开浏览器保留键 Ctrl+N/T/W 等）。'' = 默认不绑定（功能保留，
 *  用户可在设置页自行录入）；低频动作默认不占键，减少对浏览器及其他程序的占用。 */
export const DEFAULT_PANEL_SHORTCUTS: Record<PanelShortcutAction, string> = {
  stopOrCollapse: 'Escape',
  newChat: 'Alt+N',
  copyLastReply: 'Alt+C',
  historyDrawer: 'Alt+H',
  sourcesPanel: '',
  quickAsk: 'Alt+Q',
};

/** 生效映射：动作 → 组合键；null = 已禁用（含默认不绑定） */
export type PanelShortcutMap = Record<PanelShortcutAction, string | null>;

// ---- 组合键规范化 ----
// 设置页比较、运行时匹配、浏览器级绑定比较统一走 normalizeCombo：
// 大小写、修饰键别名与顺序差异（alt+shift+q / Shift+Alt+Q / Alt+Shift+Q）视为同一个键。

const MODIFIER_ALIASES: Record<string, string> = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  shift: 'Shift',
  meta: 'Meta',
  cmd: 'Meta',
  command: 'Meta',
  win: 'Meta',
  super: 'Meta',
};

/** 修饰键规范顺序（与 formatKeyCombo 产出一致） */
const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'] as const;

const MAIN_KEY_ALIASES: Record<string, string> = {
  esc: 'Escape',
  del: 'Delete',
  spacebar: 'Space', // 旧版 KeyboardEvent.key 对空格的命名
};

/** 常见多字符键名的规范拼写（大小写不敏感归一：'tab'→'Tab'、'f5'→'F5'）。
 *  不在表内的未知键名原样保留（无损）。 */
const CANONICAL_MAIN_KEYS: Record<string, string> = (() => {
  const names = [
    'Escape', 'Tab', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Insert',
    'Enter', 'Space', 'PrintScreen', 'ScrollLock', 'Pause', 'CapsLock', 'NumLock', 'ContextMenu',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'MediaPlayPause', 'MediaTrackNext', 'MediaTrackPrevious', 'MediaStop',
    'MediaVolumeUp', 'MediaVolumeDown', 'VolumeUp', 'VolumeDown', 'VolumeMute',
  ];
  const map: Record<string, string> = {};
  for (const n of names) map[n.toLowerCase()] = n;
  for (let i = 1; i <= 12; i++) map[`f${i}`] = `F${i}`;
  return map;
})();

/** 组合键规范化（无损、幂等）：修饰键别名与大小写归一、按规范顺序排列、去重，
 *  主键单字符转大写；Escape 等非修饰键保持原样；空格键统一归一为 Space（旧写法
 *  'Ctrl+ ' 的空白主键段、旧命名 'Ctrl+Spacebar' 同归一）。主键「+」的组合（Ctrl++，
 *  formatKeyCombo 对 Ctrl+加号键的产出；"Ctrl + +" 带空格写法同归一）保真不丢段。
 *  空串/无有效段返回空串。 */
export function normalizeCombo(combo: string): string {
  if (combo.trim() === '') return '';
  // 先按 + 切段再逐段 trim（不能对整串先 trim，否则 'Ctrl+ ' 的空格键会被误判成
  // 「+」键）：末段是空白字符 = 空格键；末段是空串 = 以 + 结尾、主键是「+」键本身。
  const rawSegs = combo.split('+');
  const endsWithPlus = rawSegs.length > 1 && rawSegs[rawSegs.length - 1] === '';
  const segs = rawSegs
    .slice(0, -1)
    .map((p) => p.trim())
    .filter((p) => p !== '');
  const seen = new Set<string>();
  const mods: string[] = [];
  for (const raw of segs) {
    const canon = MODIFIER_ALIASES[raw.toLowerCase()] ?? raw; // 未知前置段原样保留（无损）
    if (!seen.has(canon)) {
      seen.add(canon);
      mods.push(canon);
    }
  }
  const ordered = MODIFIER_ORDER.filter((m) => seen.has(m));
  const extra = mods.filter((m) => !(MODIFIER_ORDER as readonly string[]).includes(m));
  let main: string;
  if (endsWithPlus) {
    main = '+';
  } else if (rawSegs[rawSegs.length - 1].trim() === '') {
    main = 'Space'; // 末段是空白字符：主键是空格键（'Ctrl+ ' / 'Ctrl + '）
  } else {
    // 主键取 rawSegs 末段（segs 已切掉末段，只剩修饰键）
    const mainRaw = rawSegs[rawSegs.length - 1].trim();
    const lower = mainRaw.toLowerCase();
    main = MAIN_KEY_ALIASES[lower] ?? CANONICAL_MAIN_KEYS[lower] ?? (mainRaw.length === 1 ? mainRaw.toUpperCase() : mainRaw);
  }
  return [...ordered, ...extra, main].join('+');
}

/** 解析用户配置：未配置的动作用默认键，空串 = 禁用；已保存键位统一规范化，
 *  保证设置页比较与运行时匹配同口径。 */
export function resolvePanelShortcuts(
  cfg?: Partial<Record<PanelShortcutAction, string>> | null,
): PanelShortcutMap {
  const out = {} as PanelShortcutMap;
  for (const { id } of PANEL_SHORTCUT_META) {
    const v = cfg?.[id];
    out[id] = v === undefined ? normalizeCombo(DEFAULT_PANEL_SHORTCUTS[id]) || null : normalizeCombo(v) || null;
  }
  return out;
}

const MODIFIER_KEY_NAMES = new Set(['Control', 'Alt', 'Shift', 'Meta']);

/** 键盘事件 → 规范组合键串（"Ctrl"、"Alt"、"Shift"、"Meta" 依序 + 主键，主键单字符转大写）。
 *  与 chrome.commands 的快捷键串同风格（Alt+Shift+Q），便于跨层冲突比对。
 *  空格键统一产出 Space（e.key === ' '；旧命名 Spacebar 同归一），与 normalizeCombo 同口径。
 *  纯修饰键（主键未按下）、死键与输入法组合态键名（Process / Unidentified）返回 null。 */
export function formatKeyCombo(e: {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}): string | null {
  const k = e.key;
  if (!k || MODIFIER_KEY_NAMES.has(k) || k === 'Dead' || k === 'Process' || k === 'Unidentified') return null;
  const main = k === ' ' || k === 'Spacebar' ? 'Space' : k.length === 1 ? k.toUpperCase() : k;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');
  parts.push(main);
  return parts.join('+');
}

/** 无修饰键也可单独使用的键：只剩 Esc 与 F 功能键（输入／编辑／焦点导航键已整体禁绑，
 *  见 INPUT_EDIT_KEYS） */
function allowedPlainKey(main: string): boolean {
  return main === 'Escape' || /^F([1-9]|1[0-2])$/.test(main);
}

/** 浏览器保留、content script 永远收不到的组合键（窗口/标签页管理等，浏览器在
 *  Chromium kReservedCommandIds 保留清单内、先于渲染进程消费） */
const BROWSER_RESERVED = new Set([
  'Ctrl+N',
  'Ctrl+T',
  'Ctrl+W',
  'Ctrl+Shift+N',
  'Ctrl+Shift+T',
  'Ctrl+Shift+W',
  'Ctrl+Tab',
  'Ctrl+Shift+Tab',
]);

/** Windows 系统级组合键：由系统先消费，页面（含浮窗脚本）永远收不到 */
const WINDOWS_RESERVED = new Set([
  'Alt+Tab', // 切换应用
  'Alt+F4', // 关闭活动项目 / 退出应用
  'Alt+Escape', // 循环切换窗口
  'Ctrl+Escape', // 打开开始菜单
  'Ctrl+Shift+Escape', // 打开任务管理器
  'Ctrl+Alt+Delete', // 安全屏
]);

/** 文本编辑基础键：浮窗输入框的复制/粘贴/撤销依赖它们，绑给动作会劫持浮窗内编辑 */
const TEXT_EDIT_KEYS = new Set([
  'Ctrl+A', // 全选
  'Ctrl+C', // 复制
  'Ctrl+X', // 剪切
  'Ctrl+V', // 粘贴
  'Ctrl+Shift+V', // 粘贴为纯文本
  'Ctrl+Z', // 撤销
  'Ctrl+Y', // 重做
  'Ctrl+Shift+Z', // 重做（另一形式）
]);

/** 输入／编辑／焦点导航键：换行、删除、光标移动、切换焦点等按键，无论带什么修饰键
 *  都不允许绑定（旧校验曾放行裸键与带修饰组合，绑走后在浮窗输入框里会被动作劫持，
 *  破坏正常编辑）。校验层与运行时兜底共用本清单。 */
const INPUT_EDIT_KEYS = new Set([
  'Enter', 'Tab', 'Backspace', 'Delete', 'Space', 'Insert',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
]);

/** 取规范化组合键的主键段（末段；Ctrl++ 的主键是「+」） */
function comboMainKey(c: string): string {
  return c === '+' || (c.endsWith('+') && c.length > 1)
    ? '+'
    : c.slice(c.lastIndexOf('+') + 1);
}

/** 浏览器保留组合判定（规范化比较）：返回拦截文案；null = 非保留键 */
export function browserReservedReason(combo: string): string | null {
  const c = normalizeCombo(combo);
  if (BROWSER_RESERVED.has(c)) {
    return `${c} 是浏览器保留键（新窗口/新标签页等），页面收不到`;
  }
  return null;
}

/** Windows 系统快捷键判定（规范化比较）：系统先消费、页面收不到；返回拦截文案 */
export function windowsReservedReason(combo: string): string | null {
  const c = normalizeCombo(combo);
  if (WINDOWS_RESERVED.has(c)) {
    return `${c} 是 Windows 系统快捷键，页面收不到`;
  }
  return null;
}

/** 文本编辑按键判定：绑定后会影响浮窗内输入；返回拦截文案 */
export function textEditBlockReason(combo: string): string | null {
  const c = normalizeCombo(combo);
  if (TEXT_EDIT_KEYS.has(c)) {
    return `${c} 是复制／粘贴／撤销等文本编辑按键，绑定后会影响浮窗内输入，请换一个组合键`;
  }
  return null;
}

/** 输入／编辑／焦点导航键判定（规范化比较，不分修饰键）：绑定后会被浮窗动作劫持，
 *  破坏正常输入编辑；返回拦截文案，null = 不在清单。 */
export function inputEditBlockReason(combo: string): string | null {
  const c = normalizeCombo(combo);
  if (!INPUT_EDIT_KEYS.has(comboMainKey(c))) return null;
  // 两个空格系组合额外点明系统级占用（Windows 输入法切换 / 窗口菜单）
  if (c === 'Ctrl+Space') {
    return 'Ctrl+Space 是输入／编辑按键（空格），且常被系统占用（Windows 输入法切换），请换一个组合键';
  }
  if (c === 'Alt+Space') {
    return 'Alt+Space 是输入／编辑按键（空格），且常被系统占用（打开窗口菜单），请换一个组合键';
  }
  return `${c} 是输入／编辑按键（换行、删除、光标移动、切换焦点等），绑定后会影响浮窗内输入，请换一个组合键`;
}

/** 旧配置仍原样展示。加载和热更新时排除编辑及导航键，保护按钮、菜单和网页选区。 */
export function runtimeShortcuts(cfg?: Partial<Record<PanelShortcutAction, string>>): PanelShortcutMap {
  const map = resolvePanelShortcuts(cfg);
  for (const { id } of PANEL_SHORTCUT_META) {
    const key = map[id];
    if (key && (INPUT_EDIT_KEYS.has(comboMainKey(key)) || TEXT_EDIT_KEYS.has(key))) map[id] = null;
  }
  return map;
}

/** 风险提醒表：可能与常见桌面程序或浏览器功能冲突的组合（不拦截，允许保存，
 *  只做就近提示）。扩展无法探测本机其他程序的占用，文案只说「可能与…冲突」。
 *  Ctrl+Space 不在表内：空格键已被输入／编辑键规则整体禁绑（见 INPUT_EDIT_KEYS）。 */
const COMBO_RISKS: ReadonlyArray<{ combo: string; hint: string }> = [
  { combo: 'Alt+Shift+S', hint: '可能与部分版本 Edge 的视觉搜索快捷键冲突' },
  { combo: 'Alt+Shift+N', hint: '可能与 Chrome 拆分视图（分屏）快捷键冲突' },
  { combo: 'Alt+Shift+T', hint: '可能与 Chrome、Edge 的工具栏聚焦快捷键冲突' },
  { combo: 'Alt+R', hint: '可能与 AMD Radeon / NVIDIA 显卡面板的快捷键冲突' },
  { combo: 'Alt+A', hint: '可能与微信截图快捷键冲突' },
  { combo: 'Ctrl+Alt+W', hint: '可能与微信「显示 / 隐藏」快捷键冲突' },
  { combo: 'Ctrl+Alt+A', hint: '可能与 QQ 截图快捷键冲突' },
  { combo: 'Ctrl+Shift+A', hint: '可能与飞书、企业微信的截图快捷键冲突' },
  { combo: 'Alt+Shift+R', hint: '可能与飞书录屏等快捷键冲突' },
];

/** 风险提醒查询（规范化比较）：返回提示文案；null = 无已知风险 */
export function comboRiskHint(combo: string): string | null {
  const c = normalizeCombo(combo);
  return COMBO_RISKS.find((r) => r.combo === c)?.hint ?? null;
}

/** 浮窗内动作间冲突判定（规范化比较；含生效范围不同的快捷提问——同键随焦点落到
 *  不同动作易误触，按冲突拦截）：返回冲突文案；null = 无冲突 */
export function panelConflict(
  combo: string,
  taken: ReadonlyArray<{ id: PanelShortcutAction; label: string; combo: string | null }>,
): string | null {
  const c = normalizeCombo(combo);
  const hit = taken.find((t) => t.combo != null && normalizeCombo(t.combo) === c);
  return hit ? `与「${hit.label}」冲突` : null;
}

/** 与浏览器级命令实际绑定的冲突判定（浏览器先消费该键，浮窗内收不到）：返回冲突文案 */
export function browserCommandConflict(
  combo: string,
  bound: ReadonlyArray<{ shortcut?: string; description?: string; name?: string }>,
): string | null {
  const c = normalizeCombo(combo);
  const hit = bound.find((b) => b.shortcut && normalizeCombo(b.shortcut) === c);
  return hit ? `与浏览器级命令「${hit.description ?? hit.name ?? hit.shortcut}」冲突（浏览器先消费该键，浮窗内收不到）` : null;
}

/** 只检查本次新增或改绑的键。已有冲突不阻止用户修改其他设置或禁用键位。 */
export function changedShortcutConflict(
  before: PanelShortcutMap,
  after: PanelShortcutMap,
  commands: ReadonlyArray<chrome.commands.Command>,
) {
  for (const { id, label } of PANEL_SHORTCUT_META) {
    const key = after[id];
    if (!key || key === before[id]) continue;
    const other = PANEL_SHORTCUT_META.find((m) => m.id !== id && after[m.id] === key);
    const reason = other ? `与「${other.label}」冲突` : browserCommandConflict(key, commands);
    if (reason) return { id, msg: `「${label}」${key} ${reason}` };
  }
  return null;
}

/** 「恢复默认」冲突判定：恢复后的默认键与任一启用中动作的生效键位相同时返回拦截
 *  文案（「恢复」直接改配置、绕过录制校验，须先检查避免两动作同键）；
 *  taken 传入除本动作外的全部动作（含禁用项，禁用项不参与冲突）。 */
export function restoreConflictReason(
  defaultCombo: string,
  taken: ReadonlyArray<{ id: PanelShortcutAction; label: string; combo: string | null }>,
): string | null {
  const c = normalizeCombo(defaultCombo);
  if (c === '') return null;
  const hit = taken.find((t) => t.combo != null && normalizeCombo(t.combo) === c);
  return hit ? `恢复后与「${hit.label}」冲突（${c}），请先更改或禁用该动作的键位` : null;
}

/** 生效键位相同的启用中动作检测（设置页常驻提示用，覆盖旧配置冲突、恢复默认、
 *  「全部恢复默认」等一切来源；map 传 resolvePanelShortcuts 的结果，键位已规范化）：
 *  返回冲突清单，每项为动作及其同键的另一动作（另一动作按展示顺序取首个）。 */
export function findPanelConflicts(
  map: PanelShortcutMap,
): ReadonlyArray<{ id: PanelShortcutAction; other: PanelShortcutAction }> {
  const out: Array<{ id: PanelShortcutAction; other: PanelShortcutAction }> = [];
  for (const a of PANEL_SHORTCUT_META) {
    const ca = map[a.id];
    if (!ca) continue;
    const other = PANEL_SHORTCUT_META.find((b) => b.id !== a.id && map[b.id] != null && map[b.id] === ca);
    if (other) out.push({ id: a.id, other: other.id });
  }
  return out;
}

/** 录制校验：返回错误文案；null = 合法。拦住"永远不生效"或"会破坏输入"的组合
 *  （浏览器保留、Windows 系统键、输入／编辑／焦点导航键、文本编辑基础键）。
 *  内部先规范化组合键，避免因大小写、修饰键顺序差异绕过检测。 */
export function validateCombo(combo: string): string | null {
  const c = normalizeCombo(combo);
  if (c === '') return '请按下一个组合键';
  // 保留键／系统键最先报：主键恰为 Tab／Delete 的组合（Ctrl+Tab、Ctrl+Alt+Delete 等）
  // 页面根本收不到，与浮窗内输入无关，不能让输入／编辑键文案盖掉原因。
  // 顺序：浏览器保留键 → Windows 系统键 → 输入／编辑键 → 裸字符／仅 Shift → 文本编辑基础键
  const reserved = browserReservedReason(c) ?? windowsReservedReason(c);
  if (reserved) return reserved;
  const editMsg = inputEditBlockReason(c);
  if (editMsg) return editMsg;
  const main = comboMainKey(c);
  const mods =
    c === '+' || (c.endsWith('+') && c.length > 1)
      ? c.slice(0, -1).split('+').filter((p) => p !== '')
      : c.split('+').slice(0, -1);
  const printable = main.length === 1; // 单字符 = 可打印键，会与输入框打字冲突
  if (mods.length === 0) {
    if (!allowedPlainKey(main)) {
      return '字符键必须搭配 Ctrl / Alt 修饰键（否则会拦截浮窗内打字）；仅 Esc、F1-F12 可单独使用';
    }
  } else if (mods.length === 1 && mods[0] === 'Shift' && printable) {
    return '仅 Shift 修饰的字符键会拦截大写输入，请再加 Ctrl 或 Alt';
  }
  if (mods.includes('Meta')) return 'Meta（Win/⌘）组合被系统消费，页面收不到';
  return textEditBlockReason(c);
}

/** 设置页「已保存但现在不允许」的就近提示文案（复用校验规则，不另立清单；null = 现仍
 *  允许，无提示）。分类与 validateCombo 同口径：浏览器保留键／Windows 系统键页面根本
 *  收不到，走通用文案；输入／编辑／焦点导航键说明影响浮窗内输入；其余已不允许的组合
 *  （文本编辑基础键等）走通用文案。 */
export function savedComboWarning(combo: string): string | null {
  const c = normalizeCombo(combo);
  if (c === '') return null;
  if (browserReservedReason(c) || windowsReservedReason(c)) {
    return '该键位现在已不允许绑定，请更换或禁用';
  }
  if (inputEditBlockReason(c)) {
    return '该键位会影响浮窗内输入，已不能再新绑定，请更换或禁用';
  }
  return validateCombo(c) ? '该键位现在已不允许绑定，请更换或禁用' : null;
}
