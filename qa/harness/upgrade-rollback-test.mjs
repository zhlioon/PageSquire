// E 组：升级/回退预演（docs/migration-cutover.md）——QA 独立 profile + 稳定路径原地替换。
// 路径常量 = .scratch/dist-upgrade-path（unpacked 扩展 ID 由该路径派生；换内容不换路径 = ID 不变）。
// 流程：旧版(c931c9e 构建)造数据 → 备份 → 原地替换为 dist-migration → 重启断言数据延续 →
//       恢复备份(回退) → 重启断言仍可用。全程不触碰用户日常 dist。
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import * as L from './lib.mjs';

const rec = L.makeRecorder('upgrade-rollback');
const STAGE = path.join(L.ROOT, '.scratch', 'dist-upgrade-path'); // 稳定加载路径（ID 派生源）
const OLD_SRC = path.join(L.ROOT, '.scratch', 'old-src', 'dist'); // c931c9e 构建
const NEW_SRC = path.join(L.ROOT, 'dist-migration'); // 候选 bbf2fdd 构建
const BACKUP = path.join(L.ROOT, '.scratch', 'dist-backup-pre-migration');
const PROFILE = path.join(L.ROOT, '.scratch', 'tmp-upgrade-profile');

const rmrf = (d) => fs.rmSync(d, { recursive: true, force: true });
const cpDir = (from, to) => fs.cpSync(from, to, { recursive: true });

rmrf(STAGE); cpDir(OLD_SRC, STAGE); // 旧版就位（ID 此时派生并固定）
rmrf(BACKUP); cpDir(STAGE, BACKUP); // 步骤2：备份（预演把备份做在替换前，正式切换同样）
rmrf(PROFILE);

const REL_DIST = path.relative(L.ROOT, STAGE).replaceAll('\\', '/');

async function launchWith(distRel) {
  // 同一 profile、同一 STAGE 路径——扩展 ID 稳定；重启模拟用户重载
  return chromium.launchPersistentContext(PROFILE, {
    channel: 'msedge',
    headless: true,
    viewport: { width: 1280, height: 900 },
    args: [
      `--disable-extensions-except=${path.join(L.ROOT, distRel)}`,
      `--load-extension=${path.join(L.ROOT, distRel)}`,
      '--no-first-run', '--no-default-browser-check', '--disable-popup-blocking', '--lang=zh-CN',
    ],
  });
}

