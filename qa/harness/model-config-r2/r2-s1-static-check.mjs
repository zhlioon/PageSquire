// R2 静态检查（无浏览器）：权限清单覆盖、权限宽度、预设产物一致性、备份机制痕迹、typecheck
// 覆盖：R3-01 / R3-06 / R3-07(辅助) / R9-05(辅助) / R5(辅助痕迹) / G-07(typecheck)
// 注意：静态结果只作辅助证据；任何"通过"判定必须配合真机用例。
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { ROOT, DIST, SHOTS, makeRecorder, resultsPath } from './lib-r2.mjs';

const rec = makeRecorder('r2-s1-static');

// ---- 从源码解析预设数据（权威），并尝试从 dist 产物提取（验证打包一致）----
// 修复版文件在数组之后还有其他导出函数，因此用括号深度扫描提取顶层数组（字符串感知）。
function presetsFromSrc() {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'shared', 'model-presets.ts'), 'utf8');
  const marker = src.indexOf('MODEL_PRESETS');
  const eq = src.indexOf('=', marker);
  const arrStart = src.indexOf('[', eq);
  if (arrStart === -1) throw new Error('未找到 MODEL_PRESETS 数组起点');
  let depth = 0, inStr = null, esc = false;
  for (let i = arrStart; i < src.length; i++) {
    const ch = src[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (inStr) { if (ch === inStr) inStr = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return JSON.parse(src.slice(arrStart, i + 1));
    }
  }
  throw new Error('未找到 MODEL_PRESETS 数组终点');
}

