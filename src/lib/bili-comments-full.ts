import {
  MAX_SEEN_COMMENTS, attachRelations, commentRecord,
  freshLane, jsonGet, messageOf, refillLane, repeatedTexts, resolveVideo, snapshotBase,
  type ApiComment, type FetchBudget, type VideoIdentity,
} from './bili-feedback';
import {
  capRetainedRecords, isNetworkUnreachableError, isRateLimitedError, resolveFullReadTimings,
  runFullUnits, UnitBudgetPausedError, type FullReadTimings, type FullUnitBatch, type UnitRequestSpend,
} from './feedback-full-read';
import { applyBatch, FULL_RETENTION_LIMITS } from './bili-feedback-full';
import { beginBiliFeedbackRead, ensureBiliLoginState, ensureWbiKey } from './wbi';
import { GUEST_COMMENTS_FACT } from '../shared/video-feedback';
import type {
  FeedbackFullProgress, VideoFeedbackRecord, VideoFeedbackRequest, VideoFeedbackSnapshot,
} from '../shared/video-feedback';

// 评论读全读取层：kind=comments 且 request.full=true 时一次读全（含楼中楼），可跨多次调用续读。
// 一批内先读完主评论（热门/近期两通道交替，与普通读取共用 refillLane 游标语义），两通道都到头后
// 按点赞从高到低确定楼清单（一栋楼=一个单元），复用 feedback-full-read.ts 的 runFullUnits 逐楼读
// 楼中楼：每楼从上次读到的页接着翻页直到读完，楼内翻页通过 spend 消耗与主评论分页共用的单批
// 请求预算（24 次）与批时间预算（27 秒）。断点 = 两通道游标 + 每楼 nextPage + 楼清单单元序号，
// 全部保存在快照（full + comments）上；逐批摘要与最终归并在 chat-feedback-full.ts。

/** 楼中楼分页接口路径与每页条数（与普通读取 addThread 一致，该接口不走 wbi 签名）。 */
const REPLY_API = 'https://api.bilibili.com/x/v2/reply/reply';
const THREAD_PAGE_SIZE = 20;

/** 主评论通道在同一页连续拿到应答仍失败的放弃阈值（含首次；偶发失败、续读恢复不受影响）。 */
const LANE_MAX_CONSECUTIVE_FAILURES = 3;

/** 单批外层中止定时器：与普通读取、弹幕读全一致为 30 秒。 */
const FULL_TIMER_MS = 30_000;

class CommentsFullTimeoutError extends Error {
  constructor() {
    super('读取达到单批时间上限');
    this.name = 'CommentsFullTimeoutError';
  }
}

export interface CommentsFullReadOptions {
  /** 测试注入：请求间隔、限流等待、时间预算与时钟。缺省为生产数值。 */
  timings?: Partial<FullReadTimings>;
  /** 测试注入：单批外层中止定时器毫秒数（生产固定 30000）。 */
  timerMs?: number;
}

export interface CommentsFullReadResult {
  /** 快照按留存上限裁剪后落盘；addedRecords 是本批完整新增记录（裁剪之前），供编排层逐块摘要。 */
  snapshot: VideoFeedbackSnapshot;
  addedRecords: VideoFeedbackRecord[];
  /** 本次调用确认到的 B 站登录态：true 已登录／false 未登录／null 未知（编排层据此调整回执措辞）。 */
  login: boolean | null;
}

function freshCommentsFullState(): FeedbackFullProgress {
  return { totalUnits: 0, nextUnit: 1, doneUnits: [], failedUnits: [], blockedUnits: [], throttled: false, batches: 0, notes: [], readCount: 0 };
}

type LaneName = 'hot' | 'time';

/** 主评论阶段的本批停止原因：lanes-end=没有可继续推进的通道（含两通道到头）。 */
type MainStop = 'lanes-end' | 'request-limit' | 'time-limit' | 'throttled' | 'network' | 'seen-limit';

function mergeThreadRuns(units: number[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (const unit of [...units].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1];
    if (last && last[1] + 1 === unit) last[1] = unit;
    else runs.push([unit, unit]);
  }
  return runs;
}

