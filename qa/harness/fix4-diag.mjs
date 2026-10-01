// fix4 诊断：用户报告 B 站视频页无字幕转笔记入口
// 复现三条路径：A 直接打开视频 / B 首页SPA跳转 / C 扩展重载后旧标签页(孤儿脚本)
import { spawn } from 'node:child_process';
import path from 'node:path';
import * as L from './lib.mjs';

const BVID = 'BV1fZap6CEw6'; // 用户实际观看的视频（超级厄尔尼诺·硅谷101播客）
const rec = L.makeRecorder('fix4diag');

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);

  // ---- A. 直接完整加载视频页（m3 同路径）----
  const p1 = await ctx.newPage();
  await p1.goto(`https://www.bilibili.com/video/${BVID}`, { timeout: 45000 });
  await p1.waitForTimeout(2500);
  const url1 = p1.url();
  const ball1 = await p1.getByTestId('ps-ball').count();
  const pill1 = await p1.getByTestId('ps-bili-pill').count();
  console.log('[A] final url =', url1);
  console.log('[A] ball =', ball1, ' pill =', pill1);
  // 展开 → header 按钮检查
  if (ball1 === 1) {
    await p1.getByTestId('ps-ball').click();
    await p1.waitForTimeout(800);
    const hdr = await p1.getByTestId('btn-bili-convert').count();
    console.log('[A] header bili-convert =', hdr);
    await L.shot(p1, 'fix4diag-A-direct.png');
  }

  // ---- B. 首页 SPA 跳转进视频（用户日常路径：搜索/推荐点进去）----
  const p2 = await ctx.newPage();
  await p2.goto('https://www.bilibili.com/', { timeout: 45000 });
  await p2.waitForTimeout(2500);
  // 站内真实跳转：点击第一个视频卡片（SPA 路由，无整页刷新）
  const navOk = await p2.evaluate((bvid) => {
    // 用站内路由跳转（history API，B站播放器 SPA 行为一致）
    const a = document.createElement('a');
    a.href = `/video/${bvid}`;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    return true;
  }, BVID).catch((e) => String(e));
  console.log('[B] spa nav =', navOk);
  await p2.waitForTimeout(3000); // 覆盖 800ms 轮询窗口
  const url2 = p2.url();
  const pill2 = await p2.getByTestId('ps-bili-pill').count();
  const ball2 = await p2.getByTestId('ps-ball').count();
  console.log('[B] final url =', url2, ' pill =', pill2, ' ball =', ball2);
  // 页面内脚本实况：content script 是否在跑、pageUrl 轮询是否工作
  const probe2 = await p2.evaluate(() => {
    const host = document.getElementById('__pagesquire_host__');
    return {
      hostExists: !!host,
      shadowChildren: host?.shadowRoot?.children.length ?? -1,
    };
  });
  console.log('[B] host probe =', JSON.stringify(probe2));
  await L.shot(p2, 'fix4diag-B-spa.png');

  // ---- C. 孤儿场景：面板开着时重载扩展 → 旧标签页状态 ----
  const p3 = await ctx.newPage();
  await p3.goto(`https://www.bilibili.com/video/${BVID}`, { timeout: 45000 });
  await p3.waitForTimeout(2500);
  await p3.getByTestId('ps-ball').click().catch(() => console.log('[C] no ball?'));
  await p3.waitForTimeout(800);
  const hdrBefore = await p3.getByTestId('btn-bili-convert').count();
  console.log('[C] header before reload =', hdrBefore);
  await ctx.newPage(); // 保持浏览器活动
  const extPage = await L.openExtPage(ctx, extId, 'options.html');
  await extPage.evaluate((id) => new Promise((resolve) => {
    chrome.developerPrivate.reload(id, { failQuietly: true }, () => resolve());
  }), extId);
  await p3.waitForTimeout(2000);
  // 孤儿面板还渲染吗？按钮还在吗？点击有反应吗？
  const panelAfter = await p3.getByTestId('ps-panel').count();
  const hdrAfter = await p3.getByTestId('btn-bili-convert').count();
  const pingAfter = await p3.evaluate(() => {
    try {
      void chrome.runtime.sendMessage({ type: 'sw.wake' });
      return 'send-ok(or-promise)';
    } catch (e) {
      return 'throws: ' + (e instanceof Error ? e.message : String(e)).slice(0, 60);
    }
  });
  console.log('[C] after ext reload: panel =', panelAfter, ' header btn =', hdrAfter, ' runtime =', pingAfter);
  await L.shot(p3, 'fix4diag-C-orphan.png');

  rec.record('diag-done', true, `A pill=${pill1} B pill=${pill2} C orphan hdr=${hdrAfter}`);
  rec.finish();
} finally {
  await ctx.close().catch(() => {});
  process.exit(0);
}
