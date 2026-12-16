// 意图层验证（1d D4 重构后：动作识别全部走模型通道流式 tools；正则只剩写入/放弃短口令）。
//  F1. 模型通道-转笔记：B 站 mock 页输入「帮我把这个视频转成笔记」→ mock toolcall convert → 回执 + 任务入队
//      + 任务 Tab 行存在、对话流无运行中卡片（R4）；D11：入队标题剥掉 `_哔哩哔哩_bilibili` 站点后缀
//  F2. 防误伤：「视频第三分钟讲了什么？」走正常聊天（mock LLM 回复）且无新任务
//  F3. 模型通道-引入字幕：mock toolcall import_subtitle + mock B站 view/player/字幕文件 API →
//      工具回执（0.5.0 起字幕全文经 role:'tool' 回执送达，不再有「字幕已引入」旧文案）+ 会话 subtitleSource
//  F4. 写入短口令：种 review 任务 → 输入「存进去」→ 任务 done + notePath 落盘（REST 离线则断言 failed + 回执文字）
//  F7. 放宽写入（R6）：种 review 任务 → 输入「存入笔记」→ 走写入（done/failed）且任务总数不变（无误建归档任务）
//  F8. 写入防误伤：有就绪任务时，疑问句「怎么保存网页」不得触发写入（走普通聊天）
//  F11. 模型通道-存草稿（D4 新增）：种 review 任务 → mock toolcall save_note_draft（输入「将笔记存入到笔记库里」）
//      → 任务 done 且任务总数不变（在线）/ failed（离线降级）
//  F12. 疑问句零工具（D4 新增）：「这个视频的字幕说了什么？」→ 正常聊天回复、零工具调用、任务数不变
//  F13. 工具结果回喂（1e E5 agent loop）：mock 第一轮返回 import_subtitle toolcall、第二轮（请求含 tool 消息）
//      返回文字总结 → 断言最终 assistant 消息是总结文字（非回执）、回喂轮 tool 消息含字幕原文、
//      system 含字幕资料目录条目（0.5.0 起不再注入字幕引用块）、会话落盘 subtitleSource
//  F17. refresh_page 页面重看（Phase2 新工具）：mock 第一轮 toolcall refresh_page、第二轮文字作答；
//      本地 127.0.0.1 假页正文可控——提问后（首轮请求已到 mock 的 900ms 延迟窗口内）向页面 DOM
//      追加新段落 → 断言回喂轮 role:'tool' 回执含重扫标记与新段落全文（0.5.0 起重扫快照经 tool
//      回执送达，不再有 system「（刚重新扫描）」引用块；首轮请求与回喂轮 system 均不含新段落，
//      证明 content script 真收到 page.recapture 并现场重抓）、最终消息是第二轮文字（非回执）、
//      会话恰 user+assistant 两条无脏消息
//  F18. 空返守卫：mock 只吐 reasoning_content、零正文、无 finish_reason 直接掐流（复现 glm 思考
//      失控被服务端切断）→ F18a 第二次请求自动重试后正常作答（请求数恰 2、会话无空 assistant 消息）；
//      F18b 每次都掐断 → 重试一次后落明确错误消息「模型未返回内容（已自动重试一次）」（不静默空白）
//  F14. 模型通道-回复直接存笔记（1f F3 新工具 save_note_from_reply）：mock toolcall → 任务记录 done+notePath、
//      vault 落盘含回复正文与 frontmatter、消息 archived.notePath 回填、回执含「已存入」、done 定格卡出现
//  F15. 剥重复 H1（1f F8）：种 review 任务正文首行「# 标题（全半角差异）」与任务标题归一化相等 →
//      写入后 vault 内只保留 composeNote 生成的唯一一条 H1
//  F16. 连字符后缀剥离 + 前缀剥重（1g G3）：种「标题-UP-稍后再看-哔哩哔哩视频」形态任务、
//      正文首行 H1 为干净标题（归一化构成前缀而非全等）→ 落盘仅 1 条 H1、frontmatter title
//      已剥后缀（覆盖 cleanBiliTitle 连字符形态 + stripDuplicateH1 前缀规则 + 写入前终局净化）
//  F2b. 空草稿守卫（1f F2）：种 review 任务但 noteBody 为空 → save_note_draft 回执「当前没有内容就绪的
//      笔记草稿」且任务不被置 failed
//  F5. 模型通道-转写工具注册：mock 请求 tools 含五件套（convert/save_draft/import_subtitle/save_from_reply/refresh_page）、
//      不含 archive_last_reply（已删）；system 提示词含「不使用任何 emoji」约束（1f F1）
//  F6. 停止：种子任务带字幕直入转写（mock LLM 慢流不结束）→ 任务 Tab 行内「停止」→ cancelled、无残留 writing
// 全程 mock LLM（本地 SSE）+ mock B站 API（context 级 route，已验证可拦截扩展 SW fetch），不读取真实 key。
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
  writeTaskRecord,
  writeSessionRecord,
  readTasksMap,
  readSessionsMap,
  VAULT,
  QA_DIR,
  readRestPort,
  readRestApiKey,
  seedLlmProfile,
} from './lib.mjs';

const rec = makeRecorder('intent-layer');

