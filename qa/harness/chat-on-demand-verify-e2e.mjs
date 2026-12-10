// 0.5.0「上下文按需加载」界面级复跑验证（Agent B）
// 走真实界面（无头 Edge + 被测构建）同一会话跑 7 轮对话，在本机 mock LLM 服务端捕获
// 扩展实际发出的每个请求体，断言：
//   S1 新轮次请求不含上一轮及更早的工具消息（role:'tool' / assistant.tool_calls）
//   S2 哨兵 ⟦SUB-Lnnnn⟧ 只出现在 T1、T4 的请求里；T2/T3/T5/T6/T7 请求 0 次
//   S3 【资料目录】对这份资料恰好 1 条、带读取工具提示、不含资料正文
//   S5 历史问答主干保留（T3 含 T1/T2 问答；T5 含此前各轮）
//   U1 T5 之后笔记卡片真实出现在对话 UI（Shadow DOM 内可见）
//   U2 刷新页面后新提问仍满足 S1/S2/S3（跨刷新不泄漏）
// 反向验证（--self-check）：对捕获的请求体人为制造违规（按任务说明的两类注入方式），
//   对应断言必须失败；U1 以「卡片出现前」的负控覆盖；U2 复用 S1/S2 注入。
// 只量不断言（例外①～⑤、每轮请求字符数、历史组数、哨兵分布）全部记入 results.json。
//
// 离线方式：B 站字幕走现有套件的「种子 subtitleSource」做法（subtitle-chat-test.mjs S1/S2），
// import_subtitle 由扩展真实执行（读会话内已缓存字幕源，零网络）；B 站页面本身用
// playwright route 拦截本机填充（URL 保持 bilibili.com 以触发 isBili 解析），全程不触外网。
// save_note 的 Obsidian Local REST 写入指向本机 mock REST 服务（settings.restPort）。
//
// 运行：
//   PS_DIST=.scratch/i2-verify/dist PS_QA_PROFILE=.scratch/i2-verify/profile \
//     node qa/harness/chat-on-demand-verify-e2e.mjs [--self-check]
import { launchEdge, getExtId, openExtPage, makeRecorder } from './lib.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const SELF_CHECK = process.argv.includes('--self-check');
const SCRATCH = path.resolve(import.meta.dirname, '..', '..', '.scratch', 'i2-verify', 'b');
fs.mkdirSync(SCRATCH, { recursive: true });

const rec = makeRecorder('chat-on-demand-verify-e2e');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============ 造数：字幕资料（≥3000 字，每行唯一哨兵） ============
const BV = 'BVPSVERIFY0001';
const PAGE_URL = `https://www.bilibili.com/video/${BV}`;
const MAT_TITLE = '哨兵资料验证集';
const SUB_LINES = 60;
// 每行内容约 40 个汉字 + 哨兵 + 时间戳前缀，全文约 3300 字符（≥3000）
const SUB_TEXT_ROWS = [];
const SUB_CUE_INDEX = [];
{
  let offset = 0;
  for (let i = 0; i < SUB_LINES; i++) {
    const sec = i * 10;
    const ts = `[${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}] `;
    const row = `${ts}⟦SUB-L${String(i + 1).padStart(4, '0')}⟧ 资料条目${String(i + 1).padStart(2, '0')}：论述上下文按需加载机制，可显著降低每轮请求体积并保留回查入口。`;
    SUB_CUE_INDEX.push([offset, sec, sec + 8]);
    SUB_TEXT_ROWS.push(row);
    offset += row.length + 1;
  }
}
const SUB_TEXT = SUB_TEXT_ROWS.join('\n');
const SUB_CHARS = SUB_TEXT.length;
// 从正文取 3 个特有短语，用于断言目录/新轮请求不含资料正文
const BODY_SAMPLES = [
  '资料条目07：论述上下文按需加载机制',
  '资料条目30：论述上下文按需加载机制',
  '资料条目59：论述上下文按需加载机制',
];

