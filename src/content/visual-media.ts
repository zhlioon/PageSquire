import { encodeVisual, MAX_VISUALS, type VisualData, type VisualTarget } from '../shared/visual';
import {
  cropScreen, getVisualElement, getVisualImage, primaryVideo, untilAbort, visiblePart, visualId,
} from './visual-page';
import { withScrollPermission } from './visual-permission';

const frames = new WeakMap<Promise<VisualData>, { id: string; src: string; url: string }>();
const sourceOf = (video: HTMLVideoElement) => video.currentSrc || video.src;
const seconds = (time: number) => Number(time.toFixed(3)) + ' 秒';

function add(parts: VisualData[], data: VisualData) {
  parts.push(data);
  if (parts.reduce((size, item) => size + item.dataUrl.length, 0) > 8 * 1024 * 1024)
    throw new Error('画面总量过大，请减少帧数');
}

/** drawImage 在当前调用栈完成，后续异步编码不依赖播放器的播放位置。 */
function drawFrame(source: CanvasImageSource, w: number, h: number, label: string, time: number) {
  const scale = Math.min(1, 1920 / Math.max(w, h));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('浏览器无法处理画面');
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  // 同步判断跨域污染，不能等异步编码结束再回头截图。
  ctx.getImageData(0, 0, 1, 1);
  return canvas.convertToBlob().then(blob => encodeVisual(blob, label)).then(data => ({ ...data, time }));
}

async function videoFrame(video: HTMLVideoElement, signal: AbortSignal, asking = false, allowScreen = true) {
  signal.throwIfAborted();
  if (video.mediaKeys) throw new Error('受保护的视频无法读取');
  if (video.readyState < 2 || video.seeking || !video.videoWidth || !video.videoHeight)
    throw new Error('视频画面尚未就绪，请在加载完成后重试');
  const time = video.currentTime, src = sourceOf(video);
  const label = (asking ? '提问时视频 ' : '视频 ') + seconds(time);
  try {
    return drawFrame(video, video.videoWidth, video.videoHeight, label, time);
  } catch (error) {
    if (!allowScreen || !(error instanceof DOMException) || error.name !== 'SecurityError') throw error;
  }
  // 跨域仅取当前可见区域。排队延迟、切源或跳转时丢弃结果，不用之后的帧冒充。
  const { rect, partial } = visiblePart(video);
  const result = await cropScreen(signal, label + (partial ? '（仅可见部分）' : '（可见区截图）'), rect);
  const after = visiblePart(video).rect;
  if (!video.isConnected || video.seeking || sourceOf(video) !== src ||
      Math.abs(video.currentTime - time) > (asking ? .25 : .05) ||
      [rect.x - after.x, rect.y - after.y, rect.width - after.width, rect.height - after.height].some(n => Math.abs(n) > 1))
    throw new Error('视频或截图位置已变化，未能取得该时刻画面');
  return { ...result, time };
}

export function freezeVideoFrame(): Promise<VisualData> | undefined {
  const video = primaryVideo();
  if (!video) return;
  const frame = videoFrame(video, new AbortController().signal, true);
  frames.set(frame, { id: visualId(video), src: sourceOf(video), url: location.href });
  // 工具可能稍后调用，也可能本轮完全不需要视频。
  void frame.catch(() => {});
  return frame;
}

function waitReady(video: HTMLVideoElement, signal: AbortSignal, state: number) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', check);
      for (const event of events) video.removeEventListener(event, check);
    };
    const check = () => {
      if (signal.aborted) reject(signal.reason);
      else if (video.error) reject(new Error('视频加载失败，无法读取画面'));
      else if (!video.seeking && video.readyState >= state) resolve();
      else return;
      cleanup();
    };
    const events = ['error', 'loadedmetadata', 'loadeddata', 'seeked', 'canplay'];
    signal.addEventListener('abort', check, { once: true });
    for (const event of events) video.addEventListener(event, check);
    check();
  });
}

async function seek(video: HTMLVideoElement, time: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (video.currentTime !== time) video.currentTime = time;
  await waitReady(video, signal, 2);
  if (Math.abs(video.currentTime - time) > .05) throw new Error('此视频无法准确跳转到 ' + seconds(time));
}

