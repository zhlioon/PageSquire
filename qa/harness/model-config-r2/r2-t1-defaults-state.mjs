// R2 验收套件 t1：新建默认值（R1）、厂家/套餐选择状态（R2）、向导回归（G-05）
// 对应 CHECKLIST：R1-01~06、R2-01~05、G-05
// 说明：修复实现可能改变控件形态，定位器经 presetControl/addButton 等 helper 兜底；
//       执行时可按实际 DOM 调整定位器，但不得修改断言预期。
import * as T from './lib-r2.mjs';

const { L } = T;
const rec = T.makeRecorder('r2-t1-defaults-state');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;

const ctx = await T.launchR2(); // fresh profile，PS_DIST=dist
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  /** 重置到「全新安装」状态并刷新页面 */
  const freshInstall = async () => {
    await T.clearModelStorage(page);
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await sleep(400);
  };
  /** 种入一份配置与向导完成标记，刷新后进入常规设置页 */
  const seedOne = async (profile, extraSettings = {}) => {
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [profile]);
    await T.seedSettings(page, { llmApiKey: profile.apiKey, llmBaseUrl: profile.baseUrl, llmModel: profile.model, llmProtocol: profile.protocol, ...extraSettings });
    await T.seedSettings(page, {}); // 占位：保持 key 等不覆盖
    await page.evaluate((done) => chrome.storage.local.set({ 'ps.wizardDone': done }), true);
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await sleep(400);
  };

  const val = (tid) => page.getByTestId(tid).inputValue().catch(() => null);
  const CUSTOM = { id: 'p-custom-1', name: '自建中转', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-test-custom', model: 'my-model-1' };

  // ============ R1-01 全新安装：字段实际值为空 ============
  try {
    await T.clearModelStorage(page);
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true }));
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    const url = await val('llm-base-url');
    const model = await val('llm-model');
    const noZhipu = !(url ?? '').includes('open.bigmodel.cn') && !(model ?? '').includes('glm-5.3-flash');
    rec.record('R1-01 全新安装字段为空', url === '' && model === '' && noZhipu, `url=${JSON.stringify(url)} model=${JSON.stringify(model)}`);
  } catch (e) { rec.record('R1-01 全新安装字段为空', false, String(e).slice(0, 160)); }

  // ============ R1-02 添加模型配置：初始为空 ============
  try {
    await seedOne(CUSTOM);
    const addBtn = page.getByRole('button', { name: /添加模型配置|新增配置|添加配置/ }).first();
    await addBtn.click();
    await sleep(400);
    const url = await val('llm-base-url');
    const model = await val('llm-model');
    const key = await val('llm-api-key');
    const name = await page.locator('#setting-modelName').inputValue().catch(() => null);
    // 0.4.4：新建态不渲染「配置名称」（自动命名），字段缺席（null）同属「初始为空」口径
    rec.record('R1-02 新建配置初始为空', url === '' && model === '' && key === '' && (name ?? '') === '',
      `url=${JSON.stringify(url)} model=${JSON.stringify(model)} key=${JSON.stringify(key)} name=${JSON.stringify(name)}`);
    await shot(page, 'r1-02-new-profile.png');
  } catch (e) { rec.record('R1-02 新建配置初始为空', false, String(e).slice(0, 160)); }

  // ============ R1-03 占位提示不伪装已填值 ============
  try {
    const phUrl = await page.getByTestId('llm-base-url').getAttribute('placeholder');
    const phModel = await page.getByTestId('llm-model').getAttribute('placeholder');
    const bad = [phUrl, phModel].filter((p) => /open\.bigmodel\.cn|glm-5\.3-flash/.test(p ?? ''));
    await shot(page, 'r1-03-placeholders.png');
    rec.record('R1-03 占位提示中性', bad.length === 0, `phUrl=${JSON.stringify(phUrl)} phModel=${JSON.stringify(phModel)} 违规=${bad.length}`);
  } catch (e) { rec.record('R1-03 占位提示中性', false, String(e).slice(0, 160)); }

  // ============ R1-04 旧默认值存量迁移不丢 ============
  try {
    await T.clearModelStorage(page);
    await T.seedSettings(page, { llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', llmModel: 'glm-5.3-flash', llmApiKey: 'sk-legacy-key' });
    // meta 不写 → initialized=false，触发首次迁移
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true }));
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(600);
    const url = await val('llm-base-url');
    const model = await val('llm-model');
    const key = await val('llm-api-key');
    const all = await T.readLocalAll(page);
    const local = all['ps.modelProfiles.local'] ?? [];
    const migrated = local.find((p) => p.name === '原有模型配置');
    const okMigrated = !!migrated && migrated.baseUrl === 'https://open.bigmodel.cn/api/paas/v4' && migrated.model === 'glm-5.3-flash' && migrated.apiKey === 'sk-legacy-key';
    rec.record('R1-04 旧默认存量迁移不丢', url === 'https://open.bigmodel.cn/api/paas/v4' && model === 'glm-5.3-flash' && key === 'sk-legacy-key' && okMigrated,
      `url=${url} model=${model} 档案=${migrated ? JSON.stringify({ b: migrated.baseUrl, m: migrated.model }) : '无'}`);
  } catch (e) { rec.record('R1-04 旧默认存量迁移不丢', false, String(e).slice(0, 160)); }

  // ============ R1-05 已保存配置重开不被清空 ============
  try {
    await seedOne(CUSTOM);
    const url = await val('llm-base-url');
    const model = await val('llm-model');
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    const url2 = await val('llm-base-url');
    const model2 = await val('llm-model');
    rec.record('R1-05 已保存配置重开不变', url === CUSTOM.baseUrl && url2 === CUSTOM.baseUrl && model === CUSTOM.model && model2 === CUSTOM.model,
      `首开=${url}/${model} 重开=${url2}/${model2}`);
  } catch (e) { rec.record('R1-05 已保存配置重开不变', false, String(e).slice(0, 160)); }

  // ============ R1-06 新建后按输入值保存 ============
  try {
    await seedOne(CUSTOM);
    const addBtn = page.getByRole('button', { name: /添加模型配置|新增配置|添加配置/ }).first();
    await addBtn.click();
    await sleep(300);
    await page.getByTestId('llm-base-url').fill('http://127.0.0.1:9/newapi');
    await page.getByTestId('llm-model').fill('fresh-model');
    await page.getByTestId('llm-api-key').fill('sk-fresh');
    await page.getByTestId('btn-save').click();
    await sleep(800);
    const all = await T.readLocalAll(page);
    const local = all['ps.modelProfiles.local'] ?? [];
    const saved = local.find((p) => p.baseUrl === 'http://127.0.0.1:9/newapi');
    rec.record('R1-06 新建保存取输入值', !!saved && saved.model === 'fresh-model' && saved.apiKey === 'sk-fresh',
      `档案=${saved ? JSON.stringify({ b: saved.baseUrl, m: saved.model }) : '未找到'}`);
  } catch (e) { rec.record('R1-06 新建保存取输入值', false, String(e).slice(0, 160)); }

  // ============ R2-01 选择预设后显示已选厂家/套餐 ============
  try {
    await seedOne(CUSTOM);
    const addBtn = page.getByRole('button', { name: /添加模型配置|新增配置|添加配置/ }).first();
    await addBtn.click();
    await sleep(300);
    const preset = await T.presetControl(page);
    const tag = await preset.evaluate((el) => el.tagName.toLowerCase());
    if (tag === 'select') {
      // 选择包含智谱的选项（国内版优先）
      const opts = await preset.evaluate((el) => [...el.options].map((o) => ({ v: o.value, t: o.textContent })));
      const target = opts.find((o) => /智谱/.test(o.t) && !/海外|国际/.test(o.t) && o.v) || opts.find((o) => /智谱/.test(o.t) && o.v);
      if (!target) throw new Error('选项中未找到智谱: ' + JSON.stringify(opts.slice(0, 8)));
      await preset.selectOption(target.v);
    } else {
      await preset.click();
      await sleep(200);
      await page.getByText(/智谱/).first().click();
    }
    await sleep(400);
    const display = await T.controlDisplay(page, preset);
    await shot(page, 'r2-01-preset-selected.png');
    const notCustom = !/自定义|选择预设/.test(display);
    rec.record('R2-01 选择后显示已选厂家', notCustom && /智谱/.test(display), `显示=${JSON.stringify(display)}`);
  } catch (e) { rec.record('R2-01 选择后显示已选厂家', false, String(e).slice(0, 160)); }

  // ============ R2-02 保存后重新编辑：厂家显示一致 ============
  try {
    await seedOne(CUSTOM);
    const addBtn = page.getByRole('button', { name: /添加模型配置|新增配置|添加配置/ }).first();
    await addBtn.click();
    await sleep(300);
    const preset = await T.presetControl(page);
    const tag = await preset.evaluate((el) => el.tagName.toLowerCase());
    if (tag === 'select') {
      const v = await preset.evaluate((el) => {
        const o = [...el.options].find((o2) => /智谱/.test(o2.textContent) && !/海外|国际/.test(o2.textContent) && o2.value);
        return o ? o.value : '';
      });
      await preset.selectOption(v);
    } else {
      await preset.click(); await sleep(200);
      await page.getByText(/智谱/).first().click();
    }
    await sleep(300);
    const displaySaved = await T.controlDisplay(page, preset);
    await page.getByTestId('llm-api-key').fill('sk-r2-key');
    // 套餐不自动填模型（用户选/输），空模型保存被就地校验阻止——按联动流程补选模型
    await page.getByTestId('llm-model').fill('glm-5.3-flash');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    // 编辑刚保存的配置（列表卡片 → 编辑）
    const row = T.profileRow(page, /智谱|Zhipu/);
    await row.getByTestId('profile-edit').click();
    await sleep(500);
    const preset2 = await T.presetControl(page);
    const display2 = await T.controlDisplay(page, preset2);
    await shot(page, 'r2-02-reedit.png');
    rec.record('R2-02 保存重开厂家一致', /智谱/.test(display2) && !/自定义/.test(display2),
      `保存前=${JSON.stringify(displaySaved)} 重新编辑=${JSON.stringify(display2)}`);
  } catch (e) { rec.record('R2-02 保存重开厂家一致', false, String(e).slice(0, 160)); }

  // ============ R2-03 编辑态切协议：厂家显示与 URL 更新 ============
  try {
    // 沿用 R2-02 编辑态（若失败则重新进入）
    const urlBefore = await val('llm-base-url');
    const proto = page.locator('#model-protocol, [data-testid="model-protocol"]').first();
    await proto.selectOption('messages').catch(async () => { await proto.click(); await sleep(150); await page.getByRole('option', { name: /Anthropic Messages|Anthropic/ }).first().click(); });
    await sleep(500);
    const urlAfter = await val('llm-base-url');
    const preset = await T.presetControl(page);
    const display = await T.controlDisplay(page, preset);
    await shot(page, 'r2-03-protocol-switch.png');
    rec.record('R2-03 切协议状态与URL更新', /智谱/.test(display) && urlAfter && urlAfter !== urlBefore && /anthropic/.test(urlAfter),
      `显示=${JSON.stringify(display)} urlBefore=${urlBefore} urlAfter=${urlAfter}`);
  } catch (e) { rec.record('R2-03 切协议状态与URL更新', false, String(e).slice(0, 160)); }

  // ============ R2-04 手填自定义显示自定义 ============
  try {
    const addBtn = page.getByRole('button', { name: /添加模型配置|新增配置|添加配置/ }).first();
    await addBtn.click();
    await sleep(300);
    await page.getByTestId('llm-base-url').fill('https://my-proxy.example/v1');
    await page.getByTestId('llm-model').fill('proxy-model');
    await sleep(400);
    const preset = await T.presetControl(page);
    const display = await T.controlDisplay(page, preset);
    rec.record('R2-04 手填显示自定义', /自定义/.test(display) || display === '', `显示=${JSON.stringify(display)}`);
  } catch (e) { rec.record('R2-04 手填显示自定义', false, String(e).slice(0, 160)); }

  // ============ R2-05 厂家 A→B 显示跟随 ============
  try {
    const preset = await T.presetControl(page);
    const tag = await preset.evaluate((el) => el.tagName.toLowerCase());
    const pickByText = async (re) => {
      if (tag === 'select') {
        const v = await preset.evaluate((el, pattern) => {
          const re2 = new RegExp(pattern);
          const o = [...el.options].find((o2) => re2.test(o2.textContent) && o2.value);
          return o ? o.value : '';
        }, re.source);
        if (!v) throw new Error('未找到选项 ' + re.source);
        await preset.selectOption(v);
      } else {
        await preset.click(); await sleep(200);
        await page.getByText(re).first().click();
      }
    };
    await pickByText(/DeepSeek/);
    await sleep(300);
    const d1 = await T.controlDisplay(page, preset);
    await pickByText(/MiniMax/);
    await sleep(300);
    const d2 = await T.controlDisplay(page, preset);
    rec.record('R2-05 厂家切换显示跟随', /DeepSeek/.test(d1) && /MiniMax/.test(d2), `A=${JSON.stringify(d1)} B=${JSON.stringify(d2)}`);
  } catch (e) { rec.record('R2-05 厂家切换显示跟随', false, String(e).slice(0, 160)); }

  // ============ G-05 向导回归 ============
  try {
    await T.clearModelStorage(page); // 未设 wizardDone
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await sleep(500);
    const wiz = await page.getByTestId('opt-wizard').count();
    let detail = `wizard=${wiz}`;
    let ok = wiz === 1;
    if (wiz === 1) {
      const url = await val('llm-base-url');
      const presetVisible = await page.locator('#model-preset, [data-testid="model-preset"]').first().isVisible().catch(() => false);
      detail += ` url=${JSON.stringify(url)} preset=${presetVisible}`;
      ok = ok && url === '' && presetVisible;
      await page.getByTestId('btn-wizard-skip-llm').click();
      await sleep(300);
      await page.getByTestId('btn-wizard-skip-rest').click();
      await sleep(300);
      const scope = await page.getByTestId('data-scope').count();
      await page.getByTestId('btn-wizard-finish').click();
      await sleep(800);
      const backToSettings = await page.getByTestId('llm-base-url').count();
      detail += ` scope=${scope} back=${backToSettings}`;
      ok = ok && scope === 1 && backToSettings === 1;
      await page.reload();
      await sleep(600);
      const wizAgain = await page.getByTestId('opt-wizard').count();
      detail += ` wizAgain=${wizAgain}`;
      ok = ok && wizAgain === 0;
      await shot(page, 'g05-wizard.png');
    }
    rec.record('G-05 向导流程回归', ok, detail);
  } catch (e) { rec.record('G-05 向导流程回归', false, String(e).slice(0, 160)); }
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-t1-defaults-state'));
process.exit(rec.finish() ? 0 : 1);
