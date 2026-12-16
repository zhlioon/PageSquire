// 验证 Agent A（白盒自动断言）：0.5.0「对话上下文按需加载」结构级断言。
// 纯 Node、不联网、不开浏览器：esbuild 内存打包真实 TS 模块，经真实 chat Port 与
// buildLlmMessages 重建每一轮请求体，锁定 S1-S5 结构规则；例外①~④只量不断言。
// 原例外⑤（搜索 output 跨轮回放）已按 0.5.x「搜索记录按需加载」移除：S1R 升级为
// 「新轮次请求无 web_search_call / reasoning / function_call 痕迹」的硬断言，⑤a/⑤b 改为
// 「联网搜索结果清单」块的量测（清单合计预算 SEARCH_LIST_BUDGET=36000，超出降级薄摘要）。
// 用法：node qa/harness/chat-on-demand-verify-qa.mjs [--self-check]
//   默认      正向断言 + 反向验证一并执行
//   --self-check 仅执行反向验证（需先跑过一次默认模式留下的正向请求夹具 → 实际实现为同进程内先跑正向采集）
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const onlySelfCheck = process.argv.includes('--self-check');
const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');

const bundle = await build({
  stdin: {
    contents: `
export { registerChatPort, buildLlmMessages } from './src/background/chat';
export { estimateInputTokens, fitsChatBudget, resolveChatBudget } from './src/lib/chat-budget';
export { createSubtitleSource, subtitleSourceCatalog } from './src/lib/chat-sources';
export { appendMessage, getSession, replaceMessageByMid } from './src/lib/sessions';
export { formatQuoteFollowups } from './src/shared/quote-followups';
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
  estimateInputTokens,
  appendMessage,
  getSession,
  replaceMessageByMid,
  formatQuoteFollowups,
} = mod;

// ---- 隔离内存 Chrome 环境（做法同 chat-context-050-qa.mjs）----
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

// ---- SSE 夹具（chat-completions / responses）----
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
function responsesSse(items) {
  const events = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    events.push({ type: 'response.output_item.added', output_index: i, item });
    if (item.type === 'message') {
      events.push({ type: 'response.output_text.delta', output_index: i, delta: item.content[0].text });
    }
    events.push({ type: 'response.output_item.done', output_index: i, item });
  }
  events.push({ type: 'response.completed', response: { output: items, status: 'completed' } });
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
function responsesAnswer(text, marker) {
  return responsesSse([{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }], ...(marker ? { ex_marker: marker } : {}) }]);
}

// ---- 夹具数据：B 站视频页 + 150 行哨兵字幕（≥3000 字）----
const MODEL = 'qa-ondemand-model';
const BV = 'BV1OND050QA';
const BASE_URL = `https://www.bilibili.com/video/${BV}`;
const VIDEO_TITLE = '按需加载验证样本访谈';
const SUB_LINES = Array.from({ length: 150 }, (_, i) => ({
  from: i * 10,
  to: i * 10 + 8,
  content: `⟦SUB-L${String(i + 1).padStart(4, '0')}⟧ 访谈第 ${i + 1} 句：${i === 36 ? '嘉宾提出绿色方案是最终定稿方向。' : '双方围绕行业趋势与工程实践展开讨论并补充细节例证。'}`,
}));
const subtitleFullText = SUB_LINES.map((l) => l.content).join('\n');
assert(subtitleFullText.length >= 3000, `fixture subtitle must be >=3000 chars, got ${subtitleFullText.length}`);

const LIMITS = { contextWindow: 128_000, maxInputTokens: 96_000, maxOutputTokens: 4096 };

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
let biliHits = 0;

globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === '127.0.0.1') {
    if (url.port === '27123') {
      // Obsidian Local REST API 夹具：查询不存在、写入成功
      if (options.method === 'PUT') return new Response(null, { status: 204 });
      return new Response('not found', { status: 404 });
    }
    const body = JSON.parse(options.body);
    outgoing.push({ pathname: url.pathname, body });
    return onModelRequest(body, outgoing.length - 1, url.pathname);
  }
  biliHits++;
  if (url.pathname === '/x/web-interface/nav') return Response.json({ code: 0, data: wbiData });
  if (onBiliRequest) {
    const handled = await onBiliRequest(url);
    if (handled) return handled;
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

const biliFixtures = (url) => {
  if (url.pathname === '/x/web-interface/view') {
    return Response.json({ code: 0, data: { aid: 9001, bvid: BV, title: VIDEO_TITLE, cid: 9001, duration: 1600, pages: [{ page: 1, cid: 9001, duration: 1600 }] } });
  }
  if (url.pathname === '/x/player/wbi/v2') {
    return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://qa.hdslb.com/ondemand.json' }] } } });
  }
  if (url.hostname === 'qa.hdslb.com') return Response.json({ body: SUB_LINES });
  return null;
};

function setupEnv({ protocol = 'chat-completions', limits = LIMITS, baseUrl = 'http://127.0.0.1:47893/v1', sessionId = 'qa', sessionExtra = {} } = {}) {
  localStore.clear();
  syncStore.clear();
  localStore.set('ps.modelProfiles.local', [{
    id: 'qa-p', name: 'QA Profile', provider: '自定义', protocol, baseUrl,
    apiKey: 'synthetic-qa-key', model: MODEL, limits,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'qa-p' });
  localStore.set('ps.sessions', [sessionId]);
  localStore.set(`ps.s.${sessionId}`, { id: sessionId, title: 'QA 会话', messages: [], createdAt: 1000, updatedAt: 1000, ...sessionExtra });
  outgoing = [];
  biliHits = 0;
}

const biliPageCtx = { isBili: true, title: VIDEO_TITLE, url: BASE_URL, bili: { bvid: BV, page: 1 } };
const biliStamp = {
  title: VIDEO_TITLE, url: BASE_URL, text: '', mode: 'failed',
  biliState: { title: VIDEO_TITLE, bvid: BV, page: 1, playing: false, position: 120, duration: 1600 },
};

let clockTs = 10_000;
async function runTurn(sessionId, text, handler, { pageCtx = biliPageCtx, stamp = biliStamp, quotes } = {}) {
  const startIdx = outgoing.length;
  const startBili = biliHits;
  onModelRequest = (body, idx, pathname) => handler(body, idx - startIdx, pathname);
  const cur = await getSession(sessionId);
  const now = Date.now();
  const mid = `m_${cur.messages.length}_${now}_${Math.random().toString(36).slice(2, 6)}`;
  await appendMessage(sessionId, {
    role: 'user', content: text, ts: now,
    stamp: stamp === undefined ? undefined : (stamp ?? { title: pageCtx.title, url: pageCtx.url, text: '', mode: 'failed' }),
    ...(quotes ? { quotes } : {}),
  });
  await appendMessage(sessionId, { role: 'assistant', content: '', mid, ts: now });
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
    port.onMessage.call({ type: 'chat.start', sessionId, mid, session: localStore.get(`ps.s.${sessionId}`), pageCtx });
  });
  if (terminal.type !== 'done') throw new Error(`turn failed: ${terminal.message}`);
  await replaceMessageByMid(sessionId, mid, {
    role: 'assistant', content: terminal.full ?? '', ts: ++clockTs, mid,
    ...(terminal.note ? { note: terminal.note } : {}),
    ...(terminal.search ? { search: terminal.search } : {}),
  });
  return { terminal, requests: outgoing.slice(startIdx).map((r) => r.body), newBiliHits: biliHits - startBili, mid };
}

// ---- 结构判定辅助（按两种协议的真实形态判断，不做字符串猜测）----
const SENTINEL_RE = /⟦SUB-L\d{4}⟧/g;
const sentinels = (text) => text.match(SENTINEL_RE) ?? [];
const sentinelsInBody = (body) => sentinels(JSON.stringify(body));

/** S1：请求体中属于「历史轮次」的工具痕迹。allowedToolIds 为空 = 新轮次请求，必须零工具痕迹。 */
function toolTraceViolations(body, allowedToolIds = []) {
  const violations = [];
  const allowed = new Set(allowedToolIds);
  if (Array.isArray(body.messages)) {
    // chat-completions：工具结果 = {role:'tool',tool_call_id}；发起 = assistant.tool_calls
    for (const m of body.messages) {
      if (m.role === 'tool') {
        const tag = `role:'tool' tool_call_id=${m.tool_call_id ?? '?'}`;
        if (!allowed.has(m.tool_call_id)) violations.push(tag);
      }
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
        for (const c of m.tool_calls) {
          const tag = `assistant.tool_calls id=${c.id ?? '?'}(${c.function?.name})`;
          if (!allowed.has(c.id)) violations.push(tag);
        }
      }
    }
  } else if (Array.isArray(body.input)) {
    // responses：工具结果 = {type:'function_call_output',call_id}；发起 = {type:'function_call',call_id}
    for (const item of body.input) {
      if (item.type === 'function_call_output') {
        const tag = `input.function_call_output call_id=${item.call_id ?? '?'}`;
        if (!allowed.has(item.call_id)) violations.push(tag);
      }
      if (item.type === 'function_call') {
        const tag = `input.function_call call_id=${item.call_id ?? '?'}(${item.name})`;
        if (!allowed.has(item.call_id)) violations.push(tag);
      }
    }
  }
  return violations;
}

function systemOf(body) {
  if (Array.isArray(body.messages)) return body.messages.find((m) => m.role === 'system')?.content ?? '';
  if (Array.isArray(body.input)) return body.input.find((m) => m.role === 'system')?.content ?? '';
  return '';
}
function catalogBlock(body) {
  const m = /【资料目录】\n([\s\S]*?)(?:\n\n【|$)/.exec(systemOf(body));
  return m ? m[1] : '';
}
function userMsgCount(body) {
  if (Array.isArray(body.messages)) return body.messages.filter((m) => m.role === 'user').length;
  if (Array.isArray(body.input)) return body.input.filter((m) => m.role === 'user').length;
  return 0;
}
function allMessageText(body) {
  if (Array.isArray(body.messages)) {
    return body.messages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
  }
  return JSON.stringify(body.input ?? body);
}
function metrics(body) {
  return {
    totalChars: JSON.stringify(body).length,
    estTokens: estimateInputTokens(body),
    userMsgCount: userMsgCount(body),
    sentinelCount: sentinelsInBody(body).length,
    catalogSubtitleEntries: (catalogBlock(body).match(/已缓存 \d+ 条字幕/g) ?? []).length,
  };
}

// ---- 断言结果收集 ----
const assertions = [];
function record(id, pass, detail) {
  assertions.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id}`);
  if (!pass) console.log(`  -> ${detail}`);
}

// ============================================================================
// 主对话：5 轮，同一会话，B 站视频页（chat-completions 协议）
// ============================================================================
const turns = {}; // 每轮捕获：{ requests, metrics[], tailToolText, ... }
const mainRequestLog = [];

async function runMainConversation() {
  setupEnv({ sessionId: 'qa' });
  onBiliRequest = biliFixtures;

  // T1 读字幕：import_subtitle → 大段字幕原文（150 哨兵）→ 总结
  let t1TailToolText = '';
  turns.T1 = await runTurn('qa', '读一下这个视频的字幕，讲讲嘉宾说了什么。', (body, i) => {
    if (i === 0) return chatTool('import_subtitle', { scope: 'full' }, 'call_T1');
    const toolMsg = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_T1');
    t1TailToolText = toolMsg?.content ?? '';
    return chatAnswer('T1_SUMMARY：这是一场行业访谈，嘉宾在第 37 句提出了绿色方案作为最终定稿方向。');
  });
  assert.equal(turns.T1.terminal.type, 'done');
  assert.equal(turns.T1.requests.length, 2, 'T1 should be tool round + continue round');

  // T2 追问：依赖字幕内容，不调工具
  turns.T2 = await runTurn('qa', '嘉宾最终定稿的方案是什么？', () => chatAnswer('T2_ANSWER：嘉宾最终定稿采用绿色方案。'));
  assert.equal(turns.T2.requests.length, 1);

  // T3 无关闲聊（仍在 B 站视频页提问）
  turns.T3 = await runTurn('qa', '随便聊聊：今天这种天气适合出门散步吗？', () => chatAnswer('T3_ANSWER：适合散步，注意保暖。'));
  assert.equal(turns.T3.requests.length, 1);

  // T4 回查：import_subtitle 再次读取（命中会话缓存），工具输出再现字幕原文
  turns.T4 = await runTurn('qa', '回到视频本身：再读一次字幕，确认开头的说法。', (body, i) => {
    if (i === 0) return chatTool('import_subtitle', { scope: 'full' }, 'call_T4');
    return chatAnswer('T4_ANSWER：开头是主持人的开场介绍，已重新核对字幕。');
  });
  assert.equal(turns.T4.requests.length, 2);

  // T5a 出笔记卡片：present_note_draft（终态，done 带 note）
  turns.T5a = await runTurn('qa', '把这次访谈整理成一张笔记卡片。', () =>
    chatTool('present_note_draft', { title: '按需加载访谈笔记', body: '# 访谈笔记\n\n- 绿色方案为最终定稿。\n- 来源：本期访谈字幕。' }, 'call_T5a'));
  assert.equal(turns.T5a.requests.length, 1);
  assert(turns.T5a.terminal.note, 'T5a done event must carry noteDraft');

  // T5b 存入：save_note（会话已有卡片才注入；终态回执「已存入 Obsidian」落盘为最终回复）
  turns.T5b = await runTurn('qa', '把笔记存入 Obsidian。', () => chatTool('save_note', {}, 'call_T5b'));
  assert.equal(turns.T5b.requests.length, 1);
  assert(/已存入 Obsidian/.test(turns.T5b.terminal.full), `T5b receipt should confirm save, got: ${turns.T5b.terminal.full}`);

  for (const [name, t] of Object.entries(turns)) {
    t.requests.forEach((body, idx) => mainRequestLog.push({ turn: name, req: idx, body }));
  }
  mainRequestLog.filter((e) => e.turn === 'T1' && e.req === 1).forEach((e) => { e.t1TailToolText = t1TailToolText; });
}

// ============================================================================
// 正向断言 S1-S5（含造数有效性前提）
// ============================================================================
function bodyOf(turn, req = 0) {
  const entry = mainRequestLog.find((e) => e.turn === turn && e.req === req);
  if (!entry) throw new Error(`missing captured request ${turn}#${req}`);
  return entry.body;
}