function listThreadRuns(units: number[]): string {
  return mergeThreadRuns(units).map(([from, to]) => `第 ${from}${to > from ? `–${to}` : ''} 个楼`).join('、');
}

/** 提到具体楼时的指认文案：序号之外带主评论作者与开头文字、主评论 ID，能对上是哪条评论。 */
function threadTag(state: FeedbackFullProgress, unit: number): string {
  const rootId = state.threadIds?.[unit - 1];
  if (!rootId) return `第 ${unit} 个楼`;
  const source = state.threadSources?.[rootId];
  if (!source) return `第 ${unit} 个楼（ID ${rootId}）`;
  const head = source.text.length > 12 ? `${source.text.slice(0, 12)}…` : source.text;
  return `第 ${unit} 个楼（${source.author ? `${source.author}的` : ''}评论「${head}」（ID ${rootId}））`;
}

/** 失败／被限流／没读到的楼逐楼列出并指认具体评论（数量少，不合并连续序号）。 */
function listThreadsWithTag(state: FeedbackFullProgress, units: number[]): string {
  return [...units].sort((a, b) => a - b).map((unit) => threadTag(state, unit)).join('、');
}

function threadRangeLabel(from: number, to: number): string {
  return `第 ${from}${to > from ? `–${to}` : ''} 个楼`;
}

