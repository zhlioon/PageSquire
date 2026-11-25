// R2 验收套件 t7：存量兼容（C-02/C-03，C-01=t1 R1-04）+ 切换不打断已启动调用（G-04）+ 验证 chip（G-06）
// 对应 CHECKLIST：C-02、C-03、G-04、G-06
import http from 'node:http';
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-t7-compat-switch');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;

/** 极简宿主页（127.0.0.1，content script 注入范围） */
function startHostPage() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>QA 宿主页</title></head><body><h1>QA</h1><p>test host page</p></body></html>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

const ctx = await T.launchR2();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ============ C-02 多档案 + activeId 升级保持 ============
  try {
    const P = [
      { id: 'p-c1', name: '兼容一', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/c1', apiKey: 'sk-c1', model: 'm-c1' },
      { id: 'p-c2', name: '兼容二', provider: '自定义', protocol: 'responses', baseUrl: 'http://127.0.0.1:9/c2', apiKey: 'sk-c2', model: 'm-c2' },
      { id: 'p-c3', name: '兼容三', provider: '自定义', protocol: 'messages', baseUrl: 'http://127.0.0.1:9/c3', apiKey: 'sk-c3', model: 'm-c3' },
    ];
    await T.clearModelStorage(page);
    await T.seedProfiles(page, P);
    await T.seedSettings(page, { llmBaseUrl: P[1].baseUrl, llmApiKey: P[1].apiKey, llmModel: P[1].model, llmProtocol: P[1].protocol });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-c2' } }));
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(500);
    const all = await T.readLocalAll(page);
    const meta = all['ps.modelProfiles.meta'] ?? {};
    const local = all['ps.modelProfiles.local'] ?? [];
    const url = await page.getByTestId('llm-base-url').inputValue();
    rec.record('C-02 多档案与activeId保持', local.length === 3 && meta.activeId === 'p-c2' && url === 'http://127.0.0.1:9/c2',
      `档案=${local.length} activeId=${meta.activeId} 表单URL=${url}`);
  } catch (e) { rec.record('C-02 多档案与activeId保持', false, String(e).slice(0, 160)); }

  // ============ C-03 本机档案（sync=false）升级保留 ============
  try {
    const P = [{ id: 'p-local', name: '本机配置', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/local', apiKey: 'sk-local', model: 'm-local' }];
    await T.clearModelStorage(page);
    await T.seedProfiles(page, P, { sync: false, pendingConsent: false });
    await T.seedSettings(page, { llmBaseUrl: P[0].baseUrl, llmApiKey: P[0].apiKey, llmModel: P[0].model, llmProtocol: P[0].protocol });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-local', pendingConsent: false } }));
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(500);
    const all = await T.readLocalAll(page);
    const meta = all['ps.modelProfiles.meta'] ?? {};
    const local = all['ps.modelProfiles.local'] ?? [];
    const url = await page.getByTestId('llm-base-url').inputValue();
    rec.record('C-03 本机档案升级保留', local.length === 1 && meta.sync === false && url === P[0].baseUrl,
      `档案=${local.length} sync=${meta.sync} URL=${url}`);
  } catch (e) { rec.record('C-03 本机档案升级保留', false, String(e).slice(0, 160)); }

  // ============ G-06 验证 chip 三态 ============
  const mockOk = await T.startLlmMock({ mode: 'ok' });
  try {
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [{ id: 'p-g6', name: 'G6', provider: '自定义', protocol: 'chat-completions', baseUrl: mockOk.url, apiKey: 'sk-g6', model: 'm-g6' }]);
    await T.seedSettings(page, { llmBaseUrl: mockOk.url, llmApiKey: 'sk-g6', llmModel: 'm-g6', llmProtocol: 'chat-completions' });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-g6' } }));
    await page.evaluate(() => chrome.storage.local.remove('ps.verifyState'));
    await page.reload();
    await page.getByTestId('btn-llm-test').waitFor({ timeout: 8000 });
    const idleChip = await page.getByTestId('verify-idle-llm').textContent().catch(() => null);
    await page.getByTestId('btn-llm-test').click();
    let verified = null;
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      verified = await page.getByTestId('verify-llm').textContent().catch(() => null);
      if (verified && /已验证/.test(verified)) break;
    }
    await page.getByTestId('llm-base-url').fill(mockOk.url + '/x');
    await sleep(400);
    const chipText = await page.locator('[data-testid="verify-llm"], .verification').first().textContent().catch(() => '');
    rec.record('G-06 验证chip三态', /尚未测试/.test(idleChip ?? '') && /已验证/.test(verified ?? '') && /待重新验证/.test(chipText ?? ''),
      `idle=${JSON.stringify(idleChip)} verified=${JSON.stringify(verified)} stale=${JSON.stringify(chipText)}`);
  } catch (e) { rec.record('G-06 验证chip三态', false, String(e).slice(0, 160)); }

  // ============ G-04 切换模型不打断已启动调用 ============
  const host = await startHostPage();
  try {
    const mockSlow = await T.startLlmMock({ mode: 'slow' });
    const mockFast = await T.startLlmMock({ mode: 'ok' });
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [
      { id: 'p-slow', name: '慢配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mockSlow.url, apiKey: 'sk-slow', model: 'm-slow' },
      { id: 'p-fast', name: '快配置', provider: '自定义', protocol: 'chat-completions', baseUrl: mockFast.url, apiKey: 'sk-fast', model: 'm-fast' },
    ]);
    await T.seedSettings(page, { llmBaseUrl: mockSlow.url, llmApiKey: 'sk-slow', llmModel: 'm-slow', llmProtocol: 'chat-completions' });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-slow' } }));
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });

    // 打开宿主页并唤出浮窗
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

    // 发起慢流提问
    await hostPage.locator('[data-testid="ps-composer"]').fill('慢流测试问题');
    await hostPage.getByTestId('btn-send').click();
    // 等待回答开始出现
    let started = false;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const sessions = await T.L.readSessionsMap(page);
      const msgs = Object.values(sessions).flatMap((s) => s.messages ?? []);
      const last = msgs.filter((m) => m.role === 'assistant').at(-1);
      if (last && (last.content ?? '').includes('回答开始')) { started = true; break; }
    }
    // 回答进行中：切换当前配置到快配置
    await page.bringToFront();
    const rowFast = page.locator('.test-line, [data-testid^="profile-card"], [class*="profile"]', { hasText: '快配置' }).first();
    await rowFast.getByRole('button', { name: /^切换$/ }).click();
    await sleep(1000);
    const meta = ((await T.readLocalAll(page))['ps.modelProfiles.meta']) ?? {};
    // 等慢流完成（8s 延迟 + 余量）
    let finishedText = '';
    for (let i = 0; i < 50; i++) {
      await sleep(400);
      const sessions = await T.L.readSessionsMap(page);
      const msgs = Object.values(sessions).flatMap((s) => s.messages ?? []);
      const last = msgs.filter((m) => m.role === 'assistant').at(-1);
      if (last && (last.content ?? '').length > 0 && !/停止|已停止|失败|错误/.test(last.content ?? '') && (last.content ?? '').includes('回答开始')) {
        finishedText = last.content;
        // 内容应包含收尾词（finish 后 mock 不追加；以完成标志：消息不再增长的下一轮确认）
      }
    }
    // 稳定性确认：两轮内容一致
    await sleep(1200);
    const sessions2 = await T.L.readSessionsMap(page);
    const last2 = Object.values(sessions2).flatMap((s) => s.messages ?? []).filter((m) => m.role === 'assistant').at(-1);
    const stable = last2 && last2.content === finishedText && finishedText.includes('回答开始');
    await shot(hostPage, 'g04-not-interrupted.png');
    rec.record('G-04 切换不打断已启动调用', started && meta.activeId === 'p-fast' && stable,
      `开始=${started} 切换后activeId=${meta.activeId} 完成内容=${JSON.stringify((finishedText || '').slice(0, 40))} 稳定=${stable}`);
    await mockSlow.close();
    await mockFast.close();
  } catch (e) { rec.record('G-04 切换不打断已启动调用', false, String(e).slice(0, 200)); }
  await host.server.close();
  await mockOk.close();
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-t7-compat-switch'));
process.exit(rec.finish() ? 0 : 1);
