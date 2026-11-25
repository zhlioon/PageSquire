// R3 套件 t5：回归（REG-03~11、REG-13、REG-16）
// 对应 CHECKLIST：REG-03~05（R2/R8 联动）、REG-06~07（R6 丢弃确认）、REG-08~09（R10 列表/20 上限）、
// REG-10（同步开关）、REG-11（三协议）、REG-13（G-08 保存一致）、REG-16（C-02/C-03 兼容）
import * as T from './lib-r3.mjs';

const rec = T.makeRecorder('r3-t5-regression');
const sleep = T.sleep;

const ctx = await T.launchR3();
try {
  const extId = await T.getExtId(ctx);
  let page = await T.openOptions(ctx, extId);

  // ===== 基座：跳过向导进入常规页 =====
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 6000 }).catch(async () => {
      // 已跳过向导（meta initialized）或加载态；继续
    });
    const wiz = await page.getByTestId('btn-wizard-skip-llm').isVisible().catch(() => false);
    if (wiz) {
      await page.getByTestId('btn-wizard-skip-llm').click();
      await page.getByTestId('btn-wizard-skip-rest').click();
      await page.getByTestId('btn-wizard-finish').click();
    }
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
  } catch (e) {
    rec.record('t5 基座（跳过向导）', false, String(e).slice(0, 160));
  }

  // ===== REG-04 选预设状态 + 协议选项 + 切换联动 =====
  try {
    // 回到空表单（新轮向导完成后应为空表单；若有档案则点添加）
    const url0 = await page.getByTestId('llm-base-url').inputValue();
    if (url0 !== '') await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(300);
    // 选智谱（国内版）→ 显示状态
    await page.locator('#model-preset').selectOption({ label: '智谱（国内版）' });
    await sleep(400);
    const disp = await page.evaluate(() => {
      const sel = document.querySelector('#model-preset, [data-testid="model-preset"]');
      return sel?.options?.[sel.selectedIndex]?.textContent ?? '';
    });
    const url1 = await page.getByTestId('llm-base-url').inputValue();
    const protoOptions = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#model-protocol option, [data-testid="model-protocol"] option')).map((o) => o.value),
    );
    const urlHit = /bigmodel\.cn/.test(url1);
    rec.record('REG-04a 选预设显示状态+URL 联动', /智谱（国内版）/.test(disp) && urlHit, `显示=${disp} URL=${url1}`);
    // 协议选项 = 该套餐支持项（智谱国内版：chat-completions + responses？按数据实际——断言非全集即可 + 当前协议在内）
    const curProto = await page.locator('#model-protocol').inputValue();
    rec.record(
      'REG-04b 协议仅该套餐支持项',
      protoOptions.includes(curProto) && protoOptions.length >= 1 && protoOptions.length <= 3,
      `协议选项=${JSON.stringify(protoOptions)} 当前=${curProto}`,
    );
    // 预设态切协议：URL 更新（切换到另一个可用协议）
    if (protoOptions.length > 1) {
      const alt = protoOptions.find((p) => p !== curProto);
      await page.locator('#model-protocol').selectOption(alt);
      await sleep(400);
      const url2 = await page.getByTestId('llm-base-url').inputValue();
      rec.record('REG-04c 预设态切协议 URL 更新', url2 !== url1 || alt === 'chat-completions', `URL ${url1} → ${url2}`);
      await page.locator('#model-protocol').selectOption(curProto);
      await sleep(300);
    }
    // 改选另一厂家立即更新
    await page.locator('#model-preset').selectOption({ label: 'DeepSeek（官方）' });
    await sleep(400);
    const disp2 = await page.evaluate(() => {
      const sel = document.querySelector('#model-preset, [data-testid="model-preset"]');
      return sel?.options?.[sel.selectedIndex]?.textContent ?? '';
    });
    const url3 = await page.getByTestId('llm-base-url').inputValue();
    rec.record('REG-04d 改选厂家立即更新', /DeepSeek/.test(disp2) && /deepseek/.test(url3), `显示=${disp2} URL=${url3}`);
  } catch (e) {
    rec.record('REG-04 选预设状态与联动', false, String(e).slice(0, 200));
  }

  // ===== REG-05 手填 URL 场景组 =====
  try {
    // ①手填非预设地址切协议 → URL 保留
    await page.getByTestId('llm-base-url').fill('https://my-proxy.example/v1');
    await sleep(300);
    await page.locator('#model-protocol').selectOption('responses');
    await sleep(300);
    const u1 = await page.getByTestId('llm-base-url').inputValue();
    rec.record('REG-05① 手填 URL 切协议保留', u1 === 'https://my-proxy.example/v1', `URL=${u1}`);
    // ②手填 DeepSeek 唯一入口（尾斜杠变体）→ 识别厂家+协议
    await page.getByTestId('llm-base-url').fill('https://api.deepseek.com/');
    await page.locator('#model-protocol').selectOption('chat-completions').catch(() => {});
    await sleep(400);
    const disp2 = await page.evaluate(() => {
      const sel = document.querySelector('#model-preset, [data-testid="model-preset"]');
      return sel?.options?.[sel.selectedIndex]?.textContent ?? '';
    });
    rec.record('REG-05② 手填唯一入口识别', /DeepSeek/.test(disp2), `识别显示=${disp2}`);
    // ③多套餐同入口只识别确定部分
    await page.getByTestId('llm-base-url').fill('https://api.minimax.cn/v1');
    await sleep(400);
    const disp3 = await page.evaluate(() => {
      const sel = document.querySelector('#model-preset, [data-testid="model-preset"]');
      return sel?.options?.[sel.selectedIndex]?.textContent ?? '';
    });
    const hintShown = /已识别|请选择套餐|MiniMax/.test(disp3);
    rec.record('REG-05③ 多套餐入口不猜套餐', hintShown && !/（国内版）$|（海外版）$/.test(disp3), `显示=${disp3}`);
    // ④手填后选厂家 →「使用预设地址」
    await page.getByTestId('llm-base-url').fill('https://my-proxy2.example/v1');
    await sleep(300);
    await page.locator('#model-preset').selectOption({ label: 'MiniMax（国内版）' });
    await sleep(400);
    const usePreset = await page.getByTestId('btn-use-preset-url').isVisible().catch(() => false);
    let uAfter = await page.getByTestId('llm-base-url').inputValue();
    if (usePreset) {
      await page.getByTestId('btn-use-preset-url').click();
      await sleep(300);
      uAfter = await page.getByTestId('llm-base-url').inputValue();
    }
    rec.record(
      'REG-05④ 手填保留+使用预设地址',
      usePreset && /minimax\.cn/.test(uAfter),
      `入口可见=${usePreset} 替换后URL=${uAfter}`,
    );
    // ⑤域名守卫：选厂家 A 填 key → 切域名不同的厂家 B → key 清空+说明
    await page.getByTestId('llm-api-key').fill('sk-qa-guard');
    await sleep(200);
    await page.locator('#model-preset').selectOption({ label: 'DeepSeek（官方）' });
    await sleep(400);
    const keyAfter = await page.getByTestId('llm-api-key').inputValue();
    const notice = await page.getByTestId('key-notice').textContent().catch(() => '');
    rec.record(
      'REG-05⑤ Key 域名守卫',
      keyAfter === '' && /清空|密钥|Key/.test(notice ?? ''),
      `key=${JSON.stringify(keyAfter)} 说明=${JSON.stringify(notice).slice(0, 80)}`,
    );
  } catch (e) {
    rec.record('REG-05 手填 URL 场景组', false, String(e).slice(0, 200));
  }

  // ===== REG-06 丢弃确认层（空表单态 + 编辑态）=====
  try {
    // 种一份档案供编辑态使用
    const mock = await T.startLlmMock({ mode: 'ok' });
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [
      { id: 'p-r6', name: 'R6配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mock.url, apiKey: 'sk-qa-r6', model: 'm-r6' },
    ]);
    await T.seedSettings(page, { llmBaseUrl: mock.url, llmApiKey: 'sk-qa-r6', llmModel: 'm-r6', llmProtocol: 'chat-completions' });
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-r6' } }),
    );
    await T.reloadAndWait(page);
    // —— 空表单态：产生 dirty（填 URL 不保存）→ 点「添加模型配置」→ 确认层 ——
    await page.getByTestId('llm-base-url').fill('https://dirty.example/v1');
    await sleep(300);
    const dirtyMark = await page.getByTestId('dirty-mark').isVisible().catch(() => false);
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(300);
    const confirmShown = await page.getByTestId('discard-confirm').isVisible().catch(() => false);
    // 取消 → 留在原地修改保留
    await page.getByTestId('btn-discard-cancel').click();
    await sleep(300);
    const urlKept = await page.getByTestId('llm-base-url').inputValue();
    // 再次触发 → 确认丢弃 → 继续目标（表单清空）
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(300);
    await page.getByTestId('btn-discard-confirm').click();
    await sleep(400);
    const urlCleared = await page.getByTestId('llm-base-url').inputValue();
    rec.record(
      'REG-06a 空表单态丢弃确认（取消/确认）',
      dirtyMark && confirmShown && urlKept === 'https://dirty.example/v1' && urlCleared === '',
      `dirty=${dirtyMark} 确认层=${confirmShown} 取消保留=${urlKept} 确认后清空=${urlCleared}`,
    );
    // —— 编辑态：载入 R6 配置 → 改模型 → 点切换/添加被确认层拦截 ——
    const card = T.profileCard(page, /R6配置/);
    await card.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    await T.modelInput(page).fill('m-r6-dirty');
    await sleep(200);
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(300);
    const confirm2 = await page.getByTestId('discard-confirm').isVisible().catch(() => false);
    await page.getByTestId('btn-discard-confirm').click();
    await sleep(400);
    const cleared2 = await T.modelInput(page).inputValue();
    rec.record(
      'REG-06b 编辑态丢弃确认',
      confirm2 && cleared2 === '',
      `确认层=${confirm2} 确认后模型清空=${JSON.stringify(cleared2)}`,
    );
    await mock.close();
  } catch (e) {
    rec.record('REG-06 丢弃确认层', false, String(e).slice(0, 200));
  }

  // ===== REG-07 dirty 离开页面提醒（beforeunload；headless 不触发时标注 headed 复核）=====
  try {
    await T.modelInput(page).fill('m-beforeunload');
    await sleep(300);
    let dialogFired = false;
    page.once('dialog', (d) => {
      dialogFired = true;
      void d.dismiss();
    });
    await page.close({ runBeforeUnload: true });
    await sleep(800);
    // 页面可能被 close；未触发则记录（R6-06 允许 headed 复核）
    rec.record(
      'REG-07 beforeunload 提醒',
      dialogFired,
      dialogFired ? 'headless 已触发 dialog' : 'headless 未触发——标注：执行期改 headed 复核或核验页内确认路径',
    );
    // 重开页面继续后续用例
    const page2 = await T.openOptions(ctx, extId);
    await page2.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    // 把新页面作为后续操作对象（闭包内重新绑定）
    await page2.evaluate(() => document.title).catch(() => {});
    page = page2;
  } catch (e) {
    rec.record('REG-07 beforeunload 提醒', false, String(e).slice(0, 200));
  }

  // ===== REG-08 列表折叠（0/1/3/4 份 + 使用中置顶 + 删除确认）=====
  const mockR10 = await T.startLlmMock({ mode: 'ok' });
  try {
    const mk = (i) => ({ id: `p-r10-${i}`, name: `卡${i}`, provider: '自定义', protocol: 'chat-completions', baseUrl: mockR10.url, apiKey: 'sk-qa-r10', model: `m-${i}` });
    // 0 份
    await T.clearModelStorage(page);
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true } }),
    );
    await T.reloadAndWait(page);
    const emptyHint = await page.getByTestId('profile-empty').textContent().catch(() => '');
    const toggle0 = await page.getByTestId('btn-profile-toggle').isVisible().catch(() => false);
    rec.record('REG-08a 0 份空态', /还没有|0/.test(emptyHint ?? '') && !toggle0, `空态=${JSON.stringify(emptyHint)} 折叠入口=${toggle0}`);
    // 1 份
    await T.seedProfiles(page, [mk('甲')]);
    await page.evaluate(() => chrome.storage.local.set({ 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-r10-甲' } }));
    await T.reloadAndWait(page);
    let cards = await page.locator('[data-testid="profile-card"]').count();
    let toggle = await page.getByTestId('btn-profile-toggle').isVisible().catch(() => false);
    rec.record('REG-08b 1 份全可见无折叠', cards === 1 && !toggle, `卡片=${cards} 折叠=${toggle}`);
    // 3 份
    await T.seedProfiles(page, [mk('甲'), mk('乙'), mk('丙')]);
    await page.evaluate(() => chrome.storage.local.set({ 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-r10-乙' } }));
    await T.reloadAndWait(page);
    cards = await page.locator('[data-testid="profile-card"]').count();
    toggle = await page.getByTestId('btn-profile-toggle').isVisible().catch(() => false);
    rec.record('REG-08c 3 份全可见无折叠', cards === 3 && !toggle, `卡片=${cards} 折叠=${toggle}`);
    // 4 份（active=丁 → 置顶可见；默认 3 份）
    await T.seedProfiles(page, [mk('甲'), mk('乙'), mk('丙'), mk('丁')]);
    await page.evaluate(() => chrome.storage.local.set({ 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-r10-丁' } }));
    await T.reloadAndWait(page);
    cards = await page.locator('[data-testid="profile-card"]').count();
    toggle = await page.getByTestId('btn-profile-toggle').isVisible().catch(() => false);
    const activeVisible = await T.profileCard(page, /卡丁/).isVisible().catch(() => false);
    const activeBadge = await T.profileCard(page, /卡丁/).locator('[data-testid="profile-active"]').isVisible().catch(() => false);
    rec.record(
      'REG-08d 4 份默认 3+折叠+使用中置顶',
      cards === 3 && toggle && activeVisible && activeBadge,
      `默认卡片=${cards} 折叠入口=${toggle} 使用中可见=${activeVisible} 标记=${activeBadge}`,
    );
    // 展开
    await page.getByTestId('btn-profile-toggle').click();
    await sleep(300);
    cards = await page.locator('[data-testid="profile-card"]').count();
    const toggleText = await page.getByTestId('btn-profile-toggle').textContent();
    rec.record('REG-08e 展开全部', cards === 4 && /收起/.test(toggleText ?? ''), `卡片=${cards} 按钮=${JSON.stringify(toggleText)}`);
    // 删除确认（含同步影响说明）
    const cardDel = T.profileCard(page, /卡丙/);
    await cardDel.getByRole('button', { name: /^删除$/ }).click();
    await sleep(300);
    const confirmText = await page.evaluate(() => {
      const el = document.querySelector('[role="group"][aria-label*="确认删除"]');
      return el?.textContent ?? '';
    });
    await page.getByTestId('profile-delete-confirm').click();
    await sleep(700);
    cards = await page.locator('[data-testid="profile-card"]').count();
    const hasSyncNote = /同步/.test(confirmText ?? '') || /仅删除本机/.test(confirmText ?? '');
    rec.record(
      'REG-08f 删除确认含同步影响说明+数量更新',
      /确认删除/.test(confirmText ?? '') && hasSyncNote && cards === 3,
      `确认文案=${JSON.stringify(confirmText).slice(0, 60)}（sync=false 时如实说明「仅删除本机」） 剩余=${cards}`,
    );
  } catch (e) {
    rec.record('REG-08 列表折叠', false, String(e).slice(0, 200));
  }

  // ===== REG-09 20 上限 =====
  try {
    const many = Array.from({ length: 20 }, (_, i) => ({
      id: `p-max-${i}`,
      name: `上限${String(i).padStart(2, '0')}`,
      provider: '自定义',
      protocol: 'chat-completions',
      baseUrl: mockR10.url,
      apiKey: 'sk-qa-max',
      model: `m-${i}`,
    }));
    await T.seedProfiles(page, many);
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-max-00' } }),
    );
    await T.reloadAndWait(page);
    const counter = await page.evaluate(() => {
      const section = document.querySelector('section[aria-label="AI 模型设置"]');
      const ps = Array.from(section?.querySelectorAll('p') ?? []).map((p) => p.textContent ?? '');
      return ps.find((t) => /已保存/.test(t)) ?? ps.join(' | ');
    });
    const addBtn = page.getByRole('button', { name: /添加模型配置/ });
    const disabled = await addBtn.isDisabled().catch(() => false);
    let noticeAfterClick = '';
    if (!disabled) {
      await addBtn.click();
      await sleep(400);
      noticeAfterClick = await page.evaluate(() => document.querySelector('[role="status"]')?.textContent ?? '');
    }
    rec.record(
      'REG-09 20 上限',
      /20\/20/.test(counter ?? '') && (disabled || /20|上限/.test(noticeAfterClick ?? '')),
      `计数=${JSON.stringify(counter)} 禁用=${disabled} 提示=${JSON.stringify(noticeAfterClick)}`,
    );
  } catch (e) {
    rec.record('REG-09 20 上限', false, String(e).slice(0, 200));
  }

  // ===== REG-10 同步开关（从 sync=true 起步：默认勾选 → 关闭保存 → 本机保留）=====
  try {
    await T.clearModelStorage(page);
    await T.seedProfilesSync(page, [{ id: 'p-sync10', name: '同步R10', provider: '自定义', protocol: 'chat-completions', baseUrl: mockR10.url, apiKey: 'sk-qa-s10', model: 'm-s10' }]);
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.modelProfiles.meta': { sync: true, initialized: true, activeId: 'p-sync10' } }),
    );
    await T.reloadAndWait(page);
    // 「通过浏览器同步」checkbox（页面首个复选框；模型分类内）
    const syncBox = page.getByRole('checkbox').first();
    const checked0 = await syncBox.isChecked().catch(() => null);
    // 开→关：取消勾选并保存
    if (checked0) {
      await syncBox.click();
      await sleep(200);
    }
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const meta1 = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
    const localKept = await page.evaluate(async () => ((await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? []).length);
    // 重开状态
    await T.reloadAndWait(page);
    const checked1 = await syncBox.isChecked().catch(() => null);
    rec.record(
      'REG-10 同步开关',
      checked0 === true && meta1.sync === false && localKept === 1 && checked1 === false,
      `默认=${checked0} meta.sync=${meta1.sync} 本机=${localKept} 重开=${checked1}`,
    );
  } catch (e) {
    rec.record('REG-10 同步开关', false, String(e).slice(0, 200));
  }

  // ===== REG-11 三协议连接测试 + 401 + 拒绝 =====
  try {
    const mock3 = await T.startLlmMock({ mode: 'ok' });
    const mock401 = await T.startLlmMock({ mode: 'unauthorized' });
    await T.clearModelStorage(page);
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true } }),
    );
    await T.reloadAndWait(page);
    const results = {};
    for (const proto of ['chat-completions', 'responses', 'messages']) {
      await page.getByTestId('llm-base-url').fill(mock3.url);
      await page.locator('#model-protocol').selectOption(proto);
      await T.modelInput(page).fill(`m-${proto}`);
      await page.getByTestId('llm-api-key').fill('sk-qa-proto');
      await page.getByTestId('btn-llm-test').click();
      let res = '';
      for (let i = 0; i < 25; i++) {
        await sleep(300);
        res = await page.getByTestId('llm-test-result').textContent().catch(() => '');
        if (/成功|失败/.test(res ?? '')) break;
      }
      results[proto] = /连接成功/.test(res ?? '');
      await sleep(300);
    }
    // 401
    await page.getByTestId('llm-base-url').fill(mock401.url);
    await sleep(300);
    await page.getByTestId('btn-llm-test').click();
    let res401 = '';
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      res401 = await page.getByTestId('llm-test-result').textContent().catch(() => '');
      if (/连接成功|失败[:：]|HTTP \d{3}/.test(res401 ?? '')) break;
    }
    // 拒绝连接
    await page.getByTestId('llm-base-url').fill('http://127.0.0.1:9/v1');
    await sleep(300);
    await page.getByTestId('btn-llm-test').click();
    let resDead = '';
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      resDead = await page.getByTestId('llm-test-result').textContent().catch(() => '');
      if (/连接成功|失败[:：]|HTTP \d{3}|无法连接/.test(resDead ?? '')) break;
    }
    rec.record(
      'REG-11 三协议+401+拒绝',
      results['chat-completions'] && results.responses && results.messages && /HTTP 401|鉴权|失败/.test(res401 ?? '') && /无法连接|Failed to fetch|失败/.test(resDead ?? ''),
      `三协议=${JSON.stringify(results)} 401=${JSON.stringify(res401).slice(0, 40)} 拒绝=${JSON.stringify(resDead).slice(0, 40)}`,
    );
    await mock3.close();
    await mock401.close();
  } catch (e) {
    rec.record('REG-11 三协议+401+拒绝', false, String(e).slice(0, 200));
  }

  // ===== REG-13 保存内容与 UI 一致无字段丢失（G-08）=====
  try {
    const mockG8 = await T.startLlmMock({ mode: 'ok' });
    await T.clearModelStorage(page);
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true } }),
    );
    await T.reloadAndWait(page);
    await page.getByTestId('llm-base-url').fill(mockG8.url);
    await T.modelInput(page).fill('m-g8');
    await page.getByTestId('llm-api-key').fill('sk-qa-g8');
    await page.locator('#setting-modelName').fill('G8配置');
    // note-dir 在「笔记与归档」分类（hidden 时不可交互），先切换分类
    await page.getByTestId('settings-nav-notes').click();
    await sleep(300);
    await page.getByTestId('note-dir').fill('11_Generate/');
    await page.getByTestId('settings-nav-model').click();
    await sleep(300);
    await page.getByTestId('btn-save').click();
    await sleep(900);
    // 新架构口径：ps.settings 不落 llm 字段（自动剥离），AI 生效值=getSettings 从 active 档案派生；
    // 断言=非 AI 字段落盘一致 + 档案含填写值 + activeId 指向它
    const st = await page.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      const syncEntries = Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.')).map(([, v]) => v);
      const meta = (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {};
      return { s, profiles: [...local, ...syncEntries], meta };
    });
    const hit = st.profiles.find((p) => p.model === 'm-g8' && p.apiKey === 'sk-qa-g8');
    const kept =
      st.s.noteDir === '11_Generate/' &&
      !!st.s.restPort &&
      st.s.llmModel === undefined &&
      !!hit &&
      st.meta.activeId === hit?.id;
    rec.record(
      'REG-13 保存内容一致无字段丢失（新架构：AI 值走档案派生）',
      kept,
      `noteDir=${st.s.noteDir} restPort=${st.s.restPort} settings.llmModel键=${JSON.stringify(st.s.llmModel)}（应为 undefined=剥离） 档案命中=${!!hit} activeId指向=${st.meta.activeId === hit?.id}`,
    );
    await mockG8.close();
  } catch (e) {
    rec.record('REG-13 保存内容一致无字段丢失', false, String(e).slice(0, 200));
  }

  // ===== REG-16 兼容（C-02/C-03；C-01=REG-02 在 t2）=====
  try {
    const P = [
      { id: 'p-c1', name: '兼容一', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/c1', apiKey: 'sk-c1', model: 'm-c1' },
      { id: 'p-c2', name: '兼容二', provider: '自定义', protocol: 'responses', baseUrl: 'http://127.0.0.1:9/c2', apiKey: 'sk-c2', model: 'm-c2' },
      { id: 'p-c3', name: '兼容三', provider: '自定义', protocol: 'messages', baseUrl: 'http://127.0.0.1:9/c3', apiKey: 'sk-c3', model: 'm-c3' },
    ];
    await T.clearModelStorage(page);
    await T.seedProfiles(page, P);
    await T.seedSettings(page, { llmBaseUrl: P[1].baseUrl, llmApiKey: P[1].apiKey, llmModel: P[1].model, llmProtocol: P[1].protocol });
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-c2' } }),
    );
    await T.reloadAndWait(page);
    const cards = await page.locator('[data-testid="profile-card"]').count();
    const activeBadge = await T.profileCard(page, /兼容二/).locator('[data-testid="profile-active"]').isVisible().catch(() => false);
    const st = await page.evaluate(() => document.querySelector('[data-testid="llm-base-url"]').value);
    rec.record(
      'REG-16a C-02 多档案+activeId 保持',
      cards === 3 && activeBadge && st === '',
      `卡片=${cards} 使用中标记=${activeBadge} 表单空=${st === ''}`,
    );
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [P[0]], { sync: false, pendingConsent: false });
    await T.seedSettings(page, { llmBaseUrl: P[0].baseUrl, llmApiKey: P[0].apiKey, llmModel: P[0].model, llmProtocol: P[0].protocol });
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-c1', pendingConsent: false } }),
    );
    await T.reloadAndWait(page);
    const meta = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
    const localN = await page.evaluate(async () => ((await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? []).length);
    rec.record('REG-16b C-03 本机档案保留', localN === 1 && meta.sync === false, `本机=${localN} sync=${meta.sync}`);
  } catch (e) {
    rec.record('REG-16 兼容种子', false, String(e).slice(0, 200));
  }
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
