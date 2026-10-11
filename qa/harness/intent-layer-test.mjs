// 意图层（Phase 1a→1c）验证：快速通道命中/防误伤、对话指令写入、模型通道流式 tools、任务卡片与停止。
//  F1. 快速通道-转笔记：B 站 mock 页输入「帮我把这个视频转成笔记」→ 回执 + 任务入队 + 任务 Tab 行存在、对话流无运行中卡片（R4）
//  F2. 快速通道-防误伤：「视频第三分钟讲了什么？」走正常聊天（mock LLM 回复）且无新任务
//  F3. 快速通道-引入字幕：mock bili.subtitleForChat（options 页消息监听抢占应答）→ 回执 + 会话 subtitleSource
//  F4. 写入指令：种 review 任务 → 输入「存进去」→ 任务 done + notePath 落盘（REST 离线则断言 failed + 回执文字）
//  F7. 放宽写入（R6）：种 review 任务 → 输入「存入笔记」→ 走写入（done/failed）且任务总数不变（无误建归档任务）
//  F5. 模型通道：mock LLM SSE 返回 tool_calls 增量 → 工具被执行（任务入队）+ 回执落会话
//  F6. 停止：种子任务带字幕直入转写（mock LLM 慢流不结束）→ 任务 Tab 行内「停止」（R4 移位）→ cancelled、无残留 writing
// 全程 mock LLM（本地 SSE），不读取 qa/harness/.env 的真实 key。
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
  readTasksMap,
  readSessionsMap,
  VAULT,
  QA_DIR,
  readRestPort,
  readRestApiKey,
} from './lib.mjs';

const rec = makeRecorder('intent-layer');

