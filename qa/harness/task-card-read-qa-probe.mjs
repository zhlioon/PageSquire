// 独立 QA 探针（主控最终 QA 用，2026-12-09；非开发者套件，不改产品代码）：任务提醒
// 「读过才算看过」语义（ps.taskCardSeen 逐任务已看表；D2 两个清除入口 = 在对话里读到笔记
// 卡片 / 打开后台任务层）。
// 与开发者套件 session-per-tab-test.mjs 的 T9d 组互为独立实现：本探针自己造数据、自己读状态，
// 不复用其选择器与断言。覆盖：读到即清并落盘、刷新保持、已看条目丢失后自愈（C16）、
// 未读到持续提醒、露出阈值、开任务层批量记已看（面板与角标一并消）、只开菜单不清、
// 多卡逐张清、跨会话定位清除、跨标签页同步、D4 升级兼容迁移（版本标记只跑一次）、
// done/cancelled 不提醒、没看过的 failed 计入且看过即消、无卡片且无正文的 ready 不提醒
// （防死提醒）、删除任务清已看记录、浮窗收起/覆盖层开着不算读到。
// 运行：PS_DIST=<被测构建> PS_QA_PROFILE=<独立 profile> node qa/harness/task-card-read-qa-probe.mjs
// 只读被测构建；结果写 qa/shots/task-card-read-probe-results.json，失败截图写 qa/shots/（仅失败时）。
// 可选环境变量（反向验证旧构建用）：PROBE_SEEN_KEY / PROBE_FIRST_RUN_KEYS / PROBE_R11_REMIND。
// 已知环境限制：C15a（后台标签页里出现卡片不应算读到）在无头浏览器里无法模拟——无头下所有页面
// 都报告可见；该项失败属环境限制，真实浏览器里由 IntersectionObserver 对隐藏页面延迟计算保证。
import fs from 'node:fs';
import path from 'node:path';
import {
  launchEdge, getExtId, openExtPage, readTasksMap, writeSessionRecord, writeTaskRecord,
  clearSessionStorage, clearTaskStorage,
} from './lib.mjs';

const OUT = path.join(import.meta.dirname, '..', 'shots');
const SEEN_KEY = process.env.PROBE_SEEN_KEY ?? 'ps.taskCardSeen';
const FIRST_RUN_KEYS = (process.env.PROBE_FIRST_RUN_KEYS ?? SEEN_KEY).split(',').filter(Boolean);
const R11_EXPECT_REMIND = process.env.PROBE_R11_REMIND === '1';
const BUILD = path.basename(path.resolve(process.env.PS_DIST ?? 'dist-migration'));

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};
const info = (id, detail) => console.log(`INFO  ${id}  -- ${detail}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 4000, step = 200) {
  const t0 = Date.now();
  let v = await fn();
  while (!v && Date.now() - t0 < timeout) {
    await sleep(step);
    v = await fn();
  }
  return v;
}

const PORT_A = 59721;
const PORT_B = 59722;
const URL_A = `http://127.0.0.1:${PORT_A}/a.html`;
const URL_B = `http://127.0.0.1:${PORT_B}/b.html`;
const html = (t) => `<!doctype html><html><head><title>${t}</title></head><body><article><h1>${t}</h1><p>探针页正文。</p></article></body></html>`;

const ctx = await launchEdge();
await ctx.route(URL_A, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: html('QA-探针-A') }));
await ctx.route(URL_B, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: html('QA-探针-B') }));

