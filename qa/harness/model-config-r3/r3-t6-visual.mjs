// R3 套件 t6：VISUAL 布局与视觉（V-01~04，截图复核 + 390 溢出断言）
// 对应 CHECKLIST：V-01~04
import * as T from './lib-r3.mjs';

const rec = T.makeRecorder('r3-t6-visual');
const sleep = T.sleep;

const ctx = await T.launchR3();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== 基座：跳过向导 + 种 3 份档案 + 一份使用中 =====
  const mock = await T.startLlmMock({ mode: 'ok' });
  try {
    const wiz = await page.getByTestId('btn-wizard-skip-llm').isVisible().catch(() => false);
    if (wiz) {
      await page.getByTestId('btn-wizard-skip-llm').click();
      await page.getByTestId('btn-wizard-skip-rest').click();
      await page.getByTestId('btn-wizard-finish').click();
      await sleep(600);
    }
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [
      { id: 'p-v1', name: '视觉一', provider: '自定义', protocol: 'chat-completions', baseUrl: mock.url, apiKey: 'sk-qa-v1', model: 'm-v1' },
      { id: 'p-v2', name: '视觉二', provider: '自定义', protocol: 'chat-completions', baseUrl: mock.url, apiKey: 'sk-qa-v2', model: 'm-v2' },
      { id: 'p-v3', name: '视觉三', provider: 'MiniMax', protocol: 'chat-completions', baseUrl: 'https://api.minimax.cn/v1', apiKey: 'sk-qa-v3', model: 'MiniMax-M3' },
      { id: 'p-v4', name: '视觉四', provider: '自定义', protocol: 'chat-completions', baseUrl: mock.url, apiKey: 'sk-qa-v4', model: 'm-v4' },
    ]);
    await T.seedSettings(page, { llmBaseUrl: mock.url, llmApiKey: 'sk-qa-v1', llmModel: 'm-v1', llmProtocol: 'chat-completions' });
    await page.evaluate(() =>
      chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-v1' } }),
    );
    await T.reloadAndWait(page);
    await sleep(400);
  } catch (e) {
    rec.record('t6 基座', false, String(e).slice(0, 160));
  }

  // ===== V-01 1280×900 整页截图（空表单+轻说明+四动作卡片+保存条）=====
  try {
    await T.shot(page, 'v-01-desktop-settings.png');
    // 候选展开态截图
    await page.locator('#model-preset').selectOption({ label: '智谱（国内版）' }).catch(() => {});
    await sleep(300);
    const toggle = await T.comboboxToggle(page).catch(() => null);
    if (toggle) {
      await toggle.click();
      await sleep(300);
      await T.shotViewport(page, 'v-01-desktop-combobox.png');
      await page.keyboard.press('Escape');
    }
    rec.record('V-01 1280×900 设置页截图', true, '截图已存 v-01-desktop-*.png（QA 人工复核）');
  } catch (e) {
    rec.record('V-01 1280×900 设置页截图', false, String(e).slice(0, 160));
  }

  // ===== V-02 390×844 窄窗：无水平溢出 + 卡片四按钮不溢出 =====
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    const overflow = await page.evaluate(() => {
      const de = document.documentElement;
      return { scrollW: de.scrollWidth, clientW: de.clientWidth, overflow: de.scrollWidth > de.clientWidth + 1 };
    });
    // 卡片动作不溢出：每张卡片的按钮组 boundingBox 在卡片内且在视口内
    const cardOk = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('[data-testid="profile-card"]'));
      return cards.map((c) => {
        const cr = c.getBoundingClientRect();
        const btns = Array.from(c.querySelectorAll('button')).map((b) => b.getBoundingClientRect());
        const allInCard = btns.every((r) => r.left >= cr.left - 1 && r.right <= cr.right + 1);
        const inViewport = btns.every((r) => r.right <= window.innerWidth + 1);
        return { allInCard, inViewport, cardW: Math.round(cr.width) };
      });
    });
    const savebar = await page.evaluate(() => {
      const bar = document.querySelector('.settings-savebar, footer');
      if (!bar) return false;
      const r = bar.getBoundingClientRect();
      return r.bottom <= window.innerHeight + 1 || getComputedStyle(bar).position === 'fixed';
    });
    await T.shot(page, 'v-02-narrow-settings.png');
    rec.record(
      'V-02 390×844 无溢出+四按钮可达',
      !overflow.overflow && cardOk.every((c) => c.allInCard && c.inViewport) && savebar,
      `溢出=${overflow.overflow}(${overflow.scrollW}/${overflow.clientW}) 卡片=${JSON.stringify(cardOk)} 保存条=${savebar}`,
    );
  } catch (e) {
    rec.record('V-02 390×844 无溢出+四按钮可达', false, String(e).slice(0, 200));
  }

  // ===== V-03 390 窄窗键盘 Tab 遍历焦点可见 =====
  try {
    // 回到 1280 前先在窄窗做遍历
    const focusLog = [];
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      await sleep(80);
      const info = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          tag: el.tagName,
          text: (el.textContent ?? '').slice(0, 14),
          visible: r.width > 0 && r.height > 0,
          outline: style.outlineStyle !== 'none' || style.boxShadow !== 'none',
        };
      });
      if (info) focusLog.push(info);
    }
    const allVisible = focusLog.length > 0 && focusLog.every((f) => f.visible);
    await T.shotViewport(page, 'v-03-narrow-focus.png');
    rec.record(
      'V-03 390 窄窗 Tab 遍历',
      allVisible,
      `遍历项=${focusLog.length} 全部可见=${allVisible}（焦点样式由截图复核）`,
    );
  } catch (e) {
    rec.record('V-03 390 窄窗 Tab 遍历', false, String(e).slice(0, 160));
  }

  // ===== V-04 1280×900 浮窗整体截图（含模型按钮与菜单展开）=====
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    const host = await T.startHostPage();
    // 刷新种子（前面 REG 操作可能清掉）——保持现有档案即可；唤出浮窗
    const hostPage = await T.openPanel(ctx, page, host.url);
    await T.shotViewport(hostPage, 'v-04-panel.png');
    const entry = await T.panelModelEntry(hostPage).catch(() => null);
    if (entry) {
      await entry.click();
      await sleep(400);
      await T.shotViewport(hostPage, 'v-04-panel-menu.png');
    }
    rec.record('V-04 浮窗截图（含模型入口/菜单）', !!entry, `模型入口=${!!entry}（截图 v-04-panel*.png 人工复核）`);
    await hostPage.close().catch(() => {});
  } catch (e) {
    rec.record('V-04 浮窗截图（含模型入口/菜单）', false, String(e).slice(0, 200));
  }
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
