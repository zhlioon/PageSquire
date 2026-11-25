// R3 套件 t1：N1 厂家固定排序 + N2 模型候选自绘下拉
// 对应 CHECKLIST：N1-01~04、N2-01~11（N2-12 窄窗归入 t6 视觉套件）
import * as T from './lib-r3.mjs';

const rec = T.makeRecorder('r3-t1-order-combobox');
const sleep = T.sleep;

/** 确保候选弹层展开：不可见时才点触发按钮（避免对已展开弹层点击反而关闭） */
async function ensurePopOpen(page) {
  const open = await page
    .evaluate(() => {
      const pop = document.querySelector('[data-testid="llm-model-pop"], [role="listbox"]');
      return !!pop && pop.offsetParent !== null;
    })
    .catch(() => false);
  if (!open) {
    const toggle = await T.comboboxToggle(page);
    await toggle.click();
    await sleep(300);
  }
  return T.comboboxList(page);
}

const ctx = await T.launchR3();
try {
  const extId = await T.getExtId(ctx);
  let page = await T.openOptions(ctx, extId);

  // ===== 全新 profile → 向导第①步 → N1-03 向导控件排序 → 跳过到常规页 =====
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('model-preset').waitFor({ timeout: 8000 });
    const wizGroups = await T.readPresetGroups(page);
    const wizLabels = (wizGroups ?? []).map((g) => g.label);
    rec.record(
      'N1-03 向导控件固定顺序',
      wizGroups !== null && JSON.stringify(wizLabels) === JSON.stringify(T.PROVIDER_ORDER),
      `向导 optgroup=${JSON.stringify(wizLabels)}`,
    );
    await T.shot(page, 'n1-03-wizard-order.png');
    // 跳过：①→②→③→完成
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    await page.getByTestId('btn-wizard-finish').click();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
  } catch (e) {
    rec.record('N1-03 向导控件固定顺序', false, String(e).slice(0, 160));
    try {
      await page.getByTestId('btn-wizard-skip-llm').click();
      await page.getByTestId('btn-wizard-skip-rest').click();
      await page.getByTestId('btn-wizard-finish').click();
      await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    } catch { /* 后续用例自行失败 */ }
  }

  // ===== N1-01/02 常规页空表单 optgroup =====
  try {
    // 确保空表单（新轮已向导完成；若已有使用中配置，表单应为空态——按 N3 语义，直接读下拉即可）
    const groups = await T.readPresetGroups(page);
    const labels = (groups ?? []).map((g) => g.label);
    const orderOk = JSON.stringify(labels) === JSON.stringify(T.PROVIDER_ORDER);
    rec.record('N1-01 厂家固定顺序（常规页）', groups !== null && orderOk, `optgroup=${JSON.stringify(labels)}`);
    rec.record(
      'N1-02 分组选项集合与数据一致',
      (() => {
        if (!groups) return false;
        const presets = T.loadPresets();
        const byProv = new Map();
        for (const p of presets) {
          if (!byProv.has(p.provider)) byProv.set(p.provider, new Set());
          byProv.get(p.provider).add(p.label);
        }
        return groups.every((g) => {
          const expect = [...(byProv.get(g.label) ?? [])].sort();
          return expect.length > 0 && JSON.stringify([...g.options].sort()) === JSON.stringify(expect);
        });
      })(),
      `组数=${groups?.length}`,
    );
    await T.shot(page, 'n1-01-provider-order.png');
  } catch (e) {
    rec.record('N1-01 厂家固定顺序（常规页）', false, String(e).slice(0, 160));
    rec.record('N1-02 分组选项集合与数据一致', false, String(e).slice(0, 160));
  }

  // ===== N2 前置：选 MiniMax（国内版） =====
  try {
    await page.locator('#model-preset').selectOption({ label: 'MiniMax（国内版）' });
    await sleep(400);
    const url = await page.getByTestId('llm-base-url').inputValue();
    if (!url.includes('minimax.cn')) throw new Error('选套餐后 URL 未填入 minimax.cn：' + url);
  } catch (e) {
    rec.record('N2 前置选择套餐', false, String(e).slice(0, 160));
  }

  // N2-01 datalist 消失 + combobox aria
  try {
    const dom = await page.evaluate(() => {
      const dl = document.querySelector('datalist#model-id-options, datalist');
      const input = document.querySelector('#setting-llmModel');
      return {
        datalistCount: document.querySelectorAll('datalist').length,
        targetDatalist: !!dl,
        inputListAttr: input?.getAttribute('list') ?? null,
        role: input?.getAttribute('role'),
        ariaExpanded: input?.getAttribute('aria-expanded'),
        ariaControls: input?.getAttribute('aria-controls'),
        ariaAutocomplete: input?.getAttribute('aria-autocomplete'),
      };
    });
    const notDatalist = dom.datalistCount === 0 || dom.inputListAttr === null;
    const comboboxAria = dom.role === 'combobox' || (dom.ariaExpanded !== null && dom.ariaControls !== null) || dom.ariaAutocomplete !== null;
    rec.record(
      'N2-01 datalist 不再作为候选来源 + combobox 语义',
      notDatalist && comboboxAria,
      JSON.stringify(dom),
    );
  } catch (e) {
    rec.record('N2-01 datalist 不再作为候选来源 + combobox 语义', false, String(e).slice(0, 160));
  }

  // N2-02 点击触发按钮展开全部候选（MiniMax 国内 chat-completions 唯一模型 2 项）
  let list = null;
  try {
    const toggle = await T.comboboxToggle(page);
    await toggle.click();
    await sleep(300);
    list = await T.comboboxList(page);
    const options = (await T.readOptions(list)).map((s) => s.trim());
    const uniq = [...new Set(options)];
    rec.record(
      'N2-02 展开显示全部候选',
      options.length === 2 && uniq.length === 2 && options.includes('MiniMax-M3') && options.includes('MiniMax-M3.1-Flash'),
      `options=${JSON.stringify(options)}`,
    );
    await T.shotViewport(page, 'n2-02-expand.png');
  } catch (e) {
    rec.record('N2-02 展开显示全部候选', false, String(e).slice(0, 160));
  }

  // N2-03 核心回归：输入长值/短值时候选不被前缀过滤吞掉
  try {
    const input = T.modelInput(page);
    await input.press('Escape');
    await input.fill('MiniMax-M3.1-Flash');
    list = await ensurePopOpen(page);
    let options = (await T.readOptions(list)).map((s) => s.trim());
    const longInputKeepsShort = options.includes('MiniMax-M3');
    await input.fill('MiniMax-M3');
    await sleep(200);
    list = await ensurePopOpen(page);
    options = (await T.readOptions(list)).map((s) => s.trim());
    const shortInputKeepsLong = options.includes('MiniMax-M3.1-Flash');
    rec.record(
      'N2-03 输入有值时候选不被前缀过滤吞掉（双向）',
      longInputKeepsShort && shortInputKeepsLong,
      `长值含短项=${longInputKeepsShort} 短值含长项=${shortInputKeepsLong}`,
    );
    await T.shotViewport(page, 'n2-03-no-prefix-filter.png');
    await input.fill('');
    await input.press('Escape');
  } catch (e) {
    rec.record('N2-03 输入有值时候选不被前缀过滤吞掉（双向）', false, String(e).slice(0, 160));
  }

  // N2-04 匹配项排前 + 高亮（实现：命中段内联 ps-action-text + font-weight:600；匹配为包含匹配）
  try {
    const input = T.modelInput(page);
    await input.press('Escape');
    await input.fill('M3');
    list = await ensurePopOpen(page);
    const options = (await T.readOptions(list)).map((s) => s.trim()).filter((s) => s && !s.includes('直接使用'));
    const both = options.includes('MiniMax-M3') && options.includes('MiniMax-M3.1-Flash');
    const matchFirst = options[0].includes('M3');
    // 高亮：命中段 span（ps-action-text 色 / font-weight:600 或等价标记元素）
    const highlightInfo = await list.evaluate((el) => {
      const first = el.querySelector('[data-testid="combo-option"], [role="option"]');
      if (!first) return false;
      const span = first.querySelector('span[style*="font-weight: 600"], span[style*="font-weight:600"], mark, strong, b, .matched, .hl');
      return !!span;
    });
    rec.record(
      'N2-04 匹配项排前且高亮',
      both && options.length >= 2 && matchFirst && highlightInfo,
      `options=${JSON.stringify(options)} 首项匹配=${matchFirst} 高亮标记=${highlightInfo}`,
    );
    await T.shotViewport(page, 'n2-04-match-first.png');
    await input.fill('');
    await input.press('Escape');
  } catch (e) {
    rec.record('N2-04 匹配项排前且高亮', false, String(e).slice(0, 160));
  }

  // N2-05 无匹配提示 + 自定义输入不阻止
  try {
    const input = T.modelInput(page);
    await input.fill('my-own-model');
    list = await ensurePopOpen(page);
    const text = (await list.textContent().catch(() => '')) ?? '';
    const hasHint = text.includes('直接使用') || text.includes('my-own-model');
    // Enter 采纳提示项（或直接确认），输入框保留自定义值
    await input.press('Enter');
    await sleep(200);
    const value = await input.inputValue();
    rec.record(
      'N2-05 无匹配显示提示且不阻止自定义输入',
      hasHint && value === 'my-own-model',
      `提示=${hasHint} 终值=${value}`,
    );
    await input.fill('');
    await input.press('Escape');
  } catch (e) {
    rec.record('N2-05 无匹配显示提示且不阻止自定义输入', false, String(e).slice(0, 160));
  }

  // N2-06 键盘 ↓↑/Home/End/Enter
  try {
    const input = T.modelInput(page);
    await input.click();
    list = await ensurePopOpen(page);
    const activeSel = '[aria-selected="true"], [data-active="true"], .active, [class*="highlight"]';
    const activeText = async () => {
      const act = list.locator(activeSel).first();
      return (await act.textContent().catch(() => ''))?.trim() ?? '';
    };
    await input.press('ArrowDown');
    await sleep(150);
    const first = await activeText();
    await input.press('ArrowDown');
    await sleep(150);
    const second = await activeText();
    await input.press('ArrowUp');
    await sleep(150);
    const back = await activeText();
    await input.press('Home');
    await sleep(150);
    const home = await activeText();
    await input.press('End');
    await sleep(150);
    const end = await activeText();
    await input.press('Enter');
    await sleep(200);
    const value = await input.inputValue();
    const kbOk =
      first === 'MiniMax-M3' &&
      second === 'MiniMax-M3.1-Flash' &&
      back === 'MiniMax-M3' &&
      home === 'MiniMax-M3' &&
      end === 'MiniMax-M3.1-Flash' &&
      value === 'MiniMax-M3.1-Flash';
    rec.record(
      'N2-06 键盘 ↓↑/Home/End/Enter 完整可用',
      kbOk,
      `first=${first} second=${second} back=${back} home=${home} end=${end} 采纳值=${value}`,
    );
    await input.fill('');
  } catch (e) {
    rec.record('N2-06 键盘 ↓↑/Home/End/Enter 完整可用', false, String(e).slice(0, 160));
  }

  // N2-07 Esc 关闭焦点返回触发按钮 + 点外关闭
  try {
    const input = T.modelInput(page);
    const toggle = await T.comboboxToggle(page);
    await toggle.click();
    await sleep(250);
    let openAfterClick = await comboboxOpen(page);
    await input.press('Escape');
    await sleep(250);
    const closedAfterEsc = !(await comboboxOpen(page));
    const focusAfterEsc = await page.evaluate(() => {
      const el = document.activeElement;
      return {
        isToggle: !!(el && el.tagName === 'BUTTON' && /model|toggle|展开|候选/i.test((el.getAttribute('data-testid') ?? '') + (el.getAttribute('aria-label') ?? '') + (el.getAttribute('title') ?? '') + (el.textContent ?? ''))),
        tag: el?.tagName,
        testid: el?.getAttribute('data-testid'),
      };
    });
    // 重新展开后点外关闭
    await toggle.click();
    await sleep(250);
    await page.locator('h1, .section-title').first().click();
    await sleep(250);
    const closedOutside = !(await comboboxOpen(page));
    rec.record(
      'N2-07 Esc 关闭焦点返回 + 点外关闭',
      openAfterClick && closedAfterEsc && closedOutside && focusAfterEsc.isToggle,
      `展开=${openAfterClick} esc关闭=${closedAfterEsc} 点外关闭=${closedOutside} 焦点=${JSON.stringify(focusAfterEsc)}`,
    );
    async function comboboxOpen(p) {
      return p.evaluate(() => {
        const lb = document.querySelector('[role="listbox"], [data-testid="model-combobox-list"], [data-testid="model-candidates-list"]');
        return !!lb && lb.offsetParent !== null;
      });
    }
  } catch (e) {
    rec.record('N2-07 Esc 关闭焦点返回 + 点外关闭', false, String(e).slice(0, 160));
  }

  // N2-08 智谱 glm-5 前缀延伸不被吞（基准=命中 URL 的 preset 模型集，数据对照）
  try {
    await page.locator('#model-preset').selectOption({ label: '智谱（国内版）' });
    await sleep(400);
    const input = T.modelInput(page);
    await input.fill('glm-5');
    list = await ensurePopOpen(page);
    const options = (await T.readOptions(list)).map((s) => s.trim());
    // 数据基准：api/paas/v4 chat-completions 命中 preset 的模型集（20 个；glm-5.4 属 Coding 套餐入口不在其中）
    const presets = T.loadPresets();
    const urlNow = await page.getByTestId('llm-base-url').inputValue();
    const hitPresets = presets.filter((p) => p.baseUrl === urlNow.trim() && p.protocol === 'chat-completions');
    const expectSet = [...new Set(hitPresets.flatMap((p) => p.models))].sort();
    const actualSet = [...new Set(options)].sort();
    const setDataOk = JSON.stringify(actualSet) === JSON.stringify(expectSet);
    const need = ['glm-5', 'glm-5.1', 'glm-5.3', 'glm-5.3-flash'];
    const allVisible = need.every((m) => options.some((o) => o.includes(m)));
    rec.record(
      'N2-08 glm-5 前缀延伸候选全部可见（不过滤）',
      allVisible && setDataOk,
      `候选=${options.length} 数据基准=${expectSet.length} 集合一致=${setDataOk} 缺失=${need.filter((m) => !options.some((o) => o.includes(m))).join(',') || '无'}`,
    );
    await input.fill('');
    await input.press('Escape');
  } catch (e) {
    rec.record('N2-08 glm-5 前缀延伸候选全部可见（不过滤）', false, String(e).slice(0, 160));
  }

  // N2-09 多套餐同入口候选去重（R9 换控件重验）
  try {
    await page.locator('#model-preset').selectOption({ label: 'MiniMax（国内版）' });
    await sleep(400);
    await page.keyboard.press('Escape');
    list = await ensurePopOpen(page);
    const options = (await T.readOptions(list)).map((s) => s.trim()).filter(Boolean);
    const uniq = new Set(options);
    // 智谱国内版唯一入口：候选与数据基准一致且唯一
    await page.keyboard.press('Escape');
    await page.locator('#model-preset').selectOption({ label: '智谱（国内版）' });
    await sleep(400);
    list = await ensurePopOpen(page);
    const zg = (await T.readOptions(list)).map((s) => s.trim()).filter(Boolean);
    const zgUniq = new Set(zg);
    rec.record(
      'N2-09 候选去重（多套餐同入口）',
      options.length === uniq.size && options.length === 2 && zg.length === zgUniq.size,
      `minimax=${options.length}/uniq=${uniq.size} 智谱=${zg.length}/uniq=${zgUniq.size}`,
    );
    await page.keyboard.press('Escape');
  } catch (e) {
    rec.record('N2-09 候选去重（多套餐同入口）', false, String(e).slice(0, 160));
  }

  // N2-10 自定义模型名保存 + 重新编辑回显
  try {
    const input = T.modelInput(page);
    await input.fill('glm-custom-qa');
    // 选回 MiniMax 避免智谱 URL 与自定义模型组合保存歧义？——保持智谱 URL 也可（校验只要求合法地址）
    await page.getByTestId('llm-api-key').fill('sk-qa-t1-key');
    await page.locator('#setting-modelName').fill('T1自定义模型');
    await page.getByTestId('btn-save').click();
    await sleep(800);
    const state = await page.evaluate(async () => {
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      const syncEntries = Object.entries(await chrome.storage.sync.get(null))
        .filter(([k]) => k.startsWith('ps.modelProfile.'))
        .map(([, v]) => v);
      return { local, syncEntries, meta: (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {} };
    });
    const profiles = state.meta.sync ? state.syncEntries : state.local;
    const hit = profiles.find((p) => p.model === 'glm-custom-qa');
    rec.record('N2-10 自定义模型名保存', !!hit, `档案数=${profiles.length} 命中=${!!hit}`);
    if (hit) {
      // 重新编辑回显
      const card = T.profileCard(page, /T1自定义模型/);
      await card.getByRole('button', { name: /^编辑$/ }).click();
      await sleep(400);
      const back = await T.modelInput(page).inputValue();
      rec.record('N2-10b 自定义模型回显', back === 'glm-custom-qa', `回显=${back}`);
    } else {
      rec.record('N2-10b 自定义模型回显', false, '未命中档案');
    }
  } catch (e) {
    rec.record('N2-10 自定义模型名保存', false, String(e).slice(0, 160));
    rec.record('N2-10b 自定义模型回显', false, String(e).slice(0, 160));
  }

  // N2-11 当前值行高亮/置前（当前值在候选内时重新展开；实现：当前值行 aria-selected=true）
  try {
    await page.keyboard.press('Escape');
    await T.modelInput(page).fill('glm-5.3');
    list = await ensurePopOpen(page);
    const mark = await list.evaluate((el) => {
      const sel = el.querySelector('[aria-selected="true"], [data-active="true"], [class*="active"], [class*="current"]');
      return sel ? sel.getAttribute('data-value') ?? '标记但无值' : '';
    });
    rec.record(
      'N2-11 当前值行高亮/置前回显',
      mark === 'glm-5.3',
      `当前值行=${JSON.stringify(mark)}`,
    );
    await T.shotViewport(page, 'n2-11-current-highlight.png');
    await page.keyboard.press('Escape');
  } catch (e) {
    rec.record('N2-11 当前值行高亮/置前回显', false, String(e).slice(0, 160));
  }

  // N1-04 唯一入口档案编辑载入厂家显示一致（optgroup 顺序不受影响）
  // 注：多套餐共入口档案编辑载入显示「已识别，请选择套餐」属需求 8 既有正确行为，故本用例使用唯一入口（DeepSeek 官方）
  try {
    await page.keyboard.press('Escape');
    await page.locator('#model-preset').selectOption({ label: 'DeepSeek（官方）' });
    await sleep(400);
    await T.modelInput(page).fill('deepseek-chat-qa');
    await page.getByTestId('llm-api-key').fill('sk-qa-deepseek');
    await page.locator('#setting-modelName').fill('T1唯一入口');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    const card = T.profileCard(page, /T1唯一入口/);
    await card.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    const disp = await page.evaluate(() => {
      const sel = document.querySelector('#model-preset, [data-testid="model-preset"]');
      const opt = sel?.options?.[sel.selectedIndex];
      return opt ? opt.textContent.trim() : '';
    });
    const groups = await T.readPresetGroups(page);
    const orderOk = JSON.stringify((groups ?? []).map((g) => g.label)) === JSON.stringify(T.PROVIDER_ORDER);
    rec.record(
      'N1-04 编辑载入厂家显示一致 + 顺序保持',
      /DeepSeek（官方）/.test(disp) && orderOk,
      `显示=${disp} 顺序保持=${orderOk}`,
    );
  } catch (e) {
    rec.record('N1-04 编辑载入厂家显示一致 + 顺序保持', false, String(e).slice(0, 160));
  }
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
