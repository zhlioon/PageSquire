// 书童 PageSquire 0.5.0 上下文管理独立全面 QA 验收脚本
// 覆盖必测清单 A-D 全部 16 项（均验证实际发出的序列化请求体与运行时状态），全部使用合成夹具，不触网。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');

const bundle = await build({
  stdin: {
    contents: `
export { registerChatPort, buildLlmMessages } from './src/background/chat';
export { estimateInputTokens, fitsChatBudget, resolveChatBudget, fitRecentChatHistory } from './src/lib/chat-budget';
export { fitsLlmRequest, streamChat, LlmInputBudgetError } from './src/lib/llm';
export {
  createSubtitleSource,
  readSubtitleSource,
  readArticleSource,
  readVideoFeedbackSource,
  splitArticleBlocks,
  subtitleSourceCatalog,
  subtitleCoverageGap,
  subtitleMatchesPage,
  videoFeedbackCatalog,
} from './src/lib/chat-sources';
export {
  analyzeLongSubtitle,
  analyzeLongArticle,
  analyzeLongFeedback,
  classifyOversizedUserInput,
  extractLocalKeyword,
} from './src/lib/chat-long-read';
export {
  appendMessage,
  editUserMessageAndRegenerate,
  getSession,
  replaceMessageByMid,
  setSessionSubtitle,
  setSessionVideoFeedback,
} from './src/lib/sessions';
export {
  getModelProfiles,
  saveModelProfile,
  settingsFromProfile,
} from './src/shared/model-profiles';
export { getSubtitleSource, getSessionFeedback } from './src/shared/storage';
export { catalogModelLimits } from './src/shared/model-presets';
`,
    resolveDir: root,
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

const {
  registerChatPort,
  buildLlmMessages,
  estimateInputTokens,
  fitsChatBudget,
  resolveChatBudget,
  fitsLlmRequest,
  streamChat,
  LlmInputBudgetError,
  createSubtitleSource,
  readSubtitleSource,
  readArticleSource,
  readVideoFeedbackSource,
  splitArticleBlocks,
  subtitleCoverageGap,
  appendMessage,
  editUserMessageAndRegenerate,
  getSession,
  getSubtitleSource,
  getSessionFeedback,
  replaceMessageByMid,
  getModelProfiles,
} = mod;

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
  QUOTA_BYTES_PER_ITEM: 8192,
});

const mkListener = () => ({ addListener(fn) { this.call = fn; } });
const onConnect = mkListener();
let tabSendMessageHandler = async () => ({ ok: false });

globalThis.chrome = {
  storage: {
    local: makeStorage(localStore),
    sync: makeStorage(syncStore),
  },
  runtime: {
    onConnect,
    getPlatformInfo() {},
  },
  permissions: {
    async contains() { return true; },
  },
  tabs: {
    async sendMessage(tabId, msg) { return tabSendMessageHandler(tabId, msg); },
  },
};

registerChatPort();

// ---- 协议 SSE / 夹具工具 ----
const MODEL = 'qa-050-model';
const BV = 'BV1QA050TEST';
const BASE_URL = `https://www.bilibili.com/video/${BV}`;
const VIDEO_TITLE = '0.5.0 上下文深度验收样本';

function chatSse(choices) {
  const payload = choices.map((c) => `data: ${JSON.stringify({ choices: [c] })}\n\n`).join('');
  return new Response(`${payload}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

function chatAnswer(content, finishReason = 'stop') {
  return chatSse([{ delta: { content } }, { delta: {}, finish_reason: finishReason }]);
}

function chatTool(name, args, id = 'call_0') {
  return chatSse([
    { delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
    { delta: {}, finish_reason: 'tool_calls' },
  ]);
}

function responsesSse(items, { incompleteReason } = {}) {
  const events = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    events.push({ type: 'response.output_item.added', output_index: i, item });
    if (item.type === 'message') {
      events.push({ type: 'response.output_text.delta', output_index: i, delta: item.content[0].text });
    }
    events.push({ type: 'response.output_item.done', output_index: i, item });
  }
  if (incompleteReason) {
    events.push({ type: 'response.incomplete', response: { output: items, status: 'incomplete', incomplete_details: { reason: incompleteReason } } });
  } else {
    events.push({ type: 'response.completed', response: { output: items, status: 'completed' } });
  }
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function responsesAnswer(text) {
  return responsesSse([{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }]);
}

function responsesTool(name, args, id = 'call_r0') {
  return responsesSse([{ type: 'function_call', id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(args), status: 'completed' }]);
}

function messagesSse(blocks, stopReason = 'end_turn') {
  const events = [{ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }];
  blocks.forEach((blk, idx) => {
    if (blk.type === 'text') {
      events.push({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } });
      events.push({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: blk.text } });
    } else if (blk.type === 'tool_use') {
      events.push({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: blk.id, name: blk.name, input: {} } });
      events.push({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(blk.input) } });
    }
  });
  events.push({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 10 } });
  events.push({ type: 'message_stop' });
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function messagesAnswer(text) {
  return messagesSse([{ type: 'text', text }], 'end_turn');
}

function messagesTool(name, input, id = 'toolu_0') {
  return messagesSse([{ type: 'tool_use', id, name, input }], 'tool_use');
}

function encodeVarint(value) {
  const bytes = [];
  for (; value >= 128; value = Math.floor(value / 128)) bytes.push((value & 127) | 128);
  return [...bytes, value];
}

function encodeDanmakuEntries(entries) {
  const chunks = [];
  for (const item of entries) {
    const textBytes = new TextEncoder().encode(item.text);
    const entry = [
      8, ...encodeVarint(item.id),
      16, ...encodeVarint(item.progressMs),
      24, 1,
      58, ...encodeVarint(textBytes.length), ...textBytes,
    ];
    chunks.push(10, ...encodeVarint(entry.length), ...entry);
  }
  return new Uint8Array(chunks);
}

// ---- 全局 Mock 网络路由 ----
const wbiData = {
  isLogin: true,
  wbi_img: {
    img_url: 'https://example.invalid/abcdefghijklmnopqrstuvwxyzABCDEF.png',
    sub_url: 'https://example.invalid/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png',
  },
};

let onModelRequest = () => chatAnswer('ok');
let onBiliRequest = null;
let outgoing = [];
let biliRequests = [];

globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === '127.0.0.1') {
    const body = JSON.parse(options.body);
    outgoing.push({ url: url.pathname, headers: options.headers, body });
    return onModelRequest(body, outgoing.length - 1, url.pathname);
  }
  biliRequests.push({ path: url.pathname, params: Object.fromEntries(url.searchParams.entries()), host: url.hostname });
  if (url.pathname === '/x/web-interface/nav') return Response.json({ code: 0, data: wbiData });
  if (onBiliRequest) {
    const handled = await onBiliRequest(url);
    if (handled) return handled;
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

function setupEnv({ protocol = 'chat-completions', limits, model = MODEL, baseUrl = 'http://127.0.0.1:47890/v1', sessionExtra = {} } = {}) {
  localStore.clear();
  syncStore.clear();
  localStore.set('ps.modelProfiles.local', [{
    id: 'qa-p',
    name: 'QA Profile',
    provider: '自定义',
    protocol,
    baseUrl,
    apiKey: 'synthetic-qa-key',
    model,
    ...(limits !== undefined ? { limits } : {}),
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'qa-p' });
  localStore.set('ps.sessions', ['qa']);
  localStore.set('ps.s.qa', {
    id: 'qa',
    title: 'QA 会话',
    messages: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...sessionExtra,
  });
  outgoing = [];
  biliRequests = [];
}

let clockTs = 10_000;
function nextTs(step = 100) {
  clockTs += step;
  return clockTs;
}

async function runTurn(text, handler, {
  pageCtx = { isBili: false, title: '测试页', url: 'https://example.invalid/p' },
  stamp,
  quotes,
  editIndex,
} = {}) {
  const startIdx = outgoing.length;
  onModelRequest = (body, idx, pathname) => handler(body, idx - startIdx, pathname);
  let mid;
  if (editIndex === undefined) {
    const cur = await getSession('qa');
    const now = Date.now();
    mid = `m_${cur.messages.length}_${now}_${Math.random().toString(36).slice(2, 6)}`;
    const userMsg = {
      role: 'user',
      content: text,
      ts: now,
      ...(stamp !== undefined ? { stamp } : {
        stamp: { title: pageCtx.title, url: pageCtx.url, text: '', mode: 'failed' },
      }),
      ...(quotes ? { quotes } : {}),
    };
    await appendMessage('qa', userMsg);
    await appendMessage('qa', { role: 'assistant', content: '', mid, ts: now });
  } else {
    const edited = await editUserMessageAndRegenerate('qa', editIndex, text);
    assert(edited, 'editUserMessageAndRegenerate returned null');
    mid = edited.mid;
  }

  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
  onConnect.call(port);
  const terminal = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      port.onMessage.call({ type: 'chat.stop' });
      reject(new Error('chat port timeout'));
    }, 20_000);
    port.postMessage = (ev) => {
      if (!['done', 'error'].includes(ev.type)) return;
      clearTimeout(timer);
      resolve(ev);
    };
    port.onMessage.call({
      type: 'chat.start',
      sessionId: 'qa',
      mid,
      session: localStore.get('ps.s.qa'),
      pageCtx,
    });
  });
  if (terminal.type === 'done') {
    await replaceMessageByMid('qa', mid, { role: 'assistant', content: terminal.full, ts: nextTs(), mid });
  }
  return { terminal, requests: outgoing.slice(startIdx) };
}

function allText(body) {
  if (Array.isArray(body.messages)) {
    return body.messages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n') + (body.system ?? '');
  }
  if (Array.isArray(body.input)) {
    return JSON.stringify(body.input);
  }
  return JSON.stringify(body);
}

function assertAllRequestsWithinLimits(reqs, limits, protocol = 'chat-completions') {
  const budget = resolveChatBudget({
    llmBaseUrl: 'http://127.0.0.1:47890/v1',
    llmModel: MODEL,
    llmProtocol: protocol,
    llmLimits: limits,
  });
  for (const r of reqs) {
    const body = r.body ?? r;
    const cap = protocol === 'responses'
      ? body.max_output_tokens
      : (body.max_completion_tokens ?? body.max_tokens);
    assert(Number.isSafeInteger(cap) && cap > 0, `missing valid output cap: ${cap}`);
    if (limits.maxOutputTokens) {
      assert(cap <= limits.maxOutputTokens, `output cap ${cap} > maxOutputTokens ${limits.maxOutputTokens}`);
    }
    const est = estimateInputTokens(body);
    if (limits.maxInputTokens) {
      assert(est <= limits.maxInputTokens, `estimated input ${est} > maxInputTokens ${limits.maxInputTokens}`);
      assert(est + budget.safetyTokens <= limits.maxInputTokens, `estimated input ${est} + safety ${budget.safetyTokens} > maxInputTokens ${limits.maxInputTokens}`);
    }
    assert(est + cap + budget.safetyTokens <= limits.contextWindow, `est ${est} + cap ${cap} + safety ${budget.safetyTokens} > contextWindow ${limits.contextWindow}`);
  }
}

// ---- 测试执行器 ----
const results = [];
async function test(id, name, fn) {
  try {
    await fn();
    results.push({ id, name, ok: true });
    console.log(`PASS [${id}] ${name}`);
  } catch (err) {
    results.push({ id, name, ok: false, error: err instanceof Error ? err.message : String(err) });
    console.error(`FAIL [${id}] ${name}\n     -> ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ============================================================================
// A. 统一 Token 预算与模型限值（1-5）
// ============================================================================

await test('A1-A2', '统一预算覆盖系统指令/工具定义/历史/输入/工具调用与结果，首轮与续答均守限', async () => {
  const limits = { contextWindow: 64_000, maxInputTokens: 40_000, maxOutputTokens: 2048 };
  const budget = resolveChatBudget({ llmBaseUrl: 'http://127.0.0.1:47890/v1', llmModel: MODEL, llmProtocol: 'chat-completions', llmLimits: limits });
  assert.equal(budget.source, 'configured');
  assert.equal(budget.contextWindow, 64_000);
  assert.equal(budget.maxInputTokens, 40_000);
  assert.equal(budget.maxOutputTokens, 2048);
  assert.equal(budget.outputTokens, 2048);
  assert.equal(budget.safetyTokens, 2000);
  assert.equal(budget.inputTokens, 40_000 - 2000);

  // 工具定义和历史显著改变估算值
  const basePayload = { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] };
  const withTools = { ...basePayload, tools: [{ type: 'function', function: { name: 'big_tool', description: '工具说明'.repeat(50) } }] };
  assert(estimateInputTokens(withTools) > estimateInputTokens(basePayload) + 100, 'tools 定义必须计入输入估算');

  // 端到端首轮 + 工具续答
  setupEnv({ protocol: 'chat-completions', limits });
  const subLines = Array.from({ length: 60 }, (_, i) => ({ from: i * 10, to: i * 10 + 8, content: `第${i}句内容详情。` }));
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 100, bvid: BV, title: VIDEO_TITLE, cid: 200, duration: 600, pages: [{ page: 1, cid: 200, duration: 600 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/a1.json' }] } } });
    }
    if (url.hostname === 'qa.hdslb.com') return Response.json({ body: subLines });
  };
  const res = await runTurn('请总结视频内容', (_body, i) => i === 0 ? chatTool('import_subtitle', { scope: 'full' }, 'c_a1') : chatAnswer('已总结'), {
    pageCtx: { isBili: true, title: VIDEO_TITLE, url: BASE_URL, bili: { bvid: BV, page: 1 } },
  });
  assert.equal(res.terminal.type, 'done');
  assert.equal(res.requests.length, 2);
  assertAllRequestsWithinLimits(res.requests, limits, 'chat-completions');
});

await test('A1-edge', 'P2-1 复测：大窗口配小 maxInputTokens、极小输入(2)、单调性与精确 1 Token 阈值切换', async () => {
  const common = { llmBaseUrl: 'http://127.0.0.1:47890/v1', llmModel: MODEL, llmProtocol: 'chat-completions' };

  // 1) 128K + 2000 + 512 -> safetyTokens=100, inputTokens=1900 > 0
  const b1 = resolveChatBudget({ ...common, llmLimits: { contextWindow: 128_000, maxInputTokens: 2000, maxOutputTokens: 512 } });
  assert.equal(b1.safetyTokens, 100);
  assert.equal(b1.inputTokens, 1900);
  assert(b1.inputTokens + b1.safetyTokens <= 2000);
  assert(b1.inputTokens + b1.outputTokens + b1.safetyTokens <= 128_000);

  // 2) 32K + 2 + 128 -> safetyTokens=0, inputTokens=2（不向上取整，正常请求 0 次发送）
  const bTiny = resolveChatBudget({ ...common, llmLimits: { contextWindow: 32_000, maxInputTokens: 2, maxOutputTokens: 128 } });
  assert.equal(bTiny.safetyTokens, 0);
  assert.equal(bTiny.inputTokens, 2);
  setupEnv({ limits: { contextWindow: 32_000, maxInputTokens: 2, maxOutputTokens: 128 } });
  const tinyRun = await runTurn('你好', () => chatAnswer('不应发送'));
  assert.equal(tinyRun.requests.length, 0, 'maxInputTokens=2 正常请求必须 0 次发送');
  assert.equal(tinyRun.terminal.type, 'error');

  // 3) 单调性 & 步长（0 或 1）& 双约束全区间校验
  let prevInput = -1;
  for (let m = 1; m <= 2500; m++) {
    const b = resolveChatBudget({ ...common, llmLimits: { contextWindow: 64_000, maxInputTokens: m, maxOutputTokens: 1024 } });
    assert(b.inputTokens >= prevInput && b.inputTokens <= prevInput + 1 || prevInput === -1, `m=${m} 非单调或跳变: ${prevInput} -> ${b.inputTokens}`);
    assert(b.inputTokens + b.safetyTokens <= m, `m=${m} 突破 maxInputTokens`);
    assert(b.inputTokens + b.outputTokens + b.safetyTokens <= 64_000, `m=${m} 突破 contextWindow`);
    prevInput = b.inputTokens;
  }
  // 拐点附近（40950..41020，safetyTokens 到达 2048 封顶）
  let prevCap = -1;
  for (let m = 40_950; m <= 41_020; m++) {
    const b = resolveChatBudget({ ...common, llmLimits: { contextWindow: 64_000, maxInputTokens: m, maxOutputTokens: 1024 } });
    if (prevCap !== -1) assert(b.inputTokens === prevCap || b.inputTokens === prevCap + 1, `拐点 m=${m} 跳变: ${prevCap} -> ${b.inputTokens}`);
    assert(b.inputTokens + b.safetyTokens <= m);
    prevCap = b.inputTokens;
  }
});

await test('A3-protocols', '三协议（chat-completions 含 max_completion_tokens 降级 / responses / messages）序列化、工具配对、预算硬阻断', async () => {
  const limits = { contextWindow: 48_000, maxInputTokens: 32_000, maxOutputTokens: 1024 };
  const subLines = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, to: i * 10 + 9, content: `三协议字幕行${i}。` }));
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 101, bvid: BV, title: VIDEO_TITLE, cid: 201, duration: 100, pages: [{ page: 1, cid: 201, duration: 100 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/a3.json' }] } } });
    }
    if (url.hostname === 'qa.hdslb.com') return Response.json({ body: subLines });
  };
  const pageCtx = { isBili: true, title: VIDEO_TITLE, url: BASE_URL, bili: { bvid: BV, page: 1 } };

  // 1) chat-completions 含 max_completion_tokens 降级形态
  setupEnv({ protocol: 'chat-completions', limits });
  const ccRes = await runTurn('总结一下', (body, idx) => {
    if (idx === 0) {
      assert.equal(body.max_tokens, 1024);
      return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: max_tokens. Use max_completion_tokens instead.' } }), { status: 400 });
    }
    if (idx === 1) {
      assert.equal(body.max_tokens, undefined);
      assert.equal(body.max_completion_tokens, 1024);
      return chatTool('import_subtitle', { scope: 'full' }, 'cc_1');
    }
    if (idx === 2) {
      return new Response(JSON.stringify({ error: { message: 'Use max_completion_tokens' } }), { status: 400 });
    }
    assert.equal(body.max_completion_tokens, 1024);
    assert(body.messages.some((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'cc_1'));
    assert(body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'cc_1' && m.content.includes('三协议字幕行9')));
    return chatAnswer('cc 完成');
  }, { pageCtx });
  assert.equal(ccRes.terminal.type, 'done');
  assert.equal(ccRes.requests.length, 4);
  assertAllRequestsWithinLimits(ccRes.requests, limits, 'chat-completions');

  // 2) responses 协议（含工具配对与 max_output_tokens）
  setupEnv({ protocol: 'responses', limits });
  const respRes = await runTurn('总结一下', (body, idx, pathname) => {
    assert(pathname.endsWith('/responses'));
    assert.equal(body.max_output_tokens, 1024);
    if (idx === 0) return responsesTool('import_subtitle', { scope: 'full' }, 'rsp_1');
    assert(body.input.some((x) => x.type === 'function_call' && x.call_id === 'rsp_1'));
    assert(body.input.some((x) => x.type === 'function_call_output' && x.call_id === 'rsp_1' && x.output.includes('三协议字幕行9')));
    return responsesAnswer('responses 完成');
  }, { pageCtx });
  assert.equal(respRes.terminal.type, 'done');
  assert.equal(respRes.requests.length, 2);
  assertAllRequestsWithinLimits(respRes.requests, limits, 'responses');

  // 3) messages 协议（含 tool_use / tool_result 配对与 max_tokens）
  setupEnv({ protocol: 'messages', limits });
  const msgRes = await runTurn('总结一下', (body, idx, pathname) => {
    assert(pathname.endsWith('/messages'));
    assert.equal(body.max_tokens, 1024);
    if (idx === 0) return messagesTool('import_subtitle', { scope: 'full' }, 'msg_1');
    const hasUse = body.messages.some((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'tool_use' && b.id === 'msg_1'));
    const hasResult = body.messages.some((m) => m.role === 'user' && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'msg_1' && String(b.content).includes('三协议字幕行9')));
    assert(hasUse && hasResult, 'messages 协议缺少 tool_use / tool_result 配对');
    return messagesAnswer('messages 完成');
  }, { pageCtx });
  assert.equal(msgRes.terminal.type, 'done');
  assert.equal(msgRes.requests.length, 2);
  assertAllRequestsWithinLimits(msgRes.requests, limits, 'messages');

  // 4) responses 协议 webSearch 400 拒绝后注入 NO_SEARCH_MESSAGE 降级重试仍严格守限
  setupEnv({ protocol: 'responses', limits });
  const fallbackRes = await runTurn('最新科技新闻', (body, idx) => {
    if (idx === 0) {
      assert(body.tools.some((t) => t.type === 'web_search'));
      return new Response(JSON.stringify({ error: { message: 'web_search tool is not supported on this model' } }), { status: 400 });
    }
    assert(!body.tools.some((t) => t.type === 'web_search'), '降级重试应去除 web_search 工具');
    assert(JSON.stringify(body.input).includes('联网搜索不可用'), '降级重试应注入 NO_SEARCH_MESSAGE');
    return responsesAnswer('无法联网核实。');
  }, { pageCtx: { isBili: false, title: '新闻页', url: 'https://example.invalid/news' } });
  assert.equal(fallbackRes.terminal.type, 'done');
  assert.equal(fallbackRes.requests.length, 2);
  assertAllRequestsWithinLimits(fallbackRes.requests, limits, 'responses');

  // 5) serializeRequest 硬阻断（三协议直接越权调用 streamChat 均抛 LlmInputBudgetError 且 0 网络请求）
  for (const proto of ['chat-completions', 'responses', 'messages']) {
    const tinyBudget = resolveChatBudget({ llmBaseUrl: 'http://127.0.0.1:47890/v1', llmModel: MODEL, llmProtocol: proto, llmLimits: { contextWindow: 100, maxInputTokens: 20, maxOutputTokens: 10 } });
    const before = outgoing.length;
    await assert.rejects(
      () => streamChat(
        { llmBaseUrl: 'http://127.0.0.1:47890/v1', llmApiKey: 'k', llmModel: MODEL, llmProtocol: proto },
        [{ role: 'user', content: '超预算测试文本'.repeat(100) }],
        { onDelta() {}, onDone() {}, onError() {} },
        undefined,
        undefined,
        { budget: tinyBudget },
      ),
      (err) => err instanceof LlmInputBudgetError,
      `${proto} 未通过 serializeRequest 硬阻断`,
    );
    assert.equal(outgoing.length, before, `${proto} 越权请求不应发出网络调用`);
  }
});

