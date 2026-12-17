// 各层内容区不横向滚动（会话历史横滑漂移修复的钉住用例）：
//  根因＝.history-preview 写在行内 span 上，nowrap/ellipsis 不生效，长预览整段伸出行外，
//  把共用容器 .layer-content（overflow:auto）撑出横向可滚范围，触控板左右一滑整列平移不回位。
//  修复＝预览行块级化真正截断 ＋ .layer-content 横向一律不许滚（overflow: hidden auto）。
// 用例（长标题/长预览/长正文的会话历史 + 参考资料层 + 视频字幕层 + 后台任务层 + 已读取原文层）：
//  L1 历史层每个预览行的盒子右缘不超过它所在 .info 盒子的右缘；截断生效（scrollWidth > clientWidth）
//  L2 历史层 .layer-content scrollWidth === clientWidth
//  L3 历史层上横向滚轮（带 deltaX）后 scrollLeft 仍为 0
//  L4 纵向滚轮照常滚动（scrollTop > 0）
//  L5 参考资料层 .layer-content scrollWidth === clientWidth
//  L6 视频字幕层 scrollWidth === clientWidth
//  L7 后台任务层 scrollWidth === clientWidth
//  L8 已读取原文层 scrollWidth === clientWidth
//  L9 1280×900 截图；行尾「›」「×」完整可见
//  L10 480×800 窄窗口同 L1/L2 断言并截图
// 反向（旧构建）：L1/L2/L3 在基线失败（预览行伸出行外、scrollWidth>clientWidth、wheel 平移）；
//  L4/L5/L6/L7/L8 在基线也应通过（其余层内容本有换行保护）。
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('layer-noscroll');
const ctx = await launchEdge();

// 长标题（约 90 字）与长提问（预览取前 60 字，末尾带时间 → 每行必超宽）
const longTitle = (i) => `第${i}个会话的超长标题用来验证会话历史列表在极端长度下不再把布局撑出视口，标题本身包含大量文字与标点、继续补充到足够长为止。`;
const longQuestion = (i) => `这是第${i}个会话的最后一句用户提问，长度超过六十字，用来验证预览行在块级截断后以省略号结尾、不再压到行尾的箭头与删除按钮上，继续补足长度确保超出预览行宽度，后面还有一小段。`;
const PAGE_TEXT = '页面正文段落。'.repeat(900); // ~6300 字（≤12k，旧消息 stamp.text 回退路径可保留）

const now = Date.now();
const sessions = [];
for (let i = 1; i <= 12; i++) {
  const sid = `qa-ls-${i}`;
  sessions.push({
    id: sid,
    title: longTitle(i),
    createdAt: now - i * 86400000,
    updatedAt: now - i * 3600000,
    messages: [
      { role: 'user', content: longQuestion(i), ts: now - i * 3600000, stamp: { title: `第${i}个页面的超长标题同样用来验证参考资料层的长标题与长正文不横向溢出`, url: `https://example.com/${i}`, text: PAGE_TEXT, mode: 'page', chars: PAGE_TEXT.length, truncated: false } },
      { role: 'assistant', content: `这是第${i}个会话的回答内容，长度适中。`, ts: now - i * 3600000 + 1000 },
    ],
  });
}
// 活动会话（第一条）再种字幕源（sources 层出「视频字幕」条目 → 字幕层可达）与任务卡
const subText = Array.from({ length: 30 }, (_, k) => {
  const mm = String(Math.floor(k / 60)).padStart(2, '0');
  const ss = String(k % 60).padStart(2, '0');
  return `[${mm}:${ss}] 这是第${k + 1}行字幕内容，特意写长一点以验证字幕层在长行文本下不横向溢出，每行还带时间戳前缀补充宽度。`;
}).join('\n');
const task = {
  id: 'qa-ls-task',
  bvid: 'BVqaLsTest1',
  page: 1,
  title: '这是一张任务卡的超长标题，同样用来验证后台任务层的长标题不把布局撑出视口，继续补充文字让标题超过容器宽度以便观察截断与换行表现是否正常。',
  status: 'ready',
  createdAt: now,
  updatedAt: now,
  attempts: 1,
  notePath: '11_Generate/.ps-qa/超长标题任务卡的笔记路径验证.md',
};

const activeSid = sessions[0].id;

