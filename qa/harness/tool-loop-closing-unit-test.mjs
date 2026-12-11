// 白盒单测：工具循环达上限后的「收尾轮」——模型连续调用取资料类工具直到循环上限时，
// 不再把原始工具回执当最终回复（2026-12-09 事故：用户说「你去取回所有的评论」，收到的是
// 50 条评论原文而非回答，且这份回执落盘成助手消息后被当作历史文字反复重发），而是照常回喂
// 最后一轮工具结果后进入一次收尾轮：请求不带任何工具、不启用联网搜索，仅本次追加一条收尾
// 指示，让模型依据已获得的资料直接作答；收尾失败（请求失败/空返重试后仍空/预算放不下）时
// 回落为回执即最终回复，不向用户报错。
// 写法同 quote-guard-unit-test.mjs：esbuild 内存打包真实 TS 模块、隔离的内存 Chrome 环境、
// 桩 fetch（确定性模型协议流）、经真实的 chat Port 发 chat.start；不联网、不开浏览器、
// 不调真实模型。
// 用法：node qa/harness/tool-loop-closing-unit-test.mjs
//   PS_SRC_ROOT=<源码根目录>  指定要打包的源码根目录（默认本 worktree 根目录），
//                             用于对改动前基线的反向验证——基线上没有收尾轮：a/b（及收尾
//                             专属的 d/e/g/h/i/j）会失败，失败点正是「直接把回执当最终回复」；
//                             「行为应不变」的用例（c/f）在基线上应通过。
// 工具选择：read_chat_reference（读会话内页面快照）——纯本地执行、无网络依赖、稳定返回
// continue:true 的回喂类结果，是本环境里最可靠的循环驱动工具（quote-guard 套件 m 已验证）。
// 覆盖：
//   a 达上限后恰好一次「不带任何工具」的收尾请求，最终回复是收尾轮模型文字（chat-completions）
//   b 收尾请求带收尾指示与最后一轮工具结果；指示与回执都不落进会话历史；此前请求不带指示
//   c 正常路径（上限内作答）行为不变：请求数与基线相同、无收尾指示
//   d 收尾请求抛错（HTTP 500）→ 回落回执即最终回复，不向用户报错
//   e 收尾请求空返（自动重试一次后仍空）→ 回落回执
//   f 终态动作类工具（!cont）→ 仍是回执即回复，无收尾轮
//   g 收尾轮期间用户点停止 → 停止后端口零事件，SW 不多落盘一条助手消息
//   h 收尾轮结束后：历史里没有回执落盘成的助手消息；紧接着追问能正常回答
//   i responses 协议：收尾请求同样不带任何工具（含联网搜索工具）
//   j messages 协议：收尾请求同样不带任何工具
//   k 收尾轮模型不听指示仍返回工具调用（无文字）→ 一律不执行、总请求数停在上限轮 + 1、回落回执
//   l 收尾轮模型同时返回文字和工具调用 → 忽略调用按文字收尾，总请求数停在上限轮 + 1
//   m 收尾指示末尾含「未读完且可续读」的续读指引：回答开头说明已读范围与剩余量、回复「继续」可从断点接着读
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
// esbuild 从 worktree 依赖解析；resolveDir 用 srcRoot——PS_SRC_ROOT 可指向基线导出的源码目录
const { build } = createRequire(path.join(import.meta.dirname, '../../package.json'))('esbuild');

