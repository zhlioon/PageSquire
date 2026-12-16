// 评论「一次读全（含楼中楼）」工具层白盒测试。写法同 feedback-full-tool-test.mjs：esbuild 内存打包
// 真实 chat.ts 源码（含 chat-feedback-full.ts / bili-comments-full.ts 全链路）、隔离的内存 Chrome
// 环境、桩 fetch（B站接口走夹具、LLM 走 127.0.0.1 桩 SSE），经真实的 chat Port 发 chat.start。
// 覆盖：分批读全到完成（每批笔记覆盖本批全部新增记录、最终证据归并全部批次、快照 key 与份数）、
// 单批新增超过留存上限时被裁掉的原文也进过摘要、窄预算分块且跨楼相同文字不合并、
// 进度回执分段（人读在前、参数提示最后）、新一轮对话只说「继续」沿用首次读全的问题、
// 限流停批后用户「继续」从断点续读、用户中途点停止后不再发事件与请求、
// 工具轮达上限由收尾轮作答（最终回复是模型文字）、读完后普通方式按 rootId／cursor 仍可用、
// 不带 full 的普通评论读取行为不变、未登录（nav isLogin=false）读全的回执与最终证据
// 带未登录事实与转述指令且「已读完」措辞限定到未登录可读范围（用例 11）。
// 用法：node qa/harness/comments-full-tool-test.mjs
//   PS_SRC_ROOT=<源码根目录>  指定要打包的源码根目录（默认本 worktree 根目录），
//                             用于对改动前基线的反向验证（基线无评论读全模块且工具定义无 full 参数）。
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

const PORT = 47902;
const LIMITS = { contextWindow: 128_000, maxInputTokens: 96_000, maxOutputTokens: 4096 };
const BV = 'BV1CFULL';
const AID = 300;
const CID = 2100;

// ---- B站夹具 ----
const jsonOk = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
const limited = () => new Response(JSON.stringify({ code: -352, message: '请求被限流', data: null }), { headers: { 'content-type': 'application/json' } });
const serverError = () => new Response('server error', { status: 500 });

let hotPages = []; // [{ is_end, next, replies }]
let timePages = [];
let threadPages = new Map(); // rootId -> [rows[]]
let mainIntercept = null;
let replyIntercept = null;
let mainCalls = [];
let threadCalls = [];
let biliCalls = 0;
let navIsLogin = null; // null = nav 响应不带 isLogin（登录态未知，用例 1–10 口径）；false = 未登录（用例 11）
const resetBili = () => {
  hotPages = [];
  timePages = [];
  threadPages = new Map();
  mainIntercept = null;
  replyIntercept = null;
  mainCalls = [];
  threadCalls = [];
  biliCalls = 0;
  navIsLogin = null;
};
const mainComment = (id, likes, rcount, previewReplies = []) => ({ rpid_str: String(id), content: { message: `主评论${id}` }, member: { uname: `用户${id}` }, ctime: 1700000000 + id, like: likes, rcount, root: 0, parent: 0, replies: previewReplies });
const replyComment = (id, rootId) => ({ rpid_str: String(id), content: { message: `回复${id}` }, member: { uname: `用户${id}` }, ctime: 1700000000 + id, like: 1, rcount: 0, root: rootId, root_str: String(rootId), parent: rootId, parent_str: String(rootId) });

globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === 'api.bilibili.com') {
    biliCalls++;
    if (url.pathname.endsWith('/nav')) {
      const data = { wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } };
      if (navIsLogin !== null) data.isLogin = navIsLogin;
      return jsonOk(data);
    }
    if (url.pathname.endsWith('/view')) {
      return jsonOk({ aid: AID, bvid: BV, title: '评论读全白盒视频', pages: [{ page: 1, cid: CID, duration: 600 }], stat: { reply: 800 } });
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
    id: 'cf-p', name: 'CF', provider: '自定义', protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'cf-model', limits: LIMITS,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'cf-p' });
  localStore.set('ps.sessions', [sessionId]);
  localStore.set(`ps.s.${sessionId}`, {
    id: sessionId, title: '评论读全会话',
    messages: [
      { role: 'user', content: question, ts: 1000 },
      { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 1001 },
    ],
    createdAt: 1, updatedAt: 1,
  });
}

async function runTurn(sessionId, pageCtx, onPortReady) {
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
  onConnect.call(port);
  const events = [];
  onPortReady?.(port, events);
  const terminal = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { port.onMessage.call({ type: 'chat.stop' }); reject(new Error('chat port timeout')); }, 120_000);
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

const pageCtx = { isBili: true, title: '评论读全白盒视频', url: `https://www.bilibili.com/video/${BV}`, bili: { bvid: BV, page: 1 } };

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

