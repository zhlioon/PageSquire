import {
  SEGMENT_SECONDS, fetchBytes, parseResponse, repeatedTexts, resolveVideo, signedUrl, snapshotBase,
  type FetchBudget, type VideoIdentity,
} from './bili-feedback';
import { beginBiliFeedbackRead, ensureWbiKey } from './wbi';
import {
  capRetainedRecords, resolveFullReadTimings, runFullUnits, type FullReadTimings, type FullUnitBatch,
} from './feedback-full-read';
import { decodeDanmaku } from './bili-feedback-proto';
import { timeLabel, type FeedbackFullProgress, type VideoFeedbackRecord, type VideoFeedbackRequest, type VideoFeedbackSnapshot } from '../shared/video-feedback';

// 弹幕读全读取层：kind=danmaku 且 request.full=true 时按顺序读全当前分P的全部 6 分钟分段。
// 进度保存在快照 full 字段上，跨多次工具调用从断点续读；批内预算、请求间隔、限流退避与
// 失败补读由 feedback-full-read.ts 的公共骨架承担。逐批摘要与最终归并在 chat-feedback-full.ts。

/** 单批原文留存上限（路 C 后降级为保险丝：与普通读取共用同一组数值，防异常膨胀；
 *  正常使用碰不到）：50000 条或 1000 万字符，先到为准；超出丢弃最早分段原文，统计与笔记保留。 */
export const FULL_RETENTION_LIMITS = { records: 50_000, chars: 10_000_000 };

/** 读全单批的外层中止定时器：与普通读取一致为 30 秒，略高于骨架的 27 秒时间预算，
 *  仅拦截卡死的单次请求。 */
const FULL_TIMER_MS = 30_000;

class FullReadTimeoutError extends Error {
  constructor() {
    super('读取达到单批时间上限');
    this.name = 'FullReadTimeoutError';
  }
}

export interface DanmakuFullReadOptions {
  /** 测试注入：请求间隔、限流等待、时间预算与时钟。缺省为生产数值。 */
  timings?: Partial<FullReadTimings>;
  /** 测试注入：单批外层中止定时器毫秒数（生产固定 30000）。 */
  timerMs?: number;
}

function freshState(totalUnits: number): FeedbackFullProgress {
  return {
    totalUnits, nextUnit: 1, doneUnits: [], failedUnits: [], blockedUnits: [],
    throttled: false, batches: 0, notes: [], readCount: 0,
  };
}

function mergeUnitRuns(units: number[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (const unit of [...units].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1];
    if (last && last[1] + 1 === unit) last[1] = unit;
    else runs.push([unit, unit]);
  }
  return runs;
}

function unitRangeLabel(from: number, to: number, duration: number): string {
  const fromSec = (from - 1) * SEGMENT_SECONDS;
  const toSec = Math.min(to * SEGMENT_SECONDS, duration);
  return `第 ${from}${to > from ? `–${to}` : ''} 段（${timeLabel(fromSec)}–${timeLabel(toSec)}）`;
}

function unitTimeRange(from: number, to: number, duration: number): string {
  return `${timeLabel((from - 1) * SEGMENT_SECONDS)}–${timeLabel(Math.min(to * SEGMENT_SECONDS, duration))}`;
}

function listUnitRuns(units: number[]): string {
  return mergeUnitRuns(units).map(([from, to]) => `第 ${from}${to > from ? `–${to}` : ''} 段`).join('、');
}

