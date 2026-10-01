// 微诊断：扩展重载瞬间旧标签页的浮窗宿主/脚本状态
import * as L from './lib.mjs';

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8787/a.html');
  await page.waitForTimeout(1500);
  // 面板可能自动展开（autoExpand）——直接用现状（要面板开着才能测横幅）
  const panelOpen = (await page.getByTestId('ps-panel').count()) === 1;
  console.log('panel open before reload:', panelOpen);
  if (!panelOpen) {
    await page.getByTestId('ps-ball').click();
    await page.waitForTimeout(500);
    console.log('panel open after click:', (await page.getByTestId('ps-panel').count()) === 1);
  }

  const rel = await ctx.newPage();
  await rel.goto(`edge://extensions/?id=${extId}`);
  await rel.waitForTimeout(800);
  await rel.evaluate((id) => new Promise((r) => chrome.developerPrivate.reload(id, { failQuietly: true }, () => r())), extId);
  await rel.close().catch(() => {});

  for (const wait of [500, 1500, 3000, 6000, 11000]) {
    await page.waitForTimeout(wait === 500 ? 500 : wait - 500 > 0 ? 0 : 0);
    const st = await page.evaluate(() => {
      const host = document.getElementById('__pagesquire_host__');
      const sr = host?.shadowRoot;
      return {
        hostExists: !!host,
        hostHidden: host?.hasAttribute('data-hidden') ?? null,
        shadowHTML: sr ? sr.innerHTML.length : -1,
        runtimeId: typeof chrome !== 'undefined' && chrome.runtime ? chrome.runtime.id : 'NO-RUNTIME',
      };
    }).catch((e) => 'EVAL-ERR: ' + String(e).slice(0, 80));
    console.log(`t+${wait}ms:`, JSON.stringify(st));
    await page.waitForTimeout(500);
  }
  await L.shot(page, 'fix4orphan-final.png');
} finally {
  await ctx.close().catch(() => {});
  process.exit(0);
}
