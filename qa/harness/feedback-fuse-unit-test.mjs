// 弹幕评论留存保险丝与资料目录条数上限单测（路C 第三笔）：
//  快照不再截成 4 份；会话级保险丝（40 份 / 累计 100,000 条）从最早丢起、未读完的读全快照
//  永不丢、触发时 warnings 里的数字是实际值；FULL_RETENTION_LIMITS 用新数值；
//  资料目录未读完读全快照全列、合计最多 8 行＋1 行汇总、单行文字逐字不变。
// 纯 Node + chrome.storage.local 内存 mock，写法同 session-materials-unit-test.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..', '..');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'lib', 'sessions.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'feedback-fuse-unit-test.mjs'))
) {
  throw new Error(`项目根解析错误：${root.replace(/\\/g, '/')}（应在项目检出目录的 qa/harness 下运行本套件）`);
}

const saved = new Map();
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        const list = keys == null ? [...saved.keys()] : typeof keys === 'string' ? [keys] : keys;
        return Object.fromEntries(list.filter((key) => saved.has(key)).map((key) => [key, structuredClone(saved.get(key))]));
      },
      async set(values) {
        for (const [key, value] of Object.entries(values)) saved.set(key, structuredClone(value));
      },
      async remove(keys) {
        for (const key of typeof keys === 'string' ? [keys] : keys) saved.delete(key);
      },
    },
  },
};

