import { encodeVisual, MAX_VISUALS, type VisualData, type VisualItem, type VisualRect, type VisualTarget } from '../shared/visual';
import { permissionHost, withScrollPermission } from './visual-permission';

const HOST = '__pagesquire_host__';
const prefix = 'v' + crypto.getRandomValues(new Uint32Array(1))[0].toString(36) + '-';
const ids = new WeakMap<Element, string>();
const entries = new Map<string, Element>();
let serial = 0;
let listedUrl = '';

export function visualId(el: Element) {
  const id = ids.get(el) ?? prefix + (++serial);
  ids.set(el, id);
  return id;
}

function imageUrl(el: Element) {
  if (el.localName === 'img') {
    const img = el as HTMLImageElement;
    return img.currentSrc || (img.getAttribute('src') ? img.src : '');
  }
  return getComputedStyle(el).backgroundImage.match(/url\(["']?([^"']+)["']?\)/)?.[1] || '';
}

function kind(el: Element): VisualItem['type'] | undefined {
  switch (el.localName) {
    case 'video': return 'video';
    case 'svg':
    case 'canvas':
    case 'table': return 'element';
    case 'iframe':
    case 'object':
    case 'embed':
      if (/pdf/i.test(el.getAttribute('type') || '') ||
          /\.pdf(?:$|[?#])/i.test(el.getAttribute('src') || el.getAttribute('data') || '')) return 'document';
      return 'element';
    default: {
      const url = imageUrl(el);
      if (url) return /^(?:data:image\/gif[;,])|\.gif(?:$|[?#])/i.test(url) ? 'gif' : 'image';
      return undefined;
    }
  }
}

function describe(el: Element, type: VisualItem['type']) {
  const name = type === 'document' ? 'PDF' : type === 'gif' ? 'GIF' : type === 'video' ? '视频' :
    type === 'image' ? (el.localName === 'img' ? '图片' : '背景图') : el.localName;
  const caption = el.closest('figure')?.querySelector('figcaption') ||
    el.querySelector(':scope > caption,:scope > title') || el.previousElementSibling || el.nextElementSibling;
  // 避免为一个缩略图读取整个相邻文章、评论列表或巨大表格的 innerText。
  let nearby = '';
  if (caption && !caption.matches('script,style,noscript,template,[hidden]')) {
    const walk = el.ownerDocument.createTreeWalker(caption, NodeFilter.SHOW_TEXT);
    for (let i = 0; i < 6 && nearby.length < 72; i++) {
      const node = walk.nextNode();
      if (!node) break;
      if (!node.parentElement?.closest('script,style,noscript,template,textarea,[contenteditable],[hidden],[aria-hidden="true"]'))
        nearby += (node.nodeValue || '').slice(0, 72);
    }
  }
  const labels = [name, el.getAttribute('alt'), el.getAttribute('aria-label'), el.getAttribute('title'), nearby]
    .map(s => s?.slice(0, 96).replace(/\s+/g, ' ').trim()).filter(Boolean);
  return [...new Set(labels)].join(' · ').slice(0, 120);
}

function intersect(a: VisualRect, b: VisualRect): VisualRect {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return {
    x, y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
}

const viewport = () => ({ x: 0, y: 0, width: innerWidth, height: innerHeight });

// 每层先裁到子窗口，再映射到父窗口，避免截入 iframe 以外的区域。
export function visiblePart(el: Element, clipContainers = true) {
  let rect: VisualRect = el.getBoundingClientRect();
  let partial = false;
  for (let win = el.ownerDocument.defaultView; win; ) {
    if (clipContainers) {
      for (let p = el.parentElement; p && p !== el.ownerDocument.body; p = p.parentElement) {
        const style = getComputedStyle(p);
        if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
        const bounds = p.getBoundingClientRect();
        const clip = intersect(rect, bounds);
        if (clip.width < rect.width || clip.height < rect.height) partial = true;
        rect = clip;
      }
    }
    const clip = intersect(rect, { x: 0, y: 0, width: win.innerWidth, height: win.innerHeight });
    if (clip.width < rect.width || clip.height < rect.height) partial = true;
    if (win === window) return { rect: clip, partial };
    const frame = win.frameElement as HTMLIFrameElement | null;
    if (!frame || !frame.isConnected) break;
    const box = frame.getBoundingClientRect();
    const sx = box.width / frame.offsetWidth, sy = box.height / frame.offsetHeight;
    rect = { x: box.x + (frame.clientLeft + clip.x) * sx, y: box.y + (frame.clientTop + clip.y) * sy,
      width: clip.width * sx, height: clip.height * sy };
    win = frame.ownerDocument.defaultView;
    el = frame;
  }
  throw new Error('原网页框架已变化，请重新获取目录');
}

/** 提问路径只查视频与可读 iframe，不触发整页目录扫描。 */
export function primaryVideo() {
  let main: HTMLVideoElement | undefined;
  let score = 0, remaining = 6;
  function scan(doc: Document, depth: number) {
    for (const el of Array.from(doc.getElementsByTagName('video')).slice(0, 24)) {
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const box = el.getBoundingClientRect();
      if (box.width < 60 || box.height < 40 || box.width * box.height < 5800) continue;
      const { rect } = visiblePart(el, false);
      const rank = (el.paused || el.ended ? 0 : 1e10) + rect.width * rect.height + box.width * box.height / 100;
      if (rank > score) { score = rank; main = el; }
    }
    if (depth >= 3) return;
    for (const frame of doc.getElementsByTagName('iframe')) {
      if (--remaining < 0) break;
      if (frame.contentDocument?.body && frame.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        scan(frame.contentDocument, depth + 1);
    }
  }
  scan(document, 0);
  return main;
}

/** 目录仅保存当前页 DOM 引用。优先原生媒体，限量补查样式表定义的背景图。 */
export function listVisuals(): VisualItem[] {
  const candidates: Array<{ el: Element; item: VisualItem; visible: boolean }> = [];
  const main = primaryVideo();
  let remaining = 360, backgrounds = 650, frames = 6;
  function scan(doc: Document, depth: number) {
    function inspect(el: Element, type: VisualItem['type']) {
      if (el.id === HOST || el === permissionHost() ||
          el.closest('nav,[role="navigation"],[aria-hidden="true"],[hidden],button,[role="button"][aria-haspopup]')) return;
      const box = el.getBoundingClientRect();
      if (box.width < 60 || box.height < 40 || box.width * box.height < 5800 ||
          !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
      if (type === 'image' && /avatar|favicon|emoji|(?:^|[-_ ])(?:icon|logo|ad)(?:$|[-_ ])/i.test(
        (el.getAttribute('class') || '') + ' ' + el.id)) return;
      const id = visualId(el);
      const { rect } = visiblePart(el, false);
      const item: VisualItem = { id, type, label: describe(el, type),
        width: Math.round(box.width), height: Math.round(box.height) };
      if (type === 'video') {
        item.time = (el as HTMLVideoElement).currentTime;
        if (main === el) item.label = '主' + item.label;
      }
      candidates.push({ el, item, visible: rect.width > 0 && rect.height > 0 });
      if (el.localName === 'iframe' && depth < 3 && frames-- > 0) {
        const nested = (el as HTMLIFrameElement).contentDocument;
        if (nested?.body) scan(nested, depth + 1);
      }
    }
    for (const selector of ['video,iframe', 'canvas,img,table,svg,object,embed']) {
      if (remaining <= 0) break;
      for (const el of doc.querySelectorAll(selector)) {
        if (--remaining < 0) break;
        const type = kind(el);
        if (type) inspect(el, type);
      }
    }
    if (backgrounds <= 0 || !doc.body) return;
    const walk = doc.createTreeWalker(doc.body, NodeFilter.SHOW_ELEMENT);
    for (let el = walk.nextNode() as Element | null; el && backgrounds-- > 0; el = walk.nextNode() as Element | null) {
      if (!el.matches('div,span,a,figure,section,li,article,header,picture,[role="img"]') ||
          el.matches('img,video,canvas,table,svg,iframe,object,embed')) continue;
      const type = kind(el);
      if (type) inspect(el, type);
    }
  }
  scan(document, 0);
  entries.clear();
  listedUrl = location.href;
  return candidates.sort((a, b) => Number(b.el === main) - Number(a.el === main) ||
    Number(b.visible) - Number(a.visible)).slice(0, 40).map(({ el, item }) => {
    entries.set(item.id, el);
    return item;
  });
}

export function getVisualElement(id: string): Element | undefined {
  const el = entries.get(id);
  return listedUrl === location.href && el?.isConnected && el.ownerDocument.defaultView ? el : undefined;
}

type Reply = { ok: boolean; dataUrl?: string; error?: string };

async function asBlob(dataUrl: string) {
  const response = await fetch(dataUrl);
  if (!response.ok) throw new Error('图片读取失败');
  return response.blob();
}

export async function getVisualImage(id: string): Promise<Blob> {
  const el = getVisualElement(id);
  if (!el) throw new Error('图片已变化，请刷新视觉目录');
  const url = imageUrl(el);
  if (/^(?:blob:|data:image\/)/i.test(url)) return asBlob(url);
  if (!/^https?:\/\//i.test(url)) throw new Error('无法读取此图片来源');
  const result: Reply = await chrome.runtime.sendMessage({ type: 'visual.fetch', url });
  if (!result?.ok || !result.dataUrl) throw new Error(result?.error || '无法读取图片原图');
  return asBlob(result.dataUrl);
}

export function untilAbort<T>(signal: AbortSignal, work: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function override(style: CSSStyleDeclaration, key: string, value: string) {
  const before = style.getPropertyValue(key), priority = style.getPropertyPriority(key);
  style.setProperty(key, value, 'important');
  return () => {
    if (style.getPropertyValue(key) === value && style.getPropertyPriority(key) === 'important')
      style.setProperty(key, before, priority);
  };
}

let capturing = false;

/** 自动截图时遮去常见敏感字段，保持页面布局和焦点不变。手动框选由用户预览。 */
function shieldFields(doc: Document, restore: Array<() => void>, depth = 0) {
  const selector = 'input[type="password"],input[autocomplete*="password"],input[autocomplete*="cc-"],input[autocomplete="one-time-code"]';
  for (const field of doc.querySelectorAll<HTMLInputElement>(selector)) {
    restore.push(override(field.style, 'opacity', '0'));
  }
  if (depth < 3) {
    for (const frame of Array.from(doc.getElementsByTagName('iframe')).slice(0, 6)) {
      if (frame.contentDocument) shieldFields(frame.contentDocument, restore, depth + 1);
    }
  }
}

async function screen(signal?: AbortSignal) {
  if (document.hidden) throw new Error('请切回原网页再截图');
  if (capturing) throw new Error('截图正在进行，请稍后重试');
  capturing = true;
  const panel = document.getElementById(HOST), bar = permissionHost();
  const restore = panel && override(panel.style, 'opacity', '0');
  bar?.setAttribute('data-capture', '');
  const timeout = AbortSignal.timeout(7000);
  const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const fields: Array<() => void> = [];
  try {
    if (signal) shieldFields(document, fields);
    await untilAbort(stop, new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    stop.throwIfAborted();
    const result: Reply = await untilAbort(stop, chrome.runtime.sendMessage({ type: 'visual.screen' }));
    if (!result?.ok || !result.dataUrl) throw new Error(result?.error || '浏览器未允许截图，请重新打开书童再试');
    return result.dataUrl;
  } catch (error) {
    if (timeout.aborted) throw new Error('截图超时，请切回原网页后重试');
    throw error;
  } finally {
    for (const undo of fields) undo();
    restore?.();
    bar?.removeAttribute('data-capture');
    capturing = false;
  }
}

export function captureViewport(): Promise<string> {
  return screen();
}

const pendingScreens = new WeakMap<AbortSignal, Promise<string>>();
export async function cropScreen(signal: AbortSignal, label: string, rect?: VisualRect): Promise<VisualData> {
  const view = viewport();
  const x = scrollX, y = scrollY;
  const clip = rect && intersect(rect, view);
  if (clip && (![clip.x, clip.y, clip.width, clip.height].every(Number.isFinite) || clip.width <= 0 || clip.height <= 0))
    throw new Error('目标不在当前可见范围，请滚动到目标后重试');
  let pending = pendingScreens.get(signal);
  if (!pending) {
    pending = screen(signal).finally(() => pendingScreens.delete(signal));
    pendingScreens.set(signal, pending);
  }
  const source = await asBlob(await pending);
  if (rect && (x !== scrollX || y !== scrollY || view.width !== innerWidth || view.height !== innerHeight))
    throw new Error('截图时视口已移动，请保持页面静止后重试');
  if (!clip) return encodeVisual(source, label);
  const bitmap = await createImageBitmap(source);
  const sx = bitmap.width / view.width, sy = bitmap.height / view.height;
  bitmap.close();
  return encodeVisual(source, label, {
    x: clip.x * sx, y: clip.y * sy, width: clip.width * sx, height: clip.height * sy,
  });
}

/** sticky 保留原文档位置，fixed 只在首屏展示。先读后写，避免不断触发布局计算。 */
function floatingElements() {
  const fixed: HTMLElement[] = [], sticky: HTMLElement[] = [];
  const elements = document.body.getElementsByTagName('*');
  for (let i = 0; i < Math.min(elements.length, 8_000); i++) {
    const el = elements[i];
    if (!(el instanceof HTMLElement) || el.id === HOST || el === permissionHost()) continue;
    const position = getComputedStyle(el).position;
    if (position === 'fixed') fixed.push(el);
    if (position === 'sticky') sticky.push(el);
  }
  return { fixed, sticky };
}

async function stitch(signal: AbortSignal, progress: (message: string) => void) {
  const { scrollX: startX, scrollY: startY, innerWidth: vw, innerHeight: vh } = window;
  const url = location.href;
  const doc = document.scrollingElement || document.documentElement;
  const width = doc.clientWidth, height = doc.clientHeight, length = doc.scrollHeight;
  if (!width || !height || doc.scrollWidth > width + 1) throw new Error('页面过宽或视口不可用，请改用框选截图');
  // 每张最多拼三屏，限制无限滚动及极长页面的时间和内存。仅按授权时已加载的长度截图。
  const total = Math.ceil(length / height);
  const perPart = Math.min(3, Math.max(2, Math.ceil(total / MAX_VISUALS)));
  if (total > MAX_VISUALS * perPart) throw new Error('整页超过 ' + MAX_VISUALS * perPart + ' 屏，请改用局部截图');
  const parts = Math.ceil(total / perPart);
  const undo: Array<() => void> = [];
  const results: VisualData[] = [];
  let bytes = 0;
  const { fixed, sticky } = floatingElements();
  try {
    for (const el of sticky) {
      undo.push(override(el.style, 'position', 'relative'));
      for (const edge of ['top', 'bottom', 'left', 'right']) undo.push(override(el.style, edge, 'auto'));
    }
    for (let i = 0; i < parts; i++) {
      const start = i * height * perPart;
      const partHeight = Math.min(length - start, height * perPart);
      const scale = Math.min(devicePixelRatio, 1920 / Math.max(width, partHeight));
      const canvas = new OffscreenCanvas(Math.round(width * scale), Math.round(partHeight * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('浏览器无法拼接整页截图');
      ctx.imageSmoothingQuality = 'high';
      for (let pos = start; pos < start + partHeight; pos += height) {
        signal.throwIfAborted();
        progress('正在截取整页 ' + (pos / height + 1) + ' / ' + total);
        if (pos === height) for (const el of fixed) undo.push(override(el.style, 'opacity', '0'));
        window.scrollTo({ left: 0, top: pos, behavior: 'instant' });
        // 给懒加载资源和浏览器合成留出时间，避免连续触发每秒两次的截屏上限。
        await untilAbort(signal, new Promise(resolve => setTimeout(resolve, pos ? 550 : 180)));
        const y = window.scrollY;
        const take = Math.min(height, length - pos);
        const valid = () => url === location.href && !document.hidden && permissionHost()?.isConnected &&
          vw === innerWidth && vh === innerHeight && width === doc.clientWidth && height === doc.clientHeight &&
          Math.abs(scrollX) < 1 && Math.abs(scrollY - y) < 1 && Math.abs(y - Math.min(pos, length - height)) < 1;
        if (!valid()) throw new Error('网页或滚动位置已变化，无法准确拼接');
        const bitmap = await createImageBitmap(await asBlob(await screen(signal)));
        try {
          signal.throwIfAborted();
          if (!valid()) throw new Error('网页或滚动位置已变化，无法准确拼接');
          const top = Math.round((pos - start) * scale);
          const bottom = Math.round((pos - start + take) * scale);
          ctx.drawImage(bitmap, 0, Math.max(0, pos - y) * bitmap.height / vh, width * bitmap.width / vw,
            take * bitmap.height / vh, 0, top, canvas.width, bottom - top);
        } finally { bitmap.close(); }
      }
      const label = '整页截图 ' + (i + 1) + '/' + parts;
      const data = await untilAbort(signal, canvas.convertToBlob().then(blob => encodeVisual(blob, label)));
      bytes += data.dataUrl.length;
      if (bytes > 8 * 1024 * 1024) throw new Error('整页截图超过传输限制，请改用局部截图');
      results.push(data);
    }
    return results;
  } finally {
    for (const restore of undo.reverse()) restore();
    window.scrollTo({ left: startX, top: startY, behavior: 'instant' });
  }
}

async function capture(target: VisualTarget, signal: AbortSignal): Promise<VisualData[]> {
  if (target.type === 'page') {
    return withScrollPermission(signal, '允许自动滚动并将整页截图发给模型？结束后将回到原位。', stitch);
  }
  if (target.type === 'viewport') return [await cropScreen(signal, '当前可见网页')];
  if (target.type === 'region') {
    if (!target.rect) throw new Error('缺少截图区域');
    return [await cropScreen(signal, '网页局部截图', target.rect)];
  }
  const el = target.id && getVisualElement(target.id);
  if (!el) throw new Error('目标已失效，请重新获取网页视觉目录');
  const type = kind(el);
  if (!type || type !== target.type) throw new Error('目标类型与目录不符，请重新获取目录');
  let label = describe(el, type);
  if (type === 'image') {
    try {
      const image = await getVisualImage(target.id!);
      signal.throwIfAborted();
      return [await encodeVisual(image, label)];
    } catch (error) {
      signal.throwIfAborted();
      label = '原图无法读取，改用截图 · ' + label;
      const { rect } = visiblePart(el);
      if (!rect.width || !rect.height) {
        throw new Error((error instanceof Error ? error.message : '图片无法读取') + '，请滚动到图片后重试');
      }
    }
  }
  signal.throwIfAborted();
  if (!el.isConnected || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    throw new Error('目标已不可见，请重新获取目录');
  const { rect, partial } = visiblePart(el);
  if (partial || type === 'document' || el.localName === 'iframe') label = '仅当前可见部分 · ' + label;
  return [await cropScreen(signal, label, rect)];
}

export async function capturePageVisual(target: VisualTarget, signal: AbortSignal): Promise<VisualData[]> {
  signal.throwIfAborted();
  if (target.type === 'page') return capture(target, signal);
  return untilAbort(signal, capture(target, signal));
}