function coverageOf(cursors: NonNullable<VideoFeedbackSnapshot['comments']>, state: FeedbackFullProgress,
  totals: VideoFeedbackSnapshot['totals'], complete: boolean, droppedTotal: number, timedOut: boolean,
  stop: MainStop, lanesComplete: boolean, login: boolean | null): string {
  const mainCount = cursors.seenIds.length;
  const replyCount = Math.max(0, state.readCount - mainCount);
  const totalText = totals?.comments !== undefined ? `（站点统计该视频共 ${totals.comments} 条评论，含楼中楼）` : '';
  const laneName = (name: 'hot' | 'time') => (name === 'hot' ? '热门' : '近期');
  const abandoned = state.laneAbandoned ?? [];
  const abandonedParts = abandoned.map((name) =>
    `${laneName(name)}评论从第 ${state.laneFailures?.[name]?.page ?? '?'} 页起读取失败，其后未读`);
  const abandonedMainPart = abandoned.length === 1
    ? `主评论${abandonedParts[0]}、${laneName(abandoned[0] === 'hot' ? 'time' : 'hot')}已读到可读末尾（累计 ${mainCount} 条）`
    : abandoned.length === 2
      ? `主评论${abandonedParts.join('、')}（累计 ${mainCount} 条）`
      : `主评论热门与近期两路${lanesComplete ? '已读到可读末尾' : '尚未到头'}（累计 ${mainCount} 条）`;
  const mainPart = abandoned.length ? abandonedMainPart
    : `主评论热门与近期两路${lanesComplete ? '已读到可读末尾' : '尚未到头'}（累计 ${mainCount} 条）`;
  const threadsPart = state.threadIds
    ? `楼中楼共 ${state.totalUnits} 个楼需要读取、已读完 ${state.doneUnits.length} 个、累计读取 ${replyCount} 条回复`
    : '楼中楼将在主评论读完之后按点赞从高到低读取';
  // 「读取失败」只指拿到了服务器应答、补读仍失败的楼；请求发不出去（断网）的楼
  // 如实说成「这次没读到（可能是网络问题），继续读取时会先补读」，整批中断时不列清单。
  const hardFailed = state.failedUnits.filter((item) => !item.noResponse);
  const networkUnread = state.failedUnits.filter((item) => item.noResponse);
  const failedAll = hardFailed.map((item) => item.unit);
  const allMissed = state.failedUnits.map((item) => item.unit);
  const retriedFailed = hardFailed.filter((item) => item.retried).map((item) => item.unit);
  const failuresText = failedAll.length
    ? `，另有 ${failedAll.length} 个楼读取失败：${listThreadsWithTag(state, failedAll)}` +
      `${retriedFailed.length ? `（${listThreadsWithTag(state, retriedFailed)}已重试仍失败）` : ''}，这些楼没有读到的回复存在缺口`
    : '';
  const networkText = !state.interrupted && networkUnread.length
    ? `，${listThreadsWithTag(state, networkUnread.map((item) => item.unit))}这次没读到（可能是网络问题），继续读取时会先补读`
    : '';
  let head: string;
  if (state.seenLimitReached) {
    head = `全量读取已到末尾：主评论达到 ${MAX_SEEN_COMMENTS} 条上限、未能读完（已读取 ${mainCount} 条），其后的楼中楼也未读，` +
      `合计 ${state.readCount} 条评论记录${totalText}。`;
  } else if (complete && !failedAll.length && !abandoned.length) {
    head = `全量读取完成：${mainPart}，楼中楼共 ${state.totalUnits} 个楼全部读完，累计读取 ${replyCount} 条回复，合计 ${state.readCount} 条评论记录${totalText}。`;
  } else if (complete) {
    // 有放弃通道时即使楼全部读完也按「已到末尾」口径：放弃通道之后的主评论与其楼中楼是缺口。
    head = `全量读取已到末尾：${abandoned.length ? abandonedParts.join('、') + '，' : ''}` +
      `${abandoned.length === 1 ? '另一路已读到可读末尾，' : ''}` +
      `主评论累计读取 ${mainCount} 条，楼中楼共 ${state.totalUnits} 个楼已全部尝试${failuresText}` +
      `${abandoned.length ? '，放弃通道之后未读的主评论与它们下面的楼中楼未能读取' : ''}，累计读取 ${replyCount} 条回复，合计 ${state.readCount} 条评论记录${totalText}。`;
  } else if (state.interrupted) {
    head = `全量读取中断：本批没有成功读到任何新评论（可能是网络中断），断点未前进，累计读取 ${state.readCount} 条评论记录${totalText}。`;
  } else {
    head = `全量读取进行中：${mainPart}，${threadsPart}${failuresText}${networkText}，合计 ${state.readCount} 条评论记录${totalText}。`;
  }
  // 未登录时「全量读取完成／已到末尾」只对未登录可读范围成立：改写抬头避免暗示读全了整个视频
  //（末尾的事实说明由 buildSnapshot 追加；登录态未知与已登录时逐字不变）。
  if (login === false) {
    head = head.replace('全量读取完成：', '未登录可读范围已读完：').replace('全量读取已到末尾：', '未登录可读范围已到末尾：');
  }
  const coveredText = state.seenLimitReached ? '' : mergeThreadRuns(state.doneUnits).length
    ? `已读完的楼：${listThreadRuns(state.doneUnits)}。`
    : '';
  const lastBatch = state.seenLimitReached ? '' : state.lastBatch && state.lastBatch.to >= state.lastBatch.from
    ? `本次读到${threadRangeLabel(state.lastBatch.from, state.lastBatch.to)}${state.lastBatch.throttled ? '，被限流中断' : ''}。`
    : '';
  const mainStopText = !state.seenLimitReached && !lanesComplete
    ? stop === 'throttled'
      ? '本次主评论读取被B站暂时限制而中止。'
      : stop === 'network'
        ? '本次主评论读取遇到网络问题而中止。'
        : stop === 'request-limit'
          ? '本次主评论读取达到单批请求预算。'
          : stop === 'time-limit'
            ? '本次主评论读取达到单批时间预算。'
            : stop === 'seen-limit'
              ? `本次主评论读取达到 ${MAX_SEEN_COMMENTS} 条上限。`
              : ''
    : '';
  const failedText = failedAll.length ? `失败楼中楼：${listThreadsWithTag(state, failedAll)}。` : '';
  const networkSentence = !state.interrupted && networkUnread.length
    ? `${listThreadsWithTag(state, networkUnread.map((item) => item.unit))}这次没读到（可能是网络问题），继续读取时会先补读。`
    : '';
  const blockedText = state.blockedUnits.length ? `被限流未读楼中楼：${listThreadsWithTag(state, state.blockedUnits)}。` : '';
  // 「尚未读取」包含被限流未读的楼（续读时会从断点重新尝试）。
  const readUnits = new Set([...state.doneUnits, ...allMissed]);
  const unread: number[] = [];
  for (let unit = 1; unit <= state.totalUnits; unit++) {
    if (!readUnits.has(unit)) unread.push(unit);
  }
  const unreadText = !complete && !state.interrupted && unread.length
    ? `尚未读取${threadRangeLabel(unread[0]!, unread[unread.length - 1]!)}。`
    : '';
  const droppedText = droppedTotal > 0
    ? `原文留存已达上限，最早的 ${droppedTotal} 条原文已丢弃，累计读取数与各批笔记仍完整保留，回复仍保留所属主评论原文。`
    : '';
  const timeoutText = timedOut ? '本次读取达到单批时间上限，进度已保存，可继续读取。' : '';
  const caliber = '读全指读完评论接口当前可读范围内的主评论与楼中楼回复，评论接口可读范围不保证等于站点统计的总数。';
  return [head, coveredText, lastBatch, mainStopText, failedText, networkSentence, blockedText, unreadText, droppedText, timeoutText, caliber]
    .filter(Boolean).join('');
}

