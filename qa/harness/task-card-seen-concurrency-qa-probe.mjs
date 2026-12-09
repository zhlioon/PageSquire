// 主控独立 QA 探针（最终 QA 用，2026-12-09；非开发者套件，不改产品代码）：ps.taskCardSeen 已读表
// 存储层的并发行为。同一上下文（先进先出队列模型）：2/5/8 路并发、批内顺序、标记对删除，均不得丢条目
// （上一版实现 5 路并发 100% 丢一条，本探针即当时的退回依据）；跨上下文（两个独立模块实例 = 两个
// 标签页 + 随机延迟）：只量丢失率不断言为零（源码注释声明的已知边界），但丢失后由丢失方再次标记
// 必须补齐（面板自愈的前提）。另有幂等、删除清理、异常形态恢复、有界重试、队列不被失败操作卡死。
// 运行：node qa/harness/task-card-seen-concurrency-qa-probe.mjs  （纯 Node，不联网、不开浏览器、不写文件）
// 在内存里编译真实的 src/shared/storage.ts，用假的 chrome.storage 替身。
// 两种交错模型：
//   FIFO  —— 每次操作进同一条先进先出队列、逐个处理，等同「同一上下文 / 同一 IPC 队列」；
//   JITTER—— 每次操作随机延迟，等同「多标签页各自队列」的任意交错（跨上下文）。
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');
const bundle = await build({
  entryPoints: [path.join(root, 'src/shared/storage.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
});

let store = {};
let jitter = 0;
let dropSeenWrites = false;
let setCalls = 0;
const immediate = () => new Promise((r) => setImmediate(r));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// 先进先出队列：调用时入队，按入队顺序逐个处理，每处理一个让出一次（调用方的后续操作排到队尾）
const q = [];
let draining = false;
async function drain() {
  while (q.length) {
    q.shift()();
    await immediate();
  }
  draining = false;
}
function fifo() {
  return new Promise((res) => {
    q.push(res);
    if (!draining) {
      draining = true;
      setImmediate(drain);
    }
  });
}
async function enter() {
  if (jitter > 0) await delay(Math.random() * jitter);
  else await fifo();
}

globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        await enter();
        if (keys === null || keys === undefined) return { ...store };
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (k in store) out[k] = structuredClone(store[k]);
        return out;
      },
      async set(obj) {
        await enter();
        setCalls++;
        if (dropSeenWrites && 'ps.taskCardSeen' in obj) return;
        for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v);
      },
      async remove(keys) {
        await enter();
        for (const k of (Array.isArray(keys) ? keys : [keys])) delete store[k];
      },
    },
    onChanged: { addListener() {}, removeListener() {}, hasListener() { return false; } },
  },
  runtime: { getManifest: () => ({ version: '0.0.0' }), id: 'test', sendMessage: async () => undefined, lastError: undefined },
};
const modUrl = `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`;
// 两个独立的模块实例 = 两个标签页（各有自己的模块级状态与串行队列），共用同一个假存储
const mod = await import(modUrl);
const modB = await import(`${modUrl}#tab-b`);
if (modB === mod) throw new Error('第二个模块实例未独立：跨上下文模型失效');

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};
const info = (id, detail) => console.log(`INFO  ${id}  -- ${detail}`);
const seen = () => store['ps.taskCardSeen'] ?? {};
const allPresent = (ids) => ids.every((id) => seen()[id] !== undefined);
const seedTask = (id) =>
  mod.putTaskRecord({ id, bvid: 'BV1', page: 1, title: 't', status: 'ready', createdAt: 1, updatedAt: 1, attempts: 1 });

// ---- 同一上下文（先进先出）----

// W1a 两个并发标记不同任务
{
  let fails = 0;
  const rounds = 3000;
  jitter = 0;
  for (let i = 0; i < rounds; i++) {
    store = {};
    await Promise.all([mod.markTaskCardSeen('a', i), mod.markTaskCardSeen('b', i)]);
    if (!allPresent(['a', 'b'])) fails++;
  }
  rec('W1a-fifo-2-concurrent-lossless', fails === 0, `${rounds} 轮里丢失条目 ${fails} 轮`);
}

