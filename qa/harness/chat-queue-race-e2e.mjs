// R12 竞态回归套件：发送在途时点「新对话」/切换会话，面板不得被设回旧会话。
// 「发送」与「新对话」在同一 JS 任务里零间隙触发（shadowRoot 内对发送按钮与 btn-new-chat
// 连续 .click()），循环 5 轮；每轮断言——最终面板停在新会话（空对话）、ps.activeSessionId
// 等于新会话、旧会话记录里有这条问题与其回答（完整或带停止标记）、之后 2 秒内不再跳回。
// 再对「发送＋切到另一会话」做同样的 5 轮。基线构建（无 waitSendSettled）应有失败轮次。
// 结果经 makeRecorder 记录（qa/shots/chat-queue-race-e2e-results.json + 汇总行）。
// 用法：cd <worktree> && PS_DIST=.scratch/<构建名> PS_QA_PROFILE=<独立目录> node qa/harness/chat-queue-race-e2e.mjs
import assert from 'node:assert/strict';
import { launchEdge, getExtId, openExtPage, seedLlmProfile, makeRecorder } from './lib.mjs';
import { createQueueMock, openQueuePage, rawShadowClicks, waitUntil } from './queue-e2e-lib.mjs';

if (!process.env.PS_QA_PROFILE) throw Error('请指定隔离 PS_QA_PROFILE');
const rec = makeRecorder('chat-queue-race-e2e');

const mock = createQueueMock({
  pageHtml: '<title>竞态e2e</title><article><p>' + '竞态测试正文。'.repeat(400) + '</p></article>',
  chunks: 1,
  chunkMs: 0,
});
await mock.listen();

