// 独立验收：通过真实聊天 Port 和协议序列化捕获模型请求，数据与网络均为夹具。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');
const bundle = await build({
  stdin: {
    contents: `export { registerChatPort } from './src/background/chat';
export { estimateInputTokens, fitsChatBudget, resolveChatBudget } from './src/lib/chat-budget';
export { appendMessage, editUserMessageAndRegenerate, getSession, replaceMessageByMid } from './src/lib/sessions';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const { registerChatPort, estimateInputTokens, fitsChatBudget, resolveChatBudget, appendMessage, editUserMessageAndRegenerate, getSession, replaceMessageByMid } =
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

const MODEL = 'qa-context-model';
const BV = 'BV1QACONTEXT';
const BASE_URL = 'https://www.bilibili.com/video/' + BV;
const VIDEO_TITLE = '长访谈验收样本';
const PART2 = '第二分P独有字幕';
const DANMAKU = '第二分P独有弹幕';
const COMMENT = '视频评论验收观点';
const EARLY = '前文推荐蓝色方案';
const LATE = '结尾更正为绿色方案';
const BIG_LIMITS = { contextWindow: 128000, maxInputTokens: 96000, maxOutputTokens: 4096 };
const SMALL_LIMITS = { contextWindow: 28000, maxInputTokens: 14500, maxOutputTokens: 1024 };
const ids = content => new Set(content.match(/QACC\d{4}/g) ?? []);
const lines = Array.from({ length: 400 }, (_, i) => ({
  from: i * 60,
  to: i * 60 + 55,
  content: `QACC${String(i).padStart(4, '0')} ${i === 0 ? EARLY : i === 399 ? LATE : ''}${'为了验证完整覆盖记录时间原文事实修订先后顺序，片段包含独立案例和采访人追问。'.repeat(2)}`,
}));
const fullIds = ids(lines.map(line => line.content).join('\n'));
const media = {
  aid: 45123, bvid: BV, title: VIDEO_TITLE, cid: 47101, duration: 24120,
  pages: [{ page: 1, cid: 47101, duration: 24000 }, { page: 2, cid: 47102, duration: 120 }],
};
const cloudFixtures = new Map([
  [47101, lines],
  [47102, [{ from: 100, to: 117, content: PART2 }]],
]);

function eventStream(choices) {
  const payload = choices.map(choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`).join('');
  return new Response(`${payload}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

function answer(content, stop = 'stop') {
  return eventStream([{ delta: { content } }, { delta: {}, finish_reason: stop }]);
}

function callTool(name, args, id) {
  return eventStream([{
    delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
  }, { delta: {}, finish_reason: 'tool_calls' }]);
}

function encodeVarint(value) {
  const bytes = [];
  for (; value >= 128; value = Math.floor(value / 128)) bytes.push((value & 127) | 128);
  return [...bytes, value];
}

function danmakuPacket(content) {
  const textBytes = new TextEncoder().encode(content);
  const entry = [8, 1, 16, ...encodeVarint(105000), 24, 1, 56 + 2, ...encodeVarint(textBytes.length), ...textBytes];
  return new Uint8Array([10, ...encodeVarint(entry.length), ...entry]);
}

const json = data => Response.json({ code: 0, data });
const wbi = {
  isLogin: true,
  wbi_img: {
    img_url: 'https://example.invalid/abcdefghijklmnopqrstuvwxyzABCDEF.png',
    sub_url: 'https://example.invalid/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png',
  },
};
let onModelRequest;
let outgoing;
let sources;
globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === '127.0.0.1') {
    const body = JSON.parse(options.body);
    outgoing.push(body);
    return onModelRequest(body, outgoing.length - 1);
  }
  sources.push({ path: url.pathname, cid: url.searchParams.get('cid'), oid: url.searchParams.get('oid') });
  if (url.pathname === '/x/web-interface/nav') return json(wbi);
  if (url.pathname === '/x/web-interface/view') return json(media);
  if (url.pathname === '/x/player/wbi/v2') {
    const cid = Number(url.searchParams.get('cid'));
    assert(cloudFixtures.has(cid), `unexpected cid ${cid}`);
    return json({ subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: `https://qa.hdslb.com/${cid}.json` }] } });
  }
  if (url.hostname === 'qa.hdslb.com') return Response.json({ body: cloudFixtures.get(Number(url.pathname.slice(1, -5))) });
  if (url.pathname === '/x/v2/dm/wbi/web/seg.so') {
    const text = url.searchParams.get('oid') === '47102' ? DANMAKU : '错误分P的弹幕';
    return new Response(danmakuPacket(text));
  }
  if (url.pathname === '/x/v2/reply/wbi/main') {
    return json({
      cursor: { is_end: true },
      replies: [{ rpid_str: '51', content: { message: COMMENT }, member: { uname: '不要默认回传这个作者名' }, like: 11, ctime: 2 }],
    });
  }
  throw Error(`unexpected request: ${url.origin}${url.pathname}`);
};

function setProfile(limits) {
  saved.set('ps.modelProfiles.local', [{
    id: 'qa-model', name: '隔离 QA 模型', provider: '自定义', protocol: 'chat-completions',
    baseUrl: 'http://127.0.0.1:47831/v1', apiKey: 'fake-qa-key', model: MODEL,
    ...(limits ? { limits } : {}),
  }]);
  saved.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'qa-model' });
}

