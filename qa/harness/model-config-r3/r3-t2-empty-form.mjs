// R3 套件 t2：N3 打开/刷新设置页表单为空 + REG-01（新建默认值）/ REG-02（旧存量迁移）/ REG-15（向导）
// 对应 CHECKLIST：N3-01~10、REG-01、REG-02、REG-15
import * as T from './lib-r3.mjs';

const rec = T.makeRecorder('r3-t2-empty-form');
const sleep = T.sleep;

/** 读取表单六字段当前值（空态断言用）。
 *  0.4.4：新建态不渲染「配置名称」（自动命名），name 字段缺席按空值口径；其余字段保持
 *  null 兜底（?? 链依赖 null 才能穿透大小写兜底选择器），断言处用 (st.xxx ?? '') === '' */
async function formState(page) {
  return page.evaluate(() => {
    const val = (id) => document.querySelector(id)?.value ?? null;
    const sel = document.querySelector('#model-preset, [data-testid="model-preset"]');
    return {
      name: val('#setting-modelName') ?? '',
      provider: sel ? (sel.options[sel.selectedIndex]?.textContent ?? '') : null,
      protocol: val('#model-protocol, [data-testid="model-protocol"]'),
      url: val('#setting-llmBaseurl') ?? val('#setting-llmBaseUrl') ?? val('[data-testid="llm-base-url"]'),
      key: val('[data-testid="llm-api-key"], #setting-llmApiKey'),
      model: val('[data-testid="llm-model"], #setting-llmModel'),
    };
  });
}

/** 轻说明：表单区附近含使用中配置名与编辑指引的文本（testid 优先，文本兜底） */
async function activeHint(page, nameRe) {
  return page.evaluate((re) => {
    const byTestid = document.querySelector('[data-testid="active-profile-hint"], [data-testid="current-profile-hint"]');
    if (byTestid) return { hit: re.test(byTestid.textContent ?? ''), src: 'testid', text: byTestid.textContent };
    // 文本兜底：AI 模型 section 内含「当前使用」的轻说明元素
    const section = document.querySelector('section[aria-label="AI 模型设置"]');
    if (!section) return { hit: false, src: 'no-section', text: '' };
    const cands = Array.from(section.querySelectorAll('p, span, div')).filter(
      (el) => /当前使用|正在使用/.test(el.textContent ?? '') && (el.textContent ?? '').length < 200,
    );
    const hitEl = cands.find((el) => re.test(el.textContent ?? ''));
    return { hit: !!hitEl, src: cands.length ? 'text' : 'none', text: hitEl?.textContent ?? cands.map((e) => e.textContent).join(' | ') };
  }, nameRe);
}

