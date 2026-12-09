// 独立 QA 白盒套件（与开发者的四个套件相互独立，视角为「2026-12-08 事故应当被修好」）：
//   1. 端口级事故重演：智谱 Responses + glm-5.3-flash + open.bigmodel.cn/api/v1 + 无 limits，
//      B 站视频页 + 会话已种入全量字幕来源；第一轮流让模型调 import_subtitle(full)，
//      断言回喂轮请求 max_output_tokens=32768、reasoning.effort=low、携带字幕正文，
//      正常回答后 done；全程 ps.tasks 不新增（总结不得变成转笔记任务）。
//   2. 额度耗尽（response.incomplete + max_output_tokens，正文零字）：只发 1 次请求，
//      终止事件为 error 且文案为 F3 新文案，文案中的额度数字与请求输出上限一致。
//   3. 对照：'stop' 零正文仍自动重试一次后报旧文案（旧行为保持）。
//   4. 工具回喂轮的空返守卫：回喂后连续两次 'stop' 空返 → 总请求数 3（重试一次上限）+ 旧文案。
//   5. 输出预算边界：小窗口（24_000）分段请求输出 = min(8_192, 窗口/8, maxOutputTokens)；
//      maxOutputTokens=1_024 时对话请求输出 1_024；999_999 不抬高默认 32_768；
//      窗口 128_000 输出 16_000 且 输入+输出+安全余量 ≤ 窗口。
//   6. 补充：Responses 首档被 400（指名 max_output_tokens）拒绝后降档到 1_024 仍正常完成；
//      非智谱端点请求体不因本次修复多出字段（chat-completions 字段白名单、responses 无 reasoning）。
//   7. R2 端口级：首档 32_768 被 400 拒绝 → 降档 1_024 后 length 零正文：恰 2 次请求、error、
//      文案额度数字 = 实际生效的降档值 1,024（第一轮发现的一般问题 1 的正式回归用例）。
//   8. R2 请求层：onDone meta.outputCap 带出——未降档为 32_768、responses/chat-completions
//      降档后为 1_024。
// 全部数据为合成夹具 + stub fetch（对非模型域名一律抛错，杜绝联网），不触真实模型。
// 用法：node qa/harness/chat-050-fix-qa.mjs（从仓库根运行，退出码 0 为通过）。
// 修复前反向验证：整文件复制到 4d3bbf0 导出树的 qa/harness/ 下运行（依赖沿目录向上解析）。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');
// namespace import：修复前快照缺少部分具名导出（emptyReplyError 等），打包仍可进行，
// 运行时以 undefined 呈现 → 反向验证的失败点落在断言上而不是加载错误上。
const bundle = await build({
  stdin: {
    contents: `
      import * as chatMod from './src/background/chat';
      import * as llmMod from './src/lib/llm';
      import * as budgetMod from './src/lib/chat-budget';
      import * as longReadMod from './src/lib/chat-long-read';
      import * as sourcesMod from './src/lib/chat-sources';
      export { chatMod, llmMod, budgetMod, longReadMod, sourcesMod };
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
const { chatMod, llmMod, budgetMod, longReadMod, sourcesMod } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

// ---- chrome 假存储 + 假端口 ----
const saved = new Map();
const listener = () => ({ addListener(fn) { this.call = fn; } });
const connection = listener();
globalThis.chrome = {
  storage: {
    local: {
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
    },
    sync: { async get() { return {}; }, async set() {} },
  },
  runtime: { onConnect: connection, getPlatformInfo() {} },
  permissions: { async contains() { return true; } },
};
if (typeof chatMod.registerChatPort !== 'function') throw new Error('registerChatPort 不可用（源码结构变化？）');
chatMod.registerChatPort();

const taskCount = () =>
  (saved.get('ps.tasks')?.length ?? 0)
  + [...saved.keys()].filter((key) => key.startsWith('ps.t.')).length;

// ---- 模型请求脚本化 stub：只接受 open.bigmodel.cn（智谱 Responses）与 qa.invalid（假小窗口端点）----
let modelRequests = [];
let scripted = [];
// 分派模式：'script'=按 scripted 队列回放；'segment'=分段断言（校验每请求 max_tokens 期望值）
let fetchMode = 'script';
let segmentExpectMaxTokens = 0;
let segmentCount = 0;
function scriptFor(hostname) {
  return hostname === 'open.bigmodel.cn' || hostname === 'qa.invalid' || hostname === 'api.z.ai';
}
globalThis.fetch = async (address, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(address));
  if (!scriptFor(url.hostname)) throw new Error(`unexpected request（夹具禁止联网）: ${url.href}`);
  const body = JSON.parse(options.body);
  modelRequests.push(body);
  if (fetchMode === 'segment') {
    assert.equal(body.max_tokens, segmentExpectMaxTokens,
      `分段请求输出上限应为 ${segmentExpectMaxTokens}，实际 ${body.max_tokens}`);
    segmentCount++;
    return chatStream([
      { delta: { content: `第${segmentCount}段证据。` }, finish_reason: null },
      { delta: {}, finish_reason: 'stop' },
    ]);
  }
  if (fetchMode === 'ladder') {
    // 首档（携带大上限）按服务端 400 拒绝，后续按 scripted 队列回放。
    // 错误措辞按协议区分：chat-completions 的降档阶梯只认 max_tokens/max_completion_tokens 字样，
    // responses 认 max_output_tokens（与真实服务端、开发套件夹具同口径）。
    const expected = body.max_output_tokens ?? body.max_tokens;
    if (expected === 32_768) {
      const detail = body.max_tokens !== undefined
        ? 'max_tokens 超出该模型上限'
        : 'max_output_tokens 超出该模型上限';
      return new Response(JSON.stringify({ error: { message: detail } }),
        { status: 400, headers: { 'content-type': 'application/json' } });
    }
  }
  const next = scripted.shift();
  if (!next) throw new Error(`意外的第 ${modelRequests.length} 次模型请求：${url.href}`);
  return next(body);
};

const responsesStream = (events) => new Response(
  events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
);
const chatStream = (choices) => new Response(
  choices.map(choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
);

// ---- 事故同款模型配置与页面上下文 ----
const MODEL = 'glm-5.3-flash';
const ZHIPU_RESPONSES_BASE = 'https://open.bigmodel.cn/api/v1';
const MID = 'qa-050-mid';
const BVID = 'BVqa050Fix';
const QUESTION = '为整个视频做总结';

function setProfile(protocol, baseUrl, limits) {
  saved.set('ps.modelProfiles.local', [{
    id: 'qa-050-model', name: '独立 QA 模型', provider: '自定义', protocol,
    baseUrl, apiKey: 'fake-qa-key', model: MODEL, ...(limits ? { limits } : {}),
  }]);
  saved.set('ps.modelProfiles.meta', { sync: false, initialized: true, activeId: 'qa-050-model' });
}

function makeSubtitle(lines) {
  return sourcesMod.createSubtitleSource({
    url: `https://www.bilibili.com/video/${BVID}/`,
    bvid: BVID, cid: 9001, page: 1,
    title: '量子物理入门（独立 QA 夹具）', lang: 'qa', durationSec: lines.length * 7,
    lines,
  });
}
const SUBTITLE_LINE_CONTENT = (index) =>
  `第${index + 1}条讲解：量子隧穿的穿透概率随势垒宽度指数衰减，第${index + 1}组实验给出了直接测量结果。`;

