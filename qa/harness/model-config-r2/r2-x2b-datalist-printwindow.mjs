// R9-02 headed 复拍 v2：PrintWindow 只截 QA Edge 窗口自身内容（不拍用户桌面，防泄漏）
// 按命令行含 edge-profile 找 QA 实例 PID → MainWindowHandle → PrintWindow(PW_RENDERFULLCONTENT)
import { spawn } from 'node:child_process';
import * as T from './lib-r2.mjs';

const sleep = T.sleep;
// profile 含 "edge-profile" 才能被窗口查找匹配
process.env.PS_QA_PROFILE = T.path.join(T.ROOT, 'qa', 'tmp', 'r2-edge-profile-visual');

function shotWindow(outPath) {
  return new Promise((resolve) => {
    const ps = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      T.path.join(T.ROOT, 'qa', 'harness', 'model-config-r2', 'winshot.ps1'),
      outPath,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    ps.stdout?.on('data', (d) => (out += d));
    ps.on('error', () => resolve(false));
    ps.on('close', () => resolve(out.includes('done')));
  });
}

const ctx = await T.launchR2Headed({ fresh: true, width: 1280, height: 900 });
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);
  await T.clearModelStorage(page);
  await T.seedProfiles(page, [{ id: 'p-h', name: 'H', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/h', apiKey: 'sk-h', model: 'm-h' }]);
  await T.seedSettings(page, { llmBaseUrl: 'http://127.0.0.1:9/h', llmApiKey: 'sk-h', llmModel: 'm-h', llmProtocol: 'chat-completions' });
  await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-h' } }));
  await page.reload();
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
  await page.getByTestId('llm-base-url').fill('https://api.minimax.cn/v1');
  await page.getByTestId('llm-base-url').blur();
  await sleep(400);
  await page.bringToFront();
  const modelInput = page.getByTestId('llm-model');
  await modelInput.click({ clickCount: 2 });
  await sleep(1200);
  console.log('双击展开:', (await shotWindow(T.path.join(T.SHOTS, 'r9-02-headed-win.png'))) ? 'saved' : 'NO-WINDOW');
  await page.keyboard.press('Alt+ArrowDown');
  await sleep(1200);
  console.log('Alt+Down:', (await shotWindow(T.path.join(T.SHOTS, 'r9-02-headed-win2.png'))) ? 'saved' : 'NO-WINDOW');
} finally {
  await ctx.close().catch(() => {});
}
process.exit(0);