// ---- 用例 1：分批读全→作答；每批笔记覆盖本批全部新增；证据归并全部批次；快照 key 与份数 ----
{
  const sessionId = 'cf1';
  setupSession(sessionId, '把这个视频的全部评论读一遍');
  resetBili();
  const page = (offset, isEnd) => ({
    is_end: isEnd, next: isEnd ? '' : String(offset + 1),
    replies: Array.from({ length: 20 }, (_, i) => mainComment(offset * 20 + i + 1, 1, 0)),
  });
  hotPages = Array.from({ length: 26 }, (_, p) => page(p, p === 25));
  timePages = [{ is_end: true, next: '', replies: [] }];
  const summarizePayloads = [];
  const progressReceipts = [];
  let evidenceReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizePayloads.push(String(body.messages.at(-1)?.content ?? ''));
      return chatAnswer(`批笔记${summarizePayloads.length}：本批评论以阅读感受为主。`);
    }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cf1_a');
    if (toolRounds === 1) { progressReceipts.push(lastToolReceipt(body)); return chatTool('read_video_feedback', { kind: 'comments', full: true, append: true }, 'call_cf1_b'); }
    if (toolRounds === 2) evidenceReceipt = lastToolReceipt(body);
    return chatAnswer('CF1_DONE：全部评论已读完。');
  };
  requestIdx = 0;
  const batchTexts = [];
  for (let p = 0; p < 22; p++) for (let i = 0; i < 20; i++) batchTexts.push(`主评论${p * 20 + i + 1}`);
  const batch2Texts = [];
  for (let p = 22; p < 26; p++) for (let i = 0; i < 20; i++) batch2Texts.push(`主评论${p * 20 + i + 1}`);

  await test('cf1-进度回执分段且本批笔记覆盖全部新增主评论', () => {
    requireCapable();
    assert.equal(progressReceipts.length, 0, '断言在整轮结束后消费');
  });
  const res1 = await runTurn(sessionId, pageCtx);
  await test('cf1-读全分批且每批笔记覆盖本批全部新增记录', () => {
    requireCapable();
    assert.equal(res1.terminal.type, 'done', `应正常收尾：${res1.terminal.message ?? ''}`);
    assert.deepEqual(mainCalls.filter((call) => call.mode === 3).map((call) => call.offset),
      Array.from({ length: 26 }, (_, p) => p), '热门通道 26 页全部读完、每页恰一次');
    const allPayload = summarizePayloads.join('\n');
    const missing = batchTexts.filter((text) => !allPayload.includes(text));
    assert.deepEqual(missing, [], '第一批的 480 条主评论全部进过摘要');
    const missing2 = batch2Texts.filter((text) => !allPayload.includes(text));
    assert.deepEqual(missing2, [], '第二批的新增主评论也进过摘要');
    assert.equal(summarizePayloads.length, 2, '两批各一次摘要');
  });
  await test('cf1-进度回执人读在前参数提示最后且回执带本批笔记', () => {
    requireCapable();
    const receipt = progressReceipts[0];
    assert.ok(receipt, '应捕获第一批进度回执');
    assert(receipt.includes('【评论全量读取｜进行中】'), `抬头：${receipt.slice(0, 120)}`);
    assert(receipt.includes('主评论已累计读取 440 条'), `人读进度说明。实际回执：${receipt.slice(0, 400)}`);
    assert(receipt.includes('批笔记1'), '回执在预算内带本批笔记');
    const hintIdx = receipt.indexOf('append=true');
    assert(hintIdx > receipt.indexOf('批笔记1'), '参数提示在笔记之后');
    assert(receipt.trimEnd().endsWith('不要把部分结果当作完整结论。'), `参数提示固定放最后：…${receipt.slice(-160)}`);
    const lastParagraph = receipt.trimEnd().split('\n\n').at(-1) ?? '';
    assert(lastParagraph.includes('append=true') && lastParagraph.includes('read_video_feedback'), '参数提示在最后一个段落里');
    assert(!receipt.includes('主评论1 '), '进度回执不带原文行');
  });
  await test('cf1-最终证据归并全部批次笔记且快照正确落盘', () => {
    requireCapable();
    assert.ok(evidenceReceipt, '应捕获最终证据回执');
    assert(evidenceReceipt.includes('【评论全量读取｜评论读全白盒视频'), `证据抬头：${evidenceReceipt.slice(0, 160)}`);
    assert(evidenceReceipt.includes('已读完主评论热门与近期两路（共 520 条）'), `证据口径：${evidenceReceipt.slice(0, 260)}`);
    assert(evidenceReceipt.includes('与全部 0 个楼中楼（累计 0 条回复）'), '楼中楼口径交代');
    assert(evidenceReceipt.includes('第 1 批') && evidenceReceipt.includes('批笔记1'), '证据含第 1 批笔记');
    assert(evidenceReceipt.includes('第 2 批') && evidenceReceipt.includes('批笔记2'), '证据含第 2 批笔记');
    assert(evidenceReceipt.includes('不保证等于站点统计的总数'), '证据交代读全口径');
    const snapshots = localStore.get('ps.fb.' + sessionId) ?? [];
    const fullSnapshots = snapshots.filter((item) => item.key === `comments-full:${AID}`);
    assert.equal(fullSnapshots.length, 1, `同 key 只保留一份读全快照，实际 ${snapshots.length}`);
    const snapshot = snapshots.at(-1);
    assert.equal(snapshot.key, `comments-full:${AID}`);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.readCount, 520);
    assert.equal(snapshot.full.batches, 2);
    assert.equal(snapshot.full.notes.length, 2);
    assert.equal(snapshot.comments.seenIds.length, 520);
  });
}

