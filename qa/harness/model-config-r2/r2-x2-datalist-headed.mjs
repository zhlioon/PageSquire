// R9-02 headed 系统级截屏：headless 下浏览器原生 datalist 弹层不渲染，改用 headed 窗口 + 全屏截屏取证
// 判定=人工复核截图；DOM 唯一性已由 r2-t5 R9-01 断言。
import { spawn } from 'node:child_process';
import * as T from './lib-r2.mjs';

const sleep = T.sleep;
const OUT = 'r9-02-headed-screen.png';

function sysShot(outPath) {
  return new Promise((resolve) => {
    const ps = spawn('powershell.exe', [
      '-NoProfile', '-Command',
      `Add-Type -AssemblyName System.Windows.Forms,System.Drawing;` +
      `$b=[System.Windows.Forms.SystemInformation]::VirtualScreen;` +
      `$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height;` +
      `$g=[System.Drawing.Graphics]::FromImage($bmp);` +
      `$g.CopyFromScreen($b.X,$b.Y,0,0,$bmp.Size);` +
      `$bmp.Save('${outPath.replace(/\\/g, '/')}');` +
      `echo done`,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    ps.stdout.on('data', (d) => (out += d));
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
  const ok1 = await sysShot(T.path.join(T.SHOTS, OUT));
  console.log('展开截图(双击):', ok1 ? 'saved' : 'failed');
  // Alt+Down 再拍一张
  await page.keyboard.press('Alt+ArrowDown');
  await sleep(1200);
  const ok2 = await sysShot(T.path.join(T.SHOTS, 'r9-02-headed-altdown.png'));
  console.log('展开截图(Alt+Down):', ok2 ? 'saved' : 'failed');
} finally {
  await ctx.close().catch(() => {});
}
process.exit(0);
