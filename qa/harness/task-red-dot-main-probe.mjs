// 主控独立探针（红点规则修正轮，2026-12-10；入库的 QA 资产，与开发方套件 task-red-dot-r4-test.mjs 互为独立实现，
// 不改产品代码）。自己造数据、自己读状态，按用户确认的规则逐条核对：提醒项与清除入口、升级迁移（含重载
// 扩展时后台自动迁移）、悬浮球红点、工具栏角标、重试、任务层未读标记与排序、跨标签页、对话生成卡片、
// 真实后台流程（失败与成功两条路径）。
// 运行：PS_DIST=<被测构建目录> PS_QA_PROFILE=<独立 profile> node qa/harness/task-red-dot-main-probe.mjs
//（可用 PS_PROBE_ONLY=P1,P16 只跑指定用例；失败时截图写 qa/shots/r4-red-dot-probe-fail-*.png）
import path from 'node:path';
import {
  launchEdge, getExtId, openExtPage, writeSessionRecord, writeTaskRecord,
  clearSessionStorage, clearTaskStorage, seedLlmProfile,
} from './lib.mjs';

const OUT = path.join(import.meta.dirname, '..', 'shots');
const BUILD = path.basename(path.resolve(process.env.PS_DIST ?? 'dist'));
const RUNNING = ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'];
const results = [];
// PS_PROBE_ONLY=P1,P16 可只跑指定用例（调试用）；不设则全跑
const ONLY = (process.env.PS_PROBE_ONLY ?? '').split(',').filter(Boolean);
const want = (k) => ONLY.length === 0 || ONLY.includes(k);
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};
const info = (id, detail) => console.log(`INFO  ${id}  -- ${detail}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 5000, step = 200) {
  const t0 = Date.now();
  let v = await fn();
  while (!v && Date.now() - t0 < timeout) { await sleep(step); v = await fn(); }
  return v;
}

const PORT_A = 59731;
const URL_A = `http://127.0.0.1:${PORT_A}/a.html`;
const html = '<!doctype html><html><head><title>QA-红点探针</title></head><body><article><h1>红点探针页</h1><p>正文。</p></article></body></html>';
const ctx = await launchEdge();
await ctx.route(URL_A, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));

let ctrl;
const tabs = [];
let clock = Date.now() - 3600e3;
const ts = () => (clock += 1000);
const FILLER = '这是用来把对话撑长的填充段落。'.repeat(16);
const fillerPairs = (n, start) => Array.from({ length: n }, (_, i) => [
  { role: 'user', content: `填充提问${start + i}：${FILLER}`, ts: ts() },
  { role: 'assistant', content: `填充回答${start + i}\n\n${FILLER}`, ts: ts(), mid: `m_f${start + i}` },
]).flat();
const cardMsg = (taskId, title) => ({
  role: 'assistant', content: '', ts: ts(), mid: `m_${taskId}`,
  note: { title: title ?? `卡片-${taskId}`, body: '转写完成的笔记卡片正文。'.repeat(10), taskId, status: 'draft', tags: [] },
});
const taskBase = (id, title) => ({ id, kind: 'bili', bvid: `BVQA${id}`, page: 1, title: title ?? `任务-${id}`, attempts: 1, createdAt: ts(), updatedAt: Date.now() });
const seedTask = (t) => writeTaskRecord(ctrl, { ...taskBase(t.id, t.title), ...t });
async function seedSession(id, messages) {
  await writeSessionRecord(ctrl, { id, title: `会话-${id}`, createdAt: ts(), updatedAt: ts(), messages });
  await ctrl.evaluate(async (sid) => chrome.storage.local.set({ 'ps.activeSessionId': sid }), id);
}

// ---------- 读状态 ----------
const hasDot = (p) => p.getByTestId('btn-menu').evaluate((el) => el.classList.contains('has-pending')).catch(() => false);
async function menuState(p) {
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  const count = ((await p.getByTestId('ps-menu').locator('.menu-count').textContent({ timeout: 800 }).catch(() => '')) ?? '').trim();
  const settings = ((await p.getByTestId('btn-settings').textContent({ timeout: 800 }).catch(() => '')) ?? '').trim();
  const dotSize = await p.getByTestId('btn-menu').evaluate((el) => { const s = getComputedStyle(el, '::after'); return { w: s.width, h: s.height, content: s.content }; });
  await p.getByTestId('btn-menu').click();
  await p.waitForTimeout(250);
  return { count, settings, dotSize };
}
const menuAria = async (p) => (await p.getByTestId('btn-menu').getAttribute('aria-label')) ?? '';
const badge = () => ctrl.evaluate(() => new Promise((res) => chrome.action.getBadgeText({}, (r) => res(typeof r === 'string' ? r : r?.text ?? ''))));
const seenMap = () => ctrl.evaluate(async () => (await chrome.storage.local.get('ps.taskCardSeen'))['ps.taskCardSeen'] ?? null);
const taskStatus = (id) => ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.t.' + id))['ps.t.' + id]?.status ?? null, id);
const ackAt = () => ctrl.evaluate(async () => (await chrome.storage.local.get('ps.taskAckAt'))['ps.taskAckAt'] ?? null);
const ballDot = (p) => p.getByTestId('ball-dot').count();
const ballActive = (p) => p.getByTestId('ps-ball').evaluate((el) => el.classList.contains('is-generating')).catch(() => null);

