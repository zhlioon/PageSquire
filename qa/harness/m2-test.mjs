// M2 真机验收：浮窗呼出/收起、邮戳问答、流式输出、多会话、跨页对比、样式隔离、持久化恢复
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const rec = L.makeRecorder('m2');

// 1) 启动测试页服务
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], {
  stdio: 'ignore',
});
await new Promise((r) => setTimeout(r, 1200));

const ctx = await L.launchEdge();
try {
/** 阶段三适配：btn-history/btn-settings/btn-tasks 已收进 ⋯ 菜单（语义不变，先开菜单再点） */
const openMenuAnd = async (page, testid) => {
  if ((await page.getByTestId('ps-menu').count()) === 0) {
    await page.getByTestId('btn-menu').click();
    await page.getByTestId('ps-menu').waitFor({ timeout: 4000 });
  }
  await page.getByTestId(testid).click();
};

  const extId = await L.getExtId(ctx);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));

  // 控制页：用扩展页上下文向目标 tab 发 ui.show（等效 popup 路径）
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  // 清空历史会话：共享 profile 的遗留会话会干扰后续「切回本轮会话」定位
  // （会话标题随最后提问页变化、preview 被后轮覆盖，文本匹配不可靠；清场后 last() 即本轮 A 会话）
  await L.clearSessionStorage(ctrl);
  // 确保测试模型生效（资源包切换时无需重跑 m1）
  await ctrl.evaluate(async (model) => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    if (stored && stored.llmModel !== model) {
      stored.llmModel = model;
      await chrome.storage.local.set({ 'ps.settings': stored });
    }
  }, L.readLlmModel());
  // content script 在 document_idle 注入，先等宿主挂载
  const waitHost = async () => {
    for (let i = 0; i < 24; i++) {
      const ok = await page
        .evaluate(() => !!document.getElementById('__pagesquire_host__'))
        .catch(() => false);
      if (ok) return true;
      await page.waitForTimeout(250);
    }
    return false;
  };
  const showFloating = async () => {
    if (!(await waitHost())) throw new Error('content script host 未出现');
    await ctrl.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8787/*' });
      const t = tabs.find((x) => x.url === url);
      if (t) await chrome.tabs.sendMessage(t.id, { type: 'ui.show' });
    }, page.url());
  };

  // ---- A 页：邮戳问答 + 流式 ----
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForLoadState('domcontentloaded');
  await showFloating();
  await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await L.shot(page, 'm2-01-floating-open.png');
  rec.record('float-open', true);

  // Shadow DOM 隔离：宿主 shadow root 存在、面板字体为 UI 字体（页面正文是 serif）
  const iso = await page.evaluate(() => {
    const host = document.getElementById('__pagesquire_host__');
    const panel = host?.shadowRoot?.querySelector('.panel');
    if (!panel) return { shadow: false };
    const font = getComputedStyle(panel).fontFamily;
    return { shadow: !!host.shadowRoot, font };
  });
  rec.record('shadow-dom-isolation', iso.shadow && /sans-serif/i.test(String(iso.font)), JSON.stringify(iso));

  // 收起 → 呼出
  await page.getByTestId('btn-collapse').click();
  const hidden = (await page.getByTestId('ps-panel').count()) === 0;
  await showFloating();
  await page.getByTestId('ps-panel').waitFor({ timeout: 3000 });
  rec.record('collapse-expand', hidden, `hidden=${hidden}`);

  // 键盘快捷键：CDP 无法合成浏览器级快捷键，改为验证命令已注册且绑定 Alt+Shift+Q
  const cmdInfo = await ctrl.evaluate(
    () =>
      new Promise((resolve) => {
        chrome.commands.getAll((cmds) =>
          resolve(
            (cmds ?? []).map((c) => ({ name: c.name, shortcut: c.shortcut, desc: c.description })),
          ),
        );
      }),
  );
  const toggleCmd = (cmdInfo || []).find((c) => c.name === 'toggle-squire');
  rec.record(
    'keyboard-shortcut-registered',
    !!toggleCmd && toggleCmd.shortcut.includes('Alt') && toggleCmd.shortcut.includes('Shift'),
    JSON.stringify(toggleCmd),
  );

  // 提问（事实仅在页面正文中：QBIT-777 / PSQ-A-2026；同时要求较长回答以便观察流式增量）
  await page.getByTestId('btn-send').waitFor({ timeout: 3000 }).catch(() => {});
  const input = page.locator('[data-testid=ps-composer]');
  await input.fill('这篇文章提到的原型机代号和审稿编号分别是什么？然后用大约200字概括文章主要内容。');
  await page.getByTestId('btn-send').click();

  // 流式采样：气泡文本长度应递增（200ms 间隔）
  const lens = [];
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const len = await page
      .locator('article.answer .answer-content')
      .last()
      .evaluate((el) => el.textContent?.length ?? 0)
      .catch(() => 0);
    lens.push(len);
    // A3 流式标记=.generating（完成即卸载）；len>4 排除「思考中…」占位
    const generating = await page.locator('article.answer').last().locator('.generating').count();
    if (len > 4 && generating === 0) break;
    await page.waitForTimeout(200);
  }
  const grew = lens.filter((v, i) => i > 0 && v > lens[i - 1]).length;
  const answerA = await page.locator('article.answer .answer-content').last().textContent().catch(() => '');
  rec.record('stamp-answer', /QBIT-777/.test(answerA ?? '') && /PSQ-A-2026/.test(answerA ?? ''), (answerA ?? '').slice(0, 120));
  rec.record('streaming', grew >= 3, `increments=${grew}, samples=${lens.filter(Boolean).length}, lastLen=${lens.at(-1)}`);
  await L.shot(page, 'm2-02-answer-a.png');

  // ---- B 页：同会话跨页对比 ----
  await page.goto('http://127.0.0.1:8787/b.html');
  await page.waitForLoadState('domcontentloaded');
  await waitHost(); // 等 content script 重新挂载
  // autoExpand=true（M1 测试已写入设置）→ 浮窗应自动呼出
  const autoShown = (await page.getByTestId('ps-panel').count()) === 1;
  if (!autoShown) await showFloating();
  await page.getByTestId('ps-panel').waitFor({ timeout: 4000 });
  rec.record('auto-expand-on-navigate', autoShown);

  // 历史完整恢复：A 轮消息仍在
  const restored = await page.locator('.question-wrap .question').count();
  await page.locator('[data-testid=ps-composer]').fill('对比当前页面与你之前看过的上一个页面：两者主题分别是什么？各用一句话。');
  await page.getByTestId('btn-send').click();
  const deadline2 = Date.now() + 90000;
  while (Date.now() < deadline2) {
    const len = await page.locator('article.answer .answer-content').last().evaluate((el) => el.textContent?.length ?? 0).catch(() => 0);
    const generating = await page.locator('article.answer').last().locator('.generating').count();
    if (len > 4 && generating === 0) break;
    await page.waitForTimeout(400);
  }
  const answerB = (await page.locator('article.answer .answer-content').last().textContent()) ?? '';
  rec.record('history-restored', restored >= 1, `userMsgs=${restored}`);
  rec.record('cross-page-compare', /量子/.test(answerB) && /面包|烘焙|酵母/.test(answerB), answerB.slice(0, 150));
  await L.shot(page, 'm2-03-answer-compare.png');

  // ---- 多会话：新建/切换/删除 ----
  await page.getByTestId('btn-new-chat').click();
  await page.waitForTimeout(500);
  const emptyShown = await page.locator('.empty').count();
  await page.getByTestId('btn-history').click();
  await page.getByTestId('ps-history-layer').waitFor({ timeout: 3000 });
  const items = await page.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]').count();
  await L.shot(page, 'm2-04-sessions-drawer.png');
  rec.record('new-session', emptyShown === 1, `emptyHint=${emptyShown}, drawerItems=${items}`);

  // 切回本轮 A 会话（开跑已清场：倒序列表 last()=最早创建的 A 会话；当前空会话在最前）
  await page.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]').last().click();
  await page.waitForTimeout(600);
  const backMsgs = await page.locator('.question-wrap .question').count();
  rec.record('switch-session', backMsgs >= 1, `msgsAfterSwitch=${backMsgs}`);

  // 删除空会话（当前 active 的空会话）—— .del 仅 hover 可见，先悬停
  await page.getByTestId('btn-history').click();
  await page.getByTestId('ps-history-layer').waitFor({ timeout: 3000 });
  await page.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]').first().hover();
  await page.locator('[data-testid="ps-history-layer"] .history-del').first().click();
  await page.getByTestId('ask-confirm-overlay').waitFor({ timeout: 3000 });
  await page.getByTestId('ask-confirm-ok').click();
  await page.waitForTimeout(500);
  const itemsAfter = await page.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]').count().catch(() => 0);
  rec.record('delete-session', itemsAfter === Math.max(0, items - 1), `before=${items}, after=${itemsAfter}`);
  await L.shot(page, 'm2-05-after-delete.png');

  // ---- 刷新页面：存储完整恢复 ----
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await waitHost();
  if ((await page.getByTestId('ps-panel').count()) === 0) await showFloating();
  await page.getByTestId('ps-panel').waitFor({ timeout: 4000 });
  const restoredMsgs =
    (await page.locator('.question-wrap').count()) + (await page.locator('article.answer').count());
  rec.record('persist-after-reload', restoredMsgs >= 3, `msgs=${restoredMsgs}`);
  await L.shot(page, 'm2-06-after-reload.png');

  // ---- 普通网站（非 host_permissions 域）召唤浮窗：验证 popup 修复 ----
  await page.goto('https://example.com/');
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(1500);
  const hostNormal = await page
    .evaluate(() => !!document.getElementById('__pagesquire_host__'))
    .catch(() => false);
  if (hostNormal) {
    // 用 tabs API（无 URL 过滤，与修复后的 popup 同路径）召唤
    await ctrl.evaluate(async () => {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs[0]?.id) {
        try {
          await chrome.tabs.sendMessage(tabs[0].id, { type: 'ui.show' });
        } catch { /* ignore */ }
      }
    });
    await page.waitForTimeout(800);
    const panelOnNormal = await page.getByTestId('ps-panel').count();
    rec.record('summon-on-normal-site', panelOnNormal === 1, `host=${hostNormal}, panel=${panelOnNormal}`);
    await L.shot(page, 'm2-07-normal-site.png');
  } else {
    rec.record('summon-on-normal-site', false, 'content script 未注入 example.com');
  }

  await ctrl.close();
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch {}
  server.kill();
  process.exit(2);
}
server.kill();
process.exit(rec.finish() ? 0 : 1);
