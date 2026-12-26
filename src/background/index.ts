// 调度员：service worker
// 职责：消息路由、任务入队/重试、通知、角标、快捷键、offscreen 生命周期、管线执行
// 注：Edge 153 在未打包扩展下 offscreen document 不执行脚本（实测，决策日志 #D10），
//     管线以 SW 为主执行器（20s 心跳保活），offscreen 仍按规格创建并经 storage 锁竞争，
//     两方互斥、任一存活即可驱动队列。
import {
  ensureTaskCardSeenMigrated,
  getSettings,
  getTasks,
  markTaskCardsSeen,
  migrateSessionMaterials,
  onStorageChanged,
  sweepOrphans,
  KEYS,
} from '../shared/storage';
import { withSessionLock } from '../lib/sessions';
import { handleQueueOp } from '../lib/chat-queue';
import type { SubmitPageProbeResult } from '../lib/chat-queue';
import { probeRest, putNote, restConnFromSettings } from '../lib/localRest';
import { chatRunOf, registerChatPort } from './chat';
import { registerPreloadLifecycle, startVideoPreload } from './video-preload';
import { feedbackCache } from '../lib/feedback-cache';
import {
  composeNote,
  enqueueTask,
  enqueueChatTask,
  ensureTaskNoteCard,
  kickPipeline,
  recoverStaleTasks,
  setPipelineOwner,
  uniquePath,
  saveNoteCard,
  cancelReviewedTask,
  stopRunningTask,
  retryTask,
} from '../lib/pipeline';
import type { ChatMessage, NoteCardData, PageSourceRecord, SessionSubtitleSource } from '../shared/types';
import { normalizeNoteTags } from '../shared/note-tags';
import {
  appendMessage,
  appendUserMessageWithPageSource,
  cleanSessionEmptyPlaceholders,
  deleteSession,
  deleteSessionIfEmpty,
  deleteSessionIfExpired,
  editUserMessageAndRegenerate,
  ensureNoteCardMessageIds,
  markMessageArchived,
  mutateNoteCard,
  pruneExpiredSessions,
  renameSession,
  replaceMessageByMid,
  retryFailedReply,
  setSessionSubtitle,
  setSourcePinned,
  updateNoteCard,
} from '../lib/sessions';
import { testLlm } from '../lib/llm';
import { ensureVision, getVisionState } from '../lib/vision-capability';
import { pruneVisuals, releaseUnused } from './visual-cache';
import { visualMessage } from './visual-bridge';
import { llmOrigin } from '../lib/origin';
import { withKeepalive } from '../lib/keepalive';
import {
  cleanupLegacyProfileBackups,
  getActiveModelProfile,
  getModelProfiles,
  setActiveModelProfile,
  type ModelProfile,
} from '../shared/model-profiles';
// 同步区仅供扩展页面和后台读取，不暴露给内容脚本。
void chrome.storage.sync.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => undefined);
import { isBiliWatchUrl, parseBiliUrl } from '../lib/bili-url';
import { getVideoInfo, fetchSubtitle } from '../lib/bilibili';
import { RUNNING_STAGES, isTaskUnseen } from '../content/task-reminder';
import { cleanBiliTitle, sanitizeFileName, localDateTime, normalizeDir } from '../shared/util';

setPipelineOwner('sw');
registerPreloadLifecycle();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') void releaseUnused(changes).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  void bootstrap();
  void recoverOrphanTabs(); // 扩展更新/重载后，旧标签页的 content script isolate 已终止（DOM 僵尸、点击无反应）
  // 「恢复上一版」已移除（需求 5）：一次性清理遗留备份键（只删 ps.modelProfileBackup.* 前缀）。
  // onInstalled 在扩展更新时必然触发，覆盖全部存量用户；设置页 initializeModelProfiles 另有兜底。
  void cleanupLegacyProfileBackups().catch(() => undefined);
  void chrome.alarms.create('ps-cleanup', { periodInMinutes: 360 });
  void chrome.alarms.create('ps-selfheal', { periodInMinutes: 1 });
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrap();
  void chrome.alarms.create('ps-selfheal', { periodInMinutes: 1 });
});

// 冷启动自愈（验收缺陷 #1/#2 的恢复兜底）：SW 被 idle 回收后由消息/alarm 唤醒时，
// onInstalled/onStartup 都不会触发——此前 writing/tagging 在制任务无人复位（pickNext 只认 queued），
// waiting-rest 轮询器也随 SW 一起死亡。每次 SW 脚本求值都执行一次复位+续跑（幂等，锁新鲜时跳过）。
// 注意 D4 迁移不在这里跑：冷唤醒无「首次以新版运行」语义，若标记被测试/清场移除，
// 唤醒即迁移会把此后播种的任务误收编为已看；迁移只在 bootstrap（onInstalled/onStartup）
// 与面板挂载执行
void recoverStaleTasks()
  .then(() => kickPipeline())
  .catch(() => undefined);

// 每分钟自愈 alarm：即使无任何用户活动，也定期唤醒 SW 复位在制任务、重臂 waiting-rest 轮询。
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'ps-cleanup') void cleanupSessions().catch(() => undefined);
  if (alarm.name === 'ps-selfheal') {
    void feedbackCache(''); // 同步清理超过短期有效期的预加载缓存
    void recoverStaleTasks()
      .then(() => kickPipeline()) // loop 退出时会重臂 waiting-rest 轮询器
      .catch(() => undefined);
  }
});

