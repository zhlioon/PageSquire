// 路 D「读全改默认」白盒测试。写法同 feedback-full-tool-test.mjs：esbuild 内存打包真实
// chat.ts 源码（含 chat-feedback-full.ts / bili-feedback-full.ts / bili-comments-full.ts 全链路）、
// 隔离的内存 Chrome 环境、桩 fetch（B站接口走确定性夹具、LLM 走 127.0.0.1 桩 SSE），经真实的
// chat Port 发 chat.start。不联网、不开浏览器、不调真实模型。
// 覆盖：
//   1. 入口判定 isWholeVideoFeedbackRead 逐种参数组合（只有 kind+scope=all 弹幕／只有
//      kind=comments 评论是整体读取；窗口/时间段/关键词/样式/rootId/cursor/append/order/
//      count/full=true 各自都判为局部或显式路径）；
//   2. 弹幕量小（3 段一批读完放得下）→ 原文直给：回执含「已读全」说明头与全部原文、
//      摘要请求数 0、快照 complete=true；
//   3. 弹幕量中（2 段长弹幕＋窄预算放不下）→ 走分块摘要：最终证据说明头含「原文较长」、
//      快照 complete=true；
//   4. 弹幕量大（30 段）→ 第一批 24 段后停下：回执含「本次是整体读取的第一批」与
//      「回复「继续」」提示、不含「请立刻再次调用」；用户「继续」后以整体参数再调 → 从
//      第 25 段接着读（前 24 段没有重新请求）→ 读完给最终证据；
//   5. 显式 full=true 未读完 → 提示句与基线逐字相同（「请立刻再次调用…」）；显式 full=true
//      一批读完且放得下 → 同样原文直给；
//   6. 评论量小（主评论两通道各 1 页＋2 个需要展开的楼）→ 原文直给、含楼中楼；评论量大
//      （主评论多页）→ 第一批后停下并提示继续；
//   7. 整体读取第一批即被限流 → 回执含「不要立刻重试」现有提示与进度；
//   8. 系统提示与工具说明：新文字已替换、旧句不再出现；
//   9. 端到端局部路径不变：带 keyword 的整片弹幕读取仍走普通抽样路径（快照 key 非 full）。
// 用法：node qa/harness/read-full-default-test.mjs
//   PS_SRC_ROOT=<源码根目录>  指定要打包的源码根目录（默认本 worktree 根目录），
//                             用于对路 D 之前基线的反向验证（基线没有整体读取判定与直给行为，
//                             本套件用例会失败；失败集合差异见交回报告）。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(import.meta.dirname, '../../package.json'))('esbuild');

// 基线的 chat.ts 没有 isWholeVideoFeedbackRead 导出（named import 会在构建阶段失败）：
// 经 namespace + 动态索引取用，缺失时运行时得到 undefined，用例层降级报「基线没有整体读取判定」。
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
  logLevel: 'silent',
});
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);
const { registerChatPort } = mod;
const isWholeVideoFeedbackRead = typeof mod.pickChatExport('isWholeVideoFeedbackRead') === 'function'
  ? mod.pickChatExport('isWholeVideoFeedbackRead')
  : null;
const SYSTEM_PROMPT = typeof mod.pickChatExport('SYSTEM_PROMPT') === 'string'
  ? mod.pickChatExport('SYSTEM_PROMPT')
  : '';
const CHAT_TOOLS = Array.isArray(mod.pickChatExport('CHAT_TOOLS')) ? mod.pickChatExport('CHAT_TOOLS') : [];
const feedbackTool = () => CHAT_TOOLS.find((tool) => tool?.function?.name === 'read_video_feedback')?.function;
const requireCapable = () => {
  if (!isWholeVideoFeedbackRead) throw new Error('基线没有整体读取判定：isWholeVideoFeedbackRead 导出不存在');
};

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

const PORT = 47904;
const LIMITS = { contextWindow: 128_000, maxInputTokens: 96_000, maxOutputTokens: 4096 };
const BV = 'BV1RDTEST';
const AID = 400;
const CID = 2200;

// ---- B站夹具 ----
function integer(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(n & 127n);
    n >>= 7n;
    if (n) byte |= 128;
    bytes.push(byte);
  } while (n);
  return bytes;
}
const numberField = (field, value) => [...integer(field * 8), ...integer(value)];
const textField = (field, text) => {
  const bytes = [...new TextEncoder().encode(text)];
  return [...integer(field * 8 + 2), ...integer(bytes.length), ...bytes];
};
function dm(id, position, text) {
  const bytes = [...numberField(1, id), ...numberField(2, Math.round(position * 1000)), ...numberField(3, 1),
    ...numberField(4, 25), ...numberField(5, 0xffffff), ...textField(6, 'anonymous-hash'),
    ...textField(7, text), ...numberField(8, 1700000000)];
  return [10, ...integer(bytes.length), ...bytes];
}
const jsonOk = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
const limited = () => new Response(JSON.stringify({ code: -352, message: '请求被限流', data: null }), { headers: { 'content-type': 'application/json' } });