function reset(limits, extra = {}) {
  saved.clear();
  setProfile(limits);
  saved.set('ps.sessions', ['qa']);
  saved.set('ps.s.qa', { id: 'qa', title: '隔离 QA 会话', messages: [], createdAt: 1, updatedAt: 1, ...extra });
  sources = [];
  outgoing = [];
}

function pageContext(part) {
  return part ? {
    isBili: true, title: VIDEO_TITLE, url: BASE_URL + (part === 1 ? '' : '?p=2'), bili: { bvid: BV, page: part },
  } : { isBili: false, title: '独立问题页', url: 'https://example.invalid/' };
}

async function perform(text, response, { part = 1, editIndex } = {}) {
  const pageCtx = pageContext(part);
  const capturedFrom = outgoing.length;
  onModelRequest = (body, index) => response(body, index - capturedFrom);
  let mid;
  if (editIndex === undefined) {
    mid = `qa-turn-${(await getSession('qa')).messages.length}`;
    await appendMessage('qa', {
      role: 'user', content: text, ts: Date.now(),
      stamp: {
        title: pageCtx.title, url: pageCtx.url, text: '', mode: 'failed',
        ...(part ? { biliState: {
          title: pageCtx.title, bvid: BV, page: part, playing: false,
          position: part === 1 ? 18005 : 105, duration: media.pages[part - 1].duration,
        } } : {}),
      },
    });
    await appendMessage('qa', { role: 'assistant', content: '', mid, ts: Date.now() });
  } else {
    const edited = await editUserMessageAndRegenerate('qa', editIndex, text);
    assert(edited, 'edited turn must still be in the session');
    mid = edited.mid;
  }
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: listener(), onDisconnect: listener() };
  connection.call(port);
  const terminal = await new Promise((resolve, reject) => {
    const action = setTimeout(() => {
      port.onMessage.call({ type: 'chat.stop' });
      reject(new Error('chat Port did not complete'));
    }, 18000);
    port.postMessage = event => {
      if (!['done', 'error'].includes(event.type)) return;
      clearTimeout(action);
      resolve(event);
    };
    port.onMessage.call({ type: 'chat.start', sessionId: 'qa', mid, session: saved.get('ps.s.qa'), pageCtx });
  });
  if (terminal.type === 'done') {
    await replaceMessageByMid('qa', mid, { role: 'assistant', content: terminal.full, ts: Date.now(), mid });
  }
  return { terminal, requests: outgoing.slice(capturedFrom) };
}

function complete(result) {
  assert.equal(result.terminal.type, 'done', result.terminal.message);
  assert(result.terminal.full, 'missing assistant text');
  return result.requests;
}

function textIn(body) {
  return body.messages.map(message => message.content ?? '').join('\n');
}

function rawEvidenceIn(body) {
  return body.messages.filter(message => ['tool', 'system', 'user'].includes(message.role)).map(message => message.content ?? '').join('\n');
}

function checkToolPair(body, tool, id) {
  const calling = body.messages.find(msg => msg.role === 'assistant' && msg.tool_calls?.some(call => call.function.name === tool && call.id === id));
  assert(calling, `missing assistant tool call ${tool}/${id}`);
  const toolResult = body.messages.find(msg => msg.role === 'tool' && msg.tool_call_id === id);
  assert(toolResult, `missing result for ${id}`);
}

