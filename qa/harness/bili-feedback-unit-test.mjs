// 定向回归。所有网络响应均来自本测试的确定性夹具，不读取用户数据。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const require = createRequire(path.join(root, 'package.json'));
const { build } = require('esbuild');
const scratch = path.join(root, '.scratch');
await fs.mkdir(scratch, { recursive: true });
const temporary = await fs.mkdtemp(path.join(scratch, 'bili-feedback-unit-'));
const originalFetch = globalThis.fetch;
let passed = 0;

async function check(name, run) {
  await run();
  passed++;
  console.log(`PASS ${name}`);
}

function integer(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(n & 127n);
    n >>= 7n;
    if (n) byte |= 128;
    bytes.push(byte);
  } while (n);
  return bytes;
}
const numberField = (field, value) => [...integer(field * 8), ...integer(value)];
const textField = (field, text) => {
  const bytes = [...new TextEncoder().encode(text)];
  return [...integer(field * 8 + 2), ...integer(bytes.length), ...bytes];
};
function dm(id, position, text, extras = []) {
  const bytes = [...numberField(1, id), ...numberField(2, Math.round(position * 1000)), ...numberField(3, 1),
    ...numberField(4, 25), ...numberField(5, 0xff0000), ...textField(6, 'anonymous-hash'),
    ...textField(7, text), ...numberField(8, 1700000000), ...extras];
  return [10, ...integer(bytes.length), ...bytes];
}
const packet = (rows) => new Uint8Array(rows.flat());
const json = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
const video = { aid: 100, bvid: 'BV1TEST', title: '测试视频', pages: [{ page: 1, cid: 200, duration: 900 }, { page: 2, cid: 201, duration: 600 }] };
const base = { ref: { bvid: 'BV1TEST', page: 1 }, url: 'https://www.bilibili.com/video/BV1TEST', title: '测试视频' };
function comment(id, text = `评论 ${id}`, replies = []) {
  return { rpid_str: String(id), content: { message: text }, member: { uname: `用户 ${id}` },
    ctime: 1700000000, like: Number(id) % 100, rcount: replies.length, replies, root: 0, parent: 0 };
}

