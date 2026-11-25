// R3 复验套件 t7（微调：模型入口按钮主文本改模型名）——聚焦复验，不全量重跑
// 覆盖：主文本=模型名 / 超长名视觉截断 / title 三段不变 / aria-label 同步 /
//       切换后按钮即时更新 / 旧数据模型名空回退配置名 / 流式中状态文字不被替代 /
//       快速回归：菜单开-关-切换一轮 + 聊天发送一轮
import * as T from './lib-r3.mjs';

const rec = T.makeRecorder('r3-t7-entry-text-recheck');
const sleep = T.sleep;

/** 读入口按钮三要素（shadowRoot 直查） */
function entryProbe(page) {
  return page.evaluate(() => {
    const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const entry = sr?.querySelector('[data-testid="btn-model-entry"]');
    if (!entry) return { found: false };
    const span = entry.querySelector('span');
    const cs = span ? getComputedStyle(span) : getComputedStyle(entry);
    const ce = getComputedStyle(entry);
    return {
      found: true,
      text: (entry.textContent ?? '').trim(),
      spanText: (span?.textContent ?? '').trim(),
      title: entry.getAttribute('title') ?? '',
      aria: entry.getAttribute('aria-label') ?? '',
      trunc: { overflow: cs.overflow, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace, maxW: ce.maxWidth },
      width: Math.round(entry.getBoundingClientRect().width),
    };
  });
}

