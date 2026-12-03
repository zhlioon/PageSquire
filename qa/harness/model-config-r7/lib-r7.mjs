// r7 修复轮 QA 公共库（缺陷一：滚动落点新口径；缺陷二：删除确认改确认层弹层）。
// 复用 model-config-r6/lib-r6.mjs（其再复用 r4）；差异：
//  - 截图与 results.json 统一落 qa/harness/model-config-r7/shots/
//  - profile 独立目录 qa/tmp/r7-profile-<suite>，每次启动强制重建
//  - R7 新增 helper：
//      landingProbe          A 组落点快照（顶栏底 / 配置名称 label / input / 表单上方提示行 / 滚动 / 焦点）
//      assertLandingProblems A 组落点判定（label.top ≥ max(50,顶栏底)−1 且 bottom ≤ vh；notice 同口径；聚焦名称框）
//      DELETE_LAYER_*        删除确认弹层定位（修复实现 testid 未定，多候选预写，执行期只准微调定位器）
//      deleteLayerInfo       弹层信息快照（标题/全文/按钮列表/内容盒 rect）
//      deleteLayerFocusInfo  焦点是否落在弹层「取消」按钮
//      seedMany / setupSuite 种档（sync 开关感知）与常规前置
//      cardHealth            B7 卡片健康启发式（一字一行 / 按钮出卡片 / 横向溢出）
// 断言纪律：判定口径以本库实现为准，执行期不得修改断言预期；实现文案与规格不一致列为差异点。
import * as R4 from '../model-config-r4/lib-r4.mjs';
import * as R5 from '../model-config-r5/lib-r5.mjs';
import * as R6 from '../model-config-r6/lib-r6.mjs';
import fs from 'node:fs';
import path from 'node:path';

export { fs, path };

export const ROOT = R4.ROOT;
export const DIST = path.join(ROOT, process.env.PS_DIST || 'dist');
export const SHOTS = path.join(ROOT, 'qa', 'harness', 'model-config-r7', 'shots');
// lib.mjs makeRecorder 先写 qa/harness/shots 再由本库 makeRecorder 移动，保证目录存在
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.join(ROOT, 'qa', 'harness', 'shots'), { recursive: true });

export const sleep = R4.sleep;
export const L = R4.L;

// ===== r4/r5/r6 工具显式复用（避免路径常量命名冲突）=====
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
export const firstVisible = R4.firstVisible;
export const savebarReceipt = R4.savebarReceipt;
export const clickSaveAndWait = R5.clickSaveAndWait;
export const cards = R6.cards;
export const cardByIndex = R6.cardByIndex;
export const cardBtn = R6.cardBtn;
export const addBtn = R6.addBtn;
export const saveBtn = R6.saveBtn;
export const collapseToggle = R6.collapseToggle;
export const discardLayer = R6.discardLayer;
export const discardCancel = R6.discardCancel;
export const discardConfirmBtn = R6.discardConfirmBtn;
export const bodyText = R6.bodyText;
export const scrollProbe = R6.scrollProbe;
export const isReduced = R6.isReduced;
export const expectFormOutside = R6.expectFormOutside;
export const startScrollSampler = R6.startScrollSampler;
export const readScrollSamples = R6.readScrollSamples;
export const analyzeSamples = R6.analyzeSamples;
export const setNativeValue = R6.setNativeValue;
export const scrollFormIntoViewOffset = R6.scrollFormIntoViewOffset;
export const expandAll = R6.expandAll;

/** 独立 profile 启动（suite 隔离；fresh 重建由 r4 launch 承担） */
export async function launchR7({ suite = 'default', width = 1280, height = 900, headless = true, extraArgs = [] } = {}) {
  process.env.PS_QA_PROFILE = path.join(ROOT, 'qa', 'tmp', `r7-profile-${suite}`);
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

// ===== 场景 seed =====

/** 批量种档案：n 份 R7配置01..n；activeIdx=-1 无使用中；sync=true 走 chrome.storage.sync（meta.sync=true） */
export async function seedMany(ctrl, n, { activeIdx = 0, sync = false, baseUrl = 'http://127.0.0.1:9/v1' } = {}) {
  const profiles = Array.from({ length: n }, (_, i) => ({
    id: `r7-p${String(i + 1).padStart(2, '0')}`,
    name: `R7配置${String(i + 1).padStart(2, '0')}`,
    provider: '自定义',
    protocol: 'chat-completions',
    baseUrl,
    apiKey: 'sk-qa-r7',
    model: `m-${i + 1}`,
  }));
  await R4.clearModelStorage(ctrl);
  await R4.seedWizardDone(ctrl);
  const meta = activeIdx >= 0 ? { activeId: profiles[activeIdx].id } : {};
  if (sync) await R4.seedProfilesSync(ctrl, profiles, meta);
  else await R4.seedProfiles(ctrl, profiles, meta);
  return profiles;
}

/** 等待文档可滚动（r7 构建实测：reloadAndWait 等到表单元素时页面仍可能是骨架态 docH≈vh，主内容稍后渲染完；
 *  冷启动偶发慢渲染可长达 8s+，故超时 15s；超时不抛错，由调用方前置校验兜底） */
export async function waitDocScrollable(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await page.evaluate(() =>
      document.documentElement.scrollHeight > window.innerHeight + 50 &&
      document.querySelectorAll('.field-group').length >= 3,
    ).catch(() => false);
    if (ok || Date.now() > deadline) return ok;
    await sleep(200);
  }
}

