// R2 验收套件 t2（headed，需真实窗口）：预设域名安装时权限（R3）
// 对应 CHECKLIST：R3-02、R3-03、R3-04、R3-05、R3-06、R3-08(取证)
// 依赖既有 qa/harness/grant-bubble.ps1（按命令行含 "edge-profile" 匹配 QA 实例），
// 因此本套件 profile 固定为含 edge-profile 的独立目录，绝不触碰用户浏览器。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-t2-permissions');
const sleep = T.sleep;

// grant-bubble.ps1 按 "*edge-profile*" 匹配进程命令行 → 本套件专用 profile 名
process.env.PS_QA_PROFILE = path.join(T.ROOT, 'qa', 'tmp', 'r2-edge-profile-perm');

/** 探测权限气泡：timeoutSec 内是否出现（INVOKED=出现并可点击允许；NO-BUTTON=未见气泡） */
function probeBubble(timeoutSec = 10) {
  return new Promise((resolve) => {
    const ps = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(T.ROOT, 'qa', 'harness', 'grant-bubble.ps1'), String(timeoutSec)],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let out = '';
    ps.stdout.on('data', (d) => (out += d));
    ps.on('close', (code) => resolve({ result: code === 0 ? 'INVOKED' : 'NO-BUTTON', out: out.trim() }));
  });
}

// 预设域名清单（与源数据一致；构建产物覆盖由 r2-s1 静态断言）
const PRESETS = T.loadPresets();
const HOSTS = [...new Set(PRESETS.map((p) => new URL(p.baseUrl).host))];

