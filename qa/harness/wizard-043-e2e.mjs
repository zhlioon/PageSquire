// 0.4.3 首次配置向导端到端套件（无头 Edge + 独立临时 profile + 本地 mock LLM / mock Obsidian REST）
// 覆盖需求（设置 → 首次配置向导）：
//   · 填写内容自动暂存草稿（关页再进来内容保留；草稿仅落本机 storage.local，含 Key 不进 sync）
//   · 「下一步」直接可点并自动测试——通过 → 生成模型配置卡片 + 设为当前使用的模型 + 清空配置填写 → 进入下一步；
//     不通过 → 不生成卡片、保留填写、留在本步并提示
//   · 第 2 步 Obsidian 同原则（通过 → 保存并进入下一步；不通过 → 保留填写留本步）
//   · 「暂时跳过」保留填写内容；「测试模型连接」按钮保留作自测
//   · 草稿在测试通过或走完向导后清理；点「跳过」则填写内容继续保留
//   · 第 1/2 步通过后关闭页面重开，回到离开时的步骤继续
//   · 决策点：跳过第 1 步但已填写时，「开始使用」不把未经测试的配置建卡（测试通过才建卡），
//     填写内容转为常规页「AI 模型」表单的未保存修改（可继续测试并保存，或经丢弃确认层丢弃）
// API Key 断言只输出掩码。
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from './node_modules/playwright-core/index.mjs';
import { DIST, makeRecorder } from './lib.mjs';

const rec = makeRecorder('wizard-043-e2e');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-043-wizard-'));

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

// ---------- mock LLM（OpenAI 兼容 SSE；mode: ok / 401；延迟 400ms 让「正在测试连接…」可观察） ----------
const llmState = { mode: 'ok' };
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
      if (llmState.mode === '401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key provided (mock)' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      send({ choices: [{ delta: { content: 'pong' } }] });
      send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    }, 400);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));

// ---------- mock Obsidian Local REST（GET /vault/，Bearer 校验；延迟同上） ----------
const REST_KEY = 'qa-rest-mock-key-0123456789abcdef';
const restPort = await freePort();
const restServer = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/vault/' || req.url === '/')) {
    const auth = req.headers.authorization === `Bearer ${REST_KEY}`;
    setTimeout(() => {
      if (!auth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid authorization header' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(['11_Generate/']));
    }, 400);
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => restServer.listen(restPort, '127.0.0.1', r));