function presetsFromDist() {
  const assets = path.join(DIST, 'assets');
  const files = fs.existsSync(assets)
    ? fs.readdirSync(assets).filter((f) => f.endsWith('.js')).map((f) => path.join(assets, f))
    : [];
  // background.js 也可能内嵌
  const candidates = [...files, path.join(DIST, 'background.js')].filter((f) => fs.existsSync(f));
  // minify 后 key 裸写（{id:"…",name:"…"}），且大字面量可能整体转义为 JSON.parse 字符串
  const pat = /\{id:"[^"]+",name:"[^"]*",(?:label:"[^"]*",)?provider:"[^"]*",protocol:"(?:chat-completions|responses|messages)",baseUrl:"https?:\/\/[^"]+",models:\[[^\]]*\]\}/g;
  for (const f of candidates) {
    let text = fs.readFileSync(f, 'utf8');
    // esbuild 会把大 JSON 字面量转成 JSON.parse("…")，字符串内引号被转义（\"）——先还原再匹配
    if (/\\?"id\\?":/.test(text)) text = text.replace(/\\"/g, '"');
    const matches = text.match(pat);
    if (matches && matches.length > 20) {
      return {
        file: path.basename(f),
        presets: matches.map((m) => JSON.parse(m.replace(/([{,])([A-Za-z_][A-Za-z0-9_]*):/g, '$1"$2":'))),
      };
    }
  }
  return null;
}

/** manifest pattern 是否覆盖 host（简化匹配：*:// 任意 scheme；*.suffix 通配） */
function patternCoversHost(pattern, host) {
  const m = pattern.match(/^(https?|\*):\/\/([^/]+)\/\*$/);
  if (!m) return false;
  const [, scheme, ph] = m;
  if (scheme !== '*' && !host.startsWith(scheme + ':')) {
    // host 不含 scheme；此分支按端口/协议宽松处理：manifest pattern host 不含端口语义
  }
  if (ph.startsWith('*.')) {
    const suffix = ph.slice(1); // ".example.com"
    return host === ph.slice(2) || host.endsWith(suffix);
  }
  return ph === host;
}

// ============ R3-01 / R3-06：manifest 权限 ============
let failHard = 0;
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json'), 'utf8'));
  const hostPerms = manifest.host_permissions ?? [];
  const presets = presetsFromSrc();
  const hosts = [...new Set(presets.map((p) => new URL(p.baseUrl).host))];

  const uncovered = hosts.filter((h) => !hostPerms.some((p) => patternCoversHost(p, h)));
  rec.record('R3-01 manifest覆盖全部预设域名', uncovered.length === 0,
    uncovered.length ? `未覆盖: ${uncovered.join(', ')}` : `${hosts.length}/${hosts.length} hosts 已声明`);

  const tooBroad = hostPerms.filter((p) => ['*://*/*', '<all_urls>', 'https://*/*', 'http://*/*', '*://*/'].includes(p));
  rec.record('R3-06 无过宽必需权限', tooBroad.length === 0,
    tooBroad.length ? `过宽 pattern: ${tooBroad.join(', ')}` : `host_permissions=${hostPerms.length} 条`);
  void failHard;
} catch (e) {
  rec.record('R3-01 manifest解析', false, String(e).slice(0, 200));
}

// ============ R9-05(辅助)：dist 产物中的预设与源数据一致、组合候选无重复 ============
try {
  const distPresets = presetsFromDist();
  if (!distPresets) {
    rec.record('R9-05 dist产物预设提取', false, '未能从 dist 提取预设数据（定位器需人工调整，不判失败，交真机用例）');
  } else {
    const srcPresets = presetsFromSrc();
    const sameCount = distPresets.presets.length === srcPresets.length;
    // 需求 9 判定依据是真机候选唯一性（R9-01/02）；本辅助项只核对 dist 与源数据一致。
    // 数据层可保留重复条目、由展示层去重，故重复组仅作为实现方案信息输出。
    const byBP = {};
    for (const p of distPresets.presets) {
      const k = `${p.protocol} ${p.baseUrl}`;
      (byBP[k] ??= []).push(...p.models);
    }
    const dupGroups = Object.entries(byBP).filter(([, models]) => new Set(models).size !== models.length);
    rec.record('R9-05 dist与源数据一致(辅助)', sameCount,
      `dist(${distPresets.file}) 条数=${distPresets.presets.length} src=${srcPresets.length}；数据层重复组合=${dupGroups.length} 组（展示层去重与否由 R9-01/02 真机判定）`);
  }
} catch (e) {
  rec.record('R9-05 dist产物检查', false, String(e).slice(0, 200));
}

// ============ R5(辅助)：备份机制痕迹 ============
try {
  const bgPath = path.join(DIST, 'background.js');
  const optAssets = [];
  const assetsDir = path.join(DIST, 'assets');
  if (fs.existsSync(assetsDir)) for (const f of fs.readdirSync(assetsDir)) if (f.endsWith('.js')) optAssets.push(path.join(assetsDir, f));
  let occurrences = [];
  for (const f of [bgPath, ...optAssets]) {
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    let idx = text.indexOf('ps.modelProfileBackup');
    while (idx !== -1) {
      occurrences.push({ file: path.basename(f), ctx: text.slice(Math.max(0, idx - 60), idx + 80) });
      idx = text.indexOf('ps.modelProfileBackup', idx + 1);
    }
  }
  // 痕迹可能来自"遗留清理"逻辑（合法）。输出上下文供人工判读，不自动判失败。
  rec.record('R5-辅助 备份键痕迹供判读', true,
    occurrences.length === 0
      ? '产物中无 ps.modelProfileBackup 字符串'
      : `${occurrences.length} 处痕迹（若均为一次性清理逻辑则合法）：` +
        occurrences.slice(0, 3).map((o) => `${o.file}: …${o.ctx}…`).join(' | '));
} catch (e) {
  rec.record('R5-辅助 备份痕迹', false, String(e).slice(0, 200));
}

// ============ R3-07(辅助)：预设更新流程的权限一致性 ============
// 2026-12-14 起用户决定关闭 GitHub 每周自动更新（update-model-presets.yml 已删除），
// 权限一致性改由本地流程保证：生成脚本校验 host_permissions（不一致即报错并列出期望清单），
// tools/update-presets.mjs（npm run presets:update）提供 --write-manifest 只增行并入。
try {
  const toolSrc = fs.readFileSync(path.join(ROOT, 'tools', 'update-model-presets.mjs'), 'utf8');
  const localCmdPath = path.join(ROOT, 'tools', 'update-presets.mjs');
  const localCmdSrc = fs.existsSync(localCmdPath) ? fs.readFileSync(localCmdPath, 'utf8') : '';
  const wfPath = path.join(ROOT, '.github', 'workflows', 'update-model-presets.yml');
  const toolChecksPerms = /host_permissions/i.test(toolSrc);
  const localMergesPerms = /--write-manifest/i.test(localCmdSrc);
  const workflowRemoved = !fs.existsSync(wfPath);
  rec.record('R3-07 更新流程权限一致性(辅助)', toolChecksPerms && localMergesPerms && workflowRemoved,
    `生成脚本校验权限=${toolChecksPerms}；本地 presets:update 支持 --write-manifest=${localMergesPerms}；GitHub 定时任务已移除=${workflowRemoved}`);
} catch (e) {
  rec.record('R3-07 静态审阅', false, String(e).slice(0, 200));
}

// ============ G-07：typecheck ============
try {
  execSync('npm run typecheck', { cwd: ROOT, stdio: 'pipe', timeout: 180000 });
  rec.record('G-07 typecheck 通过', true, 'npm run typecheck 退出码 0');
} catch (e) {
  const out = (e.stdout?.toString() ?? '') + (e.stderr?.toString() ?? '');
  rec.record('G-07 typecheck 通过', false, out.slice(0, 400));
}

// ============ dist 完整性 ============
try {
  const required = ['manifest.json', 'background.js', 'options.html', 'content.js'];
  const missing = required.filter((f) => !fs.existsSync(path.join(DIST, f)));
  rec.record('G-07 dist产物完整', missing.length === 0, missing.length ? `缺 ${missing.join(',')}` : `DIST=${DIST}`);
} catch (e) {
  rec.record('G-07 dist产物', false, String(e).slice(0, 200));
}

console.log('结果文件:', resultsPath('r2-s1-static'));
process.exit(rec.finish() ? 0 : 1);