function coverageOf(video: VideoIdentity, state: FeedbackFullProgress, totals: VideoFeedbackSnapshot['totals'],
  complete: boolean, droppedTotal: number, timedOut: boolean): string {
  const totalText = totals?.danmaku !== undefined ? `（站点统计该视频共 ${totals.danmaku} 条弹幕）` : '';
  const span = `本分P共 ${state.totalUnits} 个 6 分钟分段（${timeLabel(0)}–${timeLabel(video.duration)}）`;
  // 「读取失败」只指拿到了服务器应答、补读仍失败的分段；请求发不出去（断网）的分段
  // 如实说成「这次没读到（可能是网络问题），继续读取时会先补读」，整批中断时不列清单。
  const hardFailed = state.failedUnits.filter((item) => !item.noResponse);
  const networkUnread = state.failedUnits.filter((item) => item.noResponse);
  const failedAll = hardFailed.map((item) => item.unit);
  const allMissed = state.failedUnits.map((item) => item.unit);
  const retriedFailed = hardFailed.filter((item) => item.retried).map((item) => item.unit);
  const failuresText = failedAll.length
    ? `，另有 ${failedAll.length} 段读取失败（${listUnitRuns(failedAll)}）` +
      `${retriedFailed.length ? `，${listUnitRuns(retriedFailed)}已重试仍失败` : ''}，这些分段没有读到的原文存在缺口`
    : '';
  const networkText = !state.interrupted && networkUnread.length
    ? `，${listUnitRuns(networkUnread.map((item) => item.unit))}这次没读到（可能是网络问题），继续读取时会先补读`
    : '';
  let head: string;
  if (complete && !failedAll.length) {
    head = `全量读取完成：${span}，已按顺序读完 ${state.totalUnits}/${state.totalUnits} 段，累计读取 ${state.readCount} 条弹幕${totalText}。`;
  } else if (complete) {
    head = `全量读取已到末尾：${span}，已尝试完全部分段${failuresText}，累计读取 ${state.readCount} 条弹幕${totalText}。`;
  } else if (state.interrupted) {
    head = `全量读取中断：${span}，本批一个分段都没读成功，断点未前进（从第 ${state.nextUnit} 段起），累计读取 ${state.readCount} 条弹幕${totalText}。`;
  } else {
    head = `全量读取进行中：${span}，已按顺序读完 ${state.doneUnits.length}/${state.totalUnits} 段${failuresText}${networkText}，累计读取 ${state.readCount} 条弹幕${totalText}。`;
  }
  const covered = mergeUnitRuns(state.doneUnits);
  const coveredText = covered.length
    ? `已覆盖 ${covered.map(([from, to]) => unitTimeRange(from, to, video.duration)).join('、')}。`
    : '尚无已读完的分段。';
  const lastBatch = state.lastBatch && state.lastBatch.to >= state.lastBatch.from
    ? `本次读到${unitRangeLabel(state.lastBatch.from, state.lastBatch.to, video.duration)}${state.lastBatch.throttled ? '，被限流中断' : ''}。`
    : '';
  const failedText = failedAll.length ? `失败分段：${listUnitRuns(failedAll)}。` : '';
  const networkSentence = !state.interrupted && networkUnread.length
    ? `${listUnitRuns(networkUnread.map((item) => item.unit))}这次没读到（可能是网络问题），继续读取时会先补读。`
    : '';
  const blockedText = state.blockedUnits.length ? `被限流未读分段：${listUnitRuns(state.blockedUnits)}。` : '';
  // 「尚未读取」包含被限流未读的分段（它们会被断点续读重新尝试）。
  const readUnits = new Set([...state.doneUnits, ...allMissed]);
  const unread: number[] = [];
  for (let unit = 1; unit <= state.totalUnits; unit++) {
    if (!readUnits.has(unit)) unread.push(unit);
  }
  const unreadText = !complete && !state.interrupted && unread.length
    ? `尚未读取${unitRangeLabel(unread[0]!, unread[unread.length - 1]!, video.duration)}。`
    : '';
  const droppedText = droppedTotal > 0
    ? `原文留存已达上限，最早的 ${droppedTotal} 条原文已丢弃，累计读取数、时间分布与各批笔记仍完整保留。`
    : '';
  const timeoutText = timedOut ? '本次读取达到单批时间上限，进度已保存，可继续读取。' : '';
  const caliber = '统计仅针对实际读到的当前弹幕池；读全指读完弹幕接口当前返回的全部时间段，不保证等于站点统计的总数。';
  return [head, coveredText, lastBatch, failedText, networkSentence, blockedText, unreadText, droppedText, timeoutText, caliber]
    .filter(Boolean).join('');
}

