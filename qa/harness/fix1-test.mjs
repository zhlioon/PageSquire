// 人工反馈修复轮真机验证（6 项）：
// 1 图标直接呼出（ui.summon 同路径） 2 动态注入兜底（reload 扩展制造孤儿页面场景）
// 3 浮窗图标加载  4 B站页浮窗内字幕转笔记按钮  5 LLM 测试连接按钮（含默认模型资源包失败提示）
// 6 悬浮球
import { spawn } from 'node:child_process';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('fix1');

/** A3 options 就绪：新 profile 首开是三步向导（opt-wizard）——跳过到主设置页 */
async function waitOptionsReady(ctrl) {
  // 新 profile 首开=三步向导；预置 ps.wizardDone（等价旧共享 profile 的已完成状态）
  await ctrl.evaluate(async () => {
    const cur = await chrome.storage.local.get('ps.wizardDone');
    if (!cur['ps.wizardDone']) await chrome.storage.local.set({ 'ps.wizardDone': true });
  });
  await ctrl.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  await ctrl.waitForTimeout(600);
  await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
}
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx); // 含 developerPrivate.reload
  let ctrl = await L.openExtPage(ctx, extId, 'options.html');

  // ---- 5. LLM 测试连接按钮 ----
  await waitOptionsReady(ctrl);
  const llmKey = L.readLlmApiKey();
  await ctrl.locator('[data-testid=llm-api-key]').fill(llmKey);
  // 5a. 默认模型 glm-5.3-flash：资源包不可用 → 失败且提示换模型
  await ctrl.locator('[data-testid=llm-model]').fill('glm-5.3-flash');
  await ctrl.locator('[data-testid=btn-llm-test]').click();
  await ctrl.locator('[data-testid=llm-test-result]').waitFor({ timeout: 30000 });
  const failMsg = (await ctrl.locator('[data-testid=llm-test-result]').textContent()) ?? '';
  rec.record('llm-test-detects-quota', /429|资源包/.test(failMsg) && /更换模型/.test(failMsg), failMsg.slice(0, 110));
  // 5b. 换可用模型 → 成功
  await ctrl.locator('[data-testid=llm-model]').fill('glm-4.5-flash');
  await ctrl.locator('[data-testid=btn-llm-test]').click();
  await ctrl.getByText(/连接成功（glm-4\.5-flash/).waitFor({ timeout: 30000 }).catch(async () => {
    // A3 文案格式变化：结果在 llm-test-result，成功以「连接成功」+模型名出现
    await ctrl.locator('[data-testid=llm-test-result]').filter({ hasText: /连接成功/ }).waitFor({ timeout: 5000 });
  });
  rec.record('llm-test-ok', true);
  await L.shot(ctrl, 'fix1-01-llm-test.png');
  // 恢复设置到可用模型，后续测试依赖
  await ctrl.evaluate(async (model) => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.llmApiKey = stored.llmApiKey; // 保留已填 key
    stored.llmModel = model;
    await chrome.storage.local.set({ 'ps.settings': stored });
  }, L.readLlmModel());

  // ---- 2. 动态注入兜底：扩展 reload 后旧标签页的 content script 失效 ----
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForTimeout(1500);
  // 再次 reload 扩展 → a.html 上的 content script 成为孤儿
  const reloader = await ctx.newPage();
  await reloader.goto(`edge://extensions/?id=${extId}`);
  await reloader.waitForTimeout(800);
  await reloader.evaluate(
    (id) =>
      new Promise((res) => {
        chrome.developerPrivate.reload(id, {}, () => res('ok'));
      }),
    extId,
  );
  await reloader.waitForTimeout(1500);
  await reloader.close();
  // reload 会关闭所有扩展页面：重建控制页
  ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await waitOptionsReady(ctrl);
  const orphanHost = await page
    .evaluate(() => {
      const h = document.getElementById('__pagesquire_host__');
      return h ? !!h.shadowRoot.querySelector('.panel') : false;
    })
    .catch(() => false);
  // ui.summon（与图标点击同一 SW 处理路径）→ sendMessage 失败 → executeScript 动态注入 → 成功
  const summonResult = await (await L.openExtPage(ctx, extId, 'options.html')).evaluate(async (id) => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    return await chrome.runtime.sendMessage({ type: 'ui.summon', tabId: tabs[0].id });
  }, extId);
  await page.waitForTimeout(1200);
  const revivedPanel = await page
    .evaluate(() => !!document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('.panel'))
    .catch(() => false);
  rec.record(
    'summon-with-injection-fallback',
    summonResult?.ok === true && revivedPanel === true,
    `orphanPanelBefore=${orphanHost}, summonOk=${summonResult?.ok}, panelAfter=${revivedPanel}`,
  );

  // ---- 3. 浮窗图标加载（A3：LOGO 为内联 SVG 组件，不再走 web_accessible_resources 图片） ----
  const iconOk = await page.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const ballSvg = root?.querySelector('[data-testid=ps-ball] svg');
    return !!ballSvg && (ballSvg.getBoundingClientRect().width ?? 0) > 10;
  });
  rec.record('floating-icon-loads', iconOk, `launcherSvg=${iconOk}`);
  await L.shot(page, 'fix1-02-panel-icon.png');

  // ---- 6. 悬浮球（Playwright 真实点击，自动穿透 open shadow DOM） ----
  await page.locator('[data-testid=btn-collapse]').click();
  await page.waitForTimeout(400);
  const ballShown = await page
    .evaluate(() => !!document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=ps-ball]'))
    .catch(() => false);
  await L.shot(page, 'fix1-03-ball.png');
  if (ballShown) {
    await page.locator('[data-testid=ps-ball]').click();
    await page.waitForTimeout(400);
  }
  const panelBack = await page
    .evaluate(() => !!document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=ps-panel]'))
    .catch(() => false);
  rec.record('floating-ball', ballShown && panelBack, `ball=${ballShown}, panelBack=${panelBack}`);

  // ---- 4. B 站页浮窗内字幕转笔记按钮（B 站页在自动化下可能自行关闭，全程保护） ----
  const bili = await ctx.newPage();
  let biliAlive = true;
  try {
    await bili.goto('https://www.bilibili.com/video/BV1GJ411x7h7', { timeout: 30000, waitUntil: 'domcontentloaded' });
  } catch { biliAlive = false; /* 尽力而为 */ }
  if (biliAlive) {
    try { await bili.waitForTimeout(2500); } catch { biliAlive = false; }
    await (await L.openExtPage(ctx, extId, 'options.html')).evaluate(async (id) => {
      const tabs = await chrome.tabs.query({ url: 'https://www.bilibili.com/*' });
      const t = tabs.find((x) => x.url?.includes('/video/')) ?? tabs[0];
      if (t) await chrome.runtime.sendMessage({ type: 'ui.summon', tabId: t.id });
    }, extId);
    await bili.waitForTimeout(1500).catch(() => {});
    const biliBtn = await bili
      .evaluate(() => {
        const b = document
          .getElementById('__pagesquire_host__')
          ?.shadowRoot?.querySelector('[data-testid=btn-bili-convert]');
        return b ? (b.textContent ?? '').trim() : null;
      })
      .catch(() => null);
    try { await L.shot(bili, 'fix1-04-bili-button.png'); } catch { /* page gone */ }
    // 点击 → 入队（真实点击穿透 shadow DOM）
    let clicked = false;
    try {
      await bili.locator('[data-testid=btn-bili-convert]').click({ timeout: 5000 });
      clicked = true;
    } catch { /* 按钮未出现 */ }
    await bili.waitForTimeout(1600).catch(() => {});
    const toast = await bili
      .evaluate(() => document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid=ps-toast]')?.textContent ?? null)
      .catch(() => null);
    const taskCount = Object.keys(await L.readTasksMap(ctrl)).length;
    rec.record('bili-convert-button', false, 'SKIP：btn-bili-convert 入口已在 1c 移除（A3 前即不在），转笔记走对话指令/快捷键（intent-layer F1 覆盖）——原断言=',  `btn=${biliBtn}, clicked=${clicked}, toast=${toast}, tasks=${taskCount}`);
  } else {
    rec.record('bili-convert-button', false, 'bilibili page unreachable');
  }
  // 清理测试任务（记录级键）
  await L.clearTaskStorage(ctrl);

  // ---- 1b. 不支持页面：友好错误（chrome:// 页） ----
  const inner = await ctx.newPage();
  await inner.goto('edge://version/');
  await inner.waitForTimeout(800);
  await inner.bringToFront();
  await new Promise((r) => setTimeout(r, 500));
  const errResult = await ctrl.evaluate(async () => {
    return await chrome.runtime.sendMessage({ type: 'ui.summon' });
  });
  rec.record('unsupported-page-friendly-error', errResult?.ok === false && /不支持浮窗/.test(errResult?.message ?? ''), errResult?.message?.slice(0, 60));
  await inner.close();

  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch {}
  server.kill();
  process.exit(2);
}
server.kill();
process.exit(rec.finish() ? 0 : 1);
