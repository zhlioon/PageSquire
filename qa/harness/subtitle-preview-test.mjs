// 字幕零模型三件套专项（commit 2b64e00）：
//  S1  入口与预览：引用面板字幕徽标(现为 button) → 预览抽屉；行格式 [mm:ss] 内容；打开期间流式回复不打断；返回；Escape 逐层
//  S2  复制全部 → 剪贴板 === 预览全文；toast「字幕已复制」
//  S4  Obsidian 未连接（无 mock）→ 点保存立即(<2s) toast 固定指路文案；按钮恢复
//  S3  起 rest-vault-mock 后保存 → vault 断言 11_Generate/<净化标题>-字幕.md + frontmatter + 时间戳正文；toast 路径
//  S5  重名不覆盖：再保存 → 时间戳后缀路径；首份内容未变
//  S6  a) 保存中在途禁用（延迟 mock 断言恰好 1 次 PUT + 按钮态恢复）
//      b) 截断源优先任务缓存：假 bvid（重拉必败）+ 同 bvid 同 P 任务缓存 → 展示缓存全文且无降级警示（= 未走重拉）
//      c) 无缓存重拉失败（假 bvid）→ 展示截断版 + subtitle-partial-warn
//      d) 分 P 视频(?p=2) 重拉：CDP 监听 SW 网络，player 接口 cid === P2 的 cid（page 透传正确）
import {
  launchEdge, getExtId, openExtPage, writeSessionRecord, writeTaskRecord,
  makeRecorder, shot, readRestApiKey, VAULT, seedLlmProfile,
} from './lib.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const rec = makeRecorder('subtitle-preview');
const ctx = await launchEdge();
await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://example.com' });

// ---------- 本地 mock LLM（SSE）：chat=两段快回；slow=每段延迟 700ms（S1 流式期间开预览） ----------
let mockMode = 'chat';
const mock = http.createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const step = (fn) => new Promise((r) => setTimeout(r, mockMode === 'slow' ? 700 : 20)).then(fn);
    (async () => {
      await step(() => chunk({ choices: [{ delta: { content: '已阅读字幕：' } }] }));
      await step(() => chunk({ choices: [{ delta: { content: '第3分钟提到了Coucou。' } }] }));
      await step(() => chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
      res.write('data: [DONE]\n\n');
      res.end();
    })();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- S6a 延迟 REST mock（PUT 挂 1.5s + 请求日志；写盘到 qa/tmp 临时库） ----------
const DELAY_PORT = 27901;
const DELAY_VAULT = path.resolve(import.meta.dirname, '..', 'tmp', 'qa-vault-subprev');
fs.rmSync(DELAY_VAULT, { recursive: true, force: true });
const delayLog = [];
const delayMock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const reply = (status, body = '') => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(body); };
  if (!url.pathname.startsWith('/vault/')) return reply(404);
  const rel = decodeURIComponent(url.pathname.slice('/vault/'.length));
  const abs = path.join(DELAY_VAULT, rel);
  if (req.method === 'GET') {
    if (!rel) return reply(200, '[]');
    return reply(fs.existsSync(abs) ? 200 : 404, fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '');
  }
  if (req.method === 'PUT') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      delayLog.push({ method: 'PUT', rel, at: Date.now() });
      setTimeout(() => { // 1.5s 在途窗口，供在途禁用断言
        if (fs.existsSync(abs)) return reply(500, 'file exists');
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
        reply(204);
      }, 1500);
    });
    return;
  }
  return reply(405);
});
await new Promise((r) => delayMock.listen(DELAY_PORT, '127.0.0.1', r));

// ---------- 种子数据 ----------
const SUB_URL = 'https://www.bilibili.com/video/BV1GJ411x7h7';
const SUB_TITLE = 'QA字幕测试:三件套/预览'; // 含半角 :/ → 净化后 QA字幕测试三件套预览
const SUB_LINES = 40;
// 行格式与产品 formatSubtitleText 同款：秒数进位（195s → [03:15]，分钟两位补零）
const subLine = (i) => {
  const sec = i * 5;
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `[${mm}:${ss}] 字幕第${i + 1}行：讲解 Coucou 工具的用法`;
};
const SUB_TEXT = Array.from({ length: SUB_LINES }, (_, i) => subLine(i)).join('\n');
const LAST_TS = '[03:15]'; // 第 40 行 = 39*5s = 195s
const SANITIZED = 'QA字幕测试三件套预览';
const NOTE_PATH = `11_Generate/${SANITIZED}-字幕.md`;