let bilibiliSegments = 3;
let danPerSegment = 1; // 每段弹幕条数（量中场景加大）
let throttleSegment = 0;
let segCalls = [];
let mainCalls = [];
let threadCalls = [];
let biliCalls = 0;
const resetBili = () => {
  bilibiliSegments = 3;
  danPerSegment = 1;
  throttleSegment = 0;
  segCalls = [];
  mainCalls = [];
  threadCalls = [];
  biliCalls = 0;
};
const mainComment = (id, likes, rcount, previewReplies = []) => ({ rpid_str: String(id), content: { message: `主评论${id}` }, member: { uname: `用户${id}` }, ctime: 1700000000 + id, like: likes, rcount, root: 0, parent: 0, replies: previewReplies });
const replyComment = (id, rootId) => ({ rpid_str: String(id), content: { message: `回复${id}` }, member: { uname: `用户${id}` }, ctime: 1700000000 + id, like: 1, rcount: 0, root: rootId, root_str: String(rootId), parent: rootId, parent_str: String(rootId) });
/** 主评论页夹具：mainPages 页热门（每页 mainPerPage 条、前 withThreads 条各带 threadPages 页楼）＋近期 1 页空。 */
function setupCommentFixture(mainPages, mainPerPage, withThreads, threadPagesCount) {
  hotPages = Array.from({ length: mainPages }, (_, p) => ({
    is_end: p === mainPages - 1, next: p === mainPages - 1 ? '' : String(p + 1),
    replies: Array.from({ length: mainPerPage }, (_, i) => {
      const id = p * mainPerPage + i + 1;
      return mainComment(id, id, id <= withThreads ? threadPagesCount * 20 : 0);
    }),
  }));
  timePages = [{ is_end: true, next: '', replies: [] }];
  threadPagesMap = new Map();
  for (let id = 1; id <= withThreads; id++) {
    threadPagesMap.set(String(id), Array.from({ length: threadPagesCount }, (_, p) =>
      Array.from({ length: 20 }, (_, i) => replyComment(id * 1000 + p * 20 + i + 1, id))));
  }
}
let hotPages = [];
let timePages = [];
let threadPagesMap = new Map();

globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (url.hostname === 'api.bilibili.com') {
    biliCalls++;
    if (url.pathname.endsWith('/nav')) {
      return jsonOk({ wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } });
    }
    if (url.pathname.endsWith('/view')) {
      return jsonOk({ aid: AID, bvid: BV, title: '读全默认白盒视频', pages: [{ page: 1, cid: CID, duration: bilibiliSegments * 360 }], stat: { reply: 800, danmaku: 900 } });
    }
    if (url.pathname === '/x/v2/reply/wbi/main') {
      const mode = url.searchParams.get('mode');
      const offset = JSON.parse(url.searchParams.get('pagination_str')).offset || '0';
      const pages = mode === '3' ? hotPages : timePages;
      const page = pages[Number(offset)];
      if (!page) throw new Error(`unexpected main page mode=${mode} offset=${offset}`);
      mainCalls.push({ mode: Number(mode), offset: Number(offset) });
      return jsonOk({ cursor: { is_end: page.is_end, pagination_reply: { next_offset: page.next } }, replies: page.replies, top_replies: [] });
    }
    if (url.pathname === '/x/v2/reply/reply') {
      const rootId = url.searchParams.get('root');
      const pn = Number(url.searchParams.get('pn'));
      const pages = threadPagesMap.get(rootId);
      const rows = pages?.[pn - 1];
      if (!rows) throw new Error(`unexpected thread page root=${rootId} pn=${pn}`);
      threadCalls.push({ root: rootId, pn });
      return jsonOk({ replies: rows, page: { count: pages.flat().length } });
    }
    if (url.pathname.endsWith('seg.so')) {
      const segment = Number(url.searchParams.get('segment_index'));
      segCalls.push(segment);
      if (throttleSegment && segment === throttleSegment) return limited();
      return new Response(new Uint8Array(
        Array.from({ length: danPerSegment }, (_, i) => dm((segment - 1) * danPerSegment + i + 1, (segment - 1) * 360 + 10 + i * 0.5, danPerSegment === 1 ? `分段 ${segment} 原文` : `分段${segment}观点${i}：` + '详细论述内容。'.repeat(5))).flat(),
      ));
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
    id: 'rd-p', name: 'RD', provider: '自定义', protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'rd-model', limits: LIMITS,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'rd-p' });
  localStore.set('ps.sessions', [sessionId]);
  localStore.set(`ps.s.${sessionId}`, {
    id: sessionId, title: '读全默认会话',
    messages: [
      { role: 'user', content: question, ts: 1000 },
      { role: 'assistant', content: '', mid: `mid_${sessionId}`, ts: 1001 },
    ],
    createdAt: 1, updatedAt: 1,
  });
}