await test('A4-unknown-and-sanitize', '未知模型保守估算（source=estimated）、llmLimits 覆盖、model-profiles 损坏 limits 消毒不崩', async () => {
  const unknownBudget = resolveChatBudget({ llmBaseUrl: 'https://unknown.example.invalid/v1', llmModel: 'mystery-llm', llmProtocol: 'chat-completions' });
  assert.equal(unknownBudget.source, 'estimated');
  assert.equal(unknownBudget.contextWindow, 131_072); // 2026-12-14 起兜底窗口由 32_768 上调为 128K

  const catalogBudget = resolveChatBudget({ llmBaseUrl: 'https://api.openai.com/v1', llmModel: 'gpt-5.4', llmProtocol: 'responses' });
  assert.equal(catalogBudget.source, 'catalog');
  assert.equal(catalogBudget.contextWindow, 1_050_000);

  const overrideBudget = resolveChatBudget({
    llmBaseUrl: 'https://api.openai.com/v1',
    llmModel: 'gpt-5.4',
    llmProtocol: 'responses',
    llmLimits: { contextWindow: 65_536, maxInputTokens: 50_000, maxOutputTokens: 2048 },
  });
  assert.equal(overrideBudget.source, 'configured');
  assert.equal(overrideBudget.contextWindow, 65_536);
  assert.equal(overrideBudget.maxInputTokens, 50_000);
  assert.equal(overrideBudget.maxOutputTokens, 2048);

  // 损坏 limits 消毒测试（负数、小数、未知键、非数字、数组、null）
  localStore.clear();
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'p1' });
  localStore.set('ps.modelProfiles.local', [
    { id: 'p1', name: '损坏负数', provider: '自定义', protocol: 'chat-completions', baseUrl: 'https://a.invalid/v1', apiKey: 'k', model: 'm', limits: { contextWindow: -100 } },
    { id: 'p2', name: '损坏小数', provider: '自定义', protocol: 'chat-completions', baseUrl: 'https://a.invalid/v1', apiKey: 'k', model: 'm', limits: { contextWindow: 100.5 } },
    { id: 'p3', name: '未知键', provider: '自定义', protocol: 'chat-completions', baseUrl: 'https://a.invalid/v1', apiKey: 'k', model: 'm', limits: { badKey: 1000 } },
    { id: 'p4', name: '数组类型', provider: '自定义', protocol: 'chat-completions', baseUrl: 'https://a.invalid/v1', apiKey: 'k', model: 'm', limits: [1000] },
    { id: 'p5', name: '字符串', provider: '自定义', protocol: 'chat-completions', baseUrl: 'https://a.invalid/v1', apiKey: 'k', model: 'm', limits: 'bad' },
    { id: 'p6', name: '合法配置', provider: '自定义', protocol: 'chat-completions', baseUrl: 'https://a.invalid/v1', apiKey: 'k', model: 'm', limits: { contextWindow: 64000, maxOutputTokens: 4096 } },
  ]);
  const { profiles } = await getModelProfiles();
  assert.equal(profiles.length, 6);
  for (const id of ['p1', 'p2', 'p3', 'p4', 'p5']) {
    const p = profiles.find((x) => x.id === id);
    assert(p, `profile ${id} 应保留`);
    assert.equal(p.limits, undefined, `profile ${id} 损坏 limits 应被剥离`);
  }
  assert.deepEqual(profiles.find((x) => x.id === 'p6').limits, { contextWindow: 64000, maxOutputTokens: 4096 });
});

await test('A5-no-legacy-char-caps', '突破旧 36,000 字符引用上限与旧 20,000 字符字幕截断上限', async () => {
  // 42,000 字符普通网页正文，在大窗口下应完整发送（> 36,000）
  const bigLimits = { contextWindow: 200_000, maxInputTokens: 160_000, maxOutputTokens: 4096 };
  const bigArticle = '这是一篇超长技术分析正文，带有结尾独特校验标记。'.repeat(1800) + 'TAIL_MARKER_42K';
  assert(bigArticle.length > 40_000);
  setupEnv({ limits: bigLimits });
  const res = await runTurn('文章结尾的校验标记是什么？', () => chatAnswer('TAIL_MARKER_42K'), {
    pageCtx: { isBili: false, title: '长文章', url: 'https://example.invalid/long-article' },
    stamp: { title: '长文章', url: 'https://example.invalid/long-article', text: bigArticle, mode: 'page', chars: bigArticle.length, truncated: false },
  });
  assert.equal(res.terminal.type, 'done');
  assert.equal(res.requests.length, 1);
  const sys = res.requests[0].body.messages[0].content;
  assert(sys.length > 36_000, `普通网页正文应能超过旧 36,000 上限，实际 ${sys.length}`);
  assert(sys.includes('TAIL_MARKER_42K'), '42K 正文尾标应完整进入请求');

  // 字幕 > 20,000 字符完整缓存不截断
  const lines = Array.from({ length: 1200 }, (_, i) => ({ from: i * 5, to: i * 5 + 4, content: `完整字幕内容编号_${String(i).padStart(4, '0')}_不含截断。` }));
  const src = createSubtitleSource({ url: BASE_URL, bvid: BV, cid: 300, page: 1, title: '长字幕', lang: '中文', durationSec: 6000, lines });
  assert(src.chars > 25_000);
  assert.equal(src.truncated, false);
  assert(src.text.includes('完整字幕内容编号_1199_不含截断。'));
});

// ============================================================================
// B. 同一份资料的四态边界 & 本轮输入单独超限（6-7）
// ============================================================================

await test('B6-four-states-boundary', '同一份字幕四态：一次装下 / 必须分批 / 恰好装下 vs 差 1 Token 触发切分或拒绝', async () => {
  const sameLines = Array.from({ length: 120 }, (_, i) => ({
    from: i * 15,
    to: i * 15 + 12,
    content: `FOUR_${String(i).padStart(3, '0')} ${i === 0 ? '开头假设甲方案。' : i === 60 ? '中段限定条件仅限室内。' : i === 119 ? '结尾修正为乙方案。' : '常规讨论细节分析内容补充说明。'}`,
  }));
  const sameSource = createSubtitleSource({ url: BASE_URL, bvid: BV, cid: 601, page: 1, title: '四态视频', lang: '中文', durationSec: 1800, lines: sameLines });

  // 1) readSubtitleSource 精确 1 Token 边界
  const exactSubTokens = estimateInputTokens(sameSource.text);
  const fitAll = readSubtitleSource(sameSource, {}, (t) => estimateInputTokens(t) <= exactSubTokens);
  assert.equal(fitAll.returned, 120);
  assert.equal(fitAll.nextCursor, undefined);
  const missByOne = readSubtitleSource(sameSource, {}, (t) => estimateInputTokens(t) <= exactSubTokens - 1);
  assert(missByOne.returned < 120 && missByOne.returned > 0, `少 1 token 必须触发切分，实际 returned=${missByOne.returned}`);
  assert(missByOne.nextCursor, '少 1 token 必须返回 nextCursor');

  // 2) fitsLlmRequest 精确 1 Token 边界（含 chat-completions 的 max_completion_tokens 字段开销，二分求精确阈值）
  const probeSettings = { llmBaseUrl: 'http://127.0.0.1:47890/v1', llmApiKey: 'k', llmModel: MODEL, llmProtocol: 'chat-completions' };
  const probeMsgs = [{ role: 'system', content: '系统提示' }, { role: 'user', content: sameSource.text }];
  const probePayloadMct = { model: MODEL, messages: probeMsgs, stream: true, reasoning_effort: 'low', max_completion_tokens: 1024 };
  const reqEst = estimateInputTokens(probePayloadMct);
  let flLo = reqEst;
  let flHi = 60_000;
  while (flLo < flHi) {
    const mid = Math.floor((flLo + flHi) / 2);
    const b = resolveChatBudget({ ...probeSettings, llmLimits: { contextWindow: 64_000, maxInputTokens: mid, maxOutputTokens: 1024 } });
    if (fitsLlmRequest(probeSettings, probeMsgs, undefined, { budget: b })) flHi = mid;
    else flLo = mid + 1;
  }
  const exactBudget = resolveChatBudget({ ...probeSettings, llmLimits: { contextWindow: 64_000, maxInputTokens: flLo, maxOutputTokens: 1024 } });
  const minus1Budget = resolveChatBudget({ ...probeSettings, llmLimits: { contextWindow: 64_000, maxInputTokens: flLo - 1, maxOutputTokens: 1024 } });
  assert.equal(exactBudget.inputTokens, reqEst, '精确阈值处 inputTokens 应恰好等于序列化估算值');
  assert.equal(minus1Budget.inputTokens, reqEst - 1, '阈值减 1 处 inputTokens 应恰好少 1 Token');
  assert.equal(fitsLlmRequest(probeSettings, probeMsgs, undefined, { budget: exactBudget }), true, 'fitsLlmRequest 恰好装下应为 true');
  assert.equal(fitsLlmRequest(probeSettings, probeMsgs, undefined, { budget: minus1Budget }), false, 'fitsLlmRequest 差 1 Token 应为 false');

  // 3) 端到端聊天 Port：同一份资料在「恰好装下」与「差 1 Token」切换「一次回喂」与「分批理解」
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 601, bvid: BV, title: '四态视频', cid: 601, duration: 1800, pages: [{ page: 1, cid: 601, duration: 1800 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/four.json' }] } } });
    }
    if (url.hostname === 'qa.hdslb.com') return Response.json({ body: sameLines });
  };
  const pageCtx = { isBili: true, title: '四态视频', url: BASE_URL, bili: { bvid: BV, page: 1 } };

  // 先用二分法找出端到端恰好装下（requests.length === 2）的精确 maxInputTokens 阈值
  async function runWithMaxInput(maxInputTokens) {
    const limits = { contextWindow: 64_000, maxInputTokens, maxOutputTokens: 1024 };
    setupEnv({ limits });
    return runTurn('请总结完整视频并说明修正', (body, idx) => {
      if (idx === 0) return chatTool('import_subtitle', { scope: 'full' }, 'four_call');
      if (body.messages.some((m) => m.tool_call_id === 'four_call')) return chatAnswer('最终结论：乙方案，室内限定。');
      const txt = allText(body);
      const parts = ['分段笔记'];
      if (txt.includes('开头假设甲方案')) parts.push('开头假设甲方案');
      if (txt.includes('中段限定条件仅限室内')) parts.push('中段限定条件仅限室内');
      if (txt.includes('结尾修正为乙方案')) parts.push('结尾修正为乙方案');
      return chatAnswer(parts.join('；'));
    }, { pageCtx });
  }

  // 找最小一次装下的 maxInputTokens
  let lo = 6000;
  let hi = 20000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const r = await runWithMaxInput(mid);
    assert.equal(r.terminal.type, 'done', `mid=${mid} failed: ${r.terminal.message}`);
    if (r.requests.length === 2) hi = mid;
    else lo = mid + 1;
  }
  const exactThreshold = lo;
  const atExact = await runWithMaxInput(exactThreshold);
  const atMinusOne = await runWithMaxInput(exactThreshold - 1);
  assert.equal(atExact.requests.length, 2, `恰好装下(${exactThreshold})应一次回喂全文不切分`);
  assert(allText(atExact.requests[1]).includes('FOUR_000') && allText(atExact.requests[1]).includes('FOUR_119'));
  assertAllRequestsWithinLimits(atExact.requests, { contextWindow: 64_000, maxInputTokens: exactThreshold, maxOutputTokens: 1024 });

  assert(atMinusOne.requests.length > 2, `差 1 Token(${exactThreshold - 1})必须触发分批理解，实际请求数 ${atMinusOne.requests.length}`);
  const finalTxt = allText(atMinusOne.requests.at(-1));
  assert(finalTxt.includes('开头假设甲方案') && finalTxt.includes('中段限定条件仅限室内') && finalTxt.includes('结尾修正为乙方案'));
  assertAllRequestsWithinLimits(atMinusOne.requests, { contextWindow: 64_000, maxInputTokens: exactThreshold - 1, maxOutputTokens: 1024 });
});

await test('B7-oversized-user-inputs', '本轮输入单独超限（5种情形：极小窗口 / 可拆分全文 / 局部关键词 / 不可拆分整体任务及无分隔单行 / 超长选区）', async () => {
  // 1) 极小输入上限 → 0 次网络请求，明确报错
  setupEnv({ limits: { contextWindow: 32_000, maxInputTokens: 10, maxOutputTokens: 128 } });
  const tiny = await runTurn('你好', () => chatAnswer('不应到达'));
  assert.equal(tiny.requests.length, 0, '极小预算必须 0 次网络请求');
  assert.equal(tiny.terminal.type, 'error');

  // 构造可拆分的超长文章（含标题、首中尾事实、关键词段落、后文修正）
  const sections = [];
  for (let i = 1; i <= 40; i++) {
    const special = i === 1
      ? '开头初始结论是蓝鲸方案。'
      : i === 20
        ? '关键配置：量子校准阈值严格锁定为 9876 赫兹，仅在低温环境生效。'
        : i === 40
          ? '最终修订：推翻蓝鲸方案，统一采用赤狐方案。'
          : `常规章节第 ${i} 节展开论述与实验记录，重复验证各项流程细节与参数。`.repeat(8);
    sections.push(`## 第 ${i} 节 主题${i}\n\n${special}`);
  }
  const longDoc = sections.join('\n\n');
  const tightLimits = { contextWindow: 24_000, maxInputTokens: 9000, maxOutputTokens: 1024 };

  // 2) 可拆分超长粘贴（全文任务）→ 原用户消息完整保留不截断，分批覆盖首中尾并归并作答
  const fullPrompt = `请总结全文核心结论并说明前后变化\n\n${longDoc}`;
  setupEnv({ limits: tightLimits });
  const fullRes = await runTurn(fullPrompt, (body) => {
    const txt = allText(body);
    if (txt.includes('【长文分段分析｜')) {
      return chatAnswer('已汇总全文：采用赤狐方案。');
    }
    const notes = ['段记'];
    if (txt.includes('蓝鲸方案')) notes.push('初用蓝鲸方案');
    if (txt.includes('9876 赫兹')) notes.push('中段9876赫兹低温限定');
    if (txt.includes('赤狐方案')) notes.push('结尾改为赤狐方案');
    return chatAnswer(notes.join('；'));
  });
  assert.equal(fullRes.terminal.type, 'done', fullRes.terminal.message);
  assert(fullRes.requests.length >= 3, `全文超长输入应触发分段+最终请求，实际 ${fullRes.requests.length}`);
  assertAllRequestsWithinLimits(fullRes.requests, tightLimits);
  const fullFinal = allText(fullRes.requests.at(-1));
  assert(fullFinal.includes('初用蓝鲸方案') && fullFinal.includes('中段9876赫兹低温限定') && fullFinal.includes('结尾改为赤狐方案'));
  const savedSession1 = await getSession('qa');
  assert.equal(savedSession1.messages[0].content, fullPrompt, '会话中原超长用户输入必须完整保留不被截断');

  // 3) 可拆分超长粘贴（局部问题带明确关键词）→ 优先提取相关片段附段落位置，无需全文分批（仅 1 次请求！）
  const localPrompt = `请查找「量子校准阈值」的具体数值和限定条件\n\n${longDoc}`;
  setupEnv({ limits: tightLimits });
  const localRes = await runTurn(localPrompt, (body) => {
    const txt = allText(body);
    assert(txt.includes('量子校准阈值严格锁定为 9876 赫兹'), '局部提取必须包含命中段原文');
    assert(/\[第 \d+ 段/.test(txt), '局部提取必须附带段落位置标记');
    return chatAnswer('9876 赫兹，仅限低温环境。');
  });
  assert.equal(localRes.terminal.type, 'done', localRes.terminal.message);
  assert.equal(localRes.requests.length, 1, `局部关键词问题应直接提取片段，不跑全文分批，实际请求数 ${localRes.requests.length}`);
  assertAllRequestsWithinLimits(localRes.requests, tightLimits);
  assert.equal((await getSession('qa')).messages[0].content, localPrompt);

  // 4a) 需整体判断无法可靠拆分（全局精确去重）→ 0 网络请求，明确提示超限，会话原输入完整保留
  const holisticPrompt = `请对以下所有条目做全局精确去重并校验一致性\n\n${longDoc}`;
  setupEnv({ limits: tightLimits });
  const holRes = await runTurn(holisticPrompt, () => chatAnswer('不应发送'));
  assert.equal(holRes.requests.length, 0, '全局精确去重超限时必须 0 次网络请求');
  assert.equal(holRes.terminal.type, 'error');
  assert(/无法可靠拆分|缩小范围|更大上下文窗口/.test(holRes.terminal.message), `提示不够明确: ${holRes.terminal.message}`);
  assert.equal((await getSession('qa')).messages[0].content, holisticPrompt);

  // 4b) 无分隔单行超长块 → 0 网络请求，明确提示超限，会话原输入完整保留
  const blobPrompt = `请分析这串编码\n${'ABCDEF1234567890'.repeat(2500)}`;
  setupEnv({ limits: tightLimits });
  const blobRes = await runTurn(blobPrompt, () => chatAnswer('不应发送'));
  assert.equal(blobRes.requests.length, 0, '无分隔单行超长块必须 0 次网络请求');
  assert.equal(blobRes.terminal.type, 'error');
  assert(/无分隔|分段发送|更大上下文窗口/.test(blobRes.terminal.message), `提示不够明确: ${blobRes.terminal.message}`);
  assert.equal((await getSession('qa')).messages[0].content, blobPrompt);

  // 5) 超长页面选区（stamp.mode === 'selection'）→ 不死循环、不发超限请求、会话原选区保留
  setupEnv({ limits: tightLimits });
  const selRes = await runTurn('总结我选中的这一大段内容', (body) => {
    const txt = allText(body);
    if (txt.includes('【长文分段分析｜')) return chatAnswer('已总结选区：采用赤狐方案。');
    return chatAnswer(txt.includes('赤狐方案') ? '选区尾段改为赤狐方案' : '选区前段记录');
  }, {
    stamp: { title: '选区页', url: 'https://example.invalid/sel', text: longDoc, mode: 'selection', chars: longDoc.length, truncated: false },
  });
  assert.equal(selRes.terminal.type, 'done', selRes.terminal.message);
  assert(selRes.requests.length >= 3);
  assertAllRequestsWithinLimits(selRes.requests, tightLimits);
  assert.equal((await getSession('qa')).messages[0].stamp.text, longDoc, '会话原选区文本必须完整保留');
});

await test('B7-bug-probe-oversized-then-tool', 'P1-4 复测与挑刺：超长输入/选区归并后首轮调 read_chat_reference 及会更新持久化 session 的 import_subtitle 续答均正常且原输入完整保留', async () => {
  const sections = Array.from({ length: 35 }, (_, i) => `## 第 ${i + 1} 节\n\n${'长文本内容段落展开讨论。'.repeat(12)}`);
  const longDoc = sections.join('\n\n');
  const tightLimits = { contextWindow: 24_000, maxInputTokens: 9000, maxOutputTokens: 1024 };

  // 1) 超长输入归并后首轮调用 read_chat_reference（按目录动态解析「参考页1」编号）
  setupEnv({
    limits: tightLimits,
    sessionExtra: {
      messages: [
        { role: 'user', content: '先看下参考页', ts: 100, stamp: { title: '参考页1', url: 'https://example.invalid/ref1', text: '参考页1的对照基准：参数为 42。', mode: 'page' } },
        { role: 'assistant', content: '好的，已记录参考页1。', ts: 200 },
      ],
    },
  });
  const longPrompt1 = `请结合参考页1对比以下长文\n\n${longDoc}`;
  let observedRef1Content = '';
  const res = await runTurn(longPrompt1, (body) => {
    const txt = allText(body);
    const refToolMsg = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'probe_ref1');
    if (refToolMsg) {
      observedRef1Content = refToolMsg.content;
      return chatAnswer('已对比参考页1与长文，参数为 42，完成。');
    }
    if (txt.includes('【长文分段分析｜')) {
      const m = /页面 (\d+)｜参考页1/.exec(txt);
      assert(m, '资料目录中应列出参考页1');
      return chatTool('read_chat_reference', { source: Number(m[1]) }, 'probe_ref1');
    }
    return chatAnswer('长文分段摘要：正常内容。');
  });
  assert.equal(res.terminal.type, 'done', `超长输入首轮调 read_chat_reference 续答失败: ${res.terminal.message}`);
  assert(observedRef1Content.includes('参数为 42'), `续答工具结果必须读到参考页1原文，实际: ${observedRef1Content.slice(0, 160)}`);
  assertAllRequestsWithinLimits(res.requests, tightLimits);
  const sess1 = await getSession('qa');
  assert.equal(sess1.messages.find((m) => m.role === 'user' && m.content.startsWith('请结合参考页1'))?.content, longPrompt1, '持久化会话中的原超长用户输入必须完整无损');

  // 2) 额外挑刺：超长输入归并后，首轮调用会更新持久化 session 的 import_subtitle 工具
  //    验证 round=1 收到 updated session 后仍保持内存摘要覆盖不反弹超预算，且持久化原输入保留、subtitleSource 成功写入
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 707, bvid: BV, title: '挑刺视频', cid: 707, duration: 120, pages: [{ page: 1, cid: 707, duration: 120 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/p14.json' }] } } });
    }
    if (url.hostname === 'qa.hdslb.com') {
      return Response.json({ body: [{ from: 5, to: 115, content: '视频核对事实：实测数值为 99。' }] });
    }
  };
  setupEnv({ limits: tightLimits });
  const longPrompt2 = `请把下面超长讲稿与当前 B 站视频字幕核对一下\n\n${longDoc}`;
  let observedSubContent = '';
  let round1System = '';
  const res2 = await runTurn(longPrompt2, (body) => {
    const txt = allText(body);
    const subToolMsg = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'probe_sub');
    if (subToolMsg) {
      observedSubContent = subToolMsg.content;
      round1System = body.messages[0]?.content ?? '';
      return chatAnswer('核对完成，视频实测数值为 99。');
    }
    if (txt.includes('【长文分段分析｜')) {
      return chatTool('import_subtitle', { scope: 'full' }, 'probe_sub');
    }
    return chatAnswer('讲稿分段摘要：声称数值为 88。');
  }, { pageCtx: { isBili: true, title: '挑刺视频', url: BASE_URL, bili: { bvid: BV, page: 1 } } });
  assert.equal(res2.terminal.type, 'done', `超长输入首轮调 import_subtitle 续答失败: ${res2.terminal.message}`);
  assert(observedSubContent.includes('实测数值为 99'), `续答必须收到字幕原文，实际: ${observedSubContent.slice(0, 160)}`);
  assert(round1System.includes('已缓存 1 条字幕'), '续答轮 system 目录应反映新写入的 subtitleSource');
  assertAllRequestsWithinLimits(res2.requests, tightLimits);
  const sess2 = await getSession('qa');
  assert((await getSubtitleSource('qa'))?.text.includes('实测数值为 99'), '持久化会话应保存新拉取的 subtitleSource（ps.sub.<id>）');
  assert.equal(sess2.messages[0].content, longPrompt2, '更新持久化 session 后，原超长用户输入仍必须完整无损');
});

