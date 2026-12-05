// R7 套件 t7：0.4.x 设置页文案修正验收（本轮 copyfix 两处改动）
// D1 满 20 份：「添加模型配置」禁用 + model-cap-hint 文本恰为「已达上限 20 份，请先删除一份。」
//   且原文案「最多保存 20 份…」不再出现；
// D2 19 份：无 model-cap-hint（未满上限不渲染）、原文案保留、按钮可用；
// D3 同名两份配置（同「智谱（国内版）」，模型 m-a/m-b）：删除确认层带模型名可区分同名卡
//   （含本卡模型名、不含另一张），取消不删；
// D4 表单 dirty 时点删除：确认层与「丢弃未保存的修改」意图文案均带模型名。
// 断言纪律：文案逐字断言；同名卡按存储序定位（2 份 ≤3 不折叠，DOM 序=存储序，卡0=m-a）。
import * as T from './lib-r7.mjs';

const rec = T.makeRecorder('r7-t7-copyfix');

const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();

// ===== 实例 1：上限提示（D1/D2）=====
let ctx1, page1;
try {
  ({ ctx: ctx1, page: page1 } = await T.setupSuite({ recorder: rec, suite: 't7-cap', width: 1280, height: 900, n: 20, activeIdx: 0 }));
  const page = page1;

  // D1 满 20 份
  try {
    const cnt = await T.cards(page).count();
    const addDisabled = await T.addBtn(page).isDisabled().catch(() => null);
    const capHint = page.locator('[data-testid="model-cap-hint"]');
    const capCount = await capHint.count();
    const capText = capCount > 0 ? await capHint.first().textContent().catch(() => '') : '';
    const body = await T.bodyText(page);
    rec.record(
      `D1 满20份上限提示（卡=${cnt} 按钮禁用=${addDisabled} cap-hint数=${capCount} 文本=${JSON.stringify(norm(capText))}）`,
      cnt === 3 && addDisabled === true && capCount === 1
        && norm(capText) === '已达上限 20 份，请先删除一份。'
        && !body.includes('最多保存 20 份'),
      cnt !== 3 ? `折叠卡数=${cnt} 应为 3`
        : addDisabled !== true ? `添加按钮 disabled=${addDisabled} 应为 true`
        : capCount !== 1 ? `model-cap-hint 数=${capCount} 应为 1`
        : norm(capText) !== '已达上限 20 份，请先删除一份。' ? `cap-hint 文本=${JSON.stringify(norm(capText))} 与规格不符`
        : body.includes('最多保存 20 份') ? '原文案「最多保存 20 份」仍出现在页面'
        : '',
    );
    await T.shot(page, 't7-d1-cap20.png');
  } catch (e) {
    rec.record('D1 满20份上限提示', false, String(e).slice(0, 220));
  }

  // D2 19 份：原文案 + 按钮可用 + 无 cap-hint
  try {
    await T.seedMany(page, 19, { activeIdx: 0 });
    await T.reloadAndWait(page);
    await T.sleep(400);
    const capCount = await page.locator('[data-testid="model-cap-hint"]').count();
    const addDisabled = await T.addBtn(page).isDisabled().catch(() => null);
    const body = await T.bodyText(page);
    rec.record(
      `D2 19份未达上限（cap-hint数=${capCount} 按钮禁用=${addDisabled} 原文案在=${body.includes('最多保存 20 份；可编辑或删除已保存配置。')}）`,
      capCount === 0 && addDisabled === false && body.includes('最多保存 20 份；可编辑或删除已保存配置。'),
      capCount !== 0 ? `未满上限不应渲染 model-cap-hint（实际 ${capCount} 个）`
        : addDisabled !== false ? `添加按钮 disabled=${addDisabled} 应可用`
        : body.includes('最多保存 20 份；可编辑或删除已保存配置。') ? ''
        : '原文案「最多保存 20 份；可编辑或删除已保存配置。」不在页面',
    );
  } catch (e) {
    rec.record('D2 19份未达上限', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('T7 实例1(上限提示)整体前置', false, String(e).slice(0, 220));
  rec.record('D1 满20份上限提示', false, '实例前置失败');
  rec.record('D2 19份未达上限', false, '实例前置失败');
} finally {
  await ctx1?.close().catch(() => {});
}

// ===== 实例 2：同名配置删除确认带模型名（D3/D4）=====
let ctx2, page2;
try {
  ({ ctx: ctx2, page: page2 } = await T.setupSuite({ recorder: rec, suite: 't7-dup', width: 1280, height: 900, n: 0, activeIdx: -1 }));
  const page = page2;

  // 种两份同名、不同模型名的配置（≤3 份不折叠，DOM 序=存储序：卡0=m-a，卡1=m-b）
  const dupProfiles = [
    { id: 'r7-dup-a', name: '智谱（国内版）', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-qa-dup', model: 'm-a' },
    { id: 'r7-dup-b', name: '智谱（国内版）', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-qa-dup', model: 'm-b' },
  ];
  await T.clearModelStorage(page);
  await T.seedWizardDone(page);
  await T.seedProfiles(page, dupProfiles, { activeId: 'r7-dup-a' });
  await T.reloadAndWait(page);
  await T.sleep(400);

  // 前置自检：两张同名卡存在且 DOM 序=存储序
  const card0 = T.cardByIndex(page, 0);
  const card1 = T.cardByIndex(page, 1);
  const t0 = norm(await card0.textContent().catch(() => ''));
  const t1 = norm(await card1.textContent().catch(() => ''));
  const preOk = t0.includes('m-a') && !t0.includes('m-b') && t1.includes('m-b') && !t1.includes('m-a');
  rec.record('D3 前置自检：同名卡 DOM 序=存储序（卡0=m-a 卡1=m-b）', preOk, `卡0=${JSON.stringify(t0.slice(0, 40))} 卡1=${JSON.stringify(t1.slice(0, 40))}`);

  // D3a 点第一张卡删除：确认层含 m-a、不含 m-b，取消不删
  try {
    await T.cardBtn(card0, 'profile-delete').dispatchEvent('click');
    await T.sleep(500);
    const info = await T.deleteLayerInfo(page);
    const text = info?.text ?? '';
    const layerOk = !!info
      && text.includes('将删除「智谱（国内版）」（m-a）。')
      && !text.includes('m-b');
    rec.record(
      `D3a 卡0(m-a)删除确认带模型名（层文=${JSON.stringify(text.slice(0, 90))}）`,
      layerOk,
      !info ? '确认层未出现'
        : !text.includes('将删除「智谱（国内版）」（m-a）。') ? '确认层未含「将删除「智谱（国内版）」（m-a）。」'
        : text.includes('m-b') ? '确认层混入另一张卡的模型名 m-b'
        : '',
    );
    const { cancel } = await T.deleteLayerButtons(page);
    await cancel.dispatchEvent('click');
    await T.sleep(400);
    const st = await T.readModelState(page);
    const kept = st.profiles.length === 2 && st.profiles.some((p) => p.id === 'r7-dup-a') && st.profiles.some((p) => p.id === 'r7-dup-b');
    rec.record(
      `D3a2 取消不删（层关=${!(await T.deleteLayerVisible(page))} 档案=${st.profiles.length} 双双保留=${kept}）`,
      kept && !(await T.deleteLayerVisible(page)),
    );
  } catch (e) {
    rec.record('D3a 卡0(m-a)删除确认带模型名', false, String(e).slice(0, 220));
  }

  // D3b 点第二张卡删除：确认层含 m-b、不含 m-a（Esc 关闭还原）
  try {
    await T.cardBtn(card1, 'profile-delete').dispatchEvent('click');
    await T.sleep(500);
    const info = await T.deleteLayerInfo(page);
    const text = info?.text ?? '';
    rec.record(
      `D3b 卡1(m-b)删除确认带模型名（层文=${JSON.stringify(text.slice(0, 90))}）`,
      !!info && text.includes('将删除「智谱（国内版）」（m-b）。') && !text.includes('m-a'),
      !info ? '确认层未出现'
        : !text.includes('将删除「智谱（国内版）」（m-b）。') ? '确认层未含「将删除「智谱（国内版）」（m-b）。」'
        : text.includes('m-a') ? '确认层混入另一张卡的模型名 m-a'
        : '',
    );
    await page.keyboard.press('Escape');
    await T.sleep(400);
    await T.shot(page, 't7-d3-dup-delete.png');
  } catch (e) {
    rec.record('D3b 卡1(m-b)删除确认带模型名', false, String(e).slice(0, 220));
  }

  // D4 表单 dirty 时点删除：第一层含模型名；「丢弃未保存的修改」意图文案含模型名
  try {
    await T.setNativeValue(page, '[data-testid="llm-base-url"]', 'https://dirty-dup.example/v1');
    await T.cardBtn(card0, 'profile-delete').dispatchEvent('click');
    await T.sleep(500);
    const layerInfo = await T.deleteLayerInfo(page);
    const firstOk = !!layerInfo && (layerInfo.text ?? '').includes('（m-a）');
    rec.record('D4a dirty 时第一层含模型名', firstOk, `层文=${JSON.stringify((layerInfo?.text ?? '').slice(0, 80))}`);

    const { del } = await T.deleteLayerButtons(page);
    await del.dispatchEvent('click');
    await T.sleep(600);
    const discard = T.discardLayer(page);
    const discardVisible = await discard.isVisible().catch(() => false);
    const discardText = discardVisible ? norm(await discard.textContent().catch(() => '')) : '';
    const intentOk = discardVisible && discardText.includes('删除「智谱（国内版）」（m-a）');
    rec.record(
      `D4b 丢弃层意图文案带模型名（层=${discardVisible} 文=${JSON.stringify(discardText.slice(0, 90))}）`,
      intentOk,
      !discardVisible ? '丢弃确认层未出现'
        : !discardText.includes('删除「智谱（国内版）」（m-a）') ? '意图文案未含「删除「智谱（国内版）」（m-a）」' : '',
    );
    // 取消丢弃收尾（不真删，保持现场）
    await T.discardCancel(page).dispatchEvent('click');
    await T.sleep(400);
    const st = await T.readModelState(page);
    rec.record('D4c 取消丢弃后档案不变', st.profiles.length === 2, `档案=${st.profiles.length}`);
  } catch (e) {
    rec.record('D4 dirty 意图文案带模型名', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('T7 实例2(同名删除)整体前置', false, String(e).slice(0, 220));
  rec.record('D3 前置自检：同名卡 DOM 序=存储序（卡0=m-a 卡1=m-b）', false, '实例前置失败');
  rec.record('D3a 卡0(m-a)删除确认带模型名', false, '实例前置失败');
  rec.record('D3a2 取消不删', false, '实例前置失败');
  rec.record('D3b 卡1(m-b)删除确认带模型名', false, '实例前置失败');
  rec.record('D4 dirty 意图文案带模型名', false, '实例前置失败');
} finally {
  await ctx2?.close().catch(() => {});
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
