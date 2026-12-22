import type { ToolResult } from '../shared/chat-activity';
import { resolveChatBudget } from './chat-budget';
import { readBiliFeedbackFull } from './bili-feedback-full';
import { readCommentsFull } from './bili-comments-full';
import { SEGMENT_OUTPUT_TOKENS, reduceNotesToFit, runSummarize, summarizeMessages } from './chat-long-read';
import { getSession, setSessionVideoFeedback, withSessionLock } from './sessions';
import { getSessionFeedback } from '../shared/storage';
import { readVideoFeedbackSource } from './chat-sources';
import { fitsLlmRequest } from './llm';
import { GUEST_COMMENTS_FACT, GUEST_COMMENTS_INSTRUCTION, formatFeedbackRecord, timeLabel, type FeedbackFullProgress, type VideoFeedbackRecord, type VideoFeedbackRequest, type VideoFeedbackSnapshot } from '../shared/video-feedback';
import type { Settings } from '../shared/types';
import { presentSourceResult, type ChatStartSession } from '../background/chat';

// 读全模式的工具编排层（chat.ts 只做薄分发）：弹幕与评论各一个步骤函数。
// runDanmakuFullRead：读取层在 bili-feedback-full.ts，逐批分块摘要与最终归并在此。
// runCommentsFullRead：读取层在 bili-comments-full.ts（先读完主评论两通道、再按点赞逐楼读
// 楼中楼），编排层复用同一套「先存进度→分块摘要→补存→回执/最终证据」流程，标签与文案按
// 评论口径（主评论第 a–b 条、楼中楼第 c–d 个楼）。

export interface FullFeedbackReadDeps {
  sessionId: string;
  bili: { bvid?: string; aid?: number; page?: number };
  url: string;
  title: string;
  settings: Settings;
  fitsResult: (text: string) => boolean;
  signal?: AbortSignal;
  /** 本轮用户提问，作为逐批摘要的问题。 */
  question: string;
  /** append=true 从断点续读；false 从头开始（替换同视频同分P的读全快照）。 */
  append: boolean;
  /** 路 D：true=整体读取（用户没有显式说「读全」，产品自动走读全）——一批读不到末尾时
   *  本轮到此为止并提示用户回复「继续」接着读；false=显式 full=true——保持「同轮立刻
   *  续读直到读完」。原文直给规则对两者都适用。 */
  auto: boolean;
  /** 路 D：整体读取可携带的展示选项（includeAuthor 评论署名、includeStyle 弹幕样式），
   *  原样传给读全读取层；显式 full=true 忽略其他参数，入口不传。 */
  includeAuthor?: boolean;
  includeStyle?: boolean;
}

function feedbackActivity(snapshot: VideoFeedbackSnapshot, count: number): ToolResult {
  return { detail: `本批新增 ${count} 条`, partial: !eligibleForPlainFullText(true, snapshot) || snapshot.guest };
}

export interface FullFeedbackReadResult {
  activityResult?: ToolResult;
  receipt: string;
  continue: true;
  session?: ChatStartSession;
}

const SEGMENT_SPAN = 360;

/** 自动续读说明（只进给模型的回执，不写进快照任何字段）：同视频的读全快照未读完时，
 *  产品不论模型本轮有没有带 append 一律从断点接着读；下一轮请求里模型看不到上一轮的
 *  工具回执，需要这句事实说明没有发生重读。模型自己带 append=true 时不追加（回执逐字不变）。 */
const AUTO_RESUME_NOTICE = '该视频有未读完的读全进度，本次已从断点接着读，没有从头重读。';

/** 路 D 2.1：一批原文放不下时的最终证据说明头附加句（弹幕与评论共用）。 */
const PLAIN_TEXT_NOTE = '原文较长，以下为按顺序整理的全部笔记，不是原文；原文可在参考资料中查看。';

/**
 * 路 D 2.1 原文直给的前提（弹幕与评论共用，导出供单测逐条钉住）：
 * fromStart=从头开始的那一次调用（既非 append 续读、也非自动续读——续读批前面的原文已不在
 * 本轮上下文，直给会让「已读全」与实际提供的内容不符）；complete 且全部单元读成功（有失败
 * 分段／楼时缺口会让「已读全」不成立）；读到的原文全部留存、没有被留存上限丢弃；评论的主
 * 评论去重上限（seenLimitReached）与放弃通道（laneAbandoned）同样留下缺口，不满足直给。
 */
export function eligibleForPlainFullText(fromStart: boolean, snapshot: VideoFeedbackSnapshot): boolean {
  const state = snapshot.full;
  if (!state) return false;
  if (!fromStart || !snapshot.complete || state.failedUnits.length) return false;
  if (state.readCount > snapshot.records.length) return false;
  if (state.seenLimitReached || state.laneAbandoned?.length) return false;
  return true;
}

/** 路 D 2.2：auto（整体读取）未读完时的收尾提示。进度回执的最后提示分三种：正常停批
 *  （「请立刻再次调用…」）、被限流（「请不要立刻重试…」）、断网（「请向用户说明…」）。
 *  auto 时正常停批的提示句整体替换为「基于本批笔记作答＋末尾如实说明进度＋用户回复继续」；
 *  限流与断网提示沿用现有写法，前面加一句本批说明。fromStart 时说「第一批」，自动续读批
 *  说「一批」。显式 full=true（auto=false）逐字沿用现有提示。 */
function autoStopHint(existingHint: string, auto: boolean, fromStart: boolean): string {
  if (!auto) return existingHint;
  const batchLine = fromStart ? '本次是整体读取的第一批，尚未读完。' : '本次是整体读取的一批，尚未读完。';
  if (existingHint.startsWith('请立刻再次调用')) {
    return `${batchLine}请先基于本批笔记回应用户的问题，并在回答末尾用一句话如实说明进度：已读 a／共 b（及已读条数），回复「继续」可以接着读。不要在本轮自行继续读取，也不要把本批结论说成覆盖全部。`;
  }
  return `${batchLine}${existingHint}`;
}

function segmentOf(position: number | undefined): number {
  return Math.max(1, Math.floor((position ?? 0) / SEGMENT_SPAN) + 1);
}

interface SummaryEntry {
  record: VideoFeedbackRecord;
  count: number;
}

interface SummaryChunkPlan {
  from: number;
  to: number;
  segFrom: number;
  segTo: number;
  /** 该块放不进任何一次模型请求：不调用摘要，如实记为未能生成。 */
  overflow: boolean;
}