function addUserMessage(sessionId, content, ts) {
  const stored = localStore.get(`ps.s.${sessionId}`);
  stored.messages.push({ role: 'user', content, ts }, { role: 'assistant', content: '', mid: `mid_${sessionId}_${ts}`, ts: ts + 1 });
  localStore.set(`ps.s.${sessionId}`, stored);
}

/** 路 C：弹幕/评论快照列表在独立键 ps.fb.<会话id>。 */
function feedbackStore(sessionId) {
  return localStore.get(`ps.fb.${sessionId}`) ?? [];
}

async function runTurn(sessionId) {
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: mkListener(), onDisconnect: mkListener() };
  onConnect.call(port);
  const terminal = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { port.onMessage.call({ type: 'chat.stop' }); reject(new Error('chat port timeout')); }, 120_000);
    port.postMessage = (ev) => {
      if (!['done', 'error'].includes(ev.type)) return;
      clearTimeout(timer);
      resolve(ev);
    };
    port.onMessage.call({ type: 'chat.start', sessionId, mid: `mid_${sessionId}`, session: localStore.get(`ps.s.${sessionId}`), pageCtx });
  });
  return { terminal };
}

const pageCtx = { isBili: true, title: '读全默认白盒视频', url: `https://www.bilibili.com/video/${BV}`, bili: { bvid: BV, page: 1 } };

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

// ===========================================================================
// 1. 入口判定：逐种参数组合（纯函数单测）
// ===========================================================================

await test('whole-入口判定-弹幕整体与各局部组合', () => {
  requireCapable();
  const cases = [
    [{ kind: 'danmaku', scope: 'all' }, true, '弹幕 scope=all 是整体读取'],
    [{ kind: 'danmaku', scope: 'all', includeAuthor: true }, true, '弹幕带 includeAuthor 仍整体'],
    [{ kind: 'danmaku', scope: 'all', includeStyle: true }, true, '弹幕带 includeStyle 仍整体'],
    [{ kind: 'danmaku', scope: 'all', includeAuthor: true, includeStyle: true }, true, '弹幕带两个展示选项仍整体'],
    [{ kind: 'danmaku' }, false, '弹幕省略 scope 走播放点窗口路径'],
    [{ kind: 'danmaku', scope: 'window' }, false, '弹幕 window 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', position: 100 }, false, '弹幕带 position 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', startSec: 0 }, false, '弹幕带 startSec 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', endSec: 60 }, false, '弹幕带 endSec 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', keyword: '关键词' }, false, '弹幕带 keyword 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', color: 16711680 }, false, '弹幕带 color 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', fontSize: 25 }, false, '弹幕带 fontSize 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', mode: 1 }, false, '弹幕带 mode 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', cursor: 'x' }, false, '弹幕带 cursor 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', append: true }, false, '弹幕带 append 是局部续读'],
    [{ kind: 'danmaku', scope: 'all', rootId: '9' }, false, '弹幕带 rootId 是局部读取'],
    [{ kind: 'danmaku', scope: 'all', full: true }, false, '弹幕 full=true 走显式读全分支'],
    [{ kind: 'danmaku', scope: 'all', full: false }, true, '弹幕 full=false 不影响整体判定'],
  ];
  for (const [args, expected, label] of cases) {
    assert.equal(isWholeVideoFeedbackRead(args), expected, label);
  }
});

await test('whole-入口判定-评论整体与各局部组合', () => {
  requireCapable();
  const cases = [
    [{ kind: 'comments' }, true, '评论只传 kind 是整体读取'],
    [{ kind: 'comments', includeAuthor: true }, true, '评论带 includeAuthor 仍整体'],
    [{ kind: 'comments', includeStyle: true }, true, '评论带 includeStyle 仍整体'],
    [{ kind: 'comments', includeAuthor: true, includeStyle: true }, true, '评论带两个展示选项仍整体'],
    [{ kind: 'comments', order: 'hot' }, false, '评论带 order 是局部读取'],
    [{ kind: 'comments', count: 200 }, false, '评论带 count 是局部读取'],
    [{ kind: 'comments', order: 'mixed', count: 100 }, false, '评论带 order+count 是局部读取'],
    [{ kind: 'comments', cursor: 'x' }, false, '评论带 cursor 是局部读取'],
    [{ kind: 'comments', append: true }, false, '评论带 append 是局部续读'],
    [{ kind: 'comments', keyword: '关键词' }, false, '评论带 keyword 是局部读取'],
    [{ kind: 'comments', rootId: '1' }, false, '评论带 rootId 是楼中楼定向读取'],
    [{ kind: 'comments', position: 30 }, false, '评论带 position 是局部读取'],
    [{ kind: 'comments', startSec: 0, endSec: 60 }, false, '评论带时间段是局部读取'],
    [{ kind: 'comments', color: 1 }, false, '评论带 color 是局部读取'],
    [{ kind: 'comments', fontSize: 25 }, false, '评论带 fontSize 是局部读取'],
    [{ kind: 'comments', mode: 4 }, false, '评论带 mode 是局部读取'],
    [{ kind: 'comments', full: true }, false, '评论 full=true 走显式读全分支'],
    [{}, false, '缺 kind 不判整体'],
  ];
  for (const [args, expected, label] of cases) {
    assert.equal(isWholeVideoFeedbackRead(args), expected, label);
  }
});

