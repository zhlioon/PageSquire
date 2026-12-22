// chrome.storage.local 的薄封装：类型化读写 + 变更订阅
// 会话/任务为记录级键（R5）：索引键存 id 有序数组，单条记录各占一个键。
// chrome.storage.local 对不同键的 set 天然原子——多标签页并发写不同会话/任务互不覆盖。
import { KEYS, sessionKey, taskKey, pagesKey, subtitleKey, feedbackKey, searchTraceKey, DEFAULT_SETTINGS } from './constants';
import type {
  ChatMessage, PageSourceRecord, SessionSubtitleSource, Settings, Session, SessionMaterials,
  Task, TaskCardSeenRecord, BallAnchor,
} from './types';
import type { VideoFeedbackSnapshot } from './video-feedback';
import { searchQueriesFromOutput } from './search-format';
import { getActiveModelProfile, getModelProfiles, hasInitializedModelProfiles, settingsFromProfile } from './model-profiles';

export { KEYS };

export interface UiState {
  /** 浮窗是否展开（历史兼容字段：仍随手动展开/收起同步写入，新标签页初始态不再读取它，改由 autoExpand 与标签页镜像决定） */
  floatingVisible: boolean;
  /** 悬浮球位置记忆（距边锚点：每轴「距较近边的距离 + 靠哪条边」；拖拽后记忆，跨页面/重启恢复）。
   *  旧记录残留视口坐标 {x,y}，读取处经 ballAnchorFromStored 按当前视口归一兼容，不做迁移写入 */
  ballPos?: BallAnchor;
  /** 面板宽度（U1：拖拽左缘调整后记忆，重开恢复并夹紧视口） */
  panelWidth?: number;
  /** 面板位置（U5：拖拽 header 后记忆，收起重开回到此处；无则按球位锚定展开） */
  panelPos?: { x: number; y: number };
  /** 原位编辑：丢弃确认勾选"不再提醒"后置位（ps.ui 随手记偏好，不进设置页） */
  editNoConfirm?: boolean;
}

/** F3：连接验证状态。
 *  apiKeyFp = 验证时 API Key 的 SHA-256 前 16 hex 指纹（非明文）；
 *  旧记录无该字段 → 视为待重新验证（不报错）。 */
export interface VerifyState {
  llm?: { at: number; ok: boolean; baseUrl?: string; model?: string; apiKeyFp?: string; protocol?: Settings['llmProtocol'] };
  rest?: { at: number; ok: boolean; port?: number; apiKeyFp?: string };
}

export async function getVerifyState(): Promise<VerifyState> {
  const v = (await chrome.storage.local.get(KEYS.verifyState))[KEYS.verifyState] as
    | VerifyState
    | undefined;
  return v ?? {};
}

export async function setVerifyState(patch: VerifyState): Promise<void> {
  const cur = await getVerifyState();
  await chrome.storage.local.set({ [KEYS.verifyState]: { ...cur, ...patch } });
}

/** F1：向导完成标记 */
export async function isWizardDone(): Promise<boolean> {
  const v = (await chrome.storage.local.get(KEYS.wizardDone))[KEYS.wizardDone];
  return v === true;
}

export async function setWizardDone(): Promise<void> {
  await chrome.storage.local.set({ [KEYS.wizardDone]: true });
}

// ===================== F1：向导表单自动暂存草稿 =====================
// 草稿含 API Key：只写本机 chrome.storage.local（与 ps.settings 的 key 同级存储），不进 storage.sync。

/** 向导第①步（AI 字段 + 厂家／套餐联动 UI 态，恢复后下拉与字段值一致） */
export interface WizardDraftLlm {
  baseUrl: string;
  apiKey: string;
  model: string;
  protocol: Settings['llmProtocol'];
  planSel?: { provider: string; label: string } | null;
  planSource?: 'none' | 'user' | 'detected';
  urlSource?: 'empty' | 'manual' | 'preset';
}

/** 向导草稿：step 为用户离开时所在步骤（1/2/3）；llm / rest 各自独立清除 */
export interface WizardDraft {
  step: number;
  llm?: WizardDraftLlm;
  rest?: { port: number; apiKey: string };
}

export async function getWizardDraft(): Promise<WizardDraft | null> {
  const v = (await chrome.storage.local.get(KEYS.wizardDraft))[KEYS.wizardDraft] as WizardDraft | undefined;
  return v && typeof v.step === 'number' ? v : null;
}

/** 部分合并写入（读-改-写单键）：步骤推进与字段输入共用，不覆盖另一部分 */
export async function patchWizardDraft(patch: Partial<WizardDraft>): Promise<void> {
  const cur = await getWizardDraft();
  await chrome.storage.local.set({ [KEYS.wizardDraft]: { ...(cur ?? { step: 1 }), ...patch } });
}

