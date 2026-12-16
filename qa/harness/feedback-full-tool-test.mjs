// 弹幕「一次读全」工具层白盒测试。写法同 quote-guard-unit-test.mjs：esbuild 内存打包真实
// chat.ts 源码（含 chat-feedback-full.ts / bili-feedback-full.ts 全链路）、隔离的内存 Chrome
// 环境、桩 fetch（B站接口走夹具、LLM 走 127.0.0.1 桩 SSE），经真实的 chat Port 发 chat.start。
// 覆盖：full=true 首批回进度回执（不含大段原文）并保存快照；append 续读到完成后最后一批
// 返回归并证据；桩模型摘要失败不中断读取且证据如实标注；被限流时回执如实且之后零请求；
// 不带 full 时请求体与基线一致；kind=comments 且 full=true 返回占位回执。
// 用法：node qa/harness/feedback-full-tool-test.mjs
//   PS_SRC_ROOT=<源码根目录>  指定要打包的源码根目录（默认本 worktree 根目录），
//                             用于对改动前基线的反向验证（基线无读全模块，打包即失败）。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(import.meta.dirname, '../../package.json'))('esbuild');

const bundle = await build({
  stdin: {
    contents: `
import { registerChatPort, CHAT_TOOLS } from './src/background/chat';
export { registerChatPort, CHAT_TOOLS };
`,
    resolveDir: srcRoot,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  logLevel: 'silent',
});
const { registerChatPort, CHAT_TOOLS } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

// 反向验证支持：基线的 read_video_feedback 工具定义没有 full 参数，读全用例逐条以
// 「基线没有读全能力」记 FAIL；「不带 full 行为不变」用例在基线上照常运行并应通过。
const fullCapable = (() => {
  try {
    const definition = CHAT_TOOLS?.find((tool) => tool?.function?.name === 'read_video_feedback');
    return !!definition?.function?.parameters?.properties?.full;
  } catch {
    return false;
  }
})();
const requireCapable = () => {
  if (!fullCapable) throw new Error('基线没有读全能力：read_video_feedback 工具定义没有 full 参数');
};

// ---- 隔离内存 Chrome 环境（同 search-list-unit-test.mjs）----
const localStore = new Map();
const syncStore = new Map();
const makeStorage = (store) => ({
  async get(keys) {
    const list = keys == null ? [...store.keys()] : typeof keys === 'string' ? [keys] : keys;
    return Object.fromEntries(list.filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))]));
  },
  async set(values) {
    for (const [k, v] of Object.entries(values)) store.set(k, structuredClone(v));
  },
  async remove(keys) {
    for (const k of typeof keys === 'string' ? [keys] : keys) store.delete(k);
  },
});
const mkListener = () => ({ addListener(fn) { this.call = fn; } });
const onConnect = mkListener();
globalThis.chrome = {
  storage: { local: makeStorage(localStore), sync: makeStorage(syncStore) },
  runtime: { onConnect, getPlatformInfo() {} },
  permissions: { async contains() { return true; } },
  tabs: { async sendMessage() { return { ok: false }; } },
};
registerChatPort();

const PORT = 47901;
const LIMITS = { contextWindow: 128_000, maxInputTokens: 96_000, maxOutputTokens: 4096 };
const BV = 'BV1FULLTEST';
const CID = 2100;

// ---- B站夹具 ----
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
    ...numberField(4, 25), ...numberField(5, 0xffffff), ...textField(6, 'anonymous-hash'),
    ...textField(7, text), ...numberField(8, 1700000000)];
  return [10, ...integer(bytes.length), ...bytes];
}
const segPacket = (segment) => new Response(new Uint8Array([dm(segment, (segment - 1) * 360 + 10, `分段 ${segment} 原文`)].flat()));
const jsonOk = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
const limited = () => new Response(JSON.stringify({ code: -352, message: '请求被限流', data: null }), { headers: { 'content-type': 'application/json' } });