function seedSession(subtitle) {
  saved.set('ps.sessions', ['qa050']);
  saved.set('ps.s.qa050', {
    id: 'qa050', title: '独立 QA 会话', createdAt: 1, updatedAt: 1,
    ...(subtitle ? { subtitleSource: subtitle } : {}),
    messages: [
      { role: 'user', content: QUESTION, ts: 1 },
      { role: 'assistant', content: '', mid: MID, ts: 2 },
    ],
  });
}

const PAGE_CTX = { isBili: true, bili: { bvid: BVID, page: 1 }, title: '量子物理入门 - 哔哩哔哩', url: `https://www.bilibili.com/video/${BVID}/` };

/** 页面在世：发起一轮对话并等待 done/error 终止事件（超时即失败） */
async function startChat() {
  const capturedFrom = modelRequests.length;
  const port = { name: 'ps-chat', sender: { tab: { id: 1 } }, onMessage: listener(), onDisconnect: listener() };
  connection.call(port);
  const terminal = new Promise((resolve) => {
    port.postMessage = (event) => {
      if (['done', 'error'].includes(event.type)) resolve(event);
    };
  });
  port.onMessage.call({ type: 'chat.start', sessionId: 'qa050', mid: MID, session: saved.get('ps.s.qa050'), pageCtx: PAGE_CTX });
  let timeoutReject;
  const timeoutPromise = new Promise((_, reject) => { timeoutReject = reject; });
  const guard = setTimeout(() => timeoutReject(new Error('chat Port 未在时限内收尾')), 20000);
  guard.unref?.();
  const terminalEvent = await Promise.race([terminal, timeoutPromise]);
  return { terminal: terminalEvent, requests: modelRequests.slice(capturedFrom) };
}

