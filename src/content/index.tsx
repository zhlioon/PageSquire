// 浮窗 bootstrap：Shadow DOM 挂载（样式与页面双向隔离）
import { render } from 'preact';
import { App } from './App';
import { FLOAT_CSS } from './styles';

const HOST_ID = '__pagesquire_host__';

// 模块级消息监听：脚本一执行即可收消息。
// 若放在组件 useEffect 里，动态注入后 SW 立刻 sendMessage 会撞上"监听器未注册"的竞态。
const pendingCommands: Array<'ui.show' | 'ui.toggle'> = [];
chrome.runtime.onMessage.addListener((msg) => {
  const t = (msg as { type?: string })?.type;
  if (t === 'ui.show' || t === 'ui.toggle') pendingCommands.push(t);
});

function mount() {
  // 已存在旧宿主（扩展重载后的孤儿上下文）→ 移除重建，由本上下文接管
  document.getElementById(HOST_ID)?.remove();

  const host = document.createElement('div');
  host.id = HOST_ID;
  // 定位由 App 驱动（悬浮球位置可拖拽记忆）；初始占位右下角
  host.style.setProperty('position', 'fixed', 'important');
  host.style.setProperty('left', `${Math.max(8, window.innerWidth - 66)}px`, 'important');
  host.style.setProperty('top', `${Math.max(8, window.innerHeight - 66)}px`, 'important');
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

  render(<App setHostPos={setHostPos} drainPending={drainPending} />, container);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount, { once: true });
} else {
  mount();
}