/** 滚动 window 到目标位置（骨架态自愈：未达标则等待重滚，最多 timeoutMs） */
export async function scrollWindowTo(page, top, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let y = -1;
  for (;;) {
    await page.evaluate((t) => window.scrollTo({ top: t, behavior: 'auto' }), top);
    await sleep(250);
    y = await page.evaluate(() => window.scrollY);
    if (Math.abs(y - top) <= 2 || Date.now() > deadline) return y;
    await waitDocScrollable(page, 3000);
  }
}

/** 常规前置：启动 → 跳过向导 → 种 n 份 → reload 等表单就绪 + 文档渲染完；返回 { ctx, extId, page, profiles } */
export async function setupSuite({ recorder, suite, width = 1280, height = 900, extraArgs = [], n = 5, activeIdx = 0, sync = false, baseUrl } = {}) {
  const ctx = await launchR7({ suite, width, height, extraArgs });
  const extId = await getExtId(ctx);
  const page = await openOptions(ctx, extId);
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    await page.getByTestId('btn-wizard-finish').click();
  } catch { /* 已完成向导则直接落地 */ }
  const profiles = await seedMany(page, n, { activeIdx, sync, baseUrl });
  await reloadAndWait(page);
  // 骨架态防护：等主内容渲染出滚动空间；偶发慢渲染超时时重载重试一次，仍失败如实抛错
  if (!(await waitDocScrollable(page))) {
    await reloadAndWait(page);
    if (!(await waitDocScrollable(page))) {
      await ctx.close().catch(() => {});
      throw new Error('setupSuite 前置失败：页面主内容 15s×2 未渲染为可滚动文档（疑似向导残留或渲染阻塞）');
    }
  }
  await sleep(500); // 页面水合余量，防后续交互点击落空
  return { ctx, extId, page, profiles };
}

// ===== A 组落点断言核心 =====

/**
 * A 组落点快照（一次 evaluate）：
 *  - barBottom：吸顶顶栏（.opt-topbar）实际底边（规格基准 50px；窄窗若被撑高以实测为准）
 *  - label：目标 field-group 的标签（缺省 label.form-label[for="setting-modelName"]）
 *  - input：目标字段（缺省 #setting-modelName）
 *  - notice：目标 field-group 前面最近的 p[role="status"]（modelNotice 渲染处，添加场景存在）
 *  - y/vh/vw：scrollY、视口高宽；activeId/activeTestid：activeElement
 *  0.4.4：新建态首字段为厂家／套餐下拉，添加落点用例传 targetId='model-preset'
 */
export function landingProbe(page, targetId = 'setting-modelName') {
  return page.evaluate((tid) => {
    const input = document.getElementById(tid);
    const label = document.querySelector(`label.form-label[for="${tid}"]`);
    const bar = document.querySelector('.opt-topbar');
    const group = input ? input.closest('.field-group') : null;
    let notice = document.querySelector('[data-testid="model-notice"]');
    if (!notice && group) {
      let s = group.previousElementSibling;
      while (s && !(s.tagName === 'P' && s.getAttribute('role') === 'status')) s = s.previousElementSibling;
      notice = s;
    }
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
    };
    const ae = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return {
      y: window.scrollY,
      vh: window.innerHeight,
      vw: window.innerWidth,
      docW: document.documentElement.scrollWidth,
      barBottom: bar ? bar.getBoundingClientRect().bottom : 0,
      label: rectOf(label),
      input: rectOf(input),
      notice: rectOf(notice),
      noticeText: notice ? (notice.textContent ?? '').trim() : '',
      activeId: ae ? ae.id : '',
      activeTestid: ae ? ae.getAttribute('data-testid') : '',
    };
  }, targetId);
}

