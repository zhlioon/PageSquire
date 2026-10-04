#!/usr/bin/env node
// opt-login-bili.mjs —— B 站登录助手（D1 前置：为 OPT-T1 真链路解锁 QA profile 登录态）
//
// 用法：node opt-login-bili.mjs [--wait-min=15]
// 行为：
//   1. 清理 QA Edge 残留进程（仅按 PageSquire profile 命令行特征过滤，不触碰用户浏览器）
//   2. headed 启动持久 profile（qa/tmp/edge-profile，与 opt-* 套件同一 profile，同一 dist 扩展）
//   3. 打开 passport.bilibili.com/login 供用户扫码；另开 bilibili.com 探针页
//   4. 轮询登录态（5s 间隔，最长 --wait-min 分钟，默认 15）：
//      - 权威判据：GET https://api.bilibili.com/x/web-interface/nav → code=0 且 data.isLogin=true
//        （Node 侧 ctx.request 与浏览器 context 共享 cookie，httpOnly cookie 一并携带，无 CORS 问题）
//      - 辅助实测（回答"DedeUserID 是否 httpOnly"）：ctx.cookies() 读 DedeUserID/SESSDATA 存在性
//        与 DedeUserID 的 httpOnly 标志 + 探针页 document.cookie 页面侧可见性
//        （opt-t.mjs T1 现行检测走页面侧 document.cookie，可见性结论直接决定 T1 判据是否需调整）
//      - 退化判据：仅当 nav API 网络不可达且 DedeUserID+SESSDATA 均已就位时按 cookie 判成功（标记 degraded）
//   5. 登录成功：探针页刷新后截图存证（画面为登录后首页，不含任何 cookie 值）→ 写证据 JSON
//      （qa/optimization/opt-login-bili-evidence.json，仅布偶/脱敏字段，零 cookie 值）→ 关浏览器 → 退出码 0
//   6. 超时：打印重跑命令 → 退出码 1
// 幂等：profile 已含登录态时启动即判成功退出；可反复重跑；对 B 站零写入、零表单提交。
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const NAV_API = 'https://api.bilibili.com/x/web-interface/nav';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36 Edg/153.0.0.0';
const waitMin = Number(
  (process.argv.find((a) => a.startsWith('--wait-min=')) ?? '').slice(11) || 15,
);
const EVIDENCE = path.resolve(import.meta.dirname, '..', 'optimization', 'opt-login-bili-evidence.json');
const SHOT_NAME = 'opt-login-bili-success.png';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const maskName = (u) => (u ? (u.length <= 2 ? u[0] + '*' : u.slice(0, 2) + '***') : null);

