// rel1 真机验证（阶段一·功能可靠性 R1-R6）：
//  1) mock 正常流式 → 完成，无 incomplete 标记
//  2) mock 流中途断开（server destroy）→ 按流中断错误呈现，不伪装完成
//  3) mock finish_reason=length → 消息带截断徽标
//  4) 用户停止：流式中点「停止」→ 保留部分内容 + 已停止徽标（非错误气泡）
//  5) 转写超时：伪造任务 + mock 挂起 + 可配置超时（settings.llmTimeoutOverrideMs，仅测试注入）
//     → 任务失败且错误含「超时」、partialBody 保留、failed 可重试（重试后到达 review）
//  6) 写入失败返回语义：REST 不通 → 确认写入 ok:false、任务 failed、编辑态保留；
//     REST 恢复（本地 mock）→ 再确认成功且编辑内容原样落盘
//  7) 多标签页并发：两页同时向两会话发消息（慢速流）→ storage 中两会话消息完整无丢失
//  8) 存储迁移：旧格式（ps.sessions/ps.tasks 为 map）种子 → 重载扩展 → 新键生效、无损、幂等
// 说明：全程使用本地 mock LLM（OpenAI 兼容 SSE）与 mock Obsidian REST，不碰真实 LLM key、
//       不碰 127.0.0.1:27123。超时用例通过 settings.llmTimeoutOverrideMs 缩短为秒级，不真等 10 分钟。
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('rel1');

// ---------- 工具：随机空闲端口 ----------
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

// ---------- mock LLM（OpenAI 兼容 /v1/chat/completions，SSE） ----------
const llmState = { mode: 'ok' }; // ok | length | cut | slow | hang
let llmPort = await freePort();
const llmRequests = [];
const llmServer = http.createServer((req, res) => {
  if (!req.url.startsWith('/v1/chat/completions')) {
    res.writeHead(404);
    res.end();
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let lastUser = '';
    let marker = 'NOMARK';
    try {
      const parsed = JSON.parse(body || '{}');
      const users = (parsed.messages ?? []).filter((m) => m.role === 'user');
      lastUser = users.at(-1)?.content ?? '';
      const m = lastUser.match(/MRK[0-9A-Z]+/);
      if (m) marker = m[0];
    } catch { /* ignore */ }
    llmRequests.push({ marker, mode: llmState.mode });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
    });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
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
    const finish = (reason) => {
      send({ choices: [{ delta: {}, finish_reason: reason }] });
      res.write('data: [DONE]\n\n');
      res.end();
    };
    const replyFor = (tag) =>
      ({
        ok: `回答完成。关于 ${tag}：第一要点；第二要点；第三要点。`,
        length: `截断回答。关于 ${tag} 的论述还没有说完就被打断了，`,
        cut: `中断流回答。关于 ${tag} 的内容只输出了一小部分就会断开`,
        hang: `挂起流部分输出${tag}`,
        slow: `慢速流回答：关于 ${tag} 的完整论述内容，逐段缓慢输出以模拟长生成。`,
      })[llmState.mode] ?? 'ok';
    const reply = replyFor(marker);
    const chunks = reply.match(/.{1,4}/gs) ?? [reply];

    if (llmState.mode === 'hang') {
      // 发 2 个 delta 后挂住不动（等客户端超时 abort）
      send({ choices: [{ delta: { content: `PARTIAL-TIMEOUT-${marker}-` } }] });
      send({ choices: [{ delta: { content: '还在生成' } }] });
      return; // 不 end、不再发
    }
    if (llmState.mode === 'cut') {
      let i = 0;
      timer = setInterval(() => {
        if (closed || i >= 3) {
          clearInterval(timer);
          if (!closed) res.destroy(); // 中途掐断，无 [DONE]
          return;
        }
        send({ choices: [{ delta: { content: chunks[i] ?? '' } }] });
        i++;
      }, 40);
      return;
    }
    const interval = llmState.mode === 'slow' ? 120 : 12;
    const total = llmState.mode === 'slow' ? 40 : 8;
    let i = 0;
    timer = setInterval(() => {
      if (closed) {
        clearInterval(timer);
        return;
      }
      if (i >= total) {
        clearInterval(timer);
        finish(llmState.mode === 'length' ? 'length' : 'stop');
        return;
      }
      send({ choices: [{ delta: { content: chunks[i % chunks.length] ?? '' } }] });
      i++;
    }, interval);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));
