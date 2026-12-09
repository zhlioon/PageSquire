// 独立白盒验收：文字路径空返守卫区分「输出额度耗尽」（finish_reason=length 且正文零字，不重试）
// 与「偶发空返」（'stop'/null 零正文，自动重试一次）。数据与网络均为夹具，不触真实模型。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');
const bundle = await build({
  stdin: {
    contents: `export { registerChatPort, emptyReplyError } from './src/background/chat';
export { streamChat } from './src/lib/llm';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const { registerChatPort, emptyReplyError, streamChat } =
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

const MODEL = 'qa-empty-reply-model';
const OUTPUT_CAP = 4096;
const OUTPUT_CAP_TEXT = '4,096';
// outputTokens = min(preferredOutput, maxOutputTokens, window - safety) = 4096（与请求 max_tokens 同源）
const LIMITS = { contextWindow: 128000, maxInputTokens: 96000, maxOutputTokens: OUTPUT_CAP };
const MID = 'qa-mid-1';
const EXHAUSTED = `模型用完了本次输出额度（${OUTPUT_CAP_TEXT} token）仍没有写出正文，通常是思考占满了额度。可以重发一次、换个问法，或在模型配置里换思考量更少的模型。`;
const EXHAUSTED_1024 = EXHAUSTED.replace(OUTPUT_CAP_TEXT, '1,024');
const OLD_RETRIED = '模型未返回内容（已自动重试一次），请重发或换个问法';

let onModelRequest;
let outgoing = [];

function eventStream(choices) {
  const payload = choices.map(choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`).join('');
  return new Response(`${payload}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

function sseStream(events) {
  const payload = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(`${payload}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

/** 400 且错误指名上限（触发 llm.ts 的降档重试阶梯） */
function badRequest(detail) {
  return new Response(JSON.stringify({ error: { message: detail } }), { status: 400 });
}

// Anthropic messages 协议的正常收尾流（正文 + end_turn）
function messagesStream() {
  return sseStream([
    { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正文' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
}

function setProfile(protocol) {
  saved.set('ps.modelProfiles.local', [{
    id: 'qa-model', name: '隔离 QA 模型', provider: '自定义', protocol,
    baseUrl: 'http://127.0.0.1:47831/v1', apiKey: 'fake-qa-key', model: MODEL, limits: LIMITS,
  }]);
  saved.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'qa-model' });
}

function reset(protocol) {
  saved.clear();
  setProfile(protocol);
  saved.set('ps.sessions', ['qa']);
  saved.set('ps.s.qa', {
    id: 'qa', title: '空返验收会话', createdAt: 1, updatedAt: 1,
    messages: [
      { role: 'user', content: '总结这个页面', ts: 1 },
      { role: 'assistant', content: '', mid: MID, ts: 2 },
    ],
  });
  outgoing = [];
}

const PAGE_CTX = { isBili: false, title: '普通网页', url: 'https://example.invalid/' };
// chat.start 载荷在发起时才取会话快照（模块顶层 saved 还是空的，取不到）
const startPayload = () => ({ sessionId: 'qa', mid: MID, session: saved.get('ps.s.qa'), pageCtx: PAGE_CTX });

/** 页面在世：发起一轮对话并等待 done/error 终止事件（超时即失败） */
async function startChat() {
  const capturedFrom = outgoing.length;
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: listener(), onDisconnect: listener() };
  connection.call(port);
  const terminal = new Promise((resolve) => {
    port.postMessage = (event) => {
      if (['done', 'error'].includes(event.type)) resolve(event);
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

/** 页面断开（关页续答）：start 后立即 disconnect，错误消息应由 SW 落盘到会话记录 */
async function startDetached() {
  const capturedFrom = outgoing.length;
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: listener(), onDisconnect: listener() };
  connection.call(port);
  port.postMessage = () => {}; // 断开后端口事件不再投递
  port.onMessage.call({ type: 'chat.start', ...startPayload() });
  port.onDisconnect.call(); // finalized=false → SW 接管续答并落盘
  return {
    requestsFrom: () => outgoing.slice(capturedFrom),
    finish: () => port.onDisconnect.call(), // 收尾清理（finalized 已置位 → 仅中止）
  };
}

async function waitStoredMessage(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = ((saved.get('ps.s.qa')?.messages) ?? []).find((m) => m.mid === MID);
    if (found?.error) return found;
    if (Date.now() > deadline) throw new Error('会话落盘超时：未等到错误消息');
    await new Promise((r) => setTimeout(r, 25));
  }
}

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

await test('纯函数：length 空返报明本次输出额度、不含重试措辞；stop/null 保持旧文案逐字不变', () => {
  assert.equal(emptyReplyError('length', false, 32768), EXHAUSTED.replace(OUTPUT_CAP_TEXT, '32,768'));
  assert.equal(emptyReplyError('length', true, OUTPUT_CAP), EXHAUSTED);
  assert.ok(!emptyReplyError('length', true, OUTPUT_CAP).includes('已自动重试'));
  assert.equal(emptyReplyError('stop', true, OUTPUT_CAP), OLD_RETRIED);
  assert.equal(emptyReplyError('stop', false, OUTPUT_CAP), '模型未返回内容，请重发或换个问法');
  assert.equal(emptyReplyError(null, true, OUTPUT_CAP), OLD_RETRIED);
});

await test('chat-completions：思考占满输出额度（length+零正文）不重试，一次请求即报新文案', async () => {
  reset('chat-completions');
  onModelRequest = () => eventStream([
    { delta: { reasoning_content: '模型把输出额度全花在思考上，正文零字' } },
    { delta: {}, finish_reason: 'length' },
  ]);
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 1, '输出额度耗尽不应自动重试');
  // 会话消息应随 chat.start 载荷进入请求（夹具与真实流程一致）
  assert.ok(
    requests[0].messages.some((m) => m.role === 'user' && m.content === '总结这个页面'),
    '请求应携带会话里的用户消息',
  );
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.message, EXHAUSTED);
  assert.equal(requests[0].max_tokens, OUTPUT_CAP, '文案中的额度应与本次请求的输出上限同源');
});

await test('responses：max_output_tokens 截断零正文不重试，一次请求即报新文案', async () => {
  reset('responses');
  onModelRequest = (body) => {
    assert.ok(Array.isArray(body.input), 'responses 协议请求应携带 input');
    return sseStream([
      { type: 'response.reasoning_text.delta', delta: '思考内容，正文未开始' },
      { type: 'response.incomplete', response: {
        incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: 2000, output_tokens: OUTPUT_CAP },
      } },
    ]);
  };
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 1, 'responses 输出额度耗尽同样不应自动重试');
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.message, EXHAUSTED);
});

