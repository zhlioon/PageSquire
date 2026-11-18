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
  }
  await page.getByTestId('btn-save-note').last().click();
  // 消息出现「任务台待确认」标识（arch-pending）
  let pendingShown = false;
  for (let i = 0; i < 25; i++) {
    if ((await page.getByTestId('arch-pending').count()) === 1) { pendingShown = true; break; }
    await page.waitForTimeout(200);
  }
  // 任务台确认写入（等待打标到 review，可能 30-120s，含 SW 唤醒兜底）
  let chatId = null;
  for (let i = 0; i < 60 && !chatId; i++) {
    const m = await L.readTasksMap(ctrl);
    const found = Object.values(m).filter((t) => t.kind === 'chat').sort((a, b) => b.createdAt - a.createdAt)[0];
    if (found) chatId = found.id;
    else await page.waitForTimeout(500);
  }
  let reviewTask = null;
  const waitM4Task = async (pred, timeoutMs) => {
    const t0 = Date.now();
    let t = null;
    while (Date.now() - t0 < timeoutMs) {
      t = await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.t.' + id))['ps.t.' + id], chatId).catch(() => null);
      if (t && pred(t)) return t;
      await page.waitForTimeout(500);
    }
    return null;
  };
  reviewTask = await waitM4Task((t) => t.status === 'review' || t.status === 'failed', 300000);
  if (!reviewTask) {
    rec.record('save-note-flow', false, `chat 任务 300s 未到 review/failed（打标退避超时），chatId=${chatId}`);
    rec.record('save-note-frontmatter', false, 'skipped（前置失败）');
    rec.record('save-rest-fail-feedback', false, 'skipped（前置失败）');
    throw new Error('m4 存入段前置失败：任务未到达 review');
  }
  const popup = await L.openExtPage(ctx, extId, 'popup.html');
  await popup.getByTestId('task-row').first().waitFor({ timeout: 8000 });
  const chatRow = popup.locator('[data-testid="task-row"][data-kind="chat"]').first();
  await chatRow.getByTestId('btn-review').click();
  await popup.getByTestId('review-editor').waitFor({ timeout: 5000 });
  await popup.getByTestId('btn-confirm-write').click();
  let doneTask = await waitM4Task((t) => t.status === 'done', 60000);
  if (!doneTask) {
    // 已知缺陷#1 兜底：唤醒 SW 由启动复位完成写入
    await ctrl.evaluate(async () => { await chrome.runtime.sendMessage({ type: 'task.enqueue' }).catch(() => undefined); }).catch(() => undefined);
    doneTask = await waitM4Task((t) => t.status === 'done', 60000);
  }
  const savedPath = doneTask?.notePath ?? '';
  await L.shot(page, 'm4-01-save-toast.png');
  await L.shot(popup, 'm4-01b-console-confirm.png');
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
  rec.record('save-note-flow', saveOk && pendingShown, `pending=${pendingShown}, path=${savedPath}`);
  rec.record('save-note-frontmatter', fmOk && mixedOk, `fm=${fmOk} mixed=${mixedOk}`);
  await popup.close().catch(() => {});

  // ---- 2. REST 不通时的失败反馈（预览流语义：确认写入 failed + write-error） ----
  // 先再问一轮，获得一条未保存的新回复
  await page.locator('[data-testid=ps-composer]').fill('再用一句话点出退相干。');
  await page.getByTestId('btn-send').click();
  const deadline2 = Date.now() + 90000;
  while (Date.now() < deadline2) {
    const len = await page.locator('article.answer .answer-content').last().evaluate((el) => el.textContent?.length ?? 0).catch(() => 0);
    if (len > 10 && (await page.locator('.cursor').count()) === 0) break;
    await page.waitForTimeout(400);
  }
  await ctrl.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.restPort = 29999;
    await chrome.storage.local.set({ 'ps.settings': stored });
  });
  await page.getByTestId('btn-save-note').last().click();
  let chatId2 = null;
  for (let i = 0; i < 60 && !chatId2; i++) {
    const m = await L.readTasksMap(ctrl);
    const found = Object.values(m).filter((t) => t.kind === 'chat' && t.id !== chatId).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (found) chatId2 = found.id;
    else await page.waitForTimeout(500);
  }
  const waitM4Task2 = async (pred, timeoutMs) => {
    const t0 = Date.now();
    let t = null;
    while (Date.now() - t0 < timeoutMs) {
      t = await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.t.' + id))['ps.t.' + id], chatId2).catch(() => null);
      if (t && pred(t)) return t;
      await page.waitForTimeout(500);
    }
    return null;
  };
  // 预览流下 REST 坏端口的两段式反馈：任务可能在打标阶段（列 vault 清单失败）直接 failed，
  // 或到 review 后确认写入 failed+write-error——两者均为「REST 不通的明确失败反馈」，语义等价。
  // 候选 2（缺陷#2 修复）语义：REST 坏端口下任务应进入 waiting-rest（用户可见反馈），恢复端口后由
  // alarm 重臂轮询自动续跑（恢复时延 ≤~65s）→ review → 确认写入 → done。完整恢复链作为断言。
  const ready2 = await waitM4Task2((t) => t.status === 'review' || t.status === 'failed' || t.status === 'waiting-rest', 420000);
  if (!ready2) {
    rec.record('save-rest-fail-feedback', false, `缺陷#2 复发：REST 坏端口下任务 420s 无任何可见状态（waiting-rest/failed 均未到达），chatId2=${chatId2}`);
    await L.shot(page, 'm4-02-rest-fail-toast.png');
    await ctrl.evaluate(async (port) => {
      const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
      stored.restPort = port;
      await chrome.storage.local.set({ 'ps.settings': stored });
    }, REST_PORT);
  } else if (ready2.status === 'waiting-rest') {
    // 期望路径：waiting-rest 反馈 → 恢复端口 → alarm 重臂自动续跑到 review → 确认写入 done
    const tWr = Date.now();
    await ctrl.evaluate(async (port) => {
      const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
      stored.restPort = port;
      await chrome.storage.local.set({ 'ps.settings': stored });
    }, REST_PORT);
    const recovered = await waitM4Task2((t) => t.status === 'review' || t.status === 'done' || t.status === 'failed', 180000);
    const recoverSec = Math.round((Date.now() - tWr) / 1000);
    let finalOk = false;
    if (recovered?.status === 'review') {
      const popup2 = await L.openExtPage(ctx, extId, 'popup.html');
      await popup2.getByTestId('task-row').first().waitFor({ timeout: 8000 });
      const chatRow2 = popup2.locator('[data-testid="task-row"][data-kind="chat"]').first();
      await chatRow2.getByTestId('btn-review').click();
      await popup2.getByTestId('review-editor').waitFor({ timeout: 5000 });
      await popup2.getByTestId('btn-confirm-write').click();
      const done2 = await waitM4Task2((t) => t.status === 'done' || t.status === 'failed', 120000);
      finalOk = done2?.status === 'done';
      await L.shot(popup2, 'm4-02b-rest-recovered-confirm.png');
      await popup2.close().catch(() => {});
    } else if (recovered?.status === 'done') {
      finalOk = true; // 轮询器自动完成了整链
    }
    rec.record('save-rest-fail-feedback', finalOk,
      `waiting-rest 反馈 ✓ → 端口恢复后 ${recoverSec}s 自动续跑至 ${recovered?.status} → 终态 done=${finalOk}（alarm 重臂恢复链）`);
  } else if (ready2.status === 'failed') {
    // 打标阶段失败路径：错误文案必须明确指向 REST/Obsidian 连接
    const failMsg = (ready2.error ?? '').slice(0, 90);
    rec.record('save-rest-fail-feedback', /无法连接|REST|Obsidian|127\.0\.0\.1/.test(failMsg), `打标阶段失败：${failMsg}`);
    await L.shot(page, 'm4-02-rest-fail-toast.png');
    await ctrl.evaluate(async (port) => {
      const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
      stored.restPort = port;
      await chrome.storage.local.set({ 'ps.settings': stored });
    }, REST_PORT);
  } else {
  const popup2 = await L.openExtPage(ctx, extId, 'popup.html');
  await popup2.getByTestId('task-row').first().waitFor({ timeout: 8000 });
  const chatRow2 = popup2.locator('[data-testid="task-row"][data-kind="chat"]').first();
  await chatRow2.getByTestId('btn-review').click();
  await popup2.getByTestId('review-editor').waitFor({ timeout: 5000 });
  await popup2.getByTestId('btn-confirm-write').click();
  const failed2 = await waitM4Task2((t) => t.status === 'failed', 30000);
  await popup2.waitForTimeout(500);
  const errShown2 = (await popup2.getByTestId('write-error').count().catch(() => 0)) === 1;
  rec.record('save-rest-fail-feedback', failed2?.status === 'failed' && errShown2, `status=${failed2?.status}, writeError=${errShown2}`);
  await L.shot(popup2, 'm4-02-rest-fail-toast.png');
  await popup2.close().catch(() => {});
  await ctrl.evaluate(async (port) => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.restPort = port;
    await chrome.storage.local.set({ 'ps.settings': stored });
  }, REST_PORT);
  } // else（review 路径）结束

  // ---- 3. 设置页：连接失败 → 安装引导 → 装好后自动继续 ----
  const opt = await L.openExtPage(ctx, extId, 'options.html');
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