function checkRequestLimits(body, limits) {
  assert.equal(body.model, MODEL);
  assert(Number.isSafeInteger(body.max_tokens), 'request must carry the reserved output limit');
  assert(body.max_tokens > 0 && body.max_tokens <= limits.maxOutputTokens, `output cap ${body.max_tokens} outside the configured limit`);
  // 对密集中文再作独立下界检查。完整估算还应包含 JSON 封装、工具定义和非中文 token。
  const cjkCount = (JSON.stringify(body).match(/\p{Script=Han}/gu) ?? []).length;
  assert(cjkCount <= limits.maxInputTokens, `CJK input alone is too large: ${cjkCount}`);
  assert(cjkCount + body.max_tokens <= limits.contextWindow, 'CJK input + allowed output exceeds context');
  const estimatedInput = estimateInputTokens(body);
  assert(estimatedInput <= limits.maxInputTokens, `outbound request estimated ${estimatedInput}, above independent input cap ${limits.maxInputTokens}`);
  assert(estimatedInput + body.max_tokens <= limits.contextWindow, `outbound request estimated ${estimatedInput} + output cap ${body.max_tokens}, above context cap ${limits.contextWindow}`);
}

let fails = 0;
async function test(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { fails++; console.error(`FAIL ${name}: ${error.message}`); }
}

await test('按同一套序列化 Token 估算，在恰好装得下与少一个 Token 之间正确切换', () => {
  const payload = {
    messages: [{ role: 'system', content: '系统指令' }, { role: 'user', content: '历史、问题与结果'.repeat(100) }],
    tools: [{ type: 'function', function: { name: 'qa_check', description: '预估工具定义的开销' } }],
  };
  const common = { llmBaseUrl: 'http://127.0.0.1:47831/v1', llmModel: MODEL, llmProtocol: 'chat-completions' };
  const requiredInput = estimateInputTokens(payload);
  // safetyTokens 随有效输入上限动态缩放，二分求使 fitsChatBudget 为真的最小 maxInputTokens
  let lo = requiredInput;
  let hi = BIG_LIMITS.maxInputTokens;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const b = resolveChatBudget({ ...common, llmLimits: { ...BIG_LIMITS, maxInputTokens: mid } });
    if (fitsChatBudget(b, payload)) hi = mid;
    else lo = mid + 1;
  }
  const exactBudget = resolveChatBudget({ ...common, llmLimits: { ...BIG_LIMITS, maxInputTokens: lo } });
  const minusOneBudget = resolveChatBudget({ ...common, llmLimits: { ...BIG_LIMITS, maxInputTokens: lo - 1 } });
  assert.equal(exactBudget.inputTokens, requiredInput);
  assert.equal(minusOneBudget.inputTokens, requiredInput - 1);
  assert(fitsChatBudget(exactBudget, payload));
  assert(!fitsChatBudget(minusOneBudget, payload));
});

await test('同一长字幕在大窗口能一次回喂全文，首轮只带目录', async () => {
  reset(BIG_LIMITS);
  const result = await perform('请总结这整个分P的视频', (body, index) => index === 0
    ? callTool('import_subtitle', { scope: 'full' }, 'want-full')
    : answer('已核对全片，最终采用绿色方案。'));
  const requests = complete(result);
  assert.equal(requests.length, 2, '首轮选择工具，第二次即收到原文，不需要分批摘要');
  assert(requests[0].tools.some(tool => tool.function.name === 'import_subtitle'));
  assert(textIn(requests[0]).includes(VIDEO_TITLE));
  assert.equal(ids(textIn(requests[0])).size, 0);
  checkToolPair(requests[1], 'import_subtitle', 'want-full');
  const delivered = rawEvidenceIn(requests[1]);
  assert.deepEqual(ids(delivered), fullIds);
  assert(delivered.indexOf(EARLY) < delivered.indexOf(LATE));
  assert(delivered.length > 36000, `fixture must exercise the previous character cap: ${delivered.length}`);
  requests.forEach(body => checkRequestLimits(body, BIG_LIMITS));
});

