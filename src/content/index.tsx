// 浮窗 bootstrap：Shadow DOM 挂载（样式与页面双向隔离）
import { render } from 'preact';
import { App } from './App';
import { INSTANCE_ID } from './instance';
import { FLOAT_CSS } from './styles';
import { hostPosFromMirror } from './ui-layout';
import { decideWheel } from './wheel-guard';
import { registerVisualRuntime } from './visual-runtime';

const HOST_ID = '__pagesquire_host__';

// 模块级消息队列：动态注入后 SW 立刻 sendMessage 会撞上"监听器未注册"的竞态，
// 引导期先入队、挂载后消化（只由唯一活实例注册与消费，见下方防重入）
type UiCommand = { type: 'ui.show' | 'ui.toggle' | 'visual.annotate' } | { type: 'task.locate' | 'ui.openReview'; taskId?: string };
const pendingCommands: UiCommand[] = [];

// 一个文档只能有一个活的界面实例（退回修复 3）：content.js 是 IIFE，重复注入（如浏览器
// 启动时 recoverOrphanTabs 对界面脚本仍活着的标签页再注入）会在同一隔离世界里再执行一遍
// 本模块——检查隔离世界的全局标记，已有活实例时直接退出：不挂载、不注册任何监听（消息、
// 快捷键、划选等全部只属于已有实例）。标记存本上下文的实例 id，供「无第二实例」判据。
// 扩展重载/更新后旧脚本的隔离世界整体失效，新世界没有该标记 → 照常挂载（现有恢复流程不变）。
const ACTIVE_INSTANCE_KEY = '__pagesquireContentActive__';
const existingInstance = (globalThis as Record<string, unknown>)[ACTIVE_INSTANCE_KEY];

function mount() {
  // 已存在旧宿主（扩展重载后的孤儿上下文）→ 移除重建，由本上下文接管
  document.getElementById(HOST_ID)?.remove();

  const host = document.createElement('div');
  host.id = HOST_ID;
  // 定位由 App 驱动（launcher/面板位置可拖拽记忆）；首帧从标签页镜像同步恢复，
  // 面板展开态刷新时直接落在上次位置，不经"右下角占位→跳转"
  const initPos = hostPosFromMirror();
  host.style.setProperty('position', 'fixed', 'important');
  host.style.setProperty('left', `${Math.round(initPos.x)}px`, 'important');
  host.style.setProperty('top', `${Math.round(initPos.y)}px`, 'important');
  host.style.setProperty('z-index', '2147483647', 'important');
  (document.documentElement || document.body).appendChild(host);

  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = FLOAT_CSS;
  root.appendChild(style);

  const container = document.createElement('div');
  root.appendChild(container);

  const setHostPos = (x: number, y: number) => {
    host.style.setProperty('left', `${Math.round(x)}px`, 'important');
    host.style.setProperty('top', `${Math.round(y)}px`, 'important');
  };
  const drainPending = () => pendingCommands.splice(0);

  // 滚动跟着鼠标走，且书童面板内滚动不穿透到宿主页（不修改宿主页 html/body 样式）。
  // 三态判定收在 wheel-guard.ts 的 decideWheel（纯函数，可单测），本监听器只整理路径并执行：
  // - 鼠标在宿主页上：事件不进 ShadowRoot，宿主页原生正常滚动（焦点在输入框内也不受影响）；
  // - 鼠标在收起态悬浮球上：路径不经过 .panel → 'pass' 直接放行，避免在网页上留下滚轮死区；
  // - 鼠标在展开面板上：
  //   1) Ctrl+滚轮（页面缩放 / 触控板捏合）与零位移 → 'pass' 放行；
  //   2) 沿路径在 .panel 内（到 .panel 为止）存在当前方向上可滚动且未到边界的元素 → 'scroll'
  //      放行原生滚动（stopPropagation 避免触发宿主页自定义 wheel 监听）；
  //   3) 否则（停在顶栏/工具栏/面板空白处，或聊天区/输入框已滚到顶/底）→ 'block' preventDefault 拦截。
  root.addEventListener(
    'wheel',
    (evt: Event) => {
      const e = evt as WheelEvent;
      // 整理路径：遇 ShadowRoot(root)/宿主(host)即停止，仅保留 Element 节点，顺序不变
      const path: Element[] = [];
      for (const node of e.composedPath()) {
        if (node === root || node === host) break;
        if (node instanceof Element) path.push(node);
      }
      const action = decideWheel({ path, deltaX: e.deltaX, deltaY: e.deltaY, ctrlKey: e.ctrlKey });
      if (action === 'pass') return;
      e.stopPropagation();
      if (action === 'block') e.preventDefault();
    },
    { passive: false },
  );

  // 键盘隔离（1g G1）：浮窗内按键不冒泡到页面。按键经 Shadow DOM 重定向后事件目标成了
  // 宿主 div，页面脚本会把字母/组合键当作「非输入框按键」触发页面快捷键（GitHub 的
  // s/t 跳搜索、Ctrl+A 选中网页正文等）。在宿主边界（ShadowRoot 冒泡阶段）拦截：
  // 页面 document 的冒泡监听收不到事件；App 自有的快捷键监听注册在 document 捕获阶段
  // （捕获先于冒泡执行），自有键位不受影响。
  root.addEventListener('keydown', (evt: Event) => {
    const e = evt as KeyboardEvent;
    // Ctrl/Cmd+A 且按键发生在浮窗内可编辑元素上（输入框/文本域/contenteditable）：
    // 显式 preventDefault 并对该元素执行全选——放任默认行为时选区可能落到页面正文上。
    if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
      const path = e.composedPath();
      for (const node of path) {
        if (node === host) break; // 走出浮窗即非本层职责
        if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
          e.preventDefault();
          node.select(); // input/textarea：控件内全选
          break;
        }
        if (node instanceof HTMLElement && node.isContentEditable) {
          e.preventDefault();
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(node); // contenteditable：全选 Range
            sel.removeAllRanges();
            sel.addRange(range);
          }
          break;
        }
      }
    }
    // 非编辑区（浮窗内普通区域）按键只隔离不拦截：preventDefault 仅编辑态
    e.stopPropagation();
  });
  root.addEventListener('keyup', (evt: Event) => (evt as KeyboardEvent).stopPropagation());
  root.addEventListener('keypress', (evt: Event) => (evt as KeyboardEvent).stopPropagation());

  render(<App setHostPos={setHostPos} drainPending={drainPending} />, container);
}

if (!existingInstance) {
  registerVisualRuntime();
  // 模块级消息监听：脚本一执行即可收消息。
  // 若放在组件 useEffect 里，动态注入后 SW 立刻 sendMessage 会撞上"监听器未注册"的竞态。
  chrome.runtime.onMessage.addListener((msg) => {
    const m = msg as { type?: string; taskId?: string };
    if (m?.type === 'ui.show' || m?.type === 'ui.toggle' || m?.type === 'visual.annotate') {
      pendingCommands.push({ type: m.type });
    } else if (m?.type === 'task.locate' || m?.type === 'ui.openReview') {
      // task.locate=通知点击定位笔记卡片；ui.openReview 为旧消息兼容（App 消费端两者同路）
      pendingCommands.push({ type: m.type, taskId: m.taskId });
    }
  });
  (globalThis as Record<string, unknown>)[ACTIVE_INSTANCE_KEY] = INSTANCE_ID;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
}