// 入口不直接 named-export TOOL_LOOP_CLOSING_PROMPT（改动前源码没有该导出，named import 会
// 在构建阶段直接失败）：经 namespace + 动态索引取用，缺失时运行时得到 undefined，用例层降级断言
const bundle = await build({
  stdin: {
    contents: `
import * as chatModule from './src/background/chat';
export { registerChatPort } from './src/background/chat';
export const pickChatExport = (name) => chatModule[name];
`,
    resolveDir: srcRoot,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);
const { registerChatPort } = mod;
const CLOSING_PROMPT = typeof mod.pickChatExport('TOOL_LOOP_CLOSING_PROMPT') === 'string'
  ? mod.pickChatExport('TOOL_LOOP_CLOSING_PROMPT')
  : null;

// ---- 隔离内存 Chrome 环境（同 quote-guard-unit-test.mjs）----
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
const DEFAULT_CTX = { isBili: false, title: '资讯页', url: 'https://example.invalid/tech' };
let turnHandler = null;
let turnReqIdx = 0;
let outgoing = [];
globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === '127.0.0.1' && url.port === String(PORT)) {
    const body = JSON.parse(options.body);
    outgoing.push(body);
    if (!turnHandler) throw new Error('mock 没有应答计划');
    const result = turnHandler(body, turnReqIdx++, url.pathname);
    if (result === 'PEND') {
      // 收尾轮在途请求：挂起直到 chat.stop 中止（模拟用户点停止时真实 fetch 的 AbortError）
      return new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    }
    return Array.isArray(result) ? chatSse(result) : result;
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

function setupSession(sessionId, messages, protocol = 'chat-completions') {
  localStore.clear();
  syncStore.clear();
  localStore.set('ps.modelProfiles.local', [{
    id: 'tl-p', name: 'TL', provider: '自定义', protocol,
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'tl-model', limits: LIMITS,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'tl-p' });
  localStore.set('ps.sessions', [sessionId]);
  localStore.set(`ps.s.${sessionId}`, { id: sessionId, title: 'TL 会话', messages: structuredClone(messages), createdAt: 1, updatedAt: 1 });
  outgoing = [];
  turnReqIdx = 0;
}

/** 经真实 chat Port 发 chat.start（消息已布好，含 assistant 占位），收集本 turn 全部事件直至终态 */
async function runTurn(sessionId, pageCtx = DEFAULT_CTX) {
  const startIdx = outgoing.length;
  const runEvents = [];
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
  onConnect.call(port);
  const terminal = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { port.onMessage.call({ type: 'chat.stop' }); reject(new Error('chat port timeout')); }, 20_000);
    port.postMessage = (ev) => {
      runEvents.push(ev);
      if (!['done', 'error'].includes(ev.type)) return;
      clearTimeout(timer);
      resolve(ev);
    };
    port.onMessage.call({
      type: 'chat.start', sessionId, mid: `mid_${sessionId}`,
      session: localStore.get(`ps.s.${sessionId}`),
      pageCtx,
    });
  });
  return { terminal, requests: outgoing.slice(startIdx), events: runEvents };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** (g) 专用：不等待终态——等收尾请求在途后发 chat.stop，返回事件与停止时刻的水位 */
async function runStopDuringClosing(sessionId) {
  const runEvents = [];
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
  onConnect.call(port);
  port.postMessage = (ev) => runEvents.push(ev);
  port.onMessage.call({
    type: 'chat.start', sessionId, mid: `mid_${sessionId}`,
    session: localStore.get(`ps.s.${sessionId}`),
    pageCtx: DEFAULT_CTX,
  });
  const deadline = Date.now() + 8000;
  while (outgoing.length < 6 && Date.now() < deadline) await delay(10);
  assert.equal(outgoing.length, 6, `收尾请求应在途（outgoing=${outgoing.length}；基线上没有收尾轮，会在此失败）`);
  const stopIndex = runEvents.length;
  port.onMessage.call({ type: 'chat.stop' });
  await delay(200);
  return { runEvents, stopIndex };
}

// ---- SSE 夹具（三协议；工具轮先发 tool_calls 增量再 finish，收尾轮发纯文字）----
function chatSse(choices) {
  return new Response(choices.map((c) => `data: ${JSON.stringify({ choices: [c] })}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}
function chatAnswer(content) {
  return chatSse([{ delta: { content } }, { delta: {}, finish_reason: 'stop' }]);
}
function chatTool(name, args, id = 'call_0') {
  return chatSse([
    { delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ]);
}
/** 收尾轮「不听指示」夹具：同流既吐文字又吐凭空工具调用（finish_reason 仍为 tool_calls） */
function chatAnswerThenTool(content, name, args, id) {
  return chatSse([
    { delta: { content } },
    { delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ]);
}
function responsesSse(items, text) {
  const events = [];
  for (let i = 0; i < items.length; i++) {
    events.push({ type: 'response.output_item.added', output_index: i, item: items[i] });
    if (items[i].type === 'message') events.push({ type: 'response.output_text.delta', output_index: i, delta: text });
    events.push({ type: 'response.output_item.done', output_index: i, item: items[i] });
  }
  events.push({ type: 'response.completed', response: { output: items, status: 'completed' } });
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}
function responsesAnswer(text) {
  return responsesSse([{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }], text);
}
function responsesTool(name, args, id) {
  return responsesSse([{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) }], '');
}
function messagesSse(events) {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}
function messagesAnswer(text) {
  return messagesSse([
    { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
}
function messagesTool(name, args, id) {
  return messagesSse([
    { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  ]);
}

// ---- 公共夹具 ----
const PAGE_TEXT = '第一段正文。'.repeat(20);
const PAGE_MARK = '第一段正文。'; // 工具回执（页面快照原文）的标记
const CLOSING_MARK = 'CLOSING_FINAL'; // 收尾轮模型文字的标记
const RECEIPT_LABEL = '【页面 1｜';
/** 带页面快照的单轮会话：模型反复调 read_chat_reference 就会进入工具循环 */
const loopSession = (sessionId) => ([
  { role: 'user', content: '这一页正文的第一段说了什么？', ts: 1000, stamp: { title: '资料页', url: 'https://example.invalid/article', text: PAGE_TEXT, mode: 'page', chars: PAGE_TEXT.length, truncated: false } },
  { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 1001 },
]);
/** 标准循环桩：请求 0–4 每轮调 read_chat_reference（恰好打满上限），第 5 次起按 closing 行为应答 */
const loopThen = (closing) => (body, i) => {
  if (i < 5) return chatTool('read_chat_reference', { source: 1 }, `call_r${i}`);
  return closing(body, i);
};

// ---- 断言收集 ----
const results = [];
function record(id, pass, detail) {
  results.push({ id, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id}`);
  if (!pass) console.log(`  -> ${detail}`);
}
async function test(id, passDetail, fn) {
  try {
    await fn();
    record(id, true, passDetail);
  } catch (e) {
    record(id, false, e.message ?? String(e));
  }
}

// ---- (a) 达上限 → 恰好一次无工具收尾请求 → 最终回复是模型文字 ----
{
  const sessionId = 'tl-a';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = loopThen(() => chatAnswer(`${CLOSING_MARK}：根据已读取的页面资料回答。`));
  await test('a-达上限恰好一次无工具收尾请求-最终回复为模型文字',
    '5 次工具轮 + 1 次收尾轮共 6 次请求；收尾请求不带 tools；最终回复含收尾轮文字、不含回执原文',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
      assert.ok(res.terminal.full.includes(CLOSING_MARK),
        `最终回复应是收尾轮模型文字，实际把回执当最终回复了：${String(res.terminal.full).slice(0, 120)}`);
      assert.ok(!res.terminal.full.includes(PAGE_MARK) && !res.terminal.full.includes(RECEIPT_LABEL),
        '最终回复不应再包含原始工具回执');
      assert.equal(res.requests.length, 6, `应恰好 6 次请求（5 工具轮 + 1 收尾轮），实际 ${res.requests.length}`);
      for (let i = 0; i < 5; i++) {
        assert.ok(Array.isArray(res.requests[i].tools) && res.requests[i].tools.length > 0, `第 ${i + 1} 次请求应带工具`);
      }
      assert.equal(res.requests[5].tools, undefined, '收尾请求不应携带任何工具定义');
      assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应发出任何错误');
    });
}

// ---- (b) 收尾请求带收尾指示与最后一轮工具结果；指示与回执不落盘 ----
{
  const sessionId = 'tl-b';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = loopThen(() => chatAnswer(`${CLOSING_MARK}：已读完页面。`));
  await test('b-收尾请求带收尾指示与最后一轮工具结果-指示与回执不落盘',
    '收尾请求最后一条是 user 角色的收尾指示（与实现导出逐字一致），其前是配对的最后一轮工具结果；前 5 次请求无指示；存储里无指示、无回执落盘成助手消息',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}`);
      assert.equal(res.requests.length, 6, `应恰好 6 次请求，实际 ${res.requests.length}（基线无收尾轮，会在此失败）`);
      const closingBody = res.requests[5];
      assert.equal(closingBody.tools, undefined, '收尾请求不应携带任何工具定义');
      const msgs = closingBody.messages;
      const last = msgs[msgs.length - 1];
      assert.equal(last.role, 'user', '收尾指示应以 user 角色追加在请求末尾');
      assert.ok(String(last.content).includes('收尾指示') && String(last.content).includes('上限'),
        `收尾指示文案应存在，实际：${String(last.content).slice(0, 80)}`);
      if (CLOSING_PROMPT) assert.equal(last.content, CLOSING_PROMPT, '收尾指示应与 TOOL_LOOP_CLOSING_PROMPT 导出逐字一致');
      const lastTool = msgs[msgs.length - 2];
      assert.equal(lastTool.role, 'tool', '收尾指示前应是最后一轮工具结果');
      assert.equal(lastTool.tool_call_id, 'call_r4', '最后一轮工具结果应与该轮调用配对');
      assert.ok(String(lastTool.content).includes(PAGE_MARK), '最后一轮工具回执原文应在收尾请求里');
      const assistantCalls = msgs.filter((m) => m.role === 'assistant' && m.tool_calls?.length);
      assert.ok(assistantCalls.some((m) => m.tool_calls.some((c) => c.id === 'call_r4')),
        '收尾请求应保留与最后一轮结果配对的 assistant tool_calls 消息');
      for (const [i, body] of res.requests.slice(0, 5).entries()) {
        assert.ok(!JSON.stringify(body).includes('收尾指示'), `第 ${i + 1} 次请求不应带收尾指示`);
      }
      const stored = localStore.get(`ps.s.${sessionId}`);
      for (const m of stored.messages) {
        assert.ok(!String(m.content ?? '').includes('收尾指示'), '收尾指示不应落进会话历史');
        if (m.role === 'assistant') {
          assert.ok(!String(m.content).includes(PAGE_MARK) && !String(m.content).includes(RECEIPT_LABEL),
            '原始回执不应落盘成助手消息');
        }
      }
    });
}

// ---- (c) 正常路径（上限内作答）行为不变 ----
{
  const sessionId = 'tl-c';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = (body, i) => {
    if (i === 0) return chatTool('read_chat_reference', { source: 1 }, 'call_c0');
    return chatAnswer('NORMAL_ANSWER');
  };
  await test('c-正常路径上限内作答行为不变',
    '恰好 2 次请求（与基线相同），第 1 次带工具、无收尾指示；最终回复为模型文字',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
      assert.ok(res.terminal.full.includes('NORMAL_ANSWER'), '回答文字应完整');
      assert.equal(res.requests.length, 2, `未达上限时应恰好 2 次请求（与基线相同），实际 ${res.requests.length}`);
      assert.ok(Array.isArray(res.requests[0].tools) && res.requests[0].tools.length > 0, '第 1 次请求应带工具');
      for (const [i, body] of res.requests.entries()) {
        assert.ok(!JSON.stringify(body).includes('收尾指示'), `第 ${i + 1} 次请求不应带收尾指示`);
      }
      assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应发出任何错误');
    });
}

// ---- (d) 收尾请求抛错 → 回落回执 ----
{
  const sessionId = 'tl-d';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = loopThen(() => new Response('boom', { status: 500 }));
  await test('d-收尾请求抛错回落回执',
    '收尾请求 HTTP 500 → 以 done 收尾且回复是最后一轮工具回执（含页面原文），不向用户报错、无 error 事件',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `回落回执应以 done 收尾（不向用户报错），实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
      assert.ok(res.terminal.full.includes(PAGE_MARK) && res.terminal.full.includes(RECEIPT_LABEL),
        `回落内容应是工具回执，实际：${String(res.terminal.full).slice(0, 120)}`);
      assert.ok(!res.terminal.full.includes(CLOSING_MARK), '回落内容不应包含收尾轮模型文字');
      assert.equal(res.requests.length, 6, `5 工具轮 + 1 次失败的收尾请求，实际 ${res.requests.length}`);
      assert.equal(res.requests[5].tools, undefined, '失败的收尾请求同样不应带工具');
      assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '收尾失败不应向用户发 error');
    });
}

