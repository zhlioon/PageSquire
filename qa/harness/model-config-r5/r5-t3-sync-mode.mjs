// R5 套件 t3：C 同步开启模式——重复 A1/A2/A3 + 同步开关 开→关→开 合并。
// 对应 CHECKLIST：C1（seedProfilesSync 后新建→同页改模型名再保存，落 sync 域）、
//                C2（切笔记改目录保存 + noteDir 落盘）、C3（第三/四次混合保存）、
//                C4（开→关→开：配置不丢、合并正常、无「（本机）」重复副本）。
import * as T from './lib-r5.mjs';

const rec = T.makeRecorder('r5-t3-sync-mode');
const sleep = T.sleep;
const S1 = { id: 'r5-s1', name: 'R5同步S1', provider: '自定义', protocol: 'chat-completions', baseUrl: '', apiKey: 'sk-qa-s1', model: 's-one' };

const ctx = await T.launchR5();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);
  const mock = await T.startLlmMock({ mode: 'ok' });

  // 前置：完成向导（跳过）→ 清存储 → seed sync 域 S1 → 重载
  await page.getByTestId('btn-wizard-skip-llm').click();
  await page.getByTestId('btn-wizard-skip-rest').click();
  await page.getByTestId('btn-wizard-finish').click();
  await sleep(600);
  await T.clearModelStorage(page);
  await T.seedWizardDone(page);
  await T.seedProfilesSync(page, [S1], { activeId: 'r5-s1' });
  await T.reloadAndWait(page);

  // 同步开关应为开启
  const checked = await T.syncToggle(page).isChecked().catch(() => null);
  if (checked !== true) {
    rec.record('C0 前置：同步开关显示开启', false, `checkbox=${checked}`);
  } else {
    rec.record('C0 前置：同步开关显示开启', true, 'checkbox=true');
  }

  // ===== C1：新建保存 → 不刷新改模型名再保存（落 sync 域）=====
  try {
    const r1 = await T.saveNewProfile(page, { name: 'R5同步N', model: 's-n1', url: mock.url, key: 'sk-qa-n' });
    await sleep(800); // sync 域写入余量
    let st = await T.readModelState(page);
    const n = st.profiles.find((p) => p.name === 'R5同步N');
    const ok1 = /已保存/.test(r1) && !/保存失败|已在其他设备修改/.test(r1)
      && !!n && st.syncEntries.some((p) => p.id === n.id) && st.meta.activeId === n.id;
    rec.record('C1-1 同步开启新建保存成功并启用（落 sync 域）', ok1,
      `回执=${JSON.stringify(r1.slice(0, 120))} N存在=${!!n} 落sync=${st.syncEntries.some((p) => p.id === n?.id)} activeId=${st.meta.activeId}`);
    // 第二次保存（不刷新）
    await T.modelInput(page).fill('s-n2');
    const r2 = await T.clickSaveAndWait(page);
    await sleep(800);
    st = await T.readModelState(page);
    const n2 = st.profiles.find((p) => p.name === 'R5同步N');
    const ok2 = /已保存/.test(r2) && !/保存失败|已在其他设备修改/.test(r2) && n2?.model === 's-n2';
    rec.record('C1-2 同步开启不刷新改模型名再保存成功', ok2,
      `回执=${JSON.stringify(r2.slice(0, 160))} model=${n2?.model}`);
    await T.shot(page, 'c1-sync-serial.png');
  } catch (e) {
    rec.record('C1-1 同步开启新建保存成功并启用（落 sync 域）', false, String(e).slice(0, 200));
    rec.record('C1-2 同步开启不刷新改模型名再保存成功', false, String(e).slice(0, 200));
  }

  // ===== C2：切笔记改目录保存（noteDir 落盘 + sync 域不回退）=====
  try {
    await page.getByTestId('settings-nav-notes').click();
    await sleep(300);
    await page.getByTestId('note-dir').fill('05_QA/sync/');
    const r = await T.clickSaveAndWait(page);
    await sleep(800);
    const noteDir = (await T.readSettings(page)).noteDir;
    const st = await T.readModelState(page);
    const n = st.profiles.find((p) => p.name === 'R5同步N');
    const ok = /已保存/.test(r) && !/保存失败|已在其他设备修改/.test(r)
      && noteDir === '05_QA/sync/' && n?.model === 's-n2';
    rec.record('C2 切笔记改目录保存成功且 noteDir 落盘', ok,
      `回执=${JSON.stringify(r.slice(0, 120))} noteDir=${JSON.stringify(noteDir)} model=${n?.model}`);
  } catch (e) {
    rec.record('C2 切笔记改目录保存成功且 noteDir 落盘', false, String(e).slice(0, 200));
  }

  // ===== C3：第三（对话天数）/ 四（模型名）次保存 =====
  try {
    await page.getByTestId('settings-nav-conversation').click();
    await sleep(300);
    await page.getByTestId('retention-days').fill('60');
    const r3 = await T.clickSaveAndWait(page);
    await sleep(400);
    const days = (await T.readSettings(page)).sessionRetentionDays;
    const ok3 = /已保存/.test(r3) && !/保存失败|已在其他设备修改/.test(r3) && days === 60;
    rec.record('C3-1 第三次保存（对话天数）成功落盘', ok3,
      `回执=${JSON.stringify(r3.slice(0, 120))} retentionDays=${days}`);
    await page.getByTestId('settings-nav-model').click();
    await sleep(300);
    await T.modelInput(page).fill('s-n3');
    const r4 = await T.clickSaveAndWait(page);
    await sleep(800);
    const st = await T.readModelState(page);
    const n = st.profiles.find((p) => p.name === 'R5同步N');
    const ok4 = /已保存/.test(r4) && !/保存失败|已在其他设备修改/.test(r4) && n?.model === 's-n3';
    rec.record('C3-2 第四次保存（模型名）成功落盘', ok4,
      `回执=${JSON.stringify(r4.slice(0, 120))} model=${n?.model}`);
  } catch (e) {
    rec.record('C3-1 第三次保存（对话天数）成功落盘', false, String(e).slice(0, 200));
    rec.record('C3-2 第四次保存（模型名）成功落盘', false, String(e).slice(0, 200));
  }

  // ===== C4：同步开关 开→关→开 =====
  try {
    const stBefore = await T.readModelState(page);
    const countBefore = stBefore.profiles.length;
    const activeBefore = stBefore.meta.activeId;
    // 开 → 关（取消勾选 + 保存触发 setModelSync(false)）
    await T.syncToggle(page).uncheck();
    await sleep(200);
    const rOff = await T.clickSaveAndWait(page);
    await sleep(1000);
    const stOff = await T.readModelState(page);
    const offOk = stOff.meta.sync === false
      && ['R5同步S1', 'R5同步N'].every((nm) => stOff.local.some((p) => p.name === nm))
      && stOff.profiles.length === countBefore
      && stOff.meta.activeId === activeBefore;
    rec.record('C4-1 开→关：配置复制到 local 不丢、activeId 保持', offOk,
      `关闭回执=${JSON.stringify(rOff.slice(0, 80))} meta.sync=${stOff.meta.sync} local=${stOff.local.length} 总数=${stOff.profiles.length}/${countBefore} activeId=${stOff.meta.activeId}`);
    // 关 → 开（勾选 + 保存触发 setModelSync(true) 合并）
    await T.syncToggle(page).check();
    await sleep(200);
    const rOn = await T.clickSaveAndWait(page);
    await sleep(1000);
    const stOn = await T.readModelState(page);
    const noDup = stOn.profiles.every((p) => !p.name.endsWith('（本机）'));
    const activeValid = stOn.profiles.some((p) => p.id === stOn.meta.activeId);
    const onOk = stOn.meta.sync === true
      && ['R5同步S1', 'R5同步N'].every((nm) => stOn.syncEntries.some((p) => p.name === nm))
      && stOn.profiles.length === countBefore
      && noDup && activeValid;
    rec.record('C4-2 关→开：合并正常、无「（本机）」副本、activeId 有效', onOk,
      `开启回执=${JSON.stringify(rOn.slice(0, 80))} meta.sync=${stOn.meta.sync} sync域=${stOn.syncEntries.length} 总数=${stOn.profiles.length}/${countBefore} 无副本=${noDup} activeId=${stOn.meta.activeId}`);
    await T.shot(page, 'c4-sync-toggle.png');
  } catch (e) {
    rec.record('C4-1 开→关：配置复制到 local 不丢、activeId 保持', false, String(e).slice(0, 200));
    rec.record('C4-2 关→开：合并正常、无「（本机）」副本、activeId 有效', false, String(e).slice(0, 200));
  }

  await mock.close();
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