// ---------- 本地 mock LLM（OpenAI 兼容 SSE；127.0.0.1 在 host_permissions 内） ----------
// 三种模式：chat=普通文字回复；toolcall=返回 tool_calls 增量片段；slow=转写慢流（保持连接不结束）
let mode = 'chat';
const slowConns = [];
const captured = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    try {
      captured.push(JSON.parse(body));
    } catch { /* ignore */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    if (mode === 'toolcall') {
      // glm 流式 tools：tool_calls 按 index 增量（name 一次给全、arguments 分片）
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_f5', type: 'function', function: { name: 'convert_video_to_note', arguments: '' } }] } }] });
      chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else if (mode === 'slow') {
      chunk({ choices: [{ delta: { content: 'F6部分正文-' } }] });
      slowConns.push(res); // 不写 [DONE]、不 end：模拟长时间转写，直到测试停止或连接被 abort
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

// ---------- 测试库 REST 在线预检（F4 在线分支依赖；离线则记 SKIP/降级断言） ----------
let restOk = false;
try {
  const res = await fetch(`http://127.0.0.1:${readRestPort()}/`, {
    headers: { Authorization: `Bearer ${readRestApiKey()}` },
  });
  restOk = res.ok;
} catch { /* offline */ }
console.log(`vault REST ${readRestPort()}: ${restOk ? 'online' : 'OFFLINE（F4 走离线降级断言）'}`);

const BVID = 'BV1QAINTEL01';
const BILI_URL = `https://www.bilibili.com/video/${BVID}`;

// 等待最后一条 AI 气泡包含指定子串（快速通道回执/流式回复通用）
async function waitLastAi(p, substr, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const txt = await p
      .locator('.msg.ai .bubble')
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
  const orig = await ctrl.evaluate(async ({ port, key, dir, llmPort }) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const s = cur['ps.settings'] ?? {};
    return { llmBaseUrl: s.llmBaseUrl, llmApiKey: s.llmApiKey, llmModel: s.llmModel, restPort: s.restPort, restApiKey: s.restApiKey, noteDir: s.noteDir, llmPort };
  }, { key: readRestApiKey(), dir: QA_DIR, llmPort: mockPort });
  await ctrl.evaluate(async ({ llmPort, key, dir, port }) => {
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
      },
    });
  }, { llmPort: mockPort, key: readRestApiKey(), dir: QA_DIR, port: readRestPort() });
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

  // ---- 本地假 B 站观看页（路由拦截实现：URL 满足 parseBiliUrl，无需真实网络） ----
  await ctx.route(`${BILI_URL}*`, (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><title>意图层测试视频</title></head>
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
    await p.locator('.ps-input').fill(q);
    await p.getByTestId('btn-send').click();
  };

  // ---------- F1. 快速通道-转笔记 ----------
  mode = 'chat';
  await ask('帮我把这个视频转成笔记');
  const f1Reply = await waitLastAi(p, '已开始转写《意图层测试视频》');
  await p.waitForTimeout(600); // 等任务记录经 storage 事件回流
  const f1Tasks = await readTasksMap(ctrl);
  const f1Bili = Object.values(f1Tasks).filter((t) => (t.kind ?? 'bili') === 'bili');
  const f1Steps = f1Bili[0]?.steps?.some((s) => s.event === '入队') ?? false;
  // R4 Muse 式：运行中任务不在对话流渲染卡片（感知走任务 Tab 徽标/行 + AI 回执）；
  // 若管线极快到达 review/failed 属就绪卡（data-status 非运行态），不算失败
  const f1ChatRunningCards = await p.getByTestId('task-card').evaluateAll(
    (els) =>
      els.filter((el) =>
        ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'].includes(el.dataset.status),
      ).length,
  );
  await p.getByTestId('tab-tasks').click();
  let f1Rows = 0;
  for (let i = 0; i < 20 && f1Rows === 0; i++) {
    await p.waitForTimeout(300);
    f1Rows = await p.locator('[data-testid="panel-task-row"]').count();
  }
  await p.getByTestId('tab-chat').click();
  rec.record('F1-quick-convert',
    !!f1Reply && f1Bili.length === 1 && f1Rows >= 1 && f1ChatRunningCards === 0,
    `reply=${f1Reply ? 'ok' : '缺失'} tasks(bili)=${f1Bili.length} taskRow=${f1Rows} chatRunningCard=${f1ChatRunningCards} 入队step=${f1Steps}`);
  await shot(p, 'intent-layer-01-convert.png');
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(500);

  // ---------- F2. 快速通道-防误伤 ----------
  await ask('视频第三分钟讲了什么？');
  const f2Reply = await waitLastAi(p, 'MRKF2');
  await p.waitForTimeout(800);
  const f2Tasks = await readTasksMap(ctrl);
  const f2Cards = await p.getByTestId('task-card').count();
  rec.record('F2-no-false-positive', !!f2Reply && Object.keys(f2Tasks).length === 0 && f2Cards === 0,
    `reply=${f2Reply ? 'ok' : '缺失'} tasks=${Object.keys(f2Tasks).length} cards=${f2Cards}`);

  // ---------- F3. 快速通道-引入字幕（options 页监听器抢占应答 bili.subtitleForChat） ----------
  await ctrl.evaluate(() => {
    window.__psqaSubMock = (msg, _sender, sendResponse) => {
      if (msg?.type !== 'bili.subtitleForChat') return; // 其余消息不碰，SW 正常处理
      const lines = Array.from({ length: 30 }, (_, i) => ({ from: i * 5, to: i * 5 + 5, content: `F3字幕第${i + 1}行` }));
      sendResponse({ ok: true, bvid: 'BV1QAINTEL01', title: '意图层测试视频', lines, lang: '中文（自动生成）' });
    };
    chrome.runtime.onMessage.addListener(window.__psqaSubMock);
  });
  await ask('把这个视频的字幕引入进来');
  const f3Reply = await waitLastAi(p, '字幕已引入（30 条）');
  await ctrl.evaluate(() => {
    if (window.__psqaSubMock) chrome.runtime.onMessage.removeListener(window.__psqaSubMock);
  });
  const f3Sessions = await readSessionsMap(ctrl);
  const f3Sub = f3Sessions[''] ?? Object.values(f3Sessions).find((s) => s.subtitleSource)?.subtitleSource;
  rec.record('F3-quick-subtitle', !!f3Reply && !!f3Sub && f3Sub.lines === 30 && f3Sub.bvid === BVID,
    `reply=${f3Reply ? 'ok' : '缺失'} subtitle=${f3Sub ? `${f3Sub.lines}条/${f3Sub.lang}` : '未落盘'}`);
  await shot(p, 'intent-layer-03-subtitle.png');

  // ---------- F4. 写入指令（对话「存进去」→ task.confirm 无编辑参数） ----------
  const TASK_F4 = 't_qa_intent_f4';
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);
  await writeTaskRecord(ctrl, {
    id: TASK_F4, kind: 'chat', bvid: '', page: 1,
    title: '意图层写入测试', status: 'review',
    createdAt: Date.now() - 2000, updatedAt: Date.now() - 1000, attempts: 1,
    sourceUrl: 'https://example.com/qa-intent',
    noteBody: 'QA-INTENT-WRITE 写入指令测试正文。', draftTags: ['意图层'], draftLinks: [],
    steps: [{ at: Date.now() - 3000, event: '入队', detail: '对话回复归档' }],
  });
  await p.waitForTimeout(600); // 卡片与待确认入口经 storage 事件出现
  mode = 'chat';
  await ask('存进去');
  if (restOk) {
    const f4Reply = await waitLastAi(p, '已存入 Obsidian：', 30000);
    await p.waitForTimeout(500);
    const t4 = (await readTasksMap(ctrl))[TASK_F4];
    const pathOk = t4?.status === 'done' && !!t4?.notePath;
    let fileOk = false;
    if (pathOk) {
      try {
        fileOk = fs.readFileSync(path.join(VAULT, t4.notePath), 'utf8').includes('QA-INTENT-WRITE');
      } catch { /* 文件不存在 */ }
    }
    const doneCard = await p.locator('[data-testid="task-card"][data-status="done"]').count();
    rec.record('F4-write-command', !!f4Reply && pathOk && fileOk,
      `reply=${f4Reply?.slice(0, 40) ?? '缺失'} status=${t4?.status} notePath=${t4?.notePath ?? ''} file=${fileOk} doneCard=${doneCard}`);
  } else {
    const f4Reply = await waitLastAi(p, '写入失败：', 30000);
    await p.waitForTimeout(500);
    const t4 = (await readTasksMap(ctrl))[TASK_F4];
    rec.record('F4-write-command', !!f4Reply && t4?.status === 'failed',
      `SKIP(在线核验)：REST 离线，按降级断言 reply=${f4Reply?.slice(0, 40) ?? '缺失'} status=${t4?.status}`);
  }
  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);

  // ---------- F7. 放宽写入正则（R6）：「存入笔记」指写入就绪草稿而非归档新回复 ----------
  const TASK_F7 = 't_qa_intent_f7';
  await writeTaskRecord(ctrl, {
    id: TASK_F7, kind: 'chat', bvid: '', page: 1,
    title: '意图层存入笔记测试', status: 'review',
    createdAt: Date.now() - 2000, updatedAt: Date.now() - 1000, attempts: 1,
    sourceUrl: 'https://example.com/qa-intent-f7',
    noteBody: 'QA-INTENT-F7 放宽写入测试正文。', draftTags: ['意图层'], draftLinks: [],
    steps: [{ at: Date.now() - 3000, event: '入队', detail: '对话回复归档' }],
  });
  await p.waitForTimeout(600);
  mode = 'chat';
  const f7Count0 = Object.keys(await readTasksMap(ctrl)).length;
  await ask('存入笔记'); // 旧逻辑被归档正则捕获 → 新建归档任务（bug）；新逻辑=写入就绪草稿
  let t7 = null;
  for (let i = 0; i < 30; i++) {
    await p.waitForTimeout(500);
    t7 = (await readTasksMap(ctrl))[TASK_F7];
    if (t7 && (t7.status === 'done' || t7.status === 'failed')) break;
  }
  const f7Count1 = Object.keys(await readTasksMap(ctrl)).length;
  const f7NoArchive = f7Count1 === f7Count0; // 任务总数不变 = 没有误建归档任务
  const f7Wrote = restOk ? t7?.status === 'done' && !!t7?.notePath : t7?.status === 'failed';
  rec.record('F7-relaxed-write-no-archive', f7NoArchive && f7Wrote,
    `count=${f7Count0}→${f7Count1} status=${t7?.status ?? '未种入'} rest=${restOk ? 'online' : 'offline降级'}`);

  // ---------- F8. 写入防误伤（审查补充）：有就绪任务时，无问号短问句不得触发写入 ----------
  const TASK_F8 = 't_qa_intent_f8';
  await writeTaskRecord(ctrl, {
    id: TASK_F8, kind: 'chat', bvid: '', page: 1,
    title: '意图层防误伤测试', status: 'review',
    createdAt: Date.now() - 2000, updatedAt: Date.now() - 1000, attempts: 1,
    sourceUrl: 'https://example.com/qa-intent-f8',
    noteBody: 'QA-INTENT-F8 防误伤测试正文。', draftTags: ['意图层'], draftLinks: [],
    steps: [{ at: Date.now() - 3000, event: '入队', detail: '对话回复归档' }],
  });
  await p.waitForTimeout(600);
  const f8Count0 = Object.keys(await readTasksMap(ctrl)).length;
  await ask('怎么保存网页'); // 以疑问词开头的短句：不是写入指令，应走普通聊天
  const f8Reply = await waitLastAi(p, '普通回复：', 15000); // mock chat 回复前缀
  await p.waitForTimeout(500);
  const f8Map = await readTasksMap(ctrl);
  const f8Count1 = Object.keys(f8Map).length;
  const f8Untouched = f8Map[TASK_F8]?.status === 'review'; // 就绪任务原封不动
  rec.record('F8-write-guard-no-misfire', !!f8Reply && f8Count1 === f8Count0 && f8Untouched,
    `reply=${f8Reply ? 'chat' : '缺失'} count=${f8Count0}→${f8Count1} f8=${f8Map[TASK_F8]?.status ?? '无'}`);

  await clearTaskStorage(ctrl);
  await p.waitForTimeout(400);

  // ---------- F5. 模型通道：流式 tool_calls 增量 → 工具执行 → 回执落会话 ----------
  mode = 'toolcall';
  await ask('帮我把当前视频做成笔记可以吗'); // 不命中快速通道正则（无「转…笔记」）
  let f5Task = null;
  for (let i = 0; i < 40 && !f5Task; i++) {
    await p.waitForTimeout(400);
    f5Task = Object.values(await readTasksMap(ctrl)).find((t) => (t.kind ?? 'bili') === 'bili' && t.bvid === BVID) ?? null;
  }
  const f5Reply = await waitLastAi(p, '已开始转写《意图层测试视频》');
  const f5Req = captured[captured.length - 1];
  const f5ToolsOk = Array.isArray(f5Req?.tools) && f5Req.tools.some((t) => t?.function?.name === 'convert_video_to_note');
  rec.record('F5-model-tool-call', !!f5Task && !!f5Reply && f5ToolsOk,
    `task=${f5Task ? f5Task.id : '未入队'} reply=${f5Reply ? 'ok' : '缺失'} 请求带tools=${f5ToolsOk}`);
  await shot(p, 'intent-layer-05-toolcall.png');
  // F5 的任务已进入串行执行器（真实抓取→转写），清库不影响在途处理——
  // 必须等执行器排空（无 queued/fetching/transcribing/tagging/writing 任务）再开 F6，
  // 否则 F6 的慢流种子任务永远轮不到执行（串行队列被 F5 残留占住）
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
  await p.getByTestId('tab-tasks').click();
  const rowSel = `[data-testid="panel-task-row"][data-task-id="${TASK_F6}"]`;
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
