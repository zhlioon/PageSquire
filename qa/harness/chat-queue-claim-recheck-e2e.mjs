// 排队专项端到端（外部复验 Q3 最小修复）：续启认领方在 5 秒宽限内消失（连续两次重载扩展）
// 后，队列由「宽限期满的到点复查」接上，不再一直停滞。
//   用例 1（共享会话／每页独立会话各一遍）：A 扣住、B 排队 → 重载扩展（A 续启、再扣住）→
//     1 秒内再重载 → 不做任何操作：第 3 个请求（A 再次续启）须在第 2 个请求到达后 9 秒内
//     到达，且第 2、3 个请求之间没有别的请求；放行后第 4 个请求是 B 且只发一次；最终历史
//     ＝A、A 的回答、B、B 的回答，队列清空、没有暂停原因。
//   用例 2（两种会话模式各一遍）：同样连续两次重载；第二次重载后让 mock 的下一个请求
//     （＝到点复查续启出的第 3 个请求）返回 503 → 此后 6 秒内没有新请求（复查不反复重试）、
//     队列保持暂停并出现「继续」；点「继续」后下一问（B）只发一次。
// 写法沿 chat-queue-e2e.mjs（makeRecorder / launchEdge / createQueueMock）；连续两次重载的
// 打击步骤照主控复现脚本 .scratch/qaq-1222/reverify/probe-q3.mjs（扩展重载后旧扩展页失效
// 要重开；测试页在 127.0.0.1 会被后台 recoverOrphanTabs 自动再注入，不需要刷新网页）。
// 结果经 makeRecorder 记录（qa/shots/chat-queue-claim-recheck-e2e-results.json + 汇总行）。
// 用法：cd <worktree> && PS_DIST=.scratch/<构建名> PS_QA_PROFILE=<独立目录> node qa/harness/chat-queue-claim-recheck-e2e.mjs
import assert from 'node:assert/strict';
import { launchEdge, getExtId, openExtPage, seedLlmProfile, makeRecorder } from './lib.mjs';
import { createQueueMock, openQueuePage, sendViaComposer, waitForRequests, waitUntil } from './queue-e2e-lib.mjs';

if (!process.env.PS_QA_PROFILE) throw Error('请指定隔离 PS_QA_PROFILE');
const rec = makeRecorder('chat-queue-claim-recheck-e2e');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mock = createQueueMock({ chunks: 2, chunkMs: 60 });
await mock.listen();

const ctx = await launchEdge({ width: 520, height: 780 });
const extId = await getExtId(ctx);

const isB = (body) => body.includes('第二问B');

async function item(id, fn) {
  try {
    await fn();
    rec.record(id, true);
    console.log('PASS', id);
  } catch (e) {
    rec.record(id, false, String(e?.message ?? e).slice(0, 260));
    console.log('FAIL', id, '--', String(e?.message ?? e).slice(0, 200));
  }
}

// ---- 每用例独立现场：关上一用例的页面 → 清空全部存储 → 播种模型档案与界面设置 ----
let pages = [];
async function freshStage(perTab, pagePath) {
  for (const p of pages) await p.close().catch(() => undefined);
  pages = [];
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.waitForTimeout(600);
  await ctrl.evaluate(async () => { await chrome.storage.local.clear(); });
  await seedLlmProfile(ctrl, { baseUrl: mock.baseUrl(), apiKey: 'test', model: 'mock' });
  await ctrl.evaluate(async (pt) => {
    await chrome.storage.local.set({ 'ps.settings': { autoExpand: true, sessionPerTab: pt, pageQuoteEnabled: true } });
  }, perTab);
  await sleep(600);
  const p1 = await openQueuePage(ctx, mock.origin() + pagePath);
  pages = [p1, ctrl];
  return { ctrl, p1 };
}

