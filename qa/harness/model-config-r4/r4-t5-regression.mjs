// R4 套件 t5：回归（REG-07~12）+ F3-09 双尺寸卡片布局 + V-01/02 截图
// 对应 CHECKLIST：REG-07（空表单语义）、REG-08（卡片测试不动使用状态）、REG-09（切换不改表单）、
//                REG-10（编辑载入厂家一致+顺序）、REG-11（dirty 丢弃确认层）、REG-12（迁移）、
//                F3-09（1280×900 与 390×844 卡片布局）、V-01/V-02
import * as T from './lib-r4.mjs';

const rec = T.makeRecorder('r4-t5-regression');
const sleep = T.sleep;

const LEN_48_NAME = T.longCnName(48);

const ctx = await T.launchR4();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== 前置：跳向导 =====
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    await page.getByTestId('btn-wizard-finish').click();
  } catch { /* 已完成向导则直接落地 */ }
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });

  const mockOk = await T.startLlmMock({ mode: 'ok' });
  const mock401 = await T.startLlmMock({ mode: 'unauthorized' });

  // ===== REG-07 空表单语义：表单空 + 轻说明；pristine 保存其他分类放行 =====
  try {
    await T.clearModelStorage(page);
    await T.seedWizardDone(page);
    await T.seedProfiles(
      page,
      [{ id: 'r5-active', name: 'T5使用中配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mockOk.url, apiKey: 'sk-qa-r5', model: 'm-r5' }],
      { activeId: 'r5-active' },
    );
    await T.reloadAndWait(page);
    const form = await page.evaluate(() => {
      const val = (id) => document.querySelector(id)?.value ?? ''; // 0.4.4：名称字段新建态缺席按空值口径
      return { name: val('#setting-modelName'), url: val('[data-testid="llm-base-url"]'), key: val('[data-testid="llm-api-key"]'), model: val('[data-testid="llm-model"], #setting-llmModel') };
    });
    const hint = await page.evaluate(() => {
      const section = document.querySelector('section[aria-label="AI 模型设置"]');
      const byTestid = document.querySelector('[data-testid="form-mode-note"]');
      const src = byTestid?.textContent ?? '';
      const cands = section ? Array.from(section.querySelectorAll('p')).map((p) => p.textContent ?? '') : [];
      const text = src + cands.join(' | ');
      return { hit: /T5使用中配置/.test(text) && /编辑/.test(text), text: text.slice(0, 160) };
    });
    // pristine 保存其他分类
    await page.getByTestId('settings-nav-notes').click();
    await sleep(300);
    await page.getByTestId('note-dir').fill('11_Generate/');
    await page.getByTestId('settings-nav-model').click();
    await sleep(300);
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const st = await page.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {});
    const ms = await T.readModelState(page);
    const errs = await page.evaluate(() => document.querySelectorAll('.field-error').length);
    rec.record(
      'REG-07 空表单 + 轻说明 + pristine 保存放行',
      form.name === '' && form.url === '' && form.key === '' && form.model === '' && hint.hit && st.noteDir === '11_Generate/' && ms.profiles.length === 1 && ms.meta.activeId === 'r5-active' && errs === 0,
      `表单=${JSON.stringify(form)} 轻说明=${hint.hit} noteDir=${st.noteDir} 档案=${ms.profiles.length} activeId=${ms.meta.activeId} 错误=${errs}`,
    );
  } catch (e) {
    rec.record('REG-07 空表单 + 轻说明 + pristine 保存放行', false, String(e).slice(0, 200));
  }

  // ===== REG-08 卡片测试不动使用状态/表单 =====
  try {
    await T.clearModelStorage(page);
    await T.seedWizardDone(page);
    await T.seedProfiles(
      page,
      [
        { id: 'r5-ok', name: 'T5成功配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mockOk.url, apiKey: 'sk-qa-ok', model: 'm-ok' },
        { id: 'r5-401', name: 'T5鉴权失败配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mock401.url, apiKey: 'sk-qa-401', model: 'm-401' },
        { id: 'r5-dead', name: 'T5不可达配置', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-qa-dead', model: 'm-dead' },
      ],
      { activeId: 'r5-ok' },
    );
    await T.reloadAndWait(page);
    const formBefore = await page.evaluate(() => document.querySelector('[data-testid="llm-base-url"]')?.value ?? '');
    const card = T.profileCard(page, /T5鉴权失败配置/);
    await card.getByRole('button', { name: /^测试$/ }).click();
    await sleep(400);
    // 测试中禁用态仅为观察记录（本地 401 mock 即时响应，中间态一闪而过；不作为通过条件）
    const testing = await card.getByRole('button', { name: /测试中|测试/ }).isDisabled().catch(() => false);
    let resultText = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      resultText = (await card.textContent()) ?? '';
      if (/失败|HTTP 401|鉴权/.test(resultText)) break;
    }
    const ms = await T.readModelState(page);
    const formAfter = await page.evaluate(() => document.querySelector('[data-testid="llm-base-url"]')?.value ?? '');
    const failShown = /失败|HTTP 401|鉴权/.test(resultText) && !/连接成功/.test(resultText);
    rec.record(
      'REG-08 卡片测试不动使用状态/表单 + 就地失败',
      ms.meta.activeId === 'r5-ok' && formBefore === '' && formAfter === '' && failShown,
      `activeId=${ms.meta.activeId} 表单前后空=${formBefore === '' && formAfter === ''} 失败显示=${failShown}（测试中禁用仅记录=${testing}）`,
    );
  } catch (e) {
    rec.record('REG-08 卡片测试不动使用状态/表单 + 就地失败', false, String(e).slice(0, 200));
  }

  // ===== REG-09 卡片切换不改表单（r3 N3-08 改写：seed 非使用中卡片路径）=====
  try {
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    const activeBefore = (await T.readModelState(page)).meta.activeId;
    const cardB = T.profileCard(page, /T5鉴权失败配置/);
    await cardB.getByRole('button', { name: /^切换$/ }).click();
    await sleep(900);
    const ms = await T.readModelState(page);
    const form = await page.evaluate(() => ({
      url: document.querySelector('[data-testid="llm-base-url"]')?.value ?? '',
      model: document.querySelector('[data-testid="llm-model"], #setting-llmModel')?.value ?? '',
    }));
    rec.record(
      'REG-09 卡片切换成功且表单仍空',
      ms.meta.activeId === 'r5-401' && ms.meta.activeId !== activeBefore && form.url === '' && form.model === '',
      `activeId=${ms.meta.activeId} 表单=${JSON.stringify(form)}`,
    );
  } catch (e) {
    rec.record('REG-09 卡片切换成功且表单仍空', false, String(e).slice(0, 200));
  }

  // ===== REG-10 编辑载入厂家显示一致 + 12 组固定顺序保持 =====
  try {
    await T.clearModelStorage(page);
    await T.seedWizardDone(page);
    await T.seedProfiles(
      page,
      [{ id: 'r5-ds', name: 'T5唯一入口', provider: 'DeepSeek', protocol: 'chat-completions', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-qa-ds', model: 'deepseek-chat-qa' }],
      { activeId: 'r5-ds' },
    );
    await T.reloadAndWait(page);
    const card = T.profileCard(page, /T5唯一入口/);
    await card.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    const disp = await page.evaluate(() => {
      const sel = document.querySelector('#model-preset, [data-testid="model-preset"]');
      return sel ? sel.options[sel.selectedIndex]?.textContent.trim() ?? '' : '';
    });
    const groups = await T.readPresetGroups(page);
    const orderOk = JSON.stringify((groups ?? []).map((g) => g.label)) === JSON.stringify(T.PROVIDER_ORDER);
    rec.record(
      'REG-10 编辑载入厂家一致 + 顺序保持',
      disp === 'DeepSeek（官方）' && orderOk,
      `显示=${disp} 顺序保持=${orderOk}`,
    );
  } catch (e) {
    rec.record('REG-10 编辑载入厂家一致 + 顺序保持', false, String(e).slice(0, 200));
  }

  // ===== REG-11 dirty 丢弃确认层（编辑态 → 添加 → 取消/确认）=====
  try {
    // 当前编辑态（REG-10 载入）；改模型名产生 dirty
    await T.modelInput(page).fill('deepseek-dirty');
    await sleep(200);
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(400);
    // 确认层出现
    const confirmText = await page.evaluate(() => {
      const dlg = document.querySelector('[role="alertdialog"], [role="dialog"], [class*="confirm"]');
      return dlg ? (dlg.textContent ?? '').slice(0, 160) : '';
    });
    const confirmShown = /丢弃|放弃|未保存/.test(confirmText);
    // 取消：留在原地修改保留
    const cancelBtn = page.getByRole('button', { name: /^取消$/ }).first();
    await cancelBtn.click();
    await sleep(300);
    const valueKept = (await T.modelInput(page).inputValue()) === 'deepseek-dirty';
    // 再点添加并确认丢弃
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(400);
    const confirmBtn = page.getByRole('button', { name: /确认|丢弃|继续/ }).first();
    await confirmBtn.click();
    await sleep(400);
    const valueAfter = await T.modelInput(page).inputValue();
    const cleared = valueAfter === '';
    rec.record(
      'REG-11 dirty 丢弃确认层（取消保留/确认清空）',
      confirmShown && valueKept && cleared,
      `确认层=${confirmShown} 取消保留=${valueKept} 确认清空=${cleared}`,
    );
  } catch (e) {
    rec.record('REG-11 dirty 丢弃确认层（取消保留/确认清空）', false, String(e).slice(0, 200));
  }

  // ===== REG-12 旧默认存量迁移不丢失 =====
  try {
    await T.clearModelStorage(page);
    await T.seedSettings(page, {
      llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      llmModel: 'glm-5.3-flash',
      llmApiKey: 'sk-qa-legacy',
      llmProtocol: 'chat-completions',
    });
    await page.evaluate(() => chrome.storage.local.remove('ps.modelProfiles.meta'));
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true }));
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(600);
    const ms = await T.readModelState(page);
    const legacy = ms.profiles.find((p) => p.name === '原有模型配置' && p.model === 'glm-5.3-flash' && p.apiKey === 'sk-qa-legacy');
    const hint = await page.evaluate(() => {
      const byTestid = document.querySelector('[data-testid="form-mode-note"]');
      const text = byTestid?.textContent ?? '';
      return /原有模型配置/.test(text);
    });
    const form = await page.evaluate(() => ({
      url: document.querySelector('[data-testid="llm-base-url"]')?.value ?? '',
      model: document.querySelector('[data-testid="llm-model"], #setting-llmModel')?.value ?? '',
    }));
    rec.record(
      'REG-12 迁移不丢失（表单空+轻说明）',
      ms.profiles.length === 1 && !!legacy && ms.meta.activeId === legacy.id && form.url === '' && form.model === '' && hint,
      `档案=${ms.profiles.length} 原有=${!!legacy} activeId指向=${ms.meta.activeId === legacy?.id} 轻说明=${hint}`,
    );
  } catch (e) {
    rec.record('REG-12 迁移不丢失（表单空+轻说明）', false, String(e).slice(0, 200));
  }

  // ===== F3-09 + V-01/V-02 前置：48 字长名（使用中）+ 正常名并存 =====
  await T.clearModelStorage(page);
  await T.seedWizardDone(page);
  await T.seedProfiles(
    page,
    [
      { id: 'r5-long', name: LEN_48_NAME, provider: '自定义', protocol: 'chat-completions', baseUrl: mockOk.url, apiKey: 'sk-qa-l', model: 'm-long' },
      { id: 'r5-normal', name: 'T5正常名配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mockOk.url, apiKey: 'sk-qa-n', model: 'm-normal' },
    ],
    { activeId: 'r5-long' },
  );
  await T.reloadAndWait(page);

  // ===== F3-09a 1280×900 双档案卡片布局 =====
  try {
    const geo = await page.evaluate(() => {
      const doc = document.documentElement;
      const cards = [...document.querySelectorAll('[data-testid="profile-card"]')];
      return {
        pageOverflow: doc.scrollWidth > window.innerWidth,
        cardsOverflow: cards.some((c) => c.scrollWidth > c.clientWidth + 2),
        cardCount: cards.length,
        buttonsVisible: cards.every((c) => {
          const btns = [...c.querySelectorAll('button')].filter((b) => /切换|测试|编辑|删除/.test(b.textContent ?? ''));
          return btns.length >= 3 && btns.every((b) => b.getBoundingClientRect().width > 0);
        }),
      };
    });
    rec.record(
      'F3-09a 1280×900 卡片布局正常',
      geo.cardCount === 2 && !geo.pageOverflow && !geo.cardsOverflow && geo.buttonsVisible,
      `页面溢出=${geo.pageOverflow} 卡片溢出=${geo.cardsOverflow} 卡数=${geo.cardCount} 按钮可达=${geo.buttonsVisible}`,
    );
    await T.shot(page, 'f3-09a-v01-1280.png'); // V-01 证据
  } catch (e) {
    rec.record('F3-09a 1280×900 卡片布局正常', false, String(e).slice(0, 200));
  }

  // ===== F3-09b 390×844 双档案卡片布局（+ V-02）=====
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(600);
    const geo = await page.evaluate(() => {
      const doc = document.documentElement;
      const cards = [...document.querySelectorAll('[data-testid="profile-card"]')];
      return {
        pageOverflow: doc.scrollWidth > window.innerWidth + 1,
        cardsOverflow: cards.some((c) => c.scrollWidth > c.clientWidth + 2),
        buttonsVisible: cards.every((c) => {
          const btns = [...c.querySelectorAll('button')].filter((b) => /切换|测试|编辑|删除/.test(b.textContent ?? ''));
          return btns.length >= 3 && btns.every((b) => b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().bottom <= window.innerHeight * 3);
        }),
      };
    });
    rec.record(
      'F3-09b 390×844 卡片布局正常',
      !geo.pageOverflow && !geo.cardsOverflow && geo.buttonsVisible,
      `页面溢出=${geo.pageOverflow} 卡片溢出=${geo.cardsOverflow} 按钮可达=${geo.buttonsVisible}`,
    );
    await T.shot(page, 'f3-09b-v02-390.png'); // V-02 证据
    await page.setViewportSize({ width: 1280, height: 900 });
    await sleep(400);
  } catch (e) {
    rec.record('F3-09b 390×844 卡片布局正常', false, String(e).slice(0, 200));
    try { await page.setViewportSize({ width: 1280, height: 900 }); } catch { /* 恢复失败不影响收尾 */ }
  }

  await mockOk.close();
  await mock401.close();
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
