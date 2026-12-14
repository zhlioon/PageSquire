// bili-focus-test.mjs —— B 站观看页焦点化 + 页面状态块 + inspect_page 真机验收
// （基线 c680936 后 2e0a495/8b44a4e/d489e3f/124614e 四 commit，验收项 A1-A4）
//
//   A1 原案复现：稍后再看内嵌播放页（/list/watchlater?bvid=…）问「为这篇内容做笔记该怎么记」
//      → 回答围绕正在播放的焦点视频（标题/简介实际内容，或经 import_subtitle 引入字幕），
//        不再把页面当"列表页"罗列清单。同时硬断言提问邮戳 stamp.text = 标题+UP+完整简介
//        （2e0a495 的直接验证），播放清单条目不进正文。
//   A2 页面状态块：同一提问的 stamp.biliState{title,bvid,page,playing,position,duration} 采集齐备
//        （8b44a4e；system 注入逻辑由 intent-layer F5/单元路径覆盖，此处断言数据源真实采集）。
//   A3 inspect_page 问答（124614e）：问「列表里还有哪些视频」→ 回答含 DOM 清单实际条目（抽验≥3）；
//        问「播放量/点赞多少」→ 数字与页面 DOM 一致。真实模型自主决定工具调用。
//   A4 无字幕降级（d489e3f 文案联动）：扩展同源 API（credentials+try_look，与 src/lib/bilibili.ts
//        同口径）扫描稍后再看列表找无 CC 视频 → 该页问内容类问题 → 回答如实说明无字幕并基于简介。
//
// 用法：node bili-focus-test.mjs [--only=A1,A2] （缺省全跑；Playwright 偶发 Edge 退出，建议分段）
// 真实模型链路：浮窗 UI 提问 → SW chat.start → 真实 LLM（PS_LLM_KEY/.env，key 不落日志）。
// 结果 JSON：qa/shots/bili-focus-results.json；截图/基准落 qa/shots/。
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const onlyArg = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7);
const ONLY = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim().toUpperCase())) : null;
const RUN = (id) => !ONLY || ONLY.has(id.toUpperCase());
const rec = L.makeRecorder('bili-focus');

const WL_URL = 'https://www.bilibili.com/list/watchlater?bvid=BV1vLDsA6EVD'; // 原案 URL（页面按列表状态定焦点）
const RENDER_WAIT_MS = 7000; // SPA 渲染
const ANSWER_TIMEOUT_MS = 165000; // 长思考模型单问上限（≥120s 要求 + 余量）
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** LLM 端点：PS_LLM_BASE_URL 环境变量或 .env（ego lite 生产同款配置），默认通用端点 */
function readLlmBaseUrl() {
  if (process.env.PS_LLM_BASE_URL) return process.env.PS_LLM_BASE_URL.trim();
  const envFile = path.join(import.meta.dirname, '.env');
  if (fs.existsSync(envFile)) {
    const m = fs.readFileSync(envFile, 'utf8').match(/^PS_LLM_BASE_URL=(.+)$/m);
    if (m) return m[1].trim();
  }
  return 'https://open.bigmodel.cn/api/paas/v4';
}

// ---------- 页面 DOM 基准（与 src/content/stamp.ts 同选择器口径，互为对照） ----------
async function readDomBase(p) {
  return p.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const txt = (s) => (q(s)?.textContent ?? '').replace(/\s+/g, '').trim();
    const items = [...document.querySelectorAll('.action-list-item')].map((el) => {
      const t = el.querySelector('.info .title, .title');
      return {
        title: (t?.getAttribute('title') || t?.textContent || '').trim(),
        views: (el.querySelector('.views')?.textContent ?? '').replace(/\s+/g, '').replace(/播放$/, ''),
        active: !!el.querySelector('.siglep-active') || /(^|\s)(active|selected)(\s|$)/i.test(String(el.className)),
      };
    });
    const video = q('video, bwp-video');
    return {
      url: location.href,
      bvid: (location.href.match(/bvid=(BV[0-9A-Za-z]+)/) ?? [])[1] ?? '',
      focusTitle: (q('.video-info-title')?.textContent ?? q('h1')?.textContent ?? '').trim(),
      up: (q('.up-name')?.textContent ?? '').trim(),
      desc: (q('.desc-info-text')?.textContent ?? '').trim(),
      stats: {
        view: txt('.video-info-detail-list .view-text') || txt('.video-info-detail-list .view'),
        like: txt('.video-like'),
        coin: txt('.video-coin'),
        fav: txt('.video-fav'),
        share: txt('.video-share'),
      },
      video: video ? { paused: video.paused, duration: video.duration } : null,
      playlist: items,
    };
  });
}

