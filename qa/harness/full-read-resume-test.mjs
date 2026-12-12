// 读全「未读完一律从断点续读」防重读白盒测试。写法同 comments-full-tool-test.mjs /
// feedback-full-tool-test.mjs：esbuild 内存打包真实 chat.ts 源码（含 chat-feedback-full.ts /
// bili-feedback-full.ts / bili-comments-full.ts 全链路）、隔离的内存 Chrome 环境、桩 fetch
// （B站接口走确定性夹具、LLM 走 127.0.0.1 桩 SSE），经真实的 chat Port 发 chat.start。
// 覆盖（弹幕、评论两条路径各一遍）：
//   a. 未读完＋不带 append → 自动从断点续读：不重取已读单元（弹幕不重取分段、评论不重扫
//      主评论两路也不重读已读楼）、doneUnits 在原基础上增长、batches 续接、full.question 保持
//      首次读全的问题、进度回执最前带「已从断点接着读」说明；
//   b. 未读完＋显式 append=false → 与 a 相同；
//   c. 未读完＋append=true → 行为与回执和改动前一致（不带自动续读说明）；
//   d. 已读完＋不带 append → 从头开始（新快照、question 记本轮问题）；
//   e. 没有旧快照＋append=true → 既有回执逐字不变；
//   f. 自动续读一路读到完成 → 最终证据带说明、complete=true、最终回复是模型文字且不出现内部参数名；
//   g. 资料目录行：未读完的读全快照带续读提示（评论楼清单已定/未定、弹幕，进度数字正确），
//      已读完读全快照与普通快照行逐字不变，且该行出现在发给模型的 system 消息里；
//   h. 被限流暂停（未读完）的快照：不带 append 也按续读处理。
// 用法：node qa/harness/full-read-resume-test.mjs
//   PS_SRC_ROOT=<源码根目录>  指定要打包的源码根目录（默认本 worktree 根目录），
//                             用于对修复前基线（0.5.6）的反向验证：
//                             a、b、f、g（未读完三例＋system 两例）、h 应失败在「重读／没有提示」；
//                             c、d、e、g（已读完/普通快照行不变）应通过。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(import.meta.dirname, '../../package.json'))('esbuild');