try {
  for (const file of ['src/lib/bili-feedback.ts', 'src/lib/bili-feedback-proto.ts', 'src/shared/video-feedback.ts']) {
    await build({ entryPoints: [path.join(root, file)], outfile: path.join(temporary, path.basename(file, '.ts') + '.mjs'), bundle: true, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'silent' });
  }
  const { readBiliFeedback } = await import(pathToFileURL(path.join(temporary, 'bili-feedback.mjs')));
  const { decodeDanmaku } = await import(pathToFileURL(path.join(temporary, 'bili-feedback-proto.mjs')));
  const { formatFeedbackContext, formatFeedbackRecords } = await import(pathToFileURL(path.join(temporary, 'video-feedback.mjs')));
  let calls = [];
  let route = () => { throw new Error('Unconfigured route'); };
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    calls.push(url);
    options.signal?.throwIfAborted();
    if (url.pathname.endsWith('/nav')) return json({ wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } });
    if (url.pathname.endsWith('/view')) return json(video);
    return route(url, options);
  };

  await check('Protobuf 保留大整数弹幕 ID、毫秒时间和样式，忽略匿名发送者哈希', () => {
    const [item] = decodeDanmaku(packet([dm('1234567891234567890', 12.345, '爷青回')]));
    assert.equal(item.id, '1234567891234567890');
    assert.equal(item.position, 12.345);
    assert.equal(item.color, 0xff0000);
    assert.equal(item.fontSize, 25);
    assert.equal(item.author, undefined);
  });
  await check('Protobuf 未知字段可跳过，损坏长度和varint会失败', () => {
    assert.equal(decodeDanmaku(packet([dm(1, 1, '正常', numberField(66, 10))])).length, 1);
    assert.throws(() => decodeDanmaku(new Uint8Array([10, 99, 1])));
    assert.throws(() => decodeDanmaku(new Uint8Array([128, 128])));
  });
  let snapshot;
  await check('弹幕按前后30秒筛选，跨6分钟边界取两段并去重', async () => {
    calls = [];
    route = async () => new Response(packet([dm(1, 319, '不属于范围'), dm(2, 320, '爷青回'), dm(3, 350, '爷青回'), dm(4, 380, '结束点'), dm(5, 381, '不属于范围')]));
    snapshot = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 350 });
    assert.deepEqual(snapshot.range, { from: 320, to: 380 });
    assert.equal(snapshot.records.length, 3);
    assert.equal(snapshot.repeated[0].count, 2);
    assert.deepEqual(calls.filter(u => u.pathname.endsWith('seg.so')).map(u => u.searchParams.get('segment_index')), ['1', '2']);
  });
  await check('弹幕片头片尾裁边，当前分P identity准确', async () => {
    route = async () => new Response(packet([dm(2, 5, '开头')]));
    const start = await readBiliFeedback({ ...base, ref: { bvid: 'BV1TEST', page: 2 }, kind: 'danmaku', scope: 'window', position: 5 });
    assert.deepEqual(start.range, { from: 0, to: 35 });
    assert.equal(start.cid, 201);
    const end = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 890 });
    assert.deepEqual(end.range, { from: 860, to: 900 });
  });
  await check('window 不提供播放点会明确失败', async () => {
    await assert.rejects(readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window' }), /播放位置/);
  });
  await check('自定义弹幕区间沿用 CID，分段边界记录只出现在后一批', async () => {
    calls = [];
    route = async () => new Response(packet([dm(1, 359, '边界之前'), dm(2, 360, '边界'), dm(3, 361, '边界之后')]));
    const before = await readBiliFeedback({ ...base, kind: 'danmaku', startSec: 350, endSec: 360 });
    assert.deepEqual(before.records.map(row => row.id), ['1']);
    assert(before.key.startsWith('danmaku:200:range:350:360:'));
    assert.deepEqual(calls.filter(u => u.pathname.endsWith('seg.so')).map(u => u.searchParams.get('segment_index')), ['1']);
    const after = await readBiliFeedback({ ...base, kind: 'danmaku', startSec: 360, endSec: 370 });
    assert.deepEqual(after.records.map(row => row.id), ['2', '3']);
    await assert.rejects(readBiliFeedback({ ...base, kind: 'danmaku', startSec: 910 }), /时间范围无效/);
  });
  await check('弹幕大于1000条时保留时间样本，重复次数按实际扫描统计', async () => {
    route = async () => new Response(packet(Array.from({ length: 1250 }, (_, i) => dm(i + 1, 100 + i / 100, '刷屏'))));
    const large = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 110 });
    assert.equal(large.records.length, 1000);
    assert.equal(large.repeated[0].count, 1250);
    assert.equal(large.sampled, true);
    assert.equal(large.complete, false);
  });
  await check('弹幕颜色筛选生效，默认模型不携带样式，显式请求才携带', async () => {
    route = async () => new Response(packet([dm(1, 10, '彩色弹幕')]));
    const ordinary = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 10 });
    assert(!formatFeedbackContext(ordinary).includes('字号'));
    assert(formatFeedbackRecords(ordinary).includes('字号'));
    const filtered = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 10, color: 0xff0000 });
    assert.equal(filtered.matchedCount, 1);
    assert(formatFeedbackContext(filtered).includes('颜色 #ff0000'));
  });
  await check('弹幕部分分段失败保留已读事实并说明未覆盖范围', async () => {
    route = async (url) => {
      if (url.searchParams.get('segment_index') === '2') throw new Error('网络暂时失败');
      return new Response(packet([dm(1, 350, '部分结果')]));
    };
    const partial = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 350 });
    assert.equal(partial.complete, false);
    assert.equal(partial.warnings.length, 1);
    assert.equal(partial.records.length, 1);
    assert(partial.coverage.includes('已覆盖 5:20–6:00'));
  });
  await check('长视频全分P扫描按时间分段取样，不将未扫描时间段宣称完整', async () => {
    const originalDuration = video.pages[0].duration;
    video.pages[0].duration = 7200;
    calls = [];
    try {
      route = async (url) => {
        const segment = Number(url.searchParams.get('segment_index'));
        return new Response(packet([dm(segment, (segment - 1) * 360 + 10, '分段原文')]));
      };
      const sampled = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'all' });
      assert.equal(calls.filter(url => url.pathname.endsWith('seg.so')).length, 12);
      assert.equal(sampled.complete, false);
      assert(sampled.coverage.includes('12/20'));
      assert(sampled.coverage.includes('本分P共 20 个 6 分钟分段'));
      assert(sampled.coverage.includes('均匀扫描了其中 12 个'));
      assert(sampled.coverage.includes('可指定起止时间按时间段读取'));
      assert(sampled.coverage.includes('每次最多覆盖 12 个分段（72 分钟）'));
      assert(sampled.coverage.includes('3000 条原文'));
      assert(sampled.coverage.includes('长期保存在会话资料中'));
      assert(!sampled.coverage.includes('最近 4 次'));
      assert(!sampled.coverage.includes('已完整'));
      assert(!sampled.coverage.includes('startSec'));
      assert(!sampled.coverage.includes('endSec'));
      assert(!sampled.coverage.includes('本次请求的时间范围共'));
      assert.equal(sampled.records[0].position, 10);
      assert.equal(sampled.records.at(-1).position, 6850);
    } finally {
      video.pages[0].duration = originalDuration;
    }
  });
  await check('超长视频整片抽样在覆盖说明里交代分段读法与上限，未抽样时不出现', async () => {
    const originalDuration = video.pages[0].duration;
    video.pages[0].duration = 68 * 360;
    try {
      route = async (url) => new Response(packet([dm(Number(url.searchParams.get('segment_index')), 10, '分段原文')]));
      const long = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'all' });
      assert(long.coverage.includes('本分P共 68 个 6 分钟分段'));
      assert(long.coverage.includes('均匀扫描了其中 12 个'));
      assert(long.coverage.includes('每次最多覆盖 12 个分段（72 分钟）'));
      assert(long.coverage.includes('逐段读取可以覆盖全部时间段'));
      assert(long.coverage.includes('缩小时间范围可读全'));
      assert(long.coverage.includes('长期保存在会话资料中'));
      assert(!long.coverage.includes('最近 4 次'));
      assert(!long.coverage.includes('本次请求的时间范围共'));
      assert(!long.coverage.includes('startSec'));
      assert(!long.coverage.includes('endSec'));
    } finally {
      video.pages[0].duration = originalDuration;
    }
    route = async () => new Response(packet([dm(1, 10, '短视频原文')]));
    const short = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'all' });
    assert(!short.coverage.includes('均匀扫描了其中'));
    assert(!short.coverage.includes('分段抽样说明'));
  });
  await check('自定义时间范围超过12段时说明请求范围与本分P分段总数，不混淆两者', async () => {
    const originalDuration = video.pages[0].duration;
    video.pages[0].duration = 68 * 360;
    try {
      route = async (url) => {
        const segment = Number(url.searchParams.get('segment_index'));
        return new Response(packet([dm(segment, (segment - 1) * 360 + 10, '分段原文')]));
      };
      const ranged = await readBiliFeedback({ ...base, kind: 'danmaku', startSec: 0, endSec: 10800 });
      assert(ranged.coverage.includes('本次请求的时间范围共 30 个 6 分钟分段（本分P共 68 个）'));
      assert(ranged.coverage.includes('均匀扫描了其中 12 个'));
      assert(!ranged.coverage.includes('本分P共 30 个'));
      assert(ranged.coverage.includes('可指定起止时间按时间段读取'));
      assert(ranged.coverage.includes('每次最多覆盖 12 个分段（72 分钟）'));
      assert(ranged.coverage.includes('3000 条原文'));
      assert(ranged.coverage.includes('长期保存在会话资料中'));
      assert(!ranged.coverage.includes('最近 4 次'));
      assert(!ranged.coverage.includes('startSec'));
      assert(!ranged.coverage.includes('endSec'));
      assert.equal(ranged.complete, false);
    } finally {
      video.pages[0].duration = originalDuration;
    }
  });
  await check('view stat 带入总数：快照 totals、覆盖文案与楼中楼沿用', async () => {
    video.stat = { reply: 590, danmaku: 1613 };
    try {
      route = async () => new Response(packet([dm(1, 100, '弹幕原文')]));
      const dan = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 100 });
      assert.deepEqual(dan.totals, { comments: 590, danmaku: 1613 });
      assert(dan.coverage.includes('该视频共 1613 条弹幕'));
      assert(!dan.coverage.includes('条评论（含楼中楼）'));
      route = async () => json({ cursor: { is_end: true }, replies: [comment(1, '主评论观点')] });
      const cmt = await readBiliFeedback({ ...base, kind: 'comments', order: 'hot' });
      assert.deepEqual(cmt.totals, { comments: 590, danmaku: 1613 });
      assert(cmt.coverage.includes('该视频共 590 条评论（含楼中楼）'));
      assert(!cmt.coverage.includes('该视频共 1613 条弹幕'));
      route = async (url) => {
        if (url.pathname.endsWith('/reply/reply')) return json({ replies: [{ ...comment(900, '楼中楼回复'), root_str: '1', parent_str: '1' }] });
        return json({ cursor: { is_end: true }, replies: [comment(1, '主评论观点')] });
      };
      const thread = await readBiliFeedback({ ...base, kind: 'comments', rootId: '1' }, cmt);
      assert.deepEqual(thread.totals, { comments: 590, danmaku: 1613 });
    } finally {
      delete video.stat;
    }
  });
  await check('stat 缺失或非法时不写 totals、文案不带总数且不报错', async () => {
    route = async () => new Response(packet([dm(1, 100, '弹幕原文')]));
    const missing = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 100 });
    assert.equal(missing.totals, undefined);
    assert(!missing.coverage.includes('该视频共'));
    video.stat = { reply: '590', danmaku: -3 };
    try {
      const invalid = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 100 });
      assert.equal(invalid.totals, undefined);
      assert(!invalid.coverage.includes('该视频共'));
      video.stat = { reply: 590, danmaku: Number.NaN };
      route = async () => json({ cursor: { is_end: true }, replies: [comment(1)] });
      const half = await readBiliFeedback({ ...base, kind: 'comments', order: 'hot' });
      assert.deepEqual(half.totals, { comments: 590 });
      assert(half.coverage.includes('该视频共 590 条评论（含楼中楼）'));
    } finally {
      delete video.stat;
    }
  });

  const offsets = [];
  route = async (url) => {
    assert.equal(url.pathname, '/x/v2/reply/wbi/main');
    const mode = url.searchParams.get('mode');
    const offset = JSON.parse(url.searchParams.get('pagination_str')).offset;
    offsets.push([mode, offset]);
    const page = Number(offset || 0);
    const start = page * 20 + (mode === '3' ? 1 : 11);
    return json({ cursor: { is_end: page >= 30, pagination_reply: { next_offset: String(page + 1) } }, replies: Array.from({ length: 20 }, (_, i) => comment(start + i)) });
  };
  let first;
  await check('评论默认混合排序读取100条主评论，跨排序按ID去重', async () => {
    first = await readBiliFeedback({ ...base, kind: 'comments' });
    assert.equal(first.readCount, 100);
    assert.equal(new Set(first.records.map(r => r.id)).size, first.records.length);
    assert(offsets.some(([mode]) => mode === '3') && offsets.some(([mode]) => mode === '2'));
  });
  await check('评论续读200条沿用独立游标，前100条不会重复计数', async () => {
    const clone = structuredClone(first);
    const second = await readBiliFeedback({ ...base, kind: 'comments', append: true, count: 200 }, first);
    assert.equal(second.readCount, 300);
    assert.deepEqual(first, clone);
    assert.equal(second.comments.seenIds.length, 300);
    assert(offsets.some(([, offset]) => Number(offset) >= 5));
  });
  await check('评论明确换排序重新开始，跨视频续读被拒绝', async () => {
    const restarted = await readBiliFeedback({ ...base, kind: 'comments', order: 'time', count: 10 }, first);
    assert.equal(restarted.readCount, 10);
    assert.equal(restarted.comments.order, 'time');
    await assert.rejects(readBiliFeedback({ ...base, kind: 'comments', append: true }, { ...first, aid: 999 }), /续读位置/);
  });
  await check('评论分页失败保留上一成功游标，下一次可继续补读', async () => {
    let fail = true;
    route = async (url) => {
      const offset = JSON.parse(url.searchParams.get('pagination_str')).offset;
      if (offset === '1' && fail) throw new Error('断网');
      const start = Number(offset || 0) * 20 + 1;
      return json({ cursor: { is_end: false, pagination_reply: { next_offset: String(Number(offset || 0) + 1) } }, replies: Array.from({ length: 20 }, (_, i) => comment(start + i)) });
    };
    const partial = await readBiliFeedback({ ...base, kind: 'comments', order: 'hot' });
    assert.equal(partial.readCount, 20);
    assert.equal(partial.comments.hot.offset, '1');
    assert(partial.warnings.some(s => s.includes('续读位置已保留')));
    fail = false;
    const resumed = await readBiliFeedback({ ...base, kind: 'comments', order: 'hot', append: true }, partial);
    assert.equal(resumed.readCount, 120);
    assert(resumed.records.some(r => r.id === '21'));
  });
  await check('热门与近期通道游标不前进视为到头，读取完成不再误报可继续读取', async () => {
    const laneCalls = new Map();
    route = async (url) => {
      const mode = url.searchParams.get('mode');
      const offset = JSON.parse(url.searchParams.get('pagination_str')).offset;
      const page = Number(offset || 0);
      const called = laneCalls.get(mode) ?? 0;
      laneCalls.set(mode, called + 1);
      const start = page * 20 + (mode === '3' ? 1 : 501);
      // 第二次翻页起游标原地踏步且 is_end 仍为 false，模拟真实热门通道到头的返回。
      const next = called >= 1 ? offset : String(page + 1);
      return json({ cursor: { is_end: false, pagination_reply: { next_offset: next } }, replies: Array.from({ length: 20 }, (_, i) => comment(start + i)) });
    };
    const stalled = await readBiliFeedback({ ...base, kind: 'comments' });
    assert.equal(stalled.complete, true);
    assert.equal(stalled.readCount, 80);
    assert(stalled.coverage.includes('已到达本次排序接口的可读末尾'));
    assert(!stalled.coverage.includes('尚未遍历'));
    assert(!stalled.coverage.includes('可继续读取'));
    assert(!stalled.warnings.some((text) => text.includes('读取未完成')));
    assert(stalled.records.some(r => r.id === '21') && stalled.records.some(r => r.id === '521'));
    assert.equal(stalled.sampled, false);
    assert.equal(stalled.truncated, false);
    const again = await readBiliFeedback({ ...base, kind: 'comments', append: true }, stalled);
    assert.equal(again.readCount, 80);
    assert(again.coverage.includes('已到达本次排序接口的可读末尾'));
    assert(!again.coverage.includes('可继续读取'));
    assert.equal(again.warnings.length, 0);
  });
  await check('单条热门通道返回缺失 next_offset 同样判到头', async () => {
    route = async () => json({ cursor: { is_end: false }, replies: Array.from({ length: 5 }, (_, i) => comment(700 + i)) });
    const ended = await readBiliFeedback({ ...base, kind: 'comments', order: 'hot', count: 10 });
    assert.equal(ended.complete, true);
    assert.equal(ended.readCount, 5);
    assert(ended.coverage.includes('已到达本次排序接口的可读末尾'));
    assert(!ended.coverage.includes('可继续读取'));
    assert(!ended.warnings.some((text) => text.includes('读取未完成')));
  });
  await check('近期通道 is_end 正常到头路径保持不变', async () => {
    route = async () => json({ cursor: { is_end: true, pagination_reply: { next_offset: '9' } }, replies: [comment(800, '唯一一条')] });
    const ended = await readBiliFeedback({ ...base, kind: 'comments', order: 'time', count: 10 });
    assert.equal(ended.complete, true);
    assert.equal(ended.warnings.length, 0);
    assert.equal(ended.comments.time.done, true);
    assert(ended.coverage.includes('已到达本次排序接口的可读末尾'));
    assert(!ended.coverage.includes('可继续读取'));
  });
  await check('楼中楼带主评论与回复对象，默认隐去昵称，显式请求后输出', async () => {
    route = async (url) => {
      if (url.pathname.endsWith('/reply/reply')) return json({ replies: [{ ...comment(900, '反驳这条观点'), root_str: '1', parent_str: '1' }] });
      return json({ cursor: { is_end: true }, replies: [comment(1, '主评论观点')] });
    };
    const top = await readBiliFeedback({ ...base, kind: 'comments', order: 'hot' });
    const nested = await readBiliFeedback({ ...base, kind: 'comments', rootId: '1' }, top);
    assert.equal(nested.records.find(r => r.id === '900').parentText, '主评论观点');
    assert(formatFeedbackContext(nested).includes('回复对象 1'));
    assert(!formatFeedbackContext(nested).includes('用户 900'));
    assert(formatFeedbackContext({ ...nested, includeAuthor: true }).includes('用户 900'));
  });
  await check('楼中楼继续读取沿用页码，结束后不会再次请求首屏', async () => {
    const threadPages = [];
    route = async (url) => {
      if (url.pathname.endsWith('/reply/reply')) {
        const pn = Number(url.searchParams.get('pn'));
        threadPages.push(pn);
        return json({ page: { count: 40 }, replies: Array.from({ length: 20 }, (_, i) => ({ ...comment(800 + (pn - 1) * 20 + i), root_str: '1', parent_str: '1' })) });
      }
      return json({ cursor: { is_end: true }, replies: [comment(1, '主评论观点')] });
    };
    const top = await readBiliFeedback({ ...base, kind: 'comments', order: 'hot' });
    const threadFirst = await readBiliFeedback({ ...base, kind: 'comments', rootId: '1' }, top);
    const threadSecond = await readBiliFeedback({ ...base, kind: 'comments', rootId: '1', append: true }, threadFirst);
    const ended = await readBiliFeedback({ ...base, kind: 'comments', rootId: '1', append: true }, threadSecond);
    assert.deepEqual(threadPages, [1, 2]);
    assert.equal(threadSecond.comments.threads['1'].done, true);
    assert.equal(ended.records.filter(r => r.rootId).length, 40);
  });
  await check('累计去重数与留存原文随读取累积；留存保险丝（50000 条）远高于普通读取量，不再触发裁剪', async () => {
    route = async (url) => {
      const offset = Number(JSON.parse(url.searchParams.get('pagination_str')).offset || 0);
      const start = offset * 20 + 1;
      return json({ cursor: { is_end: false, pagination_reply: { next_offset: String(offset + 1) } }, replies: Array.from({ length: 20 }, (_, i) => comment(start + i, start + i < 100 ? '早期关键词' : '后续内容')) });
    };
    let current = await readBiliFeedback({ ...base, kind: 'comments', order: 'hot', count: 200, keyword: '早期关键词' });
    for (let i = 0; i < 4; i++) current = await readBiliFeedback({ ...base, kind: 'comments', order: 'hot', count: 200, append: true }, current);
    assert.equal(current.readCount, 1000);
    // 路 C 后单份留存上限提到 50000 条：1000 条全部保留，早期关键词命中不再被裁掉
    assert.equal(current.records.length, 1000);
    assert.equal(current.matchedCount, 99);
    assert(!current.warnings.some(text => text.includes('保存容量')));
  });
  await check('模型原文不超过20条且文本预算有限，不宣称样本代表所有评论', async () => {
    const context = formatFeedbackContext(first);
    assert((context.match(/\[评论 /g) || []).length <= 20);
    assert(context.length <= 10100);
    assert(context.includes('样本不能代表全部观众观点'));
  });
  await check('外部取消信号阻止读取', async () => {
    const controller = new AbortController();
    controller.abort(new Error('测试停止'));
    await assert.rejects(readBiliFeedback({ ...base, kind: 'comments' }, undefined, controller.signal), /测试停止/);
  });
  console.log(`SUMMARY ${passed}/${passed} passed`);
} finally {
  globalThis.fetch = originalFetch;
  const resolved = await fs.realpath(temporary);
  if (path.dirname(resolved).toLowerCase() !== (await fs.realpath(scratch)).toLowerCase() || !path.basename(resolved).startsWith('bili-feedback-unit-')) throw new Error('Unexpected temporary directory');
  await fs.rm(resolved, { recursive: true, force: true });
}