async function cleanupSessions(): Promise<void> {
  await pruneVisuals().catch(() => {});
  const s = await getSettings();
  await pruneExpiredSessions(s.sessionRetentionDays);
}

/** 启动引导：旧格式迁移 + 孤儿调和 → 材料搬家 → 清理过期会话 → 复位崩溃遗留任务 → 本地续跑 + 重建 offscreen → 刷新角标 + 补配 popup */
async function bootstrap(): Promise<void> {
  await sweepOrphans().catch(() => undefined);
  // D4 一次性升级迁移（幂等）：升级后先于面板挂载落盘「已看」，角标不因旧任务先亮再灭
  await ensureTaskCardSeenMigrated().catch(() => undefined);
  // 路C 材料搬家（幂等，标记后不再遍历）：把旧内联材料与消息上的搜索原始记录搬进独立键。
  // 传会话锁：每个会话「重读 → 组装 → set」都在会话锁里，与 session.op 的并发写串行，
  // 不会用粗筛读到的旧副本覆盖启动期间的写入；失败只吞错、不阻塞启动——读取处处回落
  // 旧位置，下次启动再搬
  await migrateSessionMaterials(withSessionLock).catch(() => undefined);
  await cleanupSessions().catch(() => undefined);
  await recoverStaleTasks();
  kickPipeline();
  await ensureOffscreen();
  await refreshBadge();
  await sweepActionPopups();
}

/** 提交页在岗询问超时（「冻结/休眠的提交页」兜底）。应答方（App.tsx 的
 *  queue.pageProbe 监听）同步 sendResponse（只读 location.href），正常毫秒级；
 *  2s 只覆盖极端调度延迟，不把后台标签页里活着的提交页误判成不在岗 */
const QUEUE_PROBE_TIMEOUT_MS = 2000;

/** R4 gate 的②广播询问上限：应答方同步应答（毫秒级）；冻结标签页的 sendMessage 可能
 *  挂起，整体由该上限兜底（gate 的③循环每轮重做②，预算计入其 5s 上限） */
const QUEUE_BROADCAST_TIMEOUT_MS = 400;

/** 在岗询问：向指定标签页转发 queue.pageProbe，带回其应答。
 *  标签页已关/无界面脚本在听 → sendMessage 立即失败（undefined＝不在岗）；
 *  冻结/休眠无应答 → 超时 undefined，调用方按「不在岗」处理。 */
async function probeSubmitPageOnDuty(
  tabId: number,
  msg: { type: 'queue.pageProbe'; sessionId: string; itemId: string },
): Promise<SubmitPageProbeResult> {
  try {
    return await Promise.race([
      chrome.tabs.sendMessage(tabId, msg).catch(() => undefined) as Promise<SubmitPageProbeResult>,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), QUEUE_PROBE_TIMEOUT_MS)),
    ]);
  } catch {
    return undefined;
  }
}

/** R3 dispatch 接管的「原负责标签页是否还在」询问：对 inflight.tabId 发在岗询问。
 *  语义同 probeSubmitPageOnDuty：不在/无应答/超时 → undefined，按接管处理。 */
async function probeOwnerOnDuty(
  sessionId: string,
  inflight: { tabId?: number; itemId: string },
): Promise<SubmitPageProbeResult> {
  if (inflight.tabId === undefined) return undefined;
  return probeSubmitPageOnDuty(inflight.tabId, { type: 'queue.pageProbe', sessionId, itemId: inflight.itemId });
}

/** R4 gate 的②广播：向所有标签页发在岗询问并收集应答。扩展页/浏览器内部页/僵尸面板
 *  没有界面脚本在听 → sendMessage 立即失败按无应答（undefined）。 */
async function broadcastPageProbe(
  msg: { type: 'queue.pageProbe'; sessionId: string; itemId: string },
): Promise<SubmitPageProbeResult[]> {
  try {
    const tabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    const ask = Promise.all(
      tabs
        .filter((t): t is chrome.tabs.Tab & { id: number } => typeof t.id === 'number')
        .map((t) => chrome.tabs.sendMessage(t.id, msg).catch(() => undefined) as Promise<SubmitPageProbeResult>),
    );
    return await Promise.race([
      ask,
      new Promise<SubmitPageProbeResult[]>((resolve) => setTimeout(() => resolve([]), QUEUE_BROADCAST_TIMEOUT_MS)),
    ]);
  } catch {
    return [];
  }
}

/** R4 gate 的③标签页加载状态：无 tabs 权限拿不到普通网页 url，status 可读；
 *  只要有任一标签页在加载就返回 true（gate 据此重做①②等它就绪）。 */
async function anyTabLoading(): Promise<boolean> {
  try {
    const tabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    return tabs.some((t) => t.status === 'loading');
  } catch {
    return false;
  }
}

