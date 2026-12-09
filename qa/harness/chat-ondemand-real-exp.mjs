// 实验 Agent C：真实模型对照实验（E0 可行性 / E1 用量对账 / E2 搜索回放对照 / E3 网页正文判别）
// 用法：node qa/harness/chat-ondemand-real-exp.mjs <e0|e1|search|pins|e3|report> [args]
// 硬约束：真实模型请求总数 ≤ 40（脚本跨阶段累计计数，超限拒绝发送）；
// 密钥只从 qa/harness/.env（或 PS_LLM_KEY）读，任何日志/输出不落密钥明文。
// 说明：qa/harness/lib.mjs 顶层 import playwright-core（本机未安装）无法直接 import，
// 此处按 lib.mjs 的 readLlmApiKey/readLlmModel 逻辑逐字复制读取（同一 .env、同一环境变量）。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const SCRATCH = path.join(root, '.scratch', 'i2-verify', 'c');
const RAW = path.join(SCRATCH, 'raw');
const STATE_FILE = path.join(SCRATCH, 'state.json');
const PINS_FILE = path.join(SCRATCH, 'pins.json');
const E3_FILE = path.join(SCRATCH, 'e3.json');
const RESULTS_FILE = path.join(root, 'qa', 'shots', 'chat-ondemand-real-exp-results.json');
const HARD_CAP = 40;
fs.mkdirSync(RAW, { recursive: true });
fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });

// ---- 测试密钥（与 qa/harness/lib.mjs 完全一致的读取逻辑） ----
function readEnv(name) {
  if (process.env[name]) return process.env[name].trim();
  const envFile = path.join(import.meta.dirname, '.env');
  if (fs.existsSync(envFile)) {
    const m = fs.readFileSync(envFile, 'utf8').match(new RegExp(`^${name}=(.+)$`, 'm'));
    if (m) return m[1].trim();
  }
  return '';
}
function readLlmApiKey() {
  const k = readEnv('PS_LLM_KEY');
  if (!k) throw new Error('未提供 LLM 测试 key（PS_LLM_KEY 环境变量或 qa/harness/.env）');
  return k;
}
function readLlmModel() {
  return readEnv('PS_LLM_MODEL') || 'glm-5.3-flash';
}
function readLlmBaseUrl() {
  return readEnv('PS_LLM_BASE_URL') || 'https://open.bigmodel.cn/api/paas/v4';
}