function buildSnapshot(request: VideoFeedbackRequest, video: VideoIdentity, state: FeedbackFullProgress,
  addedRecords: VideoFeedbackRecord[], retained: VideoFeedbackRecord[], droppedTotal: number,
  complete: boolean, timedOut: boolean): VideoFeedbackSnapshot {
  // 读全忽略 scope、时间范围与筛选参数：统一按无关键词的全片口径。includeStyle 是展示选项，
  // 路 D 起随 request 穿透（整体读取可带）；includeAuthor 保持 undefined——弹幕不反查发送者。
  const base = snapshotBase({
    ...request, keyword: undefined, color: undefined, fontSize: undefined, mode: undefined,
    includeAuthor: undefined,
  }, video);
  const warnings: string[] = [];
  // 「读取失败」只指拿到了服务器应答的分段；请求发不出去（断网）的分段由后面的网络说明承担。
  for (const failure of [...state.failedUnits].sort((a, b) => a.unit - b.unit)) {
    if (failure.noResponse) continue;
    warnings.push(`第 ${failure.unit} 个弹幕时间分段未读完：${failure.message}${failure.retried ? '（续读补读后仍失败）' : ''}`);
  }
  const noResponseLeft = state.failedUnits.filter((failure) => failure.noResponse && !failure.retried);
  if (!state.interrupted && noResponseLeft.length) {
    warnings.push(`${listUnitRuns(noResponseLeft.map((failure) => failure.unit))}这次没读到（可能是网络问题），继续读取时会先补读`);
  }
  if (state.blockedUnits.length) {
    warnings.push(`${listUnitRuns(state.blockedUnits)}因B站暂时限制读取未读完，进度已保存，稍后可从断点继续`);
  }
  if (state.interrupted) {
    warnings.push('本批一个分段都没读成功（可能是网络中断），断点未前进，稍后可从断点继续');
  }
  if (droppedTotal > 0) {
    warnings.push(`原文留存已达上限，最早的 ${droppedTotal} 条原文已丢弃；累计读取数、时间分布与各批笔记仍完整保留。`);
  }
  if (timedOut) warnings.push('本次读取达到单批时间上限，已保存进度，可继续读取。');
  return {
    ...base,
    key: `danmaku-full:${video.cid}`,
    range: { from: 0, to: video.duration },
    requestedCount: FULL_RETENTION_LIMITS.records,
    readCount: state.readCount,
    scannedCount: state.readCount,
    matchedCount: state.readCount,
    sampled: false,
    truncated: !complete || droppedTotal > 0 || state.failedUnits.length > 0,
    complete,
    coverage: coverageOf(video, state, base.totals, complete, droppedTotal, timedOut),
    records: retained,
    latestBatchIds: addedRecords.map((record) => record.id),
    repeated: repeatedTexts(retained),
    timeBins: state.timeBins,
    warnings,
    full: state,
  };
}

/** 把骨架一批的结果写回读全状态（导出供评论读全复用同一套断点/失败/限流状态语义）。 */
export function applyBatch(state: FeedbackFullProgress, batch: FullUnitBatch | null, prevNextUnit: number): void {
  if (!batch) return;
  const interrupted = batch.interrupted;
  for (const unit of batch.done) if (!state.doneUnits.includes(unit)) state.doneUnits.push(unit);
  for (const failure of batch.failed) {
    // 只有拿到了服务器应答的失败才算「分段本身有问题」：补读仍失败才消耗补读机会；
    // 没收到应答（断网）的失败保留补读机会，中断批次里的所有失败都同样保留。
    const consumesRetry = !interrupted && failure.retried && !failure.noResponse;
    const existing = state.failedUnits.find((item) => item.unit === failure.unit);
    if (existing) {
      existing.message = failure.message;
      existing.noResponse = failure.noResponse;
      if (consumesRetry) existing.retried = true;
    } else {
      state.failedUnits.push({ unit: failure.unit, message: failure.message, retried: consumesRetry, noResponse: failure.noResponse });
    }
  }
  const settled = new Set([...batch.done, ...batch.failed.map((item) => item.unit)]);
  // 补读成功的单元从失败清单移除；补读仍失败的由上面的更新循环消耗补读机会。
  const doneSet = new Set(batch.done);
  state.failedUnits = state.failedUnits.filter((failure) => !doneSet.has(failure.unit));
  state.blockedUnits = state.blockedUnits.filter((unit) => !settled.has(unit));
  if (batch.blocked !== null && !state.blockedUnits.includes(batch.blocked)) state.blockedUnits.push(batch.blocked);
  // 中断：断点不前进（这一批没拿到可用的服务器应答，续读时重新尝试）。
  state.nextUnit = interrupted ? prevNextUnit : batch.nextUnit;
  state.throttled = batch.reason === 'throttled';
  state.interrupted = interrupted;
  // 「本次读到」只统计这一批真正读成功的单元：一批里一个都没读成功时不含该句，
  // 避免把请求发不出去的单元误写进「读到」范围。
  if (batch.done.length) {
    state.lastBatch = {
      from: Math.min(...batch.done),
      to: Math.max(...batch.done),
      throttled: batch.reason === 'throttled',
    };
  } else {
    delete state.lastBatch;
  }
}

/** 读全一次调用的结果：快照按留存上限裁剪后落盘；addedRecords 是本批完整新增记录
 *  （裁剪之前），供编排层逐块摘要，不落入快照。 */
export interface DanmakuFullReadResult {
  snapshot: VideoFeedbackSnapshot;
  addedRecords: VideoFeedbackRecord[];
}

