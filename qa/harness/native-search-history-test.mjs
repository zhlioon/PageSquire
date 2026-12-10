// 搜索历史（清单常驻、不跨轮回放）预算与结构验收，所有数据为合成内容。
// 0.5.x「搜索记录按需加载」改版后重写。旧套件断言定性：
//   ① 超预算时优先最近一轮、旧轮来源摘要 —— 预算对象从 responsesOutput 改为清单块（N3），按新口径重写；
//     0.5.x 二轮修订：单轮放不下改为「按来源顺序截断清单本身」（表头/搜索词保留，
//     截断块以说明行收尾、说明行已含读取指引），连表头＋搜索词＋指引都放不下才降级薄摘要（见 checkBudgetKept 与 R2 用例）；
//   ② ③ 更换模型/服务时只传可读来源 —— 回放资格判定（同模型同服务）已删除，清单对所有模型/服务一致，
//      保留有效核心（两轮的 URL 仍出现在请求、全程无 responsesOutput）并入重写断言；
//   ④ 截断及失败回答不重放未完成工具调用 —— 有效核心保留并加强：任何轮次都不再携带 responsesOutput，
//      截断（incomplete）轮清单照常给（N2），error 消息整体不进请求（原有行为不变）。
//   旧断言中「同轮 responsesOutput 与 function_call_output 严格配对」改由 N5 基线对照
//   （search-list-unit-test.mjs 同轮续答请求逐项等于改动前基线）覆盖，此处不再重复。
// 用法：node qa/harness/native-search-history-test.mjs [--self-check]
//   默认          正向断言 + 反向验证一并执行
//   --self-check  仅执行反向验证（对构建结果人为制造违规，对应正向断言判定必须失败）
// esbuild 内存打包真实模块，不联网不开浏览器。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const onlySelfCheck = process.argv.includes('--self-check');
const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');
const bundle = await build({
  stdin: { contents: `export { buildLlmMessages } from './src/background/chat';`, resolveDir: root, loader: 'ts' },
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
});
const { buildLlmMessages } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const url = (n) => `https://example.org/source/${n}`;
// 每轮搜索痕迹：sources 40 条（snippet 长度可控），output 带 web_search_call（逐项搜索词）+ function_call + reasoning + message。
// function_call / reasoning / message 条目属于历史数据，重写后不得以任何形式回放进请求（N1）。
const trace = (n, { snippet = '搜索摘要', queries = [`问题${n}的搜索词`] } = {}) => ({
  provider: 'https://example.invalid/v1', model: 'test-model', searched: true,
  sources: Array.from({ length: 40 }, (_, i) => ({ url: url(`${n}-${i}`), title: `来源${n}-${i}`, snippet })),
  citations: [],
  output: [
    ...queries.map((q, i) => ({ type: 'web_search_call', id: `s${n}-${i}`, status: 'completed', action: { type: 'search', query: q, ...(i === 0 ? { sources: [{ url: url(`${n}-0`) }] } : {}) } })),
    { type: 'function_call', call_id: `c${n}`, name: 'refresh_page', arguments: '{}' },
    { type: 'function_call_output', call_id: `c${n}`, output: 'REPLAY_FORBIDDEN_RECEIPT' },
    { type: 'reasoning', id: `r${n}`, content: [{ type: 'reasoning_text', text: `REASONING_FORBIDDEN_${n}` }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `回答${n}` }] },
  ],
});
const searchTurn = (n, opts) => [
  { role: 'user', content: `问题${n}`, ts: n * 10 },
  { role: 'assistant', content: `回答${n}`, ts: n * 10 + 1, search: trace(n, opts) },
];
const sessionOf = (...turns) => ({ id: 't', pinnedSources: [], messages: turns.flat() });

const LIST_HEADER = (n) => `【第 ${n} 轮联网搜索结果清单】`;
const DEGRADED = '【先前搜索摘要，仅供参考】';
const blocksIn = (content) => (content.match(/【第 \d+ 轮联网搜索结果清单】/g) ?? []);
const listBlockChars = (content) => {
  const i = content.indexOf('\n\n【');
  return i < 0 ? 0 : content.slice(i).length;
};

