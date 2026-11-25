// R2 验收套件 t8（半自动/截图取证）：R9-02 候选真机展开、R9-04 键盘可达、R11 蓝点复现、LAYOUT
// 判定方式：脚本负责操作与截图（qa/harness/model-config-r2/shots/），最终通过与否由 QA 人工复核截图后判定；
// 脚本内的 record 仅表示"取证完成/前置满足"，不等于该用例通过。
import http from 'node:http';
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-t8-visual');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;

function startHostPage() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>QA 宿主页</title></head><body><h1>QA</h1><p>普通输入框对照：</p><input id="plain-input" placeholder="普通 input"></body></html>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

const ctx = await T.launchR2({ width: 1280, height: 900 });
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // 准备：种一份配置 + 打开新建态（候选由厂家预设给出）
  await T.clearModelStorage(page);
  await T.seedProfiles(page, [{ id: 'p-v', name: '视觉基线', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/v', apiKey: 'sk-v', model: 'm-v' }]);
  await T.seedSettings(page, { llmBaseUrl: 'http://127.0.0.1:9/v', llmApiKey: 'sk-v', llmModel: 'm-v', llmProtocol: 'chat-completions' });
  await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-v' } }));
  await page.reload();
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });

  // 设置模型输入为基线重复组合：MiniMax 国内 chat-completions（源数据两 preset 合并后 2 个唯一模型）
  const modelInput = page.getByTestId('llm-model');
  await page.getByTestId('llm-base-url').fill('https://api.minimax.cn/v1');
  await page.getByTestId('llm-base-url').blur();
  await sleep(300);

  // ============ R9-02 候选真机展开截图（判定=人工复核） ============
  try {
    await modelInput.focus();
    await modelInput.fill('');
    await sleep(200);
    // 方式一：双击展开
    await modelInput.dblclick();
    await sleep(500);
    await T.shotViewport(page, 'r9-02-datalist-dblclick.png');
    // 方式二：Alt+ArrowDown
    await page.keyboard.press('Alt+ArrowDown');
    await sleep(500);
    await T.shotViewport(page, 'r9-02-datalist-altdown.png');
    // 输入部分前缀再展开（模拟用户筛选路径）
    await modelInput.fill('abab');
    await page.keyboard.press('Alt+ArrowDown');
    await sleep(500);
    await T.shotViewport(page, 'r9-02-datalist-filtered.png');
    const dlCount = await page.evaluate(() => document.querySelectorAll('datalist#model-id-options option, datalist option').length);
    rec.record('R9-02 展开截图取证完成', true, `datalist option=${dlCount}；弹层可见性/列表重复判定见三张截图（dblclick/altdown/filtered）`);
  } catch (e) { rec.record('R9-02 展开截图取证完成', false, String(e).slice(0, 160)); }

  // ============ R9-04 键盘可达（判定=人工复核 + 断言辅助） ============
  try {
    await page.getByTestId('llm-base-url').focus();
    let tabCount = 0;
    let reached = false;
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press('Tab');
      tabCount++;
      const focused = await page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('data-testid') || '');
      if (focused.includes('llmModel') || focused.includes('setting-llmModel') || focused.includes('llm-model')) { reached = true; break; }
    }
    const ariaList = await page.getByTestId('llm-model').getAttribute('list').catch(() => null);
    await page.keyboard.press('Alt+ArrowDown');
    await sleep(300);
    await T.shotViewport(page, 'r9-04-keyboard.png');
    rec.record('R9-04 键盘可达取证完成', reached, `Tab次数=${tabCount} list属性=${ariaList ?? '无(datalist 未用或换控件)'}；焦点可见性见截图复核`);
  } catch (e) { rec.record('R9-04 键盘可达取证完成', false, String(e).slice(0, 160)); }

  // ============ L-01 桌面 1280×900 设置页截图 ============
  try {
    await shot(page, 'l01-desktop-settings.png');
    rec.record('L-01 桌面截图取证完成', true, '见 l01-desktop-settings.png');
  } catch (e) { rec.record('L-01 桌面截图取证完成', false, String(e).slice(0, 160)); }

  // ============ L-02/03 窄窗口 390×844 ============
  try {
    const narrow = await ctx.newPage();
    await narrow.setViewportSize({ width: 390, height: 844 });
    await narrow.goto(`chrome-extension://${extId}/options.html`);
    await narrow.waitForLoadState('domcontentloaded');
    await sleep(600);
    const overflow = await narrow.evaluate(() => document.documentElement.scrollWidth);
    await shot(narrow, 'l02-narrow-390.png');
    // 折叠入口可用性（若有配置）——当前种子 1 份，无折叠；仅验证导航可达
    const navVisible = await narrow.locator('.settings-nav').first().isVisible().catch(() => false);
    // 键盘 Tab 焦点截图
    await narrow.keyboard.press('Tab');
    await narrow.keyboard.press('Tab');
    await sleep(200);
    await T.shotViewport(narrow, 'l03-narrow-focus.png');
    rec.record('L-02/03 窄窗口取证完成', overflow <= 392 && navVisible, `scrollWidth=${overflow} nav可见=${navVisible}；布局判定见截图复核`);
    await narrow.close();
  } catch (e) { rec.record('L-02/03 窄窗口取证完成', false, String(e).slice(0, 160)); }

  // ============ R11 / L-04 浮窗输入框蓝点复现 ============
  const host = await startHostPage();
  try {
    const hostPage = await ctx.newPage();
    await hostPage.goto(host.url);
    for (let i = 0; i < 24; i++) {
      if (await hostPage.evaluate(() => !!document.getElementById('__pagesquire_host__')).catch(() => false)) break;
      await sleep(250);
    }
    await page.evaluate(async (u) => {
      const tabs = await chrome.tabs.query({ url: u + '*' });
      if (tabs[0]) await chrome.tabs.sendMessage(tabs[0].id, { type: 'ui.show' });
    }, host.url);
    await hostPage.getByTestId('ps-panel').waitFor({ timeout: 8000 });
    await hostPage.bringToFront();
    const psInput = hostPage.locator('[data-testid="ps-composer"]');

    const clipAround = async (loc, name, pad = 48) => {
      const box = await loc.boundingBox();
      if (!box) throw new Error('无法取得输入框位置');
      await hostPage.screenshot({
        path: T.path.join(T.SHOTS, name),
        clip: {
          x: Math.max(0, box.x - pad),
          y: Math.max(0, box.y - pad),
          width: Math.min(1280, box.width + pad * 2),
          height: Math.min(900, box.height + pad * 2),
        },
      });
    };

    // 状态 1：初始
    await sleep(400);
    await clipAround(psInput, 'r11-blue-initial.png');
    await T.shotViewport(hostPage, 'l04-panel-full.png');
    // 状态 2：聚焦空值
    await psInput.focus();
    await sleep(400);
    await clipAround(psInput, 'r11-blue-focus.png');
    // 状态 3：输入文本
    await psInput.fill('蓝点复现测试文本');
    await sleep(400);
    await clipAround(psInput, 'r11-blue-typed.png');
    // 状态 4：点击聚焦（真实鼠标路径，可能触发不同浏览器行为）
    await psInput.click();
    await sleep(400);
    await clipAround(psInput, 'r11-blue-clicked.png');
    // 对照：普通页面 input 同状态
    const plain = hostPage.locator('#plain-input');
    await plain.scrollIntoViewIfNeeded();
    await plain.focus();
    await sleep(300);
    await clipAround(plain, 'r11-blue-plain-input.png');

    // DOM/CSS 线索收集（辅助定位）
    const diag = await hostPage.evaluate(() => {
      const host = document.getElementById('__pagesquire_host__');
      const root = host && host.shadowRoot;
      if (!root) return { shadow: false };
      const input = root.querySelector('.ps-input');
      if (!input) return { shadow: true, input: false };
      const cs = getComputedStyle(input);
      return {
        shadow: true, input: true,
        caretColor: cs.caretColor, outline: cs.outline, boxShadow: cs.boxShadow,
        before: getComputedStyle(input, '::before').content,
        after: getComputedStyle(input, '::after').content,
        value: input.value, focused: root.activeElement === input,
      };
    });
    rec.record('R11-01 蓝点取证完成', true,
      `四状态+对照截图已存（initial/focus/typed/clicked/plain-input）；DOM线索=${JSON.stringify(diag).slice(0, 220)}；判定=人工复核，无法复现时如实记录`);
  } catch (e) { rec.record('R11-01 蓝点取证完成', false, String(e).slice(0, 200)); }
  await host.server.close();
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-t8-visual'));
process.exit(rec.finish() ? 0 : 1);