// ============================================================================
// C. 程序切分、分段理解、合并与回查（8-12）
// ============================================================================

await test('C8-subtitle-boundary-priority', '字幕切点优先级：章节边界 > 正则句末 > 时间戳停顿(>=2s) > 完整字幕兜底，且端到端透传 view_points 与拼接无丢行无重复', async () => {
  // 构造 20 行字幕（批大小约 15 行，回看窗口 earliest = end - floor(15/5) = 12..15）
  const baseRows = Array.from({ length: 20 }, (_, i) => ({
    from: i * 10,
    to: i * 10 + 9, // 默认间隔 1s（<2s）
    content: `字幕行${String(i).padStart(2, '0')}持续讲述未完`,
  }));

  // 场景 1：回看窗口内同时有 章节边界(index 12->13)、句末(index 13->14)、停顿>=2s(index 14->15)
  const r1 = structuredClone(baseRows);
  r1[13].content += '。'; // boundary 14 句末
  r1[14].to = 140; // r1[14].to=140, r1[15].from=150 => 停顿 10s (>=2s) 在 boundary 15
  const s1 = createSubtitleSource({
    url: BASE_URL, bvid: BV, cid: 801, page: 1, title: '切点测试', lang: '中文', durationSec: 250,
    lines: r1,
    chapters: [{ from: 0, title: '第一章' }, { from: 130, title: '第二章' }], // 120 < 130 <= 130 => boundary 13
  });
  const fit15 = (text) => text.split('\n').length <= 15;
  const p1 = readSubtitleSource(s1, {}, fit15);
  assert.equal(p1.returned, 13, `章节边界应高于句末与停顿，期望 13，实际 ${p1.returned}`);

  // 场景 2：无章节，回看窗口内同时有 句末(boundary 13) 和 停顿>=2s(boundary 15)
  const r2 = structuredClone(baseRows);
  r2[12].content += '！'; // boundary 13 句末
  r2[14].to = 140; // boundary 15 停顿 10s
  const s2 = createSubtitleSource({ url: BASE_URL, bvid: BV, cid: 802, page: 1, title: '切点测试', lang: '中文', durationSec: 250, lines: r2 });
  const p2 = readSubtitleSource(s2, {}, fit15);
  assert.equal(p2.returned, 13, `句末应高于时间戳停顿，期望 13，实际 ${p2.returned}`);

  // 场景 3：无章节、无句末，有停顿 >= 2s (boundary 13) 和停顿 1.5s (boundary 15)
  const r3 = structuredClone(baseRows);
  r3[12].to = 127; // r3[13].from = 130 => 停顿 3s (>=2s)
  r3[14].to = 148.5; // r3[15].from = 150 => 停顿 1.5s (<2s)
  const s3 = createSubtitleSource({ url: BASE_URL, bvid: BV, cid: 803, page: 1, title: '切点测试', lang: '中文', durationSec: 250, lines: r3 });
  const p3 = readSubtitleSource(s3, {}, fit15);
  assert.equal(p3.returned, 13, `>=2s 停顿应生效且忽略 <2s 停顿，期望 13，实际 ${p3.returned}`);

  // 场景 4：全无候选点 → 兜底最后一条放得下的完整字幕 (15)
  const s4 = createSubtitleSource({ url: BASE_URL, bvid: BV, cid: 804, page: 1, title: '切点测试', lang: '中文', durationSec: 250, lines: baseRows });
  const p4 = readSubtitleSource(s4, {}, fit15);
  assert.equal(p4.returned, 15, `无切点时应兜底 15，实际 ${p4.returned}`);

  // 完整多批拼接无丢行无重复
  let cur;
  const parts = [];
  do {
    const res = readSubtitleSource(s1, { cursor: cur }, (text) => text.split('\n').length <= 8);
    assert(res.returned > 0);
    parts.push(res.text);
    cur = res.nextCursor;
  } while (cur);
  assert.equal(parts.join('\n'), s1.text, '所有字幕批次拼接后必须与全文完全一致');

  // 端到端：B站 view_points 章节透传到 SessionSubtitleSource.chapters
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 808, bvid: BV, title: '章节透传', cid: 808, duration: 200, pages: [{ page: 1, cid: 808, duration: 200 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({
        code: 0,
        data: {
          view_points: [{ from: 0, to: 100, content: '第一幕' }, { from: 100, to: 200, content: '第二幕' }],
          subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/ch808.json' }] },
        },
      });
    }
    if (url.hostname === 'qa.hdslb.com') return Response.json({ body: r1 });
  };
  setupEnv({ limits: { contextWindow: 64_000, maxInputTokens: 48_000, maxOutputTokens: 1024 } });
  const chRes = await runTurn('总结章节', (_b, i) => i === 0 ? chatTool('import_subtitle', { scope: 'full' }, 'ch_1') : chatAnswer('完成'), {
    pageCtx: { isBili: true, title: '章节透传', url: BASE_URL, bili: { bvid: BV, page: 1 } },
  });
  assert.equal(chRes.terminal.type, 'done');
  const savedSub = await getSubtitleSource('qa');
  assert.equal(savedSub?.chapters?.length, 2, 'B站 view_points 必须解析并保存到 subtitleSource.chapters');
  assert.equal(savedSub.chapters[1].from, 100);
});

await test('C9-article-heading-paragraph-split', '文章优先在标题前切、其次完整段落后切；保留段落位置；单段超长降级句末/字符不死循环', () => {
  const article = [
    '# 第一章 背景',
    '段落A的内容比较简短。',
    '段落B继续补充说明。',
    '段落C进一步解释背景。',
    '## 第二章 核心方案',
    '段落D是第二章第一段。',
    '段落E是第二章第二段。',
  ].join('\n\n');

  // 最多放 5 块时，第 5 块恰好是「## 第二章 核心方案」（index=4，0-based），应在标题前（returned=4）切分！
  const b1 = readArticleSource(article, { sourceKey: 'art1' }, (t) => t.split('\n\n').length <= 5);
  assert.equal(b1.returned, 4, `应在标题前切分，期望 4，实际 ${b1.returned}`);
  assert(!b1.text.includes('## 第二章 核心方案'), '第一批不应带入下一章标题');
  assert(b1.text.includes('[第 2 段｜第一章 背景]'), '应保留原文段落位置和标题标记');

  const b2 = readArticleSource(article, { sourceKey: 'art1', cursor: b1.nextCursor }, (t) => t.split('\n\n').length <= 5);
  assert(b2.text.startsWith('[第 5 段] ## 第二章 核心方案'), `第二批应从第二章标题开始，实际: ${b2.text.slice(0, 40)}`);
  assert.equal(b2.nextCursor, undefined);

  // 单段超长降级句末 + 单句超长降级字符，不死循环且无丢失
  const singleMegaPara = '超长句子甲不含停顿'.repeat(12) + '。' + '超长句子乙不含停顿'.repeat(12) + '。';
  let cur;
  const chunks = [];
  let guard = 0;
  do {
    const r = readArticleSource(singleMegaPara, { sourceKey: 'mega', cursor: cur }, (t) => t.length <= 45);
    assert(r.returned > 0, `超长单段必须正常切分而非卡死: ${r.reason}`);
    assert(r.text.length <= 45);
    chunks.push(r.text.replace(/^\[第 \d+ 段\] /, ''));
    cur = r.nextCursor;
    assert(++guard < 100, '防止死循环');
  } while (cur);
  assert.equal(chunks.join(''), singleMegaPara, '单段降级切分后拼接须无丢字');
});

await test('C10-comments-thread-grouping', '评论按完整记录与楼层关系分批不拆楼；单个超大楼在完整记录间切分；默认不泄露作者昵称', async () => {
  // 构造乱序传入的 3 个楼：楼1(主+1评)、楼2(主+2评)、楼3(主+0评)
  const snapshot = {
    key: 'comments:999:hot',
    kind: 'comments',
    title: '楼层测试',
    url: BASE_URL,
    bvid: BV,
    aid: 999,
    cid: 1,
    page: 1,
    fetchedAt: 100,
    requestedCount: 100,
    readCount: 3,
    scannedCount: 3,
    matchedCount: 3,
    sampled: false,
    truncated: false,
    complete: true,
    coverage: 'ok',
    warnings: [],
    includeAuthor: false,
    records: [
      { id: 'r1', text: '主楼一观点', author: '绝密昵称A', likes: 10 },
      { id: 'r2', text: '主楼二观点', author: '绝密昵称B', likes: 9 },
      { id: 'r1_1', rootId: 'r1', parentId: 'r1', rootText: '主楼一观点', parentText: '主楼一观点', text: '一楼回复一', author: '绝密昵称C', likes: 2 },
      { id: 'r2_1', rootId: 'r2', parentId: 'r2', rootText: '主楼二观点', parentText: '主楼二观点', text: '二楼回复一', author: '绝密昵称D', likes: 1 },
      { id: 'r2_2', rootId: 'r2', parentId: 'r2_1', rootText: '主楼二观点', parentText: '二楼回复一', text: '二楼回复二', author: '绝密昵称E', likes: 1 },
      { id: 'r3', text: '主楼三观点', author: '绝密昵称F', likes: 5 },
    ],
  };

  // 每批最多 4 条记录：楼1(2条) + 楼2(3条)=5 > 4，若直接切 4 条会拆楼2！正确做法是退回到楼2起点，本批只给楼1(2条)！
  const p1 = readVideoFeedbackSource(snapshot, {}, (text) => text.split('\n\n').length <= 4);
  assert.equal(p1.returned, 2, `不得拆楼2，第1批应只返回楼1的 2 条，实际 ${p1.returned}`);
  assert(p1.text.includes('主楼一观点') && p1.text.includes('一楼回复一'));
  assert(!p1.text.includes('主楼二观点'));
  assert(!p1.text.includes('绝密昵称'), '默认不得泄露作者昵称');

  const p2 = readVideoFeedbackSource(snapshot, { cursor: p1.nextCursor }, (text) => text.split('\n\n').length <= 4);
  assert.equal(p2.returned, 4, `第2批应整楼带上楼2(3条)+楼3(1条)=4条，实际 ${p2.returned}`);
  assert(p2.text.includes('主楼二观点') && p2.text.includes('二楼回复一') && p2.text.includes('二楼回复二') && p2.text.includes('主楼三观点'));
  assert.equal(p2.nextCursor, undefined);

  // 单个超大楼（主+4条回复=5条）在最多 3 条预算下，应在完整记录之间切分（3 + 2），不死循环
  const giantThread = {
    ...snapshot,
    fetchedAt: 101,
    records: [
      { id: 'g0', text: '超大主楼', author: '隐藏作者' },
      { id: 'g1', rootId: 'g0', parentId: 'g0', text: '超大回复1', author: '隐藏作者' },
      { id: 'g2', rootId: 'g0', parentId: 'g0', text: '超大回复2', author: '隐藏作者' },
      { id: 'g3', rootId: 'g0', parentId: 'g0', text: '超大回复3', author: '隐藏作者' },
      { id: 'g4', rootId: 'g0', parentId: 'g0', text: '超大回复4', author: '隐藏作者' },
    ],
  };
  const g1 = readVideoFeedbackSource(giantThread, {}, (text) => text.split('\n\n').length <= 3);
  assert.equal(g1.returned, 3);
  const g2 = readVideoFeedbackSource(giantThread, { cursor: g1.nextCursor }, (text) => text.split('\n\n').length <= 3);
  assert.equal(g2.returned, 2);
  assert.equal(g2.nextCursor, undefined);

  // 端到端：read_video_feedback(kind='comments', scope='all') 在小预算下触发 analyzeLongFeedback 按楼层分批理解且不泄露作者名
  const e2eComments = Array.from({ length: 40 }, (_, i) => ({
    rpid_str: `fc_${i + 1}`,
    content: { message: `批评_${String(i + 1).padStart(2, '0')}_${i === 0 ? '前排观点支持甲。' : i === 39 ? '后排反例指出乙问题。' : '观众长篇讨论内容补充。'.repeat(10)}` },
    member: { uname: `严禁泄露作者_${i + 1}` },
    like: 100 - i,
    rcount: 0,
    ctime: 1700000000 + i,
  }));
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 1099, bvid: BV, title: 'C10评论分批', cid: 1099, duration: 120, pages: [{ page: 1, cid: 1099, duration: 120 }] } });
    }
    if (url.pathname === '/x/v2/reply/wbi/main') {
      const pag = JSON.parse(url.searchParams.get('pagination_str') || '{}');
      const off = pag.offset ? Number(pag.offset) : 0;
      const slice = e2eComments.slice(off, off + 20);
      const next = off + 20;
      const end = next >= e2eComments.length;
      return Response.json({ code: 0, data: { cursor: { is_end: end, pagination_reply: { next_offset: end ? '' : String(next) } }, replies: slice } });
    }
  };
  const fbLimits = { contextWindow: 18_000, maxInputTokens: 6920, maxOutputTokens: 1024 };
  setupEnv({ limits: fbLimits });
  const fbRes = await runTurn('汇总全部评论的正反观点', (body, idx) => {
    const txt = allText(body);
    assert(!txt.includes('严禁泄露作者_'), '任何请求均不得默认泄露评论作者昵称');
    if (idx === 0) return chatTool('read_video_feedback', { kind: 'comments', order: 'hot', scope: 'all', count: 100 }, 'fb_all');
    if (body.messages.some((m) => m.tool_call_id === 'fb_all')) {
      assert(txt.includes('支持甲') && txt.includes('乙问题'), '评论分批分析最终请求须覆盖前排与后排观点');
      return chatAnswer('前排支持甲，后排指出乙问题。');
    }
    const notes = ['评论批次笔记'];
    if (txt.includes('支持甲')) notes.push('前排观点支持甲');
    if (txt.includes('乙问题')) notes.push('后排反例指出乙问题');
    return chatAnswer(notes.join('；'));
  }, { pageCtx: { isBili: true, title: 'C10评论分批', url: BASE_URL, bili: { bvid: BV, page: 1 } } });
  assert.equal(fbRes.terminal.type, 'done', fbRes.terminal.message);
  assert(fbRes.requests.length >= 4, `评论分批分析应拆分为多批请求，实际 ${fbRes.requests.length}`);
  assertAllRequestsWithinLimits(fbRes.requests, fbLimits);
});

