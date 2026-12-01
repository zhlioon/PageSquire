// 浮窗 bootstrap：Shadow DOM 挂载（样式与页面双向隔离）
import { render } from 'preact';
import { App } from './App';
import { FLOAT_CSS } from './styles';
import { hostPosFromMirror, setPageScrollLocked } from './ui-layout';

const HOST_ID = '__pagesquire_host__';

// 模块级消息监听：脚本一执行即可收消息。
// 若放在组件 useEffect 里，动态注入后 SW 立刻 sendMessage 会撞上"监听器未注册"的竞态。
type UiCommand = { type: 'ui.show' | 'ui.toggle' | 'ui.newChat' } | { type: 'task.locate' | 'ui.openReview'; taskId?: string };
const pendingCommands: UiCommand[] = [];
chrome.runtime.onMessage.addListener((msg) => {
  const m = msg as { type?: string; taskId?: string };
  if (m?.type === 'ui.show' || m?.type === 'ui.toggle' || m?.type === 'ui.newChat') {
    pendingCommands.push({ type: m.type });
  } else if (m?.type === 'task.locate' || m?.type === 'ui.openReview') {
    // task.locate=通知点击定位笔记卡片；ui.openReview 为旧消息兼容（App 消费端两者同路）
    pendingCommands.push({ type: m.type, taskId: m.taskId });
  }
});

function mount() {
  // 已存在旧宿主（扩展重载后的孤儿上下文）→ 移除重建，由本上下文接管
  document.getElementById(HOST_ID)?.remove();

  // 孤儿上下文死亡时不会清理它加在 html/body 上的滚动锁内联样式——挂载即先解除，
  // 随后 App 的 visible effect 会按当前状态重新上锁（见 ui-layout.ts setPageScrollLocked）
  setPageScrollLocked(false);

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

  // 宿主页滚动隔离（A3 已验收方案，替换旧的 ShadowRoot wheel 边界拦截）：
  // 展开时 html/body 锁定 + 浮窗外 wheel/touchmove preventDefault（capture、passive:false、
  // Ctrl+滚轮放行），内部滚动区 overscroll-behavior:contain。上锁/解锁由 App 的 visible
  // effect 驱动 setPageScrollLocked；卸载/异常退出兜底恢复见下方 pagehide 监听。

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

// 滚动锁的可靠性兜底：页面卸载（刷新/跳转/关闭）时恢复宿主内联样式与滚动位置。
// A3 验收用例 V2 的"卸载恢复"；App 卸载 effect 亦会调用，这里覆盖"组件来不及卸载"的路径。
window.addEventListener('pagehide', () => setPageScrollLocked(false));
window.addEventListener('beforeunload', () => setPageScrollLocked(false));

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount, { once: true });
} else {
  mount();
}
