// 悬浮球两态统一提醒（D6）专项套件 A1-A10 + 观察项。
//  实现语义（被测提交：src/content/App.tsx 球渲染两态 + finishAssistant 未读写镜像）：
//   - 活动态（呼吸）= streaming || running 任务 → [data-testid="ps-ball"][data-generating="1"]
//   - 红点常亮 = unread 镜像 || review/failed 任务 → [data-testid="ball-dot"]，点开面板清除，
//     未读写 sessionStorage 镜像（__pagesquire_ui__.unread），刷新后仍在
//   - 两者可并存；展开态不渲染球；面板内「更多」has-pending 状态点行为不变（旧回归）
//  - 全程 mock LLM（离线确定性）：SLOW=20 段 ×350ms 慢流；MOCKERR=延迟 1.5s 回 500；
//    普通提问即时回执。autoExpand=false（收起态才渲染球）。
//  用例：
//   A1 发送后收起、流仍在生成 → data-generating
//   A2 流完成（保持收起）→ data-generating 消失、红点出现（unread 落镜像）
//   A4 A2 之后 F5 → 红点仍在；点开 → 消失（先于 A3 执行，A3 复用其已读态）
//   A3 点开面板 → 红点消失；再收起 → 红点不再出现（已读）
//   A5 生成中收起 + review 任务 → 呼吸与红点并存
//   A6 waiting-rest 任务运行中、无对话生成、收起 → data-generating 且无红点
//   A7 无任何生成/任务/未读 → 球常态（两态皆无）
//   A8 生成失败（mock 500）且面板收着 → 红点出现
//   A9 面板展开 + review 任务 → 更多按钮 has-pending 状态点仍在（旧回归）
//   A10 autoExpand 开 + 镜像 unread=true + 收起态 → 挂载自动展开视为已读
//   OBS 生成中（未收起未完成）F5 → 如实报告刷新后球态与 mirror.unread（SW 续答路径）
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, clearSessionStorage, clearTaskStorage, writeTaskRecord, readTasksMap } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('ball-news');
const ctx = await launchEdge();

// ---------- mock LLM（OpenAI 兼容 SSE） ----------
const SLOW_SEGS = 20; // 20 段 × 350ms ≈ 7s，给收起态观察留足窗口
const slowStats = { aborted: 0, done: 0 };
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let lastUser = '';
    try {
      lastUser = String((JSON.parse(body).messages ?? []).filter((m) => m.role === 'user').pop()?.content ?? '');
    } catch { /* ignore */ }
    const mark = (lastUser.match(/MRK-[A-Z0-9-]+/) ?? ['MRK-GENERIC'])[0];
    const chunk = (text) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    const finish = () => {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };
    if (lastUser.includes('MOCKERR')) {
      // 延迟回 500：给「发送后立即收起」留时间，错误到达时面板已收起
      const tid = setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'MOCKERR-模拟服务故障' } }));
      }, 1500);
      tid.unref?.();
      res.on('close', () => clearTimeout(tid));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    if (!lastUser.includes('SLOW')) {
      chunk(`回执${mark}：内容已收悉。`);
      finish();
      return;
    }
    let i = 0;
    let ended = false;
    const timer = setInterval(() => {
      if (ended) return;
      i++;
      if (i <= SLOW_SEGS) chunk(`慢流${mark}第${i}段。`);
      else {
        ended = true;
        clearInterval(timer);
        finish();
        slowStats.done++;
      }
    }, 350);
    timer.unref?.();
    res.on('close', () => {
      if (!res.writableEnded && !ended) {
        ended = true;
        clearInterval(timer);
        slowStats.aborted++;
      }
    });
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- 测试页 ----------
const URL_P = 'http://127.0.0.1:59741/p1.html';
await ctx.route(URL_P, (r) =>
  r.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><head><title>QA-BALL-测试页</title></head><body><article><h1>QA-BALL</h1><p>PageSquire 悬浮球两态专项测试页正文。</p></article></body></html>',
  }),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ctrl; // options.html 控制页（storage 读写）
