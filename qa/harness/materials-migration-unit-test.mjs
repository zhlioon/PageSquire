// 路C 材料搬家与孤儿清理单测：三种旧数据齐全的旧会话 → migrateSessionMaterials 一轮搬完
// （独立键齐全、会话记录剥净、消息 output 置空且 queries 已补）；标记后不再遍历（幂等）；
// 独立键已存在不覆盖；中途清标记重跑不丢数据；sweepOrphans 连带删材料孤儿键、保留有
// 会话记录的，getKeys 缺失时跳过不报错。纯 Node + chrome.storage.local 内存 mock。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..', '..');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'shared', 'storage.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'materials-migration-unit-test.mjs'))
) {
  throw new Error(`项目根解析错误：${root.replace(/\\/g, '/')}（应在项目检出目录的 qa/harness 下运行本套件）`);
}

const saved = new Map();
const storageLocal = {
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
};
// getKeys 缺失（旧内核）用「属性不存在」模拟：用例里经 setGetKeysAvailable 切换
Object.defineProperties(storageLocal, {
  getKeys: {
    value: () => [...saved.keys()],
    configurable: true,
  },
});
function setGetKeysAvailable(available) {
  if (available) {
    Object.defineProperty(storageLocal, 'getKeys', { value: () => [...saved.keys()], configurable: true });
  } else {
    delete storageLocal.getKeys;
  }
}
globalThis.chrome = {
  storage: {
    local: storageLocal,
  },
};

