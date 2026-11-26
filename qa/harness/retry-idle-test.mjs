// 75dac03 专项：转写空闲超时 + 自动重试 + 失败画布重跑入口（T1-T7）。
//  全程 mock LLM（本地 SSE，127.0.0.1 在 host_permissions 内）+ settings.llmTimeoutOverrideMs=3000
//  注入短空闲超时；REST 探测由同一 mock 的 /vault/ 200 等价承担（本套件无成功写入路径，
//  T2/T4/T5a 停在 review，T7b 写入走死端口必然失败），不读真实 key。
//  T1 零输出挂死判死：mock 完全不发字节 → 恰好 2 次请求后 failed；error=「生成超时（3 秒无响应），
//     模型未返回任何内容」；无 partialBody；失败画布无 rev-partial-failed 折叠块、有 btn-retry-transcribe。
//  T2 慢速持续输出不误杀：mock 每 150ms 发一个 delta、总时长 ≥3 倍注入值（10.5s > 9s）→ 正常到
//     review 且仅 1 次请求（旧实现固定总时长 3s 必误杀：abort→重试→再 abort→failed，2 次请求）。
//  T3 中途停滞：mock 发部分正文后停住（两轮发不同内容）→ 2 次请求后 failed；error 含「已保留部分
//     结果」；partialBody=第二轮内容（不含第一轮）；画布 rev-partial-failed 展示第二轮内容。
//  T4 首挂重试成功：第 1 请求零输出挂死、第 2 请求正常 → 直达 review；恰 2 次请求；总耗时 <15s
//     （无 429 退避位占用，退避为 30s 起步）；partialBody/incomplete 被清理、画布无折叠块无截断警示。
//  T5 失败画布重跑：
//     T5a 在 T1 失败态画布点「重新转写」→ 画布自动切运行视图（rev-running）→ mock 正常 → 到 review；
//        审计轨迹含「重新入队」；attempts+1。
//     T5b 在 T3 失败态（有 partialBody）重跑，mock 慢流保持运行 → 画布切运行视图；重跑期间任务行
//        「停止」可用，点击 → cancelled（partial 更新为本次已生成内容、步骤含「已停止」）。
//  T6 retryTask 白名单（趁 T5b 慢流占用串行执行器，播种任务状态静止）：
//     done/review/queued 直接 sendMessage task.retry → ok:false 且状态不变；
//     waiting-rest → ok:true 重排队（queued + 「重新入队」步骤 + attempts+1）。
//     REST 在此之前切到死端口：防 waiting-rest 轮询器（5s 周期）在线时抢先把种子任务重排队。
//  T7 文案落点：
//     T7a popup 任务台：failed+timeout+零 partial 行 → 「上次转写超时，点「↻ 重试」重新转写」且不提
//        浮窗画布；failed+timeout+有 partial 行 → 含「（超时前的部分内容可在浮窗画布查看）」；
//        review+timeout 种子行与 cancelled 行 → 不出现该提示（仅 failed 态）。
//     T7b 写入失败（有 noteBody，REST 死端口）画布：提示行仍为「写入失败过…编辑后点「存入」」、
//        主按钮为存入（btn-confirm-write），无重新转写按钮、无 rev-partial-failed。
import http from 'node:http';
import net from 'node:net';
import {
  launchEdge,
  getExtId,
  openExtPage,
  makeRecorder,
  seedLlmProfile,
  shot,
  clearTaskStorage,
  clearSessionStorage,
  writeTaskRecord,
  writeSessionRecord,
  readTasksMap,
} from './lib.mjs';

const rec = makeRecorder('retry-idle');
const IDLE_MS = 3000; // 注入的空闲超时（settings.llmTimeoutOverrideMs）
const IDLE_SEC = Math.round(IDLE_MS / 1000);

