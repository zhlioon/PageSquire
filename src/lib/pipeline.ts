// 转写→打标→写入 管线（共享执行器：SW 与 offscreen 均可运行，storage 锁互斥）
// 全部状态落盘 chrome.storage.local；串行消费 queued；waiting-rest 由独立轮询恢复
import type { Settings, Task } from '../shared/types';
import { DEFAULT_TRANSCRIBE_PROMPT, REST_POLL_INTERVAL } from '../shared/constants';
import {
  getSettings,
  getTasks,
  getTaskIndex,
  getTaskRecord,
  putTaskRecord,
  updateTask,
} from '../shared/storage';
import { restConnFromSettings, probeRest, putNote, getVaultFile, type RestConn } from './localRest';
import { getVideoInfo, fetchSubtitle, formatSubtitleText } from './bilibili';
import { streamChat, type StreamDoneMeta } from './llm';
import { runTagging, composeNote, composeRawSubtitleArchive, stripDuplicateH1 } from './tagging';
import { markMessageArchived } from './sessions';
import { sanitizeFileName, cleanBiliTitle, localDateTime, uid } from '../shared/util';

/** 执行器标识：'sw' | 'offscreen'（初始化时注入） */
let OWNER = 'sw';
export function setPipelineOwner(owner: 'sw' | 'offscreen'): void {
  OWNER = owner;
}

const LOCK_KEY = 'ps.queue.lock';
const LOCK_TTL = 45_000;

async function notifySw(title: string, message: string, id?: string): Promise<void> {
  // D6 任务系统通知默认全关：settings.taskNotifications !== true 一律不发
  // （review 就绪/写入完成/失败/等待 Obsidian 等状态由悬浮球红点与任务 Tab 徽标呈现）
  const settings = await getSettings().catch(() => null);
  if (!settings || settings.taskNotifications !== true) return;
  // 通知职责在 service worker。SW 上下文直接创建通知——runtime.sendMessage 不会送达发送者
  // 自身，此前在"无其他扩展页打开"时管线通知会静默丢失（验收缺陷 #2 的"无 toast"因素）；
  // offscreen 等无 notifications 权限的上下文仍经消息转发（会唤醒 SW）。
  if (chrome.notifications?.create) {
    const options = {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title,
      message,
      priority: 2,
    } as const;
    try {
      if (id) void chrome.notifications.create(id, options);
      else void chrome.notifications.create(options);
      return;
    } catch { /* 落回消息转发 */ }
  }
  void chrome.runtime
    .sendMessage({ type: 'ps.notify', title, message, ...(id ? { notifId: id } : {}) })
    .catch(() => undefined);
}

/** 存活心跳：执行期间定期调用扩展 API，防止 SW idle 退出（同时续锁）。
 *  验收缺陷 #1：getPlatformInfo 对 Edge 153 idle 回收的保活不够稳——叠加一个非 ps. 前缀的
 *  storage 写（ps. 前缀会触发自家监听器刷角标/踢管线，故用 sw.hb；所有监听器均过滤 ps. 前缀，互不可见）。 */