const bundle = await build({
  stdin: {
    contents: `
import { registerChatPort } from './src/background/chat';
export { registerChatPort };
export { videoFeedbackCatalog } from './src/lib/chat-sources';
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
const { registerChatPort, videoFeedbackCatalog } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const AUTO_RESUME_NOTICE = '该视频有未读完的读全进度，本次已从断点接着读，没有从头重读。';

// ---- 隔离内存 Chrome 环境 ----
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

const PORT = 47903;
const LIMITS = { contextWindow: 128_000, maxInputTokens: 96_000, maxOutputTokens: 4096 };
const BV_DAN = 'BV1RESUMED';
const BV_CMT = 'BV1RESUMEC';
const AID_DAN = 310;
const AID_CMT = 320;
const CID_DAN = 2101;
const CID_CMT = 2102;

// ---- B站夹具 ----
const jsonOk = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
const limited = () => new Response(JSON.stringify({ code: -352, message: '请求被限流', data: null }), { headers: { 'content-type': 'application/json' } });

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

let currentView = null; // 每场景设置：弹幕或评论的 view 响应
let bilibiliSegments = 30;
let throttleSegment = 0;
let hotPages = []; // [{ is_end, next, replies }]
let timePages = [];
let threadPages = new Map(); // rootId -> [rows[]]
let mainIntercept = null;
let replyIntercept = null;
let segCalls = [];
let mainCalls = [];
let threadCalls = [];
let biliCalls = 0;
const resetBili = (view) => {
  currentView = view;
  bilibiliSegments = 30;
  throttleSegment = 0;
  hotPages = [];
  timePages = [];
  threadPages = new Map();
  mainIntercept = null;
  replyIntercept = null;
  segCalls = [];
  mainCalls = [];
  threadCalls = [];
  biliCalls = 0;
};
const mainComment = (id, likes, rcount, previewReplies = []) => ({ rpid_str: String(id), content: { message: `主评论${id}` }, member: { uname: `用户${id}` }, ctime: 1700000000 + id, like: likes, rcount, root: 0, parent: 0, replies: previewReplies });
const replyComment = (id, rootId) => ({ rpid_str: String(id), content: { message: `回复${id}` }, member: { uname: `用户${id}` }, ctime: 1700000000 + id, like: 1, rcount: 0, root: rootId, root_str: String(rootId), parent: rootId, parent_str: String(rootId) });
const danView = (segments) => ({ aid: AID_DAN, bvid: BV_DAN, title: '续读白盒弹幕视频', pages: [{ page: 1, cid: CID_DAN, duration: segments * 360 }] });
const cmtView = () => ({ aid: AID_CMT, bvid: BV_CMT, title: '续读白盒评论视频', pages: [{ page: 1, cid: CID_CMT, duration: 600 }], stat: { reply: 800 } });

globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === 'api.bilibili.com') {
    biliCalls++;
    if (url.pathname.endsWith('/nav')) {
      return jsonOk({ wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } });
    }
    if (url.pathname.endsWith('/view')) {
      return jsonOk(currentView);
    }
    if (url.pathname.endsWith('seg.so')) {
      const segment = Number(url.searchParams.get('segment_index'));
      segCalls.push(segment);
      if (throttleSegment && segment === throttleSegment) return limited();
      return segPacket(segment);
    }
    if (url.pathname === '/x/v2/reply/wbi/main') {
      const hit = mainIntercept ? await mainIntercept(url) : undefined;
      if (hit) return hit;
      const mode = url.searchParams.get('mode');
      const offset = JSON.parse(url.searchParams.get('pagination_str')).offset || '0';
      const pages = mode === '3' ? hotPages : timePages;
      const page = pages[Number(offset)];
      if (!page) throw new Error(`unexpected main page mode=${mode} offset=${offset}`);
      mainCalls.push({ mode: Number(mode), offset: Number(offset) });
      return jsonOk({ cursor: { is_end: page.is_end, pagination_reply: { next_offset: page.next } }, replies: page.replies, top_replies: [] });
    }
    if (url.pathname === '/x/v2/reply/reply') {
      const hit = replyIntercept ? await replyIntercept(url) : undefined;
      if (hit) return hit;
      const rootId = url.searchParams.get('root');
      const pn = Number(url.searchParams.get('pn'));
      const pages = threadPages.get(rootId);
      const rows = pages?.[pn - 1];
      if (!rows) throw new Error(`unexpected thread page root=${rootId} pn=${pn}`);
      threadCalls.push({ root: rootId, pn });
      return jsonOk({ replies: rows, page: { count: pages.flat().length } });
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

// ---- LLM SSE 夹具 ----
const chatSse = (choices) => new Response(
  choices.map((c) => `data: ${JSON.stringify({ choices: [c] })}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
);
const chatAnswer = (content) => chatSse([{ delta: { content } }, { delta: {}, finish_reason: 'stop' }]);
const chatTool = (name, args, id) => chatSse([
  { delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
  { delta: {}, finish_reason: 'tool_calls' },
]);

const isSummarizeRequest = (body) => String(body.messages?.[0]?.content ?? '').includes('你在为另一个回答步骤');
const lastToolReceipt = (body) => [...(body.messages ?? [])].reverse().find((m) => m.role === 'tool')?.content ?? '';

function setupSession(sessionId, question) {
  localStore.clear();
  syncStore.clear();
  localStore.set('ps.modelProfiles.local', [{
    id: 'rs-p', name: 'RS', provider: '自定义', protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'rs-model', limits: LIMITS,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'rs-p' });
  localStore.set('ps.sessions', [sessionId]);
  localStore.set(`ps.s.${sessionId}`, {
    id: sessionId, title: '读全续读会话',
    messages: [
      { role: 'user', content: question, ts: 1000 },
      { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 1001 },
    ],
    createdAt: 1, updatedAt: 1,
  });
}

function addUserMessage(sessionId, content, ts) {
  const stored = localStore.get(`ps.s.${sessionId}`);
  stored.messages.push({ role: 'user', content, ts }, { role: 'assistant', content: '', mid: `mid_${sessionId}_${ts}`, ts: ts + 1 });
  localStore.set(`ps.s.${sessionId}`, stored);
}

async function runTurn(sessionId, pageCtx) {
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
  onConnect.call(port);
  const terminal = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { port.onMessage.call({ type: 'chat.stop' }); reject(new Error('chat port timeout')); }, 150_000);
    port.postMessage = (ev) => {
      if (!['done', 'error'].includes(ev.type)) return;
      clearTimeout(timer);
      resolve(ev);
    };
    port.onMessage.call({ type: 'chat.start', sessionId, mid: `mid_${sessionId}`, session: localStore.get(`ps.s.${sessionId}`), pageCtx });
  });
  return { terminal };
}

const pageCtxDan = { isBili: true, title: '续读白盒弹幕视频', url: `https://www.bilibili.com/video/${BV_DAN}`, bili: { bvid: BV_DAN, page: 1 } };
const pageCtxCmt = { isBili: true, title: '续读白盒评论视频', url: `https://www.bilibili.com/video/${BV_CMT}`, bili: { bvid: BV_CMT, page: 1 } };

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

// ===========================================================================
// 弹幕路径
// ===========================================================================

// ---- 弹幕 a＋f：未读完＋不带 append → 自动从断点续读，一路读到完成 ----
// 60 段视频（单批上限 24 段）：轮1 读 1–24；轮2（用户「继续」、模型又不带 append）自动续读
// 25–48、仍未完成 → 进度回执带说明；轮3（仍不带 append）自动续读 49–60 → 完成 → 最终证据带说明。
{
  const sessionId = 'rs-dan1';
  setupSession(sessionId, '把整个视频的弹幕都读全');
  resetBili(danView(60));
  const summarizeQuestions = [];
  let firstReceipt = '';
  let progressReceipt = '';
  let finalReceipt = '';
  let systemAtResumeRequest = '';
  let segAfterTurn1 = 0;
  let segAfterTurn2 = 0;
  let sawProgressReceipt = false;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizeQuestions.push(String(body.messages.find((m) => m.role === 'user')?.content ?? ''));
      return chatAnswer('批笔记：本批弹幕要点。');
    }
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    // 全部工具调用都不带 append：模拟下一轮模型看不到上一轮回执、没有带续读参数的真实缺陷场景。
    if (!userContinue) {
      if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_dan1_a');
      firstReceipt = lastToolReceipt(body);
      return chatAnswer('DAN1_PARTIAL：已读完前 24 段，稍后继续。');
    }
    if (toolRounds === 0) {
      if (!systemAtResumeRequest) systemAtResumeRequest = String(msgs.find((m) => m.role === 'system')?.content ?? '');
      return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_dan1_b');
    }
    if (toolRounds === 1 && !sawProgressReceipt) {
      // 第一个「继续」对话：自动续读一批后仍未读完 → 进度回执，作答收尾把下一批留给下一个「继续」。
      sawProgressReceipt = true;
      progressReceipt = lastToolReceipt(body);
      return chatAnswer('DAN2_PARTIAL：已累计读完 48 段，稍后继续。');
    }
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('DAN1_DONE：全部弹幕已读完并已作答。');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxDan);
  segAfterTurn1 = segCalls.length;
  addUserMessage(sessionId, '继续', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId, pageCtxDan);
  segAfterTurn2 = segCalls.length;
  const afterTurn2 = (() => {
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `danmaku-full:${CID_DAN}`);
    return { done: snapshot.full.doneUnits.length, batches: snapshot.full.batches, question: snapshot.full.question };
  })();
  addUserMessage(sessionId, '继续', 3000);
  requestIdx = 0;
  const turn3 = await runTurn(sessionId, pageCtxDan);

  await test('dan-未读完不带append-不重取已读分段且从断点接着读', () => {
    assert.equal(turn1.terminal.type, 'done', `轮1 应正常收尾：${turn1.terminal.message ?? ''}`);
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    assert.deepEqual(segCalls.slice(0, segAfterTurn1), Array.from({ length: 24 }, (_, i) => i + 1), '轮1 读前 24 段');
    const turn2Segments = segCalls.slice(segAfterTurn1, segAfterTurn2);
    assert.deepEqual(turn2Segments, Array.from({ length: 24 }, (_, i) => i + 25),
      `轮2 不带 append 应自动从断点（第 25 段）接着读，不得重取 1–24：实际 ${JSON.stringify(turn2Segments)}`);
  });
  await test('dan-未读完不带append-进度回执最前带续读说明且首次回执不带', () => {
    assert.ok(firstReceipt, '应捕获轮1进度回执');
    assert(!firstReceipt.includes('已从断点接着读'), '首次读全的进度回执不得带自动续读说明');
    assert.ok(progressReceipt, '应捕获轮2进度回执');
    assert(progressReceipt.startsWith(AUTO_RESUME_NOTICE), `自动续读说明应放在回执最前面：${progressReceipt.slice(0, 120)}`);
    assert(progressReceipt.includes('【弹幕全量读取｜进行中】'), `说明之后保留既有抬头：${progressReceipt.slice(0, 200)}`);
  });
  await test('dan-未读完不带append-进度续接且问题沿用首次读全', () => {
    assert.equal(afterTurn2.done, 48, `轮2 后应累计读完 48 段，实际 ${afterTurn2.done}`);
    assert.equal(afterTurn2.batches, 2, `batches 应续接为 2（不是回到 1），实际 ${afterTurn2.batches}`);
    assert.equal(afterTurn2.question, '把整个视频的弹幕都读全', 'full.question 应保持首次读全时的问题');
    assert.ok(summarizeQuestions.every((q) => q.includes('把整个视频的弹幕都读全')), '续读批次的摘要沿用首次读全的问题');
    assert(!summarizeQuestions.some((q) => q.includes('用户的问题：继续')), '不能把「继续」当摘要问题');
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `danmaku-full:${CID_DAN}`);
    assert.equal(snapshot.complete, true);
  });
  await test('dan-自动续读读到完成-最终证据带说明且回复是模型文字', () => {
    assert.equal(turn3.terminal.type, 'done', `轮3 应正常收尾：${turn3.terminal.message ?? ''}`);
    assert.equal(segCalls.length, 60, `三批恰好读完 60 段，实际 ${segCalls.length}`);
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `danmaku-full:${CID_DAN}`);
    assert.equal(snapshot.complete, true, '自动续读应一路读到完成');
    assert.ok(finalReceipt, '应捕获最终证据回执');
    assert(finalReceipt.startsWith(AUTO_RESUME_NOTICE), `最终证据最前应带自动续读说明：${finalReceipt.slice(0, 120)}`);
    assert(finalReceipt.includes('已按顺序读完本分P全部 60 个 6 分钟分段'), `证据口径：${finalReceipt.slice(0, 260)}`);
    const finalText = turn3.terminal.full ?? '';
    assert(finalText.includes('DAN1_DONE'), `最终回复应是模型文字：${finalText.slice(0, 160)}`);
    assert(!finalText.includes('append=true') && !finalText.includes('read_video_feedback'), '最终回复不得出现内部参数名');
  });
  await test('dan-资料目录行-续读轮system带未读完进度与续读参数', () => {
    assert(systemAtResumeRequest.includes('【资料目录】'), '续读轮 system 应带资料目录');
    assert(systemAtResumeRequest.includes('；读全未完成（已读 24/60 个分段），用户要求继续读取时用 read_video_feedback（kind=danmaku、full=true、append=true）从断点接着读'),
      `目录行应以条件句标出断点进度与续读参数：${systemAtResumeRequest.slice(systemAtResumeRequest.indexOf('【资料目录】'), systemAtResumeRequest.indexOf('【资料目录】') + 420)}`);
  });
}

