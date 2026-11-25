// G-05 向导完成流程独立复现（配合 t1 的 G-05 失败项定位）：
// 全新 profile → 向导 → 跳过 LLM → 跳过 REST → 完成页「开始使用」
// 检查：向导是否退出 / ps.wizardDone 是否标记 / 页面是否有可见错误反馈
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-x1-g05-confirm');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;

const ctx = await T.launchR2();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);
  await T.clearModelStorage(page); // 不写 wizardDone → 进入向导
  await page.reload();
  await sleep(600);
  await page.getByTestId('btn-wizard-skip-llm').click();
  await sleep(300);
  await page.getByTestId('btn-wizard-skip-rest').click();
  await sleep(300);
  const onStep3 = await page.getByTestId('btn-wizard-finish').isVisible().catch(() => false);
  await page.getByTestId('btn-wizard-finish').click();
  await sleep(1200);
  const wizardStill = await page.getByTestId('opt-wizard').count();
  const errVisible = await page.getByText(/请输入有效的|接口地址|错误/).first().isVisible().catch(() => false);
  const bodyText = (await page.textContent('body'))?.slice(0, 400) ?? '';
  const stored = await page.evaluate(async () => (await chrome.storage.local.get('ps.wizardDone'))['ps.wizardDone']);
  await shot(page, 'g05x-after-finish.png');
  rec.record('G-05x 跳过连接后可完成向导', wizardStill === 0 && stored === true,
    `完成页出现=${onStep3} 点击后向导残留=${wizardStill} wizardDone=${stored} 可见错误反馈=${errVisible}；页面片段=${JSON.stringify(bodyText.slice(0, 160))}`);
} finally {
  await ctx.close().catch(() => {});
}
process.exit(rec.finish() ? 0 : 1);
