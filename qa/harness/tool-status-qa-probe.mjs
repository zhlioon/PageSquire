// 独立 QA 探针（tool-status 轮次验收，2026-12-01；A 状态收敛适配 2026-12-01；非开发者套件，不改产品代码）
// 目的：开发者套件 tool-status-test.mjs 只实测了 import_subtitle 的文案；本探针验证 TOOL_STATUS_LABELS 里
//       另一条工具文案（refresh_page → 「正在重新读取网页」）确实能上屏（正文区状态行：占位形态 +
//       stream-tool-status 同帧；头部/输入区按 A 收敛后无状态文字）。
// 手段：mock LLM 首轮回 refresh_page toolcall、回喂轮延迟 1500ms 再出字。refresh_page 由 SW 向浮窗所在标签页发
//       page.recapture，content 侧 setTimeout(0) 后同步执行 captureStamp（Readability 解析整页）——普通页面该工具
//       仅数十毫秒、50ms 轮询捕捉不到；Playwright page.route 延迟子资源对它无效（耗时是 CPU 而非网络）。这里不改动
//       产品代码，而是把假页做成超大文章（N 段），让 Readability 的同步解析拉长到数百毫秒量级，给状态文字留出
//       可观测窗口：同步阻塞期间 evaluate 会排队，阻塞结束后、tool.status done 回到渲染进程之前至少能采到一帧。
// 观测：50ms 轮询 shadow root 内 stream-tool-status / stream-placeholder / composer-status（单次 evaluate 原子读，
//       附 performance.now() 与 evaluate 往返耗时；composer-status 已删除，读到非空即违规）；页面侧 Long Tasks API
//       记录主线程 >50ms 长任务（量化工具耗时）；mock 侧记录「首轮响应写出 → 回喂请求到达」的时间差（工具耗时上界）。
// 场景：P1 普通小页面（基线：如实记录能否捕捉到 + 工具耗时量级，不因捕捉不到判失败）；
//       P2 超大文章页：正文区状态行同帧可见（tool=正在重新读取网页 / 占位=正在重新读取网页…；头部与输入区无状态文字）；
//       P3 工具完成后回到「思考中…」（头部无状态文字、输入区无提示），回喂轮 system 含「（刚重新扫描）」，
//          终答为回喂轮文字，气泡消失无残留。
// 运行：PS_DIST=dist-qa-status PS_QA_PROFILE=<profile> node qa/harness/tool-status-qa-probe.mjs
//       可选环境变量：PS_QA_PROBE_PARAS（超大页段数，默认 60000）、PS_QA_PROBE_CPU（CDP CPU 降速倍率，默认 1）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  launchEdge,
  getExtId,
  openExtPage,
  makeRecorder,
  clearTaskStorage,
  clearSessionStorage,
  readSessionsMap,
  SHOTS,
} from './lib.mjs';

