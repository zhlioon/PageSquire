// 长文简介构建（R4/R5，不调用模型）：章节大纲 + 页面自带简介（导语/副标题）+ 规模说明
// + 模型概要（R7 就绪时）+ 正文开头 + 读取指引。结构固定、整体 ≤ BRIEF_MAX_CHARS。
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

  const lines: string[] = [];
  lines.push(`【当前页面简介｜${record.title.slice(0, 180)}】（第 ${sourceNo} 号页面资料）`);
  lines.push(`正文共 ${record.chars} 字${record.truncated ? '（快照已按上限截断）' : ''}${chapterCount ? `，共 ${chapterCount} 章。` : '。'}`);
  if (record.lead && !record.leadInBody) {
    const sourceLabel = record.leadSource ? LEAD_SOURCE_LABEL[record.leadSource] : '页面简介块';
    lines.push(`页面导语（${sourceLabel}）：${record.lead}`);
  }
  if (record.subtitle) {
    lines.push(`副标题：${record.subtitle}`);
  }

  // 目录位：有章节 → 目录（最多 BRIEF_CATALOG_MAX 条）；无章节 → 概要状态说明
  let catalogLimit = BRIEF_CATALOG_MAX;
  if (chapterCount > 0) {
    const shown = outline.slice(0, catalogLimit).map((section, i) => catalogLine(i, section));
    if (chapterCount > catalogLimit) {
      shown.push(`另有 ${chapterCount - catalogLimit} 个小节未列出，可用关键词读取。`);
    }
    lines.push('章节目录：', ...shown);
  } else if (record.summaryState === 'pending') {
    lines.push('本页没有章节结构，自动概要生成中，可按关键词或从头分段读取。');
  } else if (record.summary) {
    lines.push('本页没有章节结构，可按关键词或从头分段读取。');
  } else {
    lines.push('本页没有章节结构，自动概要暂不可用，可按关键词或从头分段读取。');
  }

  if (record.summary && record.summary.text) {
    lines.push(`自动概要｜细节以原文为准：${record.summary.text}`);
  }
  lines.push(`正文开头：${record.text.slice(0, BRIEF_OPENING_CHARS)}`);
  lines.push(
    `需要更具体的内容时，用 read_chat_reference（source=${sourceNo}${chapterCount ? '，chapter=章号' : ''}，或 keyword=，或按游标续读）读取原文；简介与原文冲突时以原文为准。`,
  );

  // 超预算收缩：先减目录条目，再压开头与导语，最后硬截断
  let brief = lines.join('\n');
  while (brief.length > BRIEF_MAX_CHARS && catalogLimit > 5 && chapterCount > catalogLimit) {
    catalogLimit = Math.max(5, Math.floor(catalogLimit / 2));
    const shown = outline.slice(0, catalogLimit).map((section, i) => catalogLine(i, section));
    shown.push(`另有 ${chapterCount - catalogLimit} 个小节未列出，可用关键词读取。`);
    const catalogStart = lines.findIndex((l) => l === '章节目录：');
    const catalogEnd = lines.findIndex((l) => l.startsWith('自动概要') || l.startsWith('正文开头'));
    if (catalogStart >= 0 && catalogEnd > catalogStart) {
      lines.splice(catalogStart + 1, catalogEnd - catalogStart - 1, ...shown);
    }
    brief = lines.join('\n');
  }
  if (brief.length > BRIEF_MAX_CHARS) {
    brief = `${brief.slice(0, BRIEF_MAX_CHARS)}…`;
  }
  return brief;
}
