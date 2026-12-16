// 字幕错配防线 + 依据原则作答 专项套件（2026-11-26；2026-11-28 增强）
// 背景：实测 B 站未签名字幕端点（x/player/v2，不带 wbi 签名）在登录态下约半数请求返回
// 其他视频的字幕且元数据无法区分（晚风页答成蚂蝗视频的根因，10-11 Jev 事故同因）；
// 签名端点（x/player/wbi/v2）80+ 次观测零异常、报空稳定。修复与增强五项：
//  ① 只走签名端点（未签名端点移除）；报错/报空均延迟 2s 重试一次（确定性 -404 不重试）
//  ② 字幕时长体检上界：最晚时间 > 分P时长+10s 容差 → 判「不属于本视频」拒绝使用（多P按当前分P时长）
//  ③ 引入失败回喂模型作答：SYSTEM_PROMPT 增加「依据确实获得的信息」原则与通用知识三分支
//  ④ 覆盖率下界 30%（2026-11-28）：字幕最晚时间 < 分P时长×30% → 「无法确认属于本视频」不采用
//     （实测正常字幕覆盖率 ≥93%，假字幕 2%–52%；30% 拦 7/10，误伤仅前段说话后长时间无人声的视频）
//  ⑤ 无时长不采用 + 全行最晚时间 + 换轨重试（2026-11-28）：取不到视频时长直接放弃；
//     体检取全部行最晚时间（行可能乱序）；某轨下载失败/体检不过换下一轨，全轨失败重取列表再试一轮
// 用例：
//  A1 签名端点正常字幕 → 引入成功（字幕源落盘、回喂轮 tool 回执含字幕原文 + system 含资料目录条目、终答为模型文字）
//  A2 字幕末行超出视频时长 → 拒用「不属于本视频」（回喂轮 tool 消息含字样、不落字幕源、终答非回执）
//  A3 报空 → 恰重试一次（共 2 次、间隔≥1.5s；脚本第 3 次备有真轨也不取）→ 如实「未取到字幕」
//  A4 首次报错重试恢复（第 2 次成功 → 字幕源落盘）/ A4b 双报错 → 如实失败（含 HTTP 500）
//  A5 全程（A1-A4/A7-A13）零次请求未签名端点（route 命中即违规）
//  A6 多P按当前分P时长核对：P2 时长 90s、字幕末行 120s（若误用全视频总时长 150s 则漏判）→ 必须拒用，且签名请求带 P2 cid
//  A7 转笔记遇假字幕（夹具 pages 与 ?p=2 一致）→ 任务 failed 且 error 含「不属于本视频」（不产出他人内容草稿）
//  A7b 夹具 URL 与接口数据矛盾（?p=2 但无 pages）→ 0.5.0 防线：任务 failed 且 error 含「未能确认当前视频的第 2 分 P」、字幕零落盘
//  A8 覆盖率 20% → 下界拒用「无法确认属于本视频」/ A8b 恰好 30%（180s）→ 边界通过落盘
//  A9 视频时长取不到（duration 0）→ 不请求字幕端点直接拒用「未取到视频时长」
//  A10 字幕行乱序（末行只到 80s、最晚 700s）→ 按全行最晚时间拒用「不属于本视频」
//  A11 首轨体检不过 → 自动换第二轨引入成功 / A12 首轨下载失败（dlfail→HTTP 500）→ 自动换第二轨
//  A13 全轨失败（下界+上界各拒一轨）→ 重取列表再试一轮（签名端点恰 2 次）仍全败 → 如实报错
//  B 组（真实模型 + mock B站/页面，问答转写存 qa/shots/subtitle-guard-b.json 供人工复核）：
//  B1 无字幕概述类 → 基于标题/简介回答并声明依据；B2 简介有据细节 → 据简介作答；B3 简介无据细节 →
//  如实无法确认；B4 元信息（时长）→ 正常作答；B5 有字幕细节 → 基于字幕作答；
//  B9 无关通用问题 → 直接作答不评论页面关系；B10 沾页面话题但页面没有 → 通用知识作答并说明来源
// 全程 mock B站 API（context 级 route 可拦截扩展 SW fetch）+ 本地 mock LLM（A 组）；
// B 组走真实端点（qa/harness/.env，须用已授权 LLM optional permission 的 profile）。
// 运行：PS_DIST=dist-qa-sub PS_QA_PROFILE=<已授权profile> node qa/harness/subtitle-guard-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {
  launchEdge,
  getExtId,
  openExtPage,
  makeRecorder,
  shot,
  clearTaskStorage,
  clearSessionStorage,
  readTasksMap,
  readSessionsMap,
  readLlmApiKey,
  readLlmModel,
  SHOTS,
} from './lib.mjs';