console.log(`[rel1] mock LLM on http://127.0.0.1:${llmPort}/v1`);

// ---------- mock Obsidian Local REST ----------
let restPort = await freePort();
const restState = { puts: [], files: new Map() };
const restServer = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url ?? '/');
  if (req.method === 'GET' && url === '/vault/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(['11_Generate/']));
    return;
  }
  if (req.method === 'GET' && url.startsWith('/vault/')) {
    const p = url.slice('/vault/'.length);
    if (restState.files.has(p)) {
      res.writeHead(200);
      res.end(restState.files.get(p));
    } else {
      res.writeHead(404);
      res.end('{"error":"not found"}');
    }
    return;
  }
  if (req.method === 'PUT' && url.startsWith('/vault/')) {
    const p = url.slice('/vault/'.length);
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      restState.puts.push({ path: p, body: b });
      restState.files.set(p, b);
      res.writeHead(200);
      res.end('ok');
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
const restConns = new Set();
restServer.on('connection', (sock) => {
  restConns.add(sock);
  sock.on('close', () => restConns.delete(sock));
});
restServer.on('clientError', () => undefined);
restServer.on('error', (e) => console.log('[rest-mock] server error:', e.code ?? String(e)));
const startRest = () =>
  new Promise((resolve, reject) => {
    if (restServer.listening) return resolve();
    const onL = () => {
      restServer.off('error', onE);
      resolve();
    };
    const onE = (e) => {
      restServer.off('listening', onL);
      reject(e);
    };
    restServer.once('listening', onL);
    restServer.once('error', onE);
    restServer.listen(restPort, '127.0.0.1');
  });
const stopRest = () =>
  new Promise((resolve) => {
    if (!restServer.listening) return resolve();
    // 先掐断 keep-alive 连接，否则 close 回调等不到
    for (const s of restConns) s.destroy();
    restServer.close(() => resolve());
  });

// ---------- 静态页服务 ----------
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], {
  stdio: 'ignore',
});
await new Promise((r) => setTimeout(r, 1200));

// ---------- 浏览器 ----------
const ctx = await L.launchEdge();
async function reloadExtension(extId) {
  const rel = await ctx.newPage();
  await rel.goto(`edge://extensions/?id=${extId}`);
  await rel.waitForTimeout(800);
  await rel.evaluate(
    (id) => new Promise((r) => chrome.developerPrivate.reload(id, { failQuietly: true }, () => r())),
    extId,
  );
  await rel.waitForTimeout(1500);
  await rel.close().catch(() => {});
}

