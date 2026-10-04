// opt-r.mjs —— 五项优化验收 · 可靠性组驱动（矩阵 OPT-R1..R13，qa/optimization/test-matrix.md §1）
//
// 用法：
//   node opt-r.mjs              # 默认 mock 链路（本地 mock LLM/SSE + mock REST + 测试页 8787），不碰真实凭据
//   node opt-r.mjs --live       # 真链路：LLM 用 qa/harness/.env 的 key/model（bigmodel 真实请求），
//                                #   REST 用测试库 vault-psqa（lib.readRestPort/readRestApiKey），笔记落盘做磁盘校验
//   node opt-r.mjs --only=R2,R9 # 只跑指定用例
// 设计：
//   - 故障注入（R5 超时/R6 断流/R8 length/R13 429 退避）确定性 mock，随脚本起停；
//   - R4 并发为纯 storage 层交错写（不依赖 LLM）；
//   - R11 SW 重启续跑：slow 转写中途 reload 扩展，断言启动复位续跑；
//   - R12 迁移用 lib.seedLegacyStorage 种旧格式；
//   - live 模式下 R1/R2/R3/R10 走真实端点；mock 服务仍起（非 live 用例共用会话环境）。
// 依赖阶段一语义（dc8b792）：消息 incomplete ∈ {truncated|stopped}、Task incomplete/partialBody、
//   settings.llmTimeoutOverrideMs（测试注入）、记录级键 ps.t.<id>/ps.s.<id>。
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const LIVE = process.argv.includes('--live');
const onlyArg = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7);
const ONLY = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim().toUpperCase())) : null;
const RUN = (id) => !ONLY || ONLY.has(id.toUpperCase());
const rec = L.makeRecorder(LIVE ? 'opt-r-live' : 'opt-r');
console.log(`[opt-r] mode=${LIVE ? 'LIVE (real LLM + test vault REST)' : 'MOCK'}`);

// ---------- 工具 ----------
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- mock LLM（OpenAI 兼容 /v1/chat/completions，SSE）----------
// modes: ok | length | cut | slow | hang | retry429（前 N 次 429，之后 ok）
const llmState = { mode: 'ok', n429: 1, hits: 0 };
const llmPort = await freePort();
const llmRequests = []; // 每次请求的 { marker, mode, nMsgs, ctxChars }（供上下文断言复用思路）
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
    let ctxChars = 0;
    try {
      const parsed = JSON.parse(body || '{}');
      const users = (parsed.messages ?? []).filter((m) => m.role === 'user');
      lastUser = users.at(-1)?.content ?? '';
      ctxChars = JSON.stringify(parsed.messages).length;
      const m = lastUser.match(/MRK[0-9A-Z]+/);
      if (m) marker = m[0];
    } catch { /* ignore */ }
    llmRequests.push({ marker, mode: llmState.mode, ctxChars });
    if (llmState.mode === 'retry429' && llmState.hits < llmState.n429) {
      llmState.hits += 1;
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: '1302', message: '免费资源包限流（mock）' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    let timer = null;
    res.on('close', () => timer && clearInterval(timer));
    const finish = (reason) => {
      send({ choices: [{ delta: {}, finish_reason: reason }] });
      res.write('data: [DONE]\n\n');
      res.end();
    };
    const replyFor = {
      ok: `回答完成。关于 ${marker}：第一要点；第二要点；第三要点。OPTQA。`,
      length: `截断回答。关于 ${marker} 的论述还没有说完就被打断了，`,
      cut: `中断流回答。关于 ${marker} 的内容只输出了一小部分就会断开`,
      hang: `挂起流部分输出${marker}`,
      slow: `慢速流回答：关于 ${marker} 的完整论述内容，逐段缓慢输出以模拟长生成。`,
    }[llmState.mode] ?? 'ok';
    const chunks = replyFor.match(/.{1,4}/gs) ?? [replyFor];
    if (llmState.mode === 'hang') {
      send({ choices: [{ delta: { content: `PARTIAL-TIMEOUT-${marker}-` } }] });
      send({ choices: [{ delta: { content: '还在生成' } }] });
      return; // 挂住等客户端超时 abort
    }
    if (llmState.mode === 'cut') {
      let i = 0;
      timer = setInterval(() => {
        if (i >= 3) {
          clearInterval(timer);
          res.destroy(); // 中途掐断，无 [DONE]
          return;
        }
        send({ choices: [{ delta: { content: chunks[i] ?? '' } }] });
        i += 1;
      }, 40);
      return;
    }
    const interval = llmState.mode === 'slow' ? 120 : 12;
    const total = llmState.mode === 'slow' ? 40 : 8;
    let i = 0;
    timer = setInterval(() => {
      if (i >= total) {
        clearInterval(timer);
        finish(llmState.mode === 'length' ? 'length' : 'stop');
        return;
      }
      send({ choices: [{ delta: { content: chunks[i % chunks.length] ?? '' } }] });
      i += 1;
    }, interval);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));

