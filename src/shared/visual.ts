/** 跨扩展边界只传压缩图。会话、队列、草稿只持有引用。 */
export interface VisualRect { x: number; y: number; width: number; height: number }
export interface VisualItem {
  id: string;
  type: 'image' | 'video' | 'element' | 'gif' | 'document';
  label: string;
  width: number;
  height: number;
  time?: number;
}
export interface VisualTarget {
  type: VisualItem['type'] | 'viewport' | 'region' | 'page' | 'history';
  id?: string;
  rect?: VisualRect;
  times?: number[];
}
export interface VisualRef {
  id: string;
  label: string;
  width: number;
  height: number;
  time?: number;
  annotation?: string;
  restricted?: boolean;
}
export interface VisualData extends Omit<VisualRef, 'id' | 'annotation' | 'restricted'> { dataUrl: string }
export const MAX_VISUALS = 6;
export const VISUAL_LIMIT = 200 * 1024 * 1024;
export const VISUAL_TTL = 30 * 86400_000;

export async function blobUrlData(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function encodeVisual(blob: Blob, label: string, rect?: VisualRect): Promise<VisualData> {
  if (blob.size > 32 * 1024 * 1024) throw new Error('图片超过 32 MB，请先裁剪');
  const source = await createImageBitmap(blob);
  try {
    const r = rect ?? { x: 0, y: 0, width: source.width, height: source.height };
    if (![r.x, r.y, r.width, r.height].every(Number.isFinite) || Math.min(r.width, r.height) <= 0 ||
        r.x < 0 || r.y < 0 || r.x >= source.width || r.y >= source.height) throw new Error('选区无效，请重新框选');
    const w = Math.min(source.width - r.x, r.width), h = Math.min(source.height - r.y, r.height);
    for (const edge of [1920, 1440, 1024]) {
      const scale = Math.min(1, edge / Math.max(w, h));
      const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法处理这张图片');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, r.x, r.y, w, h, 0, 0, width, height);
      const result = await canvas.convertToBlob({ type: 'image/webp', quality: edge === 1920 ? .9 : .82 });
      if (result.size <= 2 * 1024 * 1024) {
        return { label: label.slice(0, 180), width, height, dataUrl: await blobUrlData(result) };
      }
    }
    throw new Error('图片过大，请缩小选区');
  } finally { source.close(); }
}

export async function saveVisual(data: VisualData): Promise<VisualRef> {
  const r = await chrome.runtime.sendMessage({ type: 'visual.save', data });
  if (!r?.ok) throw new Error(r?.error || '图片保存失败');
  return r.ref;
}
export async function loadVisual(id: string): Promise<string> {
  const r = await chrome.runtime.sendMessage({ type: 'visual.load', id });
  if (!r?.ok) throw new Error(r?.error || '图片已过期，请重新添加');
  return r.dataUrl;
}