// ---- 弹幕 b：未读完＋显式 append=false → 与 a 相同（自动续读带说明） ----
{
  const sessionId = 'rs-dan2';
  setupSession(sessionId, '把全部弹幕都取回来');
  resetBili(danView(30));
  let finalReceipt = '';
  let segAfterTurn1 = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批弹幕要点。');
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    if (!userContinue) {
      if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_dan2_a');
      return chatAnswer('DAN2_PARTIAL：已读完前 24 段。');
    }
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true, append: false }, 'call_dan2_b');
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('DAN2_DONE：全部弹幕已读完。');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxDan);
  segAfterTurn1 = segCalls.length;
  addUserMessage(sessionId, '继续', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId, pageCtxDan);
  await test('dan-未读完append=false-与不带append相同从断点续读', () => {
    assert.equal(turn1.terminal.type, 'done');
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    const turn2Segments = segCalls.slice(segAfterTurn1);
    assert.deepEqual(turn2Segments, Array.from({ length: 6 }, (_, i) => i + 25),
      `append=false 应与不带 append 相同从断点续读：实际 ${JSON.stringify(turn2Segments)}`);
    assert.ok(finalReceipt, '应捕获最终证据回执');
    assert(finalReceipt.startsWith(AUTO_RESUME_NOTICE), 'append=false 属于自动续读，最终证据最前应带说明');
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `danmaku-full:${CID_DAN}`);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.batches, 2, 'batches 应续接为 2');
  });
}