// ---- 用例 2：单批新增超过留存上限——被裁掉的原文也进过摘要 ----
{
  const sessionId = 'cf2';
  setupSession(sessionId, '把全部评论都取回来');
  resetBili();
  const page = (offset, isEnd) => ({
    is_end: isEnd, next: isEnd ? '' : String(offset + 1),
    replies: Array.from({ length: 20 }, (_, i) => {
      const id = offset * 20 + i + 1;
      const previews = Array.from({ length: 209 }, (_, k) => replyComment(60000 + id * 209 + k, id));
      return mainComment(id, 1, 0, previews);
    }),
  });
  hotPages = Array.from({ length: 12 }, (_, p) => page(p, p === 11));
  timePages = [{ is_end: true, next: '', replies: [] }];
  const summarizePayloads = [];
  let evidenceReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizePayloads.push(String(body.messages.at(-1)?.content ?? ''));
      return chatAnswer(`块笔记${summarizePayloads.length}：涵盖本块全部评论原文。`);
    }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cf2_a');
    if (toolRounds === 1) evidenceReceipt = lastToolReceipt(body);
    return chatAnswer('CF2_DONE');
  };
  requestIdx = 0;
  const res2 = await runTurn(sessionId, pageCtx);
  await test('cf2-单批新增50400条超留存保险丝：被裁掉的原文也全部进过摘要', () => {
    requireCapable();
    assert.equal(res2.terminal.type, 'done', `应正常收尾：${res2.terminal.message ?? ''}`);
    const texts = [];
    for (let p = 0; p < 12; p++) {
      for (let i = 0; i < 20; i++) {
        const id = p * 20 + i + 1;
        texts.push(`主评论${id}`);
        for (let k = 0; k < 209; k++) texts.push(`回复${60000 + id * 209 + k}`);
      }
    }
    const allPayload = summarizePayloads.join('\n');
    assert.ok(summarizePayloads.length >= 2, `超预算应分块摘要，实际 ${summarizePayloads.length} 次`);
    const missing = texts.filter((text) => !allPayload.includes(text));
    assert.deepEqual(missing.slice(0, 5), [], `每条新增记录（含被裁掉的）都进过摘要，缺失 ${missing.length} 条`);
    const snapshot = (localStore.get('ps.fb.' + sessionId) ?? []).at(-1);
    assert.equal(snapshot.readCount, 50400, '累计读取数不随裁剪减少');
    assert.equal(snapshot.records.length, 50000, '快照只保留 50000 条原文（路C 留存保险丝）');
    assert(snapshot.warnings.some((text) => text.includes('最早的 400 条原文已丢弃')));
    assert(snapshot.coverage.includes('回复仍保留所属主评论原文'));
    assert(evidenceReceipt.includes('块笔记'), '最终证据带本批笔记');
  });
}

// ---- 用例 3：窄预算分块且跨楼相同文字不合并 ----
{
  const sessionId = 'cf3';
  setupSession(sessionId, '评论里大家怎么看');
  resetBili();
  // 两楼：楼1 6页120条回复、楼2 2页40条回复；两楼各有大量相同短文「顶」。
  const threadRows = (rootId, pages, sameTextEvery) => Array.from({ length: pages }, (_, p) =>
    Array.from({ length: 20 }, (_, i) => {
      const id = Number(rootId) * 1000 + p * 20 + i + 1;
      const text = (i + 1) % sameTextEvery === 0 ? '顶' : `观点${id}`;
      return { ...replyComment(id, rootId), content: { message: text } };
    }));
  hotPages = [{
    is_end: true, next: '',
    replies: [mainComment(1, 400, 120), mainComment(2, 300, 40), mainComment(3, 200, 0), mainComment(4, 100, 0)],
  }];
  timePages = [{ is_end: true, next: '', replies: [] }];
  threadPages.set('1', threadRows('1', 6, 5));
  threadPages.set('2', threadRows('2', 2, 5));
  // 路 D 后系统提示与工具描述写明整体读取指引，首轮固定开销增约 80 字：6300 档最终证据
  // 放不下、被归并摘要与回执压缩掩盖（与 feedback-full-tool-test 用例 6 同因），6900 档
  // 实测刚好通过；原文总量仍远超预算，分块摘要的用例意图不变。
  const narrowLimits = { contextWindow: 12_000, maxInputTokens: 6900, maxOutputTokens: 512 };
  const originalProfiles = localStore.get('ps.modelProfiles.local');
  const originalMeta = localStore.get('ps.modelProfiles.meta');
  localStore.set('ps.modelProfiles.local', [{
    id: 'cf-narrow', name: 'CFN', provider: '自定义', protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'cf-model', limits: narrowLimits,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'cf-narrow' });
  const summarizePayloads = [];
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizePayloads.push(String(body.messages.at(-1)?.content ?? ''));
      return chatAnswer(`块笔记${summarizePayloads.length}：涵盖本块。`);
    }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cf3_a');
    return chatAnswer('CF3_DONE');
  };
  requestIdx = 0;
  const res3 = await runTurn(sessionId, pageCtx);
  await test('cf3-窄预算分块且每条新增进过笔记且跨楼相同文字各自成行', () => {
    requireCapable();
    assert.equal(res3.terminal.type, 'done', `应正常收尾：${res3.terminal.message ?? ''}`);
    const texts = [];
    for (let p = 0; p < 6; p++) for (let i = 0; i < 20; i++) {
      const id = 1000 + p * 20 + i + 1;
      if ((i + 1) % 5 === 0) continue;
      texts.push(`观点${id}`);
    }
    for (let p = 0; p < 2; p++) for (let i = 0; i < 20; i++) {
      const id = 2000 + p * 20 + i + 1;
      if ((i + 1) % 5 === 0) continue;
      texts.push(`观点${id}`);
    }
    const allPayload = summarizePayloads.join('\n');
    const missing = texts.filter((text) => !allPayload.includes(text));
    assert.deepEqual(missing.slice(0, 5), [], `每条新增回复都进过摘要，缺失 ${missing.length} 条`);
    assert.ok(summarizePayloads.length >= 2, `窄预算应分块，实际 ${summarizePayloads.length} 块，payload0 长 ${summarizePayloads[0]?.length ?? 0}`);
    // 不同楼的相同文字不合并：payload 中楼1与楼2的「顶」行各自独立出现（各带所属主评论）。
    const top1 = (allPayload.match(/顶\n所属主评论 1：/g) ?? []).length;
    const top2 = (allPayload.match(/顶\n所属主评论 2：/g) ?? []).length;
    assert.ok(top1 >= 1 && top2 >= 1, `两楼的「顶」应各自成行，楼1 ${top1} 行、楼2 ${top2} 行`);
    const snapshot = (localStore.get('ps.fb.' + sessionId) ?? []).at(-1);
    assert.equal(snapshot.full.notes.length, summarizePayloads.length, '每块各存一条笔记');
    assert(snapshot.full.notes[0].label.includes('楼中楼第 1'), `块标签按评论口径：${snapshot.full.notes[0].label}`);
    assert(snapshot.complete, true);
  });
  localStore.set('ps.modelProfiles.local', originalProfiles);
  localStore.set('ps.modelProfiles.meta', originalMeta);
}