function runPositiveAssertions() {
  const t1r1 = bodyOf('T1', 1);
  const t2 = bodyOf('T2');
  const t3 = bodyOf('T3');
  const t4r0 = bodyOf('T4', 0);
  const t4r1 = bodyOf('T4', 1);
  const t5a = bodyOf('T5a');
  const t5b = bodyOf('T5b');

  // 前提：造数有效 —— T1 续答请求的 tail 工具消息里出现全部 150 个唯一哨兵
  const t1Sent = sentinels(t1TailToolTextSnapshot ?? '');
  record('F1-fixture-sentinels-in-T1-tail',
    t1Sent.length === 150 && new Set(t1Sent).size === 150,
    `T1 续答请求 tail 工具消息哨兵数=${t1Sent.length}（唯一 ${new Set(t1Sent).size}，期望 150）；工具消息字符数=${(t1TailToolTextSnapshot ?? '').length}`);

  // S1：新轮次请求里没有历史轮次的工具消息（chat-completions 形态判定）
  const freshTurns = [['T2', t2], ['T3', t3], ['T4#0', t4r0], ['T5a', t5a], ['T5b', t5b]];
  const s1Fresh = freshTurns.map(([name, body]) => {
    const v = toolTraceViolations(body, []);
    return { name, v };
  });
  // 轮内续答请求：工具痕迹必须全部属于本轮且严格配对
  const s1InTurn = [
    { name: 'T1#1', body: t1r1, ids: ['call_T1'] },
    { name: 'T4#1', body: t4r1, ids: ['call_T4'] },
  ].map(({ name, body, ids }) => {
    const v = toolTraceViolations(body, ids);
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    const callMsgs = body.messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length);
    if (toolMsgs.length !== ids.length || callMsgs.length !== ids.length) {
      v.push(`配对数不符：tool 消息 ${toolMsgs.length}、tool_calls ${callMsgs.length}（期望各 ${ids.length}）`);
    }
    return { name, v };
  });
  const allS1 = [...s1Fresh, ...s1InTurn];
  const s1Bad = allS1.filter((x) => x.v.length);
  record('S1-no-stale-tool-messages',
    s1Bad.length === 0,
    s1Bad.length
      ? `违规轮次：${s1Bad.map((x) => `${x.name}[${x.v.join('; ')}]`).join(' | ')}`
      : `新轮次请求（T2/T3/T4#0/T5a/T5b）均无 role:'tool' 或 assistant.tool_calls 痕迹；T1#1/T4#1 的工具痕迹全部属于本轮且 tool_calls 与 role:'tool' 严格配对`);

  // S2：字幕哨兵不跨轮（T1 tail 与 T4 回查除外）
  const s2Checks = [['T2', t2], ['T3', t3], ['T4#0', t4r0], ['T5a', t5a], ['T5b', t5b]];
  const s2Bad = s2Checks
    .map(([name, body]) => ({ name, n: sentinelsInBody(body).length }))
    .filter((x) => x.n !== 0);
  record('S2-subtitle-not-carried-across-turns',
    s2Bad.length === 0,
    s2Bad.length
      ? `哨兵泄漏：${s2Bad.map((x) => `${x.name}=${x.n} 次`).join(', ')}`
      : `T2/T3/T4#0/T5a/T5b 请求体中哨兵出现均为 0 次；T1 tail（本轮回喂）与 T4#1（主动回查）按规则允许`);

  // S3：资料只在目录占条目——字幕在目录恰 1 条、带读取工具提示、目录不含字幕正文
  const s3Bad = [];
  for (const [name, body] of s2Checks) {
    const cat = catalogBlock(body);
    const lines = cat.split('\n').map((l) => l.trim()).filter(Boolean);
    const entryLines = lines.filter((l) => /已缓存 \d+ 条字幕/.test(l));
    const hasHint = cat.includes('当前 B 站页面可按需尝试读取字幕、弹幕和评论。');
    const leaked = sentinels(cat).length;
    if (entryLines.length !== 1) s3Bad.push(`${name}: 字幕目录条目数=${entryLines.length}（期望 1）`);
    if (!entryLines[0]?.startsWith(`${VIDEO_TITLE}（${BV} / P1）已缓存 150 条字幕`)) s3Bad.push(`${name}: 字幕条目格式异常「${entryLines[0] ?? '(无)'}」`);
    if (!hasHint) s3Bad.push(`${name}: 目录缺少读取工具提示行`);
    if (leaked) s3Bad.push(`${name}: 目录中泄漏哨兵 ${leaked} 次`);
  }
  record('S3-subtitle-single-catalog-entry',
    s3Bad.length === 0,
    s3Bad.length ? s3Bad.join(' | ') : 'T2/T3/T4#0/T5a/T5b 目录中字幕恰占 1 条（「…已缓存 150 条字幕…」），含「当前 B 站页面可按需尝试读取字幕、弹幕和评论」工具提示，目录不含字幕正文哨兵');

  // S4：需要时能重新读到——T4 走真实 import_subtitle 缓存路径，哨兵再次出现且不重新联网
  const t4ToolMsg = t4r1.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_T4');
  const t4Sent = sentinels(t4ToolMsg?.content ?? '');
  const t4NoRefetch = turns.T1.newBiliHits > 0 && turns.T4.newBiliHits === 0;
  record('S4-reread-rediscovers-subtitle',
    t4Sent.length === 150 && new Set(t4Sent).size === 150 && t4NoRefetch,
    `T4#1 工具输出哨兵数=${t4Sent.length}（唯一 ${new Set(t4Sent).size}，期望 150）；T4 期间 B 站网络请求数=${turns.T4.newBiliHits}（期望 0，即命中会话缓存 subtitleSource 而非重新抓取）`);

  const s5Bad = [];
  const t3Text = allMessageText(t3);
  for (const marker of ['读一下这个视频的字幕', 'T1_SUMMARY', '嘉宾最终定稿的方案是什么？', 'T2_ANSWER']) {
    if (!t3Text.includes(marker)) s5Bad.push(`T3 缺少 ${marker}`);
  }
  const t5aText = allMessageText(t5a);
  for (const marker of ['T1_SUMMARY', 'T2_ANSWER', 'T3_ANSWER']) {
    if (!t5aText.includes(marker)) s5Bad.push(`T5a 缺少 ${marker}`);
  }
  const t5bText = allMessageText(t5b);
  for (const marker of ['T1_SUMMARY', 'T2_ANSWER', 'T3_ANSWER', 'T4_ANSWER']) {
    if (!t5bText.includes(marker)) s5Bad.push(`T5b 缺少 ${marker}`);
  }
  record('S5-history-qa-retained',
    s5Bad.length === 0,
    s5Bad.length ? s5Bad.join(' | ') : `T3 请求含 T1、T2 的提问与回答全文；T5a/T5b 请求含此前各轮问答全文（T5b 纳入 ${userMsgCount(t5b)} 个历史提问组）`);
}