/** 浏览器启动/扩展重载后旧标签页恢复。两种场景要区分（退回修复 3）：
 *  - 扩展重载/更新：content script 的 JS isolate 已失效，浮窗 DOM 是僵尸 → 必须注入重建；
 *  - 浏览器启动（--restore-last-session）：恢复出来的标签页界面脚本是活的（同一文档、
 *    同一隔离世界）→ 无条件再注入会产生第二个活实例（两个调度者无限循环调模型）。
 *  因此注入前先向标签页发一次在岗询问（复用 queue.pageProbe，短超时）：有活实例应答 →
 *  跳过；无应答（脚本失效/无界面/僵尸）→ 注入重建。content 引导入口另有隔离世界标记
 *  防重入兜底（双保险）。
 *  无权限的域（靠 activeTab 动态注入的页面）由用户点图标时经 summonFloating 重新注入。 */
const RECOVER_PROBE_TIMEOUT_MS = 500;

async function recoverOrphanTabs(): Promise<void> {
  try {
    const tabs = await chrome.tabs.query({ url: ['*://*.bilibili.com/*', 'http://127.0.0.1/*'] });
    await Promise.all(
      tabs.map(async (t) => {
        if (!t.id) return;
        try {
          const alive = await Promise.race([
            chrome.tabs
              .sendMessage(t.id, { type: 'queue.pageProbe', sessionId: '', itemId: '' })
              .then((r) => !!(r as { ok?: boolean } | undefined)?.ok)
              .catch(() => false),
            new Promise<boolean>((r) => setTimeout(() => r(false), RECOVER_PROBE_TIMEOUT_MS)),
          ]);
          if (alive) return; // 活实例在：不注入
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

/** 点通知直达笔记卡片：生成完成→唤起当前页浮窗（页面承载不了时回落任务台深链）；
 *  失败→任务台深链（失败详情/重试仍以任务台为准）。 */
chrome.notifications.onClicked.addListener((notifId) => {
  const m = /^ps-task-(ready|review|fail)-(.+)$/.exec(notifId);
  if (!m) return;
  const [, kind, taskId] = m;
  if (kind === 'ready' || kind === 'review') {
    void openTaskReview(taskId);
  } else {
    void chrome.tabs
      .create({ url: chrome.runtime.getURL(`popup.html?task=${encodeURIComponent(taskId)}`) })
      .catch(() => undefined);
  }
});

/** 通知直达卡片定位：优先唤起活动标签页的浮窗并定位该任务的笔记卡片；
 *  活动页承载不了浮窗（新标签页/浏览器内部页/扩展页等）→ 静默回落任务台深链，绝不"点了没反应"。 */
async function openTaskReview(taskId: string): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id && (await summonFloating(tab.id, 'ui.show')).ok) {
      await chrome.tabs
        .sendMessage(tab.id, { type: 'task.locate', taskId })
        .catch(() => undefined);
      return;
    }
  } catch { /* 回落深链 */ }
  await chrome.tabs
    .create({ url: chrome.runtime.getURL(`popup.html?task=${encodeURIComponent(taskId)}`) })
    .catch(() => undefined);
}

/** 独立后台任务页定位卡片：复用来源标签页，来源已关闭时重新打开后唤起对应会话。 */
async function locateTaskFromConsole(taskId: string): Promise<boolean> {
  const task = await ensureTaskNoteCard(taskId);
  if (!task) return false;
  const source = task.sourceUrl || task.pageUrl ||
    (task.bvid ? `https://www.bilibili.com/video/${task.bvid}` : '');
  if (!/^https?:\/\//i.test(source)) return false;
  const tabs = await chrome.tabs.query({});
  let tab = tabs.find((candidate) => candidate.url?.split('#')[0] === source.split('#')[0]);
  if (!tab) {
    tab = await chrome.tabs.create({ url: source, active: true });
    if (tab.id && tab.status !== 'complete') {
      const tabId = tab.id;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        };
        const listener = (id: number, change: chrome.tabs.OnUpdatedInfo) => {
          if (id === tabId && change.status === 'complete') finish();
        };
        const timer = setTimeout(finish, 10_000);
        chrome.tabs.onUpdated.addListener(listener);
        void chrome.tabs.get(tabId).then((current) => {
          if (current.status === 'complete') finish();
        }).catch(finish);
      });
    }
  }
  if (!tab.id || !(await summonFloating(tab.id, 'ui.show')).ok) return false;
  await chrome.tabs.sendMessage(tab.id, { type: 'task.locate', taskId });
  await chrome.tabs.update(tab.id, { active: true });
  return true;
}

/** 浏览器级快捷键（manifest commands；改键只能去浏览器"扩展快捷键"页，扩展无法代改） */
chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (command === 'toggle-squire' || command === 'region-annotation') {
    if (!tab?.id) return;
    const r = await summonFloating(tab.id, command === 'region-annotation' ? 'visual.annotate' : 'ui.toggle');
    if (!r.ok) await notify('书童', r.message ?? '当前页面不支持浮窗');
    return;
  }
  if (command === 'bili-convert') {
    // 一键转笔记：不依赖浮窗，直接按当前页 URL 入队（与任务台「字幕转笔记」按钮同链路）
    if (!tab?.id || !tab.url) return;
    const ref = parseBiliUrl(tab.url);
    if (!ref) {
      await notify('书童', '当前页面不是 B 站视频观看页，无法转笔记');
      return;
    }
    // D11：标题净化统一走 cleanBiliTitle（入队处还会再终局净化一次）
    const title = cleanBiliTitle(tab.title ?? '');
    // 卡片出生会话：带上当前活跃会话（面板没开着看它出生时，完成提醒可重播回该会话）
    const sid = ((await chrome.storage.local.get(KEYS.activeSessionId))[KEYS.activeSessionId] as
      | string
      | undefined) ?? undefined;
    try {
      await enqueueTask({ ...ref, title: title || ref.bvid || '', pageUrl: tab.url, sessionId: sid });
      await refreshBadge();
      await kickOffscreen();
      // D6：任务系统通知默认关（状态由角标/徽标呈现）；开启时才发入队回执
      const settings = await getSettings();
      if (settings.taskNotifications) {
        await notify('书童', `已开始转写《${title || ref.bvid || '当前视频'}》，期间可以继续做其他事，完成后会在这里提醒`);
      }
    } catch (e) {
      await notify('书童', `入队失败：${e instanceof Error ? e.message : String(e)}`);
    }
    return;
  }
  if (command === 'open-tasks') {
    await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') }).catch(() => undefined);
  }
});

