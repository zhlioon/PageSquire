// opt-t.mjs —— 五项优化验收 · 任务归档组驱动（矩阵 OPT-T1..T9，test-matrix.md §3）
//
// 用法：
//   node opt-t.mjs              # 默认 mock（本地 mock LLM + mock REST + 测试页）
//   node opt-t.mjs --live       # 真链路：真实 LLM（.env）+ 测试库 REST 27224（落盘做磁盘校验）
//   node opt-t.mjs --only=T2,T5 # 只跑指定用例
// 用例地图（对照矩阵）：
//   T1 真实登录 B 站抓字幕关页续跑 —— 先检测登录态（DedeUserID）：未登录 SKIP+记录（B1 BLOCKED，不伪造）；
//      已登录则用 PS_BILI_CC_BVID 指定的有 CC 字幕视频跑全链路（入队→关页→后台→review→确认→测试库落盘）
//   T2 预置字幕关页续跑（零页面依赖强证明：种子任务后关闭全部测试页，管线照跑到 review）
//   T3 草稿编辑关闭重开恢复（正文/标签/双链三字段，防抖落盘）
//   T4 写入失败→重试→编辑保留并最终落盘（mock=停/起 REST；live=坏端口→恢复测试库端口）
//   T5 网页回复归档 e2e（arch-pending → 任务台 data-kind=chat 预览编辑确认 → arch-done 持久 →
//      失败恢复 → 打开笔记 btn-open-note（vault 名空=复制路径提示）→ 返回来源 btn-open-source）
//   T6 >30 条任务待办可见且置顶（32 未完结 + 3 done 构造）
//   T7 原始字幕归档开关（archiveRawSubtitle=true → .ps-raw 落盘；live=测试库磁盘断言）
//   T8 放弃流（review → 放弃 → cancelled 且不落盘）
//   T9 旧格式 review 草稿迁移（seedLegacyStorage → reload → 草稿可编辑可确认）
// 阶段二 testid（rel2 已核对）：task-row[data-status][data-kind] / btn-review / review-editor /
//   review-body / review-tags / review-links / btn-confirm-write / btn-discard / btn-retry /
//   kind-chip / arch-pending / arch-done / btn-open-note / btn-open-source / open-note-hint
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
const rec = L.makeRecorder(LIVE ? 'opt-t-live' : 'opt-t');
console.log(`[opt-t] mode=${LIVE ? 'LIVE (real LLM + test vault REST)' : 'MOCK'}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

// ---------- mock LLM（ok 模板回复；转写正文=模板，断言用落盘=管线产物本身） ----------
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
    let marker = 'NOMARK';
    try {
      const parsed = JSON.parse(body || '{}');
      const users = (parsed.messages ?? []).filter((m) => m.role === 'user');
      const m = (users.at(-1)?.content ?? '').match(/MRK[0-9A-Z]+/);
      if (m) marker = m[0];
    } catch { /* ignore */ }
    const reply = `回答完成。关于 ${marker}：第一要点；第二要点；第三要点。OPTT。`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunks = reply.match(/.{1,12}/gs) ?? [reply];
    let i = 0;
    const timer = setInterval(() => {
      if (i >= chunks.length) {
        clearInterval(timer);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[i] } }] })}\n\n`);
      i += 1;
    }, 12);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));

// ---------- mock Obsidian Local REST（live 时不用，但保持起停可用） ----------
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
if (!LIVE) await startRest();

