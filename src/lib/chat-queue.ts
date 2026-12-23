// 消息排队引擎（后台＋共享层）：待发送队列的纯状态机 + queue.op 后台入口。
// 纯函数不触碰 chrome（可在 Node 直接白盒测试）；存储读写集中在 handleQueueOp 的
// 会话锁内（写法对照 retryFailedReply：直接 getSessionRecord / sessionRecordWrite /
// getPageSources / chrome.storage.local.set，锁内绝不调用会再取锁的导出函数）；
// 运行登记查询由调用方注入（background/index.ts 从 chat.ts 的 chatRunOf 派生）。
// 不变量（architecture §2.2 I1–I8）：
//   I2 用户消息进历史＋助手占位＋该条出队是同一次 chrome.storage.local.set
//     （会话记录＋页面记录键＋队列键）；
//   I3 submit/dispatch 按 itemId 幂等；
//   I7 收尾清 inflight 在 sessions.ts 的 replaceMessageByMid（避免与本模块相互依赖）；
//   I8 删除会话级联删队列键（同样在 sessions.ts）。
import { withSessionLock } from './sessions';
import { getPageSources, getSessionRecord, sessionRecordWrite } from '../shared/storage';
import { pagesKey, queueKey, QUEUE_MAX_ITEMS } from '../shared/constants';
import { uid } from '../shared/util';
import type {
  ChatMessage,
  PageSourceRecord,
  QueueInflight,
  QueueItem,
  QueuePauseReason,
  QueueState,
  Session,
} from '../shared/types';

export const QUEUE_PAUSE_REASONS: readonly QueuePauseReason[] = [
  'stopped',
  'failed',
  'page',
  'refresh',
  'model',
  'session',
  'uncertain',
];

/** 空白新鲜态（没有键 / 损坏键 / 全空状态都归一到这里） */
export function emptyQueueState(): QueueState {
  return { items: [], paused: [], updatedAt: 0 };
}

/** 全空 = 无待发送、无暂停、无在途项；写回时可直接删键 */
export function isEmptyQueueState(state: QueueState): boolean {
  return state.items.length === 0 && state.paused.length === 0 && !state.inflight;
}

// ===================== 校验/归一化（存储数据一律按不可信输入对待） =====================

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isQueueSource(v: unknown): v is QueueItem['source'] {
  return v === 'panel' || v === 'quick';
}

export function isPauseReason(v: unknown): v is QueuePauseReason {
  return (QUEUE_PAUSE_REASONS as readonly unknown[]).includes(v);
}

function normalizeUserMsg(raw: unknown): ChatMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as ChatMessage;
  if (m.role !== 'user' || typeof m.content !== 'string' || !isFiniteNumber(m.ts)) return null;
  return m;
}

function normalizePageRecord(raw: unknown): PageSourceRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as PageSourceRecord;
  // 轻校验：同文本复用判定只依赖 key 与 text，其余字段原样保留
  return isNonEmptyString(r.key) && typeof r.text === 'string' ? r : null;
}

/** 单条队列条目校验。requireCreatedAt=false 用于 submit 入参（createdAt 由引擎补）；
 *  true 用于存储态读取（缺即视为非法条目丢弃）。非法 record 只丢记录、保留问题本身。
 *  fromTabId 非法时剔除字段（该条按旧数据/R4 处理），不丢条目。 */
export function normalizeQueueItem(raw: unknown, opts: { requireCreatedAt?: boolean } = {}): QueueItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const it = raw as QueueItem;
  if (!isNonEmptyString(it.id) || !isNonEmptyString(it.sessionId) || !isQueueSource(it.source)) return null;
  if (typeof it.pageKey !== 'string') return null;
  if (opts.requireCreatedAt && !isFiniteNumber(it.createdAt)) return null;
  const msg = normalizeUserMsg(it.msg);
  if (!msg) return null;
  const record = it.record === undefined ? undefined : normalizePageRecord(it.record) ?? undefined;
  const { fromTabId: rawFromTabId, ...rest } = it;
  const fromTabId = isFiniteNumber(rawFromTabId) ? rawFromTabId : undefined;
  return {
    ...rest,
    msg,
    ...(record ? { record } : {}),
    ...(fromTabId !== undefined ? { fromTabId } : {}),
  };
}

function normalizeQueueInflight(raw: unknown): QueueInflight | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const f = raw as QueueInflight;
  if (!isNonEmptyString(f.itemId) || !isNonEmptyString(f.mid) || !isFiniteNumber(f.userTs)) return undefined;
  if (!isQueueSource(f.source) || !isFiniteNumber(f.at)) return undefined;
  if (f.tabId !== undefined && !isFiniteNumber(f.tabId)) return undefined;
  return { ...f, ...(f.stamp && typeof f.stamp === 'object' ? { stamp: f.stamp } : {}) };
}

