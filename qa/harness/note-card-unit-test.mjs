// 统一笔记卡片 R2 + 0.3.3 数据保护与防重加固 白盒单元测试（独立 QA 编写，不改产品代码）
// 使用项目内置 esbuild 将目标 TS 模块合并打包到 qa/tmp/note-card-unit/ 后由 Node 直接执行
// 运行：node qa/harness/note-card-unit-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT_DIR = path.join(ROOT, 'qa', 'tmp', 'note-card-unit');
const RESULT_PATH = path.join(ROOT, 'qa', 'shots', 'note-card-unit-results.json');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });

const require = createRequire(path.join(ROOT, 'package.json'));
const esbuild = require('esbuild');

// 合并打包目标 TS 模块，确保 pipeline.ts / sessions.ts / localRest.ts / drafts.ts 共享同一模块图与锁表（与真实 SW 一致）
async function bundleCombined() {
  const outfile = path.join(OUT_DIR, 'combined.bundle.mjs');
  const contents = [
    `export * as pipelineMod from './src/lib/pipeline.ts';`,
    `export * as sessionsMod from './src/lib/sessions.ts';`,
    `export * as localRestMod from './src/lib/localRest.ts';`,
    `export * as chatMod from './src/background/chat.ts';`,
    `export * as draftsMod from './src/shared/drafts.ts';`,
  ].join('\n');
  await esbuild.build({
    stdin: {
      contents,
      resolveDir: ROOT,
      sourcefile: 'unit-entry.ts',
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
  });
  return import(pathToFileURL(outfile).href + `?t=${Date.now()}`);
}

const { pipelineMod, sessionsMod, localRestMod, chatMod, draftsMod } = await bundleCombined();

const {
  normalizeNoteTags,
  stripDuplicateH1,
  composeNote,
  composeRawSubtitleArchive,
  yamlQuote,
  saveNoteCard,
  writeUniqueNote,
} = pipelineMod;
const {
  findDefaultNoteCard,
  createSession,
  getSession,
  deleteSession,
  pruneExpiredSessions,
  appendMessage,
  replaceMessageByMid,
  updateNoteCard,
  renameSession,
  setSourcePinned,
  withSessionLock,
} = sessionsMod;
const { translateRestError, RestConflictError } = localRestMod;
const { buildLlmMessages, composeNoteTurnText, SEARCH_UNAVAILABLE_NOTICE } = chatMod;
const { getSessionDraft, setComposerDraft, setNoteEditDraft, deleteSessionDraft } = draftsMod;

const results = [];
let pass = 0;
let fail = 0;

function check(group, name, cond, detail = '') {
  const ok = Boolean(cond);
  if (ok) {
    pass++;
    console.log(`PASS [${group}] ${name}`);
  } else {
    fail++;
    console.log(`FAIL [${group}] ${name}${detail ? ` -> ${detail}` : ''}`);
  }
  results.push({ group, name, ok, detail: ok ? '' : String(detail) });
}

function deepEq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ============================================================
// 1. normalizeNoteTags (src/lib/pipeline.ts)
// ============================================================
{
  const g = 'normalizeNoteTags';
  check(g, '数组输入常规去重保序', deepEq(normalizeNoteTags(['AI', '工具', 'AI', '效率']), ['AI', '工具', '效率']));
  check(
    g,
    '中英文逗号/顿号/换行字符串拆分',
    deepEq(normalizeNoteTags('AI, 工具，效率、阅读\n笔记\r\n复盘'), ['AI', '工具', '效率', '阅读', '笔记', '复盘']),
  );
  check(
    g,
    '前导 # 与 ### 清理 + 首尾空白与纯空白项过滤',
    deepEq(normalizeNoteTags(['  #AI  ', '###工具', '   ', '##', '  #  效率 ']), ['AI', '工具', '效率']),
  );
  check(
    g,
    '字符串混合前导 # 与重复去重保序',
    deepEq(normalizeNoteTags('#AI, 工具，效率、AI，##工具'), ['AI', '工具', '效率']),
  );
  const twentyFive = Array.from({ length: 25 }, (_, i) => `tag${i + 1}`);
  const capped = normalizeNoteTags(twentyFive);
  check(g, '超过 20 项上限截断', capped.length === 20 && capped[0] === 'tag1' && capped[19] === 'tag20', `len=${capped.length}`);
  check(g, 'null 容错返回空数组', deepEq(normalizeNoteTags(null), []));
  check(g, 'undefined 容错返回空数组', deepEq(normalizeNoteTags(undefined), []));
  check(g, '数字容错返回空数组', deepEq(normalizeNoteTags(12345), []));
  check(
    g,
    '混合类型数组容错（忽略非字符串项）',
    deepEq(normalizeNoteTags([null, 42, { a: 1 }, '#ok', undefined, 'done', true]), ['ok', 'done']),
  );
}

// ============================================================
// 2. findDefaultNoteCard (src/lib/sessions.ts)
// ============================================================
{
  const g = 'findDefaultNoteCard';
  const mkNote = (title, extra = {}) => ({
    title,
    body: '正文',
    status: 'draft',
    ...extra,
  });

  check(g, '空数组返回 null', findDefaultNoteCard([]) === null);
  check(
    g,
    '无 note 的普通消息返回 null',
    findDefaultNoteCard([
      { role: 'user', content: 'hi', ts: 100 },
      { role: 'assistant', content: 'hello', ts: 200 },
    ]) === null,
  );
  const single = { role: 'assistant', content: '', ts: 100, mid: 'm1', note: mkNote('单卡') };
  check(g, '单卡返回该卡', findDefaultNoteCard([single]) === single);

  const c1 = { role: 'assistant', content: '', ts: 100, mid: 'm1', note: mkNote('卡1') };
  const c2 = { role: 'assistant', content: '', ts: 200, mid: 'm2', note: mkNote('卡2') };
  const c3 = { role: 'assistant', content: '', ts: 300, mid: 'm3', note: mkNote('卡3') };
  check(g, '多卡按 ts 取最新', findDefaultNoteCard([c1, c2, c3]) === c3);

  const c1Saved = { ...c1, note: mkNote('卡1', { status: 'saved', savedAt: 500 }) };
  check(g, 'savedAt 高于后卡 ts 时优先', findDefaultNoteCard([c1Saved, c2, c3]) === c1Saved);

  const c2Edited = { ...c2, note: mkNote('卡2', { editedAt: 600 }) };
  check(
    g,
    'editedAt 高于 savedAt 与后卡 ts（手改第2卡默认切换）',
    findDefaultNoteCard([c1Saved, c2Edited, c3]) === c2Edited,
  );

  const tieA = { role: 'assistant', content: '', ts: 400, mid: 't1', note: mkNote('同分A') };
  const tieB = { role: 'assistant', content: '', ts: 400, mid: 't2', note: mkNote('同分B') };
  check(g, '同分值取后者', findDefaultNoteCard([tieA, tieB]) === tieB);
}

// ============================================================
// 3. translateRestError (src/lib/localRest.ts)
// ============================================================
{
  const g = 'translateRestError';
  const conn = { baseUrl: 'http://127.0.0.1:27123', apiKey: 'test-key' };

  const eFetch = translateRestError(conn, new TypeError('Failed to fetch'));
  const abortErr = new Error('The operation was aborted');
  abortErr.name = 'AbortError';
  const eAbort = translateRestError(conn, abortErr);
  const eRefused = translateRestError(conn, new Error('connect ECONNREFUSED 127.0.0.1:27123'));
  const e401 = translateRestError(conn, new Error('写入失败 HTTP 401：unauthorized'));
  const e500 = translateRestError(conn, new Error('写入失败 HTTP 500：internal'));
  const eNonErr = translateRestError(conn, 'raw-string-error');

  const netAnd401 = [eFetch.message, eAbort.message, eRefused.message, e401.message];
  const allContainKeep = netAnd401.every((m) => m.includes('笔记内容已保留，可重试'));
  const draftCount = netAnd401.reduce((acc, m) => acc + (m.match(/草稿/g)?.length ?? 0), 0);
  const fetchCount = netAnd401.reduce((acc, m) => acc + (m.match(/Failed to fetch/gi)?.length ?? 0), 0);

  check(g, 'TypeError(Failed to fetch) 翻译为中文离线提示', eFetch.message.includes('无法连接 Obsidian') && eFetch.message.includes(conn.baseUrl), eFetch.message);
  check(g, 'AbortError 翻译为中文离线提示', eAbort.message.includes('无法连接 Obsidian'), eAbort.message);
  check(g, 'ECONNREFUSED 翻译为中文离线提示', eRefused.message.includes('无法连接 Obsidian'), eRefused.message);
  check(g, 'HTTP 401 翻译为认证失败提示', e401.message.includes('认证失败（401）'), e401.message);
  check(g, '普通 HTTP 500 原样透传', e500.message === '写入失败 HTTP 500：internal', e500.message);
  check(g, '非 Error 对象包装为 Error 透传', eNonErr instanceof Error && eNonErr.message === 'raw-string-error', eNonErr.message);
  check(g, '定量断言：网络/401 分支 100% 含「笔记内容已保留，可重试」', allContainKeep, JSON.stringify(netAnd401));
  check(g, '定量断言：网络/401 分支「草稿」出现次数 === 0', draftCount === 0, `draftCount=${draftCount}`);
  check(g, '定量断言：网络/401 分支 Failed to fetch 出现次数 === 0', fetchCount === 0, `fetchCount=${fetchCount}`);
}

// ============================================================
// 4. stripDuplicateH1 (src/lib/pipeline.ts)
// ============================================================
{
  const g = 'stripDuplicateH1';
  check(
    g,
    '完全一致 H1 剥离',
    stripDuplicateH1('# 测试笔记\n\n正文第一段', '测试笔记').trim() === '正文第一段',
  );
  check(
    g,
    '全半角标点与大小写归一化剥离',
    stripDuplicateH1('# Hello，World！（测试）\n正文', 'hello, world!(测试)').trim() === '正文',
  );
  check(
    g,
    '长度 >= 8 的双向前缀剥离（H1 更长）',
    stripDuplicateH1('# 人工智能工程实践指南完整版\n正文', '人工智能工程实践指南').trim() === '正文',
  );
  check(
    g,
    '长度 >= 8 的双向前缀剥离（标题更长）',
    stripDuplicateH1('# 人工智能工程实践指南\n正文', '人工智能工程实践指南完整版').trim() === '正文',
  );
  check(
    g,
    '短标题 < 8 字不误剥',
    stripDuplicateH1('# 短标题扩展内容\n正文', '短标题').includes('# 短标题扩展内容'),
  );
  check(
    g,
    '前导空行后首行 H1 剥离',
    stripDuplicateH1('\n\n  \n# 前导空行测试\n正文', '前导空行测试').trim() === '正文',
  );
  check(
    g,
    '非 H1（如 ##）不剥离',
    stripDuplicateH1('## 测试笔记\n正文', '测试笔记').startsWith('## 测试笔记'),
  );
  const twice = stripDuplicateH1('# 重复测试\n# 重复测试\n正文', '重复测试');
  check(g, '只剥一次（保留第二个 H1）', twice.includes('# 重复测试') && twice.trim().startsWith('# 重复测试'), twice);
}

// ============================================================
// 5. composeNote (src/lib/pipeline.ts)
// ============================================================
{
  const g = 'composeNote';
  const full = composeNote({
    title: '完整笔记',
    url: 'https://example.com/post',
    sourceType: 'web',
    date: '2026-12-01 23:45',
    body: '## 小节\n内容正文',
    tags: ['AI', '工具'],
    links: [],
  });
  check(
    g,
    '完整元信息输出精确 YAML frontmatter 与唯一 H1',
    full.includes('title: "完整笔记"') &&
      full.includes('source: "https://example.com/post"') &&
      full.includes('source_type: web') &&
      full.includes('date: "2026-12-01 23:45"') &&
      full.includes('tags:\n  - "AI"\n  - "工具"') &&
      full.includes('\n# 完整笔记\n\n## 小节\n内容正文\n'),
    full,
  );

  const noTags = composeNote({
    title: '无标签笔记',
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    sourceType: 'bilibili',
    date: '2026-12-01 10:00',
    body: '视频总结',
    tags: [],
    links: [],
  });
  check(g, '空 tags 不输出 tags: 段', !noTags.includes('tags:'), noTags);
  check(g, 'sourceType=bilibili 正确输出', noTags.includes('source_type: bilibili'), noTags);

  const longTitle = 'A'.repeat(60) + '"quoted"\nline2\\slash';
  const longTag = 'T'.repeat(50) + '"q"\nnext';
  const escaped = composeNote({
    title: longTitle,
    url: 'https://example.com/esc',
    sourceType: 'web',
    date: '2026-12-01 12:00',
    body: 'ok',
    tags: [longTag],
    links: [],
  });
  const fmBlock = escaped.split('---')[1] ?? '';
  const titleLine = fmBlock.split('\n').find((l) => l.startsWith('title: ')) ?? '';
  const tagLine = fmBlock.split('\n').find((l) => l.startsWith('  - ')) ?? '';
  check(
    g,
    'title 沿用 40 字限制，tags 安全转义并完整保留长值',
    titleLine === `title: "${'A'.repeat(40)}"` && tagLine === `  - ${JSON.stringify(longTag)}`,
    `titleLine=${titleLine} | tagLine=${tagLine}`,
  );
}

// ============================================================
// 6. buildLlmMessages (src/background/chat.ts)
// ============================================================
{
  const g = 'buildLlmMessages';
  const noCardMsgs = buildLlmMessages({
    messages: [
      { role: 'user', content: '你好', ts: 100 },
      { role: 'assistant', content: '你好！', ts: 200 },
    ],
  });
  const sysNoCard = String(noCardMsgs[0]?.content ?? '');
  check(
    g,
    '无卡片会话 system 不追加【笔记卡片清单】块与默认目标全文',
    !sysNoCard.includes('【笔记卡片清单】（本会话共') && !sysNoCard.includes('【默认目标笔记卡片全文'),
  );

  const multiCardSession = {
    messages: [
      { role: 'user', content: '帮我整理笔记', ts: 100 },
      {
        role: 'assistant',
        content: '',
        ts: 200,
        mid: 'm1',
        note: {
          title: '第一张卡',
          body: '第一张正文内容',
          status: 'saved',
          savedAt: 250,
          sourceUrl: 'https://example.com/1',
          sourceType: 'web',
          date: '2026-12-01 10:00',
          tags: ['旧标签'],
        },
      },
      { role: 'user', content: '再整理一张', ts: 300 },
      {
        role: 'assistant',
        content: '',
        ts: 400,
        mid: 'm2',
        note: {
          title: '第二张卡',
          body: '第二张正文内容较长一些',
          status: 'draft',
          editedAt: 500,
          sourceUrl: 'https://www.bilibili.com/video/BV1test',
          sourceType: 'bilibili',
          date: '2026-12-01 23:45',
          tags: ['AI', '效率'],
        },
      },
      { role: 'user', content: '修改一下第二张', ts: 600 },
    ],
  };
  const multiMsgs = buildLlmMessages(multiCardSession);
  const sysMulti = String(multiMsgs[0]?.content ?? '');
  check(
    g,
    '多卡会话 system 含【笔记卡片清单】及全部序号/字数/状态/默认目标标识',
    sysMulti.includes('【笔记卡片清单】（本会话共 2 张') &&
      sysMulti.includes('1. 第一张卡（7 字｜saved）') &&
      sysMulti.includes('2. 第二张卡（11 字｜draft｜默认目标）'),
    sysMulti.slice(sysMulti.indexOf('【笔记卡片清单】')),
  );
  check(
    g,
    '多卡会话 system 含默认目标元信息摘要行',
    sysMulti.includes('元信息：来源=https://www.bilibili.com/video/BV1test｜类型=bilibili｜日期=2026-12-01 23:45｜标签=AI, 效率'),
    sysMulti.slice(sysMulti.indexOf('元信息：'), sysMulti.indexOf('元信息：') + 120),
  );
  check(
    g,
    '多卡会话 system 含【默认目标笔记卡片全文】',
    sysMulti.includes('【默认目标笔记卡片全文｜第二张卡】\n第二张正文内容较长一些'),
  );

  // 检查卡片消息 content === '' 不会作为普通空助手消息误入历史（卡片上下文由 system 清单+默认全文承载）
  const nonSystem = multiMsgs.slice(1);
  const emptyAssistant = nonSystem.filter((m) => m.role === 'assistant' && m.content === '');
  check(
    g,
    '卡片消息 content==="" 不作为空助手消息误入历史（上下文由 system 卡片清单承载）',
    emptyAssistant.length === 0 && nonSystem.length === 3 && sysMulti.includes('1. 第一张卡') && sysMulti.includes('2. 第二张卡'),
    JSON.stringify(nonSystem.map((m) => ({ role: m.role, content: m.content }))),
  );

  // R3 新增：带同轮文字（content 非空）的卡片消息——文字作为 assistant 消息进入上下文，卡片清单块仍存在
  const withTextSession = {
    messages: [
      { role: 'user', content: '整理一份笔记', ts: 100 },
      {
        role: 'assistant',
        content: '已按页面要点整理，主要依据「核心原则」一节。',
        ts: 200,
        mid: 'm_text_card',
        note: {
          title: '带文字的卡片',
          body: '卡片正文内容',
          status: 'draft',
          sourceUrl: 'https://example.com/x',
          sourceType: 'web',
          date: '2026-12-02 10:00',
          tags: [],
        },
      },
      { role: 'user', content: '继续追问', ts: 300 },
    ],
  };
  const withTextMsgs = buildLlmMessages(withTextSession);
  const withTextSys = String(withTextMsgs[0]?.content ?? '');
  const textAssistant = withTextMsgs.filter(
    (m) => m.role === 'assistant' && m.content === '已按页面要点整理，主要依据「核心原则」一节。',
  );
  check(
    g,
    '带文字卡片消息：同轮文字作为 assistant 消息进入上下文',
    textAssistant.length === 1,
    JSON.stringify(withTextMsgs.map((m) => ({ role: m.role, content: String(m.content).slice(0, 40) }))),
  );
  check(
    g,
    '带文字卡片消息：system 卡片清单块仍存在（含卡片标题与默认目标标识）',
    withTextSys.includes('【笔记卡片清单】') && withTextSys.includes('1. 带文字的卡片（6 字｜draft｜默认目标）'),
    withTextSys.slice(withTextSys.indexOf('【笔记卡片清单】'), withTextSys.indexOf('【笔记卡片清单】') + 160),
  );
  check(
    g,
    '带文字卡片消息：system 默认目标全文块仍存在',
    withTextSys.includes('【默认目标笔记卡片全文｜带文字的卡片】\n卡片正文内容'),
  );
  // 无文字卡片消息仍不进历史（与上一条合并核验既有的 continue 分支）
  const mixedMsgs = buildLlmMessages({
    messages: [
      { role: 'user', content: '第一问', ts: 100 },
      { role: 'assistant', content: '', ts: 200, mid: 'm_empty', note: { title: '空文字卡', body: 'x', status: 'draft' } },
      { role: 'assistant', content: '有文字卡同轮说明', ts: 300, mid: 'm_full', note: { title: '有文字卡', body: 'y', status: 'draft' } },
      { role: 'user', content: '第二问', ts: 400 },
    ],
  });
  const mixedNonSystem = mixedMsgs.slice(1);
  check(
    g,
    '混合会话：无文字卡片不进历史、有文字卡片进历史（user 两条 + assistant 文字一条 = 3 条）',
    mixedNonSystem.length === 3 &&
      mixedNonSystem.filter((m) => m.role === 'user').length === 2 &&
      mixedNonSystem.some((m) => m.role === 'assistant' && m.content === '有文字卡同轮说明'),
    JSON.stringify(mixedNonSystem.map((m) => ({ role: m.role, content: String(m.content).slice(0, 30) }))),
  );
}

// ============================================================
// 7. composeNoteTurnText + SEARCH_UNAVAILABLE_NOTICE (src/background/chat.ts, R3 新增)
// ============================================================
{
  const g = 'composeNoteTurnText';
  check(
    g,
    'SEARCH_UNAVAILABLE_NOTICE 常量值精确匹配',
    SEARCH_UNAVAILABLE_NOTICE === '当前模型不支持联网搜索，以下回答未联网核实。\n\n',
    JSON.stringify(SEARCH_UNAVAILABLE_NOTICE),
  );
  // 空文字不加前缀返回 ''（即使 searchUnavailable=true）
  check(
    g,
    '空文字 + searchUnavailable=true → 返回 ""（不加任何前缀）',
    composeNoteTurnText({ turnText: '', searchAnswer: '', actionStage: false, searchUnavailable: true }) === '',
  );
  // 普通路由纯文字
  check(
    g,
    '普通路由纯文字原样返回',
    composeNoteTurnText({ turnText: '这是卡片同轮说明。', searchAnswer: '', actionStage: false, searchUnavailable: false }) === '这是卡片同轮说明。',
  );
  // 首尾空白 trim
  check(
    g,
    '普通路由首尾空白 trim',
    composeNoteTurnText({ turnText: '  \n 说明文字 \n  ', searchAnswer: '', actionStage: false, searchUnavailable: false }) === '说明文字',
  );
  // actionStage 拼 searchAnswer
  check(
    g,
    'actionStage 拼 searchAnswer + 本轮文字（\\n\\n 连接）',
    composeNoteTurnText({ turnText: '卡片如下', searchAnswer: '搜索答复A', actionStage: true, searchUnavailable: false }) === '搜索答复A\n\n卡片如下',
  );
  // actionStage 且 turnText 为空 → 仅 searchAnswer
  check(
    g,
    'actionStage 且 turnText 为空 → 仅 searchAnswer',
    composeNoteTurnText({ turnText: '', searchAnswer: '仅搜索答复', actionStage: true, searchUnavailable: false }) === '仅搜索答复',
  );
  check(
    g,
    'actionStage 且 turnText 全空白 → 仅 searchAnswer（trim 生效）',
    composeNoteTurnText({ turnText: '   ', searchAnswer: '仅搜索答复B', actionStage: true, searchUnavailable: false }) === '仅搜索答复B',
  );
  // actionStage 且两者皆空 → ''
  check(
    g,
    'actionStage 且两者皆空 → 返回 ""',
    composeNoteTurnText({ turnText: '', searchAnswer: '', actionStage: true, searchUnavailable: false }) === '',
  );
  // searchUnavailable 补前缀
  check(
    g,
    'searchUnavailable 补 SEARCH_UNAVAILABLE_NOTICE 前缀',
    composeNoteTurnText({ turnText: '回答正文', searchAnswer: '', actionStage: false, searchUnavailable: true }) ===
      SEARCH_UNAVAILABLE_NOTICE + '回答正文',
  );
  // searchUnavailable 在 actionStage 下作用于拼接后的整体
  check(
    g,
    'searchUnavailable + actionStage：前缀加在 searchAnswer 之前',
    composeNoteTurnText({ turnText: '卡片', searchAnswer: '搜索答复C', actionStage: true, searchUnavailable: true }) ===
      SEARCH_UNAVAILABLE_NOTICE + '搜索答复C\n\n卡片',
  );
  // 已带前缀不重复
  check(
    g,
    '文字已带前缀时不重复追加',
    composeNoteTurnText({ turnText: SEARCH_UNAVAILABLE_NOTICE + '回答正文', searchAnswer: '', actionStage: false, searchUnavailable: true }) ===
      SEARCH_UNAVAILABLE_NOTICE + '回答正文',
  );
  check(
    g,
    'actionStage 拼接结果首段已是 searchAnswer 带前缀形态时不重复（searchAnswer 已带前缀）',
    composeNoteTurnText({ turnText: '卡片', searchAnswer: SEARCH_UNAVAILABLE_NOTICE + '搜索答复D', actionStage: true, searchUnavailable: true }) ===
      SEARCH_UNAVAILABLE_NOTICE + '搜索答复D\n\n卡片',
  );
  // searchUnavailable 但文字为空 → 仍为 ''
  check(
    g,
    'searchUnavailable + actionStage 且两者皆空 → 返回 ""（不加前缀）',
    composeNoteTurnText({ turnText: '  ', searchAnswer: '', actionStage: true, searchUnavailable: true }) === '',
  );
}

// ============================================================
// 公共测试替身（仅用于 0.3.3 白盒专项 #1 ~ #5）
// ============================================================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 带可控异步延迟与读取钩子的内存 chrome.storage.local/sync 替身（不注入 runtime.sendMessage，走本地 withSessionLock） */
function installMockChrome({ getDelayMs = 15, setDelayMs = 15, onAfterGet = null } = {}) {
  const localStore = new Map();
  const syncStore = new Map();

  const makeArea = (store, delayGet, delaySet, afterGetHook) => ({
    async get(keys) {
      if (delayGet > 0) await sleep(delayGet);
      const out = {};
      if (keys == null) {
        for (const [k, v] of store.entries()) out[k] = clone(v);
      } else if (typeof keys === 'string') {
        if (store.has(keys)) out[keys] = clone(store.get(keys));
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (store.has(k)) out[k] = clone(store.get(k));
        }
      } else {
        for (const [k, defVal] of Object.entries(keys)) {
          out[k] = store.has(k) ? clone(store.get(k)) : clone(defVal);
        }
      }
      if (afterGetHook) await afterGetHook(keys, out);
      return out;
    },
    async set(obj) {
      if (delaySet > 0) await sleep(delaySet);
      for (const [k, v] of Object.entries(obj)) {
        store.set(k, clone(v));
      }
    },
    async remove(keys) {
      if (delaySet > 0) await sleep(delaySet);
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) store.delete(k);
    },
    async clear() {
      store.clear();
    },
  });

  globalThis.chrome = {
    storage: {
      local: makeArea(localStore, getDelayMs, setDelayMs, onAfterGet),
      sync: makeArea(syncStore, 0, 0, null),
    },
  };
  return { localStore, syncStore };
}