// ---------- 本地 mock LLM（OpenAI 兼容 SSE）+ REST 探测等价面 ----------
// 转写请求（prompt 含【字幕全文】，llmOnceEx 发单条 user 消息）按 script FIFO 出队；
// 脚本耗尽默认 hang（任何计划外的多余请求都会被计入 captured，由请求数断言暴露）。
// 行为：hang=收请求后零字节挂死；stall=发一段正文后停住；ok=立即完整作答；
//       drip=每 intervalMs 发一个 delta，发满 chunks 个后 finish stop（慢速持续输出）。
let script = [];
const captured = []; // { at, prompt }
let dripSent = 0; // 当前 drip 连接已发出的块数（测试同步读）
const openConns = new Set();
const timers = new Set();
function serveStream(req, res) {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch { /* ignore */ }
    const prompt = parsed?.messages?.[0]?.content ?? '';
    const isTranscribe = typeof prompt === 'string' && prompt.includes('字幕全文');
    if (isTranscribe) captured.push({ at: Date.now(), prompt });
    // REST 探测等价面（probeRest GET /vault/ → 200 即可；本套件无成功写入）
    if (req.method === 'GET' && (req.url === '/' || req.url === '/vault/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (obj) => {
      try {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      } catch { /* socket gone */ }
    };
    const hold = () => {
      openConns.add(res);
      res.on('close', () => openConns.delete(res));
    };
    const bhv = isTranscribe ? (script.shift() ?? { t: 'hang' }) : { t: 'ok', text: '非转写请求的普通回复。' };
    if (bhv.t === 'hang') {
      hold(); // 零字节挂死：连接保持但不发任何数据
      return;
    }
    if (bhv.t === 'stall') {
      chunk({ choices: [{ delta: { content: bhv.text } }] }); // 发一段正文后停住
      hold();
      return;
    }
    if (bhv.t === 'ok') {
      chunk({ choices: [{ delta: { content: bhv.text } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      try {
        res.write('data: [DONE]\n\n');
        res.end();
      } catch { /* ignore */ }
      return;
    }
    // drip：慢速持续输出（每个 delta 都应重置空闲计时器）
    let i = 0;
    dripSent = 0; // 已发出的 drip 块数（套件等待「已有输出」再停止，避免停在首块前的空窗口）
    const iv = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(iv);
        return;
      }
      i += 1;
      if (i <= bhv.chunks) {
        dripSent = i;
        chunk({ choices: [{ delta: { content: `${bhv.text}段${i} ` } }] });
        return;
      }
      clearInterval(iv);
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      try {
        res.write('data: [DONE]\n\n');
        res.end();
      } catch { /* ignore */ }
    }, bhv.intervalMs);
    timers.add(iv);
    res.on('close', () => clearInterval(iv));
  });
}
const mock = http.createServer(serveStream);
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;
console.log(`[retry-idle] mock LLM(+/vault/) on 127.0.0.1:${mockPort}, idleOverride=${IDLE_MS}ms`);

/** 找一个确定无监听的死端口（T6/T7b 用：REST 不可达语义） */
async function findDeadPort() {
  for (let port = 59901; port < 59920; port++) {
    const busy = await new Promise((r) => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => {
        s.destroy();
        r(true);
      });
      s.on('error', () => r(false));
    });
    if (!busy) return port;
  }
  throw new Error('no dead port found');
}

const reqCount = (title) => captured.filter((c) => (c.prompt ?? '').includes(title)).length;

