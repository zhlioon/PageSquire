// 排队专项端到端（R9，跨上下文场景）：真实构建 + 无头 Edge + 可控 mock 模型。
// 覆盖任务 §11.5 条目：18（刷新）、19（换网页 page 暂停）、20/21（切会话）、27（401→model）、
// 28（连接断开）、29（后台生命周期变化）、35（双标签页同会话）。
// 结果经 makeRecorder 记录（qa/shots/chat-queue-scenarios-e2e-results.json + 汇总行）。
// 用法：cd <worktree> && PS_DIST=.scratch/<构建名> PS_QA_PROFILE=<独立目录> node qa/harness/chat-queue-scenarios-e2e.mjs
import assert from 'node:assert/strict';
import { launchEdge, getExtId, openExtPage, seedLlmProfile, writeSessionRecord, readSessionsMap, makeRecorder } from './lib.mjs';
import { createQueueMock, openQueuePage, sendViaComposer, waitForRequests, waitUntil } from './queue-e2e-lib.mjs';

if (!process.env.PS_QA_PROFILE) throw Error('请指定隔离 PS_QA_PROFILE');
const rec = makeRecorder('chat-queue-scenarios-e2e');

const pageHtml = (mark) =>
  `<title>${mark}</title><article><p>${mark}专属正文标记</p><p>公共段落</p></article>`;

// 场景 19/35 用同一服务器的两个路径区分页面（X/Y）；SPA 切换用 pushState。
const mock = createQueueMock({
  pageHtml: pageHtml('页面X') + '<script>if (location.pathname === "/y") { document.title = "页面Y"; document.querySelector("article p").textContent = "页面Y专属正文标记"; }</script>',
  chunks: 2,
  chunkMs: 100,
});
await mock.listen();

async function item(id, fn) {
  const before = mock.count();
  try {
    await fn();
    rec.record(id, true);
    console.log('PASS', id, `(请求 ${before}→${mock.count()})`);
  } catch (e) {
    rec.record(id, false, String(e?.message ?? e).slice(0, 220));
    console.log('FAIL', id, `(请求 ${before}→${mock.count()})`, '--', String(e?.message ?? e).slice(0, 160));
  }
}

  const ctx = await launchEdge({ width: 520, height: 780 });
  const consoleLogs = [];
  const onConsole = (msg) => {
    const text = msg.text();
    if (text.includes('[ps-debug]')) consoleLogs.push(text.slice(0, 160));
  };
  ctx.on('page', (pg) => pg.on('console', onConsole));
