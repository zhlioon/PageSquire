// M4 真机验收：存入 Obsidian 全流程 / 30 天清理 / REST 引导与自动恢复 / 设置开关生效 / 中英混排
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as L from './lib.mjs';

const rec = L.makeRecorder('m4');
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  // 环境准备
  await ctrl.evaluate(async (model) => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.noteDir = '11_Generate/.ps-qa/';
    stored.tagRulesPath = '11_Generate/.ps-qa/rules-test.md';
    stored.archiveRawSubtitle = false;
    stored.autoExpand = true;
    stored.restPort = 27123;
    stored.llmModel = model;
    await chrome.storage.local.set({ 'ps.settings': stored });
    await chrome.storage.local.remove(['ps.sessions', 'ps.activeSessionId', 'ps.tasks', 'ps.taskOrder']);
  }, L.readLlmModel());
  // 规则文件确保存在
  await fetch('http://127.0.0.1:27123/vault/' + ['11_Generate', '.ps-qa', 'rules-test.md'].map(encodeURIComponent).join('/'), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${L.readRestApiKey()}`, 'Content-Type': 'text/plain;charset=utf-8' },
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

  // ---- 1. 存入 Obsidian 全流程（含中英混排） ----
  await page.locator('.ps-input').fill('请用中文和 English 混排、约120字总结这篇文章。');
  await page.getByTestId('btn-send').click();
  const deadline1 = Date.now() + 90000;
  while (Date.now() < deadline1) {
    const len = await page.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent?.length ?? 0).catch(() => 0);
    if (len > 30 && (await page.locator('.cursor').count()) === 0) break;
    await page.waitForTimeout(400);
  }
  await page.locator('.msg.ai').last().hover();
  await page.getByTestId('btn-save-note').last().click();
  // 打标 = 递归列目录 + LLM 思考，耗时波动大，放宽到 180s；失败时也捕获 err toast
  await page
    .locator('[data-testid=ps-toast].ok')
    .waitFor({ timeout: 180000 })
    .catch(async () => {
      const t = await page.locator('[data-testid=ps-toast]').textContent().catch(() => '(no toast)');
      throw new Error(`save toast not ok: ${t}`);
    });
  const toastText = await page.locator('[data-testid=ps-toast]').textContent();
  await L.shot(page, 'm4-01-save-toast.png');
  const noteMatch = toastText?.match(/已存入 (.+)/);
  const savedPath = noteMatch?.[1]?.trim() ?? '';
  let saveOk = false;
  let fmOk = false;
  let mixedOk = false;
  if (savedPath && fs.existsSync(path.join(L.VAULT, savedPath))) {
    saveOk = true;
    const c = fs.readFileSync(path.join(L.VAULT, savedPath), 'utf8');
    fmOk =
      /^---\ntitle: "/.test(c) &&
      /source: http:\/\/127\.0\.0\.1:8787\/a\.html/.test(c) &&
      /date: "\d{4}-\d{2}-\d{2} \d{2}:\d{2}"/.test(c) &&
      /^tags:\n(\s+- .*)+$/m.test(c);
    // 中英混排无乱码：中文与 ASCII 均正常，无替换符/拉丁化乱码
    mixedOk = /量子/.test(c) && /[A-Za-z]{3,}/.test(c) && !/[�ÃÂ]/.test(c);
  }
  rec.record('save-note-flow', saveOk, `path=${savedPath}`);
  rec.record('save-note-frontmatter', fmOk && mixedOk, `fm=${fmOk} mixed=${mixedOk}`);

  // ---- 2. REST 不通时的失败反馈（存入按钮） ----
  // 先再问一轮，获得一条未保存的新回复
  await page.locator('.ps-input').fill('再用一句话点出退相干。');
  await page.getByTestId('btn-send').click();
  const deadline2 = Date.now() + 90000;
  while (Date.now() < deadline2) {
    const len = await page.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent?.length ?? 0).catch(() => 0);
    if (len > 10 && (await page.locator('.cursor').count()) === 0) break;
    await page.waitForTimeout(400);
  }
  await ctrl.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.restPort = 29999;
    await chrome.storage.local.set({ 'ps.settings': stored });
  });
  await page.locator('.msg.ai').last().hover();
  await page.getByTestId('btn-save-note').last().click();
  await page.locator('[data-testid=ps-toast].err').waitFor({ timeout: 30000 });
  const errToast = (await page.locator('[data-testid=ps-toast]').textContent()) ?? '';
  rec.record('save-rest-fail-feedback', /无法连接|未连接/.test(errToast), errToast.slice(0, 80));
  await L.shot(page, 'm4-02-rest-fail-toast.png');
  await ctrl.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.restPort = 27123;
    await chrome.storage.local.set({ 'ps.settings': stored });
  });

  // ---- 3. 设置页：连接失败 → 安装引导 → 装好后自动继续 ----
  const opt = await L.openExtPage(ctx, extId, 'options.html');
  await opt.locator('[data-testid=rest-port]').fill('29999');
  await opt.locator('[data-testid=btn-test]').click();
  await opt.locator('.guide').waitFor({ timeout: 20000 }); // 安装引导块出现
  const guideVisible = (await opt.locator('.guide').count()) === 1;
  await L.shot(opt, 'm4-03-guide.png');
  // "装好后自动继续"：改回正确端口（模拟用户装好插件），轮询应自动转为成功
  await opt.locator('[data-testid=rest-port]').fill('27123');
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
    const map = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? {};
    const now = Date.now();
    map['s_old_' + now] = {
      id: 's_old_' + now,
      title: '40天前的旧会话',
      createdAt: now - 40 * 864e5,
      updatedAt: now - 40 * 864e5,
      messages: [{ role: 'user', content: 'hi', ts: now - 40 * 864e5 }],
    };
    await chrome.storage.local.set({ 'ps.sessions': map });
    return 's_old_' + now;
  });
  await page.waitForTimeout(500);
  await ctrl.evaluate(() => chrome.runtime.reload()); // 重启扩展触发 bootstrap 清理
  await page.waitForTimeout(4000);
  const ctrl2 = await L.openExtPage(ctx, extId, 'options.html');
  const sessionsAfter = await ctrl2.evaluate(async () => {
    const map = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? {};
    return Object.values(map).map((s) => ({ id: s.id, title: s.title }));
  });
  const oldGone = !sessionsAfter.some((s) => s.id === oldSessionId);
  const recentKept = sessionsAfter.some((s) => /量子|设置页/.test(s.title) || s.messages?.length > 0);
  rec.record('auto-cleanup-30d', oldGone, `oldGone=${oldGone}, remaining=${sessionsAfter.length}`);

  // ---- 5. archiveRawSubtitle 开关生效 ----
  // 本段测归档链路，关闭预览确认流直写（预览流由 m3 端到端覆盖）
  await ctrl2.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.archiveRawSubtitle = true;
    stored.previewBeforeWrite = false;
    await chrome.storage.local.set({ 'ps.settings': stored });
    // 种一个短字幕任务
    const tasks = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? {};
    const order = (await chrome.storage.local.get('ps.taskOrder'))['ps.taskOrder'] ?? [];
    const now = Date.now();
    const lines = Array.from({ length: 30 }, (_, i) => ({ from: i * 4, to: i * 4 + 4, content: `这是归档开关测试的第 ${i + 1} 句话，讲述 Agent 与 LLM 的协作。` }));
    tasks['t_arc_' + now] = { id: 't_arc_' + now, bvid: 'BV1GJ411x7h7', page: 1, title: '归档开关验证', status: 'queued', createdAt: now, updatedAt: now, attempts: 1, subtitle: lines, subtitleLang: '中文（自动）' };
    await chrome.storage.local.set({ 'ps.tasks': tasks, 'ps.taskOrder': [...order, 't_arc_' + now] });
    await chrome.runtime.sendMessage({ type: 'offscreen.kick' }).catch(() => {});
  });
  const arcDeadline = Date.now() + 240000;
  let arcDone = null;
  while (Date.now() < arcDeadline) {
    arcDone = await ctrl2.evaluate(async () => {
      const tasks = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? {};
      return Object.values(tasks).find((t) => t.title === '归档开关验证') ?? null;
    });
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
    await chrome.storage.local.set({ 'ps.ui': { floatingVisible: false } });
  });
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
