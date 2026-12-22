// rel2 真机验证（阶段二·C1-C4 上下文管理 + T1-T3 任务与归档体验）：
//  1) 同页连问 3 轮 → 上下文该页正文只出现 1 次（C1 去重）
//  2) A 页 1 轮 → B 页连问 5 轮 → A/B 正文都在；pin A → B 再 3 轮 + 3 个超预算长文页 → A 仍在且预算挤出生效（C1/C2）
//  3) 选区发送 → 邮戳 mode=selection 且含选区内容；引用面板显示选区字符数（C4/C3）
//  4) pin 状态随会话持久化：重载页面后引用面板仍显示已固定（C2）
//  5) 超长正文页 → stamp.truncated=true 且面板显示截断标记（C3）
//  6) 空白页 → 邮戳 mode=failed，面板如实显示"未提取到正文"（C3）
//  7) 草稿持久化：编辑→关任务台→重开→内容保留；写入失败→重试→落盘含编辑值（T1/R4）
//  8) >30 任务时待办仍可见置顶（T2）
//  9) chat 归档 e2e：浮窗存入→任务 review→编辑确认→mock REST 收到 PUT=编辑值→消息"已归档"→重开仍在→
//     返回来源打开原 URL；obsidianVaultName 空 → 打开笔记=复制路径提示（T3）
// 10) 兼容：旧版会话/任务数据（无 pinnedSources/kind/mode 字段）打开不报错
// 说明：mock LLM 提供 echo 摘要模式（统计 system/user 中标记出现次数并返回 JSON 摘要，
//       避免整段回显导致的上下文雪崩）；全程不碰真实 LLM key 与 127.0.0.1:27123。
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('rel2');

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

// ---------- mock LLM：ok（标记回复）/ echo（上下文摘要） ----------
const llmState = { mode: 'ok', slowTagOnce: false, tag: null };
let llmPort = await freePort();

/** 把 messages 压缩成可断言的摘要：system/user 中"标记类 token"出现次数 + 长度 + 用户消息片段 */
function digest(messages) {
  const count = (s) => {
    const hits = String(s).match(/[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+|MRK[0-9A-Z]+/g) || [];
    const freq = {};
    for (const t of hits) freq[t] = (freq[t] ?? 0) + 1;
    return freq;
  };
  const sys = messages.find((m) => m.role === 'system');
  const users = messages.filter((m) => m.role === 'user');
  return JSON.stringify({
    sysCounts: count(sys?.content ?? ''),
    userCounts: users.map((u) => count(u.content ?? '')),
    sysLen: (sys?.content ?? '').length,
    userLens: users.map((u) => (u.content ?? '').length),
    userSnippets: users.map((u) => String(u.content ?? '').slice(0, 90)),
  });
}

const llmServer = http.createServer((req, res) => {
  if (!req.url.startsWith('/v1/chat/completions')) {
    res.writeHead(404);
    res.end();
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = { messages: [] };
    let marker = 'NOMARK';
    let isTagging = false;
    try {
      parsed = JSON.parse(body || '{}');
      const users = (parsed.messages ?? []).filter((m) => m.role === 'user');
      const last = users.at(-1)?.content ?? '';
      const m = last.match(/MRK[0-9A-Z]+/);
      if (m) marker = m[0];
      isTagging = last.includes('打标规则'); // 管线打标提示词特征
    } catch { /* ignore */ }
    // 验收缺陷 #1 注入：首个打标请求挂起 45s（超过 SW ~30s idle 窗口），
    // 期间测试不产生任何扩展活动——若 keepalive 失效，SW 死亡会中断该连接（tagAborted 置位）
    let delayMs = 0;
    let replyOverride = null;
    if (isTagging && llmState.slowTagOnce) {
      llmState.slowTagOnce = false;
      delayMs = 45000;
      replyOverride = '{"tags": ["回归测试"], "links": []}';
      llmState.tag = { startAt: Date.now(), endAt: null, aborted: false };
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    let timer = null;
    let closed = false;
    res.on('close', () => {
      closed = true;
      if (timer) clearInterval(timer);
      if (llmState.tag && llmState.tag.endAt === null) llmState.tag.aborted = true;
    });
    res.on('error', () => {
      closed = true;
      if (timer) clearInterval(timer);
    });
    const reply =
      replyOverride ??
      (llmState.mode === 'echo'
        ? digest(parsed.messages ?? [])
        : `回答完成。关于 ${marker}：第一要点；第二要点；第三要点。`);
    const chunks = reply.match(/.{1,40}/gs) ?? [reply];
    let i = 0;
    const stream = () => {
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
          if (llmState.tag) llmState.tag.endAt = Date.now();
          return;
        }
        send({ choices: [{ delta: { content: chunks[i] } }] });
        i++;
      }, 10);
    };
    if (delayMs > 0) {
      // 挂起 N ms 后再开流；期间连接被客户端断开（SW 死亡）→ tag.aborted
      setTimeout(() => {
        if (!closed) stream();
      }, delayMs);
    } else {
      stream();
    }
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));
console.log(`[rel2] mock LLM on http://127.0.0.1:${llmPort}/v1`);

