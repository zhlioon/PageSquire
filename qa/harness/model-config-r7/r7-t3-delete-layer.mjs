// R7 套件 t3：B1 弹层结构 + B2 四组合说明 + B3 不拉动视口 + B4 焦点/Esc/取消/落盘（CHECKLIST：B 组）
// 规格：删除确认改为确认层弹层（.confirm-overlay/.confirm-box fixed 覆盖层），
// 标题「删除这份模型配置？」+ 影响说明（配置名+同步/本机语义+使用中追加「重新选择」）+ 取消/删除按钮；
// 打开弹层页面 scrollY 不变（旧 S1-13 缺陷不复发）；默认聚焦取消；Esc 可关；取消不删；确认正常落盘。
// 定位纪律：卡片一律按配置名定位（使用中置顶排序会打乱「卡序=配置序」，不得按 index 推名字）。
import * as T from './lib-r7.mjs';

const rec = T.makeRecorder('r7-t3-delete-layer');

/** B1/B3 合断言：点卡片「删除」→ 弹层结构 + 打开不拉动视口 */
async function openAndAssertLayer(rec, id, page, card, wantName, { yBefore }) {
  await T.cardBtn(card, 'profile-delete').dispatchEvent('click');
  await T.sleep(500);
  const info = await T.deleteLayerInfo(page);
  const st = await T.scrollProbe(page);
  const dy = Math.abs(st.y - yBefore);
  const p = [];
  if (!info) p.push('删除确认弹层未出现');
  else {
    if (info.title !== '删除这份模型配置？') p.push(`标题=${JSON.stringify(info.title)} ≠ 规格「删除这份模型配置？」（差异点）`);
    if (!info.text.includes(wantName)) p.push(`影响说明未含配置名「${wantName}」`);
    const hasCancel = info.buttons.some((b) => /^取消$/.test(b));
    const hasDel = info.buttons.some((b) => /^(删除|确认删除)$/.test(b));
    if (!hasCancel || !hasDel) p.push(`按钮不全（${info.buttons.join('/')}）`);
  }
  rec.record(
    `${id} 弹层结构（标题=${JSON.stringify(info?.title ?? '')} 按钮=${info?.buttons.join('/')} Δy=${dy} y=${yBefore}→${st.y}）`,
    p.length === 0,
    p.join('; ') || (dy !== 0 ? `附注：打开弹层 scrollY 变化 ${yBefore}→${st.y}，由 B3 单独判定` : ''),
  );
  return { info, dy };
}

/** B2：点卡片「删除」读弹层说明（断言后 Esc 关闭还原现场） */
async function assertDeleteDesc(rec, id, page, card, wantName, { expectReSelect, syncWord }) {
  await T.cardBtn(card, 'profile-delete').dispatchEvent('click');
  await T.sleep(500);
  const info = await T.deleteLayerInfo(page);
  const p = [];
  if (!info) p.push('弹层未出现');
  else {
    if (!info.text.includes(wantName)) p.push('说明未含配置名');
    if (syncWord === 'sync' && !/同步/.test(info.text)) p.push('同步开启未含「同步」语义');
    if (syncWord === 'local' && !/本机/.test(info.text)) p.push('同步关闭未含「本机」语义');
    if (expectReSelect && !/重新选择/.test(info.text)) p.push('使用中未含「重新选择」追加提示');
    if (!expectReSelect && /重新选择/.test(info.text)) p.push('非使用中不应含「重新选择」');
  }
  rec.record(
    `${id}（按钮=${info?.buttons.join('/')} 全文=${JSON.stringify((info?.text ?? '').slice(0, 100))}）`,
    p.length === 0,
    p.join('; '),
  );
  await page.keyboard.press('Escape');
  await T.sleep(400);
  const gone = !(await T.deleteLayerVisible(page));
  rec.record(`${id}b Esc 关闭还原`, gone, gone ? '' : 'Esc 后弹层未关闭');
  return info;
}

