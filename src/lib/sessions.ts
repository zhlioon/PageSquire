// 会话 CRUD（供浮窗使用；全部立即落盘 chrome.storage.local）
import type { PageStamp, Session } from '../shared/types';
import {
  getSessions,
  setSessions,
  getActiveSessionId,
  setActiveSessionId,
} from '../shared/storage';
import { uid, localDateTime } from '../shared/util';

/** 按更新时间倒序列出；顺带清扫残留的空占位消息（页面中途关闭等场景遗留） */
export async function listSessions(): Promise<Session[]> {
  const map = await getSessions();
  let dirty = false;
  for (const s of Object.values(map)) {
    const cleaned = s.messages.filter((m) => !(m.role === 'assistant' && !m.content && !m.error));
    if (cleaned.length !== s.messages.length) {
      s.messages = cleaned;
      dirty = true;
    }
  }
  if (dirty) await setSessions(map);
  return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 新建会话（自动命名 = 来源页面标题 + 时间）；顺带清理无消息的空会话 */
export async function createSession(stamp: PageStamp): Promise<Session> {
  const map = await getSessions();
  for (const [id, s] of Object.entries(map)) {
    if (s.messages.length === 0) delete map[id];
  }
  const now = Date.now();
  const s: Session = {
    id: uid('s_'),
    title: `${stamp.title} · ${localDateTime(now).slice(5)}`,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  map[s.id] = s;
  await setSessions(map);
  await setActiveSessionId(s.id);
  return s;
}

export async function getSession(id: string): Promise<Session | null> {
  const map = await getSessions();
  return map[id] ?? null;
}

/** 追加消息并落盘 */
export async function appendMessage(sessionId: string, msg: Session['messages'][number]): Promise<Session | null> {
  const map = await getSessions();
  const s = map[sessionId];
  if (!s) return null;
  s.messages.push(msg);
  s.updatedAt = Date.now();
  await setSessions(map);
  return s;
}

/** 按 mid 替换指定占位消息（找不到时追加），避免跨标签页覆盖他人消息 */
export async function replaceMessageByMid(
  sessionId: string,
  mid: string,
  msg: Session['messages'][number],
): Promise<Session | null> {
  const map = await getSessions();
  const s = map[sessionId];
  if (!s) return null;
  const idx = s.messages.findIndex((m) => m.mid === mid);
  if (idx >= 0) s.messages[idx] = msg;
  else s.messages.push(msg);
  s.updatedAt = Date.now();
  await setSessions(map);
  return s;
}

export async function deleteSession(id: string): Promise<void> {
  const map = await getSessions();
  delete map[id];
  await setSessions(map);
  if ((await getActiveSessionId()) === id) {
    const rest = Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt);
    await setActiveSessionId(rest[0]?.id);
  }
}

export async function renameSession(id: string, title: string): Promise<void> {
  const map = await getSessions();
  const s = map[id];
  if (!s) return;
  s.title = title;
  await setSessions(map);
}

/** 按保留天数清理过期会话；返回被删除的 id 列表 */
export async function pruneExpiredSessions(retentionDays: number): Promise<string[]> {
  const days = Number(retentionDays);
  if (!Number.isFinite(days) || days <= 0) return [];
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const map = await getSessions();
  const removed: string[] = [];
  for (const [id, s] of Object.entries(map)) {
    if (s.updatedAt < cutoff) {
      delete map[id];
      removed.push(id);
    }
  }
  if (removed.length > 0) {
    await setSessions(map);
    const active = await getActiveSessionId();
    if (active && removed.includes(active)) {
      const rest = Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt);
      await setActiveSessionId(rest[0]?.id);
    }
  }
  return removed;
}