const bundle = await build({
  stdin: {
    contents: `export { setSessionVideoFeedback } from './src/lib/sessions';
export { getSessionFeedback } from './src/shared/storage';
export { capRetainedRecords } from './src/lib/feedback-full-read';
export { FULL_RETENTION_LIMITS } from './src/lib/bili-feedback-full';
export { buildLlmMessages } from './src/background/chat';
export { videoFeedbackCatalog } from './src/lib/chat-sources';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const {
  setSessionVideoFeedback, getSessionFeedback, FULL_RETENTION_LIMITS, capRetainedRecords,
  buildLlmMessages, videoFeedbackCatalog,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

const makeSnapshot = (key, recordCount = 1, over = {}) => ({
  key, kind: 'comments', title: `视频 ${key}`, url: 'https://www.bilibili.com/video/BVfuse', bvid: 'BVfuse',
  aid: 9, cid: 9, page: 1, fetchedAt: 1, requestedCount: 100, readCount: recordCount, scannedCount: recordCount,
  matchedCount: recordCount, sampled: false, truncated: false, complete: true,
  coverage: '覆盖说明', warnings: [],
  records: Array.from({ length: recordCount }, (_, i) => ({ id: `${key}#${i}`, text: `原文 ${i}` })),
  ...over,
});
const seedSession = (id) => {
  saved.clear();
  saved.set('ps.sessions', [id]);
  saved.set(`ps.s.${id}`, { id, title: '保险丝会话', messages: [], createdAt: 1, updatedAt: 1 });
};

// ---------- 0. 新保险丝数值 ----------
rec('full-retention-limits-new-values',
  FULL_RETENTION_LIMITS.records === 50_000 && FULL_RETENTION_LIMITS.chars === 10_000_000,
  JSON.stringify(FULL_RETENTION_LIMITS));
{
  // capRetainedRecords 本身语义不变（保留末尾放得下的），新数值经调用方传入——这里验证函数行为
  const ordered = Array.from({ length: 6 }, (_, i) => ({ id: String(i), text: '字'.repeat(10) }));
  const capped = capRetainedRecords(ordered, { records: 4, chars: 10_000 });
  rec('cap-retained-records-keeps-tail', capped.records.length === 4 && capped.records[0].id === '2' && capped.dropped === 2,
    JSON.stringify({ kept: capped.records.map((r) => r.id), dropped: capped.dropped }));
}

// ---------- 1. 快照不再截成 4 份 ----------
{
  seedSession('f1');
  for (let i = 0; i < 7; i++) await setSessionVideoFeedback('f1', makeSnapshot(`comments:${i}:mixed`, 1));
  const fb = await getSessionFeedback('f1');
  rec('snapshots-not-capped-at-four',
    fb.length === 7 && fb[0].key === 'comments:0:mixed' && fb[6].key === 'comments:6:mixed',
    JSON.stringify({ len: fb.length }));
}

// ---------- 2. 会话级保险丝：快照份数超过 40 → 从最早丢起，说明数字为实际值 ----------
{
  seedSession('f2');
  for (let i = 0; i < 42; i++) await setSessionVideoFeedback('f2', makeSnapshot(`comments:${i}:mixed`, 1));
  const fb = await getSessionFeedback('f2');
  const newest = fb.at(-1);
  // 触顶后每次保存各丢 1 份：最终列表 40 份、最旧保留下标 2；两份被丢快照的痕迹见次新快照的同款说明
  rec('session-fuse-drops-oldest-snapshots',
    fb.length === 40 && fb[0].key === 'comments:2:mixed' && fb[39].key === 'comments:41:mixed',
    JSON.stringify({ len: fb.length, first: fb[0]?.key }));
  // 触发时说明文案里的数字是实际值：本次保存实际丢弃 1 份，上限写实际保险丝值（40 份 / 100000 条）
  rec('fuse-warning-states-actual-count',
    !!newest && newest.warnings.some((text) => text.includes('最早的 1 份读取快照已丢弃') && text.includes('（40 份或累计 100000 条原文）'))
      && fb.at(-2).warnings.some((text) => text.includes('最早的 1 份读取快照已丢弃')),
    JSON.stringify({ newest: newest?.warnings, prev: fb.at(-2)?.warnings }));
}

// ---------- 3. 会话级保险丝：累计原文条数超 100,000 → 丢最早快照 ----------
{
  seedSession('f3');
  await setSessionVideoFeedback('f3', makeSnapshot('comments:old:mixed', 25_000));
  for (let i = 1; i <= 4; i++) await setSessionVideoFeedback('f3', makeSnapshot(`comments:new${i}:mixed`, 25_000));
  const fb = await getSessionFeedback('f3');
  const total = fb.reduce((sum, s) => sum + s.records.length, 0);
  rec('session-fuse-record-total-caps-at-100k',
    fb.length === 4 && total === 100_000 && !fb.some((s) => s.key === 'comments:old:mixed'),
    JSON.stringify({ len: fb.length, total, first: fb[0]?.key }));
  rec('fuse-record-warning-actual',
    fb.at(-1).warnings.some((text) => text.includes('最早的 1 份读取快照已丢弃')),
    JSON.stringify(fb.at(-1).warnings));
}

// ---------- 4. 未读完的读全快照永不丢 ----------
{
  seedSession('f4');
  const unfinished = makeSnapshot('danmaku-full:9', 30_000, {
    kind: 'danmaku', complete: false,
    full: { totalUnits: 100, nextUnit: 5, doneUnits: [1, 2, 3, 4], failedUnits: [], blockedUnits: [], throttled: false, batches: 1, notes: [], readCount: 30_000 },
  });
  await setSessionVideoFeedback('f4', unfinished);
  // 继续堆 40+ 份新快照把份数与记录数都顶爆
  for (let i = 0; i < 41; i++) await setSessionVideoFeedback('f4', makeSnapshot(`comments:${i}:mixed`, 2_000));
  const fb = await getSessionFeedback('f4');
  const keptUnfinished = fb.find((s) => s.key === 'danmaku-full:9');
  const total = fb.reduce((sum, s) => sum + s.records.length, 0);
  rec('unfinished-full-read-never-dropped',
    !!keptUnfinished && keptUnfinished.complete === false && !!keptUnfinished.full,
    JSON.stringify({ kept: !!keptUnfinished, len: fb.length, total }));
  // 保险丝仍然生效：普通快照被裁到上限内（未读完快照额外保留）
  rec('fuse-still-caps-with-protected',
    fb.length <= 41 && total <= 130_000,
    JSON.stringify({ len: fb.length, total }));
}

// ---------- 5. 资料目录：未读完读全全列、合计 ≤8 行＋1 行汇总、单行逐字不变 ----------
{
  const snap12 = Array.from({ length: 12 }, (_, i) => makeSnapshot(`comments:${i}:mixed`, 1));
  const sess = { messages: [], pinnedSources: [], videoFeedback: snap12 };
  const system = buildLlmMessages(sess)[0].content;
  const dirStart = system.indexOf('【资料目录】');
  const dir = system.slice(dirStart);
  const rows = dir.split('\n').slice(1);
  const feedbackRows = rows.filter((line) => line.includes('BVfuse / 视频评论'));
  const summaryRows = rows.filter((line) => line.startsWith('另有 '));
  rec('catalog-capped-8-plus-summary',
    feedbackRows.length === 8 && summaryRows.length === 1
      && summaryRows[0] === '另有 4 次更早的弹幕或评论读取未在此列出；需要其中的原文时可重新调用 read_video_feedback 读取。'
      && rows.indexOf(summaryRows[0]) > rows.indexOf(feedbackRows.at(-1)),
    JSON.stringify({ feedbackRows: feedbackRows.length, summary: summaryRows }));
  // 列出来的是新的在前
  rec('catalog-newest-first',
    feedbackRows[0].includes('comments:11') && feedbackRows.at(-1).includes('comments:4'),
    JSON.stringify(feedbackRows.map((line) => /视频 (.+?)（/.exec(line)?.[1])));
  // 单行文字逐字不变
  const newestListed = snap12[11];
  rec('catalog-row-text-unchanged', feedbackRows[0] === videoFeedbackCatalog(newestListed), '目录行应等于 videoFeedbackCatalog 原文');
}
{
  // 3 份未读完的读全快照 + 9 份普通快照：3 行必须都在、合计 ≤8、有汇总
  const unfinished = (i) => makeSnapshot(`danmaku-full:${i}`, 1, {
    kind: 'danmaku', complete: false,
    full: { totalUnits: 10, nextUnit: 2, doneUnits: [1], failedUnits: [], blockedUnits: [], throttled: false, batches: 1, notes: [], readCount: 1 },
  });
  const list = [unfinished('a'), unfinished('b'), makeSnapshot('comments:1:mixed', 1), unfinished('c')];
  for (let i = 2; i <= 9; i++) list.push(makeSnapshot(`comments:${i}:mixed`, 1));
  const sess = { messages: [], pinnedSources: [], videoFeedback: list };
  const system = buildLlmMessages(sess)[0].content;
  const dir = system.slice(system.indexOf('【资料目录】'));
  const rows = dir.split('\n').slice(1);
  const fullRows = rows.filter((line) => /BVfuse \/ P\d 弹幕/.test(line) && line.includes('读全未完成'));
  const feedbackRows = rows.filter((line) => line.includes('BVfuse /'));
  const summaryRows = rows.filter((line) => line.startsWith('另有 '));
  rec('catalog-unfinished-fulls-all-listed',
    fullRows.length === 3 && feedbackRows.length === 8 && summaryRows.length === 1
      && summaryRows[0] === '另有 4 次更早的弹幕或评论读取未在此列出；需要其中的原文时可重新调用 read_video_feedback 读取。',
    JSON.stringify({ fullRows: fullRows.length, feedbackRows: feedbackRows.length, summary: summaryRows[0] }));
}

const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== feedback-fuse-unit: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