// ---- 与正向断言同一套判定（供 --self-check 复用：注入违规后判定必须失败） ----
const checkNoReplay = (all) => {
  assert(!all.some((m) => m.responsesOutput || m.responsesReasoning || m.anthropicThinking), '不得携带任何回放字段');
  assert(!JSON.stringify(all).includes('REPLAY_FORBIDDEN'), '历史轮 function_call/function_call_output 不得进入请求');
  assert(!JSON.stringify(all).includes('REASONING_FORBIDDEN'), '历史轮思考过程不得进入请求');
};
const checkListContents = (all) => {
  const [a1, a2] = all.filter((m) => m.role === 'assistant');
  assert(a1.content.startsWith('回答1\n\n【第 1 轮联网搜索结果清单】'), '第 1 轮回答应原样保留且清单紧跟回答');
  assert(a2.content.startsWith('回答2\n\n【第 2 轮联网搜索结果清单】'), '第 2 轮轮次号应为 2');
  assert(a2.content.includes('搜索词：重复词 / 第二词'), '搜索词应去重且按出现顺序');
  assert(a2.content.includes('TAIL_MARKER_SNIPPET_END'), '超过 120 字的片段必须完整保留到末尾');
  assert(a2.content.includes('需要更完整的记录时，用 read_chat_reference 的 turn=2 读取。'), '清单应带 read_chat_reference 指引');
  assert(a2.content.includes(`1. 来源2-0｜${url('2-0')}`) && a2.content.includes(`40. 来源2-39｜${url('2-39')}`), '全部 40 条来源都应列出');
};
const checkBudgetKept = (all) => {
  const answers = all.filter((m) => m.role === 'assistant');
  const used = answers.filter((m) => blocksIn(m.content).length).reduce((sum, m) => sum + listBlockChars(m.content), 0);
  assert(used <= 36000, `清单合计 ${used} 超预算 36000`);
  assert(blocksIn(answers[1].content).length === 1 && blocksIn(answers[2].content).length === 1, '最近两轮应保留完整清单');
  // 最旧轮放不下完整清单：按来源顺序截断（表头/说明行保留，说明行已含读取指引），不降级薄摘要
  assert(blocksIn(answers[0].content).length === 1, '最旧轮应保留截断后的清单块');
  assert(answers[0].content.includes('来源较多，清单只列出前'), '最旧轮截断块应带保留条数说明');
  assert(answers[0].content.includes(`完整记录用 read_chat_reference 的 turn=1 读取。`), '截断块说明行应含读取指引');
  assert(!answers[0].content.includes('需要更完整的记录时'), '截断块不应重复通用指引');
  assert(answers[0].content.includes(`1. 来源1-0｜${url('1-0')}`), '截断块应按来源顺序保留前若干条');
  assert(!answers[0].content.includes(DEGRADED), '放得下截断块时不应降级薄摘要');
};
const checkIncompleteError = (all) => {
  const partial = all.find((m) => m.role === 'assistant' && m.content.startsWith('partial'));
  assert(partial && partial.content.includes(LIST_HEADER(1)), '截断轮应保留且回答原样 + 清单照常给');
  assert(!JSON.stringify(all).includes('failed'), 'error 消息（含其清单）整体不进请求');
  checkNoReplay(all);
};

// ---- 正向场景构造 ----
const longSnippet = '长'.repeat(150) + 'TAIL_MARKER_SNIPPET_END';
const sessionContents = () => sessionOf(searchTurn(1), searchTurn(2, { snippet: longSnippet, queries: ['重复词', '重复词', '第二词'] }), [{ role: 'user', content: '追问', ts: 99 }]);
const sessionBudget = () => sessionOf(
  searchTurn(1, { snippet: '块'.repeat(330) }), searchTurn(2, { snippet: '块'.repeat(330) }),
  searchTurn(3, { snippet: '块'.repeat(330) }), [{ role: 'user', content: '追问', ts: 99 }]);
const sessionIncompleteError = () => ({ id: 't', pinnedSources: [], messages: [
  { role: 'assistant', content: 'partial', ts: 1, incomplete: 'stopped', search: trace(3, { snippet: '短' }) },
  { role: 'assistant', content: 'failed', ts: 2, error: 'bad', search: trace(4, { snippet: '短' }) },
] });

let fails = 0;
async function test(name, fn) {
  try { await fn(); console.log('PASS ' + name); }
  catch (e) { fails++; console.error('FAIL ' + name + ': ' + e.message); }
}

// 期望判定失败（反向验证：注入违规后对应断言必须能抓住）
function expectFail(name, fn) {
  try { fn(); fails++; console.error(`FAIL ${name}: 注入违规后判定仍通过（断言无效）`); }
  catch (e) { if (/^AssertionError/.test(e.constructor.name) || e instanceof assert.AssertionError) console.log(`PASS ${name}`); else { fails++; console.error(`FAIL ${name}: 判定以非断言方式失败：${e.message}`); } }
}