await test('C11-segmented-plus-reread-and-tail-compaction', '分段覆盖首中尾+限定条件+后文修正 + 模型再发起原文回查工具 + 旧大段工具结果压缩保配对', async () => {
  const limits = { contextWindow: 26_000, maxInputTokens: 13_500, maxOutputTokens: 1024 };
  const subLines = Array.from({ length: 320 }, (_, i) => ({
    from: i * 30,
    to: i * 30 + 25,
    content: `SEG_${String(i).padStart(3, '0')} ${
      i === 0
        ? '首段事实：初步建议采用 A 方案。'
        : i === 160
          ? '中段限定：仅在湿度低于 40% 且关闭缓存时有效，原话校验码 MID_EXACT_160。'
          : i === 319
            ? '尾段修正：撤销 A 方案，最终定稿为 C 方案。'
            : '访谈过程细节讨论与案例分析，包含多项补充记录与时间线索。'.repeat(2)
    }`,
  }));

  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 1100, bvid: BV, title: 'C11测试视频', cid: 1101, duration: 9600, pages: [{ page: 1, cid: 1101, duration: 9600 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/c11.json' }] } } });
    }
    if (url.hostname === 'qa.hdslb.com') return Response.json({ body: subLines });
  };
  setupEnv({
    limits,
    sessionExtra: {
      messages: [
        { role: 'user', content: '之前问的问题', ts: 500 },
        { role: 'assistant', content: '之前的完整回答应当尽量保住。', ts: 600 },
      ],
    },
  });

  const seenSegIds = new Set();
  const res = await runTurn('请总结全片，注意前后修正和限定条件，并核对中段原话', (body, idx) => {
    const txt = allText(body);
    if (idx === 0) return chatTool('import_subtitle', { scope: 'full' }, 'call_full');
    const hasFullResult = body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_full');
    const hasRangeResult = body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_reread');
    if (hasRangeResult) {
      // 第 2 次工具续答：确认最新回查原文到达，且两次工具调用/结果均配对完整
      assert(txt.includes('MID_EXACT_160'), '回查工具必须带回中段原话 MID_EXACT_160');
      assert(body.messages.some((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_full'));
      assert(body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_full'));
      assert(body.messages.some((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_reread'));
      assert(body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_reread'));
      return chatAnswer('已核对中段原话 MID_EXACT_160，最终定稿 C 方案。');
    }
    if (hasFullResult) {
      assert(txt.includes('初步建议采用 A 方案'), '最终前工具结果必须含首段事实');
      assert(txt.includes('湿度低于 40%'), '最终前工具结果必须含中段限定条件');
      assert(txt.includes('最终定稿为 C 方案'), '最终前工具结果必须含尾段修正');
      // 收到分段分析结果后，再发起一次按时间的原文回查工具调用！
      return chatTool('import_subtitle', { scope: 'range', from_sec: 160 * 30, to_sec: 160 * 30 + 25 }, 'call_reread');
    }
    // 分段分析子请求
    for (const m of txt.matchAll(/SEG_(\d{3})/g)) seenSegIds.add(m[1]);
    const notes = ['分段要点'];
    if (txt.includes('初步建议采用 A 方案')) notes.push('首段：初步建议采用 A 方案');
    if (txt.includes('湿度低于 40%')) notes.push('中段限定：湿度低于 40% 且关闭缓存');
    if (txt.includes('最终定稿为 C 方案')) notes.push('尾段修正：撤销 A 方案，最终定稿为 C 方案');
    return chatAnswer(notes.join('；'));
  }, { pageCtx: { isBili: true, title: 'C11测试视频', url: BASE_URL, bili: { bvid: BV, page: 1 } } });

  assert.equal(res.terminal.type, 'done', res.terminal.message);
  assert.equal(seenSegIds.size, 320, `分段分析必须覆盖全部 320 条字幕，实际覆盖 ${seenSegIds.size}`);
  assert(res.terminal.full.includes('MID_EXACT_160'), '主循环必须继续回喂原文并正常完成最终作答');
  assertAllRequestsWithinLimits(res.requests, limits);

  // 额外专门验证：旧大段工具原文在后续工具续答超预算时被压缩为回查占位，同时保住最新工具结果与配对
  const tightTailLimits = { contextWindow: 18_000, maxInputTokens: 7800, maxOutputTokens: 1024 };
  const mediumPage1 = Array.from({ length: 14 }, (_, i) => `第一页长正文段${i}：` + '详细技术阐述记录内容。'.repeat(18)).join('\n\n');
  const mediumPage2 = Array.from({ length: 14 }, (_, i) => `第二页长正文段${i}：` + '对照补充实证案例描述。'.repeat(18)).join('\n\n');
  setupEnv({
    limits: tightTailLimits,
    sessionExtra: {
      messages: [
        { role: 'user', content: '看第一页', ts: 100, stamp: { title: '页一', url: 'https://example.invalid/p1', text: mediumPage1, mode: 'page' } },
        { role: 'assistant', content: '已看页一。', ts: 200 },
        { role: 'user', content: '看第二页', ts: 300, stamp: { title: '页二', url: 'https://example.invalid/p2', text: mediumPage2, mode: 'page' } },
        { role: 'assistant', content: '已看页二。', ts: 400 },
      ],
    },
  });
  let page1SrcIdx;
  let page2SrcIdx;
  let observedT1 = '';
  let observedT2 = '';
  const compactRes = await runTurn('分别回查两页并对比', (body, idx) => {
    if (idx === 0) {
      const sys = allText(body);
      page1SrcIdx = Number(/页面 (\d+)｜页一/.exec(sys)[1]);
      page2SrcIdx = Number(/页面 (\d+)｜页二/.exec(sys)[1]);
      return chatTool('read_chat_reference', { source: page2SrcIdx }, 'ref_p2');
    }
    if (idx === 1) return chatTool('read_chat_reference', { source: page1SrcIdx }, 'ref_p1');
    observedT1 = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'ref_p2')?.content ?? '';
    observedT2 = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'ref_p1')?.content ?? '';
    return chatAnswer('对比完成');
  });
  assert.equal(compactRes.terminal.type, 'done', compactRes.terminal.message);
  assert(observedT1.includes('原文已保存在资料中，需要时按相同条件回查'), `旧大段工具结果在超预算时应压缩为回查占位，实际: ${observedT1.slice(0, 120)}`);
  assert(observedT2.includes('第一页长正文段0'), `最新回查工具结果原文必须完整保留，实际: ${observedT2.slice(0, 120)}`);
  assertAllRequestsWithinLimits(compactRes.requests, tightTailLimits);

  // 额外验证：read_chat_reference(scope='full') 长文分段分析后再发起按关键词原文回查
  const artSections = Array.from({ length: 30 }, (_, i) =>
    `## 第 ${i + 1} 章\n\n${i === 0 ? '首章提出草案一。' : i === 15 ? '中章保留限定口令 ART_EXACT_15。' : i === 29 ? '终章定稿为草案二。' : '长网页各章节详细背景与技术数据讨论。'.repeat(12)}`
  ).join('\n\n');
  const artLimits = { contextWindow: 24_000, maxInputTokens: 9000, maxOutputTokens: 1024 };
  setupEnv({
    limits: artLimits,
    sessionExtra: {
      messages: [
        { role: 'user', content: '看这篇长文章', ts: 100, stamp: { title: '超长架构文档', url: 'https://example.invalid/arch', text: artSections, mode: 'page' } },
        { role: 'assistant', content: '已记录该文章。', ts: 200 },
      ],
    },
  });
  let archSrcIdx = 1;
  const artRes = await runTurn('全文总结超长架构文档，并回查口令原话', (body, idx) => {
    const txt = allText(body);
    if (idx === 0) {
      archSrcIdx = Number(/页面 (\d+)｜超长架构文档/.exec(txt)[1]);
      return chatTool('read_chat_reference', { source: archSrcIdx, scope: 'full' }, 'art_full');
    }
    if (body.messages.some((m) => m.tool_call_id === 'art_kw')) {
      assert(txt.includes('ART_EXACT_15'), '按关键词回查文章必须拿到原话 ART_EXACT_15');
      return chatAnswer('定稿草案二，口令 ART_EXACT_15。');
    }
    if (body.messages.some((m) => m.tool_call_id === 'art_full')) {
      assert(txt.includes('草案一') && txt.includes('草案二'), '长文分段分析必须带回首尾修正');
      return chatTool('read_chat_reference', { source: archSrcIdx, keyword: 'ART_EXACT_15' }, 'art_kw');
    }
    const notes = ['章记'];
    if (txt.includes('草案一')) notes.push('首章草案一');
    if (txt.includes('草案二')) notes.push('终章草案二');
    return chatAnswer(notes.join('；'));
  });
  assert.equal(artRes.terminal.type, 'done', artRes.terminal.message);
  assert(artRes.terminal.full.includes('ART_EXACT_15'));
  assertAllRequestsWithinLimits(artRes.requests, artLimits);
});

await test('C12-segment-failure-and-length-truncation', '分段中途报错或 finish_reason=length：不混入失败/截断笔记，明确报告已处理条数/总量及覆盖范围', async () => {
  const limits = { contextWindow: 26_000, maxInputTokens: 13_500, maxOutputTokens: 1024 };
  const subLines = Array.from({ length: 300 }, (_, i) => ({
    from: i * 20,
    to: i * 20 + 18,
    content: `FAIL_${String(i).padStart(3, '0')} ${'测试分段中途故障的字幕原文内容。'.repeat(3)}`,
  }));
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 1200, bvid: BV, title: '故障视频', cid: 1201, duration: 6000, pages: [{ page: 1, cid: 1201, duration: 6000 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/c12.json' }] } } });
    }
    if (url.hostname === 'qa.hdslb.com') return Response.json({ body: subLines });
  };
  const pageCtx = { isBili: true, title: '故障视频', url: BASE_URL, bili: { bvid: BV, page: 1 } };

  // 情形 A：第 2 批 HTTP 500 报错
  setupEnv({ limits });
  let subCalls = 0;
  const errRes = await runTurn('总结全片', (body, idx) => {
    if (idx === 0) return chatTool('import_subtitle', { scope: 'full' }, 'f_err');
    if (body.messages.some((m) => m.tool_call_id === 'f_err')) return chatAnswer('已据实报告覆盖范围');
    subCalls++;
    if (subCalls === 2) return new Response(JSON.stringify({ error: { message: 'upstream 500 boom' } }), { status: 500 });
    return chatAnswer('第一批有效证据');
  }, { pageCtx });
  assert.equal(errRes.terminal.type, 'done');
  const errTool = errRes.requests.at(-1).body.messages.find((m) => m.tool_call_id === 'f_err').content;
  assert(errTool.includes('第一批有效证据'));
  assert(/已处理 \d+ \/ 300 条字幕/.test(errTool), `未报告已处理/总量: ${errTool}`);
  assert(/已覆盖 \d+:\d{2}–\d+:\d{2}/.test(errTool), `未报告覆盖时间范围: ${errTool}`);
  assertAllRequestsWithinLimits(errRes.requests, limits);

  // 情形 B：第 2 批 finish_reason === 'length'
  setupEnv({ limits });
  subCalls = 0;
  const lenRes = await runTurn('总结全片', (body, idx) => {
    if (idx === 0) return chatTool('import_subtitle', { scope: 'full' }, 'f_len');
    if (body.messages.some((m) => m.tool_call_id === 'f_len')) return chatAnswer('已据实报告截断范围');
    subCalls++;
    if (subCalls === 2) return chatAnswer('这是被截断的不可信半截笔记', 'length');
    return chatAnswer('第一批完整笔记');
  }, { pageCtx });
  assert.equal(lenRes.terminal.type, 'done');
  const lenTool = lenRes.requests.at(-1).body.messages.find((m) => m.tool_call_id === 'f_len').content;
  assert(lenTool.includes('第一批完整笔记'));
  assert(!lenTool.includes('这是被截断的不可信半截笔记'), '被截断的笔记绝不得混入已确认证据');
  assert(/已处理 \d+ \/ 300 条字幕/.test(lenTool));
  assert(/已覆盖 \d+:\d{2}–\d+:\d{2}/.test(lenTool));
  assertAllRequestsWithinLimits(lenRes.requests, limits);
});

// ============================================================================
// D. 问答与资料分离、旧缓存重取、分 P、分页与编辑重生成（13-16）
// ============================================================================

await test('D13-separation-reread-and-priority', '无关话题不重发旧字幕/旧网页/旧弹幕评论，回到原话题按目录回查，紧张时先移出可回查资料保最近完整问答', async () => {
  const bigLimits = { contextWindow: 120_000, maxInputTokens: 90_000, maxOutputTokens: 2048 };
  const articleA = '旧网页A核心事实：北极星代码为 NORTH_991。'.repeat(20);
  const subLines = [{ from: 5, to: 10, content: '旧字幕原话：SUB_TOKEN_772。' }];
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 1300, bvid: BV, title: 'D13视频', cid: 1301, duration: 120, pages: [{ page: 1, cid: 1301, duration: 120 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/d13.json' }] } } });
    }
    if (url.hostname === 'qa.hdslb.com') return Response.json({ body: subLines });
    if (url.pathname === '/x/v2/reply/wbi/main') {
      return Response.json({ code: 0, data: { cursor: { is_end: true }, replies: [{ rpid_str: '9001', content: { message: '旧评论原话：CMT_TOKEN_883' }, like: 5 }] } });
    }
  };
  setupEnv({ limits: bigLimits });

  // 1) 在网页 A 提问
  await runTurn('记住网页A', () => chatAnswer('已了解网页A。'), {
    pageCtx: { isBili: false, title: '网页A', url: 'https://example.invalid/pageA' },
    stamp: { title: '网页A', url: 'https://example.invalid/pageA', text: articleA, mode: 'page' },
  });
  // 2) 在 B 站拉字幕与评论
  const biliCtx = { isBili: true, title: 'D13视频', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  await runTurn('读字幕', (_b, i) => i === 0 ? chatTool('import_subtitle', { scope: 'full' }, 'd13_s') : chatAnswer('已读字幕。'), { pageCtx: biliCtx });
  await runTurn('读评论', (_b, i) => i === 0 ? chatTool('read_video_feedback', { kind: 'comments', order: 'mixed', count: 100 }, 'd13_c') : chatAnswer('已读评论。'), { pageCtx: biliCtx });

  // 3) 插入无关问题（切到一个空白页）→ 保留最近完整问答，旧字幕/旧网页A/旧评论正文均不自动重发！
  const unrelated = await runTurn('地球到月球多远？', () => chatAnswer('约 38 万公里。'), {
    pageCtx: { isBili: false, title: '空白页', url: 'https://example.invalid/blank' },
    stamp: { title: '空白页', url: 'https://example.invalid/blank', text: '', mode: 'failed' },
  });
  const unrelatedReq = allText(unrelated.requests[0].body);
  assert(unrelatedReq.includes('已读评论。'), '应保留最近完整问答');
  assert(!unrelatedReq.includes('NORTH_991'), '旧网页A正文不得自动重发');
  assert(!unrelatedReq.includes('SUB_TOKEN_772'), '旧字幕原文不得自动重发');
  assert(!unrelatedReq.includes('CMT_TOKEN_883'), '旧评论原文不得自动重发');
  assert(unrelatedReq.includes('【资料目录】'), '应提供资料目录供按需回查');

  // 4) 回到原话题 → 按目录通过 read_chat_reference 回查网页A
  const rereadPage = await runTurn('回到网页A，北极星代码是什么？', (body, i) => {
    if (i === 0) {
      const m = /页面 (\d+)｜网页A/.exec(allText(body));
      assert(m, '目录中应有网页A编号');
      return chatTool('read_chat_reference', { source: Number(m[1]) }, 'd13_refA');
    }
    assert(allText(body).includes('NORTH_991'), 'read_chat_reference 应成功回查网页A原文');
    return chatAnswer('NORTH_991');
  }, { pageCtx: { isBili: false, title: '空白页', url: 'https://example.invalid/blank' } });
  assert.equal(rereadPage.terminal.type, 'done');

  // 5) 空间紧张时：当前普通网页正文过大时先移出可回查的页面正文，保住最近完整问答！
  const hugeCurPage = '当前大网页可回查正文。'.repeat(2000);
  const tightPageLimits = { contextWindow: 16_000, maxInputTokens: 6500, maxOutputTokens: 1024 };
  setupEnv({
    limits: tightPageLimits,
    sessionExtra: {
      messages: [
        { role: 'user', content: '很老的问题 OLD_Q_DROP ' + '填充'.repeat(800), ts: 10 },
        { role: 'assistant', content: '很老的回答 OLD_A_DROP', ts: 20 },
        { role: 'user', content: '最近问题 KEEP_RECENT_Q', ts: 30 },
        { role: 'assistant', content: '最近回答 KEEP_RECENT_A', ts: 40 },
      ],
    },
  });
  const tightRes = await runTurn('继续刚才的话题', () => chatAnswer('好的'), {
    pageCtx: { isBili: false, title: '超大当前页', url: 'https://example.invalid/huge' },
    stamp: { title: '超大当前页', url: 'https://example.invalid/huge', text: hugeCurPage, mode: 'page' },
  });
  assert.equal(tightRes.terminal.type, 'done');
  const tightTxt = allText(tightRes.requests[0].body);
  assert(tightTxt.includes('KEEP_RECENT_Q') && tightTxt.includes('KEEP_RECENT_A'), '空间紧张时必须保住最近完整问答');
  assert(!tightTxt.includes('当前大网页可回查正文。'), '空间紧张时应先移出可回查的当前页面正文');
  assert(!tightTxt.includes('OLD_Q_DROP') && !tightTxt.includes('OLD_A_DROP'), '更旧问答按整组移除');
  assertAllRequestsWithinLimits(tightRes.requests, tightPageLimits);
});

await test('D14-edit-old-turn-branch-isolation', '编辑旧问题并重生成：编辑第2轮清除失效分支 videoFeedback 保留第1轮 subtitleSource；编辑第1轮清除全部后续与两类资料', async () => {
  const bigLimits = { contextWindow: 120_000, maxInputTokens: 90_000, maxOutputTokens: 2048 };
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 1400, bvid: BV, title: 'D14分支视频', cid: 1401, duration: 120, pages: [{ page: 1, cid: 1401, duration: 120 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/d14.json' }] } } });
    }
    if (url.hostname === 'qa.hdslb.com') {
      return Response.json({ body: [{ from: 10, to: 110, content: '第一轮字幕内容 D14_SUB' }] });
    }
    if (url.pathname === '/x/v2/reply/wbi/main') {
      return Response.json({ code: 0, data: { cursor: { is_end: true }, replies: [{ rpid_str: '14001', content: { message: '第二轮评论内容 D14_CMT' }, like: 3 }] } });
    }
  };
  setupEnv({ limits: bigLimits });
  const biliCtx = { isBili: true, title: 'D14分支视频', url: BASE_URL, bili: { bvid: BV, page: 1 } };

  // 第 1 轮：拉 subtitleSource
  const r1 = await runTurn('第一轮看视频字幕', (_b, i) => i === 0 ? chatTool('import_subtitle', { scope: 'full' }, 'd14_1') : chatAnswer('第一轮答复完毕'), { pageCtx: biliCtx });
  assert.equal(r1.terminal.type, 'done');
  assert(await getSubtitleSource('qa'), '第1轮后应有 subtitleSource（ps.sub.<id>）');
  await new Promise((r) => setTimeout(r, 15)); // 确保第 2 轮真实时间戳晚于第 1 轮 subtitleSource.fetchedAt

  // 第 2 轮：拉 videoFeedback
  const r2 = await runTurn('第二轮看评论区', (_b, i) => i === 0 ? chatTool('read_video_feedback', { kind: 'comments', order: 'mixed', count: 100 }, 'd14_2') : chatAnswer('第二轮答复完毕'), { pageCtx: biliCtx });
  assert.equal(r2.terminal.type, 'done');
  assert(await getSubtitleSource('qa') && (await getSessionFeedback('qa')).length === 1,
    '第2轮后字幕与一份弹幕快照均应已落盘（ps.sub./ps.fb.）');

  // 编辑第 2 轮问题（index = 2）并重生成
  const edit2 = await runTurn('改写第二轮：只谈字幕主题不看评论', () => chatAnswer('改写第二轮新答复'), { pageCtx: biliCtx, editIndex: 2 });
  assert.equal(edit2.terminal.type, 'done');
  const edit2Txt = allText(edit2.requests[0].body);
  assert(edit2Txt.includes('已缓存 1 条字幕'), '编辑第2轮后，第1轮有效分支的 subtitleSource 应保留在目录中');
  assert(!edit2Txt.includes('D14_SUB'), '保留的 subtitleSource 不得自动重发正文');
  assert(!edit2Txt.includes('视频评论'), '第2轮失效分支拉取的 videoFeedback 不得进入新请求目录');
  assert(!edit2Txt.includes('第二轮看评论区') && !edit2Txt.includes('第二轮答复完毕'), '第2轮旧问答应被替换');
  assert(await getSubtitleSource('qa'), '持久化会话应保留第1轮 subtitleSource（ps.sub.<id>）');
  assert.equal((await getSessionFeedback('qa')).length, 0, '持久化会话应清除第2轮失效 videoFeedback（ps.fb.<id> 已清）');

  // 重新拉一次第 2 轮 videoFeedback，然后编辑第 1 轮问题（index = 0）并重生成
  await runTurn('第三轮再看评论', (_b, i) => i === 0 ? chatTool('read_video_feedback', { kind: 'comments', order: 'mixed', count: 100 }, 'd14_3') : chatAnswer('第三轮答复'), { pageCtx: biliCtx });
  assert((await getSessionFeedback('qa')).length === 1);

  // 确认第 1 轮 user message 的 ts <= subtitleSource.fetchedAt（真实情况下 user 先发消息再调工具）
  const sBeforeEdit1 = await getSession('qa');
  const subBeforeEdit1 = await getSubtitleSource('qa');
  assert(sBeforeEdit1.messages[0].ts <= subBeforeEdit1.fetchedAt,
    `前提校验：第1轮消息ts(${sBeforeEdit1.messages[0].ts})应 <= subtitleSource.fetchedAt(${subBeforeEdit1.fetchedAt})`);

  const edit1 = await runTurn('重写第一轮：改聊别的话题', () => chatAnswer('全新第一轮答复'), {
    pageCtx: { isBili: false, title: '普通页', url: 'https://example.invalid/new' },
    editIndex: 0,
  });
  assert.equal(edit1.terminal.type, 'done');
  const edit1Txt = allText(edit1.requests[0].body);
  assert(!edit1Txt.includes('已缓存 1 条字幕'), '编辑第1轮后，第1轮拉取的 subtitleSource 必须清除');
  assert(!edit1Txt.includes('视频评论'), '编辑第1轮后，后续拉取的 videoFeedback 必须清除');
  assert(!edit1Txt.includes('第一轮答复完毕') && !edit1Txt.includes('改写第二轮'), '后续全部问答必须清除');
  const sAfterEdit1 = await getSession('qa');
  assert.equal(await getSubtitleSource('qa'), undefined);
  assert.equal(localStore.get('ps.fb.qa'), undefined);
  assert.equal(sAfterEdit1.messages.length, 2);
});

await test('D15-legacy-truncated-subtitle-refetch', '旧截断字幕缓存重取：重取成功覆盖尾段；重取失败在大窗口和小窗口全文下均应说明失败原因、已覆盖范围与缺失范围', async () => {
  const fullLines = Array.from({ length: 500 }, (_, i) => ({
    from: i * 10,
    to: i * 10 + 9,
    content: `LEG_${String(i).padStart(3, '0')} ${i === 499 ? '尾段绝密结论 LEG_TAIL_499' : '旧版本被截断前的常规字幕内容填充文字。'.repeat(2)}`,
  }));
  const fullSource = createSubtitleSource({ url: BASE_URL, bvid: BV, cid: 1501, page: 1, title: '旧缓存视频', lang: '中文', durationSec: 5000, lines: fullLines });
  assert(fullSource.text.length > 25_000);
  const legacyTruncated = {
    url: BASE_URL,
    bvid: BV,
    cid: 1501,
    page: 1,
    title: '旧缓存视频',
    lang: '中文',
    durationSec: 5000,
    text: fullSource.text.slice(0, 20_000),
    lines: fullSource.text.slice(0, 20_000).split('\n').length,
    chars: fullSource.text.length,
    truncated: true,
    fetchedAt: 500,
  };
  const biliCtx = { isBili: true, title: '旧缓存视频', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const bigLimits = { contextWindow: 150_000, maxInputTokens: 120_000, maxOutputTokens: 2048 };

  // 1) 重取成功 → 替换旧缓存并覆盖尾段
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 1500, bvid: BV, title: '旧缓存视频', cid: 1501, duration: 5000, pages: [{ page: 1, cid: 1501, duration: 5000 }] } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/d15.json' }] } } });
    }
    if (url.hostname === 'qa.hdslb.com') return Response.json({ body: fullLines });
  };
  setupEnv({ limits: bigLimits, sessionExtra: { subtitleSource: structuredClone(legacyTruncated) } });
  const okRefetch = await runTurn('查最后结尾讲了什么？', (body, idx) => {
    if (idx === 0) return chatTool('import_subtitle', { scope: 'range', from_sec: 4980, to_sec: 5000 }, 'd15_ok');
    assert(allText(body).includes('LEG_TAIL_499'), '重取成功后应覆盖尾段');
    return chatAnswer('结尾是 LEG_TAIL_499');
  }, { pageCtx: biliCtx });
  assert.equal(okRefetch.terminal.type, 'done');
  assert.equal((await getSubtitleSource('qa'))?.truncated, false, '重取成功后字幕缓存 truncated 应更新为 false（ps.sub.<id>）');

  // 2) 重取失败（大窗口查后续/全文）→ 说明失败原因 + 旧缓存覆盖范围与缺失范围
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: -412, message: '请求被拦截风控_ERR412' });
    }
  };
  setupEnv({ limits: bigLimits, sessionExtra: { subtitleSource: structuredClone(legacyTruncated) } });
  let failBigToolContent = '';
  const failBig = await runTurn('总结全片', (body, idx) => {
    if (idx === 0) return chatTool('import_subtitle', { scope: 'full' }, 'd15_fail_big');
    failBigToolContent = body.messages.find((m) => m.tool_call_id === 'd15_fail_big')?.content ?? '';
    return chatAnswer('重取失败，仅参考旧缓存。');
  }, { pageCtx: biliCtx });
  assert.equal(failBig.terminal.type, 'done');
  assert(failBigToolContent.includes('请求被拦截风控_ERR412'), `大窗口重取失败应包含失败原因，实际: ${failBigToolContent.slice(0, 200)}`);
  assert(/旧缓存仅覆盖 \d+:\d{2}–\d+:\d{2}/.test(failBigToolContent), '大窗口应说明旧缓存覆盖范围');
  assert(/之后缺失/.test(failBigToolContent), '大窗口应说明缺失范围');
});

await test('D15-bug-probe-small-window-refetch-fail', 'P1-3 复测与挑刺：旧截断缓存重取失败 + 小窗口全文分段成功/中途再失败时均保留重取失败原因与覆盖/缺失范围', async () => {
  const fullLines = Array.from({ length: 500 }, (_, i) => ({
    from: i * 10,
    to: i * 10 + 9,
    content: `LEG_${String(i).padStart(3, '0')} ${'旧版本被截断前的常规字幕内容填充文字。'.repeat(2)}`,
  }));
  const fullSource = createSubtitleSource({ url: BASE_URL, bvid: BV, cid: 1502, page: 1, title: '旧缓存小窗视频', lang: '中文', durationSec: 5000, lines: fullLines });
  const legacyTruncated = {
    url: BASE_URL, bvid: BV, cid: 1502, page: 1, title: '旧缓存小窗视频', lang: '中文', durationSec: 5000,
    text: fullSource.text.slice(0, 20_000), lines: fullSource.text.slice(0, 20_000).split('\n').length,
    chars: fullSource.text.length, truncated: true, fetchedAt: 500,
  };
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') return Response.json({ code: -412, message: '请求被拦截风控_ERR412' });
  };
  const smallLimits = { contextWindow: 20_000, maxInputTokens: 10_000, maxOutputTokens: 1024 };

  // 1) 重取失败 + 小窗口全文分段正常完成
  setupEnv({ limits: smallLimits, sessionExtra: { subtitleSource: structuredClone(legacyTruncated) } });
  let failSmallToolContent = '';
  const failSmall = await runTurn('总结全片', (body, idx) => {
    if (idx === 0) return chatTool('import_subtitle', { scope: 'full' }, 'd15_fail_small');
    const found = body.messages.find((m) => m.tool_call_id === 'd15_fail_small');
    if (found) {
      failSmallToolContent = found.content;
      return chatAnswer('已汇报小窗口重取失败原因与覆盖范围。');
    }
    return chatAnswer('旧缓存分段摘要');
  }, { pageCtx: { isBili: true, title: '旧缓存小窗视频', url: BASE_URL, bili: { bvid: BV, page: 1 } } });
  assert.equal(failSmall.terminal.type, 'done');
  assert(/旧缓存仅覆盖 \d+:\d{2}–\d+:\d{2}/.test(failSmallToolContent), '小窗口重取失败应说明覆盖范围');
  assert(/之后缺失/.test(failSmallToolContent), '小窗口重取失败应说明缺失范围');
  assert(
    failSmallToolContent.includes('请求被拦截风控_ERR412'),
    `小窗口触发 analyzeLongSubtitle 分段分析时丢失了重取失败原因！实际工具回执前缀: ${failSmallToolContent.slice(0, 240)}`,
  );
  assertAllRequestsWithinLimits(failSmall.requests, smallLimits);

  // 2) 额外挑刺：重取失败 + 小窗口分段分析中途第 2 段再报错（HTTP 500），两者信息均应保留
  setupEnv({ limits: smallLimits, sessionExtra: { subtitleSource: structuredClone(legacyTruncated) } });
  let segCount = 0;
  let doubleFailToolContent = '';
  const doubleFail = await runTurn('总结全片', (body, idx) => {
    if (idx === 0) return chatTool('import_subtitle', { scope: 'full' }, 'd15_double_fail');
    const found = body.messages.find((m) => m.tool_call_id === 'd15_double_fail');
    if (found) {
      doubleFailToolContent = found.content;
      return chatAnswer('已完整说明双重失败与已处理范围。');
    }
    segCount++;
    if (segCount === 2) return new Response(JSON.stringify({ error: { message: 'seg2_boom_500' } }), { status: 500 });
    return chatAnswer('旧缓存首段有效摘要');
  }, { pageCtx: { isBili: true, title: '旧缓存小窗视频', url: BASE_URL, bili: { bvid: BV, page: 1 } } });
  assert.equal(doubleFail.terminal.type, 'done');
  assert(doubleFailToolContent.includes('请求被拦截风控_ERR412'), `分段中途失败时丢了重取失败原因: ${doubleFailToolContent.slice(0, 240)}`);
  assert(/旧缓存仅覆盖 \d+:\d{2}–\d+:\d{2}/.test(doubleFailToolContent) && /之后缺失/.test(doubleFailToolContent), '分段中途失败时应保留旧缓存覆盖与缺失范围');
  assert(doubleFailToolContent.includes('seg2_boom_500') && /已处理 \d+ \/ \d+ 条字幕/.test(doubleFailToolContent), '分段中途失败时应同时报告分段故障与已处理条数');
  assertAllRequestsWithinLimits(doubleFail.requests, smallLimits);
});

