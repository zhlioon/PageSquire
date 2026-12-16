import type { BiliRef } from './types';

export type VideoFeedbackKind = 'danmaku' | 'comments';
export type CommentOrder = 'mixed' | 'hot' | 'time';

export interface VideoFeedbackRequest {
  ref: BiliRef & { page?: number };
  url: string;
  title: string;
  kind: VideoFeedbackKind;
  scope?: 'window' | 'all';
  /** 发送问题时的播放点，单位秒。window 默认前后各 30 秒。 */
  position?: number;
  /** 弹幕可按当前分 P 的时间范围读取，省略一端时使用该分 P 的起点或终点。 */
  startSec?: number;
  endSec?: number;
  count?: number;
  order?: CommentOrder;
  append?: boolean;
  keyword?: string;
  color?: number;
  fontSize?: number;
  mode?: number;
  includeAuthor?: boolean;
  includeStyle?: boolean;
  /** 已读取主评论的 ID。指定后补读该评论的楼中楼。 */
  rootId?: string;
  /** 仅当用户明确要求读取全部弹幕时为 true：按顺序读全当前分P所有分段，忽略时间范围与筛选参数，可跨多次调用续读。 */
  full?: boolean;
}

export interface VideoFeedbackRecord {
  id: string;
  text: string;
  /** 弹幕所在视频时间，单位秒。 */
  position?: number;
  /** 实际发布时间，Unix 秒。 */
  sentAt?: number;
  color?: number;
  fontSize?: number;
  mode?: number;
  /** 仅评论的公开昵称，弹幕不反查发送者。 */
  author?: string;
  likes?: number;
  replyCount?: number;
  rootId?: string;
  parentId?: string;
  /** 楼中楼的主评论及回复对象原文。未加载的对象保留 ID 并明确说明。 */
  rootText?: string;
  parentText?: string;
}

export interface CommentLaneCursor {
  offset: string;
  done: boolean;
  /** 接口一次返回的主评论可能多于本批需求，余项保留到下次。 */
  buffer: VideoFeedbackRecord[];
}

/** 读全进度（与反馈种类无关的通用骨架）：unit 是读全的最小推进单位——
 *  弹幕为一个 6 分钟分段；后续评论读全为一栋含回复的楼（totalUnits=有回复的楼总数、
 *  doneUnits=已读完的楼、readCount=累计读到的回复条数）。 */
export interface FeedbackFullProgress {
  /** 全部单元数：弹幕=当前分P的 6 分钟分段总数。 */
  totalUnits: number;
  /** 下一个待读单元（1-based）。大于 totalUnits 表示全部单元已尝试完毕。 */
  nextUnit: number;
  /** 已成功读取的单元序号。 */
  doneUnits: number[];
  /** 读取失败的单元及其原因。retried=true 表示续读补读已试过一轮仍失败，不再自动重试；
   *  noResponse=true 表示请求没有收到任何服务器应答（如断网），不算分段本身有问题。 */
  failedUnits: Array<{ unit: number; message: string; retried: boolean; noResponse: boolean }>;
  /** 被限流未读的单元序号（可从断点续读）。 */
  blockedUnits: number[];
  /** 最近一批一个分段都没读成功（典型为断网）：断点未前进，等待恢复后续读。 */
  interrupted?: boolean;
  /** 最近一次读取是否被 B 站限流中断。 */
  throttled: boolean;
  /** 已完成摘要的批次数（每批对应一次工具调用）。 */
  batches: number;
  /** 每批一条笔记；text 为 null 表示该批笔记未能生成。 */
  notes: Array<{ batch: number; label: string; text: string | null; error?: string }>;
  /** 累计读取的记录条数（去重，不随原文丢弃减少）。 */
  readCount: number;
  /** 全片时间分布（6 等分）累计计数，原文丢弃后统计仍保留。 */
  timeBins?: Array<{ from: number; to: number; count: number }>;
  /** 最近一批实际尝试的单元区间与结果。 */
  lastBatch?: { from: number; to: number; throttled: boolean };
  /** 首次发起读全时的用户问题；后续批次（含新一轮对话里的「继续」）的摘要沿用它。 */
  question?: string;
  /** 本次调用是不是整体读取发起（路 D）：true=整体读取（自动走读全）——未读完时资料目录与
   *  提示按「用相同参数再调、每次读一批」指引续读；false/省略=显式 full=true——保持「同轮
   *  立刻续读直到读完」与 full=true、append=true 的续读指引。每次读全调用（从头或续读）都
   *  按本次入口重写。 */
  auto?: boolean;
  /** 仅评论读全：楼清单（单元序号 1..totalUnits → 主评论 ID），主评论两通道读完时按点赞从高到低确定并落盘，续读沿用。 */
  threadIds?: string[];
  /** 仅评论读全：主评论 ID → 已随主评论附带展示的回复条数（判断哪些楼的回复还没读全）。 */
  threadPreviews?: Record<string, number>;
  /**
   * 仅评论读全：有回复、可能需要读楼中楼的主评论候选（主评论被消费时登记，与原文留存无关）。
   * 主评论两通道读完时按点赞从高到低定成楼清单（threadIds）；被裁掉的主评论不影响其下的楼被读到。
   */
  threadCandidates?: Array<{ id: string; likes: number; replyCount: number; author?: string; text: string }>;
  /** 仅评论读全：楼清单确定时固化的各楼主评论原话与作者（数量=楼数）。原文留存裁剪后仍可据此填回复的 rootText，并在文案中指认具体评论。 */
  threadSources?: Record<string, { text: string; author?: string }>;
  /** 仅评论读全：已读过的楼中楼回复 ID 集合。原文留存裁剪不影响「读过没有」的判断，被裁记录再次遇到不会重复计数。 */
  readReplyIds?: string[];
  /** 仅评论读全：主评论读取达到去重上限（5000 条），按「已到可读范围末尾」收尾，其后的楼中楼未读。 */
  seenLimitReached?: boolean;
  /** 仅评论读全：每条主评论通道已成功翻过的页数（失败页号的基准）。 */
  laneReadPages?: { hot?: number; time?: number };
  /**
   * 仅评论读全：通道在同一页连续「拿到服务器应答但失败」的记录（页号、该页游标、连续次数）。
   * 同一页连续 3 次失败即放弃该通道（按「已到可读范围末尾、其后读取失败」收尾）；翻页成功后记录失效。
   */
  laneFailures?: Partial<Record<'hot' | 'time', { page: number; offset: string; count: number }>>;
  /** 仅评论读全：已按「其后读取失败」放弃的主评论通道；放弃后续读不再对它发请求。 */
  laneAbandoned?: Array<'hot' | 'time'>;
}

