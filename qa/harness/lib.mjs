// 真机测试公共库：启动带 dist 扩展的系统 Edge（独立 profile，可跨脚本复用）
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
// 迁移期与构建默认同口径：PS_DIST 未设置时加载 dist-migration（迁移版构建），
// 回归旧版/回退验证时显式 PS_DIST=dist
export const DIST = path.join(ROOT, process.env.PS_DIST ?? 'dist-migration');
// PS_QA_PROFILE 可覆盖（共享 profile 会被残留 Edge 进程锁死导致挂起；迁移验收用独立 profile）
export const PROFILE = process.env.PS_QA_PROFILE || path.join(ROOT, 'qa', 'tmp', 'edge-profile');
export const SHOTS = process.env.PS_QA_SHOTS || path.join(ROOT, 'qa', 'shots');

// ===== 测试库化改造（2026-10-03，本轮五项优化）=====
// VAULT 默认指向 .scratch/ 专用测试库（vault-psqa，独立 Obsidian 实例 + REST 27224），
// 环境变量 PS_VAULT 可覆盖。用户真实库 C:/Personal_knowledge_base 本轮一律只读（铁律），
// 既有套件的任何写入类用例必须落到测试库。
export const VAULT = process.env.PS_VAULT || 'C:/Project/PageSquire/.scratch/vault-psqa';
export const QA_DIR = '11_Generate/.ps-qa';

/** 测试库 Local REST API 插件配置（单一来源：data.json；key 只在内存使用） */
function vaultRestConfig() {
  const f = path.join(VAULT, '.obsidian/plugins/obsidian-local-rest-api/data.json');
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

/** 测试库 REST HTTP 端口（insecure server；env PS_REST_PORT 可覆盖） */
export function readRestPort() {
  if (process.env.PS_REST_PORT) return Number(process.env.PS_REST_PORT);
  return vaultRestConfig().insecurePort ?? 27224;
}

/** 读取测试库 Local REST API key（仅测试运行时使用，绝不写入仓库/日志） */
export function readRestApiKey() {
  return vaultRestConfig().apiKey;
}

fs.mkdirSync(SHOTS, { recursive: true });

// ===== 记录级存储 helper（R5 后 ps.s.<id>/ps.t.<id> + ps.sessions/ps.tasks 数组索引）=====
// 与 src/shared/storage.ts 的键格式一致；供老套件适配与新套件使用。
// 均接受一个扩展页（options.html）的 Playwright page 作为执行上下文。

/** 读全部任务：索引 ps.tasks（string[]）→ 批量取 ps.t.<id> 汇成 map（兼容读到旧 map 时直接取键） */
export async function readTasksMap(ctrl) {
  return ctrl.evaluate(async () => {
    const raw = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'];
    const ids = Array.isArray(raw) ? raw : Object.keys(raw ?? {});
    if (!ids.length) return {};
    const recs = await chrome.storage.local.get(ids.map((i) => 'ps.t.' + i));
    const out = {};
    for (const id of ids) {
      const t = recs['ps.t.' + id];
      if (t) out[id] = t;
    }
    return out;
  });
}

/** 读全部会话：索引 ps.sessions（string[]）→ 批量取 ps.s.<id> 汇成 map */
export async function readSessionsMap(ctrl) {
  return ctrl.evaluate(async () => {
    const raw = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'];
    const ids = Array.isArray(raw) ? raw : Object.keys(raw ?? {});
    if (!ids.length) return {};
    const recs = await chrome.storage.local.get(ids.map((i) => 'ps.s.' + i));
    const out = {};
    for (const id of ids) {
      const s = recs['ps.s.' + id];
      if (s) out[id] = s;
    }
    return out;
  });
}

/** 写单个任务记录键 ps.t.<id> 并并入索引（新 id 追加到尾部 = 入队序） */
export async function writeTaskRecord(ctrl, task) {
  return ctrl.evaluate(async (t) => {
    await chrome.storage.local.set({ ['ps.t.' + t.id]: t });
    const cur = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'];
    const ids = Array.isArray(cur) ? cur : Object.keys(cur ?? {});
    if (!ids.includes(t.id)) await chrome.storage.local.set({ 'ps.tasks': [...ids, t.id] });
  }, task);
}

/** 写单个会话记录键 ps.s.<id> 并并入索引 */
export async function writeSessionRecord(ctrl, session) {
  return ctrl.evaluate(async (s) => {
    await chrome.storage.local.set({ ['ps.s.' + s.id]: s });
    const cur = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'];
    const ids = Array.isArray(cur) ? cur : Object.keys(cur ?? {});
    if (!ids.includes(s.id)) await chrome.storage.local.set({ 'ps.sessions': [...ids, s.id] });
  }, session);
}

/** 种旧格式整表数据（ps.sessions/ps.tasks 为 Record + ps.taskOrder），供迁移用例：
 *  先清全部记录级键/索引/迁移锁，再写旧格式。 */
export async function seedLegacyStorage(ctrl, sessionsMap, tasksMap, order = []) {
  return ctrl.evaluate(
    async ({ s, t, o }) => {
      const all = await chrome.storage.local.get(null);
      const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.t.'));
      rm.push('ps.sessions', 'ps.tasks', 'ps.taskOrder', 'ps.storage.migrating');
      await chrome.storage.local.remove(rm);
      const write = {};
      if (s) write['ps.sessions'] = s;
      if (t) {
        write['ps.tasks'] = t;
        write['ps.taskOrder'] = o;
      }
      if (Object.keys(write).length) await chrome.storage.local.set(write);
    },
    { s: sessionsMap, t: tasksMap, o: order },
  );
}

/** 清空任务存储（全部 ps.t.* 记录键 + 索引 + 退役 order 键） */
export async function clearTaskStorage(ctrl) {
  return ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.t.'));
    rm.push('ps.tasks', 'ps.taskOrder');
    await chrome.storage.local.remove(rm);
  });
}

/** 清空会话存储（全部 ps.s.* 记录键 + ps.d.* 草稿键 + 索引 + 活跃会话指针） */
export async function clearSessionStorage(ctrl) {
  return ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
  });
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

/** 多模型改造后（ps.settings 不再承载生效 LLM 配置）的套件播种 helper：
 *  写一份指向指定端点的本地模型档案并置为 active。旧套件只写 ps.settings.llm*，
 *  但 getSettings 在档案已初始化时从 active 档案派生并把 llmApiKey 清空——旧套件
 *  在全新 profile 上会全部拿到「尚未配置 LLM API Key」。调用本函数即可恢复旧行为。
 *  （profile 键无快照恢复：套件各自在开头重新播种覆盖，共享 profile 下一次套件自愈。） */
export async function seedLlmProfile(ctrl, { baseUrl, apiKey, model }) {
  await ctrl.evaluate(async (cfg) => {
    const pid = 'qa-suite-mock';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA套件mock', provider: '自定义', protocol: 'chat-completions', baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
    });
  }, { baseUrl, apiKey, model });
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

export async function launchEdge({ width = 1280, height = 900, extraArgs = [] } = {}) {
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    channel: 'msedge',
    // 1d 起 headless（新 headless 支持扩展加载，不弹系统浏览器窗口）
    headless: true,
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
