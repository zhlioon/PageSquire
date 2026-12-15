// 转写→落笔记卡片 / 卡片写入 Obsidian 管线（共享执行器：SW 与 offscreen 均可运行，storage 锁互斥）
// 全部状态落盘 chrome.storage.local；串行消费 queued
import type { ChatMessage, Settings, Task } from '../shared/types';
import { DEFAULT_TRANSCRIBE_PROMPT } from '../shared/constants';
import { normalizeNoteTags } from '../shared/note-tags';
import { removeTaskCardSeenEntries } from '../shared/storage';
import {
  getSettings,
  getTasks,
  getSessions,
  getTaskIndex,
  getTaskRecord,
  putTaskRecord,
  updateTask,
} from '../shared/storage';
import {
  restConnFromSettings,
  putNote,
  getVaultFile,
  translateRestError,
  RestConflictError,
  type RestConn,
} from './localRest';
import { getVideoInfo, fetchSubtitle, formatSubtitleText } from './bilibili';
import { streamChat, type StreamDoneMeta } from './llm';
import {
  appendMessage,
  createSession,
  findDefaultNoteCard,
  getSession,
  mutateNoteCard,
} from './sessions';
import { sanitizeFileName, cleanBiliTitle, localDateTime, normalizeDir, uid } from '../shared/util';

export { normalizeNoteTags } from '../shared/note-tags';

/** yaml 短标题安全化：去引号和控制字符，限长 40。 */
function yamlSafe(s: string): string {
  return yamlEscape(s).slice(0, 40);
}

/** yaml 双引号标量安全转义（不截断长度，适用于 URL、日期和标签）：
 *  清理不合法控制字符，并转义反斜杠、双引号、换行与制表符。 */