// ---- 弹幕 c：未读完＋append=true → 行为与回执和改动前一致（不带自动续读说明） ----
{
  const sessionId = 'rs-dan3';
  setupSession(sessionId, '把这个视频的全部弹幕读一遍');
  resetBili(danView(30));
  let finalReceipt = '';
  let segAfterTurn1 = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批弹幕要点。');
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    if (!userContinue) {
      if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_dan3_a');
      return chatAnswer('DAN3_PARTIAL：已读完前 24 段。');
    }
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true, append: true }, 'call_dan3_b');
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('DAN3_DONE：全部弹幕已读完。');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxDan);
  segAfterTurn1 = segCalls.length;
  addUserMessage(sessionId, '继续', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId, pageCtxDan);
  await test('dan-未读完append=true-行为照旧且回执不带自动续读说明', () => {
    assert.equal(turn1.terminal.type, 'done');
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    const turn2Segments = segCalls.slice(segAfterTurn1);
    assert.deepEqual(turn2Segments, Array.from({ length: 6 }, (_, i) => i + 25), 'append=true 照常从断点续读');
    assert.ok(finalReceipt, '应捕获最终证据回执');
    assert(!finalReceipt.includes(AUTO_RESUME_NOTICE), '模型自己带 append=true 时不加自动续读说明');
    assert(finalReceipt.startsWith('【弹幕全量读取｜'), `回执应保持既有结构（以标题行开头）：${finalReceipt.slice(0, 120)}`);
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `danmaku-full:${CID_DAN}`);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.batches, 2);
  });
}

// ---- 弹幕 d：已读完＋不带 append → 从头开始（新快照、question 记本轮问题） ----
{
  const sessionId = 'rs-dan4';
  setupSession(sessionId, '总结这个视频的弹幕');
  resetBili(danView(6));
  let finalReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批弹幕要点。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_dan4_a');
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('DAN4_DONE');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxDan);
  const callsAfterTurn1 = segCalls.length;
  addUserMessage(sessionId, '换个角度再总结一遍弹幕', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId, pageCtxDan);
  await test('dan-已读完不带append-从头开始新快照记本轮问题', () => {
    assert.equal(turn1.terminal.type, 'done');
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    assert.deepEqual(segCalls, [...Array.from({ length: 6 }, (_, i) => i + 1), ...Array.from({ length: 6 }, (_, i) => i + 1)],
      '已读完的读全快照＋不带 append 应从头开始重读');
    const snapshots = localStore.get(`ps.s.${sessionId}`).videoFeedback.filter((item) => item.key === `danmaku-full:${CID_DAN}`);
    assert.equal(snapshots.length, 1, '同 key 只保留一份读全快照');
    const snapshot = snapshots[0];
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.question, '换个角度再总结一遍弹幕', '从头开始的新快照应记本轮的问题');
    assert.equal(snapshot.full.batches, 1, '从头开始 batches 回到 1');
    assert.ok(finalReceipt && !finalReceipt.includes(AUTO_RESUME_NOTICE), '从头开始不带自动续读说明');
  });
}

// ---- 弹幕 e：没有旧快照＋append=true → 既有回执逐字不变 ----
{
  const sessionId = 'rs-dan5';
  setupSession(sessionId, '把整个视频的弹幕都读全');
  resetBili(danView(6));
  let receipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：忽略。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true, append: true }, 'call_dan5_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('DAN5_DONE');
  };
  requestIdx = 0;
  const turn = await runTurn(sessionId, pageCtxDan);
  await test('dan-无旧快照append=true-既有回执逐字不变', () => {
    assert.equal(turn.terminal.type, 'done');
    assert.equal(receipt,
      '没有可继续的弹幕读全进度（找不到同视频、同分P的读全记录），请重新读取：不带续读参数重新发起读取全部弹幕。',
      `回执应逐字保持：${receipt.slice(0, 160)}`);
    assert.equal(segCalls.length, 0, '没有旧快照时不发任何分段请求');
  });
}

// ---- 弹幕 h：被限流暂停（未读完）＋不带 append → 按续读处理 ----
// 三轮：轮1 读前 24 段（单批预算用完停下）；轮2 模型按既有指引带 append=true 从第 25 段续读、
// 被限流停批（快照未读完）；轮3 用户「继续」、模型不带 append → 自动从断点（第 25 段）续读到完成。
{
  const sessionId = 'rs-dan6';
  setupSession(sessionId, '把全部弹幕都取回来');
  resetBili(danView(30));
  throttleSegment = 25;
  let throttleReceipt = '';
  let finalReceipt = '';
  let segAfterTurn1 = 0;
  let segAfterTurn2 = 0;
  let throttledSnapshot = null;
  const continueCount = (msgs) => msgs.filter((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续').length;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批弹幕要点。');
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    if (!userContinue) {
      if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_dan6_a');
      return chatAnswer('DAN6_PARTIAL：已读完前 24 段。');
    }
    if (continueCount(msgs) === 1) {
      // 轮2：按既有回执指引带 append=true 续读，触发第 25 段限流停批。
      if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true, append: true }, 'call_dan6_b');
      if (toolRounds === 1) {
        throttleReceipt = lastToolReceipt(body);
        return chatAnswer('DAN6_THROTTLED：读取被B站限流暂停了。');
      }
      return chatAnswer('DAN6_THROTTLED：仍在等待。');
    }
    // 轮3：用户「继续」、模型不带 append → 应自动从断点续读。
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_dan6_c');
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('DAN6_DONE：已从断点读完并作答。');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxDan);
  segAfterTurn1 = segCalls.length;
  addUserMessage(sessionId, '继续', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId, pageCtxDan);
  segAfterTurn2 = segCalls.length;
  throttledSnapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `danmaku-full:${CID_DAN}`);
  addUserMessage(sessionId, '继续', 3000);
  requestIdx = 0;
  throttleSegment = 0;
  const turn3 = await runTurn(sessionId, pageCtxDan);
  await test('dan-限流暂停未读完-不带append按续读处理', () => {
    assert.equal(turn1.terminal.type, 'done');
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    assert.equal(turn3.terminal.type, 'done', `轮3 应正常收尾：${turn3.terminal.message ?? ''}`);
    assert(throttleReceipt.includes('【弹幕全量读取｜被B站限流暂停】'), `轮2 应为限流回执：${throttleReceipt.slice(0, 160)}`);
    assert.equal(throttledSnapshot.complete, false, '限流停批后快照未读完');
    assert.equal(throttledSnapshot.full.throttled, true);
    assert.deepEqual(segCalls.slice(segAfterTurn1, segAfterTurn2), [25, 25], '轮2 从第 25 段续读且首次+重试都被限流');
    const turn3Segments = segCalls.slice(segAfterTurn2);
    assert.deepEqual(turn3Segments, Array.from({ length: 6 }, (_, i) => i + 25),
      `被限流的快照未读完：不带 append 应从断点（第 25 段）续读，不得重取 1–24：实际 ${JSON.stringify(turn3Segments)}`);
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `danmaku-full:${CID_DAN}`);
    assert.equal(snapshot.complete, true);
    assert.ok(finalReceipt.startsWith(AUTO_RESUME_NOTICE), '限流快照的自动续读最终证据最前应带说明');
  });
}

