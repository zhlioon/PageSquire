// popup 入口
import { render } from 'preact';
import { App } from './App';

// 点击扩展图标弹出任务控制台时，收起当前页展开的浮窗（避免双层界面叠放）
void chrome.tabs
  .query({ active: true, currentWindow: true })
  .then(([tab]) => {
    if (tab?.id) return chrome.tabs.sendMessage(tab.id, { type: 'ui.collapse' });
  })
  .catch(() => undefined);

render(<App />, document.getElementById('app')!);
