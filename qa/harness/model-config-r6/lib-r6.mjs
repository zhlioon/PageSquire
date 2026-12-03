// 交互微调轮（R6）QA 公共库。
// 复用 model-config-r4/lib-r4.mjs（launchR4/openOptions/seedProfiles/seedWizardDone/
// readModelState/profileCard/cardAction/startLlmMock 等），差异：
//  - 截图与 results.json 统一落 qa/harness/model-config-r6/shots/
//  - profile 独立目录 qa/tmp/r6-profile-<suite>，每次启动强制重建
//  - R6 新增 helper：
//      scrollProbe        视口/滚动/焦点三合一快照（S1 双口径断言核心）
//      startScrollSampler/readScrollSamples 页面内 scrollY 采样序列（S1-09/10 瞬时 vs 平滑）
//      expectFormOutside / expectFormInViewport   几何前置与结果断言
//      setNativeValue     原生 setter 注入表单值（制造 dirty 不滚动不聚焦）
//      seedManyProfiles   批量种档案（S1 几何前提 14 份 / S2 折叠 3~5 份 / S1-15 上限 20 份）
//      isReduced          prefers-reduced-motion 状态读取
import * as R4 from '../model-config-r4/lib-r4.mjs';
import fs from 'node:fs';
import path from 'node:path';

export { fs, path };

export const ROOT = R4.ROOT;
export const DIST = path.join(ROOT, process.env.PS_DIST || 'dist');
export const SHOTS = path.join(ROOT, 'qa', 'harness', 'model-config-r6', 'shots');
// lib.mjs makeRecorder 先写 qa/harness/shots 再由本库 makeRecorder 移动，保证目录存在
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.join(ROOT, 'qa', 'harness', 'shots'), { recursive: true });

export const sleep = R4.sleep;
export const L = R4.L;

// ===== r4 工具显式复用（避开 SHOTS/PROFILE_DEFAULT 等路径常量的命名冲突）=====
export const getExtId = R4.getExtId;
export const openOptions = R4.openOptions;
export const clearModelStorage = R4.clearModelStorage;
export const seedProfiles = R4.seedProfiles;
export const seedProfilesSync = R4.seedProfilesSync;
export const seedWizardDone = R4.seedWizardDone;
export const readModelState = R4.readModelState;
export const reloadAndWait = R4.reloadAndWait;
export const nameInput = R4.nameInput;
export const profileCard = R4.profileCard;
export const cardAction = R4.cardAction;
export const modelInput = R4.modelInput;
export const startLlmMock = R4.startLlmMock;

/** 独立 profile 启动（suite 隔离；fresh 重建由 r4 launch 承担） */
export async function launchR6({ suite = 'default', width = 1280, height = 900, headless = true, extraArgs = [] } = {}) {
  process.env.PS_QA_PROFILE = path.join(ROOT, 'qa', 'tmp', `r6-profile-${suite}`);
  return R4.launchR4({ width, height, headless, extraArgs });
}

export function shot(page, name) {
  return page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
}

export function shotViewport(page, name) {
  return page.screenshot({ path: path.join(SHOTS, name) });
}

export function makeRecorder(name) {
  const inner = L.makeRecorder(name);
  return {
    record: (id, pass, detail) => inner.record(id, pass, detail),
    finish: () => {
      const ok = inner.finish();
      const src = path.join(L.SHOTS, `${name}-results.json`);
      try {
        if (fs.existsSync(src)) fs.renameSync(src, path.join(SHOTS, `${name}-results.json`));
      } catch { /* 移动失败不影响退出码 */ }
      return ok;
    },
  };
}

// ===== R6 定位辅助 =====

