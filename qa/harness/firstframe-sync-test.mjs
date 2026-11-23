// 首帧隐藏 + 镜像缓存化验证（分支 codex/ball-firstframe-sync，被测构建 dist-migration）。
// 改动1 首帧隐藏：新标签页（镜像无 ballA 锚点）首帧 return null，等挂载 effect 读回全局记忆
//  （ps.ui.ballPos 锚点）或默认位后一次性出现在正确位置——消除「先右下默认位→跳到记忆位」闪跳。
//  同标签页刷新（镜像有 ballA）路径不变：首帧立即渲染零闪现。异常兜底：存储故障也置就绪。
// 改动2 镜像缓存化：storage.onChanged 收到其他标签页球位更新时实时跟随 + 回写本页镜像 ballA，
//  镜像从独立记忆源降级为全局记忆的本地即时缓存，刷新不再回跳到本页旧值。
// 用例：
//  F1 新标签页无全局记忆：球首次可见即默认右下角且稳定；host 已出现而球未出现的早期窗口存在
//  F2 新标签页有全局记忆：球落位记忆位 (200,150)，从未绘出右下默认位
//  F3 同标签页刷新零闪现回归：拖到 (700,600) → F5 → 球即刻在该位置渲染，镜像 ballA 存在
//  F4 AB 联动刷新一致（核心）：B 拖球 → A 实时跟随 + A 镜像 ballA==全局锚点 → A F5 不回跳
//  F5 面板刷新首帧回归：镜像 v=1 + ballA → F5 → 面板首帧即渲染（不被 anchorReady 延迟）
//  F6 autoExpand 新标签页（观察项）：面板出现，记录是否「先球后面板」两段式
//  F7 异常兜底（代码级）：挂载 effect finally 无条件 setAnchorReady(true)
// 探针（document_start 注入，reload 后随新文档重置）：
//  - 10ms 轮询采样环形缓冲：t / host(存在) / hostPos(host 行内 left/top=已落位坐标，不含动画)
//    / ball{x,y}(getBoundingClientRect，含 ps-arrive 入场动画 translateY) / panel{x,y}
//  - rAF 帧号统计（对齐 flash-test）+ 每帧位置记录
// 断言口径（动画/绘制感知）：
//  - 「首次可见位置」取落位值（入场动画 200ms 结束后的 settled 位置，±2）；入场动画期间的
//    y 偏移（translateY 5→0）属预期视觉，不算位置跳动；
//  - 「从未出现在默认位」按绘制语义判定：球在默认位的 DOM 记录只允许出现在「host 仍停在
//    默认位的 commit→rAF 窗口」（同帧内被 preact 的 rAF effect flush 修正、先于 paint），
//    表现为 ≤2 个采样刻（<25ms）且之后不再出现——旧实现（首帧立即渲染）会连续多帧停在
//    默认位直到异步读回（几十至上百 ms）。
import fs from 'node:fs';
import path from 'node:path';
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, ROOT } from './lib.mjs';

const rec = makeRecorder('firstframe-sync');
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;
const vw0 = 1280, vh0 = 900;
const DEF_X = vw0 - 36 - 27; // defaultBallPos: vw-LAUNCHER_W-27 = 1217
const DEF_Y = vh0 - 36 - 29; // vh-LAUNCHER_H-29 = 835

