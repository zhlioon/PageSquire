// 调度员：service worker
// 职责：消息路由、任务入队/重试、通知、角标、快捷键、offscreen 生命周期、管线执行
// 注：Edge 153 在未打包扩展下 offscreen document 不执行脚本（实测，决策日志 #D10），
//     管线以 SW 为主执行器（20s 心跳保活），offscreen 仍按规格创建并经 storage 锁竞争，
//     两方互斥、任一存活即可驱动队列。
import {
  getSettings,
  getTasks,
  getTaskRecord,
  updateTask,
  onStorageChanged,
  sweepOrphans,
  KEYS,
} from '../shared/storage';
import { probeRest, putNote, restConnFromSettings } from '../lib/localRest';
import { registerChatPort } from './chat';
import {
  enqueueTask,
  kickPipeline,
  recoverStaleTasks,
  setPipelineOwner,
  uniquePath,
  writeReviewedNote,
  cancelReviewedTask,
} from '../lib/pipeline';
import { runTagging, composeNote } from '../lib/tagging';
import { llmOnce } from '../lib/pipeline';
import { testLlm } from '../lib/llm';
import { pruneExpiredSessions } from '../lib/sessions';
import { withKeepalive } from '../lib/keepalive';
import { localDateTime, sanitizeFileName } from '../shared/util';
import { isBiliWatchUrl } from '../lib/bili-url';

setPipelineOwner('sw');

chrome.runtime.onInstalled.addListener(() => {
  void bootstrap();
  void recoverOrphanTabs(); // 扩展更新/重载后，旧标签页的 content script isolate 已终止（DOM 僵尸、点击无反应）
  void chrome.alarms.create('ps-cleanup', { periodInMinutes: 360 });
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrap();
});

// 定期清理过期会话（30 天，可在设置页调整）
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'ps-cleanup') void cleanupSessions().catch(() => undefined);
});

async function cleanupSessions(): Promise<void> {
  const s = await getSettings();
  await pruneExpiredSessions(s.sessionRetentionDays);
}

/** 启动引导：旧格式迁移 + 孤儿调和 → 清理过期会话 → 复位崩溃遗留任务 → 本地续跑 + 重建 offscreen → 刷新角标 + 补配 popup */
async function bootstrap(): Promise<void> {
  await sweepOrphans().catch(() => undefined);
  await cleanupSessions().catch(() => undefined);
  await recoverStaleTasks();
  kickPipeline();
  await ensureOffscreen();
  await refreshBadge();
  await sweepActionPopups();
}

/** 扩展更新/重载后旧标签页恢复：content script 的 JS isolate 被浏览器终止，
 *  但其注入的浮窗 DOM 仍是僵尸（点击无反应）。对有 host 权限的域（B 站/本地测试页）
 *  重新注入 content.js——mount() 会移除僵尸宿主重建活浮窗（状态从 storage 恢复）。
 *  无权限的域（靠 activeTab 动态注入的页面）由用户点图标时经 summonFloating 重新注入。 */
async function recoverOrphanTabs(): Promise<void> {
  try {
    const tabs = await chrome.tabs.query({ url: ['*://*.bilibili.com/*', 'http://127.0.0.1/*'] });
    await Promise.all(
      tabs.map(async (t) => {
        if (!t.id) return;
        try {
          await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] });
        } catch { /* 页面不支持注入或已导航离开 */ }
      }),
    );
  } catch { /* ignore */ }
}

/** 系统通知 */
export async function notify(title: string, message: string, id?: string): Promise<void> {
  const options = {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message,
    priority: 2,
  } as const;
  if (id) await chrome.notifications.create(id, options);
  else await chrome.notifications.create(options);
}

/** 点通知直达任务台（预览确认/失败详情等） */
chrome.notifications.onClicked.addListener((notifId) => {
  if (notifId.startsWith('ps-task-')) {
    void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') });
  }
});

/** 快捷键呼出/收起浮窗 */
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-squire') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  const r = await summonFloating(tab.id, 'ui.toggle');
  if (!r.ok) await notify('书童', r.message ?? '当前页面不支持浮窗');
});

/** 点击工具栏图标：普通页面直接呼出/收起浮窗（B 站视频页为 popup 控制台，见动态 setPopup） */
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  const r = await summonFloating(tab.id, 'ui.toggle');
  if (!r.ok) await notify('书童', r.message ?? '当前页面不支持浮窗');
});

/**
 * 唤起浮窗：先尝试直接发消息；失败则动态注入 content script（扩展安装前已打开的
 * 标签页没有 content script，注入由 activeTab 授权，仅用户点击/快捷键场景可达）。
 * 注入后重试消息（content script 模块级监听器已保证立即可达，重试为兜底）。
 */