/** 队列状态归一化：缺失/损坏/字段非法一律安全归一（items 逐条校验，非法条目丢弃）。
 *  「没有键」与「空状态」归一为同一结果（emptyQueueState）。 */
export function readQueueState(raw: unknown): QueueState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyQueueState();
  const r = raw as Partial<QueueState>;
  const items = Array.isArray(r.items)
    ? r.items.map((it) => normalizeQueueItem(it, { requireCreatedAt: true })).filter((v): v is QueueItem => !!v)
    : [];
  const paused = Array.isArray(r.paused)
    ? ([...new Set(r.paused.filter(isPauseReason))] as QueuePauseReason[])
    : [];
  const inflight = normalizeQueueInflight(r.inflight);
  const updatedAt = isFiniteNumber(r.updatedAt) ? r.updatedAt : 0;
  if (items.length === 0 && paused.length === 0 && !inflight) return emptyQueueState();
  return { items, paused, ...(inflight ? { inflight } : {}), updatedAt };
}

// ===================== 各操作的纯状态推导 =====================

/** 「忙」判定：运行登记在跑 ∨ 存在 inflight ∨ 有待发送项（§2.3 submit） */
export function isQueueBusy(state: QueueState, running: boolean): boolean {
  return running || !!state.inflight || state.items.length > 0;
}

/** 由队列条目构造在途项（tabId 取发起提交/分发的标签页） */
export function inflightFromItem(item: QueueItem, mid: string, tabId: number | undefined, at: number): QueueInflight {
  return {
    itemId: item.id,
    mid,
    userTs: item.msg.ts,
    ...(item.msg.stamp ? { stamp: item.msg.stamp } : {}),
    source: item.source,
    ...(tabId !== undefined ? { tabId } : {}),
    at,
  };
}

/** 入队推导（忙时 submit 的纯部分）：满（≥ QUEUE_MAX_ITEMS）→ full 原样返回；
 *  否则追加到末尾保持提交顺序 */
export function enqueueItem(
  state: QueueState,
  item: QueueItem,
  now: number,
): { mode: 'queued' | 'full'; state: QueueState } {
  if (state.items.length >= QUEUE_MAX_ITEMS) return { mode: 'full', state };
  return { mode: 'queued', state: { ...state, items: [...state.items, item], updatedAt: now } };
}

/** cancel 推导：只移除仍在 items 里的项；已出队（在途/不存在）返回 ok:false 且不改状态。
 *  取消到「无待发送项且无 inflight」时一并清空 paused（审查 R1 必修 2：残留的暂停原因
 *  不得挡住之后的新消息）。 */
export function cancelItem(state: QueueState, itemId: string, now: number): { ok: boolean; state: QueueState } {
  if (!state.items.some((it) => it.id === itemId)) return { ok: false, state };
  const items = state.items.filter((it) => it.id !== itemId);
  const paused = items.length === 0 && !state.inflight ? [] : state.paused;
  return { ok: true, state: { ...state, items, paused, updatedAt: now } };
}

/** pause 幂等追加：已有该原因时不改状态（不写存储） */
export function pauseQueue(state: QueueState, reason: QueuePauseReason, now: number): { changed: boolean; state: QueueState } {
  if (state.paused.includes(reason)) return { changed: false, state };
  return { changed: true, state: { ...state, paused: [...state.paused, reason], updatedAt: now } };
}

/** resume（手动「继续」）：清全部暂停原因 */
export function resumeQueue(state: QueueState, now: number): { changed: boolean; state: QueueState } {
  if (state.paused.length === 0) return { changed: false, state };
  return { changed: true, state: { ...state, paused: [], updatedAt: now } };
}

/** resumeReason（重试成功后自动恢复）：只清一个原因，还有别的原因时仍暂停 */
export function resumeReasonQueue(state: QueueState, reason: QueuePauseReason, now: number): { changed: boolean; state: QueueState } {
  if (!state.paused.includes(reason)) return { changed: false, state };
  return { changed: true, state: { ...state, paused: state.paused.filter((r) => r !== reason), updatedAt: now } };
}

export type DispatchPrecheck =
  | { kind: 'paused' }
  | { kind: 'inflight'; running: boolean; foreign?: boolean }
  | { kind: 'busy' }
  | { kind: 'empty' }
  | { kind: 'resume-check'; inflight: QueueInflight }
  | { kind: 'submit' };

