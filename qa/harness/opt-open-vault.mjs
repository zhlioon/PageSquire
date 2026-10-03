// opt-open-vault.mjs —— 启动/接入 QA 专用 Obsidian 实例并确保 vault-psqa 打开且插件已信任（幂等，可复跑）
//
// 背景（2026-10-03 实测，详见 qa/optimization/env-report.md）：
//   - 本机 Obsidian 1.13.7 的 CLI 参数被"Settings>General>Advanced>Command line interface"开关拦截
//     （带任何位置参数/--config-dir 均报 "Command line interface is not enabled" 退出），该开关默认关闭。
//   - 解法：用 Electron 层标准参数 --user-data-dir=%APPDATA%\psqa（Chromium 层处理，不经过 Obsidian CLI
//     检查），独立 user-data-dir 同时绕开 single-instance lock，与用户正在运行的实例并存。
//   - vault 选择器交互与"信任仓库作者"对话框经 CDP（--remote-debugging-port=9223）+ playwright 驱动，
//     比 UIA 稳定（UIA 对 Electron 渲染内容默认不可见，SendKeys/Clipboard 受 UIPI 限制）。
//
// 幂等行为：
//   1. CDP 可连 → 复用运行中的 psqa 实例；连不上 → 自动 spawn 新实例（PowerShell Start-Process）
//   2. 停在 starter 选择器 → 双击 vault-psqa 行打开（回退：单击+底部打开按钮）
//   3. 出现信任对话框 → 点"信任仓库作者并启用插件"
//   4. 已在主界面 → 直接退出
// 运行：cd qa/harness && node opt-open-vault.mjs
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CDP_PORT = process.env.PS_OBS_CDP_PORT || '9223';
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const OBSIDIAN_EXE = 'C:\\Software\\Obsidian\\Obsidian.exe'; // 本机自定义安装路径（$LOCALAPPDATA/Obsidian 不存在）
const USER_DATA = path.join(process.env.APPDATA ?? '', 'psqa');
const VAULT_DIR = path.resolve(import.meta.dirname, '..', '..', '.scratch', 'vault-psqa');

async function tryConnect(timeoutMs = 1500) {
  try {
    const b = await chromium.connectOverCDP(CDP, { timeout: timeoutMs });
    return b;
  } catch {
    return null;
  }
}

function startInstance() {
  // 经 powershell Start-Process 拉起（脱离本脚本进程生命周期，实例持续运行）
  const args = [
    '-NoProfile', '-Command',
    `Start-Process -FilePath '${OBSIDIAN_EXE}' -ArgumentList '--user-data-dir=${USER_DATA}','--remote-debugging-port=${CDP_PORT}'`,
  ];
  spawn('powershell.exe', args, { stdio: 'ignore', detached: true }).unref();
}

let browser = await tryConnect();
if (!browser) {
  console.log('[cdp] not running -> starting psqa instance');
  startInstance();
  for (let i = 0; i < 30 && !browser; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    browser = await tryConnect(2500);
    if (browser) console.log(`[cdp] connected after ~${(i + 1) * 2}s`);
  }
}
if (!browser) {
  console.error('FAILED: cannot connect/start psqa Obsidian instance');
  process.exit(1);
}

const ctx = browser.contexts()[0];
let page = ctx.pages().find((p) => p.url().includes('index.html'));

if (!page) {
  // 停在选择器：打开 vault
  page = ctx.pages().find((p) => p.url().includes('starter'));
  if (!page) {
    console.error('no starter/index page found; pages =', ctx.pages().map((p) => p.url()));
    await browser.close();
    process.exit(1);
  }
  await page.waitForSelector('.recent-vaults-list-item', { timeout: 10000 });
  const row = page.locator('.recent-vaults-list-item', { hasText: 'vault-psqa' }).first();
  if ((await row.count()) === 0) {
    console.error('vault-psqa row not found in switcher — run opt-vault.mjs first');
    await browser.close();
    process.exit(1);
  }
  await row.dblclick();
  await page.waitForTimeout(4000);
  // 切页后重新定位 index.html
  page = ctx.pages().find((p) => p.url().includes('index.html')) ?? page;
  console.log('[vault] opened, url =', page.url());
}

// 信任对话框（幂等：没有则跳过）
const trustBtn = page.locator('button', { hasText: '信任仓库作者并启用插件' });
if ((await trustBtn.count()) > 0) {
  await trustBtn.first().click();
  console.log('[trust] clicked 信任仓库作者并启用插件');
  await page.waitForTimeout(5000);
} else {
  console.log('[trust] no dialog (already trusted)');
}

// 验证插件 REST 端口（insecure HTTP）
const dataFile = path.join(VAULT_DIR, '.obsidian', 'plugins', 'obsidian-local-rest-api', 'data.json');
const cfg = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
const res = await fetch(`http://127.0.0.1:${cfg.insecurePort}/vault/`, {
  headers: { Authorization: `Bearer ${cfg.apiKey}` }, // key 仅内存使用，不打印
}).catch(() => null);
console.log(`[rest] GET /vault/ on :${cfg.insecurePort} -> ${res ? res.status : 'unreachable'}`);
await browser.close();
process.exit(res && res.status === 200 ? 0 : 1);