const NEW_EMPTY_REPLY = (tokens) =>
  `模型用完了本次输出额度（${tokens.toLocaleString('en-US')} token）仍没有写出正文，通常是思考占满了额度。可以重发一次、换个问法，或在模型配置里换思考量更少的模型。`;
const OLD_RETRIED = '模型未返回内容（已自动重试一次），请重发或换个问法';

const EXHAUSTED_RESPONSE_EVENTS = (reasoned) => [
  ...(reasoned ? [{ type: 'response.reasoning_text.delta', delta: '思考占满了输出额度，正文还没有开始' }] : []),
  {
    type: 'response.incomplete',
    response: { incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 2000, output_tokens: 32768 } },
  },
];
const EMPTY_STOP_RESPONSE_EVENTS = [{ type: 'response.completed', response: { status: 'completed', output: [] } }];
const TOOL_ITEM = { type: 'function_call', call_id: 'call_qa_full', name: 'import_subtitle', arguments: '{"scope":"full"}' };
const TOOL_CALL_EVENTS = [
  { type: 'response.output_item.added', output_index: 0, item: TOOL_ITEM },
  { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"scope":"full"}' },
  { type: 'response.output_item.done', output_index: 0, item: TOOL_ITEM },
  { type: 'response.completed', response: { status: 'completed', output: [TOOL_ITEM], usage: { input_tokens: 12000, output_tokens: 24 } } },
];
const ANSWER_EVENTS = (text) => [
  { type: 'response.output_text.delta', delta: text },
  { type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 13000, output_tokens: 48 } } },
];

let fails = 0;
async function test(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { fails++; console.error(`FAIL ${name}: ${error.message}`); }
}

function resetPortFixtures(protocol = 'responses', baseUrl = ZHIPU_RESPONSES_BASE, limits) {
  saved.clear();
  setProfile(protocol, baseUrl, limits);
  modelRequests = [];
  scripted = [];
}