// ---------- mock Obsidian Local REST ----------
let restPort = await freePort();
const restState = { puts: [], files: new Map() };
const restConns = new Set();
const restServer = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url ?? '/');
  if (req.method === 'GET' && (url === '/vault/' || url === '/vault')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // 含规则文件与既有笔记（打标流程需要：读规则 + vault 清单防红链）
    res.end(JSON.stringify(['11_Generate/', 'rules/打标规则.md', 'notes/已有笔记.md']));
    return;
  }
  if (req.method === 'GET' && url.startsWith('/vault/')) {
    const p = url.slice('/vault/'.length);
    if (restState.files.has(p)) {
      res.writeHead(200);
      res.end(restState.files.get(p));
      return;
    }
    if (p.endsWith('/')) {
      // 目录列表（listVaultMarkdown 递归遍历用）：返回该前缀下的文件与子目录名
      const names = new Set();
      for (const k of restState.files.keys()) {
        if (k.startsWith(p)) names.add(k.slice(p.length));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([...names]));
      return;
    }
    res.writeHead(404);
    res.end('{"error":"not found"}');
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
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  const seedSettings = (extra = {}) =>
    ctrl.evaluate(async (cfg) => {
      await chrome.storage.local.set({ 'ps.settings': cfg, 'ps.ui': { floatingVisible: true } });
    }, {
      llmBaseUrl: `http://127.0.0.1:${llmPort}/v1`,
      llmApiKey: 'mock-key',
      llmModel: 'mock-model',
      restPort,
      restApiKey: 'mock-rest-key',
      noteDir: '11_Generate/.ps-rel2/',
      tagRulesPath: '',
      sessionRetentionDays: 30,
      autoExpand: false,
      archiveRawSubtitle: false,
      transcribePromptOverride: '',
      previewBeforeWrite: true,
      obsidianVaultName: '',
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
  /** 等（非 echo）回复完成：最新助手消息含 marker 且无错误 */
  const waitReply = async (marker, timeoutMs = 30000) => {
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
  /** echo 模式：发起提问并等针对当前 marker 的上下文摘要（可带断言 pred） */
  const askAndDigest = async (p, question, marker, pred = null, timeoutMs = 40000) => {
    await ask(p, question);
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const st = await readAll();
      const s = sessionsIn(st)[0];
      const ai = s ? [...s.messages].reverse().find((m) => m.role === 'assistant') : null;
      if (ai && !ai.error && (ai.content ?? '').trim().startsWith('{')) {
        try {
          const d = JSON.parse(ai.content);
          if ((d.userSnippets ?? []).at(-1)?.includes(marker)) {
            if (!pred || pred(d)) return d;
          }
        } catch { /* 未完成 */ }
      }
      await sleep(200);
    }
    return null;
  };
  const waitTask = async (id, pred, timeoutMs = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const t = await ctrl.evaluate(
        async (tid) => (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid],
        id,
      );
      if (t && pred(t)) return t;
      await sleep(300);
    }
    return null;
  };
  const openSourcesDrawer = async (p) => {
    await showFloating(p);
    if ((await p.getByTestId('ps-sources-drawer').count()) === 1) return;
    await p.getByTestId('btn-sources').click();
    await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 5000 });
    await sleep(250);
  };
  const closeSourcesDrawer = async (p) => {
    const back = p.getByTestId('ps-sources-drawer').locator('button').first();
    await back.click();
    await sleep(250);
  };

  // ============ 用例 1：同页 3 轮去重 ============
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);
  llmState.mode = 'echo';
  let d1 = null;
  for (let i = 1; i <= 3; i++) {
    d1 = await askAndDigest(page, `第${i}轮问题 MRKA${i}`, `MRKA${i}`);
  }
  const dedupOk =
    !!d1 &&
    (d1.sysCounts['QBIT-777'] ?? 0) === 1 && // 正文只在 system 引用块出现一次
    d1.userCounts.every((c) => !c['QBIT-777']) && // 用户消息不再内嵌正文
    d1.userCounts.length === 3;
  rec.record('same-page-3-rounds-dedup', dedupOk, JSON.stringify({
    sysQbit: d1?.sysCounts['QBIT-777'] ?? 0,
    userMsgs: d1?.userCounts.length ?? 0,
    userHasBody: d1?.userCounts.some((c) => !!c['QBIT-777']),
  }));

  // ============ 用例 2：跨页保留 + pin 抗挤出 + 预算 ============
  // 2a. B 页连问 5 轮 → A、B 正文都在（不固定也不被挤出）
  await page.goto('http://127.0.0.1:8787/b.html');
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);
  let d2a = null;
  for (let i = 1; i <= 5; i++) {
    d2a = await askAndDigest(page, `B 页第${i}轮 MRKB${i}`, `MRKB${i}`);
  }
  const bothPresent =
    !!d2a && (d2a.sysCounts['QBIT-777'] ?? 0) >= 1 && (d2a.sysCounts['YEAST-SUNRISE'] ?? 0) >= 1;
  rec.record('cross-page-5-rounds-both-present', bothPresent, JSON.stringify({
    a: d2a?.sysCounts['QBIT-777'] ?? 0,
    b: d2a?.sysCounts['YEAST-SUNRISE'] ?? 0,
  }));

  // 2b. pin A（引用面板内 a.html 条目）
  await openSourcesDrawer(page);
  const pinA = page.locator('.source-item', { hasText: 'a.html' }).locator('[data-testid^="src-pin-"]');
  await pinA.click();
  await sleep(400);
  const pinState = await pinA.getAttribute('data-pinned');
  rec.record('pin-toggle-in-drawer', pinState === 'true', `data-pinned=${pinState}`);

  // 2c. B 页再 3 轮 + 3 个长文页（>200k，超过 STAMP_TEXT_LIMIT；R2 后正文入页面记录）
  await closeSourcesDrawer(page);
  for (let i = 6; i <= 8; i++) {
    await askAndDigest(page, `B 页第${i}轮 MRKB${i}`, `MRKB${i}`);
  }
  let d2c = null;
  const longQs = [['MRKL1', ''], ['MRKL2', '?v=2'], ['MRKL3', '?v=3']];
  for (const [mk, q] of longQs) {
    await page.goto(`http://127.0.0.1:8787/rel2-long.html${q}`);
    await page.waitForLoadState('domcontentloaded');
    await showFloating(page);
    d2c = await askAndDigest(page, `长文页问题 ${mk}`, mk, null, 60000);
  }
  // R2/R1：长文（>STAMP_TEXT_LIMIT 截断至 200k）正文不再整页进请求——最后一份请求中
  // LONGPAGE-REL2 计数为 0；正文落在 ps.pages.<sessionId> 记录里（truncated 标记）
  const longIncluded = d2c ? d2c.sysCounts['LONGPAGE-REL2'] ?? 0 : -1;
  const st2c = await readAll();
  const longRecord = Object.values(st2c[`ps.pages.${sessionsIn(st2c)[0]?.id}`] ?? {})
    .find((r) => /rel2-long/.test(r.url ?? ''));
  rec.record('longpage-body-not-auto-carried',
    longIncluded === 0 && !!longRecord && longRecord.truncated === true && longRecord.text.length > 100000,
    JSON.stringify({ longIncluded, recordTruncated: longRecord?.truncated, recordTextLen: longRecord?.text?.length, sysLen: d2c?.sysLen }));
  // 既有断言（0.4.x 语义：非活动页正文进请求 + 预算按全文挤出；0.5.0 按需加载后跨页正文
  // 本就不自动重发）——原样保留，预期失败时如实记录，不因本功能改动而调整其语义
  const pinSurvives =
    !!d2c &&
    (d2c.sysCounts['QBIT-777'] ?? 0) >= 1 && // 固定页 A 始终在
    longIncluded >= 1 && longIncluded < 3; // 预算生效：至少一个长文页被整页挤出
  rec.record('pinned-survives-budget-eviction', pinSurvives, JSON.stringify({
    a: d2c?.sysCounts['QBIT-777'] ?? 0,
    longIncluded,
    b: d2c?.sysCounts['YEAST-SUNRISE'] ?? 0,
    sysLen: d2c?.sysLen,
  }));
  await L.shot(page, 'rel2-02-pin-budget.png');

  // ============ 用例 3：选区优先 ============
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);
  const selectQbitParagraph = () => page.evaluate(() => {
    const p = document.querySelectorAll('article p')[1]; // 含 QBIT-777 的段落
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });
  await selectQbitParagraph();
  // 0.7：点图标＝打开快捷提问小窗；转移入口是收起态主图标——面板展开时先收起
  //（收起按「点外部」关小窗、草稿保留），重设同一选区让划选图标重现后再走转移
  await page.getByTestId('btn-page-quote').click();
  await page.getByTestId('quick-ask').waitFor({ state: 'visible', timeout: 5000 });
  if (await page.getByTestId('ps-panel').isVisible().catch(() => false)) {
    await page.getByTestId('btn-collapse').click();
    await page.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
    await sleep(300);
    await selectQbitParagraph();
    await page.getByTestId('btn-page-quote').click();
    await page.getByTestId('quick-ask').waitFor({ state: 'visible', timeout: 5000 });
  }
  await page.getByTestId('ps-ball').click();
  await page.getByTestId('quote-question').waitFor({ state: 'visible', timeout: 5000 });
  await page.getByTestId('quote-question').press('Enter');
  const selOk = await askAndDigest(page, '针对选区提问 MRKSEL', 'MRKSEL');
  const st3 = await readAll();
  const s3 = sessionsIn(st3)[0];
  const selMsg = s3
    ? [...s3.messages].reverse().find((m) => m.role === 'user' && m.stamp?.mode === 'selection')
    : null;
  await openSourcesDrawer(page);
  const drawerText3 = await page.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
  const drawerHasSel = /选中\s*\d+\s*字符/.test(drawerText3);
  const selCount3 = selMsg?.stamp?.chars ?? 0;
  rec.record(
    'selection-priority',
    !!selOk && !!selMsg && selMsg.stamp.text.includes('QBIT-777') && selCount3 >= 20 && drawerHasSel,
    JSON.stringify({ mode: selMsg?.stamp?.mode, chars: selCount3, drawerHasSel }),
  );
  await L.shot(page, 'rel2-03-selection.png');

  // ============ 用例 3b：未点击追问的普通选区 → 整页正文（mode='page'） ============
  await closeSourcesDrawer(page); // 用例 3 打开的引用面板覆盖整个面板，先关再操作
  await page.evaluate(() => {
    const p = document.querySelectorAll('article p')[2]; // 任选一段非平凡文本
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });
  await page.getByTestId('btn-page-quote').waitFor();
  const selTtlReply = await askAndDigest(page, '未引用选区后提问 MRKSELEX', 'MRKSELEX');
  const st3b = await readAll();
  const s3b = sessionsIn(st3b)[0];
  const ttlMsg = s3b
    ? [...s3b.messages].reverse().find((m) => m.role === 'user' && /MRKSELEX/.test(m.content ?? ''))
    : null;
  rec.record(
    'selection-not-confirmed-uses-page',
    !!selTtlReply && !!ttlMsg && ttlMsg.stamp?.mode === 'page' && (ttlMsg.stamp?.chars ?? 0) > 300,
    JSON.stringify({
      mode: ttlMsg?.stamp?.mode,
      chars: ttlMsg?.stamp?.chars,
      textHead: (ttlMsg?.stamp?.text ?? '').slice(0, 16),
    }),
  );

  // ============ 用例 4：pin 持久化（重载页面后仍在） ============
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await openSourcesDrawer(page);
  const pinA2 = page.locator('.source-item', { hasText: 'a.html' }).locator('[data-testid^="src-pin-"]');
  const pinStateAfterReload = await pinA2.getAttribute('data-pinned');
  const firstIsA = await page
    .locator('.source-item')
    .first()
    .evaluate((el) => (el.textContent ?? '').includes('a.html'));
  rec.record('pin-persisted-after-reload', pinStateAfterReload === 'true' && firstIsA, JSON.stringify({ pinStateAfterReload, firstIsA }));
  await L.shot(page, 'rel2-04-pin-persist.png');

  // ============ 用例 5：截断页如实标记（R1 上限 200000；R2 正文在页面记录） ============
  const st5 = await readAll();
  const s5 = sessionsIn(st5)[0];
  const truncatedStamp = s5
    ? [...s5.messages].reverse().find((m) => m.role === 'user' && /rel2-long/.test(m.stamp?.url ?? '') && m.stamp?.truncated)
    : null;
  const truncatedRecord = s5
    ? Object.values(st5[`ps.pages.${s5.id}`] ?? {}).find((r) => /rel2-long/.test(r.url ?? ''))
    : null;
  const drawerText5 = await page.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
  rec.record(
    'truncated-stamp-marked',
    !!truncatedStamp && truncatedStamp.stamp.chars > 200000 && (truncatedStamp.stamp.text ?? '') === ''
      && !!truncatedRecord && truncatedRecord.text.length > 200000 && truncatedRecord.text.length < (truncatedRecord.chars ?? 0)
      && /已截断/.test(drawerText5),
    JSON.stringify({
      truncated: truncatedStamp?.stamp?.truncated,
      chars: truncatedStamp?.stamp?.chars,
      stampTextLen: truncatedStamp?.stamp?.text?.length,
      recordTextLen: truncatedRecord?.text?.length,
      recordChars: truncatedRecord?.chars,
      drawerHasMark: /已截断/.test(drawerText5),
    }),
  );

  // ============ 用例 6：提取失败如实显示 ============
  await closeSourcesDrawer(page);
  await page.goto('http://127.0.0.1:8787/rel2-blank.html');
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);
  await askAndDigest(page, '空白页问题 MRKBLANK', 'MRKBLANK');
  const st6 = await readAll();
  const s6 = sessionsIn(st6)[0];
  const blankMsg = s6
    ? [...s6.messages].reverse().find((m) => m.role === 'user' && /rel2-blank/.test(m.stamp?.url ?? ''))
    : null;
  await openSourcesDrawer(page);
  const drawerText6 = await page.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
  const blankStampOk =
    !!blankMsg &&
    blankMsg.stamp?.mode === 'failed' &&
    (blankMsg.stamp?.text ?? 'x') === '' &&
    (blankMsg.stamp?.chars ?? -1) === 0;
  rec.record(
    'failed-extraction-honest',
    blankStampOk && /未提取到正文/.test(drawerText6) && /未进上下文/.test(drawerText6),
    JSON.stringify({ mode: blankMsg?.stamp?.mode, chars: blankMsg?.stamp?.chars, drawerHasFail: /未提取到正文/.test(drawerText6) }),
  );
  await L.shot(page, 'rel2-06-failed-stamp.png');
  await closeSourcesDrawer(page);
  llmState.mode = 'ok';

  // ============ 用例 7：草稿持久化 + 失败重试落盘 ============
  const t7 = {
    id: 't_rel2_draft',
    bvid: 'BV1rel2draft',
    page: 1,
    title: '草稿持久化测试',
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
  }, t7);
  await stopRest(); // 第一腿：REST 不通
  const popup = await L.openExtPage(ctx, extId, 'popup.html');
  await popup.getByTestId('task-row').first().waitFor({ timeout: 8000 });
  const row7 = popup.locator('[data-testid="task-row"][data-status="review"]').first();
  await row7.getByTestId('btn-review').click();
  await popup.getByTestId('review-editor').waitFor({ timeout: 5000 });
  await popup.getByTestId('review-body').fill('DRAFT7-人工编辑草稿内容，关闭任务台后再打开必须恢复。');
  await popup.getByTestId('review-tags').fill('草稿标签');
  await sleep(700); // 等 400ms 防抖落盘
  const persisted = await waitTask(t7.id, (t) => /DRAFT7/.test(t.noteBody ?? ''), 8000);
  // 关闭任务台 → 重开 → 编辑器内容为编辑后值
  await popup.close();
  const popup2 = await L.openExtPage(ctx, extId, 'popup.html');
  await popup2.getByTestId('task-row').first().waitFor({ timeout: 8000 });
  const row7b = popup2.locator('[data-testid="task-row"][data-status="review"]').first();
  await row7b.getByTestId('btn-review').click();
  await popup2.getByTestId('review-editor').waitFor({ timeout: 5000 });
  const reopened = await popup2.getByTestId('review-body').inputValue();
  // 写入失败（REST 不通）→ 重试（REST 恢复）→ 落盘含编辑
  await popup2.getByTestId('btn-confirm-write').click();
  const failed7 = await waitTask(t7.id, (t) => t.status === 'failed', 25000);
  await startRest();
  await popup2.waitForTimeout(400);
  await popup2.getByTestId('btn-confirm-write').click();
  const done7 = await waitTask(t7.id, (t) => t.status === 'done', 30000);
  const put7 = [...restState.puts].reverse().find((p) => p.path.includes('草稿持久化测试'));
  rec.record(
    'draft-persist-and-retry',
    !!persisted && /DRAFT7/.test(reopened) && !!failed7 && !!done7 && !!put7 && /DRAFT7/.test(put7?.body ?? '') && /草稿标签/.test(put7?.body ?? ''),
    JSON.stringify({
      persisted: !!persisted,
      reopenedHasDraft: /DRAFT7/.test(reopened),
      failed: !!failed7,
      done: !!done7,
      putHasDraft: /DRAFT7/.test(put7?.body ?? ''),
    }),
  );
  await L.shot(popup2, 'rel2-07-draft-persist.png');

  // ============ 用例 8：>30 任务时待办可见置顶 ============
  await popup2.close().catch(() => {});
  const now8 = Date.now();
  await ctrl.evaluate(async (ts) => {
    const writes = {};
    const ids = [];
    // 31 条 done（较旧）+ 1 条 review（最旧 createdAt）——待办必须仍可见且置顶
    const rid = 't_rel2_review_old';
    ids.push(rid);
    writes['ps.t.' + rid] = {
      id: rid, bvid: 'BV1rel2old', page: 1, title: '最旧待确认任务', status: 'review',
      createdAt: ts - 100000, updatedAt: ts - 100000, attempts: 1, noteBody: '待确认正文',
    };
    for (let i = 0; i < 31; i++) {
      const id = 't_rel2_done_' + i;
      ids.push(id);
      writes['ps.t.' + id] = {
        id, bvid: 'BV1rel2d' + i, page: 1, title: '已完成任务' + i, status: 'done',
        createdAt: ts - 90000 + i * 100, updatedAt: ts - 50000 + i * 100, attempts: 1,
        notePath: '11_Generate/done' + i + '.md', noteBody: 'x',
      };
    }
    writes['ps.tasks'] = ids;
    await chrome.storage.local.set(writes);
  }, now8);
  const popup8 = await L.openExtPage(ctx, extId, 'popup.html');
  await popup8.getByTestId('task-row').first().waitFor({ timeout: 8000 });
  await popup8.waitForTimeout(500);
  const firstStatus = await popup8.locator('[data-testid="task-row"]').first().getAttribute('data-status');
  const reviewVisible = await popup8.getByTestId('task-row').filter({ hasText: '最旧待确认任务' }).count();
  const rowCount = await popup8.locator('[data-testid="task-row"]').count();
  rec.record('pending-visible-beyond-30', firstStatus === 'review' && reviewVisible === 1, JSON.stringify({ firstStatus, reviewVisible, rowCount }));
  await L.shot(popup8, 'rel2-08-pending-first.png');
  await popup8.close().catch(() => {});

  // ============ 用例 9：chat 归档 e2e ============
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);
  await page.getByTestId('btn-new-chat').click();
  await sleep(500);
  await ask(page, '归档测试提问 MRK9ARC');
  const ai9 = await waitReply('MRK9ARC');
  if (!ai9) throw new Error('用例 9 前置失败：未收到回复');
  await page.getByTestId('btn-save-note').last().click();
  // 消息出现「任务台待确认」
  let pendingShown = false;
  for (let i = 0; i < 25; i++) {
    if ((await page.getByTestId('arch-pending').count()) === 1) {
      pendingShown = true;
      break;
    }
    await sleep(200);
  }
  // 找到 chat 任务 id
  let chatId = null;
  for (let i = 0; i < 30; i++) {
    const st = await readAll();
    const found = Object.entries(st)
      .filter(([k, v]) => k.startsWith('ps.t.') && v && typeof v === 'object' && v.kind === 'chat')
      .map(([, v]) => v);
    if (found.length > 0) {
      chatId = found[0].id;
      break;
    }
    await sleep(200);
  }
  const popup9 = await L.openExtPage(ctx, extId, 'popup.html');
  await popup9.getByTestId('task-row').first().waitFor({ timeout: 8000 });
  const chatRow = popup9.locator('[data-testid="task-row"][data-kind="chat"]').first();
  const kindChip = await chatRow.locator('.kind-chip').textContent().catch(() => '');
  await chatRow.getByTestId('btn-review').click();
  await popup9.getByTestId('review-editor').waitFor({ timeout: 5000 });
  const origBody = await popup9.getByTestId('review-body').inputValue();
  await popup9.getByTestId('review-body').fill(origBody + '\n\nCHAT9-EDITED 人工补充段。');
  await popup9.getByTestId('btn-confirm-write').click();
  const done9 = chatId ? await waitTask(chatId, (t) => t.status === 'done', 30000) : null;
  const put9 = [...restState.puts].reverse().find((p) => /MRK9ARC/.test(p.body));
  const putHasEdit = put9 ? /CHAT9-EDITED/.test(put9.body) : false;
  const putIsWeb = put9 ? /source_type: web/.test(put9.body) : false;
  const putHasSource = put9 ? /127\.0\.0\.1:8787\/a\.html/.test(put9.body) : false;
  // 浮窗：已归档标识；重开浮窗标识仍在
  let archDoneShown = false;
  for (let i = 0; i < 25; i++) {
    if ((await page.getByTestId('arch-done').count()) === 1) {
      archDoneShown = true;
      break;
    }
    await sleep(200);
  }
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);
  let archDoneAfterReload = false;
  for (let i = 0; i < 25; i++) {
    if ((await page.getByTestId('arch-done').count()) === 1) {
      archDoneAfterReload = true;
      break;
    }
    await sleep(200);
  }
  rec.record(
    'chat-archive-e2e',
    pendingShown && !!chatId && kindChip.includes('网页') && !!done9 && !!put9 && putHasEdit && putIsWeb && putHasSource && archDoneShown && archDoneAfterReload,
    JSON.stringify({
      pendingShown,
      chatId,
      kindChip,
      done: !!done9,
      putHasEdit,
      putIsWeb,
      putHasSource,
      archDoneShown,
      archDoneAfterReload,
      notePath: done9?.notePath ?? '',
    }),
  );
  await L.shot(page, 'rel2-09-chat-archived.png');
  // 返回来源：任务台 done 行点击 btn-open-source → 新标签打开原 URL
  const doneRow = popup9.locator('[data-testid="task-row"][data-status="done"]').first();
  const openTarget = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
  await doneRow.getByTestId('btn-open-source').click();
  const opened = await openTarget;
  const openedUrl = opened ? opened.url() : '';
  if (opened) await opened.close().catch(() => {});
  rec.record('chat-archive-back-to-source', /127\.0\.0\.1:8787\/a\.html/.test(openedUrl), JSON.stringify({ openedUrl }));
  // 打开笔记（vault 名为空 → 复制路径提示）
  await doneRow.getByTestId('btn-open-note').click();
  await popup9.getByTestId('open-note-hint').waitFor({ timeout: 5000 });
  const hint9 = await popup9.getByTestId('open-note-hint').textContent();
  rec.record('open-note-copies-path-when-no-vault', /已复制笔记路径|笔记路径/.test(hint9 ?? ''), JSON.stringify({ hint: (hint9 ?? '').slice(0, 90) }));
  await L.shot(popup9, 'rel2-09b-open-note-hint.png');
  await popup9.close().catch(() => {});

  // ============ 用例 9b（验收缺陷 #2）：REST 坏端口 → chat 任务 waiting-rest 挂起语义 + 恢复 ============
  {
    const badPort = await freePort(); // 无人监听的坏端口
    await seedSettings({ restPort: badPort });
    await page.getByTestId('btn-new-chat').click();
    await sleep(500);
    await ask(page, '坏端口归档提问 MRKBAD');
    const aiBad = await waitReply('MRKBAD');
    if (!aiBad) throw new Error('用例 9b 前置失败：未收到回复');
    const t9b = Date.now();
    await page.getByTestId('btn-save-note').last().click();
    // 等任务进入 waiting-rest（probe 拒连即时失败；不打标、不 failed、不 review）
    const findChatSince = async (since) => {
      const st = await readAll();
      return Object.entries(st)
        .filter(([k, v]) => k.startsWith('ps.t.') && v && v.kind === 'chat' && v.createdAt >= since)
        .map(([, v]) => v)
        .sort((a, b) => b.createdAt - a.createdAt)[0];
    };
    const waitStatus = async (pred, timeoutMs, since) => {
      const t0 = Date.now();
      let last = null;
      while (Date.now() - t0 < timeoutMs) {
        last = await findChatSince(since);
        if (last && pred(last)) return last;
        await sleep(300);
      }
      return last;
    };
    const waiting = await waitStatus((t) => t.status === 'waiting-rest', 30000, t9b);
    // 恢复：把端口改回 mock REST → 轮询器应自动转 queued 并推进到 review（tagRulesPath 空 → 打标跳过）
    await seedSettings();
    const recovered = await waitStatus((t) => t.status === 'review', 40000, t9b);
    rec.record(
      'chat-archive-rest-down-waiting-rest',
      !!waiting &&
        waiting.status === 'waiting-rest' &&
        !!waiting.error &&
        !!recovered &&
        recovered.status === 'review',
      JSON.stringify({
        waitingStatus: waiting?.status,
        waitingError: (waiting?.error ?? '').slice(0, 40),
        recoveredStatus: recovered?.status,
      }),
    );
    await L.shot(page, 'rel2-09b-waiting-rest.png');
  }

  // ============ 用例 9c（验收缺陷 #1）：打标 45s 期间无任何扩展活动 → SW 存活自愈 ============
  {
    // 前置：规则文件 + tagRulesPath 指向它（触发真实打标链路：读规则→列清单→LLM 打标）
    restState.files.set('rules/打标规则.md', '- tags 第一项固定为回归测试\n- links 只指向库内已有文件');
    await seedSettings({ tagRulesPath: 'rules/打标规则.md' });
    llmState.slowTagOnce = true; // 首个打标请求挂起 45s（超过 SW ~30s idle 窗口）
    await page.getByTestId('btn-new-chat').click();
    await sleep(500);
    await ask(page, '打标存活提问 MRKALIVE');
    const aiAlive = await waitReply('MRKALIVE');
    if (!aiAlive) throw new Error('用例 9c 前置失败：未收到回复');
    const t9c = Date.now(); // 入队时间基准（任务记录 createdAt 与之比对）
    await page.getByTestId('btn-save-note').last().click();
    // 等「任务台待确认」出现（入队完成）——此后的静默窗口从现在开始
    for (let i = 0; i < 25; i++) {
      if ((await page.getByTestId('arch-pending').count()) === 1) break;
      await sleep(200);
    }
    // 【关键】70s 内不产生任何扩展活动（不 ctrl.evaluate、不开 popup、不发消息）：
    // keepalive 有效 → 打标请求完整送达（45s 后 finish，连接不中断）；
    // keepalive 失效 → SW 死亡中断连接（tag.aborted=true），自愈 alarm 兜底重跑（连接会被记录为中断）。
    await sleep(70000);
    const stAlive = await readAll();
    const taskAlive = Object.entries(stAlive)
      .filter(([k, v]) => k.startsWith('ps.t.') && v && v.kind === 'chat' && v.createdAt >= t9c)
      .map(([, v]) => v)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    const tag = llmState.tag;
    const tagDur = tag && tag.endAt ? tag.endAt - tag.startAt : -1;
    rec.record(
      'chat-archive-tagging-keeps-sw-alive',
      !!taskAlive &&
        taskAlive.status === 'review' &&
        !!tag &&
        !tag.aborted &&
        tag.endAt !== null &&
        tagDur >= 43000 &&
        tagDur < 90000 &&
        tag.endAt - t9c < 90000,
      JSON.stringify({
        status: taskAlive?.status,
        tagAborted: tag?.aborted,
        tagDur,
        enqueueToTagEnd: tag?.endAt ? tag.endAt - t9c : -1,
      }),
    );
    await seedSettings(); // 还原 tagRulesPath
  }

  // ============ 用例 10：旧版数据兼容 ============
  const errBefore = pageErrors.length;
  await ctrl.evaluate(async (ts) => {
    // 旧会话（无 pinnedSources；邮戳无 mode/chars/truncated）+ 旧任务（无 kind）
    const idx = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? [];
    const tidx = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? [];
    await chrome.storage.local.set({
      'ps.s.s_legacy': {
        id: 's_legacy',
        title: '旧版会话',
        createdAt: ts - 50000,
        updatedAt: ts - 1000,
        messages: [
          {
            role: 'user',
            content: '旧版问题',
            ts: ts - 2000,
            stamp: { title: '旧页面', url: 'http://127.0.0.1:8787/a.html', text: '旧版邮戳正文 QBIT-777' },
          },
          { role: 'assistant', content: '旧版回答', ts: ts - 1000 },
        ],
      },
      'ps.t.t_legacy': {
        id: 't_legacy',
        bvid: 'BV1legacy',
        page: 1,
        title: '旧版任务',
        status: 'done',
        createdAt: ts - 30000,
        updatedAt: ts - 30000,
        attempts: 1,
        notePath: '11_Generate/旧版任务.md',
      },
      'ps.sessions': [...idx, 's_legacy'],
      'ps.tasks': [...tidx, 't_legacy'],
    });
  }, Date.now());
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);
  await sleep(600);
  // U2（阶段三）起 历史会话入口收进「⋯」菜单：先开菜单再点
  await page.getByTestId('btn-menu').click();
  await page.getByTestId('btn-history').click();
  await page.getByTestId('ps-drawer').waitFor({ timeout: 5000 });
  const legacyVisible = await page.locator('.session-item').filter({ hasText: '旧版会话' }).count();
  // 切换到旧版会话 → 其旧格式邮戳（无 mode 字段）应正常进入引用面板
  await page.locator('.session-item').filter({ hasText: '旧版会话' }).click();
  await sleep(500);
  await openSourcesDrawer(page);
  const drawer10 = await page.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
  await closeSourcesDrawer(page);
  const noErr = pageErrors.length === errBefore;
  rec.record(
    'legacy-data-compat',
    noErr && legacyVisible === 1 && /旧页面/.test(drawer10),
    JSON.stringify({ noErr, legacyVisible, drawerHasLegacy: /旧页面/.test(drawer10), errors: pageErrors.slice(errBefore, errBefore + 2) }),
  );
  await L.shot(page, 'rel2-10-legacy.png');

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