/** 清除某一步的草稿（llm / rest）；两部分都不在了就整键移除 */
export async function clearWizardDraftPart(part: 'llm' | 'rest'): Promise<void> {
  const cur = await getWizardDraft();
  if (!cur || !cur[part]) return;
  const next = { ...cur };
  delete next[part];
  if (!next.llm && !next.rest) await chrome.storage.local.remove(KEYS.wizardDraft);
  else await chrome.storage.local.set({ [KEYS.wizardDraft]: next });
}

/** 向导完成：整键清除 */
export async function clearWizardDraft(): Promise<void> {
  await chrome.storage.local.remove(KEYS.wizardDraft);
}

export async function getSettings(onProfile?: (id: string) => void): Promise<Settings> {
  const v = (await chrome.storage.local.get(KEYS.settings))[KEYS.settings] as
    | Partial<Settings>
    | undefined;
  const settings = { ...DEFAULT_SETTINGS, ...(v ?? {}) };
  const profile = await getActiveModelProfile().catch(() => undefined);
  if (profile) {
    onProfile?.(profile.id);
    return settingsFromProfile(settings, profile);
  }
  if (await hasInitializedModelProfiles()) return { ...settings, llmApiKey: '', llmLimits: undefined };
  if (!settings.llmApiKey) {
    const synced = await getModelProfiles().catch(() => undefined);
    if (synced?.sync && synced.profiles.length) {
      onProfile?.(synced.profiles[0].id);
      return settingsFromProfile(settings, synced.profiles[0]);
    }
  }
  return settings;
}

/** 内容脚本只需要本机界面偏好，不读取模型密钥。 */
export async function getLocalUiSettings(): Promise<Settings> {
  const v = (await chrome.storage.local.get(KEYS.settings))[KEYS.settings] as Partial<Settings> | undefined;
  return { ...DEFAULT_SETTINGS, ...(v ?? {}), llmApiKey: '' };
}

export async function setSettings(patch: Partial<Settings>): Promise<void> {
  const cur = ((await chrome.storage.local.get(KEYS.settings))[KEYS.settings] ?? {}) as Partial<Settings>;
  const next = { ...cur, ...patch };
  if (await hasInitializedModelProfiles()) {
    delete next.llmApiKey;
    delete next.llmBaseUrl;
    delete next.llmModel;
    delete next.llmProtocol;
    delete next.llmLimits;
  }
  await chrome.storage.local.set({ [KEYS.settings]: next });
}

export async function getActiveSessionId(): Promise<string | undefined> {
  const v = (await chrome.storage.local.get(KEYS.activeSessionId))[KEYS.activeSessionId];
  return v as string | undefined;
}

export async function setActiveSessionId(id: string | undefined): Promise<void> {
  if (id === undefined) await chrome.storage.local.remove(KEYS.activeSessionId);
  else await chrome.storage.local.set({ [KEYS.activeSessionId]: id });
}

// ===================== 旧格式迁移（整表 map → 记录级键） =====================

/** 旧格式特征：ps.sessions / ps.tasks 是 Record<id, T>（新格式为 string[] 索引） */
function isLegacyMap(v: unknown): boolean {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const MIG_KEY = 'ps.storage.migrating';
const MIG_TTL = 10_000;

/** 一次性迁移：检测到旧整表格式即拆分写入记录键并更新索引（幂等）。
 *  多上下文并发：固定迁移锁键（owner+时间戳，TTL 内他人等待，超时可抢占）；
 *  极端交错下漏并入索引的记录由 sweepOrphans() 的孤儿调和兜底。 */
export async function ensureMigrated(): Promise<void> {
  for (let round = 0; round < 3; round++) {
    const raw = await chrome.storage.local.get([KEYS.sessions, KEYS.tasks]);
    if (!isLegacyMap(raw[KEYS.sessions]) && !isLegacyMap(raw[KEYS.tasks])) return;

    // 抢锁（无锁或锁过期时写入自己的锁）
    const lockRaw = (await chrome.storage.local.get(MIG_KEY))[MIG_KEY] as
      | { owner: string; at: number }
      | undefined;
    const me = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    if (!lockRaw || Date.now() - lockRaw.at > MIG_TTL) {
      await chrome.storage.local.set({ [MIG_KEY]: { owner: me, at: Date.now() } });
    }
    const cur = (await chrome.storage.local.get(MIG_KEY))[MIG_KEY] as
      | { owner: string; at: number }
      | undefined;
    if (cur?.owner !== me) {
      // 他人持锁：等其完成（旧格式消失即返回），锁过期再重试抢锁
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const r2 = await chrome.storage.local.get([KEYS.sessions, KEYS.tasks, MIG_KEY]);
        if (!isLegacyMap(r2[KEYS.sessions]) && !isLegacyMap(r2[KEYS.tasks])) return;
        const lk = r2[MIG_KEY] as { owner: string; at: number } | undefined;
        if (!lk || Date.now() - lk.at > MIG_TTL) break;
      }
      continue; // 重试抢锁
    }

    // 持锁迁移：重读最新数据，拆分写入记录键 + 索引，清旧键
    try {
      const fresh = await chrome.storage.local.get([
        KEYS.sessions,
        KEYS.tasks,
        'ps.taskOrder',
      ]);
      const write: Record<string, unknown> = {};
      const sMap = fresh[KEYS.sessions];
      if (isLegacyMap(sMap)) {
        const map = sMap as Record<string, Session>;
        for (const s of Object.values(map)) {
          if (s && s.id) write[sessionKey(s.id)] = s;
        }
        write[KEYS.sessions] = Object.keys(map);
      }
      const tMap = fresh[KEYS.tasks];
      if (isLegacyMap(tMap)) {
        const map = tMap as Record<string, Task>;
        const orderRaw = fresh['ps.taskOrder'];
        const order = Array.isArray(orderRaw)
          ? (orderRaw as string[]).filter((id) => !!map[id])
          : [];
        const extra = Object.keys(map).filter((id) => !order.includes(id)); // 不在旧 order 的孤儿也保留
        for (const id of [...order, ...extra]) write[taskKey(id)] = map[id];
        write[KEYS.tasks] = [...order, ...extra];
        write['ps.taskOrder'] = []; // 同一次原子写内置空（防中断残留旧值），随后再删键
      }
      if (Object.keys(write).length > 0) await chrome.storage.local.set(write);
      if (isLegacyMap(tMap)) await chrome.storage.local.remove('ps.taskOrder').catch(() => undefined); // 旧 order 键退役
    } finally {
      await chrome.storage.local.remove(MIG_KEY).catch(() => undefined);
    }
  }
}

