// 模型微调轮（R4）QA 公共库。
// 与 lib-r3.mjs 的差异：
//  - 截图与 results.json 统一落 qa/harness/model-config-r4/shots/
//  - profile 默认 qa/tmp/r4-profile-r4，每次启动强制重建（隔离 profile 每轮新建）
//  - 新增 r4 helper：
//      readModelState：读档案存储（local + sync 合并 + meta）
//      probeComboOption：候选内红字/加粗高亮标记探测（F1-01 断言核心）
//      optStyles：候选项 computed style（底色/outline，F1-05）
//      saveResultText：保存回执文本读取（F2-08）
//  - N1 固定顺序基准沿用（REG-10 抽验）
// 注意：候选下拉/卡片/浮窗入口 DOM 沿用 R3 实现；定位器一律多候选尝试，
// 执行时可按实际 DOM 微调定位器，但不得修改断言预期。
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import * as L from '../lib.mjs';

export { fs, path };

export const ROOT = L.ROOT;
export const DIST = path.join(ROOT, process.env.PS_DIST || 'dist');
export const SHOTS = path.join(ROOT, 'qa', 'harness', 'model-config-r4', 'shots');
export const PROFILE_DEFAULT = path.join(ROOT, 'qa', 'tmp', 'r4-profile-r4');

fs.mkdirSync(SHOTS, { recursive: true });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** N1 固定顺序断言基准（REG-10 抽验沿用；provider 字符串精确匹配，含空格） */
export const PROVIDER_ORDER = Object.freeze([
  '阿里云百炼',
  '火山方舟',
  'DeepSeek',
  '智谱 AI',
  'MiniMax',
  'Kimi / Moonshot',
  '腾讯 TokenHub',
  '小米 MiMo',
  '阶跃星辰',
  'OpenAI',
  'Anthropic',
  'Google',
]);

/** 最长套餐标签（22 字，F3-02 断言基准） */
export const LONGEST_LABEL = 'MiniMax（国内版·Coding 套餐）';
/** 34 字模型名（F3-03 断言基准；[...'...'].length === 34） */
export const MODEL_34 = 'siliconflow/deepseek-v3.1-terminus';
/** 34 字模型名截 30 后的期望回退名 */
export const MODEL_34_CUT30 = MODEL_34.slice(0, 30);

/** 构造确定长度的中文配置名（F3-05/06/07/08 用；[...s].length === n） */
export function longCnName(n) {
  const pool = '长名称旧存量配置验收字符甲乙丙丁';
  return Array.from({ length: n }, (_, i) => pool[i % pool.length]).join('');
}

/** 独立 profile 启动 Edge。fresh=true 时先删除 profile 目录。 */
export async function launchR4({ width = 1280, height = 900, headless = true, fresh = true, extraArgs = [] } = {}) {
  const profile = process.env.PS_QA_PROFILE || PROFILE_DEFAULT;
  if (fresh && fs.existsSync(profile)) {
    fs.rmSync(profile, { recursive: true, force: true });
  }
  fs.mkdirSync(profile, { recursive: true });
  const ctx = await chromium.launchPersistentContext(profile, {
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
  return ctx;
}

export { L };
export const getExtId = (ctx) => L.getExtId(ctx);

export async function openOptions(ctx, extId) {
  const page = await L.openExtPage(ctx, extId, 'options.html');
  page.setDefaultTimeout(8000);
  page.setDefaultNavigationTimeout(15000);
  return page;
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

// ===== 存储 seed helpers（复用 r3 语义）=====

export async function clearModelStorage(ctrl) {
  return ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter(
      (k) =>
        k.startsWith('ps.modelProfile') ||
        k === 'ps.modelProfiles.local' ||
        k === 'ps.modelProfiles.meta' ||
        k === 'ps.settings' ||
        k === 'ps.verifyState' ||
        k === 'ps.wizardDone' ||
        k === 'ps.wizardDraft',
    );
    await chrome.storage.local.remove(rm);
    const syncAll = await chrome.storage.sync.get(null);
    const syncRm = Object.keys(syncAll).filter((k) => k.startsWith('ps.modelProfile.'));
    if (syncRm.length) await chrome.storage.sync.remove(syncRm);
  });
}

export async function seedSettings(ctrl, patch) {
  return ctrl.evaluate(async (p) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...cur, ...p } });
  }, patch);
}

/** 写档案 + meta（默认 sync=false initialized=true；sync 档案走 seedProfilesSync） */
export async function seedProfiles(ctrl, profiles, meta = {}) {
  return ctrl.evaluate(async ({ profiles: ps, meta: m }) => {
    await chrome.storage.local.set({ 'ps.modelProfiles.local': ps });
    await chrome.storage.local.set({
      'ps.modelProfiles.meta': { sync: false, initialized: true, ...m },
    });
  }, { profiles, meta });
}