function buildSnapshot(request: VideoFeedbackRequest, video: VideoIdentity, cursors: NonNullable<VideoFeedbackSnapshot['comments']>,
  state: FeedbackFullProgress, addedRecords: VideoFeedbackRecord[], retained: VideoFeedbackRecord[],
  droppedTotal: number, complete: boolean, timedOut: boolean, stop: MainStop, lanesComplete: boolean,
  mainWarnings: string[], login: boolean | null): VideoFeedbackSnapshot {
  // 读全统一按无关键词、不反查作者的完整口径（与弹幕读全一致，忽略筛选参数）。
  const base = snapshotBase({ ...request, keyword: undefined, includeAuthor: undefined }, video);
  const warnings: string[] = [...mainWarnings];
  // 「读取失败」只指拿到了服务器应答的楼；请求发不出去（断网）的楼由后面的网络说明承担。
  for (const failure of [...state.failedUnits].sort((a, b) => a.unit - b.unit)) {
    if (failure.noResponse) continue;
    warnings.push(`${threadTag(state, failure.unit)}未读完：${failure.message}${failure.retried ? '（续读补读后仍失败）' : ''}`);
  }
  const noResponseLeft = state.failedUnits.filter((failure) => failure.noResponse && !failure.retried);
  if (!state.interrupted && noResponseLeft.length) {
    warnings.push(`${listThreadsWithTag(state, noResponseLeft.map((failure) => failure.unit))}这次没读到（可能是网络问题），继续读取时会先补读`);
  }
  if (state.blockedUnits.length) {
    warnings.push(`${listThreadsWithTag(state, state.blockedUnits)}因B站暂时限制读取未读完，进度已保存，稍后可从断点继续`);
  }
  if (state.interrupted) {
    warnings.push('本批没有成功读到任何新评论（可能是网络中断），断点未前进，稍后可从断点继续');
  }
  if (droppedTotal > 0) {
    warnings.push(`原文留存已达上限，最早的 ${droppedTotal} 条原文已丢弃；累计读取数与各批笔记仍完整保留，回复仍保留所属主评论原文。`);
  }
  if (timedOut) warnings.push('本次读取达到单批时间上限，已保存进度，可继续读取。');
  if (state.seenLimitReached) {
    warnings.push(`主评论读取已达 ${MAX_SEEN_COMMENTS} 条上限，未能读完剩余评论，其后的楼中楼也未读`);
  }
  // 未登录：事实说明追加在 coverage 末尾（界面「参考资料」显示 coverage 全文，只写事实）；
  // 转述指令不进快照（warnings 会显示给用户），由模型侧入口按快照 guest 标记追加，
  // 读全回执与最终证据由编排层显式写入事实与指令。
  return {
    ...base,
    key: `comments-full:${video.aid}`,
    requestedCount: FULL_RETENTION_LIMITS.records,
    readCount: state.readCount,
    scannedCount: state.readCount,
    matchedCount: state.readCount,
    sampled: false,
    truncated: !complete || droppedTotal > 0 || state.failedUnits.length > 0 || !!state.seenLimitReached || !!state.laneAbandoned?.length,
    complete,
    coverage: coverageOf(cursors, state, base.totals, complete, droppedTotal, timedOut, stop, lanesComplete, login) +
      (login === false ? GUEST_COMMENTS_FACT : ''),
    records: retained,
    latestBatchIds: addedRecords.map((record) => record.id),
    repeated: repeatedTexts(retained),
    warnings,
    full: state,
    comments: cursors,
    ...(login === false ? { guest: true as const } : {}),
  };
}

