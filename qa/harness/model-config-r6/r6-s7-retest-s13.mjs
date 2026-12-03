// R6 复测套件 s7：S1-13 修复复验（CHECKLIST：S1 组 / 验收报告 P1）
// 1) S1-13 原场景：滚到卡片区（视口离开顶部）→ 点「删除」→ scrollY 不变 + 焦点在「取消」（preventScroll）
//    + Tab 可达「确认删除」+ Esc/取消/确认删除三路径行为正常
// 2) 删除路径回归：落盘减少、计数行与折叠状态正确
// 3) S1-01 抽查：滚动聚焦主功能未受修复波及（口径 a）
import * as T from './lib-r6.mjs';

const rec = T.makeRecorder('r6-s7-retest-s13');

let ctx;
try {
  const setup = await T.setupSuite({ recorder: rec, suite: 's7', width: 1280, height: 900, n: 5, activeIdx: 0 });
  ctx = setup.ctx;
  const page = setup.page;

  // ===== 1. S1-13 原场景 =====
  try {
    // 滚到卡片区，视口离开顶部（5 卡折叠态卡片位于页面上部，显式滚动 y=300：卡 3 可见、卡片操作真实场景）
    const card2 = T.profileCard(page, /R6配置02/);
    await page.evaluate(() => window.scrollTo({ top: 300, behavior: 'auto' }));
    await T.sleep(300);
    const before = await T.scrollProbe(page, 'model-preset');
    if (!(before.y > 100)) throw new Error(`前置失败：视口应离开顶部（y=${before.y}）`);
    const cardVisible = await card2.isVisible().catch(() => false);
    if (!cardVisible) throw new Error('前置失败：目标卡片应可见（用户看着卡片点删除的场景）');

    // 点「删除」→ 确认组出现：scrollY 不变 + 焦点在取消（preventScroll）
    await T.cardBtn(card2, 'profile-delete').dispatchEvent('click');
    await T.sleep(400);
    const afterOpen = await T.scrollProbe(page, 'model-preset');
    const dy = Math.abs(afterOpen.y - before.y);
    const dTop = Math.abs((afterOpen.rect?.top ?? 0) - (before.rect?.top ?? 0));
    const focusCancel = afterOpen.activeTestid === 'profile-delete-cancel';
    const layerVisible = await card2.locator('[data-testid="profile-delete-cancel"]').isVisible();
    rec.record(
      `S1-13a 点删除视口不拉动+焦点在取消（Δy=${dy.toFixed(0)} Δform.top=${dTop.toFixed(0)} active=${afterOpen.activeTestid}）`,
      layerVisible && dy <= 8 && dTop <= 8 && focusCancel,
    );

    // 键盘 Tab：取消 → 确认删除
    await page.keyboard.press('Tab');
    await T.sleep(200);
    const afterTab = await T.scrollProbe(page, 'model-preset');
    rec.record(
      `S1-13b Tab 可达「确认删除」（active=${afterTab.activeTestid} Δy=${Math.abs(afterTab.y - before.y).toFixed(0)}）`,
      afterTab.activeTestid === 'profile-delete-confirm' && Math.abs(afterTab.y - before.y) <= 8,
    );

    // Esc 路径：实现无 Esc 关闭语义（删除确认组非覆盖层），按 Esc 应无意外行为、状态保持
    await page.keyboard.press('Escape');
    await T.sleep(300);
    const afterEsc = await T.scrollProbe(page, 'model-preset');
    const escStable =
      (await card2.locator('[data-testid="profile-delete-cancel"]').isVisible().catch(() => false)) &&
      (await T.readModelState(page)).profiles.length === 5;
    rec.record(
      `S1-13c Esc 无意外行为（确认组保持=${escStable} active=${afterEsc.activeTestid} Δy=${Math.abs(afterEsc.y - before.y).toFixed(0)}）`,
      escStable && Math.abs(afterEsc.y - before.y) <= 8 && afterEsc.activeId !== 'setting-modelName',
    );

    // 路径·取消：确认组关闭、档案不变
    await T.cardBtn(card2, 'profile-delete-cancel').dispatchEvent('click');
    await T.sleep(400);
    const cancelGone = !(await card2.locator('[data-testid="profile-delete-cancel"]').isVisible().catch(() => false));
    const stAfterCancel = await T.readModelState(page);
    const afterCancel = await T.scrollProbe(page, 'model-preset');
    rec.record(
      `S1-13d 取消路径（确认组关闭=${cancelGone} 档案=${stAfterCancel.profiles.length} Δy=${Math.abs(afterCancel.y - before.y).toFixed(0)}）`,
      cancelGone && stAfterCancel.profiles.length === 5 && Math.abs(afterCancel.y - before.y) <= 8,
    );

    // 路径·确认删除：落盘减少 + 计数 + 折叠状态 + 视口稳定
    await T.cardBtn(card2, 'profile-delete').dispatchEvent('click');
    await T.sleep(400);
    await card2.locator('[data-testid="profile-delete-confirm"]').dispatchEvent('click');
    await T.sleep(1000);
    const st = await T.readModelState(page);
    const deleted = st.profiles.length === 4 && !st.profiles.some((p) => p.id === 'r6-p02');
    const text = await T.bodyText(page);
    const counterOk = text.includes('已保存 4/20 份模型配置');
    const cardsCnt = await T.cards(page).count();
    const firstCardText = (await T.cardByIndex(page, 0).textContent()) ?? '';
    const collapseOk = cardsCnt === 3 && firstCardText.includes('R6配置01');
    const afterDel = await T.scrollProbe(page, 'model-preset');
    const dyDel = Math.abs(afterDel.y - before.y);
    const dTopDel = Math.abs((afterDel.rect?.top ?? 0) - (before.rect?.top ?? 0));
    // 视觉稳定双判据：anchoring 补偿（Δy≈105）或 rect 稳定（Δform.top≈0）任一成立
    rec.record(
      `S1-13e 确认删除（落盘=${deleted} 计数4/20=${counterOk} 折叠3张置顶=${collapseOk} Δy=${dyDel.toFixed(0)} Δform.top=${dTopDel.toFixed(0)} active=${afterDel.activeId || afterDel.activeTestid}）`,
      deleted && counterOk && collapseOk && (dyDel <= 130 || dTopDel <= 8) && afterDel.activeId !== 'setting-modelName',
    );
    await T.shot(page, 's7-s13-after-confirm-delete.png');
  } catch (e) {
    rec.record('S1-13 修复复验（原场景）', false, String(e).slice(0, 220));
    rec.record('S1-13b Tab 可达「确认删除」', false, String(e).slice(0, 220));
    rec.record('S1-13c Esc 无意外行为', false, String(e).slice(0, 220));
    rec.record('S1-13d 取消路径', false, String(e).slice(0, 220));
    rec.record('S1-13e 确认删除', false, String(e).slice(0, 220));
  }

  // ===== 3. S1-01 抽查：滚动聚焦主功能 =====
  try {
    await T.seedManyProfiles(page, 14, { activeIdx: 0 });
    await T.reloadAndWait(page);
    await T.sleep(400);
    await T.expandAll(page);
    const y0 = (await T.scrollProbe(page)).y;
    await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
    await T.sleep(2000);
    const st = await T.expectFormInViewport(page);
    const moved = st.y - y0 > 100;
    const aligned = st.rect.top >= -60 && st.rect.top <= 120;
    rec.record(
      `S1-01 抽查 滚动对齐+聚焦（y=${y0}→${st.y} form.top=${st.rect?.top} active=${st.activeId}）`,
      moved && aligned && st.activeId === 'setting-modelName',
    );
    await T.shot(page, 's7-s01-recheck.png');
  } catch (e) {
    rec.record('S1-01 抽查（滚动聚焦未受波及）', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('S7 复测套件整体前置', false, String(e).slice(0, 220));
} finally {
  await ctx?.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