const bundle = await build({
  stdin: {
    contents: `export {
      migrateSessionMaterials, sweepOrphans, getSessionRecord,
      getSubtitleSource, getSessionFeedback, getSessionMaterials, getSearchOutputs,
    } from './src/shared/storage';
export { KEYS } from './src/shared/constants';`,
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
  migrateSessionMaterials, sweepOrphans, getSessionRecord,
  getSubtitleSource, getSessionFeedback, getSessionMaterials, getSearchOutputs,
  KEYS,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

const makeSub = (fetchedAt, title) => ({
  url: 'https://www.bilibili.com/video/BVold', bvid: 'BVold', cid: 1, page: 1, title,
  lang: '中文', text: `[00:00] ${title}`, lines: 1, chars: 12, truncated: false, fetchedAt,
});
const makeSnapshot = (key, fetchedAt) => ({
  key, kind: 'comments', title: '旧快照', url: 'https://www.bilibili.com/video/BVold', bvid: 'BVold',
  aid: 9, cid: 9, page: 1, fetchedAt, requestedCount: 100, readCount: 2, scannedCount: 2, matchedCount: 2,
  sampled: false, truncated: false, complete: true, coverage: '覆盖', warnings: [],
  records: [{ id: 'r1', text: '原文一' }, { id: 'r2', text: '原文二' }],
});
/** 三种旧数据都有的旧会话记录（路C 升级前的形状） */
const legacySession = (id, withSearch) => ({
  id,
  title: `旧会话 ${id}`,
  createdAt: 1,
  updatedAt: 2,
  messages: [
    { role: 'user', content: '旧问题', ts: 10 },
    {
      role: 'assistant', content: '旧回答', ts: 11, mid: `${id}-m1`,
      ...(withSearch ? {
        search: {
          provider: 'https://legacy.invalid', model: 'legacy', searched: true,
          sources: [{ url: 'https://example.org/a', title: '来源A' }],
          citations: [],
          output: [
            { type: 'web_search_call', id: 'ws1', status: 'completed', action: { type: 'search', query: '旧搜索词甲' } },
            { type: 'reasoning', id: 'r1', content: [{ type: 'reasoning_text', text: '旧思考过程' }] },
          ],
        },
      } : {}),
    },
  ],
  subtitleSource: makeSub(50, `${id}字幕`),
  videoFeedback: [makeSnapshot(`comments:9:mixed`, 60)],
});

// ---------- 1. 三种旧数据都有的旧会话 → 一轮搬完 ----------
saved.clear();
saved.set('ps.sessions', ['m1', 'm2']);
saved.set('ps.s.m1', legacySession('m1', true));
saved.set('ps.s.m2', legacySession('m2', false));
const migrated = await migrateSessionMaterials();
{
  const stored = await getSessionRecord('m1');
  const sub = await getSubtitleSource('m1');
  const fb = await getSessionFeedback('m1');
  const srch = await getSearchOutputs('m1');
  const msg = stored.messages[1];
  rec('migrate-moves-all-three-kinds',
    migrated === true
      && !!saved.get('ps.sub.m1') && sub?.fetchedAt === 50
      && Array.isArray(saved.get('ps.fb.m1')) && fb.length === 1 && fb[0].fetchedAt === 60
      && !!srch['m1-m1'] && srch['m1-m1'].length === 2,
    JSON.stringify({ migrated, subAt: sub?.fetchedAt, fbLen: fb.length, srchMids: Object.keys(srch) }));
  rec('migrate-strips-record-and-fills-queries',
    stored.subtitleSource === undefined && stored.videoFeedback === undefined
      && Array.isArray(msg.search.output) && msg.search.output.length === 0
      && Array.isArray(msg.search.queries) && msg.search.queries.includes('旧搜索词甲'),
    JSON.stringify({ inlineSub: stored.subtitleSource !== undefined, inlineFb: stored.videoFeedback !== undefined, outLen: msg.search.output.length, queries: msg.search.queries }));
  // 会话记录与独立键同批写入：标记键也在
  rec('migrate-flag-set', saved.get(KEYS.materialsMigrated) === true,
    JSON.stringify({ flag: saved.get(KEYS.materialsMigrated) }));
}

// ---------- 2. 标记后不再遍历；清标记重跑幂等不丢数据 ----------
{
  const again = await migrateSessionMaterials();
  const fb = await getSessionFeedback('m1');
  rec('migrate-flag-skips-rerun', again === false && fb.length === 1,
    JSON.stringify({ again }));
  // 手动清标记重跑：数据已搬 → 独立键不被覆盖、记录不再变化
  saved.delete(KEYS.materialsMigrated);
  const before = structuredClone(saved.get('ps.fb.m1'));
  const rerun = await migrateSessionMaterials();
  const fbAfter = saved.get('ps.fb.m1');
  const storedAfter = await getSessionRecord('m1');
  rec('migrate-rerun-idempotent',
    rerun === true
      && JSON.stringify(fbAfter) === JSON.stringify(before)
      && storedAfter.messages[1].search.output.length === 0,
    JSON.stringify({ rerun, fbUnchanged: JSON.stringify(fbAfter) === JSON.stringify(before) }));
  // 恢复标记（后续用例从干净状态开始）
  saved.set(KEYS.materialsMigrated, true);
}

// ---------- 3. 独立键已存在：旧内联数据不覆盖 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['m3']);
  const legacy = legacySession('m3', false);
  saved.set('ps.s.m3', legacy);
  saved.set('ps.sub.m3', makeSub(999, '已有独立键'));
  saved.set('ps.fb.m3', [makeSnapshot('danmaku:9', 888)]);
  saved.delete(KEYS.materialsMigrated);
  await migrateSessionMaterials();
  const sub = await getSubtitleSource('m3');
  const fb = await getSessionFeedback('m3');
  const stored = await getSessionRecord('m3');
  rec('migrate-never-overwrites-existing-keys',
    sub?.fetchedAt === 999 && sub?.title === '已有独立键'
      && fb.length === 1 && fb[0].fetchedAt === 888
      && stored.subtitleSource === undefined && stored.videoFeedback === undefined,
    JSON.stringify({ subAt: sub?.fetchedAt, fbAt: fb[0]?.fetchedAt, stripped: stored.subtitleSource === undefined && stored.videoFeedback === undefined }));
  saved.set(KEYS.materialsMigrated, true);
}

// ---------- 4. 搬家没轮到（回落读取）依然可用 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['m4']);
  saved.set('ps.s.m4', legacySession('m4', true));
  // 不跑搬家：读取回落旧内联字段
  const sub = await getSubtitleSource('m4');
  const fb = await getSessionFeedback('m4');
  const mats = await getSessionMaterials('m4');
  rec('unmigrated-session-still-readable',
    sub?.fetchedAt === 50 && fb.length === 1 && mats.videoFeedback?.length === 1,
    JSON.stringify({ subAt: sub?.fetchedAt, fbLen: fb.length }));
}

// ---------- 5. 孤儿清理：材料孤儿键删除、有会话记录的保留；getKeys 缺失跳过 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['m5']);
  saved.set('ps.s.m5', { id: 'm5', title: '活着', createdAt: 1, updatedAt: 1, messages: [] });
  saved.set('ps.sub.m5', makeSub(1, '留着的字幕'));
  saved.set('ps.fb.m5', [makeSnapshot('comments:9:mixed', 1)]);
  saved.set('ps.sub.m-orphan', makeSub(1, '孤儿字幕'));
  saved.set('ps.fb.m-orphan', [makeSnapshot('comments:9:mixed', 1)]);
  saved.set('ps.srch.m-orphan', { 'm-orphan-m1': [{ type: 'web_search_call' }] });
  saved.delete(KEYS.materialsMigrated);
  await migrateSessionMaterials();
  await sweepOrphans();
  rec('orphan-sweep-deletes-material-orphans',
    saved.has('ps.sub.m5') && saved.has('ps.fb.m5')
      && !saved.has('ps.sub.m-orphan') && !saved.has('ps.fb.m-orphan') && !saved.has('ps.srch.m-orphan')
      && saved.has('ps.s.m5'),
    JSON.stringify({ keptSub: saved.has('ps.sub.m5'), keptFb: saved.has('ps.fb.m5'), orphanGone: !saved.has('ps.sub.m-orphan') && !saved.has('ps.srch.m-orphan') }));

  // getKeys 缺失：跳过清理，不报错、不误删
  setGetKeysAvailable(false);
  saved.set('ps.sub.m-orphan', makeSub(1, '孤儿字幕'));
  let threw = false;
  try {
    await sweepOrphans();
  } catch {
    threw = true;
  }
  rec('orphan-sweep-skips-without-getkeys',
    threw === false && saved.has('ps.sub.m-orphan'),
    JSON.stringify({ threw, orphanKept: saved.has('ps.sub.m-orphan') }));
  setGetKeysAvailable(true);
}


