// 统一笔记卡片 E2E 专项验收套件（2026-12-01，独立 QA 编写，不改产品代码）
// 覆盖任务 B 全部 10 大场景，全部走真实扩展（dist-migration）+ 无头 Edge + 独立隔离测试库：
//  N1. 聊天生成卡片（真实播种 LLM：glm-5.3-flash）：让模型出笔记 → 气泡内出现 note-card/note-save/note-edit，
//      消息 content === ''（正文只在卡片内），状态行「草稿 · 未存入」。
//  N2. 原位编辑：点 note-edit → 改标题/正文 → 点 note-edit-cancel 弹 ps-toast「已放弃未保存的修改」且原卡不动；
//      再编辑 → note-edit-save → 预览刷新为新标题/正文、editedAt 落盘，刷新页面后仍保留。
//  N3. 存笔记 + 永不覆盖：点 note-save → 隔离 mock vault 落盘 <noteDir><标题>.md（composeNote 格式：
//      frontmatter + H1 + 正文，无 tags:/links:/## 关联笔记），状态行变「已存入」+路径+时间；
//      再次点 note-save → 生成带时间戳的新文件、旧文件内容与字节不变。
//  N4. 自然语言存入 + 3 卡默认目标切换：
//      4a. 说「存入笔记」→ 零模型请求直接写入默认目标；
//      4b. 构造 3 卡（ts 递增）→ 默认目标=卡3；手改第 2 卡保存（更新 editedAt）→ 默认目标切到第 2 卡。
//  N5. 自然语言修改（真实 LLM + mock 契约双验）：
//      5a. mock 模式验发给模型的 system prompt 含【笔记卡片清单】+【默认目标笔记卡片全文】及 tools 含 save_note；
//      5b. 真实 LLM 发出修改指令 → 模型基于默认目标输出完整新卡片，旧卡片保留且各自仍可编辑/存入。
//  N6. 无卡片守卫：无卡片新会话说「存入笔记」→ 不命中快速通道、走模型通道（tools 不含 save_note）、零文件写入、如实回复。
//  N7. B 站合流：restPort 故意置死端口时播种 bili 任务（带字幕）→ 真实 LLM 转写照常完成、卡片落入会话（note.taskId）、
//      任务变 review；通过任务卡点击 & task.locate（模拟通知点击）打开浮窗并定位高亮卡片（is-highlighted）；
//      恢复 mock REST 后点卡片存笔记 → 卡片变 saved、任务回填 done + notePath、原始字幕归档 .ps-raw/ 同步落盘。
//  N8. Obsidian 未连接：restPort 指到死端口再点 note-save → 卡片内 note-card-error 中文友好错误
//      （「无法连接 Obsidian…请确认 Obsidian 与 Local REST API 插件已启动；草稿已保留，可重试」），
//      绝不出现 Failed to fetch，草稿保留；恢复 mock 端口后重存成功、错误清零。
//  N9. 旧入口清理 & 旧会话兼容：
//      - 设置页「笔记与归档」仅保留 note-dir / archive-raw，无 preview-before-write / tag-rules-path 与对应文案；
//      - popup 无 review-editor / btn-preview-toggle / btn-confirm-write，review 任务行展示 review-hint；
//      - 注入含 archived 徽标的旧会话记录，打开面板无 console/page error 且正常渲染 arch-done。
//  N10. 快速通道负例：有卡片会话发送「怎么保存网页」「如何存入笔记？」「保存一下可以吗？」→ 均不触发写入（零新文件，走模型回复）。
//
// 运行：node qa/harness/note-card-e2e-test.mjs
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ISOLATED_VAULT = path.join(ROOT, '.scratch', 'vault-psqa-notecard');
const ISOLATED_PROFILE = path.join(ROOT, 'qa', 'tmp', 'edge-profile-notecard');

// 强制独立 profile（不污染其他套件），先清理隔离测试库
fs.rmSync(ISOLATED_VAULT, { recursive: true, force: true });
fs.mkdirSync(ISOLATED_VAULT, { recursive: true });
process.env.PS_QA_PROFILE = ISOLATED_PROFILE;

const L = await import('./lib.mjs');
const {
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
  seedLlmProfile,
  readLlmApiKey,
  readLlmModel,
} = L;

const rawRec = makeRecorder('note-card-e2e');
let recordedCount = 0;
let fatal = false;
const rec = {
  record(id, pass, detail = '') {
    recordedCount++;
    rawRec.record(id, pass, detail);
  },
  finish() {
    return rawRec.finish();
  },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOTE_DIR = '11_Generate/.ps-qa-notecard/';
const MOCK_REST_KEY = 'qa-isolated-notecard-key';

// ---------- 1. 本地隔离 Obsidian REST Vault Mock（绝不触碰用户 27123 真实库） ----------
const vaultWrites = [];
function decodeRel(raw) {
  const segs = raw.split('/').map((s) => {
    const d = decodeURIComponent(s);
    if (d.includes('..') || d.includes('\\') || d.includes('\0')) throw new Error('bad-segment');
    return d;
  });
  return segs.filter((s) => s !== '' && s !== '.').join('/');
}
const restMock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const reply = (status, body = '', type = 'text/plain; charset=utf-8') => {
    res.writeHead(status, { 'Content-Type': type });
    res.end(body);
  };
  if (url.pathname === '/' || url.pathname === '') return reply(200, 'qa isolated rest vault mock');
  if (req.headers.authorization !== `Bearer ${MOCK_REST_KEY}`) return reply(401, 'unauthorized');
  if (!url.pathname.startsWith('/vault/')) return reply(404);
  let rel = '';
  try {
    rel = decodeRel(url.pathname.slice('/vault/'.length));
  } catch {
    return reply(400);
  }
  const abs = rel ? path.join(ISOLATED_VAULT, rel) : ISOLATED_VAULT;
  if (req.method === 'GET') {
    if (!rel) {
      const names = fs.existsSync(ISOLATED_VAULT) ? fs.readdirSync(ISOLATED_VAULT) : [];
      return reply(
        200,
        JSON.stringify(
          names
            .filter((n) => !n.startsWith('.'))
            .map((n) => (fs.statSync(path.join(ISOLATED_VAULT, n)).isDirectory() ? n + '/' : n)),
        ),
        'application/json',
      );
    }
    let st = null;
    try {
      st = fs.statSync(abs);
    } catch {
      return reply(404);
    }
    if (st.isDirectory()) {
      const names = fs.readdirSync(abs);
      return reply(
        200,
        JSON.stringify(
          names
            .filter((n) => !n.startsWith('.'))
            .map((n) => (fs.statSync(path.join(abs, n)).isDirectory() ? n + '/' : n)),
        ),
        'application/json',
      );
    }
    return reply(200, fs.readFileSync(abs, 'utf8'));
  }
  if (req.method === 'PUT') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (fs.existsSync(abs)) {
        if (req.headers['if-none-match'] === '*') {
          return reply(412, 'Precondition Failed: file exists');
        }
        return reply(500, 'file exists'); // 与真实插件一致：防覆盖
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf8');
      vaultWrites.push({
        rel,
        body,
        ifNoneMatch: req.headers['if-none-match'] ?? null,
        at: Date.now(),
      });
      return reply(204);
    });
    return;
  }
  if (req.method === 'DELETE') {
    if (fs.existsSync(abs)) fs.rmSync(abs, { recursive: true, force: true });
    return reply(204);
  }
  return reply(405);
});
await new Promise((r) => restMock.listen(0, '127.0.0.1', r));
const restPort = restMock.address().port;

// 申请一个必死端口（bind 后立即关闭）用于模拟 Obsidian 未连接
async function getDeadPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}
const deadPort = await getDeadPort();

// ---------- 2. 本地测试网页 + 可控 Mock LLM 服务 ----------
let mockLlmMode = 'chat'; // 'chat' | 'present_draft' | 'save_note_target' | 'text_then_draft'
let mockChatReply = '模拟模型回答：当前请求已按普通问答处理。';
let mockDraftPayload = { title: 'Mock笔记标题', body: '## 要点\n\n- Mock 修改后正文条目' };
let mockSaveTargetArgs = '{}';
// R3 text_then_draft：同一流先输出文字增量（两段），再发 present_note_draft 工具调用
let mockCardTurnText = '';
let mockStreamFirstDelay = 500;
let mockStreamToolDelay = 500;
const mockLlmReqs = [];

const localServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'GET' && url.pathname === '/article') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>架构演进实践：统一笔记卡片指南</title></head><body><article>
      <h1>架构演进实践：统一笔记卡片指南</h1>
      <p>本文介绍如何把分散的笔记预览、编辑与归档流程收敛到统一的内嵌笔记卡片。</p>
      <h2>核心原则</h2>
      <ul>
        <li>单一载体：聊天流中的笔记卡片同时承担预览、原位编辑与存入功能。</li>
        <li>默认目标：同一会话存在多张卡片时，以最近编辑或最新生成的卡片作为默认操作对象。</li>
        <li>永不覆盖：重复存入同名笔记时自动追加时间戳生成新文件，保护已有知识资产。</li>
      </ul>
      <h2>离线韧性</h2>
      <p>转写与整理过程不强依赖本地知识库连接，仅在用户触发存入时检查连接并保留草稿以便重试。</p>
    </article></body></html>`);
    return;
  }
  if (req.method === 'POST' && /\/chat\/completions$/.test(url.pathname)) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch { /* ignore */ }
      mockLlmReqs.push({ at: Date.now(), body: parsed });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (mockLlmMode === 'present_draft') {
        const argsStr = JSON.stringify(mockDraftPayload);
        chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_mock_draft', type: 'function', function: { name: 'present_note_draft', arguments: '' } }] } }] });
        chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsStr } }] } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      } else if (mockLlmMode === 'text_then_draft') {
        // R3：同一流先输出文字增量（两段，段间留采样窗口），再发 present_note_draft 工具调用
        const fullText = mockCardTurnText;
        const cut = Math.max(1, Math.floor(fullText.length / 2));
        const part1 = fullText.slice(0, cut);
        const part2 = fullText.slice(cut);
        const argsStr = JSON.stringify(mockDraftPayload);
        chunk({ choices: [{ delta: { content: part1 } }] });
        setTimeout(() => {
          chunk({ choices: [{ delta: { content: part2 } }] });
          setTimeout(() => {
            chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_mock_text_draft', type: 'function', function: { name: 'present_note_draft', arguments: '' } }] } }] });
            chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsStr } }] } }] });
            chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
            res.write('data: [DONE]\n\n');
            res.end();
          }, mockStreamToolDelay);
        }, mockStreamFirstDelay);
        return;
      } else if (mockLlmMode === 'save_note_target') {
        chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_mock_save', type: 'function', function: { name: 'save_note', arguments: '' } }] } }] });
        chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: mockSaveTargetArgs } }] } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      } else {
        chunk({ choices: [{ delta: { content: mockChatReply } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => localServer.listen(0, '127.0.0.1', r));
const localPort = localServer.address().port;
const ARTICLE_URL = `http://127.0.0.1:${localPort}/article`;

// 检查真实 LLM key 可用性
let realLlmAvailable = false;
let realLlmKey = '';
let realLlmModel = readLlmModel();
const REAL_LLM_BASE = 'https://open.bigmodel.cn/api/paas/v4';
try {
  realLlmKey = readLlmApiKey();
  const probe = await fetch(`${REAL_LLM_BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${realLlmKey}` },
    body: JSON.stringify({ model: realLlmModel, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 }),
  });
  realLlmAvailable = probe.ok;
  console.log(`[env] real LLM (${realLlmModel}) probe status=${probe.status} available=${realLlmAvailable}`);
} catch (e) {
  console.log(`[env] real LLM probe failed: ${String(e)}`);
}

