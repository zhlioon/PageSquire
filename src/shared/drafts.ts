// 按会话草稿存储层：直接读写 chrome.storage.local 的 ps.d.<sessionId> 键。
// 不同标签页/不同会话之间天然按独立键原子隔离；同一进程内按 sessionId 串行排队，
// 避免 composer 与 noteEdit 快速交替写入相互覆盖。
import { draftKey } from './constants';
import { readQuoteFollowups } from './quote-followups';
import type { QuoteFollowup } from './types';
import type { VisualRef } from './visual';

export interface NoteEditDraftData {
  title: string;
  body: string;
  sourceUrl: string;
  sourceType: 'bilibili' | 'web';
  date: string;
  tags: string;
}

export interface NoteEditDraftEntry {
  /** 卡片对应消息的 mid（优先按 mid 匹配，刷新/增删消息后更稳） */
  mid?: string;
  /** 兜底定位键（noteKeyOf） */
  noteKey: string;
  draft: NoteEditDraftData;
  updatedAt: number;
}

export interface SessionDraft {
  images?: VisualRef[];
  /** 对话输入框未发送草稿 */
  composer?: string;
  /** 与对话问题一起暂存的选段及逐段追问。 */
  quotes?: QuoteFollowup[];
  /** 当前会话内正在编辑且有未提交改动的笔记卡片草稿 */
  noteEdit?: NoteEditDraftEntry;
  updatedAt: number;
}

/** 进程内按 sessionId 维护的串行队列尾部，确保同会话读写严格按序执行 */
const sessionQueues = new Map<string, Promise<void>>();

function enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const prev = sessionQueues.get(sessionId) ?? Promise.resolve();
  const result = prev.then(task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  sessionQueues.set(sessionId, tail);
  tail.finally(() => {
    if (sessionQueues.get(sessionId) === tail) {
      sessionQueues.delete(sessionId);
    }
  });
  return result;
}

function getLocalStorage(): chrome.storage.LocalStorageArea | null {
  try {
    return typeof chrome !== 'undefined' && chrome?.storage?.local ? chrome.storage.local : null;
  } catch {
    return null;
  }
}

function normalizeNoteEdit(value: unknown): NoteEditDraftEntry | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const e = value as Partial<NoteEditDraftEntry>;
  if (typeof e.noteKey !== 'string' || !e.draft || typeof e.draft !== 'object') return undefined;
  const d = e.draft as Partial<NoteEditDraftData>;
  if (
    typeof d.title !== 'string' ||
    typeof d.body !== 'string' ||
    typeof d.sourceUrl !== 'string' ||
    (d.sourceType !== 'bilibili' && d.sourceType !== 'web') ||
    typeof d.date !== 'string' ||
    typeof d.tags !== 'string'
  ) {
    return undefined;
  }
  const entry: NoteEditDraftEntry = {
    noteKey: e.noteKey,
    draft: {
      title: d.title,
      body: d.body,
      sourceUrl: d.sourceUrl,
      sourceType: d.sourceType,
      date: d.date,
      tags: d.tags,
    },
    updatedAt: typeof e.updatedAt === 'number' ? e.updatedAt : 0,
  };
  if (typeof e.mid === 'string') entry.mid = e.mid;
  return entry;
}

function normalizeSessionDraft(value: unknown): SessionDraft | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<SessionDraft>;
  const composer =
    typeof raw.composer === 'string' && raw.composer.length > 0 ? raw.composer : undefined;
  const noteEdit = normalizeNoteEdit(raw.noteEdit);
  const quotes = readQuoteFollowups(raw.quotes);
  const images = Array.isArray(raw.images) ? raw.images.filter(i => i && typeof i.id === 'string' && typeof i.label === 'string') : [];
  if (composer === undefined && noteEdit === undefined && !quotes.length && !images.length) return null;
  const draft: SessionDraft = {
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
  if (composer !== undefined) draft.composer = composer;
  if (quotes.length) draft.quotes = quotes;
  if (images.length) draft.images = images;
  if (noteEdit !== undefined) draft.noteEdit = noteEdit;
  return draft;
}

