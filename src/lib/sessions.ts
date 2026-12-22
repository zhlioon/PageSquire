// 会话 CRUD（供浮窗使用；全部立即落盘 chrome.storage.local）
// R5 起会话为记录级键（ps.s.<id> + ps.sessions 索引）：写操作只碰目标会话自己的键，
// 不同标签页并发操作不同会话互不覆盖；消息追加/回写不再整表读改写。
import type { ChatMessage, NoteCardData, PageSourceRecord, PageStamp, Session, SessionMaterials, SessionSubtitleSource } from '../shared/types';
import type { VideoFeedbackSnapshot } from '../shared/video-feedback';
import {
  deletePageSources,
  deleteSessionMaterials,
  getPageSources,
  getSearchOutputs,
  getSessionFeedback,
  getSessionMaterials,
  getSessions,
  getSessionRecord,
  getSubtitleSource,
  putPageSources,
  putSessionRecord,
  deleteSessionRecord,
  getActiveSessionId,
  setActiveSessionId,
  sessionRecordWrite,
  type PageSourceMap,
} from '../shared/storage';
import { feedbackKey, pagesKey, queueKey, searchTraceKey, subtitleKey } from '../shared/constants';
import { uid, localDateTime } from '../shared/util';
import { deleteSessionDraft } from '../shared/drafts';

/** 会话记录核心 + 最新材料：与后台 ChatStartSession 同构（材料在独立键，写完读出来拼回），
 *  调用方直接放进工具结果的 session 供下一轮请求组装，内存形状与搬迁前一致。 */
export type SessionWithMaterials = Pick<Session, 'messages' | 'pinnedSources'> & SessionMaterials;

// ---- 同会话写操作串行队列（按 sessionId 分桶，FIFO 串行；不同会话并行） ----
const sessionLocks = new Map<string, Promise<unknown>>();

export function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = sessionLocks.get(sessionId) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => fn());
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  sessionLocks.set(sessionId, tail);
  void tail.then(() => {
    if (sessionLocks.get(sessionId) === tail) {
      sessionLocks.delete(sessionId);
    }
  });
  return run;
}

/** 跨上下文写收口判断：扩展非 Service Worker 上下文（content/popup/offscreen）代理到 SW 排队；
 *  SW 与 Node 单测环境直接走本地 withSessionLock。 */
function shouldProxySessionWrite(): boolean {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
    return false;
  }
  const swCtor = (globalThis as { ServiceWorkerGlobalScope?: Function }).ServiceWorkerGlobalScope;
  if (typeof swCtor === 'function' && typeof self !== 'undefined' && self instanceof swCtor) {
    return false;
  }
  return true;
}

async function proxySessionOp<T>(op: string, payload: Record<string, unknown>): Promise<T> {
  const res = (await chrome.runtime.sendMessage({
    type: 'session.op',
    op,
    ...payload,
  })) as { ok?: boolean; result?: T; message?: string } | undefined;
  if (!res?.ok) {
    throw new Error(res?.message || `会话操作失败: ${op}`);
  }
  return res.result as T;
}

/** 清理单条会话中残留的空占位消息（走会话锁/SW 代理，避免裸写撞并发） */
export async function cleanSessionEmptyPlaceholders(sessionId: string): Promise<Session | null> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<Session | null>('cleanSessionEmptyPlaceholders', { sessionId });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return null;
    const cleaned = s.messages.filter(
      (m) => !(m.role === 'assistant' && !m.content && !m.note && !m.error && !m.incomplete),
    );
    if (cleaned.length === s.messages.length) return s;
    const next = { ...s, messages: cleaned };
    await putSessionRecord(next);
    return next;
  });
}

function hasNoteCardWithoutId(session: Session): boolean {
  return session.messages.some((message) => message.note && !message.mid);
}

/** 旧卡片按会话锁补齐永久 ID，保留原有消息顺序和会话更新时间。 */
export async function ensureNoteCardMessageIds(sessionId: string): Promise<Session | null> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<Session | null>('ensureNoteCardMessageIds', { sessionId });
  }
  return withSessionLock(sessionId, async () => {
    const session = await getSessionRecord(sessionId);
    if (!session || !hasNoteCardWithoutId(session)) return session;
    const messages = session.messages.map((message) =>
      message.note && !message.mid ? { ...message, mid: uid('m_') } : message,
    );
    const updated = { ...session, messages };
    await putSessionRecord(updated);
    return updated;
  });
}

