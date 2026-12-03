// R6 套件 s6：S3-01~03 表单状态说明行删除（CHECKLIST：S3 组）
// S3-01 使用中态；S3-02 无使用中有配置态；S3-03 空列表态（profile-empty 引导仍在）
import * as T from './lib-r6.mjs';

const rec = T.makeRecorder('r6-s6-note');
// HEAD 1217-1223 三种条件文案的判定片段
const NOTE_SNIPPETS = {
  active: '修改已有配置请在其卡片上点',
  noActive: '当前没有使用中的配置',
  empty: '在下方选择厂家／套餐或手动填写接口信息',
};

let ctx;
try {
  ctx = (await T.setupSuite({ recorder: rec, suite: 's6', width: 1280, height: 900, n: 3, activeIdx: 0 })).ctx;
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== S3-01：使用中配置态 =====
  try {
    await T.sleep(400);
    const noteCnt = await T.formNote(page).count();
    const text = await T.bodyText(page);
    // 0.4.4：新建态不渲染「配置名称」，表单已渲染改探厂家／套餐下拉
    const presetVisible = await page.locator('#model-preset').isVisible();
    const saveCnt = await T.saveBtn(page).count();
    const cardsCnt = await T.cards(page).count();
    rec.record(
      `S3-01 使用中态无说明行（note=${noteCnt} 含文案=${text.includes(NOTE_SNIPPETS.active)} 表单在=${presetVisible} 保存钮=${saveCnt} 卡=${cardsCnt}）`,
      noteCnt === 0 && !text.includes(NOTE_SNIPPETS.active) && presetVisible && saveCnt >= 1 && cardsCnt === 3,
    );
    await T.shot(page, 's3-01-active-state.png');
  } catch (e) {
    rec.record('S3-01 使用中态无说明行', false, String(e).slice(0, 220));
  }

  // ===== S3-02：无使用中有配置态 =====
  try {
    await T.seedManyProfiles(page, 3, { activeIdx: -1 });
    await T.reloadAndWait(page);
    const noteCnt = await T.formNote(page).count();
    const text = await T.bodyText(page);
    rec.record(
      `S3-02 无使用中态无说明行（note=${noteCnt} 含文案=${text.includes(NOTE_SNIPPETS.noActive)}）`,
      noteCnt === 0 && !text.includes(NOTE_SNIPPETS.noActive),
    );
  } catch (e) {
    rec.record('S3-02 无使用中有配置态无说明行', false, String(e).slice(0, 220));
  }

  // ===== S3-03：空列表态 profile-empty 引导仍在 =====
  try {
    await T.clearModelStorage(page);
    await T.seedWizardDone(page);
    await T.reloadAndWait(page);
    const noteCnt = await T.formNote(page).count();
    const hintCnt = await T.emptyHint(page).count();
    const hintVisible = hintCnt > 0 && (await T.emptyHint(page).isVisible());
    const hintText = hintCnt > 0 ? ((await T.emptyHint(page).textContent()) ?? '').trim() : '';
    const text = await T.bodyText(page);
    rec.record(
      `S3-03 空态引导在+无说明行（note=${noteCnt} hint=${hintCnt} 可见=${hintVisible} 文本=${hintText.slice(0, 24)} 含文案=${text.includes(NOTE_SNIPPETS.empty)}）`,
      noteCnt === 0 && hintVisible && hintText.includes('还没有已保存的模型配置') && !text.includes(NOTE_SNIPPETS.empty),
    );
    await T.shot(page, 's3-03-empty-state.png');
  } catch (e) {
    rec.record('S3-03 空列表态引导仍在', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('S6 套件整体前置', false, String(e).slice(0, 220));
} finally {
  await ctx?.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
