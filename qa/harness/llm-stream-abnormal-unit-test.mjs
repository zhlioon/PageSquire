// 独立白盒验收：chat-completions 流式 finish_reason 异常取值（sensitive/network_error/
// content_filter/未知值）不再被当作自然完成——解析层记 'abnormal'+原始取值，对话收尾标
// incomplete='interrupted' 并保留半截内容（不报错、不自动重试）；stop/length/无 finish_reason
// 与 tool_calls 结束行为与修复前完全一致。补充（2026-12 二轮）：归类大小写不敏感＋认同义
// 写法（classifyFinishReason，流式/非流式兜底同口径）；messages 协议 refusal/pause_turn
// 异常结束。数据与网络均为夹具，不触真实模型。
// 用法：node qa/harness/llm-stream-abnormal-unit-test.mjs（退出码 0 为通过，任意工作目录可运行）
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');
const bundle = await build({
  stdin: {
    contents: `export { registerChatPort, emptyReplyError } from './src/background/chat';
export { streamChat, classifyFinishReason } from './src/lib/llm';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const { registerChatPort, streamChat, classifyFinishReason } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const saved = new Map();
const listener = () => ({ addListener(fn) { this.call = fn; } });
const connection = listener();
globalThis.chrome = {
  storage: { local: {
    async get(keys) {
      const list = keys == null ? [...saved.keys()] : typeof keys === 'string' ? [keys] : keys;
      return Object.fromEntries(list.filter(key => saved.has(key)).map(key => [key, structuredClone(saved.get(key))]));
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) saved.set(key, structuredClone(value));
    },
    async remove(keys) {
      for (const key of typeof keys === 'string' ? [keys] : keys) saved.delete(key);
    },
  } },
  runtime: { onConnect: connection, getPlatformInfo() {} },
  permissions: { async contains() { return true; } },
};
registerChatPort();

const MODEL = 'qa-abnormal-model';
const OUTPUT_CAP = 4096;
const LIMITS = { contextWindow: 128000, maxInputTokens: 96000, maxOutputTokens: OUTPUT_CAP };
const MID = 'qa-mid-1';
const PARTIAL = '回答写到一半的正文';

function setProfile(protocol = 'chat-completions') {
  saved.set('ps.modelProfiles.local', [{
    id: 'qa-model', name: '隔离 QA 模型', provider: '自定义', protocol,
    baseUrl: 'http://127.0.0.1:47832/v1', apiKey: 'fake-qa-key', model: MODEL, limits: LIMITS,
  }]);
  saved.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'qa-model' });
}

function resetSession() {
  saved.set('ps.sessions', ['qa']);
  saved.set('ps.s.qa', {
    id: 'qa', title: '流异常验收会话', createdAt: 1, updatedAt: 1,
    messages: [
      { role: 'user', content: '总结这个页面', ts: 1 },
      { role: 'assistant', content: '', mid: MID, ts: 2 },
    ],
  });
}

/** chat-completions SSE 流：choices 帧序列 + [DONE] */
function eventStream(choices) {
  const payload = choices.map(choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`).join('');
  return new Response(`${payload}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

/** 通用 SSE 事件流（messages 协议等） */
function sseStream(events) {
  const payload = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(`${payload}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

/** messages 协议正常收尾流（正文 + 指定 stop_reason + message_stop） */
function messagesStream(stopReason) {
  return sseStream([
    { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: PARTIAL } },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
}

/** 非流式响应（body:null，走 streamChat 的无流兜底分支）：只需 ok/body/json 三字段 */
function nonStreamResponse(payload) {
  return { ok: true, status: 200, body: null, json: async () => payload };
}

let onModelRequest;
let outgoing = [];
globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === '127.0.0.1') {
    const body = JSON.parse(options.body);
    outgoing.push(body);
    return onModelRequest(body);
  }
  throw new Error(`unexpected request: ${url.origin}${url.pathname}`);
};

let fails = 0;
async function test(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { fails++; console.error(`FAIL ${name}: ${error.message}`); }
}

// ---- 请求层：直接调用 streamChat，断言解析结果（验收 1）----
// choicesOrRespond：choices 数组（包成 chat-completions SSE）或 responder 函数（可返回
// messages SSE / 非流式假响应）；protocol 决定请求协议与档案配置
async function streamOnce(choicesOrRespond, protocol = 'chat-completions') {
  setProfile(protocol);
  resetSession();
  outgoing = [];
  onModelRequest = Array.isArray(choicesOrRespond) ? () => eventStream(choicesOrRespond) : choicesOrRespond;
  const done = new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error('streamChat 未在时限内完成')), 10000);
    guard.unref?.();
    void streamChat(
      { llmBaseUrl: 'http://127.0.0.1:47832/v1', llmModel: MODEL, llmApiKey: 'fake-qa-key', llmProtocol: protocol },
      [{ role: 'user', content: '总结这个页面' }],
      {
        onDelta: () => {},
        onDone: (full, meta) => { clearTimeout(guard); resolve({ full, meta }); },
        onError: (m) => { clearTimeout(guard); reject(new Error(`onError: ${m}`)); },
        onAbort: () => { clearTimeout(guard); reject(new Error('onAbort')); },
      },
      AbortSignal.timeout(8000),
    );
  });
  return done;
}