async function timedFrames(
  original: HTMLVideoElement, times: number[], signal: AbortSignal,
): Promise<VisualData[]> {
  const src = sourceOf(original), url = location.href;
  if (original.mediaKeys || original.srcObject || !src || !Number.isFinite(original.duration))
    throw new Error('直播、受保护或尚未加载的视频不支持按时间取帧');
  if (times.some(t => t >= original.duration)) throw new Error('指定时间超出视频时长');
  const unchanged = () => original.isConnected && sourceOf(original) === src && location.href === url;
  const extract = async (video: HTMLVideoElement, stop: AbortSignal, progress?: (s: string) => void) => {
    const results: VisualData[] = [];
    for (const time of times) {
      if (!unchanged()) throw new Error('原视频已变化，请重新提问');
      progress?.('正在读取视频 ' + (results.length + 1) + ' / ' + times.length);
      await seek(video, time, stop);
      if (!unchanged()) throw new Error('原视频已变化，请重新提问');
      const data = await untilAbort(stop, videoFrame(video, stop, false, original === video));
      add(results, data);
    }
    if (!unchanged()) throw new Error('原视频已变化，请重新提问');
    return results;
  };
  // MSE blob URL 通常只绑定当前播放器，不能让第二个播放器消费它。
  if (/^(https?:|data:video\/)/i.test(src)) {
    const copy = document.createElement('video');
    const stop = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
    copy.muted = true;
    copy.crossOrigin = 'anonymous';
    copy.preload = 'auto';
    copy.src = src;
    try {
      await waitReady(copy, stop, 1);
      return await extract(copy, stop);
    } catch {
      signal.throwIfAborted();
    } finally {
      copy.removeAttribute('src');
      copy.load();
    }
  }
  if (!unchanged()) throw new Error('原视频已变化，请重新提问');
  return withScrollPermission(signal, '允许暂时暂停、跳转原视频并将 ' + times.length + ' 帧发给模型？结束后恢复播放位置。',
    async (stop, progress) => {
      if (!unchanged()) throw new Error('原视频已变化，请重新提问');
      const time = original.currentTime, paused = original.paused;
      original.pause();
      try {
        return await extract(original, stop, progress);
      } finally {
        if (unchanged()) {
          try {
            await seek(original, time, AbortSignal.timeout(3500));
          } catch {
            throw new Error('无法确认视频已恢复，请手动返回 ' + seconds(time));
          } finally {
            if (!paused && unchanged()) await untilAbort(AbortSignal.timeout(3500), original.play()).catch(() => {
              throw new Error('请手动恢复视频播放');
            });
          }
        }
      }
    }, 'video');
}

async function gifFrames(id: string, times: number[], signal: AbortSignal) {
  if (typeof ImageDecoder === 'undefined') throw new Error('当前网页环境不支持 GIF 多帧解码');
  const blob = await untilAbort(signal, getVisualImage(id));
  if (blob.size > 24 * 1024 * 1024) throw new Error('GIF 过大，无法取帧');
  const bytes = await blob.arrayBuffer();
  const header = new DataView(bytes);
  if (header.byteLength < 10 || header.getUint32(0) !== 0x47494638) throw new Error('目标不是 GIF 图片');
  const area = header.getUint16(6, true) * header.getUint16(8, true);
  if (area > 16_000_000) throw new Error('GIF 尺寸过大');
  signal.throwIfAborted();
  const decoder = new ImageDecoder({ type: 'image/gif', data: bytes });
  try {
    await untilAbort(signal, decoder.tracks.ready);
    const count = decoder.tracks.selectedTrack?.frameCount ?? 0;
    if (!count) throw new Error('GIF 没有可读取的画面');
    const samples = new Set([0, Math.floor(count / 2), count - 1]);
    const results: VisualData[] = [];
    let elapsed = 0;
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted();
      if (i >= 480 || (i + 1) * area > 240_000_000) throw new Error('GIF 过长，无法读取更多画面');
      const { image } = await untilAbort(signal, decoder.decode({ frameIndex: i }));
      try {
        const next = elapsed + Math.max(.001, (image.duration || 100_000) / 1e6);
        if (times.length ? times.some(t => t >= elapsed && t < next) : samples.has(i)) {
          const label = 'GIF 第 ' + (i + 1) + ' 帧 · ' + seconds(elapsed);
          add(results, await drawFrame(image, image.displayWidth, image.displayHeight, label, elapsed));
        }
        elapsed = next;
        if (times.length && times.every(t => t < elapsed)) break;
      } finally { image.close(); }
    }
    if (times.some(t => t >= elapsed)) throw new Error('指定时间超出 GIF 时长');
    return results;
  } finally { decoder.close(); }
}

export async function captureMedia(
  target: VisualTarget, signal: AbortSignal, frame?: Promise<VisualData>,
): Promise<VisualData[]> {
  signal.throwIfAborted();
  const times = target.times ?? [];
  if (times.length > MAX_VISUALS || times.some(t => !Number.isFinite(t) || t < 0))
    throw new Error('请指定不超过 ' + MAX_VISUALS + ' 个有效时间点');
  if (target.type === 'gif' && target.id) {
    return gifFrames(target.id, times, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
  }
  if (target.type !== 'video') throw new Error('缺少有效的媒体编号');
  if (!times.length) {
    const ref = frame && frames.get(frame);
    if (!frame || !ref || ref.url !== location.href || (target.id && ref.id !== target.id))
      throw new Error('此视频没有提问时的画面，请指定时间或重新提问');
    const el = getVisualElement(ref.id);
    if (el && sourceOf(el as HTMLVideoElement) !== ref.src) throw new Error('视频来源已变化，请重新提问');
    return [await untilAbort(signal, frame)];
  }
  const video = target.id ? getVisualElement(target.id) : primaryVideo();
  if (!video || video.localName !== 'video') throw new Error('原视频已失效，请重新获取目录');
  return timedFrames(video as HTMLVideoElement, times, signal);
}
