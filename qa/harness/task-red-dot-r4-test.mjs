// 后台任务红点规则修正（D 规则）界面级专项套件。判定真源：src/content/task-reminder.ts +
// background refreshBadge + 面板 App.tsx（悬浮球/状态点/菜单计数/任务层未读快照）。
// 覆盖：
//   D1a 运行中不亮状态点、不显示数字
//   D1b/D2 没看过的失败亮状态点 + 计数；打开后台任务层后灭（ackDone 记已看）
//   D5  悬浮球红点：转写完成没看过 → 亮；只展开面板不灭；进后台任务后灭；进行中只呼吸
//   D6  工具栏角标三态（没看过的失败「!」> 进行中数字 > 没看过的完成「✓」）与看过即消
//       （进入后台任务 ack；已看表落盘——面板里读到卡片走同一落盘路径，实读路径由
//       task-card-read-qa-probe C1 覆盖）
//   D7  对话内直接生成笔记卡片（present_note_draft 工具回执）：不产生后台任务；球红点按
//       普通回答未读规则，读到卡片后灭
//   D8  点菜单「后台任务」（带数字项）打开任务层并滚到第一条未读（未读排所在分区最前）
//   D9  「设置」旁「↗」已删；状态点计算样式直径 7px
//   D10 aria-label 按新语义（有 N 项没看过的后台任务；无提醒时只有「更多」）
// 离线确定性：LLM 走本地 mock（普通提问即时文字回执；MRK-D7CARD 延迟 2.2s 回一次
// present_note_draft 工具调用流，带 tool 消息的后续请求回普通文字），REST 指向必无服务
// 端口（waiting-rest 稳定停留）。
// 运行：PS_DIST=<被测构建目录> PS_QA_PROFILE=<独立 profile> node qa/harness/task-red-dot-r4-test.mjs
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, clearSessionStorage, clearTaskStorage, writeTaskRecord, readTasksMap } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('task-red-dot-r4');
const ctx = await launchEdge();

// ---------- mock LLM（OpenAI 兼容 SSE）。MRK-D7CARD = 延迟 2.2s 后回一次 present_note_draft
// 工具调用流（先发带 id/name/空 arguments 的 tool_calls 增量，再发 arguments 增量，再
// finish_reason: 'tool_calls'），延迟窗口给「发出提问 → 立刻收起面板」留时间；产品带着
// tool 消息再来请求时回一段普通文字。其余提问回即时文字回执 ----------
const D7_ARGS = JSON.stringify({ title: 'D7 对话内卡片', body: 'D7 直接生成的笔记卡片正文，用于验证对话生成不产生后台任务。' });
const D7_TOOLCALL_1 = JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_d7_card', type: 'function', function: { name: 'present_note_draft', arguments: '' } }] } }] });
const D7_TOOLCALL_2 = JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: D7_ARGS } }] } }] });
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let msgs = [];
    try {
      msgs = JSON.parse(body).messages ?? [];
    } catch { /* ignore */ }
    const lastUser = String(msgs.filter((m) => m.role === 'user').pop()?.content ?? '');
    const toolFollowUp = msgs.some((m) => m.role === 'tool' || (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const finish = (reason = 'stop') => {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };
    if (toolFollowUp) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'D7 卡片已在对话中生成。' } }] })}\n\n`);
      finish();
      return;
    }
    if (lastUser.includes('MRK-D7CARD')) {
      const tid = setTimeout(() => {
        if (res.destroyed) return;
        res.write(`data: ${D7_TOOLCALL_1}\n\n`);
        res.write(`data: ${D7_TOOLCALL_2}\n\n`);
        finish('tool_calls');
      }, 2200);
      tid.unref?.();
      res.on('close', () => clearTimeout(tid));
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'D7 回执：内容已收悉。' } }] })}\n\n`);
    finish();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

