import * as L from './lib.mjs';

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const page = await L.openExtPage(ctx, extId, 'options.html');
  page.on('console', (m) => console.log('[page]', m.type(), m.text().slice(0, 300)));
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
  await page.getByText('书童 PageSquire · 设置').waitFor({ timeout: 5000 });
  const restKey = L.readRestApiKey();
  await page.locator('[data-testid=rest-port]').fill('27123');
  await page.locator('[data-testid=rest-api-key]').fill(restKey);
  await page.locator('[data-testid=btn-test]').click();
  await page.waitForTimeout(9000);
  const state = await page.evaluate(async () => {
    const tr = document.querySelector('.test-result');
    const btn = document.querySelector('[data-testid=btn-test]');
    let raw = 'n/a';
    try {
      const r = await fetch('http://127.0.0.1:27123/vault/', { headers: { Authorization: 'Bearer x' } });
      raw = 'HTTP ' + r.status;
    } catch (e) {
      raw = 'ERR ' + (e instanceof Error ? e.message : String(e));
    }
    return {
      resultText: tr ? tr.textContent : null,
      btnText: btn ? btn.textContent : null,
      raw,
    };
  });
  console.log('STATE', JSON.stringify(state));
  await ctx.close();
} catch (e) {
  console.error('ERR', e);
  try { await ctx.close(); } catch {}
  process.exit(1);
}
