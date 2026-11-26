// R6 套件 s1：S1-01/01b/02/03/08 编辑·新增滚动聚焦（CHECKLIST：S1 组，按负责人裁决口径）
// S1-01 1280×900 口径 a：点击后滚动对齐表单（ΔscrollY>100 + form.top 顶对齐）+ 聚焦
// S1-01b 1280×620 口径 b 严格版：视口外→进入视口；S1-02 390×844 严格版
// S1-03 添加模型配置→滚动对齐+聚焦（口径 a）；S1-08 裁决口径两形态（部分可见→对齐+聚焦；顶对齐→不变+聚焦）
import * as T from './lib-r6.mjs';

const rec = T.makeRecorder('r6-s1-scroll');

/** 口径 a：滚动对齐表单 + 聚焦 */
async function assertAlignFocus(rec, id, page, { y0 }) {
  const st = await T.expectFormInViewport(page);
  const moved = st.y - y0 > 100;
  // 顶对齐极限受上方说明行影响：编辑态实测 ≈45px、添加态含 modelNotice 行实测 ≈83px，阈值 120 覆盖两态
  const aligned = st.rect.top >= -60 && st.rect.top <= 120;
  const focused = st.activeId === 'setting-modelName';
  rec.record(
    `${id} 滚动对齐+聚焦（y=${y0}→${st.y} form.top=${st.rect?.top} active=${st.activeId || st.activeTestid}）`,
    moved && aligned && focused,
  );
  return { st, moved, aligned, focused };
}

/** 口径 b：视口外→进入视口 + 聚焦（前置 expectFormOutside 已验） */
async function assertScrollFocus(rec, id, page) {
  const st = await T.expectFormInViewport(page);
  const focused = st.activeId === 'setting-modelName';
  rec.record(
    `${id} 视口外→入视口+聚焦（y=${st.y} form.top=${st.rect?.top} active=${st.activeId || st.activeTestid}）`,
    focused,
  );
  return { st, focused };
}

/** S1 公共前置：14 份档案 → 展开 → 记录起点 */
async function prep(page) {
  await T.expandAll(page);
  const y0 = (await T.scrollProbe(page)).y;
  return y0;
}