/** 按更新时间倒序列出，并清扫空占位、补齐旧笔记卡片 ID。 */
export async function listSessions(): Promise<Session[]> {
  const map = await getSessions();
  const list = Object.values(map);
  for (let i = 0; i < list.length; i++) {
    const s = list[i]!;
    const hasEmpty = s.messages.some(
      (m) => m.role === 'assistant' && !m.content && !m.note && !m.error && !m.incomplete,
    );
    if (hasEmpty) {
      const updated = await cleanSessionEmptyPlaceholders(s.id);
      if (updated) list[i] = updated;
    }
    if (hasNoteCardWithoutId(list[i]!)) {
      const updated = await ensureNoteCardMessageIds(s.id);
      if (updated) list[i] = updated;
    }
  }
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 新建会话（自动命名 = 来源页面标题 + 时间）；顺带清理无消息的空会话（已引入字幕或
 *  已有弹幕快照的除外——材料在独立键，只在消息数为 0 时读材料键判断，列表读取不逐个读） */
export async function createSession(stamp: PageStamp): Promise<Session> {
  const map = await getSessions();
  for (const s of Object.values(map)) {
    if (s.messages.length === 0) {
      await deleteSessionIfEmpty(s.id);
    }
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

/** 读取会话并补齐旧卡片 ID。已经持有会话锁的调用方直接使用 getSessionRecord。 */
export async function getSession(id: string): Promise<Session | null> {
  const session = await getSessionRecord(id);
  return session && hasNoteCardWithoutId(session) ? ensureNoteCardMessageIds(id) : session;
}

/** 追加消息并落盘（只写该会话记录键） */
export async function appendMessage(sessionId: string, msg: Session['messages'][number]): Promise<Session | null> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<Session | null>('appendMessage', { sessionId, msg });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return null;
    const next = { ...s, messages: [...s.messages, msg], updatedAt: Date.now() };
    await putSessionRecord(next);
    return next;
  });
}

/** 追加用户消息并随写页面正文记录（R2：整页正文只入页面记录键 ps.pages.<id>，按归一化 URL
 *  存最新一份；消息上的 stamp.text 由调用方置空）。同一键同文本复用旧记录（沿用其概要等
 *  派生数据，常见追问路径零额外大对象写入），仅内容变化时替换。消息与记录一次原子 set 落盘。 */
export async function appendUserMessageWithPageSource(
  sessionId: string,
  msg: Session['messages'][number],
  record?: PageSourceRecord,
): Promise<Session | null> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<Session | null>('appendUserMessageWithPageSource', {
      sessionId,
      msg,
      ...(record ? { record } : {}),
    });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return null;
    let nextMap: PageSourceMap | undefined;
    if (record) {
      const cur = await getPageSources(sessionId);
      const prev = cur[record.key];
      if (!(prev && prev.text === record.text)) {
        nextMap = { ...cur, [record.key]: record };
      }
      // 同正文：页面键不动（零写入），消息照常追加
    }
    const next = { ...s, messages: [...s.messages, msg], updatedAt: Date.now() };
    if (nextMap) {
      // 会话已存在（索引必有该 id）：两个键一次原子写，避免消息落盘而正文丢失的中间态。
      // 会话记录走 sessionRecordWrite 同源载荷（剥旧内联材料字段，见 shared/storage）。
      const write = await sessionRecordWrite(next);
      write[pagesKey(sessionId)] = nextMap;
      await chrome.storage.local.set(write);
    } else {
      await putSessionRecord(next);
    }
    return next;
  });
}

/** 按 mid 替换指定占位消息（找不到时追加）。
 *  队列收尾挂钩（I7）：写入助手消息且替换的是空占位（流式收尾的正常形态），或占位已不在、
 *  本次按 mid 追加（占位被列表读取清掉后的后台接管落盘形态）时，若该 mid 命中队列在途项
 * （ps.q.<id> 的 inflight），则在同一次 set 里把 inflight 清掉——页面侧收尾与后台接管收尾
 *  两条路都经过这里。只在这类收尾形状的写入才读队列键（其余路径不多一次读）。 */
