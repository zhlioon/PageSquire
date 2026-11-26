// R5 套件 t5（负责人执行期补充）：快捷键冲突提示无 ✗ 前缀（D 组补充验证）。
// 背景：开发自测只覆盖了保存回执符号（场景 f），快捷键冲突提示（App.tsx ShortcutsCard
// hk-err）未做 DOM 级验证。本脚本触发一次「与另一动作冲突」场景：
// 对「新对话」发起键位录制，按下「复制最后一条回复」的生效键 Alt+C（默认键位）→
// 就地提示「与「复制最后一条回复」冲突」→ 断言提示文本无 ✓/✗ 装饰前缀。
import * as T from './lib-r5.mjs';

const rec = T.makeRecorder('r5-t5-hotkey-conflict');
const sleep = T.sleep;

const ctx = await T.launchR5();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptionsPastWizard(ctx, extId);

  // 切「快捷键」分类
  await page.getByTestId('settings-nav-shortcuts').click();
  await sleep(400);
  await page.getByTestId('shortcut-list').waitFor({ timeout: 8000 });

  // 读取两个动作的当前键位显示（默认态）
  const keyNewChat = ((await page.getByTestId('hk-key-newChat').textContent()) ?? '').trim();
  const keyCopy = ((await page.getByTestId('hk-key-copyLastReply').textContent()) ?? '').trim();
  if (!keyCopy || keyCopy === '已禁用') {
    rec.record('D4 快捷键冲突提示无✓✗前缀', false, `前置失败：copyLastReply 键位=${keyCopy}（非默认 Alt+C）`);
  } else {
    // 对「新对话」发起录制，按下 copyLastReply 的生效键 → 应触发冲突提示
    await page.getByTestId('hk-key-newChat').click();
    await sleep(300);
    const recording = /按下新组合键/.test(((await page.getByTestId('hk-key-newChat').textContent()) ?? '').trim());
    if (!recording) throw new Error('前置失败：未进入录制态');
    await page.keyboard.press('Alt+C');
    await page.getByTestId('hk-err').waitFor({ timeout: 4000 });
    await sleep(200);
    const errText = ((await page.getByTestId('hk-err').textContent()) ?? '').trim();
    const errStyle = await page.getByTestId('hk-err').evaluate((el) => {
      const cs = getComputedStyle(el);
      return { color: cs.color, cls: el.className };
    });
    const noDeco = !T.hasDeco(errText);
    const mentionsConflict = /冲突/.test(errText) && /复制最后一条回复/.test(errText);
    rec.record('D4 快捷键冲突提示无✓✗前缀（文本与语义齐全）', noDeco && mentionsConflict,
      `新对话原键=${keyNewChat} 冲突键=${keyCopy} 提示=${JSON.stringify(errText)} ` +
      `含装饰=${!noDeco} 样式=${JSON.stringify(errStyle)}`);
    await T.shot(page, 'd4-hotkey-conflict.png');
    // 收尾：Esc 取消录制，不落任何改动
    await page.keyboard.press('Escape');
    await sleep(300);
  }
} catch (e) {
  rec.record('D4 快捷键冲突提示无✓✗前缀（文本与语义齐全）', false, String(e).slice(0, 300));
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