let heartbeat: ReturnType<typeof setInterval> | null = null;
function startHeartbeat(): void {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    void chrome.runtime.getPlatformInfo(() => undefined);
    void chrome.storage.local.set({ 'sw.hb': Date.now() }).catch(() => undefined);
    void renewLock();
  }, 20_000);
}
function stopHeartbeat(): void {
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

async function readLock(): Promise<{ owner: string; at: number } | undefined> {
  const v = (await chrome.storage.local.get(LOCK_KEY))[LOCK_KEY] as
    | { owner: string; at: number }
    | undefined;
  return v;
}
async function renewLock(): Promise<void> {
  const cur = await readLock();
  if (cur?.owner === OWNER) {
    await chrome.storage.local.set({ [LOCK_KEY]: { owner: OWNER, at: Date.now() } });
  }
}

/** 串行执行器状态 + 队列锁 */
let processing = false;

export function kickPipeline(): void {
  if (processing) return;
  void loop();
}

async function loop(): Promise<void> {
  processing = true;
  try {
    for (;;) {
      const lock = await readLock();
      if (lock && lock.owner !== OWNER && Date.now() - lock.at < LOCK_TTL) {
        break; // 另一个执行器（SW 或 offscreen）正在处理
      }
      const task = await pickNext();
      if (!task) break;
      // 抢锁（写自己的锁，覆盖过期锁）
      await chrome.storage.local.set({ [LOCK_KEY]: { owner: OWNER, at: Date.now() } });
      startHeartbeat();
      try {
        await processTask(task);
      } finally {
        stopHeartbeat();
        const cur = await readLock();
        if (cur?.owner === OWNER) await chrome.storage.local.remove(LOCK_KEY);
      }
    }
  } finally {
    processing = false;
  }
  // 循环退出后：可能存在 waiting-rest 任务，交给轮询器
  void scheduleWaitingRestPoll();
}

async function pickNext(): Promise<Task | null> {
  const [tasks, order] = await Promise.all([getTasks(), getTaskIndex()]);
  const runnable = order
    .map((id) => tasks[id])
    .filter((t): t is Task => !!t && t.status === 'queued');
  if (runnable.length === 0) return null;
  // 先进先出
  return runnable[0];
}

/** waiting-rest 恢复轮询（独立于串行执行器，不阻塞队列） */
let waitingTimer: ReturnType<typeof setInterval> | null = null;
function scheduleWaitingRestPoll(): void {
  if (waitingTimer) return;
  waitingTimer = setInterval(async () => {
    const tasks = await getTasks();
    const waiting = Object.values(tasks).filter((t) => t.status === 'waiting-rest');
    if (waiting.length === 0) {
      if (waitingTimer) clearInterval(waitingTimer);
      waitingTimer = null;
      return;
    }
    const settings = await getSettings();
    const probe = await probeRest(restConnFromSettings(settings)).catch(() => null);
    if (probe?.ok) {
      for (const t of waiting) {
        await updateTask(t.id, { status: 'queued', error: undefined });
      }
      kickPipeline();
    }
  }, REST_POLL_INTERVAL);
}

/** 启动时复位：崩溃/重启遗留的"进行中"任务回到 queued（幂等续跑；逐条记录写，不整表覆盖） */
export async function recoverStaleTasks(): Promise<void> {
  const lock = await readLock();
  if (lock && Date.now() - lock.at < LOCK_TTL) return; // 有执行器在跑，不动
  const tasks = Object.values(await getTasks());
  for (const t of tasks) {
    if (['fetching', 'transcribing', 'tagging', 'writing'].includes(t.status)) {
      await updateTask(t.id, { status: 'queued' });
    }
  }
}

/** 生成空闲超时错误：两次尝试（首次+自动重试）均连续无输出后抛出。
 *  partial 携带第二次请求已生成的部分文本（保留到任务 partialBody，但不作为成功产物）；
 *  重试即放弃首次请求的产物，故 partial 不含首次内容。 */
export class LlmTimeoutError extends Error {
  readonly partial: string;
  constructor(message: string, partial: string) {
    super(message);
    this.name = 'LlmTimeoutError';
    this.partial = partial;
  }
}

/** 用户停止（task.stopRunning）：在途 LLM 请求被外部 signal 中止，任务按 cancelled 收尾 */
export class LlmStoppedError extends Error {
  readonly partial: string;
  constructor(partial: string) {
    super('已停止');
    this.name = 'LlmStoppedError';
    this.partial = partial;
  }
}

/** 审计轨迹：往任务记录追加一步（读-改-写该任务自己的键，旧任务无 steps 字段容错） */
async function addStep(taskId: string, event: string, detail?: string): Promise<void> {
  const t = await getTaskRecord(taskId);
  if (!t) return;
  const steps = [...(t.steps ?? []), { at: Date.now(), event, ...(detail ? { detail } : {}) }];
  await updateTask(taskId, { steps });
}

// ---- 运行中任务的停止控制（task.stopRunning → AbortController 中止在途 LLM 请求） ----
const stopControllers = new Map<string, AbortController>();

/** 停止一个运行中任务：在途 LLM 调用被中止后由 processTask 收尾为 cancelled；
 *  尚未被串行执行器接手（queued/waiting-rest，无控制器）的任务直接置 cancelled。
 *  返回 false = 任务不存在或已不在运行态。 */
export async function stopRunningTask(taskId: string): Promise<boolean> {
  const t = await getTaskRecord(taskId);
  if (!t || !['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'].includes(t.status)) {
    return false;
  }
  const ac = stopControllers.get(taskId);
  if (ac) {
    ac.abort(); // 中止信号；cancelled 收尾由 processTask 捕获 LlmStoppedError 后写入
    return true;
  }
  await updateTask(taskId, { status: 'cancelled', error: undefined });
  return true;
}

/** 失败任务重跑入口（task.retry）：置回 queued 并由调用方 kick 管线。
 *  processTask 幂等续跑（有字幕跳过抓取、有 noteBody 跳过转写），重跑天然"只重失败步骤"。
 *  仅接受 failed / waiting-rest——与任务台既有重试按钮的范围一致；done/review/运行中一律
 *  拒绝（重跑 done/review 会重复产出笔记，运行中重跑会打乱状态机）。
 *  error 清空；partialBody/incomplete 保留（重跑前画布仍可展示上次超时的部分内容），
 *  新一轮转写成功时由 processTask 覆盖清理。
 *  返回 false = 任务不存在或不在可重跑状态。 */
export async function retryTask(taskId: string): Promise<boolean> {
  const t = await getTaskRecord(taskId);
  if (!t || !['failed', 'waiting-rest'].includes(t.status)) return false;
  const reason = t.error;
  const attempts = (t.attempts ?? 1) + 1;
  await updateTask(taskId, { status: 'queued', attempts, error: undefined });
  await addStep(taskId, '重新入队', `第 ${attempts} 次尝试${reason ? `（上次失败：${reason.slice(0, 80)}）` : ''}`);
  return true;
}

/** 单次 LLM 请求空闲超时取值：settings.llmTimeoutOverrideMs > 0 时覆盖默认（仅供测试注入）。
 *  语义为"空闲毫秒数"——连续这么久流上无任何输出才判超时；正在输出（哪怕很慢）永不触发。 */
function llmTimeoutMs(settings: Settings, defaultMs: number): number {
  const v = Number(settings.llmTimeoutOverrideMs ?? 0);
  return Number.isFinite(v) && v > 0 ? v : defaultMs;
}

export interface LlmOnceResult {
  text: string;
  finishReason: StreamDoneMeta['finishReason'];
}

/** 带空闲超时的 LLM 调用（管线用，防挂起卡死队列；存档等场景复用）。
 *  四终态（R1/R2）：完整完成 → 正常返回；截断（finish_reason=length）→ 正常返回但带标志；
 *  空闲超时 → 首次不判死、自动立即重发一次，第二次仍空闲超时才抛 LlmTimeoutError
 *  （partial 取第二次请求已收到的内容）；流错误 → 抛错。
 *  空闲超时 = 连续 timeoutMs 毫秒流上无任何输出（正文增量或任何数据块到达都会重置计时器）。
 *  2026-10-28 真机事故：瞬时断流 600 秒零输出被判死；改为"只要还在输出就永不触发"后，
 *  输出过慢的长任务不会被误杀，零输出挂死也能在 timeoutMs 后自动重试一次再判死。
 *  429 限流指数退避重试（0/30/90/180s）保持；空闲重试是再走一轮 attempt 循环（立即重发、
 *  不退避），与 429 退避互不干扰；非限流错误不重试保持。
 *  stopSignal（可选）：外部停止（task.stopRunning）时中止在途请求并抛 LlmStoppedError，
 *  重试等待期间同样生效。 */
async function llmOnceEx(
  settings: Parameters<typeof streamChat>[0],
  prompt: string,
  timeoutMs: number,
  stopSignal?: AbortSignal,
): Promise<LlmOnceResult> {
  if (stopSignal?.aborted) throw new LlmStoppedError('');
  const delays = [0, 30000, 90000, 180000];
  let lastErr: unknown = null;
  // 两轮结构：round 0 空闲超时 → 立即进入 round 1 重发；round 1 仍空闲超时才判死。
  // 瞬时断流重连大概率恢复，首次超时不直接放弃整个任务。
  for (let round = 0; ; round++) {
    let idleRetry = false; // 本轮是否因空闲超时而进入重试（否则为 429/错误路径自然收尾）
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt] > 0) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
      if (stopSignal?.aborted) throw new LlmStoppedError('');
      const ac = new AbortController();
      const onExtAbort = () => ac.abort();
      stopSignal?.addEventListener('abort', onExtAbort, { once: true });
      // 空闲计时器：收到任何输出（onDelta 正文增量 / onActivity 任意数据块）即重置；
      // 连续 timeoutMs 毫秒无输出才 abort——覆盖从发请求到首字之间的连接挂死
      let idleTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => ac.abort(), timeoutMs);
      const bumpIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => ac.abort(), timeoutMs);
      };
      let acc = '';
      let err: string | null = null;
      let timedOut = false;
      let extStopped = false;
      let result: LlmOnceResult | null = null;
      try {
        await streamChat(
          settings,
          [{ role: 'user', content: prompt }],
          {
            onDelta: (t) => {
              acc += t;
              bumpIdle();
            },
            onActivity: bumpIdle,
            onDone: (full, meta) => {
              result = { text: full || acc, finishReason: meta.finishReason };
            },
            onError: (m) => {
              err = m;
            },
            onAbort: (partial) => {
              acc = partial || acc;
              if (stopSignal?.aborted) extStopped = true; // 中止源判定：外部停止优先于超时
              else timedOut = true; // 中止 ≠ 完成（R1）；默认中止源是本函数的空闲计时器
            },
          },
          ac.signal,
        );
      } catch (e) {
        err = e instanceof Error ? e.message : String(e);
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        stopSignal?.removeEventListener('abort', onExtAbort);
      }
      if (extStopped) {
        throw new LlmStoppedError(acc);
      }
      if (timedOut) {
        if (round === 0) {
          idleRetry = true; // 首次空闲超时：不判死，立即重发一次（瞬时断流常见，退避无益）
          break;
        }
        // 第二次仍空闲超时：明确报错，partial 只取第二次请求已收到的内容（重试即放弃首次产物）。
        // 文案如实区分两态：零输出时不再谎称"已保留部分结果"
        const secs = Math.round(timeoutMs / 1000);
        throw new LlmTimeoutError(
          acc.trim()
            ? `生成超时（${secs} 秒无响应），已保留部分结果`
            : `生成超时（${secs} 秒无响应），模型未返回任何内容`,
          acc,
        );
      }
      if (!err && result) return result;
      if (!err) return { text: acc, finishReason: null }; // 理论兜底
      lastErr = new Error(err);
      if (!/HTTP 429|429|rate/i.test(err)) break; // 非限流错误不重试
    }
    if (!idleRetry) break; // 429 次数耗尽或非限流错误：按原语义收尾，不引入额外重试
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 简单包装：只关心正文文本的调用方（打标、存档） */
export async function llmOnce(
  settings: Parameters<typeof streamChat>[0],
  prompt: string,
  timeoutMs: number,
  stopSignal?: AbortSignal,
): Promise<string> {
  return (await llmOnceEx(settings, prompt, timeoutMs, stopSignal)).text;
}