export async function replaceMessageByMid(
  sessionId: string,
  mid: string,
  msg: Session['messages'][number],
): Promise<Session | null> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<Session | null>('replaceMessageByMid', { sessionId, mid, msg });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return null;
    const idx = s.messages.findIndex((m) => m.mid === mid);
    const old = idx >= 0 ? s.messages[idx] : undefined;
    const messages = [...s.messages];
    if (idx >= 0) messages[idx] = msg;
    else messages.push(msg);
    const next = { ...s, messages, updatedAt: Date.now() };
    const finalizeShaped =
      msg.role === 'assistant' &&
      !!mid &&
      (idx < 0 ||
        (!!old && old.role === 'assistant' && !old.content && !old.note && !old.error && !old.incomplete));
    if (finalizeShaped) {
      const qk = queueKey(sessionId);
      const raw = (await chrome.storage.local.get(qk))[qk];
      // 轻量核对（不整键归一化，避免与 lib/chat-queue 相互依赖）：inflight.mid 命中才合并写
      const inflightMid =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as { inflight?: { mid?: unknown } }).inflight?.mid
          : undefined;
      if (inflightMid === mid) {
        const { inflight: _cleared, ...rest } = raw as Record<string, unknown>;
        const restItems = Array.isArray((rest as { items?: unknown }).items)
          ? (rest as { items: unknown[] }).items
          : [];
        const write = await sessionRecordWrite(next);
        if (restItems.length === 0) {
          // 清 inflight 后无待发送项：按队列不变量 paused 一并视为空 → 全空删键
          //（审查 R1 建议 4，与 lib/chat-queue 的 writeQueueState「全空删键」同口径；
          // 本文件不反向依赖该模块，故就地收敛，不把「空 items＋陈旧 paused」写回存储）
          await chrome.storage.local.set(write);
          await chrome.storage.local.remove(qk);
        } else {
          write[qk] = { ...rest, updatedAt: Date.now() };
          await chrome.storage.local.set(write);
        }
        return next;
      }
    }
    await putSessionRecord(next);
    return next;
  });
}

/** 锁内重新核对失败消息仍在末尾。与编辑重生成不同，不碰问题、引用、草稿和已有资料。 */
export async function retryFailedReply(sessionId: string, failedMid: string): Promise<{ session: Session; mid: string } | null> {
  if (shouldProxySessionWrite()) return proxySessionOp('retryFailedReply', { sessionId, failedMid });
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s || !failedMid || s.messages.at(-2)?.role !== 'user') return null;
    const failed = s.messages.at(-1);
    if (!failed?.error || failed.role !== 'assistant' || failed.mid !== failedMid ||
        failed.note || failed.archived || failed.checkTaskBeforeRetry) return null;
    const mid = uid('m_');
    const session: Session = { ...s, messages: s.messages.slice(0, -1), updatedAt: Date.now() };
    session.messages.push({ role: 'assistant', content: '', mid, ts: Date.now() });
    const write = await sessionRecordWrite(session);
    if (failed.search) {
      const outputs = await getSearchOutputs(sessionId);
      delete outputs[failedMid];
      write[searchTraceKey(sessionId)] = outputs;
    }
    await chrome.storage.local.set(write);
    return { session, mid };
  });
}

export async function deleteSession(id: string): Promise<void> {
  if (shouldProxySessionWrite()) {
    await proxySessionOp<void>('deleteSession', { id });
    return;
  }
  return withSessionLock(id, async () => {
    await deleteSessionRecord(id);
    await deleteSessionDraft(id);
    await deletePageSources(id); // 页面正文记录随会话级联清理（R2）
    await deleteSessionMaterials(id); // 字幕原文与弹幕快照键随会话级联清理（路C）
    await chrome.storage.local.remove(queueKey(id)); // 待发送队列键随会话级联清理（I8）
    if ((await getActiveSessionId()) === id) {
      const rest = Object.values(await getSessions()).sort((a, b) => b.updatedAt - a.updatedAt);
      await setActiveSessionId(rest[0]?.id);
    }
  });
}