/** 索引合并（读-改-写 + 读回校验重试）：把 ids 中不在索引的并入，返回最终索引。
 *  校验重试消除两上下文并发合并时 last-writer-wins 丢成员的窗口。 */
async function mergeIndex(indexKey: string, ids: string[]): Promise<string[]> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const raw = (await chrome.storage.local.get(indexKey))[indexKey];
    if (isLegacyMap(raw)) {
      await ensureMigrated(); // 撞上迁移中态：等迁移完再试
      continue;
    }
    const idx = Array.isArray(raw) ? (raw as string[]) : [];
    const missing = ids.filter((id) => !idx.includes(id));
    if (missing.length === 0) return idx;
    const merged = [...idx, ...missing];
    await chrome.storage.local.set({ [indexKey]: merged });
    const back = (await chrome.storage.local.get(indexKey))[indexKey];
    if (Array.isArray(back) && ids.every((id) => (back as string[]).includes(id))) {
      return back as string[];
    }
    // 被并发写覆盖：重试合并
  }
  return (await chrome.storage.local.get(indexKey))[indexKey] as string[];
}

/** 从索引移除成员（读-改-写；并发下多余成员无害） */
async function removeFromIndex(indexKey: string, id: string): Promise<void> {
  const raw = (await chrome.storage.local.get(indexKey))[indexKey];
  if (!Array.isArray(raw)) return;
  const next = (raw as string[]).filter((x) => x !== id);
  if (next.length !== (raw as string[]).length) {
    await chrome.storage.local.set({ [indexKey]: next });
  }
}

/** 读索引；旧格式先迁移再读 */
async function readIndex(indexKey: string): Promise<string[]> {
  const raw = (await chrome.storage.local.get(indexKey))[indexKey];
  if (isLegacyMap(raw)) {
    await ensureMigrated();
    const reread = (await chrome.storage.local.get(indexKey))[indexKey];
    return Array.isArray(reread) ? (reread as string[]) : [];
  }
  return Array.isArray(raw) ? (raw as string[]) : [];
}

/** 孤儿调和：记录存在但不在索引 → 并入索引；材料孤儿键（ps.sub./ps.fb./ps.srch. 对应的
 *  会话记录已不存在）连带删除（路C）。全量扫（get(null)），供各上下文启动时调用。
 *  getKeys 在本环境不可用（旧内核）时跳过材料孤儿清理，不报错。 */
export async function sweepOrphans(): Promise<void> {
  await ensureMigrated();
  const all = (await chrome.storage.local.get(null)) as Record<string, unknown>;
  const sIds: string[] = [];
  const tIds: string[] = [];
  for (const k of Object.keys(all)) {
    if (k.startsWith('ps.s.')) sIds.push(k.slice('ps.s.'.length));
    else if (k.startsWith('ps.t.')) tIds.push(k.slice('ps.t.'.length));
  }
  if (sIds.length > 0) await mergeIndex(KEYS.sessions, sIds);
  if (tIds.length > 0) await mergeIndex(KEYS.tasks, tIds);
  // 材料孤儿键：前缀 → 会话 id，会话记录不在了就删（对照会话级联删除的同一语义，
  // 覆盖级联删除被跳过的残留，如旧版本升级中途留下的）
  const localWithKeys = chrome.storage.local as { getKeys?: () => Promise<string[]> };
  if (typeof localWithKeys.getKeys !== 'function') return;
  const keys = await localWithKeys.getKeys();
  const prefixes = ['ps.sub.', 'ps.fb.', 'ps.srch.'] as const;
  const orphans = keys.filter((k) => {
    const prefix = prefixes.find((p) => k.startsWith(p));
    if (!prefix) return false;
    return !sIds.includes(k.slice(prefix.length));
  });
  if (orphans.length > 0) await chrome.storage.local.remove(orphans);
}