async function readCommentsFullBatch(request: VideoFeedbackRequest, video: VideoIdentity,
  previous: VideoFeedbackSnapshot | undefined, budget: FetchBudget, timings: FullReadTimings,
  login: boolean | null): Promise<CommentsFullReadResult> {
  const state: FeedbackFullProgress = previous?.full
    ? { ...structuredClone(previous.full) }
    : freshCommentsFullState();
  // 游标与每楼翻页状态放在 comments（与普通读取同结构）：读全完成后模型仍能用普通方式
  // 按 rootId 读楼中楼（addThread 直接续用 threads 的翻页状态）、用 cursor 读原文。
  const cursors: NonNullable<VideoFeedbackSnapshot['comments']> = previous?.comments
    ? structuredClone(previous.comments)
    : { order: 'mixed', hot: freshLane(), time: freshLane(), seenIds: [], threads: {} };
  cursors.order = 'mixed';
  cursors.threads ??= {};
  // 累积原文在内存中全量保留（不裁剪）；留存上限只作用于快照。「读过没有」不依赖原文：
  // readIds 持久化已读回复 ID，被裁掉的记录再次遇到不会重复计数。
  const records = new Map<string, VideoFeedbackRecord>((previous?.records ?? []).map((record) => [record.id, record]));
  const readIds = new Set(state.readReplyIds ?? []);
  const seen = new Set(cursors.seenIds);
  // 楼候选与已读回复一样不依赖留存原文：主评论被消费时登记（ID、点赞、回复数、作者、原话开头），
  // 主评论读完时按点赞从高到低定成楼清单。被裁掉的早期主评论，其楼中楼仍会被读到。
  const candidates = new Map<string, NonNullable<FeedbackFullProgress['threadCandidates']>[number]>(
    (state.threadCandidates ?? []).map((candidate) => [candidate.id, candidate]),
  );
  const previews = { ...(state.threadPreviews ?? {}) };
  const addedRecords: VideoFeedbackRecord[] = [];
  const previewReplies = new Map<string, VideoFeedbackRecord>();
  const mainWarnings: string[] = [];
  let timedOut = false;
  const batchStartedAt = timings.now();

  // ---------- 阶段一：主评论（热门/近期交替，失败语义与普通读取一致：单通道停下、断点保留） ----------
  const lanes: LaneName[] = ['hot', 'time'];
  const blocked = new Set<LaneName>();
  let requests = 0;
  let turn = 0;
  let stop: MainStop = 'lanes-end';
  while (true) {
    if (state.seenLimitReached) { stop = 'seen-limit'; break; }
    if (requests >= timings.maxUnitRequests) { stop = 'request-limit'; break; }
    if (timings.now() - batchStartedAt >= timings.batchTimeBudgetMs) { stop = 'time-limit'; break; }
    if (seen.size >= MAX_SEEN_COMMENTS) { state.seenLimitReached = true; stop = 'seen-limit'; break; }
    const available = lanes.filter((name) => !blocked.has(name) && (!cursors[name].done || cursors[name].buffer.length > 0));
    if (!available.length) { stop = 'lanes-end'; break; }
    const name = available[turn++ % available.length];
    const lane = cursors[name];
    if (!lane.buffer.length) {
      // 限流：等约 2 秒重试一次，仍被拒立即停批、之后不再发任何请求；断网：整批按中断停批。
      let throttleRetried = false;
      let halted: MainStop | null = null;
      while (true) {
        try {
          requests++;
          await timings.wait(timings.requestGapMs);
          await refillLane(lane, name, video.aid, budget, previewReplies);
          // 成功翻页：失败计数失效（连续性以「同一页」为准），页号基准 +1。
          state.laneReadPages = { ...state.laneReadPages, [name]: (state.laneReadPages?.[name] ?? 0) + 1 };
          if (state.laneFailures?.[name]?.offset === lane.offset) {
            const failures = { ...state.laneFailures };
            delete failures[name];
            state.laneFailures = failures;
          }
          break;
        } catch (error) {
          if (budget.signal.aborted) {
            // 外层单批定时器：与楼中楼阶段一致，返回已取得的进度（主评论与通道游标不丢）。
            if (error instanceof CommentsFullTimeoutError) { timedOut = true; break; }
            throw error;
          }
          if (isRateLimitedError(error) && !throttleRetried) {
            throttleRetried = true;
            await timings.wait(timings.throttleRetryWaitMs);
            continue;
          }
          if (isRateLimitedError(error)) halted = 'throttled';
          else if (isNetworkUnreachableError(error)) halted = 'network';
          else {
            // 拿到了服务器应答的其他失败：与普通读取一致，该通道本次停下、断点保留、续读再试。
            // 同一页连续 3 次都拿到应答仍失败：放弃该通道，按「已到可读范围末尾、其后读取失败」
            // 收尾（页号、游标与次数随快照保存，续读据此判断；放弃通道不再发请求）。
            blocked.add(name);
            const laneName = name === 'hot' ? '热门' : '近期';
            const previousFailure = state.laneFailures?.[name];
            const continues = !!previousFailure && previousFailure.offset === lane.offset;
            const failure = {
              page: continues ? previousFailure!.page : (state.laneReadPages?.[name] ?? 0) + 1,
              offset: lane.offset,
              count: continues ? previousFailure!.count + 1 : 1,
            };
            state.laneFailures = { ...state.laneFailures, [name]: failure };
            if (failure.count >= LANE_MAX_CONSECUTIVE_FAILURES) {
              lane.done = true;
              if (!state.laneAbandoned?.includes(name)) state.laneAbandoned = [...(state.laneAbandoned ?? []), name];
              mainWarnings.push(`${laneName}评论从第 ${failure.page} 页起读取失败，其后未读的主评论与它们下面的楼中楼未能读取`);
            } else {
              mainWarnings.push(`${laneName}评论读取未完成：${messageOf(error)}。续读位置已保留。`);
            }
          }
          break;
        }
      }
      if (halted) { stop = halted; break; }
      continue;
    }
    const record = lane.buffer.shift();
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    records.set(record.id, record);
    addedRecords.push(record);
    // 候选登记与原文留存无关：有回复且尚未读完的楼（附带预览是否够数在清单确定时按累计预览数过滤）。
    if ((record.replyCount ?? 0) > 0 && !cursors.threads![record.id]?.done && !candidates.has(record.id)) {
      candidates.set(record.id, {
        id: record.id,
        likes: record.likes ?? 0,
        replyCount: record.replyCount ?? 0,
        text: record.text.slice(0, 500),
        ...(record.author ? { author: record.author } : {}),
      });
    }
  }
  const lanesComplete = cursors.hot.done && cursors.hot.buffer.length === 0 &&
    cursors.time.done && cursors.time.buffer.length === 0;
  // 附带回复：主评论全部入列后收下（root 必在累积记录里）；「读过没有」以持久化的已读 ID 集合为准，
  // 每楼的附带预览数按新收到的唯一回复逐条累加（跨批累计，不依赖留存原文）。
  for (const reply of previewReplies.values()) {
    if (!reply.rootId || !records.has(reply.rootId) || records.has(reply.id) || readIds.has(reply.id)) continue;
    readIds.add(reply.id);
    previews[reply.rootId] = (previews[reply.rootId] ?? 0) + 1;
    records.set(reply.id, reply);
    addedRecords.push(reply);
  }
  state.threadPreviews = previews;
  state.threadCandidates = [...candidates.values()];

  // ---------- 楼清单：主评论两通道都到头后按点赞从高到低确定并落盘，续读沿用同一清单 ----------
  if (lanesComplete && !state.threadIds) {
    const need = [...candidates.values()]
      .filter((candidate) => !cursors.threads![candidate.id]?.done &&
        candidate.replyCount > (previews[candidate.id] ?? 0))
      .sort((a, b) => b.likes - a.likes);
    state.threadIds = need.map((candidate) => candidate.id);
    // 固化各楼主评论原话与作者（数量=楼数）：原文留存裁剪后仍可填回复的 rootText、指认具体评论。
    state.threadSources = {};
    for (const candidate of need) {
      state.threadSources[candidate.id] = {
        text: candidate.text,
        ...(candidate.author ? { author: candidate.author } : {}),
      };
    }
    state.totalUnits = state.threadIds.length;
    state.nextUnit = 1;
  }

  // ---------- 阶段二：楼中楼（一栋楼=一个单元，复用公共骨架；楼内翻页消耗同一份单批预算） ----------
  const fetchThread = async (unit: number, spend: UnitRequestSpend): Promise<void> => {
    const rootId = state.threadIds![unit - 1]!;
    const thread = cursors.threads![rootId];
    if (thread?.done) return; // 该楼已在别处读到可读末尾（幂等）
    // 主评论原文优先取累积记录；原文留存裁剪后回落到楼清单确定时固化的原话。
    const root = records.get(rootId);
    const source = state.threadSources?.[rootId];
    const rootText = root?.text ?? source?.text;
    let page = thread?.nextPage ?? 1;
    let readCount = thread?.readCount ?? 0;
    let firstPage = true;
    while (true) {
      if (!firstPage) {
        await timings.wait(timings.requestGapMs);
        const outOfTime = timings.now() - batchStartedAt >= timings.batchTimeBudgetMs;
        if (!spend()) throw new UnitBudgetPausedError(outOfTime ? 'time-limit' : 'request-limit');
      }
      firstPage = false;
      const url = `${REPLY_API}?type=1&oid=${video.aid}&root=${encodeURIComponent(rootId)}&pn=${page}&ps=${THREAD_PAGE_SIZE}`;
      const data = await jsonGet<{ replies?: ApiComment[]; page?: { count?: number } }>(url, budget);
      const rows = data.replies ?? [];
      for (const row of rows) {
        const record = commentRecord(row);
        if (!record || records.has(record.id) || readIds.has(record.id)) continue;
        readIds.add(record.id);
        const stored: VideoFeedbackRecord = { ...record, rootId, ...(rootText ? { rootText } : {}) };
        records.set(record.id, stored);
        addedRecords.push(stored);
      }
      readCount += rows.length;
      const total = data.page?.count;
      const pageDone = typeof total === 'number' ? page * THREAD_PAGE_SIZE >= total : rows.length < THREAD_PAGE_SIZE;
      // 成功页先落状态再判定是否到头：被限流/断网时断点停在下一页，续读从失败页接着翻。
      cursors.threads![rootId] = { nextPage: page + 1, done: pageDone, readCount };
      if (pageDone) return;
      page++;
    }
  };
  let batch: FullUnitBatch | null = null;
  if (lanesComplete && state.threadIds) {
    const remainingRequests = timings.maxUnitRequests - requests;
    const remainingMs = Math.max(0, timings.batchTimeBudgetMs - (timings.now() - batchStartedAt));
    if (remainingRequests > 0 && remainingMs > 0) {
      const threadTimings: FullReadTimings = { ...timings, maxUnitRequests: remainingRequests, batchTimeBudgetMs: remainingMs };
      const retryUnits = state.failedUnits.filter((failure) => !failure.retried).map((failure) => failure.unit).sort((a, b) => a - b);
      const prevNextUnit = state.nextUnit;
      try {
        batch = await runFullUnits({ retryUnits, startUnit: state.nextUnit, totalUnits: state.totalUnits }, fetchThread, threadTimings, budget.signal);
      } catch (error) {
        // 单批时间上限（外层定时器）：到此为止的原文与进度照常入快照，不丢进度。
        if (error instanceof CommentsFullTimeoutError) timedOut = true;
        else throw error;
      }
      if (batch) applyBatch(state, batch, prevNextUnit);
    }
  }
  if (!batch) {
    // 楼阶段本批未运行：刷新主评论阶段的中止标记，并清掉上批的楼区间（避免误述「本次读到」）。
    state.throttled = stop === 'throttled';
    state.interrupted = stop === 'network' && addedRecords.length === 0;
    delete state.lastBatch;
  }

  // ---------- 批次统计、完成判定与留存 ----------
  if (addedRecords.length) {
    state.batches += 1;
    state.readCount += addedRecords.length;
  }
  // 完成 = 主评论两通道到头 且 楼清单已确定且全部单元尝试完毕且没有待补读的失败楼；
  // 主评论达到去重上限时同样按「已到可读范围末尾」收尾（缺口如实说明），续读不再空转。
  const complete = state.seenLimitReached ||
    (lanesComplete && !!state.threadIds && state.nextUnit > state.totalUnits &&
      !state.failedUnits.some((failure) => !failure.retried));
  // 按读取顺序固化楼层关系后保留末尾放得下的原文（丢弃最早的），统计与笔记不受影响：
  // 固化发生在裁剪之前，回复的 rootText/parentText 不会因主评论原文被裁而丢失。
  const ordered = attachRelations([...records.values()]);
  const { records: retained } = capRetainedRecords(ordered, FULL_RETENTION_LIMITS);
  const droppedTotal = Math.max(0, state.readCount - retained.length);
  cursors.seenIds = [...seen];
  state.readReplyIds = [...readIds];
  return {
    snapshot: buildSnapshot(request, video, cursors, state, addedRecords, retained, droppedTotal, complete, timedOut, stop, lanesComplete, mainWarnings, login),
    addedRecords,
    login,
  };
}

