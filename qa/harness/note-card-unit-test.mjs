// 统一笔记卡片 R2 白盒单元测试（独立 QA 编写，不改产品代码）
// 使用项目内置 esbuild 将目标 TS 模块打包到 qa/tmp/note-card-unit/ 后由 Node 直接执行
// 运行：node qa/harness/note-card-unit-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT_DIR = path.join(ROOT, 'qa', 'tmp', 'note-card-unit');
const RESULT_PATH = path.join(ROOT, 'qa', 'shots', 'note-card-unit-results.json');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });

const require = createRequire(path.join(ROOT, 'package.json'));
const esbuild = require('esbuild');

// 打包 4 个目标 TS 模块（ESM + browser 平台，跳过 chrome 全局依赖）
async function bundleModule(relEntry, outName) {
  const outfile = path.join(OUT_DIR, outName);
  await esbuild.build({
    entryPoints: [path.join(ROOT, relEntry)],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
  });
  return import(pathToFileURL(outfile).href + `?t=${Date.now()}`);
}

const pipelineMod = await bundleModule('src/lib/pipeline.ts', 'pipeline.bundle.mjs');
const sessionsMod = await bundleModule('src/lib/sessions.ts', 'sessions.bundle.mjs');
const localRestMod = await bundleModule('src/lib/localRest.ts', 'localRest.bundle.mjs');
const chatMod = await bundleModule('src/background/chat.ts', 'chat.bundle.mjs');

const { normalizeNoteTags, stripDuplicateH1, composeNote } = pipelineMod;
const { findDefaultNoteCard } = sessionsMod;
const { translateRestError } = localRestMod;
const { buildLlmMessages, composeNoteTurnText, SEARCH_UNAVAILABLE_NOTICE } = chatMod;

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
      full.includes('source: https://example.com/post') &&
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
    'title 与 tags 含引号/换行/超长截断的 YAML 安全转义（限长 40）',
    titleLine === `title: "${'A'.repeat(40)}"` && tagLine === `  - "${'T'.repeat(40)}"`,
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
