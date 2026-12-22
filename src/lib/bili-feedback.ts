import { beginBiliFeedbackRead, commentAccess, wbiSign } from './wbi';
import { decodeDanmaku } from './bili-feedback-proto';
import { feedbackCache, type FeedbackCache } from './feedback-cache';
import { NetworkUnreachableError, RateLimitedError, capRetainedRecords } from './feedback-full-read';
import { GUEST_COMMENTS_FACT, GUEST_COMMENTS_INSTRUCTION, timeLabel, type CommentLaneCursor, type CommentOrder, type VideoFeedbackRecord, type VideoFeedbackRequest, type VideoFeedbackSnapshot } from '../shared/video-feedback';

const API = 'https://api.bilibili.com';
export const SEGMENT_SECONDS = 360;
const MAX_SEGMENTS = 12;
const MAX_REQUESTS = 26;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// 路 C 去掉「最多 4 份快照」后，单份快照原文留存只剩保险丝职责（防异常膨胀，正常使用碰不到）；
// 与读全共用同一组数值（FULL_RETENTION_LIMITS，见 bili-feedback-full.ts）
const MAX_COMMENT_ROWS = 50_000;
const MAX_COMMENT_CHARS = 10_000_000;
/** 主评论的去重读取上限（读全与普通读取共用）；楼中楼回复不占该名额。 */
export const MAX_SEEN_COMMENTS = 5000;

export interface VideoIdentity {
  aid: number;
  bvid: string;
  cid: number;
  duration: number;
  page: number;
  title: string;
  /** view 接口 stat 中通过校验的站点计数，缺失或非法时整体不写入。 */
  stat?: { reply?: number; danmaku?: number };
}

