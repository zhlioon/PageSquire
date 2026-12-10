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
}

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
  warnings: string[];
  /** 读全模式（request.full=true）的进度与每批笔记；普通抽样/范围读取不写入。 */
  full?: FeedbackFullProgress;
  comments?: {
    order: CommentOrder;
    hot: CommentLaneCursor;
    time: CommentLaneCursor;
    seenIds: string[];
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
