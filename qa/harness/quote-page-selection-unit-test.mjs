// 白盒单测：网页框选文字并入「引用」清单的纯函数与拼装口径（不联网、不开浏览器）。
// 写法沿 quote-guard-unit-test.mjs：esbuild 内存打包真实 TS 模块（shared/quote-followups.ts
// 与 background/chat.ts 的导出），断言给模型的文字与判定结果。
// 覆盖（对应任务书 3.3 的 E1/F1–F5 与数据字段规则）：
//   纯函数（shared/quote-followups.ts）：
//     P1 F1 单条无追问的选中文字块与现行字符串逐字相等
//     P2 F1 单条无追问且超长 → 正文=clampText 产物（截断说明随附）
//     P3 F1 单条有追问 → 新格式（【选中文字 1】＋针对该段的问题）
//     P4 F1 多条 → 逐条编号，无追问不写问题行
//     P5 F1 多条超限 → 原文总量按邮戳同一上限截断（截断说明随附）
//     P6 F1 无网页选中条目 → 回退 fallbackText（旧消息）；无回退 → 空串
//     P7 F2 formatQuoteFollowups 只排回答引用（跳过网页选中；全是网页选中 → 空串）
//     P8 E1 composeSelectionStampText：空行连接／截断／字数；空白条目跳过；空清单 → null
//     P9 过期判定 isQuoteExpired（边界值、非网页选中永不过期、at 非法视为过期）
//     P10 dropExpiredQuotes + splitQuoteFollowups（分组与顺序）
//     P11 readQuoteFollowups 保留合法 origin/at、丢弃非法值、旧条目不受影响
//     P12 pageSelectionQuestions 汇总网页选中追问（回答引用不计、去首尾空白）
//   经 chat.ts 真实拼装：
//     P13 F4 missingQuoteQuestions 对网页选中的追问同样生效（丢失拦下、出现放行）
//     P14 F1+F2 单条无追问的最新轮：选中文字块逐字相同、不出现「书童回答选段」标题
//     P15 F1+F4 多条带追问的最新轮：逐条编号＋追问随请求发出、自检通过
//     P16 F3 历史轮：不带选中文字块与网页选中追问，回答引用块照常
// 用法：node qa/harness/quote-page-selection-unit-test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(import.meta.dirname, '../../package.json'))('esbuild');

