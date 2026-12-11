import type { VideoFeedbackRecord } from '../shared/video-feedback';

// 读全公共骨架：与反馈种类无关的单元推进循环、请求间隔、预算与限流退避、原文留存上限。
// 弹幕读全（bili-feedback-full.ts）直接使用；后续评论读全（楼中楼）复用同一套循环与留存，
// 只需提供自己的 fetchUnit（一栋楼的分页读取）与状态换算。

export const FULL_READ_LIMITS = {
  /** 每次工具调用最多发出的单元请求次数（含重试；view/导航签名请求另计）。 */
  maxUnitRequests: 24,
  /** 相邻请求之间的间隔，毫秒。 */
  requestGapMs: 200,
  /** 被限流后的重试等待，毫秒。 */
  throttleRetryWaitMs: 2000,
  /** 单批取数据的整体时间预算，毫秒。比外层 30 秒定时器少留 3 秒余量，
   *  让循环先于外层中止干净停下并返回进度，而不是把进度丢给超时错误。 */
  batchTimeBudgetMs: 27_000,
} as const;

export interface FullReadTimings {
  maxUnitRequests: number;
  requestGapMs: number;
  throttleRetryWaitMs: number;
  batchTimeBudgetMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
}

export function resolveFullReadTimings(overrides?: Partial<FullReadTimings>): FullReadTimings {
  return {
    maxUnitRequests: overrides?.maxUnitRequests ?? FULL_READ_LIMITS.maxUnitRequests,
    requestGapMs: overrides?.requestGapMs ?? FULL_READ_LIMITS.requestGapMs,
    throttleRetryWaitMs: overrides?.throttleRetryWaitMs ?? FULL_READ_LIMITS.throttleRetryWaitMs,
    batchTimeBudgetMs: overrides?.batchTimeBudgetMs ?? FULL_READ_LIMITS.batchTimeBudgetMs,
    now: overrides?.now ?? (() => Date.now()),
    wait: overrides?.wait ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
}

/** B 站限流（JSON -352/-412、HTTP 412/429）专用错误：读全循环据此走
 *  「等待约 2 秒重试一次、仍被拒立即停批并不再发请求」的退避路径。 */
export class RateLimitedError extends Error {
  constructor(message = 'B站暂时限制了读取，请稍后重试') {
    super(message);
    this.name = 'RateLimitedError';
  }
}

export function isRateLimitedError(error: unknown): boolean {
  return error instanceof RateLimitedError;
}

/** fetch 本身失败（没有收到任何服务器应答，如断网、DNS 失败）。与「服务器应答了但出错」
 *  区分：前者整批按中断处理（断点不前进、补读机会不消耗），后者才可能消耗补读机会。
 *  message 沿用原始错误文案，普通读取路径的警告文字不变。 */
export class NetworkUnreachableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'NetworkUnreachableError';
  }
}

export function isNetworkUnreachableError(error: unknown): boolean {
  return error instanceof NetworkUnreachableError;
}

/** 单元内部的子请求预算句柄：一个单元可能需要多次请求（如评论读全的一栋楼要翻多页），
 *  fetchUnit 在第一次请求之外，每发一次子请求前调用一次以消耗单批请求预算。 */
export type UnitRequestSpend = () => boolean;

/** fetchUnit 在单元读完前耗尽单批预算（请求上限或时间预算）时抛出：循环据此把该单元
 *  停在中间（不算成功也不算失败），立即结束本批并保留断点，续读从同一单元接着读。 */
export class UnitBudgetPausedError extends Error {
  constructor(readonly reason: 'request-limit' | 'time-limit') {
    super(reason === 'request-limit' ? '达到单批请求上限' : '达到单批时间预算');
    this.name = 'UnitBudgetPausedError';
  }
}