function findPythonWithPyYaml() {
  const candidates = [
    'python3',
    'python',
    'C:\\Users\\Z\\AppData\\Local\\Programs\\Python\\Python311\\python.exe',
    'C:\\Python311\\python.exe',
  ];
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['-c', 'import yaml; print(yaml.__version__)'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      }).trim();
      if (out) return { bin, version: out };
    } catch {
      // try next candidate
    }
  }
  return null;
}

function parseYamlWithPyYaml(pyBin, yamlText) {
  const script = [
    'import sys, json, yaml',
    'raw = sys.stdin.read()',
    'data = yaml.safe_load(raw)',
    'print(json.dumps(data, ensure_ascii=False))',
  ].join('\n');
  const out = execFileSync(pyBin, ['-c', script], {
    input: yamlText,
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 5000,
  });
  return JSON.parse(out);
}

// ============================================================
// 8. #1 同会话并发不丢消息 + 跨会话不互相阻塞 (src/lib/sessions.ts)
// ============================================================
{
  const g = '0.3.3#1-sessionLock';
  installMockChrome({ getDelayMs: 20, setDelayMs: 20 });

  const s = await createSession({ title: '并发初始会话', url: 'https://example.com/c1' });
  await appendMessage(s.id, {
    role: 'assistant',
    content: '',
    ts: 1000,
    mid: 'card_1',
    note: {
      title: '原卡片标题',
      body: '原卡片正文',
      status: 'draft',
      sourceUrl: 'https://example.com/c1',
      sourceType: 'web',
      date: '2026-12-02 10:00',
      tags: ['初始'],
    },
  });
  await appendMessage(s.id, { role: 'assistant', content: '待替换占位', ts: 1050, mid: 'm_rep' });

  // 1a: 同会话并发 appendMessage + updateNoteCard
  const [rAppend, rUpdate] = await Promise.all([
    appendMessage(s.id, { role: 'user', content: '并发新消息1', ts: 1100, mid: 'm_u1' }),
    updateNoteCard(s.id, 'card_1', {
      title: '并发更新标题1',
      body: '并发更新正文1',
      tags: ['标签A', '标签B'],
      editedAt: 1150,
    }),
  ]);
  const afterPair = await getSession(s.id);
  const cardAfterPair = afterPair?.messages.find((m) => m.mid === 'card_1')?.note;
  check(
    g,
    '同会话并发 appendMessage + updateNoteCard 均成功且双双保留',
    Boolean(rAppend) &&
      Boolean(rUpdate) &&
      afterPair?.messages.some((m) => m.mid === 'm_u1' && m.content === '并发新消息1') &&
      cardAfterPair?.title === '并发更新标题1' &&
      cardAfterPair?.body === '并发更新正文1' &&
      deepEq(cardAfterPair?.tags, ['标签A', '标签B']),
    JSON.stringify({ msgCount: afterPair?.messages.length, cardAfterPair }),
  );

  // 1b: 多组混合并发写入（append x3 + updateNoteCard + replaceMessageByMid + renameSession + setSourcePinned）
  await Promise.all([
    appendMessage(s.id, { role: 'user', content: '混合并发A', ts: 1201, mid: 'm_mix_a' }),
    updateNoteCard(s.id, 'card_1', { body: '混合并发最终正文', editedAt: 1202 }),
    appendMessage(s.id, { role: 'assistant', content: '混合并发B', ts: 1203, mid: 'm_mix_b' }),
    replaceMessageByMid(s.id, 'm_rep', { role: 'assistant', content: '已被并发替换', ts: 1204, mid: 'm_rep' }),
    renameSession(s.id, '并发重命名标题'),
    setSourcePinned(s.id, 'https://example.com/c1', true),
    appendMessage(s.id, { role: 'user', content: '混合并发C', ts: 1205, mid: 'm_mix_c' }),
  ]);
  const afterMix = await getSession(s.id);
  const cardAfterMix = afterMix?.messages.find((m) => m.mid === 'card_1')?.note;
  const repMsg = afterMix?.messages.find((m) => m.mid === 'm_rep');
  check(
    g,
    '同会话 7 路混合并发写零丢失（全部消息/卡片编辑/替换/改名/固定来源均保留）',
    afterMix?.title === '并发重命名标题' &&
      deepEq(afterMix?.pinnedSources, ['https://example.com/c1']) &&
      cardAfterMix?.title === '并发更新标题1' &&
      cardAfterMix?.body === '混合并发最终正文' &&
      repMsg?.content === '已被并发替换' &&
      afterMix?.messages.some((m) => m.mid === 'm_mix_a') &&
      afterMix?.messages.some((m) => m.mid === 'm_mix_b') &&
      afterMix?.messages.some((m) => m.mid === 'm_mix_c'),
    JSON.stringify({
      title: afterMix?.title,
      pinned: afterMix?.pinnedSources,
      mids: afterMix?.messages.map((m) => m.mid),
      cardBody: cardAfterMix?.body,
    }),
  );

  // 1c: 不同会话 ID 并发不互相串行阻塞
  const sA = await createSession({ title: '会话A' });
  const sB = await createSession({ title: '会话B' });
  const order = [];
  const slowDone = makeDeferred();
  const pA = withSessionLock(sA.id, async () => {
    order.push('A-start');
    await sleep(140);
    order.push('A-end');
    slowDone.resolve();
  });
  await sleep(10); // 确保 A 已占住自己的会话锁
  const tB0 = Date.now();
  const pB = appendMessage(sB.id, { role: 'user', content: 'B快速写入', ts: 1300, mid: 'm_b1' }).then(() => {
    order.push('B-end');
    return Date.now() - tB0;
  });
  const [bElapsed] = await Promise.all([pB, pA]);
  check(
    g,
    '不同会话 ID 并发互不串行阻塞（B 在 A 完成前已结束）',
    order.indexOf('B-end') < order.indexOf('A-end') && order[0] === 'A-start',
    `order=${JSON.stringify(order)} bElapsed=${bElapsed}ms`,
  );
}

