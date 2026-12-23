// 上下文引用集计算（C1/C2/C3 共用纯函数）：
// SW 组装 LLM messages 与浮窗「引用」面板同源调用本模块，杜绝两处逻辑漂移。
import type { ChatMessage, PageSourceRecord, SessionSubtitleSource, StampMode } from '../shared/types';
import { BRIEF_MAX_CHARS, LONG_TEXT_THRESHOLD, SOURCE_CONTEXT_BUDGET } from '../shared/constants';
import { formatFeedbackContext, type VideoFeedbackSnapshot } from '../shared/video-feedback';
import type { PageSourceMap } from '../shared/storage';

/** 来源 URL 归一化（作为页面身份键）：去 hash、host 小写、去尾部斜杠；
 *  query 保留（B 站稍后再看等页面的 bvid 在 query 里）。 */
export function normalizeSourceUrl(url: string): string {
  try {
    const u = new URL(url.trim());
    u.hash = '';
    const host = u.host.toLowerCase(); // host 含端口，一并小写（端口本应小写）
    let path = u.pathname;
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    return `${u.protocol}//${host}${path}${u.search}`;
  } catch {
    return url.trim();
  }
}

export type SourceExcludeReason = 'over-budget' | 'failed';

export interface SourceEntry {
  /** 归一化 URL（pin 的存储键；字幕源加 #subtitle、选中文字加 #selection 后缀与同页正文区分） */
  key: string;
  title: string;
  /** 原始 URL */
  url: string;
  /** 最新一份正文（failed 为空字符串） */
  text: string;
  mode: 'page' | 'selection' | 'failed' | 'subtitle' | 'danmaku' | 'comments';
  /** 实际提取字符数（截断前） */
  chars: number;
  truncated: boolean;
  /** 该页最近一次提问时间（排序用） */
  lastUsedAt: number;
  pinned: boolean;
  /** 是否进入本次上下文 */
  included: boolean;
  /** 未进入上下文的原因 */
  excludeReason?: SourceExcludeReason;
  /** 长文（> LONG_TEXT_THRESHOLD）：请求只带简介、全文留在页面记录按需读取；
   *  引用预算按简介字符数计账且恒进入上下文 */
  long?: boolean;
  /** 长文/整页正文对应的页面记录（ps.pages.<sessionId> 中的最新一份；旧会话回退 stamp 时缺省） */
  pageSource?: PageSourceRecord;
  /** mode=subtitle：字幕语言显示名与行数（引用面板展示用） */
  subtitleLang?: string;
  subtitleLines?: number;
  feedback?: VideoFeedbackSnapshot;
}

interface StampInfo {
  title: string;
  url: string;
  text: string;
  mode: StampMode;
  chars: number;
  truncated: boolean;
  ts: number;
}

/** 同一 URL 下两类最新邮戳：整页/失败一份、框选一份（R2 后页面记录与选区分离，互不覆盖） */
interface UrlStamps {
  page?: StampInfo;
  selection?: StampInfo;
}

/** 从会话消息收集邮戳：整页/失败邮戳与框选邮戳各自只保留最新一份（同页多轮追问只留最新） */
function collectStampMap(messages: ChatMessage[]): Map<string, UrlStamps> {
  const map = new Map<string, UrlStamps>();
  for (const m of messages) {
    if (m.role !== 'user' || !m.stamp?.url) continue;
    const key = normalizeSourceUrl(m.stamp.url);
    const s = m.stamp;
    const info: StampInfo = {
      title: s.title,
      url: s.url,
      text: s.text ?? '',
      mode: s.mode ?? 'page',
      chars: s.chars ?? (s.text?.length ?? 0),
      truncated: !!s.truncated,
      ts: m.ts,
    };
    const entry = map.get(key) ?? {};
    if (info.mode === 'selection') entry.selection = info;
    else entry.page = info;
    map.set(key, entry);
  }
  return map;
}

interface Collected {
  key: string;
  title: string;
  url: string;
  text: string;
  mode: 'page' | 'selection' | 'failed';
  chars: number;
  truncated: boolean;
  lastUsedAt: number;
  long?: boolean;
  pageSource?: PageSourceRecord;
}

/** 邮戳 + 页面记录 → 引用候选条目（R2 语义）：
 *  - 页面记录（ps.pages）存在 → 恒为该页「页面正文」条目，不再被框选覆盖；旧会话无记录时
 *    回退消息上的 stamp.text（≤12k，读取路径完全兼容）；
 *  - 该页已有页面正文条目时，最近一次框选文字单列为「选中文字」条目（key 加 #selection 后缀，
 *    对照字幕源的 #subtitle 做法），模型可按目录回读；
 *  - 只有框选、从无整页提问的 URL：行为与旧版一致——条目即选区（key 不加后缀）。 */
