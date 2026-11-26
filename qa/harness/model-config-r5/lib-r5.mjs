// 保存冲突修复轮（R5）QA 公共库。
// 在 model-config-r4/lib-r4.mjs 基础上复用（export * 全量转出），并覆盖/新增：
//  - SHOTS / PROFILE_DEFAULT / shot / shotViewport / makeRecorder：证据统一落 model-config-r5/shots/，
//    profile 默认 qa/tmp/r5-profile-r5（每次启动强制重建）
//  - launchR5：独立 profile 启动（不依赖 r4 的 profile 目录）
//  - writeProfileField：直接改写存储中某配置字段（B 场景「制造真冲突」核心 helper，
//    域感知：meta.sync=true 改 chrome.storage.sync 的 ps.modelProfile.<id>，否则改 local 数组）
//  - clickSaveAndWait：点保存并轮询回执直至出现成功/失败文本（保存中 .status 先清空，可区分旧回执）
//  - DECO_RE / hasDeco：回执装饰符号（✓/✗）断言（D 组；验证角标「✓ 已验证」属于保留项，
//    该断言仅用于保存条回执，不用于 chip）
// 断言纪律：回执匹配一律纯文字（r3/r4 旧断言的「✓ 已保存」类前缀匹配已随符号移除失效）。
import { chromium } from 'playwright-core';
import * as R4 from '../model-config-r4/lib-r4.mjs';

export * from '../model-config-r4/lib-r4.mjs';

export const { fs, path, L } = R4;
export const ROOT = R4.ROOT;
export const DIST = R4.DIST;
export const SHOTS = path.join(ROOT, 'qa', 'harness', 'model-config-r5', 'shots');
export const PROFILE_DEFAULT = path.join(ROOT, 'qa', 'tmp', 'r5-profile-r5');

fs.mkdirSync(SHOTS, { recursive: true });

export const sleep = R4.sleep;

/** 独立 profile 启动 Edge（launchR4 同款参数；r5 专属 profile 目录，fresh 强制重建） */
export async function launchR5({ width = 1280, height = 900, headless = true, fresh = true, extraArgs = [] } = {}) {
  const profile = process.env.PS_QA_PROFILE || PROFILE_DEFAULT;
  if (fresh && fs.existsSync(profile)) {
    fs.rmSync(profile, { recursive: true, force: true });
  }
  fs.mkdirSync(profile, { recursive: true });
  return chromium.launchPersistentContext(profile, {
    channel: 'msedge',
    headless,
    viewport: { width, height },
    args: [
      `--disable-extensions-except=${DIST}`,
      `--load-extension=${DIST}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-popup-blocking',
      '--lang=zh-CN',
      ...extraArgs,
    ],
  });
}

export function shot(page, name) {
  return page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
}

export function shotViewport(page, name) {
  return page.screenshot({ path: path.join(SHOTS, name) });
}

/** 结果记录器（同 r4，落 r5 shots 目录） */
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

// ===== 回执符号断言（D 组）=====

/** 保存条回执中不得出现的装饰前缀字符（验证角标「✓ 已验证」为保留项，不适用本断言） */
export const DECO_RE = /[✓✗]/;
export const hasDeco = (text) => DECO_RE.test(text ?? '');

/**
 * 点保存并轮询保存条回执直至出现成功/失败文本。
 * 保存中（phase='saving'）回执区先清空，因此读到空文本继续等，不会误把上一次旧回执当结果。
 * 返回最终回执文本（可能为空串=超时未出回执）。
 */
export async function clickSaveAndWait(page, { timeoutMs = 16000 } = {}) {
  await page.getByTestId('btn-save').click();
  const deadline = Date.now() + timeoutMs;
  let text = '';
  while (Date.now() < deadline) {
    text = await R4.savebarReceipt(page);
    if (/已保存|保存失败/.test(text)) {
      await sleep(150); // 稳帧
      return text;
    }
    await sleep(300);
  }
  return text;
}

/** 保存条结果元素的结构信息（class 与 computed color；D2 失败红色样式断言） */
export async function savebarStatusStyle(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.settings-savebar .status');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { className: el.className, color: cs.color, text: (el.textContent ?? '').trim() };
  });
}

// ===== B 场景核心：直接改写存储制造真冲突（域感知）=====

/**
 * 直接改写存储中某配置的一个字段（模拟其他设备修改）。
 * meta.sync=true → chrome.storage.sync 的 ps.modelProfile.<id>；否则 local 数组内该配置。
 * 返回 { area, before, after } 证据。
 */
export async function writeProfileField(ctrl, id, field, value) {
  return ctrl.evaluate(async ({ id, field, value }) => {
    const meta = (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {};
    if (meta.sync) {
      const key = 'ps.modelProfile.' + id;
      const cur = (await chrome.storage.sync.get(key))[key];
      if (!cur) throw new Error('writeProfileField: sync 域未找到配置 ' + id);
      const before = cur[field];
      cur[field] = value;
      await chrome.storage.sync.set({ [key]: cur });
      return { area: 'sync', before, after: value };
    }
    const arr = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
    const i = arr.findIndex((p) => p.id === id);
    if (i < 0) throw new Error('writeProfileField: local 域未找到配置 ' + id);
    const before = arr[i][field];
    arr[i] = { ...arr[i], [field]: value };
    await chrome.storage.local.set({ 'ps.modelProfiles.local': arr });
    return { area: 'local', before, after: value };
  }, { id, field, value });
}

/** 读 ps.settings（A2/A3 noteDir 等落盘断言用） */
export async function readSettings(ctrl) {
  return ctrl.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {});
}

// ===== 向导跳过前置（同 r4 t2 语义；集中一处防各脚本漂移）=====

/** 打开设置页并完成向导跳过（若出现向导），等待常规页表单控件出现 */
export async function openOptionsPastWizard(ctx, extId) {
  const page = await R4.openOptions(ctx, extId);
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    await page.getByTestId('btn-wizard-finish').click();
  } catch { /* 已完成向导则直接落地 */ }
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
  await sleep(400);
  return page;
}

/** 新建态填表并保存一份配置（返回保存后回执文本）；name 缺省时留空（走模型名回退） */
export async function saveNewProfile(page, { name, model, url, key = 'sk-qa-r5', waitMs = 1200 }) {
  await page.getByTestId('llm-base-url').fill(url);
  await R4.modelInput(page).fill(model);
  await page.getByTestId('llm-api-key').fill(key);
  if (name !== undefined) await R4.nameInput(page).fill(name);
  return clickSaveAndWait(page, { timeoutMs: 16000 }).then(async (t) => {
    await sleep(waitMs - 150 > 0 ? waitMs - 150 : 0);
    return t;
  });
}

/** 同步开关（AI 模型分类内「通过浏览器同步模型配置」checkbox；该分类首个 checkbox） */
export function syncToggle(page) {
  return page.getByRole('checkbox').first();
}

/** 保存条回执便捷断言数据：文本 + 是否含装饰符号 */
export async function receiptAudit(page) {
  const t = await R4.savebarReceipt(page);
  return { text: t, deco: hasDeco(t) };
}
