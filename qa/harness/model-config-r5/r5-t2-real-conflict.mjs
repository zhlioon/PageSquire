// R5 套件 t2：B 真冲突仍拦截 + 解除后保存成功 + D1 失败侧 + D2 失败红色样式。
// 对应 CHECKLIST：B1（直接改写存储模拟其他设备修改 → 保存仍报冲突且整体不落盘）、
//                B2（改回一致后不刷新再保存成功 = 顺序无关比较直接证据）、
//                D1b（失败回执无 ✗）、D2（.status.err 红色样式仍在）。
// 前置不启动 mock：保存不做连接测试；URL 用 127.0.0.1（origin 相同，规避权限申请分支）。
import * as T from './lib-r5.mjs';

const rec = T.makeRecorder('r5-t2-real-conflict');
const sleep = T.sleep;

const ctx = await T.launchR5();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptionsPastWizard(ctx, extId);

  // ===== 前置：新建保存一份配置 X（第一次保存成功）=====
  const X_NAME = 'm-x'; // 0.4.4：自动命名=模型名
  let receipt = await T.saveNewProfile(page, {
    name: X_NAME, model: 'm-x', url: 'http://127.0.0.1:9/v1', key: 'sk-qa-x',
  });
  const st0 = await T.readModelState(page);
  const x = st0.profiles.find((p) => p.name === X_NAME);
  const preOk = /已保存/.test(receipt) && !!x;
  rec.record('B0 前置：新建保存成功', preOk,
    `回执=${JSON.stringify(receipt.slice(0, 120))} X存在=${!!x} id=${x?.id}`);
  if (!x) {
    // 无配置无法继续，两条主用例判未达成（失败记录，不静默）
    rec.record('B1 真冲突仍拦截（存储被改后保存报冲突且整体不落盘）', false, '前置失败：配置 X 未创建');
    rec.record('B2 改回一致后不刷新保存成功（顺序无关比较直接证据）', false, '前置失败：配置 X 未创建');
    rec.finish();
    process.exit(1);
  }

  // 产生一个同次的未保存修改（noteDir），用于断言「失败保存整体不落盘」
  await page.getByTestId('settings-nav-notes').click();
  await sleep(300);
  await page.getByTestId('note-dir').fill('99_conflict/');

  // ===== B1：直接改写存储中 X 的 model（模拟其他设备修改）→ 不刷新保存仍被拦 =====
  let conflictWrite = null;
  try {
    conflictWrite = await T.writeProfileField(page, x.id, 'model', 'remote-edited');
    await sleep(500); // onChanged 刷新余量
    receipt = await T.clickSaveAndWait(page);
    await sleep(400);
    const st = await T.readModelState(page);
    const xNow = st.profiles.find((p) => p.id === x.id);
    const noteDir = (await T.readSettings(page)).noteDir;
    const blocked = /已在其他设备修改/.test(receipt) && !/已保存/.test(receipt)
      && xNow?.model === 'remote-edited'
      && noteDir !== '99_conflict/';
    rec.record('B1 真冲突仍拦截（存储被改后保存报冲突且整体不落盘）', blocked,
      `改写=${JSON.stringify(conflictWrite)} 回执=${JSON.stringify(receipt.slice(0, 160))} ` +
      `model=${xNow?.model} noteDir=${JSON.stringify(noteDir)}`);
    await T.shot(page, 'b1-conflict-blocked.png');
  } catch (e) {
    rec.record('B1 真冲突仍拦截（存储被改后保存报冲突且整体不落盘）', false, String(e).slice(0, 200));
  }

  // ===== D1b + D2：失败回执无 ✗ 前缀；失败红色样式仍在 =====
  try {
    const audit = await T.receiptAudit(page);
    rec.record('D1b 失败回执无✓✗装饰前缀', !audit.deco && /保存失败/.test(audit.text),
      `回执=${JSON.stringify(audit.text.slice(0, 160))} 含装饰符号=${audit.deco}`);
    const stl = await T.savebarStatusStyle(page);
    // --ps-status-error-strong = #a33d35 → rgb(163, 61, 53)
    const redOk = !!stl && /\berr\b/.test(stl.className) && /rgb\(163,\s*61,\s*53\)/.test(stl.color);
    rec.record('D2 失败红色样式仍在（.err + error-strong 色）', redOk,
      `class=${JSON.stringify(stl?.className)} color=${stl?.color}`);
    await T.shotViewport(page, 'd2-err-style.png');
  } catch (e) {
    rec.record('D1b 失败回执无✓✗装饰前缀', false, String(e).slice(0, 200));
    rec.record('D2 失败红色样式仍在（.err + error-strong 色）', false, String(e).slice(0, 200));
  }

  // ===== B2：改回一致 → 不刷新再保存成功（顺序无关比较的直接证据）=====
  try {
    const revert = await T.writeProfileField(page, x.id, 'model', 'm-x');
    await sleep(500);
    receipt = await T.clickSaveAndWait(page);
    await sleep(400);
    const st = await T.readModelState(page);
    const xNow = st.profiles.find((p) => p.id === x.id);
    const noteDir = (await T.readSettings(page)).noteDir;
    const ok = /已保存/.test(receipt) && !/保存失败|已在其他设备修改/.test(receipt)
      && xNow?.model === 'm-x'
      && noteDir === '99_conflict/'; // 同次的其他分类修改随成功保存一并落盘
    rec.record('B2 改回一致后不刷新保存成功（顺序无关比较直接证据）', ok,
      `改回=${JSON.stringify(revert)} 回执=${JSON.stringify(receipt.slice(0, 160))} ` +
      `model=${xNow?.model} noteDir=${JSON.stringify(noteDir)}`);
    await T.shot(page, 'b2-conflict-resolved.png');
  } catch (e) {
    rec.record('B2 改回一致后不刷新保存成功（顺序无关比较直接证据）', false, String(e).slice(0, 200));
  }
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
