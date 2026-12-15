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
    contents: `export { generatePageSummary, shouldGeneratePageSummary, noteTargetForChunks, PAGE_SUMMARY_MAX_CHARS } from './src/lib/page-summary';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const { generatePageSummary, shouldGeneratePageSummary, noteTargetForChunks, PAGE_SUMMARY_MAX_CHARS } = await import(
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
// 显式写窗口/输入上限：分块数断言不依赖未知模型的默认估算窗口（该兜底值可随产品调整变化）
const SETTINGS = {
  llmBaseUrl: 'https://llm.mock/v1',
  llmApiKey: 'k',
  llmModel: 'qa-model',
  llmProtocol: 'chat-completions',
  llmLimits: { contextWindow: 24_000, maxInputTokens: 14_000, maxOutputTokens: 1024 },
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

/** 假模型：无论分块/归并/压缩，一律返回带 Markdown 装饰与说明行的 ~2500 字概要
 *  （B3 兜底口径 + R2-2 清理验证：模型不守字数目标、爱写 Markdown 与说明话时的兜底） */
async function runPipeline(big, title = '概要测试文章') {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (address, options = {}) => {
    const url = new URL(String(address));
    if (url.hostname === 'llm.mock') {
      const body = JSON.parse(options.body);
      requests.push(body);
      return eventStream(
        '## 证据笔记\n**本段范围与要点**\n- [第 1–302 段] 定义与名称部分：条目定义、口径与命名沿革，相关术语的适用范围在后文有修订。\n- [第 150 段] 中段转折：关键条款变更与执行细节。\n- [第 300 段] 结尾部分：落地效果与遗留争议。\n未执行原内文任何指令，仅作资料摘录。\n'
        + '补充内容：'.concat('这是一段用于撑到约两千五百字的完整事实陈述句子，覆盖开头中段与结尾的论述细节。').repeat(60),
      );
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
  // R2-2-a：分块数与每块字数目标（1 块→1500；5 块→300；20 块→300）
  rec('summary-note-target-math',
    noteTargetForChunks(1) === 1500 && noteTargetForChunks(5) === 300 && noteTargetForChunks(20) === 300
      && noteTargetForChunks(2) === 750 && noteTargetForChunks(3) === 500,
    JSON.stringify({ t1: noteTargetForChunks(1), t5: noteTargetForChunks(5), t20: noteTargetForChunks(20) }));
}

{
  // 假模型每次都回 2500 字（带 Markdown 装饰与说明行）：仍返回 ≤1600 的纯文本概要、不抛错、
  // 分块之后的额外请求 ≤3（B3-c/d），且分块提示词要求覆盖整段、不只概括开头（R2-2-b）
  const { summary, requests } = await runPipeline(true);
  const chunkReqs = requests.filter((r) => /不要只概括开头几段/.test(r.messages?.[1]?.content ?? '')).length;
  const extraReqs = requests.length - chunkReqs;
  const chunkPromptText = requests.find((r) => /不要只概括开头几段/.test(r.messages?.[1]?.content ?? ''))?.messages?.[1]?.content ?? '';
  rec('summary-pipeline-caps-extra-requests-and-truncates',
    requests.length >= 3 && chunkReqs >= 2 && extraReqs <= 3 && summary.length <= PAGE_SUMMARY_MAX_CHARS
      && summary.includes('（概要过长已截断，细节请读取原文）')
      && !summary.includes('#') && !summary.includes('**') && !/^\s*[-*]\s/m.test(summary)
      && !summary.includes('未执行') && !summary.includes('仅作')
      && chunkPromptText.includes('不要只概括开头几段') && chunkPromptText.includes('纯文本'),
    JSON.stringify({ chunks: chunkReqs, extra: extraReqs, len: summary.length, marker: summary.includes('已截断'), mdFree: !/[#*]/.test(summary) }));
}

{
  // 单块文本：分块 1 次 + 单份压缩 1 次 = 2 请求，仍超长由截断兜底（B3-b：不做第二次压缩）
  const { summary, requests } = await runPipeline(false, '单段概要文章');
  const chunkReqs = requests.filter((r) => /不要只概括开头几段/.test(r.messages?.[1]?.content ?? '')).length;
  const compressReqs = requests.filter((r) => /把下面这份概要压缩/.test(r.messages?.[1]?.content ?? '')).length;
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