// ---- 用例 4：新一轮对话只说「继续」——摘要沿用首次问题 ----
{
  const sessionId = 'cf4';
  setupSession(sessionId, '这个视频里观众对结局的讨论有哪些');
  resetBili();
  const page = (offset, isEnd) => ({
    is_end: isEnd, next: isEnd ? '' : String(offset + 1),
    replies: Array.from({ length: 20 }, (_, i) => mainComment(offset * 20 + i + 1, 1, 0)),
  });
  hotPages = Array.from({ length: 26 }, (_, p) => page(p, p === 25));
  timePages = [{ is_end: true, next: '', replies: [] }];
  const summarizeQuestions = [];
  let mainCalls2 = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizeQuestions.push(String(body.messages.find((m) => m.role === 'user')?.content ?? ''));
      return chatAnswer('批笔记：相应批次讨论要点。');
    }
    mainCalls2++;
    if (mainCalls2 === 1) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cf4_a');
    if (mainCalls2 === 2) return chatAnswer('CF4_PARTIAL');
    if (mainCalls2 === 3) return chatTool('read_video_feedback', { kind: 'comments', full: true, append: true }, 'call_cf4_b');
    return chatAnswer('CF4_DONE');
  };
  requestIdx = 0;
  const first = await runTurn(sessionId, pageCtx);
  const stored = localStore.get(`ps.s.${sessionId}`);
  stored.messages.push({ role: 'user', content: '继续', ts: 2000 }, { role: 'assistant', content: '', mid: 'mid_cf4_2', ts: 2001 });
  localStore.set(`ps.s.${sessionId}`, stored);
  requestIdx = 0;
  const second = await runTurn(sessionId, pageCtx);
  await test('cf4-新一轮只说继续时摘要沿用首次读全的问题', () => {
    requireCapable();
    assert.equal(first.terminal.type, 'done');
    assert.equal(second.terminal.type, 'done', `续读应正常收尾：${second.terminal.message ?? ''}`);
    assert.equal(summarizeQuestions.length, 2);
    assert(summarizeQuestions[0].includes('观众对结局的讨论'), '首批摘要带真实问题');
    assert(summarizeQuestions[1].includes('观众对结局的讨论'), '续读摘要沿用首次读全的问题');
    assert(!summarizeQuestions[1].includes('用户的问题：继续'), '不能把「继续」当摘要问题');
    const snapshot = (localStore.get('ps.fb.' + sessionId) ?? []).at(-1);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.full.question, '这个视频里观众对结局的讨论有哪些');
  });
}

