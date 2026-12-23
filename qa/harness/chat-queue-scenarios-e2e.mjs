// 排队专项端到端（R9，跨上下文场景）：真实构建 + 无头 Edge + 可控 mock 模型。
// 覆盖任务 §11.5 条目：18（刷新）、19（换网页 page 暂停）、20/21（切会话）、27（401→model）、
// 28（连接断开）、29（后台生命周期变化）、35（双标签页同会话）。
// 结果经 makeRecorder 记录（qa/shots/chat-queue-scenarios-e2e-results.json + 汇总行）。
// 用法：cd <worktree> && PS_DIST=.scratch/<构建名> PS_QA_PROFILE=<独立目录> node qa/harness/chat-queue-scenarios-e2e.mjs
import assert from 'node:assert/strict';
import { launchEdge, getExtId, openExtPage, seedLlmProfile, writeSessionRecord, readSessionsMap, makeRecorder } from './lib.mjs';
import { createQueueMock, openQueuePage, sendViaComposer, waitForRequests, waitUntil, sampleShadowText } from './queue-e2e-lib.mjs';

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
  // 「待发送」条全文（shadowRoot 内；条未渲染时为 ''）
  const barTextOf = (pg) =>
    pg.evaluate(() =>
      document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="queue-bar"]')?.textContent ?? '');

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

  // ==================== 条目 18（S1 改写）：A 在途、B/C 排队时刷新原页 → 全程不暂停自动继续 ====================
  // 用户决定（2026-12-24）：取消「单纯刷新网页导致的暂停」。提交时已存页面快照，刷新后
  // 照提交时的内容继续回答。断言：刷新前后全程无暂停（采样「待发送」条文案）、A 在途期间
  // 请求数不变、放行 A 后 B、C 自动依次发出共 3 次、B 的请求带提交时正文（刷新后页面已变）
  // 与 A 的回答、无并发。
  await item('item-18-refresh-auto-continues', async () => {
    // 清场（前一条 item-2829 失败残留的扣住响应与暂停队列）：放行全部扣住的响应，
    // 清会话/草稿/队列键 → 本条目用全新共享会话
    for (let n = 1; n <= mock.count(); n++) mock.release(n);
    await ctrl.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.') || k.startsWith('ps.q.'));
      rm.push('ps.sessions', 'ps.activeSessionId');
      await chrome.storage.local.remove(rm);
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: false } });
    });
    const p = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    try {
      await sendViaComposer(p, '刷新A');
      await waitForRequests(mock, holdIdx);
      await sendViaComposer(p, '刷新B');
      await sendViaComposer(p, '刷新C');
      await waitUntil(async () => (await qItems()).length === 2, 6000);
      // 刷新：网页内容变为「刷新后正文标记」（提交时的快照仍是打开时的「队列e2e正文标记」）
      mock.armNextHtml('<title>队列e2e</title><article><p>刷新后正文标记</p><p>公共段落</p></article>');
      await p.reload();
      await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
      // 新文档挂载起全程采样「待发送」条文案（覆盖放行 A 前后与 B/C 自动接续；
      // 失败路径 finally 关页会打断采样，静默归空避免 unhandled rejection 打崩套件）
      const barSample = sampleShadowText(p, '[data-testid="queue-bar"]', 12000, 40).catch(() => []);
      // 刷新后到放行 A 期间：无暂停登记、无「网页已刷新」、无新请求
      await p.waitForTimeout(1500);
      assert.equal(mock.count(), holdIdx, '刷新后不产生新请求（A 仍在后台生成）');
      const q1 = await qOf((await activeState()).sid);
      assert.deepEqual(q1?.paused ?? [], [], '刷新后不登记任何暂停');
      assert.equal(q1?.items?.length, 2, '刷新后队列保留');
      assert.ok(
        !(await barTextOf(p)).includes('网页已刷新'),
        '不显示「网页已刷新」 bar=' + JSON.stringify(await barTextOf(p)),
      );
      // 放行 A：后台接管收尾落盘 → B 自动接续（无需手动继续）
      mock.release(holdIdx);
      await waitForRequests(mock, holdIdx + 2);
      await waitQueueEmpty(30000);
      const samples = await barSample;
      assert.ok(
        samples.every((t) => !t.includes('网页已刷新') && !t.includes('已暂停')),
        '全程「待发送」条无暂停文案: ' + JSON.stringify(samples.filter((t) => t !== 'hidden').slice(0, 6)),
      );
      assert.equal(mock.count(), holdIdx + 2, 'A→B→C 共 3 次请求');
      const lastUserOf = (body) => {
        try {
          const arr = JSON.parse(body).messages;
          for (let i = arr.length - 1; i >= 0; i--) if (arr[i].role === 'user') return arr[i].content;
        } catch { /* ignore */ }
        return '?';
      };
      assert.deepEqual(
        mock.requests.slice(holdIdx - 1).map((r) => lastUserOf(r.body)),
        ['刷新A', '刷新B', '刷新C'],
        '顺序 A→B→C',
      );
      assert.ok(
        mock.requests.slice(holdIdx - 1).every((r, i) => i === 0 || r.at >= mock.requests[holdIdx - 2 + i].finishedAt),
        '无并发（每一请求在前一请求收尾后到达）',
      );
      const reqB = mock.requests[holdIdx];
      assert.ok(reqB.body.includes('页面X专属正文标记'), 'B 的请求带提交时的页面正文');
      assert.ok(!reqB.body.includes('刷新后正文标记'), 'B 的请求不带刷新后的页面正文');
      assert.ok(reqB.body.includes('回答' + holdIdx + '：'), 'B 的请求带 A 的回答');
      const st = await activeState();
      assert.equal(st.s.messages.filter((m) => m.content === '刷新B').length, 1, '存储无重复问题');
    } finally {
      // 失败时也不扣住响应/留着页面，避免污染后续用例
      mock.release(holdIdx);
      await p.close();
      await ctrl.evaluate(async () => {
        const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
        await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
      });
    }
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

  // ==================== 条目 40–48：外部复验退回 Q1——共享会话被另一个标签页误暂停 ====================
  // 规则（任务书 §二 R1–R5）：自动接续的网页比对与启动刷新登记按「提交页标签身份」判定，
  // 不能只比网址——旁观页（非提交页且网址不同）在提交页在岗时不得替整个会话登记 page/refresh
  // 暂停（静默让位，由提交页接着发）；提交页不在岗时保持改动前的兜底（400ms 后 page 暂停 +
  // 手动「继续」出口）。提交页身份 = queue.op submit 时的 sender.tab.id（条目 fromTabId）；
  // 在岗 = 后台向该标签页发 queue.pageProbe、界面脚本应答当前 pageKey 且等于队首条目网址。

  // 清场：关闭全部网页标签页（前序用例失败时遗留的页面会以同址页身份参与分发/登记，
  // 污染后续用例）、放行全部扣住的响应，清会话/草稿/队列键；perTabMode=false 共享会话
  //（true＝独立会话）
  const resetForQueueScenario = async (perTabMode) => {
    for (const pg of ctx.pages()) {
      if (pg !== ctrl && !pg.isClosed()) await pg.close().catch(() => undefined);
    }
    for (let n = 1; n <= mock.count(); n++) mock.release(n);
    await ctrl.evaluate(async (perTab) => {
      const all = await chrome.storage.local.get(null);
      const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.') || k.startsWith('ps.q.'));
      rm.push('ps.sessions', 'ps.activeSessionId');
      await chrome.storage.local.remove(rm);
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: perTab } });
    }, perTabMode);
  };
  const sidOf = async () =>
    ctrl.evaluate(async () => (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '');
  // 读指定会话的队列原始状态（含条目的 fromTabId 等新字段，不经归一化裁剪）
  const rawQOf = async () =>
    ctrl.evaluate(async (sid) => (await chrome.storage.local.get('ps.q.' + sid))['ps.q.' + sid], await sidOf());
  // 队列收尾干净：无待发送、无在途、无生成中请求
  const waitQueueSettled = async (timeout = 20000) =>
    waitUntil(async () => {
      const st = await rawQOf();
      return (!st || (st.items.length === 0 && !st.inflight)) && mock.inFlight() === 0;
    }, timeout);
  // inflight 指向 itemId 且由提交页（条目 fromTabId）所在标签页分发
  const assertDispatchedBySubmitter = async (itemId, fromTabId, label) => {
    await waitUntil(async () => (await rawQOf())?.inflight?.itemId === itemId, 8000);
    const f = (await rawQOf()).inflight;
    assert.ok(f.tabId !== undefined, `${label}：inflight.tabId 已登记（分发标签页身份）`);
    assert.equal(f.tabId, fromTabId, `${label}：由提交页所在标签页分发`);
  };

  // ---- 场景 A（外部复验顺序 1）：三问排队，A 回答中开异址标签页再回原页 → 全程不暂停 ----
  await item('item-40-q1a-bystander-keeps-queue-flowing', async () => {
    await resetForQueueScenario(false);
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdA = mock.count() + 1;
    mock.hold(holdA);
    await sendViaComposer(p1, '排队A');
    await waitForRequests(mock, holdA);
    await sendViaComposer(p1, '排队B');
    await sendViaComposer(p1, '排队C');
    await waitUntil(async () => (await rawQOf())?.items?.length === 2, 8000);
    const q0 = await rawQOf();
    const idB = q0.items[0].id;
    const idC = q0.items[1].id;
    const fromB = q0.items[0].fromTabId;
    const fromC = q0.items[1].fromTabId;
    assert.equal(fromB, fromC, 'B/C 由同一标签页（原页）提交');
    assert.ok(fromB !== undefined, '条目已登记提交页标签身份');
    assert.deepEqual(q0.paused, [], 'B/C 入队后无暂停');
    mock.hold(holdA + 1); // 扣住 B，制造「B 生成期间」的观察窗口
    // A 回答中打开不同网址的标签页二，再回到原页
    const p2 = await openQueuePage(ctx, mock.origin() + '/tab2');
    await p1.bringToFront();
    await p1.waitForTimeout(1500);
    assert.deepEqual((await rawQOf()).paused, [], '旁观页挂载后不登记任何暂停');
    // 放行 A → B 发出；B 生成期间队列保持未暂停（原页正在生成，本来就不能发下一条）
    mock.release(holdA);
    await waitForRequests(mock, holdA + 1);
    await assertDispatchedBySubmitter(idB, fromB, 'B');
    await p1.waitForTimeout(1800);
    assert.deepEqual((await rawQOf()).paused, [], 'B 生成期间队列保持未暂停');
    // 放行 B → C 自动发出，仍由原页分发；C 的请求带 A、B 的回答
    mock.release(holdA + 1);
    await waitForRequests(mock, holdA + 2);
    await assertDispatchedBySubmitter(idC, fromC, 'C');
    await waitQueueSettled();
    assert.equal(mock.count(), holdA + 2, 'A→B→C 共 3 次请求');
    assert.ok(mock.requests[holdA + 1].body.includes('排队C'), '顺序 A→B→C');
    assert.ok(
      mock.requests[holdA + 1].body.includes(`回答${holdA}：`) && mock.requests[holdA + 1].body.includes(`回答${holdA + 1}：`),
      'C 的请求带 A、B 的回答',
    );
    const bar1 = await barTextOf(p1);
    const bar2 = await barTextOf(p2);
    assert.ok(!bar1.includes('已切换') && !bar1.includes('网页已刷新'), `原页无暂停文案 bar1=${JSON.stringify(bar1)}`);
    assert.ok(!bar2.includes('已切换') && !bar2.includes('网页已刷新'), `旁观页无暂停文案 bar2=${JSON.stringify(bar2)}`);
    await p1.close();
    await p2.close();
  });

  // ---- 场景 B（外部复验顺序 2）：A 回答中先开异址标签页二，回原页再提交 B → 不暂停 ----
  await item('item-41-q1b-submit-after-bystander-opened', async () => {
    await resetForQueueScenario(false);
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdA = mock.count() + 1;
    mock.hold(holdA);
    await sendViaComposer(p1, '回页A');
    await waitForRequests(mock, holdA);
    const p2 = await openQueuePage(ctx, mock.origin() + '/tab2'); // A 回答中先开异址页
    await p1.bringToFront();
    await p1.waitForTimeout(800);
    await sendViaComposer(p1, '回页B'); // 回原页再提交 B
    await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
    const q0 = await rawQOf();
    const idB = q0.items[0].id;
    await p1.waitForTimeout(1700); // A 仍在生成（外部复验等待约 1.7 秒后放行）
    assert.deepEqual((await rawQOf()).paused, [], '旁观页在场时回原页提交不被登记暂停');
    mock.release(holdA);
    await waitForRequests(mock, holdA + 1);
    await assertDispatchedBySubmitter(idB, q0.items[0].fromTabId, 'B');
    await waitQueueSettled();
    assert.equal(mock.count(), holdA + 1, 'A 完成后 B 自动发（共 2 次请求）');
    const bar1 = await barTextOf(p1);
    assert.ok(!bar1.includes('已切换') && !bar1.includes('网页已刷新'), `原页无暂停文案 bar1=${JSON.stringify(bar1)}`);
    await p1.close();
    await p2.close();
  });

  // ---- 场景 C（外部复验顺序 3）：只刷新异址旁观页 → 不登记 refresh、不暂停 ----
  await item('item-42-q1c-bystander-reload-no-refresh-pause', async () => {
    await resetForQueueScenario(false);
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdA = mock.count() + 1;
    mock.hold(holdA);
    await sendViaComposer(p1, '旁观刷A');
    await waitForRequests(mock, holdA);
    await sendViaComposer(p1, '旁观刷B');
    await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
    const p2 = await openQueuePage(ctx, mock.origin() + '/tab2'); // 开异址标签页后只刷新它
    await p2.waitForTimeout(600);
    await p2.reload({ waitUntil: 'load' });
    await p2.getByTestId('ps-panel').waitFor({ timeout: 15000 });
    await p1.bringToFront();
    await p1.waitForTimeout(2000);
    assert.deepEqual((await rawQOf()).paused, [], '只刷新异址旁观页不登记任何暂停');
    mock.release(holdA);
    await waitForRequests(mock, holdA + 1);
    await waitQueueSettled();
    assert.equal(mock.count(), holdA + 1, 'A 完成后 B 自动发（共 2 次请求）');
    const bar1 = await barTextOf(p1);
    const bar2 = await barTextOf(p2);
    assert.ok(!bar1.includes('网页已刷新') && !bar2.includes('网页已刷新'), `两个标签页都不显示「网页已刷新」 bar1=${JSON.stringify(bar1)} bar2=${JSON.stringify(bar2)}`);
    await p1.close();
    await p2.close();
  });

  // ---- 场景 D（主控补充）：只刷新同址第二页（孪生页）→ 不登记 refresh（不能只比网址） ----
  await item('item-43-q1d-twin-reload-no-refresh-pause', async () => {
    await resetForQueueScenario(false);
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdA = mock.count() + 1;
    mock.hold(holdA);
    await sendViaComposer(p1, '同址刷A');
    await waitForRequests(mock, holdA);
    await sendViaComposer(p1, '同址刷B');
    await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
    const p2 = await openQueuePage(ctx, mock.origin() + '/'); // 同网址（同址第二页）
    await p2.waitForTimeout(600);
    await p2.reload({ waitUntil: 'load' });
    await p2.getByTestId('ps-panel').waitFor({ timeout: 15000 });
    await p1.bringToFront();
    await p1.waitForTimeout(2000);
    assert.deepEqual((await rawQOf()).paused, [], '只刷新同址第二页不登记任何暂停');
    mock.release(holdA);
    await waitForRequests(mock, holdA + 1);
    await waitQueueSettled();
    assert.equal(mock.count(), holdA + 1, 'A 完成后 B 自动发（共 2 次请求）');
    const bar1 = await barTextOf(p1);
    const bar2 = await barTextOf(p2);
    assert.ok(!bar1.includes('网页已刷新') && !bar2.includes('网页已刷新'), `两个标签页都不显示「网页已刷新」 bar1=${JSON.stringify(bar1)} bar2=${JSON.stringify(bar2)}`);
    await p1.close();
    await p2.close();
  });

  // ---- 场景 E：提交页被关、只剩异址旁观页 → 与改动前一致：page 暂停 + 手动「继续」出口 ----
  await item('item-44-q1e-submit-page-closed-fallback', async () => {
    await resetForQueueScenario(false);
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdA = mock.count() + 1;
    mock.hold(holdA);
    await sendViaComposer(p1, '关页A');
    await waitForRequests(mock, holdA);
    await sendViaComposer(p1, '关页B');
    await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
    const p2 = await openQueuePage(ctx, mock.origin() + '/tab2');
    await p2.waitForTimeout(600);
    await p1.close(); // 提交页被关
    mock.release(holdA); // 放行 A → 后台接管收尾落盘（关页续答语义）
    await p2.getByTestId('queue-reason').waitFor({ timeout: 20000 });
    await waitUntil(async () => (await p2.getByTestId('queue-resume').count()) === 1, 10000);
    const q = await rawQOf();
    assert.ok(q.paused.includes('page'), '提交页不在岗 → 兜底登记 page');
    assert.ok((await p2.getByTestId('queue-reason').textContent()).includes('已切换到其他网页'), '文案与改动前一致');
    assert.equal(mock.count(), holdA, '暂停期间不自动发送');
    await p2.getByTestId('queue-resume').click();
    await waitForRequests(mock, holdA + 1);
    await waitQueueSettled();
    assert.ok(mock.requests[holdA].body.includes('关页B'), '点「继续」后 B 发出（兜底出口保留）');
    await p2.close();
  });

  // ---- 场景 G：提交页同一标签页整页导航到别的网址 → 与改动前一致：page 暂停（非 refresh） ----
  await item('item-45-q1g-submit-page-full-nav', async () => {
    await resetForQueueScenario(false);
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdA = mock.count() + 1;
    mock.hold(holdA);
    await sendViaComposer(p1, '整页A');
    await waitForRequests(mock, holdA);
    await sendViaComposer(p1, '整页B');
    await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
    await p1.goto(mock.origin() + '/y', { waitUntil: 'load' }); // 同一标签页整页导航
    await p1.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await p1.waitForTimeout(1200); // 跨过挂载触发的 400ms 复查窗口
    // 退回修复 4：A 还在生成时不登记 page 暂停（保持改动前时点）——
    // 此时点「继续」不会被吞（没有暂停可清；A 结束后的自动接续是唯一裁判）
    assert.deepEqual((await rawQOf())?.paused ?? [], [], 'A 生成期间不登记 page 暂停');
    assert.equal(await p1.getByTestId('queue-resume').count(), 0, 'A 生成期间无「继续」按钮');
    // 放行 A（后台接管落盘）：落盘的存储事件触发新文档（提交页自己，网址已不符）接续判定
    // → 此刻才登记 page 暂停（与改动前时点一致）
    mock.release(holdA);
    await waitUntil(async () => ((await rawQOf())?.paused ?? []).includes('page'), 20000);
    const q = await rawQOf();
    assert.ok(q.paused.includes('page'), '提交页整页离页 → page 暂停');
    assert.ok(!q.paused.includes('refresh'), '整页导航不登记 refresh');
    assert.equal(mock.count(), holdA, '暂停期间不自动发送');
    assert.ok((await p1.getByTestId('queue-reason').textContent()).includes('已切换到其他网页'), '文案与改动前一致');
    await p1.getByTestId('queue-resume').click();
    await waitForRequests(mock, holdA + 1);
    await waitQueueSettled();
    assert.ok(mock.requests[holdA].body.includes('整页B'), '继续后 B 发出');
    assert.ok(
      mock.requests[holdA].body.includes('页面X专属正文标记') && !mock.requests[holdA].body.includes('页面Y专属正文标记'),
      '继续后使用 X 的冻结快照，不串用 Y 的正文',
    );
    await p1.close();
  });

  // ---- 场景 K：两个标签页各自提问进同一会话队列 → B 由原页分发、C 由异址页分发 ----
  await item('item-46-q1k-two-tabs-same-session-queue', async () => {
    await resetForQueueScenario(false);
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdA = mock.count() + 1;
    mock.hold(holdA);
    await sendViaComposer(p1, '双页主A');
    await waitForRequests(mock, holdA);
    await sendViaComposer(p1, '双页主B');
    await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
    const p2 = await openQueuePage(ctx, mock.origin() + '/y'); // 异址页（同一共享会话）
    await p2.waitForTimeout(600);
    await sendViaComposer(p2, '双页异C');
    await waitUntil(async () => (await rawQOf())?.items?.length === 2, 8000);
    const q0 = await rawQOf();
    const idB = q0.items[0].id;
    const idC = q0.items[1].id;
    assert.ok(q0.items[0].fromTabId !== q0.items[1].fromTabId, 'B/C 来自不同标签页');
    assert.deepEqual(q0.paused, [], 'C 入队后无暂停');
    mock.hold(holdA + 1); // 扣住 B
    mock.release(holdA);
    await waitForRequests(mock, holdA + 1);
    await assertDispatchedBySubmitter(idB, q0.items[0].fromTabId, 'B');
    await p1.waitForTimeout(1500);
    assert.deepEqual((await rawQOf()).paused, [], 'B 生成期间队列保持未暂停');
    mock.release(holdA + 1);
    await waitForRequests(mock, holdA + 2);
    await assertDispatchedBySubmitter(idC, q0.items[1].fromTabId, 'C');
    await waitQueueSettled();
    assert.equal(mock.count(), holdA + 2, 'A→B→C 共 3 次请求');
    assert.ok(mock.requests[holdA + 1].body.includes('双页异C'), '顺序 A→B→C');
    assert.ok(
      mock.requests[holdA + 1].body.includes(`回答${holdA}：`) && mock.requests[holdA + 1].body.includes(`回答${holdA + 1}：`),
      'C 的请求带 A、B 的回答',
    );
    const bar1 = await barTextOf(p1);
    const bar2 = await barTextOf(p2);
    assert.ok(!bar1.includes('已切换') && !bar1.includes('网页已刷新'), `原页无暂停文案 bar1=${JSON.stringify(bar1)}`);
    assert.ok(!bar2.includes('已切换') && !bar2.includes('网页已刷新'), `异址页无暂停文案 bar2=${JSON.stringify(bar2)}`);
    await p1.close();
    await p2.close();
  });

  // ---- 场景 L（R3 归属转移）：原页发 A、B、C；同址第二页与异址旁观页在场；关掉原页 ----
  // 同址第二页自动接续 B、C（A 那次被关页中断、由后台接管落盘）；旁观页不登记暂停
  await item('item-47-q1l-ownership-transfers-on-dispatch', async () => {
    await resetForQueueScenario(false);
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdA = mock.count() + 1;
    mock.hold(holdA);
    await sendViaComposer(p1, '转移A');
    await waitForRequests(mock, holdA);
    await sendViaComposer(p1, '转移B');
    await sendViaComposer(p1, '转移C');
    await waitUntil(async () => (await rawQOf())?.items?.length === 2, 8000);
    const q0 = await rawQOf();
    const idB = q0.items[0].id;
    const idC = q0.items[1].id;
    const submitterTab = q0.items[0].fromTabId; // 原页（提交 A/B/C 的标签页）
    mock.hold(holdA + 1); // 扣住 B
    const p2 = await openQueuePage(ctx, mock.origin() + '/'); // 同址第二页
    const p3 = await openQueuePage(ctx, mock.origin() + '/tab2'); // 异址旁观页
    await p1.close();
    // 原页已关：放行 A → 后台接管落盘 → 同址第二页自动接续 B（R5 同址分发权）
    mock.release(holdA);
    await waitForRequests(mock, holdA + 1);
    await waitUntil(async () => (await rawQOf())?.inflight?.itemId === idB, 8000);
    const inflightB = (await rawQOf()).inflight;
    assert.deepEqual((await rawQOf()).paused, [], '原页关闭后 B 由同址第二页接续，无暂停');
    assert.ok(inflightB.tabId !== undefined && inflightB.tabId !== submitterTab, 'B 由同址第二页（非提交页）分发');
    // R3：B 分发后，队列里同网址条目 C 的提交页改记为同址第二页
    await waitUntil(async () => (await rawQOf())?.items?.[0]?.id === idC && (await rawQOf()).items[0].fromTabId === inflightB.tabId, 8000);
    const qMid = await rawQOf();
    assert.ok(qMid.items[0]?.fromTabId === inflightB.tabId, `C 的提交页已转移给同址第二页（R3）fromTabId=${qMid.items[0]?.fromTabId} dispatchTab=${inflightB.tabId}`);
    await p2.waitForTimeout(1500);
    assert.deepEqual((await rawQOf()).paused, [], 'B 生成期间队列保持未暂停（旁观页不登记）');
    // 放行 B → C 由同址第二页继续分发
    mock.release(holdA + 1);
    await waitForRequests(mock, holdA + 2);
    await waitUntil(async () => (await rawQOf())?.inflight?.itemId === idC, 8000);
    const inflightC = (await rawQOf()).inflight;
    assert.ok(inflightC.tabId !== undefined && inflightC.tabId === qMid.items[0].fromTabId, 'C 由同址第二页（转移后的提交页）分发');
    await waitQueueSettled();
    assert.equal(mock.count(), holdA + 2, 'A→B→C 共 3 次请求');
    assert.ok(mock.requests[holdA + 1].body.includes('转移C'), '顺序 A→B→C');
    const bar2 = await barTextOf(p2);
    const bar3 = await barTextOf(p3);
    assert.ok(!bar2.includes('已切换') && !bar2.includes('网页已刷新'), `同址第二页无暂停文案 bar2=${JSON.stringify(bar2)}`);
    assert.ok(!bar3.includes('已切换') && !bar3.includes('网页已刷新'), `旁观页无暂停文案 bar3=${JSON.stringify(bar3)}`);
    await p2.close();
    await p3.close();
  });

  // ---- 场景 M（变体）：默认设置（独立会话）：异址新标签页与同址第二页刷新都不影响原会话 ----
  await item('item-48-q1m-per-tab-reload-no-pause', async () => {
    await resetForQueueScenario(true); // 「换页面后使用新会话」开启
    const p1 = await openQueuePage(ctx, mock.origin() + '/');
    const holdA = mock.count() + 1;
    mock.hold(holdA);
    await sendViaComposer(p1, '独立A');
    await waitForRequests(mock, holdA);
    await sendViaComposer(p1, '独立B');
    await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
    const p2 = await openQueuePage(ctx, mock.origin() + '/tab2'); // 异址新标签页（独立会话）
    await p2.waitForTimeout(600);
    const p3 = await openQueuePage(ctx, mock.origin() + '/'); // 同址第二页（perTab 镜像按标签页隔离）
    await p3.waitForTimeout(600);
    await p3.reload({ waitUntil: 'load' }); // 只刷新同址第二页
    await p3.getByTestId('ps-panel').waitFor({ timeout: 15000 });
    await p1.bringToFront();
    await p1.waitForTimeout(2000);
    assert.deepEqual((await rawQOf()).paused, [], '独立会话下同址第二页刷新不登记暂停');
    mock.release(holdA);
    await waitForRequests(mock, holdA + 1);
    await waitQueueSettled();
    assert.equal(mock.count(), holdA + 1, 'A 完成后 B 自动发（共 2 次请求）');
    const bar1 = await barTextOf(p1);
    const bar3 = await barTextOf(p3);
    assert.ok(!bar1.includes('网页已刷新') && !bar3.includes('网页已刷新'), `两个标签页都不显示「网页已刷新」 bar1=${JSON.stringify(bar1)} bar3=${JSON.stringify(bar3)}`);
    await p1.close();
    await p2.close();
    await p3.close();
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
    });
  });

  // ==================== 条目 49–58（R4 取消「单纯刷新导致的暂停」） ====================
  // 用户决定（2026-12-24）：取消刷新暂停；浏览器重启恢复、扩展重载后也自动继续；不要「全部取消」。
  // 名词：提交页/同址页/旁观页沿用 Q1 口径。「原负责标签页已不在」由 dispatch 向原负责标签页
  // 询问（复用 queue.pageProbe，2 秒上限）；不应答/网址对不上 → 按手动「继续」同一条路接管续启。

  // 读后台 chrome.tabs.query({}) 能拿到的标签页 id 清单（无 tabs 权限拿不到普通网页 url）
  const queryTabIds = async () =>
    (await ctrl.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.id))) ?? [];

  // 直接写存储构造「浏览器重启后」的现场：会话末尾是 A 的用户消息＋空占位（mid=m_a）、
  // 队列 items=[B,C]（或指定）、paused、inflight 指向 A 且 tabId=失效值。ps.activeSessionId 指向该会话。
  const seedRestartState = async (sid, origin, opts = {}) => {
    const cfg = {
      inflight: null, // { tabId } 或 null（不构造 inflight）
      paused: [],
      items: ['重启B', '重启C'],
      tailUser: '重启A', // null = 会话末尾不构造 A 的轮次
      ...opts,
    };
    await ctrl.evaluate(async (c) => {
      const stamp = { title: '重启恢复页', url: c.origin + '/', text: '', mode: 'page' };
      const messages = [
        { role: 'user', content: '历史问题', ts: 900 },
        { role: 'assistant', content: '历史回答', ts: 950 },
      ];
      if (c.tailUser) {
        messages.push({ role: 'user', content: c.tailUser, ts: 1000, stamp });
        messages.push({ role: 'assistant', content: '', ts: 1001, mid: 'm_a' });
      }
      const items = c.items.map((content, i) => ({
        id: 'q_i' + i,
        sessionId: c.sid,
        source: 'panel',
        pageKey: c.origin + '/',
        createdAt: 1002 + i,
        msg: { role: 'user', content, ts: 1002 + i, stamp },
      }));
      const prev = ((await chrome.storage.local.get('ps.sessions'))['ps.sessions']) ?? [];
      await chrome.storage.local.set({
        ['ps.s.' + c.sid]: { id: c.sid, title: 'R4 接管场景', createdAt: 5, updatedAt: 5, messages },
        ['ps.sessions']: [...prev.filter((x) => x !== c.sid), c.sid],
        'ps.activeSessionId': c.sid,
        ['ps.q.' + c.sid]: {
          items,
          paused: c.paused,
          ...(c.inflight
            ? { inflight: { itemId: 'q_a', mid: 'm_a', userTs: 1000, source: 'panel', tabId: c.inflight.tabId, at: 1001, stamp } }
            : {}),
          updatedAt: 1003,
        },
      });
    }, { sid, origin, ...cfg });
  };

  // S4/S5 的接管断言：A 被接管重新生成一次（同一条用户消息＋完整回答各一条）→ B、C 依次发出
  //（新请求共 3 次，序号 count0+1 起）；全程无暂停、无重复消息、顺序正确。texts=[A,B,C] 的用户消息文案。
  const assertAutoTakeover = async (p, count0, label, texts = ['重启A', '重启B', '重启C']) => {
    const sid = await sidOf();
    await waitForRequests(mock, count0 + 1);
    await waitQueueSettled(30000);
    assert.equal(mock.count(), count0 + 3, `${label}：A 重生成 + B + C 共 3 次请求`);
    const lastUserOf = (body) => {
      try {
        const arr = JSON.parse(body).messages;
        for (let i = arr.length - 1; i >= 0; i--) if (arr[i].role === 'user') return arr[i].content;
      } catch { /* ignore */ }
      return '?';
    };
    assert.deepEqual(mock.requests.slice(count0).map((r) => lastUserOf(r.body)), texts, `${label}：顺序 A→B→C`);
    const s = await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.s.' + id))['ps.s.' + id], sid);
    assert.equal(s.messages.filter((m) => m.role === 'user' && m.content === texts[0]).length, 1, `${label}：A 用户消息只有一条`);
    const idxA = s.messages.findIndex((m) => m.content === texts[0]);
    const ansA = s.messages[idxA + 1];
    assert.ok(ansA && ansA.role === 'assistant' && (ansA.content ?? '').includes('回答'), `${label}：A 完整回答只有一条`);
    for (const q of [texts[1], texts[2]]) {
      assert.equal(s.messages.filter((m) => m.role === 'user' && m.content === q).length, 1, `${label}：${q} 不重复`);
    }
    assert.deepEqual((await rawQOf())?.paused ?? [], [], `${label}：全程无暂停`);
    const bar = await barTextOf(p);
    assert.ok(!bar.includes('已暂停') && !bar.includes('网页已刷新'), `${label}：无暂停条 bar=${JSON.stringify(bar)}`);
  };

  // ---- 条目 49（S2）：队列已因 stopped 暂停时刷新原页 → 照旧暂停、文案不变、继续可用 ----
  await item('item-49-s2-stopped-pause-survives-reload', async () => {
    await resetForQueueScenario(false);
    const p = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    try {
      await sendViaComposer(p, '停止刷A');
      await waitForRequests(mock, holdIdx);
      await sendViaComposer(p, '停止刷B');
      await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
      await p.getByTestId('btn-stop').click();
      await waitUntil(async () => ((await rawQOf())?.paused ?? []).includes('stopped'), 10000);
      assert.deepEqual((await rawQOf()).paused, ['stopped'], '停止 → paused=[stopped]、inflight 已清');
      await p.reload({ waitUntil: 'load' });
      await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
      await p.waitForTimeout(1500);
      const q = await rawQOf();
      assert.deepEqual(q?.paused ?? [], ['stopped'], '刷新后暂停保留、原因不变');
      assert.equal(q?.items?.length, 1, '待发送项保留');
      assert.equal(mock.count(), holdIdx, '刷新后不自动发送');
      assert.ok((await p.getByTestId('queue-reason').textContent()).includes('已停止'), '文案不变');
      assert.equal(await p.getByTestId('queue-resume').count(), 1, '「继续」可用');
      await p.getByTestId('queue-resume').click();
      await waitForRequests(mock, holdIdx + 1);
      await waitQueueSettled();
      assert.ok(mock.requests[holdIdx].body.includes('停止刷B'), '继续后 B 发出');
    } finally {
      mock.release(holdIdx);
      await p.close();
    }
  });

  // ---- 条目 50（S3）：刷新后网址变了（刷新时跳转到别的网址）→ 与改动前一致：page 暂停 ----
  await item('item-50-s3-reload-redirect-page-pause', async () => {
    await resetForQueueScenario(false);
    const p = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    try {
      await sendViaComposer(p, '跳转A');
      await waitForRequests(mock, holdIdx);
      await sendViaComposer(p, '跳转B');
      await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
      mock.armRedirect('/y'); // 刷新这一次 GET 302 到 /y
      await p.reload({ waitUntil: 'load' });
      await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
      assert.equal(new URL(p.url()).pathname, '/y', '刷新时跳转到 /y');
      mock.release(holdIdx); // 放行 A：后台接管落盘（与 item-45 同一手法）
      await waitUntil(async () => ((await rawQOf())?.paused ?? []).includes('page'), 20000);
      const q = await rawQOf();
      assert.ok(q.paused.includes('page'), '跳转后 page 暂停');
      assert.ok(!q.paused.includes('refresh'), '不登记 refresh');
      assert.equal(mock.count(), holdIdx, '暂停期间不自动发送');
      assert.ok((await p.getByTestId('queue-reason').textContent()).includes('已切换到其他网页'), '文案与改动前一致');
      await p.getByTestId('queue-resume').click();
      await waitForRequests(mock, holdIdx + 1);
      await waitQueueSettled();
      assert.ok(mock.requests[holdIdx].body.includes('跳转B'), '继续后 B 发出');
      assert.ok(
        mock.requests[holdIdx].body.includes('页面X专属正文标记') && !mock.requests[holdIdx].body.includes('页面Y专属正文标记'),
        '继续后使用提交时的冻结快照',
      );
    } finally {
      mock.release(holdIdx);
      await p.close();
    }
  });

  // ---- 条目 51（S4）：扩展重载（chrome.runtime.reload）→ 重注入后 A 被接管重生成一次，B/C 自动继续 ----
  await item('item-51-s4-ext-reload-auto-takeover', async () => {
    await resetForQueueScenario(false);
    const p = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    try {
      await sendViaComposer(p, '重载A');
      await waitForRequests(mock, holdIdx);
      await sendViaComposer(p, '重载B');
      await sendViaComposer(p, '重载C');
      await waitUntil(async () => (await rawQOf())?.items?.length === 2, 8000);
      // 扩展重载：SW 重启（运行登记清空、A 的在途请求被中止）；本机测试页有 host 权限，
      // recoverOrphanTabs 会重新注入 content.js → 新文档挂载 → 初始接续
      const extId2 = await getExtId(ctx); // getExtId 内部强制重载扩展
      await ctrl.close();
      ctrl = await openExtPage(ctx, extId2, 'options.html');
      await ctrl.waitForTimeout(800);
      await assertAutoTakeover(p, holdIdx, '扩展重载', ['重载A', '重载B', '重载C']); // 原 A 请求占第 holdIdx 个序号，新 3 次从 holdIdx+1 起
    } finally {
      // 重载后原请求连接已死，release 写响应失败无害；失败时也不扣住后续用例
      mock.release(holdIdx);
      await p.close();
    }
  });

  // ---- 条目 52（S5①）：失效值＝不存在的标签页 id → 自动接管 ----
  await item('item-52-s5a-dead-tabid-takeover', async () => {
    await resetForQueueScenario(false);
    const origin = mock.origin();
    const count0 = mock.count();
    await seedRestartState('qa-s5a', origin, { inflight: { tabId: 999999 } });
    const p = await openQueuePage(ctx, origin + '/');
    await assertAutoTakeover(p, count0, 'S5①失效标签页 id');
    await p.close();
  });

  // ---- 条目 53（S5②）：失效值＝活着但停在别的网址的标签页 → 询问应答网址不符 → 自动接管 ----
  await item('item-53-s5b-foreign-alive-tab-takeover', async () => {
    await resetForQueueScenario(false);
    const origin = mock.origin();
    const idsBefore = new Set(await queryTabIds());
    const p2 = await openQueuePage(ctx, origin + '/other'); // 活着、停在别的网址（reset 后打开，读不到队列）
    const t2 = (await queryTabIds()).find((id) => !idsBefore.has(id));
    assert.ok(t2 !== undefined, '拿到异址标签页 id');
    const count0 = mock.count();
    await seedRestartState('qa-s5b', origin, { inflight: { tabId: t2 } });
    const p = await openQueuePage(ctx, origin + '/');
    await assertAutoTakeover(p, count0, 'S5②异址标签页 id');
    await p.close();
    await p2.close();
  });

  // ---- 条目 54（S5③）：失效值＝活着、停在队列网址的标签页（本页自己）→ 同标签页接管 ----
  await item('item-54-s5c-same-url-tab-takeover', async () => {
    await resetForQueueScenario(false);
    const origin = mock.origin();
    const idsBefore = new Set(await queryTabIds());
    const p = await openQueuePage(ctx, origin + '/'); // 先开页拿标签 id（此时存储尚无队列）
    const t1 = (await queryTabIds()).find((id) => !idsBefore.has(id));
    assert.ok(t1 !== undefined, '拿到本页标签 id');
    const count0 = mock.count();
    await seedRestartState('qa-s5c', origin, { inflight: { tabId: t1 } });
    await p.reload({ waitUntil: 'load' }); // 新文档挂载 → 初始接续
    await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await assertAutoTakeover(p, count0, 'S5③同址标签页 id');
    await p.close();
  });

  // ---- 条目 55（S6）：旧数据残留 refresh 原因 → 单独出现时丢弃并自动继续；与 stopped 并存时照旧暂停 ----
  await item('item-55-s6-stale-refresh-reason', async () => {
    await resetForQueueScenario(false);
    const origin = mock.origin();
    const count0 = mock.count();
    // 旧数据一：paused=['refresh'] → 读取时丢弃 → 加载后自动继续
    await seedRestartState('qa-s6a', origin, { paused: ['refresh'], items: ['旧数据B'], tailUser: null });
    const p = await openQueuePage(ctx, origin + '/');
    await waitForRequests(mock, count0 + 1);
    await waitQueueSettled();
    assert.equal(mock.count(), count0 + 1, '仅 refresh 的旧数据加载后自动继续（1 次请求）');
    assert.ok(mock.requests[count0].body.includes('旧数据B'), '发出的是排队项');
    assert.deepEqual((await rawQOf())?.paused ?? [], [], '无暂停');
    await p.close();
    // 旧数据二：paused=['refresh','stopped'] → refresh 丢弃、stopped 保留 → 照旧暂停
    await seedRestartState('qa-s6b', origin, { paused: ['refresh', 'stopped'], items: ['旧数据C'], tailUser: null });
    const p2 = await openQueuePage(ctx, origin + '/');
    await p2.waitForTimeout(1500);
    assert.equal(mock.count(), count0 + 1, '仍有 stopped → 照旧暂停不发');
    // 引擎只在读取时归一化丢弃 refresh，不改写存储：键里保留旧数据原样，
    // 面板与 dispatch 都按归一化结果（['stopped']）走
    assert.deepEqual((await rawQOf())?.paused ?? [], ['refresh', 'stopped'], '存储保留旧数据原样');
    assert.ok((await p2.getByTestId('queue-reason').textContent()).includes('已停止'), '显示 stopped 文案（refresh 已被读取丢弃）');
    await p2.getByTestId('queue-resume').click();
    await waitForRequests(mock, count0 + 2);
    await waitQueueSettled();
    assert.ok(mock.requests[count0 + 1].body.includes('旧数据C'), '继续后发出');
    await p2.close();
  });

  // ---- 条目 56（S7）：模拟重启后各标签页加载快慢不一 → 旁观页不登记 page，队列由原页接管 ----
  await item('item-56-s7-slow-owner-load-yields-to-owner', async () => {
    await resetForQueueScenario(false);
    const origin = mock.origin();
    const count0 = mock.count();
    await seedRestartState('qa-s7', origin, { inflight: { tabId: 999999 } });
    mock.setDelay('/', 1500); // 原页的文档响应延迟 1.5 秒（加载快慢不一）
    const p1 = await ctx.newPage();
    const p2 = await ctx.newPage();
    const g2 = p2.goto(origin + '/other', { waitUntil: 'load' }); // 旁观页先启动
    const g1 = p1.goto(origin + '/', { waitUntil: 'load' }); // 原页慢加载
    await g2;
    await p2.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    const bar2Sample = sampleShadowText(p2, '[data-testid="queue-bar"]', 6000, 60).catch(() => []);
    await g1;
    await p1.getByTestId('ps-panel').waitFor({ timeout: 10000 });
    await assertAutoTakeover(p1, count0, 'S7 慢加载原页');
    const samples = await bar2Sample;
    assert.ok(
      samples.every((t) => !t.includes('已切换到其他网页')),
      '旁观页全程不显示「已切换到其他网页」: ' + JSON.stringify(samples.filter((t) => t !== 'hidden').slice(0, 6)),
    );
    assert.deepEqual((await rawQOf())?.paused ?? [], [], '旁观页未登记 page（队列无暂停）');
    mock.clearDelay('/');
    await p1.close();
    await p2.close();
  });

  // ---- 条目 57（S9）：接管后 A 重新生成的过程中点「停止」→ stopped 暂停（与现状一致） ----
  await item('item-57-s9-stop-during-takeover', async () => {
    await resetForQueueScenario(false);
    const origin = mock.origin();
    const count0 = mock.count();
    await seedRestartState('qa-s9', origin, { inflight: { tabId: 999999 } });
    mock.hold(count0 + 1); // 扣住接管重生成的请求（先于到达设置）
    const p = await openQueuePage(ctx, origin + '/');
    try {
      await waitForRequests(mock, count0 + 1);
      await p.getByTestId('btn-stop').waitFor({ timeout: 10000 });
      await p.getByTestId('btn-stop').click();
      await waitUntil(async () => ((await rawQOf())?.paused ?? []).includes('stopped'), 10000);
      assert.deepEqual((await rawQOf()).paused, ['stopped'], '接管重生成中停止 → stopped 暂停');
      assert.equal(mock.count(), count0 + 1, '停止后不再有新请求');
      assert.ok((await p.getByTestId('queue-reason').textContent()).includes('已停止'), '文案与现状一致');
    } finally {
      mock.release(count0 + 1); // 清场：放行被扣住的响应
      await p.close();
    }
  });

  // ---- 条目 58（S10）：默认设置（每个页面独立会话）：A 在途、B 排队时刷新 → 自动继续，2 次请求 ----
  await item('item-58-s10-per-tab-reload-auto-continues', async () => {
    await resetForQueueScenario(true);
    const p = await openQueuePage(ctx, mock.origin() + '/');
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    try {
      await sendViaComposer(p, '独立刷A');
      await waitForRequests(mock, holdIdx);
      await sendViaComposer(p, '独立刷B');
      await waitUntil(async () => (await rawQOf())?.items?.length === 1, 8000);
      mock.armNextHtml('<title>独立会话</title><article><p>刷新后正文标记S10</p><p>公共段落</p></article>');
      await p.reload({ waitUntil: 'load' });
      await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
      mock.release(holdIdx); // 放行 A：SW 后台收尾落盘 → 新文档自动接续发 B
      await waitQueueSettled(30000);
      assert.equal(mock.count(), holdIdx + 1, '刷新后自动继续：A（后台收尾）+ B 共 2 次请求');
      assert.deepEqual((await rawQOf())?.paused ?? [], [], '无暂停');
      assert.ok(mock.requests[holdIdx].body.includes('独立刷B'), 'B 在 A 之后发出');
      assert.ok(!mock.requests[holdIdx].body.includes('刷新后正文标记S10'), 'B 用提交时的冻结快照');
    } finally {
      mock.release(holdIdx);
      await p.close();
      await ctrl.evaluate(async () => {
        const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
        await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
      });
    }
  });

  // ---- 条目 59/60（退回修复 1）：同时打开 2/3 个标签页接管同一在途项 → 认领互斥 ----
  // 现象（主控探针 6/6 轮异常）：两个标签页同时走到「原负责页不在 → 接管」，后到者被
  // 运行登记拒绝后走 requeue，把 A 的提问摘掉放回队首，先到者仍在生成 → A 重复生成、
  // 会话错乱、后续 B 被判失败。修复后：续启认领互斥 + busy 拒绝不退回。
  // 同时打开（Promise.all 并发导航，不逐个等挂载——错开首次接续就不是竞态了），
  // 断言：3 次请求、A 只 1 次、顺序 A→B→C、同一时间最多 1 个请求、roles 序列正确、
  // 全程无暂停；连跑 5 轮。
  const assertRaceTakeover = async (count0, label) => {
    await waitForRequests(mock, count0 + 1);
    await waitQueueSettled(30000);
    assert.equal(mock.count(), count0 + 3, `${label}：恰好 3 次模型请求`);
    const lastUserOf = (body) => {
      try {
        const arr = JSON.parse(body).messages;
        for (let i = arr.length - 1; i >= 0; i--) if (arr[i].role === 'user') return arr[i].content;
      } catch { /* ignore */ }
      return '?';
    };
    const slice = mock.requests.slice(count0);
    assert.deepEqual(slice.map((r) => lastUserOf(r.body)), ['重启A', '重启B', '重启C'], `${label}：顺序 A→B→C`);
    assert.equal(slice.filter((r) => lastUserOf(r.body) === '重启A').length, 1, `${label}：A 只请求 1 次`);
    assert.ok(
      slice.every((r, i) => i === 0 || r.at >= slice[i - 1].finishedAt),
      `${label}：同一时间最多 1 个请求`,
    );
    const sid = await sidOf();
    const s = await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.s.' + id))['ps.s.' + id], sid);
    assert.equal(
      s.messages.map((m) => m.role).join(','),
      'user,assistant,user,assistant,user,assistant,user,assistant',
      `${label}：roles 为 user,assistant 重复 4 次（历史 1 组 + 接管与后续 3 轮）`,
    );
    assert.deepEqual((await rawQOf())?.paused ?? [], [], `${label}：全程无暂停`);
  };
  const raceTakeoverRound = async (label, tabCount) => {
    await resetForQueueScenario(false);
    const origin = mock.origin();
    const count0 = mock.count();
    await seedRestartState('qa-race-' + tabCount, origin, { inflight: { tabId: 999999 } });
    const pages = await Promise.all(
      Array.from({ length: tabCount }, async () => {
        const p = await ctx.newPage();
        await p.goto(origin + '/', { waitUntil: 'load' });
        return p;
      }),
    );
    try {
      await assertRaceTakeover(count0, label);
    } finally {
      for (const p of pages) await p.close().catch(() => undefined);
    }
  };
  await item('item-59-takeover-race-2-tabs-5-rounds', async () => {
    for (let round = 1; round <= 5; round++) await raceTakeoverRound(`item-59 第${round}轮(2页)`, 2);
  });
  await item('item-60-takeover-race-3-tabs-5-rounds', async () => {
    for (let round = 1; round <= 5; round++) await raceTakeoverRound(`item-60 第${round}轮(3页)`, 3);
  });

  // ---- 条目 61（退回修复 3）：活标签页被 recoverOrphanTabs 式重复注入 content.js ----
  // 浏览器启动时后台会对有 host 权限域的活标签页再注入 content.js——旧构建会产生第二个
  // 活实例（两个调度者同 tabId，无限循环调模型）。修复后：content 引导入口按隔离世界标记
  // 防重入 + recoverOrphanTabs 注入前先询问活实例。判据：隔离世界的实例标记（存实例 id）
  // 注入前后不变（重复注入既不挂载也不注册监听），且队列行为正常无循环。
  const readInstanceFlag = (url) =>
    ctrl.evaluate(async (pattern) => {
      const tabs = await chrome.tabs.query({ url: pattern });
      const tab = tabs.find((t) => t.id != null);
      if (!tab?.id) return 'no-tab';
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => (globalThis).__pagesquireContentActive__ ?? null,
      });
      return res?.result ?? null;
    }, url + '*');

  await item('item-61-reinject-content-single-instance', async () => {
    await resetForQueueScenario(false);
    const origin = mock.origin();
    const p = await openQueuePage(ctx, origin + '/');
    const idsBefore = new Set(await queryTabIds());
    const holdIdx = mock.count() + 1;
    mock.hold(holdIdx);
    try {
      await sendViaComposer(p, '重注A');
      await waitForRequests(mock, holdIdx);
      await sendViaComposer(p, '重注B');
      await sendViaComposer(p, '重注C');
      await waitUntil(async () => (await rawQOf())?.items?.length === 2, 8000);
      const flagBefore = await readInstanceFlag(origin + '/');
      assert.ok(typeof flagBefore === 'string' && flagBefore.startsWith('i_'), `注入前活实例标记=${flagBefore}`);
      // 模拟浏览器启动的 recoverOrphanTabs：对活标签页再注入一次 content.js
      const tabId = (await queryTabIds()).find((id) => !idsBefore.has(id));
      assert.ok(tabId !== undefined, '拿到标签页 id');
      const injectRes = await ctrl.evaluate(async (tid) => {
        try {
          await chrome.scripting.executeScript({ target: { tabId: tid }, files: ['content.js'] });
          return 'injected';
        } catch (e) {
          return 'err:' + String(e).slice(0, 80);
        }
      }, tabId);
      assert.equal(injectRes, 'injected', '重复注入执行成功（防重入在 content 入口内）');
      await p.waitForTimeout(800);
      const flagAfter = await readInstanceFlag(origin + '/');
      assert.equal(flagAfter, flagBefore, `重复注入后标记不变（无第二实例）before=${flagBefore} after=${flagAfter}`);
      // 队列照常：放行 A → B、C 自动依次发出；无循环（3 秒内请求不再增长）
      mock.release(holdIdx);
      await waitForRequests(mock, holdIdx + 2);
      await waitQueueSettled();
      assert.equal(mock.count(), holdIdx + 2, 'A→B→C 共 3 次请求');
      const countAfter = mock.count();
      await p.waitForTimeout(3000);
      assert.equal(mock.count(), countAfter, '无循环（3 秒内无新请求）');
      assert.deepEqual((await rawQOf())?.paused ?? [], [], '无暂停');
      const sid = await sidOf();
      const s = await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.s.' + id))['ps.s.' + id], sid);
      assert.equal(
        s.messages.map((m) => m.role).join(','),
        'user,assistant,user,assistant,user,assistant',
        '会话 roles 为 user,assistant 重复 3 次',
      );
    } finally {
      mock.release(holdIdx);
      await p.close();
    }
  });

  console.log('\n模型请求总数: ' + mock.count());
} catch (e) {
  console.log('套件异常中止: ' + String(e?.stack ?? e).slice(0, 500));
} finally {
  await ctx.close();
  await mock.close();
}
rec.finish() || process.exit(1);