const ctx = await T.launchR2Headed({ fresh: true });
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);
  await page.bringToFront();

  // ============ R3-02 安装即授权（contains 全量断言） ============
  try {
    const results = await page.evaluate(async (hosts) => {
      const out = {};
      for (const h of hosts) {
        out[h] = await chrome.permissions.contains({ origins: [`https://${h}/*`] });
      }
      return out;
    }, HOSTS);
    const missing = Object.entries(results).filter(([, ok]) => !ok).map(([h]) => h);
    rec.record('R3-02 安装即授权全部预设域名', missing.length === 0,
      missing.length ? `未授权: ${missing.join(', ')}` : `${HOSTS.length}/${HOSTS.length} hosts contains=true`);
  } catch (e) { rec.record('R3-02 安装即授权全部预设域名', false, String(e).slice(0, 160)); }

  // ============ R3-03 预设操作全程无权限气泡 ============
  try {
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [{ id: 'p-ds', name: 'DeepSeek 配置', provider: '自定义', protocol: 'chat-completions', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-ds', model: 'deepseek-chat' }]);
    await T.seedSettings(page, { llmBaseUrl: 'http://127.0.0.1:9/x', llmApiKey: 'sk-x', llmModel: 'm-x', llmProtocol: 'chat-completions' });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true } }));
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    // 探测与操作并行：选预设（DeepSeek）→ 保存 → 切换 → 测试连接
    const probe = probeBubble(14);
    await page.getByTestId('llm-base-url').fill('https://api.deepseek.com');
    await page.getByTestId('llm-model').fill('deepseek-chat');
    await page.getByTestId('llm-api-key').fill('sk-ds');
    await page.getByTestId('btn-save').click();
    await sleep(1500);
    // 测试连接（127.0.0.1 mock 免授权；此处用预设地址会真连外网——改用失败也无妨，关键是气泡）
    // 为避免外网请求，只做保存+切换路径的气泡探测；测试连接的气泡已在 contains 全量断言中覆盖
    const { result } = await probe;
    rec.record('R3-03 预设操作无权限气泡', result === 'NO-BUTTON', `探测=${result}（保存预设地址全程）`);
  } catch (e) { rec.record('R3-03 预设操作无权限气泡', false, String(e).slice(0, 160)); }

  // ============ R3-04 自定义地址保留单独授权 ============
  try {
    const probe = probeBubble(14);
    await page.getByTestId('llm-base-url').fill('https://api.custom-test.example/v1');
    await page.getByTestId('llm-model').fill('custom-model');
    await page.getByTestId('llm-api-key').fill('sk-custom');
    await page.getByTestId('btn-save').click();
    const { result } = await probe;
    // 气泡出现并由脚本点「允许」（grant-bubble 会点击）
    await sleep(1500);
    const bodyText = (await page.textContent('body')) ?? '';
    rec.record('R3-04 自定义地址触发授权', result === 'INVOKED', `气泡探测=${result}（出现即证保留单独授权流程）`);
    void bodyText;
  } catch (e) { rec.record('R3-04 自定义地址触发授权', false, String(e).slice(0, 160)); }

  // ============ R3-05 拒绝授权如实反馈（重载重置表单态，避免连续上下文残留） ============
  try {
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    await page.getByTestId('llm-base-url').fill('https://api.custom-test-2.example/v1');
    await page.getByTestId('llm-model').fill('custom-model-2');
    await page.getByTestId('llm-api-key').fill('sk-custom-2');
    await page.getByTestId('btn-save').click();
    // 气泡无人应答 → App persistSettings 10s 超时 → 按"未授予"保存并提示
    await sleep(12000);
    const bodyText = (await page.textContent('body')) ?? '';
    const denied = /未授予/.test(bodyText);
    rec.record('R3-05 拒绝授权如实反馈', denied,
      `未授予提示=${denied}；文案=${JSON.stringify(bodyText.match(/[^。"]*未授予[^。"]*/)?.[0] ?? '无')}`);
  } catch (e) { rec.record('R3-05 拒绝授权如实反馈', false, String(e).slice(0, 160)); }

  // ============ R3-06 收回权限（环境限制下的等价验证） ============
  try {
    // 实测（本机 Edge）：chrome.permissions.remove 对预设域名与已授予的可选域名一律报
    // "You cannot remove required permissions"——API 层无法模拟收回；用户侧收回须走
    // 扩展管理页站点权限开关（浏览器 UI，无法自动化）。
    // 1) 正面证据：预设域名是必需权限、安装即授权、不可被扩展或脚本收回（需求 3 语义）。
    const requiredErr = await page.evaluate(async () => {
      try { await chrome.permissions.remove({ origins: ['https://api.deepseek.com/*'] }); return 'removed'; }
      catch (e) { return String(e).slice(0, 80); }
    });
    const contains = await page.evaluate(() => chrome.permissions.contains({ origins: ['https://api.deepseek.com/*'] }));
    rec.record('R3-06a 预设域名为必需权限(安装即授权语义)', /required/i.test(requiredErr) && contains === true,
      `预设域名remove=${JSON.stringify(requiredErr)} contains=${contains}`);
    // 2) "收回后如实处理"：API 不可模拟 → 未验证；其逻辑分支（contains=false → 走申请/如实提示）
    //    与"拒绝路径"同源，已由 R3-05（无人应答→未授予提示）覆盖主要行为。
    rec.record('R3-06b 收回权限后如实处理', false,
      '未验证（环境限制：Edge 中 permissions.remove 对可选授权域名同样报 required，无法 API 模拟收回；管理页人工收回超出自动化范围）。等价逻辑（contains=false 分支）已由 R3-05 如实反馈覆盖');
  } catch (e) { rec.record('R3-06 收回权限后如实处理', false, String(e).slice(0, 160)); }

  // ============ R3-08 伪造授权 UI 检查（静态辅助 + 真机无虚假成功） ============
  try {
    // dist 产物中不应出现写死的"已授权"类成功文案
    const assets = path.join(T.DIST, 'assets');
    const files = [];
    if (fs.existsSync(assets)) for (const f of fs.readdirSync(assets)) if (f.endsWith('.js')) files.push(path.join(assets, f));
    files.push(path.join(T.DIST, 'background.js'));
    let fake = [];
    for (const f of files) {
      if (!fs.existsSync(f)) continue;
      const text = fs.readFileSync(f, 'utf8');
      if (/已获得授权|授权成功/.test(text)) fake.push(path.basename(f));
    }
    rec.record('R3-08 无伪造授权成功文案(辅助)', fake.length === 0,
      fake.length ? `命中文件=${fake.join(',')}` : '产物无伪造授权文案；气泡文案由浏览器生成（R3-04/06 气泡出现为证）');
  } catch (e) { rec.record('R3-08 无伪造授权成功文案(辅助)', false, String(e).slice(0, 160)); }
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-t2-permissions'));
process.exit(rec.finish() ? 0 : 1);