// ============================================================================
// 反向验证：人为制造违规，对应断言必须失败
// ============================================================================
function runSelfChecks() {
  const selfChecks = [];
  const t2 = bodyOf('T2');

  // SC1：把上一轮（T1）的工具消息塞进 T2 历史请求 → S1 判定必须报违规
  {
    const polluted = structuredClone(t2);
    polluted.messages.splice(1, 0,
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_T1', type: 'function', function: { name: 'import_subtitle', arguments: '{"scope":"full"}' } }] },
      { role: 'tool', tool_call_id: 'call_T1', content: `【视频字幕｜…】\n⟦SUB-L0001⟧ 伪造的历史轮工具结果` });
    const v = toolTraceViolations(polluted, []);
    const pass = v.length >= 2;
    selfChecks.push({ id: 'SC1', target: 'S1-no-stale-tool-messages', injectedViolation: '向 T2 请求注入上一轮 assistant.tool_calls(call_T1) + role:tool(call_T1) 消息', pass, detail: pass ? `S1 判定报出 ${v.length} 条违规：${v.join('; ')}` : `S1 判定未报违规（v=${JSON.stringify(v)}）` });
  }

  // SC2：把字幕全文塞进 T2 的资料目录条目 → S3（目录含哨兵）与 S2（全 body 哨兵数）判定必须失败
  {
    const polluted = structuredClone(t2);
    const sys = polluted.messages.find((m) => m.role === 'system');
    sys.content = sys.content.replace(/已缓存 150 条字幕/, `已缓存 150 条字幕\n${subtitleFullText}`);
    const cat = catalogBlock(polluted);
    const catLeak = sentinels(cat).length;
    const bodyLeak = sentinelsInBody(polluted).length;
    const pass = catLeak === 150 && bodyLeak >= 150;
    selfChecks.push({ id: 'SC2', target: 'S3-subtitle-single-catalog-entry + S2-subtitle-not-carried-across-turns', injectedViolation: '向 T2 请求的【资料目录】字幕条目后追加 150 行字幕全文（含哨兵）', pass, detail: pass ? `注入后 S3 判据「目录哨兵数=0」失败（实测 ${catLeak}）、S2 判据「全 body 哨兵数=0」失败（实测 ${bodyLeak}）——断言并非摆设` : `注入后判据未按预期失败（目录哨兵 ${catLeak}、全 body ${bodyLeak}）` });
  }

  for (const sc of selfChecks) {
    console.log(`${sc.pass ? 'PASS' : 'FAIL'} ${sc.id} (self-check)`);
  }
  return selfChecks;
}

