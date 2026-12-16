// 流式状态文字随工具动作动态显示 专项套件（2026-12-01；A/C 适配轮 2026-12-01）
// 背景：书童执行工具（提取字幕/查看页面/存入笔记等）可能耗时数秒，后台在 executeChatTool 前后向 ps-chat 端口发
// {type:'tool.status', name, state:'running'|'done'}（try/finally 保证抛错也清），浮窗按 TOOL_STATUS_LABELS
// 显示对应动作。A（状态收敛）轮起，正文区是状态文字的唯一载体、共四态：
//  ①无正文无状态 → 占位「思考中…」；②无正文有状态 → 占位「{状态}…」；
//  ③有正文有状态 → 正文下方追加状态行（状态结束随 stream.reset/tool.status done 移除）；
//  ④有正文无状态 → 只有正文。
// 头部只留「书童」+呼吸圆点（无状态文字）、输入区 composer-status 已删除（流式期间该位置恒为模型切换入口）。
// testid 约定不变：stream-tool-status / stream-search-status 在占位形态与正文内形态都由同一组件挂载。
// C（停止收尾）轮起：点停止（chat.stop 递增 generation）后，本轮剩余工具不再执行、在途工具跑完即结束、
// 不再把工具结果回喂模型（mock 不再收到该流第二次请求）；detached（关页续答）不受影响。
// 用例：
//  T1 提取字幕状态可见（四态②）：签名端点 x/player/wbi/v2 延迟 2500ms 再回一条轨 → 以 100ms 轮询 DOM（上限 15s）
//     直到 stream-tool-status 可见 → 同一帧（一次 evaluate）断言其文本为「正在提取字幕…」（占位与正文下方
//     两形态同一组件渲染，均带省略号）、stream-placeholder 为「正在提取字幕…」；头部 .generating 无状态文字、
//     composer-status 不存在；
//     状态可见时截图 qa/shots/tool-status-t1.png
//  T2 动作结束后恢复：T1 终答为回喂轮文字（MRKT2）、subtitleSource.lines === 40、流式气泡消失
//  T2b 回喂轮首字前回到「思考中…」（四态①）：T1 工具完成后、回喂轮首个增量到达前，占位为「思考中…」、
//     stream-tool-status 不存在、头部无状态文字、composer-status 不存在（mock 回喂轮延迟 1200ms 留出观察窗）
//  T3 中途停止不残留（C）：签名端点延迟 8000ms → 提问 → stream-tool-status 可见 → 点 btn-stop → 气泡消失；
//     随后 mock LLM 切 chat 模式并在响应前延迟 1500ms → 点 btn-new-chat 后再问 → 响应前这段时间
//     stream-tool-status 不存在、stream-placeholder 为「思考中…」（头部/输入区亦无状态文字）；之后正常出答（MRKT3）。
//     新增：停止后记录 mock 收到的请求时间戳序列，断言旧流不再发起第二次（回喂）请求
//  T4 终态工具不残留：mock LLM toolcall 模式回 save_note_from_reply（新会话无可存回复 → 回执收尾）→
//     assistant 消息为回执、气泡消失，收尾后 stream-tool-status 不存在
//  T5 全程未签名端点（x/player/v2）零请求（照搬 subtitle-guard A5 的断言方式）
//  T6 正文下方状态行（四态③，A 新增能力）：mock 首轮先吐一段正文增量再回 import_subtitle 工具调用
//     （two-act 变体，流以 finish_reason='tool_calls' 结尾）、wbi/v2 延迟 1500ms → 断言 stream-answer 内
//     正文非空（占位不存在）且其下方出现 stream-tool-status（「正在提取字幕…」）；状态结束（stream.reset）
//     该行移除、占位回「思考中…」，终答正常（MRKT6）
// 全程本地 mock LLM（OpenAI 兼容 SSE：two-act / toolcall / chat 三模式）+ mock B站 API（context 级 route，可拦截
// 扩展 SW fetch）+ mock 观看页（bwp-video 自定义元素），不读取真实 key、不访问真实 B站。
// 运行：PS_DIST=dist-qa-status2 PS_QA_PROFILE=<profile> node qa/harness/tool-status-test.mjs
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
// 模式：two-act=首轮 import_subtitle toolcall（firstActText 非空时先吐正文增量再回工具调用，T6）、
//       回喂轮（请求含 role:'tool'）按 secondActText 文字作答；
//       toolcall=回 toolcallName 指定的工具调用（T4）；chat=普通文字 chatText
// 延迟：respondDelayMs 作用于每次响应（在响应头之前，模拟首字节前的等待）；secondActDelayMs 只作用于 two-act 的回喂轮
let mode = 'two-act';
let secondActText = 'MOCK2默认作答';
let secondActDelayMs = 0;
let firstActText = ''; // two-act 变体：首轮先吐正文增量再回工具调用（T6 正文下方状态行）
let toolcallName = 'save_note';
let chatText = 'MOCK普通回复';
let respondDelayMs = 0;
const captured = [];
const capturedAt = []; // 每个请求到达 mock 的时刻（T3：停止后旧流不得再发第二次请求）
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    let parsed = null;
    try {
      parsed = JSON.parse(body);
      captured.push(parsed);
      capturedAt.push(Date.now());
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
        if (firstActText) chunk({ choices: [{ delta: { content: firstActText } }] });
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
  /** 流式气泡的原子快照：同一次 evaluate 内读取正文区各形态与已删除的输入区提示，避免两次查询之间状态翻转。
   *  streaming=气泡是否在 DOM；tool/search=带对应 testid 的状态行文本（占位与正文下方两形态同挂，否则 null）；
   *  label=头部 .generating 文本（A 后头部无状态文字，恒为 null，仍在即违规）；
   *  placeholder=正文占位文本（有正文后为 null）；answer=正文区全文（含状态行文字，T6 判正文非空用）；
   *  composer=输入区 composer-status 文本（A 后元素已删除，恒为 null，仍在即违规）。
   *  浮窗挂在 open shadow root 下（HOST_ID 见 src/content/stamp.ts），手动穿透 */
  const snapshot = () =>
    p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const art = root?.querySelector('[data-testid=stream-answer]');
      if (!art) return { streaming: false, tool: null, search: null, label: null, placeholder: null, answer: null, composer: null };
      const text = (el, sel) => el.querySelector(sel)?.textContent?.trim() || null;
      return {
        streaming: true,
        tool: text(art, '[data-testid=stream-tool-status]'),
        search: text(art, '[data-testid=stream-search-status]'),
        label: text(art, '.generating'),
        placeholder: text(art, '[data-testid=stream-placeholder]'),
        answer: text(art, '.answer-content'),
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
    firstActText = '';
    respondDelayMs = 0;
    await clearTaskStorage(ctrl);
    await clearSessionStorage(ctrl);
    await p.getByTestId('btn-new-chat').click();
    await p.waitForTimeout(500);
  };
  const fmt = (s) => (s ? `streaming=${s.streaming} tool=${s.tool ?? '-'} label=${s.label ?? '-'} 占位=${s.placeholder ?? '-'} 正文=${s.answer ? `${s.answer.length}字` : '-'} 输入区=${s.composer ?? '-'}` : 'null');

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
    !!t1 && t1.tool === '正在提取字幕...' && t1.placeholder === null && t1.search === null && t1.label === null && t1.composer === null,
    `首次可见用时=${t1 ? `${t1.elapsedMs}ms` : '15s 内未出现'} 快照=[${fmt(t1)}] 截图后=[${fmt(t1AfterShot)}]（label/composer 须为 '-'：头部无状态文字、composer-status 已删）`,
  );

  // ---------- T2b 工具完成后、回喂轮首字前：占位回「思考中...」、工具标签卸下、头部/输入区无状态文字 ----------
  let t2bSnap = null;
  let t2bLast = null;
  const t2bSeen = await waitUntil(async () => {
    const s = await snapshot();
    t2bLast = s;
    if (s.streaming && s.tool === null && s.placeholder === '思考中...' && s.label === null && s.composer === null) {
      t2bSnap = s; // 记下满足条件的这一帧：断言与等待用同一快照
      return true;
    }
    return false;
  }, 10000, 100);
  rec.record('T2b-back-to-thinking-before-feedround', t2bSeen, `快照=[${fmt(t2bSnap ?? t2bLast)}]`);

  // ---------- T2 终答为回喂轮文字、字幕源落盘、气泡消失 ----------
  const { ai: t2Ai, s: t2S } = await waitAnswer(Q1, 30000);
  // 路 C：字幕落盘在 ps.sub.<会话id>，不再挂在会话记录上
  const t2Sub = t2S ? await ctrl.evaluate(async (id) => (await chrome.storage.local.get('ps.sub.' + id))['ps.sub.' + id] ?? null, t2S.id) : null;
  const t2Snap = await snapshot();
  const t2ToolMsg = captured.some((r) => Array.isArray(r?.messages) && r.messages.some((m) => m.role === 'tool'));
  rec.record(
    'T2-restored-after-tool',
    !!t2Ai && !t2Ai.error && (t2Ai.content ?? '').includes('MRKT2') && t2Sub?.lines === 40 && !t2Snap.streaming && t2ToolMsg,
    `final=${t2Ai ? (t2Ai.error ? `错误:${t2Ai.error}` : 'ok') : '缺失'} sub=${t2Sub ? `${t2Sub.lines}条` : '未落盘'} 回喂轮=${t2ToolMsg ? '已到' : '未到'} 气泡=${t2Snap.streaming ? '仍在' : '已消失'}`,
  );

  // ================= T3 中途停止不残留（含 C：停止后旧流不再回喂） =================
  await resetCase();
  const capturedBeforeT3 = captured.length; // mock 已收请求总数（T3 第一问前基线）
  viewMap[BV] = { title: '状态文字测试视频', cid: 611, duration: 600 };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-status-t3.json';
  subFiles = { [trackFile]: { body: makeLines(40, 5, 'T3字幕') } };
  signedDelayMs = 8000; // 足够慢：状态可见后从容点停止
  const Q3a = '这个视频讲了什么（停止测试）';
  await ask(Q3a);
  const t3Seen = await waitToolStatus(15000);
  const t3StopAt = Date.now();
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
  const t3Thinking = t3Live.filter((s) => s.placeholder === '思考中...');
  rec.record(
    'T3-stop-no-residue',
    !!t3Seen &&
      t3Seen.tool === '正在提取字幕...' &&
      t3Gone &&
      !t3AfterStop.streaming &&
      t3StoppedMsg?.role === 'assistant' &&
      t3StoppedMsg?.incomplete === 'stopped' &&
      t3Live.length > 0 &&
      t3Live.every((s) => s.tool === null && s.search === null) &&
      t3Thinking.length > 0 &&
      t3Thinking.every((s) => s.label === null && s.composer === null) &&
      !!t3Ai &&
      !t3Ai.error &&
      (t3Ai.content ?? '').includes('MRKT3'),
    `状态可见=${t3Seen ? `${t3Seen.elapsedMs}ms/${t3Seen.tool}` : '未出现'} 停止后气泡=${t3Gone ? '已消失' : '仍在'} 停止消息=${t3StoppedMsg?.incomplete ?? `role=${t3StoppedMsg?.role}`} ` +
      `第二问采样=${t3Live.length}次（流式中） 工具标签出现=${t3Live.filter((s) => s.tool !== null).length}次（须0） 思考中=${t3Thinking.length}次 头部/输入区状态文字=${[...new Set(t3Thinking.map((s) => `${s.label ?? ''}/${s.composer ?? ''}`))].join('/') || '无'} final=${t3Ai ? (t3Ai.error ? `错误:${t3Ai.error}` : 'ok') : '缺失'}`,
  );

  // 等 T3 被停止的旧流在后台安静下来，再断言「停止后 mock 不再收到该流的第二次请求」（C）：
  // 停止只中止模型流，正在执行的工具不取消（8s 延迟到点）——先等在途签名请求返回（此后旧流若按旧
  // 行为本会立刻发起回喂请求，构成可观测的反事实窗口），再留 1s 静默确认。C 改动后旧流不再回喂，
  // 原先「等 12s+1.5s 全量窗口」的等待不再必要，此处缩短为「在途跑完 + 1s 静默」
  respondDelayMs = 0;
  await waitUntil(() => delayedInflight === 0, 12000, 100);
  for (let quiet = Date.now(), last = captured.length; Date.now() - quiet < 1000; await sleep(100)) {
    if (captured.length !== last) {
      last = captured.length;
      quiet = Date.now();
    }
  }
  {
    const afterStopIdx = capturedAt.map((ts, i) => ({ ts, i })).filter((e) => e.ts > t3StopAt);
    const afterStopBodies = afterStopIdx.map((e) => captured[e.i]);
    const onlyQ3b =
      afterStopBodies.length === 1 &&
      (afterStopBodies[0]?.messages ?? []).some((m) => m.role === 'user' && (m.content ?? '').includes(Q3b));
    rec.record(
      'T3-stop-no-second-request',
      captured.length === capturedBeforeT3 + 2 && onlyQ3b,
      `停止前请求总数=${capturedBeforeT3} 终态总数=${captured.length}（应为 +2：T3a 首轮 + T3b，旧流无回喂） ` +
        `停止后新请求=${afterStopBodies.length}（应为1：仅第二问） 时间戳=[${afterStopIdx.map((e) => new Date(e.ts).toISOString().slice(11, 23)).join(', ')}]`,
    );
  }

  // ================= T4 终态工具不残留 =================
  await resetCase();
  mode = 'toolcall';
  toolcallName = 'save_note'; // 新会话无卡片 → 立即回执收尾（无回喂轮）
  const Q4 = '把刚才的笔记存到库里';
  await ask(Q4);
  const { ai: t4Ai } = await waitAnswer(Q4, 15000);
  const t4Snap = await snapshot();
  rec.record(
    'T4-terminal-tool-no-residue',
    !!t4Ai && !t4Ai.error && (t4Ai.content ?? '').includes('还没有可存入的笔记卡片') && !t4Snap.streaming && t4Snap.tool === null,
    `final=${t4Ai ? (t4Ai.error ? `错误:${t4Ai.error}` : `「${(t4Ai.content ?? '').slice(0, 24)}」`) : '缺失'} 气泡=${t4Snap.streaming ? '仍在' : '已消失'} 工具标签=${t4Snap.tool ?? '不存在'}`,
  );
  await shot(p, 'tool-status-final.png');

  // ================= T6 正文下方状态行（四态③，A 新增能力：正文一出字状态不再被盖掉） =================
  await resetCase();
  viewMap[BV] = { title: '状态文字测试视频', cid: 611, duration: 600 };
  signedBehavior = 'track';
  trackFile = 'https://cc.hdslb.com/qa-status-t6.json';
  subFiles = { [trackFile]: { body: makeLines(40, 5, 'T6字幕') } };
  signedDelayMs = 1500; // 工具执行 1.5s：给「正文 + 下方状态行」同屏留窗
  firstActText = 'T6首轮先出一段正文，随后进入工具调用。'; // 首轮先吐正文增量再回 import_subtitle（流以 finish_reason='tool_calls' 结尾）
  secondActText = 'T6模型作答：字幕已通读。MRKT6';
  secondActDelayMs = 1200; // 回喂轮首字前留窗：断言状态行已移除、占位回「思考中…」
  const Q6 = '再总结一下这个视频讲了什么（正文下方状态行）';
  await ask(Q6);
  // 四态③：正文非空（placeholder 卸下）且 stream-tool-status 出现在正文下方
  let t6Body = null;
  const t6BodySeen = await waitUntil(async () => {
    const s = await snapshot();
    if (s.streaming && s.placeholder === null && s.tool !== null && s.answer && !s.answer.includes('思考中')) {
      t6Body = s;
      return true;
    }
    return false;
  }, 15000, 100);
  // 状态结束（工具完成 → stream.reset）：正文清空回占位、状态行移除（四态①）
  let t6Reset = null;
  const t6ResetSeen = t6BodySeen
    ? await waitUntil(async () => {
        const s = await snapshot();
        if (s.streaming && s.tool === null && s.placeholder === '思考中...') {
          t6Reset = s;
          return true;
        }
        return false;
      }, 15000, 100)
    : false;
  const { ai: t6Ai } = await waitAnswer(Q6, 30000);
  const t6Snap = await snapshot();
  rec.record(
    'T6-status-row-below-body',
    t6BodySeen &&
      !!t6Body &&
      (t6Body.tool ?? '').startsWith('正在提取字幕') &&
      t6Body.label === null &&
      t6Body.composer === null &&
      t6ResetSeen &&
      !!t6Ai &&
      !t6Ai.error &&
      (t6Ai.content ?? '').includes('MRKT6') &&
      !t6Snap.streaming,
    `正文+状态行=${t6BodySeen ? `可见[${fmt(t6Body)}]` : '15s 内未出现'} 状态行文本=${t6Body?.tool ?? '-'}（头部/输入区须为'-'） ` +
      `状态行移除(占位回思考中)=${t6ResetSeen ? '已确认' : '未观察到'} final=${t6Ai ? (t6Ai.error ? `错误:${t6Ai.error}` : 'ok') : '缺失'} 气泡=${t6Snap.streaming ? '仍在' : '已消失'}`,
  );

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
