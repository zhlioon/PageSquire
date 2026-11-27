// 独立 QA：扩展版本号改动（0.1.0 → 0.2）核验 + dist 构建冒烟
// 运行（仓库根目录）：node qa/harness/version-qa/version-qa.mjs
//
// 性质：只读测试。不修改 src/、public/、dist/ 及仓库任何已有文件，不执行构建。
// 产物：qa/harness/version-qa/{results.json, options.png, smoke-ball.png, smoke-panel.png}
// 临时浏览器身份目录：qa/tmp/version-qa-profile/（必须是全新目录，结束即删除）
// 浏览器：无头 Edge（headless: true）+ 独立 user-data-dir。
//        不引用 ../lib.mjs（它默认使用共享的 qa/tmp/edge-profile 与 dist-migration）。
import { chromium } from '../node_modules/playwright-core/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const OUT_DIR = import.meta.dirname;
const ROOT = path.resolve(OUT_DIR, '..', '..', '..');
const DIST = path.join(ROOT, 'dist');
const SRC_MANIFEST = path.join(ROOT, 'public', 'manifest.json');
const DIST_MANIFEST = path.join(DIST, 'manifest.json');
const SHARED_PROFILE = path.join(ROOT, 'qa', 'tmp', 'edge-profile');
const PROFILE_NAME = 'version-qa-profile';
const PROFILE = path.join(ROOT, 'qa', 'tmp', PROFILE_NAME);
const EXPECT = { version: '0.2', name: '书童 PageSquire', manifest_version: 3 };
const VIEWPORT = { width: 1280, height: 900 };
const RESULTS_FILE = path.join(OUT_DIR, 'results.json');
const HOST_ID = '__pagesquire_host__';

// ---- 路径自检：防止任何路径写错导致误写/误删 ----
const assert = (cond, msg) => {
  if (!cond) throw new Error('路径自检失败: ' + msg);
};
assert(path.basename(OUT_DIR) === 'version-qa' && path.basename(path.dirname(OUT_DIR)) === 'harness', 'OUT_DIR');
assert(fs.existsSync(path.join(ROOT, 'package.json')) && fs.existsSync(SRC_MANIFEST), 'ROOT');
assert(path.basename(PROFILE) === PROFILE_NAME && path.dirname(PROFILE) === path.join(ROOT, 'qa', 'tmp'), 'PROFILE');

// ===================== 通用工具 =====================
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const errText = (e, n = 400) => String((e && e.stack) || e).slice(0, n);

function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(abs, base, out);
    else if (e.isFile()) out.push({ abs, rel: path.relative(base, abs).split(path.sep).join('/'), size: fs.statSync(abs).size, mtimeMs: fs.statSync(abs).mtimeMs });
  }
  return out;
}
function treeDigest(dir) {
  return walkFiles(dir)
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    .map((f) => `${f.rel}|${f.size}|${sha256(fs.readFileSync(f.abs))}`)
    .join('\n');
}

/** 读取并严格解析清单：UTF-8 严格解码 + JSON.parse；返回逐项判定 */
function inspectManifest(file) {
  const r = { file: rel(file), exists: fs.existsSync(file), utf8: false, validJson: false, bytes: null, sha256: null, hasBom: false, error: null, data: null };
  if (!r.exists) return r;
  const buf = fs.readFileSync(file);
  r.bytes = buf.length;
  r.sha256 = sha256(buf);
  r.hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    r.utf8 = true;
  } catch (e) {
    r.error = '非法 UTF-8: ' + String(e && e.message);
    return r;
  }
  try {
    r.data = JSON.parse(text);
    r.validJson = true;
  } catch (e) {
    r.error = 'JSON 解析失败: ' + String(e && e.message);
  }
  return r;
}
function manifestChecks(m) {
  const d = m.validJson && m.data && typeof m.data === 'object' ? m.data : {};
  const got = { manifest_version: d.manifest_version, version: d.version, name: d.name };
  return {
    got,
    json: m.validJson,
    manifest_version: typeof d.manifest_version === 'number' && d.manifest_version === EXPECT.manifest_version,
    version: typeof d.version === 'string' && d.version === EXPECT.version,
    name: typeof d.name === 'string' && d.name === EXPECT.name,
  };
}

