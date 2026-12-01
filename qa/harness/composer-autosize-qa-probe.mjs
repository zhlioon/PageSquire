// 独立 QA 探针（输入框高度自适应轮，2026-12-01；非开发者套件，不改产品代码）。
// 背景：手动拖拽调高（composer-resize 拖拽条）已移除，输入框高度改为随内容行数自适应，
//       上限夹紧 max(80, min(280, workspace*0.45, workspace-extra-180))。开发者套件已锁基本盘
//       （migration-panel composer-autogrow-multiline / v12-narrow V3a/V3b：单行 32、多行长高、
//       超上限停住内滚、handleGone）。本探针补用户体验感知不到的维度：
//  R1 残留：拖拽条 DOM 与样式（composer-resize / resizing-composer / --composer-height）全部不存在
//  R2 数值边界：1280×900 上限=280 且消息区≥180px；视口调矮→上限按公式重算夹紧；
//     ＋弹出层开合→extra 变化→上限随之收放，已变高的框被收回且内容不丢
//  R4 键盘与焦点：方向键/Home/End 在输入框内只移动光标（高度不跳变，内容不变）；
//     Tab 首站=＋按钮（separator 不在 Tab 链）；Enter 发送 / Shift+Enter 换行
//  R5 状态联动：发送后回缩 32 且钉底保持；流式中输入长文不打断钉底；新对话切换输入保留且
//     高度自洽；收起→重开一致；刷新后高度与内容自洽（不变式：实际高度=clamp(内容实测高)）。
//     发送失败回填（会话被并发删除的竞态）无法确定性构造，由同一不变式覆盖（回填=程序化改内容，
//     与 fill() 走同一条 setInput→同步 路径），触发器本身留人工。
//  R6 稳定性：到上限后 30 帧高度采样零抖动；1 万字符粘贴（程序化派发 input）单次同步 <80ms
// 运行：PS_DIST=dist PS_QA_PROFILE=<独立profile目录> node qa/harness/composer-autosize-qa-probe.mjs
import http from 'node:http';
import { launchEdge, getExtId, openExtPage, makeRecorder, shot, clearTaskStorage, seedLlmProfile } from './lib.mjs';

const rec = makeRecorder('composer-autosize-probe');

// ---------- 内嵌本地 mock LLM（OpenAI 兼容 SSE；同 scroll-follow 套件做法） ----------
const SEG_COUNT = 8;
const SEG_GAP_MS = 350;
const SLOW_SEG_COUNT = 16; // 请求含 SLOW 时走长流（16 段×700ms≈11s）：给「流式中打字」留足窗口
const SLOW_SEG_GAP_MS = 700;
const PARA =
  '这是输入框自适应探针的模拟回答正文，用来撑起消息区高度并占用一段流式时间，' +
  '以便在回答生成期间观察输入框长高、消息区钉底与阅读位置互不干扰。';
