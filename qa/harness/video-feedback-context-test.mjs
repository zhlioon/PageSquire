// 观众反馈进入真实上下文预算与会话写入路径，使用独立内存存储。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const require = createRequire(path.join(root, 'package.json'));
const { build } = require('esbuild');

const bundle = await build({
  stdin: {
    contents: `export { buildLlmMessages } from './src/background/chat';
export { collectSources } from './src/lib/context';
export { videoFeedbackCatalog, readVideoFeedbackSource } from './src/lib/chat-sources';
export * as sessions from './src/lib/sessions';
export * as storage from './src/shared/storage';`,
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
});
const { buildLlmMessages, collectSources, videoFeedbackCatalog, readVideoFeedbackSource, sessions, storage } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);
const records = new Map();
globalThis.chrome = { storage: { local: {
  async get(keys) {
    const wanted = keys == null ? [...records.keys()] : typeof keys === 'string' ? [keys] : keys;
    return Object.fromEntries(wanted.filter(key => records.has(key)).map(key => [key, structuredClone(records.get(key))]));
  },
  async set(values) { for (const [key, value] of Object.entries(values)) records.set(key, structuredClone(value)); },
  async remove(keys) { for (const key of typeof keys === 'string' ? [keys] : keys) records.delete(key); },
} } };

const url = 'https://www.bilibili.com/video/BV040qa';
const snapshot = (key = 'comments:40:mixed') => ({
  key, kind: 'comments', title: '验证视频', url, bvid: 'BV040qa', aid: 40, cid: 41, page: 1,
  fetchedAt: 2, requestedCount: 100, readCount: 100, scannedCount: 100, matchedCount: 100,
  sampled: true, truncated: true, complete: false, coverage: '累计去重读取100条，样本上限20条',
  records: Array.from({ length: 100 }, (_, index) => ({ id: String(index), text: `原文${index}`, author: '公开昵称', likes: index })),
  warnings: [], comments: { order: 'mixed', hot: { offset: 'h1', done: false, buffer: [] }, time: { offset: 't1', done: false, buffer: [] }, seenIds: ['0'] },
});
let passed = 0;
async function test(name, body) {
  await body();
  passed++;
  console.log(`PASS ${name}`);
}

await test('0.5.0 目录按需模式：system 提供反馈目录且不自动重发全文或作者名，collectSources 仍提供最多20条样本', () => {
  const data = snapshot();
  const session = { messages: [{ role: 'user', content: '大家怎么看', ts: 1, stamp: { title: '视频', url, text: '网页正文' } }], videoFeedback: [data] };
  const sources = collectSources(session.messages, [], undefined, undefined, session.videoFeedback);
  const messages = buildLlmMessages(session);
  const system = messages[0].content;
  assert.equal(sources[0].feedback, data);
  assert.equal(sources[0].mode, 'comments');
  assert.equal((sources[0].text.match(/\[评论 /g) ?? []).length, 20);
  assert(system.includes('【资料目录】'), 'system 应提供资料目录');
  assert(system.includes('BV040qa / 视频评论') && system.includes('已存 100 条原文'), '目录应列出已存评论摘要');
  assert(!system.includes('原文0'), '0.5.0 目录模式下旧评论原文不得自动重发进 system');
  assert(!system.includes('公开昵称'), '默认不得把作者昵称传入模型');
});

await test('反馈摘要受预算限制，排除来源不会错误传入模型', () => {
  const sources = collectSources([], [], undefined, 1, [snapshot()]);
  assert.equal(sources[0].included, false);
  assert.equal(sources[0].excludeReason, 'over-budget');
  assert.equal(sources[0].feedback.readCount, 100);
});

await test('并发消息写入与反馈持久化均保留，替换同来源保留新游标', async () => {
  records.set('ps.sessions', ['s']);
  records.set('ps.s.s', { id: 's', title: '会话', messages: [], createdAt: 1, updatedAt: 1 });
  await Promise.all([
    sessions.appendMessage('s', { role: 'user', content: '并发新问题', ts: 2 }),
    sessions.setSessionVideoFeedback('s', snapshot()),
  ]);
  const source = snapshot();
  source.comments.hot.offset = 'h2';
  await sessions.setSessionVideoFeedback('s', source);
  const result = await sessions.getSession('s');
  // 路 C：快照在独立键 ps.fb.<id>，会话记录里不再有
  const feedback = await storage.getSessionFeedback('s');
  assert.equal(result.messages[0].content, '并发新问题');
  assert.equal(result.videoFeedback, undefined);
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].comments.hot.offset, 'h2');
});

await test('快照份数不再截为 4 份（路C），且不复活已删除会话', async () => {
  records.delete('ps.fb.s'); // 独立键清场：上一用例已写入 1 份，份数断言从零起算
  for (let i = 0; i < 6; i++) await sessions.setSessionVideoFeedback('s', snapshot(`comments:${i}:mixed`));
  const feedback = await storage.getSessionFeedback('s');
  assert.equal(feedback.length, 6);
  assert.equal(feedback[0].key, 'comments:0:mixed');
  assert.equal(feedback.at(-1).key, 'comments:5:mixed');
  records.delete('ps.s.s');
  assert.equal(await sessions.setSessionVideoFeedback('s', snapshot()), null);
  assert(!records.has('ps.s.s'));
});

await test('目录行带视频总数（有则带、无则不带），complete 且未截断时不再标注可读范围有限', () => {
  const withTotals = snapshot();
  withTotals.totals = { comments: 590, danmaku: 1613 };
  assert(videoFeedbackCatalog(withTotals).includes('，视频共 590 条评论（含楼中楼）'));
  const danmakuSnapshot = snapshot();
  danmakuSnapshot.kind = 'danmaku';
  danmakuSnapshot.totals = { danmaku: 1613 };
  assert(videoFeedbackCatalog(danmakuSnapshot).includes('，视频共 1613 条弹幕'));
  const withoutTotals = snapshot();
  delete withoutTotals.totals;
  assert(!videoFeedbackCatalog(withoutTotals).includes('视频共'));
  const doneSource = snapshot();
  doneSource.sampled = false;
  doneSource.truncated = false;
  doneSource.complete = true;
  const doneLine = videoFeedbackCatalog(doneSource);
  assert(!doneLine.includes('可读范围和已存原文有限'));
  assert.equal(readVideoFeedbackSource(doneSource, {}, () => true).partialSource, false);
  const keptLimited = snapshot();
  keptLimited.sampled = false;
  keptLimited.complete = true;
  assert(videoFeedbackCatalog(keptLimited).includes('可读范围和已存原文有限'));
});

console.log(`RESULT ${passed}/${passed} PASS`);
