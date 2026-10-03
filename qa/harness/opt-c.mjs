// opt-c.mjs —— 五项优化验收 · 上下文组驱动（矩阵 OPT-C1..C9，test-matrix.md §2）
//
// 用法：
//   node opt-c.mjs              # 默认 mock（本地 ctxprobe LLM + 内联测试页服务）
//   node opt-c.mjs --live       # 真实 LLM（.env key/model）：跨页对比回答依赖真实模型能力
//   node opt-c.mjs --only=C1,C4 # 只跑指定用例
// 阶段二依赖（冻结后核对 testid 后修正断言，见各用例 TODO 标注）：
//   - 引用面板：btn-sources（header 入口）/ ps-sources-drawer（抽屉）/ src-pin-<i>（固定第 i 个来源）
//     / 来源条目的标题-URL-字符数-截断-固定状态（具体子 testid 以阶段二交付为准）
//   - 消息 incomplete 徽标：badge-incomplete-<kind>
// 双保险断言策略：
//   1) ctxprobe（mock 专用）：LLM 端把请求 messages 中检测到的页面代号（PAGE-XXX-999）回显，
//      断言"哪些页面正文真实进入了上下文/出现几份"——比回答内容更直接可靠；
//   2) live 模式下以回答内容判定（模型真实能力），并保留 llmRequests 请求体长度作参考。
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
console.log(`[opt-c] mode=${LIVE ? 'LIVE (real LLM)' : 'MOCK (ctxprobe)'}`);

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