/** 原子条件删除空会话：进会话锁后复检仍无消息且无材料（字幕原文/弹幕快照）才删除，
 *  避免误删并发写入。材料键只在消息数为 0 的会话上读——这是唯一需要逐会话判断材料的路径。 */
export async function deleteSessionIfEmpty(sessionId: string): Promise<boolean> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<boolean>('deleteSessionIfEmpty', { sessionId });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return false;
    if (s.messages.length > 0) return false;
    const materials = await getSessionMaterials(sessionId);
    if (materials.subtitleSource || materials.videoFeedback?.length) return false;
    await deleteSessionRecord(sessionId);
    await deleteSessionDraft(sessionId);
    await deletePageSources(sessionId); // 页面正文记录随会话级联清理（R2）
    await deleteSessionMaterials(sessionId); // 材料键随会话级联清理（路C）
    await chrome.storage.local.remove(queueKey(sessionId)); // 待发送队列键随会话级联清理（I8）
    return true;
  });
}

/** 原子条件删除过期会话：进会话锁后复检 updatedAt 仍早于 cutoff 才删除，避免误删并发编辑 */
export async function deleteSessionIfExpired(sessionId: string, cutoff: number): Promise<boolean> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<boolean>('deleteSessionIfExpired', { sessionId, cutoff });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return false;
    if (s.updatedAt >= cutoff) return false;
    await deleteSessionRecord(sessionId);
    await deleteSessionDraft(sessionId);
    await deletePageSources(sessionId); // 页面正文记录随会话级联清理（R2）
    await deleteSessionMaterials(sessionId); // 材料键随会话级联清理（路C）
    await chrome.storage.local.remove(queueKey(sessionId)); // 待发送队列键随会话级联清理（I8）
    return true;
  });
}

export async function renameSession(id: string, title: string): Promise<void> {
  if (shouldProxySessionWrite()) {
    await proxySessionOp<void>('renameSession', { id, title });
    return;
  }
  return withSessionLock(id, async () => {
    const s = await getSessionRecord(id);
    if (!s) return;
    await putSessionRecord({ ...s, title });
  });
}

/** C2 固定来源：把归一化 URL 加入/移出会话的 pinnedSources（随会话记录持久化） */
export async function setSourcePinned(
  sessionId: string,
  sourceKey: string,
  pinned: boolean,
): Promise<Session | null> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<Session | null>('setSourcePinned', { sessionId, sourceKey, pinned });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return null;
    const cur = new Set(s.pinnedSources ?? []);
    if (pinned) cur.add(sourceKey);
    else cur.delete(sourceKey);
    const next = { ...s, pinnedSources: [...cur] };
    await putSessionRecord(next);
    return next;
  });
}

/** C5 引入视频字幕：写入/替换会话的字幕原文（路C：字幕在独立键 ps.sub.<id>，换视频重新
 *  引入即覆盖）。会话记录只随写刷新 updatedAt（排序/过期口径不变）；返回最新记录，
 *  材料由调用方按需经 getSessionMaterials 取（返回值保持 Session | null 不变）。 */
export async function setSessionSubtitle(
  sessionId: string,
  source: SessionSubtitleSource,
): Promise<Session | null> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<Session | null>('setSessionSubtitle', { sessionId, source });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return null;
    const next: Session = { ...s, updatedAt: Date.now() };
    // 会话记录与字幕键一次原子写（无字幕的会话不产生该键；覆盖写即换源）
    await chrome.storage.local.set({ ...(await sessionRecordWrite(next)), [subtitleKey(sessionId)]: source });
    return next;
  });
}

// ---- 会话级保险丝（路C：快照份数不限后，防异常膨胀的正常保险丝，正常使用碰不到）----
// 超过任一上限时从最早的快照丢起；未读完的读全快照（full 且 complete=false，带断点续读
// 进度与批次笔记）绝不丢。触发时在最新保留快照的 warnings 里如实注明丢弃份数（统计、
// 进度、笔记照旧保留，与单份快照的 capRetainedRecords 说明同一口径）。
const FUSE_MAX_SNAPSHOTS = 40;
const FUSE_MAX_RECORDS = 100_000;

