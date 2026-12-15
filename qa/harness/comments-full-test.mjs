// 评论「一次读全（含楼中楼）」定向回归。所有网络响应均来自本测试的确定性夹具，不联网、不读取用户数据。
// 覆盖：主评论两通道读完→按点赞序读楼中楼（附带回复够数的楼不请求、每楼翻页到头、全部读完才 complete）、
// 单批 24 次请求预算在主评论与楼中楼之间的切分（预算中途干净停下并保留该楼页码、续读接着翻）、
// 主评论通道限流立即停批且之后零请求（断点保留、续读从断点继续）、楼中楼翻页被限流同上、
// 某楼持续 HTTP 500（记失败继续、续读补读一轮、仍失败按「已到末尾」如实收尾）、
// 持续断网连续 3 次续读断点不动且补读机会不消耗（恢复后读全无失败）、中途断网、
// 主评论阶段断网本批零读入按中断处理、原文留存上限（丢最早原文、楼层关系固化保留、累计数不变）、
// 主评论 5000 条触顶停下并如实说明、不带 full 的评论读取请求序列与基线一致；
// 以及签名密钥前置条件：view 正常而 nav 一直失败时两个读全入口都整体失败、
// 不记任何单元失败、不发出任何单元请求，恢复后从头读全且无失败单元。
// 运行：node qa/harness/comments-full-test.mjs
//   PS_SRC_ROOT=<源码根目录>  指定要打包的源码根目录（默认本 worktree 根目录），
//                             用于对改动前基线的反向验证：基线没有评论读全模块，评论读全用例
//                             逐条以「基线没有评论读全能力」记 FAIL；「不带 full 行为不变」与
//                             弹幕签名前置用例照常打包真实入口（签名前置在基线上应失败）。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : root;
const require = createRequire(path.join(import.meta.dirname, '../../package.json'));
const { build } = require('esbuild');
const scratch = path.join(root, '.scratch');
await fs.mkdir(scratch, { recursive: true });
const temporary = await fs.mkdtemp(path.join(scratch, 'comments-full-'));
const originalFetch = globalThis.fetch;
let passed = 0;
let failed = 0;

async function check(name, run) {
  try {
    await run();
    passed++;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`  -> ${error.message ?? error}`);
  }
}

// 评论读全入口可能不存在（基线）：缺失时逐条以明确原因记 FAIL；普通与弹幕入口照常打包。
// instanceId 是真实导出（注释会被 esbuild 剥掉，不能用来区分产物）：使每次打包产物不同，
// 得到独立模块实例——wbi 密钥缓存 30 分钟是模块级状态，签名前置用例必须用尚未缓存密钥的实例。
let readCommentsFull = null;
let readBiliFeedback = null;
let readBiliFeedbackFull = null;
const importFrom = (marker) => build({
  stdin: {
    contents: `
import { readCommentsFull } from './src/lib/bili-comments-full';
import { readBiliFeedback } from './src/lib/bili-feedback';
import { readBiliFeedbackFull } from './src/lib/bili-feedback-full';
export { readCommentsFull, readBiliFeedback, readBiliFeedbackFull };
export const instanceId = ${JSON.stringify(marker)};
`,
    resolveDir: srcRoot,
    loader: 'ts',
  },
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'silent',
}).then((result) => import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`));

const loadEntries = async (marker) => {
  try {
    return await importFrom(marker);
  } catch {
    // 基线：没有评论读全模块，回退到普通+弹幕入口。
    return build({
      stdin: {
        contents: `
import { readBiliFeedback } from './src/lib/bili-feedback';
import { readBiliFeedbackFull } from './src/lib/bili-feedback-full';
export { readBiliFeedback, readBiliFeedbackFull };
// build marker: ${marker}
`,
        resolveDir: srcRoot,
        loader: 'ts',
      },
      bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'silent',
    }).then((result) => import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`));
  }
};
{
  const mod = await loadEntries('main');
  readCommentsFull = mod.readCommentsFull ?? null;
  readBiliFeedback = mod.readBiliFeedback;
  readBiliFeedbackFull = mod.readBiliFeedbackFull ?? null;
}
const requireCommentsFull = () => {
  if (!readCommentsFull) throw new Error('基线没有评论读全能力：readCommentsFull 导出不存在');
  return readCommentsFull;
};
const requireDanmakuFull = () => {
  if (!readBiliFeedbackFull) throw new Error('基线没有读全能力：readBiliFeedbackFull 导出不存在');
  return readBiliFeedbackFull;
};

const json = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
const limited = () => new Response(JSON.stringify({ code: -352, message: '请求被限流', data: null }), { headers: { 'content-type': 'application/json' } });
const serverError = () => new Response('server error', { status: 500 });
const networkDown = () => { throw new TypeError('Failed to fetch'); };
const navBroken = () => new Response(JSON.stringify({ code: 0, message: '0', data: { isLogin: false } }), { headers: { 'content-type': 'application/json' } });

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
function dm(id, position, text) {
  const bytes = [...numberField(1, id), ...numberField(2, Math.round(position * 1000)), ...numberField(3, 1),
    ...numberField(4, 25), ...numberField(5, 0xff0000), ...textField(6, 'anonymous-hash'),
    ...textField(7, text), ...numberField(8, 1700000000)];
  return [10, ...integer(bytes.length), ...bytes];
}
const segPacket = (segment) => new Response(new Uint8Array([dm(segment, (segment - 1) * 360 + 10, `分段 ${segment} 原文`)].flat()));