// 种子 subtitleSource（与 createSubtitleSource 产物同构，离线注入会话）
const SEED_SUBTITLE = {
  url: PAGE_URL,
  bvid: BV,
  cid: 900001,
  page: 1,
  title: MAT_TITLE,
  lang: '中文（自动生成）',
  durationSec: 600,
  text: SUB_TEXT,
  cueIndex: SUB_CUE_INDEX,
  lines: SUB_LINES,
  chars: SUB_CHARS,
  truncated: false,
  fetchedAt: Date.now(),
};

// ============ 对话剧本（用户输入 / mock 应答） ============
const Q = {
  T1: '请先通读这份长资料，读完后告诉我这份资料的结构。',
  T2: '这份资料第 42 行附近的结论是什么？',
  T3: '先不聊资料了，你今天状态怎么样？',
  T4: '请把这份资料再核对一遍，特别是第 0007 行的原话。',
  T5: '请把这份资料整理成一张笔记卡片。',
  T6: '把这张笔记卡片存入笔记。',
  T7: '刷新页面了，我之前让你读的这份资料还查得到吗？',
};
const A = {
  T1: '已通读《哨兵资料验证集》全部 60 行，整体分为开头设定、中段论证、结尾结论三部分，需要引用细节时我会按目录回查原文。',
  T2: '第 42 行附近的结论是：上下文按需加载能够显著降低每轮请求体积，同时保留按需回查入口。',
  T3: '我状态不错，随时可以继续帮你处理资料，想聊什么都可以。',
  T4: '已重新核对，第 0007 行原话与此前结论一致，资料结论仍然成立。',
  T7: '刷新后这份资料仍在会话资料目录中，随时可以按需回查。',
};
const NOTE_TITLE = '哨兵资料验证笔记';
const NOTE_BODY = '## 核心结论\n\n上下文按需加载可显著降低每轮请求体积。\n\n## 依据\n\n资料 60 行通读与第 0007 行复核结果一致。';

// 每轮 mock 应答剧本：turn -> (idx -> SSE chunks)
function toolChunks(id, name, args) {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ];
}
function answerChunks(text) {
  return [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ];
}
function planResponse(turn, idx) {
  if (turn === 'T1') {
    if (idx === 0) return toolChunks('call_t1_read', 'import_subtitle', JSON.stringify({ scope: 'full' }));
    return answerChunks(A.T1);
  }
  if (turn === 'T2') return answerChunks(A.T2);
  if (turn === 'T3') return answerChunks(A.T3);
  if (turn === 'T4') {
    if (idx === 0) return toolChunks('call_t4_ref', 'read_chat_reference', JSON.stringify({ turn: 1 }));
    if (idx === 1) return toolChunks('call_t4_sub', 'import_subtitle', JSON.stringify({ scope: 'search', keyword: '⟦SUB-L0007⟧' }));
    return answerChunks(A.T4);
  }
  if (turn === 'T5') {
    if (idx === 0) return toolChunks('call_t5_note', 'present_note_draft', JSON.stringify({ title: NOTE_TITLE, body: NOTE_BODY }));
    return answerChunks('（兜底）');
  }
  if (turn === 'T6') {
    if (idx === 0) return toolChunks('call_t6_save', 'save_note', JSON.stringify({}));
    return answerChunks('（兜底）');
  }
  if (turn === 'T7') return answerChunks(A.T7);
  return answerChunks('（mock 兜底回复）');
}