// ===== 实例 1：local 5 份 activeIdx=0（B1 + B3 + B4）=====
let ctx1, extId, page;
try {
  ({ ctx: ctx1, extId, page } = await T.setupSuite({ recorder: rec, suite: 't3-local', width: 1280, height: 900, n: 5, activeIdx: 0 }));
  const card02 = T.profileCard(page, /R7配置02/);
  const card03 = T.profileCard(page, /R7配置03/);

  // 滚到卡片区（视口离开顶部；折叠态 3 张卡，目标卡可见；骨架态自愈重滚）
  const yNow = await T.scrollWindowTo(page, 300);
  const before = await T.scrollProbe(page);
  if (!(before.y > 100)) throw new Error(`前置失败：视口应离开顶部（scrollTo 后 y=${yNow}）`);

  // B1 + B3：弹层结构 + 打开不拉动视口
  const { info } = await openAndAssertLayer(rec, 'B1', page, card02, 'R7配置02', { yBefore: before.y });
  const yAfter = (await T.scrollProbe(page)).y;
  rec.record('B3 打开弹层 scrollY 不变（差为 0）', yAfter === before.y, `y=${before.y}→${yAfter}`);

  // B4a：焦点在「取消」（Tab 焦点观察项放在 B4d 之后，避免污染 Esc/取消路径焦点状态）
  try {
    const f = await T.deleteLayerFocusInfo(page);
    const ok = f.text === '取消' && f.inLayer;
    rec.record(`B4a 打开时焦点在取消（text=${JSON.stringify(f.text)} testid=${f.testid} inLayer=${f.inLayer}）`, ok);
  } catch (e) {
    rec.record('B4a 打开时焦点在取消', false, String(e).slice(0, 220));
  }

  // B4b：Esc 关闭，档案不变
  try {
    await page.keyboard.press('Escape');
    await T.sleep(400);
    const gone = !(await T.deleteLayerVisible(page));
    const n = (await T.readModelState(page)).profiles.length;
    rec.record(`B4b Esc 关闭（层关=${gone} 档案=${n}）`, gone && n === 5);
  } catch (e) {
    rec.record('B4b Esc 关闭', false, String(e).slice(0, 220));
  }

  // B4c：取消不删
  try {
    await T.cardBtn(card02, 'profile-delete').dispatchEvent('click');
    await T.sleep(500);
    const { cancel } = await T.deleteLayerButtons(page);
    await cancel.dispatchEvent('click');
    await T.sleep(400);
    const gone = !(await T.deleteLayerVisible(page));
    const st = await T.readModelState(page);
    const kept = st.profiles.length === 5 && st.profiles.some((p) => p.id === 'r7-p02');
    rec.record(`B4c 取消不删（层关=${gone} 档案=${st.profiles.length} 含02=${kept}）`, gone && kept);
  } catch (e) {
    rec.record('B4c 取消不删', false, String(e).slice(0, 220));
  }

  // B4d：确认删除正常落盘（计数/折叠正确）
  try {
    await T.cardBtn(card02, 'profile-delete').dispatchEvent('click');
    await T.sleep(500);
    const { del } = await T.deleteLayerButtons(page);
    await del.dispatchEvent('click');
    await T.sleep(1200);
    const st = await T.readModelState(page);
    const deleted = st.profiles.length === 4 && !st.profiles.some((p) => p.id === 'r7-p02');
    const text = await T.bodyText(page);
    const counterOk = text.includes('已保存 4/20 份模型配置');
    const cardsCnt = await T.cards(page).count();
    const firstCardText = (await T.cardByIndex(page, 0).textContent()) ?? '';
    const collapseOk = cardsCnt === 3 && firstCardText.includes('R7配置01');
    const layerGone = !(await T.deleteLayerVisible(page));
    rec.record(
      `B4d 确认落盘（删=${deleted} 计数4/20=${counterOk} 折叠3张置顶=${collapseOk} 层关=${layerGone}）`,
      deleted && counterOk && collapseOk && layerGone,
    );
    await T.shot(page, 't3-b4d-after-delete.png');
  } catch (e) {
    rec.record('B4d 确认删除正常落盘', false, String(e).slice(0, 220));
  }
  void info;

  // 观察项（开发自报，不判失败）：Tab 焦点可否离开弹层到背景（无焦点陷阱，与丢弃层既有口径一致）
  try {
    await T.cardBtn(card03, 'profile-delete').dispatchEvent('click');
    await T.sleep(500);
    await page.keyboard.press('Tab');
    await T.sleep(250);
    const f2 = await T.deleteLayerFocusInfo(page);
    rec.record(
      `观察项·Tab 焦点走向（text=${JSON.stringify(f2.text)} testid=${f2.testid} inLayer=${f2.inLayer}）——无焦点陷阱为既有口径，仅记录`,
      true,
      f2.inLayer ? 'Tab 仍在弹层内' : 'Tab 离开弹层到背景（开发自报的既有行为，列观察项）',
    );
    await page.keyboard.press('Escape');
    await T.sleep(300);
  } catch (e) {
    rec.record('观察项·Tab 焦点走向', true, `观察中断：${String(e).slice(0, 120)}`);
  }
} catch (e) {
  rec.record('T3 实例1(local)整体前置', false, String(e).slice(0, 220));
  rec.record('B1 弹层结构', false, '实例前置失败：' + String(e).slice(0, 160));
  rec.record('B3 打开弹层 scrollY 不变（差为 0）', false, '实例前置失败');
  rec.record('B4a 打开时焦点在取消', false, '实例前置失败');
  rec.record('B4b Esc 关闭', false, '实例前置失败');
  rec.record('B4c 取消不删', false, '实例前置失败');
  rec.record('B4d 确认删除正常落盘', false, '实例前置失败');
} finally {
  await ctx1?.close().catch(() => {});
}