async function processTask(task: Task): Promise<void> {
  // 停止控制：整个处理期注册 AbortController（task.stopRunning 中止在途 LLM 请求）
  const stopAc = new AbortController();
  stopControllers.set(task.id, stopAc);
  const stopped = () => stopAc.signal.aborted;
  try {
    const settings = await getSettings();
    const conn = restConnFromSettings(settings);

    // chat 任务（网页回复归档）：noteBody 即回复正文，跳过抓取与转写，直接进打标→（预览/写入）
    if (task.kind !== 'chat') {
      // ---- 1. 抓字幕（已有字幕则跳过，用于重试/续跑）----
      if (!task.subtitle || task.subtitle.length === 0) {
        await updateTask(task.id, { status: 'fetching' });
        let bvid = task.bvid;
        let page = task.page;
        let title = task.title;
        // URL 兜底：先解析 URL 再提取 BV 号
        if (bvid.startsWith('http')) {
          const u = new URL(bvid);
          const m = u.pathname.match(/video\/(BV[0-9A-Za-z]+)/);
          if (!m) throw new Error('无法从 URL 解析 BV 号');
          bvid = m[1];
          page = Number(u.searchParams.get('p') ?? '1') || 1;
        }
        // av 号 / 番剧入口归一化：view API 解析出规范 bvid + cid 后走既有链路
        const ref = bvid
          ? { bvid }
          : { aid: task.aid, epId: task.epId, seasonId: task.seasonId };
        const info = await getVideoInfo(ref, page);
        if (info.bvid && info.bvid !== bvid) {
          bvid = info.bvid;
          await updateTask(task.id, { bvid });
          task.bvid = bvid;
        }
        // D11：view API 回填的标题同样过一遍站点后缀净化（终局兜底）
        if (info.title) title = cleanBiliTitle(info.title) || info.title;
        // 字幕时长体检随调用下发（getVideoInfo 已按分 P 解析时长；假字幕在此报错入 task.error）
        const sub = await fetchSubtitle(bvid, info.cid, task.epId, info.durationSec);
        if (stopped()) throw new LlmStoppedError('');
        await updateTask(task.id, { subtitle: sub.lines, subtitleLang: sub.lang, title });
        task.subtitle = sub.lines;
        task.subtitleLang = sub.lang;
        task.title = title;
        await addStep(task.id, '字幕抓取完成', `${sub.lines.length} 条 · ${sub.lang ?? '未知语言'} · ${formatSubtitleText(sub.lines).length} 字`);
      }

      // ---- 2. LLM 转写（已有正文则跳过）----
      if (!task.noteBody) {
        await updateTask(task.id, { status: 'transcribing' });
        const subtitleText = formatSubtitleText(task.subtitle ?? []);
        const prompt = `${settings.transcribePromptOverride.trim() || DEFAULT_TRANSCRIBE_PROMPT}\n\n【视频标题】\n${task.title}\n\n【字幕全文】\n${subtitleText}`;
        let r: LlmOnceResult;
        try {
          // 默认 300 秒空闲超时（连续无输出才判死，正在输出不计时；首次超时内部自动重试一次）
          r = await llmOnceEx(settings, prompt, llmTimeoutMs(settings, 5 * 60_000), stopAc.signal);
        } catch (e) {
          // 空闲超时：部分结果保留到任务但不当作成功产物（R2）。覆盖写（含清空）——
          // partial 只反映本次判定，上一次尝试的残留不保留，避免报错与画布展示互相矛盾
          if (e instanceof LlmTimeoutError) {
            await updateTask(task.id, {
              partialBody: e.partial.trim() || undefined,
              incomplete: 'timeout',
            });
          }
          throw e;
        }
        const body = r.text.trim();
        if (!body) throw new Error('转写结果为空（模型未返回内容）');
        // 截断（finish_reason=length）：正文照常产出，任务标记 truncated，管线继续（review 态用户可见警示）。
        // 成功产出即清 partialBody/incomplete——超时残留的部分内容不再有意义，防止误导展示
        await updateTask(
          task.id,
          r.finishReason === 'length'
            ? { noteBody: body, incomplete: 'truncated', partialBody: undefined }
            : { noteBody: body, incomplete: undefined, partialBody: undefined },
        );
        task.noteBody = body;
        await addStep(task.id, '转写完成', `${body.length} 字${r.finishReason === 'length' ? ' · 已截断' : ''}`);
      }
    }

    // ---- 3+4. 打标 + 写入（不通则 waiting-rest，由轮询恢复）----
    const probe = await probeRest(conn);
    if (!probe.ok) {
      await updateTask(task.id, { status: 'waiting-rest', error: probe.message });
      notifySw(
        '书童：等待 Obsidian 连接',
        '笔记还没写入——Local REST API 未连接，任务已在后台挂起。请在 Obsidian 中启用 Local REST API 插件（并保持 Obsidian 打开），恢复后自动继续，无需重试。',
      );
      return;
    }
    if (stopped()) throw new LlmStoppedError('');

    await updateTask(task.id, { status: 'tagging' });
    let tags: string[] = [];
    let links: string[] = [];
    let tagWarn: string | null = null;
    try {
      const r = await runTagging(settings, conn, task.title, task.noteBody!, (p) =>
        llmOnce(settings, p, llmTimeoutMs(settings, 5 * 60_000), stopAc.signal),
      );
      tags = r.tags;
      links = r.links;
      if (r.skipped) tagWarn = r.skipReason ?? '打标被跳过';
    } catch (e) {
      // 打标失败不丢笔记：降级存原文并提示（决策日志）
      tagWarn = e instanceof Error ? e.message : String(e);
    }
    if (stopped()) throw new LlmStoppedError('');
    await updateTask(task.id, { draftTags: tags, draftLinks: links, tagWarn: tagWarn ?? undefined });
    await addStep(
      task.id,
      '打标完成',
      tagWarn ? `已跳过：${tagWarn}` : `标签 ${tags.length} 个 · 双链 ${links.length} 条`,
    );

    // ---- 预览确认流（默认开）：停在待确认，用户在浮窗审阅画布/任务台编辑后经对话指令或确认按钮写入 ----
    if (settings.previewBeforeWrite) {
      await updateTask(task.id, { status: 'review', error: undefined });
      await addStep(task.id, '草稿就绪', '等待审阅确认');
      notifySw(
        '书童：笔记草稿已就绪',
        `《${task.title.slice(0, 40)}》草稿已就绪。点此通知直接打开预览，说“存进去”即可写入 Obsidian。`,
        `ps-task-review-${task.id}`,
      );
      return;
    }
    await writeReviewedNote(task.id);
  } catch (e) {
    if (e instanceof LlmStoppedError) {
      // 用户停止：cancelled 收尾（保留已生成部分，非失败态）
      await updateTask(task.id, {
        status: 'cancelled',
        ...(e.partial ? { partialBody: e.partial } : {}),
        error: undefined,
      });
      await addStep(task.id, '已停止', e.partial ? `已生成 ${e.partial.length} 字后停止` : undefined);
      return;
    }
    const message = e instanceof Error ? e.message : String(e);
    await updateTask(task.id, { status: 'failed', error: message });
    notifySw('书童：笔记未能生成', `《${task.title.slice(0, 40)}》未能生成笔记：${message.slice(0, 120)}`, `ps-task-fail-${task.id}`);
  } finally {
    stopControllers.delete(task.id);
  }
}