let ctrl;
const tabs = [];
async function reloadExtension(extId) {
  const page = await ctx.newPage();
  try {
    await page.goto(`edge://extensions/?id=${extId}`);
    await page.waitForTimeout(1000);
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
    await page.waitForTimeout(1500);
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------- 读取面板状态 ----------
const dot = (p) => p.getByTestId('btn-menu').evaluate((el) => el.classList.contains('has-pending'));
async function reminder(p) {
  const aria = (await p.getByTestId('btn-menu').getAttribute('aria-label')) ?? '';
  const m = aria.match(/有(\d+)项/);
  return { dot: await dot(p), n: m ? Number(m[1]) : 0, aria };
}
async function menuCount(p) {
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  const cnt = (await p.getByTestId('ps-menu').locator('.menu-count').textContent({ timeout: 1200 }).catch(() => '')) ?? '';
  await p.getByTestId('btn-menu').click();
  await p.waitForTimeout(200);
  return cnt.trim();
}
const badge = () => ctrl.evaluate(() => new Promise((res) => chrome.action.getBadgeText({}, (r) => res(typeof r === 'string' ? r : r?.text ?? ''))));
const seen = () => ctrl.evaluate(async (k) => (await chrome.storage.local.get(k))[k] ?? {}, SEEN_KEY);

// ---------- 卡片几何与滚动 ----------
const cardLoc = (p, id) => p.locator(`[data-testid="note-card"][data-note-task-id="${id}"]`);
const geom = (p, id) => cardLoc(p, id).evaluate((el) => {
  const root = el.closest('[data-testid="ps-messages"]');
  const r = el.getBoundingClientRect();
  const rr = root.getBoundingClientRect();
  return { top: r.top - rr.top + root.scrollTop, height: r.height, rootH: root.clientHeight, scrollTop: root.scrollTop, scrollH: root.scrollHeight };
});
const setScroll = (p, y) => p.getByTestId('ps-messages').evaluate((el, y) => {
  el.style.scrollBehavior = 'auto';
  el.scrollTop = y;
}, Math.max(0, Math.round(y)));

// ---------- 播种 ----------
let clock = Date.now() - 3600e3;
const ts = () => (clock += 1000);
const FILLER = '这是用来把对话撑长的填充段落。'.repeat(30);
function fillerPairs(n, start) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ role: 'user', content: `填充提问${start + i}：${FILLER}`, ts: ts() });
    out.push({ role: 'assistant', content: `填充回答${start + i}\n\n${FILLER}`, ts: ts(), mid: `m_f${start + i}` });
  }
  return out;
}
const cardMsg = (taskId, body = '这是一张转写完成的笔记卡片正文。') => ({
  role: 'assistant', content: '', ts: ts(), mid: `m_${taskId}`,
  note: { title: `卡片-${taskId}`, body, taskId, status: 'draft', tags: [] },
});
async function seedSession(id, messages) {
  await writeSessionRecord(ctrl, { id, title: `会话-${id}`, createdAt: ts(), updatedAt: ts(), messages });
  await ctrl.evaluate(async (sid) => chrome.storage.local.set({ 'ps.activeSessionId': sid }), id);
}
const taskBase = (id, title) => ({ id, kind: 'bili', bvid: `BVQA${id}`, page: 1, title, attempts: 1, createdAt: ts(), updatedAt: Date.now() });
const seedReady = (id, sessionId, extra = {}) => writeTaskRecord(ctrl, { ...taskBase(id, `任务-${id}`), status: 'ready', noteBody: '正文', sessionId, ...extra });
const writeTask = (t) => writeTaskRecord(ctrl, { ...taskBase(t.id, t.title ?? `任务-${t.id}`), ...t });

