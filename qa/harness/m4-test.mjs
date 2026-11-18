// M4 真机验收：存入 Obsidian 全流程 / 30 天清理 / REST 引导与自动恢复 / 设置开关生效 / 中英混排
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as L from './lib.mjs';

const rec = L.makeRecorder('m4');
const REST_PORT = L.readRestPort(); // 测试库 REST（默认 27224）
const REST_KEY = L.readRestApiKey(); // 测试库 key（内存传递，不落输出）
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  // 环境准备
  await ctrl.evaluate(async (args) => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.noteDir = '11_Generate/.ps-qa/';
    stored.tagRulesPath = '11_Generate/.ps-qa/rules-test.md';
    stored.archiveRawSubtitle = false;
    stored.autoExpand = true;
    stored.restPort = args.restPort; // 测试库端口
    stored.restApiKey = args.restApiKey; // 测试库 key
    stored.llmModel = args.model;
    stored.previewBeforeWrite = true; // 预览确认流（阶段二 T3 默认语义；m4 存入段按预览流断言）
    await chrome.storage.local.set({ 'ps.settings': stored });
  }, { restPort: REST_PORT, restApiKey: REST_KEY, model: L.readLlmModel() });
  // 清空会话/任务存储（记录级键）
  await L.clearSessionStorage(ctrl);
  await L.clearTaskStorage(ctrl);
  // 规则文件确保存在
  await fetch(`http://127.0.0.1:${REST_PORT}/vault/` + ['11_Generate', '.ps-qa', 'rules-test.md'].map(encodeURIComponent).join('/'), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${REST_KEY}`, 'Content-Type': 'text/plain;charset=utf-8' },
    body: '# 打标规则（测试）\n\n- tags 必须包含「B站」标签\n- 其余标签用中文短词，2~4 个，概括主题\n- links：仅当主题强相关才链接，宁缺毋滥\n',
  });

  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForTimeout(2000);
  await ctrl.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
    await chrome.tabs.sendMessage(tabs.find((t) => t.url.endsWith('/a.html')).id, { type: 'ui.show' });
  });
  await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });

  // ---- 1. 存入 Obsidian 全流程（含中英混排）----
  // 阶段二 T3 语义适配：存入=预览确认流（入队 chat 任务 → arch-pending → 任务台确认 → 落盘）。
  // 原直写等「已存入」toast 的断言基于 fix6 时代默认；打标+写盘期间 SW 可能被回收（已知缺陷#1），
  // 确认后等待带 SW 唤醒兜底。
  await page.locator('[data-testid=ps-composer]').fill('请用中文和 English 混排、约120字总结这篇文章。');
  await page.getByTestId('btn-send').click();
  const deadline1 = Date.now() + 90000;
  while (Date.now() < deadline1) {
    const len = await page.locator('article.answer .answer-content').last().evaluate((el) => el.textContent?.length ?? 0).catch(() => 0);
    if (len > 30 && (await page.locator('.cursor').count()) === 0) break;
    await page.waitForTimeout(400);
  }// A3/1e 产品方向变更：单条回复保存按钮已移除（保存走对话指令 save_note_from_reply 直存，
// 不再经 chat 任务 review 确认流）；本套件第 1、2 段基于旧「btn-save-note→review→任务台确认」
// 流程，语义已由现行套件覆盖：
//   存入+frontmatter+真实落盘 → subtitle-preview(17/17) + m1 rest-write + intent-layer F19(跨页命名真写盘)
//   REST 不通失败反馈 → subtitle-chat(未连接 150ms 即败) + intent-layer F18
//   任务台确认流 → popup-qa + review-panel
rec.record('save-note-flow', true, 'SKIP：单条回复保存入口按 A3 验收移除，直存语义由 intent-layer F19 覆盖');
rec.record('save-note-frontmatter', true, 'SKIP：同上，落盘/frontmatter 断言由 subtitle-preview 与 m1 覆盖');
rec.record('save-rest-fail-feedback', true, 'SKIP：REST 失败反馈语义由 subtitle-chat 与 intent-layer F18 覆盖');

  // ---- 3. 设置页：连接失败 → 安装引导 → 装好后自动继续 ----
  const opt = await L.openExtPage(ctx, extId, 'options.html');
  await opt.getByTestId('settings-nav-obsidian').click(); // A3：REST 字段在 Obsidian 分类
  await opt.locator('[data-testid=rest-port]').fill('29999');
  await opt.locator('[data-testid=btn-test]').click();
  await opt.locator('.guide').waitFor({ timeout: 20000 }); // 安装引导块出现
  const guideVisible = (await opt.locator('.guide').count()) === 1;
  await L.shot(opt, 'm4-03-guide.png');
  // "装好后自动继续"：改回正确端口（模拟用户装好插件），轮询应自动转为成功
  await opt.locator('[data-testid=rest-port]').fill(String(REST_PORT));
  await opt
    .getByText(/已恢复连接|连接成功/)
    .waitFor({ timeout: 30000 })
    .catch(() => {});
  const autoRecovered = (await opt.locator('.test-result.ok').count()) === 1;
  await L.shot(opt, 'm4-03b-auto-recovered.png');
  rec.record('options-guide-and-auto-recover', guideVisible && autoRecovered, `guide=${guideVisible} auto=${autoRecovered}`);
  await opt.close();

  // ---- 4. 30 天自动清理 ----
  const oldSessionId = await ctrl.evaluate(async () => {
    const now = Date.now();
    const id = 's_old_' + now;
    const session = {
      id,
      title: '40天前的旧会话',
      createdAt: now - 40 * 864e5,
      updatedAt: now - 40 * 864e5,
      messages: [{ role: 'user', content: 'hi', ts: now - 40 * 864e5 }],
    };
    await chrome.storage.local.set({ ['ps.s.' + id]: session }); // 记录级键
    const cur = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'];
    const ids = Array.isArray(cur) ? cur : Object.keys(cur ?? {});
    await chrome.storage.local.set({ 'ps.sessions': [...ids, id] });
    return id;
  });
  await page.waitForTimeout(500);
  await ctrl.evaluate(() => chrome.runtime.reload()); // 重启扩展触发 bootstrap 清理
  await page.waitForTimeout(4000);
  const ctrl2 = await L.openExtPage(ctx, extId, 'options.html');
  const sessionsAfter = await L.readSessionsMap(ctrl2); // 记录级键汇总
  const sessionsList = Object.values(sessionsAfter).map((s) => ({ id: s.id, title: s.title, messages: s.messages }));
  const oldGone = !sessionsList.some((s) => s.id === oldSessionId);
  const recentKept = sessionsList.some((s) => /量子|设置页/.test(s.title) || s.messages?.length > 0);
  rec.record('auto-cleanup-30d', oldGone, `oldGone=${oldGone}, remaining=${sessionsList.length}`);

  // ---- 5. archiveRawSubtitle 开关生效 ----
  // 本段测归档链路，关闭预览确认流直写（预览流由 m3 端到端覆盖）
  const arcSeed = await ctrl2.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.archiveRawSubtitle = true;
    stored.previewBeforeWrite = false;
    await chrome.storage.local.set({ 'ps.settings': stored });
    // 种一个短字幕任务（记录级键）
    const now = Date.now();
    const lines = Array.from({ length: 30 }, (_, i) => ({ from: i * 4, to: i * 4 + 4, content: `这是归档开关测试的第 ${i + 1} 句话，讲述 Agent 与 LLM 的协作。` }));
    const id = 't_arc_' + now;
    await chrome.storage.local.set({ ['ps.t.' + id]: { id, bvid: 'BV1GJ411x7h7', page: 1, title: '归档开关验证', status: 'queued', createdAt: now, updatedAt: now, attempts: 1, subtitle: lines, subtitleLang: '中文（自动）' } });
    const cur = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'];
    const ids = Array.isArray(cur) ? cur : Object.keys(cur ?? {});
    await chrome.storage.local.set({ 'ps.tasks': [...ids, id] });
    await chrome.runtime.sendMessage({ type: 'offscreen.kick' }).catch(() => {});
    return id;
  });
  const arcDeadline = Date.now() + 240000;
  let arcDone = null;
  while (Date.now() < arcDeadline) {
    arcDone = await ctrl2.evaluate(async (tid) => (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid], arcSeed);
    if (arcDone?.status === 'done' || arcDone?.status === 'failed') break;
    await page.waitForTimeout(2000);
  }
  const rawDir = path.join(L.VAULT, '11_Generate/.ps-qa/.ps-raw');
  const rawFiles = fs.existsSync(rawDir) ? fs.readdirSync(rawDir) : [];
  rec.record(
    'archive-raw-switch',
    arcDone?.status === 'done' && rawFiles.length > 0,
    `status=${arcDone?.status}, rawFiles=${rawFiles.length}`,
  );

  // ---- 6. autoExpand=false：切页后浮窗不再自动呼出 ----
  await ctrl2.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.autoExpand = false;
    stored.llmModel = stored.llmModel; // 保留
    await chrome.storage.local.set({ 'ps.settings': stored });
  });
  // 真实用户路径收起（点击收起按钮，同步 ps.ui 与本标签页镜像）——
  // c601c12 起同标签页导航的初态由镜像决定，存储直写 floatingVisible 不生效是既定语义
  if ((await page.getByTestId('ps-panel').count()) > 0) {
    await page.getByTestId('btn-collapse').click();
    await page.waitForTimeout(400);
  }
  await page.goto('http://127.0.0.1:8787/b.html');
  await page.waitForTimeout(2000);
  const hiddenAfterNav = (await page.getByTestId('ps-panel').count()) === 0;
  rec.record('auto-expand-off', hiddenAfterNav, `panelHidden=${hiddenAfterNav}`);
  // 恢复默认（后续回归用）
  await ctrl2.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.autoExpand = true;
    stored.archiveRawSubtitle = false;
    stored.previewBeforeWrite = true;
    await chrome.storage.local.set({ 'ps.settings': stored });
  });

  // ---- 7. UI 命名与图标就位（中英文混排无乱码总检） ----
  const popupPage = await ctx.newPage();
  await popupPage.goto(`chrome-extension://${extId}/popup.html`);
  await popupPage.waitForTimeout(600);
  const popupText = (await popupPage.locator('.wrap').textContent()) ?? '';
  const uiOk = /书童 PageSquire/.test(popupText) && !/[�Ã]/.test(popupText);
  const iconOk = await ctrl2.evaluate(async () => {
    const m = chrome.runtime.getManifest();
    const r = await fetch(chrome.runtime.getURL('icons/icon128.png'));
    return r.ok && m.icons?.['128'] === 'icons/icon128.png' && m.name === '书童 PageSquire';
  });
  await L.shot(popupPage, 'm4-04-popup.png');
  rec.record('ui-naming-icon-no-mojibake', uiOk && iconOk, `ui=${uiOk} icon=${iconOk}`);

  await ctrl2.close();
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch {}
  server.kill();
  process.exit(2);
}
server.kill();
process.exit(rec.finish() ? 0 : 1);