async function readDanmakuFull(request: VideoFeedbackRequest, video: VideoIdentity,
  previous: VideoFeedbackSnapshot | undefined, budget: FetchBudget, timings: FullReadTimings): Promise<DanmakuFullReadResult> {
  const totalUnits = Math.max(1, Math.ceil(video.duration / SEGMENT_SECONDS));
  const state: FeedbackFullProgress = previous?.full
    ? { ...structuredClone(previous.full), totalUnits }
    : freshState(totalUnits);
  // 累积原文按 ID 去重（分段之间不重叠，重复仅见于弹幕池更新）；留存上限之外的最早原文会被丢弃，
  // 但分段不重叠保证被丢弃的 ID 不会在后续批次重现。
  const records = new Map<string, VideoFeedbackRecord>((previous?.records ?? []).map((record) => [record.id, record]));
  const seenIds = new Set(records.keys());
  const addedRecords: VideoFeedbackRecord[] = [];
  let timedOut = false;

  const fetchUnit = async (unit: number): Promise<void> => {
    const url = await signedUrl('/x/v2/dm/wbi/web/seg.so', { type: 1, oid: video.cid, pid: video.aid, segment_index: unit }, budget);
    const bytes = await fetchBytes(url, budget);
    // JSON 错误包（含限流码）在此抛出；protobuf 弹幕包直接解码。
    if (bytes[0] === 123 || bytes[0] === 60) parseResponse(bytes);
    for (const record of decodeDanmaku(bytes)) {
      if (seenIds.has(record.id)) continue;
      seenIds.add(record.id);
      records.set(record.id, record);
      addedRecords.push(record);
    }
  };

  // 续读时先补读尚未消耗补读机会的失败分段，再继续新分段；共用单批请求上限。
  const retryUnits = state.failedUnits.filter((failure) => !failure.retried).map((failure) => failure.unit).sort((a, b) => a - b);
  const prevNextUnit = state.nextUnit;
  let batch: FullUnitBatch | null = null;
  try {
    batch = await runFullUnits({ retryUnits, startUnit: state.nextUnit, totalUnits }, fetchUnit, timings, budget.signal);
  } catch (error) {
    // 单批时间上限（外层定时器）：到此为止的原文与进度照常入快照，不丢进度。
    if (error instanceof FullReadTimeoutError) timedOut = true;
    else throw error;
  }

  applyBatch(state, batch, prevNextUnit);
  if (addedRecords.length) {
    state.batches += 1;
    state.readCount += addedRecords.length;
    const binSize = video.duration / 6;
    state.timeBins ??= Array.from({ length: 6 }, (_, i) => ({ from: i * binSize, to: (i + 1) * binSize, count: 0 }));
    for (const record of addedRecords) {
      const index = Math.min(state.timeBins.length - 1, Math.max(0, Math.floor((record.position ?? 0) / binSize)));
      state.timeBins[index]!.count++;
    }
  }
  // 完成 = 全部单元尝试完毕且没有待补读的失败分段；仍有失败分段时不算「完成」口径下的完整读取。
  const complete = state.nextUnit > state.totalUnits && !state.failedUnits.some((failure) => !failure.retried);
  // 按视频时间排序后保留末尾放得下的原文（丢弃最早分段），统计与笔记不受影响。
  const ordered = [...records.values()].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const { records: retained } = capRetainedRecords(ordered, FULL_RETENTION_LIMITS);
  const droppedTotal = Math.max(0, state.readCount - retained.length);
  return {
    snapshot: buildSnapshot(request, video, state, addedRecords, retained, droppedTotal, complete, timedOut),
    addedRecords,
  };
}

/**
 * 读全当前分P全部弹幕（request.full=true 且 kind=danmaku）。与 readBiliFeedback 平行的入口：
 * 外层定时器 30 秒；即使单批超时也返回已取得的进度快照（不丢进度），其余错误照常抛出。
 * previous 传入同视频同分P的读全快照即从断点续读（先补读失败分段）；省略则从头开始。
 * 返回 { snapshot, addedRecords }：快照按留存上限裁剪，addedRecords 为本批完整新增记录
 * （裁剪之前，仅本次调用内有效），供逐块摘要使用。
 */
export async function readBiliFeedbackFull(request: VideoFeedbackRequest, previous: VideoFeedbackSnapshot | undefined,
  signal?: AbortSignal, options?: DanmakuFullReadOptions): Promise<DanmakuFullReadResult> {
  // 新读取开始：上次读取遗留的 nav 失败结果不再复用（与普通读取、评论读全入口一致）。
  beginBiliFeedbackRead();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new DOMException('读取已停止', 'AbortError'));
  const timer = setTimeout(() => controller.abort(new FullReadTimeoutError()), options?.timerMs ?? FULL_TIMER_MS);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  try {
    const budget: FetchBudget = { signal: controller.signal, requests: 0 };
    const video = await resolveVideo(request, budget);
    // 前置条件：任何分段请求之前先取得签名密钥；取不到让本次调用整体失败，
    // 不记录任何分段失败、不推进断点（签名失败不该被当成「分段本身有问题」）。
    await ensureWbiKey();
    return await readDanmakuFull(request, video, previous, budget, resolveFullReadTimings(options?.timings));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