/** review → 用户确认（可选携带编辑后的正文/标签/双链）→ 写入 Obsidian → done。
 *  previewBeforeWrite 关闭时由 processTask 直呼（编辑为 undefined 即用管线产物）。
 *  写入失败向上抛出（R4）：任务置 failed 后 rethrow，调用方（task.confirm）回 ok:false。
 *  失败后允许从 failed 直接重确认（编辑内容在首次尝试时已持久化到任务记录，重试原样沿用）。
 *  成功返回最终落盘的 notePath（对话指令写入的回执与任务卡片要用）。 */
export async function writeReviewedNote(
  taskId: string,
  edits?: { body?: string; tags?: string[]; links?: string[] },
): Promise<string> {
  const task = await getTaskRecord(taskId);
  // 'failed' 仅指上次写入失败（noteBody 已在册）的重试入口；其余失败态由 task.retry 走完整管线
  if (!task || !['review', 'tagging', 'failed'].includes(task.status)) {
    throw new Error('任务不存在或不处于可写入状态');
  }
  try {
    const settings = await getSettings();
    const conn = restConnFromSettings(settings);
    // 1g G3：写入前终局净化标题——存量任务/异构入队路径可能在标题里残留站点后缀
    // （连字符「-UP主-稍后再看-哔哩哔哩视频」等），剥净后再用于 H1 比对、文件名与 frontmatter，
    // 否则任务标题 ≠ 模型干净 H1，stripDuplicateH1 判非重复不剥 → 双标题残留
    const title = cleanBiliTitle(task.title) || task.title;
    // 1f F8：正文首个非空行若是与任务标题归一化相等/前缀关系的「# X」，剥掉该行（composeNote 会再写标题）
    const body = stripDuplicateH1(edits?.body?.trim() || task.noteBody || '', title);
    if (!body) throw new Error('笔记正文为空');
    const tags = edits?.tags ?? task.draftTags ?? [];
    const links = edits?.links ?? task.draftLinks ?? [];

    // 先把编辑结果持久化到任务记录（R4/R5：失败重试沿用编辑；只写本任务键，不覆盖并发任务）
    await updateTask(task.id, { status: 'writing', noteBody: body, draftTags: tags, draftLinks: links });
    const dir = (settings.noteDir.trim().replace(/^\/+/, '') || '11_Generate/').replace(/\\/g, '/');
    const dirNorm = dir.endsWith('/') ? dir : dir + '/';
    const base = sanitizeFileName(title);
    const notePath = await uniquePath(conn, dirNorm + base + '.md');
    const sourceUrl =
      task.kind === 'chat'
        ? task.sourceUrl || task.pageUrl || ''
        : task.pageUrl || `https://www.bilibili.com/video/${task.bvid}`;
    const content = composeNote({
      title,
      url: sourceUrl,
      date: localDateTime(),
      body,
      tags,
      links,
      ...(task.kind === 'chat' ? { sourceType: 'web' as const } : {}),
    });
    await putNote(conn, notePath, content);

    // 原始字幕归档（可选）
    if (settings.archiveRawSubtitle && task.subtitle?.length) {
      try {
        const rawPath = `${dirNorm}.ps-raw/${base}-${uid().slice(0, 6)}.md`;
        await putNote(
          conn,
          rawPath,
          composeRawSubtitleArchive({
            title,
            url: sourceUrl,
            lang: task.subtitleLang ?? '',
            text: formatSubtitleText(task.subtitle),
          }),
        );
      } catch {
        // 归档失败不影响主任务
      }
    }

    await updateTask(task.id, { status: 'done', notePath, error: undefined, incomplete: undefined });
    await addStep(task.id, '已写入', notePath);
    // chat 任务：归档标识持久化回会话消息（浮窗据此显示"已归档/打开笔记"）
    if (task.kind === 'chat' && task.sessionId && task.mid) {
      await markMessageArchived(task.sessionId, task.mid, { taskId: task.id, notePath }).catch(
        () => undefined,
      );
    }
    notifySw(
      '书童：笔记已写入 Obsidian',
      `《${task.title.slice(0, 40)}》已保存到 ${notePath}${task.tagWarn ? `（打标失败已跳过：${task.tagWarn.slice(0, 60)}）` : ''}${links.length ? `，双链 ${links.length} 条` : ''}`,
    );
    return notePath;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await updateTask(task.id, { status: 'failed', error: message });
    notifySw('书童：写入 Obsidian 失败', `《${task.title.slice(0, 40)}》未写入：${message.slice(0, 120)}（草稿已保留，可重试）`, `ps-task-fail-${task.id}`);
    throw e; // 失败必须向上传递：不得让调用方误报成功（R4）
  }
}

