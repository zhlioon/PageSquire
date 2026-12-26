import { VISUAL_LIMIT, VISUAL_TTL, blobUrlData, type VisualData, type VisualRef } from '../shared/visual';
import type { ChatMessage, QueueState, Session } from '../shared/types';
import type { SessionDraft } from '../shared/drafts';

// 二进制与索引分开，检查容量、过期和 LRU 时不读图片本身。
interface Entry { id: string; bytes: number; used: number; order?: number }
// 同一毫秒的访问仍按事务顺序淘汰；旧索引没有 order，兼容按 0 排序。
let order = 0;
let opening: Promise<IDBDatabase> | undefined;
function open(): Promise<IDBDatabase> {
  return opening ??= new Promise((resolve, reject) => {
    const r = indexedDB.open('ps-visuals', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('images');
      r.result.createObjectStore('entries', { keyPath: 'id' });
    };
    r.onerror = () => { opening = undefined; reject(r.error); };
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      resolve(db);
    };
  });
}

function read<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function write<T>(work: (entries: IDBObjectStore, images: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await open();
  const tx = db.transaction(['entries', 'images'], 'readwrite');
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('图片缓存写入失败'));
  });
  try {
    const value = await work(tx.objectStore('entries'), tx.objectStore('images'));
    await done;
    return value;
  } catch (e) {
    try { tx.abort(); } catch { /* 已取消 */ }
    await done.catch(() => {});
    throw e;
  }
}

export function pruneVisuals(clear = false, insert?: { id: string; blob: Blob }): Promise<number> {
  return write(async (entries, images) => {
    if (clear) { entries.clear(); images.clear(); return 0; }
    const list: Entry[] = await read(entries.getAll());
    const now = Date.now();
    const fresh = list.filter(e => e.id !== insert?.id);
    let bytes = insert?.blob.size ?? 0;
    if (bytes > VISUAL_LIMIT) throw new Error('图片超过缓存容量');
    for (const e of fresh) bytes += e.bytes;
    // 从最旧的开始逐张淘汰，不能为了填满剩余容量而越过较新的大图保留旧图。
    fresh.sort((a, b) => a.used - b.used || (a.order ?? 0) - (b.order ?? 0));
    for (const e of fresh) {
      if (now - e.used < VISUAL_TTL && bytes <= VISUAL_LIMIT) break;
      entries.delete(e.id);
      images.delete(e.id);
      bytes -= e.bytes;
    }
    if (insert) {
      const { id, blob } = insert;
      entries.put({ id, used: now, order: ++order, bytes: blob.size });
      images.put(blob, id);
    }
    return bytes;
  });
}

export async function cacheVisual(data: VisualData): Promise<VisualRef> {
  const { width, height, dataUrl, label, time } = data;
  if (typeof dataUrl !== 'string' || dataUrl.length > 4 * 1024 * 1024 ||
      !/^data:image\/(?:png|webp|jpeg);base64,/.test(dataUrl) ||
      ![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= 1920)) throw new Error('无法保存图片，请缩小选区');
  const blob = await (await fetch(dataUrl)).blob();
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  const id = Array.from(new Uint8Array(hash), v => v.toString(16).padStart(2, '0')).join('');
  await pruneVisuals(false, { id, blob });
  return { id, label: label.slice(0, 180), width, height, ...(Number.isFinite(time) ? { time } : {}) };
}

export async function readVisual(id: string, touch = true): Promise<string> {
  const blob = await write(async (entries, images) => {
    const e: Entry | undefined = await read(entries.get(id));
    if (!e) return;
    if (Date.now() - e.used >= VISUAL_TTL) { entries.delete(id); images.delete(id); return; }
    if (touch) entries.put({ ...e, used: Date.now(), order: ++order });
    return read<Blob | undefined>(images.get(id));
  });
  if (!blob) throw new Error('图片已过期或被清除，请重新添加');
  return blobUrlData(blob);
}

const ownerKey = /^ps\.[sqd]\./;
function references(key: string, value: unknown): Set<string> {
  const ids = new Set<string>();
  if (!value) return ids;
  const add = (m?: Pick<ChatMessage, 'images'>) => {
    if (Array.isArray(m?.images)) for (const ref of m.images) if (typeof ref?.id === 'string') ids.add(ref.id);
  };
  if (key.startsWith('ps.d.')) add(value as SessionDraft);
  if (key.startsWith('ps.s.')) {
    const rows = (value as Session).messages;
    if (Array.isArray(rows)) rows.forEach(add);
  }
  if (key.startsWith('ps.q.')) {
    const items = (value as QueueState).items;
    if (Array.isArray(items)) for (const item of items) add(item?.msg);
  }
  return ids;
}

// SW 冷启动后首次确需删除时才初始化。只保存图片 id 与持有它的键，不保留会话内容。
const owners = new Map<string, Set<string>>();
let initialized: Promise<void> | undefined;
let changedDuringLoad: Set<string> | undefined;

function retain(key: string, ids: Set<string>) {
  for (const id of ids) {
    let keys = owners.get(id);
    if (!keys) owners.set(id, keys = new Set());
    keys.add(key);
  }
}

async function loadOwners() {
  const changed = changedDuringLoad = new Set<string>();
  const local = chrome.storage.local;
  async function load(keys: string[] | null) {
    const rows = await local.get(keys);
    for (const [key, value] of Object.entries(rows)) {
      // 异步读取期间收到变更，以 onChanged 的最新值为准。
      if (ownerKey.test(key) && !changed.has(key)) retain(key, references(key, value));
    }
  }
  try {
    if (typeof local.getKeys !== 'function') return await load(null); // Chrome 116 无 getKeys
    const keys = (await local.getKeys()).filter(key => ownerKey.test(key));
    for (let i = 0; i < keys.length; i += 48) await load(keys.slice(i, i + 48));
  } finally {
    changedDuringLoad = undefined;
  }
}

/** 删除会话、截断历史或取消排队时，仅清除已失去全部引用的内容。 */
export async function releaseUnused(changes: Record<string, chrome.storage.StorageChange>) {
  const ids = new Set<string>();
  for (const [key, { oldValue, newValue }] of Object.entries(changes)) {
    if (!ownerKey.test(key) || (!oldValue && !initialized)) continue;
    const keep = references(key, newValue);
    for (const id of references(key, oldValue)) {
      if (keep.has(id)) continue;
      const keys = owners.get(id);
      keys?.delete(key);
      if (!keys?.size) {
        owners.delete(id);
        ids.add(id);
      }
    }
    if (initialized) {
      changedDuringLoad?.add(key);
      retain(key, keep);
    }
  }
  if (!ids.size) return;
  await (initialized ??= loadOwners().catch(error => {
    owners.clear();
    initialized = undefined;
    throw error;
  }));
  if ([...ids].every(id => owners.has(id))) return;
  await write(async (entries, images) => {
    // 等前序 IDB 写事务结束，再核对其间新增的草稿、会话或队列引用。
    await read(entries.count());
    for (const id of ids) if (!owners.has(id)) { entries.delete(id); images.delete(id); }
  });
}