try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  // ---- 初始配置：全部指向 mock，清干净旧数据 ----
  const seedSettings = (extra = {}) =>
    ctrl.evaluate(async (cfg) => {
      await chrome.storage.local.set({
        'ps.settings': cfg,
        'ps.ui': { floatingVisible: true },
      });
    }, {
      llmBaseUrl: `http://127.0.0.1:${llmPort}/v1`,
      llmApiKey: 'mock-key',
      llmModel: 'mock-model',
      restPort,
      restApiKey: 'mock-rest-key',
      noteDir: '11_Generate/.ps-rel1/',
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
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 160)));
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
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** 轮询 storage：任一会话的最后一条助手消息满足 pred（快 mock 下流式光标窗口极短，UI 轮询不可靠） */
  const waitAnyAi = async (pred, timeoutMs = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const st = await readAll();
      for (const s of sessionsIn(st)) {
        const m = [...s.messages].reverse().find((x) => x.role === 'assistant');
        if (m && pred(m)) return m;
      }
      await sleep(200);
    }
    return null;
  };
  /** UI 流式收尾：光标消失（截图/徽标断言前用） */
  const waitCursorGone = async (p, timeoutMs = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if ((await p.locator('.cursor').count().catch(() => 0)) === 0) {
        await sleep(400); // 等回写后的重渲染
        return true;
      }
      await sleep(150);
    }
    return false;
  };
  /** 最后一条 AI 气泡是否为错误样式 */
  const lastBubbleIsError = (p) =>
    p
      .locator('.msg.ai .bubble')
      .last()
      .evaluate((el) => el.classList.contains('error-bubble'))
      .catch(() => true);
  const sessionsIn = (store) =>
    Object.entries(store)
      .filter(([k]) => k.startsWith('ps.s.'))
      .map(([, v]) => v)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  const lastAiOf = (store) => {
    const latest = sessionsIn(store)[0];
    if (!latest) return null;
    return [...latest.messages].reverse().find((m) => m.role === 'assistant') ?? null;
  };

  // ============ 用例 1：正常流式 → 完成，无 incomplete ============
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);
  llmState.mode = 'ok';
  await ask(page, '请回答 MRK1OK 的问题');
  const ai1 = await waitAnyAi((m) => /MRK1OK/.test(m.content ?? '') && !m.error && !m.incomplete);
  await waitCursorGone(page);
  const bubble1Ok = await page
    .locator('.msg.ai .bubble')
    .last()
    .evaluate((el) => el.textContent ?? '')
    .catch(() => '');
  rec.record(
    'mock-ok-stream',
    !!ai1 && /MRK1OK/.test(bubble1Ok) && !(await lastBubbleIsError(page)),
    JSON.stringify({ found: !!ai1, error: ai1?.error, incomplete: ai1?.incomplete, bubbleHasMarker: /MRK1OK/.test(bubble1Ok) }),
  );
  await L.shot(page, 'rel1-01-ok-stream.png');

  // ============ 用例 2：流中途断开 → 按错误呈现，不伪装完成 ============
  llmState.mode = 'cut';
  await ask(page, '请回答 MRK2CUT 的问题');
  const ai2 = await waitAnyAi((m) => /流式传输中断/.test(m.error ?? ''));
  await waitCursorGone(page);
  rec.record(
    'mock-stream-cut-is-error',
    !!ai2 && !ai2.incomplete && (await lastBubbleIsError(page)),
    JSON.stringify({ error: ai2?.error, incomplete: ai2?.incomplete }),
  );
  await L.shot(page, 'rel1-02-stream-cut.png');

  // ============ 用例 3：finish_reason=length → 截断徽标 ============
  llmState.mode = 'length';
  await ask(page, '请回答 MRK3LEN 的问题');
  const ai3 = await waitAnyAi((m) => m.incomplete === 'truncated' && /MRK3LEN/.test(m.content ?? ''));
  await waitCursorGone(page);
  const badge3 = await page.getByTestId('badge-incomplete-truncated').count();
  rec.record(
    'mock-length-truncated-badge',
    !!ai3 && !ai3.error && badge3 === 1 && !(await lastBubbleIsError(page)),
    JSON.stringify({ incomplete: ai3?.incomplete, error: ai3?.error, badge: badge3 }),
  );
  await L.shot(page, 'rel1-03-length-truncated.png');

  // ============ 用例 4：用户停止 → 保留部分 + 已停止徽标（非错误气泡） ============
  llmState.mode = 'slow';
  await ask(page, '请回答 MRK4STOP 的问题');
  // 等到已积累多段输出（≥12 字符，即至少 3 个 delta）且仍在流式（光标在）
  let sawStreaming = false;
  for (let i = 0; i < 80; i++) {
    const cursor = await page.locator('.cursor').count().catch(() => 0);
    const len = await page
      .locator('.msg.ai .bubble')
      .last()
      .evaluate((el) => el.textContent?.length ?? 0)
      .catch(() => 0);
    if (cursor === 1 && len >= 12) {
      sawStreaming = true;
      break;
    }
    await sleep(120);
  }
  const stopBtn = await page.getByTestId('btn-stop').count();
  await page.getByTestId('btn-stop').click();
  const ai4 = await waitAnyAi((m) => m.incomplete === 'stopped' && (m.content ?? '').length >= 12, 15000);
  await waitCursorGone(page, 8000);
  const badge4 = await page.getByTestId('badge-incomplete-stopped').count();
  rec.record(
    'user-stop-keeps-partial',
    sawStreaming &&
      stopBtn === 1 &&
      !!ai4 &&
      !ai4.error &&
      (ai4?.content?.length ?? 0) > 0 &&
      badge4 === 1 &&
      !(await lastBubbleIsError(page)),
    JSON.stringify({
      sawStreaming,
      stopBtn,
      incomplete: ai4?.incomplete,
      error: ai4?.error,
      len: ai4?.content?.length,
      badge: badge4,
    }),
  );
  await L.shot(page, 'rel1-04-user-stop.png');
  llmState.mode = 'ok';

  // ============ 用例 7：多标签页并发（两会话同时慢速流） ============
  const page2 = await ctx.newPage();
  await page2.goto('http://127.0.0.1:8787/b.html');
  await page2.waitForLoadState('domcontentloaded');
  await showFloating(page2);
  // 各页建新会话后交错发送（page1 的会话先有消息，避免被 page2 建会话时的"空会话清理"误删）
  llmState.mode = 'slow';
  await page.getByTestId('btn-new-chat').click();
  await page.waitForTimeout(500);
  await ask(page, '并发问题一 MRK7A'); // 不等回答完成，立即去第二页操作
  await page2.getByTestId('btn-new-chat').click();
  await page2.waitForTimeout(300);
  await ask(page2, '并发问题二 MRK7B');
  const dA = await waitAnyAi((m) => /MRK7A/.test(m.content ?? '') && !m.error && !m.incomplete, 60000);
  const dB = await waitAnyAi((m) => /MRK7B/.test(m.content ?? '') && !m.error && !m.incomplete, 60000);
  await waitCursorGone(page, 30000);
  await waitCursorGone(page2, 30000);
  const st7 = await readAll();
  const sessions7 = sessionsIn(st7);
  const withA = sessions7.filter((s) => s.messages.some((m) => /MRK7A/.test(m.content ?? '')));
  const withB = sessions7.filter((s) => s.messages.some((m) => /MRK7B/.test(m.content ?? '')));
  const aiA = withA[0] ? [...withA[0].messages].reverse().find((m) => m.role === 'assistant') : null;
  const aiB = withB[0] ? [...withB[0].messages].reverse().find((m) => m.role === 'assistant') : null;
  const idx7 = st7['ps.sessions'];
  const bothIndexed =
    Array.isArray(idx7) && withA[0] && idx7.includes(withA[0].id) && withB[0] && idx7.includes(withB[0].id);
  rec.record(
    'multi-tab-concurrent-no-loss',
    !!dA &&
      !!dB &&
      withA.length === 1 &&
      withB.length === 1 &&
      withA[0]?.id !== withB[0]?.id &&
      /MRK7A/.test(aiA?.content ?? '') &&
      !aiA?.error &&
      /MRK7B/.test(aiB?.content ?? '') &&
      !aiB?.error &&
      withA[0].messages.filter((m) => m.role === 'user' && /MRK7A/.test(m.content)).length === 1 &&
      withB[0].messages.filter((m) => m.role === 'user' && /MRK7B/.test(m.content)).length === 1 &&
      bothIndexed,
    JSON.stringify({
      dAok: !!dA,
      dBok: !!dB,
      withA: withA.length,
      withB: withB.length,
      aiAerr: aiA?.error ?? null,
      aiBerr: aiB?.error ?? null,
      idxIsArray: Array.isArray(idx7),
    }),
  );
  await L.shot(page, 'rel1-07-concurrent-tab-a.png');
  await L.shot(page2, 'rel1-07-concurrent-tab-b.png');
  llmState.mode = 'ok';
  await page2.close().catch(() => {});

  // ============ 用例 5：转写超时 → failed + partialBody + 可重试 ============
  // 超时注入：settings.llmTimeoutOverrideMs=3000（产品默认 10 分钟不变，仅测试覆盖）
  // 先切 mock 挂起模式再种任务，杜绝 SW 在 ok 模式窗口内抢先完成转写
  llmState.mode = 'hang';
  await seedSettings({ llmTimeoutOverrideMs: 3000 });
  const t5 = {
    id: 't_rel1_timeout',
    bvid: 'BV1rel1timeout',
    page: 1,
    title: '超时测试视频',
    status: 'queued',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    attempts: 1,
    subtitle: [
      { from: 0, to: 2, content: '第一句测试字幕' },
      { from: 2, to: 4, content: '第二句测试字幕' },
    ],
    subtitleLang: 'zh',
  };
  await ctrl.evaluate(async (task) => {
    await chrome.storage.local.set({ ['ps.t.' + task.id]: task, 'ps.tasks': [task.id] });
  }, t5);
  const waitTask = async (id, pred, timeoutMs = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const t = await ctrl.evaluate(
        async (tid) => (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid],
        id,
      );
      if (t && pred(t)) return t;
      await new Promise((r) => setTimeout(r, 300));
    }
    return null;
  };
  const failed5 = await waitTask(
    t5.id,
    (t) => t.status === 'failed' && /超时/.test(t.error ?? ''),
    25000,
  );
  rec.record(
    'transcribe-timeout-fails',
    !!failed5 && /超时/.test(failed5?.error ?? '') && failed5?.incomplete === 'timeout' && /PARTIAL-TIMEOUT/.test(failed5?.partialBody ?? ''),
    JSON.stringify({
      status: failed5?.status,
      error: failed5?.error,
      incomplete: failed5?.incomplete,
      partialLen: failed5?.partialBody?.length ?? 0,
    }),
  );
  await L.shot(page, 'rel1-05-timeout.png');

  // 重试：恢复正常流 + 恢复默认超时 + REST 起来 → 应到达 review
  llmState.mode = 'ok';
  await seedSettings();
  await startRest();
  const popup = await L.openExtPage(ctx, extId, 'popup.html');
  await popup.getByTestId('task-row').first().waitFor({ timeout: 8000 });
  const retryBtn = popup.locator('[data-testid="task-row"][data-status="failed"] [data-testid="btn-retry"]');
  await retryBtn.first().click();
  const review5 = await waitTask(t5.id, (t) => t.status === 'review', 60000);
  rec.record(
    'timeout-task-retryable',
    !!review5 && (review5?.incomplete ?? null) === null && (review5?.noteBody?.length ?? 0) > 0,
    JSON.stringify({ status: review5?.status, incomplete: review5?.incomplete, bodyLen: review5?.noteBody?.length ?? 0 }),
  );

  // ============ 用例 6：写入失败 → ok:false + 编辑保留 + 重试成功 ============
  const t6 = {
    id: 't_rel1_write',
    bvid: 'BV1rel1write',
    page: 1,
    title: '写入失败测试',
    status: 'review',
    createdAt: Date.now() - 5000,
    updatedAt: Date.now() - 5000,
    attempts: 1,
    noteBody: '管线原始正文',
    draftTags: ['旧标签'],
    draftLinks: [],
    subtitle: [{ from: 0, to: 2, content: '字幕' }],
  };
  await ctrl.evaluate(async (task) => {
    const cur = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? [];
    await chrome.storage.local.set({ ['ps.t.' + task.id]: task, 'ps.tasks': [...cur, task.id] });
  }, t6);
  await stopRest(); // REST 掉线 → 确认写入必须失败
  await popup.waitForTimeout(800);
  await popup.reload();
  await popup.getByTestId('task-row').first().waitFor({ timeout: 8000 });
  const row6 = popup.locator('[data-testid="task-row"][data-status="review"]').first();
  await row6.getByTestId('btn-review').click();
  await popup.getByTestId('review-editor').waitFor({ timeout: 5000 });
  const bodyBox = popup.getByTestId('review-body');
  await bodyBox.fill('EDITED-BODY-rel1 人工编辑后的正文，失败重试必须保留。');
  await popup.getByTestId('review-tags').fill('编辑标签A, 编辑标签B');
  await popup.getByTestId('btn-confirm-write').click();
  const failed6 = await waitTask(t6.id, (t) => t.status === 'failed', 25000);
  await popup.waitForTimeout(500); // 等 popup 收到 ok:false 响应并渲染 write-error
  const editorKept = (await popup.getByTestId('review-editor').count()) === 1;
  const bodyKept = editorKept ? await popup.getByTestId('review-body').inputValue() : '';
  const errShown = (await popup.getByTestId('write-error').count()) === 1;
  rec.record(
    'write-fail-returns-false-keeps-edit',
    !!failed6 && editorKept && /EDITED-BODY-rel1/.test(bodyKept) && errShown,
    JSON.stringify({ status: failed6?.status, editorKept, errShown, bodyKept: bodyKept.slice(0, 30) }),
  );
  await L.shot(popup, 'rel1-06a-write-fail-kept.png');
  // REST 恢复 → 再确认 → 成功且编辑内容原样落盘
  await startRest();
  await popup.getByTestId('btn-confirm-write').click();
  const done6 = await waitTask(t6.id, (t) => t.status === 'done', 30000);
  await popup.waitForTimeout(600); // 等 popup 刷新后编辑器收起
  const put6 = [...restState.puts].reverse().find((p) => p.path.includes('写入失败测试'));
  const editorGone = (await popup.getByTestId('review-editor').count()) === 0;
  rec.record(
    'write-retry-succeeds-with-edit',
    !!done6 &&
      editorGone &&
      !!put6 &&
      /EDITED-BODY-rel1/.test(put6?.body ?? '') &&
      /编辑标签A/.test(put6?.body ?? '') &&
      done6?.notePath === put6?.path &&
      done6?.noteBody === bodyKept,
    JSON.stringify({
      status: done6?.status,
      notePath: done6?.notePath,
      putPath: put6?.path,
      bodyHasEdit: /EDITED-BODY-rel1/.test(put6?.body ?? ''),
      tagHasEdit: /编辑标签A/.test(put6?.body ?? ''),
    }),
  );
  await L.shot(popup, 'rel1-06b-write-retry-ok.png');
  await popup.close().catch(() => {});

  // ============ 用例 8：旧格式迁移 + 幂等 ============
  const now = Date.now();
  await ctrl.evaluate(async (ts) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.t.'));
    rm.push('ps.sessions', 'ps.tasks', 'ps.taskOrder', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    await chrome.storage.local.set({
      'ps.sessions': {
        s_old1: {
          id: 's_old1',
          title: '旧会话一',
          createdAt: ts - 90000,
          updatedAt: ts - 60000,
          messages: [
            { role: 'user', content: '旧问题一', ts: ts - 80000 },
            { role: 'assistant', content: '旧回答一', ts: ts - 60000 },
          ],
        },
        s_old2: {
          id: 's_old2',
          title: '旧会话二',
          createdAt: ts - 50000,
          updatedAt: ts - 1000,
          messages: [{ role: 'user', content: '旧问题二', ts: ts - 2000 }],
        },
      },
      'ps.tasks': {
        t_old1: {
          id: 't_old1',
          bvid: 'BV1legacy0001',
          page: 1,
          title: '旧任务一',
          status: 'done',
          createdAt: ts - 70000,
          updatedAt: ts - 60000,
          attempts: 1,
          notePath: '11_Generate/旧任务一.md',
        },
      },
      'ps.taskOrder': ['t_old1'],
    });
  }, now);
  await reloadExtension(extId);
  // 重载后 ctrl 页面已失效，用新扩展页读 storage
  const probe = await L.openExtPage(ctx, extId, 'options.html');
  let st8 = null;
  for (let i = 0; i < 20; i++) {
    st8 = await probe.evaluate(async () => chrome.storage.local.get(null));
    if (Array.isArray(st8['ps.sessions']) && Array.isArray(st8['ps.tasks'])) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const orderGone =
    st8?.['ps.taskOrder'] === undefined ||
    (Array.isArray(st8?.['ps.taskOrder']) && st8['ps.taskOrder'].length === 0);
  const migOk =
    Array.isArray(st8?.['ps.sessions']) &&
    st8?.['ps.sessions']?.includes('s_old1') &&
    st8?.['ps.sessions']?.includes('s_old2') &&
    Array.isArray(st8?.['ps.tasks']) &&
    st8?.['ps.tasks']?.includes('t_old1') &&
    st8?.['ps.s.s_old1']?.messages?.length === 2 &&
    st8?.['ps.s.s_old1']?.messages?.[1]?.content === '旧回答一' &&
    st8?.['ps.t.t_old1']?.title === '旧任务一' &&
    st8?.['ps.t.t_old1']?.status === 'done' &&
    orderGone;
  rec.record('legacy-migration', !!migOk, JSON.stringify({
    idxS: st8?.['ps.sessions'],
    idxT: st8?.['ps.tasks'],
    orderGone,
  }));
  // 幂等：再次重载不重复、不丢
  await reloadExtension(extId);
  const probe2 = await L.openExtPage(ctx, extId, 'options.html');
  const st8b = await probe2.evaluate(async () => chrome.storage.local.get(null));
  const orderGone2 =
    st8b?.['ps.taskOrder'] === undefined ||
    (Array.isArray(st8b?.['ps.taskOrder']) && st8b['ps.taskOrder'].length === 0);
  const idemOk =
    Array.isArray(st8b?.['ps.sessions']) &&
    st8b['ps.sessions'].filter((x) => x === 's_old1').length === 1 &&
    st8b['ps.sessions'].length === 2 &&
    st8b?.['ps.t.t_old1']?.title === '旧任务一' &&
    orderGone2;
  rec.record('legacy-migration-idempotent', !!idemOk, JSON.stringify({ idxS: st8b?.['ps.sessions'] }));
  await L.shot(probe2, 'rel1-08-after-migration.png');
  await probe2.close().catch(() => {});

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
