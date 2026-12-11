// 评论读取「未登录提示」定向回归（E2）。所有网络响应均来自本测试的确定性夹具，不联网、不读取用户数据。
// 背景（0.5.5 实测）：带游客 Cookie 的请求，主评论接口热门/近期两路各只返回 3 条且 is_end=true，
// 而普通读取回执 coverage 会说「已到达本次排序接口的可读末尾」——模型无从知道这是未登录所致。
// 登录态来自 nav 接口 data.isLogin：已登录结果随签名密钥缓存 30 分钟（登录路径零额外请求）；
// 未登录不缓存（每次评论读取重新确认）；取不到登录态按「未知」处理，绝不让评论读取失败。
// 未登录标记分两路：快照 coverage 末尾追加事实说明（界面「参考资料」会显示 coverage，只写事实）；
// 面向模型的转述指令不进快照（快照 coverage/warnings 会显示给用户），由模型侧入口按快照
// guest 标记追加；读全回执与最终证据由编排层显式写入事实与指令。
// 同一次读取内 nav 失败只请求一次：登录态检查与签名共用同一次请求（含失败结果复用），
// 每次读取开始清除失败结果，下一次读取重新确认。
// 覆盖：
//   a 未登录（nav isLogin=false）：普通评论读取成功，coverage 末尾含事实、warnings 不含指令、guest=true
//   b 登录（isLogin=true）：不含标记；同实例第二次读取零 nav 请求（登录路径不新增请求）
//   c 未登录不缓存：第二次读取仍有 nav 请求（重新确认），标记照常追加
//   d 登录态未知（nav 响应有合法签名密钥但无 isLogin 字段）：读取成功、不含标记
//   e nav 网络失败：同一次普通评论读取 nav 只请求 1 次，失败信息为既有签名/通道错误、不含登录文案
//   e2 nav 网络失败读全：整体报签名错误、nav 只请求 1 次；下一次读取清除失败结果并重新请求成功
//   f 弹幕读取不加标记，nav 请求数与既有签名路径一致
//   g 读全：未登录 coverage 末尾含事实、warnings 不含指令、guest=true；登录不含且第二次读取零 nav 请求；未知读取成功不含
// 运行：node qa/harness/guest-login-note-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const require = createRequire(path.join(root, 'package.json'));
const { build } = require('esbuild');
const scratch = path.join(root, '.scratch');
await fs.mkdir(scratch, { recursive: true });
const temporary = await fs.mkdtemp(path.join(scratch, 'guest-login-note-'));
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

