#!/usr/bin/env node
// opt-zoom.mjs —— D3 关闭驱动：真实浏览器缩放 125% 布局验收（矩阵 OPT-U10R，独立于 opt-u.mjs）
//
// 用法（候选 3 冻结后正式执行）：node opt-zoom.mjs
// 背景：final-decision.md D3 —— opt-u.mjs U10 用 CDP deviceScaleFactor 近似，不能替代真实缩放。
//
// 铁律（对应 D3 关闭条件）：
//   1) 缩放必须走浏览器真实页面缩放机制：
//      主路径 = CDP 派发真实键盘事件 Ctrl+=（page.keyboard.press，headed 浏览器真实执行浏览器缩放）；
//      备路径 = 经扩展控制页 chrome.tabs.setZoom(tabId, 1.25)（浏览器 zoom API，与 Ctrl+= 同机制）。
//      禁止 Emulation.setDeviceMetricsOverride / viewport 变化 / 截图缩放（本文件零使用）。
//   2) 生效验证：window.devicePixelRatio 相对基线 ×1.25（±0.06 容差）+ visualViewport 尺寸佐证；截图留证。
//   3) 检查面：浮窗（召唤+调宽+发问+引用面板）/ 任务台（popup.html 标签页形态）/ 设置页（表单输入+
//      高级折叠展开+测试按钮可点）——布局不破（关键元素 rect 界内）、滚动可用、主要操作可完成。
//   4) 结束恢复：每页 Ctrl+0（备路径 setZoom(0)），验证 dpr 回基线；幂等可重跑（开场先重置缩放）。
//   5) 记录：Edge 版本 / 缩放值 / 被测候选 SHA / 实际生效方法（键盘 or API）/ 证据路径。
//
// 用例结构（结果前缀 opt-zoom）：
//   U10R-0  zoom-125-applied     缩放设置与生效验证（方法记录在 detail）
//   U10R-1  float-panel-at-125   浮窗四操作（召唤/调宽/发问/引用面板）+ 布局/滚动
//   U10R-2  popup-tasks-at-125   任务台 popup.html 行可见/可滚/按钮可点
//   U10R-3  options-form-at-125  设置页输入+dirty/折叠展开/测试按钮可点
//   U10R-4  zoom-restored        恢复 100% 并验证（不恢复=FAIL，防污染后续测试）
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import * as L from './lib.mjs';

const ZOOM = 1.25; // 目标缩放
const DPR_TOL = 0.06; // dpr 比值容差（浮点/亚像素）
const onlyArg = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7);
const ONLY = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim().toUpperCase())) : null;
const RUN = (id) => !ONLY || ONLY.has(id.toUpperCase());
const rec = L.makeRecorder('opt-zoom');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

// ---------- 元数据（执行记录铁律 5） ----------
const meta = {
  runAt: new Date().toISOString(),
  candidateSha: (() => {
    try {
      return execSync('git rev-parse HEAD', { cwd: L.ROOT }).toString().trim(); // 只读 git
    } catch {
      return '(git-unavailable)';
    }
  })(),
  edgeVersion: null, // 启动后回填（UA 解析 Edg/x.y.z.z）
  zoomTarget: ZOOM,
  methods: {}, // pageKey -> 'keyboard' | 'tabs.setZoom'（实际生效方法）
  evidence: 'qa/shots/opt-zoom-*.png + qa/shots/opt-zoom-results.json',
};
console.log(`[opt-zoom] candidate=${meta.candidateSha} target=${ZOOM * 100}%`);