// ===========================================================================
// 8. 提示词与工具说明：新文字已替换、旧句不再出现
// ===========================================================================

await test('prompt-系统提示换为整体读取指引且旧句不再出现', () => {
  assert.ok(SYSTEM_PROMPT.includes('整片弹幕与整体评论会自动按顺序读取：量小时一次读全并直接给出原文，量大时先读一批'),
    '系统提示应写明自动读取与量小/量大行为');
  assert.ok(SYSTEM_PROMPT.includes('弹幕：问提问播放点附近（如「现在」「刚才」）用 window（前后各 30 秒）；问整片用 scope=all'),
    '系统提示应保留 window/整片指引');
  assert.ok(SYSTEM_PROMPT.includes('评论：整体了解时只传 kind=comments'), '系统提示应写明评论整体入口');
  assert.ok(SYSTEM_PROMPT.includes('回复「继续」可以接着读'), '系统提示应写明「继续」续读');
  assert.ok(SYSTEM_PROMPT.includes('要按排序、数量、关键词、时间段或指定楼层读取时带相应参数'),
    '系统提示应写明局部参数入口');
  assert.ok(!SYSTEM_PROMPT.includes('评论默认 mixed 读取 100 条'), '旧句「评论默认 mixed 读取 100 条」不得再出现');
  assert.ok(!SYSTEM_PROMPT.includes('查下一批用 append=true'), '旧句「查下一批用 append=true」不得再出现');
  assert.ok(!SYSTEM_PROMPT.includes('用户明确要求读全部评论（含楼中楼）时用 full=true 按顺序读全'),
    '旧句「用户明确要求读全部评论…full=true」不得再出现');
});

await test('prompt-工具描述换为整体读取指引且旧句不再出现', () => {
  const desc = feedbackTool()?.description ?? '';
  assert.ok(desc.includes('问整片用all，会自动按顺序读取当前分P：量小时一次读全直接给原文，量大时先读一批'),
    `工具描述应写明弹幕整体读取行为：${desc.slice(0, 120)}`);
  assert.ok(desc.includes('整体了解只传kind=comments'), '工具描述应写明评论整体入口');
  assert.ok(desc.includes('要指定排序或数量时才传order、count'), '工具描述应写明局部排序/数量入口');
  assert.ok(desc.includes('用户说继续就带相同参数再调用，从断点接着读'), '工具描述应写明继续续读');
  assert.ok(desc.includes('回执含评论总数（含楼中楼）与弹幕总数'), '工具描述应保留总数说明');
  assert.ok(!desc.includes('评论默认mixed'), '旧句「评论默认mixed」不得再出现');
  assert.ok(!desc.includes('整分P概览用all'), '旧句「整分P概览用all」不得再出现');
  assert.ok(!desc.includes('count=100或200且沿用原排序'), '旧句「count=100或200且沿用原排序」不得再出现');
  assert.ok(!desc.includes('读完才作答'), '旧句「读完才作答」不得再出现');
});

await test('prompt-full参数说明换为与整体读取同路径的表述', () => {
  const fullDesc = feedbackTool()?.parameters?.properties?.full?.description ?? '';
  assert.ok(fullDesc.includes('与整体读取走同一条读取路径'), `full 说明应写明与整体读取同路径：${fullDesc}`);
  assert.ok(fullDesc.includes('模型会在本轮里连续续读直到读完'), 'full 说明应写明显式读全的连续续读');
  assert.ok(fullDesc.includes('未读完按回执提示带append=true续读'), 'full 说明应保留续读提示');
  assert.ok(!fullDesc.includes('仅当用户明确要求读取全部弹幕或全部评论'), '旧句「仅当用户明确要求读取全部…」不得再出现');
});

