// R6 套件 s4：S1-11~15 负向——卡片「切换」「测试」「删除」与保存动作不滚动不聚焦（CHECKLIST：S1 组）
// S1-15 20 上限：添加按钮 disabled，点击无滚动无聚焦
// 附带联动断言：各动作本身生效（徽标移动/测试结果/档案数变化/保存生效）
// 「不滚动」判据（视觉稳定双口径）：|ΔscrollY| ≤ 8 或表单 |Δform.top| ≤ 8（后者吸收浏览器 scroll anchoring
// 在插入/删除内容时的补偿性 scrollY 调整——anchoring 恰是「视口没被拉走」的证据），且聚焦不在 #setting-modelName
import * as T from './lib-r6.mjs';

const rec = T.makeRecorder('r6-s4-negative');

/** 基线辅助：表单可见不顶对齐；返回基线 probe。
 *  0.4.4：操作前页面处于新建态（无名称框），基线与探针统一改探 #model-preset */
async function baseline(page) {
  await T.scrollFormIntoViewOffset(page, 150, 'model-preset');
  const st = await T.scrollProbe(page, 'model-preset');
  if (!(st.rect && st.rect.top >= 60)) throw new Error(`前置失败：表单应可见（rect.top=${st.rect?.top}）`);
  return st;
}

/** 负向断言：不滚动不聚焦（视觉稳定双判据） */
async function assertNoScrollFocus(rec, id, page, before, eps = 8) {
  const st = await T.scrollProbe(page, 'model-preset');
  const dy = Math.abs(st.y - before.y);
  const dTop = st.rect && before.rect ? Math.abs(st.rect.top - before.rect.top) : null;
  const stable = dy <= eps || (dTop !== null && dTop <= eps);
  const ok = stable && st.activeId !== 'setting-modelName';
  rec.record(
    `${id} 不滚动不聚焦（Δy=${dy.toFixed(0)} Δform.top=${dTop === null ? 'n/a' : dTop.toFixed(0)} active=${st.activeId || st.activeTestid}）`,
    ok,
  );
  return st;
}

