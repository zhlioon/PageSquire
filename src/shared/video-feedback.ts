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
