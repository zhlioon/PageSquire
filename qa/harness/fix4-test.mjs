// fix4 真机验证：
// 1) 点外收起 pointerdown 即时响应（mouse.down 后 <150ms 收起，无需 mouseup）；右键不收起
// 2) B站胶囊常驻：面板展开时仍显示（pinned 贴面板下方），点胶囊不收起面板
// 3) URL 形态：av 号 / 番剧 ep / festival 页胶囊出现（SPA pushState）
// 4) 孤儿横幅：扩展重载后旧标签页面板顶部出现「请刷新」横幅
// 5) av 号端到端：入队后管线归一化回填 bvid（匿名环境预期失败于"无字幕"，但 bvid 已回填）
import { spawn } from 'node:child_process';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('fix4');
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);

  // 干净起点：收起浮窗（autoExpand 默认开，页面加载后面板可能已展开）
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async () => { await chrome.storage.local.set({ 'ps.ui': { floatingVisible: false } }); });
  await ctrl.close().catch(() => {});

  /** 统一回収起态（悬浮球），测试从球出发 */
  const ensureCollapsed = async (p) => {
    await p.waitForTimeout(600);
    if ((await p.getByTestId('ps-panel').count()) === 1) {
      await p.getByTestId('btn-collapse').click();
      await p.waitForTimeout(400);
    }
    if ((await p.getByTestId('ps-panel').count()) === 1) throw new Error('panel refuses to collapse');
  };

  // ============ 1+2. 本地页：收起即时性 + 右键不收起 + 面板内交互不收起 ============
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForTimeout(1500);
  await ensureCollapsed(page);
  // 本地页无胶囊（非 B 站）：确认胶囊不出现在普通页面
  rec.record('pill-absent-on-normal-page', (await page.getByTestId('ps-bili-pill').count()) === 0);

  // 1a. mouse.down（无 up）→ 面板立即消失
  await page.mouse.move(60, 300);
  const t0 = Date.now();
  await page.mouse.down();
  let collapsedMs = -1;
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(10);
    if ((await page.getByTestId('ps-panel').count()) === 0) { collapsedMs = Date.now() - t0; break; }
  }
  await page.mouse.up();
  rec.record('pointerdown-collapse-instant', collapsedMs >= 0 && collapsedMs < 150, `${collapsedMs}ms`);

  // 1b. 右键不收起
  await page.getByTestId('ps-ball').click();
  await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await page.mouse.move(60, 300);
  await page.mouse.down({ button: 'right' });
  await page.waitForTimeout(300);
  const stillOpenAfterRight = (await page.getByTestId('ps-panel').count()) === 1;
  await page.mouse.up({ button: 'right' });
  rec.record('right-click-keeps-open', stillOpenAfterRight);
  await L.shot(page, 'fix4-01-panel-open.png');

  // 1c. 面板内点击输入框不收起（回归）
  await page.locator('.ps-input').click();
  await page.waitForTimeout(250);
  rec.record('click-inside-keeps-open', (await page.getByTestId('ps-panel').count()) === 1);

  // ============ 4. 孤儿恢复：面板开着时重载扩展 → SW onInstalled 重新注入 → 僵尸面板被活面板替换 ============
  const rel = await ctx.newPage();
  await rel.goto(`edge://extensions/?id=${extId}`);
  await rel.waitForTimeout(800);
  await rel.evaluate((id) => new Promise((r) => chrome.developerPrivate.reload(id, { failQuietly: true }, () => r())), extId);
  await rel.close().catch(() => {});
  // 重新注入后面板应重新挂载且"活"（僵尸面板点击无反应；autoExpand 默认展开）
  let revived = false;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(500);
    if ((await page.getByTestId('ps-panel').count()) === 1) { revived = true; break; }
  }
  rec.record('orphan-panel-revived', revived);
  // 活性验证：点收起按钮有反应（僵尸 isolate 已死，事件处理器不会执行）
  let aliveCheck = false;
  if (revived) {
    await page.getByTestId('btn-collapse').click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(500);
    aliveCheck = (await page.getByTestId('ps-panel').count()) === 0;
    // 再从球展开回来，恢复正常态
    await page.getByTestId('ps-ball').click().catch(() => {});
    await page.waitForTimeout(500);
  }
  rec.record('orphan-panel-alive', aliveCheck);
  await L.shot(page, 'fix4-02-orphan-revived.png');

  // ============ 2b+3. B 站真实页：胶囊常驻 + URL 形态 ============
  const bili = await ctx.newPage();
  await bili.goto('https://www.bilibili.com/video/BV1fZap6CEw6/', { timeout: 45000 });
  await bili.waitForTimeout(2500);
  await ensureCollapsed(bili);
  // 面板收起态：胶囊存在（回归）
  rec.record('pill-visible-collapsed', (await bili.getByTestId('ps-bili-pill').count()) === 1);
  // 面板展开态：胶囊仍存在（pinned）
  await bili.getByTestId('ps-ball').click();
  await bili.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await bili.waitForTimeout(400);
  const pillOpen = (await bili.getByTestId('ps-bili-pill').count()) === 1;
  const pillClass = await bili.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('.bili-pill');
    return el ? el.className : '';
  });
  rec.record('pill-visible-while-panel-open', pillOpen && pillClass.includes('pinned'), `class="${pillClass}"`);
  // 点胶囊：面板不收起 + 入队成功提示
  await bili.getByTestId('ps-bili-pill').click();
  await bili.waitForTimeout(1200);
  const panelStill = (await bili.getByTestId('ps-panel').count()) === 1;
  const toastText = await bili.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-toast"]');
    return el ? el.textContent : '';
  });
  rec.record('pill-click-queues', panelStill && /已加入转写队列|入队失败|没有可用/.test(toastText), `toast="${toastText}" panelStill=${panelStill}`);
  await L.shot(bili, 'fix4-03-bili-panel-open-pill-pinned.png');

  // URL 形态：SPA pushState 到 av / bangumi / festival（页面不真实加载视频，仅验证胶囊显隐逻辑）
  const shapes = [
    ['av', '/video/av1709'],
    ['bangumi-ep', '/bangumi/play/ep100'],
    ['festival', '/festival/guigu101?bvid=BV1fZap6CEw6'],
  ];
  for (const [name, pathShape] of shapes) {
    await bili.evaluate((p) => { history.pushState(null, '', p); }, pathShape);
    let seen = false;
    for (let i = 0; i < 8; i++) {
      await bili.waitForTimeout(300);
      if ((await bili.getByTestId('ps-bili-pill').count()) === 1) { seen = true; break; }
    }
    rec.record(`pill-on-${name}-url`, seen);
  }
  // 非观看页（B站首页路径）→ 胶囊消失
  await bili.evaluate(() => { history.pushState(null, '', '/'); });
  let gone = false;
  for (let i = 0; i < 8; i++) {
    await bili.waitForTimeout(300);
    if ((await bili.getByTestId('ps-bili-pill').count()) === 0) { gone = true; break; }
  }
  rec.record('pill-hidden-on-home', gone);

  // ============ 5. av 号端到端：入队 → 归一化回填 bvid ============
  await bili.evaluate(() => { history.pushState(null, '', '/video/av1709?p=1'); });
  await bili.waitForTimeout(1200);
  // 面板此刻展开着；直接点胶囊入队
  await bili.getByTestId('ps-bili-pill').click();
  await bili.waitForTimeout(1500);
  const c2 = await L.openExtPage(ctx, extId, 'options.html');
  const taskState = await c2.evaluate(async () => {
    const tasks = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? {};
    const list = Object.values(tasks);
    const avTask = list.find((t) => t.aid === 1709) ?? list[list.length - 1];
    return avTask ? { aid: avTask.aid, bvid: avTask.bvid, status: avTask.status, error: (avTask.error ?? '').slice(0, 50) } : null;
  });
  console.log('av task:', JSON.stringify(taskState));
  // 管线应已把 bvid 归一化（BV1xx411c7qE）；匿名环境后续会失败于字幕获取，属预期
  rec.record(
    'av-task-normalized',
    !!taskState && taskState.aid === 1709 && /^BV[0-9A-Za-z]+$/.test(taskState.bvid ?? ''),
    JSON.stringify(taskState),
  );
  // 清理测试任务（避免污染后续回归）
  await c2.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.tasks': {}, 'ps.taskOrder': [] });
  });
  await c2.close().catch(() => {});

  rec.finish();
} catch (e) {
  console.error('FATAL:', e);
  process.exitCode = 1;
} finally {
  server.kill().catch?.(() => {});
  try { server.kill(); } catch { /* ignore */ }
  await ctx.close().catch(() => {});
  process.exit(0);
}