const ctx = await launchEdge({ width: 1280, height: 900 });
// R3-A6 复制快捷键需读取剪贴板内容做精确断言
await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
const pageErrors = [];
const consoleErrors = [];

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  async function setRestTarget(port, archiveRaw = false) {
    await ctrl.evaluate(
      async ({ port, key, dir, archiveRaw }) => {
        const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
        await chrome.storage.local.set({
          'ps.wizardDone': true,
          'ps.settings': {
            ...cur,
            restPort: port,
            restApiKey: key,
            noteDir: dir,
            archiveRawSubtitle: archiveRaw,
            autoExpand: false,
            sessionPerTab: false,
            taskNotifications: false,
          },
        });
      },
      { port, key: MOCK_REST_KEY, dir: NOTE_DIR, archiveRaw },
    );
  }

  async function useRealLlm() {
    if (realLlmAvailable) {
      await seedLlmProfile(ctrl, { baseUrl: REAL_LLM_BASE, apiKey: realLlmKey, model: realLlmModel });
    } else {
      await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${localPort}/v1`, apiKey: 'qa-mock-key', model: 'qa-mock' });
    }
  }

  async function useMockLlm() {
    await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${localPort}/v1`, apiKey: 'qa-mock-key', model: 'qa-mock' });
  }

  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  await ctrl.evaluate(() => chrome.storage.local.set({ 'ps.ui': { floatingVisible: false } }));
  await setRestTarget(restPort, false);
  await useRealLlm();

  // 打开测试文章页并唤起浮窗
  const page = await ctx.newPage();
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  await page.goto(ARTICLE_URL, { waitUntil: 'load' });
  await page.waitForTimeout(1000);
  await page.getByTestId('ps-ball').click({ timeout: 10000 });
  await page.getByTestId('ps-panel').waitFor({ timeout: 10000 });

  async function sendPrompt(text) {
    await page.getByTestId('ps-composer').fill(text);
    await page.getByTestId('btn-send').click();
  }

  async function waitStreamDone(maxMs = 90000) {
    const t0 = Date.now();
    // 先短暂等待流启动或快速通道落盘
    await sleep(350);
    while (Date.now() - t0 < maxMs) {
      const streaming = await page.getByTestId('stream-answer').count();
      const stopBtn = await page.getByTestId('btn-stop').count();
      if (streaming === 0 && stopBtn === 0) return true;
      await sleep(250);
    }
    return false;
  }

  async function getActiveSession() {
    const sid = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId']);
    const map = await readSessionsMap(ctrl);
    return { sid, session: sid ? map[sid] : null };
  }

  // ==================== N1: 聊天生成卡片（真实 LLM） ====================
  {
    if (!realLlmAvailable) {
      mockLlmMode = 'present_draft';
      mockDraftPayload = {
        title: '统一笔记卡片核心架构',
        body: '## 核心原则\n\n- 单一载体承载预览、编辑与存入\n- 默认目标取最近编辑或生成卡片\n- 重复存入自动加时间戳永不覆盖',
      };
    }
    await sendPrompt('请把当前页面整理成一份结构清晰的笔记卡片，包含核心原则和离线韧性要点。');
    const done = await waitStreamDone(90000);
    await page.waitForTimeout(500);
    const cardCount = await page.getByTestId('note-card').count();
    const card = page.getByTestId('note-card').first();
    const hasSaveBtn = (await card.getByTestId('note-save').count()) === 1;
    const hasEditBtn = (await card.getByTestId('note-edit').count()) === 1;
    const statusText = (await card.getByTestId('note-card-status').textContent().catch(() => '')) ?? '';
    const cardBodyText = (await card.getByTestId('note-card-body').textContent().catch(() => '')) ?? '';
    const { session } = await getActiveSession();
    const noteMsg = [...(session?.messages ?? [])].reverse().find((m) => !!m.note);
    // R3 适配：真实模型出卡片时不强制有无伴随文字（content 可为 '' 或同轮文字）。
    // 若该气泡渲染了 note-card-text，其文本不得包含笔记正文大段内容（防模型把正文既写文字又写卡片）。
    const bodyFirstPara = ((noteMsg?.note?.body ?? '').split('\n').map((s) => s.trim()).filter(Boolean).find((s) => !s.startsWith('#')) ?? '');
    const bodyExcerpt = bodyFirstPara.slice(0, 40);
    const textBlockInBubble = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const cards = root?.querySelectorAll('[data-testid="note-card"]') ?? [];
      if (!cards.length) return null;
      const article = cards[cards.length - 1].closest('article.answer');
      if (!article) return null;
      const el = article.querySelector('[data-testid="note-card-text"]');
      return el ? (el.textContent ?? '') : '';
    });
    const textBlockClean =
      textBlockInBubble === null || !bodyExcerpt || !textBlockInBubble.includes(bodyExcerpt);
    const contentIsString = typeof noteMsg?.content === 'string';
    const contentRenderOk =
      !(noteMsg?.content ?? '').trim() || (textBlockInBubble !== null && textBlockInBubble.trim().length > 0);
    const passN1 =
      done &&
      cardCount === 1 &&
      hasSaveBtn &&
      hasEditBtn &&
      statusText.trim() === '未存入' &&
      !statusText.includes('草稿') &&
      cardBodyText.trim().length > 10 &&
      !!noteMsg &&
      contentIsString &&
      contentRenderOk &&
      textBlockClean;
    rec.record(
      'N1-chat-generate-note-card',
      passN1,
      `llm=${realLlmAvailable ? realLlmModel : 'mock'} cards=${cardCount} saveBtn=${hasSaveBtn} editBtn=${hasEditBtn} status="${statusText.trim()}" msgContentLen=${noteMsg?.content?.length ?? -1} textBlock=${textBlockInBubble === null ? '无' : `${textBlockInBubble.trim().length}字`} bodyExcerptInText=${textBlockInBubble !== null && !!bodyExcerpt && textBlockInBubble.includes(bodyExcerpt)} title="${noteMsg?.note?.title ?? ''}"`,
    );
    await shot(page, 'note-card-01-generated.png');
  }

  // ==================== N2: 原位编辑 + 取消 toast + 保存持久化 ====================
  {
    const card = page.getByTestId('note-card').first();
    const origTitle = ((await card.locator('.note-card-title').textContent()) ?? '').trim();
    // 2a. 取消路径：改内容 → 点取消 → toast「已放弃未保存的修改」且内容还原
    await card.getByTestId('note-edit').click();
    await card.getByTestId('note-edit-title').waitFor({ timeout: 5000 });
    await card.getByTestId('note-edit-title').fill('临时放弃标题');
    await card.getByTestId('note-edit-body').fill('这段修改应该被取消放弃。');
    await card.getByTestId('note-edit-cancel').click();
    await page.getByTestId('ps-toast').waitFor({ timeout: 4000 });
    const cancelToast = (await page.getByTestId('ps-toast').textContent().catch(() => '')) ?? '';
    const titleAfterCancel = ((await card.locator('.note-card-title').textContent()) ?? '').trim();
    const formGoneAfterCancel = (await card.getByTestId('note-edit-form').count()) === 0;
    const passN2a = cancelToast.includes('已放弃未保存的修改') && titleAfterCancel === origTitle && formGoneAfterCancel;
    rec.record(
      'N2a-inline-edit-cancel-toast',
      passN2a,
      `toast="${cancelToast.trim()}" titleKept=${titleAfterCancel === origTitle} formGone=${formGoneAfterCancel}`,
    );

    // 2b. 保存路径：改标题与正文 → 点保存 → 预览刷新 + editedAt 落盘 + 页面刷新保留
    const NEW_TITLE = 'QA原位编辑后标题';
    const NEW_BODY = '## 编辑后小节\n\n- 要点Alpha：确认 Markdown 渲染生效\n- 要点Beta：确认持久化不丢失';
    await card.getByTestId('note-edit').click();
    // 复测 BUG-01：点编辑后零等待立即连续改标题与正文，验证 useLayoutEffect 同步初始化 + 不抢焦点
    await card.getByTestId('note-edit-title').fill(NEW_TITLE);
    await card.getByTestId('note-edit-body').fill(NEW_BODY);
    await shot(page, 'note-card-02-editing.png');
    await card.getByTestId('note-edit-save').click();
    await card.getByTestId('note-card-body').waitFor({ timeout: 5000 });
    await page.waitForTimeout(350);
    const titleAfterSave = ((await card.locator('.note-card-title').textContent()) ?? '').trim();
    const bodyHtmlAfterSave = await card.getByTestId('note-card-body').innerHTML();
    const { session: sessAfterEdit } = await getActiveSession();
    const editedMsg = sessAfterEdit?.messages?.find((m) => !!m.note);
    const hasEditedAt = typeof editedMsg?.note?.editedAt === 'number' && editedMsg.note.editedAt > 0;
    // 刷新页面验证持久化
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    const persistedTitle = ((await page.getByTestId('note-card').first().locator('.note-card-title').textContent()) ?? '').trim();
    const persistedBody = ((await page.getByTestId('note-card').first().getByTestId('note-card-body').textContent()) ?? '').trim();
    const passN2b =
      titleAfterSave === NEW_TITLE &&
      bodyHtmlAfterSave.includes('<h2>') &&
      bodyHtmlAfterSave.includes('要点Alpha') &&
      hasEditedAt &&
      persistedTitle === NEW_TITLE &&
      persistedBody.includes('要点Beta');
    rec.record(
      'N2b-inline-edit-save-and-persist',
      passN2b,
      `title="${titleAfterSave}" hasH2=${bodyHtmlAfterSave.includes('<h2>')} editedAt=${editedMsg?.note?.editedAt ?? '无'} persisted=${persistedTitle === NEW_TITLE}`,
    );
    await shot(page, 'note-card-02b-edited.png');
  }

  // ==================== N3: 存笔记 + 防狂点/已存入置灰/编辑重亮/自然语言不锁/If-None-Match:* ====================
  {
    const card = page.getByTestId('note-card').first();
    const saveBtn = card.getByTestId('note-save');
    const writes0 = vaultWrites.length;
    await saveBtn.click();
    await page.waitForFunction(
      () => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const c = root?.querySelector('[data-testid="note-card"]');
        return c?.getAttribute('data-status') === 'saved';
      },
      null,
      { timeout: 15000 },
    );
    await page.waitForTimeout(300);
    const statusText1 = ((await card.getByTestId('note-card-status').textContent()) ?? '').trim();
    const saveBtnDisabled1 = await saveBtn.isDisabled();
    const saveBtnText1 = ((await saveBtn.textContent()) ?? '').trim();
    const firstWrite = vaultWrites[writes0];
    const firstAbs = firstWrite ? path.join(ISOLATED_VAULT, firstWrite.rel) : '';
    const firstContent = firstAbs && fs.existsSync(firstAbs) ? fs.readFileSync(firstAbs, 'utf8') : '';
    const formatOk =
      firstWrite?.rel === `${NOTE_DIR}QA原位编辑后标题.md` &&
      firstWrite?.ifNoneMatch === '*' &&
      firstContent.startsWith('---\n') &&
      firstContent.includes('title: "QA原位编辑后标题"') &&
      firstContent.includes(`source: "${ARTICLE_URL}"`) &&
      firstContent.includes('source_type: web') &&
      firstContent.includes('date: "') &&
      !firstContent.includes('\ntags:') &&
      !firstContent.includes('\nlinks:') &&
      !firstContent.includes('## 关联笔记') &&
      firstContent.includes('\n# QA原位编辑后标题\n') &&
      firstContent.includes('要点Alpha');
    const statusOk1 =
      statusText1.includes('已存入') &&
      statusText1.includes('QA原位编辑后标题.md') &&
      /\d{2}-\d{2}\s+\d{2}:\d{2}/.test(statusText1) &&
      saveBtnDisabled1 === true &&
      saveBtnText1 === '已存入';
    rec.record(
      'N3a-save-note-compose-format-and-button-locked',
      formatOk && statusOk1,
      `rel="${firstWrite?.rel ?? '无'}" inm=${firstWrite?.ifNoneMatch} formatOk=${formatOk} status="${statusText1}" btnDisabled=${saveBtnDisabled1} btnText="${saveBtnText1}"`,
    );
    await shot(page, 'note-card-03-saved.png');

    // 3b. 已存入置灰态连点按钮不产生额外文件
    const writesBeforeSpam = vaultWrites.length;
    await saveBtn.click({ force: true });
    await saveBtn.click({ force: true });
    await saveBtn.click({ force: true });
    await page.waitForTimeout(500);
    rec.record(
      'N3b-saved-button-disabled-ignores-clicks',
      vaultWrites.length === writesBeforeSpam && (await saveBtn.isDisabled()),
      `writes=${writesBeforeSpam}→${vaultWrites.length} disabled=${await saveBtn.isDisabled()}`,
    );

    // 3c. 点「编辑」一字不改直接点「保存」→ toast「内容未修改」，按钮依然保持 disabled「已存入」
    await card.getByTestId('note-edit').click();
    await card.getByTestId('note-edit-form').waitFor({ timeout: 5000 });
    await card.getByTestId('note-edit-save').click();
    await card.getByTestId('note-card-body').waitFor({ timeout: 5000 });
    await page.getByTestId('ps-toast').waitFor({ timeout: 4000 });
    const noopToast = ((await page.getByTestId('ps-toast').textContent()) ?? '').trim();
    const noopStillDisabled = await saveBtn.isDisabled();
    const noopBtnText = ((await saveBtn.textContent()) ?? '').trim();
    const noopCardStatus = await card.getAttribute('data-status');
    rec.record(
      'N3c-noop-edit-keeps-saved-locked',
      noopToast.includes('内容未修改') && noopStillDisabled && noopBtnText === '已存入' && noopCardStatus === 'saved',
      `toast="${noopToast}" disabled=${noopStillDisabled} btn="${noopBtnText}" status=${noopCardStatus}`,
    );

    // 3d. 点「编辑」修改正文并点「保存」→ 状态行「未存入（有新修改）」且保留上次路径与「打开笔记」，
    //     note-save 重新启用并恢复「存笔记」；再次点击存入第 2 份带时间戳副本、旧文件字节不变、按钮再次置灰「已存入」
    await card.getByTestId('note-edit').click();
    await card.getByTestId('note-edit-form').waitFor({ timeout: 5000 });
    const curBodyVal = await card.getByTestId('note-edit-body').inputValue();
    await card.getByTestId('note-edit-body').fill(`${curBodyVal}\n- 0.3.3二次修改条目`);
    await card.getByTestId('note-edit-save').click();
    await card.getByTestId('note-card-body').waitFor({ timeout: 5000 });
    await page.waitForTimeout(300);
    const dirtyStatusText = ((await card.getByTestId('note-card-status').textContent()) ?? '').trim();
    const dirtyOpenBtnVisible = await card.getByTestId('note-open').isVisible();
    const dirtySaveEnabled = !(await saveBtn.isDisabled());
    const dirtySaveText = ((await saveBtn.textContent()) ?? '').trim();
    const dirtyStateOk =
      dirtyStatusText.includes('未存入（有新修改）') &&
      dirtyStatusText.includes('QA原位编辑后标题.md') &&
      dirtyOpenBtnVisible &&
      dirtySaveEnabled &&
      dirtySaveText === '存笔记';

    const writesBefore2 = vaultWrites.length;
    await saveBtn.click();
    await page.waitForFunction(
      () => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const c = root?.querySelector('[data-testid="note-card"]');
        return c?.getAttribute('data-status') === 'saved';
      },
      null,
      { timeout: 15000 },
    );
    await page.waitForTimeout(300);
    const secondWrite = vaultWrites[writesBefore2];
    const secondAbs = secondWrite ? path.join(ISOLATED_VAULT, secondWrite.rel) : '';
    const secondContent = secondAbs && fs.existsSync(secondAbs) ? fs.readFileSync(secondAbs, 'utf8') : '';
    const firstStillSameAfter2 = firstAbs && fs.readFileSync(firstAbs, 'utf8') === firstContent;
    const distinctWithTs2 =
      !!secondWrite &&
      secondWrite.ifNoneMatch === '*' &&
      secondWrite.rel !== firstWrite?.rel &&
      /QA原位编辑后标题-\d{8}-\d{6}(-\d+)?\.md$/.test(secondWrite.rel) &&
      secondContent.includes('0.3.3二次修改条目');
    const relockedAfter2 = (await saveBtn.isDisabled()) && ((await saveBtn.textContent()) ?? '').trim() === '已存入';
    rec.record(
      'N3d-edit-reenables-save-and-creates-second-copy',
      dirtyStateOk && distinctWithTs2 && firstStillSameAfter2 && relockedAfter2,
      `dirtyOk=${dirtyStateOk} dirtyStatus="${dirtyStatusText}" openVis=${dirtyOpenBtnVisible} second="${secondWrite?.rel ?? '无'}" inm=${secondWrite?.ifNoneMatch} firstUntouched=${firstStillSameAfter2} relocked=${relockedAfter2}`,
    );

    // 3e. 按钮置灰「已存入」状态下，自然语言「存入笔记」走模型通道调 save_note 不拦截 → 另存第 3 份带时间戳副本，前两份文件保持原样
    await useMockLlm();
    mockLlmMode = 'save_note_target';
    mockSaveTargetArgs = '{}';
    const llmCountBefore3e = mockLlmReqs.length;
    const writesBefore3 = vaultWrites.length;
    const lockedBeforeNl = await saveBtn.isDisabled();
    await sendPrompt('存入笔记');
    await waitStreamDone(20000);
    const t3 = Date.now();
    while (vaultWrites.length <= writesBefore3 && Date.now() - t3 < 15000) await sleep(150);
    await page.waitForTimeout(400);
    const llmCountAfter3e = mockLlmReqs.length;
    const req3eTools = (mockLlmReqs[llmCountBefore3e]?.body?.tools ?? []).map((t) => t?.function?.name);
    const thirdWrite = vaultWrites[writesBefore3];
    const thirdAbs = thirdWrite ? path.join(ISOLATED_VAULT, thirdWrite.rel) : '';
    const thirdExists = thirdAbs && fs.existsSync(thirdAbs);
    const firstStillSameAfter3 = firstAbs && fs.readFileSync(firstAbs, 'utf8') === firstContent;
    const secondStillSameAfter3 = secondAbs && fs.readFileSync(secondAbs, 'utf8') === secondContent;
    const distinctThird =
      !!thirdWrite &&
      thirdWrite.ifNoneMatch === '*' &&
      thirdWrite.rel !== firstWrite?.rel &&
      thirdWrite.rel !== secondWrite?.rel &&
      /QA原位编辑后标题-\d{8}-\d{6}(-\d+)?\.md$/.test(thirdWrite.rel);
    rec.record(
      'N3e-nl-save-unblocked-when-button-locked-creates-third-copy',
      lockedBeforeNl &&
        llmCountAfter3e === llmCountBefore3e + 1 &&
        req3eTools.includes('save_note') &&
        !!thirdExists &&
        distinctThird &&
        firstStillSameAfter3 &&
        secondStillSameAfter3,
      `lockedBefore=${lockedBeforeNl} llmReqs=${llmCountBefore3e}→${llmCountAfter3e} hasSaveTool=${req3eTools.includes('save_note')} third="${thirdWrite?.rel ?? '无'}" inm=${thirdWrite?.ifNoneMatch} f1Untouched=${firstStillSameAfter3} f2Untouched=${secondStillSameAfter3}`,
    );
  }

  // ==================== N4: 自然语言存入（0.3.4 统一走模型 save_note 工具）+ 3 卡默认目标切换 ====================
  {
    await useMockLlm();
    mockLlmMode = 'save_note_target';
    mockSaveTargetArgs = '{}';
    const { sid } = await getActiveSession();
    const baseTs = Date.now() - 10000;
    // 构造 3 张卡片会话（卡1 < 卡2 < 卡3）
    await writeSessionRecord(ctrl, {
      id: sid,
      title: '多卡片默认目标会话',
      createdAt: baseTs - 5000,
      updatedAt: baseTs + 3000,
      messages: [
        { role: 'user', content: '生成三张卡片测试默认目标', ts: baseTs - 4000 },
        {
          role: 'assistant',
          content: '',
          ts: baseTs + 1000,
          mid: 'm_n4_c1',
          note: { title: 'N4卡片一', body: '正文标记_CARD_ONE', sourceUrl: ARTICLE_URL, sourceType: 'web', status: 'draft' },
        },
        {
          role: 'assistant',
          content: '',
          ts: baseTs + 2000,
          mid: 'm_n4_c2',
          note: { title: 'N4卡片二', body: '正文标记_CARD_TWO_ORIG', sourceUrl: ARTICLE_URL, sourceType: 'web', status: 'draft' },
        },
        {
          role: 'assistant',
          content: '',
          ts: baseTs + 3000,
          mid: 'm_n4_c3',
          note: { title: 'N4卡片三', body: '正文标记_CARD_THREE', sourceUrl: ARTICLE_URL, sourceType: 'web', status: 'draft' },
        },
      ],
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await page.locator('[data-testid="note-card"]').nth(2).waitFor({ timeout: 8000 });

    // 4a. 说「存入笔记」→ 走模型通道调用 save_note 写入默认目标（卡3）
    const llmCount0 = mockLlmReqs.length;
    const writes0 = vaultWrites.length;
    await sendPrompt('存入笔记');
    await waitStreamDone(20000);
    const t0 = Date.now();
    while (vaultWrites.length <= writes0 && Date.now() - t0 < 10000) await sleep(150);
    await page.waitForTimeout(400);
    const llmCount1 = mockLlmReqs.length;
    const tools4a = (mockLlmReqs[llmCount0]?.body?.tools ?? []).map((t) => t?.function?.name);
    const w4a = vaultWrites[writes0];
    const passN4a =
      llmCount1 === llmCount0 + 1 &&
      tools4a.includes('save_note') &&
      !!w4a &&
      w4a.rel.includes('N4卡片三') &&
      w4a.body.includes('正文标记_CARD_THREE');
    rec.record(
      'N4a-model-save-note-hits-latest-card3',
      passN4a,
      `llmReqs=${llmCount0}→${llmCount1} hasSaveTool=${tools4a.includes('save_note')} wrote="${w4a?.rel ?? '无'}"`,
    );

    // 4b. 手动原位编辑保存第 2 张卡（更新 editedAt 为最大）→ 再说「存入笔记」→ 走模型 save_note 切换写入第 2 张卡
    const card2 = page.locator('[data-testid="note-card"][data-mid="m_n4_c2"]');
    await card2.getByTestId('note-edit').click();
    // 复测 BUG-01：点编辑后零等待立即连填标题和正文，验证 rAF 不把焦点从正文框抢回标题框
    await card2.getByTestId('note-edit-title').fill('N4卡片二已手改');
    await card2.getByTestId('note-edit-body').fill('正文标记_CARD_TWO_EDITED');
    await card2.getByTestId('note-edit-save').click();
    await card2.getByTestId('note-card-body').waitFor({ timeout: 5000 });
    await page.waitForTimeout(350);

    const llmCount2 = mockLlmReqs.length;
    const writes1 = vaultWrites.length;
    await sendPrompt('存入笔记');
    await waitStreamDone(20000);
    const t1 = Date.now();
    while (vaultWrites.length <= writes1 && Date.now() - t1 < 10000) await sleep(150);
    await page.waitForTimeout(400);
    const llmCount3 = mockLlmReqs.length;
    const w4b = vaultWrites[writes1];
    const passN4b =
      llmCount3 === llmCount2 + 1 &&
      !!w4b &&
      w4b.rel.includes('N4卡片二已手改') &&
      w4b.body.includes('正文标记_CARD_TWO_EDITED');
    rec.record(
      'N4b-default-target-switches-after-manual-edit',
      passN4b,
      `llmReqs=${llmCount2}→${llmCount3} wrote="${w4b?.rel ?? '无'}"`,
    );
    await shot(page, 'note-card-04-multi-card-default.png');
  }

  // ==================== N5: 自然语言修改（系统提示清单契约 + 真实 LLM 输出新卡且旧卡保留 + save_note 显式目标） ====================
  {
    // 5a. Mock 模式先精确验证 system prompt 注入【笔记卡片清单】+ 默认目标全文（当前默认目标 = N4卡片二已手改），且 tools 含 save_note
    await useMockLlm();
    mockLlmMode = 'present_draft';
    mockDraftPayload = { title: 'N5修订卡Mock', body: '## 修订后要点\n\n- 基于卡片二修订' };
    const reqsBefore5a = mockLlmReqs.length;
    await sendPrompt('请把默认目标笔记卡片增加一个修订总结段，输出完整新卡片。');
    await waitStreamDone(20000);
    await page.waitForTimeout(400);
    const req5a = mockLlmReqs[reqsBefore5a]?.body;
    const sys5a = req5a?.messages?.[0]?.content ?? '';
    const tools5a = (req5a?.tools ?? []).map((t) => t?.function?.name);
    const hasCardList = sys5a.includes('【笔记卡片清单】') && sys5a.includes('N4卡片二已手改') && sys5a.includes('默认目标');
    const hasDefaultBody = sys5a.includes('【默认目标笔记卡片全文｜N4卡片二已手改】') && sys5a.includes('正文标记_CARD_TWO_EDITED');
    const hasSaveTool = tools5a.includes('save_note') && tools5a.includes('present_note_draft');
    const cardCount5a = await page.getByTestId('note-card').count();
    rec.record(
      'N5a-nl-modify-context-and-tools-contract',
      hasCardList && hasDefaultBody && hasSaveTool && cardCount5a === 4,
      `list=${hasCardList} defaultBody=${hasDefaultBody} tools=${JSON.stringify(tools5a)} cards=${cardCount5a}`,
    );

    // 4c. 模型通道 save_note 指定 target="1"（非默认目标）→ 精确写入第 1 张卡片
    mockLlmMode = 'save_note_target';
    mockSaveTargetArgs = JSON.stringify({ target: '1' });
    const writes2 = vaultWrites.length;
    await sendPrompt('请把第1张笔记卡片存入到我的知识库里面');
    await waitStreamDone(20000);
    await page.waitForTimeout(400);
    const w4c = vaultWrites[writes2];
    const passN4c = !!w4c && w4c.rel.includes('N4卡片一') && w4c.body.includes('正文标记_CARD_ONE');
    rec.record(
      'N4c-save-note-tool-explicit-target-index',
      passN4c,
      `wrote="${w4c?.rel ?? '无'}"`,
    );
    mockLlmMode = 'chat';

    // 5b. 真实 LLM 发出自然语言修改 → 产出完整新卡片，且旧卡片（N4卡片一）仍在且可独立点存笔记
    await useRealLlm();
    const cardsBefore5b = await page.getByTestId('note-card').count();
    await sendPrompt('把刚才最新的笔记卡片改写成包含「核心结论」与「行动项」两节的完整新笔记卡片，请直接调用工具输出新卡片。');
    const done5b = await waitStreamDone(90000);
    await page.waitForTimeout(500);
    const cardsAfter5b = await page.getByTestId('note-card').count();
    // 校验旧卡（卡1，已在 N4c 存入并置灰）仍在 DOM 中，编辑后重新解锁并可独立存入
    const card1 = page.locator('[data-testid="note-card"][data-mid="m_n4_c1"]');
    const card1StillThere = (await card1.count()) === 1;
    const writesBeforeCard1 = vaultWrites.length;
    if (card1StillThere) {
      await card1.getByTestId('note-edit').click();
      await card1.getByTestId('note-edit-form').waitFor({ timeout: 5000 });
      await card1.getByTestId('note-edit-body').fill('正文标记_CARD_ONE_N5B编辑');
      await card1.getByTestId('note-edit-save').click();
      await card1.getByTestId('note-card-body').waitFor({ timeout: 5000 });
      await card1.getByTestId('note-save').click();
      const t0 = Date.now();
      while (vaultWrites.length <= writesBeforeCard1 && Date.now() - t0 < 12000) await sleep(150);
      await page.waitForTimeout(300);
    }
    const card1Saved = card1StillThere && vaultWrites[writesBeforeCard1]?.rel?.includes('N4卡片一');
    rec.record(
      'N5b-nl-modify-new-card-and-old-card-usable',
      done5b && cardsAfter5b === cardsBefore5b + 1 && card1StillThere && !!card1Saved,
      `llm=${realLlmAvailable ? realLlmModel : 'mock'} cards=${cardsBefore5b}→${cardsAfter5b} oldCard1Saved=${!!card1Saved}`,
    );
    await shot(page, 'note-card-05-nl-modified.png');
  }

  // ==================== N6: 无卡片守卫 ====================
  {
    await useMockLlm();
    mockLlmMode = 'chat';
    mockChatReply = '当前会话还没有笔记卡片，你可以先让我整理一份笔记再存入。';
    await page.getByTestId('btn-new-chat').click();
    await page.waitForTimeout(400);
    const reqs0 = mockLlmReqs.length;
    const writes0 = vaultWrites.length;
    await sendPrompt('存入笔记');
    await waitStreamDone(20000);
    await page.waitForTimeout(400);
    const req6 = mockLlmReqs[reqs0]?.body;
    const tools6 = (req6?.tools ?? []).map((t) => t?.function?.name);
    const noSaveNoteTool = Array.isArray(tools6) && !tools6.includes('save_note') && tools6.includes('present_note_draft');
    const lastAnswer = ((await page.locator('article.answer').last().textContent()) ?? '').trim();
    const passN6 =
      mockLlmReqs.length === reqs0 + 1 &&
      vaultWrites.length === writes0 &&
      noSaveNoteTool &&
      lastAnswer.includes('还没有笔记卡片');
    rec.record(
      'N6-no-card-guard',
      passN6,
      `llmReqs=${reqs0}→${mockLlmReqs.length} vaultWrites=${writes0}→${vaultWrites.length} tools=${JSON.stringify(tools6)}`,
    );
  }

  // ==================== N10: 负例（疑问句 + 「不要了」「放弃」统一走模型通道、不写文件且不误杀其他会话待处理任务） ====================
  {
    await useMockLlm();
    mockLlmMode = 'chat';
    mockChatReply = '普通问答回复：已收到，未执行写入或取消其他任务。';
    const { sid } = await getActiveSession();
    const cur = (await readSessionsMap(ctrl))[sid];
    cur.messages.push({
      role: 'assistant',
      content: '',
      ts: Date.now(),
      mid: 'm_n10_card',
      note: { title: 'N10守卫测试卡', body: '不应被疑问句误写', sourceUrl: ARTICLE_URL, sourceType: 'web', status: 'draft' },
    });
    await writeSessionRecord(ctrl, cur);
    // 在另一会话中播种一条待处理（review）任务，验证当前会话发「不要了」「放弃」绝不跨会话误杀
    const OTHER_TASK_ID = 't_qa_n10_other_pending';
    await writeTaskRecord(ctrl, {
      id: OTHER_TASK_ID,
      kind: 'bili',
      bvid: 'BV1N10OTHER1',
      page: 1,
      title: '其他会话待处理任务',
      status: 'review',
      createdAt: Date.now() - 2000,
      updatedAt: Date.now() - 1000,
      attempts: 1,
      pageUrl: 'https://www.bilibili.com/video/BV1N10OTHER1',
      sessionId: 's_other_session_n10',
      noteTitle: '其他会话待处理任务',
      noteBody: '其他会话任务正文',
      steps: [{ at: Date.now() - 2000, event: '入队', detail: '其他会话任务' }],
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(900);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    const negPhrases = ['怎么保存网页', '如何存入笔记？', '保存一下可以吗？', '不要了', '放弃'];
    const writesBefore = vaultWrites.length;
    const reqsBefore = mockLlmReqs.length;
    for (const q of negPhrases) {
      await sendPrompt(q);
      await waitStreamDone(15000);
      await page.waitForTimeout(250);
    }
    const cardStatus = await page.locator('[data-testid="note-card"][data-mid="m_n10_card"]').getAttribute('data-status');
    const otherTaskAfter = (await readTasksMap(ctrl))[OTHER_TASK_ID];
    const passN10 =
      vaultWrites.length === writesBefore &&
      mockLlmReqs.length === reqsBefore + negPhrases.length &&
      cardStatus === 'draft' &&
      otherTaskAfter?.status === 'review';
    rec.record(
      'N10-negative-questions-and-discard-no-cross-session-cancel',
      passN10,
      `writes=${writesBefore}→${vaultWrites.length} llmReqs=${reqsBefore}→${mockLlmReqs.length}(want +${negPhrases.length}) cardStatus=${cardStatus} otherTaskStatus=${otherTaskAfter?.status}`,
    );
    await clearTaskStorage(ctrl);
  }

  // ==================== N8: Obsidian 未连接（中文错误、无 Failed to fetch、草稿保留、恢复重存） ====================
  {
    await setRestTarget(deadPort, false);
    const card = page.locator('[data-testid="note-card"][data-mid="m_n10_card"]');
    await card.getByTestId('note-save').click();
    await card.getByTestId('note-card-error').waitFor({ timeout: 15000 });
    const errText = ((await card.getByTestId('note-card-error').textContent()) ?? '').trim();
    const statusWhileFail = await card.getAttribute('data-status');
    const bodyKept = ((await card.getByTestId('note-card-body').textContent()) ?? '').includes('不应被疑问句误写');
    const keepHintMatches = errText.match(/已保留/g) ?? [];
    const draftWordCount = (errText.match(/草稿/g) ?? []).length;
    const fetchWordCount = (errText.match(/failed to fetch/gi) ?? []).length;
    const friendlyCn =
      errText.includes('无法连接 Obsidian') &&
      errText.includes('Local REST API') &&
      errText.includes('笔记内容已保留，可重试') &&
      keepHintMatches.length === 1 &&
      draftWordCount === 0 &&
      fetchWordCount === 0;
    await shot(page, 'note-card-08-obsidian-offline-error.png');
    rec.record(
      'N8a-obsidian-disconnected-friendly-error',
      friendlyCn && statusWhileFail === 'draft' && bodyKept,
      `status=${statusWhileFail} bodyKept=${bodyKept} keepCount=${keepHintMatches.length} draftCount=${draftWordCount} fetchCount=${fetchWordCount} err="${errText}"`,
    );

    // 8a-nl：自然语言「存入笔记」经模型通道调用 save_note 在死端口离线时，回执同样为「笔记内容已保留，可重试」且不重复
    mockLlmMode = 'save_note_target';
    mockSaveTargetArgs = '{}';
    await sendPrompt('存入笔记');
    await waitStreamDone(20000);
    await page.waitForTimeout(400);
    mockLlmMode = 'chat';
    const quickOfflineErr = ((await page.locator('article.answer').last().textContent()) ?? '').trim();
    const quickKeepMatches = quickOfflineErr.match(/已保留/g) ?? [];
    const quickDraftCount = (quickOfflineErr.match(/草稿/g) ?? []).length;
    const quickFetchCount = (quickOfflineErr.match(/failed to fetch/gi) ?? []).length;
    rec.record(
      'N8a2-model-save-offline-no-dup-hint',
      quickOfflineErr.includes('无法连接 Obsidian') &&
        quickOfflineErr.includes('笔记内容已保留，可重试') &&
        quickKeepMatches.length === 1 &&
        quickDraftCount === 0 &&
        quickFetchCount === 0,
      `keepCount=${quickKeepMatches.length} draftCount=${quickDraftCount} fetchCount=${quickFetchCount} reply="${quickOfflineErr.slice(0, 100)}"`,
    );

    // 恢复 mock REST 端口后重存成功
    await setRestTarget(restPort, false);
    const writes0 = vaultWrites.length;
    await card.getByTestId('note-save').click();
    await page.waitForFunction(
      () => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const c = root?.querySelector('[data-testid="note-card"][data-mid="m_n10_card"]');
        return c?.getAttribute('data-status') === 'saved';
      },
      null,
      { timeout: 15000 },
    );
    await page.waitForTimeout(300);
    const errGone = (await card.getByTestId('note-card-error').count()) === 0;
    const savedOnRetry = vaultWrites.length > writes0 && vaultWrites[writes0].rel.includes('N10守卫测试卡');
    rec.record(
      'N8b-obsidian-reconnect-retry-succeeds',
      errGone && !!savedOnRetry,
      `errGone=${errGone} rel="${vaultWrites[writes0]?.rel ?? '无'}"`,
    );
  }

  // ==================== N7: B 站合流（离线转写照常完成→落卡片→任务卡点击/task.locate 定位高亮→存入回填 done+notePath） ====================
  {
    // 故意在 Obsidian 未连接（死端口）下跑 B 站转写，验证「连接 Obsidian 推迟到存入时刻，未连接时转写照常完成」
    await setRestTarget(deadPort, true);
    await useRealLlm();
    if (!realLlmAvailable) {
      mockLlmMode = 'chat';
      mockChatReply = '## 视频核心内容\n\n- B站转写合流测试第一点：离线也能顺利完成转写\n- B站转写合流测试第二点：卡片直接落入会话';
    }
    const BILI_TASK_ID = 't_qa_notecard_bili';
    const BILI_SESS_ID = 's_qa_notecard_bili';
    const now7 = Date.now();
    await writeSessionRecord(ctrl, {
      id: BILI_SESS_ID,
      title: 'B站合流目标会话',
      createdAt: now7 - 5000,
      updatedAt: now7 - 3000,
      messages: [
        { role: 'user', content: '帮我把这个 B 站视频转成笔记', ts: now7 - 4000 },
        { role: 'assistant', content: '已开始转写《B站合流测试视频》', ts: now7 - 3500, mid: 'm_bili_ack' },
      ],
    });
    await writeTaskRecord(ctrl, {
      id: BILI_TASK_ID,
      kind: 'bili',
      bvid: 'BV1QANOTECARD',
      page: 1,
      title: 'B站合流测试视频',
      status: 'waiting-rest',
      createdAt: now7 - 3000,
      updatedAt: now7 - 3000,
      attempts: 0,
      pageUrl: 'https://www.bilibili.com/video/BV1QANOTECARD',
      sessionId: BILI_SESS_ID,
      subtitleLang: '中文（人工）',
      subtitle: [
        { from: 0, to: 10, content: '大家好，今天讲三个关于本地知识库工作流的实践经验。' },
        { from: 10, to: 25, content: '第一点，视频转写与整理不应该强依赖本地笔记软件启动。' },
        { from: 25, to: 45, content: '第二点，笔记草稿统一沉淀成聊天内卡片，方便随时追问修改。' },
        { from: 45, to: 60, content: '第三点，只有最后点击存入才真正落盘，且永不覆盖已有笔记。' },
      ],
      steps: [{ at: now7 - 3000, event: '入队', detail: 'B站合流测试视频' }],
    });
    // 经 task.retry 触发管线转写（真实 LLM，Obsidian 处于死端口离线状态）
    const kickRes = await ctrl.evaluate(
      async (tid) => chrome.runtime.sendMessage({ type: 'task.retry', taskId: tid }),
      BILI_TASK_ID,
    );
    let biliTask = null;
    for (let i = 0; i < 150; i++) {
      biliTask = (await readTasksMap(ctrl))[BILI_TASK_ID];
      if (biliTask && ['review', 'failed', 'done'].includes(biliTask.status)) break;
      await sleep(500);
    }
    const biliSess = (await readSessionsMap(ctrl))[BILI_SESS_ID];
    const biliCardMsg = (biliSess?.messages ?? []).find((m) => m.note?.taskId === BILI_TASK_ID);
    const passN7a =
      kickRes?.ok === true &&
      biliTask?.status === 'review' &&
      !!biliCardMsg &&
      biliCardMsg.content === '' &&
      biliCardMsg.note?.status === 'draft' &&
      (biliCardMsg.note?.body?.trim().length ?? 0) > 10;
    rec.record(
      'N7a-bili-transcribe-offline-lands-card',
      passN7a,
      `taskStatus=${biliTask?.status} err=${biliTask?.error ?? '无'} cardMid=${biliCardMsg?.mid ?? '无'} bodyLen=${biliCardMsg?.note?.body?.length ?? 0}`,
    );

    // 7b. 留在其他会话时，从任务列表层点击该 B 站任务卡 → 自动切会话并定位高亮对应卡片
    await page.getByTestId('btn-menu').click();
    await page.getByTestId('ps-menu').waitFor({ timeout: 4000 });
    await page.getByTestId('btn-tasks').click();
    await page.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
    await page
      .locator(`[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="${BILI_TASK_ID}"] .task-open`)
      .click();
    const biliCardLoc = page.locator(`[data-testid="note-card"][data-note-task-id="${BILI_TASK_ID}"]`);
    await biliCardLoc.waitFor({ timeout: 8000 });
    await page.waitForTimeout(250);
    const highlightedByClick = await biliCardLoc.evaluate((el) => el.classList.contains('is-highlighted')).catch(() => false);
    await shot(page, 'note-card-07-bili-located.png');

    // 7c. 收起面板后，由 SW 侧模拟通知点击发送 task.locate → 自动展开浮窗并定位高亮卡片
    await page.getByTestId('btn-collapse').click();
    await page.waitForTimeout(400);
    const collapsedBeforeLocate = (await page.getByTestId('ps-panel').count()) === 0;
    // 切到别的会话以验证 task.locate 跨会话切换 + 展开浮窗
    await ctrl.evaluate(async (tid) => {
      const tabs = await chrome.tabs.query({});
      const target = tabs.find((t) => (t.url ?? '').includes('/article'));
      if (target?.id) {
        await chrome.tabs.sendMessage(target.id, { type: 'ui.show' }).catch(() => undefined);
        await chrome.tabs.sendMessage(target.id, { type: 'task.locate', taskId: tid }).catch(() => undefined);
      }
    }, BILI_TASK_ID);
    await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await biliCardLoc.waitFor({ timeout: 8000 });
    await page.waitForTimeout(250);
    const highlightedByLocate = await biliCardLoc.evaluate((el) => el.classList.contains('is-highlighted')).catch(() => false);
    rec.record(
      'N7b-task-click-and-locate-highlight',
      highlightedByClick && collapsedBeforeLocate && highlightedByLocate,
      `clickHighlight=${highlightedByClick} collapsed=${collapsedBeforeLocate} locateHighlight=${highlightedByLocate}`,
    );

    // 7d. 恢复 mock REST（archiveRawSubtitle=true）→ 点卡片存笔记 → 卡片变 saved、任务回填 done + notePath、原始字幕同步归档
    await setRestTarget(restPort, true);
    const writes0 = vaultWrites.length;
    await biliCardLoc.getByTestId('note-save').click();
    await page.waitForFunction(
      (tid) => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const c = root?.querySelector(`[data-testid="note-card"][data-note-task-id="${tid}"]`);
        return c?.getAttribute('data-status') === 'saved';
      },
      BILI_TASK_ID,
      { timeout: 15000 },
    );
    await page.waitForTimeout(500);
    const biliTaskDone = (await readTasksMap(ctrl))[BILI_TASK_ID];
    const newWrites = vaultWrites.slice(writes0);
    const rawArchived = newWrites.some((w) => w.rel.includes('.ps-raw/'));
    const noteWritten = !!biliTaskDone?.notePath && fs.existsSync(path.join(ISOLATED_VAULT, biliTaskDone.notePath));
    rec.record(
      'N7c-bili-card-save-backfills-task-done-and-raw-subtitle',
      biliTaskDone?.status === 'done' && noteWritten && rawArchived,
      `taskStatus=${biliTaskDone?.status} notePath="${biliTaskDone?.notePath ?? ''}" rawArchived=${rawArchived}`,
    );
  }

  // ==================== N9: 旧入口清理核验 + 旧会话记录（含 archived 徽标）兼容性 ====================
  {
    // 9a. 设置页清理核验
    await ctrl.reload({ waitUntil: 'domcontentloaded' });
    await ctrl.getByTestId('settings-nav-notes').waitFor({ timeout: 8000 });
    await ctrl.getByTestId('settings-nav-notes').click();
    await sleep(300);
    const hasNoteDir = await ctrl.getByTestId('note-dir').isVisible();
    const hasArchiveRaw = await ctrl.getByTestId('archive-raw').isVisible();
    const noPreviewBeforeWrite = (await ctrl.getByTestId('preview-before-write').count()) === 0;
    const noTagRulesPath = (await ctrl.getByTestId('tag-rules-path').count()) === 0;
    const notesText = (await ctrl.locator('body').textContent()) ?? '';
    const noLegacyLabels = !notesText.includes('写入前预览确认') && !notesText.includes('打标规则');
    await shot(ctrl, 'note-card-09a-options-notes.png');
    rec.record(
      'N9a-options-legacy-removed',
      hasNoteDir && hasArchiveRaw && noPreviewBeforeWrite && noTagRulesPath && noLegacyLabels,
      `noteDir=${hasNoteDir} archiveRaw=${hasArchiveRaw} noPreview=${noPreviewBeforeWrite} noTagRules=${noTagRulesPath} noLabels=${noLegacyLabels}`,
    );

    // 9b. popup 无编辑器，review 行展示卡片提示语义
    await writeTaskRecord(ctrl, {
      id: 't_qa_n9_rev',
      kind: 'bili',
      bvid: 'BV1N9REV00000',
      page: 1,
      title: 'N9弹窗待确认卡片提示',
      status: 'review',
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
      attempts: 1,
      pageUrl: 'https://www.bilibili.com/video/BV1N9REV00000',
    });
    const pop = await openExtPage(ctx, extId, 'popup.html');
    await pop.getByTestId('popup-queue').waitFor({ timeout: 8000 });
    await sleep(400);
    const popNoEditor =
      (await pop.getByTestId('review-editor').count()) === 0 &&
      (await pop.getByTestId('btn-preview-toggle').count()) === 0 &&
      (await pop.getByTestId('btn-confirm-write').count()) === 0;
    const popRevHint =
      ((await pop
        .locator('[data-testid="task-row"][data-status="review"] [data-testid="review-hint"]')
        .first()
        .textContent()
        .catch(() => '')) ?? '').trim();
    await shot(pop, 'note-card-09b-popup-no-editor.png');
    await pop.close();
    rec.record(
      'N9b-popup-no-editor-card-hint',
      popNoEditor && popRevHint.includes('笔记卡片已在页面聊天中生成'),
      `noEditor=${popNoEditor} hint="${popRevHint}"`,
    );

    // 9c. 旧会话记录（含 archived 徽标旧消息）打开不报错
    const errsBefore9c = pageErrors.length;
    const LEGACY_SID = 's_qa_legacy_archived';
    await writeSessionRecord(ctrl, {
      id: LEGACY_SID,
      title: '旧版归档兼容会话',
      createdAt: Date.now() - 86400e3,
      updatedAt: Date.now() - 3600e3,
      messages: [
        { role: 'user', content: '旧版提问内容', ts: Date.now() - 86300e3 },
        {
          role: 'assistant',
          content: '旧版普通回复正文，带有旧 archived 归档字段。',
          ts: Date.now() - 86200e3,
          mid: 'm_legacy_arch',
          archived: { taskId: 't_old_arch', notePath: `${NOTE_DIR}旧版已归档笔记.md` },
        },
      ],
    });
    await ctrl.evaluate(async (sid) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': sid });
    }, LEGACY_SID);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await page.getByTestId('arch-done').waitFor({ timeout: 6000 });
    const legacyRendered =
      (await page.getByTestId('arch-done').count()) === 1 &&
      ((await page.locator('article.answer').textContent()) ?? '').includes('旧版普通回复正文');
    const noNewPageErrors = pageErrors.length === errsBefore9c;
    await shot(page, 'note-card-09c-legacy-archived.png');
    rec.record(
      'N9c-legacy-archived-session-compat',
      legacyRendered && noNewPageErrors,
      `rendered=${legacyRendered} pageErrors=${pageErrors.length - errsBefore9c} consoleErrors=${consoleErrors.length}(${consoleErrors.join('; ').slice(0, 80)})`,
    );

    // 11. 窄视口（390×844）下笔记卡片预览态 + 长路径状态行 + 编辑态零水平溢出
    await writeSessionRecord(ctrl, {
      id: 's_qa_narrow_card',
      title: '窄视口卡片测试',
      createdAt: Date.now() - 2000,
      updatedAt: Date.now(),
      messages: [
        { role: 'user', content: '窄视口测试', ts: Date.now() - 1500 },
        {
          role: 'assistant',
          content: '',
          ts: Date.now() - 1000,
          mid: 'm_narrow_1',
          note: {
            title: '超长标题测试统一笔记卡片在移动端窄视口下的折行与排版表现',
            body: '## 长段测试\n\n这是一段用于验证窄视口下卡片正文不会超出面板宽度的示例文本，含长链接 `https://example.org/very-long-segment-for-narrow-viewport-check/index.html`。',
            sourceUrl: 'https://www.bilibili.com/video/BV1VeryLongSegmentForNarrowViewportOverflowCheck20261201/?p=1&spm_id_from=333.999.0.0',
            sourceType: 'bilibili',
            date: '2026-12-01 23:45',
            tags: ['人工智能', '知识管理', '效率工具', '前端工程', '长标签窄视口折行验证'],
            status: 'saved',
            notePath: '11_Generate/.ps-qa-notecard/超长路径/超长标题测试统一笔记卡片-20261201-181500.md',
            savedAt: Date.now() - 500,
          },
        },
      ],
    });
    await ctrl.evaluate(async () => {
      await chrome.storage.local.set({ 'ps.activeSessionId': 's_qa_narrow_card' });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(900);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    const narrowCard = page.getByTestId('note-card').first();
    await narrowCard.waitFor({ timeout: 6000 });
    const previewOverflow = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const c = root?.querySelector('[data-testid="note-card"]');
      const p = root?.querySelector('[data-testid="ps-panel"]');
      if (!c || !p) return null;
      const cr = c.getBoundingClientRect();
      const pr = p.getBoundingClientRect();
      return {
        scrollDiff: c.scrollWidth - c.clientWidth,
        rightOverflow: Math.round(cr.right - pr.right),
        viewportOverflow: Math.round(cr.right - window.innerWidth),
      };
    });
    await shot(page, 'note-card-11-narrow-preview.png');
    await narrowCard.getByTestId('note-edit').click();
    await narrowCard.getByTestId('note-edit-form').waitFor({ timeout: 5000 });
    const editOverflow = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const c = root?.querySelector('[data-testid="note-card"]');
      const p = root?.querySelector('[data-testid="ps-panel"]');
      if (!c || !p) return null;
      const cr = c.getBoundingClientRect();
      const pr = p.getBoundingClientRect();
      return {
        scrollDiff: c.scrollWidth - c.clientWidth,
        rightOverflow: Math.round(cr.right - pr.right),
        viewportOverflow: Math.round(cr.right - window.innerWidth),
      };
    });
    await shot(page, 'note-card-11b-narrow-edit.png');
    const narrowOk =
      !!previewOverflow &&
      previewOverflow.scrollDiff === 0 &&
      previewOverflow.rightOverflow <= 2 &&
      previewOverflow.viewportOverflow <= 0 &&
      !!editOverflow &&
      editOverflow.scrollDiff === 0 &&
      editOverflow.rightOverflow <= 2 &&
      editOverflow.viewportOverflow <= 0;
    rec.record(
      'N11-narrow-viewport-card-layout',
      narrowOk,
      `preview=${JSON.stringify(previewOverflow)} edit=${JSON.stringify(editOverflow)}`,
    );
    await page.setViewportSize({ width: 1280, height: 900 });
  }

  // ==================== R12: 元信息预览与 6 字段编辑闭环 + YAML 逐字段校验 ====================
  {
    const R12_SID = 's_qa_r12_meta';
    await writeSessionRecord(ctrl, {
      id: R12_SID,
      title: 'R12元信息测试',
      createdAt: Date.now() - 3000,
      updatedAt: Date.now(),
      messages: [
        { role: 'user', content: '整理笔记', ts: Date.now() - 2500 },
        {
          role: 'assistant',
          content: '',
          ts: Date.now() - 2000,
          mid: 'm_r12_card',
          note: {
            title: 'R12初始标题',
            body: 'R12初始正文内容',
            sourceUrl: ARTICLE_URL,
            sourceType: 'web',
            date: '2026-12-01 10:00',
            tags: ['初始标签'],
            status: 'draft',
          },
        },
      ],
    });
    await ctrl.evaluate(async (sid) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': sid });
    }, R12_SID);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(900);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    const card = page.locator('[data-testid="note-card"][data-mid="m_r12_card"]');
    await card.waitFor({ timeout: 6000 });

    // 预览态 4 项元信息存在
    const metaInitOk =
      (await card.getByTestId('note-card-meta').count()) === 1 &&
      (await card.getByTestId('note-meta-source').count()) === 1 &&
      (await card.getByTestId('note-meta-type').count()) === 1 &&
      (await card.getByTestId('note-meta-date').count()) === 1 &&
      (await card.getByTestId('note-meta-tags').count()) === 1;

    // 点编辑：题头徽标为「编辑笔记」且无 .note-card-title 重复渲染
    await card.getByTestId('note-edit').click();
    await card.getByTestId('note-edit-form').waitFor({ timeout: 5000 });
    const editHeadCheck = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const c = root?.querySelector('[data-testid="note-card"][data-mid="m_r12_card"]');
      const badge = (c?.querySelector('.note-card-badge')?.textContent ?? '').trim();
      const titleCount = c?.querySelectorAll('.note-card-title').length ?? -1;
      return { badge, titleCount };
    });

    // R13: 仅改元信息（标签）后点取消 → 弹 toast 且原元信息不变
    await card.getByTestId('note-edit-tags').fill('临时标签A, 临时标签B');
    await card.getByTestId('note-edit-cancel').click();
    await page.getByTestId('ps-toast').waitFor({ timeout: 4000 });
    const r13Toast = ((await page.getByTestId('ps-toast').textContent()) ?? '').trim();
    const r13TagsAfterCancel = ((await card.getByTestId('note-meta-tags').textContent()) ?? '').trim();
    rec.record(
      'R13-meta-only-dirty-cancel',
      r13Toast.includes('已放弃未保存的修改') && r13TagsAfterCancel.includes('初始标签') && !r13TagsAfterCancel.includes('临时标签A'),
      `toast="${r13Toast}" tags="${r13TagsAfterCancel}"`,
    );

    // 重新进入编辑，改全 6 字段并保存
    await card.getByTestId('note-edit').click();
    await card.getByTestId('note-edit-form').waitFor({ timeout: 5000 });
    const editedUrl = 'https://www.bilibili.com/video/BV1R12MetaEdit';
    await card.getByTestId('note-edit-title').fill('R12手改六字段标题');
    await card.getByTestId('note-edit-source').fill(editedUrl);
    await card.getByTestId('note-edit-type').selectOption('bilibili');
    await card.getByTestId('note-edit-date').fill('2026-12-01 23:45');
    await card.getByTestId('note-edit-tags').fill('#AI, 工具，效率、AI');
    await card.getByTestId('note-edit-body').fill('R12手改后的正文内容');
    await card.getByTestId('note-edit-save').click();
    await card.getByTestId('note-card-body').waitFor({ timeout: 5000 });

    const previewAfterEdit = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const c = root?.querySelector('[data-testid="note-card"][data-mid="m_r12_card"]');
      const typeText = (c?.querySelector('[data-testid="note-meta-type"]')?.textContent ?? '').trim();
      const dateText = (c?.querySelector('[data-testid="note-meta-date"]')?.textContent ?? '').trim();
      const tagEls = [...(c?.querySelectorAll('[data-testid="note-meta-tags"] .tag') ?? [])].map((el) => (el.textContent ?? '').trim());
      return { typeText, dateText, tagEls };
    });

    // F5 持久化保留
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(900);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    const cardReloaded = page.locator('[data-testid="note-card"][data-mid="m_r12_card"]');
    await cardReloaded.waitFor({ timeout: 6000 });
    const persistedOk =
      ((await cardReloaded.getByTestId('note-meta-type').textContent()) ?? '').includes('B站视频') &&
      ((await cardReloaded.getByTestId('note-meta-date').textContent()) ?? '').includes('2026-12-01 23:45');

    // 点存笔记 → 逐字段校验落盘 .md 的 YAML frontmatter
    await setRestTarget(restPort, false);
    const writesBeforeR12 = vaultWrites.length;
    await cardReloaded.getByTestId('note-save').click();
    await page.waitForFunction(
      () => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        return root?.querySelector('[data-testid="note-card"][data-mid="m_r12_card"]')?.getAttribute('data-status') === 'saved';
      },
      null,
      { timeout: 15000 },
    );
    const r12Write = vaultWrites[writesBeforeR12];
    const r12Md = r12Write ? fs.readFileSync(path.join(ISOLATED_VAULT, r12Write.rel), 'utf8') : '';
    const yamlOk =
      r12Md.includes('title: "R12手改六字段标题"') &&
      r12Md.includes(`source: "${editedUrl}"`) &&
      r12Md.includes('source_type: bilibili') &&
      r12Md.includes('date: "2026-12-01 23:45"') &&
      r12Md.includes('tags:\n  - "AI"\n  - "工具"\n  - "效率"');

    rec.record(
      'R12-meta-edit-save-yaml',
      metaInitOk &&
        editHeadCheck.badge === '编辑笔记' &&
        editHeadCheck.titleCount === 0 &&
        previewAfterEdit.typeText.includes('B站视频') &&
        previewAfterEdit.dateText.includes('2026-12-01 23:45') &&
        JSON.stringify(previewAfterEdit.tagEls) === JSON.stringify(['AI', '工具', '效率']) &&
        persistedOk &&
        yamlOk,
      `metaInit=${metaInitOk} editHead=${JSON.stringify(editHeadCheck)} preview=${JSON.stringify(previewAfterEdit)} persisted=${persistedOk} yamlOk=${yamlOk}`,
    );

    // ==================== R14: 同源页自然语言修改继承手改元信息 ====================
    // 同源页前提：把默认目标卡的 sourceUrl 对齐当前页 ARTICLE_URL（保留手改的 sourceType/date/tags）
    await ctrl.evaluate(
      async ({ sid, mid, url }) => {
        const key = `ps.s.${sid}`;
        const s = (await chrome.storage.local.get(key))[key];
        if (s) {
          s.messages = s.messages.map((m) =>
            m.mid === mid && m.note ? { ...m, note: { ...m.note, sourceUrl: url, editedAt: Date.now() } } : m,
          );
          await chrome.storage.local.set({ [key]: s });
        }
      },
      { sid: R12_SID, mid: 'm_r12_card', url: ARTICLE_URL },
    );
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(800);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    // 切换为 mock LLM，配置 mock 返回不带元信息参数的 present_note_draft
    await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${localPort}/v1`, apiKey: 'qa-mock-key', model: 'qa-mock' });
    const reqCountBeforeR14 = mockLlmReqs.length;
    mockLlmMode = 'present_draft';
    mockDraftPayload = {
      title: 'R14自然语言修订后标题',
      body: '这是自然语言修改后的新正文内容。',
    };
    await sendPrompt('把笔记正文润色一下');
    await page.waitForFunction(
      () => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        return (root?.querySelectorAll('[data-testid="note-card"]').length ?? 0) >= 2;
      },
      null,
      { timeout: 15000 },
    );
    mockLlmMode = 'chat';
    const r14Req = mockLlmReqs[reqCountBeforeR14]?.body;
    const r14Sys = String(r14Req?.messages?.[0]?.content ?? '');
    const sysHasMeta =
      r14Sys.includes(`元信息：来源=${ARTICLE_URL}｜类型=bilibili｜日期=2026-12-01 23:45｜标签=AI, 工具, 效率`);
    const sMapR14 = await readSessionsMap(ctrl);
    const r14Msgs = sMapR14[R12_SID]?.messages ?? [];
    const newCardNote = r14Msgs[r14Msgs.length - 1]?.note;
    const inheritedOk =
      !!newCardNote &&
      newCardNote.title === 'R14自然语言修订后标题' &&
      newCardNote.sourceUrl === ARTICLE_URL &&
      newCardNote.sourceType === 'bilibili' &&
      newCardNote.date === '2026-12-01 23:45' &&
      JSON.stringify(newCardNote.tags) === JSON.stringify(['AI', '工具', '效率']);
    rec.record(
      'R14-nl-edit-inherits-meta',
      sysHasMeta && inheritedOk,
      `sysHasMeta=${sysHasMeta} newCardMeta=${JSON.stringify({ sourceUrl: newCardNote?.sourceUrl, sourceType: newCardNote?.sourceType, date: newCardNote?.date, tags: newCardNote?.tags })}`,
    );

    // ==================== R15: DESIGN.md 样式定量核验 + 设置页通知文案 ====================
    // 当前会话同时有 1 张 saved 卡（m_r12_card）和 1 张 draft 卡（刚生成的新卡），直接测 Shadow DOM 计算样式
    // R3 撤回误改：.note-card-actions svg 恢复 base.css 全局 18×18px，且注入样式文本不再含局部覆盖规则
    const styleMetrics = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const draftStatus = root?.querySelector('.note-card-status.is-draft');
      const savedStatus = root?.querySelector('.note-card-status.is-saved');
      const badge = root?.querySelector('.note-card-badge');
      const sampleTag = root?.querySelector('[data-testid="note-meta-tags"] .tag');
      const actionSvg = root?.querySelector('.note-card-actions svg');
      const svgRect = actionSvg?.getBoundingClientRect();
      const styleText = [...(root?.querySelectorAll('style') ?? [])].map((s) => s.textContent ?? '').join('');
      return {
        draftColor: draftStatus ? getComputedStyle(draftStatus).color : null,
        savedColor: savedStatus ? getComputedStyle(savedStatus).color : null,
        badgeHasTagClass: badge?.classList.contains('tag') ?? false,
        badgeColor: badge ? getComputedStyle(badge).color : null,
        badgeBg: badge ? getComputedStyle(badge).backgroundColor : null,
        tagColor: sampleTag ? getComputedStyle(sampleTag).color : null,
        tagBg: sampleTag ? getComputedStyle(sampleTag).backgroundColor : null,
        svgWidth: svgRect ? Math.round(svgRect.width) : null,
        svgHeight: svgRect ? Math.round(svgRect.height) : null,
        hasActionSvgRule: styleText.includes('.note-card-actions svg'),
      };
    });
    const designOk =
      styleMetrics.draftColor === 'rgb(128, 90, 22)' &&
      styleMetrics.savedColor === 'rgb(33, 99, 75)' &&
      styleMetrics.badgeHasTagClass === true &&
      styleMetrics.badgeColor === styleMetrics.tagColor &&
      styleMetrics.badgeBg === styleMetrics.tagBg &&
      styleMetrics.svgWidth === 18 &&
      styleMetrics.svgHeight === 18 &&
      styleMetrics.hasActionSvgRule === false;

    // 设置页「任务系统通知」说明文案检查
    const optPageR15 = await openExtPage(ctx, extId, 'options.html');
    await optPageR15.waitForTimeout(500);
    const optBodyText = ((await optPageR15.locator('body').textContent()) ?? '').trim();
    const notifyCopyOk =
      optBodyText.includes('提醒笔记就绪、写入完成或失败') &&
      !optBodyText.includes('草稿') &&
      !optBodyText.includes('等待连接');
    await optPageR15.close();

    rec.record(
      'R15-design-styles-and-notify-copy',
      designOk && notifyCopyOk,
      `styles=${JSON.stringify(styleMetrics)} notifyCopyOk=${notifyCopyOk}`,
    );
  }

  // ==================== R16: 多余卡片修复专项验证（核心） ====================
  {
    const R16_SID = 's_qa_r16_no_dup_task_card';
    const R16_REVIEW_TID = 't_qa_r16_review';
    const R16_FAIL_TID = 't_qa_r16_failed';
    await clearTaskStorage(ctrl);
    await writeSessionRecord(ctrl, {
      id: R16_SID,
      title: 'R16无多余任务卡验证',
      createdAt: Date.now() - 4000,
      updatedAt: Date.now(),
      messages: [
        { role: 'user', content: '把这个视频转成笔记', ts: Date.now() - 3500 },
        {
          role: 'assistant',
          content: '',
          ts: Date.now() - 3000,
          mid: 'm_r16_note',
          note: {
            title: 'B站转写完成笔记',
            body: '这是 B 站视频转写完成后落入会话的内嵌笔记卡片。',
            sourceUrl: 'https://www.bilibili.com/video/BV1R16TEST001',
            sourceType: 'bilibili',
            date: '2026-12-01 22:00',
            status: 'draft',
            taskId: R16_REVIEW_TID,
          },
        },
      ],
    });
    await writeTaskRecord(ctrl, {
      id: R16_REVIEW_TID,
      bvid: 'BV1R16TEST001',
      page: 1,
      title: 'B站转写完成笔记',
      pageUrl: 'https://www.bilibili.com/video/BV1R16TEST001',
      sessionId: R16_SID,
      noteMid: 'm_r16_note',
      status: 'review',
      createdAt: Date.now() - 3200,
      updatedAt: Date.now() - 2900,
    });
    await ctrl.evaluate(async (sid) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': sid });
    }, R16_SID);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(900);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }

    // 16a: 聊天流内 note-card === 1，task-card === 0；更多菜单红点感知 review 任务
    const chatCounts = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const body = root?.querySelector('[data-testid="ps-messages"]');
      const noteCards = body?.querySelectorAll('[data-testid="note-card"]').length ?? -1;
      const taskCards = body?.querySelectorAll('[data-testid="task-card"]').length ?? -1;
      const moreDot = !!root?.querySelector('[data-testid="btn-menu"] .menu-dot, [data-testid="btn-menu"] .dot, [data-testid="btn-menu"] .badge');
      return { noteCards, taskCards, moreDot };
    });

    // 收起面板检查悬浮球红点
    await page.getByTestId('btn-collapse').click();
    await page.waitForTimeout(300);
    const ballHasDot = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      return !!root?.querySelector('[data-testid="ball-dot"]');
    });
    await page.getByTestId('ps-ball').click();
    await page.getByTestId('ps-panel').waitFor({ timeout: 6000 });

    // 16b: 打开「更多 → 笔记与任务」列表，列表内该任务 task-card 存在，点击后切回会话并高亮 note-card
    await page.getByTestId('btn-menu').click();
    await page.getByTestId('ps-menu').waitFor({ timeout: 4000 });
    await page.getByTestId('btn-tasks').click();
    await page.getByTestId('ps-tasks-layer').waitFor({ timeout: 5000 });
    const listTaskCard = page.locator(`[data-testid="ps-tasks-layer"] [data-testid="task-card"][data-task-id="${R16_REVIEW_TID}"]`);
    const listTaskExists = (await listTaskCard.count()) === 1;
    await listTaskCard.locator('.task-open').click();
    await page.waitForTimeout(400);
    const highlightedAfterLocate = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const c = root?.querySelector('[data-testid="note-card"][data-mid="m_r16_note"]');
      return c?.classList.contains('is-highlighted') ?? false;
    });

    // 16c: 构造 failed 任务 → 聊天流出现失败 task-card（含重试按钮）→ 改为 review 后自动从聊天流消失
    await writeTaskRecord(ctrl, {
      id: R16_FAIL_TID,
      bvid: 'BV1R16FAIL002',
      page: 1,
      title: 'R16失败提醒测试',
      pageUrl: 'https://www.bilibili.com/video/BV1R16FAIL002',
      sessionId: R16_SID,
      status: 'failed',
      error: '模拟转写失败',
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
    });
    await page.waitForTimeout(500);
    const failCardInChat = await page.evaluate((tid) => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const body = root?.querySelector('[data-testid="ps-messages"]');
      const card = body?.querySelector(`[data-testid="task-card"][data-task-id="${tid}"]`);
      const hasRetry = !!card?.querySelector('[data-testid="btn-card-retry"]');
      return { exists: !!card, hasRetry };
    }, R16_FAIL_TID);

    // 模拟重试成功：状态转为 review
    await writeTaskRecord(ctrl, {
      id: R16_FAIL_TID,
      bvid: 'BV1R16FAIL002',
      page: 1,
      title: 'R16失败提醒测试',
      pageUrl: 'https://www.bilibili.com/video/BV1R16FAIL002',
      sessionId: R16_SID,
      status: 'review',
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() + 100,
    });
    await page.waitForTimeout(500);
    const failCardGoneAfterReview = await page.evaluate((tid) => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const body = root?.querySelector('[data-testid="ps-messages"]');
      return body?.querySelectorAll(`[data-testid="task-card"][data-task-id="${tid}"]`).length === 0;
    }, R16_FAIL_TID);

    rec.record(
      'R16-no-redundant-task-card',
      chatCounts.noteCards === 1 &&
        chatCounts.taskCards === 0 &&
        ballHasDot &&
        listTaskExists &&
        highlightedAfterLocate &&
        failCardInChat.exists &&
        failCardInChat.hasRetry &&
        failCardGoneAfterReview,
      `chat=${JSON.stringify(chatCounts)} ballHasDot=${ballHasDot} listTask=${listTaskExists} highlighted=${highlightedAfterLocate} failCard=${JSON.stringify(failCardInChat)} goneAfterReview=${failCardGoneAfterReview}`,
    );
  }

  // ==================== R3-A1/A3: 同气泡·有文字（文字在上卡片在下）+ 流式过程采样 ====================
  {
    await useMockLlm();
    mockLlmMode = 'text_then_draft';
    mockCardTurnText = '依据页面「核心原则」与「离线韧性」两节整理，共三条原则；未联网核对，请以页面原文为准。';
    mockDraftPayload = {
      title: 'A1同气泡卡片',
      body: '## 核心原则\n\n- 单一载体：预览、编辑与存入同一张卡片\n- 默认目标：最近编辑或生成的卡片\n- 永不覆盖：重复存入追加时间戳',
    };
    mockStreamFirstDelay = 700;
    mockStreamToolDelay = 700;
    const part1 = mockCardTurnText.slice(0, Math.floor(mockCardTurnText.length / 2));
    await page.getByTestId('btn-new-chat').click();
    await page.waitForTimeout(400);
    await sendPrompt('把当前页面整理成笔记卡片');
    // A3 流式采样：文字增量先于卡片显示
    await page.getByTestId('stream-answer').waitFor({ timeout: 8000 });
    await page.waitForFunction(
      (p1) => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const el = root?.querySelector('[data-testid="stream-answer"] .answer-content');
        return (el?.textContent ?? '').includes(p1);
      },
      part1,
      { timeout: 8000 },
    );
    const midSample = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      return {
        cardCountDuring: root?.querySelectorAll('[data-testid="note-card"]').length ?? -1,
        textDuring: (root?.querySelector('[data-testid="stream-answer"] .answer-content')?.textContent ?? '').trim(),
      };
    });
    const done13 = await waitStreamDone(20000);
    await page.waitForTimeout(400);
    // A1 完成态：文字块与卡片同气泡、文字在上（几何断言）
    const finalState = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const article = [...(root?.querySelectorAll('article.answer') ?? [])].find(
        (a) => a.querySelector('[data-testid="note-card-text"]') && a.querySelector('[data-testid="note-card"]'),
      );
      if (!article) return null;
      const text = article.querySelector('[data-testid="note-card-text"]');
      const card = article.querySelector('[data-testid="note-card"]');
      const tr = text.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      return {
        textContent: (text.textContent ?? '').trim(),
        textBottom: tr.bottom,
        cardTop: cr.top,
        textScrollDiff: text.scrollWidth - text.clientWidth,
      };
    });
    const { session: sessA1 } = await getActiveSession();
    const lastA1 = sessA1?.messages?.[sessA1.messages.length - 1];
    const passA1 =
      done13 &&
      !!finalState &&
      finalState.textContent === mockCardTurnText &&
      finalState.textBottom <= finalState.cardTop + 0.5 &&
      finalState.textScrollDiff === 0 &&
      lastA1?.content === mockCardTurnText &&
      lastA1?.note?.title === 'A1同气泡卡片' &&
      (lastA1?.note?.body ?? '').includes('永不覆盖');
    rec.record(
      'A1-same-bubble-text-above-card',
      passA1,
      `done=${done13} state=${JSON.stringify(finalState)} persisted=${JSON.stringify({ contentEq: lastA1?.content === mockCardTurnText, title: lastA1?.note?.title })}`,
    );
    await shot(page, 'note-card-r3-01-text-above-card.png');

    // A3 流式过程判定：采样时只有文字（无卡片）→ done 后 stream-answer 消失、文字保留不重复、卡片在其下
    const finalSample = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const texts = [...(root?.querySelectorAll('[data-testid="note-card-text"]') ?? [])];
      return {
        textCount: texts.length,
        streamGone: (root?.querySelectorAll('[data-testid="stream-answer"]') ?? []).length === 0,
        lastText: texts.length ? (texts[texts.length - 1].textContent ?? '').trim() : '',
      };
    });
    const noDup = !finalSample.lastText.includes(mockCardTurnText + mockCardTurnText.slice(0, 10));
    const passA3 =
      done13 &&
      midSample.textDuring === part1 &&
      midSample.cardCountDuring === 0 &&
      finalSample.streamGone &&
      finalSample.textCount === 1 &&
      finalSample.lastText === mockCardTurnText &&
      noDup;
    rec.record(
      'A3-stream-sampling-text-first',
      passA3,
      `mid=${JSON.stringify(midSample)} final=${JSON.stringify(finalSample)} noDup=${noDup}`,
    );

    // A1b F5 后保持
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    const afterReload = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const article = [...(root?.querySelectorAll('article.answer') ?? [])].find(
        (a) => a.querySelector('[data-testid="note-card-text"]') && a.querySelector('[data-testid="note-card"]'),
      );
      const text = article?.querySelector('[data-testid="note-card-text"]');
      const card = article?.querySelector('[data-testid="note-card"]');
      return {
        text: (text?.textContent ?? '').trim(),
        cardAfterText: !!(text && card && text.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING),
      };
    });
    rec.record(
      'A1b-reload-keeps-text-and-card',
      afterReload.text === mockCardTurnText && afterReload.cardAfterText,
      `text=${afterReload.text === mockCardTurnText} cardAfterText=${afterReload.cardAfterText}`,
    );

    // A1c 卡片仍可编辑/存入（取消路径需真实改动才弹 toast：未 dirty 取消按设计不提示）
    const cardA1 = page.getByTestId('note-card').last();
    const origTitleA1 = ((await cardA1.locator('.note-card-title').textContent()) ?? '').trim();
    await cardA1.getByTestId('note-edit').click();
    await cardA1.getByTestId('note-edit-form').waitFor({ timeout: 5000 });
    await cardA1.getByTestId('note-edit-title').fill('A1临时标题');
    await cardA1.getByTestId('note-edit-cancel').click();
    await page.getByTestId('ps-toast').waitFor({ timeout: 4000 });
    const editToastA1 = ((await page.getByTestId('ps-toast').textContent()) ?? '').trim();
    const titleKeptA1 = ((await cardA1.locator('.note-card-title').textContent()) ?? '').trim() === origTitleA1;
    const writes0A1 = vaultWrites.length;
    await cardA1.getByTestId('note-save').click();
    await page.waitForFunction(
      () => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const cards = [...(root?.querySelectorAll('[data-testid="note-card"]') ?? [])];
        return cards[cards.length - 1]?.getAttribute('data-status') === 'saved';
      },
      null,
      { timeout: 15000 },
    );
    await page.waitForTimeout(300);
    const savedWriteA1 = vaultWrites.slice(writes0A1).find((w) => w.rel.includes('A1同气泡卡片'));
    rec.record(
      'A1c-card-still-editable-and-savable',
      editToastA1.includes('已放弃未保存的修改') && titleKeptA1 && !!savedWriteA1,
      `toast="${editToastA1}" titleKept=${titleKeptA1} write="${savedWriteA1?.rel ?? '无'}"`,
    );
    mockLlmMode = 'chat';
  }

  // ==================== R3-A2: 同气泡·无文字（旧行为不回归） ====================
  {
    await useMockLlm();
    mockLlmMode = 'present_draft';
    mockDraftPayload = { title: 'A2无文字卡片', body: '## 纯卡片\n\n- 本次模型未输出任何同轮文字' };
    await page.getByTestId('btn-new-chat').click();
    await page.waitForTimeout(400);
    await sendPrompt('整理一张笔记卡片');
    const doneA2 = await waitStreamDone(20000);
    await page.waitForTimeout(400);
    const textCountA2 = await page.getByTestId('note-card-text').count();
    const cardCountA2 = await page.getByTestId('note-card').count();
    const { session: sessA2 } = await getActiveSession();
    const lastA2 = sessA2?.messages?.[sessA2.messages.length - 1];
    const passA2 =
      doneA2 && textCountA2 === 0 && cardCountA2 === 1 && lastA2?.content === '' && !!lastA2?.note?.title;
    rec.record(
      'A2-same-bubble-card-only',
      passA2,
      `done=${doneA2} textBlocks=${textCountA2} cards=${cardCountA2} content="${lastA2?.content ?? ''}" title="${lastA2?.note?.title ?? ''}"`,
    );
    await shot(page, 'note-card-r3-02-card-only.png');
    mockLlmMode = 'chat';
  }

  // ==================== R3-A6: 复制快捷键（有文字=文字+笔记MD；无文字=仅笔记MD） ====================
  {
    await useMockLlm();
    const COPY_SID = 's_qa_r3_copy';
    await writeSessionRecord(ctrl, {
      id: COPY_SID,
      title: 'R3复制快捷键测试',
      createdAt: Date.now() - 4000,
      updatedAt: Date.now(),
      messages: [
        { role: 'user', content: '复制测试', ts: Date.now() - 3500 },
        {
          role: 'assistant',
          content: '卡片同轮文字X：已按页面要点整理。',
          ts: Date.now() - 3000,
          mid: 'm_r3_copy_text',
          note: { title: 'A6复制卡标题', body: 'A6卡片正文第一行', sourceUrl: ARTICLE_URL, sourceType: 'web', status: 'draft' },
        },
      ],
    });
    await ctrl.evaluate(async (sid) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': sid });
    }, COPY_SID);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await page.getByTestId('note-card-text').waitFor({ timeout: 6000 });
    await page.getByTestId('ps-composer').click();
    await page.keyboard.press('Alt+C');
    await page.getByTestId('ps-toast').waitFor({ timeout: 4000 });
    await page.waitForTimeout(300);
    const clipWithText = await page.evaluate(() => navigator.clipboard.readText());
    const expectWithText = '卡片同轮文字X：已按页面要点整理。\n\n# A6复制卡标题\n\nA6卡片正文第一行';
    // Windows 剪贴板平台层会把 \n 归一化为 \r\n：按逻辑内容（归一化后）比对
    const clipNorm = clipWithText.replace(/\r\n/g, '\n');
    rec.record(
      'A6a-copy-with-text-content-plus-note-md',
      clipNorm === expectWithText,
      `got=${JSON.stringify(clipWithText)} want=${JSON.stringify(expectWithText)}`,
    );

    // 追加一条无文字卡片成为最后一条 → 复制应仅返回笔记 Markdown
    const curCopy = (await readSessionsMap(ctrl))[COPY_SID];
    curCopy.messages.push({
      role: 'assistant',
      content: '',
      ts: Date.now() - 1000,
      mid: 'm_r3_copy_empty',
      note: { title: 'A6无文字卡标题', body: 'A6无文字卡正文', sourceUrl: ARTICLE_URL, sourceType: 'web', status: 'draft' },
    });
    await writeSessionRecord(ctrl, curCopy);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await page.getByTestId('ps-composer').click();
    await page.keyboard.press('Alt+C');
    await page.getByTestId('ps-toast').waitFor({ timeout: 4000 });
    await page.waitForTimeout(300);
    const clipCardOnly = await page.evaluate(() => navigator.clipboard.readText());
    const expectCardOnly = '# A6无文字卡标题\n\nA6无文字卡正文';
    rec.record(
      'A6b-copy-card-only-note-md',
      clipCardOnly.replace(/\r\n/g, '\n') === expectCardOnly,
      `got=${JSON.stringify(clipCardOnly)} want=${JSON.stringify(expectCardOnly)}`,
    );
  }

  // ==================== R3-A5/A7: DeepSeek 形态消息渲染（文字+来源区+卡片纵向次序） ====================
  {
    const DEEPSEEK_ANSWER = '本次天气搜索回答：今天晴，微风，适合户外活动。';
    const DEEPSEEK_ACTION_TEXT = '已按搜索来源整理完成，如需改写或补充请告诉我。';
    const DEEPSEEK_FULL = `${DEEPSEEK_ANSWER}\n\n${DEEPSEEK_ACTION_TEXT}`;
    const DS_SID = 's_qa_r3_deepseek_render';
    await writeSessionRecord(ctrl, {
      id: DS_SID,
      title: 'R3深链渲染测试',
      createdAt: Date.now() - 5000,
      updatedAt: Date.now(),
      messages: [
        {
          role: 'user',
          content: '搜索今天的天气并整理成笔记卡片',
          ts: Date.now() - 4500,
          stamp: { title: '天气参考页', url: 'https://example.org/weather', text: '示例正文', mode: 'page' },
        },
        {
          role: 'assistant',
          content: DEEPSEEK_FULL,
          ts: Date.now() - 4000,
          mid: 'm_r3_ds_card',
          search: {
            provider: 'https://api.deepseek.com',
            model: 'deepseek-flash',
            sources: [{ url: 'https://example.org/weather-report', title: '天气来源', snippet: '今日晴，微风。' }],
            citations: [],
            output: [],
            searched: true,
          },
          note: {
            title: 'A5深链天气卡片',
            body: '## 天气笔记\n\n- 来自搜索来源的要点：今日晴\n- 微风，适合户外活动',
            sourceUrl: 'https://example.org/weather-report',
            sourceType: 'web',
            date: '2026-12-02 09:00',
            status: 'draft',
          },
        },
      ],
    });
    await ctrl.evaluate(async (sid) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': sid });
    }, DS_SID);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    const dsRender = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const article = [...(root?.querySelectorAll('article.answer') ?? [])].find(
        (a) => a.querySelector('[data-testid="note-card-text"]') && a.querySelector('[data-testid="note-card"]'),
      );
      if (!article) return null;
      const text = article.querySelector('[data-testid="note-card-text"]');
      const card = article.querySelector('[data-testid="note-card"]');
      const sources = article.querySelector('[data-testid="answer-search-sources"]');
      const citation = article.querySelector('[data-testid="btn-citation"]');
      const tr = text.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      const sr = sources?.getBoundingClientRect();
      return {
        fullText: (text.textContent ?? '').trim(),
        // Markdown 渲染把 \n\n 变成 <p> 分段：textContent 里换行数会折叠，用段落数做结构断言
        paraCount: text.querySelectorAll('p').length,
        innerLen: (text.textContent ?? '').length,
        textBottom: tr.bottom,
        cardTop: cr.top,
        hasSources: !!sources,
        sourcesTop: sr?.top ?? null,
        sourcesBottom: sr?.bottom ?? null,
        hasCitation: !!citation,
        textScrollDiff: text.scrollWidth - text.clientWidth,
      };
    });
    const sourcesBetween =
      !!dsRender?.hasSources &&
      dsRender.textBottom <= dsRender.sourcesTop + 0.5 &&
      dsRender.sourcesBottom <= dsRender.cardTop + 0.5;
    const bothParas =
      !!dsRender && dsRender.fullText.includes(DEEPSEEK_ANSWER) && dsRender.fullText.includes(DEEPSEEK_ACTION_TEXT);
    const passA5 =
      !!dsRender &&
      bothParas &&
      dsRender.paraCount >= 2 &&
      // 段间 \n\n 渲染为 <p> 分段后 textContent 折叠为单换行（长度 -1）
      dsRender.innerLen >= DEEPSEEK_FULL.length - 1 &&
      dsRender.textBottom <= dsRender.cardTop + 0.5 &&
      sourcesBetween &&
      dsRender.hasCitation &&
      dsRender.textScrollDiff === 0;
    rec.record(
      'A5-deepseek-shape-render-text-sources-card',
      passA5,
      `state=${JSON.stringify(dsRender)} bothParas=${bothParas} sourcesBetween=${sourcesBetween}`,
    );
    await shot(page, 'note-card-r3-05-deepseek-render.png');
    // A7 单列来源区断言（与 A5 共用同一渲染路径，独立记录几何判定）
    rec.record(
      'A7-search-sources-between-text-and-card',
      sourcesBetween,
      `textBottom=${dsRender?.textBottom} sources=[${dsRender?.sourcesTop},${dsRender?.sourcesBottom}] cardTop=${dsRender?.cardTop}`,
    );
  }

  // ==================== R3-A8: 模型显式空串清空 sourceUrl/date（对照继承） ====================
  {
    await useMockLlm();
    mockLlmMode = 'present_draft';
    const A8_SID = 's_qa_r3_clear_meta';
    await writeSessionRecord(ctrl, {
      id: A8_SID,
      title: 'R3空串清空测试',
      createdAt: Date.now() - 6000,
      updatedAt: Date.now(),
      messages: [
        { role: 'user', content: '先整理一张带元信息的卡片', ts: Date.now() - 5500 },
        {
          role: 'assistant',
          content: '',
          ts: Date.now() - 5000,
          mid: 'm_r3_a8_seed',
          note: {
            title: 'A8种子卡片',
            body: 'A8种子正文',
            sourceUrl: ARTICLE_URL,
            sourceType: 'web',
            date: '2026-12-01 09:00',
            tags: ['旧标签'],
            status: 'draft',
          },
        },
      ],
    });
    await ctrl.evaluate(async (sid) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': sid });
    }, A8_SID);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }

    // 8a 对照：不传 sourceUrl/date → 仍继承默认目标卡旧值（既有行为不回归）
    mockDraftPayload = { title: 'A8继承对照卡', body: 'A8对照正文' };
    await sendPrompt('润色一下默认卡片');
    await page.waitForFunction(
      () => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        return (root?.querySelectorAll('[data-testid="note-card"]').length ?? 0) >= 2;
      },
      null,
      { timeout: 15000 },
    );
    await page.waitForTimeout(400);
    const inheritNote = ((await readSessionsMap(ctrl))[A8_SID]?.messages ?? []).at(-1)?.note;
    rec.record(
      'A8a-no-args-still-inherits-old-meta',
      !!inheritNote &&
        inheritNote.title === 'A8继承对照卡' &&
        inheritNote.sourceUrl === ARTICLE_URL &&
        inheritNote.date === '2026-12-01 09:00',
      `newMeta=${JSON.stringify({ sourceUrl: inheritNote?.sourceUrl, date: inheritNote?.date })}`,
    );

    // 8b 显式空串清空（0.3.4 新语义）：新卡片 sourceUrl === ''、date === ''，预览均显示「未填写」；
    // 点击「存笔记」后落盘文件含 date: "" 且卡片不回填当天时间
    mockDraftPayload = { title: 'A8清空来源卡', body: 'A8清空正文', sourceUrl: '', date: '' };
    await sendPrompt('这张卡不要来源和日期，清掉');
    await page.waitForFunction(
      () => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        return (root?.querySelectorAll('[data-testid="note-card"]').length ?? 0) >= 3;
      },
      null,
      { timeout: 15000 },
    );
    await page.waitForTimeout(400);
    const clearedMsg = ((await readSessionsMap(ctrl))[A8_SID]?.messages ?? []).at(-1);
    const clearedNote = clearedMsg?.note;
    const clearedPreview = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const cards = [...(root?.querySelectorAll('[data-testid="note-card"]') ?? [])];
      const last = cards[cards.length - 1];
      return {
        source: (last?.querySelector('[data-testid="note-meta-source"]')?.textContent ?? '').trim(),
        date: (last?.querySelector('[data-testid="note-meta-date"]')?.textContent ?? '').trim(),
      };
    });
    // 点击「存笔记」验证落盘含 date: "" 且卡片 date 保持 ''、预览仍为「未填写」
    await setRestTarget(restPort, false);
    const writesBeforeA8 = vaultWrites.length;
    const clearedCardLoc = page.getByTestId('note-card').last();
    await clearedCardLoc.getByTestId('note-save').click();
    await page.waitForFunction(
      () => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const cards = [...(root?.querySelectorAll('[data-testid="note-card"]') ?? [])];
        return cards[cards.length - 1]?.getAttribute('data-status') === 'saved';
      },
      null,
      { timeout: 15000 },
    );
    await page.waitForTimeout(350);
    const savedWriteA8 = vaultWrites[writesBeforeA8];
    const savedCardA8 = ((await readSessionsMap(ctrl))[A8_SID]?.messages ?? []).at(-1)?.note;
    const datePreviewAfterSave = ((await clearedCardLoc.getByTestId('note-meta-date').textContent()) ?? '').trim();
    const passA8b =
      clearedNote?.title === 'A8清空来源卡' &&
      clearedNote?.sourceUrl === '' &&
      clearedNote?.date === '' &&
      clearedPreview.source === '未填写' &&
      clearedPreview.date === '未填写' &&
      !!savedWriteA8 &&
      savedWriteA8.body.includes('date: ""') &&
      savedCardA8?.date === '' &&
      datePreviewAfterSave === '未填写';
    rec.record(
      'A8b-empty-string-clears-source-and-date-preserved-on-save',
      passA8b,
      `note=${JSON.stringify({ sourceUrl: clearedNote?.sourceUrl, date: clearedNote?.date })} preview=${JSON.stringify(clearedPreview)} savedDateField=${JSON.stringify(savedCardA8?.date)} fileHasEmptyDate=${savedWriteA8?.body.includes('date: ""')} previewAfterSave="${datePreviewAfterSave}"`,
    );
    await shot(page, 'note-card-r3-08-clear-meta.png');
    mockLlmMode = 'chat';
  }

  // ==================== R3-A9: 窄视口（390×844）同气泡长文字零溢出 ====================
  {
    const NARROW_SID = 's_qa_r3_narrow_text';
    const LONG_TEXT =
      '这是一段用于验证窄视口下「文字在上、卡片在下」同气泡排版的长文字。'.repeat(6) +
      '其中包含一个很长的链接文本 https://example.org/very-long-segment-for-narrow-viewport-check/index.html?query=pageSquireQaLongText 用于检查折行。';
    await writeSessionRecord(ctrl, {
      id: NARROW_SID,
      title: 'R3窄视口同气泡',
      createdAt: Date.now() - 3000,
      updatedAt: Date.now(),
      messages: [
        { role: 'user', content: '窄视口同气泡', ts: Date.now() - 2500 },
        {
          role: 'assistant',
          content: LONG_TEXT,
          ts: Date.now() - 2000,
          mid: 'm_r3_narrow',
          note: {
            title: '窄视口同气泡卡片',
            body: '## 长内容\n\n窄视口下卡片正文同样不应溢出面板宽度，含长链接 `https://example.org/very-long-segment-for-narrow-viewport-check/index.html`。',
            sourceUrl: ARTICLE_URL,
            sourceType: 'web',
            status: 'draft',
          },
        },
      ],
    });
    await ctrl.evaluate(async (sid) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': sid });
    }, NARROW_SID);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await page.getByTestId('note-card-text').waitFor({ timeout: 6000 });
    const narrowMetrics = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const article = [...(root?.querySelectorAll('article.answer') ?? [])].find(
        (a) => a.querySelector('[data-testid="note-card-text"]') && a.querySelector('[data-testid="note-card"]'),
      );
      const text = article?.querySelector('[data-testid="note-card-text"]');
      const card = article?.querySelector('[data-testid="note-card"]');
      const panel = root?.querySelector('[data-testid="ps-panel"]');
      const tr = text?.getBoundingClientRect();
      const cr = card?.getBoundingClientRect();
      const pr = panel?.getBoundingClientRect();
      return {
        textScrollDiff: text ? text.scrollWidth - text.clientWidth : -1,
        cardScrollDiff: card ? card.scrollWidth - card.clientWidth : -1,
        textBottom: tr?.bottom ?? null,
        cardTop: cr?.top ?? null,
        rightOverflow: tr && pr ? Math.round(tr.right - pr.right) : null,
        viewportOverflow: tr ? Math.round(tr.right - window.innerWidth) : null,
      };
    });
    await shot(page, 'note-card-r3-10-narrow-text-card.png');
    const passA9 =
      narrowMetrics.textScrollDiff === 0 &&
      narrowMetrics.cardScrollDiff === 0 &&
      narrowMetrics.textBottom <= narrowMetrics.cardTop + 0.5 &&
      narrowMetrics.rightOverflow <= 2 &&
      narrowMetrics.viewportOverflow <= 0;
    rec.record(
      'A9-narrow-viewport-text-card-same-bubble',
      passA9,
      `metrics=${JSON.stringify(narrowMetrics)}`,
    );
    await page.setViewportSize({ width: 1280, height: 900 });
  }

  // ==================== 0.3.4 功能5: 笔记编辑框 + 对话输入框按会话暂存与恢复 ====================
  {
    await useMockLlm();
    mockLlmMode = 'chat';
    mockChatReply = '会话B发送后回复。';

    const DRAFT_SID_A = 's_qa_034_draft_a';
    await writeSessionRecord(ctrl, {
      id: DRAFT_SID_A,
      title: '0.3.4草稿测试会话A',
      createdAt: Date.now() - 8000,
      updatedAt: Date.now() - 1000,
      messages: [
        { role: 'user', content: '生成会话A笔记卡片', ts: Date.now() - 7000 },
        {
          role: 'assistant',
          content: '',
          ts: Date.now() - 6000,
          mid: 'm_draft_a_1',
          note: {
            title: '会话A原始标题',
            body: '会话A原始正文内容',
            sourceUrl: ARTICLE_URL,
            sourceType: 'web',
            date: '2026-12-02 21:00',
            tags: ['草稿测试'],
            status: 'draft',
          },
        },
      ],
    });
    await ctrl.evaluate(async (sid) => {
      await chrome.storage.local.set({ 'ps.activeSessionId': sid });
    }, DRAFT_SID_A);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await page.locator('[data-testid="note-card"][data-mid="m_draft_a_1"]').waitFor({ timeout: 8000 });

    const switchViaHistory = async (targetSid) => {
      await page.getByTestId('btn-history').click();
      await page.getByTestId('ps-history-layer').waitFor({ timeout: 5000 });
      await page.locator(`[data-testid="history-item"][data-sid="${targetSid}"]`).click();
      await page.waitForTimeout(500);
    };

    // 1. 在会话 A 打开卡片编辑、修改标题和正文（不点保存），同时在底部对话输入框输入未发送文字
    const cardA = page.locator('[data-testid="note-card"][data-mid="m_draft_a_1"]');
    await cardA.getByTestId('note-edit').click();
    await cardA.getByTestId('note-edit-form').waitFor({ timeout: 5000 });
    const DRAFT_TITLE_A = '会话A草稿标题-写到一半';
    const DRAFT_BODY_A = '会话A草稿正文-尚未点击保存的内容';
    const DRAFT_COMPOSER_A = '会话A底部输入框未发送草稿';
    await cardA.getByTestId('note-edit-title').fill(DRAFT_TITLE_A);
    await cardA.getByTestId('note-edit-body').fill(DRAFT_BODY_A);
    await page.locator('[data-testid="ps-composer"]').fill(DRAFT_COMPOSER_A);
    await page.waitForTimeout(300);

    // 2. 点「新对话」新建会话 B → 验证会话 B 输入框为空、无卡片编辑框；在会话 B 输入另一段文字
    await page.getByTestId('btn-new-chat').click();
    await page.waitForTimeout(500);
    const { sid: DRAFT_SID_B } = await getActiveSession();
    const bInitialComposer = await page.locator('[data-testid="ps-composer"]').inputValue();
    const bInitialEditForms = await page.getByTestId('note-edit-form').count();
    const DRAFT_COMPOSER_B = '会话B专属未发送提问草稿';
    await page.locator('[data-testid="ps-composer"]').fill(DRAFT_COMPOSER_B);
    await page.waitForTimeout(300);

    // 3. 经历史层切回会话 A → 验证卡片自动处于编辑态，标题/正文与底部输入框均完整恢复
    await switchViaHistory(DRAFT_SID_A);
    await page.locator('[data-testid="note-card"][data-mid="m_draft_a_1"] [data-testid="note-edit-form"]').waitFor({ timeout: 6000 });
    const switchRestoredTitle = await cardA.getByTestId('note-edit-title').inputValue();
    const switchRestoredBody = await cardA.getByTestId('note-edit-body').inputValue();
    const switchRestoredComposer = await page.locator('[data-testid="ps-composer"]').inputValue();
    const passD1 =
      DRAFT_SID_B !== DRAFT_SID_A &&
      bInitialComposer === '' &&
      bInitialEditForms === 0 &&
      switchRestoredTitle === DRAFT_TITLE_A &&
      switchRestoredBody === DRAFT_BODY_A &&
      switchRestoredComposer === DRAFT_COMPOSER_A;
    rec.record(
      'D1-draft-switch-session-restores-edit-and-composer',
      passD1,
      `bInitComposer="${bInitialComposer}" bEditForms=${bInitialEditForms} aTitle="${switchRestoredTitle}" aBody="${switchRestoredBody}" aComposer="${switchRestoredComposer}"`,
    );
    await shot(page, 'note-card-034-d1-switch-restore.png');

    // 4. 刷新页面（F5）回到会话 A → 依然自动保持编辑状态、标题/正文草稿与底部输入框草稿全部完好
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await page.locator('[data-testid="note-card"][data-mid="m_draft_a_1"] [data-testid="note-edit-form"]').waitFor({ timeout: 6000 });
    const reloadTitle = await cardA.getByTestId('note-edit-title').inputValue();
    const reloadBody = await cardA.getByTestId('note-edit-body').inputValue();
    const reloadComposer = await page.locator('[data-testid="ps-composer"]').inputValue();
    const passD2 =
      reloadTitle === DRAFT_TITLE_A &&
      reloadBody === DRAFT_BODY_A &&
      reloadComposer === DRAFT_COMPOSER_A;
    rec.record(
      'D2-draft-f5-reload-restores-edit-and-composer',
      passD2,
      `reloadTitle="${reloadTitle}" reloadBody="${reloadBody}" reloadComposer="${reloadComposer}"`,
    );

    // 5. 在会话 A 点「取消」→ 弹「已放弃未保存的修改」、回到预览态；切去会话 B 验证 B 草稿完好，切回 A 保持预览态
    await cardA.getByTestId('note-edit-cancel').click();
    await page.getByTestId('ps-toast').waitFor({ timeout: 4000 });
    const cancelToastD3 = ((await page.getByTestId('ps-toast').textContent()) ?? '').trim();
    const formAfterCancelD3 = await cardA.getByTestId('note-edit-form').count();
    const previewTitleAfterCancel = ((await cardA.locator('.note-card-title').textContent()) ?? '').trim();

    await switchViaHistory(DRAFT_SID_B);
    const bComposerKept = await page.locator('[data-testid="ps-composer"]').inputValue();

    await switchViaHistory(DRAFT_SID_A);
    const formAfterReturnA = await cardA.getByTestId('note-edit-form').count();
    const aComposerStillKept = await page.locator('[data-testid="ps-composer"]').inputValue();
    const passD3 =
      cancelToastD3.includes('已放弃未保存的修改') &&
      formAfterCancelD3 === 0 &&
      previewTitleAfterCancel === '会话A原始标题' &&
      bComposerKept === DRAFT_COMPOSER_B &&
      formAfterReturnA === 0 &&
      aComposerStillKept === DRAFT_COMPOSER_A;
    rec.record(
      'D3-cancel-clears-edit-draft-and-isolates-session-b',
      passD3,
      `toast="${cancelToastD3}" formAfterCancel=${formAfterCancelD3} bComposer="${bComposerKept}" formOnReturnA=${formAfterReturnA} aComposer="${aComposerStillKept}"`,
    );

    // 6. 会话 B 发送消息后输入框草稿被清空（刷新不再回填，且存储键已清）
    await switchViaHistory(DRAFT_SID_B);
    await page.getByTestId('btn-send').click();
    await waitStreamDone(20000);
    await page.waitForTimeout(400);
    const bComposerAfterSend = await page.locator('[data-testid="ps-composer"]').inputValue();
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1000);
    if ((await page.getByTestId('ps-panel').count()) === 0) {
      await page.getByTestId('ps-ball').click();
      await page.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    const bComposerAfterReload = await page.locator('[data-testid="ps-composer"]').inputValue();
    const bDraftStorage = await ctrl.evaluate(
      async (sid) => (await chrome.storage.local.get('ps.d.' + sid))['ps.d.' + sid] ?? null,
      DRAFT_SID_B,
    );
    const passD4 =
      bComposerAfterSend === '' &&
      bComposerAfterReload === '' &&
      bDraftStorage === null;
    rec.record(
      'D4-send-clears-composer-draft-permanently',
      passD4,
      `afterSend="${bComposerAfterSend}" afterReload="${bComposerAfterReload}" storageDraft=${JSON.stringify(bDraftStorage)}`,
    );

    // 7. 会话 A 编辑保存成功后编辑草稿被清除（切走切回保持保存后的预览态）
    await switchViaHistory(DRAFT_SID_A);
    await cardA.getByTestId('note-edit').click();
    await cardA.getByTestId('note-edit-form').waitFor({ timeout: 5000 });
    const SAVED_TITLE_A = '会话A保存后的新标题';
    const SAVED_BODY_A = '会话A保存后的新正文内容';
    await cardA.getByTestId('note-edit-title').fill(SAVED_TITLE_A);
    await cardA.getByTestId('note-edit-body').fill(SAVED_BODY_A);
    await page.waitForTimeout(300); // 先让草稿落盘
    await cardA.getByTestId('note-edit-save').click();
    await cardA.getByTestId('note-card-body').waitFor({ timeout: 5000 });
    await page.waitForTimeout(300);

    await switchViaHistory(DRAFT_SID_B);
    await switchViaHistory(DRAFT_SID_A);
    const formAfterSaveReturn = await cardA.getByTestId('note-edit-form').count();
    const finalTitleA = ((await cardA.locator('.note-card-title').textContent()) ?? '').trim();
    const finalBodyA = ((await cardA.getByTestId('note-card-body').textContent()) ?? '').trim();
    const aDraftStorage = await ctrl.evaluate(
      async (sid) => (await chrome.storage.local.get('ps.d.' + sid))['ps.d.' + sid] ?? null,
      DRAFT_SID_A,
    );
    const passD5 =
      formAfterSaveReturn === 0 &&
      finalTitleA === SAVED_TITLE_A &&
      finalBodyA.includes(SAVED_BODY_A) &&
      !aDraftStorage?.noteEdit;
    rec.record(
      'D5-save-clears-note-edit-draft-stays-preview',
      passD5,
      `formOnReturn=${formAfterSaveReturn} title="${finalTitleA}" hasNoteEditDraft=${Boolean(aDraftStorage?.noteEdit)}`,
    );
  }

  // ==================== R3-A4: 关页续答（文字+卡片由 SW 落盘，页 B 完整恢复） ====================
  {
    await useMockLlm();
    mockLlmMode = 'text_then_draft';
    mockCardTurnText = '关页续答同轮文字：卡片已按页面内容整理完毕。';
    mockDraftPayload = { title: 'A4关页续答卡片', body: '## 关页续答\n\n- SW 落盘应保留同轮文字与卡片' };
    mockStreamFirstDelay = 400;
    mockStreamToolDelay = 3200; // 关页窗口：文字已显示、工具调用尚未到达
    await page.getByTestId('btn-new-chat').click();
    await page.waitForTimeout(400);
    await sendPrompt('关页续答：把当前页面整理成笔记卡片');
    await page.getByTestId('stream-answer').waitFor({ timeout: 8000 });
    await page.waitForTimeout(900); // 文字增量已到达，工具调用未到
    await page.close(); // 关页 → 端口断开 → SW detached 续跑
    // 页 B：新标签默认收起，先点击悬浮球展开浮窗，再检查气泡内文字与卡片
    const pB = await ctx.newPage();
    await pB.bringToFront();
    await pB.goto('https://example.org/', { waitUntil: 'load', timeout: 45000 });
    await pB.waitForTimeout(1000);
    if ((await pB.getByTestId('ps-panel').count()) === 0) {
      await pB.getByTestId('ps-ball').waitFor({ timeout: 10000 });
      await pB.getByTestId('ps-ball').click();
      await pB.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    }
    await pB.waitForTimeout(500);
    let a4State = null;
    for (let i = 0; i < 100 && !a4State; i++) {
      await sleep(400);
      a4State = await pB.evaluate(() => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const article = [...(root?.querySelectorAll('article.answer') ?? [])].find(
          (a) => a.querySelector('[data-testid="note-card-text"]') && a.querySelector('[data-testid="note-card"]'),
        );
        if (!article) return null;
        const text = article.querySelector('[data-testid="note-card-text"]');
        const card = article.querySelector('[data-testid="note-card"]');
        return {
          text: (text.textContent ?? '').trim(),
          cardAfterText: !!(text.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING),
        };
      }).catch(() => null);
    }
    const { session: sessA4 } = await getActiveSession();
    const lastA4 = sessA4?.messages?.[sessA4.messages.length - 1];
    const passA4 =
      !!a4State &&
      a4State.text === mockCardTurnText &&
      a4State.cardAfterText &&
      lastA4?.content === mockCardTurnText &&
      lastA4?.note?.title === 'A4关页续答卡片';
    rec.record(
      'A4-tabclose-detached-persists-text-and-card',
      passA4,
      `render=${JSON.stringify(a4State)} persisted=${JSON.stringify({ contentEq: lastA4?.content === mockCardTurnText, title: lastA4?.note?.title })}`,
    );
    await shot(pB, 'note-card-r3-04-tabclose.png');
    await pB.close();
    mockLlmMode = 'chat';
  }

  await clearTaskStorage(ctrl);
  await clearSessionStorage(ctrl);
  await page.close().catch(() => {}); // A4 关页续答后 page 可能已关闭
  await ctrl.close();
} catch (e) {
  fatal = true;
  console.error('NOTE-CARD E2E FATAL:', e);
} finally {
  await ctx.close().catch(() => {});
  restMock.close();
  localServer.close();
}

const ok = rec.finish();
if (pageErrors.length) console.log('PAGE ERRORS:', pageErrors);
if (fatal || recordedCount === 0) {
  console.error(`NOTE-CARD E2E ABORTED: fatal=${fatal} recordedCount=${recordedCount}`);
  process.exit(2);
}
process.exit(ok ? 0 : 1);