// ---- (e) 收尾请求空返（重试一次后仍空）→ 回落回执 ----
{
  const sessionId = 'tl-e';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = loopThen(() => chatAnswer(''));
  await test('e-收尾请求空返重试一次后回落回执',
    '收尾轮空返自动重试一次（共 7 次请求），仍空 → 以 done 回落为工具回执，不报错',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `空返兜底应以 done 收尾（不向用户报错），实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
      assert.ok(res.terminal.full.includes(PAGE_MARK) && res.terminal.full.includes(RECEIPT_LABEL),
        `回落内容应是工具回执，实际：${String(res.terminal.full).slice(0, 120)}`);
      assert.equal(res.requests.length, 7, `5 工具轮 + 收尾 + 空返重试共 7 次，实际 ${res.requests.length}`);
      assert.equal(res.requests[5].tools, undefined, '收尾请求不应带工具');
      assert.equal(res.requests[6].tools, undefined, '空返重试的收尾请求同样不应带工具');
      assert.ok(JSON.stringify(res.requests[6]).includes('收尾指示'), '重试的收尾请求仍应带收尾指示');
      assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '空返兜底不应向用户发 error');
    });
}

// ---- (f) 终态动作类工具（!cont）→ 仍是回执即回复 ----
{
  const sessionId = 'tl-f';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = () => chatTool('convert_video_to_note', {}, 'call_f0');
  await test('f-终态动作类工具仍是回执即回复',
    '非 B 站页调 convert_video_to_note → 回执即最终回复、恰好 1 次请求、无收尾轮',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}`);
      assert.ok(res.terminal.full.includes('当前页面不是 B 站视频页'), `回复应是工具回执，实际：${String(res.terminal.full).slice(0, 120)}`);
      assert.equal(res.terminal.note ?? null, null, '不应产生笔记卡片');
      assert.equal(res.requests.length, 1, `终态工具应恰好 1 次请求，实际 ${res.requests.length}`);
      assert.ok(!JSON.stringify(res.requests[0]).includes('收尾指示'), '终态工具路径不应带收尾指示');
    });
}

