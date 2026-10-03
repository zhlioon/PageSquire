// opt-u.mjs —— 五项优化验收 · UI 阅读组骨架（矩阵 OPT-U1..U10，test-matrix.md §4）
//
// 状态：骨架（阶段三 testid 未定）。冻结后按主 Agent 通知的 testid 补全断言：
//   - 浮窗调宽：宽度档位/拖拽手柄 testid 待定；持久化字段（ps.ui.*）待定
//   - 顶部收纳：btn-history/btn-tasks/btn-settings 收进「⋯」菜单（testid 保留，先开菜单再点）
//   - 操作栏常显+复制：常显=不依赖 hover；复制按钮 testid 待定
//   - 不强制滚动：scrollTop 行为断言（平台坑：CDP 合成滚轮 preventDefault 无效，断言效果不断言事件）
//   - Markdown 表格：renderMarkdown 支持 GFM 表格 + 转义安全（可先注入种子消息验证渲染器）
// 用法：node opt-u.mjs [--only=U1,U2] （--live 与 mock 同构：UI 用例不依赖 LLM 端点，仅种子消息来源不同）
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import * as L from './lib.mjs';

const LIVE = process.argv.includes('--live'); // UI 组对端点不敏感，保留开关仅为结构一致
const onlyArg = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7);
const ONLY = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim().toUpperCase())) : null;
const RUN = (id) => !ONLY || ONLY.has(id.toUpperCase());
const rec = L.makeRecorder('opt-u');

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
// mock LLM：可控输出（表格 Markdown / 长文），供 U5/U6/U7 驱动
const llmPort = await freePort();
const llmState = { reply: 'UI 测试占位回复。' };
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
    }, 12);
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
    llmBaseUrl: LIVE ? 'https://open.bigmodel.cn/api/paas/v4' : `http://127.0.0.1:${llmPort}/v1`,
    llmApiKey: LIVE ? L.readLlmApiKey() : 'mock-key',
    llmModel: LIVE ? L.readLlmModel() : 'mock-model',
    restPort: L.readRestPort(),
    restApiKey: L.readRestApiKey(),
    noteDir: '11_Generate/.ps-opt/',
    autoExpand: false,
    previewBeforeWrite: true,
    obsidianVaultName: '',
  });
  await L.clearSessionStorage(ctrl);
  await L.clearTaskStorage(ctrl);

  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8787/a.html', { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 24; i++) {
    if (await page.evaluate(() => !!document.getElementById('__pagesquire_host__')).catch(() => false)) break;
    await page.waitForTimeout(250);
  }
  await ctrl.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    const t = tabs.find((x) => x.url === url);
    if (t) await chrome.tabs.sendMessage(t.id, { type: 'ui.show' });
  }, page.url());
  await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  const ask = async (q) => {
    await page.locator('.ps-input').fill(q);
    await page.getByTestId('btn-send').click();
  };
  const panelWidth = () =>
    page.getByTestId('ps-panel').evaluate((el) => el.getBoundingClientRect().width);

  // ============ U1 浮窗调宽并持久化 ============
  if (RUN('U1')) {
    // TODO(冻结后)：调宽手柄/档位按钮 testid；宽度持久化 storage 字段
    const before = await panelWidth();
    // TODO: 执行调宽操作（拖拽边缘或点击档位）
    const after = before; // 占位
    await page.reload();
    await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    const restored = await panelWidth();
    rec.record('U1-width-persist', false, `TODO-阶段三 testid：before=${before}, after=${after}, restored=${restored}`);
  }

  // ============ U2 调宽后锚定/夹紧（窄视口不越界） ============
  if (RUN('U2')) {
    // TODO(冻结后)：调到最大档 → getBoundingClientRect 不越 viewport
    const rect = await page.getByTestId('ps-panel').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, vw: innerWidth };
    });
    rec.record('U2-clamp-in-viewport', false, `TODO-阶段三 testid：rect=${JSON.stringify(rect)}`);
  }

  // ============ U3 顶部精简后入口可达（设置/任务台/历史/B站入口；先开「⋯」菜单） ============
  if (RUN('U3')) {
    // TODO(冻结后)：「⋯」菜单按钮 testid → 展开 → btn-settings / btn-tasks / btn-history 逐个可达
    const menuBtn = await page.locator('[data-testid^="btn-menu"], [data-testid^="btn-more"]').count().catch(() => 0);
    rec.record('U3-header-entries-reachable', false, `TODO-阶段三 testid：menuBtn=${menuBtn}（btn-history/btn-tasks/btn-settings 收进菜单后先开菜单再断言）`);
  }

  // ============ U4 回答操作常显（不依赖 hover；复制/存入/重试） ============
  if (RUN('U4')) {
    llmState.reply = 'U4 操作栏常显测试回复内容，长度足够渲染气泡。';
    await ask('MRKU4');
    await sleep(3000);
    // TODO(冻结后)：操作栏容器 testid + computed opacity/visibility 恒可见 + 复制点击
    const saveBtn = await page.getByTestId('btn-save-note').count().catch(() => 0);
    rec.record('U4-actions-always-visible', false, `TODO-阶段三 testid：saveBtn=${saveBtn}（需断言无 hover 也可见+复制可用）`);
  }

  // ============ U5 长文流式输出中上滚不被拉回 ============
  if (RUN('U5')) {
    llmState.reply = Array.from({ length: 80 }, (_, i) => `第${i + 1}段：滚动跟随测试内容填充。`).join('\n');
    await ask('MRKU5');
    await sleep(800);
    // 上滚两屏（scrollTop 断言：平台坑——不用 CDP 合成滚轮的 preventDefault，断言效果）
    const scrolled = await page.evaluate(() => {
      const list = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('.messages');
      if (!list) return null;
      list.scrollTop = Math.max(0, list.scrollTop - 400);
      return list.scrollTop;
    });
    await sleep(1500);
    const after = await page.evaluate(() => {
      const list = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('.messages');
      return list ? { top: list.scrollTop, h: list.scrollHeight } : null;
    });
    rec.record('U5-no-scroll-yank', false,
      `TODO-冻结后核对：scrolled=${scrolled}, after=${JSON.stringify(after)}（断言上滚后视口保持；滚回底部恢复跟随——具体选择器以阶段三 DOM 为准）`);
  }

  // ============ U6 Markdown 表格渲染（GFM + 转义安全） ============
  if (RUN('U6')) {
    llmState.reply = [
      '| 列A | 列B |',
      '|---|---|',
      '| 甲 | 乙 |',
      '| <script>window.__xss=1</script> | 安全 |',
      '',
      '表格后的正文。',
    ].join('\n');
    await ask('MRKU6');
    await sleep(3000);
    const tableInfo = await page.evaluate(() => {
      const host = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const table = host?.querySelector('.msg.ai .bubble table');
      return {
        hasTable: !!table,
        rows: table ? table.querySelectorAll('tr').length : 0,
        xssExecuted: !!(window.__xss ?? host?.querySelector?.('.msg.ai script')),
      };
    });
    // TODO(冻结后)：确认表格选择器与转义断言
    rec.record('U6-gfm-table-safe', false, `TODO-冻结后核对：${JSON.stringify(tableInfo)}（预期 hasTable=true, rows=3, xssExecuted=false）`);
  }

  // ============ U7 笔记预览渲染态（渲染↔编辑切换，与浮窗同渲染器） ============
  if (RUN('U7')) {
    // TODO(冻结后)：任务台预览渲染态 testid（默认渲染态/编辑态切换）；依赖表格能力（U6 同渲染器）
    rec.record('U7-preview-rendered-mode', false, 'TODO-阶段三 testid：预览渲染态/编辑态切换与内容保持');
  }

  // ============ U8 常用桌面尺寸布局（1280x800 / 1920x1080） ============
  if (RUN('U8')) {
    // TODO(冻结后)：ctx.pages resize + 全流程操作截图
    rec.record('U8-desktop-sizes', false, 'TODO-阶段三：resize 断言+截图');
  }

  // ============ U9 窄窗口（800x600） ============
  if (RUN('U9')) {
    // TODO(冻结后)：窄口下浮窗 rect 不越界、输入框/发送可点
    rec.record('U9-narrow-window', false, 'TODO-阶段三：800x600 断言');
  }

  // ============ U10 浏览器缩放 125% ============
  if (RUN('U10')) {
    // TODO(冻结后)：CDP Emulation.setDeviceMetricsOverride(deviceScaleFactor≈1.25) 近似 + UIA Ctrl+= 真实路径；自动化近似不可靠则人工复验标注
    rec.record('U10-zoom-125', false, 'TODO-阶段三：缩放布局断言或人工复验');
  }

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