const ctx = await T.launchR3();
const mockA = await T.startLlmMock({ mode: 'ok' });
const mockSlow = await T.startLlmMock({ mode: 'slow' });
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== 种子：4 份（普通 / 超长模型名 / 旧数据空模型名 / 慢流切换目标），active=普通 =====
  await T.clearModelStorage(page);
  await T.seedProfiles(page, [
    { id: 'p-normal', name: '普通配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mockA.url, apiKey: 'sk-qa-n', model: 'm-normal' },
    { id: 'p-long', name: '超长配置名称测试用例一二三四五六七八九十', provider: 'DeepSeek', protocol: 'chat-completions', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-qa-l', model: 'very-long-model-name-exceeds-entry-button-width-abc' },
    { id: 'p-empty', name: '旧数据空模型', provider: '自定义', protocol: 'chat-completions', baseUrl: mockA.url, apiKey: 'sk-qa-e', model: '' },
    { id: 'p-slow', name: '慢流配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mockSlow.url, apiKey: 'sk-qa-s', model: 'm-slow' },
  ]);
  await T.seedSettings(page, { llmBaseUrl: mockA.url, llmApiKey: 'sk-qa-n', llmModel: 'm-normal', llmProtocol: 'chat-completions' });
  await page.evaluate(() =>
    chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-normal' } }),
  );

  const host = await T.startHostPage();
  const hostPage = await T.openPanel(ctx, page, host.url);

  // ===== R-1 主文本 = 当前使用配置的模型名 =====
  let probe = await entryProbe(hostPage);
  rec.record(
    'R-1 入口主文本=当前使用模型名（m-normal）',
    probe.found && probe.spanText === 'm-normal' && probe.aria.includes('m-normal'),
    JSON.stringify(probe).slice(0, 220),
  );

  // ===== R-3/R-2b title 仍为「配置名 · 厂家 · 模型」 =====
  rec.record(
    'R-3 title 保持「配置名 · 厂家 · 模型」三段',
    probe.found && probe.title === '普通配置 · 自定义 · m-normal',
    `title=${JSON.stringify(probe.title)}`,
  );

  // ===== R-2a 超长模型名：切换到 p-long 后文本截断不撑破输入区 =====
  const entry = await T.panelModelEntry(hostPage);
  await entry.click();
  await sleep(300);
  await hostPage.locator('[data-testid="ps-model-menu"]').locator('[data-testid="model-menu-item"][data-mid="p-long"]').click();
  await sleep(800);
  probe = await entryProbe(hostPage);
  // 视觉截断：overflow 隐藏 + 不换行（ellipsis 或 clip 均可），且按钮宽度受 46% 上限约束未撑破
  const truncOk =
    probe.found &&
    (probe.trunc.overflow === 'hidden' || probe.trunc.textOverflow === 'ellipsis' || probe.trunc.textOverflow === 'clip') &&
    /nowrap|clip/.test(probe.trunc.whiteSpace + probe.trunc.textOverflow);
  const composerW = await hostPage.evaluate(() => {
    const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
    const box = sr?.querySelector('[data-testid="ps-composer"]')?.closest('.composer-box');
    return box ? Math.round(box.getBoundingClientRect().width) : 0;
  });
  rec.record(
    'R-2 超长模型名视觉截断（主文本=长模型名，不撑破输入区）',
    probe.found && probe.spanText === 'very-long-model-name-exceeds-entry-button-width-abc' && truncOk && probe.width > 0 && probe.width < composerW,
    `文本=${JSON.stringify(probe.spanText)} 截断样式=${JSON.stringify(probe.trunc)} 按钮宽=${probe.width}/输入区宽=${composerW}`,
  );
  await T.shotViewport(hostPage, 'r3t7-long-model-entry.png');
  rec.record('R-2b 超长名截图复核（人工）', true, 'r3t7-long-model-entry.png');

  // ===== R-5 切换配置后按钮即时更新为新模型名 =====
  await entry.click();
  await sleep(300);
  await hostPage.locator('[data-testid="ps-model-menu"]').locator('[data-testid="model-menu-item"][data-mid="p-normal"]').click();
  await sleep(800);
  probe = await entryProbe(hostPage);
  rec.record(
    'R-5 切换后按钮即时更新为新模型名（m-normal）',
    probe.found && probe.spanText === 'm-normal',
    `按钮文本=${JSON.stringify(probe.spanText)}`,
  );

  // ===== R-6 旧数据模型名为空：回退显示配置名 =====
  await entry.click();
  await sleep(300);
  await hostPage.locator('[data-testid="ps-model-menu"]').locator('[data-testid="model-menu-item"][data-mid="p-empty"]').click();
  await sleep(800);
  probe = await entryProbe(hostPage);
  const metaEmpty = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
  rec.record(
    'R-6 旧数据模型名空回退显示配置名',
    metaEmpty.activeId === 'p-empty' && probe.found && probe.spanText === '旧数据空模型' && probe.title.includes('旧数据空模型'),
    `activeId=${metaEmpty.activeId} 按钮=${JSON.stringify(probe.spanText)} title=${JSON.stringify(probe.title)} aria=${JSON.stringify(probe.aria)}`,
  );

  // ===== 快速回归 A：菜单开/关/切换一轮 =====
  await entry.click();
  await sleep(300);
  const menuVisible = await hostPage.locator('[data-testid="ps-model-menu"]').isVisible().catch(() => false);
  const itemCount = await hostPage.locator('[data-testid="ps-model-menu"] [data-testid="model-menu-item"]').count();
  await hostPage.keyboard.press('Escape');
  await sleep(300);
  const menuClosed = !(await hostPage.locator('[data-testid="ps-model-menu"]').isVisible().catch(() => false));
  const focusBack = await hostPage.evaluate(() => {
    const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return sr?.activeElement?.getAttribute?.('data-testid') ?? '';
  });
  await entry.click();
  await sleep(300);
  await hostPage.locator('[data-testid="ps-model-menu"]').locator('[data-testid="model-menu-item"][data-mid="p-slow"]').click();
  await sleep(800);
  const metaAfter = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
  probe = await entryProbe(hostPage);
  rec.record(
    'REG-A 菜单开/关/切换一轮',
    menuVisible && itemCount === 4 && menuClosed && focusBack === 'btn-model-entry' && metaAfter.activeId === 'p-slow' && probe.spanText === 'm-slow',
    `开=${menuVisible} 项=${itemCount} 关=${menuClosed} 焦点回=${JSON.stringify(focusBack)} activeId=${metaAfter.activeId} 按钮=${JSON.stringify(probe.spanText)}`,
  );

  // ===== R-7 流式中该位置仍显示状态文字（不被按钮替代）=====
  await hostPage.getByTestId('ps-composer').fill('流式中状态文字验证');
  await hostPage.getByTestId('btn-send').click();
  await sleep(600);
  const streamingDom = await hostPage.evaluate(() => {
    const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
    return {
      status: sr?.querySelector('[data-testid="composer-status"]')?.textContent ?? '',
      entryRendered: !!sr?.querySelector('[data-testid="btn-model-entry"]'),
    };
  });
  rec.record(
    'R-7 流式中状态文字保留、入口按钮不渲染',
    /正在回答/.test(streamingDom.status ?? '') && !streamingDom.entryRendered,
    JSON.stringify(streamingDom),
  );

  // ===== 快速回归 B：聊天发送一轮（慢流首 delta 即时，等完成）=====
  let reply = '';
  for (let i = 0; i < 50; i++) {
    await sleep(400);
    const sessions = await T.L.readSessionsMap(page);
    const last = Object.values(sessions).flatMap((s) => s.messages ?? []).filter((m) => m.role === 'assistant').at(-1);
    if (last && (last.content ?? '').includes('回答开始') && !/已停止/.test(last.content ?? '')) { reply = last.content ?? ''; break; }
  }
  const authSeen = mockSlow.requests.some((r) => (r.authorization ?? '').includes('sk-qa-s'));
  rec.record(
    'REG-B 聊天发送一轮正常（含请求头）',
    reply.includes('回答开始') && authSeen,
    `回复=${JSON.stringify(reply.slice(0, 30))} 请求头携带=${authSeen}`,
  );

  // ===== 收尾等流式结束 =====
  await sleep(9000);
} finally {
  await ctx.close().catch(() => {});
  await mockA.close().catch(() => {});
  await mockSlow.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