const ctx = await launchEdge(); // 视口 1280×900
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // 每用例整表重置 ps.ui（互不污染）；ps.settings 只合并 autoExpand
  const seed = async (ui, autoExpand = false) => {
    await ctrl.evaluate(
      async ({ u, ae }) => {
        const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
        await chrome.storage.local.set({ 'ps.ui': u, 'ps.settings': { ...cur, autoExpand: ae } });
      },
      { u: { floatingVisible: false, ...ui }, ae: autoExpand },
    );
  };
  const readUi = () => ctrl.evaluate(async () => (await chrome.storage.local.get('ps.ui'))['ps.ui']);

  /** 10ms 轮询采样 + rAF 帧号/位置探针 */
  const armProbe = (page) =>
    page.addInitScript(() => {
      const W = (window.__ff = { samples: [], frames: 0, hostFirst: null, ballFirst: null, panelFirst: null, rafPos: [] });
      const read = () => {
        const host = document.getElementById('__pagesquire_host__');
        let ball = null, panel = null, hostPos = null;
        if (host) {
          hostPos = { x: parseFloat(host.style.left), y: parseFloat(host.style.top) };
          const sr = host.shadowRoot;
          if (sr) {
            const b = sr.querySelector('[data-testid="ps-ball"]');
            if (b) { const r = b.getBoundingClientRect(); ball = { x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10 }; }
            const p = sr.querySelector('[data-testid="ps-panel"]');
            if (p) { const r = p.getBoundingClientRect(); panel = { x: Math.round(r.left), y: Math.round(r.top) }; }
          }
        }
        return { t: Math.round(performance.now()), host: !!host, hostPos, ball, panel };
      };
      setInterval(() => { W.samples.push(read()); if (W.samples.length > 1200) W.samples.shift(); }, 10);
      const raf = () => {
        W.frames++;
        const s = read();
        if (W.hostFirst === null && s.host) W.hostFirst = W.frames;
        if (s.ball && W.ballFirst === null) W.ballFirst = W.frames;
        if (s.panel && W.panelFirst === null) W.panelFirst = W.frames;
        W.rafPos.push({ f: W.frames, t: s.t, ball: s.ball, panel: s.panel });
        if (W.rafPos.length > 900) W.rafPos.shift();
        requestAnimationFrame(raf);
      };
      requestAnimationFrame(raf);
    });
  const readProbe = (page) => page.evaluate(() => window.__ff);
  /** 探针分析 */
  const analyze = (p) => {
    const s = p?.samples ?? [];
    const firstHost = s.find((x) => x.host) ?? null;
    const firstBall = s.find((x) => x.ball) ?? null;
    const firstPanel = s.find((x) => x.panel) ?? null;
    const lastBall = [...s].reverse().find((x) => x.ball) ?? null;
    return { firstHost, firstBall, firstPanel, lastBall, n: s.length };
  };
  /** 落位位置：球首次出现 ANIM_MS 之后的采样（入场动画结束），取首个 */
  const ANIM_MS = 260;
  const settledBall = (p, fb) => {
    const s = (p?.samples ?? []).find((x) => x.ball && x.t >= fb.t + ANIM_MS);
    return s ?? null;
  };
  /** 默认位记录：球 x 贴近 DEF_X（记忆位在本用例远离右缘，x 即充分判别） */
  const defaultTicks = (p, fb) =>
    (p?.samples ?? []).filter((x) => x.ball && near(x.ball.x, DEF_X, 4) && x.t >= fb.t - 5);

  /** 新标签页（sessionStorage 独立 = 无镜像干净标签页）打开 example.com */
  const newPage = async () => {
    const page = await ctx.newPage();
    armProbe(page);
    await page.bringToFront();
    await page.setViewportSize({ width: vw0, height: vh0 });
    await page.goto('https://example.com/', { waitUntil: 'load' });
    return page;
  };
  /** 等球可见（轮询 DOM，探针语义） */
  const waitBallSeen = async (page, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await page.evaluate(() => {
        const h = document.getElementById('__pagesquire_host__');
        return !!h?.shadowRoot?.querySelector('[data-testid="ps-ball"]');
      })) return true;
      await page.waitForTimeout(50);
    }
    return false;
  };
  /** 真实鼠标拖球到目标左上角 (tx,ty)（对齐 ball-anchor-test） */
  const dragBallTo = async (page, tx, ty) => {
    const box = await page.getByTestId('ps-ball').boundingBox();
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(cx + ((tx + box.width / 2 - cx) * i) / 10, cy + ((ty + box.height / 2 - cy) * i) / 10);
      await page.waitForTimeout(15);
    }
    await page.mouse.up();
    await page.waitForTimeout(600); // setUiState（异步）+ 镜像落盘
  };
  const mirror = (page) =>
    page.evaluate(() => {
      try {
        return JSON.parse(sessionStorage.getItem('__pagesquire_ui__') ?? 'null');
      } catch {
        return null;
      }
    });

  // ---------- F1. 新标签页无全局记忆：默认右下角一次性出现 ----------
  await seed({});
  const p1 = await newPage();
  const seen1 = await waitBallSeen(p1);
  await p1.waitForTimeout(2000); // 采样 2 秒验证稳定不跳
  const pr1 = await readProbe(p1);
  const a1 = analyze(pr1);
  const fb1 = a1.firstBall;
  const st1 = settledBall(pr1, fb1 ?? { t: 0 });
  const late1 = pr1.samples.filter((x) => x.ball && x.t >= (fb1?.t ?? 0) + ANIM_MS);
  const stable1 = late1.length > 0 && late1.every((x) => near(x.ball.x, st1?.ball?.x ?? -99) && near(x.ball.y, st1?.ball?.y ?? -99));
  const atDefault1 = !!st1 && near(st1.ball.x, DEF_X, 2) && near(st1.ball.y, DEF_Y, 2);
  const gap1 = fb1 && a1.firstHost ? fb1.t - a1.firstHost.t : -1;
  const hostNoBall1 = pr1.samples.filter((x) => x.host && !x.ball && !x.panel).length;
  const earlyWindow1 = !!fb1 && fb1.t > 0 && (gap1 >= 10 || hostNoBall1 >= 1);
  rec.record('F1-newtab-no-memory-default-once',
    seen1 && atDefault1 && stable1 && earlyWindow1,
    `落位位置(${st1?.ball?.x},${st1?.ball?.y}) 期望(${DEF_X},${DEF_Y})±2；动画后采样${late1.length}个位置不变=${stable1}；host出现t=${a1.firstHost?.t}ms 球出现t=${fb1?.t}ms 间隔=${gap1}ms host已现而球未见采样数=${hostNoBall1} frames=${pr1.frames} ballFirst帧=${pr1.ballFirst}；首个球采样(${fb1?.ball?.x},${fb1?.ball?.y})（入场动画 translateY 中）`);
  await shot(p1, 'firstframe-01-F1.png');
  await p1.close();

  // ---------- F2. 新标签页有全局记忆：落位记忆位，从未绘出默认位 ----------
  await seed({ ballPos: { ax: 200, axEdge: 'l', ay: 150, ayEdge: 't' } });
  const p2 = await newPage();
  const seen2 = await waitBallSeen(p2);
  await p2.waitForTimeout(1200);
  const pr2 = await readProbe(p2);
  const a2 = analyze(pr2);
  const fb2 = a2.firstBall;
  const st2 = settledBall(pr2, fb2 ?? { t: 0 });
  const atMem2 = !!st2 && near(st2.ball.x, 200, 2) && near(st2.ball.y, 150, 2);
  // 默认位记录只允许 commit→rAF 亚帧瞬态（host 仍停默认位、≤2 刻、<25ms、之后不再出现）
  const dts2 = defaultTicks(pr2, fb2 ?? { t: 0 });
  const transientSpan2 = dts2.length ? dts2[dts2.length - 1].t - dts2[0].t : 0;
  const transientHostDefault2 = dts2.every((x) => near(x.hostPos?.x ?? -99, DEF_X, 2));
  const noDefaultAfter2 = !pr2.samples.some((x) => x.ball && near(x.ball.x, DEF_X, 4) && x.t > (fb2?.t ?? 0) + 25);
  const noDefault2 = dts2.length === 0 || (dts2.length <= 2 && transientSpan2 < 25 && transientHostDefault2 && noDefaultAfter2);
  rec.record('F2-newtab-with-memory-at-mem-pos',
    seen2 && atMem2 && noDefault2,
    `落位位置(${st2?.ball?.x},${st2?.ball?.y}) 期望(200,150)±2；默认位(x≈${DEF_X})采样记录=${dts2.length}个 跨度=${transientSpan2}ms 均处host默认位=${transientHostDefault2} 25ms后无默认位=${noDefaultAfter2}（亚帧瞬态=commit→rAF 窗口、同帧先于 paint 修正；旧实现会连续多帧停默认位）；球出现t=${fb2?.t}ms host出现t=${a2.firstHost?.t}ms frames=${pr2.frames}`);
  await shot(p2, 'firstframe-02-F2.png');
  await p2.close();

  // ---------- F3. 同标签页刷新零闪现回归：镜像有 ballA → 球即刻在拖后位置渲染 ----------
  await seed({});
  const p3 = await newPage();
  await waitBallSeen(p3);
  await dragBallTo(p3, 700, 600);
  const mir3 = await mirror(p3);
  await p3.reload({ waitUntil: 'load' }); // addInitScript 对 reload 仍生效，探针随新文档重置
  const seen3 = await waitBallSeen(p3);
  await p3.waitForTimeout(900);
  const pr3 = await readProbe(p3);
  const a3 = analyze(pr3);
  const fb3 = a3.firstBall;
  const st3 = settledBall(pr3, fb3 ?? { t: 0 });
  const gap3 = fb3 && a3.firstHost ? fb3.t - a3.firstHost.t : -1;
  const mir3b = await mirror(p3);
  // 即刻性：球与 host 同拍出现（镜像命中 → anchorReady 首帧即渲染）+ 首个采样已在目标位
  // （y 含入场动画上浮 ≤5px）+ host 落位即 (700,600)
  const instant3 = gap3 <= 10 && !!fb3 && near(fb3.ball.x, 700, 2) && fb3.ball.y >= 598 && fb3.ball.y <= 606;
  const settled3 = !!st3 && near(st3.ball.x, 700, 2) && near(st3.ball.y, 600, 2);
  const hostAt3 = !!fb3 && near(fb3.hostPos?.x ?? -99, 700, 2) && near(fb3.hostPos?.y ?? -99, 600, 2);
  rec.record('F3-refresh-zero-flash',
    seen3 && !!mir3?.ballA && instant3 && settled3 && hostAt3 && !!mir3b?.ballA,
    `拖后镜像ballA=${JSON.stringify(mir3?.ballA)}；F5后 host出现t=${a3.firstHost?.t}ms 球出现t=${fb3?.t}ms 间隔=${gap3}ms(同拍=${gap3 <= 10})；首个球采样(${fb3?.ball?.x},${fb3?.ball?.y}) host落位(${fb3?.hostPos?.x},${fb3?.hostPos?.y})；落位(${st3?.ball?.x},${st3?.ball?.y}) 期望(700,600)±2；frames=${pr3.frames} ballFirst帧=${pr3.ballFirst}`);
  await shot(p3, 'firstframe-03-F3.png');
  await p3.close();

  // ---------- F4. AB 联动刷新一致（核心） ----------
  await seed({});
  const pa = await newPage();
  const pb = await newPage();
  await waitBallSeen(pa);
  await waitBallSeen(pb);
  // A 先拖出自己的旧位置 (300,250)（A 镜像 ballA=anchor(300,250)——旧缺陷的回跳目标）
  await pa.bringToFront();
  await dragBallTo(pa, 300, 250);
  const aOld = await mirror(pa);
  // B 拖到 (900,500) → 落盘全局锚点；A 实时跟随 + 回写镜像
  await pb.bringToFront();
  await dragBallTo(pb, 900, 500);
  await pb.waitForTimeout(800); // storage 事件传播到 A
  const ui4 = await readUi();
  const aFollow = await pa.evaluate(() => {
    const b = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-ball"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top) };
  });
  const aMir4 = await mirror(pa);
  const anchorEq =
    !!aMir4?.ballA && !!ui4?.ballPos &&
    aMir4.ballA.ax === ui4.ballPos.ax && aMir4.ballA.axEdge === ui4.ballPos.axEdge &&
    aMir4.ballA.ay === ui4.ballPos.ay && aMir4.ballA.ayEdge === ui4.ballPos.ayEdge;
  // A F5：球仍在 B 拖的位置（不回跳 (300,250)）
  await pa.bringToFront();
  await pa.reload({ waitUntil: 'load' });
  const seen4 = await waitBallSeen(pa);
  await pa.waitForTimeout(900);
  const pr4 = await readProbe(pa);
  const fb4 = analyze(pr4).firstBall;
  const st4 = settledBall(pr4, fb4 ?? { t: 0 });
  const atB = !!st4 && near(st4.ball.x, 900, 2) && near(st4.ball.y, 500, 2);
  const backJump4 = (pr4.samples ?? []).some((x) => x.ball && near(x.ball.x, 300, 6) && near(x.ball.y, 250, 6));
  const hostAtB4 = !!fb4 && near(fb4.hostPos?.x ?? -99, 900, 2) && near(fb4.hostPos?.y ?? -99, 500, 2);
  const followOk = !!aFollow && near(aFollow.x, 900, 2) && near(aFollow.y, 500, 2);
  rec.record('F4-ab-sync-refresh-consistent',
    followOk && anchorEq && seen4 && atB && !backJump4 && hostAtB4,
    `A拖前旧镜像ballA=${JSON.stringify(aOld?.ballA)}；B拖(900,500)后 全局ballPos=${JSON.stringify(ui4?.ballPos)} A实时跟随(${aFollow?.x},${aFollow?.y}) A镜像ballA=${JSON.stringify(aMir4?.ballA)} 镜像==全局=${anchorEq}；A F5后 host落位(${fb4?.hostPos?.x},${fb4?.hostPos?.y}) 落位球(${st4?.ball?.x},${st4?.ball?.y}) 在B位=${atB} 回跳旧位(300,250)记录=${backJump4}`);
  await shot(pa, 'firstframe-04-F4-tabA-refresh.png');
  await pa.close();
  await pb.close();

  // ---------- F5. 面板刷新首帧回归：镜像 v=1 + ballA → 面板首帧即渲染 ----------
  await seed({});
  const p5 = await newPage();
  await waitBallSeen(p5);
  await p5.getByTestId('ps-ball').click();
  await p5.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p5.waitForTimeout(400);
  const mir5 = await mirror(p5);
  await p5.reload({ waitUntil: 'load' });
  await p5.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p5.waitForTimeout(800);
  const pr5 = await readProbe(p5);
  const a5 = analyze(pr5);
  const gap5 = a5.firstPanel && a5.firstHost ? a5.firstPanel.t - a5.firstHost.t : null;
  const panelNow5 = await p5.getByTestId('ps-panel').count();
  const panelPos5 = a5.firstPanel?.panel;
  const panelSeen5 = !!a5.firstPanel;
  const ballSeen5 = !!a5.firstBall;
  rec.record('F5-panel-refresh-first-frame',
    panelSeen5 && !ballSeen5 && pr5.panelFirst !== null && panelNow5 === 1 && gap5 !== null && gap5 <= 60,
    `镜像(v=${mir5?.v}, ballA=${JSON.stringify(mir5?.ballA)})；F5后 panelSeen=${panelSeen5} ballSeen=${ballSeen5} panelFirst帧=${pr5.panelFirst} panelNow=${panelNow5}；host出现t=${a5.firstHost?.t}ms 面板出现t=${a5.firstPanel?.t}ms 间隔=${gap5}ms（≤60=首帧渲染未被延迟）面板首采样(${panelPos5?.x},${panelPos5?.y})`);
  await shot(p5, 'firstframe-05-F5.png');
  await p5.close();

  // ---------- F6. autoExpand 新标签页（观察项，不阻塞） ----------
  await seed({ ballPos: { ax: 200, axEdge: 'l', ay: 150, ayEdge: 't' } }, true);
  const p6 = await newPage();
  let panel6 = false;
  try {
    await p6.getByTestId('ps-panel').waitFor({ timeout: 6000 });
    panel6 = true;
  } catch { /* 未出现 */ }
  await p6.waitForTimeout(600);
  const pr6 = await readProbe(p6);
  const a6 = analyze(pr6);
  const ballSeen6 = !!a6.firstBall;
  const panelSeen6 = !!a6.firstPanel;
  const twoStage6 = ballSeen6 && panelSeen6; // 先见球后面板=两段式
  rec.record('F6-autoexpand-newtab-observe(OBS)',
    panel6,
    `面板出现=${panel6}；ballSeen=${ballSeen6} panelSeen=${panelSeen6} → 两段式(先球后面板)=${twoStage6}（期望 false）panelFirst帧=${pr6.panelFirst} ballFirst帧=${pr6.ballFirst}；观察项不阻塞`);
  await shot(p6, 'firstframe-06-F6.png');
  await p6.close();

  await ctrl.close();
} finally {
  await ctx.close();
}