// ---- (g) 收尾轮期间用户点停止 → 既有停止语义，停止后端口零事件、不多落盘 ----
{
  const sessionId = 'tl-g';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = loopThen(() => 'PEND');
  await test('g-收尾轮期间点停止按既有停止语义收尾',
    '收尾请求在途时 chat.stop → 停止后不再向端口发送任何事件（done/error/stopped/delta 等），SW 不落盘',
    async () => {
      const { runEvents, stopIndex } = await runStopDuringClosing(sessionId);
      const after = runEvents.slice(stopIndex);
      assert.equal(after.length, 0, `停止后不应再向端口发送任何事件，实际：${JSON.stringify(after)}`);
      const terminal = runEvents.filter((e) => ['done', 'error'].includes(e.type));
      assert.equal(terminal.length, 0, `SW 不应发终态事件，实际：${JSON.stringify(terminal)}`);
      const stored = localStore.get(`ps.s.${sessionId}`);
      for (const m of stored.messages) {
        assert.ok(!String(m.content ?? '').includes(PAGE_MARK), '停止后 SW 不应落盘工具回执');
        assert.ok(!String(m.content ?? '').includes(CLOSING_MARK), '停止后 SW 不应落盘收尾轮回答');
      }
      const placeholder = stored.messages.find((m) => m.mid === `mid_${sessionId}`);
      assert.ok(placeholder && placeholder.content === '', '占位助手消息应保持原样（停止时由页面侧自行落盘）');
    });
}

