// 白盒单测：「发请求前自检」——只填引用追问（主输入框为空）的提问，其追问必须真的出现在
// 最终发往模型的用户消息里；否则发送前拦下、报明确错误、不发任何网络请求（只在问题出在
// 书童这一侧时有用）。
// 背景：2026-12-08 用户连续三次遇到书童回答「这条消息是空的」，存储数据完整、事后 15 次重放
// 未能复现，根因未查明——本套件验证的是发送前的兜底自检（missingQuoteQuestions + 主循环拦截）。
// 写法同 search-list-unit-test.mjs / chat-output-budget-unit-test.mjs：esbuild 内存打包真实
// TS 模块、隔离的内存 Chrome 环境、桩 fetch、经真实的 chat Port 发 chat.start；
// 不联网、不开浏览器、不调真实模型。
// 用法：node qa/harness/quote-guard-unit-test.mjs
//   PS_SRC_ROOT=<源码根目录>  指定要打包的源码根目录（默认本 worktree 根目录），
//                             用于对改动前基线的反向验证（此时导出缺失/拦截不生效的用例记 FAIL，
//                             其余用例继续执行，不在 import 阶段崩溃）。
// 覆盖：
//   纯函数 missingQuoteQuestions：
//     a 通过（追问在最后一条用户消息里）  b 丢失  c 正文非空不检查  d question 空白/非字符串忽略
//     e 缺 id/text 的畸形条目仍计入且判丢失（真实拼装 formatQuoteFollowups 会丢掉它）
//     f 多条追问只缺一条时只返回缺失项  g 用户消息后跟 assistant/tool 仍检查该用户消息
//     h 请求里没有用户消息 → 全部追问返回  i 存储追问带首尾空白按去空白后比较且能命中
//   经真实 chat Port（桩 fetch，chat-completions）：
//     j 正常只填追问：恰好 1 次请求，最后一条用户消息带「针对该段的问题：…」，无错误
//     k 故障路径（quotes 条目缺 id 被真实拼装丢弃）：error 文案与规格逐字相等、fetch 0 次、
//       无重试（error 是唯一事件）
//     l 故障后存储里的用户消息原样保留（不删除、不改写）
//     m 工具续答轮每轮自检不误伤（2 次请求、无错误、续答轮用户消息仍带追问）
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
// esbuild 从 worktree 依赖解析；resolveDir 用 srcRoot——PS_SRC_ROOT 可指向基线导出的源码目录
const { build } = createRequire(path.join(import.meta.dirname, '../../package.json'))('esbuild');

