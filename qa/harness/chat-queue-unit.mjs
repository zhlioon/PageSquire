// 白盒单测：消息排队引擎（lib/chat-queue.ts）纯函数 + handleQueueOp 锁内裁决 +
// sessions.ts 的收尾/删除挂钩（I7/I8）。不联网、不开浏览器。
// 写法沿 model-recovery-060-unit.mjs / quote-page-selection-unit-test.mjs：
// esbuild 内存打包真实 TS 模块（lib/chat-queue.ts + lib/sessions.ts 的导出），
// 桩掉 globalThis.chrome.storage.local 为内存实现，并记录每次 set/get 的键。
// 覆盖（任务书 R6 的 12 条）：
//   1  空闲 submit → sent：一次 set 同时写会话键＋队列键，末尾 [用户消息, 空占位]，inflight 指向该 mid
//   2  忙时 submit（运行登记在跑 / 有 inflight / 有待发送项）→ queued，顺序追加，record/msg 冻结（I6）
//   3  同一 itemId 重复 submit → 同一 mid，不产生第二条用户消息（I3）
//   4  上限：已满 10 条 → 第 11 条 full，队列不变
//   5  cancel：待发送项可取消；对 inflight 的 itemId 取消 ok:false
//   6  dispatch：paused 拒绝不写 / inflight 在跑 / busy / empty / 正常 started 一次 set 且 FIFO
//   7  续启：占位仍在直跑不写 / 占位被清补回占位 / 末尾被改写清 inflight 继续 / 别的标签页 foreign 不写
//   8  pause 幂等；resume 清空；resumeReason 只清一个
//   9  收尾挂钩：replaceMessageByMid 命中 inflight 同一次 set 清掉；非命中不多写；非收尾形状不多读
//  10  删除会话三条路径都删队列键
//  11  readQueueState 对缺失/损坏/非法条目的归一化（「没有键」与「空状态」相同）
//  12  带页面记录的提交：同文本复用旧记录不写页面键、不同文本覆盖（与页面键同一次 set）
// 审查 R1 退回单补充：
//  13  同一 itemId 先 queued 再重试 → 不重复入队（I3）
//  14  取消到空清 paused、全空删键；空队列 pause 不落键；「失败→取消→直接发→再入队→自动分发」不被陈旧原因挡住
//  15  item.sessionId 与目标会话不符被拒
//  16  续启时占位在但用户消息 ts 不符 → 按 rewritten 处理
// 预审补充（R5 收尾）：
//  17–22  queue.op requeue：busy 拒绝后的原样退回队首（摘该轮消息与空占位、同一次 set）、
//         已被接管收尾只清 inflight、末尾被改写不退回、原待发送保持顺序、无 inflight 不写、
//         占位被列表清理后仍可退回
// R4 取消「单纯刷新导致的暂停」（2026-12-24 用户决定）：
//  32  'refresh' 不再是暂停原因（isPauseReason 为假、readQueueState 丢弃、pause 传 refresh 被拒）
//  33  dispatchPrecheck 的接管分支（运行登记命中/本标签页/resume 不询问；询问结果按 mid 生效）
//  34  handleQueueOp('dispatch') 接管：原负责页不在 → started 同 mid；在岗 → foreign；无注入 → foreign
//  35  gate 的③④：加载中每 400ms 重做①②、5 秒上限、无加载不等待
//  （T26/T29 测的 refresh gate 已随该机制删除：T25/T28 改写为①②③④口径）
// 外部复验 Q3 补充：
//  43  claimRecheckDelayMs——让位后到点复查的延时（宽限内＝剩余宽限+余量；无认领/已过宽限/
//      未来时间 → null）
// 用法：node qa/harness/chat-queue-unit.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(import.meta.dirname, '../../package.json'))('esbuild');