async function readDraftRaw(
  storage: chrome.storage.LocalStorageArea,
  key: string,
): Promise<SessionDraft | null> {
  const bag = await storage.get(key);
  const raw = bag && typeof bag === 'object' ? (bag as Record<string, unknown>)[key] : undefined;
  return normalizeSessionDraft(raw);
}

/** 读取单会话草稿；全部为空时返回 null。 */
export function getSessionDraft(sessionId: string): Promise<SessionDraft | null> {
  if (!sessionId) return Promise.resolve(null);
  return enqueue(sessionId, async () => {
    const storage = getLocalStorage();
    if (!storage) return null;
    try {
      return await readDraftRaw(storage, draftKey(sessionId));
    } catch {
      return null;
    }
  });
}

/** 将输入框正文与选段一起写入。旧调用者省略选段时沿用已有选段。 */
export function setComposerDraft(sessionId: string, text: string, quotes?: QuoteFollowup[], images?: VisualRef[]): Promise<void> {
  if (!sessionId) return Promise.resolve();
  return enqueue(sessionId, async () => {
    const storage = getLocalStorage();
    if (!storage) return;
    try {
      const key = draftKey(sessionId);
      const next: SessionDraft = { ...await readDraftRaw(storage, key), updatedAt: Date.now() };
      if (text.length) next.composer = text;
      else delete next.composer;
      if (quotes !== undefined) {
        if (quotes.length) next.quotes = quotes;
        else delete next.quotes;
      }
      if (images !== undefined) {
        if (images.length) next.images = images;
        else delete next.images;
      }
      if (next.composer || next.quotes?.length || next.images?.length || next.noteEdit) await storage.set({ [key]: next });
      else await storage.remove(key);
    } catch {
      // 存储不可用或异常时安全降级，不阻塞 UI
    }
  });
}

/** 写入或清空单会话笔记卡片编辑草稿。清空且无 composer 时直接移除存储键。 */
export function setNoteEditDraft(
  sessionId: string,
  entry: Omit<NoteEditDraftEntry, 'updatedAt'> | null,
): Promise<void> {
  if (!sessionId) return Promise.resolve();
  return enqueue(sessionId, async () => {
    const storage = getLocalStorage();
    if (!storage) return;
    try {
      const key = draftKey(sessionId);
      const cur = await readDraftRaw(storage, key);
      if (entry !== null) {
        const now = Date.now();
        const noteEdit: NoteEditDraftEntry = {
          noteKey: entry.noteKey,
          draft: { ...entry.draft },
          updatedAt: now,
        };
        if (entry.mid !== undefined) noteEdit.mid = entry.mid;
        const next: SessionDraft = {
          ...(cur ?? {}),
          noteEdit,
          updatedAt: now,
        };
        await storage.set({ [key]: next });
      } else if (!cur?.composer && !cur?.quotes?.length && !cur?.images?.length) {
        await storage.remove(key);
      } else {
        const next: SessionDraft = { ...cur, updatedAt: Date.now() };
        delete next.noteEdit;
        await storage.set({ [key]: next });
      }
    } catch {
      // 存储不可用或异常时安全降级，不阻塞 UI
    }
  });
}

/** 删除指定会话的草稿键（供删除会话或过期清理时清理孤儿草稿）。 */
export function deleteSessionDraft(sessionId: string): Promise<void> {
  if (!sessionId) return Promise.resolve();
  return enqueue(sessionId, async () => {
    const storage = getLocalStorage();
    if (!storage) return;
    try {
      await storage.remove(draftKey(sessionId));
    } catch {
      // 存储不可用或异常时安全降级，不阻塞 UI
    }
  });
}