// ============ mock LLM 服务（捕获扩展实际发出的每个请求体） ============
const captured = []; // { turn, idx, body, rawChars, ts }
const state = { turn: '(idle)', idx: 0 };
const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = null;
    try { body = JSON.parse(raw); } catch { /* ignore */ }
    if (body && state.turn !== '(idle)') {
      captured.push({ turn: state.turn, idx: state.idx, body, rawChars: raw.length, ts: Date.now() });
      state.idx += 1;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    for (const chunk of planResponse(state.turn, state.idx - 1)) {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

// ============ mock Obsidian Local REST（save_note 真实写入目标） ============
const restFiles = new Map();
const restWrites = [];
const rest = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const m = u.pathname.match(/^\/vault\/(.+)$/);
  const key = m ? decodeURIComponent(m[1]) : null;
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const done = (code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(text); };
    if (!key) return done(200, '[]');
    if (req.method === 'GET') return restFiles.has(key) ? done(200, restFiles.get(key)) : done(404, 'not found');
    if (req.method === 'PUT') {
      if (restFiles.has(key) && String(req.headers['if-none-match'] ?? '').includes('*')) return done(409, 'file exists');
      restFiles.set(key, body);
      restWrites.push({ path: key, chars: body.length, body, at: Date.now() });
      return done(201, '{}');
    }
    return done(405, 'method not allowed');
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
await new Promise((r) => rest.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;
const restPort = rest.address().port;

// ============ 断言函数（纯函数，供正向断言与反向验证复用） ============
const SENTINEL_RE = /⟦SUB-L\d{4}⟧/g;
const sentinelCount = (s) => (String(s ?? '').match(SENTINEL_RE) ?? []).length;
const reqRaw = (r) => JSON.stringify(r.body);
const reqText = (r) => {
  const msgs = Array.isArray(r.body?.messages) ? r.body.messages : [];
  return msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n') + (r.body?.system ?? '');
};
const sysText = (r) => (Array.isArray(r.body?.messages) ? r.body?.messages?.[0]?.content ?? '' : r.body?.system ?? '');
const hasToolLeak = (r) => {
  const msgs = Array.isArray(r.body?.messages) ? r.body.messages : [];
  return msgs.some((m) => m.role === 'tool' || (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0));
};
const catalogEntryRe = new RegExp(`${MAT_TITLE}（${BV} / P1）已缓存 ${SUB_LINES} 条字幕`);
function catalogSection(sys) {
  const i = sys.indexOf('【资料目录】');
  if (i < 0) return '';
  const rest = sys.slice(i);
  const j = rest.indexOf('\n\n【', 1);
  return j < 0 ? rest : rest.slice(0, j);
}
const NEW_ROUNDS = ['T2', 'T3', 'T5', 'T6', 'T7'];
const reqsOf = (turn) => captured.filter((c) => c.turn === turn);

function checkS1() {
  const bad = [];
  for (const turn of NEW_ROUNDS) {
    for (const r of reqsOf(turn)) if (hasToolLeak(r)) bad.push(`${turn}#${r.idx}`);
  }
  return { pass: bad.length === 0, detail: bad.length ? `新轮次请求发现历史工具消息：${bad.join(', ')}` : `${NEW_ROUNDS.join('/')} 共 ${NEW_ROUNDS.reduce((n, t) => n + reqsOf(t).length, 0)} 个请求均无 role:'tool'/tool_calls` };
}
function checkS2() {
  const per = {};
  for (const turn of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']) {
    per[turn] = reqsOf(turn).reduce((n, r) => n + sentinelCount(reqRaw(r)), 0);
  }
  const clean = ['T2', 'T3', 'T5', 'T6', 'T7'].every((t) => per[t] === 0);
  const seeded = per.T1 > 0 && per.T4 > 0; // 同时证明 T1 造数有效（工具回执确实带哨兵）
  return { pass: clean && seeded, detail: `各轮哨兵数 ${JSON.stringify(per)}（T2/T3/T5/T6/T7 应为 0，T1/T4 应 >0）` };
}
function checkS3() {
  const problems = [];
  for (const turn of NEW_ROUNDS) {
    for (const r of reqsOf(turn)) {
      const sys = sysText(r);
      const entryCount = (sys.match(new RegExp(catalogEntryRe.source, 'g')) ?? []).length;
      const cat = catalogSection(sys);
      const hint = sys.includes('用工具读取原文') && sys.includes('import_subtitle');
      const bodyLeak = sentinelCount(cat) > 0 || BODY_SAMPLES.some((s) => cat.includes(s));
      if (entryCount !== 1) problems.push(`${turn}#${r.idx} 目录条目数=${entryCount}`);
      if (!hint) problems.push(`${turn}#${r.idx} 缺读取工具提示`);
      if (bodyLeak) problems.push(`${turn}#${r.idx} 目录含资料正文`);
    }
  }
  return { pass: problems.length === 0, detail: problems.length ? problems.slice(0, 6).join('; ') : '各新轮目录恰好 1 条本资料条目、含读取工具提示、无正文/哨兵泄漏' };
}
function checkS5() {
  const problems = [];
  const t3 = reqsOf('T3')[0];
  if (!t3) problems.push('T3 无请求');
  else {
    const txt = reqText(t3);
    for (const m of [Q.T1, A.T1, Q.T2, A.T2]) if (!txt.includes(m.slice(0, 24))) problems.push(`T3 缺历史: ${m.slice(0, 16)}…`);
  }
  const t5 = reqsOf('T5')[0];
  if (!t5) problems.push('T5 无请求');
  else {
    const txt = reqText(t5);
    for (const m of [Q.T1, A.T1, Q.T2, A.T2, Q.T3, A.T3, Q.T4, A.T4]) if (!txt.includes(m.slice(0, 24))) problems.push(`T5 缺历史: ${m.slice(0, 16)}…`);
  }
  return { pass: problems.length === 0, detail: problems.length ? problems.join('; ') : 'T3 含 T1/T2 问答、T5 含此前各轮问答原文' };
}

// ============ 主流程 ============
const ctx = await launchEdge();
const shotB = async (page, name) => page.screenshot({ path: path.join(SCRATCH, name), fullPage: true });
let flowFatal = null;
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---- 归一化 + 播种（会话/字幕源/模型档案/REST 指向） ----
  await ctrl.evaluate(async (cfg) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.t.') || k.startsWith('ps.d.'));
    rm.push('ps.sessions', 'ps.tasks', 'ps.taskOrder', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    await chrome.storage.local.set({
      'ps.settings': {
        autoExpand: false,
        sessionPerTab: false, // 让 B 站标签页接续种子 active 会话（含字幕源）
        restPort: cfg.restPort,
        restApiKey: 'mock-rest-key',
        noteDir: '11_Generate/',
      },
      'ps.ui': { floatingVisible: false },
      'ps.modelProfiles.local': [
        {
          id: 'psv-verify-mock', name: '验证mock', provider: '自定义', protocol: 'chat-completions',
          baseUrl: cfg.mockUrl, apiKey: 'mock-key', model: 'mock-model',
          limits: { contextWindow: 131072, maxInputTokens: 98304, maxOutputTokens: 8192 },
        },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'psv-verify-mock' },
      'ps.sessions': ['psv-seed'],
      'ps.s.psv-seed': {
        id: 'psv-seed',
        title: '按需加载验证会话',
        createdAt: Date.now() - 60e3,
        updatedAt: Date.now() - 30e3,
        messages: [],
        subtitleSource: cfg.subtitle,
      },
      'ps.activeSessionId': 'psv-seed',
    });
  }, { restPort, mockUrl: `http://127.0.0.1:${mockPort}`, subtitle: SEED_SUBTITLE });

  // ---- B 站页面：route 本机拦截填充（URL 保持 bilibili.com，触发 isBili/parseBiliUrl） ----
  const page = await ctx.newPage();
  await page.route('**://www.bilibili.com/video/' + BV + '*', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>哨兵资料验证视频页</title></head><body><main id="app"></main></body></html>',
    }));
  await page.bringToFront();
  await page.goto(PAGE_URL, { waitUntil: 'load' });
  await page.waitForTimeout(1500);
  await page.getByTestId('ps-ball').click();
  await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await page.waitForTimeout(600);

  // ---- 会话驱动工具 ----
  const SID = 'psv-seed';
  const lastMsg = () => ctrl.evaluate(async (sid) => {
    const s = (await chrome.storage.local.get('ps.s.' + sid))['ps.s.' + sid];
    return s?.messages?.[s.messages.length - 1] ?? null;
  }, SID);
  async function sendTurn(turn, question) {
    state.turn = turn;
    state.idx = 0;
    const t0 = Date.now() - 2000;
    await page.locator('[data-testid=ps-composer]').fill(question);
    await page.getByTestId('btn-send').click();
    let last = null;
    for (let t = 0; t < 40000; t += 400) {
      await sleep(400);
      last = await lastMsg();
      if (last && last.role === 'assistant' && (last.ts ?? 0) > t0
        && (String(last.content ?? '').trim() || last.note || last.error)) break;
      last = null;
    }
    state.turn = '(idle)';
    return last;
  }

  // ================= T1：读长资料（import_subtitle） =================
  const t1 = await sendTurn('T1', Q.T1);
  rec.record('FLOW-T1-done', !!t1 && !t1.error, t1?.error ? `error=${t1.error.slice(0, 80)}` : `reply=${String(t1?.content ?? '').slice(0, 40)}…`);
  if (!t1 || t1.error) flowFatal = 'T1 未完成';

  // ================= T2：依赖资料的追问（直接回答） =================
  if (!flowFatal) {
    const t2 = await sendTurn('T2', Q.T2);
    rec.record('FLOW-T2-done', !!t2 && !t2.error, t2?.error ? `error=${t2.error.slice(0, 80)}` : `reply=${String(t2?.content ?? '').slice(0, 40)}…`);
    if (!t2 || t2.error) flowFatal = 'T2 未完成';
  }

  // ================= T3：无关闲聊 =================
  if (!flowFatal) {
    const t3 = await sendTurn('T3', Q.T3);
    rec.record('FLOW-T3-done', !!t3 && !t3.error, t3?.error ? `error=${t3.error.slice(0, 80)}` : '');
    if (!t3 || t3.error) flowFatal = 'T3 未完成';
  }

  // ================= T4：回查（read_chat_reference + import_subtitle search） =================
  if (!flowFatal) {
    const t4 = await sendTurn('T4', Q.T4);
    rec.record('FLOW-T4-done', !!t4 && !t4.error, t4?.error ? `error=${t4.error.slice(0, 80)}` : `reply=${String(t4?.content ?? '').slice(0, 40)}…`);
    if (!t4 || t4.error) flowFatal = 'T4 未完成';
  }

  // U1 负控：卡片出现之前 note-card 必须不存在
  let preCardCount = -1;
  if (!flowFatal) {
    preCardCount = await page.locator('[data-testid=note-card]').count();
    rec.record('SC-U1-negative', preCardCount === 0, `T5 之前 note-card 数量=${preCardCount}（应为 0；若此时做 U1 正断言必失败）`);
  }

  // ================= T5：出笔记卡片（present_note_draft） =================
  if (!flowFatal) {
    const t5 = await sendTurn('T5', Q.T5);
    rec.record('FLOW-T5-done', !!t5 && !!t5.note && !t5.error, t5 ? `note=${t5.note ? t5.note.title : '无'} error=${t5.error ?? '无'}` : '超时未收尾');
    if (!t5 || t5.error) flowFatal = 'T5 未完成';
  }

  // ================= U1：卡片在 Shadow DOM 内真实可见 =================
  let cardVisible = false;
  let cardTitle = '';
  if (!flowFatal) {
    try {
      const card = page.locator('[data-testid=note-card]').first();
      await card.waitFor({ timeout: 8000 });
      cardTitle = (await card.locator('.note-card-title').first().textContent().catch(() => '')) ?? '';
      cardVisible = (await card.isVisible()) && cardTitle.includes(NOTE_TITLE);
    } catch { cardVisible = false; }
    rec.record('U1-note-card-visible', cardVisible, `note-card 可见=${cardVisible} title=${cardTitle.slice(0, 30)}`);
    await shotB(page, 'chat-on-demand-verify-e2e-T5-card.png');
  }

  // ================= T6：存入笔记（save_note → mock Obsidian REST） =================
  if (!flowFatal) {
    const t6 = await sendTurn('T6', Q.T6);
    const saved = restWrites.length > 0 && String(t6?.content ?? '').includes('已存入 Obsidian');
    rec.record('FLOW-T6-save-note', !!t6 && !t6.error && saved,
      `receipt=${String(t6?.content ?? '').slice(0, 60)} restWrites=${JSON.stringify(restWrites.map((w) => w.path))}`);
    if (!t6 || t6.error) flowFatal = 'T6 未完成';
  }

  // ================= U2：刷新页面后再提问（跨刷新不泄漏） =================
  if (!flowFatal) {
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1800);
    const panelOpen = await page.getByTestId('ps-panel').count();
    if (!panelOpen) {
      await page.getByTestId('ps-ball').click().catch(() => {});
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await page.waitForTimeout(600);
    const t7 = await sendTurn('T7', Q.T7);
    rec.record('FLOW-T7-after-reload', !!t7 && !t7.error, t7?.error ? `error=${t7.error.slice(0, 80)}` : `reply=${String(t7?.content ?? '').slice(0, 40)}…`);
    if (!t7 || t7.error) flowFatal = 'T7 未完成';
  }

  // ================= 核心断言（对捕获的请求体） =================
  const s1 = checkS1();
  rec.record('S1-no-stale-tool-messages', s1.pass, s1.detail);
  const s2 = checkS2();
  rec.record('S2-sentinel-only-T1-T4', s2.pass, s2.detail);
  const s3 = checkS3();
  rec.record('S3-catalog-single-entry', s3.pass, s3.detail);
  const s5 = checkS5();
  rec.record('S5-history-trunk-kept', s5.pass, s5.detail);
  if (flowFatal) rec.record('FLOW-complete', false, `流程中断：${flowFatal}（其后断言结果不完整）`);
  else rec.record('FLOW-complete', true, 'T1–T7 全部走完');

  // ================= 只量不断言（例外与量化指标） =================
  try {
    // 每轮请求总字符数 / 每轮哨兵数 / 历史问答组数
    const perTurn = {};
    for (const turn of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']) {
      const rs = reqsOf(turn);
      perTurn[turn] = rs.map((r) => ({
        idx: r.idx, chars: r.rawChars, sentinels: sentinelCount(reqRaw(r)),
        historyGroups: Math.max(0, (r.body?.messages ?? []).filter((m) => m.role === 'user').length - 1),
      }));
    }
    rec.record('METRICS-turn-chars-groups', true, `每轮请求[字符数/哨兵数/历史组数]=${JSON.stringify(perTurn)}`);

    // 例外①：变成最终回复的工具回执随历史重发（本对话 = T6 save_note 回执出现在 T7 历史）
    {
      const t7 = reqsOf('T7')[0];
      const hit = t7 ? reqText(t7).includes('已存入 Obsidian') : false;
      const msg = t7 ? (t7.body?.messages ?? []).find((m) => m.role === 'assistant' && String(m.content ?? '').includes('已存入 Obsidian')) : null;
      const chars = msg ? String(msg.content).length : 0;
      rec.record('EX1-tool-receipt-replay', true,
        `出现轮次=T7；T7 请求含 save_note 回执=${hit}，回执字符数=${chars}，占该请求 ${t7 ? ((chars / t7.rawChars) * 100).toFixed(1) : '-'}%（回执：${String(msg?.content ?? '').slice(0, 50)}）`);
    }
    // 例外②：普通网页当前页正文每轮自动带
    {
      let n = 0;
      for (const r of captured) n += (reqRaw(r).match(/【当前页面正文/g) ?? []).length;
      rec.record('EX2-auto-page-text', true, n === 0 ? '本对话未触发（对话在 B 站页进行，页面正文不自动注入；全部请求 0 处【当前页面正文】）' : `出现 ${n} 处【当前页面正文】`);
    }
    // 例外③：默认目标笔记卡片全文每轮进 system
    // （注意：SYSTEM_PROMPT 本身提到「【笔记卡片清单】」字样，须匹配真实生成的块头
    //  「【笔记卡片清单】（本会话共」才不会误报）
    {
      const rows = {};
      for (const turn of NEW_ROUNDS) {
        const r = reqsOf(turn)[0];
        if (!r) continue;
        const sys = sysText(r);
        const i = sys.indexOf('【笔记卡片清单】（本会话共');
        if (i >= 0) {
          const end = sys.indexOf('\n\n【', i + 1);
          const block = sys.slice(i, end < 0 ? undefined : end);
          rows[turn] = { chars: block.length, ratio: `${((block.length / r.rawChars) * 100).toFixed(1)}%` };
        }
      }
      const turns = Object.keys(rows).join('/') || '无';
      rec.record('EX3-note-card-fulltext', true,
        `出现轮次=${turns || '本对话未触发'}；【笔记卡片清单】块（含默认卡片全文）[字符数/占请求比例]=${JSON.stringify(rows)}`);
    }
    // 例外④：引用追问选段随旧轮重发
    {
      let n = 0;
      for (const r of captured) n += (reqRaw(r).match(/【用户在页面选中的文字】/g) ?? []).length;
      rec.record('EX4-quote-followup-replay', true, n === 0 ? '本对话未触发（未使用引用追问/选区；全部请求 0 处）' : `出现 ${n} 处`);
    }
    // 原「例外⑤」：search.output 跨轮回放已移除（0.5.x「搜索记录按需加载」）。
    // 量测口径改为：请求中的【先前搜索摘要】（预算降级薄摘要）、【第 N 轮联网搜索结果清单】块
    // 与 web_search_call 协议项的出现次数；本对话协议为 chat-completions 且未联网搜索，应全部为 0。
    {
      let summary = 0;
      let listBlocks = 0;
      let searchCalls = 0;
      for (const r of captured) {
        summary += (reqRaw(r).match(/【先前搜索摘要/g) ?? []).length;
        listBlocks += (reqRaw(r).match(/【第 \d+ 轮联网搜索结果清单】/g) ?? []).length;
        if (Array.isArray(r.body?.input)) searchCalls += r.body.input.filter((x) => x?.type === 'web_search_call').length;
      }
      const n = summary + listBlocks + searchCalls;
      rec.record('EX5-search-output-replay', true, n === 0
        ? '本对话未触发（协议为 chat-completions 且未联网搜索；全部请求 0 处薄摘要/清单块/web_search_call）'
        : `薄摘要 ${summary} 处、清单块 ${listBlocks} 处、web_search_call ${searchCalls} 处`);
    }
  } catch (e) {
    rec.record('METRICS-error', false, String(e).slice(0, 120));
  }

  // ================= 反向验证（--self-check） =================
  if (SELF_CHECK) {
    // SC-S1/SC-S2：人为在 T3 请求的历史里塞入上一轮（T1）的工具消息对（任务说明给出的违规方式一）
    {
      const t3 = reqsOf('T3')[0];
      if (!t3) rec.record('SC-S1', false, 'T3 无捕获请求，无法做反向验证');
      else {
        const mutated = structuredClone(t3);
        const msgs = mutated.body.messages;
        const lastUser = msgs.map((m) => m.role).lastIndexOf('user');
        const leakedToolText = `【视频字幕｜${MAT_TITLE}｜${BV} P1】\n本批提供 ${SUB_LINES} / ${SUB_LINES} 条匹配原文。\n${SUB_TEXT_ROWS.slice(0, 3).join('\n')}`;
        msgs.splice(lastUser, 0,
          { role: 'assistant', content: '', tool_calls: [{ id: 'call_t1_read', type: 'function', function: { name: 'import_subtitle', arguments: '{"scope":"full"}' } }] },
          { role: 'tool', tool_call_id: 'call_t1_read', content: leakedToolText });
        const r1 = checkS1On([{ turn: 'T3', idx: 0, body: mutated.body }]);
        rec.record('SC-S1', !r1.pass, `注入上一轮工具消息后 S1 判定=${r1.pass ? '仍通过（反向验证失败！）' : 'FAIL（反向验证通过）'}：${r1.detail.slice(0, 90)}`);
        const r2 = { pass: sentinelCount(JSON.stringify(mutated.body)) === 0, detail: `注入后 T3 哨兵数=${sentinelCount(JSON.stringify(mutated.body))}` };
        rec.record('SC-S2', !r2.pass, `注入工具回执后 S2 判定=${r2.pass ? '仍通过（反向验证失败！）' : 'FAIL（反向验证通过）'}：${r2.detail}`);
      }
    }
    // SC-S3：人为把资料全文塞进【资料目录】（任务说明给出的违规方式二）
    {
      const t3 = reqsOf('T3')[0];
      if (!t3) rec.record('SC-S3', false, 'T3 无捕获请求');
      else {
        const mutated = structuredClone(t3);
        const sys = mutated.body.messages[0];
        sys.content += `\n\n【资料目录】\n${MAT_TITLE}（${BV} / P1）已缓存 ${SUB_LINES} 条字幕。资料全文：${SUB_TEXT_ROWS.slice(0, 2).join('\n')}`;
        const r = checkS3On([{ turn: 'T3', idx: 0, body: mutated.body }]);
        rec.record('SC-S3', !r.pass, `目录塞入资料全文后 S3 判定=${r.pass ? '仍通过（反向验证失败！）' : 'FAIL（反向验证通过）'}：${r.detail.slice(0, 120)}`);
      }
    }
    // SC-S5：人为抹掉 T3 请求里的 T1/T2 历史问答
    {
      const t3 = reqsOf('T3')[0];
      if (!t3) rec.record('SC-S5', false, 'T3 无捕获请求');
      else {
        const mutated = structuredClone(t3);
        mutated.body.messages = mutated.body.messages.filter((m) => !(
          (m.role === 'user' && String(m.content).includes(Q.T1.slice(0, 12))) ||
          (m.role === 'user' && String(m.content).includes(Q.T2.slice(0, 12))) ||
          (m.role === 'assistant' && String(m.content).includes(A.T1.slice(0, 12))) ||
          (m.role === 'assistant' && String(m.content).includes(A.T2.slice(0, 12)))));
        const r = checkS5On([{ turn: 'T3', idx: 0, body: mutated.body }]);
        rec.record('SC-S5', !r.pass, `抹掉 T1/T2 历史后 S5 判定=${r.pass ? '仍通过（反向验证失败！）' : 'FAIL（反向验证通过）'}：${r.detail.slice(0, 90)}`);
      }
    }
    // SC-U2：对刷新后的 T7 请求套用 S1/S2 注入（跨刷新断言的反向验证）
    {
      const t7 = reqsOf('T7')[0];
      if (!t7) rec.record('SC-U2', false, 'T7 无捕获请求');
      else {
        const mutated = structuredClone(t7);
        const msgs = mutated.body.messages;
        const lastUser = msgs.map((m) => m.role).lastIndexOf('user');
        msgs.splice(lastUser, 0,
          { role: 'assistant', content: '', tool_calls: [{ id: 'call_t6_save', type: 'function', function: { name: 'save_note', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'call_t6_save', content: `已存入 Obsidian\n⟦SUB-L0001⟧ ${BODY_SAMPLES[0]}` });
        const r1 = checkS1On([{ turn: 'T7', idx: 0, body: mutated.body }]);
        rec.record('SC-U2', !r1.pass, `刷新后请求注入历史工具消息，S1 判定=${r1.pass ? '仍通过（反向验证失败！）' : 'FAIL（反向验证通过）'}：${r1.detail.slice(0, 90)}`);
      }
    }
  }

  await page.close().catch(() => {});
  await ctrl.close().catch(() => {});
} finally {
  await ctx.close().catch(() => {});
  mock.close();
  rest.close();
}

// ---- 供反向验证复用的单请求断言（与上方全量断言同一套判定逻辑） ----
function checkS1On(reqs) {
  const bad = reqs.filter((r) => hasToolLeak(r)).map((r) => `${r.turn}#${r.idx}`);
  return { pass: bad.length === 0, detail: bad.length ? `发现历史工具消息：${bad.join(', ')}` : '无历史工具消息' };
}
function checkS3On(reqs) {
  const problems = [];
  for (const r of reqs) {
    const sys = sysText(r);
    const entryCount = (sys.match(new RegExp(catalogEntryRe.source, 'g')) ?? []).length;
    const cat = catalogSection(sys);
    if (entryCount !== 1) problems.push(`${r.turn}#${r.idx} 目录条目数=${entryCount}`);
    const bodyLeak = sentinelCount(cat) > 0 || BODY_SAMPLES.some((s) => cat.includes(s));
    if (bodyLeak) problems.push(`${r.turn}#${r.idx} 目录含资料正文/哨兵`);
  }
  return { pass: problems.length === 0, detail: problems.join('; ') || '目录合规' };
}
function checkS5On(reqs) {
  const problems = [];
  for (const r of reqs) {
    const txt = reqText(r);
    for (const m of [Q.T1, A.T1, Q.T2, A.T2]) if (!txt.includes(m.slice(0, 24))) problems.push(`${r.turn} 缺历史: ${m.slice(0, 16)}…`);
  }
  return { pass: problems.length === 0, detail: problems.join('; ') || '历史主干在' };
}

process.exit(rec.finish() ? 0 : 1);
