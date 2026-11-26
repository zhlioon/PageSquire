// R7 补充证据：B2 弹层四组合特写截图（断言在 r7-t3 已过，本脚本仅补截图证据）
// 组合：local×使用中 / local×非使用中 / sync×使用中 / sync×非使用中（均删 R7配置01，使用中与否由 activeIdx 控制）
import * as T from './lib-r7.mjs';

const rec = T.makeRecorder('r7-t3b-b2-shots');

async function capture(suite, sync, activeIdx, delName, fileName) {
  let ctx;
  try {
    const s = await T.setupSuite({ recorder: rec, suite, width: 1280, height: 900, n: 5, activeIdx, sync });
    ctx = s.ctx;
    const page = s.page;
    const card = T.profileCard(page, new RegExp(delName));
    await T.cardBtn(card, 'profile-delete').dispatchEvent('click');
    await T.sleep(500);
    const info = await T.deleteLayerInfo(page);
    await T.shotViewport(page, fileName);
    rec.record(`B2 截图 ${fileName}（含名=${info ? info.text.includes(delName) : false} 全文=${JSON.stringify((info?.text ?? '').slice(0, 90))}）`, !!info);
    await page.keyboard.press('Escape');
  } catch (e) {
    rec.record(`B2 截图 ${fileName}`, false, String(e).slice(0, 200));
  } finally {
    await ctx?.close().catch(() => {});
  }
}

await capture('b2a', false, 0, 'R7配置01', 't3-b2-local-active.png');
await capture('b2b', false, 1, 'R7配置01', 't3-b2-local-inactive.png');
await capture('b2c', true, 0, 'R7配置01', 't3-b2-sync-active.png');
await capture('b2d', true, 1, 'R7配置01', 't3-b2-sync-inactive.png');

const ok = rec.finish();
process.exit(ok ? 0 : 1);