/** 批内摘要原文行：相同原文合并计数（保留重复次数与首次出现的时间点）。 */
function summaryLines(records: VideoFeedbackRecord[]): SummaryEntry[] {
  const sorted = [...records].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const counts = new Map<string, SummaryEntry>();
  for (const record of sorted) {
    const entry = counts.get(record.text);
    if (entry) entry.count += 1;
    else counts.set(record.text, { record, count: 1 });
  }
  return [...counts.values()];
}

function summaryText(entries: SummaryEntry[], snapshot: VideoFeedbackSnapshot, from: number, to: number): string {
  return entries.slice(from, to).map(({ record, count }) => {
    const row = formatFeedbackRecord(record, snapshot, false);
    return count > 1 ? `${row}（本批相同原文共 ${count} 条）` : row;
  }).join('\n');
}

/**
 * A1：一批原文按预算分块，每块一次摘要请求，直到本批全部记录都被处理过；
 * 放不下任何一块的剩余部分明确记为「未能生成」，绝不静默丢弃。
 */
function planSummaryChunks(entries: SummaryEntry[], snapshot: VideoFeedbackSnapshot,
  fits: (text: string) => boolean): SummaryChunkPlan[] {
  const plan: SummaryChunkPlan[] = [];
  const segRange = (from: number, to: number) => ({
    segFrom: segmentOf(entries[from]!.record.position),
    segTo: segmentOf(entries[to - 1]!.record.position),
  });
  if (entries.length && fits(summaryText(entries, snapshot, 0, entries.length))) {
    return [{ from: 0, to: entries.length, ...segRange(0, entries.length), overflow: false }];
  }
  let offset = 0;
  while (offset < entries.length) {
    let low = offset;
    let high = entries.length + 1;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (fits(summaryText(entries, snapshot, offset, middle))) low = middle;
      else high = middle;
    }
    if (low === offset) {
      plan.push({ from: offset, to: entries.length, ...segRange(offset, entries.length), overflow: true });
      break;
    }
    plan.push({ from: offset, to: low, ...segRange(offset, low), overflow: false });
    offset = low;
  }
  return plan;
}

function totalsText(snapshot: VideoFeedbackSnapshot): string {
  return snapshot.totals?.danmaku !== undefined ? `（站点统计该视频共 ${snapshot.totals.danmaku} 条弹幕）` : '';
}

function batchRangeLabel(state: FeedbackFullProgress, duration: number): string {
  const batch = state.lastBatch;
  if (!batch || batch.to < batch.from) return '';
  const from = (batch.from - 1) * SEGMENT_SPAN;
  const to = Math.min(batch.to * SEGMENT_SPAN, duration);
  return `第 ${batch.from}${batch.to > batch.from ? `–${batch.to}` : ''} 段（${timeLabel(from)}–${timeLabel(to)}）`;
}

function unitSpanLabel(from: number, to: number, duration: number): string {
  const fromSec = (from - 1) * SEGMENT_SPAN;
  const toSec = Math.min(to * SEGMENT_SPAN, duration);
  return `第 ${from}${to > from ? `–${to}` : ''} 段（${timeLabel(fromSec)}–${timeLabel(toSec)}）`;
}

function listOfUnits(units: number[]): string {
  const sorted = [...units].sort((a, b) => a - b);
  const runs: string[] = [];
  let runStart = sorted[0]!;
  let runEnd = sorted[0]!;
  for (const unit of sorted.slice(1)) {
    if (unit === runEnd + 1) runEnd = unit;
    else {
      runs.push(`第 ${runStart}${runEnd > runStart ? `–${runEnd}` : ''} 段`);
      runStart = unit;
      runEnd = unit;
    }
  }
  runs.push(`第 ${runStart}${runEnd > runStart ? `–${runEnd}` : ''} 段`);
  return runs.join('、');
}

function failureSentence(state: FeedbackFullProgress, hardFailed: Array<{ unit: number; message: string; retried: boolean; noResponse: boolean }>): string {
  const failedUnits = hardFailed ?? state.failedUnits;
  if (!failedUnits.length) return '';
  const all = failedUnits.map((item) => item.unit);
  const retried = failedUnits.filter((item) => item.retried).map((item) => item.unit);
  return `失败分段：${listOfUnits(all)}${retried.length ? `（${listOfUnits(retried)}已重试仍失败）` : ''}。`;
}

/** 进度回执分节：给人看的进度说明在前，参数提示单独放最后（收尾轮可能原样展示给用户）。 */
function progressSections(snapshot: VideoFeedbackSnapshot, state: FeedbackFullProgress):
  { heading: string; body: string[]; hint: string } {
  const duration = snapshot.range?.to ?? 0;
  // 「读取失败」只指拿到了服务器应答、补读仍失败的分段；请求发不出去（断网）的分段
  // 如实说成「这次没读到（可能是网络问题），继续读取时会先补读」，整批中断时不列清单。
  const hardFailed = state.failedUnits.filter((item) => !item.noResponse);
  const networkUnread = state.failedUnits.filter((item) => item.noResponse);
  const failedAll = hardFailed.map((item) => item.unit);
  const allMissed = state.failedUnits.map((item) => item.unit);
  const readUnits = new Set([...state.doneUnits, ...allMissed, ...state.blockedUnits]);
  const unread: number[] = [];
  for (let unit = 1; unit <= state.totalUnits; unit++) {
    if (!readUnits.has(unit)) unread.push(unit);
  }
  const heading = state.throttled
    ? '【弹幕全量读取｜被B站限流暂停】'
    : state.interrupted
      ? '【弹幕全量读取｜本批未读入内容】'
      : '【弹幕全量读取｜进行中】';
  const span = `本分P共 ${state.totalUnits} 个 6 分钟分段${snapshot.range ? `（${timeLabel(0)}–${timeLabel(duration)}）` : ''}`;
  const counts = `累计已读完 ${state.doneUnits.length}/${state.totalUnits} 段、共 ${state.readCount} 条弹幕${totalsText(snapshot)}`;
  const statusLine = state.throttled
    ? `B站暂时限制了读取，已立即停止本批，之后没有再发出请求。已读到${batchRangeLabel(state, duration) || '起点'}被拒绝；${counts}。`
    : state.interrupted
      ? `本批一个分段都没读成功（可能是网络中断），断点未前进，进度已保存。${span}，${counts}。`
      : `${span}。本次读到${batchRangeLabel(state, duration) || '起点'}；${counts}。`;
  const body = [statusLine];
  if (failedAll.length) body.push(failureSentence(state, hardFailed));
  if (!state.interrupted && networkUnread.length) {
    body.push(`${listOfUnits(networkUnread.map((item) => item.unit))}这次没读到（可能是网络问题），继续读取时会先补读。`);
  }
  if (state.blockedUnits.length) body.push(`被限流未读分段：${listOfUnits(state.blockedUnits)}。`);
  if (!state.interrupted && unread.length) {
    body.push(`尚未读取${unitSpanLabel(unread[0]!, unread[unread.length - 1]!, duration)}；进度已保存。`);
  }
  // 路 D：整体读取（state.auto）的限流／断网提示不给「full=true、append=true」的续读参数——
  // 模型照该参数调用会走显式读全分支、在一轮里连续续读完，绕开「每次读一批」的设计；
  // 改为「相同参数再调、每次读一批」。显式 full=true 的提示逐字不变。
  const autoResume = state.auto === true;
  const networkHint = autoResume
    ? '请向用户说明读取遇到网络问题；用户要求继续时用与本次相同的参数再次调用，每次读一批，从断点接着读。'
    : '请向用户说明读取遇到网络问题；稍后用户要求继续时，再调用 read_video_feedback（kind=danmaku、full=true、append=true）从断点接着读。';
  const throttleTail = autoResume
    ? '（续读：用户要求继续时用与本次相同的参数再次调用，每次读一批）'
    : '（续读参数：kind=danmaku、full=true、append=true）';
  const hint = state.throttled
    ? `请不要立刻重试，短时间内可能仍被限制；等用户稍后要求继续时再从断点读取，此刻请基于已读取的内容回应用户并如实说明暂停位置。${throttleTail}`
    : state.interrupted || networkUnread.length
      ? networkHint
      : '请立刻再次调用 read_video_feedback（kind=danmaku、full=true、append=true）继续读取下一段区间；全部读完后再向用户作答，不要把部分结果当作完整结论。';
  return { heading, body, hint };
}