// ---------- 6. 搬家在会话锁内进行：锁内先发生的另一次写入不丢 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['m6']);
  saved.set('ps.s.m6', legacySession('m6', true));
  // 模拟另一个经同一把会话锁的写入（session.op 全走 withSessionLock）：先于搬家进入锁，
  // 往会话追加一条用户消息。搬家在锁内重读记录，这次写入必须保留在最终结果里；
  // 若实现退化成「锁外读旧副本 → 锁内直接写」，这次写入会被旧副本覆盖（丢更新）。
  const concurrentWrite = async (sessionId, fn) => {
    if (sessionId === 'm6') {
      const rec = structuredClone(saved.get('ps.s.m6'));
      rec.messages.push({ role: 'user', content: '搬家期间新来的问题', ts: 99 });
      saved.set('ps.s.m6', rec);
    }
    await fn();
  };
  saved.delete(KEYS.materialsMigrated);
  await migrateSessionMaterials(concurrentWrite);
  const stored = await getSessionRecord('m6');
  const sub = await getSubtitleSource('m6');
  const srch = await getSearchOutputs('m6');
  rec('migrate-under-lock-keeps-concurrent-write',
    stored.messages.length === 3 && stored.messages[2].content === '搬家期间新来的问题'
      && stored.subtitleSource === undefined && stored.videoFeedback === undefined
      && sub?.fetchedAt === 50 && !!srch['m6-m1']
      && saved.get(KEYS.materialsMigrated) === true,
    JSON.stringify({ msgLen: stored.messages.length, last: stored.messages.at(-1)?.content,
      stripped: stored.subtitleSource === undefined && stored.videoFeedback === undefined,
      subAt: sub?.fetchedAt, srchMids: Object.keys(srch) }));
  saved.set(KEYS.materialsMigrated, true);
}
const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== materials-migration-unit: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
