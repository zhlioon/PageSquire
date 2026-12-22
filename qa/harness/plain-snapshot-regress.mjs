// plain-snapshot-regress.mjs —— A6 回归：B 站观看页快照改动（2e0a495）不改变普通页面行为
//   R1 普通文章页（127.0.0.1 本地页）：mode=page、Readability 正文进邮戳（BODYSEG 标记）、
//      导航噪音不进正文、C3/C4 语义字段（chars/truncated/title）不变
//   R2 选区优先（C4）：构造 ≥20 字选区 → mode=selection、正文=选段
//   R3 空白页（C3）：mode=failed、text=''、chars=0
//   R4 B 站观看页回退分支：URL 命中 isBiliWatchUrl 但 DOM 无视频信息选择器（.video-info-title/
//      .up-name/.desc-info-text 全缺失）→ biliFocusBodyText=null → 回退 Readability 老路，
//      正文=文章主体（BODYSEG-BILI），不因 URL 判定丢正文
//   R5（A7 组成）扩展加载：SW 存活 + dist manifest 版本一致
// mock LLM（127.0.0.1 SSE）驱动浮窗真实发送链路；不需要真实 key。
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('plain-snapshot');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

// ---------- 本地测试页（127.0.0.1：http 注入内容脚本，与 opt-c 同法） ----------
const latestSessionOf = async (ctrl) => {
  const map = await L.readSessionsMap(ctrl);
  return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
};
const pagePort = await freePort();
const PAGE = `http://127.0.0.1:${pagePort}`;
const PLAIN_BODY = 'BODYSEG-PLAIN 甲页正文：这一段是文章主体内容，Readability 应当完整提取，包含足够的文字量让解析器判定主体。结尾再补一句 RADTAIL-PLAIN。';
const pages = {
  '/plain.html': `<!doctype html><html><head><meta charset="utf-8"><title>普通文章页·回归</title></head>
<body><nav>NAVJUNK-PLAIN 导航栏噪音链接一 导航栏噪音链接二</nav>
<article><h1>普通文章页标题</h1><p>${PLAIN_BODY}</p></article></body></html>`,
  '/blank.html': `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>空白控制页</title></head><body></body></html>`,
};
const pageServer = http.createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  const html = pages[url];
  if (html) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); }
  else { res.writeHead(404); res.end('not found'); }
});
await new Promise((r) => pageServer.listen(pagePort, '127.0.0.1', r));

// ---------- mock LLM（普通文字回复即可；断言全部落在 stamp 上） ----------
const llmPort = await freePort();
const llm = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    chunk({ choices: [{ delta: { content: '回归占位回复。PLAINMRK' } }] });
    chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => llm.listen(llmPort, '127.0.0.1', r));