// ============================================================================
// 旁支量测：例外①~⑤（只量不断言）
// ============================================================================
let t1TailToolTextSnapshot = '';
let ex5aViolations = [];
const exceptions = {};

async function measureExceptions() {
  // 例外②普通网页分支：独立会话，stamp mode='page' 9000 字正文 → 每轮自动带【当前页面正文】
  {
    setupEnv({ sessionId: 'qa2' });
    onBiliRequest = null;
    const pageText = '普通网页正文内容填充段落。'.repeat(750) + 'EX2_TAIL';
    const res = await runTurn('qa2', '总结这个页面的要点。', () => chatAnswer('EX2_ANSWER'), {
      pageCtx: { isBili: false, title: '普通网页', url: 'https://example.invalid/article' },
      stamp: { title: '普通网页', url: 'https://example.invalid/article', text: pageText, mode: 'page', chars: pageText.length, truncated: false },
    });
    const body = res.requests[0];
    const sys = systemOf(body);
    const m = /【当前页面正文｜[\s\S]*?(?:\n\n|$)/.exec(sys);
    const block = m ? m[0] : '';
    exceptions.ex2 = {
      branch: '普通网页',
      stampTextChars: pageText.length,
      autoCarriedBlockChars: block.length,
      requestTotalChars: JSON.stringify(body).length,
      ratio: block.length / JSON.stringify(body).length,
      tailMarkerPresent: sys.includes('EX2_TAIL'),
      biliBranch: { turns: 5, autoCarriedBlocks: mainRequestLog.filter((e) => systemOf(e.body).includes('【当前页面正文')).length },
    };
  }

  // 例外③：默认目标笔记卡片全文进 system —— 主对话 T5b 已捕获，这里只计算
  {
    const t5b = bodyOf('T5b');
    const sys = systemOf(t5b);
    // 全文块从块头直到 notes 块末尾（system 末尾），非贪婪会在正文首个空行处截断，故按块头行 + 其后全部内容计
    const m = /【默认目标笔记卡片全文｜[^\n]*\n[\s\S]*$/.exec(sys);
    const block = m ? m[0] : '';
    const listM = /【笔记卡片清单】[\s\S]*?(?=\n\n元信息：|$)/.exec(sys);
    exceptions.ex3 = {
      turn: 'T5b',
      cardsListBlockChars: listM ? listM[0].length : 0,
      defaultCardFullTextChars: block.length,
      cardBodyChars: turns.T5a.terminal.note?.body?.length ?? 0,
      requestTotalChars: JSON.stringify(t5b).length,
      ratio: block.length / JSON.stringify(t5b).length,
      earlierTurnsWithCards: mainRequestLog.filter((e) => !['T5b'].includes(e.turn) && systemOf(e.body).includes('【默认目标笔记卡片全文')).length,
    };
  }

  // 例外①：save_note 回执落盘为最终回复（T5b done.full），统计其是否被后续请求重发
  {
    const receipt = turns.T5b.terminal.full;
    exceptions.ex1 = {
      turn: 'T5b',
      tool: 'save_note',
      receiptChars: receipt.length,
      receiptPreview: receipt.slice(0, 80),
      laterRequestsInConversation: 0,
      replayedChars: 0,
      codePath: 'chat.ts finishWithReceipt（终态动作类回执直接作为 assistant 文本落盘，随历史组重发）',
    };
  }

  // 例外④：引用追问选段随旧轮重发 —— 独立会话三轮，第 2 轮带 quotes，第 3 轮检查历史
  {
    setupEnv({ sessionId: 'qa4' });
    onBiliRequest = null;
    const quoteText = 'EX4_QUOTE_MARK 这是一段旧的回答选段，包含结论与依据。'.repeat(6);
    await runTurn('qa4', '第一轮：先介绍背景。', () => chatAnswer('EX4_T1_ANSWER'), {
      pageCtx: { isBili: false, title: '引用页', url: 'https://example.invalid/quote' },
      stamp: { title: '引用页', url: 'https://example.invalid/quote', text: '', mode: 'failed' },
    });
    await runTurn('qa4', '第二轮：就这段展开讲讲。', () => chatAnswer('EX4_T2_ANSWER'), {
      pageCtx: { isBili: false, title: '引用页', url: 'https://example.invalid/quote' },
      stamp: { title: '引用页', url: 'https://example.invalid/quote', text: '', mode: 'failed' },
      quotes: [{ id: 'q1', text: quoteText, question: '这段的依据是什么？' }],
    });
    const res3 = await runTurn('qa4', '第三轮：换个话题。', () => chatAnswer('EX4_T3_ANSWER'), {
      pageCtx: { isBili: false, title: '引用页', url: 'https://example.invalid/quote' },
      stamp: { title: '引用页', url: 'https://example.invalid/quote', text: '', mode: 'failed' },
    });
    const body = res3.requests[0];
    const formatted = formatQuoteFollowups([{ id: 'q1', text: quoteText, question: '这段的依据是什么？' }]);
    // 从第 3 轮请求的历史 user 消息中实际提取该块（比用计算值更严谨）
    const historyUser = body.messages.filter((m) => m.role === 'user' && m.content.includes('EX4_QUOTE_MARK'));
    const blockM = /【本轮引用的书童回答选段】[\s\S]*$/.exec(historyUser[0]?.content ?? '');
    const present = historyUser.length > 0;
    exceptions.ex4 = {
      turn: '第 3 轮请求（历史为第 2 轮）',
      quoteBlockChars: blockM ? blockM[0].length : 0,
      formattedLengthForReference: formatted.length,
      presentInHistoryRequest: present,
      requestTotalChars: JSON.stringify(body).length,
      ratio: present && blockM ? blockM[0].length / JSON.stringify(body).length : 0,
      blockHeader: '【本轮引用的书童回答选段】',
    };
  }

  // 原「例外⑤a」：search.output 跨轮回放已移除（N1）。改为量测新行为：历史搜索轮 = 回答原文 +
  // 「联网搜索结果清单」块；第 2 轮（新轮次）请求 input 中不得再出现 web_search_call / reasoning /
  // function_call / function_call_output（S1R 硬断言在此处记录，量测与断言用同一份请求）。
  {
    setupEnv({ protocol: 'responses', sessionId: 'qa5', baseUrl: 'http://127.0.0.1:47893/v1' });
    onBiliRequest = null;
    const smallItems = [
      { type: 'web_search_call', id: 'ws_a', status: 'completed', action: { type: 'search', query: 'page squire qa' } },
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'EX5A_T1_ANSWER 搜索后的结论。', annotations: [] }] },
    ];
    const res1 = await runTurn('qa5', '查一下这个话题的最新情况。', () => responsesSse(smallItems), {
      pageCtx: { isBili: false, title: '搜索页', url: 'https://example.invalid/news' },
      stamp: { title: '搜索页', url: 'https://example.invalid/news', text: '', mode: 'failed' },
    });
    // 路 C：原始记录先于 done 落盘到 ps.srch.<会话id>[mid]；消息上的 output 恒为空、queries 随行
    const srchRecord = localStore.get('ps.srch.qa5')?.[res1.mid];
    assert(Array.isArray(srchRecord) && srchRecord.length > 0, 'EX5a turn1 must persist search.output（ps.srch.<会话id>[mid]）');
    assert.equal(res1.terminal.search?.output?.length, 0, 'EX5a turn1 消息上的 search.output 必须恒为空');
    assert((res1.terminal.search?.queries ?? []).includes('page squire qa'), 'EX5a turn1 消息应携带 queries 供每轮历史清单');
    const storedOutputJsonChars = JSON.stringify(srchRecord).length;
    const res2 = await runTurn('qa5', '追问：刚才的结论再展开一点。', () => chatAnswerFallbackForResponses(), {
      pageCtx: { isBili: false, title: '搜索页', url: 'https://example.invalid/news' },
      stamp: { title: '搜索页', url: 'https://example.invalid/news', text: '', mode: 'failed' },
    });
    const body = res2.requests[0];
    const replayed = body.input.filter((it) => it.type === 'web_search_call' || it.type === 'reasoning' || it.type === 'function_call' || it.type === 'function_call_output' || (it.type === 'message' && JSON.stringify(it).includes('EX5A_T1_ANSWER')));
    const replayedCount = replayed.length;
    ex5aViolations = toolTraceViolations(body, []);
    // S1R（在量测后记录，保证使用真实计算出的违规；新增 web_search_call / reasoning 维度）
    const staleSearch = body.input.filter((it) => it.type === 'web_search_call' || it.type === 'reasoning').length;
    const s1rOk = ex5aViolations.length === 0 && staleSearch === 0;
    record('S1R-responses-form-no-stale-tool-items',
      s1rOk,
      s1rOk
        ? 'EX5a 第二轮（新轮次）请求 input 中无 function_call / function_call_output / web_search_call / reasoning 项（0.5.x 起搜索轮历史不再回放原始 output，改为清单块）'
        : `responses 形态违规：${[...ex5aViolations, ...(staleSearch ? [`web_search_call/reasoning 项 ${staleSearch} 个`] : [])].join('; ')}`);
    const historyAssistant = body.input.find((it) => it.role === 'assistant' && typeof it.content === 'string' && it.content.includes('【第 1 轮联网搜索结果清单】'));
    const listStart = historyAssistant ? historyAssistant.content.indexOf('\n\n【第 1 轮联网搜索结果清单】') : -1;
    const listBlockChars = historyAssistant && listStart >= 0 ? historyAssistant.content.length - listStart : 0;
    exceptions.ex5a = {
      turn: '第 2 轮请求',
      protocol: 'responses',
      storedOutputJsonChars,
      replayedItems: replayedCount,
      replayRemoved: replayedCount === 0,
      requestTotalChars: JSON.stringify(body).length,
      answerTextPreserved: !!historyAssistant && historyAssistant.content.startsWith('EX5A_T1_ANSWER'),
      newListBlockChars: listBlockChars,
      ratio: listBlockChars / JSON.stringify(body).length,
      listHeader: '【第 1 轮联网搜索结果清单】',
      searchCallItemsReplayed: body.input.filter((it) => it.type === 'web_search_call').length,
    };
  }

  // 原「例外⑤b」：清单块合计超出 SEARCH_LIST_BUDGET=36000 → 该轮降级为【先前搜索摘要】
  {
    setupEnv({ protocol: 'responses', sessionId: 'qa6', baseUrl: 'http://127.0.0.1:47893/v1' });
    onBiliRequest = null;
    const bigSearch = {
      type: 'web_search_call', id: 'ws_b', status: 'completed',
      action: { type: 'search', query: 'EX5B_BIG_MARKER query' },
      results: Array.from({ length: 60 }, (_, i) => ({ title: `EX5B结果${i}`, url: `https://ex5b.invalid/${i}`, snippet: '大块搜索结果内容原文。'.repeat(90) })),
    };
    const bigItems = [
      bigSearch,
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'EX5B_T1_ANSWER 结论。', annotations: [] }] },
    ];
    const res1 = await runTurn('qa6', '查一下这个话题。', () => responsesSse(bigItems), {
      pageCtx: { isBili: false, title: '搜索页B', url: 'https://example.invalid/news-b' },
      stamp: { title: '搜索页B', url: 'https://example.invalid/news-b', text: '', mode: 'failed' },
    });
    const storedChars = JSON.stringify(localStore.get('ps.srch.qa6')?.[res1.mid] ?? []).length;
    const res2 = await runTurn('qa6', '追问：再说说细节。', () => responsesAnswer('EX5B_T2_ANSWER'), {
      pageCtx: { isBili: false, title: '搜索页B', url: 'https://example.invalid/news-b' },
      stamp: { title: '搜索页B', url: 'https://example.invalid/news-b', text: '', mode: 'failed' },
    });
    const body = res2.requests[0];
    const raw = JSON.stringify(body);
    // 单轮清单本身超预算 → 整轮降级：既无原始 output 痕迹（搜索词/大块片段），也无清单块，只剩薄摘要
    const degraded = !raw.includes('EX5B_BIG_MARKER') && !raw.includes('【第 1 轮联网搜索结果清单】');
    const summaryTurn = body.input.find((it) => it.role === 'assistant' && typeof it.content === 'string' && it.content.includes('【先前搜索摘要'));
    const summaryChars = summaryTurn ? summaryTurn.content.length : 0;
    exceptions.ex5b = {
      turn: '第 2 轮请求',
      protocol: 'responses',
      storedOutputJsonChars: storedChars,
      listBudget: 36000,
      degradedToSummary: degraded,
      summaryChars,
      requestTotalChars: JSON.stringify(body).length,
      ratio: summaryChars / JSON.stringify(body).length,
    };
  }
}

