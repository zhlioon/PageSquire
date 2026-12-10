// 卡片生成即转写完成，覆盖旧任务兼容、显式存入和重试边界。
// 使用内存 storage 与 REST 替身，运行时不接触用户数据或文件库。
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(root, 'package.json'));
const { build } = require('esbuild');
const bundle = await build({
  stdin: {
    contents: `export * as pipeline from './src/lib/pipeline';
export * as storage from './src/shared/storage';
export * as sessions from './src/lib/sessions';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  write: false,
  logLevel: 'silent',
});
const { pipeline, storage, sessions } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const localStore = new Map();
function area(store) {
  return {
    async get(keys) {
      const names = keys == null ? [...store.keys()] : typeof keys === 'string' ? [keys] : keys;
      return Object.fromEntries(names.filter((key) => store.has(key)).map((key) => [key, structuredClone(store.get(key))]));
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) store.set(key, structuredClone(value));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
    },
  };
}
globalThis.chrome = { storage: { local: area(localStore), sync: area(new Map()) } };
await chrome.storage.local.set({ 'ps.settings': { taskNotifications: false, restApiKey: 'test-only', archiveRawSubtitle: false } });

const legacy = {
  id: 'legacy-review', bvid: 'BVfixture', page: 1, title: '旧笔记卡片',
  status: 'review', createdAt: 1, updatedAt: 2, attempts: 1, noteBody: '保留正文', sessionId: 'legacy-session',
};
await chrome.storage.local.set({ 'ps.tasks': [legacy.id], ['ps.t.' + legacy.id]: legacy });
assert.equal((await storage.getTaskRecord(legacy.id)).status, 'ready');
assert.equal((await storage.getTasks())[legacy.id].status, 'ready');
assert.equal((await storage.getTasks())[legacy.id].noteBody, legacy.noteBody);
assert.equal(localStore.get('ps.t.' + legacy.id).status, 'review');
await storage.updateTask(legacy.id, { title: '更新标题' });
assert.equal(localStore.get('ps.t.' + legacy.id).status, 'ready');
assert.equal(localStore.get('ps.t.' + legacy.id).noteBody, legacy.noteBody);
assert.equal(await pipeline.retryTask(legacy.id), false);
assert.equal(await pipeline.stopRunningTask(legacy.id), false);
assert.equal(await pipeline.cancelReviewedTask(legacy.id), false);
console.log('PASS 旧 review 按已生成读取，内容保留，完成任务不重跑或取消');

const [restored, restoredAgain] = await Promise.all([
  pipeline.ensureTaskNoteCard(legacy.id), pipeline.ensureTaskNoteCard(legacy.id),
]);
assert.equal(restored.sessionId, restoredAgain.sessionId);
const restoredSession = await sessions.getSession(restored.sessionId);
assert.equal(restoredSession.messages.filter((message) => message.note?.taskId === legacy.id).length, 1);
assert.equal(restoredSession.messages[0].note.body, legacy.noteBody);
assert.equal(restored.status, 'ready');
assert.equal((await pipeline.ensureTaskNoteCard(legacy.id)).mid, restored.mid);
console.log('PASS 旧任务原会话缺失时恢复卡片，并发和重复定位不生成重复卡片');

const session = await sessions.createSession({ title: '独立任务验证', url: 'https://example.com/task-fixture' });
const task = await pipeline.enqueueChatTask({
  title: '已生成卡片', content: '卡片正文', url: 'https://example.com/task-fixture', sessionId: session.id,
});
pipeline.kickPipeline();
for (let i = 0; i < 100; i++) {
  const current = await storage.getTaskRecord(task.id);
  if (current.status === 'ready') break;
  if (current.status === 'failed') throw new Error(current.error);
  await new Promise((resolve) => setTimeout(resolve, 10));
}
const generated = await storage.getTaskRecord(task.id);
assert.equal(generated.status, 'ready');
assert.equal(generated.notePath, undefined);
const card = (await sessions.getSession(session.id)).messages.find((message) => message.note?.taskId === task.id);
assert.ok(card?.mid);
assert.equal(generated.mid, card.mid);
assert.equal(card.note.body, '卡片正文');
assert.equal(card.note.status, 'draft');
console.log('PASS 卡片落入原会话即完成转写，完成状态与存入状态独立');

const vault = new Map();
let puts = 0;
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).startsWith('http://127.0.0.1:')) throw new Error('测试出现意外的网络访问');
  if (init.method === 'PUT') {
    assert.equal(init.headers['If-None-Match'], '*');
    puts++;
    await new Promise((resolve) => setTimeout(resolve, 15));
    vault.set(String(url), init.body);
    return new Response('', { status: 200 });
  }
  return vault.has(String(url))
    ? new Response(vault.get(String(url)), { status: 200 })
    : new Response('', { status: 404 });
};
const [first, second] = await Promise.all([
  pipeline.saveNoteCard(session.id, card.mid), pipeline.saveNoteCard(session.id, card.mid),
]);
assert.equal(puts, 1);
assert.equal(first.notePath, second.notePath);
assert.equal((await storage.getTaskRecord(task.id)).status, 'done');
assert.equal((await storage.getTaskRecord(task.id)).notePath, first.notePath);
assert.equal((await sessions.getSession(session.id)).messages.find((message) => message.mid === card.mid).note.status, 'saved');
console.log('PASS 显式存入后更新路径与已存入状态，同卡并发存入仅写一次');

const failed = { ...legacy, id: 'failed-task', status: 'failed', error: '测试错误' };
await storage.putTaskRecord(failed);
// D3：失败任务上一轮的「已看」条目在重新排队时被清掉——之后再失败/完成要重新算没看过
await storage.markTaskCardSeen(failed.id, 42);
assert.notEqual((JSON.parse(JSON.stringify(localStore.get('ps.taskCardSeen'))) ?? {})[failed.id], undefined);
assert.equal(await pipeline.retryTask(failed.id), true);
assert.equal((await storage.getTaskRecord(failed.id)).status, 'queued');
assert.equal((localStore.get('ps.taskCardSeen') ?? {})[failed.id], undefined, '重试清已看条目（D3）');
assert.equal(await pipeline.stopRunningTask(failed.id), true);
assert.equal((await storage.getTaskRecord(failed.id)).status, 'cancelled');
console.log('PASS 失败任务仍可重试，排队任务仍可停止；重试清「已看」条目（D3）');

// D3 续跑路径：崩溃复位（在制 → queued）同样清「已看」条目
const stale = { id: 'stale-task', bvid: 'BVstale', page: 1, title: '崩溃续跑', status: 'transcribing', createdAt: 1, updatedAt: 2, attempts: 1 };
await storage.putTaskRecord(stale);
await storage.markTaskCardSeen(stale.id, 43);
await pipeline.recoverStaleTasks();
assert.equal((await storage.getTaskRecord(stale.id)).status, 'queued');
assert.equal((localStore.get('ps.taskCardSeen') ?? {})[stale.id], undefined, '续跑复位清已看条目（D3）');
console.log('PASS 崩溃复位重新排队同样清「已看」条目（D3 续跑）');