/**
 * A 组落点判定：返回问题列表（空数组 = 通过）。
 * 口径：label 与 input 完整可见 = top ≥ max(50, barBottom)−1（不被顶栏遮挡）且 bottom ≤ vh；
 * withNotice 时 notice 同口径且文本非空；聚焦 = activeElement 是目标字段。
 * 0.4.4：targetId 缺省 'setting-modelName'（编辑态）；添加落点传 'model-preset'。
 */
export function assertLandingProblems(st, { withNotice = false, targetId = 'setting-modelName' } = {}) {
  const p = [];
  const floor = Math.max(50, st.barBottom) - 1;
  if (!st.label) p.push('目标字段标签不在 DOM');
  else {
    if (st.label.top < floor) p.push(`label.top=${st.label.top.toFixed(1)} < 顶栏底(${floor.toFixed(1)})——被顶栏遮挡`);
    if (st.label.bottom > st.vh) p.push(`label.bottom=${st.label.bottom.toFixed(1)} > vh=${st.vh}`);
  }
  if (!st.input) p.push(`#${targetId} 不在 DOM`);
  else {
    if (st.input.top < floor) p.push(`input.top=${st.input.top.toFixed(1)} < 顶栏底(${floor.toFixed(1)})`);
    if (st.input.bottom > st.vh) p.push(`input.bottom=${st.input.bottom.toFixed(1)} > vh=${st.vh}`);
  }
  if (withNotice) {
    if (!st.notice) p.push('表单上方提示行（modelNotice）不存在');
    else {
      if (st.notice.top < floor) p.push(`notice.top=${st.notice.top.toFixed(1)} < 顶栏底(${floor.toFixed(1)})`);
      if (st.notice.bottom > st.vh) p.push(`notice.bottom=${st.notice.bottom.toFixed(1)} > vh=${st.vh}`);
      if (!st.noticeText) p.push('提示行文本为空');
    }
  }
  if (st.activeId !== targetId) p.push(`activeElement=${st.activeId || st.activeTestid || '(none)'} ≠ ${targetId}`);
  return p;
}

/** A 组断言 + 记录一体（返回 probe 快照） */
export async function assertLanding(rec, id, page, { withNotice = false, targetId = 'setting-modelName' } = {}) {
  const st = await landingProbe(page, targetId);
  const problems = assertLandingProblems(st, { withNotice, targetId });
  const fmt = (r) => (r ? r.top.toFixed(0) : 'n/a');
  rec.record(
    `${id} 落点（label.top=${fmt(st.label)} input.top=${fmt(st.input)} notice.top=${fmt(st.notice)} 顶栏底=${st.barBottom.toFixed(0)} y=${st.y} active=${st.activeId || st.activeTestid}）`,
    problems.length === 0,
    problems.join('; '),
  );
  return st;
}

// ===== B 组删除确认弹层 =====

/**
 * 删除确认弹层定位器（修复实现的 testid/class 未定，多候选预写）。
 * 执行期允许按实际 DOM 增删候选选择器，不得修改断言预期。
 * 候选兜底：'.confirm-overlay' 排除丢弃确认层（data-testid="discard-confirm"）。
 */
export const DELETE_LAYER_SELECTORS = [
  '[data-testid="delete-confirm"]', // 构建实测 testid（开发自报迁移）
  '[data-testid="profile-delete-confirm-layer"]',
  '[data-testid="profile-delete-layer"]',
  '[data-testid="delete-profile-layer"]',
  '[data-testid="delete-confirm-layer"]',
  '[data-testid="profile-delete-confirm-overlay"]',
  '[role="alertdialog"]:not([aria-labelledby="discard-confirm-title"])',
  '.confirm-overlay:not([data-testid="discard-confirm"])',
];

/** 弹层信息快照（纯 evaluate，不抛错；未找到返回 null）。box = .confirm-box 或层根内容盒 */
export async function deleteLayerInfo(page) {
  return page.evaluate((sels) => {
    // 注意：confirm-overlay 为 position:fixed，offsetParent 恒为 null，可见性须按 rect+computed 判定
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    };
    let layer = null;
    for (const s of sels) {
      const el = document.querySelector(s);
      if (el && visible(el)) { layer = el; break; }
    }
    if (!layer) return null;
    const titleEl = layer.querySelector('h1, h2, h3');
    const boxEl = layer.querySelector('.confirm-box') || layer;
    const r = boxEl.getBoundingClientRect();
    const btns = [...layer.querySelectorAll('button')]
      .filter((b) => {
        const br = b.getBoundingClientRect();
        return br.width > 0 && br.height > 0 && getComputedStyle(b).display !== 'none';
      })
      .map((b) => (b.textContent ?? '').trim());
    return {
      title: titleEl ? (titleEl.textContent ?? '').trim() : '',
      text: (layer.textContent ?? '').replace(/\s+/g, ' ').trim(),
      buttons: btns,
      box: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height },
      vh: window.innerHeight,
      vw: window.innerWidth,
      scrollY: window.scrollY,
    };
  }, DELETE_LAYER_SELECTORS);
}

