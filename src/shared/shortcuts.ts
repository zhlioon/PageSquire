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
  { id: 'sourcesPanel', label: '引用页面', desc: '打开引用页面面板（查看实际进入上下文的页面）' },
  { id: 'quickAsk', label: '快捷提问', desc: '网页上选中文字后，在选区附近打开快捷提问小窗（网页聚焦时生效）' },
];

/** 默认键（全 Alt 系：避开浏览器保留键 Ctrl+N/T/W 等） */
export const DEFAULT_PANEL_SHORTCUTS: Record<PanelShortcutAction, string> = {
  stopOrCollapse: 'Escape',
  newChat: 'Alt+N',
  copyLastReply: 'Alt+C',
  historyDrawer: 'Alt+H',
  sourcesPanel: 'Alt+R',
  quickAsk: 'Alt+Q',
};

/** 生效映射：动作 → 组合键；null = 已禁用 */
export type PanelShortcutMap = Record<PanelShortcutAction, string | null>;

/** 解析用户配置：未配置的动作用默认键，空串 = 禁用 */
export function resolvePanelShortcuts(
  cfg?: Partial<Record<PanelShortcutAction, string>> | null,
): PanelShortcutMap {
  const out = {} as PanelShortcutMap;
  for (const { id } of PANEL_SHORTCUT_META) {
    const v = cfg?.[id];
    out[id] = v === undefined ? DEFAULT_PANEL_SHORTCUTS[id] : v || null;
  }
  return out;
}

const MODIFIER_KEY_NAMES = new Set(['Control', 'Alt', 'Shift', 'Meta']);

/** 键盘事件 → 规范组合键串（"Ctrl"、"Alt"、"Shift"、"Meta" 依序 + 主键，主键单字符转大写）。
 *  与 chrome.commands 的快捷键串同风格（Alt+Shift+S），便于跨层冲突比对。
 *  纯修饰键（主键未按下）与死键返回 null。 */
export function formatKeyCombo(e: {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}): string | null {
  const k = e.key;
  if (!k || MODIFIER_KEY_NAMES.has(k) || k === 'Dead') return null;
  const main = k.length === 1 ? k.toUpperCase() : k;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');
  parts.push(main);
  return parts.join('+');
}

/** 无修饰键也可单独使用的键：非打印控制键（Esc/F 功能键/方向键等） */
function allowedPlainKey(main: string): boolean {
  return (
    main === 'Escape' ||
    /^F([1-9]|1[0-2])$/.test(main) ||
    main.startsWith('Arrow') ||
    ['Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Insert'].includes(main)
  );
}

/** 浏览器保留、content script 永远收不到的组合键 */
const BROWSER_RESERVED = new Set([
  'Ctrl+N',
  'Ctrl+T',
  'Ctrl+W',
  'Ctrl+Shift+N',
  'Ctrl+Shift+T',
  'Ctrl+Shift+W',
]);

/** 录制校验：返回错误文案；null = 合法。拦住"永远不生效"或"会破坏输入"的组合。 */
export function validateCombo(combo: string): string | null {
  const parts = combo.split('+');
  const main = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  const printable = main.length === 1; // 单字符 = 可打印键，会与输入框打字冲突
  if (mods.length === 0) {
    if (!allowedPlainKey(main)) {
      return '字符键必须搭配 Ctrl / Alt 修饰键（否则会拦截浮窗内打字）；Esc、F1-F12、方向键等可单独使用';
    }
  } else if (mods.length === 1 && mods[0] === 'Shift' && printable) {
    return '仅 Shift 修饰的字符键会拦截大写输入，请再加 Ctrl 或 Alt';
  }
  if (mods.includes('Meta')) return 'Meta（Win/⌘）组合被系统消费，页面收不到';
  if (BROWSER_RESERVED.has(combo)) {
    return `${combo} 是浏览器保留键（新窗口/新标签页等），页面收不到`;
  }
  return null;
}