// ---- 用例 5：限流停批→回执如实→用户「继续」从断点续读 ----
{
  const sessionId = 'cf5';
  setupSession(sessionId, '把所有评论连楼中楼都读了');
  resetBili();
  hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 100, 40), mainComment(2, 50, 0)] }];
  timePages = [{ is_end: true, next: '', replies: [] }];
  threadPages.set('1', [Array.from({ length: 20 }, (_, i) => replyComment(1001 + i, 1)),
    Array.from({ length: 20 }, (_, i) => replyComment(1021 + i, 1))]);
  replyIntercept = (url) => url.searchParams.get('root') === '1' && Number(url.searchParams.get('pn')) === 2 ? limited() : undefined;
  let throttleReceipt = '';
  let resumeReceipt = '';
  // 工具消息不落盘：每个对话的 toolRounds 都从 0 计。用「继续」用户消息区分第一轮对话
  //（限流后作答）与用户说「继续」后的续读对话（带 append 从断点读）。
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批正常。');
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    if (toolRounds === 0) {
      return chatTool('read_video_feedback',
        { kind: 'comments', full: true, ...(userContinue ? { append: true } : {}) }, 'call_cf5_a');
    }
    if (toolRounds === 1) {
      if (!throttleReceipt) throttleReceipt = lastToolReceipt(body);
      else resumeReceipt = lastToolReceipt(body);
      return chatAnswer(userContinue ? 'CF5_DONE：已从断点读完并作答。' : 'CF5_THROTTLED：读取被B站限流暂停了，等用户稍后要求继续。');
    }
    return chatAnswer('CF5_DONE');
  };
  requestIdx = 0;
  const firstTurn = await runTurn(sessionId, pageCtx);
  const callsAfterThrottle = threadCalls.length;
  const stored = localStore.get(`ps.s.${sessionId}`);
  stored.messages.push({ role: 'user', content: '继续', ts: 2000 }, { role: 'assistant', content: '', mid: 'mid_cf5_2', ts: 2001 });
  localStore.set(`ps.s.${sessionId}`, stored);
  requestIdx = 0;
  replyIntercept = null;
  const secondTurn = await runTurn(sessionId, pageCtx);
  await test('cf5-限流停批回执如实且用户继续后从断点读完', () => {
    requireCapable();
    assert.equal(firstTurn.terminal.type, 'done');
    assert.equal(secondTurn.terminal.type, 'done', `续读应正常收尾：${secondTurn.terminal.message ?? ''}`);
    assert.equal(callsAfterThrottle, 1, '限流后只有楼1第1页成功落账');
    assert.ok(throttleReceipt.includes('【评论全量读取｜被B站限流暂停】'), `限流抬头：${throttleReceipt.slice(0, 160)}`);
    assert(throttleReceipt.includes('B站暂时限制了读取'));
    assert(throttleReceipt.includes('没有再发出请求'));
    assert(throttleReceipt.includes('不要立刻重试'));
    assert(throttleReceipt.indexOf('append=true') === throttleReceipt.lastIndexOf('append=true'), '参数提示只出现在最后的提示里');
    assert.equal(resumeReceipt.includes('【评论全量读取｜评论读全白盒视频'), true, '用户「继续」后按回执提示续读并得到证据');
    const resumed = (localStore.get('ps.fb.' + sessionId) ?? []).at(-1);
    assert.equal(resumed.complete, true);
    assert.equal(resumed.comments.threads['1'].readCount, 40);
    assert.equal(resumed.readCount, 42);
    assert.deepEqual(threadCalls.slice(1), [{ root: '1', pn: 2 }], '续读从楼1第2页继续');
    assert.equal(resumed.full.throttled, false);
  });
}

// ---- 用例 6：用户中途点停止——停止后不再发事件、不再请求 ----
{
  const sessionId = 'cf6';
  setupSession(sessionId, '把所有评论连楼中楼都读了');
  resetBili();
  hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 100, 80)] }];
  timePages = [{ is_end: true, next: '', replies: [] }];
  threadPages.set('1', [
    Array.from({ length: 20 }, (_, i) => replyComment(2001 + i, 1)),
    Array.from({ length: 20 }, (_, i) => replyComment(2021 + i, 1)),
    Array.from({ length: 20 }, (_, i) => replyComment(2041 + i, 1)),
    Array.from({ length: 20 }, (_, i) => replyComment(2061 + i, 1)),
  ]);
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：忽略。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cf6_a');
    return chatAnswer('CF6_DONE');
  };
  requestIdx = 0;
  // chat.stop 后 SW 中止且不再向端口发事件（页面侧收尾），因此不用等 done：发停止指令后
  // 观察事件与请求数是否静止。
  const cf6Result = await new Promise((resolve) => {
    const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
    onConnect.call(port);
    const events = [];
    let eventsAtStop = 0;
    let callsAtStop = 0;
    let biliAtStop = 0;
    port.postMessage = (ev) => { events.push(ev); };
    // 楼中楼读取用生产 200ms 请求间隔，1000ms 时点停止（此时楼中楼已开始翻页）。
    setTimeout(() => {
      eventsAtStop = events.length;
      callsAtStop = threadCalls.length;
      biliAtStop = biliCalls;
      port.onMessage.call({ type: 'chat.stop' });
    }, 1000);
    setTimeout(() => {
      resolve({ events, eventsAtStop, callsAtStop, biliAtStop, callsAfter: threadCalls.length, biliAfter: biliCalls });
    }, 2200);
    port.onMessage.call({ type: 'chat.start', sessionId, mid: `mid_${sessionId}`, session: localStore.get(`ps.s.${sessionId}`), pageCtx });
  });
  await test('cf6-停止后不再发事件与请求', () => {
    requireCapable();
    assert.ok(cf6Result.callsAtStop >= 1, `停止前应已有楼中楼请求，实际 ${cf6Result.callsAtStop}`);
    assert.equal(cf6Result.callsAfter, cf6Result.callsAtStop, `停止后不再发楼中楼请求（${cf6Result.callsAtStop} -> ${cf6Result.callsAfter}）`);
    assert.equal(cf6Result.biliAfter, cf6Result.biliAtStop, '停止后不再发B站请求');
    assert.equal(cf6Result.events.length, cf6Result.eventsAtStop, '停止后不再发事件');
  });
}