/** 按批次归并笔记条目；缺失或失败的块如实标注，绝不让一条原文「没进过笔记且没人知道」。 */
function annotateNotes(state: FeedbackFullProgress): Array<{ label: string; text: string }> {
  const items: Array<{ label: string; text: string }> = [];
  for (let batch = 1; batch <= state.batches; batch++) {
    const entries = state.notes.filter((note) => note.batch === batch);
    if (!entries.length) {
      items.push({ label: `第 ${batch} 批`, text: `[第 ${batch} 批]（本批笔记未能生成）` });
      continue;
    }
    for (const entry of entries) {
      const label = `第 ${batch} 批｜${entry.label}`;
      items.push({
        label,
        text: entry.text === null
          ? `[${label}]（该块笔记未能生成${entry.error ? `：${entry.error}` : ''}）`
          : `[${label}] ${entry.text}`,
      });
    }
  }
  return items;
}

/** 读完全部后的最终证据：归并各批笔记；归并失败或放不下时按顺序回落，并说明未能带入的批次。
 *  plainNote：路 D 原文直给判定放不下时在说明头附加「不是原文」说明（其余场景省略）。 */
async function finalEvidence(deps: FullFeedbackReadDeps, snapshot: VideoFeedbackSnapshot,
  state: FeedbackFullProgress, budget: ReturnType<typeof resolveChatBudget>, fits: (text: string, merge: boolean) => boolean,
  plainNote?: string): Promise<string> {
  const duration = snapshot.range?.to ?? 0;
  const failedAll = state.failedUnits.map((item) => item.unit);
  const completeAll = !failedAll.length && state.doneUnits.length === state.totalUnits;
  const headRange = completeAll
    ? `已按顺序读完本分P全部 ${state.totalUnits} 个 6 分钟分段（${timeLabel(0)}–${timeLabel(duration)}）`
    : `已尝试本分P全部 ${state.totalUnits} 个 6 分钟分段（${timeLabel(0)}–${timeLabel(duration)}），读完 ${state.doneUnits.length} 段`;
  const failureText = failedAll.length
    ? `另有 ${listOfUnits(failedAll)} 读取失败且已重试仍失败，这些分段没有读到的原文存在缺口；请基于已读内容作答并如实说明缺口，不要继续要求读取。`
    : '';
  const heading = `【弹幕全量读取｜${snapshot.title.slice(0, 120)}｜${snapshot.bvid} P${snapshot.page}】${headRange}，` +
    `累计读取 ${state.readCount} 条弹幕${totalsText(snapshot)}。${failureText}` +
    `读全指读完弹幕接口当前返回的全部时间段，不保证等于站点统计的总数。以下为全部批次笔记归并的证据；` +
    `${state.readCount > snapshot.records.length ? `最早的 ${state.readCount - snapshot.records.length} 条原文已丢弃，这些内容只见于各批笔记，无法核对原话。` : '核对原话可读取已保存的原文。'}` +
    `${plainNote ?? ''}`;
  const result = (body: string) => `${heading}\n${body}`;
  const annotated = annotateNotes(state);
  try {
    const reduced = await reduceNotesToFit(
      annotated.map((item) => item.text),
      (joined) => result(joined),
      deps.fitsResult,
      (chunk) => fits(chunk, true),
      (chunk) => runSummarize(deps.settings, summarizeMessages('feedback', deps.question, chunk, true), budget, deps.signal),
    );
    return result(reduced.join('\n\n'));
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    // 回落：按顺序带入放得下的笔记，并说明有哪几批没能带入。
    const kept: string[] = [];
    const droppedLabels: string[] = [];
    for (const item of annotated) {
      const candidate = [...kept, item.text].join('\n\n');
      if (deps.fitsResult(result(candidate))) kept.push(item.text);
      else droppedLabels.push(item.label);
    }
    const body = kept.length
      ? `${kept.join('\n\n')}${droppedLabels.length ? `\n\n（以下批次的笔记因剩余预算未能带入：${droppedLabels.join('、')}）` : ''}`
      : '当前剩余预算不足以带入任何批次笔记，请结合覆盖说明直接回答。';
    return result(body);
  }
}