// ---------- 面板操作 ----------
async function setAutoExpand(v) {
  await ctrl.evaluate(async (v) => {
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...s, autoExpand: v } });
  }, v);
}
async function openTab(mode = 'expanded') {
  await setAutoExpand(mode === 'expanded');
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(URL_A, { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  if (mode === 'expanded') await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  else await p.getByTestId('ps-ball').waitFor({ timeout: 8000 });
  await p.waitForTimeout(900);
  tabs.push(p);
  return p;
}
async function collapse(p) { await p.getByTestId('btn-collapse').click(); await p.getByTestId('ps-ball').waitFor({ timeout: 4000 }); await p.waitForTimeout(600); }
async function expand(p) { await p.getByTestId('ps-ball').click(); await p.getByTestId('ps-panel').waitFor({ timeout: 5000 }); await p.waitForTimeout(800); }
async function openTasks(p) {
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-tasks').click();
  await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
  await p.waitForTimeout(900);
}
async function closeTasks(p) {
  await p.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click();
  await p.waitForTimeout(800);
}
/** 任务层里的分区标题与卡片（按显示顺序）：data-status、所在分区、是否带「未读」标记 */
const layerOrder = (p) => p.locator('[data-testid="ps-tasks-layer"] .layer-content').evaluate((root) => {
  const hasLabel = (card) => Array.from(card.querySelectorAll('*')).some((x) =>
    Array.from(x.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim() === '未读');
  const out = [];
  let sec = '';
  for (const el of root.children) {
    if (el.tagName === 'H3') { sec = el.textContent.trim(); continue; }
    if (el.getAttribute('data-testid') === 'task-card') out.push({ id: el.getAttribute('data-task-id'), status: el.getAttribute('data-status'), sec, unread: hasLabel(el) });
  }
  return out;
});
const bySec = (order, name) => order.filter((x) => x.sec === name).map((x) => `${x.id}${x.unread ? '[未读]' : ''}`).join(',');
/** 第一条带「未读」标记的卡片是否落在任务层可见范围内 */
const firstUnreadInView = (p) => p.locator('[data-testid="ps-tasks-layer"]').evaluate((layer) => {
  const box = layer.querySelector('.layer-content')?.getBoundingClientRect();
  const card = Array.from(layer.querySelectorAll('[data-testid="task-card"]')).find((c) => /未读/.test(c.textContent ?? ''));
  if (!card || !box) return null;
  const r = card.getBoundingClientRect();
  return { top: Math.round(r.top - box.top), bottom: Math.round(box.bottom - r.bottom), boxH: Math.round(box.height), id: card.getAttribute('data-task-id') };
});
const cardTop = (p, id) => p.locator(`[data-testid="note-card"][data-note-task-id="${id}"]`).evaluate((el) => {
  const root = el.closest('[data-testid="ps-messages"]');
  const r = el.getBoundingClientRect(); const rr = root.getBoundingClientRect();
  return { top: r.top - rr.top + root.scrollTop, height: r.height, rootH: root.clientHeight, scrollH: root.scrollHeight };
});
const scrollTo = (p, y) => p.getByTestId('ps-messages').evaluate((el, y) => { el.style.scrollBehavior = 'auto'; el.scrollTop = y; }, Math.max(0, Math.round(y)));
/** 逐 250ms 记录（任务状态, 状态点）的变化序列，直到 done() 为真或超时 */
async function track(p, id, ms, done) {
  const seq = [];
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    // 状态点与任务状态分两次读，中间可能恰逢状态翻转：前后各读一次状态，两次一致才算定态样本
    const stA = await taskStatus(id);
    const d = await hasDot(p);
    const stB = await taskStatus(id);
    const st = stA === stB ? stA : `${stA}>${stB}`;
    if (!seq.length || seq[seq.length - 1].st !== st || seq[seq.length - 1].d !== d) seq.push({ st, d });
    if (done(seq, st, d)) break;
    await sleep(250);
  }
  return seq.map((x) => `${x.st}:${x.d ? '亮' : '灭'}`).join('→');
}

// ---------- 用例隔离 ----------
async function wipe() {
  for (const p of tabs.splice(0)) await p.close().catch(() => {});
  await sleep(400);
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  // 已看表、迁移标记、旧的时间界一并清掉（标记键名由开发自定，这里按键名前缀兜底）
  // 已看表、旧的时间界清掉；升级标记置为「已完成」，避免面板挂载时的升级迁移把本用例种下的任务记成已看
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => /^ps.task/i.test(k) && k !== 'ps.taskCardSeenMigrated');
    if (keys.length) await chrome.storage.local.remove(keys);
    await chrome.storage.local.set({ 'ps.taskCardSeenMigrated': true });
  });
  await sleep(400);
}
const snap = (p, name) => p.screenshot({ path: path.join(OUT, `r4-red-dot-probe-fail-${name}.png`), fullPage: true }).catch(() => {});
async function check(id, pass, p, detail = '') {
  rec(id, !!pass, detail);
  if (!pass && p) await snap(p, id);
  return !!pass;
}
const storageKeys = () => ctrl.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('ps.') && !k.startsWith('ps.s.') && !k.startsWith('ps.t.')).sort().join(' | '));