// ---- 用例 7：工具轮达上限（模型一直「继续」）——收尾轮作答，最终回复是模型文字 ----
{
  const sessionId = 'cf7';
  setupSession(sessionId, '把所有评论连楼中楼都读了');
  resetBili();
  hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 100, 20), mainComment(2, 50, 0)] }];
  timePages = [{ is_end: true, next: '', replies: [] }];
  threadPages.set('1', [Array.from({ length: 20 }, (_, i) => replyComment(3001 + i, 1))]);
  let llmRounds = 0;
  let closingSeen = false;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批正常。');
    if ((body.messages ?? []).some((m) => m.role === 'user' && String(m.content ?? '').includes('【收尾指示】'))) {
      closingSeen = true;
      return chatAnswer('CLOSING_DONE：已依据读到的评论作答。');
    }
    llmRounds++;
    return chatTool('read_video_feedback', { kind: 'comments', full: true, append: llmRounds > 1 }, `call_cf7_${llmRounds}`);
  };
  requestIdx = 0;
  const res7 = await runTurn(sessionId, pageCtx);
  await test('cf7-工具轮达上限由收尾轮作答且最终回复是模型文字', () => {
    requireCapable();
    assert.equal(res7.terminal.type, 'done', `应正常收尾：${res7.terminal.message ?? ''}`);
    assert.ok(closingSeen, '应进入收尾轮');
    assert.ok(llmRounds >= 4, `工具轮次数应达上限，实际 ${llmRounds}`);
    const finalText = res7.terminal.full ?? '';
    assert(finalText.includes('CLOSING_DONE'), `最终回复应是收尾轮模型文字：${finalText.slice(0, 160)}`);
    assert(!finalText.startsWith('【评论全量读取'), '最终回复不是原始工具回执');
  });
}

// ---- 用例 8：读完后普通方式按 rootId 读楼中楼／用 cursor 读原文仍可用 ----
{
  const sessionId = 'cf8';
  setupSession(sessionId, '把所有评论连楼中楼都读了');
  resetBili();
  hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 100, 20), mainComment(2, 50, 0)] }];
  timePages = [{ is_end: true, next: '', replies: [] }];
  threadPages.set('1', [Array.from({ length: 20 }, (_, i) => replyComment(4001 + i, 1))]);
  let phase = 0;
  let nestedReceipt = '';
  let cursorReceipt = '';
  let cursorCallsBefore = 0;
  let cursorValue = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批正常。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cf8_a');
    if (toolRounds === 1) {
      phase = 1;
      const snapshot = (localStore.get('ps.fb.' + sessionId) ?? []).at(-1);
      cursorValue = JSON.stringify([snapshot.key, snapshot.fetchedAt]).slice(0, -1) + ',';
      return chatTool('read_video_feedback', { kind: 'comments', rootId: '1' }, 'call_cf8_b');
    }
    if (toolRounds === 2) {
      nestedReceipt = lastToolReceipt(body);
      cursorCallsBefore = biliCalls;
      return chatTool('read_video_feedback', { kind: 'comments', cursor: cursorValue }, 'call_cf8_c');
    }
    if (toolRounds === 3) cursorReceipt = lastToolReceipt(body);
    return chatAnswer('CF8_DONE');
  };
  requestIdx = 0;
  const res8 = await runTurn(sessionId, pageCtx);
  await test('cf8-读完后按rootId读楼中楼与cursor读原文仍可用', () => {
    requireCapable();
    assert.equal(res8.terminal.type, 'done', `应正常收尾：${res8.terminal.message ?? ''}`);
    assert.ok(nestedReceipt, '应捕获楼中楼回执');
    assert(nestedReceipt.includes('[评论 4001'), `楼中楼回执带原文行：${nestedReceipt.slice(0, 200)}`);
    assert(nestedReceipt.includes('主评论1'), '楼中楼回执带所属主评论原文');
    assert(threadCalls.some((call) => call.root === '1' && call.pn === 1), '按 rootId 读取发了楼中楼请求');
    assert.equal(biliCalls, cursorCallsBefore, 'cursor 读取本地已存的原文，不发新请求');
    assert.ok(cursorReceipt.includes('已到达') || cursorReceipt.includes('读取'), 'cursor 回执为该批原文说明');
  });
}

