// R7 套件 t5：B7 390 窄窗弹层不溢出 + 背后卡片列表不被挤坏（CHECKLIST：B 组）
// 旧缺陷：inline 确认组插入卡片操作行 → 卡片挤坏（配置名消失、说明一字一行、「确认删除」挤出卡片右缘）。
// 修复后：fixed 覆盖层弹层完整在视口内；弹层打开时与关闭后卡片列表健康（无文字一字一行、按钮不出卡片、无横向溢出）。
import * as T from './lib-r7.mjs';

const rec = T.makeRecorder('r7-t5-narrow');

let ctx, extId, page;
try {
  ({ ctx, extId, page } = await T.setupSuite({ recorder: rec, suite: 't5', width: 390, height: 844, n: 5, activeIdx: 0 }));

  // 展开 5 卡（窄窗挤坏场景：旧缺陷在卡片操作行插 inline 组）
  await T.expandAll(page);
  const cnt = await T.cards(page).count();
  if (cnt !== 5) throw new Error(`前置失败：展开后应 5 张卡（实际=${cnt}）`);
  const card02 = T.profileCard(page, /R7配置02/);
  await card02.scrollIntoViewIfNeeded();
  await T.sleep(300);

  // 基线：卡片列表健康（点击删除前）
  const health0 = await T.cardHealth(page);
  rec.record(
    `B7a 前置卡片健康（卡=${health0.cardCount} 问题=${health0.issues.length} 横溢=${health0.overflowX}）`,
    health0.issues.length === 0 && !health0.overflowX,
    health0.issues.join('; '),
  );

  // 点 R7配置02「删除」→ 弹层
  const yBefore = (await T.scrollProbe(page)).y;
  await T.cardBtn(card02, 'profile-delete').dispatchEvent('click');
  await T.sleep(500);
  const info = await T.deleteLayerInfo(page);
  const yAfter = (await T.scrollProbe(page)).y;

  // 弹层完整在视口内
  const p = [];
  if (!info) p.push('删除确认弹层未出现');
  else {
    const b = info.box;
    if (b.top < -1) p.push(`box.top=${b.top.toFixed(0)} < 0`);
    if (b.bottom > info.vh + 1) p.push(`box.bottom=${b.bottom.toFixed(0)} > vh=${info.vh}`);
    if (b.left < -1) p.push(`box.left=${b.left.toFixed(0)} < 0`);
    if (b.right > info.vw + 1) p.push(`box.right=${b.right.toFixed(0)} > vw=${info.vw}`);
    if (info.title !== '删除这份模型配置？') p.push(`标题=${JSON.stringify(info.title)}（差异点）`);
    if (!info.text.includes('R7配置02')) p.push('说明未含配置名');
  }
  rec.record(
    `B7b 弹层完整不溢出（box=[${info ? [info.box.top, info.box.bottom, info.box.left, info.box.right].map((v) => v.toFixed(0)).join(',') : 'n/a'}] vw×vh=${info?.vw}×${info?.vh} Δy=${Math.abs(yAfter - yBefore)}）`,
    p.length === 0 && yAfter === yBefore,
    p.join('; '),
  );
  await T.shotViewport(page, 't5-b7-390-layer.png');

  // 弹层打开态：背后卡片健康（fixed 覆盖层不应改变文档流）
  const healthOpen = await T.cardHealth(page);
  rec.record(
    `B7c 弹层打开时卡片健康（问题=${healthOpen.issues.length} 横溢=${healthOpen.overflowX}）`,
    healthOpen.issues.length === 0 && !healthOpen.overflowX,
    healthOpen.issues.join('; '),
  );

  // Esc 关闭 → 关闭后卡片健康 + 配置名仍可见
  await page.keyboard.press('Escape');
  await T.sleep(400);
  const gone = !(await T.deleteLayerVisible(page));
  const healthClosed = await T.cardHealth(page);
  const text = await T.bodyText(page);
  rec.record(
    `B7d 关闭后卡片健康（层关=${gone} 问题=${healthClosed.issues.length} 横溢=${healthClosed.overflowX} 卡名可见=${text.includes('R7配置02')}）`,
    gone && healthClosed.issues.length === 0 && !healthClosed.overflowX && text.includes('R7配置02'),
    healthClosed.issues.join('; '),
  );
  await T.shot(page, 't5-b7-390-cards-after.png');
} catch (e) {
  rec.record('B7 390 窄窗弹层与卡片健康', false, String(e).slice(0, 220));
  rec.record('B7a 前置卡片健康', false, String(e).slice(0, 220));
  rec.record('B7b 弹层完整不溢出', false, String(e).slice(0, 220));
  rec.record('B7c 弹层打开时卡片健康', false, String(e).slice(0, 220));
  rec.record('B7d 关闭后卡片健康', false, String(e).slice(0, 220));
} finally {
  await ctx?.close().catch(() => {});
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