/** 用户在预览中放弃：标记 cancelled，不写入库（failed=写入失败后放弃） */
export async function cancelReviewedTask(taskId: string): Promise<boolean> {
  const task = await getTaskRecord(taskId);
  if (!task || (task.status !== 'review' && task.status !== 'failed')) return false;
  await updateTask(taskId, { status: 'cancelled', error: undefined });
  return true;
}

/** 目标文件已存在则追加时间后缀（秒级+序号，逐个探测直至空闲），扩展永不覆盖库内既有文件 */
export async function uniquePath(conn: RestConn, path: string): Promise<string> {
  const dot = path.lastIndexOf('.');
  const insert = (suffix: string) =>
    dot > 0 ? path.slice(0, dot) + suffix + path.slice(dot) : path + suffix;
  if ((await getVaultFile(conn, path)) === null) return path;
  const stamp = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const base = `-${stamp.getFullYear()}${p(stamp.getMonth() + 1)}${p(stamp.getDate())}-${p(stamp.getHours())}${p(stamp.getMinutes())}${p(stamp.getSeconds())}`;
  for (let i = 0; i < 8; i++) {
    const candidate = insert(i === 0 ? base : `${base}-${i + 1}`);
    if ((await getVaultFile(conn, candidate)) === null) return candidate;
  }
  return insert(`-${uid().slice(0, 8)}`); // 兜底：随机后缀
}