/** 弹幕读全步骤：定位断点 → 读取一批 → 分块摘要 → 保存进度 → 回执（进度＋本批笔记，或最终证据）。 */
export async function runDanmakuFullRead(deps: FullFeedbackReadDeps): Promise<FullFeedbackReadResult> {
  const page = Math.max(1, Math.floor(deps.bili.page ?? 1));
  // 与普通读取相同的锁键：读全与抽样/范围读取在同一会话内顺序执行。
  return await withSessionLock(`${deps.sessionId}:feedback:danmaku`, async () => {
    deps.signal?.throwIfAborted();
    const latest = await getSession(deps.sessionId);
    if (!latest) return { receipt: '读取失败：对话已被删除', continue: true as const };
    // 弹幕快照在独立键 ps.fb.<id>（路C）；锁内读取与写入和普通读取同一把锁
    const storedFeedback = await getSessionFeedback(deps.sessionId);
    const previousFull = [...storedFeedback].reverse().find((item) =>
      item.kind === 'danmaku' && !!item.full && item.page === page &&
      (deps.bili.bvid ? item.bvid === deps.bili.bvid : item.aid === deps.bili.aid));
    if (!deps.auto && deps.append && !previousFull) {
      return {
        receipt: '没有可继续的弹幕读全进度（找不到同视频、同分P的读全记录），请重新读取：不带续读参数重新发起读取全部弹幕。',
        continue: true as const,
      };
    }
    // 是否从已有读全断点续读。路 D R5：整体读取（auto）由产品按已存进度决定——同视频同分P
    // 存在未读完的读全快照就从断点续读（模型带不带 append 都一样，仍每次一批）；没有快照或
    // 快照已读完则从头开始、忽略 append（因此不再出现「没有可继续的读全进度」回执）。
    // 显式 full=true 语义不变：带 append 从断点续读；不带 append 且快照未读完时由产品自动
    // 续读——下一轮请求里模型看不到上一轮的工具回执（「继续」能否成立不能依赖模型主动带
    // append=true），不带 append 的调用若按从头开始处理会重新扫全部分段并覆盖原进度。
    const resumeFromProgress = deps.auto
      ? !!previousFull && previousFull.complete === false
      : !!previousFull && (deps.append || previousFull.complete === false);
    // 模型没带 append、由产品判定接着读时，回执最前加「已从断点接着读」说明；模型自己带了
    // append 时不加（回执逐字保持）。
    const autoResumed = resumeFromProgress && !deps.append;
    const request: VideoFeedbackRequest = {
      ref: deps.bili, url: deps.url, title: deps.title, kind: 'danmaku', full: true, append: deps.append,
      ...(deps.includeAuthor ? { includeAuthor: true } : {}),
      ...(deps.includeStyle ? { includeStyle: true } : {}),
    };
    const { snapshot, addedRecords } = await readBiliFeedbackFull(request, resumeFromProgress ? previousFull : undefined, deps.signal);
    deps.signal?.throwIfAborted();
    const state = snapshot.full!;
    // 路 D：每次读全调用（从头或续读）都把「本次是不是整体读取」写进进度——资料目录与
    // 续读提示据此分流（整体读取 → 相同参数再调、每次读一批；显式 full → full=true 续读）。
    state.auto = deps.auto;
    // S1：读全状态记住首次读全时的问题；后续批次（含新一轮对话里的「继续」）沿用，
    // 避免续读批次的摘要以「继续」为题。
    const fallbackQuestion = deps.question.trim() || '总结当前视频的全部弹幕';
    const question = state.question?.trim() || fallbackQuestion;
    if (!state.question) state.question = fallbackQuestion;
    const budget = resolveChatBudget(deps.settings, SEGMENT_OUTPUT_TOKENS);
    const options = { budget };
    const fits = (chunk: string, merge: boolean) =>
      fitsLlmRequest(deps.settings, summarizeMessages('feedback', question, chunk, merge), undefined, options);

    // 先保存进度（用户中途停止也不丢），再分块摘要，摘要完成后补存一次。
    const savedOnce = await setSessionVideoFeedback(deps.sessionId, snapshot);
    // 路 D 2.1 原文直给：只适用于从头开始的那一次调用（未从已有断点续读），这一批读完、
    // 全部单元都读成功且原文没有被留存上限丢弃（条件见 eligibleForPlainFullText）时，先按
    // 普通读取的同一格式排版全部原文；放得下就原文直给（零摘要请求），放不下才走分块摘要
    // 收尾，并在最终证据说明头注明不是原文。
    const fromStart = !resumeFromProgress;
    let plainNote: string | undefined;
    if (eligibleForPlainFullText(fromStart, snapshot)) {
      const label = `【已读全｜${snapshot.title.slice(0, 120)}｜${snapshot.bvid} P${snapshot.page}】本分P共 ${state.readCount} 条弹幕，已全部读取，以下为全部原文。`;
      const coverage = [snapshot.coverage, ...snapshot.warnings].join('\n');
      const result = readVideoFeedbackSource(snapshot, {}, (text) =>
        deps.fitsResult(`${label}\n${coverage}\n${snapshot.key}\n${text}` + '范围和游标'.repeat(25)));
      if (!result.nextCursor && !result.reason) {
        if (!savedOnce) return { receipt: '读取已结束，但对话已被删除', continue: true as const };
        return { activityResult: feedbackActivity(snapshot, addedRecords.length), receipt: presentSourceResult(label, coverage, result), continue: true, session: savedOnce };
      }
      plainNote = PLAIN_TEXT_NOTE;
    }
    // M1：摘要基于本批完整新增记录（原文留存裁剪之前），被裁掉的原文也必须进过笔记。
    const batchRecords = addedRecords;
    let noteSaved = false;
    if (batchRecords.length) {
      // A1：按预算分块，每块一次摘要，直到本批全部记录处理过；失败的块如实记录。
      const entries = summaryLines(batchRecords);
      const chunks = planSummaryChunks(entries, snapshot, (chunk) => fits(chunk, false));
      const rangeLabel = batchRangeLabel(state, snapshot.range?.to ?? 0) || '分段范围未记录';
      for (const [index, chunk] of chunks.entries()) {
        const chunkSuffix = chunks.length > 1 ? `（第 ${index + 1}/${chunks.length} 块）` : '';
        const label = `${rangeLabel}｜${chunk.segFrom === chunk.segTo ? `分段 ${chunk.segFrom}` : `分段 ${chunk.segFrom}–${chunk.segTo}`}${chunkSuffix}`;
        if (chunk.overflow) {
          state.notes = [...state.notes, { batch: state.batches, label, text: null, error: '该块原文超出模型输入预算，未能生成笔记' }];
          continue;
        }
        let text: string | null = null;
        let error: string | undefined;
        try {
          text = await runSummarize(deps.settings, summarizeMessages('feedback', question, summaryText(entries, snapshot, chunk.from, chunk.to), false), budget, deps.signal);
        } catch (e) {
          if (deps.signal?.aborted) throw e;
          error = e instanceof Error ? e.message : String(e);
        }
        // 摘要失败不中断：记一条「未能生成」，继续后面的块与批次，最终证据如实标注。
        state.notes = [...state.notes, { batch: state.batches, label, text, ...(error ? { error } : {}) }];
      }
      noteSaved = true;
    }
    const updated = noteSaved ? await setSessionVideoFeedback(deps.sessionId, snapshot) : savedOnce;
    if (!updated) return { receipt: '读取已结束，但对话已被删除', continue: true as const };
    if (!snapshot.complete) {
      // A3/C6：进度说明在前，预算内尽量带上本批笔记，参数提示固定放最后。
      // 自动续读（模型没有带 append、由产品判定接着读）时在最前面加一句事实说明。
      const sections = progressSections(snapshot, state);
      // 路 D：先算出最终提示句（auto 时替换/加前缀后更长），预算判定与回执都用它，
      // 避免边界情况下回执超出预算。
      const hint = autoStopHint(sections.hint, deps.auto, fromStart);
      const batchNotes = state.notes.filter((note) => note.batch === state.batches && note.text !== null)
        .map((note) => `[第 ${note.batch} 批｜${note.label}] ${note.text}`);
      let parts: string[] = [...(autoResumed ? [AUTO_RESUME_NOTICE] : []), sections.heading, ...sections.body];
      for (const note of batchNotes) {
        const candidate = [...parts, note, hint].join('\n\n');
        if (!deps.fitsResult(candidate)) break;
        parts = [...parts, note];
      }
      return { activityResult: feedbackActivity(snapshot, addedRecords.length), receipt: [...parts, hint].join('\n\n'), continue: true, session: updated };
    }
    const evidence = await finalEvidence(deps, snapshot, state, budget, fits, plainNote);
    return { activityResult: feedbackActivity(snapshot, addedRecords.length), receipt: autoResumed ? `${AUTO_RESUME_NOTICE}\n\n${evidence}` : evidence, continue: true, session: updated };
  });
}

