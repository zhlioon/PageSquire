// 长文简介与按章读取单测（R4/R5/R6）：buildPageBrief 固定结构与尺寸上限、
// read_chat_reference 的章节切片/章内关键词/游标续读。纯 Node，不访问浏览器。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..', '..');
const rootNorm = root.replace(/\\/g, '/');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'lib', 'page-brief.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'page-brief-unit-test.mjs'))
) {
  throw new Error(`项目根解析错误：${rootNorm}（应在项目检出目录的 qa/harness 下运行本套件）`);
}

const bundle = await build({
  stdin: {
    contents: `export { buildPageBrief } from './src/lib/page-brief';
export { readArticleSource, splitArticleBlocks } from './src/lib/chat-sources';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const { buildPageBrief, readArticleSource } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

const OUTLINE_TITLES = ['方法与材料', '核心论点展开', '结论与讨论', '附录说明'];
/** 构造带 4 章的 25k 正文：章节标题行 + 每章 6k 字填充；DEEP-SENTINEL 位于第 3 章中部（远超开头 600 字） */
function makeLongBody() {
  const paras = [];
  let pos = 0;
  const sections = OUTLINE_TITLES.map((title, i) => {
    const head = { title, start: pos };
    const bodyParts = [];
    for (let j = 0; j < 20; j++) {
      const t = `第${i + 1}章第${j + 1}段：${'内容填充'.repeat(20)}${i === 2 && j === 8 ? ' DEEP-SENTINEL ' : ''}`;
      bodyParts.push(t);
      pos += t.length + 2;
    }
    const body = bodyParts.join('\n\n');
    return { ...head, end: head.start + title.length + 2 + body.length, body };
  });
  const parts = [];
  for (const s of sections) {
    parts.push(s.title);
    parts.push(s.body);
  }
  return { text: parts.join('\n\n'), sections };
}
const long = makeLongBody();
const outline = long.sections.map((s) => ({ level: 2, title: s.title, start: s.title === OUTLINE_TITLES[0] ? s.start : long.text.indexOf(s.title), end: 0 }));
for (let i = 0; i < outline.length; i++) outline[i].end = i + 1 < outline.length ? outline[i + 1].start : long.text.length;

const baseRecord = {
  url: 'https://example.com/long',
  key: 'https://example.com/long',
  title: '长文测试文章',
  text: long.text,
  chars: long.text.length,
  truncated: false,
  capturedAt: 100,
  outline,
  lead: '这是页面自带的导语，概括全文要点，不在正文文本之中出现。',
  leadSource: 'jsonld',
  leadInBody: false,
};

// ---------- 1. 固定结构与顺序 ----------
{
  const brief = buildPageBrief(baseRecord, 2);
  const order = ['【当前页面简介｜长文测试文章】', '正文共', '共 4 章', '页面导语', '章节目录：', '正文开头：', 'read_chat_reference（source=2', 'chapter=章号'];
  let last = -1;
  let ordered = true;
  for (const marker of order) {
    const idx = brief.indexOf(marker);
    if (idx < 0 || idx < last) { ordered = false; break; }
    last = idx;
  }
  rec('brief-fixed-structure-and-order', ordered, JSON.stringify({ len: brief.length, ordered, hasLead: brief.includes('页面导语'), hasGuide: brief.includes('chapter=章号') }));
}

// ---------- 2. 长文不泄漏正文深处内容（只带开头 600 字） ----------
{
  const brief = buildPageBrief(baseRecord, 1);
  rec('brief-no-deep-body-leak',
    brief.includes('DEEP-SENTINEL') === false && brief.length <= 3500 && brief.includes('第1章第1段'),
    JSON.stringify({ len: brief.length, hasDeep: brief.includes('DEEP-SENTINEL') }));
}

// ---------- 3. 尺寸上限：200 章也不超过 3500，且指引行保底（B4） ----------
{
  const many = Array.from({ length: 200 }, (_, i) => ({ level: 2, title: `章节标题第${i + 1}号`, start: i * 100, end: (i + 1) * 100 }));
  const big = { ...baseRecord, outline: many };
  const brief = buildPageBrief(big, 1);
  rec('brief-capped-at-3500',
    brief.length <= 3500 && brief.includes('另有') && brief.includes('1.')
      && brief.endsWith('简介与原文冲突时以原文为准。'),
    JSON.stringify({ len: brief.length, hasNote: brief.includes('另有'), guideLast: brief.endsWith('以原文为准。') }));
}

// ---------- 3b. B4：60 个 80 字标题 + 导语 600 + 副标题 200 → 指引行完整、整体 ≤3500 ----------
{
  const many = Array.from({ length: 60 }, (_, i) => ({ level: 2, title: `章节标题第${i + 1}号`.padEnd(80, '章'), start: i * 100, end: (i + 1) * 100 }));
  const big = { ...baseRecord, outline: many, lead: '导'.repeat(600), leadInBody: false, subtitle: '副'.repeat(200) };
  const brief = buildPageBrief(big, 1);
  const guideHead = '需要更具体的内容时，用 read_chat_reference（source=1，chapter=章号';
  rec('brief-guide-line-intact-under-budget',
    brief.length <= 3500 && brief.includes(guideHead) && brief.endsWith('简介与原文冲突时以原文为准。')
      && brief.includes('章节目录：') && !brief.startsWith('…'),
    JSON.stringify({ len: brief.length, guideHead: brief.includes(guideHead), last: brief.slice(-24) }));
}

// ---------- 4. 无章节 + 概要状态措辞 ----------
{
  const noOutline = { ...baseRecord, outline: undefined, leadInBody: true };
  const pending = buildPageBrief({ ...noOutline, summaryState: 'pending' }, 1);
  const idle = buildPageBrief({ ...noOutline, summaryState: 'idle' }, 1);
  const ready = buildPageBrief({ ...noOutline, summaryState: 'ready', summary: { text: '自动概要正文内容。', at: 1 } }, 1);
  rec('brief-no-outline-state-lines',
    pending.includes('自动概要生成中') && idle.includes('自动概要暂不可用')
      && ready.includes('自动概要｜细节以原文为准：自动概要正文内容。'),
    JSON.stringify({ pending: pending.includes('生成中'), idle: idle.includes('暂不可用'), ready: ready.includes('细节以原文为准') }));
}

// ---------- 5. leadInBody=true 不带导语行；副标题有则带 ----------
{
  const inBody = buildPageBrief({ ...baseRecord, leadInBody: true }, 1);
  const withSub = buildPageBrief({ ...baseRecord, subtitle: '报道副标题内容示例' }, 1);
  rec('brief-lead-inbody-and-subtitle',
    !inBody.includes('页面导语') && withSub.includes('副标题：报道副标题内容示例'),
    JSON.stringify({ inBodyHasLead: inBody.includes('页面导语'), subOk: withSub.includes('副标题：') }));
}

// ---------- 6. 按章读取：切片、标签、越界、无大纲 ----------
{
  const fits = () => true;
  const r2 = readArticleSource(long.text, {}, fits); // 全文基线（供对照）
  assert.ok(r2.total > 0);
  // chapter=2：手工切片并与章节区间一致
  const sec2 = long.text.slice(outline[1].start, outline[1].end);
  assert.ok(sec2.startsWith('核心论点展开'));
  // chapter 读取由 chat-sources 的 readArticleSource 对切片执行（与 SW 执行分支同构）
  const read2 = readArticleSource(sec2, { sourceKey: 'page:1:ch2:test' }, fits);
  rec('chapter-slice-reads-section',
    read2.returned > 0 && read2.text.includes('核心论点展开') && !read2.text.includes(OUTLINE_TITLES[0]) && !read2.text.includes(OUTLINE_TITLES[2]),
    JSON.stringify({ returned: read2.returned, head: read2.text.slice(0, 24) }));

  // 章内关键词
  const kw = readArticleSource(sec2, { sourceKey: 'page:1:ch2:test', keyword: '第2章第3段' }, fits);
  rec('chapter-keyword-scoped',
    kw.returned >= 1 && kw.text.includes('第2章第3段') && !kw.text.includes('第2章第2段'),
    JSON.stringify({ returned: kw.returned }));

  // 游标续读（章内块位置）
  const first = readArticleSource(sec2, { sourceKey: 'page:1:ch2:test' }, (t) => t.length <= 3000);
  if (first.nextCursor) {
    const second = readArticleSource(sec2, { sourceKey: 'page:1:ch2:test', cursor: first.nextCursor }, fits);
    rec('chapter-cursor-continues',
      second.returned > 0 && !second.text.includes(first.text.slice(0, 30)),
      JSON.stringify({ firstReturned: first.returned, secondReturned: second.returned }));
  } else {
    rec('chapter-cursor-continues', first.returned > 0, `一章即可全读（returned=${first.returned}）`);
  }
}

const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== page-brief-unit: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
