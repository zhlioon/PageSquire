// 真机测试公共库：启动带 dist 扩展的系统 Edge（独立 profile，可跨脚本复用）
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const DIST = path.join(ROOT, 'dist');
export const PROFILE = path.join(ROOT, 'qa', 'tmp', 'edge-profile');
export const SHOTS = path.join(ROOT, 'qa', 'shots');
export const VAULT = 'C:/Personal_knowledge_base';
export const QA_DIR = '11_Generate/.ps-qa';

fs.mkdirSync(SHOTS, { recursive: true });

/** 读取本机 Local REST API key（仅测试运行时使用，绝不写入仓库/日志） */
export function readRestApiKey() {
  const f = path.join(VAULT, '.obsidian/plugins/obsidian-local-rest-api/data.json');
  return JSON.parse(fs.readFileSync(f, 'utf8')).apiKey;
}

/** LLM 测试 key 从环境变量或 qa/harness/.env（gitignored）读取 */
export function readLlmApiKey() {
  if (process.env.PS_LLM_KEY) return process.env.PS_LLM_KEY.trim();
  const envFile = path.join(import.meta.dirname, '.env');
  if (fs.existsSync(envFile)) {
    const m = fs.readFileSync(envFile, 'utf8').match(/^PS_LLM_KEY=(.+)$/m);
    if (m) return m[1].trim();
  }
  throw new Error('未提供 LLM 测试 key（PS_LLM_KEY 环境变量或 qa/harness/.env）');
}

/** 测试用模型（glm-5.3-flash 测试 key 资源包耗尽时切 glm-4.5-flash，同为思考型） */
export function readLlmModel() {
  if (process.env.PS_LLM_MODEL) return process.env.PS_LLM_MODEL.trim();
  const envFile = path.join(import.meta.dirname, '.env');
  if (fs.existsSync(envFile)) {
    const m = fs.readFileSync(envFile, 'utf8').match(/^PS_LLM_MODEL=(.+)$/m);
    if (m) return m[1].trim();
  }
  return 'glm-5.3-flash';
}

export async function launchEdge({ width = 1280, height = 900 } = {}) {
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    channel: 'msedge',
    headless: false,
    viewport: { width, height },
    args: [
      `--disable-extensions-except=${DIST}`,
      `--load-extension=${DIST}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-popup-blocking',
      '--lang=zh-CN',
    ],
  });
  return ctx;
}

/** 取扩展 ID（经 service worker URL），并强制重载扩展以加载最新 dist
 *  （持久 profile 下 Edge 会缓存首次安装的副本，SW 可能停留在旧构建） */
export async function getExtId(ctx) {
  let sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  if (!sw) {
    sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  }
  const extId = new URL(sw.url()).host;
  await reloadExt(ctx, extId);
  return extId;
}

async function reloadExt(ctx, extId) {
  const page = await ctx.newPage();
  try {
    await page.goto(`edge://extensions/?id=${extId}`);
    await page.waitForTimeout(1000);
    await page.evaluate(
      (id) =>
        new Promise((resolve) => {
          try {
            chrome.developerPrivate.reload(id, { failQuietly: false }, () => resolve('reloaded'));
          } catch (e) {
            resolve('reload-err: ' + String(e));
          }
        }),
      extId,
    );
    await page.waitForTimeout(1200); // 等 SW 以新代码启动
  } finally {
    await page.close().catch(() => {});
  }
}

export async function openExtPage(ctx, extId, pagePath) {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${extId}/${pagePath}`);
  await page.waitForLoadState('domcontentloaded');
  return page;
}

export function shot(page, name) {
  return page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
}

/** 结果收集 */
export function makeRecorder(name) {
  const results = [];
  return {
    record(id, pass, detail = '') {
      results.push({ id, pass, detail });
      console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
    },
    finish() {
      const failed = results.filter((r) => !r.pass);
      console.log(`\n=== ${name}: ${results.length - failed.length}/${results.length} passed ===`);
      fs.writeFileSync(
        path.join(SHOTS, `${name}-results.json`),
        JSON.stringify(results, null, 2),
      );
      return failed.length === 0;
    },
  };
}