// ---------- 评论读全（kind=comments 且 full=true，含楼中楼） ----------

/** 评论批内摘要条目：主评论逐条独立；回复按「同楼内相同原文」合并计数，跨楼不合并。 */
interface CommentSummaryEntry extends SummaryEntry {
  /** 主评论在本批新增中的序号（1-based）。 */
  mainIndex?: number;
  /** 回复所属楼的单元序号（1-based，按点赞从高到低的楼清单）。 */
  threadUnit?: number;
}

function commentSummaryLines(records: VideoFeedbackRecord[], threadIds: string[] | undefined): CommentSummaryEntry[] {
  const unitOf = new Map<string, number>((threadIds ?? []).map((id, index) => [id, index + 1]));
  const counts = new Map<string, CommentSummaryEntry>();
  let mainIndex = 0;
  for (const record of records) {
    let mainNo: number | undefined;
    let unit: number | undefined;
    if (record.rootId) unit = unitOf.get(record.rootId);
    else mainNo = ++mainIndex;
    const key = record.rootId ? `thread:${record.rootId}:${record.text}` : `main:${record.id}`;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else {
      counts.set(key, {
        record, count: 1,
        ...(mainNo !== undefined ? { mainIndex: mainNo } : {}),
        ...(unit !== undefined ? { threadUnit: unit } : {}),
      });
    }
  }
  return [...counts.values()];
}

function commentSummaryText(entries: CommentSummaryEntry[], snapshot: VideoFeedbackSnapshot, from: number, to: number): string {
  return entries.slice(from, to).map(({ record, count }) => {
    const row = formatFeedbackRecord(record, snapshot, false);
    return count > 1 ? `${row}（该楼内相同原文共 ${count} 条）` : row;
  }).join('\n');
}

/** 块范围标签按评论口径：主评论第 a–b 条、楼中楼第 c–d 个楼。 */
function commentChunkLabel(entries: CommentSummaryEntry[], from: number, to: number): string {
  const chunk = entries.slice(from, to);
  const mains = chunk.map((entry) => entry.mainIndex).filter((value): value is number => value !== undefined);
  const units = chunk.map((entry) => entry.threadUnit).filter((value): value is number => value !== undefined);
  const parts: string[] = [];
  if (mains.length) {
    const lo = Math.min(...mains);
    const hi = Math.max(...mains);
    parts.push(`主评论第 ${lo}${hi > lo ? `–${hi}` : ''} 条`);
  }
  if (units.length) {
    const lo = Math.min(...units);
    const hi = Math.max(...units);
    parts.push(`楼中楼第 ${lo}${hi > lo ? `–${hi}` : ''} 个楼`);
  }
  return parts.join('、') || '本批新增评论';
}

function listOfThreads(units: number[]): string {
  const sorted = [...units].sort((a, b) => a - b);
  const runs: string[] = [];
  let runStart = sorted[0]!;
  let runEnd = sorted[0]!;
  for (const unit of sorted.slice(1)) {
    if (unit === runEnd + 1) runEnd = unit;
    else {
      runs.push(`第 ${runStart}${runEnd > runStart ? `–${runEnd}` : ''} 个楼`);
      runStart = unit;
      runEnd = unit;
    }
  }
  runs.push(`第 ${runStart}${runEnd > runStart ? `–${runEnd}` : ''} 个楼`);
  return runs.join('、');
}

function threadFailureSentence(hardFailed: Array<{ unit: number; message: string; retried: boolean; noResponse: boolean }>): string {
  if (!hardFailed.length) return '';
  const all = hardFailed.map((item) => item.unit);
  const retried = hardFailed.filter((item) => item.retried).map((item) => item.unit);
  return `失败楼中楼：${listOfThreads(all)}${retried.length ? `（${listOfThreads(retried)}已重试仍失败）` : ''}。`;
}

/** 评论读全进度回执分节：主评论/楼中楼累计进度与人读说明在前，参数提示固定放最后。
 *  未登录时在说明末尾带上事实与转述指令（读全回执不自动携带快照 warnings，需在此显式写入；
 *  登录态未知与已登录时逐字不变）。 */
