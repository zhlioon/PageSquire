import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '../shared/ui/Icon';
import { encodeVisual, loadVisual, saveVisual, type VisualRef } from '../shared/visual';

/** 保持图片字节在独立的封闭根中。宿主页面可访问浮窗的开放根，不能将截图 URL 放到其属性上。 */
export function VisualImage({ src, alt, fit = 'contain' }: {
  src: string; alt: string; fit?: 'cover' | 'contain' | 'fill';
}) {
  const holder = useRef<HTMLSpanElement>(null);
  const img = useRef<HTMLImageElement>();
  useLayoutEffect(() => {
    if (!img.current) {
      const el = new Image();
      el.draggable = false;
      el.style.cssText = 'display:block;width:100%;height:100%';
      holder.current!.attachShadow({ mode: 'closed' }).appendChild(el);
      img.current = el;
    }
    img.current.style.objectFit = fit;
    img.current.alt = alt;
    img.current.src = src;
  }, [src, alt, fit]);
  return <span ref={holder} class="visual-image" />;
}

function CachedImage({ image, large = false }: { image: VisualRef; large?: boolean }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let alive = true;
    loadVisual(image.id).then(data => {
      if (alive) setSrc(data);
    }, () => {
      if (alive) setSrc('');
    });
    return () => { alive = false; };
  }, [image.id]);
  if (!src) return <span class="visual-missing">{src === '' ? '已失效' : '加载中'}</span>;
  return <VisualImage src={src} alt={image.label} fit={large ? 'contain' : 'cover'} />;
}

export function VisualImages({ images, onChange, onReturn }: {
  images?: VisualRef[]; onChange?: (images: VisualRef[]) => void; onReturn?: () => void;
}) {
  const [index, select] = useState(-1);
  const dialog = useRef<HTMLDialogElement>(null);
  const item = images?.[index];
  useLayoutEffect(() => {
    if (index >= 0 && dialog.current) {
      dialog.current.showModal();
      dialog.current.querySelector('textarea')?.focus({ preventScroll: true });
    }
  }, [index]);
  if (!images?.length) return null;

  function close() {
    dialog.current?.close();
    select(-1);
    onReturn?.();
  }

  return (
    <div class={onChange ? 'visual-list' : 'visual-list sent'}>
      {images.map((image, i) => (
        <div class="visual-item" key={image.id + ':' + i}>
          <button type="button" class="visual-thumb" data-testid="visual-thumb"
            aria-label={`${onChange ? '查看或注释' : '查看'}图 ${i + 1}`}
            title={`图 ${i + 1} · ${image.annotation || image.label}${onChange ? ' · 点击编辑注释' : ''}`}
            onClick={() => select(i)}>
            <CachedImage image={image} />
            <span class="visual-number">{i + 1}</span>
            {onChange && image.annotation?.trim() && <Icon name="edit" />}
          </button>
          {onChange ? (
            <button type="button" class="visual-remove icon-button" title={`移除图 ${i + 1}`}
              aria-label={`移除图 ${i + 1}`} onClick={() => {
                onChange(images.filter((_, index) => index !== i));
                onReturn?.();
              }}>
              <Icon name="close" />
            </button>
          ) : image.annotation && <span class="visual-sent-note">{image.annotation}</span>}
        </div>
      ))}
      {item && (
        <dialog ref={dialog} class="visual-preview" aria-label={`图 ${index + 1} 预览`}
          onCancel={e => { e.preventDefault(); close(); }}>
          <div class="visual-tools">
            <span>图 {index + 1} · {item.label} · {item.width} × {item.height}</span>
            <button type="button" class="icon-button" title="关闭" aria-label="关闭图片预览" onClick={close}><Icon name="close" /></button>
          </div>
          <CachedImage key={item.id} image={item} large />
          {onChange ? (
            <div class="visual-tools">
              <textarea class="field" rows={2} aria-label={`图 ${index + 1} 注释`}
                placeholder="添加注释或问题（选填）" value={item.annotation ?? ''}
                onInput={e => onChange(images.map((image, i) => i === index
                  ? { ...image, annotation: e.currentTarget.value } : image))}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    close();
                  }
                }} />
              <button type="button" class="primary" onClick={close}>完成</button>
            </div>
          ) : item.annotation && <span class="visual-sent-note">{item.annotation}</span>}
        </dialog>
      )}
    </div>
  );
}

// 拖放数据必须在 drop 事件同步读取。网页图片（含 Edge 的 HTML + URI、无 File）
// 只解析惰性模板中的图片地址，绝不把拖入的 HTML 放到文档中或把任意文本当链接。
type Source = File | string;
export function visualSources(data: DataTransfer, drop: boolean): Source[] {
  const files = Array.from(data.files).filter(file => !file.type || file.type.startsWith('image/'));
  if (files.length) return files;
  if (!drop && data.getData('text/plain')) return [];
  const html = data.getData('text/html');
  const template = document.createElement('template');
  template.innerHTML = html;
  const src = template.content.querySelector('img')?.getAttribute('src');
  const uri = data.getData('text/uri-list').split(/\r?\n/).find(s => s && !s.startsWith('#'));
  const image = src || (drop && uri && /(?:\.(?:avif|gif|webp|jpe?g|png|bmp)(?:[?#]|$)|^data:image\/|^blob:)/i.test(uri) ? uri : '');
  if (!image) return [];
  try {
    const url = new URL(image, document.baseURI);
    if (/^https?:$/.test(url.protocol) || url.protocol === 'blob:' || /^data:image\//i.test(url.href)) return [url.href];
  } catch { /* 无效地址不触发请求 */ }
  return [];
}

export async function importVisual(source: Source): Promise<VisualRef> {
  let blob: Blob;
  if (typeof source !== 'string') {
    blob = source;
  } else {
    let src = source;
    if (/^https?:/.test(src)) {
      const res = await chrome.runtime.sendMessage({ type: 'visual.fetch', url: src });
      if (!res?.ok || !res.dataUrl) throw new Error(res?.error || '无法读取网页图片，请复制图片后粘贴。');
      src = res.dataUrl;
    }
    if (!/^(data:image\/|blob:)/i.test(src)) throw new Error('请拖入图片文件。');
    blob = await (await fetch(src)).blob();
  }
  const label = typeof source === 'string' ? '网页图片' : source.name || '图片';
  return saveVisual(await encodeVisual(blob, label));
}
