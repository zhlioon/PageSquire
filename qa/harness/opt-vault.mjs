// opt-vault.mjs —— QA 测试库（.scratch/vault-psqa）初始化脚本（幂等，可复跑）
//
// 用途：为本轮五项优化验收建立专用 Obsidian 测试库，替代对用户真实库
// C:/Personal_knowledge_base 的一切写入（铁律：真实库本轮一律只读）。
//
// 做什么：
//   1. 创建 .scratch/vault-psqa/（目录名即 vault 名）
//   2. 只读复制真实库 Local REST API 插件主体（main.js/manifest.json/styles.css）
//   3. 生成测试库自己的 data.json：apiKey=随机 UUID；端口避开用户实例
//      （用户实例占用 27123 HTTP / 27124 HTTPS，实测 netstat；默认 insecure=27224、https=27225）
//   4. 启用插件（community-plugins.json）并关安全模式（app.json）
//   5. 预置打标规则文件与 .ps-raw 目录占位（老套件 m3/m4 回归夹具）
//
// 端口说明（重要，2026-10-03 实测）：
//   任务书原定 27124，但用户实例 data.json port=27124（HTTPS）且实际监听
//   （netstat：127.0.0.1:27123 + 127.0.0.1:27124 均为用户 Obsidian PID）。
//   故测试库改用 27224（HTTP，产品 restPort 用）/27225（HTTPS），lib.mjs 的
//   REST_PORT 从本脚本写入的 data.json 读取，单一来源不漂移。
//
// 用法：
//   node opt-vault.mjs            # 幂等初始化（已存在则跳过重建）
//   node opt-vault.mjs --reset    # 删除测试库目录后全量重建（含重新生成 apiKey）
//   node opt-vault.mjs --status   # 只打印状态（端口/启用/规则文件），不改文件
//   node opt-vault.mjs --port 27334   # 自定义 HTTP 端口（HTTPS=+1），需配合 --reset
//
// 启动配套（重要，2026-10-03 实测）：
//   本机 Obsidian 1.13.7 CLI 参数被"高级>命令行界面"开关拦截（默认关闭），
//   --config-dir/位置参数均报 "Command line interface is not enabled"。
//   改用 Electron 层参数 --user-data-dir=%APPDATA%\psqa 独立实例 + CDP 驱动，
//   已封装为幂等脚本：node opt-open-vault.mjs（自动启动/打开 vault/信任/验证端口）。
//   注意：Obsidian 实际安装于 C:\Software\Obsidian\Obsidian.exe（$LOCALAPPDATA 下不存在）。
//
// 安全：真实库仅做只读复制（fs.createReadStream）；密钥永不打印到 stdout。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const VAULT_DIR = process.env.PS_VAULT || path.join(ROOT, '.scratch', 'vault-psqa');
const REAL_PLUGIN_DIR = 'C:/Personal_knowledge_base/.obsidian/plugins/obsidian-local-rest-api';
const PLUGIN_DIR = path.join(VAULT_DIR, '.obsidian', 'plugins', 'obsidian-local-rest-api');

const args = process.argv.slice(2);
const doReset = args.includes('--reset');
const doStatus = args.includes('--status');
const portIdx = args.indexOf('--port');
const INSECURE_PORT = portIdx >= 0 ? Number(args[portIdx + 1]) : 27224;
const HTTPS_PORT = INSECURE_PORT + 1;

/** 状态查询（--status） */
function printStatus() {
  const dataFile = path.join(PLUGIN_DIR, 'data.json');
  console.log(`vault dir      : ${VAULT_DIR} (exists=${fs.existsSync(VAULT_DIR)})`);
  console.log(`plugin main.js : ${fs.existsSync(path.join(PLUGIN_DIR, 'main.js'))}`);
  console.log(`data.json      : ${fs.existsSync(dataFile)}${fs.existsSync(dataFile) ? ` (insecurePort=${JSON.parse(fs.readFileSync(dataFile, 'utf8')).insecurePort ?? '(none)'}, apiKey=<redacted>)` : ''}`);
  console.log(`plugin enabled : ${fs.existsSync(path.join(VAULT_DIR, '.obsidian', 'community-plugins.json'))}`);
  console.log(`rules fixture  : ${fs.existsSync(path.join(VAULT_DIR, '11_Generate', '.ps-qa', 'rules-test.md'))}`);
}

if (doStatus) { printStatus(); process.exit(0); }

