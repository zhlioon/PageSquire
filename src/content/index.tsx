// 浮窗 bootstrap：Shadow DOM 挂载（样式与页面双向隔离）
import { render } from 'preact';
import { App } from './App';
import { FLOAT_CSS } from './styles';

const HOST_ID = '__pagesquire_host__';

function mount() {
  // 已存在旧宿主（扩展重载后的孤儿上下文）→ 移除重建，由本上下文接管
  document.getElementById(HOST_ID)?.remove();

  const host = document.createElement('div');
  host.id = HOST_ID;
  // 避免被某些站点的 reset 样式影响定位上下文
  host.style.setProperty('position', 'fixed', 'important');
  host.style.setProperty('right', '20px', 'important');
  host.style.setProperty('bottom', '20px', 'important');
  host.style.setProperty('z-index', '2147483647', 'important');
  (document.documentElement || document.body).appendChild(host);

  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = FLOAT_CSS;
  root.appendChild(style);

  const container = document.createElement('div');
  root.appendChild(container);

  render(
    <App
      onVisibleChange={() => {
        // 可见性由组件渲染决定（面板 or 悬浮球常驻其一），宿主始终显示
      }}
    />,
    container,
  );
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount, { once: true });
} else {
  mount();
}