const URL_P = 'http://127.0.0.1:59745/p.html';
await ctx.route(URL_P, (r) =>
  r.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><head><title>QA-R4-红点测试页</title></head><body><article><h1>QA-R4</h1><p>后台任务红点规则专项测试页正文。</p></article></body></html>',
  }),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 6000, step = 200) {
  const t0 = Date.now();
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeout) return null;
    await sleep(step);
  }
}

let ctrl;
let p; // 测试页（浮窗宿主）

// ---------- 面板内读取（Shadow DOM） ----------
const dot = () => p.evaluate(() => {
  const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
  return !!root?.querySelector('[data-testid="btn-menu"]')?.classList.contains('has-pending');
});
const aria = () => p.evaluate(() => document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="btn-menu"]')?.getAttribute('aria-label') ?? '');
const menuCount = async () => {
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  const cnt = (await p.getByTestId('ps-menu').locator('.menu-count').textContent({ timeout: 1200 }).catch(() => '')) ?? '';
  await p.getByTestId('btn-menu').click();
  await p.waitForTimeout(150);
  return cnt.trim();
};
const ballState = () => p.evaluate(() => {
  const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
  const ball = root?.querySelector('[data-testid="ps-ball"]');
  return {
    collapsed: !!ball,
    generating: ball?.getAttribute('data-generating') ?? null,
    dot: !!root?.querySelector('[data-testid="ball-dot"]'),
  };
});
const badge = () => ctrl.evaluate(() => new Promise((res) => chrome.action.getBadgeText({}, (r) => res(typeof r === 'string' ? r : r?.text ?? ''))));
const seen = () => ctrl.evaluate(async () => (await chrome.storage.local.get('ps.taskCardSeen'))['ps.taskCardSeen'] ?? {});
const clearSeenAndMarker = () => ctrl.evaluate(async () => {
  await chrome.storage.local.remove(['ps.taskCardSeen', 'ps.taskCardSeenMigrated', 'ps.taskAckAt']);
});
const removeAllTasks = () => ctrl.evaluate(async () => {
  const all = await chrome.storage.local.get(null);
  const rm = Object.keys(all).filter((k) => k.startsWith('ps.t.'));
  rm.push('ps.tasks');
  await chrome.storage.local.remove(rm);
});
const seenIds = (ids) => ctrl.evaluate(async (list) => {
  const cur = (await chrome.storage.local.get('ps.taskCardSeen'))['ps.taskCardSeen'] ?? {};
  for (const id of list) cur[id] = Date.now();
  await chrome.storage.local.set({ 'ps.taskCardSeen': cur });
}, ids);

const expand = async () => {
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(300);
};
const collapse = async () => {
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-ball').waitFor({ timeout: 5000 });
  await p.waitForTimeout(300);
};
const openTasksLayerViaMenu = async () => {
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-tasks').click();
  await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
  await p.waitForTimeout(400);
};
const closeTasksLayer = async () => {
  await p.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click();
  await p.waitForTimeout(300);
};
const seedTask = async (t) => {
  await writeTaskRecord(ctrl, t);
  await sleep(500); // storage.onChanged → 面板/角标刷新落定
};