// ---------- mock Obsidian Local REST ----------
const mockRestPort = await freePort();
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
restServer.on('connection', (s) => {
  restConns.add(s);
  s.on('close', () => restConns.delete(s));
});
restServer.on('clientError', () => undefined);
const startRest = () =>
  new Promise((resolve, reject) => {
    if (restServer.listening) return resolve();
    restServer.once('listening', resolve);
    restServer.once('error', reject);
    restServer.listen(mockRestPort, '127.0.0.1');
  });
const stopRest = () =>
  new Promise((resolve) => {
    if (!restServer.listening) return resolve();
    for (const s of restConns) s.destroy();
    restServer.close(() => resolve());
  });
await startRest();

// ---------- 静态页服务 + 浏览器 ----------
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await sleep(1200);
const ctx = await L.launchEdge();

// live 目标（真实端点；key 仅内存）
const LIVE_LLM = { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', key: L.readLlmApiKey(), model: L.readLlmModel() };
const LIVE_REST = { port: L.readRestPort(), key: L.readRestApiKey() };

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
  let ctrl = await L.openExtPage(ctx, extId, 'options.html');

  const seedSettings = (extra = {}) =>
    ctrl.evaluate(async (cfg) => {
      await chrome.storage.local.set({ 'ps.settings': cfg, 'ps.ui': { floatingVisible: true } });
    }, {
      llmBaseUrl: LIVE ? LIVE_LLM.baseUrl : `http://127.0.0.1:${llmPort}/v1`,
      llmApiKey: LIVE ? LIVE_LLM.key : 'mock-key',
      llmModel: LIVE ? LIVE_LLM.model : 'mock-model',
      restPort: LIVE ? LIVE_REST.port : mockRestPort,
      restApiKey: LIVE ? LIVE_REST.key : 'mock-rest-key',
      noteDir: '11_Generate/.ps-opt/',
      tagRulesPath: '',
      sessionRetentionDays: 30,
      autoExpand: false,
      archiveRawSubtitle: false,
      transcribePromptOverride: '',
      previewBeforeWrite: true,
      ...extra,
    });
  const clearAll = () => ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.t.'));
    rm.push('ps.sessions', 'ps.tasks', 'ps.taskOrder', 'ps.activeSessionId', 'ps.storage.migrating');
    await chrome.storage.local.remove(rm);
  });
  const readAll = async () => {
    try {
      return await ctrl.evaluate(async () => chrome.storage.local.get(null));
    } catch {
      // 控制页被扩展重载连带关闭时自愈（R11/R12 的 reload 场景）
      try { await ctrl.close(); } catch { /* already closed */ }
      ctrl = await L.openExtPage(ctx, extId, 'options.html');
      return ctrl.evaluate(async () => chrome.storage.local.get(null));
    }
  };
  const waitTask = async (id, pred, timeoutMs = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const t = await ctrl
        .evaluate(async (tid) => (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid], id)
        .catch(async () => {
          try { await ctrl.close(); } catch { /* already closed */ }
          ctrl = await L.openExtPage(ctx, extId, 'options.html');
          return ctrl.evaluate(async (tid) => (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid], id);
        });
      if (t && pred(t)) return t;
      await sleep(300);
    }
    return null;
  };
  const seedTask = (task) => L.writeTaskRecord(ctrl, task);

  const page = await ctx.newPage();
  const showFloating = async (p) => {
    for (let i = 0; i < 24; i++) {
      if (await p.evaluate(() => !!document.getElementById('__pagesquire_host__')).catch(() => false)) break;
      await p.waitForTimeout(250);
    }
    await ctrl.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
      const t = tabs.find((x) => x.url === url);
      if (t) await chrome.tabs.sendMessage(t.id, { type: 'ui.show' });
    }, p.url());
    await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  };
  const ask = async (p, q) => {
    await p.locator('.ps-input').fill(q);
    await p.getByTestId('btn-send').click();
  };
  const sessionsIn = (store) =>
    Object.entries(store)
      .filter(([k]) => k.startsWith('ps.s.'))
      .map(([, v]) => v)
      .sort((a, b) => b.updatedAt - a.updatedAt);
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
  const waitBubble = async (p, minLen, timeoutMs = 60000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const len = await p.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent?.length ?? 0).catch(() => 0);
      const cur = await p.locator('.cursor').count().catch(() => 0);
      if (len > minLen && cur === 0) return len;
      await sleep(300);
    }
    return 0;
  };

  await seedSettings();
  await clearAll();
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForLoadState('domcontentloaded');
  await showFloating(page);

  // ============ OPT-R1 真实模型请求成功（完成态无截断/不完整标记） ============
  if (RUN('R1')) {
    if (!LIVE) llmState.mode = 'ok';
    await ask(page, '请回答 MRKR1OK 的问题');
    const ai = await waitAnyAi(
      (m) => /MRKR1OK|量子|文章|要点/.test(m.content ?? '') && !m.error && !m.incomplete,
      LIVE ? 120000 : 30000,
    );
    const len = await waitBubble(page, 20, LIVE ? 120000 : 30000);
    await L.shot(page, 'opt-r1-model-ok.png');
    rec.record('R1-model-request-ok', !!ai && len > 10, JSON.stringify({ found: !!ai, incomplete: ai?.incomplete ?? null, bubbleLen: len }));
  }

  // ============ OPT-R2 笔记写入成功（正文/来源/标签；live 做磁盘与双链校验） ============
  let tR2 = null;
  if (RUN('R2')) {
    if (!LIVE) llmState.mode = 'ok';
    const id = 't_optr2_' + Date.now();
    await seedTask({
      id, bvid: 'BVoptr2notes', page: 1, title: '可靠性笔记写入验证', status: 'queued',
      createdAt: Date.now(), updatedAt: Date.now(), attempts: 1,
      subtitle: Array.from({ length: 40 }, (_, i) => ({ from: i * 4, to: i * 4 + 4, content: `第 ${i + 1} 句：反向传播与注意力机制的协作测试。` })),
      subtitleLang: 'zh',
    });
    const review = await waitTask(id, (t) => t.status === 'review', LIVE ? 600000 : 120000);
    rec.record('R2-pipeline-reached-review', !!review?.noteBody, `bodyLen=${review?.noteBody?.length ?? 0}`);
    const confirmRes = await ctrl.evaluate(async (tid) => {
      const t = (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid];
      return chrome.runtime.sendMessage({ type: 'task.confirm', taskId: tid, body: t?.noteBody, tags: t?.draftTags, links: t?.draftLinks });
    }, id);
    const done = await waitTask(id, (t) => t.status === 'done', 60000);
    if (LIVE && done?.notePath) {
      const fp = path.join(L.VAULT, done.notePath);
      const content = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
      const links = [...content.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]);
      const badLinks = links.filter((l) => !fs.existsSync(path.join(L.VAULT, `${l}.md`)));
      rec.record(
        'R2-note-written-live',
        confirmRes?.ok !== false && /^---\n/.test(content) && /可靠性笔记写入验证|反向传播/.test(content) && badLinks.length === 0,
        `path=${done.notePath}, fm=${/^---\n/.test(content)}, links=${links.length}, bad=${badLinks.length}`,
      );
      await L.shot(page, 'opt-r2-note-live.png');
    } else if (!LIVE) {
      const put = [...restState.puts].reverse().find((p) => p.path.includes(encodeURIComponent('可靠性笔记写入验证')) || p.path.includes('可靠性笔记写入验证'));
      // mock 转写正文=mock LLM 模板文本（非真实字幕内容），断言"落盘=管线产物本身 + frontmatter 完整"
      const bodyHead = (done?.noteBody ?? '').replace(/\s+/g, '').slice(0, 12);
      const putBodyOk = !!put && bodyHead.length >= 8 && put.body.replace(/\s+/g, '').includes(bodyHead);
      const putFmOk = !!put && /^---\n/.test(put.body) && /title:/.test(put.body);
      rec.record('R2-note-written-mock', !!done?.notePath && putBodyOk && putFmOk, `path=${done?.notePath}, putPath=${put?.path}, fm=${putFmOk}, bodyEcho=${putBodyOk}`);
    }
    tR2 = id;
  }

  // ============ OPT-R3 多标签页并发消息完整保留 ============
  if (RUN('R3')) {
    if (!LIVE) llmState.mode = 'slow';
    const page2 = await ctx.newPage();
    await page2.goto('http://127.0.0.1:8787/b.html');
    await page2.waitForLoadState('domcontentloaded');
    await showFloating(page2);
    await page.getByTestId('btn-new-chat').click();
    await sleep(400);
    await ask(page, '并发问题一 MRKR3A');
    await page2.getByTestId('btn-new-chat').click();
    await sleep(300);
    await ask(page2, '并发问题二 MRKR3B');
    const dA = await waitAnyAi((m) => /MRKR3A|要点|回答/.test(m.content ?? '') && !m.error && !m.incomplete, 90000);
    const dB = await waitAnyAi((m) => /MRKR3B|要点|回答/.test(m.content ?? '') && !m.error && !m.incomplete, 90000);
    const st = await readAll();
    const ss = sessionsIn(st);
    const withA = ss.filter((s) => s.messages.some((m) => /MRKR3A/.test(m.content ?? '')));
    const withB = ss.filter((s) => s.messages.some((m) => /MRKR3B/.test(m.content ?? '')));
    const idx = st['ps.sessions'];
    const bothIndexed = Array.isArray(idx) && withA[0] && idx.includes(withA[0].id) && withB[0] && idx.includes(withB[0].id);
    rec.record(
      'R3-multi-tab-no-loss',
      !!dA && !!dB && withA.length === 1 && withB.length === 1 && withA[0]?.id !== withB[0]?.id && bothIndexed,
      JSON.stringify({ dAok: !!dA, dBok: !!dB, withA: withA.length, withB: withB.length, idxIsArray: Array.isArray(idx) }),
    );
    await L.shot(page, 'opt-r3-tab-a.png');
    await L.shot(page2, 'opt-r3-tab-b.png');
    await page2.close().catch(() => {});
  }

  // ============ OPT-R4 存储并发交错写无丢失（模拟产品 mergeIndex 算法：记录键原子写 + 索引读改写带读回校验重试） ============
  if (RUN('R4')) {
    await clearAll();
    const c1 = await L.openExtPage(ctx, extId, 'options.html');
    const c2 = await L.openExtPage(ctx, extId, 'options.html');
    // 两个上下文各自交错写 20 会话 + 20 任务；索引合并与 src/shared/storage.ts 的 mergeIndex 同款
    // （读索引→并入缺失 id→写回→读回校验，被并发覆盖则重试）——验证该算法在并发交错下不丢成员。
    const mk = (prefix, ctrlPage) => ctrlPage.evaluate(async (pfx) => {
      const mergeIndex = async (key, id) => {
        for (let attempt = 0; attempt < 4; attempt++) {
          const raw = (await chrome.storage.local.get(key))[key];
          const idx = Array.isArray(raw) ? raw : Object.keys(raw ?? {});
          if (idx.includes(id)) return true;
          const merged = [...idx, id];
          await chrome.storage.local.set({ [key]: merged });
          const back = (await chrome.storage.local.get(key))[key];
          if (Array.isArray(back) && back.includes(id)) return true;
        }
        return false;
      };
      let allMerged = true;
      for (let i = 0; i < 20; i++) {
        const sid = `${pfx}_s_${i}`;
        const tid = `${pfx}_t_${i}`;
        await chrome.storage.local.set({ ['ps.s.' + sid]: { id: sid, title: `${pfx} 会话 ${i}`, createdAt: 1, updatedAt: Date.now(), messages: [] } });
        await chrome.storage.local.set({ ['ps.t.' + tid]: { id: tid, title: `${pfx} 任务 ${i}`, status: 'done', createdAt: 1, updatedAt: Date.now() } });
        allMerged = allMerged && (await mergeIndex('ps.sessions', sid)) && (await mergeIndex('ps.tasks', tid));
        await new Promise((r) => setTimeout(r, 5)); // 拉开交错窗口
      }
      return allMerged;
    }, prefix);
    const [w1, w2] = await Promise.all([mk('ctxA', c1), mk('ctxB', c2)]);
    const ssMap = await L.readSessionsMap(c1);
    const ttMap = await L.readTasksMap(c1);
    const idxS = await c1.evaluate(async () => (await chrome.storage.local.get('ps.sessions'))['ps.sessions']);
    const idxT = await c1.evaluate(async () => (await chrome.storage.local.get('ps.tasks'))['ps.tasks']);
    const sOk = ['ctxA', 'ctxB'].every((p) => Array.from({ length: 20 }, (_, i) => `${p}_s_${i}`).every((id) => ssMap[id]));
    const tOk = ['ctxA', 'ctxB'].every((p) => Array.from({ length: 20 }, (_, i) => `${p}_t_${i}`).every((id) => ttMap[id]));
    const idxOk = Array.isArray(idxS) && idxS.length === 40 && Array.isArray(idxT) && idxT.length === 40;
    rec.record('R4-concurrent-record-writes', w1 === true && w2 === true && sOk && tOk && idxOk,
      JSON.stringify({ sessions: Object.keys(ssMap).length, tasks: Object.keys(ttMap).length, idxS: Array.isArray(idxS) ? idxS.length : typeof idxS, idxT: Array.isArray(idxT) ? idxT.length : typeof idxT }));
    await c1.close().catch(() => {});
    await c2.close().catch(() => {});
  }

  // ============ OPT-R5 超时注入（mock 挂起 + llmTimeoutOverrideMs） ============
  if (RUN('R5')) {
    if (LIVE) {
      rec.record('R5-timeout-injection', false, 'SKIP: 注入用例仅 mock 模式执行（live 无可控注入端点），见 legacy-adaptation/矩阵 §1');
    } else {
      llmState.mode = 'hang';
      await seedSettings({ llmTimeoutOverrideMs: 3000 });
      const id = 't_optr5_' + Date.now();
      await seedTask({
        id, bvid: 'BVoptr5timeout', page: 1, title: '超时注入验证', status: 'queued',
        createdAt: Date.now(), updatedAt: Date.now(), attempts: 1,
        subtitle: [{ from: 0, to: 2, content: '超时测试字幕' }], subtitleLang: 'zh',
      });
      const failed = await waitTask(id, (t) => t.status === 'failed' && /超时/.test(t.error ?? ''), 30000);
      rec.record('R5-timeout-marked-incomplete',
        !!failed && failed.incomplete === 'timeout' && /PARTIAL-TIMEOUT/.test(failed.partialBody ?? ''),
        JSON.stringify({ status: failed?.status, incomplete: failed?.incomplete, err: (failed?.error ?? '').slice(0, 50), partialLen: failed?.partialBody?.length ?? 0 }));
      await L.shot(page, 'opt-r5-timeout.png');
      await seedSettings(); // 恢复默认超时
      llmState.mode = 'ok';
    }
  }

  // ============ OPT-R6 流中断注入（SSE 中途 destroy） ============
  if (RUN('R6')) {
    if (LIVE) {
      rec.record('R6-stream-cut-injection', false, 'SKIP: 注入用例仅 mock 模式执行');
    } else {
      llmState.mode = 'cut';
      await ask(page, '请回答 MRKR6CUT 的问题');
      const ai = await waitAnyAi((m) => /流式传输中断|中断/.test(m.error ?? ''), 30000);
      const isErrorBubble = await page.locator('.msg.ai .bubble').last().evaluate((el) => el.classList.contains('error-bubble')).catch(() => true);
      rec.record('R6-cut-is-error-not-done', !!ai && !ai.incomplete && isErrorBubble,
        JSON.stringify({ err: (ai?.error ?? '').slice(0, 60), incomplete: ai?.incomplete ?? null, errorBubble: isErrorBubble }));
      await L.shot(page, 'opt-r6-cut.png');
      llmState.mode = 'ok';
    }
  }

  // ============ OPT-R7 用户主动停止（btn-stop） ============
  if (RUN('R7')) {
    if (!LIVE) llmState.mode = 'slow';
    await ask(page, '请回答 MRKR7STOP 的问题');
    let sawStreaming = false;
    for (let i = 0; i < 100; i++) {
      const cursor = await page.locator('.cursor').count().catch(() => 0);
      const len = await page.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent?.length ?? 0).catch(() => 0);
      if (cursor === 1 && len >= 12) { sawStreaming = true; break; }
      await sleep(120);
    }
    const stopBtn = await page.getByTestId('btn-stop').count();
    await page.getByTestId('btn-stop').click();
    const ai = await waitAnyAi((m) => m.incomplete === 'stopped' && (m.content ?? '').length >= 12, 20000);
    const badge = await page.getByTestId('badge-incomplete-stopped').count().catch(() => 0);
    rec.record('R7-user-stop-keeps-partial',
      sawStreaming && stopBtn === 1 && !!ai && !ai.error && badge >= 1,
      JSON.stringify({ sawStreaming, stopBtn, incomplete: ai?.incomplete ?? null, len: ai?.content?.length ?? 0, badge }));
    await L.shot(page, 'opt-r7-stopped.png');
    if (!LIVE) llmState.mode = 'ok';
  }

  // ============ OPT-R8 finish_reason=length 截断标志 ============
  if (RUN('R8')) {
    if (LIVE) {
      rec.record('R8-length-flag', false, 'SKIP: length 由 mock SSE 确定性注入（live 无法稳定触发 max_tokens 截断）');
    } else {
      llmState.mode = 'length';
      await ask(page, '请回答 MRKR8LEN 的问题');
      const ai = await waitAnyAi((m) => m.incomplete === 'truncated', 30000);
      const badge = await page.getByTestId('badge-incomplete-truncated').count().catch(() => 0);
      rec.record('R8-length-flag', !!ai && !ai.error && badge === 1,
        JSON.stringify({ incomplete: ai?.incomplete ?? null, badge }));
      await L.shot(page, 'opt-r8-truncated.png');
      llmState.mode = 'ok';
    }
  }

  // ============ OPT-R9/R10 写入失败 ok:false + 重试保留编辑并最终落盘 ============
  if (RUN('R9') || RUN('R10')) {
    if (!LIVE) llmState.mode = 'ok';
    // 任务台走 popup（fix6 模式）
    const popup = await L.openExtPage(ctx, extId, 'popup.html');
    const id = 't_optr9_' + Date.now();
    await seedTask({
      id, bvid: 'BVoptr9write', page: 1, title: '写入失败重试验证', status: 'review',
      createdAt: Date.now() - 5000, updatedAt: Date.now() - 5000, attempts: 1,
      noteBody: '管线原始正文', draftTags: ['原标签'], draftLinks: [],
    });
    // R9：REST 不可达（live=坏端口注入；mock=停 mock REST）→ 确认必须失败且编辑保留
    if (LIVE) {
      await ctrl.evaluate(async (bad) => {
        const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
        s.restPort = bad;
        await chrome.storage.local.set({ 'ps.settings': s });
      }, 29999);
    } else {
      await stopRest();
    }
    await popup.reload();
    await popup.getByTestId('task-row').first().waitFor({ timeout: 8000 });
    const row = popup.locator('[data-testid="task-row"][data-status="review"]').first();
    await row.getByTestId('btn-review').click();
    await popup.getByTestId('review-editor').waitFor({ timeout: 5000 });
    await popup.getByTestId('review-body').fill('EDITED-BODY-OPTR9 人工编辑后的正文，失败重试必须保留。');
    await popup.getByTestId('review-tags').fill('OPTR9标签');
    await popup.getByTestId('btn-confirm-write').click();
    const failed = await waitTask(id, (t) => t.status === 'failed', 30000);
    await popup.waitForTimeout(600);
    const editorKept = (await popup.getByTestId('review-editor').count()) === 1;
    const bodyKept = editorKept ? await popup.getByTestId('review-body').inputValue() : '';
    const confirmFalse = await ctrl.evaluate(async (tid) => {
      const t = (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid];
      return t?.status;
    }, id);
    rec.record('R9-write-fail-ok-false-keeps-edit',
      failed?.status === 'failed' && confirmFalse === 'failed' && editorKept && /EDITED-BODY-OPTR9/.test(bodyKept),
      JSON.stringify({ status: failed?.status, editorKept, bodyKept: bodyKept.slice(0, 30) }));
    await L.shot(popup, 'opt-r9-write-fail.png');
    // R10：恢复 REST → 再确认 → 成功且编辑内容落盘
    if (LIVE) {
      await ctrl.evaluate(async (port) => {
        const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
        s.restPort = port;
        await chrome.storage.local.set({ 'ps.settings': s });
      }, LIVE_REST.port);
    } else {
      await startRest();
    }
    await popup.getByTestId('btn-confirm-write').click();
    // 关闭轮适配：真 LLM 打标当前延迟波动大（实测同 key ping 1.5s~37s），45s 窗口不足致假失败；
    // 放宽至 180s（历史环境对策同性质：超时放宽，断言语义不变）
    const done = await waitTask(id, (t) => t.status === 'done', 180000);
    let contentOk = false;
    let where = '';
    if (LIVE && done?.notePath) {
      const fp = path.join(L.VAULT, done.notePath);
      const c = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
      contentOk = /EDITED-BODY-OPTR9/.test(c) && /OPTR9标签/.test(c);
      where = `disk:${done.notePath}`;
    } else if (!LIVE) {
      const put = [...restState.puts].reverse().find((p) => /EDITED-BODY-OPTR9/.test(p.body));
      contentOk = !!put && /OPTR9标签/.test(put.body);
      where = `mockPut:${put?.path ?? '(none)'}`;
    }
    rec.record('R10-retry-keeps-edit-and-lands', done?.status === 'done' && contentOk,
      JSON.stringify({ status: done?.status, where }));
    await L.shot(popup, 'opt-r10-retry-ok.png');
    await popup.close().catch(() => {});
  }

  // ============ OPT-R11 SW 重启续跑（僵尸任务启动复位；原"流式中途 reload"方案见注释） ============
  // 预演发现（记录为差异/疑似缺陷，待开发确认）：流式 SSE 进行中执行 developerPrivate.reload
  // 会导致 Edge 153 浏览器进程整体退出（3/3 次稳定复现，非随机噪声；rel1 的 reload 均在空闲期）。
  // 故本用例改为确定性注入：种 status=transcribing 的僵尸任务（模拟流式中途 SW 死亡的落盘现场），
  // reload 后由产品"启动复位"路径续跑——与原方案测的是同一产品路径，且不依赖流式时序窗口。
  if (RUN('R11')) {
    if (LIVE) {
      rec.record('R11-sw-restart-resume', false, 'SKIP-live-timing: live 转写窗口不可控，mock 下验证同一 SW 启动复位路径');
    } else {
      llmState.mode = 'ok';
      const id = 't_optr11_' + Date.now();
      await seedTask({
        id, bvid: 'BVoptr11resume', page: 1, title: '重启续跑验证', status: 'transcribing',
        createdAt: Date.now() - 30000, updatedAt: Date.now() - 5000, attempts: 1,
        partialBody: '中断前的部分转写内容 PARTIAL-R11',
        subtitle: Array.from({ length: 30 }, (_, i) => ({ from: i * 4, to: i * 4 + 4, content: `续跑测试字幕第 ${i + 1} 句。` })),
        subtitleLang: 'zh',
      });
      await reloadExtension(extId); // SW 重启 → 启动复位接管僵尸任务
      ctrl = await L.openExtPage(ctx, extId, 'options.html'); // 重载后旧 ctrl 失效
      const review = await waitTask(id, (t) => t.status === 'review' || t.status === 'done', 120000);
      const dupes = await L.readTasksMap(ctrl);
      const sameBvid = Object.values(dupes).filter((t) => t.bvid === 'BVoptr11resume');
      rec.record('R11-sw-restart-resume',
        !!review?.noteBody && sameBvid.length === 1,
        JSON.stringify({ status: review?.status, bodyLen: review?.noteBody?.length ?? 0, instances: sameBvid.length }));
    }
  }

  // ============ OPT-R12 旧格式迁移（seedLegacyStorage → reload） ============
  if (RUN('R12')) {
    const now = Date.now();
    await L.seedLegacyStorage(
      ctrl,
      {
        s_old_r12: { id: 's_old_r12', title: '旧会话R12', createdAt: now - 90000, updatedAt: now - 1000,
          messages: [{ role: 'user', content: '旧问题R12', ts: now - 2000 }] },
      },
      {
        t_old_r12: { id: 't_old_r12', bvid: 'BVlegacyR12', page: 1, title: '旧任务R12', status: 'done',
          createdAt: now - 70000, updatedAt: now - 60000, attempts: 1, notePath: '11_Generate/旧任务R12.md' },
      },
      ['t_old_r12'],
    );
    await reloadExtension(extId);
    ctrl = await L.openExtPage(ctx, extId, 'options.html');
    let st = null;
    for (let i = 0; i < 20; i++) {
      st = await readAll();
      if (Array.isArray(st['ps.sessions']) && Array.isArray(st['ps.tasks'])) break;
      await sleep(500);
    }
    const ok =
      Array.isArray(st?.['ps.sessions']) && st['ps.sessions'].includes('s_old_r12') &&
      Array.isArray(st?.['ps.tasks']) && st['ps.tasks'].includes('t_old_r12') &&
      st?.['ps.s.s_old_r12']?.messages?.length === 1 &&
      st?.['ps.t.t_old_r12']?.title === '旧任务R12' &&
      !st?.['ps.taskOrder'];
    rec.record('R12-legacy-migration', !!ok, JSON.stringify({ idxS: st?.['ps.sessions'], idxT: st?.['ps.tasks'], orderGone: !st?.['ps.taskOrder'] }));
    await L.shot(ctrl, 'opt-r12-migrated.png');
  }

  // ============ OPT-R13 429 退避（mock 前 N 次 429 后 ok） ============
  if (RUN('R13')) {
    if (LIVE) {
      rec.record('R13-429-backoff', false, 'SKIP: 429 为确定性 mock 注入；live 资源包耗尽的机会性观察记录于 env-report');
    } else {
      llmState.mode = 'retry429';
      llmState.hits = 0;
      llmState.n429 = 1; // 第 1 次 429 → 立即(0s)重试 → 成功
      const id = 't_optr13_' + Date.now();
      console.log('[R13] seeding task...');
      await seedTask({
        id, bvid: 'BVoptr13429', page: 1, title: '退避重试验证', status: 'queued',
        createdAt: Date.now(), updatedAt: Date.now(), attempts: 1,
        subtitle: [{ from: 0, to: 2, content: '退避测试字幕' }], subtitleLang: 'zh',
      });
      console.log('[R13] seeded, llmHits so far =', llmRequests.length);
      const review = await waitTask(id, (t) => t.status === 'review' || t.status === 'done' || t.status === 'failed', 120000);
      const hits429 = llmRequests.filter((r) => r.mode === 'retry429').length;
      rec.record('R13-429-backoff', !!review?.noteBody && hits429 >= 2,
        JSON.stringify({ status: review?.status, attempts: review?.attempts, llmHits: hits429 }));
      llmState.mode = 'ok';
    }
  }

  await ctrl.close().catch(() => {});
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch { /* ignore */ }
  server.kill();
  process.exit(2);
}
server.kill();
process.exit(rec.finish() ? 0 : 1);
