import { blobUrlData, type VisualData } from '../shared/visual';
import { cacheVisual, pruneVisuals, readVisual } from './visual-cache';

// captureVisibleTab 只接受窗口编号。排队限速，并在截图前后核验发起页。
let screenQueue: Promise<void> = Promise.resolve();
let lastShot = 0;
function capture(sender: chrome.runtime.MessageSender) {
  const tab = sender.tab;
  const switched = '页面已切换，已放弃截图，请回到原网页再试';
  const task = screenQueue.then(async () => {
    if (!tab?.id || sender.frameId !== 0 || !sender.url?.match(/^https?:\/\//)) throw new Error(switched);
    const windowId = tab.windowId;
    const wait = lastShot + 550 - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    let changed = false;
    function activated(info: { windowId: number }) { if (info.windowId === windowId) changed = true; }
    function updated(id: number, info: { url?: string; status?: string }) {
      if (id === tab!.id && (info.url || info.status === 'loading')) changed = true;
    }
    async function verify() {
      const [current] = await chrome.tabs.query({ active: true, windowId });
      if (changed || current?.id !== tab!.id || (current?.url && current.url !== sender.url)) throw new Error(switched);
    }
    chrome.tabs.onActivated.addListener(activated);
    chrome.tabs.onUpdated.addListener(updated);
    try {
      await verify();
      lastShot = Date.now();
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' }).catch(() => {
        throw new Error('浏览器未允许截图，请按 Alt+Shift+V 或点击浏览器工具栏的书童图标授权后重试');
      });
      await verify();
      return dataUrl;
    } finally {
      chrome.tabs.onActivated.removeListener(activated);
      chrome.tabs.onUpdated.removeListener(updated);
    }
  });
  screenQueue = task.then(() => {}, () => {});
  return task;
}

/** 只读图片资源，不附带登录 Cookie，不跟随跨域重定向。 */
async function readImage(url: string) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error('无法读取该图片地址');
  const r = await fetch(u, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(9000) });
  const mime = r.headers.get('content-type')?.split(';')[0] || '';
  if (!r.ok || !/^image\/(?:png|jpeg|webp|avif|bmp|gif|svg\+xml)$/i.test(mime) || !r.body)
    throw new Error('未能读取图片，请使用框选');
  const limit = 24 * 1024 * 1024;
  const reader = r.body.getReader();
  let size = 0;
  const chunks: BlobPart[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.byteLength) > limit) {
      void reader.cancel();
      throw new Error('图片过大，请使用框选');
    }
    chunks.push(value);
  }
  return blobUrlData(new Blob(chunks, { type: mime }));
}

export async function visualMessage(msg: { type: string; url: string; id: string; data: VisualData },
  sender: chrome.runtime.MessageSender) {
  switch (msg.type) {
    case 'visual.screen': return { ok: true, dataUrl: await capture(sender) };
    case 'visual.fetch': return { ok: true, dataUrl: await readImage(msg.url) };
    case 'visual.save': return { ok: true, ref: await cacheVisual(msg.data) };
    case 'visual.load': return { ok: true, dataUrl: await readVisual(msg.id, false) };
    case 'visual.stats':
    case 'visual.clear':
      if (!sender.url?.startsWith(chrome.runtime.getURL('options.html'))) throw new Error('请在设置页管理图片缓存');
      return { ok: true, bytes: await pruneVisuals(msg.type === 'visual.clear') };
    default: throw new Error('未知图片操作');
  }
}