async function summonFloating(
  tabId: number,
  command: 'ui.show' | 'ui.toggle',
): Promise<{ ok: boolean; message?: string }> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: command });
    return { ok: true };
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    } catch {
      return {
        ok: false,
        message: '当前页面不支持浮窗（浏览器内部页面、扩展商店或本地文件）',
      };
    }
    for (let i = 0; i < 3; i++) {
      try {
        await chrome.tabs.sendMessage(tabId, { type: command });
        return { ok: true };
      } catch {
        await new Promise((r) => setTimeout(r, 350));
      }
    }
    return { ok: false, message: '浮窗唤起失败，请刷新页面后重试' };
  }
}

/** B 站观看页 → 点击图标弹出任务控制台；其余页面 → 点击图标直接呼出浮窗
 *  （判定与浮窗入口共享 src/lib/bili-url.ts，覆盖 /video、番剧、festival、稍后再看等列表播放页） */
function isBiliVideoUrl(url: string): boolean {
  return isBiliWatchUrl(url);
}

async function refreshActionPopup(tabId: number, url?: string): Promise<void> {
  try {
    const popup = url && isBiliVideoUrl(url) ? 'popup.html' : '';
    await chrome.action.setPopup({ popup, tabId });
  } catch { /* tab 可能已关闭 */ }
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.tabs
    .get(tabId)
    .then((t) => refreshActionPopup(tabId, t.url))
    .catch(() => undefined);
});

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id) void refreshActionPopup(tab.id, tab.url);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' || changeInfo.url) {
    void refreshActionPopup(tabId, tab.url);
  }
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  void (async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, windowId });
      if (tab?.id) await refreshActionPopup(tab.id, tab.url);
    } catch { /* ignore */ }
  })();
});

/** 启动全量补配：扩展安装/重载时已存在的标签页收不到 onActivated/onCreated */
async function sweepActionPopups(): Promise<void> {
  const tabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
  for (const t of tabs) {
    if (t.id) await refreshActionPopup(t.id, t.url);
  }
}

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
/** 图标角标状态化：失败(红!) > 进行中(蓝数字) > 待确认(绿数字) > 新完成(绿✓，以最近查看任务台时间为界) */
async function refreshBadge(): Promise<void> {
  const tasks = await getTasks();
  const all = Object.values(tasks);
  const running = all.filter((t) =>
    ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'].includes(t.status),
  );
  const failed = all.filter((t) => t.status === 'failed');
  const review = all.filter((t) => t.status === 'review');
  const ackAt = ((await chrome.storage.local.get(KEYS.taskAckAt))[KEYS.taskAckAt] as number) ?? 0;
  const newDone = all.filter((t) => t.status === 'done' && t.updatedAt > ackAt);
  let text = '';
  let color = '#4f46e5';
  if (failed.length > 0) {
    text = '!';
    color = '#ef4444';
  } else if (running.length > 0) {
    text = String(running.length);
    color = '#4f46e5';
  } else if (review.length > 0) {
    text = String(review.length);
    color = '#10b981';
  } else if (newDone.length > 0) {
    text = '✓';
    color = '#10b981';
  }
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
}

onStorageChanged((key) => {
  // 任务索引（入队/删除）或任意任务记录键（状态推进，R5 记录级写）都刷新角标并续跑管线
  if (key === KEYS.tasks || key.startsWith('ps.t.')) {
    void refreshBadge();
    kickPipeline(); // SW 自踢：offscreen storage 监听在本环境不可用（决策日志 #D10）
  }
});