// ============ 用例 1：端口级事故重演 ============
await test('事故重演：全量字幕回喂轮 max_output_tokens=32768 + reasoning.effort=low + 字幕正文在请求里，done 正常收尾，ps.tasks 不新增', async () => {
  resetPortFixtures();
  const subtitle = makeSubtitle(Array.from({ length: 200 }, (_, index) => ({
    from: index * 7, to: index * 7 + 6,
    content: SUBTITLE_LINE_CONTENT(index),
  })));
  seedSession(subtitle);
  const marker = SUBTITLE_LINE_CONTENT(136);
  assert.ok(subtitle.text.includes(marker), '夹具自检：字幕正文应包含标志性句子');
  const answer = '全片总结：视频从双缝实验讲起，逐步推导了隧穿概率公式，并用 200 组实验数据验证。';
  scripted = [() => responsesStream(TOOL_CALL_EVENTS), () => responsesStream(ANSWER_EVENTS(answer))];

  const { terminal, requests } = await startChat();

  assert.equal(requests.length, 2, `应共发出 2 次模型请求（工具轮 + 回喂轮），实际 ${requests.length}`);
  // 第一轮：预算系统默认输出 + 事故同款端点低思考档 + 携带工具定义
  assert.equal(requests[0].max_output_tokens, 32_768, `第一轮输出上限应为 32768（事故时为 4096），实际 ${requests[0].max_output_tokens}`);
  assert.equal(requests[0].reasoning?.effort, 'low', '第一轮 Responses 请求应带 reasoning.effort=low');
  assert.ok(Array.isArray(requests[0].tools) && requests[0].tools.some((t) => t.name === 'import_subtitle'),
    '第一轮应注入 import_subtitle 工具');
  // 第二轮（回喂轮）：同一预算 + 字幕正文随工具结果回喂
  assert.equal(requests[1].max_output_tokens, 32_768, `回喂轮输出上限应为 32768，实际 ${requests[1].max_output_tokens}`);
  assert.ok(requests[1].reasoning && requests[1].reasoning.effort === 'low' && Object.keys(requests[1].reasoning).length === 1,
    `回喂轮 reasoning 应为 {effort:'low'}，实际 ${JSON.stringify(requests[1].reasoning)}`);
  const secondSerialized = JSON.stringify(requests[1]);
  assert.ok(secondSerialized.includes(marker), '回喂轮请求体应包含全量字幕正文（标志性句子）');
  assert.ok(requests[1].input.some((item) => item.type === 'function_call_output'), '回喂轮应携带 function_call_output');
  assert.ok(requests[1].input.some((item) => item.type === 'function_call'), '回喂轮应携带第一轮的 function_call');
  // 终止事件：done + 正确正文，无 truncated 标记
  assert.equal(terminal.type, 'done', `终止事件应为 done，实际 ${terminal.type} ${terminal.message ?? ''}`);
  assert.equal(terminal.full, answer);
  assert.ok(!terminal.incomplete, '正常回答不应带 incomplete 标记');
  // 全量读字幕属于提问路径：不得新增转写任务
  assert.equal(taskCount(), 0, `ps.tasks 应为空（总结不得转笔记），实际 ${taskCount()} 条任务记录`);
});

// ============ 用例 2：额度耗尽只发一次 ============
await test('额度耗尽（response.incomplete + max_output_tokens，零正文）：只发 1 次请求，error 事件报 F3 新文案且额度数字与请求一致', async () => {
  resetPortFixtures();
  seedSession();
  scripted = [() => responsesStream(EXHAUSTED_RESPONSE_EVENTS(true))];
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 1, `额度耗尽的空返不应自动重试，实际发出 ${requests.length} 次`);
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.message, NEW_EMPTY_REPLY(32_768), `文案应为 F3 新文案，实际：${terminal.message}`);
  assert.equal(
    Number(terminal.message.match(/（([\d,]+) token）/)?.[1]?.replace(/,/g, '')),
    requests[0].max_output_tokens,
    '文案中的额度数字必须与本次请求的输出上限一致',
  );
});

// ============ 用例 3：'stop' 空返保持旧行为（重试一次 + 旧文案） ============
await test("'stop' 零正文：自动重试一次（共 2 次请求）后报旧文案", async () => {
  resetPortFixtures();
  seedSession();
  scripted = [() => responsesStream(EMPTY_STOP_RESPONSE_EVENTS), () => responsesStream(EMPTY_STOP_RESPONSE_EVENTS)];
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 2, `偶发空回应重试一次，实际 ${requests.length} 次`);
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.message, OLD_RETRIED, `应报旧文案，实际：${terminal.message}`);
});