/** 存储快照：队列键全集 + 含「第一问A」的会话记录（重载后由新扩展页读取） */
const dumpState = (ctrl) => ctrl.evaluate(async () => {
  const all = await chrome.storage.local.get(null);
  const out = { queues: [], sessions: [] };
  for (const k of Object.keys(all)) {
    if (k.startsWith('ps.q.')) out.queues.push(all[k]);
    if (k.startsWith('ps.s.') && JSON.stringify(all[k]?.messages ?? []).includes('第一问A')) {
      out.sessions.push(all[k]);
    }
  }
  return out;
});

/** 重载扩展（发起方扩展页随之失效，调用方重开） */
const hitReload = (ctrl) => ctrl.evaluate(() => chrome.runtime.reload()).catch(() => undefined);

/** 重载后重开扩展页（旧的关掉） */
async function reopenCtrl(old) {
  await old.close().catch(() => undefined);
  pages = pages.filter((p) => p !== old);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.waitForTimeout(500);
  pages.push(ctrl);
  return ctrl;
}

/** 确保面板展开（重载再注入后展开态来自镜像，异常时点悬浮球兜底） */
async function ensurePanel(p) {
  const vis = await p.getByTestId('ps-panel').isVisible().catch(() => false);
  if (!vis) {
    await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  }
}

/** 连续两次重载的公共前半段：A 扣住立即发送、B 入队 → 重载 1（A 续启、扣住、认领落盘）
 *  → gap（<5 秒宽限）内重载 2。返回 { ctrl, p1, t2, base }（t2＝第 2 个请求到达时刻，
 *  base＝本用例开始时的请求序号基线，mock 的序号/扣住序号全用绝对值）。 */
async function stageDoubleReload(ctrl, p1, { gapMs = 600 } = {}) {
  const base = mock.count();
  mock.hold(base + 1);
  await sendViaComposer(p1, '第一问A');
  await waitForRequests(mock, base + 1);
  await sleep(400);
  await sendViaComposer(p1, '第二问B');
  await sleep(600);
  // 重载 1：后台重启打断 A 的生成 → 页面文档的新实例续启 A（第 2 个请求）
  mock.hold(base + 2);
  await hitReload(ctrl);
  await waitForRequests(mock, base + 2, 15000);
  const t2 = mock.requests[base + 1].at;
  ctrl = await reopenCtrl(ctrl);
  const st1 = await dumpState(ctrl);
  assert.equal(st1.queues.length, 1, '现场只有一个队列键: ' + JSON.stringify({
    q: st1.queues,
    requests: mock.requests.slice(-3).map((r) => ({ i: r.index, open: r.finishedAt === null, aborted: r.aborted, q: isB(r.body) ? 'B' : 'A' })),
  }));
  assert.ok(st1.queues[0].inflight?.claim, '续启认领已落盘');
  // gap（<5 秒宽限）后重载 2：认领方在宽限内消失
  while (Date.now() - t2 < gapMs) await sleep(20);
  mock.hold(base + 3);
  await hitReload(ctrl);
  await sleep(2500); // SW 重启 + 网页自动再注入 + 挂载首轮 pump（让位，挂上到点复查）
  ctrl = await reopenCtrl(ctrl);
  return { ctrl, p1, t2, base };
}