/** 入队（由 SW 调用；记录级写：先写任务记录键，再并入索引——不同标签页并发入队互不覆盖） */
export async function enqueueTask(input: {
  bvid?: string;
  aid?: number;
  epId?: number;
  seasonId?: number;
  page: number;
  title: string;
  pageUrl?: string;
  /** 入队时所在的对话会话（卡片出生会话的持久化回退依据） */
  sessionId?: string;
}): Promise<Task> {
  const now = Date.now();
  const task: Task = {
    id: uid('t_'),
    bvid: input.bvid ?? '',
    page: input.page,
    // D11 终局净化：所有 convert 入口（浮窗指令/模型工具/快捷键命令）的标题在此统一剥站点后缀；
    // E1：分 P>1 追加「P{n}」标识（画布/卡片/文件名可辨识；入口已带后缀时不重复追加）
    title: cleanBiliTitle(input.title) || input.title || '',
    status: 'queued',
    createdAt: now,
    updatedAt: now,
    attempts: 1,
    ...(input.aid ? { aid: input.aid } : {}),
    ...(input.epId ? { epId: input.epId } : {}),
    ...(input.seasonId ? { seasonId: input.seasonId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.pageUrl ? { pageUrl: input.pageUrl } : {}),
  };
  if (input.page > 1 && !/ P\d+$/.test(task.title)) {
    task.title = `${task.title} P${input.page}`;
  }
  if (!task.bvid && !task.aid && !task.epId && !task.seasonId) {
    throw new Error('缺少视频定位（bvid/aid/epId/seasonId）');
  }
  await putTaskRecord(task);
  await addStep(task.id, '入队', `B站视频 · ${task.title}`);
  return task;
}

/** chat 任务入队（T3 网页回复归档）：noteBody=回复正文、sourceUrl=来源页面，
 *  从 queued 起步由串行队列驱动（跳过抓取/转写直达打标；失败重试与 bili 任务同路径）。
 *  sessionId+mid 供确认写入成功后回填消息 archived.notePath。 */
export async function enqueueChatTask(input: {
  title: string;
  url: string;
  content: string;
  sessionId?: string;
  mid?: string;
}): Promise<Task> {
  const now = Date.now();
  const task: Task = {
    id: uid('t_'),
    kind: 'chat',
    bvid: '',
    page: 1,
    // D11：B 站页面上归档对话时邮戳标题同样带站点后缀，入队统一净化
    title: cleanBiliTitle(input.title) || input.title || '网页笔记',
    status: 'queued',
    createdAt: now,
    updatedAt: now,
    attempts: 1,
    noteBody: input.content,
    sourceUrl: input.url,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.mid ? { mid: input.mid } : {}),
  };
  if (!task.noteBody?.trim()) throw new Error('归档内容为空');
  await putTaskRecord(task);
  await addStep(task.id, '入队', `对话回复归档 · ${input.url}`);
  return task;
}

