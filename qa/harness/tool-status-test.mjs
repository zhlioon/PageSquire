// 流式状态文字随工具动作动态显示 专项套件（2026-12-01）
// 背景：书童执行工具（提取字幕/查看页面/存入笔记等）可能耗时数秒，此前浮窗正文占位恒为「思考中…」、
// 头部标签恒为「正在回答」，用户不知道书童在干什么。本功能：后台在 executeChatTool 前后向 ps-chat 端口发
// {type:'tool.status', name, state:'running'|'done'}（try/finally 保证抛错也清），浮窗按 TOOL_STATUS_LABELS
// 把头部标签与正文占位切成对应动作（「正在提取字幕」/「正在提取字幕…」），工具完成、停止、重置后自动恢复。
// 用例：
//  T1 提取字幕状态可见：签名端点 x/player/wbi/v2 延迟 2500ms 再回一条轨 → 以 100ms 轮询 DOM（上限 15s）直到
//     stream-tool-status 可见 → 同一帧（一次 evaluate）断言其文本为「正在提取字幕」、stream-placeholder
//     为「正在提取字幕…」、输入区 composer-status 为「正在提取字幕，可停止」（动作状态后缀取短，与默认文案基本等宽）；
//     状态可见时截图 qa/shots/tool-status-t1.png
//  T2 动作结束后恢复：T1 终答为回喂轮文字（MRKT2）、subtitleSource.lines === 40、流式气泡消失
//  T2b 回喂轮首字前回到「思考中…」（规格外补充）：T1 工具完成后、回喂轮首个增量到达前，头部为「正在回答」、
//     占位为「思考中…」、composer-status 为「正在回答，可以随时停止」且 stream-tool-status 不存在
//     （mock 回喂轮延迟 1200ms 留出观察窗）
//  T3 中途停止不残留：签名端点延迟 8000ms → 提问 → stream-tool-status 可见 → 点 btn-stop → 气泡消失；随后 mock
//     LLM 切 chat 模式并在响应前延迟 1500ms → 点 btn-new-chat 后再问 → 响应前这段时间 stream-tool-status 不存在、
//     stream-placeholder 为「思考中…」（头部「正在回答」）；之后正常出答（MRKT3）
//  T4 终态工具不残留：mock LLM toolcall 模式回 save_note_from_reply（新会话无可存回复 → 回执收尾）→
//     assistant 消息为回执、气泡消失，收尾后 stream-tool-status 不存在
//  T5 全程未签名端点（x/player/v2）零请求（照搬 subtitle-guard A5 的断言方式）
// 全程本地 mock LLM（OpenAI 兼容 SSE：two-act / toolcall / chat 三模式）+ mock B站 API（context 级 route，可拦截
// 扩展 SW fetch）+ mock 观看页（bwp-video 自定义元素），不读取真实 key、不访问真实 B站。
// 运行：PS_DIST=dist-qa-status PS_QA_PROFILE=<profile> node qa/harness/tool-status-test.mjs
import http from 'node:http';
import {
  launchEdge,
  getExtId,
  openExtPage,
  makeRecorder,
  shot,
  clearTaskStorage,
  clearSessionStorage,
  readSessionsMap,
} from './lib.mjs';