/** 调用 PowerShell（不弹窗），返回 stdout 文本 */
function runPs(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

/**
 * 列出「属于本次测试」的 msedge.exe 进程：
 *  1) 命令行含 version-qa-profile（即用了本次的 user-data-dir）；
 *  2) 或是上述进程的子孙进程，且创建时间不早于这些进程中最早的创建时间
 *     （排除 PID 复用误伤早已存在的其他 Edge 子进程）。
 * 只看 msedge.exe；ego.exe 与系统 Edge 默认配置的进程永不入选。
 */
let psQueryError = null;
function listMyEdge() {
  psQueryError = null;
  const ps = [
    "try { [Console]::OutputEncoding=[Text.Encoding]::UTF8 } catch {}",
    "$all=@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'msedge.exe' })",
    "$mine=New-Object 'System.Collections.Generic.HashSet[int]'",
    "$minCreation=$null",
    "foreach($p in $all){ if($p.CommandLine -and $p.CommandLine.Contains('version-qa-profile')){ [void]$mine.Add([int]$p.ProcessId); if($null -eq $minCreation -or $p.CreationDate -lt $minCreation){ $minCreation=$p.CreationDate } } }",
    "if($mine.Count -gt 0){ do { $added=0; foreach($p in $all){ if(-not $mine.Contains([int]$p.ProcessId) -and $mine.Contains([int]$p.ParentProcessId) -and $p.CreationDate -ge $minCreation){ [void]$mine.Add([int]$p.ProcessId); $added++ } } } while($added -gt 0) }",
    "$res=@(foreach($p in $all){ if($mine.Contains([int]$p.ProcessId)){ [pscustomobject]@{ pid=[int]$p.ProcessId; ppid=[int]$p.ParentProcessId; exe=[string]$p.ExecutablePath; byCmd=[bool]($p.CommandLine -and $p.CommandLine.Contains('version-qa-profile')); cmd=[string]$p.CommandLine } } })",
    "ConvertTo-Json -InputObject $res -Compress",
  ].join('; ');
  try {
    const out = runPs(ps).trim();
    if (!out) return [];
    let arr = JSON.parse(out);
    if (!Array.isArray(arr)) arr = arr ? [arr] : [];
    return arr;
  } catch (e) {
    psQueryError = errText(e, 300);
    return [];
  }
}
function killMyEdge(list) {
  const killed = [];
  for (const p of list) {
    if (!/msedge\.exe$/i.test(String(p.exe || ''))) continue; // 双保险：只结束 msedge.exe（列表本身已限定为本次测试的进程）
    const pid = Number(p.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      runPs(`Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`);
      killed.push(pid);
    } catch (e) {
      fatal.push(`结束进程 ${pid} 失败: ${errText(e, 200)}`);
    }
  }
  return killed;
}

// ===================== 结果收集 =====================
const results = [];
const notes = {};
const runLog = [];
const fatal = [];
const startedAt = new Date();
function say(m) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${m}`;
  runLog.push(line);
  console.log(line);
}
function rec(id, pass, detail) {
  results.push({ id, pass, detail });
  say(`${pass === null ? 'INFO' : pass ? 'PASS' : 'FAIL'}  ${id}  ${detail}`);
}
const brief = (o) => JSON.stringify(o);

process.on('unhandledRejection', (e) => fatal.push('[node] unhandledRejection: ' + errText(e, 800)));
process.on('uncaughtException', (e) => fatal.push('[node] uncaughtException: ' + errText(e, 800)));

// ===================== 本地测试页（仅监听 127.0.0.1） =====================
const TEST_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>PageSquire 版本冒烟测试页</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.8;color:#222}h1{font-size:22px}</style>
</head>
<body>
<h1>PageSquire 版本冒烟测试页（本地 127.0.0.1）</h1>
<p>这是一个仅用于离线冒烟测试的本地页面，由测试脚本临时启动的静态服务提供，不访问任何外部站点。页面本身不包含任何与扩展同名的元素，正文只用于让内容脚本有一个正常的文档可以注入。</p>
<p>核验目标有两个：其一，扩展注入的悬浮球会出现在本页；其二，用真实鼠标点击悬浮球之后，面板会展开。悬浮球与面板都挂在一个 id 为 __pagesquire_host__ 的宿主元素的开放 Shadow Root 内部。</p>
<p>扩展版本号从 0.1.0 调整为 0.2，这次改动只涉及清单文件里的一个字段。为了让构建产物与源码清单保持一致，正式构建目录已经重新生成，本页就是用来确认重新生成后的产物在浏览器里仍能正常工作。</p>
<p>测试在无头浏览器里进行，使用一份全新的临时身份目录，不会读取或写入任何日常使用的浏览器配置。测试结束后，临时目录与相关进程都会被清理。</p>
<p>以上文字没有实际业务含义，只是为了给页面提供足够的正文。</p>
</body>
</html>`;

const httpLog = [];
let server = null;
let port = null;
function startServer() {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    httpLog.push(`${req.method} ${u.pathname}`);
    if (u.pathname === '/' || u.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(TEST_HTML);
    } else if (u.pathname === '/favicon.ico') {
      res.writeHead(204); // 避免测试服务自己的 404 混入控制台错误，干扰对扩展错误的判断
      res.end();
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
}
function stopServer() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    server.close(() => resolve());
  });
}