/** 仅清理命令行携带 PageSquire QA profile 的 Edge 进程（用户浏览器不含该特征，不受影响） */
function killStaleQaEdge() {
  try {
    execSync(
      `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='msedge.exe'\\" | ` +
        `Where-Object { $_.CommandLine -like '*PageSquire*edge-profile*' } | ` +
        `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
      { stdio: 'ignore' },
    );
  } catch {
    /* 无残留或清理失败均不阻塞（launch 失败时再暴露） */
  }
}

/** 单轮登录态探测：nav API（权威）+ cookie 存在性/httpOnly 实测 + 页面侧可见性 */
async function probe(ctx, probePage) {
  const out = {
    isLogin: false,
    method: null, // 'nav-api' | 'cookie-fallback'
    navError: false,
    navCode: null, // nav API 返回码（-101=未登录；0+isLogin=true=已登录）；网络错误为 null
    cookieFacts: null, // { dedeUserIdPresent, dedeUserIdHttpOnly, sessdataPresent }
    jsVisible: null, // 页面 document.cookie 是否可见 DedeUserID（T1 现行判据）
    unameMasked: null,
  };
  // 1) Playwright cookie 存储（可读 httpOnly 标志；只记存在性与标志位，绝不记录值）
  try {
    const cookies = await ctx.cookies('https://www.bilibili.com');
    const dede = cookies.find((c) => c.name === 'DedeUserID');
    const sess = cookies.find((c) => c.name === 'SESSDATA');
    out.cookieFacts = {
      dedeUserIdPresent: !!dede,
      dedeUserIdHttpOnly: dede ? !!dede.httpOnly : null,
      sessdataPresent: !!sess,
    };
  } catch {
    /* ignore */
  }
  // 2) 页面侧可见性（与 opt-t.mjs T1 检测路径一致）
  try {
    out.jsVisible = await probePage.evaluate(() => document.cookie.includes('DedeUserID'));
  } catch {
    /* 探针页可能导航中 */
  }
  // 3) 权威判据：nav API（Node 侧共享浏览器 cookie，含 httpOnly）
  try {
    const r = await ctx.request.get(NAV_API, {
      timeout: 12000,
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
    });
    const j = await r.json().catch(() => null);
    if (j) out.navCode = j.code ?? null;
    if (j && j.code === 0 && j.data && j.data.isLogin === true) {
      out.isLogin = true;
      out.method = 'nav-api';
      out.unameMasked = maskName(j.data.uname);
    }
  } catch {
    out.navError = true; // 网络不可达时才允许 cookie 退化判据
  }
  // 4) 退化判据：nav 网络失败 + 两组登录 cookie 均就位
  if (!out.isLogin && out.navError && out.cookieFacts?.dedeUserIdPresent && out.cookieFacts?.sessdataPresent) {
    out.isLogin = true;
    out.method = 'cookie-fallback';
  }
  return out;
}

function writeEvidence(p) {
  const ev = {
    purpose: 'D1 前置证据：QA profile B 站登录态（OPT-T1 解锁）',
    runAt: new Date().toISOString(),
    waitMin,
    isLogin: p.isLogin,
    method: p.method,
    degraded: p.method === 'cookie-fallback' || null,
    unameMasked: p.unameMasked, // 前 2 字 + ***；不含 mid/cookie 等任何值
    cookieFacts: p.cookieFacts, // 存在性与 httpOnly 布尔；无 cookie 值
    dedeUserIdVisibleFromPageJs: p.jsVisible,
    t1Implication:
      p.cookieFacts?.dedeUserIdPresent && p.jsVisible === false
        ? 'DedeUserID 为 httpOnly：opt-t.mjs T1 的 document.cookie 判据将失效，复测需改用 nav API'
        : null,
    screenshot: p.isLogin ? `qa/shots/${SHOT_NAME}` : null, // 超时/未登录不截图
    secretPolicy: '零 cookie 值 / 零凭据落盘；截图（仅登录成功时）为登录后首页',
  };
  fs.writeFileSync(EVIDENCE, JSON.stringify(ev, null, 2));
}

// ---------- 主流程 ----------
killStaleQaEdge();
if (!fs.existsSync(L.DIST)) {
  console.error(`[login-bili] 缺少 dist/（${L.DIST}），扩展不加载也能完成登录检测，继续...`);
}
const ctx = await L.launchEdge({ width: 1280, height: 900, extraArgs: ['--start-maximized'] });
let exitCode = 1;
try {
  const loginPage = await ctx.newPage();
  await loginPage.goto('https://passport.bilibili.com/login', { waitUntil: 'domcontentloaded', timeout: 45000 });
  const probePage = await ctx.newPage();
  await probePage.goto('https://www.bilibili.com', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await loginPage.bringToFront().catch(() => {});

  console.log('==============================================================');
  console.log('  请在弹出的 Edge 窗口中扫码登录 B 站（passport.bilibili.com）');
  console.log(`  本助手最长等待 ${waitMin} 分钟，期间可随时完成扫码；检测到登录后自动收尾`);
  console.log('==============================================================');

  const deadline = Date.now() + waitMin * 60_000;
  let last = null;
  let stableCookieFallback = 0;
  let lastRecover = 0; // 探针页自恢复节流
  let lastFront = 0; // 登录页周期性置前：Windows 下窗口可能被其他应用压住，用户看不到二维码
  while (Date.now() < deadline) {
    if (Date.now() - lastFront > 20000) {
      lastFront = Date.now();
      await loginPage.bringToFront().catch(() => {});
    }
    const p = await probe(ctx, probePage);
    last = p;
    // 探针页失效自恢复（首轮实测：长会话中 bilibili.com 页可能崩溃/被关，evaluate 与 cookies 探测同挂）
    if (p.jsVisible === null && p.cookieFacts === null && Date.now() - lastRecover > 30000) {
      lastRecover = Date.now();
      try {
        await probePage.goto('https://www.bilibili.com', { waitUntil: 'domcontentloaded', timeout: 30000 });
        console.log('[login-bili] 探针页已自恢复');
      } catch {
        try { await probePage.reload({ timeout: 30000 }); } catch { /* 保持轮询，nav API 主判据不受影响 */ }
      }
    }
    if (p.isLogin && p.method === 'nav-api') {
      // 权威成功：刷新探针页到登录态再截图存证
      await probePage.goto('https://www.bilibili.com', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(1500);
      await L.shot(probePage, SHOT_NAME).catch(() => {});
      writeEvidence(p);
      console.log('[login-bili] 登录成功（nav API isLogin=true）');
      console.log(`[login-bili] uname（脱敏）: ${p.unameMasked}`);
      console.log(
        `[login-bili] DedeUserID httpOnly=${p.cookieFacts?.dedeUserIdHttpOnly}，页面侧 document.cookie 可见=${p.jsVisible}`,
      );
      console.log(`[login-bili] 证据: ${EVIDENCE} + qa/shots/${SHOT_NAME}`);
      exitCode = 0;
      break;
    }
    if (p.isLogin && p.method === 'cookie-fallback') {
      // 退化判据需连续 3 轮稳定（≈15s）才认，防 cookie 瞬态
      stableCookieFallback += 1;
      if (stableCookieFallback >= 3) {
        await L.shot(probePage, SHOT_NAME).catch(() => {});
        writeEvidence(p);
        console.log('[login-bili] 登录判定成功（nav API 不可达，退化 cookie 判据连续 3 轮稳定）');
        exitCode = 0;
        break;
      }
    } else {
      stableCookieFallback = 0;
    }
    if (Date.now() % 30000 < 5500) {
      const left = Math.ceil((deadline - Date.now()) / 60000);
      console.log(
        `[wait] 剩余 ~${left} 分钟 | nav: code=${p.navCode ?? (p.navError ? 'ERR' : 'null')} | cookie 就位: DedeUserID=${p.cookieFacts?.dedeUserIdPresent} SESSDATA=${p.cookieFacts?.sessdataPresent} | 页面可见: ${p.jsVisible}`,
      );
    }
    await sleep(5000);
  }
  if (exitCode !== 0 && last) {
    writeEvidence({ ...last, isLogin: false, method: null });
    console.log('[login-bili] 超时未检测到登录。请用户方便时重跑：');
    console.log('  cd qa/harness && node opt-login-bili.mjs');
    console.log(`[login-bili] 最后探测: cookie DedeUserID=${last.cookieFacts?.dedeUserIdPresent} SESSDATA=${last.cookieFacts?.sessdataPresent} 页面可见=${last.jsVisible}`);
  }
} catch (e) {
  console.error('[login-bili] ERROR:', e?.message ?? e);
  exitCode = 2;
} finally {
  await ctx.close().catch(() => {});
}
process.exit(exitCode);
