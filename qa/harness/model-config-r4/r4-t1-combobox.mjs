// R4 套件 t1：F1 候选下拉纯文本显示 + REG-01~06（键盘/aria/前缀/去重/自定义名/当前值行）
// 对应 CHECKLIST：F1-01~06、REG-01~06
import * as T from './lib-r4.mjs';

const rec = T.makeRecorder('r4-t1-combobox');
const sleep = T.sleep;

const ctx = await T.launchR4();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== 前置：全新 profile 向导跳过到常规页；选 MiniMax（国内版）候选基准 =====
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    await page.getByTestId('btn-wizard-finish').click();
  } catch { /* 已完成向导则直接落地 */ }
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
  await page.locator('#model-preset').selectOption({ label: 'MiniMax（国内版）' });
  await sleep(400);
  const url = await page.getByTestId('llm-base-url').inputValue();
  if (!url.includes('minimax.cn')) throw new Error('前置失败：选套餐后 URL 未填入 minimax.cn：' + url);

  // ===== F1-06 datalist 仍不存在 + combobox 语义不回退 =====
  try {
    const dom = await page.evaluate(() => {
      const input = document.querySelector('#setting-llmModel');
      return {
        datalistCount: document.querySelectorAll('datalist').length,
        inputListAttr: input?.getAttribute('list') ?? null,
        role: input?.getAttribute('role'),
        ariaExpanded: input?.getAttribute('aria-expanded'),
        ariaControls: input?.getAttribute('aria-controls'),
        ariaAutocomplete: input?.getAttribute('aria-autocomplete'),
        triggerLabel: document.querySelector('[data-testid="model-combobox-toggle"], button[aria-label*="候选"]')?.getAttribute('aria-label') ?? '',
      };
    });
    const notDatalist = dom.datalistCount === 0 || dom.inputListAttr === null;
    const comboboxAria = dom.role === 'combobox' || (dom.ariaExpanded !== null && dom.ariaControls !== null) || dom.ariaAutocomplete !== null;
    rec.record(
      'F1-06 datalist 不存在 + combobox 语义不回退',
      notDatalist && comboboxAria && dom.triggerLabel !== '',
      JSON.stringify(dom),
    );
  } catch (e) {
    rec.record('F1-06 datalist 不存在 + combobox 语义不回退', false, String(e).slice(0, 160));
  }

  // ===== F1-01 候选文本纯显示（无红字/加粗/标记段；textContent==data-value） =====
  let list = null;
  try {
    const toggle = await T.comboboxToggle(page);
    await toggle.click();
    await sleep(300);
    list = await T.comboboxList(page);
    const probe = await T.probeComboOption(list);
    rec.record(
      'F1-01 候选文本纯显示无高亮残留',
      !probe.hit && probe.textOk && probe.count === 2,
      `标记=${JSON.stringify(probe.samples)} 文本完整=${probe.textOk} 候选数=${probe.count}`,
    );
    await T.shotViewport(page, 'f1-01-plain-options.png');
  } catch (e) {
    rec.record('F1-01 候选文本纯显示无高亮残留', false, String(e).slice(0, 160));
  }

  // ===== F1-02 命中项排前仍在（输入 M3：两项全命中，验证排前组与完整性） =====
  try {
    const input = T.modelInput(page);
    await input.press('Escape');
    await input.fill('M3');
    await sleep(200);
    list = await T.ensurePopOpen(page);
    const options = (await T.readOptions(list)).map((s) => s.trim());
    const both = options.includes('MiniMax-M3') && options.includes('MiniMax-M3.1-Flash');
    // 两项均含 M3 → 全部为命中组（排前组=全部），顺序保持原相对顺序
    const orderOk = options[0] === 'MiniMax-M3' && options[1] === 'MiniMax-M3.1-Flash';
    rec.record('F1-02 命中项排前仍在', both && options.length === 2 && orderOk, `options=${JSON.stringify(options)}`);
    await T.shotViewport(page, 'f1-02-match-first.png');
  } catch (e) {
    rec.record('F1-02 命中项排前仍在', false, String(e).slice(0, 160));
  }

  // ===== F1-03 「匹配 N 项」分区提示仍在（输入 flash：1 命中 1 未命中） =====
  try {
    const input = T.modelInput(page);
    await input.fill('flash');
    await sleep(200);
    list = await T.ensurePopOpen(page);
    const capText = (await list.textContent().catch(() => '')) ?? '';
    const cap = await list.evaluate((el) => {
      const c = el.querySelector('[class*="combo-cap"], [data-testid="combo-cap"], li[role="presentation"]');
      return c ? (c.textContent ?? '').trim() : '';
    });
    const options = (await T.readOptions(list)).map((s) => s.trim());
    const capOk = /匹配\s*1\s*项/.test(cap) || /匹配\s*1\s*项/.test(capText);
    const fullList = options.includes('MiniMax-M3') && options.includes('MiniMax-M3.1-Flash');
    rec.record(
      'F1-03 匹配 N 项分区提示仍在',
      capOk && fullList,
      `分区=${JSON.stringify(cap)} 全候选可见=${fullList}`,
    );
    await T.shotViewport(page, 'f1-03-match-cap.png');
    await input.fill('');
  } catch (e) {
    rec.record('F1-03 匹配 N 项分区提示仍在', false, String(e).slice(0, 160));
  }

  // ===== F1-04 无匹配「将直接使用输入的名称」提示仍在 =====
  try {
    const input = T.modelInput(page);
    await input.press('Escape');
    await input.fill('my-own-model');
    await sleep(200);
    list = await T.ensurePopOpen(page);
    const text = (await list.textContent().catch(() => '')) ?? '';
    const hasHint = text.includes('直接使用') && text.includes('my-own-model');
    await input.press('Enter');
    await sleep(200);
    const value = await input.inputValue();
    rec.record(
      'F1-04 无匹配提示仍在且不阻止自定义输入',
      hasHint && value === 'my-own-model',
      `提示=${hasHint} 终值=${value}`,
    );
    await input.fill('');
    await input.press('Escape');
  } catch (e) {
    rec.record('F1-04 无匹配提示仍在且不阻止自定义输入', false, String(e).slice(0, 160));
  }

  // ===== F1-05 悬停/键盘选中区分仍靠底色+焦点框（computed style；智谱 20 项场景保证 normal/hover/selected 三项可分） =====
  try {
    await page.locator('#model-preset').selectOption({ label: '智谱（国内版）' });
    await sleep(400);
    const input = T.modelInput(page);
    await input.fill('glm-5');
    await sleep(200);
    list = await T.ensurePopOpen(page);
    // 鼠标移离弹层，避免 hover 污染基线读取
    await page.mouse.move(5, 5);
    await sleep(150);
    // 键盘选中态：aria-selected 首命中项；normal 取非 hover 非 selected 项
    const beforeHover = await T.optStyles(page, list, 1);
    // hover 第 2 项触发 :hover
    const secondOpt = list.locator('[data-testid="combo-option"]').nth(1);
    await secondOpt.hover();
    await sleep(200);
    const afterHover = await T.optStyles(page, list, 1);
    const transparent = (bg) => !bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent';
    const selDiffers = beforeHover.selected && beforeHover.normal && beforeHover.selected.bg !== beforeHover.normal.bg;
    const selRing = beforeHover.selected && beforeHover.selected.outlineStyle !== 'none' && beforeHover.selected.outlineWidth !== '0px';
    const hoverDiffers = !!(afterHover.hover && afterHover.normal && afterHover.hover.bg !== afterHover.normal.bg)
      || (!!afterHover.hover && transparent(afterHover.hover.bg) === false && !!afterHover.normal && transparent(afterHover.normal.bg));
    rec.record(
      'F1-05 悬停/选中区分仍靠底色+焦点框',
      !!selDiffers && !!selRing && !!hoverDiffers,
      `选中底色差异=${selDiffers}（sel=${beforeHover.selected?.bg} norm=${beforeHover.normal?.bg}） 焦点框=${selRing}（${beforeHover.selected?.outlineStyle}:${beforeHover.selected?.outlineWidth}） hover差异=${hoverDiffers}（hover=${afterHover.hover?.bg} norm=${afterHover.normal?.bg}）`,
    );
    await T.shotViewport(page, 'f1-05-selection-styles.png');
    await T.modelInput(page).fill('');
    await input.press('Escape');
    await page.locator('#model-preset').selectOption({ label: 'MiniMax（国内版）' });
    await sleep(400);
  } catch (e) {
    rec.record('F1-05 悬停/选中区分仍靠底色+焦点框', false, String(e).slice(0, 160));
  }

  // ===== REG-01 键盘 ↓↑/Home/End/Enter 完整可用（不回退） =====
  try {
    // 强制重置：前序用例异常时可能残留输入值与展开态（污染候选顺序）
    const inputReset = T.modelInput(page);
    await inputReset.fill('');
    await inputReset.press('Escape');
    await sleep(250);
    const input = T.modelInput(page);
    await input.click();
    list = await T.ensurePopOpen(page);
    const activeSel = '[aria-selected="true"], [data-active="true"], .active';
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
      'REG-01 键盘 ↓↑/Home/End/Enter 完整可用',
      kbOk,
      `first=${first} second=${second} back=${back} home=${home} end=${end} 采纳=${value}`,
    );
    await input.fill('');
  } catch (e) {
    rec.record('REG-01 键盘 ↓↑/Home/End/Enter 完整可用', false, String(e).slice(0, 160));
  }

  // ===== REG-02 Esc 关闭焦点返回触发按钮 + 点外关闭 + Tab 离开关闭 =====
  try {
    const input = T.modelInput(page);
    const toggle = await T.comboboxToggle(page);
    await toggle.click();
    await sleep(250);
    const openAfterClick = await T.comboboxOpen(page);
    await input.press('Escape');
    await sleep(250);
    const closedAfterEsc = !(await T.comboboxOpen(page));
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
    const closedOutside = !(await T.comboboxOpen(page));
    // Tab 焦点移动：input→Tab→触发按钮（组件内，弹层保持），再从当前焦点 page.keyboard Tab→离开组件关闭
    await toggle.click();
    await sleep(250);
    await input.press('Tab');
    await sleep(250);
    const openTabInComponent = await T.comboboxOpen(page);
    await page.keyboard.press('Tab'); // 从触发按钮继续（locator.press 会重新聚焦 input，导致焦点循环）
    await sleep(250);
    const closedTab = !(await T.comboboxOpen(page));
    rec.record(
      'REG-02 Esc/点外/Tab 关闭 + 焦点返回触发按钮',
      openAfterClick && closedAfterEsc && closedOutside && openTabInComponent && closedTab && focusAfterEsc.isToggle,
      `展开=${openAfterClick} esc关=${closedAfterEsc} 点外关=${closedOutside} tab组件内保持=${openTabInComponent} tab离开关=${closedTab} 焦点=${JSON.stringify(focusAfterEsc)}`,
    );
  } catch (e) {
    rec.record('REG-02 Esc/点外/Tab 关闭 + 焦点返回触发按钮', false, String(e).slice(0, 160));
  }

  // ===== REG-03 前缀过滤不回退（双向：长值保短项、短值保长项） =====
  try {
    const input = T.modelInput(page);
    await input.press('Escape');
    await input.fill('MiniMax-M3.1-Flash');
    list = await T.ensurePopOpen(page);
    let options = (await T.readOptions(list)).map((s) => s.trim());
    const longInputKeepsShort = options.includes('MiniMax-M3');
    await input.fill('MiniMax-M3');
    await sleep(200);
    list = await T.ensurePopOpen(page);
    options = (await T.readOptions(list)).map((s) => s.trim());
    const shortInputKeepsLong = options.includes('MiniMax-M3.1-Flash');
    rec.record(
      'REG-03 前缀过滤不回退（双向）',
      longInputKeepsShort && shortInputKeepsLong,
      `长值含短项=${longInputKeepsShort} 短值含长项=${shortInputKeepsLong}`,
    );
    await input.fill('');
    await input.press('Escape');
  } catch (e) {
    rec.record('REG-03 前缀过滤不回退（双向）', false, String(e).slice(0, 160));
  }

  // ===== REG-04 智谱 glm-5 延伸项全可见 + 候选去重 =====
  try {
    await page.locator('#model-preset').selectOption({ label: '智谱（国内版）' });
    await sleep(400);
    const input = T.modelInput(page);
    await input.fill('glm-5');
    list = await T.ensurePopOpen(page);
    const options = (await T.readOptions(list)).map((s) => s.trim());
    const presets = T.loadPresets();
    const urlNow = (await page.getByTestId('llm-base-url').inputValue()).trim();
    const hitPresets = presets.filter((p) => p.baseUrl === urlNow && p.protocol === 'chat-completions');
    const expectSet = [...new Set(hitPresets.flatMap((p) => p.models))].sort();
    const actualSet = [...new Set(options)].sort();
    const setDataOk = JSON.stringify(actualSet) === JSON.stringify(expectSet);
    const need = ['glm-5', 'glm-5.1', 'glm-5.3', 'glm-5.3-flash'];
    const allVisible = need.every((m) => options.some((o) => o.includes(m)));
    rec.record(
      'REG-04 glm-5 延伸项全可见 + 数据基准一致',
      allVisible && setDataOk,
      `候选=${options.length} 基准=${expectSet.length} 一致=${setDataOk} 缺失=${need.filter((m) => !options.some((o) => o.includes(m))).join(',') || '无'}`,
    );
    await input.fill('');
    await input.press('Escape');
    // 去重：MiniMax 国内 2 项各一次；智谱 22 项无重复
    await page.locator('#model-preset').selectOption({ label: 'MiniMax（国内版）' });
    await sleep(400);
    list = await T.ensurePopOpen(page);
    const mm = (await T.readOptions(list)).map((s) => s.trim()).filter(Boolean);
    await input.press('Escape');
    await page.locator('#model-preset').selectOption({ label: '智谱（国内版）' });
    await sleep(400);
    list = await T.ensurePopOpen(page);
    const zg = (await T.readOptions(list)).map((s) => s.trim()).filter(Boolean);
    rec.record(
      'REG-04b 候选去重（多套餐同入口）',
      mm.length === new Set(mm).size && mm.length === 2 && zg.length === new Set(zg).size,
      `minimax=${mm.length}/uniq=${new Set(mm).size} 智谱=${zg.length}/uniq=${new Set(zg).size}`,
    );
    await input.press('Escape');
  } catch (e) {
    rec.record('REG-04 智谱延伸项+去重', false, String(e).slice(0, 160));
    rec.record('REG-04b 候选去重（多套餐同入口）', false, String(e).slice(0, 160));
  }

  // ===== REG-05 自定义模型名保存 + 重新编辑回显 =====
  try {
    // 当前套餐为智谱（国内版），URL 合法即可保存
    const input = T.modelInput(page);
    await input.fill('my-own-model-qa');
    await page.getByTestId('llm-api-key').fill('sk-qa-t1-key');
    // 0.4.4：新建态不渲染「配置名称」（自动命名=下拉所示套餐标签，此处为智谱（国内版）），按模型名定位卡片
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const state = await T.readModelState(page);
    const hit = state.profiles.find((p) => p.model === 'my-own-model-qa');
    rec.record('REG-05a 自定义模型名保存', !!hit, `档案数=${state.profiles.length} 命中=${!!hit}`);
    if (hit) {
      const card = T.profileCard(page, /my-own-model-qa/);
      await card.getByRole('button', { name: /^编辑$/ }).click();
      await sleep(400);
      const back = await T.modelInput(page).inputValue();
      rec.record('REG-05b 自定义模型回显', back === 'my-own-model-qa', `回显=${back}`);
    } else {
      rec.record('REG-05b 自定义模型回显', false, '未命中档案');
    }
  } catch (e) {
    rec.record('REG-05a 自定义模型名保存', false, String(e).slice(0, 160));
    rec.record('REG-05b 自定义模型回显', false, String(e).slice(0, 160));
  }

  // ===== REG-06 当前值行 aria-selected 回显 =====
  try {
    await page.keyboard.press('Escape');
    await T.modelInput(page).fill('glm-5.3');
    list = await T.ensurePopOpen(page);
    const mark = await list.evaluate((el) => {
      const sel = el.querySelector('[aria-selected="true"], [data-active="true"], [class*="active"], [class*="current"]');
      return sel ? sel.getAttribute('data-value') ?? '标记但无值' : '';
    });
    rec.record('REG-06 当前值行回显标记', mark === 'glm-5.3', `当前值行=${JSON.stringify(mark)}`);
    await T.shotViewport(page, 'reg-06-current-mark.png');
    await page.keyboard.press('Escape');
  } catch (e) {
    rec.record('REG-06 当前值行回显标记', false, String(e).slice(0, 160));
  }
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
