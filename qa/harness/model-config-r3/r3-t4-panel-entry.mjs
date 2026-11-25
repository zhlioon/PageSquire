// R3 套件 t4：N5 浮窗输入区模型切换入口 + 安全红线（apiKey 不下发 content）+ REG-14 浮窗聊天回归
// 对应 CHECKLIST：N5-01~11、REG-14；N5-07 含 G-04（切换不打断已启动调用）浮窗菜单路径复验
// 安全红线：N5-08 优先 CDP isolated world 真机断言；不可用时降级为「静态扫描+DOM 扫描+请求头」三重辅助并如实标注。
import * as T from './lib-r3.mjs';

const rec = T.makeRecorder('r3-t4-panel-entry');
const sleep = T.sleep;

const ctx = await T.launchR3();
const mockSlow = await T.startLlmMock({ mode: 'slow' });
const mockFast = await T.startLlmMock({ mode: 'ok' });
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== 准备：两份档案（慢/快），active=慢 =====
  await T.clearModelStorage(page);
  await T.seedProfiles(page, [
    { id: 'p-slow', name: '慢配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mockSlow.url, apiKey: 'sk-qa-slow', model: 'm-slow' },
    { id: 'p-fast', name: '快配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mockFast.url, apiKey: 'sk-qa-fast', model: 'm-fast' },
  ]);
  await T.seedSettings(page, { llmBaseUrl: mockSlow.url, llmApiKey: 'sk-qa-slow', llmModel: 'm-slow', llmProtocol: 'chat-completions' });
  await page.evaluate(() =>
    chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-slow' } }),
  );
  // openOptions 发生在种子前（全新 profile 空 storage 加载会停留在向导渲染），种子后必须 reload 进入常规页
  await page.reload();
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
  await sleep(400);

  // ===== 宿主页唤出浮窗 =====
  const host = await T.startHostPage();
  const hostPage = await T.openPanel(ctx, page, host.url);

  // ===== N5-01 提示移除 + 模型按钮（浮窗在 Shadow DOM 内，全部经 shadowRoot 查询）=====
  try {
    const info = await hostPage.evaluate(() => {
      const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const status = sr?.querySelector('[data-testid="composer-status"]');
      const entry = sr?.querySelector('[data-testid="btn-model-entry"]');
      return {
        statusText: status?.textContent ?? '(流式态不存在)',
        entryText: entry?.textContent?.trim() ?? '',
        entryTitle: entry?.getAttribute('title') ?? '',
        entryAria: entry?.getAttribute('aria-label') ?? '',
        entryFound: !!entry,
      };
    });
    const noHint = !/Enter 发送/.test(info.statusText ?? '');
    const showModel = info.entryFound && /m-slow/.test(info.entryText + info.entryTitle + info.entryAria);
    rec.record('N5-01 提示移除 + 当前模型按钮（title 含模型）', noHint && showModel && !!info.entryTitle, JSON.stringify(info));
    // 规格差异观察：按钮可见文本为配置名（规格字面为「当前模型名」；title/aria 含完整模型信息）——交负责人裁决
    rec.record(
      'OBS-入口文本口径（观察项）',
      true,
      `按钮文本=${JSON.stringify(info.entryText)}（实现显示配置名；aria/title=${JSON.stringify(info.entryAria)}/${JSON.stringify(info.entryTitle)}）`,
    );
    await T.shotViewport(hostPage, 'n5-01-model-entry.png');
  } catch (e) {
    rec.record('N5-01 提示移除 + 当前模型按钮（title 含模型）', false, String(e).slice(0, 200));
  }

  // ===== N5-02 点击向上弹菜单（全部配置+厂家·模型+使用中标记）=====
  let entry = null;
  try {
    entry = await T.panelModelEntry(hostPage);
    await entry.click();
    await sleep(400);
    const menu = await T.panelModelMenu(hostPage);
    const menuBox = await menu.boundingBox();
    const entryBox = await entry.boundingBox();
    const upward = menuBox && entryBox && menuBox.y < entryBox.y;
    const items = await menu.evaluate((el) =>
      Array.from(el.querySelectorAll('[role="menuitem"], [role="option"], li, [data-profile-id], button')).map((n) => (n.textContent ?? '').trim()).filter(Boolean),
    );
    const hasSlow = items.some((t) => /慢配置/.test(t) && /m-slow/.test(t) && /自定义/.test(t));
    const hasFast = items.some((t) => /快配置/.test(t) && /m-fast/.test(t));
    const activeMark = await menu.evaluate((el) => {
      const html = el.innerHTML;
      return /使用中|active|current|aria-selected="true"|aria-checked="true"/i.test(html);
    });
    rec.record(
      'N5-02 菜单向上弹出列全部配置',
      upward && items.length >= 2 && hasSlow && hasFast && activeMark,
      `向上=${upward} 项=${JSON.stringify(items)} 使用中标记=${activeMark}`,
    );
    await T.shotViewport(hostPage, 'n5-02-model-menu.png');
  } catch (e) {
    rec.record('N5-02 菜单向上弹出列全部配置', false, String(e).slice(0, 200));
  }

  // ===== N5-04 键盘 ↑↓/Enter/Esc + 焦点返回（Shadow DOM：菜单高亮经 locator，焦点经 shadowRoot.activeElement）=====
  try {
    const entry2 = await T.panelModelEntry(hostPage);
    await hostPage.keyboard.press('Escape');
    await sleep(300);
    const menuAfterEsc = await hostPage.locator('[data-testid="ps-model-menu"]').isVisible().catch(() => false);
    const focusAfterEsc = await hostPage.evaluate(() => {
      const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const el = sr?.activeElement;
      return el ? el.getAttribute?.('data-testid') ?? el.tagName : 'null';
    });
    // 重新展开，键盘 ↓ 移动 + Enter 采纳（实现为 roving focus：高亮=焦点项）
    await entry2.click();
    await sleep(300);
    const menu = hostPage.locator('[data-testid="ps-model-menu"]');
    const focusedMid = async () => {
      return hostPage.evaluate(() => {
        const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const el = sr?.activeElement;
        return el?.getAttribute?.('data-mid') ?? '';
      });
    };
    const firstFocus = await focusedMid();
    await hostPage.keyboard.press('ArrowDown');
    await sleep(150);
    const movedFocus = await focusedMid();
    await hostPage.keyboard.press('Enter');
    await sleep(800);
    const meta = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
    rec.record(
      'N5-04 键盘操作完整 + Esc 焦点返回',
      !menuAfterEsc && focusAfterEsc === 'btn-model-entry' && firstFocus !== '' && movedFocus !== firstFocus && meta.activeId === movedFocus,
      `esc后菜单=${menuAfterEsc} 焦点回入口=${JSON.stringify(focusAfterEsc)} 焦点项 ${JSON.stringify(firstFocus)}→${JSON.stringify(movedFocus)} activeId=${meta.activeId}`,
    );
  } catch (e) {
    rec.record('N5-04 键盘操作完整 + Esc 焦点返回', false, String(e).slice(0, 200));
  }

  // ===== N5-03 点选切换 + 按钮更新 + 再展开高亮正确 =====
  try {
    const meta0 = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
    const entry3 = await T.panelModelEntry(hostPage);
    await entry3.click();
    await sleep(300);
    const menu = hostPage.locator('[data-testid="ps-model-menu"]');
    // 点选另一配置项（menuitemradio + data-mid）
    const targetMid = meta0.activeId === 'p-slow' ? 'p-fast' : 'p-slow';
    await menu.locator(`[data-testid="model-menu-item"][data-mid="${targetMid}"]`).click();
    await sleep(800);
    const meta1 = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
    const menuClosed = !(await menu.isVisible().catch(() => false));
    const entryText = await (await T.panelModelEntry(hostPage)).textContent();
    const switched = meta1.activeId === targetMid;
    // 再展开验证高亮（aria-checked）
    await entry3.click();
    await sleep(300);
    const activeNow = await menu.locator('[role="menuitemradio"][aria-checked="true"]').first().getAttribute('data-mid').catch(() => '');
    const nameNow = meta1.activeId === 'p-slow' ? '慢配置' : '快配置';
    rec.record(
      'N5-03 点选切换生效（按钮+高亮联动）',
      switched && menuClosed && (entryText ?? '').includes(nameNow) && activeNow === meta1.activeId,
      `切换=${switched} 菜单关=${menuClosed} 按钮=${JSON.stringify(entryText?.trim().slice(0, 20))} 高亮项mid=${activeNow} activeId=${meta1.activeId}`,
    );
    await hostPage.keyboard.press('Escape');
  } catch (e) {
    rec.record('N5-03 点选切换生效（按钮+高亮联动）', false, String(e).slice(0, 200));
  }

  // ===== N5-11/REG-14a 切换后新提问走新配置 =====
  try {
    const metaNow = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
    const fastFirst = mockFast.requests.length;
    const slowFirst = mockSlow.requests.length;
    const composer = hostPage.getByTestId('ps-composer');
    await composer.fill('配置路由验证');
    await hostPage.getByTestId('btn-send').click();
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      if (mockFast.requests.length > fastFirst || mockSlow.requests.length > slowFirst) break;
    }
    const wentFast = mockFast.requests.length > fastFirst;
    const wentSlow = mockSlow.requests.length > slowFirst;
    const expectFast = metaNow.activeId === 'p-fast';
    rec.record(
      'N5-11 切换后新提问走新配置',
      expectFast ? wentFast && !wentSlow : wentSlow && !wentFast,
      `activeId=${metaNow.activeId} fast请求=${wentFast} slow请求=${wentSlow}`,
    );
    // 等回答结束
    await sleep(2000);
  } catch (e) {
    rec.record('N5-11 切换后新提问走新配置', false, String(e).slice(0, 200));
  }

  // ===== N5-07 流式中切换不打断（G-04 浮窗菜单路径复验）=====
  try {
    // 确保当前为慢配置
    const meta0 = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
    if (meta0.activeId !== 'p-slow') {
      const entry = await T.panelModelEntry(hostPage);
      await entry.click();
      await sleep(300);
      await (await T.panelModelMenu(hostPage)).getByText(/慢配置/).first().click();
      await sleep(800);
    }
    await hostPage.getByTestId('ps-composer').fill('慢流切换测试');
    await hostPage.getByTestId('btn-send').click();
    let started = false;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const sessions = await T.L.readSessionsMap(page);
      const last = Object.values(sessions).flatMap((s) => s.messages ?? []).filter((m) => m.role === 'assistant').at(-1);
      if (last && (last.content ?? '').includes('回答开始')) { started = true; break; }
    }
    // 流式中：实现按手册 5.4 在该位置渲染状态文字（btn-model-entry 不渲染）——记录行为；
    // 「切换不打断已启动调用」经设置页路径切换（浮窗内无切换入口可用的实现行为如实记录）
    const streamingDom = await hostPage.evaluate(() => {
      const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
      return {
        status: sr?.querySelector('[data-testid="composer-status"]')?.textContent ?? '',
        entryRendered: !!sr?.querySelector('[data-testid="btn-model-entry"]'),
      };
    });
    await page.bringToFront();
    const rowFast = T.profileCard(page, /快配置/);
    try {
      await rowFast.getByRole('button', { name: /^切换$/ }).click({ timeout: 6000 });
    } catch (err) {
      // 失败现场：dump 设置页与存储状态辅助定位
      const diag = await page.evaluate(async () => {
        const cards = Array.from(document.querySelectorAll('[data-testid="profile-card"]'));
        const st = await chrome.storage.local.get(['ps.wizardDone', 'ps.settings', 'ps.modelProfiles.meta']);
        return {
          href: location.href,
          title: document.title,
          bodyHead: (document.body?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 120),
          wizard: !!document.querySelector('[data-testid="opt-wizard"]'),
          cardCount: cards.length,
          wizardDone: !!st['ps.wizardDone'],
          settingsKeyLen: (st['ps.settings']?.llmApiKey ?? '').length,
          settingsModel: st['ps.settings']?.llmModel ?? '',
          metaActiveId: st['ps.modelProfiles.meta']?.activeId ?? '',
          confirmLayer: !!document.querySelector('[data-testid="discard-confirm"]'),
          dirty: !!document.querySelector('[data-testid="dirty-mark"]'),
        };
      }).catch((e2) => 'evaluate失败:' + String(e2).slice(0, 80));
      console.log('[N5-07 现场] ' + JSON.stringify(diag) + ' | pages=' + ctx.pages().map((p) => p.url().slice(-30)).join(' , '));
      throw new Error(String(err).slice(0, 100) + ' | wizard=' + (diag?.wizard ?? '?') + ' wizardDone=' + (diag?.wizardDone ?? '?'));
    }
    await sleep(1000);
    const meta1 = await page.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'] ?? {});
    // 等慢流完成（8s 延迟 + 余量）
    let finished = '';
    for (let i = 0; i < 50; i++) {
      await sleep(400);
      const sessions = await T.L.readSessionsMap(page);
      const last = Object.values(sessions).flatMap((s) => s.messages ?? []).filter((m) => m.role === 'assistant').at(-1);
      if (last && (last.content ?? '').includes('回答开始') && !/停止|失败|错误/.test(last.content ?? '')) finished = last.content ?? '';
    }
    await sleep(1200);
    const sessions2 = await T.L.readSessionsMap(page);
    const last2 = Object.values(sessions2).flatMap((s) => s.messages ?? []).filter((m) => m.role === 'assistant').at(-1);
    const stable = last2 && last2.content === finished && finished.includes('回答开始');
    await T.shotViewport(hostPage, 'n5-07-not-interrupted.png');
    // 断言：流式中状态文字保留（手册 5.4）+ 经设置页切换不打断回答
    const statusOk = /正在回答/.test(streamingDom.status ?? '') && !streamingDom.entryRendered;
    rec.record(
      'N5-07 切换不打断已启动调用（流式中入口让位状态文字=手册 5.4）',
      started && statusOk && meta1.activeId === 'p-fast' && stable,
      `开始=${started} 流式中状态=${JSON.stringify(streamingDom.status)} 入口渲染=${streamingDom.entryRendered} activeId=${meta1.activeId} 完成内容=${JSON.stringify((finished || '').slice(0, 40))} 稳定=${stable}`,
    );
    await sleep(1500);
  } catch (e) {
    rec.record('N5-07 流式中切换不打断（G-04 复验）', false, String(e).slice(0, 200));
  }

  // ===== N5-06 Enter 发送 / Shift+Enter 换行回归 =====
  try {
    // 等待上一轮流式结束（btn-stop 消失），避免状态混淆
    for (let i = 0; i < 40; i++) {
      if (!(await hostPage.getByTestId('btn-stop').isVisible().catch(() => false))) break;
      await sleep(500);
    }
    const composer = hostPage.getByTestId('ps-composer');
    await composer.fill('第一行');
    await hostPage.keyboard.press('Shift+Enter');
    await composer.type('第二行');
    const value = await composer.inputValue();
    const multiline = value.includes('\n');
    await hostPage.keyboard.press('Enter');
    // 发送判定：会话出现该用户消息（mock 即时返回时 btn-stop 瞬态抓不到）
    let sent = false;
    let reply = '';
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      const sessions = await T.L.readSessionsMap(page);
      const msgs = Object.values(sessions).flatMap((s) => s.messages ?? []);
      const lastUser = msgs.filter((m) => m.role === 'user').at(-1);
      if (lastUser && (lastUser.content ?? '').includes('第一行')) {
        sent = true;
        const lastA = msgs.filter((m) => m.role === 'assistant').at(-1);
        reply = (lastA?.content ?? '').slice(0, 20);
        if (reply) break;
      }
    }
    rec.record('N5-06 Shift+Enter 换行 + Enter 发送', multiline && sent, `多行=${multiline} 已发送=${sent} 回复=${JSON.stringify(reply)}`);
    // 停止本轮（若仍在流式）
    const stop = hostPage.getByTestId('btn-stop');
    if (await stop.isVisible().catch(() => false)) { await stop.click(); await sleep(500); }
  } catch (e) {
    rec.record('N5-06 Shift+Enter 换行 + Enter 发送', false, String(e).slice(0, 200));
  }

  // ===== N5-10 菜单循环不破坏输入区既有交互 =====
  try {
    const entry = await T.panelModelEntry(hostPage);
    for (let i = 0; i < 3; i++) {
      await entry.click();
      await sleep(200);
      await hostPage.keyboard.press('Escape');
      await sleep(200);
    }
    const menuGone = !(await hostPage.locator('[data-testid="ps-model-menu"]').isVisible().catch(() => false));
    const plus = hostPage.getByTestId('btn-plus');
    await plus.click();
    await sleep(300);
    const plusOpen = await plus.evaluate((el) => el.classList.contains('on'));
    await plus.click();
    const source = hostPage.getByTestId('btn-source-trigger');
    await source.click();
    await sleep(300);
    const sourceLayer = await hostPage.locator('[data-testid="ps-sources-drawer"]').first().isVisible().catch(() => false);
    // 返回对话
    await hostPage.keyboard.press('Escape');
    await sleep(300);
    rec.record(
      'N5-10 菜单循环后输入区交互正常',
      menuGone && plusOpen,
      `菜单无残影=${menuGone} 快捷指令可用=${plusOpen} 资料层打开=${sourceLayer}`,
    );
  } catch (e) {
    rec.record('N5-10 菜单循环后输入区交互正常', false, String(e).slice(0, 200));
  }

  // ===== N5-08 安全红线 A：TRUSTED_CONTEXTS（sync 模式档案） =====
  let redlineADegraded = false;
  try {
    // 改种 sync 模式档案（含标记 key），settings 同步
    await T.clearModelStorage(page);
    await T.seedProfilesSync(page, [
      { id: 'p-sync', name: '同步档案', provider: '自定义', protocol: 'chat-completions', baseUrl: mockFast.url, apiKey: T.QA_SECRET_MARKER, model: 'm-sync' },
    ]);
    await T.seedSettings(page, { llmBaseUrl: mockFast.url, llmApiKey: T.QA_SECRET_MARKER, llmModel: 'm-sync', llmProtocol: 'chat-completions' });
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: true, initialized: true, activeId: 'p-sync' } }),
    );
    // 设置页（trusted context）确认 sync 档案可读
    const trusted = await page.evaluate(async (marker) => {
      const entries = Object.entries(await chrome.storage.sync.get(null)).filter(([k]) => k.startsWith('ps.modelProfile.'));
      return { count: entries.length, hasMarker: JSON.stringify(entries).includes(marker) };
    }, T.QA_SECRET_MARKER);
    // 刷新宿主页（content script 重新注入）后 CDP isolated world 读取
    await hostPage.reload({ waitUntil: 'domcontentloaded' });
    await sleep(1500);
    const untrusted = await T.evalInContentWorld(hostPage, extId, `(async () => {
      try {
        const all = await chrome.storage.sync.get(null);
        return JSON.stringify(all).slice(0, 500);
      } catch (e) { return 'ERR:' + String(e); }
    })()`);
    if (untrusted.ok) {
      const value = String(untrusted.value ?? '');
      // TRUSTED_CONTEXTS 生效的两种形态：storage 访问被拒（ERR: Access to storage is not allowed）
      // 或返回不含档案数据的空结果
      const accessDenied = /Access to storage is not allowed/i.test(value);
      const noProfiles = !value.includes('ps.modelProfile.') && !value.includes(T.QA_SECRET_MARKER);
      rec.record(
        'N5-08 安全红线A：content 读不到 sync 档案（TRUSTED_CONTEXTS）',
        trusted.count === 1 && trusted.hasMarker && (accessDenied || noProfiles),
        `trusted 可读=${trusted.count}/含标记=${trusted.hasMarker} content 域读取=${JSON.stringify(value.slice(0, 200))}${accessDenied ? '（storage 访问被拒=隔离直接证据）' : ''}`,
      );
    } else {
      redlineADegraded = true;
      rec.record(
        'N5-08 安全红线A：content 读不到 sync 档案（TRUSTED_CONTEXTS）',
        false,
        `CDP isolated world 不可用（${untrusted.reason}）→ 降级：S-02 静态扫描 + N5-09 DOM/链路扫描联合判定`,
      );
    }
  } catch (e) {
    rec.record('N5-08 安全红线A：content 读不到 sync 档案（TRUSTED_CONTEXTS）', false, String(e).slice(0, 200));
  }

  // ===== N5-09 安全红线 B：浮窗菜单链路无 apiKey；LLM 请求头正常携带 =====
  try {
    // 刷新宿主页重新注入，唤出浮窗
    const hostPage2 = await T.openPanel(ctx, page, host.url);
    const entry = await T.panelModelEntry(hostPage2);
    const entryText = await entry.textContent();
    await entry.click();
    await sleep(400);
    const domText = await hostPage2.evaluate(() => document.getElementById('__pagesquire_host__')?.shadowRoot?.textContent ?? '');
    const leaked = domText.includes(T.QA_SECRET_MARKER);
    // 点选切换一次（触发菜单数据链路）
    await hostPage2.locator('[data-testid="ps-model-menu"]').getByText(/同步档案/).first().click().catch(() => {});
    await sleep(800);
    const domText2 = await hostPage2.evaluate(() => document.getElementById('__pagesquire_host__')?.shadowRoot?.textContent ?? '');
    const leaked2 = domText2.includes(T.QA_SECRET_MARKER);
    // 真实发送一条消息，验证鉴权在 SW 完成（key 到达服务但 content 不可见）
    const reqBefore = mockFast.requests.length;
    const composer2 = hostPage2.getByTestId('ps-composer');
    await composer2.fill('红线链路验证');
    await hostPage2.getByTestId('btn-send').click();
    let authSeen = false;
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      authSeen = mockFast.requests.slice(reqBefore).some((r) => (r.authorization ?? '').includes(T.QA_SECRET_MARKER) || (r.xApiKey ?? '').includes(T.QA_SECRET_MARKER));
      if (authSeen) break;
    }
    rec.record(
      'N5-09 安全红线B：菜单链路无 apiKey、请求头正常',
      !leaked && !leaked2 && authSeen,
      `入口文本=${JSON.stringify(entryText?.trim().slice(0, 20))} DOM泄漏=${leaked}/${leaked2} 请求头携带=${authSeen}${redlineADegraded ? '（N5-08 降级时本条为红线主证据）' : ''}`,
    );
    await T.shotViewport(hostPage2, 'n5-09-dom-scan.png');
  } catch (e) {
    rec.record('N5-09 安全红线B：菜单链路无 apiKey、请求头正常', false, String(e).slice(0, 200));
  }

  // ===== N5-05 无配置：未配置模型引导设置页 =====
  try {
    await T.clearModelStorage(page);
    await T.seedSettings(page, { llmBaseUrl: '', llmApiKey: '', llmModel: '', llmProtocol: 'chat-completions' });
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true } }),
    );
    const pagesBefore = ctx.pages().length;
    const hostPage3 = await T.openPanel(ctx, page, host.url);
    const entry = await T.panelModelEntry(hostPage3);
    const text = await entry.textContent();
    rec.record('N5-05a 无配置显示未配置模型', /未配置模型/.test(text ?? ''), `按钮文本=${JSON.stringify(text?.trim())}`);
    await entry.click();
    await sleep(1200);
    const optionsOpened = ctx.pages().some((p) => p.url().includes('options.html'));
    const pagesAfter = ctx.pages().length;
    rec.record(
      'N5-05b 点击引导设置页',
      optionsOpened || pagesAfter > pagesBefore,
      `options已开=${optionsOpened} 页面数 ${pagesBefore}→${pagesAfter}`,
    );
  } catch (e) {
    rec.record('N5-05 无配置引导', false, String(e).slice(0, 200));
  }
} finally {
  await ctx.close().catch(() => {});
  await mockSlow.close().catch(() => {});
  await mockFast.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
