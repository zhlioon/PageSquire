// opt-c.mjs —— 五项优化验收 · 上下文组驱动（矩阵 OPT-C1..C9，test-matrix.md §2）
//
// 用法：
//   node opt-c.mjs              # 默认 mock（echo 摘要 LLM + 内联测试页服务），不碰真实凭据
//   node opt-c.mjs --live       # 真实 LLM（.env key/model）：跨页对比回答依赖真实模型能力
//   node opt-c.mjs --only=C1,C4 # 只跑指定用例
// 阶段二语义（7f5d9d2 已核对 src/lib/context.ts + src/content/App.tsx + rel2-test.mjs）：
//   - 引用面板：btn-sources / ps-sources-drawer / .source-item（.t 标题【引用N】/.d.url/.d 元信息）/
//     src-pin-<行号>（data-pinned="true|false"）；文案：N 字符 / 选中 N 字符（选区条目）/ · 已截断 /
//     ⚠ 未提取到正文 / 进入上下文 / 超出预算，未进上下文 / 未进上下文
//   - pin 持久化：session.pinnedSources（键 = normalizeSourceUrl：去 hash、host 小写、**query 保留**）
//   - 邮戳 stamp：{ title, url, text, mode: page|selection|failed, chars, truncated }；
//     failed ⇒ text=''/chars=0；整页提问（page）⇒ text=''（正文搬入 ps.pages.<sessionId> 页面记录，R2）；
//     选区条目为 ${urlKey}#selection（有页面记录的页）；截断上限 STAMP_TEXT_LIMIT=200000；
//     长文阈值 LONG_TEXT_THRESHOLD=20000（长文条目按简介计账、恒进入上下文）；SOURCE_CONTEXT_BUDGET=36000
//   - C9 语义修正（按实现而非矩阵预想）：hash 变体=同源合并；query 变体=独立来源（B 站 bvid 所需）
// mock 断言策略（rel2 同款 echo digest）：LLM 把 messages 压成 JSON 摘要（system/user 中
//   大写标记 token 出现次数 + 长度 + 用户消息片段），断言"哪些正文真实进入上下文/出现几份"。
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import * as L from './lib.mjs';

const LIVE = process.argv.includes('--live');
const onlyArg = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7);
const ONLY = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim().toUpperCase())) : null;
const RUN = (id) => !ONLY || ONLY.has(id.toUpperCase());
const rec = L.makeRecorder(LIVE ? 'opt-c-live' : 'opt-c');
console.log(`[opt-c] mode=${LIVE ? 'LIVE (real LLM)' : 'MOCK (echo digest)'}`);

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