function applySessionFeedbackFuse(list: VideoFeedbackSnapshot[]): VideoFeedbackSnapshot[] {
  const totalRecords = list.reduce((sum, item) => sum + item.records.length, 0);
  if (list.length <= FUSE_MAX_SNAPSHOTS && totalRecords <= FUSE_MAX_RECORDS) return list;
  const kept: VideoFeedbackSnapshot[] = [];
  let records = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const item = list[i]!;
    const unfinishedFull = !!item.full && item.complete === false;
    if (!unfinishedFull && (kept.length >= FUSE_MAX_SNAPSHOTS || records + item.records.length > FUSE_MAX_RECORDS)) continue;
    kept.push(item);
    records += item.records.length;
  }
  kept.reverse();
  const dropped = list.length - kept.length;
  if (dropped > 0) {
    const newest = kept[kept.length - 1];
    if (newest) {
      newest.warnings = [
        ...newest.warnings,
        `会话保存的读取快照已达上限（${FUSE_MAX_SNAPSHOTS} 份或累计 ${FUSE_MAX_RECORDS} 条原文），最早的 ${dropped} 份读取快照已丢弃；各快照的统计、读全进度与批次笔记仍完整保留。`,
      ];
    }
  }
  return kept;
}

/** 仅由后台取数工具调用，和消息写入共用会话锁，避免取数完成时覆盖期间的新消息。
 *  路C：快照列表在独立键 ps.fb.<id>，按逻辑 key 去重（同 key 替换、新快照追加在末尾，
 *  顺序与搬迁前一致），份数不限、只受会话级保险丝约束。返回记录核心 + 全部最新材料
 * （含字幕，若已引入）——调用方把它放进工具结果的 session 字段，下一轮请求组装直接可用。 */
export async function setSessionVideoFeedback(
  sessionId: string,
  source: VideoFeedbackSnapshot,
): Promise<SessionWithMaterials | null> {
  return withSessionLock(sessionId, async () => {
    const session = await getSessionRecord(sessionId);
    if (!session) return null;
    const [existing, materials] = await Promise.all([
      getSessionFeedback(sessionId),
      getSessionMaterials(sessionId),
    ]);
    const videoFeedback = applySessionFeedbackFuse([...existing.filter((item) => item.key !== source.key), source]);
    const next: Session = { ...session, updatedAt: Date.now() };
    // 会话记录与快照键一次原子写；进度保存照旧刷新 updatedAt（会话列表按更新时间排序、
    // 过期清理按 updatedAt 判定，均依赖这一行为，见交回报告）
    await chrome.storage.local.set({ ...(await sessionRecordWrite(next)), [feedbackKey(sessionId)]: videoFeedback });
    return {
      messages: next.messages,
      pinnedSources: next.pinnedSources,
      ...(materials.subtitleSource ? { subtitleSource: materials.subtitleSource } : {}),
      videoFeedback,
    };
  });
}

/** 原位编辑+重生成（方案b）：截断该用户消息之后的全部内容，替换文本（保留原邮戳），
 *  追加新的助手占位（新 mid）——由调用方接续流式生成。返回 null=会话已变化/下标失效。 */