const MIRROR_KEY = '__pagesquire_ui__';

/** 球态快照：收起态是否成立、data-generating、红点、镜像 unread，一帧读齐 */
const ballState = (p) =>
  p.evaluate((key) => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const ball = root?.querySelector('[data-testid="ps-ball"]');
    let mirror = null;
    try {
      mirror = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    } catch { /* ignore */ }
    return {
      collapsed: !!ball,
      generating: ball?.getAttribute('data-generating') ?? null,
      dot: !!root?.querySelector('[data-testid="ball-dot"]'),
      unread: mirror?.unread ?? null,
      v: mirror?.v ?? null,
    };
  }, MIRROR_KEY);

/** ≤step 轮询直到 cond 为真或超时；返回最后一帧 */
async function pollBall(p, cond, timeout = 12000, step = 200) {
  const t0 = Date.now();
  let last = null;
  for (;;) {
    last = await ballState(p).catch(() => null);
    if (last && cond(last)) return { ok: true, s: last };
    if (Date.now() - t0 > timeout) return { ok: false, s: last };
    await sleep(step);
  }
}

async function waitUntil(fn, timeout = 8000, step = 200) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      v = null;
    }
    if (v) return v;
    if (Date.now() - t0 > timeout) return null;
    await sleep(step);
  }
}

/** 播种任务（bili 形态）并等 content 的 tasks 快照刷新到位 */
async function seedTask(t) {
  await writeTaskRecord(ctrl, t);
  await ctrl.waitForTimeout(500); // storage.onChanged → refreshTasks 落定
}