// ===================== 会话（记录级键） =====================

/** 读取全部会话（索引 → 批量取记录） */
export async function getSessions(): Promise<Record<string, Session>> {
  const idx = await readIndex(KEYS.sessions);
  if (idx.length === 0) return {};
  const keys = idx.map(sessionKey);
  const recs = (await chrome.storage.local.get(keys)) as Record<string, Session>;
  const out: Record<string, Session> = {};
  for (const id of idx) {
    const s = recs[sessionKey(id)];
    if (s) out[id] = s;
  }
  return out;
}

export async function getSessionRecord(id: string): Promise<Session | null> {
  const v = (await chrome.storage.local.get(sessionKey(id)))[sessionKey(id)] as
    | Session
    | undefined;
  return v ?? null;
}

/** 写会话记录前的材料剥离（路C）：会话记录不再承载 subtitleSource/videoFeedback。
 *  没搬家的旧对象（仍带旧内联字段）流回任何写路径时剥掉字段，同时把它们挽救进对应
 *  独立键——但只在独立键尚不存在时才写，绝不覆盖已有数据。剥离与挽救并入同一个
 *  chrome.storage.local.set 载荷（对不同键同一次 set 天然原子），供 putSessionRecord 与
 *  组合写（appendUserMessageWithPageSource）共用，保证两条落盘路径行为一致。 */
export async function sessionRecordWrite(s: Session): Promise<Record<string, unknown>> {
  const inline = s as Session & { subtitleSource?: SessionSubtitleSource; videoFeedback?: VideoFeedbackSnapshot[] };
  const record: Session = { ...s };
  delete (record as { subtitleSource?: unknown }).subtitleSource;
  delete (record as { videoFeedback?: unknown }).videoFeedback;
  const write: Record<string, unknown> = { [sessionKey(s.id)]: record };
  if (inline.subtitleSource !== undefined || inline.videoFeedback !== undefined) {
    const cur = await chrome.storage.local.get([subtitleKey(s.id), feedbackKey(s.id)]);
    if (inline.subtitleSource !== undefined && cur[subtitleKey(s.id)] === undefined) {
      write[subtitleKey(s.id)] = inline.subtitleSource;
    }
    if (inline.videoFeedback !== undefined && cur[feedbackKey(s.id)] === undefined) {
      write[feedbackKey(s.id)] = inline.videoFeedback;
    }
  }
  return write;
}

/** 写单个会话记录（新 id 自动并入索引）。只写本会话键 + 必要时的索引合并，不碰其他会话；
 *  旧内联材料字段按 sessionRecordWrite 剥离并挽救到独立键。 */
export async function putSessionRecord(s: Session): Promise<void> {
  await chrome.storage.local.set(await sessionRecordWrite(s));
  await mergeIndex(KEYS.sessions, [s.id]);
}

/** 删除单个会话（记录 + 出索引） */
export async function deleteSessionRecord(id: string): Promise<void> {
  await chrome.storage.local.remove(sessionKey(id));
  await removeFromIndex(KEYS.sessions, id);
}

// ===================== 会话原材料（路C：ps.sub. / ps.fb. 独立键） =====================

/** 路C 一次性搬家：遍历会话索引，把旧内联的 subtitleSource/videoFeedback 与消息上的
 *  search.output 搬进各自独立键（ps.sub./ps.fb./ps.srch.），剥净字段后的会话记录与这些
 *  独立键（含搬完标记）放在同一个 chrome.storage.local.set 里写入（对不同键同一次 set
 *  天然原子）——中途崩溃重跑不丢数据：独立键只写「尚不存在」的，srch 条目只补「尚没有」
 *  的 mid，标记与数据同批落盘，标记在即整轮搬完、启动不再遍历。读取处处回落旧内联字段，
 *  搬家没轮到也不影响使用。返回是否本次执行了迁移（幂等，标记存在即直接返回 false）。 */
