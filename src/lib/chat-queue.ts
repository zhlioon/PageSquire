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
  | { kind: 'owner-probe'; inflight: QueueInflight }
  | { kind: 'busy' }
  | { kind: 'empty' }
  | { kind: 'resume-check'; inflight: QueueInflight }
  | { kind: 'submit' };

/** 分发前置判定（纯）：paused 非空 → paused；有 inflight → 在跑（运行登记命中该 mid）→
 *  属于别的标签页且未带 resume → owner-probe（先向原负责标签页询问是否还在，R3；
 *  上轮询问结果 probeOutcome 只对同一 mid 生效：alive → foreign 维持现状，dead → 续启核对）；
 *  本标签页或带 resume → 续启核对（需锁内读会话末尾）；
 *  无 inflight → 运行登记在跑 → busy（如刷新前的接管生成）→ 空 → empty → 出队 items[0]。 */
export function dispatchPrecheck(
  state: QueueState,
  input: { runningMid?: string; tabId?: number; resume?: boolean; probeOutcome?: { mid: string; alive: boolean } },
): DispatchPrecheck {
  if (state.paused.length > 0) return { kind: 'paused' };
  if (state.inflight) {
    const inflight = state.inflight;
    if (input.runningMid === inflight.mid) return { kind: 'inflight', running: true };
    // R3：锁外询问的结果只对同一个 inflight.mid 生效——锁内按最新状态重新判定，
    // inflight 已被别的操作推进（收尾/接管/换条目）时忽略该结果
    if (input.probeOutcome && input.probeOutcome.mid === inflight.mid) {
      if (input.probeOutcome.alive) return { kind: 'inflight', running: false, foreign: true };
      return { kind: 'resume-check', inflight };
    }
    const sameTab = inflight.tabId === undefined || inflight.tabId === input.tabId;
    if (sameTab || input.resume) return { kind: 'resume-check', inflight };
    return { kind: 'owner-probe', inflight };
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

/** 等待注入的缺省实现（测试用 wait 参数覆盖以加速/计量） */
function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** ③的单轮间隔与总上限（R7 延时） */
const GATE_LOAD_POLL_MS = 400;
const GATE_LOAD_WAIT_LIMIT_MS = 5000;

export interface GateInput {
  /** 调用方（发起 gate 的文档所在标签页）；扩展页等无标签上下文为 undefined */
  callerTabId?: number;
  /** 调用方当前网页（pageKey 口径，调用方自带） */
  callerPageKey?: string;
  /** 队首条目（调用方读到的最新状态；gate 只读，判定过期由下游 dispatch 的锁内裁决兜底） */
  first: QueueItem | undefined;
  /** ①提交页在岗询问（异步注入；缺省＝未知）。返回 true＝在岗（标签页存在且应答网址＝条目网址），
   *  false＝不在岗，'unknown'＝询问不可用/超时 */
  submitterOnDuty: () => Promise<boolean | 'unknown'>;
  /** ②广播询问（异步注入；缺省＝不可用）：向所有标签页发在岗询问后已按条目网址匹配，
   *  true＝有活着的标签页报告在队首条目网址。无界面脚本在听的标签页（扩展页/内部页/
   *  僵尸面板）立即失败按无应答处理 */
  anyTabOnPage?: () => Promise<boolean>;
  /** ③标签页加载状态（异步注入；缺省＝无加载）：chrome.tabs.query({}) 的 status 含 loading */
  anyTabLoading?: () => Promise<boolean>;
  /** ③的等待注入（测试用）：缺省 setTimeout */
  wait?: (ms: number) => Promise<void>;
}

/** R4 dispatch gate：自动接续前的在岗判定（纯，异步仅因询问/加载状态注入）。
 *  ①按提交页标签身份询问 → 在岗 yield；②不在岗或问不到 → 广播所有标签页，有一个
 *  活着的标签页报告「当前网址＝队首条目网址」→ yield；③仍没有且有标签页在加载 →
 *  每 400ms 重做①②，最多 5 秒；④最终没有 → legacy（400ms 窗口后登记 page＋「继续」）。
 *  - 队首为空 → 'proceed'（调用方按空队列自行处理）；
 *  - 调用方与队首同址（R5 分发权不变）→ 'proceed'（不询问）；
 *  - 调用方无标签上下文（扩展页）→ 'legacy'（改动前行为，不卡住）；
 *  - 旧数据（条目无提交页信息）同样走②③④（①跳过），不再一律 legacy。 */
export async function pageGateVerdict(input: GateInput): Promise<'proceed' | 'yield' | 'legacy'> {
  const first = input.first;
  if (!first) return 'proceed';
  if (input.callerTabId === undefined) return 'legacy'; // 无标签上下文：改动前行为
  if (input.callerPageKey !== undefined && input.callerPageKey === first.pageKey) return 'proceed'; // R5
  const broadcastOnPage = async (): Promise<boolean> => {
    if (!input.anyTabOnPage) return false;
    return await input.anyTabOnPage().catch(() => false);
  };
  const duty = async (): Promise<boolean> => (await input.submitterOnDuty()) === true;
  // ①提交页标签身份（旧数据无 fromTabId：没有可问的身份，跳过①）
  if (first.fromTabId !== undefined && (await duty())) return 'yield';
  // ②广播
  if (await broadcastOnPage()) return 'yield';
  // ③有标签页在加载 → 每 400ms 重做①②，最多 5 秒（R7：只在「没停在队列网页上」
  // 且「还有标签页在加载」时发生；加载结束立即退出）
  let waited = 0;
  while (input.anyTabLoading) {
    if (!(await input.anyTabLoading().catch(() => false))) break;
    if (waited >= GATE_LOAD_WAIT_LIMIT_MS) break;
    await (input.wait ? input.wait(GATE_LOAD_POLL_MS) : sleepMs(GATE_LOAD_POLL_MS));
    waited += GATE_LOAD_POLL_MS;
    if (first.fromTabId !== undefined && (await duty())) return 'yield';
    if (await broadcastOnPage()) return 'yield';
  }
  // ④最终没有：legacy（现有 400ms 窗口后登记 page＋手动「继续」兜底）
  return 'legacy';
}

// R2 启动时的刷新登记（refreshGateVerdict）已随「取消单纯刷新导致的暂停」删除
//（2026-12-24 用户决定）；queue.op gate 的 mode 收窄为 'dispatch'。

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
  /** 提交页在岗询问（background/index.ts 注入 chrome.tabs.sendMessage＋超时；
   *  缺省＝询问不可用，判定按「未知」走保守分支）。应答 ok 且 pageKey＝条目网址才算在岗 */
  probeTab?(tabId: number, msg: { type: 'queue.pageProbe'; sessionId: string; itemId: string }): Promise<SubmitPageProbeResult>;
  /** R3 原负责标签页询问（dispatch 接管判定）：向 inflight.tabId 发在岗询问（background
   *  注入，沿用 2 秒超时）；缺省＝询问不可用（保守：不接管，维持现状等原负责页）。
   *  应答 ok 且（在途项有邮戳网址时）pageKey＝邮戳去 hash → 原负责页还在 */
  probeOwner?(sessionId: string, inflight: QueueInflight): Promise<SubmitPageProbeResult>;
  /** R4 gate 的②广播询问：向所有标签页发在岗询问并收集应答（无界面脚本的标签页
   *  立即失败按无应答）；缺省＝广播不可用（跳过②） */
  probeAllTabs?(msg: { type: 'queue.pageProbe'; sessionId: string; itemId: string }): Promise<SubmitPageProbeResult[]>;
  /** R4 gate 的③标签页加载状态：chrome.tabs.query({}) 的 status 含 loading；缺省＝无加载 */
  anyTabLoading?(): Promise<boolean>;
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
  | { op: 'gate'; sessionId: string; mode: 'dispatch'; tabId?: number; pageKey?: string };

export type SubmitQueueResult =
  | { mode: 'sent'; session: Session; mid: string; record?: PageSourceRecord }
  | { mode: 'queued'; state: QueueState }
  | { mode: 'full'; state: QueueState };

export type DispatchQueueResult =
  | { mode: 'started'; item: QueueItem; session: Session; mid: string; state: QueueState }
  | { mode: 'inflight'; state: QueueState; running: boolean; foreign?: boolean }
  | { mode: 'paused'; state: QueueState }
  | { mode: 'empty'; state: QueueState }
  | { mode: 'busy'; state: QueueState }
  /** dispatch 内部中间态：锁外询问原负责标签页后再二次进锁，不会到达调用方 */
  | { mode: 'owner-probe'; state: QueueState; inflight: QueueInflight };

export type QueueOpResult =
  | SubmitQueueResult
  | DispatchQueueResult
  | { ok: boolean; state: QueueState }
  | { state: QueueState }
  | { ok: true; state: QueueState; requeued: boolean }
  | { verdict: 'proceed' | 'yield' | 'legacy' };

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
 *  例外：gate 只读且可能做最长 5s 的在岗询问/等待；dispatch 自管锁——R3 的接管询问要在
 *  锁外做（锁内执行会阻塞同会话 submit/dispatch，且同锁内不得再取锁），其每遍判定仍在
 *  会话锁内、询问后二次进锁按最新状态裁决兜底（I3 幂等）。会话不存在抛
 *  Error('会话已不存在')；入参非法抛 Error，均由路由转 {ok:false, message}。 */
export async function handleQueueOp(payload: QueueOpPayload, deps: QueueOpDeps): Promise<QueueOpResult> {
  const sessionId = payload && isNonEmptyString(payload.sessionId) ? payload.sessionId : null;
  if (!sessionId) throw new Error('queue.op 缺少会话 ID');
  if (payload.op === 'gate') return gateOp(payload, deps);
  if (payload.op === 'dispatch') return dispatchOp(sessionId, payload, deps, () => (deps.now ? deps.now() : Date.now()));
  const now = () => (deps.now ? deps.now() : Date.now());
  return withSessionLock(sessionId, async () => {
    switch (payload.op) {
      case 'submit':
        return submitOp(sessionId, payload, deps, now);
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

/** gate：R4 的自动接续在岗判定（只读，锁外）→ 'proceed'|'yield'|'legacy'。
 *  会话/队列不存在按 proceed（调用方后续 dispatch 自然 empty）。 */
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
    ...(deps.probeAllTabs && first
      ? {
          anyTabOnPage: async () => {
            const answers = await deps.probeAllTabs!({
              type: 'queue.pageProbe',
              sessionId: payload.sessionId,
              itemId: first.id,
            });
            return answers.some((a) => !!a && a.ok === true && a.pageKey === first.pageKey);
          },
        }
      : {}),
    ...(deps.anyTabLoading ? { anyTabLoading: () => deps.anyTabLoading!() } : {}),
  };
  return { verdict: await pageGateVerdict(input) };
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
 *  R3 接管：锁内 precheck 判出「在途项属于别的标签页、未在跑、未带 resume」→ 释放会话锁，
 *  锁外向原负责标签页询问（沿用注入方 2s 上限），再二次进锁按最新状态裁决——询问结果只对
 *  同一个 inflight.mid 生效（锁内可能已被收尾/接管推进）；最多询问一轮，第二轮再出现
 *  owner-probe 保守返回 foreign（等下一个触发点重判）。接管走手动「继续」同一条路
 *  （sessionTailVerdict）。出队与 submit 的发送路径同一原子写（I2）。 */
async function dispatchOp(
  sessionId: string,
  payload: Extract<QueueOpPayload, { op: 'dispatch' }>,
  deps: QueueOpDeps,
  now: () => number,
): Promise<DispatchQueueResult> {
  let probe: { mid: string; alive: boolean } | undefined;
  for (let round = 0; ; round++) {
    const out = await withSessionLock(sessionId, () => dispatchOpOnce(sessionId, payload, deps, now, probe));
    if (out.mode !== 'owner-probe') return out;
    if (round > 0 || !deps.probeOwner) {
      // 已问过一轮或无询问注入：保守维持现状（等原负责页或下一个触发点），不接管
      return { mode: 'inflight', state: out.state, running: false, foreign: true };
    }
    const inflight = out.inflight;
    const res = await deps.probeOwner(sessionId, inflight).catch(() => undefined);
    // 应答 ok 且（在途项有邮戳网址时）pageKey＝邮戳去 hash → 原负责页还在；
    // 标签页不存在/无应答/超时/网址对不上 → 不在（按手动「继续」的同一条路接管）
    const stampUrl = inflight.stamp?.url;
    const stampKey = stampUrl ? (stampUrl.split('#', 1)[0] ?? undefined) : undefined;
    const alive = !!res && res.ok === true && (stampKey === undefined || res.pageKey === stampKey);
    probe = { mid: inflight.mid, alive };
  }
}

/** dispatch 的锁内单遍执行（外层 dispatchOp 负责 owner-probe 的锁外询问与二次进锁） */
async function dispatchOpOnce(
  sessionId: string,
  payload: Extract<QueueOpPayload, { op: 'dispatch' }>,
  deps: QueueOpDeps,
  now: () => number,
  probe: { mid: string; alive: boolean } | undefined,
): Promise<DispatchQueueResult> {
  const s = await requireSessionOrThrow(sessionId);
  let state = await getQueueState(sessionId);
  // rewritten 分支清掉的 inflight 尚未落盘：跟随后续结果一并写（避免中间态）
  let pendingClear = false;
  const pre = dispatchPrecheck(state, {
    runningMid: deps.runningMid(sessionId),
    tabId: payload.tabId,
    resume: payload.resume,
    probeOutcome: probe,
  });
  if (pre.kind === 'paused') return { mode: 'paused', state };
  if (pre.kind === 'inflight') {
    return { mode: 'inflight', state, running: pre.running, ...(pre.foreign ? { foreign: true } : {}) };
  }
  if (pre.kind === 'owner-probe') {
    // R3：在途项属于别的标签页且未在跑——交外层在锁外询问原负责标签页后二次进锁
    return { mode: 'owner-probe', state, inflight: pre.inflight };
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