await test('D16-part-switch-and-feedback-pagination', '切换分P不混入旧分P字幕/弹幕；评论 append=true / cursor / rootId / 默认隐去作者与 includeAuthor=true', async () => {
  // 准备多 P 视频 + 120 条评论（每页 20 条）+ 楼中楼
  const allHot = Array.from({ length: 60 }, (_, i) => ({
    rpid_str: `h_${i + 1}`,
    content: { message: `热门评论_${String(i + 1).padStart(3, '0')}_详细观点阐述内容填充。` },
    member: { uname: `热评作者_${i + 1}` },
    like: 1000 - i,
    rcount: i === 55 ? 5 : 0,
    ctime: 1700000000 + i,
  }));
  const allTime = Array.from({ length: 60 }, (_, i) => ({
    rpid_str: `t_${i + 1}`,
    content: { message: `近期评论_${String(i + 1).padStart(3, '0')}_最新回复补充内容填充。` },
    member: { uname: `新评作者_${i + 1}` },
    like: 10,
    rcount: 0,
    ctime: 1700010000 + i,
  }));

  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({
        code: 0,
        data: {
          aid: 1600,
          bvid: BV,
          title: '多P分页测试视频',
          cid: 1601,
          duration: 300,
          pages: [
            { page: 1, cid: 1601, duration: 150 },
            { page: 2, cid: 1602, duration: 150 },
          ],
        },
      });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      const cid = Number(url.searchParams.get('cid'));
      return Response.json({
        code: 0,
        data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: `https://qa.hdslb.com/p_${cid}.json` }] } },
      });
    }
    if (url.hostname === 'qa.hdslb.com') {
      const cid = url.pathname.includes('1602') ? 1602 : 1601;
      return Response.json({
        body: [{ from: 5, to: 140, content: cid === 1602 ? 'P2_ONLY_SUBTITLE' : 'P1_ONLY_SUBTITLE' }],
      });
    }
    if (url.pathname === '/x/v2/dm/wbi/web/seg.so') {
      const oid = Number(url.searchParams.get('oid'));
      const text = oid === 1602 ? 'P2_ONLY_DANMAKU' : 'P1_ONLY_DANMAKU';
      return new Response(encodeDanmakuEntries([{ id: oid, progressMs: 20_000, text }]));
    }
    if (url.pathname === '/x/v2/reply/wbi/main') {
      const mode = url.searchParams.get('mode'); // 3=hot, 2=time
      const pag = JSON.parse(url.searchParams.get('pagination_str') || '{}');
      const offsetNum = pag.offset ? Number(pag.offset) : 0;
      const pool = mode === '3' ? allHot : allTime;
      const slice = pool.slice(offsetNum, offsetNum + 20);
      const next = offsetNum + 20;
      const isEnd = next >= pool.length;
      return Response.json({
        code: 0,
        data: {
          cursor: { is_end: isEnd, pagination_reply: { next_offset: isEnd ? '' : String(next) } },
          replies: slice,
        },
      });
    }
    if (url.pathname === '/x/v2/reply/reply') {
      const root = url.searchParams.get('root');
      return Response.json({
        code: 0,
        data: {
          page: { count: 2 },
          replies: [
            { rpid_str: `${root}_rep1`, root_str: root, parent_str: root, content: { message: `楼中楼专属回复_${root}_A` }, member: { uname: '楼中楼作者甲' }, like: 8, ctime: 1700020001 },
            { rpid_str: `${root}_rep2`, root_str: root, parent_str: `${root}_rep1`, content: { message: `楼中楼专属回复_${root}_B` }, member: { uname: '楼中楼作者乙' }, like: 4, ctime: 1700020002 },
          ],
        },
      });
    }
  };

  // 1) 切分 P（P1 -> P2）：字幕与弹幕严格按当前分 P 的 cid，不混入旧分 P
  const bigLimits = { contextWindow: 120_000, maxInputTokens: 90_000, maxOutputTokens: 2048 };
  setupEnv({ limits: bigLimits });
  const p1Ctx = { isBili: true, title: '多P分页测试视频', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const p2Ctx = { isBili: true, title: '多P分页测试视频', url: `${BASE_URL}?p=2`, bili: { bvid: BV, page: 2 } };

  await runTurn('读 P1 字幕', (_b, i) => i === 0 ? chatTool('import_subtitle', { scope: 'full' }, 'p1_s') : chatAnswer('P1字幕'), { pageCtx: p1Ctx });
  // 路 D 后不带局部参数的 scope=all 是整体读取入口；本用例验证分 P 隔离，改带时间范围的等价局部调用
  await runTurn('读 P1 弹幕', (_b, i) => i === 0 ? chatTool('read_video_feedback', { kind: 'danmaku', scope: 'all', startSec: 0, endSec: 150 }, 'p1_d') : chatAnswer('P1弹幕'), { pageCtx: p1Ctx });

  const p2Sub = await runTurn('切到 P2 读字幕', (b, i) => {
    if (i === 0) return chatTool('import_subtitle', { scope: 'full' }, 'p2_s');
    const txt = allText(b);
    assert(txt.includes('P2_ONLY_SUBTITLE') && !txt.includes('P1_ONLY_SUBTITLE'), 'P2 字幕不得混入 P1');
    return chatAnswer('P2字幕');
  }, { pageCtx: p2Ctx });
  assert.equal(p2Sub.terminal.type, 'done');

  const p2Dm = await runTurn('切到 P2 读弹幕', (b, i) => {
    if (i === 0) return chatTool('read_video_feedback', { kind: 'danmaku', scope: 'all', startSec: 0, endSec: 150 }, 'p2_d');
    const txt = allText(b);
    assert(txt.includes('P2_ONLY_DANMAKU') && !txt.includes('P1_ONLY_DANMAKU'), 'P2 弹幕不得混入 P1');
    return chatAnswer('P2弹幕');
  }, { pageCtx: p2Ctx });
  assert.equal(p2Dm.terminal.type, 'done');

  // 2) 评论分页（默认不回传作者，includeAuthor=true 回传，cursor 续读同批，append=true 续读下一批，rootId 读楼中楼）
  // 先测大窗口下完整能力
  const cmtTurn = await runTurn('查评论并展开楼中楼和作者', (b, idx) => {
    if (idx === 0) return chatTool('read_video_feedback', { kind: 'comments', order: 'hot', count: 100 }, 'c_first');
    if (idx === 1) {
      const t = b.messages.find((m) => m.tool_call_id === 'c_first').content;
      assert(t.includes('热门评论_001') && t.includes('热门评论_056'), '大窗口首次应读到前60条热评');
      assert(!t.includes('热评作者_'), '默认绝不可回传作者名');
      return chatTool('read_video_feedback', { kind: 'comments', rootId: 'h_56', includeAuthor: true }, 'c_thread');
    }
    const t = b.messages.find((m) => m.tool_call_id === 'c_thread').content;
    assert(t.includes('楼中楼专属回复_h_56_A') && t.includes('楼中楼专属回复_h_56_B'), '大窗口 rootId 应带回楼中楼回复');
    assert(t.includes('楼中楼作者甲'), 'includeAuthor: true 后应回传作者名');
    return chatAnswer('大窗口评论与楼中楼完成');
  }, { pageCtx: p2Ctx });
  assert.equal(cmtTurn.terminal.type, 'done');

  // 3) 【重点测试 cursor + 缺陷探针：小预算下 append=true 和 rootId】
  const tightCmtLimits = { contextWindow: 18_000, maxInputTokens: 7240, maxOutputTokens: 1024 };
  setupEnv({ limits: tightCmtLimits });
  let savedNextCursor;
  const cursorRes = await runTurn('读评论并用游标续读同批剩余原文', (b, idx) => {
    if (idx === 0) return chatTool('read_video_feedback', { kind: 'comments', order: 'mixed', count: 100 }, 'c_batch1');
    if (idx === 1) {
      const t = b.messages.find((m) => m.tool_call_id === 'c_batch1').content;
      const m = /^next_cursor:\s*(.+)$/m.exec(t);
      assert(m, `小预算下 100 条评论必须返回 next_cursor 以便续读同批剩余原文，实际回执长度=${t.length}`);
      savedNextCursor = m[1].trim();
      assert(!t.includes('热评作者_') && !t.includes('新评作者_'), '默认不回传作者名');
      return chatTool('read_video_feedback', { kind: 'comments', cursor: savedNextCursor }, 'c_batch1_more');
    }
    const t = b.messages.find((m) => m.tool_call_id === 'c_batch1_more').content;
    assert(t.includes('[评论 ') && !t.includes('热门评论_001'), 'cursor 续读必须返回同批后续剩余原文，而不是重复第一条');
    return chatAnswer('cursor 续读成功');
  }, { pageCtx: p2Ctx });
  assert.equal(cursorRes.terminal.type, 'done', cursorRes.terminal.message);
  assertAllRequestsWithinLimits(cursorRes.requests, tightCmtLimits);
});