// ===========================================================================
// 评论路径
// ===========================================================================

/** 评论夹具：热门通道 page_count 页（每页 20 条主评论，id 与点赞相同、id<=withThreads 的带楼
 *  每楼 threadPageCount 页回复）＋近期通道 1 页到头（空）。楼清单按点赞从高到低：
 *  单元序号 u → rootId = withThreads + 1 - u（withThreads ≤ 总主评论数）。 */
function setupCommentFixture(mainPages, withThreads, threadPageCount) {
  const page = (offset, isEnd) => ({
    is_end: isEnd, next: isEnd ? '' : String(offset + 1),
    replies: Array.from({ length: 20 }, (_, i) => {
      const id = offset * 20 + i + 1;
      return mainComment(id, id, id <= withThreads ? threadPageCount * 20 : 0);
    }),
  });
  hotPages = Array.from({ length: mainPages }, (_, p) => page(p, p === mainPages - 1));
  timePages = [{ is_end: true, next: '', replies: [] }];
  threadPages = new Map();
  for (let id = 1; id <= withThreads; id++) {
    threadPages.set(String(id), Array.from({ length: threadPageCount }, (_, p) =>
      Array.from({ length: 20 }, (_, i) => replyComment(id * 1000 + p * 20 + i + 1, id))));
  }
}