// ===========================================================================
// 2. 弹幕量小：3 段一批读完且放得下 → 原文直给（零摘要请求）
// ===========================================================================
{
  const sessionId = 'rd-small';
  setupSession(sessionId, '这个视频的弹幕都说了什么');
  resetBili();
  bilibiliSegments = 3;
  let receipt = '';
  let summarizeCount = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) { summarizeCount++; return chatAnswer('笔记：不应发生。'); }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', scope: 'all' }, 'call_small_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('SMALL_DONE：已基于全部弹幕原文作答。');
  };
  requestIdx = 0;
  const res = await runTurn(sessionId);
  await test('small-弹幕量小一批读完放得下原文直给', () => {
    requireCapable();
    assert.equal(res.terminal.type, 'done', `应正常收尾：${res.terminal.message ?? ''}`);
    assert.deepEqual(segCalls, [1, 2, 3], '3 个分段各请求一次');
    assert.ok(receipt.includes('【已读全｜读全默认白盒视频'), `回执应以已读全说明头开头：${receipt.slice(0, 200)}`);
    assert(receipt.includes('本分P共 3 条弹幕，已全部读取，以下为全部原文。'), `说明头应写清事实：${receipt.slice(0, 240)}`);
    assert(receipt.includes('本批提供 3 / 3 条匹配原文'), `应按普通读取同一格式交代本批提供数：${receipt.slice(0, 300)}`);
    assert(receipt.includes('[0:10] 分段 1 原文') && receipt.includes('[6:10] 分段 2 原文') && receipt.includes('[12:10] 分段 3 原文'),
      '回执应包含全部原文行');
    assert.equal(summarizeCount, 0, `原文直给不做任何摘要请求，实际 ${summarizeCount}`);
    assert(!receipt.includes('请立刻再次调用'), '直给回执不需要续读提示');
    const snapshot = feedbackStore(sessionId).at(-1);
    assert.equal(snapshot.key, `danmaku-full:${CID}`);
    assert.equal(snapshot.complete, true, '快照应标记读完');
    assert.equal(snapshot.full.readCount, 3);
  });
}

// ===========================================================================
// 3. 弹幕量中：2 段长弹幕＋窄预算放不下 → 分块摘要，最终证据说明头含「原文较长」
// ===========================================================================
{
  const sessionId = 'rd-medium';
  setupSession(sessionId, '总结这个视频的全部弹幕');
  resetBili();
  bilibiliSegments = 2;
  danPerSegment = 80;
  const texts = [];
  for (let segment = 1; segment <= 2; segment++) {
    for (let i = 0; i < 80; i++) texts.push(`分段${segment}观点${i}：` + '详细论述内容。'.repeat(5));
  }
  // 小预算：一批 160 条长原文（约 2.5 万字符）放不下 → 必须分块摘要；预算又不至于把
  // 最终证据轮压得只剩回执摘要（fitToolTail 压缩会让回执断言失真），取 9000 输入档。
  const narrowLimits = { contextWindow: 12_000, maxInputTokens: 9000, maxOutputTokens: 512 };
  const originalProfiles = localStore.get('ps.modelProfiles.local');
  const originalMeta = localStore.get('ps.modelProfiles.meta');
  localStore.set('ps.modelProfiles.local', [{
    id: 'rd-narrow', name: 'RDN', provider: '自定义', protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'synthetic-key', model: 'rd-model', limits: narrowLimits,
  }]);
  localStore.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'rd-narrow' });
  let receipt = '';
  let summarizeCount = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) {
      summarizeCount++;
      return chatAnswer(`块笔记${summarizeCount}：本块弹幕以详细论述为主。`);
    }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', scope: 'all' }, 'call_medium_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('MEDIUM_DONE：已基于全部笔记作答。');
  };
  requestIdx = 0;
  const res = await runTurn(sessionId);
  console.log(`INFO medium 场景摘要请求次数：${summarizeCount}`);
  await test('medium-弹幕量中放不下走摘要且说明头含原文较长', () => {
    requireCapable();
    assert.equal(res.terminal.type, 'done', `应正常收尾：${res.terminal.message ?? ''}`);
    assert.deepEqual(segCalls, [1, 2], '两个分段各请求一次（一批读完）');
    assert.ok(summarizeCount >= 2, `放不下应分块摘要，实际 ${summarizeCount} 次`);
    assert(receipt.includes('【弹幕全量读取｜读全默认白盒视频'), `回执应为最终证据抬头：${receipt.slice(0, 200)}`);
    assert(receipt.includes('原文较长，以下为按顺序整理的全部笔记，不是原文；原文可在参考资料中查看。'),
      `说明头应含「原文较长」附加句：${receipt.slice(0, 400)}`);
    assert(receipt.includes('已按顺序读完本分P全部 2 个 6 分钟分段'), '证据应交代读全口径');
    assert(!receipt.includes('【已读全｜'), '放不得下时不得声称原文直给');
    const snapshot = feedbackStore(sessionId).at(-1);
    assert.equal(snapshot.complete, true, '快照应标记读完');
    assert.equal(snapshot.full.notes.length, summarizeCount, '每块各存一条笔记');
  });
  localStore.set('ps.modelProfiles.local', originalProfiles);
  localStore.set('ps.modelProfiles.meta', originalMeta);
}