await test('小输入上限触发分批，逐行覆盖到末尾并把前后修订带回最终请求', async () => {
  reset(SMALL_LIMITS);
  const result = await perform('请总结整个分P，并核对前后是否有修正', (body, index) => {
    if (index === 0) return callTool('import_subtitle', { scope: 'full' }, 'split-full');
    const raw = textIn(body);
    if (body.messages.some(message => message.tool_call_id === 'split-full')) {
      return answer('已合并各段证据，后来改用绿色方案。');
    }
    const summary = ['分段事实', raw.includes(EARLY) ? EARLY : '', raw.includes(LATE) ? LATE : ''].filter(Boolean).join('，');
    return answer(summary);
  });
  const requests = complete(result);
  assert(requests.length > 3, `expected multiple summaries and final request, saw ${requests.length}`);
  const chunks = requests.slice(1, -1).filter(body => ids(textIn(body)).size > 0);
  assert(chunks.length > 1, '至少有两个真正携带字幕原文的分批请求');
  assert(chunks.every(body => ids(textIn(body)).size < fullIds.size), '全文在任何分批请求中都没有整份重传');
  assert.deepEqual(ids(chunks.map(textIn).join('\n')), fullIds, '分批须交付从第一条到最后一条的每一条字幕');
  checkToolPair(requests.at(-1), 'import_subtitle', 'split-full');
  assert(textIn(requests.at(-1)).includes(EARLY) && textIn(requests.at(-1)).includes(LATE), '最终请求须看到前文和后文修正两条证据');
  requests.forEach(body => checkRequestLimits(body, SMALL_LIMITS));
});

await test('某段分析失败时，明确报告已核对的范围与原文总量', async () => {
  reset(SMALL_LIMITS);
  let rawReads = 0;
  const result = await perform('请总结整段视频', (body, index) => {
    if (index === 0) return callTool('import_subtitle', { scope: 'full' }, 'partial-full');
    if (body.messages.some(message => message.tool_call_id === 'partial-full')) return answer('只汇报已有证据。');
    rawReads += 1;
    return rawReads === 2 ? answer('被截断的分段笔记', 'length') : answer('完成的第一段结论');
  });
  const requests = complete(result);
  const final = requests.at(-1);
  checkToolPair(final, 'import_subtitle', 'partial-full');
  assert(textIn(final).includes('完成的第一段结论'));
  assert(!textIn(final).includes('被截断的分段笔记'));
  const coverage = /(\d+)\s*\/\s*(400)\s*条字幕/.exec(textIn(final));
  assert(coverage && Number(coverage[1]) > 0 && Number(coverage[1]) < 400, 'must report partial coverage with both processed and total counts');
  requests.forEach(body => checkRequestLimits(body, SMALL_LIMITS));
});

await test('近问答原文保留，旧字幕不自动重发，原出处可按时间复查，改写旧问题切断后续', async () => {
  reset(BIG_LIMITS);
  const first = await perform('后半段 [05:00:05] 那句讲了什么？', (body, index) => index === 0
    ? callTool('import_subtitle', { scope: 'range', from_sec: 18000, to_sec: 18055 }, 'late-range')
    : answer('首轮回答完整原文：采用分段解释，稍后可以核对。'));
  const original = complete(first);
  assert(ids(textIn(original.at(-1))).has('QACC0300'));
  assert(!ids(textIn(original.at(-1))).has('QACC0000'));
  const second = await perform('不相关新问题：三加三等于几？', () => answer('第二轮答案：六。'), { part: 0 });
  const [unrelated] = complete(second);
  const context = textIn(unrelated);
  assert(context.includes('后半段 [05:00:05] 那句讲了什么？'));
  assert(context.includes(first.terminal.full));
  assert.equal(ids(context).size, 0, '无关问题不能重发旧工具的字幕原文');
  assert.equal(second.requests.length, 1);
  const reread = await perform('回到视频，再查 05:00 的原话。', (body, index) => index === 0
    ? callTool('import_subtitle', { scope: 'range', from_sec: 18000, to_sec: 18055 }, 'check-again')
    : answer('第三轮：已核对原话。'));
  const replay = complete(reread);
  assert.equal(ids(textIn(replay[0])).size, 0);
  assert(ids(textIn(replay.at(-1))).has('QACC0300'));
  const regenerated = await perform('重写第一条：七减二等于几？', () => answer('五。'), { part: 0, editIndex: 0 });
  const [edited] = complete(regenerated);
  assert(textIn(edited).includes('重写第一条：七减二等于几？'));
  for (const gone of ['后半段 [05:00:05]', '首轮回答完整原文', '不相关新问题', '第二轮答案', '回到视频', '第三轮']) {
    assert(!textIn(edited).includes(gone), `removed conversation item leaked: ${gone}`);
  }
  assert.equal(ids(textIn(edited)).size, 0);
  assert.equal((await getSession('qa')).messages.length, 2);
});