const rec = makeRecorder('tool-status-qa-probe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PARAS_SMALL = Number(process.env.PS_QA_PROBE_PARAS_SMALL ?? 40);
const PARAS_HEAVY = Number(process.env.PS_QA_PROBE_PARAS ?? 60000);
const CPU_RATE = Number(process.env.PS_QA_PROBE_CPU ?? 1);
// 0.4.2 统一状态行渲染「{动作}...」（循环变化省略号），工具期间挂载 stream-tool-status（placeholder 为 null）
const EXPECT = { tool: '正在重新读取网页...', placeholder: null };

// ---------- 本地 mock LLM（OpenAI 兼容 SSE；照搬 tool-status-test 的两幕剧，首轮工具名改为 refresh_page） ----------
const captured = [];
let timing = { firstReqAt: 0, firstRespAt: 0, feedReqAt: 0 };
const SECOND_ACT_DELAY_MS = 1500;
const FIRST_ACT_DELAY_MS = 500; // 首轮响应前延迟：留窗给探针在工具执行前向页面 DOM 追加标记段落（证明状态期间确实现场重抓）
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    let parsed = null;
    try {
      parsed = JSON.parse(body);
      captured.push(parsed);
    } catch { /* ignore */ }
    const hasToolMsg = (parsed?.messages ?? []).some((m) => m.role === 'tool');
    if (hasToolMsg && !timing.feedReqAt) timing.feedReqAt = Date.now();
    if (!hasToolMsg && !timing.firstReqAt) timing.firstReqAt = Date.now();
    await sleep(hasToolMsg ? SECOND_ACT_DELAY_MS : FIRST_ACT_DELAY_MS);
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    if (hasToolMsg) {
      chunk({ choices: [{ delta: { content: 'PROBE重扫作答：已基于刚重新扫描的页面内容作答。MRKP' } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    } else {
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_probe_refresh', type: 'function', function: { name: 'refresh_page', arguments: '' } }] } }] });
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    }
    res.write('data: [DONE]\n\n');
    if (!hasToolMsg && !timing.firstRespAt) timing.firstRespAt = Date.now();
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- 假页：N 段文章（Readability 解析耗时随段数增长） ----------
const articlePage = (n) => {
  const paras = [];
  for (let i = 0; i < n; i++) {
    paras.push(`<p>第${i + 1}段：这是独立探针使用的正文段落。书童重新读取网页时要解析整篇文章的结构，段落越多解析越慢。QA-PROBE-P${i + 1}</p>`);
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>QA探针文章页</title></head><body><article><h1>QA探针文章</h1>${paras.join('')}</article></body></html>`;
};

const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---- 快照用户态（结束后原样恢复） ----
  const snap = await ctrl.evaluate(async () => {
    const g = await chrome.storage.local.get(['ps.settings', 'ps.modelProfiles.local', 'ps.modelProfiles.meta', 'ps.ui', 'ps.activeSessionId']);
    return { s: g['ps.settings'], lp: g['ps.modelProfiles.local'], m: g['ps.modelProfiles.meta'], ui: g['ps.ui'], sid: g['ps.activeSessionId'] };
  });
  const restore = () =>
    ctrl.evaluate(async (o) => {
      const set = {};
      const rm = [];
      for (const [k, v] of Object.entries({ 'ps.settings': o.s, 'ps.modelProfiles.local': o.lp, 'ps.modelProfiles.meta': o.m, 'ps.ui': o.ui, 'ps.activeSessionId': o.sid })) {
        if (v !== undefined) set[k] = v;
        else rm.push(k);
      }
      if (rm.length) await chrome.storage.local.remove(rm);
      if (Object.keys(set).length) await chrome.storage.local.set(set);
    }, snap);

  await ctrl.evaluate(async (port) => {
    const pid = 'qa-tool-status-probe-profile';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA tool-status probe', provider: '自定义', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'mock-key', model: 'mock-model' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      'ps.settings': { autoExpand: false, sessionPerTab: false, floatingVisible: false, llmBaseUrl: `http://127.0.0.1:${port}`, llmApiKey: 'mock-key', llmModel: 'mock-model' },
    });
  }, mockPort);
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);

  /** 单次 evaluate 内原子读取流式气泡各形态文字（shadow root 手动穿透），附页面 performance.now()。
   *  A 后 composer-status 已删、头部无状态文字：两者读到非空即违规 */
  const snapshot = (pg) =>
    pg.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const text = (el, sel) => el.querySelector(sel)?.textContent?.trim() || null;
      const composer = root ? text(root, '[data-testid=composer-status]') : null;
      const art = root?.querySelector('[data-testid=stream-answer]');
      const pn = Math.round(performance.now());
      if (!art) return { pn, streaming: false, tool: null, search: null, label: null, placeholder: null, composer };
      return {
        pn,
        streaming: true,
        tool: text(art, '[data-testid=stream-tool-status]'),
        search: text(art, '[data-testid=stream-search-status]'),
        label: text(art, '.generating'),
        placeholder: text(art, '[data-testid=stream-placeholder]'),
        composer,
      };
    });
  const waitUntil = async (fn, timeoutMs, stepMs = 100) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await fn()) return true;
      await sleep(stepMs);
    }
    return !!(await fn());
  };
  const openPanel = async (pg) => {
    const panel = pg.getByTestId('ps-panel');
    if (await panel.isVisible().catch(() => false)) return;
    const ball = pg.getByTestId('ps-ball');
    await ball.waitFor({ timeout: 15000 });
    await ball.click();
    await panel.waitFor({ timeout: 15000 });
  };
  const sessionByMarker = async (marker) => {
    const map = await readSessionsMap(ctrl);
    return (
      Object.values(map)
        .filter((s) => (s.messages ?? []).some((m) => m.role === 'user' && (m.content ?? '').includes(marker)))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null
    );
  };
  const waitAnswer = async (marker, timeoutMs = 30000) => {
    const t0 = Date.now();
    let lastLen = -1;
    let stable = 0;
    while (Date.now() - t0 < timeoutMs) {
      const s = await sessionByMarker(marker);
      const msgs = s?.messages ?? [];
      const user = [...msgs].reverse().find((m) => m.role === 'user' && (m.content ?? '').includes(marker));
      if (user) {
        const ai = msgs.slice(msgs.indexOf(user) + 1).find((m) => m.role === 'assistant');
        if (ai) {
          if (ai.error) return ai;
          const len = (ai.content ?? '').length;
          if (len > 0 && len === lastLen) {
            stable += 1;
            if (stable >= 3) return ai;
          } else {
            stable = 0;
            lastLen = len;
          }
        }
      }
      await sleep(300);
    }
    return null;
  };
  /** 把采样压成「状态段」时间线：相邻同状态的采样合并为一段 */
  const timeline = (samples) => {
    const out = [];
    for (const s of samples) {
      const key = `气泡=${s.streaming ? 1 : 0} 工具=${s.tool ?? '-'} 搜索=${s.search ?? '-'} 头部=${s.label ?? '-'} 占位=${s.placeholder ?? '-'} 输入区=${s.composer ?? '-'}`;
      const last = out.at(-1);
      if (last && last.key === key) {
        last.to = s.at;
        last.n += 1;
      } else {
        out.push({ key, from: s.at, to: s.at, n: 1 });
      }
    }
    return out.map((x) => `[${x.from}~${x.to}ms ×${x.n}] ${x.key}`);
  };

  const allEvidence = { parasSmall: PARAS_SMALL, parasHeavy: PARAS_HEAVY, cpuRate: CPU_RATE, scenarios: {} };

  const runScenario = async (name, paras, shotName) => {
    timing = { firstReqAt: 0, firstRespAt: 0, feedReqAt: 0 };
    const url = `http://127.0.0.1:59991/qa-probe-${name}.html`;
    const html = articlePage(paras);
    await ctx.route(url, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
    await ctrl.evaluate(() => chrome.storage.local.set({ 'ps.ui': { floatingVisible: false } }));
    await clearTaskStorage(ctrl);
    await clearSessionStorage(ctrl);
    const pg = await ctx.newPage();
    await pg.bringToFront();
    if (CPU_RATE > 1) {
      const cdp = await ctx.newCDPSession(pg);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
    }
    const tGoto = Date.now();
    await pg.goto(url, { waitUntil: 'domcontentloaded' });
    const gotoMs = Date.now() - tGoto;
    await pg.waitForTimeout(1500);
    // Long Tasks 观察器（主线程 >50ms 的任务；content script 的 captureStamp 同步阻塞也会记在这里）
    const ltSupported = await pg.evaluate(() => {
      window.__qaLT = [];
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) window.__qaLT.push({ start: Math.round(e.startTime), dur: Math.round(e.duration) });
        }).observe({ entryTypes: ['longtask'] });
        return true;
      } catch (e) {
        return String(e);
      }
    });
    await openPanel(pg);
    await pg.getByTestId('btn-new-chat').click();
    await pg.waitForTimeout(300);
    const marker = `探针 ${name}`;
    const q = `重新看一下这个页面讲了什么（${marker}）`;
    const capStart = captured.length;

    // ---- 50ms 轮询（在提问点击前就开始；阻塞期间 evaluate 排队，往返耗时 rtt 会体现阻塞时长） ----
    const samples = [];
    let stop = false;
    let shotTaken = false;
    const T0 = Date.now();
    const loop = (async () => {
      while (!stop) {
        const t0 = Date.now();
        let s;
        try {
          s = await snapshot(pg);
        } catch (e) {
          s = { err: String(e).slice(0, 80) };
        }
        samples.push({ at: Date.now() - T0, rtt: Date.now() - t0, ...s });
        if (!shotTaken && s.tool !== null && s.streaming) {
          shotTaken = true; // 尽力而为：状态可能在一帧后已翻转，不作断言依据
          await pg.screenshot({ path: path.join(SHOTS, shotName) }).catch(() => {});
        }
        await sleep(Math.max(0, 50 - (Date.now() - t0)));
      }
    })();
    await pg.locator('[data-testid=ps-composer]').fill(q);
    await pg.getByTestId('btn-send').click();
    // 首轮请求已到 mock（提问时快照已采集完毕）→ 向 DOM 追加标记段落：只影响 refresh_page 的现场重抓。
    // 插到 article 开头而非末尾：快照正文按 STAMP_TEXT_LIMIT(12000) 截断，超大页末尾段落落在截断线之外
    const firstReqSeen = await waitUntil(() => captured.length > capStart, 30000, 20);
    const tAppend = Date.now() - T0;
    await pg.evaluate(() => {
      const el = document.createElement('p');
      el.textContent = 'QA-PROBE-V2-ADDED 这是提问后才追加的段落。';
      document.querySelector('article')?.prepend(el);
    });
    const finished = await waitUntil(async () => {
      const live = samples.filter((x) => x.streaming);
      const last = samples.at(-1);
      return live.length > 0 && !!last && last.streaming === false && last.at > live.at(-1).at + 500;
    }, 60000, 100);
    stop = true;
    await loop;

    const ai = finished ? await waitAnswer(marker, 15000) : null;
    const longTasks = await pg.evaluate(() => window.__qaLT).catch(() => null);
    await sleep(400); // 让最后一个长任务回调送达
    const longTasks2 = await pg.evaluate(() => window.__qaLT).catch(() => null);
    const reqs = captured.slice(capStart).filter((r) => Array.isArray(r?.messages));
    const feed = reqs.find((r) => r.messages.some((m) => m.role === 'tool'));
    const first = reqs.find((r) => !r.messages.some((m) => m.role === 'tool'));
    const feedSys = feed?.messages?.[0]?.content ?? '';
    const firstSys = first?.messages?.[0]?.content ?? '';
    const toolMsg = (feed?.messages ?? []).find((m) => m.role === 'tool')?.content ?? '';

    const live = samples.filter((s) => s.streaming);
    const toolSamples = live.filter((s) => s.tool !== null);
    // A 收敛后：tool testid + 占位形态同帧；头部（label）与输入区（composer）读到状态文字即违规
    const allMatch = toolSamples.length > 0 && toolSamples.every((s) => s.tool === EXPECT.tool && s.placeholder === EXPECT.placeholder && s.composer === null && s.label === null && s.search === null);
    const lastToolAt = toolSamples.at(-1)?.at ?? -1;
    const firstToolPn = toolSamples[0]?.pn ?? -1;
    const thinkingAfterTool = live.filter((s) => s.at > lastToolAt && s.tool === null && s.placeholder === '思考中...' && s.label === null && s.composer === null);
    const textAfterTool = live.filter((s) => s.at > lastToolAt && s.placeholder === null && s.tool === null);
    // 工具耗时量级：a) mock 时间差（首轮响应写出 → 回喂请求到达，含 SW 开销，为上界）；
    // b) 结束时刻最接近首个工具态采样 pn 的长任务（即 captureStamp 同步阻塞）；c) 采样里 evaluate 的最大往返耗时
    const mockDelta = timing.firstRespAt && timing.feedReqAt ? timing.feedReqAt - timing.firstRespAt : null;
    const lt = (longTasks2 ?? longTasks ?? []).map((x) => ({ ...x, end: x.start + x.dur }));
    const near = firstToolPn >= 0 ? lt.reduce((best, x) => (Math.abs(x.end - firstToolPn) < Math.abs((best?.end ?? 1e12) - firstToolPn) ? x : best), null) : null;
    const maxRtt = samples.reduce((m, s) => Math.max(m, s.rtt ?? 0), 0);
    const finalSnap = samples.at(-1);
    const evidence = {
      gotoMs,
      htmlBytes: html.length,
      longTaskApi: ltSupported,
      firstReqSeen,
      appendAt: tAppend,
      samples: samples.length,
      liveSamples: live.length,
      toolSamples: toolSamples.length,
      allMatch,
      toolSampleSnapshot: toolSamples[0] ?? null,
      thinkingAfterTool: thinkingAfterTool.length,
      textAfterTool: textAfterTool.length,
      mockDeltaMs: mockDelta,
      captureLongTask: near,
      longTasks: lt,
      maxEvaluateRttMs: maxRtt,
      feedSysHasRescan: feedSys.includes('（刚重新扫描）'),
      feedSysHasV2: feedSys.includes('QA-PROBE-V2-ADDED'),
      firstSysHasV2: firstSys.includes('QA-PROBE-V2-ADDED'),
      toolMsg,
      finalContent: ai ? (ai.error ? `错误:${ai.error}` : ai.content) : null,
      finalStreaming: finalSnap?.streaming,
      finalTool: finalSnap?.tool ?? null,
      timeline: timeline(samples),
    };
    allEvidence.scenarios[name] = { ...evidence, samplesRaw: samples };
    await pg.close();
    return evidence;
  };

  // ---------- P1 普通小页面：基线（自然耗时；捕捉到与否如实记录，不计失败） ----------
  const p1 = await runScenario('p1-small', PARAS_SMALL, 'tool-status-qa-probe-p1-small.png');
  rec.record(
    'P1-small-page-baseline',
    !!p1.finalContent && !String(p1.finalContent).startsWith('错误') && p1.feedSysHasRescan && p1.feedSysHasV2 && !p1.firstSysHasV2,
    `段数=${PARAS_SMALL} html=${p1.htmlBytes}B 采样=${p1.samples}(流式中${p1.liveSamples}) 工具态命中=${p1.toolSamples}次` +
      ` mock时间差=${p1.mockDeltaMs ?? '-'}ms capture长任务=${p1.captureLongTask ? `${p1.captureLongTask.dur}ms` : '无>50ms记录'} evaluate最大往返=${p1.maxEvaluateRttMs}ms 现场重抓=${p1.feedSysHasRescan && p1.feedSysHasV2 && !p1.firstSysHasV2 ? '已证实(回喂含追加段落,首轮不含)' : '未证实'} final=${p1.finalContent ? 'ok' : '缺失'}`,
  );

  // ---------- P2/P3 超大文章页（跑两轮确认可复现） ----------
  const fmtP2 = (p) => {
    const ts = p.toolSampleSnapshot;
    return (
      `段数=${PARAS_HEAVY} html=${p.htmlBytes}B 采样=${p.samples}(流式中${p.liveSamples}) 工具态命中=${p.toolSamples}次（全部匹配=${p.allMatch}）` +
      ` 首个工具态快照=[工具=${ts?.tool ?? '-'} 头部=${ts?.label ?? '-'} 占位=${ts?.placeholder ?? '-'} 输入区=${ts?.composer ?? '-'} 搜索=${ts?.search ?? '-'}]` +
      ` mock时间差=${p.mockDeltaMs ?? '-'}ms capture长任务=${p.captureLongTask ? `${p.captureLongTask.dur}ms(start=${p.captureLongTask.start},end=${p.captureLongTask.end})` : '无'} evaluate最大往返=${p.maxEvaluateRttMs}ms`
    );
  };
  const p2 = await runScenario('p2-heavy-r1', PARAS_HEAVY, 'tool-status-qa-probe-p2-heavy-r1.png');
  rec.record('P2-heavy-page-refresh-status-visible-r1', p2.allMatch, fmtP2(p2));
  const p2b = await runScenario('p2-heavy-r2', PARAS_HEAVY, 'tool-status-qa-probe-p2-heavy-r2.png');
  rec.record('P2b-heavy-page-refresh-status-visible-r2', p2b.allMatch, fmtP2(p2b));
  const fmtP3 = (p) =>
    `工具后思考中采样=${p.thinkingAfterTool}次 工具后出字采样=${p.textAfterTool}次 回喂system含刚重新扫描=${p.feedSysHasRescan} 含追加段落=${p.feedSysHasV2}(首轮含=${p.firstSysHasV2}) tool消息=「${p.toolMsg}」 ` +
    `final=${p.finalContent ? (String(p.finalContent).includes('MRKP') ? 'ok' : p.finalContent) : '缺失'} 气泡=${p.finalStreaming ? '仍在' : '已消失'} 工具标签=${p.finalTool ?? '不存在'}`;
  for (const [id, p] of [['P3-heavy-page-restored-and-feedround-r1', p2], ['P3b-heavy-page-restored-and-feedround-r2', p2b]]) {
    rec.record(
      id,
      p.thinkingAfterTool > 0 &&
        !!p.finalContent?.includes('MRKP') &&
        p.finalStreaming === false &&
        p.finalTool === null &&
        p.feedSysHasRescan &&
        p.feedSysHasV2 &&
        !p.firstSysHasV2 &&
        p.toolMsg.includes('已重新扫描页面'),
      fmtP3(p),
    );
  }

  // ---- 证据落盘（时间线 + 原始采样），供报告引用 ----
  fs.writeFileSync(
    path.join(SHOTS, 'tool-status-qa-probe-evidence.json'),
    JSON.stringify(
      {
        parasSmall: PARAS_SMALL,
        parasHeavy: PARAS_HEAVY,
        cpuRate: CPU_RATE,
        scenarios: Object.fromEntries(Object.entries(allEvidence.scenarios).map(([k, v]) => [k, { ...v, samplesRaw: undefined }])),
      },
      null,
      2,
    ),
  );
  for (const [k, v] of Object.entries(allEvidence.scenarios)) {
    console.log(`\n--- timeline ${k} ---`);
    for (const line of v.timeline) console.log(line);
    console.log(`--- long tasks ${k} (start/dur ms) ---`);
    console.log(JSON.stringify(v.longTasks));
  }

  await restore();
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  await ctrl.close();
} finally {
  await ctx.close().catch(() => {});
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