export async function migrateSessionMaterials(
  /** 会话锁（如 lib/sessions 的 withSessionLock）：每个会话的「重读 → 组装 → set」在锁内
   *  执行，启动期间并发的会话写入（session.op 全走同一把锁）不会被搬家用旧副本覆盖。
   *  shared 层不反向依赖 lib，由调用方（background/index.ts）传入；缺省不锁（Node 单测）。 */
  lock?: (sessionId: string, fn: () => Promise<void>) => Promise<void>,
): Promise<boolean> {
  const flag = (await chrome.storage.local.get(KEYS.materialsMigrated))[KEYS.materialsMigrated];
  if (flag === true) return false;
  const idx = await readIndex(KEYS.sessions);
  // 粗筛（锁外）：只对记录里还有旧内联材料或未搬迁搜索原始记录的会话取锁；
  // 锁内还会重读定案——粗筛读到的旧副本不作为写入依据
  const needs: string[] = [];
  for (const id of idx) {
    const raw = (await chrome.storage.local.get(sessionKey(id)))[sessionKey(id)] as
      | (Session & { subtitleSource?: SessionSubtitleSource; videoFeedback?: VideoFeedbackSnapshot[]; messages?: ChatMessage[] })
      | undefined;
    if (!hasLegacyMaterials(raw)) continue;
    needs.push(id);
  }
  for (const id of needs) {
    const run = async (): Promise<void> => {
      // 锁内重读定案：并发的会话写入若先于本轮进入同一把锁，这里读到的已包含；
      // 若记录已被并发写剥净（或本轮已搬过），跳过不写
      const raw = (await chrome.storage.local.get(sessionKey(id)))[sessionKey(id)] as
        | (Session & { subtitleSource?: SessionSubtitleSource; videoFeedback?: VideoFeedbackSnapshot[]; messages?: ChatMessage[] })
        | undefined;
      if (!raw || !hasLegacyMaterials(raw)) return;
      const messages = Array.isArray(raw.messages) ? raw.messages : [];
      const inlineSub = raw.subtitleSource;
      const inlineFb = raw.videoFeedback;
      // 带 search 的消息：output 非空（旧内联）才需要搬；必须有 mid 才能落到 ps.srch.<id>[mid]
      const searchMsgs = messages.filter(
        (m) => m.search && Array.isArray(m.search.output) && m.search.output.length > 0 && !!m.mid,
      );
      if (inlineSub === undefined && inlineFb === undefined && searchMsgs.length === 0) return;
      const record: Session = { ...raw, messages };
      delete (record as { subtitleSource?: unknown }).subtitleSource;
      delete (record as { videoFeedback?: unknown }).videoFeedback;
      // 独立键「已存在不覆盖」也按锁内现状判断，绝不拿粗筛时的旧快照做依据
      const existing = await chrome.storage.local.get([subtitleKey(id), feedbackKey(id), searchTraceKey(id)]);
      const write: Record<string, unknown> = {};
      record.messages = messages.map((m) => {
        if (!(m.search && Array.isArray(m.search.output) && m.search.output.length > 0 && !!m.mid)) return m;
        const srchMap = (existing[searchTraceKey(id)] ?? {}) as Record<string, unknown[]>;
        if (srchMap[m.mid!] === undefined) {
          const nextMap = { ...srchMap, [m.mid!]: m.search!.output };
          write[searchTraceKey(id)] = nextMap;
        }
        const queries = Array.isArray(m.search!.queries) ? m.search!.queries : searchQueriesFromOutput(m.search!.output);
        return { ...m, search: { ...m.search!, output: [], queries } };
      });
      if (inlineSub !== undefined && existing[subtitleKey(id)] === undefined) {
        write[subtitleKey(id)] = inlineSub;
      }
      if (inlineFb !== undefined && existing[feedbackKey(id)] === undefined) {
        write[feedbackKey(id)] = inlineFb;
      }
      write[sessionKey(id)] = record;
      // 会话记录与其独立键一次原子 set（对不同键同一次 set 天然原子）
      await chrome.storage.local.set(write);
    };
    if (lock) await lock(id, run);
    else await run();
  }
  // 搬完标记在全部会话处理完后写；标记与各会话数据不在同一 set 也不影响幂等——
  // 中途崩溃时标记未落，下次启动对已搬会话重入（锁内重读发现已剥净即跳过），不丢数据
  await chrome.storage.local.set({ [KEYS.materialsMigrated]: true });
  return true;
}

/** 会话记录是否还带着路C 前的旧数据（旧内联材料，或消息上未搬进 ps.srch. 的搜索原始记录）。
 *  raw 按不可信输入处理：messages 非数组、search.output 非数组都按「没有」对待。 */
function hasLegacyMaterials(
  raw?: (Session & { subtitleSource?: SessionSubtitleSource; videoFeedback?: VideoFeedbackSnapshot[]; messages?: ChatMessage[] }) | undefined,
): boolean {
  if (!raw) return false;
  if (raw.subtitleSource !== undefined || raw.videoFeedback !== undefined) return true;
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  return messages.some(
    (m) => m.search && Array.isArray(m.search.output) && m.search.output.length > 0 && !!m.mid,
  );
}

/** 旧记录的内联材料字段（路C 升级前的形状）：读取路径的回落数据源 */
type InlineMaterials = Session & { subtitleSource?: SessionSubtitleSource; videoFeedback?: VideoFeedbackSnapshot[] };

/** 读会话字幕原文（路C）：独立键优先；没有时回落会话记录里的旧内联字段（未搬家的旧对话）。 */
export async function getSubtitleSource(sessionId: string): Promise<SessionSubtitleSource | undefined> {
  const [raw, session] = await Promise.all([
    chrome.storage.local.get(subtitleKey(sessionId)),
    getSessionRecord(sessionId),
  ]);
  const sub = (raw[subtitleKey(sessionId)] ?? (session as InlineMaterials | null)?.subtitleSource) as
    | SessionSubtitleSource
    | undefined;
  return sub && typeof sub === 'object' ? sub : undefined;
}