await test('弹幕和评论分别按 CID、AV 号取材，切换分P不会把旧分P字幕或弹幕混入请求', async () => {
  reset(BIG_LIMITS);
  const part2 = await perform('只读 P2 字幕', (body, index) => index === 0
    ? callTool('import_subtitle', { scope: 'full' }, 'part2') : answer('已读 P2。'), { part: 2 });
  assert(textIn(complete(part2).at(-1)).includes(PART2));
  assert.equal(ids(textIn(part2.requests.at(-1))).size, 0);
  assert(sources.some(source => source.path === '/x/player/wbi/v2' && source.cid === '47102'));
  const danmaku = await perform('P2 这段观众刷了什么弹幕？', (body, index) => index === 0
    ? callTool('read_video_feedback', { kind: 'danmaku', scope: 'window', position: 105 }, 'dm')
    : answer('已读弹幕。'), { part: 2 });
  assert(textIn(complete(danmaku).at(-1)).includes(DANMAKU));
  assert(!textIn(danmaku.requests.at(-1)).includes(PART2));
  assert(sources.some(source => source.path.endsWith('seg.so') && source.oid === '47102'));
  assert(!sources.some(source => source.path.endsWith('seg.so') && source.oid === '47101'));
  const comments = await perform('看看这条视频的评论。', (body, index) => index === 0
    ? callTool('read_video_feedback', { kind: 'comments', order: 'hot' }, 'comments')
    : answer('已读评论。'));
  assert(textIn(complete(comments).at(-1)).includes(COMMENT));
  assert(!textIn(comments.requests.at(-1)).includes(DANMAKU));
  assert(!textIn(comments.requests.at(-1)).includes('不要默认回传这个作者名'));
  assert(sources.some(source => source.path.endsWith('/reply/wbi/main') && source.oid === '45123'));
});

await test('空间紧张时保住最新完整问答，按整组移除放不下的更旧问答', async () => {
  reset(SMALL_LIMITS, {
    messages: [
      { role: 'user', content: '很旧问题开头' + '这一问本身超过可用输入限制。'.repeat(960), ts: 1 },
      { role: 'assistant', content: '很旧回答也应和旧问题一起移除', ts: 2 },
      { role: 'user', content: '最近问题里的条件仅限甲乙两人', ts: 3 },
      { role: 'assistant', content: '最近回答原文：甲早起，乙晚起。', ts: 4 },
    ],
  });
  const result = await perform('那么谁应该现在出发？', () => answer('甲。'), { part: 0 });
  const [request] = complete(result);
  assert(request.messages.some(message => message.role === 'user' && message.content === '最近问题里的条件仅限甲乙两人'));
  assert(request.messages.some(message => message.role === 'assistant' && message.content === '最近回答原文：甲早起，乙晚起。'));
  assert(!textIn(request).includes('很旧问题开头'));
  assert(!textIn(request).includes('很旧回答也应和旧问题一起移除'));
  checkRequestLimits(request, SMALL_LIMITS);
});

await test('未知模型档案仍可发送小请求，显式极小输入限制不会悄悄向上取整', async () => {
  reset(undefined);
  const unknown = await perform('你好。', () => answer('你好。'), { part: 0 });
  const [ordinary] = complete(unknown);
  assert.equal(ordinary.model, MODEL);
  reset({ contextWindow: 32000, maxInputTokens: 2, maxOutputTokens: 128 });
  const impossible = await perform('必需系统提示和这条问题显然无法放进两个 token。', () => answer('不应发送'), { part: 0 });
  assert.equal(impossible.requests.length, 0, '模型收到突破独立输入上限的请求');
  assert.equal(impossible.terminal.type, 'error');
});

if (fails) process.exitCode = 1;
console.log(`RESULT ${fails ? `FAIL ${fails}` : 'PASS'}`);
