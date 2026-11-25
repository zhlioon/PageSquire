// R2 验收套件 t6：已保存配置列表边界（R10）+ 同步开关（G-02）+ 设置保存一致（G-08）
// 对应 CHECKLIST：R10-01~08、G-02、G-08
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-t6-profile-list');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;

const ctx = await T.launchR2();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  const mkProfile = (i) => ({
    id: `p-list-${i}`,
    name: `w${i} 配置`,
    provider: '自定义',
    protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:9/list${i}`,
    apiKey: `sk-list-${i}`,
    model: `model-${i}`,
  });

  const seedN = async (n, activeName = null) => {
    const profiles = Array.from({ length: n }, (_, i) => mkProfile(i + 1));
    await T.clearModelStorage(page);
    if (n > 0) {
      await T.seedProfiles(page, profiles);
      const active = activeName ? profiles.find((p) => p.name === activeName) : profiles[0];
      await T.seedSettings(page, { llmBaseUrl: active.baseUrl, llmApiKey: active.apiKey, llmModel: active.model, llmProtocol: active.protocol });
      await page.evaluate((id) => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: id } }), active.id);
    } else {
      await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true }));
    }
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    return profiles;
  };

  /** 配置卡片 locator（修复版 testid：profile-card） */
  const cards = async () => {
    for (const sel of ['[data-testid="profile-card"]', '.profile-card']) {
      const loc = page.locator(sel);
      try {
        await loc.first().waitFor({ state: 'attached', timeout: 1500 });
        return { loc, sel };
      } catch { /* 下一个候选 */ }
    }
    return { loc: page.locator('[data-testid="profile-card"]'), sel: 'profile-card' };
  };
  const cardCount = async () => (await cards()).loc.count();
  /** 可见卡片数（折叠实现可能是隐藏或移除 DOM，两种都算未展示） */
  const visibleCardCount = async () => {
    const { loc } = await cards();
    const n = await loc.count();
    let vis = 0;
    for (let i = 0; i < n; i++) if (await loc.nth(i).isVisible().catch(() => false)) vis++;
    return vis;
  };
  const expandBtn = () => page.getByRole('button', { name: /展开|显示全部|查看全部|更多配置|收起/ }).first();
  const counterText = async () => {
    const full = await page.textContent('.settings-section[aria-label="AI 模型设置"], section:has(#llm-base-url)').catch(() => '');
    const m = (full ?? '').match(/已保存\s*(\d+)\s*\/\s*20/);
    return m ? `${m[1]}/20` : null;
  };

  // ============ R10-01 空列表 ============
  try {
    await seedN(0);
    const count = await cardCount();
    const counter = await counterText();
    const expand = await expandBtn().count();
    await shot(page, 'r10-01-empty.png');
    rec.record('R10-01 空列表如实', count === 0 && counter === '0/20' && expand === 0,
      `卡片=${count} 计数=${counter} 折叠入口=${expand}`);
  } catch (e) { rec.record('R10-01 空列表如实', false, String(e).slice(0, 160)); }

  // ============ R10-02 一份：卡片要素 ============
  try {
    await seedN(1);
    const count = await cardCount();
    const text = (await (await cards()).loc.first().textContent()) ?? '';
    rec.record('R10-02 单卡片要素', count === 1 && /w1 配置/.test(text) && /model-1/.test(text) && /使用中/.test(text),
      `卡片=${count} 文本=${JSON.stringify(text.slice(0, 120))}`);
  } catch (e) { rec.record('R10-02 单卡片要素', false, String(e).slice(0, 160)); }

  // ============ R10-03 三份无折叠入口 ============
  try {
    await seedN(3);
    const vis = await visibleCardCount();
    const expand = await expandBtn().count();
    rec.record('R10-03 三份全见无折叠', vis === 3 && expand === 0, `可见=${vis} 折叠入口=${expand}`);
  } catch (e) { rec.record('R10-03 三份全见无折叠', false, String(e).slice(0, 160)); }

  // ============ R10-04 四份默认 3 + 折叠入口 ============
  try {
    await seedN(4);
    const vis = await visibleCardCount();
    const expand = await expandBtn().isVisible().catch(() => false);
    const counter = await counterText();
    await shot(page, 'r10-04-four.png');
    rec.record('R10-04 四份默认三+折叠', vis === 3 && expand, `可见=${vis} 折叠入口=${expand} 计数=${counter}`);
  } catch (e) { rec.record('R10-04 四份默认三+折叠', false, String(e).slice(0, 160)); }

  // ============ R10-05 当前配置在折叠外仍可见 ============
  try {
    await seedN(4, 'w4 配置'); // 名称序 w1<w2<w3<w4，使用中的排最后（折叠外）
    const { loc } = await cards();
    const activeVisibleBefore = await loc.evaluateAll((els) =>
      els.filter((el) => /使用中/.test(el.textContent ?? '')).every((el) => el.offsetParent !== null || el.getClientRects().length > 0),
    ).catch(() => false);
    const visBefore = await visibleCardCount();
    // 展开收起
    await expandBtn().click();
    await sleep(400);
    const visExpanded = await visibleCardCount();
    await expandBtn().click();
    await sleep(400);
    const visCollapsed = await visibleCardCount();
    await shot(page, 'r10-05-active-outside.png');
    rec.record('R10-05 折叠外当前配置可见', activeVisibleBefore && visBefore === 3 && visExpanded === 4 && visCollapsed === 3,
      `使用中在默认视图可见=${activeVisibleBefore} 默认=${visBefore} 展开=${visExpanded} 收起=${visCollapsed}`);
  } catch (e) { rec.record('R10-05 折叠外当前配置可见', false, String(e).slice(0, 160)); }

  // ============ R10-06 展开删除 + 折叠状态收敛 ============
  try {
    await seedN(4);
    await expandBtn().click();
    await sleep(400);
    const row = (await cards()).loc.filter({ hasText: 'w4 配置' }).first();
    await row.getByRole('button', { name: '删除' }).click();
    await sleep(300);
    const confirmText = await page.textContent('body');
    await page.getByRole('button', { name: '确认删除' }).click();
    await sleep(800);
    const counter = await counterText();
    const vis = await visibleCardCount();
    const expand = await expandBtn().isVisible().catch(() => false);
    rec.record('R10-06 删除后计数与折叠收敛', counter === '3/20' && vis === 3 && expand === false,
      `计数=${counter} 可见=${vis} 折叠入口=${expand}（确认层含同步说明=${/同步/.test(confirmText ?? '')}）`);
  } catch (e) { rec.record('R10-06 删除后计数与折叠收敛', false, String(e).slice(0, 160)); }

  // ============ R10-07 操作后焦点保持 ============
  try {
    await seedN(4);
    const focusAfter = async () => page.evaluate(() => document.activeElement?.tagName ?? 'none');
    await expandBtn().click();
    await sleep(300);
    const f1 = await focusAfter();
    await expandBtn().click();
    await sleep(300);
    const f2 = await focusAfter();
    const row = (await cards()).loc.filter({ hasText: 'w3 配置' }).first();
    await row.getByRole('button', { name: '编辑' }).click();
    await sleep(300);
    const f3 = await focusAfter();
    const ok = [f1, f2, f3].every((f) => f && f !== 'BODY' && f !== 'none');
    rec.record('R10-07 操作后焦点保持', ok, `展开后=${f1} 收起后=${f2} 编辑后=${f3}`);
  } catch (e) { rec.record('R10-07 操作后焦点保持', false, String(e).slice(0, 160)); }

  // ============ R10-08 二十份上限 ============
  try {
    await seedN(20);
    const counter = await counterText();
    const addBtn = page.getByRole('button', { name: /添加模型配置|新增配置|添加配置/ }).first();
    const disabled = await addBtn.isDisabled().catch(() => false);
    let notice = '';
    if (!disabled) {
      await addBtn.click().catch(() => {});
      await sleep(400);
      notice = (await page.textContent('body'))?.match(/最多保存 20 份[^<"]*/)?.[0] ?? '';
    }
    await shot(page, 'r10-08-twenty.png');
    rec.record('R10-08 二十份上限', counter === '20/20' && (disabled || /20 份/.test(notice)),
      `计数=${counter} 添加禁用=${disabled} 提示=${JSON.stringify(notice.slice(0, 60))}`);
  } catch (e) { rec.record('R10-08 二十份上限', false, String(e).slice(0, 160)); }

  // ============ G-02 同步开关（默认勾选可取消：种子为同步态档案） ============
  try {
    const profiles = await seedN(1);
    // 改种为同步态：档案写 sync 区 + meta.sync=true（模拟已开启同步的用户默认态）
    await page.evaluate((ps) => chrome.storage.sync.set(Object.fromEntries(ps.map((p) => ['ps.modelProfile.' + p.id, p]))), profiles);
    await page.evaluate((id) => chrome.storage.local.set({ 'ps.modelProfiles.meta': { sync: true, initialized: true, activeId: id } }), profiles[0].id);
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(500);
    const box = page.locator('input[type="checkbox"]').first(); // AI 模型分类首个 checkbox = 同步开关
    const checkedDefault = await box.isChecked();
    await box.setChecked(false);
    await page.getByTestId('btn-save').click();
    await sleep(1000);
    const all = await T.readLocalAll(page);
    const meta = all['ps.modelProfiles.meta'] ?? {};
    const local = all['ps.modelProfiles.local'] ?? [];
    // 云端=chrome.storage.sync 区（readLocalAll 只读 local，须单独取）
    const syncKeys = await page.evaluate(async () =>
      Object.keys(await chrome.storage.sync.get(null)).filter((k) => k.startsWith('ps.modelProfile.')),
    );
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(500);
    const checkedAfter = await page.locator('input[type="checkbox"]').first().isChecked();
    rec.record('G-02 同步开关默认开可关', checkedDefault === true && meta.sync === false && local.length === 1 && syncKeys.length >= 1 && checkedAfter === false,
      `默认=${checkedDefault} meta.sync=${meta.sync} 本机副本=${local.length} 云端保留=${syncKeys.length} 重开勾选=${checkedAfter}`);
  } catch (e) { rec.record('G-02 同步开关默认开可关', false, String(e).slice(0, 160)); }

  // ============ G-08 保存一致（修复版架构：LLM 配置落档案，ps.settings 只存非模型设置） ============
  try {
    const profiles = await seedN(1);
    await page.getByTestId('llm-model').fill('g08-model');
    await page.getByTestId('settings-nav-notes').click();
    await sleep(300);
    await page.locator('#setting-noteDir, [data-testid="note-dir"]').first().fill('99_QA/');
    await page.getByTestId('btn-save').click();
    await sleep(1000);
    const st = ((await T.readLocalAll(page))['ps.settings']) ?? {};
    const local = ((await T.readLocalAll(page))['ps.modelProfiles.local']) ?? [];
    const active = local.find((p) => p.id === profiles[0].id);
    rec.record('G-08 设置保存一致', st.noteDir === '99_QA/' && !!st.restPort && active?.model === 'g08-model',
      `noteDir=${st.noteDir} 档案model=${active?.model}（ps.settings 不再存 LLM 字段=修复版设计）`);
  } catch (e) { rec.record('G-08 设置保存一致', false, String(e).slice(0, 160)); }
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-t6-profile-list'));
process.exit(rec.finish() ? 0 : 1);