/** 分发前置判定（纯）：paused 非空 → paused；有 inflight → 在跑（运行登记命中该 mid）/
 *  属于别的标签页且未带 resume → foreign；本标签页或带 resume → 续启核对（需锁内读会话末尾）；
 *  无 inflight → 运行登记在跑 → busy（如刷新前的接管生成）→ 空 → empty → 出队 items[0]。 */
export function dispatchPrecheck(
  state: QueueState,
  input: { runningMid?: string; tabId?: number; resume?: boolean },
): DispatchPrecheck {
  if (state.paused.length > 0) return { kind: 'paused' };
  if (state.inflight) {
    const inflight = state.inflight;
    if (input.runningMid === inflight.mid) return { kind: 'inflight', running: true };
    const sameTab = inflight.tabId === undefined || inflight.tabId === input.tabId;
    if (sameTab || input.resume) return { kind: 'resume-check', inflight };
    return { kind: 'inflight', running: false, foreign: true };
  }
  if (input.runningMid !== undefined) return { kind: 'busy' };
  if (state.items.length === 0) return { kind: 'empty' };
  return { kind: 'submit' };
}

// ===================== 提交页归属判定（外部复验 Q1：R1/R2/R3/R4） =====================
// 名词：提交页＝提交队首条目的标签页（条目 fromTabId，按标签身份不按网址）；同址页＝当前
// 网址（pageKey 口径）等于队首条目网址的任一标签页；旁观页＝两者皆非。
// 判定集中在后台 gate（只读 queue.op），pumpQueue 与启动登记两个调用点共用同一口径；
// 内容脚本只消费结果。在岗询问由 QueueOpDeps.probeTab 注入（Node 测试桩）。

export type SubmitPageProbeResult = { ok?: boolean; pageKey?: string } | undefined;

export interface GateInput {
  /** 调用方（发起 gate 的文档所在标签页）；扩展页等无标签上下文为 undefined */
  callerTabId?: number;
  /** 调用方当前网页（pageKey 口径，调用方自带） */
  callerPageKey?: string;
  /** 队首条目（调用方读到的最新状态；gate 只读，判定过期由下游 dispatch 的锁内裁决兜底） */
  first: QueueItem | undefined;
  /** 提交页在岗询问（异步注入；缺省＝未知）。返回 true＝在岗（标签页存在且应答网址＝条目网址），
   *  false＝不在岗，'unknown'＝询问不可用/超时 */
  submitterOnDuty: () => Promise<boolean | 'unknown'>;
}

/** R1 自动接续前的网页比对（纯，异步仅因在岗询问注入）：
 *  - 队首为空 → 'proceed'（调用方按空队列自行处理）；
 *  - 旧数据无提交页（R4）/调用方无标签上下文 → 'legacy'（改动前行为，不卡住）；
 *  - 调用方与队首同址（R5 分发权不变）→ 'proceed'；
 *  - 调用方是提交页（自己离页了）→ 'legacy'（照旧登记 page）；
 *  - 旁观页且提交页在岗 → 'yield'（静默让位，由提交页接着发）；
 *  - 旁观页且提交页不在岗/询问未知 → 'legacy'（兜底：复查后 page 暂停＋手动「继续」）。 */
export async function pageGateVerdict(input: GateInput): Promise<'proceed' | 'yield' | 'legacy'> {
  const first = input.first;
  if (!first) return 'proceed';
  if (first.fromTabId === undefined) return 'legacy'; // R4：旧数据按改动前行为
  if (input.callerTabId === undefined) return 'legacy'; // 无标签上下文：改动前行为
  if (input.callerPageKey !== undefined && input.callerPageKey === first.pageKey) return 'proceed'; // R5
  if (first.fromTabId === input.callerTabId) return 'legacy'; // 提交页自己离页：照旧登记 page
  const duty = await input.submitterOnDuty();
  return duty === true ? 'yield' : 'legacy';
}

/** R2 启动时的刷新登记（纯，异步仅因在岗询问注入）。在现有「本文档是 reload/back_forward/
 *  重注入/导航类型未知」判定之外再加一道：
 *  - 队首为空 → 'skip'（启动效果本就只看有待发送项）；
 *  - 旧数据（R4）/无标签上下文 → 'register'（改动前行为）；
 *  - 本文档是提交页（提交页自己刷新/恢复/被重注入）→ 'register'（照旧）；
 *  - 提交页在岗 → 'skip'（旁观页刷新/恢复/被重注入，队列由提交页驱动）；
 *  - 提交页不在岗且本文档网址＝队首网址 → 'register'（回同址的兜底，不丢用户输入）；
 *  - 其余（旁观页且提交页死了）→ 'skip'。 */