// ---- (h) 收尾轮结束后：无回执历史；紧接着追问能正常回答 ----
{
  const sessionId = 'tl-h';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = loopThen(() => chatAnswer(`${CLOSING_MARK}：根据资料回答完毕。`));
  const first = await runTurn(sessionId);
  await test('h-收尾轮后紧接着追问正常回答且无回执历史',
    '模拟页面落盘收尾回答后追加追问：恰好 1 次请求即答；追问请求里上一轮收尾回答是助手历史、无 tool 消息、无收尾指示；助手历史无回执',
    async () => {
      assert.equal(first.terminal.type, 'done', `第一轮应正常收尾，实际 ${first.terminal.type}`);
      assert.ok(first.terminal.full.includes(CLOSING_MARK), `第一轮最终回复应是收尾轮文字（基线上这里会失败——回执当最终回复）：${String(first.terminal.full).slice(0, 120)}`);
      // 模拟页面侧落盘：占位助手消息 ← 最终回复全文（与页面 done 处理同口径）
      const stored = localStore.get(`ps.s.${sessionId}`);
      stored.messages = stored.messages.map((m) => (m.mid === `mid_${sessionId}` ? { ...m, content: first.terminal.full } : m));
      stored.messages.push(
        { role: 'user', content: '那第二段呢？', ts: 9000 },
        { role: 'assistant', content: '', mid: `mid_${sessionId}_f`, ts: 9001 },
      );
      localStore.set(`ps.s.${sessionId}`, stored);
      // 紧接着追问
      turnHandler = () => chatAnswer('FOLLOWUP_OK');
      const second = await runTurn(sessionId);
      assert.equal(second.terminal.type, 'done', `追问应正常收尾，实际 ${second.terminal.type}：${second.terminal.message ?? ''}`);
      assert.ok(second.terminal.full.includes('FOLLOWUP_OK'), '追问应得到正常回答');
      assert.equal(second.requests.length, 1, `追问应恰好 1 次请求，实际 ${second.requests.length}`);
      const followMsgs = second.requests[0].messages;
      const assistantMsgs = followMsgs.filter((m) => m.role === 'assistant');
      assert.ok(assistantMsgs.some((m) => String(m.content).includes(CLOSING_MARK)), '上一轮收尾回答应作为助手历史进入追问请求');
      assert.ok(assistantMsgs.every((m) => !String(m.content).includes(PAGE_MARK) && !String(m.content).includes(RECEIPT_LABEL)),
        '助手历史不应包含回执原文（回执不得作为历史文字重发）');
      assert.equal(followMsgs.filter((m) => m.role === 'tool').length, 0, '追问请求不应再携带任何工具结果消息');
      assert.ok(!JSON.stringify(second.requests[0]).includes('收尾指示'), '追问请求不应带收尾指示');
      const storedAfter = localStore.get(`ps.s.${sessionId}`);
      const assistantStored = storedAfter.messages.filter((m) => m.role === 'assistant');
      assert.ok(assistantStored.every((m) => !String(m.content).includes(PAGE_MARK)), '会话历史里不应有回执落盘成的助手消息');
    });
}

