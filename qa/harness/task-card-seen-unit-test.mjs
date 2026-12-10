// ps.taskCardSeen 存储层（src/shared/storage.ts）的白盒单测：幂等标记、删除任务顺带清条目、
// 异常形态恢复、同一上下文内并发不丢条目（串行队列兜底，含 8 路并发标记与「标记+删除」并发）。
// 写法同 task-reminder-unit-test.mjs——esbuild 在内存里编译真实 TS 模块，用假的 chrome.storage
// 替身（操作按先进先出、不加随机延迟，等价同一上下文/同一 IPC 队列的交错）。
// 跨上下文（多标签页同时整表写）的极端时序可能丢条目：那是 markTaskCardSeen 注释里如实
// 说明的已知边界（面板因卡片仍在视野内会重新观察、再次落盘自愈），不在这里写成断言。
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = await build({
  entryPoints: [path.join(root, 'src/shared/storage.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
});

// 假 chrome.storage.local：每次操作 setTimeout(0) 异步化（先进先出，模拟 IPC 排队），
// 不加随机延迟——随机延迟会模拟出跨上下文的任意交错，那是注释声明的边界而非本测口径
let store = {};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        await delay(0);
        if (keys === null || keys === undefined) return { ...store };
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (k in store) out[k] = structuredClone(store[k]);
        return out;
      },
      async set(obj) {
        await delay(0);
        for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v);
      },
      async remove(keys) {
        await delay(0);
        for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
      },
    },
    onChanged: { addListener() {}, removeListener() {}, hasListener() { return false; } },
  },
  runtime: { getManifest: () => ({ version: '0.0.0' }), id: 'test', sendMessage: async () => undefined, lastError: undefined },
};
const { markTaskCardSeen, markTaskCardsSeen, removeTaskCardSeenEntries, ensureTaskCardSeenMigrated, deleteTask, putTaskRecord } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const seenOf = () => store['ps.taskCardSeen'] ?? {};
const seedTask = async (id, status) => {
  await putTaskRecord({ id, bvid: 'BV1', page: 1, title: 't', status, createdAt: 1, updatedAt: 1, attempts: 1 });
};
const checks = [
  ['重复标记同一任务：保留第一次的时刻（幂等）', async () => {
    store = {};
    await markTaskCardSeen('x', 111);
    await markTaskCardSeen('x', 999);
    assert.equal(seenOf().x, 111);
  }],
  ['删除任务时清掉它的已读条目，别的条目保留', async () => {
    store = {};
    await putTaskRecord({ id: 'k1', bvid: 'BV1', page: 1, title: 't', status: 'ready', createdAt: 1, updatedAt: 1, attempts: 1 });
    await markTaskCardSeen('k1', 5);
    await markTaskCardSeen('k2', 6);
    await deleteTask('k1');
    const seen = seenOf();
    assert.ok(!('k1' in seen), 'k1 条目应被清除');
    assert.equal(seen.k2, 6, 'k2 条目应保留');
    assert.ok(!('ps.t.k1' in store), '任务记录键应被删除');
  }],
  ['已读表被写成异常形态（非对象）时标记不崩溃并恢复成对象', async () => {
    store = { 'ps.taskCardSeen': 'corrupt' };
    await markTaskCardSeen('z', 1);
    assert.equal(seenOf().z, 1);
  }],
  ['同一上下文内并发标记两个不同任务（先进先出交错）：两条都在', async () => {
    store = {};
    await Promise.all([markTaskCardSeen('a', 1), markTaskCardSeen('b', 2)]);
    const seen = seenOf();
    assert.equal(seen.a, 1, 'a 条目不应丢失');
    assert.equal(seen.b, 2, 'b 条目不应丢失');
  }],
  ['同一上下文 8 个不同任务并发标记：8 条都在（串行队列防多路覆盖）', async () => {
    store = {};
    const ids = Array.from({ length: 8 }, (_, i) => `c${i}`);
    await Promise.all(ids.map((id, i) => markTaskCardSeen(id, i + 1)));
    const seen = seenOf();
    for (const [i, id] of ids.entries()) {
      assert.equal(seen[id], i + 1, `${id} 条目不应丢失`);
    }
    assert.equal(Object.keys(seen).length, 8);
  }],
  ['同一上下文「标记 k2」与「删除任务 k1」并发：k2 在、k1 不在，不崩', async () => {
    store = {};
    await putTaskRecord({ id: 'k1', bvid: 'BV1', page: 1, title: 't', status: 'ready', createdAt: 1, updatedAt: 1, attempts: 1 });
    await markTaskCardSeen('k1', 5);
    await Promise.all([markTaskCardSeen('k2', 7), deleteTask('k1')]);
    const seen = seenOf();
    assert.equal(seen.k2, 7, 'k2 条目应保留');
    assert.ok(!('k1' in seen), 'k1 条目应被清除');
    assert.ok(!('ps.t.k1' in store), '任务记录键应被删除');
  }],
  // ---- D 规则新增：批量记已看（markTaskCardsSeen）----
  ['批量记已看：一次调用补齐全部缺失条目，已有条目保留原时刻', async () => {
    store = {};
    await markTaskCardSeen('k1', 5);
    await markTaskCardsSeen(['k1', 'k2', 'k3'], 77);
    const seen = seenOf();
    assert.equal(seen.k1, 5, '已有条目保留第一次的时刻');
    assert.equal(seen.k2, 77);
    assert.equal(seen.k3, 77);
  }],
  ['批量记已看：空列表不写存储（键不产生）', async () => {
    store = {};
    await markTaskCardsSeen([], 1);
    assert.ok(!('ps.taskCardSeen' in store), '不应创建键');
  }],
  ['批量记已看与单条标记并发（同一队列串行）：条目互不覆盖', async () => {
    store = {};
    await Promise.all([markTaskCardSeen('s1', 11), markTaskCardsSeen(['s1', 's2'], 22), markTaskCardSeen('s3', 33)]);
    const seen = seenOf();
    assert.equal(seen.s1, 11, '先入队的单条标记保留自己的时刻');
    assert.equal(seen.s2, 22);
    assert.equal(seen.s3, 33);
  }],
  // ---- D3：重新排队清条目 ----
  ['重新排队清条目：移除指定条目，其余保留；无命中不写', async () => {
    store = {};
    await markTaskCardsSeen(['r1', 'r2'], 9);
    await removeTaskCardSeenEntries(['r1']);
    let seen = seenOf();
    assert.ok(!('r1' in seen), 'r1 条目应被清除');
    assert.equal(seen.r2, 9, 'r2 条目应保留');
    await removeTaskCardSeenEntries(['r1']); // 无命中：幂等不崩
    assert.deepEqual(seenOf(), seen);
  }],
  // ---- D4：一次性升级迁移 ----
  ['D4 迁移：键已存在但无标记 → 仍执行迁移（旧键存在性不是标记）', async () => {
    store = { 'ps.taskCardSeen': { keep: 123 } };
    await seedTask('m-ready', 'ready');
    await seedTask('m-failed', 'failed');
    await seedTask('m-done', 'done');
    const migrated = await ensureTaskCardSeenMigrated();
    assert.equal(migrated, true);
    const seen = seenOf();
    assert.equal(seen.keep, 123, '既有条目保留');
    assert.ok(seen['m-ready'] !== undefined && seen['m-failed'] !== undefined, 'ready/failed 记为已看');
    assert.ok(!('m-done' in seen), 'done 不迁移');
    assert.equal(store['ps.taskCardSeenMigrated'], true, '版本标记写入');
    assert.ok(!('ps.taskAckAt' in store), '退役键尽力清除');
  }],
  ['D4 迁移：标记已写 → 幂等跳过，不重复写已看', async () => {
    store = { 'ps.taskCardSeenMigrated': true, 'ps.taskCardSeen': {} };
    await seedTask('m2', 'ready');
    const migrated = await ensureTaskCardSeenMigrated();
    assert.equal(migrated, false);
    assert.deepEqual(seenOf(), {}, '不补条目（之后新出现的才算没看过）');
  }],
  ['D4 迁移：多标签页并发执行也幂等（交错写同值合并）', async () => {
    store = {};
    await seedTask('m3', 'failed');
    await Promise.all([ensureTaskCardSeenMigrated(), ensureTaskCardSeenMigrated(), ensureTaskCardSeenMigrated()]);
    const seen = seenOf();
    assert.ok(seen.m3 !== undefined, '条目在');
    assert.equal(store['ps.taskCardSeenMigrated'], true);
    assert.equal(Object.keys(seen).length, 1, '不产生重复条目');
  }],
];

let failures = 0;
for (const [name, check] of checks) {
  try {
    await check();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}\n${error.message}`);
  }
}
console.log(`${checks.length - failures}/${checks.length} 通过`);
if (failures) process.exitCode = 1;
