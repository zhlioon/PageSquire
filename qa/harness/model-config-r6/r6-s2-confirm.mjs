// R6 套件 s2：S1-04~07 丢弃确认层正反向（CHECKLIST：S1 组）
// S1-04 带修改点编辑·正向（确认层期间不滚+聚焦取消→确认后滚动+聚焦+载入目标配置）
// S1-05 带修改点编辑·反向（取消→不滚不聚、草稿保留）
// S1-06 带修改点添加·正向；S1-07 带修改点添加·反向
import * as T from './lib-r6.mjs';

const rec = T.makeRecorder('r6-s2-confirm');

let ctx;
try {
  ctx = (await T.setupSuite({ recorder: rec, suite: 's2', width: 1280, height: 900, n: 14, activeIdx: 0 })).ctx;
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);
  await T.expandAll(page);

  /** 断言确认层打开期间状态：无滚动、焦点在取消、非名称框 */
  async function assertLayerIdle(tag, yBefore) {
    await T.sleep(500);
    const visible = (await T.discardLayer(page).count()) > 0 && (await T.discardLayer(page).isVisible().catch(() => false));
    const st = await T.scrollProbe(page);
    const dy = Math.abs(st.y - yBefore);
    const focusOk = st.activeTestid === 'btn-discard-cancel';
    rec.record(
      `${tag} 确认层期间不滚+聚焦取消（Δy=${dy.toFixed(0)} active=${st.activeId || st.activeTestid}）`,
      visible && focusOk && dy <= 2 && st.activeId !== 'setting-modelName',
    );
    return st.y;
  }

  // ===== S1-04：带修改点「编辑」正向 =====
  // 注：与实现 dirty 语义对齐——新建态仅名称框修改不构成 dirty（HEAD 既有判定，r3/r4 既有口径），
  // 制造未保存修改需注入 Settings 字段（URL）+ 名称，与 r3-t5 REG-06 构造方式一致
  try {
    const y0 = (await T.scrollProbe(page)).y;
    await T.setNativeValue(page, '#setting-modelName', '未保存草稿A');
    await T.setNativeValue(page, '[data-testid="llm-base-url"]', 'https://dirty-a.example/v1');
    await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
    await assertLayerIdle('S1-04a', y0);
    await T.shot(page, 's1-04-discard-layer.png');
    await T.discardConfirmBtn(page).dispatchEvent('click');
    await T.sleep(2000);
    const st = await T.expectFormInViewport(page);
    const ok =
      st.y > 5 &&
      st.activeId === 'setting-modelName';
    const v = await T.nameInput(page).inputValue();
    const url = await page.locator('[data-testid="llm-base-url"]').inputValue();
    rec.record(
      `S1-04b 确认后滚动+聚焦+载入目标配置（y=${st.y} active=${st.activeId} 名称框=${v} URL=${url}）`,
      ok && v === 'R6配置14' && url === 'http://127.0.0.1:9/v1',
    );
  } catch (e) {
    rec.record('S1-04 带修改点编辑·正向（确认→滚动聚焦）', false, String(e).slice(0, 220));
  }

  // ===== S1-05：带修改点「编辑」反向（取消） =====
  try {
    await T.setNativeValue(page, '#setting-modelName', '未保存草稿B');
    const y0 = (await T.scrollProbe(page)).y;
    await T.cardBtn(T.cardByIndex(page, 12), 'profile-edit').dispatchEvent('click');
    await assertLayerIdle('S1-05a', y0);
    await T.discardCancel(page).dispatchEvent('click');
    await T.sleep(600);
    const st = await T.scrollProbe(page);
    const dy = Math.abs(st.y - y0);
    const layerGone = !(await T.discardLayer(page).isVisible().catch(() => false));
    const v = await T.nameInput(page).inputValue();
    const ok =
      layerGone && dy <= 2 && st.activeId !== 'setting-modelName' && v === '未保存草稿B';
    rec.record(
      `S1-05 取消→不滚不聚+草稿保留（layerGone=${layerGone} Δy=${dy.toFixed(0)} active=${st.activeId || st.activeTestid} 名称框=${v}）`,
      ok,
    );
  } catch (e) {
    rec.record('S1-05 带修改点编辑·反向（取消）', false, String(e).slice(0, 220));
  }

  // ===== S1-06：带修改点「添加模型配置」正向 =====
  try {
    await T.setNativeValue(page, '#setting-modelName', '未保存草稿C');
    const y0 = (await T.scrollProbe(page)).y;
    await T.addBtn(page).dispatchEvent('click');
    await assertLayerIdle('S1-06a', y0);
    await T.discardConfirmBtn(page).dispatchEvent('click');
    await T.sleep(2000);
    const st = await T.expectFormInViewport(page);
    const v = await T.nameInput(page).inputValue();
    const notice = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="status"]')).map((e) => (e.textContent ?? '').trim()).join(' | '),
    );
    const ok = st.y > 5 && st.activeId === 'setting-modelName' && v === '';
    rec.record(
      `S1-06b 确认后滚动+聚焦+空表单新建态（y=${st.y} active=${st.activeId} 名称框=${JSON.stringify(v)} 提示=${notice.slice(0, 60)}）`,
      ok,
    );
  } catch (e) {
    rec.record('S1-06 带修改点添加·正向（确认→滚动聚焦）', false, String(e).slice(0, 220));
  }

  // ===== S1-07：带修改点「添加模型配置」反向（取消） =====
  // 同 S1-04：注入 URL+名称构成真实 dirty（新建态仅名称不构成 dirty 为既有语义）
  try {
    await T.setNativeValue(page, '#setting-modelName', '未保存草稿D');
    await T.setNativeValue(page, '[data-testid="llm-base-url"]', 'https://dirty-d.example/v1');
    const y0 = (await T.scrollProbe(page)).y;
    await T.addBtn(page).dispatchEvent('click');
    await assertLayerIdle('S1-07a', y0);
    await T.discardCancel(page).dispatchEvent('click');
    await T.sleep(600);
    const st = await T.scrollProbe(page);
    const dy = Math.abs(st.y - y0);
    const layerGone = !(await T.discardLayer(page).isVisible().catch(() => false));
    const v = await T.nameInput(page).inputValue();
    const url = await page.locator('[data-testid="llm-base-url"]').inputValue();
    rec.record(
      `S1-07 取消→不滚不聚+草稿保留（layerGone=${layerGone} Δy=${dy.toFixed(0)} active=${st.activeId || st.activeTestid} 名称框=${v} URL=${url}）`,
      layerGone && dy <= 2 && st.activeId !== 'setting-modelName' && v === '未保存草稿D' && url === 'https://dirty-d.example/v1',
    );
    await T.shot(page, 's1-07-cancel-kept.png');
  } catch (e) {
    rec.record('S1-07 带修改点添加·反向（取消）', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('S2 套件整体前置', false, String(e).slice(0, 220));
} finally {
  await ctx?.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