function collectPageEntries(messages: ChatMessage[], pageStore?: PageSourceMap): Collected[] {
  const stamps = collectStampMap(messages);
  const out: Collected[] = [];
  for (const [key, entry] of stamps) {
    const record = pageStore?.[key];
    const page = entry.page;
    if (record || page) {
      const base = record ?? page!;
      out.push({
        key,
        // 存储里的记录按不可信输入对待（队列引擎的归一化只保证 key/text）：title/url 缺失
        // 时兜底，不让下游的标题截断（.slice）因 undefined 抛错、炸掉整轮请求（退回修复 1
        // 期间由主控探针的残缺 record 构造暴露）
        title: base.title ?? '',
        url: base.url ?? key,
        text: record?.text ?? page!.text,
        mode: record ? 'page' : page!.mode === 'failed' ? 'failed' : 'page',
        chars: base.chars ?? (record?.text ?? page!.text ?? '').length,
        truncated: base.truncated ?? false,
        lastUsedAt: page?.ts ?? record?.capturedAt ?? 0,
        long: (record?.text ?? page!.text).length > LONG_TEXT_THRESHOLD && (record ? true : page!.mode !== 'failed'),
        ...(record ? { pageSource: record } : {}),
      });
      if (entry.selection) {
        out.push({
          key: `${key}#selection`,
          title: entry.selection.title,
          url: entry.selection.url,
          text: entry.selection.text,
          mode: 'selection',
          chars: entry.selection.chars,
          truncated: entry.selection.truncated,
          lastUsedAt: entry.selection.ts,
        });
      }
    } else if (entry.selection) {
      // 只有选区、没有页面记录也没有整页提问：维持旧行为（该 URL 条目即选区）
      out.push({
        key,
        title: entry.selection.title,
        url: entry.selection.url,
        text: entry.selection.text,
        mode: 'selection',
        chars: entry.selection.chars,
        truncated: entry.selection.truncated,
        lastUsedAt: entry.selection.ts,
      });
    }
  }
  return out;
}

/** 计算当前会话进入上下文的引用集。
 *  排序：字幕源（C5，用户显式引入，始终进入）→ 固定页（内部按最近使用倒序）→ 非固定页按最近使用倒序。
 *  预算：字幕源与固定页始终进入（不受预算限制，但其字符计入已用预算，挤压非固定页）；
 *  非固定页按排序累加正文，超出 SOURCE_CONTEXT_BUDGET 的整页不进；
 *  长文条目（R4）恒进入上下文、按简介字符数计账（全文留在页面记录按需读取）。
 *  提取失败（mode=failed，无正文）不进入上下文，但保留在列表中供引用面板如实展示。 */
export function collectSources(
  messages: ChatMessage[],
  pinnedKeys: string[] = [],
  subtitle?: SessionSubtitleSource,
  budget: number = SOURCE_CONTEXT_BUDGET,
  feedback: VideoFeedbackSnapshot[] = [],
  pageStore?: PageSourceMap,
): SourceEntry[] {
  const pinned = new Set(pinnedKeys.map(normalizeSourceUrl));
  const all = collectPageEntries(messages, pageStore);
  const byRecency = (a: Collected, b: Collected) => b.lastUsedAt - a.lastUsedAt;
  const pinnedList = all.filter((c) => pinned.has(c.key)).sort(byRecency);
  const normalList = all.filter((c) => !pinned.has(c.key)).sort(byRecency);

  let used = 0;
  const toEntry = (c: Collected): SourceEntry => {
    const pinnedFlag = pinned.has(c.key);
    const failed = c.mode === 'failed' || !c.text;
    const long = !!c.long && !failed;
    let included: boolean;
    let excludeReason: SourceExcludeReason | undefined;
    if (failed) {
      included = false;
      excludeReason = 'failed';
    } else if (pinnedFlag || long) {
      included = true; // 固定页不受预算限制；长文按简介计账、恒进入
    } else if (used + c.text.length <= budget) {
      included = true;
    } else {
      included = false;
      excludeReason = 'over-budget';
    }
    if (included && !failed) used += long ? Math.min(c.text.length, BRIEF_MAX_CHARS) : c.text.length;
    return {
      key: c.key,
      title: c.title,
      url: c.url,
      text: c.text,
      mode: c.mode,
      chars: c.chars,
      truncated: c.truncated,
      lastUsedAt: c.lastUsedAt,
      pinned: pinnedFlag,
      included,
      ...(c.long ? { long: c.long } : {}),
      ...(c.pageSource ? { pageSource: c.pageSource } : {}),
      ...(excludeReason ? { excludeReason } : {}),
    };
  };
  // 占位顺序 = 上下文优先级：字幕与固定页先占预算，非固定页随后
  const entries: SourceEntry[] = [];
  // 本次用户主动读取的观众反馈优先占预算，原文与游标留在会话中，模型只接收有界摘要。
  for (const snapshot of [...feedback].reverse()) {
    const text = formatFeedbackContext(snapshot);
    const included = used + text.length <= budget;
    entries.push({
      key: snapshot.key,
      title: `${snapshot.title}（${snapshot.kind === 'danmaku' ? '视频弹幕' : '视频评论'}）`,
      url: snapshot.url,
      text,
      mode: snapshot.kind,
      chars: text.length,
      truncated: snapshot.truncated || snapshot.sampled,
      lastUsedAt: snapshot.fetchedAt,
      pinned: false,
      included,
      ...(!included ? { excludeReason: 'over-budget' as const } : {}),
      feedback: snapshot,
    });
    if (included) used += text.length;
  }
  if (subtitle?.text) {
    const pageKey = normalizeSourceUrl(subtitle.url);
    entries.push({
      key: `${pageKey}#subtitle`,
      title: `${subtitle.title}（视频字幕）`,
      url: subtitle.url,
      text: subtitle.text,
      mode: 'subtitle',
      chars: subtitle.chars,
      truncated: subtitle.truncated,
      lastUsedAt: subtitle.fetchedAt,
      pinned: false, // 字幕本身始终进入，无需固定语义
      included: true,
      subtitleLang: subtitle.lang,
      subtitleLines: subtitle.lines,
    });
    used += subtitle.text.length;
  }
  entries.push(...pinnedList.map(toEntry), ...normalList.map(toEntry));
  return entries;
}

/** 引用条目在上下文中的展示标签（SW 组装与面板展示共用同一编号） */
export function sourceRefLabel(index: number): string {
  return `引用${index + 1}`;
}
