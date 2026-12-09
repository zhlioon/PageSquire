// 使用固定夹具验证资料读取，不访问 B 站、不调用模型。
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `export * from './src/lib/chat-sources';
export { getVideoInfo } from './src/lib/bilibili';`,
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
});
const {
  createSubtitleSource, getVideoInfo, readSubtitleSource, readVideoFeedbackSource,
  subtitleMatchesPage, subtitleSourceCatalog, videoFeedbackCatalog,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const bvid = 'BV1tew5zVEDf';
const url = `https://www.bilibili.com/video/${bvid}/?p=2`;
const subtitle = {
  url, bvid, page: 2, cid: 2, title: '模拟长视频', lang: '中文', durationSec: 25200,
  lines: Array.from({ length: 5000 }, (_, index) => ({
    from: index * 5, to: index * 5 + 4, content: `原文 ${index}。`,
  })),
};
const track = createSubtitleSource({ ...subtitle, lines: [...subtitle.lines].reverse() });

assert.equal(track.lines, 5000);
assert.equal(track.chars, track.text.length);
assert(track.chars > 20_000);
assert(track.text.endsWith('原文 4999。'));
assert(subtitleMatchesPage(track, bvid, 2));
assert(!subtitleMatchesPage(track, bvid, 1));
assert.match(subtitleSourceCatalog(track), /P2.*5000 条字幕/);
const full = readSubtitleSource(track, {}, text => text.length <= track.text.length);
assert.equal(full.text, track.text);
assert.equal(full.returned, 5000);
assert.equal(full.nextCursor, undefined);

let cursor;
const batches = [];
do {
  const read = readSubtitleSource(track, { cursor }, text => text.length <= 3000);
  assert(read.text.length <= 3000);
  assert(read.returned > 0);
  assert(!cursor || cursor !== read.nextCursor);
  batches.push(read.text);
  cursor = read.nextCursor;
} while (cursor && batches.length < 5000);
assert(batches.length > 1);
assert.equal(batches.join('\n'), track.text);

const targeted = readSubtitleSource(track, { startSec: 24980, endSec: 25000, keyword: '4999' }, () => true);
assert.equal(targeted.returned, 1);
assert.equal(targeted.fromSec, 24995);
assert.equal(targeted.toSec, 24999);
assert.match(targeted.text, /原文 4999。/);
const impossible = readSubtitleSource(track, {}, () => false);
assert.equal(impossible.returned, 0);
assert.equal(impossible.nextCursor, undefined);
assert.match(impossible.reason, /超出本次剩余输入预算/);
const cursorFromOtherQuery = readSubtitleSource(track, {}, text => text.length <= 100).nextCursor;
assert(cursorFromOtherQuery);
assert.match(readSubtitleSource(track, { cursor: cursorFromOtherQuery, keyword: '4999' }, () => true).reason, /不符/);

const legacy = { ...track, cueIndex: undefined, page: undefined, text: track.text.slice(0, 20_000), truncated: true };
assert(subtitleMatchesPage(legacy, bvid, 2));
assert.match(subtitleSourceCatalog(legacy), /旧缓存只有部分原文/);
assert.deepEqual(readSubtitleSource(legacy, { startSec: 24980 }, () => true), {
  text: '', total: 0, returned: 0, partialSource: true,
});

const snapshot = {
  key: 'comments:55:hot', kind: 'comments', title: '测试评论', url, bvid, aid: 55, cid: 2, page: 2,
  fetchedAt: 1, matchedCount: 2, sampled: false, truncated: false, complete: true,
  records: [{ id: '1', text: '讨论甲', author: '公开昵称' }, { id: '2', text: '讨论乙', author: '公开昵称' }],
};
assert.match(videoFeedbackCatalog(snapshot), /视频评论.*2 条原文/);
const firstComment = readVideoFeedbackSource(snapshot, {}, text => !text.includes('\n\n'));
assert.equal(firstComment.returned, 1);
assert.match(firstComment.text, /讨论甲/);
assert.doesNotMatch(firstComment.text, /公开昵称/);
const secondComment = readVideoFeedbackSource(snapshot, { cursor: firstComment.nextCursor }, () => true);
assert.equal(secondComment.returned, 1);
assert.match(secondComment.text, /讨论乙/);
assert.equal(secondComment.nextCursor, undefined);

const originalFetch = globalThis.fetch;
try {
  let data = { bvid, cid: 1, duration: 100, pages: [{ page: 1, cid: 1, duration: 60 }, { page: 2, cid: 2, duration: 40 }] };
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 0, data }));
  assert.equal((await getVideoInfo({ bvid }, 2)).cid, 2);
  assert.equal((await getVideoInfo({ bvid }, 2)).durationSec, 40);
  await assert.rejects(getVideoInfo({ bvid }, 3), /第 3 分 P/);
  data = { bvid, cid: 1, duration: 100 };
  assert.equal((await getVideoInfo({ bvid }, 1)).durationSec, 100);
  await assert.rejects(getVideoInfo({ bvid }, 2), /第 2 分 P/);
} finally {
  globalThis.fetch = originalFetch;
}

console.log('PASS 完整字幕缓存、预算分页与末尾覆盖、定位与搜索、游标绑定、旧数据及独立分 P');
