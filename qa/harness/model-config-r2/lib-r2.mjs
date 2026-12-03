// 模型配置修复轮（R2）QA 公共库。
// 与 qa/harness/lib.mjs 的差异：
//  - 截图统一落 qa/harness/model-config-r2/shots/（本轮验收证据目录）
//  - profile 默认独立（qa/tmp/r2-profile-r2），可选每轮强制重建，避免持久 profile 缓存旧扩展
//  - PS_DIST 默认 dist（本轮验收统一加载负责人构建产物）
//  - 内置 mock LLM 服务（127.0.0.1 随机端口，三协议 SSE，可模拟 401/慢流/记录请求头）
//  - headed 启动与权限气泡探测（配合既有 grant-bubble.ps1）
// 注意：修复实现可能调整控件形态；各套件通过 expectControl 系列辅助定位，执行时可按实际 DOM
// 微调定位器，但不得修改断言预期。
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import * as L from '../lib.mjs';

export { fs, path };

export const ROOT = L.ROOT;
export const DIST = path.join(ROOT, process.env.PS_DIST || 'dist');
export const SHOTS = path.join(ROOT, 'qa', 'harness', 'model-config-r2', 'shots');
export const PROFILE_DEFAULT = path.join(ROOT, 'qa', 'tmp', 'r2-profile-r2');

fs.mkdirSync(SHOTS, { recursive: true });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 独立 profile 启动 Edge。fresh=true 时先删除 profile 目录（每轮新建，规避旧扩展缓存）。 */
export async function launchR2({ width = 1280, height = 900, headless = true, fresh = true, extraArgs = [] } = {}) {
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

export async function getExtId(ctx) {
  return L.getExtId(ctx);
}

export async function openOptions(ctx, extId) {
  const page = await L.openExtPage(ctx, extId, 'options.html');
  // 控件缺失/形态变化时快速失败（默认 30s 会拖慢整段套件）；单用例可按需覆盖
  page.setDefaultTimeout(8000);
  page.setDefaultNavigationTimeout(15000);
  return page;
}

export function shot(page, name) {
  return page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
}

/** 视口截图（不整页），用于浮窗/弹层等视口内渲染的取证 */
export function shotViewport(page, name) {
  return page.screenshot({ path: path.join(SHOTS, name) });
}

export function makeRecorder(name) {
  const inner = L.makeRecorder(name);
  return {
    record: (id, pass, detail) => inner.record(id, pass, detail),
    finish: () => {
      const ok = inner.finish(); // 先写结果 JSON（写到 qa/shots）
      // 再归位到本轮验收目录
      const src = path.join(L.SHOTS, `${name}-results.json`);
      try {
        if (fs.existsSync(src)) {
          fs.renameSync(src, path.join(SHOTS, `${name}-results.json`));
        }
      } catch { /* 移动失败不影响退出码 */ }
      return ok;
    },
  };
}

// ===== 存储 seed helpers（均以扩展页为执行上下文）=====

/** 清空模型相关存储（正式档案、meta、备份遗留、设置），保留会话/任务等无关数据 */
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
  });
}

/** 写 ps.settings（merge） */
export async function seedSettings(ctrl, patch) {
  return ctrl.evaluate(async (p) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...cur, ...p } });
  }, patch);
}

/** 写本机档案（ps.modelProfiles.local）+ meta（sync=false, initialized）。 */
export async function seedProfiles(ctrl, profiles, meta = {}) {
  return ctrl.evaluate(async ({ profiles: ps, meta: m }) => {
    await chrome.storage.local.set({ 'ps.modelProfiles.local': ps });
    await chrome.storage.local.set({
      'ps.modelProfiles.meta': { sync: false, initialized: true, ...m },
    });
  }, { profiles, meta });
}

/** 读取全部 local 存储（调试/断言用） */
export async function readLocalAll(ctrl) {
  return ctrl.evaluate(async () => chrome.storage.local.get(null));
}

/** 收集 local 存储中备份键（ps.modelProfileBackup.*） */
export async function readBackupKeys(ctrl) {
  const all = await readLocalAll(ctrl);
  return Object.keys(all).filter((k) => k.startsWith('ps.modelProfileBackup.'));
}

// ===== 控件定位辅助（修复后控件形态可能变化；按优先级尝试）=====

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

/** 厂家/套餐选择控件 */
export function presetControl(page) {
  return firstVisible(page, [
    '[data-testid="model-preset"]',
    '#model-preset',
    '[data-testid="provider-select"]',
  ]);
}

/** 配置卡片行（修复版 DOM：profile-card + profile-switch/edit/delete/active） */
export function profileRow(page, textRe) {
  const loc = textRe
    ? page.locator('[data-testid="profile-card"]', { hasText: textRe })
    : page.locator('[data-testid="profile-card"]');
  return loc.first();
}

/** 从 src/shared/model-presets.ts 提取 MODEL_PRESETS 数组（括号深度扫描，兼容数组后的其他导出） */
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

/** 厂家控件当前显示值（select 用 value→option 文本；自定义控件读文本） */
export async function controlDisplay(page, loc) {
  const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => '');
  if (tag === 'select') {
    return loc.evaluate((el) => {
      const opt = el.options[el.selectedIndex];
      return opt ? opt.textContent.trim() : '';
    });
  }
  return (await loc.textContent().catch(() => ''))?.trim() ?? '';
}

// ===== mock LLM 服务 =====
// testLlm 对 {baseUrl}/{chat/completions|responses|messages} 发 SSE 请求，要求返回非空文本。
// 127.0.0.1 在 host_permissions 内且设置页跳过本地地址授权，适合自动化。

function sse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const c of chunks) res.write(c);
  res.end();
}

/** 按协议写收尾 chunk（slow 模式复用；头已发时不得再 writeHead） */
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

/**
 * 启动 mock LLM。opts.mode: 'ok' | 'unauthorized' | 'slow'（分段延迟，用于切换不打断用例）
 * 返回 { url, port, requests, close() }。requests 记录 {path, authorization, xApiKey, body}。
 */
export function startLlmMock({ mode = 'ok' } = {}) {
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
        // 慢流：首个 delta 后停 8s 再收尾，给"切换配置"留窗口
        sseFirstDelta(res, req.url);
        setTimeout(() => sseTail(res, req.url), 8000);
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

// ===== 权限气泡（headed 专用）=====

/**
 * 启动 grant-bubble.ps1 探测 QA Edge 实例的权限气泡。
 * mode='click' 点「允许」；mode='probe' 只探测气泡是否出现（超时返回 NO-BUTTON）。
 * 返回 'INVOKED' | 'NO-BUTTON'。
 */
export function grantBubble(timeoutSec = 8, mode = 'probe') {
  // probe 复用同一脚本：允许按钮不存在时输出 NO-BUTTON，即"无气泡"证据
  return new Promise((resolve) => {
    const ps = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'qa', 'harness', 'grant-bubble.ps1'), String(timeoutSec)],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let out = '';
    ps.stdout.on('data', (d) => (out += d));
    ps.on('close', (code) => resolve(code === 0 ? 'INVOKED' : 'NO-BUTTON'));
    // mode='click' 由调用方先 spawn click 再继续操作；probe 由调用方在操作后等待结果
    void mode;
  });
}

/** headed 启动（权限用例）。Windows 下 headed Edge 需要非 headless persistent context。 */
export async function launchR2Headed(opts = {}) {
  return launchR2({ ...opts, headless: false });
}

// ===== 结果输出 =====
export function resultsPath(name) {
  return path.join(SHOTS, `${name}-results.json`);
}
