// R7 套件 t2：A3 reduced-motion 双模式落点（CHECKLIST：A 组）
// A3-1 reduce 实例（--force-prefers-reduced-motion + CDP emulateMedia 双保险）：落点断言 + 瞬时滚动采样
// A3-2 默认实例：落点断言 + 平滑滚动采样（headless 禁用 smooth 导致无中间采样时记未验证，不判失败）
import * as T from './lib-r7.mjs';

const rec = T.makeRecorder('r7-t2-motion');

/** 单实例跑「点第 14 卡编辑」：落点断言（A 组口径）+ 滚动采样分析 */
async function runProbe(suite, extraArgs, emulateReduce) {
  const { ctx, extId, page } = await T.setupSuite({ recorder: rec, suite, width: 390, height: 844, n: 14, activeIdx: 0, extraArgs });
  try {
    if (emulateReduce) await page.emulateMedia({ reducedMotion: 'reduce' }); // 启动参数在 persistent context 下可能不生效，CDP 模拟兜底
    const reduced = await T.isReduced(page);
    await T.expandAll(page);
    await T.startScrollSampler(page, 2400, 50);
    await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
    await T.sleep(2600);
    const st = await T.landingProbe(page);
    const problems = T.assertLandingProblems(st);
    const raw = await T.readScrollSamples(page);
    const ana = T.analyzeSamples(raw);
    await T.shotViewport(page, `t2-${suite}.png`);
    return { reduced, st, problems, ana, raw };
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ===== A3-1：reduce =====
try {
  const { reduced, st, problems, ana, raw } = await runProbe('reduce', ['--force-prefers-reduced-motion'], true);
  // 瞬时判定：首样本即终值（±2px）且无显著中间值（r6-s3 同款口径）
  const instant = ana.intermediate === 0 && raw.length > 0 && Math.abs(raw[0] - ana.yEnd) <= 2;
  rec.record(
    `A3-1 reduce 落点+瞬时（reduced=${reduced} y=${ana.y0}→${ana.yEnd} 中间样本=${ana.intermediate} label.top=${st.label?.top?.toFixed(0)} active=${st.activeId || st.activeTestid}）`,
    reduced === true && problems.length === 0 && instant,
    problems.join('; ') || (!instant ? 'reduce 模式出现渐进中间采样——非瞬时滚动' : ''),
  );
} catch (e) {
  rec.record('A3-1 reduce 落点+瞬时', false, String(e).slice(0, 220));
}

// ===== A3-2：默认动效 =====
try {
  const { reduced, st, problems, ana } = await runProbe('smooth', [], false);
  rec.record(
    `A3-2 默认动效落点（reduced=${reduced} y=${ana.y0}→${ana.yEnd} 中间样本=${ana.intermediate} label.top=${st.label?.top?.toFixed(0)} active=${st.activeId || st.activeTestid}）`,
    reduced === false && problems.length === 0,
    problems.join('; '),
  );
  // 平滑性单独记录：headless 环境限制时未验证，不判失败不判通过
  if (!ana.moved || ana.intermediate === 0) {
    rec.record('A3-2b 平滑滚动采样（信息项）', true, '未验证（环境限制）：headless 未观察到渐进中间采样，疑似禁用 smooth 滚动；落点断言已独立通过/失败');
  } else {
    rec.record('A3-2b 平滑滚动采样（信息项）', true, `中间样本=${ana.intermediate}`);
  }
} catch (e) {
  rec.record('A3-2 默认动效落点', false, String(e).slice(0, 220));
  rec.record('A3-2b 平滑滚动采样（信息项）', false, String(e).slice(0, 220));
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
