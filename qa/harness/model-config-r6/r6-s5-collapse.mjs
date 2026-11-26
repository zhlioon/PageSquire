// R6 套件 s5：S2-01~05 折叠说明文字删除 + 折叠功能不受影响（CHECKLIST：S2 组）
// S2-01 5 份折叠态：说明文字不出现、3 份显示且使用中置顶、按钮文本正确
// S2-02/S2-03 展开/收起往返；S2-04 恰 3 份无按钮；S2-05 4 份边界往返
import * as T from './lib-r6.mjs';

const rec = T.makeRecorder('r6-s5-collapse');
const BANNED = '默认显示当前使用';

let ctx;
try {
  ctx = (await T.setupSuite({ recorder: rec, suite: 's5', width: 1280, height: 900, n: 5, activeIdx: 2 })).ctx;
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== S2-01：折叠态说明文字不出现 =====
  try {
    await T.sleep(400);
    const text = await T.bodyText(page);
    const noText = !text.includes(BANNED);
    const cnt = await T.cards(page).count();
    const firstCardText = (await T.cardByIndex(page, 0).textContent()) ?? '';
    const topActive = firstCardText.includes('R6配置03') && (await T.cardByIndex(page, 0).locator('[data-testid="profile-active"]').count()) >= 1;
    const toggleText = ((await T.collapseToggle(page).textContent()) ?? '').trim();
    rec.record(
      `S2-01 折叠态无说明文字+置顶+按钮（含禁词=${!noText} 卡=${cnt} 卡1=${firstCardText.slice(0, 12).trim()} 置顶=${topActive} 按钮=${toggleText}）`,
      noText && cnt === 3 && topActive && toggleText === '展开全部（共 5 份）',
    );
    await T.shot(page, 's2-01-collapsed.png');
  } catch (e) {
    rec.record('S2-01 折叠态说明文字不出现', false, String(e).slice(0, 220));
  }

  // ===== S2-02：展开全部 =====
  try {
    await T.collapseToggle(page).click();
    await T.sleep(400);
    const cnt = await T.cards(page).count();
    const toggleText = ((await T.collapseToggle(page).textContent()) ?? '').trim();
    const text = await T.bodyText(page);
    rec.record(
      `S2-02 展开正常（卡=${cnt} 按钮=${toggleText} 含禁词=${text.includes(BANNED)}）`,
      cnt === 5 && toggleText === '收起' && !text.includes(BANNED),
    );
    await T.shot(page, 's2-02-expanded.png');
  } catch (e) {
    rec.record('S2-02 展开全部正常', false, String(e).slice(0, 220));
  }

  // ===== S2-03：收起 =====
  try {
    await T.collapseToggle(page).click();
    await T.sleep(400);
    const cnt = await T.cards(page).count();
    const toggleText = ((await T.collapseToggle(page).textContent()) ?? '').trim();
    const firstCardText = (await T.cardByIndex(page, 0).textContent()) ?? '';
    const topActive = firstCardText.includes('R6配置03');
    rec.record(
      `S2-03 收起正常（卡=${cnt} 按钮=${toggleText} 置顶保持=${topActive}）`,
      cnt === 3 && toggleText === '展开全部（共 5 份）' && topActive,
    );
  } catch (e) {
    rec.record('S2-03 收起正常', false, String(e).slice(0, 220));
  }

  // ===== S2-04：恰 3 份无折叠按钮 =====
  try {
    await T.seedManyProfiles(page, 3, { activeIdx: 0 });
    await T.reloadAndWait(page);
    const cnt = await T.collapseToggle(page).count();
    const cardsCnt = await T.cards(page).count();
    rec.record(`S2-04 恰 3 份无折叠按钮（toggle=${cnt} 卡=${cardsCnt}）`, cnt === 0 && cardsCnt === 3);
  } catch (e) {
    rec.record('S2-04 恰 3 份无折叠按钮', false, String(e).slice(0, 220));
  }

  // ===== S2-05：4 份边界往返 =====
  try {
    await T.seedManyProfiles(page, 4, { activeIdx: 0 });
    await T.reloadAndWait(page);
    const t0 = ((await T.collapseToggle(page).textContent()) ?? '').trim();
    await T.collapseToggle(page).click();
    await T.sleep(400);
    const cntOpen = await T.cards(page).count();
    const tOpen = ((await T.collapseToggle(page).textContent()) ?? '').trim();
    await T.collapseToggle(page).click();
    await T.sleep(400);
    const cntClosed = await T.cards(page).count();
    const tClosed = ((await T.collapseToggle(page).textContent()) ?? '').trim();
    const text = await T.bodyText(page);
    rec.record(
      `S2-05 4 份往返（${t0}→${tOpen}→${tClosed} 卡 ${cntClosed}→${cntOpen}→${cntClosed} 含禁词=${text.includes(BANNED)}）`,
      t0 === '展开全部（共 4 份）' && tOpen === '收起' && tClosed === '展开全部（共 4 份）' && cntOpen === 4 && cntClosed === 3 && !text.includes(BANNED),
    );
  } catch (e) {
    rec.record('S2-05 4 份边界往返正常', false, String(e).slice(0, 220));
  }
} catch (e) {
  rec.record('S5 套件整体前置', false, String(e).slice(0, 220));
} finally {
  await ctx?.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
