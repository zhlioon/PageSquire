// 会话原材料独立键单测（路C）：字幕原文 ps.sub.<id> 与弹幕快照 ps.fb.<id> 搬出会话记录——
// 写入剥离与挽救、读取回落与优先级、独立键不覆盖、级联删除、空会话判断、消息编辑截断。
// 纯 Node + chrome.storage.local 内存 mock，不经浏览器、不经 SW 代理。
// 写法同 sessions-pages-unit-test.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..', '..');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'lib', 'sessions.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'session-materials-unit-test.mjs'))
) {
  throw new Error(`项目根解析错误：${root.replace(/\\/g, '/')}（应在项目检出目录的 qa/harness 下运行本套件）`);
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
      createSession, appendMessage, deleteSession, deleteSessionIfEmpty,
      deleteSessionIfExpired, editUserMessageAndRegenerate, setSessionSubtitle,
      setSessionVideoFeedback,
    } from './src/lib/sessions';
export {
  putSessionRecord, getSessionRecord, getSubtitleSource, getSessionFeedback,
  getSessionMaterials,
} from './src/shared/storage';`,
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
  createSession, appendMessage, deleteSession, deleteSessionIfEmpty,
  deleteSessionIfExpired, editUserMessageAndRegenerate, setSessionSubtitle,
  setSessionVideoFeedback, getSessionRecord,
  putSessionRecord, getSubtitleSource, getSessionFeedback, getSessionMaterials,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

const makeSub = (fetchedAt, title = '字幕') => ({
  url: 'https://www.bilibili.com/video/BVsub', bvid: 'BVsub', cid: 1, page: 1, title,
  lang: '中文', text: `[00:00] ${title}`, lines: 1, chars: 12, truncated: false, fetchedAt,
});
const makeSnapshot = (key, fetchedAt) => ({
  key, kind: 'comments', title: '视频', url: 'https://www.bilibili.com/video/BVsub', bvid: 'BVsub',
  aid: 9, cid: 9, page: 1, fetchedAt, requestedCount: 100, readCount: 1, scannedCount: 1, matchedCount: 1,
  sampled: false, truncated: false, complete: true, coverage: '覆盖', records: [{ id: 'r1', text: '原文' }], warnings: [],
});
const rawKey = (id) => `ps.s.${id}`;

// ---------- 1. setSessionSubtitle / setSessionVideoFeedback：材料只入独立键 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['s1']);
  saved.set(rawKey('s1'), { id: 's1', title: '会话', messages: [], createdAt: 1, updatedAt: 1 });
  await setSessionSubtitle('s1', makeSub(100));
  const updated = await setSessionVideoFeedback('s1', makeSnapshot('comments:9:mixed', 200));
  const stored = await getSessionRecord('s1');
  const ok = stored.subtitleSource === undefined && stored.videoFeedback === undefined
    && !!saved.get('ps.sub.s1') && saved.get('ps.sub.s1').fetchedAt === 100
    && Array.isArray(saved.get('ps.fb.s1')) && saved.get('ps.fb.s1').length === 1
    && updated.videoFeedback.length === 1;
  rec('material-write-goes-to-standalone-keys', ok,
    JSON.stringify({ inlineSub: stored.subtitleSource !== undefined, inlineFb: stored.videoFeedback !== undefined, subKey: !!saved.get('ps.sub.s1'), fbLen: saved.get('ps.fb.s1')?.length }));
}

// ---------- 2. 快照按 key 去重：同 key 替换（重排到末尾，与搬迁前行为一致）、新快照追加在末尾 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['s2']);
  saved.set(rawKey('s2'), { id: 's2', title: '会话', messages: [], createdAt: 1, updatedAt: 1 });
  await setSessionVideoFeedback('s2', makeSnapshot('comments:9:mixed', 10));
  await setSessionVideoFeedback('s2', makeSnapshot('danmaku:9', 20));
  await setSessionVideoFeedback('s2', makeSnapshot('comments:9:mixed', 30)); // 同 key 替换：移除旧项后按新快照追加
  const fb = await getSessionFeedback('s2');
  rec('feedback-dedupe-by-key-append-order',
    fb.length === 2 && fb[0].fetchedAt === 20 && fb[1].fetchedAt === 30,
    JSON.stringify(fb.map((s) => [s.key, s.fetchedAt])));
}

// ---------- 3. 读取回落：旧内联数据仍能读到 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['s3']);
  saved.set(rawKey('s3'), {
    id: 's3', title: '旧会话', messages: [], createdAt: 1, updatedAt: 1,
    subtitleSource: makeSub(111, '内联字幕'),
    videoFeedback: [makeSnapshot('comments:9:mixed', 222)],
  });
  const sub = await getSubtitleSource('s3');
  const fb = await getSessionFeedback('s3');
  const mats = await getSessionMaterials('s3');
  rec('read-falls-back-to-inline',
    sub?.fetchedAt === 111 && fb.length === 1 && fb[0].fetchedAt === 222
      && mats.subtitleSource?.fetchedAt === 111 && mats.videoFeedback?.length === 1,
    JSON.stringify({ subAt: sub?.fetchedAt, fbLen: fb.length, matsFb: mats.videoFeedback?.length }));
}

// ---------- 4. 优先级：独立键优先于旧内联 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['s4']);
  saved.set(rawKey('s4'), {
    id: 's4', title: '混存会话', messages: [], createdAt: 1, updatedAt: 1,
    subtitleSource: makeSub(1, '旧内联'),
    videoFeedback: [makeSnapshot('comments:9:mixed', 1)],
  });
  saved.set('ps.sub.s4', makeSub(999, '独立键'));
  saved.set('ps.fb.s4', [makeSnapshot('danmaku:9', 888)]);
  const sub = await getSubtitleSource('s4');
  const fb = await getSessionFeedback('s4');
  rec('standalone-keys-win-over-inline',
    sub?.fetchedAt === 999 && sub?.title === '独立键' && fb.length === 1 && fb[0].fetchedAt === 888,
    JSON.stringify({ subAt: sub?.fetchedAt, fbAt: fb[0]?.fetchedAt }));
}

// ---------- 5. 剥离与挽救：带旧内联字段的记录再落盘时剥掉、独立键不存在才挽救 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['s5']);
  const inlineSub = makeSub(500, '待挽救');
  saved.set(rawKey('s5'), {
    id: 's5', title: '未搬家的旧对象', messages: [], createdAt: 1, updatedAt: 1,
    subtitleSource: inlineSub, videoFeedback: [makeSnapshot('comments:9:mixed', 600)],
  });
  await appendMessage('s5', { role: 'user', content: '问题', ts: 700 }); // putSessionRecord 路径
  const stored = await getSessionRecord('s5');
  const salvaged = await getSubtitleSource('s5');
  const fb = await getSessionFeedback('s5');
  rec('rewrite-strips-inline-and-salvages',
    stored.subtitleSource === undefined && stored.videoFeedback === undefined
      && saved.get('ps.sub.s5')?.fetchedAt === 500 && fb.length === 1 && fb[0].fetchedAt === 600,
    JSON.stringify({ stripped: stored.subtitleSource === undefined && stored.videoFeedback === undefined, salvagedAt: salvaged?.fetchedAt }));

  // 独立键已存在：挽救绝不覆盖
  saved.set('ps.sub.s6', makeSub(1, '已有独立键'));
  saved.set('ps.sessions', ['s6']);
  saved.set(rawKey('s6'), {
    id: 's6', title: '双份字幕', messages: [], createdAt: 1, updatedAt: 1,
    subtitleSource: makeSub(2, '旧内联不该覆盖'),
  });
  await putSessionRecord(await getSessionRecord('s6'));
  const kept = await getSubtitleSource('s6');
  const stored6 = await getSessionRecord('s6');
  rec('salvage-never-overwrites-existing-key',
    kept?.title === '已有独立键' && kept?.fetchedAt === 1 && stored6.subtitleSource === undefined,
    JSON.stringify({ keptTitle: kept?.title, inlineStripped: stored6.subtitleSource === undefined }));
}

// ---------- 6. 级联删除：deleteSession / deleteSessionIfExpired 连带删材料键 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['s7', 's8']);
  saved.set(rawKey('s7'), { id: 's7', title: '删除会话', messages: [{ role: 'user', content: 'q', ts: 1 }], createdAt: 1, updatedAt: Date.now() });
  saved.set('ps.sub.s7', makeSub(1));
  saved.set('ps.fb.s7', [makeSnapshot('comments:9:mixed', 1)]);
  await deleteSession('s7');
  const delOk = !saved.has(rawKey('s7')) && !saved.has('ps.sub.s7') && !saved.has('ps.fb.s7');

  saved.set(rawKey('s8'), { id: 's8', title: '过期会话', messages: [{ role: 'user', content: 'q', ts: 1 }], createdAt: 1, updatedAt: Date.now() - 31 * 86400e3 });
  saved.set('ps.sub.s8', makeSub(1));
  saved.set('ps.fb.s8', [makeSnapshot('comments:9:mixed', 1)]);
  await deleteSessionIfExpired('s8', Date.now() - 30 * 86400e3);
  const expOk = !saved.has(rawKey('s8')) && !saved.has('ps.sub.s8') && !saved.has('ps.fb.s8');
  rec('delete-cascades-material-keys', delOk && expOk,
    JSON.stringify({ deleteOk: delOk, expiredOk: expOk }));
}

// ---------- 7. 空会话判断：无消息但有材料的会话不清理 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['s9', 's10', 's11']);
  saved.set(rawKey('s9'), {
    id: 's9', title: '仅字幕', messages: [], createdAt: 1, updatedAt: 1,
    subtitleSource: makeSub(1),
  });
  saved.set(rawKey('s10'), { id: 's10', title: '仅快照', messages: [], createdAt: 1, updatedAt: 1 });
  saved.set('ps.fb.s10', [makeSnapshot('comments:9:mixed', 1)]);
  saved.set(rawKey('s11'), { id: 's11', title: '真空会话', messages: [], createdAt: 1, updatedAt: 1 });
  await createSession({ title: '新页', url: 'https://example.com', text: '', mode: 'page', chars: 0, truncated: false });
  const kept = saved.has(rawKey('s9')) && saved.has(rawKey('s10')) && !saved.has(rawKey('s11'));
  rec('empty-session-judgment-reads-materials', kept,
    JSON.stringify({ subtitleKept: saved.has(rawKey('s9')), feedbackKept: saved.has(rawKey('s10')), bareDeleted: !saved.has(rawKey('s11')) }));

  // 直接调 deleteSessionIfEmpty 同口径（含独立键数据）
  const removed = await deleteSessionIfEmpty('s10');
  rec('delete-if-empty-keeps-material-session', removed === false && !!saved.get(rawKey('s10')),
    JSON.stringify({ removed }));
}

// ---------- 8. editUserMessageAndRegenerate：独立键内数据按 fetchedAt 截断 ----------
{
  saved.clear();
  saved.set('ps.sessions', ['s12']);
  saved.set(rawKey('s12'), {
    id: 's12', title: '编辑会话', createdAt: 1, updatedAt: 1,
    messages: [
      { role: 'user', content: '第一问', ts: 100, mid: 'u1' },
      { role: 'assistant', content: '答一', ts: 101, mid: 'a1' },
      { role: 'user', content: '第二问', ts: 200, mid: 'u2' },
      { role: 'assistant', content: '答二', ts: 201, mid: 'a2' },
    ],
  });
  saved.set('ps.sub.s12', makeSub(150, '截断后字幕')); // fetchedAt >= cutoff(100) → 应删
  saved.set('ps.fb.s12', [makeSnapshot('comments:9:mixed', 50), makeSnapshot('danmaku:9', 150)]); // 50 保留、150 删
  const res = await editUserMessageAndRegenerate('s12', 0, '改写第一问');
  const subGone = !saved.has('ps.sub.s12');
  const fb = saved.get('ps.fb.s12');
  // 编辑下标 0：消息截为「改写后的第一问 + 新助手占位」共 2 条
  rec('edit-regenerate-truncates-standalone-materials',
    !!res && subGone && fb.length === 1 && fb[0].fetchedAt === 50
      && res.session.messages.length === 2,
    JSON.stringify({ subGone, fbKeys: fb.map((s) => s.fetchedAt), msgLen: res?.session.messages.length }));
}

const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== session-materials-unit: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
