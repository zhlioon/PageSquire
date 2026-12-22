// 后台端到端（真实构建 + 无头 Edge + 本地 mock 模型）：从扩展页上下文直接
// chrome.runtime.sendMessage({type:'queue.op', …}) 驱动真实 SW 路由与存储形态。
// 覆盖（第一波任务书 R7）：
//   E1 空闲 submit → sent：会话记录与队列键的内容
//   E1b 对 inflight 的 itemId 取消 → ok:false
//   E2 忙时（inflight）submit → queued
//   E3 上限：第 11 条 full
//   E4 cancel
//   E5 session.op replaceMessageByMid 清 inflight（收尾挂钩 I7 走真实 SW 锁）
//   E6 dispatch 出队（FIFO）
//   E7 运行登记互斥：运行中另一端口 chat.start 收 busy 错误；运行中 session.op 重试被拒；
//      运行中 submit → queued；dispatch → inflight/running；chat.stop 后 dispatch 续启
//      started（同 mid），再经真实模型流收尾 → inflight 清 → 下一条出队
//   E8 会话不存在拒绝并清队列键
// 结果经 makeRecorder 记录（qa/shots/chat-queue-sw-e2e-results.json + 汇总行）。
// 不读取个人配置与真实会话；模型一律指向本机 mock（chat-completions SSE）。
// 用法：cd <worktree> && PS_DIST=.scratch/<构建名> PS_QA_PROFILE=<独立目录> node qa/harness/chat-queue-sw-e2e.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchEdge, getExtId, openExtPage, writeSessionRecord, seedLlmProfile, makeRecorder } from './lib.mjs';

if (!process.env.PS_QA_PROFILE) throw Error('请指定隔离 PS_QA_PROFILE');
const rec = makeRecorder('chat-queue-sw-e2e');
const SID = 'qa-queue-e2e';
const qk = 'ps.q.' + SID;
let holdRelease = null; // 首个模型请求的扣住开关
let requestCount = 0;
const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<title>队列端到端测试</title><article><p>测试页面</p></article>');
  }
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    requestCount++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (requestCount === 1) {
      // 首个请求扣住：维持运行登记，供 busy 拒绝与运行中判定使用
      holdRelease = () => {
        try {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '第一答' }, finish_reason: 'stop' }] }) + '\n\n');
          res.end('data: [DONE]\n\n');
        } catch { /* 客户端已中止（chat.stop） */ }
      };
      return;
    }
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '已恢复回答' } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: '', finish_reason: 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const baseUrl = 'http://127.0.0.1:' + mock.address().port;

async function waitFor(cond, what, timeout = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('等待超时: ' + what);
}

/** 顺序依赖的步骤容器：失败记录 FAIL 后中止（后续步骤强依赖前序状态） */
async function step(id, fn) {
  try {
    await fn();
    rec.record(id, true);
  } catch (e) {
    rec.record(id, false, String(e?.message ?? e).slice(0, 220));
    throw e;
  }
}