export async function refreshGateVerdict(input: GateInput): Promise<'register' | 'skip'> {
  const first = input.first;
  if (!first) return 'skip';
  if (first.fromTabId === undefined) return 'register'; // R4
  if (input.callerTabId === undefined) return 'register'; // 无标签上下文
  if (first.fromTabId === input.callerTabId) return 'register'; // 提交页自己刷新
  const duty = await input.submitterOnDuty();
  if (duty === true) return 'skip'; // 提交页在岗
  if (input.callerPageKey !== undefined && input.callerPageKey === first.pageKey) return 'register';
  return 'skip';
}

/** R3 提交页转移（纯）：某标签页成功分发一条（出队并发送）之后，其余同网址条目的提交页
 *  改记为该标签页（它已被证明停在该网页上并在驱动队列）；异址条目归属不动。
 *  无标签上下文的分发（扩展页）不转移——无从证明在岗。 */
export function transferSubmitOwnership(items: QueueItem[], pageKey: string, tabId: number | undefined): QueueItem[] {
  if (tabId === undefined) return items;
  return items.map((it) => (it.pageKey === pageKey ? { ...it, fromTabId: tabId } : it));
}

/** 续启核对（纯）：会话末尾是 inflight 的空占位 → 'placeholder'（直接续跑）；
 *  末尾是该条用户消息（占位被列表读取清掉）→ 'user-message'（补回同 mid 占位）；
 *  其余 = 该条已被别的操作改写（用户编辑/重生成/停止落盘等）→ 'rewritten'（清 inflight 继续判定） */
export function sessionTailVerdict(
  messages: ChatMessage[],
  inflight: QueueInflight,
): 'placeholder' | 'user-message' | 'rewritten' {
  const last = messages.at(-1);
  if (
    last &&
    last.role === 'assistant' &&
    last.mid === inflight.mid &&
    !last.content &&
    !last.note &&
    !last.error &&
    !last.incomplete
  ) {
    return 'placeholder';
  }
  if (last && last.role === 'user' && last.ts === inflight.userTs) return 'user-message';
  return 'rewritten';
}

/** 会话末尾（占位之前的）最近一条用户消息：续启 started 返回的 msg 取它。
 *  includeTail=false 从倒数第二条起扫（末尾是占位）；true 含末尾（末尾是用户消息）。 */
function findLastUserBeforeTail(messages: ChatMessage[], includeTail: boolean): ChatMessage | undefined {
  for (let i = messages.length - (includeTail ? 1 : 2); i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') return m;
  }
  return undefined;
}

/** 由 inflight 还原等价条目（续启 started 的返回值）：msg 用会话末尾那条用户消息。
 *  pageKey 尽力由邮戳 URL 还原（去 hash，与 content 侧 pageKey 同口径），仅作展示参考；
 *  fromTabId 由 inflight.tabId 还原（发起提交/续启分发的同一标签页，R3/R4 语义一致）。 */
export function itemFromInflight(inflight: QueueInflight, msg: ChatMessage, sessionId: string): QueueItem {
  return {
    id: inflight.itemId,
    sessionId,
    createdAt: inflight.at,
    source: inflight.source,
    pageKey: (msg.stamp?.url ?? '').split('#', 1)[0] ?? '',
    msg,
    ...(inflight.tabId !== undefined ? { fromTabId: inflight.tabId } : {}),
  };
}

// ===================== queue.op 后台入口 =====================

export interface QueueOpDeps {
  /** 运行登记：该会话有正在执行的模型请求（background/chat.ts chatRunOf 派生） */
  isRunning(sessionId: string): boolean;
  /** 运行登记里在跑请求的 mid（无在跑 → undefined） */
  runningMid(sessionId: string): string | undefined;
  /** R1/R2 提交页在岗询问（background/index.ts 注入 chrome.tabs.sendMessage＋超时；
   *  缺省＝询问不可用，判定按「未知」走保守分支）。应答 ok 且 pageKey＝条目网址才算在岗 */
  probeTab?(tabId: number, msg: { type: 'queue.pageProbe'; sessionId: string; itemId: string }): Promise<SubmitPageProbeResult>;
  /** 时钟注入（测试用）；缺省 Date.now */
  now?: () => number;
}

export type QueueOpPayload =
  | { op: 'submit'; sessionId: string; item: unknown; tabId?: number }
  | { op: 'dispatch'; sessionId: string; tabId?: number; resume?: boolean }
  | { op: 'cancel'; sessionId: string; itemId: unknown }
  | { op: 'pause'; sessionId: string; reason: unknown }
  | { op: 'resume'; sessionId: string }
  | { op: 'resumeReason'; sessionId: string; reason: unknown }
  | { op: 'requeue'; sessionId: string; item?: unknown }
  | { op: 'gate'; sessionId: string; mode: 'dispatch' | 'refresh'; tabId?: number; pageKey?: string };

