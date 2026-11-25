// R2 验收套件 t3：连接成功状态（R4）+ 三协议回归（G-01）
// 对应 CHECKLIST：R4-01~06、G-01
// mock LLM 服务（127.0.0.1）在 host_permissions 内，设置页对本地地址跳过授权申请。
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-t3-success-protocol');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;

const ctx = await T.launchR2();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  /** 种入一份指向 mock 的配置并刷新（activeId 必须指向该档案，否则表单进入未配置态、key 清空） */
  const seedMock = async (mockUrl, protocol = 'chat-completions', model = 'mock-model') => {
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [{ id: 'p-mock', name: 'mock 配置', provider: '自定义', protocol, baseUrl: mockUrl, apiKey: 'sk-mock', model }]);
    await T.seedSettings(page, { llmBaseUrl: mockUrl, llmApiKey: 'sk-mock', llmModel: model, llmProtocol: protocol });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-mock' } }));
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.getByTestId('btn-llm-test').waitFor({ timeout: 8000 });
    await sleep(300);
  };

  const resultText = async () => {
    const loc = page.getByTestId('llm-test-result');
    if ((await loc.count()) === 0) return null;
    return (await loc.textContent())?.trim() ?? '';
  };
  const clickTest = async () => {
    await page.getByTestId('btn-llm-test').click();
  };

  // ============ R4-01 成功状态文字与辨识度 ============
  const mockOk = await T.startLlmMock({ mode: 'ok' });
  try {
    await seedMock(mockOk.url);
    await clickTest();
    let text = null;
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      text = await resultText();
      if (text && /连接成功/.test(text)) break;
    }
    const iconCount = await page.locator('[data-testid="llm-test-result"] svg, [data-testid="llm-test-result"] img').count();
    await shot(page, 'r4-01-success.png');
    rec.record('R4-01 成功文字与辨识度', !!text && /连接成功/.test(text) && iconCount === 0,
      `text=${JSON.stringify(text)} 图标数=${iconCount}（辨识度见截图复核）`);
  } catch (e) { rec.record('R4-01 成功文字与辨识度', false, String(e).slice(0, 160)); }

  // ============ R4-02 测试中状态 ============
  const mockSlow = await T.startLlmMock({ mode: 'slow' });
  try {
    await seedMock(mockSlow.url);
    await clickTest();
    await sleep(400);
    const btn = page.getByTestId('btn-llm-test');
    const btnText = (await btn.textContent())?.trim() ?? '';
    const disabled = await btn.isDisabled();
    const early = await resultText();
    // 等测试收尾，避免影响后续
    for (let i = 0; i < 30; i++) { await sleep(500); const t = await resultText(); if (t && /连接成功|✗/.test(t)) break; }
    rec.record('R4-02 测试中状态', /测试中/.test(btnText) && disabled && !(early ?? '').includes('连接成功'),
      `btn=${JSON.stringify(btnText)} disabled=${disabled} early=${JSON.stringify(early)}`);
  } catch (e) { rec.record('R4-02 测试中状态', false, String(e).slice(0, 160)); }

  // ============ R4-03 失败（鉴权）如实展示 ============
  try {
    const mock401 = await T.startLlmMock({ mode: 'unauthorized' });
    await seedMock(mock401.url);
    await clickTest();
    let text = null;
    for (let i = 0; i < 30; i++) { await sleep(300); text = await resultText(); if (text && /(✗|失败)/.test(text)) break; }
    await mock401.close();
    rec.record('R4-03 鉴权失败如实展示', !!text && !/连接成功/.test(text), `text=${JSON.stringify(text)}`);
    // 恢复 ok 服务供后续用例
  } catch (e) { rec.record('R4-03 鉴权失败如实展示', false, String(e).slice(0, 160)); }

  // ============ R4-04 修改参数后成功状态失效 ============
  try {
    const mock2 = await T.startLlmMock({ mode: 'ok' });
    await seedMock(mock2.url);
    await clickTest();
    for (let i = 0; i < 30; i++) { await sleep(300); const t = await resultText(); if (t && /连接成功/.test(t)) break; }
    const okShown1 = /连接成功/.test((await resultText()) ?? '');
    // 改 URL → 成功提示应失效
    await page.getByTestId('llm-base-url').fill(mock2.url + '/x');
    await sleep(400);
    const t1 = (await resultText()) ?? '';
    const chip1 = await page.locator('[data-testid="verify-llm"]').textContent().catch(() => '');
    // 改 Key → 同样失效（此时无成功提示可残留）
    await page.getByTestId('llm-base-url').fill(mock2.url);
    await page.getByTestId('llm-api-key').fill('sk-changed');
    await sleep(400);
    const t2 = (await resultText()) ?? '';
    const chip2 = await page.locator('[data-testid="verify-llm"]').textContent().catch(() => '');
    await shot(page, 'r4-04-stale.png');
    rec.record('R4-04 修改参数后成功状态失效', okShown1 && !/连接成功/.test(t1) && !/连接成功/.test(t2) && /待重新验证/.test(chip2 ?? ''),
      `改URL后=${JSON.stringify(t1)} chip=${JSON.stringify(chip1)}/${JSON.stringify(chip2)}`);
    await mock2.close();
  } catch (e) { rec.record('R4-04 修改参数后成功状态失效', false, String(e).slice(0, 160)); }

  // ============ R4-05 切换配置后旧成功提示不残留 ============
  try {
    const mock3 = await T.startLlmMock({ mode: 'ok' });
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [
      { id: 'p-a', name: 'A 配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mock3.url, apiKey: 'sk-a', model: 'mock-model' },
      { id: 'p-b', name: 'B 配置', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/b', apiKey: 'sk-b', model: 'b-model' },
    ]);
    await T.seedSettings(page, { llmBaseUrl: mock3.url, llmApiKey: 'sk-a', llmModel: 'mock-model', llmProtocol: 'chat-completions' });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-a' } }));
    await page.reload();
    await page.getByTestId('btn-llm-test').waitFor({ timeout: 8000 });
    await clickTest();
    for (let i = 0; i < 30; i++) { await sleep(300); const t = await resultText(); if (t && /连接成功/.test(t)) break; }
    // 切换到 B（配置行内"切换"按钮，按行查找）
    const rowB = page.locator('.test-line, [data-testid^="profile-card"], [class*="profile"]', { hasText: 'B 配置' }).first();
    await rowB.getByRole('button', { name: /^切换$/ }).click().catch(async () => {
      await page.getByRole('button', { name: '切换' }).last().click();
    });
    await sleep(800);
    const t = (await resultText()) ?? '';
    await shot(page, 'r4-05-switch.png');
    rec.record('R4-05 切换后旧成功提示不残留', !/连接成功/.test(t), `切换后=${JSON.stringify(t)}`);
    await mock3.close();
  } catch (e) { rec.record('R4-05 切换后旧成功提示不残留', false, String(e).slice(0, 160)); }

  // ============ R4-06 / G-01 三协议成功 ============
  try {
    const mock4 = await T.startLlmMock({ mode: 'ok' });
    const protoCases = [
      { protocol: 'chat-completions', label: 'Chat Completions' },
      { protocol: 'responses', label: 'Responses' },
      { protocol: 'messages', label: 'Anthropic Messages' },
    ];
    const detail = [];
    let allOk = true;
    await seedMock(mock4.url);
    for (const c of protoCases) {
      const proto = page.locator('#model-protocol, [data-testid="model-protocol"]').first();
      await proto.selectOption(c.protocol).catch(async () => { await proto.click(); await sleep(150); await page.getByRole('option', { name: new RegExp(c.label) }).first().click(); });
      await sleep(300);
      await clickTest();
      let text = null;
      for (let i = 0; i < 30; i++) { await sleep(300); text = await resultText(); if (text && /(连接成功|✗)/.test(text)) break; }
      const ok = !!text && /连接成功/.test(text);
      detail.push(`${c.protocol}=${ok ? '成功' : JSON.stringify(text)}`);
      allOk = allOk && ok;
    }
    await mock4.close();
    rec.record('R4-06/G-01 三协议连接成功', allOk, detail.join(' '));
  } catch (e) { rec.record('R4-06/G-01 三协议连接成功', false, String(e).slice(0, 160)); }

  await mockOk.close().catch(() => {});
  await mockSlow.close().catch(() => {});
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-t3-success-protocol'));
process.exit(rec.finish() ? 0 : 1);
