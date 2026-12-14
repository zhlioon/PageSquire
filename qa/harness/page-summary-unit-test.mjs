// 模型概要单测（R7）：shouldGeneratePageSummary 状态机/节流/僵死重启，
// generatePageSummary 真实管线（分段 → runSummarize → 超长归并，streamChat 走 mock SSE fetch）。
// 纯 Node，不访问浏览器、不访问真实模型。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..', '..');
const rootNorm = root.replace(/\\/g, '/');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'lib', 'page-summary.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'page-summary-unit-test.mjs'))
) {
  throw new Error(`项目根解析错误：${rootNorm}（应在项目检出目录的 qa/harness 下运行本套件）`);
}

const bundle = await build({
  stdin: {
    contents: `export { generatePageSummary, shouldGeneratePageSummary, PAGE_SUMMARY_MAX_CHARS } from './src/lib/page-summary';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const { generatePageSummary, shouldGeneratePageSummary, PAGE_SUMMARY_MAX_CHARS } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

// ---------- 1. 状态机：节流 / 僵死重启 / 终态不再生成 ----------
{
  const now = 1_000_000;
  const cases = [
    [{}, true, 'idle 可生成'],
    [{ outline: ['x'] }, false, '有章节不需要'],
    [{ summary: { text: 's', at: 1 } }, false, '已有概要复用'],
    [{ summaryState: 'ready' }, false, 'ready 不再生成'],
    [{ summaryState: 'pending', summaryStartedAt: now - 1000 }, false, 'pending 新鲜不重启'],
    [{ summaryState: 'pending', summaryStartedAt: now - 6 * 60_000 }, true, 'pending 僵死可重启'],
    [{ summaryState: 'failed', summaryFailedAt: now - 60_000 }, false, 'failed 节流窗内不重试'],
    [{ summaryState: 'failed', summaryFailedAt: now - 11 * 60_000 }, true, 'failed 过窗可重试'],
  ];
  const bad = cases.filter(([input, expected]) => shouldGeneratePageSummary(input, now) !== expected);
  rec('summary-state-machine', bad.length === 0, JSON.stringify({ checked: cases.length, bad: bad.length }));
}

// ---------- 2. 生成管线：分段 → 笔记 → （必要时）归并 ----------
const SETTINGS = {
  llmBaseUrl: 'https://llm.mock/v1',
  llmApiKey: 'k',
  llmModel: 'qa-model',
  llmProtocol: 'chat-completions',
  restPort: 27123, restApiKey: '', noteDir: '', sessionRetentionDays: 30,
  autoExpand: false, sessionPerTab: true, archiveRawSubtitle: false,
  transcribePromptOverride: '', taskNotifications: false, obsidianVaultName: '',
};

function eventStream(text) {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  return new Response(payload, { headers: { 'content-type': 'text/event-stream' } });
}

/** 构造长文：big=true → 3 段各 ~8.4k 字（多块分段）；false → 单段 ~3k 字（一段装下） */
function makeText(big) {
  const parts = [];
  const sections = big ? 3 : 1;
  for (let i = 1; i <= sections; i++) {
    parts.push(`第${i}部分标题行`);
    parts.push(`第${i}部分内容：${'这是一段完整的事实陈述句子，用于填充概要生成的输入篇幅。'.repeat(big ? 280 : 100)}`);
  }
  return parts.join('\n\n');
}

/** 假模型：无论分块/归并/压缩，一律返回 ~2500 字概要（B3 验收口径：模型不守字数目标时的兜底） */
async function runPipeline(big, title = '概要测试文章') {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (address, options = {}) => {
    const url = new URL(String(address));
    if (url.hostname === 'llm.mock') {
      const body = JSON.parse(options.body);
      requests.push(body);
      return eventStream(`概要内容：本文分部分陈述了主题、论据与结论。${'析'.repeat(2480)}`);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const summary = await generatePageSummary(SETTINGS, title, makeText(big));
    return { summary, requests };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

{
  // 假模型每次都回 2500 字：仍返回 ≤1600 的概要、不抛错、分块之后的额外请求 ≤3（B3-c/d）
  const { summary, requests } = await runPipeline(true);
  const chunkReqs = requests.filter((r) => /证据笔记/.test(r.messages?.[1]?.content ?? '')).length;
  const extraReqs = requests.length - chunkReqs;
  rec('summary-pipeline-caps-extra-requests-and-truncates',
    requests.length >= 3 && extraReqs <= 3 && summary.length <= PAGE_SUMMARY_MAX_CHARS
      && summary.includes('（概要过长已截断，细节请读取原文）'),
    JSON.stringify({ chunks: chunkReqs, extra: extraReqs, len: summary.length, marker: summary.includes('已截断') }));
}

{
  // 单块文本：分块 1 次 + 单份压缩 1 次 = 2 请求，仍超长由截断兜底（B3-b：不做第二次压缩）
  const { summary, requests } = await runPipeline(false, '单段概要文章');
  const chunkReqs = requests.filter((r) => /证据笔记/.test(r.messages?.[1]?.content ?? '')).length;
  const compressReqs = requests.filter((r) => /压缩到不超过/.test(r.messages?.[1]?.content ?? '')).length;
  rec('summary-single-note-one-compress-then-truncate',
    chunkReqs === 1 && requests.length === 2 && compressReqs === 1 && summary.length <= PAGE_SUMMARY_MAX_CHARS
      && summary.includes('（概要过长已截断，细节请读取原文）'),
    JSON.stringify({ chunks: chunkReqs, compress: compressReqs, total: requests.length, len: summary.length }));
}

{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('server exploded', { status: 500 });
  try {
    await generatePageSummary(SETTINGS, '失败案例', makeText());
    rec('summary-pipeline-failure-throws', false, '未抛错');
  } catch (error) {
    rec('summary-pipeline-failure-throws', true, JSON.stringify({ message: String(error).slice(0, 60) }));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== page-summary-unit: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