// S6 假 bvid（view API code!=0 必败 → 重拉必失败，从而缓存命中/降级可由内容判定）
const FAKE_BV_A = 'BV1qAtEst0aaa'; // S6b（有缓存）
const FAKE_BV_B = 'BV1qAtEst0bbb'; // S6c（无缓存）
// S6d 真多 P 视频（2026-10-29 热门：4P 赛事，P2 cid 见下；匿名无 CC 字幕也无妨——断言 player 请求的 cid）
const MULTI_BV = 'BV1Eas967EY9';
const MULTI_P2_CID = 43137565223;

const truncText = (n, tag) =>
  Array.from({ length: n }, (_, i) => `[00:${String(i * 3).padStart(2, '0')}] ${tag}第${i + 1}行（截断版）`).join('\n');

const baseSub = (over) => ({
  url: SUB_URL, bvid: 'BV1GJ411x7h7', title: SUB_TITLE, lang: '中文（自动生成）',
  text: SUB_TEXT, lines: SUB_LINES, chars: SUB_TEXT.length, truncated: false, fetchedAt: Date.now(), ...over,
});

let restMockProc = null;
const restMockPort = 27224; // rest-vault-mock.mjs 默认端口（= 测试库 data.json insecurePort）
const restApiKey = readRestApiKey();
const vaultGenDir = path.join(VAULT, '11_Generate');
fs.mkdirSync(vaultGenDir, { recursive: true });
// 清历史残留（同名单测可能跑过多次）
for (const f of fs.readdirSync(vaultGenDir)) if (f.startsWith(SANITIZED)) fs.rmSync(path.join(vaultGenDir, f));