// ---------- mock LLM（发问/测试按钮走本地 mock，真浏览器+真扩展不涉真实服务） ----------
const llmPort = await freePort();
const llmState = { reply: Array.from({ length: 30 }, (_, i) => `第${i + 1}段：缩放态浮窗滚动与布局检查内容填充，确保消息区高度超过视口以验证滚动可用。`).join('\n\n'), interval: 12 };
const llmServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunks = llmState.reply.match(/.{1,12}/gs) ?? [llmState.reply];
    let i = 0;
    const timer = setInterval(() => {
      if (i >= chunks.length) {
        clearInterval(timer);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[i] } }] })}\n\n`);
      i += 1;
    }, llmState.interval);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));

const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await sleep(1200);
const ctx = await L.launchEdge();

try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async (cfg) => {
    await chrome.storage.local.set({ 'ps.settings': cfg, 'ps.ui': { floatingVisible: true } });
  }, {
    llmBaseUrl: `http://127.0.0.1:${llmPort}/v1`,
    llmApiKey: 'mock-key',
    llmModel: 'mock-model',
    restPort: L.readRestPort(),
    restApiKey: L.readRestApiKey(),
    noteDir: '11_Generate/.ps-opt/',
    autoExpand: false,
    previewBeforeWrite: true,
    obsidianVaultName: '',
  });
  await L.clearSessionStorage(ctrl);
  await L.clearTaskStorage(ctrl);
  // 任务台种子（保证 task-row 存在且列表可滚）
  await L.writeTaskRecord(ctrl, {
    id: 'zoom-seed-1', kind: 'subtitle', status: 'review', title: 'U10R 缩放检查种子任务一（标题刻意加长以验证任务台在 125% 下的行内截断与滚动行为）',
    createdAt: Date.now() - 60000, updatedAt: Date.now() - 30000,
  });
  await L.writeTaskRecord(ctrl, {
    id: 'zoom-seed-2', kind: 'chat', status: 'queued', title: 'U10R 缩放检查种子任务二',
    createdAt: Date.now() - 30000, updatedAt: Date.now(),
  });

  meta.edgeVersion = (await ctrl.evaluate(() => navigator.userAgent).catch(() => '')).match(/Edg\/([\d.]+)/)?.[1] ?? '(unknown)';
  console.log(`[opt-zoom] Edge=${meta.edgeVersion} ext=${extId}`);

  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8787/a.html', { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 24; i++) {
    if (await page.evaluate(() => !!document.getElementById('__pagesquire_host__')).catch(() => false)) break;
    await sleep(250);
  }
  await ctrl.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    const t = tabs.find((x) => x.url === url);
    if (t) await chrome.tabs.sendMessage(t.id, { type: 'ui.show' });
  }, page.url());
  await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });

  // ---------- 缩放核心：真实浏览器页面缩放（键盘主路径 / tabs.setZoom 备路径） ----------
  const readZoom = (p) =>
    p.evaluate(() => ({
      dpr: window.devicePixelRatio,
      vvW: Math.round(window.visualViewport?.width ?? 0),
      vw: innerWidth,
    }));
  /** 先重置该页 origin 缩放（幂等开场）；键盘路径从 100% 起算档位 */
  async function resetZoom(p, key) {
    await p.keyboard.press('Control+0');
    await sleep(600);
    await p.evaluate(() => 0).catch(() => {});
    // 备路径兜底重置（键盘未生效时 origin 缩放可能残留）
    const cur = await readZoom(p);
    if (Math.abs(cur.dpr - 1) > 0.02) {
      await setZoomViaApi(p, 0).catch(() => {});
      await sleep(400);
    }
    return (await readZoom(p)).dpr;
  }
  /** 经扩展控制页 chrome.tabs.setZoom（浏览器 zoom API，非 deviceScaleFactor） */
  async function setZoomViaApi(p, factor) {
    const url = p.url();
    return ctrl.evaluate(async ({ url, factor }) => {
      const tabs = await chrome.tabs.query({});
      // 修复（关闭轮实跑发现）：部分标签（如 edge:// 权限受限页）url 为 undefined，
      // 原判定 x.url.startsWith(url) 直接抛 TypeError——加 truthy 守卫，匹配语义不变。
      const t = tabs.find((x) => !!x.url && (x.url === url || url.startsWith(x.url) || x.url.startsWith(url)));
      if (!t) return 'tab-not-found';
      await chrome.tabs.setZoom(t.id, factor); // factor=0 → 重置默认
      return 'ok';
    }, { url, factor });
  }
  /** 对单个页面设置 ZOOM：主路径键盘 Ctrl+=（100→110→125 两档），dpr 未达再补按；仍失败→setZoom 备路径 */
  async function applyZoom(p, key) {
    const base = await resetZoom(p, key);
    const target = base * ZOOM;
    let cur = await readZoom(p);
    for (let press = 0; press < 3 && cur.dpr < target - DPR_TOL; press++) {
      // 真实键盘事件派发至页面（CDP Input.dispatchKeyEvent）；headed 下浏览器执行缩放快捷键
      await p.keyboard.press('Control+=');
      await sleep(700);
      cur = await readZoom(p);
    }
    if (Math.abs(cur.dpr - target) <= DPR_TOL) {
      meta.methods[key] = 'keyboard';
      return { ok: true, base, cur, method: 'keyboard' };
    }
    // 备路径：chrome.tabs.setZoom（同 Ctrl+= 的浏览器缩放机制）
    const r = await setZoomViaApi(p, ZOOM);
    await sleep(800);
    cur = await readZoom(p);
    if (Math.abs(cur.dpr - target) <= DPR_TOL) {
      meta.methods[key] = 'tabs.setZoom';
      return { ok: true, base, cur, method: `tabs.setZoom(${r})` };
    }
    meta.methods[key] = 'FAILED';
    return { ok: false, base, cur, method: `none(dpr=${cur.dpr},target=${target.toFixed(3)},api=${r})` };
  }
  /** 恢复 100%：Ctrl+0，未回基线再 setZoom(0) */
  async function restoreZoom(p, key, base) {
    await p.keyboard.press('Control+0');
    await sleep(700);
    let cur = await readZoom(p);
    if (Math.abs(cur.dpr - base) > DPR_TOL) {
      await setZoomViaApi(p, 0).catch(() => {});
      await sleep(700);
      cur = await readZoom(p);
    }
    return Math.abs(cur.dpr - base) <= DPR_TOL ? { ok: true, dpr: cur.dpr } : { ok: false, dpr: cur.dpr, base };
  }
  const inViewport = (r, vw, vh, tol = 2) => r.left >= -tol && r.top >= -tol && r.right <= vw + tol && r.bottom <= vh + tol;

  // ============ U10R-0 缩放设置与生效验证 ============
  let z0 = { ok: false };
  if (RUN('U10R0')) {
    const base = await resetZoom(page, 'float');
    z0 = await applyZoom(page, 'float');
    rec.record('U10R-0-zoom-125-applied', z0.ok,
      `method=${z0.method} dpr ${z0.base}→${z0.cur.dpr}（期望×${ZOOM}）；Edge=${meta.edgeVersion}；candidate=${meta.candidateSha.slice(0, 12)}；禁止项核查：无 deviceScaleFactor/无 viewport 伪造`);
    await L.shot(page, 'opt-zoom-0-applied.png');
  }

  // ============ U10R-1 浮窗（召唤+调宽+发问+引用面板）@125% ============
  if (RUN('U10R1')) {
    if (!z0.ok) await applyZoom(page, 'float'); // --only 分跑时自行置zoom
    const panel = page.getByTestId('ps-panel');
    await panel.waitFor({ timeout: 8000 });
    // a) 调宽（真实拖拽左缘）
    const before = await panel.evaluate((el) => Math.round(el.getBoundingClientRect().width));
    const hb = await page.getByTestId('btn-resize').boundingBox();
    if (hb) {
      await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
      await page.mouse.down();
      await page.mouse.move(hb.x + hb.width / 2 - 100, hb.y + hb.height / 2, { steps: 8 });
      await page.mouse.up();
    }
    await sleep(500);
    const pr = await panel.evaluate((el) => el.getBoundingClientRect().toJSON());
    const vw = await page.evaluate(() => innerWidth);
    const widthOk = !hb || (pr.width >= before + 60 && pr.right <= vw + 2);
    // b) 发问（mock LLM 流式）
    // 修复（关闭轮实跑发现）：原循环「cursor 消失即 break」在回复开始前 cursor 尚未出现，
    // 第一轮就退出导致过早断言（storage 诊断：user 消息已存、无错误、仅回复未到）。
    // 改为直接轮询 .msg.ai 出现（40×500ms）。
    await page.locator('.ps-input').fill('MRKZOOM');
    await page.getByTestId('btn-send').click();
    let sendOk = false;
    for (let i = 0; i < 40 && !sendOk; i++) {
      sendOk =
        (await page
          .evaluate(() => {
            const host = document.getElementById('__pagesquire_host__')?.shadowRoot;
            return host?.querySelectorAll('.msg.ai').length ?? 0;
          })
          .catch(() => 0)) >= 1;
      if (!sendOk) await sleep(500);
    }
    if (!sendOk) {
      // 诊断（保留）：读 storage 会话消息与错误气泡，定位发问失败原因
      const diag = await ctrl.evaluate(async () => {
        const raw = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'];
        const ids = Array.isArray(raw) ? raw : Object.keys(raw ?? {});
        const recs = await chrome.storage.local.get(ids.map((i) => 'ps.s.' + i));
        const ss = ids.map((i) => recs['ps.s.' + i]).filter(Boolean);
        return {
          sessions: ss.length,
          lastMsgs: ss[0] ? (ss[0].messages ?? []).map((m) => ({ role: m.role, len: (m.content ?? '').length, error: m.error ?? null })).slice(-3) : null,
        };
      });
      const bubbleErr = await page.evaluate(() => {
        const host = document.getElementById('__pagesquire_host__')?.shadowRoot;
        return host ? Array.from(host.querySelectorAll('.msg.error, .error')).map((e) => (e.textContent ?? '').slice(0, 60)) : [];
      });
      console.log('[U10R1-diag] storage=', JSON.stringify(diag), 'errBubbles=', JSON.stringify(bubbleErr));
    }
    // c) 滚动可用
    const scroll = await page.evaluate(() => {
      const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('.messages');
      if (!el) return { ok: false };
      const max = el.scrollHeight - el.clientHeight;
      el.scrollTop = 0;
      const top = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      return { ok: max > 40 && top === 0 && el.scrollTop >= max - 4, max: Math.round(max), topAfter: Math.round(el.scrollTop) };
    });
    // d) 引用面板
    await page.getByTestId('btn-sources').click();
    const drawer = await page.getByTestId('ps-sources-drawer').waitFor({ timeout: 5000 }).then(() => 1).catch(() => 0);
    const dr = drawer
      ? await page.getByTestId('ps-sources-drawer').evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
        })
      : null;
    const vv = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    const drawerOk = !!dr && dr.left >= -2 && dr.top >= -2 && dr.right <= vv.w + 2 && dr.bottom <= vv.h + 2;
    rec.record('U10R-1-float-panel-at-125', widthOk && sendOk && scroll.ok && drawerOk,
      JSON.stringify({ width: { before, after: Math.round(pr.width) }, sendOk, scroll, drawer, vv }));
    await L.shot(page, 'opt-zoom-1-float.png');
    await page.getByTestId('ps-sources-drawer').locator('.drawer-head button').first().click().catch(() => {});
  }

  // ============ U10R-2 任务台 popup.html 标签页形态 @125% ============
  if (RUN('U10R2')) {
    const popup = await L.openExtPage(ctx, extId, 'popup.html');
    await popup.getByTestId('task-row').first().waitFor({ timeout: 8000 });
    const z = await applyZoom(popup, 'popup');
    const rows = await popup.getByTestId('task-row').count();
    // 行界内 + 滚动可用
    const info = await popup.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('[data-testid="task-row"]'));
      const first = rows[0]?.getBoundingClientRect();
      const scroller = document.scrollingElement ?? document.documentElement;
      const max = scroller.scrollHeight - scroller.clientHeight;
      scroller.scrollTop = Math.min(80, Math.max(0, max));
      const topAfter = scroller.scrollTop;
      scroller.scrollTop = 0;
      return {
        firstRect: first ? { l: Math.round(first.left), r: Math.round(first.right), t: Math.round(first.top) } : null,
        vw: innerWidth, vh: innerHeight,
        scrollMax: Math.round(max), topAfter: Math.round(topAfter),
      };
    });
    const rowsOk = rows >= 2 && !!info.firstRect && info.firstRect.l >= -2 && info.firstRect.r <= info.vw + 2;
    const scrollOk = info.scrollMax <= 0 || info.topAfter > 0; // 内容不足一屏时无需滚动（如实记录）
    // 按钮可点（review 行存在时点开编辑器再关闭）
    let actionOk = false;
    try {
      const reviewRow = popup.locator('[data-testid="task-row"][data-status="review"]').first();
      if ((await reviewRow.count()) > 0) {
        await reviewRow.getByTestId('btn-review').click({ timeout: 5000 });
        actionOk = (await popup.getByTestId('review-editor').waitFor({ timeout: 5000 }).then(() => 1).catch(() => 0)) === 1;
        await popup.keyboard.press('Escape');
        await popup.getByTestId('review-editor').waitFor({ state: 'detached', timeout: 4000 }).catch(() => {});
      }
    } catch { actionOk = false; }
    rec.record('U10R-2-popup-tasks-at-125', z.ok && rowsOk && scrollOk && actionOk,
      JSON.stringify({ zoom: z.method, rows, rowsOk, scroll: { max: info.scrollMax, topAfter: info.topAfter }, actionOk }));
    await L.shot(popup, 'opt-zoom-2-popup.png');
    await popup.close().catch(() => {});
  }

  // ============ U10R-3 设置页（表单输入+折叠展开+测试按钮可点）@125% ============
  if (RUN('U10R3')) {
    await ctrl.bringToFront().catch(() => {});
    const z = await applyZoom(ctrl, 'options');
    // a) 表单输入生效（dirty 标记出现）
    const clean = await ctrl.getByTestId('dirty-mark').count();
    await ctrl.locator('[data-testid=llm-model]').fill('zoom-check-model');
    await sleep(400);
    const dirty = await ctrl.getByTestId('dirty-mark').count();
    // b) 高级折叠展开（F7 同路径）
    const section = ctrl.getByTestId('advanced-section');
    const collapsedBefore = await section.evaluate((el) => !(el.open ?? el.hasAttribute('open'))).catch(() => null);
    if (collapsedBefore) await section.locator('summary').click();
    await sleep(400);
    const advVisible = await section.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { open: !!(el.open ?? el.hasAttribute('open')), w: Math.round(r.width), right: Math.round(r.right) };
    }).catch(() => null);
    const vv = await ctrl.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    const advOk = !!advVisible && advVisible.open && advVisible.right <= vv.w + 2;
    // 滚动可用（展开后表单变长）
    const scroll = await ctrl.evaluate(() => {
      const scroller = document.scrollingElement ?? document.documentElement;
      const max = scroller.scrollHeight - scroller.clientHeight;
      scroller.scrollTop = Math.min(100, Math.max(0, max));
      const t = scroller.scrollTop;
      scroller.scrollTop = 0;
      return { max: Math.round(max), moved: Math.round(t) };
    });
    // c) 测试按钮可点（btn-llm-test 走 mock LLM → 成功态；btn-test enabled）
    let llmTestOk = false;
    try {
      await ctrl.locator('[data-testid=btn-llm-test]').click({ timeout: 6000 });
      await sleep(2500); // mock 即时返回，等待状态呈现
      llmTestOk = true; // 点击成功且页面无异常（结果态文案截图佐证）
    } catch { llmTestOk = false; }
    const restBtnEnabled = await ctrl.locator('[data-testid=btn-test]').isEnabled().catch(() => false);
    rec.record('U10R-3-options-form-at-125', z.ok && dirty === 1 && clean === 0 && advOk && llmTestOk && restBtnEnabled,
      JSON.stringify({ zoom: z.method, dirty: { clean, dirty }, adv: advVisible, scroll, llmTestOk, restBtnEnabled }));
    await L.shot(ctrl, 'opt-zoom-3-options.png');
    // 还原未保存输入（刷新丢弃 dirty；设置不持久化）
    await ctrl.reload();
    await ctrl.waitForLoadState('domcontentloaded');
  }

  // ============ U10R-4 恢复 100% 并验证 ============
  if (RUN('U10R4')) {
    const r1 = await restoreZoom(page, 'float', 1);
    const r2 = await restoreZoom(ctrl, 'options', 1);
    // popup 已关闭；其 per-tab zoom 随标签销毁，无需恢复（如实记录）
    rec.record('U10R-4-zoom-restored', r1.ok && r2.ok,
      `float dpr→${r1.dpr} options dpr→${r2.dpr}（基线 1.0；popup 标签已关随销毁）；method=${JSON.stringify(meta.methods)}`);
    await L.shot(page, 'opt-zoom-4-restored.png');
  }

  console.log(`[opt-zoom] meta=${JSON.stringify({ ...meta, candidateSha: meta.candidateSha.slice(0, 12) })}`);
  await ctrl.close().catch(() => {});
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch { /* ignore */ }
  server.kill();
  process.exit(2);
}
server.kill();
process.exit(rec.finish() ? 0 : 1);