function commentProgressSections(snapshot: VideoFeedbackSnapshot, state: FeedbackFullProgress, login: boolean | null):
  { heading: string; body: string[]; hint: string } {
  const cursors = snapshot.comments;
  const mainCount = cursors?.seenIds.length ?? 0;
  const replyCount = Math.max(0, state.readCount - mainCount);
  const lanesDone = !!cursors && cursors.hot.done && cursors.hot.buffer.length === 0 &&
    cursors.time.done && cursors.time.buffer.length === 0;
  const totals = snapshot.totals?.comments !== undefined ? `站点统计该视频共 ${snapshot.totals.comments} 条评论（含楼中楼）` : '';
  const abandoned = state.laneAbandoned ?? [];
  const abandonedText = abandoned.map((name) =>
    `${name === 'hot' ? '热门' : '近期'}评论从第 ${state.laneFailures?.[name]?.page ?? '?'} 页起读取失败`).join('、');
  const mainLine = abandoned.length
    ? `主评论已累计读取 ${mainCount} 条，${abandonedText}（其后未读），${abandoned.length === 2 ? '' : '另一路'}${lanesDone ? '已读到可读末尾' : '尚未到头'}。`
    : `主评论已累计读取 ${mainCount} 条，热门与近期两路${lanesDone ? '均已读到可读末尾' : '尚未到头'}。`;
  const threadsLine = state.threadIds
    ? `楼中楼共 ${state.totalUnits} 个楼需要读取，已读完 ${state.doneUnits.length} 个，累计读取 ${replyCount} 条回复${totals ? `，${totals}` : ''}。`
    : `楼中楼将在主评论读完之后按点赞从高到低读取${totals ? `，${totals}` : ''}。`;
  const heading = state.throttled
    ? '【评论全量读取｜被B站限流暂停】'
    : state.interrupted
      ? '【评论全量读取｜本批未读入内容】'
      : '【评论全量读取｜进行中】';
  const batch = state.lastBatch;
  const batchLine = batch && batch.to >= batch.from
    ? `本次读到第 ${batch.from}${batch.to > batch.from ? `–${batch.to}` : ''} 个楼${batch.throttled ? '，被限流中断' : ''}。`
    : '';
  const statusLine = state.throttled
    ? `B站暂时限制了读取，已立即停止本批，之后没有再发出请求。${mainLine}${threadsLine}`
    : state.interrupted
      ? `本批没有成功读到任何新评论（可能是网络中断），断点未前进，进度已保存。${mainLine}${threadsLine}`
      : `${mainLine}${threadsLine}${batchLine}`;
  // 「读取失败」只指拿到了服务器应答、补读仍失败的楼；请求发不出去（断网）的楼
  // 如实说成「这次没读到（可能是网络问题），继续读取时会先补读」，整批中断时不列清单。
  const hardFailed = state.failedUnits.filter((item) => !item.noResponse);
  const networkUnread = state.failedUnits.filter((item) => item.noResponse);
  const failedAll = hardFailed.map((item) => item.unit);
  const allMissed = state.failedUnits.map((item) => item.unit);
  const body = [statusLine];
  if (failedAll.length) body.push(threadFailureSentence(hardFailed));
  if (!state.interrupted && networkUnread.length) {
    body.push(`${listOfThreads(networkUnread.map((item) => item.unit))}这次没读到（可能是网络问题），继续读取时会先补读。`);
  }
  if (state.blockedUnits.length) body.push(`被限流未读楼中楼：${listOfThreads(state.blockedUnits)}。`);
  const readUnits = new Set([...state.doneUnits, ...allMissed, ...state.blockedUnits]);
  const unread: number[] = [];
  for (let unit = 1; unit <= state.totalUnits; unit++) {
    if (!readUnits.has(unit)) unread.push(unit);
  }
  if (!state.interrupted && unread.length) {
    body.push(`尚未读取第 ${unread[0]}${unread.length > 1 ? `–${unread[unread.length - 1]}` : ''} 个楼；进度已保存。`);
  }
  if (login === false) body.push(`${GUEST_COMMENTS_FACT}${GUEST_COMMENTS_INSTRUCTION}`);
  // 路 D：与弹幕口径一致——整体读取（state.auto）的限流／断网提示改为「相同参数再调、
  // 每次读一批」；显式 full=true 的提示逐字不变。
  const autoResume = state.auto === true;
  const networkHint = autoResume
    ? '请向用户说明读取遇到网络问题；用户要求继续时用与本次相同的参数再次调用，每次读一批，从断点接着读。'
    : '请向用户说明读取遇到网络问题；稍后用户要求继续时，再调用 read_video_feedback（kind=comments、full=true、append=true）从断点接着读。';
  const throttleTail = autoResume
    ? '（续读：用户要求继续时用与本次相同的参数再次调用，每次读一批）'
    : '（续读参数：kind=comments、full=true、append=true）';
  const hint = state.throttled
    ? `请不要立刻重试，短时间内可能仍被限制；等用户稍后要求继续时再从断点读取，此刻请基于已读取的内容回应用户并如实说明暂停位置。${throttleTail}`
    : state.interrupted || networkUnread.length
      ? networkHint
      : '请立刻再次调用 read_video_feedback（kind=comments、full=true、append=true）继续读取；全部读完后再向用户作答，不要把部分结果当作完整结论。';
  return { heading, body, hint };
}

/** 评论读完全部后的最终证据：归并各批笔记；放不下时按顺序回落并说明未能带入的批次。
 *  未登录时抬头如实说明只读到未登录状态下可读的全部评论、不得暗示已读全整个视频
 *  （登录态未知与已登录时逐字不变）。plainNote：路 D 原文直给判定放不下时的说明头附加句。 */
