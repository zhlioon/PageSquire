// 调度员：service worker
// 职责：消息路由、任务入队/重试、通知、角标、快捷键、offscreen 生命周期、管线执行
// 注：Edge 153 在未打包扩展下 offscreen document 不执行脚本（实测，决策日志 #D10），
//     管线以 SW 为主执行器（20s 心跳保活），offscreen 仍按规格创建并经 storage 锁竞争，
//     两方互斥、任一存活即可驱动队列。
import { getSettings, getTasks, updateTask, onStorageChanged, KEYS } from '../shared/storage';
import { probeRest, putNote, restConnFromSettings } from '../lib/localRest';
import { registerChatPort } from './chat';
import { enqueueTask, kickPipeline, recoverStaleTasks, setPipelineOwner } from '../lib/pipeline';
import type { Task } from '../shared/types';

setPipelineOwner('sw');

chrome.runtime.onInstalled.addListener(() => {
  void bootstrap();
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrap();
});

/** 启动引导：复位崩溃遗留任务 → 本地续跑 + 重建 offscreen（备用执行器）→ 刷新角标 */
async function bootstrap(): Promise<void> {
  await recoverStaleTasks();
  kickPipeline();
  await ensureOffscreen();
  await refreshBadge();
}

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

// ---- offscreen 生命周期 ----
let creatingOffscreen: Promise<void> | null = null;

async function ensureOffscreen(): Promise<void> {
  const has = await chrome.offscreen.hasDocument();
  if (has) return;
  if (creatingOffscreen) return creatingOffscreen;
  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['DOM_SCRAPING' as chrome.offscreen.Reason],
      justification: 'B站字幕转笔记长任务：在视频页面关闭后继续执行字幕转写、打标与写入 Obsidian',
    })
    .catch((e) => {
      // 已存在等竞态可忽略；其他错误必须可见（任务会因此停在 queued）
      const msg = e instanceof Error ? e.message : String(e);
      if (!/single offscreen document|already exists/i.test(msg)) {
        console.error('[pagesquire] create offscreen failed:', msg);
      }
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  return creatingOffscreen;
}

async function kickOffscreen(): Promise<void> {
  // SW 自己就能执行管线（主执行器）；offscreen 为备用执行器，一并唤醒
  kickPipeline();
  await ensureOffscreen();
  try {
    await chrome.runtime.sendMessage({ type: 'offscreen.kick' });
  } catch {
    // offscreen 尚未就绪；其 storage 监听会自行驱动
  }
}

// ---- 角标 ----
async function refreshBadge(): Promise<void> {
  const tasks = await getTasks();
  const active = Object.values(tasks).filter((t) => t.status !== 'done' && t.status !== 'failed');
  await chrome.action.setBadgeText({ text: active.length > 0 ? String(active.length) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#4f46e5' });
}

onStorageChanged((key) => {
  if (key === KEYS.tasks) void refreshBadge();
});

// ---- 消息路由 ----
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'sw.wake': {
        sendResponse({ ok: true });
        return;
      }
      case 'ps.notify': {
        const { title, message } = msg as { title: string; message: string };
        await notify(title, message);
        sendResponse({ ok: true });
        return;
      }
      case 'task.enqueue': {
        const { bvid, page, title } = msg as { bvid: string; page: number; title: string };
        try {
          const task = await enqueueTask({ bvid, page: page || 1, title: title || bvid });
          sendResponse({ ok: true, taskId: task.id }); // 立即响应（≤1s），后续异步推进
          void (async () => {
            await refreshBadge();
            await kickOffscreen();
          })();
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'task.retry': {
        const { taskId } = msg as { taskId: string };
        const ok = await retryTask(taskId);
        sendResponse({ ok });
        if (ok) {
          void (async () => {
            await refreshBadge();
            await kickOffscreen();
          })();
        }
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

/** 重试：保留已抓字幕/已转写正文，仅重跑失败步骤 */
async function retryTask(taskId: string): Promise<boolean> {
  const tasks = await getTasks();
  const t = tasks[taskId] as Task | undefined;
  if (!t) return false;
  await updateTask(taskId, {
    status: 'queued',
    attempts: (t.attempts ?? 1) + 1,
    error: undefined,
  });
  return true;
}

registerChatPort();