const bundle = await build({
  stdin: {
    contents: `
import * as chatModule from './src/background/chat';
export { buildLlmMessages } from './src/background/chat';
export const pickChatExport = (name) => chatModule[name];
export * as qf from './src/shared/quote-followups';
export { clampText } from './src/shared/util';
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
const { buildLlmMessages, clampText, qf } = mod;
const missingQuoteQuestions = typeof mod.pickChatExport('missingQuoteQuestions') === 'function'
  ? mod.pickChatExport('missingQuoteQuestions')
  : null;
const emptyUserTurnIndexes = typeof mod.pickChatExport('emptyUserTurnIndexes') === 'function'
  ? mod.pickChatExport('emptyUserTurnIndexes')
  : null;
const emptyTurnPlaceholder = typeof mod.pickChatExport('EMPTY_TURN_PLACEHOLDER') === 'string'
  ? mod.pickChatExport('EMPTY_TURN_PLACEHOLDER')
  : null;

const LIMIT = 200000; // STAMP_TEXT_LIMIT
const NOW = 1_800_000_000_000;
const pageSel = (text, { question = '', at = NOW, id = 'q1' } = {}) => ({ id, text, question, origin: 'page', at });
const answerQuote = (text, { question = '', id = 'a1', sourceMid = 'm_1' } = {}) => ({ id, text, question, sourceMid });

// ---- 结果收集 ----
const results = [];
function record(id, fn) {
  try {
    fn();
    results.push({ id, pass: true });
    console.log(`PASS  ${id}`);
  } catch (e) {
    results.push({ id, pass: false, detail: String(e?.message ?? e) });
    console.log(`FAIL  ${id}  -- ${String(e?.message ?? e).slice(0, 300)}`);
  }
}

// ==================== P1–P6：F1 选中文字块 ====================
record('P1-f1-single-no-question-verbatim', () => {
  const block = qf.formatSelectionQuoteBlock([pageSel('金色麦田')], LIMIT);
  assert.equal(block, '【用户在页面选中的文字】\n金色麦田');
});

record('P2-f1-single-oversize-uses-clamp-text', () => {
  const text = '麦'.repeat(LIMIT + 500);
  const block = qf.formatSelectionQuoteBlock([pageSel(text)], LIMIT);
  assert.equal(block, `【用户在页面选中的文字】\n${clampText(text, LIMIT)}`);
  assert.ok(block.includes('[正文已截断，原文共 200500 字符]'));
});

record('P3-f1-single-with-question-new-format', () => {
  const block = qf.formatSelectionQuoteBlock([pageSel('第一段原文', { question: ' 这段什么意思？ ' })], LIMIT);
  assert.equal(block, '【用户在页面选中的文字】\n【选中文字 1】\n第一段原文\n针对该段的问题：这段什么意思？');
});

record('P4-f1-multi-numbered-no-empty-question', () => {
  const block = qf.formatSelectionQuoteBlock(
    [pageSel('第一段', { id: 'a' }), pageSel('第二段', { id: 'b', question: '第二段的问题' })],
    LIMIT,
  );
  assert.equal(
    block,
    '【用户在页面选中的文字】\n【选中文字 1】\n第一段\n\n【选中文字 2】\n第二段\n针对该段的问题：第二段的问题',
  );
});

record('P5-f1-multi-oversize-truncated-in-order', () => {
  const first = '甲'.repeat(70000);
  const second = '乙'.repeat(70000);
  const third = '丙'.repeat(70000); // 超出 200000：第三条只带剩余部分
  const block = qf.formatSelectionQuoteBlock([pageSel(first, { id: 'a' }), pageSel(second, { id: 'b' }), pageSel(third, { id: 'c' })], LIMIT);
  assert.ok(block.includes('【选中文字 1】') && block.includes('【选中文字 3】'));
  assert.ok(block.includes('[选中文字过长，以上为截断后进入上下文的部分]'));
  // 顺序与邮戳一致：第一条完整在前，第三条被截断在后
  assert.ok(block.indexOf('【选中文字 1】') < block.indexOf('【选中文字 2】') && block.indexOf('【选中文字 2】') < block.indexOf('【选中文字 3】'));
  // 前两条完整保留，第三条原文只带剩余部分（200000 - 140000）
  const tail = block.slice(block.indexOf('【选中文字 3】'));
  assert.ok(tail.startsWith(`【选中文字 3】\n${'丙'.repeat(LIMIT - 140000)}\n\n[选中文字过长，以上为截断后进入上下文的部分]`));
});

record('P6-f1-no-page-entry-fallback', () => {
  // 旧消息：无 origin 条目，回退 stamp.text → 与现行字符串逐字相同
  assert.equal(qf.formatSelectionQuoteBlock([answerQuote('旧回答')], LIMIT, '旧选中文本'), '【用户在页面选中的文字】\n旧选中文本');
  assert.equal(qf.formatSelectionQuoteBlock([answerQuote('旧回答')], LIMIT), '');
  assert.equal(qf.formatSelectionQuoteBlock([], LIMIT, '  '), '');
});

// ==================== P7：F2 回答引用块 ====================
record('P7-f2-quote-block-skips-page-entries', () => {
  const mixed = [answerQuote('回答选段甲', { id: 'a1', question: '甲的问题' }), pageSel('网页选中乙', { id: 'p1' })];
  const block = qf.formatQuoteFollowups(mixed);
  assert.ok(block.includes('【本轮引用的书童回答选段】'));
  assert.ok(block.includes('回答选段甲') && block.includes('甲的问题'));
  assert.ok(!block.includes('网页选中乙'));
  assert.equal(qf.formatQuoteFollowups([pageSel('只有网页选中')]), '');
  assert.equal(qf.formatQuoteFollowups([]), '');
});

// ==================== P8：E1 拼邮戳正文 ====================
record('P8a-e1-single-identical-fields', () => {
  const body = qf.composeSelectionStampText(['金色麦田'], LIMIT);
  assert.deepEqual(body, { text: '金色麦田', chars: 4, truncated: false });
});

record('P8b-e1-multi-joins-blank-line-in-order', () => {
  const body = qf.composeSelectionStampText(['第一段', '第二段', '第三段'], LIMIT);
  assert.deepEqual(body, { text: '第一段\n\n第二段\n\n第三段', chars: 13, truncated: false });
});

record('P8c-e1-oversize-truncates-and-counts', () => {
  const a = '甲'.repeat(150000);
  const b = '乙'.repeat(60000);
  const body = qf.composeSelectionStampText([a, b], LIMIT);
  // chars = 连接后的总字数（含条目间的空行分隔符）
  assert.equal(body.chars, a.length + b.length + 2);
  assert.equal(body.truncated, true);
  assert.ok(body.text.startsWith(a));
  assert.ok(body.text.slice(0, LIMIT).endsWith('乙'.repeat(LIMIT - a.length - 2)));
  assert.ok(body.text.includes('[正文已截断，原文共 210002 字符]'));
});

record('P8d-e1-empty-and-blank-entries', () => {
  assert.equal(qf.composeSelectionStampText([], LIMIT), null);
  assert.equal(qf.composeSelectionStampText(['   ', '\n'], LIMIT), null);
  const body = qf.composeSelectionStampText(['  ', '有效', ''], LIMIT);
  assert.deepEqual(body, { text: '有效', chars: 2, truncated: false });
});

// ==================== P9–P10：过期判定与清单拆分 ====================
record('P9-expiry-boundary-and-invalid-at', () => {
  const ttl = 300000;
  assert.equal(qf.isQuoteExpired(pageSel('x', { at: NOW }), NOW, ttl), false);
  assert.equal(qf.isQuoteExpired(pageSel('x', { at: NOW - ttl }), NOW, ttl), true); // 刚好 ttl 即过期
  assert.equal(qf.isQuoteExpired(pageSel('x', { at: NOW - ttl + 1 }), NOW, ttl), false);
  // at 字段缺失/非法视为过期（不得永生）；注意 helper 解构默认参数会吞 undefined，此处用裸对象
  assert.equal(qf.isQuoteExpired({ id: 'x', text: 'x', question: '', origin: 'page' }, NOW, ttl), true);
  assert.equal(qf.isQuoteExpired({ id: 'x', text: 'x', question: '', origin: 'page', at: Number.NaN }, NOW, ttl), true);
  assert.equal(qf.isQuoteExpired({ id: 'x', text: 'x', question: '', origin: 'page', at: -1 }, NOW, ttl), true);
  // 非网页选中（回答引用）永不过期，缺 at 无所谓
  assert.equal(qf.isQuoteExpired(answerQuote('x'), NOW + 86400000, ttl), false);
});

record('P10-drop-and-split-order', () => {
  const quotes = [
    answerQuote('答1', { id: 'a1' }),
    pageSel('网1', { id: 'p1', at: NOW }),
    answerQuote('答2', { id: 'a2' }),
    pageSel('网2', { id: 'p2', at: NOW - 600000 }), // 过期
  ];
  const kept = qf.dropExpiredQuotes(quotes, NOW, 300000);
  assert.deepEqual(kept.map((q) => q.id), ['a1', 'p1', 'a2']);
  const { answers, pages } = qf.splitQuoteFollowups(kept);
  assert.deepEqual(answers.map((q) => q.id), ['a1', 'a2']);
  assert.deepEqual(pages.map((q) => q.id), ['p1']);
});

// ==================== P11：readQuoteFollowups 新字段 ====================
record('P11-read-keeps-valid-origin-at', () => {
  const rows = qf.readQuoteFollowups([
    { id: 'p1', text: '网页选中', question: '', origin: 'page', at: 123.4 },
    { id: 'p2', text: 'origin 非法', question: '', origin: 'panel', at: 5 },
    { id: 'p3', text: 'at 非法', question: '', origin: 'page', at: Number.POSITIVE_INFINITY },
    { id: 'p4', text: 'at 零', question: '', origin: 'page', at: 0 },
    { id: 'a1', text: '旧回答条目', question: '旧问题' },
    { id: 'bad' },
  ]);
  assert.deepEqual(rows.find((r) => r.id === 'p1'), { id: 'p1', text: '网页选中', question: '', origin: 'page', at: 123.4 });
  assert.equal(rows.find((r) => r.id === 'p2').origin, undefined);
  assert.equal(rows.find((r) => r.id === 'p2').at, 5);
  assert.equal(rows.find((r) => r.id === 'p3').origin, 'page');
  assert.equal(rows.find((r) => r.id === 'p3').at, undefined);
  assert.equal(rows.find((r) => r.id === 'p4').origin, 'page');
  assert.equal(rows.find((r) => r.id === 'p4').at, undefined);
  const old = rows.find((r) => r.id === 'a1');
  assert.deepEqual(old, { id: 'a1', text: '旧回答条目', question: '旧问题' });
  assert.equal(rows.find((r) => r.id === 'bad'), undefined);
});

// ==================== P12：网页选中追问汇总 ====================
record('P12-page-selection-questions', () => {
  const quotes = [
    answerQuote('答', { question: '回答引用的问题' }),
    pageSel('网1', { id: 'p1', question: ' 网页追问一 ' }),
    pageSel('网2', { id: 'p2', question: '   ' }),
    pageSel('网3', { id: 'p3' }),
  ];
  assert.deepEqual(qf.pageSelectionQuestions(quotes), ['网页追问一']);
  assert.deepEqual(qf.pageSelectionQuestions(undefined), []);
});

// ==================== P13–P16：经 chat.ts 真实拼装 ====================
const mkSession = (messages) => ({ messages });

record('P13-f4-missing-check-covers-page-questions', () => {
  if (!missingQuoteQuestions) throw new Error('missingQuoteQuestions 导出缺失');
  const q1 = pageSel('网1', { id: 'p1', question: '网页追问' });
  const session = mkSession([{ role: 'user', content: '', ts: NOW, quotes: [q1] }]);
  const hit = [{ role: 'user', content: '【用户在页面选中的文字】\n【选中文字 1】\n网1\n针对该段的问题：网页追问' }];
  assert.deepEqual(missingQuoteQuestions(session, hit), []);
  const miss = [{ role: 'user', content: '只带了原文没带追问：网1' }];
  assert.deepEqual(missingQuoteQuestions(session, miss), ['网页追问']);
});

record('P14-latest-single-no-question-verbatim-and-no-quote-block', () => {
  const session = mkSession([
    { role: 'user', content: '', ts: NOW, stamp: { title: '页面', url: 'https://e.com', text: '金色麦田', mode: 'selection', chars: 4, truncated: false }, quotes: [pageSel('金色麦田')] },
  ]);
  const messages = buildLlmMessages(session);
  const lastUser = messages[messages.length - 1];
  assert.ok(lastUser.content.includes('【用户在页面选中的文字】\n金色麦田'));
  assert.ok(!lastUser.content.includes('书童回答选段'));
});

record('P15-latest-multi-with-questions-keeps-them', () => {
  const session = mkSession([
    { role: 'user', content: '', ts: NOW, stamp: { title: '页面', url: 'https://e.com', text: '第一段\n\n第二段', mode: 'selection', chars: 11, truncated: false }, quotes: [pageSel('第一段', { id: 'p1', question: '第一段的问题' }), pageSel('第二段', { id: 'p2', question: '第二段的问题' })] },
  ]);
  const messages = buildLlmMessages(session);
  const lastUser = messages[messages.length - 1];
  assert.ok(lastUser.content.includes('【选中文字 1】\n第一段\n针对该段的问题：第一段的问题'));
  assert.ok(lastUser.content.includes('【选中文字 2】\n第二段\n针对该段的问题：第二段的问题'));
  assert.ok(!lastUser.content.includes('书童回答选段'));
  // F4 端到端：自检通过（空数组）
  if (missingQuoteQuestions) assert.deepEqual(missingQuoteQuestions(session, messages), []);
});

record('P16-history-turn-carries-page-question-block-only', () => {
  const session = mkSession([
    { role: 'user', content: '', ts: NOW - 1000, stamp: { title: '页面', url: 'https://e.com', text: '历史轮的选中文字', mode: 'selection', chars: 8, truncated: false }, quotes: [answerQuote('历史回答选段', { id: 'a1', question: '历史追问' }), pageSel('历史轮的选中文字', { id: 'p1', question: '历史网页追问' })] },
    { role: 'assistant', content: '历史回答', ts: NOW - 900 },
    { role: 'user', content: '新问题', ts: NOW },
  ]);
  const messages = buildLlmMessages(session);
  const firstUser = messages.find((m) => m.role === 'user');
  // F3（修订）：历史轮仍不带选中文字原文，但带上网页选中的追问块（让模型看懂上一轮在问什么）
  assert.ok(firstUser.content.includes('历史回答选段'));
  assert.ok(firstUser.content.includes('历史追问'));
  assert.ok(firstUser.content.includes('【针对选中文字的追问】\n1. 历史网页追问'));
  assert.ok(!firstUser.content.includes('用户在页面选中的文字'));
  assert.ok(!firstUser.content.includes('历史轮的选中文字'));
  // 不变量：拼装结果里没有空的用户消息
  assert.deepEqual(emptyUserTurnIndexes(messages), []);
});

record('P17-page-question-block-numbering-and-filtering', () => {
  // 编号＝该条在网页选中条目里的顺序（与最新轮【选中文字 n】同号，可跳号）；空白追问不列
  const quotes = [
    answerQuote('回答引用', { question: '回答引用的问题' }), // 不占网页选中序号
    pageSel('网1', { id: 'p1' }), // 无追问
    pageSel('网2', { id: 'p2', question: ' 第二条追问 ' }),
    pageSel('网3', { id: 'p3' }),
    pageSel('网4', { id: 'p4', question: '第四条追问' }),
  ];
  assert.equal(
    qf.formatPageSelectionQuestionBlock(quotes),
    '【针对选中文字的追问】\n2. 第二条追问\n4. 第四条追问',
  );
  // 全部无追问 / 空清单 → 块不出现（历史轮与现在完全一样）
  assert.equal(qf.formatPageSelectionQuestionBlock([pageSel('网', { id: 'p1' })]), '');
  assert.equal(qf.formatPageSelectionQuestionBlock([]), '');
  assert.equal(qf.formatPageSelectionQuestionBlock(undefined), '');
});

record('P18-empty-user-turn-invariant-pure-function', () => {
  if (!emptyUserTurnIndexes) throw new Error('emptyUserTurnIndexes 导出缺失');
  assert.deepEqual(emptyUserTurnIndexes([
    { role: 'system', content: 's' },
    { role: 'user', content: '第一轮' },
    { role: 'assistant', content: '答' },
    { role: 'user', content: '' },
    { role: 'assistant', content: '答2' },
    { role: 'user', content: '   \n ' },
    { role: 'assistant', content: '答3' },
  ]), [3, 5]);
  assert.deepEqual(emptyUserTurnIndexes([{ role: 'user', content: '只有一轮且非空' }]), []);
  assert.deepEqual(emptyUserTurnIndexes([]), []);
  // R4：emptyUserTurnIndexes 保留为全量口径的纯函数（白盒钉住）；发送前主循环只对
  // 最新一轮拦截，历史空轮由 EMPTY_TURN_PLACEHOLDER 占位、不锁死旧对话
});

record('P21-history-empty-turn-gets-placeholder', () => {
  const placeholder = typeof emptyTurnPlaceholder === 'string' ? emptyTurnPlaceholder : null;
  assert.equal(placeholder, '（这一轮没有文字内容）');
  // 旧数据形态一：历史轮 content 为空、无任何 quotes/stamp
  const s1 = mkSession([
    { role: 'user', content: '', ts: NOW - 2000 },
    { role: 'assistant', content: '旧回答', ts: NOW - 1900 },
    { role: 'user', content: '新问题', ts: NOW },
  ]);
  const m1 = buildLlmMessages(s1);
  const first1 = m1.find((m) => m.role === 'user');
  assert.equal(first1.content, '（这一轮没有文字内容）');
  assert.deepEqual(emptyUserTurnIndexes(m1), []);
  // 旧数据形态二：追问条目缺 id/text 被真实拼装丢弃（2026-12-08 自检注释描述的形态）
  const s2 = mkSession([
    { role: 'user', content: '', ts: NOW - 2000, quotes: [{ text: '回答选段', question: '旧的追问' }] },
    { role: 'assistant', content: '旧回答', ts: NOW - 1900 },
    { role: 'user', content: '新问题', ts: NOW },
  ]);
  const m2 = buildLlmMessages(s2);
  const first2 = m2.find((m) => m.role === 'user');
  assert.equal(first2.content, '（这一轮没有文字内容）');
  assert.ok(!first2.content.includes('旧的追问'));
  assert.deepEqual(emptyUserTurnIndexes(m2), []);
});

record('P19-multi-turn-invariant-no-empty-user-turn', () => {
  // 探针场景：网页选两条、给第二条写追问、主输入框留空发送一轮 → 再发一轮
  // （发送后网页选中条目留在清单继续生效，第二轮发送仍是 selection 邮戳、quotes 保存全部条目）
  const pageEntries = [pageSel('第一段', { id: 'p1' }), pageSel('第二段', { id: 'p2', question: '第二段的追问' })];
  const selStamp = { title: '页面', url: 'https://e.com', text: '第一段\n\n第二段', mode: 'selection', chars: 11, truncated: false };
  const session = mkSession([
    { role: 'user', content: '', ts: NOW - 1000, stamp: { ...selStamp }, quotes: structuredClone(pageEntries) },
    { role: 'assistant', content: '上一轮回答', ts: NOW - 900 },
    { role: 'user', content: '第二段再展开讲讲', ts: NOW, stamp: { ...selStamp }, quotes: structuredClone(pageEntries) },
  ]);
  const messages = buildLlmMessages(session);
  // 不变量：任何一轮 user 消息去空白后非空
  assert.deepEqual(emptyUserTurnIndexes(messages), []);
  // 历史轮（只填网页选中追问的那轮）：非空、带追问块、不带原文
  const firstUser = messages.find((m) => m.role === 'user');
  assert.ok(firstUser.content.trim().length > 0);
  assert.ok(firstUser.content.includes('【针对选中文字的追问】\n2. 第二段的追问'));
  assert.ok(!firstUser.content.includes('第一段'));
  assert.ok(!firstUser.content.includes('第二段\n针对'));
  // 最新一轮照旧带选中文字块（F1 多条格式）
  const lastUser = messages[messages.length - 1];
  assert.ok(lastUser.content.includes('【用户在页面选中的文字】'));
  assert.ok(lastUser.content.includes('【选中文字 2】\n第二段\n针对该段的问题：第二段的追问'));
  assert.ok(lastUser.content.includes('第二段再展开讲讲'));
});

record('P20-per-entry-expiry-by-expires-at', () => {
  // R3：每条按加入时记下的绝对到期时刻判定，清单后续变化不重读有效期
  const q1 = pageSel('网1', { id: 'p1', at: 1000 });
  const q2 = pageSel('网2', { id: 'p2', at: 2000 });
  const q3 = pageSel('网3', { id: 'p3', at: 3000 });
  const expiresOf = (id, at) => (id === 'p1' ? at + 500 : id === 'p2' ? at + 5000 : undefined);
  const now = 1600;
  assert.equal(qf.isQuoteExpiredAt(q1, now, expiresOf('p1', 1000)), true); // 到期时刻 1500 < now
  assert.equal(qf.isQuoteExpiredAt(q2, now, expiresOf('p2', 2000)), false); // 到期 7000 > now
  assert.equal(qf.isQuoteExpiredAt(q3, now, expiresOf('p3', 3000)), true); // 到期时刻缺失 → 不得永生
  assert.equal(qf.isQuoteExpiredAt(answerQuote('答'), now, undefined), false); // 回答引用永不过期
  const kept = qf.dropExpiredQuotesAt([answerQuote('答', { id: 'a1' }), q1, q2, q3], now, (q) => expiresOf(q.id, q.at));
  assert.deepEqual(kept.map((q) => q.id), ['a1', 'p2']);
  // 边界：恰好等于到期时刻即过期
  assert.equal(qf.isQuoteExpiredAt(pageSel('x', { id: 'x', at: 1000 }), 1500, 1500), true);
  assert.equal(qf.isQuoteExpiredAt(pageSel('x', { id: 'x', at: 1000 }), 1499, 1500), false);
});

const failed = results.filter((r) => !r.pass);
console.log(`\n=== quote-page-selection-unit: ${results.length - failed.length}/${results.length} passed ===`);
process.exit(failed.length === 0 ? 0 : 1);