function mainComment(id, likes, rcount, previewReplies = []) {
  return { rpid_str: String(id), content: { message: `主评论${id}` }, member: { uname: `用户${id}` },
    ctime: 1700000000 + id, like: likes, rcount, root: 0, parent: 0, replies: previewReplies };
}
function replyComment(id, rootId) {
  return { rpid_str: String(id), content: { message: `回复${id}` }, member: { uname: `用户${id}` },
    ctime: 1700000000 + id, like: 1, rcount: 0, root: rootId, root_str: String(rootId), parent: rootId, parent_str: String(rootId) };
}

const video = { aid: 100, bvid: 'BV1CTEST', title: '评论读全测试视频', pages: [{ page: 1, cid: 200, duration: 900 }], stat: { reply: 590, danmaku: 1613 } };
const base = { ref: { bvid: 'BV1CTEST', page: 1 }, url: 'https://www.bilibili.com/video/BV1CTEST', title: '评论读全测试视频' };
const fullRequest = { ...base, kind: 'comments', full: true };

// ---- 夹具状态 ----
let hotPages = []; // [{ is_end, next, replies }]
let timePages = [];
let threadPages = new Map(); // rootId -> [rows[]]
let mainCalls = []; // { mode, offset }——仅成功的分页（进入记录前游标已提交）
let threadCalls = []; // { root, pn }——仅成功的翻页
let mainFetches = 0; // 主评论接口的原始 fetch 次数（含被限流/断网/失败的请求）
let replyFetches = 0; // 楼中楼接口的原始 fetch 次数（含被限流/断网/失败的请求）
let segCalls = [];
let replyIntercept = null; // (url) => Response | undefined，返回 undefined 走默认夹具
let mainIntercept = null;
let navRoute = null; // null = 正常 nav 夹具；函数 = 自定义（如断网/坏数据）

const reset = () => {
  hotPages = [];
  timePages = [];
  threadPages = new Map();
  mainCalls = [];
  threadCalls = [];
  mainFetches = 0;
  replyFetches = 0;
  segCalls = [];
  replyIntercept = null;
  mainIntercept = null;
  navRoute = null;
};