/** sync 模式档案（写入 chrome.storage.sync 的 ps.modelProfile.<id>；meta.sync=true） */
export async function seedProfilesSync(ctrl, profiles, meta = {}) {
  return ctrl.evaluate(async ({ profiles: ps, meta: m }) => {
    const entries = Object.fromEntries(ps.map((p) => ['ps.modelProfile.' + p.id, p]));
    await chrome.storage.sync.set(entries);
    await chrome.storage.local.set({
      'ps.modelProfiles.meta': { sync: true, initialized: true, ...m },
    });
  }, { profiles, meta });
}

export async function seedWizardDone(ctrl) {
  return ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.wizardDone': true });
  });
}

/**
 * 读模型档案存储全景：local 数组 + sync 域条目 + meta；
 * profiles = 按 meta.sync 选择生效域（与 UI 口径一致）。
 */
export async function readModelState(ctrl) {
  return ctrl.evaluate(async () => {
    const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
    const syncEntries = Object.entries(await chrome.storage.sync.get(null))
      .filter(([k]) => k.startsWith('ps.modelProfile.'))
      .map(([, v]) => v);
    const meta = (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {};
    return { local, syncEntries, meta, profiles: meta.sync ? syncEntries : local };
  });
}

/** 设定「已完成向导 + 已种档案」后重载页面并等待表单控件出现 */
export async function reloadAndWait(page) {
  await page.reload();
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
  await sleep(400);
}

// ===== 控件定位辅助（多候选，形态变化时执行期微调）=====

export async function firstVisible(page, selectors, { timeout = 1500 } = {}) {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    try {
      await loc.waitFor({ state: 'visible', timeout });
      return loc;
    } catch {
      /* 尝试下一个 */
    }
  }
  throw new Error(`未找到可见控件：${selectors.join(' | ')}`);
}

/** 配置名称输入框（F3 主控件） */
export function nameInput(page) {
  return page.locator('#setting-modelName').first();
}

/** 配置卡片 */
export function profileCard(page, textRe) {
  const loc = textRe
    ? page.locator('[data-testid="profile-card"]', { hasText: textRe })
    : page.locator('[data-testid="profile-card"]');
  return loc.first();
}

/** 卡片内动作按钮（按可见文本定位） */
export function cardAction(page, card, labelRe) {
  return card.getByRole('button', { name: labelRe }).first();
}

/** 卡片「使用中」徽标 */
export function activeBadge(card) {
  return card.locator('[data-testid="profile-active"]').first();
}

// ===== 候选下拉（F1/REG 主战场；沿用 R3 DOM 形态）=====

/** 模型名输入框 */
export function modelInput(page) {
  return page.locator('#setting-llmModel, [data-testid="llm-model"]').first();
}

/** 自绘下拉触发按钮 */
export function comboboxToggle(page) {
  return firstVisible(page, [
    '[data-testid="model-combobox-toggle"]',
    '[data-testid="model-candidates-toggle"]',
    'button[aria-controls][aria-expanded][aria-controls*="model"]',
    'div.field-group:has(#setting-llmModel) button',
  ]);
}

/** 候选列表容器 */
export function comboboxList(page) {
  return firstVisible(page, [
    '[data-testid="llm-model-pop"]',
    '[data-testid="model-combobox-list"]',
    '[data-testid="model-candidates-list"]',
    '[role="listbox"]',
  ]);
}

/** 弹层是否展开（可见性判断） */
export async function comboboxOpen(page) {
  return page.evaluate(() => {
    const lb = document.querySelector('[role="listbox"], [data-testid="model-combobox-list"], [data-testid="model-candidates-list"], [data-testid="llm-model-pop"]');
    return !!lb && lb.offsetParent !== null;
  });
}

/** 确保候选弹层展开：不可见时才点触发按钮（避免对已展开弹层点击反而关闭） */
export async function ensurePopOpen(page) {
  const open = await comboboxOpen(page);
  if (!open) {
    const toggle = await comboboxToggle(page);
    await toggle.click();
    await sleep(300);
  }
  return comboboxList(page);
}

/** 读取候选选项文本列表（按 DOM 顺序；弹层说明行不算候选） */
export async function readOptions(listLoc) {
  return listLoc.locator('[data-testid="combo-option"]').allTextContents();
}

/**
 * F1-01 核心：探测候选内的「红色匹配高亮」残留。
 * 逐项检查：内联 font-weight>=600 或强调色（--ps-action-text / 红系色值）的子段、
 * mark/strong/b 命中标记元素、.matched/.hl 高亮类；同时核对 textContent==data-value。
 * 返回 { hit: boolean, samples: string[], textOk: boolean }。
 */