// ===== 实例 2：local 5 份 activeIdx=1（B2-4 非使用中 + B2-3 使用中，同步关）=====
let ctx2;
try {
  ({ ctx: ctx2, extId, page } = await T.setupSuite({ recorder: rec, suite: 't3-local2', width: 1280, height: 900, n: 5, activeIdx: 1 }));
  // activeIdx=1：R7配置02 使用中（置顶），01/03/04/05 非使用中
  await assertDeleteDesc(rec, 'B2-4 同步关×非使用中(删R7配置01)', page, T.profileCard(page, /R7配置01/), 'R7配置01', { expectReSelect: false, syncWord: 'local' });
  await assertDeleteDesc(rec, 'B2-3 同步关×使用中(删R7配置02)', page, T.profileCard(page, /R7配置02/), 'R7配置02', { expectReSelect: true, syncWord: 'local' });
} catch (e) {
  rec.record('T3 实例2(local×非使用中/使用中)整体前置', false, String(e).slice(0, 220));
  rec.record('B2-4 同步关×非使用中(删R7配置01)', false, String(e).slice(0, 220));
  rec.record('B2-3 同步关×使用中(删R7配置02)', false, String(e).slice(0, 220));
} finally {
  await ctx2?.close().catch(() => {});
}

// ===== 实例 3：sync 5 份 activeIdx=0（B2-1 使用中 + B2-2 非使用中，同步开）=====
let ctx3;
try {
  ({ ctx: ctx3, extId, page } = await T.setupSuite({ recorder: rec, suite: 't3-sync', width: 1280, height: 900, n: 5, activeIdx: 0, sync: true }));
  // 前置自检：同步开关应反映 meta.sync=true
  const toggle = page.getByRole('checkbox').first();
  const checked = await toggle.isChecked().catch(() => null);
  rec.record('B2 前置自检：同步开关勾选（meta.sync=true）', checked === true, `checked=${checked}`);
  await assertDeleteDesc(rec, 'B2-1 同步开×使用中(删R7配置01)', page, T.profileCard(page, /R7配置01/), 'R7配置01', { expectReSelect: true, syncWord: 'sync' });
  await assertDeleteDesc(rec, 'B2-2 同步开×非使用中(删R7配置02)', page, T.profileCard(page, /R7配置02/), 'R7配置02', { expectReSelect: false, syncWord: 'sync' });
} catch (e) {
  rec.record('T3 实例3(sync)整体前置', false, String(e).slice(0, 220));
  rec.record('B2-1 同步开×使用中(删R7配置01)', false, String(e).slice(0, 220));
  rec.record('B2-2 同步开×非使用中(删R7配置02)', false, String(e).slice(0, 220));
} finally {
  await ctx3?.close().catch(() => {});
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