export const cards = (page) => page.locator('[data-testid="profile-card"]');
export const cardByIndex = (page, i) => cards(page).nth(i);
export const cardBtn = (card, testid) => card.locator(`[data-testid="${testid}"]`).first();
export const addBtn = (page) => page.getByRole('button', { name: /添加模型配置/ });
export const saveBtn = (page) => page.getByTestId('btn-save');
export const collapseToggle = (page) => page.locator('[data-testid="btn-profile-toggle"]');
export const discardLayer = (page) => page.locator('[data-testid="discard-confirm"]');
export const discardCancel = (page) => page.locator('[data-testid="btn-discard-cancel"]');
export const discardConfirmBtn = (page) => page.locator('[data-testid="btn-discard-confirm"]');
export const formNote = (page) => page.locator('[data-testid="form-mode-note"]');
export const emptyHint = (page) => page.locator('[data-testid="profile-empty"]');
export const bodyText = (page) => page.evaluate(() => document.body.innerText);

// ===== 滚动/聚焦断言核心 =====

/** 视口/滚动/焦点快照：目标元素 rect + window.scrollY + activeElement。
 *  0.4.4：新建态不渲染 #setting-modelName（首字段为 #model-preset），落点类用例传
 *  targetId='model-preset'；缺省行为不变（编辑态配置名称） */
export function scrollProbe(page, targetId = 'setting-modelName') {
  return page.evaluate((tid) => {
    const el = document.getElementById(tid);
    const r = el ? el.getBoundingClientRect() : null;
    const ae = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return {
      y: window.scrollY,
      vh: window.innerHeight,
      vw: window.innerWidth,
      docH: document.documentElement.scrollHeight,
      rect: r ? { top: r.top, bottom: r.bottom, height: r.height } : null,
      activeId: ae ? ae.id : '',
      activeTestid: ae ? ae.getAttribute('data-testid') : '',
    };
  }, targetId);
}