export interface FetchBudget {
  signal: AbortSignal;
  requests: number;
  cache?: FeedbackCache;
  waitForMiss?: () => Promise<void>;
  commentScope?: string;
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function signedUrl(path: string, params: Record<string, string | number>, budget: FetchBudget): Promise<string> {
  return `${API}${path}?${await abortable(wbiSign(params), budget.signal)}`;
}

/** 从流读取并限制响应体，避免大页面或异常弹幕包无限占用内存。 */
async function fetchBytes(url: string, budget: FetchBudget): Promise<Uint8Array> {
  budget.signal.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(url, { credentials: 'include', signal: budget.signal });
  } catch (error) {
    // fetch 本身失败（断网、DNS 失败等，没有收到任何服务器应答）：打标供读全循环区分
    // 「请求发不出去」与「服务器应答了但出错」；message 沿用原始错误，普通路径文案不变。
    if (budget.signal.aborted) throw error;
    throw new NetworkUnreachableError(error);
  }
  if (!response.ok) {
    if (response.status === 412 || response.status === 429) throw new RateLimitedError();
    throw new Error(`B站读取失败（HTTP ${response.status}），请稍后重试`);
  }
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('B站响应过大，已停止读取');
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('B站响应过大，已停止读取');
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function parseResponse<T>(bytes: Uint8Array): T {
  let data: { code?: number; message?: string; data?: T };
  try {
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('B站返回了无法解析的内容，请在浏览器正常访问 B站后重试');
  }
  if (data.code !== 0 || data.data === undefined || data.data === null) {
    if (data.code === -101) throw new Error('需要先在浏览器登录 B站后读取评论');
    if (data.code === -352 || data.code === -412) throw new RateLimitedError();
    throw new Error(`B站未返回可读数据（${data.code ?? '未知'}）：${data.message ?? '请稍后重试'}`);
  }
  return data.data;
}

/** 命中时同样消耗本批的逻辑页数，避免一次提问读入超过原定上限的内容。 */
async function readPage<T>(url: string, budget: FetchBudget, decode: (bytes: Uint8Array) => T): Promise<T> {
  if (++budget.requests > MAX_REQUESTS) throw new Error('本次读取达到请求上限，可继续读取下一批');
  const load = async () => decode(await fetchBytes(url, budget));
  if (!budget.cache) return load();
  const wait = budget.waitForMiss;
  budget.waitForMiss = undefined;
  const comment = url.includes('/x/v2/reply/');
  if (comment && !budget.commentScope) {
    if (wait) await wait();
    return load();
  }
  return abortable(budget.cache.read(url, budget.signal, load, wait, comment ? budget.commentScope : undefined), budget.signal);
}

export async function danmakuSegment(video: VideoIdentity, segment: number, budget: FetchBudget) {
  const url = await signedUrl('/x/v2/dm/wbi/web/seg.so', { type: 1, oid: video.cid, pid: video.aid, segment_index: segment }, budget);
  return readPage(url, budget, bytes => {
    if (bytes[0] === 123 || bytes[0] === 60) parseResponse(bytes);
    return decodeDanmaku(bytes);
  });
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export async function resolveVideo(request: VideoFeedbackRequest, budget: FetchBudget): Promise<VideoIdentity> {
  const ref = request.ref;
  if (!ref.bvid && !ref.aid) throw new Error('弹幕和评论读取目前支持 B站普通视频页');
  budget.cache = await feedbackCache((ref.bvid || 'av' + ref.aid) + ':' + (ref.page ?? 1));
  budget.signal.throwIfAborted();
  const query = ref.bvid ? `bvid=${encodeURIComponent(ref.bvid)}` : `aid=${ref.aid}`;
  return readPage(`${API}/x/web-interface/view?${query}`, budget, bytes => decodeVideo(bytes, request));
}

function decodeVideo(bytes: Uint8Array, request: VideoFeedbackRequest): VideoIdentity {
  const data = parseResponse<{
    aid?: number; bvid?: string; title?: string; pages?: Array<{ page: number; cid: number; duration: number }>;
    stat?: { reply?: unknown; danmaku?: unknown };
  }>(bytes);
  const page = Math.max(1, Math.floor(request.ref.page ?? 1));
  const part = data.pages?.find((item) => item.page === page);
  if (!data.aid || !data.bvid || !part?.cid || !Number.isFinite(part.duration) || part.duration <= 0) {
    throw new Error('未能确认当前视频的分P与时长，已停止读取，避免混入其他视频的内容');
  }
  const stat = data.stat && typeof data.stat === 'object'
    ? { reply: finiteCount(data.stat.reply), danmaku: finiteCount(data.stat.danmaku) }
    : undefined;
  const validStat = stat && (stat.reply !== undefined || stat.danmaku !== undefined) ? stat : undefined;
  return {
    aid: data.aid, bvid: data.bvid, cid: part.cid, duration: part.duration, page, title: data.title ?? request.title,
    ...(validStat ? { stat: validStat } : {}),
  };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '读取未完成';
}

function evenlySpaced<T>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  return Array.from({ length: limit }, (_, i) => items[Math.floor(i * (items.length - 1) / (limit - 1))]);
}

export function repeatedTexts(records: VideoFeedbackRecord[]): Array<{ text: string; count: number }> {
  const counts = new Map<string, number>();
  for (const record of records) counts.set(record.text, (counts.get(record.text) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).sort((a, b) => b[1] - a[1])
    .slice(0, 8).map(([text, count]) => ({ text: text.slice(0, 200), count }));
}

export function snapshotBase(request: VideoFeedbackRequest, video: VideoIdentity): Pick<VideoFeedbackSnapshot,
  'kind' | 'title' | 'url' | 'bvid' | 'aid' | 'cid' | 'page' | 'fetchedAt' | 'keyword' | 'includeAuthor' | 'includeStyle' | 'totals'> {
  const totals: VideoFeedbackSnapshot['totals'] = video.stat ? {
    ...(video.stat.reply !== undefined ? { comments: video.stat.reply } : {}),
    ...(video.stat.danmaku !== undefined ? { danmaku: video.stat.danmaku } : {}),
  } : undefined;
  return {
    kind: request.kind,
    title: video.title,
    url: request.url,
    bvid: video.bvid,
    aid: video.aid,
    cid: video.cid,
    page: video.page,
    fetchedAt: Date.now(),
    keyword: request.keyword?.trim().slice(0, 100) || undefined,
    includeAuthor: !!request.includeAuthor,
    includeStyle: !!request.includeStyle || request.color !== undefined || request.fontSize !== undefined || request.mode !== undefined,
    ...(totals ? { totals } : {}),
  };
}

async function readDanmaku(request: VideoFeedbackRequest, video: VideoIdentity, budget: FetchBudget): Promise<VideoFeedbackSnapshot> {
  const scope = request.startSec !== undefined || request.endSec !== undefined
    ? 'range'
    : request.scope ?? (Number.isFinite(request.position) ? 'window' : 'all');
  if (scope === 'window' && !Number.isFinite(request.position)) throw new Error('未读到提问时的播放位置，请指定视频时间或读取当前分P');
  const center = Math.max(0, Math.min(video.duration, request.position ?? 0));
  let range = scope === 'window'
    ? { from: Math.max(0, center - 30), to: Math.min(video.duration, center + 30) }
    : { from: 0, to: video.duration };
  if (scope === 'range') {
    const from = request.startSec ?? 0;
    const to = Math.min(request.endSec ?? video.duration, video.duration);
    if (!Number.isFinite(from) || (request.endSec !== undefined && !Number.isFinite(request.endSec)) || from < 0 || from >= to) {
      throw new Error('弹幕时间范围无效，请在当前分 P 的时长内指定范围');
    }
    range = { from, to };
  }
  // 相邻自定义范围共用端点，只有末段包含分 P 结束时间，避免同一条边界弹幕进入两批。
  const excludeEnd = scope === 'range' && range.to < video.duration;
  const first = Math.floor(range.from / SEGMENT_SECONDS) + 1;
  const lastInRange = excludeEnd ? Math.ceil(range.to / SEGMENT_SECONDS) : Math.floor(range.to / SEGMENT_SECONDS) + 1;
  const last = Math.max(first, Math.min(Math.ceil(video.duration / SEGMENT_SECONDS), lastInRange));
  const needed = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const segments = evenlySpaced(needed, MAX_SEGMENTS);
  const found = new Map<string, VideoFeedbackRecord>();
  const warnings: string[] = [];
  const covered: Array<{ from: number; to: number }> = [];
  let succeeded = 0;
  for (const segment of segments) {
    try {
      for (const record of await danmakuSegment(video, segment, budget)) found.set(record.id, record);
      succeeded++;
      covered.push({ from: Math.max(range.from, (segment - 1) * SEGMENT_SECONDS), to: Math.min(range.to, segment * SEGMENT_SECONDS) });
    } catch (error) {
      if (budget.signal.aborted) throw error;
      warnings.push(`第 ${segment} 个弹幕时间分段未读完：${messageOf(error)}`);
    }
  }
  if (!succeeded) throw new Error(warnings[0] ?? '未能读取弹幕');
  const base = snapshotBase(request, video);
  const matching = [...found.values()].filter((record) =>
    (record.position ?? 0) >= range.from && (excludeEnd ? (record.position ?? 0) < range.to : (record.position ?? 0) <= range.to) &&
    (!base.keyword || record.text.includes(base.keyword)) &&
    (request.color === undefined || record.color === request.color) &&
    (request.fontSize === undefined || record.fontSize === request.fontSize) &&
    (request.mode === undefined || record.mode === request.mode),
  ).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const limit = scope === 'window' ? 1000 : 3000;
  const records = evenlySpaced(matching, limit);
  const sampled = segments.length < needed.length || records.length < matching.length;
  const complete = !sampled && succeeded === needed.length;
  const binSize = Math.max(1, (range.to - range.from) / 6);
  const timeBins = Array.from({ length: 6 }, (_, i) => ({
    from: range.from + i * binSize, to: Math.min(range.to, range.from + (i + 1) * binSize), count: 0,
  })).filter((bin) => bin.from < range.to);
  for (const record of matching) {
    const index = Math.min(timeBins.length - 1, Math.floor(((record.position ?? 0) - range.from) / binSize));
    if (timeBins[index]) timeBins[index].count++;
  }
  // 抽样时如实交代读法与上限：整片读取的范围就是本分P，自定义时间段须与本分P分段总数分开表述。
  const totalSegments = Math.ceil(video.duration / SEGMENT_SECONDS);
  const scopeNote = scope === 'range'
    ? `本次请求的时间范围共 ${needed.length} 个 6 分钟分段（本分P共 ${totalSegments} 个）`
    : `本分P共 ${needed.length} 个 6 分钟分段`;
  const samplingNote = needed.length > MAX_SEGMENTS
    ? `分段抽样说明：${scopeNote}，本次均匀扫描了其中 ${segments.length} 个；` +
      `可指定起止时间按时间段读取，每次最多覆盖 ${MAX_SEGMENTS} 个分段（${MAX_SEGMENTS * SEGMENT_SECONDS / 60} 分钟），逐段读取可以覆盖全部时间段。` +
      `单次最多保留 ${limit} 条原文，范围内超出时按时间均匀取样，缩小时间范围可读全；各次读取结果长期保存在会话资料中，可回查此前批次。`
    : '';
  const coverage = `第 ${video.page} 分P ${timeLabel(range.from)}–${timeLabel(range.to)}` +
    `${base.totals?.danmaku !== undefined ? `，该视频共 ${base.totals.danmaku} 条弹幕` : ''}；` +
    `扫描 ${succeeded}/${needed.length} 个时间分段、${found.size} 条弹幕，范围内匹配 ${matching.length} 条，保留 ${records.length} 条原文` +
    `${sampled ? '（按时间均匀取样）' : ''}。已覆盖 ${covered.map((part) => `${timeLabel(part.from)}–${timeLabel(part.to)}`).join('、')}。统计仅针对实际扫描到的当前弹幕池。` +
    samplingNote;
  return {
    ...base, key: `danmaku:${video.cid}:${scope}:${range.from}:${range.to}:${base.keyword ?? ''}:${request.color ?? ''}:${request.fontSize ?? ''}:${request.mode ?? ''}`,
    range, requestedCount: limit, readCount: records.length, scannedCount: found.size, matchedCount: matching.length,
    sampled, truncated: !complete, complete, coverage, records, warnings, repeated: repeatedTexts(matching), timeBins,
  };
}

export interface ApiComment {
  rpid?: number; rpid_str?: string; ctime?: number; like?: number; rcount?: number;
  root?: number; root_str?: string; parent?: number; parent_str?: string;
  member?: { uname?: string };
  content?: { message?: string };
  replies?: ApiComment[];
}

/** 评论接口条目 → 统一记录；导出供评论读全复用同一条目解析（含楼层字段）。 */
export function commentRecord(comment: ApiComment): VideoFeedbackRecord | null {
  const id = comment.rpid_str || (Number.isSafeInteger(comment.rpid) ? String(comment.rpid) : '');
  if (!id || typeof comment.content?.message !== 'string') return null;
  const root = comment.root_str || String(comment.root ?? 0);
  const parent = comment.parent_str || String(comment.parent ?? 0);
  return {
    id, text: comment.content.message, sentAt: comment.ctime, likes: comment.like ?? 0,
    replyCount: comment.rcount ?? 0, author: comment.member?.uname,
    ...(root !== '0' ? { rootId: root } : {}),
    ...(parent !== '0' ? { parentId: parent } : {}),
  };
}

interface CommentPage {
  cursor?: { is_end?: boolean; pagination_reply?: { next_offset?: string } };
  replies?: ApiComment[];
  top_replies?: ApiComment[];
}

/** B 站原始回包还含头像、等级和个人主页信息。缓存只保留读取与分页用到的字段。 */
function compactComment(row: ApiComment, includeReplies: boolean): ApiComment {
  const { rpid, rpid_str, ctime, like, rcount, root, root_str, parent, parent_str } = row;
  return {
    rpid, rpid_str, ctime, like, rcount, root, root_str, parent, parent_str,
    member: { uname: row.member?.uname }, content: { message: row.content?.message },
    replies: includeReplies ? row.replies?.map(reply => compactComment(reply, false)) : undefined,
  };
}

export async function commentThreadPage(url: string, budget: FetchBudget) {
  return readPage(url, budget, bytes => {
    const data = parseResponse<{ replies?: ApiComment[]; page?: { count?: number } }>(bytes);
    if (!Array.isArray(data.replies)) throw new Error('未获取到该评论的回复列表');
    return { replies: data.replies.map(row => compactComment(row, false)), page: { count: data.page?.count } };
  });
}

/** 用当前记录集合固化回复的 rootText／parentText；导出供评论读全在原文留存裁剪前固化楼层关系。 */
export function attachRelations(records: VideoFeedbackRecord[]): VideoFeedbackRecord[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  return records.map((record) => record.rootId ? {
    ...record,
    rootText: byId.get(record.rootId)?.text ?? record.rootText,
    parentText: byId.get(record.parentId ?? record.rootId)?.text ?? record.parentText,
  } : record);
}

/** 新建主评论通道游标；导出供评论读全（kind=comments 且 full=true）复用同一游标结构。 */
export function freshLane(): CommentLaneCursor {
  return { offset: '', done: false, buffer: [] };
}

/** 每个排序独立保存 opaque offset 和剩余主评论，提交成功页后才推进游标。
 *  导出供评论读全复用：游标语义、到头判定与附带回复收集与普通读取完全一致。 */
export async function refillLane(lane: CommentLaneCursor, order: Exclude<CommentOrder, 'mixed'>, aid: number,
  budget: FetchBudget, replies: Map<string, VideoFeedbackRecord>): Promise<void> {
  const url = await signedUrl('/x/v2/reply/wbi/main', {
    type: 1, oid: aid, mode: order === 'hot' ? 3 : 2,
    pagination_str: JSON.stringify({ offset: lane.offset }), plat: 1, web_location: 1315875,
  }, budget);
  const { raw, next, end } = await readPage(url, budget, bytes => {
    const page = parseResponse<CommentPage>(bytes);
    if (!page.cursor || !Array.isArray(page.replies) && !page.cursor.is_end) throw new Error('评论分页数据缺失，可稍后重试');
    const raw = [...(page.top_replies ?? []), ...(page.replies ?? [])].map(row => compactComment(row, true));
    return { raw, next: page.cursor.pagination_reply?.next_offset, end: !!page.cursor.is_end };
  });
  // 部分排序到头时 is_end 仍为 false 且游标不再前进：视为该通道可读末尾，本页记录照常收下，不算失败。
  const stalled = !end && (!next || next === lane.offset);
  const records: VideoFeedbackRecord[] = [];
  for (const comment of raw) {
    const record = commentRecord(comment);
    if (!record) continue;
    records.push(record);
    // 接口附带的少量热回复可直接保留，其余楼中楼由 rootId 按需读取。
    for (const reply of comment.replies ?? []) {
      const item = commentRecord(reply);
      if (item) replies.set(item.id, { ...item, rootId: record.id, rootText: record.text });
    }
  }
  lane.buffer.push(...records);
  lane.done = end || stalled;
  if (next && next !== lane.offset) lane.offset = next;
}

function retainCommentRecords(records: VideoFeedbackRecord[]): { records: VideoFeedbackRecord[]; truncated: boolean } {
  // 复用与种类无关的原文留存上限：按给定顺序保留末尾放得下的记录，较早的丢弃。
  const capped = capRetainedRecords(attachRelations(records), { records: MAX_COMMENT_ROWS, chars: MAX_COMMENT_CHARS });
  return { records: attachRelations(capped.records), truncated: capped.dropped > 0 };
}

async function addThread(request: VideoFeedbackRequest, video: VideoIdentity, previous: VideoFeedbackSnapshot | undefined,
  budget: FetchBudget): Promise<VideoFeedbackSnapshot> {
  const root = previous?.records.find((record) => record.id === request.rootId && !record.rootId);
  if (!previous || previous.aid !== video.aid || previous.kind !== 'comments' || !root) {
    throw new Error('请先读取当前视频的主评论，再按该评论 ID 读取楼中楼');
  }
  const thread = previous.comments?.threads?.[root.id];
  if (request.append && thread?.done) {
    return { ...previous, fetchedAt: Date.now(), coverage: `${previous.coverage} 该楼中楼已到达可读末尾。` };
  }
  const nextPage = request.append ? thread?.nextPage ?? 1 : 1;
  const url = `${API}/x/v2/reply/reply?type=1&oid=${video.aid}&root=${encodeURIComponent(root.id)}&pn=${nextPage}&ps=20`;
  const page = await commentThreadPage(url, budget);
  const records = new Map(previous.records.map((record) => [record.id, record]));
  for (const comment of page.replies) {
    const record = commentRecord(comment);
    if (record) records.set(record.id, { ...record, rootId: root.id, rootText: root.text });
  }
  const retained = retainCommentRecords([...records.values()]);
  const totalRead = (request.append ? thread?.readCount ?? 0 : 0) + page.replies.length;
  const done = typeof page.page?.count === 'number' ? nextPage * 20 >= page.page.count : page.replies.length < 20;
  const comments = previous.comments ? {
    ...previous.comments,
    threads: { ...previous.comments.threads, [root.id]: { nextPage: nextPage + 1, done, readCount: totalRead } },
  } : undefined;
  return {
    ...previous, includeAuthor: request.includeAuthor ?? previous.includeAuthor, fetchedAt: Date.now(),
    records: retained.records, truncated: previous.truncated || retained.truncated,
    coverage: `${previous.coverage} 本次读取主评论 ${root.id} 第 ${nextPage} 页的 ${page.replies.length} 条回复，累计 ${totalRead} 条。${done ? '该楼中楼已到可读末尾。' : '可继续读取该楼中楼。'}`,
    // 升级前旧快照的 warnings 可能残留面向模型的转述指令：继承时剔除，避免它经新快照显示给用户
    // 或与按 guest 标记追加的指令在回执里重复。
    warnings: [...previous.warnings.filter((text) => text !== GUEST_COMMENTS_INSTRUCTION), `楼中楼仅包含已加载的回复（本次最多 20 条），未加载回复对象会保留 ID。`],
    comments,
  };
}

async function readComments(request: VideoFeedbackRequest, video: VideoIdentity, previous: VideoFeedbackSnapshot | undefined,
  budget: FetchBudget): Promise<VideoFeedbackSnapshot> {
  const { login, scope } = await abortable(commentAccess(!!budget.cache), budget.signal);
  budget.commentScope = scope;
  if (request.rootId) return addThread(request, video, previous, budget);
  const order = request.order ?? (request.append ? previous?.comments?.order : undefined) ?? 'mixed';
  const count = Math.max(1, Math.min(200, Math.floor(request.count ?? 100)));
  if (!Number.isFinite(count)) throw new Error('评论读取数量无效');
  const continuing = request.append && previous?.kind === 'comments' && previous.aid === video.aid && previous.comments?.order === order;
  if (request.append && !continuing) throw new Error('没有同一视频、同一排序的续读位置，请先读取评论或指定原排序');
  const cursors = continuing ? structuredClone(previous.comments!) : { order, hot: freshLane(), time: freshLane(), seenIds: [] as string[] };
  if (cursors.seenIds.length >= MAX_SEEN_COMMENTS) throw new Error('当前评论读取记录已达 5000 条，请换用关键词或重新读取');
  const seen = new Set(cursors.seenIds);
  const records = new Map((continuing ? previous.records : []).map((record) => [record.id, record]));
  const replies = new Map<string, VideoFeedbackRecord>();
  const warnings: string[] = [];
  const lanes: Array<'hot' | 'time'> = order === 'mixed' ? ['hot', 'time'] : [order];
  const blocked = new Set<'hot' | 'time'>();
  let added = 0;
  let turn = 0;
  while (added < count && budget.requests < MAX_REQUESTS && seen.size < MAX_SEEN_COMMENTS) {
    budget.signal.throwIfAborted();
    const available = lanes.filter((name) => !blocked.has(name) && (!cursors[name].done || cursors[name].buffer.length > 0));
    if (!available.length) break;
    const name = available[turn++ % available.length];
    const lane = cursors[name];
    if (!lane.buffer.length) {
      try {
        await refillLane(lane, name, video.aid, budget, replies);
      } catch (error) {
        if (budget.signal.aborted) throw error;
        blocked.add(name);
        warnings.push(`${name === 'hot' ? '热门' : '近期'}评论读取未完成：${messageOf(error)}。续读位置已保留。`);
        continue;
      }
    }
    const record = lane.buffer.shift();
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    records.set(record.id, record);
    added++;
  }
  if (!added && !continuing && blocked.size === lanes.length) throw new Error(warnings.join('\n'));
  // 只附加本批确实读到的主评论所携带的热回复。
  for (const record of replies.values()) if (record.rootId && records.has(record.rootId)) records.set(record.id, record);
  cursors.seenIds = [...seen];
  const retained = retainCommentRecords([...records.values()]);
  const complete = lanes.every((name) => cursors[name].done && !cursors[name].buffer.length);
  const base = snapshotBase({ ...request, includeAuthor: request.includeAuthor ?? previous?.includeAuthor }, video);
  const keyword = base.keyword ?? (continuing ? previous.keyword : undefined);
  const matched = retained.records.filter((record) => !record.rootId && (!keyword || record.text.includes(keyword)));
  if (retained.truncated) warnings.push('较早原文已超出本地保存容量，累计读取数保留，参考资料仅展示仍保留的原文。');
  if (added < count && !complete && !warnings.length) warnings.push('本次已达到读取预算，可继续读取下一批。');
  // 未登录：事实说明追加在 coverage 末尾（界面「参考资料」显示 coverage 全文，只写事实）；
  // 转述指令不进快照（warnings 会显示给用户），由模型侧入口按快照 guest 标记追加。
  const coverage = `按${order === 'mixed' ? '热门与近期混合' : order === 'hot' ? '热门' : '近期'}排序，本批新增 ${added} 条主评论，累计去重读取 ${seen.size} 条` +
    `${keyword ? `，本地保留主评论中匹配“${keyword}” ${matched.length} 条` : ''}。` +
    `${base.totals?.comments !== undefined ? `该视频共 ${base.totals.comments} 条评论（含楼中楼）。` : ''}` +
    `${complete ? '已到达本次排序接口的可读末尾。' : '尚未遍历全部评论，可继续读取。'}` +
    `主评论与楼中楼分别计数，统计仅针对实际读取范围。` +
    `${login === false ? GUEST_COMMENTS_FACT : ''}`;
  return {
    ...base, keyword, key: `comments:${video.aid}:${order}`, requestedCount: count,
    readCount: seen.size, scannedCount: seen.size, matchedCount: matched.length,
    sampled: !complete, truncated: !complete || retained.truncated, complete, coverage,
    records: retained.records, warnings, comments: cursors,
    ...(login === false ? { guest: true as const } : {}),
  };
}

/** 仅获取当前视频的观众反馈，调用方负责将结果存入对应会话。 */
export async function readBiliFeedback(request: VideoFeedbackRequest, previous?: VideoFeedbackSnapshot, signal?: AbortSignal): Promise<VideoFeedbackSnapshot> {
  // 新读取开始：上次读取遗留的 nav 失败结果不再复用，本次读取重新确认（登录态/签名只请求一次）。
  beginBiliFeedbackRead();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new DOMException('读取已停止', 'AbortError'));
  const timer = setTimeout(() => controller.abort(new Error('读取超时，请稍后重试')), 30000);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  try {
    const budget: FetchBudget = { signal: controller.signal, requests: 0 };
    const video = await resolveVideo(request, budget);
    return request.kind === 'danmaku'
      ? await readDanmaku(request, video, budget)
      : await readComments(request, video, previous, budget);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