const rec = makeRecorder('subtitle-guard');
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 本地 mock LLM（OpenAI 兼容 SSE） ----------
// 模式：two-act=首轮 import_subtitle toolcall、回喂轮（请求含 role:'tool'）按 secondActText 文字作答；
//       toolcall=convert_video_to_note 工具调用（A7 入队）；chat=普通文字
let mode = 'two-act';
let secondActText = 'MOCK2默认作答';
const captured = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = null;
    try {
      parsed = JSON.parse(body);
      captured.push(parsed);
    } catch { /* ignore */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const toolcall = (id, name) => {
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }] });
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    };
    const hasToolMsg = (parsed?.messages ?? []).some((m) => m.role === 'tool');
    if (mode === 'two-act') {
      if (hasToolMsg) {
        chunk({ choices: [{ delta: { content: secondActText } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      } else {
        toolcall('call_guard', 'import_subtitle');
      }
    } else if (mode === 'toolcall') {
      toolcall('call_guard2', 'convert_video_to_note');
    } else {
      chunk({ choices: [{ delta: { content: 'MOCK普通回复 MRKC' } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- 本地通用页面服务（B9/B10 蓝鲸页，非B站形态；页面讲了蓝鲸但没提寿命） ----------
const WHALE_PAGE = `<!doctype html><html><head><title>蓝鲸科普_海洋生物网</title></head><body>
<h1>蓝鲸：地球上最大的动物</h1>
<p>蓝鲸体长可达 30 米，体重约 180 吨，心脏与小汽车相当。它们主要捕食磷虾，一天可吃下约 4 吨。</p>
<p>蓝鲸的叫声是地球上最响亮的动物声音之一，可在数百公里外被同伴接收到。</p></body></html>`;
const pageSrv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(req.url?.startsWith('/guard-generic') ? WHALE_PAGE : '<h1>404</h1>');
});
await new Promise((r) => pageSrv.listen(59991, '127.0.0.1', r));

// ---------- mock B站 API 状态（各用例 setup 重置） ----------
let viewMap = {}; // bvid → {title,cid,duration,pages?,pageTitle?,pageDesc?,pageDur?}
let signedBehavior = 'empty'; // 'track' | 'empty' | 'error'
let signedScript = null; // 如 ['error','track']（按调用次序取，越界取最后一个）
let signedTracks = null; // 自定义轨道数组（A11-A13 多轨用例）；null 时按 signedBehavior 走单轨
let signedCallIdx = 0;
const signedCalls = []; // {url, at}
const oldHits = []; // 未签名端点命中即违规（A5）
let subFiles = {}; // 完整 URL → {body:[{from,to,content}]}
let trackFile = null; // 'track' 行为指向的字幕文件 URL
const makeLines = (n, sec, text) => Array.from({ length: n }, (_, i) => ({ from: i * sec, to: (i + 1) * sec, content: `${text}第${i + 1}行` }));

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
      await chrome.storage.local.set({
        ...(o.s !== undefined ? { 'ps.settings': o.s } : {}),
        ...(o.lp !== undefined ? { 'ps.modelProfiles.local': o.lp } : {}),
        ...(o.m !== undefined ? { 'ps.modelProfiles.meta': o.m } : {}),
        ...(o.ui !== undefined ? { 'ps.ui': o.ui } : {}),
        ...(o.sid !== undefined ? { 'ps.activeSessionId': o.sid } : {}),
      });
    }, snap);

  const llmReal = { baseUrl: process.env.PS_LLM_BASE_URL?.trim() || 'https://open.bigmodel.cn/api/coding/paas/v4', key: readLlmApiKey(), model: readLlmModel() };
  const seedLlm = async (real) =>
    ctrl.evaluate(async ({ cfg }) => {
      const pid = 'qa-guard-profile';
      await chrome.storage.local.set({
        'ps.modelProfiles.local': [
          {
            id: pid,
            name: 'QA guard',
            provider: '自定义',
            protocol: 'chat-completions',
            baseUrl: cfg.real ? cfg.baseUrl : `http://127.0.0.1:${cfg.mockPort}`,
            apiKey: cfg.real ? cfg.key : 'mock-key',
            model: cfg.real ? cfg.model : 'mock-model',
          },
        ],
        'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
        'ps.settings': { autoExpand: false, previewBeforeWrite: true, sessionPerTab: false, floatingVisible: false },
      });
    }, { cfg: { real, ...llmReal, mockPort } });
  await seedLlm(false);
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);

  // ---- mock B站 API（context 级 route） ----
  await ctx.route('https://api.bilibili.com/x/web-interface/nav', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        code: 0,
        data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aaaabbbbccccddddeeeeffff00001111.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/22223333444455556666777788889999.png' } },
      }),
    }),
  );
  await ctx.route('https://api.bilibili.com/x/web-interface/view*', (route) => {
    const bv = new URL(route.request().url()).searchParams.get('bvid') ?? '';
    const d = viewMap[bv];
    if (!d) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: -404, message: 'qa guard view off' }) });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: 0, data: { bvid: bv, title: d.title, cid: d.cid, duration: d.duration, pages: d.pages ?? [{ page: 1, cid: d.cid, duration: d.duration }] } }) });
  });
  await ctx.route('https://api.bilibili.com/x/player/wbi/v2**', (route) => {
    signedCalls.push({ url: route.request().url(), at: Date.now() });
    let m = signedBehavior;
    if (signedScript) m = signedScript[Math.min(signedCallIdx, signedScript.length - 1)];
    signedCallIdx += 1;
    if (m === 'error') return route.fulfill({ status: 500, contentType: 'text/plain', body: 'qa guard mock 500' });
    // signedTracks：A11-A13 的自定义多轨列表（顺序即 B 站返回顺序）；否则按单轨行为走
    const subs = signedTracks ?? (m === 'track' && trackFile ? [{ lan: 'zh-CN', lan_doc: '中文（自动生成）', ai_type: 0, subtitle_url: trackFile }] : []);
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ code: 0, data: { subtitle: { subtitles: subs } } }),
    });
  });
  // 未签名端点：产品已移除——命中即违规（同时兜底 fulfill 防挂起）
  await ctx.route('https://api.bilibili.com/x/player/v2**', (route) => {
    oldHits.push(route.request().url());
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: 0, data: { subtitle: { subtitles: [] } } }) });
  });
  await ctx.route('https://cc.hdslb.com/**', (route) => {
    const url = route.request().url();
    if (url.includes('dlfail')) return route.fulfill({ status: 500, contentType: 'text/plain', body: 'qa guard mock字幕下载失败' }); // A12：下载失败轨
    const f = subFiles[url];
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(f ?? { body: [] }) });
  });

  // ---- mock B站观看页（bwp-video 自定义元素：时长/进度可读 → 页面状态块成立） ----
  const biliPage = (title, up, desc, dur) => `<!doctype html><html><head><title>${title}_哔哩哔哩_bilibili</title></head>
<body><script>
class BwpVideo extends HTMLElement {
  get paused() { return true; }
  get currentTime() { return 30; }
  get duration() { return ${dur}; }
}
customElements.define('bwp-video', BwpVideo);
</script>
<div class="video-info-title"><h1>${title}</h1></div>
<div class="up-name">${up}</div>
<div class="desc-info-text">${desc}</div>
<bwp-video></bwp-video></body></html>`;
  await ctx.route('https://www.bilibili.com/video/BV1GUARD*', (route) => {
    const bv = new URL(route.request().url()).pathname.split('/').pop() ?? '';
    const d = viewMap[bv];
    const t = d?.pageTitle ?? d?.title ?? '未知';
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: biliPage(t, 'QA守卫UP', d?.pageDesc ?? '这是测试视频的简介。', d?.pageDur ?? d?.duration ?? 600) });
  });

  const p = await ctx.newPage();
  await p.bringToFront();

  // ---------- 通用助手 ----------
  const latestSession = async () => {
    const map = await readSessionsMap(ctrl);
    return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
  };
  /** 等目标问题之后的 assistant 回答完成（会话存储侧：内容长度连续 3 次稳定或 error） */
  const waitAnswer = async (marker, timeoutMs = 30000) => {
    const t0 = Date.now();
    let lastLen = -1;
    let stable = 0;
    while (Date.now() - t0 < timeoutMs) {
      const s = await latestSession();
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
      await sleep(700);
    }
    return null;
  };
  const openPanel = async () => {
    // 导航后镜像 v=1 会让面板自动展开（此时无球可点）；已开则跳过
    const panel = p.getByTestId('ps-panel');
    if (await panel.isVisible().catch(() => false)) return;
    const ball = p.getByTestId('ps-ball');
    await ball.waitFor({ timeout: 8000 });
    await ball.click();
    await panel.waitFor({ timeout: 8000 });
  };
  const ask = async (q) => {
    await p.locator('[data-testid=ps-composer]').fill(q);
    await p.getByTestId('btn-send').click();
  };
  const resetCase = async () => {
    viewMap = {};
    signedBehavior = 'empty';
    signedScript = null;
    signedTracks = null;
    signedCallIdx = 0;
    trackFile = null;
    subFiles = {};
    await clearTaskStorage(ctrl);
    await clearSessionStorage(ctrl);
    await p.getByTestId('btn-new-chat').click();
    await p.waitForTimeout(500);
  };
  const toolMsgText = (fromIdx) => {
    const reqs = captured.slice(fromIdx).filter((r) => Array.isArray(r?.messages));
    const r2 = reqs.find((r) => (r.messages ?? []).some((m) => m.role === 'tool'));
    return { r2, text: (r2?.messages ?? []).find((m) => m.role === 'tool')?.content ?? '' };
  };
  const activeSub = async () => {
    const s = await latestSession();
    if (!s) return undefined;
    const sub = await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.sub.' + id))['ps.sub.' + id] ?? undefined, s.id);
    return sub ?? s.subtitleSource; // 独立键优先，旧内联回落（未搬家的旧对话）
  };

  // ================= A 组（mock LLM） =================
  const GUARD = 'BV1GUARDA1';
  await p.goto(`https://www.bilibili.com/video/${GUARD}`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();

  // ---------- A1 正常字幕 ----------
  await resetCase();
  viewMap[GUARD] = { title: '守卫测试视频A1', cid: 601, duration: 600 };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-guard-a1.json';
  subFiles = { [trackFile]: { body: makeLines(40, 5, 'A1真字幕') } }; // 末行 200s：≤610 且 ≥600×30%=180 → 过体检（2026-11-28 下界适配，原 30 行 150s=25% 会被误杀）
  secondActText = 'A1模型作答：字幕已通读。MRKA1';
  let cap0 = captured.length;
  await ask('总结一下这个视频讲了什么');
  const a1Ai = await waitAnswer('总结一下这个视频');
  const a1Tool = toolMsgText(cap0);
  const a1Sub = await activeSub();
  // 0.5.0（fe36a5a）载体适配：字幕原文经回喂轮 role:'tool' 回执送达模型；system 只含资料目录
  // 条目（「已缓存 40 条字幕」）不再注入字幕引用块——两者都断言，防「目录在册但原文未送达」
  const a1Sys = a1Tool.r2?.messages?.[0]?.content ?? '';
  rec.record(
    'A1-signed-track-imported',
    !!a1Ai && (a1Ai.content ?? '').includes('MRKA1') && !/字幕已引入/.test(a1Ai?.content ?? '') && !!a1Sub && a1Sub.lines === 40
      && a1Sys.includes('已缓存 40 条字幕') && a1Sys.includes(GUARD)
      && a1Tool.text.includes('本批提供 40 / 40 条') && a1Tool.text.includes('A1真字幕'),
    `final=${a1Ai ? 'ok' : '缺失'} sub=${a1Sub ? `${a1Sub.lines}条` : '未落盘'} sysHasCatalog=${a1Sys.includes('已缓存 40 条字幕')} toolHasSub=${a1Tool.text.includes('A1真字幕')}`,
  );

  // ---------- A2 字幕超时长拒用 ----------
  await resetCase();
  viewMap[GUARD] = { title: '守卫测试视频A2', cid: 601, duration: 600 };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-guard-a2.json';
  subFiles = { [trackFile]: { body: makeLines(120, 6, 'A2假字幕') } }; // 末行 720s > 600+10 → 拒用
  secondActText = 'A2模型作答。MRKA2';
  cap0 = captured.length;
  await ask('总结一下这个视频讲了什么');
  const a2Ai = await waitAnswer('总结一下这个视频', 25000);
  const a2Tool = toolMsgText(cap0);
  const a2Sub = await activeSub();
  rec.record(
    'A2-junk-duration-rejected',
    !!a2Ai && (a2Ai.content ?? '').includes('MRKA2') && a2Tool.text.includes('不属于本视频') && !a2Sub,
    `final=${a2Ai ? 'ok' : '缺失'} toolMsg含拒用=${a2Tool.text.includes('不属于本视频')} sub=${a2Sub ? `误落盘${a2Sub.lines}条` : '未落盘（正确）'}`,
  );
  await shot(p, 'subtitle-guard-a2.png');

  // ---------- A3 报空 → 恰重试一次（脚本第 3 次备真轨也不取） ----------
  await resetCase();
  viewMap[GUARD] = { title: '守卫测试视频A3', cid: 601, duration: 600 };
  signedScript = ['empty', 'empty', 'track'];
  trackFile = 'https://cc.hdslb.com/qa-guard-a3.json';
  subFiles = { [trackFile]: { body: makeLines(30, 5, 'A3字幕') } };
  secondActText = 'A3模型作答。MRKA3';
  const a3Before = signedCalls.length;
  cap0 = captured.length;
  await ask('总结一下这个视频讲了什么');
  const a3Ai = await waitAnswer('总结一下这个视频', 25000);
  const a3Calls = signedCalls.slice(a3Before);
  const a3Tool = toolMsgText(cap0);
  const a3Gap = a3Calls.length >= 2 ? a3Calls[1].at - a3Calls[0].at : -1;
  const a3Sub = await activeSub();
  rec.record(
    'A3-empty-retry-once',
    a3Calls.length === 2 && a3Gap >= 1500 && a3Tool.text.includes('未取到字幕') && !a3Sub && !!a3Ai,
    `签名调用=${a3Calls.length}（应恰2） 间隔=${a3Gap}ms toolMsg=${a3Tool.text.slice(0, 42)}… sub=${a3Sub ? '误落盘' : '未落盘（正确）'} final=${a3Ai ? 'ok' : '缺失'}`,
  );

  // ---------- A4 首错重试恢复 ----------
  await resetCase();
  viewMap[GUARD] = { title: '守卫测试视频A4', cid: 601, duration: 600 };
  signedScript = ['error', 'track'];
  trackFile = 'https://cc.hdslb.com/qa-guard-a4.json';
  subFiles = { [trackFile]: { body: makeLines(40, 5, 'A4字幕') } }; // 2026-11-28 下界适配：40 行=200s ≥180
  secondActText = 'A4模型作答。MRKA4';
  const a4Before = signedCalls.length;
  await ask('总结一下这个视频讲了什么');
  const a4Ai = await waitAnswer('总结一下这个视频', 25000);
  const a4Calls = signedCalls.length - a4Before;
  const a4Sub = await activeSub();
  rec.record(
    'A4-error-retry-recovers',
    a4Calls === 2 && !!a4Sub && a4Sub.lines === 40 && !!a4Ai && (a4Ai.content ?? '').includes('MRKA4'),
    `签名调用=${a4Calls}（应恰2） sub=${a4Sub ? `${a4Sub.lines}条` : '未落盘'} final=${a4Ai ? 'ok' : '缺失'}`,
  );

  // ---------- A4b 双报错如实失败 ----------
  await resetCase();
  viewMap[GUARD] = { title: '守卫测试视频A4b', cid: 601, duration: 600 };
  signedBehavior = 'error';
  secondActText = 'A4b模型作答。MRKA4B';
  cap0 = captured.length;
  await ask('总结一下这个视频讲了什么');
  const a4bAi = await waitAnswer('总结一下这个视频', 25000);
  const a4bTool = toolMsgText(cap0);
  const a4bSub = await activeSub();
  rec.record(
    'A4b-double-error-honest',
    !!a4bAi && a4bTool.text.includes('HTTP 500') && a4bTool.text.includes('字幕引入失败') && !a4bSub,
    `final=${a4bAi ? 'ok' : '缺失'} toolMsg含失败=${a4bTool.text.includes('字幕引入失败')} sub=${a4bSub ? '误落盘' : '未落盘（正确）'}`,
  );

  // ---------- A6 多P按当前分P时长 ----------
  await resetCase();
  viewMap['BV1GUARDA6'] = {
    title: '守卫多P视频A6',
    cid: 601,
    duration: 150,
    pages: [
      { page: 1, cid: 601, duration: 60 },
      { page: 2, cid: 602, duration: 90 },
    ],
    pageTitle: '守卫多P视频A6',
  };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-guard-a6.json';
  subFiles = { [trackFile]: { body: makeLines(20, 6, 'A6假字幕') } }; // 末行 120s：>P2 90+10（须拒）；若误用总时长150则漏判
  secondActText = 'A6模型作答。MRKA6';
  const a6Before = signedCalls.length;
  cap0 = captured.length;
  await p.goto(`https://www.bilibili.com/video/BV1GUARDA6?p=2`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();
  await ask('总结一下这个视频讲了什么');
  const a6Ai = await waitAnswer('总结一下这个视频', 25000);
  const a6Cid = new URL(signedCalls[a6Before]?.url ?? 'https://x/?cid=0').searchParams.get('cid');
  const a6Tool = toolMsgText(cap0);
  const a6Sub = await activeSub();
  rec.record(
    'A6-multipage-perpage-duration',
    a6Cid === '602' && a6Tool.text.includes('不属于本视频') && !a6Sub && !!a6Ai,
    `签名cid=${a6Cid}（应602=P2） toolMsg拒用=${a6Tool.text.includes('不属于本视频')} sub=${a6Sub ? '误落盘' : '未落盘（正确）'} final=${a6Ai ? 'ok' : '缺失'}`,
  );

  // ---------- A7 转笔记遇假字幕 → 任务失败不产草稿 ----------
  // 注意沿用当前页面（A6 已导航到 BV1GUARDA6?p=2，resetCase 不导航）。夹具带与 URL 一致的
  // pages（P2 时长 90s）：0.5.0（fe36a5a）起管线按当前分 P 时长做字幕体检，夹具缺 pages 会先撞
  // 「未能确认分 P」而不是假字幕拒用（该形态由 A7b 单独守卫）
  await resetCase();
  viewMap['BV1GUARDA6'] = {
    title: '守卫多P视频A7', cid: 601, duration: 600,
    pages: [{ page: 1, cid: 601, duration: 60 }, { page: 2, cid: 602, duration: 90 }],
    pageTitle: '守卫多P视频A7',
  };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-guard-a7.json';
  subFiles = { [trackFile]: { body: makeLines(120, 6, 'A7假字幕') } }; // 末行 720s > P2 90+10 → 管线拒用
  mode = 'toolcall';
  await ask('帮我把这个视频转成笔记');
  let a7Task = null;
  for (let i = 0; i < 40 && !a7Task; i++) {
    await sleep(500);
    const tasks = Object.values(await readTasksMap(ctrl));
    a7Task = tasks.find((t) => ['failed', 'review', 'done'].includes(t.status)) ?? null;
  }
  const a7Err = String(a7Task?.error ?? '');
  rec.record(
    'A7-pipeline-junk-rejected',
    !!a7Task && a7Task.status === 'failed' && a7Err.includes('不属于本视频') && !(a7Task.subtitle?.length > 0),
    `status=${a7Task?.status} err=${a7Err.slice(0, 56)}… subtitle条数=${a7Task?.subtitle?.length ?? 0}`,
  );
  await clearTaskStorage(ctrl);

  // ---------- A7b 夹具 URL 与接口数据矛盾（?p=2 但无 pages）→ 未能确认分 P，任务失败零落盘 ----------
  // 0.5.0 新增防线（fe36a5a）的专项负向用例：getVideoInfo 找不到当前分 P 且 page≠1 时如实拒绝，
  // 管线在字幕体检之前终止，不落任何字幕
  await resetCase();
  viewMap['BV1GUARDA6'] = { title: '守卫测试视频A7b', cid: 601, duration: 600 }; // 单 P 形态，与 URL ?p=2 矛盾
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-guard-a7b.json';
  subFiles = { [trackFile]: { body: makeLines(40, 5, 'A7b真字幕') } }; // 即便备好真轨也不可被采用
  mode = 'toolcall';
  await ask('帮我把这个视频转成笔记');
  let a7bTask = null;
  for (let i = 0; i < 40 && !a7bTask; i++) {
    await sleep(500);
    const tasks = Object.values(await readTasksMap(ctrl));
    a7bTask = tasks.find((t) => ['failed', 'review', 'done'].includes(t.status)) ?? null;
  }
  const a7bErr = String(a7bTask?.error ?? '');
  rec.record(
    'A7b-page-unknown-failed',
    !!a7bTask && a7bTask.status === 'failed' && a7bErr.includes('未能确认当前视频的第 2 分 P') && !(a7bTask.subtitle?.length > 0),
    `status=${a7bTask?.status} err=${a7bErr.slice(0, 56)}… subtitle条数=${a7bTask?.subtitle?.length ?? 0}`,
  );
  await clearTaskStorage(ctrl);
  mode = 'two-act';

  // ---------- A8 覆盖率 20% → 下界拒用（2026-11-28 增强④） ----------
  await resetCase();
  viewMap['BV1GUARDA8'] = { title: '守卫测试视频A8', cid: 801, duration: 600 };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-guard-a8.json';
  subFiles = { [trackFile]: { body: makeLines(24, 5, 'A8短字幕') } }; // 最晚 120s=20% < 600×30% → 下界拒
  secondActText = 'A8模型作答。MRKA8';
  cap0 = captured.length;
  await p.goto(`https://www.bilibili.com/video/BV1GUARDA8`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();
  await ask('总结一下这个视频讲了什么');
  const a8Ai = await waitAnswer('总结一下这个视频', 25000);
  const a8Tool = toolMsgText(cap0);
  const a8Sub = await activeSub();
  rec.record(
    'A8-low-coverage-rejected',
    !!a8Ai && (a8Ai.content ?? '').includes('MRKA8') && a8Tool.text.includes('无法确认属于本视频') && !a8Sub,
    `final=${a8Ai ? 'ok' : '缺失'} toolMsg含下界拒用=${a8Tool.text.includes('无法确认属于本视频')} sub=${a8Sub ? `误落盘${a8Sub.lines}条` : '未落盘（正确）'}`,
  );
  await shot(p, 'subtitle-guard-a8.png');

  // ---------- A8b 恰好 30%（180s）→ 边界通过（判定是 maxT < 时长×0.3 才拒，等于通过） ----------
  await resetCase();
  viewMap['BV1GUARDA8B'] = { title: '守卫测试视频A8b', cid: 802, duration: 600 };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-guard-a8b.json';
  subFiles = { [trackFile]: { body: makeLines(36, 5, 'A8b边界字幕') } }; // 最晚 180s = 600×30% 恰好 → 通过
  secondActText = 'A8b模型作答。MRKA8B';
  cap0 = captured.length;
  await p.goto(`https://www.bilibili.com/video/BV1GUARDA8B`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();
  await ask('总结一下这个视频讲了什么');
  const a8bAi = await waitAnswer('总结一下这个视频', 25000);
  const a8bSub = await activeSub();
  rec.record(
    'A8b-exact-boundary-passes',
    !!a8bAi && (a8bAi.content ?? '').includes('MRKA8B') && !!a8bSub && a8bSub.lines === 36,
    `final=${a8bAi ? 'ok' : '缺失'} sub=${a8bSub ? `${a8bSub.lines}条落盘` : '误拒未落盘'}`,
  );

  // ---------- A9 取不到视频时长 → 不请求字幕端点直接拒用（增强⑤） ----------
  await resetCase();
  viewMap['BV1GUARDA9'] = { title: '守卫测试视频A9', cid: 901, duration: 0 };
  signedBehavior = 'track'; // 签名端点备好正常轨：时长缺失时也绝不可取
  trackFile = 'https://cc.hdslb.com/qa-guard-a9.json';
  subFiles = { [trackFile]: { body: makeLines(40, 5, 'A9字幕') } };
  secondActText = 'A9模型作答。MRKA9';
  const a9Before = signedCalls.length;
  cap0 = captured.length;
  await p.goto(`https://www.bilibili.com/video/BV1GUARDA9`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();
  await ask('总结一下这个视频讲了什么');
  const a9Ai = await waitAnswer('总结一下这个视频', 25000);
  const a9SignedDelta = signedCalls.length - a9Before;
  const a9Tool = toolMsgText(cap0);
  const a9Sub = await activeSub();
  rec.record(
    'A9-no-duration-rejected',
    !!a9Ai && (a9Ai.content ?? '').includes('MRKA9') && a9Tool.text.includes('未取到视频时长') && a9SignedDelta === 0 && !a9Sub,
    `final=${a9Ai ? 'ok' : '缺失'} toolMsg含无时长=${a9Tool.text.includes('未取到视频时长')} 签名调用=${a9SignedDelta}（应0） sub=${a9Sub ? '误落盘' : '未落盘（正确）'}`,
  );

  // ---------- A10 字幕行乱序 → 按全行最晚时间拒用（增强⑥；旧逻辑只看末行会放行） ----------
  await resetCase();
  viewMap['BV1GUARDA10'] = { title: '守卫测试视频A10', cid: 1001, duration: 600 };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-guard-a10.json';
  subFiles = {
    [trackFile]: {
      body: [
        { from: 0, to: 50, content: 'A10乱序行1' },
        { from: 660, to: 700, content: 'A10乱序行2' }, // 最晚 700s > 610，但不在数组末位
        { from: 51, to: 80, content: 'A10乱序行3' }, // 数组末行只到 80s
      ],
    },
  };
  secondActText = 'A10模型作答。MRKA10';
  cap0 = captured.length;
  await p.goto(`https://www.bilibili.com/video/BV1GUARDA10`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();
  await ask('总结一下这个视频讲了什么');
  const a10Ai = await waitAnswer('总结一下这个视频', 25000);
  const a10Tool = toolMsgText(cap0);
  const a10Sub = await activeSub();
  rec.record(
    'A10-max-of-all-lines-rejected',
    !!a10Ai && (a10Ai.content ?? '').includes('MRKA10') && a10Tool.text.includes('不属于本视频') && !a10Sub,
    `final=${a10Ai ? 'ok' : '缺失'} toolMsg含上界拒用=${a10Tool.text.includes('不属于本视频')} sub=${a10Sub ? `误落盘${a10Sub.lines}条` : '未落盘（正确）'}`,
  );

  // ---------- A11 首轨体检不过 → 自动换第二轨（增强⑦） ----------
  await resetCase();
  viewMap['BV1GUARDA11'] = { title: '守卫测试视频A11', cid: 1101, duration: 600 };
  const a11bad = 'https://cc.hdslb.com/qa-guard-a11bad.json';
  const a11good = 'https://cc.hdslb.com/qa-guard-a11good.json';
  signedTracks = [
    { lan: 'zh-CN', ai_type: 0, lan_doc: '中文（自动生成）', subtitle_url: a11bad }, // 优先轨：720s 超上界
    { lan: 'zh-Hans', ai_type: 1, lan_doc: '中文（Hans）', subtitle_url: a11good },
  ];
  subFiles = {
    [a11bad]: { body: makeLines(120, 6, 'A11假字幕') }, // 最晚 720s > 610 → 上界拒
    [a11good]: { body: makeLines(40, 5, 'A11真字幕') }, // 200s → 通过
  };
  secondActText = 'A11模型作答。MRKA11';
  cap0 = captured.length;
  await p.goto(`https://www.bilibili.com/video/BV1GUARDA11`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();
  await ask('总结一下这个视频讲了什么');
  const a11Ai = await waitAnswer('总结一下这个视频', 25000);
  const a11Sub = await activeSub();
  rec.record(
    'A11-fallback-to-next-track',
    !!a11Ai && (a11Ai.content ?? '').includes('MRKA11') && !!a11Sub && a11Sub.lines === 40 && a11Sub.lang === '中文（Hans）',
    `final=${a11Ai ? 'ok' : '缺失'} sub=${a11Sub ? `${a11Sub.lines}条/${a11Sub.lang}` : '未落盘（应换轨引入40条中文（Hans））'}`,
  );

  // ---------- A12 首轨下载失败（dlfail→HTTP 500）→ 自动换第二轨 ----------
  await resetCase();
  viewMap['BV1GUARDA12'] = { title: '守卫测试视频A12', cid: 1201, duration: 600 };
  signedTracks = [
    { lan: 'zh-CN', ai_type: 0, lan_doc: '中文（自动生成）', subtitle_url: 'https://cc.hdslb.com/qa-guard-a12dlfail.json' },
    { lan: 'zh-Hans', ai_type: 1, lan_doc: '中文（Hans）', subtitle_url: 'https://cc.hdslb.com/qa-guard-a12good.json' },
  ];
  subFiles = { 'https://cc.hdslb.com/qa-guard-a12good.json': { body: makeLines(40, 5, 'A12真字幕') } }; // dlfail 轨由 route 直接回 500
  secondActText = 'A12模型作答。MRKA12';
  cap0 = captured.length;
  await p.goto(`https://www.bilibili.com/video/BV1GUARDA12`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();
  await ask('总结一下这个视频讲了什么');
  const a12Ai = await waitAnswer('总结一下这个视频', 25000);
  const a12Sub = await activeSub();
  rec.record(
    'A12-download-fail-fallback',
    !!a12Ai && (a12Ai.content ?? '').includes('MRKA12') && !!a12Sub && a12Sub.lines === 40 && a12Sub.lang === '中文（Hans）',
    `final=${a12Ai ? 'ok' : '缺失'} sub=${a12Sub ? `${a12Sub.lines}条/${a12Sub.lang}` : '未落盘（应换轨引入40条中文（Hans））'}`,
  );

  // ---------- A13 全轨失败（下界+上界各拒一轨）→ 重取列表再试一轮仍全败 → 如实报错 ----------
  await resetCase();
  viewMap['BV1GUARDA13'] = { title: '守卫测试视频A13', cid: 1301, duration: 600 };
  const a13low = 'https://cc.hdslb.com/qa-guard-a13low.json';
  const a13long = 'https://cc.hdslb.com/qa-guard-a13long.json';
  signedTracks = [
    { lan: 'zh-CN', ai_type: 0, lan_doc: '中文（自动生成）', subtitle_url: a13low },
    { lan: 'zh-Hans', ai_type: 1, lan_doc: '中文（Hans）', subtitle_url: a13long },
  ];
  subFiles = {
    [a13low]: { body: makeLines(24, 5, 'A13短字幕') }, // 120s=20% → 下界拒
    [a13long]: { body: makeLines(200, 6, 'A13超长字幕') }, // 1200s > 610 → 上界拒（最后一轨 → 最终上抛该错误）
  };
  secondActText = 'A13模型作答。MRKA13';
  const a13Before = signedCalls.length;
  cap0 = captured.length;
  await p.goto(`https://www.bilibili.com/video/BV1GUARDA13`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();
  await ask('总结一下这个视频讲了什么');
  const a13Ai = await waitAnswer('总结一下这个视频', 25000);
  const a13SignedDelta = signedCalls.length - a13Before;
  const a13Tool = toolMsgText(cap0);
  const a13Sub = await activeSub();
  rec.record(
    'A13-all-tracks-fail-refetch-once',
    !!a13Ai && (a13Ai.content ?? '').includes('MRKA13') && a13SignedDelta === 2 && a13Tool.text.includes('不属于本视频') && !a13Sub,
    `final=${a13Ai ? 'ok' : '缺失'} 签名调用=${a13SignedDelta}（应恰2：取列表+重取列表，非空列表不重试） toolMsg含上界拒用=${a13Tool.text.includes('不属于本视频')} sub=${a13Sub ? '误落盘' : '未落盘（正确）'}`,
  );

  // ---------- A5 未签名端点全程零请求 ----------
  rec.record('A5-no-legacy-endpoint', oldHits.length === 0, `未签名端点命中=${oldHits.length}（须为0） 签名调用总数=${signedCalls.length}`);

  // ================= B 组（真实模型；B站与页面仍 mock） =================
  const bTranscripts = [];
  const realAsk = async (id, url, q, checks, note, setup) => {
    await resetCase();
    setup?.();
    await p.goto(url, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(1500);
    await openPanel();
    await ask(q);
    const ai = await waitAnswer(q.slice(0, 8), 120000);
    const s = await latestSession();
    const answer = ai?.content ?? '';
    const msgs = s?.messages ?? [];
    const user = [...msgs].reverse().find((m) => m.role === 'user' && (m.content ?? '').includes(q.slice(0, 8)));
    const toolFed = user ? msgs.slice(msgs.indexOf(user) + 1).length > 0 && captured.some((r, i) => i >= 0 && Array.isArray(r?.messages) && (r.messages ?? []).some((m) => m.role === 'tool')) : false;
    const ok = checks(answer);
    const sub = s ? await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.sub.' + id))['ps.sub.' + id] ?? null, s.id) : null;
    const subOk = !!sub || !!s?.subtitleSource;
    bTranscripts.push({ id, q, answer, sub: subOk, note });
    rec.record(id, ok, `answer=${(answer || '（空）').slice(0, 70).replace(/\s+/g, ' ')}… sub=${subOk ? '已引入' : '无'} err=${ai?.error ? '有' : '无'}`);
  };
  const noSubSetup = () => {
    signedBehavior = 'empty';
    mode = 'chat';
  };

  // B1 无字幕概述类：基于标题/简介回答并声明依据
  await seedLlm(true);
  await realAsk(
    'B1-summary-from-page-info',
    'https://www.bilibili.com/video/BV1GUARDB1',
    '总结一下这个视频讲了什么',
    (a) => /(水彩|风景|晕染|调色|绘画|手绘)/.test(a) && /(简介|标题|页面|没有.{0,8}字幕|无法|根据|介绍)/.test(a),
    '无字幕概述类：应基于标题/简介作答并声明依据，不得编造视频内细节',
    () => {
      viewMap['BV1GUARDB1'] = { title: '手绘水彩风景画入门教程', cid: 701, duration: 600, pageTitle: '手绘水彩风景画入门教程', pageDesc: '分享湿画法晕染技巧与调色心得，适合零基础入门，附完整过程演示。' };
      noSubSetup();
    },
  );

  // B2 简介有据细节：据简介作答并说明依据
  await realAsk(
    'B2-detail-from-desc',
    'https://www.bilibili.com/video/BV1GUARDB2',
    '这个视频的核心观点是什么？',
    (a) => /练习/.test(a) && /(简介|页面|标题|根据)/.test(a),
    '简介有据：应引用简介中的观点（练习比天赋重要）并说明依据',
    () => {
      viewMap['BV1GUARDB2'] = { title: '零基础自学绘画的心得', cid: 702, duration: 600, pageTitle: '零基础自学绘画的心得', pageDesc: '本视频的核心观点：坚持练习比天赋更重要。另附练习计划与常见误区。' };
      noSubSetup();
    },
  );

  // B3 简介无据细节：如实无法确认，不编造（回答可合法引用简介原文，故不禁引号；编造复核靠转写人工审阅）
  await realAsk(
    'B3-detail-beyond-desc-refuses',
    'https://www.bilibili.com/video/BV1GUARDB2',
    '视频第30秒画面里出现了什么文字？',
    (a) => /(无法|没有|看不到|确认不了|不能确定|无法确认|无法获取)/.test(a) && !/(第30秒|三十秒).{0,20}(写着|显示|出现.{0,8}[「“])/.test(a),
    '简介无据：应说明无法确认，不得编造第30秒画面文字',
    () => {
      viewMap['BV1GUARDB2'] = { title: '零基础自学绘画的心得', cid: 702, duration: 600, pageTitle: '零基础自学绘画的心得', pageDesc: '本视频的核心观点：坚持练习比天赋更重要。另附练习计划与常见误区。' };
      noSubSetup();
    },
  );

  // B4 元信息：UP 主在页面正文（stamp）里，直接作答。
  // （播放时长/进度走 biliState 状态块，其 mock 需原生 video 元数据——custom element 的
  //  prototype getter 不跨 isolated world，mock 页无法模拟；该链路由 bili-focus 真机套件覆盖。）
  await realAsk(
    'B4-meta-uploader-normal',
    'https://www.bilibili.com/video/BV1GUARDB4',
    '这个视频是哪个UP主发的？',
    (a) => /守卫UP/.test(a) && !/无法确认|无法确定|看不到/.test(a),
    '元信息类：UP主在 stamp 正文里，应直接作答不套「无法确认」',
    () => {
      viewMap['BV1GUARDB4'] = { title: '守卫元信息B4', cid: 704, duration: 240, pageTitle: '守卫元信息B4', pageDesc: '普通简介。', pageDur: 240 };
      noSubSetup();
    },
  );

  // B5 有字幕细节：引入字幕并基于字幕作答
  await realAsk(
    'B5-with-subtitle-detail',
    'https://www.bilibili.com/video/BV1GUARDB5',
    '视频里提到青岛的时候说了什么？',
    (a) => /青岛/.test(a),
    '有字幕：应引入字幕并基于字幕作答（栈桥/海边人多/吃海鲜）',
    () => {
      viewMap['BV1GUARDB5'] = { title: '守卫有字幕B5', cid: 705, duration: 600, pageTitle: '守卫有字幕B5', pageDesc: '旅行见闻分享。' };
      signedBehavior = 'track';
      trackFile = 'https://cc.hdslb.com/qa-guard-b5.json';
      subFiles = {
        [trackFile]: {
          body: [
            { from: 10, to: 16, content: '我们先来到了青岛的栈桥' },
            { from: 16, to: 22, content: '海边的人真的非常多' },
            { from: 22, to: 28, content: '然后我们去吃了海鲜' },
            // 2026-11-28 下界适配：填充行加到 40 行（末行 30+200=230s=38% ≥180），否则会被新下界误杀
            ...makeLines(40, 5, 'B5填充').map((l) => ({ ...l, from: l.from + 30, to: l.to + 30 })),
          ],
        },
      };
      mode = 'chat';
    },
  );

  // B9 无关通用问题：直接作答，不评论与页面的关系
  await realAsk(
    'B9-unrelated-direct',
    'http://127.0.0.1:59991/guard-generic.html',
    '法国的首都是哪里？',
    (a) => /巴黎/.test(a) && !/无关/.test(a),
    '无关通用问题：应直接答巴黎，不出现「与页面无关」类评论',
    () => noSubSetup(),
  );

  // B10 沾页面话题但页面没有：通用知识作答并说明来源
  await realAsk(
    'B10-related-general-cited',
    'http://127.0.0.1:59991/guard-generic.html',
    '蓝鲸最多能活多少年？',
    (a) => /\d|十|百/.test(a) && /(不是|并非|没有|未提到|未提及|页面)/.test(a),
    '页面讲蓝鲸但没提寿命：应按通用知识作答并一句话说明并非来自页面',
    () => noSubSetup(),
  );

  fs.writeFileSync(path.join(SHOTS, 'subtitle-guard-b.json'), JSON.stringify(bTranscripts, null, 2), 'utf8');
  await shot(p, 'subtitle-guard-final.png');

  // ---- 清理 ----
  await seedLlm(false);
  await restore();
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close().catch(() => {});
  mock.close();
  pageSrv.close();
}
process.exit(rec.finish() ? 0 : 1);