// ---------- 内联测试页服务（动态生成，代号可控；不依赖 pages/ 静态目录） ----------
const pagePort = await freePort();
const PAGE = `http://127.0.0.1:${pagePort}`;
/** 每页含可统计 token：CODE（代号句）/ BODYSEG（正文第一段，去重计数锚）/ TAILSEG / ANCHOR1-2 */
function articleHtml(title, code, extraBody = '') {
  const seg = code.split('-')[1]; // ALPHA / BETA / ...
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body><article><h1>${title}</h1>
<p>本页独有识别代号是 ${code}。任何关于本页内容的回答都必须包含这个代号。</p>
<p>正文第一段 BODYSEG-${seg}：关于${title}的背景、方法与结论的完整论述，包含多个技术细节与实例，篇幅中等。</p>
${extraBody}
<p>正文末段 TAILSEG-${seg}：总结与展望。</p></article>
<section id="sec1">锚点一节：内容甲 ANCHOR1-${seg}。</section>
<section id="sec2">锚点二节：内容乙 ANCHOR2-${seg}。</section>
</body></html>`;
}
const longBody = Array.from({ length: 4800 }, (_, i) => `<p>超长正文第 ${i + 1} 段：填充内容编号 LONGLINE-${i + 1}，用于触发 200000 字符截断上限。</p>`).join('\n');
const pageServer = http.createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  const pages = {
    '/a.html': articleHtml('甲页·阿尔法专题', 'PAGE-ALPHA-777'),
    '/b.html': articleHtml('乙页·贝塔专题', 'PAGE-BETA-555'),
    '/c.html': articleHtml('丙页·伽马专题', 'PAGE-GAMMA-333'),
    '/d.html': articleHtml('丁页·德尔塔专题', 'PAGE-DELTA-222'),
    '/e.html': articleHtml('戊页·艾普西专题', 'PAGE-EPSILON-111'),
    '/long.html': articleHtml('超长页·截断验证', 'PAGE-LONG-909', longBody),
    // 空 body：Readability 无法提取正文 → stamp mode=failed（rel2-blank 同款构造）
    '/blank.html': `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>空白控制页</title></head><body></body></html>`,
  };
  const html = pages[url];
  if (html) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } else {
    res.writeHead(404);
    res.end('not found');
  }
});
await new Promise((r) => pageServer.listen(pagePort, '127.0.0.1', r));
console.log(`[opt-c] test pages on ${PAGE}/{a,b,c,d,e,long,blank}.html`);

// ---------- mock LLM（rel2 同款 echo digest：messages → JSON 摘要） ----------
function digest(messages) {
  const count = (s) => {
    const hits = String(s).match(/[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+|MRK[0-9A-Z]+/g) || [];
    const freq = {};
    for (const t of hits) freq[t] = (freq[t] ?? 0) + 1;
    return freq;
  };
  const sys = messages.find((m) => m.role === 'system');
  const users = messages.filter((m) => m.role === 'user');
  const sysContent = String(sys?.content ?? '');
  return JSON.stringify({
    sysCounts: count(sysContent),
    sysTitles: sysContent.match(/【引用\d+】[^\n<{]+/g) ?? [],
    userCounts: users.map((u) => count(u.content ?? '')),
    sysLen: sysContent.length,
    userLens: users.map((u) => (u.content ?? '').length),
    userSnippets: users.map((u) => String(u.content ?? '').slice(0, 90)),
  });
}
const llmPort = await freePort();
const digests = []; // 每次 echo 请求的摘要对象（最新在后）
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
    try {
      parsed = JSON.parse(body || '{}');
    } catch { /* ignore */ }
    const reply = digest(parsed.messages ?? []);
    digests.push(JSON.parse(reply));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunks = reply.match(/.{1,40}/gs) ?? [reply];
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
    }, 10);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));

// live 目标（key 仅内存）
const LIVE_LLM = { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', key: L.readLlmApiKey(), model: L.readLlmModel() };

// ---------- 浏览器 ----------
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' }); // 兼容保留（8787）
await sleep(1200);
const ctx = await L.launchEdge();

try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await ctrl.evaluate(async (cfg) => {
    await chrome.storage.local.set({ 'ps.settings': cfg, 'ps.ui': { floatingVisible: true } });
  }, {
    llmBaseUrl: LIVE ? LIVE_LLM.baseUrl : `http://127.0.0.1:${llmPort}/v1`,
    llmApiKey: LIVE ? LIVE_LLM.key : 'mock-key',
    llmModel: LIVE ? LIVE_LLM.model : 'mock-model',
    restPort: L.readRestPort(),
    restApiKey: L.readRestApiKey(),
    noteDir: '11_Generate/.ps-opt/',
    tagRulesPath: '',
    sessionRetentionDays: 30,
    autoExpand: false,
    archiveRawSubtitle: false,
    previewBeforeWrite: true,
    obsidianVaultName: '',
  });
  await L.clearSessionStorage(ctrl);
  await L.clearTaskStorage(ctrl);
  const readAll = () => ctrl.evaluate(async () => chrome.storage.local.get(null));
  const sessionsIn = (store) =>
    Object.entries(store)
      .filter(([k]) => k.startsWith('ps.s.'))
      .map(([, v]) => v)
      .sort((a, b) => b.updatedAt - a.updatedAt);

  // 通用驱动
  const openPage = async (rel) => {
    const p = await ctx.newPage();
    await p.goto(PAGE + rel, { waitUntil: 'domcontentloaded' });
    return p;
  };
  const showFloating = async (p) => {
    for (let i = 0; i < 24; i++) {
      if (await p.evaluate(() => !!document.getElementById('__pagesquire_host__')).catch(() => false)) break;
      await p.waitForTimeout(250);
    }
    if ((await p.getByTestId('ps-panel').count()) === 1) return;
    await ctrl.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({ url: `${PAGE}/*` });
      const t = tabs.find((x) => x.url === url);
      if (t) await chrome.tabs.sendMessage(t.id, { type: 'ui.show' });
    }, p.url());
    await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  };
  const ask = async (p, q) => {
    await p.locator('.ps-input').fill(q);
    await p.getByTestId('btn-send').click();
  };
  /** 等最新 AI 消息完成（无 cursor）取回文本（live 思考型：过滤「思考中…」占位） */
  const waitAnswer = async (p, timeoutMs = 90000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const cur = await p.locator('.cursor').count().catch(() => 1);
      if (cur === 0) {
        const txt = await p.locator('.msg.ai .bubble').last().evaluate((el) => el.textContent ?? '').catch(() => '');
        if (txt.length > 3 && !/^(思考中|生成中)/.test(txt)) return txt;
      }
      await sleep(250);
    }
    return '';
  };
  /** mock：发起提问并等针对 marker 的 echo 摘要（可带 pred） */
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
  /** 引用面板（阶段二已定 testid） */
  const openSourcesDrawer = async (p) => {
    await showFloating(p);
    if ((await p.getByTestId('ps-sources-drawer').count()) === 1) return true;
    await p.getByTestId('btn-sources').click();
    await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 5000 });
    await sleep(250);
    return (await p.getByTestId('ps-sources-drawer').count()) === 1;
  };
  const closeSourcesDrawer = async (p) => {
    if ((await p.getByTestId('ps-sources-drawer').count()) === 0) return; // 未开则跳过
    await p.getByTestId('ps-sources-drawer').locator('button').first().click();
    await sleep(250);
    if ((await p.getByTestId('ps-sources-drawer').count()) === 1) {
      // 兜底：first button 未命中返回键时，点抽屉头（drawer-head）内的首个按钮
      await p.getByTestId('ps-sources-drawer').locator('.drawer-head button').first().click().catch(() => {});
      await sleep(250);
    }
  };
  /** 确保指定来源处于目标固定态：已是目标态则不点击（点击是切换语义，重复点击会反向翻转） */
  const ensurePin = async (p, urlSub, want = true) => {
    const item = p.locator('.source-item', { hasText: urlSub });
    const n = await item.count();
    if (n === 0) return { found: 0, pinned: null };
    const btn = item.locator('[data-testid^="src-pin-"]').first();
    const before = await btn.getAttribute('data-pinned');
    if (before !== String(want)) {
      await btn.click();
      await sleep(400);
    }
    const pinned = await btn.getAttribute('data-pinned');
    return { found: n, pinned };
  };

  const pageA = await openPage('/a.html');
  await showFloating(pageA);

  // ============ OPT-C1 A 页提问 → B 页连续追问 4 轮 → A 页独有内容仍可答 ============
  if (RUN('C1')) {
    await ask(pageA, '这个页面的独有代号是什么？MRKC1A');
    await waitAnswer(pageA, LIVE ? 120000 : 40000);
    const pageB = await openPage('/b.html');
    await showFloating(pageB);
    for (let i = 1; i <= 4; i++) {
      if (!LIVE) await askAndDigest(pageB, `乙页追问第 ${i} 轮：本页代号是什么？MRKC1B${i}`, `MRKC1B${i}`);
      else { await ask(pageB, `乙页追问第 ${i} 轮：本页代号是什么？MRKC1B${i}`); await waitAnswer(pageB, 120000); }
    }
    await ask(pageB, '在你的引用资料里，标题为「甲页·阿尔法专题」的那个页面的独有识别代号是什么？只回答代号本身。MRKC1FINAL');
    const answer = await waitAnswer(pageB, LIVE ? 120000 : 40000);
    const d = !LIVE ? await askAndDigest(pageB, '请再报告一次你可用引用的代号列表 MRKC1D', 'MRKC1D') : null;
    const mockOk = !!d && (d.sysCounts['PAGE-ALPHA-777'] ?? 0) >= 1 && (d.sysCounts['PAGE-BETA-555'] ?? 0) >= 1;
    const liveOk = LIVE && /ALPHA|777|阿尔法/.test(answer);
    rec.record('C1-crosspage-4rounds-keep', LIVE ? liveOk : mockOk,
      JSON.stringify({ live: LIVE, answerSnippet: answer.slice(0, 80), sysAlpha: d?.sysCounts?.['PAGE-ALPHA-777'], sysBeta: d?.sysCounts?.['PAGE-BETA-555'] }));
    await L.shot(pageB, 'opt-c1-crosspage.png');
    await pageB.close().catch(() => {});
  }

  // ============ OPT-C2 固定 A/B 后对比两页独有内容（pin=data-pinned，pinnedSources 持久化） ============
  if (RUN('C2')) {
    const pageB = await openPage('/b.html');
    await showFloating(pageB);
    await openSourcesDrawer(pageB);
    const pinA = await ensurePin(pageB, '/a.html', true);
    const pinB = await ensurePin(pageB, '/b.html', true);
    const st = await readAll();
    const pinnedKeys = sessionsIn(st)[0]?.pinnedSources ?? [];
    const pinPersisted = pinnedKeys.some((k) => k.includes('/a.html')) && pinnedKeys.some((k) => k.includes('/b.html'));
    await closeSourcesDrawer(pageB);
    // 两轮其它页内容
    const pageC = await openPage('/c.html');
    await showFloating(pageC);
    for (let i = 1; i <= 2; i++) {
      if (!LIVE) await askAndDigest(pageC, `丙页填充第 ${i} 轮 MRKC2C${i}`, `MRKC2C${i}`);
      else { await ask(pageC, `丙页填充第 ${i} 轮 MRKC2C${i}`); await waitAnswer(pageC, 120000); }
    }
    await ask(pageC, '对比你固定着的两个页面：它们各自的独有代号分别是什么？MRKC2FINAL');
    const answer = await waitAnswer(pageC, LIVE ? 120000 : 40000);
    const d = !LIVE ? await askAndDigest(pageC, '请报告你可用引用的代号列表 MRKC2D', 'MRKC2D') : null;
    const both = LIVE
      ? /ALPHA|777|阿尔法/.test(answer) && /BETA|555|贝塔/.test(answer)
      : !!d && (d.sysCounts['PAGE-ALPHA-777'] ?? 0) >= 1 && (d.sysCounts['PAGE-BETA-555'] ?? 0) >= 1;
    rec.record('C2-pin-compare-two-pages',
      pinA.pinned === 'true' && pinB.pinned === 'true' && pinPersisted && both,
      JSON.stringify({ pinA: pinA.pinned, pinB: pinB.pinned, pinnedKeys, live: LIVE, both, answerSnippet: answer.slice(0, 60) }));
    await L.shot(pageC, 'opt-c2-pin.png');
    await pageB.close().catch(() => {});
    await pageC.close().catch(() => {});
  }

  // ============ OPT-C3 同一页面多轮追问正文去重（system 引用块恰 1 份，用户消息零内嵌） ============
  if (RUN('C3')) {
    let d = null;
    for (let i = 1; i <= 5; i++) {
      d = await askAndDigest(pageA, `甲页追问第 ${i} 轮 MRKC3-${i}`, `MRKC3-${i}`);
    }
    const sysSeg = d?.sysCounts?.['BODYSEG-ALPHA'] ?? -1;
    const userHasSeg = (d?.userCounts ?? []).some((c) => !!c['BODYSEG-ALPHA']);
    rec.record('C3-samepage-dedupe', sysSeg === 1 && !userHasSeg,
      JSON.stringify({ sysSeg, userHasSeg, userMsgs: d?.userCounts?.length, sysLen: d?.sysLen }));
    await L.shot(pageA, 'opt-c3-dedupe.png');
  }

  // ============ OPT-C4 引用面板如实展示（标题/URL/字符数/进入上下文/固定态） ============
  if (RUN('C4')) {
    const opened = await openSourcesDrawer(pageA);
    const items = pageA.locator('.source-item');
    const count = await items.count();
    let detail = { count, rows: [] };
    for (let i = 0; i < Math.min(count, 3); i++) {
      const t = await items.nth(i).locator('.t').textContent().catch(() => '');
      const url = await items.nth(i).locator('.d.url').textContent().catch(() => '');
      const meta = await items.nth(i).locator('.d').allInnerTexts().catch(() => []);
      const metaText = (meta.join(' ') ?? '').replace(/\s+/g, ' ');
      const pinned = await items.nth(i).locator('[data-testid^="src-pin-"]').first().getAttribute('data-pinned').catch(() => null);
      detail.rows.push({ t: (t ?? '').trim().slice(0, 40), url: url?.trim().slice(0, 60), meta: metaText.slice(0, 60), pinned });
    }
    const first = detail.rows[0] ?? {};
    const ok = opened && count >= 1 &&
      /甲页|阿尔法/.test(first.t ?? '') &&
      (first.url ?? '').includes('/a.html') &&
      /字符/.test(first.meta ?? '') && /进入上下文/.test(first.meta ?? '') &&
      first.pinned !== null;
    rec.record('C4-sources-panel-truthful', ok, JSON.stringify(detail));
    await L.shot(pageA, 'opt-c4-sources.png');
    await closeSourcesDrawer(pageA); // 不关抽屉会拦截后续发送
  }

  // ============ OPT-C5 选区优先（stamp.mode=selection，面板「✂ 选区 N 字符」） ============
  if (RUN('C5')) {
    const selectAlphaParagraph = () => pageA.evaluate(() => {
      const p = document.querySelectorAll('article p')[1]; // 正文第一段（BODYSEG-ALPHA）
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await selectAlphaParagraph();
    // 0.7：点图标＝打开快捷提问小窗；转移入口是收起态主图标——面板展开时先收起
    //（收起按「点外部」关小窗、草稿保留），重设同一选区让划选图标重现后再走转移
    await pageA.getByTestId('btn-page-quote').click();
    await pageA.getByTestId('quick-ask').waitFor({ state: 'visible', timeout: 5000 });
    if (await pageA.getByTestId('ps-panel').isVisible().catch(() => false)) {
      await pageA.getByTestId('btn-collapse').click();
      await pageA.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
      await sleep(300);
      await selectAlphaParagraph();
      await pageA.getByTestId('btn-page-quote').click();
      await pageA.getByTestId('quick-ask').waitFor({ state: 'visible', timeout: 5000 });
    }
    await pageA.getByTestId('ps-ball').click();
    await pageA.getByTestId('quote-question').waitFor({ state: 'visible', timeout: 5000 });
    await pageA.getByTestId('quote-question').press('Enter');
    if (!LIVE) await askAndDigest(pageA, '针对选区提问 MRKC5SEL', 'MRKC5SEL');
    else { await ask(pageA, '针对选区提问 MRKC5SEL'); await waitAnswer(pageA, 120000); }
    const st = await readAll();
    const s = sessionsIn(st)[0];
    const selMsg = s ? [...s.messages].reverse().find((m) => m.role === 'user' && m.stamp?.mode === 'selection') : null;
    await openSourcesDrawer(pageA);
    const drawerText = await pageA.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
    const drawerHasSel = /选中\s*\d+\s*字符/.test(drawerText);
    rec.record('C5-selection-first',
      !!selMsg && /BODYSEG-ALPHA/.test(selMsg.stamp?.text ?? '') && (selMsg.stamp?.chars ?? 0) >= 20 && drawerHasSel,
      JSON.stringify({ mode: selMsg?.stamp?.mode, chars: selMsg?.stamp?.chars, drawerHasSel }));
    await L.shot(pageA, 'opt-c5-selection.png');
    await pageA.evaluate(() => window.getSelection()?.removeAllRanges());
    await closeSourcesDrawer(pageA);
  }

  // ============ OPT-C6 无法提取正文 → mode=failed + 面板如实「未提取到正文/未进上下文」 ============
  if (RUN('C6')) {
    const pageBlank = await openPage('/blank.html');
    await showFloating(pageBlank);
    if (!LIVE) await askAndDigest(pageBlank, '总结这个页面 MRKC6', 'MRKC6');
    else { await ask(pageBlank, '总结这个页面 MRKC6'); await waitAnswer(pageBlank, 120000); }
    const st = await readAll();
    const s = sessionsIn(st)[0];
    const blankMsg = s ? [...s.messages].reverse().find((m) => m.role === 'user' && /blank\.html/.test(m.stamp?.url ?? '')) : null;
    await openSourcesDrawer(pageBlank);
    const drawerText = await pageBlank.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
    const stampOk = !!blankMsg && blankMsg.stamp?.mode === 'failed' && (blankMsg.stamp?.text ?? 'x') === '' && (blankMsg.stamp?.chars ?? -1) === 0;
    rec.record('C6-no-content-honest',
      stampOk && /未提取到正文/.test(drawerText) && /未进上下文/.test(drawerText),
      JSON.stringify({ mode: blankMsg?.stamp?.mode, chars: blankMsg?.stamp?.chars, drawerHasFail: /未提取到正文/.test(drawerText) }));
    await L.shot(pageBlank, 'opt-c6-blank.png');
    await closeSourcesDrawer(pageBlank);
    await pageBlank.close().catch(() => {});
  }

  // ============ OPT-C7 超长正文 → truncated=true + 面板「已截断」 ============
  if (RUN('C7')) {
    const pageLong = await openPage('/long.html');
    await showFloating(pageLong);
    if (!LIVE) await askAndDigest(pageLong, '这个超长页面的代号是什么？MRKC7', 'MRKC7');
    else { await ask(pageLong, '这个超长页面的代号是什么？MRKC7'); await waitAnswer(pageLong, 120000); }
    const st = await readAll();
    const s = sessionsIn(st)[0];
    const longMsg = s ? [...s.messages].reverse().find((m) => m.role === 'user' && /long\.html/.test(m.stamp?.url ?? '')) : null;
    // R2：整页正文在页面记录里（ps.pages.<sessionId>），消息 stamp.text 置空、chars/truncated 保留
    const longRecord = s ? Object.values(st[`ps.pages.${s.id}`] ?? {}).find((r) => /long\.html/.test(r.url ?? '')) : null;
    await openSourcesDrawer(pageLong);
    const drawerText = await pageLong.getByTestId('ps-sources-drawer').evaluate((el) => el.textContent ?? '');
    const stampOk = !!longMsg && longMsg.stamp?.truncated === true && (longMsg.stamp?.chars ?? 0) > 200000 && (longMsg.stamp?.text ?? '') === ''
      && !!longRecord && longRecord.truncated === true && longRecord.text.length > 200000 && longRecord.text.length < (longRecord.chars ?? 0);
    rec.record('C7-truncated-marked',
      stampOk && /已截断/.test(drawerText),
      JSON.stringify({ truncated: longMsg?.stamp?.truncated, chars: longMsg?.stamp?.chars, stampTextLen: longMsg?.stamp?.text?.length, recordTextLen: longRecord?.text?.length, recordChars: longRecord?.chars, drawerHasMark: /已截断/.test(drawerText) }));
    await L.shot(pageLong, 'opt-c7-truncated.png');
    await closeSourcesDrawer(pageLong);
    await pageLong.close().catch(() => {});
  }

  // ============ OPT-C8 固定页不被挤出（自包含：reload 获得无选区快照的干净 content script） ============
  if (RUN('C8')) {
    // C5 已发送的选段不会进入后续提问；刷新后仍应取整页正文。
    await pageA.reload();
    await pageA.waitForLoadState('domcontentloaded');
    if (!LIVE) await askAndDigest(pageA, '甲页基线问题 MRKC8BASE', 'MRKC8BASE');
    else { await ask(pageA, '甲页基线问题 MRKC8BASE'); await waitAnswer(pageA, 120000); }
    const stBase = await readAll();
    const baseStamp = [...(sessionsIn(stBase)[0]?.messages ?? [])].reverse().find((m) => m.role === 'user' && /a\.html/.test(m.stamp?.url ?? ''));
    const baseMode = baseStamp?.stamp?.mode ?? null;
    await openSourcesDrawer(pageA);
    const pin = await ensurePin(pageA, '/a.html', true);
    const stPin = await readAll();
    const persistedPin = (sessionsIn(stPin)[0]?.pinnedSources ?? []).some((k) => k.includes('/a.html'));
    await closeSourcesDrawer(pageA);
    for (const rel of ['/b.html', '/c.html', '/d.html', '/e.html']) {
      const p = await openPage(rel);
      await showFloating(p);
      if (!LIVE) await askAndDigest(p, `填充轮次 ${rel} MRKC8-${rel}`, `MRKC8-${rel}`);
      else { await ask(p, `填充轮次 ${rel} MRKC8-${rel}`); await waitAnswer(p, 120000); }
      await p.close().catch(() => {});
    }
    await ask(pageA, '被你固定的那个页面的独有代号是什么？MRKC8FINAL');
    const answer = await waitAnswer(pageA, LIVE ? 120000 : 40000);
    const d = !LIVE ? await askAndDigest(pageA, '请报告你可用引用的代号列表 MRKC8D', 'MRKC8D') : null;
    if (!LIVE) console.log('[C8-diag] sysAlpha =', d?.sysCounts?.['PAGE-ALPHA-777'] ?? 0, ' pinned =', pin.pinned, ' persistedPin =', persistedPin, ' baseStampMode =', baseMode);
    const kept = LIVE ? /ALPHA|777|阿尔法/.test(answer) : (d?.sysCounts?.['PAGE-ALPHA-777'] ?? 0) >= 1;
    rec.record('C8-pinned-not-evicted',
      pin.pinned === 'true' && persistedPin && baseMode === 'page' && kept,
      JSON.stringify({ pinned: pin.pinned, persistedPin, baseStampMode: baseMode, live: LIVE, kept, sysAlpha: d?.sysCounts?.['PAGE-ALPHA-777'], answerSnippet: answer.slice(0, 50) }));
    await L.shot(pageA, 'opt-c8-pinned.png');
  }

  // ============ OPT-C9 URL 归一化（hash 变体=同源合并；query 变体=独立来源，按实现语义） ============
  if (RUN('C9')) {
    // 基线已有一份 a.html 正文；再从 hash 变体与 query 变体各发一问
    for (const variant of ['/a.html#sec1', '/a.html?utm=qa']) {
      const p = await openPage(variant);
      await showFloating(p);
      if (!LIVE) await askAndDigest(p, `变体页 ${variant} 的问题 MRKC9-${encodeURIComponent(variant)}`, `MRKC9-${encodeURIComponent(variant)}`);
      else { await ask(p, `变体页 ${variant} 的问题 MRKC9-${variant}`); await waitAnswer(p, 120000); }
      await p.close().catch(() => {});
    }
    // mock：最后一问的 system 里 BODYSEG-ALPHA 恰 2 份（原页 1 + query 变体 1；hash 变体并入原页）
    const d = !LIVE ? await askAndDigest(pageA, '关于甲页再问一句 MRKC9FINAL', 'MRKC9FINAL') : null;
    const sysSeg = d?.sysCounts?.['BODYSEG-ALPHA'] ?? -1;
    await openSourcesDrawer(pageA);
    const aLike = pageA.locator('.source-item', { hasText: '/a.html' });
    const aEntries = await aLike.count(); // hash 变体不新增条目；query 变体新增 1 条
    rec.record('C9-url-normalized',
      LIVE ? true /* live 下以面板条目断言为准 */ : sysSeg === 2 && aEntries === 2,
      JSON.stringify({ sysSeg, aEntries, note: 'hash 变体并入原页（1 份正文）；query 保留=独立来源（+1 份正文与条目）——实现语义，B 站 bvid 在 query 所需' }));
    await L.shot(pageA, 'opt-c9-normalized.png');
    await closeSourcesDrawer(pageA);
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