let calls = [];
globalThis.fetch = async (input, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(input));
  calls.push(url);
  if (url.pathname.endsWith('/nav')) return navRoute ? navRoute(url) : json({ wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } });
  if (url.pathname.endsWith('/view')) return json(video);
  if (url.pathname === '/x/v2/reply/wbi/main') {
    mainFetches++;
    const hit = mainIntercept ? await mainIntercept(url) : undefined;
    if (hit) return hit;
    const mode = url.searchParams.get('mode');
    const offset = JSON.parse(url.searchParams.get('pagination_str')).offset || '0';
    const pages = mode === '3' ? hotPages : timePages;
    const page = pages[Number(offset)];
    if (!page) throw new Error(`unexpected main page mode=${mode} offset=${offset}`);
    mainCalls.push({ mode: Number(mode), offset: Number(offset) });
    return json({ cursor: { is_end: page.is_end, pagination_reply: { next_offset: page.next } }, replies: page.replies, top_replies: [] });
  }
  if (url.pathname === '/x/v2/reply/reply') {
    replyFetches++;
    const hit = replyIntercept ? await replyIntercept(url) : undefined;
    if (hit) return hit;
    const rootId = url.searchParams.get('root');
    const pn = Number(url.searchParams.get('pn'));
    const pages = threadPages.get(rootId);
    const rows = pages?.[pn - 1];
    if (!rows) throw new Error(`unexpected thread page root=${rootId} pn=${pn}`);
    threadCalls.push({ root: rootId, pn });
    return json({ replies: rows, page: { count: pages.flat().length } });
  }
  if (url.pathname.endsWith('seg.so')) {
    segCalls.push(url.searchParams.get('segment_index'));
    return segPacket(Number(url.searchParams.get('segment_index')));
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

/** 测试时钟：wait 直接推进假时钟。 */
const timings = () => ({
  requestGapMs: 0,
  throttleRetryWaitMs: 0,
  now: () => 0,
  wait: async () => {},
});

const threadPagesOf = (rootId, pageCount) => {
  const pages = Array.from({ length: pageCount }, (_, p) =>
    Array.from({ length: 20 }, (_, i) => replyComment(Number(rootId) * 1000 + p * 20 + i, Number(rootId))));
  threadPages.set(String(rootId), pages);
};

try {
  await check('主评论两通道读完→按点赞序读楼中楼；附带回复够数的楼不请求；全部读完才complete', async () => {
    reset();
    hotPages = [
      { is_end: false, next: '1', replies: [mainComment(1, 50, 3), mainComment(2, 40, 2, [replyComment(21, 2), replyComment(22, 2)]), mainComment(3, 30, 1)] },
      { is_end: true, next: '', replies: [] },
    ];
    timePages = [
      { is_end: true, next: '', replies: [mainComment(4, 20, 0), mainComment(5, 10, 2, [replyComment(51, 5)])] },
    ];
    threadPages.set('1', [[replyComment(11, 1), replyComment(12, 1), replyComment(13, 1)]]);
    threadPages.set('3', [[replyComment(31, 3)]]);
    threadPages.set('5', [[replyComment(52, 5)]]);
    const { snapshot } = await requireCommentsFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.deepEqual(threadCalls, [{ root: '1', pn: 1 }, { root: '3', pn: 1 }, { root: '5', pn: 1 }],
      '楼中楼按点赞从高到低逐个读，附带回复够数的楼（主评论2）不请求');
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.key, 'comments-full:100');
    assert.equal(snapshot.kind, 'comments');
    assert.equal(snapshot.sampled, false);
    assert.equal(snapshot.truncated, false);
    assert.equal(snapshot.readCount, 13, '主评论5 + 附带回复3 + 楼中楼回复5');
    assert(snapshot.coverage.includes('全量读取完成'));
    assert(snapshot.coverage.includes('主评论热门与近期两路已读到可读末尾（累计 5 条）'));
    assert(snapshot.coverage.includes('楼中楼共 3 个楼全部读完，累计读取 8 条回复，合计 13 条评论记录'));
    assert(snapshot.coverage.includes('站点统计该视频共 590 条评论，含楼中楼'));
    assert(snapshot.coverage.includes('不保证等于站点统计的总数'));
    assert.equal(snapshot.full.totalUnits, 3);
    assert.deepEqual(snapshot.full.doneUnits, [1, 2, 3]);
    assert.deepEqual(snapshot.full.threadIds, ['1', '3', '5'], '楼清单按点赞降序落盘');
    assert.equal(snapshot.full.threadPreviews['2'], 2);
    assert.equal(snapshot.comments.threads['1']?.done, true);
    assert.equal(snapshot.comments.threads['1']?.readCount, 3);
    const reply11 = snapshot.records.find((record) => record.id === '11');
    assert.equal(reply11.rootId, '1');
    assert.equal(reply11.rootText, '主评论1', '楼中楼回复固化主评论原文');
    assert.equal(snapshot.comments.order, 'mixed');
    assert.deepEqual([...snapshot.comments.seenIds].sort(), ['1', '2', '3', '4', '5'],
      '两通道交替消费，主评论去重后共 5 条');
    assert(!snapshot.coverage.includes('rootId') && !snapshot.coverage.includes('append') && !snapshot.coverage.includes('full='),
      'coverage 不出现内部参数名');
    assert(!snapshot.warnings.join('\n').includes('rootId'));
  });

  await check('预算切分：主评论3页+楼各4页共21次楼请求，预算中途干净停下保留页码，续读接着翻', async () => {
    reset();
    hotPages = [
      { is_end: false, next: '1', replies: [mainComment(1, 600, 80), mainComment(2, 500, 80)] },
      { is_end: true, next: '', replies: [mainComment(3, 400, 80), mainComment(4, 300, 80)] },
    ];
    timePages = [
      { is_end: true, next: '', replies: [mainComment(5, 200, 80), mainComment(6, 100, 80)] },
    ];
    for (const rootId of [1, 2, 3, 4, 5, 6]) threadPagesOf(rootId, 4);
    const { snapshot } = await requireCommentsFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.equal(threadCalls.length, 21, '主评论3次分页+每楼4页（楼1–5共20次+楼6第1页）= 21次楼请求，总预算24');
    assert.deepEqual(threadCalls.filter((call) => call.root === '6'), [{ root: '6', pn: 1 }], '楼6只读了第1页');
    assert.equal(snapshot.complete, false);
    assert.equal(snapshot.full.nextUnit, 6);
    assert.deepEqual(snapshot.full.doneUnits, [1, 2, 3, 4, 5]);
    assert.equal(snapshot.comments.threads['6'].nextPage, 2, '楼6读到第1页，断点保留在第2页');
    assert.equal(snapshot.comments.threads['6'].done, false);
    assert.equal(snapshot.comments.threads['6'].readCount, 20);
    assert(snapshot.coverage.includes('全量读取进行中'));
    assert(snapshot.coverage.includes('尚未读取第 6 个楼'));
    const { snapshot: resume } = await requireCommentsFull()({ ...fullRequest, append: true }, snapshot, undefined, { timings: timings() });
    assert.deepEqual(threadCalls.slice(21).map((call) => [call.root, call.pn]),
      [['6', 2], ['6', 3], ['6', 4]], '续读从楼6第2页接着翻，不重复第1页');
    assert.equal(resume.complete, true);
    assert.equal(resume.comments.threads['6'].done, true);
    assert.equal(resume.comments.threads['6'].readCount, 80);
    assert.equal(resume.readCount, 6 + 6 * 80, '主评论6 + 六个楼各80条回复');
    assert(resume.coverage.includes('全量读取完成'));
  });

  await check('主评论通道被限流：立即停批、之后零请求、断点保留，续读从断点继续', async () => {
    reset();
    hotPages = [
      { is_end: false, next: '1', replies: [mainComment(1, 30, 0), mainComment(2, 20, 0)] },
      { is_end: false, next: '2', replies: [] },
      { is_end: true, next: '', replies: [mainComment(3, 10, 0)] },
    ];
    timePages = [{ is_end: true, next: '', replies: [] }];
    mainIntercept = (url) => {
      const offset = JSON.parse(url.searchParams.get('pagination_str')).offset || '0';
      return url.searchParams.get('mode') === '3' && offset === '1' ? limited() : undefined;
    };
    const { snapshot } = await requireCommentsFull()(fullRequest, undefined, undefined, { timings: timings() });
    // 两通道交替：热门第1页成功→近期第1页成功→热门第2页限流重试一次仍被拒，立即停批。
    // 被限流的两次请求不提交游标（不计入 mainCalls），原始次数记在 mainFetches。
    assert.deepEqual(mainCalls, [{ mode: 3, offset: 0 }, { mode: 2, offset: 0 }],
      '热门第2页被拒、未提交游标');
    assert.equal(mainFetches, 4, '热门第2页原始请求2次（限流等待后重试一次），仍被拒立即停批');
    assert.equal(replyFetches, 0, '限流后零楼中楼请求');
    assert.deepEqual(mainCalls.filter((call) => call.mode === 2), [{ mode: 2, offset: 0 }], '近期通道只读了停批前的第1页');
    assert.equal(snapshot.complete, false);
    assert.equal(snapshot.full.throttled, true);
    assert.equal(snapshot.comments.hot.offset, '1', '断点保留：热门通道停在第1页之后');
    assert.equal(snapshot.comments.hot.done, false);
    assert.deepEqual([...snapshot.comments.seenIds].sort(), ['1', '2']);
    assert(snapshot.coverage.includes('全量读取进行中'));
    assert(snapshot.coverage.includes('本次主评论读取被B站暂时限制而中止'));
    mainIntercept = null;
    const { snapshot: resumed } = await requireCommentsFull()({ ...fullRequest, append: true }, snapshot, undefined, { timings: timings() });
    assert.deepEqual(mainCalls.slice(2), [{ mode: 3, offset: 1 }, { mode: 3, offset: 2 }],
      '续读从热门第2页断点继续；近期通道已到头不再请求');
    assert.equal(resumed.complete, true);
    assert.equal(resumed.full.throttled, false);
    assert(resumed.coverage.includes('全量读取完成'));
  });

  await check('楼中楼翻到第2页被限流：停批零后续请求、该楼页码保留，续读接着翻完', async () => {
    reset();
    hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 100, 40), mainComment(2, 50, 0)] }];
    timePages = [{ is_end: true, next: '', replies: [] }];
    threadPagesOf(1, 2);
    replyIntercept = (url) => url.searchParams.get('root') === '1' && Number(url.searchParams.get('pn')) === 2 ? limited() : undefined;
    const { snapshot } = await requireCommentsFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.deepEqual(threadCalls, [{ root: '1', pn: 1 }], '只有第1页成功落账');
    assert.equal(replyFetches, 3, '第2页原始请求3次：首次+限流等待后重试一次，仍被拒立即停批');
    assert.equal(snapshot.complete, false);
    assert.equal(snapshot.full.throttled, true);
    assert.deepEqual(snapshot.full.blockedUnits, [1]);
    assert.equal(snapshot.comments.threads['1'].nextPage, 2, '第1页已成功落状态，断点在第2页');
    assert.equal(snapshot.comments.threads['1'].readCount, 20);
    assert(snapshot.coverage.includes('被限流未读楼中楼：第 1 个楼（用户1的评论「主评论1」（ID 1））'),
      '被限流的楼带主评论作者、开头文字与 ID');
    assert(!snapshot.coverage.includes('本次读到'), '本批没有读完的楼，「本次读到」不出现');
    assert(snapshot.warnings.some((text) => text.includes('因B站暂时限制读取未读完') && text.includes('ID 1')));
    replyIntercept = null;
    const { snapshot: resumed } = await requireCommentsFull()({ ...fullRequest, append: true }, snapshot, undefined, { timings: timings() });
    assert.deepEqual(threadCalls.slice(1), [{ root: '1', pn: 2 }], '续读从楼1第2页继续');
    assert.equal(resumed.complete, true);
    assert.deepEqual(resumed.full.blockedUnits, []);
    assert.equal(resumed.comments.threads['1'].readCount, 40);
    assert.equal(resumed.readCount, 42);
  });

  await check('某楼一直HTTP 500：记失败继续；续读补读一轮；仍失败按「已到末尾」如实收尾', async () => {
    reset();
    hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 100, 40), mainComment(2, 50, 0)] }];
    timePages = [{ is_end: true, next: '', replies: [] }];
    threadPagesOf(1, 2);
    replyIntercept = (url) => url.searchParams.get('root') === '1' ? serverError() : undefined;
    const { snapshot } = await requireCommentsFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.equal(replyFetches, 2, '第1页原始请求2次：失败后等待重试一次');
    assert.deepEqual(threadCalls, [], '全部失败，没有成功落账的翻页');
    assert.equal(snapshot.complete, false, '有未补读的失败楼时不宣告完成');
    assert.equal(snapshot.truncated, true);
    assert.deepEqual(snapshot.full.failedUnits.map((item) => [item.unit, item.retried]), [[1, false]]);
    assert(snapshot.coverage.includes('全量读取进行中'));
    assert(snapshot.coverage.includes('失败楼中楼：第 1 个楼（用户1的评论「主评论1」（ID 1））'));
    assert(snapshot.warnings.some((text) => text.includes('第 1 个楼（用户1的评论「主评论1」（ID 1））未读完') && text.includes('HTTP 500')));
    const { snapshot: retried } = await requireCommentsFull()({ ...fullRequest, append: true }, snapshot, undefined, { timings: timings() });
    assert.equal(replyFetches, 4, '续读只补读失败楼（2次原始请求）');
    assert.equal(retried.complete, true, '补读一轮仍失败后按「已到末尾」收尾');
    assert.equal(retried.full.failedUnits[0].retried, true);
    assert(retried.coverage.includes('全量读取已到末尾'));
    assert(retried.coverage.includes('另有 1 个楼读取失败：第 1 个楼（用户1的评论「主评论1」（ID 1））'));
    assert(retried.coverage.includes('（第 1 个楼（用户1的评论「主评论1」（ID 1））已重试仍失败）'));
    assert(!retried.coverage.includes('全量读取完成'));
    assert(retried.warnings[0].includes('续读补读后仍失败'));
    assert.equal(retried.truncated, true);
    const { snapshot: again } = await requireCommentsFull()({ ...fullRequest, append: true }, retried, undefined, { timings: timings() });
    assert.equal(replyFetches, 4, '已重试仍失败的楼不再重复请求');
    assert.equal(again.complete, true);
    assert.equal(again.readCount, 2);
  });

  await check('楼中楼持续断网：连续3次续读断点不动、补读机会不消耗，恢复后读全且无失败', async () => {
    reset();
    hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 100, 60)] }];
    timePages = [{ is_end: true, next: '', replies: [] }];
    threadPagesOf(1, 3);
    replyIntercept = () => networkDown();
    let previous;
    for (let turn = 0; turn < 4; turn++) {
      const request = turn === 0 ? fullRequest : { ...fullRequest, append: true };
      const { snapshot } = await requireCommentsFull()(request, previous, undefined, { timings: timings() });
      assert.equal(snapshot.complete, false, `第 ${turn + 1} 次调用不应宣告完成`);
      assert.equal(snapshot.full.interrupted, true, `第 ${turn + 1} 次调用应判定中断`);
      assert.equal(snapshot.full.nextUnit, 1, `第 ${turn + 1} 次调用断点不动`);
      assert.equal(snapshot.readCount, 1, '只有主评论入账，楼中楼回复为0');
      assert(snapshot.full.failedUnits.every((item) => item.noResponse && !item.retried), `第 ${turn + 1} 次调用后补读机会不消耗`);
      previous = snapshot;
    }
    assert.equal(replyFetches, 8, '4 次调用各 2 次原始请求（楼1第1页 × 2次尝试），绝不越过断点');
    assert.deepEqual(threadCalls, [], '断网期间没有成功落账的翻页');
    replyIntercept = null;
    const { snapshot: recovered } = await requireCommentsFull()({ ...fullRequest, append: true }, previous, undefined, { timings: timings() });
    assert.deepEqual(threadCalls, [{ root: '1', pn: 1 }, { root: '1', pn: 2 }, { root: '1', pn: 3 }],
      '恢复后补读楼1并翻完全部页');
    assert.equal(recovered.complete, true);
    assert.deepEqual(recovered.full.failedUnits, [], '恢复后读全且无失败楼');
    assert.equal(recovered.full.doneUnits.length, 1);
    assert.equal(recovered.readCount, 61);
    assert(recovered.coverage.includes('全量读取完成'));
  });

  await check('中途断网：楼1读完楼2断开，断点停在楼2；恢复后补读并读全', async () => {
    reset();
    hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 100, 20), mainComment(2, 50, 20)] }];
    timePages = [{ is_end: true, next: '', replies: [] }];
    threadPagesOf(1, 1);
    threadPagesOf(2, 1);
    replyIntercept = (url) => url.searchParams.get('root') === '2' ? networkDown() : undefined;
    const { snapshot } = await requireCommentsFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.deepEqual(threadCalls, [{ root: '1', pn: 1 }], '楼1成功落账；楼2断网请求不落账');
    assert.equal(replyFetches, 3, '楼1第1页1次 + 楼2第1页断网2次（重试一次）');
    assert.equal(snapshot.complete, false);
    assert.equal(snapshot.full.interrupted, false, '楼1成功入账，不算整批中断');
    assert.equal(snapshot.full.nextUnit, 3, '断点推进到清单末尾，楼2留在补读清单');
    assert.deepEqual(snapshot.full.doneUnits, [1]);
    assert(snapshot.full.failedUnits.every((item) => item.unit === 2 && item.noResponse && !item.retried),
      '楼2断网失败保留补读机会');
    assert.equal(snapshot.readCount, 22);
    // 断网请求发不出去的楼不叫「读取失败」，回执与存档都是网络说法，且不催促立刻继续。
    assert(!snapshot.coverage.includes('读取失败') && !snapshot.coverage.includes('失败楼中楼'),
      'coverage 不把断网的楼写成读取失败');
    assert(snapshot.coverage.includes('第 2 个楼（用户2的评论「主评论2」（ID 2））这次没读到（可能是网络问题），继续读取时会先补读'),
      '断网的楼带具体评论指认且用网络说法');
    assert(snapshot.warnings.some((text) => text.includes('这次没读到（可能是网络问题）') && text.includes('ID 2')));
    assert(!snapshot.warnings.join('\n').includes('未读完'));
    replyIntercept = null;
    const { snapshot: recovered } = await requireCommentsFull()({ ...fullRequest, append: true }, snapshot, undefined, { timings: timings() });
    assert.deepEqual(threadCalls.slice(1), [{ root: '2', pn: 1 }], '恢复后补读楼2');
    assert.equal(recovered.complete, true);
    assert.deepEqual(recovered.full.failedUnits, []);
    assert.equal(recovered.readCount, 42);
    assert(recovered.coverage.includes('全量读取完成'));
  });

  await check('主评论阶段断网：本批有读入时不算中断；再次续读零读入按中断处理且断点不动', async () => {
    reset();
    hotPages = [
      { is_end: false, next: '1', replies: [mainComment(1, 30, 0), mainComment(2, 20, 0)] },
      { is_end: true, next: '', replies: [mainComment(3, 10, 0)] },
    ];
    timePages = [{ is_end: true, next: '', replies: [] }];
    mainIntercept = (url) => {
      const offset = JSON.parse(url.searchParams.get('pagination_str')).offset || '0';
      return url.searchParams.get('mode') === '3' && offset === '1' ? networkDown() : undefined;
    };
    const { snapshot } = await requireCommentsFull()(fullRequest, undefined, undefined, { timings: timings() });
    // 交替顺序：热门第1页成功→近期第1页成功（空页到头）→热门第2页断网停批。
    assert.deepEqual(mainCalls, [{ mode: 3, offset: 0 }, { mode: 2, offset: 0 }]);
    assert.equal(mainFetches, 3, '热门第2页原始请求已发出但断网');
    assert.equal(snapshot.full.interrupted, false, '本批已读入主评论，不算「本批未读入内容」');
    assert.equal(snapshot.full.throttled, false);
    assert.equal(snapshot.comments.hot.offset, '1', '断点不前进（失败页未提交游标）');
    assert(snapshot.coverage.includes('本次主评论读取遇到网络问题而中止'));
    const { snapshot: broken } = await requireCommentsFull()({ ...fullRequest, append: true }, snapshot, undefined, { timings: timings() });
    assert.equal(broken.full.interrupted, true, '再次续读本批零读入，按中断处理');
    assert.equal(broken.comments.hot.offset, '1', '断点仍不动');
    assert.equal(broken.readCount, 2);
    assert(broken.coverage.includes('全量读取中断'));
    mainIntercept = null;
    const { snapshot: resumed } = await requireCommentsFull()({ ...fullRequest, append: true }, broken, undefined, { timings: timings() });
    assert.deepEqual(mainCalls.slice(2), [{ mode: 3, offset: 1 }], '恢复后从热门第2页继续；近期已到头不再请求');
    assert.equal(resumed.complete, true);
    assert.equal(resumed.readCount, 3);
  });

  await check('原文留存保险丝：新增超50000条时只留末尾50000条、楼层关系固化保留、累计数不变', async () => {
    reset();
    // 每页 100 条主评论、每条附带 44 条回复（rcount=0，无楼中楼请求）：每页 4500 条记录，
    // 12 页共 54000 条，触发路C 后的单批留存保险丝（50000 条）。回复 ID 从 500000 起编号避免重叠。
    const pageReplies = (page) => Array.from({ length: 100 }, (_, i) => {
      const id = page * 100 + i + 1;
      const replies = Array.from({ length: 44 }, (_, r) => replyComment(500000 + id * 100 + r, id));
      return mainComment(id, 1000 - id, 0, replies);
    });
    hotPages = Array.from({ length: 12 }, (_, p) => ({ is_end: p === 11, next: p === 11 ? '' : String(p + 1), replies: pageReplies(p) }));
    timePages = [{ is_end: true, next: '', replies: [] }];
    const { snapshot } = await requireCommentsFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.readCount, 54000, '累计读取数不随原文丢弃减少');
    assert.equal(snapshot.records.length, 50000, '保留末尾50000条原文');
    assert.equal(threadCalls.length, 0, '全部主评论 rcount=0（附带回复已覆盖），无楼中楼请求');
    assert(snapshot.warnings.some((text) => text.includes('最早的 4000 条原文已丢弃')));
    assert(snapshot.coverage.includes('原文留存已达上限'));
    assert(snapshot.coverage.includes('回复仍保留所属主评论原文'));
    // 楼层关系：留存中的回复必须固化 rootText，即使其主评论原文已被裁掉（孤儿不丢原文）。
    const replies = snapshot.records.filter((record) => record.rootId);
    assert(replies.length > 0, '留存中应有楼中楼回复');
    assert(replies.every((record) => record.rootText && record.rootText.startsWith('主评论')), '每条回复都固化了主评论原文');
    const rootIdsInRecords = new Set(snapshot.records.filter((record) => !record.rootId).map((record) => record.id));
    const orphan = replies.find((record) => !rootIdsInRecords.has(record.rootId));
    assert.ok(orphan, '应存在主评论原文被裁掉、回复仍保留的孤儿记录');
    assert.equal(orphan.rootText, `主评论${orphan.rootId}`);
    assert.equal(snapshot.truncated, true);
  });

  await check('主评论5000条触顶：停下并如实说明，不再翻页', async () => {
    reset();
    const pageReplies = (page) => Array.from({ length: 500 }, (_, i) => mainComment(page * 500 + i + 1, 0, 0));
    hotPages = Array.from({ length: 11 }, (_, p) => ({ is_end: p === 10, next: p === 10 ? '' : String(p + 1), replies: pageReplies(p) }));
    timePages = [{ is_end: true, next: '', replies: [] }];
    const { snapshot } = await requireCommentsFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.deepEqual(mainCalls.filter((call) => call.mode === 3).map((call) => call.offset),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], '热门通道第10页收满5000后停下，第11页不请求');
    assert.deepEqual(mainCalls.filter((call) => call.mode === 2), [{ mode: 2, offset: 0 }], '近期通道只在开头请求一次（空页到头）');
    assert.equal(snapshot.readCount, 5000);
    // 触顶按「已到可读范围末尾」收尾：complete=true、truncated=true，不再留一个永远读不完的断点。
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.threadIds, undefined, '主评论未读完，楼清单未确定');
    assert(snapshot.coverage.includes('主评论达到 5000 条上限、未能读完（已读取 5000 条）'));
    assert(snapshot.coverage.includes('其后的楼中楼也未读'));
    assert(snapshot.warnings.some((text) => text.includes('5000') && text.includes('上限') && text.includes('其后的楼中楼也未读')));
    assert.equal(snapshot.truncated, true);
    // 路 C 后留存保险丝提到 50000 条：5000 条触顶读取全部原文保留，不再触发裁剪
    const keptIds = new Set(snapshot.records.map((record) => record.id));
    assert.equal(snapshot.records.length, 5000, '留存保险丝（50000）高于触顶读取量，原文全保留');
    assert(keptIds.has('1') && keptIds.has('5000'), '最早与最晚的主评论原文都在');
    assert(!snapshot.warnings.some((text) => text.includes('已丢弃')));
    const resumedCalls = mainCalls.length;
    const { snapshot: resumed } = await requireCommentsFull()({ ...fullRequest, append: true }, snapshot, undefined, { timings: timings() });
    assert.equal(mainCalls.length, resumedCalls, '续读不再发出任何请求');
    assert.equal(resumed.complete, true, '续读立即按收尾口径返回，不空转');
    assert.equal(resumed.readCount, 5000);
  });

  await check('不带full的评论读取请求序列与基线一致（mixed交替、续读接续页码）', async () => {
    reset();
    // 两通道用不同的 ID 段（模拟真实接口：有各自的主评论，ID 不重叠）。
    const page = (laneStart, start, isEnd) => ({
      is_end: isEnd, next: isEnd ? '' : String(Number(start) + 1),
      replies: Array.from({ length: 20 }, (_, i) => mainComment(laneStart + start * 100 + i + 1, 1, 0)),
    });
    const lane = (laneStart) => Array.from({ length: 8 }, (_, p) => page(laneStart, p, p === 7));
    hotPages = lane(0);
    timePages = lane(2000);
    const first = await readBiliFeedback({ ...base, kind: 'comments' });
    assert.deepEqual(mainCalls.map((call) => [call.mode, call.offset]),
      [[3, 0], [2, 0], [3, 1], [2, 1], [3, 2], [2, 2]], 'mixed 100 条：热门与近期交替各3页');
    assert.equal(first.readCount, 100);
    assert.equal(first.key, 'comments:100:mixed');
    assert.equal(first.full, undefined, '普通读取不写读全状态');
    assert.equal(threadCalls.length, 0);
    const second = await readBiliFeedback({ ...base, kind: 'comments', append: true, count: 200 }, first);
    assert.deepEqual(mainCalls.slice(6).map((call) => [call.mode, call.offset]),
      [[3, 3], [2, 3], [3, 4], [2, 4], [3, 5], [2, 5], [3, 6], [2, 6], [3, 7], [2, 7]],
      '续读200条沿用两通道游标接续翻页');
    assert.equal(second.readCount, 300);
    assert.equal(threadCalls.length, 0, '普通读取不发楼中楼请求');
  });

  await check('热门通道同一页连续3次失败：放弃该通道、照常读楼中楼并收尾，之后续读零请求', async () => {
    reset();
    hotPages = [
      { is_end: false, next: '1', replies: [mainComment(1, 900, 20), mainComment(2, 800, 20), mainComment(3, 700, 20),
        ...Array.from({ length: 17 }, (_, i) => mainComment(10 + i, 10, 0))] },
      { is_end: true, next: '', replies: [] },
    ];
    timePages = [{ is_end: true, next: '', replies: Array.from({ length: 5 }, (_, i) => mainComment(500 + i, 20, 0)) }];
    threadPages.set('1', [[replyComment(80001, 1), replyComment(80002, 1)]]);
    threadPages.set('2', [[replyComment(80011, 2)]]);
    threadPages.set('3', [[replyComment(80021, 3)]]);
    mainIntercept = (url) => {
      const offset = JSON.parse(url.searchParams.get('pagination_str')).offset || '0';
      return url.searchParams.get('mode') === '3' && offset !== '0' ? serverError() : undefined;
    };
    let previous;
    let abandondedAtCall = 0;
    for (let turn = 1; turn <= 3; turn++) {
      const request = turn === 1 ? fullRequest : { ...fullRequest, append: true };
      const { snapshot } = await requireCommentsFull()(request, previous, undefined, { timings: timings() });
      previous = snapshot;
      const expectedCount = turn < 3 ? turn : 3;
      assert.deepEqual([snapshot.full.laneFailures?.hot?.count, snapshot.full.laneFailures?.hot?.page],
        [expectedCount, 2], `第 ${turn} 次调用后失败计数与页号持久化`);
      if (snapshot.full.laneAbandoned?.length) { abandondedAtCall = turn; break; }
    }
    assert.equal(abandondedAtCall, 3, '同一页第 3 次失败后放弃通道');
    assert.deepEqual(previous.full.laneAbandoned, ['hot']);
    assert.equal(previous.complete, true, '放弃后照常读楼中楼并收尾');
    assert.equal(previous.truncated, true);
    assert.deepEqual(threadCalls.map((call) => call.root), ['1', '2', '3'], '放弃后用已读主评论确定楼清单并读完楼中楼');
    assert(previous.coverage.includes('全量读取已到末尾'));
    assert(previous.coverage.includes('热门评论从第 2 页起读取失败，其后未读'));
    assert(previous.coverage.includes('另一路已读到可读末尾'));
    assert(previous.coverage.includes('放弃通道之后未读的主评论与它们下面的楼中楼未能读取'));
    assert(!previous.coverage.includes('全量读取完成'));
    assert(previous.warnings.some((text) => text.includes('热门评论从第 2 页起读取失败，其后未读的主评论与它们下面的楼中楼未能读取')));
    assert(previous.readCount, 25 + 3, '已读主评论 25 条 + 楼回复 4 条');
    const callsBefore = { main: mainFetches, reply: replyFetches, thread: threadCalls.length };
    const { snapshot: resumed } = await requireCommentsFull()({ ...fullRequest, append: true }, previous, undefined, { timings: timings() });
    assert.deepEqual([mainFetches - callsBefore.main, replyFetches - callsBefore.reply, threadCalls.length - callsBefore.thread],
      [0, 0, 0], '收尾后再续读零请求');
    assert.equal(resumed.complete, true);
    assert.equal(resumed.readCount, previous.readCount);
  });

  await check('热门通道失败2次后恢复：不放弃，照常读完且无缺口', async () => {
    reset();
    hotPages = [
      { is_end: false, next: '1', replies: [mainComment(1, 900, 20), mainComment(2, 800, 0)] },
      { is_end: true, next: '', replies: [] },
    ];
    timePages = [{ is_end: true, next: '', replies: [] }];
    threadPages.set('1', [[replyComment(90001, 1), replyComment(90002, 1)]]);
    mainIntercept = (url) => {
      const offset = JSON.parse(url.searchParams.get('pagination_str')).offset || '0';
      return url.searchParams.get('mode') === '3' && offset !== '0' ? serverError() : undefined;
    };
    let previous;
    for (let turn = 1; turn <= 2; turn++) {
      const request = turn === 1 ? fullRequest : { ...fullRequest, append: true };
      const { snapshot } = await requireCommentsFull()(request, previous, undefined, { timings: timings() });
      previous = snapshot;
      assert.equal(snapshot.full.laneFailures?.hot?.count, turn, `第 ${turn} 次失败计数`);
      assert.equal(snapshot.full.laneAbandoned?.length ?? 0, 0, '失败不足 3 次不放弃');
      assert.equal(snapshot.complete, false);
    }
    mainIntercept = null;
    const { snapshot: recovered } = await requireCommentsFull()({ ...fullRequest, append: true }, previous, undefined, { timings: timings() });
    assert.equal(recovered.complete, true);
    assert.equal(recovered.truncated, false);
    assert.equal(recovered.full.laneAbandoned?.length ?? 0, 0, '恢复后未放弃');
    assert.equal(recovered.full.laneFailures?.hot, undefined, '翻页成功后失败记录清除');
    assert(recovered.coverage.includes('全量读取完成'));
    assert(!recovered.coverage.includes('读取失败'));
    assert.equal(recovered.readCount, 4, '主评论 2 + 楼回复 2');
    assert.deepEqual(recovered.full.doneUnits, [1]);
  });

  await check('签名前置（弹幕）：view正常而nav一直失败时整体抛错、零分段请求、无单元失败，恢复后读全', async () => {
    // 用独立模块实例：保证 wbi 密钥尚未缓存（缓存 30 分钟是模块级状态）。
    const entries = await loadEntries(`wbi-danmaku-${Date.now()}-${Math.random()}`);
    assert.ok(entries.readBiliFeedbackFull, '基线没有读全能力：readBiliFeedbackFull 导出不存在');
    reset();
    navRoute = (url) => {
      navHits += 1;
      networkDown();
    };
    let navHits = 0;
    const danmakuRequest = { ...base, kind: 'danmaku', full: true };
    await assert.rejects(
      entries.readBiliFeedbackFull(danmakuRequest, undefined, undefined, { timings: timings() }),
      (error) => error instanceof Error && error.message.includes('暂时无法取得B站签名信息'),
      'nav 失败应整体抛出中文说明的错误',
    );
    assert.equal(segCalls.length, 0, '没有发出任何分段请求');
    assert.ok(navHits > 0, 'nav 被请求过');
    navRoute = null;
    const { snapshot } = await entries.readBiliFeedbackFull(danmakuRequest, undefined, undefined, { timings: timings() });
    assert.equal(snapshot.complete, true, '恢复后从头读全（时长900秒=3段）');
    assert.deepEqual(snapshot.full.failedUnits, [], '无失败单元');
    assert.deepEqual(snapshot.full.doneUnits, [1, 2, 3]);
    assert.equal(snapshot.readCount, 3);
  });

  await check('签名前置（评论）：nav一直失败时整体抛错、零主评论/楼中楼请求，恢复后读全', async () => {
    const entries = await loadEntries(`wbi-comments-${Date.now()}-${Math.random()}`);
    requireCommentsFull();
    reset();
    navRoute = () => navBroken();
    let mainHits = 0;
    mainIntercept = () => { mainHits += 1; return undefined; };
    await assert.rejects(
      entries.readCommentsFull(fullRequest, undefined, undefined, { timings: timings() }),
      (error) => error instanceof Error && error.message.includes('暂时无法取得B站签名信息'),
    );
    assert.equal(mainHits, 0, '没有发出任何主评论请求');
    assert.equal(threadCalls.length, 0, '没有发出任何楼中楼请求');
    navRoute = null;
    mainIntercept = null;
    reset();
    hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 10, 0)] }];
    timePages = [{ is_end: true, next: '', replies: [] }];
    const { snapshot } = await entries.readCommentsFull(fullRequest, undefined, undefined, { timings: timings() });
    assert.equal(snapshot.complete, true, '恢复后从头读全');
    assert.equal(snapshot.readCount, 1);
    assert.deepEqual(snapshot.full.doneUnits, []);
  });

  console.log(`SUMMARY ${passed}/${passed + failed} passed`);
  if (failed) process.exitCode = 1;
} finally {
  globalThis.fetch = originalFetch;
  const resolved = await fs.realpath(temporary);
  if (path.dirname(resolved).toLowerCase() !== (await fs.realpath(scratch)).toLowerCase() || !path.basename(resolved).startsWith('comments-full-')) throw new Error('Unexpected temporary directory');
  await fs.rm(resolved, { recursive: true, force: true });
}
