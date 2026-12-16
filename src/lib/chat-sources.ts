import type { SessionSubtitleSource, SubtitleLine } from '../shared/types';
import { formatFeedbackRecord, type VideoFeedbackRecord, type VideoFeedbackSnapshot } from '../shared/video-feedback';
import { searchQueriesFromOutput } from '../shared/search-format';
import { parseBiliUrl } from './bili-url';
import { formatSubtitleLine } from './bilibili';

// ---- 联网搜索原始记录（路C：独立键 ps.srch.<会话id>，消息上落盘恒为空） ----

/** 搜索原始记录保险丝（字符数，JSON 序列化后计）：协议项本身不截断，超过即不保存原始
 *  记录（output 清空、outputDropped=true）。只防异常膨胀的正常保险丝，正常使用碰不到。 */
export const SEARCH_OUTPUT_FUSE_CHARS = 5_000_000;

export { searchQueriesFromOutput };

/** 落盘视图的保险丝（llm 快照与后台合并共用同一判定）：放得下原样返回；超过保险丝时不保存
 *  原始记录（output 清空、outputDropped=true），搜索词仍从被丢弃的 output 里提取出来供每轮
 *  历史清单使用（「搜索词与来源仍可列出」的如实口径）。 */
export function fusedSearchOutput(output: Array<Record<string, unknown>>):
  { output: Array<Record<string, unknown>>; queries?: string[]; outputDropped?: true } {
  if (JSON.stringify(output).length <= SEARCH_OUTPUT_FUSE_CHARS) return { output };
  return { output: [], queries: searchQueriesFromOutput(output), outputDropped: true };
}

export interface SubtitleChapter {
  from: number;
  to?: number;
  title: string;
}

interface SubtitleSourceInput {
  url: string;
  bvid: string;
  cid: number;
  page: number;
  title: string;
  lang: string;
  durationSec: number;
  lines: SubtitleLine[];
  chapters?: SubtitleChapter[];
}

export function createSubtitleSource(input: SubtitleSourceInput): SessionSubtitleSource {
  const ordered = [...input.lines].sort((first, second) => first.from - second.from);
  const cueIndex: NonNullable<SessionSubtitleSource['cueIndex']> = [];
  const rows: string[] = [];
  let offset = 0;
  for (const line of ordered) {
    const row = formatSubtitleLine(line);
    cueIndex.push([offset, line.from, line.to]);
    rows.push(row);
    offset += row.length + 1;
  }
  const text = rows.join('\n');
  const chapters = input.chapters?.length
    ? [...input.chapters].sort((a, b) => a.from - b.from)
    : undefined;
  return {
    url: input.url,
    bvid: input.bvid,
    cid: input.cid,
    page: input.page,
    title: input.title,
    lang: input.lang,
    durationSec: input.durationSec,
    text,
    cueIndex,
    ...(chapters ? { chapters } : {}),
    lines: rows.length,
    chars: text.length,
    truncated: false,
    fetchedAt: Date.now(),
  };
}

function subtitlePage(source: SessionSubtitleSource): number {
  return source.page ?? parseBiliUrl(source.url)?.page ?? 1;
}

export function subtitleMatchesPage(source: SessionSubtitleSource, bvid: string, page = 1): boolean {
  return source.bvid === bvid && subtitlePage(source) === page;
}

type SubtitleCue = [offset: number, from?: number, to?: number];

function subtitleCues(source: SessionSubtitleSource): SubtitleCue[] {
  if (source.cueIndex) return source.cueIndex;
  // 旧会话只存了带分钟、秒的文本。保留原有顺序和存储的最后一行，并由调用方声明覆盖限制。
  const cues: SubtitleCue[] = [];
  for (const match of source.text.matchAll(/^\[(\d+):([0-5]\d)\] /gm)) {
    const time = Number(match[1]) * 60 + Number(match[2]);
    cues.push([match.index, time, time]);
  }
  return cues.length > 0 || !source.text ? cues : [[0]];
}

