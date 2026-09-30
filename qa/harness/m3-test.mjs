// M3 真机验收：
// A. 无字幕视频：真实 B站 API 全链路 → 显式失败 + 队列红色 + 重试
// B. 转写→打标→写入 全链路（预置 30 分钟长字幕，零页面依赖 = 关页续跑强证明）
// C. 角标实时性
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('m3');
const conn = { baseUrl: 'http://127.0.0.1:27123', apiKey: L.readRestApiKey() };
const VAULT = L.VAULT;

// 生成长字幕（模拟 30+ 分钟视频，约 450 行）
function makeLongSubtitle() {
  const lines = [];
  const topics = [
    '大家好，今天我们来讲一讲深度学习的基础知识，首先从神经网络的历史说起。',
    '神经网络最早可以追溯到上世纪四十年代的感知机模型，它是最简单的线性分类器。',
    '那么什么是反向传播呢？简单来说，它是通过链式法则计算梯度的方法，呃，这个过程有点绕。',
    '反向传播，是通过链式法则来计算梯度的。我们来看看这个公式是怎么推导出来的。',
    '卷积神经网络的核心思想是局部感受野和权值共享，这大大减少了参数数量。',
    '在实际工程里，数据清洗往往占到整个项目百分之八十的时间，这一点很多初学者会低估。',
    '数据清洗往往占整个项目的八成时间，很多初学者低估了这一点。',
    '接下来讲 Transformer 架构，自注意力机制是它的灵魂，公式看起来复杂但思想很直观。',
    '自注意力，就是每个位置都直接关注序列中所有其他位置，计算相关度权重。',
    '最后我们做个总结：深度学习三要素是数据、模型和算力，缺一不可。谢谢大家观看。',
  ];
  let t = 0;
  for (let i = 0; i < 450; i++) {
    lines.push({ from: t, to: t + 4, content: topics[i % topics.length] + `（第${i + 1}句）` });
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
  const rulesContent = `# 打标规则（测试）\n\n- tags 必须包含「B站」标签\n- 其余标签用中文短词，2~4 个，概括主题\n- links：仅当主题强相关才链接，宁缺毋滥\n`;
  // 直接 REST 写规则文件（harness 侧 node fetch）
  await fetch('http://127.0.0.1:27123/vault/' + ['11_Generate', '.ps-qa', 'rules-test.md'].map(encodeURIComponent).join('/'), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.apiKey}`, 'Content-Type': 'text/plain;charset=utf-8' },
    body: rulesContent,
  });
  await ctrl.evaluate(async (args) => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    stored.noteDir = '11_Generate/.ps-qa/';
    stored.tagRulesPath = '11_Generate/.ps-qa/rules-test.md';
    stored.archiveRawSubtitle = false;
    await chrome.storage.local.set({ 'ps.settings': stored });
  }, { rules: RULES });
  // 清空任务队列
  await ctrl.evaluate(async () => {
    await chrome.storage.local.remove(['ps.tasks', 'ps.taskOrder']);
  });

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
      last = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.tasks'))['ps.tasks']);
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
  // 直接经 storage 种入任务（status queued + subtitle 预置），然后 kick offscreen
  const seedRes = await ctrl.evaluate(async (args) => {
    const tasks = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? {};
    const order = (await chrome.storage.local.get('ps.taskOrder'))['ps.taskOrder'] ?? [];
    const now = Date.now();
    const id = 't_seed_' + now;
    tasks[id] = {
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
    await chrome.storage.local.set({ 'ps.tasks': tasks, 'ps.taskOrder': [...order, id] });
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
  rec.record('badge-during', /\d/.test(badgeDuring ?? ''), `badge="${badgeDuring}"`);

  // 等待完成（长文本转写 + 打标 + 写入，glm-4.5-flash 思考型，预算 4 分钟）
  const doneList = await waitStatus(
    (list) => list.some((t) => t.id === seedRes && t.status === 'done'),
    300000,
  );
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
    const hasBiliTag = /tags:\n(\s+- .*)*B站/.test(content);
    const hasHeading = /# 深度学习入门三十讲/.test(content);
    const links = [...content.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]);
    // 防红链：所有双链必须存在于 vault 真实文件列表
    const vaultListRaw = await fetch('http://127.0.0.1:27123/vault/', {
      headers: { Authorization: `Bearer ${conn.apiKey}` },
    }).then((r) => r.json());
    const vaultFiles = new Set(
      (vaultListRaw.files ?? []).filter((f) => typeof f === 'string' && f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')),
    );
    const badLinks = links.filter((l) => !vaultFiles.has(l));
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

  // 角标：全部终态后应清空
  await new Promise((r) => setTimeout(r, 1000));
  const badgeAfter = await ctx.serviceWorkers().find((w) => w.url().includes('background.js')).evaluate(() => new Promise((res) => chrome.action.getBadgeText({}, (r) => res(typeof r === "string" ? r : r?.text)))).catch(() => '?');
  rec.record('badge-cleared', (badgeAfter ?? '') === '', `badge="${badgeAfter}"`);

  await popupPage.close();
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch {}
  process.exit(2);
}
process.exit(rec.finish() ? 0 : 1);
