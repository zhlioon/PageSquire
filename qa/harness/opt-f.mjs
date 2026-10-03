// opt-f.mjs —— 五项优化验收 · 配置与首次配置组骨架（矩阵 OPT-F1..F13，test-matrix.md §5）
//
// 状态：骨架（阶段三设置向导 testid 未定）。冻结后按主 Agent 通知补全断言：
//   - 分步向导：步骤容器/字段/测试按钮/每步验证状态 testid 待定
//   - 未保存标记/beforeunload 警告：标记元素 testid 待定
//   - 已验证状态持久（"已验证·时间"/"待重新验证"）：状态 testid + storage 字段待定
//   - 高级设置折叠区：折叠容器 testid 待定
//   - 数据发送范围说明：文案断言（页面文本）
// 用法：node opt-f.mjs [--only=F1,F4]
//   F1-F7 走真测试库 REST（27224，只读探测+可选写入测试目录）；F8-F13 为老套件回归调度占位。
import { spawn } from 'node:child_process';
import path from 'node:path';
import * as L from './lib.mjs';

const onlyArg = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7);
const ONLY = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim().toUpperCase())) : null;
const RUN = (id) => !ONLY || ONLY.has(id.toUpperCase());
const rec = L.makeRecorder('opt-f');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { stdio: 'ignore' });
await sleep(1200);
const LIVE_REST = { port: L.readRestPort(), key: L.readRestApiKey() };
const ctx = await L.launchEdge();

try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');

  /** 干净配置（清全部 ps.* 设置与数据——向导用例必需） */
  const wipeAll = () =>
    ctrl.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      const rm = Object.keys(all).filter((k) => k.startsWith('ps.'));
      await chrome.storage.local.remove(rm);
    });

  // ============ F1 干净配置 → 分步向导走完 ============
  if (RUN('F1')) {
    await wipeAll();
    await ctrl.reload();
    await ctrl.waitForLoadState('domcontentloaded');
    await sleep(800);
    // TODO(冻结后)：向导步骤 testid——①LLM（base/key/model+测试）②Obsidian（端口/key+测试）③完成；
    //   逐步填入（LLM 用 .env 真实 key，REST 用测试库 27224+key）断言每步验证状态 → 完成后进常规设置页
    const bodyText = await ctrl.evaluate(() => document.body.innerText.slice(0, 300));
    rec.record('F1-wizard-steps', false, `TODO-阶段三 testid：body=${JSON.stringify(bodyText.slice(0, 80))}`);
  }

  // ============ F2 仅连 AI 可问答、归档入口给出未配置引导 ============
  if (RUN('F2')) {
    // TODO(冻结后)：只完成向导① → 测试页问答可用；存入 Obsidian → "未配置 Obsidian"引导
    rec.record('F2-llm-only-chat', false, 'TODO-阶段三 testid：向导①后问答+归档引导');
  }

  // ============ F3 连 Obsidian 后可归档 ============
  if (RUN('F3')) {
    // TODO(冻结后)：完成向导② → 存入 Obsidian 全流程落测试库
    rec.record('F3-archive-after-obsidian', false, 'TODO-阶段三 testid');
  }

  // ============ F4 未保存标记 + 关页警告 ============
  if (RUN('F4')) {
    // TODO(冻结后)：改字段 → 未保存标记 testid；page.on('dialog') 捕获 beforeunload
    rec.record('F4-unsaved-indicator', false, 'TODO-阶段三 testid：未保存标记+beforeunload');
  }

  // ============ F5 验证状态持久 + 待重新验证 ============
  if (RUN('F5')) {
    // TODO(冻结后)：测试连接成功 → "已验证·时间"；刷新仍在；改字段 → "待重新验证"
    rec.record('F5-verified-state', false, 'TODO-阶段三 testid：验证状态持久与转换');
  }

  // ============ F6 数据发送范围说明准确 ============
  if (RUN('F6')) {
    // 文案断言（不依赖 testid，可先行）：向导/设置页含发送范围说明
    // TODO(冻结后)：向导页文案；当前先断言既有设置页是否有说明
    const text = await ctrl.evaluate(() => document.body.innerText);
    const has = /发送|仅发往|API Key/.test(text);
    rec.record('F6-data-scope-note', false, `TODO-阶段三：hasKeywords=${has}（完整文案与向导位置冻结后断言）`);
  }

  // ============ F7 高级设置折叠区 ============
  if (RUN('F7')) {
    // TODO(冻结后)：折叠容器 testid；目录/规则/清理天数/自动展开/原始归档/提示词/预览开关在折叠区
    const fields = ['note-dir', 'tag-rules-path', 'retention-days', 'auto-expand', 'archive-raw', 'transcribe-prompt', 'preview-before-write'];
    const counts = {};
    for (const f of fields) counts[f] = await ctrl.locator(`[data-testid=${f}]`).count().catch(() => 0);
    rec.record('F7-advanced-collapse', false, `TODO-阶段三 testid：fields=${JSON.stringify(counts)}`);
  }

  // ============ F8-F13 老套件回归调度占位（冻结后执行） ============
  if (RUN('F8')) rec.record('F8-regress-sessions', false, 'TODO-冻结后：复用 m2（会话/快捷指令/清理）');
  if (RUN('F9')) rec.record('F9-regress-ball-collapse-wheel', false, 'TODO-冻结后：复用 fix2/fix3/fix4（悬浮球/收起/滚动隔离）');
  if (RUN('F10')) rec.record('F10-regress-bili-entries', false, 'TODO-冻结后：复用 fix5/fix6（B 站入口 URL 形态）');
  if (RUN('F11')) rec.record('F11-regress-background', false, 'TODO-冻结后：复用 m3（关页续跑）');
  if (RUN('F12')) rec.record('F12-regress-rest-recover', false, 'TODO-冻结后：复用 m4（REST 引导/自动恢复）');
  if (RUN('F13')) rec.record('F13-regress-llm-test', false, 'TODO-冻结后：复用 fix1（LLM 测试三态）');

  await ctrl.close().catch(() => {});
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch { /* ignore */ }
  server.kill();
  process.exit(2);
}
server.kill();
process.exit(rec.finish() ? 0 : 1);
