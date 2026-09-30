// popup：任务控制台（M2 版：页面问答入口 + 设置；M3 增加任务队列）
// 注意：无 "tabs" 权限时普通站点的 tab.url 为 undefined，
// 因此不做 URL 预判，直接尝试向 content script 发消息，失败再降级提示。
import { useEffect, useState } from 'preact/hooks';
import './styles.css';

export function App() {
  const [hint, setHint] = useState('');

  useEffect(() => {
    void 0;
  }, []);

  async function summon() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('no tab');
      await chrome.tabs.sendMessage(tab.id, { type: 'ui.show' });
      window.close();
    } catch {
      setHint('当前页面不支持浮窗（浏览器内部页面或扩展页），请到普通网页使用');
    }
  }

  return (
    <div class="wrap">
      <div class="head">
        <img src="/icons/icon48.png" width={20} height={20} alt="" />
        <span class="title">书童 PageSquire</span>
      </div>

      <button class="primary" onClick={summon} data-testid="popup-qa">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        页面问答
      </button>

      <button
        class="ghost"
        onClick={() => chrome.runtime.openOptionsPage()}
        data-testid="popup-settings"
      >
        ⚙ 设置
      </button>

      {hint && <div class="hint">{hint}</div>}
    </div>
  );
}