// ---- 评论 a＋f：未读完＋不带 append → 自动从断点续读，一路读到完成 ----
// 3 页热门（60 主评论、50 个楼每楼 1 页）＋近期 1 页到头：轮1 读主评论两路＋楼 1–20；
// 轮2（不带 append）自动续读楼 21–44、仍未完成 → 进度回执带说明；轮3（不带 append）自动续读
// 楼 45–50 → 完成 → 最终证据带说明。
{
  const sessionId = 'rs-cmt1';
  setupSession(sessionId, '把这个视频的评论连楼中楼全部读回来');
  resetBili(cmtView());
  setupCommentFixture(3, 50, 1);
  const summarizeQuestions = [];
  let firstReceipt = '';
  let progressReceipt = '';
  let finalReceipt = '';
  let systemAtResumeRequest = '';
  let mainCallsAfterTurn1 = 0;
  let threadCallsAfterTurn1 = 0;
  let mainCallsAfterTurn2 = 0;
  let threadCallsAfterTurn2 = 0;
  let sawProgressReceipt = false;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizeQuestions.push(String(body.messages.find((m) => m.role === 'user')?.content ?? ''));
      return chatAnswer('批笔记：本批评论要点。');
    }
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    // 全部工具调用都不带 append：模拟「继续」轮模型没有带续读参数的真实缺陷场景。
    if (!userContinue) {
      if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cmt1_a');
      firstReceipt = lastToolReceipt(body);
      return chatAnswer('CMT1_PARTIAL：主评论两路与楼 1–20 已读完，稍后继续。');
    }
    if (toolRounds === 0) {
      if (!systemAtResumeRequest) systemAtResumeRequest = String(msgs.find((m) => m.role === 'system')?.content ?? '');
      return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cmt1_b');
    }
    if (toolRounds === 1 && !sawProgressReceipt) {
      // 第一个「继续」对话：自动续读一批后仍未读完 → 进度回执，作答收尾把下一批留给下一个「继续」。
      sawProgressReceipt = true;
      progressReceipt = lastToolReceipt(body);
      return chatAnswer('CMT2_PARTIAL：已累计读完 44 个楼，稍后继续。');
    }
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('CMT1_DONE：全部评论与楼中楼已读完并已作答。');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxCmt);
  mainCallsAfterTurn1 = mainCalls.length;
  threadCallsAfterTurn1 = threadCalls.length;
  addUserMessage(sessionId, '继续', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId, pageCtxCmt);
  mainCallsAfterTurn2 = mainCalls.length;
  threadCallsAfterTurn2 = threadCalls.length;
  const afterTurn2 = (() => {
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `comments-full:${AID_CMT}`);
    return { done: snapshot.full.doneUnits.length, batches: snapshot.full.batches, question: snapshot.full.question };
  })();
  addUserMessage(sessionId, '继续', 3000);
  requestIdx = 0;
  const turn3 = await runTurn(sessionId, pageCtxCmt);

  await test('cmt-未读完不带append-不重扫主评论两路且不重读已读楼', () => {
    assert.equal(turn1.terminal.type, 'done', `轮1 应正常收尾：${turn1.terminal.message ?? ''}`);
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    assert.equal(mainCallsAfterTurn2, mainCallsAfterTurn1, '轮2 不带 append 不得重发主评论列表请求');
    const turn2Roots = threadCalls.slice(threadCallsAfterTurn1, threadCallsAfterTurn2).map((call) => Number(call.root));
    assert.deepEqual(turn2Roots, Array.from({ length: 24 }, (_, i) => 30 - i),
      `轮2 应从楼清单断点（单元 21–44 → rootId 30..7）接着读：实际 ${JSON.stringify(turn2Roots)}`);
  });
  await test('cmt-未读完不带append-进度回执最前带续读说明且首次回执不带', () => {
    assert.ok(firstReceipt, '应捕获轮1进度回执');
    assert(!firstReceipt.includes('已从断点接着读'), '首次读全的进度回执不得带自动续读说明');
    assert.ok(progressReceipt, '应捕获轮2进度回执');
    assert(progressReceipt.startsWith(AUTO_RESUME_NOTICE), `自动续读说明应放在回执最前面：${progressReceipt.slice(0, 120)}`);
    assert(progressReceipt.includes('【评论全量读取｜进行中】'), `说明之后保留既有抬头：${progressReceipt.slice(0, 200)}`);
    assert(progressReceipt.includes('已读完 44 个'), `进度回执应交代累计读完楼数：${progressReceipt.slice(0, 400)}`);
  });
  await test('cmt-未读完不带append-进度续接且问题沿用首次读全', () => {
    assert.equal(afterTurn2.done, 44, `轮2 后应累计读完 44 个楼，实际 ${afterTurn2.done}`);
    assert.equal(afterTurn2.batches, 2, `batches 应续接为 2（不是回到 1），实际 ${afterTurn2.batches}`);
    assert.equal(afterTurn2.question, '把这个视频的评论连楼中楼全部读回来', 'full.question 应保持首次读全时的问题');
    assert.ok(summarizeQuestions.every((q) => q.includes('把这个视频的评论连楼中楼全部读回来')), '续读批次的摘要沿用首次读全的问题');
    assert.equal(mainCalls.length, mainCallsAfterTurn2, '轮3 同样不得重发主评论列表请求');
  });
  await test('cmt-自动续读读到完成-最终证据带说明且回复是模型文字', () => {
    assert.equal(turn3.terminal.type, 'done', `轮3 应正常收尾：${turn3.terminal.message ?? ''}`);
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `comments-full:${AID_CMT}`);
    assert.equal(snapshot.complete, true, '自动续读应一路读到完成');
    assert.equal(snapshot.full.doneUnits.length, 50);
    assert.ok(finalReceipt, '应捕获最终证据回执');
    assert(finalReceipt.startsWith(AUTO_RESUME_NOTICE), `最终证据最前应带自动续读说明：${finalReceipt.slice(0, 120)}`);
    assert(finalReceipt.includes('已读完主评论热门与近期两路（共 60 条）与全部 50 个楼中楼'), `证据口径：${finalReceipt.slice(0, 300)}`);
    const finalText = turn3.terminal.full ?? '';
    assert(finalText.includes('CMT1_DONE'), `最终回复应是模型文字：${finalText.slice(0, 160)}`);
    assert(!finalText.includes('append=true') && !finalText.includes('read_video_feedback'), '最终回复不得出现内部参数名');
  });
  await test('cmt-资料目录行-续读轮system带楼进度与续读参数', () => {
    assert(systemAtResumeRequest.includes('【资料目录】'), '续读轮 system 应带资料目录');
    assert(systemAtResumeRequest.includes('；读全未完成（楼中楼已读完 20/50 个楼），用户要求继续读取时用 read_video_feedback（kind=comments、full=true、append=true）从断点接着读'),
      `目录行应以条件句标出断点进度与续读参数：${systemAtResumeRequest.slice(systemAtResumeRequest.indexOf('【资料目录】'), systemAtResumeRequest.indexOf('【资料目录】') + 420)}`);
  });
}

// ---- 评论 b：未读完＋显式 append=false → 与 a 相同（自动续读带说明） ----
{
  const sessionId = 'rs-cmt2';
  setupSession(sessionId, '把评论全部取回来，楼中楼也要');
  resetBili(cmtView());
  setupCommentFixture(2, 30, 1);
  let finalReceipt = '';
  let mainCallsAfterTurn1 = 0;
  let threadCallsAfterTurn1 = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批评论要点。');
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    if (!userContinue) {
      if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cmt2_a');
      return chatAnswer('CMT2_PARTIAL：已读完主评论与楼 1–21。');
    }
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true, append: false }, 'call_cmt2_b');
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('CMT2_DONE：全部评论已读完。');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxCmt);
  mainCallsAfterTurn1 = mainCalls.length;
  threadCallsAfterTurn1 = threadCalls.length;
  addUserMessage(sessionId, '继续', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId, pageCtxCmt);
  await test('cmt-未读完append=false-与不带append相同从断点续读', () => {
    assert.equal(turn1.terminal.type, 'done');
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    assert.equal(mainCalls.length, mainCallsAfterTurn1, 'append=false 不得重发主评论列表请求');
    const turn2Roots = threadCalls.slice(threadCallsAfterTurn1).map((call) => Number(call.root));
    assert.deepEqual(turn2Roots, Array.from({ length: 9 }, (_, i) => 9 - i),
      `append=false 应从楼清单断点（单元 22–30 → rootId 9..1）接着读：实际 ${JSON.stringify(turn2Roots)}`);
    assert.ok(finalReceipt, '应捕获最终证据回执');
    assert(finalReceipt.startsWith(AUTO_RESUME_NOTICE), 'append=false 属于自动续读，最终证据最前应带说明');
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `comments-full:${AID_CMT}`);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.batches, 2, 'batches 应续接为 2');
  });
}

