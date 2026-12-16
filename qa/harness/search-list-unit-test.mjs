// 白盒单测：「搜索记录按需加载」——历史清单常驻、不跨轮回放、预算截断、read_chat_reference 完整记录。
// 写法同 chat-on-demand-verify-qa.mjs：esbuild 内存打包真实 TS 模块、经真实 chat Port 与
// buildLlmMessages 重建请求体，不联网、不开浏览器、不调真实模型。
// 覆盖：
//   N1 三协议下，搜索轮之后的新轮次请求不含历史轮次 web_search_call / reasoning / function_call 痕迹；
//   N2 回答原样 + 清单（搜索词 / 全部来源标题+链接+完整片段 / 轮次号）；缺 output 的旧会话不报错；
//   N3/R2 清单合计预算 SEARCH_LIST_BUDGET=36000：最近优先；放不下完整清单的轮次按来源顺序截断
//      （表头/搜索词/指引保留并说明条数），连表头＋搜索词＋指引都放不下才降级薄摘要；贴线全保留；
//   R1 畸形存储 trace（sources/citations/output 非数组、字段非字符串、条目非对象）按不可信输入处理：
//      请求构建与 read_chat_reference turn=N 均不抛错、回答文字保留；
//   R3 终态工具轮（present_note_draft）落盘 search.output 保留：清单带搜索词、完整记录带思考过程、
//      function_call / function_call_output 不渲染；
//   N4 read_chat_reference turn=N（真实执行路径）返回完整搜索记录，function_call 条目不渲染，超长可分页；
//   N5 同轮搜索续答请求与最近一次录制的基线逐项一致（qa/harness/fixtures/ 下基线由 --record-baseline
//      按当前代码实录；上次录制基于 e0b9249，因系统提示词在其后随功能更新已过时，2026-12-11 于
//      b9198cb 重录）；
//      没有搜索的会话请求与最近一次录制的基线逐字节一致（系统提示「当前日期」行随运行日变化，比对时掩码）。
// 用法：node qa/harness/search-list-unit-test.mjs [--self-check] [--record-baseline]
//   默认              正向断言 + 反向验证一并执行（两种模式都先完整采集正向夹具），绝不写任何文件
//   --self-check      只记录反向验证结果（人为制造违规：重新挂回 responsesOutput / 截断片段 / 删回答 /
//                     无视预算塞清单 / 模拟旧实现清空终态轮 output / 篡改请求体，对应断言必须失败）
//   --record-baseline 按当前代码重新采集两份基线并写回 qa/harness/fixtures/ 下两个 JSON
//                     （UTF-8、LF、末尾一个换行、note 键在前，重复录制逐字节相同）；录制完成后
//                     请再用默认方式运行一遍，确认全部断言与反向验证通过。
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const onlySelfCheck = process.argv.includes('--self-check');
const recordBaseline = process.argv.includes('--record-baseline');
if (recordBaseline && onlySelfCheck) {
  console.error('--record-baseline 与 --self-check 不能同时使用');
  process.exit(1);
}
const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');

const bundle = await build({
  stdin: {
    contents: `
export { registerChatPort, buildLlmMessages, CHAT_TOOLS } from './src/background/chat';
export { streamChat } from './src/lib/llm';
export { safeSearchSources } from './src/shared/search-format';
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
const { registerChatPort, buildLlmMessages, CHAT_TOOLS, safeSearchSources } = mod;

// ---- 隔离内存 Chrome 环境（同 chat-on-demand-verify-qa.mjs）----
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

const PORT = 47841;
const LIMITS = { contextWindow: 128_000, maxInputTokens: 96_000, maxOutputTokens: 4096 };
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
    return turnHandler(body, turnReqIdx++, url.pathname);
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

function setupEnv({ sessionId, protocol = 'chat-completions', limits = LIMITS, messages = [] }) {
  localStore.clear();
  syncStore.clear();
  localStore.set('ps.modelProfiles.local', [{
    id: 'sl-p', name: 'SL', provider: '自定义', protocol,
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'sl-model', limits,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'sl-p' });
  localStore.set('ps.sessions', [sessionId]);
  localStore.set(`ps.s.${sessionId}`, { id: sessionId, title: 'SL 会话', messages: structuredClone(messages), createdAt: 1, updatedAt: 1 });
  outgoing = [];
}

async function runTurn(sessionId, text, handler, { appendUser = true } = {}) {
  const startIdx = outgoing.length;
  const mid = `m_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  if (appendUser) {
    const s = localStore.get(`ps.s.${sessionId}`);
    s.messages.push({ role: 'user', content: text, ts: 9000, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } });
    s.messages.push({ role: 'assistant', content: '', mid, ts: 9000 });
    localStore.set(`ps.s.${sessionId}`, s);
  }
  turnHandler = handler;
  turnReqIdx = 0;
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
  onConnect.call(port);
  const terminal = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { port.onMessage.call({ type: 'chat.stop' }); reject(new Error('chat port timeout')); }, 20_000);
    port.postMessage = (ev) => {
      if (!['done', 'error'].includes(ev.type)) return;
      clearTimeout(timer);
      resolve(ev);
    };
    port.onMessage.call({
      type: 'chat.start', sessionId, mid, session: localStore.get(`ps.s.${sessionId}`),
      pageCtx: { isBili: false, title: '资讯页', url: 'https://example.invalid/tech' },
    });
  });
  turnHandler = null;
  if (terminal.type !== 'done') throw new Error(`turn failed: ${terminal.message}`);
  // 落盘回写（与页面侧 done 处理同口径）：assistant 占位消息替换为最终回答及 note/search
  {
    const s = localStore.get(`ps.s.${sessionId}`);
    const idx = s.messages.findIndex((m) => m.mid === mid);
    if (idx >= 0) {
      s.messages[idx] = {
        role: 'assistant', content: terminal.full ?? '', ts: 9100, mid,
        ...(terminal.note ? { note: terminal.note } : {}),
        ...(terminal.search ? { search: terminal.search } : {}),
      };
      localStore.set(`ps.s.${sessionId}`, s);
    }
  }
  return { terminal, requests: outgoing.slice(startIdx) };
}