// W1b 五个并发标记（上一版代码在这里 100% 丢一条）
{
  let fails = 0;
  const rounds = 3000;
  const ids = ['a', 'b', 'c', 'd', 'e'];
  jitter = 0;
  for (let i = 0; i < rounds; i++) {
    store = {};
    await Promise.all(ids.map((id) => mod.markTaskCardSeen(id, i)));
    if (!allPresent(ids)) fails++;
  }
  rec('W1b-fifo-5-concurrent-lossless', fails === 0, `${rounds} 轮里丢失条目 ${fails} 轮`);
}

// W1b2 八个并发标记
{
  let fails = 0;
  const rounds = 1000;
  const ids = Array.from({ length: 8 }, (_, k) => `t${k}`);
  jitter = 0;
  for (let i = 0; i < rounds; i++) {
    store = {};
    await Promise.all(ids.map((id) => mod.markTaskCardSeen(id, i)));
    if (!allPresent(ids)) fails++;
  }
  rec('W1b2-fifo-8-concurrent-lossless', fails === 0, `${rounds} 轮里丢失条目 ${fails} 轮`);
}

// W1c IO 回调路径：同批卡片顺序 await（产品实际的调用方式）
{
  let fails = 0;
  const rounds = 1000;
  const ids = ['a', 'b', 'c', 'd', 'e'];
  jitter = 0;
  for (let i = 0; i < rounds; i++) {
    store = {};
    for (const id of ids) await mod.markTaskCardSeen(id, i);
    if (!allPresent(ids)) fails++;
  }
  rec('W1c-fifo-sequential-await-lossless', fails === 0, `${rounds} 轮里丢失条目 ${fails} 轮`);
}

// W1f 同一上下文里「标记 k2」与「删除任务 k1」并发：k2 必须在、k1 必须不在
{
  let fails = 0;
  let missingK2 = 0;
  let leftK1 = 0;
  let threw = 0;
  const rounds = 1000;
  jitter = 0;
  for (let i = 0; i < rounds; i++) {
    store = {};
    await seedTask('k1');
    await mod.markTaskCardSeen('k1', 1);
    try {
      await Promise.all([mod.markTaskCardSeen('k2', 2), mod.deleteTask('k1')]);
    } catch {
      threw++;
    }
    const ok = seen().k2 !== undefined && !('k1' in seen());
    if (!ok) {
      fails++;
      if (seen().k2 === undefined) missingK2++;
      if ('k1' in seen()) leftK1++;
    }
  }
  rec('W1f-fifo-mark-racing-delete', fails === 0 && threw === 0, `${rounds} 轮里异常 ${fails} 轮（k2 丢失 ${missingK2}、k1 残留 ${leftK1}、抛错 ${threw}）`);
}

// ---- 跨上下文（任意交错）：已知边界，只量不断言为零 ----
let jitterLossRounds = 0;
{
  let fails = 0;
  const rounds = 2000;
  jitter = 4;
  for (let i = 0; i < rounds; i++) {
    store = {};
    await Promise.all([mod.markTaskCardSeen('a', i), modB.markTaskCardSeen('b', i)]);
    if (!allPresent(['a', 'b'])) fails++;
  }
  jitterLossRounds = fails;
  info('W1d-cross-context-loss-rate', `${rounds} 轮里丢失条目 ${fails} 轮（${(fails / rounds * 100).toFixed(2)}%）——已知边界，不断言为零`);
}

// W1e 跨上下文丢失后的自愈前提：丢失的那张卡片仍在视野里被再次标记 → 两条都在、且不丢对方条目
{
  let fails = 0;
  const rounds = 2000;
  jitter = 4;
  let lostRounds = 0;
  for (let i = 0; i < rounds; i++) {
    store = {};
    await Promise.all([mod.markTaskCardSeen('a', i), modB.markTaskCardSeen('b', i)]);
    if (allPresent(['a', 'b'])) continue;
    lostRounds++;
    const lost = seen().a === undefined ? 'a' : 'b';
    const kept = lost === 'a' ? 'b' : 'a';
    // 丢失那一方的面板收到 onChanged 后重挂观察器 → 卡片仍在视野内 → 由它自己再次标记（此时没有并发写）
    const owner = lost === 'a' ? mod : modB;
    jitter = 0;
    await owner.markTaskCardSeen(lost, i);
    jitter = 4;
    if (!allPresent([lost, kept])) fails++;
  }
  rec('W1e-re-mark-after-loss-heals', fails === 0 && lostRounds > 0, `${lostRounds} 个丢失轮里补标后仍缺条目 ${fails} 轮`);
}