// ============================================================
// 9. #2 写入 Obsidian 期间的新编辑不被回退 (src/lib/pipeline.ts)
// ============================================================
{
  const g = '0.3.3#2-staleEditPreserved';
  installMockChrome({ getDelayMs: 5, setDelayMs: 5 });
  await chrome.storage.local.set({
    'ps.settings': {
      restPort: 27199,
      restApiKey: 'unit-key',
      noteDir: '11_Generate/',
      taskNotifications: false,
      archiveRawSubtitle: false,
    },
  });

  const s = await createSession({ title: '写入并发编辑会话' });
  await appendMessage(s.id, {
    role: 'assistant',
    content: '',
    ts: 2000,
    mid: 'card_stale',
    note: {
      title: '旧版笔记标题',
      body: '旧版正文第一段',
      status: 'draft',
      sourceUrl: 'https://example.com/old',
      sourceType: 'web',
      date: '2026-12-01 09:00',
      tags: ['旧标签'],
      editedAt: 2010,
    },
  });

  const putStarted = makeDeferred();
  const releasePut = makeDeferred();
  let capturedPutBody = '';
  let capturedPutUrl = '';
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'GET') {
      return new Response('', { status: 404 });
    }
    if (method === 'PUT') {
      capturedPutUrl = String(url);
      capturedPutBody = String(init.body ?? '');
      putStarted.resolve();
      await releasePut.promise;
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };

  try {
    const saveP = saveNoteCard(s.id, 'card_stale');
    await putStarted.promise;

    // 在 PUT 挂起期间，修改卡片正文/标题/元信息并更新 editedAt
    await updateNoteCard(s.id, 'card_stale', {
      title: '新版笔记标题',
      body: '新版正文内容（写入期间手改）',
      sourceUrl: 'https://example.com/new',
      sourceType: 'bilibili',
      date: '2026-12-02 18:30',
      tags: ['新标签1', '新标签2'],
      editedAt: 3000,
    });

    releasePut.resolve();
    const saveRes = await saveP;
    const latestSession = await getSession(s.id);
    const latestCard = latestSession?.messages.find((m) => m.mid === 'card_stale')?.note;

    check(
      g,
      '落盘 Markdown 内容为写入开始前的旧版',
      capturedPutBody.includes('title: "旧版笔记标题"') &&
        capturedPutBody.includes('source: "https://example.com/old"') &&
        capturedPutBody.includes('旧版正文第一段') &&
        !capturedPutBody.includes('新版笔记标题') &&
        !capturedPutBody.includes('新版正文内容'),
      `url=${capturedPutUrl} body=${capturedPutBody.slice(0, 220)}`,
    );
    check(
      g,
      'saveNoteCard 返回 stalePreserved === true 且带有效 notePath',
      saveRes.stalePreserved === true && typeof saveRes.notePath === 'string' && saveRes.notePath.endsWith('.md'),
      JSON.stringify(saveRes),
    );
    check(
      g,
      '会话卡片完整保留写入期间的新版正文/标题/元信息',
      latestCard?.title === '新版笔记标题' &&
        latestCard?.body === '新版正文内容（写入期间手改）' &&
        latestCard?.sourceUrl === 'https://example.com/new' &&
        latestCard?.sourceType === 'bilibili' &&
        latestCard?.date === '2026-12-02 18:30' &&
        deepEq(latestCard?.tags, ['新标签1', '新标签2']) &&
        latestCard?.editedAt === 3000,
      JSON.stringify(latestCard),
    );
    check(
      g,
      '会话卡片保持 status === "draft" 且已记录 notePath 与 savedAt',
      latestCard?.status === 'draft' &&
        latestCard?.notePath === saveRes.notePath &&
        typeof latestCard?.savedAt === 'number' &&
        latestCard.savedAt > 0,
      JSON.stringify({ status: latestCard?.status, notePath: latestCard?.notePath, savedAt: latestCard?.savedAt }),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
}

// ============================================================
// 10. #3 YAML 特殊字符安全转义 + PyYAML 往返还原 (src/lib/pipeline.ts)
// ============================================================
{
  const g = '0.3.3#3-yamlEscape';
  const specialSource = '资料来源: 网页 #锚点 "引号" \\反斜杠\n换行';
  const specialDate = '2026-12-02 "上午"\t测试';
  const longUrl =
    'https://example.com/articles/very-long-path/' +
    'segment-0123456789/'.repeat(6) +
    '?query=a:b&tag=%23anchor#section-end';

  const noteMd = composeNote({
    title: '特殊字符测试',
    url: specialSource,
    sourceType: 'web',
    date: specialDate,
    body: '测试正文',
    tags: ['YAML'],
    links: [],
  });
  const rawMd = composeRawSubtitleArchive({
    title: '字幕归档测试',
    url: specialSource,
    lang: 'zh-CN',
    text: '00:01 测试字幕',
  });
  const longUrlMd = composeNote({
    title: '超长链接测试',
    url: longUrl,
    sourceType: 'web',
    date: '2026-12-02 19:00',
    body: '正文',
    tags: [],
    links: [],
  });
  const longUrlRawMd = composeRawSubtitleArchive({
    title: '超长链接字幕',
    url: longUrl,
    lang: 'zh-CN',
    text: '字幕',
  });

  const extractFrontmatter = (md) => {
    const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    return m ? m[1] : '';
  };

  check(
    g,
    'yamlQuote 保留 >100 字符正常 URL 不截断（composeNote + composeRawSubtitleArchive）',
    longUrl.length > 120 &&
      yamlQuote(longUrl) === longUrl &&
      longUrlMd.includes(`source: "${longUrl}"`) &&
      longUrlRawMd.includes(`source: "${longUrl}"`),
    `len=${longUrl.length}`,
  );

  const noteFm = extractFrontmatter(noteMd);
  const rawFm = extractFrontmatter(rawMd);
  const longFm = extractFrontmatter(longUrlMd);

  check(
    g,
    'composeNote frontmatter 含正确双引号转义的 source 与 date',
    noteFm.includes(`source: "${yamlQuote(specialSource)}"`) &&
      noteFm.includes(`date: "${yamlQuote(specialDate)}"`),
    noteFm,
  );
  check(
    g,
    'composeRawSubtitleArchive frontmatter 含正确双引号转义的 source',
    rawFm.includes(`source: "${yamlQuote(specialSource)}"`),
    rawFm,
  );

  const py = findPythonWithPyYaml();
  check(g, '本机 PyYAML 可用（严格 YAML 往返解析前提）', Boolean(py), '未检测到 Python + PyYAML');
  if (py) {
    const parsedNote = parseYamlWithPyYaml(py.bin, noteFm);
    const parsedRaw = parseYamlWithPyYaml(py.bin, rawFm);
    const parsedLong = parseYamlWithPyYaml(py.bin, longFm);
    check(
      g,
      `PyYAML(${py.version}) 解析 composeNote frontmatter 精确还原 source 与 date`,
      parsedNote.source === specialSource && parsedNote.date === specialDate,
      JSON.stringify({ parsedNote, expectedSource: specialSource, expectedDate: specialDate }),
    );
    check(
      g,
      `PyYAML(${py.version}) 解析 composeRawSubtitleArchive frontmatter 精确还原 source`,
      parsedRaw.source === specialSource,
      JSON.stringify({ parsedRaw, expectedSource: specialSource }),
    );
    check(
      g,
      `PyYAML(${py.version}) 解析超长 URL（${longUrl.length} 字符）无截断无失真`,
      parsedLong.source === longUrl,
      JSON.stringify({ actualLen: parsedLong.source?.length, expectedLen: longUrl.length }),
    );
  }
}

// ============================================================
// 11. #4 If-None-Match: * 原子防同名覆盖 (src/lib/pipeline.ts + localRest.ts)
// ============================================================
{
  const g = '0.3.3#4-atomicIfNoneMatch';
  const conn = { baseUrl: 'http://127.0.0.1:27199', apiKey: 'unit-key' };
  const origFetch = globalThis.fetch;

  // 4a: GET 404 但首次 PUT 返回 412（外部抢先创建同名文件）→ 自动换名重试成功，不覆盖原路径
  try {
    const puts = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (method === 'GET') return new Response('', { status: 404 });
      if (method === 'PUT') {
        const hdrs = init.headers || {};
        const inm = hdrs['If-None-Match'] ?? hdrs['if-none-match'];
        puts.push({ url: String(url), inm, body: String(init.body ?? '') });
        if (puts.length === 1) {
          return new Response('Precondition Failed: file exists', { status: 412 });
        }
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected ${method}`);
    };
    const basePath = '11_Generate/冲突测试.md';
    const finalPath = await writeUniqueNote(conn, basePath, '# 测试内容\n');
    check(
      g,
      '412 冲突：PUT 携带 If-None-Match: * 并自动换带时间戳/序号的新文件名重试成功',
      puts.length === 2 &&
        puts[0].inm === '*' &&
        puts[1].inm === '*' &&
        finalPath !== basePath &&
        finalPath.startsWith('11_Generate/冲突测试-') &&
        finalPath.endsWith('.md') &&
        puts[0].url !== puts[1].url,
      JSON.stringify({ putsCount: puts.length, finalPath, inm0: puts[0]?.inm, inm1: puts[1]?.inm }),
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4b: 兼容旧版插件 500 file exists 同样触发换名重试
  try {
    const puts = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (method === 'GET') return new Response('', { status: 404 });
      if (method === 'PUT') {
        const hdrs = init.headers || {};
        puts.push({ url: String(url), inm: hdrs['If-None-Match'] ?? hdrs['if-none-match'] });
        if (puts.length === 1) {
          return new Response('file exists', { status: 500 });
        }
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected ${method}`);
    };
    const basePath = '11_Generate/旧插件冲突.md';
    const finalPath = await writeUniqueNote(conn, basePath, '# 旧插件测试\n');
    check(
      g,
      '500 file exists 冲突：同样识别为 RestConflictError 并换名重试成功',
      puts.length === 2 &&
        puts[0].inm === '*' &&
        finalPath !== basePath &&
        finalPath.startsWith('11_Generate/旧插件冲突-'),
      JSON.stringify({ putsCount: puts.length, finalPath }),
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4c: 非冲突错误（401 与网络错误）立即停止重试并抛出翻译后的中文提示
  installMockChrome({ getDelayMs: 2, setDelayMs: 2 });
  await chrome.storage.local.set({
    'ps.settings': {
      restPort: 27199,
      restApiKey: 'bad-key',
      noteDir: '11_Generate/',
      taskNotifications: false,
      archiveRawSubtitle: false,
    },
  });
  const sErr = await createSession({ title: '非冲突错误会话' });
  await appendMessage(sErr.id, {
    role: 'assistant',
    content: '',
    ts: 4000,
    mid: 'card_err',
    note: { title: '错误测试', body: '正文内容', status: 'draft' },
  });

  // 401
  try {
    let putCount = 0;
    globalThis.fetch = async (_url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (method === 'GET') return new Response('', { status: 404 });
      putCount++;
      return new Response('unauthorized', { status: 401 });
    };
    let caught401 = '';
    try {
      await saveNoteCard(sErr.id, 'card_err');
    } catch (e) {
      caught401 = e instanceof Error ? e.message : String(e);
    }
    check(
      g,
      '非冲突 401 错误立即停止重试（PUT=1）并抛出翻译后中文认证提示',
      putCount === 1 &&
        caught401.includes('认证失败（401）') &&
        caught401.includes('笔记内容已保留，可重试'),
      `putCount=${putCount} err=${caught401}`,
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // 网络错误
  try {
    let putCount = 0;
    globalThis.fetch = async (_url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (method === 'GET') return new Response('', { status: 404 });
      putCount++;
      throw new TypeError('Failed to fetch');
    };
    let caughtNet = '';
    try {
      await saveNoteCard(sErr.id, 'card_err');
    } catch (e) {
      caughtNet = e instanceof Error ? e.message : String(e);
    }
    check(
      g,
      '非冲突网络错误立即停止重试（PUT=1）并抛出翻译后中文离线提示',
      putCount === 1 &&
        caughtNet.includes('无法连接 Obsidian') &&
        caughtNet.includes('笔记内容已保留，可重试') &&
        !caughtNet.includes('Failed to fetch'),
      `putCount=${putCount} err=${caughtNet}`,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
}

// ============================================================
// 12. #5 同卡在途合并锁 & 写完后自然语言再次存入不拦截 (src/lib/pipeline.ts)
// ============================================================
{
  const g = '0.3.3#5-inFlightMergeLock';
  installMockChrome({ getDelayMs: 5, setDelayMs: 5 });
  await chrome.storage.local.set({
    'ps.settings': {
      restPort: 27199,
      restApiKey: 'unit-key',
      noteDir: '11_Generate/',
      taskNotifications: false,
      archiveRawSubtitle: false,
    },
  });

  const s = await createSession({ title: '合并锁测试会话' });
  await appendMessage(s.id, {
    role: 'assistant',
    content: '',
    ts: 5000,
    mid: 'card_lock',
    note: {
      title: '合并锁测试卡片',
      body: '卡片正文内容',
      status: 'draft',
      sourceUrl: 'https://example.com/lock',
      sourceType: 'web',
      date: '2026-12-02 19:10',
      tags: ['防重'],
    },
  });

  const vault = new Map();
  let putCalls = 0;
  let putGate = makeDeferred();
  let firstPutHit = makeDeferred();
  let shouldPausePut = true;
  const origFetch = globalThis.fetch;

  const extractRel = (urlStr) => {
    const u = new URL(urlStr);
    return decodeURIComponent(u.pathname.replace(/^\/vault\//, ''));
  };

  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const rel = extractRel(String(url));
    if (method === 'GET') {
      if (vault.has(rel)) return new Response(vault.get(rel), { status: 200 });
      return new Response('', { status: 404 });
    }
    if (method === 'PUT') {
      putCalls++;
      if (shouldPausePut) {
        firstPutHit.resolve();
        await putGate.promise;
      }
      const hdrs = init.headers || {};
      const inm = hdrs['If-None-Match'] ?? hdrs['if-none-match'];
      if (inm === '*' && vault.has(rel)) {
        return new Response('Precondition Failed: file exists', { status: 412 });
      }
      vault.set(rel, String(init.body ?? ''));
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected ${method}`);
  };

  try {
    // 5a: 并发 2 次 saveNoteCard(sid, mid) + 1 次 saveNoteCard(sid)（解析到同一默认卡）
    const p1 = saveNoteCard(s.id, 'card_lock');
    const p2 = saveNoteCard(s.id, 'card_lock');
    const p3 = saveNoteCard(s.id);
    await firstPutHit.promise;
    await sleep(30); // 给 p2/p3 充分时间走完 getSession 并进入合并判断
    putGate.resolve();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    check(
      g,
      '同卡 3 路并发（含缺省 mid）仅触发 1 次 PUT 且三者拿到完全相同 notePath',
      putCalls === 1 &&
        r1.notePath === r2.notePath &&
        r2.notePath === r3.notePath &&
        vault.size === 1,
      JSON.stringify({ putCalls, r1, r2, r3, vaultKeys: [...vault.keys()] }),
    );

    // 5b: 反序并发（缺省 mid 先发，显式 mid 后发）同样合并为 1 次 PUT
    putGate = makeDeferred();
    firstPutHit = makeDeferred();
    shouldPausePut = true;
    const putBeforeRev = putCalls;
    const q1 = saveNoteCard(s.id);
    const q2 = saveNoteCard(s.id, 'card_lock');
    await firstPutHit.promise;
    await sleep(30);
    putGate.resolve();
    const [qr1, qr2] = await Promise.all([q1, q2]);
    check(
      g,
      '反序并发（先缺省 mid 后显式 mid）同样合并为 1 次 PUT 且返回相同 notePath',
      putCalls === putBeforeRev + 1 && qr1.notePath === qr2.notePath && qr1.notePath !== r1.notePath,
      JSON.stringify({ putDelta: putCalls - putBeforeRev, qr1, qr2 }),
    );

    // 5c: 上述写入完成后，再次调用 saveNoteCard(sid)（模拟自然语言再次存入）→ 不拦截，生成新副本
    shouldPausePut = false;
    const putBeforeNext = putCalls;
    const rNext = await saveNoteCard(s.id);
    check(
      g,
      '写完后锁已释放：再次调用 saveNoteCard(sid) 不拦截，正常发出新 PUT 并生成带时间戳新文件',
      putCalls === putBeforeNext + 1 &&
        rNext.notePath !== r1.notePath &&
        rNext.notePath !== qr1.notePath &&
        vault.size === 3 &&
        vault.has(r1.notePath) &&
        vault.has(rNext.notePath),
      JSON.stringify({ putDelta: putCalls - putBeforeNext, rNext, vaultKeys: [...vault.keys()] }),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
}

// ============================================================
// 13. 0.3.4 P1-01 跨卡不误合并 (src/lib/pipeline.ts)
// ============================================================
{
  const g = '0.3.4#P1-01-crossCardNoMerge';
  installMockChrome({ getDelayMs: 5, setDelayMs: 5 });
  await chrome.storage.local.set({
    'ps.settings': {
      restPort: 27199,
      restApiKey: 'unit-key',
      noteDir: '11_Generate/',
      taskNotifications: false,
      archiveRawSubtitle: false,
    },
  });

  const s = await createSession({ title: '跨卡并发去重会话' });
  await appendMessage(s.id, {
    role: 'assistant',
    content: '',
    ts: 6000,
    mid: 'card_a',
    note: {
      title: '卡甲标题',
      body: '卡甲独家正文内容',
      status: 'draft',
      sourceUrl: 'https://example.com/a',
      sourceType: 'web',
      date: '2026-12-02 20:00',
      tags: ['甲标签'],
      editedAt: 6500, // 初始使卡甲成为默认目标（6500 > 6100）
    },
  });
  await appendMessage(s.id, {
    role: 'assistant',
    content: '',
    ts: 6100,
    mid: 'card_b',
    note: {
      title: '卡乙初始标题',
      body: '卡乙初始正文内容',
      status: 'draft',
      sourceUrl: 'https://example.com/b',
      sourceType: 'web',
      date: '2026-12-02 20:01',
      tags: ['乙标签'],
    },
  });

  const vault = new Map();
  const puts = [];
  const firstPutHit = makeDeferred();
  const secondPutHit = makeDeferred();
  const releaseAllPuts = makeDeferred();
  const origFetch = globalThis.fetch;

  const extractRel = (urlStr) => {
    const u = new URL(urlStr);
    return decodeURIComponent(u.pathname.replace(/^\/vault\//, ''));
  };

  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const rel = extractRel(String(url));
    if (method === 'GET') {
      if (vault.has(rel)) return new Response(vault.get(rel), { status: 200 });
      return new Response('', { status: 404 });
    }
    if (method === 'PUT') {
      const body = String(init.body ?? '');
      const idx = puts.length;
      puts.push({ rel, body });
      if (idx === 0) firstPutHit.resolve();
      if (idx === 1) secondPutHit.resolve();
      await releaseAllPuts.promise;
      const hdrs = init.headers || {};
      const inm = hdrs['If-None-Match'] ?? hdrs['if-none-match'];
      if (inm === '*' && vault.has(rel)) {
        return new Response('Precondition Failed: file exists', { status: 412 });
      }
      vault.set(rel, body);
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected ${method}`);
  };

  try {
    // 挂起缺省 mid 的 saveNoteCard(sid)（解析为卡甲）
    const pA = saveNoteCard(s.id);
    await firstPutHit.promise;

    // 挂起期间编辑卡乙，使卡乙成为新的默认目标（editedAt 远大于卡甲）
    await updateNoteCard(s.id, 'card_b', {
      title: '卡乙新版标题',
      body: '卡乙独家新版正文内容',
      editedAt: 9000,
    });

    // 再调一次缺省 mid 的 saveNoteCard(sid)（应解析为卡乙并独立发起第 2 次 PUT，绝不并入卡甲）
    const pB = saveNoteCard(s.id);
    const hit2 = await Promise.race([
      secondPutHit.promise.then(() => true),
      sleep(500).then(() => false),
    ]);
    releaseAllPuts.resolve();
    const [resA, resB] = await Promise.all([pA, pB]);

    check(
      g,
      '跨卡缺省 mid 并发触发 2 次独立 PUT（不把卡乙误并入卡甲在途锁）',
      hit2 && puts.length === 2,
      JSON.stringify({ hit2, putsCount: puts.length, rels: puts.map((p) => p.rel) }),
    );
    check(
      g,
      '两次 PUT 分别落盘卡甲内容与卡乙新版内容',
      puts[0]?.body.includes('卡甲标题') &&
        puts[0]?.body.includes('卡甲独家正文内容') &&
        !puts[0]?.body.includes('卡乙') &&
        puts[1]?.body.includes('卡乙新版标题') &&
        puts[1]?.body.includes('卡乙独家新版正文内容') &&
        !puts[1]?.body.includes('卡甲'),
      JSON.stringify({ put0: puts[0]?.body.slice(0, 120), put1: puts[1]?.body.slice(0, 120) }),
    );
    check(
      g,
      '两次返回值拿到各自不同的 notePath 且均写入测试库',
      Boolean(resA?.notePath) &&
        Boolean(resB?.notePath) &&
        resA.notePath !== resB.notePath &&
        vault.has(resA.notePath) &&
        vault.has(resB.notePath) &&
        vault.get(resA.notePath)?.includes('卡甲独家正文内容') &&
        vault.get(resB.notePath)?.includes('卡乙独家新版正文内容'),
      JSON.stringify({ resA, resB, vaultKeys: [...vault.keys()] }),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
}

// ============================================================
// 14. 0.3.4 P1-02 会话清理进锁复检 (src/lib/sessions.ts)
// ============================================================
{
  const g = '0.3.4#P1-02-sessionCleanupLockRecheck';

  // 14a: 新建会话清理屏障（createSession 读完旧会话快照后暂停，期间向原空会话 appendMessage）
  {
    let barrierArmed = false;
    const snapshotPaused = makeDeferred();
    const releaseCreate = makeDeferred();
    const { localStore } = installMockChrome({
      getDelayMs: 5,
      setDelayMs: 5,
      onAfterGet: async (keys) => {
        if (barrierArmed && Array.isArray(keys) && keys.some((k) => String(k).startsWith('ps.s.'))) {
          barrierArmed = false;
          snapshotPaused.resolve();
          await releaseCreate.promise;
        }
      },
    });

    const now = Date.now();
    const sRescued = {
      id: 's_empty_rescued',
      title: '原本为空但即将写入',
      createdAt: now - 5000,
      updatedAt: now - 5000,
      messages: [],
    };
    const sStillEmpty = {
      id: 's_empty_drop',
      title: '确实仍为空的旧会话',
      createdAt: now - 6000,
      updatedAt: now - 6000,
      messages: [],
    };
    await chrome.storage.local.set({
      'ps.sessions': [sRescued.id, sStillEmpty.id],
      ['ps.s.' + sRescued.id]: sRescued,
      ['ps.s.' + sStillEmpty.id]: sStillEmpty,
    });
    await setComposerDraft(sRescued.id, '救回会话的输入草稿');
    await setComposerDraft(sStillEmpty.id, '待删空会话的孤儿草稿');

    barrierArmed = true;
    const createP = createSession({ title: '新对话页', url: 'https://example.com/new' });
    await snapshotPaused.promise;

    // 屏障暂停期间，向原本为空的 sRescued 写入新消息
    await appendMessage(sRescued.id, {
      role: 'user',
      content: '竞态窗口刚写入的消息',
      ts: Date.now(),
      mid: 'm_rescued_1',
    });

    releaseCreate.resolve();
    const created = await createP;

    const afterRescued = await getSession(sRescued.id);
    const afterDropped = await getSession(sStillEmpty.id);
    check(
      g,
      'createSession 屏障：竞态期间写入消息的旧会话完好保留（含刚追加消息与草稿）',
      Boolean(created?.id) &&
        Boolean(afterRescued) &&
        afterRescued.messages.length === 1 &&
        afterRescued.messages[0]?.content === '竞态窗口刚写入的消息' &&
        localStore.has('ps.d.' + sRescued.id),
      JSON.stringify({
        rescuedExists: Boolean(afterRescued),
        msgCount: afterRescued?.messages.length,
        hasDraft: localStore.has('ps.d.' + sRescued.id),
      }),
    );
    check(
      g,
      'createSession 屏障：确实仍为空的旧会话被正常清理且 ps.d.<id> 草稿同步删除',
      afterDropped === null && !localStore.has('ps.d.' + sStillEmpty.id),
      JSON.stringify({
        droppedExists: Boolean(afterDropped),
        droppedDraftLeft: localStore.has('ps.d.' + sStillEmpty.id),
      }),
    );
  }

  // 14b: 过期清理屏障（pruneExpiredSessions(30) 读完过期快照后暂停，期间向该会话 updateNoteCard）
  {
    let barrierArmed = false;
    const snapshotPaused = makeDeferred();
    const releasePrune = makeDeferred();
    const { localStore } = installMockChrome({
      getDelayMs: 5,
      setDelayMs: 5,
      onAfterGet: async (keys) => {
        if (barrierArmed && Array.isArray(keys) && keys.some((k) => String(k).startsWith('ps.s.'))) {
          barrierArmed = false;
          snapshotPaused.resolve();
          await releasePrune.promise;
        }
      },
    });

    const oldTs = Date.now() - 45 * 24 * 60 * 60 * 1000;
    const sSavedByEdit = {
      id: 's_exp_rescued',
      title: '原本过期但即将编辑卡片',
      createdAt: oldTs,
      updatedAt: oldTs,
      messages: [
        {
          role: 'assistant',
          content: '',
          ts: oldTs,
          mid: 'card_exp',
          note: { title: '旧卡片标题', body: '旧正文', status: 'draft' },
        },
      ],
    };
    const sTrulyExpired = {
      id: 's_exp_drop',
      title: '确实仍过期的会话',
      createdAt: oldTs - 1000,
      updatedAt: oldTs - 1000,
      messages: [{ role: 'user', content: '很久以前的问题', ts: oldTs - 1000 }],
    };
    await chrome.storage.local.set({
      'ps.sessions': [sSavedByEdit.id, sTrulyExpired.id],
      ['ps.s.' + sSavedByEdit.id]: sSavedByEdit,
      ['ps.s.' + sTrulyExpired.id]: sTrulyExpired,
    });
    await setComposerDraft(sSavedByEdit.id, '救活过期会话的草稿');
    await setComposerDraft(sTrulyExpired.id, '过期会话待删草稿');

    barrierArmed = true;
    const pruneP = pruneExpiredSessions(30);
    await snapshotPaused.promise;

    // 屏障暂停期间编辑卡片，刷新 sSavedByEdit.updatedAt
    await updateNoteCard(sSavedByEdit.id, 'card_exp', {
      title: '竞态期间更新的新版卡片',
      body: '竞态期间的新版正文',
      editedAt: Date.now(),
    });

    releasePrune.resolve();
    const removed = await pruneP;

    const afterSaved = await getSession(sSavedByEdit.id);
    const afterExpired = await getSession(sTrulyExpired.id);
    const cardAfter = afterSaved?.messages.find((m) => m.mid === 'card_exp')?.note;
    check(
      g,
      'pruneExpiredSessions(30) 屏障：竞态期间 updateNoteCard 的会话与新版卡片完好保留',
      !removed.includes(sSavedByEdit.id) &&
        Boolean(afterSaved) &&
        cardAfter?.title === '竞态期间更新的新版卡片' &&
        cardAfter?.body === '竞态期间的新版正文' &&
        localStore.has('ps.d.' + sSavedByEdit.id),
      JSON.stringify({ removed, cardAfter, hasDraft: localStore.has('ps.d.' + sSavedByEdit.id) }),
    );
    check(
      g,
      'pruneExpiredSessions(30) 屏障：确实仍过期的会话被正常删除且 ps.d.<id> 草稿同步删除',
      removed.includes(sTrulyExpired.id) &&
        afterExpired === null &&
        !localStore.has('ps.d.' + sTrulyExpired.id),
      JSON.stringify({
        removed,
        expiredExists: Boolean(afterExpired),
        expiredDraftLeft: localStore.has('ps.d.' + sTrulyExpired.id),
      }),
    );
  }
}

// ============================================================
// 15. 0.3.4 YAML C1 控制字符清理 + 清空日期留空 (src/lib/pipeline.ts)
// ============================================================
{
  const g = '0.3.4#yamlC1AndEmptyDate';
  const c1Source = 'https://example.com/c1\u0081test\u0085nel\u009fend';
  const c1Date = '2026-12-02\u0081 21:00\u0085\u009f';
  const c1Title = '标题含\u0081C1\u0085控制符\u009f';

  const quotedSource = yamlQuote(c1Source);
  const quotedDate = yamlQuote(c1Date);
  check(
    g,
    'yamlQuote 清理全部 C1 控制字符（U+0081 / U+0085 / U+009F）',
    !/[\x7f-\x9f]/.test(quotedSource) && !/[\x7f-\x9f]/.test(quotedDate),
    JSON.stringify({ quotedSource, quotedDate }),
  );

  const noteC1Md = composeNote({
    title: c1Title,
    url: c1Source,
    sourceType: 'web',
    date: c1Date,
    body: '正文内容',
    tags: ['标签\u0085测试'],
    links: [],
  });
  const rawC1Md = composeRawSubtitleArchive({
    title: c1Title,
    url: c1Source,
    lang: 'zh-CN',
    text: '00:01 字幕正文',
  });

  const extractFm = (md) => {
    const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    return m ? m[1] : '';
  };
  const noteC1Fm = extractFm(noteC1Md);
  const rawC1Fm = extractFm(rawC1Md);

  const py = findPythonWithPyYaml();
  check(g, 'PyYAML 可用（用于 C1 控制字符 YAML 解析校验）', Boolean(py), '未检测到 PyYAML');
  if (py) {
    let parsedNote = null;
    let parsedRaw = null;
    let errMsg = '';
    try {
      parsedNote = parseYamlWithPyYaml(py.bin, noteC1Fm);
      parsedRaw = parseYamlWithPyYaml(py.bin, rawC1Fm);
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    check(
      g,
      `PyYAML(${py.version}) 解析含 C1 控制字符的 composeNote 与 composeRawSubtitleArchive 零报错`,
      !errMsg &&
        Boolean(parsedNote) &&
        Boolean(parsedRaw) &&
        !/[\x7f-\x9f]/.test(String(parsedNote.source ?? '')) &&
        !/[\x7f-\x9f]/.test(String(parsedNote.date ?? '')) &&
        !/[\x7f-\x9f]/.test(String(parsedRaw.source ?? '')),
      errMsg || JSON.stringify({ parsedNote, parsedRaw }),
    );
  }

  // 清空日期留空（date: ''）vs 老卡片缺省（date: undefined）
  installMockChrome({ getDelayMs: 3, setDelayMs: 3 });
  await chrome.storage.local.set({
    'ps.settings': {
      restPort: 27199,
      restApiKey: 'unit-key',
      noteDir: '11_Generate/',
      taskNotifications: false,
      archiveRawSubtitle: false,
    },
  });
  const sDate = await createSession({ title: '日期语义测试会话' });
  await appendMessage(sDate.id, {
    role: 'assistant',
    content: '',
    ts: 7000,
    mid: 'card_empty_date',
    note: {
      title: '清空日期卡片',
      body: '显式留空日期的正文',
      status: 'draft',
      sourceUrl: 'https://example.com/empty-date',
      sourceType: 'web',
      date: '',
      tags: ['日期测试'],
    },
  });
  await appendMessage(sDate.id, {
    role: 'assistant',
    content: '',
    ts: 7100,
    mid: 'card_undef_date',
    note: {
      title: '老卡片无日期字段',
      body: 'undefined 日期自动补当天',
      status: 'draft',
      sourceUrl: 'https://example.com/undef-date',
      sourceType: 'web',
      tags: [],
    },
  });

  const written = new Map();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const rel = decodeURIComponent(new URL(String(url)).pathname.replace(/^\/vault\//, ''));
    if (method === 'GET') {
      return written.has(rel) ? new Response(written.get(rel), { status: 200 }) : new Response('', { status: 404 });
    }
    if (method === 'PUT') {
      written.set(rel, String(init.body ?? ''));
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected ${method}`);
  };

  try {
    const rEmpty = await saveNoteCard(sDate.id, 'card_empty_date');
    const mdEmpty = written.get(rEmpty.notePath) ?? '';
    const afterEmpty = (await getSession(sDate.id))?.messages.find((m) => m.mid === 'card_empty_date')?.note;
    let emptyDateParsed = null;
    if (py) emptyDateParsed = parseYamlWithPyYaml(py.bin, extractFm(mdEmpty));

    check(
      g,
      'date: "" 卡片存入后落盘含 date: "" 且回写卡片 date === ""（不回填当天时间）',
      mdEmpty.includes('date: ""') &&
        afterEmpty?.date === '' &&
        (!py || emptyDateParsed?.date === ''),
      JSON.stringify({ fm: extractFm(mdEmpty), cardDate: afterEmpty?.date, parsed: emptyDateParsed }),
    );

    const rUndef = await saveNoteCard(sDate.id, 'card_undef_date');
    const mdUndef = written.get(rUndef.notePath) ?? '';
    const afterUndef = (await getSession(sDate.id))?.messages.find((m) => m.mid === 'card_undef_date')?.note;
    const dateRe = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
    check(
      g,
      '对照：date: undefined 老卡片存入时仍自动补全当天时间',
      /date: "\d{4}-\d{2}-\d{2} \d{2}:\d{2}"/.test(mdUndef) &&
        typeof afterUndef?.date === 'string' &&
        dateRe.test(afterUndef.date),
      JSON.stringify({ fm: extractFm(mdUndef), cardDate: afterUndef?.date }),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
}

// ============================================================
// 16. 0.3.4 按会话草稿存储 (src/shared/drafts.ts + sessions.ts)
// ============================================================
{
  const g = '0.3.4#sessionDrafts';
  const { localStore } = installMockChrome({ getDelayMs: 15, setDelayMs: 15 });

  const sid = 's_draft_test_1';
  const sampleNoteEdit = {
    mid: 'm_card_1',
    noteKey: 'm:m_card_1',
    draft: {
      title: '未保存标题草稿',
      body: '未保存正文草稿内容',
      sourceUrl: 'https://example.com/draft',
      sourceType: 'web',
      date: '2026-12-02 21:30',
      tags: '标签1, 标签2',
    },
  };

  // 同会话并发写入 composer 与 noteEdit，互不覆盖
  await Promise.all([
    setComposerDraft(sid, '输入框未发送草稿'),
    setNoteEditDraft(sid, sampleNoteEdit),
  ]);
  const both = await getSessionDraft(sid);
  check(
    g,
    '同会话并发 setComposerDraft 与 setNoteEditDraft 互不覆盖',
    both?.composer === '输入框未发送草稿' &&
      both?.noteEdit?.mid === 'm_card_1' &&
      both?.noteEdit?.noteKey === 'm:m_card_1' &&
      both?.noteEdit?.draft?.title === '未保存标题草稿' &&
      both?.noteEdit?.draft?.body === '未保存正文草稿内容',
    JSON.stringify(both),
  );

  // 清空 composer → noteEdit 保留
  await setComposerDraft(sid, '');
  const onlyNote = await getSessionDraft(sid);
  check(
    g,
    '清空 composer 后 noteEdit 完好保留且键仍在',
    onlyNote?.composer === undefined &&
      onlyNote?.noteEdit?.draft?.title === '未保存标题草稿' &&
      localStore.has('ps.d.' + sid),
    JSON.stringify(onlyNote),
  );

  // 恢复 composer 后清空 noteEdit → composer 保留
  await setComposerDraft(sid, '恢复后的输入框草稿');
  await setNoteEditDraft(sid, null);
  const onlyComposer = await getSessionDraft(sid);
  check(
    g,
    '清空 noteEdit 后 composer 完好保留且键仍在',
    onlyComposer?.composer === '恢复后的输入框草稿' &&
      onlyComposer?.noteEdit === undefined &&
      localStore.has('ps.d.' + sid),
    JSON.stringify(onlyComposer),
  );

  // 两项均空时自动删除 ps.d.<sid> 键
  await setComposerDraft(sid, '');
  const emptyAfter = await getSessionDraft(sid);
  check(
    g,
    '两项均空时自动删除 ps.d.<sid> 存储键并返回 null',
    emptyAfter === null && !localStore.has('ps.d.' + sid),
    JSON.stringify({ emptyAfter, keyExists: localStore.has('ps.d.' + sid) }),
  );

  // deleteSession 顺手清理 ps.d.<sid>
  const sDel = await createSession({ title: '待删草稿会话' });
  await Promise.all([
    setComposerDraft(sDel.id, '待删会话输入草稿'),
    setNoteEditDraft(sDel.id, sampleNoteEdit),
  ]);
  const existedBeforeDel = localStore.has('ps.d.' + sDel.id);
  await deleteSession(sDel.id);
  const draftAfterDel = await getSessionDraft(sDel.id);
  check(
    g,
    'deleteSession 顺手清理 ps.d.<sid> 孤儿草稿键',
    existedBeforeDel && !localStore.has('ps.d.' + sDel.id) && draftAfterDel === null,
    JSON.stringify({ existedBeforeDel, keyExistsAfter: localStore.has('ps.d.' + sDel.id), draftAfterDel }),
  );

  // 显式 deleteSessionDraft 同样删除键
  await setComposerDraft('s_manual_del', '测试手动删除');
  await deleteSessionDraft('s_manual_del');
  check(
    g,
    'deleteSessionDraft 显式删除指定会话草稿键',
    !localStore.has('ps.d.s_manual_del') && (await getSessionDraft('s_manual_del')) === null,
  );
}

// ============================================================
// 输出统计与 JSON 产物
// ============================================================
const byGroup = {};
for (const r of results) {
  if (!byGroup[r.group]) byGroup[r.group] = { total: 0, pass: 0, fail: 0 };
  byGroup[r.group].total++;
  if (r.ok) byGroup[r.group].pass++;
  else byGroup[r.group].fail++;
}

const summary = {
  suite: 'note-card-unit',
  timestamp: new Date().toISOString(),
  total: pass + fail,
  pass,
  fail,
  byGroup,
  cases: results,
};
fs.writeFileSync(RESULT_PATH, JSON.stringify(summary, null, 2), 'utf8');
console.log(`\nSUMMARY: total=${summary.total} pass=${pass} fail=${fail}`);
console.log(`JSON written to ${RESULT_PATH}`);
process.exit(fail > 0 ? 1 : 0);