export type SubmitQueueResult =
  | { mode: 'sent'; session: Session; mid: string; record?: PageSourceRecord }
  | { mode: 'queued'; state: QueueState }
  | { mode: 'full'; state: QueueState };

export type DispatchQueueResult =
  | { mode: 'started'; item: QueueItem; session: Session; mid: string; state: QueueState }
  | { mode: 'inflight'; state: QueueState; running: boolean; foreign?: boolean }
  | { mode: 'paused'; state: QueueState }
  | { mode: 'empty'; state: QueueState }
  | { mode: 'busy'; state: QueueState };

export type QueueOpResult =
  | SubmitQueueResult
  | DispatchQueueResult
  | { ok: boolean; state: QueueState }
  | { state: QueueState }
  | { ok: true; state: QueueState; requeued: boolean }
  | { verdict: 'proceed' | 'yield' | 'legacy' | 'register' | 'skip' };

/** 读取队列状态的小工具（路由/诊断用）：读队列键 → readQueueState 归一化 */
export async function getQueueState(sessionId: string): Promise<QueueState> {
  const raw = (await chrome.storage.local.get(queueKey(sessionId)))[queueKey(sessionId)];
  return readQueueState(raw);
}

/** 会话不存在（已删除）→ 清队列键（删除竞态残留）并抛错，由路由转 {ok:false, message} */
async function requireSessionOrThrow(sessionId: string): Promise<Session> {
  const s = await getSessionRecord(sessionId);
  if (!s) {
    await chrome.storage.local.remove(queueKey(sessionId));
    throw new Error('会话已不存在');
  }
  return s;
}

/** 队列不变量收敛（审查 R1 必修 2）：items 为空且无 inflight ⇒ paused 必须为空——
 *  残留的暂停原因会在之后新消息入队时把它挡住（pump 看到 paused 非空永不自动分发）。
 *  所有写队列键的路径统一收敛一次，防止任何路径再写出这种状态。 */
function collapseStalePause(state: QueueState): QueueState {
  if (state.items.length === 0 && !state.inflight && state.paused.length > 0) {
    return { ...state, paused: [] };
  }
  return state;
}

/** 写队列键：先收敛不变量；全空状态直接删键（readQueueState 把「没有键」与「空状态」视为同一） */
async function writeQueueState(sessionId: string, state: QueueState): Promise<void> {
  const next = collapseStalePause(state);
  if (isEmptyQueueState(next)) await chrome.storage.local.remove(queueKey(sessionId));
  else await chrome.storage.local.set({ [queueKey(sessionId)]: next });
}

/** 页面记录合并（与 appendUserMessageWithPageSource 同规则）：record 存在且同键正文
 *  不同才写（同文本复用旧记录，页面键零写入）；合并进调用方的一次原子 set 载荷 */
async function mergePagesWrite(
  sessionId: string,
  record: PageSourceRecord | undefined,
  write: Record<string, unknown>,
): Promise<void> {
  if (!record) return;
  const cur = await getPageSources(sessionId);
  const prev = cur[record.key];
  if (prev && prev.text === record.text) return;
  write[pagesKey(sessionId)] = { ...cur, [record.key]: record };
}

/** queue.op 统一入口：每个操作整体在 withSessionLock(sessionId) 内执行（§2.3）。
 *  例外：gate 只读且可能做最长 2s 的在岗询问，锁内执行会阻塞同会话 submit/dispatch——
 *  锁外直读；判定过期由下游 dispatch 在锁内按最新状态裁决兜底（I3 幂等）。
 *  会话不存在抛 Error('会话已不存在')；入参非法抛 Error，均由路由转 {ok:false, message}。 */