async function commentFinalEvidence(deps: FullFeedbackReadDeps, snapshot: VideoFeedbackSnapshot,
  state: FeedbackFullProgress, question: string, budget: ReturnType<typeof resolveChatBudget>,
  fits: (text: string, merge: boolean) => boolean, login: boolean | null, plainNote?: string): Promise<string> {
  const cursors = snapshot.comments;
  const mainCount = cursors?.seenIds.length ?? 0;
  const replyCount = Math.max(0, state.readCount - mainCount);
  const failedAll = state.failedUnits.map((item) => item.unit);
  const threadsDoneAll = !failedAll.length && !!state.threadIds && state.doneUnits.length === state.totalUnits;
  const threadsHead = !state.threadIds
    ? '，楼中楼尚未开始读取'
    : threadsDoneAll
      ? `与全部 ${state.totalUnits} 个楼中楼（累计 ${replyCount} 条回复）`
      : `，已尝试全部 ${state.totalUnits} 个楼中楼（读完 ${state.doneUnits.length} 个、累计 ${replyCount} 条回复）`;
  const failureText = failedAll.length
    ? `另有 ${listOfThreads(failedAll)} 读取失败且已重试仍失败，这些楼没有读到的回复存在缺口；请基于已读内容作答并如实说明缺口，不要继续要求读取。`
    : '';
  const totals = snapshot.totals?.comments !== undefined ? `（站点统计该视频共 ${snapshot.totals.comments} 条评论，含楼中楼）` : '';
  const abandoned = state.laneAbandoned ?? [];
  const abandonedHead = abandoned.map((name) =>
    `${name === 'hot' ? '热门' : '近期'}评论从第 ${state.laneFailures?.[name]?.page ?? '?'} 页起读取失败、其后未读`).join('、');
  const mainHead = state.seenLimitReached
    ? `主评论达到读取上限、未能读完（已读取 ${mainCount} 条），其后的楼中楼也未读`
    : abandoned.length
      ? `主评论未读完：${abandonedHead}${abandoned.length === 1 ? '，另一路已读到可读末尾' : ''}（累计读取 ${mainCount} 条）` +
        `；已读到的主评论下面的楼中楼已读完（累计 ${replyCount} 条回复）`
      : login === false
        ? `已读完未登录状态下可读的主评论热门与近期两路（共 ${mainCount} 条）${threadsHead}`
        : `已读完主评论热门与近期两路（共 ${mainCount} 条）${threadsHead}`;
  const seenLimitText = state.seenLimitReached
    ? '主评论读取达到本地去重上限（5000 条），其后未读的主评论与楼中楼存在缺口；请基于已读内容作答并如实说明缺口，不要继续要求读取。'
    : '';
  const abandonedText = abandoned.length
    ? '放弃通道之后未读的主评论与它们下面的楼中楼存在缺口；请基于已读内容作答并如实说明缺口，不要继续要求读取。'
    : '';
  // 未登录：抬头写明只读到未登录状态下可读的全部评论（「已读完」只对未登录可读范围成立），
  // 带上事实与转述指令，不得暗示已读全整个视频；登录态未知与已登录时保持原措辞。
  const guestReadAll = login === false && !abandoned.length && !state.seenLimitReached && threadsDoneAll;
  const headCore = guestReadAll
    ? `B站当前未登录，只读到未登录状态下可读的全部评论（累计 ${state.readCount} 条：主评论 ${mainCount} 条、楼中楼回复 ${replyCount} 条）${totals}，无法获取全部评论；登录 B 站后可读取全部。${GUEST_COMMENTS_INSTRUCTION}`
    : login === false
      ? `${GUEST_COMMENTS_FACT}${GUEST_COMMENTS_INSTRUCTION}${mainHead}，合计读取 ${state.readCount} 条评论记录${totals}。`
      : `${mainHead}，合计读取 ${state.readCount} 条评论记录${totals}。`;
  const heading = `【评论全量读取｜${snapshot.title.slice(0, 120)}｜${snapshot.bvid} P${snapshot.page}】${headCore}` +
    `${failureText}${seenLimitText}${abandonedText}` +
    `读全指读完评论接口当前可读范围内的主评论与楼中楼回复，评论接口可读范围不保证等于站点统计的总数。以下为全部批次笔记归并的证据；` +
    `${state.readCount > snapshot.records.length ? `最早的 ${state.readCount - snapshot.records.length} 条原文已丢弃，这些内容只见于各批笔记，无法核对原话。` : '核对原话可读取已保存的原文。'}` +
    `${plainNote ?? ''}`;
  const result = (body: string) => `${heading}\n${body}`;
  const annotated = annotateNotes(state);
  try {
    const reduced = await reduceNotesToFit(
      annotated.map((item) => item.text),
      (joined) => result(joined),
      deps.fitsResult,
      (chunk) => fits(chunk, true),
      (chunk) => runSummarize(deps.settings, summarizeMessages('feedback', question, chunk, true), budget, deps.signal),
    );
    return result(reduced.join('\n\n'));
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    const kept: string[] = [];
    const droppedLabels: string[] = [];
    for (const item of annotated) {
      const candidate = [...kept, item.text].join('\n\n');
      if (deps.fitsResult(result(candidate))) kept.push(item.text);
      else droppedLabels.push(item.label);
    }
    const body = kept.length
      ? `${kept.join('\n\n')}${droppedLabels.length ? `\n\n（以下批次的笔记因剩余预算未能带入：${droppedLabels.join('、')}）` : ''}`
      : '当前剩余预算不足以带入任何批次笔记，请结合覆盖说明直接回答。';
    return result(body);
  }
}