// ---------- F7. 异常兜底（代码级确认：挂载 effect finally 无条件 setAnchorReady(true)） ----------
const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'content', 'App.tsx'), 'utf8');
// 定位挂载 effect（含 migrateMirrorSid 的那个）→ 其 try 对应的 finally 块（到 IIFE 收尾 `})();` 前）
const i0 = appSrc.indexOf('migrateMirrorSid();');
const iF = appSrc.indexOf('finally {', i0);
const iEnd = appSrc.indexOf('})();', iF);
const finBody = i0 >= 0 && iF > i0 && iEnd > iF ? appSrc.slice(iF, iEnd) : '';
const hasSetReady = /setAnchorReady\(true\)/.test(finBody);
const hasDefaultFallback = /ballAnchorRef\.current == null[\s\S]*?toBallAnchor\(defaultBallPos\(\)\)/.test(finBody);
const unconditional = hasSetReady && !/if\s*\([^)]*\)\s*\{?\s*setAnchorReady/.test(finBody);
rec.record('F7-code-finally-setready',
  !!finBody && hasSetReady && hasDefaultFallback && unconditional,
  `挂载 effect finally 块定位=${!!finBody}；setAnchorReady(true)在finally=${hasSetReady} 无if包裹=${unconditional} 默认位兜底=${hasDefaultFallback}；finally原文: ${finBody.trim().replace(/\s+/g, ' ').slice(0, 200)}`);

process.exit(rec.finish() ? 0 : 1);