/** B 站评论未登录时的事实说明（普通读取与评论读全共用）：追加在快照 coverage 末尾。
 *  界面「参考资料」会显示 coverage 全文（formatFeedbackRecords），故只写用户也能读的事实。 */
export const GUEST_COMMENTS_FACT =
  'B站当前未登录，未登录状态下无法获取全部评论（只开放极少量主评论），登录 B 站后可读取全部。';
/** 面向模型的转述指令：绝不写入快照（coverage/warnings 会显示给用户），由模型侧入口
 *  （工具回执、长文分批分析回执）按快照 guest 标记追加；评论读全的回执由编排层显式写入
 *  事实与指令。 */
export const GUEST_COMMENTS_INSTRUCTION = '请向用户明确说明这一点。';

export interface VideoFeedbackSnapshot {
  key: string;
  kind: VideoFeedbackKind;
  title: string;
  url: string;
  bvid: string;
  aid: number;
  cid: number;
  page: number;
  fetchedAt: number;
  range?: { from: number; to: number };
  /** 此次工具调用请求的主评论数量或弹幕存储上限。 */
  requestedCount: number;
  /** 实际读取数量。评论续读时为累计唯一主评论数，不含楼中楼。 */
  readCount: number;
  /** 弹幕筛选前实际扫描的条目数，评论等于 readCount。 */
  scannedCount: number;
  /** 在实际读取范围内匹配筛选条件的条目数。 */
  matchedCount: number;
  sampled: boolean;
  truncated: boolean;
  /** 表示已遍历接口当前可读范围，无法保证历史全部内容。 */
  complete: boolean;
  coverage: string;
  records: VideoFeedbackRecord[];
  /** append=true 续读时本次新增的记录 ID 列表，供小预算分批优先读取新批次。 */
  latestBatchIds?: string[];
  repeated?: Array<{ text: string; count: number }>;
  timeBins?: Array<{ from: number; to: number; count: number }>;
  /** 视频信息接口的站点计数：comments 为评论总数（含楼中楼），danmaku 为弹幕总数。缺失或非法时不写入对应字段。 */
  totals?: { comments?: number; danmaku?: number };
  keyword?: string;
  includeAuthor?: boolean;
  /** 仅按请求展示的弹幕样式字段。 */
  includeStyle?: boolean;
  /** 仅评论快照：本次读取确认 B 站未登录（login === false）时为 true。给模型的内容据此追加
   *  转述指令（GUEST_COMMENTS_INSTRUCTION），指令本身不进快照；升级前旧快照无此字段按
   *  「不带指令」处理（未登录的事实说明仍在 coverage 里）。 */
  guest?: boolean;
  warnings: string[];
  /** 读全模式（request.full=true）的进度与每批笔记；普通抽样/范围读取不写入。 */
  full?: FeedbackFullProgress;
  comments?: {
    order: CommentOrder;
    hot: CommentLaneCursor;
    time: CommentLaneCursor;
    seenIds: string[];
    /** 已取回但尚未提供给模型的记录 ID（原文分步送达被预算截断时留下）。续读经 structuredClone 自然继承，全新读取自然清空；旧快照无此字段按「没有已知的未送完」处理，只提供新增。 */
    pendingIds?: string[];
    /** 本轮 append 续读周期内「上次未送完」的记录 ID（发起续读时随送达清单固化落盘），供续读回执区分「未送完」与「本次新增」。 */
    carriedIds?: string[];
    threads?: Record<string, { nextPage: number; done: boolean; readCount: number }>;
  };
}