const bundle = await build({
  stdin: {
    contents: `
      export * as queue from './src/lib/chat-queue';
      export { replaceMessageByMid, deleteSession, deleteSessionIfEmpty, deleteSessionIfExpired } from './src/lib/sessions';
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

const local = {};
let setLog = []; // 每次 chrome.storage.local.set 写入的键集合
let getLog = []; // 每次 chrome.storage.local.get 读取的键集合
function mockStorage(data) {
  return {
    async set(values) {
      setLog.push(Object.keys(values));
      Object.assign(data, structuredClone(values));
    },
    async get(keys) {
      const list = keys == null ? Object.keys(data) : [keys].flat();
      getLog.push([...list]);
      if (keys == null) return structuredClone(data);
      return Object.fromEntries(list.map((key) => [key, structuredClone(data[key])]));
    },
    async remove(key) {
      for (const k of [].concat(key)) delete data[k];
    },
  };
}
// 必须在 import 打包产物之前装好桩：模块链顶层不允许触碰 chrome，函数体内的调用在运行期解析
globalThis.chrome = { storage: { local: mockStorage(local) } };

const mod = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`
);
const { queue } = mod;

// ---- 结果收集 ----
const results = [];
async function record(id, fn) {
  try {
    await fn();
    results.push({ id, pass: true });
    console.log(`PASS  ${id}`);
  } catch (e) {
    results.push({ id, pass: false, detail: String(e?.message ?? e) });
    console.log(`FAIL  ${id}  -- ${String(e?.stack ?? e).slice(0, 500)}`);
  }
}

// ---- 公共工具 ----
let clock = 1_000_000;
const deps = ({ runMid = undefined } = {}) => ({
  isRunning: () => runMid !== undefined,
  runningMid: () => runMid,
  now: () => (clock += 1000),
});
const op = (payload, d) => queue.handleQueueOp(payload, d);

const qkOf = (id) => 'ps.q.' + id;
function seedSession(id, messages = []) {
  local['ps.s.' + id] = { id, title: '测试会话', createdAt: 1, updatedAt: 1, messages: structuredClone(messages) };
  const idx = (local['ps.sessions'] ??= []);
  if (!idx.includes(id)) idx.push(id);
}
function mkItem(sid, id, content, extra = {}) {
  const { msg, ...rest } = extra;
  return {
    id,
    sessionId: sid,
    source: 'panel',
    pageKey: 'http://127.0.0.1/page',
    msg: { role: 'user', content, ts: 1000, ...(msg ?? {}) },
    ...rest,
  };
}
const lastSetKeys = () => (setLog.length ? [...setLog[setLog.length - 1]].sort() : []);
const sessionOf = (id) => local['ps.s.' + id];
const userMsg = (m) => ({ role: 'user', content: m, ts: 1000 });

// ==================== 1 空闲 submit → sent ====================
await record('T1-submit-idle-sent-single-set', async () => {
  const d = deps();
  seedSession('s1');
  setLog = [];
  const r = await op({ op: 'submit', sessionId: 's1', item: mkItem('s1', 'q1', '第一问') }, d);
  assert.equal(r.mode, 'sent');
  assert.equal(sessionOf('s1').messages.length, 2);
  assert.deepEqual(sessionOf('s1').messages[0], userMsg('第一问'));
  const ph = sessionOf('s1').messages[1];
  assert.equal(ph.role, 'assistant');
  assert.equal(ph.content, '');
  assert.equal(ph.mid, r.mid);
  assert.ok(r.mid, 'sent 返回 mid');
  const q = local[qkOf('s1')];
  assert.equal(q.inflight.mid, r.mid);
  assert.equal(q.inflight.itemId, 'q1');
  assert.equal(q.inflight.userTs, 1000);
  assert.deepEqual(q.items, []);
  assert.equal(setLog.length, 1, '只有一次 set');
  assert.deepEqual(lastSetKeys(), ['ps.q.s1', 'ps.s.s1'], '同一次 set 同时含会话键与队列键');
});

// ==================== 2 忙时 submit → queued（三种忙 + I6 冻结） ====================
await record('T2-submit-busy-queues-in-order', async () => {
  const record0 = { url: 'http://127.0.0.1/page', key: 'k1', title: '页', text: '整页正文', chars: 4, truncated: false, capturedAt: 9 };
  // 2a 运行登记在跑
  const da = deps({ runMid: 'run-1' });
  seedSession('s2a');
  setLog = [];
  const ra = await op({ op: 'submit', sessionId: 's2a', item: mkItem('s2a', 'qa', '登记在跑时提交', { record: record0 }) }, da);
  assert.equal(ra.mode, 'queued');
  assert.equal(setLog.length, 1);
  assert.deepEqual(lastSetKeys(), ['ps.q.s2a'], '忙时只写队列键');
  assert.equal(local[qkOf('s2a')].items.length, 1);
  assert.equal(typeof local[qkOf('s2a')].items[0].createdAt, 'number');
  // I6：record 与 msg 原样冻结
  assert.deepEqual(local[qkOf('s2a')].items[0].record, record0);
  assert.deepEqual(local[qkOf('s2a')].items[0].msg, userMsg('登记在跑时提交'));

  // 2b 有待发送项 → 排在其后
  setLog = [];
  const rb = await op({ op: 'submit', sessionId: 's2a', item: mkItem('s2a', 'qb', '第二条') }, deps());
  assert.equal(rb.mode, 'queued');
  assert.deepEqual(local[qkOf('s2a')].items.map((i) => i.id), ['qa', 'qb']);

  // 2c 有 inflight
  seedSession('s2c');
  const sent = await op({ op: 'submit', sessionId: 's2c', item: mkItem('s2c', 'qx', '在途') }, deps());
  assert.equal(sent.mode, 'sent');
  setLog = [];
  const rc = await op({ op: 'submit', sessionId: 's2c', item: mkItem('s2c', 'qy', '排队') }, deps());
  assert.equal(rc.mode, 'queued');
  assert.deepEqual(local[qkOf('s2c')].items.map((i) => i.id), ['qy']);
});

// ==================== 3 同一 itemId 重复 submit（I3） ====================
await record('T3-submit-item-id-idempotent', async () => {
  const d = deps();
  seedSession('s3');
  await op({ op: 'submit', sessionId: 's3', item: mkItem('s3', 'q1', '只发一次') }, d);
  setLog = [];
  const again = await op({ op: 'submit', sessionId: 's3', item: mkItem('s3', 'q1', '只发一次') }, d);
  assert.equal(again.mode, 'sent');
  assert.equal(setLog.length, 0, '幂等重试不写存储');
  assert.equal(sessionOf('s3').messages.length, 2, '会话里不出现第二条用户消息');
  assert.equal(local[qkOf('s3')].inflight.mid, again.mid);
});

// ==================== 4 上限 full ====================
await record('T4-submit-full-at-cap', async () => {
  const d = deps();
  seedSession('s4');
  await op({ op: 'submit', sessionId: 's4', item: mkItem('s4', 'q0', '在途') }, d); // sent → inflight（忙）
  for (let i = 1; i <= 10; i++) {
    const r = await op({ op: 'submit', sessionId: 's4', item: mkItem('s4', 'q' + i, '第' + i + '条') }, d);
    assert.equal(r.mode, 'queued', '第' + i + '条入队');
  }
  setLog = [];
  const r11 = await op({ op: 'submit', sessionId: 's4', item: mkItem('s4', 'q11', '第11条') }, d);
  assert.equal(r11.mode, 'full');
  assert.equal(setLog.length, 0, 'full 不写入');
  assert.equal(local[qkOf('s4')].items.length, 10, '队列不变');
  assert.deepEqual(local[qkOf('s4')].items.map((i) => i.id), Array.from({ length: 10 }, (_, i) => 'q' + (i + 1)));
});

// ==================== 5 cancel ====================
await record('T5-cancel-queued-ok-inflight-refused', async () => {
  const d = deps();
  seedSession('s5');
  await op({ op: 'submit', sessionId: 's5', item: mkItem('s5', 'qA', '在途') }, d); // sent → inflight
  await op({ op: 'submit', sessionId: 's5', item: mkItem('s5', 'qB', '待发送') }, d); // queued
  setLog = [];
  const ok = await op({ op: 'cancel', sessionId: 's5', itemId: 'qB' }, d);
  assert.equal(ok.ok, true);
  assert.deepEqual(local[qkOf('s5')].items, [], '待发送项已移除');
  assert.equal(setLog.length, 1);
  assert.deepEqual(lastSetKeys(), ['ps.q.s5']);
  const refused = await op({ op: 'cancel', sessionId: 's5', itemId: 'qA' }, d); // inflight 的 itemId
  assert.equal(refused.ok, false, '对 inflight 取消 ok:false');
  const missing = await op({ op: 'cancel', sessionId: 's5', itemId: 'nope' }, d);
  assert.equal(missing.ok, false);
  assert.equal(setLog.length, 1, '取消失败不写存储');
});

// ==================== 6 dispatch 各分支 ====================
await record('T6-dispatch-paused-inflight-busy-empty-fifo', async () => {
  const d = deps();
  // 6a paused 非空 → paused 且不改任何存储
  seedSession('s6');
  await op({ op: 'submit', sessionId: 's6', item: mkItem('s6', 'qA', 'A') }, d);
  await op({ op: 'submit', sessionId: 's6', item: mkItem('s6', 'qB', 'B') }, d);
  await op({ op: 'pause', sessionId: 's6', reason: 'stopped' }, d);
  setLog = [];
  const paused = await op({ op: 'dispatch', sessionId: 's6' }, d);
  assert.equal(paused.mode, 'paused');
  assert.deepEqual(paused.state.paused, ['stopped']);
  assert.equal(setLog.length, 0, 'paused 不写存储');

  // 6b inflight 在跑 → inflight/running:true
  await op({ op: 'resume', sessionId: 's6' }, d);
  const runMid = local[qkOf('s6')].inflight.mid;
  setLog = [];
  const inflight = await op({ op: 'dispatch', sessionId: 's6' }, deps({ runMid }));
  assert.equal(inflight.mode, 'inflight');
  assert.equal(inflight.running, true);
  assert.equal(setLog.length, 0);

  // 6c 运行登记在跑但无 inflight → busy
  const busyState = { items: [mkItem('s6c', 'qz', 'Z', { createdAt: 5 })], paused: [], updatedAt: 5 };
  seedSession('s6c');
  local[qkOf('s6c')] = structuredClone(busyState);
  setLog = [];
  const busy = await op({ op: 'dispatch', sessionId: 's6c' }, deps({ runMid: 'other-mid' }));
  assert.equal(busy.mode, 'busy');
  assert.equal(setLog.length, 0, 'busy 不写存储');

  // 6d 空 → empty
  seedSession('s6d');
  setLog = [];
  const empty = await op({ op: 'dispatch', sessionId: 's6d' }, d);
  assert.equal(empty.mode, 'empty');
  assert.equal(setLog.length, 0);

  // 6e 正常 started：一次 set 完成「写历史＋占位」「出队」「置新 inflight」，FIFO。
  // dispatch 有 inflight 时按 I3 幂等（重复 dispatch 返回同一条），逐次出队需先收尾清 inflight
  //（真实链路即 replaceMessageByMid 收尾，这里走真实函数一并覆盖挂钩）。
  seedSession('s6e');
  await op({ op: 'submit', sessionId: 's6e', item: mkItem('s6e', 'qA', 'A') }, deps({ runMid: 'run-x' })); // 登记在跑 → 入队
  await op({ op: 'submit', sessionId: 's6e', item: mkItem('s6e', 'qB', 'B') }, deps({ runMid: 'run-x' }));
  await op({ op: 'submit', sessionId: 's6e', item: mkItem('s6e', 'qC', 'C') }, deps({ runMid: 'run-x' }));
  const seen = [];
  for (let i = 0; i < 3; i++) {
    setLog = [];
    const r = await op({ op: 'dispatch', sessionId: 's6e' }, d);
    assert.equal(r.mode, 'started');
    seen.push(r.item.msg.content);
    assert.equal(setLog.length, 1, '每次 started 只有一次 set');
    assert.deepEqual(lastSetKeys(), ['ps.q.s6e', 'ps.s.s6e']);
    assert.equal(r.state.items.length, 2 - i);
    assert.equal(r.state.inflight.itemId, ['qA', 'qB', 'qC'][i]);
    assert.equal(sessionOf('s6e').messages.at(-1).mid, r.mid);
    assert.equal(sessionOf('s6e').messages.at(-2).content, seen[i]);
    assert.equal(sessionOf('s6e').messages.at(-1).content, '');
    // dispatch 重试幂等（I3）：inflight 未收尾时重复 dispatch 返回同一条、不新增消息；
    // 续启认领（退回修复 1）落盘：重试只写队列键（刷新认领），不写会话键
    setLog = [];
    const again = await op({ op: 'dispatch', sessionId: 's6e' }, d);
    assert.equal(again.mode, 'started');
    assert.equal(again.mid, r.mid, 'dispatch 重试返回同一 mid');
    assert.equal(again.item.id, r.item.id);
    assert.equal(again.resumed, true, '重试走的是续启路径');
    assert.equal(setLog.length, 1, 'dispatch 重试只写一次');
    assert.deepEqual(lastSetKeys(), ['ps.q.s6e'], 'dispatch 重试只写队列键（认领）');
    assert.equal(sessionOf('s6e').messages.length, 2 * (i + 1), '重试不新增消息');
    assert.equal(again.state.inflight.claim && again.state.inflight.mid === r.mid, true, '重试刷新认领且指向同一在途项');
    // 收尾（真实 replaceMessageByMid 路径）：清 inflight，下一条才可出队；
    // 最后一条收尾后队列全空 → 队列键删除（挂钩与 writeQueueState 同口径）
    setLog = [];
    await mod.replaceMessageByMid('s6e', r.mid, { role: 'assistant', content: '回答' + i, ts: 500 + i, mid: r.mid });
    assert.equal(setLog.length, 1, '收尾一次 set');
    if (i < 2) {
      assert.deepEqual(lastSetKeys(), ['ps.q.s6e', 'ps.s.s6e']);
      assert.equal(local[qkOf('s6e')].inflight, undefined, '收尾清 inflight');
    } else {
      assert.deepEqual(lastSetKeys(), ['ps.s.s6e'], '全空收尾只写会话键');
      assert.equal(local[qkOf('s6e')], undefined, '收尾后队列全空 → 键删除');
    }
  }
  assert.deepEqual(seen, ['A', 'B', 'C'], 'FIFO 出队顺序');
  const emptyEnd = await op({ op: 'dispatch', sessionId: 's6e' }, d);
  assert.equal(emptyEnd.mode, 'empty');
});

// ==================== 7 续启 ====================
await record('T7-dispatch-resume-placeholder-restore-rewritten-foreign', async () => {
  const d = deps();
  // 7a inflight 未在跑且占位仍在 → started；不新增消息；续启认领落盘（退回修复 1：
  // 只写队列键一次，会话键不动）
  seedSession('s7a');
  await op({ op: 'submit', sessionId: 's7a', item: mkItem('s7a', 'q1', '续启问题') }, d);
  const before = structuredClone(sessionOf('s7a'));
  setLog = [];
  const r7a = await op({ op: 'dispatch', sessionId: 's7a' }, d);
  assert.equal(r7a.mode, 'started');
  assert.equal(r7a.resumed, true, '占位仍在的续启带 resumed 标记');
  assert.equal(setLog.length, 1, '只写一次（认领落盘）');
  assert.deepEqual(lastSetKeys(), ['ps.q.s7a'], '占位仍在时只写队列键（认领）');
  assert.deepEqual(sessionOf('s7a'), before, '不新增消息');
  const claim7a = local[qkOf('s7a')].inflight.claim;
  assert.ok(claim7a && typeof claim7a.id === 'string' && claim7a.id.length > 0, '认领已落盘（带随机 id）');
  assert.equal(r7a.mid, local[qkOf('s7a')].inflight.mid);
  assert.equal(r7a.item.id, 'q1');
  assert.deepEqual(r7a.item.msg, userMsg('续启问题'));

  // 7b 占位被清（末尾是该条用户消息）→ started 且补回占位＋认领（同一次 set）
  seedSession('s7b');
  local[qkOf('s7b')] = {
    items: [],
    paused: [],
    inflight: { itemId: 'q1', mid: 'm_ph', userTs: 1000, source: 'panel', at: 5 },
    updatedAt: 5,
  };
  seedSession('s7b', [userMsg('占位被清')]);
  setLog = [];
  const r7b = await op({ op: 'dispatch', sessionId: 's7b' }, d);
  assert.equal(r7b.mode, 'started');
  assert.equal(r7b.resumed, true);
  assert.equal(r7b.mid, 'm_ph');
  assert.equal(setLog.length, 1);
  assert.deepEqual(lastSetKeys(), ['ps.q.s7b', 'ps.s.s7b'], '补占位与认领同一次 set');
  assert.ok(local[qkOf('s7b')].inflight.claim, '认领已落盘');
  const tail = sessionOf('s7b').messages.slice(-2);
  assert.deepEqual(tail[0], userMsg('占位被清'));
  assert.equal(tail[1].role, 'assistant');
  assert.equal(tail[1].mid, 'm_ph');
  assert.equal(tail[1].content, '');
  assert.deepEqual(r7b.item.msg, userMsg('占位被清'));

  // 7c 末尾被改写 → 清 inflift 并继续后续判定（此处 items[0] 直接出队）
  seedSession('s7c', [userMsg('旧问题'), { role: 'assistant', content: '改写后的回答', ts: 2000, mid: 'm_done' }]);
  local[qkOf('s7c')] = {
    items: [structuredClone({ ...mkItem('s7c', 'qX', '下一条', { createdAt: 7 }) })],
    paused: [],
    inflight: { itemId: 'q1', mid: 'm_ph', userTs: 999, source: 'panel', at: 5 },
    updatedAt: 5,
  };
  setLog = [];
  const r7c = await op({ op: 'dispatch', sessionId: 's7c' }, d);
  assert.equal(r7c.mode, 'started');
  assert.equal(r7c.item.id, 'qX');
  assert.equal(local[qkOf('s7c')].inflight.itemId, 'qX', '旧 inflight 已清、新 inflight 就位');
  assert.equal(setLog.length, 1);
  assert.deepEqual(lastSetKeys(), ['ps.q.s7c', 'ps.s.s7c']);

  // 7c' 改写后无待发送且未在跑 → empty 且队列键收敛
  seedSession('s7c2', [{ role: 'assistant', content: '改写', ts: 2000, mid: 'm_done' }]);
  local[qkOf('s7c2')] = { items: [], paused: [], inflight: { itemId: 'q1', mid: 'm_ph', userTs: 999, source: 'panel', at: 5 }, updatedAt: 5 };
  const r7c2 = await op({ op: 'dispatch', sessionId: 's7c2' }, d);
  assert.equal(r7c2.mode, 'empty');
  assert.equal(local[qkOf('s7c2')], undefined, '队列键已删');

  // 7c'' 改写后运行登记在跑 → busy：inflight 已清；清后队列全空 → 队列键按「空即删键」收敛
  seedSession('s7c3', [{ role: 'assistant', content: '改写', ts: 2000, mid: 'm_done' }]);
  local[qkOf('s7c3')] = { items: [], paused: [], inflight: { itemId: 'q1', mid: 'm_ph', userTs: 999, source: 'panel', at: 5 }, updatedAt: 5 };
  const r7c3 = await op({ op: 'dispatch', sessionId: 's7c3' }, deps({ runMid: 'run-y' }));
  assert.equal(r7c3.mode, 'busy');
  assert.equal(r7c3.state.inflight, undefined, '返回状态里 inflight 已清');
  assert.equal(local[qkOf('s7c3')], undefined, '清后全空 → 队列键删除');

  // 7d 属于别的标签页且不带 resume → inflight/foreign，不写任何东西
  seedSession('s7d');
  local[qkOf('s7d')] = {
    items: [],
    paused: [],
    inflight: { itemId: 'q1', mid: 'm_ph', userTs: 1000, source: 'panel', tabId: 7, at: 5 },
    updatedAt: 5,
  };
  seedSession('s7d', [userMsg('别页在途')]);
  setLog = [];
  const foreign = await op({ op: 'dispatch', sessionId: 's7d', tabId: 8 }, d);
  assert.equal(foreign.mode, 'inflight');
  assert.equal(foreign.running, false);
  assert.equal(foreign.foreign, true);
  assert.equal(setLog.length, 0, 'foreign 不写任何东西');
  // 带 resume → 续启（占位被清路径，补回占位）
  setLog = [];
  const resumed = await op({ op: 'dispatch', sessionId: 's7d', tabId: 8, resume: true }, d);
  assert.equal(resumed.mode, 'started');
  assert.equal(resumed.mid, 'm_ph');
  assert.equal(setLog.length, 1);
});

// ==================== 8 pause 幂等 / resume 清空 / resumeReason 只清一个 / 空队列不落键 ====================
await record('T8-pause-resume-resumeReason', async () => {
  const d = deps();
  // 空队列（无待发送项且无在途项）pause 不落键（审查必修 2：不登记会挡住新消息的陈旧原因）
  seedSession('s8');
  setLog = [];
  const p0 = await op({ op: 'pause', sessionId: 's8', reason: 'failed' }, d);
  assert.equal(setLog.length, 0, '空队列 pause 不写');
  assert.deepEqual(p0.state.paused, [], '原样返回');
  assert.equal(local[qkOf('s8')], undefined);
  // 有待发送项时：幂等追加 / 只清一个 / resume 清空（items 保留，键仍在）
  local[qkOf('s8')] = { items: [mkItem('s8', 'qz', '排队', { createdAt: 1 })], paused: [], updatedAt: 1 };
  setLog = [];
  const p1 = await op({ op: 'pause', sessionId: 's8', reason: 'failed' }, d);
  assert.deepEqual(p1.state.paused, ['failed']);
  assert.equal(setLog.length, 1);
  setLog = [];
  const p2 = await op({ op: 'pause', sessionId: 's8', reason: 'failed' }, d);
  assert.equal(setLog.length, 0, 'pause 幂等：已有该原因不写');
  assert.deepEqual(p2.state.paused, ['failed']);
  const p3 = await op({ op: 'pause', sessionId: 's8', reason: 'page' }, d);
  assert.deepEqual(p3.state.paused, ['failed', 'page']);
  const rr = await op({ op: 'resumeReason', sessionId: 's8', reason: 'failed' }, d);
  assert.deepEqual(rr.state.paused, ['page'], 'resumeReason 只清一个');
  const res = await op({ op: 'resume', sessionId: 's8' }, d);
  assert.deepEqual(res.state.paused, [], 'resume 清空');
  assert.equal(local[qkOf('s8')].items.length, 1, '待发送项保留，键仍在');
  // 无 items 无 inflight 但残留陈旧 paused（旧版本数据）→ resume 收敛为全空并删键
  seedSession('s8b');
  local[qkOf('s8b')] = { items: [], paused: ['stopped'], updatedAt: 2 };
  setLog = [];
  const res2 = await op({ op: 'resume', sessionId: 's8b' }, d);
  assert.deepEqual(res2.state.paused, []);
  assert.equal(local[qkOf('s8b')], undefined, '收敛后全空删键');
});

// ==================== 9 收尾挂钩（I7） ====================
await record('T9-finalize-hook-clears-inflight', async () => {
  const d = deps();
  seedSession('s9');
  const sent = await op({ op: 'submit', sessionId: 's9', item: mkItem('s9', 'q1', '在途') }, d);
  setLog = []; getLog = [];
  const updated = await mod.replaceMessageByMid('s9', sent.mid, {
    role: 'assistant', content: '回答完成', ts: 99, mid: sent.mid,
  });
  assert.equal(updated.messages.at(-1).content, '回答完成');
  assert.equal(setLog.length, 1, '会话记录与队列键在同一次 set 里写入');
  assert.deepEqual(lastSetKeys(), ['ps.s.s9'], '全空收尾只写会话键');
  assert.equal(local[qkOf('s9')], undefined, 'inflight 已清且队列全空 → 键删除');

  // 非 inflight 的 mid：追加路径命中钩子但 inflight.mid 不等 → 只写会话键，inflight 保留
  const sent2 = await op({ op: 'submit', sessionId: 's9', item: mkItem('s9', 'q2', '第二条') }, d);
  setLog = [];
  await mod.replaceMessageByMid('s9', 'm_other', { role: 'assistant', content: '别条', ts: 100, mid: 'm_other' });
  assert.equal(setLog.length, 1);
  assert.deepEqual(lastSetKeys(), ['ps.s.s9'], '不命中不多写队列键');
  assert.equal(local[qkOf('s9')].inflight.mid, sent2.mid, 'inflight 保留');

  // 覆盖已完成回复（旧消息非空占位）：钩子不触发，不多读、不多写
  setLog = []; getLog = [];
  await mod.replaceMessageByMid('s9', 'm_other', { role: 'assistant', content: '覆盖完成', ts: 101, mid: 'm_other' });
  assert.equal(getLog.filter((keys) => keys.includes(qkOf('s9'))).length, 0, '不多读队列键');
  assert.deepEqual(lastSetKeys(), ['ps.s.s9'], '不多写队列键');

  // 用户消息形状的写入：钩子不触发
  setLog = []; getLog = [];
  await mod.replaceMessageByMid('s9', 'm_u', { role: 'user', content: '用户消息', ts: 102 });
  assert.equal(getLog.filter((keys) => keys.includes(qkOf('s9'))).length, 0, '不多读队列键');
  assert.deepEqual(lastSetKeys(), ['ps.s.s9']);
});

// ==================== 10 删除会话三条路径都删队列键 ====================
await record('T10-delete-session-removes-queue-key', async () => {
  for (const [id, seedMsgs] of [['d1', [userMsg('x')]], ['d2', []], ['d3', [userMsg('y')]]]) {
    seedSession(id, seedMsgs);
    local[qkOf(id)] = { items: [structuredClone(mkItem(id, 'qz', '排队', { createdAt: 1 }))], paused: [], updatedAt: 1 };
  }
  local['ps.s.d3'].updatedAt = 1; // 令 deleteSessionIfExpired 的 cutoff 判定成立
  await mod.deleteSession('d1');
  await mod.deleteSessionIfEmpty('d2');
  await mod.deleteSessionIfExpired('d3', 2);
  for (const id of ['d1', 'd2', 'd3']) {
    assert.equal(local[qkOf(id)], undefined, id + ' 的队列键已级联删除');
    assert.equal(local['ps.s.' + id], undefined);
  }
});

// ==================== 11 readQueueState 归一化 ====================
await record('T11-readQueueState-normalizes', async () => {
  const empty = queue.emptyQueueState();
  assert.deepEqual(empty, { items: [], paused: [], updatedAt: 0 });
  for (const bad of [undefined, null, 42, 'x', [], {}]) {
    assert.deepEqual(queue.readQueueState(bad), empty, String(bad));
  }
  // 存储里的空状态与「没有键」视为相同
  assert.deepEqual(queue.readQueueState({ items: [], paused: [], updatedAt: 12345 }), empty);
  // 残缺对象：非法条目丢弃、非法原因过滤去重、损坏 inflight 丢弃
  const valid = mkItem('sid', 'ok', '合法', { createdAt: 7 });
  const raw = {
    items: [null, 'junk', { id: 'bad' }, valid, { ...valid, msg: { role: 'assistant', content: 'x', ts: 1 } }],
    paused: ['bogus', 'failed', 'failed', 'page'],
    inflight: 'garbage',
    updatedAt: 'nope',
  };
  const r = queue.readQueueState(raw);
  assert.deepEqual(r.items, [valid]);
  assert.deepEqual(r.paused, ['failed', 'page']);
  assert.equal(r.inflight, undefined);
  assert.equal(r.updatedAt, 0);
  // 合法 inflight 保留
  const okF = { itemId: 'i', mid: 'm', userTs: 1, source: 'quick', at: 2, tabId: 3, stamp: { title: 't' } };
  const r2 = queue.readQueueState({ items: [], paused: [], inflight: okF, updatedAt: 9 });
  assert.deepEqual(r2.inflight, okF);
  assert.deepEqual(r2.items, []);
  // 纯函数：忙判定 / 入队 / 续启核对
  assert.equal(queue.isQueueBusy(empty, false), false);
  assert.equal(queue.isQueueBusy(empty, true), true);
  assert.equal(queue.enqueueItem(empty, valid, 1).mode, 'queued');
  const verdict = queue.sessionTailVerdict(
    [userMsg('q'), { role: 'assistant', content: '', ts: 2, mid: 'm_ph' }],
    { itemId: 'i', mid: 'm_ph', userTs: 1000, source: 'panel', at: 1 },
  );
  assert.equal(verdict, 'placeholder');
});

// ==================== 12 带页面记录的提交 ====================
await record('T12-submit-page-record-reuse-and-replace', async () => {
  const d = deps();
  const rec = (text) => ({ url: 'http://127.0.0.1/p', key: 'k', title: '页', text, chars: text.length, truncated: false, capturedAt: 1 });
  // 12a 同文本复用旧记录：不写页面键
  seedSession('s12a');
  local['ps.pages.s12a'] = { k: rec('同一份正文') };
  setLog = [];
  const rA = await op({ op: 'submit', sessionId: 's12a', item: mkItem('s12a', 'q1', '整页提问', { record: rec('同一份正文') }) }, d);
  assert.equal(rA.mode, 'sent');
  assert.equal(rA.record.text, '同一份正文');
  assert.equal(setLog.length, 1);
  assert.deepEqual(lastSetKeys(), ['ps.q.s12a', 'ps.s.s12a'], '同文本不写页面键');
  assert.equal(local['ps.pages.s12a'].k.capturedAt, 1, '旧记录原样保留');

  // 12b 不同文本覆盖：页面键与队列键/会话键同一次 set
  seedSession('s12b');
  local['ps.pages.s12b'] = { k: rec('旧正文') };
  setLog = [];
  const rB = await op({ op: 'submit', sessionId: 's12b', item: mkItem('s12b', 'q1', '整页提问', { record: rec('新的正文') }) }, d);
  assert.equal(rB.mode, 'sent');
  assert.equal(setLog.length, 1);
  assert.ok(lastSetKeys().includes('ps.pages.s12b'), '页面键随同一次 set 写入');
  assert.equal(local['ps.pages.s12b'].k.text, '新的正文');

  // 12c dispatch 出队时同样遵守复用规则
  seedSession('s12c');
  local['ps.pages.s12c'] = { k: rec('出队同文') };
  const queued = await op(
    { op: 'submit', sessionId: 's12c', item: mkItem('s12c', 'q1', '排队', { record: rec('出队同文') }) },
    deps({ runMid: 'run-1' }),
  );
  assert.equal(queued.mode, 'queued');
  setLog = [];
  const rC = await op({ op: 'dispatch', sessionId: 's12c' }, d);
  assert.equal(rC.mode, 'started');
  assert.equal(setLog.length, 1);
  assert.deepEqual(lastSetKeys(), ['ps.q.s12c', 'ps.s.s12c'], '同文本出队不写页面键');
});

// ==================== 13 同一 itemId 先 queued 再重试（审查必修 1，I3 入队幂等） ====================
await record('T13-submit-queued-idempotent', async () => {
  seedSession('s13');
  const item = mkItem('s13', 'q1', '重试不重复');
  const first = await op({ op: 'submit', sessionId: 's13', item }, deps({ runMid: 'run-1' }));
  assert.equal(first.mode, 'queued');
  assert.deepEqual(local[qkOf('s13')].items.map((i) => i.id), ['q1']);
  setLog = [];
  const again = await op({ op: 'submit', sessionId: 's13', item }, deps({ runMid: 'run-1' }));
  assert.equal(again.mode, 'queued', '重试仍返回 queued');
  assert.equal(setLog.length, 0, '重试不写存储');
  const q = local[qkOf('s13')];
  assert.deepEqual(q.items.map((i) => i.id), ['q1'], 'items 仍只有一条');
  assert.equal(q.items[0].createdAt, first.state.items[0].createdAt, '以首次入队位置为准');
  // 混合幂等：该 id 已在 items 时，即使运行登记已空闲也不再走立即发送
  const idle = await op({ op: 'submit', sessionId: 's13', item }, deps());
  assert.equal(idle.mode, 'queued', '已入队的 itemId 不改走 sent');
  assert.equal(setLog.length, 0);
  assert.equal(local['ps.s.s13'].messages.length, 0, '会话不产生消息');
});

// ==================== 14 空队列不残留暂停原因（审查必修 2） ====================
await record('T14-empty-queue-clears-stale-paused', async () => {
  const d = deps();
  // 14a 取消到「无待发送且无在途」→ paused 清空、键删除
  seedSession('s14a');
  local[qkOf('s14a')] = { items: [mkItem('s14a', 'qB', '待取消', { createdAt: 3 })], paused: ['failed'], updatedAt: 3 };
  setLog = [];
  const c = await op({ op: 'cancel', sessionId: 's14a', itemId: 'qB' }, d);
  assert.equal(c.ok, true);
  assert.deepEqual(c.state.paused, [], '取消到空清 paused');
  assert.equal(local[qkOf('s14a')], undefined, '全空删键');
  // 14b 仍有 inflight 时取消到空不清 paused（不变量只约束「无待发送且无在途」）
  seedSession('s14b');
  local[qkOf('s14b')] = {
    items: [mkItem('s14b', 'qB', 'B', { createdAt: 2 })],
    paused: ['failed'],
    inflight: { itemId: 'qD', mid: 'm_d', userTs: 1000, source: 'panel', at: 5 },
    updatedAt: 5,
  };
  const c2 = await op({ op: 'cancel', sessionId: 's14b', itemId: 'qB' }, d);
  assert.equal(c2.ok, true);
  assert.deepEqual(c2.state.paused, ['failed'], '仍有在途项时 paused 保留');
  assert.equal(local[qkOf('s14b')].paused.length, 1);
  // 14c 空队列 pause 不落键（T8 已覆盖一例，这里补「刚清空后立刻 pause」的时序）
  seedSession('s14c');
  local[qkOf('s14c')] = { items: [mkItem('s14c', 'qC', 'C', { createdAt: 4 })], paused: [], updatedAt: 4 };
  await op({ op: 'cancel', sessionId: 's14c', itemId: 'qC' }, d); // 取消到空 → 键删除
  setLog = [];
  const p = await op({ op: 'pause', sessionId: 's14c', reason: 'failed' }, d);
  assert.equal(setLog.length, 0, '清空后 pause 不写');
  assert.deepEqual(p.state.paused, []);
  assert.equal(local[qkOf('s14c')], undefined);
  // 14d 整条链路：入队 B → 失败暂停 → 取消 B → 直接发 D → 生成中入队 E → D 收尾 → E 正常自动分发
  seedSession('s14d');
  await op({ op: 'submit', sessionId: 's14d', item: mkItem('s14d', 'qB', 'B') }, deps({ runMid: 'run-1' }));
  await op({ op: 'pause', sessionId: 's14d', reason: 'failed' }, d);
  assert.deepEqual(local[qkOf('s14d')].paused, ['failed']);
  await op({ op: 'cancel', sessionId: 's14d', itemId: 'qB' }, d);
  assert.equal(local[qkOf('s14d')], undefined, '取消到空键删除、paused 不残留');
  const sentD = await op({ op: 'submit', sessionId: 's14d', item: mkItem('s14d', 'qD', 'D') }, d);
  assert.equal(sentD.mode, 'sent');
  await op({ op: 'submit', sessionId: 's14d', item: mkItem('s14d', 'qE', 'E') }, d); // D 生成中 → 入队
  await mod.replaceMessageByMid('s14d', sentD.mid, { role: 'assistant', content: 'D答', ts: 9, mid: sentD.mid });
  const disp = await op({ op: 'dispatch', sessionId: 's14d' }, d);
  assert.equal(disp.mode, 'started', '不被陈旧 paused 挡住');
  assert.equal(disp.item.id, 'qE');
});

// ==================== 15 item.sessionId 与目标会话不符被拒（审查必修 3） ====================
await record('T15-submit-session-id-mismatch-rejected', async () => {
  seedSession('s15');
  const bad = { ...mkItem('s15', 'q1', 'x'), sessionId: 'other-session' };
  await assert.rejects(
    op({ op: 'submit', sessionId: 's15', item: bad }, deps()),
    (e) => e instanceof Error && e.message === '无效的队列条目',
  );
  assert.equal(local['ps.s.s15'].messages.length, 0, '未写入会话');
  assert.equal(local[qkOf('s15')], undefined, '未写队列');
});

// ==================== 16 续启核对：占位在但用户消息 ts 不符 → 按 rewritten 处理（审查必修 3） ====================
await record('T16-resume-user-ts-mismatch-rewritten', async () => {
  const d = deps();
  // 末尾是该 inflight 的空占位，但其前面的用户消息 ts 与 inflight.userTs 不符 → 不续跑
  seedSession('s16', [userMsg('旧问题'), { role: 'assistant', content: '', ts: 2000, mid: 'm_ph' }]);
  local[qkOf('s16')] = {
    items: [],
    paused: [],
    inflight: { itemId: 'q1', mid: 'm_ph', userTs: 999, source: 'panel', at: 5 },
    updatedAt: 5,
  };
  setLog = [];
  const r = await op({ op: 'dispatch', sessionId: 's16' }, d);
  assert.equal(r.mode, 'empty', '不续跑：清 inflight 后无待发送项');
  assert.equal(local[qkOf('s16')], undefined, 'inflight 已清、全空删键');
  // 变体：清 inflight 后有待发送项 → 继续出队下一条
  seedSession('s16b', [userMsg('旧问题'), { role: 'assistant', content: '', ts: 2000, mid: 'm_ph' }]);
  local[qkOf('s16b')] = {
    items: [mkItem('s16b', 'qX', '下一条', { createdAt: 7 })],
    paused: [],
    inflight: { itemId: 'q1', mid: 'm_ph', userTs: 999, source: 'panel', at: 5 },
    updatedAt: 5,
  };
  const r2 = await op({ op: 'dispatch', sessionId: 's16b' }, d);
  assert.equal(r2.mode, 'started');
  assert.equal(r2.item.id, 'qX', '清 inflight 后继续出队');
  assert.equal(local[qkOf('s16b')].inflight.itemId, 'qX');
});

// ==================== 17–22 queue.op requeue（预审补充：busy 拒绝后的原样退回） ====================
await record('T17-requeue-returns-item-to-head', async () => {
  const d = deps();
  seedSession('s17');
  const sent = await op({ op: 'submit', sessionId: 's17', item: mkItem('s17', 'q1', '被拒的这一条') }, d);
  assert.equal(sent.mode, 'sent');
  setLog = [];
  const r = await op({ op: 'requeue', sessionId: 's17' }, d);
  assert.equal(r.ok, true);
  assert.equal(r.requeued, true, '该条退回队首');
  assert.equal(setLog.length, 1, '会话与队列同一次 set');
  assert.deepEqual(lastSetKeys(), ['ps.q.s17', 'ps.s.s17']);
  assert.deepEqual(sessionOf('s17').messages, [], '该轮用户消息与空占位已摘掉');
  const q = local[qkOf('s17')];
  assert.equal(q.inflight, undefined);
  assert.equal(q.items.length, 1);
  assert.equal(q.items[0].id, 'q1');
  assert.deepEqual(q.items[0].msg, userMsg('被拒的这一条'));
  // 退回后 dispatch 重新发出该条（FIFO 从头）
  const disp = await op({ op: 'dispatch', sessionId: 's17' }, d);
  assert.equal(disp.mode, 'started');
  assert.equal(disp.item.id, 'q1');
});

await record('T18-requeue-answered-turn-only-clears-inflight', async () => {
  const d = deps();
  seedSession('s18', [userMsg('旧问题'), { role: 'assistant', content: '已被接管收尾的回答', ts: 2000, mid: 'm_ph' }]);
  local[qkOf('s18')] = { items: [], paused: [], inflight: { itemId: 'q1', mid: 'm_ph', userTs: 999, source: 'panel', at: 5 }, updatedAt: 5 };
  setLog = [];
  const r = await op({ op: 'requeue', sessionId: 's18' }, d);
  assert.equal(r.requeued, false, '已被回答的轮次不退回');
  assert.equal(sessionOf('s18').messages.length, 2, '消息保留');
  assert.equal(r.state.inflight, undefined, 'inflight 已清');
  assert.equal(local[qkOf('s18')], undefined, '清后队列全空 → 键删除');
});

await record('T19-requeue-rewritten-tail-clears-inflight', async () => {
  seedSession('s19', [{ role: 'assistant', content: '别的操作改写的', ts: 2000, mid: 'm_done' }]);
  local[qkOf('s19')] = { items: [], paused: [], inflight: { itemId: 'q1', mid: 'm_ph', userTs: 999, source: 'panel', at: 5 }, updatedAt: 5 };
  const r = await op({ op: 'requeue', sessionId: 's19' }, deps());
  assert.equal(r.requeued, false, '末尾对不上不退回');
  assert.equal(r.state.inflight, undefined);
  assert.equal(local[qkOf('s19')], undefined, '清后队列全空 → 键删除');
});

await record('T20-requeue-queued-items-kept-in-order', async () => {
  const d = deps();
  seedSession('s20');
  await op({ op: 'submit', sessionId: 's20', item: mkItem('s20', 'qA', 'A') }, d);
  await op({ op: 'submit', sessionId: 's20', item: mkItem('s20', 'qB', 'B') }, d); // 忙 → 入队
  const r = await op({ op: 'requeue', sessionId: 's20' }, d);
  assert.equal(r.requeued, true);
  assert.deepEqual(local[qkOf('s20')].items.map((i) => i.id), ['qA', 'qB'], '退回到队首、原待发送保持顺序');
  const disp = await op({ op: 'dispatch', sessionId: 's20' }, d);
  assert.equal(disp.mode, 'started');
  assert.equal(disp.item.id, 'qA');
});

await record('T21-requeue-without-inflight-noop', async () => {
  seedSession('s21');
  local[qkOf('s21')] = { items: [], paused: [], updatedAt: 5 };
  setLog = [];
  const r = await op({ op: 'requeue', sessionId: 's21' }, deps());
  assert.equal(r.requeued, false);
  assert.equal(setLog.length, 0, '无 inflight 不写');
});

await record('T22-requeue-after-placeholder-cleaned', async () => {
  seedSession('s22', [userMsg('占位被清的问题')]);
  local[qkOf('s22')] = { items: [], paused: [], inflight: { itemId: 'q1', mid: 'm_ph', userTs: 1000, source: 'quick', at: 5 }, updatedAt: 5 };
  const r = await op({ op: 'requeue', sessionId: 's22' }, deps());
  assert.equal(r.requeued, true, '占位不在但用户消息在尾 → 退回');
  assert.deepEqual(sessionOf('s22').messages, [], '用户消息摘掉');
  assert.equal(local[qkOf('s22')].items[0].source, 'quick');
});

await record('T23-requeue-preserves-original-item', async () => {
  const d = deps();
  seedSession('s23');
  const original = {
    id: 'q1',
    sessionId: 's23',
    createdAt: 42,
    source: 'quick',
    pageKey: 'http://site/page-key',
    msg: { role: 'user', content: '带邮戳的问题', ts: 1000, stamp: { title: '邮戳页', url: 'http://stamp-url/', text: '' } },
    record: { url: 'http://stamp-url/', key: 'k', title: '邮戳页', text: '正文', chars: 2, truncated: false, capturedAt: 1 },
  };
  const sent = await op({ op: 'submit', sessionId: 's23', item: original }, d);
  assert.equal(sent.mode, 'sent');
  const r = await op({ op: 'requeue', sessionId: 's23', item: original }, d);
  assert.equal(r.requeued, true);
  const requeued = local[qkOf('s23')].items[0];
  assert.equal(requeued.id, 'q1');
  assert.equal(requeued.pageKey, 'http://site/page-key', 'pageKey 原样保留（不由邮戳反推）');
  assert.deepEqual(requeued.record, original.record, 'record 原样保留');
  assert.equal(requeued.source, 'quick');
  assert.equal(requeued.createdAt, 42);
  // 不带 item → 旧口径由邮戳 URL 还原
  await op({ op: 'cancel', sessionId: 's23', itemId: 'q1' }, d);
  const sent2 = await op(
    { op: 'submit', sessionId: 's23', item: { ...original, id: 'q2', msg: { ...original.msg, content: '第二条' } } },
    d,
  );
  assert.equal(sent2.mode, 'sent', 'q1 已取消 → q2 立即发送');
  const r2 = await op({ op: 'requeue', sessionId: 's23' }, d);
  assert.equal(r2.requeued, true);
  assert.equal(local[qkOf('s23')].items[0].pageKey, 'http://stamp-url/', '无 item 时按邮戳 URL 还原');
});

// ==================== 24–31 外部复验退回 Q1：提交页身份（R1–R4） ====================
// 名词：提交页＝提交该条待发送问题的标签页（条目 fromTabId，按标签身份不按网址）；
// 同址页＝当前网址等于队首条目网址的任一标签页；旁观页＝两者皆非。
// R1 自动接续：调用方是提交页/旧数据/无标签上下文 → 旧行为（legacy）；旁观页且提交页在岗
// → yield（静默让位）；旁观页且提交页不在岗/询问未知 → 旧行为（兜底 page 暂停）。
// R2 启动登记：本文档是提交页/旧数据 → 登记 refresh；提交页在岗 → 不登记；
// 提交页不在岗且本文档网址＝队首网址 → 登记；其余（旁观页刷新）→ 不登记。
// R3 转移：某标签页成功分发后，其余同网址条目的提交页改记为该标签页。
// R4 兼容：条目无提交页信息一律按改动前行为处理，不卡住。

await record('T24-normalize-keeps-valid-fromTabId', async () => {
  // 合法 fromTabId 经 readQueueState 归一保留；非法（非有限数字）剔除不丢条目；缺省 undefined
  const stored = (id, content, fromTabId) => ({
    ...mkItem('s24', id, content),
    createdAt: 5,
    ...(fromTabId === undefined ? {} : { fromTabId }),
  });
  local[qkOf('s24')] = {
    items: [stored('q1', '带合法提交页', 7), stored('q2', '带非法提交页', 'tab-x'), stored('q3', '旧数据无提交页')],
    paused: [],
    updatedAt: 5,
  };
  const st = queue.readQueueState(local[qkOf('s24')]);
  assert.equal(st.items.length, 3, '非法 fromTabId 不丢条目');
  assert.equal(st.items[0].fromTabId, 7, '合法 fromTabId 保留');
  assert.equal(st.items[1].fromTabId, undefined, '非法 fromTabId 剔除（按旧数据处理）');
  assert.equal(st.items[2].fromTabId, undefined, '缺省即 undefined');
  // submit 注入 tabId（后台 sender.tab.id）→ 入队条目带上提交页（忙态入队：isRunning 注入真）
  const d = deps({ runMid: 'busy-1' });
  seedSession('s24b');
  const r = await op({ op: 'submit', sessionId: 's24b', item: mkItem('s24b', 'q1', '带标签提交'), tabId: 42 }, d);
  assert.equal(r.mode, 'queued');
  assert.equal(local[qkOf('s24b')].items[0].fromTabId, 42, 'submit 的 tabId 记入条目');
  const r2 = await op({ op: 'submit', sessionId: 's24b', item: mkItem('s24b', 'q2', '无标签提交') }, d);
  assert.equal(r2.mode, 'queued');
  assert.equal(local[qkOf('s24b')].items[1].fromTabId, undefined, '无 tabId 上下文不登记');
});

await record('T25-page-gate-verdict-branches', async () => {
  const first = { ...mkItem('s25', 'q1', '队首'), fromTabId: 11, pageKey: 'http://site/page' };
  const duty = (v) => async () => v;
  // R5：同址页（当前网址＝队首网址）→ proceed，不管是不是提交页（快路径在前，不询问）
  assert.equal(await queue.pageGateVerdict({ callerTabId: 22, callerPageKey: 'http://site/page', first, submitterOnDuty: duty(false) }), 'proceed');
  // 提交页在岗（①应答网址＝队首网址）→ yield
  assert.equal(await queue.pageGateVerdict({ callerTabId: 22, callerPageKey: 'http://o/other', first, submitterOnDuty: duty(true) }), 'yield');
  // 无标签上下文（扩展页发起）→ legacy
  assert.equal(await queue.pageGateVerdict({ callerTabId: undefined, callerPageKey: 'http://o/other', first, submitterOnDuty: duty(true) }), 'legacy');
  // 提交页自己离页（调用方＝提交页，①应答异址＝不在岗）→ legacy（F/G 照旧登记 page）
  assert.equal(await queue.pageGateVerdict({ callerTabId: 11, callerPageKey: 'http://o/elsewhere', first, submitterOnDuty: duty(false) }), 'legacy');
  // 旁观页 + 提交页不在岗 + 无②③注入 → legacy（兜底：400ms 窗口后 page 暂停）
  assert.equal(await queue.pageGateVerdict({ callerTabId: 22, callerPageKey: 'http://o/other', first, submitterOnDuty: duty(false) }), 'legacy');
  // 旁观页 + 询问未知（应答超时/缺 probeTab）→ legacy（保守）
  assert.equal(await queue.pageGateVerdict({ callerTabId: 22, callerPageKey: 'http://o/other', first, submitterOnDuty: duty('unknown') }), 'legacy');
  // ②广播：有活着的标签页报告在队首网址 → yield
  assert.equal(await queue.pageGateVerdict({
    callerTabId: 22, callerPageKey: 'http://o/other', first, submitterOnDuty: duty(false),
    anyTabOnPage: async () => true, anyTabLoading: async () => false,
  }), 'yield');
  // 旧数据（条目无提交页信息）：①跳过 → ②广播有同址活页 → yield（不再一律 legacy）
  assert.equal(await queue.pageGateVerdict({
    callerTabId: 22, callerPageKey: 'http://o/other', first: { ...mkItem('s25', 'q1', '旧数据'), pageKey: 'http://site/page' }, submitterOnDuty: duty(true),
    anyTabOnPage: async () => true, anyTabLoading: async () => false,
  }), 'yield');
  // 旧数据 + 广播无应答 + 无标签页在加载 → legacy
  assert.equal(await queue.pageGateVerdict({
    callerTabId: 22, callerPageKey: 'http://o/other', first: { ...mkItem('s25', 'q1', '旧数据'), pageKey: 'http://site/page' }, submitterOnDuty: duty(false),
    anyTabOnPage: async () => false, anyTabLoading: async () => false,
  }), 'legacy');
  // 队首为空 → proceed
  assert.equal(await queue.pageGateVerdict({ callerTabId: 22, callerPageKey: 'http://o/other', first: undefined, submitterOnDuty: duty(true) }), 'proceed');
});

await record('T27-transfer-ownership-on-dispatch-r3', async () => {
  const d = deps();
  seedSession('s27');
  // 原页 tab=1 提交同址 B、C 与异址 D；同址第二页 tab=2 分发 B → C 转移给 2，异址 D 不动
  await op({ op: 'submit', sessionId: 's27', item: { ...mkItem('s27', 'qB', '同址B'), pageKey: 'http://site/page', fromTabId: 1 } }, { ...d, isRunning: () => true, runningMid: () => 'run' });
  await op({ op: 'submit', sessionId: 's27', item: { ...mkItem('s27', 'qC', '同址C'), pageKey: 'http://site/page', fromTabId: 1 } }, d);
  await op({ op: 'submit', sessionId: 's27', item: { ...mkItem('s27', 'qD', '异址D'), pageKey: 'http://site/else', fromTabId: 3 } }, d);
  const disp = await op({ op: 'dispatch', sessionId: 's27', tabId: 2 }, d);
  assert.equal(disp.mode, 'started');
  assert.equal(disp.item.id, 'qB');
  const items = local[qkOf('s27')].items;
  assert.deepEqual(items.map((i) => i.id), ['qC', 'qD'], '顺序保持');
  assert.equal(items[0].fromTabId, 2, '同址条目 C 的提交页转移给分发标签页（R3）');
  assert.equal(items[1].fromTabId, 3, '异址条目 D 的提交页不动');
  // 无标签上下文的分发不转移（无从证明在岗）；先模拟 B…此处 qB 的收尾（I7 由收尾链路清 inflight）
  delete local[qkOf('s27')].inflight;
  const disp2 = await op({ op: 'dispatch', sessionId: 's27' }, d);
  assert.equal(disp2.mode, 'started');
  assert.equal(local[qkOf('s27')].items[0].fromTabId, 3, '无 tabId 的分发不改归属');
});

await record('T28-queue-op-gate-dispatch-integration', async () => {
  seedSession('s28');
  const state = { items: [{ ...mkItem('s28', 'q1', '队首'), createdAt: 5, pageKey: 'http://site/page', fromTabId: 11 }], paused: [], updatedAt: 5 };
  local[qkOf('s28')] = structuredClone(state);
  const gateDispatch = (payloadDeps) => op({ op: 'gate', mode: 'dispatch', sessionId: 's28', tabId: 22, pageKey: 'http://o/other' }, { ...deps(), ...payloadDeps });
  // 旁观页 + 提交页在岗（应答网址匹配）→ yield（①）
  const onDuty = { async probeTab(tabId, msg) { assert.equal(tabId, 11); assert.equal(msg.type, 'queue.pageProbe'); return { ok: true, pageKey: 'http://site/page' }; } };
  setLog = [];
  const r1 = await gateDispatch(onDuty);
  assert.equal(r1.verdict, 'yield');
  assert.equal(r1.running, false, 'gate 返回 running（退回修复 4：page 复查守卫用）');
  assert.equal(setLog.length, 0, 'gate 只读不写');
  // gate 的 running 反映运行登记：会话在跑 → running=true（排队场景的 gate 查询同源）
  local[qkOf('s28')] = structuredClone(state);
  const rRun = await gateDispatch({ ...deps({ runMid: 'run-z' }), ...onDuty });
  assert.equal(rRun.running, true, '运行登记在跑 → running=true');
  // 旁观页 + 提交页不在岗（应答网址不匹配）+ 无②③注入 → legacy
  const offDuty = { async probeTab() { return { ok: true, pageKey: 'http://site/elsewhere' }; } };
  assert.equal((await gateDispatch(offDuty)).verdict, 'legacy');
  // 提交页不在岗 + ②广播有活着的同址页 → yield
  assert.equal((await gateDispatch({ ...offDuty, probeAllTabs: async () => [{ ok: true, pageKey: 'http://site/page' }] })).verdict, 'yield');
  // ②广播全部无应答 → legacy
  assert.equal((await gateDispatch({ ...offDuty, probeAllTabs: async () => [] })).verdict, 'legacy');
  // ②广播应答里没有匹配网址的（都在别处）→ legacy
  assert.equal((await gateDispatch({ ...offDuty, probeAllTabs: async () => [{ ok: true, pageKey: 'http://o/z' }, undefined] })).verdict, 'legacy');
  // 应答超时（undefined）→ legacy
  const timeout = { async probeTab() { return undefined; } };
  assert.equal((await gateDispatch(timeout)).verdict, 'legacy');
  // 无 probeTab（注入缺失）→ legacy
  assert.equal((await gateDispatch({})).verdict, 'legacy');
  // 同址 → proceed（不询问、不广播）
  let probed = 0;
  let broadcast = 0;
  assert.equal((await op({ op: 'gate', mode: 'dispatch', sessionId: 's28', tabId: 22, pageKey: 'http://site/page' }, { ...deps(), async probeTab() { probed++; return { ok: true, pageKey: 'http://site/page' }; }, async probeAllTabs() { broadcast++; return []; } })).verdict, 'proceed');
  assert.equal(probed, 0, '同址分发不询问提交页');
  assert.equal(broadcast, 0, '同址分发不广播');
  // 提交页自己离页（G：调用方＝提交页，应答异址＝不在岗）→ 无②③注入 → legacy（F/G 不变）
  let probed2 = 0;
  const selfOffPage = { async probeTab() { probed2++; return { ok: true, pageKey: 'http://o/elsewhere' }; } };
  assert.equal((await op({ op: 'gate', mode: 'dispatch', sessionId: 's28', tabId: 11, pageKey: 'http://o/elsewhere' }, { ...deps(), ...selfOffPage })).verdict, 'legacy');
  assert.equal(probed2, 1, '提交页自己离页按①询问');
  // 提交页自己（应答仍在条目网址）→ ①在岗 → yield
  const selfOnPage = { async probeTab() { return { ok: true, pageKey: 'http://site/page' }; } };
  assert.equal((await op({ op: 'gate', mode: 'dispatch', sessionId: 's28', tabId: 11, pageKey: 'http://o/elsewhere' }, { ...deps(), ...selfOnPage })).verdict, 'yield');
  // 队列空 → proceed
  local[qkOf('s28')] = { items: [], paused: [], updatedAt: 5 };
  assert.equal((await gateDispatch({})).verdict, 'proceed');
  // 旧数据无 fromTabId：不再一律 legacy——②广播有活同址页 → yield；无广播注入 → legacy
  local[qkOf('s28')] = { items: [{ ...mkItem('s28', 'q2', '旧数据'), createdAt: 5, pageKey: 'http://site/page' }], paused: [], updatedAt: 5 };
  assert.equal((await gateDispatch({ ...onDuty, probeAllTabs: async () => [{ ok: true, pageKey: 'http://site/page' }] })).verdict, 'yield');
  assert.equal((await gateDispatch(onDuty)).verdict, 'legacy');
});

await record('T30-requeue-preserves-fromTabId', async () => {
  const d = deps();
  // 真实「出队新条目被 busy 拒 → requeue 退回」路径（R5 不变）：出队 inflight 无认领，
  // requeue 原样保留提交页身份
  seedSession('s30');
  const queuedItem = { ...mkItem('s30', 'q1', '出队条目', { createdAt: 5 }), fromTabId: 9 };
  local[qkOf('s30')] = { items: [structuredClone(queuedItem)], paused: [], updatedAt: 5 };
  const disp = await op({ op: 'dispatch', sessionId: 's30', tabId: 9 }, d);
  assert.equal(disp.mode, 'started');
  assert.equal(disp.resumed, undefined, '出队路径无 resumed 标记');
  assert.equal(local[qkOf('s30')].inflight.claim, undefined, '出队路径不写认领');
  setLog = [];
  const r = await op({ op: 'requeue', sessionId: 's30', item: disp.item }, d);
  assert.equal(r.requeued, true);
  assert.equal(local[qkOf('s30')].items[0].fromTabId, 9, 'requeue 原样保留提交页身份');
  // submit 立即发送不写认领（认领只属于续启路径）
  seedSession('s30b');
  const sent = await op({ op: 'submit', sessionId: 's30b', item: mkItem('s30b', 'q1', '立即发送'), tabId: 9 }, d);
  assert.equal(sent.mode, 'sent');
  assert.equal(local[qkOf('s30b')].inflight.claim, undefined, 'submit 立即发送不写认领');
});

await record('T31-gate-unknown-session-safe', async () => {
  // 会话不存在/队列键缺失：gate 只读不建键、不给调用方制造副作用
  const r = await op({ op: 'gate', mode: 'dispatch', sessionId: 's-none', tabId: 1, pageKey: 'http://x/' }, deps());
  assert.equal(r.verdict, 'proceed', '无队列键 → proceed（后续 dispatch 自然 empty）');
  assert.equal(local[qkOf('s-none')], undefined, 'gate 不建键');
});

// ==================== 32–35 取消刷新暂停（R4，2026-12-24 用户决定） ====================

await record('T32-refresh-reason-removed-and-rejected', async () => {
  // 'refresh' 不再是暂停原因：isPauseReason 为假、readQueueState 丢弃——
  // 只有这一个原因的队列自动继续（paused 清空），与别的原因并存时保留其余
  assert.equal(queue.isPauseReason('refresh'), false);
  const item = mkItem('s32', 'q1', '排队', { createdAt: 5 });
  assert.deepEqual(queue.readQueueState({ items: [item], paused: ['refresh'], updatedAt: 5 }).paused, [], 'refresh 被丢弃 → 自动继续');
  assert.deepEqual(queue.readQueueState({ items: [item], paused: ['refresh', 'stopped'], updatedAt: 5 }).paused, ['stopped'], 'refresh 丢弃、stopped 保留');
  assert.deepEqual(queue.readQueueState({ items: [item], paused: ['stopped', 'refresh', 'page'], updatedAt: 5 }).paused, ['stopped', 'page'], '多原因混排时只丢 refresh');
  // pause 传 refresh 被拒
  seedSession('s32');
  local[qkOf('s32')] = { items: [structuredClone(item)], paused: [], updatedAt: 5 };
  setLog = [];
  await assert.rejects(
    op({ op: 'pause', sessionId: 's32', reason: 'refresh' }, deps()),
    (e) => e instanceof Error && e.message.includes('无效的暂停原因'),
  );
  assert.equal(setLog.length, 0, '被拒后不写存储');
});

await record('T33-dispatch-precheck-owner-probe-branch', async () => {
  // inflight 属于别的标签页（tabId=7）、调用方 tabId=8、无 resume → 待询问（不再直接 foreign）
  const state = { items: [], paused: [], inflight: { itemId: 'q1', mid: 'm_ph', userTs: 1000, source: 'panel', tabId: 7, at: 5 }, updatedAt: 5 };
  const pre = queue.dispatchPrecheck(state, { runningMid: undefined, tabId: 8 });
  assert.equal(pre.kind, 'owner-probe');
  assert.deepEqual(pre.inflight, state.inflight);
  // 运行登记命中 → inflight/running（不询问）
  assert.deepEqual(queue.dispatchPrecheck(state, { runningMid: 'm_ph', tabId: 8 }), { kind: 'inflight', running: true });
  // 属于本标签页 → resume-check（不询问）
  assert.equal(queue.dispatchPrecheck(state, { runningMid: undefined, tabId: 7 }).kind, 'resume-check');
  // inflight 无 tabId → resume-check（不询问）
  const noTab = { ...state, inflight: { ...state.inflight, tabId: undefined } };
  assert.equal(queue.dispatchPrecheck(noTab, { runningMid: undefined, tabId: 8 }).kind, 'resume-check');
  // 带 resume → resume-check（手动「继续」不询问）
  assert.equal(queue.dispatchPrecheck(state, { runningMid: undefined, tabId: 8, resume: true }).kind, 'resume-check');
  // 询问结果生效：alive → foreign；dead → resume-check；mid 已变 → 忽略询问结果按最新判定
  assert.deepEqual(queue.dispatchPrecheck(state, { tabId: 8, probeOutcome: { mid: 'm_ph', alive: true } }), { kind: 'inflight', running: false, foreign: true });
  assert.equal(queue.dispatchPrecheck(state, { tabId: 8, probeOutcome: { mid: 'm_ph', alive: false } }).kind, 'resume-check');
  assert.equal(queue.dispatchPrecheck(state, { tabId: 8, probeOutcome: { mid: 'm_other', alive: false } }).kind, 'owner-probe', '询问结果只对同一 mid 生效');
});

await record('T34-dispatch-takeover-when-owner-gone', async () => {
  const d = deps();
  // 原负责标签页已不在（询问无应答）→ 接管：续启核对（占位仍在 → started、同 mid、不写存储）
  seedSession('s34', [userMsg('接管问题'), { role: 'assistant', content: '', ts: 2000, mid: 'm_ph' }]);
  local[qkOf('s34')] = { items: [], paused: [], inflight: { itemId: 'q1', mid: 'm_ph', userTs: 1000, source: 'panel', tabId: 7, at: 5 }, updatedAt: 5 };
  let asked = 0;
  setLog = [];
  const r = await op({ op: 'dispatch', sessionId: 's34', tabId: 8 }, { ...d, async probeOwner(inflight) { asked++; assert.equal(inflight.mid, 'm_ph'); return undefined; } });
  assert.equal(r.mode, 'started', '原负责页不在 → 接管续启');
  assert.equal(r.resumed, true, '接管续启带 resumed 标记');
  assert.equal(r.mid, 'm_ph', '接管后返回同一 mid');
  assert.equal(asked, 1, '只询问一次');
  assert.equal(setLog.length, 1, '只写一次（认领落盘）');
  assert.deepEqual(lastSetKeys(), ['ps.q.s34'], '占位仍在时只写队列键（认领）');
  assert.equal(local[qkOf('s34')].inflight.tabId, 8, '接管后 inflight.tabId 改记接管方');
  // 原负责页还在（应答 ok 且 pageKey＝邮戳去 hash）→ 维持现状 foreign、不接管、不写
  seedSession('s34b', [userMsg('别页在途'), { role: 'assistant', content: '', ts: 2000, mid: 'm_ph' }]);
  local[qkOf('s34b')] = { items: [], paused: [], inflight: { itemId: 'q1', mid: 'm_ph', userTs: 1000, source: 'panel', tabId: 7, at: 5, stamp: { title: 't', url: 'http://site/page#x', text: '' } }, updatedAt: 5 };
  setLog = [];
  const alive = await op({ op: 'dispatch', sessionId: 's34b', tabId: 8 }, { ...d, async probeOwner() { return { ok: true, pageKey: 'http://site/page' }; } });
  assert.deepEqual(alive, { mode: 'inflight', state: alive.state, running: false, foreign: true }, '原负责页在岗 → foreign');
  assert.equal(setLog.length, 0, 'foreign 不写任何东西');
  // 邮戳对不上（应答 ok 但异址）→ 接管
  const mismatch = await op({ op: 'dispatch', sessionId: 's34b', tabId: 8 }, { ...d, async probeOwner() { return { ok: true, pageKey: 'http://site/elsewhere' }; } });
  assert.equal(mismatch.mode, 'started', '应答网址不符 → 接管');
  // 无邮戳网址（inflight 无 stamp）→ 应答 ok 即算在
  seedSession('s34c', [userMsg('别页在途'), { role: 'assistant', content: '', ts: 2000, mid: 'm_ph' }]);
  local[qkOf('s34c')] = { items: [], paused: [], inflight: { itemId: 'q1', mid: 'm_ph', userTs: 1000, source: 'panel', tabId: 7, at: 5 }, updatedAt: 5 };
  const aliveNoStamp = await op({ op: 'dispatch', sessionId: 's34c', tabId: 8 }, { ...d, async probeOwner() { return { ok: true, pageKey: 'whatever' }; } });
  assert.deepEqual(aliveNoStamp, { mode: 'inflight', state: aliveNoStamp.state, running: false, foreign: true }, '无邮戳时 ok 应答即在岗');
  // 运行登记命中时不询问（先于 owner-probe）
  let asked2 = 0;
  const runningFirst = await op({ op: 'dispatch', sessionId: 's34c', tabId: 8 }, { ...deps({ runMid: 'm_ph' }), async probeOwner() { asked2++; return undefined; } });
  assert.equal(runningFirst.mode, 'inflight');
  assert.equal(runningFirst.running, true);
  assert.equal(asked2, 0, '运行登记命中不询问');
  // 属于本标签页时不询问（sameTab → 直接续启接管）
  let asked3 = 0;
  const selfTab = await op({ op: 'dispatch', sessionId: 's34c', tabId: 7 }, { ...d, async probeOwner() { asked3++; return undefined; } });
  assert.equal(selfTab.mode, 'started');
  assert.equal(asked3, 0, '属于本标签页不询问');
  // 无 probeOwner 注入 → 保守维持现状（等原负责页，不接管）
  const noProbe = await op({ op: 'dispatch', sessionId: 's34c', tabId: 8 }, d);
  assert.equal(noProbe.mode, 'inflight');
  assert.equal(noProbe.foreign, true);
});

await record('T35-gate-dispatch-wait-loop', async () => {
  const first = { ...mkItem('s35', 'q1', '队首'), fromTabId: 11, pageKey: 'http://site/page' };
  const base = { callerTabId: 22, callerPageKey: 'http://o/other', first, submitterOnDuty: async () => false };
  // ③：无同址页但有标签页在加载 → 每 400ms 重做①②；第二轮②命中 → yield
  let broadcasts = 0;
  let waits = 0;
  let clock35 = 0;
  assert.equal(await queue.pageGateVerdict({
    ...base,
    anyTabOnPage: async () => { broadcasts += 1; return broadcasts >= 2; },
    anyTabLoading: async () => true,
    wait: async (ms) => { waits += ms; clock35 += ms; },
    now: () => clock35,
  }), 'yield');
  assert.equal(broadcasts, 2, '③里重做了②');
  assert.ok(waits >= 400 && waits < 5000, '每轮等待 400ms（累计 ' + waits + 'ms）');
  // ④：加载中但始终无人应答 → 按实际经过时间 5 秒上限后 legacy（退回修复 2）
  let waitedTotal = 0;
  let clock35b = 0;
  assert.equal(await queue.pageGateVerdict({
    ...base,
    anyTabOnPage: async () => false,
    anyTabLoading: async () => true,
    wait: async (ms) => { waitedTotal += ms; clock35b += ms; },
    now: () => clock35b,
  }), 'legacy', '加载中但始终无应答 → 上限后 legacy');
  assert.ok(waitedTotal >= 5000, '等待达到 5 秒上限（累计 ' + waitedTotal + 'ms）');
  assert.ok(waitedTotal < 5600, '不超过上限太多（累计 ' + waitedTotal + 'ms）');
  // 无标签页在加载 → 不进③（一次②后即 legacy，零等待）
  let waitCalls = 0;
  assert.equal(await queue.pageGateVerdict({
    ...base,
    anyTabOnPage: async () => false,
    anyTabLoading: async () => false,
    wait: async () => { waitCalls += 1; },
  }), 'legacy');
  assert.equal(waitCalls, 0, '无加载时不等待');
  // 退回修复 2：①询问的耗时计入 5 秒预算——每次询问耗 2 秒（虚拟时钟），至多 3 轮
  //（2+2+2=6 秒 ≥ 5 秒在第 3 轮前截断），不会出现「等待短、询问长」拖满 30 秒的形态
  let dutyCalls = 0;
  let clock35c = 0;
  let waits35c = 0;
  const verdictSlow = await queue.pageGateVerdict({
    ...base,
    submitterOnDuty: async () => { dutyCalls += 1; clock35c += 2000; return false; },
    anyTabOnPage: async () => false,
    anyTabLoading: async () => true,
    wait: async (ms) => { waits35c += ms; clock35c += ms; },
    now: () => clock35c,
  });
  assert.equal(verdictSlow, 'legacy', '慢询问下同样以上限收尾');
  assert.ok(dutyCalls <= 4, '慢询问计入预算，至多 4 轮询问（含循环外那一次，实际 ' + dutyCalls + ' 轮）');
  // 上限按实际经过时间：不再开始超出预算的新动作；最后一轮已在途的动作（wait 400 +
  // 询问 2000 = 2400ms）是固有开销，总时长 ≤ 5s + 一轮完整动作
  assert.ok(clock35c < 10000, '总时长 ≤ 5s 上限 + 一轮完整动作（虚拟累计 ' + clock35c + 'ms）');
});

// ==================== 36–41 续启认领互斥（退回修复 1） ====================

/** 通用「重启恢复」现场：会话末尾 [用户消息, 空占位]，inflight 指向该占位 */
function seedResumed(sessionId, opts = {}) {
  seedSession(sessionId, [userMsg('接管问题'), { role: 'assistant', content: '', ts: 2000, mid: 'm_ph' }]);
  local[qkOf(sessionId)] = {
    items: [],
    paused: [],
    inflight: { itemId: 'q1', mid: 'm_ph', userTs: 1000, source: 'panel', tabId: 7, at: 5, ...opts },
    updatedAt: 5,
  };
}

await record('T36-claim-exclusive-and-grace', async () => {
  const d = deps();
  // ①两个调用方对同一在途项各走一遍「首次进锁 → 询问不在 → 二次进锁」：只有一个 started
  seedResumed('s36');
  let asked8 = 0;
  const r8 = await op({ op: 'dispatch', sessionId: 's36', tabId: 8, instanceId: 'inst-a' }, {
    ...d,
    async probeOwner() { asked8 += 1; return undefined; },
  });
  assert.equal(r8.mode, 'started');
  assert.equal(r8.resumed, true);
  assert.equal(r8.mid, 'm_ph');
  const claim8 = local[qkOf('s36')].inflight.claim;
  assert.ok(claim8, '接管方认领已落盘');
  assert.equal(claim8.tabId, 8, '认领方＝接管方标签页');
  assert.equal(claim8.instanceId, 'inst-a', '认领方＝接管方实例 id（退回修复 3）');
  assert.equal(local[qkOf('s36')].inflight.tabId, 8, 'inflight.tabId 改记接管方');
  // 同一标签页同时段第二个调用方……不同标签页 tab 9：认领宽限内直接 foreign（不询问）
  let asked9 = 0;
  const r9 = await op({ op: 'dispatch', sessionId: 's36', tabId: 9, instanceId: 'inst-b' }, {
    ...d,
    async probeOwner() { asked9 += 1; return undefined; },
  });
  assert.deepEqual(r9, { mode: 'inflight', state: r9.state, running: false, foreign: true }, '宽限内其他标签页 → foreign');
  assert.equal(asked9, 0, '宽限内不询问');
  assert.equal(asked8, 1, '先到者询问一次');
  // ③认领方自己（同标签页同实例）再次 dispatch 不被宽限挡住：同 mid、不新增消息
  setLog = [];
  const r8again = await op({ op: 'dispatch', sessionId: 's36', tabId: 8, instanceId: 'inst-a' }, d);
  assert.equal(r8again.mode, 'started');
  assert.equal(r8again.mid, 'm_ph');
  assert.equal(sessionOf('s36').messages.length, 2, '认领方重入不新增消息');
  // 宽限过期且无运行登记 → 可被接管（认领方若在启动前就没了，不能因此卡死）
  local[qkOf('s36')].inflight.claim = { ...local[qkOf('s36')].inflight.claim, at: local[qkOf('s36')].inflight.claim.at - 6000 };
  const dSlow = deps();
  let asked9b = 0;
  const r9b = await op({ op: 'dispatch', sessionId: 's36', tabId: 9, instanceId: 'inst-b' }, {
    ...dSlow,
    async probeOwner() { asked9b += 1; return undefined; },
  });
  assert.equal(r9b.mode, 'started', '认领过期且无运行登记 → 可接管');
  assert.equal(asked9b, 1, '过期后走询问');
  // 宽限过期但运行登记在跑 → inflight/running（在宽限检查之前命中）
  const runningMid = local[qkOf('s36')].inflight.mid;
  const r9c = await op({ op: 'dispatch', sessionId: 's36', tabId: 9, instanceId: 'inst-b' }, deps({ runMid: runningMid }));
  assert.deepEqual(r9c, { mode: 'inflight', state: r9c.state, running: true });
  // 时钟回拨：认领时间被「未来时间」标记后（nowTs < claim.at，差值为负）按「已过宽限」
  // 处理——别的调度者仍可走询问接管，不会被「认领方正在起流」永远挡住（收尾要求）
  seedResumed('s36z');
  const claimFuture = { tabId: 5, at: Date.now() + 60_000, id: 'c_future' };
  local[qkOf('s36z')].inflight = { ...local[qkOf('s36z')].inflight, claim: claimFuture };
  let askedZ = 0;
  const rZ = await op({ op: 'dispatch', sessionId: 's36z', tabId: 9, instanceId: 'inst-z' }, {
    ...d,
    async probeOwner() { askedZ += 1; return undefined; },
  });
  assert.equal(rZ.mode, 'started', '时钟回拨（差值为负）按已过宽限处理 → 可接管');
  assert.equal(askedZ, 1, '回拨场景走询问');
});

await record('T42-same-tab-two-instances-mutex', async () => {
  // 退回修复 3（纵深防御）：同一标签页里的两个调度者实例 tabId 相同——续启互斥按实例 id：
  // 实例 A 接管认领后，同标签页实例 B 在宽限内 dispatch → foreign（不询问）；实例 A 自己
  // 重入 → started；同标签页实例 B 的手动「继续」仍可绕过（用户显式操作优先）
  const d = deps();
  seedResumed('s42', { tabId: 5 }); // 在途项原属本标签页（同标签页双实例场景）
  // 无认领时的同标签页快路径：两个实例同时首次 dispatch（tabId 相同）——实例 1 续启认领
  const r1 = await op({ op: 'dispatch', sessionId: 's42', tabId: 5, instanceId: 'inst-1' }, d);
  assert.equal(r1.mode, 'started', '无认领时同标签页快路径续启');
  assert.equal(local[qkOf('s42')].inflight.claim.instanceId, 'inst-1', '认领记录实例 id');
  // 实例 2（同 tabId=5）：宽限内 → foreign，不询问
  let asked = 0;
  const r2 = await op({ op: 'dispatch', sessionId: 's42', tabId: 5, instanceId: 'inst-2' }, {
    ...d,
    async probeOwner() { asked += 1; return undefined; },
  });
  assert.deepEqual(r2, { mode: 'inflight', state: r2.state, running: false, foreign: true }, '同标签页第二实例 → foreign');
  assert.equal(asked, 0, '同标签页第二实例不询问');
  // 实例 1 重入 → started
  const r3 = await op({ op: 'dispatch', sessionId: 's42', tabId: 5, instanceId: 'inst-1' }, d);
  assert.equal(r3.mode, 'started', '认领实例自己重入');
  // 实例 2 手动「继续」→ 绕过宽限 → 续启 started（同 mid）
  const r4 = await op({ op: 'dispatch', sessionId: 's42', tabId: 5, instanceId: 'inst-2', resume: true }, d);
  assert.equal(r4.mode, 'started', '同标签页第二实例的手动「继续」不受宽限影响');
  assert.equal(r4.mid, 'm_ph');
  assert.equal(sessionOf('s42').messages.length, 2, '全程不新增消息');
});

await record('T37-claim-recheck-on-second-lock', async () => {
  // ②接管复核：锁外询问期间认领被别人写入（第一次没有 → 第二次有）→ foreign 不接管
  const d = deps();
  seedResumed('s37');
  const r = await op({ op: 'dispatch', sessionId: 's37', tabId: 8 }, {
    ...d,
    async probeOwner() {
      // 模拟「询问期间别的标签页抢先认领」：直接改存储里的 inflight.claim
      const q = local[qkOf('s37')];
      q.inflight = { ...q.inflight, claim: { tabId: 9, at: q.inflight.at, id: 'c_racer' } };
      return undefined;
    },
  });
  assert.deepEqual(r, { mode: 'inflight', state: r.state, running: false, foreign: true }, '复核认领已变 → foreign');
  assert.equal(local[qkOf('s37')].inflight.claim.id, 'c_racer', '抢先认领者的标记未被覆盖');
  // 认领未变（两次都没有）→ 接管照旧
  seedResumed('s37b');
  const r2 = await op({ op: 'dispatch', sessionId: 's37b', tabId: 8 }, { ...d, async probeOwner() { return undefined; } });
  assert.equal(r2.mode, 'started', '认领未变 → 接管');
  // 认领未变（前后同一个）→ 接管照旧（认领过期后仍是旧认领的场景）
  seedResumed('s37c');
  const oldClaim = { tabId: 7, at: 1, id: 'c_old' };
  local[qkOf('s37c')].inflight = { ...local[qkOf('s37c')].inflight, claim: oldClaim };
  const d37 = { ...deps(), now: () => 900000 }; // 认领远超宽限
  const r3 = await op({ op: 'dispatch', sessionId: 's37c', tabId: 8 }, { ...d37, async probeOwner() { return undefined; } });
  assert.equal(r3.mode, 'started', '旧认领未变（过期）→ 接管');
  assert.notEqual(local[qkOf('s37c')].inflight.claim.id, 'c_old', '接管后写入新认领');
  // 认领变了（旧 → 新）→ foreign
  seedResumed('s37d');
  local[qkOf('s37d')].inflight = { ...local[qkOf('s37d')].inflight, claim: oldClaim };
  const r4 = await op({ op: 'dispatch', sessionId: 's37d', tabId: 8 }, {
    ...d37,
    async probeOwner() {
      const q = local[qkOf('s37d')];
      q.inflight = { ...q.inflight, claim: { tabId: 9, at: 2, id: 'c_newer' } };
      return undefined;
    },
  });
  assert.equal(r4.mode, 'inflight', '认领从旧换新 → foreign');
  assert.equal(r4.foreign, true);
});

await record('T38-readQueueState-preserves-claim', async () => {
  // ⑤读取归一化保留合法认领、剔除非法认领（inflight 本身不丢）
  const ok = { itemId: 'i', mid: 'm', userTs: 1, source: 'panel', tabId: 3, at: 2, claim: { tabId: 5, at: 10, id: 'c1' } };
  const r1 = queue.readQueueState({ items: [], paused: [], inflight: ok, updatedAt: 9 });
  assert.deepEqual(r1.inflight.claim, { tabId: 5, at: 10, id: 'c1' }, '合法认领保留');
  const noTab = { itemId: 'i', mid: 'm', userTs: 1, source: 'panel', at: 2, claim: { at: 10, id: 'c2' } };
  const r2 = queue.readQueueState({ items: [], paused: [], inflight: noTab, updatedAt: 9 });
  assert.deepEqual(r2.inflight.claim, { at: 10, id: 'c2' }, '无 tabId 的认领保留');
  for (const bad of [null, 'x', 5, { at: 'x', id: 'c' }, { at: 1 }, { id: 'c' }, { at: 1, id: '' }]) {
    const r3 = queue.readQueueState({ items: [], paused: [], inflight: { itemId: 'i', mid: 'm', userTs: 1, source: 'panel', at: 2, claim: bad }, updatedAt: 9 });
    assert.equal(r3.inflight.claim, undefined, '非法认领剔除（' + JSON.stringify(bad) + '）');
    assert.ok(r3.inflight, 'inflight 本身不丢');
  }
});

await record('T39-dispatch-new-item-no-claim', async () => {
  // ⑥出队新条目的路径不写认领、无 resumed 标记
  const d = deps();
  seedSession('s39');
  local[qkOf('s39')] = { items: [structuredClone(mkItem('s39', 'qN', '新条目', { createdAt: 7 }))], paused: [], updatedAt: 7 };
  setLog = [];
  const r = await op({ op: 'dispatch', sessionId: 's39', tabId: 3 }, d);
  assert.equal(r.mode, 'started');
  assert.equal(r.resumed, undefined, '出队路径无 resumed 标记');
  assert.equal(local[qkOf('s39')].inflight.claim, undefined, '出队的新 inflight 不写认领');
  assert.equal(setLog.length, 1, '出队仍是一次原子写');
});

await record('T40-requeue-claimed-inflight-noop', async () => {
  // 4（引擎侧）：续启被运行登记拒绝时不退回——带认领的 inflight 一律 no-op，不动消息不动队列
  const d = deps();
  seedResumed('s40');
  const claim = { tabId: 8, at: 5, id: 'c_owner' };
  local[qkOf('s40')].inflight = { ...local[qkOf('s40')].inflight, claim };
  const before = structuredClone(sessionOf('s40'));
  const qBefore = structuredClone(local[qkOf('s40')]);
  setLog = [];
  const r = await op({ op: 'requeue', sessionId: 's40', item: mkItem('s40', 'q1', '接管问题', { createdAt: 5 }) }, d);
  assert.equal(r.ok, true);
  assert.equal(r.requeued, false, '带认领的在途项不退回');
  assert.equal(setLog.length, 0, '不写存储');
  assert.deepEqual(sessionOf('s40'), before, '会话消息不动');
  assert.deepEqual(local[qkOf('s40')], qBefore, '队列键不动（认领保留，等认领方收尾清理）');
  // 对照：无认领的 inflight（出队/立即发送被拒）照旧退回
  seedResumed('s40b');
  const r2 = await op({ op: 'requeue', sessionId: 's40b', item: mkItem('s40b', 'q1', '接管问题', { createdAt: 5 }) }, d);
  assert.equal(r2.requeued, true, '无认领的在途项照旧退回（R5 不变）');
});

await record('T41-manual-resume-bypasses-grace', async () => {
  // 认领宽限内，手动「继续」（resume）不受影响：异址标签页可立即续启
  const d = deps();
  seedResumed('s41');
  // 先让 tab 8 认领
  await op({ op: 'dispatch', sessionId: 's41', tabId: 8 }, { ...d, async probeOwner() { return undefined; } });
  assert.ok(local[qkOf('s41')].inflight.claim, '认领已就位');
  // tab 9 手动继续：绕过宽限 → 续启 started（同一 mid）
  const r = await op({ op: 'dispatch', sessionId: 's41', tabId: 9, resume: true }, d);
  assert.equal(r.mode, 'started', '手动「继续」不受认领宽限影响');
  assert.equal(r.resumed, true);
  assert.equal(r.mid, local[qkOf('s41')].inflight.mid);
  assert.equal(sessionOf('s41').messages.length, 2, '不新增消息');
});

await record('T43-claim-recheck-delay', async () => {
  // 外部复验 Q3：让位后到点复查的延时（纯函数，口径与 dispatchPrecheck 的宽限判定一致）
  const claim = { tabId: 7, at: 1000, id: 'c_t43' };
  // 认领刚写下（now = at）→ 全宽限 + 余量
  assert.equal(queue.claimRecheckDelayMs(claim, 1000), queue.CLAIM_GRACE_MS + queue.CLAIM_RECHECK_MARGIN_MS);
  // 认领 3 秒前 → 剩余宽限 + 余量
  assert.equal(
    queue.claimRecheckDelayMs(claim, 1000 + 3000),
    queue.CLAIM_GRACE_MS - 3000 + queue.CLAIM_RECHECK_MARGIN_MS,
  );
  // 恰好到宽限期满 / 已超过 → null（dispatchPrecheck 已按「已过宽限」放行，不需要定时复查）
  assert.equal(queue.claimRecheckDelayMs(claim, 1000 + queue.CLAIM_GRACE_MS), null);
  assert.equal(queue.claimRecheckDelayMs(claim, 1000 + queue.CLAIM_GRACE_MS + 5000), null);
  // 没有认领 → null
  assert.equal(queue.claimRecheckDelayMs(undefined, 1000), null);
  // 认领时间是未来（系统时钟回拨，与 dispatchPrecheck 同口径按「已过宽限」）→ null
  assert.equal(queue.claimRecheckDelayMs({ tabId: 7, at: 1000 + 60_000, id: 'c_future' }, 1000), null);
});

const failed = results.filter((r) => !r.pass);
console.log(`\n=== chat-queue-unit: ${results.length - failed.length}/${results.length} passed ===`);
if (failed.length) process.exit(1);
