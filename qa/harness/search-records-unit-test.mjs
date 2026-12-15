// 搜索原始记录独立键（路C ps.srch.<会话id>）白盒测试：esbuild 内存打包真实 chat.ts + llm.ts，
// 隔离内存 Chrome 环境，桩 Responses 协议 SSE（web_search_call / function_call 条目合成）。
// 覆盖：search.meta / done 出站载荷不带 output 且带 queries；原始记录先于 done 落独立键、
// 消息落盘 output 恒空；read_chat_reference turn=N 从独立键读完整记录；超过保险丝
// outputDropped=true、不落盘、回查带如实说明；旧消息（output 仍在消息上）回查与历史清单
// 回落可用；同轮工具续答（responsesOutput 回喂）不受影响。
// 用法：node qa/harness/search-records-unit-test.mjs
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
const { registerChatPort } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

// ---- 隔离内存 Chrome 环境（同 feedback-full-tool-test.mjs）----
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

const PORT = 47911;
const LIMITS = { contextWindow: 128_000, maxInputTokens: 96_000, maxOutputTokens: 4096 };
const SOURCE_URL = 'https://example.org/search-source';

// ---- Responses 协议 SSE 桩 ----
const sse = (events) => new Response(
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
);
const searchItem = (query, snippet = '来源片段') => ({
  type: 'web_search_call', id: 'ws1', status: 'completed',
  action: { type: 'search', query, sources: [{ url: SOURCE_URL, title: '来源标题', snippet }] },
});
const reasoningItem = (text) => ({ type: 'reasoning', id: 'r1', content: [{ type: 'reasoning_text', text }] });
const messageItem = (text) => ({
  type: 'message', role: 'assistant', id: 'm1', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [{ type: 'url_citation', url: SOURCE_URL, title: '来源标题', start_index: 0, end_index: 3 }] }],
});
const functionCallItem = (name, args, id) => ({
  type: 'function_call', id: `fc_${id}`, call_id: `c_${id}`, name, arguments: JSON.stringify(args), status: 'completed',
});
/** 输出条目全量回放（含 response.completed 重集 responseItems）＋可选文字增量 */
const turnSse = (items, text = '') => sse([
  ...items.map((item, i) => ({ type: 'response.output_item.done', output_index: i, item })),
  ...(text ? [{ type: 'response.output_text.delta', delta: text }] : []),
  { type: 'response.completed', response: { status: 'completed', output: items } },
]);

