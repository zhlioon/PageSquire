// opt-env-check.mjs —— 环境基线核验（只读探测，不测产品功能）
// 1. 系统 Edge 版本（UA）与扩展加载（getExtId 含 developerPrivate.reload）
// 2. B 站登录态：document.cookie 是否含 DedeUserID（只记录 是/否，不输出 cookie 值）
// 3. 测试库 REST 探测（27224）
import * as L from './lib.mjs';

const out = { edge: null, extId: null, biliLogin: null, rest: null };
const ctx = await L.launchEdge();
try {
  out.edge = ctx.browser().version();
  console.log('Edge/Chromium version:', out.edge);
  out.extId = await L.getExtId(ctx);
  console.log('extension loaded, id:', out.extId);

  // B 站登录态
  const bili = await ctx.newPage();
  try {
    await bili.goto('https://www.bilibili.com', { timeout: 45000, waitUntil: 'domcontentloaded' });
    await bili.waitForTimeout(3000);
    const hasDede = await bili.evaluate(() => document.cookie.includes('DedeUserID'));
    out.biliLogin = hasDede ? 'YES (DedeUserID present)' : 'NO (DedeUserID absent)';
  } catch (e) {
    out.biliLogin = 'PROBE-ERROR: ' + String(e).slice(0, 80);
  }
  console.log('bilibili login (DedeUserID):', out.biliLogin);
  await bili.close().catch(() => {});

  // 测试库 REST
  const res = await fetch(`http://127.0.0.1:${L.readRestPort()}/vault/`, {
    headers: { Authorization: `Bearer ${L.readRestApiKey()}` },
  }).catch(() => null);
  out.rest = res ? res.status : 'unreachable';
  console.log('test vault REST /vault/:', out.rest);

  await ctx.close();
} catch (e) {
  console.error('ENV-CHECK ERROR:', e);
  await ctx.close().catch(() => {});
  process.exit(1);
}
process.exit(0);
