import { videoPreloadKey } from '../lib/bili-url';

/** 只累计实际播放中的前台时间。跳播不能增加观看时长，倍速播放仍按墙钟计时。 */
export function trackVideoPreload(key: string, visible: { current: boolean }) {
  let watched = 0;
  let previous: { at: number; position: number } | undefined;
  let requested = false;
  let eligible = false;
  let disposed = false;
  let interval: number | undefined;

  function suspend() {
    previous = undefined;
    requested = false;
    window.clearInterval(interval);
    interval = undefined;
  }
  function activated(message: { type?: string }) {
    if (message?.type !== 'feedback.activated') return;
    suspend();
    tick();
  }
  function tick() {
    if (disposed || document.hidden || !document.hasFocus() || videoPreloadKey(location.href) !== key) return suspend();
    if (requested) return;
    interval ??= window.setInterval(tick, 800);
    const video = document.querySelector<HTMLVideoElement>('video, bwp-video');
    const position = video?.currentTime;
    const at = performance.now();
    if (video && !video.paused && !video.seeking && !video.ended && Number.isFinite(video.currentTime)) {
      if (previous && video.currentTime > previous.position) {
        watched += Math.min(at - previous.at, 1000);
      }
      previous = { at, position: video.currentTime };
    } else previous = undefined;
    eligible ||= visible.current || watched >= 60_000;
    if (!eligible || !chrome.runtime?.id) return;
    requested = true;
    // 后台以浏览器提供的标签页 URL 校验视频身份，不传任何网页正文。
    void chrome.runtime.sendMessage({ type: 'feedback.preload', key, position }).then((result) => {
      if (!result?.ok && !disposed) requested = false;
      else if (requested) {
        window.clearInterval(interval);
        interval = undefined;
      }
    }).catch(suspend);
  }
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', tick);
  window.addEventListener('blur', suspend);
  window.addEventListener('focus', tick);
  chrome.runtime.onMessage.addListener(activated);
  tick();
  return {
    tick,
    // 只有显式再次展开才复查缓存。是否仍可复用由持有缓存的后台决定，
    // 判断到期不靠常驻倒计时，也不会周期性重新预加载。
    panelOpened() {
      if (requested && interval === undefined) requested = false;
      tick();
    },
    dispose() {
      disposed = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', tick);
      window.removeEventListener('blur', suspend);
      window.removeEventListener('focus', tick);
      chrome.runtime.onMessage.removeListener(activated);
    },
  };
}