/** 弹层是否可见（布尔） */
export async function deleteLayerVisible(page) {
  const info = await deleteLayerInfo(page);
  return !!info;
}

/** 弹层定位器（点击用；firstVisible 多候选） */
export function deleteLayer(page) {
  return firstVisible(page, DELETE_LAYER_SELECTORS, { timeout: 2500 });
}

/** 弹层内「取消」「删除」按钮（async：deleteLayer 需 await；hasText 子串定位） */
export async function deleteLayerButtons(page) {
  const layer = await deleteLayer(page);
  return {
    layer,
    cancel: layer.locator('button', { hasText: '取消' }).first(),
    del: layer.locator('button', { hasText: '删除' }).first(),
  };
}

/** 焦点是否落在弹层「取消」按钮（不依赖未知 testid，按 accessible 文本判定） */
export async function deleteLayerFocusInfo(page) {
  return page.evaluate(() => {
    const ae = document.activeElement;
    if (!(ae instanceof HTMLElement) || ae === document.body) return { inLayer: false, text: '', testid: '', id: '' };
    const layer = ae.closest('[role="alertdialog"], .confirm-overlay, [data-testid*="delete"]');
    return {
      inLayer: !!layer,
      text: (ae.textContent ?? '').trim(),
      testid: ae.getAttribute('data-testid') ?? '',
      id: ae.id,
    };
  });
}

/**
 * B7 卡片健康启发式（对 [data-testid="profile-card"] 逐卡检查）：
 *  - 一字一行：自有文本 ≥3 字的元素，行数（rect.height/lineHeight）≥3 且 字符数/行数 < 2 → 异常
 *  - 按钮出卡片：卡内 button 横向越出卡片左右缘（±1px 容差）
 *  - overflowX：document.scrollWidth > innerWidth+1
 */
export async function cardHealth(page) {
  return page.evaluate(() => {
    const issues = [];
    const cards = [...document.querySelectorAll('[data-testid="profile-card"]')];
    const cardRects = cards.map((c) => c.getBoundingClientRect());
    cards.forEach((card, ci) => {
      const walker = document.createTreeWalker(card, NodeFilter.SHOW_ELEMENT);
      let el;
      while ((el = walker.nextNode())) {
        const own = [...el.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent)
          .join('')
          .trim();
        if (!own || own.length < 3) continue;
        const r = el.getBoundingClientRect();
        if (r.height <= 0) continue;
        const cs = getComputedStyle(el);
        const lh = parseFloat(cs.lineHeight);
        const fs = parseFloat(cs.fontSize);
        const lineH = Number.isFinite(lh) && lh > 0 ? lh : (Number.isFinite(fs) && fs > 0 ? fs * 1.7 : 20);
        const lines = Math.round(r.height / lineH);
        if (lines >= 3 && own.length / lines < 2) {
          issues.push(`卡${ci + 1}「${own.slice(0, 12)}」${lines} 行 ${(own.length / lines).toFixed(1)} 字/行`);
        }
      }
    });
    cards.forEach((card, ci) => {
      const cr = cardRects[ci];
      card.querySelectorAll('button').forEach((b) => {
        const r = b.getBoundingClientRect();
        if (r.width === 0) return;
        if (r.right > cr.right + 1 || r.left < cr.left - 1) {
          issues.push(`卡${ci + 1}按钮「${(b.textContent ?? '').trim()}」出卡片（btn.right=${r.right.toFixed(0)} card.right=${cr.right.toFixed(0)}）`);
        }
      });
    });
    return {
      issues: issues.slice(0, 10),
      cardCount: cards.length,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
}

/** 表单上方提示行文本（p[role="status"] 简版读取；B5 删除后提示断言用） */
export async function modelNoticeText(page) {
  return page.evaluate(() => {
    const ps = [...document.querySelectorAll('p[role="status"]')].map((p) => (p.textContent ?? '').trim()).filter(Boolean);
    return ps.join(' | ');
  });
}
