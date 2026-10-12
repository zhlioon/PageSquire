// 浮窗 bootstrap：Shadow DOM 挂载（样式与页面双向隔离）
import { render } from 'preact';
import { App } from './App';
import { FLOAT_CSS } from './styles';
import { hostPosFromMirror } from './ui-layout';

const HOST_ID = '__pagesquire_host__';

// 模块级消息监听：脚本一执行即可收消息。
// 若放在组件 useEffect 里，动态注入后 SW 立刻 sendMessage 会撞上"监听器未注册"的竞态。
type UiCommand = { type: 'ui.show' | 'ui.toggle' | 'ui.newChat' } | { type: 'ui.openReview'; taskId?: string };
const pendingCommands: UiCommand[] = [];
chrome.runtime.onMessage.addListener((msg) => {
  const m = msg as { type?: string; taskId?: string };
  if (m?.type === 'ui.show' || m?.type === 'ui.toggle' || m?.type === 'ui.newChat') {
    pendingCommands.push({ type: m.type });
  } else if (m?.type === 'ui.openReview') {
    pendingCommands.push({ type: 'ui.openReview', taskId: m.taskId });
  }
});

function mount() {
  // 已存在旧宿主（扩展重载后的孤儿上下文）→ 移除重建，由本上下文接管
  document.getElementById(HOST_ID)?.remove();

  const host = document.createElement('div');
  host.id = HOST_ID;
  // 定位由 App 驱动（悬浮球/面板位置可拖拽记忆）；首帧从标签页镜像同步恢复，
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

  // 滚动隔离：滚轮在浮窗内时，滚动不穿透到页面。
  // 可滚动区未到边界 → 放行内部滚动；到边界或处于非滚动区 → 拦截。
  root.addEventListener(
    'wheel',
    (evt: Event) => {
      const e = evt as WheelEvent;
      const path = e.composedPath();
      for (const node of path) {
        if (node === host) break;
        if (node instanceof Element) {
          const st = getComputedStyle(node);
          if (/(auto|scroll)/.test(st.overflowY) && node.scrollHeight > node.clientHeight) {
            const atTop = node.scrollTop <= 0;
            const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
            if ((e.deltaY < 0 && atTop) || (e.deltaY > 0 && atBottom)) e.preventDefault();
            return;
          }
        }
      }
      e.preventDefault();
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

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount, { once: true });
} else {
  mount();
}