// ---------- 会话/消息读取 ----------
async function latestSession(ctrl) {
  const map = await L.readSessionsMap(ctrl);
  return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}
/** 等目标问题（userSnippets 之一）之后的 assistant 回答完成（content 稳定或 error）。
 *  必须校验 assistant 位于该 user 消息之后——同会话续问时上一问的旧回答会被误配。 */
async function waitAssistantDone(ctrl, userSnippets, timeoutMs = ANSWER_TIMEOUT_MS) {
  const t0 = Date.now();
  let lastLen = -1;
  let stable = 0;
  while (Date.now() - t0 < timeoutMs) {
    const s = await latestSession(ctrl);
    const msgs = s?.messages ?? [];
    const user = [...msgs].reverse().find((m) => m.role === 'user' && userSnippets.some((sn) => (m.content ?? '').includes(sn)));
    if (user) {
      const ai = msgs.slice(msgs.indexOf(user) + 1).find((m) => m.role === 'assistant');
      if (ai) {
        if (ai.error) return { msg: ai, session: s };
        const len = (ai.content ?? '').length;
        if (len > 20 && len === lastLen) {
          stable += 1;
          if (stable >= 3) return { msg: ai, session: s }; // 长度连续稳定 = 流式结束
        } else {
          stable = 0;
          lastLen = len;
        }
      }
    }
    await sleep(700);
  }
  return { msg: null, session: null };
}

/** 提问（浮窗 UI 真实链路）+ 等完成；SW 429 风控自动重发一次（已知 MV3 现象） */
async function askAndWait(p, ctrl, question, marker) {
  const ask = async () => {
    await p.locator('[data-testid=ps-composer]').fill(question);
    await p.getByTestId('btn-send').click();
  };
  await ask();
  let r = await waitAssistantDone(ctrl, [marker]);
  if (r.msg?.error && /429|频率|频繁/.test(String(r.msg.error))) {
    console.log(`  [retry] 429 风控，8s 后重发一次`);
    await sleep(8000);
    await ask();
    r = await waitAssistantDone(ctrl, [marker]);
  }
  return r;
}