/**
 * 读全当前视频全部评论（request.full=true 且 kind=comments）。与 readBiliFeedbackFull 平行的入口：
 * 视频信息只请求一次；开始任何读取之前先取得签名密钥（前置条件，取不到整体失败、不改任何进度）。
 * 外层定时器 30 秒；即使单批超时也返回已取得的进度快照（不丢进度），其余错误照常抛出。
 * previous 传入同视频的评论读全快照即从断点续读（先补读失败楼、再从断点继续）；省略则从头开始。
 */
export async function readCommentsFull(request: VideoFeedbackRequest, previous: VideoFeedbackSnapshot | undefined,
  signal?: AbortSignal, options?: CommentsFullReadOptions): Promise<CommentsFullReadResult> {
  // 新读取开始：上次读取遗留的 nav 失败结果不再复用，本次读取重新确认（登录态/签名只请求一次）。
  beginBiliFeedbackRead();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new DOMException('读取已停止', 'AbortError'));
  const timer = setTimeout(() => controller.abort(new CommentsFullTimeoutError()), options?.timerMs ?? FULL_TIMER_MS);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  try {
    const budget: FetchBudget = { signal: controller.signal, requests: 0 };
    const video = await resolveVideo(request, budget);
    // 登录态在发出任何主评论/楼中楼请求之前确认（未登录提示用）：已登录时与签名密钥共用同一次
    // nav 响应、零额外请求；取不到按「未知」处理（null），不影响读取、只是不加未登录提示。
    const login = await ensureBiliLoginState();
    // 前置条件：主评论与楼中楼请求之前先取得签名密钥；取不到让本次调用整体失败，
    // 不记录任何单元失败、不推进断点（签名失败不该被当成「单元本身有问题」）。
    await ensureWbiKey();
    return await readCommentsFullBatch(request, video, previous, budget, resolveFullReadTimings(options?.timings), login);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