let bilibiliSegments = 30;
let throttleSegment = 0;
let segCalls = [];
let biliCalls = 0;
globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === 'api.bilibili.com') {
    biliCalls++;
    if (url.pathname.endsWith('/nav')) {
      return jsonOk({ wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } });
    }
    if (url.pathname.endsWith('/view')) {
      return jsonOk({ aid: 300, bvid: BV, title: '读全白盒视频', pages: [{ page: 1, cid: CID, duration: bilibiliSegments * 360 }] });
    }
    if (url.pathname.endsWith('/reply/wbi/main')) {
      // 评论读全（kind=comments 且 full=true）的最小夹具：两通道一次到头、无楼中楼。
      return jsonOk({ cursor: { is_end: true, pagination_reply: { next_offset: '' } }, replies: [] });
    }
    if (url.pathname.endsWith('seg.so')) {
      const segment = Number(url.searchParams.get('segment_index'));
      segCalls.push(segment);
      if (throttleSegment && segment === throttleSegment) return limited();
      return segPacket(segment);
    }
    throw new Error(`unexpected bilibili fetch: ${url.href}`);
  }
  if (url.hostname === '127.0.0.1' && url.port === String(PORT)) {
    const body = JSON.parse(options.body);
    if (!turnHandler) throw new Error('mock 没有应答计划');
    return turnHandler(body, requestIdx++);
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

// ---- LLM SSE 夹具（chat-completions）----
const chatSse = (choices) => new Response(
  choices.map((c) => `data: ${JSON.stringify({ choices: [c] })}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
);
const chatAnswer = (content) => chatSse([{ delta: { content } }, { delta: {}, finish_reason: 'stop' }]);
const chatTool = (name, args, id) => chatSse([
  { delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
  { delta: {}, finish_reason: 'tool_calls' },
]);
const summarizeError = () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 });

const isSummarizeRequest = (body) => String(body.messages?.[0]?.content ?? '').includes('你在为另一个回答步骤');
const lastToolReceipt = (body) => [...(body.messages ?? [])].reverse().find((m) => m.role === 'tool')?.content ?? '';

function setupSession(sessionId, question) {
  localStore.clear();
  syncStore.clear();
  localStore.set('ps.modelProfiles.local', [{
    id: 'ff-p', name: 'FF', provider: '自定义', protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'ff-model', limits: LIMITS,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'ff-p' });
  localStore.set('ps.sessions', [sessionId]);
  localStore.set(`ps.s.${sessionId}`, {
    id: sessionId, title: '读全会话',
    messages: [
      { role: 'user', content: question, ts: 1000 },
      { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 1001 },
    ],
    createdAt: 1, updatedAt: 1,
  });
}

async function runTurn(sessionId, pageCtx) {
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
  onConnect.call(port);
  const events = [];
  const terminal = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { port.onMessage.call({ type: 'chat.stop' }); reject(new Error('chat port timeout')); }, 60_000);
    port.postMessage = (ev) => {
      events.push(ev);
      if (!['done', 'error'].includes(ev.type)) return;
      clearTimeout(timer);
      resolve(ev);
    };
    port.onMessage.call({ type: 'chat.start', sessionId, mid: `mid_${sessionId}`, session: localStore.get(`ps.s.${sessionId}`), pageCtx });
  });
  return { terminal, events };
}

const pageCtx = { isBili: true, title: '读全白盒视频', url: `https://www.bilibili.com/video/${BV}`, bili: { bvid: BV, page: 1 } };

const originalToolFetch = globalThis.fetch;
let turnHandler = null;
let requestIdx = 0;
const results = [];
function record(id, pass, detail) {
  results.push({ id, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id}`);
  if (!pass) console.log(`  -> ${detail}`);
}
async function test(id, fn) {
  try {
    await fn();
    record(id, true, '');
  } catch (e) {
    record(id, false, e.message ?? String(e));
  }
}

// ---- 用例 1：full=true 分批读全，最后返回归并证据，快照完整落盘 ----
{
  const sessionId = 'ff1';
  setupSession(sessionId, '把这个视频的全部弹幕读一遍');
  bilibiliSegments = 30;
  throttleSegment = 0;
  segCalls = [];
  biliCalls = 0;
  let summarizeCount = 0;
  let progressReceipt = '';
  let evidenceReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizeCount++;
      return chatAnswer(`笔记${summarizeCount}：本批弹幕以“分段原文”为主，集中在各段开头。`);
    }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_ff1_a');
    if (toolRounds === 1) {
      progressReceipt = lastToolReceipt(body);
      return chatTool('read_video_feedback', { kind: 'danmaku', full: true, append: true }, 'call_ff1_b');
    }
    if (toolRounds === 2) {
      evidenceReceipt = lastToolReceipt(body);
      return chatAnswer('FULL_DONE：全部弹幕已读完。');
    }
    return chatAnswer('FULL_DONE：全部弹幕已读完。');
  };
  requestIdx = 0;
  await test('full-进度回执不含原文并指引续读', async () => {
    requireCapable();
    // 触发整轮对话（断言在后续 test 块中消费捕获的回执）
    const res = await runTurn(sessionId, pageCtx);
    assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
    assert.ok(progressReceipt, '应捕获到第一批进度回执');
    assert(progressReceipt.includes('弹幕全量读取｜进行中'), `进度回执抬头：${progressReceipt.slice(0, 160)}`);
    assert(progressReceipt.includes('共 30 个 6 分钟分段'));
    assert(progressReceipt.includes('已读完 24/30 段'));
    assert(progressReceipt.includes('本次读到第 1–24 段'));
    assert(progressReceipt.includes('append=true'), '应指引模型带 append=true 续读');
    assert(progressReceipt.includes('进度已保存'));
    assert(progressReceipt.includes('笔记1'), '续读回执应在预算内带上本批笔记');
    assert(progressReceipt.indexOf('笔记1') < progressReceipt.indexOf('append=true'), '参数提示应在笔记说明之后（放最后）');
    assert(!progressReceipt.includes('[0:'), '进度回执不应包含原文行（可带笔记，不带原文）');
    assert(evidenceReceipt, '应捕获到最终证据回执');
    assert(evidenceReceipt.includes('【弹幕全量读取｜读全白盒视频'), `证据抬头：${evidenceReceipt.slice(0, 200)}`);
    assert(evidenceReceipt.includes('已按顺序读完本分P全部 30 个 6 分钟分段'));
    assert(evidenceReceipt.includes('第 1 批') && evidenceReceipt.includes('笔记1'), '证据应含第1批笔记');
    assert(evidenceReceipt.includes('第 2 批') && evidenceReceipt.includes('笔记2'), '证据应含第2批笔记');
    assert(evidenceReceipt.includes('不保证等于站点统计的总数'), '证据应如实交代读全口径');
  });
  await test('full-读全快照完整落盘且每段恰好请求一次', () => {
    requireCapable();
    assert.equal(segCalls.length, 30, `分段请求共30次，实际 ${JSON.stringify(segCalls)}`);
    assert.deepEqual(segCalls, Array.from({ length: 30 }, (_, i) => i + 1), '每段恰好一次、按顺序');
    assert.equal(summarizeCount, 2, `两批各摘要一次，实际 ${summarizeCount}`);
    const snapshot = localStore.get(`ps.fb.${sessionId}`)?.at(-1);
    assert.ok(snapshot, '应保存读全快照');
    assert.equal(snapshot.key, `danmaku-full:${CID}`);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.readCount, 30);
    assert.equal(snapshot.full.notes.length, 2);
    assert.equal(snapshot.full.batches, 2);
    assert(snapshot.full.notes.every((note) => note.text && note.text.length > 0), '两批笔记均已生成');
    assert(snapshot.coverage.includes('全量读取完成'));
    assert(snapshot.coverage.includes('已按顺序读完 30/30 段'));
    assert(snapshot.coverage.includes('已覆盖 0:00–180:00'));
    assert(!snapshot.coverage.includes('startSec') && !snapshot.coverage.includes('append'));
  });
}

// ---- 用例 2：摘要失败不中断读取，证据如实标注 ----
{
  const sessionId = 'ff2';
  setupSession(sessionId, '把这个视频的全部弹幕读一遍');
  bilibiliSegments = 30;
  throttleSegment = 0;
  segCalls = [];
  let evidenceReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return summarizeError();
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_ff2_a');
    if (toolRounds === 1) return chatTool('read_video_feedback', { kind: 'danmaku', full: true, append: true }, 'call_ff2_b');
    if (toolRounds === 2) evidenceReceipt = lastToolReceipt(body);
    return chatAnswer('FF2_DONE');
  };
  requestIdx = 0;
  await test('summary-fail-摘要失败不中断读取且证据标注未生成', async () => {
    requireCapable();
    const res = await runTurn(sessionId, pageCtx);
    assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
    assert.equal(segCalls.length, 30, '读取不因摘要失败中断');
    const snapshot = localStore.get(`ps.fb.${sessionId}`)?.at(-1);
    assert.equal(snapshot.full.notes.length, 2);
    assert(snapshot.full.notes.every((note) => note.text === null && note.error), '两批笔记均记为未能生成');
    assert(evidenceReceipt, '应捕获到最终证据回执');
    assert(evidenceReceipt.includes('笔记未能生成'), `证据应标注笔记未生成：${evidenceReceipt.slice(0, 300)}`);
    assert(evidenceReceipt.includes('第 1 批') && evidenceReceipt.includes('第 2 批'), '两批的缺口都应标注');
  });
}

// ---- 用例 3：限流立即停批、回执如实、之后零请求 ----
{
  const sessionId = 'ff3';
  setupSession(sessionId, '把这个视频的全部弹幕读一遍');
  bilibiliSegments = 30;
  throttleSegment = 25;
  segCalls = [];
  let throttleReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('笔记：本批弹幕正常。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_ff3_a');
    if (toolRounds === 1) return chatTool('read_video_feedback', { kind: 'danmaku', full: true, append: true }, 'call_ff3_b');
    if (toolRounds === 2) throttleReceipt = lastToolReceipt(body);
    return chatAnswer('THROTTLE_ANSWER：读取被B站限流暂停了。');
  };
  requestIdx = 0;
  await test('throttle-限流停批零后续请求且回执如实', async () => {
    requireCapable();
    const res = await runTurn(sessionId, pageCtx);
    assert.equal(res.terminal.type, 'done');
    assert.equal(segCalls.length, 26, `限流后零请求：前24段+第25段两次，实际 ${segCalls.length}`);
    assert.ok(segCalls.every((n) => n <= 25), '第25段之后不再发任何分段请求');
    const snapshot = localStore.get(`ps.fb.${sessionId}`)?.at(-1);
    assert.equal(snapshot.complete, false);
    assert.deepEqual(snapshot.full.blockedUnits, [25]);
    assert.equal(snapshot.full.throttled, true);
    assert.equal(snapshot.full.doneUnits.length, 24);
  });
  await test('throttle-限流回执如实说明且不催促重试', () => {
    requireCapable();
    assert.ok(throttleReceipt, '应捕获到限流回执');
    assert(throttleReceipt.includes('弹幕全量读取｜被B站限流暂停'));
    assert(throttleReceipt.includes('B站暂时限制了读取'));
    assert(throttleReceipt.includes('第 25 段'));
    assert(throttleReceipt.includes('没有再发出请求'));
    assert(throttleReceipt.includes('不要立刻重试'));
    assert(throttleReceipt.includes('append=true'), '应说明稍后如何从断点继续');
    assert(throttleReceipt.includes('进度已保存'));
    assert(!throttleReceipt.includes('原文'), '限流回执不应包含原文内容');
    const snapshot = localStore.get(`ps.fb.${sessionId}`)?.at(-1);
    assert(snapshot.coverage.includes('被限流未读分段：第 25 段'));
    assert(snapshot.coverage.includes('尚未读取第 25–30 段'));
  });
}

// ---- 用例 4：不带 full 的窗口读取与基线一致 ----
{
  const sessionId = 'ff4';
  setupSession(sessionId, '刚才那段弹幕说了什么');
  bilibiliSegments = 6;
  throttleSegment = 0;
  segCalls = [];
  biliCalls = 0;
  let seenReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('笔记：忽略。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', scope: 'window', position: 350 }, 'call_ff4_a');
    seenReceipt = lastToolReceipt(body);
    return chatAnswer('FF4_DONE');
  };
  requestIdx = 0;
  await test('nofull-窗口读取请求序列与基线一致且回执带原文', async () => {
    const res = await runTurn(sessionId, pageCtx);
    assert.equal(res.terminal.type, 'done');
    assert.deepEqual(segCalls, [1, 2], '窗口读取仍取跨边界两段');
    assert(seenReceipt.includes('已覆盖 5:20–6:00'), `回执应带基线覆盖文案：${seenReceipt.slice(0, 200)}`);
    assert(seenReceipt.includes('[6:10]'), '回执应包含原文样本行');
    const snapshot = localStore.get(`ps.fb.${sessionId}`)?.at(-1);
    assert.equal(snapshot.key.startsWith(`danmaku:${CID}:window`), true);
    assert.equal(snapshot.full, undefined, '普通读取不写读全状态');
  });
}

// ---- 用例 5：comments + full=true 走真实评论读全路径（分发到 runCommentsFullRead）----
// 路 D 后显式 full=true 一批读完且放得下时原文直给：本用例夹具两通道一次到头（0 条评论），
// 回执为「已读全」说明头＋coverage＋原文区说明（不再走批次笔记归并的最终证据）。
{
  const sessionId = 'ff5';
  setupSession(sessionId, '把全部评论都读一遍');
  bilibiliSegments = 6;
  throttleSegment = 0;
  segCalls = [];
  biliCalls = 0;
  let seenReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('笔记：忽略。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_ff5_a');
    seenReceipt = lastToolReceipt(body);
    return chatAnswer('FF5_DONE');
  };
  requestIdx = 0;
  await test('comments-full-分发到评论读全且一批读完放得下时原文直给', async () => {
    requireCapable();
    const res = await runTurn(sessionId, pageCtx);
    assert.equal(res.terminal.type, 'done');
    assert.ok(seenReceipt.includes('【已读全｜读全白盒视频'), `读全直给抬头：${seenReceipt.slice(0, 200)}`);
    assert(seenReceipt.includes('共读取主评论 0 条、楼中楼回复 0 条'), `夹具两通道一次到头（0 条）：${seenReceipt.slice(0, 300)}`);
    assert(seenReceipt.includes('以下为全部原文'), '直给回执应说明以下为原文');
    assert(seenReceipt.includes('不保证等于站点统计的总数'), 'coverage 应交代读全口径');
    assert.ok(biliCalls > 0, `应发出B站请求（view/nav/主评论两通道），实际 ${biliCalls}`);
    const snapshot = localStore.get(`ps.fb.${sessionId}`)?.at(-1);
    assert.ok(snapshot, '评论读全快照应落盘');
    assert.equal(snapshot.key, 'comments-full:300');
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.kind, 'comments');
  });
}

// ---- 用例 6：窄预算下批内分块摘要，每条原文都进过笔记 ----
{
  const sessionId = 'ff6';
  setupSession(sessionId, '把这个视频的全部弹幕读一遍');
  // 3 个分段、每段 80 条长弹幕：一批 240 条原文远超窄预算，必须分块摘要。
  bilibiliSegments = 3;
  throttleSegment = 0;
  segCalls = [];
  biliCalls = 0;
  const texts = [];
  for (let segment = 1; segment <= 2; segment++) {
    for (let i = 0; i < 80; i++) texts.push(`分段${segment}观点${i}：` + '详细论述内容。'.repeat(5));
  }
  // 实测首轮请求固定开销约 5560 token（系统提示＋工具定义＋问题；长文轮新增系统提示指引一句与
  // read_chat_reference 的 chapter 参数说明后约 +510），取刚好放得下的窄预算。约束轮是携带全部
  // 块笔记的最终证据轮：6000 档该轮已超限报「超出模型可用输入预算」。路 D 后系统提示与工具
  // 描述写明整体读取指引，固定开销再增约 80 字：6300 档最终证据放不下、被归并摘要与回执压缩
  // 掩盖，6900 档实测刚好通过（原文 240 条仍远放不下，分块摘要的用例意图不变）。
  const narrowLimits = { contextWindow: 12_000, maxInputTokens: 6900, maxOutputTokens: 512 };
  // 覆盖默认配置：本用例需要窄预算
  const originalProfiles = localStore.get('ps.modelProfiles.local');
  const originalMeta = localStore.get('ps.modelProfiles.meta');
  localStore.set('ps.modelProfiles.local', [{
    id: 'ff-narrow', name: 'FFN', provider: '自定义', protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'ff-model', limits: narrowLimits,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'ff-narrow' });
  globalThis.fetch = async (address, options = {}) => {
    options.signal?.throwIfAborted();
    const url = new URL(String(address));
    if (url.hostname === 'api.bilibili.com') {
      biliCalls++;
      if (url.pathname.endsWith('/nav')) {
        return jsonOk({ wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } });
      }
      if (url.pathname.endsWith('/view')) {
        return jsonOk({ aid: 300, bvid: BV, title: '读全白盒视频', pages: [{ page: 1, cid: CID, duration: bilibiliSegments * 360 }] });
      }
      if (url.pathname.endsWith('seg.so')) {
        const segment = Number(url.searchParams.get('segment_index'));
        segCalls.push(segment);
        return new Response(new Uint8Array(
          Array.from({ length: 80 }, (_, i) => dm(segment * 1000 + i, (segment - 1) * 360 + i * 0.5, texts[(segment - 1) * 80 + i])).flat(),
        ));
      }
      throw new Error(`unexpected bilibili fetch: ${url.href}`);
    }
    if (url.hostname === '127.0.0.1' && url.port === String(PORT)) {
      const body = JSON.parse(options.body);
      if (!turnHandler) throw new Error('mock 没有应答计划');
      return turnHandler(body, requestIdx++);
    }
    throw new Error(`unexpected fetch: ${url.href}`);
  };
  const summarizePayloads = [];
  let evidenceReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizePayloads.push(String(body.messages.at(-1)?.content ?? ''));
      return chatAnswer(`块笔记：本块共 ${summarizePayloads.length} 块，涵盖相应分段的观点。`);
    }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_ff6_a');
    if (toolRounds === 1) evidenceReceipt = lastToolReceipt(body);
    return chatAnswer('FF6_DONE');
  };
  requestIdx = 0;
  await test('chunk-窄预算分块摘要且每条原文都进过笔记', async () => {
    requireCapable();
    const res = await runTurn(sessionId, pageCtx);
    assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
    assert.equal(segCalls.length, 3);
    assert.ok(summarizePayloads.length >= 2, `窄预算下应分块多次摘要，实际 ${summarizePayloads.length} 次`);
    const missing = texts.filter((text) => !summarizePayloads.some((payload) => payload.includes(text)));
    assert.deepEqual(missing, [], '每条读到的原文都应进入过至少一次摘要请求');
    const snapshot = localStore.get(`ps.fb.${sessionId}`)?.at(-1);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.notes.length, summarizePayloads.length, '每块各存一条笔记');
    assert(snapshot.full.notes.every((note) => note.text && note.text.includes('块笔记')), '各块笔记均已生成');
    assert(/（第 1\/\d+ 块）/.test(snapshot.full.notes[0].label), `块笔记应带块序号：${snapshot.full.notes[0].label}`);
    assert(evidenceReceipt.includes('（第 1/'), '最终证据应包含第1块笔记');
    assert(evidenceReceipt.includes(`（第 ${summarizePayloads.length}/`), '最终证据应包含最后一块笔记');
  });
  localStore.set('ps.modelProfiles.local', originalProfiles);
  localStore.set('ps.modelProfiles.meta', originalMeta);
  globalThis.fetch = originalToolFetch;
}

// ---- 用例 7：原文留存裁剪不丢笔记（M1）——一批新增 51000 条（触发路C 后 50000 条保险丝），
// 摘要覆盖全部 51000 条（含被裁掉的 1000 条），快照只存末尾 50000 条 ----
{
  const sessionId = 'ff7';
  setupSession(sessionId, '把这个视频的全部弹幕读一遍');
  bilibiliSegments = 1;
  throttleSegment = 0;
  segCalls = [];
  biliCalls = 0;
  const texts = Array.from({ length: 51_000 }, (_, i) => ('弹幕原文第' + (i + 1) + '条'));
  globalThis.fetch = async (address, options = {}) => {
    options.signal?.throwIfAborted();
    const url = new URL(String(address));
    if (url.hostname === 'api.bilibili.com') {
      biliCalls++;
      if (url.pathname.endsWith('/nav')) {
        return jsonOk({ wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } });
      }
      if (url.pathname.endsWith('/view')) {
        return jsonOk({ aid: 300, bvid: BV, title: '读全白盒视频', pages: [{ page: 1, cid: CID, duration: bilibiliSegments * 360 }] });
      }
      if (url.pathname.endsWith('seg.so')) {
        const segment = Number(url.searchParams.get('segment_index'));
        segCalls.push(segment);
        return new Response(new Uint8Array(
          Array.from({ length: texts.length }, (_, i) => dm(i + 1, i * 0.05, texts[i])).flat(),
        ));
      }
      throw new Error('unexpected bilibili fetch: ' + url.href);
    }
    if (url.hostname === '127.0.0.1' && url.port === String(PORT)) {
      const body = JSON.parse(options.body);
      if (!turnHandler) throw new Error('mock 没有应答计划');
      return turnHandler(body, requestIdx++);
    }
    throw new Error('unexpected fetch: ' + url.href);
  };
  const summarizePayloads = [];
  let evidenceReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizePayloads.push(String(body.messages.at(-1)?.content ?? ''));
      return chatAnswer('块笔记：涵盖本块全部弹幕原文。');
    }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_ff7_a');
    if (toolRounds === 1) evidenceReceipt = lastToolReceipt(body);
    return chatAnswer('FF7_DONE');
  };
  requestIdx = 0;
  await test('retention-裁剪不丢笔记：51000 条新增全部进过摘要，快照只存 50000 条', async () => {
    try {
      requireCapable();
      const res = await runTurn(sessionId, pageCtx);
      assert.equal(res.terminal.type, 'done', '应正常收尾：' + (res.terminal.message ?? ''));
      assert.equal(segCalls.length, 1);
      // 51000 条超出单次摘要预算：分块摘要，每一块都覆盖其原文
      assert(summarizePayloads.length >= 2, `应分块摘要，实际 ${summarizePayloads.length} 次`);
      const allPayloads = summarizePayloads.join('\n');
      // 被保险丝裁掉的最早 1000 条也必须进过笔记（M1）：抽样核对丢弃区间与保留区间
      const sampled = [texts[0], texts[500], texts[999], texts[1000], texts[25_000], texts[50_999]];
      const missing = sampled.filter((text) => !allPayloads.includes(text));
      assert.deepEqual(missing, [], '被留存保险丝裁掉的原文也必须进过笔记');
      const snapshot = localStore.get('ps.fb.' + sessionId)?.at(-1);
      assert.equal(snapshot.full.readCount, 51_000, '累计读取数不随裁剪减少');
      assert.equal(snapshot.records.length, 50_000, '快照只保留 50000 条原文');
      assert.equal(snapshot.records[0].id, '1001', '丢弃的是最早分段原文');
      assert(snapshot.warnings.some((text) => text.includes('最早的 1000 条原文已丢弃')));
      assert(evidenceReceipt.includes('块笔记'), '最终证据应包含本批笔记');
    } finally {
      globalThis.fetch = originalToolFetch;
    }
  });
}

// ---- 用例 8：新一轮对话里说「继续」，续读批次沿用首次读全时的问题（S1）----
{
  const sessionId = 'ff8';
  setupSession(sessionId, '这个视频里观众对结局的讨论有哪些');
  bilibiliSegments = 30;
  throttleSegment = 0;
  segCalls = [];
  biliCalls = 0;
  const summarizeQuestions = [];
  let mainCalls = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      const userMessage = body.messages.find((m) => m.role === 'user');
      summarizeQuestions.push(String(userMessage?.content ?? ''));
      return chatAnswer('块笔记：相应分段的讨论要点。');
    }
    mainCalls++;
    if (mainCalls === 1) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_ff8_a');
    if (mainCalls === 2) return chatAnswer('FF8_PARTIAL');
    if (mainCalls === 3) return chatTool('read_video_feedback', { kind: 'danmaku', full: true, append: true }, 'call_ff8_b');
    return chatAnswer('FF8_DONE');
  };
  requestIdx = 0;
  await test('question-续读批次沿用首次读全时的问题', async () => {
    requireCapable();
    const first = await runTurn(sessionId, pageCtx);
    assert.equal(first.terminal.type, 'done');
    assert.equal(segCalls.length, 24, '第一批读完前 24 段');
    assert.equal(summarizeQuestions.length, 1);
    assert(summarizeQuestions[0].includes('观众对结局的讨论'), '首批摘要带真实问题');
    // 新一轮对话：用户只说「继续」
    const stored = localStore.get('ps.s.' + sessionId);
    stored.messages.push({ role: 'user', content: '继续', ts: 2000 }, { role: 'assistant', content: '', mid: 'mid_ff8_2', ts: 2001 });
    localStore.set('ps.s.' + sessionId, stored);
    requestIdx = 0;
    const second = await runTurn(sessionId, pageCtx);
    assert.equal(second.terminal.type, 'done');
    assert.equal(segCalls.length, 30, '续读读完剩余分段');
    assert.equal(summarizeQuestions.length, 2);
    assert(summarizeQuestions[1].includes('观众对结局的讨论'), '续读摘要应沿用首次读全的问题');
    assert(!summarizeQuestions[1].includes('用户的问题：继续'), '不能用「继续」当摘要问题');
    const snapshot = localStore.get('ps.fb.' + sessionId)?.at(-1);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.question, '这个视频里观众对结局的讨论有哪些', '首次问题已存入读全状态');
  });
}

const failed = results.filter((r) => !r.pass);
console.log(`\nASSERTIONS total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
if (failed.length) process.exitCode = 1;
