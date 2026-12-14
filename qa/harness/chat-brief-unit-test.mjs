// 长文分流单测（R4/R5/G）：buildLlmMessages 的三种形态——短文带全文（含页面简介前缀）、
// 长文只带简介、选区提问不带正文块、目录行长文标记、预算回退。纯 Node + 真实模块打包。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..', '..');
const rootNorm = root.replace(/\\/g, '/');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'background', 'chat.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'chat-brief-unit-test.mjs'))
) {
  throw new Error(`项目根解析错误：${rootNorm}（应在项目检出目录的 qa/harness 下运行本套件）`);
}

// chat.ts 顶层无副作用，但依赖链在 Node 里以浏览器平台打包；无 SW 调用路径
const saved = new Map();
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        const list = keys == null ? [...saved.keys()] : typeof keys === 'string' ? [keys] : keys;
        return Object.fromEntries(list.filter((key) => saved.has(key)).map((key) => [key, structuredClone(saved.get(key))]));
      },
      async set(values) {
        for (const [key, value] of Object.entries(values)) saved.set(key, structuredClone(value));
      },
      async remove(keys) {
        for (const key of typeof keys === 'string' ? [keys] : keys) saved.delete(key);
      },
    },
  },
  runtime: { sendMessage: async () => ({ ok: true, result: null }) },
};