// ---- 评论 c：未读完＋append=true → 行为与回执和改动前一致（不带自动续读说明） ----
{
  const sessionId = 'rs-cmt3';
  setupSession(sessionId, '把所有评论连楼中楼都读了');
  resetBili(cmtView());
  setupCommentFixture(2, 30, 1);
  let finalReceipt = '';
  let mainCallsAfterTurn1 = 0;
  let threadCallsAfterTurn1 = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批评论要点。');
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    if (!userContinue) {
      if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cmt3_a');
      return chatAnswer('CMT3_PARTIAL：已读完主评论与楼 1–21。');
    }
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true, append: true }, 'call_cmt3_b');
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('CMT3_DONE：全部评论已读完。');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxCmt);
  mainCallsAfterTurn1 = mainCalls.length;
  threadCallsAfterTurn1 = threadCalls.length;
  addUserMessage(sessionId, '继续', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId, pageCtxCmt);
  await test('cmt-未读完append=true-行为照旧且回执不带自动续读说明', () => {
    assert.equal(turn1.terminal.type, 'done');
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    assert.equal(mainCalls.length, mainCallsAfterTurn1, 'append=true 照常不重发主评论列表请求');
    const turn2Roots = threadCalls.slice(threadCallsAfterTurn1).map((call) => Number(call.root));
    assert.deepEqual(turn2Roots, Array.from({ length: 9 }, (_, i) => 9 - i), 'append=true 照常从断点续读');
    assert.ok(finalReceipt, '应捕获最终证据回执');
    assert(!finalReceipt.includes(AUTO_RESUME_NOTICE), '模型自己带 append=true 时不加自动续读说明');
    assert(finalReceipt.startsWith('【评论全量读取｜'), `回执应保持既有结构（以标题行开头）：${finalReceipt.slice(0, 120)}`);
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `comments-full:${AID_CMT}`);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.batches, 2);
  });
}

// ---- 评论 d：已读完＋不带 append → 从头开始（新快照、question 记本轮问题） ----
{
  const sessionId = 'rs-cmt4';
  setupSession(sessionId, '把评论全部读一遍');
  resetBili(cmtView());
  setupCommentFixture(1, 2, 1);
  let finalReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批评论要点。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cmt4_a');
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('CMT4_DONE');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxCmt);
  const mainCallsAfterTurn1 = mainCalls.length;
  addUserMessage(sessionId, '再读一遍评论', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId, pageCtxCmt);
  await test('cmt-已读完不带append-从头开始新快照记本轮问题', () => {
    assert.equal(turn1.terminal.type, 'done');
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    assert.equal(mainCalls.length, mainCallsAfterTurn1 * 2, '已读完的读全快照＋不带 append 应从头重扫主评论两路');
    const snapshots = localStore.get(`ps.s.${sessionId}`).videoFeedback.filter((item) => item.key === `comments-full:${AID_CMT}`);
    assert.equal(snapshots.length, 1, '同 key 只保留一份读全快照');
    const snapshot = snapshots[0];
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.question, '再读一遍评论', '从头开始的新快照应记本轮的问题');
    assert.equal(snapshot.full.batches, 1, '从头开始 batches 回到 1');
    assert.ok(finalReceipt && !finalReceipt.includes(AUTO_RESUME_NOTICE), '从头开始不带自动续读说明');
  });
}

// ---- 评论 e：没有旧快照＋append=true → 既有回执逐字不变 ----
{
  const sessionId = 'rs-cmt5';
  setupSession(sessionId, '把全部评论都读一遍');
  resetBili(cmtView());
  setupCommentFixture(1, 2, 1);
  let receipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：忽略。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true, append: true }, 'call_cmt5_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('CMT5_DONE');
  };
  requestIdx = 0;
  const turn = await runTurn(sessionId, pageCtxCmt);
  await test('cmt-无旧快照append=true-既有回执逐字不变', () => {
    assert.equal(turn.terminal.type, 'done');
    assert.equal(receipt,
      '没有可继续的评论读全进度（找不到同视频的评论读全记录），请重新读取：不带续读参数重新发起读取全部评论。',
      `回执应逐字保持：${receipt.slice(0, 160)}`);
    assert.equal(mainCalls.length, 0, '没有旧快照时不发主评论请求');
  });
}

// ---- 评论 h：被限流暂停（未读完）＋不带 append → 按续读处理 ----
{
  const sessionId = 'rs-cmt6';
  setupSession(sessionId, '把所有评论连楼中楼都读了');
  resetBili(cmtView());
  setupCommentFixture(1, 2, 2);
  replyIntercept = (url) => url.searchParams.get('root') === '2' && Number(url.searchParams.get('pn')) === 2 ? limited() : undefined;
  let throttleReceipt = '';
  let finalReceipt = '';
  let mainCallsAfterTurn1 = 0;
  let threadCallsAfterTurn1 = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批评论要点。');
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    if (!userContinue) {
      if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cmt6_a');
      throttleReceipt = lastToolReceipt(body);
      return chatAnswer('CMT6_THROTTLED：读取被B站限流暂停了。');
    }
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cmt6_b');
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('CMT6_DONE：已从断点读完并作答。');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId, pageCtxCmt);
  mainCallsAfterTurn1 = mainCalls.length;
  threadCallsAfterTurn1 = threadCalls.length;
  addUserMessage(sessionId, '继续', 2000);
  requestIdx = 0;
  replyIntercept = null;
  const turn2 = await runTurn(sessionId, pageCtxCmt);
  await test('cmt-限流暂停未读完-不带append按续读处理', () => {
    assert.equal(turn1.terminal.type, 'done');
    assert.equal(turn2.terminal.type, 'done', `轮2 应正常收尾：${turn2.terminal.message ?? ''}`);
    assert(throttleReceipt.includes('【评论全量读取｜被B站限流暂停】'), '轮1 应为限流回执');
    assert.equal(mainCalls.length, mainCallsAfterTurn1, '续读不得重发主评论列表请求');
    const turn2Calls = threadCalls.slice(threadCallsAfterTurn1);
    // 被限流停批的快照：单元 1（楼2，点赞更高）停在第 2 页，单元 2（楼1）未开始。
    assert.deepEqual(turn2Calls, [{ root: '2', pn: 2 }, { root: '1', pn: 1 }, { root: '1', pn: 2 }],
      `被限流的快照未读完：不带 append 应从断点（楼2 第 2 页）续读且不重读已读页：实际 ${JSON.stringify(turn2Calls)}`);
    const snapshot = localStore.get(`ps.s.${sessionId}`).videoFeedback.find((item) => item.key === `comments-full:${AID_CMT}`);
    assert.equal(snapshot.complete, true);
    assert.ok(finalReceipt.startsWith(AUTO_RESUME_NOTICE), '限流快照的自动续读最终证据最前应带说明');
  });
}