/** 点击工具栏图标：普通页面直接呼出/收起浮窗（B 站视频页为 popup 控制台，见动态 setPopup） */
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  const r = await summonFloating(tab.id, 'ui.toggle', 'action');
  if (!r.ok) await notify('书童', r.message ?? '当前页面不支持浮窗');
});

/**
 * 唤起浮窗：先尝试直接发消息；失败则动态注入 content script（扩展安装前已打开的
 * 标签页没有 content script，注入由 activeTab 授权，仅用户点击/快捷键场景可达）。
 * 注入后重试消息（content script 模块级监听器已保证立即可达，重试为兜底）。
 */
async function summonFloating(
  tabId: number,
  command: 'ui.show' | 'ui.toggle' | 'visual.annotate',
  source?: 'action',
): Promise<{ ok: boolean; message?: string }> {
  const payload = source ? { type: command, source } : { type: command };
  try {
    await chrome.tabs.sendMessage(tabId, payload);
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
        await chrome.tabs.sendMessage(tabId, payload);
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

// 0.4.3 收起规则：标签/窗口切换不再向旧标签页发 ui.collapse（切标签/切窗口/切外部应用不收起，
// 由 content 侧 blur 防抖 + win.focusState 探测统一判定）；此处仅保留 B 站观看页 popup 控制台的补配。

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
/** 图标角标状态化（D6）：没看过的失败「!」> 进行中数字 > 没看过的完成「✓」；看过即消。
 *  「没看过」与运行态判定复用 content/task-reminder.ts 的同一套纯函数（状态点/计数、悬浮球
 *  红点与角标共用）；「看过」= ps.taskCardSeen 有该任务条目（进入后台任务 ackDone 批量落盘，
 *  或面板里读到笔记卡片逐张落盘）。旧的时间界 ps.taskAckAt 已退役。 */
async function refreshBadge(): Promise<void> {
  const tasks = await getTasks();
  const all = Object.values(tasks);
  const rawSeen = (await chrome.storage.local.get(KEYS.taskCardSeen))[KEYS.taskCardSeen];
  // 键不存在（undefined）/异常形态一律按空表处理——这是实时读取，「键不存在 = 还没人看过」，
  // 不能传 null：null 是 isTaskUnseen 的 R8 首帧语义（已看表尚未读回 → 一律按没有未看项），
  // 只适用于面板挂载首帧，会让角标在表被清空后永远不算未看
  const seen: Record<string, number> = rawSeen && typeof rawSeen === 'object' ? (rawSeen as Record<string, number>) : {};
  const running = all.filter((t) => RUNNING_STAGES.includes(t.status));
  const unseenFailed = all.filter((t) => t.status === 'failed' && isTaskUnseen(t, seen));
  const unseenReady = all.filter((t) => t.status === 'ready' && isTaskUnseen(t, seen));
  let text = '';
  let color = '#ae473a';
  if (unseenFailed.length > 0) {
    text = '!';
    color = '#ef4444';
  } else if (running.length > 0) {
    text = String(running.length);
    color = '#ae473a';
  } else if (unseenReady.length > 0) {
    text = '✓';
    color = '#10b981';
  }
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
}

// sync 仅可信上下文可读。远端变更时只向可见标签页通知失效，浮窗自行读取脱敏列表。
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync' || !Object.keys(changes).some(key => key.startsWith('ps.modelProfile.'))) return;
  void chrome.tabs.query({ active: true }).then(tabs => {
    for (const tab of tabs) if (tab.id != null) {
      void chrome.tabs.sendMessage(tab.id, { type: 'ui.modelProfilesChanged' }).catch(() => undefined);
    }
  }).catch(() => undefined);
});

onStorageChanged((key) => {
  // 任务索引（入队/删除）或任意任务记录键（状态推进，R5 记录级写）都刷新角标并续跑管线；
  // 已看表变化（ackDone 批量落盘 / 面板读到卡片逐张落盘）→ 「!」/「✓」看过即消（D6）
  if (key === KEYS.tasks || key.startsWith('ps.t.')) {
    void refreshBadge();
    kickPipeline(); // SW 自踢：offscreen storage 监听在本环境不可用（决策日志 #D10）
  }
  if (key === KEYS.taskCardSeen) void refreshBadge();
});