export async function probeComboOption(listLoc) {
  return listLoc.evaluate((el) => {
    const samples = [];
    const opts = el.querySelectorAll('[data-testid="combo-option"], [role="option"]');
    let textOk = true;
    for (const opt of opts) {
      // 内联样式命中段（R3 实现：span style color:var(--ps-action-text); font-weight:600）
      const styled = opt.querySelectorAll('[style]');
      for (const s of styled) {
        const st = s.getAttribute('style') ?? '';
        if (/font-weight\s*:\s*(?:[6-9]00|bold)/i.test(st) || /--ps-action-text|rgb\(2\d\d,\s*\d{1,2},|red/i.test(st)) {
          samples.push('styled:' + st.slice(0, 80));
        }
      }
      // 标记元素
      for (const tag of ['mark', 'strong', 'b']) {
        if (opt.querySelector(tag)) samples.push('tag:' + tag);
      }
      // 类名标记
      if (opt.querySelector('.matched, .hl, .highlight')) samples.push('class:matched/hl');
      // 文本完整性：候选纯文本应等于 data-value（无缺段、无重复段）
      const tv = (opt.textContent ?? '').trim();
      const dv = opt.getAttribute('data-value') ?? '';
      if (dv && tv !== dv) textOk = false;
    }
    return { hit: samples.length > 0, samples: samples.slice(0, 5), textOk, count: opts.length };
  });
}

/**
 * F1-05：候选项 computed style 探测（底色/outline）。
 * 返回普通项（避开 hover/selected）、hover 项、aria-selected 项的样式。
 */
export async function optStyles(page, listLoc, hoverIdx = 1) {
  // 注意：locator.evaluate 仅支持一个附加参数；hoverIdx 单参传入
  return listLoc.evaluate(
    (el, hIdx) => {
      const opts = [...el.querySelectorAll('[data-testid="combo-option"]')];
      const styleOf = (o) => {
        const cs = getComputedStyle(o);
        return { bg: cs.backgroundColor, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth };
      };
      const selIdx = opts.findIndex((o) => o.getAttribute('aria-selected') === 'true');
      const normIdx = opts.findIndex((_, i) => i !== hIdx && i !== selIdx);
      return {
        normal: normIdx >= 0 ? { ...styleOf(opts[normIdx]), idx: normIdx } : null,
        hover: opts[hIdx] ? { ...styleOf(opts[hIdx]), idx: hIdx } : null,
        selected: selIdx >= 0 ? { ...styleOf(opts[selIdx]), idx: selIdx } : null,
        texts: opts.map((o) => (o.textContent ?? '').trim()),
      };
    },
    hoverIdx,
  );
}

/** 从 src/shared/model-presets.ts 提取 MODEL_PRESETS 数组（REG-04 数据基准） */
export function loadPresets() {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'shared', 'model-presets.ts'), 'utf8');
  const marker = src.indexOf('MODEL_PRESETS');
  const eq = src.indexOf('=', marker);
  const arrStart = src.indexOf('[', eq);
  if (arrStart === -1) throw new Error('未找到 MODEL_PRESETS 数组起点');
  let depth = 0, inStr = null, esc = false;
  for (let i = arrStart; i < src.length; i++) {
    const ch = src[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (inStr) { if (ch === inStr) inStr = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return JSON.parse(src.slice(arrStart, i + 1));
    }
  }
  throw new Error('未找到 MODEL_PRESETS 数组终点');
}

/** 厂家/套餐 select 的 optgroup 序列（REG-10 抽验） */
export async function readPresetGroups(page) {
  return page.evaluate(() => {
    const sel = document.querySelector('#model-preset, [data-testid="model-preset"]');
    if (!sel) return null;
    return Array.from(sel.querySelectorAll('optgroup')).map((g) => ({
      label: g.getAttribute('label') ?? '',
      options: Array.from(g.querySelectorAll('option')).map((o) => o.textContent.trim()),
    }));
  });
}

/** 保存回执文本（保存条结果区 `.settings-savebar .status`（实现无 testid/role，按结构定位）+ 各 role=status 汇总；F2-08） */
export async function saveResultText(page) {
  const parts = [];
  // 保存条回执（save.message 渲染处）
  const bar = page.locator('.settings-savebar .status').first();
  try {
    const t = (await bar.textContent({ timeout: 800 })) ?? '';
    if (t.trim()) parts.push(t.trim());
  } catch { /* 无回执时跳过 */ }
  // 其余 status 元素（顶部保存状态 opt-save-state、modelNotice 等）
  const locs = page.locator('[data-testid="save-result"], [data-testid="opt-save-result"], [role="status"]');
  const n = await locs.count();
  for (let i = 0; i < n; i++) {
    const t = (await locs.nth(i).textContent().catch(() => '')) ?? '';
    if (t.trim()) parts.push(t.trim());
  }
  return parts.join(' | ');
}

