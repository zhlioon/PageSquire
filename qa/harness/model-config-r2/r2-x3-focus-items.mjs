// R2 补充套件 x3：负责人自报边界复核
// X1 编辑「同入口多套餐」已保存配置的回显与保存完整性
// X2 选套餐时模型不在新候选集被清空（设计取舍：候选立即可选、无数据丢失）
// X3 丢弃确认层 Esc 仅层内焦点生效 + 打开时聚焦取消
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-x3-focus-items');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;

const ctx = await T.launchR2();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  const P_MM = { id: 'p-mm', name: 'MiniMax 多套餐', provider: 'MiniMax', protocol: 'chat-completions', baseUrl: 'https://api.minimax.cn/v1', apiKey: 'sk-mm', model: 'abab6.5s-chat' };
  const seedMM = async () => {
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [P_MM]);
    await T.seedSettings(page, { llmBaseUrl: P_MM.baseUrl, llmApiKey: P_MM.apiKey, llmModel: P_MM.model, llmProtocol: P_MM.protocol });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-mm' } }));
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
  };

  // ============ X1 多套餐已存配置编辑回显 + 保存不破坏 ============
  try {
    await seedMM();
    const row = T.profileRow(page, /MiniMax 多套餐/);
    await row.getByTestId('profile-edit').click();
    await sleep(500);
    const preset = await T.presetControl(page);
    const display = await T.controlDisplay(page, preset);
    const url = await page.getByTestId('llm-base-url').inputValue();
    const model = await page.getByTestId('llm-model').inputValue();
    const key = await page.getByTestId('llm-api-key').inputValue();
    await shot(page, 'x1-multi-plan-edit.png');
    // 回显「已识别厂家，请选择套餐」，数据不丢
    const echoOk = /已识别/.test(display) && /请选择套餐/.test(display);
    const dataOk = url === P_MM.baseUrl && model === P_MM.model && key === P_MM.apiKey;
    // 保存后数据完整（档案不变）
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const local = ((await T.readLocalAll(page))['ps.modelProfiles.local']) ?? [];
    const after = local.find((p) => p.id === 'p-mm');
    const saveOk = after && after.baseUrl === P_MM.baseUrl && after.model === P_MM.model && after.apiKey === P_MM.apiKey;
    rec.record('X1 多套餐已存配置编辑回显与保存', echoOk && dataOk && saveOk,
      `回显=${JSON.stringify(display)} url=${url === P_MM.baseUrl} model=${model === P_MM.model} key=${key === P_MM.apiKey} 保存后档案完整=${saveOk}`);
  } catch (e) { rec.record('X1 多套餐已存配置编辑回显与保存', false, String(e).slice(0, 160)); }

  // ============ X2 选套餐清模型（设计取舍）+ 候选立即可选 + 无数据丢失 ============
  try {
    await seedMM();
    const row = T.profileRow(page, /MiniMax 多套餐/);
    await row.getByTestId('profile-edit').click();
    await sleep(500);
    const preset = await T.presetControl(page);
    // 当前候选（MiniMax 国内 chat-completions）
    const candBefore = await page.evaluate(() => [...document.querySelectorAll('#model-id-options option')].map((o) => o.value));
    // 切换到 MiniMax（国内版·Coding 套餐）
    const v = await preset.evaluate((el) => {
      const o = [...el.options].find((o2) => /MiniMax（国内版·Coding 套餐）/.test(o2.textContent) && o2.value);
      return o ? o.value : '';
    });
    await preset.selectOption(v);
    await sleep(500);
    const modelAfter = await page.getByTestId('llm-model').inputValue();
    const candAfter = await page.evaluate(() => [...document.querySelectorAll('#model-id-options option')].map((o) => o.value));
    const urlAfter = await page.getByTestId('llm-base-url').inputValue();
    const keyAfter = await page.getByTestId('llm-api-key').inputValue();
    await shot(page, 'x2-plan-switch-model-cleared.png');
    // 新候选应属于 Coding 套餐（MiniMax Coding 模型集，且与原候选不同源）
    const codingModels = T.loadPresets()
      .filter((p) => /MiniMax/.test(p.provider) && /coding/i.test(p.id) && p.protocol === 'chat-completions')
      .flatMap((p) => p.models);
    const candIsCoding = candAfter.length > 0 && candAfter.every((m) => codingModels.includes(m));
    rec.record('X2 选套餐清模型且候选立即可选', modelAfter === '' && candAfter.length > 0 && candIsCoding && urlAfter && keyAfter === P_MM.apiKey,
      `模型清空=${modelAfter === ''} 新候选数=${candAfter.length} 属Coding套餐=${candIsCoding} URL=${urlAfter}（Key 同域名保留=${keyAfter === P_MM.apiKey}）`);
  } catch (e) { rec.record('X2 选套餐清模型且候选立即可选', false, String(e).slice(0, 160)); }

  // ============ X3 确认层 Esc 仅层内焦点生效 + 聚焦取消 ============
  try {
    await seedMM();
    // 切换按钮只存在于非 active 卡片：补一份 active 的其他配置
    const P_OTHER = { id: 'p-other', name: '备用配置', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/other', apiKey: 'sk-o', model: 'm-o' };
    await T.seedProfiles(page, [P_MM, P_OTHER]);
    await page.evaluate((id) => chrome.storage.local.set({ 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: id } }), 'p-other');
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    await page.getByTestId('llm-model').fill('dirty-esc-test');
    await sleep(300);
    const row2 = T.profileRow(page, /MiniMax 多套餐/);
    await row2.getByTestId('profile-switch').click();
    await sleep(500);
    const overlay = page.getByTestId('discard-confirm');
    const overlayOpen = await overlay.count();
    // 打开时焦点在「取消」按钮
    const focusOnCancel = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    // Esc（焦点在取消按钮，层内）→ 层关闭，未切换
    await page.keyboard.press('Escape');
    await sleep(400);
    const closedByEsc = (await overlay.count()) === 0;
    const notSwitched = (await page.getByTestId('llm-model').inputValue()) === 'dirty-esc-test';
    // 焦点在层外时 Esc 不应关闭层
    await row2.getByTestId('profile-switch').click();
    await sleep(400);
    await page.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
    await page.keyboard.press('Escape');
    await sleep(400);
    const staysOpenWhenFocusOutside = (await overlay.count()) === 1;
    // 收尾：取消层
    await page.getByTestId('btn-discard-cancel').click().catch(() => {});
    await shot(page, 'x3-esc-confirm.png');
    rec.record('X3 确认层Esc层内生效且聚焦取消', overlayOpen === 1 && focusOnCancel === 'btn-discard-cancel' && closedByEsc && notSwitched && staysOpenWhenFocusOutside,
      `打开时焦点=${focusOnCancel} 层内Esc关闭=${closedByEsc} 未切换=${notSwitched} 层外Esc不关闭=${staysOpenWhenFocusOutside}`);
  } catch (e) { rec.record('X3 确认层Esc层内生效且聚焦取消', false, String(e).slice(0, 160)); }
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-x3-focus-items'));
process.exit(rec.finish() ? 0 : 1);
