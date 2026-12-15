// 白盒单元验证：模型窗口联动与预设更新命令（model-window-sync）。
// 覆盖：
//   1. 生成数据完整性：预设内每个模型都有正数 context/output 上限（MODEL_PRESET_LIMITS 全覆盖）；
//      名单不含 stepaudio-2.5-chat；手写 catalogLimits 补充表仍可命中（glm-5.3-highspeed、gpt-audio-1.5）。
//   2. catalogModelLimits 查找顺序：生成数据 → 手写表 → undefined；构造冲突数据验证生成数据优先。
//   3. resolveChatBudget：生成/手写目录命中（catalog）、未知地址按 128K 估算（estimated，
//      输入额度 = 131072 − 16384 − 2048 = 112640）、设置页手填最优先（configured）。
//   4. tools/update-presets.mjs 沙箱黑盒：变化摘要（端点增减含域名、模型增减按来源分组、
//      上限旧→新）、--write-manifest 只增行并入 host_permissions、缺域名且未加开关时非零退出
//      并列出缺失域名；构建联动——有变化时调用构建桩并输出重载提示（PS_DIST 显式传递）、
//      无变化不构建、--no-build 跳过构建、构建失败非零退出。构建一律走桩命令
//      （PS_PRESETS_BUILD_CMD，标记文件写 worktree 的 .scratch/），绝不真正构建。
//      夹具：qa/harness/model-window-sync/fixture-{a,b}.json（离线，不联网、不依赖 curl）。
//   5. A5 超长拒收提示：仅当预算 source='estimated' + HTTP 400 + 原文命中超长关键词时追加，
//      max_tokens 类 400、catalog/configured 预算、非 400 状态一律不追加（三协议路径覆盖两种）。
// 用法：node qa/harness/model-window-sync-test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const requireFromRoot = createRequire(path.join(root, 'package.json'));
const esbuild = requireFromRoot('esbuild');

// 把 TS 源码转成 CJS 并在内存执行（import type 会被擦除，无运行时依赖），不写磁盘。
function loadTsModule(tsSource) {
  const { code } = esbuild.transformSync(tsSource, { loader: 'ts', format: 'cjs', target: 'node18' });
  const module = { exports: {} };
  const requireShim = (id) => { throw new Error(`模块不应有运行时依赖：${id}`); };
  new Function('exports', 'require', 'module', code)(module.exports, requireShim, module);
  return module.exports;
}

const presetsSource = fs.readFileSync(path.join(root, 'src/shared/model-presets.ts'), 'utf8');
const { MODEL_PRESETS, MODEL_PRESET_LIMITS, catalogModelLimits } = loadTsModule(presetsSource);