// ---------- 1. 目录与 --reset ----------
if (doReset && fs.existsSync(VAULT_DIR)) {
  fs.rmSync(VAULT_DIR, { recursive: true, force: true });
  console.log(`[reset] removed ${VAULT_DIR}`);
}

const existed = fs.existsSync(path.join(PLUGIN_DIR, 'data.json'));
fs.mkdirSync(PLUGIN_DIR, { recursive: true });
fs.mkdirSync(path.join(VAULT_DIR, '11_Generate', '.ps-qa', '.ps-raw'), { recursive: true });
console.log(`[dirs] ${VAULT_DIR} ready (fresh=${!existed})`);

// ---------- 2. 只读复制插件主体 ----------
for (const f of ['main.js', 'manifest.json', 'styles.css']) {
  const src = path.join(REAL_PLUGIN_DIR, f);
  const dst = path.join(PLUGIN_DIR, f);
  if (fs.existsSync(dst) && !doReset) {
    console.log(`[copy] ${f}: keep existing`);
  } else if (fs.existsSync(src)) {
    fs.copyFileSync(src, dst);
    console.log(`[copy] ${f}: copied from real vault (read-only, ${fs.statSync(dst).size} bytes)`);
  } else {
    console.log(`[copy] ${f}: source missing, skipped`);
  }
}

// ---------- 3. 测试库自己的 data.json（key 永不回显） ----------
const dataFile = path.join(PLUGIN_DIR, 'data.json');
if (fs.existsSync(dataFile) && !doReset) {
  console.log('[data.json] keep existing (idempotent)');
} else {
  // 以真实库 data.json 结构为模板（JSON 读写，不打印内容）：
  // 字段 = port(HTTPS) / insecurePort(HTTP) / enableInsecureServer / apiKey / crypto(自签证书)
  let tpl = {};
  const realData = path.join(REAL_PLUGIN_DIR, 'data.json');
  if (fs.existsSync(realData)) {
    try { tpl = JSON.parse(fs.readFileSync(realData, 'utf8')); } catch { tpl = {}; }
  }
  const apiKey = crypto.randomUUID(); // 测试库独立 key，与用户实例无关
  const out = {
    // 模板字段优先保留结构，端口与 key 全部替换为测试库专用值
    port: HTTPS_PORT,
    insecurePort: INSECURE_PORT,
    enableInsecureServer: true,
    apiKey,
    // crypto（自签证书）不复用用户证书：删除后插件会自行生成新证书
    ...(tpl.crypto ? {} : {}),
  };
  fs.writeFileSync(dataFile, JSON.stringify(out, null, 2));
  console.log(`[data.json] generated (insecurePort=${INSECURE_PORT}, httpsPort=${HTTPS_PORT}, apiKey=<random uuid, redacted>)`);
}

// ---------- 4. 启用插件 + 关安全模式 ----------
const obsDir = path.join(VAULT_DIR, '.obsidian');
fs.mkdirSync(obsDir, { recursive: true });
const cpFile = path.join(obsDir, 'community-plugins.json');
if (fs.existsSync(cpFile) && !doReset) {
  console.log('[community-plugins.json] keep existing');
} else {
  fs.writeFileSync(cpFile, JSON.stringify(['obsidian-local-rest-api'], null, 2));
  console.log('[community-plugins.json] enabled obsidian-local-rest-api');
}
const appFile = path.join(obsDir, 'app.json');
if (fs.existsSync(appFile) && !doReset) {
  console.log('[app.json] keep existing');
} else {
  fs.writeFileSync(appFile, JSON.stringify({ safeMode: false }, null, 2));
  console.log('[app.json] safeMode=false');
}

// ---------- 5. 老套件回归夹具：打标规则文件（m3/m4 用同款内容） ----------
const rulesFile = path.join(VAULT_DIR, '11_Generate', '.ps-qa', 'rules-test.md');
if (fs.existsSync(rulesFile) && !doReset) {
  console.log('[rules-test.md] keep existing');
} else {
  fs.writeFileSync(rulesFile,
    '# 打标规则（测试）\n\n- tags 数组的第一个元素必须固定为「B站」（硬性要求）\n- 其余标签用中文短词，2~4 个，概括主题\n- links：仅当主题强相关才链接，宁缺毋滥\n');
  console.log('[rules-test.md] written (fixture for m3/m4 regression)');
}

printStatus();
console.log('\nnext: ensure the dedicated Obsidian instance is up with');
console.log('  cd qa/harness && node opt-open-vault.mjs   (idempotent: start / open vault / trust / verify :27224)');