// ---------- 本地 mock LLM（OpenAI 兼容 SSE；127.0.0.1 在 host_permissions 内） ----------
// 模式：chat=普通文字回复；toolcall=返回 tool_calls 增量片段（工具名可指定）；
//       agent-sub=E5 工具回喂两幕剧（首轮 toolcall import_subtitle，回喂轮文字总结）；
//       agent-refresh=F17 两幕剧（首轮 toolcall refresh_page——先等 f17FirstSeen 再延迟 900ms，
//       给测试留窗口在提问后改写页面 DOM；回喂轮文字作答）；
//       slow=转写慢流（保持连接不结束）
let mode = 'chat';
let toolName = 'convert_video_to_note';
let toolArgs = '{}';
// F17：首轮请求已到达 mock（此刻提问快照必然已采集完毕，改 DOM 只影响 refresh 重抓）
let f17FirstSeen = false;
// F18a：empty-retry 模式的请求计数（奇数次掐断、偶数次正常作答）
let emptyRetrySeen = 0;
const slowConns = [];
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
    if (mode === 'toolcall') {
      // glm 流式 tools：tool_calls 按 index 增量（name 一次给全、arguments 分片）
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_qa', type: 'function', function: { name: toolName, arguments: '' } }] } }] });
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: toolArgs } }] } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else if (mode === 'agent-sub') {
      // E5 两幕剧：请求里出现 role:'tool'（SW 回喂的工具结果）→ 文字总结；否则 → import_subtitle 工具调用
      const hasToolMsg = (parsed?.messages ?? []).some((m) => m.role === 'tool');
      if (hasToolMsg) {
        chunk({ choices: [{ delta: { content: 'F13总结：视频围绕智能体循环讲了三个要点，字幕已通读。MRK13' } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      } else {
        chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_f13', type: 'function', function: { name: 'import_subtitle', arguments: '' } }] } }] });
        chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      }
    } else if (mode === 'agent-refresh') {
      // F17 两幕剧：回喂轮（请求含 role:'tool'）→ 文字作答；首轮 → 置位 f17FirstSeen 后延迟
      // 900ms 再给 refresh_page toolcall——提问快照在此之前已采集（chat.start 先于 fetch），
      // 测试趁窗口向页面 DOM 追加新段落，重抓结果与新快照形成对照
      const hasToolMsg = (parsed?.messages ?? []).some((m) => m.role === 'tool');
      if (hasToolMsg) {
        chunk({ choices: [{ delta: { content: 'F17重扫作答：已重新读取页面最新内容，其中第二段是提问后才出现的更新。MRK17' } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      } else {
        f17FirstSeen = true;
        setTimeout(() => {
          chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_f17', type: 'function', function: { name: 'refresh_page', arguments: '' } }] } }] });
          chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] });
          chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
          res.write('data: [DONE]\n\n');
          res.end();
        }, 900);
        return;
      }
    } else if (mode === 'slow') {
      chunk({ choices: [{ delta: { content: 'F6部分正文-' } }] });
      slowConns.push(res); // 不写 [DONE]、不 end：模拟长时间转写，直到测试停止或连接被 abort
      return;
    } else if (mode === 'empty-retry') {
      // F18a 空返两幕：奇数次请求只吐思考、零正文、无 finish_reason 直接掐断（复现思考失控）；
      // 偶数次请求（守卫自动重试）正常作答
      emptyRetrySeen += 1;
      if (emptyRetrySeen % 2 === 1) {
        chunk({ choices: [{ delta: { reasoning_content: 'F18a思考片段：先分析一下这个问题。' } }] });
        res.end(); // 无 [DONE]、无 finish_reason：异常终止
        return;
      }
      chunk({ choices: [{ delta: { content: 'F18a重试成功：空返自动重发后恢复正常作答。MRK18A' } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    } else if (mode === 'empty-always') {
      // F18b 双空：每次请求都思考零正文掐断 → 守卫重试一次后明确报错
      chunk({ choices: [{ delta: { reasoning_content: 'F18b思考片段。' } }] });
      res.end();
      return;
    } else {
      chunk({ choices: [{ delta: { content: '普通回复：视频第3分钟提到了Coucou。MRKF2' } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- 测试库 REST 在线预检（F4/F11 在线分支依赖；离线则记降级断言） ----------
let restOk = false;
try {
  const res = await fetch(`http://127.0.0.1:${readRestPort()}/`, {
    headers: { Authorization: `Bearer ${readRestApiKey()}` },
  });
  restOk = res.ok;
} catch { /* offline */ }
console.log(`vault REST ${readRestPort()}: ${restOk ? 'online' : 'OFFLINE（F4/F11 走离线降级断言）'}`);

const BVID = 'BV1QAINTEL01';
const BILI_URL = `https://www.bilibili.com/video/${BVID}`;

// 等待最后一条 AI 气泡包含指定子串（工具回执/流式回复通用）
async function waitLastAi(p, substr, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const txt = await p
      .locator('article.answer') // A3：正文 .answer-content / 错误 .answer-error 均在 answer 内
      .last()
      .evaluate((el) => el.textContent ?? '')
      .catch(() => '');
    if (txt.includes(substr)) return txt;
    await p.waitForTimeout(300);
  }
  return null;
}

const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---- 前置：归一化 UI、清会话/任务、指向 mock LLM 与测试库 REST（不读 .env） ----
  const orig = await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const s = cur['ps.settings'] ?? {};
    return { llmBaseUrl: s.llmBaseUrl, llmApiKey: s.llmApiKey, llmModel: s.llmModel, restPort: s.restPort, restApiKey: s.restApiKey, noteDir: s.noteDir };
  });
  await ctrl.evaluate(async ({ llmPort, key, dir, port, sptKeep }) => {
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': {
        llmBaseUrl: `http://127.0.0.1:${llmPort}`,
        llmApiKey: 'mock-key',
        llmModel: 'mock-model',
        restPort: port,
        restApiKey: key,
        noteDir: dir,
        autoExpand: false,
        previewBeforeWrite: true,
        // F19 依赖旧语义：面板经 storage 事件跟随其他上下文写入的全局 activeSessionId 切会话——
        // 会话绑定标签页默认开（c601c12）后该分支降级为保持本页会话 → 显式关闭维持原语义；
        // PS_SPT_KEEP=1 可复现新默认下的失败形态
        sessionPerTab: sptKeep ? true : false,
      },
    });
  }, { llmPort: mockPort, key: readRestApiKey(), dir: QA_DIR, port: readRestPort(), sptKeep: process.env.PS_SPT_KEEP === '1' });

  // 多模型改造适配：生效 LLM 配置由 active 档案派生（见 lib.seedLlmProfile），旧式 ps.settings 播种会被清 key
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: 'mock-key', model: 'mock-model' });
  const restoreSettings = () =>
    ctrl.evaluate(async (o) => {
      const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({
        'ps.settings': {
          ...cur,
          llmBaseUrl: o.llmBaseUrl,
          llmApiKey: o.llmApiKey,
          llmModel: o.llmModel,
          restPort: o.restPort,
          restApiKey: o.restApiKey,
          noteDir: o.noteDir,
        },
      });
    }, orig);
  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);

  // ---- mock B站 API（context 级 route；probe-sw-route 已验证可拦截扩展 SW 的 fetch） ----
  // view 开关：false → 返回 code:-404（F1/F5 的入队任务快速失败，确定性排空串行执行器）；
  //            true  → 返回假视频信息（F3 的 import_subtitle 工具走通全链）
  let viewMock = false;
  await ctx.route('https://api.bilibili.com/x/web-interface/view*', (route) => {
    if (!viewMock) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: -404, message: 'qa view mock off' }) });
    }
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ code: 0, data: { bvid: BVID, title: '意图层测试视频', cid: 990001, duration: 600, pages: [{ page: 1, cid: 990001, duration: 600 }] } }),
    });
  });
  // nav（wbi 签名取钥）：返回有效假钥（fetchSubtitleList 构造 URL 数组时就地 await wbiSign，
  // 无钥会直接抛错绕过 player/v2 回落）→ 走 wbi/v2 签名请求，同样落在下面的 player mock 上
  await ctx.route('https://api.bilibili.com/x/web-interface/nav', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        code: 0,
        data: {
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/aaaabbbbccccddddeeeeffff00001111.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/22223333444455556666777788889999.png',
          },
        },
      }),
    }),
  );
  // player 字幕列表（覆盖 /x/player/v2 与 /x/player/wbi/v2）
  await ctx.route('https://api.bilibili.com/x/player/**', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        code: 0,
        data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文（自动生成）', subtitle_url: 'https://cc.hdslb.com/qa-intent-sub.json', ai_type: 0 }] } },
      }),
    }),
  );
  // 字幕文件本体（40 行；2026-11-28 下界适配：原 30 行末行 150s=25% < 600×30% 会被新覆盖率下界误杀）
  await ctx.route('https://cc.hdslb.com/qa-intent-sub.json', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ body: Array.from({ length: 40 }, (_, i) => ({ from: i * 5, to: i * 5 + 5, content: `F3字幕第${i + 1}行` })) }),
    }),
  );

  // ---- 本地假 B 站观看页（标题带站点后缀：D11 净化断言依据） ----
  await ctx.route(`${BILI_URL}*`, (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><title>意图层测试视频_哔哩哔哩_bilibili</title></head>
<body><h1>fake bili page</h1><video src="/x.mp4"></video></body></html>`,
    }),
  );

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(BILI_URL, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  const ask = async (q) => {
    await p.locator('[data-testid=ps-composer]').fill(q);
    await p.getByTestId('btn-send').click();
  };

  // ---------- F1. 模型通道-转笔记（toolcall convert）+ D11 标题净化 ----------
  mode = 'toolcall';
  toolName = 'convert_video_to_note';
  await ask('帮我把这个视频转成笔记');
  const f1Reply = await waitLastAi(p, '已开始转写《意图层测试视频》');
  await p.waitForTimeout(600); // 等任务记录经 storage 事件回流
  const f1Tasks = await readTasksMap(ctrl);
  const f1Bili = Object.values(f1Tasks).filter((t) => (t.kind ?? 'bili') === 'bili');
  const f1Title = f1Bili[0]?.title ?? '';
  const f1TitleClean = f1Title === '意图层测试视频'; // D11：站点后缀必须剥净
  const f1Steps = f1Bili[0]?.steps?.some((s) => s.event === '入队') ?? false;
  // R4 Muse 式：运行中任务不在对话流渲染卡片（感知走任务 Tab 徽标/行 + AI 回执）；
  // 若管线极快到达 review/failed 属就绪卡（data-status 非运行态），不算失败
  const f1ChatRunningCards = await p.getByTestId('task-card').evaluateAll(
    (els) =>
      els.filter((el) =>
        ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'].includes(el.dataset.status),
      ).length,
  );
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-tasks').click();
  await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
  let f1Rows = 0;
  for (let i = 0; i < 20 && f1Rows === 0; i++) {
    await p.waitForTimeout(300);
    f1Rows = await p.locator('[data-testid="ps-tasks-layer"] [data-testid="task-card"]').count();
  }
  await p.locator('[data-testid="ps-tasks-layer"] .layer-top .icon-button').click(); // 返回主界面
  rec.record('F1-model-convert', !!f1Reply && f1Bili.length === 1 && f1Rows >= 1 && f1ChatRunningCards === 0 && f1TitleClean,
    `reply=${f1Reply ? 'ok' : '缺失'} tasks(bili)=${f1Bili.length} taskRow=${f1Rows} chatRunningCard=${f1ChatRunningCards} title="${f1Title}" 入队step=${f1Steps}`);
  await shot(p, 'intent-layer-01-convert.png');
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(500);

  // ---------- F2. 防误伤（疑问句走普通聊天，零任务） ----------
  mode = 'chat';
  await ask('视频第三分钟讲了什么？');
  const f2Reply = await waitLastAi(p, 'MRKF2');
  await p.waitForTimeout(800);
  const f2Tasks = await readTasksMap(ctrl);
  const f2Cards = await p.getByTestId('task-card').count();
  rec.record('F2-no-false-positive', !!f2Reply && Object.keys(f2Tasks).length === 0 && f2Cards === 0,
    `reply=${f2Reply ? 'ok' : '缺失'} tasks=${Object.keys(f2Tasks).length} cards=${f2Cards}`);

  // ---------- F3. 模型通道-引入字幕（toolcall import_subtitle + mock B站 API） ----------
  // 0.5.0（fe36a5a）起回执改由工具结果送达：字幕全文经 role:'tool' 回执（presentSourceResult，
  // 「【视频字幕｜…】本批提供 N / M 条…」+ 原文），不再有「字幕已引入（N 条）」旧文案；
  // mode='toolcall' 每轮都回 toolcall → agent loop 对数据类工具放宽到 4 轮（chat.ts DATA_TOOLS），
  // 最终气泡 = 最后一轮回执（缓存命中后仍全量回读）。
  viewMock = true;
  mode = 'toolcall';
  toolName = 'import_subtitle';
  await ask('把这个视频的字幕引入进来');
  const f3Reply = await waitLastAi(p, '本批提供 40 / 40 条');
  // 路 C：字幕在独立键 ps.sub.<会话id>，不再挂在会话记录上
  const f3Sub = await ctrl.evaluate(async (bv) => {
    const all = await chrome.storage.local.get(null);
    for (const k of Object.keys(all)) {
      if (!k.startsWith('ps.sub.')) continue;
      const sub = all[k];
      if (sub?.lines === 40 && sub?.bvid === bv) return sub;
    }
    return null;
  }, BVID);
  rec.record('F3-model-subtitle', !!f3Reply && !!f3Sub && f3Sub.lines === 40 && f3Sub.bvid === BVID,
    `reply=${f3Reply ? 'ok' : '缺失'} subtitle=${f3Sub ? `${f3Sub.lines}条/${f3Sub.lang}` : '未落盘'}`);
  await shot(p, 'intent-layer-03-subtitle.png');
  viewMock = false;

  /** 辅助：向当前活跃会话注入一张笔记卡片（测试统一卡片快速通道 / save_note / 剥重） */
  async function seedNoteCardInActive(note, mid = 'm_qa_card_' + Date.now()) {
    const sid = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId']);
    const cur = (await readSessionsMap(ctrl))[sid];
    if (!cur) throw new Error('active session missing');
    cur.messages.push({ role: 'assistant', content: '', ts: Date.now(), mid, note });
    cur.updatedAt = Date.now();
    await writeSessionRecord(ctrl, cur);
    await p.waitForTimeout(500);
    return { sid, mid };
  }

  // ---------- F4. 存入短句走模型通道（0.3.4 移除前端正则拦截：发「存进去」走模型调 save_note） ----------
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);
  const f4Seed = await seedNoteCardInActive({
    title: '意图层写入测试',
    body: 'QA-INTENT-WRITE 写入指令测试正文。',
    sourceUrl: 'https://example.com/qa-intent',
    sourceType: 'web',
    status: 'draft',
  }, 'm_qa_f4');
  mode = 'toolcall';
  toolName = 'save_note';
  toolArgs = '{}';
  const f4Cap0 = captured.length;
  await ask('存进去');
  if (restOk) {
    const f4Reply = await waitLastAi(p, '已存入 Obsidian：', 30000);
    await p.waitForTimeout(500);
    const f4Reqs = captured.length - f4Cap0;
    const f4Tools = (captured[f4Cap0]?.tools ?? []).map((t) => t?.function?.name);
    const f4Sess = (await readSessionsMap(ctrl))[f4Seed.sid];
    const f4Card = f4Sess?.messages?.find((m) => m.mid === f4Seed.mid)?.note;
    let fileOk = false;
    if (f4Card?.notePath) {
      try {
        fileOk = fs.readFileSync(path.join(VAULT, f4Card.notePath), 'utf8').includes('QA-INTENT-WRITE');
      } catch { /* 文件不存在 */ }
    }
    rec.record('F4-write-command', !!f4Reply && f4Reqs === 1 && f4Tools.includes('save_note') && f4Card?.status === 'saved' && fileOk,
      `reqs=${f4Reqs} hasSaveTool=${f4Tools.includes('save_note')} reply=${f4Reply?.slice(0, 40) ?? '缺失'} status=${f4Card?.status} notePath=${f4Card?.notePath ?? ''} file=${fileOk}`);
  } else {
    const f4Reply = await waitLastAi(p, '无法连接 Obsidian', 30000);
    const f4Reqs = captured.length - f4Cap0;
    rec.record('F4-write-command', !!f4Reply && f4Reqs === 1 && !/failed to fetch/i.test(f4Reply ?? ''),
      `SKIP(在线核验)：REST 离线，走模型通道降级断言 reqs=${f4Reqs} reply=${f4Reply?.slice(0, 40) ?? '缺失'}`);
  }

  // ---------- F7. 存入短句「存入笔记」（0.3.4 统一走模型 save_note，无前端正则拦截，不新建多余任务） ----------
  const f7Seed = await seedNoteCardInActive({
    title: '意图层存入笔记测试',
    body: 'QA-INTENT-F7 放宽写入测试正文。',
    sourceUrl: 'https://example.com/qa-intent-f7',
    sourceType: 'web',
    status: 'draft',
  }, 'm_qa_f7');
  mode = 'toolcall';
  toolName = 'save_note';
  toolArgs = '{}';
  const f7Cap0 = captured.length;
  const f7Count0 = Object.keys(await readTasksMap(ctrl)).length;
  await ask('存入笔记');
  const f7Reply = await waitLastAi(p, restOk ? '已存入 Obsidian：' : '无法连接 Obsidian', 30000);
  await p.waitForTimeout(400);
  const f7Reqs = captured.length - f7Cap0;
  const f7Count1 = Object.keys(await readTasksMap(ctrl)).length;
  const f7Card = (await readSessionsMap(ctrl))[f7Seed.sid]?.messages?.find((m) => m.mid === f7Seed.mid)?.note;
  rec.record('F7-model-save-note-no-archive', !!f7Reply && f7Reqs === 1 && f7Count1 === f7Count0 && (restOk ? f7Card?.status === 'saved' : true),
    `reqs=${f7Reqs} count=${f7Count0}→${f7Count1} cardStatus=${f7Card?.status} rest=${restOk ? 'online' : 'offline降级'}`);

  // ---------- F8. 防误伤：有待存卡片与其他会话待处理任务时，「怎么保存网页」「不要了」均走模型通道、不触发写入且不误杀跨会话任务 ----------
  mode = 'chat';
  const f8Seed = await seedNoteCardInActive({
    title: '意图层防误伤测试',
    body: 'QA-INTENT-F8 防误伤测试正文。',
    sourceUrl: 'https://example.com/qa-intent-f8',
    sourceType: 'web',
    status: 'draft',
  }, 'm_qa_f8');
  const F8_OTHER_TASK = 't_qa_f8_other_session';
  await writeTaskRecord(ctrl, {
    id: F8_OTHER_TASK,
    kind: 'bili',
    bvid: 'BV1F8OTHER01',
    page: 1,
    title: 'F8其他会话待处理任务',
    status: 'review',
    createdAt: Date.now() - 2000,
    updatedAt: Date.now() - 1000,
    attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1F8OTHER01',
    sessionId: 's_other_session_f8',
    noteTitle: 'F8其他会话待处理任务',
    noteBody: '其他会话待处理任务正文',
    steps: [{ at: Date.now() - 2000, event: '入队', detail: '其他会话任务' }],
  });
  const f8Cap0 = captured.length;
  const f8Ans0 = await p.locator('article.answer').count();
  await ask('怎么保存网页');
  await p.waitForFunction((n) => (document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelectorAll('article.answer').length ?? 0) > n, f8Ans0, { timeout: 10000 });
  const f8Reply1 = await waitLastAi(p, '普通回复：', 15000);
  await p.waitForTimeout(300);
  const f8Ans1 = await p.locator('article.answer').count();
  await ask('不要了');
  await p.waitForFunction((n) => (document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelectorAll('article.answer').length ?? 0) > n, f8Ans1, { timeout: 10000 });
  const f8Reply2 = await waitLastAi(p, '普通回复：', 15000);
  await p.waitForTimeout(500);
  const f8Reqs = captured.length - f8Cap0;
  const f8Card = (await readSessionsMap(ctrl))[f8Seed.sid]?.messages?.find((m) => m.mid === f8Seed.mid)?.note;
  const f8OtherTask = (await readTasksMap(ctrl))[F8_OTHER_TASK];
  rec.record('F8-write-and-discard-no-misfire',
    !!f8Reply1 && !!f8Reply2 && f8Reqs === 2 && f8Card?.status === 'draft' && f8OtherTask?.status === 'review',
    `reqs=${f8Reqs} reply1=${f8Reply1 ? 'chat' : '缺失'} reply2=${f8Reply2 ? 'chat' : '缺失'} cardStatus=${f8Card?.status} otherTask=${f8OtherTask?.status}`);
  await clearTaskStorage(ctrl);

  // ---------- F11. 模型通道-存笔记（save_note 新工具） ----------
  const f11Seed = await seedNoteCardInActive({
    title: '意图层模型存入测试',
    body: 'QA-INTENT-F11 模型存入测试正文。',
    sourceUrl: 'https://example.com/qa-intent-f11',
    sourceType: 'web',
    status: 'draft',
  }, 'm_qa_f11');
  mode = 'toolcall';
  toolName = 'save_note';
  toolArgs = '{}';
  await ask('将笔记存入到笔记库里'); // 不命中短口令 → 走模型通道 save_note
  const f11Reply = await waitLastAi(p, restOk ? '已存入 Obsidian：' : '无法连接 Obsidian', 30000);
  await p.waitForTimeout(400);
  const f11Card = (await readSessionsMap(ctrl))[f11Seed.sid]?.messages?.find((m) => m.mid === f11Seed.mid)?.note;
  rec.record('F11-save-note-tool',
    !!f11Reply && (restOk ? f11Card?.status === 'saved' && !!f11Card?.notePath : f11Card?.status === 'draft'),
    `reply=${f11Reply?.slice(0, 40) ?? '缺失'} cardStatus=${f11Card?.status} rest=${restOk ? 'online' : 'offline降级'}`);
  mode = 'chat';
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);

  // ---------- F12. 疑问句零工具（D4：拿不准按提问回答） ----------
  const f12Count0 = Object.keys(await readTasksMap(ctrl)).length;
  await ask('这个视频的字幕说了什么？');
  const f12Reply = await waitLastAi(p, '普通回复：', 15000);
  await p.waitForTimeout(600);
  const f12Count1 = Object.keys(await readTasksMap(ctrl)).length;
  const f12NoTool = !!f12Reply && !/已存入|已开始转写|字幕已引入/.test(f12Reply ?? '') && f12Count1 === f12Count0;
  rec.record('F12-question-no-tool', f12NoTool,
    `reply=${f12Reply ? 'chat' : '缺失'} count=${f12Count0}→${f12Count1} text=${(f12Reply ?? '').slice(0, 24)}`);

  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);

  // ---------- F13. 工具结果回喂（1e E5 agent loop） ----------
  // mock 两幕剧：第一轮 toolcall import_subtitle → SW 执行（mock B站 API）→ 把工具结果作为
  // tool 消息回喂 → 第二轮（请求含 role:'tool'）返回文字总结。断言（0.5.0 载体适配，fe36a5a）：
  //  a) 最终 assistant 消息 = 总结文字（非「字幕已引入」回执）；
  //  b) 回喂轮 role:'tool' 消息含字幕原文（「本批提供 40 / 40 条」+ F3字幕第1行）——字幕进模型
  //     上下文的载体从 system 引用块改为工具回执；
  //  c) 回喂轮 system 含字幕资料目录条目（「已缓存 40 条字幕」）且不再含字幕原文（原文只走回执）；
  //  d) 当前会话落盘 subtitleSource（40 条）。
  viewMock = true;
  mode = 'agent-sub';
  await p.getByTestId('btn-new-chat').click(); // 新会话：排除 F3 残留 subtitleSource 的干扰
  await p.waitForTimeout(700);
  const f13Cap0 = captured.length;
  await ask('总结一下这个视频讲了什么');
  const f13Reply = await waitLastAi(p, 'MRK13', 25000);
  const f13Reqs = captured.slice(f13Cap0).filter((r) => Array.isArray(r?.messages));
  const f13R2 = f13Reqs.find((r) => (r.messages ?? []).some((m) => m.role === 'tool'));
  const f13Tool = (f13R2?.messages ?? []).find((m) => m.role === 'tool')?.content ?? '';
  const f13Sys = f13R2?.messages?.[0]?.content ?? '';
  const f13ToolHasSub = f13Tool.includes('本批提供 40 / 40 条') && f13Tool.includes('F3字幕第1行');
  const f13SysHasCatalog = f13Sys.includes('已缓存 40 条字幕') && f13Sys.includes(BVID);
  const f13SysNoRaw = !f13Sys.includes('F3字幕第1行'); // 反向：system 不再注入字幕原文
  const f13FinalIsAnswer = !!f13Reply && !/字幕已引入|已开始转写|已存入/.test(f13Reply);
  const f13Sid = await ctrl.evaluate(async () =>
    (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'],
  );
  const f13Sub = f13Sid ? await ctrl.evaluate(async (id) => {
    const sub = (await chrome.storage.local.get('ps.sub.' + id))['ps.sub.' + id];
    if (sub) return sub;
    const rec = (await chrome.storage.local.get('ps.s.' + id))['ps.s.' + id];
    return rec?.subtitleSource ?? null; // 未搬家的旧会话回落内联字段
  }, f13Sid) : null;
  rec.record('F13-tool-result-feed',
    f13FinalIsAnswer && !!f13R2 && f13ToolHasSub && f13SysHasCatalog && f13SysNoRaw && !!f13Sub && f13Sub.lines === 40,
    `final=${f13Reply ? 'answer' : '缺失'} round2=${f13R2 ? '有tool轮' : '无'} toolHasSub=${f13ToolHasSub} sysHasCatalog=${f13SysHasCatalog} sysNoRaw=${f13SysNoRaw} sub=${f13Sub ? `${f13Sub.lines}条` : '未落盘'}`);
  await shot(p, 'intent-layer-07-agent-feed.png');
  viewMock = false;
  mode = 'chat';
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);

  // ---------- F14(适配). 模型通道-产出内嵌笔记卡片（present_note_draft 新工具） ----------
  {
    const f14Sid = await ctrl.evaluate(async () =>
      (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'],
    );
    mode = 'toolcall';
    toolName = 'present_note_draft';
    toolArgs = JSON.stringify({ title: '意图层测试视频', body: '## 要点\n\nF13总结与 MRK13 整理卡片正文。' });
    await ask('把这份总结整理成笔记卡片');
    await p.getByTestId('note-card').last().waitFor({ timeout: 20000 });
    await p.waitForTimeout(400);
    const f14Sess = f14Sid ? (await readSessionsMap(ctrl))[f14Sid] : null;
    const f14Msg = [...(f14Sess?.messages ?? [])].reverse().find((m) => !!m.note);
    const f14Ok = !!f14Msg && f14Msg.content === '' && f14Msg.note?.title === '意图层测试视频' && f14Msg.note?.body?.includes('MRK13') && f14Msg.note?.status === 'draft';
    rec.record('F14-present-note-draft-card', f14Ok,
      `title=${f14Msg?.note?.title ?? '无'} contentLen=${f14Msg?.content?.length ?? -1} status=${f14Msg?.note?.status}`);
    await shot(p, 'intent-layer-08-present-note-draft.png');
    mode = 'chat';
    toolArgs = '{}';
  }

  // ---------- F15. 剥重复 H1：卡片正文首行「# 标题（全半角差异）」与标题归一化相等 → 写入只留一条 H1 ----------
  if (!restOk) {
    rec.record('F15-strip-dup-h1', true, 'SKIP：测试库 REST 离线');
  } else {
    const f15Seed = await seedNoteCardInActive({
      title: 'F8剥重复标题测试',
      body: '# F8 剥重复标题测试！\n\nF15 正文要点。',
      sourceUrl: 'https://example.com/qa-intent-f15',
      sourceType: 'web',
      status: 'draft',
    }, 'm_qa_f15');
    mode = 'toolcall';
    toolName = 'save_note';
    toolArgs = '{}';
    await ask('存进去');
    await waitLastAi(p, '已存入 Obsidian：', 30000);
    mode = 'chat';
    await p.waitForTimeout(400);
    const f15Card = (await readSessionsMap(ctrl))[f15Seed.sid]?.messages?.find((m) => m.mid === f15Seed.mid)?.note;
    let f15H1Count = -1;
    let f15BodyKept = false;
    if (f15Card?.notePath) {
      try {
        const md = fs.readFileSync(path.join(VAULT, f15Card.notePath), 'utf8');
        f15H1Count = (md.match(/^# /gm) ?? []).length;
        f15BodyKept = md.includes('F15 正文要点。') && !md.includes('# F8 剥重复标题测试！');
      } catch { /* 文件不存在 */ }
    }
    rec.record('F15-strip-dup-h1',
      f15Card?.status === 'saved' && f15H1Count === 1 && f15BodyKept,
      `status=${f15Card?.status} h1Count=${f15H1Count} bodyKept=${f15BodyKept}`);
  }

  // ---------- F16. 连字符后缀剥离 + 前缀剥重：稍后再看形态标题落盘单 H1、frontmatter 已剥 ----------
  if (!restOk) {
    rec.record('F16-hyphen-suffix-strip', true, 'SKIP：测试库 REST 离线');
  } else {
    const F16_TITLE = 'G3连字符后缀剥离测试';
    const f16Seed = await seedNoteCardInActive({
      title: `${F16_TITLE}-Yzti-稍后再看-哔哩哔哩视频`,
      body: `# ${F16_TITLE}（实测）\n\nF16 正文要点。`,
      sourceUrl: 'https://www.bilibili.com/list/watchlater',
      sourceType: 'bilibili',
      status: 'draft',
    }, 'm_qa_f16');
    mode = 'toolcall';
    toolName = 'save_note';
    toolArgs = '{}';
    await ask('存进去');
    await waitLastAi(p, '已存入 Obsidian：', 30000);
    mode = 'chat';
    await p.waitForTimeout(400);
    const f16Card = (await readSessionsMap(ctrl))[f16Seed.sid]?.messages?.find((m) => m.mid === f16Seed.mid)?.note;
    let f16H1Count = -1;
    let f16FmClean = false;
    let f16NoDup = false;
    let f16PathClean = false;
    if (f16Card?.notePath) {
      try {
        const md = fs.readFileSync(path.join(VAULT, f16Card.notePath), 'utf8');
        f16H1Count = (md.match(/^# /gm) ?? []).length;
        f16FmClean = md.includes(`title: "${F16_TITLE}"`);
        f16NoDup = !md.includes(`# ${F16_TITLE}（实测）`);
        f16PathClean = !/稍后再看|Yzti|哔哩哔哩/.test(f16Card.notePath);
      } catch { /* 文件不存在 */ }
    }
    rec.record('F16-hyphen-suffix-strip',
      f16Card?.status === 'saved' && f16H1Count === 1 && f16FmClean && f16NoDup && f16PathClean,
      `status=${f16Card?.status} h1=${f16H1Count} fmClean=${f16FmClean} noDup=${f16NoDup} pathClean=${f16PathClean}`);
  }

  // ---------- F2b(适配). 空参守卫：present_note_draft 缺正文返回明确失败回执，不生成残卡 ----------
  {
    mode = 'toolcall';
    toolName = 'present_note_draft';
    toolArgs = JSON.stringify({ title: '空正文卡片', body: '' });
    await ask('生成一份空卡片');
    const f2bReply = await waitLastAi(p, '缺少标题或正文内容', 20000);
    rec.record('F2b-empty-draft-guard', !!f2bReply, `reply=${f2bReply ? 'ok' : '缺失'}`);
    mode = 'chat';
    toolArgs = '{}';
  }

  // ---------- F17. refresh_page 页面重看（Phase2：工具重抓现场快照 → 回喂续答） ----------
  // 本地 127.0.0.1 假页（http/https 均注入内容脚本）正文可控：提问 → 等首轮请求到 mock（此刻
  // 提问快照已采集完毕）→ 给 DOM 追加新段落 → mock 900ms 后才回 refresh_page toolcall →
  // SW 向该标签页发 page.recapture（content 侧 captureStamp 现场重抓，拿到含新段落的快照）→
  // 回喂轮作答。断言（0.5.0 载体适配，fe36a5a 移除 system「（刚重新扫描）」引用块机制）：
  // a) 回喂轮 role:'tool' 回执含重扫标签（页面标题）+「已重新扫描页面」+ 新段落全文（模型拿到的
  //    确是重抓后的新快照）；b) 首轮请求与回喂轮 system 均不含新段落（原文只在 tool 回执）；
  // c) 最终 assistant 消息 = 第二轮文字（非回执）；d) 会话恰 user+assistant 两条、无脏消息。
  {
    const F17_URL = 'http://127.0.0.1:59990/qa-f17-refresh.html';
    await ctx.route(F17_URL, (route) =>
      route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><head><title>F17重扫测试页</title></head>
<body><article><h1>F17 重扫测试页</h1><p>F17V1-ORIGINAL 这是提问时就存在的原始段落。</p></article></body></html>`,
      }),
    );
    // 前序用例在页面 p 上展开过面板 → ps.ui.floatingVisible=true，新标签页首帧会按全局态
    // 渲染面板而非悬浮球；先归位 false 让 p17 以球态出现（p 已渲染的面板不受该存储影响）
    await ctrl.evaluate(() => chrome.storage.local.set({ 'ps.ui': { floatingVisible: false } }));
    const p17 = await ctx.newPage();
    await p17.bringToFront();
    await p17.goto(F17_URL, { waitUntil: 'domcontentloaded' });
    await p17.waitForTimeout(1200);
    await p17.getByTestId('ps-ball').click();
    await p17.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await p17.getByTestId('btn-new-chat').click(); // 新会话：消息数断言不受前序用例污染
    await p17.waitForTimeout(700);
    mode = 'agent-refresh';
    f17FirstSeen = false;
    const f17Cap0 = captured.length;
    await p17.locator('[data-testid=ps-composer]').fill('再看看这个页面现在写了什么');
    await p17.getByTestId('btn-send').click();
    // 等首轮请求到达 mock（提问快照已采集）再改 DOM——改写只影响 refresh_page 重抓的结果
    for (let i = 0; i < 40 && !f17FirstSeen; i++) await p17.waitForTimeout(50);
    await p17.evaluate(() => {
      const el = document.createElement('p');
      el.textContent = 'F17V2-UPDATE 这是提问后页面新更新的段落。';
      document.querySelector('article')?.appendChild(el);
    });
    const f17Reply = await waitLastAi(p17, 'MRK17', 25000);
    const f17Reqs = captured.slice(f17Cap0).filter((r) => Array.isArray(r?.messages));
    const f17R1 = f17Reqs.find((r) => !(r.messages ?? []).some((m) => m.role === 'tool'));
    const f17R2 = f17Reqs.find((r) => (r.messages ?? []).some((m) => m.role === 'tool'));
    const f17R1Sys = f17R1?.messages?.[0]?.content ?? '';
    const f17R2Sys = f17R2?.messages?.[0]?.content ?? '';
    const f17ToolMsg = (f17R2?.messages ?? []).find((m) => m.role === 'tool');
    // 重扫新快照送达模型的位置 = 回喂轮 role:'tool' 回执（【刚重新扫描的页面｜标题｜URL】头部 +
    // 「已重新扫描页面（共 N 字）。」+ readArticleSource 全文），新段落全文必须在内
    const f17FreshOk =
      !!f17ToolMsg?.content?.includes('【刚重新扫描的页面｜F17重扫测试页｜') &&
      f17ToolMsg.content.includes('已重新扫描页面') &&
      f17ToolMsg.content.includes('F17V2-UPDATE');
    const f17R1Clean = !f17R1Sys.includes('F17V2-UPDATE'); // 对照组：提问时快照确为旧版（首轮请求不含后来才出现的内容）
    const f17SysClean = !f17R2Sys.includes('F17V2-UPDATE'); // 反向：回喂轮 system 不再注入重扫原文（原文只走 tool 回执）
    const f17ToolOk = !!f17ToolMsg?.content?.includes('已重新扫描页面');
    const f17FinalIsAnswer = !!f17Reply && !/已重新扫描页面|页面重看失败/.test(f17Reply);
    const f17Sid = await ctrl.evaluate(async () =>
      (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'],
    );
    const f17Sess = f17Sid ? (await readSessionsMap(ctrl))[f17Sid] : null;
    const f17Msgs = f17Sess?.messages ?? [];
    const f17Clean =
      f17Msgs.length === 2 &&
      f17Msgs[0]?.role === 'user' &&
      f17Msgs[1]?.role === 'assistant' &&
      !!f17Msgs[1]?.content?.includes('MRK17') &&
      !f17Msgs[1]?.error;
    // 用户消息邮戳是提问时刻的旧版正文（不含新段落）——快照新旧对照的第三处证据
    // R2：提问时快照存 ps.pages 记录，refresh_page 不改会话/记录——旧正文 V1 留在记录里、V2 只出现在重扫回执
    const f17Pages = f17Sid
      ? (await ctrl.evaluate(async (sid) => (await chrome.storage.local.get(`ps.pages.${sid}`))[`ps.pages.${sid}`] ?? {}, f17Sid))
      : {};
    const f17RecText = Object.values(f17Pages)[0]?.text ?? '';
    const f17StampOld =
      (f17Msgs[0]?.stamp?.text ?? '') === '' &&
      f17RecText.includes('F17V1-ORIGINAL') &&
      !f17RecText.includes('F17V2-UPDATE');
    rec.record('F17-refresh-page',
      f17FinalIsAnswer && f17FreshOk && f17R1Clean && f17SysClean && f17ToolOk && f17Clean && f17StampOld,
      `final=${f17Reply ? 'answer' : '缺失'} fresh=${f17FreshOk} r1Clean=${f17R1Clean} sysClean=${f17SysClean} toolMsg=${f17ToolOk} msgs=${f17Msgs.length} stampOld=${f17StampOld}`);
    await shot(p17, 'intent-layer-09-refresh-page.png');
    mode = 'chat';
    await clearTaskStorage(ctrl);
    await p17.close();
    await p.waitForTimeout(400);
    // 0.4.3 收起规则：切标签页不再自动收起，p 通常仍展开；防御性处理——仅未展开时点球再继续 F18
    if (!(await p.getByTestId('ps-panel').isVisible().catch(() => false))) {
      await p.getByTestId('ps-ball').click();
      await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
  }

  // ---------- F18. 空返守卫（零正文+异常掐断 → 自动重试一次；仍空 → 明确报错） ----------
  {
    mode = 'empty-retry';
    const reqBeforeA = captured.length;
    await ask('邵正宗是谁');
    const f18aReply = await waitLastAi(p, 'MRK18A');
    await p.waitForTimeout(600);
    const f18aReqs = captured.length - reqBeforeA;
    const f18aSessions = await readSessionsMap(ctrl);
    const f18aMsgs = Object.values(f18aSessions).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.messages ?? [];
    const f18aLast = f18aMsgs[f18aMsgs.length - 1];
    // 会话里不得存在"无正文且无错误"的 assistant 空消息（修复前的静默症状）
    const f18aNoEmpty = f18aMsgs.every((m) => m.role !== 'assistant' || !!(m.content && m.content.trim()) || !!m.error);
    rec.record('F18a-empty-retry', !!f18aReply && f18aReqs === 2 && f18aNoEmpty && !f18aLast?.error,
      `reply=${f18aReply ? 'ok' : '缺失'} reqs=${f18aReqs} msgs=${f18aMsgs.length} noEmpty=${f18aNoEmpty}`);
    await shot(p, 'intent-layer-10-empty-retry.png');

    mode = 'empty-always';
    const reqBeforeB = captured.length;
    await ask('刘连昆是谁');
    const f18bReply = await waitLastAi(p, '模型未返回内容', 15000);
    await p.waitForTimeout(600);
    const f18bReqs = captured.length - reqBeforeB;
    const f18bSessions = await readSessionsMap(ctrl);
    const f18bMsgs = Object.values(f18bSessions).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.messages ?? [];
    const f18bLast = f18bMsgs[f18bMsgs.length - 1];
    rec.record('F18b-empty-error',
      !!f18bReply && f18bReqs === 2 && !!f18bLast?.error?.includes('已自动重试一次') && !(f18bLast?.content ?? '').trim(),
      `errBubble=${f18bReply ? 'ok' : '缺失'} reqs=${f18bReqs} lastError=${f18bLast?.error ?? '无'} contentLen=${(f18bLast?.content ?? '').length}`);
    await shot(p, 'intent-layer-11-empty-error.png');
    mode = 'chat';
    await p.waitForTimeout(400);
  }

  // ---------- F19. 回复存笔记跨页命名（标题错位修复）：会话起源页 ≠ 提问时页面 → 用后者 ----------
  {
    // 种一个"起源于X页"的会话（标题X），其内一问一答发生在"Y页"（用户消息邮戳=Y）
    await writeSessionRecord(ctrl, {
      id: 's_qa_f19', title: 'F19会话起源页X · 10-14 12:00', createdAt: Date.now() - 9000, updatedAt: Date.now() - 3000,
      messages: [
        {
          role: 'user', content: '总结一下这个页面', ts: Date.now() - 8000,
          stamp: { title: 'F19跨页目标页Y_哔哩哔哩_bilibili', url: 'https://example.com/qa-f19-y', text: 'Y页正文', mode: 'page', chars: 10, truncated: false },
        },
        { role: 'assistant', content: 'F19目标回复：这是关于Y页的总结正文。MRK19', ts: Date.now() - 7000 },
      ],
    });
    await ctrl.evaluate(async () => {
      await chrome.storage.local.set({ 'ps.activeSessionId': 's_qa_f19' });
    });
    await p.waitForTimeout(600); // 面板经 storage 事件切到该会话
    mode = 'toolcall';
    toolName = 'present_note_draft';
    toolArgs = JSON.stringify({ title: 'F19跨页目标页Y', body: 'F19目标回复：这是关于Y页的总结正文。MRK19' });
    await ask('把刚才那条回复整理成笔记卡片');
    await p.getByTestId('note-card').last().waitFor({ timeout: 20000 });
    await p.waitForTimeout(400);
    const f19Sess = (await readSessionsMap(ctrl))['s_qa_f19'];
    const f19Card = [...(f19Sess?.messages ?? [])].reverse().find((m) => !!m.note)?.note;
    rec.record('F19-card-title-and-body', !!f19Card && f19Card.title === 'F19跨页目标页Y' && f19Card.body.includes('MRK19'),
      `title="${f19Card?.title ?? '无'}" body=${!!f19Card?.body?.includes('MRK19')}`);
    await shot(p, 'intent-layer-12-note-title.png');
    mode = 'chat';
    toolArgs = '{}';
    await clearTaskStorage(ctrl);
    await p.waitForTimeout(400);
  }

  // ---------- F5. 模型通道：流式 tool_calls 增量 → 工具执行 → 回执落会话；工具注册新四件套+动态 save_note ----------
  // 先开新会话（无卡片）：不应注入 save_note
  await p.getByTestId('btn-new-chat').click();
  await p.waitForTimeout(400);
  mode = 'toolcall';
  toolName = 'convert_video_to_note';
  toolArgs = '{}';
  await ask('帮我把当前视频做成笔记可以吗');
  let f5Task = null;
  for (let i = 0; i < 40 && !f5Task; i++) {
    await p.waitForTimeout(400);
    f5Task = Object.values(await readTasksMap(ctrl)).find((t) => (t.kind ?? 'bili') === 'bili' && t.bvid === BVID) ?? null;
  }
  const f5Reply = await waitLastAi(p, '已开始转写《意图层测试视频》');
  const f5Req = captured[captured.length - 1];
  const toolNames = Array.isArray(f5Req?.tools) ? f5Req.tools.map((t) => t?.function?.name) : [];
  const f5ToolsOk =
    toolNames.includes('convert_video_to_note') &&
    toolNames.includes('present_note_draft') &&
    toolNames.includes('import_subtitle') &&
    toolNames.includes('refresh_page') &&
    !toolNames.includes('save_note') && // 无卡片会话不注入 save_note
    !toolNames.includes('save_note_draft') && // 已删除
    !toolNames.includes('save_note_from_reply') && // 已删除
    !toolNames.includes('archive_last_reply'); // 已删除
  // 1f F1：system 提示词带「不使用任何 emoji」风格约束（全局默认）
  const f5Sys = f5Req?.messages?.[0]?.content ?? '';
  const f5EmojiOk = f5Sys.includes('不使用任何 emoji');
  rec.record('F5-model-tool-call', !!f5Task && !!f5Reply && f5ToolsOk && f5EmojiOk,
    `task=${f5Task ? f5Task.id : '未入队'} reply=${f5Reply ? 'ok' : '缺失'} tools=${JSON.stringify(toolNames)} emojiRule=${f5EmojiOk}`);
  await shot(p, 'intent-layer-05-toolcall.png');
  // F5 的任务已进入串行执行器（mock view API 返回 -404 → 快速失败），清库前等执行器排空
  const RUNNING = ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'];
  let settled = false;
  for (let i = 0; i < 75 && !settled; i++) {
    await p.waitForTimeout(400);
    const map = await readTasksMap(ctrl);
    settled = !Object.values(map).some((t) => RUNNING.includes(t.status));
  }
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);

if (settled) {
  // ---------- F6. 停止运行中任务（R4：停止按钮在任务 Tab 运行中行内；对话流不渲染运行中卡片） ----------
  mode = 'slow';
  const TASK_F6 = 't_qa_intent_f6';
  await writeTaskRecord(ctrl, {
    id: TASK_F6, kind: 'bili', bvid: BVID, page: 1,
    title: '意图层停止测试', status: 'queued',
    createdAt: Date.now() - 1000, updatedAt: Date.now(), attempts: 1,
    pageUrl: BILI_URL,
    subtitle: Array.from({ length: 20 }, (_, i) => ({ from: i * 5, to: i * 5 + 5, content: `F6字幕第${i + 1}行` })),
    subtitleLang: '中文（自动生成）',
    steps: [{ at: Date.now() - 1200, event: '入队', detail: `B站视频 · 意图层停止测试` }],
  });
  // 直写 storage 的种子不经过 runtime 消息，SW 可能已 idle 回收且 storage 事件不负责唤醒——
  // 用 sw.wake 显式唤醒（与生产 task.enqueue 消息路径等价：SW 求值即 recoverStaleTasks + kickPipeline）
  await ctrl.evaluate(() => chrome.runtime.sendMessage({ type: 'sw.wake' }).catch(() => undefined));
  // 等任务进入转写中（慢流保持不结束）
  let f6Status = '';
  for (let i = 0; i < 100 && f6Status !== 'transcribing'; i++) {
    await p.waitForTimeout(400);
    // 直写 storage 的种子靠 SW 被唤醒后来拾取（storage 事件不唤醒已停 SW，实机存在
    // 唤醒竞态偶发）；每 ~5s 补发一次 sw.wake（幂等，等价生产 task.enqueue 的消息唤醒）
    if (i > 0 && i % 12 === 0) {
      await ctrl.evaluate(() => chrome.runtime.sendMessage({ type: 'sw.wake' }).catch(() => undefined));
    }
    f6Status = (await readTasksMap(ctrl))[TASK_F6]?.status ?? '';
  }
  // 运行中卡片不渲染（对话页 DOM 常驻，切 Tab 不影响 count）
  const f6ChatCard = await p.getByTestId('task-card').count();
  // 停止按钮在任务 Tab 的运行中行内（R4 从卡片移入）
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-tasks').click();
  await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
  const rowSel = `[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="${TASK_F6}"]`;
  const stopBtn = p.locator(rowSel).getByTestId('btn-task-stop');
  let stopVisible = (await stopBtn.count()) > 0;
  if (f6Status === 'transcribing' && stopVisible) {
    await stopBtn.click();
    let t6 = null;
    for (let i = 0; i < 30; i++) {
      await p.waitForTimeout(400);
      t6 = (await readTasksMap(ctrl))[TASK_F6];
      if (t6 && t6.status === 'cancelled') break;
    }
    const stoppedOk = t6?.status === 'cancelled' && !t6?.error;
    const noWriting = t6?.status !== 'writing';
    const partialKept = !!t6?.partialBody?.includes('F6部分正文');
    const stepStop = t6?.steps?.some((s) => s.event === '已停止') ?? false;
    rec.record('F6-stop-running', stoppedOk && noWriting && f6ChatCard === 0,
      `status=${t6?.status} partial=${partialKept} 已停止step=${stepStop} chatCard=${f6ChatCard}`);
    await shot(p, 'intent-layer-06-stopped.png');
  } else {
    rec.record('F6-stop-running', false, `前置不满足：status=${f6Status} stopBtn=${stopVisible}`);
  }

} else {
    rec.record('F6-stop-running', false, '前置不满足：F5 残留任务 30s 未排空（串行执行器被占）');
  }
  // ---- 清理 ----
  await clearTaskStorage(ctrl);
  await restoreSettings();
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close().catch(() => {});
  for (const c of slowConns) c.destroy();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
