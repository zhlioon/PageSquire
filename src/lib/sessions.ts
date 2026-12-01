// 会话 CRUD（供浮窗使用；全部立即落盘 chrome.storage.local）
// R5 起会话为记录级键（ps.s.<id> + ps.sessions 索引）：写操作只碰目标会话自己的键，
// 不同标签页并发操作不同会话互不覆盖；消息追加/回写不再整表读改写。
import type { ChatMessage, NoteCardData, PageStamp, Session, SessionSubtitleSource } from '../shared/types';
import {
  getSessions,
  getSessionRecord,
  putSessionRecord,
  deleteSessionRecord,
  getActiveSessionId,
  setActiveSessionId,
} from '../shared/storage';
import { uid, localDateTime } from '../shared/util';

/** 按更新时间倒序列出；顺带清扫残留的空占位消息（页面中途关闭等场景遗留） */
export async function listSessions(): Promise<Session[]> {
  const map = await getSessions();
  const list = Object.values(map);
  for (const s of list) {
    const cleaned = s.messages.filter(
      (m) => !(m.role === 'assistant' && !m.content && !m.note && !m.error && !m.incomplete),
    );
    if (cleaned.length !== s.messages.length) {
      await putSessionRecord({ ...s, messages: cleaned }); // 只写该会话记录
    }
  }
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 新建会话（自动命名 = 来源页面标题 + 时间）；顺带清理无消息的空会话（已引入字幕的除外） */
export async function createSession(stamp: PageStamp): Promise<Session> {
  const map = await getSessions();
  for (const s of Object.values(map)) {
    if (s.messages.length === 0 && !s.subtitleSource) await deleteSessionRecord(s.id);
  }
  const now = Date.now();
  const s: Session = {
    id: uid('s_'),
    title: `${stamp.title} · ${localDateTime(now).slice(5)}`,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  await putSessionRecord(s);
  await setActiveSessionId(s.id);
  return s;
}

export async function getSession(id: string): Promise<Session | null> {
  return getSessionRecord(id);
}

/** 追加消息并落盘（只写该会话记录键） */
export async function appendMessage(sessionId: string, msg: Session['messages'][number]): Promise<Session | null> {
  const s = await getSessionRecord(sessionId);
  if (!s) return null;
  const next = { ...s, messages: [...s.messages, msg], updatedAt: Date.now() };
  await putSessionRecord(next);
  return next;
}

/** 按 mid 替换指定占位消息（找不到时追加），只写该会话记录键 */
export async function replaceMessageByMid(
  sessionId: string,
  mid: string,
  msg: Session['messages'][number],
): Promise<Session | null> {
  const s = await getSessionRecord(sessionId);
  if (!s) return null;
  const idx = s.messages.findIndex((m) => m.mid === mid);
  const messages = [...s.messages];
  if (idx >= 0) messages[idx] = msg;
  else messages.push(msg);
  const next = { ...s, messages, updatedAt: Date.now() };
  await putSessionRecord(next);
  return next;
}

export async function deleteSession(id: string): Promise<void> {
  await deleteSessionRecord(id);
  if ((await getActiveSessionId()) === id) {
    const rest = Object.values(await getSessions()).sort((a, b) => b.updatedAt - a.updatedAt);
    await setActiveSessionId(rest[0]?.id);
  }
}

export async function renameSession(id: string, title: string): Promise<void> {
  const s = await getSessionRecord(id);
  if (!s) return;
  await putSessionRecord({ ...s, title });
}

/** C2 固定来源：把归一化 URL 加入/移出会话的 pinnedSources（随会话记录持久化） */
export async function setSourcePinned(
  sessionId: string,
  sourceKey: string,
  pinned: boolean,
): Promise<Session | null> {
  const s = await getSessionRecord(sessionId);
  if (!s) return null;
  const cur = new Set(s.pinnedSources ?? []);
  if (pinned) cur.add(sourceKey);
  else cur.delete(sourceKey);
  const next = { ...s, pinnedSources: [...cur] };
  await putSessionRecord(next);
  return next;
}

/** C5 引入视频字幕：写入/替换会话的字幕源（换视频重新引入即覆盖；随会话记录持久化） */
export async function setSessionSubtitle(
  sessionId: string,
  source: SessionSubtitleSource,
): Promise<Session | null> {
  const s = await getSessionRecord(sessionId);
  if (!s) return null;
  const next = { ...s, subtitleSource: source, updatedAt: Date.now() };
  await putSessionRecord(next);
  return next;
}

/** 原位编辑+重生成（方案b）：截断该用户消息之后的全部内容，替换文本（保留原邮戳），
 *  追加新的助手占位（新 mid）——由调用方接续流式生成。返回 null=会话已变化/下标失效。 */
export async function editUserMessageAndRegenerate(
  sessionId: string,
  index: number,
  newText: string,
): Promise<{ session: Session; mid: string } | null> {
  const s = await getSessionRecord(sessionId);
  if (!s) return null;
  const target = s.messages[index];
  if (!target || target.role !== 'user') return null;
  const mid = uid('m_');
  const edited: Session['messages'][number] = { ...target, content: newText, ts: Date.now() };
  const messages: Session['messages'] = [
    ...s.messages.slice(0, index),
    edited,
    { role: 'assistant', content: '', ts: Date.now(), mid },
  ];
  const next = { ...s, messages, updatedAt: Date.now() };
  await putSessionRecord(next);
  return { session: next, mid };
}

/** T3 归档标识持久化：按 mid 回写消息 archived（taskId 入队时写入；notePath 确认写入成功后回填） */
export async function markMessageArchived(
  sessionId: string,
  mid: string,
  archived: { taskId: string; notePath?: string },
): Promise<Session | null> {
  const s = await getSessionRecord(sessionId);
  if (!s) return null;
  const messages = s.messages.map((m) =>
    m.role === 'assistant' && m.mid === mid ? { ...m, archived } : m,
  );
  const next = { ...s, messages, updatedAt: Date.now() };
  await putSessionRecord(next);
  return next;
}

/** 默认目标卡片定位（C1）：会话内全部带 note 的消息中 (note.editedAt ?? note.savedAt ?? 消息 ts) 最大者 */
export function findDefaultNoteCard(messages: ChatMessage[]): ChatMessage | null {
  let best: ChatMessage | null = null;
  let bestTs = -1;
  for (const m of messages) {
    if (!m.note) continue;
    const score = m.note.editedAt ?? m.note.savedAt ?? m.ts;
    if (score >= bestTs) {
      bestTs = score;
      best = m;
    }
  }
  return best;
}

/** 更新会话内指定笔记卡片（记录级写）：按 mid 合并 patch 到 m.note；找不到返回 null */
export async function updateNoteCard(
  sessionId: string,
  mid: string,
  patch: Partial<NoteCardData>,
): Promise<Session | null> {
  const s = await getSessionRecord(sessionId);
  if (!s) return null;
  let found = false;
  const messages = s.messages.map((m) => {
    if (m.mid === mid && m.note) {
      found = true;
      return { ...m, note: { ...m.note, ...patch } };
    }
    return m;
  });
  if (!found) return null;
  const next = { ...s, messages, updatedAt: Date.now() };
  await putSessionRecord(next);
  return next;
}

/** 按保留天数清理过期会话；返回被删除的 id 列表 */
export async function pruneExpiredSessions(retentionDays: number): Promise<string[]> {
  const days = Number(retentionDays);
  if (!Number.isFinite(days) || days <= 0) return [];
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const all = Object.values(await getSessions());
  const removed: string[] = [];
  for (const s of all) {
    if (s.updatedAt < cutoff) {
      await deleteSessionRecord(s.id);
      removed.push(s.id);
    }
  }
  if (removed.length > 0) {
    const active = await getActiveSessionId();
    if (active && removed.includes(active)) {
      const rest = Object.values(await getSessions()).sort((a, b) => b.updatedAt - a.updatedAt);
      await setActiveSessionId(rest[0]?.id);
    }
  }
  return removed;
}
