// 0.4.4 「添加模型配置」自动命名端到端套件（无头 Edge + 独立临时 profile + 本地 mock LLM）
// 覆盖需求（设置 → AI 模型 / 向导第①步，两处命名规则统一）：
//   · 新建态（点「添加模型配置」后）DOM 中不存在「配置名称」输入框；编辑态照旧存在
//   · 手填本机地址（不命中套餐）+ 模型名保存 → 卡片名 = 模型名
//   · 下拉选套餐 / 手填命中唯一套餐的预设地址保存 → 卡片名 = 套餐标签（下拉所示套餐口径，两路一致）
//   · 先选套餐 A 再改选 B 保存 → 卡片名 = B 的标签（不得停留在 A）
//   · 编辑态改名保存生效；把名称清空保存 → 按自动规则命名（下拉所示套餐，见 T5）
//   · 「添加模型配置」落点：model-preset 聚焦 + 引导行/首字段完整可见（74px 偏移口径，实测像素）
//   · 卡片「编辑」入口落点仍是「配置名称」（编辑态几何同口径）
//   · 向导第①步两次换套餐后「下一步」建卡 → 卡片名 = 最后所选套餐标签（mock LLM）
// API Key 断言只输出掩码；模型服务一律 http://127.0.0.1（免权限气泡）。
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from './node_modules/playwright-core/index.mjs';
import { DIST, SHOTS, makeRecorder } from './lib.mjs';

const rec = makeRecorder('profile-name-044-e2e');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-044-pname-'));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

// ---------- mock LLM（OpenAI 兼容 SSE；仅向导第①步「下一步」自动测试需要） ----------
const llmPort = await freePort();
const llmServer = http.createServer((req, res) => {
  if (!req.url.startsWith('/v1/chat/completions')) {
    res.writeHead(404);
    res.end();
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      send({ choices: [{ delta: { content: 'pong' } }] });
      send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    }, 300);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));

const LLM_URL = `http://127.0.0.1:${llmPort}/v1`;
const LLM_KEY = 'sk-qa-mock-key-1234567890abcdef';
const mask = (k) => (k && k.length ? `${k.slice(0, 4)}…<${k.length} chars>` : '(empty)');