const ctx = await T.launchR3();
try {
  const extId = await T.getExtId(ctx);

  // ===== REG-15 全新 profile 向导：①跳过→②跳过→③完成→落地不拉回 =====
  let page = await T.openOptions(ctx, extId);
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    // 第③步：跳过说明应出现（未测试通过路径）
    const skipNote = await page.getByTestId('wizard-skip-note').textContent().catch(() => '');
    await page.getByTestId('btn-wizard-finish').click();
    await sleep(800);
    const backToWizard = await page.getByTestId('opt-wizard').isVisible().catch(() => false);
    const onRegular = await page.getByTestId('llm-base-url').isVisible().catch(() => false);
    rec.record('REG-15 向导跳过完成不拉回', !backToWizard && onRegular, `第③步跳过说明=${/跳过/.test(skipNote ?? '')} 拉回=${backToWizard} 常规页=${onRegular}`);
  } catch (e) {
    rec.record('REG-15 向导跳过完成不拉回', false, String(e).slice(0, 160));
  }

  // ===== N3-10 落地页一致：无配置时表单为空、无「含配置名的轻说明」 =====
  try {
    const st = await formState(page);
    const emptyForm =
      st.name === '' && st.url === '' && st.key === '' && st.model === '' && (st.protocol ?? 'chat-completions') === 'chat-completions';
    const hint = await activeHint(page, /.*/);
    rec.record(
      'N3-10 向导落地页表单为空（无配置时无轻说明）',
      emptyForm && !hint.hit,
      `表单=${JSON.stringify(st)} 轻说明=${JSON.stringify(hint).slice(0, 120)}`,
    );
  } catch (e) {
    rec.record('N3-10 向导落地页表单为空（无配置时无轻说明）', false, String(e).slice(0, 160));
  }

  // ===== 准备：空表单保存一份 mock 配置（同时验证 N3-07 新建语义的前半）=====
  const mock = await T.startLlmMock({ mode: 'ok' });
  try {
    await page.getByTestId('llm-base-url').fill(mock.url);
    await page.getByTestId('llm-model').fill('m-t2');
    await page.getByTestId('llm-api-key').fill('sk-qa-t2');
    // 0.4.4：新建态不渲染「配置名称」（自动命名=模型名 m-t2），后续按模型名定位
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const state = await page.evaluate(async () => {
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      const syncEntries = Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.')).map(([, v]) => v);
      return { local, syncEntries, meta: (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {} };
    });
    const profiles = state.meta.sync ? state.syncEntries : state.local;
    rec.record(
      'N3-07a 无配置时空表单保存→新建并成为使用中',
      profiles.length === 1 && state.meta.activeId === profiles[0]?.id && profiles[0]?.model === 'm-t2',
      `档案=${profiles.length} activeId=${state.meta.activeId}`,
    );
  } catch (e) {
    rec.record('N3-07a 无配置时空表单保存→新建并成为使用中', false, String(e).slice(0, 160));
  }

  // ===== N3-01 打开设置页表单为空 + 轻说明 =====
  try {
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(500);
    const st = await formState(page);
    const empty =
      st.name === '' && st.url === '' && st.key === '' && st.model === '' && (st.protocol ?? 'chat-completions') === 'chat-completions';
    const hint = await activeHint(page, /m-t2/);
    const hasGuide = /编辑/.test(hint.text ?? '');
    rec.record(
      'N3-01 打开设置页表单为空 + 轻说明（配置名+编辑指引）',
      empty && hint.hit && hasGuide,
      `表单空=${empty} 轻说明=${JSON.stringify(hint).slice(0, 160)}`,
    );
    await T.shot(page, 'n3-01-empty-form.png');
  } catch (e) {
    rec.record('N3-01 打开设置页表单为空 + 轻说明（配置名+编辑指引）', false, String(e).slice(0, 160));
  }

  // ===== N3-02 刷新后仍空 =====
  try {
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(500);
    const st = await formState(page);
    const empty = st.name === '' && st.url === '' && st.key === '' && st.model === '';
    rec.record('N3-02 刷新后表单仍为空', empty, `表单=${JSON.stringify(st)}`);
  } catch (e) {
    rec.record('N3-02 刷新后表单仍为空', false, String(e).slice(0, 160));
  }

  // ===== N3-03 轻说明视觉轻量（截图复核）=====
  try {
    const hint = await activeHint(page, /m-t2/);
    await T.shot(page, 'n3-03-hint.png');
    rec.record('N3-03 轻说明呈现（截图复核）', hint.hit, `文本=${JSON.stringify(hint.text).slice(0, 160)}`);
  } catch (e) {
    rec.record('N3-03 轻说明呈现（截图复核）', false, String(e).slice(0, 160));
  }

  // ===== N3-04 卡片「编辑」显式载入 =====
  try {
    const card = T.profileCard(page, /m-t2/);
    await card.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    const st = await formState(page);
    const loaded = st.name === 'm-t2' && st.url === mock.url && st.model === 'm-t2' && st.key === 'sk-qa-t2'; // 0.4.4：自动命名=模型名
    rec.record('N3-04 编辑载入全部字段', loaded, `表单=${JSON.stringify({ name: st.name, url: st.url, model: st.model, key: st.key ? '(有值)' : '' })}`);
  } catch (e) {
    rec.record('N3-04 编辑载入全部字段', false, String(e).slice(0, 160));
  }

  // ===== N3-05 编辑态保存=更新该份（id 不变、数量不变）=====
  try {
    await T.modelInput(page).fill('m-t2-edited');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const state = await page.evaluate(async () => {
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      const syncEntries = Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.')).map(([, v]) => v);
      return { local, syncEntries };
    });
    const profiles = [...state.local, ...state.syncEntries];
    const hit = profiles.find((p) => p.model === 'm-t2-edited');
    rec.record('N3-05 编辑保存=更新该份', profiles.length === 1 && !!hit, `档案=${profiles.length} 命中=${!!hit}`);
  } catch (e) {
    rec.record('N3-05 编辑保存=更新该份', false, String(e).slice(0, 160));
  }

  // ===== N3-08 卡片「切换」不改表单（先建第二份）=====
  try {
    // 回到空表单：直接点「添加模型配置」（dirty 应为 false——刚保存过）
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(400);
    const st0 = await formState(page);
    if (st0.url !== '') throw new Error('添加后表单未清空');
    await page.getByTestId('llm-base-url').fill(mock.url);
    await page.getByTestId('llm-model').fill('m-t2b');
    await page.getByTestId('llm-api-key').fill('sk-qa-t2b');
    // 0.4.4：新建态不渲染「配置名称」（自动命名=模型名 m-t2b），按模型名定位卡片
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const state = await page.evaluate(async () => {
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      const syncEntries = Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.')).map(([, v]) => v);
      return { local, syncEntries, meta: (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {} };
    });
    const profiles = [...state.local, ...state.syncEntries];
    const activeBefore = state.meta.activeId;
    // 刷新回空表单态再切换
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    const card = T.profileCard(page, /m-t2b/);
    await card.getByRole('button', { name: /^切换$/ }).click();
    await sleep(900);
    const meta2 = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
    const st = await formState(page);
    const formStillEmpty = st.name === '' && st.url === '' && st.model === '' && st.key === '';
    const activeChanged = meta2.activeId !== activeBefore;
    rec.record(
      'N3-08 切换不改表单',
      profiles.length === 2 && activeChanged && formStillEmpty,
      `档案=${profiles.length} active变更=${activeChanged} 表单仍空=${formStillEmpty}`,
    );
  } catch (e) {
    rec.record('N3-08 切换不改表单', false, String(e).slice(0, 160));
  }

  // ===== N3-06 空表单保存（负责人澄清语义：pristine 豁免 / 填写后完整校验，正反向两验）=====
  try {
    // —— 正向：pristine 空表单下保存其他分类修改 → 放行且不新建档案 ——
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    // AI 表单不动（pristine），改其他分类字段（笔记目标目录）
    await page.getByTestId('settings-nav-notes').click();
    await sleep(300);
    await page.getByTestId('note-dir').fill('11_Generate/');
    await page.getByTestId('settings-nav-model').click();
    await sleep(300);
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const stAfter = await page.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {});
    const errPristine = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.field-error')).map((e) => e.textContent ?? ''),
    );
    const count1 = await page.evaluate(async () => {
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      const syncEntries = Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.')).map(([, v]) => v);
      return local.length + syncEntries.length;
    });
    rec.record(
      'N3-06a pristine 空表单保存其他分类放行',
      stAfter.noteDir === '11_Generate/' && errPristine.length === 0 && count1 === 2,
      `noteDir=${stAfter.noteDir} AI字段错误=${errPristine.length} 档案数=${count1}`,
    );
    // —— 反向：空表单一旦填写（仅模型名，URL 空）→ 完整校验拦截 ——
    await page.getByTestId('llm-model').fill('m-partial');
    await sleep(300);
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const errPartial = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.field-error')).map((e) => e.textContent ?? ''),
    );
    const count2 = await page.evaluate(async () => {
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      const syncEntries = Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.')).map(([, v]) => v);
      return local.length + syncEntries.length;
    });
    rec.record(
      'N3-06b 填写后保存仍完整校验拦截',
      errPartial.length >= 1 && count2 === 2,
      `错误=${JSON.stringify(errPartial).slice(0, 120)} 档案数=${count2}`,
    );
  } catch (e) {
    rec.record('N3-06 pristine/填写保存语义', false, String(e).slice(0, 160));
  }

  // ===== N3-09 空表单点测试如实提示不发送 =====
  try {
    const before = mock.requests.length;
    await page.getByTestId('btn-llm-test').click();
    await sleep(1200);
    const after = mock.requests.length;
    const result = await page.getByTestId('llm-test-result').textContent().catch(() => '');
    const failShown = /失败|无法|请|未|地址/.test(result ?? '') && !/连接成功/.test(result ?? '');
    rec.record(
      'N3-09 空表单测试如实提示不发送',
      before === after && failShown,
      `请求数 ${before}→${after} 结果=${JSON.stringify(result)}`,
    );
  } catch (e) {
    rec.record('N3-09 空表单测试如实提示不发送', false, String(e).slice(0, 160));
  }

  // ===== REG-01 添加模型配置默认值（R1-02/03 语义）=====
  try {
    // 以干净状态开头（前序用例可能留有 dirty 表单，点添加会经丢弃确认层）
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(400);
    const st = await formState(page);
    const ph = await page.evaluate(() => ({
      url: document.querySelector('[data-testid="llm-base-url"]')?.getAttribute('placeholder') ?? '',
      model: document.querySelector('[data-testid="llm-model"]')?.getAttribute('placeholder') ?? '',
    }));
    const ok =
      st.name === '' && st.url === '' && st.key === '' && st.model === '' && (st.protocol ?? 'chat-completions') === 'chat-completions' &&
      !/bigmodel\.cn/.test(ph.url) && !/glm-5\.3-flash/.test(ph.url + ph.model);
    rec.record('REG-01 添加模型配置默认值', ok, `表单=${JSON.stringify(st)} placeholder=${JSON.stringify(ph)}`);
  } catch (e) {
    rec.record('REG-01 添加模型配置默认值', false, String(e).slice(0, 160));
  }

  // ===== REG-02 旧默认存量迁移（C-01/R1-04 语义随 N3 更新）=====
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
    const state = await page.evaluate(async () => {
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      const syncEntries = Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.')).map(([, v]) => v);
      return { local, syncEntries, meta: (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {} };
    });
    const profiles = [...state.local, ...state.syncEntries];
    const legacy = profiles.find((p) => p.name === '原有模型配置' && p.model === 'glm-5.3-flash' && p.apiKey === 'sk-qa-legacy');
    // 表单为空 + 轻说明（N3 新语义）
    const st = await formState(page);
    const formEmpty = st.url === '' && st.model === '' && st.key === '';
    const hint = await activeHint(page, /原有模型配置/);
    rec.record(
      'REG-02 旧默认存量迁移不丢失（表单空+轻说明）',
      profiles.length === 1 && !!legacy && state.meta.activeId === legacy?.id && formEmpty && hint.hit,
      `档案=${profiles.length} 原有档案=${!!legacy} 表单空=${formEmpty} 轻说明=${hint.hit}`,
    );
  } catch (e) {
    rec.record('REG-02 旧默认存量迁移不丢失（表单空+轻说明）', false, String(e).slice(0, 160));
  }
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