// ---------- 测试页 + 浏览器 ----------
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await sleep(1200);
const LIVE_LLM = { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', key: L.readLlmApiKey(), model: L.readLlmModel() };
const LIVE_REST = { port: L.readRestPort(), key: L.readRestApiKey() };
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
  let ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async (cfg) => {
    await chrome.storage.local.set({ 'ps.settings': cfg, 'ps.ui': { floatingVisible: true } });
  }, {
    llmBaseUrl: LIVE ? LIVE_LLM.baseUrl : `http://127.0.0.1:${llmPort}/v1`,
    llmApiKey: LIVE ? LIVE_LLM.key : 'mock-key',
    llmModel: LIVE ? LIVE_LLM.model : 'mock-model',
    restPort: LIVE ? LIVE_REST.port : mockRestPort,
    restApiKey: LIVE ? LIVE_REST.key : 'mock-rest-key',
    noteDir: '11_Generate/.ps-opt/',
    // 关闭轮修正（T1 真实打标）：tagRulesPath 空 → 产品按设计跳过打标（tagWarn=未配置打标规则，
    // draftTags 空 → 落盘 frontmatter 无 tags，T1 磁盘核对「标签」必然失败）。
    // 指向 m3 同款规则文件（测试库 .ps-qa/rules-test.md，m3 已实证该配置下真实打标 tags 首项=「B站」）
    tagRulesPath: '11_Generate/.ps-qa/rules-test.md',
    sessionRetentionDays: 30,
    autoExpand: false,
    archiveRawSubtitle: false,
    previewBeforeWrite: true,
    obsidianVaultName: '',
  });
  await L.clearSessionStorage(ctrl);
  await L.clearTaskStorage(ctrl);

  const waitTask = async (id, pred, timeoutMs = 60000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const t = await ctrl
        .evaluate(async (tid) => (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid], id)
        .catch(async () => {
          try { await ctrl.close(); } catch { /* closed */ }
          ctrl = await L.openExtPage(ctx, extId, 'options.html');
          return ctrl.evaluate(async (tid) => (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid], id);
        });
      if (t && pred(t)) return t;
      await sleep(300);
    }
    return null;
  };
  const seedTask = (task) => L.writeTaskRecord(ctrl, task);
  const seedSubtitle = (n = 40) =>
    Array.from({ length: n }, (_, i) => ({ from: i * 4, to: i * 4 + 4, content: `第 ${i + 1} 句：归档链路测试字幕，讲述管线与确认流。` }));

  const page = await ctx.newPage();
  const showFloating = async (p) => {
    for (let i = 0; i < 24; i++) {
      if (await p.evaluate(() => !!document.getElementById('__pagesquire_host__')).catch(() => false)) break;
      await p.waitForTimeout(250);
    }
    if ((await p.getByTestId('ps-panel').count()) === 1) return;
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
  const waitAnswer = async (p, timeoutMs = 90000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const cur = await p.locator('.cursor').count().catch(() => 1);
      if (cur === 0) {
        const txt = await p.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent ?? '').catch(() => '');
        if (txt.length > 3) return txt;
      }
      await sleep(250);
    }
    return '';
  };
  /** 开任务台（popup 标签页模式） */
  const openConsole = async () => {
    const popup = await L.openExtPage(ctx, extId, 'popup.html');
    await popup.getByTestId('task-row').first().waitFor({ timeout: 8000 }).catch(() => {});
    return popup;
  };

  // ============ OPT-T1 真实登录 B 站全链路（BLOCKED B1：未登录则 SKIP+记录，不伪造） ============
  // 关闭轮适配（候选 3 验收）：
  //   1) 登录判据改为 nav API isLogin 为主（Node 侧 ctx.request 与浏览器共享 cookie，httpOnly 一并携带，
  //      无 CORS 问题）；document.cookie DedeUserID 仅作 nav 网络不可达时的退化判据（旧判据，保留兼容）。
  //   2) 全链路增强（final-decision D1 关闭口径）：真实视频页抓字幕 → 关页 → 后台续跑 → review 草稿
  //      确认（先编辑追加 T1-EDITED）→ 测试库落盘 → 磁盘核对最终 Markdown（正文编辑保留 / frontmatter
  //      source=真实 bvid / source_type=bilibili / tags 非空 / 双链 bad=0）。
  if (RUN('T1')) {
    const NAV_API = 'https://api.bilibili.com/x/web-interface/nav';
    const NAV_UA =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36 Edg/153.0.0.0';
    let loginState = 'PROBE-ERROR';
    let loginMethod = null;
    let navProbe = null;
    try {
      const r = await ctx.request.get(NAV_API, {
        timeout: 15000,
        headers: { 'User-Agent': NAV_UA, Referer: 'https://www.bilibili.com/' },
      });
      const j = await r.json().catch(() => null);
      navProbe = { code: j?.code ?? null, isLogin: j?.data?.isLogin ?? null };
      if (j?.code === 0 && j?.data?.isLogin === true) {
        loginState = 'LOGGED-IN';
        loginMethod = 'nav-api';
      } else if (j) {
        loginState = 'NOT-LOGGED-IN';
        loginMethod = 'nav-api';
      }
    } catch {
      /* nav 网络不可达 → 退化 document.cookie 判据 */
    }
    if (loginState === 'PROBE-ERROR') {
      const bp = await ctx.newPage();
      try {
        await bp.goto('https://www.bilibili.com', { timeout: 45000, waitUntil: 'domcontentloaded' });
        await bp.waitForTimeout(2500);
        loginState = (await bp.evaluate(() => document.cookie.includes('DedeUserID'))) ? 'LOGGED-IN' : 'NOT-LOGGED-IN';
        loginMethod = 'cookie-fallback';
      } catch (e) {
        loginState = 'PROBE-ERROR: ' + String(e).slice(0, 60);
      } finally {
        await bp.close().catch(() => {});
      }
    }
    if (loginState !== 'LOGGED-IN') {
      rec.record(
        'T1-bili-logged-subtitle-e2e',
        false,
        `BLOCKED(B1): bilibili=${loginState}（method=${loginMethod}，nav=${JSON.stringify(navProbe)}）；解锁=cd qa/harness && node opt-login-bili.mjs 等待扫码（QA profile 持久登录态）`,
      );
    } else {
      const bvid = process.env.PS_BILI_CC_BVID || 'BV1FZap6CEw6'; // 需已知有 CC 字幕的视频，可用 env 覆盖
      const t0 = Date.now();
      const bili = await ctx.newPage();
      try {
        await bili.goto(`https://www.bilibili.com/video/${bvid}`, { timeout: 45000, waitUntil: 'domcontentloaded' });
        await bili.waitForTimeout(2500);
        await showFloating(bili);
        await bili.getByTestId('btn-bili-convert').click();
        // enqueueMs 计量口径（关闭轮修正）：从点击（入队请求发出）到任务记录 createdAt 的差值，
        // 即产品真实入队时延——原口径从 goto 起算，把真实 B 站页面加载时间误计入（实测 8.4s 假超标）
        const tClick = Date.now();
        await bili.waitForTimeout(1200);
        await bili.close(); // 立即关页 → 后台续跑
        // 找到刚入队的任务
        let tid = null;
        let createdAt = null;
        for (let i = 0; i < 30 && !tid; i++) {
          const m = await L.readTasksMap(ctrl);
          const newest = Object.values(m).filter((t) => t.bvid === bvid).sort((a, b) => b.createdAt - a.createdAt)[0];
          if (newest) { tid = newest.id; createdAt = newest.createdAt; }
          await sleep(400);
        }
        const enqueueMs = createdAt ? createdAt - tClick : -1;
        const review = tid
          ? await waitTask(tid, (t) => t.status === 'review' || t.status === 'done' || t.status === 'failed', LIVE ? 420000 : 120000)
          : null;
        // —— 全链路后半段：review 编辑 → 确认 → 落盘 → 磁盘核对（live） ——
        let confirmed = null;
        let wokeForDone = false;
        const disk = { checked: false, fm: false, sourceOk: false, sourceTypeOk: false, tagsOk: false, editedKept: false, links: 0, badLinks: 0, bodyLen: 0, notePath: null };
        if (review && review.status === 'review' && tid) {
          // 诊断（关闭轮）：dump 打标产物与告警，判别 tags 缺失根因（打标降级 vs UI 链路丢失）
          const revDump = await ctrl.evaluate(async (k) => {
            const t = (await chrome.storage.local.get(k))[k];
            return { draftTags: t?.draftTags ?? null, draftLinks: t?.draftLinks ?? null, tagWarn: t?.tagWarn ?? null };
          }, 'ps.t.' + tid);
          console.log('[T1-diag] review dump =', JSON.stringify(revDump));
          const c = await openConsole();
          try {
            // T1 为套件首个用例（开场已 clearTaskStorage），任务台内唯一 review 即本任务
            const rr = c.locator('[data-testid="task-row"][data-status="review"]').first();
            await rr.getByTestId('btn-review').click();
            await c.getByTestId('review-editor').waitFor({ timeout: 8000 });
            const orig = await c.getByTestId('review-body').inputValue();
            await c.getByTestId('review-body').fill(orig + '\n\nT1-EDITED 真链路人工编辑段。');
            await c.getByTestId('btn-confirm-write').click();
            confirmed = await waitTask(tid, (t) => t.status === 'done' || t.status === 'failed', 120000);
            if (!confirmed || confirmed.status !== 'done') {
              // 兜底唤醒（候选 2 起 keepalive 已修复，理论不触发；触发则如实记录）
              await ctrl.evaluate(async () => {
                await chrome.runtime.sendMessage({ type: 'task.enqueue' }).catch(() => undefined);
              }).catch(() => undefined);
              wokeForDone = true;
              confirmed = await waitTask(tid, (t) => t.status === 'done' || t.status === 'failed', 120000);
            }
            if (LIVE && confirmed?.status === 'done' && confirmed.notePath) {
              const fp = path.join(L.VAULT, confirmed.notePath);
              const ct = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
              const links = [...ct.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]);
              const badLinks = links.filter((l) => !fs.existsSync(path.join(L.VAULT, `${l}.md`)));
              disk.checked = true;
              disk.fm = /^---\n/.test(ct);
              disk.sourceOk = new RegExp(`bilibili\\.com/video/${bvid}`).test(ct);
              disk.sourceTypeOk = /source_type: bilibili/.test(ct);
              disk.tagsOk = /tags:/.test(ct) && (ct.match(/^  - "/gm) ?? []).length > 0;
              disk.editedKept = /T1-EDITED/.test(ct);
              disk.links = links.length;
              disk.badLinks = badLinks.length;
              disk.bodyLen = ct.length;
              disk.notePath = confirmed.notePath;
              await L.shot(c, 'opt-t1-confirmed-done.png');
            }
          } finally {
            await c.close().catch(() => {});
          }
        }
        const diskOk = LIVE
          ? disk.checked && disk.fm && disk.sourceOk && disk.sourceTypeOk && disk.tagsOk && disk.editedKept && disk.badLinks === 0
          : false;
        rec.record(
          'T1-bili-logged-subtitle-e2e',
          !!review && review.status === 'review' && enqueueMs < 5000 && confirmed?.status === 'done' && diskOk,
          JSON.stringify({
            bvid, tid, loginMethod, enqueueMs,
            reviewStatus: review?.status,
            subtitleLen: review?.subtitle?.length ?? null,
            noteBodyLen: review?.noteBody?.length ?? 0,
            confirmStatus: confirmed?.status ?? null,
            wokeForDone, disk, tagWarn: (await ctrl.evaluate(async (k) => ((await chrome.storage.local.get(k))[k]?.tagWarn) ?? null, 'ps.t.' + tid).catch(() => null)),
          }),
        );
        // 证据截图：入队视频页已按语义关闭（后台续跑），留存=opt-t1-confirmed-done.png（任务台确认态）
      } catch (e) {
        rec.record('T1-bili-logged-subtitle-e2e', false, 'RUN-ERROR: ' + String(e).slice(0, 160));
        await bili.close().catch(() => {});
      }
    }
  }

  // ============ OPT-T2 预置字幕关页续跑（种子任务后关闭全部测试页 → 管线零页面依赖） ============
  if (RUN('T2')) {
    const id = 't_optt2_' + Date.now();
    await page.goto('http://127.0.0.1:8787/a.html', { waitUntil: 'domcontentloaded' });
    await seedTask({
      id, bvid: 'BVoptt2close', page: 1, title: '关页续跑验证', status: 'queued',
      createdAt: Date.now(), updatedAt: Date.now(), attempts: 1,
      subtitle: seedSubtitle(40), subtitleLang: 'zh',
    });
    await page.close(); // 关掉唯一的测试页（管线必须照跑）
    const review = await waitTask(id, (t) => t.status === 'review', LIVE ? 420000 : 120000);
    rec.record('T2-close-tab-pipeline-continues', !!review?.noteBody, JSON.stringify({ status: review?.status, bodyLen: review?.noteBody?.length ?? 0 }));
  }

  // ============ OPT-T3 草稿编辑关闭重开恢复（三字段防抖落盘；自包含：先清队列防 T2 残留 review 行） ============
  if (RUN('T3')) {
    await L.clearTaskStorage(ctrl);
    const id = 't_optt3_' + Date.now();
    await seedTask({
      id, bvid: 'BVoptt3draft', page: 1, title: '草稿恢复验证', status: 'review',
      createdAt: Date.now() - 5000, updatedAt: Date.now() - 5000, attempts: 1,
      noteBody: '管线原始正文', draftTags: ['旧标签'], draftLinks: ['旧双链'],
      subtitle: [{ from: 0, to: 2, content: '字幕' }],
    });
    const c1 = await openConsole();
    const row3 = c1.locator('[data-testid="task-row"][data-status="review"]').first();
    await row3.getByTestId('btn-review').click();
    await c1.getByTestId('review-editor').waitFor({ timeout: 5000 });
    await c1.getByTestId('review-body').fill('DRAFT-T3 人工编辑正文，关闭任务台重开必须恢复。');
    await c1.getByTestId('review-tags').fill('T3标签');
    await c1.getByTestId('review-links').fill('T3双链');
    await sleep(700); // 等 400ms 防抖落盘
    const persisted = await waitTask(id, (t) => /DRAFT-T3/.test(t.noteBody ?? ''), 8000);
    if (!persisted) {
      const dump = await ctrl.evaluate(async (tid) => (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid], id).catch(() => null);
      console.log('[T3-diag] persisted=false, task =', JSON.stringify(dump && { status: dump.status, noteBodyHead: (dump.noteBody ?? '').slice(0, 40), draftTags: dump.draftTags, draftLinks: dump.draftLinks }));
    }
    await c1.close();
    const c2 = await openConsole();
    const row3b = c2.locator('[data-testid="task-row"][data-status="review"]').first();
    await row3b.getByTestId('btn-review').click();
    await c2.getByTestId('review-editor').waitFor({ timeout: 5000 });
    const body = await c2.getByTestId('review-body').inputValue();
    const tags = await c2.getByTestId('review-tags').inputValue();
    const links = await c2.getByTestId('review-links').inputValue();
    rec.record('T3-draft-recover-after-reopen',
      !!persisted && /DRAFT-T3/.test(body) && /T3标签/.test(tags) && /T3双链/.test(links),
      JSON.stringify({ persisted: !!persisted, bodyOk: /DRAFT-T3/.test(body), tagsOk: /T3标签/.test(tags), linksOk: /T3双链/.test(links) }));
    await L.shot(c2, 'opt-t3-draft-recovered.png');
    await c2.close();
  }

  // ============ OPT-T4 写入失败→重试→编辑保留并最终落盘（自包含：先清队列防残留 review 行） ============
  if (RUN('T4')) {
    await L.clearTaskStorage(ctrl);
    const id = 't_optt4_' + Date.now();
    await seedTask({
      id, bvid: 'BVoptt4write', page: 1, title: '写入失败重试验证', status: 'review',
      createdAt: Date.now() - 5000, updatedAt: Date.now() - 5000, attempts: 1,
      noteBody: '管线原始正文', draftTags: ['原标签'], draftLinks: [],
      subtitle: [{ from: 0, to: 2, content: '字幕' }],
    });
    const c = await openConsole();
    // 第一腿：REST 不可达（live=坏端口；mock=停 mock REST）→ 确认失败
    if (LIVE) {
      await ctrl.evaluate(async (bad) => {
        const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
        s.restPort = bad;
        await chrome.storage.local.set({ 'ps.settings': s });
      }, 29999);
    } else {
      await stopRest();
    }
    await c.reload();
    const row4 = c.locator('[data-testid="task-row"][data-status="review"]').first();
    await row4.getByTestId('btn-review').click();
    await c.getByTestId('review-editor').waitFor({ timeout: 5000 });
    await c.getByTestId('review-body').fill('EDITED-T4 人工编辑后的正文，失败重试必须保留。');
    await c.getByTestId('review-tags').fill('T4标签');
    await c.getByTestId('btn-confirm-write').click();
    const failed = await waitTask(id, (t) => t.status === 'failed', 30000);
    await c.waitForTimeout(600);
    const editorKept = (await c.getByTestId('review-editor').count()) === 1;
    const bodyKept = editorKept ? await c.getByTestId('review-body').inputValue() : '';
    // 第二腿：恢复 → 再确认 → 成功且编辑保留落盘
    if (LIVE) {
      await ctrl.evaluate(async (port) => {
        const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
        s.restPort = port;
        await chrome.storage.local.set({ 'ps.settings': s });
      }, LIVE_REST.port);
    } else {
      await startRest();
    }
    await c.getByTestId('btn-confirm-write').click();
    let done = await waitTask(id, (t) => t.status === 'done', 45000);
    let wokeForDone = false;
    if (!done) {
      // 已知缺陷 #1（writing 卡 SW 回收）：唤醒 SW 后由启动复位兜底完成——记录唤醒事实
      await ctrl.evaluate(async () => {
        await chrome.runtime.sendMessage({ type: 'task.enqueue' }).catch(() => undefined);
      }).catch(() => undefined);
      wokeForDone = true;
      done = await waitTask(id, (t) => t.status === 'done', 60000);
    }
    let contentOk = false;
    let where = '';
    if (LIVE && done?.notePath) {
      const fp = path.join(L.VAULT, done.notePath);
      const ct = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
      contentOk = /EDITED-T4/.test(ct) && /T4标签/.test(ct);
      where = `disk:${done.notePath}`;
    } else {
      const put = [...restState.puts].reverse().find((p) => /EDITED-T4/.test(p.body));
      contentOk = !!put && /T4标签/.test(put.body);
      where = `mockPut:${put?.path ?? '(none)'}`;
    }
    rec.record('T4-writefail-retry-keeps-edit',
      failed?.status === 'failed' && editorKept && /EDITED-T4/.test(bodyKept) && done?.status === 'done' && contentOk,
      JSON.stringify({ failed: failed?.status, editorKept, done: done?.status, notePath: done?.notePath ?? null, where, wokeForDone }));
    if (!contentOk) console.log('[T4-diag] done =', JSON.stringify(done && { status: done.status, notePath: done.notePath, noteBodyHead: (done.noteBody ?? '').slice(0, 40) }));
    await L.shot(c, 'opt-t4-retry-ok.png');
    await c.close();
  }

  // ============ OPT-T5 网页回复归档 e2e（预览/确认/失败恢复/已归档标识/打开笔记/返回来源） ============
  if (RUN('T5')) {
    const p5 = await ctx.newPage();
    await p5.goto('http://127.0.0.1:8787/a.html', { waitUntil: 'domcontentloaded' });
    await showFloating(p5);
    await p5.getByTestId('btn-new-chat').click();
    await sleep(500);
    await ask(p5, '归档测试提问 MRKT5ARC');
    const ans = await waitAnswer(p5, LIVE ? 120000 : 40000);
    if (!ans) throw new Error('T5 前置失败：未收到回复');
    await p5.getByTestId('btn-save-note').last().click();
    // 消息出现「任务台待确认」标识（arch-pending）
    let pendingShown = false;
    for (let i = 0; i < 25; i++) {
      if ((await p5.getByTestId('arch-pending').count()) === 1) { pendingShown = true; break; }
      await sleep(200);
    }
    let chatId = null;
    for (let i = 0; i < 30 && !chatId; i++) {
      const st = await ctrl.evaluate(async () => chrome.storage.local.get(null));
      const found = Object.entries(st)
        .filter(([k, v]) => k.startsWith('ps.t.') && v && typeof v === 'object' && v.kind === 'chat')
        .map(([, v]) => v);
      if (found.length > 0) chatId = found[0].id;
      await sleep(200);
    }
    const c = await openConsole();
    const chatRow = c.locator('[data-testid="task-row"][data-kind="chat"]').first();
    const kindChip = await chatRow.locator('.kind-chip').textContent().catch(() => '');
    await chatRow.getByTestId('btn-review').click();
    await c.getByTestId('review-editor').waitFor({ timeout: 5000 });
    const orig = await c.getByTestId('review-body').inputValue();
    await c.getByTestId('review-body').fill(orig + '\n\nCHAT-T5-EDITED 人工补充段。');
    // 失败恢复腿：REST 不可达确认 → 失败 → 恢复再确认
    if (LIVE) {
      await ctrl.evaluate(async (bad) => {
        const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
        s.restPort = bad;
        await chrome.storage.local.set({ 'ps.settings': s });
      }, 29999);
    } else {
      await stopRest();
    }
    await c.getByTestId('btn-confirm-write').click();
    const failLeg = chatId ? await waitTask(chatId, (t) => t.status === 'failed', 30000) : null;
    await c.waitForTimeout(400);
    const editKeptAfterFail = /CHAT-T5-EDITED/.test(await c.getByTestId('review-body').inputValue().catch(() => ''));
    if (LIVE) {
      await ctrl.evaluate(async (port) => {
        const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
        s.restPort = port;
        await chrome.storage.local.set({ 'ps.settings': s });
      }, LIVE_REST.port);
    } else {
      await startRest();
    }
    await c.getByTestId('btn-confirm-write').click();
    const done5 = chatId ? await waitTask(chatId, (t) => t.status === 'done', 45000) : null;
    // 落盘内容断言
    let putOk = false;
    let putSrc = '';
    if (LIVE && done5?.notePath) {
      const ct = fs.readFileSync(path.join(L.VAULT, done5.notePath), 'utf8');
      putOk = /CHAT-T5-EDITED/.test(ct) && /source_type: web/.test(ct);
      putSrc = 'disk';
    } else {
      const put = [...restState.puts].reverse().find((x) => /CHAT-T5-EDITED/.test(x.body));
      putOk = !!put && /source_type: web/.test(put.body) && /a\.html/.test(put.body);
      putSrc = 'mock';
    }
    // 浮窗已归档标识（arch-done）+ 持久（刷新页面后仍在）
    let archShown = false;
    for (let i = 0; i < 25; i++) {
      if ((await p5.getByTestId('arch-done').count()) === 1) { archShown = true; break; }
      await sleep(200);
    }
    await p5.reload();
    await p5.waitForLoadState('domcontentloaded');
    await showFloating(p5);
    let archAfterReload = false;
    for (let i = 0; i < 25; i++) {
      if ((await p5.getByTestId('arch-done').count()) === 1) { archAfterReload = true; break; }
      await sleep(200);
    }
    await L.shot(p5, 'opt-t5-archived.png');
    // 返回来源：done 行 btn-open-source → 新标签打开原 URL
    const doneRow = c.locator('[data-testid="task-row"][data-status="done"]').first();
    const openTarget = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
    await doneRow.getByTestId('btn-open-source').click();
    const opened = await openTarget;
    const openedUrl = opened ? opened.url() : '';
    if (opened) await opened.close().catch(() => {});
    // 打开笔记（obsidianVaultName 空 → 复制路径提示）
    await doneRow.getByTestId('btn-open-note').click();
    await c.getByTestId('open-note-hint').waitFor({ timeout: 5000 });
    const hint = await c.getByTestId('open-note-hint').textContent();
    rec.record('T5-chat-archive-e2e',
      pendingShown && !!chatId && /网页/.test(kindChip) && !!failLeg && editKeptAfterFail && !!done5 && putOk && archShown && archAfterReload && /a\.html/.test(openedUrl) && /已复制笔记路径|笔记路径/.test(hint ?? ''),
      JSON.stringify({ pendingShown, chatId, kindChip, failLeg: !!failLeg, editKeptAfterFail, done: !!done5, putOk, putSrc, archShown, archAfterReload, openedUrl: openedUrl.slice(0, 40), hint: (hint ?? '').slice(0, 40) }));
    await c.close();
    await p5.close().catch(() => {});
  }

  // ============ OPT-T6 >30 条任务待办可见且置顶 ============
  if (RUN('T6')) {
    await L.clearTaskStorage(ctrl);
    const now = Date.now();
    await ctrl.evaluate(async (ts) => {
      const writes = {};
      const ids = [];
      // 32 条未完结（最旧一条 review + 混合状态）+ 3 条 done
      const rid = 't_optt6_review_oldest';
      ids.push(rid);
      writes['ps.t.' + rid] = {
        id: rid, bvid: 'BVoptt6', page: 1, title: '最旧待确认任务', status: 'review',
        createdAt: ts - 100000, updatedAt: ts - 100000, attempts: 1, noteBody: '待确认正文',
      };
      const states = ['queued', 'transcribing', 'tagging', 'failed', 'waiting-rest'];
      for (let i = 0; i < 31; i++) {
        const id = 't_optt6_pend_' + i;
        ids.push(id);
        writes['ps.t.' + id] = {
          id, bvid: 'BVoptt6p' + i, page: 1, title: '未完结任务' + i,
          status: states[i % states.length],
          createdAt: ts - 90000 + i * 100, updatedAt: ts - 80000 + i * 100, attempts: 1,
          error: states[i % states.length] === 'failed' ? '模拟失败原因' : undefined,
        };
      }
      for (let i = 0; i < 3; i++) {
        const id = 't_optt6_done_' + i;
        ids.push(id);
        writes['ps.t.' + id] = {
          id, bvid: 'BVoptt6d' + i, page: 1, title: '已完成任务' + i, status: 'done',
          createdAt: ts - 70000 + i * 100, updatedAt: ts - 50000, attempts: 1,
          notePath: '11_Generate/optt6done' + i + '.md', noteBody: 'x',
        };
      }
      writes['ps.tasks'] = ids;
      await chrome.storage.local.set(writes);
    }, now);
    const c = await openConsole();
    await c.waitForTimeout(600);
    const rowCount = await c.locator('[data-testid="task-row"]').count();
    const reviewVisible = await c.getByTestId('task-row').filter({ hasText: '最旧待确认任务' }).count();
    // 抽查未完结均可见（>30 条截断会丢尾部）
    const spot = [];
    for (const i of [0, 15, 30]) {
      spot.push(await c.getByTestId('task-row').filter({ hasText: `未完结任务${i}` }).count());
    }
    rec.record('T6-pending-visible-beyond-30',
      rowCount >= 32 && reviewVisible === 1 && spot.every((n) => n === 1),
      JSON.stringify({ rowCount, reviewVisible, spot }));
    await L.shot(c, 'opt-t6-pending-first.png');
    await c.close();
    await L.clearTaskStorage(ctrl);
  }

  // ============ OPT-T7 原始字幕归档开关（archiveRawSubtitle=true） ============
  if (RUN('T7')) {
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
      s.archiveRawSubtitle = true;
      s.previewBeforeWrite = false; // 直写路径快速到 done
      await chrome.storage.local.set({ 'ps.settings': s });
    });
    const id = 't_optt7_' + Date.now();
    await seedTask({
      id, bvid: 'BVoptt7raw', page: 1, title: '归档开关验证', status: 'queued',
      createdAt: Date.now(), updatedAt: Date.now(), attempts: 1,
      subtitle: seedSubtitle(30), subtitleLang: 'zh',
    });
    const done = await waitTask(id, (t) => t.status === 'done' || t.status === 'failed', LIVE ? 420000 : 120000);
    let rawOk = false;
    let rawWhere = '';
    if (LIVE) {
      const rawDir = path.join(L.VAULT, '11_Generate/.ps-opt/.ps-raw');
      const files = fs.existsSync(rawDir) ? fs.readdirSync(rawDir).filter((f) => f.includes('归档开关验证')) : [];
      rawOk = files.length > 0;
      rawWhere = `disk:${files.length} files`;
    } else {
      const put = [...restState.puts].reverse().find((p) => p.path.includes('.ps-raw') && decodeURIComponent(p.path).includes('归档开关验证'));
      rawOk = !!put && /第 1 句/.test(put.body);
      rawWhere = 'mockPut:.ps-raw';
    }
    rec.record('T7-raw-archive-switch', done?.status === 'done' && rawOk,
      JSON.stringify({ status: done?.status, rawWhere }));
    await ctrl.evaluate(async () => {
      const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
      s.archiveRawSubtitle = false;
      s.previewBeforeWrite = true;
      await chrome.storage.local.set({ 'ps.settings': s });
    });
  }

  // ============ OPT-T8 放弃流（review → 放弃 → cancelled 且不落盘） ============
  if (RUN('T8')) {
    const id = 't_optt8_' + Date.now();
    await seedTask({
      id, bvid: 'BVoptt8discard', page: 1, title: '放弃流验证', status: 'review',
      createdAt: Date.now() - 5000, updatedAt: Date.now() - 5000, attempts: 1,
      noteBody: '不应被写入的正文', draftTags: [], draftLinks: [],
      subtitle: [{ from: 0, to: 2, content: '字幕' }],
    });
    const c = await openConsole();
    const row8 = c.locator('[data-testid="task-row"][data-status="review"]').first();
    await row8.getByTestId('btn-review').click();
    await c.getByTestId('review-editor').waitFor({ timeout: 5000 });
    c.once('dialog', (d) => d.accept());
    await c.getByTestId('btn-discard').click();
    await c.waitForTimeout(1500);
    const cancelled = await ctrl.evaluate(async (tid) => (await chrome.storage.local.get('ps.t.' + tid))['ps.t.' + tid]?.status, id);
    let noFile = true;
    if (LIVE) {
      noFile = !fs.existsSync(path.join(L.VAULT, '11_Generate', '放弃流验证.md'));
    } else {
      noFile = ![...restState.puts].reverse().some((p) => decodeURIComponent(p.path).includes('放弃流验证'));
    }
    rec.record('T8-discard-no-write', cancelled === 'cancelled' && noFile,
      JSON.stringify({ status: cancelled, noFile }));
    await L.shot(c, 'opt-t8-discard.png');
    await c.close();
  }

  // ============ OPT-T9 旧格式 review 草稿迁移（迁移后草稿可编辑可确认） ============
  if (RUN('T9')) {
    const now = Date.now();
    const draftBody = 'DRAFT-T9 旧格式草稿正文';
    await L.seedLegacyStorage(ctrl, null, {
      t_old_t9: {
        id: 't_old_t9', bvid: 'BVlegacyT9', page: 1, title: '旧格式草稿任务', status: 'review',
        createdAt: now - 70000, updatedAt: now - 60000, attempts: 1,
        noteBody: draftBody, draftTags: ['旧标签'], draftLinks: [],
      },
    }, ['t_old_t9']);
    await reloadExtension(extId);
    ctrl = await L.openExtPage(ctx, extId, 'options.html');
    const migrated = await waitTask('t_old_t9', (t) => t.status === 'review' && /DRAFT-T9/.test(t.noteBody ?? ''), 20000);
    const c = await openConsole();
    const row9 = c.locator('[data-testid="task-row"][data-status="review"]').first();
    await row9.getByTestId('btn-review').click();
    await c.getByTestId('review-editor').waitFor({ timeout: 5000 });
    const body9 = await c.getByTestId('review-body').inputValue();
    await c.getByTestId('btn-confirm-write').click();
    const done9 = await waitTask('t_old_t9', (t) => t.status === 'done', 45000);
    rec.record('T9-legacy-draft-migrates',
      !!migrated && /DRAFT-T9/.test(body9) && done9?.status === 'done',
      JSON.stringify({ migrated: !!migrated, bodyOk: /DRAFT-T9/.test(body9), status: done9?.status }));
    await c.close();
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