await test('请求层：sensitive → abnormal + 原始取值', async () => {
  const { full, meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'sensitive' },
  ]);
  assert.equal(full, PARTIAL);
  assert.equal(meta.finishReason, 'abnormal');
  assert.equal(meta.finishDetail, 'sensitive');
});

await test('请求层：network_error → abnormal + 原始取值', async () => {
  const { meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'network_error' },
  ]);
  assert.equal(meta.finishReason, 'abnormal');
  assert.equal(meta.finishDetail, 'network_error');
});

await test('请求层：content_filter → abnormal + 原始取值', async () => {
  const { meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'content_filter' },
  ]);
  assert.equal(meta.finishReason, 'abnormal');
  assert.equal(meta.finishDetail, 'content_filter');
});

await test('请求层：未知取值 → abnormal + 原样保存', async () => {
  const { meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'insufficient_system_resource' },
  ]);
  assert.equal(meta.finishReason, 'abnormal');
  assert.equal(meta.finishDetail, 'insufficient_system_resource');
});

await test('请求层：先 stop 后 sensitive → abnormal 优先，不被 stop 覆盖', async () => {
  const { meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'stop' },
    { delta: {}, finish_reason: 'sensitive' },
  ]);
  assert.equal(meta.finishReason, 'abnormal');
  assert.equal(meta.finishDetail, 'sensitive');
});

await test("请求层：stop → 与修复前一致（'stop'、无 finishDetail）", async () => {
  const { full, meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'stop' },
  ]);
  assert.equal(full, PARTIAL);
  assert.equal(meta.finishReason, 'stop');
  assert.equal(meta.finishDetail, undefined);
});

await test("请求层：length → 与修复前一致（'length'、无 finishDetail）", async () => {
  const { meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'length' },
  ]);
  assert.equal(meta.finishReason, 'length');
  assert.equal(meta.finishDetail, undefined);
});

await test('请求层：不带 finish_reason → 与修复前一致（null 按完成对待）', async () => {
  const { full, meta } = await streamOnce([{ delta: { content: PARTIAL } }]);
  assert.equal(full, PARTIAL);
  assert.equal(meta.finishReason, null);
  assert.equal(meta.finishDetail, undefined);
});

await test('请求层：tool_calls 结束 → 维持现状（finishReason null + onToolCalls）', async () => {
  setProfile();
  resetSession();
  outgoing = [];
  onModelRequest = () => eventStream([
    { delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'lookup', arguments: '{"q":"x"}' } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ]);
  let calls = null;
  const done = new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error('streamChat 未在时限内完成')), 10000);
    guard.unref?.();
    void streamChat(
      { llmBaseUrl: 'http://127.0.0.1:47832/v1', llmModel: MODEL, llmApiKey: 'fake-qa-key', llmProtocol: 'chat-completions' },
      [{ role: 'user', content: '查一下' }],
      {
        onDelta: () => {},
        onToolCalls: (c) => { calls = c; },
        onDone: (full, meta) => { clearTimeout(guard); resolve({ full, meta }); },
        onError: (m) => { clearTimeout(guard); reject(new Error(`onError: ${m}`)); },
        onAbort: () => { clearTimeout(guard); reject(new Error('onAbort')); },
      },
      AbortSignal.timeout(8000),
    );
  });
  const { meta } = await done;
  assert.ok(calls?.length === 1, '完整工具调用应经 onToolCalls 上抛');
  assert.equal(meta.finishReason, null, 'tool_calls 不改变完成判定（现状）');
  assert.equal(meta.finishDetail, undefined);
});

await test('请求层：先 stop 后 length → 维持既有优先级（length 胜出）', async () => {
  const { meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'stop' },
    { delta: {}, finish_reason: 'length' },
  ]);
  assert.equal(meta.finishReason, 'length');
  assert.equal(meta.finishDetail, undefined);
});

