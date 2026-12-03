// rel3 真机验证（阶段三·U1-U5 UI 与阅读 + F1-F4 首次配置）：
//  1) 调宽持久化：拖拽左缘 → 宽度变化且锚定不溢出视口 → 重开恢复
//  2) GFM 表格渲染（含 HTML 注入转义与列对齐）
//  3) 上滚不拉回：流式中把消息区拉到中部 → 后续增量不自动回底
//  4) 回答操作栏常显（无 hover opacity=1）+ 复制按钮可用（剪贴板断言）
//  5) 「⋯」菜单收纳：btn-history/btn-tasks/btn-settings 在菜单内可达，btn-new-chat/btn-collapse 常显
//  6) 干净配置进入向导走完三步（AI 测试通过 + REST 测试通过 + 完成页数据说明）
//  7) 仅填 AI 时向导允许跳过 Obsidian
//  8) 高级设置默认折叠、展开可编辑，保存后回读（含脏标记出现/消失）
//  9) 验证状态：LLM 测试通过 → 已验证；修改模型名 → 待重新验证
// 9b) 仅改 LLM/REST API Key → 立即待重新验证；保存+刷新仍待重新验证；用新 key 重测恢复已验证；
//     清空 key 不显示已验证；填回原 key（未重测）状态恢复已验证
// 9c) 旧版 verifyState（无 apiKeyFp 指纹）：设置页打开不报错，LLM/REST 均显示待重新验证
// 10) 任务台预览切换：Markdown 表格在预览态渲染、编辑态内容保留
// 全程 mock LLM / mock REST，不碰真实 key 与 127.0.0.1:27123。
// 状态说明（2026-12-03）：本套件自 A3 面板迁移起在第 1 项即中断（`.ps-input`、`.msg.ai .bubble` 等旧选择器已不存在），
// 被测构建与基线构建同样 EXIT 2，属历史基线差异；第 6/7 项的向导断言已按 0.4.3 语义改写（直接点「下一步」自动测试、
// 断言模型配置卡片而非 ps.settings 的 AI 字段），但在整套选择器迁移之前不会被执行到。向导的现行验收以 wizard-043-e2e 为准。
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('rel3');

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

// ---------- mock LLM：tbl（表格回复）/ slow（长慢速流）/ ok ----------
const llmState = { mode: 'ok' };
let llmPort = await freePort();
const TBL_REPLY = [
  '表格测试回复 MRKTBL：',
  '',
  '| 列A | 列B | 列C |',
  '| --- | :---: | ---: |',
  '| alpha | beta | 123 |',
  '| <img src=x onerror=alert(1)> | **加粗** | 999 |',
  '',
  '表格之后的一段文字。',
].join('\n');
const llmServer = http.createServer((req, res) => {
  if (!req.url.startsWith('/v1/chat/completions')) {
    res.writeHead(404);
    res.end();
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    let marker = 'NOMARK';
    try {
      const parsed = JSON.parse(body || '{}');
      const users = (parsed.messages ?? []).filter((m) => m.role === 'user');
      const m = (users.at(-1)?.content ?? '').match(/MRK[0-9A-Z]+/);
      if (m) marker = m[0];
    } catch { /* ignore */ }
    let reply;
    let interval = 10;
    if (llmState.mode === 'tbl') reply = TBL_REPLY;
    else if (llmState.mode === 'slow') {
      reply = Array.from({ length: 40 }, (_, i) => `慢速段落${i + 1}：内容逐段到达，验证上滚不被拉回。`).join('\n\n');
      interval = 150;
    } else reply = `回答完成。关于 ${marker}：第一要点；第二要点；第三要点。`;
    const chunks = reply.match(/.{1,40}/gs) ?? [reply];
    let timer = null;
    let closed = false;
    res.on('close', () => {
      closed = true;
      if (timer) clearInterval(timer);
    });
    res.on('error', () => {
      closed = true;
      if (timer) clearInterval(timer);
    });
    let i = 0;
    timer = setInterval(() => {
      if (closed) {
        clearInterval(timer);
        return;
      }
      if (i >= chunks.length) {
        clearInterval(timer);
        send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      send({ choices: [{ delta: { content: chunks[i] } }] });
      i++;
    }, interval);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));
console.log(`[rel3] mock LLM on http://127.0.0.1:${llmPort}/v1`);

// ---------- mock Obsidian Local REST ----------
let restPort = await freePort();
const restServer = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url ?? '/');
  if (req.method === 'GET' && url === '/vault/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(['11_Generate/']));
    return;
  }
  if (req.method === 'GET' && url.startsWith('/vault/')) {
    res.writeHead(404);
    res.end('{"error":"not found"}');
    return;
  }
  if (req.method === 'PUT' && url.startsWith('/vault/')) {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      res.writeHead(200);
      res.end('ok');
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
restServer.on('clientError', () => undefined);
restServer.on('error', (e) => console.log('[rest-mock] server error:', e.code ?? String(e)));
await new Promise((r) => restServer.listen(restPort, '127.0.0.1', r));
console.log(`[rel3] mock REST on http://127.0.0.1:${restPort}`);

// ---------- 静态页服务 ----------
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], {
  stdio: 'ignore',
});
// 就绪探测：8787 可访问再继续（端口残留 TIME_WAIT/旧进程时避免白跑）
{
  const ping = async () => {
    try { const r = await fetch('http://127.0.0.1:8787/a.html', { signal: AbortSignal.timeout(800) }); return r.ok; }
    catch { return false; }
  };
  const t0 = Date.now();
  while (!(await ping())) {
    if (Date.now() - t0 > 6000) throw new Error('静态页服务 8787 未就绪（检查残留 server.mjs 进程）');
    await new Promise((r) => setTimeout(r, 300));
  }
}