export async function handleQueueOp(payload: QueueOpPayload, deps: QueueOpDeps): Promise<QueueOpResult> {
  const sessionId = payload && isNonEmptyString(payload.sessionId) ? payload.sessionId : null;
  if (!sessionId) throw new Error('queue.op 缺少会话 ID');
  if (payload.op === 'gate') return gateOp(payload, deps);
  const now = () => (deps.now ? deps.now() : Date.now());
  return withSessionLock(sessionId, async () => {
    switch (payload.op) {
      case 'submit':
        return submitOp(sessionId, payload, deps, now);
      case 'dispatch':
        return dispatchOp(sessionId, payload, deps, now);
      case 'cancel': {
        const itemId = payload.itemId;
        await requireSessionOrThrow(sessionId);
        const state = await getQueueState(sessionId);
        const next = cancelItem(state, isNonEmptyString(itemId) ? itemId : '', now());
        if (!next.ok) return next; // 已出队/不存在：不写
        await writeQueueState(sessionId, next.state);
        return next;
      }
      case 'pause': {
        const reason = requirePauseReason(payload.reason);
        await requireSessionOrThrow(sessionId);
        const state = await getQueueState(sessionId);
        // 空队列（无待发送项且无在途项）不登记暂停原因：之后的新消息不该被陈旧原因挡住
        //（审查 R1 必修 2 的不变量：items 空且无 inflight ⇒ paused 空）
        if (state.items.length === 0 && !state.inflight) return { state };
        const next = pauseQueue(state, reason, now());
        if (next.changed) await writeQueueState(sessionId, next.state); // 幂等：已有原因不写
        return { state: next.state };
      }
      case 'resume': {
        await requireSessionOrThrow(sessionId);
        const state = await getQueueState(sessionId);
        const next = resumeQueue(state, now());
        if (next.changed) await writeQueueState(sessionId, next.state);
        return { state: next.state };
      }
      case 'resumeReason': {
        const reason = requirePauseReason(payload.reason);
        await requireSessionOrThrow(sessionId);
        const state = await getQueueState(sessionId);
        const next = resumeReasonQueue(state, reason, now());
        if (next.changed) await writeQueueState(sessionId, next.state);
        return { state: next.state };
      }
      case 'requeue':
        return requeueOp(sessionId, payload.item, now);
      default:
        throw new Error(`未知队列操作: ${String((payload as { op?: unknown }).op)}`);
    }
  });
}

function requirePauseReason(raw: unknown): QueuePauseReason {
  if (!isPauseReason(raw)) throw new Error(`无效的暂停原因: ${String(raw)}`);
  return raw;
}

/** gate：R1/R2 的提交页归属判定（只读，锁外）。mode=dispatch → 'proceed'|'yield'|'legacy'；
 *  mode=refresh → 'register'|'skip'。会话/队列不存在按 proceed/skip（调用方后续 dispatch
 *  自然 empty，启动效果本就只看有待发送项）。 */
async function gateOp(
  payload: Extract<QueueOpPayload, { op: 'gate' }>,
  deps: QueueOpDeps,
): Promise<QueueOpResult> {
  const state = await getQueueState(payload.sessionId);
  const first = state.items[0];
  const input: GateInput = {
    callerTabId: payload.tabId,
    callerPageKey: payload.pageKey,
    first,
    submitterOnDuty: async () => {
      if (!deps.probeTab || first?.fromTabId === undefined) return 'unknown';
      const res = await deps.probeTab(first.fromTabId, {
        type: 'queue.pageProbe',
        sessionId: payload.sessionId,
        itemId: first.id,
      });
      if (!res || res.ok !== true) return 'unknown';
      return res.pageKey === first.pageKey;
    },
  };
  const verdict = payload.mode === 'refresh' ? await refreshGateVerdict(input) : await pageGateVerdict(input);
  return { verdict };
}

/** submit：忙 → 入队（顺序追加，上限 QUEUE_MAX_ITEMS）；空闲 → 立即发送（一次原子 set：
 *  会话记录追加用户消息＋空占位、页面记录按同文本复用规则合并、队列置 inflight）。
 *  幂等（I3）：该 itemId 已在途 → 不再写入，原样返回上次的 sent 结果。 */
async function submitOp(
  sessionId: string,
  payload: Extract<QueueOpPayload, { op: 'submit' }>,
  deps: QueueOpDeps,
  now: () => number,
): Promise<SubmitQueueResult> {
  const s = await requireSessionOrThrow(sessionId);
  const state = await getQueueState(sessionId);
  const item = normalizeQueueItem(payload.item);
  if (!item || item.sessionId !== sessionId) throw new Error('无效的队列条目');
  if (state.inflight?.itemId === item.id) {
    return { mode: 'sent', session: s, mid: state.inflight.mid, ...(item.record ? { record: item.record } : {}) };
  }
  // 幂等（I3）：同 itemId 已在待发送队列 → 原样返回，不重复入队（回执丢失后的重试）
  if (state.items.some((it) => it.id === item.id)) {
    return { mode: 'queued', state };
  }
  if (isQueueBusy(state, deps.isRunning(sessionId))) {
    const t = now();
    // 提交页身份（Q1 R1/R2）：后台注入的 sender.tab.id 记入条目；无标签上下文不登记
    const withOwner: QueueItem = payload.tabId === undefined ? item : { ...item, fromTabId: payload.tabId };
    const queued = enqueueItem(state, { ...withOwner, createdAt: t }, t);
    if (queued.mode === 'full') return { mode: 'full', state: queued.state };
    await writeQueueState(sessionId, queued.state);
    return { mode: 'queued', state: queued.state };
  }
  // 空闲 → 立即发送（I2：会话记录＋页面记录键＋队列键一次原子 set）
  const t = now();
  const mid = uid('m_');
  const placeholder: ChatMessage = { role: 'assistant', content: '', ts: t, mid };
  const next: Session = { ...s, messages: [...s.messages, item.msg, placeholder], updatedAt: t };
  const write = await sessionRecordWrite(next);
  await mergePagesWrite(sessionId, item.record, write);
  write[queueKey(sessionId)] = {
    // 先收敛不变量（审查 R1）：旧状态若残留「空队列＋陈旧 paused」，新回合起不再被它挡住
    ...collapseStalePause(state),
    inflight: inflightFromItem(item, mid, payload.tabId, t),
    updatedAt: t,
  };
  await chrome.storage.local.set(write);
  return { mode: 'sent', session: next, mid, ...(item.record ? { record: item.record } : {}) };
}