// ==================== 用例 1：连续两次重载扩展 → 到点复查接上 ====================
async function case1(perTab, id, pagePath) {
  await item(id, async () => {
    const fresh = await freshStage(perTab, pagePath);
    const st0 = await stageDoubleReload(fresh.ctrl, fresh.p1);
    const { ctrl, t2, base } = st0;
    // 不做任何操作：第 3 个请求（A 再次续启）须在第 2 个请求到达后 9 秒内到达
    const budget = t2 + 9000 - Date.now();
    assert.ok(budget > 0, '进入观察窗口时已超出 9 秒预算');
    await waitForRequests(mock, base + 3, budget);
    assert.ok(!isB(mock.requests[base + 2].body), '第 3 个请求是 A 再次续启，不是 B');
    assert.equal(mock.count(), base + 3, '第 2、3 个请求之间没有别的请求');
    // 第 3 个请求扣住期间不出现新请求（到点复查不重复生成）
    await sleep(1800);
    assert.equal(mock.count(), base + 3, 'A 续启扣住期间无重复请求');
    // 放行 A → B 只发一次
    mock.hold(base + 4);
    mock.release(base + 3);
    await waitForRequests(mock, base + 4, 12000);
    assert.ok(isB(mock.requests[base + 3].body), '第 4 个请求是 B');
    await sleep(1500);
    assert.equal(mock.count(), base + 4, 'B 只发一次');
    mock.release(base + 4);
    await waitUntil(async () => mock.inFlight() === 0, 15000);
    await sleep(800); // 收尾落盘
    const st = await dumpState(ctrl);
    assert.equal(st.queues.length, 0, '队列清空（键已删）');
    const s = st.sessions[0];
    assert.ok(s, '会话记录在');
    assert.equal(s.messages.length, 4, '历史恰为 A、A 的回答、B、B 的回答');
    assert.equal(s.messages[0].content, '第一问A');
    assert.ok((s.messages[1].content ?? '').includes('回答' + (base + 3)), 'A 的回答落盘');
    assert.equal(s.messages[2].content, '第二问B');
    assert.ok((s.messages[3].content ?? '').includes('回答' + (base + 4)), 'B 的回答落盘');
  });
}

// ==================== 用例 2：到点复查续启的请求失败 → 不循环、不越过暂停 ====================
async function case2(perTab, id, pagePath) {
  await item(id, async () => {
    const fresh = await freshStage(perTab, pagePath);
    const st0 = await stageDoubleReload(fresh.ctrl, fresh.p1);
    const { ctrl, p1, t2, base } = st0;
    // 第二次重载后：下一个到达的请求（＝到点复查续启出的第 3 个请求）返回 503
    //（finally 解除失败注入：用例失败时不得把 503 泄漏给后面的用例）
    mock.setFailure(1, 503);
    try {
      const budget = t2 + 9000 - Date.now();
      await waitForRequests(mock, base + 3, budget);
      assert.ok(!isB(mock.requests[base + 2].body), '失败的是到点复查续启出的 A，不是 B');
      // 失败收尾（error → failed 暂停）落定
      await waitUntil(async () => {
        const st = await dumpState(ctrl);
        return st.queues[0]?.paused?.includes('failed') === true;
      }, 10000);
      // 此后 6 秒内没有新请求（复查没有反复重试）
      const before = mock.count();
      await sleep(6000);
      assert.equal(mock.count(), before, '失败后 6 秒内没有新请求（不循环重试）');
      const st = await dumpState(ctrl);
      assert.ok(st.queues[0]?.paused?.includes('failed'), '队列保持暂停（failed）');
      assert.deepEqual((st.queues[0]?.items ?? []).map((i) => i.msg.content), ['第二问B'], 'B 仍在待发送队列');
      // 「继续」按钮出现；点「继续」后 B 只发一次
      await ensurePanel(p1);
      await p1.getByTestId('queue-resume').waitFor({ timeout: 8000 });
      mock.hold(base + 4);
      await p1.getByTestId('queue-resume').click();
      await waitForRequests(mock, base + 4, 12000);
      assert.ok(isB(mock.requests[base + 3].body), '点「继续」后发送的是 B');
      await sleep(1500);
      assert.equal(mock.count(), base + 4, 'B 只发一次');
      mock.release(base + 4);
      await waitUntil(async () => mock.inFlight() === 0, 15000);
    } finally {
      mock.setFailure(0);
    }
  });
}

try {
  await case1(false, 'case1-twice-reload-recovers-shared', '/q3c1');
  await case1(true, 'case1-twice-reload-recovers-pertab', '/q3c1p');
  await case2(false, 'case2-recheck-503-no-loop-shared', '/q3c2');
  await case2(true, 'case2-recheck-503-no-loop-pertab', '/q3c2p');
} catch (e) {
  console.log('套件异常中止: ' + String(e?.stack ?? e).slice(0, 500));
} finally {
  await ctx.close();
  await mock.close();
}
rec.finish() || process.exit(1);
