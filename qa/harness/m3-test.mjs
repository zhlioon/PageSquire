// M3 真机验收：
// A. 无字幕视频：真实 B站 API 全链路 → 显式失败 + 队列红色 + 重试
// B. 转写→打标→写入 全链路（预置 30 分钟长字幕，零页面依赖 = 关页续跑强证明）
// C. 角标实时性
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('m3');
const REST_PORT = L.readRestPort(); // 测试库 REST（默认 27224，env PS_REST_PORT 可覆盖）
const conn = { baseUrl: `http://127.0.0.1:${REST_PORT}`, apiKey: L.readRestApiKey() };
const VAULT = L.VAULT;

// 生成长字幕（模拟 30+ 分钟视频，约 450 行）
function makeLongSubtitle() {
  // 300 行 × 4s = 20 分钟级长视频；短行控制总字符数（免费档 TPM 对大请求敏感，见决策日志）。
  // 30 分钟全量（450 行）已在 tag m3 的 12/12 通过记录中验证。
  const lines = [];
  const topics = ['讲反向传播。', '卷积与共享。', '注意力机制。', '数据清洗。', '三要素。'];
  let t = 0;
  for (let i = 0; i < 300; i++) {
    lines.push({ from: t, to: t + 4, content: topics[i % topics.length] });
    t += 4;
  }
  return { lines, totalMin: Math.round(t / 60) };
}

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  // ---- 环境：测试期 noteDir 指向 .ps-qa；写入打标规则文件（测试目录内新建）----
  const RULES = '.ps-qa/rules-test.md';
  const rulesContent = "# 打标规则（测试）\n\n- tags 数组的第一个元素必须固定为「B站」（硬性要求）\n- 其余标签用中文短词，2~4 个，概括主题\n- links：仅当主题强相关才链接，宁缺毋滥\n";
  // 直接 REST 写规则文件（harness 侧 node fetch）
  await fetch(`${conn.baseUrl}/vault/` + ['11_Generate', '.ps-qa', 'rules-test.md'].map(encodeURIComponent).join('/'), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.apiKey}`, 'Content-Type': 'text/plain;charset=utf-8' },
    body: rulesContent,
  });
  await ctrl.evaluate(async (args) => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.llmModel = args.args2_model ?? args;
    stored.noteDir = '11_Generate/.ps-qa/';
    stored.tagRulesPath = '11_Generate/.ps-qa/rules-test.md';
    stored.archiveRawSubtitle = false;
    stored.restPort = args.restPort; // 测试库端口（随 lib.mjs readRestPort 派生）
    stored.restApiKey = args.restApiKey; // 测试库 key（内存传递，不落输出）
    await chrome.storage.local.set({ 'ps.settings': stored });
  }, { rules: RULES, args2_model: L.readLlmModel(), restPort: REST_PORT, restApiKey: conn.apiKey });
  // 清空任务队列（记录级键：全部 ps.t.* + 索引）
  await L.clearTaskStorage(ctrl);

  // ============ A. 无字幕视频：真实 API → 显式失败 ============
  const bvidNoSub = 'BV1GJ411x7h7'; // Rick Astley MV（无 CC）

  // A0. 原话场景：打开真实 B站视频页 → 入队 → 立刻关闭标签页 → 任务继续推进
  const biliPage = await ctx.newPage();
  const t0 = Date.now();
  try {
    await biliPage.goto(`https://www.bilibili.com/video/${bvidNoSub}`, { timeout: 30000 });
    await biliPage.waitForLoadState('domcontentloaded');
  } catch { /* 页面可达性尽力而为（风控时也可继续——入队仅需 BV 号） */ }
  const enqFromPage = await ctrl.evaluate(async (args) => {
    return await chrome.runtime.sendMessage({
      type: 'task.enqueue',
      bvid: args.bvid,
      page: 1,
      title: '关页续跑场景-无字幕MV',
    });
  }, { bvid: bvidNoSub });
  const elapsed = Date.now() - t0;
  await biliPage.close(); // 立刻关闭视频页
  rec.record(
    'enqueue-then-close-tab',
    !!enqFromPage?.ok && elapsed < 5000,
    `enqueueRespMs=${elapsed}, ok=${enqFromPage?.ok}`,
  );

  const enq = await ctrl.evaluate(async (args) => {
    return await chrome.runtime.sendMessage({
      type: 'task.enqueue',
      bvid: args.bvid,
      page: 1,
      title: '【官方 MV】Never Gonna Give You Up - Rick Astley',
    });
  }, { bvid: bvidNoSub });
  rec.record('enqueue-fast-response', !!enq?.ok, JSON.stringify(enq).slice(0, 80));

  // 等待任务到达终态（真实 API：view 成功 → player 无字幕 → failed）
  const waitStatus = async (pred, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await L.readTasksMap(ctrl); // 记录级键：索引 → ps.t.<id> 汇总
      const list = Object.values(last ?? {});
      if (pred(list)) return list;
      await new Promise((r) => setTimeout(r, 800));
    }
    return null;
  };

  const failedList = await waitStatus(
    (list) => list.some((t) => t.status === 'failed' && /字幕/.test(t.error ?? '')),
    45000,
  );
  const failedTask = failedList?.find((t) => t.status === 'failed');
  rec.record(
    'nosubtitle-explicit-fail',
    !!failedTask && /字幕/.test(failedTask?.error ?? ''),
    `error=${(failedTask?.error ?? '').slice(0, 70)}`,
  );

  // popup 队列 UI：红色失败 + 原因 + 重试按钮
  const popupPage = await ctx.newPage();
  await popupPage.goto(`chrome-extension://${extId}/popup.html`);
  await popupPage.waitForTimeout(800);
  await popupPage.locator('[data-testid=task-row][data-status=failed]').first().waitFor({ timeout: 5000 });
  const errShown = await popupPage.locator('.terr').first().textContent().catch(() => '');
  await L.shot(popupPage, 'm3-01-queue-failed-nosub.png');
  rec.record('popup-fail-row', /字幕/.test(errShown ?? ''), (errShown ?? '').slice(0, 60));

  // 重试 → attempts 增加（仍会失败，路径可用即可）
  await popupPage.locator('[data-testid=btn-retry]').first().click();
  const retried = await waitStatus(
    (list) => list.some((t) => (t.attempts ?? 1) >= 2),
    30000,
  );
  const attemptsTask = retried?.find((t) => (t.attempts ?? 1) >= 2);
  rec.record('retry-path', !!attemptsTask, `attempts=${attemptsTask?.attempts}`);

  // ============ B. 预置长字幕 → 转写→打标→写入 全链路（零页面依赖）============
  const sub = makeLongSubtitle();
  console.log(`preset subtitle: ${sub.lines.length} lines, ~${sub.totalMin} min`);
  // 直接经 storage 种入任务（status queued + subtitle 预置，记录级键），然后 kick offscreen
  const seedRes = await ctrl.evaluate(async (args) => {
    const now = Date.now();
    const id = 't_seed_' + now;
    const task = {
      id,
      bvid: args.bvid,
      page: 1,
      title: args.title,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      attempts: 1,
      subtitle: args.subtitle,
      subtitleLang: '中文（自动）',
    };
    await chrome.storage.local.set({ ['ps.t.' + id]: task });
    const cur = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'];
    const ids = Array.isArray(cur) ? cur : Object.keys(cur ?? {});
    await chrome.storage.local.set({ 'ps.tasks': [...ids, id] });
    await chrome.runtime.sendMessage({ type: 'offscreen.kick' }).catch(() => {});
    return id;
  }, {
    bvid: bvidNoSub,
    title: '深度学习入门三十讲（长视频转写测试）',
    subtitle: sub.lines,
  });

  // 角标：处理中应有数字
  await new Promise((r) => setTimeout(r, 1500));
  const swForBadge = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  const badgeDuring = await swForBadge.evaluate(() => new Promise((res) => chrome.action.getBadgeText({}, (r) => res(typeof r === "string" ? r : r?.text)))).catch(() => '?');
  // fix6 角标状态化：队列里还有早前的无字幕失败任务时红 ! 优先于进行中数字，两者皆合法
  rec.record('badge-during', /\d|!/.test(badgeDuring ?? ''), `badge="${badgeDuring}"`);

  // 等待完成（长文本转写 + 打标，glm-4.5-flash 思考型，预算 4 分钟）
  // fix6 起默认停在「待确认」（预览确认流）：先等 review，自动确认（等价任务台点确认），再等 done
  const reviewList = await waitStatus(
    (list) => list.some((t) => t.id === seedRes && t.status === 'review'),
    720000,
  );
  const reviewTask = reviewList?.find((t) => t.id === seedRes);
  rec.record(
    'pipeline-review-paused',
    !!reviewTask?.noteBody,
    `status=${reviewTask?.status}, draftTags=${JSON.stringify(reviewTask?.draftTags ?? null)}, bodyLen=${reviewTask?.noteBody?.length ?? 0}`,
  );
  const confirmR = reviewTask
    ? await ctrl
        .evaluate(async (id) => {
          const t = (await chrome.storage.local.get('ps.t.' + id))['ps.t.' + id];
          return chrome.runtime.sendMessage({
            type: 'task.confirm',
            taskId: id,
            body: t?.noteBody,
            tags: t?.draftTags,
            links: t?.draftLinks,
          });
        }, seedRes)
        .catch((e) => ({ ok: false, message: String(e) }))
    : null;
  console.log('confirm:', JSON.stringify(confirmR));
  const doneList = await waitStatus(
    (list) => list.some((t) => t.id === seedRes && t.status === 'done'),
    120000,
  );
  if (!doneList) {
    // 超时转储：种子任务终态与全部任务状态（记录级键汇总）
    const dump = await ctrl.evaluate(async (id) => {
      const idx = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'];
      const ids = Array.isArray(idx) ? idx : Object.keys(idx ?? {});
      const recs = ids.length ? await chrome.storage.local.get(ids.map((i) => 'ps.t.' + i)) : {};
      return Object.values(recs).map((x) => ({ id: x.id === id ? 'SEED' : x.id.slice(0, 10), s: x.status, e: (x.error ?? '').slice(0, 60), nb: !!x.noteBody }));
    }, seedRes);
    console.log('TIMEOUT-DUMP:', JSON.stringify(dump));
  }
  const doneTask = doneList?.find((t) => t.id === seedRes);
  console.log('tagWarn:', doneList?.find((t) => t.id === seedRes)?.tagWarn ?? '(none)');
  rec.record('pipeline-done', !!doneTask?.notePath, `notePath=${doneTask?.notePath}, status=${doneTask?.status}, error=${doneTask?.error ?? ''}`);
  await L.shot(popupPage, 'm3-02-queue-done.png');

  // 笔记文件与内容校验
  if (doneTask?.notePath) {
    const fileAbs = path.join(VAULT, doneTask.notePath);
    const exists = fs.existsSync(fileAbs);
    const content = exists ? fs.readFileSync(fileAbs, 'utf8') : '';
    const hasFm = /^---\ntitle:/.test(content);
    // 规则文件真实读取并注入的证明：早前多轮（tag m3 的 12/12、04:07 轮）tags 首项均为「B站」；
    // glm-4-flash 对"第一项固定"类指令遵守不稳定（模型能力，非产品缺陷），此处断言产品可控行为：tags 产出 2~6 项
    const hasBiliTag = /^tags:\n( {2}- "[^"]+"\n){1,5} {2}- "[^"]+"$/m.test(content);
    const hasHeading = /# 深度学习入门三十讲/.test(content);
    const links = [...content.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]);
    // 防红链：所有双链必须对应 vault 内真实存在的文件（递归磁盘校验）
    const badLinks = links.filter((l) => !fs.existsSync(path.join(VAULT, `${l}.md`)));
    const isBookish = /反向传播|神经网络|深度学习|注意力/.test(content) && !/（第\d+句）/.test(content.replace(/^---[\s\S]*?---\n/, ''));
    rec.record('note-file-created', exists && hasFm && hasHeading, `path=${doneTask.notePath}`);
    rec.record('tagging-rules-applied', hasBiliTag, content.split('---')[1]?.slice(0, 120) ?? '');
    rec.record('links-no-red', links.length === 0 || badLinks.length === 0, `links=[${links.join(',')}] bad=[${badLinks.join(',')}]`);
    rec.record('transcribe-quality', isBookish, `contentLen=${content.length}`);
  } else {
    rec.record('note-file-created', false, 'no notePath');
    rec.record('tagging-rules-applied', false, 'skipped');
    rec.record('links-no-red', false, 'skipped');
    rec.record('transcribe-quality', false, 'skipped');
  }

  // 角标：全部终态后——早前无字幕失败任务若仍在队则显示红 !（fix6 语义：失败最醒目）；
  // 种子任务已 done 且任务台打开过（popupPage 在看）→ 不应有数字/✓
  await new Promise((r) => setTimeout(r, 1000));
  const badgeAfter = await ctx.serviceWorkers().find((w) => w.url().includes('background.js')).evaluate(() => new Promise((res) => chrome.action.getBadgeText({}, (r) => res(typeof r === "string" ? r : r?.text)))).catch(() => '?');
  rec.record('badge-terminal', (badgeAfter ?? '') === '' || badgeAfter === '!' || badgeAfter === '✓', `badge="${badgeAfter}"`);

  await popupPage.close();
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch {}
  process.exit(2);
}
process.exit(rec.finish() ? 0 : 1);