const bundle = await build({
  stdin: {
    contents: `export { buildLlmMessages } from './src/background/chat';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const { buildLlmMessages } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

const URL_A = 'https://example.com/article';
const KEY_A = 'https://example.com/article';
const SHORT_BODY = `短文正文 START-MARK ${'乙'.repeat(5000)} END-MARK`;
const LONG_SECTIONS = ['方法与材料', '核心论点展开', '结论与讨论'];
const longParas = [];
for (let i = 0; i < LONG_SECTIONS.length; i++) {
  longParas.push(LONG_SECTIONS[i]);
  for (let j = 0; j < 100; j++) {
    longParas.push(`第${i + 1}章第${j + 1}段：${'内容填充'.repeat(18)}${i === 2 && j === 10 ? ' DEEP-SENTINEL ' : ''}`);
  }
}
const LONG_BODY = longParas.join('\n\n');
const longOutline = LONG_SECTIONS.map((title, i) => ({
  level: 2, title,
  start: LONG_BODY.indexOf(title),
  end: i + 1 < LONG_SECTIONS.length ? LONG_BODY.indexOf(LONG_SECTIONS[i + 1]) : LONG_BODY.length,
}));
const recordLong = {
  url: URL_A, key: KEY_A, title: '长文文章', text: LONG_BODY, chars: LONG_BODY.length, truncated: false, capturedAt: 1,
  outline: longOutline,
  lead: '页面自带的导语内容，不在正文文本中出现即可生效。',
  leadSource: 'jsonld',
  leadInBody: false,
};
const recordShort = {
  url: URL_A, key: KEY_A, title: '短文文章', text: SHORT_BODY, chars: SHORT_BODY.length, truncated: false, capturedAt: 1,
  lead: '短文页面的自带导语。',
  leadSource: 'dom',
  leadInBody: false,
};
const recordShortInBody = { ...recordShort, lead: SHORT_BODY.slice(0, 40), leadSource: 'meta', leadInBody: true };

const pageStamp = (textLen) => ({ title: '文章', url: URL_A, mode: 'page', chars: textLen, truncated: false, text: '' });
const selectionStamp = { title: '文章', url: URL_A, mode: 'selection', chars: 20, truncated: false, text: '用户框选的一段文字' };
const assistant = (content, ts) => ({ role: 'assistant', content, ts });
const question = (content, ts, stamp) => ({ role: 'user', content, ts, stamp });

/** 简化预算：整个请求序列化后 ≤ limit 即通过（模拟 fitsLlmRequest） */
const fitsByLimit = (limit) => (messages) => JSON.stringify(messages).length <= limit;
const sys = (messages) => messages.find((m) => m.role === 'system')?.content ?? '';

// ---------- 1. 短文带全文 + 页面简介前缀 ----------
{
  const session = { messages: [question('总结这个页面', 200, pageStamp(SHORT_BODY.length))] };
  const msgs = buildLlmMessages(session, { fits: fitsByLimit(Number.MAX_SAFE_INTEGER), pageStore: { [KEY_A]: recordShort } });
  const s = sys(msgs);
  rec('short-full-text-with-lead-prefix',
    s.includes('【页面简介】短文页面的自带导语。') && s.includes('【当前页面正文｜短文文章】') && s.includes('START-MARK') && s.includes('END-MARK'),
    JSON.stringify({ hasLead: s.includes('【页面简介】'), hasBody: s.includes('START-MARK') }));
}

// ---------- 2. leadInBody=true 不加前缀 ----------
{
  const session = { messages: [question('总结这个页面', 200, pageStamp(SHORT_BODY.length))] };
  const msgs = buildLlmMessages(session, { fits: fitsByLimit(Number.MAX_SAFE_INTEGER), pageStore: { [KEY_A]: recordShortInBody } });
  const s = sys(msgs);
  rec('short-no-lead-prefix-when-in-body', !s.includes('【页面简介】') && s.includes('START-MARK'), JSON.stringify({ hasPrefix: s.includes('【页面简介】') }));
}

// ---------- 3. 长文只带简介：目录/导语/开头在，正文深处不在 ----------
{
  const session = { messages: [question('总结这个页面', 200, pageStamp(LONG_BODY.length))] };
  const msgs = buildLlmMessages(session, { fits: fitsByLimit(Number.MAX_SAFE_INTEGER), pageStore: { [KEY_A]: recordLong } });
  const s = sys(msgs);
  rec('long-brief-instead-of-full-text',
    s.includes('【当前页面简介｜长文文章】') && s.includes('页面导语（网站结构化描述）') && s.includes('章节目录：')
      && s.includes('共 3 章') && s.includes('正文开头：') && s.includes('chapter=章号')
      && s.includes('DEEP-SENTINEL') === false && s.includes('read_chat_reference'),
    JSON.stringify({ hasBrief: s.includes('【当前页面简介'), deep: s.includes('DEEP-SENTINEL'), len: s.length }));
}

// ---------- 4. 目录行长文标记 ----------
{
  const session = { messages: [question('总结这个页面', 200, pageStamp(LONG_BODY.length))] };
  const msgs = buildLlmMessages(session, { fits: fitsByLimit(Number.MAX_SAFE_INTEGER), pageStore: { [KEY_A]: recordLong } });
  const s = sys(msgs);
  rec('catalog-long-row-marked',
    s.includes('页面 1｜长文文章｜https://example.com/article｜长文') && s.includes('共 3 章（chapter= 按章读取）'),
    JSON.stringify({ ok: s.includes('chapter= 按章读取') }));
}

// ---------- 5. 选区提问：不带正文块，目录保留页面行（选区条目与页面条目分列）；选区文字随问题走 ----------
{
  const session = { messages: [question('针对选区提问', 200, selectionStamp)] };
  const msgs = buildLlmMessages(session, { fits: fitsByLimit(Number.MAX_SAFE_INTEGER), pageStore: { [KEY_A]: recordLong } });
  const s = sys(msgs);
  const lastUser = msgs[msgs.length - 1];
  rec('selection-question-no-body-block',
    !s.includes('【当前页面正文') && !s.includes('【当前页面简介') && s.includes('页面 1｜文章') && s.includes('页面 2｜长文文章')
      && lastUser.role === 'user' && lastUser.content.includes('【用户在页面选中的文字】'),
    JSON.stringify({ bodyBlock: s.includes('【当前页面正文'), catalogSel: s.includes('页面 1｜文章'), catalogPage: s.includes('页面 2｜长文文章'), selectionInUser: lastUser.content.includes('【用户在页面选中的文字】') }));
}

// ---------- 6. 预算回退：长文简介放不下 → 仅目录；短文放不下 → 退简介 ----------
{
  const longSession = { messages: [question('总结这个页面', 200, pageStamp(LONG_BODY.length))] };
  // 基线长度 = minimal 请求（系统提示+最新一轮）的序列化长度；限额在其上留出目录量级
  const bareLong = JSON.stringify(buildLlmMessages(longSession, { minimal: true })).length;
  const tightLong = buildLlmMessages(longSession, { fits: fitsByLimit(bareLong + 200), pageStore: { [KEY_A]: recordLong } });
  const tightLongSys = sys(tightLong);
  const shortSession = { messages: [question('总结这个页面', 200, pageStamp(SHORT_BODY.length))] };
  const bareShort = JSON.stringify(buildLlmMessages(shortSession, { minimal: true })).length;
  // 限额在基线之上允许目录+简介（约 0.9k），装不下全文（约 5.2k）：短文全文退成简介
  const tightShort = buildLlmMessages(shortSession, { fits: fitsByLimit(bareShort + 900), pageStore: { [KEY_A]: recordShort } });
  const tightShortSys = sys(tightShort);
  rec('budget-fallback-long-and-short',
    !tightLongSys.includes('【当前页面简介') && tightLongSys.includes('页面 1｜长文文章')
      && !tightShortSys.includes('END-MARK') && tightShortSys.includes('【当前页面简介'),
    JSON.stringify({ longBrief: tightLongSys.includes('【当前页面简介'), longCatalog: tightLongSys.includes('页面 1｜长文文章'), shortFallback: tightShortSys.includes('【当前页面简介'), shortFullTail: tightShortSys.includes('END-MARK') }));
}

// ---------- 7. 旧会话回退（无 pageStore）：stamp.text 照旧带全文（R9） ----------
{
  const legacyStamp = { title: '旧页面', url: URL_A, mode: 'page', chars: SHORT_BODY.length, truncated: false, text: SHORT_BODY };
  const session = { messages: [question('总结这个页面', 200, legacyStamp)] };
  const msgs = buildLlmMessages(session, { fits: fitsByLimit(Number.MAX_SAFE_INTEGER) });
  const s = sys(msgs);
  rec('legacy-stamp-text-still-carried', s.includes('START-MARK') && s.includes('END-MARK'), JSON.stringify({ hasBody: s.includes('START-MARK') }));
}

const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== chat-brief-unit: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