const LLM_URL = `http://127.0.0.1:${llmPort}/v1`;
const LLM_KEY = 'sk-qa-mock-key-1234567890abcdef';
const LLM_MODEL = 'qa-mock-model';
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

  /** 清空全部 ps.* 存储（local 与 sync 两区——模型配置默认走 storage.sync，不清会残留） */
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

  /** 打开设置页并等首帧初始化落定（向导或常规页任一出现）：后续的清存储/种数据必须排在其后，
   *  否则页面初始化（initializeModelProfiles）会读到旧值并在清存储之后回写档案，造成偶发不进向导 */
  const openSettled = async () => {
    const page = await open();
    await Promise.race([
      page.getByTestId('opt-wizard').waitFor({ timeout: 8000 }).catch(() => {}),
      page.getByTestId('btn-save').waitFor({ timeout: 8000 }).catch(() => {}),
    ]);
    await sleep(300);
    return page;
  };

  /** 全新安装：打开 → 清存储 → 重载 → 停在向导 */
  const fresh = async () => {
    const page = await openSettled();
    await wipe(page);
    await page.reload();
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    return page;
  };

  const STEP_TESTID = { 1: 'btn-wizard-skip-llm', 2: 'btn-wizard-skip-rest', 3: 'btn-wizard-finish', 0: 'btn-save' };
  const stepOf = async (page) => {
    for (const step of [1, 2, 3]) if ((await page.getByTestId(STEP_TESTID[step]).count()) > 0) return step;
    return 0; // 常规页
  };
  const waitStep = (page, step, timeout = 15000) =>
    page.getByTestId(STEP_TESTID[step]).waitFor({ state: 'visible', timeout });

  /** 读向导草稿（脱敏：apiKey 只回布尔与长度） */
  const readDraft = (page) =>
    page.evaluate(async () => {
      const d = (await chrome.storage.local.get('ps.wizardDraft'))['ps.wizardDraft'];
      if (!d) return null;
      return {
        step: d.step,
        hasLlm: !!d.llm,
        llm: d.llm
          ? { baseUrl: d.llm.baseUrl, apiKeyLen: (d.llm.apiKey || '').length, model: d.llm.model, planSource: d.llm.planSource ?? null, urlSource: d.llm.urlSource ?? null }
          : null,
        rest: d.rest ? { port: d.rest.port, apiKeyLen: (d.rest.apiKey || '').length } : null,
      };
    });

  /** 读模型配置（与 getModelProfiles 同口径：meta.sync 决定读 sync 区还是 local 区；key 脱敏） */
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
        profiles: src.map((p) => ({ id: p.id, name: p.name, model: p.model, baseUrl: p.baseUrl, protocol: p.protocol, hasKey: !!p.apiKey })),
        activeId: meta.activeId,
        sync: meta.sync !== false,
      };
    });

  const readDone = (page) => page.evaluate(async () => (await chrome.storage.local.get('ps.wizardDone'))['ps.wizardDone']);
  const readSettings = (page) => page.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {});
  const syncHasDraft = (page) => page.evaluate(async () => Object.keys(await chrome.storage.sync.get(null)).includes('ps.wizardDraft'));

  /** 关闭页面并断言是否出现 beforeunload 警示（出现即 accept；dialog 事件可能晚于 close 返回，多等一会） */
  const closeWithUnloadCheck = async (page) => {
    let dialogSeen = false;
    page.once('dialog', (d) => {
      dialogSeen = true;
      d.accept().catch(() => {});
    });
    await page.close({ runBeforeUnload: true }).catch(() => {});
    await sleep(1500);
    return dialogSeen;
  };

  const fillLlmStep = async (page, { url = LLM_URL, key = LLM_KEY, model = LLM_MODEL } = {}) => {
    await page.locator('[data-testid=llm-base-url]').fill(url);
    await page.locator('[data-testid=llm-api-key]').fill(key);
    await page.locator('[data-testid=llm-model]').fill(model);
  };
  const readAiForm = async (page) => ({
    url: await page.locator('[data-testid=llm-base-url]').inputValue(),
    key: await page.locator('[data-testid=llm-api-key]').inputValue(),
    model: await page.locator('[data-testid=llm-model]').inputValue(),
  });

  // ==================== T1 新装进入向导第①步 ====================
  {
    const ctrl = await fresh();
    const step = await stepOf(ctrl);
    rec.record('T1-new-install-enters-wizard-step1', step === 1, `step=${step}`);
    await ctrl.close();
  }

  // ==================== T2 「下一步」始终可点；必填为空就地提示并定位 ====================
  {
    const ctrl = await fresh();
    const enabledWhenEmpty = !(await ctrl.getByTestId('btn-wizard-next').isDisabled());
    await ctrl.getByTestId('btn-wizard-next').click();
    await ctrl.locator('.field-error').first().waitFor({ timeout: 3000 });
    await sleep(300); // 等定位聚焦（60ms 延时）落定
    const errCount = await ctrl.locator('.field-error').count();
    const step = await stepOf(ctrl);
    const focusedId = await ctrl.evaluate(() => document.activeElement?.id ?? '');
    rec.record(
      'T2-next-always-enabled-empty-fields-inline-error',
      enabledWhenEmpty && step === 1 && errCount >= 2 && focusedId === 'setting-llmBaseUrl',
      `enabled=${enabledWhenEmpty}, errCount=${errCount}, focused=${focusedId}, step=${step}`,
    );
    await ctrl.close();
  }

  // ==================== T3 草稿自动暂存 + 关页无警示 + 重开恢复 ====================
  {
    const ctrl = await fresh();
    await fillLlmStep(ctrl);
    await sleep(700); // 防抖 300ms + 写入
    const draft = await readDraft(ctrl);
    const draftInSync = await syncHasDraft(ctrl);
    const dialogSeen = await closeWithUnloadCheck(ctrl);
    const ctrl2 = await open();
    await ctrl2.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    const form = await readAiForm(ctrl2);
    // 手填地址（未命中预设）恢复后下拉回到「自定义（手动填写）」
    const presetVal = await ctrl2.locator('[data-testid=model-preset]').inputValue();
    const step = await stepOf(ctrl2);
    rec.record(
      'T3-draft-autosave-close-no-warning-restore',
      draft?.hasLlm && draft.step === 1 && draft.llm.baseUrl === LLM_URL && draft.llm.apiKeyLen === LLM_KEY.length && draft.llm.urlSource === 'manual' &&
        !draftInSync && !dialogSeen && step === 1 && form.url === LLM_URL && form.key === LLM_KEY && form.model === LLM_MODEL && presetVal === '',
      `draft=${JSON.stringify(draft?.llm)}, draftInSync=${draftInSync}, dialog=${dialogSeen}, step=${step}, form=${JSON.stringify({ ...form, key: mask(form.key) })}, presetSel="${presetVal}"`,
    );
    await ctrl2.close();
  }

  // ==================== T3b 套餐显式选择恢复后下拉一致 ====================
  {
    const ctrl = await fresh();
    await ctrl.locator('[data-testid=model-preset]').selectOption({ label: 'DeepSeek（官方）' });
    await sleep(400);
    const urlAfterPick = await ctrl.locator('[data-testid=llm-base-url]').inputValue();
    await ctrl.locator('[data-testid=llm-api-key]').fill('sk-dashscope-test-abcdef');
    await ctrl.locator('[data-testid=llm-model]').fill('deepseek-flash');
    await sleep(700);
    const draft = await readDraft(ctrl);
    await ctrl.close();
    const ctrl2 = await open();
    await ctrl2.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    const selVal = await ctrl2.locator('[data-testid=model-preset]').inputValue();
    const form = await readAiForm(ctrl2);
    const ok =
      draft?.llm?.planSource === 'user' && draft?.llm?.urlSource === 'preset' &&
      selVal === 'DeepSeek|DeepSeek（官方）' && form.url === urlAfterPick && form.url.includes('deepseek') &&
      form.key === 'sk-dashscope-test-abcdef' && form.model === 'deepseek-flash';
    rec.record(
      'T3b-plan-selection-restored-consistent',
      ok,
      `planSource=${draft?.llm?.planSource}, urlSource=${draft?.llm?.urlSource}, sel=${selVal}, url=${form.url}, key=${mask(form.key)}`,
    );
    await ctrl2.close();
  }

  // ==================== T4 第①步「下一步」自动测试通过：建卡 + 使用中 + 清空填写 + 清稿 + 进第②步 ====================
  {
    llmState.mode = 'ok';
    const ctrl = await fresh();
    await fillLlmStep(ctrl);
    await sleep(500);
    await ctrl.getByTestId('btn-wizard-next').click();
    // 期间按钮转「正在测试连接…」并防重复
    const busyText = (await ctrl.getByTestId('btn-wizard-next').textContent().catch(() => '')) ?? '';
    const busyDisabled = await ctrl.getByTestId('btn-wizard-next').isDisabled().catch(() => true);
    await waitStep(ctrl, 2);
    await sleep(600);
    const state = await readProfiles(ctrl);
    const draft = await readDraft(ctrl);
    const draftInSync = await syncHasDraft(ctrl);
    const aiFormStillShown = (await ctrl.locator('[data-testid=llm-base-url]').count()) > 0;
    const ok =
      /正在测试连接/.test(busyText) && busyDisabled &&
      state.profiles.length === 1 && state.activeId === state.profiles[0]?.id &&
      state.profiles[0]?.model === LLM_MODEL && state.profiles[0]?.baseUrl === LLM_URL && state.profiles[0]?.hasKey &&
      state.profiles[0]?.name === LLM_MODEL && // 名称留空 → 回退模型名
      !draft?.hasLlm && draft?.step === 2 && !draftInSync;
    rec.record(
      'T4-next-auto-test-pass-creates-active-profile-clears-draft',
      ok,
      `busy="${busyText.trim()}" disabled=${busyDisabled}, profiles=${JSON.stringify(state.profiles.map((p) => ({ name: p.name, model: p.model })))}, active=${state.activeId === state.profiles[0]?.id}, draft=${JSON.stringify(draft)}, draftInSync=${draftInSync}, step2AiFormShown=${aiFormStillShown}`,
    );

    // ==================== W1 第①步通过后关页重开 → 回到第②步（不回第①步、不进常规页） ====================
    const dialogSeen = await closeWithUnloadCheck(ctrl);
    const ctrl2 = await open();
    await ctrl2.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    const stepReopen = await stepOf(ctrl2);
    const draftReopen = await readDraft(ctrl2);
    const cards = await ctrl2.getByTestId('profile-card').count();
    rec.record(
      'W1-step1-passed-reopen-resumes-at-step2',
      !dialogSeen && stepReopen === 2 && draftReopen?.step === 2 && !draftReopen?.hasLlm && cards === 0,
      `dialog=${dialogSeen}, step=${stepReopen}, draft=${JSON.stringify(draftReopen)}, cards=${cards}`,
    );
    await ctrl2.close();
  }

  // ==================== T5 自动测试失败(401)：不建卡、保留内容、留第①步 ====================
  {
    llmState.mode = '401';
    const ctrl = await fresh();
    await fillLlmStep(ctrl);
    await sleep(500);
    await ctrl.getByTestId('btn-wizard-next').click();
    const failBanner = ctrl.locator('[data-testid=llm-test-result]');
    await failBanner.waitFor({ timeout: 15000 });
    const failMsg = (await failBanner.textContent()) ?? '';
    const state = await readProfiles(ctrl);
    const form = await readAiForm(ctrl);
    const step = await stepOf(ctrl);
    const draft = await readDraft(ctrl);
    rec.record(
      'T5-auto-test-fail-401-keeps-form-no-card',
      /401/.test(failMsg) && state.profiles.length === 0 && form.url === LLM_URL && form.key === LLM_KEY && form.model === LLM_MODEL && step === 1 && draft?.hasLlm,
      `msg="${failMsg.slice(0, 80)}", profiles=${state.profiles.length}, form=${JSON.stringify({ ...form, key: mask(form.key) })}, step=${step}`,
    );
    await ctrl.close();
    llmState.mode = 'ok';
  }

  // ==================== T6 暂时跳过：第①步填写保留；重开回到第②步 ====================
  {
    const ctrl = await fresh();
    await fillLlmStep(ctrl);
    await sleep(700);
    await ctrl.getByTestId('btn-wizard-skip-llm').click();
    await waitStep(ctrl, 2);
    await sleep(700); // 第②步自动暂存写入
    const draftInStep2 = await readDraft(ctrl);
    const dialogSeen = await closeWithUnloadCheck(ctrl);
    const ctrl2 = await open();
    await ctrl2.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    const restoredStep = await stepOf(ctrl2);
    const draftAfterReopen = await readDraft(ctrl2);
    rec.record(
      'T6-skip-keeps-llm-draft-reopens-at-step2',
      draftInStep2?.step === 2 && draftInStep2?.hasLlm && draftInStep2.llm.model === LLM_MODEL && draftInStep2.llm.apiKeyLen === LLM_KEY.length && !dialogSeen &&
        restoredStep === 2 && draftAfterReopen?.hasLlm && draftAfterReopen?.llm?.model === LLM_MODEL && draftAfterReopen?.llm?.apiKeyLen === LLM_KEY.length,
      `draftInStep2=${JSON.stringify(draftInStep2)}, dialog=${dialogSeen}, restoredStep=${restoredStep}, draftAfter=${JSON.stringify(draftAfterReopen?.llm)}`,
    );

    // ==================== T7 第②步自动测试通过：保存端口/Key + 清第②步草稿 + 进第③步 ====================
    await ctrl2.locator('[data-testid=rest-port]').fill(String(restPort));
    await ctrl2.locator('[data-testid=rest-api-key]').fill(REST_KEY);
    await sleep(500);
    await ctrl2.getByTestId('btn-wizard-next').click();
    const busyText = (await ctrl2.getByTestId('btn-wizard-next').textContent().catch(() => '')) ?? '';
    await waitStep(ctrl2, 3);
    const st = await readSettings(ctrl2);
    const draft = await readDraft(ctrl2);
    rec.record(
      'T7-rest-step-auto-test-pass-saves-and-clears-rest-draft',
      /正在测试连接/.test(busyText) && Number(st.restPort) === restPort && st.restApiKey === REST_KEY && !draft?.rest && draft?.step === 3 && !!draft?.hasLlm,
      `busy="${busyText.trim()}", restPort=${st.restPort}, restKey=${mask(st.restApiKey)}, draft=${JSON.stringify(draft)}`,
    );

    // ==================== W2 第②步通过后关页重开 → 回到第③步 ====================
    const dialogSeen2 = await closeWithUnloadCheck(ctrl2);
    const ctrl3 = await open();
    await ctrl3.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    const stepReopen3 = await stepOf(ctrl3);
    rec.record('W2-step2-passed-reopen-resumes-at-step3', !dialogSeen2 && stepReopen3 === 3, `dialog=${dialogSeen2}, step=${stepReopen3}`);

    // ==================== W3 跳过第①步但已填写 → 第③步提示；「开始使用」不建卡、填写转为常规页未保存修改 ====================
    const skipNote = await ctrl3.getByTestId('wizard-skip-note').count();
    const draftNote = await ctrl3.getByTestId('wizard-draft-note').count();
    await ctrl3.getByTestId('btn-wizard-finish').click();
    await ctrl3.getByTestId('btn-save').waitFor({ timeout: 15000 });
    const wizardGone = (await ctrl3.getByTestId('opt-wizard').count()) === 0;
    const done = await readDone(ctrl3);
    const draft3 = await readDraft(ctrl3);
    const draftInSync = await syncHasDraft(ctrl3);
    const state3 = await readProfiles(ctrl3);
    const cards3 = await ctrl3.getByTestId('profile-card').count();
    const form3 = await readAiForm(ctrl3);
    const dirty3 = await ctrl3.getByTestId('dirty-mark').count();
    const st3 = await readSettings(ctrl3);
    rec.record(
      'W3-skip-with-filled-finish-keeps-unsaved-no-card',
      skipNote === 1 && draftNote === 1 && wizardGone && done === true && cards3 === 0 && state3.profiles.length === 0 &&
        form3.url === LLM_URL && form3.key === LLM_KEY && form3.model === LLM_MODEL && dirty3 === 1 &&
        draft3?.step === 1 && draft3?.hasLlm && draft3.llm.apiKeyLen === LLM_KEY.length && !draftInSync && st3.llmApiKey === undefined,
      `notes=${skipNote}/${draftNote}, wizardGone=${wizardGone}, done=${done}, cards=${cards3}, form=${JSON.stringify({ ...form3, key: mask(form3.key) })}, dirty=${dirty3}, draft=${JSON.stringify(draft3)}, draftInSync=${draftInSync}, keyInSettings=${st3.llmApiKey !== undefined}`,
    );

    // ==================== W4 重开：常规页（不回向导），填写仍以未保存修改形式回填 ====================
    await ctrl3.reload();
    await ctrl3.getByTestId('btn-save').waitFor({ timeout: 8000 });
    const wizard4 = await ctrl3.getByTestId('opt-wizard').count();
    const form4 = await readAiForm(ctrl3);
    const dirty4 = await ctrl3.getByTestId('dirty-mark').count();
    const draft4 = await readDraft(ctrl3);
    const cards4 = await ctrl3.getByTestId('profile-card').count();
    rec.record(
      'W4-reopen-regular-page-unsaved-restored',
      wizard4 === 0 && form4.url === LLM_URL && form4.key === LLM_KEY && form4.model === LLM_MODEL && dirty4 === 1 && draft4?.hasLlm && cards4 === 0,
      `wizard=${wizard4}, form=${JSON.stringify({ ...form4, key: mask(form4.key) })}, dirty=${dirty4}, draft=${JSON.stringify(draft4?.llm)}, cards=${cards4}`,
    );

    // ==================== W5 常规页「保存设置」→ 建卡 + 使用中 + 清草稿 + 未保存标记消失 ====================
    await ctrl3.getByTestId('btn-save').click();
    await ctrl3.locator('.status.ok').waitFor({ timeout: 10000 });
    const statusText = (await ctrl3.locator('.status.ok').textContent()) ?? '';
    const state5 = await readProfiles(ctrl3);
    const cards5 = await ctrl3.getByTestId('profile-card').count();
    const active5 = await ctrl3.getByTestId('profile-active').count();
    const cardText = (await ctrl3.getByTestId('profile-card').first().textContent().catch(() => '')) ?? '';
    const dirty5 = await ctrl3.getByTestId('dirty-mark').count();
    const draft5 = await readDraft(ctrl3);
    rec.record(
      'W5-save-leftover-creates-active-card-clears-draft',
      /已保存/.test(statusText) && cards5 === 1 && active5 === 1 && state5.activeId === state5.profiles[0]?.id &&
        state5.profiles[0]?.model === LLM_MODEL && state5.profiles[0]?.baseUrl === LLM_URL && cardText.includes(LLM_MODEL) && dirty5 === 0 && draft5 === null,
      `status="${statusText.trim()}", cards=${cards5}, active=${active5}, profile=${JSON.stringify(state5.profiles.map((p) => p.model))}, dirty=${dirty5}, draft=${JSON.stringify(draft5)}`,
    );
    await ctrl3.reload();
    await ctrl3.getByTestId('btn-save').waitFor({ timeout: 8000 });
    const form5 = await readAiForm(ctrl3);
    const dirty5r = await ctrl3.getByTestId('dirty-mark').count();
    const wizard5 = await ctrl3.getByTestId('opt-wizard').count();
    rec.record(
      'W5b-after-save-reopen-clean-regular-page',
      wizard5 === 0 && form5.url === '' && form5.model === '' && form5.key === '' && dirty5r === 0,
      `wizard=${wizard5}, form=${JSON.stringify({ ...form5, key: mask(form5.key) })}, dirty=${dirty5r}`,
    );
    await ctrl3.close();
  }

  // ==================== T7b 第②步失败路径：保留内容留本步、不落盘 ====================
  {
    const ctrl = await fresh();
    await ctrl.getByTestId('btn-wizard-skip-llm').click();
    await waitStep(ctrl, 2);
    await ctrl.locator('[data-testid=rest-port]').fill(String(restPort + 7)); // 无服务端口
    await ctrl.locator('[data-testid=rest-api-key]').fill('wrong-key');
    await ctrl.getByTestId('btn-wizard-next').click();
    await ctrl.getByText(/无法连接|Local REST API/).first().waitFor({ timeout: 15000 });
    const failText = (await ctrl.getByText(/无法连接|Local REST API/).first().textContent().catch(() => '')) ?? '';
    const step = await stepOf(ctrl);
    const portVal = await ctrl.locator('[data-testid=rest-port]').inputValue();
    const keyVal = await ctrl.locator('[data-testid=rest-api-key]').inputValue();
    const st = await readSettings(ctrl);
    const notSaved = Number(st.restPort ?? 27123) !== restPort + 7;
    rec.record(
      'T7b-rest-step-auto-test-fail-keeps-form-stays',
      step === 2 && Number(portVal) === restPort + 7 && keyVal === 'wrong-key' && notSaved && /无法连接|Local REST API/.test(failText),
      `fail="${failText.slice(0, 60)}", step=${step}, port=${portVal}, key=${mask(keyVal)}, notSaved=${notSaved}`,
    );
    await ctrl.close();
  }

  // ==================== T8 全程通过（第②步跳过）→ 完成：草稿清空、卡片使用中、填写区为空 ====================
  {
    llmState.mode = 'ok';
    const ctrl = await fresh();
    await fillLlmStep(ctrl);
    await sleep(500);
    await ctrl.getByTestId('btn-wizard-next').click();
    await waitStep(ctrl, 2);
    await sleep(600);
    await ctrl.getByTestId('btn-wizard-skip-rest').click();
    await waitStep(ctrl, 3);
    await sleep(400);
    const skipNote = await ctrl.getByTestId('wizard-skip-note').count(); // 第①步已通过 → 不显示「跳过了 AI 连接」
    const draftNote = await ctrl.getByTestId('wizard-draft-note').count();
    await ctrl.getByTestId('btn-wizard-finish').click();
    await ctrl.getByTestId('btn-save').waitFor({ timeout: 15000 });
    const wizardGone = (await ctrl.getByTestId('opt-wizard').count()) === 0;
    const done = await readDone(ctrl);
    const draft = await readDraft(ctrl);
    const state = await readProfiles(ctrl);
    const activeBadge = await ctrl.getByTestId('profile-active').count();
    const cardText = (await ctrl.getByTestId('profile-card').first().textContent().catch(() => '')) ?? '';
    const form = await readAiForm(ctrl);
    const dirty = await ctrl.getByTestId('dirty-mark').count();
    rec.record(
      'T8-finish-after-pass-clears-draft-card-active-form-empty',
      skipNote === 0 && draftNote === 0 && wizardGone && done === true && draft === null && state.profiles.length === 1 && activeBadge === 1 &&
        state.activeId === state.profiles[0]?.id && cardText.includes(LLM_MODEL) && form.url === '' && form.model === '' && form.key === '' && dirty === 0,
      `notes=${skipNote}/${draftNote}, wizardGone=${wizardGone}, done=${done}, draft=${JSON.stringify(draft)}, profiles=${JSON.stringify(state.profiles.map((p) => p.model))}, activeBadge=${activeBadge}, form=${JSON.stringify({ ...form, key: mask(form.key) })}, dirty=${dirty}`,
    );
    await ctrl.close();
  }

  // ==================== W6 遗留未保存修改经丢弃确认层丢弃 → 表单与草稿一并清除 ====================
  {
    const ctrl = await fresh();
    await fillLlmStep(ctrl);
    await sleep(700);
    await ctrl.getByTestId('btn-wizard-skip-llm').click();
    await waitStep(ctrl, 2);
    await ctrl.getByTestId('btn-wizard-skip-rest').click();
    await waitStep(ctrl, 3);
    await ctrl.getByTestId('btn-wizard-finish').click();
    await ctrl.getByTestId('btn-save').waitFor({ timeout: 15000 });
    await ctrl.getByTestId('dirty-mark').waitFor({ timeout: 5000 });
    await ctrl.getByRole('button', { name: '添加模型配置' }).click(); // 带未保存修改的操作 → 丢弃确认层
    await ctrl.getByTestId('discard-confirm').waitFor({ timeout: 5000 });
    const desc = (await ctrl.getByTestId('discard-confirm').textContent()) ?? '';
    await ctrl.getByTestId('btn-discard-confirm').click();
    await sleep(500);
    const form = await readAiForm(ctrl);
    const dirty = await ctrl.getByTestId('dirty-mark').count();
    const draft = await readDraft(ctrl);
    rec.record(
      'W6-discard-leftover-clears-form-and-draft',
      /丢弃/.test(desc) && form.url === '' && form.key === '' && form.model === '' && dirty === 0 && draft === null,
      `desc="${desc.slice(0, 50)}", form=${JSON.stringify({ ...form, key: mask(form.key) })}, dirty=${dirty}, draft=${JSON.stringify(draft)}`,
    );
    await ctrl.reload();
    await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
    const wizardR = await ctrl.getByTestId('opt-wizard').count();
    const formR = await readAiForm(ctrl);
    const dirtyR = await ctrl.getByTestId('dirty-mark').count();
    const draftR = await readDraft(ctrl);
    rec.record(
      'W6b-after-discard-reopen-clean',
      wizardR === 0 && formR.url === '' && dirtyR === 0 && draftR === null,
      `wizard=${wizardR}, url="${formR.url}", dirty=${dirtyR}, draft=${JSON.stringify(draftR)}`,
    );
    await ctrl.close();
  }

  // ==================== W10 遗留未保存修改在常规页被手动清空 ====================
  // 共用前置：跳过第①步（已填写）→ 跳过第②步 → 开始使用 → 常规页出现未保存修改
  const toLeftover = async (ctrl) => {
    await fillLlmStep(ctrl);
    await sleep(700);
    await ctrl.getByTestId('btn-wizard-skip-llm').click();
    await waitStep(ctrl, 2);
    await ctrl.getByTestId('btn-wizard-skip-rest').click();
    await waitStep(ctrl, 3);
    await ctrl.getByTestId('btn-wizard-finish').click();
    await ctrl.getByTestId('btn-save').waitFor({ timeout: 15000 });
    await ctrl.getByTestId('dirty-mark').waitFor({ timeout: 5000 });
  };
  {
    const ctrl = await fresh();
    await toLeftover(ctrl);
    // 只清一部分（模型名）不算丢弃：草稿原样保留
    await ctrl.locator('[data-testid=llm-model]').fill('');
    await sleep(500);
    const draftPartial = await readDraft(ctrl);
    const partialKept = !!draftPartial?.hasLlm && draftPartial.llm.model === LLM_MODEL;
    // 三个 AI 字段全部手动清空 = 丢弃：草稿清除、未保存标记消失
    await ctrl.locator('[data-testid=llm-base-url]').fill('');
    await ctrl.locator('[data-testid=llm-api-key]').fill('');
    await sleep(500);
    const formCleared = await readAiForm(ctrl);
    const dirtyCleared = await ctrl.getByTestId('dirty-mark').count();
    const draftCleared = await readDraft(ctrl);
    rec.record(
      'W10-manual-clear-all-leftover-fields-clears-draft',
      partialKept && formCleared.url === '' && formCleared.key === '' && formCleared.model === '' && dirtyCleared === 0 && draftCleared === null,
      `partialKept=${partialKept} form=${JSON.stringify({ ...formCleared, key: mask(formCleared.key) })} dirty=${dirtyCleared} draft=${JSON.stringify(draftCleared)}`,
    );
    // 重开：不回填、不回向导
    await ctrl.reload();
    await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
    const formR = await readAiForm(ctrl);
    const dirtyR = await ctrl.getByTestId('dirty-mark').count();
    const draftR = await readDraft(ctrl);
    const wizardR = await ctrl.getByTestId('opt-wizard').count();
    rec.record(
      'W10b-after-manual-clear-reopen-not-refilled',
      wizardR === 0 && formR.url === '' && formR.key === '' && formR.model === '' && dirtyR === 0 && draftR === null,
      `wizard=${wizardR}, form=${JSON.stringify({ ...formR, key: mask(formR.key) })}, dirty=${dirtyR}, draft=${JSON.stringify(draftR)}`,
    );
    await ctrl.close();
  }
  // 重开回填的遗留草稿（done=true 路径）手动清空，同样清草稿
  {
    const ctrl = await fresh();
    await toLeftover(ctrl);
    await ctrl.reload();
    await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
    await ctrl.getByTestId('dirty-mark').waitFor({ timeout: 5000 });
    await ctrl.locator('[data-testid=llm-base-url]').fill('');
    await ctrl.locator('[data-testid=llm-api-key]').fill('');
    await ctrl.locator('[data-testid=llm-model]').fill('');
    await sleep(500);
    const dirty = await ctrl.getByTestId('dirty-mark').count();
    const draft = await readDraft(ctrl);
    await ctrl.reload();
    await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
    const formR = await readAiForm(ctrl);
    const draftR = await readDraft(ctrl);
    rec.record(
      'W10c-manual-clear-after-reopen-clears-draft',
      dirty === 0 && draft === null && formR.url === '' && formR.model === '' && draftR === null,
      `dirty=${dirty}, draft=${JSON.stringify(draft)}, reopenUrl="${formR.url}", reopenModel="${formR.model}", reopenDraft=${JSON.stringify(draftR)}`,
    );
    await ctrl.close();
  }

  // ==================== W7 填完立刻点「跳过」：草稿立即落盘（不等 300ms 防抖） ====================
  {
    const ctrl = await fresh();
    await fillLlmStep(ctrl);
    await ctrl.getByTestId('btn-wizard-skip-llm').click();
    await waitStep(ctrl, 2);
    await sleep(150);
    const draft = await readDraft(ctrl);
    rec.record(
      'W7-quick-skip-llm-persists-immediately',
      draft?.step === 2 && draft?.hasLlm && draft.llm.model === LLM_MODEL && draft.llm.apiKeyLen === LLM_KEY.length && draft.llm.baseUrl === LLM_URL,
      `draft=${JSON.stringify(draft)}`,
    );
    await ctrl.locator('[data-testid=rest-port]').fill(String(restPort + 11));
    await ctrl.getByTestId('btn-wizard-skip-rest').click();
    await waitStep(ctrl, 3);
    await sleep(150);
    const draft2 = await readDraft(ctrl);
    rec.record(
      'W7b-quick-skip-rest-persists-step3',
      draft2?.step === 3 && draft2?.rest?.port === restPort + 11 && draft2?.hasLlm,
      `draft=${JSON.stringify(draft2)}`,
    );
    await ctrl.close();
  }

  // ==================== W8 向导内取消勾选「同步模型配置」→ 配置只落本机，不进 sync ====================
  {
    const ctrl = await fresh();
    const syncBox = ctrl.getByRole('checkbox', { name: /通过浏览器同步模型配置/ });
    const checkedByDefault = await syncBox.isChecked();
    await syncBox.uncheck();
    await fillLlmStep(ctrl);
    await sleep(500);
    await ctrl.getByTestId('btn-wizard-next').click();
    await waitStep(ctrl, 2);
    await sleep(600);
    const areas = await ctrl.evaluate(async () => {
      const local = await chrome.storage.local.get(['ps.modelProfiles.local', 'ps.modelProfiles.meta']);
      return {
        localCount: (local['ps.modelProfiles.local'] ?? []).length,
        meta: local['ps.modelProfiles.meta'] ?? {},
        syncProfileKeys: Object.keys(await chrome.storage.sync.get(null)).filter((k) => k.startsWith('ps.modelProfile.')),
      };
    });
    rec.record(
      'W8-sync-unchecked-in-wizard-saves-locally-only',
      checkedByDefault === true && areas.localCount === 1 && areas.meta.sync === false && !!areas.meta.activeId && areas.syncProfileKeys.length === 0,
      `checkedByDefault=${checkedByDefault}, localCount=${areas.localCount}, meta=${JSON.stringify({ sync: areas.meta.sync, hasActive: !!areas.meta.activeId })}, syncProfileKeys=${areas.syncProfileKeys.length}`,
    );
    await ctrl.close();
  }

  // ==================== W9 跳过第①步时留了非法地址 → 「开始使用」被拦回第①步，草稿步骤号同步 ====================
  {
    const ctrl = await fresh();
    await fillLlmStep(ctrl, { url: 'not-a-valid-url' });
    await sleep(700);
    await ctrl.getByTestId('btn-wizard-skip-llm').click();
    await waitStep(ctrl, 2);
    await ctrl.getByTestId('btn-wizard-skip-rest').click();
    await waitStep(ctrl, 3);
    await ctrl.getByTestId('btn-wizard-finish').click();
    await sleep(1000);
    const step = await stepOf(ctrl);
    const errShown = await ctrl.getByText(/请输入有效的/).isVisible().catch(() => false);
    const stored = await readDone(ctrl);
    const draft = await readDraft(ctrl);
    rec.record(
      'W9-invalid-url-in-skipped-fields-blocks-finish-back-to-step1',
      step === 1 && errShown && stored !== true && draft?.step === 1 && draft?.hasLlm,
      `step=${step}, errShown=${errShown}, wizardDone=${stored}, draft=${JSON.stringify(draft)}`,
    );
    await ctrl.close();
  }

  // ==================== T9 老用户（已有模型配置）不进向导 ====================
  {
    const ctrl = await openSettled();
    await wipe(ctrl);
    await ctrl.evaluate(async (cfg) => {
      const pid = 'qa-legacy-user';
      await chrome.storage.local.set({
        'ps.modelProfiles.local': [
          { id: pid, name: '原有模型配置', provider: '自定义', protocol: 'chat-completions', baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model },
        ],
        'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      });
    }, { baseUrl: LLM_URL, apiKey: 'sk-legacy-key', model: 'legacy-model' });
    await ctrl.reload();
    await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
    const wizardCount = await ctrl.getByTestId('opt-wizard').count();
    rec.record('T9-legacy-user-no-wizard', wizardCount === 0, `wizardCount=${wizardCount}`);
    await ctrl.close();
  }

  // ==================== T10 向导态关页无警示（改字段后）；常规页未保存警示不回归 ====================
  {
    const ctrl = await fresh();
    await fillLlmStep(ctrl, { model: 'dirty-tour-model' });
    await sleep(600);
    const wizardDialog = await closeWithUnloadCheck(ctrl);
    const ctrl2 = await openSettled();
    await wipe(ctrl2); // 常规页路径与上一段的向导草稿无关
    await ctrl2.evaluate(async () => {
      await chrome.storage.local.set({ 'ps.wizardDone': true });
    });
    await ctrl2.reload();
    await ctrl2.getByTestId('btn-save').waitFor({ timeout: 8000 });
    await ctrl2.getByTestId('settings-nav-notes').click(); // note-dir 在「笔记与归档」分类
    await ctrl2.locator('[data-testid=note-dir]').fill('11_Generate/.ps-wizard-043/');
    await ctrl2.getByTestId('dirty-mark').waitFor({ timeout: 3000 });
    await sleep(300); // 脏标记先于 beforeunload 监听注册（effect 在提交后的下一帧）落定，再关页
    const regularDialog = await closeWithUnloadCheck(ctrl2);
    rec.record('T10-wizard-close-no-warning-regular-warning-kept', !wizardDialog && regularDialog, `wizardDialog=${wizardDialog}, regularDialog=${regularDialog}`);
  }

  // ==================== T11 自定义域名权限不可用：限时落失败提示不挂死、不建卡 ====================
  {
    const ctrl = await fresh();
    await fillLlmStep(ctrl, { url: 'https://qa-ungrantable.example.invalid/v1', key: 'sk-custom-domain', model: 'm' });
    await ctrl.getByTestId('btn-wizard-next').click();
    const t0 = Date.now();
    const banner = ctrl.locator('[data-testid=llm-test-result]');
    await banner.waitFor({ timeout: 20000 });
    const elapsed = Date.now() - t0;
    const msg = (await banner.textContent()) ?? '';
    const state = await readProfiles(ctrl);
    rec.record(
      'T11-custom-domain-permission-timeout-fail-fast',
      /未授予模型服务访问权限/.test(msg) && elapsed < 16000 && state.profiles.length === 0,
      `msg="${msg.slice(0, 50)}", elapsed=${elapsed}ms, profiles=${state.profiles.length}`,
    );
    await ctrl.close();
  }
} finally {
  await ctx.close().catch(() => {});
  await new Promise((r) => llmServer.close(r));
  await new Promise((r) => restServer.close(r));
  fs.rmSync(profile, { recursive: true, force: true });
}

process.exit(rec.finish() ? 0 : 1);