const budgetBundle = await esbuild.build({
  stdin: {
    contents: `export { resolveChatBudget } from './src/lib/chat-budget';
export { catalogModelLimits, MODEL_PRESETS, MODEL_PRESET_LIMITS } from './src/shared/model-presets';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
});
const { resolveChatBudget } = await import(`data:text/javascript;base64,${Buffer.from(budgetBundle.outputFiles[0].text).toString('base64')}`);

let fails = 0;
async function test(name, description, run) {
  try { await run(); console.log(`PASS ${name} ${description}`); }
  catch (error) { fails++; console.error(`FAIL ${name} ${description}: ${error.message}`); }
}

// ============================================================================
// 1. 生成数据完整性 + 手写表仍在
// ============================================================================
await test('gen-data-complete', '生成数据：每个预设内模型都有正数上限；名单无 stepaudio-2.5-chat；端点与组合数符合当前名单基线', () => {
  assert.ok(MODEL_PRESETS.length > 0, '预设名单为空');
  const sources = new Set();
  let combos = 0;
  for (const preset of MODEL_PRESETS) {
    const source = preset.id.split(':', 1)[0];
    sources.add(source);
    assert(Array.isArray(preset.models) && preset.models.every((m) => typeof m === 'string'),
      `${preset.id} 的 models 必须保持字符串数组`);
    for (const model of preset.models) {
      combos++;
      const limits = MODEL_PRESET_LIMITS[source]?.[model];
      assert(limits, `${source}/${model} 缺少生成上限数据`);
      assert(Number.isSafeInteger(limits.contextWindow) && limits.contextWindow > 0,
        `${source}/${model} contextWindow 非正数：${limits.contextWindow}`);
      assert(Number.isSafeInteger(limits.maxOutputTokens) && limits.maxOutputTokens > 0,
        `${source}/${model} maxOutputTokens 非正数：${limits.maxOutputTokens}`);
    }
  }
  for (const preset of MODEL_PRESETS) {
    assert(!preset.models.includes('stepaudio-2.5-chat'), `${preset.id} 不应包含 stepaudio-2.5-chat`);
  }
  // 名单基线计数（随 presets:update 的真实名单更新同步维护）：
  // 2026-12-15 运行后端点不变（88）、组合 826 → 838（MiniMax 新增 DeepSeek-Flash、
  // MiniMax-M4-Highspeed，腾讯 TokenHub 新增 minimax-m4-highspeed、移除 mimo-v2.5-pro）。
  assert.equal(MODEL_PRESETS.length, 88, '预设端点数应与当前名单基线一致');
  assert.equal(combos, 838, `「预设×模型」组合数应为 838，实际 ${combos}`);
  assert.ok(sources.has('zhipuai') && sources.has('openai'), '来源前缀应在生成上限表中');
});

await test('handwritten-table-intact', '手写表仍在：生成数据之外的组合可命中（glm-5.3-highspeed、gpt-audio-1.5）', () => {
  // glm-5.3-highspeed 已从快照名单移除，但手写补充表必须保留（智谱国内/海外 Coding 套餐入口）。
  for (const url of ['https://open.bigmodel.cn/api/coding/paas/v4', 'https://api.z.ai/api/coding/paas/v4']) {
    const limits = catalogModelLimits(url, 'chat-completions', 'glm-5.3-highspeed');
    assert.deepEqual(limits, { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
      `${url} 的手写表条目不应丢失`);
  }
  // gpt-audio-1.5 是语音模型：生成数据按排除规则不收，手写表条目仍兜底。
  const audio = catalogModelLimits('https://api.openai.com/v1', 'chat-completions', 'gpt-audio-1.5');
  assert.deepEqual(audio, { contextWindow: 128_000, maxOutputTokens: 16_384 }, '手写表 gpt-audio-1.5 条目丢失');
});

// ============================================================================
// 2. catalogModelLimits 查找顺序：生成 → 手写 → undefined
// ============================================================================
await test('lookup-order', '查找顺序：生成数据命中 → 手写表命中 → 未命中返回 undefined', () => {
  // ① 生成数据命中（真实数据：zhipuai/glm-5.3 与手写表数值恰好一致，这里另用冲突数据验证优先级）
  const normal = catalogModelLimits('https://open.bigmodel.cn/api/paas/v4', 'chat-completions', 'glm-5.3');
  assert.deepEqual(normal, { contextWindow: 1_000_000, maxOutputTokens: 131_072 });
  // ③ 未命中：自定义/中转地址、未收录模型 → undefined
  assert.equal(catalogModelLimits('https://relay.example.invalid/v1', 'chat-completions', 'glm-5.3'), undefined);
  assert.equal(catalogModelLimits('https://open.bigmodel.cn/api/paas/v4', 'chat-completions', 'no-such-model'), undefined);
  assert.equal(catalogModelLimits('not-a-url', 'chat-completions', 'glm-5.3'), undefined);

  // ② 构造冲突：把生成表中 zhipuai/glm-5.3 改成不同数值，验证生成数据优先于手写表（同模型手写表为 1M/131072）。
  const patchedSource = presetsSource.replace(
    /export const MODEL_PRESET_LIMITS[\s\S]*?;\n/,
    'export const MODEL_PRESET_LIMITS: Readonly<Record<string, Readonly<Record<string, ModelLimits>>>> = '
    + '{ zhipuai: { "glm-5.3": { contextWindow: 999, maxOutputTokens: 888 } } };\n',
  );
  assert.notEqual(patchedSource, presetsSource, '替换生成上限表失败');
  const patched = loadTsModule(patchedSource);
  assert.deepEqual(patched.catalogModelLimits('https://open.bigmodel.cn/api/paas/v4', 'chat-completions', 'glm-5.3'),
    { contextWindow: 999, maxOutputTokens: 888 }, '生成数据应优先于手写表');
  // 冲突数据下，生成表没有的模型仍走手写表。
  assert.deepEqual(patched.catalogModelLimits('https://open.bigmodel.cn/api/coding/paas/v4', 'chat-completions', 'glm-5.3-highspeed'),
    { contextWindow: 1_000_000, maxOutputTokens: 131_072 }, '生成表未命中时应回落手写表');
});

// ============================================================================
// 3. resolveChatBudget：catalog / estimated / configured
// ============================================================================
await test('budget-sources', '预算来源：目录命中 catalog、未知地址按 128K 估算、手填 configured 最优先', () => {
  // ① 生成数据命中：智谱 glm-5.3（1,000,000／131,072）
  const zhipu = { llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', llmModel: 'glm-5.3', llmProtocol: 'chat-completions' };
  const catalogBudget = resolveChatBudget(zhipu);
  assert.equal(catalogBudget.source, 'catalog');
  assert.equal(catalogBudget.contextWindow, 1_000_000);
  assert.equal(catalogBudget.maxOutputTokens, 131_072);
  assert.equal(catalogBudget.outputTokens, 32_768);
  assert.equal(catalogBudget.inputTokens, 1_000_000 - 32_768 - 2_048);

  // ② 自定义地址未填窗口：按 131_072（128K）估算；输入额度 = 131072 − 16384 − 2048 = 112640
  const custom = { llmBaseUrl: 'https://relay.example.invalid/v1', llmModel: 'mystery-model', llmProtocol: 'chat-completions' };
  const estimated = resolveChatBudget(custom);
  assert.equal(estimated.source, 'estimated');
  assert.equal(estimated.contextWindow, 131_072);
  assert.equal(estimated.outputTokens, 16_384);
  assert.equal(estimated.safetyTokens, 2_048);
  assert.equal(estimated.inputTokens, 112_640);

  // ③ 设置页手填最优先，且输入/输出上限覆盖也优先于目录
  const configured = resolveChatBudget({ ...zhipu, llmLimits: { contextWindow: 400_000, maxOutputTokens: 8_192 } });
  assert.equal(configured.source, 'configured');
  assert.equal(configured.contextWindow, 400_000);
  assert.equal(configured.maxOutputTokens, 8_192);
  assert.equal(configured.outputTokens, 8_192);
  const configuredUnknown = resolveChatBudget({ ...custom, llmLimits: { contextWindow: 65_536 } });
  assert.equal(configuredUnknown.source, 'configured');
  assert.equal(configuredUnknown.contextWindow, 65_536);
});

// ============================================================================
// 4. 更新命令：变化摘要 + --write-manifest（沙箱，离线）
// ============================================================================
const FIXTURE_DIR = path.join(import.meta.dirname, 'model-window-sync');
const FIXTURE_A = path.join(FIXTURE_DIR, 'fixture-a.json');
const FIXTURE_B = path.join(FIXTURE_DIR, 'fixture-b.json');

function sandboxManifest(domains) {
  return `{
  "manifest_version": 3,
  "name": "ps-presets-sandbox",
  "host_permissions": [
${domains.map((d, i) => `    "${d}"${i < domains.length - 1 ? ',' : ''}`).join('\n')}
  ],
  "permissions": ["storage"]
}
`;
}

function makeSandbox() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-presets-sandbox-'));
  fs.mkdirSync(path.join(sandbox, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'public'), { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'src', 'shared'), { recursive: true });
  fs.copyFileSync(path.join(root, 'tools/update-model-presets.mjs'), path.join(sandbox, 'tools/update-model-presets.mjs'));
  fs.copyFileSync(path.join(root, 'tools/update-presets.mjs'), path.join(sandbox, 'tools/update-presets.mjs'));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(sandbox, 'node_modules'), 'junction');
  fs.writeFileSync(path.join(sandbox, 'package.json'), JSON.stringify({
    name: 'ps-presets-sandbox', private: true, scripts: { typecheck: 'node -e "process.exit(0)"' },
  }, null, 2));
  const fixtureA = JSON.parse(fs.readFileSync(FIXTURE_A, 'utf8'));
  const domains = Object.keys(fixtureA).map((id) => `https://${id}.fixture-provider.invalid/*`).sort();
  const manifest = sandboxManifest(domains);
  fs.writeFileSync(path.join(sandbox, 'public/manifest.json'), manifest);
  // 沙箱基线：生成标记 + 与正式实现同形的最小 catalogModelLimits（按 baseUrl 匹配来源查生成表），
  // 使 update-presets 的「上限数值变化（旧→新）」对比有旧值可查。
  fs.writeFileSync(path.join(sandbox, 'src/shared/model-presets.ts'),
    `import type { ModelLimits } from './types';
// <<GENERATED:MODEL_PRESETS:BEGIN>>
// <<GENERATED:MODEL_PRESETS:END>>

/** 沙箱专用最小查找：按 baseUrl 匹配预设来源后查生成表（与正式实现同形）。 */
export function catalogModelLimits(url: string, protocol: string, model: string): ModelLimits | undefined {
  const source = MODEL_PRESETS.find((p) => p.baseUrl === url.replace(/\\/+$/, ''))?.id.split(':', 1)[0];
  if (!source) return undefined;
  return MODEL_PRESET_LIMITS[source]?.[model.trim()];
}
`);
  execFileSync('git', ['init', '-q'], { cwd: sandbox });
  execFileSync('git', ['add', 'src/shared/model-presets.ts', 'public/manifest.json'], { cwd: sandbox });
  execFileSync('git', ['-c', 'user.name=qa', '-c', 'user.email=qa@invalid', 'commit', '-q', '-m', 'base'], { cwd: sandbox });
  return { sandbox, manifest };
}

// ---- 构建桩（R4）：只把收到的 PS_DIST 记进标记文件，绝不真正构建。 ----
// 桩与标记都放 worktree 自己的 .scratch/ 下；每次调用用唯一标记名，避免跨次运行误判。
const stubDir = path.join(root, '.scratch', 'model-window-sync-tmp');
fs.mkdirSync(stubDir, { recursive: true });
const buildStubPath = path.join(stubDir, 'build-stub.mjs');
fs.writeFileSync(buildStubPath, [
  '// model-window-sync-test 的构建桩：PS_BUILD_STUB_FAIL=1 时非零退出，否则把 PS_DIST 记入标记。',
  "import { writeFileSync } from 'node:fs';",
  "if (process.env.PS_BUILD_STUB_FAIL === '1') { console.error('[stub] simulated build failure'); process.exit(1); }",
  "writeFileSync(process.env.PS_BUILD_STUB_MARKER, JSON.stringify({ psDist: process.env.PS_DIST ?? null }));",
].join('\n'));
// 显式固定子进程 PS_DIST：既让断言确定，也保证任何意外落到真实构建时输出在 worktree .scratch 下。
const QA_PS_DIST = '.scratch/dist-qa';
let markerSeq = 0;
function newMarker() {
  return path.join(stubDir, `build-marker-${Date.now()}-${++markerSeq}.json`);
}

function runCommand(sandbox, args, { marker = newMarker(), failBuild = false } = {}) {
  const env = {
    ...process.env,
    PS_DIST: QA_PS_DIST,
    PS_PRESETS_BUILD_CMD: `node "${buildStubPath}"`,
    PS_BUILD_STUB_MARKER: marker,
  };
  if (failBuild) env.PS_BUILD_STUB_FAIL = '1';
  try {
    const stdout = execFileSync(process.execPath, [path.join(sandbox, 'tools/update-presets.mjs'), ...args],
      { cwd: sandbox, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env });
    return { ok: true, stdout, stderr: '', status: 0, marker };
  } catch (e) {
    return { ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? '', status: e.status, marker };
  }
}

/** 基线准备：夹具 A 生成（沙箱骨架 → 生成数据）+ 提交，供「无变化/--no-build/构建失败」场景复用。 */
function prepareBaseline(sandbox) {
  const marker = newMarker();
  const runA = runCommand(sandbox, [FIXTURE_A], { marker });
  assert(runA.ok, `夹具 A 生成应成功：${(runA.stdout + runA.stderr).slice(0, 800)}`);
  execFileSync('git', ['add', 'src/shared/model-presets.ts'], { cwd: sandbox });
  execFileSync('git', ['-c', 'user.name=qa', '-c', 'user.email=qa@invalid', 'commit', '-q', '-m', 'baseline-a'], { cwd: sandbox });
  return { runA, marker };
}

await test('update-command-summary', '更新命令：变化摘要（端点增减含域名、模型按来源分组、上限旧→新）+ --write-manifest 只增行并入', () => {
  const { sandbox, manifest } = makeSandbox();
  try {
    // 基线：夹具 A（manifest 已含全部 35 个夹具域名，无需 --write-manifest）。
    // 骨架 → 生成数据属于「有变化」，应触发构建桩并带重载提示（R4 用例①的一部分）。
    const { runA, marker: markerA } = prepareBaseline(sandbox);
    assert.ok(runA.stdout.includes('Generated 35 presets'), '夹具 A 应生成 35 个端点');
    const generatedPath = path.join(sandbox, 'src/shared/model-presets.ts');
    assert.ok(fs.readFileSync(generatedPath, 'utf8').includes('MODEL_PRESET_LIMITS'), '生成文件应带上限表');
    assert.ok(fs.existsSync(markerA), '有变化时应调用构建桩');
    const stubA = JSON.parse(fs.readFileSync(markerA, 'utf8'));
    assert.equal(stubA.psDist, QA_PS_DIST, '构建子进程应收显式 PS_DIST');
    assert.ok(runA.stdout.includes(`已重新构建扩展：${QA_PS_DIST}。请到浏览器的扩展管理页（edge://extensions）点书童卡片上的「重新加载」，新名单才会出现在设置页的候选列表里。`),
      '应原样输出重载提示');

    // 失败路径：夹具 B 换了域名且未加 --write-manifest → 非零退出、列出缺失域名、不写文件、不构建
    const markerFail = newMarker();
    const runFail = runCommand(sandbox, [FIXTURE_B], { marker: markerFail });
    assert(!runFail.ok, '缺域名且未加 --write-manifest 应失败');
    const failOut = runFail.stdout + runFail.stderr;
    assert.ok(failOut.includes('https://moved.fixture-provider.invalid/*'), '应列出需要新增的域名');
    assert.ok(failOut.includes('--write-manifest'), '应提示可用 --write-manifest');
    assert.ok(!fs.existsSync(markerFail), '生成失败时不应调用构建');
    assert.ok(!fs.readFileSync(generatedPath, 'utf8').includes('moved.fixture-provider.invalid'),
      '失败时不应写入生成文件');
    assert.equal(fs.readFileSync(path.join(sandbox, 'public/manifest.json'), 'utf8'), manifest,
      '失败时不应改动 manifest');

    // 成功路径：--write-manifest 自动并入后重跑（同样有变化 → 构建桩 + 提示）
    const runB = runCommand(sandbox, [FIXTURE_B, '--write-manifest'], { marker: newMarker() });
    assert(runB.ok, `夹具 B + --write-manifest 应成功：${(runB.stdout + runB.stderr).slice(0, 2000)}`);
    assert.ok(fs.existsSync(runB.marker), '有变化时应调用构建桩');
    const out = runB.stdout + runB.stderr;
    // 变化摘要：zai 失去唯一模型 → 整个端点消失；deepseek 换域名（旧端点消失、新端点出现）
    assert.ok(out.includes('预设端点 35 → 34'), `端点数对比缺失：${out.slice(0, 800)}`);
    assert.ok(out.includes('「预设×模型」组合 35 → 35'), '组合数对比缺失');
    assert.ok(out.includes('预设端点新增 1 个') && out.includes('https://moved.fixture-provider.invalid/v1'),
      '端点新增应含域名');
    assert.ok(out.includes('预设端点消失 2 个') && out.includes('https://deepseek.fixture-provider.invalid/v1')
      && out.includes('https://zai.fixture-provider.invalid/v1'), '端点消失应含域名');
    assert.ok(out.includes('智谱（国内版）（zhipuai）：1 个模型') && out.includes('glm-5.3'), '模型新增应按来源分组列出');
    assert.ok(out.includes('（zai）：1 个模型') && out.includes('probe-model'), '模型移除应按来源分组列出');
    // 摘要输出形态（2026-12-15 修复重复行）：有变化时标题只出现一次且紧跟分组条目，无「（模型无增减）」尾行
    assert.ok(out.includes('模型新增：\n  + 智谱（国内版）（zhipuai）：1 个模型'), '「模型新增」标题后应紧跟分组条目');
    assert.equal(out.split('模型新增').length - 1, 1, '「模型新增」只应出现一次');
    assert.equal(out.split('模型移除').length - 1, 1, '「模型移除」只应出现一次');
    assert.ok(!out.includes('（模型无增减）'), '不应再输出「（模型无增减）」尾行');
    assert.ok(out.includes('deepseek · probe-model: 1,000,000/131,072 → 2,097,152/262,144'),
      '上限变化应列出旧→新');
    assert.ok(out.includes('Excluded 1 model(s) without positive limit') && out.includes('anthropic/nolimit-probe'),
      '应报告无上限排除');
    assert.ok(out.includes('Excluded 1 audio-input model(s)') && out.includes('openai/audio-probe'),
      '应报告音频排除');
    assert.ok(out.includes('[update-presets] 完成。'), '应运行 typecheck 并正常收尾');
    // manifest 只增行：期望文本 = 原 manifest 在字母序位置插入一行
    const manifestAfter = fs.readFileSync(path.join(sandbox, 'public/manifest.json'), 'utf8');
    const expected = manifest.replace(
      '    "https://openai.fixture-provider.invalid/*",',
      '    "https://moved.fixture-provider.invalid/*",\n    "https://openai.fixture-provider.invalid/*",',
    );
    assert.equal(manifestAfter, expected, 'manifest 应只按字母序新增缺失域名行，其余字节不变');
    // 生成文件反映夹具 B
    const generated = fs.readFileSync(generatedPath, 'utf8');
    assert.ok(generated.includes('moved.fixture-provider.invalid') && generated.includes('"glm-5.3"'),
      '生成文件应反映夹具 B');
    assert.ok(generated.includes('2097152'), '生成上限表应带新数值');
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

// ============================================================================
// 4b. 更新命令：构建联动（R4 ②③④）
// ============================================================================
await test('update-command-build', '构建联动：无变化不构建；--no-build 跳过构建；构建失败非零退出并提示', () => {
  // ② 无变化：夹具 B 跑一次并提交，第二次源码与 manifest 相对 git HEAD 都不再变化 → 不调用构建，
  //    且变化摘要两段各只打一行「无」（对应主目录「名单已提交后再跑」的真实场景）
  {
    const { sandbox } = makeSandbox();
    try {
      prepareBaseline(sandbox);
      const first = runCommand(sandbox, [FIXTURE_B, '--write-manifest'], { marker: newMarker() });
      assert(first.ok, '第一次夹具 B 应成功');
      assert.ok(fs.existsSync(first.marker), '第一次有变化应调用构建');
      execFileSync('git', ['add', 'src/shared/model-presets.ts', 'public/manifest.json'], { cwd: sandbox });
      execFileSync('git', ['-c', 'user.name=qa', '-c', 'user.email=qa@invalid', 'commit', '-q', '-m', 'baseline-b'], { cwd: sandbox });
      const marker2 = newMarker();
      const second = runCommand(sandbox, [FIXTURE_B, '--write-manifest'], { marker: marker2 });
      assert(second.ok, '第二次（无变化）应成功');
      assert.ok(!fs.existsSync(marker2), '无变化时不应调用构建');
      const secondOut = second.stdout + second.stderr;
      assert.ok(secondOut.includes('预设名单无变化，无需重新构建'), '应输出无变化提示');
      assert.ok(!secondOut.includes('已重新构建扩展'), '无变化时不应输出重载提示');
      // 摘要输出形态（2026-12-15 修复重复行）：无变化时两段各只打一行「无」，无空标题、无尾行
      assert.ok(secondOut.includes('模型新增：无') && secondOut.includes('模型移除：无'), '无变化时两段各只打一行「无」');
      assert.equal(secondOut.split('模型新增').length - 1, 1, '「模型新增」只应出现一次');
      assert.equal(secondOut.split('模型移除').length - 1, 1, '「模型移除」只应出现一次');
      assert.ok(!secondOut.includes('（模型无增减）'), '不应再输出「（模型无增减）」尾行');
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  }
  // ③ --no-build：源码与 manifest 照常更新，构建被跳过
  {
    const { sandbox } = makeSandbox();
    try {
      prepareBaseline(sandbox);
      const marker = newMarker();
      const run = runCommand(sandbox, [FIXTURE_B, '--write-manifest', '--no-build'], { marker });
      assert(run.ok, '--no-build 应成功');
      assert.ok(!fs.existsSync(marker), '--no-build 不应调用构建');
      assert.ok((run.stdout + run.stderr).includes('--no-build：已跳过构建'), '应输出跳过构建提示');
      assert.ok(!(run.stdout + run.stderr).includes('已重新构建扩展'), '--no-build 不应输出重载提示');
      assert.ok(fs.readFileSync(path.join(sandbox, 'src/shared/model-presets.ts'), 'utf8').includes('moved.fixture-provider.invalid'),
        '源码仍应更新到夹具 B');
      assert.ok(fs.readFileSync(path.join(sandbox, 'public/manifest.json'), 'utf8').includes('moved.fixture-provider.invalid'),
        'manifest 仍应并入新域名');
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  }
  // ④ 构建失败：源码已更新但桩命令非零 → 主命令非零退出并明确提示
  {
    const { sandbox } = makeSandbox();
    try {
      prepareBaseline(sandbox);
      const marker = newMarker();
      const run = runCommand(sandbox, [FIXTURE_B, '--write-manifest'], { marker, failBuild: true });
      assert(!run.ok, '构建失败时主命令应非零退出');
      assert.ok((run.stdout + run.stderr).includes('预设名单源码已更新，但扩展构建失败'), '应输出构建失败提示');
      assert.ok(!fs.existsSync(marker), '失败的桩不应写标记');
      assert.ok(fs.readFileSync(path.join(sandbox, 'src/shared/model-presets.ts'), 'utf8').includes('moved.fixture-provider.invalid'),
        '构建失败时源码更新应已生效');
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// 5. A5 超长拒收提示
// ============================================================================
const llmBundle = await esbuild.build({
  stdin: {
    contents: `export { streamChat } from './src/lib/llm';
export { resolveChatBudget } from './src/lib/chat-budget';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
});
const { streamChat } = await import(`data:text/javascript;base64,${Buffer.from(llmBundle.outputFiles[0].text).toString('base64')}`);

const OVERFLOW_MESSAGE = "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.";
const HINT = '（本次按 128K 估算上下文窗口；若该模型窗口更小，请在设置页填写『上下文总窗口』）';

async function captureStreamError(settings, budget, requestBodyMessage) {
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(JSON.stringify({ error: { message: requestBodyMessage } }), { status: 400 });
  };
  let thrown = null;
  try {
    await streamChat(settings, [{ role: 'user', content: '提问' }], {
      onDelta() {}, onDone() {}, onError(m) { thrown = new Error(m); },
    }, undefined, undefined, budget ? { budget } : undefined);
  } catch (e) { thrown = e; }
  assert(thrown, `应抛出错误（requests=${requests}）`);
  return thrown.message;
}

const CTX_CUSTOM = { llmBaseUrl: 'https://relay.example.invalid/v1', llmApiKey: 'k', llmModel: 'mystery-model' };

await test('overflow-hint', 'A5 超长拒收：仅 estimated + HTTP 400 + 命中关键词时追加；其他错误一律不变', async () => {
  const estimatedBudget = resolveChatBudget(CTX_CUSTOM);
  assert.equal(estimatedBudget.source, 'estimated');

  // ① 命中：estimated + 400 + context length 关键词 → 追加（chat-completions 路径）
  const hinted = await captureStreamError(
    { ...CTX_CUSTOM, llmProtocol: 'chat-completions' }, estimatedBudget, OVERFLOW_MESSAGE);
  assert(hinted.includes('LLM 返回 HTTP 400'), hinted);
  assert(hinted.includes(OVERFLOW_MESSAGE), hinted);
  assert(hinted.endsWith(HINT), `应追加窗口提示：${hinted}`);

  // ② messages 协议路径同样追加
  const hintedMessages = await captureStreamError(
    { ...CTX_CUSTOM, llmProtocol: 'messages' }, estimatedBudget, '上下文长度超出限制');
  assert(hintedMessages.endsWith(HINT), `messages 协议应追加提示：${hintedMessages}`);

  // ③ 不追加：非超长关键词的 400
  const other400 = await captureStreamError(
    { ...CTX_CUSTOM, llmProtocol: 'chat-completions' }, estimatedBudget, 'invalid api key');
  assert(!other400.includes(HINT), `不相关 400 不应追加：${other400}`);

  // ④ 不追加：max_tokens 降档类 400（原文含 max_tokens，与窗口估算无关）
  const maxTokens400 = await captureStreamError(
    { ...CTX_CUSTOM, llmProtocol: 'chat-completions' }, estimatedBudget, 'max_tokens is too large: 32768. This model supports at most 8192 completion tokens.');
  assert(!maxTokens400.includes(HINT), `max_tokens 类 400 不应追加：${maxTokens400}`);

  // ⑤ 不追加：catalog / configured 预算
  const catalogBudget = resolveChatBudget({ llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', llmModel: 'glm-5.3', llmProtocol: 'chat-completions' });
  assert.equal(catalogBudget.source, 'catalog');
  const catalog400 = await captureStreamError(
    { llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', llmApiKey: 'k', llmModel: 'glm-5.3', llmProtocol: 'chat-completions' },
    catalogBudget, OVERFLOW_MESSAGE);
  assert(!catalog400.includes(HINT), `catalog 预算不应追加：${catalog400}`);
  const configuredBudget = resolveChatBudget({ ...CTX_CUSTOM, llmLimits: { contextWindow: 50_000 } });
  assert.equal(configuredBudget.source, 'configured');
  const configured400 = await captureStreamError(
    { ...CTX_CUSTOM, llmProtocol: 'chat-completions' }, configuredBudget, OVERFLOW_MESSAGE);
  assert(!configured400.includes(HINT), `configured 预算不应追加：${configured400}`);

  // ⑥ 不追加：非 400 状态码
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: OVERFLOW_MESSAGE } }), { status: 500 });
  let serverError = null;
  try {
    await streamChat({ ...CTX_CUSTOM, llmProtocol: 'chat-completions' }, [{ role: 'user', content: '提问' }], {
      onDelta() {}, onDone() {}, onError(m) { serverError = new Error(m); },
    }, undefined, undefined, { budget: estimatedBudget });
  } catch (e) { serverError = e; }
  assert(serverError, '500 应抛错');
  assert(!serverError.message.includes(HINT), `非 400 不应追加：${serverError.message}`);
});

if (fails) process.exitCode = 1;
console.log(`RESULT ${fails ? `FAIL ${fails}` : 'PASS'}`);