/** 评论读全步骤：定位断点 → 读取一批（主评论两通道→楼中楼）→ 分块摘要 → 保存进度 → 回执或最终证据。 */
export async function runCommentsFullRead(deps: FullFeedbackReadDeps): Promise<FullFeedbackReadResult> {
  // 与普通评论读取相同的锁键：读全与抽样/范围读取在同一会话内顺序执行。
  return await withSessionLock(`${deps.sessionId}:feedback:comments`, async () => {
    deps.signal?.throwIfAborted();
    const latest = await getSession(deps.sessionId);
    if (!latest) return { receipt: '读取失败：对话已被删除', continue: true as const };
    // 评论读全与分P无关（主评论/楼中楼接口都按 aid 读取），按视频定位续读快照；
    // 快照列表在独立键 ps.fb.<id>（路C），锁内读取。
    const storedFeedback = await getSessionFeedback(deps.sessionId);
    const previousFull = [...storedFeedback].reverse().find((item) =>
      item.kind === 'comments' && !!item.full &&
      (deps.bili.bvid ? item.bvid === deps.bili.bvid : item.aid === deps.bili.aid));
    if (!deps.auto && deps.append && !previousFull) {
      return {
        receipt: '没有可继续的评论读全进度（找不到同视频的评论读全记录），请重新读取：不带续读参数重新发起读取全部评论。',
        continue: true as const,
      };
    }
    // 与弹幕读全一致（R5）：整体读取（auto）由产品按已存进度决定续读与否；显式 full=true
    // 语义不变（带 append 续读、不带 append 且快照未读完时产品自动续读）。
    const resumeFromProgress = deps.auto
      ? !!previousFull && previousFull.complete === false
      : !!previousFull && (deps.append || previousFull.complete === false);
    const autoResumed = resumeFromProgress && !deps.append;
    const request: VideoFeedbackRequest = {
      ref: deps.bili, url: deps.url, title: deps.title, kind: 'comments', full: true, append: deps.append,
      ...(deps.includeAuthor ? { includeAuthor: true } : {}),
      ...(deps.includeStyle ? { includeStyle: true } : {}),
    };
    const { snapshot, addedRecords, login } = await readCommentsFull(request, resumeFromProgress ? previousFull : undefined, deps.signal);
    deps.signal?.throwIfAborted();
    const state = snapshot.full!;
    // 路 D：与弹幕读全一致，每次调用（从头或续读）都按本次入口重写 auto 标记。
    state.auto = deps.auto;
    // 与弹幕读全一致：读全状态记住首次读全时的问题，后续批次（含新一轮对话里的「继续」）沿用。
    const fallbackQuestion = deps.question.trim() || '总结当前视频的全部评论与楼中楼回复';
    const question = state.question?.trim() || fallbackQuestion;
    if (!state.question) state.question = fallbackQuestion;
    const budget = resolveChatBudget(deps.settings, SEGMENT_OUTPUT_TOKENS);
    const options = { budget };
    const fits = (chunk: string, merge: boolean) =>
      fitsLlmRequest(deps.settings, summarizeMessages('feedback', question, chunk, merge), undefined, options);

    // 先保存进度（用户中途停止也不丢），再分块摘要，摘要完成后补存一次。
    const savedOnce = await setSessionVideoFeedback(deps.sessionId, snapshot);
    // 路 D 2.1 原文直给（口径与弹幕一致，条件见 eligibleForPlainFullText）：从头开始的那一次
    // 调用读完、全部楼都读成功且原文无留存丢弃（评论另排除主评论去重上限与放弃通道的缺口）
    // 时，先按普通读取的同一格式排版全部原文；放得下就原文直给（零摘要请求，含楼中楼），
    // 放不下才走分块摘要收尾并注明不是原文。
    const fromStart = !resumeFromProgress;
    let plainNote: string | undefined;
    if (eligibleForPlainFullText(fromStart, snapshot)) {
      const cursors = snapshot.comments;
      const mainCount = cursors?.seenIds.length ?? 0;
      const replyCount = Math.max(0, state.readCount - mainCount);
      const totals = snapshot.totals?.comments !== undefined ? `；站点统计该视频共 ${snapshot.totals.comments} 条评论（含楼中楼）` : '';
      const label = `【已读全｜${snapshot.title.slice(0, 120)}｜${snapshot.bvid} P${snapshot.page}】共读取主评论 ${mainCount} 条、楼中楼回复 ${replyCount} 条${totals}。以下为全部原文。`;
      // 转述指令按既有规则由模型侧入口按 guest 标记追加（未登录的「已读全」只对可读范围成立）。
      const coverage = [snapshot.coverage, ...snapshot.warnings, ...(snapshot.guest ? [GUEST_COMMENTS_INSTRUCTION] : [])].join('\n');
      const result = readVideoFeedbackSource(snapshot, {}, (text) =>
        deps.fitsResult(`${label}\n${coverage}\n${snapshot.key}\n${text}` + '范围和游标'.repeat(25)));
      if (!result.nextCursor && !result.reason) {
        if (!savedOnce) return { receipt: '读取已结束，但对话已被删除', continue: true as const };
        // 全部原文已直接提供：按普通读取的同一规则把已提供记录记为「已提供」（评论区清空
        // pendingIds；弹幕无送达状态）。补一次落盘让送达状态与回执一致。
        let session = savedOnce;
        if (snapshot.comments) {
          snapshot.comments = { ...snapshot.comments, pendingIds: [] };
          session = (await setSessionVideoFeedback(deps.sessionId, snapshot)) ?? savedOnce;
          if (!session) return { receipt: '读取已结束，但对话已被删除', continue: true as const };
        }
        return { activityResult: feedbackActivity(snapshot, addedRecords.length), receipt: presentSourceResult(label, coverage, result), continue: true, session };
      }
      plainNote = PLAIN_TEXT_NOTE;
    }
    // 摘要基于本批完整新增记录（主评论＋回复，原文留存裁剪之前），被裁掉的原文也必须进过笔记。
    let noteSaved = false;
    if (addedRecords.length) {
      const entries = commentSummaryLines(addedRecords, state.threadIds);
      const chunks = planSummaryChunks(entries, snapshot, (chunk) => fits(chunk, false));
      for (const [index, chunk] of chunks.entries()) {
        const chunkSuffix = chunks.length > 1 ? `（第 ${index + 1}/${chunks.length} 块）` : '';
        const label = `${commentChunkLabel(entries, chunk.from, chunk.to)}${chunkSuffix}`;
        if (chunk.overflow) {
          state.notes = [...state.notes, { batch: state.batches, label, text: null, error: '该块原文超出模型输入预算，未能生成笔记' }];
          continue;
        }
        let text: string | null = null;
        let error: string | undefined;
        try {
          text = await runSummarize(deps.settings, summarizeMessages('feedback', question, commentSummaryText(entries, snapshot, chunk.from, chunk.to), false), budget, deps.signal);
        } catch (e) {
          if (deps.signal?.aborted) throw e;
          error = e instanceof Error ? e.message : String(e);
        }
        // 摘要失败不中断：记一条「未能生成」，继续后面的块与批次，最终证据如实标注。
        state.notes = [...state.notes, { batch: state.batches, label, text, ...(error ? { error } : {}) }];
      }
      noteSaved = true;
    }
    const updated = noteSaved ? await setSessionVideoFeedback(deps.sessionId, snapshot) : savedOnce;
    if (!updated) return { receipt: '读取已结束，但对话已被删除', continue: true as const };
    if (!snapshot.complete) {
      // 进度说明在前，预算内尽量带上本批笔记，参数提示固定放最后（收尾轮可能原样展示给用户）。
      // 自动续读（模型没有带 append、由产品判定接着读）时在最前面加一句事实说明。
      const sections = commentProgressSections(snapshot, state, login);
      // 路 D：先算出最终提示句（auto 时替换/加前缀后更长），预算判定与回执都用它（同弹幕）。
      const hint = autoStopHint(sections.hint, deps.auto, fromStart);
      const batchNotes = state.notes.filter((note) => note.batch === state.batches && note.text !== null)
        .map((note) => `[第 ${note.batch} 批｜${note.label}] ${note.text}`);
      let parts: string[] = [...(autoResumed ? [AUTO_RESUME_NOTICE] : []), sections.heading, ...sections.body];
      for (const note of batchNotes) {
        const candidate = [...parts, note, hint].join('\n\n');
        if (!deps.fitsResult(candidate)) break;
        parts = [...parts, note];
      }
      return { activityResult: feedbackActivity(snapshot, addedRecords.length), receipt: [...parts, hint].join('\n\n'), continue: true, session: updated };
    }
    const evidence = await commentFinalEvidence(deps, snapshot, state, question, budget, fits, login, plainNote);
    return { activityResult: feedbackActivity(snapshot, addedRecords.length), receipt: autoResumed ? `${AUTO_RESUME_NOTICE}\n\n${evidence}` : evidence, continue: true, session: updated };
  });
}