export async function editUserMessageAndRegenerate(
  sessionId: string,
  index: number,
  newText: string,
): Promise<{ session: Session; mid: string } | null> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<{ session: Session; mid: string } | null>('editUserMessageAndRegenerate', {
      sessionId,
      index,
      newText,
    });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return null;
    const target = s.messages[index];
    if (!target || target.role !== 'user') return null;
    const mid = uid('m_');
    const cutoffTs = target.ts;
    const edited: Session['messages'][number] = { ...target, content: newText, ts: Date.now() };
    const messages: Session['messages'] = [
      ...s.messages.slice(0, index),
      edited,
      { role: 'assistant', content: '', ts: Date.now(), mid },
    ];
    const next: Session = { ...s, messages, updatedAt: Date.now() };
    await putSessionRecord(next);
    // 被截断时间点之后引入的字幕/弹幕快照同步从独立键移除（路C：与旧内联字段同语义——
    // fetchedAt 晚于被编辑消息的属于被截断的回答，一并清掉）
    const sub = await getSubtitleSource(sessionId);
    if (sub && sub.fetchedAt >= cutoffTs) {
      await chrome.storage.local.remove(subtitleKey(sessionId));
    }
    const feedback = await getSessionFeedback(sessionId);
    if (feedback.length) {
      const kept = feedback.filter((item) => item.fetchedAt < cutoffTs);
      if (kept.length !== feedback.length) {
        if (kept.length > 0) await chrome.storage.local.set({ [feedbackKey(sessionId)]: kept });
        else await chrome.storage.local.remove(feedbackKey(sessionId));
      }
    }
    // 被截掉的助手消息的搜索原始记录一并删除（ps.srch.<id> 按消息 mid 存，只删被移除的）
    const removedMids = new Set(
      s.messages.slice(index + 1).map((m) => m.mid).filter((v): v is string => !!v),
    );
    if (removedMids.size) {
      const outputs = await getSearchOutputs(sessionId);
      let changed = false;
      for (const removed of removedMids) {
        if (outputs[removed] !== undefined) {
          delete outputs[removed];
          changed = true;
        }
      }
      if (changed) {
        if (Object.keys(outputs).length) await chrome.storage.local.set({ [searchTraceKey(sessionId)]: outputs });
        else await chrome.storage.local.remove(searchTraceKey(sessionId));
      }
    }
    return { session: next, mid };
  });
}

/** 按归一化 URL 合并更新页面记录（R7 概要状态机；仅 SW 侧后台生成流程调用，
 *  与消息写入共用会话锁避免覆盖；记录或键不存在时不动）。 */
export async function patchPageSourceRecord(
  sessionId: string,
  key: string,
  patch: Partial<PageSourceRecord>,
): Promise<void> {
  await withSessionLock(sessionId, async () => {
    const map = await getPageSources(sessionId);
    const cur = map[key];
    if (!cur) return;
    await putPageSources(sessionId, { ...map, [key]: { ...cur, ...patch } });
  });
}

/** T3 归档标识持久化：按 mid 回写消息 archived（taskId 入队时写入；notePath 确认写入成功后回填） */
export async function markMessageArchived(
  sessionId: string,
  mid: string,
  archived: { taskId: string; notePath?: string },
): Promise<Session | null> {
  if (shouldProxySessionWrite()) {
    return proxySessionOp<Session | null>('markMessageArchived', { sessionId, mid, archived });
  }
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return null;
    const messages = s.messages.map((m) =>
      m.role === 'assistant' && m.mid === mid ? { ...m, archived } : m,
    );
    const next = { ...s, messages, updatedAt: Date.now() };
    await putSessionRecord(next);
    return next;
  });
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
  if (shouldProxySessionWrite()) {
    return proxySessionOp<Session | null>('updateNoteCard', { sessionId, mid, patch });
  }
  return withSessionLock(sessionId, async () => {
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
  });
}

/** 原子读改写会话内指定笔记卡片（仅本地/SW 使用）：在会话锁内读取最新卡片并调用 updater，
 *  返回非 null patch 时合并写回；返回 null 时不写回并原样返回最新 session 与 card。 */
export async function mutateNoteCard(
  sessionId: string,
  mid: string,
  updater: (card: NoteCardData) => Partial<NoteCardData> | null,
): Promise<{ session: Session | null; updated: boolean; card?: NoteCardData }> {
  return withSessionLock(sessionId, async () => {
    const s = await getSessionRecord(sessionId);
    if (!s) return { session: null, updated: false };
    const idx = s.messages.findIndex((m) => m.mid === mid && !!m.note);
    if (idx < 0) return { session: null, updated: false };
    const curCard = s.messages[idx]!.note!;
    const patch = updater(curCard);
    if (!patch) {
      return { session: s, updated: false, card: curCard };
    }
    const nextCard: NoteCardData = { ...curCard, ...patch };
    const messages = [...s.messages];
    messages[idx] = { ...s.messages[idx]!, note: nextCard };
    const next = { ...s, messages, updatedAt: Date.now() };
    await putSessionRecord(next);
    return { session: next, updated: true, card: nextCard };
  });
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
      const deleted = await deleteSessionIfExpired(s.id, cutoff);
      if (deleted) removed.push(s.id);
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