/** 1f F3：把对话回复直接写入 Obsidian（不经 review 确认流——用户明确说"把这份总结存到笔记"）。
 *  写库段参照 writeReviewedNote：composeNote + uniquePath + putNote；tags/links 一律为空
 *  （检索式打标下期加入，回执如实说明）。同时落一条 kind='chat' 的 done 任务记录——
 *  复用任务数据结构使卡片/任务 Tab 自然呈现（F7 修复后 done 卡可点开结果视图）；
 *  sessionId+mid 经 markMessageArchived 回填消息 archived.notePath（复用现有链路）。
 *  写入失败向上抛（不落任务记录），调用方（chat.ts）包装失败回执。 */
export async function saveReplyNoteDirect(input: {
  title: string;
  url: string;
  body: string;
  sessionId?: string;
  mid?: string;
}): Promise<{ taskId: string; notePath: string }> {
  if (!input.body.trim()) throw new Error('回复内容为空');
  const settings = await getSettings();
  const conn = restConnFromSettings(settings);
  const title = cleanBiliTitle(input.title) || input.title || '网页笔记';
  // F8：回复自己写的「# 标题」若与最终标题归一化相等，剥掉（composeNote 统一写标题）
  const body = stripDuplicateH1(input.body.trim(), title);
  const dir = (settings.noteDir.trim().replace(/^\/+/, '') || '11_Generate/').replace(/\\/g, '/');
  const dirNorm = dir.endsWith('/') ? dir : dir + '/';
  const notePath = await uniquePath(conn, dirNorm + sanitizeFileName(title) + '.md');
  const content = composeNote({
    title,
    url: input.url,
    date: localDateTime(),
    body,
    tags: [],
    links: [],
    sourceType: 'web',
  });
  await putNote(conn, notePath, content);

  // 任务记录：直接以 done 终态落盘（轨迹呈现"由对话指令直接存入 → 已写入"两步）
  const now = Date.now();
  const task: Task = {
    id: uid('t_'),
    kind: 'chat',
    bvid: '',
    page: 1,
    title,
    status: 'done',
    createdAt: now,
    updatedAt: Date.now(),
    attempts: 1,
    noteBody: body,
    sourceUrl: input.url,
    notePath,
    steps: [
      { at: now, event: '入队', detail: '由对话指令直接存入' },
      { at: Date.now(), event: '已写入', detail: notePath },
    ],
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.mid ? { mid: input.mid } : {}),
  };
  await putTaskRecord(task);
  // 消息回填 archived.notePath（浮窗"已归档/打开笔记"徽标走现有链路）
  if (input.sessionId && input.mid) {
    await markMessageArchived(input.sessionId, input.mid, { taskId: task.id, notePath }).catch(
      () => undefined,
    );
  }
  notifySw('书童：笔记已写入 Obsidian', `《${title.slice(0, 40)}》已保存到 ${notePath}`);
  return { taskId: task.id, notePath };
}