// 每个用例组独立打包（marker 使产物不同）：wbi 密钥/登录态缓存是模块级状态，
// 用例之间不得互相污染缓存。
const importFrom = (marker) => build({
  stdin: {
    contents: `
import { readBiliFeedback } from './src/lib/bili-feedback';
import { readCommentsFull } from './src/lib/bili-comments-full';
import { formatFeedbackRecords } from './src/shared/video-feedback';
export { readBiliFeedback, readCommentsFull, formatFeedbackRecords };
export const instanceId = ${JSON.stringify(marker)};
`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'silent',
}).then((result) => import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`));

const json = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
const video = { aid: 100, bvid: 'BV1GTEST', title: '未登录提示测试视频', pages: [{ page: 1, cid: 200, duration: 900 }], stat: { reply: 590, danmaku: 1613 } };
const base = { ref: { bvid: 'BV1GTEST', page: 1 }, url: 'https://www.bilibili.com/video/BV1GTEST', title: '未登录提示测试视频' };
const fullRequest = { ...base, kind: 'comments', full: true };

function mainComment(id) {
  return { rpid_str: String(id), content: { message: `主评论${id}` }, member: { uname: `用户${id}` },
    ctime: 1700000000 + id, like: id, rcount: 0, root: 0, parent: 0, replies: [] };
}
// 两通道各两页、每页 6 条：默认读取一批即可读完（模拟游客拿到的极少量主评论），
// count=6 的第一批则留出第二页供续读用例验证 nav 请求次数。
const lanePages = (start) => [
  { is_end: false, next: '1', replies: [1, 2, 3, 4, 5, 6].map((i) => mainComment(start + i)) },
  { is_end: true, next: '', replies: [1, 2, 3, 4, 5, 6].map((i) => mainComment(start + 10 + i)) },
];
const guestLanes = { hot: lanePages(0), time: lanePages(40) };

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
const segPacket = (segment) => new Response(new Uint8Array([dm(segment, (segment - 1) * 360 + 10, `分段 ${segment} 弹幕`)].flat()));
const fullTimings = { requestGapMs: 0, throttleRetryWaitMs: 0, now: () => 0, wait: async () => {} };

// ---- nav 夹具开关：navIsLogin=null = 响应不含 isLogin 字段（未知）；true/false 指定登录态；navDown = 网络失败 ----
let navIsLogin = null;
let navDown = false;
let navCalls = 0;
let mainCalls = [];
let segCalls = [];
let lanes = guestLanes;

const reset = () => {
  navIsLogin = null;
  navDown = false;
  navCalls = 0;
  mainCalls = [];
  segCalls = [];
  lanes = guestLanes;
};

globalThis.fetch = async (input, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(input));
  if (url.pathname.endsWith('/nav')) {
    navCalls++;
    if (navDown) throw new TypeError('Failed to fetch');
    const data = { wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } };
    if (navIsLogin !== null) data.isLogin = navIsLogin;
    return json(data);
  }
  if (url.pathname.endsWith('/view')) return json(video);
  if (url.pathname === '/x/v2/reply/wbi/main') {
    const mode = url.searchParams.get('mode');
    const offset = JSON.parse(url.searchParams.get('pagination_str')).offset || '0';
    const page = (mode === '3' ? lanes.hot : lanes.time)[Number(offset)];
    if (!page) throw new Error(`unexpected main page mode=${mode} offset=${offset}`);
    mainCalls.push({ mode: Number(mode), offset: Number(offset) });
    return json({ cursor: { is_end: page.is_end, pagination_reply: { next_offset: page.next } }, replies: page.replies, top_replies: [] });
  }
  if (url.pathname.endsWith('seg.so')) {
    segCalls.push(url.searchParams.get('segment_index'));
    return segPacket(Number(url.searchParams.get('segment_index')));
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

const FACT_PARTS = ['B站当前未登录', '未登录状态下无法获取全部评论', '只开放极少量主评论', '登录 B 站后可读取全部'];
/** 未登录标记的两路断言：coverage 末尾只写事实，转述指令不进快照（coverage/warnings 会显示给用户），
 *  由模型侧入口按快照 guest 标记追加；界面「查看/复制已读取原文」（formatFeedbackRecords）
 *  含事实说明但不含指令。 */
const assertGuestMarking = (snapshot, label, formatFeedbackRecords) => {
  for (const part of FACT_PARTS) assert.ok(snapshot.coverage.includes(part), `${label}：coverage 应含「${part}」，实际：${snapshot.coverage}`);
  assert.ok(snapshot.coverage.trimEnd().endsWith('登录 B 站后可读取全部。'), `${label}：事实说明应追加在 coverage 末尾`);
  assert.ok(!snapshot.coverage.includes('请向用户明确说明'), `${label}：coverage 不得包含面向模型的指令句（界面会显示 coverage）`);
  assert.ok(snapshot.warnings.every((text) => !text.includes('请向用户明确说明')), `${label}：warnings 不得包含面向模型的指令句（界面会显示 warnings）`);
  assert.equal(snapshot.guest, true, `${label}：guest 标记应为 true（模型侧入口据此追加指令）`);
  const shown = formatFeedbackRecords(snapshot);
  assert.ok(shown.includes('B站当前未登录') && shown.includes('登录 B 站后可读取全部'), `${label}：参考资料原文应含事实说明`);
  assert.ok(!shown.includes('请向用户明确说明'), `${label}：参考资料原文不得包含面向模型的指令句`);
};
const assertNoMarking = (snapshot, label, formatFeedbackRecords) => {
  assert.ok(!snapshot.coverage.includes('未登录'), `${label}：coverage 不应含未登录说明，实际：${snapshot.coverage}`);
  assert.ok(snapshot.warnings.every((text) => !text.includes('请向用户明确说明')), `${label}：warnings 不应携带未登录指令`);
  assert.ok(snapshot.guest !== true, `${label}：guest 标记不应为 true`);
  const shown = formatFeedbackRecords(snapshot);
  assert.ok(!shown.includes('未登录') && !shown.includes('请向用户明确说明'), `${label}：参考资料原文不应含未登录事实或指令`);
};

try {
  // ---- (a) 未登录：普通评论读取成功，coverage 末尾含事实、warnings 不含指令、guest=true ----
  await check('a-未登录普通评论读取coverage末尾含事实且指令不进快照', async () => {
    const { readBiliFeedback, formatFeedbackRecords } = await importFrom('guest-a');
    reset();
    navIsLogin = false;
    const snapshot = await readBiliFeedback({ ...base, kind: 'comments' });
    assert.equal(snapshot.readCount, 24, '两通道各两页共 24 条全部读完');
    assert.equal(snapshot.complete, true, '夹具两路 is_end=true，快照按到末尾判定（标记用于纠正这一误判）');
    assertGuestMarking(snapshot, '未登录时应含标记', formatFeedbackRecords);
  });

  // ---- (b) 登录：不含标记；第二次读取零 nav 请求（登录态随签名密钥缓存，登录路径不新增请求） ----
  await check('b-登录读取不含标记且第二次读取零nav请求', async () => {
    const { readBiliFeedback, formatFeedbackRecords } = await importFrom('guest-b');
    reset();
    navIsLogin = true;
    const first = await readBiliFeedback({ ...base, kind: 'comments', count: 6 });
    assert.equal(navCalls, 1, '首次读取：登录态与签名共用同一次 nav 响应');
    assert.equal(first.readCount, 6);
    assertNoMarking(first, '登录时不应含标记', formatFeedbackRecords);
    const navBefore = navCalls;
    const second = await readBiliFeedback({ ...base, kind: 'comments', append: true, count: 6 }, first);
    assert.equal(navCalls - navBefore, 0, '30 分钟内的第二次读取：登录态与签名密钥均命中缓存，零 nav 请求');
    assert.equal(second.readCount, 12, '续读 count=6 接续两通道第二页（累计 12 条）');
    assertNoMarking(second, '续读同样不应含标记', formatFeedbackRecords);
  });

  // ---- (c) 未登录不缓存：每次读取都重新确认（第二次读取仍有 nav 请求） ----
  await check('c-未登录不缓存每次读取重新确认', async () => {
    const { readBiliFeedback, formatFeedbackRecords } = await importFrom('guest-c');
    reset();
    navIsLogin = false;
    const first = await readBiliFeedback({ ...base, kind: 'comments', count: 6 });
    assert.equal(navCalls, 1);
    assertGuestMarking(first, '第一批应含标记', formatFeedbackRecords);
    const navBefore = navCalls;
    const second = await readBiliFeedback({ ...base, kind: 'comments', append: true, count: 6 }, first);
    assert.equal(navCalls - navBefore, 1, '未登录不缓存：第二次读取重新确认登录态（1 次轻量请求）');
    assert.equal(second.readCount, 12);
    assertGuestMarking(second, '第二批应含标记', formatFeedbackRecords);
  });

  // ---- (d) 登录态未知（响应无 isLogin 字段）：读取成功、不含标记 ----
  await check('d-登录态未知时读取成功且不含标记', async () => {
    const { readBiliFeedback, formatFeedbackRecords } = await importFrom('guest-d');
    reset();
    navIsLogin = null;
    const snapshot = await readBiliFeedback({ ...base, kind: 'comments' });
    assert.equal(snapshot.readCount, 24, '登录态未知不影响读取成功');
    assertNoMarking(snapshot, '未知时不应添加未登录标记', formatFeedbackRecords);
  });

  // ---- (e) nav 网络失败：同一次普通读取 nav 只请求 1 次，失败信息为既有签名/通道错误、不含登录文案 ----
  await check('e-nav网络失败普通读取nav只请求一次且不引入登录错误', async () => {
    const { readBiliFeedback } = await importFrom('guest-e');
    reset();
    navDown = true;
    await assert.rejects(readBiliFeedback({ ...base, kind: 'comments' }), (error) => {
      assert.match(error.message, /评论读取未完成/, `失败信息应是既有通道读取错误，实际：${error.message}`);
      assert.ok(!error.message.includes('登录'), `登录态获取失败不得引入登录相关错误文案，实际：${error.message}`);
      return true;
    });
    assert.equal(navCalls, 1, '同一次读取内登录态检查与签名共用同一次失败的 nav 请求');
  });

  // ---- (e2) nav 网络失败读全：整体报签名错误、nav 只请求 1 次；下一次读取清除失败结果并成功 ----
  await check('e2-nav失败读全整体报错nav只请求一次且下次读取恢复', async () => {
    const { readCommentsFull, formatFeedbackRecords } = await importFrom('guest-j');
    reset();
    navDown = true;
    await assert.rejects(readCommentsFull(fullRequest, undefined, undefined, { timings: fullTimings }), (error) => {
      assert.match(error.message, /暂时无法取得B站签名信息/, `读全应按签名前置整体报错，实际：${error.message}`);
      return true;
    });
    assert.equal(navCalls, 1, '同一次读全调用内登录态检查与签名前置共用同一次失败的 nav 请求');
    navDown = false;
    navIsLogin = false;
    const { snapshot } = await readCommentsFull(fullRequest, undefined, undefined, { timings: fullTimings });
    assert.equal(snapshot.complete, true, '下一次读取开始时清除失败结果，重新请求并成功');
    assert.equal(navCalls, 2, '恢复后的读取重新请求 nav（每次读取至多一次）');
    assertGuestMarking(snapshot, '恢复后未登录标记照常追加', formatFeedbackRecords);
  });

  // ---- (f) 弹幕读取不加标记，nav 请求数与既有签名路径一致 ----
  await check('f-未登录弹幕读取不含标记', async () => {
    const { readBiliFeedback, formatFeedbackRecords } = await importFrom('guest-f');
    reset();
    navIsLogin = false;
    const snapshot = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 350 });
    assertNoMarking(snapshot, '弹幕读取不应含未登录标记', formatFeedbackRecords);
    assert.equal(navCalls, 1, '弹幕路径仅既有签名请求一次 nav');
    assert.deepEqual(segCalls, ['1', '2'], '弹幕分段请求序列不变');
  });

  // ---- (g) 读全：未登录 coverage 末尾含事实、warnings 不含指令、guest=true；登录不含且第二次读取零 nav 请求；未知读取成功不含 ----
  await check('g-读全未登录coverage末尾含事实且指令不进快照', async () => {
    const { readCommentsFull, formatFeedbackRecords } = await importFrom('guest-g');
    reset();
    navIsLogin = false;
    const { snapshot } = await readCommentsFull(fullRequest, undefined, undefined, { timings: fullTimings });
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.readCount, 24);
    assertGuestMarking(snapshot, '读全未登录时应含标记', formatFeedbackRecords);
    assert.ok(snapshot.coverage.includes('未登录可读范围已读完'), '读全 coverage 抬头应限定到未登录可读范围');
    assert.ok(!snapshot.coverage.includes('全量读取完成'), '未登录时 coverage 不得再以「全量读取完成」抬头');
  });
  await check('g-读全登录不含标记且第二次读取零nav请求', async () => {
    const { readCommentsFull, formatFeedbackRecords } = await importFrom('guest-h');
    reset();
    navIsLogin = true;
    const first = await readCommentsFull(fullRequest, undefined, undefined, { timings: fullTimings });
    assert.equal(navCalls, 1, '首次读全：登录态与签名前置共用同一次 nav 响应');
    assert.equal(first.snapshot.readCount, 24);
    assertNoMarking(first.snapshot, '读全登录时不应含标记', formatFeedbackRecords);
    assert.ok(first.snapshot.coverage.includes('全量读取完成'), '登录时读全 coverage 抬头保持原样');
    const navBefore = navCalls;
    const second = await readCommentsFull({ ...fullRequest, append: true }, first.snapshot, undefined, { timings: fullTimings });
    assert.equal(navCalls - navBefore, 0, '登录读全第二次调用：登录态与签名密钥均命中缓存，零 nav 请求');
    assert.equal(second.snapshot.complete, true, '已读完的读全续读仍按完成收尾');
    assertNoMarking(second.snapshot, '读全续读不应含标记', formatFeedbackRecords);
  });
  await check('g-读全登录态未知读取成功不含标记', async () => {
    const { readCommentsFull, formatFeedbackRecords } = await importFrom('guest-i');
    reset();
    navIsLogin = null;
    const { snapshot } = await readCommentsFull(fullRequest, undefined, undefined, { timings: fullTimings });
    assert.equal(snapshot.complete, true, '登录态未知不影响读全成功');
    assertNoMarking(snapshot, '未知时不应添加未登录标记', formatFeedbackRecords);
    assert.ok(snapshot.coverage.includes('全量读取完成'), '登录态未知时读全 coverage 抬头保持原样（逐字不变）');
  });
} finally {
  globalThis.fetch = originalFetch;
  await fs.rm(temporary, { recursive: true, force: true }).catch(() => undefined);
}

console.log(`SUMMARY ${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
