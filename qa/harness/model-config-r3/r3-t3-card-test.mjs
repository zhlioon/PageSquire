// R3 套件 t3：N4 配置卡片「测试」按钮 + REG-12（成功提示失效联动）
// 对应 CHECKLIST：N4-01~09、REG-12
import * as T from './lib-r3.mjs';

const rec = T.makeRecorder('r3-t3-card-test');
const sleep = T.sleep;

/** 读取某卡片内的测试结果文本（优先专用 testid，避免配置名「成功/失败」字样干扰判定） */
async function cardResult(page, card) {
  return card.evaluate((el) => {
    const byTestid = el.querySelector('[data-testid="profile-card-test-result"], [data-testid="profile-card-test-banner"], [data-testid="card-test-result"], [data-testid^="card-test"]');
    if (byTestid) return byTestid.textContent ?? '';
    // 兜底：仅取「连接成功/测试中/失败：」等结果形态文本（排除纯配置名）
    const cands = Array.from(el.querySelectorAll('span, div, p')).filter(
      (n) => /连接成功|测试中|失败[:：]/.test(n.textContent ?? '') && !n.querySelector('button'),
    );
    return cands.map((n) => n.textContent?.trim()).join(' | ');
  });
}

const ctx = await T.launchR3();
const mockOk = await T.startLlmMock({ mode: 'ok' });
const mock401 = await T.startLlmMock({ mode: 'unauthorized' });
const mockSlow = await T.startLlmMock({ mode: 'delay', delayMs: 1800 });
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== 准备：三份档案（ok / 401 / 不可达），active=ok =====
  try {
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [
      { id: 'p-ok', name: 'A可成功', provider: '自定义', protocol: 'chat-completions', baseUrl: mockOk.url, apiKey: 'sk-qa-ok', model: 'm-ok' },
      { id: 'p-401', name: 'B鉴权失败', provider: '自定义', protocol: 'chat-completions', baseUrl: mock401.url, apiKey: 'sk-qa-401', model: 'm-401' },
      { id: 'p-dead', name: 'C不可达', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-qa-dead', model: 'm-dead' },
      { id: 'p-slow', name: 'D延迟', provider: '自定义', protocol: 'chat-completions', baseUrl: mockSlow.url, apiKey: 'sk-qa-slow', model: 'm-slow' },
    ]);
    await T.seedSettings(page, { llmBaseUrl: mockOk.url, llmApiKey: 'sk-qa-ok', llmModel: 'm-ok', llmProtocol: 'chat-completions' });
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-ok' } }),
    );
    await T.reloadAndWait(page);
    await sleep(400);
  } catch (e) {
    rec.record('t3 前置种子', false, String(e).slice(0, 160));
  }

  // ===== N4-01 四动作齐全（使用中卡无切换）=====
  try {
    const info = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('[data-testid="profile-card"]'));
      return cards.map((c) => ({
        name: (c.querySelector('b')?.textContent ?? '').trim(),
        actions: Array.from(c.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim()),
      }));
    });
    const active = info.find((c) => c.name === 'A可成功');
    const other = info.find((c) => c.name === 'B鉴权失败');
    const activeOk = active && active.actions.includes('测试') && active.actions.includes('编辑') && active.actions.includes('删除') && !active.actions.includes('切换');
    const otherOk = other && other.actions.includes('切换') && other.actions.includes('测试') && other.actions.includes('编辑') && other.actions.includes('删除');
    rec.record('N4-01 卡片四动作齐全', !!activeOk && !!otherOk, JSON.stringify(info));
  } catch (e) {
    rec.record('N4-01 卡片四动作齐全', false, String(e).slice(0, 160));
  }

  // ===== N4-02 测试不载入表单、不改使用状态；N4-03 失败原因就地显示 =====
  try {
    const beforeForm = await page.evaluate(() => document.querySelector('[data-testid="llm-base-url"]').value);
    const beforeMeta = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta']?.activeId);
    // 「测试中」瞬态用延迟 mock 卡验证（401 mock 即时返回抓不到瞬态；实现：按钮文字转「测试中…」并禁用）
    const toggleBtn = page.getByTestId('btn-profile-toggle');
    if (await toggleBtn.isVisible().catch(() => false)) await toggleBtn.click();
    await sleep(300);
    const cardD = T.profileCard(page, /D延迟/);
    await cardD.getByRole('button', { name: /^测试$/ }).click();
    await sleep(300);
    const testing = await cardD.evaluate((el) => {
      const b = Array.from(el.querySelectorAll('button')).find((x) => /测试/.test(x.textContent ?? ''));
      return b ? `${(b.textContent ?? '').trim()}${b.disabled ? '（已禁用）' : ''}` : '';
    });
    // 等 D 完成后再测 B（401）验证失败原因
    let resD = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      resD = await cardResult(page, cardD);
      if (/连接成功|失败[:：]|HTTP \d{3}/.test(resD)) break;
    }
    const testingOk = /测试中/.test(testing ?? '') && /已禁用/.test(testing ?? '');
    const card = T.profileCard(page, /B鉴权失败/);
    await card.getByRole('button', { name: /^测试$/ }).click();
    // 等待结果
    let result = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      result = await cardResult(page, card);
      if (/连接成功|失败[:：]|HTTP \d{3}/.test(result)) break;
    }
    const afterForm = await page.evaluate(() => document.querySelector('[data-testid="llm-base-url"]').value);
    const afterMeta = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta']?.activeId);
    rec.record(
      'N4-02 测试不载入表单不改状态（含测试中态）',
      beforeForm === afterForm && beforeMeta === afterMeta && testingOk,
      `表单不变=${beforeForm === afterForm} active不变=${beforeMeta === afterMeta} 测试中态=${JSON.stringify(testing)}`,
    );
    rec.record(
      'N4-03 失败原因就地显示（鉴权类）',
      /失败[:：]|鉴权|401/.test(result ?? '') && !/连接成功/.test(result ?? ''),
      `测试中态=${JSON.stringify(testing)} 失败结果=${JSON.stringify(result)}`,
    );
  } catch (e) {
    rec.record('N4-02 测试不载入表单不改状态（含测试中态）', false, String(e).slice(0, 160));
    rec.record('N4-03 失败原因就地显示（鉴权类）', false, String(e).slice(0, 160));
  }

  // ===== N4-04 成功（模型名+耗时）就地显示 =====
  try {
    const card = T.profileCard(page, /A可成功/);
    await card.getByRole('button', { name: /^测试$/ }).click();
    let result = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      result = await cardResult(page, card);
      if (/成功|失败/.test(result)) break;
    }
    rec.record(
      'N4-04 成功就地显示（含模型名与耗时）',
      /连接成功/.test(result ?? '') && /m-ok/.test(result ?? '') && /\d/.test(result ?? ''),
      `结果=${JSON.stringify(result)}`,
    );
    await T.shot(page, 'n4-04-card-success.png');
  } catch (e) {
    rec.record('N4-04 成功就地显示（含模型名与耗时）', false, String(e).slice(0, 160));
  }

  // ===== N4-05 不可达如实失败 =====
  try {
    const card = T.profileCard(page, /C不可达/);
    await card.getByRole('button', { name: /^测试$/ }).click();
    let result = '';
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      result = await cardResult(page, card);
      if (/失败|成功/.test(result)) break;
    }
    rec.record(
      'N4-05 不可达如实失败',
      /失败[:：]|无法连接|连接失败|ECONNREFUSED|失败/.test(result ?? '') && !/连接成功/.test(result ?? ''),
      `结果=${JSON.stringify(result)}`,
    );
  } catch (e) {
    rec.record('N4-05 不可达如实失败', false, String(e).slice(0, 160));
  }

  // ===== N4-06 防重复（测试中：按钮禁用且再次点击不发新请求；实现为按钮转「测试中…」+disabled）=====
  try {
    // 4 份档案默认折叠 3 份，先展开全部
    const tg = page.getByTestId('btn-profile-toggle');
    if ((await tg.textContent().catch(() => ''))?.includes('展开')) await tg.click();
    await sleep(300);
    const card = T.profileCard(page, /D延迟/);
    await card.getByRole('button', { name: /^测试$/ }).click();
    await sleep(300);
    // 测试中态：直接读按钮 DOM（不经 name 匹配——按钮已改名「测试中…」）
    const midBtn = await card.evaluate((el) => {
      const b = Array.from(el.querySelectorAll('button')).find((x) => /测试/.test(x.textContent ?? ''));
      return { text: (b?.textContent ?? '').trim(), disabled: !!b?.disabled };
    });
    const reqAfterFirst = mockSlow.requests.length;
    // 测试中尝试再次触发：JS click 对 disabled 按钮无效（浏览器规范，等同真实用户点击无效）
    await card.evaluate((el) => {
      const b = Array.from(el.querySelectorAll('button')).find((x) => /测试/.test(x.textContent ?? ''));
      if (b) b.click();
    });
    await sleep(500);
    const reqAfterSecond = mockSlow.requests.length;
    let result = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      result = await cardResult(page, card);
      if (/连接成功|失败[:：]|HTTP \d{3}/.test(result)) break;
    }
    rec.record(
      'N4-06 测试防重复',
      midBtn.disabled === true && reqAfterSecond - reqAfterFirst === 0 && /连接成功|失败[:：]|HTTP \d{3}/.test(result ?? ''),
      `测试中按钮=${JSON.stringify(midBtn)} 守卫后重复请求=${reqAfterSecond - reqAfterFirst} 结果=${JSON.stringify(result)}`,
    );
  } catch (e) {
    rec.record('N4-06 测试防重复', false, String(e).slice(0, 160));
  }

  // ===== N4-07 配置修改后卡片旧结果清除 =====
  try {
    const card = T.profileCard(page, /A可成功/);
    const before = await cardResult(page, card);
    const resB_before = await cardResult(page, T.profileCard(page, /B鉴权失败/));
    await card.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    await T.modelInput(page).fill('m-ok-edited');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const after = await cardResult(page, card);
    rec.record(
      'N4-07 修改配置后旧测试结果清除',
      /连接成功/.test(before ?? '') && !/连接成功/.test(after ?? ''),
      `改前=${JSON.stringify(before)} 改后=${JSON.stringify(after)}`,
    );
    // 观察记录（不判失败）：保存后被改卡片之外的其他卡片旧结果是否也被清除（实现口径供报告）
    const resB_after = await cardResult(page, T.profileCard(page, /B鉴权失败/));
    rec.record(
      'OBS-保存清除范围（观察项）',
      true,
      `保存A前 B卡结果=${JSON.stringify(resB_before)} 保存A后 B卡结果=${JSON.stringify(resB_after)}`,
    );
  } catch (e) {
    rec.record('N4-07 修改配置后旧测试结果清除', false, String(e).slice(0, 160));
  }

  // ===== N4-08 多卡片独立测试结果互不覆盖 =====
  try {
    // A（已改模型）再测成功；随后 B 测失败；断言两者结果同时各自显示
    const cardA = T.profileCard(page, /A可成功/);
    await cardA.getByRole('button', { name: /^测试$/ }).click();
    let resA = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      resA = await cardResult(page, cardA);
      if (/连接成功|失败[:：]/.test(resA)) break;
    }
    const cardB = T.profileCard(page, /B鉴权失败/);
    await cardB.getByRole('button', { name: /^测试$/ }).click();
    let resB = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      resB = await cardResult(page, cardB);
      if (/连接成功|失败[:：]|HTTP \d{3}/.test(resB)) break;
    }
    const resAAfter = await cardResult(page, cardA);
    rec.record(
      'N4-08 多卡片结果独立',
      /连接成功/.test(resA ?? '') && /HTTP 4\d\d|失败[:：]|鉴权/.test(resB ?? '') && /连接成功/.test(resAAfter ?? ''),
      `A=${JSON.stringify(resA)} B测试后=${JSON.stringify(resB)} B测后A=${JSON.stringify(resAAfter)}`,
    );
    await T.shot(page, 'n4-08-multi-cards.png');
  } catch (e) {
    rec.record('N4-08 多卡片结果独立', false, String(e).slice(0, 160));
  }

  // ===== N4-09 卡片测试不影响表单测试状态 =====
  try {
    // 编辑 A 载入表单，表单内测试成功
    const cardA = T.profileCard(page, /A可成功/);
    await cardA.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    await page.getByTestId('btn-llm-test').click();
    let formRes = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      formRes = await page.getByTestId('llm-test-result').textContent().catch(() => '');
      if (/成功|失败/.test(formRes ?? '')) break;
    }
    const okBefore = /连接成功/.test(formRes ?? '');
    // 表单内改模型名使结果失效→重新测试成功；再对 B 卡片发起测试
    await page.getByTestId('llm-model').fill('m-ok');
    await sleep(200);
    await page.getByTestId('btn-llm-test').click();
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      formRes = await page.getByTestId('llm-test-result').textContent().catch(() => '');
      if (/成功|失败/.test(formRes ?? '')) break;
    }
    const okAfterFormTest = /连接成功/.test(formRes ?? '');
    await T.profileCard(page, /B鉴权失败/).getByRole('button', { name: /^测试$/ }).click();
    let cardBRes = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      cardBRes = await cardResult(page, T.profileCard(page, /B鉴权失败/));
      if (/连接成功|失败[:：]|HTTP \d{3}/.test(cardBRes ?? '')) break;
    }
    const formAfter = await page.getByTestId('llm-test-result').textContent().catch(() => '');
    rec.record(
      'N4-09 卡片测试不影响表单测试状态',
      okBefore && okAfterFormTest && /连接成功/.test(formAfter ?? ''),
      `表单前=${okBefore} 表单复测=${okAfterFormTest} 卡片B有结果=${/连接成功|HTTP \d{3}|失败/.test(cardBRes ?? '')} 表单后=${JSON.stringify(formAfter).slice(0, 60)}`,
    );
  } catch (e) {
    rec.record('N4-09 卡片测试不影响表单测试状态', false, String(e).slice(0, 160));
  }

  // ===== REG-12 成功后修改参数→提示失效+chip 待重新验证 =====
  try {
    // 表单当前为 A 配置（已测试成功）。依次修改 URL 触发失效
    await page.getByTestId('llm-base-url').fill(mockOk.url + '/x');
    await sleep(400);
    const formRes = await page.getByTestId('llm-test-result').textContent().catch(() => '');
    const chip = await page.locator('[data-testid="verify-llm"], .verification.stale').first().textContent().catch(() => '');
    const gone = !/连接成功/.test(formRes ?? '');
    const stale = /待重新验证/.test(chip ?? '');
    rec.record('REG-12 成功提示失效+待重新验证', gone && stale, `表单结果=${JSON.stringify(formRes)} chip=${JSON.stringify(chip)}`);
  } catch (e) {
    rec.record('REG-12 成功提示失效+待重新验证', false, String(e).slice(0, 160));
  }
} finally {
  await ctx.close().catch(() => {});
  await mockOk.close().catch(() => {});
  await mock401.close().catch(() => {});
  await mockSlow.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