// ===================== 浏览器相关 =====================
const requests = [];
const consoleErrors = [];
const pageErrors = [];
const dialogs = [];
function attach(page, tag) {
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`[${tag}] ${m.text().slice(0, 400)}`);
  });
  page.on('pageerror', (e) => pageErrors.push(`[${tag}] ${errText(e, 600)}`));
  page.on('dialog', (d) => {
    dialogs.push(`[${tag}] ${d.type()}: ${d.message().slice(0, 200)}`);
    d.dismiss().catch(() => {});
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitBackgroundWorker(ctx, timeoutMs) {
  const isBg = (w) => /background\.js/.test(w.url());
  return new Promise((resolve) => {
    let settled = false;
    let poll = null;
    function done(v) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      try {
        ctx.off('serviceworker', onEv);
      } catch {
        /* ignore */
      }
      resolve(v);
    }
    function onEv(w) {
      if (isBg(w)) done(w);
    }
    const timer = setTimeout(() => done(null), timeoutMs);
    ctx.on('serviceworker', onEv);
    poll = setInterval(() => {
      const s = ctx.serviceWorkers().find(isBg);
      if (s) done(s);
    }, 200);
    const s = ctx.serviceWorkers().find(isBg);
    if (s) done(s);
  });
}

/** 在 edge://extensions 页面里执行 developerPrivate 读取（无头下可能失败，失败返回 {error}） */
async function withExtensionsPage(ctx, fn) {
  const p = await ctx.newPage();
  try {
    await p.goto('edge://extensions/', { waitUntil: 'load', timeout: 20000 });
    await p.waitForTimeout(800);
    return await fn(p);
  } finally {
    await p.close().catch(() => {});
  }
}
const DEV_PRIVATE_LIST = `new Promise((resolve) => {
  try {
    chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true, includeTerminated: true }, (list) => {
      resolve(list || []);
    });
  } catch (e) { resolve({ error: String(e) }); }
})`;
function shapeDevInfo(hit) {
  if (!hit || hit.error) return { error: hit ? hit.error : '未找到扩展' };
  return {
    id: hit.id,
    name: hit.name,
    version: hit.version,
    state: hit.state,
    location: hit.location,
    manifestErrors: (hit.manifestErrors || []).map((x) => String((x && x.message) || x)),
    runtimeErrors: (hit.runtimeErrors || []).slice(0, 5).map((x) => String((x && x.message) || x)),
  };
}

// 深度文本采集：穿透所有开放 Shadow Root，返回可见文本片段
const DEEP_TEXT = `(() => {
  const out = [];
  const visit = (node) => {
    if (node.nodeType === 3) { const t = String(node.nodeValue).trim(); if (t) out.push(t); return; }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
    if (node.tagName === 'STYLE' || node.tagName === 'SCRIPT') return; // 只要可见文本，跳过内联样式与脚本
    if (node.shadowRoot) visit(node.shadowRoot);
    for (let c = node.firstChild; c; c = c.nextSibling) visit(c);
  };
  visit(document.documentElement);
  return out;
})()`;

// ===================== 主流程 =====================
let ctx = null;
let profileWasFresh = false;
let launchMs = null;
let extId = null;
let extIdSource = null;
let distBefore = null;
let srcManifestShaBefore = null;
let closeResult = 'not-launched';
let killed = [];
let psQueryErrorFinal = null;
const env = { node: process.version, playwrightCore: null };
const launchArgs = [
  `--disable-extensions-except=${DIST}`,
  `--load-extension=${DIST}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--lang=zh-CN',
  // 附加保险：除回环地址外一律不做域名解析，保证测试过程不会产生任何外网请求
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
];

try {
  // ---------------- 静态核验（不涉及浏览器） ----------------
  try {
    env.playwrightCore = JSON.parse(fs.readFileSync(path.join(ROOT, 'qa/harness/node_modules/playwright-core/package.json'), 'utf8')).version;
  } catch {
    env.playwrightCore = 'unknown';
  }
  distBefore = treeDigest(DIST);
  srcManifestShaBefore = fs.existsSync(SRC_MANIFEST) ? sha256(fs.readFileSync(SRC_MANIFEST)) : null;

  // V1 源码清单
  const srcM = inspectManifest(SRC_MANIFEST);
  const c1 = manifestChecks(srcM);
  rec(
    'V1',
    c1.json && c1.manifest_version && c1.version && c1.name,
    brief({
      file: 'public/manifest.json',
      合法JSON: c1.json,
      manifest_version: c1.got.manifest_version,
      version: c1.got.version,
      version类型: typeof c1.got.version,
      name: c1.got.name,
      版本恰为0_2: c1.version,
      名称一致: c1.name,
      解析错误: srcM.error || null,
      字节数: srcM.bytes,
      sha256: srcM.sha256,
    }),
  );

  // V2 正式构建
  const distM = inspectManifest(DIST_MANIFEST);
  const c2 = manifestChecks(distM);
  const needFiles = ['background.js', 'content.js', 'options.html', 'popup.html'];
  const fileState = {};
  for (const f of needFiles) {
    const abs = path.join(DIST, f);
    const st = fs.existsSync(abs) ? fs.statSync(abs) : null;
    fileState[f] = st && st.isFile() ? { 存在: true, 字节: st.size, 修改时间: st.mtime.toISOString() } : { 存在: false };
  }
  const filesOk = needFiles.every((f) => fileState[f].存在 === true);
  rec(
    'V2',
    c2.version && filesOk,
    brief({ file: 'dist/manifest.json', version: c2.got.version, 版本恰为0_2: c2.version, 产物文件: fileState }),
  );

  // ---- 附加核验 X：不改变 V1–V4 结论，只做旁证 ----
  const sameBytes = !!(srcM.sha256 && srcM.sha256 === distM.sha256);
  rec('X1', sameBytes, `public/manifest.json 与 dist/manifest.json 字节一致: ${sameBytes}（sha256=${distM.sha256}）`);
  {
    // dist 内被引用的资源是否齐全
    const missing = [];
    const d = distM.validJson && distM.data && typeof distM.data === 'object' ? distM.data : {};
    const refs = new Set();
    const add = (p) => {
      if (typeof p === 'string' && p) refs.add(p);
    };
    if (d.background) add(d.background.service_worker);
    if (d.options_ui) add(d.options_ui.page);
    for (const v of Object.values(d.icons || {})) add(v);
    for (const v of Object.values((d.action && d.action.default_icon) || {})) add(v);
    for (const cs of d.content_scripts || []) for (const j of cs.js || []) add(j);
    for (const p of refs) if (!fs.existsSync(path.join(DIST, p))) missing.push(p);
    for (const html of ['options.html', 'popup.html', 'offscreen.html']) {
      const hp = path.join(DIST, html);
      if (!fs.existsSync(hp)) {
        missing.push(html);
        continue;
      }
      const text = fs.readFileSync(hp, 'utf8');
      for (const m of text.matchAll(/(?:src|href)="([^"]+)"/g)) {
        const u = m[1];
        if (/^(https?:|data:|#)/.test(u)) continue;
        const target = u.replace(/^\//, '');
        if (!fs.existsSync(path.join(DIST, target))) missing.push(`${html} -> ${u}`);
      }
    }
    notes.distReferencedResources = [...refs];
    rec(
      'X2',
      missing.length === 0,
      `dist 内清单与 HTML 引用的资源均存在: ${missing.length === 0}${missing.length ? '，缺失: ' + missing.join(', ') : ''}（核对 ${refs.size} 个清单引用 + 3 个 HTML 的资源引用）`,
    );
  }
  {
    // dist 是否与当前源码一致（排除「源码已改、产物未重建」）
    // 注意：Vite 把 public/ 原样复制进 dist 时保留源文件的修改时间（图标沿用源文件的时间），
    // 所以不能拿「最早的产物时间」当构建时间。口径分两层：
    //   (a) 在 public/ 有同路径源文件的产物 → 内容必须与源文件逐字节相同；
    //   (b) 其余（生成类）产物 → 修改时间不得早于最新的构建输入。
    const extra = ['options.html', 'popup.html', 'offscreen.html', 'vite.config.ts', 'vite.content.config.ts', 'package.json', 'tsconfig.json', 'tools/build.mjs'];
    const inputs = [
      ...walkFiles(path.join(ROOT, 'src')),
      ...walkFiles(path.join(ROOT, 'public')),
      ...extra
        .map((f) => path.join(ROOT, f))
        .filter((f) => fs.existsSync(f))
        .map((f) => ({ abs: f, mtimeMs: fs.statSync(f).mtimeMs })),
    ];
    const newestInput = inputs.reduce((a, f) => (f.mtimeMs > a.mtimeMs ? f : a), { abs: null, mtimeMs: 0 });
    const iso = (ms) => new Date(ms).toISOString();
    const distFiles = walkFiles(DIST);
    const copied = [];
    const copyMismatch = [];
    const generated = [];
    const stale = [];
    for (const f of distFiles) {
      const pubAbs = path.join(ROOT, 'public', f.rel);
      if (fs.existsSync(pubAbs) && fs.statSync(pubAbs).isFile()) {
        copied.push(f.rel);
        if (sha256(fs.readFileSync(f.abs)) !== sha256(fs.readFileSync(pubAbs))) copyMismatch.push(f.rel);
      } else {
        generated.push(f);
        if (f.mtimeMs < newestInput.mtimeMs) stale.push(`${f.rel} @ ${iso(f.mtimeMs)}`);
      }
    }
    const oldestGenerated = generated.reduce((a, f) => (f.mtimeMs < a.mtimeMs ? f : a), { abs: null, rel: null, mtimeMs: Infinity });
    const ok = !!newestInput.abs && copied.length > 0 && generated.length > 0 && copyMismatch.length === 0 && stale.length === 0;
    notes.buildFreshness = {
      newestBuildInput: newestInput.abs ? { file: rel(newestInput.abs), mtime: iso(newestInput.mtimeMs) } : null,
      copiedFromPublic: copied,
      copiedMismatch: copyMismatch,
      generatedCount: generated.length,
      oldestGenerated: oldestGenerated.abs ? { file: 'dist/' + oldestGenerated.rel, mtime: iso(oldestGenerated.mtimeMs) } : null,
      staleGenerated: stale,
      distFileCount: distFiles.length,
    };
    rec(
      'X3',
      ok,
      `dist 与当前源码一致、不存在改了源码却未重建的情况: ${ok}（${copied.length} 个原样复制文件与 public/ 逐字节相同: ${copied.join(', ')}${copyMismatch.length ? '；不一致: ' + copyMismatch.join(', ') : ''}；${generated.length} 个生成类产物均不早于最新构建输入 ${newestInput.abs ? rel(newestInput.abs) + ' @ ' + iso(newestInput.mtimeMs) : '无'}，最早生成产物 ${oldestGenerated.abs ? 'dist/' + oldestGenerated.rel + ' @ ' + iso(oldestGenerated.mtimeMs) : '无'}${stale.length ? '；过期: ' + stale.join(', ') : ''}）`,
    );
  }
  {
    let pv = null;
    try {
      pv = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    } catch {
      pv = null;
    }
    notes.packageJsonVersion = pv;
    rec(
      'X4',
      null,
      `package.json 的 version 字段为 "${pv}"（与清单 ${c1.got.version} ${pv === c1.got.version ? '一致' : '不一致'}；构建脚本与 Vite 配置均不读取该字段，不影响扩展产物，仅供参考）`,
    );
  }

  // ---------------- 本地测试服务 ----------------
  await startServer();
  port = server.address().port;
  say(`本地测试服务已监听 127.0.0.1:${port}`);
  const testUrl = `http://127.0.0.1:${port}/`;

  // ---------------- 全新临时 profile ----------------
  if (fs.existsSync(PROFILE)) throw new Error(`临时 profile 目录已存在，按要求必须全新，中止: ${PROFILE}`);
  fs.mkdirSync(PROFILE); // 非递归：只创建这一层，不创建 qa/tmp 以外的任何目录
  profileWasFresh = fs.readdirSync(PROFILE).length === 0;
  say(`临时 profile 已创建（全新且为空: ${profileWasFresh}）: ${rel(PROFILE)}`);

  // ---------------- 启动无头 Edge ----------------
  const t0 = Date.now();
  ctx = await chromium.launchPersistentContext(PROFILE, {
    channel: 'msedge',
    headless: true,
    viewport: VIEWPORT,
    timeout: 120000,
    args: launchArgs,
  });
  launchMs = Date.now() - t0;
  ctx.on('request', (r) => requests.push(r.url()));
  say(`浏览器已启动（${launchMs} ms）`);

  // 进程证据：确认 --headless、独立 user-data-dir、加载的是 dist
  await sleep(400);
  const mine = listMyEdge();
  const main = mine.find((p) => !/--type=/.test(p.cmd)) || null;
  const bp = main
    ? {
        pid: main.pid,
        exe: main.exe,
        headless: /(^|\s)--headless(\s|=|$)/.test(main.cmd),
        userDataDirIsTempProfile: main.cmd.includes(PROFILE),
        loadExtensionIsDist: main.cmd.includes(`--load-extension=${DIST}`),
        usesSharedEdgeProfile: main.cmd.includes(SHARED_PROFILE),
        usesDefaultEdgeProfile: main.cmd.includes('Microsoft\\Edge\\User Data'),
        commandLine: main.cmd,
      }
    : null;
  env.browserProcessCount = mine.length;
  notes.browserProcessCommandLine = main ? main.cmd : null; // 留档：无头参数、独立 user-data-dir、加载路径的原始证据
  env.browserMain = bp ? { pid: bp.pid, exe: bp.exe, headless: bp.headless, userDataDirIsTempProfile: bp.userDataDirIsTempProfile, loadExtensionIsDist: bp.loadExtensionIsDist } : null;
  env.processQueryError = psQueryError;
  say(`主进程: ${main ? `pid=${main.pid} headless=${bp.headless} profile=${bp.userDataDirIsTempProfile} loadExt=${bp.loadExtensionIsDist}` : `未识别到${psQueryError ? '（查询出错: ' + psQueryError + '）' : ''}`}`);

  rec(
    'C1',
    !!main && bp.headless && bp.userDataDirIsTempProfile && bp.loadExtensionIsDist && !bp.usesSharedEdgeProfile && !bp.usesDefaultEdgeProfile,
    `浏览器以无头方式启动、使用独立临时 profile 并加载 dist: ${brief(
      main
        ? {
            headless参数: bp.headless,
            user_data_dir为临时目录: bp.userDataDirIsTempProfile,
            load_extension指向dist: bp.loadExtensionIsDist,
            引用共享edge_profile目录: bp.usesSharedEdgeProfile,
            引用系统Edge默认配置: bp.usesDefaultEdgeProfile,
            可执行文件: main.exe,
          }
        : { error: '未识别到本次启动的 msedge.exe 主进程' + (psQueryError ? '（' + psQueryError + '）' : '') },
    )}`,
  );
  if (main && main.exe) {
    try {
      env.edgeVersion = runPs(`(Get-Item '${String(main.exe).replace(/'/g, "''")}').VersionInfo.ProductVersion`).trim();
    } catch {
      env.edgeVersion = 'unknown';
    }
  }

  // ---------------- V3 浏览器实际加载到的版本 ----------------
  try {
    const sw = await waitBackgroundWorker(ctx, 20000);
    if (sw) {
      extId = new URL(sw.url()).host;
      extIdSource = `background service worker（${sw.url()}）`;
    } else {
      say('20 秒内未出现 background.js 的 service worker，改用 edge://extensions 的 developerPrivate 兜底');
      const list = await withExtensionsPage(ctx, (p) => p.evaluate(DEV_PRIVATE_LIST));
      const hit = Array.isArray(list) ? list.find((e) => e.name === EXPECT.name) : null;
      if (hit) {
        extId = hit.id;
        extIdSource = 'edge://extensions developerPrivate（兜底）';
      }
    }
    if (!extId) throw new Error('未能取得扩展 ID（既无 background.js service worker，developerPrivate 也未找到扩展）');

    const page = await ctx.newPage();
    attach(page, 'options.html');
    try {
      await page.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'load', timeout: 30000 });
      const info = await page.evaluate(() => {
        const m = chrome.runtime.getManifest();
        return { version: m.version, name: m.name, manifest_version: m.manifest_version, runtimeId: chrome.runtime.id, userAgent: navigator.userAgent };
      });
      env.userAgent = info.userAgent;
      await page // 等设置页应用挂载后再截图
        .waitForFunction(
          () => {
            const a = document.getElementById('app');
            return !!a && a.childElementCount > 0;
          },
          null,
          { timeout: 10000 },
        )
        .catch(() => {});
      await page.waitForTimeout(600);
      const bodyText = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 240));
      await page.screenshot({ path: path.join(OUT_DIR, 'options.png'), fullPage: true });
      notes.optionsPageText = bodyText;
      rec(
        'V3',
        typeof info.version === 'string' && info.version === EXPECT.version && info.runtimeId === extId,
        brief({
          扩展ID来源: extIdSource,
          扩展ID: extId,
          读取页面: `chrome-extension://${extId}/options.html`,
          getManifest_version: info.version,
          版本恰为0_2: info.version === EXPECT.version,
          getManifest_name: info.name,
          manifest_version: info.manifest_version,
          设置页文本摘要: bodyText,
        }),
      );
    } finally {
      await page.close().catch(() => {});
    }

    // 旁证：第二个扩展页面复核
    try {
      const pp = await ctx.newPage();
      let pv;
      try {
        await pp.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: 'load', timeout: 30000 });
        pv = await pp.evaluate(() => chrome.runtime.getManifest().version);
      } finally {
        await pp.close().catch(() => {});
      }
      rec('X5', pv === EXPECT.version, `第二个扩展页面 popup.html 读到的版本: "${pv}"`);
    } catch (e) {
      rec('X5', null, `popup.html 复核未能执行: ${errText((e && e.message) || e, 200)}`);
    }
  } catch (e) {
    fatal.push('V3 阶段异常: ' + errText(e, 800));
    rec('V3', false, `未能从扩展页面读到版本: ${errText((e && e.message) || e, 300)}`);
  }

  // ---------------- V4 冒烟 ----------------
  try {
    if (!extId) throw new Error('扩展未成功加载（无扩展 ID），冒烟无法进行');
    const p = await ctx.newPage();
    try {
      attach(p, 'smoke-page');
      const tGo = Date.now();
      await p.goto(testUrl, { waitUntil: 'load', timeout: 30000 });
      const ball = p.getByTestId('ps-ball');
      await ball.waitFor({ state: 'visible', timeout: 10000 });
      const ballMs = Date.now() - tGo;
      const host = await p.evaluate((hid) => {
        const h = document.getElementById(hid);
        const r = h && h.shadowRoot;
        return { hostPresent: !!h, shadowMode: r ? r.mode : null, ballInsideHost: !!(r && r.querySelector('[data-testid="ps-ball"]')) };
      }, HOST_ID);
      const ballBox = await ball.boundingBox();
      const ballVisible = await ball.isVisible();
      await p.screenshot({ path: path.join(OUT_DIR, 'smoke-ball.png') });

      // 用 Playwright locator 做真实鼠标点击（不在 evaluate 里 dispatchEvent）
      const tClick = Date.now();
      await ball.click({ timeout: 10000 });
      const panel = p.getByTestId('ps-panel');
      await panel.waitFor({ state: 'visible', timeout: 10000 });
      const panelMs = Date.now() - tClick;
      const hostAfter = await p.evaluate((hid) => {
        const r = document.getElementById(hid)?.shadowRoot || null;
        return {
          panelInsideHost: !!(r && r.querySelector('[data-testid="ps-panel"]')),
          ballCount: r ? r.querySelectorAll('[data-testid="ps-ball"]').length : -1,
        };
      }, HOST_ID);
      const panelBox = await panel.boundingBox();
      const panelVisible = await panel.isVisible();
      let panelText;
      try {
        panelText = (await panel.innerText()).replace(/\s+/g, ' ').slice(0, 200);
      } catch {
        panelText = '(未能读取面板文本)';
      }
      await p.waitForTimeout(300);
      await p.screenshot({ path: path.join(OUT_DIR, 'smoke-panel.png') });
      const v4pass = ballVisible && panelVisible && host.shadowMode === 'open' && host.ballInsideHost && hostAfter.panelInsideHost;
      rec(
        'V4',
        v4pass,
        brief({
          测试页: testUrl,
          宿主元素存在: host.hostPresent,
          shadowRoot模式: host.shadowMode,
          悬浮球可见: ballVisible,
          悬浮球在宿主内: host.ballInsideHost,
          悬浮球出现耗时ms: ballMs,
          悬浮球位置: ballBox,
          点击方式: 'page.getByTestId(ps-ball).click()（Playwright locator，真实鼠标点击）',
          面板可见: panelVisible,
          面板在宿主内: hostAfter.panelInsideHost,
          面板出现耗时ms: panelMs,
          面板位置: panelBox,
          面板展开后悬浮球数量: hostAfter.ballCount,
          面板文本摘要: panelText,
        }),
      );
    } finally {
      await p.close().catch(() => {});
    }
  } catch (e) {
    fatal.push('V4 阶段异常: ' + errText(e, 800));
    rec('V4', false, `冒烟未通过: ${errText((e && e.message) || e, 400)}`);
  }

  // ---------------- 可选：edge://extensions 页面显示的版本 ----------------
  const shown = { text: null, version: null, versionSource: null, devInfo: null, note: '' };
  if (extId) {
    try {
      const ep = await ctx.newPage();
      try {
        await ep.goto(`edge://extensions/?id=${extId}`, { waitUntil: 'load', timeout: 20000 });
        await ep.waitForTimeout(1500);
        const texts = await ep.evaluate(DEEP_TEXT);
        shown.text = texts.slice(0, 60).join(' | ');
        const m = texts.join(' ').match(/(?:版本|Version)\s*([0-9]+(?:\.[0-9]+)+)/);
        shown.version = m ? m[1] : null;
        if (m) shown.versionSource = '页面可见文本（正则）';
        try {
          const loc = ep.locator('extensions-manager extensions-detail-view #version');
          if ((await loc.count()) > 0) {
            const t = ((await loc.first().innerText()) || '').trim();
            if (/^[0-9]+(\.[0-9]+)*$/.test(t)) {
              shown.version = t;
              shown.versionSource = '详情页 #version 元素';
            }
          }
        } catch {
          /* locator 不可用则忽略 */
        }
      } finally {
        await ep.close().catch(() => {});
      }
    } catch (e) {
      shown.note = errText((e && e.message) || e, 300);
    }
    try {
      shown.devInfo = shapeDevInfo(await withExtensionsPage(ctx, (p) => p.evaluate(`${DEV_PRIVATE_LIST}.then((l) => (Array.isArray(l) ? l.find((e) => e.id === ${JSON.stringify(extId)}) || null : l))`)));
    } catch (e) {
      shown.devInfo = { error: errText((e && e.message) || e, 200) };
    }
  }
  notes.edgeExtensionsPage = shown;
  rec(
    'X6',
    shown.version === null ? null : shown.version === EXPECT.version,
    `edge://extensions 页面显示的版本: ${shown.version === null ? '未能读取（可选项，不计失败）' : `"${shown.version}"（来源：${shown.versionSource}）`}${shown.note ? '（' + shown.note + '）' : ''}`,
  );
  const di = shown.devInfo;
  const diVersionOk = !!(di && !di.error && di.version === EXPECT.version);
  rec(
    'X7',
    diVersionOk ? true : di && di.error ? null : false,
    `浏览器管理层（developerPrivate）记录的版本: ${diVersionOk ? `"${di.version}"（state=${di.state}，location=${di.location}；清单错误 ${di.manifestErrors.length} 条，运行时错误 ${di.runtimeErrors.length} 条）` : di && di.error ? `未能读取（${di.error.slice(0, 160)}；可选项，不计失败）` : `读到的值与预期不符`}`,
  );
} catch (e) {
  fatal.push('未预期异常: ' + errText(e, 800));
  for (const id of ['V1', 'V2', 'V3', 'V4']) {
    if (!results.some((r) => r.id === id)) rec(id, false, `未能执行（前置步骤异常）: ${errText((e && e.message) || e, 300)}`);
  }
} finally {
  // ===================== 清理（无论如何都执行，且每一步互不阻断） =====================
  if (ctx) {
    try {
      closeResult = await Promise.race([ctx.close().then(() => 'closed'), sleep(30000).then(() => 'close-timeout')]);
    } catch (e) {
      closeResult = 'close-error: ' + errText((e && e.message) || e, 200);
    }
    say(`ctx.close(): ${closeResult}`);
  }
  await stopServer();
  say(`本地测试服务已关闭（请求记录: ${[...new Set(httpLog)].join(', ') || '无'}）`);

  // 残留进程：只处理命令行含 version-qa-profile 的 msedge.exe（及其本次派生的子进程）
  let residual = [];
  try {
    for (let i = 0; i < 20; i++) {
      residual = listMyEdge();
      if (residual.length === 0 || i === 19) break;
      await sleep(500);
    }
    if (residual.length) {
      say(`ctx.close 后仍有 ${residual.length} 个本次启动的 msedge.exe，按 PID 结束: ${residual.map((x) => x.pid).join(', ')}`);
      killed = killMyEdge(residual);
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        if (listMyEdge().length === 0) break;
      }
    }
    residual = listMyEdge();
    psQueryErrorFinal = psQueryError;
  } catch (e) {
    psQueryErrorFinal = errText(e, 200);
  }
  rec(
    'C2',
    residual.length === 0 && !psQueryErrorFinal,
    `测试结束后没有残留的本次测试 msedge.exe 进程: ${residual.length === 0 && !psQueryErrorFinal}（ctx.close=${closeResult}${killed.length ? `，强制结束 ${killed.length} 个: ${killed.join(', ')}` : '，无需强制结束'}${psQueryErrorFinal ? `，进程查询出错: ${psQueryErrorFinal}` : ''}）`,
  );

  // 删除临时 profile（只删这一个目录）
  let rmErr = null;
  try {
    for (let i = 0; i < 40 && fs.existsSync(PROFILE); i++) {
      try {
        fs.rmSync(PROFILE, { recursive: true, force: true });
      } catch (e) {
        rmErr = errText(e, 200);
        await sleep(300);
      }
    }
  } catch (e) {
    rmErr = errText(e, 200);
  }
  let profileRemoved = false;
  try {
    profileRemoved = !fs.existsSync(PROFILE);
  } catch {
    profileRemoved = false;
  }
  rec(
    'C3',
    profileWasFresh && profileRemoved,
    `临时 profile 目录为全新创建且测试后已删除: 全新=${profileWasFresh}，已删除=${profileRemoved}${rmErr ? `，删除过程中出现过错误: ${rmErr}` : ''}`,
  );

  // 产品文件未被本次测试改动
  let distSame = false;
  let srcSame = false;
  try {
    const distAfter = treeDigest(DIST);
    const srcShaAfter = fs.existsSync(SRC_MANIFEST) ? sha256(fs.readFileSync(SRC_MANIFEST)) : null;
    distSame = distBefore !== null && distBefore === distAfter;
    srcSame = srcManifestShaBefore !== null && srcManifestShaBefore === srcShaAfter;
    notes.distFileCount = distAfter ? distAfter.split('\n').length : 0;
  } catch (e) {
    fatal.push('收尾哈希比对异常: ' + errText(e, 200));
  }
  rec('C4', distSame && srcSame, `测试前后 dist/ 全部文件（相对路径+大小+sha256）与 public/manifest.json 均未变化: dist一致=${distSame}，public清单一致=${srcSame}`);

  // 请求审计
  const uniq = [...new Set(requests)];
  const isLocal = (u) =>
    u.startsWith('chrome-extension://') ||
    u.startsWith('edge://') ||
    u.startsWith('about:') ||
    u.startsWith('data:') ||
    u.startsWith('devtools:') ||
    (port !== null && u.startsWith(`http://127.0.0.1:${port}/`));
  const external = uniq.filter((u) => !isLocal(u));
  notes.requests = uniq;
  rec(
    'C5',
    external.length === 0,
    `测试期间页面发起的请求中没有外网请求: ${external.length === 0}（共 ${uniq.length} 个不同 URL${external.length ? '，外网: ' + external.join(', ') : ''}；启动参数已附加 --host-resolver-rules 阻断回环地址以外的域名解析；说明：浏览器进程自身的后台流量不经过页面通道，不在该统计内）`,
  );
  notes.consoleErrors = consoleErrors;
  notes.pageErrors = pageErrors;
  notes.dialogs = dialogs;
  notes.killedPids = killed;
  notes.revisionLog = [
    '2026-11-27 第一次运行后修正了 X3 的检查口径：原先把「最早的产物修改时间」当作构建时间，而 public/ 原样复制进 dist 的文件会保留源文件的修改时间（图标是 11-22 的时间），因此误报 FAIL。'
      + '现改为：原样复制文件须与 public/ 源文件逐字节相同，生成类产物的修改时间不得早于最新构建输入。V1–V4 与 C1–C5 的口径未变。第一次运行的原始结果保留在 results.run1.json。',
  ];

  // ===================== 写结果 =====================
  const required = results.filter((r) => /^V[1-4]$/.test(r.id));
  const summary = {
    required: {
      total: 4,
      passed: required.filter((r) => r.pass === true).length,
      failed: results.filter((r) => /^V[1-4]$/.test(r.id) && r.pass !== true).map((r) => r.id),
    },
    extra: {
      pass: results.filter((r) => r.id.startsWith('X') && r.pass === true).length,
      fail: results.filter((r) => r.id.startsWith('X') && r.pass === false).map((r) => r.id),
      info: results.filter((r) => r.id.startsWith('X') && r.pass === null).map((r) => r.id),
    },
    constraints: {
      pass: results.filter((r) => r.id.startsWith('C') && r.pass === true).length,
      fail: results.filter((r) => r.id.startsWith('C') && r.pass === false).map((r) => r.id),
    },
    unexpectedErrors: fatal.length,
  };
  summary.allPassed = summary.required.failed.length === 0 && summary.constraints.fail.length === 0 && summary.extra.fail.length === 0 && fatal.length === 0;

  env.launchMs = launchMs;
  env.viewport = VIEWPORT;
  env.launchArgs = launchArgs;
  const report = {
    suite: 'version-qa',
    purpose: '独立核验扩展版本号 0.1.0 → 0.2 的改动与 dist 正式构建可用性（只读测试）',
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    script: 'qa/harness/version-qa/version-qa.mjs',
    repoRoot: ROOT,
    environment: env,
    results,
    notes,
    unexpectedErrors: fatal,
    runLog,
    summary,
  };
  try {
    fs.writeFileSync(RESULTS_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');
    say(`结果已写入 ${rel(RESULTS_FILE)}`);
  } catch (e) {
    console.error('写 results.json 失败: ' + errText(e, 300));
  }
  say(`汇总: ${brief(summary)}`);
  if (fatal.length) say('未预期错误:\n' + fatal.join('\n'));
  process.exit(summary.allPassed ? 0 : 1);
}
