// R7 套件 t4：B5 使用中删除后的使用状态 + B6 dirty 时删除链路两层叠放（CHECKLIST：B 组）
// B5：删使用中配置 → 落盘减少 + meta.activeId 清空 + 无「使用中」徽标 + 重新选择提示。
// B6：表单有未保存修改时 → 删除弹层确认 → 「丢弃未保存的修改」确认层出现 → 确认后删除落盘（两层叠放可用）。
import * as T from './lib-r7.mjs';

const rec = T.makeRecorder('r7-t4-delete-flows');

// ===== 实例 1：B5 使用中配置删除（local 5 份 activeIdx=0）=====
let ctx1, extId, page;
try {
  ({ ctx: ctx1, extId, page } = await T.setupSuite({ recorder: rec, suite: 't4-active', width: 1280, height: 900, n: 5, activeIdx: 0 }));

  try {
    // 前置自检：R7配置01 使用中徽标存在
    const card01 = T.profileCard(page, /R7配置01/);
    const badge0 = await card01.locator('[data-testid="profile-active"]').count();
    if (badge0 < 1) throw new Error(`前置失败：卡 1 应有使用中徽标（count=${badge0}）`);

    await T.cardBtn(card01, 'profile-delete').dispatchEvent('click');
    await T.sleep(500);
    const layerInfo = await T.deleteLayerInfo(page);
    rec.record('B5a 删除弹层出现（删使用中 R7配置01）',
      !!layerInfo && layerInfo.text.includes('R7配置01'),
      `标题=${JSON.stringify(layerInfo?.title ?? '')} 全文=${JSON.stringify((layerInfo?.text ?? '').slice(0, 90))}`);
    rec.record('B5b 弹层说明含「重新选择」提示', /重新选择/.test(layerInfo?.text ?? ''),
      `全文=${JSON.stringify((layerInfo?.text ?? '').slice(0, 100))}`);

    const { del } = await T.deleteLayerButtons(page);
    await del.dispatchEvent('click');
    await T.sleep(1200);

    const st = await T.readModelState(page);
    const deleted = st.profiles.length === 4 && !st.profiles.some((p) => p.id === 'r7-p01');
    const activeCleared = !st.meta.activeId;
    const badges = await T.cards(page).locator('[data-testid="profile-active"]').count();
    const notice = await T.modelNoticeText(page);
    const noticeOk = /选择其他配置|重新选择/.test(notice);
    rec.record(
      `B5c 删除落盘+使用状态清空（档案=${st.profiles.length} 无01=${deleted} activeId=${JSON.stringify(st.meta.activeId)} 徽标=${badges} 提示=${JSON.stringify(notice.slice(0, 50))}）`,
      deleted && activeCleared && badges === 0 && noticeOk,
      !noticeOk ? '提示未命中「选择其他配置/重新选择」语义' : '',
    );
    await T.shot(page, 't4-b5-after-delete-active.png');
  } catch (e) {
    rec.record('B5a 删除弹层出现（删使用中 R7配置01）', false, String(e).slice(0, 220));
    rec.record('B5b 弹层说明含「重新选择」提示', false, String(e).slice(0, 220));
    rec.record('B5c 删除落盘+使用状态清空', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('T4 实例1(B5)整体前置', false, String(e).slice(0, 220));
} finally {
  await ctx1?.close().catch(() => {});
}

// ===== 实例 2：B6 dirty 删除链路两层叠放（local 5 份 activeIdx=0）=====
let ctx2;
try {
  ({ ctx: ctx2, extId, page } = await T.setupSuite({ recorder: rec, suite: 't4-dirty', width: 1280, height: 900, n: 5, activeIdx: 0 }));

  try {
    // 制造未保存修改（原生 setter，不滚动不聚焦）：名称 + URL（与 r3-t5/r6-s2 dirty 构造一致）
    await T.setNativeValue(page, '#setting-modelName', '未保存草稿R7');
    await T.setNativeValue(page, '[data-testid="llm-base-url"]', 'https://dirty-r7.example/v1');

    // 第一层：删除确认弹层
    const card02 = T.profileCard(page, /R7配置02/);
    await T.cardBtn(card02, 'profile-delete').dispatchEvent('click');
    await T.sleep(500);
    const layerInfo = await T.deleteLayerInfo(page);
    rec.record('B6a dirty 时删除弹层出现（第一层）', !!layerInfo && layerInfo.text.includes('R7配置02'),
      `标题=${JSON.stringify(layerInfo?.title ?? '')}`);

    // 确认删除 → 第二层：丢弃未保存的修改确认层
    const { del } = await T.deleteLayerButtons(page);
    await del.dispatchEvent('click');
    await T.sleep(600);
    const discardVisible = await T.discardLayer(page).isVisible().catch(() => false);
    let discardTitle = '';
    if (discardVisible) {
      discardTitle = ((await page.locator('#discard-confirm-title').textContent().catch(() => '')) ?? '').trim();
    }
    rec.record(
      `B6b 确认后丢弃确认层出现（两层叠放）（层=${discardVisible} 标题=${JSON.stringify(discardTitle)}）`,
      discardVisible && discardTitle.includes('丢弃未保存的修改'),
    );
    await T.shotViewport(page, 't4-b6-two-layers.png');

    // 叠放 Esc 语义（开发自报：删除层在丢弃层之下，Esc 先关丢弃层再关删除层）
    await page.keyboard.press('Escape');
    await T.sleep(400);
    const discardGoneEsc = !(await T.discardLayer(page).isVisible().catch(() => false));
    const delLayerKeptEsc = await T.deleteLayerVisible(page);
    rec.record(
      `B6b2 Esc 先关丢弃层、删除层仍在（丢弃层关=${discardGoneEsc} 删除层在=${delLayerKeptEsc}）`,
      discardGoneEsc && delLayerKeptEsc,
      !delLayerKeptEsc ? '删除层也被关闭——与开发自报叠放语义不符，如实记录' : '',
    );

    // 重新走完成路径：删除层仍在 → 点「删除」→ 丢弃层再现 → 确认丢弃 → 落盘
    if (delLayerKeptEsc) {
      const delRetry = await T.deleteLayerButtons(page);
      await delRetry.del.dispatchEvent('click');
      await T.sleep(600);
      if (!(await T.discardLayer(page).isVisible().catch(() => false))) {
        throw new Error('前置失败：Esc 返回后再次确认删除应再现丢弃确认层');
      }
    }
    await T.discardConfirmBtn(page).dispatchEvent('click');
    await T.sleep(1200);
    const st = await T.readModelState(page);
    const deleted = st.profiles.length === 4 && !st.profiles.some((p) => p.id === 'r7-p02');
    const layersGone = !(await T.deleteLayerVisible(page)) && !(await T.discardLayer(page).isVisible().catch(() => false));
    rec.record(
      `B6c 丢弃后删除落盘（档案=${st.profiles.length} 无02=${deleted} 两层均关=${layersGone}）`,
      deleted && layersGone,
    );
    await T.shot(page, 't4-b6-after-flow.png');
  } catch (e) {
    rec.record('B6a dirty 时删除弹层出现（第一层）', false, String(e).slice(0, 220));
    rec.record('B6b 确认后丢弃确认层出现（两层叠放）', false, String(e).slice(0, 220));
    rec.record('B6c 丢弃后删除落盘', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('T4 实例2(B6)整体前置', false, String(e).slice(0, 220));
} finally {
  await ctx2?.close().catch(() => {});
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