// ---- SSE 夹具（三协议）----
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
function messagesAnswer(text) {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

// ---- 合成搜索痕迹（历史轮，含 reasoning / function_call / 长片段标记）----
const LONG_SNIPPET = '片段'.repeat(80) + 'FULL_SNIPPET_TAIL_MARKER'; // 161 字，远超旧 120 字截断线
function searchTrace({ turn, withOutput = true } = {}) {
  return {
    provider: `http://127.0.0.1:${PORT}/v1`, model: 'sl-model', searched: true,
    sources: Array.from({ length: 6 }, (_, i) => ({ url: `https://example.invalid/sl${turn}-${i}`, title: `来源${turn}-${i}`, snippet: i === 0 ? LONG_SNIPPET : `片段${turn}-${i}` })),
    citations: [{ url: 'https://example.invalid/sl-cited', title: '被引来源', start: 0, end: 9 }],
    ...(withOutput ? { output: [
      { type: 'web_search_call', id: `ws${turn}`, status: 'completed', action: { type: 'search', query: `搜索词甲${turn}` } },
      { type: 'web_search_call', id: `ws${turn}b`, status: 'completed', action: { type: 'search', query: `搜索词甲${turn}` } },
      { type: 'web_search_call', id: `ws${turn}c`, status: 'completed', action: { type: 'search', query: `搜索词乙${turn}` } },
      { type: 'function_call', call_id: `cfc${turn}`, name: 'refresh_page', arguments: '{}' },
      { type: 'function_call_output', call_id: `cfc${turn}`, output: 'FC_RECEIPT_MUST_NOT_RENDER' },
      { type: 'reasoning', id: `rs${turn}`, content: [{ type: 'reasoning_text', text: `REASONING_TEXT_${turn}` }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `回答${turn}` }] },
    ] } : { output: [] }),
  };
}
const searchSession = (turns) => ({
  id: 'seed', pinnedSources: [],
  messages: turns.flatMap((n) => [
    { role: 'user', content: `问题${n}`, ts: n * 10, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
    { role: 'assistant', content: `回答${n}`, ts: n * 10 + 1, search: searchTrace({ turn: n }) },
  ]),
});

const LIST_HEADER = (n) => `【第 ${n} 轮联网搜索结果清单】`;
const listBlock = (content) => {
  const i = content.indexOf('\n\n【第 ');
  return i < 0 ? '' : content.slice(i);
};

// ---- 基线（qa/harness/fixtures/ 下由 --record-baseline 按当时代码实录，比对即「与最近一次录制的
//      基线逐项／逐字节一致」，用来钉住「同轮搜索续答请求」与「无搜索会话请求」不被后续改动意外
//      改动；最近一次录制依据提交 b9198cb、日期 2026-12-11——上次基于 e0b9249 的录制因系统提示词
//      在其后随功能更新已过时，故重录）----
// 日期行掩码：系统提示含「当前日期：YYYY-MM-DD（时区）」，随运行日与本机时区变化。须整段掩掉
// 且不误伤日期行之后的【资料目录】等后续内容——旧实现用 /当前日期：[^\n]*$/ 只能掩「字符串末尾」
// 的日期行，无搜索场景日期行后面还有目录，掩码从未生效，旧基线把录制日硬编码了进去。
const maskDate = (s) => String(s).replace(/当前日期：\d{4}-\d{2}-\d{2}（[^）]*）/g, '当前日期：DATE');
const BASELINE_NO_SEARCH_FILE = 'qa/harness/fixtures/search-list-baseline-no-search.json';
const BASELINE_SAME_TURN_FILE = 'qa/harness/fixtures/search-list-baseline-same-turn.json';
const BASELINE_NOTE_TAIL = '录制依据：路 D「读全改默认」分支（feat/read-full-default，2026-12-16），用 --record-baseline 按当前代码实录；系统提示词在 b9198cb 之后随路 D 更新（read_video_feedback 整体读取指引），旧基线（b9198cb 实录）已过时，故重录。';
const NOTE_SAME_TURN = `同轮搜索续答第 2 个请求的完整 input（responses 协议，经真实 chat Port；日期行掩码）。${BASELINE_NOTE_TAIL}`;
const NOTE_NO_SEARCH = `buildLlmMessages 无搜索会话输出（JSON.stringify(messages, null, 1)），日期行掩码。${BASELINE_NOTE_TAIL}`;
const baselineNoSearch = JSON.parse(fs.readFileSync(path.join(root, BASELINE_NO_SEARCH_FILE), 'utf8'));
const baselineSameTurn = JSON.parse(fs.readFileSync(path.join(root, BASELINE_SAME_TURN_FILE), 'utf8'));
/** 基线写盘：UTF-8、LF（JSON.stringify 不产生 CR）、文件末尾恰好一个换行、note 键在前（对象插入序）。 */
function writeBaseline(relFile, doc) {
  fs.writeFileSync(path.join(root, relFile), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

// ---- 判定（正向与反向共用）----
function checkProtocolClean(body, protocol) {
  const violations = [];
  if (protocol === 'responses') {
    for (const item of body.input ?? []) {
      if (['web_search_call', 'reasoning', 'function_call', 'function_call_output'].includes(item.type)) {
        violations.push(`input.${item.type}`);
      }
    }
  } else if (protocol === 'chat-completions') {
    for (const m of body.messages ?? []) {
      if (m.role === 'tool') violations.push('role:tool');
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) violations.push('assistant.tool_calls');
    }
  } else {
    for (const m of body.messages ?? []) {
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type === 'tool_use' || b.type === 'tool_result' || b.type === 'thinking' || b.type === 'redacted_thinking') violations.push(`block.${b.type}`);
      }
    }
  }
  return violations;
}
const checkNoSearchMarkers = (body) => {
  const raw = JSON.stringify(body);
  const bad = [];
  for (const marker of ['REASONING_TEXT_', 'FC_RECEIPT_MUST_NOT_RENDER', '"web_search_call"']) {
    if (raw.includes(marker)) bad.push(marker);
  }
  return bad;
};
const checkListShape = (content, turn, { queries = true } = {}) => {
  const problems = [];
  if (!content.startsWith(`回答${turn}\n\n${LIST_HEADER(turn)}`)) problems.push(`回答原样 + 轮次号 ${turn} 不成立`);
  if (queries && !content.includes(`搜索词：搜索词甲${turn} / 搜索词乙${turn}`)) problems.push('搜索词缺失或未去重');
  if (queries === false && content.includes('搜索词：')) problems.push('缺 output 时不应有搜索词行');
  if (!content.includes(`1. 来源${turn}-0｜https://example.invalid/sl${turn}-0`)) problems.push('来源格式/首条缺失');
  if (!content.includes(LONG_SNIPPET)) problems.push('完整片段缺失（疑似截断）');
  if (!content.includes(`需要更完整的记录时，用 read_chat_reference 的 turn=${turn} 读取。`)) problems.push('缺 read_chat_reference 指引');
  if (content.includes('摘要片段：（无）')) problems.push('不该出现无片段占位');
  return problems;
};
const TRUNC_NOTE = '来源较多，清单只列出前';
const THIN_SUMMARY = '【先前搜索摘要，仅供参考】';
const listUsedChars = (all) => all.filter((m) => m.role === 'assistant' && listBlock(m.content))
  .reduce((sum, m) => sum + listBlock(m.content).length, 0);
/** 三轮各 ~17.8k 清单场景：最近两轮完整保留，最旧轮放不下完整清单但放得下最小块 → 截断保留（0 条来源）不降级 */
const checkBudget = (all) => {
  const answers = all.filter((m) => m.role === 'assistant');
  const problems = [];
  const used = listUsedChars(all);
  if (used > 36000) problems.push(`清单合计 ${used} 超预算`);
  if (!listBlock(answers[2].content) || !listBlock(answers[1].content)) problems.push('最近两轮清单应完整保留');
  if (!answers[2].content.includes(`6. 来源3-5｜https://example.invalid/sl3-5`)) problems.push('次新轮 6 条来源应完整');
  if (!listBlock(answers[0].content)) problems.push('最旧轮应保留截断后的清单块（最小块）');
  if (!answers[0].content.includes(`完整记录用 read_chat_reference 的 turn=1 读取。`)) problems.push('0 条截断块应带说明行（含读取指引）');
  if (answers[0].content.includes('需要更完整的记录时')) problems.push('截断块不应再带通用指引');
  if (answers[0].content.includes('来源：')) problems.push('0 条截断块不应留空的来源表');
  if (answers[0].content.includes(TRUNC_NOTE)) problems.push('0 条来源的最小截断块不应带条数说明');
  if (answers[0].content.includes(THIN_SUMMARY)) problems.push('放得下最小块时不应降级薄摘要');
  return { problems, used };
};

