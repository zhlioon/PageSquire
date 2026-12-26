import { capturePageVisual, listVisuals } from './visual-page';
import { captureMedia, freezeVideoFrame } from './visual-media';
import { MAX_VISUALS, type VisualData, type VisualTarget } from '../shared/visual';

// 只在提交时冻结一次，令牌可随排队项保存；帧本身不写入会话。
const frames = new Map<string, Promise<VisualData>>();
const turns = new Map<string, AbortController>();
export function captureQuestionFrame(): string | undefined {
  try {
    const frame = freezeVideoFrame();
    if (!frame) return;
    const key = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    frames.set(key, frame);
    if (frames.size > 12) frames.delete(frames.keys().next().value!);
    setTimeout(() => frames.delete(key), 15 * 60_000);
    return key;
  } catch { return; }
}

export function registerVisualRuntime() {
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg?.turn || typeof msg.turn !== 'string') return;
    const id = msg.turn;
    if (msg.type === 'visual.end') {
      turns.get(id)?.abort();
      turns.delete(id);
      if (msg.frameKey) frames.delete(msg.frameKey);
      reply({ ok: true });
      return;
    }
    if (msg.type !== 'visual.list' && msg.type !== 'visual.get') return;
    const url = msg.url;
    const valid = () => location.href === url && !document.hidden;
    if (!valid()) { reply({ ok: false, error: '原网页已变化或不在前台' }); return; }
    if (msg.type === 'visual.list' && !turns.has(id)) {
      const control = new AbortController();
      turns.set(id, control);
      const expire = () => { control.abort(); turns.delete(id); };
      const timer = setTimeout(expire, 15 * 60_000);
      control.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    }
    if (msg.type === 'visual.list') {
      try { reply({ ok: true, items: listVisuals(), width: innerWidth, height: innerHeight }); }
      catch { reply({ ok: false, error: '无法获取视觉目录' }); }
      return;
    }
    const signal = turns.get(id)?.signal;
    if (!signal || signal.aborted) { reply({ ok: false, error: '页面已失效，请重新提问' }); return; }
    const target: VisualTarget = msg.target;
    const media = target.type === 'video' || target.type === 'gif';
    void (async () => {
      const data = media ? await captureMedia(target, signal, frames.get(msg.frameKey))
        : await capturePageVisual(target, signal);
      signal.throwIfAborted();
      if (!valid()) throw new Error('原网页已变化，已放弃画面');
      reply({ ok: true, data: data.slice(0, MAX_VISUALS) });
    })().catch(e => reply({ ok: false, error: e instanceof Error ? e.message : '本次取图失败' }));
    return true;
  });
}
