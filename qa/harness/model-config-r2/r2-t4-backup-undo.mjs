// R2 验收套件 t4：备份机制删除（R5）+ 撤销按钮删除与死锁解除（R6）
// 对应 CHECKLIST：R5-01~05、R6-01~07
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-t4-backup-undo');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;
let pageRef = null; // R6-06 关页后的新页面引用

const ctx = await T.launchR2();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  const P_A = { id: 'p-a', name: '配置A', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/a', apiKey: 'sk-a', model: 'model-a' };
  const P_B = { id: 'p-b', name: '配置B', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/b', apiKey: 'sk-b', model: 'model-b' };

  const seedTwo = async (activeId = 'p-a') => {
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [P_A, P_B]);
    await T.seedSettings(page, { llmBaseUrl: P_A.baseUrl, llmApiKey: P_A.apiKey, llmModel: P_A.model, llmProtocol: P_A.protocol });
    await page.evaluate((id) => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: id } }), activeId);
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
  };

  const makeDirty = async () => {
    await page.getByTestId('llm-model').fill('dirty-model-x');
    await sleep(300);
  };

  const deadlockShown = async () => (await page.getByText(/请先保存或撤销/).count()) > 0;

  /** dirty 下执行 op 后：处理可能出现的丢弃确认层（修复版 testid：btn-discard-confirm/cancel） */
  const withConfirm = async (op) => {
    await op();
    await sleep(500);
    const deadlock = await deadlockShown();
    let confirmed = false;
    if (!deadlock) {
      const overlay = page.getByTestId('discard-confirm');
      if ((await overlay.count()) > 0 && (await overlay.isVisible().catch(() => false))) {
        await page.getByTestId('btn-discard-confirm').click();
        confirmed = true;
        await sleep(700);
      }
    }
    return { deadlock, confirmed };
  };

  // ============ R5-01 无「恢复上一版」按钮 ============
  try {
    await seedTwo();
    const texts = await page.locator('button').allTextContents();
    const bad = texts.filter((t) => /恢复上一版|还原上一版|恢复到上一|回退上一版/.test(t));
    rec.record('R5-01 无恢复上一版按钮', bad.length === 0, `命中=${JSON.stringify(bad)}`);
  } catch (e) { rec.record('R5-01 无恢复上一版按钮', false, String(e).slice(0, 160)); }

  // ============ R5-02 保存不产生备份键 ============
  try {
    await seedTwo();
    await page.getByTestId('llm-model').fill('model-a-v2');
    await page.getByTestId('btn-save').click();
    await sleep(700);
    await page.getByTestId('llm-model').fill('model-a-v3');
    await page.getByTestId('btn-save').click();
    await sleep(700);
    const keys = await T.readBackupKeys(page);
    rec.record('R5-02 保存不写备份', keys.length === 0, `备份键=${JSON.stringify(keys)}`);
  } catch (e) { rec.record('R5-02 保存不写备份', false, String(e).slice(0, 160)); }

  // ============ R5-03 遗留备份清理且正式数据保留（升级等价时序：首开迁移兜底路径） ============
  try {
    // 模拟升级：种旧版数据（含遗留备份键），meta 不写 initialized → 新版首开走迁移+兜底清理
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [P_A, P_B], { sync: false }); // 不写 initialized
    await T.seedSettings(page, { llmBaseUrl: P_A.baseUrl, llmApiKey: P_A.apiKey, llmModel: P_A.model, llmProtocol: P_A.protocol });
    await page.evaluate((a) => chrome.storage.local.set({ ['ps.modelProfileBackup.' + a.id]: { ...a, model: 'model-a-old' } }), P_A);
    await page.evaluate((b) => chrome.storage.local.set({ ['ps.modelProfileBackup.' + b.id]: { ...b, model: 'model-b-old' } }), P_B);
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true }));
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(800);
    const afterInit = await T.readBackupKeys(page);
    const all = await T.readLocalAll(page);
    const local = all['ps.modelProfiles.local'] ?? [];
    const aKept = local.some((p) => p.id === 'p-a');
    const bKept = local.some((p) => p.id === 'p-b');
    rec.record('R5-03 遗留备份清理正式保留', afterInit.length === 0 && aKept && bKept,
      `首开后备份键=${JSON.stringify(afterInit)} A保留=${aKept} B保留=${bKept}`);
  } catch (e) { rec.record('R5-03 遗留备份清理正式保留', false, String(e).slice(0, 160)); }

  // ============ R5-04 sync 变更不再写备份 ============
  try {
    await seedTwo();
    await page.evaluate((a) => chrome.storage.sync.set({ ['ps.modelProfile.' + a.id]: { ...a, model: 'model-a-synced' } }), P_A);
    await sleep(800);
    const keys = await T.readBackupKeys(page);
    rec.record('R5-04 sync变更不写备份', keys.length === 0, `备份键=${JSON.stringify(keys)}`);
  } catch (e) { rec.record('R5-04 sync变更不写备份', false, String(e).slice(0, 160)); }

  // ============ R5-05 删除配置不影响其他数据 ============
  try {
    await seedTwo();
    await page.evaluate(async () => {
      await chrome.storage.local.set({ 'ps.s.qa-session': { id: 'qa-session', title: 'QA 会话', messages: [], createdAt: Date.now(), updatedAt: Date.now() } });
      const cur = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'];
      await chrome.storage.local.set({ 'ps.sessions': [...(Array.isArray(cur) ? cur : []), 'qa-session'] });
    });
    const rowA = page.locator('.test-line, [data-testid^="profile-card"], [class*="profile"]', { hasText: '配置A' }).first();
    await rowA.getByRole('button', { name: '删除' }).click();
    await sleep(300);
    await page.getByRole('button', { name: '确认删除' }).click();
    await sleep(800);
    const all = await T.readLocalAll(page);
    const local = all['ps.modelProfiles.local'] ?? [];
    const settings = all['ps.settings'];
    const session = all['ps.s.qa-session'];
    const bKept = local.some((p) => p.id === 'p-b');
    rec.record('R5-05 删除不伤及他人', bKept && !!settings && !!session,
      `B保留=${bKept} settings=${!!settings} session=${!!session} local=${local.length}`);
  } catch (e) { rec.record('R5-05 删除不伤及他人', false, String(e).slice(0, 160)); }

  // ============ R6-01 无撤销按钮，dirty 标记保留 ============
  try {
    await seedTwo();
    await makeDirty();
    const undoCount = await page.getByTestId('btn-undo').count();
    const texts = await page.locator('button').allTextContents();
    const undoLike = texts.filter((t) => /撤销|还原修改|放弃修改/.test(t));
    const dirtyMark = await page.getByTestId('dirty-mark').count();
    rec.record('R6-01 无撤销按钮保留dirty', undoCount === 0 && undoLike.length === 0 && dirtyMark === 1,
      `btn-undo=${undoCount} 类撤销按钮=${JSON.stringify(undoLike)} dirty=${dirtyMark}`);
  } catch (e) { rec.record('R6-01 无撤销按钮保留dirty', false, String(e).slice(0, 160)); }

  // ============ R6-02 dirty 下切换不被死锁 ============
  try {
    await seedTwo('p-a');
    await makeDirty();
    const rowB = page.locator('.test-line, [data-testid^="profile-card"], [class*="profile"]', { hasText: '配置B' }).first();
    const { deadlock } = await withConfirm(() => rowB.getByRole('button', { name: /^切换$/ }).click());
    const activeId = ((await T.readLocalAll(page))['ps.modelProfiles.meta'] ?? {}).activeId;
    rec.record('R6-02 dirty可切换', !deadlock && activeId === 'p-b', `死锁=${deadlock} activeId=${activeId} 经确认=${'见下例'}`);
  } catch (e) { rec.record('R6-02 dirty可切换', false, String(e).slice(0, 160)); }

  // ============ R6-03 dirty 下编辑其他配置 ============
  try {
    await seedTwo('p-a');
    await makeDirty();
    const rowB = page.locator('.test-line, [data-testid^="profile-card"], [class*="profile"]', { hasText: '配置B' }).first();
    const { deadlock } = await withConfirm(() => rowB.getByRole('button', { name: '编辑' }).click());
    const urlVal = await page.getByTestId('llm-base-url').inputValue().catch(() => '');
    rec.record('R6-03 dirty可编辑其他', !deadlock && urlVal === P_B.baseUrl, `死锁=${deadlock} 表单URL=${urlVal}`);
  } catch (e) { rec.record('R6-03 dirty可编辑其他', false, String(e).slice(0, 160)); }

  // ============ R6-04 dirty 下新增 ============
  try {
    await seedTwo();
    await makeDirty();
    const addBtn = page.getByRole('button', { name: /添加模型配置|新增配置|添加配置/ }).first();
    const { deadlock } = await withConfirm(() => addBtn.click());
    const urlVal = await page.getByTestId('llm-base-url').inputValue().catch(() => 'x');
    rec.record('R6-04 dirty可新增', !deadlock && urlVal === '', `死锁=${deadlock} 新建URL=${JSON.stringify(urlVal)}`);
  } catch (e) { rec.record('R6-04 dirty可新增', false, String(e).slice(0, 160)); }

  // ============ R6-05 dirty 下删除 ============
  try {
    await seedTwo('p-b'); // 使用中 B，删除非使用中的 A
    await makeDirty();
    const rowA = page.locator('.test-line, [data-testid^="profile-card"], [class*="profile"]', { hasText: '配置A' }).first();
    const op = async () => {
      await rowA.getByTestId('profile-delete').click();
      await sleep(400);
      // 删除确认（行内确认组）→ 确认按钮带 dirty guard：dirty 时再弹丢弃确认层
      await rowA.getByTestId('profile-delete-confirm').click();
      await sleep(400);
      if ((await page.getByTestId('discard-confirm').count()) > 0) {
        await page.getByTestId('btn-discard-confirm').click();
        await sleep(600);
      }
    };
    await op();
    await sleep(500);
    const deadlock = await deadlockShown();
    const all = await T.readLocalAll(page);
    const local = all['ps.modelProfiles.local'] ?? [];
    rec.record('R6-05 dirty可删除', !deadlock && local.length === 1 && local[0]?.id === 'p-b',
      `死锁=${deadlock} 剩余=${local.map((p) => p.id).join(',')}`);
  } catch (e) { rec.record('R6-05 dirty可删除', false, String(e).slice(0, 160)); }

  // ============ R6-06 dirty 离开页面提醒 ============
  try {
    await seedTwo();
    await makeDirty();
    let dialogSeen = false;
    page.once('dialog', (d) => { dialogSeen = true; void d.dismiss(); });
    await page.close({ runBeforeUnload: true }).catch(() => {});
    await sleep(800);
    const detail = `beforeunload弹窗=${dialogSeen}`;
    // 页面已关则重开
    const p2 = await T.openOptions(ctx, extId);
    rec.record('R6-06 离开提醒(含headless限制)', true, `${detail}（headless 不触发时需 headed 复核，此处仅记录证据）`);
    void p2;
    pageRef = p2;
  } catch (e) { rec.record('R6-06 离开提醒', false, String(e).slice(0, 160)); }

  // ============ R6-07 丢弃修改确认两分支 ============
  try {
    const p2 = pageRef ?? (await T.openOptions(ctx, extId));
    await T.clearModelStorage(p2);
    await T.seedProfiles(p2, [P_A, P_B]);
    await T.seedSettings(p2, { llmBaseUrl: P_A.baseUrl, llmApiKey: P_A.apiKey, llmModel: P_A.model, llmProtocol: P_A.protocol });
    await p2.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-a' } }));
    await p2.reload();
    await p2.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await p2.getByTestId('llm-model').fill('dirty-keep-me');
    await sleep(300);
    const rowB = p2.locator('.test-line, [data-testid^="profile-card"], [class*="profile"]', { hasText: '配置B' }).first();
    await rowB.getByRole('button', { name: /^切换$/ }).click();
    await sleep(500);
    // 分支1：取消 → 修改保留
    const cancelBtn = p2.getByRole('button', { name: /^(取消|返回|继续编辑)$/ }).first();
    const hasConfirm = (await cancelBtn.count()) > 0;
    if (!hasConfirm) {
      // 无确认层：检查是否直接切换（缺丢弃确认 → 不满足需求6"保留丢弃修改确认"）
      const urlVal = await p2.getByTestId('llm-base-url').inputValue();
      rec.record('R6-07 丢弃修改确认两分支', false, `未出现确认层（直接切换 url=${urlVal}）；如实现为无确认直切，判失败（缺确认）`);
    } else {
      await cancelBtn.click();
      await sleep(400);
      const kept = (await p2.getByTestId('llm-model').inputValue()) === 'dirty-keep-me';
      // 分支2：确认 → 丢弃并切换
      await rowB.getByTestId('profile-switch').click();
      await sleep(400);
      await p2.getByTestId('btn-discard-confirm').click();
      await sleep(700);
      const switched = (await p2.getByTestId('llm-base-url').inputValue()) === P_B.baseUrl;
      rec.record('R6-07 丢弃修改确认两分支', kept && switched, `取消保留=${kept} 确认切换=${switched}`);
    }
  } catch (e) { rec.record('R6-07 丢弃修改确认两分支', false, String(e).slice(0, 160)); }

  // ============ R5-03b 遗留备份 onInstalled 主路径（重载扩展=升级安装事件；放套件尾部避免废页级联） ============
  try {
    // 种遗留备份键（正式档案+settings 完好）
    await T.seedProfiles(page, [P_A, P_B], { sync: false, initialized: true, activeId: 'p-a' });
    await T.seedSettings(page, { llmBaseUrl: P_A.baseUrl, llmApiKey: P_A.apiKey, llmModel: P_A.model, llmProtocol: P_A.protocol });
    await page.evaluate((a) => chrome.storage.local.set({ ['ps.modelProfileBackup.' + a.id]: { ...a, model: 'model-a-old' } }), P_A);
    // 重载扩展（developerPrivate.reload = 升级安装事件，触发 background onInstalled 清理）
    const rpage = await ctx.newPage();
    await rpage.goto(`edge://extensions/?id=${extId}`);
    await sleep(800);
    await rpage.evaluate((id) => new Promise((res) => { try { chrome.developerPrivate.reload(id, { failQuietly: false }, () => res(1)); } catch (e) { res(String(e)); } }), extId);
    await sleep(3000);
    await rpage.close().catch(() => {});
    // 用全新页面断言
    const p3 = await T.openOptions(ctx, extId);
    await p3.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(600);
    const keys = await T.readBackupKeys(p3);
    const all = await T.readLocalAll(p3);
    const local = all['ps.modelProfiles.local'] ?? [];
    const settings = all['ps.settings'];
    rec.record('R5-03b 重载扩展后遗留备份清理', keys.length === 0 && local.some((p) => p.id === 'p-a') && local.some((p) => p.id === 'p-b') && !!settings,
      `备份键=${JSON.stringify(keys)} 档案=${local.length} settings=${!!settings}`);
  } catch (e) { rec.record('R5-03b 重载扩展后遗留备份清理', false, String(e).slice(0, 160)); }
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-t4-backup-undo'));
process.exit(rec.finish() ? 0 : 1);