// ===========================================================================
// 4. 弹幕量大：30 段 → 第一批 24 段后停下，提示「继续」；第二轮整体参数从断点接着读
// ===========================================================================
{
  const sessionId = 'rd-large';
  setupSession(sessionId, '这个视频的弹幕整体都在讨论什么');
  resetBili();
  bilibiliSegments = 30;
  let firstReceipt = '';
  let finalReceipt = '';
  let segAfterTurn1 = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批弹幕要点。');
    const msgs = body.messages ?? [];
    const toolRounds = msgs.filter((m) => m.role === 'tool').length;
    const userContinue = msgs.some((m) => m.role === 'user' && String(m.content ?? '').trim() === '继续');
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', scope: 'all' }, 'call_large_a');
    if (!userContinue) {
      firstReceipt = lastToolReceipt(body);
      return chatAnswer('LARGE_PARTIAL：已读完前 24 段，回复「继续」可以接着读。');
    }
    finalReceipt = lastToolReceipt(body);
    return chatAnswer('LARGE_DONE：已基于全部弹幕作答。');
  };
  requestIdx = 0;
  const turn1 = await runTurn(sessionId);
  segAfterTurn1 = segCalls.length;
  // 断言在整轮结束后消费：先捕获第一轮后的快照状态（第二轮会覆盖同一 key 的快照）。
  const snapshotAfterTurn1 = structuredClone(feedbackStore(sessionId).find((item) => item.key === `danmaku-full:${CID}`));
  addUserMessage(sessionId, '继续', 2000);
  requestIdx = 0;
  const turn2 = await runTurn(sessionId);
  await test('large-量大第一批24段停下并提示继续', () => {
    requireCapable();
    assert.equal(turn1.terminal.type, 'done', `第一轮应正常收尾：${turn1.terminal.message ?? ''}`);
    assert.deepEqual(segCalls.slice(0, segAfterTurn1), Array.from({ length: 24 }, (_, i) => i + 1), '第一批按顺序读 1–24 段');
    assert.ok(firstReceipt, '应捕获第一批回执');
    assert(firstReceipt.includes('本次是整体读取的第一批，尚未读完。'), `回执应说明整批未读完：${firstReceipt.slice(-260)}`);
    assert(firstReceipt.includes('回复「继续」可以接着读'), '回执应提示用户回复「继续」');
    assert(firstReceipt.includes('已读 a／共 b（及已读条数）'), '回执应让模型如实说明进度');
    assert(!firstReceipt.includes('请立刻再次调用'), '整体读取不得再催促模型本轮立刻续读');
    assert(firstReceipt.includes('不要在本轮自行继续读取'), '回执应明确本轮不再续读');
    assert(firstReceipt.includes('【弹幕全量读取｜进行中】'), '回执保留进度抬头与进度说明');
    assert(firstReceipt.includes('已读完 24/30 段'), '回执应带进度数字');
    assert.equal(snapshotAfterTurn1?.complete, false, '第一批后快照未读完');
    assert.equal(snapshotAfterTurn1?.full.doneUnits.length, 24);
  });
  await test('large-继续后整体参数从断点接着读并给最终证据', () => {
    requireCapable();
    assert.equal(turn2.terminal.type, 'done', `第二轮应正常收尾：${turn2.terminal.message ?? ''}`);
    assert.deepEqual(segCalls.slice(segAfterTurn1), Array.from({ length: 6 }, (_, i) => i + 25),
      `第二轮（不带 append 的整体参数）应从第 25 段接着读、前 24 段没有重新请求：实际 ${JSON.stringify(segCalls.slice(segAfterTurn1))}`);
    assert.ok(finalReceipt, '应捕获第二轮回执');
    assert(finalReceipt.includes('该视频有未读完的读全进度，本次已从断点接着读，没有从头重读。'),
      `自动续读说明应保留：${finalReceipt.slice(0, 160)}`);
    assert(finalReceipt.includes('【弹幕全量读取｜读全默认白盒视频'), '读完应给最终证据');
    assert(finalReceipt.includes('已按顺序读完本分P全部 30 个 6 分钟分段'), '最终证据应交代读全口径');
    assert(!finalReceipt.includes('【已读全｜'), '续读批次不适用原文直给');
    const snapshot = feedbackStore(sessionId).find((item) => item.key === `danmaku-full:${CID}`);
    assert.equal(snapshot.complete, true, '第二轮读完');
    assert.equal(snapshot.full.readCount, 30);
  });
}