function timeLabel(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds) % 60).padStart(2, '0')}`;
}

export function subtitleCoverageGap(source: SessionSubtitleSource): string {
  if (!source.truncated) return '';
  const cues = subtitleCues(source);
  let from = Infinity;
  let to = -Infinity;
  for (const [, cueFrom, cueTo] of cues) {
    if (cueFrom !== undefined) from = Math.min(from, cueFrom);
    if (cueTo !== undefined) to = Math.max(to, cueTo);
  }
  const hasRange = Number.isFinite(from) && Number.isFinite(to);
  const covered = hasRange ? `${timeLabel(from)}–${timeLabel(to)}` : `前 ${source.chars} 字`;
  const duration = source.durationSec ? `（本 P 时长 ${timeLabel(source.durationSec)}）` : '';
  const after = hasRange ? `，${timeLabel(to)} 之后缺失` : '，后半部分缺失';
  return `旧缓存仅覆盖 ${covered}${duration}${after}`;
}

export function subtitleSourceCatalog(source: SessionSubtitleSource): string {
  const cues = subtitleCues(source);
  let from = Infinity;
  let to = -Infinity;
  for (const [, cueFrom, cueTo] of cues) {
    if (cueFrom !== undefined) from = Math.min(from, cueFrom);
    if (cueTo !== undefined) to = Math.max(to, cueTo);
  }
  const range = Number.isFinite(from) && Number.isFinite(to) ? `，字幕时间 ${timeLabel(from)}–${timeLabel(to)}` : '';
  const duration = source.durationSec ? `，本 P 时长 ${timeLabel(source.durationSec)}` : '';
  const partial = source.truncated ? `，旧缓存只有部分原文（${subtitleCoverageGap(source)}），查缺失内容需重取字幕` : '';
  return `${source.title.slice(0, 180)}（${source.bvid} / P${subtitlePage(source)}）已缓存 ${cues.length} 条字幕${range}${duration}${partial}。`;
}

interface SourceReadRequest {
  keyword?: string;
  cursor?: string;
}

export interface SubtitleReadRequest extends SourceReadRequest {
  startSec?: number;
  endSec?: number;
}

export interface SourceReadResult {
  text: string;
  returned: number;
  total: number;
  nextCursor?: string;
  /** 资料本身已采样、截断或只包含实际可读范围的一部分。 */
  partialSource: boolean;
  fromSec?: number;
  toSec?: number;
  fromBlock?: number;
  toBlock?: number;
  reason?: string;
  /** 本次实际送达的记录 ID（仅评论主列表读取填写，供送达状态落盘）。 */
  providedIds?: string[];
  /** 评论主列表送达情况；其他资料与弹幕、楼中楼定向读取不填写，回执措辞不变。 */
  delivery?: SourceDelivery;
}

/** 评论主列表送达情况：presentSourceResult 据此补充「未送完／继续」说明，
 *  read_video_feedback 处理函数据此把送达状态落盘。 */
export interface SourceDelivery {
  /** 本次请求范围内（关键词过滤后）的原文条数。 */
  scopeTotal: number;
  /** 范围内属于上次未送完的条数。 */
  carried: number;
  /** 范围内属于本次新增的条数。 */
  fresh: number;
  /** 本次周期取回、不属于上次未送完的条数（关键词过滤前；判断接口侧是否有新增）。 */
  freshFetched: number;
  /** 提供后范围内仍未提供给模型的条数。 */
  pendingAfter: number;
  /** append=true 续读（含其游标延续）。 */
  append: boolean;
  /** 本周期的第一次调用（不带 cursor）；续读说明只在该次回执出现，后续步骤不重复。 */
  cycleStart: boolean;
  /** 因本轮剩余输入预算不足，一条完整原文都未能提供。 */
  blockedByBudget: boolean;
}

interface SourceRow {
  text: string;
  from?: number;
  to?: number;
  blockIndex?: number;
  isHeading?: boolean;
  threadId?: string;
}

const SENTENCE_END_RE = /[。！？.!?…][”’」』）)\]]*\s*$/u;

function pickSubtitleBoundary(
  rows: SourceRow[],
  offset: number,
  end: number,
  chapters?: SubtitleChapter[],
): number {
  const earliest = Math.max(offset + 1, end - Math.floor((end - offset) / 5));
  // 1. 优先：已有章节边界
  if (chapters?.length) {
    for (let boundary = end; boundary >= earliest; boundary--) {
      const previous = rows[boundary - 1]!;
      const next = rows[boundary]!;
      if (previous.from !== undefined && next.from !== undefined) {
        if (chapters.some((ch) => ch.from > previous.from! && ch.from <= next.from!)) {
          return boundary;
        }
      }
    }
  }
  // 2. 其次：正则识别的句末
  for (let boundary = end; boundary >= earliest; boundary--) {
    const previous = rows[boundary - 1]!;
    if (SENTENCE_END_RE.test(previous.text)) {
      return boundary;
    }
  }
  // 3. 再次：根据时间戳计算出的停顿（>= 2 秒）
  for (let boundary = end; boundary >= earliest; boundary--) {
    const previous = rows[boundary - 1]!;
    const next = rows[boundary]!;
    if (previous.to !== undefined && next.from !== undefined && next.from - previous.to >= 2) {
      return boundary;
    }
  }
  // 4. 兜底：最后一条放得下的完整字幕
  return end;
}

function pickArticleBoundary(rows: SourceRow[], offset: number, end: number): number {
  const earliest = Math.max(offset + 1, end - Math.floor((end - offset) / 4));
  // 优先在标题前切分
  for (let boundary = end; boundary >= earliest; boundary--) {
    if (rows[boundary]?.isHeading) {
      return boundary;
    }
  }
  return end;
}

function pickThreadBoundary(rows: SourceRow[], offset: number, end: number): number {
  // 如果 end 恰好落在某个楼层中间，且该楼层起点 > offset，则退回到该楼层起点之前，保持整楼完整
  const prevThread = rows[end - 1]?.threadId;
  const nextThread = rows[end]?.threadId;
  if (prevThread && prevThread === nextThread) {
    let threadStart = end - 1;
    while (threadStart > offset && rows[threadStart - 1]?.threadId === prevThread) {
      threadStart--;
    }
    if (threadStart > offset) {
      return threadStart;
    }
  }
  return end;
}

interface ReadRowsOptions {
  mode?: 'plain' | 'subtitle' | 'article' | 'thread';
  chapters?: SubtitleChapter[];
}

/** fits 由调用方用当前请求的真实剩余预算校验。总能返回最长可装下的连续原文，或明确失败原因。 */
function readSourceRows(
  rows: SourceRow[],
  separator: string,
  queryKey: string,
  cursor: string | undefined,
  partialSource: boolean,
  fits: (text: string) => boolean,
  options: ReadRowsOptions = {},
): SourceReadResult {
  const total = rows.length;
  const cursorPrefix = `${queryKey}:`;
  const offset = cursor === undefined ? 0 : cursor.startsWith(cursorPrefix) ? Number(cursor.slice(cursorPrefix.length)) : NaN;
  const empty: SourceReadResult = { text: '', total, returned: 0, partialSource };
  if (!Number.isSafeInteger(offset) || offset < 0 || (cursor !== undefined && offset >= total)) {
    return { ...empty, reason: '游标与本次资料或查询范围不符，请重新读取。' };
  }
  if (offset === total) return empty;

  const join = (end: number) => rows.slice(offset, end).map((row) => row.text).join(separator);
  let end = total;
  let text = join(end);
  if (!fits(text)) {
    let lower = offset;
    let upper = total;
    while (lower + 1 < upper) {
      const middle = Math.floor((lower + upper) / 2);
      if (fits(join(middle))) lower = middle;
      else upper = middle;
    }
    if (lower === offset) return { ...empty, reason: '下一条完整原文超出本次剩余输入预算。' };
    end = lower;
    if (options.mode === 'subtitle') {
      end = pickSubtitleBoundary(rows, offset, end, options.chapters);
    } else if (options.mode === 'article') {
      end = pickArticleBoundary(rows, offset, end);
    } else if (options.mode === 'thread') {
      end = pickThreadBoundary(rows, offset, end);
    }
    text = join(end);
  }

  let fromSec: number | undefined;
  let toSec: number | undefined;
  let fromBlock: number | undefined;
  let toBlock: number | undefined;
  for (let index = offset; index < end; index++) {
    const row = rows[index]!;
    if (row.from !== undefined) fromSec = Math.min(fromSec ?? row.from, row.from);
    if (row.to !== undefined) toSec = Math.max(toSec ?? row.to, row.to);
    if (row.blockIndex !== undefined) {
      fromBlock = Math.min(fromBlock ?? row.blockIndex, row.blockIndex);
      toBlock = Math.max(toBlock ?? row.blockIndex, row.blockIndex);
    }
  }
  return {
    text,
    total,
    returned: end - offset,
    partialSource,
    ...(fromSec !== undefined ? { fromSec } : {}),
    ...(toSec !== undefined ? { toSec } : {}),
    ...(fromBlock !== undefined ? { fromBlock } : {}),
    ...(toBlock !== undefined ? { toBlock } : {}),
    ...(end < total ? { nextCursor: `${cursorPrefix}${end}` } : {}),
  };
}

export function readSubtitleSource(
  source: SessionSubtitleSource,
  request: SubtitleReadRequest,
  fits: (text: string) => boolean,
): SourceReadResult {
  const start = request.startSec ?? 0;
  const end = request.endSec ?? Infinity;
  if (!Number.isFinite(start) || start < 0 || (request.endSec !== undefined && !Number.isFinite(request.endSec)) || end <= start) {
    return { text: '', total: 0, returned: 0, partialSource: source.truncated, reason: '字幕时间范围无效，请重新指定。' };
  }
  const keyword = request.keyword?.trim().toLowerCase() ?? '';
  const cues = subtitleCues(source);
  const rows: SourceRow[] = [];
  for (let index = 0; index < cues.length; index++) {
    const [offset, from, to] = cues[index]!;
    if (from !== undefined && (from >= end || Math.max(from, to ?? from) < start)) continue;
    const nextOffset = cues[index + 1]?.[0];
    const text = source.text.slice(offset, nextOffset === undefined ? undefined : nextOffset - 1);
    const content = text.replace(/^\[\d+:[0-5]\d\] /, '');
    if (keyword && !content.toLowerCase().includes(keyword)) continue;
    rows.push({ text, from, to });
  }
  const queryKey = JSON.stringify([source.bvid, subtitlePage(source), source.cid, source.fetchedAt, start, end, keyword]);
  return readSourceRows(rows, '\n', queryKey, request.cursor, source.truncated, fits, {
    mode: 'subtitle',
    chapters: source.chapters,
  });
}

// ---- 文章/长文本按标题和段落切分与读取 ----

export interface ArticleBlock {
  /** 1-based 段落号 */
  index: number;
  /** 当前所属标题（若有） */
  heading?: string;
  isHeading: boolean;
  text: string;
}

const HEADING_MD_RE = /^#{1,6}\s+(.+)$/;
const HEADING_CN_RE = /^(?:第[一二三四五六七八九十百千万0-9]+[章节部分篇回]|[一二三四五六七八九十]+[、.．]|[（(][一二三四五六七八九十0-9]+[）)]|\d+\.\d*\s+)\s*\S+/;

function detectHeading(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const md = HEADING_MD_RE.exec(trimmed);
  if (md) return md[1]!.trim();
  if (trimmed.length <= 48 && !/[。！？!?；;]$/.test(trimmed) && HEADING_CN_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function splitArticleBlocks(text: string): ArticleBlock[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  const rawParagraphs = normalized.split(/\n{2,}/);
  const blocks: ArticleBlock[] = [];
  let currentHeading: string | undefined;
  let index = 0;

  for (const para of rawParagraphs) {
    const lines = para.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    let buffer: string[] = [];
    const flushBuffer = () => {
      if (!buffer.length) return;
      index += 1;
      blocks.push({
        index,
        ...(currentHeading ? { heading: currentHeading } : {}),
        isHeading: false,
        text: buffer.join('\n'),
      });
      buffer = [];
    };
    for (const line of lines) {
      const heading = detectHeading(line);
      if (heading) {
        flushBuffer();
        currentHeading = heading;
        index += 1;
        blocks.push({
          index,
          heading: currentHeading,
          isHeading: true,
          text: line,
        });
      } else {
        buffer.push(line);
      }
    }
    flushBuffer();
  }
  return blocks;
}

function formatArticleBlock(block: ArticleBlock, text = block.text): string {
  const tag = block.heading && !block.isHeading
    ? `[第 ${block.index} 段｜${block.heading.slice(0, 40)}]`
    : `[第 ${block.index} 段]`;
  return `${tag} ${text}`;
}

function splitLongTextBySentence(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  const regex = /[^。！？.!?…]+[。！？.!?…]*[”’」』）)\]]*/gu;
  for (const match of text.matchAll(regex)) {
    const seg = match[0];
    if (!seg) continue;
    current += seg;
    if (SENTENCE_END_RE.test(current)) {
      parts.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts.length > 0 ? parts : [text];
}

function pickLongestFittingPrefix(
  block: ArticleBlock,
  remainingText: string,
  fits: (text: string) => boolean,
): { slice: string; consumedChars: number } | null {
  const chars = Array.from(remainingText);
  if (!chars.length) return null;

  // 先尝试按句末边界找到最长可装下的前缀
  const sentences = splitLongTextBySentence(remainingText);
  if (sentences.length > 1) {
    let acc = '';
    let bestSlice = '';
    let bestConsumed = 0;
    let searchFrom = 0;
    for (const sentence of sentences) {
      const idx = remainingText.indexOf(sentence, searchFrom);
      const nextEnd = idx >= 0 ? idx + sentence.length : searchFrom + sentence.length;
      const candidateRaw = remainingText.slice(0, nextEnd);
      if (fits(formatArticleBlock(block, candidateRaw.trim()))) {
        acc = candidateRaw;
        bestSlice = acc.trim();
        bestConsumed = Array.from(candidateRaw).length;
        searchFrom = nextEnd;
      } else {
        break;
      }
    }
    if (bestConsumed > 0) {
      return { slice: bestSlice, consumedChars: bestConsumed };
    }
  }

  // 兜底：二分查找最长可装下的完整字符前缀
  let lower = 0;
  let upper = chars.length;
  while (lower < upper) {
    const mid = Math.ceil((lower + upper) / 2);
    const candidate = formatArticleBlock(block, chars.slice(0, mid).join(''));
    if (fits(candidate)) lower = mid;
    else upper = mid - 1;
  }
  if (lower === 0) return null;
  return { slice: chars.slice(0, lower).join(''), consumedChars: lower };
}

export interface ArticleReadRequest extends SourceReadRequest {
  sourceKey?: string;
  partialSource?: boolean;
}

export function readArticleSource(
  text: string,
  request: ArticleReadRequest,
  fits: (text: string) => boolean,
): SourceReadResult {
  const keyword = request.keyword?.trim().toLowerCase() ?? '';
  const blocks = splitArticleBlocks(text);
  const matched = keyword
    ? blocks.filter((b) => b.text.toLowerCase().includes(keyword) || b.heading?.toLowerCase().includes(keyword))
    : blocks;
  const total = matched.length;
  const partialSource = Boolean(request.partialSource);
  const queryKey = JSON.stringify(['article', request.sourceKey ?? '', text.length, keyword]);
  const cursorPrefix = `${queryKey}:`;
  const empty: SourceReadResult = { text: '', total, returned: 0, partialSource };

  let startBlockPos = 0;
  let startCharOffset = 0;
  if (request.cursor !== undefined) {
    if (!request.cursor.startsWith(cursorPrefix)) {
      return { ...empty, reason: '游标与本次资料或查询范围不符，请重新读取。' };
    }
    const rest = request.cursor.slice(cursorPrefix.length);
    const parts = rest.split(':');
    const bp = Number(parts[0]);
    const co = parts.length > 1 ? Number(parts[1]) : 0;
    if (!Number.isSafeInteger(bp) || bp < 0 || bp >= total || !Number.isSafeInteger(co) || co < 0) {
      return { ...empty, reason: '游标与本次资料或查询范围不符，请重新读取。' };
    }
    const targetChars = Array.from(matched[bp]!.text).length;
    if (co >= targetChars) {
      return { ...empty, reason: '游标与本次资料或查询范围不符，请重新读取。' };
    }
    startBlockPos = bp;
    startCharOffset = co;
  }

  if (total === 0 || startBlockPos >= total) return empty;

  // 若起始块是从中间字符续读，或起始块整块放不下，则优先切分起始块
  const firstBlock = matched[startBlockPos]!;
  const firstChars = Array.from(firstBlock.text);
  const firstRemaining = startCharOffset > 0 ? firstChars.slice(startCharOffset).join('') : firstBlock.text;
  const firstFormatted = formatArticleBlock(firstBlock, firstRemaining);

  if (!fits(firstFormatted)) {
    const picked = pickLongestFittingPrefix(firstBlock, firstRemaining, fits);
    if (!picked) {
      return { ...empty, reason: '下一条完整原文超出本次剩余输入预算。' };
    }
    let nextCharOffset = startCharOffset + picked.consumedChars;
    // 跳过切点后的前导空白，避免下一批以空白开头
    while (nextCharOffset < firstChars.length && /\s/.test(firstChars[nextCharOffset]!)) {
      nextCharOffset++;
    }
    const finishedBlock = nextCharOffset >= firstChars.length;
    const nextBlockPos = finishedBlock ? startBlockPos + 1 : startBlockPos;
    const finalCharOffset = finishedBlock ? 0 : nextCharOffset;
    const hasMore = nextBlockPos < total;
    return {
      text: formatArticleBlock(firstBlock, picked.slice),
      total,
      returned: 1,
      partialSource,
      fromBlock: firstBlock.index,
      toBlock: firstBlock.index,
      ...(hasMore ? { nextCursor: `${cursorPrefix}${nextBlockPos}:${finalCharOffset}` } : {}),
    };
  }

  // 起始块整块放得下：从 startBlockPos 起二分查找最多可装下的连续整块
  const formatSlice = (endPos: number) => {
    const pieces: string[] = [firstFormatted];
    for (let i = startBlockPos + 1; i < endPos; i++) {
      pieces.push(formatArticleBlock(matched[i]!));
    }
    return pieces.join('\n\n');
  };

  let endPos = total;
  if (!fits(formatSlice(endPos))) {
    let lower = startBlockPos + 1;
    let upper = total;
    while (lower + 1 < upper) {
      const middle = Math.floor((lower + upper) / 2);
      if (fits(formatSlice(middle))) lower = middle;
      else upper = middle;
    }
    endPos = lower;
    // 在预算边界附近优先在标题前切分
    const earliest = Math.max(startBlockPos + 1, endPos - Math.floor((endPos - startBlockPos) / 4));
    for (let boundary = endPos; boundary >= earliest; boundary--) {
      if (matched[boundary]?.isHeading) {
        endPos = boundary;
        break;
      }
    }
  }

  const outText = formatSlice(endPos);
  const fromBlock = matched[startBlockPos]!.index;
  const toBlock = matched[endPos - 1]!.index;
  return {
    text: outText,
    total,
    returned: endPos - startBlockPos,
    partialSource,
    fromBlock,
    toBlock,
    ...(endPos < total ? { nextCursor: `${cursorPrefix}${endPos}:0` } : {}),
  };
}

// ---- 弹幕与评论（评论按楼层组织） ----

export function videoFeedbackCatalog(snapshot: VideoFeedbackSnapshot): string {
  const type = snapshot.kind === 'danmaku' ? `P${snapshot.page} 弹幕` : '视频评论';
  const range = snapshot.range ? `，${timeLabel(snapshot.range.from)}–${timeLabel(snapshot.range.to)}` : '';
  const total = snapshot.kind === 'danmaku'
    ? snapshot.totals?.danmaku !== undefined ? `，视频共 ${snapshot.totals.danmaku} 条弹幕` : ''
    : snapshot.totals?.comments !== undefined ? `，视频共 ${snapshot.totals.comments} 条评论（含楼中楼）` : '';
  const partial = !snapshot.complete || snapshot.truncated || snapshot.sampled ? '，可读范围和已存原文有限' : '';
  // 读全快照未读完时在行尾追加给模型的续读提示（下一轮请求里模型看不到上一轮的工具回执，
  // 资料目录需要直接给出断点进度与续读参数）。资料目录只进模型请求，不显示在界面上。
  // 用条件句而非命令句：这一行会留在之后每一次请求的 system 里，避免用户没有要求继续时
  // 模型也主动续读。
  // 路 D：整体读取（full.auto）未读完时指引「相同参数再调、每次读一批」——模型若照旧带
  // full=true、append=true 会走显式读全分支、在一轮里连续续读完，绕开「每次读一批」的
  // 设计；显式 full=true 的提示逐字不变。
  const full = snapshot.full;
  const autoFull = full?.auto === true;
  const fullResumeTail = '，每次读一批；用户明确要求一次读完时才用 full=true、append=true';
  const resume = full && snapshot.complete === false
    ? snapshot.kind === 'danmaku'
      ? autoFull
        ? `读全未完成（已读 ${full.doneUnits.length}/${full.totalUnits} 个分段），用户要求继续读取时用 read_video_feedback（kind=danmaku、scope=all）从断点接着读${fullResumeTail}`
        : `读全未完成（已读 ${full.doneUnits.length}/${full.totalUnits} 个分段），用户要求继续读取时用 read_video_feedback（kind=danmaku、full=true、append=true）从断点接着读`
      : full.threadIds
        ? autoFull
          ? `读全未完成（楼中楼已读完 ${full.doneUnits.length}/${full.totalUnits} 个楼），用户要求继续读取时用 read_video_feedback（kind=comments）从断点接着读${fullResumeTail}`
          : `读全未完成（楼中楼已读完 ${full.doneUnits.length}/${full.totalUnits} 个楼），用户要求继续读取时用 read_video_feedback（kind=comments、full=true、append=true）从断点接着读`
        : autoFull
          ? `读全未完成（主评论尚未读完），用户要求继续读取时用 read_video_feedback（kind=comments）从断点接着读${fullResumeTail}`
          : '读全未完成（主评论尚未读完），用户要求继续读取时用 read_video_feedback（kind=comments、full=true、append=true）从断点接着读'
    : '';
  return `${snapshot.title.slice(0, 180)}（${snapshot.bvid} / ${type}）已存 ${snapshot.records.length} 条原文，匹配 ${snapshot.matchedCount} 条${total}${range}${partial}。${resume}`;
}

function orderCommentRecordsByThread(records: VideoFeedbackRecord[]): Array<{ record: VideoFeedbackRecord; threadId: string }> {
  const roots: VideoFeedbackRecord[] = [];
  const repliesByRoot = new Map<string, VideoFeedbackRecord[]>();
  const rootIds = new Set<string>();

  for (const record of records) {
    if (!record.rootId) {
      roots.push(record);
      rootIds.add(record.id);
    }
  }
  const orphans: VideoFeedbackRecord[] = [];
  for (const record of records) {
    if (!record.rootId) continue;
    if (rootIds.has(record.rootId)) {
      const list = repliesByRoot.get(record.rootId) ?? [];
      list.push(record);
      repliesByRoot.set(record.rootId, list);
    } else {
      orphans.push(record);
    }
  }

  const ordered: Array<{ record: VideoFeedbackRecord; threadId: string }> = [];
  for (const root of roots) {
    ordered.push({ record: root, threadId: root.id });
    const replies = repliesByRoot.get(root.id);
    if (replies) {
      for (const reply of replies) {
        ordered.push({ record: reply, threadId: root.id });
      }
    }
  }
  for (const orphan of orphans) {
    ordered.push({ record: orphan, threadId: orphan.rootId ?? orphan.id });
  }
  return ordered;
}

export interface VideoFeedbackReadRequest extends SourceReadRequest {
  /** 仅读取指定主评论及其楼中楼回复。 */
  rootId?: string;
  /** 仅读取本次 append=true 新增的记录批次（依赖 snapshot.latestBatchIds）。 */
  latestBatchOnly?: boolean;
}

function detectCursorMode(cursor: string | undefined, snapshot: VideoFeedbackSnapshot, keyword: string): string | undefined {
  if (!cursor) return undefined;
  const basePrefix = JSON.stringify([snapshot.key, snapshot.fetchedAt, keyword]).slice(0, -1);
  if (!cursor.startsWith(basePrefix)) return undefined;
  const tail = cursor.slice(basePrefix.length);
  const match = /^,"([^"]+)"\]:\d+$/.exec(tail);
  return match?.[1];
}

export function readVideoFeedbackSource(
  snapshot: VideoFeedbackSnapshot,
  request: VideoFeedbackReadRequest,
  fits: (text: string) => boolean,
): SourceReadResult {
  const keyword = (request.keyword ?? snapshot.keyword)?.trim().toLowerCase() ?? '';
  const partial = snapshot.sampled || snapshot.truncated || !snapshot.complete;

  // 确定读取模式：显式 rootId / latestBatchOnly 优先；带 cursor 续读时自动沿用 cursor 中的模式
  let mode = request.rootId
    ? `thread:${request.rootId}`
    : request.latestBatchOnly
      ? 'latest'
      : 'all';
  if (request.cursor && !request.rootId && !request.latestBatchOnly) {
    const inferred = detectCursorMode(request.cursor, snapshot, keyword);
    if (inferred) mode = inferred;
  }

  let scopedRecords = snapshot.records;
  if (mode.startsWith('thread:')) {
    const targetRootId = mode.slice('thread:'.length);
    scopedRecords = snapshot.records.filter(
      (record) => record.id === targetRootId || record.rootId === targetRootId,
    );
  } else if (mode === 'latest') {
    const latestIds = snapshot.latestBatchIds;
    if (latestIds !== undefined) {
      if (latestIds.length === 0) {
        return {
          text: '',
          total: 0,
          returned: 0,
          partialSource: partial,
          reason: '本批没有新增评论，已到可读末尾。',
        };
      }
      // latestBatchIds 由 read_video_feedback 在发起续读时固化为「先上次未送完、后本次新增」的
      // 送达清单；同一周期内带 cursor 续读沿用同一清单，游标位置不会因送达状态推进而错位。
      const idSet = new Set(latestIds);
      scopedRecords = snapshot.records.filter(
        (record) => idSet.has(record.id) || (record.rootId !== undefined && idSet.has(record.rootId)),
      );
    }
  }

  const filtered = scopedRecords.filter((record) => !keyword || record.text.toLowerCase().includes(keyword));
  let rows: SourceRow[];
  let threaded: Array<{ record: VideoFeedbackRecord; threadId: string }> | undefined;
  if (snapshot.kind === 'comments') {
    // 先对快照全部记录做楼层排序、再按本次范围筛选并保持该顺序：主评论已提供过、范围里只剩
    // 它的回复时，回复仍紧跟在主评论原位置接着读，不会被当孤儿排到整批末尾。
    const scopeIds = new Set(scopedRecords.map((record) => record.id));
    const inScope = (record: VideoFeedbackRecord) => scopeIds.has(record.id)
      || (record.rootId !== undefined && scopeIds.has(record.rootId));
    threaded = orderCommentRecordsByThread(snapshot.records)
      .filter(({ record }) => inScope(record) && (!keyword || record.text.toLowerCase().includes(keyword)));
    rows = threaded.map(({ record, threadId }) => ({
      text: formatFeedbackRecord(record, snapshot),
      from: record.position,
      to: record.position,
      threadId,
    }));
  } else {
    const sorted = [...filtered].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    rows = sorted.map((record) => ({
      text: formatFeedbackRecord(record, snapshot),
      from: record.position,
      to: record.position,
    }));
  }
  const queryKey = mode === 'all'
    ? JSON.stringify([snapshot.key, snapshot.fetchedAt, keyword])
    : JSON.stringify([snapshot.key, snapshot.fetchedAt, keyword, mode]);
  const cursorPrefix = `${queryKey}:`;
  let startOffset = 0;
  if (request.cursor !== undefined) {
    startOffset = request.cursor.startsWith(cursorPrefix) ? Number(request.cursor.slice(cursorPrefix.length)) : NaN;
  }
  const result = readSourceRows(rows, '\n\n', queryKey, request.cursor, partial, fits, {
    mode: snapshot.kind === 'comments' ? 'thread' : 'plain',
  });

  // 评论主列表（不含楼中楼定向读取）：登记送达情况与本次实际送达的记录 ID，
  // 供回执说明「未送完／继续」与快照落盘。弹幕与其他资料不登记，回执不变。
  if (snapshot.kind === 'comments' && threaded && (mode === 'all' || mode === 'latest')
    && Number.isSafeInteger(startOffset) && startOffset >= 0 && startOffset <= rows.length) {
    const blockedByBudget = result.reason === '下一条完整原文超出本次剩余输入预算。';
    const providedIds = !result.reason && result.returned > 0
      ? threaded.slice(startOffset, startOffset + result.returned).map(({ record }) => record.id)
      : [];
    const providedSet = new Set(providedIds);
    // 未提供过的记录 = 落盘状态里的「上次未送完」，加上本周期新取回（全新读取=全部记录，续读=送达清单）。
    const pendingNow = new Set(snapshot.comments?.pendingIds ?? []);
    const newFetch = request.cursor === undefined
      ? new Set(mode === 'latest' ? snapshot.latestBatchIds ?? [] : snapshot.records.map((record) => record.id))
      : new Set<string>();
    const neverProvided = (record: VideoFeedbackRecord) => pendingNow.has(record.id)
      || newFetch.has(record.id)
      || (record.rootId !== undefined && (pendingNow.has(record.rootId) || newFetch.has(record.rootId)));
    const carriedSet = new Set(snapshot.comments?.carriedIds ?? []);
    const inScope = threaded.map(({ record }) => record);
    const carried = inScope.filter((record) => carriedSet.has(record.id)).length;
    const freshFetched = request.cursor === undefined
      ? (mode === 'latest'
        ? (snapshot.latestBatchIds ?? []).filter((id) => !carriedSet.has(id)).length
        : scopedRecords.length)
      : 0;
    result.providedIds = providedIds;
    result.delivery = {
      scopeTotal: rows.length,
      carried,
      fresh: inScope.length - carried,
      freshFetched,
      pendingAfter: inScope.filter((record) => !providedSet.has(record.id) && neverProvided(record)).length,
      append: mode === 'latest',
      cycleStart: request.cursor === undefined,
      blockedByBudget,
    };
    if (blockedByBudget) {
      // 数字自洽：本批 N = 已提供 P（本周期游标之前的行都已提供）+ 未提供 K。
      result.reason = `本批共 ${rows.length} 条匹配原文，已提供 ${startOffset} 条，还有 ${rows.length - startOffset} 条因本轮剩余输入预算不足未能提供。请告知用户回复「继续」，下一轮请以 append=true（不带游标）调用本工具，会先提供上次未送完的原文。`;
    }
  }
  return result;
}