// ---- 基本行为 ----
jitter = 0;

// W2 幂等：同一任务重复标记保留第一次时刻
{
  store = {};
  await mod.markTaskCardSeen('x', 111);
  await mod.markTaskCardSeen('x', 999);
  rec('W2-mark-is-idempotent', seen().x === 111, `x=${seen().x}`);
}

// W3 删除任务清掉自己的条目，别的保留
{
  store = {};
  await seedTask('k1');
  await mod.markTaskCardSeen('k1', 5);
  await mod.markTaskCardSeen('k2', 6);
  await mod.deleteTask('k1');
  const s = seen();
  rec('W3-delete-task-removes-its-seen-entry', !('k1' in s) && s.k2 === 6 && !('ps.t.k1' in store), `seen=${JSON.stringify(s)}`);
}

// W3b 已读表不存在时删除任务不崩溃、不凭空创建已读表键
{
  store = {};
  await seedTask('k9');
  let threw = false;
  try { await mod.deleteTask('k9'); } catch { threw = true; }
  rec('W3b-delete-without-seen-table', !threw && !('ps.taskCardSeen' in store), `threw=${threw} keyCreated=${'ps.taskCardSeen' in store}`);
}

// W4 已读表被写成异常形态（非对象 / 数组 / null）时不崩溃并恢复
{
  const forms = ['corrupt', 42, null];
  let ok = true;
  const detail = [];
  for (const f of forms) {
    store = { 'ps.taskCardSeen': f };
    let threw = false;
    try { await mod.markTaskCardSeen('z', 1); } catch { threw = true; }
    const good = !threw && seen() !== null && typeof seen() === 'object' && seen().z === 1;
    if (!good) ok = false;
    detail.push(`${JSON.stringify(f)}→${JSON.stringify(seen())}${threw ? '(threw)' : ''}`);
  }
  rec('W4-corrupt-record-recovers', ok, detail.join(' | '));
}

// W5 重试有界：存储一直「吞掉」写入时，函数必须在 4 次尝试内返回、不抛、不死循环
{
  store = {};
  dropSeenWrites = true;
  setCalls = 0;
  let threw = false;
  const t0 = Date.now();
  try { await mod.markTaskCardSeen('never', 1); } catch { threw = true; }
  dropSeenWrites = false;
  rec('W5-bounded-retries', !threw && setCalls === 4, `set 调用 ${setCalls} 次（期望 4）、耗时 ${Date.now() - t0}ms、threw=${threw}`);
}

// W5b 一次失败不卡死队列：前一个操作抛错后，后续标记照常执行
{
  store = {};
  let threwFirst = false;
  const origSet = globalThis.chrome.storage.local.set;
  let failOnce = true;
  globalThis.chrome.storage.local.set = async (obj) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('storage write failed (simulated)');
    }
    return origSet(obj);
  };
  try { await mod.markTaskCardSeen('p1', 1); } catch { threwFirst = true; }
  globalThis.chrome.storage.local.set = origSet;
  let secondOk = false;
  try {
    await mod.markTaskCardSeen('p2', 2);
    secondOk = seen().p2 === 2;
  } catch {
    secondOk = false;
  }
  rec('W5b-queue-survives-a-failing-op', threwFirst && secondOk, `第一次抛错=${threwFirst} 随后的标记成功=${secondOk} seen=${JSON.stringify(seen())}`);
}

// W6 删除条目不会误删同前缀的其它键（只动 ps.taskCardSeen 一个键）
{
  store = { 'ps.taskCardSeen': { k1: 1, k2: 2 }, 'ps.taskCardSeenX': { k1: 1 } };
  await seedTask('k1');
  await mod.deleteTask('k1');
  const ok = !('k1' in seen()) && seen().k2 === 2 && store['ps.taskCardSeenX']?.k1 === 1;
  rec('W6-remove-touches-only-seen-key', ok, `seen=${JSON.stringify(seen())}`);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n=== i1-white-final: ${results.length - failed.length}/${results.length} passed ===`);
process.exit(failed.length === 0 ? 0 : 1);
