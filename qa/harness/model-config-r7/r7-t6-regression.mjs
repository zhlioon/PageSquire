// R7 套件 t6：C 组回归——连续保存两次（r5 语义）/ 20 上限 / 卡片测试 / 折叠展开（CHECKLIST：C 组）
// C5 编辑/新增滚动聚焦主功能由 A 组（r7-t1/t2）全覆盖，不在此重复。
import * as T from './lib-r7.mjs';

const rec = T.makeRecorder('r7-t6-regression');

let ctx, extId, page;
let mock = null;
try {
  ({ ctx, extId, page } = await T.setupSuite({ recorder: rec, suite: 't6', width: 1280, height: 900, n: 2, activeIdx: 0 }));

  // ===== C1：连续保存两次（编辑非使用中的 R7配置02；r5 冲突语义：第二次不得误报「已在其他设备修改」）=====
  try {
    await T.cardBtn(T.profileCard(page, /R7配置02/), 'profile-edit').dispatchEvent('click');
    await T.sleep(600);
    await T.modelInput(page).fill('m-x1');
    let receipt = await T.clickSaveAndWait(page);
    await T.sleep(600);
    let st = await T.readModelState(page);
    const ok1 = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt)
      && st.profiles.find((p) => p.id === 'r7-p02')?.model === 'm-x1';
    rec.record(`C1-1 第 1 次保存成功落盘（回执=${JSON.stringify(receipt.slice(0, 60))} model=${st.profiles.find((p) => p.id === 'r7-p02')?.model}）`, ok1);

    await T.modelInput(page).fill('m-x2');
    receipt = await T.clickSaveAndWait(page);
    await T.sleep(600);
    st = await T.readModelState(page);
    const ok2 = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt)
      && st.profiles.find((p) => p.id === 'r7-p02')?.model === 'm-x2'
      && st.meta.activeId === 'r7-p01';
    rec.record(`C1-2 第 2 次保存成功且 activeId 不变（回执=${JSON.stringify(receipt.slice(0, 60))} model=${st.profiles.find((p) => p.id === 'r7-p02')?.model} activeId=${st.meta.activeId}）`, ok2);
    await T.shot(page, 't6-c1-serial-save.png');
  } catch (e) {
    rec.record('C1-1 第 1 次保存成功落盘', false, String(e).slice(0, 220));
    rec.record('C1-2 第 2 次保存成功且 activeId 不变', false, String(e).slice(0, 220));
  }

  // ===== C2：20 上限 =====
  try {
    await T.seedMany(page, 20, { activeIdx: 0 });
    await T.reloadAndWait(page);
    await T.waitDocScrollable(page);
    await T.sleep(400);
    const addDisabled = await T.addBtn(page).isDisabled().catch(() => null);
    const text = await T.bodyText(page);
    // 0.4.x 文案修正：满 20 份时提示改为 warning「已达上限 20 份，请先删除一份。」
    const hintOk = text.includes('已达上限 20 份，请先删除一份。');
    const cnt = await T.cards(page).count();
    rec.record(
      `C2 20 上限（添加按钮 disabled=${addDisabled} 计数提示=${hintOk} 折叠卡=${cnt}）`,
      addDisabled === true && hintOk && cnt === 3,
    );
  } catch (e) {
    rec.record('C2 20 上限', false, String(e).slice(0, 220));
  }

  // ===== C3：卡片测试（mock LLM）=====
  try {
    mock = await T.startLlmMock({ mode: 'ok' });
    await T.seedMany(page, 2, { activeIdx: 0, baseUrl: mock.url });
    await T.reloadAndWait(page);
    await T.expandAll(page);
    await T.cardBtn(T.profileCard(page, /R7配置01/), 'profile-test').click();
    await page.locator('[data-testid="profile-card-test-result"]').waitFor({ timeout: 12000 });
    await T.sleep(400);
    const resultText = ((await page.locator('[data-testid="profile-card-test-result"]').textContent()) ?? '').trim();
    const hit = mock.requests.length >= 1;
    const okResult = hit && !resultText.includes('失败');
    rec.record(
      `C3 卡片测试（请求=${mock.requests.length} 结果=${JSON.stringify(resultText.slice(0, 60))}）`,
      okResult,
      !hit ? 'mock 未收到请求' : resultText.includes('失败') ? '结果含失败语义（mock 为 ok 模式）' : '',
    );
    await T.shot(page, 't6-c3-card-test.png');
  } catch (e) {
    rec.record('C3 卡片测试', false, String(e).slice(0, 220));
  }

  // ===== C4：折叠展开（5 份，使用中置顶）=====
  try {
    await mock?.close();
    mock = null;
    await T.seedMany(page, 5, { activeIdx: 2 });
    await T.reloadAndWait(page);
    await T.waitDocScrollable(page);
    await T.sleep(400);

    const cnt0 = await T.cards(page).count();
    const first0 = ((await T.cardByIndex(page, 0).textContent()) ?? '').trim();
    const topActive0 = (await T.cardByIndex(page, 0).locator('[data-testid="profile-active"]').count()) >= 1;
    const t0 = ((await T.collapseToggle(page).textContent()) ?? '').trim();
    rec.record(
      `C4-1 折叠态（卡=${cnt0} 卡1=${first0.slice(0, 10)} 置顶徽标=${topActive0} 按钮=${JSON.stringify(t0)}）`,
      cnt0 === 3 && first0.includes('R7配置03') && topActive0 && t0 === '展开全部（共 5 份）',
    );

    await T.collapseToggle(page).click();
    await T.sleep(400);
    const cnt1 = await T.cards(page).count();
    const t1 = ((await T.collapseToggle(page).textContent()) ?? '').trim();
    rec.record(`C4-2 展开全部（卡=${cnt1} 按钮=${JSON.stringify(t1)}）`, cnt1 === 5 && t1 === '收起');

    await T.collapseToggle(page).click();
    await T.sleep(400);
    const cnt2 = await T.cards(page).count();
    const first2 = ((await T.cardByIndex(page, 0).textContent()) ?? '').trim();
    const t2 = ((await T.collapseToggle(page).textContent()) ?? '').trim();
    rec.record(
      `C4-3 收起还原（卡=${cnt2} 卡1=${first2.slice(0, 10)} 按钮=${JSON.stringify(t2)}）`,
      cnt2 === 3 && first2.includes('R7配置03') && t2 === '展开全部（共 5 份）',
    );
    await T.shot(page, 't6-c4-collapse.png');
  } catch (e) {
    rec.record('C4-1 折叠态', false, String(e).slice(0, 220));
    rec.record('C4-2 展开全部', false, String(e).slice(0, 220));
    rec.record('C4-3 收起还原', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('T6 套件整体前置', false, String(e).slice(0, 220));
} finally {
  await mock?.close().catch(() => {});
  await ctx?.close().catch(() => {});
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