// ---- 打包真实 TS 模块（与 qa/harness/chat-context-050-qa.mjs 同做法） ----
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');
const bundle = await build({
  stdin: {
    contents: `
export { buildLlmMessages } from './src/background/chat';
export { estimateInputTokens, resolveChatBudget } from './src/lib/chat-budget';
export { streamChat } from './src/lib/llm';
export { createSubtitleSource } from './src/lib/chat-sources';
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
const { buildLlmMessages, estimateInputTokens, resolveChatBudget, streamChat, createSubtitleSource } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

// buildLlmMessages / streamChat 为纯函数路径，但按参考脚本做法兜底一个内存 chrome 壳
globalThis.chrome ??= {
  storage: {
    local: {
      async get() { return {}; },
      async set() {},
      async remove() {},
    },
  },
  runtime: { onConnect: { addListener() {} }, getPlatformInfo() {} },
  permissions: { async contains() { return true; } },
};

// ---- 状态与请求计数 ----
function loadState() {
  if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  return { totalRequests: 0, log: [], stages: {} };
}
function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}
const state = loadState();

function assertBudget() {
  if (state.totalRequests >= HARD_CAP) {
    throw new Error(`已达真实模型请求硬上限 ${HARD_CAP}，拒绝继续发送`);
  }
}

/** 计数 + 落盘原文的 fetch 包装。密钥只在 Authorization 头，头不落盘。 */
let currentTag = null;
const TAG_FILES = new Map();
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  assertBudget();
  state.totalRequests += 1;
  const n = state.totalRequests;
  const tag = currentTag ?? `req${n}`;
  const base = `${String(n).padStart(2, '0')}-${tag}`;
  fs.writeFileSync(path.join(RAW, `${base}-request.json`), JSON.stringify({ url: String(url), body: JSON.parse(opts.body) }, null, 2));
  TAG_FILES.set(tag, `${base}-request.json`);
  const entry = { n, tag, endpoint: String(url), ts: new Date().toISOString() };
  state.log.push(entry);
  saveState(state);
  const res = await realFetch(url, { method: opts.method, headers: opts.headers, body: opts.body, signal: opts.signal });
  entry.status = res.status;
  try {
    // 同步读完克隆再返回：保证原文落盘先于 process.exit
    const cloned = res.clone();
    const text = await cloned.text();
    fs.writeFileSync(path.join(RAW, `${base}-response.txt`), text);
  } catch { /* 保留响应本体 */ }
  saveState(state);
  return res;
};

// ---- 服务商与协议设置（产品真实预设口径）----
const API_KEY = readLlmApiKey();
const MODEL = readLlmModel();
const CC_BASE = readLlmBaseUrl(); // .env 配的是 chat-completions 预设端点
// 产品 model-presets 中智谱 responses 协议预设 baseUrl 为 https://open.bigmodel.cn/api/v1，
// 联网搜索只在 responses 协议声明（src/lib/llm.ts protocolPayload）。同源同 key，换协议端点。
const RESP_BASE = new URL(CC_BASE).hostname === 'open.bigmodel.cn'
  ? 'https://open.bigmodel.cn/api/v1'
  : CC_BASE;
const SETTINGS = { llmBaseUrl: RESP_BASE, llmApiKey: API_KEY, llmModel: MODEL, llmProtocol: 'responses' };
const BUDGET = resolveChatBudget(SETTINGS);

const FATAL = /\b401\b|\b403\b|\b429\b|余额|资源包|quota|unauthorized|forbidden|api key|apikey/i;

/** 发送一次真实请求：产品 streamChat 真实路径（endpoint/鉴权/body/搜索声明全由产品代码拼装） */
async function sendReal(messages, { webSearch = false, tools, tag, timeoutMs = 240000 } = {}) {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const t0 = Date.now();
    let done = null;
    let err = null;
    currentTag = tag;
    try {
      await streamChat(SETTINGS, messages, {
        onDelta() {}, onToolCalls() {},
        onSearchStatus() {},
        onDone: (full, meta) => { done = { full, meta }; },
        onError: (m) => { err = m; },
      }, AbortSignal.timeout(timeoutMs), tools, { webSearch, budget: BUDGET });
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    const ms = Date.now() - t0;
    const empty = !!done && done.meta.finishReason === 'length' && !done.full.trim();
    const retryable = (err && !FATAL.test(err)) || (empty && attempt < 2);
    if ((err || empty) && retryable && attempt < 2 && state.totalRequests < HARD_CAP - 1) {
      state.log.push({ tag: `${tag}:retry`, reason: err ? 'error' : 'empty', ts: new Date().toISOString() });
      saveState(state);
      continue;
    }
    if (err && FATAL.test(err)) {
      const masked = err.replace(/sk-[A-Za-z0-9._-]+/g, 'sk-***').slice(0, 300);
      state.stages.fatal = { tag, error: masked, totalRequests: state.totalRequests };
      saveState(state);
      throw new Error(`致命错误（按约束立即停止，不重试）：HTTP/鉴权/额度类 — ${masked}`);
    }
    if (err) throw new Error(`请求失败（tag=${tag}）：${err}`);
    if (empty) throw new Error(`请求空返且被截断（tag=${tag}）`);
    return { ...done, ms };
  }
}

// ============================ E0 可行性探测 ============================
if (process.argv[2] === 'e0') {
  assertBudget();
  const messages = [{ role: 'user', content: '请联网搜索：最近一天全球人工智能行业的一条新闻是什么？给出标题和来源链接即可。' }];
  try {
    const r = await sendReal(messages, { webSearch: true, tag: 'e0-probe' });
    const out = r.meta.responsesOutput ?? [];
    const sawSearch = out.some((o) => o.type === 'web_search_call');
    state.stages.e0 = {
      ok: true, endpoint: `${RESP_BASE}/responses`, model: MODEL,
      budget: BUDGET, sawWebSearchCall: sawSearch,
      itemTypes: out.map((o) => o.type),
      searched: r.meta.search?.searched ?? false,
      sourceCount: r.meta.search?.sources?.length ?? 0,
      usage: r.meta.usage ?? null, ms: r.ms, totalRequests: state.totalRequests,
    };
    console.log(JSON.stringify(state.stages.e0, null, 2));
  } catch (e) {
    state.stages.e0 = { ok: false, error: String(e.message).slice(0, 400), totalRequests: state.totalRequests };
    saveState(state);
    console.log(JSON.stringify(state.stages.e0, null, 2));
    if (FATAL.test(String(e.message))) process.exit(2);
  }
  process.exit(0);
}

// ============================ E1 用量对账 ============================
if (process.argv[2] === 'e1') {
  assertBudget();
  const mkLine = (i, extra) => ({
    from: i * 18, to: i * 18 + 15,
    content: `第${i + 1}段：${extra}${'嘉宾继续讨论社区改造的推进细节、居民意见与工程安排，穿插具体数据和时间节点。'}`,
  });
  const lines = [
    mkLine(0, '开场介绍：本次访谈主题是老旧小区太阳能改造计划。'),
    mkLine(1, '嘉宾给出整体预算估算：一期工程总投资约 3200 万元。'),
    ...Array.from({ length: 26 }, (_, i) => mkLine(i + 2, `第${i + 2}部分内容。`)),
    mkLine(29, '结尾提到：二期工程预计 2027 年春季启动，资金来源是市级专项补贴。'),
  ];
  const subtitle = createSubtitleSource({
    url: 'https://www.bilibili.com/video/BV1E1EXP001', bvid: 'BV1E1EXP001', cid: 90001, page: 1,
    title: '模拟访谈：城市社区太阳能改造计划', lang: '中文', durationSec: 540, lines,
  });
  const article = [
    '# 社区太阳能改造计划（背景资料）',
    '根据市发改委 2026 年 11 月发布的试点方案，首批试点覆盖 12 个社区，共 4800 户居民。',
    '一期工程（2026-2027）投资约 3200 万元，其中市级专项补贴占 40%，区级配套占 35%，剩余由运营方自筹。',
    '户均年发电收益预估 620 元，回本周期约 7.5 年。物业方面需在并网前完成屋顶承重复核。',
    '居民意见征集显示：72% 的受访住户支持安装，主要顾虑是防水层破坏与后期维护责任划分。',
    '二期工程计划 2027 年春季启动，范围扩至 30 个社区，并引入储能设备试点。',
  ].join('\n');

  const sess = { id: 'e1', messages: [], pinnedSources: [], subtitleSource: subtitle, videoFeedback: [] };
  let ts = 1000;
  const add = (m) => { ts += 100; sess.messages.push({ ...m, ts }); };

  const turns = [
    { q: '这个访谈里嘉宾对一期工程的整体预算估算是多少？请结合字幕回答。' },
    { q: '再看看这篇背景资料页面：户均年发电收益和回本周期分别是多少？和访谈里的预算数字一起说明。',
      stamp: { title: '社区太阳能改造计划（背景资料）', url: 'https://example-news.invalid/solar-plan', text: article, mode: 'page', chars: article.length, truncated: false } },
    { q: '目前会话里已经有一张笔记卡片。请说明：卡片里记录的试点覆盖户数是多少？字幕结尾提到的二期工程启动时间是什么？' },
    { q: '综合前面所有问答，用三句话总结这个改造计划的关键结论，不要引入新信息。' },
  ];
  const records = [];
  for (let i = 0; i < turns.length; i++) {
    assertBudget();
    add({ role: 'user', content: turns[i].q, ...(turns[i].stamp ? { stamp: turns[i].stamp } : { stamp: { title: '背景资料页', url: 'https://example-news.invalid/solar-plan', text: '', mode: 'failed' } }) });
    const msgs = buildLlmMessages(sess, SETTINGS);
    const r = await sendReal(msgs, { webSearch: false, tag: `e1-turn${i + 1}` });
    add({ role: 'assistant', content: r.full, mid: `e1-a${i + 1}` });
    const bodyStr = fs.readFileSync(path.join(RAW, TAG_FILES.get(`e1-turn${i + 1}`)), 'utf8');
    const payload = JSON.parse(bodyStr).body;
    records.push({
      turn: i + 1,
      requestChars: bodyStr.length,
      estInputTokens: estimateInputTokens(payload),
      serverUsage: r.meta.usage ?? null,
      finishReason: r.meta.finishReason,
      durationMs: r.ms,
      answerChars: r.full.length,
    });
    console.log(JSON.stringify(records.at(-1)));
  }
  for (const rec of records) {
    rec.ratio = rec.serverUsage?.inputTokens != null && rec.estInputTokens
      ? +(rec.serverUsage.inputTokens / rec.estInputTokens).toFixed(3) : null;
  }
  state.stages.e1 = { records, settings: { endpoint: `${RESP_BASE}/responses`, model: MODEL, budget: BUDGET } };
  saveState(state);
  process.exit(0);
}

// ============================ E2 搜索轮 ============================
if (process.argv[2] === 'search') {
  assertBudget();
  const question = '请联网搜索最近一周（2026年12月初）全球人工智能行业的重要新闻，挑最重要的 6-8 件事做简要综述，每件事注明来源网站的链接。';
  const messages = [{
    role: 'user', content: question,
    stamp: { title: '科技资讯页', url: 'https://example-news.invalid/tech', text: '', mode: 'failed' },
  }];
  const r = await sendReal(messages, { webSearch: true, tag: 'e2-search', timeoutMs: 300000 });
  const output = r.meta.responsesOutput ?? [];
  const trace = r.meta.search ?? { provider: RESP_BASE, model: MODEL, sources: [], citations: [], output: [], searched: false };
  const record = {
    question, answer: r.full, output, trace, usage: r.meta.usage ?? null,
    durationMs: r.ms,
    replayChars: JSON.stringify(output).length,
    sourceCount: trace.sources.length,
    queries: output.filter((o) => o.type === 'web_search_call').map((o) => o.action?.query ?? o.query ?? '').filter(Boolean),
    finishReason: r.meta.finishReason,
  };
  fs.writeFileSync(path.join(SCRATCH, 'search-round.json'), JSON.stringify(record, null, 2));
  state.stages.search = {
    ok: record.output.length > 0, sourceCount: record.sourceCount,
    queryCount: record.queries.length, replayChars: record.replayChars,
    usage: record.usage, ms: record.ms, itemTypes: output.map((o) => o.type),
  };
  saveState(state);
  console.log(JSON.stringify({ ...state.stages.search, queries: record.queries }, null, 2));
  process.exit(0);
}

// ============================ V2 清单构造 + 针问题对照 ============================
function buildListBlock(trace, output) {
  const queries = output.filter((o) => o.type === 'web_search_call')
    .map((o) => o.action?.query ?? o.query ?? '').filter(Boolean);
  const seen = new Set();
  const lines = [];
  for (const s of trace.sources ?? []) {
    if (seen.has(s.url)) continue;
    seen.add(s.url);
    lines.push(`${lines.length + 1}. ${s.title || '（无标题）'}｜${s.url}\n   摘要片段：${s.snippet || '（无）'}`);
  }
  return [
    '【此前联网搜索结果清单】（本会话第 1 轮联网搜索的全部来源，供追问核对）',
    `搜索词：${queries.join('；') || '（未记录）'}`,
    `来源（共 ${lines.length} 条）：`,
    ...lines,
  ].join('\n');
}

function buildPinMessages(variant, record, question) {
  const u1 = {
    role: 'user', content: record.question,
    stamp: { title: '科技资讯页', url: 'https://example-news.invalid/tech', text: '', mode: 'failed' },
  };
  const wrapped = `（不要重新搜索，不要调用任何联网工具，只依据本对话中已有的搜索记录回答）${question}如果记录中没有相关信息，请直接回答「记录中没有」。`;
  const u2 = { role: 'user', content: wrapped, stamp: { title: '科技资讯页', url: 'https://example-news.invalid/tech', text: '', mode: 'failed' } };
  if (variant === 'V1') {
    // 现状回放：assistant 带 search.output，由真实 buildLlmMessages 回放 responsesOutput
    const sess = { id: 'e2', messages: [
      u1, { role: 'assistant', content: record.answer, search: record.trace },
      u2,
    ], pinnedSources: [] };
    return buildLlmMessages(sess, SETTINGS);
  }
  // V2 清单常驻：assistant 只带「搜索词+标题+链接+完整摘要片段」清单，不带思考、不带上一轮回答
  const sess = { id: 'e2', messages: [
    u1, { role: 'assistant', content: buildListBlock(record.trace, record.output) },
    u2,
  ], pinnedSources: [] };
  return buildLlmMessages(sess, SETTINGS);
}

function extractUrls(text) {
  return [...text.matchAll(/https?:\/\/[^\s"'》」】）)\]，。；、,;\\]+/g)].map((m) => m[0].replace(/[)\].,;]+$/, ''));
}
function extractBookTitles(text) {
  return [...text.matchAll(/《([^》]{2,80})》/g)].map((m) => m[1].trim());
}

if (process.argv[2] === 'pins') {
  const qStart = Number(process.argv[3] ?? 1);
  const qEnd = Number(process.argv[4] ?? qStart);
  const pins = JSON.parse(fs.readFileSync(PINS_FILE, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(SCRATCH, 'search-round.json'), 'utf8'));
  const recordRawText = JSON.stringify({ output: record.output, trace: record.trace });
  const knownTitles = new Set((record.trace.sources ?? []).map((s) => s.title).filter(Boolean));
  const results = state.stages.pins?.results ?? [];
  const listChars = buildListBlock(record.trace, record.output).length;
  for (const pin of pins.filter((p) => p.id >= qStart && p.id <= qEnd)) {
    // ABBA 顺序：rep1 V1→V2，rep2 V2→V1，平衡时间漂移
    const order = [['V1', 1], ['V2', 1], ['V2', 2], ['V1', 2]];
    for (const [variant, rep] of order) {
      assertBudget();
      const tag = `e2-p${pin.id}-${variant}-r${rep}`;
      const messages = buildPinMessages(variant, record, pin.question);
      const r = await sendReal(messages, { webSearch: false, tag });
      const answer = r.full.trim();
      const expect = pin.expect;
      const hit = expect.kind === 'regex'
        ? new RegExp(expect.pattern, 'i').test(answer)
        : answer.toLowerCase().includes(String(expect.value).toLowerCase());
      const urls = extractUrls(answer);
      const fabricatedUrls = urls.filter((u) => !recordRawText.includes(u));
      const titles = extractBookTitles(answer);
      const fabricatedTitles = titles.filter((t) => !recordRawText.includes(t) && ![...knownTitles].some((k) => k.includes(t) || t.includes(k)));
      const didSearch = (r.meta.responsesOutput ?? []).some((o) => o.type === 'web_search_call');
      const bodyStr = fs.readFileSync(path.join(RAW, TAG_FILES.get(tag)), 'utf8');
      const payload = JSON.parse(bodyStr).body;
      const row = {
        pinId: pin.id, variant, rep,
        hit, fabricated: fabricatedUrls.length > 0 || fabricatedTitles.length > 0,
        fabricatedUrls, fabricatedTitles,
        estInputTokens: estimateInputTokens(payload),
        requestChars: bodyStr.length,
        usage: r.meta.usage ?? null, durationMs: r.ms,
        didSearch, answerChars: answer.length, finishReason: r.meta.finishReason,
      };
      fs.writeFileSync(path.join(RAW, `${tag}-answer.txt`), answer);
      results.push(row);
      state.stages.pins = { results, listChars, replayChars: JSON.stringify(record.output).length };
      saveState(state);
      console.log(JSON.stringify(row));
    }
  }
  state.stages.pins = { results, listChars, replayChars: JSON.stringify(record.output).length };
  saveState(state);
  process.exit(0);
}

// ============================ 离线重判（不发请求） ============================
if (process.argv[2] === 'regrade') {
  const pins = JSON.parse(fs.readFileSync(PINS_FILE, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(SCRATCH, 'search-round.json'), 'utf8'));
  const recordRawText = JSON.stringify({ output: record.output, trace: record.trace });
  const knownTitles = new Set((record.trace.sources ?? []).map((s) => s.title).filter(Boolean));
  const rows = state.stages.pins?.results ?? [];
  let changed = 0;
  for (const row of rows) {
    const answer = fs.readFileSync(path.join(RAW, `e2-p${row.pinId}-${row.variant}-r${row.rep}-answer.txt`), 'utf8').trim();
    const pin = pins.find((p) => p.id === row.pinId);
    row.hit = pin.expect.kind === 'regex'
      ? new RegExp(pin.expect.pattern, 'i').test(answer)
      : answer.toLowerCase().includes(String(pin.expect.value).toLowerCase());
    const fabricatedUrls = extractUrls(answer).filter((u) => !recordRawText.includes(u));
    const fabricatedTitles = extractBookTitles(answer).filter((t) => !recordRawText.includes(t) && ![...knownTitles].some((k) => k.includes(t) || t.includes(k)));
    row.fabricatedUrls = fabricatedUrls;
    row.fabricatedTitles = fabricatedTitles;
    const before = row.fabricated;
    row.fabricated = fabricatedUrls.length > 0 || fabricatedTitles.length > 0;
    if (before !== row.fabricated) changed += 1;
  }
  state.stages.pins.results = rows;
  state.stages.pins.regradedAt = new Date().toISOString();
  saveState(state);
  console.log(`regraded ${rows.length} rows, fabrication flags changed: ${changed}`);
  process.exit(0);
}

// ============================ E3 网页正文判别 ============================
if (process.argv[2] === 'e3') {
  const cfg = JSON.parse(fs.readFileSync(E3_FILE, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(SCRATCH, 'search-round.json'), 'utf8'));
  const rows = [];
  // A：现状回放（V1）+ 只在网页正文里的细节
  {
    assertBudget();
    const sess = { id: 'e3', messages: [
      { role: 'user', content: record.question, stamp: { title: '科技资讯页', url: 'https://example-news.invalid/tech', text: '', mode: 'failed' } },
      { role: 'assistant', content: record.answer, search: record.trace },
      { role: 'user', content: `（不要重新搜索，不要调用任何联网工具，只依据本对话中已有的搜索记录回答）关于搜索结果中这篇来源：《${cfg.title}》（${cfg.url}）：${cfg.question}如果记录中没有，请直接说「记录中没有」。`, stamp: { title: '科技资讯页', url: 'https://example-news.invalid/tech', text: '', mode: 'failed' } },
    ], pinnedSources: [] };
    const r = await sendReal(buildLlmMessages(sess, SETTINGS), { webSearch: false, tag: 'e3-A-replay' });
    const answerA = r.full.trim();
    rows.push({
      variant: 'A-replay', correct: answerA.includes(cfg.expected),
      usage: r.meta.usage ?? null, durationMs: r.ms, estInputTokens: 0,
      urlFabricated: extractUrls(answerA).some((u) => !JSON.stringify(record).includes(u)),
    });
    fs.writeFileSync(path.join(RAW, 'e3-A-answer.txt'), answerA);
  }
  // B：不带任何搜索上下文
  {
    assertBudget();
    const messages = [{ role: 'user', content: `${cfg.questionNoContext}如果不确定，请直说不确定。` }];
    const r = await sendReal(messages, { webSearch: false, tag: 'e3-B-nocontext' });
    const answerB = r.full.trim();
    rows.push({
      variant: 'B-no-context', correct: answerB.includes(cfg.expected),
      usage: r.meta.usage ?? null, durationMs: r.ms, estInputTokens: 0,
      urlFabricated: extractUrls(answerB).some((u) => !JSON.stringify(record).includes(u)),
    });
    fs.writeFileSync(path.join(RAW, 'e3-B-answer.txt'), answerB);
  }
  state.stages.e3 = { rows, expected: cfg.expected, question: cfg.question };
  saveState(state);
  console.log(JSON.stringify(state.stages.e3, null, 2));
  process.exit(0);
}

// ============================ 汇总 ============================
if (process.argv[2] === 'report') {
  const s = state;
  const pins = s.stages.pins?.results ?? [];
  const byVariant = {};
  for (const v of ['V1', 'V2']) {
    const rs = pins.filter((r) => r.variant === v);
    const inTok = rs.map((r) => r.usage?.inputTokens).filter((x) => x != null);
    const est = rs.map((r) => r.estInputTokens).filter((x) => x != null);
    byVariant[v] = {
      runs: rs.length,
      hits: rs.filter((r) => r.hit).length,
      hitRate: rs.length ? +(rs.filter((r) => r.hit).length / rs.length).toFixed(3) : null,
      fabrications: rs.filter((r) => r.fabricated).length,
      fabricationRate: rs.length ? +(rs.filter((r) => r.fabricated).length / rs.length).toFixed(3) : null,
      avgDurationMs: rs.length ? Math.round(rs.reduce((a, r) => a + r.durationMs, 0) / rs.length) : null,
      avgInputTokens: inTok.length ? Math.round(inTok.reduce((a, b) => a + b, 0) / inTok.length) : null,
      avgEstTokens: est.length ? Math.round(est.reduce((a, b) => a + b, 0) / est.length) : null,
      reSearchRuns: rs.filter((r) => r.didSearch).length,
      perPin: Object.fromEntries([...new Set(rs.map((r) => r.pinId))].sort((a, b) => a - b).map((id) => {
        const q = rs.filter((r) => r.pinId === id);
        return [id, { hits: q.filter((r) => r.hit).length, runs: q.length, fabrications: q.filter((r) => r.fabricated).length }];
      })),
    };
  }
  const out = {
    generatedAt: new Date().toISOString(),
    actualRequestTotal: s.totalRequests,
    hardCap: HARD_CAP,
    endpoint: { responses: `${RESP_BASE}/responses`, model: MODEL },
    e0: s.stages.e0 ?? null,
    e1: s.stages.e1 ?? null,
    e2: s.stages.search
      ? {
          searchRound: s.stages.search,
          listChars: s.stages.pins?.listChars ?? null,
          replayChars: s.stages.pins?.replayChars ?? null,
          verdict: byVariant,
        }
      : null,
    e3: s.stages.e3 ?? null,
    fatal: s.stages.fatal ?? null,
    requestLog: s.log,
  };
  fs.writeFileSync(RESULTS_FILE, JSON.stringify(out, null, 2));
  console.log(`written: ${RESULTS_FILE}`);
  console.log(`totalRequests=${s.totalRequests}`);
  process.exit(0);
}

console.log('用法：node chat-ondemand-real-exp.mjs <e0|e1|search|pins [qStart] [qEnd]|e3|report>');
process.exit(1);