try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const s = { ...(cur['ps.settings'] ?? {}) };
    const pid = 'qa-probe-mock';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA探针mock', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9', apiKey: 'mock-key', model: 'mock-model' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      'ps.settings': { ...s, autoExpand: true, sessionPerTab: false, llmBaseUrl: 'http://127.0.0.1:9', llmApiKey: 'mock-key', llmModel: 'mock-model' },
      'ps.ui': { floatingVisible: false },
      'ps.wizardDone': true,
    });
    await chrome.storage.local.remove(['ps.wizardDraft']);
  });
  await ctrl.reload({ waitUntil: 'domcontentloaded' });
  await ctrl.waitForTimeout(800);

  // ===== P1 升级兼容：旧任务在、已看表是空表、没有新标记 → 已有结果一律算看过 =====
  if (want('P1')) {
  await wipe();
  await seedSession('s_old', [{ role: 'user', content: '旧会话提问', ts: ts() }, cardMsg('t_legacy', '十二月一日旧卡片')]);
  await seedTask({ id: 't_legacy', status: 'ready', noteBody: '正文', sessionId: 's_old', mid: 'm_t_legacy', title: '十二月一日的旧转写' });
  await seedTask({ id: 't_fail_old', status: 'failed', error: '旧失败', title: '旧的失败任务' });
  await seedTask({ id: 't_done_old', status: 'done', notePath: 'a.md', title: '旧的已存任务' });
  // 用户机器上真实存在的遗留形态：存储里是旧版的 review 状态（读取时归一为 ready）
  await seedTask({ id: 't_review_legacy', status: 'review', noteBody: '正文', title: '遗留 review 状态的旧任务' });
  // 已看表里已有一条别的旧记录（升级不能把它冲掉）；旧的时间界也在
  await ctrl.evaluate(async () => chrome.storage.local.set({ 'ps.taskCardSeen': { t_other: 123 }, 'ps.taskAckAt': Date.now() - 86400e3 }));
  // 抹掉升级标记，模拟「首次以新版运行」
  await ctrl.evaluate(async () => chrome.storage.local.remove('ps.taskCardSeenMigrated'));
  {
    const a = await openTab('expanded');
    const b = await openTab('expanded');
    await a.waitForTimeout(1500);
    const d = await hasDot(a);
    const m = await menuState(a);
    const s = await seenMap();
    const ack = await ackAt();
    const bd = await badge();
    await check('P1a-upgrade-existing-results-not-reminded', !d && m.count === '' && bd === '' && !(await hasDot(b)), b, `A状态点=${d} B状态点=${await hasDot(b)} 菜单数字="${m.count}" 角标="${bd}"`);
    await check('P1b-upgrade-marks-existing-ready-failed-seen', !!s && s.t_legacy !== undefined && s.t_fail_old !== undefined && s.t_done_old === undefined && s.t_review_legacy !== undefined && s.t_other === 123, a, `已看表=${JSON.stringify(s)}`);
    await check('P1c-upgrade-removes-old-time-boundary', ack === null, a, `ps.taskAckAt=${ack}`);
    info('P1-storage-keys', await storageKeys());
    await seedTask({ id: 'f_after_upgrade', status: 'failed', error: '升级后才失败' });
    const lit = await until(async () => (await hasDot(a)) && (await hasDot(b)), 5000);
    const m2 = await menuState(a);
    await check('P1e-results-after-upgrade-still-remind', !!lit && m2.count === '1', a, `两个标签页都亮=${!!lit} 菜单数字="${m2.count}"`);
  }

  }
  // ===== P2 进行中：不亮点、无数字；角标照常显示数字；球只呼吸不点红点 =====
  if (want('P1bg')) {
    await wipe();
    {
      // 真实升级路径：浏览器重载扩展（后台启动引导）时就完成迁移，全程不开任何带面板的页面
      await seedTask({ id: 'bg_ready', status: 'ready', noteBody: '正文', title: '升级前的旧完成' });
      await seedTask({ id: 'bg_fail', status: 'failed', error: '升级前的旧失败', title: '升级前的旧失败' });
      await ctrl.evaluate(async () => {
        await chrome.storage.local.set({ 'ps.taskCardSeen': {}, 'ps.taskAckAt': Date.now() - 86400e3 });
        await chrome.storage.local.remove('ps.taskCardSeenMigrated');
      });
      const page = await ctx.newPage();
      try {
        await page.goto(`edge://extensions/?id=${extId}`);
        await page.waitForTimeout(800);
        await page.evaluate(
          (id) => new Promise((resolve) => {
            try {
              chrome.developerPrivate.reload(id, { failQuietly: false }, () => resolve('reloaded'));
            } catch (e) {
              resolve('reload-err: ' + String(e));
            }
          }),
          extId,
        );
        await page.waitForTimeout(1800);
      } finally {
        await page.close().catch(() => {});
      }
      ctrl = await openExtPage(ctx, extId, 'options.html');
      const t0 = Date.now();
      let ok = false;
      while (Date.now() - t0 < 8000 && !ok) {
        const s = await seenMap();
        const flag = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.taskCardSeenMigrated'))['ps.taskCardSeenMigrated'] ?? null);
        ok = !!s && s.bg_ready !== undefined && s.bg_fail !== undefined && flag === true && (await badge()) === '';
        if (!ok) await sleep(300);
      }
      const ack = await ackAt();
      await check('P1f-upgrade-migration-runs-in-background-without-panel', ok && ack === null, null, `已看表=${JSON.stringify(await seenMap())} 角标="${await badge()}" ps.taskAckAt=${ack}`);
    }
  }

  if (want('P2')) {
  await wipe();
  {
    const p = await openTab('collapsed');
    await seedTask({ id: 't_run', status: 'transcribing', title: '进行中的转写' });
    await p.waitForTimeout(1500);
    const st = await taskStatus('t_run');
    const bDot = await ballDot(p);
    const bAct = await ballActive(p);
    await expand(p);
    const d = await hasDot(p);
    const m = await menuState(p);
    const aria = await menuAria(p);
    await check('P2a-running-no-dot-no-count', st === 'transcribing' && !d && m.count === '', p, `任务状态=${st} 状态点=${d} 菜单数字="${m.count}" aria="${aria}"`);
    await check('P2b-running-badge-keeps-count', (await badge()) === '1', p, `角标="${await badge()}"`);
    await check('P2c-running-ball-breathes-no-dot', bDot === 0 && bAct === true, p, `球红点=${bDot} 呼吸=${bAct}`);
  }

  }
  // ===== P3 失败：亮 → 点球展开不灭 → 进后台任务看到 → 灭 =====
  if (want('P3')) {
  await wipe();
  {
    const p = await openTab('collapsed');
    const base = await ballDot(p);
    await seedTask({ id: 't_fail', status: 'failed', error: '演示失败', title: '失败的转写' });
    const lit = await until(async () => (await ballDot(p)) === 1);
    await check('P3e-ball-dot-for-unseen-failure', base === 0 && !!lit && (await ballActive(p)) === false, p, `事前球红点=${base} 事后=${await ballDot(p)} 呼吸=${await ballActive(p)}`);
    await expand(p);
    const d1 = await hasDot(p);
    const bd1 = await badge();
    const m = await menuState(p);
    const aria = await menuAria(p);
    await check('P3a-failed-lights-dot-count-badge', d1 && m.count === '1' && bd1 === '!', p, `状态点=${d1} 菜单数字="${m.count}" 角标="${bd1}"`);
    await check('P3f-clicking-ball-to-expand-does-not-clear', d1 === true, p, `点球展开后状态点=${d1}`);
    await check('P3b-aria-label-new-semantics', /1/.test(aria) && !/进行中/.test(aria), p, `aria-label="${aria}"`);
    await check('P3c-dot-diameter-7px', m.dotSize.w === '7px' && m.dotSize.h === '7px' && m.dotSize.content !== 'none', p, `伪元素宽高=${m.dotSize.w}×${m.dotSize.h} content=${m.dotSize.content}`);
    await check('P3d-settings-arrow-removed', !m.settings.includes('↗'), p, `「设置」项文字="${m.settings}"`);
    await openTasks(p);
    const order = await layerOrder(p);
    await check('P3g-task-layer-shows-unread-label', order.some((x) => x.id === 't_fail' && x.status === 'failed' && x.unread), p, `列表=${JSON.stringify(order)}`);
    await closeTasks(p);
    const cleared = await until(async () => !(await hasDot(p)), 4000);
    const m2 = await menuState(p);
    const bd2 = await badge();
    await check('P3h-entering-tasks-clears-dot-count-badge', !!cleared && m2.count === '' && bd2 === '', p, `清除了=${!!cleared} 菜单数字="${m2.count}" 角标="${bd2}" 已看表=${JSON.stringify(await seenMap())}`);
    await collapse(p);
    await check('P3i-ball-dot-cleared', (await ballDot(p)) === 0, p, `球红点=${await ballDot(p)}`);
  }

  }
  // ===== P3j 工具栏任务窗口（弹窗页）打开也算看过 =====
  if (want('P3j')) {
  await wipe();
  {
    const p = await openTab('expanded');
    await seedTask({ id: 't_fail2', status: 'failed', error: '演示失败二' });
    await until(async () => (await hasDot(p)));
    const popup = await openExtPage(ctx, extId, 'popup.html');
    const cleared = await until(async () => !(await hasDot(p)) && (await badge()) === '', 6000);
    await check('P3j-popup-console-open-clears', !!cleared, p, `清除了=${!!cleared} 角标="${await badge()}"`);
    await popup.close().catch(() => {});
  }

  }
  // ===== P3k 后台任务层开着时才失败，也算看过 =====
  if (want('P3k')) {
  await wipe();
  {
    const p = await openTab('expanded');
    await openTasks(p);
    await seedTask({ id: 't_late', status: 'failed', error: '开层后才失败', title: '开着层时失败' });
    await p.waitForTimeout(1500);
    await closeTasks(p);
    await p.waitForTimeout(600);
    await check('P3k-failed-while-layer-open-counts-as-seen', !(await hasDot(p)) && (await badge()) === '', p, `状态点=${await hasDot(p)} 角标="${await badge()}"`);
  }

  }
  // ===== P3l 面板「全屏打开」仍能弹出任务窗口；关层后已清 =====
  if (want('P3l')) {
  await wipe();
  {
    const p = await openTab('expanded');
    await seedTask({ id: 't_full', status: 'failed', error: '全屏入口' });
    await until(async () => (await hasDot(p)));
    await openTasks(p);
    const before = ctx.pages().length;
    await p.getByTestId('btn-tasks-fullscreen').click();
    let popup = null;
    for (let i = 0; i < 40 && !popup; i++) {
      await sleep(250);
      popup = ctx.pages().find((x) => x !== ctrl && !x.isClosed() && x !== p && x.url().includes('popup.html')) ?? null;
    }
    await check('P3l-fullscreen-button-opens-task-window', !!popup, p, `弹出窗口=${!!popup} 页数 ${before}→${ctx.pages().length}`);
    await closeTasks(p);
    await check('P3m-after-fullscreen-and-close-layer-cleared', !(await hasDot(p)) && (await badge()) === '', p, `状态点=${await hasDot(p)} 角标="${await badge()}"`);
    if (popup) await popup.close().catch(() => {});
  }

  }
  // ===== P4 点「重新转写」：进行中不亮，再失败重新亮 =====
  if (want('P4')) {
    await wipe();
    // 用格式合法但不存在的视频号：后台会真的去取一次（约一两秒后才失败），留出「点重试后关层」的时间
    const BV = 'BV1QAR4Probe0';
    {
      const p = await openTab('expanded');
      await seedTask({ id: 't_retry', status: 'failed', error: '第一次失败', title: '要重试的任务', bvid: BV });
      await until(async () => (await hasDot(p)));
      // P4a：在后台任务层点「重新转写」后马上关层，任务在层关着时再次失败 → 重新亮
      await openTasks(p);
      const seenBefore = await seenMap();
      await p.locator('[data-testid="task-card"][data-task-id="t_retry"] [data-testid="btn-card-retry"]').click();
      await p.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click();
      await p.waitForTimeout(400);
      const seq = [];
      const t0 = Date.now();
      let entryGone = false;
      while (Date.now() - t0 < 40000) {
        const stA = await taskStatus('t_retry');
        const d = await hasDot(p);
        const stB = await taskStatus('t_retry');
        const st = stA === stB ? stA : `${stA}>${stB}`;
        if (!seq.length || seq[seq.length - 1].st !== st || seq[seq.length - 1].d !== d) seq.push({ st, d });
        entryGone = (await seenMap())?.t_retry === undefined;
        if (entryGone && stA === 'failed' && stB === 'failed' && d === true) break;
        await sleep(200);
      }
      const trace = seq.map((x) => `${x.st}:${x.d ? '亮' : '灭'}`).join('→');
      const last = seq[seq.length - 1] ?? { st: null, d: false };
      const m = await menuState(p);
      const bd = await badge();
      await check('P4a-retry-then-fail-lights-again', seenBefore?.t_retry !== undefined && entryGone && last.st === 'failed' && last.d === true && m.count === '1' && bd === '!', p, `开层时已看表有记录=${seenBefore?.t_retry !== undefined} 重试后记录已清=${entryGone} 序列=${trace} 数字="${m.count}" 角标="${bd}"`);
      const runningSamples = seq.filter((x) => RUNNING.includes(x.st));
      if (runningSamples.length) await check('P4c-retry-running-not-lit', runningSamples.every((x) => !x.d), p, `进行中样本=${runningSamples.map((x) => x.st + ':' + (x.d ? '亮' : '灭')).join(',')}`);
      else info('P4c', '没采到进行中样本（进行中不亮由 P2/P13 覆盖）');
      // P4b：点「重新转写」后层一直开着，任务在层开着时再次失败 → 算看过，关层后不亮
      await openTasks(p);
      await p.locator('[data-testid="task-card"][data-task-id="t_retry"] [data-testid="btn-card-retry"]').click();
      const ended = await until(async () => {
        const s = await taskStatus('t_retry');
        return RUNNING.includes(s) ? false : s === 'failed' ? true : `other:${s}`;
      }, 40000, 300);
      await p.waitForTimeout(900);
      await closeTasks(p);
      const bd2 = await badge();
      await check('P4b-failed-while-layer-open-after-retry-counts-as-seen', ended === true && !(await hasDot(p)) && bd2 === '', p, `层开着时结束=${ended} 状态点=${await hasDot(p)} 角标="${bd2}"`);
    }
  }

  if (want('P5')) {
  await wipe();
  {
    const p = await openTab('collapsed');
    const base = await ballDot(p);
    await seedTask({ id: 't_ready1', status: 'ready', noteBody: '正文', title: '没看过的转写卡片' });
    const lit = await until(async () => (await ballDot(p)) === 1);
    await check('P5a-unseen-card-ball-dot', base === 0 && !!lit, p, `事前球红点=${base} 事后=${await ballDot(p)} 呼吸=${await ballActive(p)}`);
    await expand(p);
    const d1 = await hasDot(p);
    const bd1 = await badge();
    await check('P5b-expand-only-does-not-clear', d1 === true && bd1 === '✓', p, `状态点=${d1} 角标="${bd1}"`);
    await collapse(p);
    await check('P5b2-collapse-again-dot-still-there', (await ballDot(p)) === 1, p, `球红点=${await ballDot(p)}`);
    await expand(p);
    await openTasks(p);
    const order = await layerOrder(p);
    const done = order.filter((x) => x.sec === '最近完成');
    await check('P5c-unread-card-first-in-completed-with-label', done[0]?.id === 't_ready1' && done[0]?.unread === true, p, `完成区=${bySec(order, '最近完成')}`);
    await closeTasks(p);
    const cleared = await until(async () => !(await hasDot(p)), 4000);
    const bd2 = await badge();
    await check('P5d-task-layer-clears-card-reminder', !!cleared && bd2 === '', p, `清除了=${!!cleared} 角标="${bd2}"`);
    await collapse(p);
    await check('P5e-ball-dot-cleared-after-task-layer', (await ballDot(p)) === 0, p, `球红点=${await ballDot(p)}`);
  }

  }
  // ===== P6 在对话里读到卡片 → 清；工具栏「✓」也消 =====
  if (want('P6')) {
  await wipe();
  await seedSession('s_read', [{ role: 'user', content: '阅读会话提问', ts: ts() }, cardMsg('t_ready2', '要读的卡片'), ...fillerPairs(6, 200)]);
  {
    const p = await openTab('expanded');
    await seedTask({ id: 't_ready2', status: 'ready', noteBody: '正文', sessionId: 's_read', mid: 'm_t_ready2', title: '对话里的转写卡片' });
    const lit = await until(async () => (await hasDot(p)) && (await badge()) === '✓');
    await check('P6a-unseen-card-lights-dot-and-check-badge', !!lit, p, `状态点+角标=${!!lit} 角标="${await badge()}"`);
    const g = await cardTop(p, 't_ready2');
    await scrollTo(p, g.top);
    const cleared = await until(async () => !(await hasDot(p)) && (await badge()) === '', 6000);
    await check('P6b-reading-card-clears-dot-and-badge', !!cleared, p, `清除了=${!!cleared} 角标="${await badge()}" 已看表=${JSON.stringify(await seenMap())}`);
  }

  }
  // ===== P7 排序与标记：没看过的排各分区最前；关层后标记消失、顺序复原 =====
  if (want('P7')) {
  await wipe();
  {
    const p = await openTab('expanded');
    // 没看过的先种（时间更早）、看过的后种（时间更晚）——按时间倒序本该「看过的」排前面
    await seedTask({ id: 'f_unread', status: 'failed', error: '没看过的失败' });
    await seedTask({ id: 'r_unread', status: 'ready', noteBody: '正文', title: '没看过的完成' });
    await seedTask({ id: 'f_read', status: 'failed', error: '看过的失败' });
    await seedTask({ id: 'r_read', status: 'ready', noteBody: '正文', title: '看过的完成' });
    await sleep(300);
    await ctrl.evaluate(async () => { await chrome.storage.local.set({ 'ps.taskCardSeen': { f_read: Date.now(), r_read: Date.now() } }); });
    await p.waitForTimeout(1000);
    const m = await menuState(p);
    await check('P7a-count-only-unseen', m.count === '2', p, `菜单数字="${m.count}"`);
    await openTasks(p);
    const order = await layerOrder(p);
    await check('P7b-unread-first-in-each-section', bySec(order, '当前任务') === 'f_unread[未读],f_read' && bySec(order, '最近完成') === 'r_unread[未读],r_read', p, `当前任务=${bySec(order, '当前任务')} 最近完成=${bySec(order, '最近完成')}`);
    await closeTasks(p);
    const m2 = await menuState(p);
    await check('P7d-cleared-after-layer', m2.count === '' && !(await hasDot(p)) && (await badge()) === '', p, `数字="${m2.count}" 状态点=${await hasDot(p)} 角标="${await badge()}"`);
    await openTasks(p);
    const order2 = await layerOrder(p);
    await check('P7e-labels-gone-and-order-restored-after-reopen', order2.every((x) => !x.unread) && bySec(order2, '当前任务') === 'f_read,f_unread' && bySec(order2, '最近完成') === 'r_read,r_unread', p, `当前任务=${bySec(order2, '当前任务')} 最近完成=${bySec(order2, '最近完成')}`);
    await closeTasks(p);
  }

  }
  // ===== P8 点菜单里的「后台任务」→ 滚到第一条没看过的 =====
  if (want('P8')) {
  await wipe();
  {
    const p = await openTab('expanded');
    for (let i = 0; i < 6; i++) await seedTask({ id: `run${i}`, status: i % 2 ? 'writing' : 'tagging', title: `进行中的任务${i}` });
    await seedTask({ id: 'r_deep', status: 'ready', noteBody: '正文', title: '压在下面的没看过卡片' });
    await p.waitForTimeout(1500);
    await openTasks(p);
    const geo = await firstUnreadInView(p);
    const labelled = (await layerOrder(p)).filter((x) => x.unread).map((x) => x.id);
    await check('P8-menu-number-scrolls-to-first-unread', labelled.join(',') === 'r_deep' && !!geo && geo.id === 'r_deep' && geo.top >= 0 && geo.bottom >= -2, p, `带标记=${labelled.join(',')} 位置=${JSON.stringify(geo)}`);
    await closeTasks(p);
  }

  }
  // ===== P9 两个标签页：A 进后台任务，B 的也灭 =====
  if (want('P9')) {
  await wipe();
  {
    const a = await openTab('expanded');
    const b = await openTab('expanded');
    await seedTask({ id: 't_sync', status: 'failed', error: '同步失败' });
    const bothLit = await until(async () => (await hasDot(a)) && (await hasDot(b)));
    await openTasks(a);
    await closeTasks(a);
    const both = await until(async () => !(await hasDot(a)) && !(await hasDot(b)), 5000);
    await check('P9-cross-tab-clear', !!bothLit && !!both, b, `事前都亮=${!!bothLit} A=${await hasDot(a)} B=${await hasDot(b)}`);
  }

  }
  // ===== P10 对话里直接生成的卡片：不进后台任务、不亮状态点 =====
  if (want('P10')) {
  await wipe();
  await seedSession('s_gen', [{ role: 'user', content: '帮我整理成笔记', ts: ts() }, cardMsg(undefined, '对话生成的卡片')]);
  {
    const p = await openTab('expanded');
    const d = await hasDot(p);
    const m = await menuState(p);
    await openTasks(p);
    const order = await layerOrder(p);
    await check('P10-generated-card-no-task-no-dot', !d && m.count === '' && order.length === 0, p, `状态点=${d} 数字="${m.count}" 任务层条数=${order.length}`);
    await closeTasks(p);
  }

  }
  // ===== P12 混合状态：数字只数没看过的结果；角标 失败「!」优先，其次进行中数字 =====
  if (want('P12')) {
  await wipe();
  {
    const p = await openTab('expanded');
    for (let i = 0; i < 2; i++) await seedTask({ id: `mixrun${i}`, status: i ? 'writing' : 'tagging', title: `混合进行中${i}` });
    await seedTask({ id: 'mixf1', status: 'failed', error: '混合失败一' });
    await seedTask({ id: 'mixf2', status: 'failed', error: '混合失败二' });
    await seedTask({ id: 'mixr1', status: 'ready', noteBody: '正文', title: '混合没看过完成' });
    await p.waitForTimeout(1500);
    const m = await menuState(p);
    const bd = await badge();
    await check('P12a-mixed-count-and-badge', m.count === '3' && bd === '!' && (await hasDot(p)), p, `数字="${m.count}" 角标="${bd}" 状态点=${await hasDot(p)}`);
    await openTasks(p);
    await closeTasks(p);
    await p.waitForTimeout(600);
    const m2 = await menuState(p);
    await check('P12b-after-seen-only-running-number-on-badge', m2.count === '' && !(await hasDot(p)) && (await badge()) === '2', p, `数字="${m2.count}" 状态点=${await hasDot(p)} 角标="${await badge()}"`);
  }

  }
  // ===== P11 已存入 / 已取消：永不提醒 =====
  if (want('P11')) {
  await wipe();
  {
    const p = await openTab('expanded');
    await seedTask({ id: 'd1', status: 'done', notePath: 'x.md', title: '已存入的转写' });
    await seedTask({ id: 'c1', status: 'cancelled', title: '已取消的转写' });
    await p.waitForTimeout(1000);
    const d = await hasDot(p);
    const m = await menuState(p);
    await check('P11-done-cancelled-never-remind', !d && m.count === '' && (await badge()) === '', p, `状态点=${d} 数字="${m.count}" 角标="${await badge()}"`);
  }

  }
  // ===== P13 真实后台流程：发起一个转写（假视频号）→ 进行中不亮 → 失败后亮 =====
  if (want('P13')) {
  await wipe();
  {
    const p = await openTab('expanded');
    const res = await ctrl.evaluate(() => new Promise((res) => chrome.runtime.sendMessage({ type: 'task.enqueue', bvid: 'BV1QARedDotProbe', page: 1, title: '红点探针真实流程' }, (r) => res(r ?? { error: chrome.runtime.lastError?.message }))));
    const id = res?.taskId ?? '';
    if (!id) {
      await check('P13-real-pipeline', false, p, `入队失败 ${JSON.stringify(res)}`);
    } else {
      const seq = await track(p, id, 45000, (s, st, d) => s.some((x) => RUNNING.includes(x.st)) && st === 'failed' && d === true);
      const m = await menuState(p);
      const bd = await badge();
      await check('P13-real-pipeline-running-silent-then-failure-lights', /(?:queued|fetching|transcribing|tagging|writing|waiting-rest):灭/.test(seq) && seq.endsWith('failed:亮') && m.count === '1' && bd === '!', p, `序列=${seq} 数字="${m.count}" 角标="${bd}"`);
    }
  }

  }
  // ===== P16 真实流程：对话里让模型直接出卡片（模拟模型）——不产生后台任务；收起时球红点同普通回答；读过即清 =====
  if (want('P14')) {
    await wipe();
    {
      // 真实后台流程的成功路径：任务里已带字幕 → 触发重试 → 后台调用（模拟）模型转写 → 卡片落入会话 → 状态 ready
      const { default: http } = await import('node:http');
      const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          const text = '## 视频核心内容\n\n- 第一点：离线也能完成转写\n- 第二点：卡片直接落入会话\n- 第三点：只有存入才落盘。';
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;
      try {
        await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'qa-mock-key', model: 'qa-mock' });
        const now = Date.now();
        await seedSession('s_real', [
          { role: 'user', content: '帮我把这个视频转成笔记', ts: now - 4000 },
          { role: 'assistant', content: '已开始转写《红点探针成功流程》', ts: now - 3500, mid: 'm_real_ack' },
        ]);
        const p = await openTab('collapsed');
        await seedTask({
          id: 't_real', status: 'waiting-rest', title: '红点探针成功流程', bvid: 'BV1QAR4ProbeOK', sessionId: 's_real', attempts: 0,
          subtitle: [
            { from: 0, to: 10, content: '大家好，今天讲三个关于本地知识库工作流的实践经验。' },
            { from: 10, to: 25, content: '第一点，视频转写与整理不应该强依赖本地笔记软件启动。' },
            { from: 25, to: 45, content: '第二点，笔记草稿统一沉淀成聊天内卡片，方便随时追问修改。' },
          ],
        });
        const kick = await ctrl.evaluate(() => new Promise((res) => chrome.runtime.sendMessage({ type: 'task.retry', taskId: 't_real' }, (r) => res(r ?? { error: chrome.runtime.lastError?.message }))));
        const seq = [];
        const t0 = Date.now();
        while (Date.now() - t0 < 60000) {
          const st = await taskStatus('t_real');
          const b = await ballDot(p);
          if (!seq.length || seq[seq.length - 1].st !== st || seq[seq.length - 1].b !== b) seq.push({ st, b });
          if ((st === 'ready' && b === 1) || st === 'failed' || st === 'done' || st === 'cancelled') break;
          await sleep(200);
        }
        const trace = seq.map((x) => `${x.st}:${x.b ? '亮' : '灭'}`).join('→');
        const finalSt = await taskStatus('t_real');
        const bd = await badge();
        const card = await ctrl.evaluate(async () => ((await chrome.storage.local.get('ps.s.s_real'))['ps.s.s_real']?.messages ?? []).some((m) => m.note?.taskId === 't_real'));
        await expand(p);
        await p.locator('[data-testid="note-card"][data-note-task-id="t_real"]').first().waitFor({ timeout: 8000 });
        await p.waitForTimeout(1500);
        const d = await hasDot(p);
        const bd2 = await badge();
        const seenReal = (await seenMap())?.t_real !== undefined;
        await collapse(p);
        const after = await ballDot(p);
        await check('P14-real-pipeline-success-lights-then-read-clears',
          kick?.ok === true && finalSt === 'ready' && card && /ready:亮/.test(trace) && /(?:queued|fetching|transcribing|tagging|writing|waiting-rest):灭/.test(trace) && bd === '✓' && d === false && bd2 === '' && seenReal && after === 0,
          p, `触发=${JSON.stringify(kick)} 序列=${trace} 卡片入会话=${card} 完成时角标="${bd}" 展开读到后 状态点=${d} 角标="${bd2}" 已看表有记录=${seenReal} 再收起球红点=${after}`);
      } finally {
        srv.close();
        await seedLlmProfile(ctrl, { baseUrl: 'http://127.0.0.1:9', apiKey: 'mock-key', model: 'mock-model' });
      }
    }
  }

  if (want('P16')) {
  await wipe();
  {
    const { default: http } = await import('node:http');
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let hasTool = false;
        try { hasTool = (JSON.parse(body).messages ?? []).some((m) => m.role === 'tool'); } catch { /* 非 JSON 请求体按首轮处理 */ }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        const finish = () => { res.write('data: [DONE]\n\n'); res.end(); };
        if (hasTool) {
          chunk({ choices: [{ delta: { content: '已经整理成下面的笔记卡片。' } }] });
          chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
          finish();
          return;
        }
        // 先停 2.5 秒再出卡片，留出「发出提问后把面板收起」的时间
        setTimeout(() => {
          const argsStr = JSON.stringify({ title: '对话里生成的卡片', body: '## 要点\n\n- 对话生成的卡片正文' });
          chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_probe_draft', type: 'function', function: { name: 'present_note_draft', arguments: '' } }] } }] });
          chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsStr } }] } }] });
          chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
          finish();
        }, 2500);
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'qa-mock-key', model: 'qa-mock' });
      const p = await openTab('expanded');
      await p.getByTestId('ps-composer').fill('帮我把这个页面整理成笔记');
      await p.getByTestId('btn-send').click();
      await sleep(700);
      await collapse(p);
      const lit = await until(async () => (await ballDot(p)) === 1, 25000);
      await expand(p);
      await p.locator('[data-testid="note-card"]').first().waitFor({ timeout: 8000 });
      await p.waitForTimeout(1200);
      const d = await hasDot(p);
      const m = await menuState(p);
      const idx = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? []);
      await openTasks(p);
      const order = await layerOrder(p);
      await closeTasks(p);
      await collapse(p);
      const after = await ballDot(p);
      await check('P16-generated-card-follows-normal-answer-rule', !!lit && d === false && m.count === '' && idx.length === 0 && order.length === 0 && after === 0, p, `收起时球红点亮=${!!lit} 展开后状态点=${d} 数字="${m.count}" 任务数=${idx.length} 任务层条数=${order.length} 读过后球红点=${after}`);
    } finally {
      srv.close();
      await seedLlmProfile(ctrl, { baseUrl: 'http://127.0.0.1:9', apiKey: 'mock-key', model: 'mock-model' });
    }
  }
  }
} catch (e) {
  rec('PROBE-crashed', false, String(e?.stack ?? e).slice(0, 400));
} finally {
  try { info('storage-keys-at-end', await storageKeys()); } catch { /* 探针已崩溃时忽略 */ }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== r4-red-dot-probe @${BUILD}: ${results.length - failed.length}/${results.length} passed ===`);
  for (const p of tabs) await p.close().catch(() => {});
  await ctx.close().catch(() => {});
  process.exit(0);
}