// ============ 用例 4：工具回喂轮的空返守卫（同一次对话重试上限仍为一次） ============
await test('工具回喂轮后连续两次空返（stop）：守卫在续答轮同样生效，共 3 次请求（1 工具 + 2 文字）+ 旧文案', async () => {
  resetPortFixtures();
  seedSession();
  scripted = [
    () => responsesStream(TOOL_CALL_EVENTS),
    () => responsesStream(EMPTY_STOP_RESPONSE_EVENTS),
    () => responsesStream(EMPTY_STOP_RESPONSE_EVENTS),
  ];
  const { terminal, requests } = await startChat();
  assert.equal(requests.length, 3, `应共 3 次请求（工具轮 + 空返重试一次），实际 ${requests.length}`);
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.message, OLD_RETRIED);
  assert.equal(taskCount(), 0, '该路径也不应新增任务');
});

// ============ 用例 5：输出预算边界 ============
const SMALL_WINDOW = { llmBaseUrl: 'https://qa.invalid/v1', llmApiKey: 'fake-qa-key', llmModel: 'qa-small-window-model', llmProtocol: 'chat-completions' };
const LONG_ARTICLE = Array.from({ length: 60 }, (_, index) =>
  `第${index + 1}段讨论了长文分段分析在小窗口模型下的输出预算约束，并给出对应的验证结论与数据。`.repeat(12),
).join('\n\n');

await test('边界：窗口 24000 无 maxOutputTokens 时，分段请求输出上限 = min(8192, 窗口/8) = 3000，分段流程跑完出结果', async () => {
  resetPortFixtures('chat-completions', 'https://qa.invalid/v1', { contextWindow: 24_000 });
  const budget = budgetMod.resolveChatBudget({ ...SMALL_WINDOW, llmLimits: { contextWindow: 24_000 } });
  assert.equal(budget.outputTokens, 3_000, `窗口 24000 的对话默认输出应为 3000，实际 ${budget.outputTokens}`);
  fetchMode = 'segment';
  segmentExpectMaxTokens = 3_000;
  segmentCount = 0;
  try {
    const result = await longReadMod.analyzeLongArticle(
      { ...SMALL_WINDOW, llmLimits: { contextWindow: 24_000 } },
      '小窗口分段验证长文', LONG_ARTICLE, '输出上限是多少', () => true,
    );
    assert.ok(segmentCount >= 2, `长文应触发分段（>=2 次请求），实际 ${segmentCount}`);
    assert.match(result, /【长文分段分析｜小窗口分段验证长文】/, '结果应带分段分析抬头');
    assert.match(result, /第1段证据/, '分段笔记应完整归并');
  } finally {
    fetchMode = 'script';
  }
});

await test('边界：窗口 24000 + maxOutputTokens 2000 时，分段请求输出上限 = 2000（三者取最小）', async () => {
  resetPortFixtures('chat-completions', 'https://qa.invalid/v1', { contextWindow: 24_000, maxOutputTokens: 2_000 });
  fetchMode = 'segment';
  segmentExpectMaxTokens = 2_000;
  segmentCount = 0;
  try {
    const result = await longReadMod.analyzeLongArticle(
      { ...SMALL_WINDOW, llmLimits: { contextWindow: 24_000, maxOutputTokens: 2_000 } },
      '小窗口上限验证长文', LONG_ARTICLE, '输出上限是多少', () => true,
    );
    assert.ok(segmentCount >= 2, `长文应触发分段（>=2 次请求），实际 ${segmentCount}`);
    assert.match(result, /【长文分段分析｜小窗口上限验证长文】/, '分段流程应跑完出结果');
  } finally {
    fetchMode = 'script';
  }
});