try {
  // ================= 第一幕：旧版造数据 =================
  let ctx = await launchWith(REL_DIST);
  let extId = await L.getExtId(ctx);
  const ID_V1 = extId;
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  const key = L.readLlmApiKey();
  await ctrl.evaluate(async ({ key }) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.t.'));
    rm.push('ps.sessions', 'ps.tasks', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    // 设置（LLM + REST + 偏好）
    await chrome.storage.local.set({
      'ps.wizardDone': true,
      'ps.settings': {
        llmBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', llmApiKey: key, llmModel: 'glm-4.5-flash',
        restPort: 27224, restApiKey: 'qa-rest-key', noteDir: '11_Generate/.ps-qa', autoExpand: false, sessionPerTab: false, // 旧「跨标签接续」语义：直接验证全局 active 会话延续
      },
      'ps.ui': { floatingVisible: false, panelWidth: 420, panelPos: { x: 200, y: 150 } },
    });
  }, { key });
  // 多轮会话（含 subtitleSource 与邮戳消息，覆盖旧数据形态）
  await L.writeSessionRecord(ctrl, {
    id: 'upg-s1', title: '升级前会话一', createdAt: Date.now() - 7200e3, updatedAt: Date.now() - 60e3,
    messages: [
      { role: 'user', content: '旧版第一问', ts: Date.now() - 7100e3, stamp: { title: '旧页面', url: 'https://example.com/old', text: '旧正文', mode: 'page', chars: 8, truncated: false } },
      { role: 'assistant', content: '旧版第一答', ts: Date.now() - 7000e3 },
      { role: 'user', content: '旧版第二问', ts: Date.now() - 6000e3 },
      { role: 'assistant', content: '旧版第二答', ts: Date.now() - 5000e3 },
    ],
    subtitleSource: { url: 'https://www.bilibili.com/video/BV1UPGRADE01', bvid: 'BV1UPGRADE01', title: '升级前字幕视频', lang: '中文（自动生成）', text: '[00:00] 旧字幕行', lines: 1, chars: 8, truncated: false, fetchedAt: Date.now() - 4000e3 },
  });
  // 任务三态
  const n = Date.now();
  await L.writeTaskRecord(ctrl, { id: 'upg-review', kind: 'chat', bvid: '', page: 1, title: '升级前待确认任务', status: 'review', createdAt: n - 3000, updatedAt: n - 2000, attempts: 1, sourceUrl: 'https://example.com/u', noteBody: 'review 正文', draftTags: ['旧标签'], draftLinks: [] });
  await L.writeTaskRecord(ctrl, { id: 'upg-done', kind: 'bili', bvid: 'BV1UPDONE1', page: 1, title: '升级前完成任务', status: 'done', notePath: '11_Generate/.ps-qa/升级前完成任务.md', createdAt: n - 9000, updatedAt: n - 8000, attempts: 1, pageUrl: 'https://www.bilibili.com/video/BV1UPDONE1', noteBody: 'done 正文', draftTags: [], draftLinks: [] });
  await L.writeTaskRecord(ctrl, { id: 'upg-failed', kind: 'bili', bvid: 'BV1UPFAIL1', page: 1, title: '升级前失败任务', status: 'failed', error: '旧错误：无法连接', createdAt: n - 6000, updatedAt: n - 5000, attempts: 1, pageUrl: 'https://www.bilibili.com/video/BV1UPFAIL1' });
  await ctrl.evaluate(async () => { await chrome.storage.local.set({ 'ps.activeSessionId': 'upg-s1' }); });
  const oldCounts = await ctrl.evaluate(async () => ({
    sessions: ((await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? []).length,
    tasks: ((await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? []).length,
  }));
  rec.record('E1-旧版造数据', oldCounts.sessions === 1 && oldCounts.tasks === 3, JSON.stringify(oldCounts));
  await ctrl.close(); await ctx.close();

  // ================= 第二幕：原地替换为新版（路径不变 → ID 不变） =================
  rmrf(STAGE); cpDir(NEW_SRC, STAGE);
  ctx = await launchWith(REL_DIST);
  extId = await L.getExtId(ctx);
  rec.record('E2a-扩展ID不变', extId === ID_V1, `${ID_V1} → ${extId}`);
  const ctrl2 = await L.openExtPage(ctx, extId, 'options.html');

  // 升级断言：旧会话可读可续、任务记录与状态完整、设置与密钥保留
  const upg = await ctrl2.evaluate(async () => {
    const sessions = (await chrome.storage.local.get('ps.sessions'))['ps.sessions'] ?? [];
    const s1 = (await chrome.storage.local.get('ps.s.upg-s1'))['ps.s.upg-s1'];
    const tasks = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? [];
    const t = {};
    for (const id of ['upg-review', 'upg-done', 'upg-failed']) {
      t[id] = (await chrome.storage.local.get('ps.t.' + id))['ps.t.' + id];
    }
    const st = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
    return {
      sessionsLen: sessions.length, msgs: s1?.messages?.length, hasSub: !!s1?.subtitleSource,
      stamp: !!s1?.messages?.[0]?.stamp?.title,
      tasksLen: tasks.length,
      review: t['upg-review']?.status, done: t['upg-done']?.status, failed: t['upg-failed']?.status,
      donePath: t['upg-done']?.notePath, failedErr: t['upg-failed']?.error,
      keyKept: !!st.llmApiKey, model: st.llmModel, noteDir: st.noteDir,
      panelW: ui.panelWidth, panelPos: ui.panelPos,
      active: (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'],
    };
  });
  rec.record('E2b-会话延续', upg.sessionsLen === 1 && upg.msgs === 4 && upg.hasSub && upg.stamp,
    JSON.stringify({ sessions: upg.sessionsLen, msgs: upg.msgs, sub: upg.hasSub, stamp: upg.stamp }));
  rec.record('E2c-任务三态完整', upg.tasksLen === 3 && upg.review === 'review' && upg.done === 'done' && upg.failed === 'failed' && !!upg.donePath && !!upg.failedErr,
    JSON.stringify({ tasks: upg.tasksLen, review: upg.review, done: upg.done, failed: upg.failed, donePath: upg.donePath, err: upg.failedErr }));
  rec.record('E2d-设置与密钥保留', upg.keyKept && upg.model === 'glm-4.5-flash' && upg.noteDir === '11_Generate/.ps-qa' && upg.panelW === 420,
    JSON.stringify({ keyKept: upg.keyKept, model: upg.model, noteDir: upg.noteDir, panelW: upg.panelW, panelPos: upg.panelPos }));

  // 新版 UI 消费旧数据：面板打开旧会话可续聊（浮窗页真机消费）
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1500);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 6000 });
  await p.waitForTimeout(600);
  const oldQ = await p.locator('.question-wrap .question', { hasText: '旧版第一问' }).count();
  const oldA = await p.locator('article.answer .answer-content', { hasText: '旧版第二答' }).count();
  await p.getByTestId('btn-menu').click();
  await p.getByTestId('ps-menu').waitFor({ timeout: 3000 });
  const cnt = await p.getByTestId('ps-menu').locator('.menu-count').innerText().catch(() => ''); // review+failed=2
  await p.getByTestId('btn-menu').click();
  rec.record('E2e-新版浮窗消费旧数据', oldQ === 1 && oldA === 1 && cnt.trim() === '2',
    `旧问=${oldQ} 旧答=${oldA} 菜单计数=${cnt.trim()}(应2=review+failed)`);
  await L.shot(p, 'upgrade-01-new-panel-old-data.png');
  await p.close(); await ctrl2.close(); await ctx.close();

  // ================= 第三幕：回退（恢复备份=旧版）→ 数据仍可用 =================
  rmrf(STAGE); cpDir(BACKUP, STAGE);
  ctx = await launchWith(REL_DIST);
  extId = await L.getExtId(ctx);
  const ctrl3 = await L.openExtPage(ctx, extId, 'options.html');
  const back = await ctrl3.evaluate(async () => {
    const s1 = (await chrome.storage.local.get('ps.s.upg-s1'))['ps.s.upg-s1'];
    const tasks = (await chrome.storage.local.get('ps.tasks'))['ps.tasks'] ?? [];
    const st = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
    return { msgs: s1?.messages?.length, tasks: tasks.length, key: !!st.llmApiKey, panelW: ui.panelWidth };
  });
  rec.record('E3a-回退后ID不变', extId === ID_V1, extId);
  rec.record('E3b-回退后数据可用', back.msgs === 4 && back.tasks === 3 && back.key && back.panelW === 420,
    JSON.stringify(back));
  // 旧版 UI 打开面板消费（旧版选择器：.msg/.ps-input）
  const p3 = await ctx.newPage();
  await p3.bringToFront();
  await p3.goto('https://example.com/', { waitUntil: 'load' });
  await p3.waitForTimeout(1500);
  if ((await p3.getByTestId('ps-panel').count()) !== 1) {
    await p3.getByTestId('ps-ball').click();
  }
  await p3.getByTestId('ps-panel').waitFor({ timeout: 6000 });
  await p3.waitForTimeout(600);
  const oldUiQ = await p3.locator('.msg.user .bubble', { hasText: '旧版第一问' }).count();
  rec.record('E3c-旧版浮窗读同一数据', oldUiQ === 1, `旧版UI旧问=${oldUiQ}`);
  await L.shot(p3, 'upgrade-02-rollback-old-panel.png');
  await p3.close(); await ctrl3.close(); await ctx.close();
} catch (e) {
  rec.record('SUITE-ERROR', false, String(e).slice(0, 200));
} finally {
  // 收尾：清预演产物（profile/备份留档按 cutover 文档；STAGE 清掉避免误会）
  try { process.exitCode = rec.finish() ? 0 : 1; } catch {}
  fs.rmSync(STAGE, { recursive: true, force: true });
}
process.exit(rec.finish() ? 0 : 1);