// ---- (i) responses 协议：收尾请求同样不带任何工具 ----
{
  const sessionId = 'tl-i';
  setupSession(sessionId, loopSession(sessionId), 'responses');
  turnHandler = (body, i) => {
    if (i < 5) return responsesTool('read_chat_reference', { source: 1 }, `call_i${i}`);
    return responsesAnswer(`${CLOSING_MARK}：responses 收尾。`);
  };
  await test('i-responses协议收尾请求不带任何工具',
    '6 次请求；收尾请求无 tools 字段（含 web_search 工具）、带收尾指示；最终回复为模型文字',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
      assert.ok(res.terminal.full.includes(CLOSING_MARK), `最终回复应是收尾轮文字：${String(res.terminal.full).slice(0, 120)}`);
      assert.equal(res.requests.length, 6, `应恰好 6 次请求，实际 ${res.requests.length}`);
      assert.equal(res.requests[5].tools, undefined, '收尾请求不应携带任何工具（含联网搜索工具）');
      assert.ok(JSON.stringify(res.requests[5]).includes('收尾指示'), '收尾请求应带收尾指示');
      for (let i = 0; i < 5; i++) {
        assert.ok(Array.isArray(res.requests[i].tools) && res.requests[i].tools.length > 0, `第 ${i + 1} 次请求应带工具`);
      }
      assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应发出任何错误');
    });
}

// ---- (j) messages 协议：收尾请求同样不带任何工具 ----
{
  const sessionId = 'tl-j';
  setupSession(sessionId, loopSession(sessionId), 'messages');
  turnHandler = (body, i) => {
    if (i < 5) return messagesTool('read_chat_reference', { source: 1 }, `call_j${i}`);
    return messagesAnswer(`${CLOSING_MARK}：messages 收尾。`);
  };
  await test('j-messages协议收尾请求不带任何工具',
    '6 次请求；收尾请求无 tools 字段、带收尾指示；最终回复为模型文字',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
      assert.ok(res.terminal.full.includes(CLOSING_MARK), `最终回复应是收尾轮文字：${String(res.terminal.full).slice(0, 120)}`);
      assert.equal(res.requests.length, 6, `应恰好 6 次请求，实际 ${res.requests.length}`);
      assert.equal(res.requests[5].tools, undefined, '收尾请求不应携带任何工具');
      assert.ok(JSON.stringify(res.requests[5]).includes('收尾指示'), '收尾请求应带收尾指示');
      for (let i = 0; i < 5; i++) {
        assert.ok(Array.isArray(res.requests[i].tools) && res.requests[i].tools.length > 0, `第 ${i + 1} 次请求应带工具`);
      }
      assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应发出任何错误');
    });
}

