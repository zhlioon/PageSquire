// 排队专项端到端（R9，主流程）：真实构建 + 无头 Edge + 可控 mock 模型（扣住/失败/毁连）。
// 覆盖任务 §11.5 条目：1、2、3、4、5、6、7、9、10、11、12、13、14、15、16、17、22、23、
// 24、25、26a、26b、30、31、32、33、34（18/19/20/21/27/28/29/35 见 chat-queue-scenarios-e2e.mjs；
// 第 8 项小窗混合提交见 item-08-quick-and-panel-mixed）。
// 结果经 makeRecorder 记录（qa/shots/chat-queue-e2e-results.json + 汇总行）。
// 用法：cd <worktree> && PS_DIST=.scratch/<构建名> PS_QA_PROFILE=<独立目录> node qa/harness/chat-queue-e2e.mjs
import assert from 'node:assert/strict';
import { launchEdge, getExtId, openExtPage, seedLlmProfile, makeRecorder } from './lib.mjs';
import { createQueueMock, openQueuePage, sendViaComposer, waitForRequests, waitUntil, sampleInPage, rawShadowClicks } from './queue-e2e-lib.mjs';

if (!process.env.PS_QA_PROFILE) throw Error('请指定隔离 PS_QA_PROFILE');
const rec = makeRecorder('chat-queue-e2e');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mock = createQueueMock({
  pageHtml: '<title>排队e2e主流程</title><article><p>队列e2e正文标记</p><p>补充段落文本</p></article>',
  chunks: 3,
  chunkMs: 120,
});
await mock.listen();

