// 长文简介构建（R4/R5，不调用模型）：章节大纲 + 页面自带简介（导语/副标题）+ 规模说明
// + 模型概要（R7 就绪时）+ 正文开头 + 读取指引。结构固定、整体 ≤ BRIEF_MAX_CHARS。
// B4：读取指引行永远完整——超预算先减目录条目，再依次压正文开头/导语/副标题，最后才硬截
// 兜底（硬截只截指引行之前的部分，指引行始终在末尾完整保留）。
// 纯函数：只依赖传入的页面记录与编号，供 SW 组装请求使用。
import type { PageSourceRecord } from '../shared/types';
import { BRIEF_CATALOG_MAX, BRIEF_MAX_CHARS, BRIEF_OPENING_CHARS } from '../shared/constants';

const LEAD_SOURCE_LABEL: Record<NonNullable<PageSourceRecord['leadSource']>, string> = {
  dom: '页面简介块',
  jsonld: '网站结构化描述',
  meta: '网页描述',
};

/** 简介里的章节目录条目渲染：按层级缩进 + 约多少字 */
function catalogLine(index: number, section: { level: number; title: string; start: number; end: number }): string {
  const indent = '  '.repeat(Math.max(0, Math.min(section.level, 6) - 1));
  const chars = Math.max(0, section.end - section.start);
  return `${indent}${index + 1}. ${section.title}（约 ${chars} 字）`;
}

/** 组装长文简介。字段缺失即省略对应行；无章节结构时按概要状态说明可用的读取方式。 */
export function buildPageBrief(record: PageSourceRecord, sourceNo: number): string {
  const outline = record.outline ?? [];
  const chapterCount = outline.length;

  // 读取指引行：永远完整保留在末尾（B4）
  const guideLine = `需要更具体的内容时，用 read_chat_reference（source=${sourceNo}${chapterCount ? '，chapter=章号' : ''}，或 keyword=，或按游标续读）读取原文；简介与原文冲突时以原文为准。`;
  const headLines = [
    `【当前页面简介｜${record.title.slice(0, 180)}】（第 ${sourceNo} 号页面资料）`,
    `正文共 ${record.chars} 字${record.truncated ? '（快照已按上限截断）' : ''}${chapterCount ? `，共 ${chapterCount} 章。` : '。'}`,
  ];

  let catalogLimit = chapterCount > 0 ? Math.min(BRIEF_CATALOG_MAX, chapterCount) : 0;
  let openingLen = BRIEF_OPENING_CHARS;
  let leadLen = record.lead && !record.leadInBody ? record.lead.length : 0;
  let subtitleLen = record.subtitle?.length ?? 0;

  const catalogBlock = (): string[] => {
    if (chapterCount > 0) {
      const shown = outline.slice(0, catalogLimit).map((section, i) => catalogLine(i, section));
      if (chapterCount > catalogLimit) shown.push(`另有 ${chapterCount - catalogLimit} 个小节未列出，可用关键词读取。`);
      return ['章节目录：', ...shown];
    }
    if (record.summaryState === 'pending') return ['本页没有章节结构，自动概要生成中，可按关键词或从头分段读取。'];
    if (record.summary) return ['本页没有章节结构，可按关键词或从头分段读取。'];
    return ['本页没有章节结构，自动概要暂不可用，可按关键词或从头分段读取。'];
  };

  const assemble = (): string => {
    // 顺序（F）：标题行 → 规模行 → 页面导语 → 副标题 → 章节目录（或无章节状态行）→ 自动概要 → 正文开头
    const parts: string[] = [...headLines];
    if (record.lead && !record.leadInBody && leadLen > 0) {
      const sourceLabel = record.leadSource ? LEAD_SOURCE_LABEL[record.leadSource] : '页面简介块';
      parts.push(`页面导语（${sourceLabel}）：${record.lead.slice(0, leadLen)}`);
    }
    if (record.subtitle && subtitleLen > 0) parts.push(`副标题：${record.subtitle.slice(0, subtitleLen)}`);
    parts.push(...catalogBlock());
    if (record.summary?.text) parts.push(`自动概要｜细节以原文为准：${record.summary.text}`);
    if (openingLen > 0) parts.push(`正文开头：${record.text.slice(0, openingLen)}`);
    return parts.filter((x) => x.length > 0).join('\n');
  };

  // 超预算收缩：先减目录条目，再依次压正文开头（600→150）/导语（→150）/副标题（→80），
  // 全部到下限仍超长才硬截兜底——硬截只截指引行之前的部分并补省略号
  let brief = assemble();
  const guideBudget = guideLine.length + 1; // 换行 + 指引行
  while (brief.length + guideBudget > BRIEF_MAX_CHARS) {
    if (catalogLimit > 5 && chapterCount > 5) {
      catalogLimit = Math.max(5, Math.floor(catalogLimit / 2));
    } else if (openingLen > 150) {
      openingLen = 150;
    } else if (leadLen > 150) {
      leadLen = 150;
    } else if (subtitleLen > 80) {
      subtitleLen = 80;
    } else {
      break;
    }
    brief = assemble();
  }
  if (brief.length + guideBudget > BRIEF_MAX_CHARS) {
    brief = `${brief.slice(0, Math.max(0, BRIEF_MAX_CHARS - guideBudget - 1))}…`;
  }
  return `${brief}\n${guideLine}`;
}
