// 模型体验改进轮（R3）QA 公共库。
// 与 lib-r2.mjs 的差异：
//  - 截图与 results.json 统一落 qa/harness/model-config-r3/shots/
//  - profile 默认 qa/tmp/r3-profile-r3，每次启动强制重建（隔离 profile 每轮新建）
//  - PROVIDER_ORDER：N1 固定顺序断言基准（provider 字符串精确匹配）
//  - 控件定位辅助覆盖本轮新控件：自绘下拉（combobox）、卡片测试按钮、浮窗模型入口
//  - startLlmMock 增加 delay 模式（防重复/菜单切换窗口）
//  - isolatedWorldEval：CDP 在宿主页 content script isolated world 执行表达式（安全红线 N5-08/09）
// 注意：自绘下拉/模型入口/轻说明的 DOM 由实现决定；定位器一律多候选尝试，
// 执行时可按实际 DOM 微调定位器，但不得修改断言预期。
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import * as L from '../lib.mjs';

export { fs, path };

export const ROOT = L.ROOT;
export const DIST = path.join(ROOT, process.env.PS_DIST || 'dist');
export const SHOTS = path.join(ROOT, 'qa', 'harness', 'model-config-r3', 'shots');
export const PROFILE_DEFAULT = path.join(ROOT, 'qa', 'tmp', 'r3-profile-r3');

fs.mkdirSync(SHOTS, { recursive: true });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** N1 断言基准：12 家固定顺序（provider 字符串精确匹配，含空格） */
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

/** 安全红线标记 key（N5-08/09 扫描用；只写入虚拟档案，绝不读真实密钥） */
export const QA_SECRET_MARKER = 'sk-qa-secret-marker-r3';

/** 独立 profile 启动 Edge。fresh=true 时先删除 profile 目录。 */
export async function launchR3({ width = 1280, height = 900, headless = true, fresh = true, extraArgs = [] } = {}) {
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

// ===== 存储 seed helpers（复用 r2 语义）=====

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
    // sync 模式档案也要清（sync 域在 trusted context 可写）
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

export async function readLocalAll(ctrl) {
  return ctrl.evaluate(async () => chrome.storage.local.get(null));
}

export async function seedWizardDone(ctrl) {
  return ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.wizardDone': true });
  });
}

/** 设定「已完成向导 + 已种档案 + 已种设置」后重载页面并等待表单控件出现 */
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

/** 厂家/套餐 select 控件（本轮仍应为 select+optgroup；若实现换成自定义控件需执行期微调） */
export function presetControl(page) {
  return firstVisible(page, [
    '[data-testid="model-preset"]',
    '#model-preset',
  ]);
}

/** 配置卡片 */
export function profileCard(page, textRe) {
  const loc = textRe
    ? page.locator('[data-testid="profile-card"]', { hasText: textRe })
    : page.locator('[data-testid="profile-card"]');
  return loc.first();
}

/** 卡片内动作按钮（按可见文本定位，兜底 role button） */
export function cardAction(page, card, labelRe) {
  return card.getByRole('button', { name: labelRe }).first();
}

/** 卡片测试结果容器（实现可能以 span/div 呈现；按 testid 候选 + 卡片内文本兜底） */
export function cardTestResult(page, card) {
  return firstVisible2(page, [
    card.locator('[data-testid="card-test-result"]'),
    card.locator('[data-testid^="card-test"]'),
  ]);
}

async function firstVisible2(locs, { timeout = 1500 } = {}) {
  for (const loc of locs) {
    try {
      await loc.waitFor({ state: 'visible', timeout });
      return loc;
    } catch { /* 下一个 */ }
  }
  throw new Error('未找到可见元素');
}

// ===== N2 自绘下拉定位辅助 =====

/** 模型名输入框 */
export function modelInput(page) {
  return page.locator('#setting-llmModel, [data-testid="llm-model"]').first();
}

/** 自绘下拉触发按钮（实现命名不定：testid 候选 → aria 结构 → 输入框相邻 button） */
export function comboboxToggle(page) {
  return firstVisible(page, [
    '[data-testid="model-combobox-toggle"]',
    '[data-testid="model-candidates-toggle"]',
    'button[aria-controls][aria-expanded][aria-controls*="model"]',
    'div.field-group:has(#setting-llmModel) button',
  ]);
}