let ctx;
try {
  const mock = await T.startLlmMock({ mode: 'ok' });
  const setup = await T.setupSuite({ recorder: rec, suite: 's4', width: 1280, height: 900, n: 5, activeIdx: 0, baseUrl: mock.url });
  ctx = setup.ctx;
  const page = setup.page;

  let profilesAfter = 5; // S1-13 删除后由实际读数刷新，供 S1-14 相对断言

  // ===== S1-11：「切换」不滚动不聚焦；徽标移动 =====
  try {
    const before = await baseline(page);
    await T.cardBtn(T.cardByIndex(page, 1), 'profile-switch').dispatchEvent('click');
    await T.sleep(1000);
    await assertNoScrollFocus(rec, 'S1-11', page, before);
    const badgeOk = (await T.profileCard(page, /R6配置02/).locator('[data-testid="profile-active"]').count()) >= 1;
    rec.record('S1-11b 切换生效（徽标移到 R6配置02）', badgeOk);
  } catch (e) {
    rec.record('S1-11 「切换」不滚动不聚焦', false, String(e).slice(0, 220));
    rec.record('S1-11b 切换生效（徽标移到 R6配置02）', false, String(e).slice(0, 220));
  }

  // ===== S1-12：「测试」不滚动不聚焦；结果出现 =====
  try {
    const before = await baseline(page);
    await T.cardBtn(T.profileCard(page, /R6配置01/), 'profile-test').dispatchEvent('click');
    await T.profileCard(page, /R6配置01/).locator('[data-testid="profile-card-test-result"]').waitFor({ timeout: 12000 });
    await assertNoScrollFocus(rec, 'S1-12', page, before);
    const text = ((await T.profileCard(page, /R6配置01/).locator('[data-testid="profile-card-test-result"]').textContent()) ?? '').trim();
    rec.record('S1-12b 卡片测试生效（结果就地显示）', text.length > 0, `结果=${text.slice(0, 60)}`);
    await T.shot(page, 's1-12-card-test.png');
  } catch (e) {
    rec.record('S1-12 「测试」不滚动不聚焦', false, String(e).slice(0, 220));
    rec.record('S1-12b 卡片测试生效（结果就地显示）', false, String(e).slice(0, 220));
  }

  // ===== S1-13：「删除」不滚动不聚焦；档案 −1 =====
  try {
    const before = await baseline(page);
    const card2 = T.profileCard(page, /R6配置02/);
    await T.cardBtn(card2, 'profile-delete').dispatchEvent('click');
    await T.sleep(400);
    await card2.locator('[data-testid="profile-delete-confirm"]').dispatchEvent('click');
    await T.sleep(1000);
    await assertNoScrollFocus(rec, 'S1-13', page, before);
    const st = await T.readModelState(page);
    profilesAfter = st.profiles.length;
    rec.record('S1-13b 删除生效（档案数 −1）', st.profiles.length === 4, `档案=${st.profiles.length}`);
  } catch (e) {
    rec.record('S1-13 「删除」不滚动不聚焦', false, String(e).slice(0, 220));
    rec.record('S1-13b 删除生效（档案数 −1）', false, String(e).slice(0, 220));
  }

  // ===== S1-14：「保存」不滚动不聚焦；档案 +1（相对断言，承接 S1-13 删除后数量） =====
  try {
    const before = await baseline(page);
    // 原生 setter 填表（避免 fill 的 focus/滚动污染基线）；URL 用 127 域免权限分支。
    // 0.4.4：新建态无名称框（自动命名=模型名 m-save），不再注入名称
    await T.setNativeValue(page, '[data-testid="llm-base-url"]', 'http://127.0.0.1:9/v1');
    await T.setNativeValue(page, '[data-testid="llm-model"], #setting-llmModel', 'm-save');
    await T.setNativeValue(page, '[data-testid="llm-api-key"]', 'sk-qa-save');
    const afterFill = await T.scrollProbe(page, 'model-preset');
    const dyFill = Math.abs(afterFill.y - before.y);
    if (dyFill > 8) throw new Error(`前置失败：填表引入了滚动（Δy=${dyFill}）`);
    await T.saveBtn(page).dispatchEvent('click');
    await T.sleep(1600);
    await assertNoScrollFocus(rec, 'S1-14', page, afterFill);
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.model === 'm-save');
    rec.record(
      'S1-14b 保存生效（档案 +1 且新建启用）',
      st.profiles.length === profilesAfter + 1 && !!hit && hit.name === 'm-save' && st.meta.activeId === hit.id,
      `档案=${st.profiles.length}（删除后基准 ${profilesAfter}+1） 自动命名=${JSON.stringify(hit?.name)} activeId=${st.meta.activeId}`,
    );
  } catch (e) {
    rec.record('S1-14 「保存」不滚动不聚焦', false, String(e).slice(0, 220));
    rec.record('S1-14b 保存生效（档案 +1 且新建启用）', false, String(e).slice(0, 220));
  }

  // ===== S1-15：20 上限 disabled，点击无滚动无聚焦 =====
  try {
    await T.clearModelStorage(page);
    await T.seedWizardDone(page);
    await T.seedManyProfiles(page, 20, { activeIdx: 0 });
    await T.reloadAndWait(page);
    const disabled = await T.addBtn(page).isDisabled();
    const before = await T.scrollProbe(page);
    await T.addBtn(page).dispatchEvent('click');
    await T.sleep(600);
    const st = await T.scrollProbe(page);
    const dy = Math.abs(st.y - before.y);
    const after = await T.readModelState(page);
    rec.record(
      `S1-15 20 上限 disabled+点击无滚动无聚焦（disabled=${disabled} Δy=${dy.toFixed(0)} active=${st.activeId || st.activeTestid} 档案=${after.profiles.length}）`,
      disabled && dy <= 2 && st.activeId !== 'setting-modelName' && after.profiles.length === 20,
    );
  } catch (e) {
    rec.record('S1-15 20 上限 disabled+点击无滚动无聚焦', false, String(e).slice(0, 220));
  }

  await mock.close();
} catch (e) {
  rec.record('S4 套件整体前置', false, String(e).slice(0, 220));
} finally {
  await ctx?.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