// ===========================================================================
// 5. 显式 full=true：未读完提示句逐字不变；一批读完且放得下同样原文直给
// ===========================================================================
{
  const sessionId = 'rd-full-partial';
  setupSession(sessionId, '把整个视频的弹幕都读全');
  resetBili();
  bilibiliSegments = 30;
  let receipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批弹幕要点。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_fp_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('FP_DONE_PARTIAL：已读完前 24 段。');
  };
  requestIdx = 0;
  const res = await runTurn(sessionId);
  await test('full-显式full未读完提示句与基线逐字相同', () => {
    requireCapable();
    assert.equal(res.terminal.type, 'done', `应正常收尾：${res.terminal.message ?? ''}`);
    assert(receipt.includes('请立刻再次调用 read_video_feedback（kind=danmaku、full=true、append=true）继续读取下一段区间；全部读完后再向用户作答，不要把部分结果当作完整结论。'),
      `显式 full 的提示句应与基线逐字相同：${receipt.slice(-300)}`);
    assert(!receipt.includes('本次是整体读取'), '显式 full 回执不得出现整体读取措辞');
  });
}
{
  const sessionId = 'rd-full-small';
  setupSession(sessionId, '把整个视频的弹幕都读全');
  resetBili();
  bilibiliSegments = 3;
  let receipt = '';
  let summarizeCount = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) { summarizeCount++; return chatAnswer('笔记：不应发生。'); }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', full: true }, 'call_fs_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('FS_DONE：已基于全部弹幕原文作答。');
  };
  requestIdx = 0;
  const res = await runTurn(sessionId);
  await test('full-显式full一批读完且放得下同样原文直给', () => {
    requireCapable();
    assert.equal(res.terminal.type, 'done', `应正常收尾：${res.terminal.message ?? ''}`);
    assert(receipt.includes('【已读全｜读全默认白盒视频'), `回执应以已读全说明头开头：${receipt.slice(0, 200)}`);
    assert(receipt.includes('本分P共 3 条弹幕，已全部读取，以下为全部原文。'), '说明头与整体读取相同');
    assert(receipt.includes('[0:10] 分段 1 原文'), '回执应包含原文行');
    assert.equal(summarizeCount, 0, `原文直给不做任何摘要请求，实际 ${summarizeCount}`);
    const snapshot = feedbackStore(sessionId).at(-1);
    assert.equal(snapshot.complete, true);
  });
}

// ===========================================================================
// 6. 评论量小／量大
// ===========================================================================
{
  const sessionId = 'rd-c-small';
  setupSession(sessionId, '这个视频的评论整体都在说什么');
  resetBili();
  // 量小：热门 1 页 2 条主评论（各带 2 页楼中楼）＋近期 1 页空 → 4 条主评论口径中
  // 主评论 2 条、楼 2 个各 40 条回复；近期通道 1 页（0 条）也各读一次。
  setupCommentFixture(1, 2, 2, 2);
  let receipt = '';
  let summarizeCount = 0;
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) { summarizeCount++; return chatAnswer('笔记：不应发生。'); }
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments' }, 'call_cs_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('CS_DONE：已基于全部评论原文作答。');
  };
  requestIdx = 0;
  const res = await runTurn(sessionId);
  await test('c-small-评论量小一批读完放得下原文直给含楼中楼', () => {
    requireCapable();
    assert.equal(res.terminal.type, 'done', `应正常收尾：${res.terminal.message ?? ''}`);
    assert.ok(threadCalls.length >= 4, `两个楼应各翻 2 页，实际 ${JSON.stringify(threadCalls)}`);
    assert(receipt.includes('【已读全｜读全默认白盒视频'), `回执应以已读全说明头开头：${receipt.slice(0, 200)}`);
    assert(receipt.includes('共读取主评论 2 条、楼中楼回复 80 条'), `说明头应写清评论口径：${receipt.slice(0, 260)}`);
    assert(receipt.includes('站点统计该视频共 800 条评论（含楼中楼）'), '说明头应带站点统计总数');
    assert(receipt.includes('以下为全部原文'), '说明头应声明以下为原文');
    assert(receipt.includes('所属主评论 1：主评论1'), '直给应包含楼中楼回复及其所属主评论');
    assert(receipt.includes('[评论 '), '回执应包含评论原文行');
    assert.equal(summarizeCount, 0, `原文直给不做任何摘要请求，实际 ${summarizeCount}`);
    const snapshot = feedbackStore(sessionId).at(-1);
    assert.equal(snapshot.key, `comments-full:${AID}`);
    assert.equal(snapshot.complete, true, '快照应标记读完');
    assert.deepEqual(snapshot.comments?.pendingIds, [], '全部原文已提供，pendingIds 应清空');
  });
}
{
  const sessionId = 'rd-c-large';
  setupSession(sessionId, '这个视频的评论整体都在说什么');
  resetBili();
  // 量大：热门 30 页、近期空 → 两通道交替翻页，单批 24 次请求预算内主评论读不完。
  setupCommentFixture(30, 20, 0, 0);
  let receipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批评论要点。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'comments' }, 'call_cl_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('CL_PARTIAL：已读取部分评论，回复「继续」可以接着读。');
  };
  requestIdx = 0;
  const res = await runTurn(sessionId);
  await test('c-large-评论量大第一批后停下并提示继续', () => {
    requireCapable();
    assert.equal(res.terminal.type, 'done', `应正常收尾：${res.terminal.message ?? ''}`);
    assert.equal(mainCalls.length, 24, `第一批应按请求预算读满 24 次主评论请求，实际 ${mainCalls.length}`);
    assert.ok(receipt, '应捕获第一批回执');
    assert(receipt.includes('本次是整体读取的第一批，尚未读完。'), `回执应说明整批未读完：${receipt.slice(-260)}`);
    assert(receipt.includes('回复「继续」可以接着读'), '回执应提示用户回复「继续」');
    assert(!receipt.includes('请立刻再次调用'), '整体读取不得再催促模型本轮立刻续读');
    // 进度数字以快照实际去重计数为准（末页 refill 的记录可能仍在缓冲未消费）。
    const mainsSeen = feedbackStore(sessionId).find((item) => item.key === `comments-full:${AID}`)?.comments?.seenIds.length ?? 0;
    assert.ok(mainsSeen > 0, '第一批应读到主评论');
    assert(receipt.includes(`主评论已累计读取 ${mainsSeen} 条`), `回执应带进度（快照计数 ${mainsSeen}）：${receipt.slice(0, 400)}`);
    const snapshot = feedbackStore(sessionId).find((item) => item.key === `comments-full:${AID}`);
    assert.equal(snapshot.complete, false, '第一批后快照未读完');
    assert.equal(threadCalls.length, 0, '主评论未读完时楼中楼不开始');
  });
}