/** 候选列表容器（实现 testid llm-model-pop 优先） */
export function comboboxList(page) {
  return firstVisible(page, [
    '[data-testid="llm-model-pop"]',
    '[data-testid="model-combobox-list"]',
    '[data-testid="model-candidates-list"]',
    '[role="listbox"]',
  ]);
}

/** 读取候选选项文本列表（按 DOM 顺序；仅取 combo-option，弹层说明行 ps-combo-cap 不算候选） */
export async function readOptions(listLoc) {
  return listLoc.locator('[data-testid="combo-option"]').allTextContents();
}

// ===== mock LLM 服务 =====
// mode: 'ok' | 'unauthorized' | 'slow'（首 delta 后停 8s） | 'delay'（delayMs 后正常返回）
// 127.0.0.1 在 host_permissions 内免授权。

function sse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const c of chunks) res.write(c);
  res.end();
}

function sseTail(res, url) {
  const chunks = url.includes('/chat/completions')
    ? [`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`, 'data: [DONE]\n\n']
    : url.includes('/responses')
      ? [`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`]
      : url.includes('/messages')
        ? [
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ]
        : [];
  for (const c of chunks) res.write(c);
  res.end();
}

function sseFirstDelta(res, url) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(
    url.includes('/chat/completions')
      ? `data: ${JSON.stringify({ choices: [{ delta: { content: '回答开始' } }] })}\n\n`
      : url.includes('/responses')
        ? `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '回答开始' })}\n\n`
        : `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '回答开始' } })}\n\n`,
  );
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
        sseFirstDelta(res, req.url);
        setTimeout(() => sseTail(res, req.url), 8000);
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

// ===== 浮窗模型入口定位辅助（N5；DOM 由实现决定，多候选）=====

export function panelModelEntry(page) {
  return firstVisible(page, [
    '[data-testid="btn-model-entry"]',
    '[data-testid="ps-model-entry"]',
    '[data-testid="model-entry"]',
    '[data-testid="ps-composer"] [aria-haspopup]',
    '[data-testid="composer-actions"] button[class*="model"]',
  ]);
}

export function panelModelMenu(page) {
  return firstVisible(page, [
    '[data-testid="btn-model-menu"]',
    '[data-testid="ps-model-menu"]',
    '[data-testid="model-menu"]',
    '[role="menu"]',
    '[role="listbox"]',
  ]);
}

// ===== CDP isolated world（安全红线 N5-08/09）=====
// 在宿主页的 content script isolated world 中执行 JS。
// 原理：CDP Runtime.enable 收集 executionContextCreated 事件；content script 的
// isolated world 表现为 origin=chrome-extension://<id> 的独立 context（auxData.type='isolated'）。
// 若 Edge 版本行为差异导致找不到 isolated context，返回 { ok: false, reason }，由调用方降级。

export async function evalInContentWorld(page, extId, expression, { timeoutMs = 10000 } = {}) {
  const session = await page.context().newCDPSession(page);
  const contexts = [];
  const onCtx = (e) => contexts.push(e.context);
  session.on('Runtime.executionContextCreated', onCtx);
  try {
    await session.send('Runtime.enable');
    // 触发一次导航无关的 world 枚举等待：isolated world 通常在文档解析时已创建，
    // 这里给一点时间收集事件；不足则主动 reload 收集。
    const found = () =>
      contexts.find(
        (c) =>
          (c.auxData && c.auxData.type === 'isolated') ||
          (c.origin || '').startsWith(`chrome-extension://${extId}`) ||
          (c.name || '').includes('content'),
      );
    let target = found();
    if (!target) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await sleep(1500);
      target = found();
    }
    if (!target) return { ok: false, reason: '未找到 content script isolated world context' };
    const r = await session.send('Runtime.evaluate', {
      expression,
      contextId: target.id,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      return { ok: false, reason: 'isolated world 执行异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 300) };
    }
    return { ok: true, value: r.result.value };
  } finally {
    try { session.off('Runtime.executionContextCreated', onCtx); } catch { /* 忽略 */ }
    try { await session.detach(); } catch { /* 忽略 */ }
    void timeoutMs;
  }
}

/** 从 src/shared/model-presets.ts 提取 MODEL_PRESETS 数组 */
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

/** 读取 select 控件的 optgroup label 序列与每组 option 文本 */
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