const BILI_FAKE_BVID = 'BV1QAREGRE55';
const BILI_FAKE_URL = `https://www.bilibili.com/video/${BILI_FAKE_BVID}`;

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);

  // R5 扩展加载（A7 组成）：SW 存活 + manifest 版本一致（dist 即本轮构建）
  const sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
  const manifest = JSON.parse(fs.readFileSync(path.join(L.DIST, 'manifest.json'), 'utf8'));
  const swAlive = !!sw && (await sw.evaluate(() => chrome.runtime.id).catch(() => null)) === extId;
  rec.record('R5-ext-loaded-sw-alive', swAlive && !!manifest.version,
    `sw=${sw ? 'alive' : 'dead'} extId=${extId} manifestVersion=${manifest.version}`);

  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  // 指向 mock LLM（不动真实 key），结束不恢复（ps.settings 本就指向真实 LLM，恢复见 finally）
  const origSettings = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {});
  await ctrl.evaluate(async (cfg) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...cur, ...cfg }, 'ps.ui': { floatingVisible: false },
      'ps.modelProfiles.local': [{id:'mock',name:'本机',provider:'本机',model:cfg.llmModel,protocol:'chat-completions',apiKey:cfg.llmApiKey,baseUrl:cfg.llmBaseUrl}],
      'ps.modelProfiles.meta': {sync:false,initialized:true,activeId:'mock'},
    });
  }, { llmBaseUrl: `http://127.0.0.1:${llmPort}/v1`, llmApiKey: 'mock-key', llmModel: 'mock-model' });
  await L.clearSessionStorage(ctrl);

  // 假 B 站观看页：URL 命中 isBiliWatchUrl，DOM 无 .video-info-title/.up-name/.desc-info-text/h1
  // （h1 是产品代码的标题兜底——放了 h1 就不算"选择器全缺失"，不触发回退；这里构造真正的全缺失）
  await ctx.route(`${BILI_FAKE_URL}*`, (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><title>假B站页_哔哩哔哩_bilibili</title></head>
<body><article><p>BODYSEG-BILI 这是无视频信息选择器也无 h1 的 B 站观看页主体段落，应当经 Readability 提取。RADTAIL-BILI。</p><p>第二段补充内容，保证 Readability 有足够主体判定材料，避免因篇幅过短解析失败。</p></article></body></html>`,
    }),
  );

  const askAndStamp = async (url, question, prepare = null) => {
    const p = await ctx.newPage();
    await p.bringToFront();
    await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await sleep(1200);
    await p.getByTestId('ps-ball').click({ timeout: 8000 }).catch(() => {});
    await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await p.getByTestId('btn-new-chat').click();
    await sleep(600);
    if (prepare) await prepare(p);
    await p.locator('[data-testid=ps-composer]').fill(question);
    await p.getByTestId('btn-send').click();
    // 等该问题的 user 消息（带 stamp）落库
    for (let i = 0; i < 30; i++) {
      await sleep(400);
      const s = await latestSessionOf(ctrl);
      const m = [...(s?.messages ?? [])].reverse().find((x) => x.role === 'user' && (x.content ?? '').includes(question.slice(0, 8)));
      if (m?.stamp) {
        // R2：整页正文在 ps.pages.<sessionId> 记录里，消息 stamp.text 置空——正文断言随迁
        const pages = (await ctrl.evaluate(async (sid) => (await chrome.storage.local.get(`ps.pages.${sid}`))[`ps.pages.${sid}`] ?? {}, s.id)) ?? {};
        const record = Object.values(pages).find((r) => r.url === m.stamp.url);
        await p.close().catch(() => {});
        return { stamp: m.stamp, recordText: record?.text ?? '' };
      }
    }
    await p.close().catch(() => {});
    return null;
  };

  // R1 普通文章页：Readability 正文 + C3/C4 字段
  {
    const r1 = await askAndStamp(`${PAGE}/plain.html`, '总结这个页面 R1Q');
    const r1Text = r1?.recordText ?? '';
    const ok = !!r1 && r1.stamp.mode === 'page' && (r1.stamp.text ?? '') === ''
      && r1Text.includes('BODYSEG-PLAIN') && !r1Text.includes('NAVJUNK')
      && (r1.stamp.chars ?? 0) > 50 && r1.stamp.truncated === false &&
      (r1.stamp.title ?? '').includes('普通文章页');
    rec.record('R1-plain-page-readability', ok,
      `mode=${r1?.stamp.mode} stampEmpty=${(r1?.stamp.text ?? '') === ''} body=${r1Text.includes('BODYSEG-PLAIN')} noNav=${!r1Text.includes('NAVJUNK')} chars=${r1?.stamp.chars} title=${r1?.stamp.title}`);
  }
  // R2 选区优先（C4 不变）
  {
    const st = (await askAndStamp(`${PAGE}/plain.html`, '针对选区提问 R2Q', async (p) => {
      const selectFirstParagraph = () => p.evaluate(() => {
        const el = document.querySelectorAll('article p')[0];
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await selectFirstParagraph();
      // 0.7：点图标＝打开快捷提问小窗；转移入口是收起态主图标——面板展开时先收起
      // （收起按「点外部」关小窗、草稿保留），重设同一选区让划选图标重现后再走转移
      if (await p.getByTestId('ps-panel').isVisible().catch(() => false)) {
        await p.getByTestId('btn-collapse').click();
        await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
        await sleep(300);
        await selectFirstParagraph();
      }
      await p.getByTestId('btn-page-quote').click();
      await p.getByTestId('quick-ask').waitFor({ state: 'visible', timeout: 5000 });
      await p.getByTestId('ps-ball').click();
      await p.getByTestId('quote-question').waitFor({ state: 'visible', timeout: 5000 });
      await p.getByTestId('quote-question').press('Enter');
      await sleep(400);
    })) ?? { stamp: null };
    const ok = !!st.stamp && st.stamp.mode === 'selection' && (st.stamp?.text ?? '').includes('BODYSEG-PLAIN');
    rec.record('R2-selection-first-unchanged', ok, `mode=${st.stamp?.mode} hasSel=${(st.stamp?.text ?? '').includes('BODYSEG-PLAIN')}`);
  }
  // R3 空白页：failed 语义（C3 不变）
  {
    const st = (await askAndStamp(`${PAGE}/blank.html`, '总结这个页面 R3Q')) ?? { stamp: null };
    const ok = !!st.stamp && st.stamp.mode === 'failed' && (st.stamp.text ?? '') === '' && (st.stamp.chars ?? -1) === 0;
    rec.record('R3-blank-failed-unchanged', ok, `mode=${st.stamp?.mode} textLen=${(st.stamp?.text ?? '').length} chars=${st.stamp?.chars}`);
  }
  // R4 B 站观看页回退：无视频选择器 → Readability 老路
  {
    const r4 = await askAndStamp(BILI_FAKE_URL, '总结这个页面 R4Q');
    const r4Text = r4?.recordText ?? '';
    const ok = !!r4 && r4.stamp.mode === 'page' && (r4.stamp.text ?? '') === ''
      && r4Text.includes('BODYSEG-BILI') && (r4.stamp.chars ?? 0) > 20;
    rec.record('R4-bili-fallback-readability', ok,
      `mode=${r4?.stamp.mode} stampEmpty=${(r4?.stamp.text ?? '') === ''} body=${r4Text.includes('BODYSEG-BILI')} chars=${r4?.stamp.chars}`);
  }

  // 恢复真实 LLM 配置
  await ctrl.evaluate(async (o) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...cur, llmBaseUrl: o.llmBaseUrl, llmApiKey: o.llmApiKey, llmModel: o.llmModel } });
  }, origSettings);
  await ctrl.close().catch(() => {});
} catch (e) {
  rec.record('SUITE-ERROR', false, String(e).slice(0, 200));
} finally {
  await ctx.close().catch(() => {});
  llm.close();
  pageServer.close();
}
process.exit(rec.finish() ? 0 : 1);
