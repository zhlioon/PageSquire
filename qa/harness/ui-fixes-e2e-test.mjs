// 本轮 4 项 UI 修复专项 E2E 验收套件（ui-fixes-e2e）：
// 1. 新标签默认收起（autoExpand=false 跨标签默认收起 / 同标签刷新保持 / autoExpand=true 默认展开）
// 2. 深色背景呼吸效果可见（纯黑 #000000 宿主页 is-generating 运行态 / 无 transform / 高对比度 border-color + 多层 box-shadow / reduced-motion 关闭）
// 3. 未读红点按是否读到底部判定（场景 A 展开未在底完成 / 场景 B 收起出红点重开未到底再收起 / 场景 C 滚到底清红点 / 场景 D 展开在底完成无红点）
// 4. 滚动跟着鼠标走，不影响网页渲染（无 html/body 锁样式 / 焦点在输入框时宿主页可滚 / 聊天区可滚且边界不穿透 / 多行输入框可滚且边界不穿透 / 顶栏工具栏非滚动区不穿透 / 悬浮球上滚轮不留死区）

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import {
  ROOT,
  DIST,
  SHOTS,
  getExtId,
  openExtPage,
  makeRecorder,
  clearSessionStorage,
  clearTaskStorage,
  seedLlmProfile,
  writeSessionRecord,
} from './lib.mjs';

const rec = makeRecorder('ui-fixes-e2e');
const PROFILE = path.join(ROOT, 'qa', 'tmp', 'ui-fixes-profile');
fs.rmSync(PROFILE, { recursive: true, force: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Mock SSE LLM 服务（支持 SLOW 慢流与 FAST 即时回执） ----------
const SLOW_SEGS = 12; // 12 × 250ms ≈ 3s
const mockLlm = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let lastUser = '';
    try {
      const parsed = JSON.parse(body);
      lastUser = String((parsed.messages ?? []).filter((m) => m.role === 'user').pop()?.content ?? '');
    } catch { /* ignore */ }
    const tag = (lastUser.match(/TAG-[A-Z0-9-]+/) ?? ['TAG-DEFAULT'])[0];
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const sendChunk = (text) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    const finish = () => {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };
    if (!lastUser.includes('SLOW')) {
      sendChunk(`快速回复 ${tag}：这是一段用于验证未读红点与滚动行为的即时完成输出。`);
      finish();
      return;
    }
    let i = 0;
    let ended = false;
    const timer = setInterval(() => {
      if (ended) return;
      i++;
      if (i <= SLOW_SEGS) {
        sendChunk(`慢流输出 ${tag} 第 ${i} 段：用于验证后台流式生成与未读红点判定逻辑。\n\n`);
      } else {
        ended = true;
        clearInterval(timer);
        finish();
      }
    }, 250);
    timer.unref?.();
    res.on('close', () => {
      if (!ended) {
        ended = true;
        clearInterval(timer);
      }
    });
  });
});
await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
const mockPort = mockLlm.address().port;