/** 读会话弹幕评论快照列表（路C）：独立键优先；没有时回落旧内联字段；非数组按空数组处理
 *  （存储数据按不可信输入对待）。 */
export async function getSessionFeedback(sessionId: string): Promise<VideoFeedbackSnapshot[]> {
  const [raw, session] = await Promise.all([
    chrome.storage.local.get(feedbackKey(sessionId)),
    getSessionRecord(sessionId),
  ]);
  const fb = (raw[feedbackKey(sessionId)] ?? (session as InlineMaterials | null)?.videoFeedback) as
    | VideoFeedbackSnapshot[]
    | undefined;
  return Array.isArray(fb) ? fb : [];
}

/** 一次读完会话的两类原材料（ps.sub. + ps.fb.，回落旧内联字段）；读失败按空处理——
 *  调用方（界面装载、后台 chat.start）对缺材料本就有「没有字幕/没有快照」的正常路径。 */
export async function getSessionMaterials(sessionId: string): Promise<SessionMaterials> {
  try {
    const [raw, session] = await Promise.all([
      chrome.storage.local.get([subtitleKey(sessionId), feedbackKey(sessionId)]),
      getSessionRecord(sessionId),
    ]);
    const inline = session as InlineMaterials | null;
    const sub = (raw[subtitleKey(sessionId)] ?? inline?.subtitleSource) as SessionSubtitleSource | undefined;
    const fb = (raw[feedbackKey(sessionId)] ?? inline?.videoFeedback) as VideoFeedbackSnapshot[] | undefined;
    return {
      ...(sub && typeof sub === 'object' ? { subtitleSource: sub } : {}),
      ...(Array.isArray(fb) && fb.length ? { videoFeedback: fb } : {}),
    };
  } catch {
    return {};
  }
}

/** 删除会话的全部原材料键（会话删除/过期清理级联调用，对照 deletePageSources）。 */
export async function deleteSessionMaterials(sessionId: string): Promise<void> {
  await chrome.storage.local.remove([subtitleKey(sessionId), feedbackKey(sessionId), searchTraceKey(sessionId)]);
}

// ===================== 联网搜索原始记录（路C：ps.srch.<sessionId>） =====================

/** 搜索原始记录表：助手消息 mid → 该轮完整协议项数组（ps.srch.<sessionId> 整键存取） */
export type SearchOutputMap = Record<string, Array<Record<string, unknown>>>;