/** dispatch：paused → inflight/续启 → busy → empty → 出队 items[0]（FIFO）。
 *  出队与 submit 的发送路径同一原子写（I2）；续启核对见 sessionTailVerdict。 */
async function dispatchOp(
  sessionId: string,
  payload: Extract<QueueOpPayload, { op: 'dispatch' }>,
  deps: QueueOpDeps,
  now: () => number,
): Promise<DispatchQueueResult> {
  const s = await requireSessionOrThrow(sessionId);
  let state = await getQueueState(sessionId);
  // rewritten 分支清掉的 inflight 尚未落盘：跟随后续结果一并写（避免中间态）
  let pendingClear = false;
  const pre = dispatchPrecheck(state, {
    runningMid: deps.runningMid(sessionId),
    tabId: payload.tabId,
    resume: payload.resume,
  });
  if (pre.kind === 'paused') return { mode: 'paused', state };
  if (pre.kind === 'inflight') {
    return { mode: 'inflight', state, running: pre.running, ...(pre.foreign ? { foreign: true } : {}) };
  }
  if (pre.kind === 'resume-check') {
    const inflight = pre.inflight;
    const verdict = sessionTailVerdict(s.messages, inflight);
    if (verdict === 'placeholder') {
      const userMsg = findLastUserBeforeTail(s.messages, false);
      if (userMsg && userMsg.ts === inflight.userTs) {
        // 占位仍在且其用户消息与在途项对得上：直接续跑，不新增消息、不写存储
        return {
          mode: 'started',
          item: itemFromInflight(inflight, userMsg, sessionId),
          session: s,
          mid: inflight.mid,
          state,
        };
      }
      // 找不到对得上的用户消息（ts 不符等）：该条已被别的操作改写 → 按 rewritten 落到下方判定
    } else if (verdict === 'user-message') {
      const userMsg = findLastUserBeforeTail(s.messages, true);
      if (userMsg) {
        // 占位被清（如列表读取清理空占位）：补回同 mid 空占位（单独一次 set）后照常续跑
        const t = now();
        const next: Session = {
          ...s,
          messages: [...s.messages, { role: 'assistant', content: '', ts: t, mid: inflight.mid }],
          updatedAt: t,
        };
        await chrome.storage.local.set(await sessionRecordWrite(next));
        return {
          mode: 'started',
          item: itemFromInflight(inflight, userMsg, sessionId),
          session: next,
          mid: inflight.mid,
          state,
        };
      }
    }
    // 末尾已被别的操作改写（或用户消息已不在）：该条让位 → 清 inflight，继续后续判定
    state = { ...state, inflight: undefined, updatedAt: now() };
    pendingClear = true;
  }
  if (deps.isRunning(sessionId)) {
    // 运行登记在跑但无 inflight（或刚清掉）：如刷新前的接管生成——不接管队列
    if (pendingClear) await writeQueueState(sessionId, state);
    return { mode: 'busy', state };
  }
  if (state.items.length === 0) {
    // 队列全空：无 pendingClear 时不写；有则收敛为删键
    if (pendingClear) await writeQueueState(sessionId, state);
    return { mode: 'empty', state };
  }
  // 正常出队 items[0]（FIFO；I2：写历史＋占位＋出队＋置新 inflight 同一次 set）
  const first = state.items[0]!;
  const t = now();
  const mid = uid('m_');
  const next: Session = {
    ...s,
    messages: [...s.messages, first.msg, { role: 'assistant', content: '', ts: t, mid }],
    updatedAt: t,
  };
  const write = await sessionRecordWrite(next);
  await mergePagesWrite(sessionId, first.record, write);
  const nextState: QueueState = {
    ...state,
    // R3 提交页转移：分发成功后，其余同网址条目的提交页改记为分发标签页（它已被证明
    // 停在该网页上并在驱动队列）；异址条目与无标签上下文的分发不动
    items: transferSubmitOwnership(state.items.slice(1), first.pageKey, payload.tabId),
    inflight: inflightFromItem(first, mid, payload.tabId, t),
    updatedAt: t,
  };
  write[queueKey(sessionId)] = nextState;
  await chrome.storage.local.set(write);
  return { mode: 'started', item: first, session: next, mid, state: nextState };
}

