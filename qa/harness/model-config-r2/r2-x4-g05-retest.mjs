// R2 返工复测：G-05 向导修复 + 向导回归 + 豁免边界 + 常规页校验不放松
// X-G05a 全新安装跳过路径完成向导（原问题#1 全步骤）
// X-G05b 跳过完成后重开设置不再进向导
// X-R101 跳过完成后字段保持空（R1-01 原语义）
// X-TIP  跳过路径完成页轻提示
// X-OK   「连接测试通过后继续」路径（本地 mock）
// X-ERR1 完成页保存失败可见反馈（role=alert）
// X-ERR2 字段级错误返回对应步骤并聚焦（端口非法→返回第②步）
// X-EDGE 豁免仅限空值：跳过路径填非法 URL 仍被拦截并返回第①步
// X-REG  常规设置页空模型手动保存仍被阻止且定位字段（规则未放松）
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-x4-g05-retest');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;

const ctx = await T.launchR2();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  const fresh = async () => {
    await T.clearModelStorage(page); // 不写 wizardDone → 进向导
    await page.reload();
    await sleep(600);
    await page.getByTestId('btn-wizard-skip-llm').waitFor({ timeout: 8000 });
  };

  // ============ X-G05a 跳过路径完成向导（全步骤） ============
  try {
    await fresh();
    await page.getByTestId('btn-wizard-skip-llm').click();
    await sleep(300);
    await page.getByTestId('btn-wizard-skip-rest').click();
    await sleep(400);
    const tipVisible = await page.getByText(/本轮跳过了 AI 连接/).isVisible().catch(() => false);
    const alertAttr = await page.evaluate(() => {
      const el = document.querySelector('[role="alert"]');
      return el ? el.textContent.trim().slice(0, 60) : null;
    });
    await shot(page, 'x4-skip-tip.png');
    await page.getByTestId('btn-wizard-finish').click();
    await sleep(1200);
    const wizardGone = (await page.getByTestId('opt-wizard').count()) === 0;
    const backToSettings = await page.getByTestId('llm-base-url').isVisible().catch(() => false);
    const stored = await page.evaluate(async () => (await chrome.storage.local.get('ps.wizardDone'))['ps.wizardDone']);
    rec.record('X-G05a 跳过路径完成向导', wizardGone && backToSettings && stored === true,
      `向导退出=${wizardGone} 回设置=${backToSettings} wizardDone=${stored} 完成页轻提示=${tipVisible} role=alert=${JSON.stringify(alertAttr)}`);
  } catch (e) { rec.record('X-G05a 跳过路径完成向导', false, String(e).slice(0, 160)); }

  // ============ X-G05b 重开设置不再进向导 ============
  try {
    await page.reload();
    await sleep(700);
    const wiz = await page.getByTestId('opt-wizard').count();
    const settingsOk = await page.getByTestId('llm-base-url').isVisible().catch(() => false);
    rec.record('X-G05b 重开不再进向导', wiz === 0 && settingsOk, `向导=${wiz} 设置页=${settingsOk}`);
  } catch (e) { rec.record('X-G05b 重开不再进向导', false, String(e).slice(0, 160)); }

  // ============ X-R101 跳过完成后字段保持空（R1-01 语义） ============
  try {
    const url = await page.getByTestId('llm-base-url').inputValue();
    const model = await page.getByTestId('llm-model').inputValue();
    rec.record('X-R101 跳过完成后字段为空', url === '' && model === '', `url=${JSON.stringify(url)} model=${JSON.stringify(model)}`);
  } catch (e) { rec.record('X-R101 跳过完成后字段为空', false, String(e).slice(0, 160)); }

  // ============ X-EDGE 豁免仅限空值：跳过路径填非法 URL 仍被拦截 ============
  try {
    await fresh();
    // 第①步手填非法 URL（不点测试），直接跳过
    await page.getByTestId('llm-base-url').fill('not-a-valid-url');
    await sleep(200);
    await page.getByTestId('btn-wizard-skip-llm').click();
    await sleep(300);
    await page.getByTestId('btn-wizard-skip-rest').click();
    await sleep(300);
    await page.getByTestId('btn-wizard-finish').click();
    await sleep(1000);
    // 非法值不可豁免：应返回第①步并聚焦/标错，不落盘
    const backStep1 = await page.getByTestId('btn-wizard-skip-llm').isVisible().catch(() => false);
    const errShown = await page.getByText(/请输入有效的/).isVisible().catch(() => false);
    const focusUrl = await page.evaluate(() => document.activeElement?.id ?? document.activeElement?.tagName);
    const stored = await page.evaluate(async () => (await chrome.storage.local.get('ps.wizardDone'))['ps.wizardDone']);
    await shot(page, 'x4-invalid-url-blocked.png');
    rec.record('X-EDGE 非空非法值仍被拦截', backStep1 && errShown && stored !== true,
      `返回第①步=${backStep1} 错误可见=${errShown} 焦点=${JSON.stringify(focusUrl)} wizardDone=${stored}`);
  } catch (e) { rec.record('X-EDGE 非空非法值仍被拦截', false, String(e).slice(0, 160)); }

  // ============ X-ERR1/X-ERR2 完成页保存失败反馈 + 端口非法返回第②步聚焦 ============
  try {
    await fresh();
    await page.getByTestId('btn-wizard-skip-llm').click();
    await sleep(300);
    // 第②步：填非法端口（99999）再跳过
    await page.getByTestId('rest-port').fill('99999');
    await sleep(200);
    await page.getByTestId('btn-wizard-skip-rest').click();
    await sleep(300);
    await page.getByTestId('btn-wizard-finish').click();
    await sleep(1000);
    // 应返回第②步（跳过 REST 按钮可见）+ 端口字段错误 + 聚焦
    const backStep2 = await page.getByTestId('btn-wizard-skip-rest').isVisible().catch(() => false);
    const portErr = await page.getByText(/端口范围/).isVisible().catch(() => false);
    const focusPort = await page.evaluate(() => document.activeElement?.id ?? '');
    const alertText = await page.evaluate(() => document.querySelector('[role="alert"]')?.textContent?.trim().slice(0, 60) ?? null);
    const stored = await page.evaluate(async () => (await chrome.storage.local.get('ps.wizardDone'))['ps.wizardDone']);
    await shot(page, 'x4-port-invalid-back.png');
    rec.record('X-ERR2 端口非法返回第②步并聚焦', backStep2 && portErr && /restPort/.test(focusPort) && stored !== true,
      `返回第②步=${backStep2} 端口错误=${portErr} 焦点=${JSON.stringify(focusPort)} role=alert=${JSON.stringify(alertText)} wizardDone=${stored}`);
    rec.record('X-ERR1 保存失败有可见反馈', portErr || !!alertText, `alert=${JSON.stringify(alertText)}`);
  } catch (e) { rec.record('X-ERR2/X-ERR1 端口非法反馈', false, String(e).slice(0, 160)); }

  // ============ X-OK 连接测试通过后继续路径 ============
  const mock = await T.startLlmMock({ mode: 'ok' });
  try {
    await fresh();
    await page.getByTestId('llm-base-url').fill(mock.url);
    await page.getByTestId('llm-model').fill('mock-model');
    await page.getByTestId('llm-api-key').fill('sk-wizard');
    await page.getByTestId('btn-llm-test').click();
    let tested = false;
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      const t = await page.getByTestId('llm-test-result').textContent().catch(() => '');
      if (t && /连接成功/.test(t)) { tested = true; break; }
    }
    await page.getByTestId('btn-wizard-next').click(); // 下一步（测试通过后才可用）
    await sleep(300);
    await page.getByTestId('btn-wizard-skip-rest').click();
    await sleep(300);
    await page.getByTestId('btn-wizard-finish').click();
    await sleep(1200);
    const wizardGone = (await page.getByTestId('opt-wizard').count()) === 0;
    // 向导默认勾选同步 → 档案可能落 sync 区；local 与 sync 两区都查
    const both = await page.evaluate(async () => ({
      local: ((await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local']) ?? [],
      sync: Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.')).map(([, p]) => p),
      meta: (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {},
    }));
    const all = [...both.local, ...both.sync];
    const profile = all.find((p) => p.baseUrl === mock.url && p.apiKey === 'sk-wizard' && p.model === 'mock-model');
    rec.record('X-OK 测试通过后完成向导并建档', tested && wizardGone && !!profile && both.meta.activeId === profile?.id,
      `测试通过=${tested} 向导退出=${wizardGone} 档案=${profile ? JSON.stringify({ b: profile.baseUrl, m: profile.model, k: profile.apiKey }) : '无'} activeId=${both.meta.activeId ?? '无'}`);
  } catch (e) { rec.record('X-OK 测试通过后完成向导并建档', false, String(e).slice(0, 160)); }

  // ============ X-REG 常规设置页空模型手动保存仍被阻止且定位字段 ============
  try {
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [{ id: 'p-r', name: '常规回归', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/r', apiKey: 'sk-r', model: 'm-r' }]);
    await T.seedSettings(page, { llmBaseUrl: 'http://127.0.0.1:9/r', llmApiKey: 'sk-r', llmModel: 'm-r', llmProtocol: 'chat-completions' });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-r' } }));
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    // 显式编辑轮起常规页表单默认为空（空表单保存豁免 AI 字段）：先填入地址与密钥再留空模型名，
    // 验证原始意图「非空表单仍完整校验、空模型名被阻止并定位」
    await page.getByTestId('llm-base-url').fill('http://127.0.0.1:9/r');
    await page.getByTestId('llm-api-key').fill('sk-r');
    await page.getByTestId('llm-model').fill('');
    await page.getByTestId('btn-save').click();
    await sleep(700);
    const err = await page.getByText(/请输入模型名/).isVisible().catch(() => false);
    const ariaInvalid = await page.getByTestId('llm-model').getAttribute('aria-invalid');
    const focused = await page.evaluate(() => document.activeElement?.id ?? '');
    const local = ((await T.readLocalAll(page))['ps.modelProfiles.local']) ?? [];
    const unchanged = local.length === 1 && local[0].model === 'm-r';
    await shot(page, 'x4-empty-model-blocked.png');
    rec.record('X-REG 常规页空模型保存仍被阻止', err && ariaInvalid === 'true' && /llmModel/.test(focused) && unchanged,
      `字段错误=${err} aria-invalid=${ariaInvalid} 聚焦=${JSON.stringify(focused)} 档案未变=${unchanged}`);
  } catch (e) { rec.record('X-REG 常规页空模型保存仍被阻止', false, String(e).slice(0, 160)); }

  await mock.close();
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-x4-g05-retest'));
process.exit(rec.finish() ? 0 : 1);