await test("chat-completions：'stop' 零正文保持现状——自动重试一次后报旧文案（逐字）", async () => {
  reset('chat-completions');
  onModelRequest = () => eventStream([{ delta: {} }, { delta: {}, finish_reason: 'stop' }]);
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 2, '偶发空返应自动重试一次');
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.message, OLD_RETRIED);
});

await test('chat-completions：length 但正文非空保持现状——done 带 incomplete=truncated，一次请求', async () => {
  reset('chat-completions');
  onModelRequest = () => eventStream([
    { delta: { content: '已经写出的部分正文' } },
    { delta: {}, finish_reason: 'length' },
  ]);
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 1);
  assert.equal(terminal.type, 'done');
  assert.equal(terminal.incomplete, 'truncated');
  assert.equal(terminal.full, '已经写出的部分正文');
});

await test('detached：输出额度耗尽的错误文案经会话落盘（新文案、一次请求）', async () => {
  reset('chat-completions');
  onModelRequest = () => eventStream([
    { delta: { reasoning_content: '思考占满额度' } },
    { delta: {}, finish_reason: 'length' },
  ]);
  const run = await startDetached();
  const stored = await waitStoredMessage();
  assert.equal(stored.role, 'assistant');
  assert.equal(stored.content, '');
  assert.equal(stored.error, EXHAUSTED);
  assert.equal(run.requestsFrom().length, 1, 'detached 下同样不应自动重试');
  run.finish();
});

/** 请求层：直接调用 streamChat（携带与主循环同源的 budget），捕获 onDone meta 与发出的请求 */
async function streamOnce(protocol, respond) {
  const capturedFrom = outgoing.length;
  const done = new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error('streamChat 未在时限内完成')), 10000);
    guard.unref?.();
    void streamChat(
      { llmBaseUrl: 'http://127.0.0.1:47831/v1', llmModel: MODEL, llmApiKey: 'fake-qa-key', llmProtocol: protocol },
      [{ role: 'user', content: '总结这个页面' }],
      {
        onDelta: () => {},
        onDone: (full, meta) => { clearTimeout(guard); resolve({ full, meta }); },
        onError: (m) => { clearTimeout(guard); reject(new Error(`onError: ${m}`)); },
        onAbort: () => { clearTimeout(guard); reject(new Error('onAbort')); },
      },
      AbortSignal.timeout(8000),
      undefined,
      { budget: { contextWindow: 128000, maxInputTokens: 96000, maxOutputTokens: OUTPUT_CAP, outputTokens: OUTPUT_CAP, inputTokens: 100000, safetyTokens: 2048, source: 'configured' } },
    );
  });
  return { ...(await done), requests: outgoing.slice(capturedFrom) };
}