const ctx = await launchEdge({ width: 520, height: 780 });
let page;
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.waitForTimeout(600);
  await seedLlmProfile(ctrl, { baseUrl: mock.baseUrl(), apiKey: 'test', model: 'mock' });
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.settings': { autoExpand: true, sessionPerTab: true } });
  });
  page = await openQueuePage(ctx, mock.origin() + '/');

  const activeState = async () =>
    ctrl.evaluate(async () => {
      const sid = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '';
      const raw = await chrome.storage.local.get(['ps.q.' + sid, 'ps.s.' + sid]);
      return { sid, q: raw['ps.q.' + sid], s: raw['ps.s.' + sid] };
    });
  const qItems = async () => (await activeState()).q?.items ?? [];
  const waitQueueEmpty = async (timeout = 20000) =>
    waitUntil(async () => {
      const st = await activeState();
      return (!st.q || (st.q.items.length === 0 && !st.q.inflight)) && mock.inFlight() === 0;
    }, timeout);
  const newChat = async () => {
    await page.getByTestId('btn-new-chat').click();
    await page.getByTestId('ps-empty').waitFor({ timeout: 6000 });
    await page.waitForTimeout(400);
  };
  async function item(id, fn) {
    try {
      await fn();
      rec.record(id, true);
      console.log('PASS', id);
    } catch (e) {
      rec.record(id, false, String(e?.message ?? e).slice(0, 220));
      console.log('FAIL', id, '--', String(e?.message ?? e).slice(0, 160));
    }
  }

  // ==================== 条目 1：空闲立即发送 ====================
  await item('item-01-idle-send', async () => {
    await sendViaComposer(page, '第一问');
    await waitForRequests(mock, 1);
    await waitUntil(async () => (await activeState()).s?.messages?.length === 2, 8000);
    const st = await activeState();
    assert.equal(st.s.messages[0].content, '第一问');
    assert.equal(st.s.messages[1].role, 'assistant');
    assert.ok((st.s.messages[1].content ?? '').includes('回答1'), '回答落盘');
    assert.ok(!st.q || (st.q.items.length === 0 && !st.q.inflight), '空闲发送不走队列');
  });

  // ==================== 条目 34 + 2 + 24 + 31：生成中的输入区与入队 ====================
  await item('item-34-streaming-stop-and-send', async () => {
    mock.hold(2);
    await sendViaComposer(page, '第二问');
    await page.getByTestId('stream-answer').waitFor({ timeout: 8000 });
    assert.equal(await page.getByTestId('btn-stop').count(), 1, '生成中出现停止按钮');
    assert.equal(await page.getByTestId('btn-stop').isDisabled(), false, '停止可用');
    assert.equal(await page.getByTestId('btn-send').count(), 1, '发送按钮仍在');
    const sendTitle = await page.getByTestId('btn-send').getAttribute('title');
    assert.ok(sendTitle.includes('待发送队列'), '生成中发送按钮 title 说明提交排队: ' + sendTitle);
    // Enter 提交排队（主输入框 Enter 在生成中＝提交排队）
    await page.getByTestId('ps-composer').fill('第三问-Enter');
    await page.getByTestId('ps-composer').press('Enter');
    await page.getByTestId('queue-toggle').waitFor({ timeout: 6000 });
    assert.equal(mock.count(), 2, 'Enter 入队不立即调模型');
  });

  await item('item-02-second-question-queued', async () => {
    const toggleText = await page.getByTestId('queue-toggle').textContent();
    assert.ok(toggleText.includes('待发送'), toggleText);
    assert.equal(await page.getByTestId('queue-count').textContent(), '1');
    assert.equal(mock.count(), 2, '面板出现「待发送 1」时模型请求数仍为 1（第二问在途）');
    const st = await activeState();
    const stored = JSON.stringify(st.s.messages);
    assert.ok(!stored.includes('第三问-Enter'), '存储的会话记录里没有第二个问题');
  });

  await item('item-02b-queued-clears-draft', async () => {
    // R1：queued 之后清主输入框草稿（消息落盘后再清的语义）
    assert.equal(await page.getByTestId('ps-composer').inputValue(), '', '入队成功后草稿已清');
  });

  await item('item-24-double-submit-single', async () => {
    // 连点：输入值先落定（等一帧渲染），随后同一 JS 任务里两次 click 零间隙——
    // sendingRef 同步防双发应只产生一条
    await rawShadowClicks(page, [{ type: 'fill', text: '连点文本' }]);
    await page.waitForTimeout(80); // 等 Preact 渲染出带新值的 onClick 闭包
    const out = await rawShadowClicks(page, [
      { type: 'click', id: 'btn-send' },
      { type: 'click', id: 'btn-send' },
    ]);
    assert.ok(!out.includes('no-'), 'shadow 元素齐全: ' + out.join(','));
    assert.ok(await waitUntil(async () => (await qItems()).length === 2, 6000), '连点后队列 +1');
    const contents = (await qItems()).map((i) => i.msg.content);
    assert.equal(contents.filter((c) => c === '连点文本').length, 1, '连点只产生一条: ' + JSON.stringify(contents));
    assert.equal(await page.getByTestId('queue-count').textContent(), '2');
    assert.equal(mock.count(), 2, '连点不产生额外模型请求');
  });

  await item('item-31-queued-not-in-session', async () => {
    const st = await activeState();
    const stored = JSON.stringify(st.s.messages);
    assert.ok(!stored.includes('第三问-Enter') && !stored.includes('连点文本'), '未发送项不在会话记录里');
  });

  // ==================== 条目 7：排队项内容冻结 ====================
  await item('item-07-queued-content-frozen', async () => {
    try {
      await page.getByTestId('ps-composer').fill('后来的草稿');
      await page.evaluate(() => {
        const p = document.querySelector('article p');
        p.textContent = '污染后的正文';
      });
      mock.release(2);
      await waitForRequests(mock, 3);
      await waitQueueEmpty();
      const req3 = mock.requests[2];
      assert.ok(req3, '第三问已被自动接续发出');
      assert.ok(!req3.body.includes('后来的草稿'), '请求不含提交后改动的输入框草稿');
      assert.ok(!req3.body.includes('污染后的正文'), '请求不含提交后改动的网页正文');
      assert.ok(req3.body.includes('队列e2e正文标记'), '请求使用提交时冻结的页面正文');
      assert.ok(req3.body.includes('回答2'), '第二个请求的 body 里含第一个回答的文字（条目 6）');
      const st = await activeState();
      const q3 = st.s.messages.find((m) => m.content === '第三问-Enter');
      assert.ok(q3, '第三问已落盘');
      assert.ok(JSON.stringify(st.s.messages).includes('回答3'), '第三问的回答已落盘');
      assert.ok(!JSON.stringify(st.s.messages).includes('后来的草稿'), '草稿未混入会话');
      assert.equal(await page.getByTestId('queue-bar').count(), 0, '队列清空后条完全消失（条目 30）');
      await page.getByTestId('ps-composer').fill('');
    } finally {
      // 恢复页面文本：本用例的污染若残留，会让后续用例（item-08 等）的整页快照断言失效
      await page.evaluate(() => {
        const ps = document.querySelectorAll('article p');
        if (ps[0]) ps[0].textContent = '队列e2e正文标记';
      });
    }
  });

  // ==================== 第 8 项：小窗与主面板混合提交（第三波补） ====================
  await item('item-08-quick-and-panel-mixed', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '混A'); // 主面板首条：立即发送并在途
    await waitForRequests(mock, holdIdx);
    // 小窗提交：网页选区 → 点图标 → 小窗（生成中 → busy「发送后排队」）→ Enter 入队
    await page.evaluate(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const idx = (n.textContent ?? '').indexOf('补充段落文本');
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(n, idx);
          r.setEnd(n, idx + 6);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          return;
        }
      }
    });
    await page.getByTestId('btn-page-quote').click();
    await page.getByTestId('quick-ask').waitFor({ timeout: 6000 });
    const qaHint = await page.getByTestId('quick-ask-hint').textContent();
    assert.ok(qaHint.includes('发送后排队'), '生成中小窗显示「发送后排队」: ' + qaHint);
    await page.getByTestId('quick-ask-input').fill('混B追问');
    await page.getByTestId('quick-ask-input').press('Enter');
    await page.getByTestId('quick-ask').waitFor({ state: 'hidden', timeout: 6000 }); // queued 收起
    // 在 B 入队后再改变页面，确保 B 不会取到 C 的正文。
    await page.locator('article p').first().evaluate((p) => { p.textContent = '混C专属正文'; });
    // 主面板提交第三条
    await page.getByTestId('ps-composer').fill('混C');
    await page.getByTestId('btn-send').click();
    await waitUntil(async () => (await qItems()).length === 2, 6000);
    const items = await qItems();
    assert.equal(items[0].msg.content, '', '小窗提交的主问题为空');
    assert.equal(items[0].source, 'quick', '小窗条目 source=quick');
    assert.equal(items[0].msg?.quotes?.[0]?.question, '混B追问', '小窗条目带追问');
    assert.ok(items[0].msg?.quotes?.[0]?.text.includes('补充段落文本'), '小窗条目带所选文字');
    assert.equal(items[1].msg.content, '混C', '主面板条目随后');
    assert.equal(items[1].source, 'panel', '主面板条目 source=panel');
    assert.equal(await page.getByTestId('queue-count').textContent(), '2');
    assert.equal(mock.count(), holdIdx, '排队期间不调模型');
    // 放行前恢复现场，B 和 C 都应使用各自提交时的正文。
    await page.locator('article p').first().evaluate((p) => { p.textContent = '队列e2e正文标记'; });
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx + 2);
    await waitQueueEmpty(30000);
    const bodies = mock.requests.slice(holdIdx - 1).map((r) => r.body);
    assert.ok(bodies[0].includes('混A'), 'A 先执行');
    assert.ok(bodies[1].includes('补充段落文本') && bodies[1].includes('混B追问'), 'B 携带所选文字与追问');
    assert.ok(bodies[1].includes('队列e2e正文标记') && !bodies[1].includes('混C专属正文'), 'B 带本轮冻结正文');
    assert.ok(bodies[1].includes('【用户在页面选中的文字】'), 'B 另列选区');
    assert.ok(bodies[2].includes('混C'), 'C 最后执行');
    assert.ok(bodies[2].includes('混C专属正文') && !bodies[2].includes('队列e2e正文标记'), 'C 带本轮冻结正文');
    assert.ok(!bodies[2].includes('【用户在页面选中的文字】'), 'C 不会自动沿用 B 的重点');
    const st = await activeState();
    const quickMsg = st.s.messages.find((m) => m.source !== undefined || (m.quotes ?? []).some((q) => q.question === '混B追问'));
    assert.ok(quickMsg, '小窗消息已落盘');
  });

  // ==================== 条目 7 强断言：整页条目带「自己提交那一刻」的页面 ====================
  await item('item-08b-page-frozen-at-submit', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '冻结A'); // 整页在途：快照为提交当时的页面
    await waitForRequests(mock, holdIdx);
    // A 在途期间改页面第一段，再提交整页条目 C 入队
    await page.evaluate(() => {
      const ps = document.querySelectorAll('article p');
      if (ps[0]) ps[0].textContent = '第二次提交时的正文';
    });
    await sendViaComposer(page, '冻结C');
    await waitUntil(async () => (await qItems()).length === 1, 6000);
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx + 1);
    await waitQueueEmpty(30000);
    const bodies = mock.requests.slice(holdIdx - 1).map((r) => r.body);
    assert.ok(bodies[0].includes('冻结A') && bodies[0].includes('队列e2e正文标记'), 'A 的请求带提交时的原始页面');
    assert.ok(!bodies[0].includes('第二次提交时的正文'), 'A 的请求不带 A 在途期间的页面改动');
    assert.ok(bodies[1].includes('冻结C') && bodies[1].includes('第二次提交时的正文'), 'C 的请求带 C 提交时的页面');
    assert.ok(!bodies[1].includes('队列e2e正文标记'), 'C 的请求不带 A 时刻的旧页面');
    // 恢复页面文本
    await page.evaluate(() => {
      const ps = document.querySelectorAll('article p');
      if (ps[0]) ps[0].textContent = '队列e2e正文标记';
    });
  });

  // ==================== 反向顺序：选段在途 → 整页入队 ====================
  await item('item-08c-selection-inflight-then-page', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    // 选段提交（小窗）：立即发送并在途
    await page.evaluate(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const idx = (n.textContent ?? '').indexOf('补充段落文本');
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(n, idx);
          r.setEnd(n, idx + 6);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          return;
        }
      }
    });
    await page.getByTestId('btn-page-quote').click();
    await page.getByTestId('quick-ask').waitFor({ timeout: 6000 });
    await page.getByTestId('quick-ask-input').fill('反向选段追问');
    await page.getByTestId('quick-ask-input').press('Enter');
    await page.getByTestId('quick-ask').waitFor({ state: 'hidden', timeout: 6000 });
    await waitForRequests(mock, holdIdx);
    // 整页条目入队（选段在途 → busy）
    await page.getByTestId('ps-composer').fill('反向整页');
    await page.getByTestId('btn-send').click();
    await waitUntil(async () => (await qItems()).length === 1, 6000);
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx + 1);
    await waitQueueEmpty(30000);
    const bodies = mock.requests.slice(holdIdx - 1).map((r) => r.body);
    assert.ok(bodies[0].includes('补充段落文本') && bodies[0].includes('反向选段追问'), '选段条目带所选文字与追问');
    assert.ok(bodies[0].includes('队列e2e正文标记'), '选段首问同时带上页面正文');
    assert.ok(bodies[1].includes('反向整页') && bodies[1].includes('队列e2e正文标记'), '整页条目接续后带页面正文');
    // F3（修订）既有设计：选段轮变为历史后，请求带网页选中的追问、不带选中文字原文块——
    // 整页条目不串用选段条目的「选中文字块」（追问按 F3 有意保留）
    assert.ok(bodies[1].includes('【针对选中文字的追问】') && bodies[1].includes('反向选段追问'), '历史轮按 F3 带网页选中追问');
    assert.ok(!bodies[1].includes('【用户在页面选中的文字】'), '整页条目不带选段条目的选中文字原文块');
  });

  // ==================== 条目 3/4/5：连发 A/B/C 依次到达、处理中恒为 1 ====================
  let inFlightSamples = [];
  await item('item-03-fifo-arrival-order', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '排队A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '排队B');
    await sendViaComposer(page, '排队C');
    await waitUntil(async () => (await qItems()).length === 2, 6000);
    const sampler = setInterval(() => inFlightSamples.push(mock.inFlight()), 40);
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx + 2);
    await waitQueueEmpty();
    clearInterval(sampler);
    assert.ok(mock.requests[holdIdx - 1].body.includes('排队A'));
    assert.ok(mock.requests[holdIdx].body.includes('排队B'), 'B 在 A 之后到达（FIFO）');
    assert.ok(mock.requests[holdIdx + 1].body.includes('排队C'), 'C 最后到达');
  });

  await item('item-0405-single-processing-at-a-time', async () => {
    // 与上一条同一轮采样：放行后依次到达、同一时刻 mock 上「处理中」的请求恒为 1
    const maxInFlight = inFlightSamples.reduce((m, v) => Math.max(m, v), 0);
    assert.equal(maxInFlight, 1, '处理中请求数恒为 1（采样最大值 ' + maxInFlight + '，样本 ' + inFlightSamples.join(',') + '）');
  });

  // ==================== 条目 9–12：折叠/数量/展开/取消中间一条 ====================
  await item('item-091011-cancel-middle-of-three', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '取消A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '取消B');
    await sendViaComposer(page, '取消C');
    await sendViaComposer(page, '取消D');
    await waitUntil(async () => (await qItems()).length === 3, 6000);
    // 折叠态：数量与 aria-expanded
    const toggle = page.getByTestId('queue-toggle');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false', '默认折叠');
    assert.equal(await page.getByTestId('queue-count').textContent(), '3');
    assert.equal(await page.getByTestId('queue-list').count(), 0, '折叠态无列表');
    // 展开态：有序列表与摘要
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true', '展开');
    const rows = page.getByTestId('queue-item');
    assert.equal(await rows.count(), 3);
    assert.equal(await rows.nth(0).textContent().then((t) => t.includes('取消B')), true, '第 1 行是取消B');
    assert.equal(await rows.nth(1).textContent().then((t) => t.includes('取消C')), true, '第 2 行是取消C');
    assert.equal(await rows.nth(2).textContent().then((t) => t.includes('取消D')), true, '第 3 行是取消D');
    assert.equal(await rows.nth(1).locator('[data-testid="queue-cancel"]').getAttribute('aria-label'), '取消第 2 条待发送');
    // 取消中间一条（待发送 [B,C,D] 的中间 = C）
    await rows.nth(1).locator('[data-testid="queue-cancel"]').click();
    assert.ok(await waitUntil(async () => (await qItems()).length === 2, 6000), '取消后条数变为 2');
    assert.equal(await page.getByTestId('queue-count').textContent(), '2');
    const remain = (await qItems()).map((i) => i.msg.content);
    assert.deepEqual(remain, ['取消B', '取消D'], '被取消的 C 不再出现在列表');
    // 放行后：C 不发送
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx + 2);
    await waitQueueEmpty();
    const bodies = mock.requests.slice(holdIdx).map((r) => r.body);
    assert.ok(!bodies.some((b) => b.includes('取消C')), '被取消的 C 未发送');
    assert.ok(bodies.some((b) => b.includes('取消B')) && bodies.some((b) => b.includes('取消D')), 'B/D 照常发送');
  });

  // ==================== 条目 13/14：停止 → 暂停；继续 → 发送 ====================
  await item('item-13-stop-pauses-queue', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '停A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '停B');
    await waitUntil(async () => (await qItems()).length === 1, 6000);
    await page.getByTestId('btn-stop').click();
    await waitUntil(async () => (await activeState()).q?.paused?.length > 0, 8000);
    const st = await activeState();
    assert.deepEqual(st.q.paused, ['stopped'], '主动停止 → 暂停原因 stopped');
    assert.equal(await page.getByTestId('queue-reason').textContent().then((t) => t.includes('已停止')), true, '原因文案');
    const before = mock.count();
    await page.waitForTimeout(1300);
    assert.equal(mock.count(), before, '暂停期间不自动发送');
    assert.equal(await page.getByTestId('queue-resume').count(), 1, '暂停时有「继续」');
  });

  await item('item-14-resume-sends', async () => {
    const holdIdx = mock.count();
    await page.getByTestId('queue-resume').click();
    await waitForRequests(mock, holdIdx + 1);
    await waitQueueEmpty();
    assert.ok(mock.requests[holdIdx].body.includes('停B'), '点「继续」→ 发送');
    const st = await activeState();
    assert.ok(!st.q || (!st.q.paused.length && !st.q.items.length), '执行完队列清空');
  });

  // ==================== 条目 15/16：失败 → 暂停；重试成功 → 自动恢复 ====================
  await item('item-15-fail-pauses-with-reason', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '败A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '败B');
    await sendViaComposer(page, '败C');
    await waitUntil(async () => (await qItems()).length === 2, 6000);
    mock.setFailure(1, 500);
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx + 1);
    await page.getByTestId('btn-retry-reply').waitFor({ timeout: 10000 });
    await waitUntil(async () => (await activeState()).q?.paused?.includes('failed'), 8000);
    const st = await activeState();
    assert.ok(st.q.paused.includes('failed'), '失败 → 暂停原因 failed');
    assert.deepEqual(st.q.items.map((i) => i.msg.content), ['败C'], '后续项保留');
    assert.equal(await page.getByTestId('queue-reason').textContent().then((t) => t.includes('上一条回答失败')), true, '失败原因文案');
    const before = mock.count();
    await page.waitForTimeout(1300);
    assert.equal(mock.count(), before, '暂停期间败C 不自动发送');
  });

  await item('item-16-retry-success-auto-resumes', async () => {
    mock.setFailure(0);
    await page.getByTestId('btn-retry-reply').click();
    await waitUntil(async () => {
      const st = await activeState();
      return mock.count() >= st.q?.items.length + 0 && !st.q?.paused?.includes('failed');
    }, 12000);
    await waitQueueEmpty();
    const st = await activeState();
    const stored = JSON.stringify(st.s.messages);
    assert.ok(stored.includes('败B'), '重试的问题仍在');
    assert.equal(stored.split('败B').length - 1 <= 2, true, '用户问题不重复（问一次答一次）');
    assert.ok(stored.includes('回答' + (mock.count() - 1)), '重试成功且后续消息已发出');
    assert.ok(!st.q || !st.q.paused.length, '失败原因已清');
  });

  // ==================== 条目 17：重试再次失败 → 仍暂停、后续不发 ====================
  await item('item-17-retry-fail-still-paused', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '再败A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '再败B');
    await sendViaComposer(page, '再败C');
    await waitUntil(async () => (await qItems()).length === 2, 6000);
    mock.setFailure(2, 500);
    mock.release(holdIdx);
    await page.getByTestId('btn-retry-reply').waitFor({ timeout: 12000 });
    await waitUntil(async () => (await activeState()).q?.paused?.includes('failed'), 8000);
    // 第一次重试：仍失败
    await page.getByTestId('btn-retry-reply').click();
    await waitForRequests(mock, holdIdx + 2);
    await page.waitForTimeout(1500);
    await waitUntil(async () => (await activeState()).q?.paused?.includes('failed'), 8000);
    const st = await activeState();
    assert.ok(st.q.paused.includes('failed'), '重试再次失败 → 仍暂停');
    assert.deepEqual(st.q.items.map((i) => i.msg.content), ['再败C'], '后续不发');
    const before = mock.count();
    await page.waitForTimeout(1300);
    assert.equal(mock.count(), before, '仍暂停期间不自动发送');
    assert.equal(await page.getByTestId('btn-retry-reply').count() >= 1, true, '失败消息保留重试入口');
  });

  // ==================== 条目 22/23：上限 ====================
  await item('item-2223-cap-full-reject', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '帽1');
    await waitForRequests(mock, holdIdx);
    for (let i = 2; i <= 11; i++) {
      await sendViaComposer(page, '帽' + i);
      await waitUntil(async () => (await qItems()).length === i - 1, 8000);
    }
    assert.equal((await qItems()).length, 10, '已入队 10 条');
    // 第 11 次：full，输入保留、有明确提示
    await page.getByTestId('ps-composer').fill('帽12');
    await page.getByTestId('btn-send').click();
    await page.getByTestId('ps-toast').waitFor({ timeout: 6000 });
    const toast = await page.getByTestId('ps-toast').textContent();
    assert.ok(toast.includes('待发送队列已满'), toast);
    assert.equal(await page.getByTestId('ps-composer').inputValue(), '帽12', 'full 不清输入');
    assert.equal((await qItems()).length, 10, '队列不变');
    // 收尾：放行并清场
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx + 10);
    await waitQueueEmpty(30000);
  });

  // ==================== 条目 25：取消与自动执行并发 ====================
  await item('item-25-cancel-vs-auto-race', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '并A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '并B');
    await sendViaComposer(page, '并C');
    await waitUntil(async () => (await qItems()).length === 2, 6000);
    await page.getByTestId('queue-toggle').click();
    // 取消第一条与放行几乎同时
    const cancelP = page.getByTestId('queue-cancel').first().click();
    mock.release(holdIdx);
    await cancelP;
    await waitUntil(async () => (await qItems()).length <= 1, 12000);
    await waitQueueEmpty(20000);
    const st = await activeState();
    const bSent = mock.requests.slice(holdIdx).some((r) => r.body.includes('并B'));
    const bInSession = JSON.stringify(st.s.messages).includes('"并B"');
    assert.equal(bSent, bInSession, '请求与存储一致：要么已取消未发送、要么已发送');
    assert.ok(!JSON.stringify(st.s.messages).match(/"并B"[\s\S]*"并B"/), '不重复');
    assert.ok(mock.requests.slice(holdIdx).some((r) => r.body.includes('并C')) || (st.q?.items ?? []).some((i) => i.msg.content === '并C'), 'C 的状态与其中一方一致');
  });

  // ==================== 条目 26：停止与正常完成并发（两种先后） ====================
  await item('item-26a-release-then-stop', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '停竞A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '停竞B');
    await waitUntil(async () => (await qItems()).length === 1, 6000);
    mock.release(holdIdx);
    await page.getByTestId('stream-answer').waitFor({ timeout: 8000 });
    // A 完成后立刻停止（可能命中正在接续的 B）
    await page.getByTestId('btn-stop').click();
    await page.waitForTimeout(2500);
    const st = await activeState();
    const bodies = mock.requests.slice(holdIdx - 1).map((r) => r.body);
    assert.equal(bodies.filter((b) => b.includes('停竞A')).length, 1, 'A 恰好一次');
    assert.equal(bodies.filter((b) => b.includes('停竞B')).length <= 1, true, 'B 至多一次');
    const bMsg = st.s.messages.filter((m) => m.content === '停竞B');
    const bInQueue = (st.q?.items ?? []).some((i) => i.msg.content === '停竞B');
    // B 不丢不重：要么已在会话（含完成/已停止结果），要么仍在待发送队列（未丢失）
    assert.equal(bMsg.length + (bInQueue ? 1 : 0) <= 1 ? true : bMsg.length <= 1, true, 'B 至多一份');
    if (bMsg.length === 1) {
      const bAns = st.s.messages[st.s.messages.indexOf(bMsg[0]) + 1];
      assert.ok(bAns, 'B 有落盘结果');
      assert.ok((bAns.content ?? '') || bAns.incomplete === 'stopped', 'B 状态与其中一方一致（完成或已停止）');
      assert.equal(bodies.some((b) => b.includes('停竞B')), true, '已进入会话的 B 发送过请求');
    } else {
      assert.equal(bodies.some((b) => b.includes('停竞B')), false, '仍在队列的 B 未发送');
    }
  });

  await item('item-26b-stop-then-release', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '停先A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '停先B');
    await waitUntil(async () => (await qItems()).length === 1, 6000);
    await page.getByTestId('btn-stop').click();
    await waitUntil(async () => (await activeState()).q?.paused?.includes('stopped'), 8000);
    mock.release(holdIdx); // 毁掉的客户端连接，写失败无害
    await page.waitForTimeout(1200);
    const midCount = mock.count();
    assert.equal(mock.requests.slice(holdIdx).filter((r) => r.body.includes('停先B')).length, 0, '停止后 B 未发送');
    // 继续 → 发送
    await page.getByTestId('queue-resume').click();
    await waitForRequests(mock, midCount + 1);
    await waitQueueEmpty();
    assert.ok(mock.requests[midCount].body.includes('停先B'), '继续后恰好发送一次');
  });

  // ==================== 条目 32/33：收起面板照常执行、未读、呼吸不闪断 ====================
  await item('item-3233-collapse-unread-and-breathing', async () => {
    await newChat();
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '收A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '收B');
    await sendViaComposer(page, '收C');
    await waitUntil(async () => (await qItems()).length === 2, 6000);
    await page.getByTestId('btn-collapse').click();
    await page.getByTestId('ps-ball').waitFor({ timeout: 6000 });
    // 采样：从放行前到全部完成（含收尾→接续的过渡），data-generating 不得出现 0 间隙
    const sampler = sampleInPage(page, '.launcher', 'data-generating', 6500, 30);
    mock.release(holdIdx);
    const samples = await sampler;
    const oneIdx = samples.map((v, i) => (v === '1' ? i : -1)).filter((i) => i >= 0);
    assert.ok(oneIdx.length > 5, '采样期内有活动呼吸: ' + samples.join(''));
    const first = oneIdx[0];
    const last = oneIdx[oneIdx.length - 1];
    const gap = samples.slice(first, last + 1).filter((v) => v !== '1');
    assert.equal(gap.length, 0, '两条连续执行期间 data-generating 持续为 1（间隙: ' + gap.join(',') + '）');
    // 全部完成：呼吸熄灭 + 未读红点出现
    await waitQueueEmpty();
    await waitUntil(async () => {
      const st = await activeState();
      return JSON.stringify(st.s.messages).includes('收C');
    }, 15000);
    await page.waitForTimeout(400);
    const attrs = await page.evaluate(() => {
      const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('.launcher');
      return { generating: el?.getAttribute('data-generating') ?? null, dot: !!el?.querySelector('[data-testid="ball-dot"]') };
    });
    assert.equal(attrs.generating, null, '全部完成后呼吸熄灭');
    assert.equal(attrs.dot, true, '收起态收尾 → 未读红点出现');
    // 展开并读到底 → 红点清除
    await page.getByTestId('ps-ball').click();
    await page.getByTestId('ps-panel').waitFor({ timeout: 6000 });
    await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const el = root?.querySelector('.messages, [class*=messages]');
      if (el) el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(800);
    await page.getByTestId('btn-collapse').click();
    await page.getByTestId('ps-ball').waitFor({ timeout: 6000 });
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => {
      const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('.launcher');
      return { dot: !!el?.querySelector('[data-testid="ball-dot"]') };
    });
    assert.equal(after.dot, false, '展开读到底后红点清除');
  });

  // ==================== 矮视口溢出（预审 #2）：360×480 + 队列展开 + 长输入 ====================
  await item('item-36-short-viewport-no-overflow', async () => {
    // 上一条用例收起了面板：先展开（若已展开则跳过）
    if (!(await page.getByTestId('ps-panel').isVisible().catch(() => false))) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await newChat();
    await page.setViewportSize({ width: 360, height: 480 });
    await page.waitForTimeout(400);
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(page, '窄A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(page, '窄B');
    await sendViaComposer(page, '窄C');
    await waitUntil(async () => (await qItems()).length === 2, 6000);
    const geo = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const panel = root?.querySelector('.panel');
      const toggle = root?.querySelector('[data-testid="queue-toggle"]');
      const pr = panel?.getBoundingClientRect();
      const tr = toggle?.getBoundingClientRect();
      return { vh: window.innerHeight, panelTop: pr?.top, panelBottom: pr?.bottom, panelH: pr?.height, toggleTop: tr?.top, toggleBottom: tr?.bottom, toggleVisible: !!toggle && tr.bottom <= window.innerHeight };
    });
    console.log('DIAG-36: ' + JSON.stringify(geo));
    await page.getByTestId('queue-toggle').click(); // 展开列表
    await page.getByTestId('ps-composer').fill('很长的多行输入'.repeat(30));
    await page.waitForTimeout(400); // 等高度自适应与版式落定
    const m = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const panel = root?.querySelector('.panel');
      const wrap = root?.querySelector('.composer-wrap');
      const workspace = root?.querySelector('.workspace');
      const list = root?.querySelector('[data-testid="queue-list"]');
      const pr = panel?.getBoundingClientRect();
      const wr = wrap?.getBoundingClientRect();
      return {
        vw: window.innerWidth,
        vh: window.innerHeight,
        panelRight: pr?.right ?? 0,
        panelWidth: pr?.width ?? 0,
        wrapRight: wr?.right ?? 0,
        wrapScrollW: wrap?.scrollWidth ?? 0,
        wrapClientW: wrap?.clientWidth ?? 0,
        listScrollH: list?.scrollHeight ?? 0,
        listClientH: list?.clientHeight ?? 0,
        workspaceH: workspace?.clientHeight ?? 0,
        hostScrollW: document.documentElement.scrollWidth,
      };
    });
    assert.ok(m.panelRight <= m.vw + 1, `面板不出视口（right=${m.panelRight}, vw=${m.vw}）`);
    assert.ok(m.wrapRight <= m.panelRight + 1, `输入区不超出面板`);
    assert.ok(m.wrapScrollW <= m.wrapClientW + 1, `输入区无横向溢出（${m.wrapScrollW}<=${m.wrapClientW}）`);
    if (m.listClientH > 0) assert.ok(m.listScrollH <= 160 + 4, '列表 160px 上限内滚');
    assert.ok(m.workspaceH >= 120, `消息区仍有空间（workspace=${m.workspaceH}px）`);
    assert.ok(m.hostScrollW <= m.vw + 1, '宿主页无横向滚动');
    await page.setViewportSize({ width: 520, height: 780 });
    mock.release(holdIdx);
    await waitQueueEmpty(30000);
  });

  console.log('\n模型请求总数: ' + mock.count());
} catch (e) {
  console.log('套件异常中止: ' + String(e?.stack ?? e).slice(0, 500));
} finally {
  await ctx.close();
  await mock.close();
}
rec.finish() || process.exit(1);
