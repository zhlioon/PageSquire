import { parseBiliUrl, videoPreloadKey } from '../lib/bili-url';
import { readCommentsFull } from '../lib/bili-comments-full';
import { danmakuSegment, resolveVideo, SEGMENT_SECONDS, type FetchBudget } from '../lib/bili-feedback';
import { feedbackCache, withCacheTiming } from '../lib/feedback-cache';
import { resolveFullReadTimings, runFullUnits } from '../lib/feedback-full-read';
import { ensureWbiKey } from '../lib/wbi';
import type { VideoFeedbackRequest } from '../shared/video-feedback';

/** 预取只调用 B 站读取层。没有会话 ID、问题、模型参数，不生成摘要或写入会话。 */
export async function preloadFeedback(url: string, position: number, signal: AbortSignal) {
  const ref = parseBiliUrl(url);
  const key = videoPreloadKey(url);
  if (!ref || !key || signal.aborted) return;
  const cache = await feedbackCache(key, true);
  if (!cache || cache.complete || signal.aborted) return;
  const request: VideoFeedbackRequest = { ref, url, title: '', kind: 'comments', full: true };
  async function preloadSegments() {
    const budget: FetchBudget = { signal, requests: 0 };
    const video = await resolveVideo(request, budget);
    signal.throwIfAborted();
    await ensureWbiKey();
    const totalUnits = Math.ceil(video.duration / SEGMENT_SECONDS);
    const first = Math.min(totalUnits, Math.max(1, Math.floor(position / SEGMENT_SECONDS) + 1));
    // 优先当前六分钟，其余从头读；这份顺序只决定获取优先级，不写入问答的顺序断点。
    await runFullUnits({ retryUnits: [], startUnit: 1, totalUnits }, async index => {
      const unit = index === 1 ? first : index <= first ? index - 1 : index;
      await danmakuSegment(video, unit, budget);
    }, withCacheTiming(budget, resolveFullReadTimings()), signal);
  }
  await Promise.allSettled([readCommentsFull(request, undefined, signal), preloadSegments()]);
  if (!signal.aborted) await cache.save();
}

let active: { tabId: number; windowId: number; key: string; controller: AbortController } | undefined;

function stop() {
  active?.controller.abort();
  active = undefined;
}

export function registerPreloadLifecycle() {
  chrome.tabs.onRemoved.addListener(id => { if (active?.tabId === id) stop(); });
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    if (active?.windowId === windowId && active.tabId !== tabId) stop();
    // 标签切换时页面可能没有对应的 blur/focus 事件（例如播放器画中画或焦点模拟）。
    void chrome.tabs.get(tabId).then(tab => {
      if (tab.active && tab.url && videoPreloadKey(tab.url)) {
        return chrome.tabs.sendMessage(tabId, { type: 'feedback.activated' });
      }
    }).catch(() => undefined);
  });
  chrome.windows.onFocusChanged.addListener(id => { if (active && active.windowId !== id) stop(); });
  chrome.tabs.onUpdated.addListener((id, change) => {
    if (active?.tabId === id && (change.status === 'loading' || (change.url && videoPreloadKey(change.url) !== active.key))) stop();
  });
}

export async function startVideoPreload(sender: chrome.runtime.MessageSender, key: unknown, position: unknown): Promise<boolean> {
  const tabId = sender.tab?.id;
  if (sender.frameId !== 0 || !tabId || !sender.url || typeof key !== 'string') return false;
  const [tab, win] = await Promise.all([chrome.tabs.get(tabId), chrome.windows.get(sender.tab!.windowId)]);
  // SPA 跳转后 sender.url 可保留初始文档地址；校验同源，以浏览器当前标签页决定视频和分 P。
  if (!win.focused || !tab.active || !tab.url || new URL(sender.url).origin !== new URL(tab.url).origin ||
      videoPreloadKey(tab.url) !== key) return false;
  if (active?.tabId === tabId && active.key === key) return true;
  stop();
  const controller = new AbortController();
  active = { tabId, key, windowId: tab.windowId, controller };
  const timer = setTimeout(() => controller.abort(), 30_000);
  void preloadFeedback(tab.url, typeof position === 'number' && Number.isFinite(position) ? position : 0, controller.signal)
    .catch(() => undefined)
    .finally(() => {
      clearTimeout(timer);
      if (active?.controller === controller) active = undefined;
    });
  return true;
}