export function yamlQuote(s: string): string {
  return s
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

/** yaml 转义（不限长）：链接等需要保留完整文件名的场景 */
function yamlEscape(s: string): string {
  return s
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ' ')
    .replace(/["'\\\n\r]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** 标题归一化（F8 剥重复 H1 用）：去全部空白与非字母数字字符（全/半角标点一并忽略），小写比较 */
function normalizeTitleForDup(s: string): string {
  return s
    .replace(/[\s\u3000]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase();
}

/** 剥重复 H1 标题——若 body 首个非空行是「# X」，且 X 与标题归一化相等、
 *  或一方是另一方的前缀（较短一方归一化后 ≥8 字符），剥掉该行（仅剥一次）。 */
export function stripDuplicateH1(body: string, title: string): string {
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const m = /^#\s+(.+?)\s*$/.exec(line);
    if (m) {
      const h = normalizeTitleForDup(m[1]!);
      const t = normalizeTitleForDup(title);
      const eq = h === t;
      const prefixOk =
        Math.min(h.length, t.length) >= 8 && (h.startsWith(t) || t.startsWith(h));
      if (eq || prefixOk) lines.splice(i, 1);
    }
    break;
  }
  return lines.join('\n');
}

/** 合成最终 markdown（frontmatter + 正文 + 可选双链区） */
export function composeNote(input: {
  title: string;
  url: string;
  date: string;
  body: string;
  tags: string[];
  links: string[];
  sourceType?: 'bilibili' | 'web';
}): string {
  const fm: string[] = [
    '---',
    `title: "${yamlSafe(input.title)}"`,
    `source: "${yamlQuote(input.url)}"`,
    `source_type: ${input.sourceType ?? 'bilibili'}`,
    `date: "${yamlQuote(input.date)}"`,
  ];
  if (input.tags.length) {
    fm.push('tags:');
    for (const t of input.tags) fm.push(`  - "${yamlQuote(t)}"`);
  }
  if (input.links.length) {
    fm.push('links:');
    for (const l of input.links) fm.push(`  - "[[${yamlEscape(l)}]]"`);
  }
  fm.push('---', '');

  let md = fm.join('\n') + `\n# ${input.title}\n\n${input.body.trim()}\n`;
  if (input.links.length) {
    md += `\n## 关联笔记\n\n${input.links.map((l) => `- [[${l}]]`).join('\n')}\n`;
  }
  return md;
}

/** 原始字幕归档文件内容 */
export function composeRawSubtitleArchive(input: {
  title: string;
  url: string;
  lang: string;
  text: string;
}): string {
  return [
    '---',
    `title: "${yamlSafe(input.title)}-原始字幕"`,
    `source: "${yamlQuote(input.url)}"`,
    'source_type: bilibili_subtitle_raw',
    `subtitle_lang: "${yamlSafe(input.lang)}"`,
    `date: "${new Date().toISOString().slice(0, 16).replace('T', ' ')}"`,
    '---',
    '',
    `# ${input.title}（原始字幕：${input.lang}）`,
    '',
    input.text,
    '',
  ].join('\n');
}

/** 执行器标识：'sw' | 'offscreen'（初始化时注入） */
let OWNER = 'sw';
export function setPipelineOwner(owner: 'sw' | 'offscreen'): void {
  OWNER = owner;
}

const LOCK_KEY = 'ps.queue.lock';
const LOCK_TTL = 45_000;

async function notifySw(title: string, message: string, id?: string): Promise<void> {
  // D6 任务系统通知默认全关：settings.taskNotifications !== true 一律不发
  // （卡片生成/写入完成/失败等状态在后台任务中呈现）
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

/** 启动时复位：崩溃/重启遗留的"进行中"任务回到 queued（幂等续跑；逐条记录写，不整表覆盖）。
 *  D3：重新排队顺带清「已看」条目——续跑之后再失败或再完成要重新算没看过 */
export async function recoverStaleTasks(): Promise<void> {
  const lock = await readLock();
  if (lock && Date.now() - lock.at < LOCK_TTL) return; // 有执行器在跑，不动
  const tasks = Object.values(await getTasks());
  for (const t of tasks) {
    if (['fetching', 'transcribing', 'tagging', 'writing'].includes(t.status)) {
      await updateTask(t.id, { status: 'queued' });
      await removeTaskCardSeenEntries([t.id]).catch(() => undefined);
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
 *  仅接受 failed / waiting-rest——与任务台既有重试按钮的范围一致；已完成/运行中一律
 *  拒绝（重跑完成任务会重复产出笔记，运行中重跑会打乱状态机）。
 *  error 清空；partialBody/incomplete 保留（重跑前画布仍可展示上次超时的部分内容），
 *  新一轮转写成功时由 processTask 覆盖清理。
 *  D3：重试即重新排队，顺带清该任务的「已看」条目——之后再失败或再完成重新算没看过。
 *  返回 false = 任务不存在或不在可重跑状态。 */
export async function retryTask(taskId: string): Promise<boolean> {
  const t = await getTaskRecord(taskId);
  if (!t || !['failed', 'waiting-rest'].includes(t.status)) return false;
  const reason = t.error;
  const attempts = (t.attempts ?? 1) + 1;
  await updateTask(taskId, { status: 'queued', attempts, error: undefined });
  // D3：重试清「已看」条目——之后再失败或再完成重新算没看过（重新亮提醒）
  await removeTaskCardSeenEntries([taskId]).catch(() => undefined);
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
              // 服务端流式异常结束（sensitive/network_error 等）：按本步失败走既有报错路径
              // （非 429 错误不重试，直接抛出转 failed），半截文本不当成功产物返回
              if (meta.finishReason === 'abnormal') {
                err = `模型流式响应异常终止（finish_reason=${meta.finishDetail ?? 'unknown'}）`;
                return;
              }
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

    // chat 任务（旧队列兼容）：noteBody 即正文，跳过抓取与转写，直接落卡片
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
        // 截断（finish_reason=length）：正文照常产出，任务标记 truncated，完成后保留可见警示。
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

    // ---- 3. 转写完成 → 笔记卡片落入会话（连接 Obsidian 推迟到用户点击/指令存入时刻）----
    if (stopped()) throw new LlmStoppedError('');
    const sourceUrl =
      task.kind === 'chat'
        ? task.sourceUrl || task.pageUrl || ''
        : task.pageUrl || `https://www.bilibili.com/video/${task.bvid}`;
    const sourceType: 'bilibili' | 'web' = task.kind === 'chat' ? 'web' : 'bilibili';
    const cleanTitle = cleanBiliTitle(task.title) || task.title || '未命名笔记';

    // sessionId 回退链：关联会话有效则落入，否则重建会话。
    let targetSessionId = task.sessionId;
    if (!targetSessionId || !(await getSession(targetSessionId))) {
      const created = await createSession({ title: cleanTitle, url: sourceUrl, text: '' });
      targetSessionId = created.id;
      await updateTask(task.id, { sessionId: targetSessionId });
      task.sessionId = targetSessionId;
    }

    const now = Date.now();
    const cardMsg: ChatMessage = {
      role: 'assistant',
      content: '',
      ts: now,
      mid: uid('m_'),
      note: {
        title: cleanTitle,
        body: task.noteBody!,
        sourceUrl,
        sourceType,
        date: localDateTime(now),
        tags: [],
        taskId: task.id,
        status: 'draft',
      },
    };
    await appendMessage(targetSessionId, cardMsg);
    await updateTask(task.id, { status: 'ready', error: undefined, mid: cardMsg.mid });
    await addStep(task.id, '笔记卡片已生成');
    void notifySw(
      '书童：笔记卡片已生成',
      `《${cleanTitle.slice(0, 40)}》笔记卡片已生成，可回到原对话查看`,
      `ps-task-ready-${task.id}`,
    );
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

const restoringTaskCards = new Map<string, Promise<Task | null>>();

/** 旧版完成任务的卡片恢复：仅按 taskId 精确匹配，保留仍在任务记录中的正文。 */
export async function ensureTaskNoteCard(taskId: string): Promise<Task | null> {
  const inFlight = restoringTaskCards.get(taskId);
  if (inFlight) return inFlight;
  const restore = async (): Promise<Task | null> => {
    const task = await getTaskRecord(taskId);
    if (!task || task.status !== 'ready') return task;
    const sessions = Object.values(await getSessions());
    const existing = sessions.find((session) => session.messages.some((message) => message.note?.taskId === task.id));
    if (existing) {
      const card = existing.messages.find((message) => message.note?.taskId === task.id)!;
      if (task.sessionId === existing.id && task.mid === card.mid) return task;
      return updateTask(task.id, { sessionId: existing.id, mid: card.mid });
    }
    if (!task.noteBody?.trim()) return task;
    const sourceUrl = task.sourceUrl || task.pageUrl ||
      (task.bvid ? `https://www.bilibili.com/video/${task.bvid}` : '');
    const title = cleanBiliTitle(task.title) || task.title || '未命名笔记';
    let session = sessions.find((candidate) => candidate.id === task.sessionId);
    if (!session) session = await createSession({ title, url: sourceUrl, text: '' });
    const now = Date.now();
    const mid = uid('m_');
    await appendMessage(session.id, {
      role: 'assistant', content: '', ts: now, mid,
      note: {
        title,
        body: task.noteBody,
        sourceUrl,
        sourceType: task.kind === 'chat' ? 'web' : 'bilibili',
        date: localDateTime(task.createdAt || now),
        tags: normalizeNoteTags(task.draftTags),
        taskId: task.id,
        status: 'draft',
      },
    });
    return updateTask(task.id, { sessionId: session.id, mid });
  };
  const promise = restore();
  restoringTaskCards.set(taskId, promise);
  try {
    return await promise;
  } finally {
    restoringTaskCards.delete(taskId);
  }
}

/** 后台在途写入合并锁：按 sessionId::mid 合并并发存入，写完即释放（不拦后续自然语言再次存入） */
const inFlightNoteSaves = new Map<string, Promise<{ notePath: string; stalePreserved?: boolean }>>();

/** 统一笔记卡片写入 Obsidian（C4）：
 *  1. 读会话定位卡片（mid 缺省按 C1 默认目标规则：editedAt ?? savedAt ?? 消息 ts 最大者）；
 *  2. 应用可选 edits，净化标题并剥除正文首行重复 H1；
 *  3. 通过 Local REST API 写入（writeUniqueNote 原子防覆盖；网络错误翻译为中文友好提示，不漏出 Failed to fetch）；
 *  4. 写入期间若另一处保存了新编辑，绝不覆盖最新内容，仅记 notePath/savedAt 并保 status='draft'（返回 stalePreserved: true）；
 *  5. 若关联 B 站转写任务：按 settings.archiveRawSubtitle 归档原始字幕，并回填任务 done + notePath。 */
export async function saveNoteCard(
  sessionId: string,
  mid?: string,
  edits?: {
    title?: string;
    body?: string;
    sourceUrl?: string;
    sourceType?: 'bilibili' | 'web';
    date?: string;
    tags?: string[];
  },
): Promise<{ notePath: string; stalePreserved?: boolean }> {
  // 显式指定卡片且无自定义 edits：在首个 await 前即按精确卡片键同步占坑，
  // 零缝隙拦截同一卡片的双发/同毫秒连点
  let lockKey = mid && !edits ? `${sessionId}::${mid}` : '';
  if (lockKey && inFlightNoteSaves.has(lockKey)) {
    return inFlightNoteSaves.get(lockKey)!;
  }

  // 缺省 mid（自然语言默认目标）且无自定义 edits：禁用会话级 '__default__' 合并键。
  // 先解析“此刻”真实的默认卡片：同一张卡在途 → 复用其在途 Promise；
  // 默认目标已切到另一张卡 → 以新卡的精确键独立注册并写入，绝不并入前一张卡的在途写入
  // （否则会出现新卡片根本未写入却收到成功回执的缺陷）。
  let lockedMid: string | undefined;
  if (!edits && !mid) {
    const session = await getSession(sessionId);
    if (!session) throw new Error('会话不存在，无法存入笔记');
    const target = findDefaultNoteCard(session.messages);
    if (!target?.note) throw new Error('当前会话没有可存入的笔记卡片');
    lockedMid = target.mid;
    // 无 mid 的异常卡片无法构造精确键，退化为不占坑（与带 edits 路径一致）
    lockKey = lockedMid !== undefined ? `${sessionId}::${lockedMid}` : '';
    const existing = lockKey ? inFlightNoteSaves.get(lockKey) : undefined;
    if (existing) return existing;
  }

  const runSave = async (): Promise<{ notePath: string; stalePreserved?: boolean }> => {
    const session = await getSession(sessionId);
    if (!session) throw new Error('会话不存在，无法存入笔记');

    const targetMid = mid ?? lockedMid;
    const targetMsg = targetMid
      ? session.messages.find((m) => m.mid === targetMid && !!m.note) ?? null
      : findDefaultNoteCard(session.messages);
    if (!targetMsg?.note) {
      throw new Error(targetMid ? '未找到对应的笔记卡片' : '当前会话没有可存入的笔记卡片');
    }

    const resolvedMid = targetMsg.mid;

    const card = targetMsg.note;
    const startEditedAt = card.editedAt;
    const startSnap = {
      title: card.title,
      body: card.body,
      sourceUrl: card.sourceUrl ?? '',
      sourceType: card.sourceType ?? 'web',
      date: card.date ?? '',
      tags: [...(card.tags ?? [])],
    };

    const rawTitle = (edits?.title !== undefined ? edits.title : card.title).trim();
    const title = cleanBiliTitle(rawTitle) || rawTitle || '未命名笔记';
    const rawBody = (edits?.body !== undefined ? edits.body : card.body).trim();
    const body = stripDuplicateH1(rawBody, title).trim();
    if (!body) throw new Error('笔记正文为空，无法存入');

    const sourceUrl = (edits?.sourceUrl !== undefined ? edits.sourceUrl : card.sourceUrl ?? '').trim();
    const sourceType: 'bilibili' | 'web' =
      edits?.sourceType === 'bilibili' || edits?.sourceType === 'web'
        ? edits.sourceType
        : card.sourceType === 'bilibili' || card.sourceType === 'web'
          ? card.sourceType
          : 'web';
    const date =
      edits?.date !== undefined
        ? edits.date.trim()
        : card.date !== undefined
          ? card.date.trim()
          : localDateTime();
    const tags = normalizeNoteTags(edits?.tags !== undefined ? edits.tags : card.tags ?? []);

    const settings = await getSettings();
    const conn = restConnFromSettings(settings);
    const dirNorm = normalizeDir(settings.noteDir.trim() || '11_Generate/');
    const base = sanitizeFileName(title);

    let notePath: string;
    try {
      const content = composeNote({
        title,
        url: sourceUrl,
        date,
        body,
        tags,
        links: [],
        sourceType,
      });
      notePath = await writeUniqueNote(conn, `${dirNorm}${base}.md`, content);
    } catch (e) {
      throw translateRestError(conn, e);
    }

    // 原始字幕归档（可选，保留既有行为；归档失败不影响主写入）
    if (card.taskId && settings.archiveRawSubtitle) {
      try {
        const task = await getTaskRecord(card.taskId);
        if (task?.subtitle?.length) {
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
            { createOnly: true },
          );
        }
      } catch {
        // 归档失败不影响主写入
      }
    }

    // 在会话锁内原子比对写入期间是否发生新编辑：若已改则不覆盖最新内容，仅落 notePath/savedAt 且保 draft
    let stalePreserved = false;
    if (resolvedMid) {
      await mutateNoteCard(sessionId, resolvedMid, (latest) => {
        const latestTags = latest.tags ?? [];
        const tagsChanged =
          latestTags.length !== startSnap.tags.length ||
          latestTags.some((t, i) => t !== startSnap.tags[i]);
        const editedDuringSave =
          latest.editedAt !== startEditedAt ||
          latest.title !== startSnap.title ||
          latest.body !== startSnap.body ||
          (latest.sourceUrl ?? '') !== startSnap.sourceUrl ||
          (latest.sourceType ?? 'web') !== startSnap.sourceType ||
          (latest.date ?? '') !== startSnap.date ||
          tagsChanged;
        if (editedDuringSave) {
          stalePreserved = true;
          return {
            status: 'draft',
            notePath,
            savedAt: Date.now(),
          };
        }
        return {
          title: rawTitle || title,
          body: rawBody,
          sourceUrl,
          sourceType,
          date,
          tags,
          status: 'saved',
          notePath,
          savedAt: Date.now(),
        };
      });
    }

    // 若关联 B 站转写任务，回填任务 done + notePath
    if (card.taskId) {
      await updateTask(card.taskId, { status: 'done', notePath, error: undefined, incomplete: undefined });
      await addStep(card.taskId, '已写入', notePath);
    }

    void notifySw('书童：笔记已写入 Obsidian', `《${title.slice(0, 40)}》已保存到 ${notePath}`);
    return stalePreserved ? { notePath, stalePreserved: true } : { notePath };
  };

  if (!lockKey) return runSave();

  const taskPromise = runSave();
  inFlightNoteSaves.set(lockKey, taskPromise);
  try {
    return await taskPromise;
  } finally {
    if (inFlightNoteSaves.get(lockKey) === taskPromise) {
      inFlightNoteSaves.delete(lockKey);
    }
  }
}

/** 用户取消失败任务：标记 cancelled，卡片已生成的完成任务无需取消。 */
export async function cancelReviewedTask(taskId: string): Promise<boolean> {
  const task = await getTaskRecord(taskId);
  if (!task || task.status !== 'failed') return false;
  await updateTask(taskId, { status: 'cancelled', error: undefined });
  return true;
}

/** 目标文件已存在则追加时间后缀（秒级+序号，逐个探测直至空闲），扩展永不覆盖库内既有文件 */
export async function uniquePath(conn: RestConn, path: string, exclude?: Set<string>): Promise<string> {
  const dot = path.lastIndexOf('.');
  const insert = (suffix: string) =>
    dot > 0 ? path.slice(0, dot) + suffix + path.slice(dot) : path + suffix;
  if (!exclude?.has(path) && (await getVaultFile(conn, path)) === null) return path;
  const stamp = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const base = `-${stamp.getFullYear()}${p(stamp.getMonth() + 1)}${p(stamp.getDate())}-${p(stamp.getHours())}${p(stamp.getMinutes())}${p(stamp.getSeconds())}`;
  for (let i = 0; i < 8; i++) {
    const candidate = insert(i === 0 ? base : `${base}-${i + 1}`);
    if (!exclude?.has(candidate) && (await getVaultFile(conn, candidate)) === null) return candidate;
  }
  for (let i = 0; i < 8; i++) {
    const fallback = insert(`-${uid().slice(0, 8)}`);
    if (!exclude?.has(fallback)) return fallback;
  }
  return insert(`-${uid()}`); // 兜底：完整随机后缀
}

/** 原子防同名覆盖写入：以 If-None-Match: *（createOnly）尝试写入，遇冲突换名重试 */
export async function writeUniqueNote(
  conn: RestConn,
  basePath: string,
  content: string,
  maxAttempts = 8,
): Promise<string> {
  const tried = new Set<string>();
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidate = await uniquePath(conn, basePath, tried);
    try {
      await putNote(conn, candidate, content, { createOnly: true });
      return candidate;
    } catch (e) {
      if (e instanceof RestConflictError) {
        tried.add(candidate);
        continue;
      }
      throw e;
    }
  }
  throw new Error('多次尝试避开同名文件仍冲突，笔记内容已保留，请重试');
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