let ctrl;
try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.waitForTimeout(600);
  await seedLlmProfile(ctrl, { baseUrl: mock.baseUrl(), apiKey: 'test', model: 'mock' });
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.settings': { autoExpand: true, sessionPerTab: true } });
  });

  const activeState = async () =>
    ctrl.evaluate(async () => {
      const sid = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '';
      const raw = await chrome.storage.local.get(['ps.q.' + sid, 'ps.s.' + sid]);
      return { sid, q: raw['ps.q.' + sid], s: raw['ps.s.' + sid] };
    });
  const qOf = (sid) =>
    ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.q.' + id))['ps.q.' + id], sid);
  const qItems = async () => (await activeState()).q?.items ?? [];
  const waitQueueEmpty = async (timeout = 20000) =>
    waitUntil(async () => {
      const st = await activeState();
      return (!st.q || (st.q.items.length === 0 && !st.q.inflight)) && mock.inFlight() === 0;
    }, timeout);

  // ==================== 条目 27：401 → 失败消息带「去设置」、暂停原因含 model ====================
  await item('item-27-401-model-pause', async () => {
    const p = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(p, '鉴权A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(p, '鉴权B');
    await sendViaComposer(p, '鉴权C');
    await waitUntil(async () => (await qItems()).length === 2, 6000);
    mock.setFailure(1, 401);
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx + 1);
    // 失败消息带「去设置」（model-recovery 入口）
    await p.getByTestId('btn-error-model-settings').waitFor({ timeout: 12000 });
    await waitUntil(async () => {
      const q = await qOf((await activeState()).sid);
      return !!q && q.paused?.includes('model') && q.paused?.includes('failed');
    }, 10000);
    const q = await qOf((await activeState()).sid);
    assert.ok(q.paused.includes('model'), '暂停原因含 model');
    assert.ok(q.paused.includes('failed'), '暂停原因含 failed');
    assert.equal(await p.getByTestId('queue-reason').textContent().then((t) => t.includes('上一条回答失败')), true, '优先级显示 failed');
    assert.equal(await p.getByTestId('queue-resume').count(), 1, '暂停条有「继续」');
    mock.setFailure(0);
    await p.close();
  });

  // ==================== 条目 28：连接断开 → 暂停；29：后台生命周期变化 ====================
  await item('item-2829-conn-drop-and-sw-restart', async () => {
    const p = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(p, '断连A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(p, '断连B');
    await sendViaComposer(p, '断连C');
    await waitUntil(async () => (await qItems()).length === 2, 6000);
    // 模拟连接断开：先放行让响应头与首段写出（避免 Chromium 对未收到响应头的请求静默重试），
    // 再毁掉流中连接——SW 收到流中断错误，与 chat-tabclose S3 同一手法
    mock.release(holdIdx);
    await new Promise((r) => setTimeout(r, 180));
    mock.destroyOpen();
    try {
      await p.getByTestId('btn-retry-reply').waitFor({ timeout: 12000 });
    } catch (e) {
      const diag = await ctrl.evaluate(async () => {
        const sid = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '';
        const s = (await chrome.storage.local.get('ps.s.' + sid))['ps.s.' + sid];
        return { sid, q: (await chrome.storage.local.get('ps.q.' + sid))['ps.q.' + sid], last: (s?.messages ?? []).at(-1) };
      });
      console.log('DIAG-28: ' + JSON.stringify(diag).slice(0, 600));
      throw e;
    }
    await waitUntil(async () => {
      const q = await qOf((await activeState()).sid);
      return !!q && q.paused?.includes('failed');
    }, 10000);
    assert.equal(await p.getByTestId('queue-reason').textContent().then((t) => t.includes('上一条回答失败')), true, '断连按失败暂停');
    const queueBefore = await qOf((await activeState()).sid);
    assert.equal(queueBefore.items.length, 2, '队列数据仍在');
    const countBefore = mock.count();
    // 条目 29：扩展重载（SW 生命周期变化）——队列数据仍在、不重复调用模型
    const extId2 = await getExtId(ctx); // getExtId 内部强制重载扩展
    await ctrl.close();
    ctrl = await openExtPage(ctx, extId2, 'options.html');
    await ctrl.waitForTimeout(800);
    const sidAfter = (await activeState()).sid;
    const queueAfter = await qOf(sidAfter);
    assert.ok(queueAfter, '重载后队列键仍在');
    assert.equal(queueAfter.items.length, 2, '待发送项仍在');
    assert.ok(queueAfter.paused.length > 0, '重载后队列处于暂停（失败保留 + 启动刷新暂停）');
    await p.waitForTimeout(2500); // 旧页面由 recoverOrphanTabs 重注入：暂停期间不自动发送
    assert.equal(mock.count(), countBefore, '重载后不重复调用模型');
    await p.close();
  });

  // ==================== 条目 18：回答中入队后刷新页面 ====================
  await item('item-18-refresh-keeps-queue', async () => {
    const p = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(p, '刷新A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(p, '刷新B');
    await waitUntil(async () => (await qItems()).length === 1, 6000);
    await p.reload();
    await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await p.waitForTimeout(1200);
    // 队列保留、不自动发送（原因含 refresh）
    await waitUntil(async () => {
      const q = await qOf((await activeState()).sid);
      return q?.paused?.includes('refresh');
    }, 10000);
    const st = await activeState();
    assert.equal(st.q.items.length, 1, '刷新后队列保留');
    assert.equal(mock.count(), holdIdx, '刷新后不自动发送');
    assert.equal(await p.getByTestId('queue-reason').textContent().then((t) => t.includes('网页已刷新')), true, '原因含 refresh');
    // 放行前一条（后台接管落盘）后仍不发
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx);
    await waitUntil(async () => {
      const s = (await activeState()).s;
      return (s?.messages ?? []).some((m) => (m.content ?? '').includes('回答' + holdIdx));
    }, 15000);
    await page_still_paused();
    async function page_still_paused() {
      await p.waitForTimeout(1500);
      const q = await qOf((await activeState()).sid);
      assert.equal(mock.count(), holdIdx, '前一条放行后仍不自动发送');
      assert.ok(q.paused.includes('refresh'), '仍处于刷新暂停');
    }
    // 点「继续」→ 恰好发送一次
    await p.getByTestId('queue-resume').click();
    await waitForRequests(mock, holdIdx + 1);
    await waitQueueEmpty();
    assert.ok(mock.requests[holdIdx].body.includes('刷新B'), '继续后恰好发送一次');
    const s = (await activeState()).s;
    const idxA = s.messages.findIndex((m) => m.content === '刷新A');
    const ansA = s.messages[idxA + 1];
    const idxB = s.messages.findIndex((m) => m.content === '刷新B');
    assert.ok(ansA && (ansA.content ?? '').includes('回答' + holdIdx), '前一条的回答在其问题之后');
    assert.ok(idxB > idxA + 1, '后一条问题在它之后');
    await p.close();
  });

  // ==================== 条目 19：SPA 换页 → page 暂停；继续后用 X 的快照 ====================
  await item('item-19-page-key-pause', async () => {
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: false } });
    });
    const p = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(p, '换页A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(p, '换页B');
    await waitUntil(async () => (await qItems()).length === 1, 6000);
    const pageKeyBefore = (await qItems())[0].pageKey;
    // SPA 站内跳到 /y（轮询 800ms 推进 pageKey）
    await p.evaluate(() => history.pushState({}, '', '/y'));
    await waitUntil(async () => {
      return p.evaluate(() => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        return !!root && !!root.querySelector('[data-testid="ps-panel"]');
      });
    }, 4000);
    await p.waitForTimeout(1200); // 等轮询推进 pageKeyRef
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx);
    // 前一条完成后自动接续被 page 原因挡住
    await waitUntil(async () => {
      const q = await qOf((await activeState()).sid);
      return q?.paused?.includes('page');
    }, 15000);
    const q1 = await qOf((await activeState()).sid);
    assert.ok(q1.paused.includes('page'), '原因含 page');
    assert.equal(await p.getByTestId('queue-reason').textContent().then((t) => t.includes('已切换到其他网页')), true, 'page 原因文案');
    assert.equal(mock.count(), holdIdx, '换页后不自动发送');
    // 「继续」→ 发出；请求与落盘 stamp 用 X 的标题/地址
    await p.getByTestId('queue-resume').click();
    await waitForRequests(mock, holdIdx + 1);
    await waitQueueEmpty();
    const req2 = mock.requests[holdIdx];
    assert.ok(req2.body.includes('换页B'), '继续后发出 B');
    assert.ok(req2.body.includes('页面X专属正文标记'), '请求使用 X 的冻结正文');
    assert.ok(!req2.body.includes('页面Y专属正文标记'), '不串用 Y 的正文');
    const st = await activeState();
    const bMsg = st.s.messages.find((m) => m.content === '换页B');
    assert.ok(bMsg.stamp, 'B 带邮戳');
    assert.ok((bMsg.stamp.url || '').startsWith(mock.origin()), 'stamp 地址为 X');
    assert.equal(bMsg.stamp.title, '页面X', 'stamp 标题为 X');
    assert.equal(pageKeyBefore, mock.origin() + '/', '首项提交时的 pageKey 为 X');
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
    });
    await p.close();
  });

  // ==================== 条目 20/21：流式中入队 → 切会话 → 切回继续 ====================
  await item('item-2021-switch-session-pauses', async () => {
    const p = await openQueuePage(ctx, mock.origin() + '/');
    // 先建一个可切的会话（带一条消息，避免空会话被清理）
    await writeSessionRecord(ctrl, {
      id: 'qa-switch-target', title: '切换目标会话', createdAt: 5, updatedAt: 5,
      messages: [{ role: 'user', content: '目标会话既有问题', ts: 5 }, { role: 'assistant', content: '目标会话既有回答', ts: 6 }],
    });
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(p, '切换A');
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(p, '切换B');
    await waitUntil(async () => (await qItems()).length === 1, 6000);
    const sidA = (await activeState()).sid;
    // 经会话历史切到另一会话（生成中切走：停流等收尾落盘）
    await p.getByTestId('btn-history').click();
    await p.getByTestId('ps-history-layer').waitFor({ timeout: 6000 });
    await p.getByTestId('history-item').filter({ hasText: '切换目标会话' }).click();
    await waitUntil(async () => (await activeState()).sid === 'qa-switch-target', 8000);
    const qA = await qOf(sidA);
    assert.ok(qA.paused.length > 0, '原会话队列已暂停');
    assert.equal(qA.items.length, 1, '原会话待发送项保留');
    const targetBefore = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.s.qa-switch-target'))['ps.s.qa-switch-target']);
    // 另一会话无任何变化
    await p.waitForTimeout(1200);
    const targetAfter = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.s.qa-switch-target'))['ps.s.qa-switch-target']);
    assert.deepEqual(targetAfter.messages, targetBefore.messages, '另一会话记录无变化');
    assert.equal(mock.count(), holdIdx, '切走后不自动发送');
    // 切回原会话：暂停条可见，点「继续」→ 在原会话发出
    await p.getByTestId('btn-history').click();
    await p.getByTestId('ps-history-layer').waitFor({ timeout: 6000 });
    await waitUntil(async () => (await p.getByTestId('history-item').count()) > 0, 6000);
    await p.evaluate((sid) => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const item = [...root.querySelectorAll('[data-testid="history-item"]')].find((n) => n.textContent.includes('切换A'));
      if (item) item.click();
    }, sidA);
    await waitUntil(async () => (await activeState()).sid === sidA, 8000);
    await waitUntil(async () => (await p.getByTestId('queue-resume').count()) === 1, 8000);
    await p.getByTestId('queue-resume').click();
    await waitForRequests(mock, holdIdx + 1);
    await waitQueueEmpty();
    assert.ok(mock.requests[holdIdx].body.includes('切换B'), '切回后「继续」在原会话发出');
    const sA = (await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.s.' + id))['ps.s.' + id], sidA)).messages;
    assert.ok(sA.some((m) => m.content === '切换B'), 'B 已在原会话落盘');
    await p.close();
  });

  // ==================== 条目 35：双标签页同会话（perTab=false） ====================
  await item('item-35-two-tabs-one-session', async () => {
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: false } });
    });
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(p1, '双页A');
    await waitForRequests(mock, holdIdx);
    const p2 = await openQueuePage(ctx, mock.origin() + '/other');
    await p2.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    p1.on('console', onConsole);
    p2.on('console', onConsole);
    await sendViaComposer(p2, '双页B');
    await waitUntil(async () => (await qItems()).length === 1, 8000);
    assert.equal(mock.count(), holdIdx, '标签页 2 提交 B → 入队不发送');
    // 放行 A → B 恰好发送一次（两页都可能被触发，单飞+busy 拒绝保证不重复）
    mock.release(holdIdx);
    try {
      await waitForRequests(mock, holdIdx + 1);
    } catch (e) {
      for (const wait of [1500, 4000]) {
        await new Promise((r) => setTimeout(r, wait));
        const diag = await Promise.all([
          p1.evaluate(() => location.pathname),
          p2.evaluate(() => location.pathname),
          ctrl.evaluate(async () => {
            const sid = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '';
            const s = (await chrome.storage.local.get('ps.s.' + sid))['ps.s.' + sid];
            return { sid, q: (await chrome.storage.local.get('ps.q.' + sid))['ps.q.' + sid], msgCount: (s?.messages ?? []).length };
          }),
        ]);
        console.log(`DIAG-35@+${wait}: p1=${diag[0]} p2=${diag[1]} store=${JSON.stringify(diag[2])}`);
      }
      console.log('CONSOLE-35: ' + consoleLogs.join(' | ').slice(0, 800));
      throw e;
    }
    await waitQueueEmpty();
    assert.equal(mock.requests.slice(holdIdx).filter((r) => r.body.includes('双页B')).length, 1, 'B 恰好发送一次');
    const st = await activeState();
    assert.equal(st.s.messages.filter((m) => m.content === '双页B').length, 1, '存储无重复问题');
    await p1.close();
    await p2.close();
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
    });
  });

  // ==================== 条目 36/37：共享会话下新开标签页不误登记刷新暂停（R2 缺陷 4） ====================
  // 标签页一 A 扣住、B 入队后，另开一个标签页二（原页面不刷新）：另一个文档首次挂载不是
  // 「本页刷新」，不得登记任何暂停、不得显示「网页已刷新」；放行 A 后 B 自动接续恰好一次。
  const barTextOf = (pg) =>
    pg.evaluate(() =>
      document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="queue-bar"]')?.textContent ?? '');
  const twoTabNoRefreshPause = async (id, tab2Path, texts) => {
    // 清场（含上一条目失败残留的扣住响应与暂停队列）：放行全部被扣住的响应，
    // 清会话/草稿/队列键 → 本条目用全新会话，消息文案条目独立避免跨条目断言污染
    for (let n = 1; n <= mock.count(); n++) mock.release(n);
    await ctrl.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.') || k.startsWith('ps.q.'));
      rm.push('ps.sessions', 'ps.activeSessionId');
      await chrome.storage.local.remove(rm);
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: false } });
    });
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    await sendViaComposer(p1, texts[0]);
    await waitForRequests(mock, holdIdx);
    await sendViaComposer(p1, texts[1]);
    await waitUntil(async () => (await qItems()).length === 1, 8000);
    // 标签页二新开（同会话；标签页一不刷新）
    const p2 = await openQueuePage(ctx, mock.origin() + tab2Path);
    await p2.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await p1.waitForTimeout(1500);
    const qMid = await qOf((await activeState()).sid);
    assert.deepEqual(qMid.paused, [], '标签页二挂载后不登记任何暂停');
    const bar1 = await barTextOf(p1);
    const bar2 = await barTextOf(p2);
    assert.ok(!bar1.includes('网页已刷新') && !bar2.includes('网页已刷新'),
      `两个标签页都不显示「网页已刷新」 bar1=${JSON.stringify(bar1)} bar2=${JSON.stringify(bar2)}`);
    // 放行 A → B 自动接续恰好一次、顺序 A→B、队列表清空、无重复
    mock.release(holdIdx);
    await waitForRequests(mock, holdIdx + 1);
    await waitQueueEmpty();
    assert.equal(mock.requests.slice(holdIdx).filter((r) => r.body.includes(texts[1])).length, 1, 'B 恰好发送一次');
    const st = await activeState();
    assert.equal(st.s.messages.filter((m) => m.content === texts[1]).length, 1, '存储无重复问题');
    const idxA = st.s.messages.findIndex((m) => m.content === texts[0]);
    const idxB = st.s.messages.findIndex((m) => m.content === texts[1]);
    assert.ok(idxA >= 0 && idxB > idxA, '顺序 A→B');
    await p1.close();
    await p2.close();
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
    });
  };
  await item('item-36-tab2-same-url-no-refresh-pause', () => twoTabNoRefreshPause('item-36', '/', ['同址A', '同址B']));
  await item('item-37-tab2-diff-url-no-refresh-pause', () => twoTabNoRefreshPause('item-37', '/other', ['异址A', '异址B']));

  console.log('\n模型请求总数: ' + mock.count());
} catch (e) {
  console.log('套件异常中止: ' + String(e?.stack ?? e).slice(0, 500));
} finally {
  await ctx.close();
  await mock.close();
}
rec.finish() || process.exit(1);