// ---- 模型配置（浮窗入口）----
/** 脱敏视图（本轮）：浮窗（content script）读不到同步存储区（已设 TRUSTED_CONTEXTS），
 *  配置列表/当前项/切换必须经 background 消息。回执只含 id/name/provider/model，
 *  绝不回 apiKey（baseUrl 也不外发）。 */
function toPublicProfile(p: ModelProfile): { id: string; name: string; provider: string; model: string } {
  return { id: p.id, name: p.name, provider: p.provider, model: p.model };
}

// ---- 消息路由 ----
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (typeof msg?.type === 'string' && msg.type.startsWith('visual.')) {
    void visualMessage(msg, _sender).then(sendResponse, error => sendResponse({ ok: false, error: String(error?.message ?? error) }));
    return true;
  }
  (async () => {
    switch (msg?.type) {
      case 'feedback.preload': {
        sendResponse({ ok: await startVideoPreload(_sender, msg.key, msg.position) });
        return;
      }
      case 'sw.wake': {
        sendResponse({ ok: true });
        return;
      }
      case 'win.focusState': {
        // 失焦收起探测（0.4.3 收起规则）：content 在 window.blur 防抖后询问自身焦点环境。
        // 仅当浏览器窗口仍聚焦且本标签仍前台（地址栏/浏览器菜单/扩展弹窗夺焦）才允许收起；
        // 切外部应用（windowFocused=false）、切标签/切窗口（tabActive=false）→ content 不收起。
        const asked = (msg as { tabId?: number }).tabId ?? _sender?.tab?.id;
        if (typeof asked !== 'number') {
          sendResponse({ ok: false });
          return;
        }
        try {
          const tab = await chrome.tabs.get(asked);
          const win = await chrome.windows.get(tab.windowId);
          sendResponse({ ok: true, windowFocused: !!win.focused, tabActive: !!tab.active });
        } catch {
          sendResponse({ ok: false });
        }
        return;
      }
      case 'session.op': {
        // 跨上下文会话写收口：content/popup/offscreen 统一经 SW 串行排队，避免并发读改写丢消息
        const op = (msg as { op?: string }).op;
        try {
          let result: unknown;
          switch (op) {
            case 'appendMessage': {
              const { sessionId, msg: chatMsg } = msg as { sessionId: string; msg: ChatMessage };
              result = await appendMessage(sessionId, chatMsg);
              break;
            }
            case 'appendUserMessageWithPageSource': {
              // R2：用户消息 + 页面正文记录一次原子落盘（正文不入消息 stamp，见 sessions.ts）
              const { sessionId, msg: chatMsg, record } = msg as {
                sessionId: string;
                msg: ChatMessage;
                record?: PageSourceRecord;
              };
              result = await appendUserMessageWithPageSource(sessionId, chatMsg, record);
              break;
            }
            case 'replaceMessageByMid': {
              const { sessionId, mid, msg: chatMsg } = msg as {
                sessionId: string;
                mid: string;
                msg: ChatMessage;
              };
              result = await replaceMessageByMid(sessionId, mid, chatMsg);
              break;
            }
            case 'deleteSession': {
              const { id } = msg as { id: string };
              await deleteSession(id);
              result = undefined;
              break;
            }
            case 'deleteSessionIfEmpty': {
              const { sessionId } = msg as { sessionId: string };
              result = await deleteSessionIfEmpty(sessionId);
              break;
            }
            case 'deleteSessionIfExpired': {
              const { sessionId, cutoff } = msg as { sessionId: string; cutoff: number };
              result = await deleteSessionIfExpired(sessionId, cutoff);
              break;
            }
            case 'renameSession': {
              const { id, title } = msg as { id: string; title: string };
              await renameSession(id, title);
              result = undefined;
              break;
            }
            case 'setSourcePinned': {
              const { sessionId, sourceKey, pinned } = msg as {
                sessionId: string;
                sourceKey: string;
                pinned: boolean;
              };
              result = await setSourcePinned(sessionId, sourceKey, pinned);
              break;
            }
            case 'setSessionSubtitle': {
              const { sessionId, source } = msg as {
                sessionId: string;
                source: SessionSubtitleSource;
              };
              result = await setSessionSubtitle(sessionId, source);
              break;
            }
            case 'retryFailedReply': {
              const { sessionId, failedMid } = msg as { sessionId: string; failedMid: string };
              // 运行登记互斥：该会话有在跑请求时不给重试（与 queue.op dispatch 的 busy 判定同源）
              if (chatRunOf(sessionId)) throw new Error('同一对话正在生成回答，请稍后再试');
              result = await retryFailedReply(sessionId, failedMid);
              break;
            }
            case 'editUserMessageAndRegenerate': {
              const { sessionId, index, newText } = msg as {
                sessionId: string;
                index: number;
                newText: string;
              };
              // 运行登记互斥：编辑重生成会改写会话历史，生成期间一律拒绝
              if (chatRunOf(sessionId)) throw new Error('同一对话正在生成回答，请稍后再试');
              result = await editUserMessageAndRegenerate(sessionId, index, newText);
              break;
            }
            case 'markMessageArchived': {
              const { sessionId, mid, archived } = msg as {
                sessionId: string;
                mid: string;
                archived: { taskId: string; notePath?: string };
              };
              result = await markMessageArchived(sessionId, mid, archived);
              break;
            }
            case 'updateNoteCard': {
              const { sessionId, mid, patch } = msg as {
                sessionId: string;
                mid: string;
                patch: Partial<NoteCardData>;
              };
              result = await updateNoteCard(sessionId, mid, patch);
              break;
            }
            case 'cleanSessionEmptyPlaceholders': {
              const { sessionId } = msg as { sessionId: string };
              result = await cleanSessionEmptyPlaceholders(sessionId);
              break;
            }
            case 'ensureNoteCardMessageIds': {
              const { sessionId } = msg as { sessionId: string };
              result = await ensureNoteCardMessageIds(sessionId);
              break;
            }
            default:
              sendResponse({ ok: false, message: `未知会话操作: ${String(op)}` });
              return;
          }
          sendResponse({ ok: true, result });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'queue.op': {
        // 消息排队引擎（queue.op submit/dispatch/cancel/pause/resume/resumeReason/gate）：
        // 每个操作整体在会话锁内裁决（lib/chat-queue.ts；gate 只读、dispatch 的接管询问
        // 在锁外）；运行登记从 chat.ts 注入，tabId 取发起方标签页（提交页身份/续启归属
        // 判定；扩展页等无 tab 上下文为 undefined）
        try {
          const payload = msg as { sessionId?: string };
          if (!payload?.sessionId) throw new Error('缺少会话 ID');
          const result = await handleQueueOp(
            { ...(msg as Record<string, unknown>), tabId: _sender?.tab?.id } as Parameters<typeof handleQueueOp>[0],
            {
              isRunning: (sid) => !!chatRunOf(sid),
              runningMid: (sid) => chatRunOf(sid)?.mid,
              probeTab: probeSubmitPageOnDuty,
              probeOwner: probeOwnerOnDuty,
              probeAllTabs: broadcastPageProbe,
              anyTabLoading,
            },
          );
          sendResponse({ ok: true, result });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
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
      case 'open.modelSettings': {
        // 新标签页定位模型，已有设置页（可能有未保存内容）保持原样。
        const { profileId } = msg as { profileId?: string };
        const url = new URL(chrome.runtime.getURL('options.html'));
        url.searchParams.set('model', profileId ?? '');
        await chrome.tabs.create({ url: url.href });
        sendResponse({ ok: true });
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
        // 任务队列以标签页打开时携带来源标签页（popup「页面问答」据此唤回原页面的浮窗）
        const summon =
          safe === 'popup.html' && _sender?.tab?.id ? `?summon=${_sender.tab.id}` : '';
        await chrome.tabs.create({ url: chrome.runtime.getURL(safe) + summon });
        sendResponse({ ok: true });
        return;
      }
      case 'vision.status': {
        const state = await getSettings().then(getVisionState).catch(() => 'unknown');
        sendResponse({ ok: true, state });
        return;
      }
      case 'llm.test': {
        // 支持测试"当前表单值"（未保存）：settings 由设置页直接传入
        const { settings } = msg as { settings?: Partial<import('../shared/types').Settings> };
        const s = settings ? { ...(await getSettings()), ...settings } : await getSettings();
        const result = await testLlm(s);
        if (result.ok) void ensureVision(s, true);
        sendResponse(result);
        return;
      }
      case 'modelProfiles.list': {
        // 浮窗模型切换入口：全部配置（脱敏）+ 当前使用 id
        try {
          const state = await getModelProfiles();
          let activeId = state.activeId;
          const active = state.profiles.find(p => p.id === activeId);
          // 迁移前旧配置仍然可用；仅回传可用性和显示名。
          const legacy = active ? undefined : await getSettings(id => { activeId = id; });
          const key = active?.apiKey ?? legacy?.llmApiKey;
          const model = active?.model ?? legacy?.llmModel;
          const origin = llmOrigin(active?.baseUrl ?? legacy?.llmBaseUrl ?? '');
          const blocked = !key?.trim() && !activeId ? (state.profiles.length ? 'choose' : 'missing')
            : !key?.trim() || !model?.trim() || !origin ? 'invalid'
            : origin !== 'http://127.0.0.1' && !await chrome.permissions.contains({ origins: [origin + '/*'] }) ? 'permission'
            : undefined;
          sendResponse({ ok: true, profiles: state.profiles.map(toPublicProfile), activeId, blocked,
            legacyModel: !activeId && key?.trim() ? model : undefined });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'modelProfiles.getActive': {
        try {
          const p = await getActiveModelProfile();
          sendResponse({ ok: true, profile: p ? toPublicProfile(p) : null, activeId: p?.id });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'modelProfiles.setActive': {
        // 浮窗切换当前使用配置：与设置页「切换」同语义——activeId 即使用状态真源
        // （getSettings 从当前使用档案派生 llm 字段）；已启动调用在开始时已取得设置
        // 快照，不受影响（切换不打断已启动调用）。回执脱敏
        const { id } = msg as { id?: string };
        if (!id) {
          sendResponse({ ok: false, message: '缺少配置 id' });
          return;
        }
        try {
          await setActiveModelProfile(id);
          const p = await getActiveModelProfile();
          sendResponse({ ok: true, activeId: id, profile: p ? toPublicProfile(p) : null });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'ps.notify': {
        const { title, message, notifId } = msg as { title: string; message: string; notifId?: string };
        await notify(title, message, notifId);
        sendResponse({ ok: true });
        return;
      }
      case 'bili.subtitleForChat': {
        // C5 聊天引入字幕：与转笔记同源抓取链路（视频定位→CC 字幕），一次性返回给浮窗
        const { ref, page } = msg as {
          ref: { bvid?: string; aid?: number; epId?: number; seasonId?: number };
          page?: number;
        };
        try {
          const info = await getVideoInfo(ref, page || 1);
          if (!info.bvid) {
            sendResponse({ ok: false, message: '未能解析出该视频的 BV 号（av/番剧入口归一化失败）' });
            return;
          }
          // 时长体检随调用下发（见 fetchSubtitle；B 站返回他视频字幕时在此如实报错）
          const sub = await fetchSubtitle(info.bvid, info.cid, ref.epId, info.durationSec);
          sendResponse({
            ok: true,
            bvid: info.bvid,
            title: info.title,
            lines: sub.lines,
            lang: sub.lang,
          });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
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
      case 'task.locate': {
        const { taskId } = msg as { taskId?: string };
        try {
          const ok = !!taskId && await locateTaskFromConsole(taskId);
          sendResponse({ ok, ...(ok ? {} : { message: '未能打开对应笔记卡片，可返回来源页面后查看' }) });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'task.ensureCard': {
        const { taskId } = msg as { taskId?: string };
        try {
          const task = taskId ? await ensureTaskNoteCard(taskId) : null;
          sendResponse({ ok: !!task });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'note.save': {
        // 按用户点击的卡片定位；自然语言默认目标由对话工具单独解析。
        const { sessionId, mid } = msg as { sessionId?: string; mid?: string };
        if (!sessionId) {
          sendResponse({ ok: false, message: '缺少会话 ID' });
          return;
        }
        if (typeof mid !== 'string' || !mid.trim()) {
          sendResponse({ ok: false, message: '未找到对应的笔记卡片，请重新打开会话后重试' });
          return;
        }
        try {
          const { notePath, stalePreserved } = await withKeepalive(() => saveNoteCard(sessionId, mid));
          sendResponse({
            ok: true,
            notePath,
            ...(stalePreserved ? { stalePreserved: true } : {}),
          });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'note.updateCard': {
        // 手动编辑笔记卡片（含元信息）后原子写回：有实质变更时置 editedAt 且 saved→draft（保留 notePath/savedAt）
        const { sessionId, mid, title, body, sourceUrl, sourceType, date, tags } = msg as {
          sessionId?: string;
          mid?: string;
          title?: string;
          body?: string;
          sourceUrl?: unknown;
          sourceType?: unknown;
          date?: unknown;
          tags?: unknown;
        };
        if (!sessionId || !mid) {
          sendResponse({ ok: false, message: '缺少会话 ID 或消息 ID' });
          return;
        }
        try {
          const nextTitle = title ?? '';
          const nextBody = body ?? '';
          const hasSourceUrl = sourceUrl !== undefined;
          const nextSourceUrl = hasSourceUrl ? (sourceUrl === null ? '' : String(sourceUrl).trim()) : undefined;
          const hasSourceType = sourceType === 'bilibili' || sourceType === 'web';
          const nextSourceType = hasSourceType ? sourceType : undefined;
          const hasDate = date !== undefined;
          const nextDate = hasDate ? (date === null ? '' : String(date).trim()) : undefined;
          const hasTags = tags !== undefined;
          const nextTags = hasTags ? normalizeNoteTags(tags) : undefined;

          const res = await mutateNoteCard(sessionId, mid, (cur) => {
            const curTags = cur.tags ?? [];
            const tagsChanged =
              hasTags &&
              (nextTags!.length !== curTags.length || nextTags!.some((t, i) => t !== curTags[i]));
            const changed =
              nextTitle !== cur.title ||
              nextBody !== cur.body ||
              (hasSourceUrl && nextSourceUrl !== (cur.sourceUrl ?? '')) ||
              (hasSourceType && nextSourceType !== (cur.sourceType ?? 'web')) ||
              (hasDate && nextDate !== (cur.date ?? '')) ||
              tagsChanged;
            if (!changed) return null;

            const patch: Partial<NoteCardData> = {
              title: nextTitle,
              body: nextBody,
              editedAt: Date.now(),
            };
            if (hasSourceUrl) patch.sourceUrl = nextSourceUrl;
            if (hasSourceType) patch.sourceType = nextSourceType;
            if (hasDate) patch.date = nextDate;
            if (hasTags) patch.tags = nextTags;
            if (cur.status === 'saved') {
              patch.status = 'draft';
            }
            return patch;
          });
          if (!res.session) {
            sendResponse({ ok: false, message: '未找到对应的笔记卡片' });
            return;
          }
          sendResponse({ ok: true, session: res.session, changed: res.updated });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'task.stopRunning': {
        // 停止运行中的管线任务（任务卡片「停止」按钮）：中止在途 LLM 请求 → cancelled
        const { taskId } = msg as { taskId?: string };
        if (!taskId) {
          sendResponse({ ok: false, message: '缺少 taskId' });
          return;
        }
        const ok = await stopRunningTask(taskId);
        sendResponse({ ok });
        if (ok) {
          void (async () => {
            await refreshBadge();
            kickPipeline();
          })();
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
        // 用户已打开后台任务（面板任务层 / 面板「全屏打开」的任务页 / 工具栏任务窗口，
        // D2 入口①）：把当前全部 ready/failed 任务记为已看——页面开着期间任务有变化时
        // 入口会重发本消息，新出现的也算看过；随后刷新角标，未看的「!」/「✓」一并消除。
        // 旧实现写 ps.taskAckAt 时间界，已退役
        const all = Object.values(await getTasks());
        await markTaskCardsSeen(all.filter((t) => t.status === 'ready' || t.status === 'failed').map((t) => t.id));
        await refreshBadge();
        sendResponse({ ok: true });
        return;
      }
      case 'task.enqueueChat': {
        // 旧版网页回复归档入口兼容：入队 kind='chat' 任务，完成后在会话中查看笔记卡片。
        const { title, url, content, sessionId, mid } = msg as {
          title: string;
          url: string;
          content: string;
          sessionId?: string;
          mid?: string;
        };
        try {
          const task = await enqueueChatTask({ title, url, content, sessionId, mid });
          if (sessionId && mid) {
            await markMessageArchived(sessionId, mid, { taskId: task.id }).catch(() => undefined);
          }
          sendResponse({ ok: true, taskId: task.id });
          void (async () => {
            await refreshBadge();
            await kickOffscreen();
          })();
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'open.note': {
        // 打开笔记：配置了 vault 名 → obsidian:// 直达；未配置 → 返回路径由前端复制+提示
        const { notePath } = msg as { notePath?: string };
        if (!notePath) {
          sendResponse({ ok: false, message: '缺少笔记路径' });
          return;
        }
        const s = await getSettings();
        const vault = (s.obsidianVaultName ?? '').trim();
        if (vault) {
          await chrome.tabs
            .create({
              url: `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(notePath)}`,
            })
            .catch(() => undefined);
          sendResponse({ ok: true, opened: true });
        } else {
          sendResponse({ ok: true, opened: false, path: notePath });
        }
        return;
      }
      case 'open.external': {
        // 打开外部链接（返回来源等）：仅允许 http(s)，防任意协议跳转
        const { url } = msg as { url?: string };
        if (!url || !/^https?:\/\//i.test(url)) {
          sendResponse({ ok: false, message: '仅支持 http(s) 链接' });
          return;
        }
        await chrome.tabs.create({ url }).catch(() => undefined);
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
          // 永不覆盖库内既有文件：重名自动加时间后缀（Local REST 的 PUT 对已存在文件返回 500）
          const finalPath = await uniquePath(restConnFromSettings(s), path);
          await putNote(restConnFromSettings(s), finalPath, content);
          sendResponse({ ok: true, path: finalPath });
        } catch (e) {
          sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case 'subtitle.save': {
        // 字幕预览面板「存入 Obsidian」：零模型的即时动作。
        // 刻意区别于任务管线 waiting-rest 的挂起语义——Obsidian 未连接时立即失败回执，
        // 绝不静默、绝不挂起等待（用户在面板前等着结果）；也不建 ps.t 任务、不走任务管线。
        const { title, url, text } = msg as { title?: string; url?: string; text?: string };
        if (!text || !text.trim()) {
          sendResponse({ ok: false, kind: 'error', message: '字幕内容为空' });
          return;
        }
        const s = await getSettings();
        const conn = restConnFromSettings(s);
        // 先探测再写入：kind 透传给前端——unreachable 用固定指路文案，其余如实展示原因
        const probe = await probeRest(conn);
        if (!probe.ok) {
          sendResponse({ ok: false, kind: probe.kind, message: probe.message });
          return;
        }
        try {
          const t = cleanBiliTitle(title ?? '') || title?.trim() || '视频字幕';
          const dir = normalizeDir(s.noteDir.trim() || '11_Generate/');
          // 文件名固定带「-字幕」后缀与转写笔记区分；重名经 uniquePath 加序号，永不覆盖既有文件
          const notePath = await uniquePath(conn, `${dir}${sanitizeFileName(t)}-字幕.md`);
          const content = composeNote({
            title: t,
            url: url ?? '',
            date: localDateTime(),
            body: text.trim(),
            tags: ['字幕'],
            links: [],
          });
          await putNote(conn, notePath, content);
          sendResponse({ ok: true, path: notePath });
        } catch (e) {
          sendResponse({ ok: false, kind: 'error', message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      default:
        sendResponse({ ok: false, message: `未知消息类型: ${msg?.type}` });
    }
  })();
  return true; // 异步 sendResponse
});

registerChatPort();