// ---- 对话收尾层：走 chat 端口（验收 2）----
function reset() {
  setProfile();
  resetSession();
  outgoing = [];
}

const PAGE_CTX = { isBili: false, title: '普通网页', url: 'https://example.invalid/' };
const startPayload = () => ({ sessionId: 'qa', mid: MID, session: saved.get('ps.s.qa'), pageCtx: PAGE_CTX });

async function startChat() {
  const capturedFrom = outgoing.length;
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: listener(), onDisconnect: listener() };
  connection.call(port);
  const terminal = new Promise((resolve) => {
    port.postMessage = (event) => {
      if (['done', 'error', 'stopped'].includes(event.type)) resolve(event);
    };
  });
  port.onMessage.call({ type: 'chat.start', ...startPayload() });
  let timeoutReject;
  const timeoutPromise = new Promise((_, reject) => { timeoutReject = reject; });
  const guard = setTimeout(() => timeoutReject(new Error('chat Port 未在时限内收尾')), 15000);
  guard.unref?.();
  const result = await Promise.race([terminal, timeoutPromise]);
  return { terminal: result, requests: outgoing.slice(capturedFrom) };
}

async function startDetached() {
  const capturedFrom = outgoing.length;
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: listener(), onDisconnect: listener() };
  connection.call(port);
  port.postMessage = () => {};
  port.onMessage.call({ type: 'chat.start', ...startPayload() });
  port.onDisconnect.call();
  return {
    requestsFrom: () => outgoing.slice(capturedFrom),
    finish: () => port.onDisconnect.call(),
  };
}

async function waitStoredMessage(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = ((saved.get('ps.s.qa')?.messages) ?? []).find((m) => m.mid === MID && m.role === 'assistant' && (m.content || m.error));
    if (found) return found;
    if (Date.now() > deadline) throw new Error('会话落盘超时');
    await new Promise((r) => setTimeout(r, 25));
  }
}

await test('收尾：sensitive 半截回答 → done 带 incomplete=interrupted + 原因，正文保留、无 error、不重试', async () => {
  reset();
  onModelRequest = () => eventStream([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'sensitive' },
  ]);
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 1, '异常结束不应自动重试');
  assert.equal(terminal.type, 'done');
  assert.equal(terminal.full, PARTIAL, '半截内容应保留');
  assert.equal(terminal.incomplete, 'interrupted');
  assert.equal(terminal.incompleteDetail, 'sensitive');
  assert.equal(terminal.error, undefined);
});

await test('收尾：detached 落盘 network_error——content 保留、无 error、incomplete/interrupted+原因', async () => {
  reset();
  onModelRequest = () => eventStream([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'network_error' },
  ]);
  const run = await startDetached();
  const stored = await waitStoredMessage();
  assert.equal(stored.content, PARTIAL, '半截内容应落盘');
  assert.equal(stored.error, undefined, '异常结束不是错误');
  assert.equal(stored.incomplete, 'interrupted');
  assert.equal(stored.incompleteDetail, 'network_error');
  assert.equal(run.requestsFrom().length, 1, '不自动重试');
  run.finish();
});

await test('收尾：length 半截回答保持现状——done 带 incomplete=truncated、无 incompleteDetail', async () => {
  reset();
  onModelRequest = () => eventStream([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'length' },
  ]);
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 1);
  assert.equal(terminal.type, 'done');
  assert.equal(terminal.incomplete, 'truncated');
  assert.equal(terminal.incompleteDetail, undefined);
  assert.equal(terminal.full, PARTIAL);
});

// ---- 二轮补充：归类大小写不敏感＋认同义写法、messages 协议、非流式兜底 ----

await test('纯函数 classifyFinishReason：大小写不敏感、同义写法、工具调用与空值边界', () => {
  // 正常完成
  assert.deepEqual(classifyFinishReason('STOP'), { finishReason: 'stop' });
  assert.deepEqual(classifyFinishReason('End_Turn'), { finishReason: 'stop' });
  assert.deepEqual(classifyFinishReason('stop_sequence'), { finishReason: 'stop' });
  // 输出截断
  assert.deepEqual(classifyFinishReason('MAX_TOKENS'), { finishReason: 'length' });
  assert.deepEqual(classifyFinishReason('max_tokens'), { finishReason: 'length' });
  assert.deepEqual(classifyFinishReason('max_output_tokens'), { finishReason: 'length' });
  // 工具调用：不改变完成判定（与修复前一致）
  assert.deepEqual(classifyFinishReason('tool_calls'), { finishReason: null });
  assert.deepEqual(classifyFinishReason('function_call'), { finishReason: null });
  // 异常结束：detail 保存原始字符串（不转小写）
  assert.deepEqual(classifyFinishReason('SAFETY'), { finishReason: 'abnormal', finishDetail: 'SAFETY' });
  assert.deepEqual(classifyFinishReason('sensitive'), { finishReason: 'abnormal', finishDetail: 'sensitive' });
  // 空串／非字符串／null：维持现状按无 finish_reason 处理
  assert.deepEqual(classifyFinishReason(''), { finishReason: null });
  assert.deepEqual(classifyFinishReason('   '), { finishReason: null });
  assert.deepEqual(classifyFinishReason(null), { finishReason: null });
  assert.deepEqual(classifyFinishReason(undefined), { finishReason: null });
  assert.deepEqual(classifyFinishReason(42), { finishReason: null });
});