await test('边界：maxOutputTokens=1024 时对话请求输出上限为 1024；999_999 时仍为 32768（不抬高默认值）', async () => {
  resetPortFixtures('chat-completions');
  saved.set('ps.modelProfiles.local', [{
    id: 'qa-050-model', name: '独立 QA 模型', provider: '自定义', protocol: 'chat-completions',
    baseUrl: ZHIPU_RESPONSES_BASE.replace('/api/v1', '/api/paas/v4'), apiKey: 'fake-qa-key', model: MODEL,
    limits: { maxOutputTokens: 1_024 },
  }]);
  let done = null;
  scripted = [() => chatStream([{ delta: { content: '好' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }])];
  const settings = { llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', llmApiKey: 'fake-qa-key', llmModel: MODEL, llmProtocol: 'chat-completions', llmLimits: { maxOutputTokens: 1_024 } };
  const budget = budgetMod.resolveChatBudget(settings);
  await llmMod.streamChat(settings, [{ role: 'user', content: '你好' }], {
    onDelta() {}, onDone(full, meta) { done = { full, meta }; }, onError(m) { done = { error: m }; },
  }, undefined, undefined, { budget });
  assert.ok(done && !done.error, `流应正常完成（${done?.error ?? ''}）`);
  assert.equal(modelRequests[0].max_tokens, 1_024, `配置 1024 时对话请求输出上限应为 1024，实际 ${modelRequests[0].max_tokens}`);

  resetPortFixtures('responses');
  saved.set('ps.modelProfiles.local', [{
    id: 'qa-050-model', name: '独立 QA 模型', provider: '自定义', protocol: 'responses',
    baseUrl: ZHIPU_RESPONSES_BASE, apiKey: 'fake-qa-key', model: MODEL,
    limits: { maxOutputTokens: 999_999 },
  }]);
  modelRequests = [];
  scripted = [() => responsesStream(ANSWER_EVENTS('好'))];
  const settings2 = { llmBaseUrl: ZHIPU_RESPONSES_BASE, llmApiKey: 'fake-qa-key', llmModel: MODEL, llmProtocol: 'responses', llmLimits: { maxOutputTokens: 999_999 } };
  const budget2 = budgetMod.resolveChatBudget(settings2);
  assert.equal(budget2.outputTokens, 32_768, 'maxOutputTokens=999999 不应抬高默认输出（仍 32768）');
  done = null;
  await llmMod.streamChat(settings2, [{ role: 'user', content: '你好' }], {
    onDelta() {}, onDone(full, meta) { done = { full, meta }; }, onError(m) { done = { error: m }; },
  }, undefined, undefined, { budget: budget2 });
  assert.ok(done && !done.error, `流应正常完成（${done?.error ?? ''}）`);
  assert.equal(modelRequests[0].max_output_tokens, 32_768, `请求里的输出上限应为 32768，实际 ${modelRequests[0].max_output_tokens}`);
});

await test('边界：窗口 128000 且不配限值时输出上限 16000，且 输入+输出+安全余量 ≤ 窗口', async () => {
  resetPortFixtures('chat-completions', 'https://qa.invalid/v1', { contextWindow: 128_000 });
  const budget = budgetMod.resolveChatBudget({ ...SMALL_WINDOW, llmLimits: { contextWindow: 128_000 } });
  assert.equal(budget.outputTokens, 16_000, `窗口 128000 的默认输出应为 16000，实际 ${budget.outputTokens}`);
  assert.ok(budget.inputTokens + budget.outputTokens + budget.safetyTokens <= 128_000,
    `不等式被破坏：${budget.inputTokens}+${budget.outputTokens}+${budget.safetyTokens} > 128000`);
  assert.equal(budget.inputTokens + budget.outputTokens + budget.safetyTokens, 128_000, '三者之和应恰好铺满窗口');
});

// ============ 用例 6：补充（降档阶梯与非智谱端点无多字段） ============
await test('补充：Responses 首档 32768 被 400（指名 max_output_tokens）拒绝后降档 1024 仍正常完成', async () => {
  resetPortFixtures();
  seedSession();
  fetchMode = 'ladder';
  scripted = [() => responsesStream(ANSWER_EVENTS('好'))];
  try {
    const settings = { llmBaseUrl: ZHIPU_RESPONSES_BASE, llmApiKey: 'fake-qa-key', llmModel: MODEL, llmProtocol: 'responses' };
    const budget = budgetMod.resolveChatBudget(settings);
    let done = null;
    await llmMod.streamChat(settings, [{ role: 'user', content: '你好' }], {
      onDelta() {}, onDone(full, meta) { done = { full, meta }; }, onError(m) { done = { error: m }; },
    }, undefined, undefined, { budget });
    assert.ok(done && !done.error, `降档后应正常完成（${done?.error ?? ''}）`);
    assert.equal(modelRequests.length, 2, `应恰好 2 次请求（32768 被拒 + 1024 成功），实际 ${modelRequests.length}`);
    assert.equal(modelRequests[1].max_output_tokens, 1_024, `降档后输出上限应为 1024，实际 ${modelRequests[1].max_output_tokens}`);
  } finally {
    fetchMode = 'script';
  }
});

await test('补充：非智谱端点不带 reasoning；chat-completions 请求体字段白名单无新增（model/messages/stream/reasoning_effort/max_tokens）', async () => {
  resetPortFixtures('responses', 'https://api.z.ai/api/v1');
  scripted = [(body) => new Response(
    [{ type: 'response.output_text.delta', delta: '好' }, { type: 'response.completed', response: {} }]
      .map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )];
  const zaiResponses = { llmBaseUrl: 'https://api.z.ai/api/v1', llmApiKey: 'fake-qa-key', llmModel: MODEL, llmProtocol: 'responses' };
  await llmMod.streamChat(zaiResponses, [{ role: 'user', content: '你好' }], {
    onDelta() {}, onDone() {}, onError(m) { throw new Error(m); },
  });
  assert.ok(!('reasoning' in modelRequests[0]), 'api.z.ai 的 Responses 请求体不应出现 reasoning 字段');

  scripted = [(body) => new Response(
    [{ delta: { content: '好' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]
      .map(choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`).join('') + 'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )];
  const zaiChat = { llmBaseUrl: 'https://api.z.ai/api/paas/v4', llmApiKey: 'fake-qa-key', llmModel: MODEL, llmProtocol: 'chat-completions' };
  await llmMod.streamChat(zaiChat, [{ role: 'user', content: '你好' }], {
    onDelta() {}, onDone() {}, onError(m) { throw new Error(m); },
  });
  const captured = modelRequests[1];
  assert.deepEqual(
    Object.keys(captured).sort(),
    ['max_tokens', 'messages', 'model', 'reasoning_effort', 'stream'],
    `chat-completions 请求体应只含既有字段，实际 ${JSON.stringify(Object.keys(captured).sort())}`,
  );
  assert.equal(captured.reasoning_effort, 'low', 'chat-completions 既有 reasoning_effort=low 应保留');
});

// ============ 用例 7/8（R2）：降档后额度耗尽，文案数字 = 实际生效档位 ============
await test('R2 端口级：Responses 首档 32768 被 400（指名 max_output_tokens）拒绝，降档 1024 后 length 零正文：恰 2 次请求，error 文案报 1,024', async () => {
  resetPortFixtures();
  seedSession();
  fetchMode = 'ladder';
  scripted = [() => responsesStream(EXHAUSTED_RESPONSE_EVENTS(true))];
  try {
    const { terminal, requests } = await startChat();
    assert.equal(requests.length, 2, `应恰好 2 次请求（32768 被拒 + 1024 空返），实际 ${requests.length}`);
    assert.equal(requests[0].max_output_tokens, 32_768, `首档输出上限应为 32768，实际 ${requests[0].max_output_tokens}`);
    assert.equal(requests[1].max_output_tokens, 1_024, `降档后输出上限应为 1024，实际 ${requests[1].max_output_tokens}`);
    assert.equal(terminal.type, 'error');
    assert.equal(terminal.message, NEW_EMPTY_REPLY(1_024), `文案额度数字应为降档后的 1,024，实际：${terminal.message}`);
    assert.equal(
      Number(terminal.message.match(/（([\d,]+) token）/)?.[1]?.replace(/,/g, '')),
      requests[1].max_output_tokens,
      '文案中的额度数字必须与实际发出的（降档后）输出上限一致',
    );
  } finally {
    fetchMode = 'script';
  }
});

await test('R2 请求层：onDone meta.outputCap 带出——未降档 32768，responses/chat-completions 降档后 1024', async () => {
  const runOnce = async (settings, budget, respond) => {
    scripted = [respond];
    let done = null;
    await llmMod.streamChat(settings, [{ role: 'user', content: '你好' }], {
      onDelta() {}, onDone(full, meta) { done = { full, meta }; }, onError(m) { done = { error: m }; },
    }, undefined, undefined, { budget });
    assert.ok(done && !done.error, `流应正常完成（${done?.error ?? ''}）`);
    return done;
  };

  // responses 未降档：outputCap = 预算档 32768
  resetPortFixtures();
  const zhipuResponses = { llmBaseUrl: ZHIPU_RESPONSES_BASE, llmApiKey: 'fake-qa-key', llmModel: MODEL, llmProtocol: 'responses' };
  const budget = budgetMod.resolveChatBudget(zhipuResponses);
  const doneOk = await runOnce(zhipuResponses, budget, () => responsesStream(ANSWER_EVENTS('好')));
  assert.equal(modelRequests.length, 1, '未降档应只发 1 次请求');
  assert.equal(doneOk.meta.outputCap, 32_768, `未降档 outputCap 应为 32768，实际 ${doneOk.meta.outputCap}`);

  // responses 降档：outputCap = 降档值 1024
  resetPortFixtures();
  fetchMode = 'ladder';
  const doneDown = await runOnce(zhipuResponses, budget, () => responsesStream(ANSWER_EVENTS('好')));
  assert.equal(modelRequests.length, 2, `降档应恰好 2 次请求，实际 ${modelRequests.length}`);
  assert.equal(modelRequests[1].max_output_tokens, 1_024);
  assert.equal(doneDown.meta.outputCap, 1_024, `降档后 outputCap 应为 1024，实际 ${doneDown.meta.outputCap}`);

  // chat-completions 同构：首档 max_tokens 被 400 拒绝 → 降档 1024 → outputCap 1024
  resetPortFixtures('chat-completions');
  saved.set('ps.modelProfiles.local', [{
    id: 'qa-050-model', name: '独立 QA 模型', provider: '自定义', protocol: 'chat-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKey: 'fake-qa-key', model: MODEL,
  }]);
  const ccSettings = { llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', llmApiKey: 'fake-qa-key', llmModel: MODEL, llmProtocol: 'chat-completions' };
  const ccBudget = budgetMod.resolveChatBudget(ccSettings);
  const doneCc = await runOnce(ccSettings, ccBudget, () =>
    chatStream([{ delta: { content: '好' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]));
  assert.equal(modelRequests.length, 2, `chat-completions 降档应恰好 2 次请求，实际 ${modelRequests.length}`);
  assert.equal(modelRequests[0].max_tokens, ccBudget.outputTokens, `chat-completions 首档 max_tokens 应为 ${ccBudget.outputTokens}`);
  assert.equal(modelRequests[1].max_tokens, 1_024);
  assert.equal(doneCc.meta.outputCap, 1_024, `chat-completions 降档后 outputCap 应为 1024，实际 ${doneCc.meta.outputCap}`);
});

console.log(fails ? `RESULT FAIL (${fails}/12)` : 'RESULT PASS（12/12）');
if (fails) process.exitCode = 1;