/** 读会话的搜索原始记录（无记录/损坏时返回空表，按不可信输入处理） */
export async function getSearchOutputs(sessionId: string): Promise<SearchOutputMap> {
  const v = (await chrome.storage.local.get(searchTraceKey(sessionId)))[searchTraceKey(sessionId)] as
    | SearchOutputMap
    | undefined;
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

/** 写一条搜索原始记录（读-改-写整键；调用方在发出终态消息前调用，同一轮串行）。
 *  每条消息的记录只写一次（done/error/stopped 前），与其他轮次按 mid 互不覆盖。 */
export async function putSearchOutput(sessionId: string, mid: string, output: Array<Record<string, unknown>>): Promise<void> {
  const map = await getSearchOutputs(sessionId);
  map[mid] = output;
  await chrome.storage.local.set({ [searchTraceKey(sessionId)]: map });
}

// ===================== 页面正文记录（R2：每会话每页只存最新一份整页正文） =====================

/** 页面正文记录表：归一化 URL → 记录（ps.pages.<sessionId> 整键存取） */
export type PageSourceMap = Record<string, PageSourceRecord>;

/** 读取会话的全部页面记录（无记录/损坏时返回空表，按不可信输入处理） */
export async function getPageSources(sessionId: string): Promise<PageSourceMap> {
  const v = (await chrome.storage.local.get(pagesKey(sessionId)))[pagesKey(sessionId)] as
    | PageSourceMap
    | undefined;
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

/** 写会话的页面记录表（整键覆盖；调用方在会话锁内做读改写） */
export async function putPageSources(sessionId: string, map: PageSourceMap): Promise<void> {
  await chrome.storage.local.set({ [pagesKey(sessionId)]: map });
}

/** 删除会话的页面记录键（会话删除/过期清理级联调用） */
export async function deletePageSources(sessionId: string): Promise<void> {
  await chrome.storage.local.remove(pagesKey(sessionId));
}

// ===================== 任务（记录级键） =====================

/** 旧版待确认记录已经完成转写，保留卡片与任务内容，按已生成的完成态读取。 */
function normalizeTask(task: Task): Task {
  return task.status === 'review' ? { ...task, status: 'ready' } : task;
}

/** 读取全部任务（索引 → 批量取记录） */
export async function getTasks(): Promise<Record<string, Task>> {
  const idx = await readIndex(KEYS.tasks);
  if (idx.length === 0) return {};
  const keys = idx.map(taskKey);
  const recs = (await chrome.storage.local.get(keys)) as Record<string, Task>;
  const out: Record<string, Task> = {};
  for (const id of idx) {
    const t = recs[taskKey(id)];
    if (t) out[id] = normalizeTask(t);
  }
  return out;
}

/** 任务索引（入队序 = FIFO 消费序） */
export async function getTaskIndex(): Promise<string[]> {
  return readIndex(KEYS.tasks);
}

export async function getTaskRecord(id: string): Promise<Task | null> {
  const v = (await chrome.storage.local.get(taskKey(id)))[taskKey(id)] as Task | undefined;
  return v ? normalizeTask(v) : null;
}

/** 写单个任务记录（新 id 自动并入索引） */
export async function putTaskRecord(t: Task): Promise<void> {
  await chrome.storage.local.set({ [taskKey(t.id)]: normalizeTask(t) });
  await mergeIndex(KEYS.tasks, [t.id]);
}

/** 单任务更新：只读-改-写该任务自己的记录键，与其他任务的并发更新互不影响 */
export async function updateTask(id: string, patch: Partial<Task>): Promise<Task | null> {
  const t = await getTaskRecord(id);
  if (!t) return null;
  const next = normalizeTask({ ...t, ...patch, updatedAt: Date.now() });
  await chrome.storage.local.set({ [taskKey(id)]: next });
  return next;
}

/** 删除单个任务（记录 + 出索引，与 deleteSessionRecord 同风格）。
 *  注意：运行中任务的删除须先停到终态再调（防 processTask 在途读-改-写复活记录）。 */
export async function deleteTask(id: string): Promise<void> {
  await chrome.storage.local.remove(taskKey(id));
  await removeFromIndex(KEYS.tasks, id);
  // R10：任务删除顺带清掉已读表条目（记录不在了条目只增无益）。best-effort，不阻塞删除主链路
  await removeTaskCardSeenEntries([id]).catch(() => undefined);
}

// ===================== 任务「已看」表（ps.taskCardSeen） =====================

// 本上下文内对该表的整表写共用一条串行队列：逐个排队执行、互不重叠——标记与标记、
// 标记与删除清理之间都不会交错出「过期读取的整表写互相覆盖」的丢条目窗口。操作抛错
// 原样传给调用方，队列本身吞掉拒绝继续跑后续操作，不会卡死
let seenWriteChain: Promise<unknown> = Promise.resolve();
function enqueueSeenWrite<T>(op: () => Promise<T>): Promise<T> {
  const run = seenWriteChain.then(op, op);
  seenWriteChain = run.catch(() => undefined);
  return run;
}

/** 标记某任务卡片已看（读到笔记卡片路径，D2 入口②）。幂等（已有条目直接返回，保留第一次的时刻）。
 *  并发保证分两层：
 *  - 同一上下文内：所有对已看表的写经串行队列逐个执行，不重叠、不丢（白盒单测覆盖
 *    ≥8 路并发标记、标记与删除并发）；
 *  - 跨上下文（多标签页同时整表写）的极端时序：对方基于过期读取的整表写在本方回读校验
 *    通过之后才落盘，可能丢一条，回读校验防不住该窗口。面板一侧自愈：卡片此时仍在视野内，
 *    未读判定会把卡片重新纳入观察、再次触发标记落盘。不为「绝对不丢」引入跨上下文锁或
 *    改存储结构，复杂度超出本项需要 */
export async function markTaskCardSeen(taskId: string, at = Date.now()): Promise<void> {
  return enqueueSeenWrite(async () => {
    // 有界重试防的是跨标签页的交错（同上下文内的交错已由队列消除）：回读发现本条目
    // 被对方过期整表写覆盖时，重读合并对方条目再写回
    for (let attempt = 0; attempt < 4; attempt++) {
      const cur = (await chrome.storage.local.get(KEYS.taskCardSeen))[KEYS.taskCardSeen] as
        | TaskCardSeenRecord
        | undefined;
      const record: TaskCardSeenRecord = cur && typeof cur === 'object' ? { ...cur } : {};
      if (record[taskId] !== undefined) return;
      record[taskId] = at;
      await chrome.storage.local.set({ [KEYS.taskCardSeen]: record });
      const back = (await chrome.storage.local.get(KEYS.taskCardSeen))[KEYS.taskCardSeen] as
        | TaskCardSeenRecord
        | undefined;
      if (back && typeof back === 'object' && back[taskId] !== undefined) return;
    }
  });
}

/** 批量记为已看：一次读-改-写把多个 taskId 补齐（进入后台任务的 ackDone 用——一次开层
 *  可能把全部 ready/failed 任务记为已看，逐条调用会放大读-改-写次数）。幂等（已有条目
 *  保留原时刻）。并发保证与 markTaskCardSeen 相同：同上下文走同一条串行队列；跨上下文
 *  的极端时序用有界重试的回读校验兜底（见 markTaskCardSeen 注释） */
export async function markTaskCardsSeen(taskIds: string[], at = Date.now()): Promise<void> {
  if (taskIds.length === 0) return;
  return enqueueSeenWrite(async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const cur = (await chrome.storage.local.get(KEYS.taskCardSeen))[KEYS.taskCardSeen] as
        | TaskCardSeenRecord
        | undefined;
      const record: TaskCardSeenRecord = cur && typeof cur === 'object' ? { ...cur } : {};
      const missing = taskIds.filter((id) => record[id] === undefined);
      if (missing.length === 0) return;
      for (const id of missing) record[id] = at;
      await chrome.storage.local.set({ [KEYS.taskCardSeen]: record });
      const back = (await chrome.storage.local.get(KEYS.taskCardSeen))[KEYS.taskCardSeen] as
        | TaskCardSeenRecord
        | undefined;
      if (back && typeof back === 'object' && taskIds.every((id) => back[id] !== undefined)) return;
    }
  });
}

