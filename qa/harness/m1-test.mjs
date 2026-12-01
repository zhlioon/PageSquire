// M1 真机验收：设置保存/回读、连接测试、REST 真实写入测试 md
import fs from 'node:fs';
import path from 'node:path';
import { launchEdge, getExtId, openExtPage, shot, makeRecorder, readRestApiKey, readRestPort, readLlmApiKey, VAULT, QA_DIR } from './lib.mjs';

const rec = makeRecorder('m1');

/** A3 options 就绪：新 profile 首开是三步向导（opt-wizard）——跳过到主设置页 */
async function waitOptionsReady(ctrl) {
  // 新 profile 首开=三步向导；预置 ps.wizardDone（等价旧共享 profile 的已完成状态）
  await ctrl.evaluate(async () => {
    const cur = await chrome.storage.local.get('ps.wizardDone');
    if (!cur['ps.wizardDone']) await chrome.storage.local.set({ 'ps.wizardDone': true });
  });
  await ctrl.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  await ctrl.waitForTimeout(600);
  await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
}
const restKey = readRestApiKey();
const llmKey = readLlmApiKey();

const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  console.log('extension id:', extId);
  const page = await openExtPage(ctx, extId, 'options.html');

  // 1. 设置页打开
  await waitOptionsReady(page);
  await shot(page, 'm1-01-options-initial.png');
  rec.record('options-open', true);

  // 2. 填写全部配置
  const llmBase = 'https://open.bigmodel.cn/api/paas/v4';
  await page.getByTestId('settings-nav-model').click(); // A3：LLM 字段在「AI 模型」分类
  await page.locator('[data-testid=llm-base-url]').fill(llmBase);
  await page.locator('[data-testid=llm-api-key]').fill(llmKey);
  await page.locator('[data-testid=llm-model]').fill('glm-5.3-flash');
  await page.getByTestId('settings-nav-obsidian').click(); // A3：REST 配置在 Obsidian 分类
  await page.locator('[data-testid=rest-port]').fill(String(readRestPort()));
  await page.locator('[data-testid=rest-api-key]').fill(restKey);
  // 阶段三适配：目录/规则字段在「高级设置」折叠区内，先展开（语义不变）
  await page.getByTestId('settings-nav-obsidian').click(); // A3：REST 配置在 Obsidian 分类
  await page.waitForTimeout(300);
  await page.getByTestId('settings-nav-notes').click(); // A3：noteDir 在「笔记与归档」分类
  await page.locator('[data-testid=note-dir]').fill('11_Generate/');
  const tagRulesGone = (await page.locator('[data-testid=tag-rules-path]').count()) === 0;
  rec.record('tag-rules-removed', tagRulesGone, `tagRulesGone=${tagRulesGone}`);
  await page.getByTestId('settings-nav-conversation').click(); // A3：保留天数在「对话与通知」分类
  await page.locator('[data-testid=retention-days]').fill('30');
  await page.locator('[data-testid=auto-expand]').check();
  await shot(page, 'm1-02-options-filled.png');

  // 3. 连接测试（冷启动浏览器首个 fetch 可能需要数秒，放宽等待）
  await page.getByTestId('settings-nav-obsidian').click(); // btn-test 在 Obsidian 分类
  await page.locator('[data-testid=btn-test]').click();
  await page.getByText('连接成功').waitFor({ timeout: 20000 });
  await shot(page, 'm1-03-test-connection-ok.png');
  rec.record('rest-connection-test', true);

  // 4. 保存（首次会弹出 optional host permission 气泡 → UIA 点击允许；已授权过则直接完成）
  await page.locator('[data-testid=btn-save]').click();
  // 无头环境权限气泡 Promise 可能永不 settle——产品侧 10s 超时后按未授予继续保存
  // （文案「已保存，但注意：…」），这里轮询两种保存回执，总等待覆盖超时时长
  let savedShown = false;
  for (let i = 0; i < 14 && !savedShown; i++) {
    await page.waitForTimeout(1000);
    savedShown = await page
      .getByText('已保存')
      .first()
      .isVisible()
      .catch(() => false);
  }
  if (!savedShown) await grantPermissionBubble().catch(() => {});
  await page.waitForTimeout(500);
  await shot(page, 'm1-04-after-save.png');
  rec.record('settings-saved', savedShown, `saved=${savedShown}`);

  // 5. 回读：重开设置页验证全部字段。ps.settings 未落盘时直接 FAIL——后续 PUT 会
  // 拿默认端口 27124 段（27123=用户日常 Obsidian 真插件）误打真实库，必须先拦下
  const page2 = await openExtPage(ctx, extId, 'options.html');
  await waitOptionsReady(page2);
  const readback = await page2.evaluate(async () => {
    const v = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    return v;
  });
  if (readback?.restPort !== readRestPort()) {
    rec.record('settings-readback', false, `restPort=${readback?.restPort} 未落盘(期望 ${readRestPort()})，中止 PUT 防误打真实库`);
    throw new Error(`settings not persisted (restPort=${readback?.restPort})`);
  }
  const expectFields = {
    llmBaseUrl: llmBase,
    llmModel: 'glm-5.3-flash',
    restPort: readRestPort(),
    noteDir: '11_Generate/',
    sessionRetentionDays: 30,
    autoExpand: true,
  };
  let rbOk = true;
  const rbDetail = [];
  for (const [k, v] of Object.entries(expectFields)) {
    const ok = readback?.[k] === v;
    rbOk = rbOk && ok;
    if (!ok) rbDetail.push(`${k}=${readback?.[k]}(want ${v})`);
  }
  const keyOk = readback?.llmApiKey === llmKey && readback?.restApiKey === restKey;
  await shot(page2, 'm1-05-options-readback.png');
  rec.record('settings-readback', rbOk && keyOk, rbDetail.join('; '));

  // 6. 经扩展 SW 真实写入测试 md（中文路径 + 中文文件名）
  const noteRel = `${QA_DIR}/M1-连接测试.md`;
  const putResult = await page2.evaluate(async (args) => {
    const res = await chrome.runtime.sendMessage({
      type: 'rest.putNote',
      path: args.path,
      content: args.content,
    });
    return res;
  }, { path: noteRel, content: '---\ntitle: M1 连接测试\nsource: PageSquire QA\n---\n\n# M1 连接测试\n\n这是书童 M1 里程碑的写入验证文件（中文路径编码测试）。\n' });
  const fileOnDisk = fs.existsSync(path.join(VAULT, putResult?.path ?? noteRel)) && /M1-连接测试/.test(putResult?.path ?? noteRel);
  console.log('PUT-RESULT:', JSON.stringify(putResult).slice(0,200));
  rec.record('rest-write-md', putResult?.ok === true && fileOnDisk, `resp.ok=${putResult?.ok}, onDisk=${fileOnDisk}, msg=${(putResult?.message??'').slice(0,60)}, path=${noteRel}`);
  await shot(page2, 'm1-06-after-putnote.png');

  // 7. 错误路径：错误端口探测应给出引导性错误（不写盘，仅验证报错）
  const badProbe = await page2.evaluate(async () => {
    const stored = (await chrome.storage.local.get('ps.settings'))['ps.settings'];
    if (!stored) return { skip: true };
    const backup = stored.restPort;
    stored.restPort = 29999;
    await chrome.storage.local.set({ 'ps.settings': stored });
    const r = await chrome.runtime.sendMessage({ type: 'rest.probe' });
    stored.restPort = backup;
    await chrome.storage.local.set({ 'ps.settings': stored });
    return r;
  });
  rec.record('rest-probe-bad-port', badProbe?.ok === false && /无法连接/.test(badProbe?.message ?? ''), String(badProbe?.message ?? '').slice(0, 80));

  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch {}
  process.exit(2);
}

process.exit(rec.finish() ? 0 : 1);

/** UIA 点击扩展权限气泡的允许（仅限 QA 专用 Edge 实例） */
async function grantPermissionBubble() {
  const { execFile } = await import('node:child_process');
  const path = await import('node:path');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, 'grant-bubble.ps1')],
      { timeout: 20000 },
      (err, stdout) => {
        console.log('GRANT:', (stdout || '').trim() || (err ? err.message : ''));
        resolve();
      },
    );
  });
}