await test('D16-bug-probe-append-under-tight-budget', 'P1-1 复测与挑刺：小预算下首批一次送达、append 新批如实说明剩余并可用「继续」补完、到末尾无新增不重吐已提供评论', async () => {
  // 前 16 条为短评论（首批一次就能全部提供完），新增的 17..24 为长评论（一轮读不完，
  // 需带 cursor 分步并在下一轮「继续」时先补送未送完的）。6600 输入预算下系统指令+工具
  // 定义约占大头，短评论条数按实测一次能装下校准。（长文轮系统提示+工具说明较 0.5.7 前约增 320 token，紧预算档整体 +320 同步校准；
  // 路 D 系统提示与工具描述写明整体读取指引，固定开销再增约百 token，紧预算档再 +320 同步校准）
  const allHot = [
    ...Array.from({ length: 16 }, (_, i) => ({
      rpid_str: `hh_${i + 1}`,
      content: { message: `短评编号_${String(i + 1).padStart(3, '0')}。` },
      member: { uname: `作者${i + 1}` },
      like: 900 - i,
      rcount: 0,
      ctime: 1700000000 + i,
    })),
    ...Array.from({ length: 8 }, (_, i) => ({
      rpid_str: `hh_${17 + i}`,
      content: { message: `超长热评编号_${String(17 + i).padStart(3, '0')}_` + '评论观点论述。'.repeat(12) },
      member: { uname: `作者${17 + i}` },
      like: 100 - i,
      rcount: 0,
      ctime: 1700000000 + 16 + i,
    })),
  ];
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 1650, bvid: BV, title: '分页探针', cid: 1651, duration: 120, pages: [{ page: 1, cid: 1651, duration: 120 }] } });
    }
    if (url.pathname === '/x/v2/reply/wbi/main') {
      const pag = JSON.parse(url.searchParams.get('pagination_str') || '{}');
      const offsetNum = pag.offset ? Number(pag.offset) : 0;
      const slice = allHot.slice(offsetNum, offsetNum + 20);
      const next = offsetNum + 20;
      const isEnd = next >= allHot.length;
      return Response.json({
        code: 0,
        data: { cursor: { is_end: isEnd, pagination_reply: { next_offset: isEnd ? '' : String(next) } }, replies: slice },
      });
    }
  };
  const tightCmtLimits = { contextWindow: 18_000, maxInputTokens: 7240, maxOutputTokens: 1024 };
  const pageCtx = { isBili: true, title: '分页探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  setupEnv({ limits: tightCmtLimits });

  const firstIds = [];
  const laterIds = [];
  let cursorError = '';

  // 1) 首批 16 条短评论一次全部送达：回执为「本批提供 16 / 16 条匹配原文。」且无 next_cursor
  const firstRes = await runTurn('先读热评', (b, i) => {
    if (i === 0) return chatTool('read_video_feedback', { kind: 'comments', order: 'hot', count: 16 }, 'p_1');
    const txt = b.messages.find((m) => m.tool_call_id === 'p_1').content;
    for (const m of txt.matchAll(/短评编号_(\d{3})/g)) firstIds.push(Number(m[1]));
    assert(txt.includes('本批提供 16 / 16 条匹配原文。'), `首批短评论应一次全部提供完，实际: ${txt.slice(0, 300)}`);
    assert(!txt.includes('next_cursor:'), '首批一次提供完不应残留 next_cursor');
    assert(!txt.includes('超长热评编号'), '首批不应包含尚未取回的新增长评论');
    return chatAnswer('第一批读完');
  }, { pageCtx });
  assert.equal(firstRes.terminal.type, 'done', firstRes.terminal.message);
  assert.deepEqual([...new Set(firstIds)].sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i + 1), '首批应恰好提供 1..16 各一次');
  assertAllRequestsWithinLimits(firstRes.requests, tightCmtLimits);

  // 通用：append=true 发起续读，其后仅传 { kind: 'comments', cursor } 分步读完；
  // 收集回执与送达的评论编号，断言不回流已提供过的旧评论。
  const collectAppendTurn = async (text, tag, collected, onReceipt) => {
    const receipts = [];
    const cycleIds = [];
    let steps = 0;
    const res = await runTurn(text, (b, i) => {
      if (i === 0) return chatTool('read_video_feedback', { kind: 'comments', append: true, count: 100 }, `${tag}_0`);
      const lastTool = [...b.messages].reverse().find((m) => m.role === 'tool');
      const txt = lastTool?.content ?? '';
      receipts.push(txt);
      if (txt.includes('游标与本次资料') || txt.includes('游标已失效')) cursorError = txt;
      const providedBefore = cycleIds.length;
      for (const m of txt.matchAll(/超长热评编号_(\d{3})/g)) {
        const n = Number(m[1]);
        collected.push(n);
        cycleIds.push(n);
      }
      assert(!txt.includes('短评编号_'), `续读不得回流首批已提供过的旧评论: ${txt.slice(0, 200)}`);
      // 受阻回执（预算不足一条也提供不了）：共 N = 已提供 P + 未提供 K 必须自洽，
      // P 必须等于本周期此前实际送达的条数（含上一轮留下、这一轮已送的）。
      const bm = /本批共 (\d+) 条匹配原文，已提供 (\d+) 条，还有 (\d+) 条因本轮剩余输入预算不足未能提供/.exec(txt);
      if (bm) {
        const [total, provided, remaining] = [Number(bm[1]), Number(bm[2]), Number(bm[3])];
        assert.equal(total, provided + remaining, `受阻回执数字应自洽（共=已提供+未提供）: ${txt.slice(0, 300)}`);
        assert.equal(provided, providedBefore, `受阻回执「已提供」应为 ${providedBefore}（本周期此前实际送达），实际 ${provided}: ${txt.slice(0, 300)}`);
        assert(txt.includes('回复「继续」') && txt.includes('append=true'), `预算不足回执应指引「继续」续读: ${txt.slice(0, 300)}`);
        assert(!txt.includes('没有新增') && !txt.includes('已到可读末尾'), `预算不足回执不得冒充已到末尾: ${txt.slice(0, 300)}`);
        return chatAnswer('本轮预算不够了');
      }
      onReceipt?.(txt, receipts.length - 1, providedBefore);
      if (/还有 \d+ 条未提供/.test(txt)) {
        assert(/可带 next_cursor 继续读取/.test(txt) && txt.includes('「继续」'), `部分送达回执应写明两条续读路径: ${txt.slice(0, 300)}`);
        assert(!txt.includes('没有新增') && !txt.includes('已到可读末尾'), `还有未提供时不得冒充已到末尾: ${txt.slice(0, 300)}`);
      }
      const cm = /^next_cursor:\s*(.+)$/m.exec(txt);
      if (cm && steps < 8) {
        steps++;
        // 刻意仅传 { kind: 'comments', cursor }，不传 append
        return chatTool('read_video_feedback', { kind: 'comments', cursor: cm[1].trim() }, `${tag}_${steps}`);
      }
      return chatAnswer('本轮读完');
    }, { pageCtx });
    assert.equal(res.terminal.type, 'done', res.terminal.message);
    return { res, receipts };
  };

  // 2) append=true 拉取 8 条长评论（17..24）：一轮读不完，回执须说明还剩多少并提示「继续」
  const appendTurn = await collectAppendTurn('继续读下一批评论并读完本批新增', 'p_append', laterIds, (txt) => {
    assert(/还有 \d+ 条未提供/.test(txt) && txt.includes('「继续」'), `部分送达回执应说明剩余并提示继续: ${txt.slice(0, 300)}`);
    assert(!txt.includes('没有新增') && !txt.includes('已到可读末尾'), `还有未提供时不得冒充已到末尾: ${txt.slice(0, 300)}`);
  });
  const appendReceipts = appendTurn.receipts;
  assert(appendReceipts.length >= 2, '小预算下 8 条长评论应拆成多步送达');
  assert(/next_cursor:/.test(appendReceipts[0]), '部分送达时应保留 next_cursor');
  assert.equal(cursorError, '', `仅传 cursor 续读不应报游标不符: ${cursorError}`);
  assertAllRequestsWithinLimits(appendTurn.res.requests, tightCmtLimits);

  // 3) 用户回复「继续」，模型发 append=true（不带 cursor）：先补送上次未送完的，且不重复不跳过
  const carryTurn = await collectAppendTurn('继续', 'p_carry', laterIds, (txt, idx) => {
    if (idx === 0) {
      // 周期内还有剩余时不出现「没有新增」；「接口没有新增评论」只出现在把范围内原文全部提供完的那份回执上
      assert(txt.includes('先继续提供上次未送完的'), `续读回执应说明先补送未送完: ${txt.slice(0, 300)}`);
      if (!txt.includes('已全部提供完')) {
        assert(!txt.includes('没有新增'), `续读未完成时不得说「没有新增」: ${txt.slice(0, 300)}`);
      }
    }
  });
  const carryReceipts = carryTurn.receipts;
  const finalReceipt = carryReceipts[carryReceipts.length - 1];
  assert(finalReceipt.includes('已全部提供完') && finalReceipt.includes('接口没有新增评论') && finalReceipt.includes('已到可读末尾'), `补送完成回执应体现已全部提供完且此时才说明无新增: ${finalReceipt.slice(0, 300)}`);
  assert.deepEqual(
    [...laterIds].sort((a, b) => a - b).filter((v, i, a) => i === 0 || a[i - 1] !== v),
    [17, 18, 19, 20, 21, 22, 23, 24],
    `两轮合计应把 17..24 各恰好提供一次（不重复不跳过），实际: ${laterIds.join(',')}`,
  );
  assert.deepEqual([...new Set(laterIds)].sort((a, b) => a - b), [17, 18, 19, 20, 21, 22, 23, 24], '17..24 每条恰好一次');

  // 4) 全部提供完后再 append=true：回执逐字不变（「本批没有新增评论，已到可读末尾。」）且不重吐任何评论
  let emptyAppendContent = '';
  const emptyAppendRes = await runTurn('再继续读还有新评论吗？', (b, i) => {
    if (i === 0) return chatTool('read_video_feedback', { kind: 'comments', append: true, count: 100 }, 'p_append_empty');
    emptyAppendContent = b.messages.find((m) => m.tool_call_id === 'p_append_empty')?.content ?? '';
    return chatAnswer('已到达末尾，没有更多新评论。');
  }, { pageCtx });
  assert.equal(emptyAppendRes.terminal.type, 'done');
  assert(emptyAppendContent.includes('本批没有新增评论，已到可读末尾。'), `无新增时应保持原有回执: ${emptyAppendContent.slice(0, 300)}`);
  assert(!emptyAppendContent.includes('短评编号_') && !emptyAppendContent.includes('超长热评编号_'), `无新增时不得重吐任何已提供评论: ${emptyAppendContent.slice(0, 300)}`);
  assertAllRequestsWithinLimits(emptyAppendRes.requests, tightCmtLimits);
});

await test('D16-bug-probe-rootId-under-tight-budget', 'P1-2 复测与挑刺：小预算下 rootId 读楼中楼首批与带 cursor 续读均完整送达且不混入其他主评论', async () => {
  const allHot = Array.from({ length: 100 }, (_, i) => ({
    rpid_str: `hh_${i + 1}`,
    content: { message: `超长热评编号_${String(i + 1).padStart(3, '0')}_` + '评论观点论述。'.repeat(12) },
    member: { uname: `作者${i + 1}` },
    like: 1000 - i,
    rcount: i === 55 ? 7 : 0,
    ctime: 1700000000 + i,
  }));
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 1650, bvid: BV, title: '分页探针', cid: 1651, duration: 120, pages: [{ page: 1, cid: 1651, duration: 120 }] } });
    }
    if (url.pathname === '/x/v2/reply/wbi/main') {
      const pag = JSON.parse(url.searchParams.get('pagination_str') || '{}');
      const offsetNum = pag.offset ? Number(pag.offset) : 0;
      const slice = allHot.slice(offsetNum, offsetNum + 20);
      const next = offsetNum + 20;
      const isEnd = next >= allHot.length;
      return Response.json({
        code: 0,
        data: { cursor: { is_end: isEnd, pagination_reply: { next_offset: isEnd ? '' : String(next) } }, replies: slice },
      });
    }
    if (url.pathname === '/x/v2/reply/reply') {
      const root = url.searchParams.get('root');
      return Response.json({
        code: 0,
        data: {
          page: { count: 7 },
          replies: Array.from({ length: 7 }, (_, j) => ({
            rpid_str: `${root}_r${j + 1}`,
            root_str: root,
            parent_str: root,
            content: { message: `目标楼中楼内容_${root}_第${j + 1}条_` + '楼中楼展开辩论细节。'.repeat(3) },
            member: { uname: `楼中楼作者_${j + 1}` },
            like: 10 - j,
            ctime: 1700009900 + j,
          })),
        },
      });
    }
  };
  // 路 D 固定开销增约百 token：紧预算档 7720 → 8040 同步校准（7 条楼中楼仍需分步送达）
  const tightCmtLimits = { contextWindow: 18_000, maxInputTokens: 8040, maxOutputTokens: 1024 };
  const pageCtx = { isBili: true, title: '分页探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  setupEnv({ limits: tightCmtLimits });

  await runTurn('先读热评', (_b, i) => i === 0 ? chatTool('read_video_feedback', { kind: 'comments', order: 'hot', count: 100 }, 'p_1') : chatAnswer('第一批读完'), { pageCtx });

  const seenReplies = new Set();
  const leakedRoots = [];
  let sawTargetRoot = false;
  let threadSteps = 0;
  let threadCursorErr = '';
  const rootRes = await runTurn('查 hh_56 的全部楼中楼', (b, i) => {
    if (i === 0) return chatTool('read_video_feedback', { kind: 'comments', rootId: 'hh_56' }, 'p_root_0');
    const lastTool = [...b.messages].reverse().find((m) => m.role === 'tool');
    const txt = lastTool?.content ?? '';
    if (txt.includes('游标与本次资料') || txt.includes('游标已失效')) threadCursorErr = txt;
    if (txt.includes('超长热评编号_056')) sawTargetRoot = true;
    for (const m of txt.matchAll(/超长热评编号_(\d{3})/g)) {
      if (m[1] !== '056') leakedRoots.push(m[1]);
    }
    for (const m of txt.matchAll(/目标楼中楼内容_hh_56_第(\d+)条/g)) {
      seenReplies.add(Number(m[1]));
    }
    const cm = /^next_cursor:\s*(.+)$/m.exec(txt);
    if (cm && threadSteps < 4) {
      threadSteps++;
      // 仅传 { kind: 'comments', cursor } 验证自动继承 thread:hh_56 模式
      return chatTool('read_video_feedback', { kind: 'comments', cursor: cm[1].trim() }, `p_root_${threadSteps}`);
    }
    return chatAnswer('hh_56 楼中楼全部读完');
  }, { pageCtx });
  assert.equal(rootRes.terminal.type, 'done', rootRes.terminal.message);
  assert.equal(threadCursorErr, '', `楼中楼 cursor 续读不应报游标错误: ${threadCursorErr}`);
  assert(sawTargetRoot, '必须包含目标主评论 hh_56');
  assert(threadSteps >= 1, '小预算下 7 条长楼中楼应触发 cursor 续读');
  assert.equal(leakedRoots.length, 0, `楼中楼读取与续读绝不得混入其他主评论，混入了: ${leakedRoots.join(',')}`);
  assert.deepEqual([...seenReplies].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7], `应完整读完全部 7 条楼中楼，实际: ${[...seenReplies]}`);
  assertAllRequestsWithinLimits(rootRes.requests, tightCmtLimits);
});

await test('C9-bug-probe-article-cursor-varying-budget', 'P2-2 复测与挑刺：readArticleSource 预算宽→窄→再宽多轮续读（含段内 charOffset 切分与顺延后续段）不重复、不漏字、不死循环', () => {
  // 1) 原复现场景：预算收窄导致前段重拆，游标仍精准指向第 3 段
  const para1 = '第一段第一句内容。第一段第二句内容。第一段第三句内容。';
  const para2 = '第二段核心结论。';
  const para3 = '第三段结尾总结。';
  const doc = [para1, para2, para3].join('\n\n');
  const first = readArticleSource(doc, { sourceKey: 'vary' }, (t) => t.length <= 58);
  assert.equal(first.returned, 2);
  assert(first.text.includes('第一段') && first.text.includes('第二段'));
  assert(first.nextCursor);
  const second = readArticleSource(doc, { sourceKey: 'vary', cursor: first.nextCursor }, (t) => t.length <= 22);
  assert(
    second.text.includes('第三段结尾总结') && !second.text.includes('第一段'),
    `预算收窄后 cursor 偏移错位，期望读到第三段，实际读回: ${second.text}`,
  );
  assert.equal(second.nextCursor, undefined);

  // 2) 额外挑刺：预算先宽（读完第1段）→ 窄（第2段段内按 charOffset 分多片）→ 再宽（一次读完第2段剩余并顺延第3、4段）
  const pA = '甲段简短开场。';
  const pB = '乙段首句独立陈述。乙段次句不含标点但很长需要按字符切分测试边界完整性。乙段末句收尾。';
  const pC = '丙段承接过渡内容。';
  const pD = '丁段最终落幕结论。';
  const doc2 = [pA, pB, pC, pD].join('\n\n');

  // Step 1（宽）：刚好放得下第 1 段，放不下第 1+2 段
  const s1 = readArticleSource(doc2, { sourceKey: 'w_n_w' }, (t) => t.length <= 30);
  assert.equal(s1.returned, 1);
  assert.equal(s1.text, `[第 1 段] ${pA}`);
  assert(s1.nextCursor, '应返回指向第2段的游标');

  // Step 2（窄）：预算收窄到 20 字，第 2 段必须走段内切分（charOffset 前进）
  const s2 = readArticleSource(doc2, { sourceKey: 'w_n_w', cursor: s1.nextCursor }, (t) => t.length <= 20);
  assert.equal(s2.returned, 1);
  assert(s2.text.startsWith('[第 2 段] '), `应在段2内切分，实际: ${s2.text}`);
  assert(s2.text.length <= 20);
  assert(s2.nextCursor, '段2尚未读完，应返回带 charOffset 的游标');

  // Step 3（更窄）：再切一段段内字符（预算 18 字，落在无标点的长句中间）
  const s3 = readArticleSource(doc2, { sourceKey: 'w_n_w', cursor: s2.nextCursor }, (t) => t.length <= 18);
  assert.equal(s3.returned, 1);
  assert(s3.text.startsWith('[第 2 段] '), `仍在段2内切分，实际: ${s3.text}`);
  assert(s3.text.length <= 18);
  assert(s3.nextCursor);

  // Step 4（再宽）：预算放大到 200 字，一次读完第 2 段剩余并顺延带出第 3、4 段！
  const s4 = readArticleSource(doc2, { sourceKey: 'w_n_w', cursor: s3.nextCursor }, (t) => t.length <= 200);
  assert.equal(s4.nextCursor, undefined, '变宽后应一次读完剩余全部段落');
  assert(s4.text.includes(pC) && s4.text.includes(pD), `变宽续读应顺延第3、4段，实际: ${s4.text}`);

  // 还原校验：把 4 步中第 2 段的碎片拼起来必须精确等于 pB（不重复、不漏字）
  const s4Parts = s4.text.split('\n\n');
  assert.equal(s4Parts.length, 3, `Step 4 应包含段2剩余+段3+段4共3块，实际 ${s4Parts.length}`);
  const stripTag = (str) => str.replace(/^\[第 \d+ 段\] /, '');
  const reconstructedB = stripTag(s2.text) + stripTag(s3.text) + stripTag(s4Parts[0]);
  assert.equal(reconstructedB, pB, `段2在宽→窄→再宽续读拼接后须无重复无漏字\n期望: ${pB}\n实际: ${reconstructedB}`);
  assert.equal(stripTag(s4Parts[1]), pC);
  assert.equal(stripTag(s4Parts[2]), pD);
});

// ============================================================================
// D17. 评论主列表「未送完补送」与送达回执（P1-1 行为修复的覆盖用例）
// ============================================================================

/** 单通道（hot）评论池通用 mock：按 pagination_str.offset 每 20 条一页。 */
function setupHotCommentsMock(aid, pool) {
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid, bvid: BV, title: 'D17补送探针', cid: aid + 1, duration: 120, pages: [{ page: 1, cid: aid + 1, duration: 120 }] } });
    }
    if (url.pathname === '/x/v2/reply/wbi/main') {
      const pag = JSON.parse(url.searchParams.get('pagination_str') || '{}');
      const off = pag.offset ? Number(pag.offset) : 0;
      const slice = pool.slice(off, off + 20);
      const next = off + 20;
      const isEnd = next >= pool.length;
      return Response.json({ code: 0, data: { cursor: { is_end: isEnd, pagination_reply: { next_offset: isEnd ? '' : String(next) } }, replies: slice } });
    }
  };
}