async function startRestMock() {
  restMockProc = spawn(process.execPath, [path.resolve(import.meta.dirname, 'rest-vault-mock.mjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('rest mock start timeout')), 8000);
    restMockProc.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(t); resolve(); } });
    restMockProc.stderr.on('data', (d) => console.error('[rest-mock stderr]', String(d)));
  });
}

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // ---------- 种子：设置 + 会话 + 任务缓存 ----------
  const origSettings = await ctrl.evaluate(async (o) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const s = cur['ps.settings'] ?? {};
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.t.'));
    rm.push('ps.sessions', 'ps.tasks', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    await chrome.storage.local.set({
      'ps.settings': {
        ...s,
        autoExpand: false,
        sessionPerTab: false, // 旧语义：新标签页接续 activeSessionId（S6 各用例切换会话靠它）
        llmBaseUrl: `http://127.0.0.1:${o.llmPort}`,
        llmApiKey: 'mock-key',
        llmModel: 'mock-model',
        restPort: 27899, // 初始指向无人端口 = Obsidian 未连接（S4）
        restApiKey: o.restApiKey,
        noteDir: '11_Generate/',
      },
      'ps.ui': { floatingVisible: false },
    });
    return { restPort: s.restPort, restApiKey: s.restApiKey, noteDir: s.noteDir, llmBaseUrl: s.llmBaseUrl, llmApiKey: s.llmApiKey, llmModel: s.llmModel };
  }, { llmPort: mockPort, restApiKey });

  // 多模型改造适配：生效 LLM 配置由 active 档案派生（见 lib.seedLlmProfile），旧式 ps.settings 播种会被清 key
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: 'mock-key', model: 'mock-model' });
  const restoreSettings = () =>
    ctrl.evaluate(async (o) => {
      const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...cur, ...o } });
    }, origSettings);

  // 主会话（未截断，S1-S5）
  await writeSessionRecord(ctrl, {
    id: 'subprev-main', title: '字幕三件套主会话', createdAt: Date.now() - 3600e3, updatedAt: Date.now() - 60e3,
    messages: [], subtitleSource: baseSub(),
  });
  // S6b 截断 + 同 bvid 同 P 任务缓存（缓存 25 行，与截断版 8 行内容可区分）
  const CACHE_LINES = Array.from({ length: 25 }, (_, i) => ({ from: i * 4, to: i * 4 + 3, content: `任务缓存行${i + 1}：完整字幕暂存于任务记录` }));
  await writeSessionRecord(ctrl, {
    id: 'subprev-cache', title: '截断有缓存', createdAt: Date.now() - 3000e3, updatedAt: Date.now() - 50e3,
    messages: [],
    subtitleSource: baseSub({ url: `https://www.bilibili.com/video/${FAKE_BV_A}?p=2`, bvid: FAKE_BV_A, title: '截断有缓存视频', text: truncText(8, '缓存场景'), lines: 8, chars: 999, truncated: true }),
  });
  await writeTaskRecord(ctrl, {
    id: 'subprev-cachetask', kind: 'bili', bvid: FAKE_BV_A, page: 2, title: '截断有缓存视频',
    status: 'done', createdAt: Date.now() - 2900e3, updatedAt: Date.now() - 2800e3, attempts: 1,
    subtitle: CACHE_LINES, subtitleLang: '中文（自动生成）',
  });
  // S6c 截断 + 无缓存 + 假 bvid（重拉必败 → 降级）
  await writeSessionRecord(ctrl, {
    id: 'subprev-nocache', title: '截断无缓存', createdAt: Date.now() - 2000e3, updatedAt: Date.now() - 40e3,
    messages: [],
    subtitleSource: baseSub({ url: `https://www.bilibili.com/video/${FAKE_BV_B}`, bvid: FAKE_BV_B, title: '截断无缓存视频', text: truncText(8, '降级场景'), lines: 8, chars: 777, truncated: true }),
  });
  // S6d 截断 + 真多 P 视频 p=2（重拉 page 透传）
  await writeSessionRecord(ctrl, {
    id: 'subprev-multip', title: '多P重拉', createdAt: Date.now() - 1000e3, updatedAt: Date.now() - 30e3,
    messages: [],
    subtitleSource: baseSub({ url: `https://www.bilibili.com/video/${MULTI_BV}?p=2`, bvid: MULTI_BV, title: '多P视频重拉测试', text: truncText(6, '多P场景'), lines: 6, chars: 555, truncated: true }),
  });
  await ctrl.evaluate(async () => { await chrome.storage.local.set({ 'ps.activeSessionId': 'subprev-main' }); });

  /** 开新页面 → 展开浮窗（返回 page；调用方负责 close 与归一化） */
  async function openPanel() {
    await ctrl.evaluate(async () => { await chrome.storage.local.set({ 'ps.ui': { floatingVisible: false } }); });
    const p = await ctx.newPage();
    await p.bringToFront();
    await p.goto('https://example.com/', { waitUntil: 'load' });
    await p.waitForTimeout(1200);
    await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
    await p.waitForTimeout(400);
    return p;
  }
  /** 引用面板 → 点字幕徽标 → 预览出现（焦点落在徽标按钮上，供后续 Escape） */
  async function openPreview(p) {
    // A3：来源入口双路（＋弹出层引用管理 / 输入区 source-trigger），后者更直接
    if ((await p.getByTestId('ps-sources-drawer').count()) === 0) {
      await p.getByTestId('btn-source-trigger').click();
      await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 3000 });
    }
    await p.getByTestId('btn-open-subtitle').click();
    await p.getByTestId('subtitle-preview').waitFor({ timeout: 3000 });
  }

  // ============ S1 入口与预览 ============
  {
    const p = await openPanel();
    // 徽标现在是 button（原为 span）
    await p.getByTestId('btn-plus').click();
    await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
    await p.getByTestId('btn-sources').click();
    await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 3000 });
    const tagIsButton = await p.getByTestId('btn-open-subtitle').evaluate((el) => el.tagName === 'BUTTON');
    rec.record('S1-badge-is-button', tagIsButton, `tagName=${tagIsButton ? 'BUTTON' : 'not-button'}`);

    await p.getByTestId('btn-open-subtitle').click();
    await p.getByTestId('subtitle-preview').waitFor({ timeout: 3000 });
    await p.waitForTimeout(200);
    // 行内容与格式：[mm:ss] 内容（sub-ts 时间戳 + sub-tx 正文）
    const rows = await p.locator('[data-testid="subtitle-lines"] .transcript-row').evaluateAll((els) =>
      els.map((el) => {
        const ts = el.querySelector('time')?.textContent ?? '';
        const tx = el.querySelector('span')?.textContent ?? '';
        return { ts, tx };
      }),
    );
    const countOk = rows.length === SUB_LINES;
    const fmtOk = rows.every((r) => /^\[\d{1,3}:\d{2}]$/.test(r.ts) && r.tx.length > 0);
    const firstOk = rows[0]?.ts === '[00:00]' && rows[0]?.tx.includes('字幕第1行');
    const lastOk = rows[rows.length - 1]?.ts === LAST_TS && rows[rows.length - 1]?.tx.includes(`字幕第${SUB_LINES}行`);
    rec.record('S1-preview-lines-format', countOk && fmtOk && firstOk && lastOk,
      `rows=${rows.length}/${SUB_LINES} fmtOk=${fmtOk} first=${JSON.stringify(rows[0])} last=${JSON.stringify(rows[rows.length - 1])}`);
    const meta = await p.getByTestId('subtitle-preview').locator('.layer-top .layer-detail').textContent().catch(() => '');
    rec.record('S1b-meta-lang-lines', !!meta && meta.includes('中文（自动生成）') && meta.includes(`${SUB_LINES} 行`), `meta=${meta}`);
    await shot(p, 'subtitle-preview-01-open.png');

    // 打开期间流式回复不被打断：慢流进行中发问题 → 重开预览 → 流式完成时预览仍开
    await p.getByTestId('btn-subtitle-close').click(); // 返回引用面板
    await p.waitForTimeout(200);
    await p.locator('[data-testid="ps-sources-drawer"] .layer-top .icon-button').first().click(); // 关引用面板露出输入框
    await p.waitForTimeout(200);
    mockMode = 'slow';
    await p.locator('[data-testid=ps-composer]').fill('视频第三分钟讲了什么？');
    await p.getByTestId('btn-send').click();
    await openPreview(p); // 流式进行中（~2.8s）打开预览
    let replyDone = false;
    let streamPass = null;
    for (let i = 0; i < 24; i++) {
      await p.waitForTimeout(500);
      const bubble = await p.locator('article.answer .answer-content').last().textContent().catch(() => '');
      const previewStill = (await p.getByTestId('subtitle-preview').count()) === 1;
      if (!previewStill) { streamPass = false; break; }
      if (bubble.includes('Coucou')) { replyDone = true; streamPass = (await p.getByTestId('subtitle-preview').count()) === 1; break; }
    }
    rec.record('S1c-stream-not-interrupted', streamPass === true,
      streamPass === null ? '流式回复超时未完成' : streamPass ? '流式回复完成且预览保持打开' : '预览在流式期间被关闭');
    mockMode = 'chat';

    // 返回：回引用面板（预览关、引用面板在）
    await p.getByTestId('btn-subtitle-close').click();
    await p.waitForTimeout(200);
    const previewGone = (await p.getByTestId('subtitle-preview').count()) === 0;
    const sourcesBack = (await p.getByTestId('ps-sources-drawer').count()) === 1;
    rec.record('S1d-back-to-sources', previewGone && sourcesBack, `previewGone=${previewGone} sourcesBack=${sourcesBack}`);

    // Escape 逐层：预览+引用面板同开 → Esc1 关引用面板（预览在）→ Esc2 关预览
    await p.getByTestId('btn-open-subtitle').click();
    await p.getByTestId('subtitle-preview').waitFor({ timeout: 3000 });
    await p.waitForTimeout(400);
    // A3 Esc 逐层：transcript → sources（先回来源层，不直接关）→ 主界面
    await p.keyboard.press('Escape');
    await p.waitForTimeout(700); // 层切换 + 焦点转移异步
    const cnt = (tid) => p.evaluate((t) => document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelectorAll(`[data-testid=${t}]`).length ?? 0, tid);
    const afterEsc1 = {
      sources: (await cnt('ps-sources-drawer')) === 1,
      preview: (await cnt('subtitle-preview')) === 0,
      panel: (await cnt('ps-panel')) === 1,
    };
    await p.keyboard.press('Escape');
    await p.waitForTimeout(200);
    const seq2 = await p.evaluate(() => new Promise((resolve) => {
      const out = [];
      const iv = setInterval(() => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const layer = root?.querySelector('.layer')?.dataset.testid ?? '无';
        out.push(layer);
        if (out.length >= 10) { clearInterval(iv); resolve(out); }
      }, 120);
    }));
    const afterEsc2 = {
      sources: (await cnt('ps-sources-drawer')) === 0,
      panel: (await cnt('ps-panel')) === 1,
    };
    rec.record('S1e-escape-layered',
      afterEsc1.sources && afterEsc1.preview && afterEsc1.panel && afterEsc2.sources && afterEsc2.panel,
      `esc1(sources=${afterEsc1.sources},previewGone=${afterEsc1.preview},panel=${afterEsc1.panel}) esc2(sourcesGone=${afterEsc2.sources},panel=${afterEsc2.panel})`);
    await p.close();
  }

  // ============ S2 复制全部 ============
  {
    const p = await openPanel();
    await openPreview(p);
    // A3：transcript 层先取完整字幕（loading 态按钮禁用）——等按钮可用
    await p.getByTestId('btn-copy-subs').waitFor({ timeout: 8000 });
    for (let i = 0; i < 30; i++) {
      if (!(await p.getByTestId('btn-copy-subs').isDisabled())) break;
      await p.waitForTimeout(250);
    }
    try {
      await p.getByTestId('btn-copy-subs').click({ timeout: 8000 });
    } catch (e) {
      const st = await p.getByTestId('subtitle-preview').evaluate((el) => ({
        disabledCopy: el.querySelector('[data-testid=btn-copy-subs]')?.disabled,
        disabledSave: el.querySelector('[data-testid=btn-save-subs]')?.disabled,
        loading: !!el.querySelector('.sub-loading'),
        html: el.innerHTML.slice(0, 200),
      })).catch((e2) => 'layer缺失:' + String(e2).slice(0, 80));
      console.log('S2 转储:', JSON.stringify(st));
      throw e;
    }
    let toast = '';
    for (let i = 0; i < 12 && !toast; i++) {
      await p.waitForTimeout(250);
      toast = await p.getByTestId('ps-toast').textContent().catch(() => '');
    }
    rec.record('S2-copy-toast', toast === '字幕已复制', `toast=${toast}`);
    const expected = await p.locator('[data-testid="subtitle-lines"] .transcript-row').evaluateAll((els) =>
      els.map((el) => {
        const ts = el.querySelector('time')?.textContent ?? '';
        const tx = el.querySelector('span')?.textContent ?? '';
        return `${ts} ${tx}`;
      }).join('\n'),
    );
    const clip = await p.evaluate(() => navigator.clipboard.readText());
    // Windows 剪贴板对 CF_UNICODETEXT 做 CRLF 规范化（Chromium 写入系统剪贴板时转换，
    // 与复制走 writeText 还是 execCommand 兜底无关）——平台标准行为，粘贴换行正常；
    // 断言按换行规范化后比较全文
    const clipNorm = clip.replace(/\r\n/g, '\n');
    rec.record('S2-clipboard-equals-preview', clipNorm === expected && clipNorm === SUB_TEXT,
      `clipNorm===expected:${clipNorm === expected} clipNorm===SUB_TEXT:${clipNorm === SUB_TEXT} len=${clipNorm.length}/${SUB_TEXT.length} 换行=${clip.includes('\r\n') ? 'CRLF(平台规范化)' : 'LF'}`);
    await shot(p, 'subtitle-preview-02-copied.png');

    // ============ S4 Obsidian 未连接（restPort=27899 无人监听）→ 立即失败 ============
    const t0 = Date.now();
    await p.getByTestId('btn-save-subs').waitFor({ timeout: 8000 });
    for (let i = 0; i < 30; i++) {
      if (!(await p.getByTestId('btn-save-subs').isDisabled())) break;
      await p.waitForTimeout(250);
    }
    await p.getByTestId('btn-save-subs').click();
    let failToast = '';
    for (let i = 0; i < 40 && !failToast; i++) {
      await p.waitForTimeout(100);
      failToast = await p.getByTestId('ps-toast').textContent().catch(() => '');
    }
    const elapsed = Date.now() - t0;
    rec.record('S4-unreachable-immediate-toast',
      failToast === '未保存：Obsidian 未连接。可先复制，或打开 Obsidian 后重试' && elapsed < 2000,
      `toast=${failToast} elapsed=${elapsed}ms`);
    const btnState = await p.getByTestId('btn-save-subs').evaluate((el) => ({ disabled: el.disabled, text: el.textContent }));
    rec.record('S4b-button-restored', btnState.disabled === false && btnState.text.includes('存入 Obsidian'), JSON.stringify(btnState));
    await shot(p, 'subtitle-preview-03-unreachable.png');

    // ============ S3 起 mock → 切回 mock 端口 → 再保存成功（即时动作可重试） ============
    await startRestMock();
    await ctrl.evaluate(async (port) => {
      const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...cur, restPort: port } });
    }, restMockPort);
    await p.getByTestId('btn-save-subs').waitFor({ timeout: 8000 });
    for (let i = 0; i < 30; i++) {
      if (!(await p.getByTestId('btn-save-subs').isDisabled())) break;
      await p.waitForTimeout(250);
    }
    await p.getByTestId('btn-save-subs').click();
    let okToast = '';
    for (let i = 0; i < 60 && !okToast.includes('已存好'); i++) {
      await p.waitForTimeout(100);
      okToast = await p.getByTestId('ps-toast').textContent().catch(() => '');
    }
    rec.record('S3-save-toast-path', okToast === `字幕已存好：${NOTE_PATH}`, `toast=${okToast}`);
    const abs = path.join(VAULT, NOTE_PATH);
    const exists = fs.existsSync(abs);
    let content = '';
    if (exists) content = fs.readFileSync(abs, 'utf8');
    const fmOk = exists &&
      content.includes(`title: "${SUB_TITLE}"`) &&
      content.includes(`source: "${SUB_URL}"`) &&
      content.includes('source_type: bilibili') &&
      /\ndate: "\d{4}-\d{2}-\d{2} \d{2}:\d{2}"/.test(content) &&
      content.includes('tags:') && content.includes('- "字幕"') &&
      content.includes(`# ${SUB_TITLE}`);
    const bodyOk = exists && content.includes('[00:00] 字幕第1行：讲解 Coucou 工具的用法') &&
      content.includes(`${LAST_TS} 字幕第${SUB_LINES}行`);
    rec.record('S3b-vault-file-content', fmOk && bodyOk, `exists=${exists} fmOk=${fmOk} bodyOk=${bodyOk} path=${NOTE_PATH}`);
    await shot(p, 'subtitle-preview-04-saved.png');

    // ============ S5 重名不覆盖：再保存 → 时间戳后缀 + 首份未变 ============
    await p.waitForTimeout(300);
    await p.getByTestId('btn-save-subs').waitFor({ timeout: 8000 });
    for (let i = 0; i < 30; i++) {
      if (!(await p.getByTestId('btn-save-subs').isDisabled())) break;
      await p.waitForTimeout(250);
    }
    await p.getByTestId('btn-save-subs').click();
    let toast5 = '';
    for (let i = 0; i < 60 && !toast5; i++) {
      await p.waitForTimeout(100);
      const t = await p.getByTestId('ps-toast').textContent().catch(() => '');
      if (t && t !== okToast) toast5 = t;
    }
    const m5 = /字幕已存好：(.+)$/.exec(toast5);
    const uniqOk = !!m5 && new RegExp(`^11_Generate/${SANITIZED}-字幕-\\d{8}-\\d{6}\\.md$`).test(m5[1]);
    const firstUnchanged = fs.existsSync(abs) && fs.readFileSync(abs, 'utf8') === content;
    const secondExists = m5 ? fs.existsSync(path.join(VAULT, m5[1])) : false;
    rec.record('S5-unique-path-no-overwrite', uniqOk && firstUnchanged && secondExists,
      `toast5=${toast5} firstUnchanged=${firstUnchanged} secondOnDisk=${secondExists}`);
    await p.close();
  }

  // ============ S6a 保存中在途禁用（延迟 mock：恰好 1 次 PUT） ============
  {
    const p = await openPanel();
    await openPreview(p);
    await p.waitForTimeout(200);
    await ctrl.evaluate(async (port) => {
      const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({ 'ps.settings': { ...cur, restPort: port } });
    }, DELAY_PORT);
    delayLog.length = 0;
    await p.getByTestId('btn-save-subs').waitFor({ timeout: 8000 });
    for (let i = 0; i < 30; i++) {
      if (!(await p.getByTestId('btn-save-subs').isDisabled())) break;
      await p.waitForTimeout(250);
    }
    await p.getByTestId('btn-save-subs').click();
    await p.waitForTimeout(250); // 已发出请求、在 1.5s 在途窗口内
    const inFlight = await p.getByTestId('btn-save-subs').evaluate((el) => ({ disabled: el.disabled, text: el.textContent }));
    // 在途期间再点（disabled 按钮 onclick 不触发）
    await p.getByTestId('btn-save-subs').evaluate((el) => el.click());
    await p.waitForTimeout(200);
    const putsInFlight = delayLog.filter((l) => l.method === 'PUT').length;
    let okToast = '';
    for (let i = 0; i < 50 && !okToast.includes('已存好'); i++) {
      await p.waitForTimeout(100);
      okToast = await p.getByTestId('ps-toast').textContent().catch(() => '');
    }
    const restored = await p.getByTestId('btn-save-subs').evaluate((el) => ({ disabled: el.disabled, text: el.textContent }));
    const putsTotal = delayLog.filter((l) => l.method === 'PUT').length;
    rec.record('S6a-inflight-disabled',
      inFlight.disabled === true && inFlight.text.includes('正在存入') && putsInFlight === 1 && putsTotal === 1 &&
      restored.disabled === false && restored.text.includes('存入 Obsidian'),
      `inFlight=${JSON.stringify(inFlight)} putsInFlight=${putsInFlight} putsTotal=${putsTotal} restored=${JSON.stringify(restored)}`);
    await shot(p, 'subtitle-preview-05-saving.png');
    await p.close();
  }

  /** 切会话（写 activeSessionId → 新页面接续）并打开预览；返回 page */
  async function openSessionPreview(sid) {
    await ctrl.evaluate(async (id) => { await chrome.storage.local.set({ 'ps.activeSessionId': id }); }, sid);
    const p = await openPanel();
    await openPreview(p);
    return p;
  }

  // ============ S6b 截断源：优先任务缓存（假 bvid 重拉必败 → 命中缓存可由内容证明未走重拉） ============
  {
    const p = await openSessionPreview('subprev-cache');
    // 轮询终态（缓存是本地读，应很快；loading 态可能一闪而过，仅记录）
    let rows = [];
    let warn = true;
    let loadingSeen = false;
    for (let i = 0; i < 30; i++) {
      await p.waitForTimeout(300);
      if ((await p.locator('.sub-loading').count()) === 1) loadingSeen = true;
      warn = (await p.getByTestId('subtitle-partial-warn').count()) === 1;
      const loading = (await p.locator('.sub-loading').count()) === 1;
      rows = await p.locator('[data-testid="subtitle-lines"] .transcript-row').evaluateAll((els) =>
        els.map((el) => el.querySelector('span')?.textContent ?? ''));
      if (!loading && rows.length > 0) break;
    }
    const cacheHit = rows.length === 25 && rows.some((t) => t.includes('任务缓存行1')) && rows.some((t) => t.includes('任务缓存行25'));
    rec.record('S6b-task-cache-hit-no-network',
      cacheHit && !warn,
      `rows=${rows.length} first=${rows[0] ?? ''} last=${rows[rows.length - 1] ?? ''} warn=${warn} loadingSeen=${loadingSeen}（假bvid重拉必败→非降级即未走重拉）`);
    await shot(p, 'subtitle-preview-06-cache-hit.png');
    await p.close();
  }

  // ============ S6c 无缓存重拉失败 → 截断版 + 警示 ============
  {
    const p = await openSessionPreview('subprev-nocache');
    let rows = [];
    let warn = false;
    let loadingSeen = false;
    for (let i = 0; i < 40; i++) { // 重拉失败需网络往返（假 bvid view API 快速报错）
      await p.waitForTimeout(300);
      if ((await p.locator('.sub-loading').count()) === 1) loadingSeen = true;
      warn = (await p.getByTestId('subtitle-partial-warn').count()) === 1;
      rows = await p.locator('[data-testid="subtitle-lines"] .transcript-row').evaluateAll((els) =>
        els.map((el) => el.querySelector('span')?.textContent ?? ''));
      const loading = (await p.locator('.sub-loading').count()) === 1;
      if (!loading && rows.length > 0 && warn) break;
    }
    const degraded = rows.length === 8 && rows[0]?.includes('降级场景第1行') && rows[7]?.includes('降级场景第8行');
    const copyEnabled = await p.getByTestId('btn-copy-subs').evaluate((el) => el.disabled === false);
    rec.record('S6c-refetch-fail-degraded', degraded && warn && copyEnabled,
      `loadingSeen=${loadingSeen} rows=${rows.length} degraded=${degraded} warn=${warn} copyEnabled=${copyEnabled}`);
    await shot(p, 'subtitle-preview-07-degraded.png');
    await p.close();
  }

  // ============ S6d 分 P (?p=2) 重拉命中正确分 P：SW 内运行时 patch fetch 观测（不改动产品代码） ============
  {
    const p = await openSessionPreview('subprev-multip');
    let swUrls = null;
    let swErr = '';
    try {
      // 确保 SW 存活（openSessionPreview 的第一次重拉后可能闲置），再注入观测
      await ctrl.evaluate(() => chrome.runtime.sendMessage({ type: 'sw.wake' }).catch(() => {}));
      await p.waitForTimeout(600);
      let sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
      if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 8000 });
      await sw.evaluate(() => {
        if (!globalThis.__qaPatched) {
          globalThis.__qaPatched = true;
          globalThis.__qaUrls = [];
          const of = globalThis.fetch;
          globalThis.fetch = function patchFetch(...a) {
            try {
              const u = a[0];
              globalThis.__qaUrls.push(typeof u === 'string' ? u : u && u.url ? u.url : String(u));
            } catch { /* 观测失败不影响功能 */ }
            return of.apply(this, a);
          };
        } else {
          globalThis.__qaUrls.length = 0;
        }
      });
      swUrls = () => sw.evaluate(() => [...(globalThis.__qaUrls ?? [])]);
    } catch (e) {
      swErr = String(e).slice(0, 120);
    }
    if (swUrls) {
      // 预览首次打开的重拉已发生——关掉重开触发第二次（观测窗口内）
      await p.getByTestId('btn-subtitle-close').click();
      await p.waitForTimeout(200);
      await p.getByTestId('btn-open-subtitle').click();
      let bili = [];
      for (let i = 0; i < 50; i++) {
        await p.waitForTimeout(300);
        bili = (await swUrls()).filter((u) => u.includes('api.bilibili.com'));
        if (bili.some((u) => u.includes('/x/player/'))) break;
      }
      const viewHit = bili.some((u) => u.includes('/x/web-interface/view') && u.includes(MULTI_BV));
      const cids = [...new Set(bili.filter((u) => u.includes('/x/player/')).map((u) => /cid=(\d+)/.exec(u)?.[1]).filter(Boolean))];
      rec.record('S6d-refetch-correct-page', viewHit && cids.length === 1 && cids[0] === String(MULTI_P2_CID),
        `viewHit=${viewHit} playerCids=${JSON.stringify(cids)} expect=${MULTI_P2_CID} reqs=${bili.length}`);
      // 附带观察拉取终态（匿名无 CC 字幕 → 如实降级；有字幕 → 完整替换）
      let warn = false;
      for (let i = 0; i < 30; i++) {
        await p.waitForTimeout(300);
        warn = (await p.getByTestId('subtitle-partial-warn').count()) === 1;
        if ((await p.locator('.sub-loading').count()) === 0) break;
      }
      await shot(p, 'subtitle-preview-08-multip.png');
      console.log(`[S6d] 拉取终态：${warn ? '匿名无CC字幕→如实降级截断版' : '字幕拉取成功→完整版'}`);
    } else {
      rec.record('S6d-refetch-correct-page', false, `SKIP（SW fetch 观测注入失败：${swErr}）`);
    }
    await p.close();
  }

  await restoreSettings();
  await ctrl.close();
} catch (e) {
  rec.record('SUITE-ERROR', false, String(e).slice(0, 300));
} finally {
  await ctx.close();
  mock.close();
  delayMock.close();
  if (restMockProc) restMockProc.kill();
  fs.rmSync(DELAY_VAULT, { recursive: true, force: true });
}
process.exit(rec.finish() ? 0 : 1);