/** 仅读保存条回执（save.message 本体；F2-08 断言主文本） */
export async function savebarReceipt(page) {
  try {
    return ((await page.locator('.settings-savebar .status').first().textContent({ timeout: 800 })) ?? '').trim();
  } catch {
    return '';
  }
}

/** 等待保存回执出现（轮询 saveResultText 直到命中或超时；F2-04 权限分支最长 ~15s） */
export async function waitSaveResult(page, re, timeoutMs = 16000) {
  const deadline = Date.now() + timeoutMs;
  let text = '';
  while (Date.now() < deadline) {
    text = await saveResultText(page);
    if (re.test(text)) return text;
    await sleep(400);
  }
  return text;
}

// ===== mock LLM 服务（沿用 r3；mode: ok | unauthorized | slow | delay）=====

function sse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const c of chunks) res.write(c);
  res.end();
}

export function startLlmMock({ mode = 'ok', delayMs = 1500 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      requests.push({
        path: req.url,
        authorization: req.headers.authorization ?? null,
        xApiKey: req.headers['x-api-key'] ?? null,
        body,
      });
      if (mode === 'unauthorized') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid api key (mock 401)' } }));
        return;
      }
      const finish = () => {
        if (req.url.includes('/chat/completions')) {
          sse(res, [
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'pong' } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ]);
        } else if (req.url.includes('/responses')) {
          sse(res, [
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'pong' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
          ]);
        } else if (req.url.includes('/messages')) {
          sse(res, [
            `data: ${JSON.stringify({ type: 'message_start' })}\n\n`,
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ]);
        } else {
          res.writeHead(404).end('not found');
        }
      };
      if (mode === 'slow') {
        // 首 delta 后停 8s：慢流窗口
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          req.url.includes('/chat/completions')
            ? `data: ${JSON.stringify({ choices: [{ delta: { content: '回答开始' } }] })}\n\n`
            : `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '回答开始' })}\n\n`,
        );
        setTimeout(() => {
          if (req.url.includes('/chat/completions')) {
            sse(res, [`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`, 'data: [DONE]\n\n']);
          } else {
            sse(res, [`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`]);
          }
        }, 8000);
        return;
      }
      if (mode === 'delay') {
        setTimeout(finish, delayMs);
        return;
      }
      finish();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        port,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

/** 极简宿主页（127.0.0.1，content script 注入范围） */
export function startHostPage() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>QA 宿主页</title></head><body><h1>QA</h1><p>test host page</p></body></html>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

/** 打开宿主页、等待 content script 注入并唤出浮窗；返回宿主页 page */
export async function openPanel(ctx, optionsPage, hostUrl) {
  const hostPage = await ctx.newPage();
  await hostPage.goto(hostUrl);
  for (let i = 0; i < 24; i++) {
    if (await hostPage.evaluate(() => !!document.getElementById('__pagesquire_host__')).catch(() => false)) break;
    await sleep(250);
  }
  // 经 options 页（扩展 trusted 上下文）发 ui.show，规避 content script 重注入竞态
  await optionsPage.evaluate(async (u) => {
    const tabs = await chrome.tabs.query({ url: u + '*' });
    if (tabs[0]) await chrome.tabs.sendMessage(tabs[0].id, { type: 'ui.show' });
  }, hostUrl);
  await hostPage.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await hostPage.bringToFront();
  return hostPage;
}

/** 浮窗 Shadow DOM 内查询辅助（r3 同款） */
export function shadowInfo(hostPage, sel) {
  return hostPage.evaluate((s) => {
    const host = document.getElementById('__pagesquire_host__');
    const sr = host?.shadowRoot;
    if (!sr) return null;
    const el = sr.querySelector(s);
    if (!el) return null;
    return { text: (el.textContent ?? '').trim(), title: el.getAttribute('title') ?? '', ariaLabel: el.getAttribute('aria-label') ?? '' };
  }, sel);
}

/** 浮窗 show/toggle 收放（经 options 页扩展 trusted 上下文发消息；规避焦点竞态） */
export async function panelCommand(optionsPage, hostUrl, cmd = 'ui.toggle') {
  // evaluate 仅支持一个附加参数，打包为对象
  await optionsPage.evaluate(async (p) => {
    const tabs = await chrome.tabs.query({ url: p.u + '*' });
    if (tabs[0]) await chrome.tabs.sendMessage(tabs[0].id, { type: p.c });
  }, { u: hostUrl, c: cmd });
  await sleep(500);
}