// ---- 消息路由 ----
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'sw.wake': {
        sendResponse({ ok: true });
        return;
      }
      case 'ui.summon': {
        // popup「页面问答」等入口：唤起指定（或当前活动）标签页的浮窗
        const { tabId } = msg as { tabId?: number };
        let target = tabId;
        if (!target) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          target = tab?.id;
        }
        if (!target) {
          sendResponse({ ok: false, message: '未找到活动标签页' });
          return;
        }
        sendResponse(await summonFloating(target, 'ui.show'));
        return;
      }
      case 'open.options': {
        await chrome.runtime.openOptionsPage().catch(() => undefined);
        sendResponse({ ok: true });
        return;
      }
      case 'open.page': {
        // 白名单：仅允许打开扩展自身页面（浮窗里的 任务队列/设置 等入口）
        const { url } = msg as { url?: string };
        const safe = url === 'popup.html' || url === 'options.html' ? url : 'popup.html';
        await chrome.tabs.create({ url: chrome.runtime.getURL(safe) }).catch(() => undefined);
        sendResponse({ ok: true });
        return;
      }
      case 'llm.test': {
        // 支持测试"当前表单值"（未保存）：settings 由设置页直接传入
        const { settings } = msg as { settings?: Partial<import('../shared/types').Settings> };
        const s = settings ? { ...(await getSettings()), ...settings } : await getSettings();
        sendResponse(await testLlm(s));
        return;
      }
      case 'ps.notify': {
        const { title, message, notifId } = msg as { title: string; message: string; notifId?: string };
        await notify(title, message, notifId);
        sendResponse({ ok: true });
        return;
      }
      case 'task.enqueue': {
        const { bvid, aid, epId, seasonId, page, title, pageUrl } = msg as {
          bvid?: string;
          aid?: number;
          epId?: number;
          seasonId?: number;
          page: number;
          title: string;
          pageUrl?: string;
        };
        try {
          const task = await enqueueTask({
            bvid,
            aid,
            epId,
            seasonId,
            page: page || 1,
            title: title || bvid || '',
            pageUrl,
          });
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
      case 'task.confirm': {
        // 预览确认：携带（可选）编辑后的正文/标签/双链，从 review 继续写入
        const { taskId, body, tags, links } = msg as {
          taskId: string;
          body?: string;
          tags?: string[];
          links?: string[];
        };
        try {
          await withKeepalive(() => writeReviewedNote(taskId, { body, tags, links }));
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'task.cancel': {
        const { taskId } = msg as { taskId: string };
        const ok = await cancelReviewedTask(taskId);
        sendResponse({ ok });
        return;
      }
      case 'task.ackDone': {
        // 用户已打开任务台：记录时间，"新完成 ✓"角标以此为界清除
        await chrome.storage.local.set({ [KEYS.taskAckAt]: Date.now() });
        await refreshBadge();
        sendResponse({ ok: true });
        return;
      }
      case 'chat.saveNote': {
        // 浮窗"存入 Obsidian"：该条 AI 回复 + 来源页面 frontmatter，经打标后写入
        // 打标 = 递归列目录 + LLM，耗时可能远超 SW idle 期，必须带 keepalive
        const { title, url, content } = msg as { title: string; url: string; content: string };
        await withKeepalive(async () => {
          try {
            const settings = await getSettings();
            const conn = restConnFromSettings(settings);
            const probe = await probeRest(conn);
            if (!probe.ok) {
              await notify(
                '书童：无法写入 Obsidian',
                'Local REST API 未连接。请在 Obsidian 中启用 Local REST API 插件后重试（设置页有安装指引）。',
              );
              sendResponse({ ok: false, message: probe.message });
              return;
            }
            let tags: string[] = [];
            let links: string[] = [];
            let tagWarn: string | null = null;
            try {
              const r = await runTagging(settings, conn, title, content, (p) =>
                llmOnce(settings, p, 5 * 60_000),
              );
              tags = r.tags;
              links = r.links;
              if (r.skipped) tagWarn = r.skipReason ?? '打标被跳过';
            } catch (e) {
              tagWarn = e instanceof Error ? e.message : String(e); // 打标失败降级存原文
            }
            const dir = (settings.noteDir.trim().replace(/^\/+/, '') || '11_Generate/').replace(/\\/g, '/');
            const dirNorm = dir.endsWith('/') ? dir : dir + '/';
            const notePath = await uniquePath(conn, `${dirNorm}${sanitizeFileName(title)}.md`);
            const md = composeNote({
              title,
              url,
              date: localDateTime(),
              body: content,
              tags,
              links,
              sourceType: 'web',
            });
            await putNote(conn, notePath, md);
            // 先回包再通知：通知失败不得把"已写入"误报为失败
            sendResponse({ ok: true, path: notePath, tagWarn });
            void notify(
              '书童：已存入 Obsidian',
              `《${title.slice(0, 40)}》已保存到 ${notePath}${tagWarn ? '（打标失败已跳过）' : ''}`,
            ).catch(() => undefined);
          } catch (e) {
            sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
          }
        });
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
          // 永不覆盖库内既有文件：重名自动加时间后缀（Local REST 的 PUT 对已存在文件返回 500）
          const finalPath = await uniquePath(restConnFromSettings(s), path);
          await putNote(restConnFromSettings(s), finalPath, content);
          sendResponse({ ok: true, path: finalPath });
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
  const t = await getTaskRecord(taskId);
  if (!t) return false;
  await updateTask(taskId, {
    status: 'queued',
    attempts: (t.attempts ?? 1) + 1,
    error: undefined,
  });
  return true;
}

registerChatPort();
