#!/usr/bin/env node
// opt-d2.mjs —— D2 关闭驱动：API Key 单独变更 → 验证状态失效（真实设置页四路径）
//
// 用法（候选 3 正式验收）：node opt-d2.mjs
// 背景：final-decision.md D2 —— 修改 LLM/REST API Key（地址/模型/端口不变）必须使「✓ 已验证」
//       转为「待重新验证」，且保存/刷新后不得闪回已验证；失败测试不得残留旧成功横幅。
//
// 四路径（mock LLM + mock REST，真浏览器真设置页；不碰真实 key 与 27123）：
//   D2-a   llm-key-only-immediate-stale     测试通过→已验证→仅改 key 输入框→立即待重新验证
//   D2-b   llm-save-reload-still-stale      改 key 保存→刷新→全程不闪现已验证、终态待重新验证
//   D2-c1  llm-newkey-retest-verified       新 key 重测→已验证→刷新后保持
//   D2-c2  llm-fail-no-stale-banner         mock 切 401 重测→失败文案显示+旧成功横幅清除+storage 记录 ok:false
//   D2-d1  rest-key-only-immediate-stale    REST key 同路径：已验证→仅改 key→立即待重验
//   D2-d2  rest-save-reload-still-stale     保存→刷新→不闪现、仍待重新验证
//   D2-d3  rest-newkey-retest-verified      新 key 重测→已验证→刷新保持
//   D2-d4  rest-fail-no-stale-banner        mock REST 切 401→失败显示+旧成功横幅清除+storage ok:false
//
// 「不闪现」实现：page 级 addInitScript（每次导航重新执行）从 navigationStart 起以 40ms 采样
//   verify 横幅文本，记录是否出现过「已验证」——捕获任何首帧闪现。
// 证据：qa/shots/opt-d2-*.png + qa/shots/opt-d2-results.json（元数据含候选 SHA / Edge 版本）。
import { execSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import * as L from './lib.mjs';

const rec = L.makeRecorder('opt-d2');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CANDIDATE = '177e85ef2b81ed7d610c32bac4838e815126e90c'; // 被测候选（验收冻结，本驱动不适用于其他候选）
let headSha = '(git-unavailable)';
try { headSha = execSync('git rev-parse HEAD', { cwd: L.ROOT }).toString().trim(); } catch { /* 只读 */ }

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

// ---------- mock LLM（可切 401 失败模式） ----------
const llmPort = await freePort();
const llmState = { fail: false };
const llmServer = http.createServer((req, res) => {
  if (!req.url.startsWith('/v1/chat/completions')) { res.writeHead(404); res.end(); return; }
  if (llmState.fail) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: '401', message: 'mock invalid api key' } }));
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let model = 'mock-model';
    try { model = JSON.parse(body || '{}').model ?? model; } catch { /* ignore */ }
    const reply = `mock 连接测试通过（model=${model}）。`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunks = reply.match(/.{1,16}/gs) ?? [reply];
    let i = 0;
    const timer = setInterval(() => {
      if (i >= chunks.length) {
        clearInterval(timer);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[i] } }] })}\n\n`);
      i += 1;
    }, 10);
  });
});
await new Promise((r) => llmServer.listen(llmPort, '127.0.0.1', r));

// ---------- mock Obsidian Local REST（可切 401 失败模式；正常模式放行任意 Bearer——
//             D2-d 的 key 值本身是被测变量，服务端不按 key 值区分，fail 切换由 restState 控制） ----------
const restPort = await freePort();
const restState = { fail: false };
const restServer = http.createServer((req, res) => {
  if (restState.fail) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'mock unauthorized (fail mode)' }));
    return;
  }
  const url = decodeURIComponent(req.url ?? '/');
  if (req.method === 'GET' && url === '/vault/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(['11_Generate/']));
    return;
  }
  if (req.method === 'PUT' && url.startsWith('/vault/')) { res.writeHead(200); res.end('ok'); return; }
  res.writeHead(404); res.end();
});
await new Promise((r) => restServer.listen(restPort, '127.0.0.1', r));

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const ctrl = await L.openExtPage(ctx, extId, 'options.html');
  await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });

  const edgeVersion = (await ctrl.evaluate(() => navigator.userAgent).catch(() => '')).match(/Edg\/([\d.]+)/)?.[1] ?? '(unknown)';
  console.log(`[opt-d2] candidate=${CANDIDATE.slice(0, 12)}(HEAD=${headSha.slice(0, 7)}) Edge=${edgeVersion} ext=${extId}`);

  // 种 settings：LLM/REST 全指向 mock；清验证状态
  await ctrl.evaluate(async (cfg) => {
    await chrome.storage.local.set({ 'ps.settings': cfg, 'ps.ui': { floatingVisible: true } });
    await chrome.storage.local.remove('ps.verifyState');
  }, {
    llmBaseUrl: `http://127.0.0.1:${llmPort}/v1`,
    llmApiKey: 'mock-key-a',
    llmModel: 'mock-model',
    restPort,
    restApiKey: 'mock-rest-key-a',
    noteDir: '11_Generate/.ps-opt/',
    tagRulesPath: '', sessionRetentionDays: 30, autoExpand: false,
    archiveRawSubtitle: false, transcribePromptOverride: '', previewBeforeWrite: true,
    obsidianVaultName: '',
  });
  await ctrl.reload();
  await ctrl.waitForLoadState('domcontentloaded');
  await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
  await sleep(300);

  const readVerify = async (tid) => (await ctrl.getByTestId(tid).textContent().catch(() => null))?.trim() ?? '';
  /** 刷新并从 navigationStart 起采样横幅文本，返回 { samples, everVerified, final } */
  async function reloadWithFlashProbe() {
    await ctrl.addInitScript(() => {
      window.__d2Flash = { everVerified: false, everStale: false, samples: [], firstNonEmpty: null };
      const probe = () => {
        const el = document.querySelector('[data-testid="verify-llm"], [data-testid="verify-rest"]');
        const t = (el?.textContent ?? '').trim();
        if (t) {
          if (/已验证/.test(t)) window.__d2Flash.everVerified = true;
          if (/待重新验证/.test(t)) window.__d2Flash.everStale = true;
          if (window.__d2Flash.samples.length < 60) window.__d2Flash.samples.push(t.slice(0, 26));
          if (!window.__d2Flash.firstNonEmpty) window.__d2Flash.firstNonEmpty = t.slice(0, 26);
        }
        if (window.__d2Flash.samples.length < 60 && performance.now() < 20000) setTimeout(probe, 40);
      };
      setTimeout(probe, 0);
    });
    await ctrl.reload();
    await ctrl.waitForLoadState('domcontentloaded');
    await ctrl.getByTestId('btn-save').waitFor({ timeout: 8000 });
    await sleep(600); // 等 40ms 采样跑满稳定窗口
    return ctrl.evaluate(() => {
      const f = window.__d2Flash ?? {};
      return { everVerified: !!f.everVerified, everStale: !!f.everStale, firstNonEmpty: f.firstNonEmpty ?? null, n: (f.samples ?? []).length };
    });
  }
  const readVerifyState = (side) => ctrl.evaluate(
    async (k) => ((await chrome.storage.local.get('ps.verifyState'))['ps.verifyState'] ?? {})[k],
    side,
  );

  // ================= D2-a：LLM 测试通过 → 已验证 → 仅改 key → 立即待重新验证 =================
  await ctrl.getByTestId('btn-llm-test').click();
  await ctrl.getByTestId('verify-llm').filter({ hasText: '已验证' }).waitFor({ timeout: 15000 });
  const aVerified = await readVerify('verify-llm');
  await ctrl.getByTestId('llm-api-key').fill('mock-key-b'); // 仅改 key（地址/模型不动）
  const aStaleImmediate = await readVerify('verify-llm'); // fill 返回后立即读（不等异步指纹）
  await sleep(500);
  const aStaleSettled = await readVerify('verify-llm');
  const aVs = await readVerifyState('llm');
  rec.record('D2-a-llm-key-only-immediate-stale',
    /已验证/.test(aVerified) && /待重新验证/.test(aStaleImmediate) && /待重新验证/.test(aStaleSettled) && !/已验证 ·/.test(aStaleImmediate + aStaleSettled),
    JSON.stringify({ verified: aVerified.slice(0, 26), immediate: aStaleImmediate.slice(0, 26), settled: aStaleSettled.slice(0, 26), recordedFp: !!aVs?.apiKeyFp }));
  await L.shot(ctrl, 'opt-d2-a-llm-immediate-stale.png');

  // ================= D2-b：保存 → 刷新 → 全程不闪现已验证、终态待重新验证 =================
  await ctrl.getByTestId('btn-save').click();
  await ctrl.locator('.status.ok').waitFor({ timeout: 8000 });
  const flashB = await reloadWithFlashProbe();
  const bFinal = await readVerify('verify-llm');
  rec.record('D2-b-llm-save-reload-still-stale',
    flashB.everVerified === false && /待重新验证/.test(bFinal) && !/已验证 ·/.test(bFinal),
    JSON.stringify({ flashProbe: flashB, final: bFinal.slice(0, 26) }));
  await L.shot(ctrl, 'opt-d2-b-llm-reload-stale.png');

  // ================= D2-c1：新 key 重测 → 已验证 → 刷新后保持 =================
  await ctrl.getByTestId('btn-llm-test').click();
  await ctrl.getByTestId('verify-llm').filter({ hasText: '已验证' }).waitFor({ timeout: 15000 });
  const c1Verified = await readVerify('verify-llm');
  await ctrl.getByTestId('btn-save').click().catch(() => {}); // 保持存储与表单一致后刷新
  await ctrl.locator('.status.ok').waitFor({ timeout: 8000 }).catch(() => {});
  const flashC1 = await reloadWithFlashProbe();
  const c1AfterReload = await readVerify('verify-llm');
  rec.record('D2-c1-llm-newkey-retest-verified',
    /已验证/.test(c1Verified) && flashC1.everVerified === true && /已验证 ·/.test(c1AfterReload) && !/待重新验证/.test(c1AfterReload),
    JSON.stringify({ verified: c1Verified.slice(0, 26), afterReload: c1AfterReload.slice(0, 26), flashProbe: { everVerified: flashC1.everVerified, first: flashC1.firstNonEmpty } }));
  await L.shot(ctrl, 'opt-d2-c1-llm-retest-verified.png');

  // ================= D2-c2：mock 切 401 → 重测失败 → 失败文案 + 旧成功横幅清除 + storage ok:false =================
  llmState.fail = true;
  await ctrl.getByTestId('llm-api-key').fill('mock-key-c'); // 再换 key 并重测（失败）
  await ctrl.getByTestId('btn-llm-test').click();
  await ctrl.getByTestId('llm-test-result').filter({ hasText: '✗' }).waitFor({ timeout: 15000 });
  const c2FailText = (await ctrl.getByTestId('llm-test-result').textContent().catch(() => ''))?.trim() ?? '';
  await sleep(400);
  const c2BannerCount = await ctrl.getByTestId('verify-llm').count();
  const c2BannerText = c2BannerCount ? await readVerify('verify-llm') : '';
  const c2Vs = await readVerifyState('llm');
  llmState.fail = false;
  rec.record('D2-c2-llm-fail-no-stale-banner',
    /✗/.test(c2FailText) && c2BannerCount === 0 && c2Vs?.ok === false && !!c2Vs?.apiKeyFp,
    JSON.stringify({ failText: c2FailText.slice(0, 30), bannerCount: c2BannerCount, storage: { ok: c2Vs?.ok, fpRecorded: !!c2Vs?.apiKeyFp, baseUrl: c2Vs?.baseUrl } }));
  await L.shot(ctrl, 'opt-d2-c2-llm-fail-cleared.png');

  // ================= D2-d：REST key 同四路径（独立覆盖；LLM 状态互不干扰） =================
  // 基线：REST 测试通过（mock 正常放行）→ 已验证
  await ctrl.getByTestId('btn-test').click();
  await ctrl.getByTestId('verify-rest').filter({ hasText: '已验证' }).waitFor({ timeout: 15000 });
  const dVerified = await readVerify('verify-rest');
  // d1：仅改 REST key → 立即待重新验证
  await ctrl.getByTestId('rest-api-key').fill('mock-rest-key-b');
  const dStaleImmediate = await readVerify('verify-rest');
  await sleep(500);
  const dStaleSettled = await readVerify('verify-rest');
  const dLlmUnaffected = await readVerify('verify-llm'); // LLM 侧状态不受 REST key 变更影响
  rec.record('D2-d1-rest-key-only-immediate-stale',
    /已验证/.test(dVerified) && /待重新验证/.test(dStaleImmediate) && /待重新验证/.test(dStaleSettled),
    JSON.stringify({ verified: dVerified.slice(0, 26), immediate: dStaleImmediate.slice(0, 26), settled: dStaleSettled.slice(0, 26), llmUnaffected: dLlmUnaffected.slice(0, 26) }));
  await L.shot(ctrl, 'opt-d2-d1-rest-immediate-stale.png');
  // d2：保存 → 刷新 → 不闪现、仍待重新验证
  await ctrl.getByTestId('btn-save').click();
  await ctrl.locator('.status.ok').waitFor({ timeout: 8000 });
  const flashD2 = await reloadWithFlashProbe();
  const d2Final = await readVerify('verify-rest');
  rec.record('D2-d2-rest-save-reload-still-stale',
    flashD2.everVerified === false && /待重新验证/.test(d2Final) && !/已验证 ·/.test(d2Final),
    JSON.stringify({ flashProbe: flashD2, final: d2Final.slice(0, 26) }));
  await L.shot(ctrl, 'opt-d2-d2-rest-reload-stale.png');
  // d3：新 key 重测 → 已验证 → 刷新保持
  await ctrl.getByTestId('btn-test').click();
  await ctrl.getByTestId('verify-rest').filter({ hasText: '已验证' }).waitFor({ timeout: 15000 });
  const d3Verified = await readVerify('verify-rest');
  const flashD3 = await reloadWithFlashProbe();
  const d3AfterReload = await readVerify('verify-rest');
  rec.record('D2-d3-rest-newkey-retest-verified',
    /已验证/.test(d3Verified) && flashD3.everVerified === true && /已验证 ·/.test(d3AfterReload),
    JSON.stringify({ verified: d3Verified.slice(0, 26), afterReload: d3AfterReload.slice(0, 26) }));
  await L.shot(ctrl, 'opt-d2-d3-rest-retest-verified.png');
  // d4：mock REST 切 401 → 重测失败 → 失败显示 + 旧成功横幅清除 + storage ok:false
  restState.fail = true;
  await ctrl.getByTestId('rest-api-key').fill('mock-rest-key-c');
  await ctrl.getByTestId('btn-test').click();
  await ctrl.locator('.test-result.err').filter({ hasText: '✗' }).waitFor({ timeout: 15000 });
  const d4FailText = (await ctrl.locator('.test-result.err').first().textContent().catch(() => ''))?.trim() ?? '';
  await sleep(400);
  const d4BannerCount = await ctrl.getByTestId('verify-rest').count();
  const d4Vs = await readVerifyState('rest');
  restState.fail = false;
  rec.record('D2-d4-rest-fail-no-stale-banner',
    /✗/.test(d4FailText) && d4BannerCount === 0 && d4Vs?.ok === false && !!d4Vs?.apiKeyFp,
    JSON.stringify({ failText: d4FailText.slice(0, 30), bannerCount: d4BannerCount, storage: { ok: d4Vs?.ok, fpRecorded: !!d4Vs?.apiKeyFp, port: d4Vs?.port } }));
  await L.shot(ctrl, 'opt-d2-d4-rest-fail-cleared.png');

  console.log(`[opt-d2] meta=${JSON.stringify({ candidate: CANDIDATE.slice(0, 12), head: headSha.slice(0, 7), edgeVersion, llmPort, restPort })}`);
  await ctrl.close().catch(() => {});
  await ctx.close();
} catch (e) {
  console.error('TEST ERROR:', e);
  try { await ctx.close(); } catch { /* ignore */ }
  process.exit(2);
}
process.exit(rec.finish() ? 0 : 1);