// 快速连续跑套件时，上一轮 Edge 可能残留并占用 profile → 清理仅使用本测试 profile 的进程后重试
async function launchEdgeWithRetry() {
  try {
    return await L.launchEdge();
  } catch (e) {
    console.log('[rel3] 首次启动失败（profile 占用？），清理测试 profile 的 Edge 进程后重试…');
    const { execFileSync } = await import('node:child_process');
    try {
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*PageSquire*qa*tmp*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ],
        { stdio: 'ignore' },
      );
    } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 4000));
    return L.launchEdge();
  }
}
const ctx = await launchEdgeWithRetry();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await ctx
    .grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:8787' })
    .catch(() => ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined));

  const seedSettings = (extra = {}) =>
    ctrl.evaluate(async (cfg) => {
      await chrome.storage.local.set({ 'ps.settings': cfg, 'ps.ui': { floatingVisible: true } });
    }, {
      llmBaseUrl: `http://127.0.0.1:${llmPort}/v1`,
      llmApiKey: 'mock-key',
      llmModel: 'mock-model',
      restPort,
      restApiKey: 'mock-rest-key',
      noteDir: '11_Generate/.ps-rel3/',
      tagRulesPath: '',
      sessionRetentionDays: 30,
      autoExpand: false,
      archiveRawSubtitle: false,
      transcribePromptOverride: '',
      previewBeforeWrite: true,
      ...extra,
    });
  const clearStorage = () =>
    ctrl.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.t.'));
      rm.push('ps.sessions', 'ps.tasks', 'ps.taskOrder', 'ps.activeSessionId');
      await chrome.storage.local.remove(rm);
    });
  const readAll = () => ctrl.evaluate(async () => chrome.storage.local.get(null));
  await seedSettings();
  await clearStorage();

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => {
    pageErrors.push(String(e));
    console.log('[pageerror]', String(e).slice(0, 200));
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitHost = async (p) => {
    for (let i = 0; i < 24; i++) {
      const ok = await p
        .evaluate(() => !!document.getElementById('__pagesquire_host__'))
        .catch(() => false);
      if (ok) return true;
      await p.waitForTimeout(250);
    }
    return false;
  };
  const showFloating = async (p) => {
    if (!(await waitHost(p))) throw new Error('content script host 未出现');
    if ((await p.getByTestId('ps-panel').count()) === 1) return;
    await ctrl.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
      const t = tabs.find((x) => x.url === url);
      if (t) await chrome.tabs.sendMessage(t.id, { type: 'ui.show' });
    }, p.url());
    await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  };
  const ask = async (p, question) => {
    await p.locator('.ps-input').fill(question);
    await p.getByTestId('btn-send').click();
  };
  const sessionsIn = (store) =>
    Object.entries(store)
      .filter(([k]) => k.startsWith('ps.s.'))
      .map(([, v]) => v)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  const waitReply = async (marker, timeoutMs = 40000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const st = await readAll();
      const s = sessionsIn(st)[0];
      const ai = s ? [...s.messages].reverse().find((m) => m.role === 'assistant') : null;
      if (ai && !ai.error && (ai.content ?? '').includes(marker)) return ai;
      await sleep(200);
    }
    return null;
  };

  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);

  // ============ 1. 表格渲染（转义 + 对齐） ============
  llmState.mode = 'tbl';
  await ask(page, '表格问题 MRKTBL');
  const aiT = await waitReply('MRKTBL');
  await sleep(400);
  const tblInfo = await page
    .locator('.msg.ai .bubble')
    .last()
    .evaluate((el) => {
      const table = el.querySelector('table');
      const ths = table ? [...table.querySelectorAll('thead th')] : [];
      const imgs = el.querySelectorAll('img').length;
      const text = el.textContent ?? '';
      return {
        hasTable: !!table,
        thCount: ths.length,
        th2Align: ths[1] ? ths[1].style.textAlign : '',
        lastTdAlign: table ? (table.querySelectorAll('tbody td')[2]?.style.textAlign ?? '') : '',
        imgs,
        injectEscaped: text.includes('<img src=x'),
        boldRendered: !!el.querySelector('strong'),
      };
    });
  rec.record(
    'gfm-table-rendered-safe',
    !!aiT &&
      tblInfo.hasTable &&
      tblInfo.thCount === 3 &&
      tblInfo.th2Align === 'center' &&
      tblInfo.lastTdAlign === 'right' &&
      tblInfo.imgs === 0 &&
      tblInfo.injectEscaped &&
      tblInfo.boldRendered,
    JSON.stringify(tblInfo),
  );
  await L.shot(page, 'rel3-01-table.png');

  // ============ 2. 操作栏常显 + 复制可用 ============
  const opacity = await page
    .locator('.msg.ai .actions')
    .last()
    .evaluate((el) => getComputedStyle(el).opacity);
  await page.getByTestId('btn-copy').last().click();
  await sleep(400);
  const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
  const toastText = await page
    .getByTestId('ps-toast')
    .textContent()
    .catch(() => '');
  rec.record(
    'actions-visible-and-copy',
    opacity === '1' && (/表格测试回复/.test(clip ?? '') || /已复制/.test(toastText ?? '')),
    JSON.stringify({ opacity, clipHead: (clip ?? '').slice(0, 20), toast: (toastText ?? '').slice(0, 10) }),
  );

  // ============ 3. 「⋯」菜单收纳 ============
  const directNewChat = await page.getByTestId('btn-new-chat').count();
  const directCollapse = await page.getByTestId('btn-collapse').count();
  await page.getByTestId('btn-menu').click();
  await page.getByTestId('ps-menu').waitFor({ timeout: 4000 });
  const menuHist = await page.getByTestId('btn-history').count();
  const menuTasks = await page.getByTestId('btn-tasks').count();
  const menuSettings = await page.getByTestId('btn-settings').count();
  await page.getByTestId('btn-history').click();
  const drawerShown = await page.getByTestId('ps-drawer').count();
  const menuClosedAfterClick = (await page.getByTestId('ps-menu').count()) === 0;
  await page.getByTestId('ps-drawer').locator('button').first().click(); // 返回
  await sleep(300);
  rec.record(
    'header-menu-collects-entries',
    directNewChat === 1 && directCollapse === 1 && menuHist === 1 && menuTasks === 1 && menuSettings === 1 && drawerShown === 1 && menuClosedAfterClick,
    JSON.stringify({ directNewChat, directCollapse, menuHist, menuTasks, menuSettings, drawerShown, menuClosedAfterClick }),
  );
  await L.shot(page, 'rel3-03-header-menu.png');

  // ============ 4. 上滚不拉回 ============
  llmState.mode = 'slow';
  await ask(page, '滚动问题 MRKSCROLL');
  // 等到有输出且仍在流式
  for (let i = 0; i < 60; i++) {
    const cursor = await page.locator('.cursor').count().catch(() => 0);
    const len = await page
      .locator('.msg.ai .bubble')
      .last()
      .evaluate((el) => el.textContent?.length ?? 0)
      .catch(() => 0);
    if (cursor === 1 && len > 200) break;
    await sleep(150);
  }
  // 拉到中部（触发 scroll 事件 → 贴底=false）；同时打元素标签与事件记录器诊断
  await page.locator('.messages').evaluate((el) => {
    el.__token = 'A';
    el.__log = [];
    el.addEventListener('scroll', () => el.__log.push({ top: el.scrollTop, sh: el.scrollHeight }));
    el.scrollTop = Math.floor(el.scrollHeight / 2);
  });
  await sleep(300);
  const posMid = await page.locator('.messages').evaluate((el) => el.scrollTop);
  await waitReply('慢速段落40', 60000); // 流完成（后续增量不再拉回）
  await sleep(600);
  const posEnd = await page
    .locator('.messages')
    .evaluate((el) => ({
      top: el.scrollTop,
      away: el.scrollHeight - el.scrollTop - el.clientHeight,
      nb: el.getAttribute('data-nb'),
      token: el.__token ?? 'GONE',
      log: (el.__log || []).slice(0, 20),
    }));
  rec.record(
    'scroll-not-yanked',
    // 核心语义：用户上滚后不被拉回底部（away>48 且未向下滚动跟随）。
    // 注：完成态重渲染存在一次内容高度瞬时收缩（见 dev-fix-report 已知限制），
    // 浏览器会把 scrollTop 向上夹紧（top 变小）——不属于"拉回底部"，不判失败。
    posEnd.away > 48 && posEnd.top <= posMid + 8,
    JSON.stringify({ posMid, posEndTop: posEnd.top, awayFromBottom: posEnd.away, nb: posEnd.nb, token: posEnd.token, events: posEnd.log }),
  );

  // ============ 5. 调宽持久化 + 锚定 ============
  const handle = await page.getByTestId('btn-resize').boundingBox();
  const widthBefore = await page.getByTestId('ps-panel').getAttribute('data-width');
  await page.mouse.move(handle.x + 3, handle.y + 120);
  await page.mouse.down();
  await page.mouse.move(handle.x - 117, handle.y + 120, { steps: 6 });
  await page.mouse.up();
  await sleep(300);
  const widthAfter = await page.getByTestId('ps-panel').getAttribute('data-width');
  const panelBox = await page.getByTestId('ps-panel').boundingBox();
  const inViewport =
    panelBox.x >= 0 && panelBox.x + panelBox.width <= 1280 + 1 && Math.abs(panelBox.width - Number(widthAfter)) < 2;
  // 重开恢复
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);
  await sleep(500);
  const widthRestored = await page.getByTestId('ps-panel').getAttribute('data-width');
  rec.record(
    'panel-width-persist',
    Number(widthBefore) === 400 &&
      Math.abs(Number(widthAfter) - 520) < 6 &&
      inViewport &&
      Math.abs(Number(widthRestored) - Number(widthAfter)) < 6,
    JSON.stringify({ widthBefore, widthAfter, widthRestored, inViewport }),
  );
  await L.shot(page, 'rel3-05-resized.png');
  llmState.mode = 'ok';

  // ============ 6. 干净配置 → 向导三步走完 ============
  // 0.4.3：模型配置落模型档案（ps.settings 不再含 AI 字段）；进向导前清掉模型档案与向导态
  const wipeModelProfiles = () =>
    ctrl.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(
        Object.keys(all).filter(
          (k) => k.startsWith('ps.modelProfile') || ['ps.settings', 'ps.wizardDone', 'ps.verifyState', 'ps.wizardDraft'].includes(k),
        ),
      );
      const sync = await chrome.storage.sync.get(null);
      await chrome.storage.sync.remove(Object.keys(sync).filter((k) => k.startsWith('ps.modelProfile')));
    });
  // 当前使用的模型配置（档案可能落 local 或 sync 区，两区都查；密钥不落输出）
  const readActiveProfile = () =>
    ctrl.evaluate(async () => {
      const local = await chrome.storage.local.get(['ps.modelProfiles.local', 'ps.modelProfiles.meta']);
      const meta = local['ps.modelProfiles.meta'] ?? {};
      const all = [
        ...(local['ps.modelProfiles.local'] ?? []),
        ...Object.entries(await chrome.storage.sync.get(null))
          .filter(([k]) => k.startsWith('ps.modelProfile.'))
          .map(([, p]) => p),
      ];
      const p = all.find((x) => x.id === meta.activeId) ?? null;
      return p ? { model: p.model, baseUrl: p.baseUrl, hasKey: !!p.apiKey } : null;
    });
  await wipeModelProfiles();
  const opt1 = await L.openExtPage(ctx, extId, 'options.html');
  await opt1.getByTestId('opt-wizard').waitFor({ timeout: 6000 });
  // 0.4.3：步骤①「下一步」直接可点并自动测试——通过即建卡+设为使用中+清空 AI 表单+进入第②步
  const nextEnabledStep1 = !(await opt1.getByTestId('btn-wizard-next').isDisabled());
  await opt1.getByTestId('llm-base-url').fill(`http://127.0.0.1:${llmPort}/v1`);
  await opt1.getByTestId('llm-api-key').fill('mock-key');
  await opt1.getByTestId('llm-model').fill('mock-model');
  await opt1.getByTestId('btn-wizard-next').click();
  await opt1.getByTestId('btn-wizard-skip-rest').waitFor({ timeout: 15000 });
  // 第②步 REST（「下一步」自动测试通过进入第③步）
  await opt1.getByTestId('rest-port').fill(String(restPort));
  await opt1.getByTestId('rest-api-key').fill('mock-rest-key');
  await opt1.getByTestId('btn-wizard-next').click();
  // 第③步 数据说明 + 完成
  await opt1.getByTestId('data-scope').waitFor({ timeout: 15000 });
  const scopeText = await opt1.getByTestId('data-scope').textContent();
  const skipNoteCount = await opt1.getByTestId('wizard-skip-note').count(); // 步骤①已通过 → 不显示「跳过了 AI 连接」
  await opt1.getByTestId('btn-wizard-finish').click();
  await opt1.getByTestId('btn-save').waitFor({ timeout: 6000 }); // 常规页
  const wizardGone = (await opt1.getByTestId('opt-wizard').count()) === 0;
  const st6 = await readAll();
  const wizardDone6 = st6['ps.wizardDone'];
  const active6 = await readActiveProfile();
  const formCleared6 =
    (await opt1.getByTestId('llm-base-url').inputValue()) === '' && (await opt1.getByTestId('llm-model').inputValue()) === '';
  rec.record(
    'wizard-full-flow',
    nextEnabledStep1 &&
      wizardGone &&
      wizardDone6 === true &&
      st6['ps.wizardDraft'] === undefined &&
      !!active6 &&
      active6.model === 'mock-model' &&
      active6.baseUrl === `http://127.0.0.1:${llmPort}/v1` &&
      active6.hasKey &&
      formCleared6 &&
      st6['ps.settings']?.restPort === restPort &&
      skipNoteCount === 0 &&
      /数据发送范围/.test(scopeText ?? '') &&
      /127\.0\.0\.1/.test(scopeText ?? ''),
    JSON.stringify({ nextEnabledStep1, wizardGone, wizardDone6, activeModel: active6?.model ?? null, draftCleared: st6['ps.wizardDraft'] === undefined, formCleared: formCleared6, restPort: st6['ps.settings']?.restPort, skipNoteCount }),
  );
  await L.shot(opt1, 'rel3-06-wizard-done.png');

  // ============ 7. 仅填 AI → 允许跳过 Obsidian ============
  await wipeModelProfiles();
  const opt2 = await L.openExtPage(ctx, extId, 'options.html');
  await opt2.getByTestId('opt-wizard').waitFor({ timeout: 6000 });
  await opt2.getByTestId('llm-base-url').fill(`http://127.0.0.1:${llmPort}/v1`);
  await opt2.getByTestId('llm-api-key').fill('mock-key');
  await opt2.getByTestId('llm-model').fill('mock-model');
  await opt2.getByTestId('btn-wizard-next').click(); // 自动测试通过 → 建卡并进入第②步
  await opt2.getByTestId('btn-wizard-skip-rest').waitFor({ timeout: 15000 });
  await opt2.getByTestId('btn-wizard-skip-rest').click(); // 跳过 Obsidian
  await opt2.getByTestId('data-scope').waitFor({ timeout: 5000 });
  await opt2.getByTestId('btn-wizard-finish').click();
  await opt2.getByTestId('btn-save').waitFor({ timeout: 6000 });
  const st7 = await readAll();
  const active7 = await readActiveProfile();
  rec.record(
    'wizard-skip-rest',
    st7['ps.wizardDone'] === true && active7?.model === 'mock-model' && st7['ps.settings']?.restApiKey === '' && st7['ps.wizardDraft'] === undefined,
    JSON.stringify({ wizardDone: st7['ps.wizardDone'], activeModel: active7?.model ?? null, restKey: st7['ps.settings']?.restApiKey, draftCleared: st7['ps.wizardDraft'] === undefined }),
  );

  // ============ 8. 高级折叠 + 保存回读 + 脏标记 ============
  const opt3 = await L.openExtPage(ctx, extId, 'options.html');
  await opt3.getByTestId('btn-save').waitFor({ timeout: 6000 });
  const dirtyBefore = await opt3.getByTestId('dirty-mark').count();
  const advanced = opt3.getByTestId('advanced-section');
  const openBefore = await advanced.getAttribute('open');
  await advanced.locator('summary').click();
  await sleep(200);
  const noteDir = opt3.getByTestId('note-dir');
  const noteDirVisible = await noteDir.isVisible();
  await noteDir.fill('11_Generate/.ps-rel3-edited/');
  const dirtyAfter = await opt3.getByTestId('dirty-mark').count();
  await opt3.getByTestId('btn-save').click();
  await opt3.locator('.status.ok').waitFor({ timeout: 8000 });
  const dirtySaved = await opt3.getByTestId('dirty-mark').count();
  // 重开回读
  await opt3.reload();
  await opt3.getByTestId('btn-save').waitFor({ timeout: 6000 });
  const readback = await opt3.getByTestId('note-dir').inputValue();
  rec.record(
    'advanced-fold-dirty-save',
    dirtyBefore === 0 &&
      openBefore === null &&
      noteDirVisible &&
      dirtyAfter === 1 &&
      dirtySaved === 0 &&
      readback === '11_Generate/.ps-rel3-edited/',
    JSON.stringify({ dirtyBefore, openBefore: openBefore === null, noteDirVisible, dirtyAfter, dirtySaved, readback }),
  );
  await L.shot(opt3, 'rel3-08-advanced.png');

  // ============ 9. 验证状态（通过 → 已验证；改字段 → 待重新验证） ============
  const opt4 = await L.openExtPage(ctx, extId, 'options.html');
  await opt4.getByTestId('btn-save').waitFor({ timeout: 6000 });
  const verifyLlm1 = await opt4.getByTestId('verify-llm').textContent().catch(() => '');
  await opt4.getByTestId('llm-model').fill('mock-model-changed');
  const verifyLlm2 = await opt4.getByTestId('verify-llm').textContent().catch(() => '');
  // REST：先填回 mock 端口并测试通过 → 已验证
  await opt4.getByTestId('rest-port').fill(String(restPort));
  await opt4.getByTestId('rest-api-key').fill('mock-rest-key');
  await opt4.getByTestId('btn-test').click();
  await opt4.getByTestId('verify-rest').filter({ hasText: '已验证' }).waitFor({ timeout: 15000 });
  const verifyRestOk = await opt4.getByTestId('verify-rest').textContent();
  rec.record(
    'verify-state-transitions',
    /已验证/.test(verifyLlm1 ?? '') && /待重新验证/.test(verifyLlm2 ?? '') && /已验证/.test(verifyRestOk ?? ''),
    JSON.stringify({ verifyLlm1: (verifyLlm1 ?? '').slice(0, 30), verifyLlm2: (verifyLlm2 ?? '').slice(0, 30), verifyRestOk: (verifyRestOk ?? '').slice(0, 30) }),
  );
  await L.shot(opt4, 'rel3-09-verify.png');

  // ============ 9b. 仅改 API Key → 立即待重新验证；保存+刷新仍待重新验证；新 key 重测恢复 ============
  // 存量（9 节结束时）：settings = mock 默认（mock-key / mock-rest-key），verifyState 带 9/7 节写入的指纹记录
  const opt5 = await L.openExtPage(ctx, extId, 'options.html');
  await opt5.getByTestId('btn-save').waitFor({ timeout: 6000 });
  await sleep(300);
  // --- LLM 路径 ---
  await opt5.getByTestId('btn-llm-test').click();
  await opt5.getByTestId('verify-llm').filter({ hasText: '已验证' }).waitFor({ timeout: 15000 });
  const kbLlmOk = await opt5.getByTestId('verify-llm').textContent();
  // 只改 LLM API Key（地址/模型不动）→ 立即待重新验证
  await opt5.getByTestId('llm-api-key').fill('mock-key-rotated');
  await sleep(400);
  const kbLlmStale = await opt5.getByTestId('verify-llm').textContent();
  // 保存 → 刷新页面 → 仍待重新验证（不恢复旧验证状态）
  await opt5.getByTestId('btn-save').click();
  await opt5.locator('.status.ok').waitFor({ timeout: 8000 });
  await opt5.reload();
  await opt5.waitForLoadState('domcontentloaded');
  await opt5.getByTestId('btn-save').waitFor({ timeout: 6000 });
  await sleep(400);
  const kbLlmReload = await opt5.getByTestId('verify-llm').textContent();
  // 用新 key 重测 → 已验证（记录携带新指纹）
  await opt5.getByTestId('btn-llm-test').click();
  await opt5.getByTestId('verify-llm').filter({ hasText: '已验证' }).waitFor({ timeout: 15000 });
  const kbLlmRetest = await opt5.getByTestId('verify-llm').textContent();
  // 清空 key → 不允许已验证；再填回新 key（未重测）→ 指纹重新匹配 → 恢复已验证
  await opt5.getByTestId('llm-api-key').fill('');
  await sleep(400);
  const kbLlmEmpty = await opt5.getByTestId('verify-llm').textContent();
  await opt5.getByTestId('llm-api-key').fill('mock-key-rotated');
  await sleep(400);
  const kbLlmRestore = await opt5.getByTestId('verify-llm').textContent();
  rec.record(
    'key-only-invalidates-llm',
    /已验证/.test(kbLlmOk ?? '') &&
      /待重新验证/.test(kbLlmStale ?? '') &&
      /待重新验证/.test(kbLlmReload ?? '') &&
      /已验证/.test(kbLlmRetest ?? '') &&
      /待重新验证/.test(kbLlmEmpty ?? '') &&
      /已验证/.test(kbLlmRestore ?? ''),
    JSON.stringify({
      ok: (kbLlmOk ?? '').slice(0, 24),
      stale: (kbLlmStale ?? '').slice(0, 24),
      reload: (kbLlmReload ?? '').slice(0, 24),
      retest: (kbLlmRetest ?? '').slice(0, 24),
      empty: (kbLlmEmpty ?? '').slice(0, 24),
      restore: (kbLlmRestore ?? '').slice(0, 24),
    }),
  );
  await L.shot(opt5, 'rel3-09b-key-only-llm.png');
  // --- REST 路径（单独覆盖） ---
  // 注意：第⑦步向导"跳过 REST"后，存储中 restPort=27123 / restApiKey=''（默认值）。
  // 必须先填回 mock 端口与 key 再测——否则会探测真实 127.0.0.1:27123，违反 harness 约束。
  await opt5.getByTestId('rest-port').fill(String(restPort));
  await opt5.getByTestId('rest-api-key').fill('mock-rest-key');
  await opt5.getByTestId('btn-test').click();
  await opt5.getByTestId('verify-rest').filter({ hasText: '已验证' }).waitFor({ timeout: 15000 });
  const kbRestOk = await opt5.getByTestId('verify-rest').textContent();
  await opt5.getByTestId('rest-api-key').fill('mock-rest-key-rotated');
  await sleep(400);
  const kbRestStale = await opt5.getByTestId('verify-rest').textContent();
  await opt5.getByTestId('btn-save').click();
  await opt5.locator('.status.ok').waitFor({ timeout: 8000 });
  await opt5.reload();
  await opt5.waitForLoadState('domcontentloaded');
  await opt5.getByTestId('btn-save').waitFor({ timeout: 6000 });
  await sleep(400);
  const kbRestReload = await opt5.getByTestId('verify-rest').textContent();
  await opt5.getByTestId('btn-test').click();
  await opt5.getByTestId('verify-rest').filter({ hasText: '已验证' }).waitFor({ timeout: 15000 });
  const kbRestRetest = await opt5.getByTestId('verify-rest').textContent();
  // 同时核对：REST key 变更期间，未变的 LLM 验证状态保持（9b LLM 已验证仍在）
  const kbLlmUnaffected = await opt5.getByTestId('verify-llm').textContent();
  rec.record(
    'key-only-invalidates-rest',
    /已验证/.test(kbRestOk ?? '') &&
      /待重新验证/.test(kbRestStale ?? '') &&
      /待重新验证/.test(kbRestReload ?? '') &&
      /已验证/.test(kbRestRetest ?? '') &&
      /已验证/.test(kbLlmUnaffected ?? ''),
    JSON.stringify({
      ok: (kbRestOk ?? '').slice(0, 24),
      stale: (kbRestStale ?? '').slice(0, 24),
      reload: (kbRestReload ?? '').slice(0, 24),
      retest: (kbRestRetest ?? '').slice(0, 24),
      llmUnaffected: (kbLlmUnaffected ?? '').slice(0, 24),
    }),
  );
  await L.shot(opt5, 'rel3-09b-key-only-rest.png');

  // ============ 9c. 旧版 verifyState（无指纹字段）兼容 ============
  // 种旧结构记录（baseUrl/model/port 与已保存 settings 完全一致、仅缺 apiKeyFp）
  // → 打开设置页不报错，且 LLM/REST 均显示待重新验证
  await ctrl.evaluate(async (ports) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.verifyState': {
        llm: { at: Date.now(), ok: true, baseUrl: cur.llmBaseUrl ?? '', model: cur.llmModel ?? '' },
        rest: { at: Date.now(), ok: true, port: cur.restPort ?? ports.restPort },
      },
    });
  }, { restPort });
  const opt6Errors = [];
  const opt6 = await ctx.newPage();
  opt6.on('pageerror', (e) => opt6Errors.push(String(e)));
  await opt6.goto(`chrome-extension://${extId}/options.html`);
  await opt6.waitForLoadState('domcontentloaded');
  await opt6.getByTestId('btn-save').waitFor({ timeout: 6000 });
  await sleep(500);
  const lgLlm = await opt6.getByTestId('verify-llm').textContent().catch(() => '');
  const lgRest = await opt6.getByTestId('verify-rest').textContent().catch(() => '');
  rec.record(
    'legacy-verify-state-compat',
    /待重新验证/.test(lgLlm ?? '') &&
      /待重新验证/.test(lgRest ?? '') &&
      !/已验证 ·/.test(lgLlm ?? '') &&
      !/已验证 ·/.test(lgRest ?? '') &&
      opt6Errors.length === 0,
    JSON.stringify({
      llm: (lgLlm ?? '').slice(0, 24),
      rest: (lgRest ?? '').slice(0, 24),
      errors: opt6Errors.slice(0, 2),
    }),
  );
  await L.shot(opt6, 'rel3-09c-legacy-verify.png');

  // 收尾：把被改乱的设置恢复为 mock 可用（后续 rel1/rel2 复跑各自会重种）
  await seedSettings();
  await opt1.close().catch(() => {});
  await opt2.close().catch(() => {});
  await opt3.close().catch(() => {});
  await opt4.close().catch(() => {});
  await opt5.close().catch(() => {});
  await opt6.close().catch(() => {});

  // ============ 10. 任务台预览切换渲染表格 ============
  const t10 = {
    id: 't_rel3_preview',
    bvid: 'BV1rel3preview',
    page: 1,
    title: '预览表格测试',
    status: 'review',
    createdAt: Date.now() - 5000,
    updatedAt: Date.now() - 5000,
    attempts: 1,
    noteBody: ['预览正文：', '', '| 甲 | 乙 |', '| --- | ---: |', '| x | 1 |', '', '<script>alert(1)</script>'].join('\n'),
    draftTags: [],
    draftLinks: [],
  };
  await ctrl.evaluate(async (task) => {
    const cur = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? [];
    await chrome.storage.local.set({ ['ps.t.' + task.id]: task, 'ps.tasks': [...cur, task.id] });
  }, t10);
  const popup = await L.openExtPage(ctx, extId, 'popup.html');
  await popup.getByTestId('task-row').first().waitFor({ timeout: 8000 });
  const row10 = popup.locator('[data-testid="task-row"][data-status="review"]').first();
  await row10.getByTestId('btn-review').click();
  await popup.getByTestId('review-editor').waitFor({ timeout: 5000 });
  await popup.getByTestId('btn-preview-toggle').click();
  await popup.getByTestId('rev-preview').waitFor({ timeout: 5000 });
  const prevInfo = await popup.getByTestId('rev-preview').evaluate((el) => ({
    hasTable: !!el.querySelector('table'),
    align: el.querySelector('tbody td:last-child')?.style.textAlign ?? '',
    scripts: el.querySelectorAll('script').length,
    text: (el.textContent ?? '').includes('<script>'),
  }));
  await popup.getByTestId('btn-preview-toggle').click(); // 切回编辑
  const backToEdit = await popup.getByTestId('review-body').inputValue();
  rec.record(
    'preview-toggle-table',
    prevInfo.hasTable && prevInfo.align === 'right' && prevInfo.scripts === 0 && prevInfo.text && /预览正文/.test(backToEdit),
    JSON.stringify({ ...prevInfo, backToEdit: backToEdit.slice(0, 10) }),
  );
  await L.shot(popup, 'rel3-10-preview.png');

  const noErr = pageErrors.length === 0;
  rec.record('no-page-errors', noErr, JSON.stringify({ errors: pageErrors.slice(0, 2) }));

  await ctrl.close().catch(() => {});
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch {}
  server.kill();
  process.exit(2);
}
server.kill();
process.exit(rec.finish() ? 0 : 1);