// ===========================================================================
// g：资料目录行（videoFeedbackCatalog 函数级）
// ===========================================================================

/** 目录行用快照构造器：与 video-feedback-context-test.mjs 同构，加 full 字段。 */
const catalogSnapshot = (overrides = {}) => ({
  key: 'comments-full:320', kind: 'comments', title: '目录行验证视频', url: 'https://www.bilibili.com/video/BV1RESUMEC',
  bvid: BV_CMT, aid: AID_CMT, cid: CID_CMT, page: 1, fetchedAt: 2, requestedCount: 3000,
  readCount: 3000, scannedCount: 3000, matchedCount: 3000, sampled: false, truncated: true,
  complete: false, coverage: '全量读取进行中', records: [], warnings: [], ...overrides,
});

await test('目录-未读完评论楼清单已确定-带楼进度与续读参数', () => {
  const snapshot = catalogSnapshot({
    totals: { comments: 900 },
    full: { totalUnits: 112, nextUnit: 55, doneUnits: Array.from({ length: 54 }, (_, i) => i + 1),
      failedUnits: [], blockedUnits: [], throttled: false, batches: 3, notes: [], readCount: 2009,
      threadIds: Array.from({ length: 112 }, (_, i) => String(112 - i)) },
  });
  const line = videoFeedbackCatalog(snapshot);
  assert.equal(line,
    '目录行验证视频（BV1RESUMEC / 视频评论）已存 0 条原文，匹配 3000 条，视频共 900 条评论（含楼中楼），可读范围和已存原文有限。' +
    '；读全未完成（楼中楼已读完 54/112 个楼），用户要求继续读取时用 read_video_feedback（kind=comments、full=true、append=true）从断点接着读',
    `目录行应以条件句追加续读提示且原有部分逐字不变：${line}`);
});

await test('目录-未读完评论楼清单未确定-带主评论未读完提示', () => {
  const snapshot = catalogSnapshot({
    full: { totalUnits: 0, nextUnit: 1, doneUnits: [], failedUnits: [], blockedUnits: [],
      throttled: false, batches: 1, notes: [], readCount: 440 },
  });
  const line = videoFeedbackCatalog(snapshot);
  assert(line.endsWith('；读全未完成（主评论尚未读完），用户要求继续读取时用 read_video_feedback（kind=comments、full=true、append=true）从断点接着读'),
    `楼清单未确定应以条件句提示主评论尚未读完：${line}`);
  assert(!line.includes('楼中楼已读完'), '楼清单未确定时不得出现楼进度');
});

await test('目录-未读完弹幕-带分段进度与续读参数', () => {
  const snapshot = catalogSnapshot({
    key: `danmaku-full:${CID_DAN}`, kind: 'danmaku', page: 1, range: { from: 0, to: 14400 },
    totals: { danmaku: 5000 },
    full: { totalUnits: 40, nextUnit: 25, doneUnits: Array.from({ length: 24 }, (_, i) => i + 1),
      failedUnits: [], blockedUnits: [25], throttled: true, batches: 1, notes: [], readCount: 1791 },
  });
  const line = videoFeedbackCatalog(snapshot);
  assert(line.endsWith('；读全未完成（已读 24/40 个分段），用户要求继续读取时用 read_video_feedback（kind=danmaku、full=true、append=true）从断点接着读'),
    `弹幕目录行应以条件句带分段进度与续读参数：${line}`);
});

await test('目录-已读完读全快照-行逐字不变', () => {
  const snapshot = catalogSnapshot({
    truncated: false, complete: true,
    full: { totalUnits: 40, nextUnit: 41, doneUnits: Array.from({ length: 40 }, (_, i) => i + 1),
      failedUnits: [], blockedUnits: [], throttled: false, batches: 2, notes: [], readCount: 2009 },
  });
  const line = videoFeedbackCatalog(snapshot);
  assert.equal(line,
    '目录行验证视频（BV1RESUMEC / 视频评论）已存 0 条原文，匹配 3000 条。',
    `已读完的读全快照目录行不得变化：${line}`);
  assert(!line.includes('读全未完成'), '已读完快照不得带续读提示');
});

await test('目录-普通快照-行逐字不变', () => {
  const snapshot = catalogSnapshot({
    key: 'comments:320:mixed', sampled: true, complete: false,
  });
  delete snapshot.full;
  const line = videoFeedbackCatalog(snapshot);
  assert.equal(line,
    '目录行验证视频（BV1RESUMEC / 视频评论）已存 0 条原文，匹配 3000 条，可读范围和已存原文有限。',
    `普通快照目录行不得变化：${line}`);
  assert(!line.includes('读全未完成'), '普通快照不得带续读提示');
});

const failed = results.filter((r) => !r.pass);
console.log(`\nASSERTIONS total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
if (failed.length) {
  for (const item of failed) console.log(`FAILED ${item.id}`);
  process.exitCode = 1;
}
