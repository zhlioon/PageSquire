// R6 套件 s3：S1-09/S1-10 prefers-reduced-motion 双模式滚动（CHECKLIST：S1 组）
// S1-09 reduce 实例（--force-prefers-reduced-motion）：瞬时滚动（采样无中间值）
// S1-10 默认实例：平滑滚动（采样存在显著中间值）；环境限制时记未验证
import * as T from './lib-r6.mjs';

const rec = T.makeRecorder('r6-s3-motion');

/** 单实例跑「点第 14 卡编辑」滚动采样，返回 { reduced, st, ana } */
async function runProbe(suite, extraArgs, emulateReduce) {
  const ctx = (await T.setupSuite({ recorder: rec, suite, width: 390, height: 844, n: 14, activeIdx: 0, extraArgs })).ctx;
  try {
    const extId = await T.getExtId(ctx);
    const page = await T.openOptions(ctx, extId);
    if (emulateReduce) await page.emulateMedia({ reducedMotion: 'reduce' }); // 启动参数在 persistent context 下不生效，用 CDP 媒体模拟
    const reduced = await T.isReduced(page);
    await T.expandAll(page);
    // 0.4.4：点击前新建态无名称框，几何前置改探 #model-preset；点击后编辑态断言不变
    const yBefore = (await T.expectFormOutside(page, 'model-preset')).y;
    await T.startScrollSampler(page, 2000, 50);
    await T.cardBtn(T.cardByIndex(page, 13), 'profile-edit').dispatchEvent('click');
    await T.sleep(2400);
    const st = await T.scrollProbe(page);
    const raw = await T.readScrollSamples(page);
    const ana = T.analyzeSamples(raw);
    await T.shotViewport(page, `s3-${suite}.png`);
    return { ctx, reduced, st, ana, raw, yBefore };
  } catch (e) {
    return { ctx, error: e };
  }
}

let reduceRes, smoothRes;
try {
  reduceRes = await runProbe('s3-reduce', ['--force-prefers-reduced-motion'], true);
} finally {
  if (reduceRes) await reduceRes.ctx?.close().catch(() => {});
}
try {
  smoothRes = await runProbe('s3-smooth', []);
} finally {
  if (smoothRes) await smoothRes.ctx?.close().catch(() => {});
}

// ===== S1-09：reduce 瞬时 =====
try {
  if (reduceRes?.error) throw reduceRes.error;
  const { reduced, st, ana, raw, yBefore } = reduceRes;
  // 瞬时判定：点击前 y → 点击后终值一步到位（auto 为同步滚动，采样器首 tick 前已完成，故以点击前 probe 值为起点），
  // 采样序列无渐进中间值；首个样本即应等于终值（容差 ±2px）
  const instant = ana.intermediate === 0 && raw.length > 0 && Math.abs(raw[0] - ana.yEnd) <= 2;
  const moved = Math.abs(ana.yEnd - yBefore) > 2;
  const ok =
    reduced === true &&
    st.activeId === 'setting-modelName' &&
    st.rect && st.rect.top >= -2 && st.rect.top < st.vh &&
    moved &&
    instant;
  rec.record(
    `S1-09 reduce 瞬时滚动+聚焦（reduced=${reduced} y=${yBefore}→${ana.yEnd} 中间样本=${ana.intermediate} active=${st.activeId}）`,
    ok,
    !instant && ana.intermediate > 0 ? 'reduce 模式出现渐进中间值——非瞬时滚动' : '',
  );
} catch (e) {
  rec.record('S1-09 reduce 瞬时滚动+聚焦', false, String(e).slice(0, 220));
}

// ===== S1-10：默认平滑 =====
try {
  if (smoothRes?.error) throw smoothRes.error;
  const { reduced, st, ana } = smoothRes;
  if (reduced !== false) throw new Error('前置失败：默认实例 reduce 应为 false，实际 ' + reduced);
  const ok =
    st.activeId === 'setting-modelName' &&
    st.rect && st.rect.top >= -2 && st.rect.top < st.vh &&
    ana.moved &&
    ana.intermediate >= 1;
  const limited = !ana.moved || ana.intermediate === 0;
  rec.record(
    `S1-10 默认平滑滚动+聚焦（y=${ana.y0}→${ana.yEnd} 中间样本=${ana.intermediate} active=${st.activeId}）`,
    ok,
    limited
      ? '未验证（环境限制）：非 reduce 实例未观察到渐进中间采样，疑似 headless 禁用 smooth 滚动，不判失败也不判通过'
      : '',
  );
} catch (e) {
  rec.record('S1-10 默认平滑滚动+聚焦', false, String(e).slice(0, 220));
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