const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'msedge',
  headless: true,
  viewport: { width: 1280, height: 900 },
  args: [
    `--disable-extensions-except=${DIST}`,
    `--load-extension=${DIST}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-popup-blocking',
    '--lang=zh-CN',
  ],
});

try {
  let sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;

  const open = async () => {
    const page = await ctx.newPage();
    await page.goto(`chrome-extension://${extId}/options.html`);
    await page.waitForLoadState('domcontentloaded');
    return page;
  };

  /** 清空全部 ps.* 存储（local 与 sync 两区） */
  const wipe = (page) =>
    page.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('ps.')));
      try {
        const syncAll = await chrome.storage.sync.get(null);
        const srm = Object.keys(syncAll).filter((k) => k.startsWith('ps.'));
        if (srm.length) await chrome.storage.sync.remove(srm);
      } catch { /* sync 区不可用时忽略 */ }
    });

  /** 打开设置页并等首帧初始化落定 */
  const openSettled = async () => {
    const page = await open();
    await Promise.race([
      page.getByTestId('opt-wizard').waitFor({ timeout: 8000 }).catch(() => {}),
      page.getByTestId('btn-save').waitFor({ timeout: 8000 }).catch(() => {}),
    ]);
    await sleep(300);
    return page;
  };

  /** 全新安装：打开 → 清存储 → 重载 → 停在向导第①步 */
  const freshWizard = async () => {
    const page = await openSettled();
    await wipe(page);
    await page.reload();
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').waitFor({ timeout: 8000 }).catch(() => {});
    return page;
  };

  /** 老用户常规页：清存储 → 标记向导完成 → 重载（空表单新建态） */
  const freshRegular = async () => {
    const page = await openSettled();
    await wipe(page);
    await page.evaluate(async () => {
      await chrome.storage.local.set({ 'ps.wizardDone': true });
    });
    await page.reload();
    await page.getByTestId('btn-save').waitFor({ timeout: 8000 });
    await sleep(300);
    return page;
  };

  /** 种 n 份档案（local、sync 关闭）+ 向导完成标记，reload 回空表单新建态 */
  const seedMany = async (page, n) => {
    await page.evaluate(async (cnt) => {
      const profiles = Array.from({ length: cnt }, (_, i) => ({
        id: `pn-p${String(i + 1).padStart(2, '0')}`,
        name: `命名套件配置${String(i + 1).padStart(2, '0')}`,
        provider: '自定义',
        protocol: 'chat-completions',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'sk-qa-pname',
        model: `m-${i + 1}`,
      }));
      await chrome.storage.local.set({ 'ps.modelProfiles.local': profiles });
      await chrome.storage.local.set({
        'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: profiles[0].id },
      });
      await chrome.storage.local.set({ 'ps.wizardDone': true });
    }, n);
    await page.reload();
    await page.getByTestId('btn-save').waitFor({ timeout: 8000 });
    await sleep(400);
  };

  const expandAll = async (page) => {
    const toggle = page.getByTestId('btn-profile-toggle');
    if ((await toggle.count()) === 0) return;
    const before = await page.getByTestId('profile-card').count();
    for (let a = 0; a < 3; a++) {
      await toggle.click();
      for (let i = 0; i < 6; i++) {
        await sleep(300);
        if ((await page.getByTestId('profile-card').count()) > before) return;
      }
    }
  };

  /** 读模型配置（meta.sync 决定读 sync 区还是 local 区；key 脱敏） */
  const readProfiles = (page) =>
    page.evaluate(async () => {
      const meta = (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {};
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      let src = local;
      if (meta.sync !== false) {
        try {
          src = Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.')).map(([, p]) => p);
        } catch { src = local; }
      }
      return {
        profiles: src.map((p) => ({ id: p.id, name: p.name, model: p.model, baseUrl: p.baseUrl })),
        activeId: meta.activeId,
      };
    });

  /** 落点几何快照（顶栏底 / 引导行 / 首字段 label+input / 焦点 / 名称框是否存在） */
  const landingProbe = (page) =>
    page.evaluate(() => {
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      };
      const bar = document.querySelector('.opt-topbar');
      const ae = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      return {
        y: window.scrollY,
        vh: window.innerHeight,
        barBottom: bar ? bar.getBoundingClientRect().bottom : 0,
        notice: rect(document.querySelector('[data-testid="model-notice"]')),
        noticeText: (document.querySelector('[data-testid="model-notice"]')?.textContent ?? '').trim(),
        presetLabel: rect(document.querySelector('label.form-label[for="model-preset"]')),
        preset: rect(document.getElementById('model-preset')),
        nameLabel: rect(document.querySelector('label.form-label[for="setting-modelName"]')),
        nameCount: document.querySelectorAll('#setting-modelName').length,
        activeId: ae ? ae.id : '',
      };
    });

  const addBtn = (page) => page.getByRole('button', { name: /添加模型配置/ });
  const saveAndWait = async (page) => {
    await page.getByTestId('btn-save').click();
    await page.locator('.status.ok, .status.err').waitFor({ timeout: 15000 });
    await sleep(500);
  };

  // ==================== T1 新建态不渲染「配置名称」 ====================
  {
    const page = await freshRegular();
    await addBtn(page).click();
    await sleep(800);
    const nameCount = await page.locator('#setting-modelName').count();
    const presetCount = await page.locator('[data-testid="model-preset"]').count();
    const noticeText = (await page.locator('[data-testid="model-notice"]').textContent().catch(() => '')) ?? '';
    rec.record(
      'T1 新建态无配置名称字段（preset 在、引导行在）',
      nameCount === 0 && presetCount === 1 && noticeText.includes('请选择厂家'),
      `nameCount=${nameCount} presetCount=${presetCount} notice="${noticeText.slice(0, 30)}"`,
    );
    // ==================== T2 手填本机地址保存 → 卡片名 = 模型名 ====================
    try {
      await page.locator('[data-testid="llm-base-url"]').fill(LLM_URL);
      await page.locator('[data-testid="llm-api-key"]').fill(LLM_KEY);
      await page.locator('[data-testid="llm-model"]').fill('qa-name-model');
      await saveAndWait(page);
      await sleep(400);
      const state = await readProfiles(page);
      const nameFieldBack = await page.locator('#setting-modelName').count();
      const nameVal = nameFieldBack ? await page.locator('#setting-modelName').inputValue() : null;
      const ok =
        state.profiles.length === 1 && state.profiles[0].name === 'qa-name-model' &&
        state.activeId === state.profiles[0].id && nameFieldBack === 1 && nameVal === 'qa-name-model';
      rec.record(
        'T2 手填地址保存→卡片名=模型名+使用中+保存后回编辑态名称回填',
        ok,
        `profiles=${JSON.stringify(state.profiles.map((p) => ({ name: p.name, model: p.model })))} active=${state.activeId === state.profiles[0]?.id} 编辑态名称框=${JSON.stringify(nameVal)}`,
      );
    } catch (e) {
      rec.record('T2 手填地址保存→卡片名=模型名+使用中+保存后回编辑态名称回填', false, String(e).slice(0, 200));
    }

    // ==================== T3 下拉选套餐保存 → 卡片名 = 套餐标签 ====================
    try {
      await addBtn(page).click(); // 刚保存过，无未保存修改 → 直接进新建态
      await sleep(800);
      const nameCount = await page.locator('#setting-modelName').count();
      await page.locator('[data-testid="model-preset"]').selectOption({ label: 'DeepSeek（官方）' });
      await sleep(400);
      await page.locator('[data-testid="llm-api-key"]').fill('sk-qa-deepseek');
      await page.locator('[data-testid="llm-model"]').fill('deepseek-qa-name');
      await saveAndWait(page);
      const state = await readProfiles(page);
      const hit = state.profiles.find((p) => p.model === 'deepseek-qa-name');
      // 回执断言：保存条向用户明示自动生成的名称（「已保存，并已切换为使用中「…」」）
      const receipt = ((await page.locator('.settings-savebar .status').textContent().catch(() => '')) ?? '').trim();
      const receiptOk = /已保存/.test(receipt) && receipt.includes('DeepSeek（官方）');
      rec.record(
        'T3 下拉选套餐保存→卡片名=套餐标签+回执含名称',
        nameCount === 0 && !!hit && hit.name === 'DeepSeek（官方）' && receiptOk,
        `新建态名称框=${nameCount} 命中=${JSON.stringify(hit ? { name: hit.name, model: hit.model } : null)} 回执="${receipt.slice(0, 60)}"`,
      );
    } catch (e) {
      rec.record('T3 下拉选套餐保存→卡片名=套餐标签', false, String(e).slice(0, 200));
    }

    // ==================== T4 先选 A 再改选 B 保存 → 卡片名 = B ====================
    try {
      await addBtn(page).click();
      await sleep(800);
      await page.locator('[data-testid="model-preset"]').selectOption({ label: 'DeepSeek（官方）' });
      await sleep(400);
      await page.locator('[data-testid="model-preset"]').selectOption({ label: '智谱（国内版）' });
      await sleep(400);
      await page.locator('[data-testid="llm-api-key"]').fill('sk-qa-zhipu');
      await page.locator('[data-testid="llm-model"]').fill('zhipu-qa-name');
      await saveAndWait(page);
      const state = await readProfiles(page);
      const hit = state.profiles.find((p) => p.model === 'zhipu-qa-name');
      rec.record(
        'T4 换套餐（DeepSeek→智谱）保存→卡片名=最后所选套餐标签',
        !!hit && hit.name === '智谱（国内版）' && hit.name !== 'DeepSeek（官方）',
        `命中=${JSON.stringify(hit ? { name: hit.name, model: hit.model } : null)}`,
      );
    } catch (e) {
      rec.record('T4 换套餐（DeepSeek→智谱）保存→卡片名=最后所选套餐标签', false, String(e).slice(0, 200));
    }

    // ==================== T4b 手填命中唯一套餐的预设地址保存 → 卡片名 = 被识别套餐标签 ====================
    // 「下拉所示套餐」口径的可执行证据：手填识别与下拉选择命名完全一致。
    // 无外网请求：常规页保存不做连接测试，预设域名只走 chrome.permissions.contains（浏览器内部判定）；
    // 用例期间监听页面请求，断言全部为本机/扩展来源（见块尾断言）。
    try {
      await addBtn(page).click();
      await sleep(800);
      const reqs = [];
      const reqHandler = (r) => reqs.push(r.url());
      page.on('request', reqHandler);
      await page.locator('[data-testid="llm-base-url"]').fill('https://api.deepseek.com');
      await sleep(500);
      const detectedShown = await page.locator('[data-testid="model-preset"]').inputValue();
      await page.locator('[data-testid="llm-api-key"]').fill('sk-qa-deepseek');
      await page.locator('[data-testid="llm-model"]').fill('deepseek-qa-detected');
      await saveAndWait(page);
      page.off('request', reqHandler);
      const state = await readProfiles(page);
      const hit = state.profiles.find((p) => p.model === 'deepseek-qa-detected');
      const external = reqs.filter((u) => !u.startsWith('chrome-extension://') && !u.startsWith('http://127.0.0.1'));
      rec.record(
        'T4b 手填识别套餐保存→卡片名=被识别套餐标签（与 T3 下拉所选一致）',
        detectedShown === 'DeepSeek|DeepSeek（官方）' && !!hit && hit.name === 'DeepSeek（官方）' &&
          external.length === 0,
        `识别后下拉=${JSON.stringify(detectedShown)} 命中=${JSON.stringify(hit ? { name: hit.name, model: hit.model } : null)} T3下拉所选卡名=DeepSeek（官方） 非本机请求数=${external.length}`,
      );
    } catch (e) {
      rec.record('T4b 手填识别套餐保存→卡片名=被识别套餐标签（与 T3 下拉所选一致）', false, String(e).slice(0, 200));
    }

    // ==================== T5 编辑态：显示名称/改名生效/清空保存自动命名 ====================
    // 0.4.4 口径：名称 =「厂家／套餐」下拉当前所示套餐标签。对 T4b 的 DeepSeek 卡（手填
    // api.deepseek.com 识别为「DeepSeek（官方）」）操作：编辑载入后下拉显示该套餐（URL
    // 识别重推 planSel），清空名称保存后卡片名 = 该套餐标签。按模型定位卡片（T4b 保存后
    // 使用中置顶，first() 不再稳定指向目标卡）
    try {
      const targetCard = () => page.locator('[data-testid="profile-card"]', { hasText: 'deepseek-qa-detected' }).first();
      await targetCard().getByRole('button', { name: /^编辑$/ }).click();
      await sleep(800);
      const nameCount = await page.locator('#setting-modelName').count();
      const loaded = await page.locator('#setting-modelName').inputValue();
      await page.locator('#setting-modelName').fill('我的主力配置');
      await saveAndWait(page);
      const st1 = await readProfiles(page);
      const renamed = st1.profiles.find((p) => p.model === 'deepseek-qa-detected');
      // 再进编辑态，清空名称保存 → 自动规则（下拉所示套餐标签）
      await targetCard().getByRole('button', { name: /^编辑$/ }).click();
      await sleep(800);
      const presetShown = await page.locator('[data-testid="model-preset"]').inputValue();
      await page.locator('#setting-modelName').fill('');
      await saveAndWait(page);
      const st2 = await readProfiles(page);
      const cleared = st2.profiles.find((p) => p.model === 'deepseek-qa-detected');
      rec.record(
        'T5 编辑态名称字段显示/改名生效/清空保存自动命名（下拉所示套餐口径）',
        nameCount === 1 && loaded === 'DeepSeek（官方）' && !!renamed && renamed.name === '我的主力配置' &&
          !!cleared && cleared.name === 'DeepSeek（官方）',
        `编辑态名称框数=${nameCount} 载入值=${JSON.stringify(loaded)} 改名后=${JSON.stringify(renamed ? renamed.name : null)} 编辑载入后下拉=${JSON.stringify(presetShown)} 清空保存后=${JSON.stringify(cleared ? cleared.name : null)}（期望=下拉所示套餐 DeepSeek（官方））`,
      );
    } catch (e) {
      rec.record('T5 编辑态名称字段显示/改名生效/清空保存自动命名（下拉所示套餐口径）', false, String(e).slice(0, 200));
    }
    await page.close();
  }

  // ==================== T6 「添加模型配置」落点：聚焦 model-preset + 几何口径 ====================
  {
    const page = await freshRegular();
    await seedMany(page, 14);
    await expandAll(page);
    const y0 = (await landingProbe(page)).y;
    await addBtn(page).dispatchEvent('click');
    await sleep(2500);
    const st = await landingProbe(page);
    const floor = Math.max(50, st.barBottom) - 1;
    const noticeOk = !!st.notice && st.notice.top >= floor && st.notice.bottom <= st.vh && st.noticeText.length > 0;
    const presetOk = !!st.presetLabel && !!st.preset && st.presetLabel.top >= floor && st.preset.bottom <= st.vh;
    const focusedOk = st.activeId === 'model-preset';
    const moved = st.y - y0 > 50;
    rec.record(
      `T6 添加落点：preset 聚焦+引导行/首字段完整可见（floor=${floor.toFixed(0)} notice.top=${st.notice ? st.notice.top.toFixed(1) : 'n/a'} presetLabel.top=${st.presetLabel ? st.presetLabel.top.toFixed(1) : 'n/a'} preset.bottom=${st.preset ? st.preset.bottom.toFixed(1) : 'n/a'} y=${y0}→${st.y} active=${st.activeId} 名称框数=${st.nameCount}）`,
      noticeOk && presetOk && focusedOk && moved && st.nameCount === 0,
      `noticeOk=${noticeOk} presetOk=${presetOk} focusedOk=${focusedOk} moved=${moved} noticeText="${st.noticeText.slice(0, 24)}"`,
    );
    await page.screenshot({ path: path.join(SHOTS, 'pname-044-t6-add-landing.png') });

    // ==================== T7 卡片「编辑」入口落点仍是「配置名称」 ====================
    try {
      await page.reload();
      await page.getByTestId('btn-save').waitFor({ timeout: 8000 });
      await sleep(400);
      await expandAll(page);
      await page.getByTestId('profile-card').nth(13).getByTestId('profile-edit').dispatchEvent('click');
      await sleep(2500);
      const st2 = await landingProbe(page);
      const floor2 = Math.max(50, st2.barBottom) - 1;
      const nameOk = st2.nameCount === 1 && !!st2.nameLabel && st2.nameLabel.top >= floor2 && st2.nameLabel.bottom <= st2.vh;
      rec.record(
        `T7 编辑落点仍为配置名称（nameLabel.top=${st2.nameLabel ? st2.nameLabel.top.toFixed(1) : 'n/a'} nameLabel.bottom=${st2.nameLabel ? st2.nameLabel.bottom.toFixed(1) : 'n/a'} floor=${floor2.toFixed(0)} active=${st2.activeId} y=${st2.y}）`,
        nameOk && st2.activeId === 'setting-modelName',
      );
      await page.screenshot({ path: path.join(SHOTS, 'pname-044-t7-edit-landing.png') });
    } catch (e) {
      rec.record('T7 编辑落点仍为配置名称', false, String(e).slice(0, 200));
    }
    await page.close();
  }

  // ==================== T8 向导第①步两次换套餐 → 建卡名 = 最后所选套餐 ====================
  // 「下一步」自动测试须打到本机 mock：选套餐后手填 mock 地址（下拉所选套餐按
  // 既有语义保留，planSource 仍为 user），命名按最后所选套餐标签生成
  {
    const page = await freshWizard();
    try {
      await page.locator('[data-testid="model-preset"]').selectOption({ label: 'DeepSeek（官方）' });
      await sleep(400);
      await page.locator('[data-testid="model-preset"]').selectOption({ label: '智谱（国内版）' });
      await sleep(400);
      await page.locator('[data-testid="llm-base-url"]').fill(LLM_URL);
      await page.locator('[data-testid="llm-api-key"]').fill(LLM_KEY);
      await page.locator('[data-testid="llm-model"]').fill('qa-wizard-model');
      await page.getByTestId('btn-wizard-next').click();
      await page.getByTestId('btn-wizard-skip-rest').waitFor({ state: 'visible', timeout: 20000 });
      await sleep(600);
      const state = await readProfiles(page);
      const hit = state.profiles.find((p) => p.model === 'qa-wizard-model');
      rec.record(
        'T8 向导第①步换套餐建卡→卡片名=最后所选套餐标签',
        state.profiles.length === 1 && !!hit && hit.name === '智谱（国内版）' && state.activeId === hit?.id,
        `profiles=${JSON.stringify(state.profiles.map((p) => ({ name: p.name, model: p.model })))} active=${state.activeId === hit?.id} key=${mask(LLM_KEY)}`,
      );
    } catch (e) {
      rec.record('T8 向导第①步换套餐建卡→卡片名=最后所选套餐标签', false, String(e).slice(0, 200));
    }
    await page.close();
  }
} finally {
  await ctx.close().catch(() => {});
  await new Promise((r) => llmServer.close(r));
  fs.rmSync(profile, { recursive: true, force: true });
}

process.exit(rec.finish() ? 0 : 1);
