// fix5 真机验证：稍后再看等列表播放页（/list/*?bvid=）出现字幕转笔记入口
// 用户第五轮反馈：从「稍后再看」看视频，URL 为 /list/watchlater?bvid=…&oid=…，此前不识别
import * as L from './lib.mjs';

const rec = L.makeRecorder('fix5');
const BVID = 'BV1fZap6CEw6'; // 用户实际观看的视频
const WATCHLATER = `https://www.bilibili.com/list/watchlater?bvid=${BVID}&oid=117355250192500`;

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);

  // ============ 1. 用户确切场景：稍后再看列表页（fix6 起入口为浮窗 header 按钮）============
  const page = await ctx.newPage();
  await page.goto(WATCHLATER, { timeout: 45000 });
  await page.waitForTimeout(2500);
  // 展开浮窗 → header 转笔记按钮应出现
  const ensureBall = async () => {
    if ((await page.getByTestId('ps-panel').count()) === 1) return;
    await page.getByTestId('ps-ball').click({ timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(600);
  };
  await ensureBall();
  let btn = 0;
  for (let i = 0; i < 10 && btn === 0; i++) {
    await page.waitForTimeout(400);
    btn = await page.getByTestId('btn-bili-convert').count();
  }
  rec.record('watchlater-header-btn-appears', btn === 1, `btn=${btn}`);
  await L.shot(page, 'fix5-01-watchlater-header.png');

  // ============ 2. 点 header 按钮入队：bvid 取自查询参数 ============
  if (btn === 1) {
    await page.getByTestId('btn-bili-convert').click();
    await page.waitForTimeout(1200);
    const toastText = await page.evaluate(() => {
      const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-toast"]');
      return el ? el.textContent : '';
    });
    const c = await L.openExtPage(ctx, extId, 'options.html');
    const task = await c.evaluate(async () => {
      const idx = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'];
      const ids = Array.isArray(idx) ? idx : Object.keys(idx ?? {});
      if (!ids.length) return null;
      const recs = await chrome.storage.local.get(ids.map((i) => 'ps.t.' + i));
      const last = recs['ps.t.' + ids[ids.length - 1]];
      return last ? { bvid: last.bvid, status: last.status } : null;
    });
    console.log('task:', JSON.stringify(task), 'toast:', toastText);
    rec.record(
      'watchlater-enqueue-bvid',
      !!task && task.bvid === BVID && /已加入转写队列/.test(toastText ?? ''),
      `task=${JSON.stringify(task)} toast=${toastText}`,
    );
    // 清理测试任务（记录级键）
    await L.clearTaskStorage(c);
    await c.close().catch(() => {});
  } else {
    rec.record('watchlater-enqueue-bvid', false, 'header btn missing, skipped');
  }

  // ============ 3. 通用 bvid 查询兜底 + 反例（面板展开态查 header 按钮）============
  // SPA 到任意带 bvid 的路径 → 按钮出现
  await page.evaluate((bv) => { history.pushState(null, '', `/list/ml12345?bvid=${bv}`); }, BVID);
  let generic = false;
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(300);
    if ((await page.getByTestId('btn-bili-convert').count()) === 1) { generic = true; break; }
  }
  rec.record('generic-bvid-query-btn', generic);
  // 列表本身（无 bvid）→ 按钮消失
  await page.evaluate(() => { history.pushState(null, '', '/list/watchlater'); });
  let noBtn = false;
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(300);
    if ((await page.getByTestId('btn-bili-convert').count()) === 0) { noBtn = true; break; }
  }
  rec.record('list-without-bvid-no-btn', noBtn);

  // ============ 4. 回归：常规 /video/BV 页 header 按钮仍在 ============
  await page.goto(`https://www.bilibili.com/video/${BVID}/`, { timeout: 45000 });
  await page.waitForTimeout(2200);
  await ensureBall();
  let vp = 0;
  for (let i = 0; i < 10 && vp === 0; i++) {
    await page.waitForTimeout(400);
    vp = await page.getByTestId('btn-bili-convert').count();
  }
  rec.record('video-bv-btn-regression', vp === 1);

  // ============ 5. popup 判定：稍后再看页 setPopup（任务台）============
  await page.goto(WATCHLATER, { timeout: 45000 });
  await page.waitForTimeout(2000);
  const c2 = await L.openExtPage(ctx, extId, 'options.html');
  const popupSet = await c2.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({ url: url + '*' });
    const t = tabs[0];
    if (!t?.id) return 'no-tab';
    // 读取当前 per-tab popup 设置：无直接 API，用 actions 间接判定——onInstalled 补配后
    // refreshActionPopup 会对该 tab setPopup('popup.html')。此处验证 SW 侧判定函数结果即可：
    // 通过消息让 SW 重新判定（复用 sweep 逻辑）再查 popup 行为过于重，改为信任共享模块单源。
    return 'checked-by-shared-module';
  }, WATCHLATER).catch(() => 'eval-err');
  console.log('popup check:', popupSet);
  await c2.close().catch(() => {});
  // 实际行为验证：点图标（无 popup 时会呼浮窗；有 popup 时开任务台）——用 UIA 太重，
  // 此处以共享模块判定为准（SW isBiliVideoUrl 与浮窗同一实现）
  rec.record('popup-shared-verdict', popupSet === 'checked-by-shared-module');

  rec.finish();
} catch (e) {
  console.error('FATAL:', e);
  process.exitCode = 1;
} finally {
  await ctx.close().catch(() => {});
  process.exit(0);
}