// ---- (k) 收尾轮模型仍返回工具调用（无文字）→ 不执行、请求数停在上限轮+1、回落回执 ----
{
  const sessionId = 'tl-k';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = (body, i) => {
    if (i < 5) return chatTool('read_chat_reference', { source: 1 }, `call_k${i}`);
    // 桩模型不听收尾指示：收尾请求里继续要工具（基线无收尾轮，本桩第 6 次不会被请求）
    return chatTool('read_video_feedback', { kind: 'comments' }, `call_k5`);
  };
  await test('k-收尾轮仍要工具则不执行且请求数停在上限轮加一',
    '收尾轮响应只吐凭空工具调用（无文字）→ 一律不执行、不重试、绝不再进下一轮：总请求数 = 5 + 1，回落回执收尾',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `应回落回执以 done 收尾（不向用户报错），实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
      assert.ok(res.terminal.full.includes(PAGE_MARK) && res.terminal.full.includes(RECEIPT_LABEL),
        `回落内容应是工具回执，实际：${String(res.terminal.full).slice(0, 120)}`);
      assert.equal(res.requests.length, 6, `总请求数应停在上限轮 + 1（5 工具轮 + 1 收尾轮），实际 ${res.requests.length}（凭空调用被执行并回喂会在此显著超标）`);
      assert.equal(res.requests[5].tools, undefined, '收尾请求本身不应带工具');
      assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应向用户报错');
      const stored = localStore.get(`ps.s.${sessionId}`);
      const assistantStored = stored.messages.filter((m) => m.role === 'assistant');
      assert.ok(assistantStored.every((m) => !String(m.content).includes(PAGE_MARK)), '凭空工具调用不应被执行并产生落盘痕迹');
    });
}

// ---- (l) 收尾轮模型同时返回文字和工具调用 → 按文字收尾、不执行工具、请求数停在上限轮+1 ----
{
  const sessionId = 'tl-l';
  setupSession(sessionId, loopSession(sessionId));
  turnHandler = (body, i) => {
    if (i < 5) return chatTool('read_chat_reference', { source: 1 }, `call_l${i}`);
    return chatAnswerThenTool(`${CLOSING_MARK}：先给出结论。`, 'read_video_feedback', { kind: 'comments' }, 'call_l5');
  };
  await test('l-收尾轮文字与凭空工具调用并存按文字收尾',
    '收尾轮响应同流带文字与凭空工具调用 → 忽略调用、按文字路径正常收尾，总请求数停在上限轮 + 1',
    async () => {
      const res = await runTurn(sessionId);
      assert.equal(res.terminal.type, 'done', `应按文字收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
      assert.ok(res.terminal.full.includes(CLOSING_MARK), `最终回复应是收尾轮模型文字，实际把回执当最终回复了：${String(res.terminal.full).slice(0, 120)}`);
      assert.ok(!res.terminal.full.includes(PAGE_MARK) && !res.terminal.full.includes(RECEIPT_LABEL), '不应回落为回执');
      assert.equal(res.requests.length, 6, `总请求数应停在上限轮 + 1，实际 ${res.requests.length}`);
      assert.equal(res.requests[5].tools, undefined, '收尾请求本身不应带工具');
      assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应发出任何错误');
    });
}

// ---- (m) 收尾指示写明「未读完且可续读」时须告知用户已读范围与剩余量、回复「继续」可续读 ----
{
  const sessionId = 'tl-m';
  // 基线没有 TOOL_LOOP_CLOSING_PROMPT 导出（CLOSING_PROMPT 为 null）：本用例跳过，不影响基线口径
  if (CLOSING_PROMPT) {
    await test('m-收尾指示含「回复继续可从断点续读」的说明',
      'TOOL_LOOP_CLOSING_PROMPT 末尾包含：未读完且可续读的内容、回答开头说明已读范围与剩余量、回复「继续」从断点接着读',
      async () => {
        assert.ok(CLOSING_PROMPT.includes('未读完'), `收尾指示应提到「未读完」，实际：${CLOSING_PROMPT}`);
        assert.ok(CLOSING_PROMPT.includes('可续读'), '收尾指示应提到「可续读」');
        assert.ok(CLOSING_PROMPT.includes('开头'), '收尾指示应要求在回答开头说明');
        assert.ok(CLOSING_PROMPT.includes('剩余量'), '收尾指示应说明告知剩余量');
        assert.ok(CLOSING_PROMPT.includes('「继续」'), `收尾指示应写明回复「继续」，实际：${CLOSING_PROMPT}`);
        assert.ok(CLOSING_PROMPT.includes('断点'), '收尾指示应说明从断点接着读');
      });
  }
}

const failed = results.filter((r) => !r.pass);
console.log(`\nASSERTIONS total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
if (failed.length) process.exitCode = 1;