const rec = makeRecorder('tool-status');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 本地 mock LLM（OpenAI 兼容 SSE） ----------
// 模式：two-act=首轮 import_subtitle toolcall、回喂轮（请求含 role:'tool'）按 secondActText 文字作答；
//       toolcall=回 toolcallName 指定的工具调用（T4）；chat=普通文字 chatText
// 延迟：respondDelayMs 作用于每次响应（在响应头之前，模拟首字节前的等待）；secondActDelayMs 只作用于 two-act 的回喂轮
let mode = 'two-act';
let secondActText = 'MOCK2默认作答';
let secondActDelayMs = 0;
let toolcallName = 'save_note_from_reply';
let chatText = 'MOCK普通回复';
let respondDelayMs = 0;
const captured = [];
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
    const delay = respondDelayMs + (mode === 'two-act' && hasToolMsg ? secondActDelayMs : 0);
    if (delay > 0) await sleep(delay);
    if (res.destroyed) return; // 等待期间调用方已断开（停止/新流抢占）
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const toolcall = (id, name) => {
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }] });
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    };
    if (mode === 'two-act') {
      if (hasToolMsg) {
        chunk({ choices: [{ delta: { content: secondActText } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      } else {
        toolcall('call_status', 'import_subtitle');
      }
    } else if (mode === 'toolcall') {
      toolcall('call_status2', toolcallName);
    } else {
      chunk({ choices: [{ delta: { content: chatText } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- mock B站 API 状态（各用例 setup 重置） ----------
const BV = 'BV1STATUS01';
let viewMap = {}; // bvid → {title,cid,duration}
let signedBehavior = 'empty'; // 'track' | 'empty'
let trackFile = null; // 'track' 行为指向的字幕文件 URL
let signedDelayMs = 0; // 签名端点响应前延迟（T1 2500 / T3 8000）：模拟慢接口，给状态文字留出可见窗口
let delayedInflight = 0; // 正在延迟中的签名端点请求数（T3 停止后等旧流自然收尾用）
const signedCalls = []; // {url, at}
const oldHits = []; // 未签名端点命中即违规（T5）
let subFiles = {}; // 完整 URL → {body:[{from,to,content}]}
const makeLines = (n, sec, text) => Array.from({ length: n }, (_, i) => ({ from: i * sec, to: (i + 1) * sec, content: `${text}第${i + 1}行` }));

const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---- 快照用户态（结束后原样恢复；快照里没有的键恢复时删除） ----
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

  const seedLlm = () =>
    ctrl.evaluate(async (port) => {
      const pid = 'qa-tool-status-profile';
      await chrome.storage.local.set({
        'ps.modelProfiles.local': [
          { id: pid, name: 'QA tool-status', provider: '自定义', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'mock-key', model: 'mock-model' },
        ],
        'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
        'ps.settings': { autoExpand: false, previewBeforeWrite: true, sessionPerTab: false, floatingVisible: false },
      });
    }, mockPort);
  await seedLlm();
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);

  // ---- mock B站 API（context 级 route；可拦截扩展 SW 的 fetch） ----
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
    if (!d) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: -404, message: 'qa status view off' }) });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: 0, data: { bvid: bv, title: d.title, cid: d.cid, duration: d.duration } }) });
  });
  await ctx.route('https://api.bilibili.com/x/player/wbi/v2**', async (route) => {
    signedCalls.push({ url: route.request().url(), at: Date.now() });
    if (signedDelayMs > 0) {
      delayedInflight += 1;
      try {
        await sleep(signedDelayMs);
      } finally {
        delayedInflight -= 1;
      }
    }
    const subs = signedBehavior === 'track' && trackFile ? [{ lan: 'zh-CN', lan_doc: '中文（自动生成）', ai_type: 0, subtitle_url: trackFile }] : [];
    try {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: 0, data: { subtitle: { subtitles: subs } } }) });
    } catch { /* 等待期间请求已取消或上下文已关闭 */ }
  });
  // 未签名端点：产品已移除——命中即违规（同时兜底 fulfill 防挂起）
  await ctx.route('https://api.bilibili.com/x/player/v2**', (route) => {
    oldHits.push(route.request().url());
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: 0, data: { subtitle: { subtitles: [] } } }) });
  });
  await ctx.route('https://cc.hdslb.com/**', (route) => {
    const f = subFiles[route.request().url()];
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(f ?? { body: [] }) });
  });

  // ---- mock B站观看页（bwp-video 自定义元素：时长可读 → 页面状态块成立） ----
  const biliPage = (title, desc, dur) => `<!doctype html><html><head><title>${title}_哔哩哔哩_bilibili</title></head>
<body><script>
class BwpVideo extends HTMLElement {
  get paused() { return true; }
  get currentTime() { return 30; }
  get duration() { return ${dur}; }
}
customElements.define('bwp-video', BwpVideo);
</script>
<div class="video-info-title"><h1>${title}</h1></div>
<div class="up-name">QA状态UP</div>
<div class="desc-info-text">${desc}</div>
<bwp-video></bwp-video></body></html>`;
  await ctx.route(`https://www.bilibili.com/video/${BV}*`, (route) => {
    const d = viewMap[BV];
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: biliPage(d?.title ?? '状态文字测试视频', '这是测试视频的简介。', d?.duration ?? 600) });
  });

  const p = await ctx.newPage();
  await p.bringToFront();

  // ---------- 通用助手 ----------
  /** 含目标问题的会话（取最近更新的一份）。不只用"最新会话"：被停止的旧流其工具稍后仍可能完成并回写旧会话，
   *  把"最新会话"顶回去；按问题定位不受此影响 */
  const sessionByMarker = async (marker) => {
    const map = await readSessionsMap(ctrl);
    return (
      Object.values(map)
        .filter((s) => (s.messages ?? []).some((m) => m.role === 'user' && (m.content ?? '').includes(marker)))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null
    );
  };
  /** 等目标问题之后的 assistant 回答完成（会话存储侧：内容长度连续 3 次稳定或 error）；返回 {ai, s}，超时两者为 null */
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
          if (ai.error) return { ai, s };
          const len = (ai.content ?? '').length;
          if (len > 0 && len === lastLen) {
            stable += 1;
            if (stable >= 3) return { ai, s };
          } else {
            stable = 0;
            lastLen = len;
          }
        }
      }
      await sleep(700);
    }
    return { ai: null, s: null };
  };
  const waitUntil = async (fn, timeoutMs, stepMs = 100) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await fn()) return true;
      await sleep(stepMs);
    }
    return !!(await fn());
  };
  /** 流式气泡的原子快照：同一次 evaluate 内读取头部标签、正文占位与输入区提示，避免两次查询之间状态翻转。
   *  streaming=气泡是否在 DOM；tool/search=带对应 testid 时的标签文本（否则 null）；
   *  label=头部 .generating 文本（无动作时为「正在回答」）；placeholder=正文占位文本（首字后为 null）；
   *  composer=输入区 composer-status 文本（气泡之外的同一 shadow root 下，生成中才有）。
   *  浮窗挂在 open shadow root 下（HOST_ID 见 src/content/stamp.ts），手动穿透 */
  const snapshot = () =>
    p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const art = root?.querySelector('[data-testid=stream-answer]');
      if (!art) return { streaming: false, tool: null, search: null, label: null, placeholder: null, composer: null };
      const text = (el, sel) => el.querySelector(sel)?.textContent?.trim() ?? null;
      return {
        streaming: true,
        tool: text(art, '[data-testid=stream-tool-status]'),
        search: text(art, '[data-testid=stream-search-status]'),
        label: text(art, '.generating'),
        placeholder: text(art, '[data-testid=stream-placeholder]'),
        composer: text(root, '[data-testid=composer-status]'),
      };
    });
  /** 轮询直到 stream-tool-status 可见（上限 timeoutMs、间隔 100ms），返回首次可见时的快照；超时 null */
  const waitToolStatus = async (timeoutMs = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const s = await snapshot();
      if (s.streaming && s.tool !== null) return { ...s, elapsedMs: Date.now() - t0 };
      await sleep(100);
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
    signedDelayMs = 0;
    trackFile = null;
    subFiles = {};
    mode = 'two-act';
    secondActText = 'MOCK2默认作答';
    secondActDelayMs = 0;
    respondDelayMs = 0;
    await clearTaskStorage(ctrl);
    await clearSessionStorage(ctrl);
    await p.getByTestId('btn-new-chat').click();
    await p.waitForTimeout(500);
  };
  const fmt = (s) => (s ? `streaming=${s.streaming} tool=${s.tool ?? '-'} label=${s.label ?? '-'} 占位=${s.placeholder ?? '-'} 输入区=${s.composer ?? '-'}` : 'null');

  // ================= T1/T2/T2b 提取字幕：状态可见 → 结束后恢复 =================
  await p.goto(`https://www.bilibili.com/video/${BV}`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  await openPanel();

  await resetCase();
  viewMap[BV] = { title: '状态文字测试视频', cid: 611, duration: 600 };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-status-t1.json';
  subFiles = { [trackFile]: { body: makeLines(40, 5, '状态字幕') } }; // 末行 200s：≤610 且 ≥600×30%=180 → 过体检
  signedDelayMs = 2500;
  secondActText = 'T2模型作答：字幕已通读。MRKT2';
  secondActDelayMs = 1200; // 回喂轮首字前留窗，供 T2b 观察占位回到「思考中…」
  const Q1 = '总结一下这个视频讲了什么';
  await ask(Q1);
  const t1 = await waitToolStatus(15000);
  await shot(p, 'tool-status-t1.png');
  const t1AfterShot = await snapshot();
  rec.record(
    'T1-tool-status-visible',
    !!t1 && t1.tool === '正在提取字幕' && t1.placeholder === '正在提取字幕…' && t1.search === null && t1.label === '正在提取字幕' && t1.composer === '正在提取字幕，可停止',
    `首次可见用时=${t1 ? `${t1.elapsedMs}ms` : '15s 内未出现'} 快照=[${fmt(t1)}] 截图后=[${fmt(t1AfterShot)}]`,
  );

  // ---------- T2b 工具完成后、回喂轮首字前：回到「思考中…」、工具标签卸下、输入区提示同步恢复 ----------
  let t2bSnap = null;
  let t2bLast = null;
  const t2bSeen = await waitUntil(async () => {
    const s = await snapshot();
    t2bLast = s;
    if (s.streaming && s.tool === null && s.placeholder === '思考中…' && s.label === '正在回答' && s.composer === '正在回答，可以随时停止') {
      t2bSnap = s; // 记下满足条件的这一帧：断言与等待用同一快照
      return true;
    }
    return false;
  }, 10000, 100);
  rec.record('T2b-back-to-thinking-before-feedround', t2bSeen, `快照=[${fmt(t2bSnap ?? t2bLast)}]`);

  // ---------- T2 终答为回喂轮文字、字幕源落盘、气泡消失 ----------
  const { ai: t2Ai, s: t2S } = await waitAnswer(Q1, 30000);
  const t2Snap = await snapshot();
  const t2ToolMsg = captured.some((r) => Array.isArray(r?.messages) && r.messages.some((m) => m.role === 'tool'));
  rec.record(
    'T2-restored-after-tool',
    !!t2Ai && !t2Ai.error && (t2Ai.content ?? '').includes('MRKT2') && t2S?.subtitleSource?.lines === 40 && !t2Snap.streaming && t2ToolMsg,
    `final=${t2Ai ? (t2Ai.error ? `错误:${t2Ai.error}` : 'ok') : '缺失'} sub=${t2S?.subtitleSource ? `${t2S.subtitleSource.lines}条` : '未落盘'} 回喂轮=${t2ToolMsg ? '已到' : '未到'} 气泡=${t2Snap.streaming ? '仍在' : '已消失'}`,
  );

  // ================= T3 中途停止不残留 =================
  await resetCase();
  viewMap[BV] = { title: '状态文字测试视频', cid: 611, duration: 600 };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-status-t3.json';
  subFiles = { [trackFile]: { body: makeLines(40, 5, 'T3字幕') } };
  signedDelayMs = 8000; // 足够慢：状态可见后从容点停止
  const Q3a = '这个视频讲了什么（停止测试）';
  await ask(Q3a);
  const t3Seen = await waitToolStatus(15000);
  await p.getByTestId('btn-stop').click();
  const t3Gone = await waitUntil(async () => !(await snapshot()).streaming, 5000, 100);
  const t3StoppedMsg = (await sessionByMarker(Q3a))?.messages?.at(-1);
  const t3AfterStop = await snapshot();
  // 第二问：chat 模式且响应前延迟 1500ms；新对话后这段时间内不得残留工具状态
  mode = 'chat';
  chatText = 'T3普通作答 MRKT3';
  respondDelayMs = 1500;
  await p.getByTestId('btn-new-chat').click();
  await p.waitForTimeout(300);
  const Q3b = '随便聊聊（停止后再问）';
  await p.locator('[data-testid=ps-composer]').fill(Q3b);
  await p.getByTestId('btn-send').click();
  const t3Samples = [];
  const t3T0 = Date.now();
  while (Date.now() - t3T0 < 2200) {
    t3Samples.push({ at: Date.now() - t3T0, ...(await snapshot()) });
    await sleep(60);
  }
  const { ai: t3Ai } = await waitAnswer(Q3b, 15000);
  const t3Live = t3Samples.filter((s) => s.streaming);
  const t3Thinking = t3Live.filter((s) => s.placeholder === '思考中…');
  rec.record(
    'T3-stop-no-residue',
    !!t3Seen &&
      t3Seen.tool === '正在提取字幕' &&
      t3Gone &&
      !t3AfterStop.streaming &&
      t3StoppedMsg?.role === 'assistant' &&
      t3StoppedMsg?.incomplete === 'stopped' &&
      t3Live.length > 0 &&
      t3Live.every((s) => s.tool === null && s.search === null) &&
      t3Thinking.length > 0 &&
      t3Thinking.every((s) => s.label === '正在回答') &&
      !!t3Ai &&
      !t3Ai.error &&
      (t3Ai.content ?? '').includes('MRKT3'),
    `状态可见=${t3Seen ? `${t3Seen.elapsedMs}ms/${t3Seen.tool}` : '未出现'} 停止后气泡=${t3Gone ? '已消失' : '仍在'} 停止消息=${t3StoppedMsg?.incomplete ?? `role=${t3StoppedMsg?.role}`} ` +
      `第二问采样=${t3Live.length}次（流式中） 工具标签出现=${t3Live.filter((s) => s.tool !== null).length}次（须0） 思考中=${t3Thinking.length}次 头部=${[...new Set(t3Thinking.map((s) => s.label))].join('/') || '-'} final=${t3Ai ? (t3Ai.error ? `错误:${t3Ai.error}` : 'ok') : '缺失'}`,
  );

  // 等 T3 被停止的旧流在后台自然收尾：停止只中止模型流，正在执行的工具会跑完（8s 延迟到点），旧流随后仍会
  // 走一次回喂轮——端口侧由代际保护拦下、浮窗不受影响，这里只是等它安静下来，避免串进 T4 的 mock 请求
  respondDelayMs = 0;
  await waitUntil(() => delayedInflight === 0, 12000, 100);
  for (let quiet = Date.now(), last = captured.length; Date.now() - quiet < 1500; await sleep(100)) {
    if (captured.length !== last) {
      last = captured.length;
      quiet = Date.now();
    }
  }

  // ================= T4 终态工具不残留 =================
  await resetCase();
  mode = 'toolcall';
  toolcallName = 'save_note_from_reply'; // 新会话只有一条提问，无可存回复 → 立即回执收尾（无回喂轮）
  const Q4 = '把刚才的回复存成笔记';
  await ask(Q4);
  const { ai: t4Ai } = await waitAnswer(Q4, 15000);
  const t4Snap = await snapshot();
  rec.record(
    'T4-terminal-tool-no-residue',
    !!t4Ai && !t4Ai.error && (t4Ai.content ?? '').includes('当前没有可保存的对话回复') && !t4Snap.streaming,
    `final=${t4Ai ? (t4Ai.error ? `错误:${t4Ai.error}` : `「${(t4Ai.content ?? '').slice(0, 24)}」`) : '缺失'} 气泡=${t4Snap.streaming ? '仍在' : '已消失'} 工具标签=${t4Snap.tool ?? '不存在'}`,
  );
  await shot(p, 'tool-status-final.png');

  // ---------- T5 未签名端点全程零请求 ----------
  rec.record('T5-no-legacy-endpoint', oldHits.length === 0, `未签名端点命中=${oldHits.length}（须为0） 签名调用总数=${signedCalls.length}`);

  // ---- 清理 ----
  await restore();
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close().catch(() => {});
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
