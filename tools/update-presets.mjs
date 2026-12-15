// 本地一键更新模型预设名单（tools/update-model-presets.mjs 的日常入口）。
// 用法：node tools/update-presets.mjs [快照文件.json] [--write-manifest] [--no-build]
//   （npm run presets:update 同义；快照为 models.dev v2 的 api.json）
// 流程：
//   1. 取数：优先使用命令行传入的快照文件路径（离线，不联网）；未传入时用系统 curl 下载
//      models.dev 目录（-fsSL --max-time 240），代理取环境变量 HTTPS_PROXY / https_proxy
//      （有则加 -x），下载到 os.tmpdir() 下的一次性文件，用完删除。下载后校验：可解析为 JSON、
//      根为对象、体积在 1MB–40MB 之间；下载失败给中文说明（需要代理时设置 HTTPS_PROXY）。
//   2. 生成：调用 tools/update-model-presets.mjs <快照路径> 替换 src/shared/model-presets.ts
//      的生成标记区间（该脚本仍可单独运行）。
//   3. host_permissions：生成脚本在不一致时会报错并打印期望清单；本命令会把「需要新增到
//      public/manifest.json 的域名」列清楚；传 --write-manifest 时把缺失域名按字母序并入
//      host_permissions（只新增、不删除、不动其他任何字段）后自动重跑生成。
//   4. 变化摘要：对比 git HEAD 版本与新生成的 src/shared/model-presets.ts（esbuild 分别转成
//      CJS 在内存里执行后比较，不写磁盘）：预设端点新增/消失（含域名）、模型新增/移除
//      （按来源分组，每组最多列 40 条，超出只显示计数）、上限数值变化的模型（旧→新）。
//   5. 收尾：运行 npm run typecheck，失败以非零码退出。
//   6. 构建：typecheck 通过后，若本次运行改变了 src/shared/model-presets.ts 或
//      public/manifest.json（运行前后内容在内存里对比，不依赖 git 状态），自动构建扩展：
//      构建命令默认 npm run build，可用环境变量 PS_PRESETS_BUILD_CMD 替换；PS_DIST 取当前
//      环境变量（未设置时为 dist）并显式传给构建子进程（绝不回落到构建脚本默认的
//      dist-migration）。构建失败以非零码退出；成功后提示到 edge://extensions 重载扩展。
//      传 --no-build 只更新源码、跳过构建；名单无变化时同样不构建。
import { createRequire } from 'node:module';
import { execFileSync, execSync } from 'node:child_process';
import { readFileSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const requireFromRoot = createRequire(new URL('../package.json', import.meta.url));
const esbuild = requireFromRoot('esbuild');
const FETCH_URL = 'https://models.dev/experimental/v2.0/api.json';
const MIN_BYTES = 1_000_000;
const MAX_BYTES = 40_000_000;
const MAX_LISTED_MODELS = 40;

// ---- 参数解析：一个位置参数（快照路径，可选）+ --write-manifest + --no-build ----
const args = process.argv.slice(2);
let snapshotArg;
let writeManifest = false;
let noBuild = false;
for (const arg of args) {
  if (arg === '--write-manifest') { writeManifest = true; continue; }
  if (arg === '--no-build') { noBuild = true; continue; }
  if (arg.startsWith('--')) { console.error(`[update-presets] 未知参数：${arg}（仅支持 --write-manifest、--no-build）`); process.exit(2); }
  if (snapshotArg !== undefined) { console.error('[update-presets] 最多只能传一个快照文件路径。'); process.exit(2); }
  snapshotArg = arg;
}

// ---- 1. 取数与校验 ----
// 体积校验只针对下载内容（1MB–40MB，防半截 HTML/超界文件）；命令行传入的快照（如离线小夹具）
// 只校验 JSON 可解析与根对象，交给生成脚本做深度校验。
function validateSnapshot(filePath, { checkSize = false } = {}) {
  if (checkSize) {
    const size = statSync(filePath).size;
    if (size < MIN_BYTES || size > MAX_BYTES) {
      throw new Error(`快照体积 ${size.toLocaleString('en-US')} 字节不在预期的 1MB–40MB 区间，内容可能不完整或不是 v2 目录。`);
    }
  }
  let parsed;
  try { parsed = JSON.parse(readFileSync(filePath, 'utf8')); }
  catch (e) { throw new Error(`快照不是合法 JSON：${e.message}`); }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('快照根不是 JSON 对象。');
}

let snapshotPath = snapshotArg;
let downloaded = false;
if (snapshotPath !== undefined) {
  snapshotPath = path.resolve(snapshotPath);
  try { validateSnapshot(snapshotPath); }
  catch (e) { console.error(`[update-presets] ${e.message}`); process.exit(1); }
} else {
  const tmpPath = path.join(os.tmpdir(), `pagesquire-model-presets-${process.pid}-${Date.now()}.json`);
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const curlArgs = ['-fsSL', '--max-time', '240', ...(proxy ? ['-x', proxy] : []), FETCH_URL, '-o', tmpPath];
  console.log(`[update-presets] 未传快照路径，用 curl 下载 ${FETCH_URL}${proxy ? `（代理 ${proxy}）` : ''}…`);
  try {
    execFileSync('curl', curlArgs, { stdio: 'inherit' });
    validateSnapshot(tmpPath, { checkSize: true });
    snapshotPath = tmpPath;
    downloaded = true;
  } catch (e) {
    rmSync(tmpPath, { force: true });
    console.error('[update-presets] 下载 models.dev 目录失败：' + (e instanceof Error ? e.message : String(e)));
    console.error('请检查网络；若需要代理，设置环境变量 HTTPS_PROXY（如 HTTPS_PROXY=http://127.0.0.1:7890）后重试，');
    console.error('或先手动下载 api.json，再把文件路径作为第一个参数传入本命令。');
    process.exit(1);
  }
}

try {
  // ---- 2. 生成（必要时并入 manifest 域名后重跑） ----
  const generatorPath = path.join(repoRoot, 'tools', 'update-model-presets.mjs');
  const presetsRel = 'src/shared/model-presets.ts';
  const presetsPath = path.join(repoRoot, presetsRel);
  const manifestPath = path.join(repoRoot, 'public', 'manifest.json');
  // 构建判定基准：运行前的生成文件内容（收尾时在内存里前后对比，不依赖 git 状态）。
  const beforePresets = readFileSync(presetsPath, 'utf8');
  const beforeManifest = readFileSync(manifestPath, 'utf8');
  const runGenerator = () => {
    try {
      const stdout = execFileSync(process.execPath, [generatorPath, snapshotPath], { cwd: repoRoot, stdio: 'pipe', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (stdout) process.stdout.write(stdout);
      return { ok: true };
    } catch (e) {
      return { ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? '', status: e.status };
    }
  };

  const MARKER = '[update-model-presets:missing-host-permissions] ';
  let outcome = runGenerator();
  if (!outcome.ok && outcome.stderr.includes(MARKER)) {
    const jsonLine = outcome.stderr.split('\n').find((line) => line.includes(MARKER));
    let missing = [];
    try { missing = JSON.parse(jsonLine.slice(jsonLine.indexOf(MARKER) + MARKER.length)); } catch { /* 解析失败按普通报错处理 */ }
    if (Array.isArray(missing) && missing.length) {
      console.error('[update-presets] 生成中止：public/manifest.json 的 host_permissions 缺少以下预设域名：');
      for (const pattern of missing) console.error(`  + ${pattern}`);
      if (!writeManifest) {
        console.error('把这些域名按字母序并入 host_permissions 后重试，或直接运行：node tools/update-presets.mjs <快照> --write-manifest');
      } else {
        const toAdd = mergeMissingHostPermissions(missing);
        if (!toAdd.length) {
          console.log('[update-presets] manifest 已包含全部预设域名，无需新增。');
        } else {
          console.log(`[update-presets] 已按字母序把 ${toAdd.length} 个新域名并入 host_permissions（只新增行，未动其他任何内容）：`);
          for (const pattern of toAdd) console.log(`  + ${pattern}`);
        }
        outcome = runGenerator();
      }
    }
  }
  if (!outcome.ok) {
    if (outcome.stdout) process.stdout.write(outcome.stdout);
    if (outcome.stderr) process.stderr.write(outcome.stderr);
    console.error(`[update-presets] 生成失败（退出码 ${outcome.status ?? '?'}），未继续变化摘要与 typecheck。`);
    process.exit(1);
  }

  // ---- 3. 变化摘要：git HEAD vs 新生成（esbuild 转 CJS 在内存执行，不写磁盘） ----
  try {
    summarizeAgainstHead(presetsRel);
  } catch (e) {
    console.error(`[update-presets] 变化摘要生成失败（不影响已完成的生成）：${e instanceof Error ? e.message : String(e)}`);
  }

  // ---- 4. typecheck ----
  console.log('[update-presets] 运行 npm run typecheck…');
  try {
    execSync('npm run typecheck', { cwd: repoRoot, stdio: 'inherit' });
  } catch {
    console.error('[update-presets] typecheck 失败，请检查生成数据与手写代码的契约。');
    process.exit(1);
  }

  // ---- 5. 构建：名单有变化时自动执行（--no-build 跳过；无变化不构建） ----
  const changed = readFileSync(presetsPath, 'utf8') !== beforePresets
    || readFileSync(manifestPath, 'utf8') !== beforeManifest;
  if (!changed) {
    console.log('[update-presets] 预设名单无变化，无需重新构建。');
  } else if (noBuild) {
    console.log('[update-presets] --no-build：已跳过构建。稍后请自行构建并到 edge://extensions 重载扩展。');
  } else {
    // PS_DIST 显式传给构建子进程：未设置时为 dist，绝不回落到构建脚本默认的 dist-migration。
    const psDist = process.env.PS_DIST ?? 'dist';
    const buildCmd = process.env.PS_PRESETS_BUILD_CMD || 'npm run build';
    console.log(`[update-presets] 预设名单有变化，构建扩展（PS_DIST=${psDist}）…`);
    try {
      execSync(buildCmd, { cwd: repoRoot, stdio: 'inherit', env: { ...process.env, PS_DIST: psDist } });
    } catch {
      console.error('[update-presets] 预设名单源码已更新，但扩展构建失败。');
      process.exit(1);
    }
    console.log(`已重新构建扩展：${psDist}。请到浏览器的扩展管理页（edge://extensions）点书童卡片上的「重新加载」，新名单才会出现在设置页的候选列表里。`);
  }
  console.log('[update-presets] 完成。');
} finally {
  if (downloaded && snapshotPath) rmSync(snapshotPath, { force: true });
}

// ---- host_permissions 只增行的文本级并入：既有条目顺序与内容一字不动，
//      仅把缺失模式按字母序插到第一个大于它的既有条目之前（保持列表有序） ----
function mergeMissingHostPermissions(missing) {
  const manifestPath = path.join(repoRoot, 'public', 'manifest.json');
  const raw = readFileSync(manifestPath, 'utf8');
  const arrayKey = raw.indexOf('"host_permissions"');
  if (arrayKey < 0) throw new Error('manifest.json 中未找到 host_permissions');
  const open = raw.indexOf('[', arrayKey);
  const close = raw.indexOf(']', open);
  const entries = raw.slice(open + 1, close).split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => l.replace(/,$/, '').replace(/^"(.*)"$/, '$1'));
  const current = new Set(entries);
  const toAdd = missing.filter((p) => !current.has(p)).sort();
  if (!toAdd.length) return [];
  const merged = [...entries];
  for (const pattern of toAdd) {
    let index = merged.findIndex((entry) => entry > pattern);
    if (index < 0) index = merged.length;
    merged.splice(index, 0, pattern);
  }
  const lines = merged.map((p, i) => `    "${p}"${i < merged.length - 1 ? ',' : ''}`);
  writeFileSync(manifestPath, raw.slice(0, open + 1) + '\n' + lines.join('\n') + '\n  ' + raw.slice(close));
  return toAdd;
}

// ---- 变化摘要实现 ----
/** 把 model-presets.ts 源码转成 CJS 并在内存执行（import type 会被擦除，无运行时依赖）。 */
function loadPresetModule(tsSource) {
  const { code } = esbuild.transformSync(tsSource, { loader: 'ts', format: 'cjs', target: 'node18' });
  const module = { exports: {} };
  const requireShim = (id) => { throw new Error(`生成模块不应有运行时依赖：${id}`); };
  new Function('exports', 'require', 'module', code)(module.exports, requireShim, module);
  return module.exports;
}

function summarizeAgainstHead(presetsRel) {
  let oldSource;
  try {
    oldSource = execFileSync('git', ['show', `HEAD:${presetsRel}`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  } catch {
    console.log('[update-presets] 无法读取 git HEAD 版本（不在 git 仓库或文件未提交），跳过变化摘要。');
    return;
  }
  const newSource = readFileSync(path.join(repoRoot, presetsRel), 'utf8');
  const oldMod = loadPresetModule(oldSource);
  const newMod = loadPresetModule(newSource);
  const oldPresets = oldMod.MODEL_PRESETS;
  const newPresets = newMod.MODEL_PRESETS;
  if (!Array.isArray(oldPresets) || !Array.isArray(newPresets)) {
    console.log('[update-presets] HEAD 或生成文件不含可比较的 MODEL_PRESETS 名单，跳过变化摘要。');
    return;
  }
  const oldById = new Map(oldPresets.map((p) => [p.id, p]));
  const newById = new Map(newPresets.map((p) => [p.id, p]));
  const sourceOf = (preset) => preset.id.split(':', 1)[0];
  const countModels = (presets) => presets.reduce((sum, p) => sum + p.models.length, 0);

  console.log(`[update-presets] 变化摘要：预设端点 ${oldPresets.length} → ${newPresets.length}；「预设×模型」组合 ${countModels(oldPresets)} → ${countModels(newPresets)}`);

  // 端点新增/消失（含域名）
  const addedPresets = newPresets.filter((p) => !oldById.has(p.id));
  const removedPresets = oldPresets.filter((p) => !newById.has(p.id));
  if (addedPresets.length) {
    console.log(`预设端点新增 ${addedPresets.length} 个：`);
    for (const p of addedPresets) console.log(`  + ${p.label} · ${p.protocol} · ${p.baseUrl}`);
  }
  if (removedPresets.length) {
    console.log(`预设端点消失 ${removedPresets.length} 个：`);
    for (const p of removedPresets) console.log(`  - ${p.label} · ${p.protocol} · ${p.baseUrl}`);
  }
  if (!addedPresets.length && !removedPresets.length) console.log('预设端点无增减。');

  // 模型新增/移除（按来源分组）
  const modelsBySource = (presets) => {
    const map = new Map();
    for (const p of presets) {
      const set = map.get(sourceOf(p)) ?? new Set();
      for (const m of p.models) set.add(m);
      map.set(sourceOf(p), set);
    }
    return map;
  };
  const oldModels = modelsBySource(oldPresets);
  const newModels = modelsBySource(newPresets);
  // 该段没有条目时只打一行「模型新增：无／模型移除：无」，不再先打空标题
  // （也去掉与两行「无」重复的「（模型无增减）」尾行）；有条目时保持「标题＋分组条目」格式。
  const listModelChanges = (kind, collectSources) => {
    const groups = [];
    for (const [source, models] of collectSources()) {
      const other = (kind === '新增' ? oldModels : newModels).get(source) ?? new Set();
      const diff = [...models].filter((m) => !other.has(m)).sort();
      if (!diff.length) continue;
      const label = newPresets.find((p) => sourceOf(p) === source)?.label ?? source;
      groups.push({ source, label, diff });
    }
    if (!groups.length) {
      console.log(`模型${kind}：无`);
      return 0;
    }
    console.log(`模型${kind}：`);
    for (const { source, label, diff } of groups) {
      const head = diff.slice(0, MAX_LISTED_MODELS);
      const rest = diff.length - head.length;
      console.log(`  ${kind === '新增' ? '+' : '-'} ${label}（${source}）：${diff.length} 个模型`);
      for (const m of head) console.log(`      ${m}`);
      if (rest > 0) console.log(`      …另有 ${rest} 个未逐一列出`);
    }
    return groups.length;
  };
  const addedModels = listModelChanges('新增', () => newModels);
  const removedModels = listModelChanges('移除', () => oldModels);

  // 上限数值变化（旧→新）：只比较两个版本都收录的模型；
  // 旧无新有的上限属于本次数据同步的主要增量，只报计数，不逐条刷屏。
  const limitChanges = [];
  const gainedLimits = [];
  const lostLimits = [];
  const canCompareLimits = typeof oldMod.catalogModelLimits === 'function' && typeof newMod.catalogModelLimits === 'function';
  if (!canCompareLimits) {
    console.log('[update-presets] HEAD 或生成文件缺少 catalogModelLimits（旧版本不含上限查找），跳过上限变化对比。');
  }
  const sources = [...new Set([...oldModels.keys(), ...newModels.keys()])].sort();
  for (const source of canCompareLimits ? sources : []) {
    const oldSet = oldModels.get(source) ?? new Set();
    const newSet = newModels.get(source) ?? new Set();
    for (const model of [...newSet].filter((m) => oldSet.has(m)).sort()) {
      const oldPreset = oldPresets.find((p) => sourceOf(p) === source);
      const newPreset = newPresets.find((p) => sourceOf(p) === source);
      if (!oldPreset || !newPreset) continue;
      const oldLim = oldMod.catalogModelLimits(oldPreset.baseUrl, oldPreset.protocol, model);
      const newLim = newMod.catalogModelLimits(newPreset.baseUrl, newPreset.protocol, model);
      if (!oldLim && !newLim) continue;
      if (oldLim && newLim && oldLim.contextWindow === newLim.contextWindow && oldLim.maxOutputTokens === newLim.maxOutputTokens) continue;
      const fmt = (l) => l ? `${(l.contextWindow ?? 0).toLocaleString('en-US')}/${(l.maxOutputTokens ?? 0).toLocaleString('en-US')}` : '无';
      if (!oldLim && newLim) { gainedLimits.push(`${source} · ${model}: ${fmt(newLim)}`); continue; }
      if (oldLim && !newLim) { lostLimits.push(`${source} · ${model}: ${fmt(oldLim)} → 无`); continue; }
      limitChanges.push(`${source} · ${model}: ${fmt(oldLim)} → ${fmt(newLim)}`);
    }
  }
  if (limitChanges.length) {
    console.log(`上限数值变化 ${limitChanges.length} 个（窗口/输出，旧 → 新）：`);
    for (const line of limitChanges) console.log(`  ~ ${line}`);
  } else {
    console.log('上限数值变化：无');
  }
  if (gainedLimits.length) console.log(`新增上限数据 ${gainedLimits.length} 个模型（旧目录未登记，本次随名单带出）。`);
  if (lostLimits.length) {
    console.log(`上限数据消失 ${lostLimits.length} 个（仍在名单但目录查不到了，需人工核对）：`);
    for (const line of lostLimits) console.log(`  ! ${line}`);
  }
}