let handler = null;
let bodies = [];
globalThis.fetch = async (address, options = {}) => {
  const url = new URL(String(address));
  if (url.hostname === '127.0.0.1' && url.port === String(PORT)) {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (!handler) throw new Error('mock 没有应答计划');
    return handler(body, bodies.length);
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

function setupSession(sessionId, seed) {
  localStore.clear();
  syncStore.clear();
  localStore.set('ps.modelProfiles.local', [{
    id: 'sr-p', name: 'SR', provider: '自定义', protocol: 'responses',
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'sr-model', limits: LIMITS,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'sr-p' });
  localStore.set('ps.sessions', [sessionId]);
  localStore.set(`ps.s.${sessionId}`, seed);
}

async function runTurn(sessionId, mid, pageCtx = { isBili: false, title: '普通页', url: 'https://example.com/' }) {
  bodies = [];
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
    port.onMessage.call({
      type: 'chat.start',
      sessionId,
      mid,
      session: structuredClone(localStore.get(`ps.s.${sessionId}`)),
      pageCtx,
    });
  });
  return { terminal, events };
}

/** 模拟页面落盘（页面在世路径由页面写消息；路C 后页面用收到的载荷原样落盘） */
async function pagePersist(sessionId, mid, wireSearch, extra = {}) {
  const rec = structuredClone(localStore.get(`ps.s.${sessionId}`));
  const idx = rec.messages.findIndex((m) => m.mid === mid);
  rec.messages[idx] = {
    role: 'assistant', content: '回答一', ts: Date.now(), mid,
    ...(wireSearch ? { search: wireSearch } : {}),
    ...extra,
  };
  localStore.set(`ps.s.${sessionId}`, rec);
}

const userMsg = (content, ts) => ({ role: 'user', content, ts });

/** 回执提取（Responses 协议请求体是 input 数组；工具结果以 function_call_output 回放） */
const toolReceiptOf = (body) => {
  const input = body?.input ?? [];
  const out = input.find((i) => i && typeof i === 'object' && i.type === 'function_call_output');
  return out?.output ?? '';
};

const results = [];
async function test(id, fn) {
  try {
    await fn();
    results.push({ id, pass: true });
    console.log(`PASS ${id}`);
  } catch (e) {
    results.push({ id, pass: false });
    console.log(`FAIL ${id}: ${(e.message ?? String(e)).slice(0, 400)}`);
  }
}

const seedTurn = (sessionId, q, mid) => ({
  id: sessionId, title: '搜索会话', createdAt: 1, updatedAt: 1,
  messages: [userMsg(q, 1000), { role: 'assistant', content: '', ts: 1001, mid }],
});

// ---- 用例 A/B：搜索轮 → 独立键落盘、载荷剥离、回查与清单 ----
{
  const sid = 'sr1';
  const mid = 'mid_sr1';
  setupSession(sid, seedTurn(sid, '第一问', mid));
  const items = [searchItem('查询词A'), reasoningItem('推理原文保密'), messageItem('回答一')];
  handler = (body, idx) => turnSse(items, '回答一');
  let run1 = null;
  await test('A1-出站载荷不带output且带queries', async () => {
    run1 = await runTurn(sid, mid);
    const { terminal, events } = run1;
    assert.equal(terminal.type, 'done', `应正常收尾：${terminal.message ?? ''}`);
    const metas = events.filter((e) => e.type === 'search.meta');
    assert(metas.length > 0, '应有 search.meta');
    for (const m of metas) {
      assert.deepEqual(m.search.output, [], 'search.meta 的 output 必须为空');
      assert.deepEqual(m.search.queries, ['查询词A'], `queries 应随载荷：${JSON.stringify(m.search.queries)}`);
    }
    assert.deepEqual(terminal.search.output, [], 'done 的 output 必须为空');
    assert.deepEqual(terminal.search.queries, ['查询词A']);
    assert.equal(terminal.search.searched, true);
    // 任何端口消息都不得携带原始协议项全文
    const raw = JSON.stringify(events);
    assert(!raw.includes('推理原文保密'), '思考过程原文不得发给页面');
  });
  await test('A2-原始记录先于done落独立键且消息落盘output恒空', async () => {
    const srch = localStore.get(`ps.srch.${sid}`);
    assert.ok(srch?.[mid], 'ps.srch.<sid>[mid] 应已落盘');
    assert.deepEqual(srch[mid].map((i) => i.type), ['web_search_call', 'reasoning', 'message']);
    // 模拟页面按收到的载荷落盘（页面在世路径），消息上不得有 output
    await pagePersist(sid, mid, run1.terminal.search);
    const stored = localStore.get(`ps.s.${sid}`).messages.find((m) => m.mid === mid);
    assert.deepEqual(stored.search.output, []);
    assert.deepEqual(stored.search.queries, ['查询词A']);
    assert(stored.search.sources.length > 0, '来源清单照常随载荷');
  });
  await test('A3-turn=N从独立键读完整记录且历史清单用queries', async () => {
    // 第二轮：新问题 + 占位；模型先调 read_chat_reference turn=1，回喂轮拿回执
    const rec = structuredClone(localStore.get(`ps.s.${sid}`));
    rec.messages.push(userMsg('第二问', 2000), { role: 'assistant', content: '', ts: 2001, mid: 'mid_sr2' });
    localStore.set(`ps.s.${sid}`, rec);
    const fc = functionCallItem('read_chat_reference', { turn: 1 }, 'rt1');
    handler = (body, idx) => (idx === 1 ? turnSse([fc]) : turnSse([], 'TURN2_DONE'));
    const { terminal } = await runTurn(sid, 'mid_sr2');
    assert.equal(terminal.type, 'done', terminal.message ?? '');
    // 回执在第二个请求的 function_call_output 里：搜索词与思考过程只能来自独立键（消息上 output 已空）
    assert(bodies.length >= 2, `应有回喂请求，实际 ${bodies.length}`);
    const receipt = toolReceiptOf(bodies[1]);
    assert(receipt.includes('【第 1 轮完整搜索记录】'), receipt.slice(0, 200));
    assert(receipt.includes('搜索词：查询词A'), '回查应列出搜索词');
    assert(receipt.includes('思考过程：推理原文保密'), '回查应从独立键读出思考过程');
    assert(receipt.includes('来源标题'), '回查应列出来源');
    // 同请求历史里的清单块：queries 落盘字段供搜索词（消息上 output 为空）
    const history = JSON.stringify(bodies[1].input);
    assert(history.includes('【第 1 轮联网搜索结果清单】'), '历史应带联网搜索结果清单');
    assert(history.includes('搜索词：查询词A'), '清单应从 queries 列出搜索词');
  });
}

// ---- 用例 C：旧消息（output 仍在消息上、无 queries）回查与清单回落 ----
{
  const sid = 'sr2';
  const mid = 'mid_sr3';
  const legacy = {
    provider: 'https://legacy.invalid', model: 'legacy', sources: [{ url: SOURCE_URL, title: '旧来源' }],
    citations: [], searched: true,
    output: [searchItem('旧消息搜索词'), reasoningItem('旧消息推理'), messageItem('旧回答')],
  };
  setupSession(sid, {
    id: sid, title: '旧消息会话', createdAt: 1, updatedAt: 1,
    messages: [userMsg('旧一问', 1000), { role: 'assistant', content: '旧回答', ts: 1001, mid, search: legacy }],
    // 已含历史，第二轮占位由这里一起给
  });
  const rec = structuredClone(localStore.get(`ps.s.${sid}`));
  rec.messages.push(userMsg('再问一次', 2000), { role: 'assistant', content: '', ts: 2001, mid: 'mid_sr4' });
  localStore.set(`ps.s.${sid}`, rec);
  const fc = functionCallItem('read_chat_reference', { turn: 1 }, 'rt2');
  handler = (body, idx) => (idx === 1 ? turnSse([fc]) : turnSse([], 'LEGACY_DONE'));
  await test('C1-旧消息output仍可回查且历史清单回落output', async () => {
    const { terminal } = await runTurn(sid, 'mid_sr4');
    assert.equal(terminal.type, 'done', terminal.message ?? '');
    assert(bodies.length >= 2, `应有回喂请求，实际 ${bodies.length}`);
    const receipt = toolReceiptOf(bodies[1]);
    assert(receipt.includes('搜索词：旧消息搜索词'), '旧消息应从 output 提取搜索词');
    assert(receipt.includes('思考过程：旧消息推理'), '旧消息应从 output 读思考过程');
    // 第一个请求的历史清单（回执尚未产生）：旧消息回落从 output 提取搜索词
    const history = JSON.stringify(bodies[0].input);
    assert(history.includes('【第 1 轮联网搜索结果清单】'));
    assert(history.includes('搜索词：旧消息搜索词'), '历史清单应回落从 output 提取搜索词');
  });
}

// ---- 用例 D：超过保险丝 → outputDropped=true、不落盘、回查带如实说明 ----
{
  const sid = 'sr3';
  const mid = 'mid_sr5';
  setupSession(sid, seedTurn(sid, '大输出问题', mid));
  const huge = 'X'.repeat(5_200_000); // > SEARCH_OUTPUT_FUSE_CHARS(5,000,000)
  const items = [searchItem('保险丝搜索词', huge), messageItem('大回答')];
  handler = () => turnSse(items, '大回答');
  await test('D1-超保险丝不落原始记录且outputDropped如实标注', async () => {
    const { terminal, events } = await runTurn(sid, mid);
    assert.equal(terminal.type, 'done', terminal.message ?? '');
    assert.equal(terminal.search.outputDropped, true, 'done 应带 outputDropped');
    assert.deepEqual(terminal.search.output, []);
    assert.deepEqual(terminal.search.queries, ['保险丝搜索词'], '搜索词应从被丢弃的 output 保留');
    assert.equal(localStore.get(`ps.srch.${sid}`), undefined, '超过保险丝不得写独立键');
    // 任何端口消息都不得携带 5MB 原文
    for (const ev of events) assert(JSON.stringify(ev).length < 1_000_000, '端口消息不得携带原始大记录');
  });
  await test('D2-超保险丝回查带如实说明', async () => {
    const wire = { provider: 'x', model: 'm', sources: [], citations: [], output: [], searched: true, queries: ['保险丝搜索词'], outputDropped: true };
    await pagePersist(sid, mid, wire);
    const rec = structuredClone(localStore.get(`ps.s.${sid}`));
    rec.messages.push(userMsg('回查一下', 2000), { role: 'assistant', content: '', ts: 2001, mid: 'mid_sr6' });
    localStore.set(`ps.s.${sid}`, rec);
    const fc = functionCallItem('read_chat_reference', { turn: 1 }, 'rt3');
    handler = (body, idx) => (idx === 1 ? turnSse([fc]) : turnSse([], 'FUSE_DONE'));
    const { terminal } = await runTurn(sid, 'mid_sr6');
    assert.equal(terminal.type, 'done', terminal.message ?? '');
    assert(bodies.length >= 2, `应有回喂请求，实际 ${bodies.length}`);
    const receipt = toolReceiptOf(bodies[1]);
    assert(receipt.includes('该轮搜索原始记录过大，未保存完整记录；搜索词与来源仍可列出'), receipt.slice(0, 300));
    assert(receipt.includes('搜索词：保险丝搜索词'), '说明口径下搜索词仍可列出');
    assert(receipt.length < 20_000, `回执不得携带原始大记录：${receipt.length}`);
  });
}

// ---- 用例 E：同轮工具续答（responsesOutput 回喂）不受影响 ----
{
  const sid = 'sr4';
  const mid = 'mid_sr7';
  setupSession(sid, seedTurn(sid, '刷新页面', mid));
  const fc = functionCallItem('read_chat_reference', { source: 99 }, 'rt4');
  handler = (body, idx) => (idx === 1 ? turnSse([fc]) : turnSse([], 'FEEDBACK_DONE'));
  await test('E1-同轮responsesOutput回喂不受影响', async () => {
    const { terminal, events } = await runTurn(sid, mid);
    assert.equal(terminal.type, 'done', terminal.message ?? '');
    // 回喂请求的 input 严格配对：原始 function_call 项 + function_call_output（协议层回放）
    const replay = JSON.stringify(bodies[1].input ?? bodies[1].messages);
    assert(replay.includes('"function_call"') && replay.includes('"function_call_output"'), '回喂请求应回放协议项');
    assert(replay.includes('找不到该资料'), '回执应作为工具结果回喂');
    // 本轮无 search：不应凭空出现 search.meta
    assert(!events.some((e) => e.type === 'search.meta'), '无搜索不应发 search.meta');
  });
}

const failed = results.filter((r) => !r.pass).length;
console.log(`\n=== search-records-unit: ${results.length - failed}/${results.length} passed ===`);
process.exit(failed === 0 ? 0 : 1);