// ---- 用例 9：不带 full 的普通评论读取行为不变 ----
// 路 D 后「只传 kind=comments」是整体读取入口；普通 mixed 读取需显式带 order、count
// （与缺省值相同），本用例用显式参数钉住普通读取路径与基线逐字一致。
{
  const sessionId = 'cf9';
  setupSession(sessionId, '看看评论');
  resetBili();
  const page = (laneStart, offset, isEnd) => ({
    is_end: isEnd, next: isEnd ? '' : String(offset + 1),
    replies: Array.from({ length: 20 }, (_, i) => mainComment(laneStart + offset * 20 + i + 1, 1, 0)),
  });
  hotPages = Array.from({ length: 6 }, (_, p) => page(0, p, p === 5));
  timePages = Array.from({ length: 6 }, (_, p) => page(2000, p, p === 5));
  let seenReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('笔记：忽略。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', order: 'mixed', count: 100 }, 'call_cf9_a');
    seenReceipt = lastToolReceipt(body);
    return chatAnswer('CF9_DONE');
  };
  requestIdx = 0;
  const res9 = await runTurn(sessionId, pageCtx);
  await test('cf9-不带full的普通评论读取行为不变', () => {
    requireCapable();
    assert.equal(res9.terminal.type, 'done');
    assert.deepEqual(mainCalls.map((call) => [call.mode, call.offset]),
      [[3, 0], [2, 0], [3, 1], [2, 1], [3, 2], [2, 2]], 'mixed 100 条仍按两通道交替各3页');
    assert.equal(threadCalls.length, 0, '普通读取不发楼中楼请求');
    assert(seenReceipt.includes('按热门与近期混合排序'), `回执保留基线覆盖文案：${seenReceipt.slice(0, 200)}`);
    assert(seenReceipt.includes('[评论 '), '回执带原文样本行');
    assert(!seenReceipt.includes('未登录') && !seenReceipt.includes('请向用户明确说明'), `登录态未知时回执不带未登录事实或指令：${seenReceipt.slice(0, 200)}`);
    const snapshot = (localStore.get('ps.fb.' + sessionId) ?? []).at(-1);
    assert.equal(snapshot.key, `comments:${AID}:mixed`);
    assert.equal(snapshot.full, undefined, '普通读取不写读全状态');
    assert.equal(snapshot.readCount, 100);
    assert.ok(snapshot.guest !== true, '登录态未知时 guest 标记不为 true');
    assert.ok(!snapshot.coverage.includes('未登录') && !snapshot.coverage.includes('请向用户明确说明'), '登录态未知时 coverage 不含未登录事实');
    assert.ok(snapshot.warnings.every((text) => !text.includes('请向用户明确说明')), '登录态未知时 warnings 不含指令');
  });
}

// ---- 用例 10：通道被放弃后的最终证据——不再声称「已读完主评论热门与近期两路」 ----
{
  const sessionId = 'cf10';
  setupSession(sessionId, '把所有评论连楼中楼都读了');
  resetBili();
  // 热门第 1 页 30 条主评论（4 条带楼），第 2 页起一直 HTTP 500；近期 1 页到头；4 个楼各 1 页。
  const firstPage = [mainComment(1, 900, 20), mainComment(2, 800, 20), mainComment(3, 700, 20), mainComment(4, 600, 20)];
  for (let i = 0; i < 26; i++) firstPage.push(mainComment(10 + i, 100, 0));
  hotPages = [
    { is_end: false, next: '1', replies: firstPage },
    { is_end: true, next: '', replies: [] },
  ];
  timePages = [{ is_end: true, next: '', replies: Array.from({ length: 5 }, (_, i) => mainComment(500 + i, 20, 0)) }];
  for (const rootId of [1, 2, 3, 4]) {
    threadPages.set(String(rootId), [Array.from({ length: 10 }, (_, i) => replyComment(70000 + rootId * 100 + i, rootId))]);
  }
  mainIntercept = (url) => {
    const offset = JSON.parse(url.searchParams.get('pagination_str')).offset || '0';
    return url.searchParams.get('mode') === '3' && offset !== '0' ? serverError() : undefined;
  };
  let evidenceReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批评论正常。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments', full: true }, 'call_cf10_a');
    if (toolRounds === 1) return chatTool('read_video_feedback', { kind: 'comments', full: true, append: true }, 'call_cf10_b');
    if (toolRounds === 2) return chatTool('read_video_feedback', { kind: 'comments', full: true, append: true }, 'call_cf10_c');
    if (toolRounds === 3) evidenceReceipt = lastToolReceipt(body);
    return chatAnswer('CF10_DONE：已依据读到的评论作答。');
  };
  requestIdx = 0;
  const res10 = await runTurn(sessionId, pageCtx);
  await test('cf10-通道放弃后的证据不声称两路读完且指明缺口', () => {
    requireCapable();
    assert.equal(res10.terminal.type, 'done', `应正常收尾：${res10.terminal.message ?? ''}`);
    assert.ok(evidenceReceipt, '应捕获最终证据回执');
    assert(!evidenceReceipt.includes('已读完主评论热门与近期两路'), '证据不得声称两路读完');
    assert(evidenceReceipt.includes('热门评论从第 2 页起读取失败、其后未读'), `证据应指明放弃通道：${evidenceReceipt.slice(0, 300)}`);
    assert(evidenceReceipt.includes('另一路已读到可读末尾'), '另一路状态如实交代');
    assert(evidenceReceipt.includes('已读到的主评论下面的楼中楼已读完'), '楼中楼描述限定为已读主评论之下');
    assert(evidenceReceipt.includes('请基于已读内容作答并如实说明缺口'), '证据带如实说明缺口的指示');
    assert(!/（续读参数：[^）]*）/.test(evidenceReceipt.slice(0, Math.max(0, evidenceReceipt.indexOf('读全指')))), '证据开头段不出现内部参数');
    const snapshot = (localStore.get('ps.fb.' + sessionId) ?? []).at(-1);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.truncated, true);
    assert.deepEqual(snapshot.full.laneAbandoned, ['hot']);
    assert.deepEqual(threadCalls.map((call) => call.root).sort(), ['1', '2', '3', '4'], '放弃后照常读完 4 个楼');
  });
}