const COMMENT_ID_RE = /\[评论 ([^\]｜]+)｜/g;

/** 发起一轮读取：首轮用 args 调 read_video_feedback，其后按 next_cursor 仅传 cursor 分步（步数受 maxSteps 限制）。
 *  返回本轮全部工具回执、送达的评论 ID（按出现顺序）与最后产生的游标。
 *  内置校验：受阻回执「共 N = 已提供 P + 未提供 K」必须自洽（周期内首轮启动时还要求 P 等于本轮此前实际送达数），
 *  且范围内还有未提供时任何回执不得出现「没有新增」。 */
async function runReadTurn(text, pageCtx, tag, args, { maxSteps = 0, onReceipt } = {}) {
  const receipts = [];
  const ids = [];
  let steps = 0;
  let lastCursor;
  const strictBlocked = args.append === true && !args.cursor;
  const res = await runTurn(text, (b, i) => {
    if (i === 0) return chatTool('read_video_feedback', args, `${tag}_0`);
    const lastTool = [...b.messages].reverse().find((m) => m.role === 'tool');
    const txt = lastTool?.content ?? '';
    receipts.push(txt);
    const providedBefore = ids.length;
    for (const m of txt.matchAll(COMMENT_ID_RE)) ids.push(m[1]);
    const bm = /本批共 (\d+) 条匹配原文，已提供 (\d+) 条，还有 (\d+) 条因本轮剩余输入预算不足未能提供/.exec(txt);
    if (bm) {
      const [total, provided, remaining] = [Number(bm[1]), Number(bm[2]), Number(bm[3])];
      assert.equal(total, provided + remaining, `[${tag}] 受阻回执数字应自洽（共=已提供+未提供）: ${txt.slice(0, 300)}`);
      if (strictBlocked) assert.equal(provided, providedBefore, `[${tag}] 受阻回执「已提供」应为 ${providedBefore}（本周期此前实际送达），实际 ${provided}: ${txt.slice(0, 300)}`);
      assert(txt.includes('回复「继续」') && txt.includes('append=true'), `[${tag}] 受阻回执应指引「继续」续读: ${txt.slice(0, 300)}`);
      assert(!txt.includes('没有新增') && !txt.includes('已到可读末尾'), `[${tag}] 受阻回执不得冒充已到末尾: ${txt.slice(0, 300)}`);
    } else if (/还有 \d+ 条未提供/.test(txt)) {
      assert(!txt.includes('没有新增'), `[${tag}] 还有未提供时不得说「没有新增」: ${txt.slice(0, 300)}`);
    }
    onReceipt?.(txt, receipts.length - 1, providedBefore);
    const cm = /^next_cursor:\s*(.+)$/m.exec(txt);
    if (cm && steps < maxSteps) {
      steps++;
      lastCursor = cm[1].trim();
      return chatTool('read_video_feedback', { kind: 'comments', cursor: lastCursor }, `${tag}_${steps}`);
    }
    return chatAnswer('本轮读取结束');
  }, { pageCtx });
  assert.equal(res.terminal.type, 'done', res.terminal.message);
  return { res, receipts, ids, lastCursor };
}

/** 「继续」轮：首轮 append=true（不带 cursor），其后仅传 cursor 分步。 */
const runAppendContinueTurn = (text, pageCtx, tag, opts = {}) =>
  runReadTurn(text, pageCtx, tag, { kind: 'comments', append: true, count: 100 }, opts);

/** 断言各 ID 恰好出现一次且完整覆盖目标集合。 */
function assertEachExactlyOnce(ids, expected, label) {
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  const dups = [...counts].filter(([, c]) => c > 1).map(([id]) => `${id}×${counts.get(id)}`);
  assert.deepEqual(dups, [], `${label} 不得重复提供已提供过的评论`);
  assert.deepEqual([...counts.keys()].sort(), [...expected].sort(), `${label} 应恰好覆盖全部目标各一次`);
}

/** 断言 ID 的首次出现顺序严格等于楼层顺序（不跳过、不跳到后面批次）。 */
function assertMonotonicFirstAppearance(ids, expectedOrder, label) {
  const seen = new Set();
  const order = [];
  for (const id of ids) if (!seen.has(id)) { seen.add(id); order.push(id); }
  assert.deepEqual(order, expectedOrder, `${label} 首次出现顺序应严格按楼层顺序（先未送完、后新增）`);
}

await test('D17-1-carry-resumes-from-unprovided', '①首批没送完就结束：下一轮「继续」先从未送完处接着提供，不跳到新增、不重复', async () => {
  const pool = Array.from({ length: 18 }, (_, i) => ({
    rpid_str: `hh_${i + 1}`,
    content: { message: `热评内容_${String(i + 1).padStart(3, '0')}_` + '评论观点论述。'.repeat(6) },
    member: { uname: `作者${i + 1}` },
    like: 500 - i,
    rcount: 0,
    ctime: 1700000000 + i,
  }));
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 7240, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1671, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };

  // 首轮读 12 条、预算只够前几条：不跟 cursor，直接结束
  const first = await runReadTurn('读一下评论', pageCtx, 'c1', { kind: 'comments', order: 'hot', count: 12 });
  assert(first.ids.length >= 1 && first.ids.length < 12, `首批应部分送达，实际送达 ${first.ids.length} 条`);
  assert(/next_cursor:/.test(first.receipts[0]), '首批未送完应保留 next_cursor');
  assert(/还有 \d+ 条未提供，可带 next_cursor 继续读取/.test(first.receipts[0]) && first.receipts[0].includes('「继续」'), `首批回执应写明剩余与两条续读路径: ${first.receipts[0].slice(0, 300)}`);
  assert(!first.receipts[0].includes('没有新增'), '首批未送完不得说「没有新增」');

  // 之后每轮用户说「继续」（append=true），直到 18 条全部送达
  const allIds = [...first.ids];
  const seen = new Set(allIds);
  let carryHeadSeen = false;
  for (let turn = 0; turn < 6 && seen.size < 18; turn++) {
    const t = await runAppendContinueTurn('继续', pageCtx, `c1_${turn}`, { maxSteps: 10 });
    if (t.receipts[0].includes('先继续提供上次未送完的')) carryHeadSeen = true;
    allIds.push(...t.ids);
    for (const id of t.ids) seen.add(id);
  }
  assert(seen.size === 18, `继续几轮后应把 18 条全部送达，实际 ${seen.size}`);
  assert(carryHeadSeen, '续读回执应说明「先继续提供上次未送完的」');
  assertEachExactlyOnce(allIds, pool.map((c) => c.rpid_str), '跨轮续读');
  // 首次出现顺序 = 楼层顺序 1..18：证明从未送完处接着提供，没有跳到新增的 13..18
  assertMonotonicFirstAppearance(allIds, pool.map((c) => c.rpid_str), '跨轮续读');
});

await test('D17-2-append-batch-continuation-two-budgets', '②append 批没送完→下一轮续读补完（紧预算 7240 与更紧 6940 两档）', async () => {
  const buildScenario = async (aid, limits, label) => {
    const shorts = Array.from({ length: 12 }, (_, i) => ({
      rpid_str: `hh_${i + 1}`,
      content: { message: `短评编号_${String(i + 1).padStart(3, '0')}。` },
      member: { uname: `作者${i + 1}` },
      like: 900 - i,
      rcount: 0,
      ctime: 1700000000 + i,
    }));
    const longs = Array.from({ length: 8 }, (_, i) => ({
      rpid_str: `hh_${13 + i}`,
      content: { message: `超长热评编号_${String(13 + i).padStart(3, '0')}_` + '评论观点论述。'.repeat(12) },
      member: { uname: `作者${13 + i}` },
      like: 100 - i,
      rcount: 0,
      ctime: 1700000000 + 12 + i,
    }));
    setupEnv({ limits });
    setupHotCommentsMock(aid, [...shorts, ...longs]);
    const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
    // 首批 12 条在小预算下往往一轮送不完；此后每轮「继续」（append=true），直到 20 条全部送达各一次
    const first = await runReadTurn('先读热评', pageCtx, 's_a', { kind: 'comments', order: 'hot', count: 12 });
    assert(first.ids.length >= 1, `${label} 首批应送达部分评论`);
    assertAllRequestsWithinLimits(first.res.requests, limits);
    const allIds = [...first.ids];
    const seen = new Set(allIds);
    let carryHeadSeen = false;
    let completionSeen = false;
    for (let turn = 0; turn < 8 && seen.size < 20; turn++) {
      const t = await runAppendContinueTurn('继续', pageCtx, `s_${turn}`, { maxSteps: 10 });
      assertAllRequestsWithinLimits(t.res.requests, limits);
      if (t.receipts[0].includes('先继续提供上次未送完的')) carryHeadSeen = true;
      for (const rc of t.receipts) if (rc.includes('已全部提供完')) completionSeen = true;
      allIds.push(...t.ids);
      for (const id of t.ids) seen.add(id);
    }
    assert(seen.size === 20, `${label} 续读后应把 12+8 条全部送达，实际 ${seen.size}`);
    assert(carryHeadSeen, `${label} 续读回执应说明「先继续提供上次未送完的」`);
    assert(completionSeen, `${label} 补送完成回执应体现「已全部提供完」`);
    assertEachExactlyOnce(allIds, [...shorts, ...longs].map((c) => c.rpid_str), `${label} 跨轮续读`);
    assertMonotonicFirstAppearance(allIds, [...shorts, ...longs].map((c) => c.rpid_str), `${label} 跨轮续读`);
  };
  // 路 D 固定开销增约百 token：两档同步 +320（6920→7240、6620→6940），保持「一档刚好过、
  // 一档更紧也能在轮次上限内补完」的结构
  await buildScenario(1672, { contextWindow: 18_000, maxInputTokens: 7240, maxOutputTokens: 1024 }, '7240 档');
  await buildScenario(1673, { contextWindow: 18_000, maxInputTokens: 6940, maxOutputTokens: 1024 }, '6940 档');
});

await test('D17-3-wide-budget-single-call-unchanged', '③宽松预算（16000）一轮读完：请求序列与回执文字与改前相同', async () => {
  const pool = Array.from({ length: 8 }, (_, i) => ({
    rpid_str: `hh_${i + 1}`,
    content: { message: `超长热评编号_${String(i + 1).padStart(3, '0')}_` + '评论观点论述。'.repeat(12) },
    member: { uname: `作者${i + 1}` },
    like: 100 - i,
    rcount: 0,
    ctime: 1700000000 + i,
  }));
  const wideLimits = { contextWindow: 30_000, maxInputTokens: 16000, maxOutputTokens: 2048 };
  setupEnv({ limits: wideLimits });
  setupHotCommentsMock(1674, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const { res, receipts, ids } = await runReadTurn('读一下全部评论', pageCtx, 'w1', { kind: 'comments', order: 'hot', count: 100 });
  assert.equal(res.requests.length, 2, `宽松预算应一次工具调用加一次回答（请求序列与改前相同），实际 ${res.requests.length} 个请求`);
  assert.equal(ids.length, 8, '应送达全部 8 条');
  const txt = receipts[0];
  assert(txt.includes('本批提供 8 / 8 条匹配原文。'), `全量送达回执应与改前逐字相同: ${txt.slice(0, 300)}`);
  assert(!txt.includes('还有') && !txt.includes('未提供'), `一次读完不得出现「未送完」说明: ${txt.slice(0, 300)}`);
  assert(!txt.includes('next_cursor:'), '一次读完不应有 next_cursor');
});

await test('D17-4-keyword-partial-then-carry', '④带关键词同样成立：范围数字自洽，续读只补送关键词范围内未送完的', async () => {
  const pool = [
    ...Array.from({ length: 12 }, (_, i) => ({
      rpid_str: `m_${String(i + 1).padStart(2, '0')}`,
      content: { message: `关键词命中评论_${String(i + 1).padStart(2, '0')}_` + '围绕该话题展开论述。'.repeat(8) },
      member: { uname: `作者${i + 1}` },
      like: 500 - i,
      rcount: 0,
      ctime: 1700000000 + i,
    })),
    ...Array.from({ length: 18 }, (_, i) => ({
      rpid_str: `n_${String(i + 1).padStart(2, '0')}`,
      content: { message: `普通闲聊评论_${String(i + 1).padStart(2, '0')}_与该话题无关的日常发言。` },
      member: { uname: `路人${i + 1}` },
      like: 5,
      rcount: 0,
      ctime: 1700000000 + 100 + i,
    })),
  ];
  // 路 D 固定开销增约百 token：紧预算档 6920 → 7240 同步校准
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 7240, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1675, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const first = await runReadTurn('找提到关键词命中的评论', pageCtx, 'k1', { kind: 'comments', order: 'hot', count: 100, keyword: '关键词命中' }, { maxSteps: 2 });
  const m1 = /本批提供 (\d+) \/ 12 条匹配原文。/.exec(first.receipts[0]);
  assert(m1, `关键词范围内应按 12 条计: ${first.receipts[0].slice(0, 300)}`);
  const p1 = /还有 (\d+) 条未提供，可带 next_cursor 继续读取/.exec(first.receipts[0]);
  assert(p1 && Number(m1[1]) + Number(p1[1]) === 12, `数字应自洽（共 12 = 已提供 ${m1?.[1]} + 未提供 ${p1?.[1]}）`);

  const allIds = [...first.ids];
  const seen = new Set(allIds);
  for (let turn = 0; turn < 6 && seen.size < 12; turn++) {
    const t = await runAppendContinueTurn('继续', pageCtx, `k_${turn}`, { maxSteps: 10 });
    if (turn === 0) assert(t.receipts[0].includes('先继续提供上次未送完的'), `续读回执应说明先补送未送完: ${t.receipts[0].slice(0, 300)}`);
    allIds.push(...t.ids);
    for (const id of t.ids) seen.add(id);
  }
  assert(seen.size === 12, `关键词范围内 12 条应全部送达，实际 ${seen.size}`);
  assertEachExactlyOnce(allIds, pool.filter((c) => c.rpid_str.startsWith('m_')).map((c) => c.rpid_str), '关键词范围续读');
  assert(!allIds.some((id) => id.startsWith('n_')), '不匹配关键词的评论不得送出');
});

await test('D17-5-legacy-cursor-cross-turn-still-works', '⑤上一轮留下的旧游标不带 append 跨轮仍有效；游标轮送达也落盘（读完后再 append 是「没有新增」）', async () => {
  const pool = Array.from({ length: 12 }, (_, i) => ({
    rpid_str: `hh_${i + 1}`,
    content: { message: `超长热评编号_${String(i + 1).padStart(3, '0')}_` + '评论观点论述。'.repeat(10) },
    member: { uname: `作者${i + 1}` },
    like: 300 - i,
    rcount: 0,
    ctime: 1700000000 + i,
  }));
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 7240, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1676, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };

  // 首轮只读一步并保存游标，不跟完
  const first = await runReadTurn('读评论', pageCtx, 'g1', { kind: 'comments', order: 'hot', count: 12 });
  const cm = /^next_cursor:\s*(.+)$/m.exec(first.receipts[0]);
  assert(cm, '首批应留下游标');
  const allIds = [...first.ids];
  const seen = new Set(allIds);

  // 之后各轮模型只带旧游标（不带 append），跨轮仍有效，直到 12 条全部送达
  let cursor = cm[1].trim();
  for (let turn = 0; turn < 6 && seen.size < 12; turn++) {
    const t = await runReadTurn('接着读上次没读完的', pageCtx, `g_${turn}`, { kind: 'comments', cursor }, { maxSteps: 10 });
    assert(!/游标与本次资料|游标已失效/.test(t.receipts[0]), `旧游标跨轮不应失效: ${t.receipts[0].slice(0, 200)}`);
    allIds.push(...t.ids);
    for (const id of t.ids) seen.add(id);
    if (t.lastCursor) cursor = t.lastCursor;
  }
  assert(seen.size === 12, `游标续读应把 12 条全部送达，实际 ${seen.size}`);
  assertEachExactlyOnce(allIds, pool.map((c) => c.rpid_str), '旧游标跨轮续读');
  assertMonotonicFirstAppearance(allIds, pool.map((c) => c.rpid_str), '旧游标跨轮续读');

  // 游标轮的送达已落盘：全部提供完之后再 append，应是「没有新增」且不重吐
  const empty = await runAppendContinueTurn('还有更多吗', pageCtx, 'g_empty');
  assert(empty.receipts[0].includes('本批没有新增评论，已到可读末尾。'), `全部送达后再 append 应保持原有回执: ${empty.receipts[0].slice(0, 300)}`);
  assert.equal(empty.ids.length, 0, '无新增且无未送完时不得重吐任何评论');
});

