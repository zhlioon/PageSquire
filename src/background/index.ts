// 调度员：service worker
// 职责：消息路由（浮窗↔REST/LLM 短操作）、对话流式端口、通知、角标、快捷键、offscreen 生命周期
import { getSettings } from '../shared/storage';
import { probeRest, putNote, restConnFromSettings } from '../lib/localRest';
import { registerChatPort } from './chat';

chrome.runtime.onInstalled.addListener(() => {
  console.log('[pagesquire] installed');
});

/** 系统通知 */
export async function notify(title: string, message: string): Promise<void> {
  await chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message,
    priority: 2,
  });
}

/** 快捷键呼出/收起浮窗 */
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-squire') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'ui.toggle' });
  } catch {
    // 当前页无 content script（浏览器内部页等）
  }
});

registerChatPort();

/** 统一消息路由：返回值直接作为 sendResponse 结果 */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'sw.wake': {
        sendResponse({ ok: true });
        return;
      }
      case 'rest.probe': {
        const s = await getSettings();
        const r = await probeRest(restConnFromSettings(s));
        sendResponse({ ok: r.ok, message: r.ok ? null : r.message });
        return;
      }
      case 'rest.putNote': {
        const { path, content } = msg as { path: string; content: string };
        const s = await getSettings();
        // 提前探测，给引导性错误
        const probe = await probeRest(restConnFromSettings(s));
        if (!probe.ok) {
          await notify('书童：无法写入 Obsidian', 'Local REST API 未连接。请启动 Obsidian 并启用 Local REST API 插件后重试。');
          sendResponse({ ok: false, message: probe.message });
          return;
        }
        try {
          await putNote(restConnFromSettings(s), path, content);
          sendResponse({ ok: true, path });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      default:
        sendResponse({ ok: false, message: `未知消息类型: ${msg?.type}` });
    }
  })();
  return true; // 异步 sendResponse
});