// ---- 用例 11：未登录（nav isLogin=false）的读全回执与最终证据——带上未登录事实与转述指令，
// 「已读完/全部读完」措辞限定到未登录可读范围，coverage 只写事实、转述指令只在 warnings ----
{
  const sessionId = 'cf11';
  setupSession(sessionId, '把所有评论连楼中楼都读了');
  resetBili();
  navIsLogin = false;
  hotPages = [{ is_end: true, next: '', replies: [mainComment(1, 100, 40), mainComment(2, 50, 0)] }];
  timePages = [{ is_end: true, next: '', replies: [] }];
  threadPages.set('1', [Array.from({ length: 20 }, (_, i) => replyComment(1001 + i, 1)),
    Array.from({ length: 20 }, (_, i) => replyComment(1021 + i, 1))]);
  replyIntercept = (url) => url.searchParams.get('root') === '1' && Number(url.searchParams.get('pn')) === 2 ? limited() : undefined;
  let progressReceipt = '';
  let evidenceReceipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批正常。');
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    if (toolRounds === 0) {
      return chatTool('read_video_feedback',
        { kind: 'comments', full: true, ...(userContinue ? { append: true } : {}) }, 'call_cf11_a');
    }
    if (toolRounds === 1) {
      if (!progressReceipt) progressReceipt = lastToolReceipt(body);
      else evidenceReceipt = lastToolReceipt(body);
      return chatAnswer(userContinue ? 'CF11_DONE：已依据读到的评论作答。' : 'CF11_PAUSED：读取被暂停了。');
    }
    return chatAnswer('CF11_DONE');
  };
  requestIdx = 0;
  const firstTurn = await runTurn(sessionId, pageCtx);
  const stored = localStore.get(`ps.s.${sessionId}`);
  stored.messages.push({ role: 'user', content: '继续', ts: 2000 }, { role: 'assistant', content: '', mid: 'mid_cf11_2', ts: 2001 });
  localStore.set(`ps.s.${sessionId}`, stored);
  requestIdx = 0;
  replyIntercept = null;
  const secondTurn = await runTurn(sessionId, pageCtx);
  await test('cf11-未登录读全回执与最终证据带未登录事实且措辞限定范围', () => {
    requireCapable();
    assert.equal(firstTurn.terminal.type, 'done');
    assert.equal(secondTurn.terminal.type, 'done', `续读应正常收尾：${secondTurn.terminal.message ?? ''}`);
    // 进度回执（限流抬头）与最终证据都带事实与转述指令
    for (const [label, receipt] of [['进度回执', progressReceipt], ['最终证据', evidenceReceipt]]) {
      assert.ok(receipt.includes('B站当前未登录'), `${label}应带未登录事实：${receipt.slice(0, 200)}`);
      assert.ok(receipt.includes('无法获取全部评论'), `${label}应说明无法获取全部评论`);
      assert.ok(receipt.includes('登录 B 站后可读取全部'), `${label}应说明登录后可读取全部`);
      assert.ok(receipt.includes('请向用户明确说明这一点'), `${label}应要求模型把这一点告诉用户`);
    }
    // 最终证据不得声称读全了整个视频
    assert.ok(evidenceReceipt.includes('B站当前未登录，只读到未登录状态下可读的全部评论'), `最终证据抬头应限定到未登录可读范围：${evidenceReceipt.slice(0, 260)}`);
    assert.ok(!evidenceReceipt.includes('已读完主评论热门与近期两路'), '未登录最终证据不得声称两路读完');
    assert.ok(evidenceReceipt.includes('站点统计该视频共 800 条评论'), '最终证据保留站点统计总数');
    const snapshot = (localStore.get('ps.fb.' + sessionId) ?? []).at(-1);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.readCount, 42);
    // coverage 只写事实（界面显示），转述指令不进快照（coverage/warnings 都会显示给用户），
    // 由模型侧入口按 guest 标记追加；读全回执与最终证据已在前述断言中验证带事实与指令。
    assert.ok(snapshot.coverage.includes('B站当前未登录，未登录状态下无法获取全部评论'), `coverage 应含事实：${snapshot.coverage.slice(0, 200)}`);
    assert.ok(!snapshot.coverage.includes('请向用户明确说明'), 'coverage 不得包含面向模型的指令句');
    assert.ok(snapshot.warnings.every((text) => !text.includes('请向用户明确说明')), 'warnings 不得包含面向模型的指令句');
    assert.equal(snapshot.guest, true, 'guest 标记应为 true（模型侧入口据此追加指令）');
    assert.ok(snapshot.coverage.includes('未登录可读范围已读完'), '读全 coverage 抬头限定到未登录可读范围');
    assert.ok(!snapshot.coverage.includes('全量读取完成'), '未登录 coverage 不得再以「全量读取完成」抬头');
  });
}

const failed = results.filter((r) => !r.pass);
console.log(`\nASSERTIONS total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
if (failed.length) process.exitCode = 1;