await test('D17-6-legacy-snapshot-without-pending-field', '⑥升级前旧快照（无 pendingIds 字段）续读不重吐已提供评论，只提供新增', async () => {
  const pool = Array.from({ length: 20 }, (_, i) => ({
    rpid_str: `hh_${i + 1}`,
    content: { message: `热评内容_${String(i + 1).padStart(3, '0')}_` + '评论观点论述。'.repeat(6) },
    member: { uname: `作者${i + 1}` },
    like: 500 - i,
    rcount: 0,
    ctime: 1700000000 + i,
  }));
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 6920, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1677, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const first = await runReadTurn('读评论', pageCtx, 'l1', { kind: 'comments', order: 'hot', count: 12 });
  assert(first.ids.length >= 1, '首批应送达部分评论');

  // 模拟升级前的旧快照：抹掉新字段
  const fb = localStore.get('ps.fb.qa');
  assert(Array.isArray(fb) && fb.length, '快照应已落盘（ps.fb.<id>）');
  for (const item of fb) if (item.comments) delete item.comments.pendingIds;
  localStore.set('ps.fb.qa', fb);

  // 续读按「没有已知的未送完」处理：只提供新增（13..20），绝不能把已提供过的（乃至没提供过的旧条目）当成未送完重吐
  const newIds = Array.from({ length: 8 }, (_, i) => `hh_${13 + i}`);
  const allIds = [...first.ids];
  const seen = new Set(allIds);
  for (let turn = 0; turn < 6 && !newIds.every((id) => seen.has(id)); turn++) {
    const t = await runAppendContinueTurn('继续', pageCtx, `l_${turn}`, { maxSteps: 10 });
    assert(t.ids.every((id) => Number(id.slice(3)) >= 13), `旧快照续读只能提供新增（13..20），实际: ${t.ids.join(',')}`);
    allIds.push(...t.ids);
    for (const id of t.ids) seen.add(id);
  }
  assert(newIds.every((id) => seen.has(id)), `旧快照续读应送达本次新增的 8 条，实际: ${[...seen].join(',')}`);
  // 每条至多一次：已提供过的 1..12（含未送完的 4..12）不得重吐；4..12 按旧口径被跳过，不在覆盖范围
  const counts = new Map();
  for (const id of allIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  assert.deepEqual([...counts].filter(([, c]) => c > 1).map(([id]) => id), [], '旧快照续读不得重复提供任何评论');
});

await test('D17-7-no-new-no-pending-receipt-unchanged', '⑦没有新增、也没有未送完时回执逐字不变，且不重吐', async () => {
  const pool = Array.from({ length: 12 }, (_, i) => ({
    rpid_str: `hh_${i + 1}`,
    content: { message: `短评编号_${String(i + 1).padStart(3, '0')}。` },
    member: { uname: `作者${i + 1}` },
    like: 900 - i,
    rcount: 0,
    ctime: 1700000000 + i,
  }));
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 7240, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1678, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const first = await runReadTurn('读评论', pageCtx, 'n1', { kind: 'comments', order: 'hot', count: 12 });
  assert(first.receipts[0].includes('本批提供 12 / 12 条匹配原文。'), `首批应一次读完: ${first.receipts[0].slice(0, 200)}`);
  const second = await runAppendContinueTurn('还有新评论吗', pageCtx, 'n2');
  assert(second.receipts[0].includes('本批没有新增评论，已到可读末尾。'), `无新增回执应逐字不变: ${second.receipts[0].slice(0, 300)}`);
  assert.equal(second.ids.length, 0, '不得重吐任何评论');
});

await test('D17-8-threads-not-split-when-segmented', '⑧带楼中楼的评论分步读取（跨轮用 append=true 续读、楼层被拆到两轮）：先接着读上次未送完的回复、楼层不被拆散，回复一条不丢不重', async () => {
  const pool = Array.from({ length: 8 }, (_, i) => ({
    rpid_str: `rt_${i + 1}`,
    content: { message: `主楼论述_${String(i + 1).padStart(2, '0')}_` + '主楼观点阐述。'.repeat(6) },
    member: { uname: `楼主${i + 1}` },
    like: 800 - i,
    rcount: 3,
    ctime: 1700000000 + i,
    replies: Array.from({ length: 3 }, (_, j) => ({
      rpid_str: `rt_${i + 1}_r${j + 1}`,
      root_str: `rt_${i + 1}`,
      parent_str: `rt_${i + 1}`,
      content: { message: `回复_${String(i + 1).padStart(2, '0')}_第${j + 1}条：回复观点补充。` },
      member: { uname: `回复者${j + 1}` },
      like: 10 - j,
      ctime: 1700000100 + j,
    })),
  }));
  // 路 D 固定开销增约百 token：紧预算档 6920 → 7240 同步校准（楼层仍必然跨轮拆分）
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 7240, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1679, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const allExpected = pool.flatMap((root) => [root.rpid_str, ...root.replies.map((r) => r.rpid_str)]);
  // 单个楼层放不进本轮剩余预算时按完整记录跨步切分（与 C10 一致）；因此逐条回执断言：
  // 同一楼层的各行在同一回执内必须连续出现（不与其他楼层交错、不拆散），跨轮不丢不重由全局断言保证。
  const checkThreadIntegrity = (txt, label) => {
    const rowIds = [...txt.matchAll(COMMENT_ID_RE)].map((m) => m[1]);
    const byThread = new Map();
    rowIds.forEach((id, index) => {
      const thread = id.includes('_r') ? id.split('_r')[0] : id;
      if (!byThread.has(thread)) byThread.set(thread, []);
      byThread.get(thread).push(index);
    });
    for (const [thread, indices] of byThread) {
      assert(indices[indices.length - 1] - indices[0] + 1 === indices.length, `${label} 楼 ${thread} 的行被打散：位置 ${indices.join(',')}`);
    }
  };

  const first = await runReadTurn('读带回复的热评', pageCtx, 't1', { kind: 'comments', order: 'hot', count: 8 }, {
    maxSteps: 2,
    onReceipt: (txt) => checkThreadIntegrity(txt, '首轮'),
  });
  const allIds = [...first.ids];
  const seen = new Set(allIds);
  // 跨轮一律用 append=true 续读（不带 cursor），且每轮最多跟 2 步 cursor：
  // 让楼层（主评论与回复）必然被拆到不同轮次，验证下一轮先接着补送拆开的回复、顺序不乱。
  for (let turn = 0; turn < 14 && seen.size < 32; turn++) {
    const t = await runReadTurn('继续', pageCtx, `t_${turn}`, { kind: 'comments', append: true, count: 100 }, {
      maxSteps: 2,
      onReceipt: (txt) => checkThreadIntegrity(txt, `续读第 ${turn + 1} 轮`),
    });
    if (turn === 0 && first.ids.length < 32) {
      assert(t.receipts[0].includes('先继续提供上次未送完的'), `拆楼的续读应先补送上次未送完的回复: ${t.receipts[0].slice(0, 300)}`);
    }
    allIds.push(...t.ids);
    for (const id of t.ids) seen.add(id);
  }
  assert(seen.size === 32, `分步读取应把 8 楼 + 24 条回复全部送达，实际 ${seen.size}`);
  assertEachExactlyOnce(allIds, allExpected, '楼中楼分步读取');
  // 主评论先于其回复、回复按 r1→r3 顺序出现、下一主评论再其后：首次出现顺序严格等于楼层顺序
  assertMonotonicFirstAppearance(allIds, allExpected, '楼中楼分步读取');
});

// ============================================================================
// D17-9..13 / D18. 下一轮续读时模型带回的游标不可靠（空串/编造）——兜底与钉住用例，
// 以及未登录普通评论读取的「指令不进快照、回执与上下文按 guest 标记追加」等价性用例。
// ============================================================================

/** D17-9/10/11/12 共用的 18 条长评论池（紧预算下首批必不送完，与 D17-1 同构）。 */
const d17CarryPool = () => Array.from({ length: 18 }, (_, i) => ({
  rpid_str: `hh_${i + 1}`,
  content: { message: `热评内容_${String(i + 1).padStart(3, '0')}_` + '评论观点论述。'.repeat(6) },
  member: { uname: `作者${i + 1}` },
  like: 500 - i,
  rcount: 0,
  ctime: 1700000000 + i,
}));
const FABRICATED_CURSOR = 'cmi6c1cpk000219lcmqrsqydz:0-100:mixed';
const CURSOR_FAILURE_RE = /游标已失效|游标与本次资料/;

await test('D17-9-append-fabricated-cursor', '⑨append=true 带编造游标：忽略游标按续读处理，第一次调用就从上次未送完的那条接着读，之后各轮能读完、各条恰好一次', async () => {
  const pool = d17CarryPool();
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 7240, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1681, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };

  // 首轮读 12 条、预算只够前几条：不跟 cursor，直接结束（与 D17-1 同构的「未送完」场景）
  const first = await runReadTurn('读一下评论', pageCtx, 'f1', { kind: 'comments', order: 'hot', count: 12 });
  assert(first.ids.length >= 1 && first.ids.length < 12, `首批应部分送达，实际送达 ${first.ids.length} 条`);
  assert(/next_cursor:/.test(first.receipts[0]), '首批应留下游标（模型下一轮看不到它）');

  // 下一轮「继续」但模型带回编造游标：忽略该游标，第一次调用就从上次没送完的那条接着读
  const t = await runReadTurn('继续', pageCtx, 'f1_c',
    { kind: 'comments', append: true, count: 100, cursor: FABRICATED_CURSOR }, { maxSteps: 10 });
  assert(!CURSOR_FAILURE_RE.test(t.receipts[0]), `编造游标 + append 不应回游标失效: ${t.receipts[0].slice(0, 300)}`);
  assert(t.receipts[0].includes('先继续提供上次未送完的'), `应按续读先补送上次未送完的: ${t.receipts[0].slice(0, 300)}`);
  assert.equal(t.ids[0], `hh_${first.ids.length + 1}`,
    `续读第一条应是上次没送完的楼层 ${first.ids.length + 1}，实际 ${t.ids[0]}（不得重读已提供过的、也不得跳到新增）`);

  // 之后再说续读能读完、各条恰好一次
  const allIds = [...first.ids, ...t.ids];
  const seen = new Set(allIds);
  for (let turn = 0; turn < 6 && seen.size < 18; turn++) {
    const more = await runAppendContinueTurn('继续', pageCtx, `f1_${turn}`, { maxSteps: 10 });
    allIds.push(...more.ids);
    for (const id of more.ids) seen.add(id);
  }
  assert(seen.size === 18, `续读后应把 18 条全部送达，实际 ${seen.size}`);
  assertEachExactlyOnce(allIds, pool.map((c) => c.rpid_str), '编造游标续读');
  assertMonotonicFirstAppearance(allIds, pool.map((c) => c.rpid_str), '编造游标续读');
});

await test('D17-10-blank-cursor-as-absent', '⑩append=true 带空串/纯空白游标：视同未携带，按续读先补送未送完，不报游标错误', async () => {
  const pool = d17CarryPool();
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 6920, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1682, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const first = await runReadTurn('读一下评论', pageCtx, 'f2', { kind: 'comments', order: 'hot', count: 12 });
  assert(first.ids.length >= 1 && first.ids.length < 12, `首批应部分送达，实际送达 ${first.ids.length} 条`);

  // 空串游标
  const empty = await runReadTurn('继续', pageCtx, 'f2_a',
    { kind: 'comments', append: true, count: 100, cursor: '' }, { maxSteps: 10 });
  assert(!CURSOR_FAILURE_RE.test(empty.receipts[0]), `空串游标不应报「游标与本次资料或查询范围不符」: ${empty.receipts[0].slice(0, 300)}`);
  assert(empty.receipts[0].includes('先继续提供上次未送完的'), `空串游标应按续读先补送: ${empty.receipts[0].slice(0, 300)}`);
  assert.equal(empty.ids[0], `hh_${first.ids.length + 1}`, `空串游标续读第一条应是楼层 ${first.ids.length + 1}，实际 ${empty.ids[0]}`);

  // 纯空白游标：同样视同未携带，继续接着读
  const blank = await runReadTurn('继续', pageCtx, 'f2_b',
    { kind: 'comments', append: true, count: 100, cursor: '   ' }, { maxSteps: 10 });
  assert(!CURSOR_FAILURE_RE.test(blank.receipts[0]), `纯空白游标不应报游标错误: ${blank.receipts[0].slice(0, 300)}`);

  const allIds = [...first.ids, ...empty.ids, ...blank.ids];
  const seen = new Set(allIds);
  for (let turn = 0; turn < 6 && seen.size < 18; turn++) {
    const more = await runAppendContinueTurn('继续', pageCtx, `f2_${turn}`, { maxSteps: 10 });
    allIds.push(...more.ids);
    for (const id of more.ids) seen.add(id);
  }
  assert(seen.size === 18, `续读后应把 18 条全部送达，实际 ${seen.size}`);
  assertEachExactlyOnce(allIds, pool.map((c) => c.rpid_str), '空串/空白游标续读');
  assertMonotonicFirstAppearance(allIds, pool.map((c) => c.rpid_str), '空串/空白游标续读');
});

await test('D17-11-fabricated-cursor-no-append', '⑪只带编造游标（不带 append）：回执为失效＋append 续读指引、不取新批、快照不变；随后 append=true 从未送完处接着读', async () => {
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 6920, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1683, d17CarryPool());
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const first = await runReadTurn('读一下评论', pageCtx, 'f3', { kind: 'comments', order: 'hot', count: 12 });
  assert(first.ids.length >= 1 && first.ids.length < 12, `首批应部分送达，实际送达 ${first.ids.length} 条`);
  const snapshotBefore = localStore.get('ps.fb.qa');
  const requestsBefore = biliRequests.length;

  const t = await runReadTurn('接着读', pageCtx, 'f3_c', { kind: 'comments', cursor: FABRICATED_CURSOR });
  assert.equal(t.res.terminal.type, 'done', t.res.terminal.message);
  assert(t.receipts[0].includes('这批原文的游标已失效，请重新读取所需的弹幕或评论；要接着上次的进度读取，请以 append=true（不带游标）调用本工具。'),
    `回执应为失效＋续读指引的指定文案: ${t.receipts[0].slice(0, 300)}`);
  assert.equal(t.receipts[0].trim(), '这批原文的游标已失效，请重新读取所需的弹幕或评论；要接着上次的进度读取，请以 append=true（不带游标）调用本工具。',
    `失效回执应只含该句、不带原文与游标: ${t.receipts[0]}`);
  assert.equal(biliRequests.length - requestsBefore, 0, '失效游标不取新批（本轮 B 站请求数为 0）');
  assert.deepEqual(localStore.get('ps.fb.qa'), snapshotBefore, '失效游标不改动快照');
  assert.equal(t.ids.length, 0, '失效游标不提供任何原文');

  // 随后 append=true 能从上次没送完处接着读
  const resume = await runAppendContinueTurn('继续', pageCtx, 'f3_r', { maxSteps: 10 });
  assert(!CURSOR_FAILURE_RE.test(resume.receipts[0]), `随后的续读不应报游标错误: ${resume.receipts[0].slice(0, 300)}`);
  assert(resume.receipts[0].includes('先继续提供上次未送完的'), `随后的续读应先补送未送完的: ${resume.receipts[0].slice(0, 300)}`);
  assert.equal(resume.ids[0], `hh_${first.ids.length + 1}`, `随后续读第一条应是楼层 ${first.ids.length + 1}，实际 ${resume.ids[0]}`);
});

await test('D17-12-append-valid-cursor-unchanged', '⑫钉住既有行为：append=true + 上一轮留下的有效游标，仍按游标读、不取新批、位置不错位', async () => {
  const tightLimits = { contextWindow: 18_000, maxInputTokens: 6920, maxOutputTokens: 1024 };
  setupEnv({ limits: tightLimits });
  setupHotCommentsMock(1684, d17CarryPool());
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  const first = await runReadTurn('读评论', pageCtx, 'f4', { kind: 'comments', order: 'hot', count: 12 });
  const cm = /^next_cursor:\s*(.+)$/m.exec(first.receipts[0]);
  assert(cm, '首批应留下游标');
  const requestsBefore = biliRequests.length;

  const t = await runReadTurn('继续', pageCtx, 'f4_c',
    { kind: 'comments', append: true, cursor: cm[1].trim() }, { maxSteps: 10 });
  assert(!CURSOR_FAILURE_RE.test(t.receipts[0]), `有效游标 + append 不应报游标错误: ${t.receipts[0].slice(0, 300)}`);
  assert.equal(biliRequests.length - requestsBefore, 0, 'append=true + 有效游标仍按游标读（不取新批、零 B 站请求）');
  assert(t.ids.length > 0, '应按游标继续提供同批原文');
  assert(!t.ids.some((id) => first.ids.includes(id)), '不得重复提供首轮已提供的评论');
  assert.equal(t.ids[0], `hh_${first.ids.length + 1}`, `游标位置不错位：应从首轮送完的下一条（楼层 ${first.ids.length + 1}）接着读，实际 ${t.ids[0]}`);
});

await test('D17-13-danmaku-append-fabricated-cursor', '⑬弹幕 append=true 带编造游标：忽略游标按续读（重新读取）处理，不报游标失效', async () => {
  let segCounter = 0;
  onBiliRequest = (url) => {
    if (url.pathname === '/x/web-interface/view') {
      return Response.json({ code: 0, data: { aid: 1685, bvid: BV, title: '弹幕游标探针', cid: 1686, duration: 120, pages: [{ page: 1, cid: 1686, duration: 120 }] } });
    }
    if (url.pathname === '/x/v2/dm/wbi/web/seg.so') {
      // 每次扫描弹幕池都变化（不同 ID）：模拟真实弹幕池的动态性，让「按续读处理」可观察
      segCounter++;
      return new Response(encodeDanmakuEntries([{ id: 1685 + segCounter, progressMs: 20_000, text: `游标探针弹幕_${segCounter}` }]));
    }
  };
  const wideLimits = { contextWindow: 120_000, maxInputTokens: 90_000, maxOutputTokens: 2048 };
  setupEnv({ limits: wideLimits });
  const pageCtx = { isBili: true, title: '弹幕游标探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };
  // 路 D 后不带局部参数的 scope=all 是整体读取入口；本用例验证编造游标兜底（普通路径），改带时间范围的等价局部调用
  const first = await runTurn('读一下弹幕', (_b, i) => i === 0 ? chatTool('read_video_feedback', { kind: 'danmaku', scope: 'all', startSec: 0, endSec: 120 }, 'f5_0') : chatAnswer('第一批弹幕读完'), { pageCtx });
  assert.equal(first.terminal.type, 'done', first.terminal.message);
  assert.equal(segCounter, 1, '首轮应扫描 1 个弹幕分段');

  const second = await runTurn('继续读弹幕', (b, i) => {
    if (i === 0) return chatTool('read_video_feedback', { kind: 'danmaku', append: true, cursor: FABRICATED_CURSOR }, 'f5_1');
    const txt = b.messages.find((m) => m.tool_call_id === 'f5_1').content;
    assert(!CURSOR_FAILURE_RE.test(txt), `编造游标 + append 不应报游标失效: ${txt.slice(0, 300)}`);
    assert(txt.includes('游标探针弹幕_2'), `应按续读重新读取并提供新弹幕原文: ${txt.slice(0, 300)}`);
    return chatAnswer('弹幕续读完成');
  }, { pageCtx });
  assert.equal(second.terminal.type, 'done', second.terminal.message);
  assert.equal(segCounter, 2, '编造游标按续读处理：重新读取了弹幕分段');
});

await test('D18-guest-note-not-in-snapshot', '未登录普通评论读取：当轮回执带事实与转述指令（与改前等价），快照 coverage/warnings 不含指令、guest=true，下一轮请求不再出现指令', async () => {
  // 登录态（已登录时随签名密钥缓存 30 分钟）是主实例里先前用例留下的模块级缓存，
  // 未登录口径需要一个缓存干净的新 bundle 实例（mkListener 后注册覆盖先注册，之后无其他用例）。
  const guestBundle = await build({
    stdin: {
      contents: `
export { registerChatPort } from './src/background/chat';
export const instanceId = 'guest-note';
`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
  });
  const guestMod = await import(
    `data:text/javascript;base64,${Buffer.from(guestBundle.outputFiles[0].text).toString('base64')}`
  );
  guestMod.registerChatPort();

  wbiData.isLogin = false;
  const pool = Array.from({ length: 6 }, (_, i) => ({
    rpid_str: `hh_${i + 1}`,
    content: { message: `未登录探针短评_${String(i + 1).padStart(2, '0')}。` },
    member: { uname: `作者${i + 1}` },
    like: 900 - i,
    rcount: 0,
    ctime: 1700000000 + i,
  }));
  const wideLimits = { contextWindow: 120_000, maxInputTokens: 90_000, maxOutputTokens: 2048 };
  setupEnv({ limits: wideLimits });
  setupHotCommentsMock(1687, pool);
  const pageCtx = { isBili: true, title: 'D17补送探针', url: BASE_URL, bili: { bvid: BV, page: 1 } };

  const first = await runTurn('读一下评论', (b, i) => {
    if (i === 0) return chatTool('read_video_feedback', { kind: 'comments', order: 'hot', count: 6 }, 'g_0');
    const txt = b.messages.find((m) => m.tool_call_id === 'g_0').content;
    // 给模型的回执：事实 + 指令（与改前 warnings 携带指令时的文字等价）
    assert(txt.includes('B站当前未登录，未登录状态下无法获取全部评论'), `回执应带未登录事实: ${txt.slice(0, 400)}`);
    assert(txt.includes('登录 B 站后可读取全部'), '回执应说明登录后可读取全部');
    assert(txt.includes('请向用户明确说明这一点'), '回执应带转述指令');
    // 快照：coverage/warnings 都不含指令（它们会显示给用户）；guest 标记为 true
    const snap = (localStore.get('ps.fb.qa') ?? []).at(-1);
    assert.ok(!snap.coverage.includes('请向用户明确说明'), `快照 coverage 不得包含指令: ${snap.coverage}`);
    assert.ok(snap.warnings.every((w) => !w.includes('请向用户明确说明')), `快照 warnings 不得包含指令: ${snap.warnings.join(' | ')}`);
    assert.equal(snap.guest, true, 'guest 标记应为 true');
    assert.ok(snap.coverage.includes('B站当前未登录，未登录状态下无法获取全部评论'), '快照 coverage 保留事实说明');
    return chatAnswer('第一批评论读完');
  }, { pageCtx });
  assert.equal(first.terminal.type, 'done', first.terminal.message);

  // 第二轮：历史工具回执不重发，且指令已不进快照（目录按需模式下下一轮请求不再出现指令）；
  // 当轮的转述由回执承担（上文已断言），快照里不再有任何残留指令文本。
  const second = await runTurn('总结一下', (b, i) => {
    if (i === 0) {
      const txt = allText(b);
      assert(!txt.includes('请向用户明确说明这一点'), '下一轮请求不得重发转述指令（历史回执不重发、快照不携带）');
      return chatAnswer('总结完成');
    }
    return chatAnswer('总结完成');
  }, { pageCtx });
  assert.equal(second.terminal.type, 'done', second.terminal.message);
});

// ---- 汇总结果 ----
const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: total=${results.length} pass=${passed} fail=${failed.length}`);
if (failed.length) {
  console.log('FAILED CASES:');
  for (const f of failed) {
    console.log(` - [${f.id}] ${f.name}: ${f.error}`);
  }
  process.exitCode = 1;
}