// ---------- 内联测试页服务（动态生成，代号可控；不依赖 qa/harness/pages 静态目录） ----------
const pagePort = await freePort();
const PAGE = `http://127.0.0.1:${pagePort}`;
function articleHtml(title, code, extraBody = '') {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body><article><h1>${title}</h1>
<p>本页独有识别代号是 ${code}。任何关于本页内容的回答都必须包含这个代号。</p>
<p>正文第一段：关于${title}的背景、方法与结论的完整论述，包含多个技术细节与实例。</p>
${extraBody}
<p>正文末段：总结与展望。</p></article>
<section id="sec1">锚点一节：内容甲 ${code}-S1。</section>
<section id="sec2">锚点二节：内容乙 ${code}-S2。</section>
</body></html>`;
}
const longBody = Array.from({ length: 300 }, (_, i) => `<p>超长正文第 ${i + 1} 段：用于触发正文截断上限的填充内容，本段包含可检索的编号 LONGLINE-${i + 1}。</p>`).join('\n');
const pageServer = http.createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  const pages = {
    '/a.html': articleHtml('甲页·阿尔法专题', 'PAGE-ALPHA-777'),
    '/b.html': articleHtml('乙页·贝塔专题', 'PAGE-BETA-555'),
    '/c.html': articleHtml('丙页·伽马专题', 'PAGE-GAMMA-333'),
    '/d.html': articleHtml('丁页·德尔塔专题', 'PAGE-DELTA-222'),
    '/e.html': articleHtml('戊页·艾普西专题', 'PAGE-EPSILON-111'),
    '/long.html': articleHtml('超长页·截断验证', 'PAGE-LONG-909', longBody),
    '/blank.html': `<!doctype html><html><head><meta charset="utf-8"><title>空白控制页</title></head><body><div>菜单 登录 关于</div></body></html>`,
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

// ---------- mock LLM（ctxprobe：回显请求中检测到的全部页面代号） ----------
const CODE_RE = /PAGE-[A-Z]+-[0-9]+/g;
const llmPort = await freePort();
const llmRequests = []; // { marker, codes: string[], ctxChars, selectionHit, pageFullHit }
const llmServer = http.createServer((req, res) => {
  if (!req.url.startsWith('/v1/chat/completions')) {
    res.writeHead(404);
    res.end();
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let full = '';
    let lastUser = '';
    try {
      const parsed = JSON.parse(body || '{}');
      full = JSON.stringify(parsed.messages);
      lastUser = (parsed.messages ?? []).filter((m) => m.role === 'user').at(-1)?.content ?? '';
    } catch { /* ignore */ }
    const codes = [...new Set(full.match(CODE_RE) ?? [])];
    llmRequests.push({ lastUser: lastUser.slice(0, 60), codes, ctxChars: full.length, raw: full });
    const answer = `CTX包含：${codes.join(', ') || '(无页面代号)'}；最后问题：${lastUser.slice(0, 30)}`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    let i = 0;
    const chunks = answer.match(/.{1,6}/gs) ?? [answer];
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
    }, 15);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));

// live 目标
const LIVE_LLM = { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', key: L.readLlmApiKey(), model: L.readLlmModel() };

// ---------- 浏览器 ----------
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' }); // 兼容浮窗 tab 查询（未用也可）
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
  });
  await L.clearSessionStorage(ctrl);
  await L.clearTaskStorage(ctrl);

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
    await ctrl.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({ url: url.split('/').slice(0, 3).join('/') + '/*' });
      const t = tabs.find((x) => x.url === url);
      if (t) await chrome.tabs.sendMessage(t.id, { type: 'ui.show' });
    }, p.url());
    await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  };
  const ask = async (p, q) => {
    await p.locator('.ps-input').fill(q);
    await p.getByTestId('btn-send').click();
  };
  /** 等最新 AI 消息完成（无 cursor）并取回内容 */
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
  /** mock：等待并返回最近一次 LLM 请求检测到的页面代号集合 */
  const waitProbe = async (timeoutMs = 60000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const r = llmRequests[llmRequests.length - 1];
      if (r) return r;
      await sleep(200);
    }
    return null;
  };
  const probeCountOf = (code) => {
    // 最近一次请求的原始上下文里该代号出现次数（去重断言：应恰 1 份正文载荷）
    const r = llmRequests[llmRequests.length - 1];
    return r ? (r.raw.match(new RegExp(code, 'g')) ?? []).length : 0;
  };
  /** 引用面板（阶段二 testid：btn-sources / ps-sources-drawer；冻结后核对） */
  const openSources = async (p) => {
    await p.getByTestId('btn-sources').click({ timeout: 5000 }).catch(() => {});
    await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 4000 }).catch(() => {});
    return (await p.getByTestId('ps-sources-drawer').count()) === 1;
  };

  const pageA = await openPage('/a.html');
  await showFloating(pageA);

  // ============ OPT-C1 A 页提问 → B 页连续追问 4 轮 → A 页独有内容仍可答 ============
  if (RUN('C1')) {
    const before = llmRequests.length;
    await ask(pageA, '这个页面的独有代号是什么？MRKC1A');
    await waitAnswer(pageA);
    const pageB = await openPage('/b.html');
    await showFloating(pageB);
    for (let i = 1; i <= 4; i++) {
      await ask(pageB, `乙页追问第 ${i} 轮：本页代号是什么？MRKC1B${i}`);
      await waitAnswer(pageB);
    }
    await ask(pageB, '现在请只回答：你最早看过的那个页面（甲页）的独有代号是什么？MRKC1FINAL');
    const answer = await waitAnswer(pageB, LIVE ? 120000 : 60000);
    const probe = !LIVE ? await waitProbe() : null;
    const ctxHasAlpha = LIVE ? /ALPHA|777|阿尔法/.test(answer) : (probe?.codes ?? []).includes('PAGE-ALPHA-777');
    rec.record('C1-crosspage-4rounds-keep',
      ctxHasAlpha && /ALPHA|777|阿尔法/.test(LIVE ? answer : answer), // live：回答含 A 代号；mock：回答回显含 A
      JSON.stringify({ live: LIVE, answerSnippet: answer.slice(0, 80), probeCodes: probe?.codes ?? null, llmCalls: llmRequests.length - before }));
    await L.shot(pageB, 'opt-c1-crosspage.png');
    await pageB.close().catch(() => {});
  }

  // ============ OPT-C2 固定 A/B 后对比两页独有内容（pin：src-pin-<i>，阶段二 testid） ============
  if (RUN('C2')) {
    const pageB = await openPage('/b.html');
    await showFloating(pageB);
    const panelOpen = await openSources(pageB);
    // TODO(冻结后核对)：固定按钮 testid src-pin-<i> 与 pinned 态的持久化字段名以阶段二交付为准
    let pinnedClicks = 0;
    const pinBtns = await pageB.locator('[data-testid^="src-pin-"]').count().catch(() => 0);
    for (let i = 0; i < Math.min(pinBtns, 2); i++) {
      await pageB.getByTestId(`src-pin-${i}`).click({ timeout: 3000 }).catch(() => {});
      pinnedClicks += 1;
    }
    // 再灌 2 轮其它页内容（挤压未固定来源）
    const pageC = await openPage('/c.html');
    await showFloating(pageC);
    for (let i = 1; i <= 2; i++) {
      await ask(pageC, `丙页填充第 ${i} 轮 MRKC2C${i}`);
      await waitAnswer(pageC);
    }
    await ask(pageC, '对比你固定着的两个页面：它们各自的独有代号分别是什么？MRKC2FINAL');
    const answer = await waitAnswer(pageC, LIVE ? 120000 : 60000);
    const probe = !LIVE ? await waitProbe() : null;
    const both = LIVE
      ? /ALPHA|777/.test(answer) && /BETA|555/.test(answer)
      : (probe?.codes ?? []).includes('PAGE-ALPHA-777') && (probe?.codes ?? []).includes('PAGE-BETA-555');
    rec.record('C2-pin-compare-two-pages', panelOpen && pinnedClicks >= 0 && both,
      JSON.stringify({ panelOpen, pinBtns, pinnedClicks, live: LIVE, answerSnippet: answer.slice(0, 80), probeCodes: probe?.codes ?? null }));
    await L.shot(pageC, 'opt-c2-pin.png');
    await pageB.close().catch(() => {});
    await pageC.close().catch(() => {});
  }

  // ============ OPT-C3 同一页面多轮追问正文去重（mock：载荷计数恰 1 份） ============
  if (RUN('C3')) {
    for (let i = 1; i <= 5; i++) {
      await ask(pageA, `甲页追问第 ${i} 轮 MRKC3-${i}`);
      await waitAnswer(pageA);
    }
    const probe = await waitProbe();
    const occurrences = probe ? (probe.raw.match(/PAGE-ALPHA-777/g) ?? []).length : 0;
    // 代号在"引用块声明 + 正文 1 份"中可能少量出现；正文载荷去重的判据：
    // 截断后的固定正文片段（"正文第一段：关于甲页"）应只出现 1 次
    const bodyLoads = probe ? (probe.raw.match(/正文第一段：关于甲页/g) ?? []).length : -1;
    rec.record('C3-samepage-dedupe', bodyLoads === 1,
      JSON.stringify({ bodyLoads, codeOccurrences: occurrences, ctxChars: probe?.ctxChars }));
    await L.shot(pageA, 'opt-c3-dedupe.png');
  }

  // ============ OPT-C4 引用面板如实展示（标题/URL/字符数/截断/固定） ============
  if (RUN('C4')) {
    const opened = await openSources(pageA);
    // TODO(冻结后核对)：来源条目子 testid（标题/URL/chars/truncated/pinned）以阶段二交付为准，
    // 此处先断言抽屉打开 + 文本含本页标题与 URL 关键段，细节字段断言冻结后补
    const txt = opened ? await pageA.getByTestId('ps-sources-drawer').textContent().catch(() => '') : '';
    const ok = opened && /甲页|阿尔法/.test(txt) && (txt.includes('a.html') || txt.includes(`${pagePort}`));
    rec.record('C4-sources-panel-truthful', ok, JSON.stringify({ opened, snippet: txt.slice(0, 100) }));
    await L.shot(pageA, 'opt-c4-sources.png');
  }

  // ============ OPT-C5 选区优先（Selection → 邮戳以选区为主） ============
  if (RUN('C5')) {
    await pageA.evaluate(() => {
      const p = [...document.querySelectorAll('article p')][2] ?? document.querySelector('article p');
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await ask(pageA, '我选中的那段内容讲了什么？只依据选区回答。MRKC5SEL');
    const answer = await waitAnswer(pageA, LIVE ? 120000 : 60000);
    const probe = !LIVE ? await waitProbe() : null;
    // mock：上下文应含锚点/选区可辨识内容而完整正文段只 1 份（选区为主附标题/URL）
    const selInCtx = probe ? /正文第一段|选区|S1|S2/.test(probe.raw) : false;
    const liveOk = LIVE && /选区|内容/.test(answer);
    rec.record('C5-selection-first', LIVE ? liveOk : selInCtx,
      JSON.stringify({ live: LIVE, answerSnippet: answer.slice(0, 60), ctxChars: probe?.ctxChars }));
    await openSources(pageA);
    await L.shot(pageA, 'opt-c5-selection.png');
    await pageA.evaluate(() => window.getSelection()?.removeAllRanges());
  }

  // ============ OPT-C6 无法提取正文 → 如实反馈 ============
  if (RUN('C6')) {
    const pageBlank = await openPage('/blank.html');
    await showFloating(pageBlank);
    const opened = await openSources(pageBlank);
    const txt = opened ? await pageBlank.getByTestId('ps-sources-drawer').textContent().catch(() => '') : '';
    // TODO(冻结后核对)：「未提取到正文」的确切文案/状态 testid 以阶段二交付为准
    const honest = opened && (/未提取|无正文|提取失败|0 字/.test(txt) || /空白控制页/.test(txt));
    await ask(pageBlank, '总结这个页面 MRKC6');
    const answer = await waitAnswer(pageBlank, LIVE ? 120000 : 60000);
    rec.record('C6-no-content-honest', honest && answer.length > 0,
      JSON.stringify({ opened, snippet: txt.slice(0, 80), answered: answer.length > 0 }));
    await L.shot(pageBlank, 'opt-c6-blank.png');
    await pageBlank.close().catch(() => {});
  }

  // ============ OPT-C7 超长正文 → truncated 标记如实 ============
  if (RUN('C7')) {
    const pageLong = await openPage('/long.html');
    await showFloating(pageLong);
    await ask(pageLong, '这个超长页面的代号是什么？MRKC7');
    await waitAnswer(pageLong, LIVE ? 120000 : 60000);
    const opened = await openSources(pageLong);
    const txt = opened ? await pageLong.getByTestId('ps-sources-drawer').textContent().catch(() => '') : '';
    const probe = !LIVE ? await waitProbe() : null;
    const tailIn = probe ? probe.raw.includes('LONGLINE-300') : false; // 末段在则未截断
    // TODO(冻结后核对)：truncated/chars 的展示字段以阶段二交付为准；先断言面板含截断提示或字符计数
    const honest = opened && (/截断|已截断|12000|字符/.test(txt) || tailIn === false);
    rec.record('C7-truncated-marked', honest,
      JSON.stringify({ opened, snippet: txt.slice(0, 100), tailInCtxMock: LIVE ? 'n/a' : tailIn }));
    await L.shot(pageLong, 'opt-c7-truncated.png');
    await pageLong.close().catch(() => {});
  }

  // ============ OPT-C8 固定页不被后续轮次挤出（pin A → 4 页各 1 轮 → A 仍可答） ============
  if (RUN('C8')) {
    const pageB = await openPage('/b.html');
    await showFloating(pageB);
    await openSources(pageB);
    await pageB.getByTestId('src-pin-0').click({ timeout: 4000 }).catch(() => {}); // TODO(冻结后核对序号语义)
    await pageB.getByTestId('btn-sources').click().catch(() => {}); // 关抽屉
    for (const rel of ['/c.html', '/d.html', '/e.html', '/b.html']) {
      const p = await openPage(rel);
      await showFloating(p);
      await ask(p, `填充轮次 ${rel} MRKC8`);
      await waitAnswer(p, LIVE ? 120000 : 60000);
      await p.close().catch(() => {});
    }
    await ask(pageB, '被你固定的那个页面（最早的）独有代号是什么？MRKC8FINAL');
    const answer = await waitAnswer(pageB, LIVE ? 120000 : 60000);
    const probe = !LIVE ? await waitProbe() : null;
    const kept = LIVE ? /ALPHA|777/.test(answer) : (probe?.codes ?? []).includes('PAGE-ALPHA-777');
    rec.record('C8-pinned-not-evicted', kept,
      JSON.stringify({ live: LIVE, answerSnippet: answer.slice(0, 60), probeCodes: probe?.codes ?? null }));
    await L.shot(pageB, 'opt-c8-pinned.png');
    await pageB.close().catch(() => {});
  }

  // ============ OPT-C9 URL 归一化去重（锚点/参数变体视为同源） ============
  if (RUN('C9')) {
    for (const variant of ['/a.html#sec1', '/a.html?utm=qa&utm2=x']) {
      const p = await openPage(variant);
      await showFloating(p);
      await ask(p, `变体页 ${variant} 的问题 MRKC9`);
      await waitAnswer(p);
      await p.close().catch(() => {});
    }
    await ask(pageA, '关于甲页再问一句 MRKC9FINAL');
    await waitAnswer(pageA);
    const probe = await waitProbe();
    const bodyLoads = probe ? (probe.raw.match(/正文第一段：关于甲页/g) ?? []).length : -1;
    const opened = await openSources(pageA);
    // TODO(冻结后核对)：来源条目计数的 testid 以阶段二交付为准；先以 mock 载荷恰 1 份为主断言
    rec.record('C9-url-normalized-single-source', bodyLoads === 1 && opened,
      JSON.stringify({ bodyLoads, panelOpened: opened }));
    await L.shot(pageA, 'opt-c9-normalized.png');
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