// ===== 实例 A：1280×900（S1-01 / S1-03 / S1-08）=====
let ctxA;
try {
  ctxA = (await T.setupSuite({ recorder: rec, suite: 's1-a', width: 1280, height: 900, n: 14, activeIdx: 0 })).ctx;
  const extId = await T.getExtId(ctxA);
  const page = await T.openOptions(ctxA, extId);

  // ===== S1-01：点第 14 张卡「编辑」→ 滚动对齐+聚焦；聚焦后键盘输入生效 =====
  try {
    const y0 = await prep(page);
    await T.startScrollSampler(page);
    await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
    await T.sleep(2000);
    await assertAlignFocus(rec, 'S1-01', page, { y0 });
    await page.keyboard.type('X');
    const v = await T.nameInput(page).inputValue();
    rec.record('S1-01c 聚焦后键盘输入生效', v.includes('X'), `名称框=${v}`);
    await T.shot(page, 's1-01-edit-align-focus.png');
  } catch (e) {
    rec.record('S1-01 编辑→滚动对齐+聚焦（1280×900 口径 a）', false, String(e).slice(0, 220));
    rec.record('S1-01c 聚焦后键盘输入生效', false, String(e).slice(0, 220));
  }

  // ===== S1-03：点「添加模型配置」→ 滚动对齐+聚焦空表单 =====
  try {
    await T.reloadAndWait(page);
    const y0 = await prep(page);
    await T.addBtn(page).dispatchEvent('click');
    await T.sleep(2000);
    const { st } = await assertAlignFocus(rec, 'S1-03', page, { y0 });
    const v = await T.nameInput(page).inputValue();
    rec.record('S1-03b 新建空表单（名称框为空）', v === '', `名称框=${JSON.stringify(v)}`);
    void st;
  } catch (e) {
    rec.record('S1-03 添加模型配置→滚动对齐+聚焦（1280×900 口径 a）', false, String(e).slice(0, 220));
    rec.record('S1-03b 新建空表单（名称框为空）', false, String(e).slice(0, 220));
  }

  // ===== S1-08：裁决口径两形态（表单空态无修改） =====
  try {
    await T.reloadAndWait(page);
    await T.expandAll(page);
    // 形态 a：部分可见不顶对齐（rect.top ≈195）→ 点击 → 滚动对齐+聚焦（合规，scrollY 变化不判异常）
    await T.scrollFormIntoViewOffset(page, 150);
    const baseA = await T.scrollProbe(page);
    if (!(baseA.rect && baseA.rect.top >= 60)) throw new Error(`前置失败：形态 a 应部分可见不顶对齐（rect.top=${baseA.rect?.top}）`);
    await T.cardBtn(T.cardByIndex(page, 1), 'profile-edit').dispatchEvent('click');
    await T.sleep(900);
    const stA = await T.expectFormInViewport(page);
    const okA = stA.activeId === 'setting-modelName';
    rec.record(
      `S1-08a 部分可见→滚动对齐+聚焦（y=${baseA.y}→${stA.y} form.top=${stA.rect?.top} active=${stA.activeId}）`,
      okA,
      okA ? '' : '唯一失败形态核查：表单入视口但未聚焦',
    );
    // 形态 b：顶对齐（rect.top 到对齐极限 ≈45）→ 点击 → scrollY 不变仅聚焦
    await T.reloadAndWait(page);
    await T.expandAll(page);
    await page.evaluate(() => {
      const el = document.getElementById('setting-modelName');
      el.scrollIntoView({ block: 'start', behavior: 'auto' });
    });
    await T.sleep(300);
    const baseB = await T.scrollProbe(page);
    if (!(baseB.rect && baseB.rect.top <= 60 && baseB.rect.top >= -60)) {
      throw new Error(`前置失败：形态 b 应顶对齐（rect.top=${baseB.rect?.top}）`);
    }
    await T.cardBtn(T.cardByIndex(page, 1), 'profile-edit').dispatchEvent('click');
    await T.sleep(900);
    const stB = await T.scrollProbe(page);
    const dyB = Math.abs(stB.y - baseB.y);
    const okB = dyB <= 8 && stB.activeId === 'setting-modelName';
    rec.record(
      `S1-08b 顶对齐→不变+仅聚焦（y=${baseB.y}→${stB.y} Δy=${dyB.toFixed(0)} active=${stB.activeId || stB.activeTestid}）`,
      okB,
    );
    await T.shot(page, 's1-08-two-forms.png');
  } catch (e) {
    rec.record('S1-08 裁决口径两形态', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('S1 实例A（1280×900）整体前置', false, String(e).slice(0, 220));
} finally {
  await ctxA?.close().catch(() => {});
}

// ===== 实例 A2：1280×620（S1-01b 口径 b 严格版）=====
let ctxA2;
try {
  ctxA2 = (await T.setupSuite({ recorder: rec, suite: 's1-a2', width: 1280, height: 620, n: 14, activeIdx: 0 })).ctx;
  const extId = await T.getExtId(ctxA2);
  const page = await T.openOptions(ctxA2, extId);
  await T.expandAll(page);
  await T.expectFormOutside(page);
  await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
  await T.sleep(2000);
  await assertScrollFocus(rec, 'S1-01b', page);
  await T.shot(page, 's1-01b-620-strict.png');
} catch (e) {
  rec.record('S1-01b 编辑→视口外入视口+聚焦（1280×620 口径 b）', false, String(e).slice(0, 220));
} finally {
  await ctxA2?.close().catch(() => {});
}

// ===== 实例 B：390×844（S1-02 口径 b 严格版）=====
let ctxB;
try {
  ctxB = (await T.setupSuite({ recorder: rec, suite: 's1-b', width: 390, height: 844, n: 14, activeIdx: 0 })).ctx;
  const extId = await T.getExtId(ctxB);
  const page = await T.openOptions(ctxB, extId);
  await T.expandAll(page);
  await T.expectFormOutside(page);
  await T.startScrollSampler(page);
  await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
  await T.sleep(2200);
  await assertScrollFocus(rec, 'S1-02', page);
  await T.shot(page, 's1-02-narrow-scroll-focus.png');
} catch (e) {
  rec.record('S1-02 编辑→滚动+聚焦（390×844 口径 b）', false, String(e).slice(0, 220));
} finally {
  await ctxB?.close().catch(() => {});
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