/** 从已看表移除条目（读-改-写；键不存在或无命中时不写）。与标记共用同一串行队列。
 *  两个调用方：任务删除顺带清条目（R10，条目只增无益）、任务重新排队清条目（D3：
 *  重试/续跑之后再失败或再完成重新算没看过） */
export async function removeTaskCardSeenEntries(ids: string[]): Promise<void> {
  return enqueueSeenWrite(async () => {
    const cur = (await chrome.storage.local.get(KEYS.taskCardSeen))[KEYS.taskCardSeen] as
      | TaskCardSeenRecord
      | undefined;
    if (!cur || typeof cur !== 'object') return;
    const next: TaskCardSeenRecord = {};
    let changed = false;
    for (const [k, v] of Object.entries(cur)) {
      if (ids.includes(k)) {
        changed = true;
        continue;
      }
      next[k] = v;
    }
    if (changed) await chrome.storage.local.set({ [KEYS.taskCardSeen]: next });
  });
}

/** D4 一次性升级迁移：首次以「按已看表判定提醒」的新版运行时，把当时全部 ready/failed
 *  任务记为已看（只提醒之后新出现的），以 KEYS.taskSeenMigrated 为版本标记。ps.taskCardSeen
 *  键在存量用户机器上已存在（可能为空表），键的存在性不再是迁移依据。同一上下文内经串行
 *  队列执行；多标签页并发也幂等——记已看是单调合并、标记写入同值，交错只会多写一次等价内容。
 *  顺带尽力清除退役的 ps.taskAckAt（失败不阻塞）。返回是否本次执行了迁移 */
export async function ensureTaskCardSeenMigrated(): Promise<boolean> {
  return enqueueSeenWrite(async () => {
    const flag = (await chrome.storage.local.get(KEYS.taskSeenMigrated))[KEYS.taskSeenMigrated];
    if (flag === true) return false;
    const tasks = Object.values(await getTasks());
    const ids = tasks.filter((t) => t.status === 'ready' || t.status === 'failed').map((t) => t.id);
    const cur = (await chrome.storage.local.get(KEYS.taskCardSeen))[KEYS.taskCardSeen] as
      | TaskCardSeenRecord
      | undefined;
    const record: TaskCardSeenRecord = cur && typeof cur === 'object' ? { ...cur } : {};
    const at = Date.now();
    for (const id of ids) if (record[id] === undefined) record[id] = at;
    await chrome.storage.local.set({ [KEYS.taskSeenMigrated]: true, [KEYS.taskCardSeen]: record });
    await chrome.storage.local.remove('ps.taskAckAt').catch(() => undefined);
    return true;
  });
}

// ===================== UI / 快捷指令 =====================

export async function getUiState(): Promise<UiState> {
  const v = (await chrome.storage.local.get(KEYS.ui))[KEYS.ui] as Partial<UiState> | undefined;
  return { floatingVisible: false, ...(v ?? {}) };
}

export async function setUiState(patch: Partial<UiState>): Promise<void> {
  const cur = await getUiState();
  await chrome.storage.local.set({ [KEYS.ui]: { ...cur, ...patch } });
}

export interface QuickCommand {
  id: string;
  label: string;
  prompt: string;
}

export async function getQuickCommands(): Promise<QuickCommand[]> {
  const v = (await chrome.storage.local.get(KEYS.quickCommands))[KEYS.quickCommands] as
    | QuickCommand[]
    | undefined;
  return Array.isArray(v) ? v : [];
}

export async function setQuickCommands(cmds: QuickCommand[]): Promise<void> {
  await chrome.storage.local.set({ [KEYS.quickCommands]: cmds });
}

/** storage 变更订阅（返回取消函数）。仅关心 ps. 前缀键（索引 ps.sessions / ps.tasks 与记录键 ps.s.x、ps.t.x 均覆盖）。 */
export function onStorageChanged(cb: (key: string, newValue: unknown, oldValue: unknown) => void): () => void {
  const listener = (
    changes: Record<string, chrome.storage.StorageChange>,
    area: string,
  ) => {
    if (area !== 'local') return;
    for (const [key, change] of Object.entries(changes)) {
      if (key.startsWith('ps.')) cb(key, change.newValue, change.oldValue);
    }
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