async function runPositive() {
  // ①（N3 重写）超预算时优先最近一轮，旧轮降级为薄摘要；保留轮清单合计不超 36000 字符
  await test('N3 超预算：最近轮保完整清单、旧轮截断保留（不整块降级）、合计不超预算', () => {
    const all = buildLlmMessages(sessionBudget());
    checkNoReplay(all);
    checkBudgetKept(all);
    const used = all.filter((m) => m.role === 'assistant' && blocksIn(m.content).length).reduce((s, m) => s + listBlockChars(m.content), 0);
    assert(used > 30000, `清单合计 ${used} 过小，预算逻辑可疑`);
  });

  // ①（N3 重写）刚好不超预算时全部保留
  await test('N3 恰好在预算内：三个清单全部保留', () => {
    const sess = sessionOf(
      searchTurn(1, { snippet: '恰'.repeat(245) }), searchTurn(2, { snippet: '恰'.repeat(245) }),
      searchTurn(3, { snippet: '恰'.repeat(245) }), [{ role: 'user', content: '追问', ts: 99 }]);
    const all = buildLlmMessages(sess);
    const answers = all.filter((m) => m.role === 'assistant');
    const used = answers.reduce((sum, m) => sum + listBlockChars(m.content), 0);
    assert.equal(blocksIn(answers[0].content).length, 1, '第 1 轮清单应保留');
    assert.equal(blocksIn(answers[1].content).length, 1, '第 2 轮清单应保留');
    assert.equal(blocksIn(answers[2].content).length, 1, '第 3 轮清单应保留');
    assert(!JSON.stringify(all).includes(DEGRADED), '预算内不应出现降级薄摘要');
    assert(used <= 36000, `清单合计 ${used} 超预算`);
  });

  // ②（N2 重写，原①②③有效核心）清单内容：回答原样、搜索词按序去重、全部来源含完整片段、轮次号正确；
  //   更换模型/服务不再影响历史构建（构建与协议无关，N2 三协议一致）
  await test('N2 清单内容完整：回答原样 + 搜索词 + 全部来源完整片段 + 轮次号', () => {
    const all = buildLlmMessages(sessionContents());
    checkListContents(all);
    // ①②③ 有效核心：URL 仍在请求中
    assert(JSON.stringify(all).includes(url('1-0')) && JSON.stringify(all).includes(url('2-0')), '两轮来源链接都应在请求中');
    checkNoReplay(all);
  });

  // ③（N2 重写）旧会话没有 output：不报错、清单无搜索词行、来源照常
  await test('N2 旧会话缺 output：不报错、清单无搜索词行', () => {
    const t = trace(1);
    delete t.output;
    const sess = sessionOf([{ role: 'user', content: '问题1', ts: 1 }, { role: 'assistant', content: '回答1', ts: 2, search: t }, { role: 'user', content: '追问', ts: 3 }]);
    const all = buildLlmMessages(sess); // 不抛错即通过一半
    const a = all.find((m) => m.role === 'assistant');
    assert(a.content.includes(LIST_HEADER(1)), '缺 output 也应生成清单（来源仍在）');
    assert(!a.content.includes('搜索词：'), '缺 output 时不应有搜索词行');
    assert(a.content.startsWith('回答1\n\n'), '回答原样保留');
  });

  // ④（N2 重写，原④有效核心）截断/出错的搜索轮：清单照常给；error 消息整体不进请求
  await test('N2 截断与出错轮：清单照常给，error 内容不进请求', () => {
    checkIncompleteError(buildLlmMessages(sessionIncompleteError()));
  });
}

// ---- 反向验证：人为制造违规，对应判定必须失败 ----
function runSelfChecks() {
  // SC1：把某轮的 responsesOutput 重新挂回去 → N1 判定必须失败
  {
    const all = buildLlmMessages(sessionContents());
    const polluted = structuredClone(all);
    polluted.find((m) => m.role === 'assistant').responsesOutput = [{ type: 'web_search_call', id: 'x' }];
    expectFail('SC1-no-replay(重新挂回 responsesOutput)', () => checkNoReplay(polluted));
  }
  // SC2：把片段截断到 120 字 → N2 完整片段判定必须失败
  {
    const truncated = sessionContents();
    truncated.messages.filter((m) => m.search).forEach((m) => m.search.sources.forEach((s) => { s.snippet = s.snippet.slice(0, 120); }));
    expectFail('SC2-list-contents(片段截断)', () => checkListContents(buildLlmMessages(truncated)));
  }
  // SC3：把回答文字去掉 → N2 回答原样判定必须失败
  {
    const stripped = sessionContents();
    stripped.messages.find((m) => m.role === 'assistant').content = '';
    expectFail('SC3-list-contents(回答文字被去)', () => checkListContents(buildLlmMessages(stripped)));
  }
  // SC4：给最旧轮的截断块之外再挂一份完整清单（模拟无视预算塞入超额度内容） → N3 预算判定必须失败
  {
    const all = buildLlmMessages(sessionBudget());
    const polluted = structuredClone(all);
    const oldest = polluted.find((m) => m.role === 'assistant');
    const newest = [...polluted].reverse().find((m) => m.role === 'assistant' && blocksIn(m.content).length);
    const i = newest.content.indexOf('\n\n【第');
    oldest.content += newest.content.slice(i);
    expectFail('SC4-budget(无视预算重挂清单)', () => checkBudgetKept(polluted));
  }
  // SC5：把截断轮的清单抹掉 → N2 截断轮判定必须失败
  {
    const polluted = structuredClone(buildLlmMessages(sessionIncompleteError()));
    polluted.find((m) => m.role === 'assistant').content = 'partial';
    expectFail('SC5-incomplete(截断轮清单被抹)', () => checkIncompleteError(polluted));
  }
}

if (!onlySelfCheck) await runPositive();
runSelfChecks();
console.log(`RESULT ${fails ? 'FAIL ' + fails : 'PASS'}`);
process.exitCode = fails ? 1 : 0;