await test('请求层：chat-completions/responses/messages 未降档时 outputCap 等于发出的上限', async () => {
  reset('chat-completions');
  onModelRequest = (body) => {
    assert.equal(body.max_tokens, OUTPUT_CAP);
    return eventStream([{ delta: { content: '正文' } }, { delta: {}, finish_reason: 'stop' }]);
  };
  const cc = await streamOnce('chat-completions');
  assert.equal(cc.meta.outputCap, OUTPUT_CAP);
  assert.equal(cc.meta.finishReason, 'stop');

  onModelRequest = (body) => {
    assert.equal(body.max_output_tokens, OUTPUT_CAP);
    return sseStream([
      { type: 'response.output_text.delta', delta: '正文' },
      { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } },
    ]);
  };
  const rp = await streamOnce('responses');
  assert.equal(rp.meta.outputCap, OUTPUT_CAP);

  onModelRequest = (body) => {
    assert.equal(body.max_tokens, OUTPUT_CAP);
    return messagesStream();
  };
  const ms = await streamOnce('messages');
  assert.equal(ms.meta.outputCap, OUTPUT_CAP);
});

await test('请求层：chat-completions 降档后 outputCap 为降档值 1,024', async () => {
  reset('chat-completions');
  let attempt = 0;
  onModelRequest = (body) => {
    attempt++;
    if (attempt === 1) {
      assert.equal(body.max_tokens, OUTPUT_CAP);
      return badRequest('max_tokens is too large: 4096. This model supports at most 1024 completion tokens.');
    }
    assert.equal(body.max_tokens, 1024);
    return eventStream([{ delta: { content: '正文' } }, { delta: {}, finish_reason: 'stop' }]);
  };
  const cc = await streamOnce('chat-completions');
  assert.equal(cc.requests.length, 2);
  assert.equal(cc.meta.outputCap, 1024);
});

await test('请求层：responses 降档后 outputCap 为降档值 1,024', async () => {
  reset('responses');
  let attempt = 0;
  onModelRequest = (body) => {
    attempt++;
    if (attempt === 1) {
      assert.equal(body.max_output_tokens, OUTPUT_CAP);
      return badRequest('max_output_tokens is too large: 4096. This model supports at most 1024 output tokens.');
    }
    assert.equal(body.max_output_tokens, 1024);
    return sseStream([
      { type: 'response.output_text.delta', delta: '正文' },
      { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } },
    ]);
  };
  const rp = await streamOnce('responses');
  assert.equal(rp.requests.length, 2);
  assert.equal(rp.meta.outputCap, 1024);
});

await test("chat-completions：400 指名 max_tokens 降档到 1,024 后 length 零正文——2 次请求、文案报 1,024", async () => {
  reset('chat-completions');
  let attempt = 0;
  onModelRequest = (body) => {
    attempt++;
    if (attempt === 1) {
      assert.equal(body.max_tokens, OUTPUT_CAP);
      return badRequest('max_tokens is too large: 4096. This model supports at most 1024 completion tokens.');
    }
    assert.equal(body.max_tokens, 1024);
    return eventStream([
      { delta: { reasoning_content: '降档后思考仍占满 1,024 额度' } },
      { delta: {}, finish_reason: 'length' },
    ]);
  };
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 2, '首档 400 + 降档一次，不再额外重试');
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.message, EXHAUSTED_1024);
});

await test("responses：400 指名 max_output_tokens 降档到 1,024 后零正文——2 次请求、文案报 1,024", async () => {
  reset('responses');
  let attempt = 0;
  onModelRequest = (body) => {
    attempt++;
    if (attempt === 1) {
      assert.equal(body.max_output_tokens, OUTPUT_CAP);
      return badRequest('max_output_tokens is too large: 4096. This model supports at most 1024 output tokens.');
    }
    assert.equal(body.max_output_tokens, 1024);
    return sseStream([
      { type: 'response.reasoning_text.delta', delta: '思考内容，正文未开始' },
      { type: 'response.incomplete', response: {
        incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: 1000, output_tokens: 1024 },
      } },
    ]);
  };
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 2, '首档 400 + 降档一次，不再额外重试');
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.message, EXHAUSTED_1024);
});

await test('detached：降档后额度耗尽的落盘文案使用降档后的数字（1,024）', async () => {
  reset('chat-completions');
  let attempt = 0;
  onModelRequest = () => {
    attempt++;
    if (attempt === 1) return badRequest('max_tokens is too large: 4096. This model supports at most 1024 completion tokens.');
    return eventStream([
      { delta: { reasoning_content: '思考占满降档后的额度' } },
      { delta: {}, finish_reason: 'length' },
    ]);
  };
  const run = await startDetached();
  const stored = await waitStoredMessage();
  assert.equal(stored.error, EXHAUSTED_1024);
  assert.equal(run.requestsFrom().length, 2);
  run.finish();
});

console.log(fails ? `RESULT FAIL (${fails})` : 'RESULT PASS');
if (fails) process.exitCode = 1;