// ---------- 本地测试页服务（普通长页 + 纯黑背景页） ----------
function buildLongPage(title, dark = false) {
  const paras = Array.from(
    { length: 45 },
    (_, i) => `<p style="margin:24px 0;line-height:1.8;">第 ${i + 1} 段正文：PageSquire UI 修复专项测试宿主页内容，用于验证页面滚动独立性与渲染无锁定干扰。</p>`,
  ).join('');
  const bg = dark ? '#000000' : '#ffffff';
  const fg = dark ? '#f5f5f5' : '#222222';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>html,body{margin:0;padding:0;background:${bg};color:${fg};font-family:sans-serif;}main{max-width:760px;padding:32px;}</style>
</head><body><main><h1>${title}</h1>${paras}</main></body></html>`;
}

const pageServer = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  if (req.url?.startsWith('/dark')) {
    res.end(buildLongPage('纯黑背景测试页', true));
  } else if (req.url?.startsWith('/tab-b')) {
    res.end(buildLongPage('新标签页 B', false));
  } else if (req.url?.startsWith('/tab-c')) {
    res.end(buildLongPage('新标签页 C', false));
  } else if (req.url?.startsWith('/unread')) {
    res.end(buildLongPage('未读红点专项页', false));
  } else if (req.url?.startsWith('/scroll')) {
    res.end(buildLongPage('滚动隔离专项页', false));
  } else {
    res.end(buildLongPage('标签页 A', false));
  }
});
await new Promise((r) => pageServer.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${pageServer.address().port}`;

const ctx = await chromium.launchPersistentContext(PROFILE, {
  channel: 'msedge',
  headless: true,
  viewport: { width: 1280, height: 900 },
  args: [
    `--disable-extensions-except=${DIST}`,
    `--load-extension=${DIST}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-popup-blocking',
    '--lang=zh-CN',
  ],
});

const MIRROR_KEY = '__pagesquire_ui__';

async function waitUntil(fn, timeout = 12000, step = 120) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 <= timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch { /* retry */ }
    await sleep(step);
  }
  return last;
}

async function getUiSnapshot(p) {
  return p.evaluate((key) => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    if (!root) return null;
    const panel = root.querySelector('[data-testid="ps-panel"]');
    const ball = root.querySelector('[data-testid="ps-ball"]');
    const dot = root.querySelector('[data-testid="ball-dot"]');
    const msgs = root.querySelector('[data-testid="ps-messages"]');
    let mirror = null;
    try {
      mirror = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    } catch { /* ignore */ }
    return {
      mounted: true,
      expanded: !!panel,
      collapsed: !!ball,
      generating: ball?.getAttribute('data-generating') ?? null,
      dot: !!dot,
      mirror,
      scroll: msgs
        ? {
            top: Math.round(msgs.scrollTop),
            height: Math.round(msgs.scrollHeight),
            client: Math.round(msgs.clientHeight),
            distBottom: Math.round(msgs.scrollHeight - msgs.clientHeight - msgs.scrollTop),
          }
        : null,
    };
  }, MIRROR_KEY);
}

async function waitHydrated(p, timeout = 10000) {
  return waitUntil(async () => {
    const s = await getUiSnapshot(p);
    return s && (s.expanded || s.collapsed) ? s : null;
  }, timeout);
}

async function clickShadow(p, selector) {
  const ok = await p.evaluate((sel) => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector(sel);
    if (!el) return false;
    el.click();
    return true;
  }, selector);
  if (!ok) throw new Error(`Shadow element not found: ${selector}`);
}

async function sendMessage(p, text) {
  await p.evaluate((msg) => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const ta = root?.querySelector('[data-testid="ps-composer"]');
    if (!ta) throw new Error('ps-composer not found');
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, msg);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }, text);
  await sleep(100);
  await clickShadow(p, '[data-testid="btn-send"]');
}

async function isStreamingInPanel(p) {
  return p.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return !!root?.querySelector('[data-testid="btn-stop"]');
  });
}

async function setSettings(ctrl, patch) {
  await ctrl.evaluate(async (p) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({ 'ps.settings': { ...cur, ...p } });
  }, patch);
}

async function getUiState(ctrl) {
  return ctrl.evaluate(async () => (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? null);
}

async function saveShot(page, name) {
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: false });
}

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  await sleep(600);

  await clearSessionStorage(ctrl);
  await clearTaskStorage(ctrl);
  await seedLlmProfile(ctrl, {
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'qa-ui-fixes-key',
    model: 'mock-ui-fixes',
  });
  await setSettings(ctrl, { autoExpand: false, sessionPerTab: true });

  // =========================================================================
  // 专项 1：新标签默认收起
  // =========================================================================
  const tabA = await ctx.newPage();
  await tabA.goto(`${baseUrl}/tab-a`);
  const sA0 = await waitHydrated(tabA);
  // 确保先展开标签页 A（通过点球）
  if (sA0?.collapsed) {
    await clickShadow(tabA, '[data-testid="ps-ball"]');
  }
  const sAExpanded = await waitUntil(async () => {
    const s = await getUiSnapshot(tabA);
    return s?.expanded ? s : null;
  }, 6000);
  await sleep(300);
  const uiAfterAExpand = await getUiState(ctrl);

  // 打开全新标签页 B（autoExpand=false，但全局 floatingVisible=true）
  const tabB = await ctx.newPage();
  await tabB.goto(`${baseUrl}/tab-b`);
  await waitHydrated(tabB);
  await sleep(600); // 给异步 storage 读取充分时间，确认不会晚到展开
  const sB = await getUiSnapshot(tabB);
  rec.record(
    'U1a-new-tab-collapsed-when-autoexpand-false',
    Boolean(sAExpanded?.expanded && uiAfterAExpand?.floatingVisible === true && sB?.collapsed && !sB?.expanded),
    `tabA.expanded=${sAExpanded?.expanded}, ps.ui.floatingVisible=${uiAfterAExpand?.floatingVisible}, tabB.collapsed=${sB?.collapsed}, tabB.expanded=${sB?.expanded}`,
  );

  // U1b：同标签页刷新（F5）保持当前展开/收起状态（0.4.3 起切到 tabB 不再收起 tabA；防御性兼容旧规则：未展开则先点球展开）
  await tabA.bringToFront();
  const sABeforeReload = await getUiSnapshot(tabA);
  if (!sABeforeReload?.expanded) {
    await clickShadow(tabA, '[data-testid="ps-ball"]');
    await waitUntil(async () => {
      const s = await getUiSnapshot(tabA);
      return s?.expanded ? s : null;
    }, 5000);
  }
  await tabA.reload({ waitUntil: 'domcontentloaded' });
  await waitHydrated(tabA);
  await sleep(600);
  const sAExpandedReload = await getUiSnapshot(tabA);

  await clickShadow(tabA, '[data-testid="btn-collapse"]');
  await waitUntil(async () => {
    const s = await getUiSnapshot(tabA);
    return s?.collapsed ? s : null;
  }, 5000);
  await tabA.reload({ waitUntil: 'domcontentloaded' });
  await waitHydrated(tabA);
  await sleep(600);
  const sACollapsedReload = await getUiSnapshot(tabA);
  rec.record(
    'U1b-same-tab-reload-preserves-state',
    Boolean(
      sAExpandedReload?.expanded &&
      !sAExpandedReload?.collapsed &&
      sACollapsedReload?.collapsed &&
      !sACollapsedReload?.expanded,
    ),
    `expandedReload=${sAExpandedReload?.expanded}, collapsedReload=${sACollapsedReload?.collapsed}`,
  );

  // U1c：autoExpand=true 时，新开标签页默认展开
  await setSettings(ctrl, { autoExpand: true });
  const tabC = await ctx.newPage();
  await tabC.goto(`${baseUrl}/tab-c`);
  const sC = await waitUntil(async () => {
    const s = await getUiSnapshot(tabC);
    return s?.expanded ? s : null;
  }, 8000);
  rec.record(
    'U1c-new-tab-expanded-when-autoexpand-true',
    Boolean(sC?.expanded && !sC?.collapsed),
    `tabC.expanded=${sC?.expanded}, tabC.collapsed=${sC?.collapsed}`,
  );

  await setSettings(ctrl, { autoExpand: false });
  await tabA.close();
  await tabB.close();
  await tabC.close();

  // =========================================================================
  // 专项 2：深色背景呼吸效果可见
  // =========================================================================
  const darkPage = await ctx.newPage();
  await darkPage.goto(`${baseUrl}/dark`);
  await waitHydrated(darkPage);
  await clickShadow(darkPage, '[data-testid="ps-ball"]');
  await waitUntil(async () => (await getUiSnapshot(darkPage))?.expanded, 5000);

  // 发起 SLOW 流后立即收起，触发悬浮球 is-generating + data-generating="1"
  await sendMessage(darkPage, 'SLOW TAG-DARK-GLOW 测试深色背景呼吸光晕');
  await waitUntil(() => isStreamingInPanel(darkPage), 5000);
  await clickShadow(darkPage, '[data-testid="btn-collapse"]');
  const sDarkGen = await waitUntil(async () => {
    const s = await getUiSnapshot(darkPage);
    return s?.collapsed && s.generating === '1' ? s : null;
  }, 5000);
  await sleep(400); // 让 ps-arrive 0.2s 结束，稳定处于 ps-ball-glow 运行期

  const glowCheck = await darkPage.evaluate(() => {
    const host = document.getElementById('__pagesquire_host__');
    const root = host?.shadowRoot;
    const ball = root?.querySelector('[data-testid="ps-ball"]');
    if (!root || !ball) return null;
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const cs = getComputedStyle(ball);
    const anims = ball.getAnimations().map((a) => ({
      name: a.animationName ?? null,
      playState: a.playState,
    }));

    // 解析 ShadowRoot 内 style 标签中的 @keyframes ps-ball-glow 规则
    let keyframeFound = false;
    let kf0Border = '';
    let kf50Border = '';
    let kf50Shadow = '';
    let kfHasTransform = false;
    for (const sheet of Array.from(root.styleSheets)) {
      let rules;
      try {
        rules = Array.from(sheet.cssRules);
      } catch {
        continue;
      }
      for (const r of rules) {
        if (r.type === CSSRule.KEYFRAMES_RULE && r.name === 'ps-ball-glow') {
          keyframeFound = true;
          for (const kf of Array.from(r.cssRules)) {
            if (kf.style.transform) kfHasTransform = true;
            if (kf.keyText.includes('0%')) kf0Border = kf.style.borderColor || '';
            if (kf.keyText.includes('50%')) {
              kf50Border = kf.style.borderColor || '';
              kf50Shadow = kf.style.boxShadow || '';
            }
          }
        }
      }
    }

    // 统计 50% 关键帧中 box-shadow 层数（顶层逗号分隔，括号内逗号不算）
    function countLayers(str) {
      if (!str) return 0;
      let depth = 0;
      let count = 1;
      for (const ch of str) {
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (ch === ',' && depth === 0) count++;
      }
      return count;
    }

    return {
      bodyBg,
      hasClass: ball.classList.contains('is-generating'),
      dataGenerating: ball.getAttribute('data-generating'),
      animationName: cs.animationName,
      animationPlayState: cs.animationPlayState,
      transform: cs.transform,
      anims,
      keyframeFound,
      kfHasTransform,
      kf0Border,
      kf50Border,
      kf50Shadow,
      kf50ShadowLayers: countLayers(kf50Shadow),
      kf50HasInset: kf50Shadow.includes('inset'),
      kf50HasHighContrastMix: kf50Border.includes('color-mix') && kf50Shadow.includes('color-mix'),
    };
  });

  await saveShot(darkPage, 'ui-fixes-02-dark-bg-glow.png');

  const glowRunning = Boolean(
    glowCheck &&
    glowCheck.bodyBg === 'rgb(0, 0, 0)' &&
    glowCheck.hasClass &&
    glowCheck.dataGenerating === '1' &&
    glowCheck.animationName.includes('ps-ball-glow') &&
    glowCheck.anims.some((a) => a.name === 'ps-ball-glow' && a.playState === 'running') &&
    glowCheck.transform === 'none' &&
    glowCheck.keyframeFound &&
    !glowCheck.kfHasTransform &&
    Boolean(glowCheck.kf50Border) &&
    glowCheck.kf50ShadowLayers >= 4 &&
    glowCheck.kf50HasInset &&
    glowCheck.kf50HasHighContrastMix,
  );
  rec.record(
    'U2a-dark-bg-breathing-glow-visible-and-no-transform',
    glowRunning,
    JSON.stringify({
      bodyBg: glowCheck?.bodyBg,
      dataGenerating: glowCheck?.dataGenerating,
      animName: glowCheck?.animationName,
      anims: glowCheck?.anims,
      transform: glowCheck?.transform,
      kf50Border: glowCheck?.kf50Border,
      kf50ShadowLayers: glowCheck?.kf50ShadowLayers,
      kf50HasInset: glowCheck?.kf50HasInset,
      kfHasTransform: glowCheck?.kfHasTransform,
    }),
  );

  // U2b：prefers-reduced-motion: reduce 下关闭动画
  await darkPage.emulateMedia({ reducedMotion: 'reduce' });
  await sleep(150);
  const reducedCheck = await darkPage.evaluate(() => {
    const ball = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-ball"]');
    if (!ball) return null;
    const cs = getComputedStyle(ball);
    return {
      dataGenerating: ball.getAttribute('data-generating'),
      animationName: cs.animationName,
      runningGlowAnims: ball.getAnimations().filter((a) => a.animationName === 'ps-ball-glow' && a.playState === 'running').length,
    };
  });
  rec.record(
    'U2b-reduced-motion-disables-animation',
    Boolean(reducedCheck && reducedCheck.animationName === 'none' && reducedCheck.runningGlowAnims === 0),
    JSON.stringify(reducedCheck),
  );

  // 等待深色页流结束并关闭，避免污染后续用例
  await darkPage.emulateMedia({ reducedMotion: 'no-preference' });
  await waitUntil(async () => {
    const s = await getUiSnapshot(darkPage);
    return s && s.generating !== '1';
  }, 10000);
  await darkPage.close();

  // =========================================================================
  // 专项 3：未读红点按是否读到底部判定（场景 A / B / C / D）
  // =========================================================================
  await clearSessionStorage(ctrl);
  await clearTaskStorage(ctrl);

  // 播种一条超长历史会话，确保 .messages 远超一屏可向上滚动
  const unreadPageUrl = `${baseUrl}/unread`;
  const longMsgs = [];
  for (let i = 1; i <= 14; i++) {
    longMsgs.push({
      id: `u-${i}`,
      role: 'user',
      content: `历史提问 ${i}：请展开说明第 ${i} 个主题的关键细节与上下文。`,
      ts: Date.now() - (30 - i * 2) * 1000,
    });
    longMsgs.push({
      id: `a-${i}`,
      role: 'assistant',
      content: `历史回答 ${i}：${'这是一段足够长的历史回复文本，用来撑开消息列表产生可靠的滚动高度。'.repeat(5)}`,
      ts: Date.now() - (29 - i * 2) * 1000,
    });
  }
  const longSid = 'qa-unread-long-session';
  await writeSessionRecord(ctrl, {
    id: longSid,
    title: '未读红点长对话',
    createdAt: Date.now() - 60000,
    updatedAt: Date.now() - 1000,
    messages: longMsgs,
  });

  // 关闭按页自动开新对话以确保打开页面直接进入长会话
  await setSettings(ctrl, { autoExpand: false, sessionPerTab: false });
  await ctrl.evaluate(async (sid) => {
    await chrome.storage.local.set({ 'ps.activeSessionId': sid });
  }, longSid);

  const unreadPage = await ctx.newPage();
  await unreadPage.goto(unreadPageUrl);
  await waitHydrated(unreadPage);
  await clickShadow(unreadPage, '[data-testid="ps-ball"]');
  const unreadReady = await waitUntil(async () => {
    const s = await getUiSnapshot(unreadPage);
    return s?.expanded && (s.scroll?.height ?? 0) > (s.scroll?.client ?? 0) + 300 ? s : null;
  }, 8000);
  if (!unreadReady) throw new Error('unreadPage long session did not become scrollable');

  // --- 场景 A：展开但未在底部时完成 → 收起面板 → 悬浮球仍显示小红点 ---
  await sendMessage(unreadPage, 'SLOW TAG-UNREAD-A 场景A展开未在底部完成');
  await waitUntil(() => isStreamingInPanel(unreadPage), 5000);
  await sleep(300); // 让首段流稳定后通过真实滚轮上滚离底
  const uMsgPt = await unreadPage.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await unreadPage.mouse.move(uMsgPt.x, uMsgPt.y);
  await unreadPage.mouse.wheel(0, -1200);
  await sleep(250);
  const sAMid = await getUiSnapshot(unreadPage);
  // 保持面板展开且停留在顶部，等待流式生成彻底完成
  await waitUntil(async () => !(await isStreamingInPanel(unreadPage)), 12000);
  await sleep(350);
  const sADoneExpanded = await getUiSnapshot(unreadPage);
  // 收起面板 → 悬浮球应显示小红点
  await clickShadow(unreadPage, '[data-testid="btn-collapse"]');
  const sACollapsed = await waitUntil(async () => {
    const s = await getUiSnapshot(unreadPage);
    return s?.collapsed ? s : null;
  }, 5000);
  await saveShot(unreadPage, 'ui-fixes-03a-unread-away-from-bottom.png');
  rec.record(
    'U3A-expanded-away-from-bottom-completes-shows-dot',
    Boolean(
      (sAMid?.scroll?.distBottom ?? 0) > 200 &&
      sADoneExpanded?.expanded &&
      (sADoneExpanded?.scroll?.distBottom ?? 0) > 200 &&
      sACollapsed?.collapsed &&
      sACollapsed?.dot === true &&
      sACollapsed?.mirror?.unread === true,
    ),
    `midDistBottom=${sAMid?.scroll?.distBottom}, doneDistBottom=${sADoneExpanded?.scroll?.distBottom}, collapsedDot=${sACollapsed?.dot}, mirrorUnread=${sACollapsed?.mirror?.unread}`,
  );

  // 先把场景 A 的红点通过滚到底清除，保证场景 B 从干净状态开始
  await clickShadow(unreadPage, '[data-testid="ps-ball"]');
  await waitUntil(async () => (await getUiSnapshot(unreadPage))?.expanded, 5000);
  await unreadPage.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]');
    if (el) {
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event('scroll'));
    }
  });
  await sleep(250);

  // --- 场景 B：收起态出红点 → 点开恢复到上方未读到底即收起 → 红点依然存在 ---
  await sendMessage(unreadPage, 'SLOW TAG-UNREAD-B 场景B收起态完成且记忆在顶部');
  await waitUntil(() => isStreamingInPanel(unreadPage), 5000);
  await sleep(300);
  // 流式期间先上滚到顶部，再收起面板（U5b 记住顶部位置）
  await unreadPage.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]');
    if (el) {
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    }
  });
  await sleep(200);
  await clickShadow(unreadPage, '[data-testid="btn-collapse"]');
  // 等待在收起态完成并出现红点
  const sBCollapsedDot = await waitUntil(async () => {
    const s = await getUiSnapshot(unreadPage);
    return s?.collapsed && s.generating !== '1' && s.dot === true ? s : null;
  }, 12000);

  // 点开面板 → 恢复在上方历史位置（不滚到底）
  await clickShadow(unreadPage, '[data-testid="ps-ball"]');
  await waitUntil(async () => (await getUiSnapshot(unreadPage))?.expanded, 5000);
  await sleep(350);
  const sBReopened = await getUiSnapshot(unreadPage);
  // 未滚到底直接收起 → 红点依然存在
  await clickShadow(unreadPage, '[data-testid="btn-collapse"]');
  const sBRecollapsed = await waitUntil(async () => {
    const s = await getUiSnapshot(unreadPage);
    return s?.collapsed ? s : null;
  }, 5000);
  rec.record(
    'U3B-collapsed-dot-reopen-not-bottom-recollapse-keeps-dot',
    Boolean(
      sBCollapsedDot?.dot === true &&
      sBReopened?.expanded &&
      (sBReopened?.scroll?.distBottom ?? 0) > 200 &&
      sBRecollapsed?.collapsed &&
      sBRecollapsed?.dot === true &&
      sBRecollapsed?.mirror?.unread === true,
    ),
    `initialDot=${sBCollapsedDot?.dot}, reopenedDistBottom=${sBReopened?.scroll?.distBottom}, recollapsedDot=${sBRecollapsed?.dot}, mirrorUnread=${sBRecollapsed?.mirror?.unread}`,
  );

  // --- 场景 C：再次点开并滚到底部看到最新输出 → 收起面板 → 红点消失 ---
  await clickShadow(unreadPage, '[data-testid="ps-ball"]');
  await waitUntil(async () => (await getUiSnapshot(unreadPage))?.expanded, 5000);
  await sleep(250);
  await unreadPage.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]');
    if (!el) throw new Error('ps-messages missing');
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event('scroll'));
  });
  await sleep(300);
  const sCAtBottom = await getUiSnapshot(unreadPage);
  await clickShadow(unreadPage, '[data-testid="btn-collapse"]');
  const sCCollapsed = await waitUntil(async () => {
    const s = await getUiSnapshot(unreadPage);
    return s?.collapsed ? s : null;
  }, 5000);
  rec.record(
    'U3C-scroll-to-bottom-clears-dot',
    Boolean(
      (sCAtBottom?.scroll?.distBottom ?? 999) <= 48 &&
      sCAtBottom?.mirror?.unread === false &&
      sCCollapsed?.collapsed &&
      sCCollapsed?.dot === false &&
      sCCollapsed?.mirror?.unread === false,
    ),
    `atBottomDist=${sCAtBottom?.scroll?.distBottom}, openUnread=${sCAtBottom?.mirror?.unread}, collapsedDot=${sCCollapsed?.dot}, collapsedUnread=${sCCollapsed?.mirror?.unread}`,
  );

  // --- 场景 D：展开且停留在底部时生成完成 → 收起面板 → 无红点 ---
  await clickShadow(unreadPage, '[data-testid="ps-ball"]');
  await waitUntil(async () => (await getUiSnapshot(unreadPage))?.expanded, 5000);
  await unreadPage.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]');
    if (el) {
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event('scroll'));
    }
  });
  await sleep(200);
  await sendMessage(unreadPage, 'SLOW TAG-UNREAD-D 场景D在底部直接完成');
  await waitUntil(() => isStreamingInPanel(unreadPage), 5000);
  await waitUntil(async () => !(await isStreamingInPanel(unreadPage)), 12000);
  await sleep(300);
  const sDDoneOpen = await getUiSnapshot(unreadPage);
  await clickShadow(unreadPage, '[data-testid="btn-collapse"]');
  const sDCollapsed = await waitUntil(async () => {
    const s = await getUiSnapshot(unreadPage);
    return s?.collapsed ? s : null;
  }, 5000);
  rec.record(
    'U3D-expanded-at-bottom-completes-no-dot',
    Boolean(
      (sDDoneOpen?.scroll?.distBottom ?? 999) <= 48 &&
      sDCollapsed?.collapsed &&
      sDCollapsed?.dot === false &&
      sDCollapsed?.mirror?.unread === false,
    ),
    `doneDistBottom=${sDDoneOpen?.scroll?.distBottom}, collapsedDot=${sDCollapsed?.dot}, mirrorUnread=${sDCollapsed?.mirror?.unread}`,
  );

  await unreadPage.close();

  // =========================================================================
  // 专项 4：滚动跟着鼠标走，不影响网页渲染
  // =========================================================================
  const scrollPage = await ctx.newPage();
  await scrollPage.goto(`${baseUrl}/scroll`);
  await waitHydrated(scrollPage);
  // 先把宿主页滚到中间，便于同时测向上/向下滚轮是否被误带偏
  await scrollPage.evaluate(() => window.scrollTo(0, 400));
  await sleep(150);

  // 展开面板
  await clickShadow(scrollPage, '[data-testid="ps-ball"]');
  await waitUntil(async () => {
    const s = await getUiSnapshot(scrollPage);
    return s?.expanded && (s.scroll?.height ?? 0) > (s.scroll?.client ?? 0) + 300 ? s : null;
  }, 8000);
  await sleep(250);

  // U4a：宿主页 html/body 未被注入锁定样式
  const hostStyles = await scrollPage.evaluate(() => {
    const html = document.documentElement;
    const body = document.body;
    const hcs = getComputedStyle(html);
    const bcs = getComputedStyle(body);
    return {
      htmlInlineOverflow: html.style.overflow,
      htmlInlineGutter: html.style.scrollbarGutter,
      bodyInlinePosition: body.style.position,
      bodyInlineOverflow: body.style.overflow,
      bodyInlineTop: body.style.top,
      htmlComputedOverflowY: hcs.overflowY,
      bodyComputedPosition: bcs.position,
      bodyComputedOverflowY: bcs.overflowY,
      scrollY: Math.round(window.scrollY),
    };
  });
  rec.record(
    'U4a-host-page-not-locked-when-panel-expanded',
    Boolean(
      hostStyles.htmlInlineOverflow === '' &&
      hostStyles.htmlInlineGutter === '' &&
      hostStyles.bodyInlinePosition === '' &&
      hostStyles.bodyInlineOverflow === '' &&
      hostStyles.bodyInlineTop === '' &&
      hostStyles.bodyComputedPosition !== 'fixed' &&
      hostStyles.htmlComputedOverflowY !== 'hidden' &&
      hostStyles.bodyComputedOverflowY !== 'hidden' &&
      hostStyles.scrollY === 400,
    ),
    JSON.stringify(hostStyles),
  );

  // U4b：焦点留在书童输入框内时，鼠标移到宿主页区域滚轮 → 宿主页正常滚动
  const focusOk = await scrollPage.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const ta = root?.querySelector('[data-testid="ps-composer"]');
    if (!ta) return false;
    ta.focus();
    return root.activeElement === ta;
  });
  const hostYBefore = await scrollPage.evaluate(() => Math.round(window.scrollY));
  // 面板在右侧（宽约 430px），x=200, y=350 明确在宿主页区域
  await scrollPage.mouse.move(200, 350);
  await scrollPage.mouse.wheel(0, 320);
  await sleep(250);
  const hostYAfterDown = await scrollPage.evaluate(() => Math.round(window.scrollY));
  await scrollPage.mouse.wheel(0, -180);
  await sleep(250);
  const hostYAfterUp = await scrollPage.evaluate(() => Math.round(window.scrollY));
  const stillFocused = await scrollPage.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return root?.activeElement === root?.querySelector('[data-testid="ps-composer"]');
  });
  rec.record(
    'U4b-host-scrolls-under-cursor-even-when-composer-focused',
    Boolean(focusOk && stillFocused && hostYAfterDown > hostYBefore + 100 && hostYAfterUp < hostYAfterDown - 50),
    `focusOk=${focusOk}, stillFocused=${stillFocused}, y: ${hostYBefore} -> ${hostYAfterDown} -> ${hostYAfterUp}`,
  );

  // U4c：鼠标移到书童聊天区滚轮 → 聊天区滚动且不带动宿主页；滚到顶/底后继续滚 → 不穿透带动宿主页
  const msgRect = await scrollPage.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  // 先把聊天区放在中间位置，宿主页在当前位置
  await scrollPage.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]');
    if (el) el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2);
  });
  await sleep(150);
  const cHost0 = await scrollPage.evaluate(() => Math.round(window.scrollY));
  const cMsg0 = await scrollPage.evaluate(() =>
    Math.round(document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]')?.scrollTop ?? 0),
  );
  await scrollPage.mouse.move(msgRect.x, msgRect.y);
  await scrollPage.mouse.wheel(0, -240);
  await sleep(200);
  const cMsgAfterUp = await scrollPage.evaluate(() =>
    Math.round(document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]')?.scrollTop ?? 0),
  );
  const cHostAfterMid = await scrollPage.evaluate(() => Math.round(window.scrollY));

  // 滚到聊天区最顶部后再继续向上猛滚 → 不穿透宿主页
  await scrollPage.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]');
    if (el) el.scrollTop = 0;
  });
  await sleep(100);
  await scrollPage.mouse.wheel(0, -500);
  await scrollPage.mouse.wheel(0, -500);
  await sleep(200);
  const cHostAfterTopOver = await scrollPage.evaluate(() => Math.round(window.scrollY));

  // 滚到聊天区最底部后再继续向下猛滚 → 不穿透宿主页
  await scrollPage.evaluate(() => {
    const el = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-messages"]');
    if (el) el.scrollTop = el.scrollHeight;
  });
  await sleep(100);
  await scrollPage.mouse.wheel(0, 500);
  await scrollPage.mouse.wheel(0, 500);
  await sleep(200);
  const cHostAfterBotOver = await scrollPage.evaluate(() => Math.round(window.scrollY));

  rec.record(
    'U4c-messages-scrolls-independently-and-no-chain-at-bounds',
    Boolean(
      cMsgAfterUp < cMsg0 - 50 &&
      cHostAfterMid === cHost0 &&
      cHostAfterTopOver === cHost0 &&
      cHostAfterBotOver === cHost0,
    ),
    `msgTop: ${cMsg0}->${cMsgAfterUp}, hostY: base=${cHost0}, mid=${cHostAfterMid}, topOver=${cHostAfterTopOver}, botOver=${cHostAfterBotOver}`,
  );

  // U4d：鼠标移到书童多行输入框滚轮 → 输入框内部滚动且不穿透（含顶/底边界）
  const taSetup = await scrollPage.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const ta = root?.querySelector('[data-testid="ps-composer"]');
    if (!ta) return null;
    const lines = Array.from({ length: 24 }, (_, i) => `多行输入框滚动测试第 ${i + 1} 行内容`).join('\n');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, lines);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  });
  await sleep(200);
  const taInfo = await scrollPage.evaluate(() => {
    const ta = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-composer"]');
    if (!ta) return null;
    ta.scrollTop = 0;
    const r = ta.getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      scrollH: Math.round(ta.scrollHeight),
      clientH: Math.round(ta.clientHeight),
      overflowY: getComputedStyle(ta).overflowY,
    };
  });
  const dHost0 = await scrollPage.evaluate(() => Math.round(window.scrollY));
  await scrollPage.mouse.move(taInfo.x, taInfo.y);
  // 先向下滚输入框
  await scrollPage.mouse.wheel(0, 180);
  await sleep(200);
  const taTopAfterDown = await scrollPage.evaluate(() =>
    Math.round(document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-composer"]')?.scrollTop ?? 0),
  );
  const dHostAfterDown = await scrollPage.evaluate(() => Math.round(window.scrollY));
  // 滚到输入框底后再向下猛滚 → 不穿透宿主页
  await scrollPage.evaluate(() => {
    const ta = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-composer"]');
    if (ta) ta.scrollTop = ta.scrollHeight;
  });
  await sleep(100);
  await scrollPage.mouse.wheel(0, 400);
  await sleep(200);
  const dHostAfterBotOver = await scrollPage.evaluate(() => Math.round(window.scrollY));
  // 滚到输入框顶后再向上猛滚 → 不穿透宿主页
  await scrollPage.evaluate(() => {
    const ta = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-composer"]');
    if (ta) ta.scrollTop = 0;
  });
  await sleep(100);
  await scrollPage.mouse.wheel(0, -400);
  await sleep(200);
  const dHostAfterTopOver = await scrollPage.evaluate(() => Math.round(window.scrollY));

  rec.record(
    'U4d-multiline-composer-scrolls-internally-and-no-chain',
    Boolean(
      taSetup &&
      taInfo &&
      taInfo.scrollH > taInfo.clientH + 50 &&
      taTopAfterDown > 40 &&
      dHostAfterDown === dHost0 &&
      dHostAfterBotOver === dHost0 &&
      dHostAfterTopOver === dHost0,
    ),
    `ta(sH=${taInfo?.scrollH},cH=${taInfo?.clientH},ov=${taInfo?.overflowY},top=${taTopAfterDown}), hostY: base=${dHost0}, down=${dHostAfterDown}, botOver=${dHostAfterBotOver}, topOver=${dHostAfterTopOver}`,
  );

  // U4e：鼠标停在书童顶栏/工具栏等非滚动区滚轮 → 不穿透带动宿主页
  const nonScrollRects = await scrollPage.evaluate(() => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const head = root?.querySelector('[data-testid="ps-header"]');
    const bar = root?.querySelector('.composer-actions');
    const pt = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    return { head: pt(head), bar: pt(bar) };
  });
  const eHost0 = await scrollPage.evaluate(() => Math.round(window.scrollY));
  await scrollPage.mouse.move(nonScrollRects.head.x, nonScrollRects.head.y);
  await scrollPage.mouse.wheel(0, 350);
  await scrollPage.mouse.wheel(0, -350);
  await sleep(200);
  const eHostAfterHead = await scrollPage.evaluate(() => Math.round(window.scrollY));

  await scrollPage.mouse.move(nonScrollRects.bar.x, nonScrollRects.bar.y);
  await scrollPage.mouse.wheel(0, 350);
  await scrollPage.mouse.wheel(0, -350);
  await sleep(200);
  const eHostAfterBar = await scrollPage.evaluate(() => Math.round(window.scrollY));

  rec.record(
    'U4e-non-scrollable-header-and-toolbar-do-not-chain',
    Boolean(nonScrollRects.head && nonScrollRects.bar && eHostAfterHead === eHost0 && eHostAfterBar === eHost0),
    `hostY: base=${eHost0}, afterHead=${eHostAfterHead}, afterBar=${eHostAfterBar}`,
  );

  // U4f（补充）：收起为悬浮球时，鼠标在悬浮球上滚轮不阻挡宿主页滚动（无滚轮死区）
  await clickShadow(scrollPage, '[data-testid="btn-collapse"]');
  await waitUntil(async () => (await getUiSnapshot(scrollPage))?.collapsed, 5000);
  const ballPt = await scrollPage.evaluate(() => {
    const b = document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector('[data-testid="ps-ball"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const fHost0 = await scrollPage.evaluate(() => Math.round(window.scrollY));
  await scrollPage.mouse.move(ballPt.x, ballPt.y);
  await scrollPage.mouse.wheel(0, 260);
  await sleep(200);
  const fHostAfter = await scrollPage.evaluate(() => Math.round(window.scrollY));
  rec.record(
    'U4f-collapsed-ball-wheel-passes-through-to-host',
    Boolean(ballPt && fHostAfter > fHost0 + 80),
    `hostY: ${fHost0} -> ${fHostAfter}`,
  );

  await scrollPage.close();
} catch (err) {
  console.error('FATAL:', err);
  rec.record('fatal-exception', false, String(err?.stack || err));
} finally {
  await ctx.close().catch(() => {});
  mockLlm.close();
  pageServer.close();
  fs.rmSync(PROFILE, { recursive: true, force: true });
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