const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  // 诊断：重载后 offscreen 上下文与 SW 实例数（备用执行器是否在场）
  try {
    const swList = ctx.serviceWorkers().filter((w) => w.url().includes('background.js'));
    console.log(`[diag] SW 实例数=${swList.length}`);
  } catch { /* ignore */ }
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---- 前置：归一化 UI、清库、指向 mock LLM + 注入空闲超时；显式关 sessionPerTab（既有惯例），
  //      显式设 activeSessionId（sessionPerTab 语义已知坑） ----
  const orig = await ctrl.evaluate(async () => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    return {
      llmBaseUrl: cur.llmBaseUrl, llmApiKey: cur.llmApiKey, llmModel: cur.llmModel,
      llmTimeoutOverrideMs: cur.llmTimeoutOverrideMs, restPort: cur.restPort, restApiKey: cur.restApiKey,
      noteDir: cur.noteDir, tagRulesPath: cur.tagRulesPath, previewBeforeWrite: cur.previewBeforeWrite,
      taskNotifications: cur.taskNotifications,
    };
  });
  await ctrl.evaluate(async (o) => {
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': {
        llmBaseUrl: `http://127.0.0.1:${o.llmPort}`,
        llmApiKey: 'mock-key',
        llmModel: 'mock-model',
        llmTimeoutOverrideMs: o.idleMs, // 仅供测试注入的短空闲超时
        restPort: o.llmPort, // 指向同一 mock 的 /vault/ 200（REST 探测等价；不依赖 Obsidian 在线）
        restApiKey: 'mock-key',
        noteDir: '11_Generate/.ps-qa',
        tagRulesPath: '', // 跳过打标（不再发第二次 LLM 请求，请求数断言才干净）
        previewBeforeWrite: true, // 停在 review（画布断言需要）
        taskNotifications: false,
        autoExpand: false,
        sessionPerTab: false, // 既有套件前置惯例：维持跨标签页会话延续语义
      },
    });
  }, { llmPort: mockPort, idleMs: IDLE_MS });

  // 多模型改造适配：生效 LLM 配置由 active 档案派生（见 lib.seedLlmProfile），旧式 ps.settings 播种会被清 key
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: 'mock-key', model: 'mock-model' });
  const setRestPort = (port) =>
    ctrl.evaluate(async (p) => {
      const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...cur, restPort: p } });
    }, port);
  const restoreSettings = () =>
    ctrl.evaluate(async (o) => {
      const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      const s = { ...cur };
      for (const k of Object.keys(o)) s[k] = o[k];
      await chrome.storage.local.set({ 'ps.settings': s });
    }, orig);

  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  await writeSessionRecord(ctrl, {
    id: 'retry-idle-s', title: '空闲超时专项会话', createdAt: Date.now() - 5000, updatedAt: Date.now() - 1000,
    messages: [{ role: 'user', content: '专项前置消息', ts: Date.now() - 4000 }],
  });
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.activeSessionId': 'retry-idle-s' });
  });

  // ---- 浮窗页（example.com）：任务 Tab 为画布入口 ----
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-tasks').click();
  await p.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });

  const wake = () => ctrl.evaluate(() => chrome.runtime.sendMessage({ type: 'sw.wake' }).catch(() => undefined));
  /** 诊断看门狗：每 500ms 采样 ps.queue.lock（owner@年龄）与任务索引长度，打印变化行 */
  function watchdog(label) {
    let last = '';
    const state = { stop: false };
    void (async () => {
      while (!state.stop) {
        const s = await ctrl.evaluate(async () => {
          const lock = (await chrome.storage.local.get('ps.queue.lock'))['ps.queue.lock'] ?? null;
          const idx = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'];
          const ids = Array.isArray(idx) ? idx : Object.keys(idx ?? {});
          return { lock: lock ? `${lock.owner}@${Math.round((Date.now() - lock.at) / 1000)}s` : '无', n: ids.length };
        }).catch(() => null);
        if (s) {
          const cur = `${s.lock}|n=${s.n}`;
          if (cur !== last) {
            console.log(`[watch:${label}] ${cur}`);
            last = cur;
          }
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    })();
    return () => (state.stop = true);
  }
  /** 等任务到达指定状态集合；仅在仍是 queued（未被拾取）时周期性补发 sw.wake（幂等） */
  async function waitTask(id, statuses, timeoutMs = 20000) {
    const t0 = Date.now();
    let last;
    for (let i = 0; ; i++) {
      last = (await readTasksMap(ctrl))[id];
      if (last && statuses.includes(last.status)) return last;
      if (Date.now() - t0 > timeoutMs) return last;
      if (i > 0 && i % 10 === 0 && (!last || last.status === 'queued')) await wake();
      await p.waitForTimeout(400);
    }
  }
  const subtitle = Array.from({ length: 30 }, (_, i) => ({ from: i * 5, to: i * 5 + 5, content: `QA字幕第${i + 1}行` }));
  /** 播种可执行任务：直写 storage 后以 waiting-rest + task.retry 消息置回 queued——
   *  retry 消息处理器内置 kickPipeline/kickOffscreen（消息必达活 SW 或重启停 SW，两态都保证续跑）。
   *  （实测：直写 queued + sw.wake 不可靠——Edge 下 storage 事件不唤醒/不达闲置 SW，
   *  sw.wake 处理器不含 kick，唯一兜底是分钟级自愈 alarm，拾取可停滞 ~60s。） */
  async function seedTask(id, title, extra = {}) {
    await writeTaskRecord(ctrl, {
      id, kind: 'bili', bvid: 'BV1RetryIdle' + id.slice(-2), page: 1,
      title, status: 'waiting-rest', attempts: 0,
      createdAt: Date.now(), updatedAt: Date.now(),
      pageUrl: 'https://www.bilibili.com/video/BV1RetryIdleQA',
      subtitle, subtitleLang: '中文（自动生成）',
      sessionId: 'retry-idle-s',
      steps: [{ at: Date.now(), event: '入队', detail: 'B站视频 · 空闲超时专项' }],
      ...extra,
    });
    const r = await ctrl.evaluate(
      async (tid) => await chrome.runtime.sendMessage({ type: 'task.retry', taskId: tid }),
      id,
    );
    if (!r?.ok) console.log(`[seed] ${id} retry kick 未生效: ${JSON.stringify(r)}`);
  }
  const openCanvas = async (id) => {
    await p.locator(`[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="${id}"]`).click();
    await p.getByTestId('ps-review-drawer').waitFor({ timeout: 6000 });
  };
  const closeCanvas = async () => {
    for (let i = 0; i < 3 && (await p.getByTestId('ps-review-drawer').count()) > 0; i++) {
      await p.getByTestId('btn-review-close').click();
      await p.waitForTimeout(250);
    }
  };
  /** 画布（ps-review-drawer）内取文本：传 testid（rev-hint 等）或以 . 开头的 CSS 类（.rev-warn） */
  const canvasText = async (sel) =>
    p
      .locator(`[data-testid="ps-review-drawer"]`)
      .locator(sel.startsWith(".") ? sel : `[data-testid="${sel}"]`)
      .evaluateAll((els) => els.map((e) => e.textContent ?? "").join("\n"));

  // ========== T1. 零输出挂死判死 ==========
  const T1 = 't_qa_ri_t1';
  const T1_TITLE = 'T1零输出挂死判死';
  script = [{ t: 'hang' }, { t: 'hang' }];
  await seedTask(T1, T1_TITLE);
  const t1Task = await waitTask(T1, ['failed'], 75000);
  const t1Reqs = reqCount(T1_TITLE);
  const t1ErrOk = t1Task?.error === `生成超时（${IDLE_SEC} 秒无响应），模型未返回任何内容`;
  const t1NoPartial = !t1Task?.partialBody;
  rec.record('T1-zero-output-fail',
    t1Task?.status === 'failed' && t1Reqs === 2 && t1ErrOk && t1NoPartial && t1Task?.incomplete === 'timeout',
    `status=${t1Task?.status} reqs=${t1Reqs} error="${t1Task?.error}" partial=${t1Task?.partialBody ? '有' : '无'} incomplete=${t1Task?.incomplete}`);
  // 失败画布：无 partial 折叠块 + 有重新转写按钮 + 提示行措辞（转写失败指重跑）
  await openCanvas(T1);
  const t1Hint = await canvasText('rev-hint');
  const t1Fold = await p.getByTestId('rev-partial-failed').count();
  const t1RetryBtn = await p.getByTestId('btn-retry-transcribe').count();
  const t1ConfirmDisabled = await p.getByTestId('btn-confirm-write').isDisabled().catch(() => null);
  rec.record('T1b-failed-canvas',
    t1Hint.includes('未能生成笔记') && t1Hint.includes('重新转写') && t1Fold === 0 && t1RetryBtn === 1 && t1ConfirmDisabled === true,
    `hint="${t1Hint.slice(0, 60)}" fold=${t1Fold} retryBtn=${t1RetryBtn} confirmDisabled=${t1ConfirmDisabled}`);
  await shot(p, 'retry-idle-01-t1-failed-canvas.png');
  await closeCanvas();

  // ========== T2. 慢速持续输出不误杀（核心验收点） ==========
  const T2 = 't_qa_ri_t2';
  const T2_TITLE = 'T2慢速持续输出';
  script = [{ t: 'drip', intervalMs: 150, chunks: 70, text: 'T2慢流' }]; // 70×150ms=10.5s ≥ 3×注入值
  const t2t0 = Date.now();
  await seedTask(T2, T2_TITLE);
  const t2Task = await waitTask(T2, ['review', 'failed'], 75000);
  const t2Elapsed = Date.now() - t2t0;
  const t2Reqs = reqCount(T2_TITLE);
  rec.record('T2-slow-stream-not-killed',
    t2Task?.status === 'review' && t2Reqs === 1 && t2Elapsed >= 3 * IDLE_MS && !t2Task?.partialBody && !t2Task?.incomplete && !!t2Task?.noteBody?.includes('T2慢流'),
    `status=${t2Task?.status} reqs=${t2Reqs} elapsed=${t2Elapsed}ms(需≥${3 * IDLE_MS}) partial=${t2Task?.partialBody ? '有' : '无'} incomplete=${t2Task?.incomplete ?? '无'} body=${t2Task?.noteBody?.length ?? 0}字`);
  await shot(p, 'retry-idle-02-t2-review.png');

  // ========== T3. 中途停滞（两轮不同内容，partial 只取第二轮） ==========
  const T3 = 't_qa_ri_t3';
  const T3_TITLE = 'T3中途停滞';
  script = [{ t: 'stall', text: 'T3第一轮部分AAA' }, { t: 'stall', text: 'T3第二轮部分BBB' }];
  await seedTask(T3, T3_TITLE);
  const wd3 = watchdog('T3');
  const t3Task = await waitTask(T3, ['failed'], 75000);
  wd3();
  const t3Reqs = reqCount(T3_TITLE);
  const t3Partial = t3Task?.partialBody ?? '';
  rec.record('T3-mid-stream-stall',
    t3Task?.status === 'failed' && t3Reqs === 2 && !!t3Task?.error?.includes('已保留部分结果') && t3Partial.includes('BBB') && !t3Partial.includes('AAA'),
    `status=${t3Task?.status} reqs=${t3Reqs} error="${t3Task?.error}" partial="${t3Partial.slice(0, 40)}"`);
  // 画布：partialBody 折叠展示第二轮内容（不含第一轮）
  await openCanvas(T3);
  const t3FoldText = await canvasText('rev-partial-failed');
  const t3FoldCount = await p.getByTestId('rev-partial-failed').count();
  const t3Hint = await canvasText('rev-hint');
  rec.record('T3b-partial-fold-second-round',
    t3FoldCount === 1 && t3FoldText.includes('BBB') && !t3FoldText.includes('AAA') && t3Hint.includes('未能生成笔记'),
    `fold=${t3FoldCount} foldHas2nd=${t3FoldText.includes('BBB')} foldNo1st=${!t3FoldText.includes('AAA')} hint="${t3Hint.slice(0, 40)}"`);
  await shot(p, 'retry-idle-03-t3-partial-fold.png');
  await closeCanvas();

  // ========== T4. 首挂重试成功 ==========
  const T4 = 't_qa_ri_t4';
  const T4_TITLE = 'T4首挂重试成功';
  script = [{ t: 'hang' }, { t: 'ok', text: 'T4重试成功正文，这是一次完整的笔记转写结果。' }];
  const t4t0 = Date.now();
  await seedTask(T4, T4_TITLE);
  const wd4 = watchdog('T4');
  const t4Task = await waitTask(T4, ['review', 'failed'], 75000);
  wd4();
  const t4Elapsed = Date.now() - t4t0;
  const t4Reqs = reqCount(T4_TITLE);
  const t4ReqAt = captured.filter((c) => (c.prompt ?? '').includes(T4_TITLE)).map((c) => c.at);
  const t4RetryGap = t4ReqAt.length === 2 ? t4ReqAt[1] - t4ReqAt[0] : -1; // 首次挂死中止 → 自动重发间隔
  if (t4Task?.status !== 'review' && t4Task?.status !== 'failed') {
    // 诊断：执行器为何未拾取（锁持有者 / offscreen 上下文 / SW 存活）
    const diag = await ctrl.evaluate(async () => {
      const lock = (await chrome.storage.local.get('ps.queue.lock'))['ps.queue.lock'] ?? null;
      let ctxs = [];
      try {
        ctxs = (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).map((c) => c.contextType);
      } catch (e) {
        ctxs = ['err:' + String(e)];
      }
      return { lock, ctxs };
    });
    let swPing = 'no-worker';
    try {
      const sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
      swPing = sw ? await sw.evaluate(() => 'alive') : 'gone';
    } catch (e) {
      swPing = 'err:' + String(e).slice(0, 60);
    }
    console.log(`[diag] T4 stuck: ${JSON.stringify(diag)} swPing=${swPing}`);
  }
  rec.record('T4-first-hang-retry-ok',
    t4Task?.status === 'review' && t4Reqs === 2 && t4RetryGap >= IDLE_MS && t4RetryGap < 10000 && !t4Task?.partialBody && !t4Task?.incomplete && !!t4Task?.noteBody?.includes('T4重试成功正文'),
    `status=${t4Task?.status} reqs=${t4Reqs} retryGap=${t4RetryGap}ms(应≈${IDLE_MS}挂死即重发,无30s退避) elapsed=${t4Elapsed}ms partial=${t4Task?.partialBody ? '有' : '无'} incomplete=${t4Task?.incomplete ?? '无'}`);
  // 转写成功后清理断言（画布无折叠块、无截断警示，提示行为草稿就绪而非失败）
  await openCanvas(T4);
  const t4Fold = await p.getByTestId('rev-partial-failed').count();
  const t4Warn = await canvasText('.rev-warn');
  const t4RetryBtn = await p.getByTestId('btn-retry-transcribe').count();
  const t4Hint = await canvasText('rev-hint');
  rec.record('T4b-success-cleans-partial',
    t4Fold === 0 && !t4Warn.includes('截断') && t4RetryBtn === 0 && t4Hint.includes('存入') && !t4Hint.includes('未能生成笔记'),
    `fold=${t4Fold} warn="${t4Warn.slice(0, 40) || '无'}" retryBtn=${t4RetryBtn} hint="${t4Hint.slice(0, 40)}"`);
  await shot(p, 'retry-idle-04-t4-review.png');
  await closeCanvas();

  // ========== T5a. 失败画布重跑（T1 任务：failed → 重新转写 → review） ==========
  script = [{ t: 'drip', intervalMs: 120, chunks: 12, text: 'T5A重跑' }]; // ~1.4s：足够捕捉运行视图
  await openCanvas(T1);
  await p.getByTestId('btn-retry-transcribe').click();
  await p.getByTestId('rev-running').waitFor({ timeout: 6000 }); // 画布自动切运行视图
  const t5aTask = await waitTask(T1, ['review', 'failed', 'cancelled'], 75000);
  const t5aStep = t5aTask?.steps?.some((s) => s.event === '重新入队') ?? false;
  const t5aFold = await p.getByTestId('rev-partial-failed').count();
  rec.record('T5a-canvas-retry-to-review',
    t5aTask?.status === 'review' && t5aStep && t5aTask?.attempts === 2 && !!t5aTask?.noteBody?.includes('T5A重跑') && !t5aTask?.partialBody && !t5aTask?.incomplete && t5aFold === 0,
    `status=${t5aTask?.status} 重新入队step=${t5aStep} attempts=${t5aTask?.attempts} body=${t5aTask?.noteBody?.length ?? 0}字 partial=${t5aTask?.partialBody ? '有' : '无'} incomplete=${t5aTask?.incomplete ?? '无'} fold=${t5aFold}`);
  await shot(p, 'retry-idle-05-t5a-rerun-review.png');
  await closeCanvas();

  // ---- 从这里起 REST 切死端口：T5b 慢流重跑期间等待轮询器不抢跑（T6 语义归因），
  //      T7b 写入失败也需要 REST 不可达 ----
  const deadPort = await findDeadPort();
  await setRestPort(deadPort);
  console.log(`[retry-idle] restPort → ${deadPort}（死端口）`);

  // ========== T5b + T6. 慢流重跑（T3 任务）：运行视图 + 停止可用 + 白名单 ==========
  script = [{ t: 'drip', intervalMs: 200, chunks: 200, text: 'T5B慢流' }]; // 40s 跑道，200ms 一块
  dripSent = 0; // 清 T2 drip 残留计数（本次 drip 开始时也会归零，双保险）
  await openCanvas(T3);
  await p.getByTestId('btn-retry-transcribe').click();
  await p.getByTestId('rev-running').waitFor({ timeout: 6000 });
  const t5bRunningOk = true; // 画布已切运行视图
  await closeCanvas();
  // 等重跑真正被串行执行器接手（transcribing = drip 在途）——T6 的「执行器被占用」前置与
  // 停止语义（在途 LLM 中止，partial 更新为本次内容）都以此为条件；本环境消息 kick 偶发
  // 不达（分摊给分钟级自愈 alarm，≤60s），显式轮询防竞态
  const t5bPicked = await waitTask(T3, ['transcribing', 'review', 'failed', 'cancelled'], 75000);
  const t5bDripLive = t5bPicked?.status === 'transcribing';
  // 任务行「停止」仍可用（重跑期间）
  const stopBtn = p.locator(`[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="${T3}"]`).getByTestId('btn-task-stop');
  const stopBtnThere = (await stopBtn.count()) > 0 && !(await stopBtn.isDisabled());

  // ---- T6. retryTask 白名单（趁串行执行器被 T5b 慢流占用，播种任务状态静止） ----
  const T6D = 't_qa_ri_t6_done';
  const T6R = 't_qa_ri_t6_review';
  const T6Q = 't_qa_ri_t6_queued';
  const T6W = 't_qa_ri_t6_wait';
  const n6 = Date.now();
  await writeTaskRecord(ctrl, {
    id: T6D, kind: 'bili', bvid: 'BV1T6Done0000', page: 1, title: 'T6白名单-已完成',
    status: 'done', createdAt: n6 - 4000, updatedAt: n6 - 3000, attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1T6Done0000', noteBody: 'done 正文', notePath: '11_Generate/.ps-qa/T6-done.md',
    draftTags: [], draftLinks: [], sessionId: 'retry-idle-s',
  });
  await writeTaskRecord(ctrl, {
    id: T6R, kind: 'bili', bvid: 'BV1T6Review00', page: 1, title: 'T6白名单-待确认',
    status: 'review', createdAt: n6 - 3000, updatedAt: n6 - 2000, attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1T6Review00', noteBody: 'review 正文', draftTags: [], draftLinks: [],
    sessionId: 'retry-idle-s',
  });
  await seedTask(T6Q, 'T6白名单-排队中');
  await writeTaskRecord(ctrl, {
    id: T6W, kind: 'bili', bvid: 'BV1T6Wait0000', page: 1, title: 'T6白名单-等连接',
    status: 'waiting-rest', error: '无法连接', createdAt: n6 - 2000, updatedAt: n6 - 1000, attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1T6Wait0000', subtitle, subtitleLang: '中文（自动生成）',
    sessionId: 'retry-idle-s',
  });
  const retryMsg = (taskId) =>
    ctrl.evaluate(async (id) => await chrome.runtime.sendMessage({ type: 'task.retry', taskId: id }), taskId);
  const rDone = await retryMsg(T6D);
  const rReview = await retryMsg(T6R);
  const rQueued = await retryMsg(T6Q);
  const map6 = await readTasksMap(ctrl);
  rec.record('T6-whitelist-rejects',
    rDone?.ok === false && rReview?.ok === false && rQueued?.ok === false &&
      map6[T6D]?.status === 'done' && map6[T6R]?.status === 'review' && map6[T6Q]?.status === 'queued',
    `done:ok=${rDone?.ok}→${map6[T6D]?.status} review:ok=${rReview?.ok}→${map6[T6R]?.status} queued:ok=${rQueued?.ok}→${map6[T6Q]?.status}`);
  const rWait = await retryMsg(T6W);
  const t6w = (await readTasksMap(ctrl))[T6W];
  const t6wStep = t6w?.steps?.some((s) => s.event === '重新入队') ?? false;
  rec.record('T6-waiting-rest-requeues',
    rWait?.ok === true && t6w?.status === 'queued' && t6wStep && t6w?.attempts === 2,
    `ok=${rWait?.ok} status=${t6w?.status} 重新入队step=${t6wStep} attempts=${t6w?.attempts}`);

  // ---- T5b 收尾：等 drip 已有输出（≥3 块，partial 断言才有内容可保）→ 点停止 → cancelled ----
  const t5bChunksOk = await (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 12000) {
      if (dripSent >= 3) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return dripSent >= 3;
  })();
  const stopVisible = t5bDripLive && stopBtnThere && t5bChunksOk;
  if (stopVisible) {
    await stopBtn.click();
    let t5bTask = await waitTask(T3, ['cancelled'], 15000);
    // cancelled 落盘后 addStep('已停止') 紧随其后（同函数内第二个 await）——轮询等它落定再断言
    for (let i = 0; i < 8 && !(t5bTask?.steps?.some((s) => s.event === '已停止')); i++) {
      await p.waitForTimeout(400);
      t5bTask = (await readTasksMap(ctrl))[T3];
    }
    const t5bPartialOk = !!t5bTask?.partialBody?.includes('T5B慢流');
    const t5bStopStep = t5bTask?.steps?.some((s) => s.event === '已停止') ?? false;
    if (!t5bPartialOk || !t5bStopStep) {
      console.log(`[diag] T5b 任务记录: ${JSON.stringify({ status: t5bTask?.status, partialBody: (t5bTask?.partialBody ?? '').slice(0, 40), noteBody: (t5bTask?.noteBody ?? '').slice(0, 40), steps: t5bTask?.steps?.map((s) => s.event) }, null, 0)}`);
      console.log(`[diag] T5b T3请求时刻: ${JSON.stringify(captured.filter((c) => (c.prompt ?? '').includes(T3_TITLE)).map((c) => c.at))}`);
    }
    rec.record('T5b-stop-during-rerun',
      t5bRunningOk && t5bTask?.status === 'cancelled' && t5bPartialOk && t5bStopStep,
      `runningView=${t5bRunningOk} status=${t5bTask?.status} partial含本次=${t5bPartialOk} 已停止step=${t5bStopStep} reqs=${reqCount(T3_TITLE)}`);
    await shot(p, 'retry-idle-06-t5b-stopped.png');
  } else {
    rec.record('T5b-stop-during-rerun', false,
      `前置不满足：dripLive=${t5bDripLive} chunksOk=${t5bChunksOk}(已发${dripSent}块) stopBtn=${stopBtnThere} statusAtPoll=${t5bPicked?.status} reqs=${reqCount(T3_TITLE)}`);
  }

  // ========== T7a. popup 任务台文案落点 ==========
  const T7F = 't_qa_ri_t7_failed_partial';
  const T7Z = 't_qa_ri_t7_failed_zero';
  const T7R = 't_qa_ri_t7_review_timeout';
  const n7 = Date.now();
  await writeTaskRecord(ctrl, {
    id: T7F, kind: 'bili', bvid: 'BV1T7FailP000', page: 1, title: 'T7失败有部分',
    status: 'failed', error: `生成超时（${IDLE_SEC} 秒无响应），已保留部分结果`, createdAt: n7 - 1000, updatedAt: n7, attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1T7FailP000', noteBody: '', partialBody: 'T7 部分正文', incomplete: 'timeout',
    draftTags: [], draftLinks: [], sessionId: 'retry-idle-s',
  });
  // T1 经 T5a 重跑已到 review（incomplete 已清）——零 partial 失败行需要独立种子（对应 T1 的原始形态）
  await writeTaskRecord(ctrl, {
    id: T7Z, kind: 'bili', bvid: 'BV1T7FailZ000', page: 1, title: 'T7失败零部分',
    status: 'failed', error: `生成超时（${IDLE_SEC} 秒无响应），模型未返回任何内容`, createdAt: n7 - 900, updatedAt: n7, attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1T7FailZ000', noteBody: '', incomplete: 'timeout',
    draftTags: [], draftLinks: [], sessionId: 'retry-idle-s',
  });
  await writeTaskRecord(ctrl, {
    id: T7R, kind: 'bili', bvid: 'BV1T7RevT0000', page: 1, title: 'T7待确认带超时标',
    status: 'review', createdAt: n7 - 500, updatedAt: n7, attempts: 1,
    pageUrl: 'https://www.bilibili.com/video/BV1T7RevT0000', noteBody: 'T7 review 正文', partialBody: 'T7 部分正文', incomplete: 'timeout',
    draftTags: [], draftLinks: [], sessionId: 'retry-idle-s',
  });
  const pop = await openExtPage(ctx, extId, 'popup.html');
  await pop.getByTestId('popup-queue').waitFor({ timeout: 8000 });
  const rowWarns = async (title) =>
    pop.locator('[data-testid="task-row"]').filter({ hasText: title }).locator('.rev-warn').allTextContents();
  const wT7Z = await rowWarns('T7失败零部分'); // failed+timeout+零 partial：不提浮窗画布
  const t7aZeroOk = wT7Z.some((t) => t.includes('上次转写超时') && t.includes('重试')) && !wT7Z.some((t) => t.includes('浮窗画布查看'));
  const wT7F = await rowWarns('T7失败有部分'); // failed+timeout+有 partial：提示可去浮窗画布看部分内容
  const t7aPartialOk = wT7F.some((t) => t.includes('上次转写超时') && t.includes('超时前的部分内容可在浮窗画布查看'));
  const wT7R = await rowWarns('T7待确认带超时标'); // review+timeout：不出现该提示（仅 failed 态）
  const wT3 = await rowWarns(T3_TITLE); // cancelled：不出现该提示
  rec.record('T7a-popup-timeout-hint',
    t7aZeroOk && t7aPartialOk && wT7R.length === 0 && wT3.length === 0,
    `failed零partial=[${wT7Z.join(' / ') || '无'}] failed有partial=[${wT7F.join(' / ') || '无'}] review行warn=${wT7R.length} cancelled行warn=${wT3.length}`);
  await shot(pop, 'retry-idle-07-popup-hints.png');

  // ========== T7b. 写入失败（有 noteBody）画布：维持存入路径 ==========
  await pop.close();
  await openCanvas(T2); // T2 在 review（REST 已切死端口）
  await p.getByTestId('btn-confirm-write').click();
  const t7bTask = await waitTask(T2, ['failed', 'done'], 25000);
  const t7bHint = await canvasText('rev-hint');
  const t7bConfirm = await p.getByTestId('btn-confirm-write').count();
  const t7bRetryBtn = await p.getByTestId('btn-retry-transcribe').count();
  const t7bFold = await p.getByTestId('rev-partial-failed').count();
  rec.record('T7b-write-fail-canvas-keeps-confirm',
    t7bTask?.status === 'failed' && !!t7bTask?.noteBody && t7bHint.includes('写入失败过') && t7bHint.includes('存入') && t7bConfirm === 1 && t7bRetryBtn === 0 && t7bFold === 0,
    `status=${t7bTask?.status} noteBody=${t7bTask?.noteBody?.length ?? 0}字 hint="${t7bHint.slice(0, 60)}" confirm=${t7bConfirm} retryBtn=${t7bRetryBtn} fold=${t7bFold}`);
  await shot(p, 'retry-idle-08-t7b-write-fail.png');
  await closeCanvas();

  // ---- 清理 ----
  await clearTaskStorage(ctrl);
  await restoreSettings();
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close().catch(() => {});
  for (const t of timers) clearInterval(t);
  for (const c of openConns) c.destroy();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
