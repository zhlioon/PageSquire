// R4 套件 t4：浮窗链路——F2-09（新建启用后按钮拉取刷新）、F2-10（提问走新配置）、
//             F3-08（长名菜单显示不受影响）、REG-13（菜单切换照旧）
import * as T from './lib-r4.mjs';

const rec = T.makeRecorder('r4-t4-panel');
const sleep = T.sleep;

const LEN_48_NAME = T.longCnName(48);

const ctx = await T.launchR4();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== 前置：跳向导；种 A（active，mockA）；起 mockB 与宿主页 =====
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    await page.getByTestId('btn-wizard-finish').click();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
  } catch { /* 已完成向导则直接落地 */ }
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });

  const mockA = await T.startLlmMock({ mode: 'ok' });
  const mockB = await T.startLlmMock({ mode: 'ok' });
  const host = await T.startHostPage();

  await T.clearModelStorage(page);
  await T.seedWizardDone(page);
  await T.seedProfiles(
    page,
    [{ id: 'r4-pa', name: 'T4配置A', provider: '自定义', protocol: 'chat-completions', baseUrl: mockA.url, apiKey: 'sk-qa-pa', model: 'm-pa' }],
    { activeId: 'r4-pa' },
  );
  // 种子后 SW 读取档案：reload options 让状态一致
  await T.reloadAndWait(page);

  // ===== 唤出浮窗；F2-09 前半：按钮显示当前模型 A =====
  let hostPage = await T.openPanel(ctx, page, host.url);
  try {
    const info = await hostPage.evaluate(() => {
      const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const el = sr?.querySelector('[data-testid="btn-model-entry"]');
      if (!el) return null;
      return { text: (el.textContent ?? '').trim(), title: el.getAttribute('title') ?? '', label: el.getAttribute('aria-label') ?? '' };
    });
    const showsA = !!info && (info.text.includes('m-pa') || info.title.includes('m-pa') || info.label.includes('m-pa'));
    rec.record('F2-09a 初始按钮显示当前模型A', showsA, `按钮=${JSON.stringify(info)}`);
    await T.shotViewport(hostPage, 'f2-09a-button-a.png');
  } catch (e) {
    rec.record('F2-09a 初始按钮显示当前模型A', false, String(e).slice(0, 200));
  }

  // ===== 收起浮窗 → 设置页新建 B（启用）→ 重新展开 → 按钮显示 B =====
  try {
    await T.panelCommand(page, host.url, 'ui.toggle'); // 收起
    // 确认收起
    const gone = await hostPage.evaluate(() => {
      const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
      return !sr?.querySelector('[data-testid="ps-panel"]');
    });
    if (!gone) throw new Error('浮窗未收起');
    // 设置页新建 B
    await page.bringToFront();
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(400);
    await page.getByTestId('llm-base-url').fill(mockB.url);
    await T.modelInput(page).fill('m-pb');
    await page.getByTestId('llm-api-key').fill('sk-qa-pb');
    await T.nameInput(page).fill('T4配置B');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const st = await T.readModelState(page);
    const newB = st.profiles.find((p) => p.name === 'T4配置B');
    if (!newB || st.meta.activeId !== newB.id) throw new Error(`前置失败：B 未启用（activeId=${st.meta.activeId}）`);
    rec.record(
      'F2-09b 前置：设置页新建 B 已启用',
      !!newB,
      `activeId=${st.meta.activeId} B id=${newB.id}`,
    );
    // 回宿主页重新展开浮窗
    await T.panelCommand(page, host.url, 'ui.show');
    await hostPage.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await hostPage.bringToFront();
    await sleep(600); // 拉取式刷新余量
    const info2 = await hostPage.evaluate(() => {
      const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const el = sr?.querySelector('[data-testid="btn-model-entry"]');
      if (!el) return null;
      return { text: (el.textContent ?? '').trim(), title: el.getAttribute('title') ?? '', label: el.getAttribute('aria-label') ?? '' };
    });
    const showsB = !!info2 && (info2.text.includes('m-pb') || info2.title.includes('m-pb') || info2.label.includes('m-pb'));
    rec.record(
      'F2-09c 新建启用后浮窗按钮显示新模型 B',
      showsB,
      `按钮=${JSON.stringify(info2)}`,
    );
    await T.shotViewport(hostPage, 'f2-09c-button-b.png');
  } catch (e) {
    rec.record('F2-09b 前置：设置页新建 B 已启用', false, String(e).slice(0, 200));
    rec.record('F2-09c 新建启用后浮窗按钮显示新模型 B', false, String(e).slice(0, 200));
  }

  // ===== F2-10：立即提问走新配置 B（请求落 mockB；Authorization/model 匹配）=====
  try {
    const composer = hostPage.getByTestId('ps-composer');
    await composer.fill('R4 路由验证');
    await composer.press('Enter');
    let req = null;
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      if (mockB.requests.length > 0) { req = mockB.requests[0]; break; }
    }
    const authOk = !!req && (req.authorization === 'Bearer sk-qa-pb' || req.xApiKey === 'sk-qa-pb');
    let modelOk = false;
    if (req) {
      try { modelOk = JSON.parse(req.body)?.model === 'm-pb'; } catch { modelOk = false; }
    }
    rec.record(
      'F2-10 立即提问走新配置 B',
      !!req && authOk && modelOk && mockA.requests.length === 0,
      `mockB请求=${mockB.requests.length} auth=${req?.authorization ?? req?.xApiKey ?? '无'} model匹配=${modelOk} mockA请求数=${mockA.requests.length}`,
    );
    // 等回答完成（流式回包 pong），避免残留流状态影响后续菜单操作
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      const streaming = await hostPage.evaluate(() => {
        const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
        return !!sr?.querySelector('[data-testid="btn-stop"]');
      });
      if (!streaming) break;
    }
  } catch (e) {
    rec.record('F2-10 立即提问走新配置 B', false, String(e).slice(0, 200));
  }

  // ===== REG-13：菜单列出全部/当前高亮/点击切换照旧（切换不发请求）=====
  try {
    const entry = hostPage.locator('[data-testid="btn-model-entry"]');
    await entry.click();
    await sleep(400);
    const menu = hostPage.locator('[data-testid="ps-model-menu"]');
    const items = await menu.locator('[data-testid="model-menu-item"]').allTextContents();
    const listOk = items.length === 2 && items.some((t) => t.includes('T4配置A')) && items.some((t) => t.includes('T4配置B'));
    const checkedBefore = await menu.locator('[data-testid="model-menu-item"][aria-checked="true"]').getAttribute('data-mid');
    // 键盘抽验：↓ 移动后 Enter 采纳（切换到另一份）
    await hostPage.keyboard.press('ArrowDown');
    await sleep(150);
    await hostPage.keyboard.press('Enter');
    await sleep(800);
    const st = await T.readModelState(page);
    const switched = st.meta.activeId !== checkedBefore;
    const menuClosed = !(await menu.isVisible().catch(() => false));
    const info3 = await hostPage.evaluate(() => {
      const sr = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const el = sr?.querySelector('[data-testid="btn-model-entry"]');
      return el ? { text: (el.textContent ?? '').trim(), title: el.getAttribute('title') ?? '' } : null;
    });
    const noReq = mockA.requests.length === 0 && mockB.requests.length === 1; // 切换动作不产生新请求
    rec.record(
      'REG-13 浮窗菜单切换照旧（列出全部/高亮/键盘切换/不发请求）',
      listOk && !!checkedBefore && switched && menuClosed && !!info3 && noReq,
      `项=${JSON.stringify(items)} 切换前=${checkedBefore} 切换后activeId=${st.meta.activeId} 菜单关=${menuClosed} 按钮=${JSON.stringify(info3)} 请求数A/B=${mockA.requests.length}/${mockB.requests.length}`,
    );
    await T.shotViewport(hostPage, 'reg-13-menu-switch.png');
  } catch (e) {
    rec.record('REG-13 浮窗菜单切换照旧', false, String(e).slice(0, 200));
  }

  // ===== F3-08：48 字长名配置在浮窗菜单显示不受影响（省略+title 全名+不溢出）=====
  try {
    // 种第三份长名档案（local 域），收起再展开触发拉取刷新
    await page.evaluate(async (longName) => {
      const local = (await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'] ?? [];
      local.push({ id: 'r4-longname', name: longName, provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-qa-long', model: 'm-long' });
      await chrome.storage.local.set({ 'ps.modelProfiles.local': local });
    }, LEN_48_NAME);
    await T.panelCommand(page, host.url, 'ui.toggle'); // 收起
    await T.panelCommand(page, host.url, 'ui.show');   // 展开（面板展开时拉取 modelInfo）
    await hostPage.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await sleep(600);
    const entry = hostPage.locator('[data-testid="btn-model-entry"]');
    await entry.click();
    await sleep(400);
    const menu = hostPage.locator('[data-testid="ps-model-menu"]');
    const longItem = menu.locator('[data-testid="model-menu-item"]', { hasText: LEN_48_NAME.slice(0, 6) }).first();
    const visible = await longItem.isVisible().catch(() => false);
    const itemProbe = await longItem.evaluate((el) => {
      const inner = el.querySelector('span') ?? el;
      const cs = getComputedStyle(inner);
      return {
        title: el.getAttribute('title') ?? '',
        whiteSpace: cs.whiteSpace,
        overflow: cs.overflow,
        textOverflow: cs.textOverflow,
        textLen: (el.textContent ?? '').length,
      };
    });
    const menuOverflow = await menu.evaluate((el) => el.scrollWidth > el.clientWidth + 2);
    const ellipsisOk = itemProbe.whiteSpace === 'nowrap' || itemProbe.overflow.includes('hidden') || itemProbe.textOverflow === 'ellipsis';
    const titleHasFull = itemProbe.title.includes(LEN_48_NAME);
    rec.record(
      'F3-08 长名配置浮窗菜单显示不受影响',
      visible && ellipsisOk && titleHasFull && !menuOverflow,
      `可见=${visible} 省略样式=${JSON.stringify({ ws: itemProbe.whiteSpace, ov: itemProbe.overflow, to: itemProbe.textOverflow })} title全名=${titleHasFull} 菜单横向溢出=${menuOverflow}`,
    );
    await T.shotViewport(hostPage, 'f3-08-menu-longname.png');
    await hostPage.keyboard.press('Escape');
  } catch (e) {
    rec.record('F3-08 长名配置浮窗菜单显示不受影响', false, String(e).slice(0, 200));
  }

  await mockA.close();
  await mockB.close();
  await host.server.close();
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