try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---------- 归一化 ----------
  await clearSessionStorage(ctrl);
  await clearTaskStorage(ctrl);
  await clearSeenAndMarker();
  await ctrl.evaluate(async (port) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const pid = 'qa-r4-mock';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA-R4mock', provider: '自定义', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'mock-key', model: 'mock-model' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      'ps.settings': {
        ...(cur['ps.settings'] ?? {}),
        autoExpand: false,
        sessionPerTab: false,
        llmBaseUrl: `http://127.0.0.1:${port}`,
        llmApiKey: 'mock-key',
        llmModel: 'mock-model',
        restPort: 1, // 必无 REST 服务：waiting-rest 任务稳定停留
      },
      'ps.ui': { floatingVisible: false },
    });
  }, mockPort);

  p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(URL_P, { waitUntil: 'load' });
  await p.getByTestId('ps-ball').waitFor({ timeout: 8000 });
  await p.waitForTimeout(800);
  await expand(); // 挂载迁移在此完成（无任务 → 无影响）
  await collapse(); // D1a 先在收起态观察球呼吸，再展开读状态点

  // ================= D1a. 运行中：不亮状态点、不显示数字 =================
  await seedTask({ id: 'r4_run', kind: 'bili', bvid: 'BVR4RUN', page: 1, attempts: 1, createdAt: Date.now(), updatedAt: Date.now(), title: 'R4运行中', status: 'waiting-rest' });
  {
    const d = await until(async () => (await ballState()).generating === '1' && !(await ballState()).dot, 5000);
    await expand();
    const cnt = await menuCount();
    const a = await aria();
    rec.record('D1a-running-no-dot-no-count', !!d && cnt === '' && a === '更多',
      `dot=${await dot()} menuCount="${cnt}" aria="${a}" ballGenerating=${(await ballState()).collapsed ? '收起态不渲染' : '面板展开'}（运行中不算提醒：状态点不亮、菜单无数字、aria 无计数；收起态已观察呼吸）`);
    await shot(p, 'task-red-dot-01-D1a-running.png');
  }

  // ================= D1b/D2. 没看过的失败：亮 + 计数；打开后台任务层后灭 =================
  // 先移除 D1a 的运行中任务：角标不被进行中数字占用，D2 才能断言「✓/! 全消」
  await ctrl.evaluate(async () => {
    await chrome.storage.local.remove('ps.t.r4_run');
    const cur = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? [];
    await chrome.storage.local.set({ 'ps.tasks': cur.filter((i) => i !== 'r4_run') });
  });
  await sleep(600);
  await seedTask({ id: 'r4_fail', kind: 'bili', bvid: 'BVR4FAIL', page: 1, attempts: 1, createdAt: Date.now(), updatedAt: Date.now(), title: 'R4失败', status: 'failed', error: 'R4 测试失败' });
  {
    const lit = await until(async () => (await dot()) === true, 5000);
    const cnt = await menuCount();
    const a = await aria();
    rec.record('D1b-unseen-failed-lights-dot-and-count', !!lit && cnt === '1' && a === '更多，有1项没看过的后台任务',
      `dot=${await dot()} menuCount="${cnt}" aria="${a}"（没看过的失败计入；运行中已移除 → 恰为 1）`);
    await openTasksLayerViaMenu();
    const seenFail = await until(async () => !!(await seen()).r4_fail, 5000);
    await closeTasksLayer();
    const cleared = await until(async () => !(await dot()), 5000);
    const cntAfter = await menuCount();
    rec.record('D2-tasks-layer-open-marks-seen-clears', !!seenFail && !!cleared && cntAfter === '' && (await badge()) === '',
      `seen[r4_fail]=${!!(await seen()).r4_fail} dot=${await dot()} menuCount="${cntAfter}" badge="${await badge()}"（打开任务层 = 记为已看：面板点/计数/角标一并消）`);
    await shot(p, 'task-red-dot-02-D1b-D2-failed-then-clear.png');
  }

  // ================= D5. 悬浮球红点（收起态） =================
  await removeAllTasks();
  await clearSeenAndMarker();
  {
    // 转写完成没看过 → 球亮红点
    await seedTask({ id: 'r4_ready', kind: 'bili', bvid: 'BVR4RD', page: 1, attempts: 1, createdAt: Date.now(), updatedAt: Date.now(), title: 'R4完成未看', status: 'ready', noteBody: '正文' });
    await collapse();
    const dotOn = await until(async () => (await ballState()).dot === true, 5000);
    rec.record('D5a-ball-dot-for-unseen-transcription', !!dotOn,
      `collapsed=${(await ballState()).collapsed} dot=${(await ballState()).dot}（没看过的转写结果 → 球红点）`);
    await shot(p, 'task-red-dot-03-D5a-ball-dot.png');
    // 只展开面板不算看过：球消失（展开态不渲染球）但提醒仍在，收起后红点还在
    await expand();
    const menuDotStill = await dot();
    await collapse();
    const dotBack = await until(async () => (await ballState()).dot === true, 5000);
    rec.record('D5b-expand-only-does-not-clear', menuDotStill === true && !!dotBack,
      `展开态菜单点=${menuDotStill} 再收起球点=${(await ballState()).dot}（点球只展开面板不算看过）`);
    // 进后台任务 → 灭
    await expand();
    await openTasksLayerViaMenu();
    await closeTasksLayer();
    await collapse();
    const dotGone = await until(async () => (await ballState()).dot === false, 5000);
    rec.record('D5c-tasks-layer-clears-ball-dot', !!dotGone,
      `进任务层后球点=${(await ballState()).dot}（进入后台任务记已看 → 红点灭）`);
    // 进行中只呼吸不亮点（r4_run waiting-rest 稳定停留）
    await seedTask({ id: 'r4_run2', kind: 'bili', bvid: 'BVR4RUN2', page: 1, attempts: 1, createdAt: Date.now(), updatedAt: Date.now(), title: 'R4运行中2', status: 'waiting-rest' });
    const breathing = await until(async () => (await ballState()).generating === '1' && (await ballState()).dot === false, 5000);
    rec.record('D5d-running-breathes-without-dot', !!breathing,
      `data-generating=${(await ballState()).generating} dot=${(await ballState()).dot}（进行中只呼吸、不亮点）`);
    await shot(p, 'task-red-dot-04-D5-ball-states.png');
  }

  // ================= D6. 工具栏角标三态与看过即消 =================
  await removeAllTasks();
  await clearSeenAndMarker();
  {
    // 三态优先级：没看过的失败「!」> 进行中数字 > 没看过的完成「✓」
    const now6 = Date.now();
    await seedTask({ id: 'r4_b_fail', kind: 'bili', bvid: 'BV6F', page: 1, attempts: 1, createdAt: now6, updatedAt: now6, title: '角标失败', status: 'failed', error: 'x' });
    await seedTask({ id: 'r4_b_run', kind: 'bili', bvid: 'BV6R', page: 1, attempts: 1, createdAt: now6, updatedAt: now6, title: '角标运行', status: 'waiting-rest' });
    await seedTask({ id: 'r4_b_done', kind: 'bili', bvid: 'BV6D', page: 1, attempts: 1, createdAt: now6, updatedAt: now6, title: '角标完成', status: 'ready', noteBody: '正文' });
    const exclam = await until(async () => (await badge()) === '!', 5000);
    rec.record('D6a-badge-failed-highest', !!exclam, `badge="${await badge()}"（没看过的失败「!」优先级最高）`);
    await ctrl.evaluate(async () => {
      await chrome.storage.local.remove('ps.t.r4_b_fail');
      const cur = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? [];
      await chrome.storage.local.set({ 'ps.tasks': cur.filter((i) => i !== 'r4_b_fail') });
    });
    await sleep(600);
    const num = await until(async () => (await badge()) === '1', 5000);
    rec.record('D6b-badge-running-count', !!num, `badge="${await badge()}"（进行中数字优先于没看过的完成「✓」）`);
    await ctrl.evaluate(async () => {
      await chrome.storage.local.remove('ps.t.r4_b_run');
      const cur = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? [];
      await chrome.storage.local.set({ 'ps.tasks': cur.filter((i) => i !== 'r4_b_run') });
    });
    await sleep(600);
    const check6 = await until(async () => (await badge()) === '✓', 5000);
    rec.record('D6c-badge-unseen-ready-check', !!check6, `badge="${await badge()}"（只剩没看过的完成 →「✓」）`);
    // 看过即消①：进入后台任务（popup 任务台发 ackDone）
    const pop = await ctx.newPage();
    await pop.goto(`chrome-extension://${extId}/popup.html`);
    await pop.waitForTimeout(1200);
    const clearedByAck = await until(async () => (await badge()) === '', 5000);
    const seenByAck = await until(async () => !!(await seen()).r4_b_done, 5000);
    rec.record('D6d-badge-cleared-by-tasks-console-ack', !!clearedByAck && !!seenByAck,
      `badge="${await badge()}" seen[r4_b_done]=${!!(await seen()).r4_b_done}（任务台 ackDone 把 ready/failed 记为已看 →「✓」消）`);
    await pop.close();
    // 看过即消②：已看表落盘（面板里读到卡片走 markTaskCardSeen 同一条落盘路径 → storage
    // 变化 → refreshBadge；实读路径由 task-card-read-qa-probe C1 覆盖）
    await seedTask({ id: 'r4_b_done2', kind: 'bili', bvid: 'BV6D2', page: 1, attempts: 1, createdAt: Date.now(), updatedAt: Date.now(), title: '角标完成2', status: 'ready', noteBody: '正文' });
    const check2 = await until(async () => (await badge()) === '✓', 5000);
    await seenIds(['r4_b_done2']);
    const clearedByRead = await until(async () => (await badge()) === '', 5000);
    rec.record('D6e-badge-cleared-by-seen-write', !!check2 && !!clearedByRead,
      `badge ✓→""=${clearedByRead}（已看表落盘 → 角标「✓」看过即消；与面板读到卡片同一落盘键）`);
    await shot(p, 'task-red-dot-05-D6-badge.png');
  }

  // ================= D7. 对话直接生成的笔记卡片：不进后台任务；球红点按普通回答规则 =================
  await removeAllTasks();
  await clearSeenAndMarker();
  {
    await expand();
    await p.getByTestId('ps-composer').fill('D7 直接生成卡片 MRK-D7CARD');
    await p.getByTestId('btn-send').click();
    // mock 延迟 2.2s 才开始回：先收起面板，回答收尾于收起态 = 未读回答（普通回答规则），球亮红点
    await collapse();
    const ballDot = await until(async () => {
      const s = await ballState();
      return s.dot === true && s.generating === null;
    }, 20000);
    const taskMap = await readTasksMap(ctrl);
    // 展开读到笔记卡片（present_note_draft 直出，钉底可见）→ 未读清除；后台任务层空态
    await expand();
    const cardCount = await p.getByTestId('note-card').count();
    await openTasksLayerViaMenu();
    const emptyState = (await p.getByTestId('tasks-empty').count()) === 1;
    await closeTasksLayer();
    // 读到卡片后再收起 → 球红点灭
    await collapse();
    const dotGone = await until(async () => (await ballState()).dot === false, 6000);
    rec.record('D7-chat-card-no-task-and-normal-ball-rule',
      Object.keys(taskMap).length === 0 && !!ballDot && cardCount >= 1 && emptyState && !!dotGone,
      `tasks=${Object.keys(taskMap).length} 笔记卡片=${cardCount} 收起态收尾球红点=${ballDot ? '亮' : '灭'} → 展开读到卡片再收起后=${dotGone ? '灭' : '亮'} 任务层空态=${emptyState}（对话内直出卡片不产生后台任务；球红点按普通回答未读规则，读到即灭）`);
    await shot(p, 'task-red-dot-06-D7-chat-card.png');
  }

  // ================= D8. 点菜单「后台任务」打开层并滚到第一条未读 =================
  await removeAllTasks();
  await clearSeenAndMarker();
  {
    if ((await p.getByTestId('ps-panel').count()) === 0) await expand(); // 上一组收了面板
    const now8 = Date.now();
    // 多条运行中把「最近完成」分区顶出视野；未读的完成任务（updatedAt 最旧）应排到分区最前
    // 并滚入视野；已看的新完成任务（updatedAt 最新）自然排序应在其后，用作置顶对照
    for (let i = 0; i < 6; i++) {
      await seedTask({ id: `r4_hold_${i}`, kind: 'bili', bvid: `BV8${i}`, page: 1, attempts: 1, createdAt: now8 + i, updatedAt: now8 + i, title: `R4驻留${i}`, status: 'waiting-rest' });
    }
    await seedTask({ id: 'r4_seen_new', kind: 'bili', bvid: 'BV8NEW', page: 1, attempts: 1, createdAt: now8, updatedAt: now8, title: 'R4已看最新', status: 'ready', noteBody: '正文' });
    await seenIds(['r4_seen_new']);
    await sleep(400);
    await seedTask({ id: 'r4_unread_old', kind: 'bili', bvid: 'BV8OLD', page: 1, attempts: 1, createdAt: now8 - 60000, updatedAt: now8 - 60000, title: 'R4未读最旧', status: 'ready', noteBody: '正文' });
    const cnt8 = await menuCount();
    await p.getByTestId('btn-menu').click();
    await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
    await p.getByTestId('btn-tasks').click();
    await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
    // 未读置顶（所在分区最前，先于已看的新完成）+ data-unread 标记 + 层滚到第一条未读
    let markOk8 = false; let firstOk8 = false; let scrolledOk8 = false;
    for (let i = 0; i < 12 && !(markOk8 && firstOk8 && scrolledOk8); i++) {
      await p.waitForTimeout(250);
      markOk8 = (await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="r4_unread_old"][data-unread="1"]').count()) === 1;
      const geo = await p.evaluate(() => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const content = root?.querySelector('[data-testid="ps-tasks-layer"] .layer-content');
        const card = root?.querySelector('[data-testid="ps-tasks-layer"] [data-task-id="r4_unread_old"]');
        if (!content || !card) return null;
        const cr = card.getBoundingClientRect();
        const tr = content.getBoundingClientRect();
        const ids = [...content.querySelectorAll('[data-testid="task-card"]')].map((e) => e.dataset.taskId);
        return { inView: cr.top >= tr.top - 2 && cr.bottom <= tr.bottom + 2, scrollTop: content.scrollTop, ids };
      });
      if (!geo) continue;
      // 分区内置顶：未读旧任务排在已看新任务之前（自然 updatedAt 排序应相反）
      firstOk8 = geo.ids.indexOf('r4_unread_old') > -1
        && geo.ids.indexOf('r4_unread_old') < geo.ids.indexOf('r4_seen_new');
      scrolledOk8 = geo.inView || geo.scrollTop > 0;
    }
    rec.record('D8-menu-entry-scrolls-to-first-unread',
      cnt8 === '1' && markOk8 && firstOk8 && scrolledOk8,
      `menuCount=${cnt8} 未读标记=${markOk8} 分区置顶（未读旧>已看新）=${firstOk8} 可见/已滚动=${scrolledOk8}（点菜单「后台任务」打开层并定位第一条未读；未读排分区最前）`);
    await shot(p, 'task-red-dot-07-D8-scroll-unread.png');
    // 关层后标记消失（快照关层即清）
    await closeTasksLayer();
    await openTasksLayerViaMenu();
    await sleep(400);
    const markGone = (await p.locator('[data-testid="ps-tasks-layer"] [data-unread="1"]').count()) === 0;
    rec.record('D8b-unread-mark-cleared-on-reopen', markGone,
      `重开层后带标记卡片数=${await p.locator('[data-testid="ps-tasks-layer"] [data-unread="1"]').count()}（标记只保留到这次关闭该层）`);
    await closeTasksLayer();
    // D8c：30 条上限不截掉未看项——35 条更新的已完成（已看）+ 1 条更旧的未看，未看卡必须仍在层里带标记
    await removeAllTasks();
    await clearSeenAndMarker();
    const now8c = Date.now();
    for (let i = 0; i < 35; i++) {
      await seedTask({ id: `r4_cap_${i}`, kind: 'bili', bvid: `BVC${i}`, page: 1, attempts: 1, createdAt: now8c + i, updatedAt: now8c + i, title: `R4上限已看${i}`, status: 'ready', noteBody: '正文' });
    }
    await seenIds(Array.from({ length: 35 }, (_, i) => `r4_cap_${i}`));
    await sleep(500);
    await seedTask({ id: 'r4_cap_unread', kind: 'bili', bvid: 'BVCOLD', page: 1, attempts: 1, createdAt: now8c - 90000, updatedAt: now8c - 90000, title: 'R4上限未看最旧', status: 'ready', noteBody: '正文' });
    await sleep(600);
    await openTasksLayerViaMenu();
    const capUnreadCard = (await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="r4_cap_unread"][data-unread="1"]').count()) === 1;
    const capFirst = await p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const ids = [...(root?.querySelectorAll('[data-testid="ps-tasks-layer"] [data-testid="task-card"]') ?? [])].map((e) => e.dataset.taskId);
      return ids[0];
    });
    const capTotal = await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"]').count();
    rec.record('D8c-unread-survives-30-cap',
      capUnreadCard && capTotal === 30 && capFirst === 'r4_cap_unread',
      `未看最旧卡带标记=${capUnreadCard} 且层内第一张=${capFirst} 总数=${capTotal}（30 条名额先保未看项：已看新完成截到 29 条，未看不被截掉）`);
    await shot(p, 'task-red-dot-07b-D8c-cap.png');
    await closeTasksLayer();
  }

  // ================= D9/D10. 设置旁箭头已删；状态点 7px；aria 新语义 =================
  await removeAllTasks();
  await clearSeenAndMarker();
  {
    // 无提醒：aria 只有「更多」；有提醒：精确文案 + 状态点直径 7px
    const a0 = await aria();
    const cnt0 = await menuCount();
    // 设置项文本需开菜单读（菜单项只在 menuOpen 时渲染）
    await p.getByTestId('btn-menu').click();
    await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
    const settingsText = await p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const btn = root?.querySelector('[data-testid="btn-settings"]');
      return btn ? (btn.textContent ?? '').trim() : null;
    });
    await p.getByTestId('btn-menu').click();
    await p.waitForTimeout(200);
    await seedTask({ id: 'r4_dot7', kind: 'bili', bvid: 'BV9', page: 1, attempts: 1, createdAt: Date.now(), updatedAt: Date.now(), title: 'R4状态点尺寸', status: 'failed', error: 'x' });
    const lit9 = await until(async () => (await dot()) === true, 5000);
    const a1 = await aria();
    const size = await p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const el = root?.querySelector('[data-testid="btn-menu"]');
      if (!el) return null;
      const cs = getComputedStyle(el, '::after');
      return { w: cs.width, h: cs.height, radius: cs.borderRadius };
    });
    rec.record('D9-settings-arrow-removed-and-dot-7px',
      settingsText === '设置' && !!lit9 && size?.w === '7px' && size?.h === '7px',
      `设置项文本="${settingsText}" 状态点=${JSON.stringify(size)}（D9：「↗」删除；直径 5px→7px）`);
    rec.record('D10-aria-labels-new-semantics',
      cnt0 === '' && a0 === '更多' && a1 === '更多，有1项没看过的后台任务',
      `无提醒 aria="${a0}" count="${cnt0}" → 有提醒 aria="${a1}"（D10：文案按「没看过」新语义，不留过时说法）`);
    await shot(p, 'task-red-dot-08-D9-D10.png');
  }

  // ---------- 收尾 ----------
  await removeAllTasks();
  await clearSeenAndMarker();
  await clearSessionStorage(ctrl);
  await ctrl.evaluate(async (o) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...cur, llmBaseUrl: o.llmBaseUrl, llmApiKey: o.llmApiKey, llmModel: o.llmModel, restPort: o.restPort, autoExpand: false, sessionPerTab: true },
    });
  }, { llmBaseUrl: '', llmApiKey: '', llmModel: '', restPort: 27123 });
  await ctrl.close();
} catch (e) {
  rec.record('harness-error', false, String(e?.stack ?? e).split('\n').slice(0, 4).join(' | ').slice(0, 500));
} finally {
  await ctx.close().catch(() => {});
  mock.closeAllConnections?.();
  await new Promise((r) => { mock.close(r); setTimeout(r, 1500).unref?.(); });
}
process.exit(rec.finish() ? 0 : 1);