export interface FullUnitBatch {
  /** 循环停下的位置：被限流的单元本身，或第一个未尝试的单元；全部读完时为 totalUnits + 1。 */
  nextUnit: number;
  /** 本批实际尝试的单元区间（from > to 表示一个都没尝试到）。 */
  from: number;
  to: number;
  /** 本批成功读取的单元序号（含补读成功）。 */
  done: number[];
  /** 本批尝试后仍失败的单元及原因；retried=true 表示这是续读补读的一轮；
   *  noResponse=true 表示没有收到任何服务器应答（请求发不出去）。 */
  failed: Array<{ unit: number; message: string; retried: boolean; noResponse: boolean }>;
  /** 本批补读（续读时重试历史失败单元）涉及的单元序号。 */
  retryAttempted: number[];
  /** 本批被限流中断的单元（重试仍被拒）；其余单元尚未尝试。 */
  blocked: number | null;
  /** 本批实际发出的单元请求次数（含重试）。 */
  requests: number;
  /** 停止原因：读完、请求上限、时间上限、被限流。 */
  reason: 'complete' | 'request-limit' | 'time-limit' | 'throttled';
  /** 本批一个单元都没读成功（典型为断网）：断点不前进、补读机会不消耗。 */
  interrupted: boolean;
}

export interface FullUnitPlan {
  /** 续读时优先补读的历史失败单元（尚未消耗补读机会的），先于新单元执行。 */
  retryUnits: number[];
  /** 新单元的起始序号（1-based）。 */
  startUnit: number;
  /** 全部单元数。 */
  totalUnits: number;
}

interface AttemptOutcome {
  outcome: 'done' | 'failed' | 'blocked' | 'paused';
  message: string;
  /** true = fetch 本身失败，没有收到任何服务器应答（如断网）。 */
  noResponse: boolean;
  /** outcome='paused' 时本批停止原因（请求上限或时间预算）。 */
  pauseReason?: 'request-limit' | 'time-limit';
}

/**
 * 顺序读全的单元推进循环：先补读历史失败单元（每次补读每个单元最多一轮），
 * 再从 startUnit 起逐个读取新单元，直到全部单元尝试完毕，或撞上请求上限／时间预算，
 * 或被限流中断。每个单元最多两次请求尝试：首次失败后，限流等约 2 秒、其他失败等常规间隔
 * 再试一次；仍被限流则立即停批。补读与新单元共用单批请求上限。
 * fetchUnit 由具体种类提供（弹幕=取一个分段，评论=读完一栋楼的剩余回复页），
 * 抛 RateLimitedError 表示限流，抛 NetworkUnreachableError 表示请求发不出去；
 * 需要多次请求的单元通过 spend 消耗单批请求预算，预算用完时抛 UnitBudgetPausedError
 * 把该单元停在中间（不算成功也不算失败），本批立即结束并保留断点。
 */
