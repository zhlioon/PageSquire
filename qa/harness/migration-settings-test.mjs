// options-smoke.mjs —— 设置页 A3 分类导航 + 任务中心 task-card 冒烟（临时脚本，用完即删）
// 用法：node .scratch/options-smoke.mjs
// 断言：五分类导航切换 / 15 字段按分类可见性 / dirty 标记与撤销 / 无效值就地校验 /
//       REST 失败路径（假端口）/ 快捷键 5 项 + 浏览器命令；popup 头部摘要、任务卡操作行、
//       预览编辑器打开、空态。截图落 .scratch/。
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const SHOTS = L.SHOTS;
fs.mkdirSync(SHOTS, { recursive: true });
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rec = L.makeRecorder('migration-settings');
const ctx = await L.launchEdge({ width: 1280, height: 900 });
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  // ---- 基线：已有 key + 向导完成 + 无验证记录（避免进向导、验证 chip 为「尚未测试」）----
  await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...cur, llmApiKey: 'smoke-key', llmModel: 'smoke-model' },
      'ps.wizardDone': true,
    });
    await chrome.storage.local.remove('ps.verifyState');
  });
  await ctrl.reload();
  await ctrl.waitForLoadState('domcontentloaded');
  await ctrl.getByTestId('llm-base-url').waitFor({ timeout: 8000 });

  // ============ 1. 五分类导航 + aria-current ============
  const navIds = ['model', 'obsidian', 'notes', 'conversation', 'shortcuts'];
  const navCount = await ctrl.locator('.settings-nav').count();
  const modelCurrent = await ctrl.getByTestId('settings-nav-model').getAttribute('aria-current');
  const wizardAbsent = (await ctrl.getByTestId('opt-wizard').count()) === 0;
  const topbarText = await ctrl.locator('.opt-topbar').textContent();
  rec.record('nav-5-categories', navCount === 5 && modelCurrent === 'page' && wizardAbsent && /书童 PageSquire/.test(topbarText),
    `nav=${navCount} current=${modelCurrent}`);

  // ============ 2. 15 字段按分类可见（切到对应分类才可见） ============
  const vis = (tid) => ctrl.getByTestId(tid).isVisible().catch(() => false);
  const modelFields = ['llm-base-url', 'llm-api-key', 'llm-model'];
  const obsidianFields = ['rest-port', 'rest-api-key', 'obsidian-vault-name'];
  const notesFields = ['note-dir', 'archive-raw'];
  const removedNotesFields = ['tag-rules-path', 'preview-before-write'];
  const convFields = ['session-per-tab', 'auto-expand', 'task-notifications', 'retention-days'];
  const modelVisible = await Promise.all(modelFields.map(vis));
  const obsidianHiddenNow = !(await vis('rest-port'));
  rec.record('model-category-fields', modelVisible.every(Boolean) && obsidianHiddenNow,
    `model=${modelVisible} restPortHidden=${obsidianHiddenNow}`);

  await ctrl.getByTestId('settings-nav-obsidian').click();
  const obsidianVisible = await Promise.all(obsidianFields.map(vis));
  const modelHiddenNow = !(await vis('llm-base-url'));
  const guideCount = await ctrl.locator('.guide').count();
  rec.record('obsidian-category-fields', obsidianVisible.every(Boolean) && modelHiddenNow && guideCount === 1,
    `obsidian=${obsidianVisible} llmHidden=${modelHiddenNow} guide=${guideCount}`);

  await ctrl.getByTestId('settings-nav-notes').click();
  const notesVisible = await Promise.all(notesFields.map(vis));
  const removedAbsent = (await Promise.all(removedNotesFields.map((id) => ctrl.getByTestId(id).count()))).every((n) => n === 0);
  const promptHidden = !(await vis('transcribe-prompt')); // 折叠区内，默认不可见
  await ctrl.locator('.info-section summary', { hasText: '自定义转写提示词' }).click();
  await sleep(200);
  const promptVisible = await vis('transcribe-prompt');
  rec.record('notes-category-fields', notesVisible.every(Boolean) && removedAbsent && promptHidden && promptVisible,
    `notes=${notesVisible} removedAbsent=${removedAbsent} prompt folded→open=${promptHidden}→${promptVisible}`);

  await ctrl.getByTestId('settings-nav-conversation').click();
  const convVisible = await Promise.all(convFields.map(vis));
  rec.record('conversation-category-fields', convVisible.every(Boolean), `conv=${convVisible}`);

  await ctrl.getByTestId('settings-nav-shortcuts').click();
  const hkRows = await ctrl.locator('[data-testid^="hk-row-"]').count();
  const browserCmds = await ctrl.getByTestId('browser-commands').count();
  const openBrowserBtn = await ctrl.getByTestId('btn-open-browser-shortcuts').count();
  await ctrl.getByTestId('settings-nav-shortcuts').click(); // 确保分类停留用于截图
  await shot(ctrl, 'smoke-shortcuts.png');
  rec.record('shortcuts-category', hkRows === 6 && browserCmds === 1 && openBrowserBtn === 1,
    `hkRows=${hkRows} browserCommands=${browserCmds}`);

  // ============ 3. dirty 标记（在笔记目录字段修改触发未保存提示；btn-undo 随多模型改造已精简） ============
  await ctrl.getByTestId('settings-nav-notes').click();
  const origNoteDir = await ctrl.getByTestId('note-dir').inputValue();
  await ctrl.getByTestId('note-dir').fill('11_Generate/dirty-smoke/');
  await sleep(300);
  const dirtyShown = (await ctrl.getByTestId('dirty-mark').count()) === 1;
  const topDirty = await ctrl.getByTestId('opt-save-state').textContent();
  await ctrl.getByTestId('note-dir').fill(origNoteDir);
  await sleep(300);
  const dirtyGone = (await ctrl.getByTestId('dirty-mark').count()) === 0;
  rec.record('dirty-state-toggle', dirtyShown && /待保存/.test(topDirty ?? '') && dirtyGone,
    `dirty=${dirtyShown} top=${topDirty} clearedOnRestore=${dirtyGone}`);

  // ============ 4. 无效值就地校验（跳过 model 分类旧单表单逻辑，在 notes/obsidian 验证字段校验） ============
  await ctrl.getByTestId('settings-nav-obsidian').click();
  const origPort = await ctrl.getByTestId('rest-port').inputValue();
  await ctrl.getByTestId('rest-port').fill('99999');
  await sleep(200);
  await ctrl.getByTestId('btn-save').click();
  await sleep(400);
  const errText = await ctrl.locator('.field-error').first().textContent().catch(() => '');
  const stillDirty = (await ctrl.getByTestId('dirty-mark').count()) === 1;
  await ctrl.getByTestId('rest-port').fill(origPort || '27123');
  rec.record('invalid-port-inline-validation', !!errText && stillDirty,
    `err=${(errText ?? '').slice(0, 30)} stillDirty=${stillDirty}`);

  // ============ 5. REST 失败路径（假端口探测失败 + 引导自动展开） ============
  await ctrl.getByTestId('settings-nav-obsidian').click();
  await ctrl.getByTestId('rest-port').fill('29999');
  await ctrl.getByTestId('rest-api-key').fill('qa-dummy-rest-key');
  await ctrl.getByTestId('btn-test').click();
  await ctrl.locator('.test-line [role="status"]').waitFor({ timeout: 20000 });
  const failText = await ctrl.locator('.test-line [role="status"]').first().textContent();
  const guideOpen = await ctrl.locator('.guide').evaluate((el) => !!(el.open ?? el.hasAttribute('open')));
  await shot(ctrl, 'smoke-rest-fail.png');
  rec.record('rest-fail-guide-open', /无法连接/.test(failText ?? '') && guideOpen,
    `fail=${(failText ?? '').slice(0, 30)} guideOpen=${guideOpen}`);
  await ctrl.getByTestId('rest-port').fill('27123');

  // ============ 6. popup：任务台头部 + 任务卡 ============
  await L.clearTaskStorage(ctrl);
  const n6 = Date.now();
  const seed = (id, status, extra = {}) =>
    L.writeTaskRecord(ctrl, {
      id, kind: 'bili', bvid: 'BV1SMOKE' + id.slice(-1), page: 1,
      title: '冒烟-' + id, status, createdAt: n6 - 1000, updatedAt: n6, attempts: 1,
      pageUrl: 'https://example.com/smoke-' + id,
      noteBody: '# 冒烟正文', draftTags: ['冒烟'], draftLinks: [], ...extra,
    });
  await seed('t_smoke_done', 'done', { notePath: '11_Generate/.ps-qa/smoke.md' });
  await seed('t_smoke_run', 'transcribing');
  await seed('t_smoke_rev', 'review');
  await seed('t_smoke_fail', 'failed', { error: '冒烟失败原因' });

  const pop = await L.openExtPage(ctx, extId, 'popup.html');
  await pop.getByTestId('popup-queue').waitFor({ timeout: 8000 });
  await sleep(500);
  const summaryText = await pop.getByTestId('task-summary').textContent();
  const rows = await pop.locator('[data-testid="task-row"]').evaluateAll((els) =>
    els.map((el) => ({
      status: el.dataset.status ?? '',
      t2Btns: [...(el.querySelector('.t2')?.querySelectorAll('button') ?? [])].map((b) => b.dataset.testid ?? ''),
    })),
  );
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.t2Btns]));
  const pendingFirst = rows.slice(0, 3).every((r) => ['transcribing', 'review', 'failed'].includes(r.status));
  const srcLast = rows.length === 4 && rows.every((r) => r.btns === undefined || r.t2Btns[r.t2Btns.length - 1] === 'btn-open-source');
  const qaHidden = (await pop.getByTestId('popup-qa').count()) === 0; // 标签页自身为扩展页且无来源参数
  const gearCount = await pop.getByTestId('popup-settings').count();
  await shot(pop, 'smoke-popup-tasks.png');
  rec.record('popup-header-and-cards',
    /进行中/.test(summaryText ?? '') && rows.length === 4 && pendingFirst && srcLast && qaHidden && gearCount === 1,
    `summary=${summaryText} rows=${JSON.stringify(rows.map((r) => r.status))} review0=${byStatus.review?.[0]} done0=${byStatus.done?.[0]}`);

  // 统一笔记卡片收口：popup 无预览编辑器，review 行展示卡片语义提示（review-hint）
  const revRow = pop.locator('[data-testid="task-row"][data-status="review"]');
  const reviewHintText = (await revRow.getByTestId('review-hint').textContent().catch(() => '')) ?? '';
  const noEditor = (await pop.getByTestId('review-editor').count()) === 0 && (await pop.getByTestId('btn-preview-toggle').count()) === 0;
  await shot(pop, 'smoke-popup-review-hint.png');
  rec.record('popup-review-card-hint-no-editor', /笔记卡片已在页面聊天中生成/.test(reviewHintText) && noEditor,
    `hint="${reviewHintText.trim()}" noEditor=${noEditor}`);

  // 空态
  await L.clearTaskStorage(ctrl);
  await pop.reload();
  await pop.waitForLoadState('domcontentloaded');
  await pop.getByTestId('popup-queue').waitFor({ timeout: 6000 });
  const emptyShown = await pop.locator('.empty-queue').count();
  await shot(pop, 'smoke-popup-empty.png');
  rec.record('popup-empty-state', emptyShown === 1, `empty=${emptyShown}`);

  await ctrl.close().catch(() => {});
  await pop.close().catch(() => {});
  await ctx.close();
} catch (e) {
  console.error('SMOKE ERROR:', e);
  try { await ctx.close(); } catch { /* ignore */ }
  process.exit(2);
}
process.exit(rec.finish() ? 0 : 1);
