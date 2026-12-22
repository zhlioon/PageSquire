// 快捷提问第一波 e2e：真实构建 + 无头 Edge + 全新 profile，小窗不依赖发送链路
// （提交走 App.tsx 的测试桥桩 data-ps-qa-quick-ask，不调真实模型）。
// 命令（在仓库任意根目录）：
//   PS_DIST=.scratch/dist-a PS_QA_PROFILE=<worktree>/.scratch/profile-quick-ask-e2e node qa/harness/quick-ask-e2e.mjs
// 覆盖（任务书 R12 ①–⑩；⑪ takeOver 为界面不可触发项，留给第三波接线后验证）：
//   ① 划选只出图标、面板不展开、主输入框草稿不变
//   ② 点图标 → 小窗出现并聚焦输入框、面板仍收起
//   ③ Esc 关闭、再次打开恢复草稿
//   ④ 点网页其他区域收起
//   ⑤ 两个选段草稿互不覆盖
//   ⑥ Alt+Q：有/无选区、宿主输入框内、浮窗内、isComposing、禁用、自定义键
//   ⑦ 关图标设置后 Alt+Q 仍可用；两者都关都不可用
//   ⑧ 定位：中央/四边/多行/长选区/320·360·390 窄窗、滚动跟随
//   ⑨ 动画：呼出时长、收起动画指向球实际位置（拖球后跟随）、动画期间不拦点击、
//      面板展开直接消失、full/error/blocked 保留、reduced-motion 无动画
//   ⑩ Enter 提交、Shift+Enter 换行、空输入禁用发送、提交中防重复
//   + 设置页快捷键分类：快捷提问行存在、默认 Alt+Q、可禁用可恢复、浏览器级命令冲突检测
import { launchEdge, getExtId, openExtPage, makeRecorder, shot } from './lib.mjs';
import http from 'node:http';
import assert from 'node:assert/strict';

const rec = makeRecorder('quick-ask-e2e');
const ctx = await launchEdge();

/** 宿主页与设置页（在 try 内赋值，助手函数在调用时解引用） */
let p = null;
let ctrl = null;

const pageHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>快捷提问测试页</title><style>
body { margin: 24px; font: 16px/1.9 sans-serif; }
#host-ta { width: 360px; font: 16px/1.6 sans-serif; }
#p-narrow { max-width: 240px; }
#p-right { width: 200px; margin-left: auto; margin-right: 12px; }
</style></head><body>
<p id="p-a">这里的金色麦田随风起伏。</p>
<p id="p-b">山坡上紫色葡萄园连绵不绝。</p>
<p id="p-c">湖畔的白色芦苇轻轻摇曳。</p>
<textarea id="host-ta" rows="3">这是宿主页输入框里的一段文字，用来验证输入框内快捷键不触发快捷提问。</textarea>
<p id="p-narrow">窄栏段落：这一段故意限制宽度让它折成多行，用来验证多行选区时小窗不遮挡选中文字且完全落在视口之内，继续补充更多文字让段落至少折成三行以上才够用。</p>
<p id="p-right">靠右段落定位。</p>
<div style="height:900px">滚动垫一</div>
<p id="p-deep">深入页面中部的段落，滚动之后选中它验证小窗跟随滚动实时重定位。</p>
<div style="height:900px">滚动垫二</div>
<p id="p-tail">页尾段落。</p>
<script>document.body.addEventListener('click', () => { window.__psQaClicks = (window.__psQaClicks || 0) + 1; });</script>
</body></html>`;

const mock = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pageHtml);
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 宿主 <html> 上的测试桥：stub 模式与提交计数
const setStub = (mode) => p.evaluate((m) => {
  if (m) document.documentElement.setAttribute('data-ps-qa-quick-ask', m);
  else document.documentElement.removeAttribute('data-ps-qa-quick-ask');
}, mode);
const resetCount = () => p.evaluate(() => { document.documentElement.dataset.psQaQuickAskCount = '0'; });
const readCount = () => p.evaluate(() => Number(document.documentElement.dataset.psQaQuickAskCount ?? '0'));

// 程序化选区（单文本节点段落；避开面板聚焦时序——本套件用 Alt+Q 或图标触发，不依赖主输入框聚焦）
const scriptSelect = (id, startIdx, len) =>
  p.evaluate(({ id, startIdx, len }) => {
    const el = document.getElementById(id);
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const n = walker.nextNode();
    if (!n) return null;
    const r = document.createRange();
    r.setStart(n, startIdx);
    r.setEnd(n, Math.min(startIdx + len, n.textContent.length));
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    return String(sel);
  }, { id, startIdx, len });

// 跨段落长选区（从 from 文本节点某偏移到 to 文本节点某偏移）
const scriptSelectRange = (fromId, fromIdx, toId, toIdx) =>
  p.evaluate(({ fromId, fromIdx, toId, toIdx }) => {
    const textNodeOf = (id) => {
      const walker = document.createTreeWalker(document.getElementById(id), NodeFilter.SHOW_TEXT);
      return walker.nextNode();
    };
    const a = textNodeOf(fromId);
    const b = textNodeOf(toId);
    if (!a || !b) return null;
    const r = document.createRange();
    r.setStart(a, fromIdx);
    r.setEnd(b, Math.min(toIdx, b.textContent.length));
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    return String(sel).length;
  }, { fromId, fromIdx, toId, toIdx });

const clearSelection = () => p.evaluate(() => document.getSelection()?.removeAllRanges());

/** 合成 Alt 组合键（isTrusted=false，本扩展监听不检查）；返回事件是否被拦截 */
const pressCombo = (key, target = 'body', over = {}) =>
  p.evaluate(({ key, target, over }) => {
    const el = target === 'body' ? document.body : target === 'host' ? document.getElementById('__pagesquire_host__') : document.querySelector(target);
    const e = new KeyboardEvent('keydown', { key, altKey: true, cancelable: true, bubbles: true, ...over });
    el.dispatchEvent(e);
    return e.defaultPrevented;
  }, { key, target, over });

const dumpQAState = () =>
  p.evaluate(() => {
    const root = document.querySelector('#__pagesquire_host__')?.shadowRoot;
    const qa = root?.querySelector('[data-testid=quick-ask]');
    return {
      qa: !!qa,
      style: qa?.getAttribute('style') ?? null,
      active: root?.activeElement?.getAttribute?.('data-testid') ?? String(root?.activeElement?.tagName ?? 'none'),
      selection: String(document.getSelection()).slice(0, 20),
      icon: !!root?.querySelector('[data-testid=btn-page-quote]'),
      ghost: !!root?.querySelector('[data-testid=quick-ask-ghost]'),
      ball: !!root?.querySelector('[data-testid=ps-ball]'),
      count: document.documentElement.dataset.psQaQuickAskCount ?? null,
      stub: document.documentElement.getAttribute('data-ps-qa-quick-ask'),
    };
  }).catch(() => null);

const qaVisible = async (timeout = 4000) => {
  try {
    await p.getByTestId('quick-ask').waitFor({ state: 'visible', timeout });
    return true;
  } catch (e) {
    console.log('[dbg qaVisible timeout]', JSON.stringify(await dumpQAState()));
    throw e;
  }
};
const qaHidden = async (timeout = 4000) => {
  try {
    await p.getByTestId('quick-ask').waitFor({ state: 'hidden', timeout });
    return true;
  } catch (e) {
    console.log('[dbg qaHidden timeout]', JSON.stringify(await dumpQAState()));
    throw e;
  }
};
const qaRect = () =>
  p.evaluate(() => {
    const el = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height,
      maxHeight: parseFloat(getComputedStyle(el).maxHeight) || 0,
    };
  });
const selRows = () =>
  p.evaluate(() => {
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount) return [];
    // 与 stamp.ts pageQuoteCandidate 同一口径：只取视口内可见行矩形
    return [...sel.getRangeAt(0).getClientRects()]
      .filter((r) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth)
      .map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
  });
const inputFocused = () =>
  p.evaluate(() => {
    const a = document.querySelector('#__pagesquire_host__')?.shadowRoot?.activeElement;
    return a?.getAttribute?.('data-testid') === 'quick-ask-input';
  });
const composerFocused = () =>
  p.evaluate(() => {
    const a = document.querySelector('#__pagesquire_host__')?.shadowRoot?.activeElement;
    return a?.getAttribute?.('data-testid') === 'ps-composer';
  });
const inputValue = () =>
  p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask-input]')?.value ?? null);
const hintVisible = async (timeout = 2500) => {
  try { await p.getByTestId('quick-ask-hint').waitFor({ state: 'visible', timeout }); return true; } catch { return false; }
};
const hintText = () =>
  p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask-hint]')?.textContent ?? '');

/** 呼出动画捕获：先启动轮询，再触发打开（全部在页面内，不受 CDP 往返影响） */
const enterCapture = (windowMs = 2500) =>
  p.evaluate((windowMs) => new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      const box = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask]');
      if (box) {
        const anims = box.getAnimations();
        if (anims.length) {
          resolve({ found: true, duration: Number(anims[0].effect.getTiming().duration) });
          return;
        }
      }
      if (Date.now() - t0 > windowMs) { resolve({ found: false }); return; }
      setTimeout(tick, 5);
    };
    tick();
  }), windowMs);

/** 收起残影动画捕获：先启动轮询，再点发送 */
const ghostCapture = (windowMs = 3000) =>
  p.evaluate((windowMs) => new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      const g = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask-ghost]');
      if (g) {
        const a = g.getAnimations()[0];
        if (a) {
          const kfs = a.effect.getKeyframes();
          const last = kfs[kfs.length - 1] ?? {};
          const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(String(last.transform ?? ''));
          resolve({
            found: true,
            duration: Number(a.effect.getTiming().duration),
            dx: m ? parseFloat(m[1]) : null,
            dy: m ? parseFloat(m[2]) : null,
          });
          return;
        }
      }
      if (Date.now() - t0 > windowMs) { resolve({ found: false }); return; }
      setTimeout(tick, 15);
    };
    tick();
  }), windowMs);

const ballCenter = () =>
  p.evaluate(() => {
    const b = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=ps-ball]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });

/** 打开面板（点球）并等主输入框聚焦落定（common 约束 18①） */
const openPanel = async () => {
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'visible', timeout: 8000 });
  const t0 = Date.now();
  while (Date.now() - t0 < 3000 && !(await composerFocused())) await sleep(120);
  if (!(await composerFocused())) throw new Error('打开面板后主输入框未聚焦');
};

/** 设置项热更新（内容脚本 storage.onChanged） */
const patchSettings = async (patch) => {
  await ctrl.evaluate(async (patch) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...cur, ...patch } });
  }, patch);
  await sleep(800);
};

try {
  const extId = await getExtId(ctx);
  ctrl = await openExtPage(ctx, extId, 'options.html');
  // 播种：清会话、关自动展开与会话绑定（无模型——提交走测试桥桩，不需要 LLM 档案）
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.d.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
    await chrome.storage.local.set({
      'ps.settings': { ...s, autoExpand: false, sessionPerTab: false },
      'ps.ui': { ...ui, floatingVisible: false },
      'ps.wizardDone': true, // 跳过设置页首配置向导（本套件不配模型，提交走测试桥桩）
    });
  });
  // 设置页在打开时即判定向导门（ps.wizardDone 当时未种）——种完重载进入常规页
  await ctrl.reload({ waitUntil: 'domcontentloaded' });
  await sleep(500);

  p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  await p.getByTestId('ps-ball').waitFor({ state: 'visible', timeout: 15000 });

  // ==================== ① 划选只出图标；面板不展开；主输入框草稿不变 ====================
  await scriptSelect('p-a', 3, 4); // 金色麦田
  await p.getByTestId('btn-page-quote').waitFor({ state: 'visible', timeout: 4000 });
  const e1Icon = await p.getByTestId('btn-page-quote').isVisible();
  const e1Ball = await p.getByTestId('ps-ball').isVisible();
  const e1NoPanel = !(await p.getByTestId('ps-panel').isVisible().catch(() => false));
  // 打开面板验证主输入框草稿未被写入、无引用胶囊（旧 askFromPage 路径会加引用+开编辑框）
  await openPanel();
  const e1Composer = await p.evaluate(() => document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=ps-composer]')?.value ?? null);
  const e1NoQuotes = await p.evaluate(() => !document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=composer-quotes]'));
  rec.record('E1-icon-only-no-panel-no-draft', e1Icon && e1Ball && e1NoPanel && e1Composer === '' && e1NoQuotes,
    `icon=${e1Icon} ball=${e1Ball} noPanel=${e1NoPanel} composer=${JSON.stringify(e1Composer)} noQuotes=${e1NoQuotes}`);
  await p.keyboard.press('Escape'); // 收起面板
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(300);

  // ==================== ② 点图标 → 小窗出现、输入框聚焦、面板仍收起 ====================
  await scriptSelect('p-a', 3, 4);
  await p.getByTestId('btn-page-quote').waitFor({ state: 'visible', timeout: 4000 });
  await p.getByTestId('btn-page-quote').click();
  await qaVisible();
  const e2Focused = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 2500) { if (await inputFocused()) return true; await sleep(80); } return false; })();
  const e2BallStill = await p.getByTestId('ps-ball').isVisible();
  const e2NoPanel = !(await p.getByTestId('ps-panel').isVisible().catch(() => false));
  rec.record('E2-click-icon-opens-focused', e2Focused && e2BallStill && e2NoPanel, `focused=${e2Focused} ball=${e2BallStill} noPanel=${e2NoPanel}`);

  // ==================== ③ Esc 关闭；再次打开恢复草稿 ====================
  await p.getByTestId('quick-ask-input').fill('草稿一');
  await p.keyboard.press('Escape');
  const e3Closed = await qaHidden(2500);
  // fill 的聚焦会替换文档选区（common 约束 18①）：真实场景用户会重新划选，这里同样重设
  await scriptSelect('p-a', 3, 4);
  const e3Reopened = await pressCombo('q'); // Alt+Q 再次打开
  await qaVisible();
  const e3Draft = await inputValue();
  rec.record('E3-esc-close-draft-restored', e3Closed && e3Reopened && e3Draft === '草稿一', `closed=${e3Closed} reopened=${e3Reopened} draft=${JSON.stringify(e3Draft)}`);

  // ==================== ④ 点网页其他区域收起 ====================
  await p.mouse.click(700, 500);
  const e4Closed = await qaHidden(2500);
  rec.record('E4-outside-pointerdown-collapses', e4Closed, `closed=${e4Closed}`);

  // ==================== ⑤ 两个选段草稿互不覆盖 ====================
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('甲的问题');
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  await scriptSelect('p-b', 3, 9); // 紫色葡萄园连绵不绝
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('乙的问题');
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  const e5A = await inputValue();
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  await scriptSelect('p-b', 3, 9);
  await pressCombo('q');
  await qaVisible();
  const e5B = await inputValue();
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('E5-two-drafts-independent', e5A === '甲的问题' && e5B === '乙的问题', `a=${JSON.stringify(e5A)} b=${JSON.stringify(e5B)}`);

  // ==================== ⑥ Alt+Q 系列 ====================
  // a) 有选区 → 打开（已在 ③⑤ 反复验证，这里独立再钉一次）
  await scriptSelect('p-c', 3, 4); // 白色芦苇
  const e6a = await pressCombo('q');
  const e6aOpened = await qaVisible(3000).then(() => true).catch(() => false);
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('E6a-alt-q-with-selection-opens', e6a && e6aOpened, `intercepted=${e6a} opened=${e6aOpened}`);

  // b) 无选区 → 不打开且按键未被拦截
  await clearSelection();
  await sleep(200);
  const e6bIntercepted = await pressCombo('q');
  const e6bOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('E6b-no-selection-not-intercepted', !e6bIntercepted && !e6bOpened, `intercepted=${e6bIntercepted} opened=${e6bOpened}`);

  // c) 焦点在宿主页 textarea 内且有选区（控件内选区）→ 不打开、未拦截
  await p.evaluate(() => {
    const el = document.getElementById('host-ta');
    el.focus();
    el.setSelectionRange(2, 6);
  });
  const e6c = await pressCombo('q', '#host-ta');
  const e6cOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('E6c-editable-target-not-intercepted', !e6c && !e6cOpened, `intercepted=${e6c} opened=${e6cOpened}`);

  // d) 焦点在书童面板内 → 不打开（主输入框聚焦替换网页选区；宿主路径按键也不触发）
  await openPanel();
  const e6d1 = await pressCombo('q', 'body');
  const e6d2 = await pressCombo('q', 'host');
  const e6dOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('E6d-inside-panel-not-open', !e6d1 && !e6d2 && !e6dOpened, `body=${e6d1} host=${e6d2} opened=${e6dOpened}`);
  await p.keyboard.press('Escape'); // 收起面板
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(200);

  // e) isComposing → 不触发；正常再次按下才打开
  await scriptSelect('p-a', 3, 4);
  const e6eComposing = await pressCombo('q', 'body', { isComposing: true });
  const e6eOpened1 = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  const e6eNormal = await pressCombo('q');
  const e6eOpened2 = await qaVisible(3000).then(() => true).catch(() => false);
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('E6e-composing-ignored', !e6eComposing && !e6eOpened1 && e6eNormal && e6eOpened2,
    `composingIntercepted=${e6eComposing} opened1=${e6eOpened1} normal=${e6eNormal} opened2=${e6eOpened2}`);

  // f) 设置禁用（panelShortcuts.quickAsk=''）→ 不触发、未拦截
  await patchSettings({ panelShortcuts: { quickAsk: '' } });
  await scriptSelect('p-a', 3, 4);
  const e6f = await pressCombo('q');
  const e6fOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('E6f-disabled-not-intercepted', !e6f && !e6fOpened, `intercepted=${e6f} opened=${e6fOpened}`);

  // g) 自定义 Alt+K → 新键生效、Alt+Q 不生效
  await patchSettings({ panelShortcuts: { quickAsk: 'Alt+K' } });
  const e6gOld = await pressCombo('q');
  const e6gOldOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  const e6gNew = await pressCombo('k');
  const e6gNewOpened = await qaVisible(3000).then(() => true).catch(() => false);
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('E6g-custom-key', !e6gOld && !e6gOldOpened && e6gNew && e6gNewOpened,
    `old=${e6gOld}/${e6gOldOpened} new=${e6gNew}/${e6gNewOpened}`);
  await patchSettings({ panelShortcuts: {} }); // 恢复默认 Alt+Q
  await clearSelection();

  // ==================== ⑦ 关图标设置后 Alt+Q 仍可用；两者都关都不可用 ====================
  await patchSettings({ pageQuoteButton: false });
  await scriptSelect('p-a', 3, 4);
  await sleep(500); // 越过图标 160ms 落定窗
  const e7IconGone = (await p.getByTestId('btn-page-quote').count()) === 0 || !(await p.getByTestId('btn-page-quote').isVisible().catch(() => false));
  const e7AltQ = await pressCombo('q');
  const e7AltQOpened = await qaVisible(3000).then(() => true).catch(() => false);
  await p.keyboard.press('Escape');
  await qaHidden(2500);
  rec.record('E7-icon-off-shortcut-still-works', e7IconGone && e7AltQ && e7AltQOpened, `iconGone=${e7IconGone} intercepted=${e7AltQ} opened=${e7AltQOpened}`);
  await patchSettings({ panelShortcuts: { quickAsk: '' } });
  await clearSelection();
  await sleep(300);
  await scriptSelect('p-a', 3, 4);
  await sleep(500);
  const e7bIconGone = !(await p.getByTestId('btn-page-quote').isVisible().catch(() => false));
  const e7b = await pressCombo('q');
  const e7bOpened = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('E7b-both-off-neither-works', e7bIconGone && !e7b && !e7bOpened, `iconGone=${e7bIconGone} intercepted=${e7b} opened=${e7bOpened}`);
  await patchSettings({ pageQuoteButton: true, panelShortcuts: {} });
  await clearSelection();

  // ==================== ⑧ 定位 ====================
  const vw = () => p.evaluate(() => innerWidth);
  const vh = () => p.evaluate(() => innerHeight);
  /** 打开并断言：盒完全在视口内（左右留边距）、能放下时不与任何选区行重叠。
   *  行矩形必须在打开前采样——小窗聚焦输入框的那一刻文档选区会被替换（common 约束 18①）。
   *  跨块选区的 getClientRects 会混入跨越空白区域的巨型矩形（布局伪影，非可见文字行），
   *  重叠断言只针对文本行（高 ≤ 120）。 */
  const openAndCheckPlacement = async (label, { allowOverlap = false, expectPlacement = null, expectLeftNear = null } = {}) => {
    const allRows = await selRows();
    const rows = allRows.filter((r) => r.bottom - r.top <= 120);
    await pressCombo('q');
    await qaVisible();
    await sleep(120); // 等两段式定位落定
    const box = await qaRect();
    const W = await vw(), H = await vh();
    const inViewport = box.left >= 6 && box.top >= 6 && box.right <= W - 6 && box.bottom <= H - 6;
    let noOverlap = true;
    let hitRows = null;
    if (!allowOverlap) {
      for (const r of rows) {
        const ox = Math.min(box.right, r.right) - Math.max(box.left, r.left);
        const oy = Math.min(box.bottom, r.bottom) - Math.max(box.top, r.top);
        if (ox > 1 && oy > 1) { noOverlap = false; hitRows = { r: { ...r }, ox, oy }; break; }
      }
    }
    const placement = await p.evaluate(() => {
      const el = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask]');
      if (!el) return null;
      const originY = (el.style.transformOrigin || '').trim().split(/\s+/)[1];
      return originY === '0%' ? 'below' : originY === '100%' ? 'above' : null; // 呼出动画 origin：below=顶边
    });
    let leftOk = true;
    if (expectLeftNear !== null && rows.length) {
      const lastRow = rows[rows.length - 1];
      leftOk = Math.abs(lastRow.left - box.left) < 12; // 左缘对齐末行（夹紧后允许小偏差）
    }
    let placementOk = true;
    if (expectPlacement) placementOk = placement === expectPlacement || placement === null; // 动画已完成时 origin 仍在
    rec.record(label, !!box && inViewport && noOverlap && leftOk && placementOk && rows.length > 0,
      `box=${JSON.stringify(box)} rows=${rows.length}/${allRows.length} inVp=${inViewport} noOverlap=${noOverlap} hit=${JSON.stringify(hitRows)} leftOk=${leftOk} placement=${placement}/${expectPlacement}`);
    return box;
  };
  const closeQA = async () => {
    await p.keyboard.press('Escape');
    await qaHidden(2500);
  };

  // 中央：选区在视口中部 → 末行下方、左对齐末行
  await p.evaluate(() => { document.getElementById('p-deep').scrollIntoView({ block: 'center' }); });
  await sleep(300);
  await scriptSelect('p-deep', 6, 8);
  await openAndCheckPlacement('E8a-center-below-aligned', { expectPlacement: 'below', expectLeftNear: true });
  // 滚动跟随：向下滚 120px，小窗应随选区上移约 120px
  const before = await qaRect();
  await p.evaluate(() => window.scrollBy(0, 120));
  await sleep(450);
  const after = await qaRect();
  const followOk = after && before && Math.abs((after.top - before.top) + 120) < 5;
  rec.record('E8b-scroll-follow', !!followOk, `before.top=${before?.top} after.top=${after?.top}`);
  await closeQA();

  // 视口顶边：末行下沿离顶很近 → 下方
  await p.evaluate(() => {
    const el = document.getElementById('p-b');
    const r = el.getBoundingClientRect();
    window.scrollBy(0, r.top - 60);
  });
  await sleep(300);
  await scriptSelect('p-b', 3, 9);
  await openAndCheckPlacement('E8c-near-top-below', { expectPlacement: 'below' });
  await closeQA();

  // 视口底边：把页面深处的 p-deep 滚到视口底部附近（p-c 靠近文档顶部，滚不到视口底）→ 上方
  await p.evaluate(() => {
    const r = document.getElementById('p-deep').getBoundingClientRect();
    window.scrollBy(0, r.bottom - (innerHeight - 40));
  });
  await sleep(300);
  await scriptSelect('p-deep', 6, 8);
  await openAndCheckPlacement('E8d-near-bottom-above', { expectPlacement: 'above' });
  await closeQA();

  // 多行选区（窄栏折行）：不与任何行重叠
  await p.evaluate(() => { document.getElementById('p-narrow').scrollIntoView({ block: 'center' }); });
  await sleep(300);
  await scriptSelect('p-narrow', 0, 60);
  const e8Rows = await selRows();
  await openAndCheckPlacement('E8e-multi-line-no-overlap', { expectPlacement: e8Rows.length > 1 ? undefined : null });
  await closeQA();

  // 长选区（跨段落）：小窗限高或放上方，仍不越界不重叠
  await p.evaluate(() => { window.scrollTo(0, 0); });
  await sleep(300);
  await scriptSelectRange('p-b', 3, 'p-deep', 8);
  const longRows = await selRows();
  const gaps = await p.evaluate((rows) => {
    const first = rows[0], last = rows[rows.length - 1];
    return { below: innerHeight - 8 - (last.bottom + 8), above: first.top - 8 - 8 };
  }, longRows);
  await openAndCheckPlacement('E8f-long-selection', { allowOverlap: Math.max(gaps.below, gaps.above) < 120 });
  await closeQA();

  // 320/360/390 窄窗：不越界、无横向溢出
  for (const width of [320, 360, 390]) {
    await p.setViewportSize({ width, height: 700 });
    await sleep(400);
    await p.evaluate(() => { document.getElementById('p-narrow').scrollIntoView({ block: 'center' }); });
    await sleep(200);
    await scriptSelect('p-narrow', 0, 40);
    await pressCombo('q');
    await qaVisible();
    await sleep(120);
    const box = await qaRect();
    const W = await vw();
    const ok = box && box.left >= 6 && box.right <= W - 6 && box.top >= 6 && box.bottom <= 700 - 6;
    rec.record(`E8g-narrow-${width}`, !!ok, `box=${JSON.stringify(box)} vw=${W}`);
    await p.keyboard.press('Escape');
    await qaHidden(2500);
    await clearSelection();
  }
  await p.setViewportSize({ width: 1280, height: 900 });
  await sleep(400);

  // ==================== ⑨ 动画 ====================
  // a) 呼出动画存在且 ≤150ms
  await scriptSelect('p-a', 3, 4);
  const entP = enterCapture();
  await pressCombo('q');
  const ent = await entP;
  await qaVisible();
  rec.record('E9a-enter-animation', ent.found && ent.duration <= 150, `found=${ent.found} duration=${ent.duration}`);
  await p.keyboard.press('Escape');
  await qaHidden(2500);

  // b) queued + 面板收起 → 存在指向球实际位置的收起动画（≤220ms）；拖球后目标随之变化
  setStub('queued');
  const collapseOnce = async (label) => {
    await resetCount();
    const boxNow = await qaRect();
    const ballNow = await ballCenter();
    const expectDx = ballNow.x - (boxNow.left + boxNow.width / 2);
    const expectDy = ballNow.y - (boxNow.top + boxNow.height / 2);
    const gP = ghostCapture();
    await p.getByTestId('quick-ask-send').click();
    const g = await gP;
    const gone = await qaHidden(3000).then(() => true).catch(() => false);
    await sleep(400); // 残影移除
    const ghostLeft = (await p.getByTestId('quick-ask-ghost').count()) === 0;
    const ok = g.found && g.duration <= 220 && g.dx !== null
      && Math.abs(g.dx - expectDx) < 6 && Math.abs(g.dy - expectDy) < 6 && gone && ghostLeft;
    rec.record(label, ok, `anim=${JSON.stringify(g)} expect=(${expectDx.toFixed(1)},${expectDy.toFixed(1)}) gone=${gone} ghostLeft=${ghostLeft}`);
  };

  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('排队提问');
  await collapseOnce('E9b-collapse-animation-to-ball');

  // 拖球到别处再测一次（目标 = 拖后位置）
  const ballBox = await p.getByTestId('ps-ball').boundingBox();
  await p.mouse.move(ballBox.x + ballBox.width / 2, ballBox.y + ballBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(320, 320, { steps: 8 });
  await p.mouse.up();
  await sleep(300);
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('拖球后再问');
  await collapseOnce('E9c-collapse-target-follows-ball');

  // d) 动画期间点击网页不被拦截、立即可再次划选
  await resetCount();
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('动画期点击');
  const clickBefore = await p.evaluate(() => window.__psQaClicks || 0);
  const gP2 = ghostCapture();
  await p.getByTestId('quick-ask-send').click();
  const g2 = await gP2;
  await p.mouse.click(760, 480); // 残影期间/结束后立即点击网页
  await sleep(120);
  const clickAfter = await p.evaluate(() => window.__psQaClicks || 0);
  await scriptSelect('p-b', 3, 9); // 立即可再次划选
  await sleep(500);
  const iconBack = await p.getByTestId('btn-page-quote').isVisible().catch(() => false);
  rec.record('E9d-ghost-does-not-block-page', g2.found && clickAfter === clickBefore + 1 && iconBack && (await readCount()) === 1,
    `anim=${g2.found} clicks=${clickBefore}->${clickAfter} iconBack=${iconBack} count=${await readCount()}`);
  await p.getByTestId('btn-page-quote').click().catch(() => undefined);
  await qaVisible(2500).catch(() => undefined);
  await p.keyboard.press('Escape');
  await qaHidden(2500).catch(() => undefined);
  await clearSelection();

  // e) 面板已展开 + queued → 无收起动画、小窗立即消失
  await openPanel();
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('面板开时不播动画');
  await resetCount();
  const gNeg1 = ghostCapture(900);
  await p.getByTestId('quick-ask-send').click();
  const gNeg1Res = await gNeg1;
  const gone1 = await qaHidden(2500).then(() => true).catch(() => false);
  rec.record('E9e-panel-visible-direct-dismiss', (await readCount()) === 1 && gone1 && !gNeg1Res.found,
    `count=${await readCount()} gone=${gone1} ghost=${gNeg1Res.found}`);
  // 小窗提交成功已把焦点放回网页（body），Escape 收不掉面板——用面板头部的收起按钮
  await p.getByTestId('btn-collapse').click();
  await p.getByTestId('ps-panel').waitFor({ state: 'hidden', timeout: 4000 });
  await sleep(200);

  // f) full / error / blocked → 小窗保留、内容在、无收起动画；blocked 显示设置入口；错误提示到下次输入或关闭才消失
  for (const mode of ['full', 'error', 'blocked']) {
    await setStub(mode);
    await resetCount();
    await scriptSelect('p-a', 3, 4);
    await pressCombo('q');
    await qaVisible();
    await p.getByTestId('quick-ask-input').fill(`保留输入·${mode}`);
    const gNeg = ghostCapture(900);
    await p.getByTestId('quick-ask-send').click();
    const gNegRes = await gNeg;
    await sleep(250); // 等 stub 往返
    const stillOpen = await p.getByTestId('quick-ask').isVisible().catch(() => false);
    const val = await inputValue();
    const hint = await hintVisible(2000) ? await hintText() : '';
    let extraOk = true;
    if (mode === 'blocked') {
      extraOk = await p.getByTestId('quick-ask-settings').isVisible().catch(() => false);
    }
    if (mode === 'full') extraOk = hint.includes('待发送队列已满');
    if (mode === 'error') extraOk = hint.includes('提交失败，请重试');
    rec.record(`E9f-${mode}-retained`, stillOpen && val === `保留输入·${mode}` && !gNegRes.found && extraOk,
      `open=${stillOpen} val=${JSON.stringify(val)} ghost=${gNegRes.found} hint=${JSON.stringify(hint.slice(0, 40))} extra=${extraOk}`);
    // 错误/满提示持续保留；下次输入后消失（blocked 的模型提示不因输入消失，关闭才消失）
    if (mode !== 'blocked') {
      await p.getByTestId('quick-ask-input').fill(`保留输入·${mode}二`);
      await sleep(150);
      const hintGone = !(await p.getByTestId('quick-ask-hint').isVisible().catch(() => false));
      rec.record(`E9f-${mode}-hint-cleared-on-input`, hintGone, `hintGone=${hintGone}`);
    }
    // 点过发送后焦点可能滑回网页（blocked 分支没有后续 fill）——Esc 前先把焦点放回输入框
    await p.getByTestId('quick-ask-input').click();
    await sleep(100);
    await p.keyboard.press('Escape');
    await qaHidden(2500);
    await clearSelection();
  }
  await setStub(null);

  // g) prefers-reduced-motion → 无呼出动画、无收起残影
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await scriptSelect('p-a', 3, 4);
  const entNeg = enterCapture(700);
  await pressCombo('q');
  const entNegRes = await entNeg;
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('无动画模式');
  await resetCount();
  const gNegRm = ghostCapture(900);
  await p.getByTestId('quick-ask-send').click();
  const gNegRmRes = await gNegRm;
  const goneRm = await qaHidden(2500).then(() => true).catch(() => false);
  rec.record('E9g-reduced-motion-no-animations', !entNegRes.found && (await readCount()) === 1 && goneRm && !gNegRmRes.found,
    `enter=${entNegRes.found} count=${await readCount()} gone=${goneRm} ghost=${gNegRmRes.found}`);
  await p.emulateMedia({ reducedMotion: 'no-preference' });
  await clearSelection();

  // ==================== ⑩ 键盘与提交 ====================
  // Enter 提交（成功关闭 + 桩计数）
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('回车提交');
  await resetCount();
  const gP3 = ghostCapture();
  await p.keyboard.press('Enter');
  const g3 = await gP3;
  const gone3 = await qaHidden(3000).then(() => true).catch(() => false);
  rec.record('E10a-enter-submits', (await readCount()) === 1 && g3.found && gone3, `count=${await readCount()} anim=${g3.found} gone=${gone3}`);

  // Shift+Enter 换行（不提交）
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('第一行');
  await resetCount();
  await p.keyboard.press('Shift+Enter');
  await sleep(150);
  const e10bVal = await inputValue();
  const e10bStill = await p.getByTestId('quick-ask').isVisible().catch(() => false);
  rec.record('E10b-shift-enter-newline', e10bStill && (e10bVal ?? '').includes('\n') && (await readCount()) === 0,
    `val=${JSON.stringify(e10bVal)} count=${await readCount()}`);
  await p.keyboard.press('Escape');
  await qaHidden(2500);

  // 空输入 → 发送禁用（p-tail 从未写过草稿；先滚入视野保证选区可见）
  await p.evaluate(() => { document.getElementById('p-tail').scrollIntoView({ block: 'center' }); });
  await sleep(300);
  await scriptSelect('p-tail', 0, 4);
  await pressCombo('q');
  await qaVisible();
  const e10cDisabled = await p.getByTestId('quick-ask-send').isDisabled();
  rec.record('E10c-empty-send-disabled', e10cDisabled, `disabled=${e10cDisabled}`);
  await p.keyboard.press('Escape');
  await qaHidden(2500);

  // 提交中重复 Enter 不重复调用桩（同一 tick 两次合成 Enter）
  await p.evaluate(() => { document.getElementById('p-a').scrollIntoView({ block: 'center' }); });
  await sleep(300);
  await scriptSelect('p-a', 3, 4);
  await pressCombo('q');
  await qaVisible();
  await p.getByTestId('quick-ask-input').fill('防重复');
  await resetCount();
  await p.evaluate(() => {
    const input = document.querySelector('#__pagesquire_host__').shadowRoot.querySelector('[data-testid=quick-ask-input]');
    for (let i = 0; i < 2; i++) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
    }
  });
  const gone4 = await qaHidden(3000).then(() => true).catch(() => false);
  await sleep(300);
  const cnt4 = await readCount();
  rec.record('E10d-double-enter-single-submit', gone4 && cnt4 === 1, `gone=${gone4} count=${cnt4}`);
  await clearSelection();

  // ==================== 设置页：快捷键分类 ====================
  await ctrl.getByTestId('settings-nav-shortcuts').click();
  await ctrl.getByTestId('hk-row-quickAsk').waitFor({ state: 'visible', timeout: 4000 });
  const rowText = await ctrl.getByTestId('hk-key-quickAsk').textContent();
  await ctrl.getByRole('button', { name: '禁用快捷提问快捷键' }).click();
  const disabledText = await ctrl.getByTestId('hk-key-quickAsk').textContent();
  await ctrl.getByRole('button', { name: '恢复快捷提问默认快捷键' }).click();
  const restoredText = await ctrl.getByTestId('hk-key-quickAsk').textContent();
  // 冲突检测同样覆盖新增项（录制 quickAsk 时按下已被占用的组合键）：
  // ① 面板内冲突（确定性）：Alt+N 已被「新对话」占用
  await ctrl.getByTestId('hk-key-quickAsk').click();
  await sleep(150);
  const recordingText = await ctrl.getByTestId('hk-key-quickAsk').textContent();
  await ctrl.keyboard.press('Alt+n');
  await sleep(300);
  const panelErrText = await ctrl.getByTestId('hk-err').textContent({ timeout: 1500 }).catch(() => null);
  await ctrl.keyboard.press('Escape'); // 取消录制
  // ② 浏览器级命令冲突：读取页面渲染的实际命令键位串来回放（与 chrome.commands.getAll 回执一致）；
  //  headless 下若无命令可回放则记为环境限制
  const cmdKeys = await ctrl.evaluate(() =>
    [...document.querySelectorAll('[data-testid="browser-commands"] .browser-command-row kbd')]
      .map((k) => (k.textContent ?? '').trim())
      .filter((t) => t && t !== '未设置'),
  );
  let browserErrText = null;
  let recordingText2 = null;
  if (cmdKeys.length > 0) {
    await ctrl.getByTestId('hk-key-quickAsk').click();
    await sleep(150);
    recordingText2 = await ctrl.getByTestId('hk-key-quickAsk').textContent();
    await ctrl.keyboard.press(cmdKeys[0]);
    await sleep(300);
    browserErrText = await ctrl.getByTestId('hk-err').textContent({ timeout: 1500 }).catch(() => null);
    await ctrl.keyboard.press('Escape');
  }
  rec.record('E12-options-shortcut-row', rowText === 'Alt+Q' && disabledText === '已禁用' && restoredText === 'Alt+Q'
    && !!panelErrText && panelErrText.includes('新对话')
    && (cmdKeys.length === 0 || (!!browserErrText && browserErrText.includes('浏览器级命令'))),
    `key=${rowText}->${disabledText}->${restoredText} recording=${JSON.stringify(recordingText)} panelErr=${JSON.stringify(panelErrText)} cmdKeys=${JSON.stringify(cmdKeys)} recording2=${JSON.stringify(recordingText2)} browserErr=${JSON.stringify(browserErrText)}`);

  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