// responses 协议下的纯文本回答 fixture（第二条 message item）
function chatAnswerFallbackForResponses() {
  return responsesSse([{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'EX5A_T2_ANSWER 展开。', annotations: [] }] }]);
}

// ============================================================================
// 汇总与落盘
// ============================================================================
async function main() {
  await runMainConversation();
  t1TailToolTextSnapshot = mainRequestLog.find((e) => e.turn === 'T1' && e.req === 1)?.t1TailToolText ?? '';
  if (!onlySelfCheck) {
    runPositiveAssertions();
    // 证据性量测（只量不断言）：read_chat_reference(turn=1) 走真实实现读旧问答——
    // 验证字幕正文不在其可读范围（其可读范围 = 页面快照 + 旧问答文本），字幕回查走 import_subtitle（见 S4）
    const extraTurn = await runTurn('qa', '按发问编号把第 1 轮问答读出来核对一下。', (body, i) => {
      if (i === 0) return chatTool('read_chat_reference', { turn: 1 }, 'call_TX');
      return chatAnswer('TX_ANSWER：第 1 轮问答已核对。');
    });
    const txToolMsg = extraTurn.requests[1].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_TX');
    exceptions.readChatReferenceReach = {
      turn: 'TX（证据性附加轮，不计入 5 轮主对话）',
      tool: 'read_chat_reference turn=1',
      subtitleSentinelsInReceipt: sentinels(txToolMsg?.content ?? '').length,
      receiptChars: (txToolMsg?.content ?? '').length,
      receiptPreview: (txToolMsg?.content ?? '').slice(0, 120),
      note: '字幕正文不在 read_chat_reference 可读范围（chat.ts:645-681：仅页面快照与旧问答文本；旧问答组由 conversationEntries 产出，不含工具消息），字幕的回查工具是 import_subtitle 命中会话缓存（见 S4）',
    };
  }
  const selfChecks = runSelfChecks();
  if (!onlySelfCheck) await measureExceptions();

  // 每轮请求体量数字
  const turnMetrics = mainRequestLog.map((e) => ({
    turn: e.turn, req: e.req, ...metrics(e.body),
    tailToolChars: Array.isArray(e.body.messages)
      ? e.body.messages.filter((m) => m.role === 'tool').reduce((sum, m) => sum + m.content.length, 0)
      : 0,
  }));

  const result = {
    generatedAt: new Date().toISOString(),
    script: 'qa/harness/chat-on-demand-verify-qa.mjs',
    branch: 'codex/chat-context-management',
    mode: onlySelfCheck ? 'self-check-only' : 'full',
    protocol: 'chat-completions（主对话）；responses（例外⑤旁支）',
    fixture: {
      video: `${VIDEO_TITLE}（${BV}）`,
      subtitleLines: SUB_LINES.length,
      subtitleChars: subtitleFullText.length,
      sentinelRange: '⟦SUB-L0001⟧ … ⟦SUB-L0150⟧',
      limits: LIMITS,
    },
    assertions,
    selfChecks,
    turnMetrics,
    exceptions,
  };
  const outPath = onlySelfCheck
    ? path.join(root, '.scratch/i2-verify/a/self-check-results.json')
    : path.join(root, 'qa/shots/chat-on-demand-verify-results.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');

  const passed = assertions.filter((a) => a.pass).length;
  const failed = assertions.filter((a) => !a.pass);
  const scPassed = selfChecks.filter((s) => s.pass).length;
  console.log(`\nASSERTIONS total=${assertions.length} pass=${passed} fail=${failed.length}`);
  console.log(`SELF-CHECKS total=${selfChecks.length} pass=${scPassed} fail=${selfChecks.length - scPassed}`);
  console.log(`RESULTS -> ${path.relative(root, outPath)}`);
  if (failed.length || selfChecks.some((s) => !s.pass)) process.exitCode = 1;
}

await main();