// ---------- 本地静态宿主页（球注入用；不发消息，无需模型桩） ----------
const mock = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>层滚动验证页</title></head><body><h1>层滚动验证页</h1><p>这是一个普通宿主页，只需要悬浮球与面板可用。</p></body></html>');
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  // 播种：清会话、种 12 条长标题会话 + 字幕源 + 任务卡（记录级键格式同 lib）
  // 口径同 selection-chip/msg-edit-switch：显式关掉会话绑定与自动展开，active 走全局指针
  await ctrl.evaluate(async ({ sessions, task, activeSid, subText }) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.') || k.startsWith('ps.t.') || k.startsWith('ps.sub.'));
    rm.push('ps.sessions', 'ps.activeSessionId', 'ps.tasks');
    await chrome.storage.local.remove(rm);
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...s, autoExpand: false, sessionPerTab: false }, 'ps.ui': { ...ui, floatingVisible: false } });
    const write = { 'ps.sessions': sessions.map((s2) => s2.id), 'ps.tasks': [task.id], 'ps.activeSessionId': activeSid };
    for (const s of sessions) write['ps.s.' + s.id] = s;
    write['ps.t.' + task.id] = task;
    write[`ps.sub.${activeSid}`] = {
      url: 'https://www.bilibili.com/video/BVqaLsTest1',
      bvid: 'BVqaLsTest1',
      cid: 1,
      title: '字幕层验证用的超长视频标题，也写长一些观察层头与内容的换行表现是否正常且不横向溢出',
      lang: '中文（自动生成）',
      text: subText,
      lines: 30,
      chars: subText.length,
      truncated: false,
      fetchedAt: Date.now(),
    };
    await chrome.storage.local.set(write);
  }, { sessions, task, activeSid, subText });

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  await p.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });

  // 打开面板
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'visible', timeout: 8000 });

  /** 读指定层（testid）的 .layer-content 几何信息 */
  const layerGeom = (testid) =>
    p.evaluate((tid) => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const content = root.querySelector(`[data-testid="${tid}"] .layer-content`);
      if (!content) return null;
      return { sw: content.scrollWidth, cw: content.clientWidth, sl: content.scrollLeft, st: content.scrollTop };
    }, testid);

  /** 预览行与 .info 盒子的右缘对照；顺带收集行尾按钮可见性与截断状态 */
  const historyChecks = () =>
    p.evaluate(() => {
      const root = document.querySelector('#__pagesquire_host__').shadowRoot;
      const items = [...root.querySelectorAll('[data-testid="ps-history-layer"] .history-item')];
      const details = [];
      let worst = null;
      for (const item of items) {
        const info = item.querySelector('.info');
        const prev = item.querySelector('.history-preview');
        if (!info || !prev) continue;
        const ib = info.getBoundingClientRect();
        const pb = prev.getBoundingClientRect();
        const del = item.querySelector('.history-del');
        const chev = item.querySelector('.chev');
        const content = item.closest('.layer-content');
        const cb = content.getBoundingClientRect();
        details.push({
          over: +(pb.right - ib.right).toFixed(1),
          truncated: prev.scrollWidth > prev.clientWidth,
          delVisible: !!del && del.getBoundingClientRect().right <= cb.right + 1 && del.getBoundingClientRect().width > 0,
          chevVisible: !!chev && chev.getBoundingClientRect().right <= (del?.getBoundingClientRect().left ?? 0) + 1,
        });
        if (!worst || pb.right - ib.right > worst.over) worst = { over: +(pb.right - ib.right).toFixed(1), truncated: prev.scrollWidth > prev.clientWidth };
      }
      return { count: items.length, worst, details };
    });

  // ---------- L1–L4、L9：会话历史层 ----------
  await p.getByTestId('btn-history').click();
  await p.getByTestId('ps-history-layer').waitFor({ state: 'visible', timeout: 5000 });
  await p.waitForTimeout(300);

  const hist = await historyChecks();
  rec.record('L1-preview-within-info', hist.count >= 12 && hist.worst !== null && hist.worst.over <= 1, `count=${hist.count} worstOverrun=${JSON.stringify(hist.worst)}`);
  rec.record('L1b-preview-ellipsis-active', hist.count >= 12 && hist.details.every((d) => d.truncated), `truncatedAll=${hist.details.every((d) => d.truncated)}`);

  const g1 = await layerGeom('ps-history-layer');
  rec.record('L2-history-no-hscroll', !!g1 && g1.sw === g1.cw, `geom=${JSON.stringify(g1)}`);

  // 横向滚轮（带 deltaX）：鼠标移到历史列表中央滚
  const histBox = await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const c = root.querySelector('[data-testid="ps-history-layer"] .layer-content').getBoundingClientRect();
    return { x: c.left + c.width / 2, y: c.top + c.height / 2 };
  });
  await p.mouse.move(histBox.x, histBox.y);
  await p.mouse.wheel(240, 0);
  await p.waitForTimeout(200);
  const afterH = await layerGeom('ps-history-layer');
  rec.record('L3-history-wheel-delta-x-stays-0', !!afterH && afterH.sl === 0, `afterWheelX=${JSON.stringify(afterH)}`);

  // 纵向滚轮照常：12 条会话超出可视高度，滚后 scrollTop > 0
  await p.mouse.wheel(0, 300);
  await p.waitForTimeout(200);
  const afterV = await layerGeom('ps-history-layer');
  rec.record('L4-history-vscroll-ok', !!afterV && afterV.st > 0, `afterWheelY=${JSON.stringify(afterV)}`);

  // L9 宽档截图（先滚回顶部，避免截图状态随机）
  await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const c = root.querySelector('[data-testid="ps-history-layer"] .layer-content');
    c.scrollTop = 0;
  });
  await sleep(150);
  const histDetail = await historyChecks();
  const tailOk = histDetail.details.every((d) => d.delVisible && d.chevVisible);
  await shot(p, 'layer-noscroll-01-history-wide-1280.png');
  rec.record('L9-history-wide-tail-buttons-visible', tailOk, `first3=${JSON.stringify(histDetail.details.slice(0, 3))}`);

  // ---------- L5：参考资料层（Escape 关历史层 → ＋ → 引用管理） ----------
  await p.keyboard.press('Escape');
  await sleep(400);
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('btn-sources').click();
  await p.getByTestId('ps-sources-drawer').waitFor({ state: 'visible', timeout: 5000 });
  await p.waitForTimeout(200);
  const g5 = await layerGeom('ps-sources-drawer');
  rec.record('L5-sources-no-hscroll', !!g5 && g5.sw === g5.cw, `geom=${JSON.stringify(g5)}`);
  // 诊断：sources 层实际渲染内容
  const srcDump = await p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__').shadowRoot;
    const d = root.querySelector('[data-testid="ps-sources-drawer"] .layer-content');
    return { text: (d?.textContent ?? '').slice(0, 300), rows: d?.querySelectorAll('[data-testid="source-item"]').length ?? 0 };
  });
  console.log('sources dump:', JSON.stringify(srcDump));

  // ---------- L8：已读取原文层（sources 里第一个「查看全文」） ----------
  await p.getByTestId('btn-open-pagefull').first().click();
  await p.getByTestId('ps-pagefull-layer').waitFor({ state: 'visible', timeout: 5000 });
  await p.waitForTimeout(200);
  const g8 = await layerGeom('ps-pagefull-layer');
  rec.record('L8-pagefull-no-hscroll', !!g8 && g8.sw === g8.cw, `geom=${JSON.stringify(g8)}`);

  // ---------- L6：视频字幕层（Escape 回 sources → 查看字幕全文） ----------
  await p.keyboard.press('Escape');
  await sleep(400);
  await p.getByTestId('btn-open-subtitle').click();
  await p.getByTestId('subtitle-preview').waitFor({ state: 'visible', timeout: 5000 });
  await p.waitForTimeout(200);
  const g6 = await layerGeom('subtitle-preview');
  rec.record('L6-subtitle-no-hscroll', !!g6 && g6.sw === g6.cw, `geom=${JSON.stringify(g6)}`);

  // ---------- L7：后台任务层（Escape 两层退出 → 菜单 → 后台任务） ----------
  await p.keyboard.press('Escape');
  await sleep(400);
  await p.keyboard.press('Escape'); // sources 层也退出
  await sleep(400);
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('btn-tasks').click();
  await p.getByTestId('ps-tasks-layer').waitFor({ state: 'visible', timeout: 5000 });
  await p.waitForTimeout(200);
  const g7 = await layerGeom('ps-tasks-layer');
  rec.record('L7-tasks-no-hscroll', !!g7 && g7.sw === g7.cw, `geom=${JSON.stringify(g7)}`);

  // ---------- L10：窄窗口 480×800 ----------
  await p.keyboard.press('Escape');
  await sleep(400);
  await p.setViewportSize({ width: 480, height: 800 });
  await sleep(500);
  await p.getByTestId('btn-history').click();
  await p.getByTestId('ps-history-layer').waitFor({ state: 'visible', timeout: 5000 });
  await p.waitForTimeout(300);
  const histN = await historyChecks();
  const gN = await layerGeom('ps-history-layer');
  const tailOkN = histN.details.every((d) => d.delVisible && d.chevVisible);
  await shot(p, 'layer-noscroll-02-history-narrow-480.png');
  rec.record('L10-narrow-preview-within', histN.worst !== null && histN.worst.over <= 1, `worstOverrun=${JSON.stringify(histN.worst)}`);
  rec.record('L10-narrow-no-hscroll', !!gN && gN.sw === gN.cw, `geom=${JSON.stringify(gN)}`);
  rec.record('L10-narrow-tail-buttons-visible', tailOkN, `first3=${JSON.stringify(histN.details.slice(0, 3))}`);
  await p.setViewportSize({ width: 1280, height: 900 });

  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