const SEGS = Array.from({ length: SEG_COUNT }, (_, i) => `第${i + 1}段：${PARA}`);
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const reqLog = []; // mock 收到的请求（诊断证据：发送是否真的发起、何时）
const mock = http.createServer((req, res) => {
  if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url ?? '')) {
    res.writeHead(404);
    res.end();
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    console.error(`[mock] ${req.method} ${req.url}`);
    const entry = { at: Date.now(), segs: 0, ended: false };
    reqLog.push(entry);
    // 请求体末条 user 消息含 SLOW → 长流（供「流式中打字」观测）
    let slow = false;
    try {
      slow = [...(JSON.parse(body).messages ?? [])].reverse().find((m) => m.role === 'user')?.content?.includes('SLOW') ?? false;
    } catch { /* 请求体异常按普通流处理 */ }
    const total = slow ? SLOW_SEG_COUNT : SEG_COUNT;
    const gap = slow ? SLOW_SEG_GAP_MS : SEG_GAP_MS;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    let i = 0;
    const step = () => {
      if (i < total) {
        sse(res, { choices: [{ delta: { content: `第${i + 1}段：${PARA}` + (i < total - 1 ? '\n\n' : '') } }] });
        i++;
        entry.segs = i;
        return;
      }
      clearInterval(timer);
      entry.ended = true;
      sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    };
    const timer = setInterval(step, gap);
    timer.unref();
    step();
    res.on('close', () => clearInterval(timer));
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- 页内观测：高度/上限/内容/钉底，一次 evaluate 原子读 ----------
// invariant() 用「压 0 实测内容高再还原现场」求出应有高度，与实际内联高度比对——
// 这就是产品 syncComposerHeight 的同一套数学，任何路径（输入/回填/切换/刷新）之后都应成立
const SNAP_FN = `(() => {
  const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
  const ta = root?.querySelector('[data-testid=ps-composer]');
  const msgs = root?.querySelector('[data-testid=ps-messages]');
  if (!ta || !msgs) return null;
  const read = () => {
    const wrap = ta.closest('.composer-wrap');
    const ws = root.querySelector('.workspace');
    const taH = ta.getBoundingClientRect().height;
    const extra = wrap.getBoundingClientRect().height - taH;
    const cap = Math.max(80, Math.min(280, Math.floor(ws.clientHeight * 0.45), Math.floor(ws.clientHeight - extra - 180)));
    return {
      h: Math.round(taH), cap, extra: Math.round(extra), ws: ws.clientHeight,
      msgsH: Math.round(msgs.clientHeight),
      nb: msgs.getAttribute('data-nb'),
      top: Math.round(msgs.scrollTop), max: Math.round(msgs.scrollHeight - msgs.clientHeight),
      val: ta.value, valLen: ta.value.length,
      qCount: root.querySelectorAll('.question-wrap').length,
      stream: !!root.querySelector('[data-testid=stream-answer]'),
      handle: !!root.querySelector('[data-testid=composer-resize]'),
      sep: !!root.querySelector('[role=separator]'),
    };
  };
  const s = read();
  const prev = ta.style.height;
  ta.style.height = '0px';
  const needed = ta.scrollHeight;
  ta.style.height = prev;
  const after = read();
  return { ...after, needed, expected: Math.round(Math.min(after.cap, Math.max(32, needed))) };
})()`;
const snap = (page) => page.evaluate(SNAP_FN);
const pollSnap = async (page, done, maxMs = 4000) => {
  const t0 = Date.now();
  for (;;) {
    const s = await snap(page);
    if (s && done(s)) return { ok: true, s };
    if (Date.now() - t0 > maxMs) return { ok: false, s };
    await page.waitForTimeout(80);
  }
};
/** 多行文本填入（fill 直接设值并派发 input，与回填路径同一条同步管线） */
const fillLines = async (page, n, prefix = '行') => {
  await page.getByTestId('ps-composer').fill(Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`).join('\n'));
  await page.waitForTimeout(120);
};
/** 等流式收尾：stream-answer 出现→消失（8 段 ×350ms + 收敛，留裕量） */
const waitFinish = async (page, maxMs = 12000) => {
  await pollSnap(page, (s) => s.stream, 6000).catch(() => {});
  return pollSnap(page, (s) => !s.stream, maxMs);
};

let ctx;
try {
  ctx = await launchEdge(); // 视口 1280×900
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // 会话存储清理 + 设置注入。LLM 配置走 seedLlmProfile（多模型改造后 ps.settings.llm* 不再承载
  // 生效配置，会被 active 档案派生并清 key——旧式播种在全新 profile 上拿不到任何配置）
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': { ...cur, autoExpand: false, sessionPerTab: false },
    });
  });
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: 'mock-key', model: 'mock-model' });
  await clearTaskStorage(ctrl);

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  p.setDefaultTimeout(8000);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(400);

  const runCase = async (id, fn) => {
    try {
      await fn();
    } catch (e) {
      const where = String(e?.stack ?? '').split('\n').find((l) => l.includes('composer-autosize-qa-probe.mjs'));
      rec.record(`${id}-harness-error`, false, `${String(e?.message ?? e).split('\n')[0].slice(0, 200)} @ ${where?.trim() ?? '?'}`);
    }
  };

  // ================= R1 残留 =================
  await runCase('R1', async () => {
    const s = await snap(p);
    const css = await p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      return Array.from(root?.querySelectorAll('style') ?? []).map((x) => x.textContent).join('');
    });
    const styleGone = !css.includes('composer-resize') && !css.includes('resizing-composer') && !css.includes('--composer-height');
    rec.record('R1-handle-dom-and-style-gone', !!s && !s.handle && !s.sep && styleGone,
      `handle=${s?.handle} separator=${s?.sep} styleResidue=${!styleGone}`);
    await shot(p, 'composer-autosize-01-main.png');
  });

  // ================= R4 键盘与焦点 =================
  await runCase('R4-caret', async () => {
    await fillLines(p, 3);
    const before = await snap(p);
    await p.getByTestId('ps-composer').evaluate((el) => {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    const sel0 = await p.getByTestId('ps-composer').evaluate((el) => el.selectionStart);
    await p.keyboard.press('ArrowUp');
    const selUp = await p.getByTestId('ps-composer').evaluate((el) => el.selectionStart);
    await p.keyboard.press('Home');
    const selHome = await p.getByTestId('ps-composer').evaluate((el) => {
      const v = el.value;
      const i = el.selectionStart;
      return { i, atLineStart: i === 0 || v[i - 1] === '\n' };
    });
    await p.keyboard.press('End');
    const selEnd = await p.getByTestId('ps-composer').evaluate((el) => {
      const v = el.value;
      const i = el.selectionStart;
      return { i, atLineEnd: i === v.length || v[i] === '\n' };
    });
    const after = await snap(p);
    rec.record('R4-caret-keys-no-height-jump',
      !!before && !!after && before.h === after.h && after.h === after.expected &&
      selUp < sel0 && selHome.atLineStart && selEnd.atLineEnd,
      `h ${before?.h}→${after?.h}(expected=${after?.expected}) sel ${sel0}→↑${selUp}→Home${selHome.i}(行首=${selHome.atLineStart})→End${selEnd.i}(行尾=${selEnd.atLineEnd})`);
    // Tab 首站=＋按钮（composer 内第一个可聚焦控件；separator 已随拖拽条移除）
    await p.getByTestId('ps-composer').focus();
    await p.keyboard.press('Tab');
    const tabStop = await p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      return root?.activeElement?.getAttribute?.('data-testid') ?? null;
    });
    rec.record('R4-tab-first-stop-plus', tabStop === 'btn-plus', `firstTab=${tabStop}`);
  });

  await runCase('R4-enter-send', async () => {
    const q = '自适应轮发送验证';
    await p.getByTestId('ps-composer').fill(q);
    const qBefore = (await snap(p))?.qCount ?? 0;
    await p.keyboard.press('Enter'); // Enter=发送（Shift+Enter 换行已在 R4-caret 隐式验证：内容三行未触发发送）
    const grew = await pollSnap(p, (s) => s.qCount === qBefore + 1, 4000);
    const fin = await waitFinish(p);
    const after = await snap(p);
    rec.record('R4-enter-sends', grew.ok && fin.ok && after?.h === 32,
      `questionAppeared=${grew.ok} finished=${fin.ok} hAfter=${after?.h}`);
    // LLM 通道端到端自检：上面这一切若没有真流式也大多 vacuous-pass，此处钉死请求确实到过 mock
    rec.record('R0-mock-received-request', reqLog.length >= 1, `requests=${reqLog.length}`);
  });

  // ================= R2 数值边界 =================
  await runCase('R2-cap-280', async () => {
    await fillLines(p, 40);
    const s = await pollSnap(p, (x) => x.h === x.cap, 1500);
    rec.record('R2-cap-280-and-msgs-180', s.ok && s.s.cap === 280 && s.s.h === 280 && s.s.msgsH >= 180,
      `h=${s.s?.h} cap=${s.s?.cap} msgsH=${s.s?.msgsH} ws=${s.s?.ws} extra=${s.s?.extra}`);
    await shot(p, 'composer-autosize-02-cap-280.png');
  });

  await runCase('R2-shorter-viewport', async () => {
    await p.setViewportSize({ width: 1280, height: 600 });
    const sh = await pollSnap(p, (x) => x.h === x.cap, 2000); // RO/-effect 重算后实际高=公式上限
    await p.setViewportSize({ width: 1280, height: 900 });
    const back = await pollSnap(p, (x) => x.h === x.cap && x.cap === 280, 2000);
    rec.record('R2-cap-recompute-on-resize', sh.ok && back.ok && sh.s.cap < 280,
      `600h: h=${sh.s?.h} cap=${sh.s?.cap}(ws=${sh.s?.ws}) | 900h: h=${back.s?.h} cap=${back.s?.cap}`);
  });

  await runCase('R2-plus-pop-clamp', async () => {
    // 弹层抬高 extra→上限下压：只有 workspace 较矮（公式项先于 280 硬顶起作用）才观测得到，
    // 故本用例在 600h 视口做（40 行内容沿用，900h 时 280 硬顶是 binding 项、弹层开合无差）
    await p.setViewportSize({ width: 1280, height: 600 });
    const pre = await pollSnap(p, (x) => x.h === x.cap, 2000);
    const preCap = pre.s?.cap ?? 0;
    await p.getByTestId('btn-plus').click();
    const open = await pollSnap(p, (x) => x.h === x.expected && x.h < preCap, 2000);
    const valKept = open.s?.val.split('\n').length === 40;
    rec.record('R2-plus-pop-clamps-height', pre.ok && open.ok && valKept && open.s.msgsH >= 180,
      `pre=${pre.s?.h}(cap=${pre.s?.cap}) opened=${open.s?.h}(cap=${open.s?.cap} expected=${open.s?.expected}) valLines=${open.s?.val.split('\n').length} msgsH=${open.s?.msgsH}`);
    await shot(p, 'composer-autosize-03-plus-pop-clamped.png');
    await p.getByTestId('btn-plus').click(); // 关闭 → 上限放回
    const closed = await pollSnap(p, (x) => x.h === x.cap, 2000);
    rec.record('R2-plus-pop-close-restores', closed.ok && closed.s.h === pre.s?.cap && closed.s.valLen === open.s?.valLen,
      `h=${closed.s?.h} cap=${closed.s?.cap} valLen=${closed.s?.valLen}`);
    await p.setViewportSize({ width: 1280, height: 900 });
    await p.waitForTimeout(300);
  });

  // ================= R5 状态联动 =================
  await runCase('R5-send-collapse', async () => {
    // 前置沿用 R2 的 40 行内容（处于上限 280）→ 发送 → 回缩 32 且钉底保持
    const q = '自适应轮发送验证第二问';
    await p.getByTestId('ps-composer').fill(q); // 替换为单行问题再发送，避免把 40 行问出去
    const qBefore = (await snap(p))?.qCount ?? 0;
    await p.getByTestId('btn-send').click();
    const asked = await pollSnap(p, (x) => x.qCount === qBefore + 1, 4000);
    const collapsed = await pollSnap(p, (x) => x.h === 32, 1500);
    const fin = await waitFinish(p);
    await p.waitForTimeout(600); // 流式气泡卸下与 streaming 状态清位可能差帧，留给下一用例干净起点
    const after = await snap(p);
    rec.record('R5-send-collapses-pinned-kept',
      asked.ok && collapsed.ok && fin.ok && after?.h === 32 && after?.nb === '1' && Math.abs(after.top - after.max) <= 2,
      `asked=${asked.ok} collapsed=${collapsed.ok} finished=${fin.ok} h=${after?.h} nb=${after?.nb} gap=${after ? after.max - after.top : '?'}`);
  });

  await runCase('R5-type-during-stream', async () => {
    // SLOW 后缀 → mock 走长流（≈11s），确保打字期间流式仍在进行
    await p.getByTestId('ps-composer').fill('流式中打字观察钉底 SLOW');
    const qBefore = (await snap(p))?.qCount ?? 0;
    await p.getByTestId('btn-send').click();
    const asked = await pollSnap(p, (x) => x.qCount === qBefore + 1, 4000);
    const st = await pollSnap(p, (x) => x.stream, 6000);
    // 流式期间输入 4 行 → 输入框长高；消息区保持钉底不被拉动
    for (let i = 0; i < 4; i++) {
      await p.keyboard.type(`流式中第${i + 1}行`);
      await p.keyboard.press('Shift+Enter');
    }
    await p.waitForTimeout(200);
    const during = await snap(p);
    const fin = await waitFinish(p);
    const s2 = await snap(p);
    rec.record('R5-typing-during-stream',
      asked.ok && st.ok && !!during && during.stream && during.h > 90 && during.h === during.expected &&
      during.nb === '1' && Math.abs(during.top - during.max) <= 2 && fin.ok && s2.nb === '1',
      `asked=${asked.ok} streamStarted=${st.ok} duringH=${during?.h}(expected=${during?.expected}) duringStream=${during?.stream} duringVal=${during?.val.length} nb=${during?.nb} gap=${during ? during.max - during.top : '?'} finished=${fin.ok}`);
  });

  await runCase('R5-newchat-retains', async () => {
    // 前置：框内已有 4 行（上一用例所打）。新对话（切会话）不丢输入，高度保持自洽
    const pre = await snap(p);
    await p.getByTestId('btn-new-chat').click();
    await p.waitForTimeout(500);
    const post = await pollSnap(p, (x) => x.h === x.expected, 1500);
    rec.record('R5-newchat-retains-input-height',
      !!pre && post.ok && post.s.valLen === pre.valLen && post.s.h === post.s.expected && post.s.h > 90,
      `valLen ${pre?.valLen}→${post.s?.valLen} h ${pre?.h}→${post.s?.h} expected=${post.s?.expected}`);
    // 收起 → 重开：内容与高度一致
    await p.getByTestId('btn-collapse').click();
    await p.waitForTimeout(400);
    const gone = (await p.getByTestId('ps-panel').count()) === 0;
    await p.getByTestId('ps-ball').click();
    await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
    await p.waitForTimeout(400);
    const reopened = await pollSnap(p, (x) => x.h === x.expected, 1500);
    rec.record('R5-collapse-reopen-consistent', gone && reopened.ok && reopened.s.valLen === pre.valLen && reopened.s.h === reopened.s.expected,
      `panelHidden=${gone} valLen=${reopened.s?.valLen} h=${reopened.s?.h} expected=${reopened.s?.expected}`);
    await shot(p, 'composer-autosize-04-reopen.png');
  });

  await runCase('R5-refresh-invariant', async () => {
    await p.reload({ waitUntil: 'load' });
    await p.waitForTimeout(1200);
    // 刷新后展开态可能经镜像自动恢复（球不存在），也可能需要点球——两者都按真实路径处理
    let s = await snap(p);
    if (!s) {
      await p.getByTestId('ps-ball').click();
      await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
      await p.waitForTimeout(500);
      s = await snap(p);
    }
    rec.record('R5-refresh-height-matches-content', !!s && s.h === s.expected,
      `panelAutoRestored=${!!s} h=${s?.h} expected=${s?.expected} needed=${s?.needed} valLen=${s?.valLen}(刷新后输入是否保留均按不变式判定)`);
  });

  // ================= R6 稳定性 =================
  await runCase('R6-no-oscillation', async () => {
    await fillLines(p, 40);
    const s = await pollSnap(p, (x) => x.h === x.cap, 1500);
    const heights = await p.getByTestId('ps-composer').evaluate(async (el) => {
      const out = [];
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        out.push(Math.round(el.getBoundingClientRect().height));
      }
      return out;
    });
    const distinct = [...new Set(heights)];
    rec.record('R6-stable-at-cap', s.ok && distinct.length === 1 && heights[0] === 280,
      `cap=${s.s?.cap} 30帧高度去重=${JSON.stringify(distinct)}`);
  });

  await runCase('R6-paste-10k', async () => {
    const r = await p.getByTestId('ps-composer').evaluate((el) => {
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      const text = '字'.repeat(10000);
      const t0 = performance.now();
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return { ms: Math.round(performance.now() - t0), h: Math.round(el.getBoundingClientRect().height) };
    });
    await p.waitForTimeout(200);
    const s = await snap(p);
    rec.record('R6-paste-10k-fast', r.ms < 80 && s?.h === 280 && s.valLen === 10000,
      `dispatch=${r.ms}ms h=${s?.h} cap=${s?.cap} valLen=${s?.valLen}`);
    await shot(p, 'composer-autosize-05-paste-10k.png');
    await p.getByTestId('ps-composer').fill(''); // 收尾还原单行
    await p.waitForTimeout(200);
    const fin = await snap(p);
    rec.record('R6-clear-back-to-32', fin?.h === 32 && fin.valLen === 0, `h=${fin?.h} valLen=${fin?.valLen}`);
  });
} catch (e) {
  rec.record('harness-error', false, String(e?.stack ?? e).split('\n').slice(0, 3).join(' | ').slice(0, 400));
} finally {
  await ctx?.close().catch(() => {});
  mock.closeAllConnections?.();
  await new Promise((r) => {
    mock.close(r);
    setTimeout(r, 2000).unref?.();
  });
}
console.log('mock 请求日志: ' + JSON.stringify(reqLog));
process.exit(rec.finish() ? 0 : 1);