// ===========================================================================
// 7. 限流：整体读取第一批即被限流 → 现有限流提示保留＋整批说明前缀＋进度
// ===========================================================================
{
  const sessionId = 'rd-throttle';
  setupSession(sessionId, '这个视频的弹幕都在说什么');
  resetBili();
  bilibiliSegments = 30;
  throttleSegment = 5;
  let receipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('批笔记：本批弹幕要点。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', scope: 'all' }, 'call_th_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('TH_ANSWER：读取被B站限流暂停了。');
  };
  requestIdx = 0;
  const res = await runTurn(sessionId);
  await test('throttle-整体读取第一批被限流回执如实且提示继续', () => {
    requireCapable();
    assert.equal(res.terminal.type, 'done', `应正常收尾：${res.terminal.message ?? ''}`);
    assert.deepEqual(segCalls, [1, 2, 3, 4, 5, 5], '第 5 段重试一次仍被拒后立即停批，之后零请求');
    assert(receipt.includes('【弹幕全量读取｜被B站限流暂停】'), `限流抬头保留：${receipt.slice(0, 160)}`);
    assert(receipt.includes('请不要立刻重试'), '现有「不要立刻重试」提示保留');
    assert(receipt.includes('本次是整体读取的第一批，尚未读完。'), `应加整批未读完说明：${receipt.slice(-300)}`);
    assert(receipt.includes('累计已读完 4/30 段'), '回执应带进度');
    const snapshot = feedbackStore(sessionId).find((item) => item.key === `danmaku-full:${CID}`);
    assert.equal(snapshot.complete, false);
    assert.deepEqual(snapshot.full.blockedUnits, [5]);
    assert.equal(snapshot.full.throttled, true);
  });
}

// ===========================================================================
// 9. 端到端局部路径不变：带 keyword 的整片弹幕读取走普通抽样路径
// ===========================================================================
{
  const sessionId = 'rd-local';
  setupSession(sessionId, '弹幕里有没有人提到分段');
  resetBili();
  bilibiliSegments = 6;
  let receipt = '';
  turnHandler = (body) => {
    if (isSummarizeRequest(body)) return chatAnswer('笔记：忽略。');
    const toolRounds = (body.messages ?? []).filter((m) => m.role === 'tool').length;
    if (toolRounds === 0) return chatTool('read_video_feedback', { kind: 'danmaku', scope: 'all', keyword: '分段' }, 'call_local_a');
    receipt = lastToolReceipt(body);
    return chatAnswer('LOCAL_DONE');
  };
  requestIdx = 0;
  const res = await runTurn(sessionId);
  await test('local-带keyword的整片弹幕读取仍走普通抽样路径', () => {
    requireCapable();
    assert.equal(res.terminal.type, 'done', `应正常收尾：${res.terminal.message ?? ''}`);
    assert.equal(segCalls.length, 6, '普通整片读取按均匀抽样请求全部分段（6 段 ≤12 上限）');
    const snapshot = feedbackStore(sessionId).at(-1);
    assert.equal(snapshot.full, undefined, '普通读取不写读全状态');
    assert.equal(snapshot.key.startsWith(`danmaku:${CID}:all:`), true, '快照 key 为普通抽样 key');
    assert(receipt.includes('【视频弹幕｜'), `回执保持普通读取格式：${receipt.slice(0, 160)}`);
    assert(!receipt.includes('【已读全｜'), '普通读取不得出现已读全说明头');
  });
}

const failed = results.filter((r) => !r.pass);
console.log(`\nASSERTIONS total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
if (failed.length) {
  for (const item of failed) console.log(`FAILED ${item.id}`);
  process.exitCode = 1;
}
