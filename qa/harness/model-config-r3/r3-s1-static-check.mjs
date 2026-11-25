// R3 静态预检（无需浏览器）：S-01 manifest 权限对照 / S-02 content bundle apiKey 引用记录 / S-03 产物完整
// 静态结果只作辅助证据；任何通过判定须另有真机/脚本证据（见 CHECKLIST）。
import * as T from './lib-r3.mjs';

const rec = T.makeRecorder('r3-s1-static-check');

// ===== S-03 dist 产物完整性 =====
try {
  const need = ['manifest.json', 'background.js', 'content.js', 'options.html'];
  const missing = need.filter((f) => !T.fs.existsSync(T.path.join(T.DIST, f)));
  // options/assets 形态可能不同：缺 options.html 时看 index-*.js
  const optOk =
    T.fs.existsSync(T.path.join(T.DIST, 'options.html')) ||
    T.fs.readdirSync(T.DIST).some((f) => /^index-.*\.js$/.test(f));
  rec.record('S-03 dist 产物完整', missing.length === 0 && optOk, `缺失=${missing.join(',') || '无'} DIST=${T.DIST}`);
} catch (e) {
  rec.record('S-03 dist 产物完整', false, String(e).slice(0, 160));
}

// ===== S-01 manifest host_permissions 对照预设域名 =====
try {
  const manifest = JSON.parse(T.fs.readFileSync(T.path.join(T.DIST, 'manifest.json'), 'utf8'));
  const hosts = manifest.host_permissions ?? [];
  const presets = T.loadPresets();
  const presetHosts = [...new Set(presets.map((p) => new URL(p.baseUrl).host))].sort();
  const missingHosts = presetHosts.filter((h) => !hosts.includes(`https://${h}/*`));
  const mustHave = ['http://127.0.0.1/*', '*://*.bilibili.com/*', '*://*.hdslb.com/*'];
  const missingBase = mustHave.filter((h) => !hosts.includes(h));
  const tooWide = hosts.includes('<all_urls>') || hosts.includes('*://*/*');
  rec.record(
    'S-01 host_permissions 覆盖预设域名',
    missingHosts.length === 0 && missingBase.length === 0 && !tooWide,
    `缺预设host=${missingHosts.join(',') || '无'} 缺基础=${missingBase.join(',') || '无'} 过宽=${tooWide}`,
  );
} catch (e) {
  rec.record('S-01 host_permissions 覆盖预设域名', false, String(e).slice(0, 160));
}

// ===== S-02 content bundle apiKey 引用记录（辅助，不判定通过/失败）=====
try {
  const contentJs = T.path.join(T.DIST, 'content.js');
  let refs = [];
  if (T.fs.existsSync(contentJs)) {
    const src = T.fs.readFileSync(contentJs, 'utf8');
    let idx = src.indexOf('apiKey');
    while (idx !== -1 && refs.length < 20) {
      refs.push(src.slice(Math.max(0, idx - 60), idx + 80).replace(/\s+/g, ' '));
      idx = src.indexOf('apiKey', idx + 1);
    }
  }
  // 记录用：不参与通过判定，输出到控制台供人工复核
  console.log(`[辅助] content.js 中 apiKey 引用点 ${refs.length} 处：`);
  refs.forEach((r, i) => console.log(`  ${i + 1}: ...${r}...`));
  rec.record('S-02 content bundle apiKey 引用已记录（辅助）', true, `引用点=${refs.length}（真机判定见 t4 N5-08/09）`);
} catch (e) {
  rec.record('S-02 content bundle apiKey 引用已记录（辅助）', false, String(e).slice(0, 160));
}

// ===== 辅助：源码厂家顺序常量（数据顺序与目标不同，排序须在展示层；仅记录）=====
try {
  const groups = [];
  const presets = T.loadPresets();
  for (const p of presets) if (!groups.includes(p.provider)) groups.push(p.provider);
  const same = JSON.stringify(groups) === JSON.stringify(T.PROVIDER_ORDER);
  console.log(`[辅助] 数据文件 provider 顺序与固定顺序基准${same ? '一致' : '不一致（排序须在展示层完成，N1-01 以 UI 渲染为准）'}`);
  rec.record('S-04 数据顺序与基准关系已记录（辅助）', true, same ? '一致' : '不一致→展示层排序');
} catch (e) {
  rec.record('S-04 数据顺序与基准关系已记录（辅助）', false, String(e).slice(0, 160));
}

const ok = rec.finish();
process.exit(ok ? 0 : 1);