await test('请求层（chat-completions）：大写 STOP → stop；MAX_TOKENS／小写 max_tokens → length', async () => {
  const stop = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'STOP' },
  ]);
  assert.equal(stop.meta.finishReason, 'stop');
  assert.equal(stop.meta.finishDetail, undefined);

  const upperCap = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'MAX_TOKENS' },
  ]);
  assert.equal(upperCap.meta.finishReason, 'length');
  assert.equal(upperCap.meta.finishDetail, undefined);

  const lowerCap = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'max_tokens' },
  ]);
  assert.equal(lowerCap.meta.finishReason, 'length');
  assert.equal(lowerCap.meta.finishDetail, undefined);
});

await test('请求层（chat-completions）：SAFETY → abnormal 且 detail 原样为大写 SAFETY', async () => {
  const { meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: 'SAFETY' },
  ]);
  assert.equal(meta.finishReason, 'abnormal');
  assert.equal(meta.finishDetail, 'SAFETY');
});

await test('请求层（chat-completions）：空串 finish_reason → 维持现状（null 按完成对待）', async () => {
  const { full, meta } = await streamOnce([
    { delta: { content: PARTIAL } },
    { delta: {}, finish_reason: '' },
  ]);
  assert.equal(full, PARTIAL);
  assert.equal(meta.finishReason, null);
  assert.equal(meta.finishDetail, undefined);
});

await test('messages 协议：refusal → abnormal + detail', async () => {
  const { full, meta } = await streamOnce(() => messagesStream('refusal'), 'messages');
  assert.equal(full, PARTIAL);
  assert.equal(meta.finishReason, 'abnormal');
  assert.equal(meta.finishDetail, 'refusal');
});

await test('messages 协议：pause_turn → abnormal + detail', async () => {
  const { meta } = await streamOnce(() => messagesStream('pause_turn'), 'messages');
  assert.equal(meta.finishReason, 'abnormal');
  assert.equal(meta.finishDetail, 'pause_turn');
});

await test('messages 协议：end_turn 维持现状仍是 stop；max_tokens 维持现状仍是 length', async () => {
  const endTurn = await streamOnce(() => messagesStream('end_turn'), 'messages');
  assert.equal(endTurn.meta.finishReason, 'stop');
  assert.equal(endTurn.meta.finishDetail, undefined);

  const maxTokens = await streamOnce(() => messagesStream('max_tokens'), 'messages');
  assert.equal(maxTokens.meta.finishReason, 'length');
  assert.equal(maxTokens.meta.finishDetail, undefined);
});

await test('非流式兜底（无流 body）：SAFETY → abnormal + detail，不再落 null 当完成', async () => {
  const { full, meta } = await streamOnce(() => nonStreamResponse({
    choices: [{ message: { content: PARTIAL }, finish_reason: 'SAFETY' }],
  }));
  assert.equal(full, PARTIAL);
  assert.equal(meta.finishReason, 'abnormal');
  assert.equal(meta.finishDetail, 'SAFETY');
});

await test('非流式兜底（无流 body）：stop / MAX_TOKENS 与流式同口径', async () => {
  const stop = await streamOnce(() => nonStreamResponse({
    choices: [{ message: { content: PARTIAL }, finish_reason: 'stop' }],
  }));
  assert.equal(stop.meta.finishReason, 'stop');
  assert.equal(stop.meta.finishDetail, undefined);

  const cap = await streamOnce(() => nonStreamResponse({
    choices: [{ message: { content: PARTIAL }, finish_reason: 'MAX_TOKENS' }],
  }));
  assert.equal(cap.meta.finishReason, 'length');
  assert.equal(cap.meta.finishDetail, undefined);
});

console.log(fails ? `RESULT FAIL (${fails})` : 'RESULT PASS');
if (fails) process.exitCode = 1;