// 入口不直接 named-export missingQuoteQuestions（改动前源码没有该导出，named import 会在
// 构建阶段直接失败）：经 namespace + 动态索引取用，缺失时运行时得到 undefined，由用例层记 FAIL
const bundle = await build({
  stdin: {
    contents: `
import * as chatModule from './src/background/chat';
export { registerChatPort, buildLlmMessages, CHAT_TOOLS } from './src/background/chat';
export { formatQuoteFollowups } from './src/shared/quote-followups';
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
const { registerChatPort, formatQuoteFollowups } = mod;
const missingQuoteQuestions = typeof mod.pickChatExport('missingQuoteQuestions') === 'function'
  ? mod.pickChatExport('missingQuoteQuestions')
  : null;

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

const PORT = 47852;
const LIMITS = { contextWindow: 128_000, maxInputTokens: 96_000, maxOutputTokens: 4096 };
let turnHandler = null;
let turnReqIdx = 0;
let outgoing = [];
let events = [];
globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === '127.0.0.1' && url.port === String(PORT)) {
    const body = JSON.parse(options.body);
    outgoing.push(body);
    if (!turnHandler) throw new Error('mock 没有应答计划');
    return turnHandler(body, turnReqIdx++, url.pathname);
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

function setupSession(sessionId, messages, limitsOverride) {
  localStore.clear();
  syncStore.clear();
  localStore.set('ps.modelProfiles.local', [{
    id: 'qg-p', name: 'QG', provider: '自定义', protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'qg-model', limits: limitsOverride ?? LIMITS,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'qg-p' });
  localStore.set('ps.sessions', [sessionId]);
  localStore.set(`ps.s.${sessionId}`, { id: sessionId, title: 'QG 会话', messages: structuredClone(messages), createdAt: 1, updatedAt: 1 });
  outgoing = [];
  events = [];
  turnReqIdx = 0;
}

/** 经真实 chat Port 发 chat.start（消息已由 setupSession 布好，含 assistant 占位），收集全部事件 */
async function runQuoteTurn(sessionId) {
  const startIdx = outgoing.length;
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
  onConnect.call(port);
  const terminal = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { port.onMessage.call({ type: 'chat.stop' }); reject(new Error('chat port timeout')); }, 20_000);
    port.postMessage = (ev) => {
      events.push(ev);
      if (!['done', 'error'].includes(ev.type)) return;
      clearTimeout(timer);
      resolve(ev);
    };
    port.onMessage.call({
      type: 'chat.start', sessionId, mid: `mid_${sessionId}`,
      session: localStore.get(`ps.s.${sessionId}`),
      pageCtx: { isBili: false, title: '资讯页', url: 'https://example.invalid/tech' },
    });
  });
  return { terminal, requests: outgoing.slice(startIdx), events };
}

// ---- SSE 夹具（chat-completions）----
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

// chat-completions 请求体里最后一条用户消息（自检的对象：最终要发给模型的数组中的最后一条 user）
const lastUserOf = (body) => [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');

// ---- 公共夹具 ----
const Q = '这段的核心结论是什么？';
const Q2 = '第二段的数据来源是哪里？';
const Q3 = '这段的结论有反例吗？';
const GUARD_ERROR = '追问没有随请求发出，本次已在发送前拦下（没有发给模型）。请把问题直接输入到下方输入框重新发送；如果再次出现，请保留这场对话并反馈。';
const PAGE_TEXT = '第一段正文。'.repeat(20);
const pageStamp = { title: '资料页', url: 'https://example.invalid/article', text: PAGE_TEXT, mode: 'page', chars: PAGE_TEXT.length, truncated: false };
/** 单用户消息的 ChatStartSession（纯函数用例直接构造，不经 buildLlmMessages） */
const sessionOf = (content, quotes) => ({
  messages: [{ role: 'user', content, ts: 1, ...(quotes === undefined ? {} : { quotes }) }],
});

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
const NO_FN = 'missingQuoteQuestions 导出不存在（可能在改动前源码上运行）';

// ---- 纯函数用例 (a)–(i) ----
await test('pure-a-通过-追问在最后一条用户消息里', '正文为空＋1 条追问，且最后一条用户消息包含该追问 → 返回 []', () => {
  assert.deepEqual(
    missingQuoteQuestions(sessionOf('', [{ id: 'q1', text: '旧回答', question: Q }]), [{ role: 'user', content: `针对该段的问题：${Q}` }]),
    [],
  );
});
await test('pure-b-丢失-用户消息不含追问', '正文为空、最后一条用户消息不含追问 → 返回该追问', () => {
  assert.deepEqual(
    missingQuoteQuestions(sessionOf('', [{ id: 'q1', text: '旧回答', question: Q }]), [{ role: 'user', content: '别的问题' }]),
    [Q],
  );
});
await test('pure-c-正文非空不检查', 'content 去空白后非空（主问题还在）→ 即使追问不在消息里也返回 []', () => {
  assert.deepEqual(
    missingQuoteQuestions(sessionOf('主问题正文', [{ id: 'q1', text: '旧回答', question: Q }]), [{ role: 'user', content: '不含追问文本' }]),
    [],
  );
});
await test('pure-d-question空白或非字符串忽略', 'question 为空白字符串 / 非字符串（数字、null）或条目非对象的都被忽略 → 无有效追问返回 []', () => {
  const quotes = [
    { id: 'q', text: 't', question: '   ' },
    { id: 'q', text: 't', question: 123 },
    { id: 'q', text: 't', question: null },
    '纯字符串条目',
    null,
    { id: 'q', text: 't' },
  ];
  assert.deepEqual(missingQuoteQuestions(sessionOf('', quotes), [{ role: 'user', content: 'x' }]), []);
});
await test('pure-e-缺id-text的畸形条目仍计入', '条目缺 id/text 但带 question：仍收集并判为丢失（真实拼装 formatQuoteFollowups 会丢掉它，用户在界面上却看得到）', () => {
  assert.equal(formatQuoteFollowups([{ question: Q }]), '', '真实拼装应丢掉缺 id/text 的条目（佐证该场景必然丢失）');
  assert.deepEqual(
    missingQuoteQuestions(sessionOf('', [{ question: Q }]), [{ role: 'user', content: '不含追问' }]),
    [Q],
  );
});
await test('pure-f-多条只缺一条', '3 条追问中最后一条用户消息只含第 1、3 条 → 只返回缺失的第 2 条', () => {
  const quotes = [
    { id: 'q1', text: 't1', question: Q },
    { id: 'q2', text: 't2', question: Q2 },
    { id: 'q3', text: 't3', question: Q3 },
  ];
  assert.deepEqual(
    missingQuoteQuestions(sessionOf('', quotes), [{ role: 'user', content: `针对该段的问题：${Q}\n针对该段的问题：${Q3}` }]),
    [Q2],
  );
});
await test('pure-g-用户消息后跟assistant-tool仍生效', '最后一条用户消息后面跟着 assistant/tool 消息（工具续答轮）→ 仍检查那条用户消息', () => {
  const messages = [
    { role: 'user', content: `针对该段的问题：${Q}` },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '工具结果' },
  ];
  const session = sessionOf('', [{ id: 'q1', text: '旧回答', question: Q }]);
  assert.deepEqual(missingQuoteQuestions(session, messages), []);
  // 反向：那条用户消息不含追问时仍要报丢失（而不是检查末尾的 assistant/tool 消息）
  const swapped = [{ ...messages[0], content: '别的文字' }, ...messages.slice(1)];
  assert.deepEqual(missingQuoteQuestions(session, swapped), [Q]);
});
await test('pure-h-无用户消息全部追问返回', 'messages 里没有 role=user 的消息 → 全部追问返回（都算丢失）', () => {
  assert.deepEqual(
    missingQuoteQuestions(
      sessionOf('', [{ id: 'q1', text: 't1', question: Q }, { id: 'q2', text: 't2', question: Q2 }]),
      [{ role: 'system', content: 'sys' }, { role: 'assistant', content: 'a' }],
    ),
    [Q, Q2],
  );
});
await test('pure-i-存储追问带首尾空白', '存储里的追问首尾带空白 → 按去空白后的文本比较且能命中；丢失时返回的也是去空白后的文本', () => {
  const padded = `  ${Q}  `;
  const session = sessionOf('', [{ id: 'q1', text: '旧回答', question: padded }]);
  assert.deepEqual(missingQuoteQuestions(session, [{ role: 'user', content: `针对该段的问题：${Q}` }]), []);
  assert.deepEqual(missingQuoteQuestions(session, [{ role: 'user', content: '不含追问' }]), [Q]);
});

// ---- 经真实 chat Port 的用例 (j)–(m) ----
// (j) 正常的「只填追问」发送：quotes 条目完整（带 id/text/question），真实拼装会把追问放进用户消息
{
  const sessionId = 'qj';
  setupSession(sessionId, [
    { role: 'user', content: '帮我总结这一页的要点。', ts: 1000, stamp: pageStamp },
    { role: 'assistant', content: 'QJ_ANSWER：这一页讲了三件事。', ts: 2000 },
    { role: 'user', content: '', ts: 3000, quotes: [{ id: 'qj-1', text: 'QJ_ANSWER：这一页讲了三件事。', question: Q }] },
    { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 3001 },
  ]);
  await test('port-j-正常只填追问恰好一次请求', '自检放行：fetch 恰好 1 次，最后一条用户消息带「针对该段的问题：<追问>」，done 收尾无错误', async () => {
    turnHandler = () => chatAnswer('QJ_DONE');
    const res = await runQuoteTurn(sessionId);
    assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
    assert.ok(res.terminal.full.includes('QJ_DONE'), '回答文字应完整');
    assert.equal(res.requests.length, 1, `fetch 恰好被调用 1 次，实际 ${res.requests.length}`);
    const lastUser = lastUserOf(res.requests[0]);
    assert.ok(lastUser, '请求里应有用户消息');
    assert.ok(String(lastUser.content).includes(`针对该段的问题：${Q}`), '最后一条用户消息应包含「针对该段的问题：<追问>」');
    assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应发出任何错误');
  });
}

// (k) 故障路径：quotes 条目带 question 但没有 id——真实拼装（readQuoteFollowups）把它丢掉，
// 用户消息正文为空且无追问文本 → 发送前拦下，报规格文案，fetch 0 次、无重试
{
  const sessionId = 'qk';
  const storedMessages = [
    { role: 'user', content: '帮我总结这一页的要点。', ts: 1000, stamp: pageStamp },
    { role: 'assistant', content: 'QK_ANSWER：这一页讲了三件事。', ts: 2000 },
    { role: 'user', content: '', ts: 3000, quotes: [{ text: 'QK_ANSWER：这一页讲了三件事。', question: Q }] },
    { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 3001 },
  ];
  setupSession(sessionId, storedMessages);
  await test('port-k-故障路径发送前拦下', '条目缺 id 被真实拼装丢弃 → Port 发 error 且文案与规格逐字相等、fetch 0 次、error 是唯一事件（无任何重试）', async () => {
    turnHandler = () => chatAnswer('K不应被发到模型');
    const res = await runQuoteTurn(sessionId);
    assert.equal(res.terminal.type, 'error', `应以 error 收尾，实际 ${res.terminal.type}`);
    assert.equal(res.terminal.message, GUARD_ERROR, '错误文案应与规格逐字相等');
    assert.equal(res.requests.length, 0, `不应发出任何网络请求，实际 fetch ${res.requests.length} 次`);
    assert.equal(res.events.length, 1, `error 应是唯一事件（拦截发生在首轮发送前，无 delta/stream.reset 等重试痕迹），实际 ${res.events.length} 个：${res.events.map((e) => e.type).join(',')}`);
    assert.deepEqual(res.terminal.search ?? null, null, '不应携带搜索痕迹');
  });

  // (l) 故障路径之后，存储里的用户消息原样保留（非 detached 收尾只 send error，不写会话）
  await test('port-l-故障后存储原样保留', '存储里最新用户消息未被删除或改写（content 仍为空串、quotes 仍保留无 id 的原始条目），其余消息不变', () => {
    const s = localStore.get(`ps.s.${sessionId}`);
    assert.deepEqual(s.messages, storedMessages, '整份消息列表应与发送前逐项一致');
    const latestUser = [...s.messages].reverse().find((m) => m.role === 'user');
    assert.ok(latestUser, '最新用户消息应仍在');
    assert.equal(latestUser.content, '', 'content 应仍为空串');
    assert.deepEqual(latestUser.quotes, [{ text: 'QK_ANSWER：这一页讲了三件事。', question: Q }], 'quotes 原始条目应原样保留（仍无 id）');
  });
}

// (m) 会触发一次工具调用的正常发送：read_chat_reference 回执续答，自检每轮都过、不误伤
{
  const sessionId = 'qm';
  setupSession(sessionId, [
    { role: 'user', content: '这一页正文的第一段说了什么？', ts: 1000, stamp: pageStamp },
    { role: 'user', content: '', ts: 2000, quotes: [{ id: 'qm-1', text: PAGE_TEXT, question: Q }] },
    { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 2001 },
  ]);
  await test('port-m-工具续答轮自检不误伤', '续答轮同样经过自检：2 次请求（与不加自检时相同）、无错误，两轮请求里最后一条用户消息都带追问', async () => {
    turnHandler = (body, i) => {
      if (i === 0) return chatTool('read_chat_reference', { source: 1 }, 'call_qm');
      return chatAnswer('QM_DONE');
    };
    const res = await runQuoteTurn(sessionId);
    assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
    assert.ok(res.terminal.full.includes('QM_DONE'), '续答轮回答文字应完整');
    assert.equal(res.requests.length, 2, `工具轮＋续答轮共 2 次请求，实际 ${res.requests.length}`);
    for (const [i, body] of res.requests.entries()) {
      const lastUser = lastUserOf(body);
      assert.ok(lastUser && String(lastUser.content).includes(`针对该段的问题：${Q}`),
        `第 ${i + 1} 次请求的最后一条用户消息应带追问`);
    }
    assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应发出任何错误');
  });
}

// (n) 超长选区归并路径（R2）：selection 邮戳正文超出预算 → 走超长分支分段归并（分段摘要
//     请求与正式回答请求都由桩应答）——归并把 stamp.text 清空后，网页选中的追问不得随之
//     丢失：最终请求的最后一条用户消息须带「【针对选中文字的追问】」，且没有空的 user 轮。
{
  const sessionId = 'qn';
  // ~57000 中文字 ×1.5 token/字 ≈ 86000 tokens，加上 system+工具定义后超默认输入预算
  //（窗口 128k 的输入额度约 92k），触发超长分支；窗口不缩——缩太小连最小上下文探针
  // （system+工具定义）都放不下，走不到归并。文本按段落编号分块（连续无分隔长文会被
  // 分类器判为不可拆分）。分段摘要与正式回答请求都由桩即时应答。
  const bigText = Array.from({ length: 2200 }, (_, i) => `第${i + 1}段：这里是一段用于超长归并路径验证的正文内容，本段字符数足够多，整份选区文本合计超出默认输入预算。`).join('\n\n');
  setupSession(
    sessionId,
    [
      { role: 'user', content: '', ts: 1000, stamp: { title: '超长选区页', url: 'https://example.invalid/long', text: bigText, mode: 'selection', chars: bigText.length, truncated: false }, quotes: [{ id: 'qn-1', text: bigText, question: '网页选中追问甲', origin: 'page', at: 1 }] },
      { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 1001 },
    ],
  );
  await test('port-n-超长选区归并保留网页选中追问', '超长分支触发（≥2 次请求：分段摘要＋正式回答）、最后一条用户消息带【针对选中文字的追问】与追问文本、不含超长原文、无空 user 轮、无错误', async () => {
    turnHandler = () => chatAnswer('归并摘要桩文本');
    const res = await runQuoteTurn(sessionId);
    assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
    assert.ok(res.requests.length >= 2, `超长分支应至少发出分段摘要＋正式回答 2 次请求，实际 ${res.requests.length}`);
    const lastBody = res.requests[res.requests.length - 1];
    const lastUser = lastUserOf(lastBody);
    assert.ok(lastUser, '最终请求里应有用户消息');
    assert.ok(String(lastUser.content).includes('【针对选中文字的追问】'), '最终请求应带【针对选中文字的追问】块（R2：归并清空 stamp.text 后追问不丢失）');
    assert.ok(String(lastUser.content).includes('网页选中追问甲'), '最终请求应包含网页选中的追问文本');
    assert.ok(!String(lastUser.content).includes(bigText), '超长原文应被归并摘要替代，不再随请求发送');
    const emptyUsers = (lastBody.messages ?? []).filter((m) => m.role === 'user' && !String(m.content ?? '').trim());
    assert.deepEqual(emptyUsers, [], '最终请求里不应有空的用户消息');
    assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应发出任何错误');
  });
}

// (o) R4 历史空轮占位：旧数据里存过的空用户消息（无 quotes/stamp，或追问条目缺 id/text
//     被拼装丢弃）不再把整场对话锁死——历史轮用固定占位补位、下一轮照常发出；空轮拦截
//     只针对最新一轮。
{
  const sessionId = 'qo';
  setupSession(sessionId, [
    { role: 'user', content: '', ts: 1000 },
    { role: 'assistant', content: '旧回答。', ts: 2000 },
    { role: 'user', content: '接着说说这一页的要点。', ts: 3000, stamp: pageStamp },
    { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 3001 },
  ]);
  await test('port-o-历史空轮占位照常发出', '历史里有空轮的旧会话：正常收尾（done）、≥1 次请求、无 error，历史轮 user content 为固定占位「（这一轮没有文字内容）」、请求里无空 user 消息', async () => {
    turnHandler = () => chatAnswer('QO_DONE');
    const res = await runQuoteTurn(sessionId);
    assert.equal(res.terminal.type, 'done', `应正常收尾，实际 ${res.terminal.type}：${res.terminal.message ?? ''}`);
    assert.ok(res.requests.length >= 1, `应发出请求，实际 ${res.requests.length}`);
    assert.equal(res.events.filter((e) => e.type === 'error').length, 0, '不应发出任何错误');
    const body = res.requests[res.requests.length - 1];
    const users = (body.messages ?? []).filter((m) => m.role === 'user');
    const placeholderTurn = users.find((m) => m.content === '（这一轮没有文字内容）');
    assert.ok(placeholderTurn, '历史空轮应为固定占位文字');
    const emptyUsers = users.filter((m) => !String(m.content ?? '').trim());
    assert.deepEqual(emptyUsers, [], '请求里不应有空 user 消息');
    const lastUser = lastUserOf(body);
    assert.ok(String(lastUser.content).includes('接着说说这一页的要点。'), '最新一轮照常携带');
  });
}

// (p) R4 拦截口径收窄：只有最新一轮 user 消息为空才拦下（本次拼装丢了内容）；
//     历史空轮不触发。
{
  const sessionId = 'qp';
  setupSession(sessionId, [
    { role: 'user', content: '', ts: 1000 },
    { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 1001 },
  ]);
  await test('port-p-最新一轮为空拦截零请求', '最新一轮 user 消息为空（无任何追问）→ error 文案逐字、fetch 0 次、error 是唯一事件', async () => {
    turnHandler = () => chatAnswer('P不应被发到模型');
    const res = await runQuoteTurn(sessionId);
    assert.equal(res.terminal.type, 'error', `应以 error 收尾，实际 ${res.terminal.type}`);
    assert.equal(res.terminal.message, '最新一轮的用户消息拼装后为空，本次已在发送前拦下（没有发给模型）。请把问题直接输入到下方输入框重新发送；如果再次出现，请保留这场对话并反馈。', '错误文案应逐字相等');
    assert.equal(res.requests.length, 0, `不应发出任何网络请求，实际 fetch ${res.requests.length} 次`);
    assert.equal(res.events.length, 1, `error 应是唯一事件，实际 ${res.events.length} 个`);
  });
}

const failed = results.filter((r) => !r.pass);
console.log(`\nASSERTIONS total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
if (failed.length) process.exitCode = 1;