const ctx = await launchEdge({ width: 900, height: 700 });
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.waitForTimeout(600);
  await seedLlmProfile(ctrl, { baseUrl, apiKey: 'test', model: 'mock' });

  // 播种空会话
  await writeSessionRecord(ctrl, { id: SID, title: '队列端到端', createdAt: 1, updatedAt: 1, messages: [] });

  const queueOp = (payload) =>
    ctrl.evaluate(async (p) => chrome.runtime.sendMessage({ type: 'queue.op', ...p }), payload);
  const sessionOp = (payload) =>
    ctrl.evaluate(async (p) => chrome.runtime.sendMessage({ type: 'session.op', ...p }), payload);
  const readStorage = (keys) => ctrl.evaluate(async (ks) => chrome.storage.local.get(ks), keys);
  const readQueue = async () => (await readStorage([qk]))[qk];
  const readSession = async () => (await readStorage(['ps.s.' + SID]))['ps.s.' + SID];

  const mkItem = (id, content) => ({
    id,
    sessionId: SID,
    source: 'panel',
    pageKey: baseUrl + '/',
    msg: { role: 'user', content, ts: 1000 + id.length },
  });

  // ---- E1 空闲 submit → sent ----
  await step('E1-submit-idle-sent-storage-shape', async () => {
    const r1 = await queueOp({ op: 'submit', sessionId: SID, item: mkItem('q1', '第一问') });
    assert.equal(r1.ok, true, 'queue.op submit 回执 ok');
    assert.equal(r1.result.mode, 'sent');
    assert.ok(r1.result.mid, 'sent 带 mid');
    const q1 = await readQueue();
    const s1 = await readSession();
    assert.equal(q1.inflight.mid, r1.result.mid);
    assert.equal(q1.inflight.itemId, 'q1');
    assert.deepEqual(q1.items, []);
    assert.equal(s1.messages.length, 2);
    assert.deepEqual(s1.messages[0], mkItem('q1', '第一问').msg);
    assert.equal(s1.messages[1].role, 'assistant');
    assert.equal(s1.messages[1].mid, r1.result.mid);
    assert.equal(s1.messages[1].content, '');
    console.log('PASS E1 空闲 submit 立即写入会话并置 inflight');
  });

  // 对 inflight 的 itemId 取消 → ok:false（q1 此时正在途）
  await step('E1b-cancel-inflight-item-refused', async () => {
    const r = await queueOp({ op: 'cancel', sessionId: SID, itemId: 'q1' });
    assert.equal(r.result.ok, false, '对 inflight 的 itemId 取消 ok:false');
    console.log('PASS E1b inflight 不可取消');
  });

  // ---- E2 忙时（inflight）submit → queued ----
  await step('E2-submit-while-busy-queues', async () => {
    const r2 = await queueOp({ op: 'submit', sessionId: SID, item: mkItem('q2', '第二问') });
    assert.equal(r2.result.mode, 'queued');
    assert.deepEqual((await readQueue()).items.map((i) => i.id), ['q2']);
    console.log('PASS E2 忙时 submit 入队');
  });

  // ---- E3 上限 ----
  await step('E3-cap-rejects-11th', async () => {
    for (let i = 3; i <= 11; i++) {
      const r = await queueOp({ op: 'submit', sessionId: SID, item: mkItem('q' + i, '第' + i + '问') });
      assert.equal(r.result.mode, 'queued', 'q' + i);
    }
    const rFull = await queueOp({ op: 'submit', sessionId: SID, item: mkItem('q12', '第12问') });
    assert.equal(rFull.result.mode, 'full');
    assert.equal((await readQueue()).items.length, 10);
    console.log('PASS E3 队列上限 10 条后拒绝');
  });

  // ---- E4 cancel ----
  await step('E4-cancel-queued-item', async () => {
    const rCancel = await queueOp({ op: 'cancel', sessionId: SID, itemId: 'q3' });
    assert.equal(rCancel.ok, true);
    assert.equal(rCancel.result.ok, true, 'cancel 结果 ok');
    assert.deepEqual((await readQueue()).items.map((i) => i.id), ['q2', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10', 'q11']);
    console.log('PASS E4 cancel 待发送项，inflight 不可取消');
  });

  // ---- E5 收尾挂钩：session.op replaceMessageByMid 清 inflight ----
  await step('E5-replace-message-clears-inflight', async () => {
    const r1mid = (await readQueue()).inflight?.mid;
    assert.ok(r1mid, 'E1 的 inflight 仍在');
    const rReplace = await sessionOp({
      op: 'replaceMessageByMid',
      sessionId: SID,
      mid: r1mid,
      msg: { role: 'assistant', content: '第一答', ts: 2000, mid: r1mid },
    });
    assert.equal(rReplace.ok, true);
    assert.equal((await readQueue()).inflight, undefined, 'replaceMessageByMid 同批清 inflight');
    assert.equal((await readSession()).messages[1].content, '第一答');
    console.log('PASS E5 收尾挂钩清 inflight');
  });

  // ---- E6 dispatch 出队（FIFO）----
  await step('E6-dispatch-dequeues-fifo', async () => {
    const rDispatch = await queueOp({ op: 'dispatch', sessionId: SID });
    assert.equal(rDispatch.result.mode, 'started');
    assert.equal(rDispatch.result.item.id, 'q2', 'FIFO 取 items[0]');
    assert.ok(rDispatch.result.mid);
    const q6 = await readQueue();
    assert.equal(q6.inflight.itemId, 'q2');
    assert.deepEqual(q6.items.map((i) => i.id), ['q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10', 'q11']);
    const s6 = await readSession();
    assert.deepEqual(s6.messages.at(-2), mkItem('q2', '第二问').msg);
    assert.equal(s6.messages.at(-1).mid, rDispatch.result.mid);
    console.log('PASS E6 dispatch 出队并置新 inflight');
  });

  // ---- E7 运行登记互斥（真实 chat.start 流）----
  await step('E7a-run-registry-mutual-exclusion', async () => {
    const session7 = await readSession();
    const q2Mid = (await readQueue()).inflight.mid;
    await ctrl.evaluate(({ start }) => {
      window.__msgs = [];
      window.__portA = chrome.runtime.connect({ name: 'ps-chat' });
      window.__portA.onMessage.addListener((m) => window.__msgs.push({ port: 'A', m }));
      window.__portA.postMessage(start);
    }, { start: { type: 'chat.start', session: { messages: session7.messages, pinnedSources: [] }, sessionId: SID, mid: q2Mid, pageCtx: { isBili: false, title: '队列端到端' } } });
    await ctrl.waitForTimeout(500); // 等 SW 登记 + 模型请求扣住
    assert.equal(requestCount, 1, '首个模型请求已发出并被扣住');

    // 运行中：另一端口 chat.start → busy 错误
    await ctrl.evaluate((sid) => {
      window.__portB = chrome.runtime.connect({ name: 'ps-chat' });
      window.__portB.onMessage.addListener((m) => window.__msgs.push({ port: 'B', m }));
      window.__portB.postMessage({ type: 'chat.start', session: { messages: [], pinnedSources: [] }, sessionId: sid, mid: 'm_other', pageCtx: { isBili: false, title: 'x' } });
    }, SID);
    await waitFor(async () =>
      ctrl.evaluate(() => window.__msgs.some((e) => e.port === 'B' && e.m.type === 'error' && e.m.busy === true)),
    '端口 B 收到 busy 错误');
    const busyMsg = await ctrl.evaluate(() => window.__msgs.find((e) => e.port === 'B' && e.m.busy)?.m.message);
    assert.ok(busyMsg.includes('同一对话正在生成回答'), busyMsg);

    // 运行中：session.op 重试被拒；submit → queued；dispatch → inflight/running:true
    const retryBusy = await sessionOp({ op: 'retryFailedReply', sessionId: SID, failedMid: 'm_x' });
    assert.equal(retryBusy.ok, false);
    assert.ok(retryBusy.message.includes('同一对话正在生成回答'), retryBusy.message);
    const rRun = await queueOp({ op: 'submit', sessionId: SID, item: mkItem('q_run', '运行中提交') });
    assert.equal(rRun.result.mode, 'queued');
    const rRunDispatch = await queueOp({ op: 'dispatch', sessionId: SID });
    assert.equal(rRunDispatch.result.mode, 'inflight');
    assert.equal(rRunDispatch.result.running, true);
    console.log('PASS E7a 运行登记互斥：跨端口 busy、重试被拒、submit 入队、dispatch inflight/running');

    // chat.stop：运行登记注销；占位仍在 → dispatch 续启 started（同 mid，不新增消息）
    const beforeStop = await readSession();
    await ctrl.evaluate(() => window.__portA.postMessage({ type: 'chat.stop' }));
    await ctrl.waitForTimeout(300);
    const rResume = await queueOp({ op: 'dispatch', sessionId: SID });
    assert.equal(rResume.result.mode, 'started');
    assert.equal(rResume.result.mid, q2Mid, '续启返回同一占位 mid');
    assert.deepEqual((await readSession()).messages, beforeStop.messages, '续启不新增消息');
    console.log('PASS E7b chat.stop 后 dispatch 续启 started（同 mid）');

    // 续启后接续真实流：端口 B 重新 chat.start（登记已释放），放行 mock，收尾 → inflight 清
    const resumed = await readSession();
    await ctrl.evaluate(({ start }) => {
      window.__portB.onMessage.addListener(() => {}); // 保持端口存活
      window.__portB.postMessage(start);
    }, { start: { type: 'chat.start', session: { messages: resumed.messages, pinnedSources: [] }, sessionId: SID, mid: q2Mid, pageCtx: { isBili: false, title: '队列端到端' } } });
    await ctrl.waitForTimeout(300);
    assert.notEqual(holdRelease, null);
    holdRelease(); // 放行首个扣住的响应（其客户端已被 chat.stop 中止，写失败无害）
    await waitFor(async () =>
      ctrl.evaluate(() => window.__msgs.some((e) => e.port === 'B' && e.m.type === 'done')),
    '端口 B 收到 done');
    const doneText = await ctrl.evaluate(() => window.__msgs.find((e) => e.port === 'B' && e.m.type === 'done')?.m.full);
    assert.equal(doneText, '已恢复回答');
    const rFinalize = await sessionOp({
      op: 'replaceMessageByMid',
      sessionId: SID,
      mid: q2Mid,
      msg: { role: 'assistant', content: '已恢复回答', ts: 3000, mid: q2Mid },
    });
    assert.equal(rFinalize.ok, true);
    assert.equal((await readQueue()).inflight, undefined, '流收尾后 inflight 清空');

    // 下一条接续出队
    const rNext = await queueOp({ op: 'dispatch', sessionId: SID });
    assert.equal(rNext.result.mode, 'started');
    assert.equal(rNext.result.item.id, 'q4', '上一条收尾后下一条 FIFO 出队');
    const qEnd = await readQueue();
    assert.deepEqual(qEnd.items.map((i) => i.id), ['q5', 'q6', 'q7', 'q8', 'q9', 'q10', 'q11', 'q_run']);
    assert.equal(qEnd.inflight.itemId, 'q4');
    console.log('PASS E7c 真实流收尾清 inflight，下一条接续出队');
  });

  // ---- E8 会话不存在 ----
  await step('E8-missing-session-rejected', async () => {
    const rMissing = await queueOp({ op: 'submit', sessionId: 'no-such-session', item: mkItem('qx', 'x') });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.message, '会话已不存在');
    console.log('PASS E8 会话不存在拒绝并清队列键');
  });

  console.log(`\n模型请求 ${requestCount} 次`);
} catch (e) {
  console.log('套件中止：' + String(e?.message ?? e).slice(0, 300));
} finally {
  if (holdRelease) holdRelease();
  await ctx.close();
  mock.close();
}
rec.finish() || process.exit(1);