try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---------- 前置归一化：清会话/任务；autoExpand=false；LLM→mock；restPort 指向必无服务端口 ----------
  const orig = await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    return { llmBaseUrl: cur.llmBaseUrl, llmApiKey: cur.llmApiKey, llmModel: cur.llmModel, restPort: cur.restPort, autoExpand: cur.autoExpand };
  });
  await clearSessionStorage(ctrl);
  await clearTaskStorage(ctrl);
  await ctrl.evaluate(async (port) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const pid = 'qa-suite-mock';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA套件mock', provider: '自定义', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'mock-key', model: 'mock-model' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      'ps.settings': {
        ...(cur['ps.settings'] ?? {}),
        autoExpand: false,
        sessionPerTab: true,
        llmBaseUrl: `http://127.0.0.1:${port}`,
        llmApiKey: 'mock-key',
        llmModel: 'mock-model',
        restPort: 1, // 必无 REST 服务：waiting-rest 轮询 probe 失败，任务稳定停留
      },
      'ps.ui': { floatingVisible: false },
    });
  }, mockPort);

  // 打开测试页：默认收起（无镜像 + autoExpand=false + floatingVisible=false）→ 球可见
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(URL_P, { waitUntil: 'load' });
  await p.getByTestId('ps-ball').waitFor({ timeout: 8000 });
  await p.waitForTimeout(600); // 挂载异步读回稳定
  const boot = await ballState(p);
  rec.record('A0-boot-collapsed-plain', boot.collapsed && boot.generating === null && !boot.dot && boot.unread !== true,
    `collapsed=${boot.collapsed} generating=${boot.generating} dot=${boot.dot} unread=${boot.unread}`);

  const send = async (text) => {
    await p.locator('[data-testid=ps-composer]').fill(text);
    await p.getByTestId('btn-send').click();
  };
  const expand = async () => {
    await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  };
  const collapse = async () => {
    await p.getByTestId('btn-collapse').click();
    await p.getByTestId('ps-ball').waitFor({ timeout: 5000 });
    await p.waitForTimeout(300);
  };

  // ================= A1. 发送后收起、流仍在生成 → data-generating =================
  await expand();
  await send('A1 流式提问 MRK-A1 SLOW');
  // 流已开始（stream-answer 出现证明 streaming=true），再收起
  await p.getByTestId('stream-answer').waitFor({ timeout: 8000 });
  await collapse();
  const a1 = await pollBall(p, (s) => s.generating === '1' && !s.dot, 4000);
  const a1Task = (await readTasksMap(ctrl));
  const a1NoTasks = Object.keys(a1Task).length === 0;
  rec.record('A1-generating-while-collapsed', a1.ok && a1NoTasks,
    `collapsed=${a1.s?.collapsed} data-generating=${a1.s?.generating} dot=${a1.s?.dot} unread=${a1.s?.unread} tasks=${Object.keys(a1Task).length}（慢流进行中）`);
  await shot(p, 'ball-news-01-A1-generating.png');

  // ================= A2. 流完成（保持收起）→ 呼吸消失、红点出现 =================
  const a2 = await pollBall(p, (s) => s.generating === null && s.dot, 20000);
  rec.record('A2-done-dot-appears', a2.ok && a2.s?.dot === true && a2.s?.unread === true,
    `data-generating=${a2.s?.generating} dot=${a2.s?.dot} mirror.unread=${a2.s?.unread} slowDone=${slowStats.done}（完成时刻面板收起→未读写镜像）`);
  await shot(p, 'ball-news-02-A2-dot.png');

  // ================= A4.（先于 A3）F5 → 红点仍在；点开 → 消失 =================
  await p.reload({ waitUntil: 'load' });
  await p.getByTestId('ps-ball').waitFor({ timeout: 8000 });
  await p.waitForTimeout(800); // unread 初值从镜像同步恢复
  const a4r = await ballState(p);
  rec.record('A4a-f5-keeps-dot', a4r.collapsed && a4r.dot && a4r.unread === true,
    `刷新后 collapsed=${a4r.collapsed} dot=${a4r.dot} mirror.unread=${a4r.unread}`);
  await shot(p, 'ball-news-03-A4-f5-dot.png');
  await expand();
  await p.waitForTimeout(400);
  const a4o = await ballState(p);
  const noBallWhenOpen = (await p.getByTestId('ps-ball').count()) === 0;
  rec.record('A4b-open-clears-dot', !a4o.collapsed && !a4o.dot && a4o.unread === false && noBallWhenOpen,
    `展开后 dot=${a4o.dot} mirror.unread=${a4o.unread} 球不渲染=${noBallWhenOpen}`);

  // ================= A3. 再收起 → 红点不再出现（已读） =================
  await collapse();
  await p.waitForTimeout(1500); // 给「误重现」留观察窗
  const a3 = await ballState(p);
  rec.record('A3-recollapse-no-dot', a3.collapsed && !a3.dot && a3.unread === false,
    `再收起后 dot=${a3.dot} mirror.unread=${a3.unread} data-generating=${a3.generating}`);

  // ================= A5. 生成中收起 + review 任务 → 呼吸与红点并存 =================
  const now5 = Date.now();
  await seedTask({ id: 'bn_a5_review', kind: 'bili', bvid: 'BVQA000001', page: 1, attempts: 1, createdAt: now5 - 60000, updatedAt: now5 - 30000, title: 'A5待确认任务', status: 'review', noteBody: '正文' });
  const a5dot = await pollBall(p, (s) => s.dot, 4000); // review 任务 → 红点（无生成）
  await expand();
  await send('A5 流式提问 MRK-A5 SLOW');
  await p.getByTestId('stream-answer').waitFor({ timeout: 8000 });
  await collapse();
  const a5 = await pollBall(p, (s) => s.generating === '1' && s.dot, 4000);
  rec.record('A5-generating-and-dot-coexist', a5dot.ok && a5.ok,
    `review置红点=${a5dot.ok} 并存帧: data-generating=${a5.s?.generating} dot=${a5.s?.dot} unread=${a5.s?.unread}（红点由 review 任务供，呼吸由生成供）`);
  await shot(p, 'ball-news-04-A5-coexist.png');
  // 等流完成并清状态（点开=已读，删任务），避免污染 A6
  await pollBall(p, (s) => s.generating === null, 20000);
  await expand();
  await p.waitForTimeout(300);
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.t.'));
    rm.push('ps.tasks');
    await chrome.storage.local.remove(rm);
  });
  await p.waitForTimeout(800); // 任务删除事件传播

  // ================= A6. running 任务（waiting-rest）、无生成、收起 → 活动态且无红点 =================
  const now6 = Date.now();
  await seedTask({ id: 'bn_a6_wait', kind: 'bili', bvid: 'BVQA000002', page: 1, attempts: 1, createdAt: now6 - 60000, updatedAt: now6 - 30000, title: 'A6等待存入任务', status: 'waiting-rest' });
  await collapse();
  const a6 = await pollBall(p, (s) => s.generating === '1' && !s.dot, 4000);
  const a6Task = (await readTasksMap(ctrl))['bn_a6_wait'];
  rec.record('A6-running-task-generating-no-dot', a6.ok && a6Task?.status === 'waiting-rest',
    `data-generating=${a6.s?.generating} dot=${a6.s?.dot} unread=${a6.s?.unread} 任务态=${a6Task?.status}（任务运行中也算活动态，不产红点）`);
  await shot(p, 'ball-news-05-A6-running.png');
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.t.'));
    rm.push('ps.tasks');
    await chrome.storage.local.remove(rm);
  });
  await p.waitForTimeout(800);

  // ================= A7. 无任何生成/任务/未读 → 球常态 =================
  const a7 = await pollBall(p, (s) => s.generating === null && !s.dot, 4000);
  rec.record('A7-plain-when-idle', a7.ok && a7.s?.collapsed,
    `collapsed=${a7.s?.collapsed} data-generating=${a7.s?.generating} dot=${a7.s?.dot} unread=${a7.s?.unread}`);
  await shot(p, 'ball-news-06-A7-plain.png');

  // ================= A8. 生成失败（mock 500）且面板收着 → 红点出现 =================
  await expand();
  await send('A8 故障提问 MRK-A8 MOCKERR');
  await p.getByTestId('stream-answer').waitFor({ timeout: 8000 });
  await collapse(); // 1.5s 后 500 到达时面板已收起
  const a8 = await pollBall(p, (s) => s.dot && s.unread === true && s.generating === null, 12000);
  const a8Err = await p.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return !!root && root.querySelectorAll('[data-testid="answer-error"]').length > 0;
  }).catch(() => false);
  rec.record('A8-error-dot-appears', a8.ok,
    `dot=${a8.s?.dot} mirror.unread=${a8.s?.unread} data-generating=${a8.s?.generating}（500 收尾于收起态→未读）展开态错误块=${a8Err}`);
  await expand(); // 清未读，收尾
  await p.waitForTimeout(300);
  await shot(p, 'ball-news-07-A8-error-dot.png');

  // ================= A9. 面板展开 + review 任务 → 更多按钮 has-pending（旧回归） =================
  const now9 = Date.now();
  await seedTask({ id: 'bn_a9_review', kind: 'bili', bvid: 'BVQA000003', page: 1, attempts: 1, createdAt: now9 - 60000, updatedAt: now9 - 30000, title: 'A9待确认任务', status: 'review', noteBody: '正文' });
  const a9Pending = await waitUntil(async () => {
    const el = p.getByTestId('btn-menu');
    return (await el.count()) === 1 && (await el.evaluate((n) => n.classList.contains('has-pending')));
  }, 5000);
  rec.record('A9-menu-has-pending-with-review', !!a9Pending,
    `展开态 btn-menu.has-pending=${!!a9Pending}（旧状态点语义不因 D6 改动回归）`);
  await shot(p, 'ball-news-08-A9-has-pending.png');
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.t.'));
    rm.push('ps.tasks');
    await chrome.storage.local.remove(rm);
  });
  await p.close();

  // ================= A10. autoExpand 开 + 镜像 unread=true + 收起 → 挂载自动展开即已读 =================
  await ctrl.evaluate(async () => {
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...s, autoExpand: true } });
  });
  const p10 = await ctx.newPage();
  await p10.addInitScript((key) => {
    if (location.pathname === '/p1.html') {
      sessionStorage.setItem(key, JSON.stringify({ v: 0, unread: true }));
    }
  }, MIRROR_KEY);
  await p10.goto(URL_P, { waitUntil: 'load' });
  await p10.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await p10.waitForTimeout(800); // 挂载读回 + clearUnread 落定
  const a10 = await ballState(p10);
  rec.record('A10-autoexpand-clears-unread', !a10.collapsed && !a10.dot && a10.unread === false,
    `挂载自动展开后 collapsed=${a10.collapsed} dot=${a10.dot} mirror.unread=${a10.unread}（挂载即展开视为已读）`);
  await shot(p10, 'ball-news-09-A10-autoexpand.png');
  await ctrl.evaluate(async (o) => {
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...s, autoExpand: o } });
  }, false);
  await p10.close();

  // ================= OBS. 生成中（面板展开、未完成）F5 → 如实报告 =================
  // 新标签默认收起（autoExpand=false 不再继承 floatingVisible），先点球展开再发起流式提问
  const po = await ctx.newPage();
  await po.bringToFront();
  await po.goto(URL_P, { waitUntil: 'load' });
  await po.waitForTimeout(600);
  if ((await po.getByTestId('ps-panel').count()) !== 1) {
    await po.getByTestId('ps-ball').waitFor({ timeout: 8000 });
    await po.getByTestId('ps-ball').click();
  }
  await po.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await po.locator('[data-testid=ps-composer]').fill('OBS 长流提问 MRK-OBS SLOW');
  await po.getByTestId('btn-send').click();
  await po.getByTestId('stream-answer').waitFor({ timeout: 8000 });
  await po.reload({ waitUntil: 'load' });
  const obsMirror = await waitUntil(async () => {
    try {
      const m = await po.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? 'null'), MIRROR_KEY);
      return m && m.v !== undefined ? m : null;
    } catch {
      return null;
    }
  }, 8000);
  await po.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await po.waitForTimeout(5000); // 等 SW 续答路径推进，观察终局一帧
  const obs = await ballState(po);
  console.log(`OBS  生成中（未收起未完成）F5 → 刷新后 collapsed=${obs.collapsed} data-generating=${obs.generating} dot=${obs.dot} mirror.unread=${obs.unread} mirror.v=${obsMirror?.v ?? obs.v}（该路径流断开由后台续答，未读不保证置位，仅如实报告）`);
  await shot(po, 'ball-news-10-OBS-f5-midstream.png');
  await po.close();

  // ---------- 收尾：恢复设置与存储（不污染后续套件） ----------
  await ctrl.evaluate(async (o) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...cur, llmBaseUrl: o.llmBaseUrl, llmApiKey: o.llmApiKey, llmModel: o.llmModel, ...(o.restPort !== undefined ? { restPort: o.restPort } : {}), autoExpand: false, sessionPerTab: true },
    });
  }, orig);
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  await ctrl.close();
} catch (e) {
  rec.record('harness-error', false, String(e?.stack ?? e).split('\n').slice(0, 3).join(' | ').slice(0, 400));
} finally {
  await ctx.close().catch(() => {});
  mock.closeAllConnections?.();
  await new Promise((r) => {
    mock.close(r);
    setTimeout(r, 2000).unref?.();
  });
}
process.exit(rec.finish() ? 0 : 1);
