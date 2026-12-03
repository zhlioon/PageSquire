// R7 套件 t1：A1 编辑落点三窗口 + A2 添加落点三窗口 + A4 目标在视口内（CHECKLIST：A 组）
// 新口径：点击后「配置名称」标签完整可见（top ≥ 顶栏底、不被 50px 吸顶顶栏遮挡、label 与 input 都在视口内）
// + activeElement=#setting-modelName；添加场景追加表单上方提示行（modelNotice）完整可见。
// 0.4.4 适配：新建态不渲染「配置名称」——A2 添加落点改为厂家／套餐下拉（#model-preset）同口径；
// A1/A4 编辑落点不变。
import * as T from './lib-r7.mjs';

const rec = T.makeRecorder('r7-t1-scroll');

/** A 组公共前置：展开全部 → 记录起点 */
async function prep(page) {
  await T.expandAll(page);
  return (await T.landingProbe(page)).y;
}

// ===== 实例 A：1280×900（A1-1 / A2-1 / A4）=====
let ctxA, extId, page;
try {
  ({ ctx: ctxA, extId, page } = await T.setupSuite({ recorder: rec, suite: 't1-a', width: 1280, height: 900, n: 14, activeIdx: 0 }));

  // A1-1：编辑落点
  try {
    await prep(page);
    await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
    await T.sleep(2000);
    const st = await T.assertLanding(rec, 'A1-1 编辑落点(1280×900)', page);
    // 聚焦后键盘输入生效（主功能顺带核查）
    await page.keyboard.type('X');
    const v = await T.nameInput(page).inputValue();
    rec.record('A1-1c 聚焦后键盘输入生效', v.includes('X'), `名称框=${v}`);
    await T.shotViewport(page, 't1-a1-1-900-edit.png');
    void st;
  } catch (e) {
    rec.record('A1-1 编辑落点(1280×900)', false, String(e).slice(0, 220));
    rec.record('A1-1c 聚焦后键盘输入生效', false, String(e).slice(0, 220));
  }

  // A2-1：添加落点（含 modelNotice 提示行）
  // 0.4.4 语义变更：新建态不渲染「配置名称」，落点/聚焦为厂家／套餐下拉（#model-preset）
  try {
    await T.reloadAndWait(page);
    await prep(page);
    await T.addBtn(page).dispatchEvent('click');
    await T.sleep(2000);
    const st = await T.assertLanding(rec, 'A2-1 添加落点(1280×900, 含提示行)', page, { withNotice: true, targetId: 'model-preset' });
    const nameGone = await page.evaluate(() => document.querySelectorAll('#setting-modelName').length);
    rec.record(
      `A2-1b 新建空表单（名称框数=${nameGone} 提示=${JSON.stringify(st.noticeText.slice(0, 30))}）`,
      nameGone === 0 && st.noticeText.length > 0,
    );
    await T.shotViewport(page, 't1-a2-1-900-add.png');
  } catch (e) {
    rec.record('A2-1 添加落点(1280×900, 含提示行)', false, String(e).slice(0, 220));
    rec.record('A2-1b 新建空表单', false, String(e).slice(0, 220));
  }

  // A4：目标已在视口内 → 无异常滚动、仅聚焦
  // 0.4.4：点击前新建态无名称框，几何前置改探 #model-preset；点击后编辑态落点断言不变
  try {
    await T.reloadAndWait(page);
    await T.expandAll(page);
    await T.scrollFormIntoViewOffset(page, 150, 'model-preset');
    const base = await T.landingProbe(page, 'model-preset');
    if (!(base.label && base.label.top >= 80 && base.label.bottom <= base.vh && base.input.bottom <= base.vh)) {
      throw new Error(`前置失败：表单应完整可见且距顶 ≥80px（label.top=${base.label?.top?.toFixed(0)}）`);
    }
    await T.cardBtn(T.cardByIndex(page, 1), 'profile-edit').dispatchEvent('click');
    await T.sleep(900);
    const st = await T.landingProbe(page);
    const dy = Math.abs(st.y - base.y);
    const problems = T.assertLandingProblems(st);
    rec.record(
      `A4 目标在视口内→无异常滚动仅聚焦（y=${base.y}→${st.y} Δy=${dy.toFixed(0)} active=${st.activeId || st.activeTestid}）`,
      dy <= 2 && problems.length === 0,
      problems.join('; '),
    );
    await T.shotViewport(page, 't1-a4-inview.png');
  } catch (e) {
    rec.record('A4 目标在视口内→无异常滚动仅聚焦', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('T1 实例A(1280×900)整体前置', false, String(e).slice(0, 220));
} finally {
  await ctxA?.close().catch(() => {});
}

// ===== 实例 B：1280×620（A1-2 / A2-2）=====
let ctxB;
try {
  ({ ctx: ctxB, extId, page } = await T.setupSuite({ recorder: rec, suite: 't1-b', width: 1280, height: 620, n: 14, activeIdx: 0 }));

  try {
    await prep(page);
    await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
    await T.sleep(2200);
    await T.assertLanding(rec, 'A1-2 编辑落点(1280×620)', page);
    await T.shotViewport(page, 't1-a1-2-620-edit.png');
  } catch (e) {
    rec.record('A1-2 编辑落点(1280×620)', false, String(e).slice(0, 220));
  }

  try {
    await T.reloadAndWait(page);
    await prep(page);
    await T.addBtn(page).dispatchEvent('click');
    await T.sleep(2200);
    await T.assertLanding(rec, 'A2-2 添加落点(1280×620, 含提示行)', page, { withNotice: true, targetId: 'model-preset' });
    await T.shotViewport(page, 't1-a2-2-620-add.png');
  } catch (e) {
    rec.record('A2-2 添加落点(1280×620, 含提示行)', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('T1 实例B(1280×620)整体前置', false, String(e).slice(0, 220));
} finally {
  await ctxB?.close().catch(() => {});
}

// ===== 实例 C：390×844（A1-3 / A2-3）=====
let ctxC;
try {
  ({ ctx: ctxC, extId, page } = await T.setupSuite({ recorder: rec, suite: 't1-c', width: 390, height: 844, n: 14, activeIdx: 0 }));

  try {
    await prep(page);
    await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
    await T.sleep(2400);
    await T.assertLanding(rec, 'A1-3 编辑落点(390×844)', page);
    await T.shotViewport(page, 't1-a1-3-390-edit.png');
  } catch (e) {
    rec.record('A1-3 编辑落点(390×844)', false, String(e).slice(0, 220));
  }

  try {
    await T.reloadAndWait(page);
    await prep(page);
    await T.addBtn(page).dispatchEvent('click');
    await T.sleep(2400);
    await T.assertLanding(rec, 'A2-3 添加落点(390×844, 含提示行)', page, { withNotice: true, targetId: 'model-preset' });
    await T.shotViewport(page, 't1-a2-3-390-add.png');
  } catch (e) {
    rec.record('A2-3 添加落点(390×844, 含提示行)', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('T1 实例C(390×844)整体前置', false, String(e).slice(0, 220));
} finally {
  await ctxC?.close().catch(() => {});
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
