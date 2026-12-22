import type { FullReadTimings } from './feedback-full-read';

// 只缓存最近一个视频分 P 的首批接口结果。会话里的读取进度、摘要和用户问题都不在这里。
const SESSION_KEY = 'ps.feedback.preload';
const TTL_MS = 5 * 60_000;
const MAX_SIZE = 12 * 1024 * 1024;
const MAX_PAGES = 49; // view + 两类反馈各一批（各 24 次）

interface CacheRecord {
  key: string;
  expires: number;
  payload: string;
}

/** 缓存分页而非一份完整快照。预加载与用户读取各自运行原来的分页、过滤和断点逻辑，
 *  同一接口参数只做一次网络请求。用户需要的页还没开始时可以直接取，不等整个预加载。 */
export class FeedbackCache {
  readonly pages = new Map<string, unknown>();
  private readonly pending = new Map<string, { promise: Promise<unknown>; signal: AbortSignal }>();
  private size = 0;
  complete = false;

  constructor(readonly key: string, readonly expires = Date.now() + TTL_MS) {}

  private store(key: string, value: unknown) {
    if (this.pages.size >= MAX_PAGES || key.length > 4096) return;
    const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
    if (this.size + bytes > MAX_SIZE) return;
    this.size += bytes;
    this.pages.set(key, value);
  }

  async read<T>(url: string, signal: AbortSignal, load: () => Promise<T>, wait?: () => Promise<void>, scope = ''): Promise<T> {
    const parsed = new URL(url);
    parsed.searchParams.delete('wts');
    parsed.searchParams.delete('w_rid');
    const key = scope + parsed.pathname + parsed.search;
    signal.throwIfAborted();
    if (this.pages.has(key)) return this.pages.get(key) as T;
    const shared = this.pending.get(key);
    if (shared) {
      try {
        return await shared.promise as T;
      } catch (error) {
        // 换页取消预加载时，仍在进行的真实问题改为自行读取该页。
        if (signal.aborted || !shared.signal.aborted) throw error;
        return this.read(url, signal, load, wait, scope);
      }
    }
    const pending = (async () => {
      if (wait) await wait();
      signal.throwIfAborted();
      const value = await load();
      signal.throwIfAborted();
      this.store(key, value);
      return value;
    })();
    this.pending.set(key, { promise: pending, signal });
    try { return await pending; }
    finally { this.pending.delete(key); }
  }

  /** MV3 后台空闲约半分钟就可能被回收。仅将本次结果压缩到浏览器的临时内存区；
   *  超额或不可用时放弃跨唤醒复用，不影响正常读取。 */
  async save() {
    if (this.pages.size < 2) return;
    this.complete = true;
    if (!globalThis.chrome?.storage?.session) return;
    const data = new Blob([JSON.stringify([...this.pages])]).stream().pipeThrough(new CompressionStream('gzip'));
    const bytes = new Uint8Array(await new Response(data).arrayBuffer());
    if (bytes.length > 5 * 1024 * 1024 || this !== current) return;
    let raw = '';
    for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
    const record: CacheRecord = { key: this.key, expires: this.expires, payload: btoa(raw) };
    await chrome.storage.session.set({ [SESSION_KEY]: record });
  }

  static async restore(): Promise<FeedbackCache | undefined> {
    if (!globalThis.chrome?.storage?.session) return;
    const record = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as CacheRecord | undefined;
    if (!record) return;
    if (!(record.expires > Date.now())) {
      await chrome.storage.session.remove(SESSION_KEY);
      return;
    }
    const bytes = Uint8Array.from(atob(record.payload), c => c.charCodeAt(0));
    const data = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const cache = new FeedbackCache(record.key, record.expires);
    for (const [key, value] of await new Response(data).json()) cache.store(key, value);
    cache.complete = true;
    return cache;
  }
}

let current: FeedbackCache | undefined;
let restored: Promise<void> | undefined;

/** 仅预加载入口可建立缓存，普通读取默认按需执行。 */
export async function feedbackCache(key: string, create = false): Promise<FeedbackCache | undefined> {
  restored ??= FeedbackCache.restore().then(cache => { current = cache; }).catch(() => undefined);
  await restored;
  if (current && current.expires <= Date.now()) {
    current = undefined;
    void globalThis.chrome?.storage?.session?.remove(SESSION_KEY).catch(() => undefined);
  }
  if (create && current?.key !== key) current = new FeedbackCache(key);
  return current?.key === key ? current : undefined;
}

/** 预加载和普通读取都应遵循生产请求间隔。将常规间隔移到缓存未命中时，
 *  让已经读好的 24 页不再空等 24 × 200ms。限流退避仍在原处执行。 */
export function withCacheTiming(budget: { cache?: FeedbackCache; waitForMiss?: () => Promise<void> }, timings: FullReadTimings) {
  if (!budget.cache) return timings;
  return {
    ...timings,
    wait: async (ms: number) => {
      if (ms !== timings.requestGapMs) return timings.wait(ms);
      budget.waitForMiss = () => timings.wait(ms);
    },
  };
}
