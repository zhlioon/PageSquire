// 会话页面记录读写单测（R2）：组合写入原子性、同文本零重写、删除级联清理 ps.pages.<id>。
// 纯 Node + chrome.storage.local 内存 mock，不经浏览器、不经 SW 代理。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..', '..');
const rootNorm = root.replace(/\\/g, '/');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'lib', 'sessions.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'sessions-pages-unit-test.mjs'))
) {
  throw new Error(`项目根解析错误：${rootNorm}（应在项目检出目录的 qa/harness 下运行本套件）`);
}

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
};

const bundle = await build({
  stdin: {
    contents: `export {
      createSession, appendUserMessageWithPageSource, deleteSession,
      deleteSessionIfExpired,
    } from './src/lib/sessions';
export { getPageSources, deletePageSources, getSessionRecord } from './src/shared/storage';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const {
  createSession, appendUserMessageWithPageSource, deleteSession,
  deleteSessionIfExpired, getSessionRecord, getPageSources,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

const URL_A = 'https://example.com/article';
const KEY_A = 'https://example.com/article';
const BODY_V1 = `第一版正文 ${'甲'.repeat(200)}`;
const BODY_V2 = `第二版正文 ${'乙'.repeat(200)}`;
const makeRecord = (text, capturedAt) => ({
  url: URL_A, key: KEY_A, title: '文章页', text, chars: text.length, truncated: false, capturedAt,
});
const makeMsg = (text, ts) => ({
  role: 'user', content: '问题', ts,
  stamp: { title: '文章页', url: URL_A, mode: 'page', chars: text.length, truncated: false, text: '' },
});

const session = await createSession({ title: '测试会话', url: URL_A, text: '', mode: 'page', chars: 0, truncated: false });

// ---------- 1. 组合写入：消息 + 页面记录一次落盘 ----------
{
  const updated = await appendUserMessageWithPageSource(session.id, makeMsg(BODY_V1, 100), makeRecord(BODY_V1, 100));
  const stored = await getSessionRecord(session.id);
  const pages = await getPageSources(session.id);
  rec('combined-write-message-and-record',
    !!updated && updated.messages.length === 1
      && updated.messages[0].stamp.text === ''
      && updated.messages[0].stamp.chars === BODY_V1.length
      && stored.messages.length === 1
      && !!pages[KEY_A] && pages[KEY_A].text === BODY_V1,
    JSON.stringify({ msgCount: stored?.messages.length, stampText: stored?.messages[0]?.stamp?.text, recLen: pages[KEY_A]?.text.length }));
}

// ---------- 2. 同文本追问：复用旧记录（零内容改写），消息照常追加 ----------
{
  const before = await getPageSources(session.id);
  await appendUserMessageWithPageSource(session.id, makeMsg(BODY_V1, 200), makeRecord(BODY_V1, 200));
  const after = await getPageSources(session.id);
  const stored = await getSessionRecord(session.id);
  rec('same-text-reuses-record',
    stored.messages.length === 2
      && after[KEY_A].capturedAt === before[KEY_A].capturedAt
      && after[KEY_A].text === BODY_V1,
    JSON.stringify({ msgCount: stored.messages.length, capturedAtBefore: before[KEY_A].capturedAt, capturedAtAfter: after[KEY_A].capturedAt }));
}

// ---------- 3. 正文变化：记录被替换 ----------
{
  await appendUserMessageWithPageSource(session.id, makeMsg(BODY_V2, 300), makeRecord(BODY_V2, 300));
  const after = await getPageSources(session.id);
  rec('changed-body-replaces-record',
    after[KEY_A].text === BODY_V2 && after[KEY_A].capturedAt === 300,
    JSON.stringify({ textHead: after[KEY_A].text.slice(0, 6), capturedAt: after[KEY_A].capturedAt }));
}

// ---------- 4. 删除会话级联清理页面记录 ----------
{
  await deleteSession(session.id);
  const pages = await getPageSources(session.id);
  const stored = await getSessionRecord(session.id);
  rec('delete-session-cascades-pages',
    stored === null && Object.keys(pages).length === 0,
    JSON.stringify({ sessionGone: stored === null, pagesKeys: Object.keys(pages).length }));
}

// ---------- 5. 过期清理级联清理页面记录 ----------
{
  const s2 = await createSession({ title: '过期会话', url: URL_A, text: '', mode: 'page', chars: 0, truncated: false });
  await appendUserMessageWithPageSource(s2.id, makeMsg(BODY_V1, 100), makeRecord(BODY_V1, 100));
  // 把 updatedAt 拨回过期时点（模拟 31 天前）
  const raw = structuredClone(saved.get(`ps.s.${s2.id}`));
  raw.updatedAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
  saved.set(`ps.s.${s2.id}`, raw);
  const removed = await deleteSessionIfExpired(s2.id, Date.now() - 30 * 24 * 60 * 60 * 1000);
  const pages = await getPageSources(s2.id);
  rec('expire-cleanup-cascades-pages',
    removed === true && Object.keys(pages).length === 0,
    JSON.stringify({ removed, pagesKeys: Object.keys(pages).length }));
}

// ---------- 6. 会话不存在：组合写返回 null，不产生孤儿记录键 ----------
{
  const r = await appendUserMessageWithPageSource('ps.s.missing', makeMsg(BODY_V1, 1), makeRecord(BODY_V1, 1));
  const orphan = [...saved.keys()].filter((k) => k.startsWith('ps.pages.'));
  rec('missing-session-no-orphan',
    r === null && orphan.length === 0,
    JSON.stringify({ returnedNull: r === null, orphanKeys: orphan.length }));
}

const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== sessions-pages-unit: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