export async function isReduced(page) {
  return page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

/** 几何前置：目标元素应在视口外（否则几何前提不成立，前置失败如实暴露） */
export async function expectFormOutside(page, targetId = 'setting-modelName') {
  const st = await scrollProbe(page, targetId);
  if (!st.rect) {
    throw new Error(`前置失败：#${targetId} 不在 DOM（y=${st.y} vh=${st.vh} docH=${st.docH}）`);
  }
  if (!(st.rect.top >= st.vh || st.rect.bottom <= 0)) {
    throw new Error(`前置失败：#${targetId} 应在视口外（rect.top=${st.rect.top} vh=${st.vh} y=${st.y}）`);
  }
  return st;
}

/** 结果断言辅助：目标元素已滚入视口（-2px 容差吸收顶对齐亚像素误差） */
export async function expectFormInViewport(page, targetId = 'setting-modelName') {
  const st = await scrollProbe(page, targetId);
  if (!st.rect || !(st.rect.top >= -2 && st.rect.top < st.vh)) {
    throw new Error(`表单未滚入视口（rect.top=${st.rect?.top} y=${st.y}）`);
  }
  return st;
}

/** 页面内 scrollY 采样器：点击前启动，同步返回，采样在页面事件循环内持续 d ms */
export async function startScrollSampler(page, durationMs = 1600, intervalMs = 50) {
  await page.evaluate(({ d, i }) => {
    window.__r6samples = [];
    const t0 = performance.now();
    const iv = setInterval(() => {
      window.__r6samples.push(Math.round(window.scrollY));
      if (performance.now() - t0 > d) clearInterval(iv);
    }, i);
  }, { d: durationMs, i: intervalMs });
}

export async function readScrollSamples(page) {
  return page.evaluate(() => (Array.isArray(window.__r6samples) ? window.__r6samples : []));
}

/**
 * 采样序列分析：返回 { y0, yEnd, moved, intermediate }。
 *  - y0 起点、yEnd 终值（末 3 个样本中位数，容忍末尾抖动）
 *  - intermediate：显著中间值个数（严格介于 y0/yEnd 之间且距两端 >2px）——smooth>0，瞬时=0
 */
export function analyzeSamples(samples) {
  const s = samples.filter((v) => Number.isFinite(v));
  if (!s.length) return { y0: null, yEnd: null, moved: false, intermediate: 0 };
  const y0 = s[0];
  const tail = s.slice(-3).sort((a, b) => a - b);
  const yEnd = tail[Math.floor(tail.length / 2)];
  const lo = Math.min(y0, yEnd), hi = Math.max(y0, yEnd);
  const intermediate = s.filter((v) => v > lo + 2 && v < hi - 2).length;
  return { y0, yEnd, moved: Math.abs(yEnd - y0) > 2, intermediate };
}

/**
 * 原生 setter 注入表单值（React 受控 input）：
 * 制造未保存修改（dirty）而不产生滚动与焦点变化（Playwright fill 会 focus + 滚动，污染基线）。
 */
export async function setNativeValue(page, selector, value) {
  await page.evaluate(({ sel, v }) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error('setNativeValue 未找到元素：' + sel);
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, { sel: selector, v: value });
}

/** 手动滚动使目标字段完全可见且不顶对齐（S1-08/S1-11~14 基线）。
 *  0.4.4：新建态首字段为 #model-preset，落点类基线传 targetId='model-preset' */
export async function scrollFormIntoViewOffset(page, offset = 150, targetId = 'setting-modelName') {
  await page.evaluate(({ off, tid }) => {
    const el = document.getElementById(tid);
    if (!el) throw new Error('scrollFormIntoViewOffset 未找到 #' + tid);
    el.scrollIntoView({ block: 'start', behavior: 'auto' });
    window.scrollBy(0, -off);
  }, { off: offset, tid: targetId });
  await sleep(300);
}

// ===== 场景 seed =====

/** 批量种档案：n 份 R6配置01..n；activeIdx=-1 表示无使用中 */
export async function seedManyProfiles(ctrl, n, { activeIdx = 0, baseUrl = 'http://127.0.0.1:9/v1' } = {}) {
  const profiles = Array.from({ length: n }, (_, i) => ({
    id: `r6-p${String(i + 1).padStart(2, '0')}`,
    name: `R6配置${String(i + 1).padStart(2, '0')}`,
    provider: '自定义',
    protocol: 'chat-completions',
    baseUrl,
    apiKey: 'sk-qa-r6',
    model: `m-${i + 1}`,
  }));
  await R4.clearModelStorage(ctrl);
  await R4.seedWizardDone(ctrl);
  await R4.seedProfiles(ctrl, profiles, activeIdx >= 0 ? { activeId: profiles[activeIdx].id } : {});
  return profiles;
}

/** 常规前置：启动 → 跳过向导 → 种 n 份 → reload 等表单就绪；返回 { ctx, extId, page, profiles } */
export async function setupSuite({ recorder, suite, width = 1280, height = 900, extraArgs = [], n = 5, activeIdx = 0, baseUrl } = {}) {
  const ctx = await launchR6({ suite, width, height, extraArgs });
  const extId = await getExtId(ctx);
  const page = await openOptions(ctx, extId);
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    await page.getByTestId('btn-wizard-finish').click();
  } catch { /* 已完成向导则直接落地 */ }
  const profiles = await seedManyProfiles(page, n, { activeIdx, baseUrl });
  await reloadAndWait(page);
  await sleep(500); // 页面水合余量，防后续交互点击落空
  return { ctx, extId, page, profiles };
}

/** 展开全部（存在折叠按钮时）；返回按钮文本。点击后校验卡数增长，未增长重试（页面水合时序保护） */
export async function expandAll(page) {
  const toggle = collapseToggle(page);
  let cnt = await toggle.count();
  if (cnt === 0) {
    await sleep(500);
    cnt = await toggle.count();
    if (cnt === 0) return null;
  }
  const before = ((await toggle.textContent()) ?? '').trim();
  const beforeCards = await cards(page).count();
  for (let attempt = 0; attempt < 3; attempt++) {
    await toggle.click();
    for (let i = 0; i < 6; i++) {
      await sleep(300);
      if ((await cards(page).count()) > beforeCards) return before;
    }
  }
  return before;
}
