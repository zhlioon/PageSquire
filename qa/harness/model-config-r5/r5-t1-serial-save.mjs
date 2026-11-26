// R5 套件 t1：A 连续保存（缺陷主场景）+ D1 成功侧回执符号。
// 对应 CHECKLIST：A1（新建→同页改模型名再保存）、A2（切笔记改目录保存+落盘）、
//                A3（第三/四次混合保存）、A4（编辑已有配置连续 2 次）、A5（刷新后编辑保存）、
//                D1a（成功回执无 ✓/✗）、E1 顺带（新建即启用）。
// 缺陷基线表现：A1 第二次起报「该配置已在其他设备修改」且整体不落盘。
import * as T from './lib-r5.mjs';

const rec = T.makeRecorder('r5-t1-serial-save');
const sleep = T.sleep;

const ctx = await T.launchR5();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptionsPastWizard(ctx, extId);
  const mock = await T.startLlmMock({ mode: 'ok' });

  // ===== A1-1：新建保存成功（并启用；E1 顺带）=====
  let receipt = '';
  try {
    receipt = await T.saveNewProfile(page, { name: 'R5连续A', model: 'm1', url: mock.url, key: 'sk-qa-a1' });
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.name === 'R5连续A');
    const ok1 = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt)
      && st.profiles.length === 1 && !!hit && st.meta.activeId === hit.id;
    rec.record('A1-1 新建保存成功并启用（E1 顺带）', ok1,
      `回执=${JSON.stringify(receipt.slice(0, 120))} 档案=${st.profiles.length} activeId=${st.meta.activeId}`);
    await T.shot(page, 'a1-1-first-save.png');
  } catch (e) {
    rec.record('A1-1 新建保存成功并启用（E1 顺带）', false, String(e).slice(0, 200));
  }

  // ===== A1-2 + D1a：同一页面不刷新，改模型名再保存 =====
  try {
    await T.modelInput(page).fill('m1b');
    receipt = await T.clickSaveAndWait(page);
    await sleep(600); // sync 域写入余量
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.name === 'R5连续A');
    const ok2 = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt)
      && !!hit && hit.model === 'm1b';
    rec.record('A1-2 不刷新改模型名再保存成功（缺陷主场景）', ok2,
      `回执=${JSON.stringify(receipt.slice(0, 160))} model=${hit?.model}`);
    await T.shot(page, 'a1-2-second-save.png');
    // D1a：成功回执纯文字（无 ✓/✗ 装饰前缀；验证角标属保留项不适用此断言）
    const audit = await T.receiptAudit(page);
    rec.record('D1a 成功回执无✓✗装饰前缀', !audit.deco && audit.text.length > 0,
      `回执=${JSON.stringify(audit.text.slice(0, 120))} 含装饰符号=${audit.deco}`);
  } catch (e) {
    rec.record('A1-2 不刷新改模型名再保存成功（缺陷主场景）', false, String(e).slice(0, 200));
    rec.record('D1a 成功回执无✓✗装饰前缀', false, String(e).slice(0, 200));
  }

  // ===== A2：切「笔记与归档」改目录 → 保存成功且 noteDir 落盘 =====
  try {
    await page.getByTestId('settings-nav-notes').click();
    await sleep(300);
    await page.getByTestId('note-dir').fill('05_QA/r5/');
    receipt = await T.clickSaveAndWait(page);
    await sleep(600);
    const noteDir = (await T.readSettings(page)).noteDir;
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.name === 'R5连续A');
    const ok = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt)
      && noteDir === '05_QA/r5/' && hit?.model === 'm1b';
    rec.record('A2 切笔记改目录保存成功且 noteDir 落盘', ok,
      `回执=${JSON.stringify(receipt.slice(0, 120))} noteDir=${JSON.stringify(noteDir)} model=${hit?.model}`);
    await T.shot(page, 'a2-notedir-saved.png');
  } catch (e) {
    rec.record('A2 切笔记改目录保存成功且 noteDir 落盘', false, String(e).slice(0, 200));
  }

  // ===== A3-1：第三次保存（其他分类：会话清理天数）=====
  try {
    await page.getByTestId('settings-nav-conversation').click();
    await sleep(300);
    await page.getByTestId('retention-days').fill('90');
    receipt = await T.clickSaveAndWait(page);
    await sleep(400);
    const days = (await T.readSettings(page)).sessionRetentionDays;
    const ok = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt) && days === 90;
    rec.record('A3-1 第三次保存（对话天数）成功落盘', ok,
      `回执=${JSON.stringify(receipt.slice(0, 120))} retentionDays=${days}`);
  } catch (e) {
    rec.record('A3-1 第三次保存（对话天数）成功落盘', false, String(e).slice(0, 200));
  }

  // ===== A3-2：第四次保存（模型字段，混合）=====
  try {
    await page.getByTestId('settings-nav-model').click();
    await sleep(300);
    await T.modelInput(page).fill('m1c');
    receipt = await T.clickSaveAndWait(page);
    await sleep(600);
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.name === 'R5连续A');
    const ok = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt) && hit?.model === 'm1c';
    rec.record('A3-2 第四次保存（模型名）成功落盘', ok,
      `回执=${JSON.stringify(receipt.slice(0, 120))} model=${hit?.model}`);
  } catch (e) {
    rec.record('A3-2 第四次保存（模型名）成功落盘', false, String(e).slice(0, 200));
  }

  // ===== A4：编辑已有配置连续 2 次保存（先新建第二份 B，保存后 B 为使用中）=====
  try {
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(400);
    await T.saveNewProfile(page, { name: 'R5连续B', model: 'm-b1', url: mock.url, key: 'sk-qa-b' });
    const st0 = await T.readModelState(page);
    const b = st0.profiles.find((p) => p.name === 'R5连续B');
    if (!b || st0.meta.activeId !== b.id) throw new Error(`前置失败：B=${!!b} activeId=${st0.meta.activeId} 期望 ${b?.id}`);
    // 卡片编辑非使用中的 A → 第 1 次保存
    const cardA = T.profileCard(page, /R5连续A/);
    await cardA.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    await T.modelInput(page).fill('m1d');
    receipt = await T.clickSaveAndWait(page);
    await sleep(600);
    const st1 = await T.readModelState(page);
    const a1 = st1.profiles.find((p) => p.name === 'R5连续A');
    const ok1 = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt) && a1?.model === 'm1d';
    rec.record('A4-1 编辑已有配置第 1 次保存成功', ok1,
      `回执=${JSON.stringify(receipt.slice(0, 120))} model=${a1?.model}`);
    // 第 2 次保存（不刷新；此时 profileOriginal 已被上一次保存置换为内存构造序对象）
    await T.modelInput(page).fill('m1e');
    receipt = await T.clickSaveAndWait(page);
    await sleep(600);
    const st2 = await T.readModelState(page);
    const a2 = st2.profiles.find((p) => p.name === 'R5连续A');
    const ok2 = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt)
      && a2?.model === 'm1e' && st2.meta.activeId === b.id;
    rec.record('A4-2 编辑已有配置第 2 次保存成功（activeId 不变）', ok2,
      `回执=${JSON.stringify(receipt.slice(0, 160))} model=${a2?.model} activeId=${st2.meta.activeId}`);
    await T.shot(page, 'a4-edit-twice.png');
  } catch (e) {
    rec.record('A4-1 编辑已有配置第 1 次保存成功', false, String(e).slice(0, 200));
    rec.record('A4-2 编辑已有配置第 2 次保存成功（activeId 不变）', false, String(e).slice(0, 200));
  }

  // ===== A5：刷新页面后编辑保存正常（回归）=====
  try {
    await T.reloadAndWait(page);
    const cardA = T.profileCard(page, /R5连续A/);
    await cardA.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    await T.modelInput(page).fill('m1f');
    receipt = await T.clickSaveAndWait(page);
    await sleep(600);
    const st = await T.readModelState(page);
    const a = st.profiles.find((p) => p.name === 'R5连续A');
    const ok = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt) && a?.model === 'm1f';
    rec.record('A5 刷新后编辑保存正常（回归）', ok,
      `回执=${JSON.stringify(receipt.slice(0, 120))} model=${a?.model}`);
  } catch (e) {
    rec.record('A5 刷新后编辑保存正常（回归）', false, String(e).slice(0, 200));
  }

  await mock.close();
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