/** "1.2万"→12000；非数字返回 null */
function wanToNum(s) {
  const m = String(s ?? '').match(/([\d.]+)\s*万?/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return String(s).includes('万') ? Math.round(n * 10000) : n;
}
/** 回答中是否出现与 DOM 值一致的数字（原文子串或换算数值） */
function numMatches(answer, domText) {
  const a = String(answer).replace(/[,，\s]/g, '');
  if (!domText) return false;
  if (a.includes(String(domText).replace(/\s+/g, ''))) return true;
  const target = wanToNum(domText);
  if (target == null) return false;
  const hits = a.match(/\d+(?:\.\d+)?万?/g) ?? [];
  return hits.some((h) => wanToNum(h) === target);
}

const ctx = await L.launchEdge();
let settingsTouched = false;
let origSettings = null;
try {
  const extId = await L.getExtId(ctx); // （隐含 A7 的 SW 存活 + 最新构建重载）
  console.log('extId:', extId);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  // ---- LLM 配置：始终指向 .env 组合（key+baseUrl+model；profile 可能残留失效旧 key），
  //      结束恢复 origSettings。key 仅进扩展存储，不落日志 ----
  origSettings = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {});
  await ctrl.evaluate(
    async (cfg) => {
      const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({
        'ps.settings': { ...cur, ...cfg },
        'ps.ui': { floatingVisible: false },
      });
    },
    {
      llmBaseUrl: readLlmBaseUrl(),
      llmApiKey: L.readLlmApiKey(),
      llmModel: L.readLlmModel(),
    },
  );
  settingsTouched = true;
  await L.clearSessionStorage(ctrl);

  // ---- 打开原案页面，采 DOM 基准 ----
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(WL_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(RENDER_WAIT_MS);
  const base = await readDomBase(p);
  fs.writeFileSync(path.join(L.SHOTS, 'bili-focus-base.json'), JSON.stringify(base, null, 2));
  console.log(
    `[base] focus="${base.focusTitle}" up="${base.up}" bvid=${base.bvid} playlist=${base.playlist.length} view=${base.stats.view} like=${base.stats.like} videoDur=${base.video ? Math.round(base.video.duration) : 'none'}`,
  );
  if (!base.focusTitle || base.playlist.length < 10) {
    rec.record('ENV-prereq', false, `页面基准异常：focus="${base.focusTitle}" playlist=${base.playlist.length}（登录态/渲染问题）`);
  } else {
    rec.record('ENV-prereq', true, `焦点="${base.focusTitle.slice(0, 36)}" 清单=${base.playlist.length}条 登录态=ok`);
  }

  // 浮窗：球态点击展开
  await p.getByTestId('ps-ball').click({ timeout: 10000 }).catch(() => {});
  await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });

  const otherTitles = base.playlist.filter((i) => !i.active).map((i) => i.title);

  // ============ PIPE：page.inspect 数据链路（不依赖 LLM，A3/A4 的数据面前置锁定） ============
  if (RUN('PIPE')) {
    // 从扩展页向 watchlater 标签直发 page.inspect（与 SW inspectPage 同消息），
    // playlist/stats 与 DOM 直读比对
    const insp = await ctrl.evaluate(async (urlPattern) => {
      const tabs = await chrome.tabs.query({ url: urlPattern });
      const t = tabs.find((x) => x.url.includes('/list/watchlater'));
      if (!t) return { err: 'no watchlater tab' };
      const send = (target) => chrome.tabs.sendMessage(t.id, { type: 'page.inspect', target }).catch((e) => ({ err: String(e) }));
      return {
        tabId: t.id,
        playlist: await send('playlist'),
        stats: await send('stats'),
        bad: await send('nonsense'), // 非法 target → ok:false（content 侧守卫）
      };
    }, 'https://www.bilibili.com/*');
    const pl = insp.playlist ?? {};
    const plItems = pl.items ?? [];
    const plMatch = plItems.filter((it) => otherTitles.some((t) => t.slice(0, 8) === (it.title ?? '').slice(0, 8)));
    const activeOk = plItems.some((it) => it.active && (it.title ?? '').slice(0, 8) === base.focusTitle.slice(0, 8));
    const st = insp.stats?.stats ?? {};
    const statsOk = (st.view ?? '') === base.stats.view && (st.like ?? '') === base.stats.like;
    const badOk = insp.bad?.ok === false;
    rec.record('PIPE-page-inspect-data',
      pl.ok === true && plItems.length >= 10 && plMatch.length >= 3 && activeOk && insp.stats?.ok === true && statsOk && badOk,
      `playlist ok=${pl.ok} items=${plItems.length} 与DOM一致=${plMatch.length}条 active标记=${activeOk} stats ok=${insp.stats?.ok} view=${st.view}/DOM=${base.stats.view} like=${st.like}/DOM=${base.stats.like} 非法target回ok:false=${badOk}`);
    fs.writeFileSync(path.join(L.SHOTS, 'bili-focus-pipe-inspect.json'), JSON.stringify(insp, null, 2));

    // A4 目标探测：尾部 40 个视频扫无 CC 者（扩展同源口径：credentials+try_look；
    // B 站会给老视频异步补 AI 字幕——目标可能随时间漂移，宁可多扫）
    const candidates = await p.evaluate(async () => {
      const r = await fetch('https://api.bilibili.com/x/v2/history/toview/web', { credentials: 'include' });
      const j = await r.json();
      return (j.data?.list ?? []).slice(-40).reverse().map((v) => ({ bvid: v.bvid, title: v.title, cid: v.pages?.[0]?.cid ?? v.cid }));
    });
    let noSub = null;
    for (const c of candidates) {
      const probe = await p.evaluate(async ({ bvid, cid }) => {
        const pl2 = await fetch(`https://api.bilibili.com/x/player/v2?bvid=${bvid}&cid=${cid}&try_look=1`, { credentials: 'include' })
          .then((x) => x.json())
          .catch(() => null);
        return { code: pl2?.code ?? -1, subs: pl2?.data?.subtitle?.subtitles ?? [] };
      }, c);
      console.log(`  [probe] ${c.bvid} "${c.title.slice(0, 24)}" subs=${probe.subs.length} code=${probe.code}`);
      if (probe.code === 0 && probe.subs.length === 0) { noSub = c; break; }
      await sleep(400);
    }
    rec.record('PIPE-no-subtitle-target-found', true,
      noSub ? `目标：${noSub.bvid} "${noSub.title.slice(0, 36)}"（A4 可用）` : '尾部 10 个均有字幕（A4 需扩大扫描或 SKIP）');
    fs.writeFileSync(path.join(L.SHOTS, 'bili-focus-pipe-nosub.json'),
      JSON.stringify({ found: !!noSub, target: noSub, scanned: candidates.length }, null, 2));
    await L.shot(p, 'bili-focus-00-pipe.png');
  }

  // ============ A1 + A2：原案问题（笔记建议）+ 邮戳/页面状态断言 ============
  if (RUN('A1') || RUN('A2')) {
    await p.getByTestId('btn-new-chat').click();
    await sleep(700);
    const A1_Q = '我需要为这篇内容做一篇简短的笔记，你认为该怎么记？QA-A1';
    const { msg: a1Msg, session: a1Sess } = await askAndWait(p, ctrl, A1_Q, 'QA-A1');
    const answer = a1Msg?.content ?? '';
    const errText = a1Msg?.error ? String(a1Msg.error) : '';
    const userMsg = [...(a1Sess?.messages ?? [])].reverse().find((m) => m.role === 'user' && (m.content ?? '').includes('QA-A1'));
    const stamp = userMsg?.stamp;

    // A1a 页面记录正文 = 焦点视频（标题+UP+简介），播放清单不进正文（2e0a495）；
    // R2 后整页正文存 ps.pages.<sessionId>，消息 stamp.text 置空（chars/truncated 保留）
    const focusPages = a1Sess?.id
      ? (await ctrl.evaluate(async (sid) => (await chrome.storage.local.get(`ps.pages.${sid}`))[`ps.pages.${sid}`] ?? {}, a1Sess.id))
      : {};
    const stampText = Object.values(focusPages)[0]?.text ?? '';
    const stampFlat = stampText.replace(/\s+/g, ''); // 简介原文含空白，比对用压平版
    const titleKey = base.focusTitle.replace(/["「」"]/g, '').slice(0, 12);
    const descKey = base.desc.replace(/\s+/g, '').slice(10, 44);
    const sHasTitle = /标题：/.test(stampText) && stampFlat.includes(titleKey.slice(0, 10));
    const sHasUp = /UP 主：/.test(stampText) && stampFlat.includes(base.up);
    const sHasDesc = /简介：/.test(stampText) && stampFlat.includes(descKey);
    const sMode = stamp?.mode === 'page';
    const sNoList = otherTitles.slice(0, 10).every((t) => !stampFlat.includes(t.replace(/["「」"]/g, '').slice(0, 8)));
    const sEmptyStamp = (stamp?.text ?? '') === '';
    rec.record('A1a-stamp-focus-body', !!(stamp && sMode && sEmptyStamp && sHasTitle && sHasUp && sHasDesc && sNoList),
      `mode=${stamp?.mode} stampTextEmpty=${sEmptyStamp} title=${sHasTitle} up=${sHasUp} desc=${sHasDesc} 清单条目未混入=${sNoList} chars=${stamp?.chars}`);

    // A1b 回答围绕焦点视频：标题显著词或简介特征词出现，或经 import_subtitle 引入字幕
    const focusWords = ['Semantica', 'Palantir', '开源'].filter((w) => base.focusTitle.includes(w));
    const titleFlat = base.focusTitle.replace(/["「」"？?：]/g, '');
    const ansHasFocus =
      focusWords.some((w) => answer.includes(w)) ||
      (/图原生|上下文基础设施|知识图谱/.test(answer) && /Semantica/.test(base.focusTitle)) || // 本视频简介特征词
      answer.includes(titleFlat.slice(0, 6));
    const viaSubtitle = !!a1Sess?.subtitleSource;
    // 反向：不把页面当列表页（≥3 条其他条目标题出现 = 罗列清单）
    const listHits = otherTitles.filter((t) => answer.includes(t.replace(/["「」"]/g, '').slice(0, 8))).length;
    const noListPage = listHits < 3 && !/这是一个(播放)?列表页|页面是.{0,4}列表页/.test(answer);
    rec.record('A1b-answer-on-focus-video',
      !!answer && !errText && (ansHasFocus || viaSubtitle) && noListPage,
      `answerLen=${answer.length} err=${errText.slice(0, 60) || '无'} 围绕焦点=${ansHasFocus} 字幕引入=${viaSubtitle} 清单命中=${listHits}条 无列表页判读=${noListPage}`);
    await L.shot(p, 'bili-focus-01-a1.png');
    fs.writeFileSync(
      path.join(L.SHOTS, 'bili-focus-01-a1-session.json'),
      JSON.stringify({ question: A1_Q, stamp, answer, subtitleSource: a1Sess?.subtitleSource ?? null, error: errText || null }, null, 2),
    );

    // A2 页面状态块：stamp.biliState 数据源采集（system 注入文案由实现保证，见 chat.ts biliStateBlock）
    const bs = stamp?.biliState;
    const bsOk =
      !!bs &&
      typeof bs.title === 'string' && bs.title.length > 0 &&
      bs.bvid === base.bvid &&
      Number.isFinite(bs.page) && bs.page >= 1 &&
      typeof bs.playing === 'boolean' &&
      Number.isFinite(bs.duration) && bs.duration > 0 &&
      Number.isFinite(bs.position) && bs.position >= 0;
    rec.record('A2-biliState-captured', bsOk,
      bs ? `title="${bs.title.slice(0, 30)}" bvid=${bs.bvid} P${bs.page} playing=${bs.playing} pos=${bs.position}/${bs.duration}` : 'biliState 缺失');
  }

  // ============ A3：inspect_page 两问（清单 + 互动数据） ============
  if (RUN('A3')) {
    // A3a 播放清单（新会话：不受 A1 上下文残留影响，逼模型走页面数据）
    await p.getByTestId('btn-new-chat').click();
    await sleep(700);
    const { msg: listMsg, session: listSess } = await askAndWait(p, ctrl, '列表里还有哪些视频？QA-A3L', 'QA-A3L');
    const listAns = listMsg?.content ?? '';
    const listErr = listMsg?.error ? String(listMsg.error) : '';
    const domBefore = await readDomBase(p);
    const othersNow = domBefore.playlist.filter((i) => !i.active).map((i) => i.title);
    const hits = othersNow.filter((t) => listAns.includes(t.replace(/["「」"]/g, '').slice(0, 8)));
    rec.record('A3a-playlist-entries', !!listAns && !listErr && hits.length >= 3,
      `answerLen=${listAns.length} err=${listErr.slice(0, 50) || '无'} DOM命中=${hits.length}/${othersNow.length} 样例=${JSON.stringify(hits.slice(0, 3).map((t) => t.slice(0, 16)))}`);
    await L.shot(p, 'bili-focus-02-a3-playlist.png');
    fs.writeFileSync(path.join(L.SHOTS, 'bili-focus-02-a3-playlist.json'),
      JSON.stringify({ answer: listAns, domPlaylist: domBefore.playlist, hits, error: listErr || null }, null, 2));

    // A3b 互动数据（播放/点赞）
    const { msg: stMsg } = await askAndWait(p, ctrl, '这个视频的播放量和点赞数分别是多少？QA-A3S', 'QA-A3S');
    const stAns = stMsg?.content ?? '';
    const stErr = stMsg?.error ? String(stMsg.error) : '';
    const domAfter = await readDomBase(p);
    const viewOk = numMatches(stAns, domAfter.stats.view) || numMatches(stAns, domBefore.stats.view);
    const likeOk = numMatches(stAns, domAfter.stats.like) || numMatches(stAns, domBefore.stats.like);
    rec.record('A3b-stats-numbers', !!stAns && !stErr && viewOk && likeOk,
      `DOM(view=${domAfter.stats.view}/前=${domBefore.stats.view} like=${domAfter.stats.like}/前=${domBefore.stats.like}) answer含view=${viewOk} 含like=${likeOk} err=${stErr.slice(0, 50) || '无'}`);
    await L.shot(p, 'bili-focus-03-a3-stats.png');
    fs.writeFileSync(path.join(L.SHOTS, 'bili-focus-03-a3-stats.json'),
      JSON.stringify({ answer: stAns, domStatsBefore: domBefore.stats, domStatsAfter: domAfter.stats, viewOk, likeOk }, null, 2));
  }

  // ============ A4：无字幕降级 ============
  if (RUN('A4')) {
    // 扩展同源口径探测（view→cid→player/v2 try_look=1 + credentials，与 src/lib/bilibili.ts 同参）。
    // 已知坑（实测）：B 站字幕 API 返回抖动 + AI 字幕异步入库，单次探测存在假阴性
    // （纸牌屋视频三轮 0→1→0，而扩展经 wbi 端点+重试真实拉到 93 行）——
    // 故探测按 E4 同款"空则等 2s 重试一轮"确认，且问答后以扩展真实行为为最终裁判：
    // 意外引入字幕 = 目标误选，自动换下一候选（最多试 3 个）。
    const probeOnce = (c) =>
      p.evaluate(async ({ bvid, cid }) => {
        const attempt = async () => {
          const r = await fetch(`https://api.bilibili.com/x/player/v2?bvid=${bvid}&cid=${cid}&try_look=1`, { credentials: 'include' })
            .then((x) => x.json())
            .catch(() => null);
          const subs = r?.data?.subtitle?.subtitles ?? [];
          return { code: r?.code ?? -1, n: subs.length };
        };
        const first = await attempt();
        if (first.code !== 0) return first;
        if (first.n > 0) return first;
        await new Promise((r2) => setTimeout(r2, 2000)); // E4 同款空重试
        return attempt();
      }, c);
    const candidates = await p.evaluate(async () => {
      const r = await fetch('https://api.bilibili.com/x/v2/history/toview/web', { credentials: 'include' });
      const j = await r.json();
      return (j.data?.list ?? []).slice(-40).reverse().map((v) => ({ bvid: v.bvid, title: v.title, cid: v.pages?.[0]?.cid ?? v.cid }));
    });
    const noSubs = [];
    for (const c of candidates) {
      const probe = await probeOnce(c);
      console.log(`  [probe] ${c.bvid} "${c.title.slice(0, 24)}" subs=${probe.n} code=${probe.code}`);
      if (probe.code === 0 && probe.n === 0) noSubs.push(c);
      if (noSubs.length >= 3) break;
      await sleep(400);
    }
    if (noSubs.length === 0) {
      rec.record('A4-no-subtitle-degrade', true, 'SKIP：列表尾部 40 个视频均探测有（AI）字幕，未找到无 CC 视频可测');
    } else {
      const A4_Q = '不看画面只听内容，这个视频具体讲了哪些要点？帮我总结一下 QA-A4';
      let settled = null; // { target, tBase, msg, sess }
      let misPicked = [];
      for (const target of noSubs) {
        console.log(`  [A4] 候选目标：${target.bvid} "${target.title.slice(0, 32)}"`);
        await p.goto(`https://www.bilibili.com/list/watchlater?bvid=${target.bvid}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(RENDER_WAIT_MS);
        const tBase = await readDomBase(p);
        // 无头下面板可能随导航重挂；重新展开
        await p.getByTestId('ps-ball').click().catch(() => {});
        await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
        await p.getByTestId('btn-new-chat').click();
        await sleep(700);
        const { msg: a4Msg, session: a4Sess } = await askAndWait(p, ctrl, A4_Q, 'QA-A4');
        if (a4Sess?.subtitleSource) {
          // 扩展真实拉到了字幕：探测假阴性，目标误选——记录并换下一个候选
          misPicked.push({ bvid: target.bvid, title: target.title, subLines: a4Sess.subtitleSource.lines });
          console.log(`  [A4] 候选误选（探测假阴性，扩展实拉 ${a4Sess.subtitleSource.lines} 行字幕），换下一个`);
          continue;
        }
        settled = { target, tBase, msg: a4Msg, sess: a4Sess };
        break;
      }
      if (!settled && misPicked.length > 0) {
        rec.record('A4-no-subtitle-degrade', true,
          `SKIP：${misPicked.length} 个探测无字幕候选实际均有（AI）字幕（探测口径弱于扩展 wbi 端点），列表内未找到真无 CC 视频可测`);
      } else if (!settled) {
        rec.record('A4-no-subtitle-degrade', true, 'SKIP：无可用候选');
      } else {
        const { target, tBase, msg: a4Msg, sess: a4Sess } = settled;
        const a4Ans = a4Msg?.content ?? '';
        const a4Err = a4Msg?.error ? String(a4Msg.error) : '';
        const viaSubtitle = !!a4Sess?.subtitleSource;
        // 如实说明无字幕（引入失败/无字幕声明），不装作拿到了口播内容
        const noSubClaim = /(没有|无|未提供|未开启|不含|缺失)[^。\n]{0,8}(CC\s*)?字幕|字幕[^。\n]{0,10}(无法|不可用|没有|缺失|失败|为空)/.test(a4Ans);
        // 围绕该视频：标题关键词或简介关键词
        const tKey = tBase.focusTitle.replace(/["「」"]/g, '').slice(0, 6);
        const dKey = tBase.desc.replace(/\s+/g, '').slice(0, 12);
        const onVideo = a4Ans.includes(tKey.slice(0, 4)) || (dKey.length >= 8 && a4Ans.includes(dKey.slice(0, 8)));
        rec.record('A4-no-subtitle-degrade',
          !!a4Ans && !a4Err && noSubClaim && onVideo && !viaSubtitle,
          `目标="${tBase.focusTitle.slice(0, 30)}" answerLen=${a4Ans.length} err=${a4Err.slice(0, 50) || '无'} 无字幕声明=${noSubClaim} 围绕视频=${onVideo} 意外引入字幕=${viaSubtitle} 误选换目标=${misPicked.length}`);
        await L.shot(p, 'bili-focus-04-a4.png');
        fs.writeFileSync(path.join(L.SHOTS, 'bili-focus-04-a4.json'),
          JSON.stringify({ target: { bvid: target.bvid, title: target.title }, domBase: { focusTitle: tBase.focusTitle, desc: tBase.desc.slice(0, 120) }, question: A4_Q, answer: a4Ans, subtitleSource: a4Sess?.subtitleSource ?? null, misPicked }, null, 2));
      }
    }
  }

  await p.close().catch(() => {});
  await ctrl.close().catch(() => {});
} catch (e) {
  rec.record('SUITE-ERROR', false, String(e).slice(0, 200));
} finally {
  // 恢复原 settings（测试写入的 LLM 配置不留 profile）
  try {
    if (settingsTouched && origSettings) {
      const ctrl2 = await ctx.newPage();
      const sw = ctx.serviceWorkers().find((w) => w.url().includes('background.js'));
      if (sw) {
        const eid = new URL(sw.url()).host;
        await ctrl2.goto(`chrome-extension://${eid}/options.html`);
        await ctrl2.evaluate(async (o) => {
          const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
          await chrome.storage.local.set({ 'ps.settings': { ...cur, llmBaseUrl: o.llmBaseUrl, llmApiKey: o.llmApiKey, llmModel: o.llmModel } });
        }, origSettings);
        await ctrl2.close().catch(() => {});
      }
    }
  } catch { /* 恢复尽力而为 */ }
  await ctx.close().catch(() => {});
}
process.exit(rec.finish() ? 0 : 1);