const ctx = await launchEdge({ width: 520, height: 780 });
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.waitForTimeout(600);
  await seedLlmProfile(ctrl, { baseUrl: mock.baseUrl(), apiKey: 'test', model: 'mock' });
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.settings': { autoExpand: true, sessionPerTab: true } });
    // 预置两个切换目标会话（带消息，不会被空会话清理）；标题可按文本定位历史条目
    for (const [id, title, marker] of [['qa-race-t1', '竞态切换目标一', '目标一既有内容'], ['qa-race-t2', '竞态切换目标二', '目标二既有内容']]) {
      await chrome.storage.local.set({ ['ps.s.' + id]: { id, title, createdAt: 5, updatedAt: 5, messages: [{ role: 'user', content: marker, ts: 5 }, { role: 'assistant', content: marker, ts: 6 }] } });
      const idx = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? [];
      if (!idx.includes(id)) await chrome.storage.local.set({ 'ps.sessions': [...idx, id] });
    }
  });

  const p = await openQueuePage(ctx, mock.origin() + '/');
  const consoleLogs = [];
  p.on('console', (m) => {
    // 失败现场记录（外部首跑 race-newchat 第 3 轮失败过一次、未能复现）：收集页面 console
    // 里 [ps 开头的全部日志（含产品侧 [ps-debug] 等），失败分支随现场一并输出
    if (m.text().includes('[ps')) consoleLogs.push(m.text().slice(0, 200));
  });

  const state = async () =>
    ctrl.evaluate(async () => {
      const sid = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '';
      const raw = await chrome.storage.local.get(['ps.s.' + sid]);
      const s = raw['ps.s.' + sid];
      return { sid, empty: !s || s.messages.length === 0, title: s?.title ?? '' };
    });
  const panelSid = () =>
    p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      if (!root) return 'no-root';
      const empty = root.querySelector('[data-testid="ps-empty"]');
      const composer = root.querySelector('[data-testid="ps-composer"]');
      if (empty) return 'empty';
      return composer && document.activeElement !== null ? 'has-session' : 'no-composer';
    });
  const sessionOf = async (sid) =>
    ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.s.' + id))['ps.s.' + id], sid);

  // 失败现场记录（只加诊断，不改断言与通过条件）：外部首跑 race-newchat 第 3 轮失败过一次
  //（.tmp/recheck-c0c71f8-qa/chat-queue-race-e2e.log），主控与后续复跑均未再现——失败那一刻
  // 把完整现场一次抓全，供事后定位：全部会话记录（id/标题/每条消息角色与前 20 字/incomplete/
  // error 标记）、ps.activeSessionId、本页绑定（sessionStorage 镜像的 sids）、全部队列键、
  // 面板状态（空白/有会话/是否在生成/输入框内容）、页面 console 里 [ps 开头的日志。
  async function captureFailureScene() {
    const scene = await Promise.all([
      ctrl.evaluate(async () => {
        const brief = (s) => s && {
          id: s.id,
          title: s.title ?? '',
          messages: (s.messages ?? []).map((m) => [m.role, String(m.content ?? '').slice(0, 20), m.incomplete ?? '', m.error ? 'error' : '']),
        };
        const all = await chrome.storage.local.get(null);
        const sessions = Object.keys(all).filter((k) => k.startsWith('ps.s.')).map((k) => brief(all[k]));
        const queues = Object.keys(all).filter((k) => k.startsWith('ps.q.')).map((k) => [k, all[k]]);
        return {
          activeSessionId: (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '',
          sessions,
          queues,
        };
      }),
      p.evaluate(() => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        let mirror = null;
        try { mirror = JSON.parse(sessionStorage.getItem('__pagesquire_ui__') ?? 'null'); } catch { mirror = 'unparsable'; }
        return {
          mirror,
          panel: {
            empty: !!root?.querySelector('[data-testid="ps-empty"]'),
            stop: !!root?.querySelector('[data-testid="btn-stop"]'),
            composer: root?.querySelector('[data-testid="ps-composer"]')?.value ?? null,
          },
        };
      }).catch((e) => ({ pageError: String(e).slice(0, 120) })),
    ]);
    const entry = {
      scene: { ...scene[0], ...scene[1] },
      consolePs: consoleLogs.slice(-30),
    };
    console.log('SCENE: ' + JSON.stringify(entry));
  }

  async function record(id, fn) {
    try {
      await fn();
      rec.record(id, true);
      console.log('PASS', id);
    } catch (e) {
      rec.record(id, false, String(e?.message ?? e).slice(0, 220));
      console.log('FAIL', id, '--', String(e?.message ?? e).slice(0, 180));
    }
  }

  // ==================== 发送 + 新对话 × 5 轮 ====================
  await record('race-newchat-5-rounds', async () => {
    let failures = [];
    // 预热：先正常发送一轮，让活动会话存在（空白新鲜态下 onNewChat 的「直接聚焦」分支
    // 按任务书保持不变，竞态轮次的前提是会话已创建）
    await rawShadowClicks(p, [{ type: 'fill', text: '竞态预热问' }]);
    await p.waitForTimeout(80);
    await rawShadowClicks(p, [{ type: 'click', id: 'btn-send' }]);
    await waitUntil(async () => (await state()).sid, 8000);
    // 等预热轮流式结束（btn-stop 消失 = 非生成中），竞态轮次从空闲态开始
    await waitUntil(async () =>
      p.evaluate(() => !document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="btn-stop"]')),
    8000);
    for (let round = 1; round <= 5; round++) {
      const q = `竞态新对话第${round}问`;
      const before = await state();
      // 输入值先落定（等一帧渲染出带新值的 onClick 闭包），随后同一 JS 任务里
      // 「点发送 → 点新对话」零间隙——发送在途窗口内切换（R12 竞态本体）
      await rawShadowClicks(p, [{ type: 'fill', text: q }]);
      await p.waitForTimeout(80);
      const out = await rawShadowClicks(p, [
        { type: 'click', id: 'btn-send' },
        { type: 'click', id: 'btn-new-chat' },
      ]);
      if (out.some((v) => v.startsWith('no-'))) throw new Error('shadow 元素缺失: ' + out.join(','));
      // 等新对话落地（空白新鲜态）
      const landed = await waitUntil(async () => {
        const st = await state();
        return st.sid !== before.sid && st.empty;
      }, 8000);
      if (!landed) failures.push(`第${round}轮:面板未停在新会话(before=${before.sid},after=${(await state()).sid})`);
      // activeSessionId = 新会话
      const st = await state();
      if (st.sid === before.sid) failures.push(`第${round}轮:activeSessionId 未变`);
      // 旧会话记录里有这条问题与其回答（完整或带停止标记）
      const oldS = await sessionOf(before.sid);
      const qMsg = (oldS?.messages ?? []).find((m) => m.role === 'user' && m.content === q);
      if (!qMsg) failures.push(`第${round}轮:旧会话缺这条问题`);
      else {
        const idx = oldS.messages.indexOf(qMsg);
        const ans = oldS.messages[idx + 1];
        if (!ans || ans.role !== 'assistant') failures.push(`第${round}轮:旧会话缺回答占位`);
        else if (!(ans.content ?? '') && ans.incomplete !== 'stopped' && !ans.error && !ans.note) {
          failures.push(`第${round}轮:回答既未完成也无停止标记`);
        }
      }
      // 之后 2 秒内界面不再跳回
      await p.waitForTimeout(2000);
      const after2s = await state();
      if (after2s.sid !== st.sid || !after2s.empty) failures.push(`第${round}轮:2 秒内跳回旧会话`);
      if (failures.length) {
        // 诊断：旧会话记录、队列状态、面板状态；再抓一次完整失败现场（SCENE）
        const diag = await Promise.all([
          sessionOf(before.sid),
          ctrl.evaluate(async () => {
            const sid = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'] ?? '';
            return { sid, q: (await chrome.storage.local.get('ps.q.' + sid))['ps.q.' + sid] };
          }),
          p.evaluate(() => {
            const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
            return {
              empty: !!root?.querySelector('[data-testid="ps-empty"]'),
              stop: !!root?.querySelector('[data-testid="btn-stop"]'),
              composer: root?.querySelector('[data-testid="ps-composer"]')?.value ?? null,
            };
          }),
        ]);
        console.log(`DIAG-NC-R${round}: oldMsgs=${JSON.stringify((diag[0]?.messages ?? []).map((m) => [m.role, (m.content ?? '').slice(0, 24), m.incomplete ?? '']))} q=${JSON.stringify(diag[1].q)} panel=${JSON.stringify(diag[2])}`);
        await captureFailureScene().catch(() => {});
        break; // 一轮失败即停止后续轮次（状态已不可信）
      }
    }
    assert.equal(failures.length, 0, failures.join('；') || '5/5 轮通过');
  });

  // ==================== 发送 + 切到另一会话 × 5 轮 ====================
  await record('race-switch-5-rounds', async () => {
    let failures = [];
    for (let round = 1; round <= 5; round++) {
      const target = round % 2 === 1 ? '竞态切换目标一' : '竞态切换目标二';
      const targetId = round % 2 === 1 ? 'qa-race-t1' : 'qa-race-t2';
      const q = `竞态切换第${round}问`;
      const before = await state();
      // 输入值先落定（等一帧渲染），随后「点发送 → 开历史层」零间隙，历史条目立刻点下——
      // 尽量落在发送在途窗口内（R12 竞态本体）
      await rawShadowClicks(p, [{ type: 'fill', text: q }]);
      await p.waitForTimeout(80);
      await rawShadowClicks(p, [
        { type: 'click', id: 'btn-send' },
        { type: 'click', id: 'btn-history' },
      ]);
      await p.getByTestId('ps-history-layer').waitFor({ timeout: 6000 });
      await p.evaluate((t) => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const item = [...root.querySelectorAll('[data-testid="history-item"]')].find((n) => n.textContent.includes(t));
        if (item) item.click();
      }, target);
      // 等面板落到目标会话
      const landed = await waitUntil(async () => (await state()).sid === targetId, 8000);
      if (!landed) failures.push(`第${round}轮:面板未落到目标会话(实际=${(await state()).sid})`);
      // 旧会话记录里有这条问题与其回答（完整或带停止标记）
      const oldS = await sessionOf(before.sid);
      const qMsg = (oldS?.messages ?? []).find((m) => m.role === 'user' && m.content === q);
      if (!qMsg) failures.push(`第${round}轮:旧会话缺这条问题`);
      else {
        const idx = oldS.messages.indexOf(qMsg);
        const ans = oldS.messages[idx + 1];
        if (!ans || ans.role !== 'assistant') failures.push(`第${round}轮:旧会话缺回答占位`);
        else if (!(ans.content ?? '') && ans.incomplete !== 'stopped' && !ans.error && !ans.note) {
          failures.push(`第${round}轮:回答既未完成也无停止标记`);
        }
      }
      // 之后 2 秒内界面不再跳回
      const st = await state();
      await p.waitForTimeout(2000);
      const after2s = await state();
      if (after2s.sid !== st.sid) failures.push(`第${round}轮:2 秒内跳回(${st.sid}→${after2s.sid})`);
      if (failures.length) {
        await captureFailureScene().catch(() => {});
        break;
      }
    }
    assert.equal(failures.length, 0, failures.join('；') || '5/5 轮通过');
  });

  console.log('\n模型请求总数: ' + mock.count());
} finally {
  await ctx.close();
  await mock.close();
}
rec.finish() || process.exit(1);