function timeLabel(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}

export { timeLabel };

export function formatFeedbackRecord(record: VideoFeedbackRecord, snapshot: VideoFeedbackSnapshot, preview = false): string {
  if (snapshot.kind === 'danmaku') {
    const style = preview || snapshot.includeStyle
      ? `｜颜色 #${(record.color ?? 0xFFFFFF).toString(16).padStart(6, '0')}｜字号 ${record.fontSize ?? '未知'}｜模式 ${record.mode ?? '未知'}`
      : '';
    return `[${timeLabel(record.position ?? 0)}] ${record.text}${style}`;
  }
  const author = (preview || snapshot.includeAuthor) && record.author ? `｜${record.author}` : '';
  const relation = record.rootId
    ? `\n所属主评论 ${record.rootId}：${record.rootText ?? '原文未加载'}\n回复对象 ${record.parentId ?? record.rootId}：${record.parentText ?? '原文未加载'}`
    : '';
  return `[评论 ${record.id}${author}｜${record.likes ?? 0} 赞｜${record.replyCount ?? 0} 回复] ${record.text}${relation}`;
}

/** 参考资料原文预览，保留读取到的字段，范围受本地快照容量限制。 */
export function formatFeedbackRecords(snapshot: VideoFeedbackSnapshot): string {
  const heading = [snapshot.coverage, ...snapshot.warnings].join('\n');
  return `${heading}\n\n${snapshot.records.map((record) => formatFeedbackRecord(record, snapshot, true)).join('\n\n')}`;
}

/** 模型只接收有界统计和原文样本，不把读取条数冒充已逐字提供的评论条数。 */
export function formatFeedbackContext(snapshot: VideoFeedbackSnapshot): string {
  const matching = snapshot.records.filter((record) => !snapshot.keyword || record.text.includes(snapshot.keyword));
  const counts = new Map<string, number>();
  for (const record of matching) counts.set(record.text, (counts.get(record.text) ?? 0) + 1);
  const repeated = snapshot.repeated ?? [...counts].filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1]).slice(0, 8).map(([text, count]) => ({ text, count }));
  const statistics = repeated.length
    ? `\n实际扫描并匹配的记录中重复原文次数：${repeated.map(({ text, count }) => `${JSON.stringify(text.slice(0, 100))} × ${count}`).join('；')}`
    : '';
  const ranked = snapshot.kind === 'comments'
    ? [...matching].sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0))
    : matching;
  const selected: VideoFeedbackRecord[] = [];
  const texts = new Set<string>();
  // 兼顾热度与近期原文，重复弹幕保留统计，避免例证全是同一句。
  const candidates = snapshot.kind === 'comments'
    ? ranked.flatMap((record, i) => [record, matching[matching.length - 1 - i]])
    : ranked;
  for (const record of candidates) {
    if (!record || texts.has(record.text)) continue;
    selected.push(record);
    texts.add(record.text);
    if (selected.length === 20) break;
  }
  const lines = [
    `【${snapshot.kind === 'danmaku' ? '视频弹幕' : '视频评论'}｜${snapshot.title.slice(0, 180)}｜${snapshot.url.slice(0, 1000)}】`,
    snapshot.coverage.slice(0, 2000),
    ...snapshot.warnings.slice(0, 12).map((warning) => warning.slice(0, 250)),
    `以下提供最多 20 条相关原文样本。统计仅限实际读取范围，样本不能代表全部观众观点。${statistics}`,
    ...(snapshot.timeBins ? [`匹配弹幕时间分布：${snapshot.timeBins.map((bin) => `${timeLabel(bin.from)}–${timeLabel(bin.to)} ${bin.count} 条`).join('；')}`] : []),
  ];
  let used = lines.join('\n').length;
  for (const record of selected) {
    const row = formatFeedbackRecord({
      ...record,
      text: record.text.length > 700 ? `${record.text.slice(0, 700)}（该条原文已截短）` : record.text,
      rootText: record.rootText?.slice(0, 500),
      parentText: record.parentText?.slice(0, 500),
    }, snapshot, false);
    if (used + row.length > 10000) {
      lines.push('模型原文预算已用完，其余已读取内容可在参考资料中查看。');
      break;
    }
    lines.push(row);
    used += row.length + 1;
  }
  if (!selected.length) lines.push('当前读取范围内没有匹配的原文，无法据此确认该现象。');
  return lines.join('\n').slice(0, 10000);
}
