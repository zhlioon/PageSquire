// 页面正文记录合并（R2/R9）纯函数单测：collectSources 的 pageStore 合并、旧数据回退、
// 选中文字条目分离、长文计账。不访问浏览器、不调用模型。
//  - 记录优先：pageStore[key] 存在 → 条目 text/chars/truncated 取记录（mode=page）
//  - 旧会话回退：无记录 → 条目取消息上的 stamp.text（≤12k，R9 兼容）
//  - 选区分离：页面条目 + 最近一次框选单列为 `${urlKey}#selection`（mode=selection）；
//    只有框选、无页面记录也无整页提问的 URL 维持旧行为（条目即选区，key 不加后缀）
//  - 长文（>20000）恒进入上下文、按简介字符数（3500）计账；短文按全文计入 36000 预算
//  - failed 条目不进上下文但保留展示
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..', '..');
const rootNorm = root.replace(/\\/g, '/');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'lib', 'context.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'page-store-unit-test.mjs'))
) {
  throw new Error(`项目根解析错误：${rootNorm}（应在项目检出目录的 qa/harness 下运行本套件）`);
}

const bundle = await build({
  stdin: {
    contents: `export { collectSources, normalizeSourceUrl } from './src/lib/context';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const { collectSources, normalizeSourceUrl } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

const URL_A = 'https://example.com/a?x=1';
const KEY_A = normalizeSourceUrl(URL_A);
const SHORT_TEXT = `短文正文 ${'甲'.repeat(100)}`;
const LONG_TEXT = `长文正文 ${'乙'.repeat(30000)}`;
const SEL_TEXT = '用户框选的一段文字内容';

/** 构造消息：stamp 可携带记录语义下的空正文（mode=page 新消息） */
function userMsg(stamp, ts) {
  return { role: 'user', content: `问题 ${ts}`, ts, stamp };
}

// ---------- 1. 记录优先 + 旧数据回退 ----------
{
  const stampNew = { title: '页面A', url: URL_A, mode: 'page', chars: 30100, truncated: false, text: '' };
  const stampOld = { title: '旧页面A', url: URL_A, mode: 'page', chars: 5000, truncated: false, text: SHORT_TEXT };
  const pageRec = {
    url: URL_A, key: KEY_A, title: '页面A（记录）', text: LONG_TEXT, chars: 30100, truncated: false,
    capturedAt: 100, lead: '页面导语内容完整', leadSource: 'jsonld', leadInBody: false,
  };

  const withRecord = collectSources([userMsg(stampNew, 200)], [], undefined, Infinity, [], { [KEY_A]: pageRec });
  const page = withRecord.find((s) => s.key === KEY_A);
  rec('record-priority-over-stamp',
    !!page && page.mode === 'page' && page.text === LONG_TEXT && page.chars === 30100 && !!page.pageSource,
    JSON.stringify({ mode: page?.mode, textLen: page?.text.length, hasSource: !!page?.pageSource }));

  const legacy = collectSources([userMsg(stampOld, 200)], [], undefined, Infinity, [], {});
  const legacyPage = legacy.find((s) => s.key === KEY_A);
  rec('legacy-fallback-to-stamp-text',
    !!legacyPage && legacyPage.text === SHORT_TEXT && legacyPage.chars === 5000 && !legacyPage.pageSource,
    JSON.stringify({ textLen: legacyPage?.text.length }));
}

// ---------- 2. 选区分离 ----------
{
  const pageRec = { url: URL_A, key: KEY_A, title: '页面A', text: LONG_TEXT, chars: 30001, truncated: false, capturedAt: 100 };
  const pageStamp = { title: '页面A', url: URL_A, mode: 'page', chars: 30001, truncated: false, text: '' };
  const selStamp = { title: '页面A', url: URL_A, mode: 'selection', chars: SEL_TEXT.length, truncated: false, text: SEL_TEXT };

  const both = collectSources([
    userMsg(pageStamp, 100),
    userMsg(selStamp, 200),
  ], [], undefined, Infinity, [], { [KEY_A]: pageRec });
  const pageEntry = both.find((s) => s.key === KEY_A);
  const selEntry = both.find((s) => s.key === `${KEY_A}#selection`);
  rec('selection-separated-entry',
    !!pageEntry && pageEntry.mode === 'page' && pageEntry.text === LONG_TEXT
      && !!selEntry && selEntry.mode === 'selection' && selEntry.text === SEL_TEXT,
    JSON.stringify({ pageMode: pageEntry?.mode, selKey: selEntry?.key, selText: selEntry?.text?.slice(0, 10) }));

  // 只有选区、无页面记录也无整页提问 → 旧行为：条目即选区（key 不加后缀）
  const selOnly = collectSources([userMsg(selStamp, 100)], [], undefined, Infinity, [], {});
  const selOnlyEntry = selOnly.find((s) => s.text === SEL_TEXT);
  rec('selection-only-legacy-entry',
    selOnly.length === 1 && !!selOnlyEntry && selOnlyEntry.key === KEY_A && selOnlyEntry.mode === 'selection',
    JSON.stringify({ keys: selOnly.map((s) => s.key) }));
}

// ---------- 3. 长文计账与预算 ----------
{
  const longRecord = { url: URL_A, key: KEY_A, title: '长文页', text: LONG_TEXT, chars: 30001, truncated: false, capturedAt: 100 };
  const longStamp = { title: '长文页', url: URL_A, mode: 'page', chars: 30001, truncated: false, text: '' };
  const urlB = 'https://example.com/b';
  const keyB = normalizeSourceUrl(urlB);
  const shortB = '丙'.repeat(20000); // 短文（≤20000），恰好占满剩余预算的对手条目
  const stampB = { title: '短文页B', url: urlB, mode: 'page', chars: shortB.length, truncated: false, text: shortB };

  // 长文条目：恒 included、long 标记；预算只按简介（≤3500）计账 → 20000 字符的短文条目仍能进入
  const entries = collectSources([
    userMsg(longStamp, 100),
    userMsg(stampB, 200),
  ], [], undefined, 36000, [], { [KEY_A]: longRecord });
  const longEntry = entries.find((s) => s.key === KEY_A);
  const shortEntry = entries.find((s) => s.key === keyB);
  rec('long-entry-included-with-brief-accounting',
    !!longEntry && longEntry.long === true && longEntry.included === true
      && !!shortEntry && shortEntry.included === true,
    JSON.stringify({ long: longEntry?.long, longIncluded: longEntry?.included, shortIncluded: shortEntry?.included }));

  // 短文条目仍按全文预算：两条 20000 短文 + 字幕外的其它开销 → 第二条按 36000 预算挤出
  const urlC = 'https://example.com/c';
  const keyC = normalizeSourceUrl(urlC);
  const stampC = { title: '短文页C', url: urlC, mode: 'page', chars: shortB.length, truncated: false, text: '丁'.repeat(20000) };
  const twoShort = collectSources([userMsg(stampB, 100), userMsg(stampC, 200)], [], undefined, 36000, []);
  const evicted = twoShort.find((s) => s.excludeReason === 'over-budget');
  rec('short-entries-budget-eviction-unchanged',
    twoShort.filter((s) => s.included).length === 1 && !!evicted && (evicted.key === keyB || evicted.key === keyC),
    JSON.stringify({ included: twoShort.filter((s) => s.included).map((s) => s.key), evicted: evicted?.key }));
}

// ---------- 4. failed 条目 + 旧截断语义 ----------
{
  const failedStamp = { title: '失败页', url: 'https://example.com/f', mode: 'failed', chars: 0, truncated: false, text: '' };
  const legacyTruncated = { title: '旧截断页', url: 'https://example.com/t', mode: 'page', chars: 13000, truncated: true, text: `旧正文${'戊'.repeat(12000)}\n\n[正文已截断，原文共 13000 字符]` };
  const entries = collectSources([userMsg(failedStamp, 100), userMsg(legacyTruncated, 200)], [], undefined, Infinity, [], {});
  const failed = entries.find((s) => s.url === 'https://example.com/f');
  const legacy = entries.find((s) => s.url === 'https://example.com/t');
  rec('failed-and-legacy-truncated-kept',
    !!failed && failed.included === false && failed.excludeReason === 'failed'
      && !!legacy && legacy.included === true && legacy.truncated === true && legacy.long !== true,
    JSON.stringify({ failedReason: failed?.excludeReason, legacyTruncated: legacy?.truncated, legacyLong: legacy?.long }));
}

const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== page-store-unit: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