// ---- R1 共享：畸形 trace 变体与判定（正向与反向验证同一套） ----
const malformedSession = (over) => ({
  id: 'mal', pinnedSources: [],
  messages: [
    { role: 'user', content: '问题1', ts: 1, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
    { role: 'assistant', content: '回答1', ts: 2, search: over },
    { role: 'user', content: '追问', ts: 3, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
  ],
});
const malformedVariants = () => {
  const base = () => searchTrace({ turn: 1 });
  return {
    'sources-not-array': (() => { const t = base(); t.sources = 'not-an-array'; return t; })(),
    'source-fields-not-string': (() => { const t = base(); t.sources = [{ url: 123 }, { url: 'https://example.invalid/x', title: 5, snippet: { a: 1 } }, null, 'x', { url: 'https://example.invalid/ok' }]; return t; })(),
    'citations-not-array': (() => { const t = base(); t.citations = 'bad'; return t; })(),
    'citation-entries-malformed': (() => { const t = base(); t.citations = [{ url: 9, title: 8 }, null, 'x', { title: '只无链接' }]; return t; })(),
    'output-not-array': (() => { const t = base(); t.output = { a: 1 }; return t; })(),
    'output-items-not-object': (() => { const t = base(); t.output = ['x', 3, null, { type: 'web_search_call' }]; return t; })(),
    'all-fields-missing': (() => { const t = base(); delete t.sources; delete t.citations; delete t.output; return t; })(),
  };
};
const checkMalformedVariants = (build) => {
  const details = [];
  let ok = true;
  for (const [name, over] of Object.entries(malformedVariants())) {
    try {
      const all = build(malformedSession(over));
      const a = all.find((m) => m.role === 'assistant');
      if (!a || !a.content.startsWith('回答1')) throw new Error('回答文字未保留');
      if (JSON.stringify(all).includes('REASONING_TEXT_1') || JSON.stringify(all).includes('FC_RECEIPT_MUST_NOT_RENDER')) throw new Error('畸形 output 残留进了请求');
    } catch (e) { ok = false; details.push(`${name}: ${e.message}`); }
  }
  return { ok, details };
};

// ---- R2② 共享：倒挂场景判定（最新轮截断占满预算、更旧轮降级薄摘要、合计不超预算） ----
const checkInversion = (all) => {
  const answers = all.filter((m) => m.role === 'assistant');
  const oldest = answers[0];
  const newest = answers.at(-1);
  const used = listUsedChars(all);
  const noteM = /来源较多，清单只列出前 (\d+)／共 (\d+) 条/.exec(listBlock(newest.content));
  assert(listBlock(newest.content) && listBlock(newest.content).length <= 36000, '最新轮截断块缺失或超预算');
  assert(newest.content.includes('搜索词：搜索词甲2 / 搜索词乙2') && !newest.content.includes(THIN_SUMMARY), '最新轮应保留截断清单（带搜索词）且非薄摘要');
  assert(!newest.content.includes('需要更完整的记录时'), '截断块不应重复通用指引（说明行已含读取指引）');
  assert(oldest.content.includes(THIN_SUMMARY) && !listBlock(oldest.content), '更旧轮应降级薄摘要');
  assert(used <= 36000 && used > 35000, `清单合计 ${used} 应接近且不超过 36000`);
  assert(!!noteM && Number(noteM[1]) > 0 && Number(noteM[2]) === 50, '最新轮截断说明应保留条数');
  return { used, noteM };
};

// ---- 断言收集 ----
const assertions = [];
const selfChecks = [];
// 仅自检模式下正向场景仍要完整执行（采集夹具），只是不记录正向断言——
// 反向验证必须建立在真实正向夹具上，缺夹具的注入不得算通过
let captureOnly = false;
// 场景内 record 失败计数：test 包装据此决定包装行打 FAIL 还是 PASS（避免「FAIL 后紧跟 PASS 同场景」）
let recordFailures = 0;
function record(id, pass, detail) {
  if (captureOnly) return;
  if (!pass) recordFailures++;
  assertions.push({ id, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id}`);
  if (!pass) console.log(`  -> ${detail}`);
}
function selfCheck(id, target, injected, fn) {
  let pass = false;
  let detail = '';
  try { fn(); detail = '注入违规后判定仍通过（断言无效）'; }
  catch (e) { pass = true; detail = `注入后判定按预期失败：${String(e.message).slice(0, 90)}`; }
  selfChecks.push({ id, target, injected, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} (self-check)`);
  if (!pass) console.log(`  -> ${detail}`);
}
/** 组合用例包装：fn 内断言抛错或任一 record 失败，包装行打 FAIL（仅自检采集模式下不记正向断言） */
async function test(name, fn) {
  const failuresBefore = recordFailures;
  try { await fn(); }
  catch (e) { record(name, false, e.message); }
  if (captureOnly) return;
  const failedInside = recordFailures > failuresBefore;
  console.log(`${failedInside ? 'FAIL' : 'PASS'} ${name}`);
  if (failedInside) process.exitCode = 1;
}

// ---- 正向场景结果（供反向验证复用）----
const capturedN1 = {}; // protocol -> turn2 request body
const n1Session = () => searchSession([1, 2]);
const capturedN4 = {};
const capturedN5 = {};
const capturedR3 = {};
const capturedR2b = {}; // R2② 倒挂场景的构建结果（供 SC-R2 注入）

async function runPositive() {
  // N1：三协议（真实 Port 路径）—— 搜索轮之后的新轮次请求无历史 web_search_call/reasoning/function_call
  for (const protocol of ['responses', 'chat-completions', 'messages']) {
    const sessionId = `n1-${protocol}`;
    setupEnv({ sessionId, protocol, messages: n1Session().messages });
    const answer = protocol === 'responses' ? () => responsesAnswer('N1_ANSWER')
      : protocol === 'messages' ? () => messagesAnswer('N1_ANSWER')
      : () => chatAnswer('N1_ANSWER');
    const res = await runTurn(sessionId, '追问：新的问题。', answer);
    const body = res.requests[0];
    capturedN1[protocol] = body;
    const v = checkProtocolClean(body, protocol);
    const markers = checkNoSearchMarkers(body);
    const assistantText = protocol === 'responses'
      ? (body.input ?? []).find((m) => m.role === 'assistant')?.content ?? ''
      : JSON.stringify((body.messages ?? []).find((m) => m.role === 'assistant')?.content ?? '');
    record(`N1-${protocol}-no-stale-search-items`,
      v.length === 0 && markers.length === 0 && assistantText.includes(LIST_HEADER(1)) && assistantText.includes(`回答1`),
      v.length || markers.length
        ? `违规：${[...v, ...markers].join(', ')}`
        : `${protocol} 新轮次请求干净：无历史 web_search_call/reasoning/function_call 痕迹，历史搜索轮以「回答+清单」文本形态存在`);
  }

  // N2：buildLlmMessages 直查清单形状（含去重搜索词、完整片段、轮次号）+ 缺 output 旧会话
  {
    const all = buildLlmMessages(n1Session());
    const [a1, a2] = all.filter((m) => m.role === 'assistant');
    const p1 = checkListShape(a1.content, 1);
    const p2 = checkListShape(a2.content, 2);
    record('N2-list-shape-and-turn-numbers', p1.length === 0 && p2.length === 0,
      p1.length + p2.length ? [...p1, ...p2].join('; ') : '两轮清单形状正确：回答原样、搜索词去重按序、6 条来源含完整片段、轮次号 1/2、带回查指引');
    record('N2-read-chat-reference-description-mentions-record',
      CHAT_TOOLS.find((t) => t.function.name === 'read_chat_reference').function.description.includes('完整搜索记录'),
      'read_chat_reference 工具描述已写明可读完整搜索记录');
  }
  {
    const t = searchTrace({ turn: 1, withOutput: false });
    const sess = { id: 'x', pinnedSources: [], messages: [
      { role: 'user', content: '问题1', ts: 1, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答1', ts: 2, search: t },
      { role: 'user', content: '追问', ts: 3, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
    ] };
    let all = null;
    try { all = buildLlmMessages(sess); } catch (e) { all = null; }
    const a = all?.find((m) => m.role === 'assistant');
    const p = a ? checkListShape(a.content, 1, { queries: false }) : ['构建抛错'];
    record('N2-legacy-no-output-session-ok', !!a && p.length === 0,
      p.length ? p.join('; ') : '缺 output 的旧会话不报错：清单只有来源无搜索词行');
  }

  // R1：畸形存储数据按不可信输入处理——请求构建与 read_chat_reference turn=N 均不抛错、回答文字保留。
  // 每个变体走两条真实路径：buildLlmMessages 直构 + 经真实 chat Port 调 read_chat_reference。
  {
    const r1 = checkMalformedVariants(buildLlmMessages);
    record('R1-malformed-trace-build-ok', r1.ok,
      r1.ok ? `7 类畸形 trace（sources 非数组 / 来源字段非字符串 / citations 非数组与条目畸形 / output 非数组与条目非对象 / 字段全缺）构建均不抛错、回答原样保留` : r1.details.join(' | '));

    // read_chat_reference turn=1 走真实 Port 路径：最恶劣的畸形组合下不抛错、回执含回答文字
    setupEnv({ sessionId: 'r1mal', protocol: 'chat-completions', messages: malformedSession({ ...(() => { const t = searchTrace({ turn: 1 }); t.sources = 'not-an-array'; t.citations = 'bad'; t.output = { a: 1 }; return t; })() }).messages });
    let malformedReceipt = '';
    try {
      const res = await runTurn('r1mal', '读第 1 轮的搜索记录。', (body, i) => {
        if (i === 0) return chatTool('read_chat_reference', { turn: 1 }, 'call_r1mal');
        malformedReceipt = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_r1mal')?.content ?? '';
        return chatAnswer('R1MAL_DONE');
      });
      record('R1-malformed-read-chat-reference-ok',
        res.terminal.full.includes('R1MAL_DONE') && malformedReceipt.includes('第 1 轮问答') && malformedReceipt.includes('回答1'),
        malformedReceipt.includes('回答1') ? `畸形 trace 下 turn=1 回执正常（${malformedReceipt.length} 字，含问答文字）` : `回执异常：${malformedReceipt.slice(0, 80)}`);
    } catch (e) {
      record('R1-malformed-read-chat-reference-ok', false, `read_chat_reference 抛错：${e.message}`);
    }

    // R1 补充：薄摘要路径（safeSearchSources）同样按不可信输入处理。
    // 场景同 R2② 级联：畸形旧轮被更新的清单挤到「表头＋搜索词＋指引」都放不下 → 降级薄摘要
    // → formatSearchSummary → safeSearchSources——旧实现对非数组 sources/citations 在此抛错。
    {
      const fine = searchTrace({ turn: 2 });
      fine.sources = Array.from({ length: 50 }, (_, i) => ({ url: `https://example.invalid/fn-${i}`, title: `细来源${i}` }));
      const huge = searchTrace({ turn: 3 });
      huge.sources = Array.from({ length: 50 }, (_, i) => ({ url: `https://example.invalid/hv-${i}`, title: `巨来源${i}`, snippet: '巨'.repeat(1900) }));
      const malformedOldest = (over) => {
        const t = searchTrace({ turn: 1 });
        t.output = [{ type: 'web_search_call', id: 'ws_mal', status: 'completed', action: { type: 'search', query: '问'.repeat(100) } }];
        return { ...t, ...over };
      };
      const degradationSession = (oldestOver) => ({ id: 'r1deg', pinnedSources: [], messages: [
        { role: 'user', content: '问题1', ts: 1, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
        { role: 'assistant', content: '回答1', ts: 2, search: malformedOldest(oldestOver) },
        { role: 'user', content: '问题2', ts: 3, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
        { role: 'assistant', content: '回答2', ts: 4, search: fine },
        { role: 'user', content: '问题3', ts: 5, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
        { role: 'assistant', content: '回答3', ts: 6, search: huge },
        { role: 'user', content: '追问', ts: 7, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      ] });
      const degradeCases = [
        ['sources-非数组对象', { sources: { 0: { url: 'https://example.invalid/m1' } } }],
        ['citations-非数组对象', { sources: [], citations: { a: 1 } }],
      ];
      let degradeOk = true;
      const degradeDetails = [];
      for (const [name, over] of degradeCases) {
        try {
          const all = buildLlmMessages(degradationSession(over));
          const a1 = all.filter((m) => m.role === 'assistant')[0];
          if (!a1 || !a1.content.startsWith('回答1')) throw new Error('回答文字未保留');
        } catch (e) { degradeOk = false; degradeDetails.push(`${name}: ${e.message}`); }
      }
      record('R1-malformed-thin-summary-path-ok', degradeOk,
        degradeOk ? `畸形旧轮（sources/citations 非数组对象）+ 后续清单占满预算触发薄摘要路径：buildLlmMessages 不抛错、回答保留（防护后按缺失处理，畸形轮薄摘要为空）` : degradeDetails.join(' | '));
    }

    // R1 对照：safeSearchSources 对合法数据的返回值与改动前实现逐项一致（界面渲染共用此函数）
    {
      const legacySafeSearchSources = (search) => {
        if (!search) return [];
        const all = [...(search.citations ?? []), ...(search.sources ?? [])];
        const seen = new Set();
        const out = [];
        for (const source of all) {
          if (typeof source.url !== 'string') continue;
          let url;
          try { url = new URL(source.url); } catch { continue; }
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
          const href = url.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
          if (seen.has(href)) continue;
          seen.add(href);
          out.push({ url: href, ...(typeof source.title === 'string' && source.title ? { title: source.title } : {}), ...('snippet' in source && typeof source.snippet === 'string' && source.snippet ? { snippet: source.snippet } : {}) });
        }
        return out;
      };
      const c1 = { url: 'https://example.invalid/cited', title: '被引来源', start: 0, end: 9 };
      const sDup = { url: 'https://example.invalid/dup', title: '重复', snippet: '同一链接出现两次' };
      const legalInputs = [
        {},
        { citations: [c1], sources: [] },
        { citations: [], sources: [{ url: 'https://example.invalid/a', title: 'A', snippet: '片段 A' }] },
        { citations: [c1], sources: [{ url: 'https://example.invalid/dup', title: '重复' }, sDup] },
        { citations: [c1, { url: 'https://example.invalid/cited2' }], sources: [{ url: 'https://example.invalid/(with-parens)/x', title: '括号链接' }] },
        { citations: [], sources: [{ url: 'ftp://example.invalid/f', title: '非 http' }, { url: 'https://user:pass@example.invalid/cred' }, { url: 'https://example.invalid/nt' }, { url: 'https://example.invalid/ns', snippet: '' }] },
      ];
      let legacyOk = true;
      for (const input of legalInputs) {
        const a = safeSearchSources(input);
        const b = legacySafeSearchSources(input);
        try { assert.deepEqual(a, b); } catch (e) { legacyOk = false; console.error(`  safeSearchSources 对照失败：${JSON.stringify(input)} → 新 ${JSON.stringify(a)} / 旧 ${JSON.stringify(b)}`); }
      }
      record('R1-safe-search-sources-legacy-equal', legacyOk,
        legacyOk ? `safeSearchSources 在 ${legalInputs.length} 组合法输入（混合 citations/sources、重复链接、括号链接、非 http、凭据链接、带/不带 title 与 snippet）下输出与改动前实现逐项一致` : '对照失败，见上方明细');
    }
  }

  // N3：3 个搜索轮清单合计超预算 → 最近优先、放不下的旧轮截断保留、合计不超预算；贴线全保留
  {
    const big = (n) => searchSession([n]).messages[1];
    const mk = (snippet) => ({ id: 'b', pinnedSources: [], messages: [
      { role: 'user', content: '问题1', ts: 1, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { ...big(1), search: { ...searchTrace({ turn: 1 }), sources: searchTrace({ turn: 1 }).sources.map((s) => ({ ...s, snippet })) } },
      { role: 'user', content: '问题2', ts: 3, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { ...big(2), search: { ...searchTrace({ turn: 2 }), sources: searchTrace({ turn: 2 }).sources.map((s) => ({ ...s, snippet })) } },
      { role: 'user', content: '问题3', ts: 5, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { ...big(3), search: { ...searchTrace({ turn: 3 }), sources: searchTrace({ turn: 3 }).sources.map((s) => ({ ...s, snippet })) } },
      { role: 'user', content: '追问', ts: 7, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
    ] });
    const over = buildLlmMessages(mk('块'.repeat(2900)));
    const r1 = checkBudget(over);
    record('N3-over-budget-newest-first', r1.problems.length === 0 && r1.used > 30000,
      r1.problems.length ? r1.problems.join('; ') : `超预算：清单合计 ${r1.used} ≤ 36000，最近两轮完整保留，最旧轮截断为最小块（非薄摘要）`);
    const exact = buildLlmMessages(mk('贴'.repeat(1900)));
    const answers = exact.filter((m) => m.role === 'assistant');
    const allKept = answers.every((m) => listBlock(m.content));
    const used = answers.reduce((s, m) => s + listBlock(m.content).length, 0);
    record('N3-at-budget-all-kept', allKept && used <= 36000 && !JSON.stringify(exact).includes('【先前搜索摘要'),
      allKept && used <= 36000 ? `贴线：三份清单合计 ${used} ≤ 36000 全保留，无薄摘要` : `allKept=${allKept} used=${used}`);
  }

  // N4a：read_chat_reference turn=1（真实执行路径）——完整搜索记录一次读全；function_call 条目不渲染
  {
    setupEnv({ sessionId: 'n4', protocol: 'chat-completions', messages: searchSession([1]).messages });
    let page1 = '';
    const res = await runTurn('n4', '把第 1 轮的搜索记录完整读出来。', (body, i) => {
      if (i === 0) return chatTool('read_chat_reference', { turn: 1 }, 'call_n4a');
      const toolMsg = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_n4a');
      page1 = toolMsg?.content ?? '';
      return chatAnswer('N4_DONE');
    });
    const problems = [];
    if (!res.terminal.full.includes('N4_DONE')) problems.push('流程未完成');
    if (!page1.includes('第 1 轮问答')) problems.push('缺问答文字标签');
    if (!page1.includes('问题1') || !page1.includes('回答1')) problems.push('缺问答文字');
    if (!page1.includes('【第 1 轮完整搜索记录】')) problems.push('缺完整搜索记录块');
    if (!page1.includes(`搜索词：搜索词甲1 / 搜索词乙1`)) problems.push('缺搜索词（或未去重）');
    if (!page1.includes(LONG_SNIPPET)) problems.push('缺完整片段');
    if (!page1.includes('引用标注：') || !page1.includes('被引来源')) problems.push('缺引用标注');
    if (!page1.includes('思考过程：REASONING_TEXT_1')) problems.push('缺思考过程');
    if (page1.includes('FC_RECEIPT_MUST_NOT_RENDER') || page1.includes('function_call')) problems.push('渲染了书童工具调用条目');
    if (page1.includes('next_offset:')) problems.push('小记录不应分页');
    capturedN4.page1 = page1;
    record('N4-full-record-content', problems.length === 0,
      problems.length ? problems.join('; ') : `turn=1 回执含问答文字 + 完整搜索记录（搜索词/全部来源/引用标注/思考过程），function_call 条目未渲染，小记录不分页（回执 ${page1.length} 字）`);
  }

  // N4b：超大完整记录 → fitReferenceText 分页（next_offset），带 offset 续读不重复开头、能读到结尾
  {
    const hugeTrace = searchTrace({ turn: 1 });
    hugeTrace.sources = Array.from({ length: 60 }, (_, i) => ({ url: `https://example.invalid/huge-${i}`, title: `大来源${i}`, snippet: '块'.repeat(1200) }));
    setupEnv({ sessionId: 'n4b', protocol: 'chat-completions', messages: [
      { role: 'user', content: '问题1', ts: 1, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答1', ts: 2, search: hugeTrace },
    ] });
    let page1 = '';
    let page2 = '';
    let offsetUsed = -1;
    const res = await runTurn('n4b', '读完整搜索记录。', (body, i) => {
      if (i === 0) return chatTool('read_chat_reference', { turn: 1 }, 'call_n4c');
      if (i === 1) {
        const toolMsg = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_n4c');
        page1 = toolMsg?.content ?? '';
        offsetUsed = Number(/next_offset: (\d+)/.exec(page1)?.[1] ?? -1);
        return chatTool('read_chat_reference', { turn: 1, offset: offsetUsed }, 'call_n4d');
      }
      const toolMsg = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_n4d');
      page2 = toolMsg?.content ?? '';
      return chatAnswer('N4B_DONE');
    });
    const firstSource = '1. 大来源0｜https://example.invalid/huge-0';
    const ok = offsetUsed > 0
      && page1.includes('【第 1 轮完整搜索记录】') && page1.includes(firstSource)
      && page2.includes('第 1 轮问答') && page2.includes('思考过程：REASONING_TEXT_1')
      && !page2.includes(firstSource);
    capturedN4.page1 = page1;
    capturedN4.page2 = page2;
    record('N4-pagination-continues', ok,
      ok ? `超大记录触发分页（第 1 页 ${page1.length} 字，next_offset=${offsetUsed}），第 2 页续读含记录结尾（思考过程）且不重复第 1 页开头`
        : `offsetUsed=${offsetUsed} page1=${page1.length} page2=${page2.length} 分页未按预期发生`);
  }

  // R2①：单轮清单自身超预算 → 截断到 ≤ 36000（表头/搜索词/指引/说明保留），不是薄摘要
  await test('R2① 单轮超大清单截断', () => {
    const huge = searchTrace({ turn: 1 });
    huge.sources = Array.from({ length: 40 }, (_, i) => ({ url: `https://example.invalid/big-${i}`, title: `大来源${i}`, snippet: '大'.repeat(1500) }));
    const sess = { id: 'r2a', pinnedSources: [], messages: [
      { role: 'user', content: '问题1', ts: 1, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答1', ts: 2, search: huge },
      { role: 'user', content: '追问', ts: 3, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
    ] };
    const all = buildLlmMessages(sess);
    const a = all.find((m) => m.role === 'assistant');
    const b = listBlock(a.content);
    const noteM = /来源较多，清单只列出前 (\d+)／共 (\d+) 条/.exec(b);
    record('R2a-oversized-list-truncated-not-degraded',
      b && b.length <= 36000 && a.content.includes('搜索词：搜索词甲1 / 搜索词乙1')
        && a.content.includes(`完整记录用 read_chat_reference 的 turn=1 读取。`)
        && !a.content.includes('需要更完整的记录时')
        && !!noteM && !a.content.includes(THIN_SUMMARY)
        && Number(noteM[1]) > 0 && Number(noteM[1]) < Number(noteM[2]) && Number(noteM[2]) === 40
        && a.content.startsWith('回答1\n\n【第 1 轮联网搜索结果清单】'),
      b && b.length <= 36000
        ? `单轮超大清单（约 ${(1500 * 40 + 200).toLocaleString()} 字符）被截断为 ${b.length} 字符：保留前 ${noteM?.[1]}/40 条来源，搜索词在、说明行含读取指引（无重复通用指引），非薄摘要`
        : `截断未生效或超预算：块长=${b?.length ?? 0}`);
  });

  // R2②：倒挂场景（旧轮小清单 + 最新轮超大清单）→ 最新轮截断占满预算，更旧轮放不下最小块 → 降级薄摘要。
  // 造数：最新轮 50×1900 字符片段截断 ~35.2k；中间轮 50 条细粒度来源把剩余额度吃满（截断块贴近额度）；
  // 最旧轮用 100 字搜索词抬高其最小块（表头+搜索词+指引），剩余额度必然放不下 → 按规则降级薄摘要。
  await test('R2② 倒挂场景', () => {
    const huge = searchTrace({ turn: 2 });
    huge.sources = Array.from({ length: 50 }, (_, i) => ({ url: `https://example.invalid/ov-${i}`, title: `超大来源${i}`, snippet: '巨'.repeat(1900) }));
    const fine = searchTrace({ turn: 2 });
    fine.sources = Array.from({ length: 50 }, (_, i) => ({ url: `https://example.invalid/fn-${i}`, title: `细来源${i}` }));
    const oldLongQuery = searchTrace({ turn: 1 });
    oldLongQuery.output = [{ type: 'web_search_call', id: 'ws_old', status: 'completed', action: { type: 'search', query: '问'.repeat(100) } }];
    const sess = { id: 'r2b', pinnedSources: [], messages: [
      { role: 'user', content: '问题1', ts: 1, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答1', ts: 2, search: oldLongQuery },
      { role: 'user', content: '问题2', ts: 3, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答2', ts: 4, search: fine },
      { role: 'user', content: '问题3', ts: 5, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答3', ts: 6, search: huge },
      { role: 'user', content: '追问', ts: 7, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
    ] };
    const all = buildLlmMessages(sess);
    capturedR2b.all = structuredClone(all);
    const { used, noteM } = checkInversion(all);
    record('R2b-inversion-newest-truncated-oldest-degraded', true,
      `最新轮截断前 ${noteM[1]}/50 条、${listBlock(all.filter((m) => m.role === 'assistant').at(-1).content).length} 字符占满预算，中间轮细粒度截断吃满剩余额度，最旧轮放不下最小块降级薄摘要；合计 ${used} ≤ 36000`);
  });

  // R2③：截断后任意请求里清单合计不超预算（混合大小多轮场景）
  await test('R2③ 截断后合计不超预算', () => {
    const round = (turn, snippetLen, count) => {
      const t = searchTrace({ turn });
      t.sources = Array.from({ length: count }, (_, i) => ({ url: `https://example.invalid/mx${turn}-${i}`, title: `混来源${turn}-${i}`, snippet: '混'.repeat(snippetLen) }));
      return t;
    };
    const sess = { id: 'r2c', pinnedSources: [], messages: [
      { role: 'user', content: '问题1', ts: 1, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答1', ts: 2, search: round(1, 200, 40) },
      { role: 'user', content: '问题2', ts: 3, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答2', ts: 4, search: round(2, 1600, 50) },
      { role: 'user', content: '问题3', ts: 5, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答3', ts: 6, search: round(3, 60, 40) },
      { role: 'user', content: '问题4', ts: 7, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: '回答4', ts: 8, search: round(4, 1900, 50) },
      { role: 'user', content: '追问', ts: 9, stamp: { title: '资讯页', url: 'https://example.invalid/tech', text: '', mode: 'failed' } },
    ] };
    const all = buildLlmMessages(sess);
    const used = listUsedChars(all);
    const newestTruncated = /来源较多，清单只列出前 (\d+)／共 50 条/.test(listBlock(all.filter((m) => m.role === 'assistant').at(-1).content));
    record('R2c-truncated-total-within-budget',
      used <= 36000 && used > 20000 && newestTruncated && !JSON.stringify(all).includes('REASONING_TEXT_'),
      `混合 4 轮（小/大/小/大）截断后清单合计 ${used} ≤ 36000，最新轮被截断，历史思考过程零泄漏`);
  });

  // R3：终态工具轮（present_note_draft）原始记录搬独立键（路C）→ 消息上 output 恒空、queries
  // 随消息落盘；下一轮清单带搜索词；turn=1 完整记录带思考过程；function_call / 卡片参数不渲染
  await test('R3 终态工具轮 output 保留', async () => {
    setupEnv({ sessionId: 'r3', protocol: 'responses', messages: [] });
    const r3Search = { type: 'web_search_call', id: 'ws_r3', status: 'completed', action: { type: 'search', query: '终态搜索词' } };
    const r3Reasoning = { type: 'reasoning', id: 'rs_r3', content: [{ type: 'reasoning_text', text: 'R3_REASONING_TEXT' }] };
    const r3Fn = { type: 'function_call', id: 'fc_r3', call_id: 'call_r3note', name: 'present_note_draft', arguments: JSON.stringify({ title: '终态轮笔记', body: 'R3_NOTE_BODY' }) };
    const r3Msg = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'R3_TURN_TEXT', annotations: [] }] };
    const res1 = await runTurn('r3', '搜一下并出一张笔记卡片。', () => responsesSse([r3Search, r3Reasoning, r3Fn, r3Msg], 'R3_TURN_TEXT'));
    const persisted = localStore.get('ps.s.r3').messages.find((m) => m.role === 'assistant' && m.search);
    const srchTypes = (localStore.get('ps.srch.r3')?.[persisted?.mid ?? ''] ?? []).map((it) => it.type);
    capturedR3.sessionMessages = structuredClone(localStore.get('ps.s.r3').messages);
    // 第 2 轮：清单进历史；模型再调 read_chat_reference turn=1 读完整记录
    const r3RefFn = { type: 'function_call', id: 'fc_r3ref', call_id: 'call_r3ref', name: 'read_chat_reference', arguments: '{"turn":1}', status: 'completed' };
    const r3Msg2 = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'R3_CONT', annotations: [] }] };
    const res2 = await runTurn('r3', '把第 1 轮的搜索记录读出来。', (body, i) => {
      if (i === 0) return responsesSse([r3RefFn, r3Msg2], 'R3_CONT');
      capturedR3.receipt = (body.input ?? []).find((it) => it.type === 'function_call_output' && it.call_id === 'call_r3ref')?.output ?? '';
      return responsesAnswer('R3_DONE');
    });
    const historyAssistant = (res2.requests[0].input ?? []).find((it) => it.role === 'assistant' && typeof it.content === 'string')?.content ?? '';
    record('R3-terminal-tool-output-kept-and-rendered',
      !!persisted && persisted.search.output.length === 0 && (persisted.search.queries ?? []).includes('终态搜索词')
        && srchTypes.includes('web_search_call') && srchTypes.includes('function_call')
        && historyAssistant.includes('搜索词：终态搜索词') && !historyAssistant.includes(THIN_SUMMARY)
        && capturedR3.receipt.includes('思考过程：R3_REASONING_TEXT')
        && !capturedR3.receipt.includes('present_note_draft') && !capturedR3.receipt.includes('R3_NOTE_BODY')
        && !capturedR3.receipt.includes('function_call'),
      `终态工具轮原始记录入独立键（${srchTypes.join(',')}），消息 output 恒空、queries=['终态搜索词']；下一轮清单带搜索词（漏写 queries 会导致丢失）；turn=1 完整记录含思考过程、function_call/卡片参数不渲染（回执 ${capturedR3.receipt.length} 字）`);
  });

  // N5：同轮搜索续答请求 = 最近一次录制的基线（逐项一致，日期行掩码）。
  // 基线场景（录制时同样构造）：空会话、不追加用户消息——搜索与工具调用全部由模型同轮发起。
  {
    setupEnv({ sessionId: 'n5', protocol: 'responses', messages: [] });
    const searchItem = { type: 'web_search_call', id: 'ws_base1', status: 'completed', action: { type: 'search', query: '基线搜索词', sources: [{ type: 'url', url: 'https://example.invalid/s1' }] } };
    const fnItem = { type: 'function_call', id: 'fc_base1', call_id: 'call_base1', name: 'read_chat_reference', arguments: '{"turn":1}', status: 'completed' };
    const msgItem = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'BASE_TURN_MESSAGE_TEXT', annotations: [] }] };
    const res = await runTurn('n5', '', (body, i) => {
      if (i === 0) {
        return responsesSse([searchItem, fnItem, msgItem], 'BASE_TURN_MESSAGE_TEXT');
      }
      return responsesAnswer('BASE_FINAL_TEXT');
    }, { appendUser: false });
    assert.equal(res.requests.length, 2, `同轮应产生 2 个请求，实测 ${res.requests.length}`);
    const body = res.requests[1];
    const input2 = structuredClone(body.input);
    for (const item of input2) if (item.role === 'system' && typeof item.content === 'string') item.content = maskDate(item.content);
    capturedN5.input2 = input2;
    if (recordBaseline) {
      writeBaseline(BASELINE_SAME_TURN_FILE, { note: NOTE_SAME_TURN, input2 });
      const reread = JSON.parse(fs.readFileSync(path.join(root, BASELINE_SAME_TURN_FILE), 'utf8'));
      let ok = true;
      try { assert.deepEqual(reread.input2, input2); } catch { ok = false; }
      record('N5-same-turn-continuation-matches-pre-change-baseline', ok,
        ok
          ? `已按当前代码重录 same-turn 基线并回读校验一致（${input2.map((i) => i.type ?? i.role).join(',')}）`
          : `重录异常：回读文件与采集结果不一致`);
    } else {
      const expected = baselineSameTurn.input2;
      let equal = true;
      try { assert.deepEqual(input2, expected); } catch { equal = false; }
      record('N5-same-turn-continuation-matches-pre-change-baseline', equal,
        equal
          ? `同轮续答请求 input 与最近一次录制的基线逐项一致（${input2.map((i) => i.type ?? i.role).join(',')}）——本轮搜索输出（web_search_call/message/function_call + function_call_output）仍随同轮回喂`
          : `与最近一次录制的基线不一致（若系统提示词等请求构建有合理变更，请用 --record-baseline 重录）：实际=${JSON.stringify(input2).slice(0, 400)}…`);
    }
  }

  // 无搜索会话：buildLlmMessages 与最近一次录制的基线逐字节一致（日期行掩码）
  {
    const stamp = { title: '资料页', url: 'https://example.invalid/article', text: '第一段正文。'.repeat(40), mode: 'page', chars: 240, truncated: false };
    const sessA = { id: 'a', pinnedSources: [], messages: [
      { role: 'user', content: '帮我总结这一页的要点。', ts: 1000, stamp },
      { role: 'assistant', content: 'A1_ANSWER：这一页讲了三件事。', ts: 2000 },
      { role: 'user', content: '第二点展开讲讲。', ts: 3000, quotes: [{ id: 'q1', text: 'A1_ANSWER：这一页讲了三件事。', question: '第二点是什么？' }] },
      { role: 'assistant', content: 'A2_ANSWER：第二点是成本结构。', ts: 4000 },
      { role: 'user', content: '好，谢谢。', ts: 5000, stamp: { title: '资料页', url: 'https://example.invalid/article', text: '', mode: 'failed' } },
    ] };
    const built = maskDate(JSON.stringify(buildLlmMessages(sessA), null, 1));
    capturedNoSearch = built;
    if (recordBaseline) {
      writeBaseline(BASELINE_NO_SEARCH_FILE, { note: NOTE_NO_SEARCH, masked: built });
      const reread = JSON.parse(fs.readFileSync(path.join(root, BASELINE_NO_SEARCH_FILE), 'utf8'));
      record('no-search-request-byte-identical', reread.masked === built,
        reread.masked === built ? '已按当前代码重录 no-search 基线并回读校验一致' : '重录异常：回读文件与采集结果不一致');
    } else {
      record('no-search-request-byte-identical', built === baselineNoSearch.masked,
        built === baselineNoSearch.masked ? '无搜索会话的 buildLlmMessages 输出与最近一次录制的基线逐字节一致（日期行掩码）' : '与最近一次录制的基线不一致——无搜索请求构建被意外改动（若属合理变更，请用 --record-baseline 重录）');
    }
  }
}

let capturedNoSearch = '';

// ---- 反向验证 ----
async function runSelfChecks() {
  // SC1：把历史轮 responsesOutput 重新挂回去（responses 协议 N1 场景）→ N1 判定必须失败
  selfCheck('SC-N1-replay-reattached', 'N1-responses-no-stale-search-items',
    '向捕获的新轮次请求 input 重新注入历史 web_search_call / reasoning 项', () => {
      const polluted = structuredClone(capturedN1.responses);
      polluted.input.splice(1, 0, { type: 'web_search_call', id: 'ws1', status: 'completed', action: { type: 'search', query: 'q' } }, { type: 'reasoning', id: 'r1', content: [] });
      const v = checkProtocolClean(polluted, 'responses');
      const m = checkNoSearchMarkers(polluted);
      assert.equal(v.length + m.length, 0, `判定应报违规：${[...v, ...m].join(',')}`);
    });
  // SC2：片段截断到 120 字 → N2 完整片段判定必须失败
  selfCheck('SC-N2-snippet-truncated', 'N2-list-shape',
    '把来源片段截断到 120 字', () => {
      const sess = n1Session();
      sess.messages.forEach((m) => { if (m.search) m.search.sources.forEach((s) => { s.snippet = s.snippet.slice(0, 120); }); });
      const all = buildLlmMessages(sess);
      const p = all.filter((m) => m.role === 'assistant').flatMap((m, i) => checkListShape(m.content, i + 1));
      assert.equal(p.length, 0, `判定应报违规：${p.join(';')}`);
    });
  // SC3：把回答文字去掉 → N2 回答原样判定必须失败
  selfCheck('SC-N3-answer-stripped', 'N2-list-shape',
    '把历史轮回答文字替换为空串', () => {
      const sess = n1Session();
      sess.messages.forEach((m) => { if (m.role === 'assistant') m.content = ''; });
      const all = buildLlmMessages(sess);
      const p = all.filter((m) => m.role === 'assistant').flatMap((m, i) => checkListShape(m.content, i + 1));
      assert.equal(p.length, 0, `判定应报违规：${p.join(';')}`);
    });
  // SC4：给最旧轮重挂被挤掉的清单（模拟无视预算）→ N3 预算判定必须失败
  selfCheck('SC-N4-budget-ignored', 'N3-over-budget',
    '把最旧轮被预算挤掉的清单块重新拼回其内容', () => {
      const over = buildLlmMessages(n1Session());
      const answers = over.filter((m) => m.role === 'assistant');
      answers[0].content += listBlock(answers[answers.length - 1].content);
      const r = checkBudget(over);
      assert.equal(r.problems.length, 0, `判定应报违规：${r.problems.join(';')}`);
    });
  // SC5：分页回执缺思考过程（模拟记录不完整）→ N4 内容判定必须失败
  selfCheck('SC-N5-record-incomplete', 'N4-full-record-content',
    '从第 1 页回执中删掉思考过程与片段', () => {
      const polluted = capturedN4.page1.replace(/思考过程：[^\n]*/, '').replace(LONG_SNIPPET, '（截断）');
      assert.ok(polluted.includes('思考过程：'), '判定应报缺思考过程');
      assert.ok(polluted.includes(LONG_SNIPPET), '判定应报缺完整片段');
    });
  // SC6：篡改同轮续答请求（多塞一项）→ N5 基线对照必须失败
  selfCheck('SC-N6-same-turn-mutated', 'N5-same-turn-continuation',
    '向同轮续答请求 input 追加一项历史 function_call', () => {
      const polluted = structuredClone(capturedN5.input2);
      polluted.splice(1, 0, { type: 'function_call', call_id: 'stale', name: 'x', arguments: '{}' });
      assert.deepEqual(polluted, baselineSameTurn.input2, '与基线应不一致');
    });
  // SC7：篡改无搜索会话请求 → 逐字节一致判定必须失败
  selfCheck('SC-N7-no-search-mutated', 'no-search-byte-identical',
    '向无搜索会话的历史回答追加一个字符', () => {
      assert.equal(capturedNoSearch + 'x', baselineNoSearch.masked, '与基线应不一致');
    });
  // SC-R1：R1 判定须能抓住真实违规——用必然抛错的 build 函数模拟「未防护实现」，畸形组判定必须报失败
  selfCheck('SC-R1-malformed-detected', 'R1-malformed-trace-build-ok',
    '把 build 换成必然抛错的实现（模拟无防护代码碰到畸形 trace）', () => {
      const r = checkMalformedVariants(() => { throw new Error('object is not iterable（模拟未防护实现）'); });
      assert.equal(r.ok, true, `畸形组判定应报失败，实际 ok=${r.ok} details=${r.details.join(';')}`);
    });
  // SC-R2：把最新轮截断块之外再挂一份完整清单（模拟无视预算塞入超额度内容）→ 倒挂判定必须失败
  selfCheck('SC-R2-budget-ignored', 'R2b-inversion-newest-truncated-oldest-degraded',
    '向最新轮追加第二份完整清单块', () => {
      const polluted = structuredClone(capturedR2b.all);
      const newest = polluted.filter((m) => m.role === 'assistant').at(-1);
      const i = newest.content.indexOf('\n\n【第');
      newest.content += newest.content.slice(i);
      checkInversion(polluted);
    });
  // SC-R3：模拟漏写 queries 的落盘实现（路C 后消息 output 恒空，旧的「清空 output」注入已成正常形态）
  // 重跑一轮 → 清单搜索词消失，正向断言必须失败
  await (async () => {
    let ok = false;
    let detail = '';
    try {
      const msgs = structuredClone(capturedR3.sessionMessages);
      const m = msgs.find((mm) => mm.role === 'assistant' && mm.search);
      m.search = { ...m.search, output: [], queries: [] };
      setupEnv({ sessionId: 'r3sc', protocol: 'responses', messages: msgs });
      const res = await runTurn('r3sc', '再读一次清单。', () => responsesAnswer('SC_R3_OK'));
      const historyAssistant = (res.requests[0].input ?? []).find((it) => it.role === 'assistant' && typeof it.content === 'string')?.content ?? '';
      assert.ok(historyAssistant.includes('搜索词：终态搜索词'), '清单应带搜索词（queries 丢失时必然缺失）');
      assert.ok(!historyAssistant.includes(THIN_SUMMARY), '不应出现薄摘要');
      detail = `清空 queries 后清单仍带搜索词——R3 正向断言对「queries 丢失」不敏感（反向验证失败）`;
    } catch (e) {
      ok = /AssertionError/.test(e.constructor.name) || e instanceof assert.AssertionError;
      detail = ok ? `queries 丢失后搜索词从清单消失（正向断言对漏写 queries 敏感）` : `非断言失败：${e.message}`;
    }
    selfChecks.push({ id: 'SC-R3-queries-dropped', target: 'R3-terminal-tool-output-kept-and-rendered', injected: '模拟漏写 queries：终态轮落盘 queries 清空后重跑一轮', pass: ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} SC-R3-queries-dropped (self-check)`);
    if (!ok) console.log(`  -> ${detail}`);
  })();
}

captureOnly = onlySelfCheck;
await runPositive();
await runSelfChecks();

const failed = assertions.filter((a) => !a.pass);
const scFailed = selfChecks.filter((s) => !s.pass);
console.log(`\nASSERTIONS total=${assertions.length} pass=${assertions.length - failed.length} fail=${failed.length}`);
console.log(`SELF-CHECKS total=${selfChecks.length} pass=${selfChecks.length - scFailed.length} fail=${scFailed.length}`);
if (failed.length || scFailed.length) process.exitCode = 1;
if (recordBaseline) {
  console.log(`\n基线已按当前代码重录：${BASELINE_SAME_TURN_FILE}、${BASELINE_NO_SEARCH_FILE}`);
  console.log('请再用默认方式运行一遍（node qa/harness/search-list-unit-test.mjs）确认全部断言与反向验证通过。');
}
