// opt-f.mjs —— 五项优化验收 · 配置与首次配置组（矩阵 OPT-F1..F13；候选 7d974a7 冻结 testid）
//
// 用法：node opt-f.mjs [--only=F1,F4]
// 真链路说明：F1-F5 的连接测试按钮本身即真实探测（LLM=bigmodel 真请求、REST=测试库 27204 真探测）；
//   F2 的问答用真实 LLM；F8-F13 为老套件回归调度占位（授权适配后另行执行 m1-m4/fix1-6）。
// 冻结 testid：opt-wizard / btn-wizard-next(步骤①②；0.4.3 起始终可点，点击即自动测试) / btn-wizard-skip-llm /
//   btn-wizard-skip-rest / btn-wizard-finish / llm-* 与 rest-*（沿用） / verify-llm / verify-rest /
//   dirty-mark / data-scope / advanced-section（details 折叠，内部 testid 不变）；
//   验证状态持久化 storage 键 ps.verifyState = { llm:{at,ok,baseUrl,model}, rest:{at,ok,port} }
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import * as L from './lib.mjs';

const onlyArg = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7);
const ONLY = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim().toUpperCase())) : null;
const RUN = (id) => !ONLY || ONLY.has(id.toUpperCase());
const rec = L.makeRecorder('opt-f');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** UIA 点击扩展权限气泡「允许」（仅 QA Edge 实例；与 m1-test.mjs 同法） */
async function grantBubble() {
  const { execFile } = await import('node:child_process');
  const psPath = path.join(import.meta.dirname, 'grant-bubble.ps1');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath], { timeout: 20000 }, (err, stdout) => {
      console.log('GRANT:', (stdout || '').trim() || (err ? err.message : 'no-button'));
      resolve();
    });
  });
}
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await sleep(1200);
const REST_PORT = L.readRestPort();
const REST_KEY = L.readRestApiKey(); // 内存使用，不落输出
const LLM = { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', key: L.readLlmApiKey(), model: L.readLlmModel() };
const ctx = await L.launchEdge();

try {
  const extId = await L.getExtId(ctx);
  let ctrl = await L.openExtPage(ctx, extId, 'options.html');

  const wipeAll = () =>
    ctrl.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      const rm = Object.keys(all).filter((k) => k.startsWith('ps.'));
      await chrome.storage.local.remove(rm);
      // 模型配置默认走 storage.sync：两区都清，否则残留配置会让页面不再进向导
      try {
        const syncAll = await chrome.storage.sync.get(null);
        const srm = Object.keys(syncAll).filter((k) => k.startsWith('ps.'));
        if (srm.length) await chrome.storage.sync.remove(srm);
      } catch { /* sync 区不可用时忽略 */ }
    });
  /** 当前使用的模型配置（档案可能落 local 或 sync 区，两区都查；密钥不落输出） */
  const readActiveProfile = () =>
    ctrl.evaluate(async () => {
      const local = await chrome.storage.local.get(['ps.modelProfiles.local', 'ps.modelProfiles.meta']);
      const meta = local['ps.modelProfiles.meta'] ?? {};
      const all = [
        ...(local['ps.modelProfiles.local'] ?? []),
        ...Object.entries(await chrome.storage.sync.get(null))
          .filter(([k]) => k.startsWith('ps.modelProfile.'))
          .map(([, p]) => p),
      ];
      const p = all.find((x) => x.id === meta.activeId) ?? null;
      return p ? { model: p.model, baseUrl: p.baseUrl } : null;
    });

  // ============ F1 干净配置 → 分步向导走完（真 LLM 测试 + 测试库 REST 测试） ============
  if (RUN('F1')) {
    await wipeAll();
    await ctrl.reload();
    await ctrl.waitForLoadState('domcontentloaded');
    await ctrl.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    // 步骤①：LLM（真 key/模型）→「下一步」直接可点并自动测试（0.4.3：不再要求先点「测试模型连接」）
    await ctrl.locator('[data-testid=llm-base-url]').fill(LLM.baseUrl);
    await ctrl.locator('[data-testid=llm-api-key]').fill(LLM.key);
    await ctrl.locator('[data-testid=llm-model]').fill(LLM.model);
    const nextDisabledBefore = await ctrl.getByTestId('btn-wizard-next').isDisabled();
    await ctrl.getByTestId('btn-wizard-next').click();
    await ctrl.getByTestId('btn-wizard-skip-rest').waitFor({ timeout: 45000 }); // 自动测试通过 → 进入第②步
    // 步骤②：Obsidian REST（测试库 + key）→「下一步」自动测试通过 → 第③步
    await ctrl.locator('[data-testid=rest-port]').fill(String(REST_PORT));
    await ctrl.locator('[data-testid=rest-api-key]').fill(REST_KEY);
    await ctrl.getByTestId('btn-wizard-next').click();
    await ctrl.getByTestId('data-scope').waitFor({ timeout: 25000 });
    // 步骤③：完成（DataScope 展示 + 开始使用）；保存可能触发 LLM 域名权限气泡 → UIA 点允许
    const scopeInWizard = await ctrl.getByTestId('data-scope').count();
    const skipNoteCount = await ctrl.getByTestId('wizard-skip-note').count(); // 第①步已通过 → 无「跳过了 AI 连接」提示
    await ctrl.getByTestId('btn-wizard-finish').click();
    await sleep(2500);
    await grantBubble(); // bigmodel 域可选权限气泡（若有）
    let regularPage = false;
    for (let i = 0; i < 24; i++) {
      if ((await ctrl.getByTestId('opt-wizard').count()) === 0) { regularPage = true; break; }
      await sleep(500);
    }
    const wizardDone = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.wizardDone'))['ps.wizardDone'] ?? false);
    const settingsReadback = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings']);
    const active = await readActiveProfile(); // 模型配置落档案（ps.settings 不再含 AI 字段）
    await L.shot(ctrl, 'opt-f1-wizard-done.png');
    rec.record('F1-wizard-3steps-live',
      nextDisabledBefore === false && scopeInWizard === 1 && skipNoteCount === 0 && regularPage && wizardDone === true &&
        active?.model === LLM.model && settingsReadback?.restPort === REST_PORT,
      JSON.stringify({ nextDisabledBefore, scopeInWizard, skipNoteCount, regularPage, wizardDone, model: active?.model, restPort: settingsReadback?.restPort }));
  }

  // ============ F2 仅连 AI 可问答；归档入口给出未配置 Obsidian 引导 ============
  if (RUN('F2')) {
    // 从"仅 LLM"配置出发（保留 F1 的 LLM，REST 置空；settings 缺失时兜底种入）
    await ctrl.evaluate(async (llm) => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      s.llmBaseUrl = s.llmBaseUrl || llm.baseUrl;
      s.llmApiKey = s.llmApiKey || llm.key;
      s.llmModel = s.llmModel || llm.model;
      s.restPort = 0;
      s.restApiKey = '';
      await chrome.storage.local.set({ 'ps.settings': s });
    }, LLM);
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
    await page.locator('.ps-input').fill('用一句话回答：1+1 等于几？MRKF2');
    await page.getByTestId('btn-send').click();
    let chatOk = false;
    for (let i = 0; i < 60; i++) {
      const len = await page.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent?.length ?? 0).catch(() => 0);
      const cur = await page.locator('.cursor').count().catch(() => 1);
      if (len > 3 && cur === 0) { chatOk = true; break; }
      await sleep(500);
    }
    // 存入 Obsidian：产品实际语义（T3 预览确认流）——未配置 REST 时不前置拦截，入队成功、
    // 写入时才反馈失败（失败恢复腿由 T4 覆盖）。矩阵原预期"入口引导"调整为此语义（记录于验收报告）。
    await page.getByTestId('btn-save-note').last().click().catch(() => {});
    await sleep(2500);
    const toastText = await page.getByTestId('ps-toast').textContent().catch(() => '');
    const guided = /Obsidian|REST|配置|连接/.test(toastText ?? '') || /已加入归档任务/.test(toastText ?? '');
    rec.record('F2-llm-only-chat-and-archive-guide', chatOk && guided,
      JSON.stringify({ chatOk, toast: (toastText ?? '').slice(0, 60), note: '未配置 REST 时入队成功（预览流语义），写入失败反馈在确认阶段' }));
    await L.shot(page, 'opt-f2-llm-only.png');
    await page.close().catch(() => {});
    // 恢复 REST 配置供后续用例
    await ctrl.evaluate(async (rest) => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
      s.restPort = rest.port;
      s.restApiKey = rest.key;
      s.noteDir = '11_Generate/.ps-opt/';
      s.previewBeforeWrite = true;
      s.autoExpand = false;
      await chrome.storage.local.set({ 'ps.settings': s });
    }, { port: REST_PORT, key: REST_KEY });
  }

  // ============ F3 连 Obsidian 后可归档（存入 → 任务队列 → 确认 → 测试库落盘） ============
  if (RUN('F3')) {
    await L.clearTaskStorage(ctrl); // 独立用例：清遗留（F2 在 restPort=0 时期入队的任务）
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
    await page.getByTestId('btn-new-chat').click();
    await sleep(400);
    await page.locator('.ps-input').fill('回复一句话用于归档验证 MRKF3');
    await page.getByTestId('btn-send').click();
    for (let i = 0; i < 60; i++) {
      const len = await page.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent?.length ?? 0).catch(() => 0);
      const cur = await page.locator('.cursor').count().catch(() => 1);
      if (len > 3 && cur === 0) break;
      await sleep(500);
    }
    await page.getByTestId('btn-save-note').last().click();
    let chatId = null;
    for (let i = 0; i < 30 && !chatId; i++) {
      const m = await L.readTasksMap(ctrl);
      // 取最新的 chat 任务（防拿到 F2 在 restPort=0 时期入队的遗留任务）
      const found = Object.values(m).filter((t) => t.kind === 'chat').sort((a, b) => b.createdAt - a.createdAt)[0];
      if (found && found.createdAt > Date.now() - 120000) chatId = found.id;
      await sleep(300);
    }
    const popup = await L.openExtPage(ctx, extId, 'popup.html');
    await popup.getByTestId('task-row').first().waitFor({ timeout: 8000 });
    const row = popup.locator('[data-testid="task-row"][data-kind="chat"]').first();
    await row.getByTestId('btn-review').click();
    await popup.getByTestId('review-editor').waitFor({ timeout: 5000 });
    await popup.getByTestId('btn-confirm-write').click();
    let done = null;
    for (let i = 0; i < 600 && !done; i++) { // live 打标=真实 LLM（思考型 30-90s，含 429 退避可至数分钟），放宽到 300s
      done = await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.t.' + id))['ps.t.' + id], chatId).catch(() => null);
      if (done?.status === 'done' || done?.status === 'failed') break;
      await sleep(500);
    }
    if (done && done.status !== 'done' && done.status !== 'failed') {
      // 诊断：writing 卡住 → dump 任务 + 实测测试库 + 唤醒 SW（chrome.runtime.ping）后再观察 60s
      console.log('[F3-diag] task =', JSON.stringify({ id: done.id, status: done.status, error: done.error ?? null, attempts: done.attempts, updatedAt: done.updatedAt }));
      const probe = await fetch(`http://127.0.0.1:${REST_PORT}/vault/11_Generate/.ps-opt/f3-probe2-${Date.now()}.txt`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${REST_KEY}`, 'Content-Type': 'text/plain' },
        body: 'probe',
      }).catch((e) => ({ status: 'ERR:' + e.message }));
      console.log('[F3-diag] test-vault PUT probe status =', probe.status);
      // 候选 2（缺陷#1 修复）复测：静默观察 150s——不发任何 runtime 消息（evaluate 只读 storage 不唤醒 SW），
      // 验证 ps-selfheal 每分钟 alarm + SW 冷启动复位能否自主完成任务（候选 1 此处必须靠外部唤醒）。
      console.log('[F3-recheck] silent observing 150s (no wake-up)...');
      for (let i = 0; i < 300 && done && done.status !== 'done' && done.status !== 'failed'; i++) {
        await sleep(500);
        done = await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.t.' + id))['ps.t.' + id], chatId).catch(() => null);
      }
      console.log('[F3-recheck] after silent wait: status =', done?.status, 'notePath =', done?.notePath ?? '(none)', done?.status === 'done' ? '— 自主恢复成功（无需外部唤醒）' : '— 未自主恢复');
    }
    const content = done?.notePath && fs.existsSync(path.join(L.VAULT, done.notePath)) ? fs.readFileSync(path.join(L.VAULT, done.notePath), 'utf8') : '';
    rec.record('F3-archive-after-obsidian',
      done?.status === 'done' && /source_type: web/.test(content) && /a\.html/.test(content),
      JSON.stringify({ status: done?.status, notePath: done?.notePath, fmOk: /source_type: web/.test(content), srcOk: /a\.html/.test(content) }));
    await L.shot(popup, 'opt-f3-archive.png');
    await popup.close().catch(() => {});
    await page.close().catch(() => {});
  }

  // ============ F4 未保存标记 + 关页警告（dirty-mark / beforeunload） ============
  if (RUN('F4')) {
    await ctrl.reload();
    await ctrl.waitForLoadState('domcontentloaded');
    await ctrl.waitForTimeout(1200);
    const cleanCount = await ctrl.getByTestId('dirty-mark').count();
    // 修改一个字段（不保存）
    await ctrl.locator('[data-testid=llm-model]').fill('glm-test-dirty-model');
    await ctrl.waitForTimeout(600);
    const dirtyShown = await ctrl.getByTestId('dirty-mark').count();
    const dirtyText = dirtyShown ? await ctrl.getByTestId('dirty-mark').textContent() : '';
    // beforeunload 警告（关闭前触发 dialog；runBeforeUnload 必需，否则 Playwright 默认跳过）
    let dialogSeen = false;
    ctrl.once('dialog', (d) => {
      dialogSeen = true;
      d.accept().catch(() => {});
    });
    await ctrl.close({ runBeforeUnload: true }).catch(() => {}); // 触发 beforeunload
    await sleep(1500);
    // 重开并还原字段
    const ctrl2 = await L.openExtPage(ctx, extId, 'options.html');
    await ctrl2.waitForTimeout(800);
    const restored = await ctrl2.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings']?.llmModel);
    await ctrl2.locator('[data-testid=llm-model]').fill(restored === 'glm-test-dirty-model' ? L.readLlmModel() : restored ?? L.readLlmModel());
    await ctrl2.waitForTimeout(300);
    await ctrl2.locator('[data-testid=btn-save]').click().catch(() => {});
    await ctrl2.waitForTimeout(800);
    rec.record('F4-dirty-mark-and-beforeunload',
      cleanCount === 0 && dirtyShown === 1 && /未保存/.test(dirtyText ?? '') && dialogSeen,
      JSON.stringify({ cleanCount, dirtyShown, dirtyText: (dirtyText ?? '').slice(0, 20), dialogSeen }));
    await L.shot(ctrl2, 'opt-f4-dirty.png');
    // ctrl 句柄已关闭，后续用 ctrl2
    ctrl = ctrl2;
  }

  // ============ F5 验证状态持久 + 字段变更转待重新验证 ============
  if (RUN('F5')) {
    await ctrl.reload();
    await ctrl.waitForLoadState('domcontentloaded');
    await ctrl.waitForTimeout(1000);
    // 触发 LLM 测试成功 → 已验证
    await ctrl.locator('[data-testid=btn-llm-test]').click();
    await ctrl.getByTestId('verify-llm').waitFor({ timeout: 30000 });
    const verifiedText = await ctrl.getByTestId('verify-llm').textContent();
    // 持久化：ps.verifyState
    const vs = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.verifyState'))['ps.verifyState']);
    // 刷新仍在
    await ctrl.reload();
    await ctrl.waitForLoadState('domcontentloaded');
    await ctrl.waitForTimeout(1000);
    const afterReload = await ctrl.getByTestId('verify-llm').count();
    // 改字段 → 待重新验证
    await ctrl.locator('[data-testid=llm-model]').fill('glm-f5-other');
    await ctrl.waitForTimeout(500);
    const staleText = await ctrl.getByTestId('verify-llm').textContent().catch(() => '');
    // 还原
    await ctrl.locator('[data-testid=llm-model]').fill(L.readLlmModel());
    await ctrl.waitForTimeout(300);
    rec.record('F5-verified-state-persist-stale',
      /已验证/.test(verifiedText ?? '') && !!vs?.llm?.ok && afterReload === 1 && /待重新验证/.test(staleText ?? ''),
      JSON.stringify({ verifiedText: (verifiedText ?? '').slice(0, 30), vsOk: !!vs?.llm?.ok, afterReload, staleText: (staleText ?? '').slice(0, 30) }));
    await L.shot(ctrl, 'opt-f5-verify.png');
  }

  // ============ F6 数据发送范围说明准确 ============
  if (RUN('F6')) {
    const scopeText = await ctrl.getByTestId('data-scope').textContent().catch(() => '');
    const checks = {
      pageParts: /标题、URL、正文摘录/.test(scopeText),
      subtitle: /字幕全文/.test(scopeText),
      keyOnlyLlm: /API Key 仅用于向你配置的 LLM/.test(scopeText) || /仅.*LLM 服务/.test(scopeText),
      localRest: /127\.0\.0\.1/.test(scopeText),
    };
    rec.record('F6-data-scope-accurate', Object.values(checks).every(Boolean), JSON.stringify(checks));
    await L.shot(ctrl, 'opt-f6-scope.png');
  }

  // ============ F7 高级设置折叠区（默认收起，展开后字段可改可保存） ============
  if (RUN('F7')) {
    await ctrl.reload();
    await ctrl.waitForLoadState('domcontentloaded');
    await ctrl.waitForTimeout(1000);
    const section = ctrl.getByTestId('advanced-section');
    const collapsedByDefault = !(await section.evaluate((el) => (el instanceof HTMLDetailsElement ? el.open : false)));
    // 折叠态下字段不可见
    const hiddenWhileCollapsed = (await ctrl.locator('[data-testid=note-dir]').isVisible().catch(() => false)) === false;
    // 展开
    await section.locator('summary').click();
    await ctrl.waitForTimeout(400);
    const open = await section.evaluate((el) => (el instanceof HTMLDetailsElement ? el.open : false));
    await ctrl.locator('[data-testid=note-dir]').fill('11_Generate/.ps-opt/');
    await ctrl.locator('[data-testid=retention-days]').fill('30');
    await ctrl.locator('[data-testid=btn-save]').click();
    await ctrl.waitForTimeout(1000);
    const readback = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings']);
    rec.record('F7-advanced-collapse',
      collapsedByDefault && hiddenWhileCollapsed && open && readback?.noteDir === '11_Generate/.ps-opt/' && readback?.sessionRetentionDays === 30,
      JSON.stringify({ collapsedByDefault, hiddenWhileCollapsed, open, noteDir: readback?.noteDir, retention: readback?.sessionRetentionDays }));
    await L.shot(ctrl, 'opt-f7-advanced.png');
  }

  // ============ F8-F13 老套件回归调度占位（另行执行，结果并入 acceptance-report） ============
  if (RUN('F8')) rec.record('F8-regress-sessions', false, 'DEFERRED: m2 套件独立执行（见 acceptance-report 老套件回归段）');
  if (RUN('F9')) rec.record('F9-regress-ball-collapse-wheel', false, 'DEFERRED: fix2/fix3/fix4 独立执行');
  if (RUN('F10')) rec.record('F10-regress-bili-entries', false, 'DEFERRED: fix5/fix6 独立执行');
  if (RUN('F11')) rec.record('F11-regress-background', false, 'DEFERRED: m3 独立执行');
  if (RUN('F12')) rec.record('F12-regress-rest-recover', false, 'DEFERRED: m4 独立执行');
  if (RUN('F13')) rec.record('F13-regress-llm-test', false, 'DEFERRED: fix1 独立执行');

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