export async function runFullUnits(plan: FullUnitPlan, fetchUnit: (unit: number, spend: UnitRequestSpend) => Promise<void>,
  timings: FullReadTimings, signal: AbortSignal): Promise<FullUnitBatch> {
  const startedAt = timings.now();
  const outOfTime = () => timings.now() - startedAt >= timings.batchTimeBudgetMs;
  const first = plan.retryUnits.length ? Math.min(plan.retryUnits[0]!, plan.startUnit) : plan.startUnit;
  const batch: FullUnitBatch = {
    nextUnit: plan.startUnit, from: first, to: first - 1, done: [], failed: [], retryAttempted: [],
    blocked: null, requests: 0, reason: 'complete', interrupted: false,
  };
  /** 单元尝试的第一次请求已由 attemptUnit 计数，这里只服务该单元的后续子请求。 */
  const spend: UnitRequestSpend = () => {
    if (batch.requests >= timings.maxUnitRequests || outOfTime()) return false;
    batch.requests++;
    return true;
  };
  // 「本批中断」看这一批有没有拿到过服务器应答：整批零成功、未被限流，且失败全部是
  // 请求发不出去（断网）→ 一律按中断处理：断点不前进、补读机会不消耗，纯补读批次同样。
  // 只有拿到了服务器应答的失败（HTTP 状态码、B站业务码）才算「分段本身有问题」，
  // 补读仍失败才消耗补读机会，让「个别分段一直 500、网络正常」仍能正常收尾。
  const interrupted = () => batch.done.length === 0 && batch.blocked === null &&
    (batch.failed.length > 0 || batch.retryAttempted.length > 0) &&
    batch.failed.every((failure) => failure.noResponse);

  /** 单个单元的尝试流程：最多两次请求（限流等待约 2 秒、其他失败等常规间隔后重试），
   *  都计入单批请求上限。 */
  const attemptUnit = async (unit: number): Promise<AttemptOutcome> => {
    let throttled = false;
    let message = '';
    let noResponse = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (batch.requests >= timings.maxUnitRequests) {
        return { outcome: throttled ? 'blocked' : 'failed', message: message || '达到单批请求上限，未能重试', noResponse };
      }
      await timings.wait(attempt > 0 && throttled ? timings.throttleRetryWaitMs : timings.requestGapMs);
      signal.throwIfAborted();
      batch.requests++;
      batch.to = unit;
      try {
        await fetchUnit(unit, spend);
        return { outcome: 'done', message: '', noResponse: false };
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof UnitBudgetPausedError) {
          return { outcome: 'paused', message: '', noResponse: false, pauseReason: error.reason };
        }
        throttled = isRateLimitedError(error);
        noResponse = noResponse || isNetworkUnreachableError(error);
        message = error instanceof Error ? error.message : String(error);
      }
    }
    return { outcome: throttled ? 'blocked' : 'failed', message: message || '读取失败', noResponse };
  };

  for (const unit of plan.retryUnits) {
    if (batch.requests >= timings.maxUnitRequests || outOfTime()) {
      batch.reason = batch.requests >= timings.maxUnitRequests ? 'request-limit' : 'time-limit';
      batch.interrupted = interrupted();
      return batch;
    }
    signal.throwIfAborted();
    batch.retryAttempted.push(unit);
    const { outcome, message, noResponse, pauseReason } = await attemptUnit(unit);
    if (outcome === 'done') batch.done.push(unit);
    else if (outcome === 'blocked') {
      batch.blocked = unit;
      batch.reason = 'throttled';
      batch.nextUnit = unit;
      return batch;
    } else if (outcome === 'paused') {
      batch.reason = pauseReason!;
      batch.nextUnit = unit;
      return batch;
    } else batch.failed.push({ unit, message: `补读仍失败：${message}`, retried: true, noResponse });
  }

  let unit = plan.startUnit;
  while (unit <= plan.totalUnits) {
    // 断点回退（中断批次）会让补读单元与顺序区间重叠：本批已尝试过的单元不再重复请求。
    if (batch.retryAttempted.includes(unit)) {
      unit++;
      continue;
    }
    if (batch.requests >= timings.maxUnitRequests) {
      batch.reason = 'request-limit';
      break;
    }
    if (outOfTime()) {
      batch.reason = 'time-limit';
      break;
    }
    signal.throwIfAborted();
    const { outcome, message, noResponse, pauseReason } = await attemptUnit(unit);
    if (outcome === 'done') {
      batch.done.push(unit);
      unit++;
      continue;
    }
    if (outcome === 'paused') {
      batch.reason = pauseReason!;
      break;
    }
    if (outcome === 'blocked') {
      batch.blocked = unit;
      batch.reason = 'throttled';
      break;
    }
    batch.failed.push({ unit, message, retried: false, noResponse });
    unit++;
  }
  batch.nextUnit = batch.blocked !== null ? batch.blocked : unit;
  batch.interrupted = interrupted();
  return batch;
}

export interface RetentionLimits {
  records: number;
  chars: number;
}

/**
 * 原文留存上限（与种类无关）：按调用方给定的顺序保留末尾能放下的记录（先到上限为准），
 * 超出的较早记录丢弃。累计读取数、统计与笔记由调用方单独保留，不随原文丢弃减少。
 */
export function capRetainedRecords(ordered: VideoFeedbackRecord[], limits: RetentionLimits):
  { records: VideoFeedbackRecord[]; dropped: number } {
  let chars = 0;
  const kept: VideoFeedbackRecord[] = [];
  for (let index = ordered.length - 1; index >= 0; index--) {
    const record = ordered[index]!;
    if (kept.length >= limits.records || chars + record.text.length > limits.chars) break;
    kept.push(record);
    chars += record.text.length;
  }
  kept.reverse();
  return { records: kept, dropped: ordered.length - kept.length };
}