/** requeue（R5 收尾，主控预审#1）：busy 拒绝后的原样退回——dispatch 已写入会话的那一条，
 *  因同会话别的端口正在生成被 chat.start 拒绝时，把该条退回队列头部，等对方那一轮结束后
 *  由自动接续再发（此后 dispatch 在对方未结束时命中运行登记 → busy，不会形成重试循环）。
 *  会话锁内核对并只动末尾两条：摘掉该条的用户消息（ts === inflight.userTs）与仍是空占位的
 *  那条（mid === inflight.mid），清 inflight，条目放回 items[0]，会话记录与队列键同一次写入。
 *  载荷可携带原提交的 item（内容脚本手上就有 dispatch 返回的那份）：id 与 inflight.itemId
 *  一致且字段合法时，pageKey/record 原样沿用（邮戳 URL 与提交时 pageKey() 未必逐字相同，
 *  反推会误触「已切换网页」暂停）；不带或对不上时按旧口径由邮戳 URL 尽力还原。
 *  - 占位已被回答（内容非空）→ 该条已被接管收尾：只清 inflight，不动消息、不退回；
 *  - 末尾既无该占位也无对应用户消息（被别的操作改写/列表清理只摘了占位后消息也不在）→
 *    保守清 inflight，不退回（避免重复）。 */
async function requeueOp(sessionId: string, rawItem: unknown, now: () => number): Promise<QueueOpResult> {
  const s = await requireSessionOrThrow(sessionId);
  const state = await getQueueState(sessionId);
  const inflight = state.inflight;
  if (!inflight) return { ok: true, state, requeued: false };
  const messages = [...s.messages];
  const last = messages.at(-1);
  if (last && last.role === 'assistant' && last.mid === inflight.mid) {
    const emptyPlaceholder = !last.content && !last.note && !last.error && !last.incomplete;
    if (!emptyPlaceholder) {
      const nextState: QueueState = { ...state, inflight: undefined, updatedAt: now() };
      await writeQueueState(sessionId, nextState);
      return { ok: true, state: nextState, requeued: false };
    }
    messages.pop();
  }
  const tail = messages.at(-1);
  const removedUser = tail && tail.role === 'user' && tail.ts === inflight.userTs
    ? messages.pop()
    : undefined;
  if (!removedUser) {
    const nextState: QueueState = { ...state, inflight: undefined, updatedAt: now() };
    await writeQueueState(sessionId, nextState);
    return { ok: true, state: nextState, requeued: false };
  }
  // 还原条目：优先用调用方带回的原 item（id 须与 inflight 对上）；否则由在途项+邮戳还原
  let item: QueueItem | null = null;
  if (
    rawItem &&
    typeof rawItem === 'object' &&
    (rawItem as QueueItem).id === inflight.itemId &&
    isQueueSource((rawItem as QueueItem).source) &&
    typeof (rawItem as QueueItem).pageKey === 'string' &&
    normalizeUserMsg((rawItem as QueueItem).msg)
  ) {
    const raw = rawItem as QueueItem;
    item = {
      id: raw.id,
      sessionId,
      createdAt: isFiniteNumber(raw.createdAt) ? raw.createdAt : inflight.at,
      source: raw.source,
      pageKey: raw.pageKey,
      msg: removedUser,
      ...(normalizePageRecord(raw.record) ? { record: raw.record } : {}),
      ...(isFiniteNumber(raw.fromTabId) ? { fromTabId: raw.fromTabId } : {}), // R4：原样保留提交页身份
    };
  }
  if (!item) {
    item = {
      id: inflight.itemId,
      sessionId,
      createdAt: inflight.at,
      source: inflight.source,
      pageKey: (removedUser.stamp?.url ?? '').split('#', 1)[0] ?? '',
      msg: removedUser,
    };
  }
  const nextState: QueueState = {
    ...state,
    items: [item, ...state.items],
    inflight: undefined,
    updatedAt: now(),
  };
  const write = await sessionRecordWrite({ ...s, messages, updatedAt: now() });
  write[queueKey(sessionId)] = nextState;
  await chrome.storage.local.set(write);
  return { ok: true, state: nextState, requeued: true };
}