// ---------- 用例隔离 ----------
async function reset() {
  for (const p of tabs.splice(0)) await p.close().catch(() => {});
  await sleep(400);
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  // D4 版本标记保持已写、只清已看表：此后播种的任务才是「之后新出现的」（没看过）。
  // 标记缺失会让下一次面板挂载把种子当作存量旧账迁移为已看；升级形态由 C9 自行清标记构造。
  // ps.taskAckAt 已退役，顺带清残留
  await ctrl.evaluate(async (keys) => {
    await chrome.storage.local.set({ ['ps.taskCardSeenMigrated']: true });
    await chrome.storage.local.remove(['ps.taskAckAt', ...keys]);
  }, FIRST_RUN_KEYS);
  await sleep(400);
}
async function openTab(url, expanded = true) {
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(url, { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  if (expanded) await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  else await p.getByTestId('ps-ball').waitFor({ timeout: 8000 });
  await p.waitForTimeout(900);
  tabs.push(p);
  return p;
}
async function openTasksLayer(p) {
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-tasks').click();
  await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
  await p.waitForTimeout(500);
}
const closeTasksLayer = async (p) => {
  await p.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click();
  await p.waitForTimeout(600);
};
const snap = (p, name) => p.screenshot({ path: path.join(OUT, `task-card-read-probe-fail-${name}.png`), fullPage: true }).catch(() => {});
async function check(id, pass, p, detail = '') {
  rec(id, !!pass, detail);
  if (!pass && p) await snap(p, id);
  return !!pass;
}

try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');
  await clearSessionStorage(ctrl);
  await clearTaskStorage(ctrl);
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

  // ---------- C0：没有任务 → 不亮 ----------
  await reset();
  {
    const p = await openTab(URL_A);
    await sleep(1200);
    const r = await reminder(p);
    await check('C0-no-task-no-reminder', r.dot === false && r.n === 0, p, `dot=${r.dot} n=${r.n} aria=${JSON.stringify(r.aria)}`);
    info('aria-label 样例（无提醒）', r.aria);
  }

  // ---------- C1：打开就在视野里的卡片 → 立即算读过并落盘；工具栏 ✓ 随已看落盘消除；刷新后保持 ----------
  await reset();
  {
    await seedSession('s1', [
      { role: 'user', content: '问题一', ts: ts() },
      { role: 'assistant', content: '回答一', ts: ts(), mid: 'm_a1' },
      cardMsg('t1'),
    ]);
    await seedReady('t1', 's1');
    const p = await openTab(URL_A);
    await cardLoc(p, 't1').waitFor({ timeout: 5000 });
    const g = await geom(p, 't1');
    await check('C1-pre-card-visible-on-open', g.top >= -1 && g.top + g.height <= g.rootH + 1, p, JSON.stringify(g));
    const ok = await until(async () => !!(await seen()).t1, 4000);
    const r = await reminder(p);
    await check('C1-card-visible-on-open-is-read', ok && r.dot === false && r.n === 0, p, `seen=${JSON.stringify(await seen())} dot=${r.dot} n=${r.n}`);
    info('aria-label 样例（已读后）', r.aria);
    // D6：在面板里读到卡片也要让「✓」消失——已看表落盘 → 角标清空
    const badgeCleared = await until(async () => (await badge()) === '', 4000);
    await check('C1-toolbar-check-clears-after-in-panel-read', badgeCleared, p, `badge=${JSON.stringify(await badge())}`);
    await p.reload({ waitUntil: 'load' });
    await p.waitForTimeout(1500);
    await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await p.waitForTimeout(1500);
    const r2 = await reminder(p);
    await check('C1-persists-after-reload', r2.dot === false && r2.n === 0, p, `dot=${r2.dot} n=${r2.n}`);
    // 自愈：模拟「已读条目被并发写丢掉」（从另一个上下文直接删掉条目）。卡片仍在视野内 →
    // 面板应重新观察到它并再次落盘，提醒不会错误地重新亮起后卡住
    await ctrl.evaluate(async (k) => {
      const all = (await chrome.storage.local.get(k))[k] ?? {};
      delete all.t1;
      await chrome.storage.local.set({ [k]: all });
    }, SEEN_KEY);
    const back = await until(async () => !!(await seen()).t1, 4000);
    const r3 = await reminder(p);
    await check('C16-lost-seen-entry-self-heals-while-card-visible', back && r3.dot === false && r3.n === 0, p, `re-marked=${!!back} dot=${r3.dot} n=${r3.n}`);
  }

  // ---------- C2：卡片在视野上方 → 仍提醒；滚到卡片 → 清除并落盘 ----------
  await reset();
  {
    await seedSession('s2', [cardMsg('t2'), ...fillerPairs(8, 0)]);
    await seedReady('t2', 's2');
    const p = await openTab(URL_A);
    await cardLoc(p, 't2').waitFor({ timeout: 5000 });
    await sleep(1500);
    const g = await geom(p, 't2');
    await check('C2-pre-card-above-viewport', g.top + g.height <= g.scrollTop + 1, p, JSON.stringify(g));
    const r = await reminder(p);
    const cnt = await menuCount(p);
    await check('C2-unseen-card-keeps-reminder', r.dot === true && r.n === 1 && cnt === '1' && !(await seen()).t2, p,
      `dot=${r.dot} n=${r.n} menuCount=${cnt} seen=${JSON.stringify(await seen())} aria=${r.aria}`);
    info('aria-label 样例（未读）', r.aria);
    // D6：没看过的完成 → 工具栏「✓」；只开菜单不 ack（已看表不变、✓ 保留）
    const seenBeforeMenu = JSON.stringify(await seen());
    const badgeBeforeMenu = await badge();
    await check('C5-unseen-ready-shows-toolbar-check', badgeBeforeMenu === '✓', p, `badge=${JSON.stringify(badgeBeforeMenu)}`);
    await menuCount(p); // 完整开-关菜单周期
    await check('C5-menu-open-close-does-not-ack', JSON.stringify(await seen()) === seenBeforeMenu && (await dot(p)) === true && (await badge()) === '✓', p,
      `seen ${seenBeforeMenu}→${JSON.stringify(await seen())} badge=${JSON.stringify(await badge())}`);
    await setScroll(p, 0);
    const ok = await until(async () => !!(await seen()).t2, 4000);
    const r2 = await reminder(p);
    await check('C2-scroll-card-into-view-clears', ok && r2.dot === false && r2.n === 0, p, `seen=${!!ok} dot=${r2.dot} n=${r2.n}`);
  }

  // ---------- C3：阈值。只露出一条边不算；露出不足 min(半卡, 半屏) 不算；超过才算 ----------
  await reset();
  {
    const tall = '长卡片正文段落，用来把卡片撑高。\n\n'.repeat(30);
    await seedSession('s3', [cardMsg('t3', tall), ...fillerPairs(8, 20)]);
    await seedReady('t3', 's3');
    const p = await openTab(URL_A);
    await cardLoc(p, 't3').waitFor({ timeout: 5000 });
    await sleep(1200);
    const g = await geom(p, 't3');
    const bottom = g.top + g.height;
    const threshold = Math.min(g.height / 2, g.rootH / 2);
    info('C3 几何', `cardH=${g.height} rootH=${g.rootH} threshold=${threshold}`);
    await setScroll(p, bottom - 12);
    await sleep(1300);
    await check('C3a-12px-sliver-not-read', (await dot(p)) === true && !(await seen()).t3, p, `seen=${JSON.stringify(await seen())}`);
    await setScroll(p, bottom - Math.max(12, threshold - 20));
    await sleep(1300);
    await check('C3b-below-threshold-not-read', (await dot(p)) === true && !(await seen()).t3, p, `visible=${Math.max(12, threshold - 20)} threshold=${threshold} seen=${JSON.stringify(await seen())}`);
    await setScroll(p, bottom - (threshold + 30));
    const ok = await until(async () => !!(await seen()).t3, 3500);
    await check('C3c-above-threshold-is-read', ok && (await dot(p)) === false, p, `visible=${threshold + 30} seen=${!!ok}`);
  }

  // ---------- C4：打开「后台任务」层 = 记为已看（D2 入口①）→ 面板提醒与工具栏 ✓ 一并消除 ----------
  await reset();
  {
    await seedSession('s4', [cardMsg('t4'), ...fillerPairs(8, 40)]);
    await seedReady('t4', 's4');
    const p = await openTab(URL_A);
    await cardLoc(p, 't4').waitFor({ timeout: 5000 });
    await sleep(1200);
    await check('C4-pre-reminder-and-badge', (await dot(p)) === true && (await badge()) === '✓', p, `dot=${await dot(p)} badge=${JSON.stringify(await badge())}`);
    await openTasksLayer(p);
    await check('C4-tasks-layer-clears-toolbar-badge', (await badge()) === '', p, `badge=${JSON.stringify(await badge())}`);
    await closeTasksLayer(p);
    const r = await reminder(p);
    await check('C4-tasks-layer-marks-seen-clears-panel-reminder', r.dot === false && r.n === 0 && !!(await seen()).t4, p, `dot=${r.dot} n=${r.n} seen=${JSON.stringify(await seen())}`);
  }

  // ---------- C6：两张未读卡片，只看到一张 → 计数剩 1；再看到另一张 → 全清 ----------
  await reset();
  {
    await seedSession('s6', [cardMsg('t6a'), ...fillerPairs(8, 60), cardMsg('t6b')]);
    await seedReady('t6a', 's6');
    await seedReady('t6b', 's6');
    const p = await openTab(URL_A);
    await cardLoc(p, 't6b').waitFor({ timeout: 5000 });
    const okb = await until(async () => !!(await seen()).t6b, 4000);
    await sleep(900);
    const r = await reminder(p);
    await check('C6a-only-visible-card-is-read', okb && r.dot === true && r.n === 1 && !(await seen()).t6a, p, `seen=${JSON.stringify(await seen())} dot=${r.dot} n=${r.n}`);
    await setScroll(p, 0);
    const oka = await until(async () => !!(await seen()).t6a, 4000);
    await check('C6b-reading-second-card-clears-all', oka && (await dot(p)) === false, p, `seen=${JSON.stringify(await seen())}`);
  }

  // ---------- C7：卡片在另一个会话 → 仍提醒；从任务层定位过去看到卡片 → 清除 ----------
  await reset();
  {
    await seedSession('s7b', [{ role: 'user', content: '另一会话的提问', ts: ts() }, cardMsg('t7')]);
    await seedReady('t7', 's7b');
    await seedSession('s7a', [{ role: 'user', content: '当前会话的提问', ts: ts() }, { role: 'assistant', content: '当前会话的回答', ts: ts(), mid: 'm_7a' }]);
    const p = await openTab(URL_A);
    await p.waitForTimeout(1500);
    const r = await reminder(p);
    await check('C7a-card-in-other-session-keeps-reminder', r.dot === true && r.n === 1, p, `dot=${r.dot} n=${r.n}`);
    await openTasksLayer(p);
    const row = p.getByTestId('ps-tasks-layer').locator('[data-testid="task-card"][data-task-id="t7"]');
    await row.locator('[aria-label*="："]').first().click();
    const ok = await until(async () => !!(await seen()).t7, 6000);
    await check('C7b-locate-from-tasks-layer-reads-card', ok && (await dot(p)) === false, p, `seen=${JSON.stringify(await seen())} cards=${await cardLoc(p, 't7').count()}`);
  }

  // ---------- C8：跨标签页同步 ----------
  await reset();
  {
    await seedSession('s8', [cardMsg('t8'), ...fillerPairs(8, 80)]);
    await seedReady('t8', 's8');
    const pa = await openTab(URL_A);
    const pb = await openTab(URL_B);
    await cardLoc(pa, 't8').waitFor({ timeout: 5000 });
    await cardLoc(pb, 't8').waitFor({ timeout: 5000 });
    await sleep(1500);
    const da = await dot(pa);
    const db = await dot(pb);
    await pa.bringToFront(); // 读卡片的标签页必须是前台页（后台页的读到检测按设计不应生效）
    await pa.waitForTimeout(400);
    await setScroll(pa, 0);
    const both = await until(async () => (await dot(pa)) === false && (await dot(pb)) === false, 5000);
    await check('C8-cross-tab-sync', da === true && db === true && both, pa, `before A/B=${da}/${db} after both cleared=${both} seen=${JSON.stringify(await seen())}`);
  }

  // ---------- C9：升级兼容（D4 一次性）。存量形态 = 已看表键已存在（空表）+ 无版本标记：
  // 首帧把当时全部 ready/failed 记为已看（升级不亮旧账），标记落盘、退役键清除；
  // 标记保留、条目清空再重载 → 迁移不重跑，任务重新算没看过 ----------
  await reset();
  {
    await seedSession('s9', [cardMsg('t9old'), ...fillerPairs(4, 100), cardMsg('t9new'), ...fillerPairs(4, 104)]);
    await seedReady('t9old', 's9', { updatedAt: Date.now() - 100e3 });
    await seedReady('t9new', 's9', { updatedAt: Date.now() });
    // 升级形态：已看表键已存在（空表）+ D4 版本标记缺失（bootstrap/挂载迁移以此为界）
    await ctrl.evaluate(async (k) => {
      await chrome.storage.local.set({ [k]: {} });
      await chrome.storage.local.remove('ps.taskCardSeenMigrated');
    }, SEEN_KEY);
    await reloadExtension(extId);
    ctrl = await openExtPage(ctx, extId, 'options.html'); // 扩展重载会关掉旧的扩展页，重开控制页
    await ctrl.waitForTimeout(1000);
    const p = await openTab(URL_A);
    await sleep(2500);
    const s = await seen();
    const markerOk = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.taskCardSeenMigrated'))['ps.taskCardSeenMigrated'] === true);
    const ackGone = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.taskAckAt'))['ps.taskAckAt'] === undefined);
    await check('C9-upgrade-marks-all-existing-seen', !!s.t9old && !!s.t9new && markerOk && ackGone, p,
      `seen=${JSON.stringify(s)} marker=${markerOk} taskAckAt=${ackGone} firstRunKeys=${FIRST_RUN_KEYS.join(',')}`);
    const r = await reminder(p);
    await check('C9-upgrade-no-stale-reminder', r.dot === false && r.n === 0, p, `dot=${r.dot} n=${r.n}`);
    // 标记只写一次：清掉已看条目（保留标记）再重载 → 迁移不重跑，任务重新算没看过
    await ctrl.evaluate(async (k) => chrome.storage.local.remove(k), SEEN_KEY);
    await p.reload({ waitUntil: 'load' });
    await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await p.waitForTimeout(1500);
    const r2 = await reminder(p);
    await check('C9-migration-marker-runs-once', r2.dot === true && r2.n === 2, p, `dot=${r2.dot} n=${r2.n}（标记保留 → 不再把存量任务重新记为已看）`);
  }

  // ---------- C10：没看过的 failed 计入（看过即消）；done / cancelled 不计入 ----------
  await reset();
  {
    await seedSession('s10', [{ role: 'user', content: '问题', ts: ts() }, { role: 'assistant', content: '回答', ts: ts(), mid: 'm_10' }]);
    await writeTask({ id: 't10f', title: '失败任务', status: 'failed', error: '失败原因' });
    await writeTask({ id: 't10d', title: '已存入任务', status: 'done', notePath: 'a.md' });
    await writeTask({ id: 't10c', title: '已取消任务', status: 'cancelled' });
    const p = await openTab(URL_A);
    await sleep(1800);
    const r = await reminder(p);
    await check('C10-unseen-failed-counts-done-cancelled-not', r.dot === true && r.n === 1, p, `dot=${r.dot} n=${r.n} aria=${r.aria}`);
    // D1：failed 落盘已看后不再计入（等价 ackDone/重试后重新出现前的已看形态）。
    // PROBE_R11_REMIND=1（旧构建反向验证）：旧口径失败与已看表无关，跳过落盘步，t10f 照旧计入
    if (!R11_EXPECT_REMIND) {
      await ctrl.evaluate(async (k) => {
        const all = (await chrome.storage.local.get(k))[k] ?? {};
        all.t10f = Date.now();
        await chrome.storage.local.set({ [k]: all });
      }, SEEN_KEY);
      const seenFailed = await until(async () => (await reminder(p)).n === 0, 4000);
      await check('C10-seen-failed-stops-counting', seenFailed, p, `dot=${await dot(p)} n=${(await reminder(p)).n}`);
    }
    // R11：ready 但没有卡片也没有正文（补不出卡片）。新口径：t10f 已看过不计 + t11 被 R11
    // 排除 → n=0；PROBE_R11_REMIND=1（旧构建）：t10f 照旧计入、t11 仍被 R11 排除 → n=1
    await writeTask({ id: 't11', title: '无卡片无正文的ready', status: 'ready', sessionId: 's10', noteBody: undefined });
    await sleep(1500);
    const r2 = await reminder(p);
    const id = R11_EXPECT_REMIND ? 'C11-ready-without-card-reminds' : 'C11-ready-without-card-does-not-remind';
    await check(id, R11_EXPECT_REMIND ? r2.n === 1 : r2.n === 0, p, `dot=${r2.dot} n=${r2.n}（t10f=${R11_EXPECT_REMIND ? '旧口径计入' : '已看过不计'}，t11 R11 排除）`);
  }

  // ---------- C12：删除任务时清掉它的已读记录 ----------
  await reset();
  {
    await seedSession('s12', [{ role: 'user', content: '问题', ts: ts() }, cardMsg('t12')]);
    await seedReady('t12', 's12');
    const p = await openTab(URL_A);
    await cardLoc(p, 't12').waitFor({ timeout: 5000 });
    const ok = await until(async () => !!(await seen()).t12, 4000);
    await openTasksLayer(p);
    await p.getByTestId('ps-tasks-layer').locator('[data-task-id="t12"] [data-testid="btn-task-delete"]').click();
    const confirm = p.getByTestId('ask-confirm-ok');
    if (await confirm.isVisible({ timeout: 1200 }).catch(() => false)) await confirm.click();
    const gone = await until(async () => !(await readTasksMap(ctrl)).t12, 4000);
    const s = await seen();
    await check('C12-deleting-task-removes-seen-record', ok && gone && !s.t12, p, `wasSeen=${!!ok} taskGone=${!!gone} seen=${JSON.stringify(s)}`);
  }

  // ---------- C13：浮窗收起时不算读到；展开看到卡片才算 ----------
  await reset();
  {
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, autoExpand: false } });
    });
    await seedSession('s13', [{ role: 'user', content: '问题', ts: ts() }, cardMsg('t13')]);
    await seedReady('t13', 's13');
    const p = await openTab(URL_A, false);
    await sleep(2500);
    await check('C13a-collapsed-panel-does-not-read', !(await seen()).t13, p, `seen=${JSON.stringify(await seen())}`);
    await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 6000 });
    await cardLoc(p, 't13').waitFor({ timeout: 6000 });
    const ok = await until(async () => !!(await seen()).t13, 4000);
    await check('C13b-expanding-and-seeing-card-reads', ok && (await dot(p)) === false, p, `seen=${!!ok}`);
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, autoExpand: true } });
    });
  }

  // ---------- C14：覆盖层开着时不算读到（即使此时卡片位置已在视野内） ----------
  await reset();
  {
    await seedSession('s14', [cardMsg('t14'), ...fillerPairs(8, 120)]);
    await seedReady('t14', 's14');
    const p = await openTab(URL_A);
    await cardLoc(p, 't14').waitFor({ timeout: 5000 });
    await sleep(1000);
    await p.getByTestId('btn-history').click();
    await p.getByTestId('ps-history-layer').waitFor({ timeout: 3000 });
    await setScroll(p, 0);
    await sleep(1600);
    await check('C14a-layer-open-blocks-read', !(await seen()).t14, p, `seen=${JSON.stringify(await seen())}`);
    await p.keyboard.press('Escape');
    await sleep(700);
    const ok = await until(async () => !!(await seen()).t14, 4000);
    info('C14b-after-layer-closes', `card read after closing layer=${!!ok}（信息项：关层后产品是否把阅读区停在卡片上取决于既有滚动恢复逻辑）`);
  }

  // ---------- C15：新卡片出现在【后台标签页】里 → 用户没看见，不算读到；切到该标签页后才算 ----------
  // 会话按标签页绑定（sessionPerTab=true）：B 页绑定 s15，A 页绑定另一个会话并处于前台。
  await reset();
  {
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: true } });
    });
    await seedSession('s15', [{ role: 'user', content: '后台页会话的提问', ts: ts() }, { role: 'assistant', content: '后台页会话的回答', ts: ts(), mid: 'm_15' }]);
    const pb = await openTab(URL_B);
    await pb.getByTestId('continue-chip-0').click(); // 绑定最近会话 = s15
    await pb.waitForTimeout(600);
    await seedSession('s15a', [{ role: 'user', content: '前台页会话的提问', ts: ts() }, { role: 'assistant', content: '前台页会话的回答', ts: ts(), mid: 'm_15a' }]);
    const pa = await openTab(URL_A);
    await pa.getByTestId('continue-chip-0').click(); // 绑定 s15a
    await pa.waitForTimeout(600);
    const boundOk = (await pa.locator('.question-wrap .question', { hasText: '前台页会话' }).count()) === 1
      && (await pb.locator('.question-wrap .question', { hasText: '后台页会话' }).count()) === 1;
    // 此刻 B 在后台：往 B 的会话追加一张新卡片并让对应任务变为 ready
    await ctrl.evaluate(async (msg) => {
      const rec = (await chrome.storage.local.get('ps.s.s15'))['ps.s.s15'];
      rec.messages.push(msg);
      rec.updatedAt = Date.now();
      await chrome.storage.local.set({ 'ps.s.s15': rec });
    }, cardMsg('t15'));
    await seedReady('t15', 's15');
    await sleep(3000);
    const vis = `${await pa.evaluate(() => document.visibilityState)}/${await pb.evaluate(() => document.visibilityState)}`;
    info('C15 页面可见性 A/B', vis);
    await check('C15-pre-two-tabs-bound-and-card-in-background-tab', boundOk && (await cardLoc(pb, 't15').count()) === 1, pa, `bound=${boundOk} cardsInB=${await cardLoc(pb, 't15').count()} visibility A/B=${vis}`);
    await check('C15a-card-appearing-in-background-tab-not-read', !(await seen()).t15, pa, `seen=${JSON.stringify(await seen())} visibility A/B=${vis}`);
    await pb.bringToFront();
    const ok = await until(async () => !!(await seen()).t15, 5000);
    await check('C15b-front-tab-showing-card-reads', ok, pb, `seen=${!!ok}`);
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...s, sessionPerTab: false } });
    });
  }

  await reset();
} catch (e) {
  rec('PROBE-crashed', false, String(e?.stack ?? e));
} finally {
  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== task-card-read-probe @${BUILD}: ${results.length - failed.length}/${results.length} passed ===`);
  fs.writeFileSync(path.join(OUT, 'task-card-read-probe-results.json'), JSON.stringify(results, null, 2));
  await ctx.close().catch(() => {});
  process.exit(failed.length === 0 ? 0 : 1);
}
